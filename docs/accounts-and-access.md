# Accounts, guests, and access

As the server operator, open **Server settings → Access & Discord** to choose who can join. A person only needs to meet one enabled entry rule. **Everyone you admit can watch every library you share**, even if their own Plex or Jellyfin account normally sees less. Choose the shared libraries under **Server settings → Sources**.

The **Who can watch what** preview in both tabs combines draft entry rules and library choices. **Edit libraries** opens Sources without losing the access draft. Saved configuration changes apply after restart.

| Who are you inviting? | What to do |
| --- | --- |
| A friend for one room | Enable room guests on the server. An eligible host can then turn on **Allow guests** in **Room settings → Viewers** and use **Invite** to send the link. Guests can enter a display name if guest sign-in is optional. They stay in that room and cannot become hosts. |
| Someone who will come back | Enable local accounts, then create one under **Server settings → Accounts**. Send that person their one-time password link privately. |
| Members of a Plex or Jellyfin server | Select that media source under **Access & Discord**. Members sign in with their account on the selected service. |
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

The owner picks entry rules in `access:`. Any matching rule admits a viewer. The `discord_server` rule verifies membership in an eligible server the bot joined. Operators can exclude servers through Server settings → Access & Discord. A Discord Activity also verifies its own instance and voice channel through Discord and the bot.

A source membership rule applies only to the named source. Plex checks access to its pinned server. Jellyfin checks an enabled account on that server. Password guests must hold the current password revision, sealed with the credential key. Local accounts must be enabled and have a password. [Entry rules](media-sources.md#admission)

Every admitted viewer uses the source's credential to browse and play its libraries. Plex auto delivery uses the dedicated `direct_token` account. [Delivery](self-hosting.md#delivery)

Each new browser or device must qualify for entry. The browser login holds an encrypted record of the last membership confirmation for reconnects and server restarts. Changing the account, verified identities or membership rules forces a fresh check. Activity and guest passes have their own scope and expiry.

uburoom rechecks provider membership **every 30 minutes** for connected viewers. Idle browsers resume checks on return. Checks for one account and set of verified identities share a lookup. Playback continues under current permissions while it runs. Discord roles for Admin mode still need recent verification.

Removing someone at a provider can take up to one check interval to detect during normal use. A confirmed denial takes effect immediately unless another rule admits the viewer. If the provider that admitted them cannot answer, uburoom retries after 30 seconds while they are active. After **12 hours from the last positive answer**, entry requires a fresh confirmation. Restarting never extends that deadline. Signing out or disabling a local account still ends the affected sessions immediately.

Recheck authority around awaited work on sockets, catalogs, artwork, captions, queues and media. There are no individual source, library or item grants.

## Accounts, names and identity

- One canonical UUID per account, seeded at first sign-in. Provider refresh, linking, or unlinking preserves the UUID; verified account merging keeps the surviving account's display name. Cosmetic rename operations do not invalidate sessions or sign users out.
- Display names are normalized, trimmed plain text, 1–80 Unicode characters (NFC), without control or invisible characters (`/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u`). Duplicate names are allowed; directory search and member listings append a short account discriminator (`· Account ` + `userId.slice(0, 8)`) when names collide. Names and email addresses never prove identity or grant authority.
- Discovery creates no accounts. `signedInAt: null` indicates an account that has never authenticated (such as a pending assigned placeholder); `0` indicates a known account from historical records with an unknown sign-in timestamp. Placeholders are never treated as authenticated users.
- Authentication relies on configured providers (Discord, Plex, and eligible Jellyfin servers) and on [local accounts](#local-accounts) the operator creates. Owner name-lock rules remain deferred.

## Local accounts

Operators create local accounts under **Server settings → Accounts**. Each uses provider `local` with a stable random subject independent of its username. The canonical UUID works like any other account for rooms, hosts, history and admin rules. [Local account implementation](../server/identity/accounts.js)

- **Usernames:** 1–32 lowercase ASCII letters, digits, dots, dashes and underscores, starting and ending with a letter or digit. Input is trimmed and lowercased, so case never distinguishes two accounts. Display names follow the ordinary rules and default to the username.
- **Passwords:** 10–1024 characters (NFC). Stored as a Node `crypto.scrypt` hash (N 2^15, r 8, p 1, 64 bytes) with a per-account salt and its parameters, compared in constant time. At most four hashes run at once; more answer 429 rather than queue.
- **One-time links:** creating an account returns `/account/password#<token>` once, to the operator; afterwards only the token's SHA-256 hash is stored. The token travels in the URL fragment, which browsers never send, so it never reaches request logs; the page removes it from the address bar. A link lasts 72 hours and works once: the password is written only if the same link is still current after hashing. Issuing a new link replaces the old one and is the only recovery; the current password keeps working until the new link is used. Setting a password advances the account revision, ending its earlier sessions, and signs the browser in.
- **Sign-in:** `POST /api/local-accounts/sign-in` (same origin) creates the ordinary browser session and replaces a guest session in that browser. Unknown, disabled and passwordless accounts cost the same hash as real ones, and every failure answers 401 "Wrong username or password". Five failures per username, or twenty per address, within 15 minutes answer 429 until the window ends, even for the right password. Wrong link tokens count against the address.
- **Disable and enable:** disabling unverifies the identity, drops any link, advances the account revision and removes every browser session and room connection of the account; sign-in then fails like a wrong password. Enabling verifies it again once a password is set. Disabled accounts can't be sent a link.
- **Operator API:** `GET/POST /api/operator/accounts` (list; create with `username` and `name`) and `POST /api/operator/accounts/{link,disable,enable}` with `subject`. They use the browser session, origin and CSRF proof, and check operator authority before and again after awaited work. Answers never contain hashes, salts or link tokens except the new link in the answer that made it. Audit events record the actor, action, subject and username only.
- **Setup:** `createFirst({username, name, password})` creates a verified account directly, with no link, for the first-run wizard.
- **Storage** in `local_accounts` includes username, password hash, salt and parameters, link hash, expiry, purpose and disabled status. Provider credentials are keyed by `(provider, subject)`.

## Jellyfin identities, membership and watch sync

The Jellyfin source module (`server/sources/jellyfin/`) integrates with the identity, admission, and Account layers:

- **Identity:** provider `jellyfin:<serverId>` (the server's pinned id) and subject the Jellyfin user id, both as 32 lowercase hex digits. Names change; ids don't.
- **Sign-in** (`provider.signIn`, `sign-in.js`): Quick Connect when the server reports it on (`startQuickConnect` returns a code and an attempt id; Jellyfin's secret stays on the server side; `poll`, then `finish` once; attempts end after 9 minutes), otherwise `password(username, password)`, sent once to that server and never stored, logged or retried (Jellyfin disables a user after too many wrong passwords). Answers from another server, disabled users and unreadable answers are refused. The person's token is stored encrypted in `credentials` under `(jellyfin:<serverId>, userId)`. Every sign-in uses one device id per server address; signing in again replaces the person's earlier token.
- **Browser entry and Account linking:** Jellyfin sources named by `access.source_members` offer browser sign-in, and sources with `access.source_members` or `reporting_watch_state` appear in the Account dialog for linking, reconnecting, self-merging, and unlinking alongside Discord and Plex. Quick Connect uses an expiring, single-use HTTP-only browser cookie bound to the link attempt. Where Quick Connect is disabled, the browser sends a username and password over the uburoom origin and uburoom forwards them to the selected source. Entry still requires a qualifying rule. A viewer signed in through Jellyfin can use room invites with the same membership rules as other admitted viewers.
- **Membership** (`provider.members(identity)`): resolves `true` when the user exists and is enabled on this server (checked with the source's API key) and, if uburoom holds their token, it still works. It throws `noServerAccess` for another server, a removed or a disabled user, `revoked` when their own token answers 401, and otherwise an unflagged error: no answer, which is never a denial. Concurrent checks for one identity share an answer.
- **Watch sync** (`provider.reporting`, `reporting.js`): with the viewer's opt-in (`plexWatchState`, the per-viewer watch-state switch) and the source's `reporting_watch_state`, playback start, progress and stop go to `/Sessions/Playing*` and a finished video to `/UserPlayedItems`, all with the viewer's own token. Jellyfin keeps resume points from those reports, so there is no activity-only mode: without the opt-in nothing is sent. A 401 ends the occurrence. Plex and Jellyfin share one linked-account reporter (`server/sources/linked-reporting.js`); each type supplies its identity, personal client and report format.
- **Setup** (`connect`, `connect.js`): LAN discovery (UDP 7359; answers are hints, and broadcast doesn't leave a container's bridge network), `publicInfo(url)` from `/System/Info/Public`, `adminSignIn` (administrators only, on a separate setup device id so it never ends the person's own Jellyfin sessions), `createApiKey` (creates an `uburoom` key, reads it back, then signs the administrator's token out) and `listUsers`.

## Provider directory and member search

Discord is the only external directory. `directory.expose_discord_members` defaults to `true`. Previously authenticated users remain searchable locally when Discord discovery is off. Discovery grants no access.

The bot lists eligible servers on ready shards, excludes bots, deduplicates accounts and bounds pagination. It requests member and presence intents when application flags permit.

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

Set `operator.identities` in private YAML and restart. Allowed forms are `discord:<id>`, `plex:<id>`, `local:<subject>` and `jellyfin:<server id>:<user id>`. Only a verified match on the authenticated account grants operator authority. Room roles, names, pending assignments, the Discord owner and a Plex token owner confer no implicit operator rights. Operators still need admission and room permissions.

[isServerOperator](../server/operator-policy.js) checks current verified identities for the canonical UUID. Recheck after awaited work. Unlinking the last matching identity removes operator access. The browser Account dialog shows **Server settings** using `serverOperator`, independent of Admin mode. Activity omits the control.

`GET /api/operator/settings` returns [running settings](../server/operator-settings.js) with `source: 'running'`. Missing sessions receive 401 and nonoperators receive 403. The response includes configured source IDs, Discord destinations and exclusions, policies and limits. It excludes credentials, passwords and filesystem paths.

`GET /api/operator/settings/saved` returns saved editable values and the file revision. `POST` accepts `{revision, changes}` with the operator session, origin and CSRF proof. The startup-selected path is fixed. The [config editor](../server/config-editor.js) validates the complete file, preserving comments and unrelated values where possible. The write-only `secrets.server_password` is cleared when password entry is disabled.

Stale revisions return `409 CONFIG_CONFLICT`. Authority is rechecked after queueing and immediately before replacement. Success returns `{ok: true, restartRequired: true}`. The audit event records the actor UUID and setting names separately from the file write. A crash can leave a missing event. Audit failure after saving returns `503` with `saved: true` and `restartRequired: true`.

**Save** submits changed fields. **Cancel** discards the draft. Escape and backdrop dismissal preserve unsaved edits. On conflict, **Review latest** asks which overlapping values to keep. A saved change with unconfirmed auditing shows a warning. Apply changes with the restart button when available or the usual launcher.

Saves run one at a time and retain verified, private `.uburoom-config-*/original.yaml` backups beside the config. Treat these as secret even after a failed save. Linked configs are refused. Staged bytes, original content, metadata and access rules are checked before same-filesystem replacement. Windows freezes inherited access rules. Unix preserves ownership and restricts permissions to the owner’s previous read/write bits. External edits can race the final rename. There is no delete/copy fallback or guarantee against power loss. Restoring YAML cannot restore deleted data.

### Administration boundaries and configuration safety

- `config.yaml` is authoritative. **Access & Discord** includes directory visibility, room guests and Discord destinations. **Rooms**, **Downloads** and **Transcoding** edit selected settings, including the prepared download directory. Use **Sources** for source connections and library paths. Set operator identities and room cleanup limits directly in YAML.
- Saving settings does not restart the server or change provider registration.
- Admin mode gives room management authority only. Host and admin roles leave media access unchanged.
- Losing admission invalidates media and caption grants, including subtitle windows. Already-issued direct Plex URLs remain subject to PMS enforcement. [Delivery limits](self-hosting.md#delivery)

## Account linking and unlinking safety

Before removing a Jellyfin source that provides operator sign-in, verify another sign-in in a private browser window and open Server settings there. If removal was saved and access is lost after restart, stop uburoom, restore the pre-removal `original.yaml` identified in the Sources panel to the active config path, keeping its private permissions, then restart. Back up the current config first and review any edits made since removal. Restoring the pre-removal config restores the source and its `access.source_members` entry. Keep the existing database and credential key.

Provider removal requires another verified, enabled, currently eligible sign-in method (via `Admission.wouldAdmitWithout`); Plex and Jellyfin also require a stored credential, and removing a linked Jellyfin account requires leaving another usable admission path. A configured operator identity does not enable a disabled provider. The configured Discord owner can retain Discord through the existing owner-only sign-in when ordinary Discord is disabled; removal still checks current Discord eligibility.

Link/reconnect, unlink, merge and assignment advance account revisions and invalidate previous browser sessions, Activity bearer tokens and media/caption grants for affected accounts. Active viewers are removed and their sockets closed. Successful self-service mutations issue a replacement browser session; Activity must authenticate again. Logout affects only the selected browser session and its viewers, preserving provider links and independently authenticated sessions. Merge and assignment require the affected accounts to leave active rooms and recheck current login, authority, revisions and participation after awaited work.

Callback and preview proofs expire, bind to their originating browser/account and reject replay, conflicts and stale revisions. Manual provider assignments are not verified identities.

## Backup and state retention

To keep accounts, room assignments, linked sign-ins, and watch history when you move a server, restore the account database together with its original encryption key and configuration. The [backup and upgrade guide](upgrading.md#retaining-state) covers the Backup button, manual copies, and restoring on a clean installation.

## Discord Activity and browser handoff

Launching a Discord Activity uses the Embedded App SDK for OAuth. The server verifies the account, Activity instance and voice channel, then issues a one-hour viewing lease in memory.

- **Renewal.** Before expiry, the same Activity bearer can call `/api/watch/activity-renew`. The server reuses the original Discord access proof, rechecks the profile, instance, membership, canonical account and admission, and extends the lease for another hour. The viewer, bearer, control socket and media grants stay unchanged. No new SDK authorization is needed.
- **Sign-in.** Expired or revoked Discord authorization, an account change or confirmed departure requires a new Activity sign-in. After a temporary provider failure the existing lease stays valid and the client retries before expiry.
- **Scope.** The server persists no Discord refresh token or Activity credential. Browser handoffs get a separate, time-limited login that cannot renew. Rich Presence consent is independent of viewing renewal.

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

The tiers are `operator`, `admins` and `members`, in descending order. Admins include the verified Discord owner and accounts selected by `rooms.admin_identities`, `rooms.admin_discord_ids`, `rooms.admin_plex_ids` or `rooms.admin_discord_role_ids`. A Discord role needs current membership. Tiers govern guest passes, scheduling, room creation and uploads. Room administration still requires explicit Admin mode. [Room policy](../server/room-policy.js) · [Default room leadership](self-hosting.md#rooms-and-retention)

### Room invite architecture

Each room has one invite code, two six-letter words such as `ubumfa-ogdave`. Share `/join/<code>` or type the code in any case with or without a separator. The default room shares the server address while guests are off. Hosts and active admins can replace the code. A watch night can add `?n=…` to identify the night without changing access.

Chat apps can cache [invite previews](../server/http/watch/invites.js). When browser access requires sign-in or the service is Activity-only, the preview gives the room name. Open guest invites can show public title and artwork details. Mystery titles stay hidden until they start.

- Someone the server already admits who uses the invite enters the room. If the room is private, they are added to its invited list (`watch_room_invites`) and retain access until revoked. A reroll revokes nobody.
- **Allow guests** is configured per room, defaulting on for new rooms when `guests.default_allow` is true (default true). Turning it on or off requires `guests.enabled`, the `guests.issuers` tier, and hosting the room (Admin mode always counts). While enabled, the invite admits people the server would not otherwise admit: unverified guests with a typed name, or signed-in visitors from outside, up to `guests.max_per_room`. Guest access lasts `guests.session_hours` and is bound to the browser session (`login.guestRoom`), never to a room role. Turning it off prevents new guests; current guests remain.
- **Explicit revocations and blocks:**
  - A browser holds one room's guest pass at a time. Entering another room as a guest ends the first pass and disconnects its viewers.
  - Kicking a guest terminates their guest session immediately (`endGuestSessions`) and blocks both their account and browser marker (`__Host-uburoom_device`) from the invite via `watch_room_invite_blocks`.
  - Kicking an invited member of a private room revokes their invite (`DELETE FROM watch_room_invites`) and blocks their account in `watch_room_invite_blocks`.
  - Revoking via Room settings → Viewers applies the same revocation and block for an offline user.
  - Remove all guests terminates every guest session in the room and rerolls the invite code.
  - Blocks in `watch_room_invite_blocks` expire when the room invite code is rerolled. All removals emit the kick notice, terminate the session, and close the socket.
- A room guest pass is scoped to its room. It cannot grant hosting, Admin mode, invite management or room creation, even with **Everyone is host** enabled. Private rooms admit creators, hosts, invited members and current guests. The creator, an assigned host or someone in Admin mode can reopen a retained room.
- Guests entering by name cannot use the name of a signed-in person present. Their accounts and server-password guest accounts (`users.guest = 1`) cannot link providers and are excluded from host search and Plex reporting. Signing in creates or resumes a separate account. The server checks for unused guest accounts and their local history once a minute.
- Invite attempts are rate-limited by IP. Codes can appear in request logs. Treat the link as shareable access within the room’s current guest policy.
