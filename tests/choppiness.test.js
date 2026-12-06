'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../web/playback-policy');

test('choppiness detector detects 10% dropped frames over 10 seconds of active playback with frame and ratio gates', () => {
  const detector = policy.choppinessDetector({ threshold: 0.1, windowMs: 10000, minFrames: 50 });
  const cond = { paused: false, seeking: false, waiting: false, visible: true, active: true };

  // At t=0: 0 frames, 0 dropped
  let res = detector.update(0, { totalVideoFrames: 0, droppedVideoFrames: 0 }, cond);
  assert.equal(res.choppy, false);
  assert.equal(res.warming, true);

  // Insufficient frames (<50) over 10s does not trigger false positive even at 50% dropped ratio
  const sparse = policy.choppinessDetector({ threshold: 0.1, windowMs: 10000, minFrames: 50 });
  sparse.update(0, { totalVideoFrames: 0, droppedVideoFrames: 0 }, cond);
  let sparseRes;
  for (let t = 500; t <= 10000; t += 500)
    sparseRes = sparse.update(
      t,
      { totalVideoFrames: Math.floor(t * 0.001), droppedVideoFrames: Math.floor(t * 0.0005) },
      cond,
    );
  assert.equal(sparseRes.choppy, false);
  assert.equal(sparseRes.minFramesRequired, 50);

  // Under threshold (3.3% dropped) stays quiet at t=10000
  const quiet = policy.choppinessDetector({ threshold: 0.1, windowMs: 10000, minFrames: 50 });
  quiet.update(0, { totalVideoFrames: 0, droppedVideoFrames: 0 }, cond);
  for (let t = 500; t < 10000; t += 500)
    quiet.update(t, { totalVideoFrames: t * 0.03, droppedVideoFrames: Math.floor(t * 0.001) }, cond);
  const quietRes = quiet.update(10000, { totalVideoFrames: 300, droppedVideoFrames: 10 }, cond);
  assert.equal(quietRes.choppy, false);
  assert.ok(quietRes.ratio < 0.1);

  // At t=5000: 150 frames, 15 dropped (10%), but only 5s elapsed
  for (let t = 500; t <= 5000; t += 500)
    res = detector.update(t, { totalVideoFrames: t * 0.03, droppedVideoFrames: Math.floor(t * 0.003) }, cond);
  assert.equal(res.choppy, false);
  assert.equal(res.warming, true);

  // At t=10000: 300 frames, 33 dropped (11%)
  for (let t = 5500; t <= 10000; t += 500)
    res = detector.update(
      t,
      { totalVideoFrames: t * 0.03, droppedVideoFrames: 15 + Math.floor((t - 5000) * 0.0036) },
      cond,
    );
  assert.equal(res.choppy, true);
  assert.equal(res.deltaTotal, 300);
  assert.equal(res.deltaDropped, 33);
  assert.ok(res.ratio >= 0.1);
  assert.equal(res.dropChoppy, true, 'the existing long-window path remains active');
});

test('pauses, seeking, and hidden visibility reset the 10-second window', () => {
  const detector = policy.choppinessDetector({ threshold: 0.1, windowMs: 10000, minFrames: 50 });
  const healthy = { paused: false, seeking: false, waiting: false, visible: true, active: true };

  detector.update(0, { totalVideoFrames: 0, droppedVideoFrames: 0 }, healthy);
  detector.update(8000, { totalVideoFrames: 240, droppedVideoFrames: 50 }, healthy);

  // Paused at t=9000
  let res = detector.update(9000, { totalVideoFrames: 270, droppedVideoFrames: 50 }, { ...healthy, paused: true });
  assert.equal(res.choppy, false);
  assert.equal(res.interrupted, true);

  // Resume playback at t=9500
  res = detector.update(9500, { totalVideoFrames: 270, droppedVideoFrames: 50 }, healthy);
  assert.equal(res.choppy, false);
  assert.equal(res.warming, true);

  // At t=12000 (only 2.5s since resume), even with high dropped frames, it does not falsely trigger
  res = detector.update(12000, { totalVideoFrames: 350, droppedVideoFrames: 90 }, healthy);
  assert.equal(res.choppy, false);
  assert.equal(res.warming, true);

  // Seeking interrupt
  detector.update(15000, { totalVideoFrames: 450, droppedVideoFrames: 100 }, healthy);
  res = detector.update(16000, { totalVideoFrames: 480, droppedVideoFrames: 100 }, { ...healthy, seeking: true });
  assert.equal(res.interrupted, true);

  // Waiting/buffering before 2.5s records stall without interrupt
  detector.update(17000, { totalVideoFrames: 500, droppedVideoFrames: 100 }, healthy);
  res = detector.update(18000, { totalVideoFrames: 500, droppedVideoFrames: 100 }, { ...healthy, waiting: true });
  assert.equal(res.isSettled, false);
  assert.equal(res.choppy, false);

  // Tab hidden interrupt
  detector.update(19000, { totalVideoFrames: 500, droppedVideoFrames: 100 }, healthy);
  res = detector.update(20000, { totalVideoFrames: 500, droppedVideoFrames: 100 }, { ...healthy, visible: false });
  assert.equal(res.interrupted, true);
});

test('cooldown suppresses detection for 10 seconds after quality change', () => {
  const detector = policy.choppinessDetector({ threshold: 0.1, windowMs: 10000, minFrames: 50 });
  const cond = { paused: false, seeking: false, waiting: false, visible: true, active: true };

  detector.triggerCooldown(10000, 1000);
  assert.equal(detector.inCooldown(5000), true);

  let res = detector.update(5000, { totalVideoFrames: 300, droppedVideoFrames: 100 }, cond);
  assert.equal(res.choppy, false);
  assert.equal(res.inCooldown, true);

  assert.equal(detector.inCooldown(11001), false);
  // Fresh window starts after cooldown
  res = detector.update(11001, { totalVideoFrames: 300, droppedVideoFrames: 100 }, cond);
  assert.equal(res.warming, true);
});

test('deliberate dismissal permanently suppresses detection until session reset', () => {
  const detector = policy.choppinessDetector({ threshold: 0.1, windowMs: 10000, minFrames: 50 });
  const cond = { paused: false, seeking: false, waiting: false, visible: true, active: true };

  detector.dismiss(true);
  assert.equal(detector.isDismissed, true);

  let res = detector.update(10000, { totalVideoFrames: 500, droppedVideoFrames: 200 }, cond);
  assert.equal(res.choppy, false);
  assert.equal(res.dismissed, true);

  detector.reset();
  assert.equal(detector.isDismissed, false);
  res = detector.update(0, { totalVideoFrames: 0, droppedVideoFrames: 0 }, cond);
  assert.equal(res.warming, true);
});

test('mid-stream buffering stalls trigger choppiness while initial/seek/sub-2.5s settle buffers do not reset playingStartedAt', () => {
  const detector = policy.choppinessDetector({
    threshold: 0.1,
    windowMs: 10000,
    minFrames: 50,
    maxStallMs: 1500,
    maxStallCount: 2,
    minMultiStallMs: 1000,
    settleMs: 2500,
  });
  const cond = { paused: false, seeking: false, waiting: false, visible: true, active: true };

  // 1. Initial load buffering (4 seconds of waiting before playback starts)
  for (let t = 0; t <= 4000; t += 1000) {
    const res = detector.update(t, { totalVideoFrames: 0, droppedVideoFrames: 0 }, { ...cond, waiting: true });
    assert.equal(res.choppy, false);
    assert.equal(res.isSettled, false);
  }

  // 2. Playback starts and warms up for 3 seconds (settles at 2.5s)
  detector.update(5000, { totalVideoFrames: 0, droppedVideoFrames: 0 }, cond);
  detector.update(6000, { totalVideoFrames: 30, droppedVideoFrames: 0 }, cond);
  detector.update(7000, { totalVideoFrames: 60, droppedVideoFrames: 0 }, cond);
  let res = detector.update(8000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, cond);
  assert.equal(res.isSettled, true);
  assert.equal(res.choppy, false);

  // 3. Mid-stream stall: buffer runs empty at t=9000
  detector.update(9000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, { ...cond, waiting: true });
  // At t=10000: 1000ms of stall (<1500ms), not yet choppy
  res = detector.update(10000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, { ...cond, waiting: true });
  assert.equal(res.choppy, false);
  assert.equal(res.totalStallMs, 1000);

  // At t=11000: 2000ms of stall (>=1500ms maxStallMs) -> triggers choppiness!
  res = detector.update(11000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, { ...cond, waiting: true });
  assert.equal(res.choppy, true);
  assert.equal(res.stallChoppy, true);
  assert.equal(res.totalStallMs, 2000);

  // 4. User seeks to new position at t=12000: seek buffer resets detector and is not choppy
  res = detector.update(12000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, { ...cond, seeking: true });
  assert.equal(res.choppy, false);
  assert.equal(res.interrupted, true);

  // Seek load buffering for 2 seconds
  detector.update(13000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, { ...cond, waiting: true });
  res = detector.update(14000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, { ...cond, waiting: true });
  assert.equal(res.choppy, false);

  // Resumes playing and settles
  detector.update(15000, { totalVideoFrames: 90, droppedVideoFrames: 0 }, cond);
  detector.update(18000, { totalVideoFrames: 180, droppedVideoFrames: 0 }, cond); // settled

  // 5. Two distinct shorter stalls (700ms each = 1400ms >= minMultiStallMs 1000ms and count >= 2)
  detector.update(19000, { totalVideoFrames: 180, droppedVideoFrames: 0 }, { ...cond, waiting: true });
  detector.update(19700, { totalVideoFrames: 180, droppedVideoFrames: 0 }, cond); // stall 1 ends (700ms)

  detector.update(21000, { totalVideoFrames: 220, droppedVideoFrames: 0 }, { ...cond, waiting: true });
  res = detector.update(21700, { totalVideoFrames: 220, droppedVideoFrames: 0 }, { ...cond, waiting: true }); // stall 2 in progress (700ms)
  assert.equal(res.stallCount, 2);
  assert.equal(res.choppy, true);
  assert.equal(res.stallChoppy, true);
});

function frameDriver(options) {
  const detector = policy.choppinessDetector(options),
    warnings = [];
  let now = 0,
    total = 0,
    dropped = 0,
    result;
  detector.update(now, { totalVideoFrames: total, droppedVideoFrames: dropped });
  function step(drop = 6, conditions = {}, gap = 500) {
    now += gap;
    total += 12;
    dropped += drop;
    result = detector.update(now, { totalVideoFrames: total, droppedVideoFrames: dropped }, conditions);
    if (result.warning) warnings.push(now);
    return result;
  }
  return {
    detector,
    warnings,
    step,
    until(time, drop = 6) {
      while (now < time) step(drop);
      return result;
    },
    resetCounters() {
      total = 0;
      dropped = 0;
      return step(0);
    },
    get now() {
      return now;
    },
  };
}

test('two complete severe windows warn before the long detector, once per episode, and healthy playback rearms', () => {
  const f = frameDriver();
  f.until(6000);
  assert.deepEqual(f.warnings, []);
  const severe = f.step();
  assert.equal(severe.severeDropChoppy, true);
  assert.equal(severe.dropChoppy, false);
  assert.deepEqual(f.warnings, [6500]);
  f.until(30000);
  assert.deepEqual(f.warnings, [6500], 'continuous degradation never repeats');
  f.until(40000, 0);
  assert.equal(f.warnings.length, 1, 'recovery itself never warns');
  const recovered = f.until(42000, 0);
  assert.equal(recovered.episodeActive, false);
  f.until(48000);
  assert.equal(f.warnings.length, 2, 'a new degraded episode can warn');

  // One severe window and insufficient frame counts cannot establish sustained severe degradation
  const single = frameDriver();
  single.until(2500, 0);
  single.until(4500, 6);
  assert.equal(single.until(6500, 0).severeDropChoppy, false);
  assert.deepEqual(single.warnings, []);
  const sparse = policy.choppinessDetector();
  let result;
  for (let t = 0; t <= 15000; t += 500)
    result = sparse.update(t, { totalVideoFrames: Math.floor(t / 1000), droppedVideoFrames: Math.floor(t / 2000) });
  assert.equal(result.choppy, false);
  assert.equal(result.warning, false);
});

test('interruptions, waiting, missing/reset counters and delayed samples invalidate short-window evidence and prevent rearm', () => {
  for (const interrupt of [
    f => f.step(0, { paused: true }),
    f => f.step(0, { seeking: true }),
    f => f.step(0, { visible: false }),
    f => f.step(0, { active: false }),
    f => f.step(0, { waiting: true }),
    f => f.detector.buffering(),
    f => f.detector.interrupt(),
    f => f.resetCounters(),
    f => f.step(6, {}, 3000),
    f => f.detector.update(f.now + 100, undefined),
  ]) {
    const f = frameDriver();
    f.until(4500);
    assert.equal(f.warnings.length, 0);
    interrupt(f);
    for (let i = 0; i < 4; i++)
      assert.equal(f.step().warning, false, 'old problematic window cannot combine with new samples');
    assert.deepEqual(f.warnings, []);
  }
  const stalled = frameDriver();
  stalled.until(3000, 0);
  stalled.step(0, { waiting: true });
  assert.equal(stalled.step(0, { waiting: true }, 5000).choppy, false, 'unobserved time is not a measured stall');

  const f = frameDriver();
  f.until(7000);
  assert.equal(f.warnings.length, 1);
  for (let i = 0; i < 24; i++) f.step(0, { paused: true });
  f.until(f.now + 7000);
  assert.equal(f.warnings.length, 1);
  f.detector.interrupt();
  f.until(f.now + 5000, 0);
  f.step(0, { waiting: true });
  f.until(f.now + 6000, 0);
  f.until(f.now + 4000);
  assert.equal(f.warnings.length, 1, 'interrupted healthy periods cannot be combined');
  const healthy = frameDriver();
  healthy.until(6500);
  assert.equal(healthy.until(16000, 0).episodeActive, true, 'less than ten healthy seconds cannot rearm');
  assert.equal(healthy.step(0).rearmed, true, 'five complete healthy windows rearm at ten seconds');
});

test('capability probes fail safely and do not guess metadata', async () => {
  const config = {
    type: 'media-source',
    video: {
      contentType: 'video/mp4; codecs="avc1.640033"',
      width: 3840,
      height: 2160,
      bitrate: 40000000,
      framerate: 24,
    },
  };
  assert.equal((await policy.decodingCapability(config, undefined)).capabilityStatus, 'unavailable');
  let calls = 0;
  const api = {
    decodingInfo: async () => {
      calls++;
      return { supported: true, smooth: false, powerEfficient: false };
    },
  };
  assert.equal((await policy.decodingCapability({ type: 'file' }, api)).capabilityStatus, 'incomplete');
  assert.equal(calls, 0);
  assert.equal(
    (
      await policy.decodingCapability(config, {
        decodingInfo: async () => {
          throw new Error('Private URL');
        },
      })
    ).capabilityStatus,
    'error',
  );
  assert.equal(
    (await policy.decodingCapability(config, { decodingInfo: () => new Promise(() => {}) }, 5)).capabilityStatus,
    'error',
  );
});
