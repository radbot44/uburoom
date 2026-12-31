// @ts-check
'use strict';
const { WebSocketServer } = require('ws');
const { clientAddress } = require('./client-address');
const { isAllowedBrowserOrigin } = require('./origins');
const { runOperation, waitFor, createDeadline } = require('./operation');
const { sampleRoomSync } = require('./room/sync-history');
const {
  validateSyncQualityMessage,
  reduceViewerSyncQuality,
  sampleSyncSpread,
  createSubscriptionBroker,
} = require('../shared/sync');
const { journalAudience } = require('./room/journal-audience');
const { PROTOCOL_VERSION, RESYNC_MS, CALLS, clientMessageError, lanesAgree } = require('../shared/wire-protocol.mjs');

/** A client may send this many messages a second on average... */
const MESSAGES_PER_SECOND = 40;
/** ...and this many at once: a page rejoining a room and its first actions arrive together. */
const MESSAGE_BURST = 80;
/** The largest message a client may send... */
const MESSAGE_BYTES = 8192;
/** ...except a direct file sharing offer or answer, whose session description alone may be 32 KiB. */
const SIGNAL_BYTES = 40960;
const isSignal = message =>
  message?.type === 'call' && message.op === 'room.direct' && message.args?.action === 'file.signal';

/**
 * One connection's message allowance: a token bucket that refills at MESSAGES_PER_SECOND
 * up to MESSAGE_BURST. Returns whether a message arriving at `now` is within it.
 * @param {number} start
 */
function messageAllowance(start) {
  let tokens = MESSAGE_BURST,
    at = start;
  return (/** @type {number} */ now) => {
    tokens = Math.min(MESSAGE_BURST, tokens + (Math.max(0, now - at) * MESSAGES_PER_SECOND) / 1000);
    at = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

/**
 * A connection can outlive hundreds of thousands of operations. On Node 22,
 * AbortSignal.any keeps a cleanup registration per operation until the source
 * signal dies. Follow cancellation only while this work is pending.
 * @param {number | undefined} timeoutMs
 * @param {...AbortSignal} sources
 */
function socketScope(timeoutMs, ...sources) {
  const controller = new AbortController();
  const deadline = timeoutMs === undefined ? undefined : createDeadline(timeoutMs);
  if (deadline) sources.push(deadline.signal);
  const forward = event => controller.abort(event.target.reason);
  for (const source of sources) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    source.addEventListener('abort', forward, { once: true });
  }
  return {
    signal: controller.signal,
    get timedOut() {
      return deadline?.signal.aborted;
    },
    clear() {
      deadline?.clear();
      for (const source of sources) source.removeEventListener('abort', forward);
    },
  };
}
/** @typedef {import('ws').WebSocket & {watchKick?: (roomId: string) => void, watchRtts?: Array<{at:number,ms:number}>}} WatchSocket */
/** @typedef {{roomId: string, viewerId: string, lifetime: AbortController, sentRoom: number, stamp: string | undefined, viewerVersion: number, sentSeq?: number, sentJournalId?: string, journalAudienceKey?: string, journalRefresh?: number, sentJournalRefresh?: number}} Subscription */

/**
 * The room connection: typed messages (shared/wire-protocol.mjs) over one authenticated
 * WebSocket per tab. Each kind of message has one handler, which calls the matching
 * operation (server/watch-operations.js). State is pushed in three lanes (`room`,
 * `viewer`, `lobby`), each only when its version changed, plus a slow resync of every
 * lane as a safety net. Commands are never replayed.
 */
function watchSockets({
  server,
  config,
  routes,
  watch,
  hub,
  throttle,
  capacity,
  publishTimeoutMs = 12000,
  resyncMs = RESYNC_MS,
  // A connection silent this long (no message and no native pong) is closed; liveness runs every livenessMs.
  idleMs = 10000,
  livenessMs = 1000,
}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: SIGNAL_BYTES, perMessageDeflate: false });
  server.once('listening', () => watch.roomState.startRecovery());
  const clockEpoch = routes.clockEpoch,
    operations = routes.operations,
    maxConnections = config.maxConnections ?? 256;
  const allowed = (origin, req) =>
    isAllowedBrowserOrigin(config, origin, req) ||
    (/^\d{17,20}$/.test(config.clientId || '') && origin === `https://${config.clientId}.discordsays.com`);
  // Wakes a room's subscribers for a room change and every connection for a lobby change.
  const broker = createSubscriptionBroker({
    publish: (client, scope) => publish(client, scope),
    // A tab waiting in a closed room's lounge hears about that room until it joins one.
    getRoomId: client => client.room?.roomId || client.staged?.roomId,
    getViewerId: client => client.room?.viewerId,
  });
  const clients = broker.clients;
  // Downloads share this budget (server/connection-capacity.js).
  if (capacity) capacity.sockets = () => clients.size;
  let nextConnectionId = 0,
    lobbyVersion = 1;
  // Recent unplanned disconnects per account, so repeat trouble shows in the log.
  const disconnects = new Map();
  function noteDisconnect(userId, at) {
    const recent = (disconnects.get(userId) || []).filter(time => at - time < 3600000);
    recent.push(at);
    if (disconnects.size >= 500 && !disconnects.has(userId)) disconnects.delete(disconnects.keys().next().value);
    disconnects.set(userId, recent.slice(-50));
    return recent.length;
  }
  function send(client, message) {
    if (client.ws.readyState !== 1) return;
    if (client.ws.bufferedAmount > 1024 * 1024) {
      client.terminationCause = 'backpressure';
      client.ws.terminate();
      return;
    }
    const raw = JSON.stringify(message);
    if (Buffer.byteLength(raw) > 1024 * 1024) {
      client.ws.close(4009, 'Room response too large');
      return;
    }
    client.ws.send(raw);
  }
  /** A refusal as an `error` message: `id` answers a request, `roomId` is about a room's state. */
  const refused = (code, result, extra = {}) => ({
    type: 'error',
    ...extra,
    code,
    status: result.status,
    message: result.value?.error || 'Request failed',
    ...(result.value?.rejoin ? { rejoin: true } : {}),
    ...(result.value?.reconnect ? { reconnect: result.value.reconnect } : {}),
    ...(result.value?.rejection ? { rejection: result.value.rejection } : {}),
  });
  /** Who is asking, for the operations: the connection's credentials, socket and an abort signal. */
  const context = (client, signal = client.lifetime.signal) => ({
    signal,
    get headers() {
      return client.headers;
    },
    controlSocket: client.ws,
    remoteAddress: client.remoteAddress || client.socket?.remoteAddress,
  });
  const perform = (client, signal, work) =>
    runOperation(signal, async () => {
      const result = await work(context(client, signal));
      return result;
    });

  // ---- Publication -------------------------------------------------------
  // A lobby change wakes everyone; a room change wakes that room's subscribers. How far in a room is goes to
  // the lobby of everyone outside it.
  function notify(change) {
    if (change?.includeLobby !== false || !change?.roomId) lobbyVersion++;
    broker.notify(change);
    if (!change?.progress) return;
    lobbyVersion++;
    for (const client of clients) if (client.room?.roomId !== change.roomId) void client.lanes?.lobby.request(false);
  }
  // Commands, room events and timers are published by their room (Watch.changed).
  watch.onPublish = (_room, change) => notify(change);
  function publish(client, { roomOnly = false } = {}) {
    void client.lanes.room.request(false);
    if (client.staged) void client.lanes.staged.request(false);
    if (!roomOnly) void client.lanes.lobby.request(false);
  }
  const staleSnapshot = { status: 409, value: { error: 'Room changed while refreshing state' } };
  const unavailableSnapshot = { status: 503, value: { error: 'Room state temporarily unavailable' } };
  /**
   * One lane's publications for one connection, one at a time. A request made while
   * one is being sent runs right after it; `force` sends the lane whether or not its
   * version changed (a resync). Resolves once a publication that began after the
   * request has finished.
   */
  function lane(client, name, run) {
    const state = {
      running: false,
      dirty: false,
      force: false,
      renew: undefined,
      timeoutMs: publishTimeoutMs,
      waiters: new Set(),
    };
    async function pump() {
      if (state.running) return;
      state.running = true;
      while (state.dirty && client.authenticated && client.ws.readyState === 1) {
        const { force, renew, timeoutMs, waiters } = state;
        state.dirty = state.force = false;
        state.renew = undefined;
        state.timeoutMs = publishTimeoutMs;
        state.waiters = new Set();
        const subscription = name === 'room' ? client.room : undefined;
        const scope = socketScope(
          timeoutMs,
          client.lifetime.signal,
          ...(subscription ? [subscription.lifetime.signal] : []),
        );
        const { signal } = scope;
        let outcome;
        try {
          outcome = await run(force, signal, renew === subscription && !!subscription);
        } catch {
          // Discovery failure must not invalidate a separately authorized stream. A
          // slow preparation is not a lost connection either: publish again instead
          // of making a healthy client reconnect and clear its player.
          outcome = unavailableSnapshot;
          if (scope.timedOut && !client.lifetime.signal.aborted && !subscription?.lifetime.signal.aborted) {
            state.dirty = true;
            state.force ||= force;
            if (renew === subscription && subscription) state.renew = renew;
            state.timeoutMs = Math.max(state.timeoutMs, timeoutMs);
          } else if (subscription && !signal.aborted && client.room === subscription)
            send(
              client,
              refused('unavailable', outcome, { roomId: subscription.roomId, viewerId: subscription.viewerId }),
            );
        } finally {
          scope.clear();
        }
        for (const done of waiters) done(outcome);
      }
      state.running = false;
      for (const done of state.waiters) done(staleSnapshot);
      state.waiters.clear();
    }
    return {
      request(force = false, timeoutMs = publishTimeoutMs, signal = undefined, renew = undefined) {
        state.dirty = true;
        state.force ||= force;
        if (renew) state.renew = renew;
        state.timeoutMs = Math.max(state.timeoutMs, timeoutMs);
        const waiters = state.waiters;
        let settle;
        const done = signal && new Promise(resolve => waiters.add((settle = resolve)));
        void pump();
        return done && waitFor(done, signal).finally(() => waiters.delete(settle));
      },
    };
  }
  function signedOut(client, result) {
    send(client, refused('auth', result));
    client.ws.close(4003, 'Sign in again');
  }
  async function publishLobby(client, force, signal) {
    const version = lobbyVersion;
    if (!force && client.sentLobby === version) return;
    const result = await waitFor(
      perform(client, signal, ctx => operations.lobby(ctx)),
      signal,
    );
    if (client.ws.readyState !== 1) return;
    if (result.status === 401) return signedOut(client, result);
    if (result.status !== 200) return;
    client.sentLobby = version;
    send(client, {
      type: 'lobby',
      version,
      identity: result.value.identity,
      rooms: result.value.rooms,
      ...(result.value.events ? { events: result.value.events } : {}),
    });
  }
  // What a closed room's lounge shows, for the one tab watching it. Sent when it changed;
  // a refusal ends the watch and tells the tab.
  const stagedKey = value => JSON.stringify({ ...value, serverNow: undefined });
  async function publishStaged(client, force, signal) {
    const staged = client.staged;
    if (!staged) return;
    const result = await waitFor(
      perform(client, signal, ctx =>
        operations.call(ctx, 'room.staged', {
          roomId: staged.roomId,
          args: {
            ...(staged.eventKey ? { eventKey: staged.eventKey } : {}),
            ...(staged.code ? { code: staged.code } : {}),
          },
        }),
      ),
      signal,
    );
    if (client.staged !== staged || client.ws.readyState !== 1) return;
    if (result.status === 401) return signedOut(client, result);
    if (result.status !== 200) {
      client.staged = undefined;
      send(client, { type: 'staged', roomId: staged.roomId, view: null, error: result.value?.error || 'Unavailable' });
      return;
    }
    const key = stagedKey(result.value);
    if (!force && key === staged.sent) return;
    staged.sent = key;
    send(client, { type: 'staged', roomId: staged.roomId, view: result.value });
  }
  async function publishRoom(client, force, signal, renew) {
    /** @type {Subscription | undefined} */
    const subscription = client.room;
    if (!subscription) return staleSnapshot;
    const { roomId, viewerId } = subscription;
    const room = watch.rooms.get(roomId),
      viewer = room?.viewers.get(viewerId);
    const version = room ? watch.roomVersion(room) : 0,
      stamp = viewer ? watch.viewerStamp(room, viewer) : undefined;
    const journal = room && watch.journal ? watch.journal(room) : undefined;
    const audienceKey =
      journal && viewer && hub?.authorize ? journalAudience(watch, hub, room, viewer.actor).key : undefined;
    const journalRefresh = subscription.journalRefresh || 0;
    const journalReset =
      !!journal &&
      (journalRefresh !== (subscription.sentJournalRefresh || 0) ||
        subscription.sentJournalId !== journal.journalId ||
        (audienceKey !== undefined && subscription.journalAudienceKey !== audienceKey));
    const journalChanged = !!journal && journal.head > (subscription.sentSeq || 0);
    const wantJournal = journalReset || journalChanged;
    const wantRoom = force || version !== subscription.sentRoom,
      wantViewer = force || stamp !== subscription.stamp;
    if (!wantRoom && !wantViewer && !wantJournal) return;
    const journalRequest = wantJournal
      ? {
          full: journalReset || !subscription.sentJournalId,
          sinceSeq: subscription.sentSeq || 0,
          journalId: subscription.sentJournalId,
          audienceKey: subscription.journalAudienceKey,
        }
      : false;
    const result = await waitFor(
      perform(client, signal, ctx =>
        operations.lanes(ctx, roomId, viewerId, { room: wantRoom, viewer: wantViewer, journal: journalRequest, renew }),
      ),
      signal,
    );
    if (client.room !== subscription || client.ws.readyState !== 1) return staleSnapshot;
    if (result.status === 401) {
      signedOut(client, result);
      return result;
    }
    if (result.status >= 500) {
      send(client, refused('unavailable', result, { roomId, viewerId }));
      return result;
    }
    if (result.status !== 200) {
      send(client, refused('room', result, { roomId, viewerId }));
      // Even the tab that closed the room needs its final subscription response.
      if (!watch.rooms.has(roomId)) release(client, roomId);
      return result;
    }
    const sent = result.value;
    if (force && (!sent.room || !sent.viewer || !lanesAgree(sent.room, sent.viewer))) return unavailableSnapshot;
    if (wantRoom) subscription.sentRoom = sent.version;
    if (wantViewer) subscription.stamp = sent.stamp;
    if (result.value.room)
      send(client, { type: 'room', roomId, viewerId, version: sent.version, state: result.value.room });
    if (result.value.viewer)
      send(client, {
        type: 'viewer',
        roomId,
        viewerId,
        version: ++subscription.viewerVersion,
        state: result.value.viewer,
      });
    if (result.value.journal) {
      const j = result.value.journal;
      subscription.sentSeq = j.head;
      subscription.sentJournalId = j.journalId;
      subscription.journalAudienceKey = j.audienceKey;
      subscription.sentJournalRefresh = journalRefresh;
      send(client, {
        type: 'journal',
        roomId,
        journalId: j.journalId,
        full: j.full,
        entries: j.entries,
        removed: j.removed,
        head: j.head,
      });
    }
    return client.ws.readyState === 1 ? result : staleSnapshot;
  }

  // ---- Presence ----------------------------------------------------------
  // The tabs this connection holds, by room: its presence and its close go straight to them.
  function holds(client, roomId, viewerId) {
    for (const [oldRoomId, oldViewerId] of client.viewers) {
      if (oldRoomId === roomId && oldViewerId === viewerId) continue;
      release(client, oldRoomId);
      const room = watch.rooms.get(oldRoomId),
        viewer = room?.viewers.get(oldViewerId);
      if (viewer?.watchSocket === client.ws)
        void watch
          .leave(room, viewer.actor, oldViewerId, 'superseded')
          .catch(error => hub.logger.warn('Socket', 'Could not detach superseded viewer: ' + error.message));
    }
    client.viewers.set(roomId, viewerId);
  }
  function release(client, roomId) {
    client.viewers.delete(roomId);
    if (client.room?.roomId === roomId) {
      client.room.lifetime.abort();
      client.room = undefined;
    }
  }
  // The tab's own connection is its presence: it keeps the tab in its room and renews its media grants.
  function present(client) {
    for (const [roomId, viewerId] of client.viewers) {
      if (!watch.present(client.ws, roomId, viewerId)) client.viewers.delete(roomId);
      else routes.renewGrants?.(client.ws, viewerId);
    }
  }

  // ---- Message handlers --------------------------------------------------
  async function hello(client, message, timer) {
    const ws = client.ws;
    // An older client is told plainly, before any sign-in, that it has to be updated.
    if (message.type !== 'hello' || (Number.isSafeInteger(message.protocol) && message.protocol !== PROTOCOL_VERSION)) {
      send(client, {
        type: 'error',
        code: 'protocol',
        status: 426,
        message: `This server speaks room protocol ${PROTOCOL_VERSION}; update this app to connect.`,
        supported: [PROTOCOL_VERSION],
      });
      return ws.close(4010, 'Protocol mismatch');
    }
    if (clientMessageError(message)) return ws.close(4003, 'Authentication failed');
    if (client.authenticating) return ws.close(4003, 'Authentication required');
    client.authenticating = true;
    const headers = { ...client.headers };
    if (message.token !== undefined) headers.authorization = 'Bearer ' + message.token;
    headers['x-csrf-token'] = message.csrf;
    const auth = await routes.authorized({ headers }, true);
    if (!auth || (client.userId && client.userId !== auth.actor.userId) || ws.readyState !== 1)
      return ws.close(4003, 'Authentication failed');
    try {
      watch.roomState.people.enter(auth.actor.userId);
    } catch {
      send(client, { type: 'error', code: 'full', status: 429, message: 'Server full; try again when someone leaves' });
      return ws.close(4029, 'Server full');
    }
    const first = !client.authenticated;
    client.headers = headers;
    client.userId = auth.actor.userId;
    client.userName = auth.actor.name;
    client.authenticating = false;
    client.authenticated = true;
    hub.directory.connected(ws, client.userId);
    clearTimeout(timer);
    send(client, { type: 'welcome', protocol: PROTOCOL_VERSION, connectionId: client.connectionId, resyncMs });
    if (!first) return;
    client.resyncAt = watch.clock.now();
    void client.lanes.lobby.request(true);
    hub.logger.info(
      'Socket',
      `conn=${client.connectionId} User authenticated: ${auth.actor.name || auth.actor.userId} (total clients: ${clients.size})`,
    );
  }
  async function clock(client, message) {
    if (client.clocking) return;
    client.clocking = true;
    try {
      const serverReceivedAt = watch.clock.now(),
        received = performance.now();
      if (!(await routes.authorized({ headers: client.headers }, true))) return client.ws.close(4003, 'Sign in again');
      present(client);
      send(client, {
        type: 'clock',
        id: message.id,
        serverNow: watch.clock.now(),
        timing: {
          serverReceivedAt,
          serverSentAt: watch.clock.now(),
          serverProcessingMs: performance.now() - received,
          clockEpoch,
        },
      });
    } finally {
      client.clocking = false;
    }
  }
  async function quality(client, message) {
    if (!validateSyncQualityMessage(message)) return client.ws.close(4002, 'Invalid sync quality message');
    const room = watch.rooms.get(message.roomId),
      viewer = room?.viewers.get(message.viewerId);
    // A report can cross the viewer's own leave. Only a foreign identity is misuse.
    if (!room || !viewer) return;
    if (viewer.userId !== client.userId) return client.ws.close(4003, 'Playback viewer unavailable');
    const stale = () =>
      room.viewers.get(message.viewerId) !== viewer ||
      viewer.watchSocket !== client.ws ||
      room.mediaVersion !== message.mediaVersion ||
      viewer.streamVersion !== message.streamVersion;
    if (
      client.room?.roomId !== message.roomId ||
      client.room.viewerId !== message.viewerId ||
      client.ws.readyState !== 1 ||
      stale()
    )
      return;
    const auth = await routes.authorized({ headers: client.headers, controlSocket: client.ws }, true);
    if (!auth || auth.actor.userId !== viewer.userId || !(await watch.canView(room, auth.actor)))
      return client.ws.close(4003, 'Sign in again');
    // The room can move on while sign-in is checked. That report is just stale.
    if (stale()) return;
    const now = watch.clock.now();
    const statusChanged = client.lastSyncQualityStatus !== message.status;
    const confidenceChanged = client.lastSyncQualityConfidence !== message.confidence;
    const minimumInterval = statusChanged || confidenceChanged ? 500 : 4000;
    if (client.lastSyncQualityAt !== undefined && now - client.lastSyncQualityAt < minimumInterval) return;
    // A video still arriving ends at the same place for everyone; buffering all of it is not low.
    const ingest = room.media?.ingest?.live ? room.media.ingest : undefined;
    const { next, displayChanged } = reduceViewerSyncQuality(viewer.syncQuality, message, {
      now,
      mediaVersion: room.mediaVersion,
      streamVersion: viewer.streamVersion,
      availableAhead: ingest
        ? Math.max(0, ingest.playableUntil(watch.position(room, now)) - watch.position(room, now))
        : undefined,
    });
    const resumed = viewer.contactStale;
    viewer.contactStale = false;
    viewer.syncQuality = next;
    client.lastSyncQualityAt = now;
    client.lastSyncQualityStatus = message.status;
    client.lastSyncQualityConfidence = message.confidence;
    // The viewer spread rides on the same publications as health cards: it is sampled
    // here and shown at the next one, never published on its own.
    const spread = sampleSyncSpread(room.syncSpread, room, now);
    room.syncSpread = spread.tracker;
    sampleRoomSync(room, now);
    const logSpread = (summary, label) =>
      hub.logger.info(
        'Sync',
        `room=${room.roomId} ${label} viewer spread p50=${summary.p50Ms}ms p95=${summary.p95Ms}ms ` +
          `within50=${summary.within50Percent}% within100=${summary.within100Percent}% samples=${summary.samples}`,
      );
    if (spread.finished) logSpread(spread.finished, 'video');
    else if (spread.sampled && spread.tracker.summary && spread.tracker.taken % 120 === 0)
      logSpread(spread.tracker.summary, 'running');
    // Open health cards stay current without republishing the room on every report.
    const healthDue = !!next.health && now - (room.healthPublishedAt || 0) >= 10000;
    if (resumed || displayChanged || healthDue) {
      room.healthPublishedAt = now;
      watch.changed(room);
    }
  }
  /** Each request a client may make: the operation it runs and what follows a success. */
  const requests = {
    join: {
      run: (ctx, message) => operations.join(ctx, message),
      done(client, message, result) {
        const { roomId, viewerId } = message;
        const viewerVersion = (client.room?.viewerVersion || 0) + 1;
        holds(client, roomId, viewerId);
        // Joining a room ends any lounge watch.
        client.staged = undefined;
        client.room?.lifetime.abort();
        const initialJournal = result.value.journal;
        /** @type {Subscription} */
        const subscription = (client.room = {
          roomId,
          viewerId,
          lifetime: new AbortController(),
          sentRoom: result.value.version,
          stamp: result.value.stamp,
          viewerVersion,
          sentSeq: initialJournal?.head || 0,
          sentJournalId: initialJournal?.journalId,
          journalAudienceKey: initialJournal?.audienceKey,
        });
        const { room: roomLane, viewer: viewerLane, timing } = result.value;
        return {
          roomId,
          viewerId,
          room: { version: subscription.sentRoom, state: roomLane },
          viewer: { version: subscription.viewerVersion, state: viewerLane },
          ...(initialJournal
            ? {
                journal: {
                  roomId,
                  journalId: initialJournal.journalId,
                  full: true,
                  entries: initialJournal.entries,
                  removed: [],
                  head: initialJournal.head,
                },
              }
            : {}),
          timing,
        };
      },
    },
    leave: {
      run: (ctx, message) => operations.leave(ctx, message),
      settled: (client, message) => release(client, message.roomId),
    },
    command: { run: (ctx, message) => operations.command(ctx, message) },
    ready: { run: (ctx, message) => operations.ready(ctx, message) },
    observe: { run: (ctx, message) => operations.observe(ctx, message) },
    call: {
      run: (ctx, message) => operations.call(ctx, message.op, { roomId: message.roomId, args: message.args }),
      done(client, message, result) {
        // Direct signals go to one peer. The room publishes contribution changes itself.
        const peerUpdate =
          isSignal(message) || (message.op === 'room.direct' && message.args?.action === 'file.contribute');
        // A management change can alter what the lobby lists and what the room's tabs see.
        if (CALLS[message.op].write && !peerUpdate && !result.published) {
          watch.changed(watch.rooms.get(message.roomId), { lobby: true });
          if (message.roomId) watch.stagedChanged(message.roomId);
        }
        // Reading a lounge with watch set keeps this tab told of that room's changes, for the
        // night it chose; watch false ends it, and a plain read (the scheduler's preview) leaves it.
        if (message.op === 'room.staged' && result.status === 200 && message.args?.watch === true)
          client.staged = {
            roomId: message.roomId,
            eventKey: message.args.eventKey,
            code: message.args.code,
            sent: stagedKey(result.value),
          };
        else if (message.op === 'room.staged' && message.args?.watch === false) client.staged = undefined;
        return result.value;
      },
    },
  };
  async function respond(client, message) {
    const ws = client.ws,
      kind = requests[message.type];
    if (client.inflight.has(message.id) || client.inflight.size >= 8) return ws.close(4002, 'Invalid message');
    if (client.running.size >= 16)
      return send(
        client,
        refused(
          'refused',
          { status: 429, value: { error: 'Previous work is still retiring; retry shortly' } },
          { id: message.id },
        ),
      );
    const controller = new AbortController();
    const timeout = Number.isFinite(message.timeoutMs) ? Math.min(120000, Math.max(1000, message.timeoutMs)) : 12000;
    const startedAt = watch.clock.now();
    const scope = socketScope(timeout, controller.signal, client.lifetime.signal);
    const { signal } = scope;
    client.inflight.set(message.id, controller);
    try {
      const operation =
        message.type === 'resync' ? resync(client, signal) : perform(client, signal, ctx => kind.run(ctx, message));
      client.running.add(operation);
      operation.finally(() => client.running.delete(operation)).catch(() => {});
      const result = await waitFor(operation, signal);
      kind?.settled?.(client, message);
      if (result.status >= 400) return send(client, refused('refused', result, { id: message.id }));
      const value = kind?.done ? kind.done(client, message, result) : result.value;
      if (
        client.ws.readyState === 1 &&
        client.room?.roomId === message.roomId &&
        ((message.type === 'command' && result.value?.status === 'applied') ||
          (message.type === 'call' && CALLS[message.op]?.write && !isSignal(message)))
      ) {
        const remainingMs = Math.max(publishTimeoutMs, timeout - (watch.clock.now() - startedAt));
        await client.lanes.room.request(false, remainingMs, signal);
      }
      signal.throwIfAborted();
      send(client, {
        type: 'ack',
        id: message.id,
        value,
      });
    } catch (error) {
      if (!signal.aborted) throw error;
      if (!controller.signal.aborted)
        send(
          client,
          refused(
            'refused',
            { status: 503, value: { error: 'Operation timed out; refresh state before retrying a change' } },
            { id: message.id },
          ),
        );
    } finally {
      scope.clear();
      if (client.inflight.get(message.id) === controller) client.inflight.delete(message.id);
    }
  }
  /**
   * A client asks for every lane again, as the slow resync does. The ack follows the
   * room's lanes; the lobby is sent when it is ready, since listing rooms can wait on
   * a provider and must not hold up a room's state.
   */
  async function resync(client, signal) {
    const subscription = client.room;
    void client.lanes.lobby.request(true);
    if (client.staged) void client.lanes.staged.request(true);
    if (subscription) {
      subscription.journalRefresh = (subscription.journalRefresh || 0) + 1;
      const current = socketScope(undefined, signal, subscription.lifetime.signal);
      let outcome;
      try {
        outcome = await client.lanes.room.request(true, publishTimeoutMs, current.signal, subscription);
      } catch (error) {
        if (subscription.lifetime.signal.aborted && !signal.aborted) return staleSnapshot;
        throw error;
      } finally {
        current.clear();
      }
      if (client.room !== subscription) return staleSnapshot;
      if (outcome?.status !== 200) return outcome || unavailableSnapshot;
    }
    return { status: 200, value: { serverNow: watch.clock.now() } };
  }

  server.on('upgrade', (req, socket, head) => {
    // Already answered or refused (server/http/server.js, behind a proxy).
    if (socket.destroyed || socket.writableEnded) return;
    if (req.url !== '/watch-socket') return socket.destroy();
    if (
      !allowed(req.headers.origin, req) ||
      !throttle('watch-socket:' + (clientAddress(req, config) || 'local'), 30) ||
      (capacity ? capacity.full() : clients.size >= maxConnections)
    )
      return socket.destroy();
    wss.handleUpgrade(req, socket, head, (/** @type {WatchSocket} */ ws) => {
      /** @type {Record<string, any>} */
      const client = {
        ws,
        socket: req.socket,
        remoteAddress: clientAddress(req, config),
        headers: /** @type {Record<string, string | undefined>} */ ({
          cookie: req.headers.cookie,
          origin: req.headers.origin,
          'content-type': 'application/json',
        }),
        lastSeen: watch.clock.now(),
        lastMessageAt: watch.clock.now(),
        inflight: new Map(),
        running: new Set(),
        /** @type {Map<string, string>} Room id to this connection's viewer id there. */
        viewers: new Map(),
        /** @type {Subscription | undefined} The room whose state this connection is sent. */
        room: undefined,
        lifetime: new AbortController(),
        connectionId: ++nextConnectionId,
        openedAt: watch.clock.now(),
      };
      client.lanes = {
        room: lane(client, 'room', (force, signal, renew) => publishRoom(client, force, signal, renew)),
        lobby: lane(client, 'lobby', (force, signal) => publishLobby(client, force, signal)),
        staged: lane(client, 'staged', (force, signal) => publishStaged(client, force, signal)),
      };
      Object.defineProperty(ws, 'watchHeaders', {
        get() {
          return client.headers;
        },
        configurable: true,
      });
      clients.add(client);
      hub.logger.debug(
        'Socket',
        `conn=${client.connectionId} opened from ${client.remoteAddress || 'local'} (total: ${clients.size})`,
      );
      ws.watchKick = roomId => {
        release(client, roomId);
        send(client, {
          type: 'error',
          code: 'removed',
          status: 403,
          roomId,
          message: 'You were removed from the room.',
        });
      };
      ws.watchRtts = [];
      ws.on('pong', () => {
        // Native pongs keep presence alive even when the client throttles its
        // own timers. Sign-in is still checked by every clock exchange and request.
        client.lastSeen = watch.clock.now();
        if (client.authenticated) watch.roomState.people.reserve(client.userId, client.lastSeen + 60000);
        if (client.pingAt !== undefined) {
          const now = performance.now(),
            ms = now - client.pingAt;
          client.pingAt = undefined;
          if (ms >= 0 && ms <= 10000) {
            ws.watchRtts = [...ws.watchRtts, { at: now, ms }].filter(sample => now - sample.at <= 30000).slice(-16);
            for (const [roomId, viewerId] of client.viewers) {
              const viewer = watch.rooms.get(roomId)?.viewers.get(viewerId);
              if (viewer?.watchSocket === ws) viewer.rtts = ws.watchRtts;
            }
          }
        }
        if (!client.authenticated) return;
        present(client);
        // A tab whose own timers are throttled is still signed out promptly.
        void Promise.resolve(routes.authorized({ headers: client.headers }, true)).then(
          auth => {
            if (!auth && ws.readyState === 1) ws.close(4003, 'Sign in again');
          },
          () => {},
        );
      });
      const timer = setTimeout(() => ws.close(4003, 'Authentication required'), 5000);
      const allowed = messageAllowance(watch.clock.now());
      ws.on('error', () => {});
      ws.on('message', raw => {
        void (async () => {
          if (!allowed(watch.clock.now())) return ws.close(4008, 'Rate limit');
          const message = JSON.parse(raw.toString());
          if (/** @type {Buffer} */ (raw).length > MESSAGE_BYTES && !(client.authenticated && isSignal(message)))
            return ws.close(1009, 'Message too large');
          if (!client.authenticated || message?.type === 'hello') return hello(client, message || {}, timer);
          const invalid = clientMessageError(message);
          if (invalid) {
            // A malformed request is refused by name; anything else malformed ends the connection.
            if (
              (!requests[message?.type] && message?.type !== 'resync') ||
              !Number.isSafeInteger(message.id) ||
              message.id < 0
            )
              return ws.close(4002, 'Invalid message');
            return send(client, { type: 'error', id: message.id, code: 'invalid', status: 400, message: invalid });
          }
          client.lastMessageAt = client.lastSeen = watch.clock.now();
          hub.directory.connected(ws, client.userId);
          switch (message.type) {
            case 'cancel': {
              const controller = client.inflight.get(message.id);
              if (controller) {
                client.inflight.delete(message.id);
                controller.abort();
              }
              return;
            }
            case 'clock':
              return clock(client, message);
            case 'quality':
              if (client.measuring) return;
              client.measuring = true;
              try {
                return await quality(client, message);
              } finally {
                client.measuring = false;
              }
            default:
              return respond(client, message);
          }
        })().catch(() => ws.close(4002, 'Request failed'));
      });
      ws.on('close', (code, rawReason) => {
        client.lifetime.abort();
        const reason =
          rawReason
            ?.toString('utf8')
            .slice(0, 80)
            .replace(/[^\x20-\x7e]/g, '') || '';
        const attached = [...client.viewers].filter(
          ([roomId, viewerId]) => watch.rooms.get(roomId)?.viewers.get(viewerId)?.watchSocket === ws,
        );
        hub.logger.debug(
          'Socket',
          `conn=${client.connectionId} closed code=${code} reason=${JSON.stringify(reason)} source=${client.terminationCause || 'peer-or-network'} account=${JSON.stringify(client.userName || client.userId || 'unauthenticated')} ageMs=${watch.clock.now() - client.openedAt} attachedViewers=${attached.length} (remaining: ${clients.size - 1})`,
        );
        if (attached.length) {
          const planned = code === 1000 || code === 1001 || client.terminationCause === 'server-shutdown',
            now = watch.clock.now();
          const count = planned ? 0 : noteDisconnect(client.userId, now),
            quoted = reason ? ` ("${reason}")` : '';
          hub.logger[planned ? 'info' : 'warn'](
            'Socket',
            `Viewer ${JSON.stringify(client.userName || client.userId)} ${planned ? 'closed the page' : 'disconnected'}: code ${code}${quoted}, cause ${client.terminationCause || 'browser or network'}, connected ${Math.round((now - client.openedAt) / 1000)}s, last message ${((now - client.lastSeen) / 1000).toFixed(1)}s ago${count > 1 ? `, ${count} unplanned disconnects in the last hour` : ''}`,
          );
        }
        hub.directory.disconnected(ws);
        clearTimeout(timer);
        clients.delete(client);
        // A transient close can precede the next authenticated socket by only
        // a second. Do not tear down the Plex session and revoke its HLS grant
        // before the same viewer has an opportunity to reattach. The viewer's
        // 10-second presence deadline still expires a truly disconnected viewer.
        // A service restart (1012) or the player's heartbeat timeout (4000)
        // can send a close frame even though the tab is about to reconnect.
        // Graceful exits and protocol/authorization closures still leave now.
        const unexpected =
          (code === 1005 || code === 1006 || code === 1012 || code === 4000) &&
          client.terminationCause !== 'server-shutdown' &&
          client.terminationCause !== 'backpressure';
        for (const [roomId, viewerId] of attached) {
          const viewer = watch.rooms.get(roomId)?.viewers.get(viewerId);
          if (viewer?.watchSocket === ws) viewer.connected = false;
          watch.disconnected(ws, !unexpected, roomId, viewerId);
        }
        client.viewers.clear();
      });
    });
  });
  // Native pongs keep a sleeping tab present, but do not vouch for the player.
  // After a missed clock exchange and its timeout, withdraw the displayed
  // measurement once. Only a fresh quality report can restore it.
  const timer = setInterval(() => {
    const now = watch.clock.now();
    for (const client of clients) {
      if (now - client.lastSeen >= idleMs) {
        client.terminationCause = 'server-idle-timeout';
        client.ws.terminate();
        continue;
      }
      if (client.room && now - client.lastMessageAt >= 6000) {
        const room = watch.rooms.get(client.room.roomId);
        const viewer = room?.viewers.get(client.room.viewerId);
        if (viewer?.watchSocket === client.ws && viewer.syncQuality && !viewer.contactStale) {
          viewer.contactStale = true;
          watch.changed(room);
        }
      }
      if (client.pingAt === undefined && client.ws.readyState === 1) {
        client.pingAt = performance.now();
        client.ws.ping();
      }
      if (client.authenticated && now - client.resyncAt >= resyncMs) {
        client.resyncAt = now;
        void client.lanes.room.request(true);
        void client.lanes.lobby.request(true);
      }
    }
  }, livenessMs);
  timer.unref();
  return {
    onlineUsers() {
      const ids = [];
      for (const client of clients) if (client.authenticated && client.ws.readyState === 1) ids.push(client.userId);
      return ids;
    },
    disconnectUsers(ids) {
      const match = new Set(ids);
      for (const client of clients)
        if (client.authenticated && match.has(client.userId)) client.ws.close(4003, 'Sign in again');
    },
    close() {
      clearInterval(timer);
      for (const client of clients) {
        client.terminationCause = 'server-shutdown';
        client.ws.terminate();
      }
      wss.close();
    },
  };
}
module.exports = { watchSockets, messageAllowance, MESSAGES_PER_SECOND, MESSAGE_BURST };
