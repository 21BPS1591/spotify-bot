import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
].join(' ');

const ACCOUNTS = 'https://accounts.spotify.com';
const API = 'https://api.spotify.com/v1';

const base64url = (buffer) => buffer.toString('base64url');

/** An error whose message is safe to show to the person who ran the command. */
export class SpotifyError extends Error {}

/**
 * Spotify Web API client for the account owner: finds the bot's Connect
 * device and controls playback on it. Uses the Authorization Code + PKCE flow,
 * so only a client ID is needed (no client secret).
 */
export class SpotifyApi {
  #clientId;
  #port;
  #tokenFile;
  #deviceName;
  #token = null; // { access_token, refresh_token, expires_at }
  #refreshing = null;

  constructor({ clientId, port, tokenFile, deviceName }) {
    this.#clientId = clientId;
    this.#port = port;
    this.#tokenFile = tokenFile;
    this.#deviceName = deviceName;
  }

  get configured() {
    return Boolean(this.#clientId);
  }

  get ready() {
    return Boolean(this.#token?.refresh_token);
  }

  get #redirectUri() {
    return `http://127.0.0.1:${this.#port}/callback`;
  }

  /** Load the saved token, or run the one-time browser authorization. */
  async init() {
    if (!this.configured) return;
    if (existsSync(this.#tokenFile)) {
      try {
        this.#token = JSON.parse(readFileSync(this.#tokenFile, 'utf8'));
      } catch {
        this.#token = null;
      }
    }
    if (!this.ready) await this.#authorize();
  }

  #saveToken(response) {
    this.#token = {
      access_token: response.access_token,
      // Spotify may or may not rotate the refresh token; keep the old one if not.
      refresh_token: response.refresh_token ?? this.#token?.refresh_token,
      expires_at: Date.now() + (response.expires_in - 60) * 1000,
    };
    writeFileSync(this.#tokenFile, JSON.stringify(this.#token, null, 2));
  }

  async #tokenRequest(params) {
    const response = await fetch(`${ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.#clientId, ...params }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error_description || body.error || `HTTP ${response.status}`);
      error.code = body.error;
      throw error;
    }
    return body;
  }

  #authorize() {
    const verifier = base64url(randomBytes(64));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    const state = base64url(randomBytes(16));
    const url =
      `${ACCOUNTS}/authorize?` +
      new URLSearchParams({
        response_type: 'code',
        client_id: this.#clientId,
        scope: SCOPES,
        redirect_uri: this.#redirectUri,
        code_challenge_method: 'S256',
        code_challenge: challenge,
        state,
      });

    return new Promise((resolve, reject) => {
      const server = createServer(async (req, res) => {
        const requestUrl = new URL(req.url, this.#redirectUri);
        if (requestUrl.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        const finish = (status, message, error) => {
          res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(message);
          server.close();
          if (error) reject(error);
          else resolve();
        };
        const code = requestUrl.searchParams.get('code');
        if (requestUrl.searchParams.get('state') !== state || !code) {
          const reason = requestUrl.searchParams.get('error') || 'state mismatch';
          finish(400, `Spotify authorization failed: ${reason}`, new Error(`Spotify authorization failed: ${reason}`));
          return;
        }
        try {
          this.#saveToken(
            await this.#tokenRequest({
              grant_type: 'authorization_code',
              code,
              redirect_uri: this.#redirectUri,
              code_verifier: verifier,
            }),
          );
          console.log('[spotify-api] Authorized. Playback commands are enabled.\n');
          finish(200, 'Spotify connected. You can close this tab and go back to Discord.');
        } catch (error) {
          finish(500, `Spotify authorization failed: ${error.message}`, error);
        }
      });
      server.on('error', (error) => {
        reject(new Error(`Could not listen on port ${this.#port} for the Spotify login: ${error.message}`));
      });
      server.listen(this.#port, '127.0.0.1', () => {
        console.log('\n[spotify-api] Approve playback control in the browser window that opens.');
        console.log(`[spotify-api] If no window opens, browse to:\n${url}\n`);
        openInBrowser(url);
      });
    });
  }

  async #accessToken() {
    if (!this.ready) {
      throw new SpotifyError('Spotify playback control is not authorized yet. Check the bot console for the login link.');
    }
    if (Date.now() < this.#token.expires_at) return this.#token.access_token;

    this.#refreshing ??= this.#tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: this.#token.refresh_token,
    })
      .then((response) => this.#saveToken(response))
      .catch((error) => {
        if (error.code === 'invalid_grant') {
          this.#token = null;
          throw new SpotifyError(
            'Spotify authorization expired. Delete cache/spotify-api-token.json and restart the bot to log in again.',
          );
        }
        throw error;
      })
      .finally(() => {
        this.#refreshing = null;
      });
    await this.#refreshing;
    return this.#token.access_token;
  }

  async #request(method, path, { query, body } = {}) {
    const token = await this.#accessToken();
    const url = new URL(API + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Player endpoints sometimes answer with a non-JSON body; ignore it.
    }
    if (!response.ok) {
      if (response.status === 429) {
        throw new SpotifyError(`Spotify is rate limiting the bot. Try again in ${response.headers.get('retry-after') ?? 'a few'} seconds.`);
      }
      throw new SpotifyError(`Spotify said: ${data?.error?.message || `HTTP ${response.status}`}`);
    }
    return data;
  }

  /** ID of the bot's Connect device. It can take a few seconds to register after start. */
  async #deviceId() {
    for (let attempt = 0; attempt < 6; attempt++) {
      const data = await this.#request('GET', '/me/player/devices');
      const device = data?.devices?.find((d) => d.name === this.#deviceName);
      if (device) return device.id;
      await sleep(1500);
    }
    throw new SpotifyError(
      `Spotify does not list a device called "${this.#deviceName}" yet. Give the bot a few seconds after start and try again.`,
    );
  }

  /** Read-only Web API request, for looking up details of tracks, albums and so on. */
  get(path, query) {
    return this.#request('GET', path, { query });
  }

  /**
   * Turn a Spotify link, URI or search text into something playable:
   * `{ uri, single, label }`, where `single` is false for albums and playlists.
   */
  async resolve(input, { tracksOnly = false } = {}) {
    const link =
      input.match(/open\.spotify\.com\/(?:intl-[\w-]+\/)?(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]+)/) ||
      input.match(/^spotify:(track|album|playlist|artist|episode|show):([A-Za-z0-9]+)$/);

    if (link) {
      const [, type, id] = link;
      const uri = `spotify:${type}:${id}`;
      if (type === 'track') {
        const track = await this.#request('GET', `/tracks/${id}`).catch(() => null);
        return { uri, single: true, label: track ? describeTrack(track) : 'that track' };
      }
      if (type === 'episode') return { uri, single: true, label: 'that episode' };
      if (tracksOnly) throw new SpotifyError('Only single tracks can be added to the queue.');
      return { uri, single: false, label: `that ${type}` };
    }

    const data = await this.#request('GET', '/search', { query: { q: input, type: 'track', limit: 1 } });
    const track = data?.tracks?.items?.[0];
    if (!track) throw new SpotifyError(`No track found for "${input}".`);
    return { uri: track.uri, single: true, label: describeTrack(track) };
  }

  /** Play something returned by `resolve`. */
  async play(item) {
    await this.#request('PUT', '/me/player/play', {
      query: { device_id: await this.#deviceId() },
      body: item.single ? { uris: [item.uri] } : { context_uri: item.uri },
    });
  }

  /** Queue a track returned by `resolve`. */
  async queue(item) {
    await this.#request('POST', '/me/player/queue', {
      query: { uri: item.uri, device_id: await this.#deviceId() },
    });
  }

  /** Make the bot the device the account plays on, without starting playback. */
  async select() {
    await this.#request('PUT', '/me/player', { body: { device_ids: [await this.#deviceId()], play: false } });
  }

  async resume() {
    await this.#request('PUT', '/me/player/play', { query: { device_id: await this.#deviceId() } });
  }

  async pause() {
    await this.#request('PUT', '/me/player/pause', { query: { device_id: await this.#deviceId() } });
  }

  async next() {
    await this.#request('POST', '/me/player/next', { query: { device_id: await this.#deviceId() } });
  }

  async previous() {
    await this.#request('POST', '/me/player/previous', { query: { device_id: await this.#deviceId() } });
  }

  async setVolume(percent) {
    await this.#request('PUT', '/me/player/volume', {
      query: { volume_percent: percent, device_id: await this.#deviceId() },
    });
  }

  /** What the account is playing right now, on any device. Null when nothing is. */
  async nowPlaying() {
    const data = await this.#request('GET', '/me/player');
    if (!data?.item) return null;
    return {
      label: data.item.artists ? describeTrack(data.item) : data.item.name,
      url: data.item.external_urls?.spotify,
      isPlaying: data.is_playing,
      progressMs: data.progress_ms ?? 0,
      durationMs: data.item.duration_ms ?? 0,
      deviceName: data.device?.name,
      onBot: data.device?.name === this.#deviceName,
    };
  }
}

function describeTrack(track) {
  const artists = (track.artists ?? []).map((artist) => artist.name).join(', ');
  return artists ? `${track.name} by ${artists}` : track.name;
}

function openInBrowser(url) {
  const [command, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    // The link is printed to the console as a fallback.
  }
}
