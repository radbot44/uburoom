'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  https = require('node:https');
const { randomUUID } = require('node:crypto'),
  { once } = require('node:events');
const { WebSocket } = require('ws');
const { createApp } = require('../server/app');
const { requestByPath, hello } = require('./helpers/wire-paths');
const { PROTOCOL_VERSION, serverMessageError } = require('../shared/wire-protocol.mjs');
const certFile = path.join(__dirname, '../certs/server-cert.pem');

async function fixture(t, appOptions = {}) {
  const cert = fs.readFileSync(certFile),
    config = {
      cert,
      key: fs.readFileSync(path.join(__dirname, '../certs/server-key.pem')),
      publicUrl: 'https://localhost:6768',
      ownerId: 'demo-host',
      guildId: 'guild',
      channels: ['commands'],
      demo: true,
    };
  config.clientId = 'fixture';
  config.clientSecret = 'fixture-secret';
  const app = createApp(config, {
    ...appOptions,
    oauthFetch: async url =>
      new Response(
        JSON.stringify(
          String(url).endsWith('/token')
            ? { access_token: 'fixture', refresh_token: 'fixture', expires_in: 3600 }
            : { id: 'demo-host', username: 'Host' },
        ),
      ),
  });
  let allowed = true;
  app.access.connect({ isMember: () => allowed, refresh: async () => allowed, options: () => ({ available: true }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  config.publicUrl = 'https://localhost:' + app.server.address().port;
  t.after(() => app.close());
  const login = persona =>
    new Promise((resolve, reject) => {
      const req = https.request(
        config.publicUrl + '/api/watch/demo-login',
        { method: 'POST', ca: cert, headers: { Origin: config.publicUrl, 'Content-Type': 'application/json' } },
        res => {
          let raw = '';
          res.on('data', bytes => (raw += bytes));
          res.on('end', () => resolve(JSON.parse(raw)));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ persona }));
    });
  async function connect(identity, origin = config.publicUrl, cookie) {
    const ws = new WebSocket(config.publicUrl.replace('https:', 'wss:') + '/watch-socket', {
      ca: cert,
      origin,
      headers: cookie ? { Cookie: cookie } : {},
    });
    const events = [],
      waiting = new Map();
    let sequence = 0;
    ws.on('message', raw => {
      const message = JSON.parse(raw);
      events.push(message);
      assert.equal(serverMessageError(message), undefined, 'the server sends only well-formed messages');
      if (message.type === 'ack' || (message.type === 'error' && message.id !== undefined)) {
        const pending = waiting.get(message.id);
        if (pending) {
          waiting.delete(message.id);
          pending(message);
        }
      }
    });
    await once(ws, 'open');
    const authenticated = once(ws, 'message');
    ws.send(JSON.stringify(hello({ token: identity.token, csrf: identity.csrf })));
    const authMessage = JSON.parse((await authenticated)[0]);
    assert.equal(authMessage.type, 'welcome');
    assert.equal(authMessage.protocol, PROTOCOL_VERSION);
    assert.ok(Number.isSafeInteger(authMessage.connectionId) && authMessage.connectionId > 0);
    const ping = setInterval(() => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'clock', id: 0 }));
    }, 1000);
    t.after(() => clearInterval(ping));
    return {
      ws,
      connectionId: authMessage.connectionId,
      events,
      stopClock: () => clearInterval(ping),
      send: message =>
        new Promise(resolve => {
          const id = ++sequence;
          waiting.set(id, resolve);
          ws.send(JSON.stringify({ ...message, id }));
        }),
      // Requests named by resource path, as these tests were written (helpers/wire-paths.js).
      async call(route, data) {
        const { status, body } = await requestByPath(this.send, route, data);
        return { status, value: body };
      },
    };
  }
  return {
    app,
    config,
    cert,
    login,
    connect,
    revoke: () => {
      allowed = false;
      app.entryPolicy.clear();
    },
  };
}
const tls = { skip: !fs.existsSync(certFile) };

test('a delayed control cannot seek or finish a replacement, even a replay of the same title', tls, async t => {
  const f = await fixture(t),
    { watch } = f.app;
  const movie = id => ({ id, title: 'Title ' + id, type: 'movie', duration: id === '101' ? 7200 : 1800 });
  const source = {
    configured: true,
    kind: 'plex',
    principal: 'fixture',
    allows: async () => true,
    visible: async () => true,
    playableItem: async id => movie(id),
    prepare: async id => ({ ...movie(id), provider: source, kind: 'plex', format: 'file', resources: new Map() }),
    stop: async () => {},
    close: async () => {},
    json: async () => ({ machineIdentifier: 'fixture' }),
  };
  watch.providers.list = [
    { kind: 'plex', id: 'fixture', root: source, identity: async () => 'fixture', scopeFor: async () => source },
  ];
  const host = await f.connect(await f.login('host')),
    guest = await f.connect(await f.login('guest'));
  t.after(() => {
    host.ws.terminate();
    guest.ws.terminate();
  });
  const roomId = (await host.call('/api/watch/rooms', { permissionPreset: 'queue' })).value.id,
    room = watch.rooms.get(roomId),
    queue = watch.roomState.queue,
    root = '/api/watch/rooms/' + roomId,
    h = randomUUID(),
    g = randomUUID();
  const view = async (client, viewer) => (await client.call(root + '?viewer=' + viewer)).value;
  const command = (viewerId, { epoch }, action, args) => ({
    type: 'command',
    roomId,
    viewerId,
    epoch,
    expiresAt: watch.clock.now() + 2500,
    command: { action, args },
  });
  const load = async mediaId => {
    const reply = await host.send(command(h, await view(host, h), 'media.load', { mediaId, quality: 'direct' }));
    assert.equal(reply.value?.status, 'applied', JSON.stringify(reply));
  };
  const initial = await view(host, h);
  await view(guest, g);
  await load('101');
  const setting = await host.send(command(h, initial, 'media.autoplay.set', { enabled: false }));
  assert.equal(setting.value?.status, 'applied', 'room settings survive a title change');
  const settings = (await host.call(root + '/settings')).value;
  assert.equal((await host.send(command(h, settings, 'media.pause'))).status, 409, 'settings cannot target playback');
  for (const [replacement, seconds] of [
    ['102', 3600], // Beyond the replacement's end, which would falsely mark it completed.
    ['101', 100], // Within the longer replacement.
    ['101', 200], // A new occurrence of the same movie.
  ]) {
    const before = await view(guest, g);
    const timely = await guest.send(command(g, before, 'media.seek.absolute', { seconds }));
    assert.equal(timely.value?.status, 'applied');
    assert.equal(watch.position(room), seconds);
    const held = command(g, before, 'media.seek.absolute', { seconds });
    await load(replacement);
    const current = queue.current(roomId),
      history = queue.history(roomId).items;
    assert.notEqual(room.mediaVersion, before.mediaVersion);
    assert.equal(current.mediaId, replacement);
    assert.ok(held.expiresAt > watch.clock.now());
    assert.equal((await guest.send(held)).status, 409);
    assert.equal((await guest.send(command(g, before, 'media.pause'))).status, 409);
    assert.equal(queue.current(roomId)?.id, current.id);
    assert.deepEqual(queue.history(roomId).items, history);
    assert.equal(watch.position(room), 0);
  }
});

test(
  'abnormal socket close retains viewer media and grant for prompt reconnect, then expires normally',
  tls,
  async t => {
    const f = await fixture(t),
      identity = await f.login('host'),
      first = await f.connect(identity);
    t.after(() => first.ws.terminate());
    const roomId = (await first.call('/api/watch/rooms', {})).value.id,
      viewerId = randomUUID(),
      route = '/api/watch/rooms/' + roomId;
    const initial = (await first.call(route + '?viewer=' + viewerId)).value;
    const loaded = await first.call(route + '/command', {
      epoch: initial.epoch,
      expiresAt: Date.now() + 2500,
      viewerId,
      command: { action: 'media.load', args: { mediaId: 'demo', quality: 'direct' } },
    });
    assert.equal(loaded.value.status, 'applied');
    const before = (await first.call(route + '?viewer=' + viewerId)).value;
    assert.ok(before.mediaUrl, 'media grant exists before disconnect');
    const room = f.app.watch.rooms.get(roomId),
      viewer = room.viewers.get(viewerId),
      media = viewer.media,
      oldSocket = viewer.watchSocket;
    assert.ok(media, 'server prepared viewer output');
    const disconnected = once(first.ws, 'close'),
      serverDisconnected = once(oldSocket, 'close');
    first.ws.terminate();
    await Promise.all([disconnected, serverDisconnected]);
    assert.equal(room.viewers.get(viewerId), viewer, 'abnormal closure does not evict the viewer');
    assert.equal(viewer.media, media, 'output survives unexpected close');
    assert.equal(await viewer.alive(), false, 'the old socket is no longer a live control transport');
    assert.equal(
      await viewer.reportingAuthorized(),
      true,
      'a closed socket does not revoke reporting credentials during grace',
    );
    assert.equal(room.disconnectedViewers.has(viewerId), false, 'no cold-rejoin record was created');
    const replacement = await f.connect(identity);
    t.after(() => replacement.ws.terminate());
    const after = (await replacement.call(route + '?viewer=' + viewerId)).value;
    assert.equal(room.viewers.get(viewerId), viewer, 'same viewer instance reattaches');
    assert.equal(viewer.media, media, 'Plex/media session is reused');
    assert.equal(after.streamVersion, before.streamVersion, 'no stream replacement');
    assert.equal(after.mediaUrl, before.mediaUrl, 'existing media grant stays usable');
    assert.equal(after.observationEpoch, before.observationEpoch, 'observation context remains stable');
    assert.notEqual(viewer.watchSocket, oldSocket, 'replacement server socket now owns viewer');
    assert.equal(viewer.watchSocket.readyState, 1);
    // A heartbeat timeout and an intermediary restarting can send a close
    // frame even though this tab intends to resume the same stream.
    let current = replacement;
    for (const [code, reason] of [
      [4000, 'Server heartbeat timed out'],
      [1012, 'Service restart'],
    ]) {
      const closed = once(viewer.watchSocket, 'close');
      current.ws.close(code, reason);
      assert.equal((await closed)[0], code);
      assert.ok(room.viewers.get(viewerId) === viewer, reason + ' preserves the viewer');
      const resumed = await f.connect(identity);
      t.after(() => resumed.ws.terminate());
      const joined = (await resumed.call(route + '?viewer=' + viewerId)).value;
      assert.equal(viewer.media, media);
      assert.equal(joined.streamVersion, before.streamVersion);
      assert.equal(joined.mediaUrl, before.mediaUrl);
      current = resumed;
    }
    const lostAgain = once(current.ws, 'close'),
      serverLostAgain = once(viewer.watchSocket, 'close');
    current.ws.terminate();
    await Promise.all([lostAgain, serverLostAgain]);
    assert.equal(room.viewers.get(viewerId), viewer);
    viewer.at = Date.now() - 11000;
    f.app.watch.review(room);
    assert.equal(room.viewers.has(viewerId), false, 'normal presence expiry releases the abandoned viewer');
    assert.equal(room.disconnectedViewers.has(viewerId), true, 'cold reconnect still needs a new stream');
  },
);

test('a socket tolerates a rejoin burst but not a sustained flood', () => {
  const { messageAllowance, MESSAGES_PER_SECOND, MESSAGE_BURST } = require('../server/watch-socket');
  const allowed = messageAllowance(0);
  // A rejoining page and its first actions, all at once.
  for (let i = 0; i < MESSAGE_BURST; i++) assert.equal(allowed(0), true);
  assert.equal(allowed(0), false);
  // The allowance refills at the average rate, and a steady client at that rate is never cut.
  assert.equal(allowed(1000 / MESSAGES_PER_SECOND), true);
  let at = 1000;
  for (let i = 0; i < 400; i++, at += 1000 / MESSAGES_PER_SECOND) assert.equal(allowed(at), true);
  // Twice the average rate exhausts the burst within a few seconds.
  const flood = messageAllowance(0);
  let cut = -1;
  for (let i = 0; i < 1000 && cut < 0; i++) if (!flood((i * 1000) / (2 * MESSAGES_PER_SECOND))) cut = i;
  assert.ok(cut > MESSAGE_BURST && cut < 3 * MESSAGE_BURST, `cut after ${cut}`);
});

test(
  'two viewers keep clock replies and their media grants while a membership recheck stalls',
  { ...tls, timeout: 6000 },
  async t => {
    const f = await fixture(t);
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(undefined));
    let answer = true,
      checks = 0;
    f.app.access.connect({
      isMember: () => false,
      refresh: () => {
        checks++;
        return answer;
      },
    });
    const host = await f.connect(await f.login('host')),
      guest = await f.connect(await f.login('guest'));
    t.after(() => {
      host.ws.terminate();
      guest.ws.terminate();
    });
    const roomId = (await host.call('/api/watch/rooms', {})).value.id;
    const route = '/api/watch/rooms/' + roomId;
    const viewers = [host, guest].map(client => ({ client, viewerId: randomUUID() }));
    const view = async ({ client, viewerId }) => (await client.call(route + '?viewer=' + viewerId)).value;
    const initial = await view(viewers[0]);
    const loaded = await host.call(route + '/command', {
      viewerId: viewers[0].viewerId,
      epoch: initial.epoch,
      expiresAt: Date.now() + 2500,
      command: { action: 'media.load', args: { mediaId: 'demo', quality: 'direct' } },
    });
    assert.equal(loaded.value.status, 'applied');
    const before = await Promise.all(viewers.map(view));
    const room = f.app.watch.rooms.get(roomId);
    const userId = room.viewers.get(viewers[1].viewerId).userId;
    f.config.roomAdministrators = { discord: [], plex: [], discordRoles: ['100000000000000099'] };
    f.app.access.raw().hasRole = () => false;
    const prior = checks;
    answer = pending.promise;
    f.app.entryPolicy.confirmed.get(userId).recheck = 0;
    const clock = ({ client }) => {
      const received = Promise.withResolvers();
      const onMessage = raw => {
        const message = JSON.parse(raw);
        if (message.type !== 'clock' || message.id !== 99) return;
        client.ws.off('message', onMessage);
        received.resolve();
      };
      client.ws.on('message', onMessage);
      client.ws.send(JSON.stringify({ type: 'clock', id: 99 }));
      return received.promise;
    };
    await Promise.all(viewers.map(clock));
    const during = await Promise.all(viewers.map(view));
    const paused = await host.call(route + '/command', {
      viewerId: viewers[0].viewerId,
      epoch: during[0].epoch,
      expiresAt: Date.now() + 2500,
      command: { action: 'media.pause', args: {} },
    });
    assert.equal(paused.value.status, 'applied');
    assert.equal(checks, prior + 1);
    assert.equal(room.viewers.size, 2);
    for (const [i, state] of before.entries()) {
      assert.ok(state.mediaUrl);
      assert.equal(during[i].mediaUrl, state.mediaUrl);
      assert.equal(during[i].streamVersion, state.streamVersion);
    }
    const closed = once(guest.ws, 'close');
    answer = false;
    pending.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    guest.ws.send(JSON.stringify({ type: 'clock', id: 100 }));
    assert.equal((await closed)[0], 4003);
    assert.equal((await view(viewers[0])).mediaUrl, before[0].mediaUrl);
  },
);

test('native WebSocket pongs retain room presence without JavaScript clock messages', tls, async t => {
  // A one-second idle deadline, pinged every 100 ms, stands in for the production ten seconds.
  const f = await fixture(t, { socketTiming: { idleMs: 1000, livenessMs: 100 } }),
    guest = await f.connect(await f.login('guest'));
  t.after(() => guest.ws.close());
  guest.stopClock();
  const roomId = (await guest.call('/api/watch/rooms', {})).value.id,
    viewer = randomUUID();
  await guest.call('/api/watch/rooms/' + roomId + '?viewer=' + viewer);
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(guest.ws.readyState, 1, 'a throttled tab remains connected beyond the idle deadline');
  const presence = f.app.watch.rooms.get(roomId)?.viewers.get(viewer);
  assert.ok(presence, 'same viewer survives');
  assert.ok(Date.now() - presence.at < 500, 'native pongs refresh viewer presence');
  f.revoke();
  const closed = once(guest.ws, 'close');
  assert.equal((await closed)[0], 4003, 'server publication still rechecks authorization without client clocks');
});

test('lobby browsing needs no room; private creation never exposes the room to another member', tls, async t => {
  const f = await fixture(t),
    host = await f.connect(await f.login('host')),
    guest = await f.connect(await f.login('guest'));
  assert.equal((await guest.call('/api/watch/library')).status, 200);
  assert.equal(f.app.watch.rooms.size, 0, 'browsing does not create a room');
  assert.equal((await host.call('/api/watch/rooms', { visibility: 'invalid' })).status, 400);
  assert.equal(f.app.watch.rooms.size, 0);
  const roomId = (await host.call('/api/watch/rooms', { visibility: 'private' })).value.id;
  assert.equal(f.app.watch.rooms.get(roomId).visibility, 'private');
  assert.equal(Object.hasOwn(f.app.watch.rooms.get(roomId), 'enabled'), false);
  assert.deepEqual((await guest.call('/api/watch/rooms')).value.rooms, []);
  assert.equal((await guest.call('/api/watch/rooms/' + roomId + '?viewer=' + randomUUID())).status, 403);
  assert.equal((await guest.call('/api/watch/library?room=' + roomId)).status, 403);
  assert.equal((await guest.call('/api/watch/library?room=missing')).status, 403);
  assert.equal((await guest.call('/api/watch/library?session=' + roomId)).status, 403);
  assert.equal((await guest.call('/api/watch/library')).status, 200, 'lobby reads do not grant room control');
  host.ws.close();
  guest.ws.close();
});
test('closing a room tells the closing tab and other viewers their subscription ended', tls, async t => {
  const f = await fixture(t);
  const host = await f.connect(await f.login('host'));
  const guest = await f.connect(await f.login('guest'));
  t.after(() => {
    host.ws.close();
    guest.ws.close();
  });
  const roomId = (await host.call('/api/watch/rooms', {})).value.id;
  const route = '/api/watch/rooms/' + roomId;
  const joined = await host.call(route + '?viewer=' + randomUUID());
  assert.equal(joined.status, 200);
  assert.equal((await guest.call(route + '?viewer=' + randomUUID())).status, 200);

  assert.equal((await host.call(route + '/close', { epoch: joined.value.epoch })).status, 200);
  for (const tab of [host, guest]) {
    assert.equal((await tab.send({ type: 'resync' })).type, 'ack');
    assert.ok(tab.events.some(event => event.type === 'error' && event.code === 'room' && event.roomId === roomId));
  }
});

test(
  'watch socket pushes shared Engine commands, rejects stale/foreign viewers, hides private rooms and preserves reconnect security',
  tls,
  async t => {
    const f = await fixture(t),
      host = await f.connect(await f.login('host'));
    let guest = await f.connect(await f.login('guest'));
    const roomId = (await host.call('/api/watch/rooms', {})).value.id,
      viewer = randomUUID(),
      guestId = randomUUID();
    const target = '/api/watch/rooms/' + roomId;
    let state = (await host.call(target + '?viewer=' + viewer)).value;
    await guest.call(target + '?viewer=' + guestId);
    const command = (client, command, extra = {}) =>
      client.call(target + '/command', {
        epoch: state.epoch,
        expiresAt: Date.now() + 2500,
        viewerId: viewer,
        command,
        ...extra,
      });
    assert.equal(
      (await command(guest, { action: 'media.pause' })).status,
      400,
      'a different account cannot claim the host viewer',
    );
    assert.equal(
      (
        await command(
          host,
          { action: 'room.visibility', args: { visibility: 'public' } },
          { expiresAt: Date.now() - 1 },
        )
      ).status,
      409,
    );
    const before = guest.events.length;
    assert.equal(
      (await command(host, { action: 'room.visibility', args: { visibility: 'public' } })).value.status,
      'applied',
    );
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(
      guest.events.slice(before).some(message => message.type === 'room' && message.state.visibility === 'public'),
      'other viewer receives a pushed state without requesting it',
    );
    state = (await host.call(target + '?viewer=' + viewer)).value;
    assert.equal(state.visibility, 'public');
    const guestClosed = once(guest.ws, 'close');
    guest.ws.close(1000);
    await guestClosed;
    await new Promise(resolve => setTimeout(resolve, 30));
    const closed = once(host.ws, 'close');
    host.ws.close(1000);
    await closed;
    await new Promise(resolve => setTimeout(resolve, 30));
    const room = f.app.watch.rooms.get(roomId);
    assert.equal(Object.hasOwn(room, 'enabled'), false);
    assert.ok(room.disconnectedViewers.has(viewer));
    const rejoined = await f.connect(await f.login('host'));
    state = (await rejoined.call(target + '?viewer=' + viewer)).value;
    assert.equal(Object.hasOwn(state, 'enabled'), false, 'rejoined watch state has no obsolete consent field');
    guest = await f.connect(await f.login('guest'));
    await guest.call(target + '?viewer=' + guestId);
    assert.equal(
      (await command(rejoined, { action: 'room.visibility', args: { visibility: 'private' } })).value.status,
      'applied',
    );
    assert.deepEqual((await guest.call('/api/watch/rooms')).value.rooms, []);
    assert.equal((await guest.call(target + '?viewer=' + guestId)).status, 403);
    f.revoke();
    const denied = once(guest.ws, 'close');
    guest.ws.send(JSON.stringify({ type: 'clock', id: 999 }));
    assert.equal((await denied)[0], 4003);
  },
);

test('watch socket isolates syncSpread history and rejects viewer-spoofed telemetry', tls, async t => {
  const f = await fixture(t),
    host = await f.connect(await f.login('host')),
    guest = await f.connect(await f.login('guest'));
  t.after(() => {
    host.ws.close();
    guest.ws.close();
  });
  const roomId = (await host.call('/api/watch/rooms', {})).value.id,
    hostViewer = randomUUID(),
    guestViewer = randomUUID(),
    path = '/api/watch/rooms/' + roomId;
  await host.call(path + '?viewer=' + hostViewer);
  await guest.call(path + '?viewer=' + guestViewer);
  const room = f.app.watch.rooms.get(roomId),
    hostPresence = room.viewers.get(hostViewer);
  const mediaVersion = room.mediaVersion,
    streamVersion = randomUUID();
  hostPresence.streamVersion = streamVersion;
  // The viewer spread is for the people who run the room.
  room.syncSpread = { mediaVersion, samples: [], taken: 12, summary: { p50Ms: 5, p95Ms: 9 } };
  assert.deepEqual((await host.call(path + '?viewer=' + hostViewer)).value.syncSpread, { p50Ms: 5, p95Ms: 9 });
  assert.equal(Object.hasOwn((await guest.call(path + '?viewer=' + guestViewer)).value, 'syncSpread'), false);
  const syncRequest = { type: 'call', op: 'room.sync', roomId, args: { minutes: 5 } };
  assert.deepEqual((await host.send(syncRequest)).value.samples, []);
  assert.equal((await guest.send(syncRequest)).status, 403, 'an admitted viewer cannot read room sync history');
  // Telemetry already in flight when a viewer leaves must not cost the socket.
  host.ws.send(
    JSON.stringify({
      type: 'quality',
      roomId,
      viewerId: randomUUID(),
      mediaVersion,
      streamVersion,
      status: 'paused',
      reason: 'paused',
    }),
  );
  assert.equal(
    (await host.call(path + '?viewer=' + hostViewer)).status,
    200,
    'stale telemetry keeps the control socket',
  );
  const guestClosed = once(guest.ws, 'close');
  guest.ws.send(
    JSON.stringify({
      type: 'quality',
      roomId,
      viewerId: hostViewer,
      mediaVersion,
      streamVersion,
      status: 'playing',
      score: 0.1,
    }),
  );
  assert.equal((await guestClosed)[0], 4003, 'a viewer cannot claim another viewer identity');
  assert.equal(hostPresence.syncQuality, undefined, 'the foreign update did not write owner telemetry');
});

test(
  'watch socket validates upgrade paths, origin, and credentials, destroying invalid sockets promptly',
  tls,
  async t => {
    const f = await fixture(t);
    const baseWss = f.config.publicUrl.replace('https:', 'wss:');

    // Cross-origin upgrade rejection
    const foreign = new WebSocket(baseWss + '/watch-socket', { ca: f.cert, origin: 'https://elsewhere.invalid' });
    foreign.on('error', () => {});
    await new Promise(resolve => foreign.once('close', resolve));

    // Invalid auth credentials
    for (const auth of [hello({ token: 'a'.repeat(64) }), hello({ csrf: 'b'.repeat(64) })]) {
      const ws = new WebSocket(baseWss + '/watch-socket', { ca: f.cert, origin: f.config.publicUrl });
      await once(ws, 'open');
      const closed = once(ws, 'close');
      ws.send(JSON.stringify(auth));
      assert.equal((await closed)[0], 4003);
    }

    // A client speaking another protocol version is told so before any sign-in.
    for (const outdated of [
      { type: 'auth', token: 'a'.repeat(64) },
      { ...hello({}), protocol: PROTOCOL_VERSION + 1 },
    ]) {
      const ws = new WebSocket(baseWss + '/watch-socket', { ca: f.cert, origin: f.config.publicUrl });
      await once(ws, 'open');
      const told = once(ws, 'message'),
        closed = once(ws, 'close');
      ws.send(JSON.stringify(outdated));
      const message = JSON.parse((await told)[0]);
      assert.equal(message.type, 'error');
      assert.equal(message.code, 'protocol');
      assert.deepEqual(message.supported, [PROTOCOL_VERSION]);
      assert.equal((await closed)[0], 4010);
    }

    // Unsupported upgrade paths and query variants destroyed promptly
    for (const target of ['/wrong-path', '/watch-socket?variant=1', '/watch-socket/extra', '/']) {
      const ws = new WebSocket(baseWss + target, { ca: f.cert, origin: f.config.publicUrl });
      t.after(() => {
        try {
          ws.terminate();
        } catch {}
      });
      ws.on('error', () => {});
      const closed = await Promise.race([
        new Promise(resolve => ws.once('close', () => resolve(true))),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Upgrade socket hung on ' + target)), 1500)),
      ]);
      assert.equal(closed, true);
    }
    const valid = await f.connect(await f.login('host'));
    t.after(() => valid.ws.close());
    assert.equal(valid.ws.readyState, 1);
  },
);

test('cookie socket authentication requires CSRF and logout invalidates the active connection', tls, async t => {
  const f = await fixture(t);
  const http = (route, headers = {}, data) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        f.config.publicUrl + route,
        {
          ca: f.cert,
          method: data === undefined ? 'GET' : 'POST',
          headers: { Origin: f.config.publicUrl, 'Content-Type': 'application/json', ...headers },
        },
        res => {
          let raw = '';
          res.on('data', bytes => (raw += bytes));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              raw,
              value: res.headers['content-type']?.includes('json') ? JSON.parse(raw) : undefined,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(data === undefined ? undefined : JSON.stringify(data));
    });
  const begin = await http('/auth/discord'),
    state = new URL(begin.headers.location).searchParams.get('state');
  const auth = await http('/auth/callback?code=fixture&state=' + state, {
    Cookie: begin.headers['set-cookie'][0].split(';')[0],
  });
  const cookie = auth.headers['set-cookie'][0].split(';')[0],
    identity = (await http('/api/watch/me', { Cookie: cookie })).value;
  const bad = new WebSocket(f.config.publicUrl.replace('https:', 'wss:') + '/watch-socket', {
    ca: f.cert,
    origin: f.config.publicUrl,
    headers: { Cookie: cookie },
  });
  await once(bad, 'open');
  const closed = once(bad, 'close');
  bad.send(JSON.stringify(hello({ csrf: 'wrong' })));
  assert.equal((await closed)[0], 4003);
  const good = await f.connect(identity, f.config.publicUrl, cookie);
  const created = await good.call('/api/watch/rooms', {});
  assert.equal(created.status, 201);
  assert.equal((await http('/api/logout', { Cookie: cookie, 'X-CSRF-Token': identity.csrf }, {})).status, 200);
  const revoked = once(good.ws, 'close');
  good.ws.send(JSON.stringify({ type: 'clock', id: 100 }));
  assert.equal((await revoked)[0], 4003);
});

test('watch socket updates watchHeaders when client re-authenticates with renewed token', tls, async t => {
  const f = await fixture(t),
    identity = await f.login('host');
  const client = await f.connect(identity);
  t.after(() => client.ws.close());

  const roomId = (await client.call('/api/watch/rooms', {})).value.id;
  const viewerId = randomUUID();
  await client.call(`/api/watch/rooms/${roomId}?viewer=${viewerId}`);
  const viewer = f.app.watch.rooms.get(roomId).viewers.get(viewerId);
  assert.ok(viewer?.watchSocket);
  assert.equal(viewer.watchSocket.watchHeaders.authorization, 'Bearer ' + identity.token);

  const renewed = await f.login('host');
  assert.notEqual(renewed.token, identity.token);

  client.ws.send(JSON.stringify(hello({ token: renewed.token, csrf: renewed.csrf })));
  await new Promise(resolve => {
    const handler = raw => {
      const msg = JSON.parse(raw);
      if (msg.type === 'welcome') {
        client.ws.off('message', handler);
        resolve();
      }
    };
    client.ws.on('message', handler);
  });

  assert.equal(viewer.watchSocket.watchHeaders.authorization, 'Bearer ' + renewed.token);
});

test(
  'an idle room with ten viewers is sent no state between resyncs, and a change reaches only its room',
  tls,
  async t => {
    const f = await fixture(t);
    const identities = [await f.login('host'), await f.login('guest'), await f.login('guest2')];
    const tabs = [];
    for (let i = 0; i < 10; i++) tabs.push({ client: await f.connect(identities[i % 3]), viewerId: randomUUID() });
    const bystander = await f.connect(identities[1]);
    t.after(() => {
      for (const tab of tabs) tab.client.ws.terminate();
      bystander.ws.terminate();
    });
    const host = tabs[0],
      roomId = (await host.client.call('/api/watch/rooms', {})).value.id,
      route = '/api/watch/rooms/' + roomId;
    let state;
    for (const tab of tabs) {
      const joined = await tab.client.call(route + '?viewer=' + tab.viewerId + '&quality=direct');
      assert.equal(joined.status, 200);
    }
    // A host's further tabs rotate the room's command epoch; read it once everyone is in.
    state = (await host.client.call(route + '?viewer=' + host.viewerId)).value;
    const command = action =>
      host.client.call(route + '/command', {
        epoch: state.epoch,
        expiresAt: Date.now() + 2500,
        viewerId: host.viewerId,
        command: action,
      });
    assert.equal(
      (await command({ action: 'media.load', args: { mediaId: 'demo', quality: 'direct' } })).value.status,
      'applied',
    );
    state = (await host.client.call(route + '?viewer=' + host.viewerId)).value;
    for (const tab of tabs)
      await tab.client.call(route + '/ready', {
        viewerId: tab.viewerId,
        mediaVersion: state.mediaVersion,
        ready: true,
        readinessVersion: state.readinessVersion,
      });
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(f.app.watch.rooms.get(roomId).state.paused, false, 'the room is playing');
    const pushes = client => client.events.filter(e => ['room', 'viewer', 'lobby'].includes(e.type));
    for (const tab of tabs) tab.client.events.length = 0;
    bystander.events.length = 0;
    // Three seconds of playback: clocks and pongs keep everyone present; nothing changes.
    await new Promise(resolve => setTimeout(resolve, 3000));
    for (const tab of tabs) {
      assert.ok(
        tab.client.events.some(e => e.type === 'clock'),
        'each tab kept exchanging clock samples',
      );
      assert.deepEqual(pushes(tab.client), [], 'an idle room pushes nothing');
    }
    assert.equal(f.app.watch.rooms.get(roomId).viewers.size, 10, 'everyone stayed in the room');
    const watch = f.app.watch,
      room = watch.rooms.get(roomId);
    const version = watch.roomVersion(room);
    assert.equal((await command({ action: 'media.volume.set', args: { percent: 23 } })).value.status, 'applied');
    assert.equal(watch.roomVersion(room), version, 'personal volume does not advance the shared version');
    assert.deepEqual(
      pushes(host.client).map(event => event.type),
      ['viewer'],
      'the viewer lane precedes its ack',
    );
    assert.equal(pushes(host.client)[0].state.volume, 23);
    for (const tab of tabs.slice(1)) assert.deepEqual(pushes(tab.client), []);
    host.client.events.length = 0;
    // One change: every tab in the room gets the room lane once; nobody is sent the lobby or their own lane.
    assert.equal((await command({ action: 'media.pause' })).value.status, 'applied');
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const tab of tabs)
      assert.deepEqual(
        pushes(tab.client).map(e => e.type),
        ['room'],
        'a pause is one room message per tab',
      );
    assert.deepEqual(
      pushes(bystander).map(event => event.type),
      ['lobby'],
      'a connection outside the room hears once that it paused',
    );
    // A scheduled pause can fall due inside admission for the next personal
    // edit. Its room update must survive even without an additional journal entry.
    for (const tab of tabs) tab.client.events.length = 0;
    room.state.paused = false;
    room.pauseAt = watch.clock.now() - 1;
    assert.equal((await command({ action: 'media.mute' })).value.status, 'applied');
    assert.equal(room.pauseAt, undefined);
    assert.deepEqual(
      pushes(host.client).map(event => event.type),
      ['room', 'viewer'],
    );
    assert.equal(pushes(host.client)[0].state.state.paused, true);
    const guest = tabs[1].client;
    for (let n = 0; !pushes(guest).length && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(
      pushes(guest).map(event => event.type),
      ['room'],
    );
    host.client.events.length = 0;
    assert.equal((await host.client.send({ type: 'resync' })).type, 'ack');
    assert.deepEqual(
      pushes(host.client)
        .filter(e => e.type !== 'lobby')
        .map(e => e.type),
      ['room', 'viewer'],
    );
    assert.equal(pushes(host.client).find(e => e.type === 'viewer').state.muted, true);
  },
);

// A server whose room work is scripted, to exercise the connection's own publication rules.
async function scripted(operations, options = {}) {
  const http = require('node:http'),
    { watchSockets } = require('../server/watch-socket');
  const { WatchTransport } = require('../web/watch-transport');
  const server = http.createServer(),
    roomId = '11111111-1111-4111-8111-111111111111',
    otherRoomId = '33333333-3333-4333-8333-333333333333',
    viewerId = '22222222-2222-4222-8222-222222222222';
  const room = { roomId, viewers: new Map([[viewerId, { viewerId }]]) },
    lanes = { version: 1, stamp: 'stream', room: { mediaVersion: 'm' }, viewer: { mediaVersion: 'm' } };
  const messages = [];
  const sockets = watchSockets({
    server,
    config: { publicUrl: 'http://fixture.invalid' },
    routes: {
      clockEpoch: 'fixture',
      authorized: async () => ({ actor: { userId: 'fixture' } }),
      operations: {
        join: async () => ({ status: 200, value: lanes }),
        lanes: async () => ({ status: 200, value: lanes }),
        lobby: async () => ({ status: 200, value: { identity: {}, rooms: [] } }),
        call: async () => ({ status: 200, value: {} }),
        ...operations(lanes),
      },
    },
    watch: {
      clock: { now: () => Date.now() },
      rooms: new Map([
        [roomId, room],
        [otherRoomId, { ...room, roomId: otherRoomId }],
      ]),
      roomVersion: () => 1,
      viewerStamp: () => 'stream',
      changed() {},
      disconnected() {},
      present: () => true,
      roomState: { startRecovery() {}, people: { reserve() {}, enter() {} } },
    },
    hub: {
      dispatch: async () => {},
      logger: { debug() {}, info() {}, warn() {} },
      directory: { connected() {}, disconnected() {} },
    },
    throttle: () => true,
    // The slow resync, sped up: it is what publishes here, since nothing changes.
    resyncMs: 100,
    ...options,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  class Client extends WebSocket {
    constructor(url) {
      super(url, { origin: 'http://fixture.invalid' });
    }
  }
  const transport = new WatchTransport({
    url: 'ws://127.0.0.1:' + server.address().port + '/watch-socket',
    identity: () => ({}),
    WebSocket: Client,
    onMessage: message => messages.push(message),
  });
  await transport.connect();
  await transport.join(roomId, viewerId, {});
  return {
    transport,
    messages,
    roomId,
    otherRoomId,
    viewerId,
    async close() {
      transport.close();
      sockets.close();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test('only pending requests and publications follow later room or socket cancellation', { timeout: 3000 }, async t => {
  const completed = [],
    pending = [],
    started = Promise.withResolvers();
  let hold = false;
  async function work({ signal }) {
    if (!hold) {
      completed.push(signal);
      return;
    }
    const cancelled = once(signal, 'abort');
    pending.push(cancelled);
    if (pending.length === 2) started.resolve();
    await cancelled;
  }
  const f = await scripted(
    lanes => ({
      async call(context) {
        await work(context);
        return { status: 200, value: {} };
      },
      async lanes(context) {
        await work(context);
        return { status: 200, value: lanes };
      },
    }),
    { resyncMs: Infinity },
  );
  t.after(() => f.close());
  // Keep the finished signals observable so cleanup cannot rely on a GC turn.
  for (let i = 0; i < 12; i++) {
    await f.transport.call('me');
    await f.transport.resync();
  }
  assert.equal(completed.length, 24);
  await f.transport.join(f.otherRoomId, f.viewerId, {});
  assert.ok(
    completed.every(signal => !signal.aborted),
    'switching rooms must leave settled projections detached',
  );

  hold = true;
  const dropped = [assert.rejects(f.transport.call('me')), assert.rejects(f.transport.resync())];
  await started.promise;
  f.transport.close();
  await Promise.all([...pending, ...dropped]);
  assert.ok(
    completed.every(signal => !signal.aborted),
    'disconnect must leave settled work detached',
  );
});

test('explicit resync reports refusal and deadline, then publishes both lanes before success', async t => {
  let mode = 'unavailable';
  const f = await scripted(
    lanes => ({
      async lanes(context) {
        if (mode === 'unavailable') return { status: 503, value: { error: 'Fixture projection failed' } };
        if (mode === 'denied') return { status: 403, value: { error: 'Fixture revoked access' } };
        if (mode === 'rejoin') return { status: 409, value: { error: 'Join again', rejoin: true } };
        if (mode === 'hold')
          await new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true }));
        return { status: 200, value: lanes };
      },
    }),
    { publishTimeoutMs: 75, resyncMs: Infinity },
  );
  t.after(() => f.close());
  await assert.rejects(f.transport.resync(), { status: 503, message: 'Fixture projection failed' });
  assert.ok(
    f.messages.some(
      message => message.code === 'unavailable' && message.roomId === f.roomId && message.viewerId === f.viewerId,
    ),
  );
  assert.equal(f.transport.ready, true);
  mode = 'hold';
  await assert.rejects(f.transport.resync(), { status: 503 });
  mode = 'healthy';
  f.messages.length = 0;
  assert.ok(Number.isFinite((await f.transport.resync()).serverNow));
  assert.deepEqual(
    f.messages
      .filter(message => ['room', 'viewer'].includes(message.type))
      .slice(-2)
      .map(message => message.type),
    ['room', 'viewer'],
  );
  mode = 'rejoin';
  await assert.rejects(f.transport.resync(), { status: 409, rejoin: true });
  mode = 'denied';
  await assert.rejects(f.transport.resync(), { status: 403, rejoin: false });
});

test('overlapping explicit refreshes survive another waiter canceling and retire on room switch', async t => {
  let projected;
  const hold = () => new Promise(resolve => (projected = resolve));
  let started = hold();
  const f = await scripted(
    lanes => ({
      async lanes(context, roomId) {
        if (roomId.endsWith('1111') && projected) {
          const release = Promise.withResolvers();
          context.signal.addEventListener('abort', release.resolve, { once: true });
          projected(release.resolve);
          projected = undefined;
          await release.promise;
        }
        return { status: 200, value: lanes };
      },
    }),
    { resyncMs: Infinity },
  );
  t.after(() => f.close());
  const wire = [];
  f.transport.socket.on('message', raw => wire.push(JSON.parse(raw)));
  const cancel = new AbortController();
  const abandoned = assert.rejects(f.transport.resync({ signal: cancel.signal }));
  const release = await started;
  const remaining = f.transport.resync();
  cancel.abort();
  await abandoned;
  await new Promise(resolve => {
    f.transport.socket.once('pong', resolve);
    f.transport.socket.ping();
  });
  release();
  await remaining;
  assert.equal(
    wire.filter(message => message.type === 'ack' || (message.type === 'error' && message.id != null)).length,
    1,
  );

  started = hold();
  const displaced = f.transport.resync();
  const refused = assert.rejects(displaced, { status: 409 });
  await started;
  wire.length = 0;
  await f.transport.join(f.otherRoomId, f.viewerId, {});
  await refused;
  assert.equal(
    wire.some(message => ['room', 'viewer'].includes(message.type) && message.roomId === f.roomId),
    false,
  );
});

test('a slow room publication retries without telling a healthy browser it disconnected', async () => {
  let calls = 0;
  const f = await scripted(
    lanes => ({
      async lanes(context) {
        if (++calls === 1)
          await new Promise((_, reject) =>
            context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true }),
          );
        return { status: 200, value: lanes };
      },
    }),
    { publishTimeoutMs: 50 },
  );
  try {
    await new Promise(resolve => setTimeout(resolve, 2300));
    assert.equal(f.messages.filter(message => message.type === 'error').length, 0);
    assert.ok(
      f.messages.some(message => message.type === 'room') && f.messages.some(message => message.type === 'viewer'),
      'the retried publication delivers both lanes, with nothing having changed: a resync',
    );
    assert.ok(calls >= 2);
    assert.equal(f.transport.socket.readyState, 1);
  } finally {
    await f.close();
  }
});

test('cancelled library work releases admission and stalled discovery cannot block room publication', async () => {
  let cancelled = 0,
    published = 0,
    releaseLobby;
  const lobby = new Promise(resolve => (releaseLobby = resolve));
  const f = await scripted(lanes => ({
    async lanes() {
      published++;
      return { status: 200, value: lanes };
    },
    async lobby() {
      await lobby;
      return { status: 200, value: { identity: {}, rooms: [] } };
    },
    async call(context, op) {
      if (op === 'library.browse')
        await new Promise((resolve, reject) =>
          context.signal.addEventListener(
            'abort',
            () => {
              cancelled++;
              reject(context.signal.reason);
            },
            { once: true },
          ),
        );
      return { status: 200, value: {} };
    },
  }));
  try {
    for (let i = 0; i < 10; i++) {
      const abort = new AbortController(),
        request = f.transport.call('library.browse', { args: { q: String(i) } }, { signal: abort.signal });
      const rejected = assert.rejects(request);
      await new Promise(resolve => setTimeout(resolve, 20));
      abort.abort();
      await rejected;
    }
    assert.deepEqual(await f.transport.call('me'), {});
    await new Promise(resolve => setTimeout(resolve, 2100));
    assert.equal(cancelled, 10);
    assert.ok(published >= 2, 'the room lanes are resynced while the lobby is still stalled');
    assert.equal(f.transport.socket.readyState, 1);
  } finally {
    releaseLobby();
    await f.close();
  }
});

async function pushedWithin(predicate, message) {
  const deadline = performance.now() + 1500;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('room buffering policy freezes on the first stall report and releases on current readiness', tls, async t => {
  const f = await fixture(t);
  const host = await f.connect(await f.login('host'));
  const guestIdentity = await f.login('guest');
  const guest = await f.connect(guestIdentity);
  const late = await f.connect(guestIdentity);
  t.after(() => [host, guest, late].forEach(client => client.ws.terminate()));
  const roomId = (await host.call('/api/watch/rooms', { keepEmpty: true })).value.id;
  const root = '/api/watch/rooms/' + roomId;
  const hostId = randomUUID(),
    guestId = randomUUID(),
    lateId = randomUUID();
  await host.call(root + '?viewer=' + hostId);
  await guest.call(root + '?viewer=' + guestId);
  const { watch } = f.app;
  const room = watch.rooms.get(roomId);
  const command = (action, args) =>
    host.call(root + '/command', {
      viewerId: hostId,
      epoch: watch.viewEpoch(room),
      expiresAt: watch.clock.now() + 2000,
      command: { action, args },
    });
  const settings = async () => (await host.call(root + '/settings')).value;
  const setPolicy = async (client, value) =>
    client.call(root + '/settings', {
      revision: (await settings()).revision,
      change: { action: 'pauseOnBuffering', value },
    });
  assert.equal((await settings()).pauseOnBuffering, false);
  assert.equal(watch.roomState.store.get(roomId).pauseOnBuffering, null);
  assert.equal((await setPolicy(guest, true)).status, 403);
  assert.equal((await command('media.load', { mediaId: 'demo', quality: 'direct' })).value.status, 'applied');
  await Promise.all([...room.viewers.values()].map(viewer => viewer.streamWork));
  const ready = (client, viewerId, readinessVersion = room.readinessVersion) =>
    client.call(root + '/ready', { viewerId, mediaVersion: room.mediaVersion, readinessVersion, ready: true });
  const waitForStart = () =>
    new Promise(resolve => setTimeout(resolve, Math.max(0, room.startAt - watch.clock.now()) + 5));
  const sequences = new Map();
  const observe = (client, viewerId, state, extra = {}) => {
    const viewer = room.viewers.get(viewerId);
    const sequence = (sequences.get(viewerId) || 0) + 1;
    sequences.set(viewerId, sequence);
    return client.call(root + '/observe', {
      viewerId,
      epoch: watch.viewEpoch(room),
      mediaVersion: room.mediaVersion,
      streamVersion: viewer.streamVersion,
      observationEpoch: viewer.observationEpoch,
      sequence,
      sampleAt: performance.now(),
      observedAt: watch.clock.now(),
      position: watch.position(room),
      state,
      frames: sequence * 10,
      rate: 1,
      discontinuity: 0,
      ...extra,
    });
  };
  assert.equal((await ready(host, hostId)).status, 200);
  assert.equal((await ready(guest, guestId)).status, 200);
  await waitForStart();
  assert.equal((await observe(guest, guestId, 'playing')).status, 200);
  assert.equal((await observe(guest, guestId, 'buffering')).status, 200);
  assert.equal(room.state.paused, false, 'the default keeps playback moving');
  assert.equal((await setPolicy(host, true)).value.pauseOnBuffering, true);
  assert.equal(watch.roomState.store.get(roomId).pauseOnBuffering, true);

  assert.equal((await observe(host, hostId, 'playing')).status, 200);
  assert.equal((await observe(guest, guestId, 'playing')).status, 200);
  assert.equal((await observe(guest, guestId, 'buffering', { stalled: false })).status, 200);
  assert.equal(room.state.paused, false, 'stream preparation is not an active playback stall');
  assert.equal((await observe(guest, guestId, 'playing')).status, 200);
  assert.equal((await observe(guest, guestId, 'buffering', { epoch: randomUUID() })).status, 200);
  assert.equal(room.state.paused, false, 'a previous room epoch cannot pause playback');
  assert.equal((await observe(guest, guestId, 'playing')).status, 200);
  const eventsBeforeStall = host.events.length;
  assert.equal((await observe(guest, guestId, 'buffering')).status, 200);
  assert.equal(room.state.paused, true);
  assert.equal(room.pauseAt, undefined, 'buffering freezes immediately, with no scheduled pause lead');
  const frozenPosition = room.position;
  await pushedWithin(
    () =>
      host.events
        .slice(eventsBeforeStall)
        .some(event => event.type === 'room' && event.state.state.paused && event.state.readiness?.buffering),
    'the healthy viewer did not receive the buffering pause',
  );
  assert.equal((await ready(guest, guestId, randomUUID())).status, 400, 'old readiness cannot release the hold');
  await late.call(root + '?viewer=' + lateId);
  assert.equal(room.initialViewers.has(lateId), false);
  assert.equal((await ready(host, hostId)).status, 200);
  assert.equal(room.state.paused, true, 'the stalled viewer still needs to buffer');
  assert.equal(watch.position(room), frozenPosition);
  await watch.inRoom(room, () => {
    room.readinessDeadline = performance.now() - 1;
    watch.review(room);
  });
  assert.equal(room.readinessTimedOut, true, 'the host can intervene after the readiness deadline');
  assert.equal((await ready(guest, guestId)).status, 200);
  assert.equal(room.state.paused, false, 'a recovered viewer still releases the room after the deadline');
  assert.equal(room.position, frozenPosition);
  assert.ok(room.startAt > room.changedAt, 'the room resumes together');

  await waitForStart();
  assert.equal((await observe(guest, guestId, 'playing')).status, 200);
  assert.equal((await observe(guest, guestId, 'buffering')).status, 200);
  assert.equal(room.state.paused, true);
  assert.equal((await command('media.pause')).value.status, 'applied');
  assert.equal((await ready(guest, guestId)).status, 200);
  assert.equal(room.state.paused, true);
  assert.equal(room.manualPaused, true, 'a manual pause survives buffering recovery');
  f.config.pauseOnBuffering = true;
  assert.equal((await setPolicy(host, false)).value.pauseOnBuffering, false);
  assert.equal((await setPolicy(host, null)).value.pauseOnBuffering, true);
  assert.equal(watch.roomState.store.get(roomId).pauseOnBuffering, null);
});

test('stream preparation failure and recovery publish promptly without a resync request', tls, async t => {
  const f = await fixture(t),
    client = await f.connect(await f.login('host'));
  t.after(() => client.ws.terminate());
  const id = (await client.call('/api/watch/rooms', {})).value.id,
    viewerId = randomUUID();
  await client.call('/api/watch/rooms/' + id + '?viewer=' + viewerId);
  const watch = f.app.watch,
    room = watch.rooms.get(id),
    viewer = room.viewers.get(viewerId);
  const original = watch.prepareViewer.bind(watch);
  let fail = true;
  t.mock.method(watch, 'prepareViewer', (...args) => {
    if (fail) throw Object.assign(new Error('Fixture preparation failed'), { status: 503 });
    return original(...args);
  });
  const boundary = client.events.length;
  await watch.prepareStream(room, viewer.actor, viewerId);
  await pushedWithin(
    () => client.events.slice(boundary).some(event => event.type === 'error' && event.code === 'unavailable'),
    'preparation failure was not pushed',
  );
  const recovery = client.events.length;
  fail = false;
  await watch.prepareStream(room, viewer.actor, viewerId);
  await pushedWithin(
    () => client.events.slice(recovery).some(event => event.type === 'room'),
    'recovery was not pushed',
  );
  assert.equal(viewer.streamFailure, undefined);
});

for (const failure of ['cancel', 'disconnect', 'stream-failure']) {
  test(
    `a host-eligible ${failure} during join cannot leave a phantom viewer or stop healthy playback`,
    tls,
    async t => {
      const f = await fixture(t);
      const hostIdentity = await f.login('host');
      const host = await f.connect(hostIdentity),
        healthy = await f.connect(await f.login('guest'));
      t.after(() => {
        host.ws.terminate();
        healthy.ws.terminate();
      });
      const roomId = (await host.call('/api/watch/rooms', { keepEmpty: true })).value.id;
      const root = '/api/watch/rooms/' + roomId,
        hostId = randomUUID(),
        healthyId = randomUUID();
      await host.call(root + '?viewer=' + hostId);
      await healthy.call(root + '?viewer=' + healthyId);
      const watch = f.app.watch,
        room = watch.rooms.get(roomId),
        store = watch.roomState.store;
      const record = store.get(roomId);
      watch.roomState.apply(
        room,
        await store.edit(roomId, record.creatorId, record.revision, {
          action: 'permissions',
          role: 'viewer',
          permissions: { continueWithoutHost: true },
        }),
      );
      assert.equal(
        (
          await host.call(root + '/command', {
            viewerId: hostId,
            epoch: room.epoch,
            expiresAt: watch.clock.now() + 2500,
            command: { action: 'media.load', args: { mediaId: 'demo', quality: 'direct' } },
          })
        ).value.status,
        'applied',
      );
      await Promise.all([...room.viewers.values()].map(viewer => viewer.streamWork));
      for (const [client, viewerId] of [
        [host, hostId],
        [healthy, healthyId],
      ])
        await client.call(root + '/ready', {
          viewerId,
          mediaVersion: room.mediaVersion,
          readinessVersion: room.readinessVersion,
          ready: true,
        });
      await host.call(root + '/leave', { viewerId: hostId });
      await pushedWithin(
        () => room.hostViewerId === healthyId && !room.state.paused,
        'healthy viewer did not continue playback',
      );
      const joiningClient = await f.connect(hostIdentity),
        attemptedId = randomUUID();
      t.after(() => joiningClient.ws.terminate());
      const gate = Promise.withResolvers();
      t.after(() => gate.resolve());
      let attempted;
      const prepare = watch.prepareViewer.bind(watch);
      t.mock.method(watch, 'prepareViewer', async (currentRoom, actor, viewerId) => {
        if (viewerId === attemptedId) {
          attempted = currentRoom.viewers.get(viewerId);
          await gate.promise;
          if (failure === 'stream-failure')
            throw Object.assign(new Error('Fixture stream preparation failed'), { status: 503 });
        }
        return prepare(currentRoom, actor, viewerId);
      });
      const pending = joiningClient.send({ type: 'join', roomId, viewerId: attemptedId });
      await pushedWithin(() => attempted, 'join never entered stream preparation');
      assert.equal(room.hostViewerId, attemptedId, 'the attempted host join exercised host election');
      if (failure === 'disconnect') {
        joiningClient.ws.terminate();
      } else if (failure === 'cancel') {
        // The fixture send() allocates the first request ID as 1 on this socket.
        joiningClient.ws.send(JSON.stringify({ type: 'cancel', id: 1 }));
      } else {
        gate.resolve();
        const result = await pending;
        assert.equal(result.type, 'error');
        assert.equal(result.status, 503);
      }
      // Cancellation/disconnection must detach even while the provider still retires.
      await pushedWithin(() => !room.viewers.has(attemptedId), 'failed join kept a phantom viewer');
      gate.resolve();
      await attempted.streamWork;
      assert.equal(room.initialViewers.has(attemptedId), false);
      assert.equal(room.disconnectedViewers.has(attemptedId), false);
      assert.ok(!attempted.streamRetry || attempted.streamRetry._destroyed, 'retry timer was not cleared');
      let now = watch.clock.now();
      t.mock.method(watch.clock, 'now', () => now);
      now += require('../shared/sync/envelope.mjs').PRESENCE_TIMEOUT_MS + 1;
      room.viewers.get(healthyId).at = now;
      watch.review(room);
      await pushedWithin(() => !room.state.paused, 'healthy playback stopped after the failed host join');
      assert.ok(!room.frozen);
      assert.equal(room.hostViewerId, healthyId);
      assert.equal(room.viewers.size, 1);
    },
  );
}

test('joining returns existing activity as the initial journal lane', tls, async t => {
  const f = await fixture(t);
  const host = await f.connect(await f.login('host'));
  const guest = await f.connect(await f.login('guest'));
  t.after(() => {
    host.ws.terminate();
    guest.ws.terminate();
  });
  const roomId = (await host.call('/api/watch/rooms', { visibility: 'public' })).value.id;
  const hostViewerId = randomUUID();
  const target = '/api/watch/rooms/' + roomId;
  const room = (await host.call(target + '?viewer=' + hostViewerId)).value;
  const sent = await host.call(target + '/command', {
    epoch: room.epoch,
    expiresAt: Date.now() + 2500,
    viewerId: hostViewerId,
    command: { action: 'announce.send', args: { text: 'Already in the journal' } },
  });
  assert.equal(sent.value.status, 'applied');
  const joined = await guest.send({ type: 'join', roomId, viewerId: randomUUID() });
  assert.equal(joined.type, 'ack');
  assert.equal(joined.value.journal.roomId, roomId);
  assert.equal(joined.value.journal.full, true);
  assert.ok(joined.value.journal.entries.some(entry => entry.data?.text === 'Already in the journal'));

  // After that, room changes send only what is new in the journal.
  const journals = () => guest.events.filter(message => message.type === 'journal');
  const live = f.app.watch.rooms.get(roomId);
  for (let i = 0; i < 2; i++) {
    const rooms = guest.events.filter(message => message.type === 'room').length;
    live.revision++;
    f.app.watch.changed(live);
    while (guest.events.filter(message => message.type === 'room').length === rooms)
      await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(
    journals().filter(message => message.full),
    [],
    'an unchanged audience never gets the whole journal again',
  );
});

test('a socket switching rooms or viewer IDs detaches its superseded viewer immediately', tls, async t => {
  const f = await fixture(t),
    client = await f.connect(await f.login('host'));
  t.after(() => client.ws.terminate());
  const a = (await client.call('/api/watch/rooms', { name: 'First', keepEmpty: true })).value.id;
  const b = (await client.call('/api/watch/rooms', { name: 'Second', keepEmpty: true })).value.id;
  const first = randomUUID(),
    second = randomUUID(),
    replacement = randomUUID();
  await client.call('/api/watch/rooms/' + a + '?viewer=' + first);
  const old = f.app.watch.rooms.get(a);
  await client.call('/api/watch/rooms/' + b + '?viewer=' + second);
  assert.equal(old.viewers.has(first), false);
  assert.equal(old.disconnectedViewers.has(first), false);
  const current = f.app.watch.rooms.get(b);
  await client.call('/api/watch/rooms/' + b + '?viewer=' + replacement);
  assert.equal(current.viewers.has(second), false);
  assert.equal(current.disconnectedViewers.has(second), false);
  assert.equal(current.viewers.has(replacement), true);
});

test('an older abandoned join cannot detach a newer successful connection for the same viewer', tls, async t => {
  const f = await fixture(t),
    identity = await f.login('host');
  const old = await f.connect(identity),
    current = await f.connect(identity);
  t.after(() => {
    old.ws.terminate();
    current.ws.terminate();
  });
  const id = (await current.call('/api/watch/rooms', { keepEmpty: true })).value.id;
  const watch = f.app.watch,
    room = watch.rooms.get(id),
    viewerId = randomUUID();
  const gate = Promise.withResolvers(),
    retired = Promise.withResolvers();
  t.after(() => gate.resolve());
  let first = true,
    attempted,
    previousSocket;
  const prepare = watch.prepareViewer.bind(watch);
  t.mock.method(watch, 'prepareViewer', async (...args) => {
    if (args[2] === viewerId && first) {
      first = false;
      attempted = room.viewers.get(viewerId);
      previousSocket = attempted.watchSocket;
      await gate.promise;
      try {
        return await prepare(...args);
      } finally {
        retired.resolve();
      }
    }
    return prepare(...args);
  });
  void old.send({ type: 'join', roomId: id, viewerId });
  await pushedWithin(() => attempted, 'first join never prepared');
  assert.equal((await current.call('/api/watch/rooms/' + id + '?viewer=' + viewerId)).status, 200);
  const socket = attempted.watchSocket;
  assert.notEqual(socket, previousSocket);
  const closed = once(old.ws, 'close');
  old.ws.terminate();
  await closed;
  gate.resolve();
  await retired.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(room.viewers.get(viewerId), attempted);
  assert.equal(attempted.watchSocket, socket);
  assert.equal((await current.send({ type: 'resync' })).type, 'ack');
  assert.equal(room.viewers.has(viewerId), true);
});

test('a join refused during media projection removes its admitted viewer', tls, async t => {
  const f = await fixture(t),
    host = await f.connect(await f.login('host')),
    guest = await f.connect(await f.login('guest'));
  t.after(() => {
    host.ws.terminate();
    guest.ws.terminate();
  });
  const id = (await host.call('/api/watch/rooms', {})).value.id;
  const watch = f.app.watch,
    room = watch.rooms.get(id),
    hostId = randomUUID(),
    guestId = randomUUID();
  await host.call('/api/watch/rooms/' + id + '?viewer=' + hostId);
  assert.equal(
    (
      await host.call('/api/watch/rooms/' + id + '/command', {
        viewerId: hostId,
        epoch: room.epoch,
        expiresAt: watch.clock.now() + 2500,
        command: { action: 'media.load', args: { mediaId: 'demo', quality: 'direct' } },
      })
    ).value.status,
    'applied',
  );
  let denied = false;
  const canView = watch.canView.bind(watch);
  t.mock.method(watch, 'canView', (currentRoom, actor) =>
    denied && actor.userId !== room.hostId ? false : canView(currentRoom, actor),
  );
  t.mock.method(watch.providers, 'directFile', async () => {
    denied = true;
    return undefined;
  });
  const result = await guest.call('/api/watch/rooms/' + id + '?viewer=' + guestId);
  assert.equal(result.status, 409);
  assert.equal(room.viewers.has(guestId), false);
  assert.equal(room.initialViewers.has(guestId), false);
  assert.equal(room.viewers.has(hostId), true);
});

test(
  'a lounge tab hears only about the closed room it waits in; the lobby lane carries upcoming nights',
  tls,
  async t => {
    const f = await fixture(t),
      host = await f.connect(await f.login('host')),
      guestIdentity = await f.login('guest'),
      waiting = await f.connect(guestIdentity),
      browsing = await f.connect(guestIdentity);
    const until = async (client, test) => {
      for (let i = 0; i < 100 && !client.events.some(test); i++) await new Promise(r => setTimeout(r, 20));
      return client.events.find(test);
    };
    const scheduled = (
      await host.call('/api/watch/events', {
        room: 'new',
        requestId: randomUUID(),
        seed: [{ serverId: 'local-demo', mediaId: 'demo' }],
        title: 'Lounge night',
        description: '',
        startLocal: new Date(Date.now() + 86400000).toISOString().slice(0, 16),
        durationMinutes: 120,
        timeZone: 'UTC',
        discord: false,
      })
    ).value;
    assert.equal(scheduled.status, 'applied', JSON.stringify(scheduled));
    const roomId = scheduled.roomId;
    const lobby = await until(browsing, message => message.type === 'lobby' && message.events?.events.length === 1);
    assert.ok(lobby, 'the lobby lane carries the night');
    assert.equal(lobby.events.events[0].roomId, roomId);
    const view = await waiting.call('/api/watch/rooms/' + roomId + '/staged', { watch: true });
    assert.equal(view.status, 200);
    assert.equal(view.value.lineup.items.length, 1);
    assert.equal(view.value.room.open, false);
    const cleared = await host.call('/api/watch/rooms/' + roomId + '/queue', {
      action: 'remove',
      entryId: view.value.lineup.items[0].id,
      expectedRevision: view.value.lineup.queueRevision,
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared));
    const pushed = await until(
      waiting,
      message => message.type === 'staged' && message.view?.lineup.items.length === 0,
    );
    assert.ok(pushed, 'the waiting tab hears about the staged change');
    // A tab that came by a night's own link keeps that night when something changes.
    const { events } = f.app.watch;
    const [first] = events.forRoom(roomId);
    const second = { ...first, id: randomUUID(), title: 'The later one' };
    const later = hours => new Date(Date.parse(first.start) + hours * 3600000).toISOString();
    await events.save({ ...second, start: later(48), end: later(50) });
    const { nightCode } = require('../server/room-card');
    const linked = await waiting.call('/api/watch/rooms/' + roomId + '/staged', {
      watch: true,
      code: nightCode(second.id),
    });
    assert.equal(linked.value.night.key, second.id);
    waiting.events.length = 0;
    await events.save({ ...events.get(second.id), title: 'Renamed' });
    events.touched(roomId);
    const again = await until(waiting, message => message.type === 'staged');
    assert.equal(again.view.night.key, second.id);
    assert.equal(again.view.linked, true);
    await events.remove(second.id);
    assert.ok(
      await until(
        browsing,
        message =>
          message.type === 'lobby' && message.events?.events.some(event => event.roomId === roomId && !event.lineup),
      ),
      'removing the last scheduled title also updates the lobby',
    );
    assert.equal(browsing.events.filter(message => message.type === 'staged').length, 0, 'other tabs hear nothing');
    assert.equal((await host.call('/api/watch/rooms/' + roomId + '/reopen', {})).status, 200);
    assert.ok(
      await until(waiting, message => message.type === 'staged' && message.view?.room.open === true),
      'the waiting tab learns the room opened',
    );
    for (const client of [host, waiting, browsing]) client.ws.close();
  },
);

test('a pending queue move updates the live room and journal without republishing an unchanged lobby', tls, async t => {
  const f = await fixture(t),
    host = await f.connect(await f.login('host'));
  t.after(() => host.ws.terminate());
  const watch = f.app.watch,
    roomId = (await host.call('/api/watch/rooms', {})).value.id;
  const root = '/api/watch/rooms/' + roomId,
    viewerId = randomUUID();
  const { epoch } = (await host.call(root + '?viewer=' + viewerId)).value;
  const loaded = await host.call(root + '/command', {
    epoch,
    viewerId,
    expiresAt: watch.clock.now() + 2500,
    command: { action: 'media.load', args: { mediaId: 'demo', quality: 'direct' } },
  });
  assert.equal(loaded.value.status, 'applied');
  for (let index = 0; index < 2; index++) {
    const added = await host.call(root + '/queue', {
      action: 'add',
      item: { mediaId: 'demo', type: 'movie', title: 'Demo', duration: 60 },
    });
    assert.equal(added.status, 200);
  }
  const page = (await host.call(root + '/queue')).value;
  const publish = t.mock.method(watch, 'onPublish');
  host.events.length = 0;
  const moved = await host.call(root + '/queue', {
    action: 'move',
    entryId: page.items[1].id,
    targetRank: 0,
    expectedRevision: page.queueRevision,
  });
  assert.equal(moved.status, 200);
  assert.ok(host.events.some(e => e.type === 'room' && e.state.queueSummary.next.id === page.items[1].id));
  assert.ok(host.events.some(e => e.type === 'journal' && e.entries.some(entry => entry.kind === 'queue.move')));
  assert.equal(
    publish.mock.calls.some(call => call.arguments[1].includeLobby),
    false,
  );
});

test('direct signals reach only the other peer and contribution changes stay in the room', tls, async t => {
  const f = await fixture(t);
  const host = await f.connect(await f.login('host')),
    guest = await f.connect(await f.login('guest')),
    browsing = await f.connect(await f.login('guest2'));
  const tabs = [host, guest, browsing];
  for (const tab of tabs) {
    tab.stopClock();
    t.after(() => tab.ws.terminate());
  }
  const roomId = (await host.call('/api/watch/rooms', { visibility: 'public' })).value.id;
  const join = async tab => {
    const viewerId = randomUUID();
    const { epoch, peerRoom } = (await tab.send({ type: 'join', roomId, viewerId })).value.room.state;
    return { viewerId, epoch, peerId: peerRoom.you.peerId };
  };
  const sender = await join(host),
    receiver = await join(guest);
  const direct = async (tab, peer, args) => {
    const reply = await tab.send({
      type: 'call',
      op: 'room.direct',
      roomId,
      args: { ...peer, expiresAt: Date.now() + 5000, ...args },
    });
    assert.equal(reply.type, 'ack', JSON.stringify(reply));
    return reply.value;
  };
  const { originKey } = await require('../shared/direct-integrity.mjs').createOriginSigner();
  const { shareId } = await direct(host, sender, {
    action: 'file.add',
    title: 'Movie',
    duration: 240,
    size: 615000,
    originKey,
  });
  await pushedWithin(
    () =>
      tabs.every(tab => tab.events.some(e => e.type === 'lobby' && e.rooms.some(r => r.title === 'Movie'))) &&
      [host, guest].every(tab => tab.events.some(e => e.state?.peerRoom?.directShares.some(s => s.id === shareId))),
    'adding a movie must update the lobby and show both peers the share',
  );
  const frames = () => tabs.map(tab => tab.events.splice(0).map(e => e.type));
  frames();

  const pair = randomUUID();
  await direct(guest, receiver, { action: 'file.signal', kind: 'close', to: sender.peerId, shareId, pair });
  await pushedWithin(() => host.events.some(e => e.pair === pair), 'missing close signal');
  assert.equal(host.events.find(e => e.pair === pair).from, receiver.peerId);
  assert.deepEqual(frames(), [['file.signal'], ['ack'], []]);

  for (const enabled of [true, false]) {
    const args = { action: 'file.contribute', enabled };
    await direct(guest, receiver, args);
    await pushedWithin(() => host.events.some(e => e.type === 'room'), 'missing contribution change');
    const { viewers } = host.events.find(e => e.type === 'room').state.peerRoom;
    assert.equal(viewers.find(peer => peer.peerId === receiver.peerId).contributing, enabled);
    assert.deepEqual(frames(), [['room'], ['room', 'ack'], []]);
    await direct(guest, receiver, args);
    assert.deepEqual(frames(), [[], ['ack'], []], 'unchanged contribution publishes nothing');
  }
});

test('a direct sharing signal may exceed the ordinary message size; nothing else may', tls, async t => {
  const f = await fixture(t);
  const host = await f.connect(await f.login('host'));
  t.after(() => host.ws.terminate());
  const roomId = (await host.call('/api/watch/rooms', { visibility: 'public' })).value.id;
  const call = (op, args) => host.send({ type: 'call', op, roomId, args });
  const answer = await call('room.direct', { action: 'file.signal', sdp: 'a'.repeat(12000) });
  assert.ok(['ack', 'error'].includes(answer.type));
  assert.equal(host.ws.readyState, 1, 'the connection survives a large offer');
  const closed = once(host.ws, 'close');
  void call('room.direct', { action: 'file.share', name: 'a'.repeat(12000) });
  assert.equal((await closed)[0], 1009);
});
