import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = (name, fallback = '') => (process.env[name] ?? '').trim() || fallback;

function intInRange(name, fallback, min, max) {
  const value = Number.parseInt(env(name, String(fallback)), 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}`);
  }
  return value;
}

export const config = {
  discordToken: env('DISCORD_TOKEN'),
  // Name the bot shows up as in Spotify's device picker.
  deviceName: env('DEVICE_NAME', 'Discord Bot'),
  // Only used the first time the speaker is set up; after that Spotify remembers the volume.
  initialVolume: intInRange('INITIAL_VOLUME', 100, 0, 100),
  // "on": the Spotify player only runs while the bot is in a voice channel.
  onDemand: ['on', 'true', 'yes', '1'].includes(env('ON_DEMAND', 'off').toLowerCase()),
  // Whether the music should also be heard on the PC running the bot.
  localSound: ['on', 'true', 'yes', '1'].includes(env('LOCAL_SOUND', 'off').toLowerCase()),
  // Spotify's official headless player, and the helper that records its sound.
  soloistPath: env('SOLOIST_PATH', path.join(ROOT, 'soloist', 'soloist.exe')),
  capturePath: env('CAPTURE_PATH', path.join(ROOT, 'capture', 'target', 'release', 'app-audio-capture.exe')),
  soloistDataDir: path.join(ROOT, 'cache', 'soloist', 'data'),
  soloistCacheDir: path.join(ROOT, 'cache', 'soloist', 'cache'),
  // Optional: enables /play, /pause, /skip and the other playback commands.
  spotifyClientId: env('SPOTIFY_CLIENT_ID'),
  spotifyRedirectPort: intInRange('SPOTIFY_REDIRECT_PORT', 8888, 1, 65535),
  // Optional: comma-separated Discord user IDs allowed to use the bot. Empty = everyone.
  allowedUserIds: env('ALLOWED_USER_IDS')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),
  // Activity log for reporting (CSV tables). "off" records nothing.
  analytics: !['off', 'false', 'no', '0'].includes(env('ANALYTICS', 'on').toLowerCase()),
  dataDir: env('DATA_DIR', path.join(ROOT, 'data')),
  cacheDir: path.join(ROOT, 'cache'),
  tokenFile: path.join(ROOT, 'cache', 'spotify-api-token.json'),
};
