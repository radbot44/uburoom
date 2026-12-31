# Room connection protocol

A client holds one WebSocket to `/watch-socket` per tab or app window. Everything about rooms travels on it as JSON messages with a `type`. The message shapes and their validators live in [`shared/wire-protocol.mjs`](../shared/wire-protocol.mjs); the server, the browser and the test harnesses load that file, and other clients (such as `plezy-uburoom`) mirror it.

Protocol version: **4**. Earlier protocol versions are no longer spoken.

## Connecting

1. Open `wss://<origin>/watch-socket` with `Origin: <server.public_url>`. A browser's sign-in cookie rides on the upgrade.
2. Send `hello` within five seconds:

   ```json
   { "type": "hello", "protocol": 4, "token": "<64 hex, for bearer sign-in>", "csrf": "<for cookie sign-in>" }
   ```

3. The server answers `welcome`:

   ```json
   { "type": "welcome", "protocol": 4, "connectionId": 7, "resyncMs": 20000 }
   ```

A client that states another version, or sends anything other than `hello` first, gets `{ "type": "error", "code": "protocol", "status": 426, "message": "…", "supported": [4] }` and the socket closes with code 4010. Show the message and stop reconnecting: only updating the client helps.

Sending `hello` again on an open connection renews its sign-in (for example with a renewed bearer token).

Close codes: 4002 malformed message, 4003 sign-in missing, failed or revoked, 4008 too many messages, 4009 answer too large, 4010 protocol mismatch, 4029 server full.

## Requests

A request carries an `id` the client chooses (a non-negative integer, unique among its requests in flight; at most eight in flight). The server answers each with exactly one of:

```json
{ "type": "ack", "id": 12, "value": { } }
{ "type": "error", "id": 12, "code": "refused", "status": 409, "message": "Room changed or command expired; retry manually" }
```

`status` follows HTTP meanings (400 invalid, 403 not allowed, 404 unknown, 409 conflict or stale, 429 too many, 503 unavailable). `code` is `refused` for a refusal by the server's rules and `invalid` for a malformed request. A refusal with `"reconnect": "plex"` means the person's own Plex sign-in has expired, was revoked (a Plex password change signs out every device) or is missing; offer to sign in to Plex again rather than retrying. A request may carry `timeoutMs`; `{ "type": "cancel", "id": 12 }` abandons one. Requests are never replayed: after a reconnect, read state before retrying a change.

| Type | Fields | Answer |
| --- | --- | --- |
| `join` | `roomId`, `viewerId`, optional `preferences` | Both view lanes (below), `timing`, and the initial `journal` snapshot |
| `leave` | `roomId`, `viewerId` | `{ ok: true }` |
| `command` | `roomId`, `viewerId?`, `epoch`, `expiresAt`, `command: { action, args? }` | The command's outcome: `{ status: "applied" \| …, message? }` |
| `ready` | `roomId`, `viewerId`, `mediaVersion`, `ready`, `readinessVersion`, optional `blocker` | `{ ok: true }` |
| `observe` | `roomId`, `viewerId`, `observation: { … }` | The credit the observation earned |
| `call` | `op`, `roomId?`, `args?` | Depends on `op` |
| `resync` | none | `{ serverNow }` after both selected-room lanes were sent again, or a correlated error if that snapshot could not be sent. The lobby refresh runs independently, including with no selected room. |

Media catalog reads use the signed-in account. The server applies the invite's room grant for a guest. `library.room` takes `args.room`, up to 32 `[serverId, mediaId]` pairs in `args.items`, and optionally `args.includeContinue`. It checks room access and returns room progress separately from the catalog. With `includeContinue`, it also returns the authorized titles for Continue in this room.

For cross-library `library.browse` searches, send the returned `continuation` with the same query and the next result offset (`nextOffset` when present, otherwise the response's `offset`). A response can have no items and still have a continuation while the server gathers the bounded set of candidates. Pages are ordered across that set. `partial` identifies sources or libraries that failed, and `limited` indicates discovery is still in progress or reached a search bound. Continuations expire and belong to the requesting account and query.

`viewerId` is a UUID the client makes for its tab and keeps across reconnects. `join` is the only way into a room: it admits the tab, or renews the tab that is already in. After a reconnect a client joins again with the same `viewerId`.

Each connection holds one joined room/viewer pair. A successful join to another room or viewer ID releases its preceding viewer. Failed or canceled joins remove their provisional viewer, preparation retries and readiness participation; an older abandoned join cannot detach a newer successful attachment of the same viewer. Successfully joined viewers retain the ordinary reconnect grace after an unexpected connection loss. This includes a client heartbeat timeout (4000) or a service restart (1012). The same authenticated tab can rejoin within the 10-second presence deadline and keep its stream. An intentional exit, authorization or protocol closure, server shutdown or backpressure disconnect still releases the viewer immediately.

`preferences` (all optional): `quality`, `delivery` (`auto` or `local`), `clientRemux` (boolean), `subtitles` (`browser`), `codecs`, `volume`, `muted`, `plexReporting`, `plexWatchState`, `subtitlePreference`, `subtitleMode`, `audioPreference`.

A tab reporting `ready: false` may include `blocker: { id, streamVersion, reason }`. The reason is `preparing` or `timing`. The server accepts the detail from the tab's current socket for the active readiness ID and stream, and sends it to people who can choose how playback continues. The reason is advisory.

`room.sync` reads the live room's in-memory sync history for the current video. It requires the room settings capability and accepts `minutes` of 1, 5, or 15. A null offset or spread means the server lacked reliable timing for that sample.

A `command` comes from the [shared command table](../shared/room-protocol.mjs). Capture the room lane's opaque `epoch` when the user acts and send it unchanged with an `expiresAt` in server time. The epoch changes on every load, replay and unload, as well as on changes to room authority. A seek, play, pause, toggle, next, previous, readiness decision or autoplay cancellation can only affect the occurrence the user saw. A stale control is refused even if its deadline has time left. Never retry it against the next title.

Changing titles alone leaves room settings and queue edits valid. The epoch returned by `room.settings` is for room management only. Use the playback view's epoch for controls and observations.

For Play next from Media, send `queue.add` with `playNext: true` and `expectedRevision`. This requires both `addQueue` and `editQueue` and an existing upcoming entry. The server inserts at rank zero in one revision. To undo, remove the returned `added.id` with role `upcoming`. For an existing entry moved with `queue.move`, use `queue.undoEdit` when `undoable` is true. Both undo commands use the successful edit’s returned `queueRevision` as `expectedRevision`.

For a live room, `queue.shuffle` returns `undoable: true` when the order changes. Send `queue.undoShuffle` with its returned `queueRevision` as `expectedRevision`. The same editor, permission, epoch and revision checks apply as for Undo removal. The server retains only the previous sequence of occurrence IDs. Clients never supply a replacement order.

For titles outside the loaded queue page, `room.queue` with `rankFor: {serverId, mediaId}` returns the first zero-based pending rank and current queue revision. Missing or hidden titles return a null rank.

**Watch nights.** Room state carries `nights`, in date order: `key`, `title`, `start`, `end`, `eventVersion`, `count`, `runtime` in minutes, `canManage` and `canEdit`, with `mystery` and `hidden` for a Mystery night. It includes a night whose time passed without a start. `queueSeconds` is how long the queue ahead of it runs. A night's videos are not queue entries: read them with `room.queue` and `eventKey`, which returns `items`, `total` and `queueRevision`, and `mystery` in place of items the viewer may not see. The night's hosts change them with `queue.add`, `queue.playNow` (puts it first), `queue.bulk`, `queue.suggestion.accept`, `queue.move` and `queue.remove`; the ones that add take `eventKey`. Every such change also raises the room's `queueRevision`.

`room.event.start` takes `eventKey`, `eventVersion` and `when`: `next` starts the night when the current video ends, `now` puts that video back in the queue at its position. With `paused: true` and nothing on, the first video loads and waits for Play. It works at any time while the room is open, and ends another night still on. `room.event.release` moves the videos of a night that never started to the end of the queue and removes the night. `room.event.edit` with `seed` (up to 20 titles, as in `events.schedule`) appends to the night's lineup and requires `expectedQueueRevision`. `room.event.cancel` deletes the lineup too, so it needs the `eventVersion` and `lineupVersion` its host was shown; a night changed since answers 409.

With `when: next`, the night is on and its showtime posts go out at once, while its first video waits. Its end moves so that it runs its whole length from that first video. A voice channel holds one night at a time: starting a second there answers 409.

Live room editors can reverse a move, a bulk append, a queue or history clear, a history removal or a current video removal with `queue.undoEdit` when the result includes `undoable: true`. Use the returned `queueRevision` as `expectedRevision`. The server keeps one short-lived record per room and verifies its editor, epoch, revision and permissions. A restored current video also requires media selection permission and starts paused. The server records the exact occurrence and previous rank of a move. A client that issues another `queue.move` to restore the rank records a second move in Activity. Regular additions use `queue.remove` with the exact occurrence ID and revision.

For an upcoming entry, `queue.remove` with `role: "upcoming"` may return `undoable: true`. Offer Undo for five seconds. Send `queue.undoRemove` with the same `entryId` and the removal’s returned `queueRevision` as `expectedRevision`. Only the original editor can restore the latest removal in that live room and epoch, with current edit permission. The queue revision is what makes an undo valid: any queue change, including a successful undo, invalidates it, while an undo that fails without changing the queue can be sent again. The five seconds belong to the client’s offer; the server keeps the occurrence in memory for up to a minute only to free it.

`call` covers what is neither a room command nor room state. `op` is one of the names in `CALLS`: `me`, `profile.rename`, `admin.mode`, `library.browse`, `library.item`, `library.availability`, `library.filters`, `library.shelves`, `playback.history`, `rooms.list`, `rooms.saved`, `rooms.old`, `rooms.tidy`, `rooms.create`, `discord.targets`, `activity.resolve`, `events.list`, `events.schedule`, `events.people`, and for one room (`roomId` required) `room.reopen`, `room.close`, `room.people`, `room.settings`, `room.settings.edit`, `room.events`, `room.events.command`, `room.event.start`, `room.staged`, `room.share`, `room.share.command`, `room.queue`, `room.queue.command`, `room.history`, `room.history.command`, `room.check`, `room.delivery`.

`discord.targets` returns the actor's authorized Discord event and text-channel destinations (`external`, `voice`, `text`, plus legacy flag) after verifying guild membership for non-privileged callers. `activity.resolve` resolves verified Discord Activity entry targets (`join`, `lounge`, `choose`, or `lobby`) using `args.guildId` and optional `args.channelId` after verifying guild membership. `events.schedule` needs a UUID `requestId` from the client, kept while the request is unchanged: a retry with it returns the first answer (for 24 hours), and the same ID with different data is refused. `room` is `new` or a room ID; `seed` is a list of up to 20 titles for the lineup: each is a `{ serverId, mediaId }` movie or episode, or (with `type` `show` or `season` and optional `includeSpecials`) every episode of a show or season, which the server describes itself. Scheduling needs no queue revision, since it makes a new lineup. A start that has passed is refused only when no night answers to the request, so a retry of a night starting now still finds it. `mystery` marks a Mystery night; structured `discord` (`{ kind: 'none' | 'external' | 'voice', guildId?, channelId? }`) and optional `cardTarget` (`{ guildId, channelId }`) choose an authorized guild event target and optional showtime room card (legacy `postToDiscord` remains accepted for single-channel setups). Only a new room takes `allowGuests` and `hosts` (at most 10, each `{ userId }` or `{ provider: 'discord', subject }`). `events.people` searches people to add as hosts (`args.q`), for people who may schedule. `room.reopen` takes optional `args.eventKey` and `args.eventVersion` to open the room for that qualifying night (within the showtime window), activate any pending Mystery/showtime card, and transition its Discord event; `room.event.start` binds a qualifying night to an already-open room and applies the same activation. `room.close` accepts optional `completeEvent`, `eventKey`, and `eventVersion` to mark only that active watch night complete without cancelling later nights. `room.share.command` accepts optional `guildId` and `channelId` alongside `action` (`publish` / `republish` / `move` / `unpublish`). `room.staged` reads a closed room's lounge: the selected night (optional `eventKey`, or `code` from a link's `?n=`, which adds `linked: true` when it matched; otherwise the night underway, the next one, then one that never started), up to 51 lineup entries with `queueRevision`, pending `suggestions`, `mystery` (`active`, `room`, `hidden`), and `capabilities` (`stage`, `open`, `schedule`, `suggest`, `curate`). For a viewer the lineup is hidden from, `lineup.items` holds only a title that has shown and `lineup.mystery` is `{ count, runtime }` (minutes) for the rest. A room's state carries `night` (the night it was opened for, or `null`), `qualifyingNights` (nights within the showtime window), and `mystery`: `{ curator: true }` for its curators, `{ count, runtime, current }` for everyone else, `null` without Mystery. Hidden queue entries arrive as `{ hidden: true, title: 'Mystery title' }`, with no media ID or artwork, and queue and history pages leave them out. With `watch: true` the connection is told of that room's changes (below) until it joins a room, reconnects or sends `watch: false`.

Two messages have no answer of their own: `clock` (the server replies with a `clock` message carrying the same `id`, `serverNow` and `timing`) and `quality` (a tab's sync-quality report).

## State: four lanes, pushed on change (and a lounge)

The server sends state without being asked, and only when it changed.

A successful command can produce a viewer update without a room update. For example, a volume adjustment normally reaches only its tab. If the same step settles a scheduled pause, everyone also receives the room update. Clients should use the acknowledgement to identify command completion and retain the most recent compatible state from each lane.

| Message | Carries | Sent when |
| --- | --- | --- |
| `room` | `roomId`, `viewerId`, `version`, `state`: the room as this tab may see it (timeline, media, queue summary, participants, permissions, live `activities`) | The room changed |
| `viewer` | `roomId`, `viewerId`, `version`, `state`: this tab's own stream, tracks and settings, with `mediaVersion` | This tab's stream or settings changed, or the room's video did |
| `journal` | `roomId`, `journalId`, `full`, `head`, `entries`, `removed`: audience-filtered room activity (capped at 500) and removed sequence numbers | On updates or when the subscriber needs a fresh snapshot |
| `lobby` | `version`, `identity`, `rooms`, optional `events` (the Upcoming list, as `events.list` returns it) | The room list, a watch night or the person's standing changed, or a room this tab is not in played, paused or skipped |
| `staged` | `roomId`, `view` (as `room.staged` returns it) or `view: null` with `error` | A watched lounge's room, night or lineup changed; `null` ends the watch |

Participant toasts derive from live journal appends, and live room tools use `room.activities`. Protocol 4 includes the initial journal snapshot in the join acknowledgement. Journal deltas include `removed` sequence numbers for entries replaced or evicted since the subscriber's last cursor. The server sends a full snapshot when the cursor predates retained changes, the audience changes, or the client requests `resync`. Periodic `resyncMs` sweeps send no journal payload when it is unchanged.

A tab's view is its two lanes together: `mergeView(room.state, viewer.state)`. The `viewer` lane names the `mediaVersion` its stream belongs to; show the lanes together only when both name the same one (`lanesAgree`), so a new video is never paired with the previous video's stream. A lane message replaces that lane whole. Drop one whose `version` is lower than the lane's current version.

The optional `deliveryInfo.originalTag` in the viewer lane identifies the original file revision for [download reuse](downloads.md). Compare it to the saved original's ETag together with the server, title and byte length. A missing tag gives no evidence that saved bytes match this stream. A tag never grants access.

In `syncQuality.sessions`, an optional `heldIssueAgeMs` gives the age of a warning retained briefly after a later report stopped flagging it. Only viewers with room settings permission receive session `health`. Its offset is the latest sample, while the score reflects recent playback.

For people who may change the room's settings, the room state also carries `syncSpread` once a video has a minute of samples: `p50Ms`, `p95Ms`, `within50Percent`, `within100Percent`, `samples`, `sampleIntervalMs` and `players` (how many players the latest sample compared). It is the spread between the players' own reported offsets ([sync core](sync-core.md#sharedsyncqualitymjs)), so it leaves out screen and speaker delay. It is never pushed on its own: a new figure goes out with the room's next publication (sync reports republish the room at most every 10 s), so an idle room stays silent.

A playing native viewer may include `bufferedToEnd: true` when the known player duration matches the room and the buffer reaches the end from the reported position. If the native ending event never arrives, the server can finish only after recent verified decoded progress, a matching pair of stationary final samples within the last half second, and the room clock reaching the endpoint. A partial final interval and the stationary sample add no watch credit. Pauses, seeks, gaps and changed playback leases invalidate that evidence.

With shared buffering enabled, a current playback observation changing from `playing` to `buffering` can freeze the room immediately. Clients may send `stalled: false` on a buffering observation that describes stream preparation. The paused room signals `readiness.buffering: true` and a fresh `readinessVersion`; clients use the existing `ready` message at the frozen position.

While the room's video is still arriving, the room state carries `ingest`: `{ at, ranges, growing, rate, steerable, holding, readyIn? }`. `ranges` are the playable stretches in media seconds, in order. Only `ranges[growing]` grows (none when `growing` is -1): a client projects its end as `min(duration, end + max(0, serverNow - at) / 1000 * rate)`, never past the next stretch's start. When `steerable` is false the sender arrives in order and clients keep seeks inside the first stretch; when true a seek can go anywhere and the room waits there. The server republishes `ingest` when a stretch appears or joins another (at most every second), when the growing end drifts at least 3 s from its projection (at most every 5 s), when the room starts or stops holding (`holding`), and when the file completes, after which `ingest` is absent. While `holding`, `rate` is 0, so clients never show more than has arrived; the server republishes once 3 s more is playable from the held position, when the room seeks while held, and when `readyIn` (seconds from `at` until the held position should play, absent while unknown) is off by 5 s or a quarter.

Position is never pushed as time passes: a client derives it from the timeline (`startAt`, `pauseAt`, `state.position`, `serverNow`) and its clock exchanges.

Every `resyncMs` the server sends each lane again, changed or not, as a safety net. A client can ask for the same with `resync`.

The lobby lane updates room discovery. A joined tab keeps its player when a lobby snapshot omits its room or lists it as locked. A refusal on the joined room's subscription ends playback and returns the tab to the lobby.

## Refusals about a room

Errors without an `id` are about the connection or a room:

| `code` | Meaning | What a client does |
| --- | --- | --- |
| `room` | The joined room's state is refused for this tab (`roomId`, `status`, `message`). With `rejoin: true` the room let the tab go (it went private, or the tab went silent). | Stop showing the room. With `rejoin`, offer to join again; the server does not let the tab back in by itself. |
| `removed` | A host removed the person from `roomId`. | Leave the room; make a new `viewerId` before joining again. |
| `unavailable` | The server could not publish the snapshot for `roomId` and `viewerId` just now. | Keep the open connection and existing playback. A later publication can refresh the room. |
| `auth` | Sign-in ended; the socket closes with 4003. | Sign in again. |
| `full` | The server is at its people limit; the socket closes with 4029. | Try later. |
| `protocol` | Version mismatch (see Connecting). | Update the client. |

## Limits

One message is at most 8 KiB from a client (40 KiB for a `room.direct` call carrying `file.signal`); a client may send 40 messages a second on average, in bursts of up to 80 (a page rejoining a room and its first actions arrive together); beyond that the connection closes with 4008. The number of open connections is `server.max_connections` (default 256). A connection that sends nothing and answers no ping for ten seconds is closed.
