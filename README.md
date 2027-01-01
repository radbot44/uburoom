# uburoom

Host a watch party from Plex, Jellyfin, a folder of videos, an upload or a YouTube link. When you pause, everyone pauses. Friends who join halfway through land at the same moment as everyone else.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/room-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/room-light.webp">
  <img alt="Three friends watching The General in Friday night, with The High Sign next in the queue and the host’s movies below the player" src="docs/images/room-dark.webp">
</picture>

uburoom is free and open source. Only the host installs it. If a friend sent you a link, [join the room](docs/watching.md) in your browser. You can also watch inside a Discord voice channel when the host has set up the uburoom Activity. Viewers don't need Plex Pass or a media server of their own.

[See a room on uburoom.com](https://uburoom.com/#showcase) · [Host your first room](#install)

## Watching together

- **Pick what plays next.** Browse movies and episodes or add a YouTube link to the shared queue. The host chooses who can add videos, pause, or skip ahead.
- **Set up your own player.** Turn on subtitles, switch audio tracks, or lower the quality on a slow connection. Your choices and volume affect only you.
- **Plan another watch night.** Schedule a lineup and optionally post it to Discord. Save a separate room and its queue with **Keep this room**, called **Keep room when empty** in v0.12.0.

## Install

Use a computer you can leave on while people watch. These docs follow `main`. For a packaged build, see the [release notes and downloads](https://github.com/radbot44/uburoom/releases) for your version.

### Windows

1. Download the Windows installer ending in `-setup.exe` from the [latest release](https://github.com/radbot44/uburoom/releases/latest).
2. Run the installer and open **uburoom** from the finish screen or Start menu. No administrator access is needed. The unsigned installer can trigger a Windows SmartScreen warning. Check that the file came from the official release before running it.
3. Your browser opens [first-time setup](#first-time-setup). After setup, you can reopen uburoom from its system tray icon.

**Prefer a portable copy?** Download the release file ending in `-win-x64.zip`, unzip it, and run `uburoom-tray.exe`.
On Windows the encryption key lives outside the portable folder, normally at `%LOCALAPPDATA%\uburoom\credentials.key`.
Before switching computers, choose **Server settings → System & backup → Back up this server**. Keep the ZIP private and [back up media separately](docs/upgrading.md#retaining-state).

### Docker or source

- **Docker Compose** — Download `compose.yml` from the [release](https://github.com/radbot44/uburoom/releases/latest). For a NAS, a folder of videos or a GPU, check the [Docker guide](docs/docker.md) first. Run `docker compose up -d` and find the setup link in `docker compose logs uburoom`.
- **From source** — Install Node.js 22.13.0 or later and FFmpeg with FFprobe, then download the source ZIP from the [latest release](https://github.com/radbot44/uburoom/releases/latest). Extract it, run `npm ci` followed by `npm start`, and open the setup link it prints. On Windows you can use `install-uburoom.bat` and `run-uburoom.bat` for those two steps.

## First-time setup

[Follow the illustrated setup guide](docs/first-run-setup.md#wizard-steps) or use these steps to get started.

| Choose your media | Choose who can join | Choose how they connect |
| --- | --- | --- |
| [![Media source choices](docs/images/choose-media.webp)](docs/first-run-setup.md#3-media-sources) | [![Local accounts and invited guests enabled](docs/images/choose-guests.webp)](docs/first-run-setup.md#4-who-can-get-in) | [![Internet access with Tailscale](docs/images/choose-network.webp)](docs/first-run-setup.md#5-where-will-people-watch) |

1. **Choose your account.** Create a local account or sign in with Plex. Plex sign-in requires letting members of at least one of your Plex servers join. A local account can still share Plex media.
2. **Choose what to share and who can join.** Select your sources, libraries and entry rules. **Everyone you let in can watch every library you share through uburoom.** Enable guest access for friends joining by invitation.
3. **Choose where people will watch.** At home, choose **My home network**. For internet access, install Tailscale on the host, sign in and choose **The internet → Tailscale**. Enable **Funnel** so friends can join from a browser. See [Docker and other network setups](docs/remote-access.md).
4. **Invite a friend.** Select **Open uburoom**. In **Main room**, select **Invite**. If you land in the lobby, join an open room or start one. For friends without accounts, [allow guests](docs/self-hosting.md#room-invites-and-guests) and share the room invite.

## Documentation

- **Watching with friends** · [Join a room](docs/watching.md) · [Host a room or watch night](docs/rooms-and-queues.md)
- **Running a server** · [Self-hosting](docs/self-hosting.md) · [Remote access](docs/remote-access.md) · [Backups and upgrades](docs/upgrading.md)
- **Contributing** · [Development and local demo](docs/development.md) · [Testing status](docs/testing.md)

[All guides](docs/README.md) · [Product spec](SPEC.md) · [Roadmap](ROADMAP.md) · [Setup help for AI assistants](https://uburoom.com/llms.txt)

Using the portable ZIP offline? Open [the guides](docs/README.md) beside this README. After an upgrade, read the slot name in `current.txt` and open `versions/<slot>/app/README.md` for the guides that match your running version.

## Default service policies

[Terms of Service](docs/terms-of-service.md) · [Privacy Policy](docs/privacy-policy.md)

These are starting points for self-hosted installations. Operators should review them against their own configuration and provide a private contact method for users.

## License

Original source code is licensed under [GPL-3.0-only](LICENSE). First-party branding artwork is dual-licensed under GPL-3.0-only or CC-BY-4.0. Uburoom Sans uses the [SIL Open Font License 1.1](web/assets/fonts/OFL.txt). See the [third-party notices](web/vendor/THIRD_PARTY_NOTICES.txt) and [trademark terms](docs/third-party.md).
