# Self-hosting

Keep the host computer on while people watch. Friends join in a browser or through the optional Discord Activity.

![The host chooses the media. uburoom keeps playback in sync while each friend controls their own sound.](images/hosting.svg)

- **First installation** — [Install uburoom](#install), complete [first-run setup](first-run-setup.md) and [invite viewers](#room-invites-and-guests).
- **Manage a server** — [Share libraries](#media-sources), [choose who gets in](#sign-in-and-access), [configure rooms](#rooms-and-retention) or [connect Discord](#discord-optional).
- **Move or update** — [Back up first](#backups-and-upgrades). If an existing server unexpectedly opens setup, stop and check the config path and mounts before proceeding.
- **Get help** — [Troubleshooting](#troubleshooting) · [Remote access](remote-access.md) · [All guides](README.md)

## Requirements

Choose at least one source in setup. Plex, Jellyfin, local folders, YouTube and Uploads can run together. In [Docker](docker.md), mount media folders before setup and keep configuration, data and the key on persistent mounts.

## Install

On Windows, the [installer](../README.md#install) includes Node.js and the media tools and opens setup in your browser. For a container, follow the [Docker guide](docker.md).

### Windows x64 portable standalone bundle

Unzip the portable package and run `uburoom-tray.exe`, or use `start-uburoom.bat` for a console window. To launch it at sign-in, put a shortcut to the launcher in `shell:startup`. Run `doctor.bat` to check settings, certificates, media tools, and sources.

The portable folder holds your settings and database in `config/`. Windows stores the encryption key outside that folder, normally at `%LOCALAPPDATA%\uburoom\credentials.key`. Before switching PCs, choose **Server settings → System & backup → Back up this server**. [Back up and restore](upgrading.md#restore-on-another-computer)

For a second, independent installation under the same Windows user, give that installation its own `storage.credential_key_file` outside the application folder before starting it.

### From a source checkout

Install Node.js 22.13.0 or later and FFmpeg (including FFprobe). In the repository folder, run `npm ci`, then `npm start`. Open the setup link printed in the console.

### First-run setup

Open the private link printed in the server console or shown by `docker compose logs uburoom`. The [wizard guide](first-run-setup.md#wizard-steps) covers the setup code, operator account, libraries, entry rules and network. On Docker, only proceed through the certificate warning at the expected local address. For an existing installation, choose [Restore from a backup](upgrading.md#restore-on-another-computer).

Review **Who can watch what** before finishing. **Everyone you let in can watch every library you share.** Select **Open uburoom**, then [invite a friend](#room-invites-and-guests) and check playback from the network your viewers will use.

### Configuring by hand

For manual setup, copy [`config.example.yaml`](../config.example.yaml) to a private `config.yaml`. Review these settings before starting.

| Setting | Value |
| --- | --- |
| `sources` | One entry per [media source](#media-sources). |
| `server.public_url` | Exact HTTPS origin viewers open, including any nonstandard port, without a path. |
| `server.listen` | Use `https` (default) for direct HTTPS or `http-proxy` behind a [trusted reverse proxy](tls-and-remote-access.md). |
| `server.tls_cert` / `server.tls_key` | Certificate and key paths for uburoom's HTTPS listener (`listen: https`). |
| `access` | Enable at least one [entry rule](media-sources.md#admission). The example enables Discord membership with blank bot credentials. Configure Discord or choose another rule. |
| `operator.identities` | List the [verified identities](accounts-and-access.md#configuration-and-administration) allowed to open Server settings. Keep a way for the operator to sign in. |

Only the selected YAML file supplies settings. Relative paths resolve beside that file. Unknown, duplicate or invalid keys stop startup. Run `npm run doctor`, then start or restart uburoom. Open the configured origin in a browser. The health endpoint is `/health`.

For a config file outside the checkout, use the same path for both commands.

```sh
npm run doctor -- --config /path/to/config.yaml
node server/index.js --config /path/to/config.yaml
```

## Network and deployment

The server listens on `127.0.0.1:5756` by default. Change where people watch under **Server settings → Network**, or set `server.host` and `server.port` for the chosen [network route](remote-access.md) in `config.yaml`. After a change in Server settings, sign in at the new address within 15 minutes of the restart, or uburoom goes back to the previous one. Edits to `config.yaml` are not reverted. In Docker, bind to `0.0.0.0` inside the container and limit which ports you publish.

Keep uburoom’s HTTP port private behind a reverse proxy. Forward WebSocket upgrades on `/watch-socket` and send `X-Forwarded-Proto: https` in `http-proxy` mode. [Proxy checks](tls-and-remote-access.md)

Only list proxy addresses or CIDRs you control in `server.trusted_proxies`. With an empty list, uburoom uses the socket address for rate limits and LAN delivery. Set `server.trusted_proxy_header` to `x-forwarded-for` (default, read from the right past trusted proxies), `cf-connecting-ip` or `x-real-ip`. **Server settings → Network** sets both for the route you choose. Changes require a restart.

Set `server.name` under **Server settings → System & backup → Server name**. A blank name uses the host of `server.public_url`. Restart to apply it. An installed app may retain the old title until its next refresh. Installation and offline viewing require a browser-trusted certificate. A LAN site with an untrusted self-signed certificate still works in a browser.

Never start a second instance against your live credentials or database. A healthy `/health` response alone cannot confirm that a viewer can sign in and play a video.

## Sign-in and access

In the browser, open **Server settings → Access & Discord** and enable at least one [entry rule](media-sources.md#admission). A single match admits a viewer. For repeat viewers, manage [local accounts](accounts-and-access.md#local-accounts) in **Server settings → Accounts**. Check **Who can watch what** against the shared libraries in **Sources**, then save and restart.

- **Protect operator access.** Keep an entry rule for your [operator identity](accounts-and-access.md#configuration-and-administration). The configured Discord owner has an OAuth recovery route at `/auth/owner`.
- **Check membership changes.** Viewers must qualify again when rules change. [Membership checks and outages](accounts-and-access.md#authorization-contract)
- **Limit playback to Discord Activity.** Set `server.public_web_app: false` and disable room guests. Browser handoff still allows account management.

### Room invites and guests

To let someone join without an account, use **Server settings → Access & Discord → Room invites**. Enable **Allow room hosts to let guests in with an invite link** and leave `guests.require_sign_in` off. Save and restart. In **Room settings → Viewers**, check **Allow guests**, then use **Invite** to share the link or two-word code. With guests off, the default room offers **Copy link** for the server address.

A room guest can watch every shared library, but only in the invited room. Set `guests.issuers` to choose who may enable guests in rooms they host. The default is admins and the owner. Use `guests.default_allow` for new rooms, `guests.max_per_room` for capacity (1–50, default 10) and `guests.session_hours` for expiry (1–720, default 24).

![Room invites enabled. In this example any admitted member may allow guests in rooms they host.](images/guests.webp)

Turning off **Allow guests** stops new arrivals. To end current guest access and replace the code, choose **Remove all guests**. Replacing the code alone leaves current viewers in place. [Invite previews, member access and revocation](accounts-and-access.md#room-invite-architecture)

## Media sources

Give each source account access only to the libraries you intend to share. On Plex and Jellyfin, select libraries explicitly to keep newly added ones private. Before editing YAML or moving files, check the [source ID, library and server identity rules](media-sources.md#configuration).

### Managing sources in Server settings

Open **Server settings → Sources** to add, rename, or remove a source. For Plex and Jellyfin, choose which libraries to share. For local folders, you can also rename a library, change its type (Movies or Shows), and change the folders it reads. Keeping the library and editing its paths preserves its queue entries and resume positions.

![Media sources showing a folder source called Cinema, Edit and controls for adding more sources.](images/sources.webp)

Removing a source also removes its membership entry rule. Changes are validated and saved to `config.yaml` with a revision check and private backup. Restart to apply them.

- **Add Plex** — Sign in with an account that can reach the server. uburoom checks connections from the host, local addresses first, excluding Plex relays. Choose a reachable server or type its address, then select libraries.
- **Add Jellyfin** — Choose a discovered server or enter its address. Sign in once as an administrator with a password or Quick Connect. Choose the user and libraries to share. uburoom creates a revocable API key named “uburoom” and signs the administrator out without retaining the password.
- **Add a folder** — Browse the host’s folders (mounted paths in Docker), name the library and choose Movies or Shows.
- **Add YouTube** — Accept links and playlists. **Automatic** downloads with yt-dlp first and falls back to YouTube’s own player. See [delivery modes, cache and API key](../config.example.yaml).
- **Add Uploads** — Offer [temporary room files, saved videos or web links](#uploads-and-media-storage).

### Plex source

For manual setup, use a `url` reachable from the host without a path and the source account’s `token`. Leave `machine_identifier` blank to detect the server once and remember it. Choose [delivery](#delivery) and [reporting](#reporting) separately.

To admit Plex members, select the source under **Server settings → Access & Discord**.

### Jellyfin source

For manual setup, enter the server `url` including any base path, an `api_key` from the Jellyfin dashboard and a `user` name. Everyone watches through that user’s library access and parental limits. Run `npm run doctor` to check the address, key and user.

To admit Jellyfin members, select the source under **Server settings → Access & Discord**. Set `reporting_watch_state: false` to disable optional [personal watch sync](accounts-and-access.md#jellyfin-identities-membership-and-watch-sync) for this server.

Jellyfin supplies original files. Conversion needs FFmpeg and a local output in `transcoding.outputs`. Embedded subtitles and external SRT, WebVTT and ASS tracks are supported. Collections, multiple versions and intro or credit markers are unavailable. The source key never writes personal progress.

### Folders source

Folder libraries are read-only, including files uploaded through older versions. A replacement file can reuse the original path and size, so uburoom ignores legacy upload titles and ownership records. Manage these files on disk. Use an Uploads source for new saved uploads.

A `folders` source groups folders into libraries under `libraries:`. Keep both the source and library IDs stable to preserve queues and resume positions.

| Setting | Behavior |
| --- | --- |
| `id` | Permanent ID unique across all folders sources. Use lowercase letters, digits and hyphens, starting with a letter. |
| `name` | The card's title. |
| `paths` | Up to 16 folders, relative to `config.yaml` or absolute. Subfolders are included and symlinks are skipped. When files share a relative path, the first folder wins. Move a folder intact to retain progress. |
| `parse_names` | `true` by default. Reads the title, year and `{edition-…}` locally, dropping release tags after the year. For a single video named without a year, the folder can supply it, as in `Heat (1995)/movie.mkv`. Use `false` for literal filenames. |
| `type` | `movies` (default) or `shows`. Shows use the top folder or the name before the episode number. Use `S01E02`, `S01E02E03`, `1x02` or `Season 2/03 - Title.mkv`. Specials and unnumbered files go in season 0. Queue a show or season in order. Add specials separately. |

Local folders grant no sign-in rights. Viewers identify media by opaque tokens. FFprobe reads duration and tracks. FFmpeg handles conversion and artwork. `npm run doctor` checks the folders and tools.

Place subtitles beside the video, for example `Film.en.srt` or `Film.en.forced.ass`. WebVTT, SUP and paired SUB/IDX also work. For artwork, use `Film-poster.jpg`, `Film-fanart.jpg`, `Film-landscape.jpg` or `Film-logo.png`. A movie or show in its own folder can use `poster.jpg`, `fanart.jpg` and `logo.png`. Without an image, uburoom can extract a frame from the first fifth of the video and cache it in `local-art` without writing to the library.

### Uploads and media storage

Open **Server settings → System & backup → Media storage** to inspect accounted media sizes, active transfers, readers, upcoming room expiry and space eligible for automatic cleanup. Select **Review cleanup** to see generated names and reasons. Refresh takes another snapshot without changing files. Sizes exclude unrelated files and filesystem overhead. For a matched copy of saved videos and server state, follow [Include saved uploads](upgrading.md#include-saved-uploads).

Give each active store a dedicated directory. For example, use separate children of `data` for uploads, prepared downloads and the YouTube cache. Keep original media libraries outside those trees. Validation checks both directions of overlap, including existing junctions. Embed-only YouTube has no disk cache.

Managed web imports and YouTube downloads reserve individual job directories inside `_staging`, `_tmp` and `_generations`. Startup cleanup requires a generated job name and a `.uburoom-job` marker. Older unmarked jobs may remain after an interrupted download. Inspect them with the server stopped before removing anything. Never put personal files inside a job directory.

Use `files` for file intake, `room` for temporary storage, `library` for saved uploads and `web_links` for web imports. Room guests cannot upload. File and link limits use MiB. The total budget in GiB must cover `files.max_file_mb` and, when links are enabled, `web_links.max_item_mb`. The web duration limit defaults to 60 minutes.

Keep the source ID stable. To change the storage directory, stop uburoom and move its `source-<id>` folder before restarting. Disabling file intake keeps saved videos available. Removing the source leaves its files on disk. A browser backup ZIP excludes these videos.

File-only uploads work without `yt-dlp`. To import public video links, turn on `web_links.enabled` and provide FFmpeg, FFprobe and `yt-dlp`. A job proxy limits requests and bytes across discovery and transfer, pins public IPs and allows ports `80` and `443` only. FFmpeg and FFprobe process staged media locally.

`web_links.allowed_urls` applies to the submitted link. An empty list allows any public site and the transfer can use the site's CDNs. `web_links.blocked_urls` takes precedence. Domain, path and query rules apply at link intake and on plain HTTP requests and redirects. Host rules also apply on encrypted HTTPS `CONNECT` hops. Resolved URLs are kept in private staging during the fetch and removed with the job files. Library records and other viewers never receive them.

### Independent `yt-dlp` servicing (`tools.yt_dlp`)

uburoom looks for `yt-dlp` first at the explicit `tools.yt_dlp` path, then under `<data_directory>/tools/yt-dlp/`, then on `PATH`. When YouTube or web imports use it, **Server settings → Sources** can install, verify, update or roll back the managed binary. It leaves an explicit override alone. Run `npm run doctor` to see the active path.

## Plex delivery, reporting and transcoding

### Delivery

Set delivery per Plex source in `config.yaml` and restart. `delivery: proxy` (default) sends Plex media through uburoom. `delivery: auto` attempts direct Original/HLS delivery in supported browsers, with authorized proxy recovery when direct delivery fails.

For `auto`, configure `client_url` as a trusted, viewer-reachable HTTPS origin belonging to your selected Plex server (no path/query). LAN clients use authenticated origin discovery or `lan_client_url`. Browser reachability, CORS, range handling and decoding support still apply. Discord Activity, native-HLS-only clients, captions and local conversions retain their respective proxy/conversion paths; there is no direct-only mode.

`auto` also needs `direct_token`: a dedicated Plex account with access to your libraries that does **not** own the server. Browsers receive temporary tokens derived from it, never from the source's `token`, so with `auto` everyone watches that source through that account and sees what it can see. Startup rejects `auto` without it, a `direct_token` equal to `token`, or one set with `proxy`; plex.tv must also confirm the account is not the owner before any token is issued, otherwise playback stays on the proxy. To get its token, sign in at app.plex.tv as that account in a private window and run `localStorage.myPlexAccessToken` in the browser console (F12). It works only while that browser sign-in exists; once it stops working, that source's media is unavailable until you replace it or switch back to `proxy`. Temporary Plex tokens are not restricted to the current movie or room; they can remain valid for up to 48 hours or until PMS restart, and revoking uburoom access may not revoke them immediately. Keep all tokens out of logs and persistent client storage.

Technical details, failure budgets and provider boundaries: [Plex delivery](playback-reliability.md#direct-plex-delivery-hls-and-direct-file) and [Plex developer reference](https://developer.plex.tv/pms/).

### Reporting

Plex sources default to activity-only reporting for viewers with verified personal credentials (`reporting_enabled: true`). Viewers may opt into personal progress and watched sync when `reporting_watch_state` is enabled, also the default. Viewers without their own Plex sign-in stay local. [Reporting guarantees](accounts-and-access.md#reporter-guarantees)

### Transcoding

The `transcoding` section controls Plex conversion and uburoom's local encoder independently:

| Setting | Behavior |
| --- | --- |
| `policy` | Applies to every media source. `follow_provider` (default) respects the media server's own restrictions; today only Plex has one. `disabled` turns conversion off. `override` permits local conversion despite the Plex preference, but cannot bypass PMS-enforced restrictions. |
| `outputs` | Ordered list, default `[av1, provider]`. Choose `av1`, `vp9`, `vp8` or `provider` (Plex only). `[]` disables conversion. A local codec without hardware support follows Plex unless `encoder` is `software`. Compatible video can pass through while only audio is converted. Local conversions use Opus and can burn subtitles. |
| `encoder` / `cpu_fallback` | Automatic hardware-first probing (supported QSV/NVENC paths), explicit backend selection and optional CPU fallback for hardware setup failures. |
| `hardware_decode` | On by default. Decode and scale on supported hardware. HDR tone mapping can use Vulkan and libplacebo. Failures can fall back to CPU tone mapping or decoding. [Conversion paths](playback-reliability.md#shared-conversions) |
| `max_jobs` | Shared limit for Plex and local conversions, 1–32, default 5. Compatible viewers can share encoded output or decoding work across qualities. |
| `qualities` / `allow_original` | Ordered height/Mbps pairs plus a separate Original option. Conversion avoids upscaling. Disabling Original requires conversion. Doctor flags a provider-only configuration with Original off when no source can transcode. |
| `fallback.enabled` / `fallback.height` / `fallback.bitrate` | Optional room fallback, off by default, with a 720p maximum height and 2 Mbps target. Requires a local output. Uses uburoom's encoder and the same job/group/byte limits; speculative fallback work yields to viewers. No extra Plex transcode session is created. |

FFmpeg and FFprobe are found on the service user's PATH or at `tools.ffmpeg`/`tools.ffprobe`. Missing tools disable the features that depend on them. Software conversion needs the corresponding AV1/VP9/VP8 encoders and Opus; capability detection is not proof of successful playback.

At capacity, a conversion may wait briefly or reuse an existing compatible output. uburoom will not evict viewers or exceed its job limit; conversions started by other Plex applications are outside that counter. See [playback decisions](playback-reliability.md#playback-decisions).

## Downloads

Enable **Server settings → Downloads** to offer original files, converted Matroska copies or both. Downloads default to off and exclude room-invite guests. Converted copies wait behind live viewing and count against `transcoding.max_jobs`. Active downloads count against `server.max_connections`. Choose eligible libraries, quotas, upload bandwidth, retention and storage. [Download settings and limits](downloads.md)

## Discord (optional)

Create an application in the [Discord Developer Portal](https://discord.com/developers/applications) and fill in `discord.bot_token`, `client_id`, `client_secret` and `owner_id`. Invite the bot to servers whose members should be able to sign in. Exclude a server through Server settings → Access & Discord or add its quoted ID to `discord.excluded_guild_ids`, then restart. Setup and Server settings warn if a server reports more than 500 members.

- Invite the bot with the `bot` scope. Administrator, Message Content and voice-connection permissions are not required.
- Set OAuth callback to `https://your-origin/auth/callback`.
- For Activity, enable Activities, map the root to the uburoom HTTPS origin and verify it in a real Discord client.
- Bot commands are no longer supported; rooms are controlled in the browser or Activity.

For Discord application verification or distribution, review the default [Terms of Service](terms-of-service.md) and [Privacy Policy](privacy-policy.md) against your installation. uburoom serves them without sign-in at `/terms` and `/privacy` on your `server.public_url`. Set `server.policy_contact` to contact information or instructions you want published on both pages so users can reach you privately. Restart uburoom after changing the setting. If the defaults apply to your installation, enter the two public HTTPS URLs in your application's Developer Portal. If you need to describe additional logging, hosting providers or integrations, publish adapted HTTPS copies and use those URLs. Provide a process to fulfill privacy and deletion requests, including requests concerning stored Discord data. Disabling or unlinking an account is not necessarily deletion. The default documents do not replace your responsibilities as the application and server operator.

Optional host-directory discovery can use Discord Server Members/Presence intents. `directory.expose_discord_members` defaults to `true`. Directory results are not invitations or access grants. See [member directory](accounts-and-access.md#provider-directory-and-member-search).

### Publish rooms to Discord

Configure per-server destinations under `discord.guild_defaults` (`external_events`, `text_channels`, `voice_channels`, `default_text_channel`, `default_voice_channel`) in `config.yaml` or **Server settings → Access & Discord**. Leave them unconfigured to disable new publishing and Discord watch nights. Give the bot **View Channel**, **Send Messages**, **Embed Links** and **Read Message History** in any publishing text channel, **Create Events** in any server hosting scheduled events, plus **View Channel**, **Connect** and **Create Invite** in allowed voice channels, then restart uburoom.

Open **Share room** from the invite controls to copy an invite or use the device share sheet. Creators, hosts (including members covered by **Everyone is host**) and active admins can preview and **Publish** to authorized text channels, **Move post**, view it or remove it. Publishing checks current hosting authority, access and guild membership independently of the Room settings permission. It does not change room access or enable guests.

The post follows the public room card, showing room or night name, title, viewer count, playback status, artwork and a browser link. Mystery titles stay hidden until they start. Public and private rooms can publish. Posts omit participant names and automatic mentions. Only cached artwork for the current publication is served. Discord may retain a copy after removal.

Closing or resetting a room marks the post Ended and removes its buttons. Reopening needs a new **Publish** unless a night requested an automatic showtime card. The server saves message IDs and retries across restarts. If Discord is unavailable, removal stays pending. When a new post cannot be confirmed, check Discord before trying again. Deleted posts are not recreated automatically.

Run `npm run doctor` to check configured destinations, scheduling and guest tiers, and bot permissions when Discord is reachable.

### Personal Discord Rich Presence (Activity)

Inside the Discord Activity, viewers can opt into sharing their watching status from **Player settings** (`discord.rich_presence` defaults to `true` in `config.yaml`, YAML-only). Baseline login remains silent (`identify` only); toggling Rich Presence on incrementally requests `rpc.activities.write`. Public rooms show the title with its year, the night or room name and live playback timestamps while playing. A Mystery title shows as `Mystery title` without timestamps until it starts, even for hosts. Private rooms show only `Watching together`, and no Plex URLs or room invite links are sent. Setting `discord.rich_presence: false` disables and hides the control server-wide.

### Post watch nights to Discord

Choose a voice channel or enable **Allow events without a voice channel** for External events. Nonoperators see only servers where their Discord membership is verified. Two nights cannot overlap in one voice channel. Event descriptions include viewing links, the lineup and the host’s text. Voice events can offer **Watch in Discord** alongside **Watch in browser**. Without Create Invite, only the browser link appears.

The bot reuses a non-expiring invite per voice channel with temporary membership. A Discord server manager can revoke it under **Server Settings → Invites**. The bot will create a replacement. A host can upload a JPEG, PNG or WebP cover cropped to 2.5:1. Custom covers remain in `event-covers/` until the night ends or is canceled and are excluded from server backups. Otherwise the event uses the first title’s artwork or the uburoom cover for a Mystery night, empty lineup or missing art.

Choose whether to post in a text channel when scheduling, at showtime or both. A night on Discord uses its event link. Other rooms use a room card. Posting works while a room is closed. Discord edits to title, description and times sync back to uburoom. Ending a Discord event leaves room playback alone. During rate limits, cancellation may show **Canceling…** until confirmed. Cancel the event before permanently deleting a room, or ask a Discord event manager to remove it.

## Watch nights

In **Server settings → Access & Discord → Watch nights**, choose who can schedule (`events.schedulers`, admins and owner by default). Scheduling in an existing room also requires hosting it. Room guests cannot schedule.

[Plan a watch night](rooms-and-queues.md#watch-nights) from the lobby, a room or a title in Media. With **Keep titles secret**, only the creator, assigned hosts and people in Admin mode see the full lineup. Others see a count and runtime until each title starts. **Tell Discord** and **Channels** control [event posting](#post-watch-nights-to-discord).

The lobby lists nights in visible rooms. A closed room’s lounge shows its lineup without taking a playback slot. Eligible viewers can suggest titles there. Anyone waiting joins automatically when a host opens the room. A schedule alone never starts playback. Canceling a night deletes its waiting lineup.

## Rooms and retention

Open **Server settings → Rooms → Default room**. Set **Keep a default room everyone lands in** and **Who can create rooms**, then save and restart. The defaults are `true` and `members`.

| `rooms.default_room` | `rooms.creators` | Result |
| --- | --- | --- |
| `true` | `members`, `admins` or `operator` | Start in **Main room**. The lobby is at `/lobby`. Eligible members can create separate rooms. |
| `true` | `nobody` | Use the shared room and queue. Nobody can create another room, even in Admin mode. |
| `false` | `members`, `admins` or `operator` | Start in the lobby. Eligible members can create rooms. |
| `false` | `nobody` | Invalid. The server refuses to start without a way to create a room. |

For creation, `members`, `admins` and `operator` set the [minimum server tier](accounts-and-access.md#server-tiers). A server-password guest counts as a member for creation. Room-invite guests cannot create rooms. Direct room links take precedence over the [normal landing screen](rooms-and-queues.md#default-room).

Turning the default room off leaves it as an ordinary kept room. Turning it back on reuses that room if it still exists and makes it public again.

### Leader and reset

Set `rooms.default_room_leader` to choose a leader explicitly. Otherwise [leader selection](../server/hub-ports.js) considers configured operators, the Discord owner and the first Plex source’s token owner. An existing room remembers a token owner across outages. With `creators: nobody`, startup requires a configured way to identify the leader. Check the server log if the room is waiting for one.

**Reset room** clears playback, the queue, history, scheduled nights, invites, blocks and guest access. It restores the name, permissions and configured hosts, replaces the invite and disables guests. The room ID, accounts and credential key stay intact.

### Limits and cleanup

- **Capacity.** Defaults are 50 saved rooms, 5 open, 20 members per room and 100 connected people including the lobby. `server.max_connections` separately limits open room connections and active downloads to 256 by default (1–4096). Each tab or app window uses a connection.
- **Queue and history.** Each room allows 50 upcoming items and keeps the latest 150 history items by default. An upcoming queue alone cannot keep a temporary room. See [what saves a room](rooms-and-queues.md#keeping-a-room-for-next-time).
- **Idle rooms.** `rooms.inactive_days: 0` disables automatic deletion of kept rooms. A positive value prunes eligible idle rooms until the total reaches `rooms.min_retained` (default 10). This limit does not protect temporary rooms.
- **Playback.** After restart, viewers have 60 seconds by default to [reconnect](rooms-and-queues.md#room-recovery-details). Set `rooms.pause_on_buffering: true` to pause everyone when an active viewer stalls. The default is `false`. **Room settings → Playback & queue** shows the effective policy and lets authorized hosts override it.

## Backups and upgrades

Choose **Server settings → System & backup → Back up this server** (under **Backup** on v0.9.0). Store the ZIP privately. It includes the original credential key. [Back up saved videos separately](upgrading.md#include-saved-uploads).

![Move or upgrade this server with the Back up this server button below the list of what the ZIP contains.](images/backup.webp)

For a [manual backup](upgrading.md#back-up-by-hand), stop uburoom first. Keep SQLite data, private `config.yaml`, TLS files and the **exact original credential key** together. `storage.data_directory` defaults to `data` beside the selected YAML. Keep the key outside the project. Set `storage.credential_key_file` to override these defaults.

| OS | Credential key path |
| --- | --- |
| Windows | `%LOCALAPPDATA%/uburoom/credentials.key` |
| Linux | `$XDG_DATA_HOME/uburoom/credentials.key` (normally `~/.local/share/uburoom/credentials.key`) |
| macOS | `~/Library/Application Support/uburoom/credentials.key` |

Restrict access to settings, tokens, databases and keys. Keep them outside replaceable code and containers. Never reset state or generate a new key to bypass a schema error. Check the [supported upgrade path](upgrading.md#choose-the-upgrade-path) before replacing an installation, and verify a restore on an isolated copy.

## Troubleshooting

- **Startup/config errors:** Check the YAML key names, duplicates, paths and startup output. Configuration is validated before opening state or contacting providers.
- **HTTPS/WebSocket failures:** Check `server.public_url`, certificates, bind address and proxy forwarding of `/watch-socket`.
- **Login works, playback fails:** Separate admission, delivery reachability and browser codec support when diagnosing.
- **Transcoding/subtitles unavailable:** Check the selected FFmpeg/FFprobe binaries, encoders and actual decode behavior.
- **Surround plays as stereo:** UbuPlayer sends 5.1 or 7.1 only to as many speakers as the browser reports; Player settings → Speakers names the layout it sees. On Windows, set the output device to 5.1 or 7.1 in the Sound control panel (select the device, then Configure), then reload the page. HDMI receivers get multichannel PCM, never a bitstream.

See [development](development.md) for isolated checks and [testing](testing.md) for verified configurations and open release gates.
