'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { WatchTransport } = require('../web/watch-transport');
const { PROTOCOL_VERSION } = require('../shared/wire-protocol.mjs');
const PlaybackDiagnostics = require('../web/playback-diagnostics');

class MockSocket {
  constructor(url) {
    this.url = url;
    this.connectionId = ++MockSocket.nextId;
    this.readyState = 0;
    this.sent = [];
    this.autoAuth = true;
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.onopen?.();
      }
    });
  }
  send(data) {
    const msg = JSON.parse(data);
    this.sent.push(msg);
    if (this.autoAuth && msg.type === 'hello') {
      queueMicrotask(() => this.receive({ type: 'welcome', protocol: msg.protocol, connectionId: this.connectionId }));
    }
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.onclose?.({ code, reason, wasClean: code === 1000 });
  }
  receive(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

MockSocket.nextId = 0;

test('a fresh socket rejoin takes the new video and its private stream immediately', { timeout: 3000 }, async t => {
  const { mountModule } = require('./helpers/watch-module');
  const connection = require('../web/watch/connection.js');
  const resync = require('../web/watch/room-resync.js');
  const session = require('../web/watch/session.js');
  const { splitView } = require('../shared/wire-protocol.mjs');
  const roomId = 'room',
    viewerId = 'tab';
  const item = (mediaId, volume) =>
    splitView({ id: roomId, mediaId, mediaVersion: mediaId, mediaUrl: '/' + mediaId, state: { volume } });
  let roomVersion = 10;
  let lanes = item('first', 70);
  class RoomSocket extends MockSocket {
    viewerVersion = 0;
    send(data) {
      super.send(data);
      const { type, id } = this.sent.at(-1);
      if (type === 'leave') {
        this.viewerVersion = 0;
        queueMicrotask(() => this.receive({ type: 'ack', id, value: {} }));
      }
      if (type === 'join') {
        const value = {
          roomId,
          viewerId,
          room: { version: roomVersion, state: lanes.room },
          viewer: { version: ++this.viewerVersion, state: lanes.viewer },
        };
        queueMicrotask(() => this.receive({ type: 'ack', id, value }));
      }
    }
    pushViewer(version, state) {
      this.viewerVersion = version;
      this.receive({ type: 'viewer', roomId, viewerId, version, state });
    }
  }
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = RoomSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });
  let applied = Promise.withResolvers();
  const lost = t.mock.fn();
  const mounted = mountModule(
    {
      mount(host, deps) {
        Object.assign(deps, connection.mount(host, deps), resync.mount(host, deps));
        return session.mount(host, deps);
      },
    },
    {
      viewerId,
      selected: roomId,
      activity: false,
      controlProbe: null,
      pageBootstrap: { config: { watchVersion: 19 }, me: { status: 200, value: { name: 'Guest' } } },
      location: new URL('https://example.test/'),
      params: new URLSearchParams(),
      Hls: {},
      diagnostics: { record() {} },
      direct: { lost, heartbeat() {}, leave() {} },
      roomUI: { render() {} },
      library: { refreshShelves() {}, refreshAdmin() {}, refreshDownloads() {} },
      offlineCatalog: { state: { offline: false }, reachable() {}, forget: async () => {} },
      time: { clock: { begin: () => ({ sent: 0 }), add() {}, read: () => ({}) }, observation: { update: () => 1 } },
      applyState: next => applied.resolve(next),
    },
  );
  t.after(() => {
    mounted.view.transport?.close();
    mounted.restore();
  });
  await mounted.api.start();
  const transport = mounted.view.transport;
  assert.equal((await applied.promise).mediaUrl, '/first');
  transport.socket.pushViewer(8, lanes.viewer);
  assert.equal(mounted.view.roomLanes.viewer.version, 8);
  transport.socket.close(1006);
  assert.equal(lost.mock.callCount(), 1, 'the direct transfer client sees socket loss');
  roomVersion++;
  lanes = item('second', 30);
  applied = Promise.withResolvers();
  await transport.connect();
  const next = await applied.promise;
  assert.deepEqual(
    [next.mediaId, next.mediaVersion, next.mediaUrl, next.state.volume],
    ['second', 'second', '/second', 30],
    'the fresh join must use both lanes of the new socket',
  );
  applied = Promise.withResolvers();
  lanes.viewer.volume = 45;
  transport.socket.pushViewer(2, lanes.viewer);
  assert.equal((await applied.promise).state.volume, 45, 'the next private update applies immediately');

  // A seek published while a join's projection is in flight still wins on the same socket.
  const renewing = mounted.deps.roomLink.join(roomId);
  transport.socket.receive({
    type: 'room',
    roomId,
    viewerId,
    version: ++roomVersion,
    state: { ...lanes.room, state: { ...lanes.room.state, position: 125 } },
  });
  assert.equal((await renewing).state.position, 125);

  // A new video's room lane overtaking a join is never paired with the previous video's stream.
  const overtaken = mounted.deps.roomLink.join(roomId);
  const upcoming = item('upcoming', 30);
  transport.socket.receive({ type: 'room', roomId, viewerId, version: ++roomVersion, state: upcoming.room });
  const settled = await overtaken;
  assert.deepEqual([settled.mediaId, settled.mediaUrl], ['second', '/second']);
  assert.equal(mounted.view.roomLanes.room.state.mediaId, 'upcoming', 'the newer lane waits for its other half');

  // An old-generation join completing after a new socket is installed cannot overwrite roomLanes.
  const staleJoin = Promise.withResolvers();
  const oldSocket = transport.socket;
  const origJoin = transport.join.bind(transport);
  transport.join = () => staleJoin.promise;
  const stalePromise = mounted.deps.roomLink.join(roomId);
  transport.join = origJoin;
  oldSocket.close(1006);
  roomVersion++;
  lanes = item('third', 55);
  applied = Promise.withResolvers();
  await transport.connect();
  const third = await applied.promise;
  assert.equal(third.mediaId, 'third');
  staleJoin.resolve({
    roomId,
    viewerId,
    room: { version: roomVersion + 99, state: item('stale', 10).room },
    viewer: { version: 99, state: item('stale', 10).viewer },
  });
  await assert.rejects(stalePromise, /Room connection lost/);
  assert.equal(mounted.view.roomLanes.room.state.mediaId, 'third');
  assert.equal(mounted.view.roomLanes.viewer.state.volume, 55);
  transport.socket.pushViewer(9, lanes.viewer);
  await mounted.deps.roomLink.leave(roomId);
  lanes.viewer = { ...lanes.viewer, mediaUrl: '/new-grant' };
  const returned = await mounted.deps.roomLink.join(roomId);
  assert.equal(returned.mediaUrl, '/new-grant');
  assert.equal(mounted.view.roomLanes.viewer.version, 1);
});

test('restoring a page before socket close settles old work and joins exactly once on the new socket', async t => {
  const ready = t.mock.fn();
  const transport = new WatchTransport({ WebSocket: MockSocket, onReady: ready });
  t.after(() => transport.close());
  await transport.connect();
  const first = transport.socket;
  const stale = assert.rejects(transport.request({ type: 'command' }), /connection lost/);
  first.close = () => {
    first.readyState = 2;
  };
  transport.close();
  await transport.connect();
  await stale;
  first.onclose({ code: 1000 });
  assert.equal(ready.mock.callCount(), 2);
  assert.equal(transport.ready, true);
  assert.deepEqual(
    transport.socket.sent.map(m => m.type),
    ['hello', 'clock'],
  );
  assert.equal(transport.pending.size, 0);
  assert.equal(transport.retry, undefined);
});

test('a foreground clock refresh supersedes a pending sample and ignores the delayed reply', async t => {
  const samples = [];
  const transport = new WatchTransport({ WebSocket: MockSocket, onClock: message => samples.push(message.id) });
  t.after(() => transport.close());
  await transport.connect();
  const socket = transport.socket;
  const old = socket.sent.at(-1);
  transport.clock({ refresh: true });
  const fresh = socket.sent.at(-1);
  assert.notEqual(old.id, fresh.id);
  socket.receive({ type: 'clock', id: old.id });
  transport.clock();
  assert.equal(socket.sent.at(-1), fresh, 'the delayed reply must not release the new exchange');
  socket.receive({ type: 'clock', id: fresh.id });
  assert.deepEqual(samples, [fresh.id]);
});

test('socket diagnostics distinguish an abnormal loss from an intentional reconnect', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const closes = [];
  const transport = new WatchTransport({
    url: 'wss://example.test/watch-socket',
    WebSocket: MockSocket,
    identity: () => ({ token: 'tok', csrf: 'csr' }),
    onClose: details => closes.push(details),
  });
  t.after(() => transport.close());
  await transport.connect();
  const firstId = transport.connectionId;
  assert.ok(firstId > 0);
  transport.socket.close(1006);
  assert.equal(closes.length, 1);
  assert.equal(closes[0].connectionId, firstId);
  assert.equal(closes[0].connectionAttempt, 1);
  assert.equal(closes[0].closeInitiator, 'none');
  assert.equal(closes[0].wasReady, true);
  assert.ok(closes[0].connectionAgeMs >= 0);
  await transport.connect();
  assert.equal(transport.connectionAttempt, 2);
  assert.notEqual(transport.connectionId, firstId);
  transport.interrupt(1000);
  assert.equal(closes[1].closeInitiator, 'interrupt');
  assert.equal(closes[1].connectionAttempt, 2);
  transport.close();
  // The first disconnect scheduled a 500ms retry, which was superseded by
  // the manual connect. It must not reopen the transport after final close.
  t.mock.timers.tick(650);
  assert.equal(transport.connectionAttempt, 2, 'an orphan retry must not resurrect a stopped transport');
  assert.equal(transport.stopped, true);
});

test('diagnostic exports distinguish missing and locked rooms without leaking room identifiers', () => {
  const diagnostics = PlaybackDiagnostics.create({ now: () => 1000, monotonic: () => 0 });
  diagnostics.record('control-connected', {
    connectionId: 4,
    connectionAttempt: 2,
    visibility: 'hidden',
    url: 'wss://secret',
  });
  diagnostics.record('room-list-unavailable', {
    roomListState: 'locked',
    roomCount: 2,
    connectionId: 4,
    roomId: 'secret',
    reason: 'private',
  });
  diagnostics.record('control-disconnected', {
    socketCloseCode: 1006,
    connectionId: 4,
    connectionAgeMs: 400000,
    closeInitiator: 'none',
    socketCloseClean: false,
    socketWasReady: true,
    reason: 'secret',
  });
  const rows = diagnostics.snapshot().entries;
  const room = rows.find(row => row.event === 'room-list-unavailable');
  assert.equal(room.roomListState, 'locked');
  assert.equal(room.roomCount, 2);
  assert.equal(room.connectionId, 4);
  assert.equal(Object.hasOwn(room, 'roomId'), false);
  const closed = rows.find(row => row.event === 'control-disconnected');
  assert.equal(closed.closeInitiator, 'none');
  assert.equal(closed.socketWasReady, true);
  assert.equal(closed.socketCloseClean, false);
  assert.equal(Object.hasOwn(closed, 'reason'), false);
  assert.equal(
    Object.hasOwn(
      rows.find(row => row.event === 'control-connected'),
      'url',
    ),
    false,
  );
});

test('Activity renewal diagnostics preserve the failing stage without exporting credentials or raw errors', () => {
  const diagnostics = PlaybackDiagnostics.create({ now: () => 1000, monotonic: () => 0 });
  diagnostics.record('identity-renew-failed', {
    identityStage: 'activity-instance',
    status: 503,
    providerStatus: 429,
    failure: 'http',
    token: 'secret-token',
    message: 'secret-url',
  });
  diagnostics.record('identity-renew-failed', { identityStage: 'unrecognized-sensitive-text' });
  const rows = diagnostics.snapshot().entries.filter(row => row.event === 'identity-renew-failed');
  assert.equal(rows[0].identityStage, 'activity-instance');
  assert.equal(rows[0].status, 503);
  assert.equal(rows[0].providerStatus, 429);
  assert.equal(rows[0].failure, 'http');
  assert.equal(Object.hasOwn(rows[1], 'identityStage'), false);
  assert.equal(JSON.stringify(rows).includes('secret'), false);
  assert.equal(PlaybackDiagnostics.requestKind('/api/watch/activity-renew'), 'identity');
});

test('clock sample resolves promptly, suppresses inflight duplicates, expires on timeout, and reacquires cleanly', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const clocks = [];
  let silences = 0;
  let sampleNum = 0;
  const transport = new WatchTransport({
    url: 'wss://example.test/watch-socket',
    WebSocket: MockSocket,
    identity: () => ({ token: 'tok', csrf: 'csr' }),
    beginClock: () => ({ sample: ++sampleNum }),
    onClock: (msg, ex) => clocks.push({ msg, ex }),
    onSilence: () => silences++,
    clockTimeoutMs: 40,
    heartbeatTimeoutMs: 300,
  });
  t.after(() => transport.close());

  await transport.connect();
  const socket = transport.socket;
  assert.equal(socket.sent[0].type, 'hello');
  assert.equal(socket.sent[0].protocol, PROTOCOL_VERSION);
  assert.equal(transport.ready, true);

  // 1. Initial clock sample resolves promptly and cleans up pending entry
  const firstClocks = socket.sent.filter(m => m.type === 'clock');
  assert.equal(firstClocks.length, 1);
  const firstId = firstClocks[0].id;

  // While clock is inflight, duplicate clock calls do not send another request
  transport.clock();
  assert.equal(socket.sent.filter(m => m.type === 'clock').length, 1);

  // Prompt resolution
  socket.receive({
    type: 'clock',
    id: firstId,
    serverNow: 500,
    timing: { serverReceivedAt: 200, serverSentAt: 205, serverProcessingMs: 5 },
  });
  assert.equal(clocks.length, 1);
  assert.equal(clocks[0].ex.sample, 1);
  assert.equal(transport.pending.size, 0);

  // 2. Second clock sample: test expiry and reacquisition
  transport.clock();
  const secondClocks = socket.sent.filter(m => m.type === 'clock');
  assert.equal(secondClocks.length, 2);
  const secondId = secondClocks[1].id;

  // Wait for the clock sample expiry (40ms)
  t.mock.timers.tick(60);
  assert.equal(transport.pending.has(secondId), false, 'expired clock sample is removed from pending');
  assert.equal(socket.readyState, 1, 'socket remains open after clock sample expiry');
  assert.equal(silences, 1, 'a silent connection is reported before heartbeat expiry');

  // Next clock call can send immediately without waiting for 30s heartbeat
  transport.clock();
  const thirdClocks = socket.sent.filter(m => m.type === 'clock');
  assert.equal(thirdClocks.length, 3, 'fresh clock sample is sent promptly');
  const thirdId = thirdClocks[2].id;
  assert.notEqual(thirdId, secondId);

  // Stale clock response arriving after expiry is ignored
  socket.receive({ type: 'clock', id: secondId, serverNow: 999, timing: {} });
  assert.equal(clocks.length, 1, 'stale response does not call onClock');

  // Fresh clock response is accepted
  socket.receive({ type: 'clock', id: thirdId, serverNow: 1000, timing: {} });
  assert.equal(clocks.length, 2);
  assert.equal(clocks[1].ex.sample, 3);
});

test('socket liveness timeout resets on healthy traffic and closes socket when deadline expires', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const closes = [];
  const transport = new WatchTransport({
    url: 'wss://example.test/watch-socket',
    WebSocket: MockSocket,
    identity: () => ({ token: 'tok', csrf: 'csr' }),
    onClose: detail => closes.push(detail),
    clockTimeoutMs: 20,
    heartbeatTimeoutMs: 60,
  });
  t.after(() => transport.close());
  await transport.connect();
  const socket = transport.socket;

  // Send periodic state messages from server every 25ms for 75ms total (longer than 60ms heartbeat)
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(25);
    socket.receive({ type: 'lobby', version: i, identity: {}, rooms: [] });
  }
  assert.equal(socket.readyState, 1, 'socket remains open because messages arrived');

  t.mock.timers.tick(59);
  assert.equal(socket.readyState, 1, 'socket remains open until the new deadline');
  t.mock.timers.tick(1);
  assert.equal(socket.readyState, 3, 'socket closed on heartbeat timeout');
  assert.equal(socket.closeCode, 4000);
  assert.equal(socket.closeReason, 'Server heartbeat timed out');
});

test('real WebSocket server integration verifies the handshake, clock exchanges, requests and a protocol mismatch', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'hello') {
        if (msg.token === 'outdated') {
          ws.send(JSON.stringify({ type: 'error', code: 'protocol', status: 426, message: 'Update this app.' }));
          ws.close(4010, 'Protocol mismatch');
        } else ws.send(JSON.stringify({ type: 'welcome', protocol: msg.protocol, connectionId: 1 }));
      } else if (msg.type === 'clock') {
        ws.send(
          JSON.stringify({
            type: 'clock',
            id: msg.id,
            serverNow: 12345,
            timing: { serverReceivedAt: 10, serverSentAt: 11, serverProcessingMs: 1, clockEpoch: 'epoch-1' },
          }),
        );
      } else if (msg.type === 'call') {
        ws.send(
          JSON.stringify(
            msg.op === 'me'
              ? { type: 'ack', id: msg.id, value: { ok: true, echo: msg.op } }
              : { type: 'error', id: msg.id, code: 'refused', status: 409, message: 'Not now', rejoin: true },
          ),
        );
      }
    });
  });

  const clocks = [];
  const transport = new WatchTransport({
    url: `ws://127.0.0.1:${port}`,
    identity: () => ({ token: 'test-token', csrf: 'csrf-123' }),
    beginClock: () => ({ t: Date.now() }),
    onClock: (msg, ex) => clocks.push({ msg, ex }),
    clockTimeoutMs: 1000,
    heartbeatTimeoutMs: 5000,
  });

  await transport.connect();
  assert.equal(transport.ready, true);

  // Request test
  assert.deepEqual(await transport.call('me'), { ok: true, echo: 'me' });
  await assert.rejects(transport.call('rooms.list'), { message: 'Not now', status: 409, rejoin: true });

  // Clock exchange test
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(clocks.length >= 1);
  assert.equal(clocks[0].msg.serverNow, 12345);

  transport.close();

  // A server that speaks another protocol version says so; the client reports it and stops retrying.
  const pushed = [];
  const outdated = new WatchTransport({
    url: `ws://127.0.0.1:${port}`,
    identity: () => ({ token: 'outdated' }),
    onMessage: message => pushed.push(message),
  });
  await assert.rejects(outdated.connect(), { code: 'protocol', status: 426, message: 'Update this app.' });
  assert.equal(pushed[0].code, 'protocol');
  assert.equal(outdated.stopped, true);
  assert.equal(outdated.retry, undefined);

  wss.close();
  await new Promise(resolve => server.close(resolve));
});

test('transport queues requests beyond the 8 in-flight limit FIFO without touching clock exchanges', async t => {
  const transport = new WatchTransport({
    url: 'wss://example.test/watch-socket',
    WebSocket: MockSocket,
    identity: () => ({ token: 'tok', csrf: 'csr' }),
  });
  t.after(() => transport.close());
  await transport.connect();
  const socket = transport.socket;

  const initialClock = socket.sent.find(m => m.type === 'clock');
  assert.ok(initialClock);
  socket.receive({ type: 'clock', id: initialClock.id, serverNow: 100, timing: {} });

  const calls = Array.from({ length: 10 }, (_, i) => transport.call('me', { args: { i } }));
  const callsSent = socket.sent.filter(m => m.type === 'call');
  assert.equal(callsSent.length, 8, 'only 8 requests are sent immediately');
  assert.equal(transport.pending.size, 8);
  transport.clock();
  assert.equal(socket.sent.filter(m => m.type === 'clock').length, 2, 'clock sends even while request window is full');

  for (let i = 0; i < 8; i++) socket.receive({ type: 'ack', id: callsSent[i].id, value: { i } });
  const drained = socket.sent.filter(m => m.type === 'call').slice(8);
  assert.equal(drained.length, 2, 'queued requests drain FIFO as replies arrive');
  for (let i = 0; i < 2; i++) socket.receive({ type: 'ack', id: drained[i].id, value: { i: i + 8 } });
  const results = await Promise.all(calls);
  assert.deepEqual(
    results.map(r => r.i),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  transport.close();
});
