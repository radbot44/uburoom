'use strict';
const { install } = require('./helpers/watch-sync');
const test = require('node:test'),
  assert = require('node:assert/strict');
const { correction, presentation, jumpCorrection } = require('../shared/sync/timing.mjs');

function fixture() {
  const policy = correction();
  let now = 0;
  return {
    policy,
    step: (ms = 500, extra = {}) =>
      policy.update({ now: (now += ms), error: 0.3, eligible: true, context: 'one', ...extra }),
  };
}

test('small drift stays at native speed at representative cadences and within clock uncertainty', () => {
  for (const fps of [24, 60]) {
    const f = fixture();
    for (let i = 0; i < 100; i++)
      assert.equal(f.step(500, { error: 0.015, frameSeconds: 1 / fps, uncertaintyMs: 10 }), 1);
    // Once settling has passed, the resting band is wider than the settling band.
    for (let i = 0; i < 100; i++)
      assert.equal(f.step(500, { error: 0.028, frameSeconds: 1 / fps, uncertaintyMs: 10 }), 1);
  }
  const f = fixture();
  for (let i = 0; i < 20; i++) assert.equal(f.step(500, { error: 0.1, uncertaintyMs: 250 }), 1);
  const highRtt = fixture();
  for (let i = 0; i < 10; i++)
    assert.equal(
      highRtt.step(500, { error: 0.05, uncertaintyMs: 110, stabilityMs: 25 }),
      1,
      'ignores drift inside asymmetry bound',
    );
  assert.equal(highRtt.step(500, { error: 0.35, uncertaintyMs: 110, stabilityMs: 25 }), 1);
  assert.equal(
    highRtt.step(500, { error: 0.35, uncertaintyMs: 110, stabilityMs: 25 }),
    1.04,
    'corrects resolvable drift on stable high-RTT clock',
  );
  assert.equal(
    highRtt.step(500, { error: 0.1, uncertaintyMs: 110, stabilityMs: 25 }),
    1.015,
    'keeps converging inside the clock uncertainty',
  );
  assert.equal(highRtt.step(500, { error: -0.1, uncertaintyMs: 110, stabilityMs: 25 }), 1, 'exits on a sign change');
  for (let i = 0; i < 3; i++) highRtt.step(500, { error: 0.35, uncertaintyMs: 110, stabilityMs: 25 });
  assert.equal(
    highRtt.step(500, { error: 0.35, uncertaintyMs: 110, stabilityMs: 105 }),
    1,
    'aborts when stabilityMs > 100',
  );
});

test('persistent drift converges with a tapering rate and rests; stalled progress backs off', () => {
  const f = fixture();
  assert.equal(f.step(), 1);
  assert.equal(f.step(), 1.04, 'settling after a reset needs half a second of evidence');
  for (let i = 0; i < 19; i++) assert.equal(f.step(), 1.04);
  assert.equal(f.step(), 1, 'backs off when the error has stopped shrinking');
  for (let i = 0; i < 9; i++) assert.equal(f.step(), 1, 'quiet interval');
  assert.equal(f.step(), 1, 'fresh persistence required');
  assert.equal(f.step(), 1);
  assert.equal(f.step(), 1.04);
  // A player that obeys: the error shrinks at the commanded rate.
  let error = 0.3,
    rate = 1.04,
    previous = rate;
  for (let i = 0; i < 60 && rate !== 1; i++) {
    error -= (rate - 1) * 0.5;
    rate = f.step(500, { error });
    assert.ok(rate <= previous && (rate === 1 || rate >= 1.01), 'the rate only tapers, down to one percent');
    previous = rate;
  }
  assert.equal(rate, 1, 'stops');
  assert.ok(error > 0 && error <= 0.015, `stops near zero without overshoot (${error})`);
  for (let i = 0; i < 40; i++) assert.equal(f.step(500, { error }), 1, 'rests');
});

test('transient/sign-changing drift never accumulates evidence; interrupted playback cancels a burst', () => {
  const f = fixture();
  for (let i = 0; i < 20; i++) assert.equal(f.step(500, { error: i % 2 ? 0.3 : -0.3 }), 1);
  for (const extra of [
    { eligible: false },
    { context: 'replacement' },
    { error: -0.3 },
    { error: NaN },
    { error: 1 },
  ]) {
    const g = fixture();
    for (let i = 0; i < 3; i++) g.step();
    assert.equal(g.step(500, extra), 1);
  }
  const g = fixture();
  for (let i = 0; i < 3; i++) g.step();
  assert.equal(g.step(4000), 1, 'sleep cannot continue a burst');
  g.policy.reset();
  assert.equal(g.step(), 1);
  const ahead = fixture();
  for (let i = 0; i < 2; i++) ahead.step(500, { error: -0.3 });
  assert.equal(ahead.step(500, { error: -0.3 }), 0.96);
  assert.equal(ahead.step(500, { error: -0.05 }), 0.99);
});

test('repeat speed-mode seek requires position correction unless advancing post-seek frames corroborate recovery', async () => {
  let now = 0;
  const p = presentation();
  const ctx = {
    state: { mediaUrl: 'fixture', state: { paused: false, duration: 60 } },
    expected: () => 10 + now / 1000,
    performance: { now: () => now },
    playbackClock: { read: () => ({ valid: true, clockRevision: 1 }) },
    presentationTiming: p,
    syncCorrectionMode: 'speed',
    video: {
      currentTime: 9,
      paused: false,
      readyState: 4,
      seeking: false,
      playbackRate: 1,
      buffered: { length: 1, start: () => 0, end: () => 60 },
    },
  };
  const sync = await install(ctx);
  const frames = () => {
    for (let i = 0; i < 9; i++) {
      now += 40;
      p.frame(
        now,
        { mediaTime: ctx.expected() - 0.04, expectedDisplayTime: now, presentedFrames: now / 40 },
        { target: ctx.expected(), context: sync.contextKey(), clockRevision: 1 },
      );
    }
    ctx.video.currentTime = ctx.expected() - 0.8;
  };
  await sync.synchronize();
  assert.equal(ctx.video.currentTime, 10);
  frames();
  const misreading = ctx.video.currentTime;
  await sync.synchronize();
  assert.equal(ctx.video.currentTime, misreading);
  now += 200;
  await sync.synchronize();
  assert.equal(ctx.video.currentTime, ctx.expected(), 'stale frames cannot veto recovery');
  frames();
  sync.sharedSeek();
  await sync.synchronize();
  assert.equal(ctx.video.currentTime, ctx.expected(), 'a room seek supersedes local evidence');
});

test('pause, buffering, seek, teardown, offline and hidden events immediately restore native speed', async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) f.step();
  const ctx = { driftCorrection: f.policy, video: { playbackRate: 1.005 }, document: { hidden: true } };
  const sync = await install(ctx);
  for (const event of ['pause', 'waiting', 'seeking', 'emptied', 'offline', 'pagehide', 'visibilitychange']) {
    ctx.video.playbackRate = 1.005;
    sync.event(event);
    assert.equal(ctx.video.playbackRate, 1, event);
    assert.equal(f.step(), 1, event + ' cancels persistence');
  }
});

test('default uses proportional drift correction with persistence and recovery guards', async () => {
  let now = 0;
  const jumps = jumpCorrection();
  const ctx = {
    state: { mediaUrl: 'fixture', state: { paused: false, volume: 50, muted: false } },
    expected: () => 10.3,
    playbackClock: { read: () => ({ valid: true, clockUncertaintyMs: 12 }) },
    startKey: () => 'fixture',
    driftCorrection: correction(),
    jumpDriftCorrection: jumps,
    presentationTiming: presentation(),
    syncCorrectionMode: 'speed',
    pauseAlarm: { cancel() {} },
    performance: { now: () => now },
    document: { visibilityState: 'visible' },
    video: {
      currentTime: 10,
      readyState: 4,
      seeking: false,
      paused: false,
      playbackRate: 1,
      buffered: { length: 1, start: () => 0, end: () => 40 },
    },
    hlsPreparationUntil: 0,
    hlsTimelinePending: false,
    syncSeekPending: false,
    uburoomPlayback: require('../web/playback-policy'),
    playerWaiting: false,
    probing: false,
    playbackError: '',
    hlsNetworkFailure: undefined,
    renderTransport() {},
    checkVideoFrames() {},
  };
  await install(ctx);
  await ctx.synchronize();
  assert.equal(ctx.video.playbackRate, 1, 'waits for sustained drift before adjusting speed');
  now = 500;
  await ctx.synchronize();
  assert.equal(ctx.video.playbackRate, 1.04, 'applies proportional speed adjustment');
  now = 1000;
  await ctx.synchronize();
  assert.equal(ctx.video.playbackRate, 1.04);
  ctx.video.currentTime = 10.25;
  now = 1500;
  await ctx.synchronize();
  assert.equal(ctx.video.playbackRate, 1.01, 'tapers rate smoothly as viewer catches up');
  ctx.playerWaiting = true;
  now = 2000;
  await ctx.synchronize();
  assert.equal(ctx.video.playbackRate, 1);
  ctx.playerWaiting = false;
  ctx.document.visibilityState = 'hidden';
  now = 2500;
  await ctx.synchronize();
  assert.equal(ctx.video.playbackRate, 1);

  jumps.committed({ now: 3000, frames: 10, target: 5, context: 'fixture' });
  const upd = (at, frames, position, error = 0.4) =>
    jumps.update({
      now: at,
      error,
      eligible: true,
      context: 'fixture',
      buffered: true,
      settled: true,
      frames,
      position,
      uncertaintyMs: 10,
      stabilityMs: 10,
    });
  assert.equal(upd(3100, 14, 20), false, 'blocks premature completion immediately after backward jump');
  assert.equal(upd(5000, 20, 7.05, 0.08), false, 'unlocks cleanly when frame callbacks resume');
  assert.equal(upd(12500, 22, 7.2, 0.35), false, '8s cooldown active until 13000');
  assert.equal(upd(13100, 24, 7.3, 0.35), false);
  assert.equal(upd(14100, 26, 7.4, 0.35), true, 'pending unlocked and fires new jump after cooldown');
  jumps.committed({ now: 14100, frames: 30, target: 5, context: 'fixture' });
  assert.equal(upd(17500, 35, 8.9), false, 'first failed seek enters 30s bounded retry backoff');
  assert.equal(upd(40000, 40, 12), false, '30s backoff blocks early retry');
  assert.equal(upd(47600, 45, 15), false);
  assert.equal(upd(48600, 48, 16), true, 'allows one bounded retry after 30s backoff');
  jumps.committed({ now: 48600, frames: 48, target: 5, context: 'fixture' });
  assert.equal(jumps.suspended(), false);
  assert.equal(upd(52000, 55, 19.4), false, 'second failed seek locks until explicit reset');
  assert.equal(jumps.suspended(), true, 'marks jump correction suspended after exhausting retry budget');
  assert.equal(upd(90000, 80, 30), false, 'remains locked after retry budget exhausted');
  ctx.sync.sharedSeek();
  assert.equal(jumps.suspended(), false, 'sharedSeek clears suspended jump state');
  assert.equal(upd(91000, 85, 5, 0.3), false);
  assert.equal(upd(92100, 88, 5, 0.3), true, 'sharedSeek clears exhausted pending lock');

  ctx.document.visibilityState = 'visible';
  ctx.syncCorrectionMode = 'jumps';
  jumps.committed({ now: 35500, frames: 10, target: 5, context: ':::fixture:' });
  jumps.update({
    now: 39000,
    error: 0.3,
    eligible: true,
    context: ':::fixture:',
    buffered: true,
    settled: true,
    frames: 15,
    position: 10,
    uncertaintyMs: 12,
    stabilityMs: 12,
  });
  jumps.committed({ now: 70000, frames: 20, target: 5, context: ':::fixture:' });
  jumps.update({
    now: 73500,
    error: 0.3,
    eligible: true,
    context: ':::fixture:',
    buffered: true,
    settled: true,
    frames: 25,
    position: 10,
    uncertaintyMs: 12,
    stabilityMs: 12,
  });
  assert.equal(jumps.suspended(), true);
  ctx.video.currentTime = 10;
  now = 74000;
  await ctx.synchronize();
  now = 74500;
  await ctx.synchronize();
  now = 75000;
  await ctx.synchronize();
  assert.equal(ctx.video.playbackRate, 1.04, 'suspended jump mode falls back to speed correction');
});
