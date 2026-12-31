# Room connection protocol

A client holds one WebSocket to `/watch-socket` per tab or app window. Everything about rooms travels on it as JSON messages with a `type`. The message shapes and their validators live in [`shared/wire-protocol.mjs`](../shared/wire-protocol.mjs); the server, the browser and the test harnesses load that file, and other clients (such as `plezy-uburoom`) mirror it.

Protocol version: **4**. Earlier protocol versions are no longer spoken.

## Connecting

1. Open `wss://<origin>/watch-socket`. The browser sends its HTTPS origin (`server.public_url` or an [allowed LAN origin](../server/origins.js)) and sign-in cookie on upgrade.
2. Send `hello` within five seconds. For cookie sign-in include the CSRF proof. For bearer sign-in replace `csrf` with `token` (64 lowercase hex characters).

   ```json
   { "type": "hello", "protocol": 4, "csrf": "<cookie sign-in proof>" }
   ```

3. The server answers `welcome`:

   ```json
   { "type": "welcome", "protocol": 4, "connectionId": 7, "resyncMs": 20000 }
   ```

A client that states another version, or sends anything other than `hello` first, gets `{ "type": "error", "code": "protocol", "status": 426, "message": "…", "supported": [4] }` and the socket closes with code 4010. Show the message and stop reconnecting: only updating the client helps.

Sending `hello` again on an open connection renews its sign-in (for example with a renewed bearer token).

Close codes include 1009 (oversized request), 4002 (malformed message), 4003 (sign-in missing, failed or revoked), 4008 (rate limit), 4009 (oversized answer), 4010 (protocol mismatch) and 4029 (server full).

## Requests

Choose a non-negative integer `id` unique among in-flight requests. Keep at most eight in flight. A request that completes on the connection receives an `ack` or an `error`.

```json
{ "type": "ack", "id": 12, "value": { } }
```

A refused request with the same ID could return the following response.

```json
{ "type": "error", "id": 12, "code": "refused", "status": 409, "message": "Room changed or command expired; retry manually" }
```

`status` follows HTTP meanings (400 invalid, 403 not allowed, 404 unknown, 409 conflict or stale, 429 too many, 503 unavailable). `code` is `refused` for a server rule or `invalid` for a malformed request. For `"reconnect": "plex"`, offer to sign in to Plex again.

`timeoutMs` defaults to 12 seconds and is clamped to 1–120 seconds. `{ "type": "cancel", "id": 12 }` abandons a request without waiting for a reply. After a timeout, cancellation or reconnect, read current state before retrying a change. Never replay requests automatically.

| Type | Fields | Answer |
| --- | --- | --- |
| `join` | `roomId`, `viewerId`, optional `preferences` | Both view lanes (below), `timing`, and the initial `journal` snapshot |
| `leave` | `roomId`, `viewerId` | `{ ok: true }` |
| `command` | `roomId`, `viewerId?`, `epoch`, `expiresAt`, `command: { action, args? }` | The command's outcome: `{ status: "applied" \| …, message? }` |
| `ready` | `roomId`, `viewerId`, `mediaVersion`, `ready`, `readinessVersion`, optional `blocker` | `{ ok: true }` |
| `observe` | `roomId`, `viewerId`, `observation: { … }` | The credit the observation earned |
| `call` | `op`, `roomId?`, `args?` | Depends on `op` |
| `resync` | none | `{ serverNow }` after both selected-room lanes were sent again, or a correlated error if that snapshot could not be sent. The lobby refresh runs independently, including with no selected room. |

The [`CALLS` table](../shared/wire-protocol.mjs) lists every `call` operation. Supply a top-level `roomId` only for entries marked `room: true`. [Server handlers](../server/watch-operations.js) validate each operation’s arguments.

Media catalog reads use the signed-in account. The server applies the invite's room grant for a guest. `library.room` takes `args.room`, up to 32 `[serverId, mediaId]` pairs in `args.items`, and optionally `args.includeContinue`. It checks room access and returns room progress separately from the catalog. With `includeContinue`, it also returns the authorized titles for Continue in this room. `library.resolve` takes a video or playlist link in `args.url`.

For cross-library `library.browse` searches, send the returned `continuation` with the same query and the next result offset (`nextOffset` when present, otherwise the response's `offset`). A response can have no items and still have a continuation while the server gathers the bounded set of candidates. Pages are ordered across that set. `partial` identifies sources or libraries that failed, and `limited` indicates discovery is still in progress or reached a search bound. Continuations expire and belong to the requesting account and query.

`viewerId` is a UUID the client makes for its tab and keeps across reconnects. `join` is the only way into a room: it admits the tab, or renews the tab that is already in. After a reconnect a client joins again with the same `viewerId`.

A successful join replaces the connection’s previous room/viewer pair. Failed or canceled joins remove their provisional viewer, preparation retries and readiness participation. They cannot detach a newer successful join.

After an unexpected disconnect (including 4000 or 1012), the same authenticated tab can rejoin within the 10-second presence deadline and keep its stream. After presence expires, personal settings can survive for another 60 seconds. Intentional exit, authorization or protocol closure, server shutdown and backpressure release the viewer immediately.

All [join preferences](../shared/wire-protocol.mjs) are optional. Send `quality`, `delivery` (`auto` or `local`), `ubuplayer` (legacy alias `clientRemux`), `gpuTonemap`, `subtitles` (`browser`), `codecs`, `volume`, `muted`, `plexReporting` and `plexWatchState` as applicable. Use `language:<code>` for `audioPreference` and `subtitlePreference`. Subtitles also accept `auto` or `off`, with `subtitleMode` of `auto` or `burn`.

A tab reporting `ready: false` may include `blocker: { id, streamVersion, reason }`. The reason is `preparing` or `timing`. The server accepts the detail from the tab's current socket for the active readiness ID and stream, and sends it to people who can choose how playback continues. The reason is advisory.

`room.sync` reads the live room's in-memory sync history for the current video. It requires the room settings capability and accepts `minutes` of 1, 5, or 15. A null offset or spread means the server lacked reliable timing for that sample.

A `command` comes from the [shared command table](../shared/room-protocol.mjs). Capture the room lane's opaque `epoch` when the user acts and send it unchanged with an `expiresAt` in server time. The epoch changes on every load, replay and unload, as well as on changes to room authority. A seek, play, pause, toggle, next, previous, readiness decision or autoplay cancellation can only affect the occurrence the user saw. A stale control is refused even if its deadline has time left. Never retry it against the next title.

Changing titles alone leaves room settings and queue edits valid. The epoch returned by `room.settings` is for room management only. Use the playback view's epoch for controls and observations.

**Queue edits.** Use the successful edit’s `queueRevision` as `expectedRevision` for Undo. In a live room the server checks the editor, permissions, epoch and revision. A queue change invalidates the previous undo. A failed attempt that made no change can be retried.

| Edit | Undo |
| --- | --- |
| `queue.add`, including Play next | `queue.remove` with the returned `added.id` and role `upcoming` |
| `queue.remove` with role `upcoming` | Offer `queue.undoRemove` with the same `entryId` for five seconds. The server retains the occurrence for up to a minute. |
| `queue.shuffle` | `queue.undoShuffle`. Only the server holds the previous order. |
| Move, bulk append, queue or history clear, history or current removal | `queue.undoEdit`. Restoring the current video requires media selection permission and starts paused. A second move records another activity. |

Offer the three `queue.undo*` actions only when `undoable` is true. Play next from Media adds at rank zero with `playNext: true` and `expectedRevision`. It needs `addQueue`, `editQueue` and an existing upcoming entry. To find a title outside the current page, use `room.queue` with `rankFor: {serverId, mediaId}`. It returns the first zero-based pending rank (null for missing or hidden titles) and current queue revision.

**Watch nights.** Room state includes `night` (active night or null). When nights are waiting, `queueSeconds` gives the duration ahead of them and `nights` lists them by date, including missed starts. Each has `key`, `title`, `start`, `end`, `eventVersion`, `count`, `runtime` (minutes), `canManage` and `canEdit`, plus `mystery` and `hidden` for Mystery.

Read a waiting lineup with `room.queue` and `args.eventKey`. It returns `items`, `total` and `queueRevision`, or empty items and a `mystery` summary for a hidden lineup. Hosts can add with `queue.add`, `queue.playNow` (first), `queue.bulk` or `queue.suggestion.accept` using `eventKey`, then move or remove entries by ID. Changes advance the room's `queueRevision`.

Send night actions as `args.action` in a `room.events.command` call with `args.eventKey` and `args.eventVersion`. See [the browser request](../web/watch/night-queue.js).

| Action | Behavior |
| --- | --- |
| `room.event.start` | Any time in an open room. `when: "next"` waits behind the current video. `"now"` returns it to the queue at its position. With nothing playing, `paused: true` loads the first title and waits for Play. |
| `room.event.release` | Move a missed night's videos to the end of the queue and remove the night. |
| `room.event.edit` | Appending a `seed` like the one below requires `expectedQueueRevision`. |
| `room.event.cancel` | Deletes the lineup too. Include the `lineupVersion` shown to the host. A changed night or lineup returns 409. |

Starting replaces any active night and sends showtime posts immediately. A night waiting for its first video gets its full duration from that start. A voice channel already hosting a night returns 409. To open a closed room for a night, use `room.reopen` with `eventKey` and `eventVersion` from 60 minutes before showtime until the end. `room.close` can mark that night complete with `completeEvent`, `eventKey` and `eventVersion` without affecting later nights.

**Scheduling and Discord.**

- `events.schedule` creates a separate lineup without a queue revision. Supply `title`, `description`, `startLocal` (`YYYY-MM-DDTHH:mm`), `timeZone`, and either `endLocal` or `durationMinutes`. Reuse a UUID `requestId` for identical retries within 24 hours, even after the start passes. Changed data requires a new ID.
- Set `room` to a room ID or `new`. Only a new room accepts `roomName`, `visibility`, `allowGuests` and up to ten `hosts` (`{ userId }` or `{ provider, subject }` for Discord or Plex). Search via `events.people` with `args.q`.
- `seed` accepts up to 20 `{ serverId, mediaId }` movies or episodes. For a show or season add `type` and optionally `includeSpecials`. Use `mystery` to hide the lineup.
- `discord.targets` returns authorized `external`, `voice` and `text` destinations. Set `discord` to `false`, `{ kind: "external", guildId }` or `{ kind: "voice", guildId, channelId }`. A separate `cardTarget: { guildId, channelId }` selects the showtime post. For `room.share.command`, use `args.action` of `room.publish` (optional `guildId` and `channelId`) or `room.unpublish`.
- `activity.resolve` verifies guild membership and resolves `args.guildId` and optional `args.channelId` to `join`, `lounge`, `choose` or `lobby`.

**Lounge and Mystery.** `room.staged` selects a night by `eventKey` or invite `code` (`?n=`, with `linked: true` on a match). Otherwise it prefers the active, next, then missed night. It returns up to 51 lineup entries with `queueRevision`, `suggestions`, `mystery` (`active`, `room`, `hidden`) and `capabilities` (`stage`, `open`, `schedule`, `suggest`, `curate`). Managers also get `nights` with `qualifiesShowtime`. Set `watch: true` for updates until joining, reconnecting or sending `watch: false`.

A hidden lounge lineup shows only an already revealed current title and `lineup.mystery` (`count`, `runtime` in minutes). In a live room, `mystery` is null, `{ curator: true, unrevealed?: true }` or `{ count, runtime, current }`. Respect `hidden: true` placeholders. Unrevealed titles stay out of queue and history pages even if another night starts.

**Other messages.** `clock` receives a matching `clock` reply with `id`, `serverNow` and `timing`. `quality` reports sync quality without an acknowledgement. [Direct file sharing](development.md#direct-file-transport) uses `room.direct` calls and targeted `file.signal` and `file.revoked` messages.

## State: four lanes, pushed on change (and a lounge)

The server pushes changed state and periodically refreshes snapshots.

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

While a file is arriving, room state includes `ingest` with fields `{ at, ranges, growing, rate, steerable, holding, stalled?, readyIn? }`. The server removes it on completion.

- `ranges` lists playable stretches in media seconds. Only `ranges[growing]` grows (none for `-1`). Project its end as `min(duration, end + max(0, serverNow - at) / 1000 * rate)`, capped at the next stretch’s start.
- With `steerable: true`, a seek can target missing bytes and the room waits there. Otherwise the latest allowed seek is `max(0, playableDuration - 2)` seconds from the start.
- The [transfer](../server/ingest.js) reports shape changes such as new or joined stretches at most once a second, and projection drift of at least 3 s at most once every 5 s. It also reports stall and recovery. `stalled: true` indicates at least 15 s without progress.
- The [room](../server/room/ingest-hold.js) publishes hold and release transitions. While `holding`, `rate` is zero and `readyIn` estimates seconds from `at` until playback can resume. Omit it when unknown. A seek, 3 s more playable data, or a change between known and unknown updates the held state. A new estimate also triggers an update when it differs from the projected wait by at least the larger of 5 s and a quarter of the new estimate.

Position is never pushed as time passes: a client derives it from the timeline (`startAt`, `pauseAt`, `state.position`, `serverNow`) and its clock exchanges.

Every `resyncMs` the server refreshes room, viewer and lobby snapshots even if unchanged. An explicit `resync` also requests a fresh journal.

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

Clients may send up to 8 KiB per message (40 KiB for `room.direct` carrying `file.signal`). Serialized `call` arguments have a separate 4,096-byte limit (34,000 for signaling). The server permits 40 messages per second on average, with bursts up to 80. `server.max_connections` defaults to 256. Ten seconds without messages or ping replies closes the connection.
