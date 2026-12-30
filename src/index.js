import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ActivityType,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  SlashCommandBuilder,
  escapeMarkdown,
} from 'discord.js';
import {
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  getVoiceConnections,
  joinVoiceChannel,
} from '@discordjs/voice';
import { ROOT, config } from './config.js';
import { createAnalytics, newId } from './analytics.js';
import { SpotifyAudio } from './audio.js';
import { SpotifyApi, SpotifyError } from './spotify.js';

// How long the bot stays in a voice channel after the last person leaves.
const EMPTY_CHANNEL_GRACE_MS = 60_000;
// After a crash or a kill, go back to the voice channel if the bot is restarted within this time.
const REJOIN_WINDOW_MS = 5 * 60_000;
// With ON_DEMAND on: how long the Spotify player keeps running after the bot left its last channel.
const PLAYER_IDLE_MS = 60_000;

if (!config.discordToken) {
  console.error('DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const audio = new SpotifyAudio(config);
const api = new SpotifyApi({
  clientId: config.spotifyClientId,
  port: config.spotifyRedirectPort,
  tokenFile: config.tokenFile,
  deviceName: config.deviceName,
});

const client = new Client({
  // GuildMessages is only used to notice when someone pings the bot.
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages],
  allowedMentions: { parse: [] },
});

// ---------------------------------------------------------------- activity log

// Records plays, listeners, commands and health figures as CSV files (see DATA.md).
const analytics = createAnalytics(config);
analytics.setSpotifyFetch((apiPath) => (api.ready ? api.get(apiPath) : null));
analytics.setHealthSource(() => {
  const connection = [...getVoiceConnections().values()].find((c) => c.state.status === VoiceConnectionStatus.Ready);
  return {
    ...audio.takeStats(),
    voicePing: connection?.ping.ws,
    udpPing: connection?.ping.udp,
    gatewayPing: client.ws.ping >= 0 ? Math.round(client.ws.ping) : undefined,
  };
});
audio.on('soloist', (message) => analytics.soloist(message));
audio.on('stopped', () => {
  analytics.playerStopped();
  client.user?.setPresence({ activities: [] });
});
audio.on('lifecycle', (...event) => analytics.system(...event));

const recordUser = (member) =>
  analytics.user({
    id: member.id,
    username: member.user.username,
    globalName: member.user.globalName,
    displayName: member.displayName,
    bot: member.user.bot,
    avatarUrl: member.user.displayAvatarURL({ size: 128 }),
  });
const recordGuild = (guild) =>
  analytics.guild({ id: guild.id, name: guild.name, memberCount: guild.memberCount, iconUrl: guild.iconURL({ size: 128 }) });
const recordChannel = (channel) =>
  analytics.channel({
    id: channel.id,
    guildId: channel.guildId,
    name: channel.name,
    type: (ChannelType[channel.type] ?? '').replace(/^Guild/, ''),
    category: channel.parent?.name,
    bitrate: channel.bitrate,
    userLimit: channel.userLimit,
  });

const commands = [
  new SlashCommandBuilder().setName('join').setDescription('Join your voice channel and stream Spotify into it'),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song, album or playlist')
    .addStringOption((option) =>
      option.setName('query').setDescription('Song name, or a Spotify link').setRequired(true),
    ),
  new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Add a song to the queue')
    .addStringOption((option) =>
      option.setName('query').setDescription('Song name, or a Spotify track link').setRequired(true),
    ),
  new SlashCommandBuilder().setName('pause').setDescription('Pause playback'),
  new SlashCommandBuilder().setName('resume').setDescription('Resume playback on the bot'),
  new SlashCommandBuilder().setName('skip').setDescription('Skip to the next track'),
  new SlashCommandBuilder().setName('previous').setDescription('Go back to the previous track'),
  new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Set the Spotify volume')
    .addIntegerOption((option) =>
      option.setName('percent').setDescription('0 to 100').setRequired(true).setMinValue(0).setMaxValue(100),
    ),
  new SlashCommandBuilder().setName('nowplaying').setDescription('Show what is playing'),
].map((command) => command.setDMPermission(false).toJSON());

// ---------------------------------------------------------------- voice

const wiredConnections = new WeakSet();
const emptyChannelTimers = new Map();
// Why the bot is joining or leaving, by server, for the activity log.
const joinReasons = new Map();
const leaveReasons = new Map();
let playerIdleTimer = null;

/** With ON_DEMAND on, turn the Spotify player off once the bot is in no voice channel. */
function sleepWhenIdle() {
  if (!config.onDemand) return;
  clearTimeout(playerIdleTimer);
  playerIdleTimer = setTimeout(() => {
    const inVoice = [...getVoiceConnections().values()].some((c) => c.state.status !== VoiceConnectionStatus.Destroyed);
    if (!inVoice) audio.sleep();
  }, PLAYER_IDLE_MS);
}

/** Tell the activity log which channel the bot is in and who is there with it. */
function syncAudience(guild) {
  const connection = activeConnection(guild.id);
  if (connection?.state.status !== VoiceConnectionStatus.Ready) return;
  const channel = guild.channels.cache.get(connection.joinConfig.channelId);
  if (!channel?.isVoiceBased()) return;
  // Without a reason on record, someone dragged the bot to this channel.
  analytics.voiceJoined(guild.id, channel.id, joinReasons.get(guild.id) ?? { reason: 'moved' });
  joinReasons.delete(guild.id);
  recordGuild(guild);
  recordChannel(channel);
  const members = channel.members.filter((member) => !member.user.bot);
  for (const member of members.values()) recordUser(member);
  analytics.audience(
    guild.id,
    channel.id,
    members.map((member) => ({ id: member.id, deaf: Boolean(member.voice.deaf) })),
  );
}

async function connectTo(channel, why = {}) {
  if (!channel.joinable || !channel.speakable) {
    throw new SpotifyError(`I need the Connect and Speak permissions in ${channel}.`);
  }
  joinReasons.set(channel.guild.id, why);
  clearTimeout(playerIdleTimer);
  const playerReady = audio.wake();
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  if (!wiredConnections.has(connection)) {
    wiredConnections.add(connection);
    const guild = channel.guild;
    connection.on('error', (error) => {
      console.error('[voice]', error.message);
      analytics.system('voice', 'error', 'error', error.message);
    });
    connection.on(VoiceConnectionStatus.Ready, () => syncAudience(guild));
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      const why = leaveReasons.get(guild.id) ?? { reason: 'disconnected' };
      leaveReasons.delete(guild.id);
      analytics.voiceLeft(guild.id, why.reason, why.by);
      sleepWhenIdle();
    });
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      analytics.system('voice', 'disconnected', 'warn', guild.name);
      try {
        // Moved to another channel or a brief network drop: it recovers by itself.
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        // Really disconnected (kicked, channel deleted).
        if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      }
    });
    connection.subscribe(audio.player);
  }

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch {
    joinReasons.delete(channel.guild.id);
    analytics.system('voice', 'connect_failed', 'error', `${channel.guild.name} / ${channel.name}`);
    sleepWhenIdle();
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    throw new SpotifyError(`I could not connect to ${channel}. Try again.`);
  }
  syncAudience(channel.guild);
  // Spotify only lists the speaker once the player has signed in.
  await playerReady;
  return connection;
}

function activeConnection(guildId) {
  const connection = getVoiceConnection(guildId);
  return connection && connection.state.status !== VoiceConnectionStatus.Destroyed ? connection : null;
}

async function leave(guildId, reason, by = '') {
  clearTimeout(emptyChannelTimers.get(guildId));
  emptyChannelTimers.delete(guildId);
  const connection = activeConnection(guildId);
  if (!connection) return false;
  leaveReasons.set(guildId, { reason, by });
  connection.destroy();
  // Nobody can hear it any more, so stop the music too. Fails harmlessly if
  // the bot was not the active Spotify device.
  if (api.ready) {
    analytics.intent({ type: 'pause', userId: by });
    await api.pause().catch(() => analytics.cancelIntent());
  }
  return true;
}

// Leave once everyone else has left the channel.
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guild = newState.guild;
  const connection = activeConnection(guild.id);
  if (!connection) return;
  const channel = guild.channels.cache.get(connection.joinConfig.channelId);
  if (!channel?.isVoiceBased()) return;
  syncAudience(guild);

  const listeners = channel.members.filter((member) => !member.user.bot).size;
  if (listeners > 0) {
    clearTimeout(emptyChannelTimers.get(guild.id));
    emptyChannelTimers.delete(guild.id);
  } else if (!emptyChannelTimers.has(guild.id)) {
    emptyChannelTimers.set(
      guild.id,
      setTimeout(() => leave(guild.id, 'channel_empty').catch(() => {}), EMPTY_CHANNEL_GRACE_MS),
    );
  }
});

// ---------------------------------------------------------------- commands

const formatTime = (ms) => {
  const totalSeconds = Math.floor(ms / 1000);
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
};

function requireApi() {
  if (!api.configured) {
    throw new SpotifyError(
      `Playback commands are not set up (SPOTIFY_CLIENT_ID is missing in .env). ` +
        `You can still pick **${config.deviceName}** as the device in your Spotify app.`,
    );
  }
}

/** For commands that only make sense while the Spotify player is running. */
function requirePlayer() {
  requireApi();
  if (!audio.awake) throw new SpotifyError('I am not playing anywhere right now. Use `/join` or `/play`, or ping me from a voice channel.');
}

/** Join the caller's voice channel unless the bot is already in one. */
async function ensureInVoice(interaction, reason) {
  if (activeConnection(interaction.guildId)) return;
  const channel = interaction.member.voice.channel;
  if (!channel) throw new SpotifyError('Join a voice channel first.');
  await connectTo(channel, { by: interaction.user.id, reason });
}

/**
 * Run a playback change on behalf of the person who gave the command, so the
 * activity log can put the change down to them.
 */
async function onBehalf(context, type, action, extra = {}) {
  analytics.intent({ type, userId: context.userId, commandId: context.commandId, query: context.query, ...extra });
  try {
    return await action();
  } catch (error) {
    analytics.cancelIntent();
    throw error;
  }
}

const handlers = {
  async join(interaction) {
    const channel = interaction.member.voice.channel;
    if (!channel) throw new SpotifyError('Join a voice channel first.');
    await connectTo(channel, { by: interaction.user.id, reason: 'command_join' });
    return `Joined ${channel}. Pick **${escapeMarkdown(config.deviceName)}** as the device in Spotify, or use \`/play\`.`;
  },

  async leave(interaction) {
    const left = await leave(interaction.guildId, 'command_leave', interaction.user.id);
    return left ? 'Left the voice channel.' : 'I am not in a voice channel.';
  },

  async play(interaction, context) {
    requireApi();
    await ensureInVoice(interaction, 'command_play');
    context.query = interaction.options.getString('query', true).trim();
    const item = (context.resolved = await api.resolve(context.query));
    await onBehalf(context, 'play', () => api.play(item), { contextUri: item.single ? '' : item.uri });
    return `Playing **${escapeMarkdown(item.label)}**.`;
  },

  async queue(interaction, context) {
    requirePlayer();
    context.query = interaction.options.getString('query', true).trim();
    const item = (context.resolved = await api.resolve(context.query, { tracksOnly: true }));
    await api.queue(item);
    analytics.queued(item.uri, { userId: context.userId, commandId: context.commandId, query: context.query });
    return `Added **${escapeMarkdown(item.label)}** to the queue.`;
  },

  async pause(interaction, context) {
    requirePlayer();
    await onBehalf(context, 'pause', () => api.pause());
    return 'Paused.';
  },

  async resume(interaction, context) {
    requireApi();
    await ensureInVoice(interaction, 'command_resume');
    await onBehalf(context, 'resume', () => api.resume());
    return 'Resumed.';
  },

  async skip(interaction, context) {
    requirePlayer();
    await onBehalf(context, 'skip', () => api.next());
    return 'Skipped.';
  },

  async previous(interaction, context) {
    requirePlayer();
    await onBehalf(context, 'previous', () => api.previous());
    return 'Back to the previous track.';
  },

  async volume(interaction, context) {
    requirePlayer();
    const percent = interaction.options.getInteger('percent', true);
    await onBehalf(context, 'volume', () => api.setVolume(percent));
    return `Volume set to ${percent}%.`;
  },

  async nowplaying() {
    requireApi();
    const now = await api.nowPlaying();
    if (!now) return 'Nothing is playing.';
    const title = now.url ? `[${escapeMarkdown(now.label)}](<${now.url}>)` : escapeMarkdown(now.label);
    const where = now.onBot ? '' : ` on another device (${escapeMarkdown(now.deviceName ?? 'unknown')})`;
    return `${now.isPlaying ? 'Playing' : 'Paused'}: **${title}** (${formatTime(now.progressMs)} / ${formatTime(now.durationMs)})${where}`;
  },
};

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
  const handler = handlers[interaction.commandName];
  if (!handler) return;

  const startedAt = Date.now();
  const context = { commandId: newId('C'), userId: interaction.user.id, query: '', resolved: null };
  recordGuild(interaction.guild);
  recordUser(interaction.member);
  if (interaction.channel) recordChannel(interaction.channel);
  // result: ok, refused (a problem the person was told about), error (a fault in the bot), denied.
  const record = (result, reply, error = '') =>
    analytics.command({
      commandId: context.commandId,
      at: startedAt,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      userId: interaction.user.id,
      command: interaction.commandName,
      options: Object.fromEntries(interaction.options.data.map((option) => [option.name, option.value])),
      userVoiceChannelId: interaction.member.voice.channelId,
      query: context.query,
      resolved: context.resolved,
      result,
      reply,
      error,
      responseMs: Date.now() - startedAt,
    });

  if (config.allowedUserIds.length > 0 && !config.allowedUserIds.includes(interaction.user.id)) {
    const reply = 'You are not allowed to control this bot.';
    await interaction.reply({ content: reply, flags: MessageFlags.Ephemeral });
    record('denied', reply);
    return;
  }

  try {
    await interaction.deferReply();
    const reply = await handler(interaction, context);
    await interaction.editReply(reply);
    record('ok', reply);
  } catch (error) {
    const expected = error instanceof SpotifyError;
    if (!expected) console.error(`[command /${interaction.commandName}]`, error);
    const message = expected ? error.message : 'Something went wrong. Check the bot console.';
    await interaction.editReply(message).catch(() => {});
    record(expected ? 'refused' : 'error', message, error.message);
  }
});

// Pinging the bot (@mention) from a voice channel is the same as /join.
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.inGuild() || !message.mentions.users.has(client.user.id)) return;
  const startedAt = Date.now();
  const commandId = newId('C');
  const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!member) return;
  recordGuild(message.guild);
  recordUser(member);
  recordChannel(message.channel);

  let result = 'ok';
  let reply;
  let problem = '';
  if (config.allowedUserIds.length > 0 && !config.allowedUserIds.includes(message.author.id)) {
    result = 'denied';
    reply = 'You are not allowed to control this bot.';
  } else {
    try {
      const channel = member.voice.channel;
      if (!channel) throw new SpotifyError('Join a voice channel first, then ping me again.');
      const alreadyThere = activeConnection(message.guildId)?.joinConfig.channelId === channel.id;
      await connectTo(channel, { by: message.author.id, reason: 'mention' });
      reply = alreadyThere
        ? `I am already in ${channel}. Pick **${escapeMarkdown(config.deviceName)}** as the device in Spotify, or use \`/play\`.`
        : `Joined ${channel}. Pick **${escapeMarkdown(config.deviceName)}** as the device in Spotify, or use \`/play\`.`;
    } catch (error) {
      const expected = error instanceof SpotifyError;
      if (!expected) console.error('[mention]', error);
      result = expected ? 'refused' : 'error';
      reply = expected ? error.message : 'Something went wrong. Check the bot console.';
      problem = error.message;
    }
  }
  // Fails without the Send Messages permission; joining the channel is the answer then.
  await message.reply({ content: reply, allowedMentions: { repliedUser: false } }).catch(() => {});
  analytics.command({
    commandId,
    at: startedAt,
    guildId: message.guildId,
    channelId: message.channelId,
    userId: message.author.id,
    command: 'mention',
    userVoiceChannelId: member.voice.channelId,
    result,
    reply,
    error: problem,
    responseMs: Date.now() - startedAt,
  });
});

// ---------------------------------------------------------------- startup

// Two copies of the bot would fight over the Spotify player and answer every command twice.
const pidFile = path.join(config.cacheDir, 'bot.pid');
try {
  const pid = Number.parseInt(readFileSync(pidFile, 'utf8'), 10);
  const listing = pid > 0 ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }) : '';
  if (listing.toLowerCase().startsWith('"node.exe"')) {
    console.error(`The bot is already running (process ${pid}), possibly in the background. Stop it first with scripts\\stop.cmd.`);
    process.exit(1);
  }
} catch {
  // No pid file, or this is not Windows: nothing to check.
}

async function registerCommands(guild) {
  try {
    await guild.commands.set(commands);
  } catch (error) {
    console.error(`[discord] Could not register commands in "${guild.name}": ${error.message}`);
  }
}

/**
 * The last run ended without a clean shutdown (a crash, or the window was
 * closed). If that was moments ago, pick up where it left off.
 */
async function resumeLastRun(lastRun) {
  if (!lastRun || Date.now() - lastRun.heartbeat > REJOIN_WINDOW_MS) return;
  let rejoined = false;
  for (const { guildId, channelId } of lastRun.voice) {
    const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId);
    if (!channel?.isVoiceBased() || !channel.members.some((member) => !member.user.bot)) continue;
    try {
      await connectTo(channel, { reason: 'auto_rejoin' });
      rejoined = true;
      console.log(`[discord] Rejoined "${channel.name}" after the restart.`);
    } catch (error) {
      console.error(`[discord] Could not rejoin "${channel.name}": ${error.message}`);
    }
  }
  if (!rejoined || !api.ready || !(lastRun.wasPlaying || lastRun.wasActive)) return;
  // Soloist needs a few seconds to sign in before Spotify lists it again.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (lastRun.wasPlaying) {
        analytics.intent({ type: 'bot_resume' });
        await api.resume();
        console.log('[spotify-api] Resumed playback after the restart.');
      } else {
        // It was paused on the bot: stay the selected device, so "play" in Spotify comes out here.
        await api.select();
        console.log('[spotify-api] Selected the bot as the Spotify device again after the restart.');
      }
      return;
    } catch {
      analytics.cancelIntent();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }
}

client.once(Events.ClientReady, async (ready) => {
  console.log(`[discord] Logged in as ${ready.user.tag} in ${ready.guilds.cache.size} server(s).`);
  analytics.system('discord', 'ready', 'info', `${ready.user.tag} in ${ready.guilds.cache.size} server(s)`);
  ready.guilds.cache.forEach(recordGuild);
  await Promise.all(ready.guilds.cache.map(registerCommands));
  console.log(
    config.onDemand
      ? `[discord] Ready. The Spotify player starts when someone uses /join or /play, or pings the bot from a voice channel.`
      : `[discord] Ready. Use /join in a server, then pick "${config.deviceName}" in Spotify.`,
  );
  await resumeLastRun(lastRun);
});
client.on(Events.GuildCreate, (guild) => {
  recordGuild(guild);
  analytics.system('discord', 'server_added', 'info', guild.name, guild.id);
  return registerCommands(guild);
});
client.on(Events.GuildDelete, (guild) => analytics.system('discord', 'server_removed', 'warn', guild.name ?? '', guild.id));
client.on(Events.ShardDisconnect, (event) => analytics.system('discord', 'disconnected', 'warn', '', event.code));
client.on(Events.ShardReconnecting, () => analytics.system('discord', 'reconnecting', 'warn'));
client.on(Events.ShardResume, () => analytics.system('discord', 'reconnected', 'info'));
client.on(Events.ShardError, (error) => analytics.system('discord', 'error', 'error', error.message));
client.on(Events.Error, (error) => analytics.system('discord', 'error', 'error', error.message));

audio.on('track', (name) => {
  client.user?.setActivity(name, { type: ActivityType.Listening });
});

let shuttingDown = false;
let exitReason = 'shutdown';
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nShutting down...');
  audio.stop();
  analytics.close(exitReason);
  client.destroy().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtExceptionMonitor', (error) => {
  exitReason = 'crash';
  analytics.system('bot', 'crash', 'error', error?.stack ?? String(error));
});
process.on('exit', () => {
  audio.stop();
  analytics.close(exitReason);
  rmSync(pidFile, { force: true });
});

let lastRun = null;
try {
  mkdirSync(config.cacheDir, { recursive: true });
  writeFileSync(pidFile, String(process.pid));
  lastRun = analytics.start({
    botVersion: JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
    soloistVersion: audio.soloistVersion(),
  });
  await audio.start();
  if (api.configured) {
    await api.init().catch((error) => {
      console.error(`[spotify-api] ${error.message}\n[spotify-api] Playback commands are disabled for this run.`);
    });
  } else {
    console.log('[spotify-api] SPOTIFY_CLIENT_ID not set: playback commands are off, Spotify Connect still works.');
  }
  await client.login(config.discordToken);
} catch (error) {
  console.error(`Startup failed: ${error.message}`);
  exitReason = 'startup_failed';
  analytics.system('bot', 'startup_failed', 'error', error.message);
  audio.stop();
  process.exit(1);
}
