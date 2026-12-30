# Activity data

While it runs, the bot records what happens as CSV tables in the `data` folder, ready for Power BI or Excel. Nothing is sent anywhere; the folder stays on the PC running the bot and is not part of the git repository.

Set `ANALYTICS=off` in `.env` to record nothing. `DATA_DIR` moves the folder.

## What is in the folder

| Path | What it is |
| --- | --- |
| `data/*.csv` | The tables described below. Load these. |
| `data/raw/events-YYYY-MM.jsonl` | Every event exactly as it arrived, one JSON object per line. A safety net: if a table lacks something you want later, it can be rebuilt from here. |
| `data/state/` | The bot's own working files. Leave them alone. |
| `data/archive/` | Copies of tables from before an upgrade added columns. |
| `data/pending/` | Rows waiting for a table that was locked (open in Excel) at shutdown. |

A row is written when the thing it describes ends: a play when the track stops, a voice session when the bot leaves. What is still going on appears once it ends. If the bot is killed, the next start writes those rows with the end reason `unclean_shutdown`, accurate to about 10 seconds.

## Loading into Power BI

1. **Get data → Folder**, pick the `data` folder, then **Transform data**. Filter `Extension` to `.csv`. Or load each file with **Get data → Text/CSV**.
2. File origin is **65001: Unicode (UTF-8)**, delimiter is comma.
3. Set every column ending in `_id` to **Text**. Discord IDs are 18 to 19 digits and lose their last digits as numbers.
4. Create the relationships below (all many-to-one, from the fact table to the lookup table).
5. Mark `dim_date` as the date table on `date`.

Refresh at any time; the bot keeps writing while Power BI reads. Avoid leaving a table open in Excel: rows for a locked file wait in memory until it is closed.

### Relationships

| From | To |
| --- | --- |
| `plays[track_id]`, `listens[track_id]` | `dim_tracks[track_id]` |
| `plays[album_id]`, `dim_tracks[album_id]` | `dim_albums[album_id]` |
| `plays[primary_artist_id]` | `dim_artists[artist_id]` |
| `track_artists[track_id]` / `track_artists[artist_id]` | `dim_tracks` / `dim_artists` (for every artist on a track, not only the first) |
| `plays[context_uri]` | `dim_contexts[context_uri]` |
| `listens[play_id]`, `playback_events[play_id]` | `plays[play_id]` |
| `listens[user_id]`, `commands[user_id]`, `presence[user_id]`, `plays[started_by_user_id]` | `dim_users[user_id]` |
| `plays[command_id]`, `playback_events[command_id]` | `commands[command_id]` |
| any `guild_id`, `channel_id` | `dim_guilds[guild_id]`, `dim_channels[channel_id]` |
| `plays[voice_session_id]`, `listens[...]`, `presence[...]` | `voice_sessions[voice_session_id]` |
| any `bot_session_id` | `bot_sessions[bot_session_id]` |
| any `date` | `dim_date[date]` |

`plays` has several user columns (`started_by_user_id`, `ended_by_user_id`, `context_started_by_user_id`); only one can be the active relationship to `dim_users`. Use `USERELATIONSHIP` for the others.

### Measures to start with

```DAX
Plays = COUNTROWS(plays)
Streams = CALCULATE(COUNTROWS(plays), plays[counted_as_stream] = TRUE())
Hours Played = SUM(plays[listened_ms]) / 3600000
Listener Hours = SUM(listens[heard_ms]) / 3600000
Skip Rate = DIVIDE(CALCULATE(COUNTROWS(plays), plays[skipped] = TRUE()), COUNTROWS(plays))
Avg Listeners = DIVIDE(SUM(plays[listener_ms]), SUM(plays[voice_ms]))
Unique Listeners = DISTINCTCOUNT(listens[user_id])
Command Success Rate = DIVIDE(CALCULATE(COUNTROWS(commands), commands[result] = "ok"), COUNTROWS(commands))
```

## Conventions

- **Times** come twice: `_utc`, and `_local` in the time zone of the PC running the bot (recorded in `bot_sessions`). `date` and `hour` are local.
- **Durations** are in milliseconds (`_ms`) or seconds (`_s`).
- **True/false** columns hold `true` or `false`.
- **Empty** means not known or not applicable.
- Text that starts with `=`, `+`, `-` or `@` gets a leading `'`, so that names and search text typed by other people cannot run as formulas in Excel.

## Fact tables

### `plays`: one row per track the bot played

A play starts when the bot starts playing a track and ends when the track ends, is replaced or stops. Music the account plays on another device is not recorded.

| Column | Meaning |
| --- | --- |
| `play_id` | Key. |
| `started_*`, `ended_*`, `date`, `hour` | When it played. A track left paused ends at the moment it was paused. |
| `track_id`, `track_uri`, `track_name`, `artist_names`, `primary_artist_id`, `album_id`, `album_name` | What played. The names repeat `dim_tracks` for convenience. |
| `item_type` | `track` or `episode`. |
| `duration_ms` | Length of the track. |
| `listened_ms` | Time it actually played (pauses and seeks excluded). |
| `completion_pct` | `listened_ms` as a share of `duration_ms`. |
| `counted_as_stream` | Played for 30 seconds or more, Spotify's threshold for a stream. |
| `finished` | Reached its end. |
| `skipped` | Replaced by another track before its end. |
| `start_position_ms`, `end_position_ms` | Where in the track it started and stopped. |
| `start_reason` | `command_play`, `command_queue`, `command_skip`, `command_previous`, `command_resume`, `auto_next` (the previous track finished), `spotify_app` (chosen in the Spotify app), `repeat`, `bot_resume` (picked up after a restart). |
| `started_by_user_id` | The Discord user whose command started it. Empty when it came from the Spotify app or followed on by itself. |
| `request_query`, `command_id` | What that user typed, and the row in `commands`. |
| `queue_source` | Where Spotify took the track from: `context` (the playlist or album), `queue`, `autoplay` (Spotify's own suggestions). |
| `end_reason` | `finished`, `command_skip`, `command_previous`, `command_play` (replaced by a `/play`), `changed_in_app`, `left_paused`, `stopped`, `device_inactive` (playback moved to another device), `player_stopped`, `bot_shutdown`, `unclean_shutdown`. |
| `ended_by_user_id` | The Discord user who skipped, replaced or paused it. |
| `context_uri`, `context_type`, `context_name` | The playlist, album or artist it was played from. |
| `context_started_by_user_id` | Who started that playlist or album with `/play`, for the tracks that followed. |
| `shuffle`, `smart_shuffle`, `repeat` | Playback options when it started. `repeat` is `off`, `context` or `track`. |
| `volume_start`, `volume_end` | Spotify volume, 0 to 100. |
| `audio_quality` | Quality tier Spotify delivered, such as `high` or `very_high`. |
| `pause_count`, `paused_ms`, `seek_count` | Pauses that were resumed, and jumps within the track. |
| `heard_in_discord` | The bot was in a voice channel for at least part of it. |
| `voice_ms` | How much of it played while the bot was in a voice channel. |
| `guild_id`, `channel_id`, `voice_session_id` | Where the bot was when it started. |
| `listeners_start`, `listeners_peak` | People listening when it started, and the most at once. |
| `listeners_unique` | People who heard at least a second of it. |
| `listener_ms` | Listening time summed over everyone (three people for one minute is 180000). |

### `listens`: one row per person per play

The table for "who listens to what". A row exists for everyone who heard at least one second of a play.

| Column | Meaning |
| --- | --- |
| `listen_id` | Key. |
| `play_id`, `user_id`, `track_id` | The play, the listener and the track. |
| `guild_id`, `channel_id`, `voice_session_id` | Where they listened. |
| `started_*`, `date`, `hour` | Start of the play. |
| `heard_ms` | How long they were in the channel, not deafened, while it played. |
| `deafened_ms` | How long they were in the channel but deafened while it played. |
| `heard_pct_of_track` | `heard_ms` as a share of the track's length. |
| `present_at_start`, `present_at_end` | Whether they were there for the start and the end. |

### `commands`: one row per slash command

| Column | Meaning |
| --- | --- |
| `command_id` | Key. |
| `at_*`, `date`, `hour` | When it was given. |
| `guild_id`, `channel_id`, `user_id` | Where and by whom. `channel_id` is the text channel. |
| `command` | `play`, `queue`, `pause`, `resume`, `skip`, `previous`, `volume`, `nowplaying`, `join`, `leave`, and `mention` (the bot was pinged). |
| `query` | The search text or link for `/play` and `/queue`. |
| `options_json` | Every option as typed. |
| `result` | `ok`, `refused` (a problem the person was told about, such as not being in a voice channel), `error` (a fault in the bot), `denied` (not on the allowed list). |
| `reply`, `error` | What the bot answered, and the underlying error. |
| `response_ms` | Time from the command to the answer. |
| `resolved_uri`, `resolved_type`, `resolved_label` | What the search or link turned out to be. |
| `user_voice_channel_id` | The voice channel the person was in. |
| `bot_in_voice` | Whether the bot was in a voice channel in that server. |

### `voice_sessions`: one row per stay in a voice channel

| Column | Meaning |
| --- | --- |
| `voice_session_id` | Key. |
| `guild_id`, `channel_id` | Where. |
| `joined_*`, `left_*`, `date`, `duration_s` | When and how long. |
| `start_reason`, `started_by_user_id` | `command_join`, `command_play`, `command_resume`, `mention`, `auto_rejoin` (after a restart), `moved` (dragged to another channel). |
| `end_reason`, `ended_by_user_id` | `command_leave`, `channel_empty` (everyone left), `disconnected`, `moved`, `bot_shutdown`, `unclean_shutdown`. |
| `plays`, `music_ms` | Tracks and playing time during the stay. |
| `listeners_peak`, `listeners_unique`, `listener_ms` | Audience during the stay. |

### `presence`: one row per person per stay with the bot

Who was in the bot's voice channel, and for how long. Only the bot's own channel, and only while the bot is in it.

| Column | Meaning |
| --- | --- |
| `presence_id` | Key. |
| `voice_session_id`, `guild_id`, `channel_id`, `user_id` | Which stay, and who. |
| `joined_*`, `left_*`, `date`, `duration_s` | When and how long. |
| `heard_ms` | Music they heard in that time. |
| `there_when_bot_joined` | They were already in the channel when the bot arrived. |
| `end_reason` | `left`, `bot_left`, `unclean_shutdown`. |

### `playback_events`: one row per change in playback

| Column | Meaning |
| --- | --- |
| `event_id` | Key. |
| `at_*`, `date` | When. |
| `event` | `track_start`, `pause`, `resume`, `seek`, `volume`, `shuffle`, `smart_shuffle`, `repeat`, `context`, `queue_add`, `device_active`, `device_inactive`. |
| `value`, `previous_value` | The new and old value: volume, position, on/off, URI. |
| `position_ms`, `track_id`, `play_id` | Where in which track. |
| `by_user_id`, `command_id` | The Discord user and command behind it. Empty when it was done in the Spotify app. |

### `health`: one row per minute while the bot is in a voice channel or sending audio

| Column | Meaning |
| --- | --- |
| `at_*`, `date` | End of the minute. |
| `in_voice`, `voice_channels`, `listeners` | Where the bot is and who hears it. |
| `player_status` | `playing`, `paused`, `idle`, or `elsewhere` (the account is playing on another device). |
| `audio_ms`, `packets` | Audio sent to Discord in the minute. 60000 is a full minute. |
| `dropped_ms` | Audio thrown away to catch up after falling behind. |
| `audio_stops` | Times the audio stream stopped: pauses, gaps between tracks, dropouts. |
| `peak_dbfs`, `rms_dbfs` | Loudness of what was sent (0 is the maximum; lower is quieter). |
| `queue_ms_max` | The most audio that was waiting to be sent. |
| `voice_ping_ms`, `voice_udp_ping_ms`, `gateway_ping_ms` | Network delay to Discord. |
| `cpu_pct`, `memory_mb` | Load of the bot process. |

### `system_events`: starts, stops and faults

| Column | Meaning |
| --- | --- |
| `event_id`, `at_*`, `date` | Key and time. |
| `component` | `bot`, `soloist`, `capture`, `audio`, `voice`, `discord`. |
| `event` | Such as `started`, `stopped`, `exited`, `crash`, `recovered`, `logged_in`, `ready`, `disconnected`, `reconnected`, `connect_failed`, `build_expired`, `server_added`, `server_removed`. |
| `severity` | `info`, `warn`, `error`. |
| `detail`, `code` | Message and exit or close code. |

### `bot_sessions`: one row per run of the bot

| Column | Meaning |
| --- | --- |
| `bot_session_id` | Key. |
| `started_*`, `ended_*`, `date`, `uptime_s` | When it ran. |
| `end_reason` | `shutdown`, `crash`, `startup_failed`, `unclean_shutdown` (killed, or the PC went off). |
| `plays`, `commands`, `voice_sessions`, `music_ms` | Totals for the run. |
| `bot_version`, `node_version`, `soloist_version`, `device_name`, `os` | What was running. |
| `timezone`, `utc_offset_min` | Time zone behind the `_local` columns. |

## Lookup tables

These are rewritten as details come in, with one row per thing.

| Table | Key | Columns |
| --- | --- | --- |
| `dim_tracks` | `track_id` | `name`, `item_type`, `duration_ms`, `explicit`, `isrc`, `isrc_country` (where the recording was registered; a rough guide to its origin), `track_number`, `disc_number`, `album_id`, `album_name`, `album_type`, `release_date`, `release_year`, `primary_artist_id`, `primary_artist_name`, `artist_names`, `artist_count`, `cover_url`, `spotify_url`, `first_played_utc`, `popularity` |
| `dim_albums` | `album_id` | `name`, `album_type`, `release_date`, `release_year`, `total_tracks`, `label`, `upc`, `copyright`, `artist_names`, `cover_url`, `spotify_url`, `popularity` |
| `dim_artists` | `artist_id` | `name`, `image_url`, `spotify_url`, `genres`, `popularity`, `followers` |
| `track_artists` | `track_id` + `artist_id` | `position` (1 is the main artist) |
| `dim_contexts` | `context_uri` | `context_type`, `name`, `owner_name`, `description`, `public`, `collaborative`, `followers`, `total_items`, `cover_url`, `spotify_url` |
| `dim_users` | `user_id` | `username`, `global_name`, `display_name` (their name in the server), `is_bot`, `avatar_url`, `first_seen_utc`, `last_seen_utc` |
| `dim_guilds` | `guild_id` | `name`, `member_count`, `icon_url`, `first_seen_utc` |
| `dim_channels` | `channel_id` | `guild_id`, `name`, `type`, `category`, `bitrate`, `user_limit`, `first_seen_utc` |
| `dim_date` | `date` | `year`, `quarter`, `month`, `month_name`, `year_month`, `day`, `week` (ISO), `weekday` (1 is Monday), `weekday_name`, `is_weekend` |

`details_loaded` says whether Spotify's Web API details have been fetched for the row. Set image columns (`cover_url`, `image_url`, `avatar_url`, `icon_url`) to the data category **Image URL** to show pictures in visuals.

## What Spotify does not provide

Spotify's Web API no longer returns these for apps like this one, so the columns stay empty unless Spotify starts sending them again:

- **Genres, popularity and follower counts** of artists, and popularity of tracks and albums.
- **Audio features** (tempo, energy, danceability, mood). There is no column for these; the endpoint is closed.

## Privacy

The tables hold the Discord IDs and names of the people who use the bot or sit in its voice channel, what they played and how long they listened. Tell the people in your server if you share reports built from it. Deleting the `data` folder (with the bot stopped) erases everything.
