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

Follow [first-run setup](first-run-setup.md#wizard-steps) or [restore a backup](upgrading.md#restore-on-another-computer). Keep the setup link private. Before finishing, review **Who can watch what**. **Everyone you let in can watch every library you share.** [Invite a friend](#room-invites-and-guests) and check playback from the network your viewers will use.

### Configuring by hand

For manual setup, copy [`config.example.yaml`](../config.example.yaml) to a private `config.yaml`. Review these settings before starting.

| Setting | Value |
| --- | --- |
| `sources` | One entry per [media source](#media-sources). |
| `server.public_url` | Exact HTTPS origin viewers open, including any nonstandard port, without a path. |
| `server.listen` | Use `https` (default) for direct HTTPS or `http-proxy` behind a [trusted reverse proxy](remote-access.md#advanced-proxy-checks). |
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

For a [reverse proxy](remote-access.md#advanced-proxy-checks), keep uburoom’s HTTP port private and trust only proxy addresses you control. **Server settings → Network** sets `server.trusted_proxies` and `server.trusted_proxy_header` for your route. For manual configuration, choose `x-forwarded-for` (default, read from the right past trusted proxies), `cf-connecting-ip` or `x-real-ip`. Without trusted proxies, rate limits and LAN delivery use the socket address.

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

In **Server settings → Sources**, add, rename or remove sources. Choose the libraries to share. For a local library you can change its name, type and folder paths. Keep its identity and relative filenames to preserve queues and resume positions.

![Media sources showing a folder source called Cinema, Edit and controls for adding more sources.](images/sources.webp)

Removing a source removes its membership rule too. [Check operator sign-in](accounts-and-access.md#account-linking-and-unlinking-safety) first. Source edits save immediately. Restart to apply them.

- **Add Plex** — Sign in with an account that can reach the server. uburoom checks connections from the host, local addresses first, excluding Plex relays. Choose a reachable server or type its address, then select libraries.
- **Add Jellyfin** — Choose a discovered server or enter its address. Sign in once as an administrator with a password or Quick Connect. Choose the user and libraries to share. uburoom creates a revocable API key named “uburoom” and signs the administrator out without retaining the password.
- **Add a folder** — Browse the host’s folders (mounted paths in Docker), name the library and choose Movies or Shows.
- **Add YouTube** — Accept links and playlists. **Automatic** downloads with yt-dlp first and falls back to YouTube’s own player. See [delivery modes, cache and API key](../config.example.yaml).
- **Add Uploads** — Offer [temporary room files, saved videos or web links](#uploads-and-media-storage).

### Plex source

In YAML, use a host-reachable `url` without a path and the source account’s `token`. Leave `machine_identifier` blank to remember the first server detected. Set [delivery](#delivery), [reporting](#reporting) and [member admission](media-sources.md#admission) separately.

### Jellyfin source

For manual setup, enter the server `url` including any base path, an `api_key` from the Jellyfin dashboard and a `user` name. Everyone watches through that user’s library access and parental limits. Run `npm run doctor` to check the address, key and user.

Set [member admission](media-sources.md#admission) separately. Use `reporting_watch_state: false` to disable [personal watch sync](accounts-and-access.md#jellyfin-identities-membership-and-watch-sync).

Jellyfin supplies original files. Conversion needs FFmpeg and a local output in `transcoding.outputs`. Embedded subtitles and external SRT, WebVTT and ASS tracks are supported. Collections, multiple versions and intro or credit markers are unavailable. The source key never writes personal progress.

### Folders source

Folder libraries are read-only. Manage old uploads on disk, as replacement files can invalidate their recorded ownership. Use Uploads for new saved videos. Under `libraries:`, preserve [source and library IDs](media-sources.md#configuration) when moving files.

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

Use **Server settings → System & backup → Media storage** to check active transfers, readers, room expiry and disk use. **Review cleanup** shows what can be deleted and why. Refreshing leaves files untouched. Sizes exclude unrelated files and filesystem overhead.

- **Keep storage separate.** Give uploads, prepared downloads and YouTube’s disk cache separate directories outside original libraries. Nested paths and junctions count as overlap. Embed-only YouTube needs no cache.
- **Moving uploads.** Stop uburoom, keep the source ID and move its `source-<id>` folder to the new storage directory. Disabling intake keeps saved videos available. Removing the source leaves files on disk. [Back up saved uploads separately](upgrading.md#include-saved-uploads). The browser ZIP omits them.
- **Limits.** Configure `files` for intake, `room` for temporary videos, `library` for saved uploads and `web_links` for imports. Room guests cannot upload. The total budget (GiB) must cover each enabled file and link limit (MiB). Web imports default to 60 minutes per video.
- **Cleanup.** Never place personal files in job directories. Under `_staging`, `_tmp` and `_generations`, startup removes only generated jobs marked `.uburoom-job`. Inspect older unmarked leftovers with uburoom stopped.

For public video links, enable `web_links.enabled` and provide FFmpeg, FFprobe and `yt-dlp`. File-only uploads don’t need `yt-dlp`. The import proxy pins public addresses, allows only ports 80 and 443 and caps requests and bytes. Media tools work locally.

`web_links.allowed_urls` checks the submitted link. An empty list allows any public site. Transfers may use CDNs. `web_links.blocked_urls` takes precedence. Domain, path and query rules apply at intake and on HTTP requests and redirects. HTTPS tunnels enforce host rules. Resolved URLs stay in private staging until cleanup.

### Independent `yt-dlp` servicing (`tools.yt_dlp`)

uburoom looks for `yt-dlp` first at the explicit `tools.yt_dlp` path, then under `<data_directory>/tools/yt-dlp/`, then on `PATH`. When YouTube or web imports use it, **Server settings → Sources** can install, verify, update or roll back the managed binary. It leaves an explicit override alone. Run `npm run doctor` to see the active path.

## Plex delivery, reporting and transcoding

### Delivery

Set delivery per Plex source in `config.yaml` and restart. Use `delivery: proxy` (default) to send media through uburoom. Choose `delivery: auto` to try direct Original or HLS in supported browsers with authorized proxy fallback.

**Before enabling auto**, limit a dedicated non-owner Plex account to the libraries you intend to expose. Every viewer uses that account for this source. Browsers receive temporary tokens derived from the dedicated account only. These tokens can reach more than one movie or room and may survive revocation for up to 48 hours or until Plex Media Server restarts.

1. Set `client_url` to the selected Plex server’s viewer-reachable HTTPS origin without a path or query. LAN clients use authenticated discovery or `lan_client_url`.
2. In a private window, sign in at app.plex.tv as the dedicated account. In the browser console (F12), read `localStorage.myPlexAccessToken` and set `direct_token` to that value. Keep tokens out of logs and persistent client storage. If the sign-in expires, playback from this source stops until you replace the token or switch back to `proxy`.
3. Keep `direct_token` distinct from the source `token`. Startup rejects a missing or identical direct token in `auto`, or any direct token in `proxy`. Until plex.tv confirms the account is a non-owner, playback stays on the proxy.

Check reachability, CORS, range requests and decoding in the viewer’s browser. Discord Activity, native-HLS-only clients, captions and local conversion keep their [proxy or conversion paths](playback-reliability.md#direct-plex-delivery-hls-and-direct-file).

### Reporting

Plex sources default to activity-only reporting for viewers with verified personal credentials (`reporting_enabled: true`). Viewers may opt into personal progress and watched sync when `reporting_watch_state` is enabled, also the default. Viewers without their own Plex sign-in stay local. [Reporting guarantees](accounts-and-access.md#reporter-guarantees)

### Transcoding

The `transcoding` section controls Plex conversion and uburoom’s local encoder independently.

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

Use **Server settings → Downloads** to offer originals, converted copies or both. Downloads default to off and exclude room-invite guests. [Choose libraries and set quotas, bandwidth, retention and storage](downloads.md#configuration).

## Discord (optional)

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications). Set the OAuth callback to `https://your-origin/auth/callback`. Fill in `discord.bot_token`, `client_id`, `client_secret` and `owner_id`.
2. Invite the bot with the `bot` scope. Sign-in requires no Administrator, Message Content or voice-connection permissions. Review membership under **Server settings → Access & Discord**. Exclude servers there or add quoted IDs to `discord.excluded_guild_ids` and restart. Review warnings for servers over 500 members.
3. For Activity, enable Activities, map the root to your uburoom HTTPS origin and verify in Discord. Control rooms in the browser or Activity. Optional [member discovery](accounts-and-access.md#provider-directory-and-member-search) can use Server Members and Presence intents.

Before verification or distribution, review the public [terms](terms-of-service.md) and [privacy policy](privacy-policy.md). Set `server.policy_contact` to public instructions for contacting you privately and restart. Anyone can read both pages. Give Discord the HTTPS URLs for `/terms` and `/privacy` on your `server.public_url`, or publish adapted copies covering any extra logging, hosting or integrations. Handle privacy and deletion requests, including stored Discord data. Unlinking or disabling an account can leave data behind.

### Publish rooms to Discord

Choose destinations under **Server settings → Access & Discord** or [`discord.guild_defaults`](../config.example.yaml). Leaving them unset disables new posts and Discord watch nights. Grant the bot these permissions, restart and run `npm run doctor` to check them.

| Destination | Permissions |
| --- | --- |
| Text | View Channel, Send Messages, Embed Links, Read Message History |
| Scheduled events | Create Events |
| Voice | View Channel, Connect, Create Invite |

In **Share room**, creators, hosts (including **Everyone is host**) and active admins can preview, publish, move or remove posts. Publishing checks hosting authority, access and Discord membership independently of room settings permissions. It never grants access or enables guests.

Even private rooms can publish a room or night name, title, viewer count, playback status, artwork and browser link. Posts omit viewer names and automatic mentions. Mystery titles stay hidden until they start. Discord may cache artwork after removal.

Closing or resetting a room marks the post Ended and removes its buttons. Publish again on reopening unless a night requested an automatic showtime card. Pending removals retry across restarts. Check Discord before retrying an unconfirmed post. Deleted posts stay deleted.

### Personal Discord Rich Presence (Activity)

Activity viewers can opt in under **Player settings**. Login requests `identify` alone. Enabling sharing requests `rpc.activities.write`. Set `discord.rich_presence: false` in YAML to hide the option.

In a public room, status shows the title, year, night or room and playback timestamps. A Mystery title stays hidden without timestamps until it starts, even for hosts. Private rooms show only **Watching together**. No Plex URLs or room invites are sent.

### Post watch nights to Discord

Choose a voice channel or enable **Allow events without a voice channel** for External events. Nonoperators see only servers where their Discord membership is verified. Two nights cannot overlap in one voice channel. Event descriptions include viewing links, the lineup and the host’s text. Voice events can offer **Watch in Discord** alongside **Watch in browser**. Without Create Invite, only the browser link appears.

The bot reuses a non-expiring invite per voice channel with temporary membership. A Discord server manager can revoke it under **Server Settings → Invites**. The bot will create a replacement. A host can upload a JPEG, PNG or WebP cover cropped to 2.5:1. Custom covers remain in `event-covers/` until the night ends or is canceled and are excluded from server backups. Otherwise the event uses the first title’s artwork or the uburoom cover for a Mystery night, empty lineup or missing art.

Choose whether to post in a text channel when scheduling, at showtime or both. A night on Discord uses its event link. Other rooms use a room card. Posting works while a room is closed. Discord edits to title, description and times sync back to uburoom. Ending a Discord event leaves room playback alone. During rate limits, cancellation may show **Canceling…** until confirmed. Cancel the event before permanently deleting a room, or ask a Discord event manager to remove it.

## Watch nights

In **Server settings → Access & Discord → Watch nights**, choose who can schedule (`events.schedulers`, admins and owner by default). Scheduling in an existing room also requires hosting it. Room guests cannot schedule.

[Plan a watch night](rooms-and-queues.md#watch-nights) or [post it to Discord](#post-watch-nights-to-discord). Scheduling alone never starts playback. Canceling deletes the waiting lineup.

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

Stop uburoom before a [manual backup](upgrading.md#back-up-by-hand). Keep the database, private config, TLS files and **original credential key** together outside replaceable code and containers. Never reset state or generate a replacement key to bypass a startup error. Check the [upgrade path](upgrading.md#choose-the-upgrade-path) and verify a restore on an isolated copy.

## Troubleshooting

- **Startup/config errors:** Check the YAML key names, duplicates, paths and startup output. Configuration is validated before opening state or contacting providers.
- **HTTPS/WebSocket failures:** Check `server.public_url`, certificates, bind address and proxy forwarding of `/watch-socket`.
- **Login works, playback fails:** Separate admission, delivery reachability and browser codec support when diagnosing.
- **Transcoding/subtitles unavailable:** Check the selected FFmpeg/FFprobe binaries, encoders and actual decode behavior.
- **Surround plays as stereo:** UbuPlayer sends 5.1 or 7.1 only to as many speakers as the browser reports; Player settings → Speakers names the layout it sees. On Windows, set the output device to 5.1 or 7.1 in the Sound control panel (select the device, then Configure), then reload the page. HDMI receivers get multichannel PCM, never a bitstream.

See [development](development.md) for isolated checks and [testing](testing.md) for verified configurations and open release gates.
