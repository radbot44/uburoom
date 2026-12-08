import { store } from './store.js';

/* Takes the room's state again: a resync on the open connection, or a fresh join on a new one. A late answer never overwrites a newer one. */
const REJOIN_MAX_RETRIES = 5;

export function mount(host, deps) {
  let rejoinTimer;
  function clearRejoinRetry() {
    if (rejoinTimer !== undefined) {
      deps.time.clearTimeout(rejoinTimer);
      rejoinTimer = undefined;
    }
  }
  function roomUnavailable(message, status, rejoin = false) {
    clearRejoinRetry();
    deps.diagnostics.record('room-state-unavailable', {
      status,
      rejoin: !!rejoin,
      connectionId: store.connection.transport?.connectionId,
      visibility: document.visibilityState,
    });
    const left = store.room.selected;
    store.room.selected = store.connection.roomLanes = undefined;
    void deps.clearRichPresence();
    const reason = message || (rejoin ? 'Join the room again to continue.' : 'Room unavailable');
    deps.unavailable(deps.roomOutside('lost', left, { message: reason }) ? '' : reason, 'room-poll');
    if (store.player.immersive) deps.toggleDrawer(false);
  }
  function snapshotUnavailable(message) {
    if (message.roomId !== store.room.selected || (message.viewerId && message.viewerId !== store.identity.viewerId))
      return;
    deps.diagnostics.record('room-snapshot-unavailable', {
      status: message.status,
      connectionId: store.connection.transport?.connectionId,
    });
  }
  // Asks the server for this tab's room state again. The lanes arrive as pushes
  // before the answer, so the page shows the server's state once this resolves.
  async function refreshState(options) {
    if (!store.room.selected) return { ok: false, reason: 'no-room' };
    const id = store.room.selected;
    const transport = store.connection.transport;
    const socket = transport?.socket;
    const sequence = store.connection.stateRequestSequence;
    const lanes = store.connection.roomLanes;
    const current = () =>
      id === store.room.selected &&
      transport === store.connection.transport &&
      socket === transport?.socket &&
      sequence === store.connection.stateRequestSequence &&
      lanes === store.connection.roomLanes;
    try {
      await deps.tracked('room-poll', () => deps.connected().resync(options));
      return current() && transport?.ready ? { ok: true } : { ok: false, reason: 'superseded' };
    } catch (error) {
      if (current()) {
        if (error?.rejoin) {
          roomUnavailable(error.message, error.status, true);
          return { ok: false, reason: 'rejoin-required', error };
        }
        if (error?.status === 401 || error?.status === 403 || error?.status === 404) {
          roomUnavailable(error.message, error.status);
          return { ok: false, reason: 'access-lost', error };
        }
        if (!store.connection.transport?.ready) deps.connectionLost();
        else snapshotUnavailable({ roomId: id, status: error?.status });
      }
      return { ok: false, reason: 'failed', error };
    }
  }
  // Takes this tab's place in its room again on a new connection: the same viewer, joined afresh.
  async function rejoinRoom(attempt = 0) {
    clearRejoinRetry();
    if (!store.room.selected) return;
    const id = store.room.selected,
      sent = deps.time.mono(),
      exchange = deps.time.clock.begin(),
      sequence = ++store.connection.stateRequestSequence;
    try {
      const next = await deps.roomLink.join(id);
      if (id !== store.room.selected || sequence !== store.connection.stateRequestSequence) return;
      deps.time.clock.add(exchange, next.timing);
      deps.diagnostics.record('clock-sample', {
        ...deps.time.clock.read(),
        requestRttMs: deps.time.mono() - exchange.sent,
        serverProcessingMs: next.timing?.serverProcessingMs,
      });
      const revision = deps.time.observation.update(next.observationEpoch, next.serverNow, sent, deps.time.mono());
      if (revision !== store.player.observationClockRevision) {
        store.player.observationBreak++;
        store.player.observationClockRevision = revision;
      }
      deps.applyState(next);
      deps.fail(store.player.playbackError);
      void deps.reportReadiness();
    } catch (error) {
      if (id === store.room.selected && sequence === store.connection.stateRequestSequence) {
        if (error?.rejoin) roomUnavailable(error.message, error.status, true);
        else if (!error.status || error.status >= 500) {
          if (!store.connection.transport?.ready) deps.connectionLost();
          else {
            snapshotUnavailable({ roomId: id, status: error.status });
            if (attempt < REJOIN_MAX_RETRIES) {
              const delay = Math.min(10000, 1000 * 2 ** Math.min(attempt, 4));
              rejoinTimer = deps.time.setTimeout(() => {
                rejoinTimer = undefined;
                if (
                  id === store.room.selected &&
                  sequence === store.connection.stateRequestSequence &&
                  store.connection.transport?.ready
                )
                  void rejoinRoom(attempt + 1);
              }, delay);
            }
          }
        } else roomUnavailable(error.message, error.status);
      }
    }
  }
  return { refreshState, rejoinRoom, roomUnavailable, snapshotUnavailable };
}
