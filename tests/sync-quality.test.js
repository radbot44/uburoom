'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const quality = require('../shared/sync/quality.mjs');

const clean = {
  measuredSeconds: 60,
  outOfSync250Seconds: 0,
  outOfSync500Seconds: 0,
  automaticCorrectionCount: 0,
  automaticCorrectionMagnitudeMs: 0,
  rateAdjustedSeconds: 0,
  rateAdjustmentSeconds: 0,
  bufferingSeconds: 0,
};
function ready(tracker, from = 0, to = 12000, context = 'room:viewer:media:stream') {
  for (let at = from; at <= to; at += 1000)
    tracker.sample({ at, errorMs: 20, playbackRate: 1, eligible: true, context, clockRevision: 1 });
  return context;
}
function refresh(tracker, at, overrides = {}) {
  return tracker.refresh({
    at,
    rttSampleCount: 10,
    clockValid: true,
    clockAgeMs: 0,
    clockUncertaintyMs: 20,
    playbackStatus: 'playing',
    ...overrides,
  });
}

test('scoring rewards clean playback and penalizes drift, seeks, and speed correction while ignoring jitter', () => {
  assert.equal(quality.calculate(clean), 1);
  assert.equal(
    quality.calculate({ ...clean, networkRttMs: 1000, networkJitterMs: 900 }),
    1,
    'mobile network latency/range is diagnostic only',
  );
  const tracker = quality.create();
  ready(tracker);
  const first = refresh(tracker, 12000);
  for (let at = 13000; at <= 17000; at += 1000)
    tracker.sample({
      at,
      errorMs: 20,
      playbackRate: 1,
      eligible: true,
      context: 'room:viewer:media:stream',
      clockRevision: 1,
    });
  const jitterSpike = refresh(tracker, 17000, { rttSampleCount: 16 });
  assert.equal(first.status, 'playing');
  assert.equal(first.score, 1);
  assert.equal(jitterSpike.score, first.score, 'network timing variation is not a direct score input');
  assert.equal(
    quality.calculate({ ...clean, bufferingSeconds: undefined }),
    undefined,
    'missing measurements remain unavailable',
  );
  assert.equal(quality.calculate({ ...clean, bufferingSeconds: -1 }), undefined);
  const drifting = { ...clean, measuredSeconds: 60, outOfSync250Seconds: 60, outOfSync500Seconds: 60 };
  const score = quality.calculate(drifting);
  assert.ok(score < 0.1, 'continuous drift beyond 500 ms scores poorly without correction events');
  assert.ok(quality.calculate({ ...clean, outOfSync250Seconds: 30 }) < 1, 'time beyond 250 ms is represented');
  const corrected = quality.calculate({
    ...clean,
    automaticCorrectionCount: 8,
    automaticCorrectionMagnitudeMs: 12000,
    rateAdjustedSeconds: 20,
    rateAdjustmentSeconds: 0.8,
  });
  assert.ok(corrected < 0.5, 'frequent large seeks and sustained playback-rate correction affect quality');
  assert.ok(corrected > 0);
});

test('a buffer holding everything that has arrived of a video is not low', () => {
  const health = { bufferAhead: 1.5, stalls: 0, stalledSeconds: 0, droppedPercent: 0 };
  assert.equal(quality.healthIssue(health, { status: 'playing' }), 'low-buffer');
  assert.equal(quality.healthIssue(health, { status: 'playing', availableAhead: 2 }), undefined);
  assert.equal(
    quality.healthIssue({ ...health, bufferAhead: 0.5 }, { status: 'playing', availableAhead: 4 }),
    'low-buffer',
  );
});

test('actual rebuffering lowers the score while healthy prebuffered playback does not', () => {
  assert.equal(quality.calculate(clean), 1);
  const stalled = quality.calculate({ ...clean, bufferingSeconds: 15 });
  assert.ok(stalled < 0.6 && stalled > 0.4, 'a genuine 15-second stall causes a prompt rating drop');
  const decide = quality.fallbackDecision;
  assert.equal(decide({ bufferAhead: 12 }), 'idle');
  assert.equal(decide({ bufferAhead: 6 }), 'prefetch');
  assert.equal(decide({ bufferAhead: 1 }), 'switch');
  assert.equal(decide({ bufferAhead: 12, stallSeconds: 1.5 }), 'switch');
  assert.equal(
    decide({ bufferAhead: 0, stallSeconds: 10, interrupted: true }),
    'idle',
    'seeks and pauses cannot switch',
  );
  assert.equal(decide({ onFallback: true, readyAhead: 19 }), 'probe');
  assert.equal(decide({ onFallback: true, readyAhead: 20 }), 'return');
  assert.equal(decide({ onFallback: true, readyAhead: 20, lastReturn: 0, now: 59999 }), 'probe');
  assert.equal(decide({ onFallback: true, readyAhead: 20, lastReturn: 0, now: 60000 }), 'return');
  assert.notEqual(decide({ onFallback: true, readyAhead: 20, failedReturns: 2 }), 'return');
  const { create: createFallback } = require('../web/watch-fallback.js');
  let at = 0,
    prepares = 0,
    ready = 0,
    swaps = 0,
    closed = 0;
  const controller = createFallback({
    now: () => at,
    supported: () => true,
    notify() {},
    record() {},
    swap() {
      swaps++;
    },
    prepare() {
      prepares++;
      return {
        cache: {},
        ahead: () => ready,
        close() {
          closed++;
        },
      };
    },
  });
  const source = {
    id: 'room',
    mediaVersion: 'video',
    streamVersion: 'stream',
    mediaUrl: '/chosen/start',
    state: { duration: 300 },
  };
  controller.receive(source);
  controller.tick({ bufferAhead: 12, target: 10 });
  assert.equal(prepares, 0, 'healthy playback never fetches fallback');
  const fallback = { ...source, fallbackStream: { mediaUrl: '/fallback/start', format: 'av1', quality: '720p2' } };
  controller.receive(fallback);
  assert.equal(controller.active, false, 'a newly advertised fallback does not interrupt healthy playback');
  controller.receive(fallback, true);
  assert.equal(controller.active, true, 'reconnects adopt fallback');
  controller.tick({ bufferAhead: 12, target: 10 });
  assert.equal(prepares, 1);
  ready = 20;
  controller.tick({ bufferAhead: 12, target: 10 });
  assert.equal(controller.active, false);
  assert.equal(swaps, 1);
  ready = 2;
  controller.tick({ bufferAhead: 1, target: 10 });
  assert.equal(controller.active, true);
  at = 60000;
  ready = 20;
  controller.tick({ bufferAhead: 12, target: 10 });
  assert.equal(controller.active, false);
  ready = 2;
  controller.tick({ bufferAhead: 1, target: 10 });
  assert.equal(controller.active, true);
  const before = prepares;
  at = 120000;
  ready = 30;
  controller.tick({ bufferAhead: 12, target: 10 });
  assert.equal(controller.active, true);
  assert.equal(prepares, before, 'two failed returns pin fallback and stop probes');
  controller.reset();
  assert.ok(closed >= 3, 'all preparation is released');
});

test('viewers start at provisional 100% and the first valid interval begins refining the score', () => {
  let at = 0;
  const tracker = quality.create({ now: () => at }),
    context = 'room:viewer:media:stream';
  const initial = refresh(tracker, 0, { clockValid: false });
  assert.equal(initial.score, 1);
  assert.equal(initial.level, 'excellent');
  assert.equal(initial.confidence, 'provisional');
  at = 0;
  tracker.sample({ at, errorMs: 800, eligible: true, context, clockRevision: 1 });
  at = 1000;
  tracker.sample({ at, errorMs: 800, eligible: true, context, clockRevision: 1 });
  const first = refresh(tracker, 1000, { rttSampleCount: 1 });
  assert.equal(first.status, 'playing');
  assert.equal(first.updated, true);
  assert.ok(first.score < 0.5, 'first valid interval can lower the provisional estimate');
  assert.equal(
    first.confidence,
    'confident',
    'the first usable interval qualifies playback without five RTT exchanges',
  );
  assert.equal(
    refresh(tracker, 2000, { clockValid: false }).score,
    first.score,
    'clock interruptions retain the estimate',
  );
  assert.equal(
    refresh(tracker, 2000, { clockValid: false }).confidence,
    'reduced',
    'clock loss lowers retained confidence while preserving score',
  );
  assert.equal(
    refresh(tracker, 2000, { clockUncertaintyMs: 900 }).score,
    first.score,
    'uncertain clocks do not erase the score',
  );
});

test('settling a small start offset with speed correction does not flag an in-sync viewer', () => {
  const tracker = quality.create(),
    context = 'room:viewer:media:stream';
  // Browsers close a 30-90 ms start offset at 1.01x for several seconds; the first score lands one second in.
  for (let at = 0; at <= 1000; at += 1000)
    tracker.sample({ at, errorMs: 60, playbackRate: 1.01, eligible: true, context, clockRevision: 1 });
  const first = refresh(tracker, 1000);
  assert.equal(first.confidence, 'confident');
  assert.ok(first.score >= 0.9, 'one second of a gentle nudge is not out of sync: ' + first.score);
  assert.equal(quality.healthIssue({ offsetMs: -60 }, { status: 'playing', ...first }), undefined);
  for (let at = 2000; at <= 8000; at += 1000)
    tracker.sample({ at, errorMs: 30, playbackRate: 1.01, eligible: true, context, clockRevision: 1 });
  assert.notEqual(quality.level(refresh(tracker, 8000).score), 'poor', 'eight settling seconds stay out of "poor"');
  assert.ok(
    quality.calculate({ ...clean, rateAdjustedSeconds: 60, rateAdjustmentSeconds: 0.6 }) < 0.5,
    'correcting speed for the whole minute is still poor',
  );
});

test('sampling is capped near one observation per second and scores refresh every five seconds', () => {
  const tracker = quality.create(),
    context = 'room:viewer:media:stream';
  for (let at = 0; at <= 10000; at += 1000)
    tracker.sample({ at, errorMs: 10, eligible: true, context, clockRevision: 1 });
  assert.equal(tracker.sample({ at: 10010, errorMs: 5000, eligible: true, context, clockRevision: 1 }), false);
  const first = refresh(tracker, 10000);
  assert.equal(first.updated, true);
  const held = refresh(tracker, 12000);
  assert.equal(held.updated, false);
  assert.equal(held.score, first.score);
  for (let at = 11000; at <= 15000; at += 1000)
    tracker.sample({ at, errorMs: 900, eligible: true, context, clockRevision: 1 });
  const due = refresh(tracker, 15000);
  assert.equal(due.updated, true);
  assert.ok(due.rawScore < first.rawScore);
});

test('pause, seek, temporary clock loss and clock revision preserve the latest score and reduce confidence', () => {
  const tracker = quality.create(),
    context = 'room:viewer:media:stream';
  ready(tracker, 0, 12000, context);
  const first = refresh(tracker, 12000),
    level = first.lastLevel;
  const paused = refresh(tracker, 13000, { playbackStatus: 'paused' });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.score, first.score);
  assert.equal(paused.lastLevel, level);
  assert.equal(paused.confidence, 'reduced');
  const seeking = refresh(tracker, 13500, { playbackStatus: 'seeking' });
  assert.equal(seeking.status, 'seeking');
  assert.equal(seeking.score, first.score);
  assert.equal(seeking.confidence, 'reduced');
  tracker.breakSample(14000);
  const stale = refresh(tracker, 14000, { clockValid: false });
  assert.equal(stale.status, 'playing');
  assert.equal(stale.score, first.score);
  assert.equal(stale.confidence, 'reduced');
  tracker.sample({ at: 15000, errorMs: 1, eligible: true, context, clockRevision: 2 });
  const resumed = refresh(tracker, 15000);
  assert.equal(resumed.status, 'playing');
  assert.equal(resumed.lastLevel, level);
  assert.equal(resumed.score, first.score);
  assert.equal(resumed.confidence, 'reduced');
  assert.equal(resumed.metrics.measuredSeconds, 0, 'clock resets invalidate the old evidence window');
});

test('position fallback is usable measured evidence while diagnostics keep its precision distinction', () => {
  const tracker = quality.create(),
    context = 'room:viewer:media:stream';
  tracker.sample({ at: 1250, errorMs: 20, eligible: true, source: 'position', context, clockRevision: 1 });
  tracker.sample({ at: 2250, errorMs: 20, eligible: true, source: 'position', context, clockRevision: 1 });
  const result = refresh(tracker, 2250, { rttSampleCount: 10 });
  assert.equal(result.updated, true);
  assert.equal(result.score, 1);
  assert.equal(result.confidence, 'confident');
  assert.equal(result.reason, 'position-timing-estimate');
  assert.equal(result.metrics.positionMeasuredSeconds, 1);
  assert.equal(result.metrics.presentationMeasuredSeconds, 0);
});

test('recovery is gradual after a real playback problem while routine pauses do not degrade the estimate', () => {
  const tracker = quality.create(),
    context = 'room:viewer:media:stream';
  for (let at = 0; at <= 10000; at += 1000)
    tracker.sample({ at, errorMs: 20, eligible: true, context, clockRevision: 1 });
  const clean = refresh(tracker, 10000);
  assert.equal(clean.score, 1);
  const paused = refresh(tracker, 11000, { playbackStatus: 'paused' });
  assert.equal(paused.score, 1);
  for (let at = 11000; at <= 15000; at += 1000)
    tracker.sample({ at, errorMs: 900, eligible: true, context, clockRevision: 1 });
  const degraded = refresh(tracker, 15000);
  assert.ok(degraded.score < clean.score);
  for (let at = 16000; at <= 20000; at += 1000)
    tracker.sample({ at, errorMs: 20, eligible: true, context, clockRevision: 1 });
  const recovering = refresh(tracker, 20000);
  assert.ok(recovering.score > degraded.score && recovering.score < 1);
});

test('the 60-second metric window expires and active buffering records exact duration', () => {
  const tracker = quality.create(),
    context = 'room:viewer:media:stream';
  ready(tracker, 0, 19000, context);
  assert.equal(tracker.startBuffer({ at: 19500, eligible: true }), true);
  assert.equal(tracker.endBuffer({ at: 29500 }), true);
  tracker.sample({ at: 30000, errorMs: 20, eligible: true, context, clockRevision: 1 });
  const afterBuffer = refresh(tracker, 30000);
  assert.equal(afterBuffer.metrics.bufferingSeconds, 10);
  assert.ok(afterBuffer.score < 1);
  const old = tracker.metricsAt(95000);
  assert.equal(old.measuredSeconds, 0);
  assert.equal(old.bufferingSeconds, 0);
  assert.equal(old.sampleCount, 0);
});

test('five-minute-old paused measurements are omitted from reports without waiting', () => {
  const tracker = quality.create(),
    context = 'paused-age';
  tracker.sample({ at: 0, errorMs: 20, eligible: true, context, clockRevision: 1 });
  tracker.sample({ at: 1000, errorMs: 20, eligible: true, context, clockRevision: 1 });
  refresh(tracker, 1000);
  const paused = refresh(tracker, 301201, { playbackStatus: 'paused' });
  assert.equal(paused.metrics.measurementFreshnessMs, 300201);
  assert.equal(quality.reportableMeasurementFreshnessMs(paused.metrics.measurementFreshnessMs), undefined);
  assert.equal(quality.reportableMeasurementFreshnessMs(300000), 300000);
  assert.equal(quality.reportableMeasurementFreshnessMs(299999), 299999);
  assert.equal(quality.reportableMeasurementFreshnessMs(-1), undefined);
  assert.equal(quality.reportableMeasurementFreshnessMs(NaN), undefined);
});

test('viewer spread compares confident players of the current video and starts again with the next one', () => {
  const report = (offsetMs, updatedAt, extra = {}) => ({
    streamVersion: 's1',
    syncQuality: {
      status: 'playing',
      confidence: 'confident',
      mediaVersion: 'm1',
      streamVersion: 's1',
      updatedAt,
      health: { offsetMs },
      ...extra,
    },
  });
  const room = { mediaVersion: 'm1', viewers: new Map() };
  let tracker;
  for (let i = 0; i < 20; i++) {
    const now = i * 5000;
    room.viewers.set('a', report(10, now));
    room.viewers.set('b', report(i < 19 ? -20 + i : 80, now));
    // Not counted: reduced confidence, non-measurement reasons, a stale report, an old stream.
    room.viewers.set('c', report(900, now, { confidence: 'reduced' }));
    room.viewers.set('d', report(900, now - 9000));
    room.viewers.set('e', { ...report(900, now), streamVersion: 's2' });
    room.viewers.set('f', report(900, now, { reason: 'clock-unavailable' }));
    const result = quality.sampleSyncSpread(tracker, room, now);
    tracker = result.tracker;
    assert.equal(result.sampled, true);
    assert.equal(quality.sampleSyncSpread(tracker, room, now + 1000).sampled, false, 'one sample per interval');
    assert.equal(tracker.summary === undefined, i < quality.SPREAD_MIN_SAMPLES - 1);
  }
  // Spreads 30, 29 … 12 and one of 70.
  assert.deepEqual(tracker.summary, {
    p50Ms: 22,
    p95Ms: 32,
    within50Percent: 95,
    within100Percent: 100,
    samples: 20,
    sampleIntervalMs: 5000,
    players: 2,
  });
  room.viewers.delete('b');
  assert.equal(quality.sampleSyncSpread(tracker, room, 200000).sampled, false, 'one player has no spread');
  room.mediaVersion = 'm2';
  const next = quality.sampleSyncSpread(tracker, room, 205000);
  assert.equal(next.finished.p95Ms, 32, 'the finished video keeps its figure');
  assert.equal(next.tracker.summary, undefined);
});

test('participant sync quality selects worst active device, prefers measured/connected sessions, and reduces stale confidence', () => {
  const { syncQualityParticipants } = require('../server/watch');
  const now = 100000;
  const m = ({
    status = 'playing',
    score,
    lastKnownScore = score,
    confidence = status === 'playing' ? 'confident' : 'reduced',
    measurementFreshnessMs = 0,
    updatedAt = now,
    lastKnownAt = updatedAt,
    mediaVersion = 'media-current',
  } = {}) => ({
    status,
    score,
    lastKnownScore,
    lastKnownLevel: Number.isFinite(lastKnownScore) ? quality.level(lastKnownScore) : undefined,
    confidence,
    measurementFreshnessMs,
    updatedAt,
    lastKnownAt,
    mediaVersion,
    streamVersion: 'stream-current',
  });
  const v = (userId, syncQuality, joinedAt = 0, connected = true) => ({
    userId,
    streamVersion: 'stream-current',
    joinedAt,
    connected,
    syncQuality,
  });

  const room = {
    mediaVersion: 'media-current',
    viewers: new Map([
      ['chrome', v('account', m({ score: 0.96 }), 1)],
      ['android', v('account', m({ score: 0.72 }), 2)],
      ['stale', v('account', m({ score: 0.2, lastKnownScore: 0.2, updatedAt: now - 16000 }), 3)],
      ['fresh-socket', v('stale-dev', m({ score: 0.98, measurementFreshnessMs: 30000, lastKnownAt: now - 30000 }), 4)],
      ['provisional', v('account', m({ score: 0.1, confidence: 'provisional' }), 5)],
    ]),
    disconnectedViewers: new Map([
      [
        'lost-tab',
        {
          userId: 'disc-only',
          mediaVersion: 'media-current',
          streamVersion: 'stream-current',
          expires: now + 30000,
          joinedAt: 6,
          syncQuality: m({ status: 'disconnected', score: undefined, lastKnownScore: 0.8 }),
        },
      ],
    ]),
  };
  const people = [{ id: 'account' }, { id: 'stale-dev' }, { id: 'disc-only' }, { id: 'empty' }];
  syncQualityParticipants(room, people, now);
  assert.equal(people[0].syncQuality.score, 0.72);
  assert.equal(people[0].syncQuality.confidence, 'confident');
  assert.equal(people[1].syncQuality.confidence, 'reduced');
  assert.equal(people[2].syncQuality.status, 'unknown');
  assert.equal(people[2].syncQuality.score, 0.8);
  assert.equal(people[3].syncQuality.reason, 'no-sessions');

  // A silent tab keeps its place, but a previous high score cannot speak for it.
  const device = room.viewers.get('chrome');
  device.contactStale = true;
  syncQualityParticipants(room, people, now);
  assert.equal(people[0].syncQuality.sessions[0].status, 'stale');
  assert.equal(people[0].syncQuality.sessions[0].current, false);
  assert.equal(people[0].syncQuality.score, 0.72, 'another device can still report');
  room.viewers.get('android').contactStale = true;
  room.viewers.get('provisional').contactStale = true;
  syncQualityParticipants(room, people, now);
  assert.equal(people[0].syncQuality.reason, 'measurement-expired');
  assert.equal(people[0].syncQuality.confidence, 'reduced');
  device.contactStale = false;
  syncQualityParticipants(room, people, now);
  assert.equal(people[0].syncQuality.score, 0.96);
});

test('a clean reading retains a dated warning only until the hold expires, behind live issues', () => {
  const ctx = { mediaVersion: 'm', streamVersion: 's' };
  const report = (health, now, previous) =>
    quality.reduceViewerSyncQuality(
      previous,
      { status: 'playing', confidence: 'confident', score: 0.96, health },
      { ...ctx, now },
    );
  const first = report({ stalls: 2 }, 1000);
  const cleared = report({ stalls: 0 }, 6000, first.next);
  assert.equal(cleared.displayChanged, true);
  const viewer = syncQuality => ({ userId: 'one', streamVersion: 's', syncQuality });
  const room = { mediaVersion: 'm', viewers: new Map([['a', viewer(cleared.next)]]) };
  const read = now => quality.aggregateParticipantSyncQuality(room, [{ id: 'one' }], now)[0].syncQuality;
  assert.equal(read(7000).issue, 'stalling');
  assert.equal(read(7000).sessions[0].heldIssueAgeMs, 6000);
  assert.equal(read(7000).sessions[0].health.stalls, 0);
  assert.equal(read(16000).issue, undefined);
  room.viewers.set('b', viewer(report({ droppedPercent: 12 }, 6500).next));
  assert.equal(read(7000).issue, 'dropping-frames');
  room.viewers.get('b').connected = false;
  assert.equal(read(7000).issue, 'stalling');
  room.mediaVersion = 'other';
  assert.equal(read(7000).issue, undefined);
});

test('room sync history separates viewer tabs, preserves gaps and expires with the current video', () => {
  const { createJournal } = require('../shared/sync/journal.mjs');
  const { recordRoomSyncTimeline, sampleRoomSync, roomSyncHistory } = require('../server/room/sync-history');
  const tab = (name, offset) => ({
    name,
    userId: 'account',
    streamVersion: 'stream',
    connected: true,
    watchSocket: { readyState: 1 },
    syncQuality: {
      mediaVersion: 'one',
      streamVersion: 'stream',
      updatedAt: 1000,
      measuredAt: 1000,
      status: 'playing',
      confidence: 'confident',
      health: { offsetMs: offset },
    },
  });
  const first = tab('Alex', -35),
    second = tab('Alex', 45);
  const room = {
    media: { title: 'Fixture' },
    mediaVersion: 'one',
    state: { paused: false },
    viewers: new Map([
      ['first', first],
      ['second', second],
    ]),
  };
  sampleRoomSync(room, 1000);
  sampleRoomSync(room, 2000);
  second.connected = false;
  second.watchSocket.readyState = 3;
  sampleRoomSync(room, 6000);
  second.connected = true;
  second.watchSocket = { readyState: 1 };
  first.syncQuality.updatedAt = 11000;
  second.syncQuality.updatedAt = 11000;
  second.syncQuality.measuredAt = 11000;
  sampleRoomSync(room, 11000);
  room.state.paused = true;
  recordRoomSyncTimeline(room, 12000);
  const journal = createJournal();
  journal.append({ at: 1000, kind: 'media.start', mediaVersion: 'one', data: { media: { title: 'Fixture' } } });
  journal.append({ at: 12000, kind: 'playback.pause', mediaVersion: 'one', data: { position: 10, reason: 'manual' } });
  journal.append({ at: 13000, kind: 'playback.seek', mediaVersion: 'one', data: { from: 10, to: 50 } });

  const snapshot = roomSyncHistory(room, 13000, 5, journal);
  assert.deepEqual(snapshot.samples, [
    [1000, 80, 2, 2],
    [6000, null, 1, 2],
    [11000, null, 1, 2],
  ]);
  assert.deepEqual(
    snapshot.viewers.map(viewer => viewer.id),
    ['first', 'second'],
  );
  assert.deepEqual(snapshot.events, [
    [1000, 'video'],
    [12000, 'pause'],
    [13000, 'seek'],
  ]);
  assert.deepEqual(roomSyncHistory(room, 72000, 1).samples, []);
  room.mediaVersion = 'two';
  assert.deepEqual(roomSyncHistory(room, 14000, 15).viewers, []);
});
