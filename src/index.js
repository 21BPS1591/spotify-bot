import {
  ActivityType,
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
  joinVoiceChannel,
} from '@discordjs/voice';
import { config } from './config.js';
import { SpotifyAudio } from './audio.js';
import { SpotifyApi, SpotifyError } from './spotify.js';

// How long the bot stays in a voice channel after the last person leaves.
const EMPTY_CHANNEL_GRACE_MS = 60_000;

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
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [] },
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

async function connectTo(channel) {
  if (!channel.joinable || !channel.speakable) {
    throw new SpotifyError(`I need the Connect and Speak permissions in ${channel}.`);
  }
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  if (!wiredConnections.has(connection)) {
    wiredConnections.add(connection);
    connection.on('error', (error) => console.error('[voice]', error.message));
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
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
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    throw new SpotifyError(`I could not connect to ${channel}. Try again.`);
  }
  return connection;
}

function activeConnection(guildId) {
  const connection = getVoiceConnection(guildId);
  return connection && connection.state.status !== VoiceConnectionStatus.Destroyed ? connection : null;
}

async function leave(guildId) {
  clearTimeout(emptyChannelTimers.get(guildId));
  emptyChannelTimers.delete(guildId);
  const connection = activeConnection(guildId);
  if (!connection) return false;
  connection.destroy();
  // Nobody can hear it any more, so stop the music too. Fails harmlessly if
  // the bot was not the active Spotify device.
  if (api.ready) await api.pause().catch(() => {});
  return true;
}

// Leave once everyone else has left the channel.
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guild = newState.guild;
  const connection = activeConnection(guild.id);
  if (!connection) return;
  const channel = guild.channels.cache.get(connection.joinConfig.channelId);
  if (!channel?.isVoiceBased()) return;

  const listeners = channel.members.filter((member) => !member.user.bot).size;
  if (listeners > 0) {
    clearTimeout(emptyChannelTimers.get(guild.id));
    emptyChannelTimers.delete(guild.id);
  } else if (!emptyChannelTimers.has(guild.id)) {
    emptyChannelTimers.set(
      guild.id,
      setTimeout(() => leave(guild.id).catch(() => {}), EMPTY_CHANNEL_GRACE_MS),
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

/** Join the caller's voice channel unless the bot is already in one. */
async function ensureInVoice(interaction) {
  if (activeConnection(interaction.guildId)) return;
  const channel = interaction.member.voice.channel;
  if (!channel) throw new SpotifyError('Join a voice channel first.');
  await connectTo(channel);
}

const handlers = {
  async join(interaction) {
    const channel = interaction.member.voice.channel;
    if (!channel) throw new SpotifyError('Join a voice channel first.');
    await connectTo(channel);
    return `Joined ${channel}. Pick **${escapeMarkdown(config.deviceName)}** as the device in Spotify, or use \`/play\`.`;
  },

  async leave(interaction) {
    return (await leave(interaction.guildId)) ? 'Left the voice channel.' : 'I am not in a voice channel.';
  },

  async play(interaction) {
    requireApi();
    await ensureInVoice(interaction);
    const label = await api.play(interaction.options.getString('query', true).trim());
    return `Playing **${escapeMarkdown(label)}**.`;
  },

  async queue(interaction) {
    requireApi();
    const label = await api.queue(interaction.options.getString('query', true).trim());
    return `Added **${escapeMarkdown(label)}** to the queue.`;
  },

  async pause() {
    requireApi();
    await api.pause();
    return 'Paused.';
  },

  async resume(interaction) {
    requireApi();
    await ensureInVoice(interaction);
    await api.resume();
    return 'Resumed.';
  },

  async skip() {
    requireApi();
    await api.next();
    return 'Skipped.';
  },

  async previous() {
    requireApi();
    await api.previous();
    return 'Back to the previous track.';
  },

  async volume(interaction) {
    requireApi();
    const percent = interaction.options.getInteger('percent', true);
    await api.setVolume(percent);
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

  if (config.allowedUserIds.length > 0 && !config.allowedUserIds.includes(interaction.user.id)) {
    await interaction.reply({ content: 'You are not allowed to control this bot.', flags: MessageFlags.Ephemeral });
    return;
  }

  try {
    await interaction.deferReply();
    await interaction.editReply(await handler(interaction));
  } catch (error) {
    if (!(error instanceof SpotifyError)) console.error(`[command /${interaction.commandName}]`, error);
    const message = error instanceof SpotifyError ? error.message : 'Something went wrong. Check the bot console.';
    await interaction.editReply(message).catch(() => {});
  }
});

// ---------------------------------------------------------------- startup

async function registerCommands(guild) {
  try {
    await guild.commands.set(commands);
  } catch (error) {
    console.error(`[discord] Could not register commands in "${guild.name}": ${error.message}`);
  }
}

client.once(Events.ClientReady, async (ready) => {
  console.log(`[discord] Logged in as ${ready.user.tag} in ${ready.guilds.cache.size} server(s).`);
  await Promise.all(ready.guilds.cache.map(registerCommands));
  console.log(`[discord] Ready. Use /join in a server, then pick "${config.deviceName}" in Spotify.`);
});
client.on(Events.GuildCreate, registerCommands);

audio.on('track', (name) => {
  client.user?.setActivity(name, { type: ActivityType.Listening });
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nShutting down...');
  audio.stop();
  client.destroy().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => audio.stop());

try {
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
  audio.stop();
  process.exit(1);
}
