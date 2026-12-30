import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * Records what the bot does as CSV tables for reporting (Power BI, Excel).
 *
 *   data/*.csv           one file per table; facts are append-only
 *   data/raw/*.jsonl     every event as it arrived, in case a table lacks something
 *   data/state/          working files of this module (not for reporting)
 *
 * See DATA.md for what each table and column means.
 */

// Column order of every table. Adding a column here upgrades existing files.
const SCHEMA = {
  plays: [
    'play_id', 'started_utc', 'started_local', 'date', 'hour', 'ended_utc', 'ended_local',
    'track_id', 'track_uri', 'track_name', 'artist_names', 'primary_artist_id', 'album_id', 'album_name', 'item_type',
    'duration_ms', 'listened_ms', 'completion_pct', 'counted_as_stream', 'finished', 'skipped',
    'start_position_ms', 'end_position_ms',
    'start_reason', 'started_by_user_id', 'request_query', 'command_id', 'queue_source',
    'end_reason', 'ended_by_user_id',
    'context_uri', 'context_type', 'context_name', 'context_started_by_user_id',
    'shuffle', 'smart_shuffle', 'repeat', 'volume_start', 'volume_end', 'audio_quality',
    'pause_count', 'paused_ms', 'seek_count',
    'heard_in_discord', 'voice_ms', 'guild_id', 'channel_id',
    'listeners_start', 'listeners_peak', 'listeners_unique', 'listener_ms',
    'voice_session_id', 'bot_session_id',
  ],
  listens: [
    'listen_id', 'play_id', 'user_id', 'guild_id', 'channel_id', 'voice_session_id', 'track_id',
    'started_utc', 'started_local', 'date', 'hour',
    'heard_ms', 'deafened_ms', 'heard_pct_of_track', 'present_at_start', 'present_at_end', 'bot_session_id',
  ],
  commands: [
    'command_id', 'at_utc', 'at_local', 'date', 'hour', 'guild_id', 'channel_id', 'user_id',
    'command', 'query', 'options_json', 'result', 'reply', 'error', 'response_ms',
    'resolved_uri', 'resolved_type', 'resolved_label', 'user_voice_channel_id', 'bot_in_voice', 'bot_session_id',
  ],
  voice_sessions: [
    'voice_session_id', 'guild_id', 'channel_id', 'joined_utc', 'joined_local', 'date', 'left_utc', 'left_local',
    'duration_s', 'start_reason', 'started_by_user_id', 'end_reason', 'ended_by_user_id',
    'plays', 'music_ms', 'listeners_peak', 'listeners_unique', 'listener_ms', 'bot_session_id',
  ],
  presence: [
    'presence_id', 'voice_session_id', 'guild_id', 'channel_id', 'user_id',
    'joined_utc', 'joined_local', 'date', 'left_utc', 'left_local',
    'duration_s', 'heard_ms', 'there_when_bot_joined', 'end_reason', 'bot_session_id',
  ],
  playback_events: [
    'event_id', 'at_utc', 'at_local', 'date', 'event', 'value', 'previous_value', 'position_ms',
    'track_id', 'play_id', 'by_user_id', 'command_id', 'bot_session_id',
  ],
  health: [
    'at_utc', 'at_local', 'date', 'in_voice', 'voice_channels', 'listeners', 'player_status',
    'audio_ms', 'packets', 'dropped_ms', 'audio_stops', 'peak_dbfs', 'rms_dbfs', 'queue_ms_max',
    'voice_ping_ms', 'voice_udp_ping_ms', 'gateway_ping_ms', 'cpu_pct', 'memory_mb', 'bot_session_id',
  ],
  system_events: [
    'event_id', 'at_utc', 'at_local', 'date', 'component', 'event', 'severity', 'detail', 'code', 'bot_session_id',
  ],
  bot_sessions: [
    'bot_session_id', 'started_utc', 'started_local', 'date', 'ended_utc', 'ended_local', 'uptime_s', 'end_reason',
    'plays', 'commands', 'voice_sessions', 'music_ms',
    'bot_version', 'node_version', 'soloist_version', 'device_name', 'os', 'timezone', 'utc_offset_min',
  ],
  dim_tracks: [
    'track_id', 'track_uri', 'name', 'item_type', 'duration_ms', 'explicit', 'isrc', 'isrc_country', 'popularity',
    'track_number', 'disc_number', 'album_id', 'album_name', 'album_type', 'release_date', 'release_year',
    'primary_artist_id', 'primary_artist_name', 'artist_names', 'artist_count',
    'cover_url', 'spotify_url', 'first_played_utc', 'details_loaded',
  ],
  dim_albums: [
    'album_id', 'album_uri', 'name', 'album_type', 'release_date', 'release_year', 'total_tracks',
    'label', 'upc', 'copyright', 'popularity', 'artist_names', 'cover_url', 'spotify_url', 'details_loaded',
  ],
  dim_artists: [
    'artist_id', 'artist_uri', 'name', 'genres', 'popularity', 'followers', 'image_url', 'spotify_url', 'details_loaded',
  ],
  track_artists: ['track_id', 'artist_id', 'position'],
  dim_contexts: [
    'context_uri', 'context_type', 'context_id', 'name', 'owner_name', 'description', 'public', 'collaborative',
    'followers', 'total_items', 'cover_url', 'spotify_url', 'details_loaded',
  ],
  dim_users: [
    'user_id', 'username', 'global_name', 'display_name', 'is_bot', 'avatar_url', 'first_seen_utc', 'last_seen_utc',
  ],
  dim_guilds: ['guild_id', 'name', 'member_count', 'icon_url', 'first_seen_utc'],
  dim_channels: ['channel_id', 'guild_id', 'name', 'type', 'category', 'bitrate', 'user_limit', 'first_seen_utc'],
  dim_date: [
    'date', 'year', 'quarter', 'month', 'month_name', 'year_month', 'day', 'week', 'weekday', 'weekday_name', 'is_weekend',
  ],
};

// Lookup tables are rewritten whole from memory: table -> (store key, id column).
const DIMS = {
  dim_tracks: 'tracks',
  dim_albums: 'albums',
  dim_artists: 'artists',
  track_artists: 'trackArtists',
  dim_contexts: 'contexts',
  dim_users: 'users',
  dim_guilds: 'guilds',
  dim_channels: 'channels',
};

const TICK_MS = 1_000;
const HEARTBEAT_MS = 10_000;
const HEALTH_MS = 60_000;
// How long after a command a change in playback is put down to that command.
const INTENT_WINDOW_MS = 10_000;
const QUEUE_MEMORY_MS = 12 * 3_600_000;
// A track that got this close to its end counts as played to the end.
const END_SLACK_MS = 4_000;
// Spotify's own threshold for a play to count as a stream.
const STREAM_MS = 30_000;
// A jump in position larger than this is a seek.
const SEEK_MS = 3_000;
const SKIP_REASONS = new Set(['command_skip', 'command_previous', 'command_play', 'changed_in_app']);
const BOM = '\uFEFF';

const pad = (n) => String(n).padStart(2, '0');
const utc = (ms) => (ms ? new Date(ms).toISOString().slice(0, 19).replace('T', ' ') : '');
const localDate = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const local = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${localDate(ms)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const stamp = (ms, name) => ({ [`${name}_utc`]: utc(ms), [`${name}_local`]: local(ms) });
const day = (ms) => ({ date: localDate(ms), hour: ms ? new Date(ms).getHours() : '' });
const idOf = (uri) => (uri ? uri.split(':').pop() : '');
const typeOf = (uri) => {
  const parts = (uri ?? '').split(':');
  // spotify:user:<name>:collection is the account's Liked Songs.
  return parts[1] === 'user' ? (parts[3] ?? 'user') : (parts[1] ?? '');
};
const round = (n, places = 0) => Math.round(n * 10 ** places) / 10 ** places;
const fullDate = (value) => {
  if (!value) return '';
  if (/^\d{4}$/.test(value)) return `${value}-01-01`;
  if (/^\d{4}-\d\d$/.test(value)) return `${value}-01`;
  return value;
};
const largest = (images) =>
  [...(images ?? [])].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url ?? '';

/** The parts of a Soloist item that the tables use. */
function describeItem(item) {
  const info = item.decorations ?? {};
  const album = info.parent?.entity;
  const covers = info.visual_identity?.cover ?? [];
  return {
    uri: item.uri,
    id: idOf(item.uri),
    type: item.entity_type || typeOf(item.uri),
    name: info.identity?.name ?? '',
    durationMs: info.playback?.duration_ms ?? 0,
    album: { id: idOf(album?.uri), uri: album?.uri ?? '', name: album?.decorations?.identity?.name ?? '' },
    artists: (info.creators ?? [])
      .map((creator) => ({ id: idOf(creator.entity?.uri), uri: creator.entity?.uri, name: creator.entity?.decorations?.identity?.name ?? '' }))
      .filter((artist) => artist.id),
    cover: (covers.find((c) => c.size === 'large') ?? covers.find((c) => c.size === 'default') ?? covers[0])?.url,
  };
}

export const newId = (prefix) => `${prefix}${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  // One row per line, whatever people type into a command.
  let text = String(value).replace(/[\r\n\t]+/g, ' ');
  // Text written by other people must not turn into a formula when the file is opened in Excel.
  if (/^[=+\-@]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** The CSV files. Never throws: a row that cannot be written now is written later. */
class Tables {
  #dir;
  #pending = new Map(); // table -> lines waiting for a locked file
  #whole = new Map(); // table -> full text waiting for a locked file

  constructor(dir) {
    this.#dir = dir;
    mkdirSync(path.join(dir, 'pending'), { recursive: true });
    for (const table of Object.keys(SCHEMA)) {
      try {
        this.#prepare(table);
      } catch (error) {
        console.error(`[data] Could not prepare ${table}.csv: ${error.message}`);
      }
    }
    // Rows that could not be written before the last shutdown.
    for (const name of readdirSync(path.join(dir, 'pending'))) {
      const table = name.replace(/\.csv$/, '');
      const file = path.join(dir, 'pending', name);
      if (!SCHEMA[table]) continue;
      try {
        appendFileSync(this.#file(table), readFileSync(file, 'utf8'));
        rmSync(file);
      } catch {
        // Still locked; try again on the next start.
      }
    }
  }

  #file(table) {
    return path.join(this.#dir, `${table}.csv`);
  }

  #header(table) {
    return `${SCHEMA[table].join(',')}\r\n`;
  }

  #line(table, row) {
    return `${SCHEMA[table].map((column) => csvCell(row[column])).join(',')}\r\n`;
  }

  /** Create the file, or bring a file from an older version up to the current columns. */
  #prepare(table) {
    const file = this.#file(table);
    if (!existsSync(file)) {
      writeFileSync(file, BOM + this.#header(table));
      return;
    }
    const start = Buffer.alloc(8192);
    const fd = openSync(file, 'r');
    const length = readSync(fd, start, 0, start.length, 0);
    closeSync(fd);
    const firstLine = start.toString('utf8', 0, length).replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0];
    if (firstLine === SCHEMA[table].join(',')) return;

    const rows = parseCsv(readFileSync(file, 'utf8'));
    const old = rows.shift() ?? [];
    mkdirSync(path.join(this.#dir, 'archive'), { recursive: true });
    copyFileSync(file, path.join(this.#dir, 'archive', `${table}-${Date.now()}.csv`));
    const body = rows
      .filter((cells) => cells.some(Boolean))
      .map((cells) => this.#line(table, Object.fromEntries(old.map((column, i) => [column, cells[i]]))));
    writeFileSync(file, BOM + this.#header(table) + body.join(''));
  }

  append(table, row) {
    const line = this.#line(table, row);
    const waiting = this.#pending.get(table);
    if (waiting?.length) {
      waiting.push(line); // keep rows in order
      return;
    }
    try {
      const file = this.#file(table);
      appendFileSync(file, existsSync(file) ? line : BOM + this.#header(table) + line);
    } catch {
      // Usually the file is open in Excel. Keep the row and try again shortly.
      this.#pending.set(table, [line]);
    }
  }

  replace(table, rows) {
    const text = BOM + this.#header(table) + rows.map((row) => this.#line(table, row)).join('');
    const file = this.#file(table);
    try {
      writeFileSync(`${file}.tmp`, text);
      renameSync(`${file}.tmp`, file);
      this.#whole.delete(table);
    } catch {
      this.#whole.set(table, text);
    }
  }

  retry() {
    for (const [table, lines] of this.#pending) {
      if (!lines.length) continue;
      try {
        appendFileSync(this.#file(table), lines.join(''));
        lines.length = 0;
      } catch {
        // Still locked.
      }
    }
    for (const [table, text] of this.#whole) {
      try {
        writeFileSync(this.#file(table), text);
        this.#whole.delete(table);
      } catch {
        // Still locked.
      }
    }
  }

  close() {
    this.retry();
    for (const [table, lines] of this.#pending) {
      if (!lines.length) continue;
      try {
        appendFileSync(path.join(this.#dir, 'pending', `${table}.csv`), lines.join(''));
      } catch {
        // Nothing more can be done.
      }
    }
  }
}

export class Analytics {
  #config;
  #tables;
  #dims;
  #dirtyDims = new Set();
  #dimsTimer = null;
  #session = null;
  #voice = new Map(); // guild id -> voice session
  #play = null;
  #lastEnd = null;
  #player = {
    status: 'idle',
    active: false,
    volume: null,
    shuffle: null,
    smartShuffle: null,
    repeat: null,
    quality: '',
    item: null,
    context: null,
    upcoming: [],
    loggedIn: null,
  };
  #intent = null;
  #queued = new Map(); // track uri -> who queued it
  #contextOwner = null;
  #lastTick = Date.now();
  #timers = [];
  #fetch = null;
  #healthSource = null;
  #cpu = process.cpuUsage();
  #cpuAt = Date.now();
  #attempted = new Set();
  #closed = false;

  constructor(config) {
    this.#config = config;
  }

  get enabled() {
    return true;
  }

  /** `fetch(path)` returns Spotify Web API data, or null while the API is not available. */
  setSpotifyFetch(fetch) {
    this.#fetch = fetch;
  }

  /** `source()` returns the audio and network figures for the last minute. */
  setHealthSource(source) {
    this.#healthSource = source;
  }

  /**
   * Start a bot session. Returns what was still going on if the last run ended
   * without a clean shutdown: `{ heartbeat, wasPlaying, wasActive, voice: [{ guildId, channelId }] }`.
   */
  start(meta = {}) {
    const dir = this.#config.dataDir;
    mkdirSync(path.join(dir, 'state'), { recursive: true });
    mkdirSync(path.join(dir, 'raw'), { recursive: true });
    this.#tables = new Tables(dir);
    try {
      this.#dims = JSON.parse(readFileSync(this.#dimsFile, 'utf8'));
    } catch {
      this.#dims = {};
    }
    for (const key of Object.values(DIMS)) this.#dims[key] ??= {};

    const recovered = this.#recover();
    const now = Date.now();
    this.#lastTick = now;
    this.#session = { id: newId('B'), startedAt: now, plays: 0, commands: 0, voiceSessions: 0, musicMs: 0, meta };
    this.#writeDates(now);
    for (const table of Object.keys(DIMS)) this.#dirtyDims.add(table);
    this.#saveDims();
    this.system('bot', 'started', 'info', `version ${meta.botVersion ?? ''}`.trim());
    if (recovered) {
      this.system('bot', 'recovered', 'warn', `The last run ended without a clean shutdown; its open records were closed at ${local(recovered.heartbeat)}.`);
    }
    this.#saveOpen();

    this.#timers = [
      setInterval(() => this.#advance(), TICK_MS),
      setInterval(() => {
        this.#saveOpen();
        this.#tables.retry();
      }, HEARTBEAT_MS),
      setInterval(() => this.#sampleHealth(), HEALTH_MS),
    ];
    for (const timer of this.#timers) timer.unref();
    console.log(`[data] Recording activity to ${dir}`);
    return recovered;
  }

  get #dimsFile() {
    return path.join(this.#config.dataDir, 'state', 'lookups.json');
  }

  get #openFile() {
    return path.join(this.#config.dataDir, 'state', 'open.json');
  }

  // ------------------------------------------------------------ raw log

  /** Keep the event exactly as it arrived. */
  raw(type, data = {}) {
    if (!this.#tables) return;
    const now = new Date();
    const file = path.join(this.#config.dataDir, 'raw', `events-${now.getFullYear()}-${pad(now.getMonth() + 1)}.jsonl`);
    try {
      appendFileSync(file, `${JSON.stringify({ t: now.getTime(), type, session: this.#session?.id, ...data })}\n`);
    } catch {
      // The raw log is a safety net; never let it break the bot.
    }
  }

  // ------------------------------------------------------------ lookups

  #upsert(table, id, fields) {
    if (!id) return null;
    const store = this.#dims[DIMS[table]];
    const existing = store[id];
    const next = { ...existing };
    for (const [key, value] of Object.entries(fields)) {
      // Never replace something known with nothing.
      if (value !== undefined && value !== null && value !== '') next[key] = value;
    }
    if (existing && JSON.stringify(existing) === JSON.stringify(next)) return existing;
    store[id] = next;
    this.#dirtyDims.add(table);
    this.#dimsTimer ??= setTimeout(() => this.#saveDims(), 2_000).unref();
    return next;
  }

  #saveDims() {
    clearTimeout(this.#dimsTimer);
    this.#dimsTimer = null;
    if (!this.#dirtyDims.size) return;
    try {
      writeFileSync(`${this.#dimsFile}.tmp`, JSON.stringify(this.#dims));
      renameSync(`${this.#dimsFile}.tmp`, this.#dimsFile);
    } catch (error) {
      console.error(`[data] Could not save lookups: ${error.message}`);
    }
    for (const table of this.#dirtyDims) this.#tables.replace(table, Object.values(this.#dims[DIMS[table]]));
    this.#dirtyDims.clear();
  }

  /** A calendar table from the first year of data to the end of next year. */
  #writeDates(now) {
    const thisYear = new Date(now).getFullYear();
    this.#dims.firstYear = Math.min(this.#dims.firstYear ?? thisYear, thisYear);
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const rows = [];
    for (const d = new Date(this.#dims.firstYear, 0, 1, 12); d.getFullYear() <= thisYear + 1; d.setDate(d.getDate() + 1)) {
      const weekday = (d.getDay() + 6) % 7; // Monday = 0
      // ISO week number: the week that holds this date's Thursday.
      const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - weekday + 3, 12);
      const week = 1 + Math.round((thursday - new Date(thursday.getFullYear(), 0, 4, 12)) / 604_800_000);
      rows.push({
        date: localDate(d.getTime()),
        year: d.getFullYear(),
        quarter: `Q${Math.floor(d.getMonth() / 3) + 1}`,
        month: d.getMonth() + 1,
        month_name: months[d.getMonth()],
        year_month: `${d.getFullYear()}-${pad(d.getMonth() + 1)}`,
        day: d.getDate(),
        week,
        weekday: weekday + 1,
        weekday_name: weekdays[weekday],
        is_weekend: weekday >= 5,
      });
    }
    this.#tables.replace('dim_date', rows);
  }

  user(user) {
    if (!user?.id) return;
    const now = Date.now();
    const existing = this.#dims.users[user.id];
    // Refreshing "last seen" on every event would rewrite the file constantly.
    const seen = existing?.last_seen_utc;
    const lastSeen = seen && now - Date.parse(`${seen.replace(' ', 'T')}Z`) < 60_000 ? seen : utc(now);
    this.#upsert('dim_users', user.id, {
      user_id: user.id,
      username: user.username,
      global_name: user.globalName,
      display_name: user.displayName,
      is_bot: Boolean(user.bot),
      avatar_url: user.avatarUrl,
      first_seen_utc: existing?.first_seen_utc ?? utc(now),
      last_seen_utc: lastSeen,
    });
  }

  guild(guild) {
    if (!guild?.id) return;
    this.#upsert('dim_guilds', guild.id, {
      guild_id: guild.id,
      name: guild.name,
      member_count: guild.memberCount,
      icon_url: guild.iconUrl,
      first_seen_utc: this.#dims.guilds[guild.id]?.first_seen_utc ?? utc(Date.now()),
    });
  }

  channel(channel) {
    if (!channel?.id) return;
    this.#upsert('dim_channels', channel.id, {
      channel_id: channel.id,
      guild_id: channel.guildId,
      name: channel.name,
      type: channel.type,
      category: channel.category,
      bitrate: channel.bitrate,
      user_limit: channel.userLimit,
      first_seen_utc: this.#dims.channels[channel.id]?.first_seen_utc ?? utc(Date.now()),
    });
  }

  /** Record what Soloist says about a track, then ask the Web API for the rest. */
  #rememberItem(item, now) {
    const { uri, id, type, name, durationMs, album, artists, cover } = describeItem(item);
    this.#upsert('dim_tracks', id, {
      track_id: id,
      track_uri: uri,
      name,
      item_type: type,
      duration_ms: durationMs,
      album_id: album.id,
      album_name: album.name,
      primary_artist_id: artists[0]?.id,
      primary_artist_name: artists[0]?.name,
      artist_names: artists.map((artist) => artist.name).join(', '),
      artist_count: artists.length,
      cover_url: cover,
      spotify_url: `https://open.spotify.com/${type}/${id}`,
      first_played_utc: this.#dims.tracks[id]?.first_played_utc ?? utc(now),
      details_loaded: this.#dims.tracks[id]?.details_loaded ?? false,
    });
    artists.forEach((artist, position) => {
      this.#upsert('dim_artists', artist.id, {
        artist_id: artist.id,
        artist_uri: artist.uri,
        name: artist.name,
        spotify_url: `https://open.spotify.com/artist/${artist.id}`,
        details_loaded: this.#dims.artists[artist.id]?.details_loaded ?? false,
      });
      this.#upsert('track_artists', `${id}|${artist.id}`, { track_id: id, artist_id: artist.id, position: position + 1 });
    });
    if (album.id) {
      this.#upsert('dim_albums', album.id, {
        album_id: album.id,
        album_uri: album.uri,
        name: album.name,
        cover_url: cover,
        spotify_url: `https://open.spotify.com/album/${album.id}`,
        details_loaded: this.#dims.albums[album.id]?.details_loaded ?? false,
      });
    }
    this.#loadDetails({ trackId: type === 'track' ? id : '', albumId: album.id, artistIds: artists.map((a) => a.id) });
  }

  #rememberContext(context) {
    if (!context?.uri) return;
    const type = context.type;
    const id = idOf(context.uri);
    const linkable = ['playlist', 'album', 'artist', 'show'].includes(type);
    this.#upsert('dim_contexts', context.uri, {
      context_uri: context.uri,
      context_type: type,
      context_id: id,
      name: context.name || (type === 'collection' ? 'Liked Songs' : ''),
      spotify_url: linkable ? `https://open.spotify.com/${type}/${id}` : '',
      details_loaded: this.#dims.contexts[context.uri]?.details_loaded ?? false,
    });
    if (type === 'playlist') this.#loadDetails({ playlistUri: context.uri });
  }

  /** Each thing is asked for once per run, and never again once it has loaded. */
  #wanted(kind, id, loaded) {
    if (!id || loaded || this.#attempted.has(kind + id)) return false;
    this.#attempted.add(kind + id);
    return true;
  }

  /** Web API data, or null. While the API is not available the question stays open. */
  async #ask(apiPath, ...marks) {
    const data = await this.#fetch(apiPath);
    if (!data) for (const mark of marks) this.#attempted.delete(mark);
    return data;
  }

  async #loadDetails({ trackId, albumId, artistIds = [], playlistUri }) {
    if (!this.#fetch) return;
    try {
      if (this.#wanted('track', trackId, this.#dims.tracks[trackId]?.details_loaded)) {
        const track = await this.#ask(`/tracks/${trackId}`, `track${trackId}`);
        if (track?.id) {
          delete track.available_markets;
          delete track.album?.available_markets;
          this.raw('spotify_track', { data: track });
          this.#upsert('dim_tracks', trackId, {
            explicit: Boolean(track.explicit),
            isrc: track.external_ids?.isrc,
            isrc_country: track.external_ids?.isrc?.slice(0, 2).toUpperCase(),
            popularity: track.popularity,
            track_number: track.track_number,
            disc_number: track.disc_number,
            album_type: track.album?.album_type,
            release_date: fullDate(track.album?.release_date),
            release_year: track.album?.release_date?.slice(0, 4),
            cover_url: largest(track.album?.images),
            spotify_url: track.external_urls?.spotify,
            details_loaded: true,
          });
        }
      }
      if (this.#wanted('album', albumId, this.#dims.albums[albumId]?.details_loaded)) {
        const album = await this.#ask(`/albums/${albumId}`, `album${albumId}`);
        if (album?.id) {
          delete album.available_markets;
          delete album.tracks;
          this.raw('spotify_album', { data: album });
          this.#upsert('dim_albums', albumId, {
            name: album.name,
            album_type: album.album_type,
            release_date: fullDate(album.release_date),
            release_year: album.release_date?.slice(0, 4),
            total_tracks: album.total_tracks,
            label: album.label,
            upc: album.external_ids?.upc,
            copyright: album.copyrights?.[0]?.text,
            popularity: album.popularity,
            artist_names: (album.artists ?? []).map((artist) => artist.name).join(', '),
            cover_url: largest(album.images),
            spotify_url: album.external_urls?.spotify,
            details_loaded: true,
          });
        }
      }
      const artists = artistIds.filter((id) => this.#wanted('artist', id, this.#dims.artists[id]?.details_loaded));
      if (artists.length) {
        const data = await this.#ask(`/artists?ids=${artists.slice(0, 50).join(',')}`, ...artists.map((id) => `artist${id}`));
        for (const artist of data?.artists ?? []) {
          if (!artist?.id) continue;
          this.raw('spotify_artist', { data: artist });
          this.#upsert('dim_artists', artist.id, {
            name: artist.name,
            genres: (artist.genres ?? []).join(', '),
            popularity: artist.popularity,
            followers: artist.followers?.total,
            image_url: largest(artist.images),
            spotify_url: artist.external_urls?.spotify,
            details_loaded: true,
          });
        }
      }
      if (this.#wanted('playlist', playlistUri, this.#dims.contexts[playlistUri]?.details_loaded)) {
        const playlist = await this.#ask(`/playlists/${idOf(playlistUri)}`, `playlist${playlistUri}`);
        if (playlist?.id) {
          const total = playlist.tracks?.total ?? playlist.items?.total;
          delete playlist.tracks;
          delete playlist.items;
          this.raw('spotify_playlist', { data: playlist });
          this.#upsert('dim_contexts', playlistUri, {
            name: playlist.name,
            owner_name: playlist.owner?.display_name,
            description: playlist.description,
            public: playlist.public,
            collaborative: playlist.collaborative,
            followers: playlist.followers?.total,
            total_items: total,
            cover_url: largest(playlist.images),
            spotify_url: playlist.external_urls?.spotify,
            details_loaded: true,
          });
        }
      }
    } catch (error) {
      this.raw('details_error', { message: error.message });
    }
  }

  // ------------------------------------------------------------ small facts

  system(component, event, severity = 'info', detail = '', code = '') {
    if (!this.#session) return;
    const now = Date.now();
    this.#tables.append('system_events', {
      event_id: newId('S'),
      ...stamp(now, 'at'),
      date: localDate(now),
      component,
      event,
      severity,
      detail: String(detail ?? '').slice(0, 500),
      code,
      bot_session_id: this.#session.id,
    });
    this.raw('system', { component, event, severity, detail: String(detail ?? ''), code });
  }

  #event(now, event, value, previous, by) {
    const play = this.#play;
    this.#tables.append('playback_events', {
      event_id: newId('E'),
      ...stamp(now, 'at'),
      date: localDate(now),
      event,
      value,
      previous_value: previous,
      position_ms: play ? Math.round(play.pos) : '',
      track_id: play?.trackId ?? '',
      play_id: play?.startedAt ? play.id : '',
      by_user_id: by?.userId ?? '',
      command_id: by?.commandId ?? '',
      bot_session_id: this.#session.id,
    });
  }

  /** A slash command, however it ended. */
  command(entry) {
    if (!this.#session) return;
    this.#session.commands++;
    const at = entry.at ?? Date.now();
    this.#tables.append('commands', {
      command_id: entry.commandId,
      ...stamp(at, 'at'),
      ...day(at),
      guild_id: entry.guildId,
      channel_id: entry.channelId,
      user_id: entry.userId,
      command: entry.command,
      query: entry.query ?? '',
      options_json: entry.options && Object.keys(entry.options).length ? JSON.stringify(entry.options) : '',
      result: entry.result,
      reply: String(entry.reply ?? '').slice(0, 300),
      error: String(entry.error ?? '').slice(0, 300),
      response_ms: entry.responseMs,
      resolved_uri: entry.resolved?.uri ?? '',
      resolved_type: entry.resolved ? typeOf(entry.resolved.uri) : '',
      resolved_label: entry.resolved?.label ?? '',
      user_voice_channel_id: entry.userVoiceChannelId ?? '',
      bot_in_voice: this.#voice.has(entry.guildId),
      bot_session_id: this.#session.id,
    });
    this.raw('command', entry);
  }

  /**
   * Someone is about to change playback with a command; the change that
   * follows is put down to them. `type`: play, skip, previous, pause, resume, volume.
   */
  intent(intent) {
    this.#intent = { ...intent, at: Date.now() };
  }

  cancelIntent() {
    this.#intent = null;
  }

  /** A track was added to the queue with a command. */
  queued(uri, info) {
    const now = Date.now();
    for (const [key, entry] of this.#queued) if (now - entry.at > QUEUE_MEMORY_MS) this.#queued.delete(key);
    this.#queued.set(uri, { ...info, at: now });
    this.#event(now, 'queue_add', uri, '', info);
  }

  #takeIntent(now, types) {
    const intent = this.#intent;
    if (!intent || now - intent.at > INTENT_WINDOW_MS || !types.includes(intent.type)) return null;
    this.#intent = null;
    return intent;
  }

  // ------------------------------------------------------------ voice

  #listeners(session) {
    let count = 0;
    for (const s of session ? [session] : this.#voice.values()) {
      for (const member of s.members.values()) if (!member.deaf) count++;
    }
    return count;
  }

  /** The bot joined a voice channel. */
  voiceJoined(guildId, channelId, { by = '', reason = '' } = {}) {
    if (!this.#session) return;
    const now = Date.now();
    this.#advance(now);
    const existing = this.#voice.get(guildId);
    if (existing?.channelId === channelId) return;
    if (existing) this.voiceLeft(guildId, 'moved', by);
    this.#session.voiceSessions++;
    this.#voice.set(guildId, {
      id: newId('V'),
      guildId,
      channelId,
      joinedAt: now,
      startReason: reason,
      startedBy: by,
      fresh: true,
      plays: 0,
      musicMs: 0,
      peak: 0,
      unique: new Set(),
      listenerMs: 0,
      members: new Map(),
    });
    this.raw('voice_joined', { guildId, channelId, by, reason });
    this.#saveOpen();
  }

  /**
   * Who is in the bot's channel right now: `[{ id, deaf }]`, bots left out.
   * Call it whenever anything about the channel's members changes.
   */
  audience(guildId, channelId, members) {
    if (!this.#session) return;
    const now = Date.now();
    this.#advance(now);
    const session = this.#voice.get(guildId);
    if (session?.channelId !== channelId) return;
    const present = new Map(members.map((member) => [member.id, member]));
    for (const [userId, member] of session.members) {
      if (present.has(userId)) continue;
      this.#tables.append('presence', this.#presenceRow(session, userId, member, now, 'left'));
      session.members.delete(userId);
      this.raw('listener_left', { guildId, channelId, userId });
    }
    for (const [userId, member] of present) {
      const known = session.members.get(userId);
      if (known) {
        if (known.deaf !== member.deaf) this.raw('listener_deaf', { guildId, channelId, userId, deaf: member.deaf });
        known.deaf = member.deaf;
        continue;
      }
      session.members.set(userId, { id: newId('L'), joinedAt: now, deaf: member.deaf, heardMs: 0, wasThere: session.fresh });
      session.unique.add(userId);
      this.raw('listener_joined', { guildId, channelId, userId, deaf: member.deaf });
    }
    session.fresh = false;
    session.peak = Math.max(session.peak, this.#listeners(session));
    if (this.#play) this.#play.peak = Math.max(this.#play.peak, this.#listeners());
  }

  /** The bot left its voice channel in this server. */
  voiceLeft(guildId, reason = 'disconnected', by = '') {
    const session = this.#voice.get(guildId);
    if (!session) return;
    const now = Date.now();
    this.#advance(now);
    for (const [userId, member] of session.members) {
      this.#tables.append('presence', this.#presenceRow(session, userId, member, now, 'bot_left'));
    }
    this.#tables.append('voice_sessions', this.#voiceRow(session, now, reason, by));
    this.#voice.delete(guildId);
    this.raw('voice_left', { guildId, channelId: session.channelId, reason, by });
    if (!this.#closed) this.#saveOpen();
  }

  #presenceRow(session, userId, member, now, reason) {
    return {
      presence_id: member.id,
      voice_session_id: session.id,
      guild_id: session.guildId,
      channel_id: session.channelId,
      user_id: userId,
      ...stamp(member.joinedAt, 'joined'),
      date: localDate(member.joinedAt),
      ...stamp(now, 'left'),
      duration_s: Math.round((now - member.joinedAt) / 1000),
      heard_ms: Math.round(member.heardMs),
      there_when_bot_joined: member.wasThere,
      end_reason: reason,
      bot_session_id: this.#session.id,
    };
  }

  #voiceRow(session, now, reason, by = '') {
    return {
      voice_session_id: session.id,
      guild_id: session.guildId,
      channel_id: session.channelId,
      ...stamp(session.joinedAt, 'joined'),
      date: localDate(session.joinedAt),
      ...stamp(now, 'left'),
      duration_s: Math.round((now - session.joinedAt) / 1000),
      start_reason: session.startReason,
      started_by_user_id: session.startedBy,
      end_reason: reason,
      ended_by_user_id: by,
      plays: session.plays,
      music_ms: Math.round(session.musicMs),
      listeners_peak: session.peak,
      listeners_unique: session.unique.size,
      listener_ms: Math.round(session.listenerMs),
      bot_session_id: this.#session.id,
    };
  }

  // ------------------------------------------------------------ playback

  /** Add the time since the last call to everything that is running. */
  #advance(now = Date.now()) {
    let elapsed = now - this.#lastTick;
    this.#lastTick = now;
    // A long gap means the PC slept or the process was frozen; nobody heard that.
    if (elapsed <= 0 || elapsed > 30_000) elapsed = 0;
    const play = this.#play;
    if (!elapsed || !play?.startedAt || !this.#player.active || this.#player.status !== 'playing') return;

    play.listenedMs += elapsed;
    play.pos += elapsed;
    play.maxPos = Math.max(play.maxPos, play.pos);
    play.lastPlayingAt = now;
    this.#session.musicMs += elapsed;
    let listeners = 0;
    for (const session of this.#voice.values()) {
      session.musicMs += elapsed;
      if (!play.sessions.has(session.id)) {
        play.sessions.add(session.id);
        session.plays++;
      }
      for (const [userId, member] of session.members) {
        let heard = play.heard.get(userId);
        if (!heard) {
          heard = { ms: 0, deafMs: 0, guildId: session.guildId, channelId: session.channelId, sessionId: session.id, atStart: play.listenedMs - elapsed < 1_500 };
          play.heard.set(userId, heard);
        }
        if (member.deaf) heard.deafMs += elapsed;
        else {
          heard.ms += elapsed;
          member.heardMs += elapsed;
          session.listenerMs += elapsed;
          listeners++;
        }
      }
    }
    if (this.#voice.size) play.voiceMs += elapsed;
    play.listenerMs += elapsed * listeners;
    play.peak = Math.max(play.peak, listeners);
  }

  /** An event from Soloist's local control interface. */
  soloist(message) {
    if (!this.#session || !message?.type) return;
    const now = Date.now();
    this.#advance(now);
    if (message.type === 'queue_changed') {
      const upcoming = (message.upcoming ?? []).map((entry) => ({ uri: entry.item?.uri, source: entry.source }));
      this.raw('soloist', { message: { type: 'queue_changed', previous: (message.previous ?? []).length, upcoming } });
      this.#player.upcoming = upcoming;
      return;
    }
    this.raw('soloist', { message });

    switch (message.type) {
      case 'playback_state':
        // Losing the device ends the play before anything else changes it;
        // gaining it starts one from the state that came with it.
        if (message.is_active === false) this.#setActive(false, now);
        this.#setOptions(message.options, now);
        this.#setVolume(message.volume, now);
        this.#setContext(message.context, now);
        this.#setTrack(message.item, now);
        this.#setQuality(message.audio_quality);
        this.#setStatus(message.status, now);
        this.#setPosition(message.position, now);
        if (message.is_active === true) this.#setActive(true, now);
        break;
      case 'track_changed':
        this.#setTrack(message.item, now);
        break;
      case 'playback_changed':
        this.#setStatus(message.status, now);
        break;
      case 'context_changed':
        this.#setContext(message.context, now);
        break;
      case 'options_changed':
        this.#setOptions(message.options, now);
        break;
      case 'position_sync':
        this.#setPosition(message.position, now);
        break;
      case 'device_changed':
        this.#setActive(message.is_active, now);
        break;
      case 'auth_state':
        if (this.#player.loggedIn !== message.logged_in) {
          this.#player.loggedIn = message.logged_in;
          this.system('soloist', message.logged_in ? 'logged_in' : 'logged_out', message.logged_in ? 'info' : 'warn');
        }
        if (message.is_active === false) this.#setActive(false, now);
        break;
      default:
        if (typeof message.volume === 'number') this.#setVolume(message.volume, now);
        if (message.audio_quality) this.#setQuality(message.audio_quality);
    }
  }

  /** Soloist stopped running. */
  playerStopped() {
    if (!this.#session) return;
    const now = Date.now();
    this.#advance(now);
    this.#endPlay(now, 'player_stopped');
    Object.assign(this.#player, { status: 'idle', active: false, item: null, upcoming: [] });
  }

  #setQuality(quality) {
    const tier = quality?.tier;
    if (!tier || tier === 'unknown') return;
    this.#player.quality = quality.source_bit_depth ? `${tier} (${quality.source_bit_depth}-bit)` : tier;
    if (this.#play) this.#play.quality = this.#player.quality;
  }

  /**
   * Whether the bot is the device the account is playing on. While it is not,
   * Soloist still reports what plays elsewhere; none of that is the bot's.
   */
  #setActive(active, now) {
    if (typeof active !== 'boolean' || active === this.#player.active) return;
    if (!active) {
      // Playback moved to another device, or the session ended.
      this.#endPlay(now, 'device_inactive');
      this.#player.active = false;
      this.#event(now, 'device_inactive', '', '');
      return;
    }
    this.#player.active = true;
    this.#event(now, 'device_active', '', '');
    if (!this.#play && this.#player.item) this.#beginPlay(this.#player.item, now);
    else if (this.#play && this.#player.status === 'playing') this.#markStarted(now);
  }

  #setVolume(volume, now) {
    if (typeof volume !== 'number' || volume === this.#player.volume) return;
    const previous = this.#player.volume;
    this.#player.volume = volume;
    if (previous !== null && this.#player.active) this.#event(now, 'volume', volume, previous, this.#takeIntent(now, ['volume']));
    if (this.#play) this.#play.volumeEnd = volume;
  }

  #setOptions(options, now) {
    if (!options) return;
    const enhancement = options.modes?.context_enhancement;
    const values = {
      shuffle: options.shuffle,
      repeat: options.repeat,
      // Spotify mixing its own suggestions into the playlist.
      smartShuffle: enhancement === undefined ? undefined : enhancement !== 'NONE',
    };
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === this.#player[key]) continue;
      const previous = this.#player[key];
      this.#player[key] = value;
      if (previous !== null && this.#player.active) {
        this.#event(now, key === 'smartShuffle' ? 'smart_shuffle' : key, String(value), String(previous));
      }
      // The options of a new track arrive just after the track itself.
      const play = this.#play;
      if (play?.startedAt && now - play.startedAt < 3_000) play[key] = value;
    }
  }

  #setContext(context, now) {
    const uri = context?.uri ?? '';
    if (uri === (this.#player.context?.uri ?? '')) return;
    const previous = this.#player.context?.uri ?? '';
    this.#player.context = uri
      ? { uri, type: context.entity_type || typeOf(uri), name: context.decorations?.identity?.name ?? '' }
      : null;
    if (this.#player.active) this.#event(now, 'context', uri, previous);
    // The context of a new track arrives just after the track itself.
    const play = this.#play;
    if (play?.startedAt && now - play.startedAt < 3_000) this.#applyContext(play);
  }

  #applyContext(play) {
    play.context = this.#player.context;
    this.#rememberContext(play.context);
    play.contextBy = this.#contextOwner && this.#contextOwner.uri === play.context?.uri ? this.#contextOwner.userId : '';
  }

  #setTrack(item, now) {
    const uri = item?.uri ?? '';
    this.#player.item = uri ? item : null;
    if (this.#play?.uri === uri) return;
    if (this.#play) this.#endPlay(now, ...this.#changeReason(now));
    if (!uri) return;
    this.#beginPlay(item, now);
  }

  /** A track was loaded. It becomes a play once the bot actually plays it. */
  #beginPlay(item, now, startReason = '') {
    const track = describeItem(item);
    this.#play = {
      id: newId('P'),
      item,
      uri: track.uri,
      trackId: track.id,
      type: track.type,
      name: track.name,
      artistNames: track.artists.map((artist) => artist.name).join(', '),
      primaryArtistId: track.artists[0]?.id ?? '',
      albumId: track.album.id,
      albumName: track.album.name,
      durationMs: track.durationMs,
      // Whether Spotify lined it up from the playlist, the queue or its own suggestions.
      queueSource: this.#player.upcoming.find((entry) => entry.uri === item.uri)?.source ?? '',
      startReason,
      startedAt: 0,
      lastPlayingAt: 0,
      listenedMs: 0,
      pos: 0,
      maxPos: 0,
      startPos: 0,
      paused: false,
      pausedAt: 0,
      pausedBy: '',
      pausedMs: 0,
      pauseCount: 0,
      seekCount: 0,
      heard: new Map(),
      sessions: new Set(),
      voiceMs: 0,
      listenerMs: 0,
      listenersStart: 0,
      peak: 0,
      quality: '',
      context: null,
      contextBy: '',
    };
    this.#markStarted(now);
  }

  /** The bot is playing the loaded track: decide why it started and who started it. */
  #markStarted(now) {
    const play = this.#play;
    if (!play || play.startedAt || !this.#player.active || this.#player.status !== 'playing') return;
    play.startedAt = now;
    play.lastPlayingAt = now;
    this.#session.plays++;
    play.startPos = play.pos;
    play.listenersStart = this.#listeners();
    play.peak = play.listenersStart;
    play.volumeStart = this.#player.volume;
    play.volumeEnd = this.#player.volume;
    play.shuffle = this.#player.shuffle;
    play.smartShuffle = this.#player.smartShuffle;
    play.repeat = this.#player.repeat;
    play.quality = this.#player.quality;
    this.#rememberItem(play.item, now);
    const session = this.#voice.values().next().value;
    play.guildId = session?.guildId ?? '';
    play.channelId = session?.channelId ?? '';
    play.voiceSessionId = session?.id ?? '';

    const intent = this.#takeIntent(now, ['play', 'skip', 'previous', 'resume', 'bot_resume']);
    const queued = this.#queued.get(play.uri);
    let by = null;
    if (play.startReason) {
      // Already known (a repeat).
    } else if (intent?.type === 'play') {
      play.startReason = 'command_play';
      by = intent;
      this.#contextOwner = intent.contextUri ? { uri: intent.contextUri, userId: intent.userId } : null;
    } else if (queued && now - queued.at < QUEUE_MEMORY_MS) {
      play.startReason = 'command_queue';
      by = queued;
    } else if (intent) {
      play.startReason = intent.type === 'bot_resume' ? 'bot_resume' : `command_${intent.type}`;
      by = intent;
    } else if (this.#lastEnd?.reason === 'finished' && now - this.#lastEnd.at < 15_000) {
      play.startReason = 'auto_next';
    } else {
      play.startReason = 'spotify_app';
    }
    if (queued) this.#queued.delete(play.uri);
    play.startedBy = by?.userId ?? '';
    play.query = by?.query ?? '';
    play.commandId = by?.commandId ?? '';
    this.#applyContext(play);
    this.#event(now, 'track_start', play.uri, '', by);
  }

  #setStatus(status, now) {
    const previous = this.#player.status;
    if (!status || status === previous) return;
    this.#player.status = status;

    if (status === 'playing') {
      if (!this.#player.active) return; // playing on another device
      // The same track started again after the bot had closed its play.
      if (!this.#play && this.#player.item) this.#beginPlay(this.#player.item, now);
      const play = this.#play;
      if (!play) return;
      if (!play.startedAt) {
        this.#markStarted(now);
      } else if (play.paused) {
        play.paused = false;
        play.pausedMs += now - play.pausedAt;
        this.#event(now, 'resume', '', '', this.#takeIntent(now, ['resume', 'play']));
      }
      return;
    }
    const play = this.#play;
    if (!play?.startedAt) return;
    if (status === 'paused' && !play.paused) {
      const by = this.#takeIntent(now, ['pause']);
      play.paused = true;
      play.pausedAt = now;
      play.pausedBy = by?.userId ?? '';
      play.pauseCount++;
      this.#event(now, 'pause', '', '', by);
    } else if (status === 'idle') {
      // Nothing is loaded any more: the context ran out or playback was stopped.
      this.#endPlay(now, this.#reachedEnd(play) ? 'finished' : 'stopped');
    }
  }

  #setPosition(position, now) {
    const play = this.#play;
    if (!play || typeof position?.position_ms !== 'number') return;
    const age = Math.min(Math.max(now - (position.timestamp_ms ?? now), 0), 5_000);
    const actual = position.position_ms + (position.speed ? age * position.speed : 0);
    if (play.startedAt && now - play.startedAt > 1_500 && Math.abs(actual - play.pos) > SEEK_MS) {
      if (actual < SEEK_MS && this.#reachedEnd(play) && this.#player.item) {
        // The same track started over (repeat one).
        this.#endPlay(now, 'finished');
        this.#beginPlay(this.#player.item, now, 'repeat');
        this.#play.pos = actual;
        return;
      }
      play.seekCount++;
      this.#event(now, 'seek', Math.round(actual), Math.round(play.pos));
    }
    play.pos = actual;
    play.maxPos = Math.max(play.maxPos, actual);
    // The position often arrives a moment after the track has started.
    if (play.startedAt && now - play.startedAt <= 1_500) play.startPos = actual;
  }

  #reachedEnd(play) {
    return play.durationMs > 0 && Math.max(play.maxPos, play.listenedMs) >= play.durationMs - END_SLACK_MS;
  }

  /** Why the current track is being replaced by another: `[reason, user id]`. */
  #changeReason(now) {
    const play = this.#play;
    if (this.#reachedEnd(play)) return ['finished', ''];
    const intent = this.#intent;
    if (intent && now - intent.at <= INTENT_WINDOW_MS && ['skip', 'previous', 'play'].includes(intent.type)) {
      // Not taken: the track that starts next is put down to the same command.
      return [`command_${intent.type}`, intent.userId];
    }
    if (play.paused) return ['left_paused', play.pausedBy];
    return ['changed_in_app', ''];
  }

  #endPlay(now, reason, by = '') {
    const play = this.#play;
    if (!play) return;
    this.#play = null;
    if (!play.startedAt) return; // loaded but never played
    if (play.paused && !by) by = play.pausedBy;
    // A track left paused ended when it last made sound, not when it was replaced.
    const endedAt = this.#player.status === 'playing' || !play.paused ? now : play.lastPlayingAt;
    this.#tables.append('plays', this.#playRow(play, endedAt, reason, by));
    for (const row of this.#listenRows(play)) this.#tables.append('listens', row);
    this.#lastEnd = { reason, at: now };
    this.raw('play_end', { playId: play.id, uri: play.uri, reason, listenedMs: Math.round(play.listenedMs) });
    this.#saveOpen();
  }

  #playRow(play, endedAt, reason, by = '') {
    const listened = Math.round(play.listenedMs);
    const listeners = [...play.heard.values()].filter((heard) => heard.ms >= 1_000).length;
    return {
      play_id: play.id,
      ...stamp(play.startedAt, 'started'),
      ...day(play.startedAt),
      ...stamp(endedAt, 'ended'),
      track_id: play.trackId,
      track_uri: play.uri,
      track_name: play.name,
      artist_names: play.artistNames,
      primary_artist_id: play.primaryArtistId,
      album_id: play.albumId,
      album_name: play.albumName,
      item_type: play.type,
      duration_ms: play.durationMs,
      listened_ms: listened,
      completion_pct: play.durationMs ? round(Math.min(100, (listened / play.durationMs) * 100), 1) : '',
      counted_as_stream: listened >= STREAM_MS,
      finished: reason === 'finished',
      skipped: SKIP_REASONS.has(reason),
      start_position_ms: Math.round(play.startPos),
      end_position_ms: Math.round(play.pos),
      start_reason: play.startReason,
      started_by_user_id: play.startedBy,
      request_query: play.query,
      command_id: play.commandId,
      queue_source: play.queueSource,
      end_reason: reason,
      ended_by_user_id: by,
      context_uri: play.context?.uri ?? '',
      context_type: play.context?.type ?? '',
      context_name: play.context?.name || this.#dims.contexts[play.context?.uri]?.name || '',
      context_started_by_user_id: play.contextBy,
      shuffle: play.shuffle,
      smart_shuffle: play.smartShuffle,
      repeat: play.repeat,
      volume_start: play.volumeStart,
      volume_end: play.volumeEnd,
      audio_quality: play.quality,
      pause_count: play.pauseCount,
      paused_ms: Math.round(play.pausedMs),
      seek_count: play.seekCount,
      heard_in_discord: play.voiceMs > 0,
      voice_ms: Math.round(play.voiceMs),
      guild_id: play.guildId,
      channel_id: play.channelId,
      listeners_start: play.listenersStart,
      listeners_peak: play.peak,
      listeners_unique: listeners,
      listener_ms: Math.round(play.listenerMs),
      voice_session_id: play.voiceSessionId,
      bot_session_id: this.#session.id,
    };
  }

  /** One row per person who heard at least a second of the track. */
  #listenRows(play) {
    const rows = [];
    for (const [userId, heard] of play.heard) {
      if (heard.ms < 1_000) continue;
      rows.push({
        listen_id: `${play.id}-${userId}`,
        play_id: play.id,
        user_id: userId,
        guild_id: heard.guildId,
        channel_id: heard.channelId,
        voice_session_id: heard.sessionId,
        track_id: play.trackId,
        ...stamp(play.startedAt, 'started'),
        ...day(play.startedAt),
        heard_ms: Math.round(heard.ms),
        deafened_ms: Math.round(heard.deafMs),
        heard_pct_of_track: play.durationMs ? round(Math.min(100, (heard.ms / play.durationMs) * 100), 1) : '',
        present_at_start: heard.atStart,
        present_at_end: this.#voice.get(heard.guildId)?.members.has(userId) ?? false,
        bot_session_id: this.#session.id,
      });
    }
    return rows;
  }

  // ------------------------------------------------------------ health

  #sampleHealth() {
    const now = Date.now();
    const cpu = process.cpuUsage(this.#cpu);
    const cpuPct = ((cpu.user + cpu.system) / 1000 / Math.max(1, now - this.#cpuAt)) * 100;
    this.#cpu = process.cpuUsage();
    this.#cpuAt = now;
    let stats = {};
    try {
      stats = this.#healthSource?.() ?? {};
    } catch {
      // A missing sample is better than a crash.
    }
    const packets = stats.packets ?? 0;
    if (!this.#voice.size && !packets) return; // nothing going on this minute
    const db = (ratio) => (ratio > 0 ? round(20 * Math.log10(ratio), 1) : '');
    this.#tables.append('health', {
      ...stamp(now, 'at'),
      date: localDate(now),
      in_voice: this.#voice.size > 0,
      voice_channels: this.#voice.size,
      listeners: this.#listeners(),
      // "elsewhere": the account is playing on another device, not on the bot.
      player_status: this.#player.active ? this.#player.status : this.#player.status === 'playing' ? 'elsewhere' : 'idle',
      audio_ms: packets * 20,
      packets,
      dropped_ms: Math.round((stats.droppedBytes ?? 0) / 192),
      audio_stops: stats.stops ?? 0,
      peak_dbfs: db((stats.peak ?? 0) / 32768),
      rms_dbfs: stats.samples ? db(Math.sqrt(stats.sumSquares / stats.samples) / 32768) : '',
      queue_ms_max: Math.round((stats.maxQueueBytes ?? 0) / 192),
      voice_ping_ms: stats.voicePing ?? '',
      voice_udp_ping_ms: stats.udpPing ?? '',
      gateway_ping_ms: stats.gatewayPing ?? '',
      cpu_pct: round(cpuPct, 1),
      memory_mb: round(process.memoryUsage.rss() / 1_048_576, 1),
      bot_session_id: this.#session.id,
    });
  }

  // ------------------------------------------------------------ sessions

  #sessionRow(now, reason) {
    const session = this.#session;
    return {
      bot_session_id: session.id,
      ...stamp(session.startedAt, 'started'),
      date: localDate(session.startedAt),
      ...stamp(now, 'ended'),
      uptime_s: Math.round((now - session.startedAt) / 1000),
      end_reason: reason,
      plays: session.plays,
      commands: session.commands,
      voice_sessions: session.voiceSessions,
      music_ms: Math.round(session.musicMs),
      bot_version: session.meta.botVersion ?? '',
      node_version: process.version,
      soloist_version: session.meta.soloistVersion ?? '',
      device_name: this.#config.deviceName,
      os: `${os.type()} ${os.release()}`,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      utc_offset_min: -new Date(now).getTimezoneOffset(),
    };
  }

  /**
   * Save the rows that would close everything that is open right now. If the
   * bot is killed, the next start writes them, so nothing open is ever lost.
   */
  #saveOpen() {
    if (!this.#session || this.#closed) return;
    const now = Date.now();
    this.#advance(now);
    const reason = 'unclean_shutdown';
    const play = this.#play?.startedAt ? this.#play : null;
    const rows = { bot_sessions: [this.#sessionRow(now, reason)], voice_sessions: [], presence: [], plays: [], listens: [] };
    for (const session of this.#voice.values()) {
      rows.voice_sessions.push(this.#voiceRow(session, now, reason));
      for (const [userId, member] of session.members) rows.presence.push(this.#presenceRow(session, userId, member, now, reason));
    }
    if (play) {
      rows.plays.push(this.#playRow(play, now, reason));
      rows.listens.push(...this.#listenRows(play));
    }
    const open = {
      heartbeat: now,
      wasPlaying: Boolean(play) && this.#player.status === 'playing',
      wasActive: this.#player.active,
      voice: [...this.#voice.values()].map((session) => ({ guildId: session.guildId, channelId: session.channelId })),
      rows,
    };
    try {
      writeFileSync(`${this.#openFile}.tmp`, JSON.stringify(open));
      renameSync(`${this.#openFile}.tmp`, this.#openFile);
    } catch {
      // Try again at the next heartbeat.
    }
  }

  #recover() {
    if (!existsSync(this.#openFile)) return null;
    try {
      const open = JSON.parse(readFileSync(this.#openFile, 'utf8'));
      for (const [table, rows] of Object.entries(open.rows ?? {})) {
        if (SCHEMA[table]) for (const row of rows) this.#tables.append(table, row);
      }
      rmSync(this.#openFile);
      return { heartbeat: open.heartbeat, wasPlaying: Boolean(open.wasPlaying), wasActive: Boolean(open.wasActive), voice: open.voice ?? [] };
    } catch {
      return null;
    }
  }

  /** Close everything and write it out. Safe to call more than once. */
  close(reason = 'shutdown') {
    if (this.#closed || !this.#session) return;
    const now = Date.now();
    this.#advance(now);
    this.#endPlay(now, 'bot_shutdown');
    this.#closed = true;
    for (const guildId of [...this.#voice.keys()]) this.voiceLeft(guildId, 'bot_shutdown');
    this.system('bot', 'stopped', reason === 'shutdown' ? 'info' : 'error', reason);
    this.#tables.append('bot_sessions', this.#sessionRow(now, reason));
    for (const timer of this.#timers) clearInterval(timer);
    this.#saveDims();
    try {
      rmSync(this.#openFile, { force: true });
    } catch {
      // The next start reads it and closes the same records again; harmless but rare.
    }
    this.#tables.close();
  }
}

/** The recorder, or a stand-in that ignores everything when ANALYTICS is off. */
export function createAnalytics(config) {
  if (config.analytics) return new Analytics(config);
  return new Proxy({}, { get: (_, name) => (name === 'enabled' ? false : () => undefined) });
}
