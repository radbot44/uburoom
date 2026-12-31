# Self-hosting

Run uburoom on a computer you can leave on during a watch party. Your friends open a room link in their browser, or join inside Discord if you enable the Activity.

## Requirements

Choose at least one thing to watch: a Plex or Jellyfin library, videos in a folder the host computer can read, or YouTube links. You can combine sources. For Docker, mount any local video folders into the container. Discord is optional.

## Install

On Windows, start with the installer. It includes Node.js and the media tools and opens setup in your browser. The [installation instructions](../README.md#install) also cover the portable ZIP, Docker, and running from source.

### Windows x64 portable standalone bundle

Unzip the portable package and run `uburoom-tray.exe`, or use `start-uburoom.bat` for a console window. To launch it at sign-in, put a shortcut to the launcher in `shell:startup`. Run `doctor.bat` to check settings, certificates, media tools, and sources.

The portable folder holds your settings and database in `config/`. Windows stores the encryption key outside that folder, normally at `%LOCALAPPDATA%\uburoom\credentials.key`. Before switching PCs, choose **Server settings → System & backup → Back up this server**. [Back up and restore](upgrading.md#restore-on-another-computer)

For a second, independent installation under the same Windows user, give that installation its own `storage.credential_key_file` outside the application folder before starting it.

### From a source checkout

Install Node.js 22.13.0 or later and FFmpeg (including FFprobe). In the repository folder, run `npm ci`, then `npm start`. Open the setup link printed in the console.

### First-run setup

1. Open the setup link printed when uburoom starts. Under Compose, look in `docker compose logs uburoom`. If the logs give you a code separately, enter it at the setup address. An HTTPS Docker setup uses a self-signed certificate, so your browser may warn you. Only proceed if the address matches the local setup address you expect for your Docker host.
2. Sign in with Plex or create a local account. This is the account you'll use to manage the server. Add your sources and select the libraries to share.
3. Choose [who can join](#sign-in-and-access) and where they'll watch. Use your home network for nearby devices. For friends elsewhere, choose a route in [Remote access](remote-access.md).
4. Review **Who can watch what** before you finish setup. Anyone admitted to the server can watch all shared libraries across sources. Room guests can watch shared titles inside their invited room.
5. Select **Open uburoom** and you land in **Main room**. Use **Share room** when you want to invite someone. For friends joining without accounts, enable guest access on the server, leave guest sign-in optional, and check **Allow guests** in **Room settings → Viewers**.

To change libraries later, open **Server settings → Sources**. To change who gets in, open **Server settings → Access**. Both show the proposed entry rules and libraries. Saved changes take effect after restart.

Setup opens when the selected config file is missing. An invalid existing file produces a startup error. If you're moving an existing server, use [restore from backup](upgrading.md#restore-on-another-computer) at first run. The [setup reference](first-run-setup.md) covers code expiry, listener options, and file creation.

### Configuring by hand

`config.yaml` can also be written by hand: copy `config.example.yaml`, edit it and run `npm run doctor` before starting. Set these values in your private `config.yaml`:

| Setting | Value |
| --- | --- |
| `sources` | One entry per media source: Plex, Jellyfin, folders on this machine, or YouTube; see [media sources](#media-sources). |
| `server.public_url` | Public HTTPS origin, with port if needed; no path. |
| `server.listen` | `https` (default): uburoom serves HTTPS itself. `http-proxy`: plain HTTP for the proxies in `server.trusted_proxies` only; see [remote access](remote-access.md). |
| `server.tls_cert` / `server.tls_key` | Certificate and key paths for uburoom's HTTPS listener (`listen: https`). |
| `access` | The [entry rules](#sign-in-and-access): who gets in. Discord server members by default; configure Discord below. |

**Everyone uburoom admits can watch every library of every media source through that source's own account.** Choose who gets in with the [sign-in and access](#sign-in-and-access) settings, and give each source's account (a Plex token, a Jellyfin user) only the libraries people may watch here.

Open `https://your-origin/watch`. The health endpoint is `/health`. For a config file outside the checkout, run `node server/index.js --config /path/to/config.yaml`.

[`config.example.yaml`](../config.example.yaml) is the complete settings/default reference. Restart after config changes. Invalid, unknown or duplicate YAML keys fail startup. `config.yaml` is the only configuration authority; there are no `.env` or application environment overrides. Relative file paths resolve beside the selected YAML file.

Set `rooms.pause_on_buffering: true` to pause playback for everyone when an active viewer stalls. The default is `false`. Room settings → Playback & queue shows the effective policy. People with room settings permission can set a room override.

## Network and deployment

The server defaults to `127.0.0.1:5756`. Configure `server.host`/`server.port` for your deployment and set `server.public_url` to the exact external HTTPS origin.

Reverse proxies must forward WebSocket upgrades on `/watch-socket`. The upstream connection to uburoom is HTTPS by default. With `server.listen: 'http-proxy'` it is plain HTTP instead and no certificate is needed: only peers in `server.trusted_proxies` (required) may connect, other connections are dropped before a request is read, every request must carry `X-Forwarded-Proto: https` (else 421), and `GET /health` from the same machine is always answered. `server.public_url` stays HTTPS and cookies stay `Secure`; there is no plain-HTTP mode for browsers on the LAN. [Remote access](remote-access.md) has Cloudflare Tunnel, Tailscale and Caddy setups.

By default (`server.trusted_proxies: []`), uburoom ignores all forwarding headers and uses the direct socket address for rate limiting and LAN vs. WAN delivery detection. When running behind a reverse proxy, list the proxy's quoted IPv4/IPv6 addresses or CIDRs in `server.trusted_proxies` (for example `['127.0.0.1', '::1']` on the same host, or a container bridge CIDR dedicated to the proxy and uburoom) and set `server.trusted_proxy_header` to `'x-forwarded-for'` (default, walked right-to-left skipping trusted proxies), `'cf-connecting-ip'`, or `'x-real-ip'`. Both settings are YAML-only and require a restart to take effect; only list proxy addresses you control.

For Linux/macOS, run Node directly. For containerized deployments, see [Docker guide](docker.md) for running with Docker and Docker Compose: bind `server.host: '0.0.0.0'`, use absolute paths, and persist the data directory and encryption key outside replaceable container storage. Mount private YAML with restricted access. Container loopback is not host loopback.

Each uburoom server installs as its own app, named after `server.name` (Server settings → Rooms), or after the host of `server.public_url` when that is blank. A restart applies a new name; an app already installed may keep its old name until the browser refreshes it. Installing uburoom as an app and opening it offline need a certificate the browser trusts on `server.public_url`. With a self-signed certificate on the LAN, the site still works in the browser, but it can't be installed and has no offline catalog.

Do not start a second instance using your live credentials or database. Check sign-in and actual playback from an external device, not just `/health`.

## Sign-in and access

Sign-in proves who someone is; **entry rules** decide whether they get in, and **any one** matching rule is enough. Being admitted is the only media gate: admitted people, guests included, browse and play every library of every source with the source's own credential. Server administration is a separate check. Turn on at least one rule:

| Setting | Behavior |
| --- | --- |
| `access.discord_server` | `true` (default): Discord members of eligible servers the bot has joined. |
| `access.source_members` | Source ids whose members may come in, e.g. `['living-room']`. For a Plex source, a Plex account that can reach that server. For Jellyfin, an enabled user on that Jellyfin server. Members of one source never get in through a rule naming another, and the rule never hides any source's media from people admitted another way. |
| `access.password` | `true`: anyone who enters `secrets.server_password` comes in as a guest under a name they type (or a random one they keep). The browser keeps that sign-in; another browser is another guest. Changing the password signs out everyone who got in with the old one. Wrong guesses are limited per address. |
| `access.accounts` | `true`: operator-created local accounts, while enabled and with a password; their sign-in form is shown on the entry page. |
| `secrets.server_password` | The password for `access.password` (8–1024 characters); required with it and refused without it. Hand-edited passwords shorter than 8 characters block startup. |
| `server.max_connections: 256` | Open room connections (one per browser tab or app window) accepted at once; 1–4096. Further connections are refused until one closes. |
| `server.public_web_app: false` | Restrict playback to verified Discord Activity. Browser handoff remains available for account linking/management. |
| `operator.identities` | Exact verified identities, quoted `'discord:<id>'`, `'plex:<id>'`, `'local:<subject>'` or `'jellyfin:<server id>:<user id>'`, authorized to open **Server settings** in the browser. Saved edits write to `config.yaml` and require a restart. |

The entry page shows the sign-in methods enabled by your rules: Discord sign-in with `discord_server`, Plex or Jellyfin sign-in when a member rule names a source of that type, local sign-in with `accounts`, and the password step with `password`. Plex can still be linked from Account for personal watch-state sync whenever a Plex source is configured. Outside visitors who match no rule can come in through a `/join/<code>` room invite with `guests.enabled: true`. Changing the rules signs everyone out. `/auth/owner` supports the configured Discord owner's OAuth recovery; the owner is always admitted.

### Room invites and guests

Every room has an invite code, like `ubumfa-ogdave`. Anyone in the room can share it with the room's Share button (the device share sheet, the clipboard, or Discord's share link in an Activity), as a `/join/<code>` link or a code typed on the sign-in screen. People who can already enter the server use it to reach the room, including private rooms, which then remember them until a host revokes them. Hosts can make a new code at any time; that removes nobody.

Guests let a room's invite admit people who couldn't otherwise get in. Turn the feature on with `guests.enabled: true`; each room then has an **Allow guests** switch in Room settings → Viewers.

| Setting | Behavior |
| --- | --- |
| `guests.default_allow` | `true` (default) turns on Allow guests in newly created rooms when guests are enabled. |
| `guests.issuers` | Lowest server tier that may turn on guests in a room they host: `operator`, `admins` or `members` (default `admins`). Admin mode always counts. |
| `guests.require_sign_in` | `true` makes every guest sign in with Discord or Plex. |
| `guests.max_per_room` | Most guests in one room at once (1–50, default 10). |
| `guests.session_hours` | How long a guest stays signed in before re-entering the code (1–720, default 24). |

Guests are always participants: never hosts (All hosts mode skips them), never Admin mode, and they only see their room. Guests who don't sign in pick a name (prefilled with a random ubunym). It isn't verified, so the roster shows it in italics, and a guest can't take the name of someone signed in who is in the room. Like anyone admitted, they watch every library, and they are never reported to Plex.

Turning Allow guests off keeps current guests. **Remove all guests** removes them all at once and makes a new code. Kicking a guest, or someone who joined a private room by invite, removes them and keeps them out until the code changes.

See [accounts and access](accounts-and-access.md) for the authorization model.

## Media sources

`sources:` lists every media source, all equal: Plex and Jellyfin servers, local folders, and YouTube, in the order their libraries are shown. Each entry has:

| Setting | Behavior |
| --- | --- |
| `id` | Quoted permanent name for the source in config and logs (letters, digits, dots, hyphens, underscores). Never reuse it for a different server. |
| `type` | `plex`, `jellyfin`, `folders`, or `youtube`. |
| `name` | Optional label on its libraries' cards; blank uses the name the server reports (folders: "Local folders"). |
| `libraries` | Plex and Jellyfin only, optional: the server's own library ids to offer (Plex section keys, Jellyfin library ids), such as `libraries: ['1', '4']`. Absent offers every movie and show library, including ones added to the server later. Present offers only those listed, so a library added to the server later stays off until you switch it on. Media in a library that is off is unavailable everywhere (library lists, search, shelves, artwork, subtitles and playback); it never affects who gets in. |

Each source also has settings specific to its type. Queue entries, resume positions and bookmarks are recorded under the **server identity** a source reports (Plex machine id, Jellyfin server id, `folders:<id>` for a folders source), so renaming or reordering entries orphans nothing. Each Plex and Jellyfin source remembers its server's identity the first time it answers; a different server at the same address is refused. Two entries with the same address, or reporting the same server, are refused: their media stays unavailable until one is removed. A source that is offline or removed leaves its queue entries and resume positions in place, shown as unavailable; adding the same server back, under any `id`, restores them. Adding or removing a source takes effect after a restart. A source never lets anyone in by itself.

### Managing sources in Server settings

Open **Server settings → Sources** to add, rename, or remove a source. For Plex and Jellyfin, choose which libraries to share. For local folders, you can also rename a library, change its type (Movies or Shows), and change the folders it reads. Keeping the library and editing its paths preserves its queue entries and resume positions.

Removing a source also removes its membership entry rule. Saved queue entries and progress stay in the database and become available again when the same source returns. The screen shows which changes need a restart.

Choose the source to add:

- **Add Plex:** sign in with Plex in a pop-up window (the account doesn't have to own the server). uburoom lists the account's servers and tests each one's connections from the uburoom machine, local addresses first and never Plex relays; a server it can't reach is shown but can't be chosen. An address can be typed instead. Then choose the libraries.
- **Add Jellyfin:** pick a server found on the network or type its address, sign in once as a Jellyfin administrator (password or Quick Connect), and choose the user whose libraries are offered, then the libraries. uburoom creates its own API key named "uburoom" (visible and revocable in Jellyfin's dashboard) and signs the administrator out; it keeps no password.
- **Add a folder:** browse the folders on the uburoom machine (in Docker, the container's mounted paths), then give a name and choose Movies or Shows.
- **Add YouTube** to play pasted video links or playlists. In automatic delivery mode, uburoom tries its yt-dlp cache first and falls back to the embedded player. See the [YouTube settings](../config.example.yaml) for delivery modes, cache size, and the optional API key.

New sources get an `id` made from their name. Changes are written to `config.yaml` with the same validation, revision check and private backup as other saved settings, and apply after restarting uburoom. Tokens and keys stay on the server: the browser never receives them.

### Plex source

| Setting | Behavior |
| --- | --- |
| `url` | Plex address reachable from the uburoom host (not necessarily its public URL); no path. |
| `token` | The Plex token uburoom reads this server with. |
| `machine_identifier` | Optional; blank detects the server once and remembers it. |
| `delivery`, `client_url`, `lan_client_url`, `direct_token` | See [delivery](#delivery). |
| `reporting_enabled`, `reporting_watch_state` | See [reporting](#reporting). |

To let Plex server members in, select that source under **Server settings → Access**. A person who qualifies through any enabled entry rule can watch all the libraries shared through uburoom.

### Jellyfin source

A `type: 'jellyfin'` entry adds a Jellyfin server. Each movie or show library that user may see appears as a card on Libraries home, with seasons, posters, genre and year filters and sorting.

| Setting | Behavior |
| --- | --- |
| `url` | The server's address, including any base path. |
| `api_key` | A key from the Jellyfin dashboard (API Keys). It is sent only as a request header to that server. |
| `user` | A Jellyfin username. Libraries and parental limits follow this user, so give it only what people may watch here. |
| `reporting_watch_state` | Default `true`: viewers signed in to this Jellyfin server may opt in to resume and watched sync on their own Jellyfin user. `false` turns it off for everyone. |

Select this source under **Server settings → Access** to offer Jellyfin sign-in to its members. Everyone watches through the configured source user. A viewer can also link their personal Jellyfin account and opt in to syncing progress. [Jellyfin accounts and watch sync](accounts-and-access.md#jellyfin-identities-membership-and-watch-sync)

Original files play as they are, and files a browser cannot play need FFmpeg and a local output in `transcoding.outputs`: uburoom converts them itself and Jellyfin's transcoder is not used. When only the sound is the problem, or a viewer picks another audio track, the picture is copied untouched (HDR included) and only the chosen track is converted. Embedded subtitles are read from the file; external text subtitles (SRT, WebVTT, ASS) are offered as tracks and other external formats are left out. The source's key never reports anything back to Jellyfin: no play state, progress or watched marks. Collections, multiple versions of one item and intro and credit markers are not supported. With a `libraries:` list, items outside a listed library (including collections outside them) are unavailable. `npm run doctor` checks the address, key and user.

### Folders source

Folder libraries are read-only, including files uploaded through older versions. A replacement file can reuse the original path and size, so uburoom ignores legacy upload titles and ownership records. Manage these files on disk. Use an Uploads source for new saved uploads.

A `type: 'folders'` entry lists, under `libraries:`, libraries of videos in folders on the server's own disk. Its media is recorded under `folders:<id>`, so changing a folders source's `id` forgets its queue history. Each library appears as a card on Libraries home and opens one title-sorted list of every video beneath it, subfolders included.

| Setting | Behavior |
| --- | --- |
| `id` | Short permanent name (lowercase letters, digits and hyphens, starting with a letter), unique across all folders sources. Queue entries and resume positions are recorded under it: the folder may move, but a changed `id` forgets them. |
| `name` | The card's title. |
| `paths` | One or more folders (up to 16), shown together as one library. Relative paths resolve beside `config.yaml`. Symbolic links are not followed. A file is known by its place inside its folder, so a folder can move to another drive and keep its queues and resume positions; when two folders hold a file at the same place, the first listed is used. |
| `parse_names` | `true` (default) reads each name as a film's title, year and edition, the way Plex reads file names: everything after the year (resolution, source, codec, release group) is dropped, so `65.2023.2160p.UHD.BluRay.x265-GROUP.mkv` is *65* (2023) and `Blade Runner 2049 (2017).mkv` is *Blade Runner 2049* (2017). Plex's `{edition-…}` marker sets the edition. A file without a year that is the only video in its folder takes the folder's name, as in `Heat (1995)/movie.mkv`. Nothing is looked up online. `false` shows each file name as it is. |
| `type` | `movies` (default) or `shows`. A shows library groups episodes into shows and seasons the way Plex does: the show is the first folder inside the library (`Show (2005)/…`, its year taken from the name) or else the name before the episode number; `S01E02`, `s1e2`, `S01E02E03` or `1x02` give season and episode, and in a `Season 2` folder a name starting with a number (`03 - Title.mkv`) is that episode; `Specials` is season 0, and a file with no number is a special. The text after the number, up to the first release tag, is the episode's title. Pictures in a show's own folder (`poster.jpg`, `fanart.jpg`, `logo.png`) are the show's; otherwise its first episode's frame is used. Episodes step to their neighbours, whole shows and seasons queue in order (Specials only when asked), and a new episode shows in Recently added as its show. |

Local media has no accounts of its own: everyone uburoom admits, including guests in their room, may browse and watch it, and it never becomes another way in. Viewers name a file only by an opaque token, never a path.

FFprobe is required to read a file's duration and tracks. Files a browser cannot play as they are need FFmpeg and a local output in `transcoding.outputs`; there is no Plex transcode for local files. When only the sound is the problem, or a viewer picks another audio track, the picture is copied untouched (HDR included) and only the chosen track is converted, which costs little; Dolby Vision Profile 5 and video the browser cannot decode are still converted. Subtitle files beside a video that share its name (`Film.srt`, `Film.en.srt`, `Film.en.forced.ass`, `.vtt`, `.sup`, `.sub` with `.idx`) are offered as tracks. Folders are re-read at most once a minute. Pictures need FFmpeg; uploaded videos get theirs the same way, made when the upload finishes and removed with it. A picture file beside a video is used first: `Film-poster.jpg` (or `Film.jpg`), `Film-fanart.jpg`, `Film-landscape.jpg` and `Film-logo.png` beside `Film.mkv`, and in a film's own folder also `poster`, `folder`, `cover`, `fanart`, `backdrop`, `logo` and similar (`.jpg`, `.png` or `.webp`). Otherwise uburoom looks at 5%, 10%, 15% and 20% of the running time (never later, so nothing is spoiled) and uses the best-lit, most detailed of those frames, tone-mapping HDR (Dolby Vision Profile 5 gets none). Pictures are made ahead of time in the background, newest files first and one at a time, pausing while uburoom converts video for playback (and on demand, two at a time, for anything not yet made), and kept in `local-art` in the data folder (up to 256 MB, least recently shown removed first); nothing is ever written beside the media. Local libraries sort by title, release year, date added (the file's creation time), runtime and at random, filter by release year when `parse_names` is on, and their newest files join Media Home's Recently added. There are no collections and no genres; a shows library filters by its shows' years. `npm run doctor` checks each folder and the tools.

## Plex delivery, reporting and transcoding

### Delivery

Delivery is set per Plex source. `delivery: proxy` (default) sends Plex media through uburoom. `delivery: auto` attempts direct Original/HLS delivery in supported browsers, with authorized proxy recovery when direct delivery fails.

For `auto`, configure `client_url` as a trusted, viewer-reachable HTTPS origin belonging to your selected Plex server (no path/query). LAN clients use authenticated origin discovery or `lan_client_url`. Browser reachability, CORS, range handling and decoding support still apply. Discord Activity, native-HLS-only clients, captions and local conversions retain their respective proxy/conversion paths; there is no direct-only mode.

`auto` also needs `direct_token`: a dedicated Plex account with access to your libraries that does **not** own the server. Browsers receive temporary tokens derived from it, never from the source's `token`, so with `auto` everyone watches that source through that account and sees what it can see. Startup rejects `auto` without it, a `direct_token` equal to `token`, or one set with `proxy`; plex.tv must also confirm the account is not the owner before any token is issued, otherwise playback stays on the proxy. To get its token, sign in at app.plex.tv as that account in a private window and run `localStorage.myPlexAccessToken` in the browser console (F12). It works only while that browser sign-in exists; once it stops working, that source's media is unavailable until you replace it or switch back to `proxy`. Temporary Plex tokens are not restricted to the current movie or room; they can remain valid for up to 48 hours or until PMS restart, and revoking uburoom access may not revoke them immediately. Keep all tokens out of logs and persistent client storage.

Technical details, failure budgets and provider boundaries: [Plex delivery](playback-reliability.md#direct-plex-delivery-hls-and-direct-file) and [Plex developer reference](https://developer.plex.tv/pms/).

### Reporting

Per Plex source, `reporting_enabled: true` (default) reports active playback sessions to Plex for viewers with verified personal Plex credentials using a decoupled viewer session ID so individual viewer departures never stop shared HLS transcodes. Connected Plex accounts default to activity-only reporting (omitting timeline duration so playback appears in Now Playing without mutating personal resume offsets or watch history). `reporting_watch_state: true` (default) allows viewers with connected Plex accounts to explicitly opt in to personal watch-state synchronization in player settings. Viewers without their own Plex sign-in, guests included, remain local-only and never report to Plex.

### Transcoding

The `transcoding` section controls Plex conversion and uburoom's local encoder independently:

| Setting | Behavior |
| --- | --- |
| `policy` | Applies to every media source. `follow_provider` (default) respects the media server's own restrictions; today only Plex has one. `disabled` turns conversion off. `override` permits local conversion despite the Plex preference, but cannot bypass PMS-enforced restrictions. |
| `outputs` | Ordered conversion outputs, default `[av1, provider]`; use `av1`, `vp9`, `vp8` and `provider`. `provider` is the media server's own transcoder, which only Plex has; it is skipped for Jellyfin and local folders. Leaving one out disables it, and `[]` disables conversion. Original still comes first. Each viewer takes the first output their browser reports it can decode and moves down the list if playback fails. A local codec waits behind Plex without a working hardware encoder, unless `encoder` is `software`. Choosing one audio track from several, or H.264 or HEVC video with audio the browser cannot play, keeps the video unchanged and converts only the sound: through Plex when listed, and by uburoom itself for Jellyfin and local folders (needs FFmpeg; no conversion job is used, and `policy: disabled` turns it off). Local outputs use Opus audio and can burn subtitles; burned streams are shared only by viewers using the same subtitle. |
| `encoder` / `cpu_fallback` | Automatic hardware-first probing (supported QSV/NVENC paths), explicit backend selection and optional CPU fallback for hardware setup failures. |
| `hardware_decode` | Default on. Decodes and scales every source on the GPU that matches the encoder: CUDA for NVENC; D3D11VA (Windows) or VAAPI (Linux) mapped to QSV; for software encoders D3D11VA, VAAPI or VideoToolbox. HDR tonemaps through libplacebo on Vulkan when FFmpeg has it; with NVENC, HDR HEVC, H.264 and AV1 sources first decode on Vulkan so the picture never leaves the GPU, then fall back to CUDA decode if that fails. A stream that fails steps down to CPU tonemapping, then CPU decode. FFmpeg wrapper decoders such as `hevc_qsv` are not used because they start chunks up to three frames early. |
| `max_jobs` | Shared Plex/local job limit: default 5, allowed 1–32. Compatible consumers may share one output. Local conversion can decode and tone map once for viewers near the same point using different qualities. It converts up to a minute ahead of them. A job that waits 10 seconds with nothing wanted stops, and a job gives up its place at the next chunk when other work is waiting. With QSV or NVENC encoding AV1, viewers burning the same embedded text track can share a conversion across qualities and audio choices in 30-second windows. Other burns share only identical outputs. |
| `qualities` / `allow_original` | Ordered height/Mbps pairs and separate Original option. Conversion does not upscale or exceed the source's bitrate. With Original off, every video still plays: viewers who prefer Original get the best offer, a saved preference below every offer gets the closest one, and a video below every offer converts through the cheapest offer that keeps its picture. Turning Original off therefore needs conversion allowed; the server refuses the combination of neither, and `npm run doctor` fails when the only output is `provider` and no source has a transcoder. A server that offers Original and cannot convert a video lists only Original for it. |
| `fallback.enabled` / `fallback.height` / `fallback.bitrate` | Optional room fallback, off by default, with a 720p maximum height and 2 Mbps target. Requires a local output. Uses uburoom's encoder and the same job/group/byte limits; speculative fallback work yields to viewers. No extra Plex transcode session is created. |

FFmpeg and FFprobe are found on the service user's PATH or at `tools.ffmpeg`/`tools.ffprobe`. Missing tools disable the features that depend on them. Software conversion needs the corresponding AV1/VP9/VP8 encoders and Opus; capability detection is not proof of successful playback.

At capacity, a conversion may wait briefly or reuse an existing compatible output. uburoom will not evict viewers or exceed its job limit; conversions started by other Plex applications are outside that counter. See [playback decisions](playback-reliability.md#playback-decisions).

## Downloads

Turn on downloads in **Server settings → Downloads** to let members save videos for offline viewing. Downloads are off by default, and room-invite guests cannot download. Choose whether to offer original files, converted Matroska copies, or both. Converted copies follow `transcoding:` and count against `transcoding.max_jobs`, waiting behind live room playback; each active download counts against `server.max_connections`. Choose libraries per source id, the copies each person may hold, a server-wide upload cap, how long copies are kept and their disk budget. Prepared copies live in `<data_directory>/downloads` unless `downloads.directory` says otherwise. Details: [downloads](downloads.md).

## Discord (optional)

Create an application in the [Discord Developer Portal](https://discord.com/developers/applications) and fill in `discord.bot_token`, `client_id`, `client_secret` and `owner_id`. Invite the bot to servers whose members should be able to sign in. Exclude a server through Server settings → Access or add its quoted ID to `discord.excluded_guild_ids`, then restart. Setup and Server settings warn if a server reports more than 500 members.

- Invite the bot with the `bot` scope. Administrator, Message Content and voice-connection permissions are not required.
- Set OAuth callback to `https://your-origin/auth/callback`.
- For Activity, enable Activities, map the root to the uburoom HTTPS origin and verify it in a real Discord client.
- Bot commands are no longer supported; rooms are controlled in the browser or Activity.

For Discord application verification or distribution, review the default [Terms of Service](terms-of-service.md) and [Privacy Policy](privacy-policy.md) against your installation. uburoom serves them without sign-in at `/terms` and `/privacy` on your `server.public_url`. Set `server.policy_contact` to contact information or instructions you want published on both pages so users can reach you privately. Restart uburoom after changing the setting. If the defaults apply to your installation, enter the two public HTTPS URLs in your application's Developer Portal. If you need to describe additional logging, hosting providers or integrations, publish adapted HTTPS copies and use those URLs. Provide a process to fulfill privacy and deletion requests, including requests concerning stored Discord data. Disabling or unlinking an account is not necessarily deletion. The default documents do not replace your responsibilities as the application and server operator.

Optional host-directory discovery can use Discord Server Members/Presence intents. `directory.expose_discord_members` defaults to `true`. Directory results are not invitations or access grants. See [member directory](accounts-and-access.md#provider-directory-and-member-search).

### Publish rooms to Discord

Configure per-server destinations under `discord.guild_defaults` (`external_events`, `text_channels`, `voice_channels`, `default_text_channel`, `default_voice_channel`) in `config.yaml` or **Server settings → Access**. Leave them unconfigured to disable new publishing and Discord watch nights. Give the bot **View Channel**, **Send Messages**, **Embed Links** and **Read Message History** in any publishing text channel, **Create Events** in any server hosting scheduled events, plus **View Channel**, **Connect** and **Create Invite** in allowed voice channels, then restart uburoom.

In the Room section or Room settings → Viewers, **Share** shows the full invite URL with Copy invite link and Share invite… for everyone. Room leaders, hosts (including All hosts, excluding room guests) and active admins can choose from the actor's authorized text channels (`discord.targets`), explicitly **Publish** a preview, view the post, **Move post** to another authorized channel (replacing the previous message best-effort), or remove it. Publishing is independent of the editable Room settings permission. It sends no participant names or automatic mentions. Publishing uses current room details and checks current host/access permissions and guild membership; settings changes, playback changes and people joining do not require reopening Share. Removal checks current host authority and the room's current post independently of the preview.

One post shows the night or room name, the selected movie/episode with its year, when it started (or Paused/Waiting), the unique viewer count, a picture and Watch in browser. Between titles it shows what is up next. The picture is the night's own cover, else the title's backdrop, else its poster. The same post updates on meaningful changes, including invite rerolls, with changes grouped at five-second intervals. Public and private rooms can be published; the server and room entry rules still apply. Publishing never enables guests or grants media/host access. Picture URLs serve only a bounded cached image for the currently published room/media, with no anonymous provider lookup or Plex token exposure. They stop resolving after removal, closure or a media change; Discord may retain an already fetched image.

Closing or resetting the room marks its post Ended, lists the titles that started since it was published, and removes its buttons; reopening requires explicit Publish unless the night selected an automatic showtime room card (`cardTarget`). An empty room retains publication while it remains open. Known message IDs and retry state survive a server restart (persisted in SQLite `watch_discord_publications` alongside room records) and are reconciled after reconnect. Removing a post while Discord is unavailable records pending removal and reports that it has not completed. Provider failures can delay edits/removal; playback stays independent. Deleted posts are not automatically recreated. An uncertain creation response is recovered from the bot's nonce in the latest 100 channel messages when possible; if it cannot be confirmed, fresh creation stops and the host is told to check Discord, preventing automatic duplicate posts.

The database uses SQLite schema 20 (`accounts.sqlite`). Running `npm run doctor` validates `discord.guild_defaults`, `events.schedulers`, `guests.issuers`, and Discord bot permissions against configured guilds and channels when reachable.

Open **Server settings → System & backup → Media storage** to inspect accounted media sizes, active transfers, readers, upcoming room expiry and space eligible for automatic cleanup. Select **Review cleanup** to see generated names and reasons. Refresh takes another snapshot without changing files. Sizes exclude unrelated files and filesystem overhead. For a matched copy of saved videos and server state, follow [Include saved uploads](upgrading.md#include-saved-uploads).

Give each active store a dedicated directory. For example, use separate children of `data` for uploads, prepared downloads and the YouTube cache. Keep original media libraries outside those trees. Validation checks both directions of overlap, including existing junctions. Embed-only YouTube has no disk cache.

Managed web imports and YouTube downloads reserve individual job directories inside `_staging`, `_tmp` and `_generations`. Startup cleanup requires a generated job name and a `.uburoom-job` marker. Older unmarked jobs may remain after an interrupted download. Inspect them with the server stopped before removing anything. Never put personal files inside a job directory.

Add **Uploads** in setup or **Server settings → Sources** to offer managed room and saved-video uploads (`files`, `room`, `library`, and opt-in `web_links`). Both room guests and unpermitted account tiers are refused for managed room uploads. In `config.yaml`, `files.max_file_mb` and `web_links.max_item_mb` are in MiB (`web_links.enabled` defaults to `false`, `max_total_gb >= max_item_mb`, and `web_links.max_duration_minutes` defaults to `60`). Reserve the configured storage directory for this installation and keep the same source ID when changing its name. To change the storage directory, stop uburoom and move its `source-<id>` subdirectory to the new location before restarting. Turning off file intake leaves saved videos available. Removing the source removes it from Media after restart and leaves its storage on disk. Back up the media directory separately from the backup ZIP, with the matching configuration and database snapshot.

File-only **Uploads** can run without `yt-dlp`. Fetching public unauthenticated web video links with `sources[].web_links.enabled` requires FFmpeg, FFprobe and `yt-dlp`. Each job starts with metadata discovery and a 40-request budget. A supported HLS or DASH format with a validated duration can use up to 4,000 requests, sized to that duration. The same job proxy counts requests and bytes across discovery and download, pins resolved public IPs, and allows only ports `80` and `443`. Native `yt-dlp` handles network transfers. FFmpeg and FFprobe process staged media locally.

`web_links.allowed_urls` applies to the submitted link. An empty list allows any public site and the transfer can use the site's CDNs. `web_links.blocked_urls` takes precedence. Domain, path and query rules apply at link intake and on plain HTTP requests and redirects. Host rules also apply on encrypted HTTPS `CONNECT` hops. Resolved URLs are kept in private staging during the fetch and removed with the job files. Library records and other viewers never receive them.

### Independent `yt-dlp` servicing (`tools.yt_dlp`)

uburoom resolves `yt-dlp` in strict precedence order: explicit `tools.yt_dlp` override in `config.yaml` (never modified or bypassed by UI updates), uburoom's managed install under `<data_directory>/tools/yt-dlp/`, then `PATH`. When YouTube delivery (`auto` or `ytdlp`) or Uploads `web_links` uses `yt-dlp`, operators can install, cryptographically update (verifying upstream `SHA2-256SUMS` against the bundled official release OpenPGP RSA signing key and `--version` smoke-checking before atomic activation), or roll back the managed binary from **Server settings → Sources**, while `npm run doctor` reports the active resolution path and requirements.

### Personal Discord Rich Presence (Activity)

Inside the Discord Activity, viewers can opt into sharing their watching status from **Player settings** (`discord.rich_presence` defaults to `true` in `config.yaml`, YAML-only). Baseline login remains silent (`identify` only); toggling Rich Presence on incrementally requests `rpc.activities.write`. Public rooms show the title with its year, the night or room name and live playback timestamps while playing. A Mystery title shows as `Mystery title` without timestamps until it starts, even for hosts. Private rooms show only `Watching together`, and no Plex URLs or room invite links are sent. Setting `discord.rich_presence: false` disables and hides the control server-wide.

### Post watch nights to Discord

Watch nights (see [Watch nights](#watch-nights)) can also appear in Discord as native events tied to a **voice channel**, or with **no voice channel** (Discord calls these External events; Server settings → Access → **Allow events without a voice channel**), scoped per guild via `discord.guild_defaults`. Non-operator callers only see destinations in guilds where their verified Discord identity is a member. The bot uses short `/j/<code>` invite redirects in external event locations (`302` to `/join/<code>`). An event's description starts with uburoom's own lines, since a phone's event list shows only the first: for a Voice event, **Watch in Discord** (an invite that opens the uburoom Activity in that voice channel) and **Watch in browser** (the room's invite), then the lineup, then the host's own text. The bot makes one Activity invite per voice channel and reuses it; it never expires and grants temporary membership, so someone who joins the Discord server through a shared link leaves it again when they leave voice. The bot cannot revoke invites: a server manager can (Server Settings → Invites), and uburoom then makes a new one and updates its events. Without **Create Invite** in the channel, an event carries only the browser link. The Activity picks the room from the voice channel it opens in, so two nights cannot overlap in one voice channel. The event's cover is the lineup's first title (a backdrop, else its poster) and follows it as the lineup changes; a Mystery night, an empty lineup or missing art shows the uburoom cover. A host can instead upload the night's own cover in the scheduler (JPEG, PNG or WebP, cropped to 2.5:1); it is kept in `event-covers/` beside the database until the night ends or is canceled, and is not part of a server backup. A night can be posted in a text channel (`cardTarget`): when it is scheduled (its event link alone, once), when the room opens for it (showtime), or both. A room open for a night that is on Discord posts that event's own link rather than a room card, so Discord shows its native event card (cover, time, Interested), with **Watch in Discord** (Voice events) and **Watch in browser** buttons; once the room closes the post keeps the link without the buttons. A room without a night on Discord posts its own card. Posting is independent of channel publishing and works for closed rooms.

uburoom keeps Discord in step via Gateway `GuildScheduledEvent` listeners, 30-second reconciliation, and durable backoff retries: invite rerolls update locations, voice channel departures or edits update metadata, and title, description and time edits made in Discord flow back into the event while an ended/canceled Discord event marks `discordStatus` accordingly without interrupting live room playback. Edit conflicts compare title, description and start/end times; automatic invite changes do not conflict. Brief Discord rate limits are retried with current authorization; longer cancellation waits are retained, completed automatically and shown as Canceling… meanwhile. Each night's browser link carries a short code (`?n=…`; an External event drops it when the public URL leaves too little of the location's 100 characters), so a create whose reply was lost is found again among the bot's own events by that code rather than resubmitted, and extra copies a retried create made are canceled. Until it is found or recreated, scheduling another Discord night in that room waits. Canceling a night whose post is unconfirmed removes it at once and cancels its Discord event once found. A night that ends without its room being closed as complete leaves a live Discord event for Discord to end (an External event at its scheduled end time, a Voice event a few minutes after its channel empties); one that never started is canceled. The bot only manages events it created. Permanently deleting a room leaves its Discord event for the server's event managers unless canceled explicitly.

## Watch nights

A watch night is a scheduled event that belongs to one saved room. Hosts at or above `events.schedulers` (`operator | admins | members`, default `admins`; higher tiers included) schedule from the lobby's **Schedule** button, the calendar button in a room's header, or **Schedule** on a movie or episode's details, while room guest passes follow `guests.issuers` (`operator | admins | members`, configurable alongside `events.schedulers` and `discord.guild_defaults` in Server settings → Access). The planner opens beside Media: **+** on a poster adds it (up to 20 at a time), and the planner holds the name, room, time and **Keep titles secret**. It uses the default room unless someone chooses another, and takes the length from the lineup (at most 12 hours). **Now** starts the night as soon as it is saved. **Tell Discord** makes an event and posts in a channel; **Channels** picks which. The post stays in the event's Discord server until someone picks another channel. Local times that a daylight-saving change skips or repeats are refused. After scheduling, **Edit** in the night's ⋯ menu has the description, length, time zone, cover and Discord settings. Changing or canceling an event needs hosting its room; guests never schedule. Each night has its own lineup (a show or season adds every episode), which waits below the room's queue until a host starts the night. The room, its lineup and its night are saved together or not at all. A retried request returns the night it already made for 24 hours. A **Mystery night** (**Keep titles secret**) hides its titles from everyone but its creator, assigned hosts and Admin mode: they see a count and runtime, and each title shows when it starts. A title that has not played stays hidden after the night ends or another begins. A room can also keep its own Mystery lineup in Room settings.

The lobby's **Upcoming** list shows the next three events in rooms the viewer can see (a private room's events stay hidden from people outside it), with More for the rest. Within the 60-minute **showtime window** (and while live until end time), hosts can open the closed room for a selected night (via `eventKey` + `eventVersion`), start any of an open room's nights with **Start watch night**, on the day or earlier, and when closing the live room check **Mark tonight’s watch night complete** to finish only that active night. From its start time until its end time an event reads **Starting now**, and at its end time it leaves the list. **Join** enters an open room. Inside a Discord Activity, verified launches consult `activity.resolve` (after explicit `?room=` links) to join a single matching live night, enter a closed showtime lounge, choose among multiple matching rooms, or fall back to the lobby. A closed room's night has a lounge: people arriving through the invite or the card's **Lineup** see "Starts 8:00 PM · Waiting for host" and the lineup, and join automatically once a host opens the room. Its creator, assigned hosts and Admin mode stage the lineup there from the library and open the room; anyone the room lets suggest suggests there, and suggestions are kept until accepted, dismissed or withdrawn. The lounge uses no playback slot. uburoom never opens a room or starts playback by itself.

An upcoming event keeps its room from empty-room and inactivity cleanup until the event ends. Events are stored in SQLite and survive closure and restart.

## Rooms and retention

Defaults in `rooms`: **50 saved rooms**, **5 open**, **20 members per room**, **100 connected people** (including lobby), **50 upcoming queue items**, **150 history items**, and a **60-second reconnect window**. A full room/capacity limit rejects new additions rather than evicting existing viewers.

Persistent rooms reopen paused after a restart. Auto-resume requires previous play intent, the expected viewers returning inside the recovery window, fresh readiness and an authorized controller. Otherwise someone with permission starts playback.

Rooms are temporary unless someone turns on **Keep this room**: they go when everyone leaves, or after 7 days if a video is unfinished. An upcoming watch night keeps its room until it ends. Kept rooms stay until someone deletes them. To also delete kept rooms nobody has used for a while, set `inactive_days`; it is `0` (off) by default and leaves at least `min_retained` rooms. Queue and history retention does not imply a Plex watched-state update.

`rooms.default_room` (on by default) keeps one public room that always exists, named **Main room** until you rename it, created when the server starts. `rooms.creators` says who can make more: `members` (the default), `admins`, `operator` or `nobody`, which also applies in Admin mode. People land in the default room unless someone is watching in another room they can see, when they choose instead. `creators: nobody` gives one shared room. `default_room: false` with `creators: nobody` is refused at startup, since there would be no room to watch in. Turning the default room off makes it an ordinary saved room, and turning it on again takes back the same room.

The default room can be renamed and reset, but not closed, deleted, made private or handed over. Its leader is `rooms.default_room_leader`, otherwise the operator, the Discord owner or the first Plex source's token owner; once the room exists it remembers a token owner, so a Plex outage can't block entry. Without any of these the server has no default room and logs why. Reset clears playback, queue, history, invites, invite blocks, guest sessions, and scheduled watch-night events, turns guests off, rerolls the invite code, and restores configured default hosts while retaining room/account/key identity. Admin privileges require explicit Admin mode; host permission alone is not server administration.

See [rooms and queues](rooms-and-queues.md) for detailed recovery, cleanup and permissions behavior.

## Backups and upgrades

Use **Server settings → System & backup → Back up this server** (under **Backup** on v0.9.0). For a manual backup, stop uburoom first. Back up the SQLite data, private `config.yaml`, TLS files and the **exact original credential-encryption key** as a matched set.

`storage.data_directory` defaults to `data` beside the selected YAML file. The credential key must be outside the project directory; `storage.credential_key_file` selects a custom location. Platform defaults are:

| OS | Credential key path |
| --- | --- |
| Windows | `%LOCALAPPDATA%/uburoom/credentials.key` |
| Linux | `$XDG_DATA_HOME/uburoom/credentials.key` (normally `~/.local/share/uburoom/credentials.key`) |
| macOS | `~/Library/Application Support/uburoom/credentials.key` |

Keep data and keys out of replaceable code/container directories. Private pre-release databases have no automatic migration/import path; do not reset state or generate a new key just to bypass a schema error. Follow [upgrading and rollback](upgrading.md) before replacing an installation, and verify a restore on an isolated copy.

Restrict access to `config.yaml`, tokens, databases, TLS keys and credential keys. Never commit or share them.

## Troubleshooting

- **Startup/config errors:** Check the YAML key names, duplicates, paths and startup output. Configuration is validated before opening state or contacting providers.
- **HTTPS/WebSocket failures:** Check `server.public_url`, certificates, bind address and proxy forwarding of `/watch-socket`.
- **Login works, playback fails:** Separate admission, delivery reachability and browser codec support when diagnosing.
- **Transcoding/subtitles unavailable:** Check the selected FFmpeg/FFprobe binaries, encoders and actual decode behavior.
- **Surround plays as stereo:** UbuPlayer sends 5.1 or 7.1 only to as many speakers as the browser reports; Player settings → Speakers names the layout it sees. On Windows, set the output device to 5.1 or 7.1 in the Sound control panel (select the device, then Configure), then reload the page. HDMI receivers get multichannel PCM, never a bitstream.

See [development](development.md) for isolated checks and [testing](testing.md) for verified configurations and open release gates.
