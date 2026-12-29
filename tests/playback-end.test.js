'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PlaybackTracking } = require('../server/playback-tracking');
const { Accounts, credentialVault } = require('../server/accounts');
const { observePlaybackEnd, clearPlaybackEnd, continuePlaybackEnd } = require('../server/playback-end');
const { nativeEndPosition } = require('../web/playback-policy');

function fixture() {
  let now = 100000,
    sequence = 0;
  const registry = new Accounts(undefined, credentialVault()),
    tracking = new PlaybackTracking(registry, () => now);
  const room = {
    roomId: randomUUID(),
    epoch: randomUUID(),
    state: { paused: false },
    media: { id: 'episode', duration: 100 },
    mediaVersion: randomUUID(),
    viewers: new Map(),
    manualPaused: false,
    initialGate: false,
  };
  const viewer = {
    userId: 'viewer',
    mediaVersion: room.mediaVersion,
    streamVersion: randomUUID(),
    observationEpoch: randomUUID(),
    media: { kind: 'demo' },
  };
  room.viewers.set('tab', viewer);
  function send(position, state = 'playing', extra = {}, delay = 1000, atEnd = false) {
    now += delay;
    sequence++;
    const data = {
      epoch: room.epoch,
      observationEpoch: viewer.observationEpoch,
      streamVersion: viewer.streamVersion,
      mediaVersion: room.mediaVersion,
      sequence,
      sampleAt: now,
      observedAt: now,
      position,
      rate: 1,
      frames: sequence * 30,
      discontinuity: 0,
      state,
      ...extra,
    };
    const result = tracking.observe(room, viewer, 'tab', data);
    return observePlaybackEnd(room, viewer, data, result, now, atEnd);
  }
  const tail = () => {
    send(96);
    send(97);
    send(98);
    send(99);
  };
  return { tracking, registry, room, viewer, send, tail };
}

test('a continuous handoff rejects delayed old reports and still requires the same decoded timeline', () => {
  for (const discontinuity of [0, 1]) {
    const f = fixture();
    try {
      f.tail();
      const epoch = f.room.epoch;
      f.room.epoch = randomUUID();
      continuePlaybackEnd(f.room, epoch);
      assert.equal(f.send(100, 'ended', { epoch }, 10), false);
      assert.equal(f.send(100, 'ended', { discontinuity }), discontinuity === 0);
    } finally {
      f.registry.close();
    }
  }
});

test('natural ending requires recent sequential decoded playback; clamped room clock does not veto valid intent', () => {
  const f = fixture();
  try {
    f.tail();
    f.room.state.paused = true;
    assert.equal(f.send(100, 'ended'), true);
    assert.equal(f.send(100, 'ended'), false, 'the same ending cannot be consumed twice');
  } finally {
    f.registry.close();
  }
});

test('a fully buffered native tail can finish only after verified playback and a stationary sample at room EOF', () => {
  const tail = { bufferedToEnd: true, frames: 140 };
  for (const partial of [false, true]) {
    const f = fixture();
    try {
      f.tail();
      const seconds = partial ? 99.6 : 99.9;
      assert.equal(f.send(seconds, 'playing', tail, 1000, true), false);
      const before = f.viewer.tracking.record.watchedSeconds;
      assert.equal(f.send(seconds, 'playing', tail, 1000, true), true);
      assert.equal(f.viewer.tracking.record.watchedSeconds, before);
      assert.equal(f.send(seconds, 'playing', tail, 1000, true), false);
    } finally {
      f.registry.close();
    }
  }
  for (const [first, last, delay, atEnd] of [
    [{ frames: 140 }, tail, 1000, true],
    [tail, { frames: 140 }, 1000, true],
    [tail, tail, 1000, false],
    [tail, tail, 100, true],
    [tail, tail, 3000, true],
    [tail, { ...tail, discontinuity: 1 }, 1000, true],
    [tail, { ...tail, frames: 141 }, 1000, true],
  ]) {
    const f = fixture();
    try {
      f.tail();
      f.send(99.9, 'playing', first);
      assert.equal(f.send(99.9, 'playing', last, delay, atEnd), false);
    } finally {
      f.registry.close();
    }
  }
  const joined = fixture();
  try {
    joined.send(99.9, 'playing', tail);
    assert.equal(joined.send(99.9, 'playing', tail, 1000, true), false, 'a late join has no playback evidence');
  } finally {
    joined.registry.close();
  }
});

test('native EOF overshoot is corrected only with matching buffer evidence and still needs decoded progress', () => {
  const f = fixture();
  try {
    const end = nativeEndPosition(101.016, 101.016, 100, 100);
    assert.equal(end, 100);
    assert.equal(nativeEndPosition(81.029569, 81.029569, 80, 80.021769), 80.021769);
    assert.equal(nativeEndPosition(101, 101, 99, 100), 101, 'incomplete buffer');
    assert.equal(nativeEndPosition(101, 101, 101, 100), 101, 'genuinely longer stream');
    assert.equal(nativeEndPosition(101, 105, 100, 100), 101, 'position is not at the player endpoint');
    assert.equal(nativeEndPosition(105, 105, 100, 100), 105, 'unrelated duration mismatch');
    assert.equal(nativeEndPosition(99, 99, 100, 100), 99, 'no early completion');
    assert.throws(() => f.send(101.016, 'ended'), { rejection: 'invalid-position' });
    assert.equal(f.send(end, 'ended'), false, 'a corrected position alone cannot complete a video');
    f.tail();
    assert.equal(f.send(end, 'ended'), true);
  } finally {
    f.registry.close();
  }
});

test('the last playing sample and ended share the buffered endpoint across a Firefox handoff', () => {
  const f = fixture();
  try {
    f.tail();
    const epoch = f.room.epoch;
    f.room.epoch = randomUUID();
    continuePlaybackEnd(f.room, epoch);
    const last = nativeEndPosition(100.117, 100, 100, 100, false);
    assert.equal(last, 100);
    assert.equal(nativeEndPosition(100.117, 100, 99, 100, false), 100.117);
    assert.equal(nativeEndPosition(100.117, 110, 100, 100, false), 100.117);
    assert.equal(f.send(last), false);
    assert.equal(f.send(100, 'ended', { frames: 150 }, 310), true);
  } finally {
    f.registry.close();
  }
});

test('ending evidence is fenced by room epochs, stream leases, and invalidated by pauses, gaps, or premature seeks', () => {
  // 1. Premature or fraudulent completions
  const fraudCases = [
    f => {
      f.send(10);
      return f.send(100, 'ended');
    },
    f => {
      f.send(96);
      f.send(97);
      f.send(98);
      return f.send(98, 'ended');
    },
    f => {
      f.send(96);
      f.send(97);
      f.send(98, 'playing', { frames: 60 });
      f.send(99);
      return f.send(100, 'ended');
    },
    f => {
      f.tail();
      f.send(99.95, 'seeking', { discontinuity: 1 });
      return f.send(100, 'ended', { discontinuity: 1 });
    },
  ];
  for (const scenario of fraudCases) {
    const f = fixture();
    try {
      assert.equal(scenario(f), false);
    } finally {
      f.registry.close();
    }
  }

  // 2. Intervening pauses, buffer states, explicit resets, or timing gaps
  for (const state of ['paused', 'buffering', 'seeking', 'error']) {
    const f = fixture();
    try {
      f.tail();
      f.send(99, state);
      assert.equal(f.send(100, 'ended'), false, state);
    } finally {
      f.registry.close();
    }
  }
  for (const change of [
    f => {
      f.room.manualPaused = true;
    },
    f => {
      clearPlaybackEnd(f.room);
    },
    f => {
      f.room.viewers.clear();
    },
  ]) {
    const f = fixture();
    try {
      f.tail();
      change(f);
      assert.equal(f.send(100, 'ended'), false);
    } finally {
      f.registry.close();
    }
  }
  const gapFixture = fixture();
  try {
    gapFixture.tail();
    assert.equal(gapFixture.send(100, 'ended', {}, 3000), false, 'time gap discards ending evidence');
  } finally {
    gapFixture.registry.close();
  }

  // 3. Epoch, media, stream, and observation lease fences
  for (const change of [
    f => {
      f.room.epoch = randomUUID();
    },
    f => {
      f.room.mediaVersion = f.viewer.mediaVersion = randomUUID();
    },
    f => {
      f.viewer.streamVersion = randomUUID();
    },
    f => {
      f.viewer.observationEpoch = randomUUID();
    },
  ]) {
    const f = fixture();
    try {
      f.tail();
      change(f);
      assert.equal(f.send(100, 'ended'), false);
    } finally {
      f.registry.close();
    }
  }
});

test('a short near-end restart must earn its own decoded tail; accepted ending does not add watch credit', () => {
  const f = fixture();
  try {
    f.send(10);
    f.send(11);
    f.send(99);
    f.send(99.9, 'playing', {}, 900);
    assert.equal(f.send(100, 'ended', {}, 100), false);
    clearPlaybackEnd(f.room);
    f.send(96, 'seeking', { discontinuity: 1 });
    f.send(96, 'playing', { discontinuity: 1 });
    f.send(97, 'playing', { discontinuity: 1 });
    f.send(98, 'playing', { discontinuity: 1 });
    f.send(99, 'playing', { discontinuity: 1 });
    const before = f.viewer.tracking.record.watchedSeconds;
    assert.equal(f.send(100, 'ended', { discontinuity: 1 }), true);
    assert.equal(f.viewer.tracking.record.watchedSeconds, before);
  } finally {
    f.registry.close();
  }
});

test('ending evidence belongs to an individual viewer and short clips require actual decoded progress', () => {
  const a = fixture(),
    b = fixture();
  try {
    a.send(97);
    a.send(98);
    a.send(99);
    b.send(99);
    assert.equal(b.send(100, 'ended'), false, 'another viewer cannot lend its verified tail');
    assert.equal(a.send(100, 'ended'), true);
    b.room.media.duration = 2;
    b.send(0, 'seeking', { discontinuity: 1 });
    b.send(0, 'playing', { discontinuity: 1 });
    b.send(1, 'playing', { discontinuity: 1 });
    assert.equal(b.send(2, 'ended', { discontinuity: 1 }), true);
  } finally {
    a.registry.close();
    b.registry.close();
  }
});
