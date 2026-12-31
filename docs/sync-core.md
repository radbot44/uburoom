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
- `clock({ monotonic, wall })` uses four timestamps and the lowest RTT in 30 seconds. During the first eight accepted samples it can step into a better sample's range. Later adjustments slew at up to 2 ms/s. Route reacquisition and server steps require three agreeing samples.
- Each exchange, even one rejected for jitter, bounds the offset to ±(RTT/2 + 2 ms), widening at 100 ppm. `clockUncertaintyMs` uses the tightest bound, raised to cover conflicting evidence. A mapping needs a lowest-RTT sample, no pending server step and uncertainty ≤1,000 ms. `clockAgeMs` measures time since the last confirming exchange. A read gap over five seconds, clock discontinuity, epoch change, disconnect, `offline` or `pagehide` resets the mapping.
- Rates rest above 250 ms uncertainty. A corrective jump needs uncertainty ≤125 ms and below half the error. Scheduled starts use mapped time.
- `target(state, serverTime)` computes position in seconds across `startAt` and `pauseAt`.
- `presentation()` smooths presentation error with a 100 ms time constant, independent of frame rate. When this measurement is usable, `controlSignal(...)` selects it for divergence up to 90 ms, blends it equally with position error through 180 ms, and uses position error above that. Without usable presentation evidence it uses position.
- `correction()` / `jumpCorrection()` — Default proportional speed controller (`0.96x–1.04x`) and opt-in occasional jump controller. The default controller converges, then rests: it keeps its own smoothed error estimate (predicted from the rate it commanded, so a lagging or noisy input cannot carry it past zero), starts once that estimate stays outside a resting band for 1 s (the largest of 30 ms, half a frame plus 10 ms, and 0.75 × clock uncertainty), and runs at estimate ÷ 6 s, between 1% and 4%, until the estimate is within 8 ms or changes sign. After a reset (start, seek, stream change, stall, tab return) the first correction may start after 0.5 s from 20 ms (or 0.5 × clock uncertainty). Instead of a fixed time limit, it backs off when the estimate has shrunk by less than 10 ms over 5 s, resting 5 s and doubling up to 60 s on repeated failures. Errors over 0.65 s are left to a seek in `client-sync.mjs`.
- `startDelay()` — Per-stream-kind estimate of how long a player takes from `play()` to its first advancing frame: median of the last 9 measured delays (samples over 1.5 s or negative are ignored), no estimate until 2 samples, compensation capped at 250 ms. In memory per page only (a device's delay is cheap to relearn and differs by browser state, so nothing is persisted).
- `alarm({ now, set, clear })` — Sub-second monotonic timer re-arming for scheduled `startAt` and `pauseAt` deadlines.
- `bufferedAhead(buffered, position)`, `nearEndBounds(catalogDuration, playerDuration)`, `readinessBuffered(...)`, `observationClock()` — Forward buffer inspection, near-EOF container duration shortfall bounds (up to `2 s` without masking truncated streams), and verified local decode advancement tracking.

### `shared/sync/player-adapter.mjs` & `shared/sync/client-sync.mjs`
- `createVideoElementAdapter` and `createUbuPlayerAdapter` expose the [player interface](../shared/sync/player-adapter.mjs). `normalizePlayerAdapter` accepts an explicit adapter or an element host. A native element can measure the first advancing frame with `requestVideoFrameCallback`. The measurement returns `undefined` if unsupported, interrupted by pause or seek, or absent after two seconds.
- **Start-delay compensation (`createSync`).** While holding for a scheduled `startAt`, an already-aligned warm paused decoder (`Math.abs(player.currentTime() - target) <= 0.02` and `readyState >= 3`) stays on `target` instead of flushing decoded frames with a forward seek, and `startAlarm` fires early at `state.startAt - compMs` (`compMs` capped at 250 ms via `host.streamKind(snapshot)`), so the first moving frame lands on the room position at `startAt`. A start whose alarm fired on time (within 150 ms of the compensated trigger) after that preparation is measured with `measureStart()` and recorded for its kind. With no estimate the trigger offset is 0 and the drift controller's settling period handles the residue.
- `createSync(host)` — Client synchronization controller. Accepts either `{ player }` (any `PlayerAdapter`) or `{ video }` (`HTMLMediaElement`) and an optional `mediaReady(snapshot)` predicate so non-URL / local / Cephalopod timelines synchronize identically to HLS/direct streams.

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
- **`shared/sync/journal.mjs`** — Bounded, sequence-numbered room journal (capped at 500 entries) held in a coordinator-owned `WeakMap` outside `ROOM_STATE_KEYS` so `cloneRoomState` never copies journal history. Supports merge/replace (`replaces: oldSeq`) for rapid seeks (`5 s`, same actor) and join/leave bursts (`60 s`). The coordinator observes before/after room facts on every commit (playback, seeks, media start/end, present accounts across reconnect grace, controlling host) and accepts declared entries via `coordinator.record()` strictly inside the room mailbox.
- **`shared/sync/activities.mjs`** — Generic live activities registry (`room.activities`) for ephemeral room tools: readiness checks (`check`), timed breaks (`break.*` on `check`), announcements (`announcement`), and polls (`poll`, with opaque media descriptors). The coordinator's cloning, timer deadlines, expiry, user pruning, `visibleStamp`, and snapshots iterate over the registry uniformly.
- Lifecycle review alone settles activity deadlines after reviewing viewer presence and host eligibility. The coordinator commits the result and journal entry together, then the host runs media effects through its validated command engine. Timeline projection uses playback state only, and the browser's shared scheduler displays countdowns from the estimated server clock.

### `shared/sync/subscriptions.mjs`
- `createSubscriptionBroker({ publish, getRoomId, getViewerId, getTenantId, onError, schedule })` coalesces notifications and isolates asynchronous errors per subscriber. `notify({ tenantId, roomId, includeLobby: false })` wakes only that tenant's subscribers to the room. Add `viewerId` to wake just one viewer. A simultaneous wider change still reaches everyone in its scope.

---

## 3. Self-hosted integration

Each publication builds just the requested lanes. The synchronous projection for one tab reads each account and its identities once, recomputes permissions against the current room, then discards those rows before any asynchronous delivery. Personal tracks, grants, health details, votes and hidden titles retain their audience checks. A viewer-only update still includes the current media version and applies the room's Mystery rules.

The self-hosted server runs one coordinator (tenant `default`) as its room registry (`server/watch.js`): it passes `Hub.authorize`, keeps saves as effects rather than `onPersist`, and adds its personal-settings fields and hooks through `extensions`. The playback view combines the room authority epoch and `mediaVersion` in one opaque wire epoch. The internal room epoch stays stable across title changes so uploads and room management can continue.

Commands run in two phases through the mailbox. `Hub.dispatch` captures the target `mediaVersion` for playback controls before asynchronous admission. The command ticket carries that version alongside the deadline, Admin epoch, room and authority epoch. `Watch.execute` checks the ticket with `Hub.current` and reserves the room (`room.transition`, `viewer.change`) in a `step`. Plex preparation, preloads and durable queue writes run outside the mailbox. A second step applies the result if the ticket is still valid and otherwise stops what was prepared. Commands marked `persists` are acknowledged after their save is confirmed. The coordinator's `checkpoint` effect owns periodic saves.

The mailbox publishes the effects of each committed step. A step editing a single viewer can supply `viewerId`. The coordinator checks the shared state and journal head after the step and includes the ID in `onChange` only if both stayed unchanged. The host then checks for Mystery reveals and listing changes before selecting subscribers. Stream availability and readiness changes still run as separate room events. Queue writes check the scheduled lineup and artwork and notify closed-room lounges. `Hub.onCommand` handles service changes and admission changes to Admin mode outside the mailbox. The server's room code lives in `server/room/`, composed onto `Watch` in `server/watch.js`.

The optional [Cephalopod integration](cephalopod-sync.md) describes the host's responsibilities for tenant access, content handling and persistence. It is outside the self-hosted release requirements.
