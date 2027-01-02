# Accounts, guests, and access

As the operator, open **Server settings** beside Account in the browser header. Choose shared libraries under **Sources** and who may join under **Access & Discord**. Review **Who can watch what** before saving. **Everyone admitted can watch every shared library across sources**, even if their personal Plex or Jellyfin account sees less. Restart to apply config changes.

| Who can join? | What to enable |
| --- | --- |
| A friend for one room | [Room guests](self-hosting.md#room-invites-and-guests) on the server and **Allow guests** in that room. Send an invite. |
| A returning viewer | [Local accounts](#local-accounts). Send a one-time password link privately. |
| Plex or Jellyfin members | Membership for the selected source. Members sign in with that service. |
| Discord members | [Discord](self-hosting.md#discord-optional) membership. Choose which of the bot’s servers count. |
| Anyone with a shared password | Server-wide password entry. Changing the password signs those guests out. |

### What happens when I share a private room?

The room remembers members who use the invite. Others need guest access. Turning off **Allow guests** stops new guests. **Remove all guests** also ends existing passes and replaces the code. Replacing the code alone leaves current viewers in place. [Invite access and revocation](#room-invite-architecture)

### Who can change things?

[Room permissions](rooms-and-queues.md#roles-and-permissions) govern playback, queues and viewers. [Server operators](#configuration-and-administration) manage the installation.

## Authorization contract

Each browser or device must qualify separately.

| Layer | Authority |
| --- | --- |
| [Identity](../server/identity/) | A canonical account UUID and verified provider identities. Sign in through Discord, Plex, an eligible Jellyfin server or a local account. |
| [Admission](../server/admission/) | Any one [entry rule](media-sources.md#admission) suffices. A guest invite can admit someone to its room alone. Discord Activity also verifies the instance and voice channel. |
| Media | Each source provides access to its shared libraries. [Plex auto delivery](self-hosting.md#delivery) uses a dedicated account. No personal library or item grants. [Downloads](downloads.md#configuration) have separate rules. |
| Room roles | Viewer, host, creator and explicit Admin mode affect room controls only. |
| Server operator | A verified identity listed in YAML. Room roles and admission are separate. |
| Reporting | Personal Plex or Jellyfin reporting requires the viewer’s own credentials. |

Browser logins keep an encrypted record of the last membership confirmation across reconnects and restarts. Account, identity or rule changes force a fresh check. Password guests need the current password revision sealed with the credential key. Activity and guest passes have separate scopes and expiry.

- **Membership changes.** Connected viewers are checked every 30 minutes. Idle browsers resume checks on return. Identical checks share a lookup and playback continues while it runs. Discord roles for Admin mode still need recent verification.
- **Revocation.** Once confirmed, a denial takes effect immediately unless another rule admits the viewer. Losing admission invalidates media and caption grants. Plex controls any direct URLs already issued.
- **Outages.** An unavailable provider cannot admit a new viewer or prove someone lost access. uburoom retries after 30 seconds while the viewer is active. After **12 hours from the last confirmation**, they need a fresh one. Restarts never extend this deadline.

Recheck authority before and after asynchronous work on sockets, catalogs, artwork, captions, queues and media.

## Accounts, names and identity

Each account has one UUID. Refreshing credentials or linking and unlinking providers preserves it. A verified merge keeps the surviving account’s display name. Renaming leaves sessions intact.

Names are trimmed, normalized plain text (1–80 Unicode characters, no control or invisible characters). Duplicate names show a short account ID in searches and lists. Neither names nor emails prove identity.

Discovery creates no accounts. `signedInAt: null` marks a never-authenticated account, including an assigned placeholder. A zero timestamp means a historical sign-in time is unknown.

## Local accounts

In **Server settings → Accounts**, create the account and send the one-time password link privately. Keep **Local accounts** enabled for sign-in. Each identity has a permanent random subject independent of its username. A local [first-run operator](first-run-setup.md#2-your-account) sets a password directly.

- **Username.** Use 1–32 ASCII letters, digits, dots, dashes or underscores. Start and end with a letter or digit. uburoom trims the name and lowercases it.
- **Password.** Use 10–1024 characters. The [account service](../server/identity/accounts.js) stores a salted scrypt hash. Unknown, disabled and passwordless accounts get the same check and error as a wrong password.
- **Recovery.** Choose **New link** to replace a lost or expired link. Only the latest works, once, for 72 hours. The current password keeps working until the new one is set. That ends previous sessions and signs the browser in. Only the link hash is stored. The page strips the secret fragment from the URL.
- **Rate limits.** Five failed attempts per username or 20 per address within 15 minutes block sign-in until the window ends, even with the right password. Invalid link tokens count against the address.
- **Disable.** This invalidates links and verification, ends browser sessions and disconnects the account from rooms. Re-enable it before issuing another link. Verification resumes with a stored password.

The operator API at `/api/operator/accounts` rechecks operator authority after awaited work and protects writes with origin and CSRF checks. Only the issuing response contains a link. Audit records include actor, action, subject and username.

## Jellyfin identities, membership and watch sync

Use `access.source_members` to offer browser sign-in. That setting or `reporting_watch_state` also makes the source available for [linking](#account-linking-and-unlinking-safety). The [Jellyfin provider](../server/sources/jellyfin/) pairs the pinned server ID with the user ID. Renames leave this identity intact.

- **Sign-in.** Quick Connect uses a single-use cookie tied to the attempt and keeps the secret on the server. Attempts expire after nine minutes. Otherwise uburoom forwards the password once without logging, saving or retrying it. A new sign-in replaces the previous encrypted token for that server.
- **Membership.** The source key checks that the user exists and is enabled on the pinned server. A stored personal token must also work. A removed or disabled user, mismatched server or revoked token fails the check. An outage leaves membership unknown.
- **Progress.** With viewer opt-in and `reporting_watch_state`, uburoom reports playback, progress, stops and completion using the viewer’s token. Jellyfin stores resume points, so without opt-in it receives no reports. A 401 ends reporting for this occurrence.

[Source setup](self-hosting.md#managing-sources-in-server-settings) uses a separate administrator session to create the source key. If Docker discovery misses your server, enter its address manually.

## Provider directory and member search

Discord is the only external directory. Discovery defaults to on. Set `directory.expose_discord_members: false` to hide new discoveries. Previously signed-in accounts remain searchable locally, even during outages. The bot searches eligible servers, excluding bots and duplicate identities. Discovery never grants access.

Room searches return up to 20 results, limited to 120 requests per minute. They check authority before and after provider work and omit credentials, email and full profiles. Stale room edits fail with 409.

Results prioritize viewers in this room, then others connected to uburoom, then previous users, then new Discord members. Within the last two groups, known presence comes first, then names alphabetically. Unknown presence does not mean offline.

### Pending host assignments

Known accounts receive host status by UUID. Others get a durable grant for the exact provider and subject. On verified sign-in, uburoom atomically converts that grant to a host assignment. Turning off discovery leaves pending grants visible and valid.

## Configuration and administration

Set `operator.identities` in private YAML and restart. Allowed forms are `discord:<id>`, `plex:<id>`, `local:<subject>` and `jellyfin:<server id>:<user id>`. Only a verified match on the authenticated account grants operator authority. Room roles, names, pending assignments, the Discord owner and a Plex token owner confer no implicit operator rights. Operators still need admission and room permissions.

[Operator checks](../server/operator-policy.js) use current verified identities and run again after awaited work. Unlinking the last match removes operator access. Discord Activity omits Server settings.

### Administration boundaries and configuration safety

- **Save** writes changes to the selected `config.yaml`. **Discard** restores saved values in place. On conflict, use **Review latest settings** to resolve overlapping edits. Restart to apply changes. Provider registration stays separate.
- **Protect backups.** Every save can leave a private `.uburoom-config-*/original.yaml` beside the config, even after a failure. Restrict access. Restoring YAML cannot recover deleted data.
- **Avoid concurrent edits.** The [editor](../server/config-editor.js) serializes saves, validates the full file, rejects linked configs and checks content, ownership and permissions before replacement. Replacement stays on one filesystem. Windows freezes inherited access rules. Unix preserves ownership and limits permissions to the owner’s previous read and write bits. External edits can still race the rename. Disabling password entry clears the write-only `secrets.server_password`.
- **Distinguish running from saved.** [Running settings](../server/operator-settings.js) exclude credentials, passwords and filesystem paths. Writes to `/api/operator/settings/saved` require an operator session, origin, CSRF proof and current revision. Recheck authority after queuing and before replacement. A stale revision returns `409 CONFIG_CONFLICT`. Auditing happens separately. A 503 with `saved: true` means the file changed but auditing failed.

## Account linking and unlinking safety

Before removing a Jellyfin sign-in source, sign in another way in a private window and confirm **Server settings** opens. If locked out after restart, stop uburoom. Back up the current YAML, review subsequent edits, then restore the pre-removal `original.yaml` identified in Sources with its private permissions. Restart with the same database and key. This restores the source and its membership rule.

Unlinking requires another verified, enabled and currently eligible sign-in. Plex and Jellyfin need a stored credential. An operator identity cannot enable a disabled provider. The configured Discord owner retains a separate owner-only sign-in route.

Linking, reconnecting, unlinking, merging or assigning identities invalidates old browser sessions, Activity tokens and media grants for affected accounts. Viewers disconnect. Self-service changes issue a replacement browser session. Activity must authenticate again. Signing out affects only that browser session and its viewers.

Merge and assignment require both accounts to leave active rooms. Recheck login, authority, revisions and participation after waits. Callback and preview proofs expire, bind to the browser and account and reject replay or conflicts. Manual assignments alone never verify identities.

## Backup and state retention

To keep accounts, room assignments, linked sign-ins, and watch history when you move a server, restore the account database together with its original encryption key and configuration. The [backup and upgrade guide](upgrading.md#retaining-state) covers the Backup button, manual copies, and restoring on a clean installation.

## Discord Activity and browser handoff

Discord Activity uses SDK OAuth. The server verifies the account, Activity instance and voice channel before granting a one-hour in-memory lease.

- Renew via `/api/watch/activity-renew` with the same bearer before expiry. The server rechecks the Discord proof, profile, instance, membership, account and admission. Success extends the lease an hour without replacing the viewer, socket, bearer or media grants.
- A temporary failure allows retries until expiry. Expired or revoked authorization, an account change or confirmed departure requires a new sign-in. The server persists no refresh token or Activity credential.
- Browser handoff uses one expiring, single-use proof bound to the source grant and browser. Confirm account mismatches. Recheck browser admission separately. The browser login cannot renew. Activity-only servers allow account management in the browser but restrict playback to Activity.

Rich Presence requires separate consent. Discord context cannot silently link accounts, enable disabled providers or grant access. Any Plex association needs fresh Plex proof for that exact attempt.

## Plex activity and viewer attribution

[Plex reporting](../server/sources/plex/reporting.js) defaults to activity only for eligible linked viewers. Omitting `duration` from `/:/timeline` shows activity without writing personal progress. Personal watch-state sync needs viewer opt-in and source permission. Viewers without Plex sign-in have local history only.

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

- Separate each viewer’s timeline session from the encoder job. Sending a stop for the shared transcode ID could end playback for everyone. Never substitute source or owner credentials.
- Use accepted decoded observations from the correct viewer and stream. Keep one occurrence per tab, room, verified Plex subject, server and version-qualified video occurrence. Quality, track or delivery changes and fresh observations keep it. New tabs, explicit leave and rejoin, or a new occurrence start separate reports.
- A same-tab reconnect can resume within the saved grace period (normally 60 seconds). While suspended, report only `buffering` at the last accepted position, at most every ten seconds after suspension. Omit duration even with personal sync. Give no credit for the gap. A fresh accepted observation resumes reporting.
- Check login and media authority independently of socket liveness. Expiry, opt-out, completion, logout, account change, access loss or room closure end continuity, including suspended reports. Reject stale attachment results. Finish terminal dispatch before replacement.
- Viewer address forwarding remains deferred. Plex could classify streams as remote and apply bandwidth, stream or conversion limits.

## Room invites and guests

Configuration options for invites and guests are in [self-hosting](self-hosting.md#room-invites-and-guests).

### Server tiers

The tiers are `operator`, `admins` and `members`, in descending order. Admins include the verified Discord owner and accounts selected by `rooms.admin_identities`, `rooms.admin_discord_ids`, `rooms.admin_plex_ids` or `rooms.admin_discord_role_ids`. A Discord role needs current membership. Tiers govern guest passes, scheduling, room creation and uploads. Room administration still requires explicit Admin mode. [Room policy](../server/room-policy.js) · [Default room leadership](self-hosting.md#rooms-and-retention)

### Room invite architecture

Each room has one code made of two six-letter words. Share `/join/<code>` or enter the code in either case, with or without a separator. A watch night’s `?n=…` selects the night without changing access. Attempts are rate-limited by IP. Codes can appear in logs.

Chat apps can cache [previews](../server/http/watch/invites.js), including private room names. Open guest invites can also show artwork and titles. Mystery titles stay hidden until they start.

| Action | Effect |
| --- | --- |
| A member enters a private room by invite | The room remembers the member until revoked, even after a code change. |
| A host enables guests | Requires `guests.enabled` and the issuer tier. Admin mode counts as hosting. Visitors may enter by name or sign in as required, up to the guest limit. |
| A guest enters another room as a guest | The first pass ends and its viewers disconnect. Each browser holds one room pass at a time. |
| Remove a guest | End the guest session immediately and block the account and browser marker. |
| Remove an invited private-room member | Revoke their invitation and block the account. Offline revocation in **Room settings → Viewers** has the same effect. |
| Replace the code as host or active admin | Lift invite blocks. Current viewers and existing passes remain. |
| **Remove all guests** | End all guest passes for this room and replace the code. |

Removing a viewer sends a notice and closes their connection. Guest passes expire after `guests.session_hours`. They cannot grant hosting, Admin mode, invite management, room creation or downloads, even with **Everyone is host**. Private rooms admit creators, hosts, invited members and current guests. Creators, assigned hosts and active admins can reopen retained rooms.

Name-only guests cannot use a signed-in viewer’s name in the room. Their accounts and server-password guest accounts cannot link providers and are excluded from host search and Plex reporting. Signing in uses a separate account. The server checks for unused guest accounts and their local history once a minute.
