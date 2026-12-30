# Spotify Discord Bot

A Discord bot that shows up in your Spotify app as a speaker. Whatever you play
on it is streamed into the voice channel the bot is in. You can drive it two ways:

- **From the Spotify app** (phone, desktop or web): open the device picker and choose **Discord Bot**.
- **From Discord**: `/play never gonna give you up`, `/skip`, `/pause` and so on.

It plays from your own Spotify account, so it needs **Spotify Premium**. It runs on **Windows 10/11**.

## How it works

```
Spotify  ->  Soloist (Spotify's headless player)  ->  capture helper  ->  Opus  ->  Discord voice
```

- [Spotify Soloist](https://developer.spotify.com/documentation/soloist/concepts/overview) is
  Spotify's own headless Spotify Connect player. It can only play to a Windows sound device.
- `capture/` is a small Rust program that records the sound of the Soloist process only
  (not other sounds on the PC) and hands it to the bot.
- The helper also turns Soloist down to an inaudible level in the Windows volume mixer and
  amplifies its capture back up, so the music is not heard on the PC running the bot.
- The slash commands use the Spotify Web API to control the speaker.

The open-source player librespot is not used: Spotify no longer gives it playback keys for
newer accounts.

## Setup

### 1. Requirements

- Node.js 22 or newer, then `npm install` in this folder
- [Rust](https://rustup.rs), then build the capture helper:

  ```
  cd capture
  cargo build --release
  ```

### 2. Soloist

1. Download the Windows build from Spotify's
   [Soloist downloads page](https://developer.spotify.com/personal/documentation/soloist/reference/downloads-and-updates)
   and extract `soloist.exe` into the `soloist` folder.
2. Generate an API key at <https://developer.spotify.com/dashboard/soloist>.
3. Save the key (paste it when asked):

   ```
   soloist\soloist.exe setup-api-key --data-dir cache\soloist\data
   ```

Each Soloist build stops working 90 days after it was built. The bot's log says how many days
are left. To update, download the current build and replace `soloist\soloist.exe`.

### 3. Discord bot

1. Go to <https://discord.com/developers/applications> and click **New Application**.
2. Open **Bot**, click **Reset Token** and copy the token.
3. Open **OAuth2 > URL Generator**. Tick the scopes `bot` and `applications.commands`,
   and the bot permissions **View Channels**, **Connect** and **Speak**.
4. Open the generated URL and add the bot to your server.

### 4. Spotify app (for the slash playback commands)

Skip this if you only want to control the bot from the Spotify app.

1. Go to <https://developer.spotify.com/dashboard> and click **Create app**.
2. Add the redirect URI `http://127.0.0.1:8888/callback` (it must be `127.0.0.1`, not `localhost`).
3. Copy the **Client ID**. No client secret is needed.

### 5. Configure and run

Copy `.env.example` to `.env`, fill in `DISCORD_TOKEN` (and `SPOTIFY_CLIENT_ID`), then:

```
npm start
```

First run only:

1. **Pair the speaker.** Open the Spotify app on the same network as this PC, open the device
   picker and choose **Discord Bot**. Allow Soloist through Windows Firewall if asked.
2. **Allow playback control** in the browser window that opens (only if `SPOTIFY_CLIENT_ID` is set).

Both are remembered in the `cache` folder.

## Using it

1. Join a voice channel and run `/join`, or ping the bot (`@Spotify Bot`).
2. In Spotify, open the device picker and choose **Discord Bot**. Or run `/play <song>`.

| Command | What it does |
| --- | --- |
| `/join`, or pinging the bot | Join your voice channel |
| `/leave` | Leave and pause |
| `/play <query>` | Play a song by name, or a Spotify link to a track, album, playlist or artist |
| `/queue <query>` | Add a song to the queue |
| `/pause`, `/resume` | Pause or resume |
| `/skip`, `/previous` | Next or previous track |
| `/volume <0-100>` | Set the Spotify volume |
| `/nowplaying` | Show the current track |

The bot leaves by itself one minute after the last person leaves the channel. If it is killed
or crashes and is started again within five minutes, it goes back to the channel it was in.

## Running it in the background

`npm start` runs the bot in a window that has to stay open. To have it start by itself, without a
window, every time you sign in to Windows:

```
powershell -ExecutionPolicy Bypass -File scripts\startup.ps1
```

Its output then goes to `logs\bot.log`. `scripts\stop.cmd` stops it, and running the first
command again with `-Remove` takes it out of Windows startup.

With `ON_DEMAND=on` in `.env`, only the Discord side keeps running. The Spotify player starts when
someone uses `/join` or `/play` or pings the bot from a voice channel, and stops a minute after
the bot leaves. The speaker is not visible in the Spotify app while it is stopped. Pair the
speaker (step 5 of the setup) after a first `/join`.

## Activity data

The bot records what it plays, who listens, the commands people give and how well it is running,
as CSV tables in the `data` folder, ready for Power BI or Excel. [DATA.md](DATA.md) describes
every table and column and how to load them. Set `ANALYTICS=off` in `.env` to record nothing.

## Good to know

- The bot must be running on a computer for the speaker to appear in Spotify.
- Volume: the Spotify volume slider (or `/volume`) sets how loud the bot is for everyone.
  Each listener can also right-click the bot in Discord and set their own volume.
- The bot keeps Soloist's slider in the Windows volume mixer near zero so you do not hear the
  music twice. Set `LOCAL_SOUND=on` in `.env` to hear it on the PC too. Do not mute Soloist in
  the mixer: that silences the bot as well (the bot unmutes it when it notices).
- Anyone in the server can use the commands unless you set `ALLOWED_USER_IDS` in `.env`.
- The `cache` folder and `.env` hold your logins and keys. Do not share them.
- The `data` folder holds the Discord names and listening history of the people in your server.
  It stays on your PC; treat it as their information.
- To use a different Spotify account, stop the bot and run
  `soloist\soloist.exe -n "Discord Bot" --data-dir cache\soloist\data --pair`, then delete
  `cache\spotify-api-token.json` and start the bot again.
- Spotify's terms are written for personal listening and restrict capturing or broadcasting
  its audio, so keep this to a private server with friends.
