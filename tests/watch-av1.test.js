'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../web/playback-policy');
const { uburoomAV1 } = require('../web/watch-av1.js');
// The player's own pump timers never run here; each test drives pump() itself.
test.mock.timers.enable({ apis: ['setTimeout'] });

test('the WebM player distinguishes a server conversion memory limit from a generic 503', async t => {
  const player = Object.create(uburoomAV1.prototype);
  player.abort = new AbortController();
  let body = { code: 'conversion-memory-limit', error: 'WebM process exceeded the server memory limit.' };
  t.mock.method(globalThis, 'fetch', async () => Response.json(body, { status: 503 }));
  await assert.rejects(player.fetch('/fixture/chunk-video-0'), { kind: 'conversion-memory-limit', retryable: false });
  body = { error: 'Service unavailable' };
  await assert.rejects(player.fetch('/fixture/chunk-video-0'), error => error.kind === undefined && error.retryable);
});
function playerAt(duration = 180) {
  const player = Object.create(uburoomAV1.prototype);
  Object.assign(player, {
    abort: new AbortController(),
    duration,
    seconds: 6,
    appended: new Set(),
    chunkBytes: new Map(),
    seekVersion: 0,
    position: 0,
    target: () => player.position,
    buffer: {},
    audio: {},
    url: '/fixture/start',
    requests: [],
  });
  player.fetch = async url => {
    player.requests.push(url);
    return { arrayBuffer: async () => new Uint8Array(1024).buffer };
  };
  player.operation = async (_buffer, action) => action();
  for (const buffer of [player.buffer, player.audio])
    Object.assign(buffer, { appendBuffer: () => {}, remove: () => {} });
  return player;
}
test('a quality change keeps the playing chunks and replaces only what follows', async () => {
  const player = playerAt();
  await player.pump();
  player.position = 7;
  player.url = '/fixture/next/start';
  player.url = '/fixture/start';
  player.switchStream('/fixture/next/start');
  await player.fill();
  assert.ok(player.appended.has(0) && player.appended.has(1), 'buffered and current chunks stay');
  assert.ok(player.requests.includes('/fixture/next/chunk-video-2'), 'the next chunk comes from the new stream');
  assert.ok(!player.requests.includes('/fixture/next/chunk-video-1'), 'the playing chunk is not replaced');
  // Too close to the boundary for the new stream to arrive in time, so one more chunk stays.
  player.position = 11.5;
  player.requests.length = 0;
  player.switchStream('/fixture/third/start');
  await player.fill();
  assert.ok(!player.requests.includes('/fixture/third/chunk-video-2'));
  assert.ok(player.requests.includes('/fixture/third/chunk-video-3'));
});

test('AV1 fills ahead while paused, retains rewind data, and does not download cached chunks again', async () => {
  const player = playerAt();
  await player.pump();
  assert.deepEqual(
    [...player.appended],
    Array.from({ length: 11 }, (_, i) => i),
  );
  assert.equal(player.requests.length, 22);
  await player.pump();
  assert.equal(player.requests.length, 22);
  player.position = 48;
  await player.pump();
  assert.equal(Math.min(...player.appended), 3);
  assert.equal(Math.max(...player.appended), 18);
  const requests = player.requests.length;
  player.position = 30;
  await player.pump();
  assert.equal(player.requests.length, requests, 'buffered rewind does not fetch the current chunks again');
  player.position = 150;
  player.seekVersion++;
  await player.pump();
  assert.deepEqual(
    [...player.appended],
    [25, 26, 27, 28, 29],
    'distant seek drops unrelated data and fills the new position',
  );
});
test('AV1 encoded byte budget stops speculation and frees old data as playback advances', async () => {
  const player = playerAt();
  player.fetch = async url => {
    player.requests.push(url);
    return { arrayBuffer: async () => ({ byteLength: 4 * 1024 * 1024 }) };
  };
  await player.pump();
  assert.equal(player.retainedBytes, policy.BUFFER.maxBytes);
  assert.equal(player.appended.size, 8);
  const requests = player.requests.length;
  await player.pump();
  assert.equal(player.requests.length, requests);
  player.position = 30;
  await player.pump();
  assert.ok(player.appended.has(5));
  assert.ok(player.appended.has(12));
  assert.ok(player.retainedBytes <= policy.BUFFER.maxBytes);
});
test('AV1 look-ahead failure does not stop buffered playback or repeatedly request a failed chunk', async () => {
  const player = playerAt(30);
  let target = 12,
    requests = 0;
  const failure = new Error('Missing speculative chunk');
  Object.assign(player, {
    abort: new AbortController(),
    duration: 30,
    seconds: 6,
    appended: new Set([2]),
    target: () => target,
    fetch: async () => {
      requests++;
      throw failure;
    },
  });
  await player.pump();
  assert.equal(player.prefetchFailure.error, failure);
  const firstRequests = requests;
  await player.pump();
  assert.equal(requests, firstRequests, 'failed prefetch is not retried every timer tick');
  target = 18;
  await assert.rejects(
    player.pump(),
    error => error === failure,
    'error becomes terminal when the chunk is actually needed',
  );
});
test('a seek during AV1 window eviction does not fetch chunks at the old position', async () => {
  const seekPlayer = playerAt(60);
  let target = 0;
  Object.assign(seekPlayer, {
    abort: new AbortController(),
    duration: 60,
    seconds: 6,
    appended: new Set(),
    target: () => target,
    fetch: async () => {
      target = 24;
      throw new Error('Old position failed');
    },
  });
  await seekPlayer.pump();
  assert.equal(seekPlayer.prefetchFailure.index, 0, 'the old failure must not stop playback at the new position');

  const player = playerAt();
  player.position = 120;
  player.appended.add(0);
  player.chunkBytes.set(0, 1024);
  player.evict = async indices => {
    for (const index of indices) {
      player.appended.delete(index);
      player.chunkBytes.delete(index);
    }
    if (indices.length) {
      player.position = 0;
      player.seekVersion++;
    }
  };
  await player.pump();
  assert.equal(player.requests.length, 0, 'obsolete work stops before the old-position fetch');
  await player.pump();
  assert.ok(player.appended.has(0), 'the next pump fills the new position');
});
test('a seek during AV1 byte-budget eviction cannot append a stale chunk', async () => {
  const player = playerAt(60);
  let checks = 0;
  player.makeSpace = async () => {
    if (++checks === 1) {
      player.position = 24;
      player.seekVersion++;
    }
    return true;
  };
  await player.pump();
  assert.deepEqual([...player.appended], [], 'old bytes may arrive but cannot enter MediaSource');
  await player.pump();
  assert.ok(player.appended.has(4), 'the new source-time chunk is appended on the next pump');
});
test('temporary AV1 network failure retries with backoff without clearing good chunks', async () => {
  const player = playerAt(30),
    original = player.fetch;
  const error = Object.assign(new Error('Temporary outage'), { retryable: true });
  player.fetch = async () => {
    throw error;
  };
  await player.pump();
  assert.equal(player.prefetchFailure.attempts, 1);
  await player.pump();
  assert.equal(player.prefetchFailure.attempts, 1, 'backoff prevents a tight request loop');
  player.prefetchFailure.retryAt = 0;
  player.fetch = original;
  await player.pump();
  assert.ok(player.appended.has(0));
  assert.equal(player.prefetchFailure, undefined);

  const playerExhausted = playerAt(90);
  playerExhausted.position = 30;
  playerExhausted.prefetchFailure = { index: 5, error, attempts: 6, required: false, retryAt: Infinity };
  await playerExhausted.pump();
  assert.ok(playerExhausted.appended.has(5));
  assert.equal(playerExhausted.prefetchFailure, undefined);
});
test('quota pressure removes partial track data and reduces speculative look-ahead', async () => {
  const player = playerAt();
  let count = 0;
  player.buffer.appendBuffer = () => {
    if (++count === 3) throw Object.assign(new Error('Full'), { name: 'QuotaExceededError' });
  };
  await player.pump();
  assert.deepEqual([...player.appended], [0, 1]);
  assert.equal(player.pressured, true);
  assert.equal(player.pressureAhead, 6);
});
test('AV1 signals natural EOF only when the final chunk is needed, and only once', async () => {
  const failingPlayer = playerAt(18),
    failure = Object.assign(new Error('Temporary error'), { retryable: true });
  failingPlayer.source = {
    readyState: 'open',
    ends: 0,
    endOfStream() {
      this.ends++;
    },
  };
  failingPlayer.position = 18;
  failingPlayer.fetch = async () => {
    throw failure;
  };
  await failingPlayer.pump();
  assert.equal(failingPlayer.source.ends, 0, 'final chunk failure does not signal EOF');

  const player = playerAt(20.602);
  player.source = {
    readyState: 'open',
    ends: 0,
    endOfStream() {
      this.ends++;
      this.readyState = 'ended';
    },
  };
  await player.pump();
  assert.ok(player.appended.has(3), 'prefetch may fetch the last chunk early');
  assert.equal(player.source.ends, 0, 'prefetch must not end the stream early');
  player.position = 18;
  await player.pump();
  assert.equal(player.source.ends, 1);
  await player.pump();
  assert.equal(player.source.ends, 1, 'polling does not signal EOF repeatedly');
  // A rewind reopens MediaSource during removal in actual browsers.
  player.position = 0;
  player.appended.delete(0);
  player.chunkBytes.delete(0); // Force a missing earlier chunk.
  player.operation = async (_buffer, action) => {
    action();
    player.source.readyState = 'open';
  };
  await player.pump();
  player.position = 18;
  await player.pump();
  assert.equal(player.source.ends, 2, 'the same movie can end again after rewind');
});

test('playback progress and underrun events kick the AV1 pump when timers are throttled and detach on destroy', async () => {
  const listeners = new Map();
  const video = {
    src: '',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn();
    },
  };
  const origMediaSource = globalThis.MediaSource;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origNow = performance.now;
  let now = 1000;
  let pumps = 0;
  performance.now = () => now;
  globalThis.MediaSource = class {
    addEventListener() {}
  };
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};
  const player = new uburoomAV1(video, '/av1', 0, () => {});
  const flush = () => new Promise(resolve => setImmediate(resolve));
  try {
    player.buffer = {};
    player.held = false;
    player.pumping = false;
    player.fill = async () => {
      pumps++;
    };

    video.emit('timeupdate');
    await flush();
    assert.equal(pumps, 1, 'initial timeupdate kicks immediately');

    now += 100;
    video.emit('timeupdate');
    await flush();
    assert.equal(pumps, 1, 'routine timeupdate is throttled below 200ms');

    video.emit('waiting');
    await flush();
    assert.equal(pumps, 2, 'waiting bypasses the timeupdate throttle');

    now += 50;
    video.emit('stalled');
    await flush();
    assert.equal(pumps, 3, 'stalled bypasses the timeupdate throttle');

    now += 200;
    video.emit('timeupdate');
    await flush();
    assert.equal(pumps, 4, 'timeupdate resumes pumping after the throttle window');

    player.destroy();
    for (const type of ['seeking', 'timeupdate', 'waiting', 'stalled']) {
      assert.equal(listeners.get(type)?.size || 0, 0, `expected ${type} listener removed on destroy`);
    }
  } finally {
    clearTimeout(player.timer);
    globalThis.MediaSource = origMediaSource;
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    performance.now = origNow;
  }
});

test('uburoomAV1 marks 401/403 HTTP responses with kind="grant-expired" instead of codec failure', async t => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: 'Stream access expired' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  const player = playerAt();
  delete player.fetch;
  player.video = { removeEventListener() {} };
  let capturedError;
  player.failed = (_msg, error) => {
    capturedError = error;
  };
  await assert.rejects(
    () => player.fetch('/api/watch/media/g/chunk-video-0'),
    error => {
      assert.equal(error.status, 403);
      assert.equal(error.kind, 'grant-expired');
      assert.equal(error.retryable, false);
      return true;
    },
  );
  player.fail(Object.assign(new Error('Stream access expired'), { status: 403, kind: 'grant-expired' }));
  assert.equal(capturedError?.kind, 'grant-expired');
});
