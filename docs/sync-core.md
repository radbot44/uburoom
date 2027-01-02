# Shared synchronization core (`shared/sync/`)

The [sync core](../shared/sync/index.mjs) implements clock estimation, playback timing, readiness, drift correction, command checks, room roles and publication. Importing it opens no sockets, starts no timers, reads no credentials and adds no npm dependencies.

---

## 1. Separation of concerns

Keep provider access, login and admission, media delivery, persistence, configuration, hosting and UI in the embedding application. In uburoom these live under `server/` and `web/`, with host-specific commands in `shared/engine.mjs` and `shared/room-protocol.mjs`.

### Component ownership boundary

| Concern | Owner | Notes |
| --- | --- | --- |
| Clock, presentation error and drift | [timing](../shared/sync/timing.mjs) | Shared by the browser, server and tests |
| Client control loop | [client-sync](../shared/sync/client-sync.mjs), [player-adapter](../shared/sync/player-adapter.mjs) | Works with a player adapter without a media URL |
| Sync quality | [quality](../shared/sync/quality.mjs) | Scoring, wire validation and participant priority |
| Command arguments and permissions | [protocol](../shared/sync/protocol.mjs), [policy](../shared/sync/policy.mjs) | The host supplies catalog, track, queue and administrator rules |
| Deadlines and revisions | [envelope](../shared/sync/envelope.mjs) | The host validates commands before dispatch |
| Timeline, readiness and per-room event order | [room-authority](../shared/sync/room-authority.mjs) | A multi-tenant host selects a coordinator per tenant |
| Notifications | [subscriptions](../shared/sync/subscriptions.mjs) | The host projects authorized views for its [wire protocol](wire-protocol.md) |
| Durable rooms, bookmarks and queues | [watch-rooms](../server/watch-rooms.js), [room-store](../server/room-store.js), [room-queue](../server/room-queue.js) | uburoom stores source and media IDs in SQLite |

---

## 2. Module reference

All relative imports inside `shared/sync/` use explicit `.mjs` extensions so the same files load natively in **Node.js ESM** (`import ... from './shared/sync/index.mjs'`), **Node.js CommonJS** (`require('./shared/sync')` on Node `>=22.13`), and **browser ES modules** (`/shared/sync/*.mjs`).

### `shared/sync/timing.mjs`
- `clock({ monotonic, wall })` maps a four-timestamp exchange to server time. It favors low round trips and limits later adjustments. Even noisy exchanges constrain the offset. `clockUncertaintyMs` accounts for drift and conflicting samples. `clockAgeMs` tracks the last confirmation. A long gap, discontinuity, epoch change, disconnect, `offline` or `pagehide` invalidates the mapping.
- `target(state, serverTime)` projects position in seconds across `startAt` and `pauseAt`. `alarm()` schedules those deadlines on a monotonic clock. A new scheduled start needs a valid mapping.
- `presentation()` smooths frame timing. `controlSignal()` blends it with position error when the two diverge and uses position alone if frame evidence is unreliable. `correction()` adjusts playback speed proportionally, rests near the target and backs off if the error persists. `jumpCorrection()` uses position for occasional jumps. Both require sufficient clock confidence.
- See [timing](../shared/sync/timing.mjs) for the drift limits, capped frame margin, start delay estimator, buffer checks and end-of-stream tolerance. `observationClock()` tracks verified local decode progress.

### `shared/sync/player-adapter.mjs` & `shared/sync/client-sync.mjs`

[`createSync(host)`](../shared/sync/client-sync.mjs) accepts a `player` adapter or a `video` element. An optional `mediaReady(snapshot)` handles sources without a URL. [The adapter](../shared/sync/player-adapter.mjs) normalizes native video and UbuPlayer. Players without rate control use jumps. Alignment thresholds depend on rate support and whether the room is waiting for fresh readiness.

For a scheduled start, preserve warm frames at the target. Measure the first advancing frame after an on-time start when available. Ignore interrupted or missing measurements. `startDelay()` learns a bounded early trigger per stream kind for the current page. Until then the alarm fires at `startAt`.

### `shared/sync/protocol.mjs` & `shared/sync/policy.mjs`
- [`validateSyncCommand(input, options)`](../shared/sync/protocol.mjs) validates playback, readiness, volume, autoplay, check, visibility and removal commands. It returns `undefined` for host extensions such as `media.load` or `queue.*`.
- [`Policy`](../shared/sync/policy.mjs) checks roles, membership and capabilities. The host supplies administrator status and provider policy.

### `shared/sync/envelope.mjs`
- `validateCommandEnvelope(input, { expectedEpoch, currentRevision, now, maxTtlMs })` — Enforces `epoch` equality, bounded `expiresAt` (`0 < expiresAt - now <= 3000 ms`), and optional optimistic-concurrency `expectedRevision` (`400` `invalid-revision` when not a safe integer `>= 0`; `409` `revision-mismatch` when `currentRevision` is supplied and differs) without inspecting inner command or content payloads.
- `resolveCommandDeadlines({ acceptedAt, expiresAt, commandTtlMs, extendedTtlMs })` — Computes admission and execution deadlines so stale commands are never replayed.
- `splitRoomSnapshot(snapshot)` / `composeRoomSnapshot({ coordination, content })` — Cleanly separates server-visible coordination metadata from media/application content payloads.

### `shared/sync/server-clock.mjs`
`createServerClock({ wallNow, monoNow })` reads wall time once, then returns `floor(wall0 + (mono - mono0))` in milliseconds. A wall-clock adjustment cannot move playback or scheduled controls. `Hub` owns this clock. Pass its `now` to room authority functions and the coordinator.

Use the room clock for presence, reconnect grace, command expiry, countdowns and observation freshness. Persist positions. Use calendar time for history, retention, sessions, logins, Discord and watch nights. AV1 demand age and failed-chunk cooldowns use `performance.now()`.

### `shared/sync/room-authority.mjs`
- `createRoomState` builds a room with `roomId`, `state.paused`, optional `media` with duration, and viewers keyed by viewer ID. [The public exports](../shared/sync/index.mjs) cover timeline projection, readiness, transitions and deadlines.
- `reduceRoom(state, event, context)` copies the state keys and applies one event without I/O. It returns `{ state, effects, error?, value?, persist? }`. Clocks, ID generation, authorization and extensions come from the host. `commitRoomState` preserves live viewer objects. Sockets, timers and provider resources stay with the host.
- Lifecycle review expires presence and reconnect grace, freezes empty rooms, elects hosts and closes unused rooms. The reducer starts playback when the required viewers are ready. `nextRoomDeadline` schedules review via a `timer` event.
- `createRoomCoordinator(options)` processes one event at a time per room. Provide a synchronous `authorize(actor, room, action)` for actor events (`join`, `ready`, `command`). Standalone hosts can use `policyAuthorize`. The caller must authenticate the actor, choose the right room and validate the command envelope.
- `dispatch` always returns a promise. `runSync` refuses events requiring a wait. The legacy `run` can return either form. `step` runs a synchronous host operation in the same order. `publish` queues a delivery to `onPublish`.
- When a change requests persistence and `onPersist` is supplied, commit waits for success. Rejection leaves state unchanged. `onEffect` runs after commit. `onChange` announces visible changes, excluding presence touches and idle timer checks. Timers round up to `timerResolutionMs`. With `checkpointMs`, the coordinator also emits periodic checkpoint effects aligned to `timerOrigin`.

### `shared/sync/quality.mjs`
- Scores each player's last minute (time beyond 250 and 500 ms, corrections, rate changes, buffering), validates the report a tab sends, and decides playback-health issues. The window also counts time beyond 50 and 100 ms (`outOfSync50Seconds`, `outOfSync100Seconds`) for reading against the sync targets; the score does not use them.
- `sampleSyncSpread(tracker, room, now)` samples every five seconds when at least two players report confident playback of the current stream within eight seconds. Spread is the largest minus the smallest `health.offsetMs`. It keeps 1,440 samples (two hours) per video. After 12 samples, `summarizeSyncSpread` returns percentiles, percentages within 50 and 100 ms and the sample count. The bench target (T2, p95 under 50 ms) measures the same quantity. Self-reports cannot measure display or speaker delay.

### `shared/sync/journal.mjs` & `shared/sync/activities.mjs`
The [journal](../shared/sync/journal.mjs) records committed playback, membership and host changes outside cloned room state. Rapid seeks and membership bursts can replace earlier entries (`replaces: oldSeq`). Call `coordinator.record()` only inside the room mailbox.

The [activities registry](../shared/sync/activities.mjs) tracks readiness checks, timed breaks, announcements and polls. Lifecycle review settles deadlines after checking presence and host eligibility. The coordinator commits each result with its journal entry. The host applies media effects through the validated command engine. Activity countdowns use estimated server time and never change timeline projection.

### `shared/sync/subscriptions.mjs`
- `createSubscriptionBroker({ publish, getRoomId, getViewerId, getTenantId, onError, schedule })` coalesces notifications and isolates asynchronous errors per subscriber. `notify({ tenantId, roomId, includeLobby: false })` wakes only that tenant's subscribers to the room. Add `viewerId` to wake just one viewer. A simultaneous wider change still reaches everyone in its scope.

---

## 3. Self-hosted integration

Each publication builds just the requested lanes. The synchronous projection for one tab reads each account and its identities once, recomputes permissions against the current room, then discards those rows before any asynchronous delivery. Personal tracks, grants, health details, votes and hidden titles retain their audience checks. A viewer-only update still includes the current media version and applies the room's Mystery rules.

The self-hosted server runs one coordinator (tenant `default`) as its room registry (`server/watch.js`): it passes `Hub.authorize`, keeps saves as effects rather than `onPersist`, and adds its personal-settings fields and hooks through `extensions`. The playback view combines the room authority epoch and `mediaVersion` in one opaque wire epoch. The internal room epoch stays stable across title changes so uploads and room management can continue.

Commands run in two phases through the mailbox. `Hub.dispatch` captures the target `mediaVersion` for playback controls before asynchronous admission. The command ticket carries that version alongside the deadline, Admin epoch, room and authority epoch. `Watch.execute` checks the ticket with `Hub.current` and reserves the room (`room.transition`, `viewer.change`) in a `step`. Plex preparation, preloads and durable queue writes run outside the mailbox. A second step applies the result if the ticket is still valid and otherwise stops what was prepared. Commands marked `persists` are acknowledged after their save is confirmed. The coordinator's `checkpoint` effect owns periodic saves.

The mailbox publishes the effects of each committed step. A step editing a single viewer can supply `viewerId`. The coordinator checks the shared state and journal head after the step and includes the ID in `onChange` only if both stayed unchanged. The host then checks for Mystery reveals and listing changes before selecting subscribers. Stream availability and readiness changes still run as separate room events. Queue writes check the scheduled lineup and artwork and notify closed-room lounges. `Hub.onCommand` handles service changes and admission changes to Admin mode outside the mailbox. The server's room code lives in `server/room/`, composed onto `Watch` in `server/watch.js`.

The [archived Cephalopod proposal](archive/cephalopod-sync.md) explores how a multi-tenant host could enforce access, privacy and persistence.
