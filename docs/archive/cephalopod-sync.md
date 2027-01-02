# Optional Cephalopod synchronization integration

**Archived proposal.** This optional adapter describes a multi-tenant host using the [sync core](../sync-core.md). It has no implementation approval and falls outside the self-hosted release requirements. Self-hosted uburoom trusts its server to check access and handles plaintext media metadata. It offers no end-to-end encryption.

## 1. Coordination envelope vs. content payload (E2EE boundary)

[`splitRoomSnapshot`](../../shared/sync/envelope.mjs) separates an already authorized snapshot into two parts.

- `coordination` carries fields listed in `COORDINATION_KEYS`, including identities, permissions, viewers, clock and readiness. Its `timeline` includes pause state, position, duration and optional seekability, volume and mute state.
- `content` carries remaining fields, such as titles, tracks, URLs and queue metadata. `composeRoomSnapshot` recombines the parts.

The split performs no redaction or encryption. The host must project each viewer's allowed fields first and handle any opaque payload storage, transport and key exchange separately.

---

## 2. Integration pattern: `createRoomCoordinator` & `createSubscriptionBroker`

Create a coordinator per tenant. The following example assumes the host has verified the actor and room, created the durable room record and supplied the policy, storage and publication adapters. The policy must return `{ ok, reason? }` synchronously.

```js
import { createRoomCoordinator, createRoomState, createSubscriptionBroker } from './shared/sync/index.mjs';

const broker = createSubscriptionBroker({ publish });
const coordinator = createRoomCoordinator({
  tenantId,
  authorize: (actor, room, action) => policy.authorize(actor, room, action),
  onPersist: (state, meta) => rooms.saveCheckpoint(state, meta),
  onChange(room) {
    broker.notify({ tenantId, roomId: room.roomId, includeLobby: room.closed });
  },
  onEffect(room, effect) {
    if (effect.type === 'remove') coordinator.delete(room.roomId);
  },
});
const room = coordinator.add(createRoomState({
  tenantId, roomId, creatorId: actor.userId, media: { id: mediaId, duration: 60 },
}));
const joined = await coordinator.dispatch(room, { type: 'join', actor, viewerId });
if (joined.error) throw joined.error;
```

Register authorized clients with `broker.add(client)` and remove them with `broker.delete(client)`. Supply the verified tenant and room on each subscription. Recheck access before publishing. The example shows in-memory removal only. Durable deletion is a separate host operation.

### Tenant identity, ownership/billing, and cross-tenant room invitations

A global `userId` identifies a person. The room's `tenantId` identifies who owns and pays for storage and concurrency. Neither alone grants room access.

For a user from tenant B visiting a room owned by tenant A, verify a grant for that user and A's `(tenantId, roomId)` on the server. Route the request to A's coordinator and enforce the grant in `authorize`. The coordinator indexes its rooms by `roomId` alone. The host must select the tenant from verified context and prevent arbitrary client selection.

---

## 3. Persistence contract and remaining Cephalopod host responsibilities

The [coordinator](../../shared/sync/room-authority.mjs) serializes events per room. For a change requesting persistence, it waits for `onPersist` before commit. Rejection leaves the previous state in place and emits no effects. After commit it runs effects and schedules the next timer. `add` and `delete` only manage the live registry. Pending events for a removed room are refused.

The host owns the following operations.

1. Create records and write checkpoints atomically, partitioned by `(tenantId, roomId)` with revision guards against stale writers. Route each active room to one authoritative worker.
2. Between transitions, derive position with `timelinePosition(room, now)`. For closer crash recovery set `checkpointMs` and handle the `checkpoint` effect separately from `onPersist`.
3. For permanent deletion, persist a tombstone and purge associated content before acknowledging deletion. Skip tombstones on restart.
4. Restore checkpoints paused at their saved positions with no viewers, a fresh room epoch and a new process clock epoch. If a write's outcome is unknown, reject it, reconcile against durable storage and replace the in-memory room before resuming.
5. Authenticate connections, enforce quotas and rate limits, verify invitations and validate the command envelope before dispatch. See [the core contract](../sync-core.md) for timing and command checks.
