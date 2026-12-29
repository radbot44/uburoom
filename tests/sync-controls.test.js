'use strict';
const { install } = require('./helpers/watch-sync');
const test = require('node:test'),
  assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Hub } = require('../server/core');
const { liveWatch } = require('./helpers/live-room');
const { target, alarm, startDelay } = require('../shared/sync/timing.mjs');

async function fixture(t, options) {
  let now = 100000,
    mono = 1000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => mono);
  const hub = new Hub({ ownerId: 'host' }, []);
  hub.access = { isMember: () => true, refresh: async () => true, options: () => ({ available: true }) };
  const { watch, actor, open } = liveWatch(
    hub,
    { stop: async () => {} },
    { kind: 'demo', title: 'Fixture', format: 'file', duration: 120 },
  );
  t.after(() => watch.close());
  const host = actor('Host'),
    guest = actor('Guest');
  const room = await open(host, options),
    h = randomUUID(),
    g = randomUUID();
  watch.join(room, host, h);
  watch.join(room, guest, g);
  const dispatch = (action, args, actor = host) => hub.dispatch(actor, { roomId: room.roomId, action, args });
  const ready = (viewer, value = true) =>
    watch.ready(room, viewer === h ? host : guest, viewer, room.mediaVersion, value, room.readinessVersion);
  const advance = ms => {
    now += ms;
    mono += ms;
    for (const viewer of room.viewers.values()) viewer.at = now;
    watch.review(room);
  };
  const load = () => dispatch('media.load', { mediaId: 'demo', quality: 'direct' });
  return { watch, room, host, guest, h, g, dispatch, ready, advance, load, now: () => now, mono: () => mono };
}

test('an ended player waits for room advancement, while an explicit restart can play', async () => {
  let plays = 0,
    targetPosition = 60;
  const ctx = {
    state: {
      durable: true,
      mediaUrl: 'fixture',
      mediaVersion: 'one',
      state: { duration: 60, paused: false, volume: 50, muted: false },
    },
    mediaSource: 'fixture',
    selected: 'room',
    expected: () => targetPosition,
    video: {
      ended: true,
      readyState: 4,
      currentTime: 60,
      paused: true,
      seeking: false,
      playbackRate: 1,
      buffered: { length: 0 },
      async play() {
        plays++;
        this.paused = false;
      },
      pause() {
        this.paused = true;
      },
    },
    playbackClock: { read: () => ({ valid: true }) },
  };
  await install(ctx);
  await ctx.synchronize();
  delete ctx.state.durable;
  await ctx.synchronize();
  assert.equal(plays, 0, 'native play on an ended element would restart the old occurrence');
  assert.equal(ctx.video.currentTime, 60);
  targetPosition = 0;
  await ctx.synchronize();
  assert.equal(ctx.video.currentTime, 0, 'a shared restart still aligns the player');
  assert.equal(plays, 1);
});

async function playingRoom(t) {
  const f = await fixture(t, { permissionPreset: 'queue' });
  await f.load();
  await f.ready(f.h);
  await f.ready(f.g);
  f.advance(2000);
  assert.equal(f.room.state.paused, false);
  return f;
}

const breakArgs = { minutes: 5, autoResume: false };

test('a delayed Play survives Seek but cannot undo Pause or a break', async t => {
  const f = await playingRoom(t);
  await f.dispatch('media.pause');
  f.advance(1000);
  f.room.media.kind = 'provider';
  for (const [action, args] of [
    ['media.pause'],
    ['break.start', breakArgs],
    ['media.seek.absolute', { seconds: 20 }],
  ]) {
    const started = Promise.withResolvers(),
      resume = Promise.withResolvers();
    const provider = {
      principal: 'fixture',
      allows: async () => true,
      playableItem: () => {
        started.resolve();
        return resume.promise;
      },
    };
    f.watch.streamScope = async () => provider;
    const version = f.room.mediaVersion;
    const play = f.dispatch('media.play', undefined, f.guest);
    await started.promise;
    const later = await f.dispatch(action, args);
    assert.equal(later.status, 'applied');
    resume.resolve();
    const reply = await play;
    const seek = action === 'media.seek.absolute';
    assert.equal(
      reply.status,
      seek ? 'applied' : 'unavailable',
      JSON.stringify({ action, reply, version, after: f.room.mediaVersion }),
    );
    assert.equal(f.room.state.paused, !seek);
    if (action === 'break.start') assert.equal(f.room.activities.get('check')?.breakEndsAt, f.now() + 300000);
    if (seek) assert.equal(f.room.activities.has('check'), false, 'a fresh Play can end the break');
  }
});

for (const action of ['break.start', 'media.pause', undefined]) {
  test(`host handoff respects ${action || 'continued playback'} during the new host check`, async t => {
    const f = await playingRoom(t);
    const eligible = Promise.withResolvers();
    f.room.viewers.get(f.g).alive = () => eligible.promise;
    const confirm = t.mock.method(f.watch, 'confirmHost');
    await f.watch.leave(f.room, f.host, f.h);
    assert.equal(f.room.hostViewerId, f.g);
    assert.equal(f.room.state.paused, true);
    const position = f.watch.position(f.room);
    if (action) {
      const result = await f.dispatch(action, action === 'break.start' ? breakArgs : undefined, f.guest);
      assert.equal(result.status, 'applied');
    }
    eligible.resolve(true);
    await confirm.mock.calls[0].result;
    f.advance(1000);
    assert.equal(f.room.state.paused, !!action);
    assert.equal(f.watch.position(f.room), position + (action ? 0 : 1));
    if (action === 'break.start') assert.equal(f.room.activities.get('check')?.mode, 'break');
  });
}

test('a break supersedes the new host’s Play while it waits for the mailbox', async t => {
  const f = await playingRoom(t);
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const confirm = t.mock.method(f.watch, 'confirmHost');
  const execute = f.room.execute;
  f.room.execute = async (command, actor, ticket) => {
    if (command.action === 'media.play') {
      entered.resolve();
      await resume.promise;
    }
    return execute(command, actor, ticket);
  };
  await f.watch.leave(f.room, f.host, f.h);
  await entered.promise;
  assert.equal((await f.dispatch('break.start', breakArgs, f.guest)).status, 'applied');
  resume.resolve();
  await confirm.mock.calls[0].result;
  assert.equal(f.room.state.paused, true);
  assert.equal(f.room.activities.get('check')?.mode, 'break');
});

test('a Toggle waiting for admission cannot end a newer break, but a fresh Toggle can', async t => {
  const f = await playingRoom(t);
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  t.mock.method(
    f.watch.hub,
    'admit',
    () => {
      entered.resolve();
      return resume.promise;
    },
    { times: 1 },
  );
  const pending = f.dispatch('media.toggle', undefined, f.guest);
  await entered.promise;
  assert.equal((await f.dispatch('break.start', breakArgs)).status, 'applied');
  f.advance(1000);
  resume.resolve(true);
  assert.equal((await pending).status, 'unavailable');
  assert.equal(f.room.state.paused, true);
  assert.equal(f.room.activities.get('check')?.mode, 'break');
  assert.equal((await f.dispatch('media.toggle', undefined, f.guest)).status, 'applied');
  assert.equal(f.room.state.paused, false);
  assert.equal(f.room.activities.has('check'), false);
});

test('a host leaving before a break’s scheduled pause cannot restart playback', async t => {
  const f = await playingRoom(t);
  f.watch.join(f.room, f.guest, randomUUID());
  assert.equal((await f.dispatch('break.start', breakArgs)).status, 'applied');
  assert.ok(f.room.pauseAt > f.now());
  const confirm = t.mock.method(f.watch, 'confirmHost');
  await f.watch.leave(f.room, f.host, f.h);
  await confirm.mock.calls[0].result;
  f.advance(1000);
  assert.equal(f.room.state.paused, true);
  assert.equal(f.room.activities.get('check')?.mode, 'break');
});

test('a command cannot cross an epoch change during admission', async t => {
  const f = await fixture(t);
  await f.load();
  const hub = f.watch.hub;
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  hub.admit = async () => {
    entered.resolve();
    await resume.promise;
    return true;
  };
  const send = () =>
    hub.dispatch(
      f.host,
      { roomId: f.room.roomId, action: 'media.seek.absolute', args: { seconds: 37 } },
      { room: f.room, epoch: f.room.epoch },
    );
  const waiting = send();
  await entered.promise;
  f.room.epoch = randomUUID();
  resume.resolve();
  assert.equal((await waiting).httpStatus, 409);
  assert.equal((await send()).status, 'applied');
});

test('replaying the same title invalidates a seek waiting for admission or for the mailbox', async t => {
  const f = await fixture(t);
  await f.load();
  for (const [owner, method] of [
    [f.watch.hub, 'admit'],
    [f.room, 'execute'],
  ]) {
    const entered = Promise.withResolvers(),
      resume = Promise.withResolvers(),
      original = owner[method];
    owner[method] = async function (...args) {
      owner[method] = original;
      entered.resolve();
      await resume.promise;
      return original.apply(this, args);
    };
    const previous = { mediaVersion: f.room.mediaVersion, epoch: f.room.epoch };
    const pending = f.dispatch('media.seek.absolute', { seconds: 37 });
    await entered.promise;
    assert.equal((await f.load()).status, 'applied');
    resume.resolve();
    assert.equal((await pending).status, 'unavailable');
    assert.equal(f.watch.position(f.room), 0);
    await f.watch.finishQueueMedia(f.room, previous);
    assert.equal(f.room.media.id, 'demo', 'an old endpoint cannot finish the new occurrence');
    assert.equal((await f.dispatch('media.seek.absolute', { seconds: 18 })).status, 'applied');
    assert.equal(f.watch.position(f.room), 18);
  }
});

test('pause and resume share deadlines, project the pause target, and supersede pending controls', async t => {
  const f = await fixture(t);
  await f.load();
  await f.ready(f.h);
  await f.ready(f.g);
  f.advance(2000);
  await f.dispatch('media.pause');
  const at = f.room.pauseAt,
    before = f.watch.position(f.room);
  assert.equal(at, f.now() + 400);
  assert.equal(f.room.state.paused, false);
  const snapshot = f.watch.view(f.room, f.host, f.h);
  assert.equal(target(snapshot, at + 1000), before + 0.4);
  f.advance(200);
  assert.equal(f.watch.position(f.room), before + 0.2);
  f.advance(200);
  assert.equal(f.room.state.paused, true);
  assert.equal(f.watch.position(f.room), before + 0.4);
  await f.dispatch('media.play');
  assert.equal(f.room.startAt, f.now() + 400);
  f.advance(200);
  assert.equal(f.watch.position(f.room), before + 0.4);
  await f.dispatch('media.pause');
  assert.equal(f.room.startAt, undefined);
  assert.equal(f.room.state.paused, true);
  await f.dispatch('media.play');
  f.advance(500);
  await f.dispatch('media.pause');
  f.advance(100);
  await f.dispatch('media.toggle');
  assert.equal(f.room.pauseAt, undefined);
  assert.equal(f.room.startAt, undefined);
  assert.equal(f.room.state.paused, false, 'toggle cancels a pending pause without freezing healthy playback');
});

test('control lead uses fresh bounded server round trips and discards stale evidence', async t => {
  const f = await fixture(t);
  f.room.viewers.get(f.h).rtts = [{ at: f.mono(), ms: 550 }];
  assert.equal(f.watch.controlLead(f.room), 650);
  f.room.viewers.get(f.g).rtts = [{ at: f.mono(), ms: 5000 }];
  assert.equal(f.watch.controlLead(f.room), 1000);
  f.advance(31000);
  assert.equal(f.watch.controlLead(f.room), 400);
});

test('a sole viewing tab skips startup, resume, pause and seek leads while retaining readiness and RTT evidence', async t => {
  const f = await fixture(t);
  await f.watch.leave(f.room, f.guest, f.g);
  const rtts = [{ at: f.mono(), ms: 900 }];
  f.room.viewers.get(f.h).rtts = rtts;
  assert.equal(f.watch.controlLead(f.room), 0);
  await f.load();
  assert.equal(f.room.readinessStartAt, f.now());
  assert.equal(f.room.state.paused, true, 'decoding readiness is still required');
  await f.ready(f.h);
  assert.equal(f.room.startAt, f.now());
  f.advance(1000);
  assert.equal(f.watch.position(f.room), 1);
  await f.dispatch('media.pause');
  assert.equal(f.room.pauseAt, undefined);
  assert.equal(f.room.state.paused, true);
  await f.dispatch('media.play');
  assert.equal(f.room.startAt, f.now());
  f.advance(1000);
  await f.dispatch('media.toggle');
  assert.equal(f.room.state.paused, true);
  await f.dispatch('media.toggle');
  assert.equal(f.room.startAt, f.now());
  await f.dispatch('media.seek.absolute', { seconds: 40 });
  const old = f.room.readinessVersion;
  assert.equal(f.room.readinessStartAt, f.now());
  assert.equal(f.room.state.paused, true);
  await f.dispatch('media.seek.absolute', { seconds: 45 });
  await assert.rejects(f.watch.ready(f.room, f.host, f.h, f.room.mediaVersion, true, old), /Invalid readiness/);
  await f.ready(f.h);
  assert.equal(f.room.startAt, f.now());
  assert.equal(f.watch.position(f.room), 45);
  assert.equal(f.room.viewers.get(f.h).rtts, rtts, 'timing samples survive solo playback');
});

test('a second tab of the same account restores group readiness and delivery leads', async t => {
  const f = await fixture(t);
  await f.watch.leave(f.room, f.guest, f.g);
  await f.load();
  f.advance(200);
  const second = randomUUID();
  f.watch.join(f.room, f.host, second);
  assert.equal(f.room.viewers.size, 2);
  assert.equal(f.watch.view(f.room, f.host, f.h).viewers, 1, 'account presence is distinct from viewing tabs');
  assert.equal(f.room.readinessStartAt, f.now() + 1750);
  await f.ready(f.h);
  assert.equal(f.room.initialGate, true);
  await f.watch.ready(f.room, f.host, second, f.room.mediaVersion, true, f.room.readinessVersion);
  assert.equal(f.room.startAt, f.now() + 1750);
  assert.equal(f.watch.controlLead(f.room), 400);
  f.advance(2000);
  await f.dispatch('media.pause');
  assert.equal(f.room.pauseAt, f.now() + 400);
});

test('joining an already playing solo room does not stop its timeline and restores shared control deadlines', async t => {
  const f = await fixture(t);
  await f.watch.leave(f.room, f.guest, f.g);
  await f.load();
  await f.ready(f.h);
  f.advance(1000);
  const position = f.watch.position(f.room);
  f.watch.join(f.room, f.guest, f.g);
  assert.equal(f.room.initialGate, false);
  assert.equal(f.room.state.paused, false);
  assert.equal(f.watch.position(f.room), position);
  await f.dispatch('media.pause');
  assert.equal(f.room.pauseAt, f.now() + 400);
  f.advance(400);
  await f.dispatch('media.play');
  assert.equal(f.room.startAt, f.now() + 400);
});

test('departure and expired viewers release coordination delays without timeline jumps', async t => {
  const f = await fixture(t);
  await f.load();
  await f.ready(f.h);
  await f.ready(f.g);
  f.advance(100);
  await f.watch.leave(f.room, f.guest, f.g);
  assert.equal(f.room.startAt, f.now());
  assert.equal(f.watch.position(f.room), 0);
  f.advance(1000);
  assert.equal(f.watch.position(f.room), 1);
  f.watch.join(f.room, f.guest, f.g);
  await f.dispatch('media.pause');
  f.advance(100);
  await f.watch.leave(f.room, f.guest, f.g);
  assert.equal(f.room.pauseAt, undefined);
  assert.equal(f.room.state.paused, true);
  assert.equal(f.watch.position(f.room), 1.1);
  f.watch.join(f.room, f.guest, f.g);
  await f.dispatch('media.play');
  assert.equal(f.room.startAt, f.now() + 400);
  f.room.viewers.get(f.g).at = f.now() - 10001;
  f.watch.review(f.room);
  assert.equal(f.room.viewers.size, 1);
  assert.equal(f.room.startAt, f.now());
  f.watch.join(f.room, f.guest, f.g);
  await f.dispatch('media.seek.absolute', { seconds: 30 });
  await f.ready(f.h);
  await f.watch.leave(f.room, f.guest, f.g);
  assert.equal(f.room.initialGate, false);
  assert.equal(f.room.startAt, f.now());
  assert.equal(f.watch.position(f.room), 30);
});

test('timeout names blockers, latches despite late readiness, and only the host may force a generation', async t => {
  const f = await fixture(t);
  await f.load();
  await f.ready(f.h);
  f.advance(3000);
  assert.deepEqual(f.watch.view(f.room, f.host, f.h).readiness.blockers, ['Guest']);
  await f.watch.prepareViewer(f.room, f.guest, f.g);
  const blocker = { id: f.room.readinessId, streamVersion: f.room.viewers.get(f.g).streamVersion, reason: 'timing' };
  const report = detail =>
    f.watch.ready(f.room, f.guest, f.g, f.room.mediaVersion, false, f.room.readinessVersion, detail);
  await report({ ...blocker, streamVersion: randomUUID() });
  assert.notEqual(f.watch.view(f.room, f.host, f.h).readiness.reasons?.[0], 'timing');
  await report({ ...blocker, id: randomUUID() });
  assert.notEqual(f.watch.view(f.room, f.host, f.h).readiness.reasons?.[0], 'timing');
  await report(blocker);
  assert.deepEqual(f.watch.view(f.room, f.host, f.h).readiness.reasons, ['timing']);
  assert.equal(f.watch.view(f.room, f.guest, f.g).readiness.reasons, undefined);
  await report({ ...blocker, streamVersion: randomUUID(), reason: 'preparing' });
  assert.deepEqual(f.watch.view(f.room, f.host, f.h).readiness.reasons, ['timing']);
  f.advance(7000);
  const id = f.room.readinessId;
  assert.equal(f.room.readinessTimedOut, true);
  await f.ready(f.g);
  assert.equal(f.room.state.paused, true, 'late readiness cannot surprise the host');
  assert.equal((await f.dispatch('media.play')).status, 'unavailable');
  assert.equal(
    (await f.dispatch('media.pause', undefined, f.guest)).status,
    'unavailable',
    'shared pause cannot dismiss the host decision',
  );
  assert.equal((await f.dispatch('media.ready.start', { readinessId: id }, f.guest)).status, 'forbidden');
  await f.ready(f.g, false);
  assert.equal((await f.dispatch('media.ready.start', { readinessId: id })).status, 'applied');
  assert.equal(f.room.initialGate, false);
  assert.equal(f.room.startAt, f.now() + 400);
  f.advance(500);
  await f.ready(f.g, false);
  assert.equal(f.room.state.paused, false, 'unready viewers recover independently after force-start');
  assert.equal((await f.dispatch('media.ready.start', { readinessId: id })).status, 'unavailable');

  // Verify Item 6: straggler bypass persists across mid-playback seeks
  assert.equal(f.room.viewers.get(f.g).readinessBypassedVersion, f.room.mediaVersion);
  await f.dispatch('media.seek.relative', { seconds: 15 });
  assert.equal(f.room.initialViewers.has(f.g), false, 'seek gate excludes bypassed viewer');
  assert.equal(f.room.initialViewers.has(f.h), true);
  await f.ready(f.h);
  assert.equal(f.room.initialGate, false, 'host ready resumes room immediately');
  await f.ready(f.g, true);
  assert.equal(f.room.viewers.get(f.g).readinessBypassedVersion, undefined, 'readiness clears bypass');
  await f.dispatch('media.seek.relative', { seconds: 15 });
  assert.equal(f.room.initialViewers.has(f.g), true, 'future seek includes caught-up viewer');
});

test('wait extends by fifteen seconds, cancel stays paused, and superseded choices cannot act', async t => {
  const f = await fixture(t);
  await f.load();
  f.advance(10000);
  let id = f.room.readinessId;
  assert.equal((await f.dispatch('media.ready.start', { readinessId: id })).status, 'unavailable', 'nobody ready');
  await f.dispatch('media.ready.wait', { readinessId: id });
  assert.notEqual(f.room.readinessId, id);
  assert.equal(f.room.readinessTimedOut, false);
  assert.equal((await f.dispatch('media.ready.cancel', { readinessId: id })).status, 'unavailable');
  f.advance(14999);
  assert.equal(f.room.readinessTimedOut, false);
  f.advance(1);
  assert.equal(f.room.readinessTimedOut, true);
  id = f.room.readinessId;
  await f.dispatch('media.ready.cancel', { readinessId: id });
  await f.ready(f.h);
  await f.ready(f.g);
  assert.equal(f.room.state.paused, true);
  await f.dispatch('media.play');
  assert.equal(f.room.state.paused, false);
  f.advance(2000);
  await f.dispatch('media.seek.absolute', { seconds: 30 });
  f.advance(10000);
  assert.equal(f.room.readinessTimedOut, true, 'shared seeks have the same bounded wait');
  await f.dispatch('media.load', { mediaId: 'demo', quality: 'direct' });
  assert.equal(
    (await f.dispatch('media.ready.wait', { readinessId: id })).status,
    'unavailable',
    'replacement invalidates choices',
  );
});

test('client pauses at the common deadline and cancels a superseded pause alarm', async () => {
  let now = 1500,
    key = 'first',
    callback,
    pauses = 0;
  const ctx = {
    state: { mediaUrl: 'fixture', pauseAt: 2000, state: { paused: false, duration: 60, volume: 50, muted: false } },
    playbackClock: { read: () => ({ valid: true, serverTime: now }) },
    expected: () => 10 + Math.min(now - 1000, 1000) / 1000,
    startKey: () => key,
    pauseAlarm: {
      arm: (_, at, fire) => {
        assert.equal(at, 2000);
        callback = fire;
      },
      cancel() {},
    },
    performance: { now: () => now },
    document: { visibilityState: 'visible' },
    syncCorrectionMode: 'speed',
    presentationTiming: { cadence: () => 0 },
    video: {
      readyState: 4,
      currentTime: 10.5,
      seeking: false,
      paused: false,
      playbackRate: 1,
      buffered: { length: 1, start: () => 0, end: () => 40 },
      pause() {
        pauses++;
        this.paused = true;
      },
    },
    probing: false,
    playbackError: '',
    playerWaiting: false,
    autoplayBlocked: false,
    hlsTimelinePending: false,
    hlsPreparationUntil: 0,
    hlsNetworkFailure: undefined,
    syncSeekPending: false,
    uburoomPlayback: require('../web/playback-policy'),
    renderTransport() {},
    checkVideoFrames() {},
  };
  await install(ctx);
  await ctx.synchronize();
  assert.equal(pauses, 0);
  key = 'replacement';
  now = 2000;
  callback();
  assert.equal(pauses, 0, 'old callback cannot pause a replacement');
  key = 'first';
  ctx.video.currentTime = 11;
  await ctx.synchronize();
  assert.equal(pauses, 1);
});

for (const wallStep of [30000, -10000]) {
  test(`readiness force-start stays on the room clock after a ${wallStep}ms wall step`, async t => {
    const f = await fixture(t);
    await f.load();
    await f.ready(f.h);
    f.advance(10000);
    assert.equal(f.room.readinessTimedOut, true);
    const roomNow = f.watch.clock.now();
    t.mock.method(Date, 'now', () => f.now() + wallStep);
    const applied = await f.dispatch('media.ready.start', { readinessId: f.room.readinessId });
    assert.equal(applied.status, 'applied');
    assert.equal(f.room.changedAt, roomNow);
    assert.equal(f.room.startAt, roomNow + 400);
    f.advance(500);
    assert.equal(f.room.state.paused, false);
    assert.ok(f.watch.position(f.room) > 0, 'the scheduled start advances on the unchanged room clock');
  });
}

test('scheduled targets hold nonzero positions and then interpolate from the shared deadline', () => {
  const state = { serverNow: 100000, startAt: 101750, state: { position: 35, paused: false, duration: 120 } };
  assert.equal(target(state, 100500), 35);
  assert.equal(target(state, 101750), 35);
  assert.equal(target(state, 102750), 36);
  assert.equal(target({ ...state, serverNow: 102000, state: { ...state.state, position: 35.25 } }, 102750), 36);
});

test('start alarms recheck clock refinements, reject stale timers, and stop on clock loss', () => {
  let time = 1000;
  const timers = [],
    fired = [];
  const a = alarm({
    now: () => time,
    set: (callback, delay) => {
      timers.push({ callback, delay });
      return timers.length;
    },
    clear: () => {},
  });
  a.arm('first', 2000, () => fired.push('first'));
  assert.equal(timers[0].delay, 1000);
  a.arm('first', 2000, () => fired.push('duplicate'));
  assert.equal(timers.length, 1);
  time = 1998;
  timers[0].callback();
  assert.equal(timers[1].delay, 2);
  a.cancel();
  time = 2001;
  timers[1].callback();
  assert.deepEqual(fired, []);
  a.arm('new', 2100, () => fired.push('new'));
  time = undefined;
  timers[2].callback();
  time = 2200;
  timers[2].callback();
  assert.deepEqual(fired, []);
  a.arm('current', 2250, () => fired.push('current'));
  time = 2251;
  timers.at(-1).callback();
  assert.deepEqual(fired, ['current']);
  timers.at(-1).callback();
  assert.deepEqual(fired, ['current'], 'a completed alarm is one-shot');
});

test('a superseded native play promise cannot mark replacement media ready or autoplay-blocked', async () => {
  for (const rejected of [false, true]) {
    let resolve, reject;
    const play = new Promise((a, b) => {
      resolve = a;
      reject = b;
    });
    const ctx = {
      state: {
        mediaUrl: 'fixture',
        mediaVersion: 'old',
        streamVersion: 'old-stream',
        state: { paused: false, volume: 50, muted: false },
      },
      selected: 'room',
      mediaSource: 'old-source',
      readyVersion: undefined,
      playbackClock: { read: () => ({ valid: true }) },
      expected: () => 0,
      hlsPreparationUntil: 0,
      hlsTimelinePending: false,
      syncSeekPending: false,
      probing: false,
      playbackError: '',
      hlsNetworkFailure: undefined,
      autoplayBlocked: false,
      performance: { now: () => 0 },
      document: { visibilityState: 'visible' },
      syncCorrectionMode: 'speed',
      pauseAlarm: { cancel() {} },
      driftCorrection: require('../shared/sync/timing.mjs').correction(),
      startKey: () => 'fixture',
      presentationTiming: require('../shared/sync/timing.mjs').presentation(),
      uburoomPlayback: require('../web/playback-policy'),
      playerWaiting: false,
      video: {
        readyState: 4,
        currentTime: 0,
        seeking: false,
        paused: true,
        playbackRate: 1,
        buffered: { length: 0 },
        play: () => play,
      },
      renderTransport() {},
      checkVideoFrames() {},
    };
    await install(ctx);
    const pending = ctx.synchronize();
    ctx.state.mediaVersion = 'replacement';
    ctx.state.streamVersion = 'replacement-stream';
    ctx.mediaSource = 'replacement-source';
    if (rejected) reject(Object.assign(new Error('Old play blocked'), { name: 'NotAllowedError' }));
    else resolve();
    await pending;
    assert.equal(ctx.readyVersion, undefined);
    assert.equal(ctx.autoplayBlocked, false);
  }
});

test('scheduled preparation stays paused on clock loss and fences stale or expired callbacks', async () => {
  let key = 'old',
    callback,
    cancelled = 0,
    plays = 0,
    now = 0;
  const events = [];
  let clock = { valid: false };
  const ctx = {
    state: {
      startAt: 2000,
      serverNow: 0,
      mediaUrl: 'fixture',
      state: { paused: false, duration: 60, volume: 50, muted: false },
    },
    mediaSource: 'fixture',
    video: {
      currentTime: 0.1,
      readyState: 4,
      seeking: false,
      paused: false,
      buffered: { length: 0 },
      playbackRate: 1.04,
      pause() {
        this.paused = true;
      },
      async play() {
        plays++;
        this.paused = false;
      },
    },
    startKey: () => key,
    startAlarm: {
      cancel: () => {
        cancelled++;
      },
      arm: (_, at, fire) => {
        assert.equal(at, 2000);
        callback = fire;
      },
    },
    expected: () => 0,
    diagnosticSample: e => events.push(e),
    performance: { now: () => now },
    receivedAt: 0,
    playbackClock: { read: () => clock },
  };
  const sync = await install(ctx);
  await sync.synchronize();
  assert.equal(cancelled, 1);
  assert.equal(callback, undefined);
  assert.equal(ctx.video.playbackRate, 1);
  assert.equal(ctx.video.currentTime, 0);
  assert.deepEqual(events, ['start-prepare']);
  clock = { valid: true, serverTime: 1000 };
  await sync.synchronize();
  assert.deepEqual(events, ['start-prepare'], 'paused alignment happens once per start');
  key = 'replacement';
  callback();
  assert.equal(plays, 0);
  key = 'old';
  now = 4000;
  callback();
  assert.equal(plays, 0);
  now = 0;
  clock = { valid: true, serverTime: 2001 };
  callback();
  assert.equal(plays, 1);
  assert.deepEqual(events, ['start-prepare', 'start-timer']);
});

test('a seek during cold startup preserves the countdown; a slow seek waits for every decoder', async t => {
  const f = await fixture(t);
  await f.load();
  const startup = f.room.readinessStartAt;
  assert.equal(startup, f.now() + 1750);
  f.advance(1000);
  await f.ready(f.h);
  await f.ready(f.g);
  assert.equal(f.room.startAt, startup, 'startup buffering overlaps the countdown');
  await f.dispatch('media.seek.relative', { seconds: 15 });
  const seek = f.room.readinessStartAt;
  assert.equal(seek, startup, 'changing the target does not restart the cold countdown');
  f.advance(100);
  await f.ready(f.h);
  await f.ready(f.g);
  assert.equal(f.room.startAt, seek, 'buffered seek retains its original deadline');
  assert.equal(f.watch.position(f.room, seek - 1), 15);
  await f.dispatch('media.seek.absolute', { seconds: 40 });
  const slow = f.room.readinessStartAt;
  f.advance(2500);
  await f.ready(f.h);
  assert.equal(f.room.state.paused, true, 'expiry alone cannot release unready viewers');
  assert.equal(f.watch.position(f.room), 40);
  await f.ready(f.g);
  assert.ok(f.room.startAt > slow);
  assert.equal(f.room.startAt, f.now() + 400, 'slow buffering adds a delivery margin, not a second full lead');
  await f.dispatch('media.seek.start');
  await f.dispatch('media.pause');
  assert.equal(f.room.readinessStartAt, undefined);
  f.advance(2000);
  await f.ready(f.h);
  await f.ready(f.g);
  assert.equal(f.room.state.paused, true);
  await f.dispatch('media.play');
  assert.equal(f.room.startAt, f.now() + 400, 'explicit Play after both decoders are ready uses the delivery margin');
});

test('active seeks wait for the latest target, then release after the measured group lead', async t => {
  const f = await playingRoom(t);
  await f.dispatch('media.seek.absolute', { seconds: 24 });
  const superseded = f.room.readinessVersion;
  await f.ready(f.h);
  f.advance(100);
  await f.dispatch('media.seek.absolute', { seconds: 75 });
  await assert.rejects(f.watch.ready(f.room, f.guest, f.g, f.room.mediaVersion, true, superseded), /Invalid readiness/);
  f.advance(120);
  await f.ready(f.g);
  assert.equal(f.room.state.paused, true, 'the first target’s host acknowledgement cannot release the second');
  assert.equal(f.room.startAt, undefined);
  f.room.viewers.get(f.g).rtts = [{ at: f.mono(), ms: 550 }];
  f.advance(80);
  await f.ready(f.h);
  assert.equal(f.room.startAt, f.now() + 650);
  assert.equal(f.watch.position(f.room, f.now() + 649), 75);
  assert.equal(f.watch.position(f.room, f.now() + 1150), 75.5);
});

test('a paused title needs only the group lead on toggle when all viewers are already ready', async t => {
  const f = await fixture(t);
  await f.load();
  await f.dispatch('media.pause');
  await f.ready(f.h);
  await f.ready(f.g);
  f.advance(11000);
  assert.equal(f.room.state.paused, true, 'decoder readiness never overrides a manual pause');
  await f.dispatch('media.toggle');
  assert.equal(f.room.startAt, f.now() + 400);
  assert.equal(f.room.readinessTimedOut, false);
});

test('explicit Play before the second decoder is ready keeps cold startup coordination', async t => {
  const f = await fixture(t);
  await f.load();
  await f.dispatch('media.pause');
  await f.ready(f.h);
  await f.dispatch('media.play');
  const requested = f.now();
  assert.equal(f.room.state.paused, true);
  assert.equal(f.room.startAt, undefined);
  f.advance(80);
  await f.ready(f.g);
  assert.equal(f.room.startAt, requested + 1750);
});

test('mid-playback seek triggers reportReadiness when readyVersion matches mediaVersion', async () => {
  let readinessReported = 0,
    unlocked = 0;
  const ctx = {
    state: {
      mediaUrl: 'fixture',
      mediaVersion: 'v1',
      streamVersion: 's1',
      waitingForReady: true,
      state: { paused: true, volume: 50, muted: false, duration: 120 },
    },
    selected: 'room',
    mediaSource: 'source-1',
    readyVersion: 'v1',
    playbackClock: { read: () => ({ valid: true }) },
    expected: () => 15,
    hlsPreparationUntil: 0,
    hlsTimelinePending: false,
    syncSeekPending: false,
    probing: false,
    playbackError: '',
    hlsNetworkFailure: undefined,
    autoplayBlocked: false,
    performance: { now: () => 0 },
    document: { visibilityState: 'visible' },
    syncCorrectionMode: 'speed',
    pauseAlarm: { cancel() {} },
    driftCorrection: require('../shared/sync/timing.mjs').correction(),
    startKey: () => 'fixture',
    presentationTiming: require('../shared/sync/timing.mjs').presentation(),
    uburoomPlayback: require('../web/playback-policy'),
    playerWaiting: false,
    video: {
      readyState: 4,
      currentTime: 15,
      seeking: false,
      paused: true,
      playbackRate: 1,
      buffered: { length: 1, start: () => 0, end: () => 30 },
      pause() {},
      play: async () => {},
    },
    reportReadiness: () => {
      readinessReported++;
    },
    unlockLocal: async () => {
      unlocked++;
    },
    renderTransport() {},
    checkVideoFrames() {},
  };
  await install(ctx);
  await ctx.synchronize();
  assert.equal(readinessReported, 1, 'reportReadiness triggered on mid-playback seek');
  assert.equal(unlocked, 0, 'unlockLocal skipped when readyVersion already matches');
});

test('G1 start compensation arms alarm early without seeking an already-aligned warm paused decoder', async () => {
  const estimator = startDelay();
  estimator.record('hls', 150);
  estimator.record('hls', 150);
  let armedAt,
    seeks = 0,
    plays = 0,
    now = 0,
    serverTime = 1000;
  const ctx = {
    state: {
      startAt: 2000,
      serverNow: 1000,
      format: 'hls',
      mediaUrl: 'fixture',
      state: { paused: false, duration: 60, volume: 50, muted: false },
    },
    mediaSource: 'fixture',
    video: {
      currentTime: 0.005,
      readyState: 4,
      seeking: false,
      paused: true,
      playbackRate: 1,
      buffered: { length: 1, start: () => 0, end: () => 10 },
      seek() {},
      pause() {
        this.paused = true;
      },
      async play() {
        plays++;
        this.paused = false;
      },
    },
    startDelay: estimator,
    streamKind: ({ state }) => state?.format || 'default',
    startAlarm: {
      cancel() {},
      arm(_, at) {
        armedAt = at;
      },
    },
    expected: () => 0,
    performance: { now: () => now },
    receivedAt: 0,
    playbackClock: { read: () => ({ valid: true, serverTime, clockUncertaintyMs: 5 }) },
  };
  Object.defineProperty(ctx.video, 'currentTime', {
    get: () => 0.005,
    set: () => {
      seeks++;
    },
  });
  await install(ctx);
  await ctx.synchronize();
  assert.equal(seeks, 0, 'warm aligned decoder keeps target without forward seek');
  assert.equal(armedAt, 1850, 'start alarm fires compMs early');
  serverTime = 1860;
  await ctx.synchronize();
  assert.equal(plays, 1, 'starts playback at triggerAt during pre-startAt lead window');
  assert.equal(seeks, 0, 'pre-startAt lead window does not seek backwards against target');
});
