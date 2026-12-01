'use strict';
const { install } = require('./helpers/watch-sync');
const test = require('node:test');
const assert = require('node:assert/strict');
const playback = require('../web/playback-policy');
const { create: diagnosticLog } = require('../web/playback-diagnostics');
const recovery = require('../web/watch/recovery.js');
const { mountModule, AREA } = require('./helpers/watch-module');

// Mounts web/watch/recovery.js against a test context. The context keeps its shape: its store fields read and
// write the module's store, its functions and values are the module's dependencies (read when used), its
// setTimeout/clearTimeout/performance are the module's time, and the module's functions are added to it.
async function load(context) {
  if (!context.sync) {
    const notify = context.synchronize;
    await install(context);
    if (notify) context.sync.synchronize = notify;
  }
  context.qualityPending ??= false;
  context.diagnostics ??= diagnosticLog();
  context.diagnosticSample ??= (event, fields) => context.diagnostics.record(event, fields);
  if (context.Hls) context.Hls.ErrorDetails ??= {};
  const values = { ...context, sync: context.sync };
  delete values.hlsTimelinePending;
  delete values.hlsPreparationUntil;
  delete values.syncSeekPending;
  values.time = {
    mono: () => context.performance?.now() ?? 0,
    wall: () => Date.now(),
    setTimeout: (run, ms) => (context.setTimeout || setTimeout)(run, ms),
    clearTimeout: id => (context.clearTimeout || clearTimeout)(id),
    get clock() {
      return context.playbackClock;
    },
    get presentation() {
      return context.presentationTiming;
    },
  };
  const { deps, api } = mountModule(recovery, values);
  const { store } = require('../web/watch/store.js');
  for (const key of Object.keys(values)) {
    if (AREA[key])
      Object.defineProperty(context, key, {
        configurable: true,
        enumerable: true,
        get: () => store[AREA[key]][key],
        set: value => (store[AREA[key]][key] = value),
      });
    else if (key !== 'time' && !(key in api))
      Object.defineProperty(deps, key, { configurable: true, enumerable: true, get: () => context[key] });
  }
  Object.assign(context, api);
}

async function alignmentFixture() {
  let now = 0,
    target = 65,
    position = 0,
    seeks = 0,
    ranges = [];
  const timing = require('../shared/sync/timing.mjs');
  const ctx = {
    state: {
      mediaUrl: '/current',
      format: 'hls',
      mediaVersion: 'media',
      streamVersion: 'stream',
      state: { duration: 120, paused: false, volume: 50, muted: false },
    },
    selected: 'room',
    mediaSource: '/current',
    expected: () => target,
    startKey: () => 'current',
    probing: false,
    playbackError: '',
    hlsNetworkFailure: undefined,
    hlsPreparationUntil: 0,
    hlsTimelinePending: false,
    syncSeekPending: false,
    playerWaiting: true,
    autoplayBlocked: false,
    performance: { now: () => now },
    document: { visibilityState: 'visible' },
    playbackClock: { read: () => ({ valid: true }) },
    syncCorrectionMode: 'speed',
    pauseAlarm: { cancel() {} },
    driftCorrection: timing.correction(),
    presentationTiming: timing.presentation(),
    uburoomPlayback: playback,
    video: {
      readyState: 2,
      paused: false,
      seeking: false,
      playbackRate: 1,
      buffered: {
        get length() {
          return ranges.length;
        },
        start: i => ranges[i][0],
        end: i => ranges[i][1],
      },
      pause() {
        this.paused = true;
      },
      async play() {
        this.paused = false;
      },
    },
    diagnosticSample() {},
    renderTransport() {},
    checkVideoFrames() {},
  };
  Object.defineProperty(ctx.video, 'currentTime', {
    get: () => position,
    set: value => {
      position = value;
      seeks++;
    },
  });
  ctx.resetDriftCorrection = () => {
    ctx.driftCorrection.reset();
    ctx.video.playbackRate = 1;
  };
  await install(ctx);
  return {
    ctx,
    set: values => {
      now = values.now ?? now;
      target = values.target ?? target;
      position = values.position ?? position;
      ranges = values.ranges ?? ranges;
    },
    seeks: () => seeks,
  };
}

test('an unbuffered alignment waits for refill instead of repeatedly cancelling the moving target', async () => {
  const f = await alignmentFixture();
  await f.ctx.synchronize();
  assert.equal(f.seeks(), 1);
  for (let i = 1; i <= 8; i++) {
    f.set({ now: i * 500, target: 65 + i * 0.5 });
    await f.ctx.synchronize();
  }
  assert.equal(f.seeks(), 1, 'no repeated out-of-buffer seek while waiting');
  f.ctx.playerWaiting = false;
  f.ctx.video.readyState = 4;
  f.set({ ranges: [[64, 72]] });
  await f.ctx.synchronize();
  assert.equal(f.seeks(), 2, 'buffered recovery can catch up');
  f.set({ position: 69.3, target: 69.3 });
  await f.ctx.synchronize();
  assert.equal(f.ctx.syncSeekPending, false, 'advancing aligned playback releases the guard');
  f.ctx.syncSeekPending = false;
  f.set({ target: 90 });
  await f.ctx.synchronize();
  assert.equal(f.seeks(), 3, 'a superseding shared seek can align outside the old buffer');
});

test('a stalled native seek can retarget once the moving room has buffered beyond the gap', async () => {
  const f = await alignmentFixture();
  await f.ctx.synchronize();
  f.ctx.video.seeking = true;
  f.ctx.video.readyState = 1;
  f.set({ target: 78, ranges: [[74, 78.1]] });
  await f.ctx.synchronize();
  assert.equal(f.seeks(), 1, 'wait for a playable target');
  f.set({ ranges: [[74, 85]] });
  await f.ctx.synchronize();
  assert.equal(f.seeks(), 2);
  assert.equal(f.ctx.video.currentTime, 78);
  f.set({ target: 79 });
  await f.ctx.synchronize();
  assert.equal(f.seeks(), 2, 'allow the buffered seek to settle');
});

test('new HLS playback fills ahead locally with a bounded wait and preserves shared play intent', async () => {
  const f = await alignmentFixture();
  f.ctx.hlsPreparationUntil = 10000;
  f.ctx.video.paused = true;
  f.ctx.video.readyState = 3;
  f.ctx.playerWaiting = false;
  f.set({ position: 65, target: 67, ranges: [[65, 68]], now: 1000 });
  await f.ctx.synchronize();
  assert.equal(f.seeks(), 0);
  assert.equal(f.ctx.video.paused, true);
  assert.equal(f.ctx.state.state.paused, false);
  f.set({ target: 68, ranges: [[65, 72]], now: 2000 });
  await f.ctx.synchronize();
  assert.equal(f.ctx.hlsPreparationUntil, 0);
  assert.equal(f.ctx.video.paused, false);
  assert.equal(f.ctx.video.currentTime, 68);
  f.ctx.syncSeekPending = false;
  f.ctx.hlsPreparationUntil = 10000;
  f.ctx.video.paused = true;
  f.set({ now: 10001, target: 75, ranges: [] });
  await f.ctx.synchronize();
  assert.equal(f.ctx.hlsPreparationUntil, 0, 'normal bounded recovery resumes after the preparation limit');
});

test('HLS timestamp origin anchors once, guards pending sync, loads room target, and retries segment zero on failure', async () => {
  // 1. Pending origin blocks seek/play and exposes failures
  const align = await alignmentFixture();
  align.ctx.hlsTimelinePending = true;
  align.ctx.video.readyState = 4;
  align.ctx.playerWaiting = false;
  align.set({ position: 0, target: 95, ranges: [[0, 1]] });
  await align.ctx.synchronize();
  assert.equal(align.seeks(), 0);
  assert.equal(align.ctx.video.paused, true);
  let errorMsg;
  align.ctx.fail = message => {
    errorMsg = message;
  };
  align.ctx.hlsNetworkFailure = 'Connection failed';
  await align.ctx.synchronize();
  assert.equal(errorMsg, 'Connection failed', 'anchoring failures remain visible');

  // 2. Anchoring once and loading room target
  let resumed = 0;
  const loads = [],
    client = {
      startLoad: target => loads.push(target),
      resumeBuffering() {
        resumed++;
      },
    };
  let target = 65,
    synchronized = 0;
  const ctx = {
    hls: client,
    hlsTimelinePending: true,
    hlsPreparationUntil: 0,
    syncSeekPending: false,
    hlsRecoveryTimer: undefined,
    hlsNetworkFailure: undefined,
    state: { mediaUrl: '/current', state: { duration: 120 } },
    mediaSource: '/current',
    expected: () => target,
    performance: { now: () => 1000 },
    uburoomPlayback: playback,
    video: { currentTime: 0, buffered: { length: 1, start: () => 0, end: () => 1 } },
    clearTimeout() {},
    synchronize: () => {
      synchronized++;
    },
  };
  const notify = ctx.synchronize;
  await install(ctx);
  ctx.sync.synchronize = notify;
  await load(ctx);
  ctx.handleHlsFragmentBuffered({});
  assert.equal(ctx.hlsTimelinePending, true, 'obsolete event cannot establish the new origin');
  target = 95;
  ctx.handleHlsFragmentBuffered(client);
  assert.equal(ctx.hlsTimelinePending, false);
  assert.equal(ctx.video.currentTime, 95);
  assert.deepEqual(loads, [95]);
  assert.equal(ctx.hlsPreparationUntil, 11000);
  assert.equal(synchronized, 1);
  target = 100;
  ctx.handleHlsFragmentBuffered(client);
  assert.deepEqual(loads, [95], 'ordinary fragments cannot anchor again');
  assert.equal(resumed, 1);
  ctx.hlsTimelinePending = true;
  ctx.video.currentTime = target = 0;
  ctx.handleHlsFragmentBuffered(client);
  assert.equal(resumed, 2, 'starting at zero must also resume ordinary fragment buffering');

  // 3. Network failure during pending anchor retries at 0; after anchor retries at shared position
  const timers = [],
    retryLoads = [],
    retryClient = { startLoad: t => retryLoads.push(t) };
  const errCtx = {
    hls: retryClient,
    Hls: { ErrorTypes: { NETWORK_ERROR: 'network' } },
    hlsTimelinePending: true,
    state: { mediaUrl: '/current', mediaVersion: 'media', streamVersion: 'stream', state: { duration: 120 } },
    mediaSource: '/current',
    selected: 'room',
    navigator: { onLine: true },
    performance: { now: () => 0 },
    receivedAt: 0,
    expected: () => 95,
    video: { readyState: 0, currentTime: 0 },
    hlsNetworkRetries: 0,
    hlsRecoveryTimer: undefined,
    hlsNetworkFailure: undefined,
    clearTimeout() {},
    setTimeout: callback => {
      timers.push(callback);
      return timers.length;
    },
  };
  await load(errCtx);
  errCtx.handleHlsError(retryClient, { fatal: true, type: 'network' });
  timers[0]();
  assert.deepEqual(retryLoads, [0]);
  errCtx.hlsTimelinePending = false;
  errCtx.handleHlsError(retryClient, { fatal: true, type: 'network' });
  timers[1]();
  assert.deepEqual(retryLoads, [0, 95]);
});

test('HLS retries stream with capped backoff, checks online/timeline state, retains buffered media, and ignores superseded timers', async () => {
  const timers = [],
    loads = [],
    client = {
      loads: 0,
      startLoad(t) {
        this.loads++;
        if (t !== undefined) loads.push(t);
      },
    };
  let now = 0,
    target = 12;
  const context = {
    hls: client,
    Hls: { ErrorTypes: { NETWORK_ERROR: 'network' } },
    state: { mediaUrl: '/current', mediaVersion: 'media', streamVersion: 'stream', state: { duration: 60 } },
    mediaSource: '/current',
    selected: 'room',
    navigator: { onLine: true },
    performance: { now: () => now },
    receivedAt: 0,
    expected: () => target,
    video: { readyState: 4, currentTime: 12 },
    hlsNetworkRetries: 0,
    hlsRecoveryTimer: undefined,
    hlsNetworkFailure: undefined,
    clearTimeout: () => {},
    setTimeout: (action, delay) => {
      timers.push({ action, delay });
      return timers.length;
    },
  };
  await load(context);

  // Initial backoff steps
  for (let i = 0; i < 4; i++) context.handleHlsError(client, { fatal: true, type: 'network' });
  assert.deepEqual(
    timers.map(t => t.delay),
    [1000, 2000, 4000, 15000],
  );
  assert.equal(context.hls, client, 'good MSE data stays attached after exhausted speculation');
  assert.match(context.hlsNetworkFailure, /connection/);
  timers[0].action();
  assert.equal(client.loads, 1);
  context.hls = undefined;
  timers[1].action();
  assert.equal(client.loads, 1, 'old stream cannot restart');

  // Online/offline and state guards during fatal recovery
  context.hls = client;
  context.hlsNetworkRetries = 3;
  loads.length = 0;
  const fatalIndex = timers.length;
  const fatal = () => context.handleHlsError(client, { fatal: true, type: 'network' });
  fatal();
  assert.equal(timers[fatalIndex].delay, 15000);
  context.navigator.onLine = false;
  timers[fatalIndex].action();
  assert.deepEqual(loads, [], 'offline cannot load');
  context.navigator.onLine = true;
  now = 4000;
  timers[fatalIndex + 1].action();
  assert.deepEqual(loads, [], 'stale authorization cannot load');
  context.receivedAt = now;
  target = 24;
  timers[fatalIndex + 2].action();
  assert.deepEqual(loads, [24], 'fresh authorization uses current position');
  assert.equal(context.video.currentTime, 24);

  // Backoff capping at 60s
  fatal();
  assert.equal(timers.at(-1).delay, 30000);
  timers.at(-1).action();
  fatal();
  assert.equal(timers.at(-1).delay, 60000);
  timers.at(-1).action();
  const count = timers.length;
  for (let i = 0; i < 10; i++) fatal();
  assert.equal(timers.length, count, 'persistent outage does not schedule unlimited attempts');
});

test('HLS delivery failure plays cached buffer, overrides backoff for outside-cache seeks, and clears error on fresh media', async () => {
  // 1. Cached playback during failure until buffer runs out
  let paused = false,
    message;
  const context = {
    state: { mediaUrl: '/current', state: { paused: false, volume: 50, muted: false } },
    probing: false,
    playbackError: '',
    video: {
      readyState: 4,
      currentTime: 12,
      paused: false,
      buffered: { length: 1, start: () => 0, end: () => 20 },
      pause: () => {
        paused = true;
      },
    },
    hlsPreparationUntil: 0,
    hlsTimelinePending: false,
    syncSeekPending: false,
    hlsNetworkFailure: 'Connection failed',
    expected: () => 12,
    uburoomPlayback: playback,
    playbackClock: { read: () => ({ valid: true }) },
    performance: { now: () => 0 },
    document: { visibilityState: 'visible' },
    syncCorrectionMode: 'speed',
    pauseAlarm: { cancel() {} },
    driftCorrection: require('../shared/sync/timing.mjs').correction(),
    startKey: () => 'fixture',
    presentationTiming: require('../shared/sync/timing.mjs').presentation(),
    playerWaiting: false,
    fail: value => {
      message = value;
    },
    renderTransport: () => {},
    checkVideoFrames: () => {},
  };
  await install(context);
  await context.synchronize();
  assert.equal(paused, false);
  assert.equal(context.playbackError, '');
  context.expected = () => 21;
  await context.synchronize();
  assert.equal(paused, true);
  assert.equal(message, 'Connection failed');

  // 2. Outside-cache seek supersedes backoff while cached rewind stays local
  const actions = [],
    seekClient = { stopLoad: () => actions.push('stop'), startLoad: time => actions.push(time) };
  const seekCtx = {
    hls: seekClient,
    hlsNetworkInterrupted: true,
    state: { mediaUrl: '/current' },
    mediaSource: '/current',
    video: { buffered: { length: 1, start: () => 10, end: () => 30 } },
    uburoomPlayback: playback,
    hlsRecoveryTimer: 1,
    hlsNetworkRetries: 3,
    hlsNetworkFailure: 'Connection failed',
    playbackError: 'Connection failed',
    clearTimeout: () => actions.push('cancel'),
  };
  await load(seekCtx);
  seekCtx.restartHlsForSeek(20);
  assert.deepEqual(actions, [], 'cached rewind needs no network restart');
  seekCtx.restartHlsForSeek(80);
  assert.deepEqual(actions, ['cancel', 'stop', 80]);
  assert.equal(seekCtx.hls, seekClient);
  assert.equal(seekCtx.hlsNetworkRetries, 0);
  assert.equal(seekCtx.playbackError, '');

  // 3. Fresh media clears exhausted delivery error and resumes sync
  const freshClient = {},
    calls = [];
  const freshCtx = {
    hls: freshClient,
    hlsRecoveryTimer: 7,
    hlsNetworkRetries: 3,
    hlsNetworkFailure: 'Connection failed',
    hlsNetworkInterrupted: true,
    playbackError: 'Connection failed',
    state: { mediaUrl: '/current', state: { duration: 60 } },
    mediaSource: '/current',
    expected: () => 12,
    uburoomPlayback: playback,
    video: { buffered: { length: 1, start: () => 0, end: () => 5 } },
    clearTimeout: id => calls.push(['cancel', id]),
    fail: value => calls.push(['error', value]),
    synchronize: () => {
      calls.push(['synchronize']);
    },
  };
  await load(freshCtx);
  freshCtx.video.buffered = { length: 1, start: () => 10, end: () => 20 };
  freshCtx.handleHlsFragmentBuffered(freshClient);
  assert.equal(freshCtx.playbackError, '');
  assert.equal(freshCtx.hlsNetworkFailure, undefined);
  assert.equal(freshCtx.hlsNetworkRetries, 0);
  assert.equal(freshCtx.hlsNetworkInterrupted, false);
  assert.deepEqual(calls, [['cancel', 7], ['error', ''], ['synchronize']]);
});

test('expired or dead HLS session bounds personal refresh rate, replaces stream when buffer runs low, and falls back to proxy', async () => {
  const timers = [],
    commands = [];
  let proxied = 0;
  const client = { startLoad() {}, stopLoad() {} };
  const context = {
    hls: client,
    Hls: { ErrorTypes: { NETWORK_ERROR: 'network' }, ErrorDetails: { MEDIA_SOURCE_REQUIRES_RESET: 'reset' } },
    state: { format: 'hls', mediaUrl: '/current', mediaVersion: 'media', streamVersion: 'stream' },
    mediaSource: '/current',
    selected: 'room',
    pending: false,
    hlsRefreshPending: false,
    hlsRefreshVersion: undefined,
    hlsRefreshTimes: [],
    video: { currentTime: 0, buffered: { length: 0 } },
    hlsNetworkRetries: 0,
    hlsRecoveryTimer: undefined,
    hlsNetworkFailure: undefined,
    proxyDirectFile: () => {
      proxied++;
    },
    execute: async command => {
      commands.push(command);
    },
    clearTimeout: () => {},
    setTimeout: (action, delay) => {
      timers.push({ action, delay });
      return timers.length;
    },
  };
  await load(context);

  context.handleHlsError(client, { fatal: true, type: 'network', response: { code: 410 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commands.length, 1);
  assert.equal(commands[0].action, 'media.stream.refresh');
  assert.equal(commands[0].args.streamVersion, 'stream');

  // Rate-limiting repeated expiry
  for (let i = 0; i < 4; i++) {
    context.handleHlsError(client, { fatal: true, type: 'network', response: { code: 410 } });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(commands.length, 3, 'repeated expiry cannot create unbounded loop');

  // Direct HLS fragment expiry falls back to proxy
  context.state = {
    format: 'hls',
    directHls: { origin: 'https://plex.example', session: 's', token: 't' },
    mediaUrl: '/current',
    mediaVersion: 'direct-media',
    streamVersion: 'direct-stream',
  };
  context.handleHlsError(client, { fatal: true, type: 'network', details: 'fragLoadError' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commands.length, 4);
  assert.equal(proxied, 0);
  context.handleHlsError(client, { fatal: true, type: 'network', details: 'fragLoadError' });
  assert.equal(proxied, 1, 'repeated direct HLS failure falls back to proxy');

  // Buffer-based session replacement: high buffer retains stream, low buffer replaces it
  let ahead = 60;
  const deadCtx = {
    hls: client,
    state: { format: 'hls', mediaUrl: '/current', mediaVersion: 'media', streamVersion: 'stream' },
    mediaSource: '/current',
    selected: 'room',
    pending: false,
    qualityPending: false,
    hlsRefreshPending: false,
    hlsRefreshVersion: undefined,
    hlsRefreshTimes: [],
    video: { currentTime: 10, buffered: { length: 1, start: () => 0, end: () => 10 + ahead } },
    uburoomPlayback: playback,
    diagnosticSample() {},
    execute: async command => {
      commands.push(command);
    },
    clearTimeout() {},
    setTimeout: (action, delay) => {
      timers.push({ action, delay });
      return timers.length;
    },
  };
  await load(deadCtx);
  await deadCtx.refreshHlsSession(client);
  assert.equal(commands.length, 4, 'plenty of buffer keeps the stream attached');
  ahead = 5;
  client.refreshRetryTimer = undefined;
  await timers.at(-1).action();
  assert.equal(commands.length, 5, 'a low buffer replaces the dead session');
});

test('brief WebSocket disconnect does not tear down player, and extended disconnect plays from buffer with toast', async () => {
  const timers = [];
  let cleared = 0,
    stoppedLoad = 0,
    failedMessage = '',
    qualityResets = 0;
  const client = {
    stopLoad() {
      stoppedLoad++;
    },
    startLoad() {},
  };
  const toast = { hidden: true };
  const elements = {
    'disconnect-toast': toast,
    'empty-title': { textContent: '' },
    'empty-hint': { textContent: '' },
    badge: { classList: { remove() {} } },
  };
  const $ = id => elements[id];
  const context = {
    $: $,
    toasts: {
      show() {
        toast.hidden = false;
      },
      dismiss() {
        toast.hidden = true;
      },
    },
    uburoomPlayback: playback,
    diagnostics: diagnosticLog(),
    transport: { ready: false, interrupt() {} },
    reconnecting: false,
    stateRequestSequence: 0,
    stateTransportSequence: 0,
    playbackClock: { reset() {} },
    queueUI: { rememberPosition() {} },
    resetSyncQuality() {
      qualityResets++;
    },
    renderTransport() {},
    renderBrowsing() {},
    renderVisibility() {},
    document: { title: 'Room · uburoom' },
    selected: 'room-1',
    state: { reachable: true, mediaUrl: '/media' },
    video: {
      currentTime: 10,
      buffered: { length: 1, start: () => 0, end: () => 30 },
    },
    hls: client,
    clearPlayer: () => {
      cleared++;
    },
    fail: msg => {
      failedMessage = msg;
    },
    clearTimeout: id => {
      const idx = timers.findIndex(t => t.id === id);
      if (idx !== -1) timers.splice(idx, 1);
    },
    setTimeout: (fn, delay) => {
      const id = timers.length + 1;
      timers.push({ id, fn, delay });
      return id;
    },
    disconnectGraceTimer: undefined,
    disconnectExtended: false,
    DISCONNECT_GRACE_MS: 8000,
  };

  await load(context);

  // 1. connectionLost arms grace timer without tearing down player
  context.connectionLost({ code: 1006 });
  assert.equal(context.reconnecting, true);
  assert.equal(qualityResets, 1, 'disconnect invalidates local quality window');
  assert.equal(cleared, 0, 'player is not cleared immediately');
  assert.equal(toast.hidden, true, 'toast is not shown during silent grace period');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 8000);

  // 2. Fast reconnect clears timer
  context.clearTimeout(timers[0].id);
  assert.equal(cleared, 0);

  // 3. Extended disconnect plays from buffer and shows toast
  timers.length = 0;
  context.reconnecting = false;
  context.connectionLost({ code: 1006 });
  assert.equal(qualityResets, 2);
  timers[0].fn();
  assert.equal(context.disconnectExtended, true);
  assert.equal(stoppedLoad, 1, 'hls.stopLoad is called to preserve buffer');
  assert.equal(toast.hidden, false, 'toast shown after grace period');
  assert.equal(cleared, 0);

  // 4. Buffer exhausted: full player clear
  context.fullPlayerClear();
  assert.equal(context.disconnectExtended, false);
  assert.equal(toast.hidden, true);
  assert.equal(cleared, 1);
  assert.equal(failedMessage, 'Disconnected. Reconnecting…');
});

test('HLS media recovery refills after quiet period, classifies quota/append errors, and reaches compatible fallback on repeats', async () => {
  let now = 0;
  const recovered = [],
    fallbacks = [],
    client = {
      config: playback.hlsConfig(40000),
      recoverMediaError() {
        recovered.push(now);
      },
      startLoad() {},
    };
  const details = { MEDIA_SOURCE_REQUIRES_RESET: 'reset', BUFFER_FULL_ERROR: 'full', BUFFER_APPEND_ERROR: 'append' };
  const context = {
    hls: client,
    Hls: { ErrorTypes: { NETWORK_ERROR: 'network', MEDIA_ERROR: 'media' }, ErrorDetails: details },
    hlsRecoveryCount: 0,
    hlsRecoveryAt: 0,
    hlsRecoveryTimer: undefined,
    video: {},
    state: { mediaUrl: '/current' },
    mediaSource: '/current',
    sync: { timelinePending: false },
    expected: () => 12,
    performance: { now: () => now },
    clearTimeout() {},
    setTimeout: action => {
      action();
      return 1;
    },
    compatibleFallback: async reason => {
      fallbacks.push(reason);
    },
  };
  await load(context);

  // Recovery retry and quiet period reset
  const failure = { fatal: true, type: 'media', details: 'bufferAppendError' };
  context.handleHlsError(client, failure);
  now = 3600000;
  context.handleHlsError(client, failure);
  assert.deepEqual(recovered, [0, 3600000], 'an unrelated failure an hour later retries the same stream');
  assert.equal(fallbacks.length, 0);
  now += 1000;
  context.handleHlsError(client, failure);
  assert.equal(recovered.length, 2);
  assert.equal(fallbacks.length, 1, 'repeat failure inside window triggers fallback');

  // Quota and append error classifications
  for (const error of [
    { details: 'full', error: { name: 'QuotaExceededError' }, type: 'media' },
    { details: 'full', error: { code: 22 }, type: 'media' },
    { details: 'full', type: 'media' },
    { details: 'append', error: { name: 'InvalidStateError' }, type: 'media' },
    { details: 'fragLoadError', type: 'network' },
  ])
    context.handleHlsError(client, { fatal: false, ...error });
  const rows = context.diagnostics
    .snapshot()
    .entries.filter(r => r.event === 'hls-error')
    .slice(-5);
  assert.deepEqual(
    rows.map(r => r.detail),
    ['quota-exceeded', 'quota-exceeded', 'buffer-full', 'buffer-append', 'fragment'],
  );
  assert.equal(rows[4].category, 'network');
});

test('HLS preparation retains timestamp-anchor segment zero when the target has advanced to 120s', t => {
  const streams = require('../web/watch-streams.js');
  class Hls {
    static isSupported() {
      return true;
    }
    static Events = { ERROR: 'error', FRAG_LOADED: 'loaded', FRAG_BUFFERED: 'buffered' };
    on() {}
    loadSource() {}
    attachMedia() {}
    destroy() {}
  }
  const context = mountModule(
    { mount: () => ({}) },
    {
      Hls,
      document: {
        createElement: () => ({
          readyState: 0,
          buffered: { length: 0 },
          addEventListener() {},
          removeAttribute() {},
          load() {},
        }),
      },
    },
  );
  t.after(context.restore);
  const prepared = streams.prepare(
    { format: 'hls', mediaUrl: '/stream' },
    { target: () => 120, hlsConfig: () => ({}) },
  );
  const { cache } = prepared;
  for (const [index, end, size] of [
    [0, 6, 4],
    [1, 12, 5],
    [20, 126, 6],
  ]) {
    cache.segments.set(index, new ArrayBuffer(size));
    cache.windows.set(index, { end });
    cache.bytes += size;
  }
  prepared.ahead();
  assert.deepEqual([...cache.segments.keys()], [0, 20]);
  assert.equal(cache.windows.has(0), true);
  assert.equal(cache.bytes, 10);
  prepared.close(true);
  assert.equal(cache.segments.has(0), true, 'the adopted foreground player keeps its anchor');
});

test('a copied-picture HLS failure still tries provider video conversion with compatible=true', async t => {
  const delivery = require('../web/watch/delivery.js');
  const commands = [];
  const context = mountModule(delivery, {
    selected: 'room',
    state: {
      mediaId: '1',
      mediaVersion: 'media',
      mediaUrl: '/copied',
      format: 'hls',
      compatible: false,
      videoCodec: 'h264',
      quality: 'direct',
    },
    config: { localFormats: [], outputs: ['provider'] },
    playerPreferences: {},
    video: { canPlayType: () => 'probably', pause() {} },
    execute: async command => commands.push(command),
    stopHls() {},
    diagnosticSample() {},
    fail() {},
  });
  t.after(context.restore);
  await context.api.compatibleFallback('Copied HLS failed');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].args.fallback, 'provider');
  assert.equal(commands[0].args.compatible, true);
  assert.ok(context.view.localFallbackAttempts.has('audio'));
  context.view.state = { ...context.view.state, compatible: true };
  await context.api.compatibleFallback('Converted HLS failed');
  assert.equal(commands.length, 1, 'a failed video conversion is not retried indefinitely');
});

test('transient snapshot unavailability keeps the open socket and playback intact while distinguishing rejoin and denial', async t => {
  const roomResync = require('../web/watch/room-resync.js');
  let lost = 0;
  const unavailableCalls = [];
  let resyncImpl = async () => ({ serverNow: 1 });
  const transport = {
    ready: true,
    socket: {},
    connectionId: 9,
    resync: options => resyncImpl(options),
  };
  const diagnostics = { events: [], record: (event, fields) => diagnostics.events.push({ event, fields }) };
  const context = mountModule(roomResync, {
    selected: 'room-1',
    viewerId: 'viewer-1',
    transport,
    stateRequestSequence: 1,
    roomLanes: { roomId: 'room-1', viewerId: 'viewer-1' },
    diagnostics,
    document: { visibilityState: 'visible' },
    tracked: (_kind, work) => work(),
    connected: () => transport,
    connectionLost: () => lost++,
    clearRichPresence: async () => {},
    unavailable: (message, source) => unavailableCalls.push({ message, source }),
    toggleDrawer() {},
  });
  t.after(context.restore);

  // Unsolicited 503 for another room or viewer is ignored; for current room it records locally without connectionLost.
  context.api.snapshotUnavailable({ roomId: 'room-other', viewerId: 'viewer-1', status: 503 });
  context.api.snapshotUnavailable({ roomId: 'room-1', viewerId: 'viewer-other', status: 503 });
  assert.equal(diagnostics.events.length, 0);
  context.api.snapshotUnavailable({ roomId: 'room-1', viewerId: 'viewer-1', status: 503 });
  assert.equal(diagnostics.events.length, 1);
  assert.equal(lost, 0, 'open-socket snapshot 503 does not trigger connectionLost');
  assert.equal(unavailableCalls.length, 0);

  // Explicit refresh 503 while socket stays open reports failure without connectionLost.
  resyncImpl = async () => {
    throw Object.assign(new Error('Temporarily unavailable'), { status: 503 });
  };
  const failed = await context.api.refreshState();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'failed');
  assert.equal(lost, 0);
  assert.equal(unavailableCalls.length, 0);

  // Real socket close triggers connectionLost.
  transport.ready = false;
  const closed = await context.api.refreshState();
  assert.equal(closed.ok, false);
  assert.equal(lost, 1);

  // Rejoin-required (409 rejoin: true) is distinguished from denial (403).
  transport.ready = true;
  resyncImpl = async () => {
    throw Object.assign(new Error('Join again'), { status: 409, rejoin: true });
  };
  const rejoin = await context.api.refreshState();
  assert.equal(rejoin.reason, 'rejoin-required');
  assert.equal(unavailableCalls.at(-1).message, 'Join again');

  // Re-select room and test terminal 403 denial.
  context.view.selected = 'room-1';
  context.view.roomLanes = { roomId: 'room-1', viewerId: 'viewer-1' };
  resyncImpl = async () => {
    throw Object.assign(new Error('Access denied'), { status: 403, rejoin: false });
  };
  const denied = await context.api.refreshState();
  assert.equal(denied.reason, 'access-lost');
  assert.equal(unavailableCalls.at(-1).message, 'Access denied');
});

test('rejoinRoom retries transiently on open-socket 5xx with backoff and stops on success, room change, or budget', async t => {
  const roomResync = require('../web/watch/room-resync.js');
  const timers = [];
  let nextTimer = 1;
  let joinCalls = 0;
  let applied = 0;
  let joinBehavior = async () => {
    throw Object.assign(new Error('Temporarily unavailable'), { status: 503 });
  };
  const transport = { ready: true, socket: {}, connectionId: 11 };
  const context = mountModule(roomResync, {
    selected: 'room-1',
    viewerId: 'viewer-1',
    transport,
    stateRequestSequence: 1,
    playbackError: '',
    observationClockRevision: 0,
    observationBreak: 0,
    diagnostics: { record() {} },
    document: { visibilityState: 'visible' },
    time: {
      mono: () => 100,
      setTimeout: (fn, ms) => {
        const id = nextTimer++;
        timers.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout: id => {
        const found = timers.find(item => item.id === id);
        if (found) found.cleared = true;
      },
      clock: { begin: () => ({ sent: 100 }), add() {}, read: () => ({ valid: true }) },
      observation: { update: () => 0 },
    },
    roomLink: {
      join: () => {
        joinCalls++;
        return joinBehavior();
      },
    },
    applyState: () => applied++,
    fail() {},
    reportReadiness: async () => {},
    connectionLost() {},
    clearRichPresence: async () => {},
    unavailable() {},
    toggleDrawer() {},
  });
  t.after(context.restore);

  // First 503 schedules a 1s retry; second 503 schedules a 2s retry; third attempt succeeds.
  await context.api.rejoinRoom();
  assert.equal(joinCalls, 1);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1000);
  timers[0].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(joinCalls, 2);
  assert.equal(timers.length, 2);
  assert.equal(timers[1].ms, 2000);

  joinBehavior = async () => ({ id: 'room-1', observationEpoch: 'e1', serverNow: 200, timing: {} });
  timers[1].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(joinCalls, 3);
  assert.equal(applied, 1);
  assert.equal(timers.length, 2, 'successful rejoin schedules no further retries');

  // Room switch cancels pending retry cleanly.
  joinBehavior = async () => {
    throw Object.assign(new Error('Temporarily unavailable'), { status: 503 });
  };
  await context.api.rejoinRoom();
  assert.equal(timers.length, 3);
  context.view.selected = 'room-2';
  timers[2].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(joinCalls, 4, 'room switch prevents stale retry from rejoining the old room');
});

test('grant recovery fences expired decoders by fresh viewer lane, budget, quality/room changes, and denial', async t => {
  const { store } = require('../web/watch/store.js');
  const shown = [];
  const dismissed = [];
  const failed = [];
  let refreshResult = Promise.withResolvers();
  const baseView = { id: 'room-1', mediaVersion: 'mv-1', streamVersion: 'sv-1', mediaUrl: '/grant/a/start' };
  const decoder1 = { id: 'd1', destroyed: true };
  const decoder2 = { id: 'd2', destroyed: false };
  const lanes = {
    roomId: 'room-1',
    viewerId: 'viewer-1',
    room: { version: 1, state: { id: 'room-1', mediaVersion: 'mv-1' } },
    viewer: { version: 1, state: { mediaVersion: 'mv-1', streamVersion: 'sv-1', mediaUrl: '/grant/a/start' } },
  };
  const context = {
    selected: 'room-1',
    viewerId: 'viewer-1',
    state: { ...baseView },
    mediaSource: '/grant/a/start',
    roomLanes: lanes,
    av1: decoder1,
    playbackError: '',
    toasts: {
      show: (id, spec) => shown.push({ id, spec }),
      dismiss: id => dismissed.push(id),
    },
    fail: msg => failed.push(msg),
    refreshState: () => refreshResult.promise,
  };
  await load(context);
  t.after(() => {
    context.clearGrantRecovery();
    store.stream.av1 = undefined;
    store.connection.roomLanes = undefined;
  });

  // Stale decoder callback is ignored.
  context.recoverGrant({ id: 'stale' }, 'av1');
  assert.equal(shown.length, 0);

  // Trigger automatic recovery for decoder1, then simulate timeout -> Retry toast shown.
  context.recoverGrant(decoder1, 'av1');
  refreshResult.resolve({ ok: false, reason: 'failed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown.length, 1);
  assert.equal(shown[0].id, 'playback-access-retry');

  // Intermediate room-only update (same viewer version) must NOT consume attempt or trigger rebuild.
  lanes.room.version = 2;
  assert.equal(context.rebuildExpiredGrant({ ...baseView }, false), false);

  // Delayed fresh viewer lane with SAME URL triggers rebuild once.
  lanes.viewer.version = 2;
  assert.equal(context.rebuildExpiredGrant({ ...baseView }, false), true);
  store.stream.av1 = decoder2;
  // Duplicate viewer lane before first frame does not rebuild a second time.
  lanes.viewer.version = 3;
  assert.equal(context.rebuildExpiredGrant({ ...baseView }, false), false);
  // First decoded frame clears error and dismisses Retry toast.
  context.grantFrame(decoder2);
  assert.ok(dismissed.includes('playback-access-retry'));
  assert.equal(failed.at(-1), '');

  // Second expiry on the SAME streamVersion respects budget (shows Retry immediately without auto-resync).
  let autoResyncs = 0;
  context.refreshState = () => {
    autoResyncs++;
    return Promise.resolve({ ok: false, reason: 'access-lost' });
  };
  context.recoverGrant(decoder2, 'av1');
  assert.equal(autoResyncs, 0, 'exhausted budget offers manual Retry instead of looping');
  assert.equal(shown.length, 2);

  // Clicking manual Retry runs refreshState and stops cleanly on access-lost.
  shown[1].spec.action.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(autoResyncs, 1);
  assert.equal(context.rebuildExpiredGrant({ ...baseView }, false), false, 'denial clears pending grant recovery');

  // Quality change (new streamVersion) while waiting on a new attempt rebuilds cleanly; room change clears recovery.
  const decoder3 = { id: 'd3', destroyed: true };
  store.stream.av1 = decoder3;
  const viewSv2 = { ...baseView, streamVersion: 'sv-2', mediaUrl: '/grant/b/start' };
  store.room.state = viewSv2;
  store.stream.mediaSource = '/grant/b/start';
  lanes.viewer = { version: 4, state: { mediaVersion: 'mv-1', streamVersion: 'sv-2', mediaUrl: '/grant/b/start' } };
  context.refreshState = () => new Promise(() => {});
  context.recoverGrant(decoder3, 'av1');
  lanes.viewer = { version: 5, state: { mediaVersion: 'mv-1', streamVersion: 'sv-3', mediaUrl: '/grant/c/start' } };
  assert.equal(
    context.rebuildExpiredGrant({ ...viewSv2, streamVersion: 'sv-3', mediaUrl: '/grant/c/start' }, false),
    true,
    'quality change while waiting rebuilds cleanly',
  );
  assert.equal(
    context.rebuildExpiredGrant({ ...viewSv2, id: 'room-2' }, false),
    false,
    'room change clears pending grant recovery',
  );
});

test('ending a stream hold releases surviving players so seeks and fetching resume', async t => {
  const delivery = require('../web/watch/delivery.js');
  const calls = [];
  const context = mountModule(delivery, {
    ubuplayer: { hold: held => calls.push(['ubu', held]) },
    av1: { hold: held => calls.push(['av1', held]) },
    hls: { startLoad: at => calls.push(['hls', at]) },
    expected: () => 42,
    time: { clearTimeout() {}, mono: () => 0 },
  });
  t.after(context.restore);
  // A seek or pause cancels the hold: the current stream keeps playing and must load again.
  context.view.heldStream = { next: { format: 'hls' } };
  context.api.dropHeldStream();
  assert.deepEqual(calls, [
    ['av1', false],
    ['ubu', false],
    ['hls', 42],
  ]);
  // An adopted stream may reuse the player in place, so it is released too; HLS is replaced, not resumed.
  calls.length = 0;
  context.view.heldStream = { next: { format: 'file' } };
  context.api.dropHeldStream(true);
  assert.deepEqual(calls, [
    ['av1', false],
    ['ubu', false],
  ]);
});
