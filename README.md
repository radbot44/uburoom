# uburoom

Host a watch party from your Plex or Jellyfin library, a folder of videos, or a YouTube link. When you pause, everyone pauses. Friends who join halfway through land at the same moment as everyone else.

uburoom is free and open source. Only the host installs it. If a friend sent you a room link, open it in your browser. You can also watch inside a Discord voice channel when the host has set up the uburoom Activity. Viewers don't need Plex Pass or a media server of their own.

[See a room on uburoom.com](https://uburoom.com/#showcase) · [Host your first room](#install)

## Watching together

- **Pick what plays next.** Browse movies and episodes or add a YouTube link to the shared queue. The host chooses who can add videos, pause, or skip ahead.
- **Set up your own player.** Turn on subtitles, switch audio tracks, or lower the quality on a slow connection. Your choices and volume affect only you.
- **Plan another watch night.** Keep the room and its queue for next time, schedule a watch night, and optionally post it to Discord.

## Install

Use a computer you can leave on while people watch. See the [latest release notes and downloads](https://github.com/radbot44/uburoom/releases/latest) for installation and upgrade details.

### Windows

1. Open [GitHub Releases](https://github.com/radbot44/uburoom/releases) and download the Windows installer ending in `-setup.exe`.
2. Run the installer, then open **uburoom** from the finish screen or Start Menu. The installer includes everything you need and runs without administrator access. The installer is unsigned, so Windows SmartScreen may show a warning. Check that the file came from the official GitHub release before running it.
3. Your browser opens [first-time setup](#first-time-setup). After setup, you can reopen uburoom from its system tray icon.

**Prefer a portable copy?** Download the release file ending in `-win-x64.zip`, unzip it, and run `uburoom-tray.exe`.
On Windows the encryption key lives outside the portable folder, normally at `%LOCALAPPDATA%\uburoom\credentials.key`.
Before switching computers, choose **Server settings → System & backup → Back up this server** and keep the backup ZIP private. [Move and restore guide](docs/upgrading.md#restore-on-another-computer)

### Docker or source

- **Docker Compose** — Download `compose.yml` from [uburoom.com](https://uburoom.com/#install) or the [latest release](https://github.com/radbot44/uburoom/releases/latest), run `docker compose up -d`, and open the setup link printed by `docker compose logs uburoom`. For Linux GPU support or help with first playback, see the [Docker guide](docs/docker.md).
- **From source** — Install Node.js 22.13.0 or later and FFmpeg, then download the source ZIP from the [latest release](https://github.com/radbot44/uburoom/releases/latest). Extract it, run `npm ci` followed by `npm start`, and open the setup link it prints. On Windows you can use `install-uburoom.bat` and `run-uburoom.bat` for those two steps.

## First-time setup

1. **Choose your account.** Sign in with Plex or create a local account. You'll use this account to manage uburoom.
2. **Choose what to share and who can join.** Add your media sources and select the libraries you want people to watch. **Everyone you let in can watch every library you share through uburoom.** Turn on guest access if you want friends to join a room by link without an account.
3. **Choose where people will watch.** Watching with people at home? Choose **My home network**. Inviting friends from outside your home? Install Tailscale on the computer running uburoom and sign in. In setup, choose **The internet → Tailscale** and follow the prompts to enable **Funnel**. Friends open the room link in their browser; they don't need to install Tailscale or create a Tailscale account. [Tailscale setup and other ways to connect](docs/remote-access.md#tailscale-funnel-friends-over-the-internet--simplest).
4. **Invite a friend.** Finish setup, select **Open uburoom**, and open a room. For friends joining as guests, enable **Allow guests** in that room. Choose **Share → Copy invite link**, then send the link to your friends.

## Documentation

- [Self-hosting guide](docs/self-hosting.md) — manage your server, connect Discord, or troubleshoot setup.
- [Accounts and access](docs/accounts-and-access.md) · [Rooms and queues](docs/rooms-and-queues.md)
- [Backups and upgrades](docs/upgrading.md) — keep your original encryption key with your backups when moving or restoring a server.
- [Development and local demo](docs/development.md#local-demo) · [Product spec](SPEC.md) · [Roadmap](ROADMAP.md) · [Testing status](docs/testing.md)
- [Get setup help from an AI assistant](https://uburoom.com/llms.txt) — point it to `https://uburoom.com/llms.txt` for configuration and troubleshooting.

## Default service policies

[Terms of Service](docs/terms-of-service.md) · [Privacy Policy](docs/privacy-policy.md)

These are starting points for self-hosted installations. Operators should review them against their own configuration and provide a private contact method for users.

## License

Original source code is licensed under [GPL-3.0-only](LICENSE). First-party branding artwork is dual-licensed under GPL-3.0-only or CC-BY-4.0. Uburoom Sans uses the [SIL Open Font License 1.1](web/assets/fonts/OFL.txt). See the [third-party notices](web/vendor/THIRD_PARTY_NOTICES.txt) and [trademark terms](docs/third-party.md).
