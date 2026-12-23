# Musician 2.0 🎧

A multi-source Discord music bot. Search by **song name** or provide a supported **music/video link**, then play it in your server's voice channel.

> Musician 2.0 is a community project. Supported sources depend on yt-dlp extractors and the availability/terms of each platform; no service can guarantee that every URL will work.

## Features

- Search and play by song title or artist.
- Play supported links using yt-dlp.
- Sources/resolvers included in the code: YouTube, SoundCloud, Spotify (metadata/API or embed fallback), Deezer, Apple Music metadata, and direct audio URLs. Some services are resolved to a playable audio match rather than streamed directly.
- Queue controls: play, pause/resume, skip, previous, stop, queue, remove, move, shuffle, loop, autoplay, seek, forward/backward.
- Volume and audio filters (including bass, 8D, nightcore, slow motion, lo-fi, karaoke and more).
- Lyrics lookup.
- Bulk playlist import from text/CSV attachments.
- User-saved playlists.
- DJ role controls and a persistent music request panel.
- Optional 24/7 voice-channel mode.
- Diagnostic command for yt-dlp and voice dependencies.

## Requirements

- Node.js **22.12.0 or newer**.
- A Discord application/bot token.
- FFmpeg (the project includes `ffmpeg-static` as a dependency).
- The startup script automatically downloads the matching yt-dlp release for Linux x86-64, Linux ARM64, Linux musl, or Windows. The host must allow outbound HTTPS access to GitHub Releases. If downloads are blocked, install yt-dlp manually and set `YTDLP_PATH`.

## Setup

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Enable the bot's required permissions and invite it with `bot` and `applications.commands` scopes. Grant Connect, Speak, View Channels, Send Messages, Embed Links, Read Message History, and Use Application Commands as needed.
3. Copy `.env.example` to `.env`.
4. Fill in `DISCORD_TOKEN` and `CLIENT_ID`. Set `GUILD_ID` if you want commands registered to one test server first.
5. Install dependencies and start the bot. The start command downloads the matching yt-dlp binary automatically if it is missing:

   ```bash
   npm install
   npm start
   ```

6. Join a voice channel and use `/play query: your song name` or `/play query: https://...`.

Never commit `.env` or share your bot token. If a token is exposed, reset it immediately in the Developer Portal.

## Hosting (Wispbyte / Linux)

- Upload or clone the repository.
- Use Node.js 22.12+.
- Run `npm install`, then `npm start`.
- On first startup, `scripts/download-ytdlp.js` downloads the appropriate yt-dlp binary from the official yt-dlp GitHub Releases and makes it executable. No large binary needs to be uploaded to this repository.
- Add environment variables in the host's environment/settings panel. Hosting providers may impose sleep, CPU, memory, or process limits; 24/7 voice mode does not prevent the hosting service itself from stopping the process.

## Commands

The bot registers slash commands on startup by default. Use `/help` in Discord for the live interactive command guide.

Common commands include:

| Command | Purpose |
|---|---|
| `/play` | Search a song or play a supported URL |
| `/pause` / `/resume` | Pause or resume playback |
| `/skip` / `/previous` | Change track |
| `/queue` | View the queue |
| `/loop` / `/autoplay` | Playback modes |
| `/volume` / `/filter` | Adjust sound |
| `/lyrics` | Find lyrics |
| `/247` | Toggle persistent voice connection |
| `/musicpanel setup` | Create a music panel |
| `/dj` | Configure DJ roles |
| `/playlist` | Manage saved playlists |
| `/bulkplay` | Import multiple tracks |
| `/diag` | Run playback diagnostics |

Exact options and subcommands are shown by Discord's slash-command UI and `/help`.

## Configuration

See `.env.example` for all supported environment variables. Spotify API credentials are optional; the code includes an embed fallback. YouTube/SoundCloud extraction can be affected by platform changes, regional restrictions, cookies, and hosting IP reputation.

## Support

Need help or found a bug? Join **Infinite Realm**:
https://discord.gg/g56QSvbGBq

Please include the output of `/diag` (remove any private tokens/cookies) and relevant console errors when reporting an issue.

## Responsible use

Only play audio you have permission to access and share. Follow the terms and copyright rules of the source platforms and the laws applicable to your region. Musician 2.0 does not bypass paywalls or access controls.

## Data

Guild settings and saved playlists are written under `data/` at runtime. Back up this directory if you want to preserve them between host migrations. Do not commit user data or secrets.
