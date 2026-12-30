import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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

const emptyStats = () => ({ packets: 0, droppedBytes: 0, stops: 0, peak: 0, sumSquares: 0, samples: 0, maxQueueBytes: 0 });

/**
 * Runs Spotify Soloist (Spotify's official headless Spotify Connect player) and
 * exposes what it plays as a Discord audio player.
 *
 *   Soloist -> Windows audio -> capture helper (that process only) -> Opus -> AudioPlayer
 *
 * With ON_DEMAND on, Soloist only runs between `wake()` and `sleep()`; the
 * speaker is not visible in Spotify the rest of the time.
 *
 * Soloist can only play to a sound device, so a small helper program records
 * the sound of the Soloist process and writes it to its stdout as 48 kHz PCM.
 * The helper stops writing while Soloist is silent, which lets the player go
 * idle between songs and while paused. It also turns Soloist down to an
 * inaudible level on this PC (unless LOCAL_SOUND is on) and makes up for that
 * in the captured audio.
 *
 * Emits:
 *   `track` (description)  a different track was loaded
 *   `soloist` (message)    an event from Soloist's local control interface
 *   `stopped`              Soloist is no longer running
 *   `lifecycle` (component, event, severity, detail, code)  starts, exits and errors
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
  #events = null;
  #awake = false; // whether Soloist is meant to be running
  #ready = Promise.resolve(); // settles once Soloist has signed in to Spotify
  #signedIn = () => {};
  #dying = Promise.resolve(); // settles once a stopped Soloist is really gone
  #trackUri = '';
  #stats = emptyStats();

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
    this.player.on('error', (error) => {
      console.error('[audio] player error:', error.message);
      this.emit('lifecycle', 'audio', 'player_error', 'error', error.message);
    });
    this.player.on(AudioPlayerStatus.Playing, () => console.log('[audio] Spotify audio is flowing.'));
    // Spotify paused or stopped: the old stream is gone, so wait on a fresh one.
    this.player.on(AudioPlayerStatus.Idle, () => {
      console.log('[audio] Spotify audio stopped.');
      this.#stats.stops++;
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
    if (!this.#config.onDemand) this.wake();
  }

  /** Whether the Spotify player is running (always, unless ON_DEMAND is on). */
  get awake() {
    return this.#awake;
  }

  /**
   * Start the Spotify player if it is not running. The promise settles once it
   * has signed in to Spotify, or after 15 seconds whatever happened.
   */
  wake() {
    if (this.#stopping || this.#awake) return this.#ready;
    this.#awake = true;
    this.#ready = new Promise((resolve) => {
      this.#signedIn = resolve;
      setTimeout(resolve, 15_000);
    });
    if (this.#config.onDemand) console.log('[soloist] Starting the Spotify player.');
    this.#dying.then(() => {
      if (this.#awake && !this.#stopping) this.#startSoloist();
    });
    return this.#ready;
  }

  /** Stop the Spotify player until the next `wake()`. */
  sleep() {
    if (!this.#awake || this.#stopping) return;
    this.#awake = false;
    console.log('[soloist] Nobody is listening: the Spotify player is off until it is needed again.');
    const soloist = this.#soloist;
    if (soloist && soloist.exitCode === null) {
      this.#dying = new Promise((resolve) => soloist.once('close', resolve));
    }
    this.#halt();
  }

  stop() {
    this.#stopping = true;
    this.#halt();
  }

  #halt() {
    this.#events?.close();
    const capture = this.#capture;
    this.#capture = null;
    capture?.kill();
    this.#soloist?.kill();
  }

  /** Soloist's version line, or '' if it cannot be run. */
  soloistVersion() {
    try {
      return execFileSync(this.#config.soloistPath, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
        .split(/\r?\n/)[0]
        .trim();
    } catch {
      return '';
    }
  }

  /** Audio figures since the last call: packets sent, audio dropped, loudness. */
  takeStats() {
    const stats = this.#stats;
    this.#stats = emptyStats();
    return stats;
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
      const pcm = this.#pcm.subarray(offset, offset + PACKET_BYTES);
      const packet = this.#encoder.encode(pcm);
      offset += PACKET_BYTES;
      // Loudness, from the left channel of every other sample: plenty for a level meter.
      const stats = this.#stats;
      for (let i = 0; i < PACKET_BYTES; i += 8) {
        const sample = pcm.readInt16LE(i);
        const size = sample < 0 ? -sample : sample;
        if (size > stats.peak) stats.peak = size;
        stats.sumSquares += sample * sample;
      }
      stats.samples += PACKET_BYTES / 8;
      stats.packets++;
      this.#wanted = this.#stream.push(packet);
    }
    if (offset > 0) this.#pcm = this.#pcm.subarray(offset);
  }

  #startSoloist() {
    const startedAt = Date.now();
    // Soloist writes the port of its control interface here; drop the one from the last run.
    for (const name of ['ws.port', 'ws.addr']) rmSync(path.join(this.#config.soloistDataDir, name), { force: true });
    const child = spawn(
      this.#config.soloistPath,
      [
        '--device-name', this.#config.deviceName,
        '--data-dir', this.#config.soloistDataDir,
        '--cache-dir', this.#config.soloistCacheDir,
        '--cache-size', '200',
        '--initial-volume', String(this.#config.initialVolume),
        // Local control interface on a free port: the source of playback events.
        '--ws', '127.0.0.1:0',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    this.#soloist = child;

    const onLine = (line) => {
      // Drop Soloist's own timestamp prefix.
      const text = line.replace(/^\d{4}-\d\d-\d\d [\d:.]+: /, '');
      if (!text.trim()) return;
      console.log(`[soloist] ${text}`);
      if (text.startsWith('logged in as')) this.#signedIn();
      if (text.startsWith('waiting for login')) {
        console.log(
          `\n[soloist] One-time pairing: open the Spotify app on the same network as this PC, ` +
            `open the device picker and choose "${this.#config.deviceName}".\n`,
        );
      }
      if (/api key/i.test(text) && /missing|invalid|not set|no /i.test(text)) {
        console.log(`[soloist] Save your Soloist API key with:  "${this.#config.soloistPath}" setup-api-key --data-dir "${this.#config.soloistDataDir}"`);
      }
      // Only needed while the control interface is not connected.
      const playing = !this.#events && text.match(/^playing \S+ "(.+)" by "(.+)" \[/);
      if (playing) this.emit('track', `${playing[1]} by ${playing[2]}`);
    };
    createInterface({ input: child.stdout }).on('line', onLine);
    createInterface({ input: child.stderr }).on('line', onLine);

    child.on('spawn', () => {
      this.emit('lifecycle', 'soloist', 'started', 'info', `process ${child.pid}`);
      this.#startCapture(child);
      this.#connectEvents(child);
    });
    child.on('error', (error) => {
      console.error('[soloist] failed to start:', error.message);
      this.emit('lifecycle', 'soloist', 'start_failed', 'error', error.message);
    });
    child.on('close', (code) => {
      if (this.#soloist !== child) return;
      this.#capture?.kill();
      this.#trackUri = '';
      this.emit('stopped');
      if (this.#stopping) return;
      if (!this.#awake) {
        this.emit('lifecycle', 'soloist', 'stopped', 'info', 'nobody listening');
        return;
      }
      this.emit('lifecycle', 'soloist', code === EXIT_BUILD_EXPIRED ? 'build_expired' : 'exited', 'error', '', code ?? '');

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
        if (!this.#stopping && this.#awake && this.#soloist === child) this.#startSoloist();
      }, delay);
    });
  }

  /** Follow Soloist's control interface, which reports every change in playback. */
  #connectEvents(soloist, attempt = 0) {
    if (this.#stopping || this.#soloist !== soloist || soloist.exitCode !== null) return;
    let port = 0;
    try {
      port = Number.parseInt(readFileSync(path.join(this.#config.soloistDataDir, 'ws.port'), 'utf8'), 10);
    } catch {
      // Not written yet.
    }
    if (!port) {
      if (attempt === 30) console.error('[soloist] The control interface did not start; playback details will be missing.');
      setTimeout(() => this.#connectEvents(soloist, attempt + 1), 1_000);
      return;
    }
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    socket.addEventListener('open', () => {
      this.#events = socket;
    });
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'auth_state' && message.logged_in) this.#signedIn();
      const item = message.type === 'track_changed' || message.type === 'playback_state' ? message.item : null;
      if (item?.uri && item.uri !== this.#trackUri) {
        this.#trackUri = item.uri;
        const info = item.decorations ?? {};
        const artists = (info.creators ?? []).map((creator) => creator.entity?.decorations?.identity?.name).filter(Boolean);
        const name = info.identity?.name ?? 'Spotify';
        this.emit('track', artists.length ? `${name} by ${artists.join(', ')}` : name);
      }
      this.emit('soloist', message);
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', () => {
      if (this.#events === socket) this.#events = null;
      setTimeout(() => this.#connectEvents(soloist), 2_000);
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
      if (this.#pcm.length > this.#stats.maxQueueBytes) this.#stats.maxQueueBytes = this.#pcm.length;
      if (this.#pcm.length > MAX_QUEUE_BYTES) {
        // Fell behind: skip ahead, staying on a sample-frame boundary.
        let drop = this.#pcm.length - PRIME_BYTES;
        drop -= drop % BYTES_PER_FRAME;
        this.#stats.droppedBytes += drop;
        this.#pcm = this.#pcm.subarray(drop);
      }
      this.#pump();
    });
    createInterface({ input: child.stderr }).on('line', (line) => console.log(`[capture] ${line}`));
    child.on('spawn', () => this.emit('lifecycle', 'capture', 'started', 'info', `process ${child.pid}`));
    child.on('error', (error) => {
      console.error('[capture] failed to start:', error.message);
      this.emit('lifecycle', 'capture', 'start_failed', 'error', error.message);
    });
    child.on('close', (code) => {
      if (this.#stopping || this.#capture !== child) return;
      // Expected when Soloist itself stopped; an error otherwise.
      if (soloist.exitCode === null) this.emit('lifecycle', 'capture', 'exited', 'error', '', code ?? '');
      console.error(`[capture] exited (code ${code}); restarting in 2s.`);
      setTimeout(() => this.#startCapture(soloist), 2_000);
    });
  }
}
