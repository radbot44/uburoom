'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { mountModule } = require('./helpers/watch-module');
const syncWiring = require('../web/watch/sync-wiring.js');
const syncQualityReport = require('../web/watch/sync-quality.js');
const commands = require('../web/watch/commands.js');
const roomResync = require('../web/watch/room-resync.js');
const { createScheduler } = require('../web/watch/scheduler.js');
const { clock, target, presentation, controlSignal } = require('../shared/sync/timing.mjs');
function fixture() {
  let mono = 0,
    wall = 100000;
  const c = clock({ monotonic: () => mono, wall: () => wall });
  const tick = (ms, date = ms) => {
    mono += ms;
    wall += date;
  };
  function sample(up = 10, down = up, processing = 0, step = 0) {
    const request = c.begin();
    tick(up);
    const received = wall + 500 + step;
    tick(processing);
    const sent = wall + 500 + step;
    tick(down);
    return c.add(request, {
      serverReceivedAt: received,
      serverSentAt: sent,
      serverProcessingMs: processing,
      clockEpoch: 'server',
    });
  }
  return { c, tick, sample, now: () => mono };
}
test('four timestamps separate processing and RTT, bound asymmetric delay, and ignore client wall offsets', () => {
  for (const rtt of [20, 100, 200, 300, 450]) {
    const f = fixture();
    assert.equal(f.sample(rtt / 2, rtt / 2, 83), true);
    const t = f.c.read();
    assert.equal(t.networkRttMs, rtt);
    assert.equal(t.clockOffsetMs, 500);
    assert.equal(t.serverTime, 100500 + f.now());
    assert.ok(t.clockUncertaintyMs >= rtt / 2);
  }
  const f = fixture();
  f.sample(20, 280, 70);
  const t = f.c.read();
  assert.equal(t.clockOffsetMs, 370);
  assert.ok(Math.abs(t.serverTime - (100500 + f.now())) <= t.clockUncertaintyMs);
});
test('clock rejects jitter/malformed/reordered exchanges; refinements slew without target jumps', () => {
  const f = fixture();
  f.sample();
  const first = f.c.read();
  // Finish acquisition first; until then a mapping outside a better sample's range steps into it.
  for (let i = 0; i < 7; i++) {
    f.tick(1000);
    f.sample();
  }
  f.tick(1000);
  assert.equal(f.sample(10, 700), false);
  assert.equal(f.c.read().clockOffsetMs, 500);
  assert.equal(f.c.read().clockReason, 'jitter');
  f.tick(1000);
  f.sample(10, 10, 0, 20);
  assert.equal(f.c.read().clockOffsetMs, 500);
  f.tick(1000);
  assert.ok(Math.abs(f.c.read().clockOffsetMs - 500) <= 2.001);
  const request = f.c.begin();
  f.tick(10);
  assert.equal(f.c.add(request, { serverReceivedAt: NaN }), false);
  f.c.reset();
  assert.equal(
    f.c.add(request, { serverReceivedAt: 1, serverSentAt: 1, serverProcessingMs: 0, clockEpoch: 'server' }),
    false,
  );
  assert.equal(first.valid, true);
  assert.equal(f.c.read().valid, false);
});
test('clock expires, detects sleep/wake and both directions of wall jumps, and requires agreement on server steps', () => {
  for (const jump of [-4745, 4745]) {
    const f = fixture();
    f.sample();
    f.tick(1000, 1000 + jump);
    assert.equal(f.c.read().valid, false);
    assert.equal(f.sample(), true);
  }
  const f = fixture();
  f.sample();
  f.tick(5100);
  assert.equal(f.c.read().valid, false);
  assert.equal(f.sample(), true);
  const revision = f.c.read().clockRevision;
  assert.equal(f.sample(10, 10, 0, 2000), false);
  assert.equal(f.sample(10, 10, 0, 2000), false);
  assert.equal(f.sample(10, 10, 0, 2000), true);
  assert.ok(f.c.read().clockRevision > revision);
  assert.equal(f.c.read().clockOffsetMs, 2500);
});
test('a stable slower route is reacquired without a thirty-second clock outage', () => {
  const f = fixture();
  f.sample();
  f.tick(700);
  assert.equal(f.sample(150, 150), false);
  f.tick(700);
  assert.equal(f.sample(150, 150), false);
  f.tick(700);
  assert.equal(f.sample(150, 150), true);
  assert.equal(f.c.read().networkMinRttMs, 300);
  assert.equal(f.c.read().clockOffsetMs, 500);
  assert.ok(f.c.read().clockUncertaintyMs >= 150);
  assert.ok(f.c.read().clockStabilityMs <= 30, 'stable high-RTT path retains low clockStabilityMs');
  f.tick(700);
  assert.equal(f.sample(250, 250), false, 'jitter spike rejected');
  assert.ok(f.c.read().clockStabilityMs > 100, 'excess jitter inflates clockStabilityMs past cutoff');
});
test('shared target removes response-arrival bias and follows pause, seek, replacement and bounds', () => {
  const state = { serverNow: 100000, state: { position: 10, duration: 60, paused: false } };
  assert.equal(target(state, 100150), 10.15);
  assert.equal(target(state, 200000), 60);
  assert.equal(target({ ...state, state: { ...state.state, paused: true } }, 100150), 10);
  assert.equal(target({ ...state, state: { position: 42, duration: 100, paused: false } }, 101000), 43);
  assert.equal(target({ ...state, state: { position: 0, duration: 5, paused: true } }, 101000), 0);
  assert.equal(target(state, undefined), undefined);
});
test('throttled page ticks run due playback work once without replaying a backlog', () => {
  let time = 0;
  const calls = [];
  const { every, tick } = createScheduler({ now: () => time, set: () => 1, clear() {} });
  const stop = every(500, () => calls.push('sync'));
  every(1000, () => calls.push('observe'));
  for (time of [250, 500, 750, 1000]) tick();
  assert.deepEqual(calls.splice(0), ['sync', 'sync', 'observe']);
  // One browser wakeup per second and then a long suspension.
  for (time of [2000, 3000, 43100]) {
    tick();
    tick();
    assert.deepEqual(calls.splice(0), ['sync', 'observe']);
  }
  time = 43500;
  tick();
  assert.deepEqual(calls.splice(0), ['sync']);
  stop();
  time = 44000;
  tick();
  assert.deepEqual(calls, ['observe']);
});
test('watch sync starts playback with the mounted player and reacquires the target after clock loss', async t => {
  let valid = true,
    renders = 0;
  const {
    view: ctx,
    api,
    restore,
  } = mountModule(syncWiring, {
    selected: 'room',
    mediaSource: 'fixture',
    state: {
      mediaUrl: 'fixture',
      mediaVersion: 'media',
      format: 'file',
      serverNow: 100000,
      state: { position: 10, duration: 60, paused: false, volume: 50, muted: false },
    },
    document: { visibilityState: 'visible' },
    time: {
      clock: { read: () => ({ valid, serverTime: valid ? 100300 : undefined }) },
      presentation: presentation(),
      target: state => target(state, valid ? 100300 : undefined),
    },
    video: {
      currentTime: 10.3,
      duration: 60,
      readyState: 4,
      seeking: false,
      playbackRate: 1,
      paused: true,
      buffered: { length: 0 },
      async play() {
        this.paused = false;
      },
    },
  });
  t.after(() => {
    ctx.sync?.close();
    restore();
  });
  // The transport is mounted after sync wiring registers its event handlers.
  ctx.renderTransport = () => renders++;
  api.initializeSync();
  assert.equal(api.expected(), 10.3);
  await ctx.sync.synchronize();
  assert.equal(ctx.video.paused, false);
  assert.equal(ctx.readyVersion, 'media');
  assert.equal(renders, 1);
  assert.equal(ctx.video.playbackRate, 1);
  valid = false;
  ctx.video.currentTime = 5;
  await ctx.sync.synchronize();
  assert.equal(ctx.video.currentTime, 5);
  assert.equal(ctx.video.playbackRate, 1);
  valid = true;
  ctx.reconnecting = true;
  await ctx.sync.synchronize();
  assert.equal(ctx.video.currentTime, 5, 'the new socket clock cannot authorize the previous room snapshot');
  ctx.reconnecting = false;
  await ctx.sync.synchronize();
  assert.equal(ctx.video.currentTime, 10.3, 'fresh clock permits meaningful catch-up');
});
test('a wake-up clock cannot seek to a stale pause while the refreshed room snapshot is pending', async t => {
  let valid = false;
  const socket = { readyState: 1 };
  const clock = t.mock.fn();
  const refresh = Promise.withResolvers();
  const { view, restore } = mountModule(syncWiring, {
    selected: 'room',
    viewerId: 'viewer',
    roomLanes: { roomId: 'room', viewerId: 'viewer', socket },
    transport: { ready: true, socket, clock },
    receivedAt: 0,
    mediaSource: 'fixture',
    state: {
      id: 'room',
      mediaUrl: 'fixture',
      mediaVersion: 'media',
      state: { position: 5, duration: 60, paused: true, volume: 50, muted: false },
    },
    time: {
      mono: () => 6500,
      clock: { read: () => ({ valid }) },
      presentation: presentation(),
      target: state => state.state.position,
    },
    video: {
      currentTime: 10,
      duration: 60,
      readyState: 4,
      paused: true,
      pause() {},
      playbackRate: 1,
      buffered: { length: 0 },
    },
    refreshState: () => refresh.promise,
    syncQuality: { breakSample() {} },
    choppyDetector: { interrupt() {} },
    document: { visibilityState: 'hidden' },
  });
  t.after(() => {
    view.sync.close();
    restore();
  });
  view.initializeSync();
  // Moving to an already visible PiP document has no visibilitychange event.
  view.pipWindow = { document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) };
  view.observePlayerVisibility();
  assert.deepEqual(clock.mock.calls[0].arguments, [{ refresh: true }]);
  valid = true;
  view.clockRecovered();
  await view.sync.synchronize();
  assert.equal(view.video.currentTime, 10);
  view.state.state.position = 25;
  refresh.resolve({ ok: true });
  await refresh.promise;
  assert.equal(view.video.currentTime, 25);
});
test('late rejoins and failures cannot overwrite a newer authorized state', async () => {
  const pending = [],
    applied = [];
  const { view: ctx } = mountModule(roomResync, {
    selected: 'room',
    stateRequestSequence: 0,
    viewerId: 'viewer',
    preferredQuality: 'direct',
    time: {
      mono: () => performance.now(),
      clock: { begin: () => ({ sent: performance.now() }), add() {}, read: () => ({}) },
      observation: { update: () => 0 },
    },
    diagnostics: { record() {} },
    roomLink: { join: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) },
    observationClockRevision: 0,
    playbackError: '',
    applyState: v => applied.push(v.marker),
    fail() {},
    reportReadiness() {},
    unavailable() {
      throw new Error('Old failure must not clear new state');
    },
  });
  const first = ctx.rejoinRoom(),
    second = ctx.rejoinRoom();
  pending[1].resolve({ marker: 'new', serverNow: Date.now() });
  await second;
  pending[0].resolve({ marker: 'old', serverNow: Date.now() });
  await first;
  assert.deepEqual(applied, ['new']);
  const third = ctx.rejoinRoom(),
    fourth = ctx.rejoinRoom();
  pending[3].resolve({ marker: 'newest', serverNow: Date.now() });
  await fourth;
  pending[2].reject(new Error('old failure'));
  await third;
  assert.deepEqual(applied, ['new', 'newest']);
});
test('command deadlines use fresh mapped time and never queue controls without a clock', async () => {
  const sent = [];
  const send = async (id, data, options) => {
    sent.push({ id, data, options });
    return { status: 'applied' };
  };
  let valid = true;
  const { view: ctx } = mountModule(commands, {
    switchingRoom: false,
    reconnecting: false,
    transport: { ready: true },
    selected: 'room',
    viewerId: 'viewer',
    state: { epoch: 'current', state: { paused: false } },
    pending: false,
    qualityPending: false,
    time: {
      read: () => ({ valid, serverTime: 100000 }),
      clock: { read: () => ({ valid, serverTime: 100000 }) },
      mono: () => 0,
      wall: () => 0,
    },
    diagnosticSample() {},
    diagnostics: { record() {} },
    fail() {},
    roomLink: { command: send },
    refreshState: async () => {},
    renderLibrary() {},
    renderVisibility() {},
    renderTransport() {},
    pumpVolume() {},
  });
  await ctx.execute({ action: 'media.pause' });
  assert.equal(sent[0].data.expiresAt, 102500);
  assert.equal(sent[0].data.epoch, 'current');
  assert.deepEqual(sent[0].options, {});
  valid = false;
  await assert.rejects(ctx.execute({ action: 'media.pause' }), /timing is refreshing/);
  assert.equal(sent.length, 1);
  assert.equal(ctx.pending, false);
  valid = true;
  ctx.reconnecting = true;
  await assert.rejects(ctx.execute({ action: 'media.pause' }), /Reconnecting/);
  assert.equal(sent.length, 1, 'controls are not queued during reconnect');
  ctx.reconnecting = false;
  ctx.volumePending = false;
  ctx.savePlayerPreferences = () => {};
  const releases = [];
  ctx.roomLink.command = () => new Promise(resolve => releases.push(resolve));
  const volume = ctx.execute({ action: 'media.volume.set', args: { percent: 17 } });
  assert.equal(ctx.pending, false, 'personal volume does not lock unrelated controls');
  const shared = ctx.execute({ action: 'media.pause' });
  assert.equal(ctx.pending, true);
  releases[0]({ status: 'applied' });
  await volume;
  assert.equal(ctx.pending, true, 'volume completion cannot unlock a concurrent shared command');
  releases[1]({ status: 'applied' });
  await shared;
  assert.equal(ctx.pending, false);

  ctx.roomLink.command = send;
  ctx.state.durable = true;
  for (const [action, mediaUrl, timeoutMs] of [
    ['media.tracks.set', 'fixture', 120000],
    ['media.stream.refresh', 'fixture', 120000],
    ['queue.bulk', 'fixture', 120000],
    ['media.play', 'fixture', undefined],
    ['media.play', undefined, 120000],
    ['queue.add', 'fixture', undefined],
    ['queue.add', undefined, 120000],
    ['queue.suggestion.accept', undefined, 120000],
  ]) {
    ctx.state.mediaUrl = mediaUrl;
    await ctx.execute({ action });
    assert.equal(sent.at(-1).options.timeoutMs, timeoutMs, action);
    assert.equal(sent.at(-1).data.expiresAt, 102500, action);
  }
});

test('ordinary unlocked resume does not play a probe before its shared deadline', async () => {
  let probes = 0;
  const { view: ctx } = mountModule(commands, {
    switchingRoom: false,
    reconnecting: false,
    transport: { ready: true },
    selected: 'room',
    viewerId: 'viewer',
    readyVersion: 'media',
    autoplayBlocked: false,
    state: { epoch: 'current', mediaVersion: 'media', state: { paused: true, duration: 120 } },
    pending: false,
    qualityPending: false,
    expected: () => 10,
    unlockLocal: async () => {
      probes++;
    },
    time: { clock: { read: () => ({ valid: true, serverTime: 100000 }) }, mono: () => 0, wall: () => 0 },
    diagnosticSample() {},
    diagnostics: { record() {} },
    fail() {},
    roomLink: { command: async () => ({ status: 'applied' }) },
    refreshState: async () => {},
    renderLibrary() {},
    renderVisibility() {},
    renderTransport() {},
    pumpVolume() {},
  });
  await ctx.execute({ action: 'media.play' });
  assert.equal(probes, 0);
  ctx.autoplayBlocked = true;
  await ctx.execute({ action: 'media.play' });
  assert.equal(probes, 1, 'blocked playback still unlocks in the user gesture');
});
test('presentation measures compositor cadence and callback gaps, never equating them to dropped pixels', () => {
  const p = presentation();
  const a = p.frame(20, {
    mediaTime: 1,
    expectedDisplayTime: 22,
    presentationTime: 18,
    presentedFrames: 1,
    processingDuration: 0.003,
  });
  assert.equal(a.frameIntervalMs, undefined);
  assert.equal(a.frameCallbackLatenessMs, -2);
  assert.equal(a.frameProcessingMs, 3);
  const b = p.frame(63, { mediaTime: 1 + 1 / 24, expectedDisplayTime: 64, presentedFrames: 3 });
  assert.equal(b.frameIntervalMs, 42);
  assert.equal(b.frameCallbackGap, 1);
  assert.equal(p.frame(64, { mediaTime: 1 + 1 / 24, expectedDisplayTime: 65, presentedFrames: 4 }).frameRepeated, true);
  p.reset();
  assert.equal(p.frame(200, { mediaTime: 9, expectedDisplayTime: 200, presentedFrames: 1 }).frameIntervalMs, undefined);
});

test('presentation tracker manages time-based smoothing, reinitialization, interruption lifecycle and read validity', () => {
  const p = presentation();
  const ctx = 'room:m1:s1:0:0:0:undefined';

  const f1 = p.frame(
    1000,
    { mediaTime: 10.05, expectedDisplayTime: 1000, presentedFrames: 1 },
    { target: 10.0, context: ctx, clockRevision: 1 },
  );
  assert.ok(Math.abs(f1.presentationErrorMs - 50) < 1e-4);
  assert.ok(Math.abs(f1.smoothedPresentationErrorMs - 50) < 1e-4);
  assert.equal(f1.presentationReset, true);

  const r1 = p.read(1050, { context: ctx, clockRevision: 1 });
  assert.equal(r1.valid, true);
  assert.ok(Math.abs(r1.errorMs - 50) < 1e-4);
  assert.ok(Math.abs(r1.smoothedErrorMs - 50) < 1e-4);
  assert.equal(r1.ageMs, 50);
  assert.equal(r1.samples, 1);
  assert.equal(r1.reason, 'fresh');

  const f2 = p.frame(
    1040,
    { mediaTime: 10.07, expectedDisplayTime: 1040, presentedFrames: 2 },
    { target: 10.0, context: ctx, clockRevision: 1 },
  );
  assert.ok(Math.abs(f2.presentationErrorMs - 70) < 1e-4);
  // Time-based smoothing: 40 ms after the first frame the new sample weighs 1 - e^(-40/100).
  assert.ok(Math.abs(f2.smoothedPresentationErrorMs - (50 + (1 - Math.exp(-0.4)) * 20)) < 1e-9);
  assert.equal(f2.presentationReset, false);

  const r2 = p.read(1040, { context: ctx, clockRevision: 1 });
  assert.equal(r2.samples, 2);

  const rStale = p.read(2500, { context: ctx, clockRevision: 1 });
  assert.equal(rStale.valid, false);
  assert.equal(rStale.reason, 'stale');
  assert.ok(Math.abs(rStale.errorMs - 70) < 1e-4);
  assert.equal(rStale.ageMs, 1460);

  const f3 = p.frame(
    2600,
    { mediaTime: 11.6, expectedDisplayTime: 2600, presentedFrames: 3 },
    { target: 11.5, context: ctx, clockRevision: 1 },
  );
  assert.ok(Math.abs(f3.presentationErrorMs - 100) < 1e-4);
  assert.ok(Math.abs(f3.smoothedPresentationErrorMs - 100) < 1e-4);
  assert.equal(f3.presentationReset, true);

  const otherCtx = 'room2:m1:s1:0:0:0:undefined';
  assert.equal(p.read(2650, { context: otherCtx, clockRevision: 1 }).valid, false);
  assert.equal(p.read(2650, { context: otherCtx, clockRevision: 1 }).reason, 'context');
  const fContext = p.frame(
    2650,
    { mediaTime: 11.65, expectedDisplayTime: 2650, presentedFrames: 4 },
    { target: 11.5, context: otherCtx, clockRevision: 1 },
  );
  assert.equal(fContext.presentationReset, true);

  assert.equal(p.read(2660, { context: otherCtx, clockRevision: 2 }).valid, false);
  assert.equal(p.read(2660, { context: otherCtx, clockRevision: 2 }).reason, 'clock');
  const fClock = p.frame(
    2690,
    { mediaTime: 11.69, expectedDisplayTime: 2690, presentedFrames: 5 },
    { target: 11.5, context: otherCtx, clockRevision: 2 },
  );
  assert.equal(fClock.presentationReset, true);

  const fGap = p.frame(
    3000,
    { mediaTime: 12.0, expectedDisplayTime: 3000, presentedFrames: 6 },
    { target: 11.8, context: otherCtx, clockRevision: 2 },
  );
  assert.equal(fGap.presentationReset, true);

  for (let i = 0; i < 10; i++) {
    p.frame(
      3100 + i * 40,
      { mediaTime: 12.0 + (i + 1) * 0.04, expectedDisplayTime: 3100 + i * 40, presentedFrames: 7 + i },
      { target: 12.0 + (i + 1) * 0.04, context: otherCtx, clockRevision: 2 },
    );
  }
  assert.ok(p.cadence() > 0, 'cadence was learned');
  const learnedCadence = p.cadence();

  p.interrupt('pause');
  assert.equal(p.cadence(), learnedCadence, 'interrupt preserves cadence');
  const rInt = p.read(3600, { context: otherCtx, clockRevision: 2 });
  assert.equal(rInt.valid, false);
  assert.equal(rInt.smoothedErrorMs, undefined);
  assert.equal(rInt.reason, 'pause');

  const fAfterInt = p.frame(
    4000,
    { mediaTime: 13.0, expectedDisplayTime: 4000, presentedFrames: 20 },
    { target: 13.02, context: otherCtx, clockRevision: 2 },
  );
  assert.equal(fAfterInt.presentationReset, true);

  p.reset();
  assert.equal(p.cadence(), 0);
  const rReset = p.read(4100);
  assert.equal(rReset.valid, false);
  assert.equal(rReset.errorMs, undefined);
  assert.equal(rReset.reason, 'none');
});

test('sync-quality reporting rejects interrupted presentation samples while retaining the 2500ms window for uninterrupted samples', () => {
  const p = presentation();
  const samples = [];
  const { view: ctx } = mountModule(syncQualityReport, {
    selected: 'room',
    viewerId: 'viewer',
    mediaSource: 'https://media',
    state: {
      id: 'room',
      mediaUrl: 'https://media',
      streamVersion: 's',
      mediaVersion: 'm',
      serverNow: 100000,
      state: { paused: false, position: 10, duration: 100 },
      waitingForReady: false,
    },
    video: { currentTime: 10.0, paused: false, seeking: false, readyState: 4, playbackRate: 1 },
    playerWaiting: false,
    probing: false,
    playbackError: false,
    autoplayBlocked: false,
    readyVersion: 'm',
    document: { visibilityState: 'visible' },
    syncQualityContext: 'room:viewer:m:s',
    syncQualityClockRevision: 1,
    syncQualitySettleUntil: 0,
    lastPresentationBreak: 0,
    sync: { timelinePending: false, contextKey: () => 'room:viewer:m:s' },
    time: { presentation: p, mono: () => 0 },
    syncQuality: {
      reset() {},
      breakSample() {},
      sample(data) {
        samples.push(data);
      },
    },
  });

  const timingClock = { valid: true, clockAgeMs: 50, clockUncertaintyMs: 20, clockRevision: 1, serverTime: 100000 };
  const syncKey = 'room:viewer:m:s';

  // 1. Frame recorded at t=1000 with presentation error = +120ms (currentTime=10.0, target=10.0 => position error=0ms)
  p.frame(
    1000,
    { mediaTime: 10.12, expectedDisplayTime: 1000, presentedFrames: 1 },
    { target: 10.0, context: syncKey, clockRevision: 1 },
  );

  // 2. Uninterrupted sample at t=2500: age=1500ms > 1000ms controller freshness, but <= 2500ms sync quality window
  ctx.sampleSyncQuality(timingClock, 2500);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].source, 'presentation');
  assert.ok(
    Math.abs(samples[0].errorMs - 120) < 1e-4,
    'uninterrupted sample contributes presentation error up to 2500ms',
  );

  for (const [i, reason] of ['pause', 'seek', 'waiting', 'visibilitychange'].entries()) {
    p.interrupt(reason);
    ctx.sampleSyncQuality(timingClock, 2600 + i * 100);
    assert.equal(samples[i + 1].source, 'position');
    assert.equal(samples[i + 1].errorMs, 0, reason);
  }

  p.frame(
    3000,
    { mediaTime: 10.05, expectedDisplayTime: 3000, presentedFrames: 2 },
    { target: 10.0, context: syncKey, clockRevision: 1 },
  );
  ctx.sampleSyncQuality(timingClock, 3050);
  assert.equal(samples[5].source, 'presentation');
  assert.ok(Math.abs(samples[5].errorMs - 50) < 1e-4);
});

test('controlSignal selects presentation, blend, or position based on 90/180 ms divergence and validity', () => {
  const pres = (errorMs = -100, overrides = {}) => ({
    valid: true,
    errorMs,
    smoothedErrorMs: errorMs,
    ageMs: 20,
    reason: 'fresh',
    ...overrides,
  });
  for (const [label, opts, want] of [
    [
      'ahead',
      { currentTime: 10.05, presentation: pres(50) },
      { source: 'presentation', error: -0.05, divergenceMs: 0 },
    ],
    ['90ms boundary', { currentTime: 9.81, presentation: pres() }, { source: 'presentation', divergenceMs: 90 }],
    ['120ms blend', { currentTime: 9.78, presentation: pres() }, { source: 'blend', divergenceMs: 120 }],
    ['180ms blend', { currentTime: 9.72, presentation: pres() }, { source: 'blend', divergenceMs: 180 }],
    [
      '200ms position',
      { currentTime: 9.7, presentation: pres() },
      { source: 'position', reason: 'divergent', divergenceMs: 200 },
    ],
    ['missing', { currentTime: 9.8, presentation: undefined }, { source: 'position', reason: 'none' }],
    [
      'stale',
      { currentTime: 9.8, presentation: pres(-100, { valid: false, ageMs: 1200, reason: 'stale' }) },
      { source: 'position', reason: 'stale' },
    ],
    ['hidden', { currentTime: 9.8, presentation: pres(), visible: false }, { source: 'position', reason: 'hidden' }],
    [
      'clock invalid',
      { currentTime: 9.8, presentation: pres(), clockValid: false },
      { source: 'position', reason: 'clock-invalid' },
    ],
    [
      'ineligible',
      { currentTime: 9.8, presentation: pres(), eligible: false },
      { source: 'position', reason: 'ineligible' },
    ],
  ]) {
    const got = controlSignal({ target: 10.0, clockValid: true, visible: true, eligible: true, ...opts });
    for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `${label}.${k}`);
  }
});

test('clock tolerates one isolated outlier sample and invalidates only after consecutive suspect samples', () => {
  const { clock } = require('../shared/sync/timing.mjs');
  let mono = 1000,
    wall = 1700000000000;
  const c = clock({ monotonic: () => mono, wall: () => wall });
  const ex = (rtt, offset) => {
    const req = c.begin();
    mono += rtt;
    wall += rtt;
    return c.add(req, {
      serverReceivedAt: req.sent + offset + rtt / 2,
      serverSentAt: req.sent + offset + rtt / 2,
      serverProcessingMs: 0,
      clockEpoch: 'e1',
    });
  };
  assert.equal(ex(20, 5000), true);
  assert.equal(c.read().valid, true);
  mono += 500;
  wall += 500;
  assert.equal(ex(20, 5600), false, 'single outlier is rejected');
  assert.equal(c.read().valid, true, 'single isolated outlier preserves clock validity');
  mono += 500;
  wall += 500;
  assert.equal(ex(20, 5000), true, 'next normal sample clears suspect run');
  mono += 500;
  wall += 500;
  ex(20, 5600);
  mono += 500;
  wall += 500;
  ex(20, 5600);
  assert.equal(c.read().valid, false, 'two consecutive suspect outliers mark the clock uncertain');
  mono += 500;
  wall += 500;
  assert.equal(ex(20, 5600), true, 'third agreeing outlier rebases onto the new step');
  assert.equal(c.read().valid, true);
});

test('a local unlock cannot retarget a click or renew its deadline', () => {
  const state = {
    room: { selected: 'room', state: { epoch: 'one', mediaVersion: 'video' } },
    identity: { viewerId: 'viewer' },
    connection: { transport: { ready: true, socket: {} } },
    stream: { mediaSource: 'source' },
    lobby: {},
  };
  const click = commands.captureCommand(state);
  assert.ok(commands.sameCommandTarget(state, click));
  const current = (time = 1000) => commands.commandCurrent(state, click, { valid: true, serverTime: time }, 3500);
  assert.ok(current());
  assert.equal(current(3500), false);
  for (const [target, key, value] of [
    [state.room, 'selected', 'other'],
    [state.room.state, 'epoch', 'two'],
    [state.room.state, 'mediaVersion', 'replacement'],
    [state.stream, 'mediaSource', 'different-file'],
    [state.identity, 'viewerId', 'other-viewer'],
    [state.lobby, 'switchingRoom', true],
    [state.connection.transport, 'connectionId', 'new-connection'],
    [state.connection.transport, 'socket', {}],
    [state.connection, 'reconnecting', true],
    [state.room, 'state', undefined],
  ]) {
    const original = target[key];
    target[key] = value;
    assert.equal(commands.sameCommandTarget(state, click), false, key);
    assert.equal(current(), false);
    target[key] = original;
  }
});

test('personal stream and volume updates leave pause and seek available without redrawing the room', async t => {
  const preferences = { volume: 65, muted: false };
  const waiting = Promise.withResolvers(),
    sent = [];
  const roomRefresh = t.mock.fn();
  const libraryRefresh = t.mock.fn();
  const context = mountModule(commands, {
    selected: 'room',
    viewerId: 'viewer',
    state: { epoch: 'one', mediaVersion: 'video', mediaUrl: '/stream', state: { paused: false } },
    transport: { ready: true, socket: {} },
    time: { clock: { read: () => ({ valid: true, serverTime: 1000 }) } },
    roomLink: {
      command(_id, { command }) {
        sent.push(command.action);
        if (command.action === 'media.tracks.set' || command.action === 'media.volume.set') return waiting.promise;
        return Promise.resolve({ status: 'applied' });
      },
    },
    fail() {},
    renderTransport() {},
    renderLibrary: libraryRefresh,
    renderVisibility: roomRefresh,
    savePlayerPreferences(change) {
      Object.assign(preferences, change);
    },
    pumpVolume() {},
    diagnosticSample() {},
    choppyDetector: { interrupt() {} },
    diagnostics: { record() {} },
  });
  t.after(context.restore);
  const track = context.api.execute({ action: 'media.tracks.set', args: { audioId: '2' } });
  const volume = context.api.execute({ action: 'media.volume.set', args: { percent: 65 } });
  await context.api.execute({ action: 'media.pause' });
  await context.api.execute({ action: 'media.seek.absolute', args: { seconds: 40 } });
  await assert.rejects(context.api.execute({ action: 'media.delivery.set', args: { mode: 'auto' } }), /finish loading/);
  assert.deepEqual(sent, ['media.tracks.set', 'media.volume.set', 'media.pause', 'media.seek.absolute']);
  const refreshes = () => [roomRefresh.mock.callCount(), libraryRefresh.mock.callCount()];
  assert.deepEqual(refreshes(), [2, 2], 'pause and seek both release the shared controls');
  await context.api.execute({ action: 'media.mute' });
  assert.equal(preferences.muted, true);
  waiting.resolve({ status: 'applied' });
  await Promise.all([track, volume]);
  assert.equal(preferences.muted, true, 'a delayed slider acknowledgement cannot undo the later Mute');
  assert.equal(context.view.qualityPending, false);
  assert.equal(context.view.volumePending, false);
  assert.deepEqual(refreshes(), [3, 3], 'personal acknowledgements leave those controls alone');
});

test('a playing Original can only promote HLS for the same room timeline and selected audio', () => {
  const { canPromoteFile } = require('../web/watch/delivery.js');
  const original = {
    id: 'room',
    epoch: 'session',
    mediaServerId: 'library',
    mediaVersion: 'video',
    mediaId: 'episode',
    mediaUrl: '/original',
    readinessVersion: 4,
    format: 'file',
    quality: 'direct',
    state: { paused: false },
    tracks: { audioId: 'en' },
  };
  const next = { ...original, format: 'hls', quality: '360p2', mediaUrl: '/replacement' };
  assert.equal(canPromoteFile(original, next), true);
  for (const change of [
    { id: 'elsewhere' },
    { epoch: 'reopened' },
    { mediaServerId: 'another' },
    { mediaVersion: 'restart' },
    { mediaId: 'credits' },
    { readinessVersion: 5 },
    { waitingForReady: true },
    { format: 'file' },
    { fallbackActive: true },
    { tracks: { audioId: 'fr' } },
    { state: { paused: true } },
  ])
    assert.equal(canPromoteFile(original, { ...next, ...change }), false, JSON.stringify(change));
});

test('a quality change can hold the old stream however long the server takes to prepare it', t => {
  const context = mountModule(require('../web/watch/delivery.js'), {
    selected: 'room',
    state: { format: 'av1', mediaUrl: '/old' },
    config: {},
    playerPreferences: {},
    time: { mono: () => 60000 },
    activePlayer: { readyState: () => 4, currentTime: () => 10, bufferedAhead: () => 30 },
    activity: false,
    hlsClientConfig() {},
  });
  t.after(context.restore);
  // Mounting resets the click time, so it is now far more than ten seconds old.
  context.view.av1 = {};
  const next = { format: 'av1' };
  assert.equal(context.api.canHoldStream(next), false, 'an unrelated later update is not held');
  context.view.qualityPending = { action: 'media.tracks.set' };
  assert.equal(context.api.canHoldStream(next), false, 'a track change is not held as a quality change');
  context.view.qualityPending = { action: 'media.quality.set' };
  assert.equal(context.api.canHoldStream(next), true);
});

test('the switching meter needs moving pictures and paired audio codes on both sides of the action', () => {
  const { analyseSwitch, FPS, SWEEP } = require('../scripts/lib/switch-meter');
  const mark = 1980; // Between frames, clear of sub-millisecond audio clock rounding.
  const picture = Array.from({ length: 4 * FPS }, (_, frame) => ({ t: (frame * 1000) / FPS, frame }));
  const audio = picture.map(({ t }) => ({
    id: 0,
    at: t,
    seconds: 1 / FPS,
    blocks: [[t / 1000, 0.1, 0]],
    tones: [[t / 1000, 440, SWEEP.from + (t / 1000) * SWEEP.perSecond]],
  }));
  const analyse = changes => analyseSwitch({ mark, end: 4000, picture, audio, ...changes }, { language: 440 });
  const steady = analyse();
  assert.deepEqual(steady.invalid, []);
  assert.deepEqual(steady.failed, []);
  assert.ok(Number.isFinite(steady.metrics.avShiftMs));
  assert.equal(Math.abs(steady.metrics.avShiftMs), 0);
  const shifted = audio.map(batch =>
    batch.at < mark
      ? batch
      : { ...batch, tones: batch.tones.map(([t, hz, sweep]) => [t, hz, sweep + 0.3 * SWEEP.perSecond]) },
  );
  const drift = analyse({ audio: shifted });
  assert.equal(drift.metrics.avShiftMs, 300);
  assert.deepEqual(drift.failed, ['avShiftMs']);
  const missing = analyse({ picture: picture.filter(row => row.t < mark) });
  assert.equal(missing.metrics.endPlaying, false);
  assert.ok(missing.invalid.length);
  assert.ok(analyse({ picture: [] }).invalid.length);
  // Good audio and enough earlier moving codes cannot vouch for missing picture samples.
  const truncated = analyse({ picture: picture.slice(0, -9) });
  assert.deepEqual(truncated.invalid, ['missing picture samples at the end']);
  assert.equal(truncated.metrics.endPlaying, false);
  const stale = analyse({ picture: picture.filter(row => row.t < 1350 || row.t >= mark) });
  assert.deepEqual(stale.invalid, ['missing picture samples before the switch']);
  assert.equal(stale.metrics.freezeMs, 667, 'retain the measured interval across an invalid control');
  const held = analyse({ picture: picture.map(row => (row.t > 3600 ? { ...row, frame: 86, held: true } : row)) });
  assert.deepEqual(held.invalid, [], 'a sampled hold is a real failure, even at the end');
  assert.deepEqual(held.failed, ['freezeMs']);
  assert.equal(held.metrics.heldMs, 375);
  for (const start of [0, 2 * FPS]) {
    // One surviving code is still too little evidence for measuring a shift.
    for (const keep of [0, 1]) {
      const stripped = audio.map((batch, i) =>
        i >= start && i < start + 2 * FPS - keep ? { ...batch, tones: [[batch.at / 1000, 440, 0]] } : batch,
      );
      const result = analyse({ audio: stripped });
      assert.equal(start ? result.metrics.avPairs : result.control.avPairs, keep);
      assert.ok(result.invalid.some(reason => reason.includes('A/V')));
      assert.equal(result.metrics.avShiftMs, null);
    }
  }
  const wrong = audio.map(batch =>
    batch.at < mark ? batch : { ...batch, tones: batch.tones.map(([t, , sweep]) => [t, 880, sweep]) },
  );
  assert.deepEqual(analyse({ audio: wrong }).failed, ['language']);
});

test('the switching meter separates observed quiet from missing audio blocks', () => {
  const { analyseSwitch, FPS } = require('../scripts/lib/switch-meter');
  const picture = Array.from({ length: 4 * FPS }, (_, frame) => ({ t: (frame * 1000) / FPS, frame }));
  const blocks = Array.from({ length: 1000 }, (_, i) => [i / 250, 0.1, 0]);
  const measure = (...tracks) => {
    const audio = tracks.map((blocks, id) => ({ id, at: blocks.at(-1)[0] * 1000, seconds: 0.004, blocks, tones: [] }));
    return analyseSwitch({ mark: 2000, end: 4000, picture, audio }, { avShift: false });
  };
  const missing = measure(blocks.slice(0, -21));
  assert.deepEqual(missing.invalid, ['missing audio samples after the switch']);
  assert.equal(missing.metrics.silenceMs, 0);
  assert.equal(missing.metrics.audioGapMs, 84);
  assert.equal(missing.metrics.audioGapStartMs, 1916);
  assert.equal(missing.metrics.endPlaying, false);

  const quiet = blocks.map(([t, level]) => [t, t >= 3.976 ? 0 : level, 0]);
  const observed = measure(quiet);
  assert.deepEqual(observed.failed, ['silenceMs']);
  assert.deepEqual(observed.invalid, []);
  assert.equal(observed.metrics.silenceMs, 24);
  assert.equal(observed.metrics.silenceStartMs, 1976);
  assert.deepEqual(measure(quiet, blocks).failed, [], 'another context is audible throughout');
  assert.deepEqual(measure(blocks.slice(0, -6)).invalid, [], 'one pending worklet batch is normal');
  const partial = measure(blocks.slice(0, -4).map(([t, level]) => [t, t >= 3.968 ? 0 : level, 0]));
  assert.equal(partial.metrics.silenceMs, 16);
  assert.equal(partial.metrics.audioGapMs, 16);
  assert.deepEqual(partial.invalid, ['missing audio samples after the switch']);

  const interrupted = measure(blocks.filter(([t]) => t < 2.5 || t >= 2.54));
  assert.deepEqual(interrupted.invalid, ['missing audio samples after the switch']);
  assert.equal(interrupted.metrics.audioGapMs, 40);
  assert.deepEqual(measure(blocks.filter(([t]) => t < 1.984 || t >= 2)).invalid, [
    'missing audio samples before the switch',
  ]);
  picture.push({ t: 3980, frame: 95, paused: true });
  assert.equal(measure(quiet).metrics.silenceMs, 0, 'intentional pauses remain excluded');
});

test('the switching meter dates the first picture gap from the first showing of the current frame', () => {
  const { analyseSwitch, FPS } = require('../scripts/lib/switch-meter');
  const measure = picture => analyseSwitch({ mark: 1980, end: 4000, picture, audio: [] });
  const picture = Array.from({ length: 4 * FPS }, (_, frame) => ({ t: (frame * 1000) / FPS, frame }));
  assert.equal(measure(picture).metrics.freezeMs, 42);
  const delayed = picture.map(row => (row.frame === 48 ? { ...row, t: row.t + 25 } : row));
  const result = measure(delayed.map(row => ({ ...row, started: row.t - (row.frame === 48 ? 25 : 3), readMs: 4 })));
  assert.equal(result.metrics.freezeMs, 67);
  assert.ok(!result.failed.includes('freezeMs'));
  assert.deepEqual(result.metrics.gapTiming, {
    startMs: -22,
    samples: 1,
    maxCallbackGapMs: 45,
    maxCompositeMs: 25,
    maxReadMs: 4,
  });

  // Repeated and unreadable samples spanning the command must not reset an actual freeze.
  const frozen = [
    ...picture.slice(0, 46),
    { t: 1900, frame: 45 },
    { t: 1960, frame: -1 },
    { t: 1970, frame: 45 },
    { t: 1985, frame: -1 },
    ...picture.slice(48),
  ];
  assert.equal(measure(frozen).metrics.freezeMs, 125);
  assert.ok(measure(frozen).failed.includes('freezeMs'));
  frozen.splice(47, 0, { t: 1950, frame: 45, paused: true });
  assert.equal(measure(frozen).metrics.freezeMs, 50, 'the pause before the command ends the earlier gap');
});

test('the two-viewer quality benchmark measures simultaneous moving codes on the intended streams', () => {
  const { checkQualityPair } = require('../scripts/lib/switch-lab');
  const { FPS } = require('../scripts/lib/switch-meter');
  const original = { stream: 1, format: 'file', quality: 'direct' };
  const replacement = { stream: 2, format: 'hls', quality: '360p2' };
  const expect = { pairFrom: 'direct', format: 'hls', quality: '360p2' };
  const check = (alter = () => {}) => {
    // The guest opened one second later. Comparing page-local timestamps would pair the wrong frames.
    const guest = { origin: 1000, mark: 1000, playing: true, picture: [] };
    const host = { origin: 0, mark: 2000, playing: true, picture: [] };
    for (let frame = FPS; frame < 11 * FPS; frame++) {
      const t = (frame * 1000) / FPS;
      guest.picture.push({ t: t - 1000, frame, ...original });
      host.picture.push(t < host.mark ? { t, frame, ...original } : { t, frame: frame - 2, ...replacement });
    }
    const row = { final: {}, failed: [], invalid: [] };
    alter(host, guest, row);
    checkQualityPair(row, [host, guest], expect);
    return row;
  };
  const ok = check();
  assert.deepEqual(ok.failed, []);
  assert.deepEqual(ok.invalid, []);
  assert.equal(ok.pair.before.medianSkewMs, 0);
  assert.equal(ok.pair.at2s.medianSkewMs, 83);
  assert.equal(ok.pair.at7s5.medianSkewMs, 83);
  const skewedStart = check(host => {
    for (const p of host.picture) if (p.t < host.mark) p.frame -= 4;
  });
  assert.deepEqual(skewedStart.invalid, ['viewers already out of sync before the switch']);
  const lag = check(host => {
    for (const p of host.picture) if (p.t > 3000 && p.t < 5000) p.frame -= 2;
  });
  assert.deepEqual(lag.failed, ['picture-skew-at2s']);
  assert.deepEqual(check((host, guest) => (guest.picture.at(-2).stream = 3)).failed, ['other-stream-changed']);
  assert.deepEqual(check(host => (host.picture.at(-1).stream = 1)).failed, ['no-quality-change']);
  assert.deepEqual(check((host, guest) => (guest.playing = false)).failed, ['unsettled-playback']);
  assert.ok(check(host => (host.origin = undefined)).invalid.length);
  assert.ok(check((host, guest) => (guest.picture = [])).invalid.length);
  for (const bad of [{ held: true }, { paused: true }, { frame: -1 }, { frame: 100 }]) {
    const rejected = check((host, guest) => {
      for (const p of guest.picture) if (p.t > 8000) Object.assign(p, bad);
    });
    assert.deepEqual(rejected.invalid, ['too few paired moving pictures at7s5']);
  }
});

test('the rollback benchmark needs a real 503 for the selected replacement and a settled original stream', async () => {
  const { providerFaults, checkRollback } = require('../scripts/lib/switch-lab');
  const { faults, fetcher } = providerFaults(async () => new Response(null, { status: 200 }));
  const request = async (session, bitrate, id = 201) => {
    const root = 'http://fixture.invalid/video/:/transcode/universal/';
    const path = `/library/metadata/${id}`;
    await fetcher(
      `${root}start.m3u8?session=${session}&path=${path}&videoResolution=640x360&maxVideoBitrate=${bitrate}`,
    );
    return (await fetcher(root + 'renditions/hls/segment-002.ts?session=' + session)).status;
  };
  assert.equal(await request('original', 2000), 200);
  faults.failReplacement('201', '360p1');
  const check = final => {
    const initial = { quality: '360p2', format: 'hls', audio: '2011' };
    const row = { initial, final: { ...initial, ...final }, invalid: [], failed: [] };
    checkRollback(row, faults, '360p1');
    return row;
  };
  assert.ok(check().invalid.length, 'leaving the selector untouched is not a rollback');
  assert.equal(await request('original', 2000), 200);
  assert.equal(await request('other-title', 1000, 202), 200);
  assert.equal(await request('other-rate', 2000), 200);
  assert.ok(check().invalid.length);
  assert.equal(await request('replacement', 1000), 503);
  assert.equal(await request('restored', 2000), 200);
  const ok = check();
  assert.deepEqual(ok.invalid, []);
  assert.deepEqual(ok.failed, []);
  assert.equal(ok.replacement.segments503, 1);
  assert.ok(check({ quality: '360p1' }).failed.length);
  assert.ok(check({ audio: '2012' }).failed.includes('changed-audio'));
  assert.ok(check({ switchPending: true }).failed.length);
});
