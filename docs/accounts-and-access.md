# Accounts, guests, and access

As the server operator, open **Server settings → Access** to choose who can join. A person only needs to meet one enabled entry rule. **Everyone you admit can watch every library you share**, even if their own Plex or Jellyfin account normally sees less. Choose the shared libraries under **Server settings → Sources**.

The **Who can watch what** preview in both tabs shows how the current draft combines entry rules and shared libraries. This includes adding a source and allowing its members to sign in. **Edit libraries** opens Sources while keeping the Access draft. Saved changes take effect after a restart.

| Who are you inviting? | What to do |
| --- | --- |
| A friend for one room | Enable room guests on the server. An eligible host can then turn on **Allow guests** in **Room settings → Viewers** and send the link from **Share**. Guests can enter a display name if guest sign-in is optional. They stay in that room and cannot become hosts. |
| Someone who will come back | Enable local accounts, then create one under **Server settings → Accounts**. Send that person their one-time password link privately. |
| Members of a Plex or Jellyfin server | Select that particular media source under **Access**. Members sign in with their account on the selected service. |
| Members of a Discord server | Set up the [Discord integration](self-hosting.md#discord-optional) and enable Discord server membership. Choose which of the bot's servers count. |
| People with a shared server password | Enable the password entry rule and set a password. This gives server-wide guest access. Changing the password signs out guests who used the old one. |

### What happens when I share a private room?

A member who already qualifies for your server can use the invite to enter that room. The room remembers them. Someone outside your server can use the link only while guest entry is available. Turning off **Allow guests** closes entry to new guests. To end current guest sessions too, have an authorized host choose **Remove all guests**. Replacing the invite code on its own leaves current participants in place. [Room invites and guests](#room-invites-and-guests)

### Who can change things?

Room permissions decide who can control playback, edit the queue, or manage viewers. Managing the whole server requires a server operator account. To change who controls a watch party, see [room roles and permissions](rooms-and-queues.md#roles-and-permissions).

## Authorization contract

| Layer | Authority |
| --- | --- |
| Identity | Canonical UUID plus verified provider subjects; names grant nothing |
| Sign-in | Proves who someone is (`server/identity/`): Discord OAuth, plex.tv PIN, Jellyfin server sign-in, operator-made local accounts; each offered only for a rule that needs it |
| Room invite | One code per room; reaches private rooms and admits guests where the room allows them; never a role or Admin mode |
| Admission | `server/admission/` only: any one entry rule (Discord server, source members, server password, local accounts, room invite) and verified Activity context |
| Media | Admitted: every library of every source, through the source's own credential |
| Room roles | Viewer, host, creator and explicit Admin override; none changes media access |
| Server operator | Verified Discord, Plex, local or Jellyfin identity explicitly selected in YAML; independent of room roles and admission |
| Reporting | Actual verified Plex subject with server access, independently of the source/encoder credential |

The owner picks entry rules in `access:`. Any matching rule admits a viewer. The `discord_server` rule verifies membership in an eligible server the bot joined. Operators can exclude servers through Server settings → Access. A Discord Activity also verifies its own instance and voice channel through Discord and the bot.

The `source_members` rule requires a verified identity the selected source vouches for through `members`. Plex verifies that the account reaches the pinned server. Jellyfin verifies a user of the selected Jellyfin server. The `password` rule admits server-wide guests whose browser session carries the current password revision. The revision is sealed with the credential key, so the database alone holds no verifier. Changing the password ends those sessions. The `accounts` rule requires an enabled local account with a password. Room invites admit guests to the invited room when `guests.enabled: true`. [Entry rules](media-sources.md#admission)

Every admitted viewer uses the source's credential to browse and play its libraries. Plex auto delivery uses the dedicated `direct_token` account. [Delivery](self-hosting.md#delivery)

Each new browser or device must qualify for entry, even if the same account is watching elsewhere. Once admitted, viewers can reconnect or restart the server with their existing browser cookie. Uburoom saves the last membership confirmation encrypted with that login. Changing the account, its verified identities or the membership rules requires a fresh check. Activity and guest passes keep their own scope and expiry.

Uburoom checks provider membership **every 30 minutes in the background** for connected viewers. An idle browser resumes checks when it returns. Requests for the same account and verified identities share one lookup. While it runs, playback and controls continue under the current session and room permissions. Discord roles for Admin mode still require recent verification.

Removing someone at a provider can take up to one check interval to detect during normal use. A confirmed denial takes effect immediately unless another rule admits the viewer. If the provider that admitted them cannot answer, uburoom retries after 30 seconds while they are active. After **12 hours from the last positive answer**, entry requires a fresh confirmation. Restarting never extends that deadline. Signing out or disabling a local account still ends the affected sessions immediately.

Recheck authority around awaited work across sockets, catalogs, artwork, captions, queues and media. Planned canonical deny/revocation rules must take precedence over alternate providers and passes. There are no per-viewer source, library or item grants.

## Accounts, names and identity

- One canonical UUID per account, seeded at first sign-in. Provider refresh, linking, or unlinking preserves the UUID; verified account merging keeps the surviving account's display name. Cosmetic rename operations do not invalidate sessions or sign users out.
- Display names are normalized, trimmed plain text, 1–80 Unicode characters (NFC), without control or invisible characters (`/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u`). Duplicate names are allowed; directory search and member listings append a short account discriminator (`· Account ` + `userId.slice(0, 8)`) when names collide. Names and email addresses never prove identity or grant authority.
- Discovery creates no accounts. `signedInAt: null` indicates an account that has never authenticated (such as a pending assigned placeholder); `0` indicates a known account from historical records with an unknown sign-in timestamp. Placeholders are never treated as authenticated users.
- Authentication relies on configured providers (Discord, Plex, and eligible Jellyfin servers) and on [local accounts](#local-accounts) the operator creates. Owner name-lock rules remain deferred.

## Local accounts

The server operator creates local accounts in Server settings → Accounts; nobody signs up. Each is a verified identity with provider `local` and a random, stable subject (never the username), attached to an ordinary canonical account UUID, so rooms, hosts, history and Admin rules treat it like any other account. Which entry rule admits local accounts belongs to admission, not to this section; `createLocalAccounts(...).admits(userId)` in `server/identity/accounts.js` answers whether an account is currently enabled with a password.

- **Usernames:** 1–32 lowercase ASCII letters, digits, dots, dashes and underscores, starting and ending with a letter or digit. Input is trimmed and lowercased, so case never distinguishes two accounts. Display names follow the ordinary rules and default to the username.
- **Passwords:** 10–1024 characters (NFC). Stored as a Node `crypto.scrypt` hash (N 2^15, r 8, p 1, 64 bytes) with a per-account salt and its parameters, compared in constant time. At most four hashes run at once; more answer 429 rather than queue.
- **One-time links:** creating an account returns `/account/password#<token>` once, to the operator; afterwards only the token's SHA-256 hash is stored. The token travels in the URL fragment, which browsers never send, so it never reaches request logs; the page removes it from the address bar. A link lasts 72 hours and works once: the password is written only if the same link is still current after hashing. Issuing a new link replaces the old one and is the only recovery; the current password keeps working until the new link is used. Setting a password advances the account revision, ending its earlier sessions, and signs the browser in.
- **Sign-in:** `POST /api/local-accounts/sign-in` (same origin) creates the ordinary browser session and replaces a guest session in that browser. Unknown, disabled and passwordless accounts cost the same hash as real ones, and every failure answers 401 "Wrong username or password". Five failures per username, or twenty per address, within 15 minutes answer 429 until the window ends, even for the right password. Wrong link tokens count against the address.
- **Disable and enable:** disabling unverifies the identity, drops any link, advances the account revision and removes every browser session and room connection of the account; sign-in then fails like a wrong password. Enabling verifies it again once a password is set. Disabled accounts can't be sent a link.
- **Operator API:** `GET/POST /api/operator/accounts` (list; create with `username` and `name`) and `POST /api/operator/accounts/{link,disable,enable}` with `subject`. They use the browser session, origin and CSRF proof, and check operator authority before and again after awaited work. Answers never contain hashes, salts or link tokens except the new link in the answer that made it. Audit events record the actor, action, subject and username only.
- **Setup:** `createFirst({username, name, password})` creates a verified account directly, with no link, for the first-run wizard.
- **Storage:** table `local_accounts` (schema 13) holds username, password hash, salt and parameters, link hash, expiry and purpose, and the disabled flag. Provider credentials are keyed by `(provider, subject)`.

## Jellyfin identities, membership and watch sync

The Jellyfin source module (`server/sources/jellyfin/`) integrates with the identity, admission, and Account layers:

- **Identity:** provider `jellyfin:<serverId>` (the server's pinned id) and subject the Jellyfin user id, both as 32 lowercase hex digits. Names change; ids don't.
- **Sign-in** (`provider.signIn`, `sign-in.js`): Quick Connect when the server reports it on (`startQuickConnect` returns a code and an attempt id; Jellyfin's secret stays on the server side; `poll`, then `finish` once; attempts end after 9 minutes), otherwise `password(username, password)`, sent once to that server and never stored, logged or retried (Jellyfin disables a user after too many wrong passwords). Answers from another server, disabled users and unreadable answers are refused. The person's token is stored encrypted in `credentials` under `(jellyfin:<serverId>, userId)`. Every sign-in uses one device id per server address; signing in again replaces the person's earlier token.
- **Browser entry and Account linking:** Jellyfin sources named by `access.source_members` offer browser sign-in, and sources with `access.source_members` or `reporting_watch_state` appear in the Account dialog for linking, reconnecting, self-merging, and unlinking alongside Discord and Plex. Quick Connect uses an expiring, single-use HTTP-only browser cookie bound to the link attempt. Where Quick Connect is disabled, the browser sends a username and password over the uburoom origin and uburoom forwards them to the selected source. Entry still requires a qualifying rule. A viewer signed in through Jellyfin can use room invites with the same membership rules as other admitted viewers.
- **Membership** (`provider.members(identity)`): resolves `true` when the user exists and is enabled on this server (checked with the source's API key) and, if uburoom holds their token, it still works. It throws `noServerAccess` for another server, a removed or a disabled user, `revoked` when their own token answers 401, and otherwise an unflagged error: no answer, which is never a denial. Concurrent checks for one identity share an answer.
- **Watch sync** (`provider.reporting`, `reporting.js`): with the viewer's opt-in (`plexWatchState`, the per-viewer watch-state switch) and the source's `reporting_watch_state`, playback start, progress and stop go to `/Sessions/Playing*` and a finished video to `/UserPlayedItems`, all with the viewer's own token. Jellyfin keeps resume points from those reports, so there is no activity-only mode: without the opt-in nothing is sent. A 401 ends the occurrence. Plex and Jellyfin share one linked-account reporter (`server/sources/linked-reporting.js`); each type supplies its identity, personal client and report format.
- **Setup** (`connect`, `connect.js`): LAN discovery (UDP 7359; answers are hints, and broadcast doesn't leave a container's bridge network), `publicInfo(url)` from `/System/Info/Public`, `adminSignIn` (administrators only, on a separate setup device id so it never ends the person's own Jellyfin sessions), `createApiKey` (creates an `uburoom` key, reads it back, then signs the administrator's token out) and `listUsers`.

## Provider directory and member search

`directory.expose_discord_members: true` is the default; Discord is the only external member source (the Plex member directory was removed). Previously authenticated users remain searchable locally even when Discord discovery is disabled. Discovery never grants sign-in, room entry, or media access.

| Provider | Boundary |
| --- | --- |
| Discord | List eligible servers with ready shards. Exclude bots, deduplicate accounts and bound pagination across servers. Request optional member and presence intents when application flags permit. |

Search debounce is 250 ms in the client; shared provider success cache is 60 seconds and failure backoff is 15 seconds. Provider failure leaves local account search available with an informative notice.

Room-scoped search (`/api/watch/rooms/:id/people`) checks authority before and after provider work, rate-limits requests (120 per minute), and returns at most 20 results. Mutations check current room revisions (rejecting stale edits with 409). Search never exposes credentials, emails, full provider profiles, or the owner account endpoint.

Results are deduplicated by canonical UUID and ranked across four priority groups:
1. Present in this room.
2. Connected elsewhere in uburoom (including the lobby).
3. Previously signed-in accounts.
4. External provider members who have never signed in.

Within groups 3 and 4, positively observed Discord presence ranks first, followed by alphabetical name order. Unknown presence is not treated as offline. Authenticated sockets are deduplicated by canonical UUID, separately from reconnect reservations.

### Pending host assignments

Known accounts receive immediate UUID assignments in `watch_room_hosts`. Other targets receive durable exact provider/subject grants in `watch_room_host_grants` with provider, subject ID, display name, issuer UUID, and timestamp. When that individual subsequently signs in and authenticates with a verified provider identity matching the grant, `claimHosts(userId)` atomically promotes the grant to full host status in `watch_room_hosts` and removes the pending grant row. Disabling directory discovery does not hide or revoke pending grants.

## Configuration and administration

List exact identities in `operator.identities` (`'discord:<id>'`, `'plex:<id>'`, `'local:<subject>'`, `'jellyfin:<server id>:<user id>'`) in private YAML, then restart. Any matching **verified** identity on the authenticated account grants server-operator authority; blank or omitted settings grant none. Names, manual pending assignments, `discord.owner_id`, room administrators/owners and the owner of `plex.token` grant no implicit operator authority. Operator status does not grant room permissions or admission.

The reusable server check is `isServerOperator(registry, config, userId)` in `server/operator-policy.js`. Call it with the canonical UUID from a current authenticated server session and recheck after awaited work before an administration mutation. It reads current verified registry identities, so unlinking the configured identity removes that authority unless the other configured identity still matches. Existing owner Admin account matching retains its current authorization. The browser Account dialog uses the server-derived `serverOperator` capability to show **Server settings**, independently of Admin mode; Activity does not expose this entry.

`GET /api/operator/settings` uses the authenticated browser session and returns `401` without a valid session or `403` for a nonoperator. Its noncacheable response has `source: 'running'` and an allowlisted `settings` object covering access policy, room limits/default permissions, directory visibility and transcoding policy/quality choices. It reads the running configuration, not pending YAML edits. Credentials, passwords, provider/account IDs, endpoints and paths are excluded. Session validity and operator authority are rechecked after persistence waits. Playback admission is checked separately.

Internal YAML persistence uses `createConfigEditor(selectedPath)` in `server/config-editor.js`; omitted paths use the existing `--config` selection. `read()` returns a file revision and nonsecret settings (`source: 'file'`); `readEditable()` limits this to editable dotted YAML keys plus non-secret access context (`sources`, `discordConfigured`, `publicWeb`, and `operatorSignIn` coverage). `save({revision, changes})` accepts only the allowlist for access entry rules (`access.discord_server`, `access.source_members`, `access.accounts`, `access.password`, `guests.enabled`, `discord.excluded_guild_ids`, plus write-only `secrets.server_password`), room capacity/default permissions, directory visibility and transcoding. `secrets.server_password` is never returned by `read()` or `readEditable()` and is cleared automatically when `access.password` is turned off. Retention/history deletion, operator identities, provider credentials, connections and paths are excluded. The complete file is validated relative to its directory; YAML comments and unrelated values are retained, though formatting and replaced-list comment placement can change. Saving leaves running settings unchanged and requires a later explicit restart.

`GET /api/operator/settings/saved` returns saved editable settings (including defaults) and their file revision. `POST` to the same endpoint accepts `{revision, changes}` using the current operator session and existing origin/CSRF protection, with no additional authentication flow. The startup-selected path is fixed server-side; client paths are rejected. Stale revisions return `409 CONFIG_CONFLICT`. Authorization is rechecked after queueing and immediately before replacement. Success returns `{ok: true, restartRequired: true}`, without restarting or exposing backup paths. The audit event records the canonical actor UUID and submitted setting names only. YAML replacement and audit persistence are separate: a crash can leave a missing audit event; audit failure after saving returns `503` with `saved: true` and `restartRequired: true` rather than claiming the file was unchanged.

The browser panel includes Rooms, Access, Directory, Transcoding, Sources, Accounts, Downloads, and Backup. Save submits changed fields only; Cancel discards the draft, while Escape/backdrop preserve unsaved edits. On conflict, Review latest retains the draft and requires an explicit saved/draft choice for overlapping fields. A saved-but-audit-unconfirmed response is shown as saved with a warning. When a saved change requires a restart, use the restart button if available or restart the server with its launcher.

Saves are serialized within the process, retain a verified backup in a protected `.uburoom-config-*/original.yaml` directory beside the selected file, and verify staged bytes before same-filesystem rename. Windows preserves owner/group/access rules with inheritance frozen; Unix preserves ownership and tightens access to the owner's prior read/write bits. Linked configuration files are refused. Errors omit source contents/paths. Content, metadata and Windows access rules are rechecked before replacement, but an external editor can still race the final check/rename; this is not a cross-process lock or a power-loss durability guarantee. Unsupported replacement fails without a delete/copy fallback. Protected backups may remain after a failed save or interrupted process; treat them as secret-bearing files. Restoring YAML cannot restore already-deleted application data.

### Administration boundaries and configuration safety

- Private `config.yaml` remains the sole configuration authority. The allowlist in `server/config-editor.js` covers Access entry rules (including Discord server exclusions, media server members, local accounts master switch, write-only server password and room guests) and selected Rooms, Directory and Transcoding settings. Retention, operator identities, provider credentials, connections and paths are set in YAML.
- Saving never exposes secret-bearing YAML content, creates competing stores, implicitly restarts services or alters provider registration.
- Operators can edit the supported settings with complete-file validation and revision conflict rejection. Room Admin mode is not global configuration authority.
- Ordinary viewers cannot administer the server; creators, explicit hosts, All hosts and room Admin mode change no media access. Losing admission rejects existing media/caption grants, including subtitle windows. Provider checks cache for up to 30 seconds and item checks for 3 seconds; active proxy streams recheck every 2 seconds (subtitle resources every 1 second). Already-issued direct Plex URLs remain subject to PMS enforcement.

## Account linking and unlinking safety

Before removing a Jellyfin source that provides operator sign-in, verify another sign-in in a private browser window and open Server settings there. If removal was saved and access is lost after restart, stop uburoom, restore the pre-removal `original.yaml` identified in the Sources panel to the active config path, keeping its private permissions, then restart. Back up the current config first and review any edits made since removal. Restoring the pre-removal config restores the source and its `access.source_members` entry. Keep the existing database and credential key.

Provider removal requires another verified, enabled, currently eligible sign-in method (via `Admission.wouldAdmitWithout`); Plex and Jellyfin also require a stored credential, and removing a linked Jellyfin account requires leaving another usable admission path. A configured operator identity does not enable a disabled provider. The configured Discord owner can retain Discord through the existing owner-only sign-in when ordinary Discord is disabled; removal still checks current Discord eligibility.

Link/reconnect, unlink, merge and assignment advance account revisions and invalidate previous browser sessions, Activity bearer tokens and media/caption grants for affected accounts. Active viewers are removed and their sockets closed. Successful self-service mutations issue a replacement browser session; Activity must authenticate again. Logout affects only the selected browser session and its viewers, preserving provider links and independently authenticated sessions. Merge and assignment require the affected accounts to leave active rooms and recheck current login, authority, revisions and participation after awaited work.

Callback and preview proofs expire, bind to their originating browser/account and reject replay, conflicts and stale revisions. Manual provider assignments are not verified identities.

## Backup and state retention

To keep accounts, room assignments, linked sign-ins, and watch history when you move a server, restore the account database together with its original encryption key and configuration. The [backup and upgrade guide](upgrading.md#retaining-state) covers the Backup button, manual copies, and restoring on a clean installation.

## Discord Activity and browser handoff

Launching a Discord Activity obtains OAuth authorization through the Embedded App SDK, verifies the account, Activity instance and voice channel on the server, and issues an in-memory one-hour viewing lease. Before that lease expires the same Activity bearer can renew through `/api/watch/activity-renew`; this uses the original server-held Discord access proof, a fresh profile/instance/membership check, and the existing canonical-account and admission checks. It does not repeat SDK authorization, rotate the viewing bearer, change its viewer or disturb the room's control socket and media grants. Each successful verification extends only the viewing lease for another hour. No Discord refresh token or Activity credential is persisted. An expired/revoked Discord OAuth grant, a changed account or a confirmed departure requires a new Activity sign-in; a temporary provider failure leaves the existing lease intact and retries within its remaining lifetime. Browser handoffs still receive a separate, bounded, non-renewable browser login. Optional Rich Presence consent remains separate from ordinary viewing renewal.

Preserve one-use expiring handoff authorization, source-grant/browser binding and confirmation for an existing browser-account mismatch. Carry the same account and current policy into the browser. Activity admission never exempts browser entry; Activity-only installations permit browser account management, not browser playback.

Further Plex-only/Activity association work must bind fresh Plex proof to the exact pending attempt and distinguish temporary context from permanent linking. Discord context alone cannot silently enroll a login, enable a disabled provider or grant media access.

## Plex activity and viewer attribution

Product reporting architecture in `server/sources/plex/reporting.js` decouples local viewer history, Plex activity visibility, and personal Plex resume/watched/history writes.

### Reporting identifier mapping

| Identifier | Purpose |
| --- | --- |
| Verified Plex token/subject | Personal reporting authority |
| Source/producer credential | Reads upstream bytes for every admitted viewer; never a personal identity |
| `X-Plex-Client-Identifier` | Actual viewer client |
| `X-Plex-Session-Identifier` | Playback occurrence, consistent across decision/start/timeline |
| Transcode session parameter | Encoder job; distinct from client and occurrence |
| uburoom UUID/viewer/stream epochs | Local identity, observations and stale-work fencing |

### Reporter guarantees

- Decouple viewer timeline reporting sessions (`viewerSessionId`) from shared transcode jobs (`transcodeId`). PMS Universal Transcoder couples a transcode job 1:1 to a `StreamingResourceSession`; sending `state=stopped` with that transcode's ID kills the transcoder and deletes temporary segments for all viewers. Decoupling ensures one viewer leaving never interrupts active room playback.
- One reporting occurrence belongs to the same viewer/tab, room, verified Plex subject/server and version-qualified video occurrence. Quality/track/delivery changes and fresh observation epochs reattach to that identity. An eligible reconnect through the same tab's saved grace record can replace the viewer object without replacing its reporting identity. Different tabs, explicit leave/rejoin and a new video occurrence remain distinct.
- Recovery is bounded by the existing 60-second reconnect grace (the saved reconnect record supplies its actual expiry). Suspended reporting sends only `buffering` at the last accepted viewer position, at most every ten seconds after the suspension transition, with `duration` omitted even when personal sync is enabled. It never extrapolates playback or credits the gap. A fresh accepted observation resumes ordinary consent-scoped reporting; expiry, opt-out, completion, logout/account change, access loss or room closure ends continuity. Suspended viewers are included in cleanup.
- Drive reports from accepted decoded viewer observations, not room time or encoder progress. Fence by verified subject, server/item, playback occurrence and current viewer/stream epochs.
- Check current login authority independently of a control socket's liveness, plus room/media eligibility and personal Plex credentials. A closed socket alone does not revoke bounded reporting continuity. Queued reports carry their attachment generation; stale authorization results cannot end a newer attachment. Terminal dispatch settles before a replacement occurrence starts. Authorization loss never falls back to source/owner credentials.
- **Activity-only reporting and duration omission:** Users with connected Plex accounts default to activity-only reporting (`duration` is omitted from `/:/timeline` queries), keeping playback visible in Now Playing without mutating personal view offsets or play history. Personal watch-state synchronization requires explicit opt-in.
- **Address forwarding risk and deferred status:** Address forwarding (`X-Forwarded-For`) remains deferred. If PMS uses a forwarded viewer address as its remote address, uburoom viewers can be reclassified by PMS as remote streams, subjecting them to remote bandwidth budgets, per-user stream limits, and transcoding ceilings. Because shared playback relies on coordinated delivery, forwarding viewer IPs carries operational risk of PMS throttling or stream denial.
- Track viewers without their own Plex sign-in locally. The source credential creates no personal Plex identity; never report or write owner history for them.

## Room invites and guests

Configuration options for invites and guests are in [self-hosting](self-hosting.md#room-invites-and-guests).

### Server tiers

Server-wide standing is organized into three tiers: operator > admins > members (`RoomPolicy.serverTier`). Admins are configured via `rooms.admin_identities` (`'discord:<id>'`, `'plex:<id>'`, `'local:<subject>'`, `'jellyfin:<server id>:<user id>'`) as well as `rooms.admin_discord_ids`, `rooms.admin_plex_ids`, and `rooms.admin_discord_role_ids`. Tiers set who may allow guests (`guests.issuers`), schedule watch nights (`events.schedulers`), create rooms (`rooms.creators`) and use uploads. The default room's leader is `rooms.default_room_leader`, otherwise `operator.identities`, the Discord owner or the first Plex source's token owner. People see the operator as the server's owner, and a room's creator as Host (creator); configuration keeps its names.

### Room invite architecture

Every room has exactly one active invite code: two six-letter ubumfa words separated by a hyphen (e.g. `ubumfa-ogdave`), shared as `/join/<code>` links or typed manually on the sign-in screen in any case, with or without a separator. Anyone in the room can share the invite link; room hosts and administrators can reroll the code at any time.

- Someone the server already admits who uses the invite enters the room. If the room is private, they are added to its invited list (`watch_room_invites`) and retain access until revoked. A reroll revokes nobody.
- **Allow guests** is configured per room, defaulting on for new rooms when `guests.default_allow` is true (default true). Turning it on or off requires `guests.enabled`, the `guests.issuers` tier, and hosting the room (Admin mode always counts). While enabled, the invite admits people the server would not otherwise admit: unverified guests with a typed name, or signed-in visitors from outside, up to `guests.max_per_room`. Guest access lasts `guests.session_hours` and is bound to the browser session (`login.guestRoom`), never to a room role. Turning it off prevents new guests; current guests remain.
- **Explicit revocations and blocks:**
  - A browser holds one room's guest pass at a time. Entering another room as a guest ends the first pass and disconnects its viewers.
  - Kicking a guest terminates their guest session immediately (`endGuestSessions`) and blocks both their account and browser marker (`__Host-uburoom_device`) from the invite via `watch_room_invite_blocks`.
  - Kicking an invited member of a private room revokes their invite (`DELETE FROM watch_room_invites`) and blocks their account in `watch_room_invite_blocks`.
  - Revoking via Room settings → Viewers applies the same revocation and block for an offline user.
  - Remove all guests terminates every guest session in the room and rerolls the invite code.
  - Blocks in `watch_room_invite_blocks` expire when the room invite code is rerolled. All removals emit the kick notice, terminate the session, and close the socket.
- **Guest session boundaries:** Guest sessions see only their assigned room, cannot create rooms or enter Admin mode, cannot modify the invite, and are treated as viewers for every capability. Room records list current guests in `guests`, which the shared role check treats as viewers even under All hosts; host assignment rejects them. Private rooms admit leaders, hosts, invited members, and current guests (`RoomPolicy.admitted`). Reopening a closed room remains restricted to leaders, assigned hosts, and administrators; a guest whose room is closed is notified that it is unavailable.
- A room guest pass is its own entry rule for that one room; it never stands in for the server password or any other rule elsewhere.
- Guest names are unverified, adhere to ordinary display name rules (1–80 characters, NFC), and cannot collide with the name of a signed-in person present in the room. Guest accounts (`users.guest = 1`) are excluded from host directory search, cannot link a provider (signing in starts a separate account and replaces the guest session), are never reported to Plex, and like anyone admitted watch every library. Server-password guests are guest accounts too, kept by their browser session and admitted while it carries the current password's revision. Unused guest accounts and their local history are deleted after one minute of disuse.
- Invite attempts are rate-limited per IP address. Codes are low-secrecy join codes, comparable to a party game's room code, and may appear in request logs. Registered-account conversion (retaining guest history after signing in) is not implemented.
