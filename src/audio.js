import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource,
} from '@discordjs/voice';
import opus from '@discordjs/opus';

// 20 ms of 48 kHz stereo 16-bit PCM: one Opus packet.
const PACKET_BYTES = 3840;
const BYTES_PER_FRAME = 4;
// Audio to collect before a stretch of playback starts, as a cushion against
// uneven delivery from the capture helper.
const PRIME_BYTES = PACKET_BYTES * 3;
// The capture runs on the sound card's clock and the player on the system
// clock. If the queue ever grows past this, drop the oldest audio to catch up.
const MAX_QUEUE_BYTES = PACKET_BYTES * 15;
// Mixer level (0 to 1) that keeps Soloist from being heard on this PC.
const INAUDIBLE_LOCAL_VOLUME = '0.0001';
// Soloist's exit code when its build is more than 90 days old.
const EXIT_BUILD_EXPIRED = 10;

/**
 * Runs Spotify Soloist (Spotify's official headless Spotify Connect player) and
 * exposes what it plays as a Discord audio player.
 *
 *   Soloist -> Windows audio -> capture helper (that process only) -> Opus -> AudioPlayer
 *
 * Soloist can only play to a sound device, so a small helper program records
 * the sound of the Soloist process and writes it to its stdout as 48 kHz PCM.
 * The helper stops writing while Soloist is silent, which lets the player go
 * idle between songs and while paused. It also turns Soloist down to an
 * inaudible level on this PC (unless LOCAL_SOUND is on) and makes up for that
 * in the captured audio.
 *
 * Emits `track` (description) when a track starts playing.
 */
export class SpotifyAudio extends EventEmitter {
  #config;
  #soloist = null;
  #capture = null;
  #encoder = new opus.OpusEncoder(48000, 2);
  #pcm = Buffer.alloc(0);
  #stream = null;
  #wanted = false;
  #primed = false;
  #stopping = false;
  #quickExits = 0;

  constructor(config) {
    super();
    this.#config = config;
    this.player = createAudioPlayer({
      behaviors: {
        // Keep consuming audio with nobody connected, like a speaker left on.
        noSubscriber: NoSubscriberBehavior.Play,
        // Ride out short gaps before going idle.
        maxMissedFrames: 25,
      },
    });
    this.player.on('error', (error) => console.error('[audio] player error:', error.message));
    this.player.on(AudioPlayerStatus.Playing, () => console.log('[audio] Spotify audio is flowing.'));
    // Spotify paused or stopped: the old stream is gone, so wait on a fresh one.
    this.player.on(AudioPlayerStatus.Idle, () => {
      console.log('[audio] Spotify audio stopped.');
      this.#attachStream();
    });
  }

  async start() {
    for (const [label, file, hint] of [
      ['Spotify Soloist', this.#config.soloistPath, 'Download it from Spotify (see README) or set SOLOIST_PATH in .env.'],
      ['The audio capture helper', this.#config.capturePath, 'Build it with "cargo build --release" in the capture folder.'],
    ]) {
      if (!existsSync(file)) throw new Error(`${label} was not found at "${file}". ${hint}`);
    }
    mkdirSync(this.#config.soloistDataDir, { recursive: true });
    mkdirSync(this.#config.soloistCacheDir, { recursive: true });
    this.#stopLeftoverSoloist();
    this.#attachStream();
    this.#startSoloist();
  }

  stop() {
    this.#stopping = true;
    this.#capture?.kill();
    this.#soloist?.kill();
  }

  /**
   * If the bot was killed without a clean shutdown, its Soloist keeps running
   * and holds the data folder, so a new one cannot start. Soloist records its
   * process id in the data folder; stop that process if it is still a Soloist.
   */
  #stopLeftoverSoloist() {
    try {
      const pid = Number.parseInt(readFileSync(path.join(this.#config.soloistDataDir, 'soloist.pid'), 'utf8'), 10);
      if (!Number.isInteger(pid) || pid <= 0) return;
      const listing = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      if (!listing.toLowerCase().startsWith('"soloist.exe"')) return;
      console.log(`[soloist] Stopping a Soloist left over from an earlier run (process ${pid}).`);
      process.kill(pid);
    } catch {
      // No pid file, or the process is already gone.
    }
  }

  /**
   * Give the player a fresh Opus packet stream. The player destroys its stream
   * when it goes idle, so each stretch of playback gets its own.
   */
  #attachStream() {
    if (this.#stopping) return;
    this.#stream?.destroy();
    this.#wanted = false;
    this.#primed = false;

    const stream = new Readable({
      objectMode: true,
      // Hold a single encoded packet; the rest stays in the PCM queue.
      highWaterMark: 1,
      read: () => {
        if (this.#stream !== stream) return;
        this.#wanted = true;
        this.#pump();
      },
    });
    stream.on('error', () => {});
    this.#stream = stream;

    // No padding frames: go idle as soon as the audio runs dry, so the bot's
    // speaking indicator turns off while Spotify is paused.
    const resource = createAudioResource(stream, {
      inputType: StreamType.Opus,
      silencePaddingFrames: 0,
    });
    // The player sits in "buffering" until Spotify actually plays something.
    this.player.play(resource);
  }

  /** Encode queued audio for as long as the player wants packets. */
  #pump() {
    if (!this.#primed) {
      if (this.#pcm.length < PRIME_BYTES) return;
      this.#primed = true;
    }
    let offset = 0;
    while (this.#wanted && this.#pcm.length - offset >= PACKET_BYTES) {
      const packet = this.#encoder.encode(this.#pcm.subarray(offset, offset + PACKET_BYTES));
      offset += PACKET_BYTES;
      this.#wanted = this.#stream.push(packet);
    }
    if (offset > 0) this.#pcm = this.#pcm.subarray(offset);
  }

  #startSoloist() {
    const startedAt = Date.now();
    const child = spawn(
      this.#config.soloistPath,
      [
        '--device-name', this.#config.deviceName,
        '--data-dir', this.#config.soloistDataDir,
        '--cache-dir', this.#config.soloistCacheDir,
        '--cache-size', '200',
        '--initial-volume', String(this.#config.initialVolume),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    this.#soloist = child;

    const onLine = (line) => {
      // Drop Soloist's own timestamp prefix.
      const text = line.replace(/^\d{4}-\d\d-\d\d [\d:.]+: /, '');
      if (!text.trim()) return;
      console.log(`[soloist] ${text}`);
      if (text.startsWith('waiting for login')) {
        console.log(
          `\n[soloist] One-time pairing: open the Spotify app on the same network as this PC, ` +
            `open the device picker and choose "${this.#config.deviceName}".\n`,
        );
      }
      if (/api key/i.test(text) && /missing|invalid|not set|no /i.test(text)) {
        console.log(`[soloist] Save your Soloist API key with:  "${this.#config.soloistPath}" setup-api-key --data-dir "${this.#config.soloistDataDir}"`);
      }
      const playing = text.match(/^playing \S+ "(.+)" by "(.+)" \[/);
      if (playing) this.emit('track', `${playing[1]} by ${playing[2]}`);
    };
    createInterface({ input: child.stdout }).on('line', onLine);
    createInterface({ input: child.stderr }).on('line', onLine);

    child.on('spawn', () => this.#startCapture(child));
    child.on('error', (error) => console.error('[soloist] failed to start:', error.message));
    child.on('close', (code) => {
      if (this.#soloist !== child) return;
      this.#capture?.kill();
      if (this.#stopping) return;

      if (code === EXIT_BUILD_EXPIRED) {
        console.error(
          '[soloist] This Soloist build has expired (builds last 90 days). Download the current ' +
            `build from Spotify, replace "${this.#config.soloistPath}" and restart the bot.`,
        );
        return;
      }
      this.#quickExits = Date.now() - startedAt < 10_000 ? this.#quickExits + 1 : 0;
      const delay = Math.min(60_000, 2_000 * 2 ** Math.min(this.#quickExits, 5));
      console.error(`[soloist] exited (code ${code}); restarting in ${delay / 1000}s.`);
      setTimeout(() => {
        if (!this.#stopping) this.#startSoloist();
      }, delay);
    });
  }

  /** Record the sound of the given Soloist process into the PCM queue. */
  #startCapture(soloist) {
    if (this.#stopping || this.#soloist !== soloist || soloist.exitCode !== null) return;
    // Hold Soloist's slider in the Windows volume mixer at this level; the
    // helper amplifies its capture back up, so Discord gets full volume.
    const localVolume = this.#config.localSound ? '1' : INAUDIBLE_LOCAL_VOLUME;
    const child = spawn(this.#config.capturePath, [String(soloist.pid), '--local-volume', localVolume], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.#capture = child;
    this.#pcm = Buffer.alloc(0);

    child.stdout.on('data', (chunk) => {
      if (this.#capture !== child) return;
      this.#pcm = this.#pcm.length ? Buffer.concat([this.#pcm, chunk]) : chunk;
      if (this.#pcm.length > MAX_QUEUE_BYTES) {
        // Fell behind: skip ahead, staying on a sample-frame boundary.
        const drop = this.#pcm.length - PRIME_BYTES;
        this.#pcm = this.#pcm.subarray(drop - (drop % BYTES_PER_FRAME));
      }
      this.#pump();
    });
    createInterface({ input: child.stderr }).on('line', (line) => console.log(`[capture] ${line}`));
    child.on('error', (error) => console.error('[capture] failed to start:', error.message));
    child.on('close', (code) => {
      if (this.#stopping || this.#capture !== child) return;
      console.error(`[capture] exited (code ${code}); restarting in 2s.`);
      setTimeout(() => this.#startCapture(soloist), 2_000);
    });
  }
}
