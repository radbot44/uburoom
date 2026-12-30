'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PlaybackError } = require('../server/errors');
const { BurnWindows, matchesAssChunk } = require('../server/burn-windows');
const SubtitleResources = require('../server/subtitle-resources');

test('read streams subtitle data and enforces response status and size limits', async () => {
  const { read, LIMIT } = SubtitleResources;
  assert.equal(LIMIT, 64 * 1024 * 1024);

  const signal = new AbortController().signal;

  // Non-ok response throws PlaybackError
  await assert.rejects(
    read({ ok: false }, signal),
    err => err instanceof PlaybackError && err.message.includes('unavailable'),
  );

  // Successful read with async iterable body
  async function* createStream(chunks) {
    for (const chunk of chunks) {
      yield Buffer.from(chunk);
    }
  }

  const okResponse = {
    ok: true,
    body: createStream(['hello ', 'world']),
  };

  const buffer = await read(okResponse, signal);
  assert.equal(buffer.toString('utf8'), 'hello world');

  // Exceeding limit throws PlaybackError and cancels body
  let canceled = false;
  const oversizedResponse = {
    ok: true,
    body: {
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(10);
        yield Buffer.alloc(10);
      },
      cancel: async () => {
        canceled = true;
      },
    },
  };

  await assert.rejects(
    read(oversizedResponse, signal, 15),
    err => err instanceof PlaybackError && err.message.includes('exceeds the supported size'),
  );
  assert.equal(canceled, true);

  // Aborted signal throws when reading stream
  const controller = new AbortController();
  controller.abort();
  const abortedResponse = {
    ok: true,
    body: createStream(['chunk1', 'chunk2']),
  };

  await assert.rejects(read(abortedResponse, controller.signal), err => err.name === 'AbortError');
});

test('pipe streams PGS chunks progressively with a 300s idle timeout and caches completed output', async () => {
  const { pipe, clear, transfer } = SubtitleResources;
  const streamedOptions = [];
  const plex = {
    av1: {
      ffmpeg: 'ffmpeg',
      input: async (source, signal, fn) => fn('http://127.0.0.1:12345/cap'),
      stream: async (binary, args, signal, onChunk, options) => {
        streamedOptions.push(options);
        onChunk(Buffer.from('PG-CHUNK-1'));
        onChunk(Buffer.from('PG-CHUNK-2'));
      },
    },
  };
  const media = {
    sourceKey: '["https://plex.example","1","10","/library/parts/10/file.mkv",100,60,"1"]',
    principal: 'plex-user-1',
    captionVersion: '11111111-2222-3333-4444-555555555555',
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '23', index: 4, delivery: 'pgs', available: true, external: false } },
    source: { Media: [{ Part: [{ Stream: [{ id: 23, index: 4, streamType: 3, codec: 'pgs' }] }] }] },
  };
  const written = [];
  let statusCode = 0;
  const res = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead(code) {
      statusCode = code;
      this.headersSent = true;
    },
    write(chunk) {
      written.push(Buffer.from(chunk));
    },
    end(chunk) {
      if (chunk) written.push(Buffer.from(chunk));
      this.writableEnded = true;
    },
    on() {},
    off() {},
  };
  await pipe(plex.av1, media, { method: 'GET' }, res, new AbortController().signal);
  assert.equal(statusCode, 200);
  assert.equal(Buffer.concat(written).toString('utf8'), 'PG-CHUNK-1PG-CHUNK-2');
  assert.equal(streamedOptions.length, 1);
  assert.equal(streamedOptions[0].idleTimeout, 300000);

  // Quality/stream replacement with the same source and subtitle track preserves captionVersion and cached bytes
  const replacement = {
    sourceKey: media.sourceKey,
    principal: media.principal,
    captionVersion: '99999999-8888-7777-6666-555555555555',
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '23', index: 4, delivery: 'pgs', available: true, external: false } },
    source: media.source,
  };
  assert.equal(transfer(media, replacement), true);
  assert.equal(replacement.captionVersion, '11111111-2222-3333-4444-555555555555');
  assert.equal(media.subtitleAbort, undefined);
  clear(media);

  const cachedWritten = [];
  const cachedRes = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead() {
      this.headersSent = true;
    },
    write(chunk) {
      cachedWritten.push(Buffer.from(chunk));
    },
    end(chunk) {
      if (chunk) cachedWritten.push(Buffer.from(chunk));
      this.writableEnded = true;
    },
    on() {},
    off() {},
  };
  await pipe(plex.av1, replacement, { method: 'GET' }, cachedRes, new AbortController().signal);
  assert.equal(Buffer.concat(cachedWritten).toString('utf8'), 'PG-CHUNK-1PG-CHUNK-2');
  assert.equal(streamedOptions.length, 1);
  clear(replacement);

  const { EventEmitter } = require('node:events');
  const slowMedia = windowMedia(),
    slowResponse = new EventEmitter();
  let writes = 0,
    streamSignal;
  Object.assign(slowResponse, {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writeHead() {
      this.headersSent = true;
    },
    write() {
      writes++;
      return false;
    },
    end() {
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
      this.emit('close');
    },
  });
  plex.av1.stream = async (binary, args, signal, onChunk) => {
    streamSignal = signal;
    onChunk(Buffer.alloc(65536));
    onChunk(Buffer.alloc(65536));
    await new Promise((resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  };
  const slow = pipe(plex.av1, slowMedia, { method: 'GET' }, slowResponse, new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 1, 'slow response waits for drain');
  const job = slowMedia.subtitleJob;
  slowResponse.destroy();
  await slow;
  await Promise.all([job.promise.catch(() => {}), new Promise(resolve => setTimeout(resolve, 1550))]);
  assert.equal(streamSignal.aborted, true, 'last disconnected consumer cancels extraction');
  assert.equal(slowMedia.subtitleJob, undefined);
  clear(slowMedia);
});

test('window retrieves bounded subtitle intervals, counts cues, and caches results', async () => {
  const { window, clear, transfer } = SubtitleResources;
  const ffmpegRuns = [];

  // Create a valid dummy PGS display set: PCS (0x16) + END (0x80)
  const pcs = Buffer.alloc(13 + 4);
  pcs[0] = 0x50;
  pcs[1] = 0x47; // 'PG'
  pcs.writeUInt32BE(90000 * 10, 2); // PTS: 10s
  pcs.writeUInt32BE(90000 * 10, 6); // DTS: 10s
  pcs[10] = 0x16; // PCS
  pcs.writeUInt16BE(4, 11); // size: 4

  const end = Buffer.alloc(13);
  end[0] = 0x50;
  end[1] = 0x47;
  end.writeUInt32BE(90000 * 10, 2);
  end.writeUInt32BE(90000 * 10, 6);
  end[10] = 0x80; // END
  end.writeUInt16BE(0, 11);

  const mockSupData = Buffer.concat([pcs, end]);

  const plex = {
    av1: {
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
      input: async (source, signal, fn) => fn('http://127.0.0.1:12345/source'),
      run: async (binary, args, signal, timeout, maxOutput, diagnostic, options) => {
        if (binary === 'ffprobe' && args.includes('compact=nokey=1'))
          return Buffer.from('packet|4|10.000000|10\nstream|4|hdmv_pgs_subtitle\n');
        if (binary === 'ffprobe')
          return Buffer.from(
            JSON.stringify({
              format: { start_time: '0' },
              streams: [{ index: 4, codec_name: 'hdmv_pgs_subtitle' }],
              packets: [{ stream_index: 4, pts_time: '10', size: '10' }],
            }),
          );
        ffmpegRuns.push(args);
        options?.outputComplete(mockSupData);
        return mockSupData;
      },
    },
  };

  const media = {
    sourceKey: '["https://plex.example","1","10","/library/parts/10/file.mkv",100,60,"1"]',
    principal: 'plex-user-1',
    captionVersion: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '23', index: 4, delivery: 'pgs', available: true, external: false } },
    source: { Media: [{ Part: [{ Stream: [{ id: 23, index: 4, streamType: 3, codec: 'pgs' }] }] }] },
  };

  // 1. Initial window request at 10s (atMs: 10000, beforeMs: 5000, afterMs: 20000)
  const result = await window(plex.av1, media, { atMs: 10000, beforeMs: 5000, afterMs: 20000 });
  assert.equal(result.format, 'pgs');
  assert.equal(result.startMs, 5000); // 10s - 5s
  assert.equal(result.endMs, 30000); // 5s + (5s + 20s)
  assert.equal(result.cues, 1);
  assert.equal(result.data.length, mockSupData.length);
  assert.equal(ffmpegRuns.length, 1);

  // Verify FFmpeg args included -ss, -t, and -copyts
  const runArgs = ffmpegRuns[0];
  const ssIdx = runArgs.indexOf('-ss');
  assert.ok(ssIdx >= 0);
  assert.equal(runArgs[ssIdx + 1], '5');
  assert.equal(runArgs[runArgs.indexOf('-frames:s') + 1], '1');
  assert.equal(runArgs.includes('-copyts'), true);
  assert.equal(result.data.readUInt32BE(2), 90000 * 10);

  // 2. Repeat request within the same interval uses windowCache without running FFmpeg
  const cachedResult = await window(plex.av1, media, { atMs: 10000, beforeMs: 5000, afterMs: 20000 });
  assert.equal(cachedResult.data, result.data);
  assert.equal(ffmpegRuns.length, 1); // No new run!

  // 3. Request contained inside existing coverage also uses windowCache with superset bounds
  const innerResult = await window(plex.av1, media, { atMs: 12000, beforeMs: 2000, afterMs: 5000 });
  assert.equal(innerResult.data, result.data);
  assert.equal(innerResult.startMs, 5000); // returns superset startMs
  assert.equal(innerResult.endMs, 30000); // returns superset endMs
  assert.equal(ffmpegRuns.length, 1); // Still 1

  // 3b. Request with explicit beforeMs: 0 is honored and not coerced to 15000
  const zeroBefore = await window(plex.av1, media, { atMs: 40000, beforeMs: 0, afterMs: 20000 });
  assert.equal(zeroBefore.startMs, 40000);
  assert.equal(zeroBefore.endMs, 60000);
  assert.equal(ffmpegRuns.length, 2);
  const zeroArgs = ffmpegRuns[1];
  const ssZero = zeroArgs.indexOf('-ss');
  assert.equal(zeroArgs[ssZero + 1], '40'); // at 40s - 0s = 40s (not 25s!)

  // 4. Quality transfer preserves windowCache, but rejects mismatched track IDs
  const replacement = {
    sourceKey: media.sourceKey,
    principal: media.principal,
    captionVersion: 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee',
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '23', index: 4, delivery: 'pgs', available: true, external: false } },
    source: media.source,
  };
  assert.equal(transfer(media, replacement), true);
  assert.ok(replacement.windowCache instanceof Map);
  assert.ok(replacement.windowCache.size > 0);
  const differentTrack = {
    sourceKey: media.sourceKey,
    principal: media.principal,
    captionVersion: '12345678-bbbb-cccc-dddd-eeeeeeeeeeee',
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '99', index: 8, delivery: 'pgs', available: true } },
    source: media.source,
  };
  assert.equal(transfer(media, differentTrack), false);
  assert.equal(differentTrack.windowCache, undefined);
  assert.equal(differentTrack.subtitleAbort.signal.aborted, false);

  // 5. Clear cleans up windowCache
  clear(replacement);
  assert.equal(replacement.windowCache.size, 0);

  // 6. ASS subtitle windowing: extracts -f ass and counts Dialogue lines
  const assText =
    '[Script Info]\nTitle: Test\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:10.00,0:00:15.00,Default,,0,0,0,,Line 1\nDialogue: 0,0:00:16.00,0:00:20.00,Default,,0,0,0,,Line 2\n';
  const mockAssData = Buffer.from(assText, 'utf8');
  const assMedia = {
    sourceKey: '["https://plex.example","1","10","/library/parts/10/file.mkv",100,60,"1"]',
    principal: 'plex-user-1',
    captionVersion: '22222222-bbbb-cccc-dddd-eeeeeeeeeeee',
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '24', index: 5, delivery: 'ass', available: true, external: false } },
    source: { Media: [{ Part: [{ Stream: [{ id: 24, index: 5, streamType: 3, codec: 'ass' }] }] }] },
  };
  plex.av1.run = async (binary, args) => {
    ffmpegRuns.push(args);
    return mockAssData;
  };
  const assResult = await window(plex.av1, assMedia, { atMs: 10000, beforeMs: 5000, afterMs: 20000 });
  assert.equal(assResult.format, 'ass');
  assert.equal(assResult.cues, 2);
  const assRunArgs = ffmpegRuns[ffmpegRuns.length - 1];
  const fIdxAss = assRunArgs.indexOf('-f');
  assert.ok(fIdxAss >= 0);
  assert.equal(assRunArgs[fIdxAss + 1], 'ass');

  // 7. VobSub subtitle windowing: extracts -f matroska and detects content
  const mockVobsubData = Buffer.alloc(600, 0x11);
  const vobsubMedia = {
    sourceKey: '["https://plex.example","1","10","/library/parts/10/file.mkv",100,60,"1"]',
    principal: 'plex-user-1',
    captionVersion: '33333333-bbbb-cccc-dddd-eeeeeeeeeeee',
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '25', index: 6, delivery: 'vobsub', available: true, external: false } },
    source: { Media: [{ Part: [{ Stream: [{ id: 25, index: 6, streamType: 3, codec: 'vobsub' }] }] }] },
  };
  plex.av1.run = async (binary, args) => {
    ffmpegRuns.push(args);
    return mockVobsubData;
  };
  const vobsubResult = await window(plex.av1, vobsubMedia, { atMs: 10000, beforeMs: 5000, afterMs: 20000 });
  assert.equal(vobsubResult.format, 'vobsub');
  assert.equal(vobsubResult.cues, 1);
  const vobsubRunArgs = ffmpegRuns[ffmpegRuns.length - 1];
  const fIdxVobsub = vobsubRunArgs.indexOf('-f');
  assert.ok(fIdxVobsub >= 0);
  assert.equal(vobsubRunArgs[fIdxVobsub + 1], 'matroska');
});

test('uburoomSubtitles drops late window responses after track switch or authorization reset', async () => {
  const { uburoomSubtitles } = require('../web/watch-subtitles');
  const statusEvents = [],
    appends = [],
    destroyed = [];
  const mockVideo = {
    currentTime: 10,
    addTextTrack: () => ({ mode: 'disabled' }),
    textTracks: { addEventListener: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const originalFetch = global.fetch;
  const { subtitleRenderers } = require('../web/subtitle-renderers.js');
  const originalCreate = subtitleRenderers.create;
  try {
    Object.assign(subtitleRenderers, {
      create: async () => ({
        offset: () => {},
        append: async bytes => appends.push(bytes),
        destroy: () => destroyed.push(true),
      }),
    });
    const delayed = [];
    global.fetch = async url => {
      if (url.endsWith('/subtitle-manifest') || url.endsWith('/subtitle-next'))
        return new Response(JSON.stringify({ format: 'pgs', data: url + '/data', window: url + '/window', fonts: [] }));
      return new Promise(resolve => delayed.push({ url, resolve }));
    };
    const subs = new uburoomSubtitles(mockVideo, status => statusEvents.push(status));
    subs.update({ subtitleUrl: 'https://example.com/subtitle-manifest' });
    await new Promise(resolve => setImmediate(resolve));
    const count = appends.length;
    mockVideo.currentTime = 100;
    subs.onTimeChange();
    await new Promise(resolve => setImmediate(resolve));
    subs.update({ subtitleUrl: 'https://example.com/subtitle-next' });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(delayed.length >= 2);
    delayed[0].resolve(windowResponse(pgsAt(100), 85000, 160000));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(appends.length, count, 'successful response arriving after track switch is never appended');
    subs.update({ tracks: { subtitleError: 'Viewing access expired.' } });
    delayed[1].resolve(windowResponse(pgsAt(100), 85000, 160000));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(appends.length, count, 'successful response arriving after authorization reset is never appended');
    assert.ok(destroyed.length >= 2);
    assert.equal(statusEvents.at(-1).error, true);
    assert.match(statusEvents.at(-1).message, /access expired/);
    subs.destroy();
  } finally {
    global.fetch = originalFetch;
    subtitleRenderers.create = originalCreate;
  }
});

function pgsAt(seconds = 0) {
  const data = Buffer.from(require('../scripts/lib/subtitle-fixtures').pgs());
  for (let offset = 0; offset < data.length; offset += 13 + data.readUInt16BE(offset + 11))
    data.writeUInt32BE(data.readUInt32BE(offset + 2) + seconds * 90000, offset + 2);
  return data;
}
function windowMedia() {
  return {
    sourceKey: 'generated',
    principal: 'fixture',
    sourceStart: 'http://fixture.invalid/media',
    captionVersion: 'version-a',
    subtitleOrigin: 0,
    subtitleAbort: new AbortController(),
    selection: { subtitle: { id: '23', index: 1, delivery: 'pgs', available: true } },
    source: { Media: [{ Part: [{ Stream: [{ id: 23 }] }] }] },
  };
}
function windowResponse(data, startMs, endMs) {
  return new Response(data, {
    headers: {
      'x-subtitle-start-ms': String(startMs),
      'x-subtitle-end-ms': String(endMs),
      'x-subtitle-cues': data.length ? '2' : '0',
    },
  });
}

test('PGS overlap and backward seeks preserve a bounded chronological parser index', async () => {
  const { uburoomSubtitleWindows } = require('../web/watch-subtitles');
  const fs = require('node:fs'),
    path = require('node:path'),
    { pathToFileURL } = require('node:url');
  const wasm = await import(pathToFileURL(path.resolve(__dirname, '../node_modules/libbitsub/pkg/libbitsub.js')).href);
  wasm.initSync({
    module: fs.readFileSync(path.resolve(__dirname, '../node_modules/libbitsub/pkg/libbitsub_bg.wasm')),
  });
  const finish = async pending => {
    if (pending?.promise) await pending.promise;
    await new Promise(resolve => setImmediate(resolve));
  };
  const parser = new wasm.PgsParser(),
    requests = [],
    errors = [];
  let appends = 0;
  const renderer = {
    reset: async () => parser.reset(),
    append: async bytes => {
      appends++;
      return parser.feed(bytes);
    },
    flush: async () => parser.finishFeed(),
  };
  const originalFetch = global.fetch;
  global.fetch = (url, { signal }) => new Promise(resolve => requests.push({ url, signal, resolve }));
  const scheduler = new uburoomSubtitleWindows(
    renderer,
    '/window',
    () => {},
    undefined,
    (error, failed) => errors.push({ error, failed }),
  );
  try {
    scheduler.check(10);
    const first = scheduler.fetching;
    requests[0].resolve(windowResponse(Buffer.concat([pgsAt(), pgsAt(50)]), 0, 60000));
    await finish(first);
    assert.equal(parser.count, 4);
    scheduler.check(45);
    const prefetch = scheduler.fetching;
    scheduler.check(45.25);
    assert.equal(requests[1].signal.aborted, false, 'ordinary playback preserves prefetch');
    requests[1].resolve(windowResponse(Buffer.concat([pgsAt(50), pgsAt(100)]), 45000, 135000));
    await finish(prefetch);
    const overlap = [...parser.getTimestamps()];
    scheduler.check(500);
    const obsolete = scheduler.fetching;
    scheduler.check(1000);
    const latest = scheduler.fetching;
    assert.equal(requests[2].signal.aborted, true);
    requests[3].resolve(windowResponse(pgsAt(1000), 985000, 1060000));
    await finish(latest);
    requests[2].resolve(windowResponse(pgsAt(500), 485000, 560000));
    await finish(obsolete);
    const late = [...parser.getTimestamps()];
    scheduler.check(400);
    const backward = scheduler.fetching;
    requests.at(-1).resolve(windowResponse(pgsAt(400), 385000, 460000));
    await finish(backward);
    assert.deepEqual(
      { overlap, late, backward: [...parser.getTimestamps()] },
      { overlap: [1000, 5000, 51000, 55000, 101000, 105000], late: [1001000, 1005000], backward: [401000, 405000] },
    );
    for (let i = 1; i <= 5; i++) {
      const at = 1000000 + i * 60000;
      scheduler.fetch(at);
      const pending = scheduler.fetching;
      requests.at(-1).resolve(windowResponse(pgsAt(at / 1000), at - 15000, at + 60000));
      await finish(pending);
    }
    assert.ok(scheduler.items.length <= 3);
    assert.ok(parser.count <= 6);
    scheduler.check(2000);
    const destroyed = scheduler.fetching,
      count = appends;
    scheduler.destroy();
    requests.at(-1).resolve(windowResponse(pgsAt(2000), 1985000, 2060000));
    await finish(destroyed);
    assert.equal(appends, count);
    assert.deepEqual(errors, []);
  } finally {
    scheduler.destroy();
    parser.free();
    global.fetch = originalFetch;
  }
});

test('PGS window deadlines back off even while paused and offer burn-in after three stalls', async t => {
  const { uburoomSubtitleWindows } = require('../web/watch-subtitles');
  const errors = [];
  const scheduler = new uburoomSubtitleWindows(
    {},
    '/window',
    () => {},
    undefined,
    (error, failed) => errors.push({ error, failed }),
  );
  t.after(() => scheduler.destroy());
  let deadline,
    now = 0,
    attempts = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', () => (deadline = new AbortController()).signal);
  t.mock.method(global, 'fetch', async (_, { signal }) => {
    if (++attempts === 1)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    // A body interrupted after valid headers also consumes a retry.
    return windowResponse(
      new ReadableStream({
        start(stream) {
          stream.enqueue(pgsAt(10));
          signal.addEventListener('abort', () => stream.error(signal.reason));
        },
      }),
      0,
      60000,
    );
  });
  scheduler.check(10);
  for (const delay of [1000, 2000, 10000]) {
    await new Promise(resolve => setImmediate(resolve));
    if (attempts > 1) assert.ok(scheduler.resourceUsage().fetchingBytes > 0, 'partial body held before deadline');
    deadline.abort(new DOMException('Deadline', 'TimeoutError'));
    await scheduler.fetching.promise;
    assert.equal(scheduler.failures, attempts);
    assert.equal(scheduler.resourceUsage().fetchingBytes, 0);
    scheduler.check(10);
    assert.equal(scheduler.fetching, null);
    now += delay;
    t.mock.timers.tick(delay);
  }
  assert.equal(attempts, 3);
  assert.deepEqual(
    errors.map(e => e.failed),
    [false, false, true],
  );
  assert.equal(errors.at(-1).error.burnFallback, true);
  assert.match(errors.at(-1).error.message, /timed out/i);
  assert.equal(scheduler.synced(10), false);
});

test('quiet windows succeed, malformed bytes fail, transient failures recover, and authorization denial stays terminal', async () => {
  const { uburoomSubtitleWindows } = require('../web/watch-subtitles');
  const old = global.fetch;
  const errors = [],
    renderer = { reset: async () => {}, append: async () => {}, flush: async () => {} };
  const scheduler = new uburoomSubtitleWindows(
    renderer,
    '/window',
    () => {},
    undefined,
    (error, failed) => errors.push({ error, failed }),
  );
  try {
    global.fetch = async () => windowResponse(new Uint8Array(0), 0, 60000);
    scheduler.check(10);
    await scheduler.fetching.promise;
    assert.equal(scheduler.synced(10), true);
    global.fetch = async () =>
      new Response(JSON.stringify({ error: 'Fixture demux failure. Try burn-in.' }), { status: 503 });
    scheduler.check(100);
    await scheduler.fetching.promise;
    assert.equal(errors.at(-1).failed, false);
    assert.equal(scheduler.synced(100), false);
    global.fetch = async () => windowResponse(pgsAt(100), 85000, 160000);
    scheduler.retry();
    await scheduler.fetching.promise;
    assert.equal(scheduler.synced(100), true);
    assert.equal(scheduler.error, null);
    global.fetch = async () => windowResponse(new Uint8Array([1, 2, 3]), 185000, 260000);
    scheduler.check(200);
    await scheduler.fetching.promise;
    assert.match(scheduler.error.message, /Invalid PGS/);
    global.fetch = async () =>
      new Response(new Uint8Array(0), {
        headers: { 'x-subtitle-start-ms': '185000', 'x-subtitle-end-ms': '260000', 'x-subtitle-cues': '2' },
      });
    scheduler.retry();
    await scheduler.fetching.promise;
    assert.match(scheduler.error.message, /no usable data/);
    global.fetch = async () => new Response(JSON.stringify({ error: 'Subtitle access expired.' }), { status: 403 });
    scheduler.retry();
    await scheduler.fetching.promise;
    assert.equal(errors.at(-1).failed, true);
    let requests = 0;
    global.fetch = async () => {
      requests++;
      throw Error('must not retry');
    };
    scheduler.check(300);
    scheduler.retry();
    assert.equal(requests, 0);
  } finally {
    scheduler.destroy();
    global.fetch = old;
  }
});

test('shared window jobs isolate caller cancellation, reject obsolete selection, and release capacity after failure', async () => {
  const media = windowMedia();
  let runs = 0,
    release,
    jobSignal;
  const plex = {
    av1: {
      ffmpeg: 'fixture',
      ffprobe: 'ffprobe',
      input: async (source, signal, action) => action('http://fixture.invalid/cap'),
      run: async (binary, args, signal, timeout, limit, diagnostic, options) => {
        if (binary === 'ffprobe')
          return Buffer.from('packet|1|1.000000|195\npacket|1|5.000000|17\nstream|1|hdmv_pgs_subtitle\n');
        runs++;
        jobSignal = signal;
        return new Promise((resolve, reject) => {
          release = data => {
            options?.outputComplete(data);
            resolve(data);
          };
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    },
  };
  const assets = [];
  plex.request = async () => new Response('[Events]');
  plex.av1.stream = async (binary, args, signal, onChunk) => onChunk(pgsAt());
  const response = {
    headersSent: false,
    writeHead() {
      this.headersSent = true;
    },
    write() {
      return true;
    },
    end() {},
    on() {},
    off() {},
  };
  await SubtitleResources.pipe(plex.av1, media, { method: 'GET' }, response, new AbortController().signal);
  const a = new AbortController(),
    b = new AbortController();
  try {
    const first = SubtitleResources.window(plex.av1, media, { signal: a.signal });
    const second = SubtitleResources.window(plex.av1, media, { signal: b.signal });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runs, 1);
    for (let i = 0; i < 8; i++) {
      const asset = windowMedia();
      asset.sourceKey = 'generated-' + i;
      asset.selection.subtitle.delivery = 'ass';
      asset.selection.subtitle.external = true;
      asset.selection.subtitle.resources = { data: '/library/streams/23.ass' };
      asset.provider = plex;
      assets.push(asset);
      await SubtitleResources.load(plex.av1, asset, new AbortController().signal);
    }
    assert.equal(media.subtitleAssets, undefined, 'cache pressure evicts the old completed resource');
    assert.equal(jobSignal.aborted, false, 'evicting cache must not invalidate coalesced authorized work');
    a.abort();
    await assert.rejects(first);
    assert.equal(jobSignal.aborted, false);
    release(pgsAt());
    const result = await second;
    assert.equal(result.cues, 2);
    const c = new AbortController(),
      cancelled = SubtitleResources.window(plex.av1, media, { atMs: 100000, signal: c.signal });
    await new Promise(resolve => setImmediate(resolve));
    c.abort();
    await assert.rejects(cancelled);
    await new Promise(resolve => setTimeout(resolve, 1600));
    assert.equal(jobSignal.aborted, true);
    assert.equal(media.windowJobs.size, 0);
    const stale = SubtitleResources.window(plex.av1, media, { atMs: 200000 });
    await new Promise(resolve => setImmediate(resolve));
    media.captionVersion = 'version-b';
    release(pgsAt());
    await assert.rejects(stale, /selection changed/);
    plex.av1.run = async () => {
      throw new Error('demux failed');
    };
    await assert.rejects(SubtitleResources.window(plex.av1, media, { atMs: 300000 }), /failed/);
    assert.equal(media.windowJobs.size, 0);
    plex.av1.run = async () => Buffer.from('packet|0|0.000000|100\nstream|1|hdmv_pgs_subtitle\n');
    assert.equal((await SubtitleResources.window(plex.av1, media, { atMs: 300000 })).cues, 0);
    assert.equal(media.windowJobs.size, 0);
  } finally {
    SubtitleResources.clear(media);
    for (const asset of assets) SubtitleResources.clear(asset);
  }
});

test('retained window buffers participate in aggregate server cache eviction', async () => {
  const buffer = Buffer.alloc(16 * 1024 * 1024),
    media = [];
  const plex = {
    av1: {
      ffmpeg: 'fixture',
      input: async (source, signal, action) => action('http://fixture.invalid/cap'),
      run: async () => buffer,
    },
    request: async () => new Response(Buffer.alloc(1024 * 1024)),
  };
  const asset = windowMedia();
  asset.selection.subtitle.delivery = 'ass';
  asset.selection.subtitle.external = true;
  asset.selection.subtitle.resources = { data: '/library/streams/23.ass' };
  asset.provider = plex;
  try {
    for (let i = 0; i < 6; i++) {
      const item = windowMedia();
      item.sourceKey = 'generated-' + i;
      item.selection.subtitle.delivery = 'ass';
      media.push(item);
      await SubtitleResources.window(plex.av1, item);
    }
    assert.equal(media[0].windowCache.size, 1);
    await SubtitleResources.load(plex.av1, asset, new AbortController().signal);
    assert.equal(
      media[0].windowCache.size,
      0,
      'full resource must evict retained window bytes at the shared 96MiB limit',
    );
    assert.ok(
      media.reduce(
        (sum, item) => sum + [...item.windowCache.values()].reduce((n, entry) => n + entry.data.length, 0),
        0,
      ) +
        asset.subtitleAssets.get('data').length <=
        96 * 1024 * 1024,
    );
  } finally {
    for (const item of [...media, asset]) SubtitleResources.clear(item);
  }
});

test('browser aggregate budget charges retained input, parser data and replay transfers together', async () => {
  const { uburoomSubtitleWindows } = require('../web/watch-subtitles'),
    previous = global.fetch;
  const unit = pgsAt();
  const padding = Buffer.alloc(13 + 1282);
  padding.write('PG');
  padding.writeUInt32BE(90000, 2);
  padding[10] = 0x14;
  padding.writeUInt16BE(1282, 11);
  const large = Buffer.concat([unit, ...Array(1600).fill(padding)]);
  let scheduler,
    peak = 0;
  const renderer = {
    reset: async () => {},
    flush: async () => {},
    append: async () => {
      const usage = scheduler.resourceUsage();
      peak = Math.max(peak, usage.totalBytes);
      assert.ok(usage.parserBytes > 0);
      assert.ok(usage.replayBytes > 0);
      assert.ok(usage.transferBytes > 0);
      assert.ok(usage.totalBytes <= usage.limitBytes);
    },
  };
  scheduler = new uburoomSubtitleWindows(renderer, '/window', () => {});
  try {
    global.fetch = async url => {
      const at = Number(new URL(url, 'http://fixture').searchParams.get('atMs'));
      return windowResponse(large, Math.max(0, at - 15000), at + 60000);
    };
    scheduler.check(1.5);
    await scheduler.fetching.promise;
    assert.equal(scheduler.error, null);
    const first = scheduler.resourceUsage();
    assert.equal(first.retainedBytes, large.length);
    assert.equal(first.parserBytes, large.length);
    assert.equal(first.totalBytes, 2 * large.length);
    scheduler.fetch(100000);
    await scheduler.fetching.promise;
    assert.equal(scheduler.error, null);
    assert.ok(peak <= scheduler.resourceUsage().limitBytes);
    assert.ok(scheduler.resourceUsage().totalBytes <= scheduler.resourceUsage().limitBytes);
    // Incoming bytes alone fit the former 16MiB input cap, but cannot fit with
    // the retained window, parser copy, assembly, and transfer reservations.
    const over = Buffer.concat(Array(5).fill(large));
    global.fetch = async () => windowResponse(over, 185000, 260000);
    scheduler.fetch(200000);
    await scheduler.fetching.promise;
    assert.match(scheduler.error.message, /cache limit/);
    assert.ok(scheduler.resourceUsage().totalBytes <= scheduler.resourceUsage().limitBytes);
  } finally {
    scheduler.destroy();
    global.fetch = previous;
  }
});

test('text windows stop at the inspected cues instead of demuxing to the next caption after the window', async () => {
  const media = { ...windowMedia(), captionVersion: 'text-a' };
  media.selection = { subtitle: { id: '23', index: 1, delivery: 'cues', available: true } };
  const clock = seconds =>
    `00:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.000`;
  const vtt = seconds => `${clock(seconds)} --> ${clock(seconds + 1)}
line ${seconds}

`;
  let captions = [3, 8, 20],
    emitted = [8, 20];
  const probes = [],
    ffmpegRuns = [];
  const plex = {
    av1: {
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
      input: async (source, signal, action) => action('http://fixture.invalid/cap'),
      run: async (binary, args, signal, timeout, limit, diagnostic, options) => {
        if (binary === 'ffprobe') {
          probes.push(args[args.indexOf('-read_intervals') + 1]);
          return Buffer.from(
            [
              'packet|0|2.000000|900000',
              ...captions.map(at => 'packet|1|' + at + '.000000|20'),
              'packet|0|29.900000|900000',
              'stream|0|hevc',
              'stream|1|subrip',
            ].join('\r\n'),
          );
        }
        ffmpegRuns.push(args);
        // Like FFmpeg with an output -to on a sparse stream: after the window's last cue
        // it keeps reading until the next caption, here past the tool budget.
        const chunks = [];
        for (const at of emitted) {
          chunks.push(Buffer.from(vtt(at)));
          if (options?.outputComplete?.(chunks.at(-1))) return Buffer.concat(chunks);
        }
        if (options?.natural) return Buffer.concat(chunks);
        throw new PlaybackError('FFmpeg timed out.');
      },
    },
  };
  try {
    const result = await SubtitleResources.window(plex.av1, media, { atMs: 10000, beforeMs: 5000, afterMs: 20000 });
    assert.equal(probes.at(-1), '5%30', 'inspection reads every stream for exactly the window');
    assert.equal(result.cues, 2);
    assert.deepEqual(
      JSON.parse(result.data.toString()).map(cue => cue.start),
      [8, 20],
    );
    assert.ok(ffmpegRuns[0].includes('-flush_packets'), 'cues reach the stop check as FFmpeg writes them');

    captions = [];
    const quiet = await SubtitleResources.window(plex.av1, media, { atMs: 40000, beforeMs: 5000, afterMs: 20000 });
    assert.equal(quiet.cues, 0);
    assert.equal(ffmpegRuns.length, 1, 'an inspected window without captions is quiet coverage without FFmpeg');

    captions = [68, 72];
    emitted = [68];
    plex.av1.run = (
      run => (binary, args, signal, timeout, limit, diagnostic, options) =>
        run(binary, args, signal, timeout, limit, diagnostic, { ...options, natural: true })
    )(plex.av1.run);
    const cached = media.windowCache.size;
    await assert.rejects(
      SubtitleResources.window(plex.av1, media, { atMs: 70000, beforeMs: 5000, afterMs: 20000 }),
      /did not match the inspected cues/,
    );
    assert.equal(media.windowCache.size, cached, 'a window missing an inspected cue is not cached as coverage');
  } finally {
    SubtitleResources.clear(media);
  }
});

const assHeader = require('../scripts/lib/subtitle-fixtures').ass().toString().split('Dialogue:')[0];

test('fresh ASS checks bypass cached and pending windows and stitch only their own verified predecessor', async t => {
  const windows = new BurnWindows(() => 1024 * 1024);
  t.after(() => windows.close());
  const signal = AbortSignal.timeout(2000);
  const key = { source: {}, group: {}, origin: 0, index: 3, start: 30, end: 36, lookback: 15 };
  const next = { ...key, start: 36, end: 42 };
  const overlap = 'Dialogue: 2,0:00:29.00,0:00:37.00,Default,,0,0,0,,Across\n';
  const second = 'Dialogue: 1,0:00:36.00,0:00:39.00,Default,,0,0,0,,Second\n';
  const read = (which, data, fresh) =>
    windows.get(
      which,
      signal,
      async lead => {
        leads.push(lead);
        return Buffer.from(data);
      },
      () => true,
      false,
      fresh,
    );
  const leads = [];
  await read({ ...key, end: 42 }, assHeader + second);
  const job = windows.prepare(key, () => leads.push('speculation'));
  const first = await read(key, assHeader + overlap, {});
  assert.equal(job.controller.signal.aborted, true);
  await job.done;
  assert.equal(first.toString(), assHeader + overlap);
  assert.equal((await read(next, assHeader + second, { previous: first })).toString(), assHeader + overlap + second);
  await read(next, assHeader + second, {});
  await read(next, assHeader + second, { previous: Buffer.from('unsupported') });
  assert.deepEqual(leads, [15, 15, 0, 15, 0, 15]);
  windows.release(key.source);
  await read(key, assHeader + overlap, {});
  assert.deepEqual(await read(key, ''), first, 'a fresh result is available to subsequent ordinary callers');
  assert.equal(leads.length, 7);
});

test('ASS predictions are verified separately for each chunk, with exact boundary and carryover timing', () => {
  const first = 'Dialogue: 0,0:00:30.00,0:00:36.00,Default,,0,0,0,,First\n';
  const second = 'Dialogue: 0,0:00:36.00,0:00:39.01,Default,,0,0,0,,Second\n';
  const across = 'Dialogue: 1,0:00:17.00,0:00:36.01,Default,,0,0,0,,{\\an8}日本語, sign\n';
  const predicted = Buffer.from(assHeader + across + first + second);
  const check = (rows, at) => matchesAssChunk(predicted, Buffer.from(assHeader + rows), at, at + 6);
  assert.equal(check(across + first, 30), true);
  assert.equal(check(across + second, 36), true);
  assert.equal(check(across + first + second.replace('Second', 'wrong'), 30), true);
  assert.equal(check(across + first + second.replace('Second', 'wrong'), 36), false);
  assert.equal(check(across + first.replace('First', 'wrong') + second, 30), false);
  assert.equal(check(across + first.replace('First', 'wrong') + second, 36), true);
  for (const at of [30, 36]) {
    assert.equal(check(first + second, at), false, 'an earlier line still covers this chunk');
    assert.equal(check(across.replace('36.01', '36.02') + first + second, at), false);
  }
});

test('ASS verification compares exact header, layers, overrides and order, even at the same timestamp', () => {
  const a = 'Dialogue: 2,0:59:59.99,1:00:02.00,Default,,0,0,0,,{\\an8}Café\n';
  const b = a.replace('2,', '1,').replace('Café', 'Subtitle');
  const correct = assHeader + a + b;
  const verified = Buffer.from(correct);
  assert.equal(matchesAssChunk(Buffer.from(correct), verified, 3600, 3606), true);
  for (const mismatch of [
    assHeader + b + a,
    assHeader + a + a + b,
    correct.replace('Liberation Sans', 'Arial'),
    correct.replace('Dialogue: 2,', 'Dialogue: 3,'),
    correct.replace('\\an8', '\\an2'),
    correct.replace('Café', 'Cafe\u0301'),
    correct.replace('Café\n', 'Café\r\n'),
  ])
    assert.equal(matchesAssChunk(Buffer.from(mismatch), verified, 3600, 3606), false);
});

test('quiet ASS chunks require positive evidence of silence and reject malformed or injected records', () => {
  const future = 'Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,Next\n';
  const valid = Buffer.from(assHeader + future);
  const quiet = Buffer.alloc(0);
  assert.equal(matchesAssChunk(quiet, quiet, 0, 6), true);
  assert.equal(matchesAssChunk(valid, quiet, 0, 6), true);
  assert.equal(matchesAssChunk(quiet, valid, 0, 6), true);
  assert.equal(matchesAssChunk(quiet, valid, 0, 6.001), false);
  assert.equal(matchesAssChunk(valid, quiet, 6, 12), false);
  assert.equal(matchesAssChunk(valid, Buffer.from(assHeader.replace('640', '1280')), 0, 6), false);
  for (const data of [
    undefined,
    valid.subarray(0, -1),
    Buffer.from(future),
    Buffer.from(assHeader.replace('Layer, Start', 'Layer, End') + future),
    Buffer.from(assHeader.replace('PrimaryColour', 'MarginR') + future),
    Buffer.from(assHeader.replace('PlayResX:', 'Timer: 200\nPlayResX:') + future),
    Buffer.from(assHeader + '[Events]\n' + future),
    Buffer.from(assHeader + 'Comment: not an event\n' + future),
    Buffer.from(assHeader + future + 'Style: altered\n'),
    Buffer.from(assHeader + future.replace('Next', 'a\rDialogue: 1,0:00:01.00,0:00:02.00,Default,,0,0,0,,b')),
    Buffer.from(assHeader + future.replace('Next', 'a\0b')),
    Buffer.from(assHeader + future.replace('06.00', '66.00')),
    Buffer.from(assHeader + future.replace('07.00', '05.00')),
    Buffer.from(assHeader + future.replace('Default,,0,0,0,,', '')),
    Buffer.concat([valid.subarray(0, -1), Buffer.from([0xff, 10])]),
  ]) {
    assert.equal(matchesAssChunk(data, data, 0, 6), false);
    assert.equal(matchesAssChunk(valid, data, 0, 6), false);
  }
  for (const [start, end] of [
    [0, 0],
    [-1, 6],
    [NaN, 6],
    [0, Infinity],
  ])
    assert.equal(matchesAssChunk(quiet, quiet, start, end), false);
});

test('burn-in requires every complete event after centisecond rounding, including simultaneous layers', async () => {
  const metadata = [
    'packet|0|15.000000|900000',
    'packet|1|28.000000|2', // MP4 clear sample
    'packet|1|29.001000|24',
    'packet|1|31.005000|24',
    'packet|1|33.006000|24',
    'packet|1|33.009000|24',
    'stream|0|hevc|video',
    'stream|1|mov_text|subtitle',
  ];
  const cue = (at, text) => 'Dialogue: 0,0:00:' + at + ',0:00:35.00,Default,,0,0,0,,' + text + '\r\n';
  const first = cue('29.00', '1 ms') + cue('31.01', '5 ms') + cue('33.01', '6 ms');
  const final = Buffer.from(cue('33.01', '9 ms – 終'));
  const burn = (...chunks) => {
    const av1 = {
      ffprobe: 'ffprobe',
      ffmpeg: 'ffmpeg',
      async run(binary, args, signal, timeout, limit, diagnostic, options) {
        if (binary === 'ffprobe') return Buffer.from(metadata.join('\n'));
        const written = [];
        for (const chunk of chunks) {
          if (chunk instanceof Error) throw chunk;
          written.push(chunk);
          if (options.outputComplete(chunk)) break;
        }
        return Buffer.concat(written);
      },
    };
    return SubtitleResources.burnText(
      av1,
      'http://fixture.invalid/cap',
      1,
      0,
      30,
      30,
      15,
      new AbortController().signal,
    );
  };
  const head = Buffer.concat([Buffer.from(first), final.subarray(0, -4)]);
  await assert.rejects(burn(head), /did not match/, 'a partial last cue cannot complete the window');
  await assert.rejects(burn(Buffer.from(first + cue('34.00', 'wrong time'))), /did not match/);
  const result = await burn(head, final.subarray(-4), Buffer.from(cue('40.00', 'too late')));
  assert.equal(result.toString(), first + final.toString());
  await assert.rejects(
    burn(Object.assign(new Error('demux failed'), { exitFailure: true, encoderFailure: true })),
    error => error instanceof PlaybackError && !error.exitFailure && !error.encoderFailure,
    'subtitle failure cannot trigger a video route fallback',
  );
  metadata.splice(1, 5);
  await assert.rejects(burn(), /No media packets/, 'seek preroll alone cannot verify a quiet window');
  metadata.shift();
  await assert.rejects(
    burn(),
    error => /No media packets/.test(error.message) && !/Try burn-in/.test(error.message),
    'an empty inspection cannot authorize an uncaptioned picture',
  );
});

test('ASS packet pass waits for ordered video and every complete layer, in either pipe order', async () => {
  const header = Buffer.from(
    '#tb 0: 1/1000\n#media_type 0: video\n#tb 1: 1/1000\n#media_type 1: subtitle\n#codec_id 1: ass\n',
  );
  const frame = (stream, dts, pts = dts) => Buffer.from(stream + ', ' + dts + ', ' + pts + ', 40, 31, 0x1234abcd\n');
  const cue = (layer, text) => 'Dialogue: ' + layer + ',0:00:30.00,0:00:31.50,Default,,0,0,0,,' + text + '\r\n';
  const first = Buffer.from(cue(0, 'Outside') + cue(1, '字幕'));
  for (const textFirst of [true, false]) {
    const av1 = {
      ffmpeg: 'ffmpeg',
      async run(binary, args, signal, timeout, limit, diagnostic, { outputComplete, packetComplete }) {
        assert.equal(binary, 'ffmpeg');
        assert.ok(args.includes('framecrc'));
        assert.equal(packetComplete(header.subarray(0, -2)), false);
        assert.equal(packetComplete(header.subarray(-2)), false);
        assert.equal(outputComplete(first.subarray(0, -4)), false, 'the last line is incomplete');
        if (textFirst) assert.equal(outputComplete(first.subarray(-4)), false);
        assert.equal(packetComplete(frame(1, 30001)), false);
        assert.equal(packetComplete(frame(1, 30002)), false);
        assert.equal(packetComplete(frame(0, 30000)), false);
        assert.equal(packetComplete(frame(0, 59920, 60040)), false, 'a reordered picture alone cannot stop the read');
        assert.equal(packetComplete(frame(0, 60000)), textFirst);
        if (!textFirst) {
          let stopped = false;
          const ahead = Buffer.concat(Array(64).fill(frame(0, 61000)));
          assert.equal(
            packetComplete(ahead, () => (stopped = true)),
            false,
            'the ASS pipe has not drained yet',
          );
          assert.equal(stopped, true, 'the metadata read still stops at its limit');
          assert.equal(outputComplete(first.subarray(-4)), true, 'the final buffered layer verifies the window');
        }
        return first;
      },
    };
    const output = await SubtitleResources.burnText(av1, 'fixture', 3, 0, 30, 30, 15, AbortSignal.timeout(3000), {
      codec: 'ass',
    });
    assert.deepEqual(output, first);
  }
});

test('unverified or unsupported ASS packet passes use the independent inspection within the same budget', async () => {
  for (const mode of ['short', 'unsupported', 'missing', 'no-dts']) {
    const calls = [];
    let budget;
    const av1 = {
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
      async run(binary, args, signal, timeout, limit, diagnostic, options) {
        calls.push(binary);
        if (binary === 'ffprobe') {
          assert.equal(signal, budget);
          return Buffer.from('packet|0|30.000000|10\nstream|3|ass|subtitle\n');
        }
        budget = signal;
        if (mode === 'unsupported') throw Object.assign(new PlaybackError('Unsupported muxer'), { exitFailure: true });
        const header =
          '#tb 0: 1/1000\n#media_type 0: video\n#tb 1: 1/1000\n#media_type 1: subtitle\n#codec_id 1: ass\n';
        const frames = '0, 30000, 30000, 40, 31, 0x1234abcd\n';
        const missing = '1, 45000, 45000, 40, 31, 0x1234abcd\n0, 60000, 60000, 40, 31, 0x1234abcd\n';
        assert.equal(options.packetComplete(Buffer.from(header + frames + (mode === 'missing' ? missing : ''))), false);
        if (mode === 'no-dts') {
          options.packetComplete(Buffer.from('0, -9223372036854775808, 62000, 40, 31, 0x1234abcd\n'.repeat(65)));
          assert.fail('missing DTS cannot cause an unbounded scan');
        }
        return Buffer.alloc(0);
      },
    };
    const data = await SubtitleResources.burnText(av1, 'fixture', 3, 0, 30, 30, 15, AbortSignal.timeout(3000), {
      codec: 'ass',
    });
    assert.equal(data.length, 0);
    assert.deepEqual(calls, ['ffmpeg', 'ffprobe']);
  }
});

test('only completed native browser ASS with matching authority, clock and file stream can be burned', async t => {
  const { SubtitleResourceManager, cachedBurn } = SubtitleResources;
  const facts = {
    originSeconds: 0,
    format: { startTime: '0.000000' },
    streams: [{ index: 3, codec_name: 'ass', codec_type: 'subtitle' }],
    fontAttachments: [],
  };
  const store = new SubtitleResourceManager({ mediaFacts: { inspect: async () => facts } });
  t.after(() => store.close());
  const track = { id: 's', index: 2, codec: 'ass', delivery: 'ass', available: true };
  const browser = {
    provider: { pipeline: { subtitleResources: store } },
    principal: 'alice',
    shareKey: ['room', 1],
    sourceKey: 'film-v1',
    sourceStart: 'film',
    tracks: { subtitles: [track] },
    selection: { subtitle: track },
    lifecycleAbort: new AbortController(),
    subtitleAbort: new AbortController(),
  };
  const burn = { ...track, delivery: 'burn' };
  const source = {
    ...browser,
    start: browser.sourceStart,
    burn,
    selection: { subtitle: burn },
    lifecycleAbort: new AbortController(),
    subtitleAbort: new AbortController(),
  };
  const bytes = Buffer.from('[Events]\nDialogue: 1,0:00:08.00,0:00:12.00,Default,,0,0,0,,字幕\n');
  const av1 = {
    ffprobe: 'ffprobe',
    ffmpeg: 'ffmpeg',
    input: (resolve, signal, action) => action('fixture', {}),
    async run(binary, args) {
      assert.equal(binary, 'ffmpeg');
      assert.ok(args.includes('0:3'), 'provider index maps to the verified file stream');
      assert.equal(cachedBurn(source, 3, 0), undefined, 'no in-progress extraction');
      return bytes;
    },
  };
  await store.load(av1, browser);
  store.clear(browser);
  browser.lifecycleAbort.abort();
  assert.equal(cachedBurn(source, 3, 0), bytes);
  assert.equal(cachedBurn(source, 2, 0), undefined);
  assert.equal(cachedBurn(source, 3, 120), undefined);
  const cancelled = new AbortController();
  cancelled.abort();
  for (const change of [
    { principal: 'bob' },
    { provider: { ...browser.provider } },
    { shareKey: ['room', 2] },
    { sourceKey: 'film-v2' },
    { start: 'other' },
    { burn: { ...burn, id: 'other' } },
    { selection: { subtitle: { ...burn, external: true } } },
    { ingest: {} },
    { lifecycleAbort: cancelled },
    { subtitleAbort: cancelled },
  ])
    assert.equal(cachedBurn({ ...source, ...change }, 3, 0), undefined);
  store.reserve(store.totalBytes);
  assert.equal(cachedBurn(source, 3, 0), undefined, 'eviction releases burn eligibility too');
  browser.lifecycleAbort = new AbortController();
  facts.format.startTime = '120.000000';
  await store.load(av1, browser);
  assert.equal(cachedBurn(source, 3, 0), undefined, 'rebased browser timestamps are ineligible');
  assert.equal(store.stats().burnHits, 1, 'only the authorized lookup supplied bytes');
  assert.equal(store.stats().fullHits, 0, 'burn reads are separate from browser hits');
  assert.equal(store.stats().burnPrepared, 0, 'no background extraction');
});

function preparedAss(t, { sidecar, totalBytes } = {}) {
  const store = new SubtitleResources.SubtitleResourceManager({ totalBytes });
  t.after(() => store.close());
  const provider = { pipeline: { subtitleResources: store }, request: sidecar };
  const track = {
    available: true,
    id: 'sub',
    index: 2,
    codec: 'ass',
    delivery: 'burn',
    external: !!sidecar,
    resources: sidecar && { data: '/captions.ass' },
  };
  const source = () => ({
    provider,
    principal: 'alice',
    lifecycleAbort: new AbortController(),
    subtitleAbort: new AbortController(),
    sourceStart: 'film',
    start: 'film',
    sourceKey: 'film-v1',
    fileSize: 1024,
    tracks: { subtitles: [track] },
    selection: { subtitle: track },
    burn: track,
  });
  return { store, source, track };
}

test('a prepared ASS sidecar is reused only for its authorized provider, file and selected resource', async t => {
  const requests = [];
  const { store, source, track } = preparedAss(t, {
    sidecar: async file => {
      requests.push(file);
      return new Response('sidecar ' + requests.length);
    },
  });
  const read = media => SubtitleResources.externalBurn(media, AbortSignal.timeout(2000));
  const browser = { ...source(), selection: { subtitle: { ...track, delivery: 'ass' } } };
  const { assets } = await store.load({}, browser);
  store.clear(browser);
  browser.lifecycleAbort.abort();
  assert.equal(await read(source()), assets.get('data'), 'a matching replacement can immediately reuse the track');
  assert.equal(requests.length, 1);
  const other = { ...track, resources: { data: '/another.ass' } };
  const variant = () => ({ ...source(), selection: { subtitle: other }, burn: other });
  assert.equal((await read(variant())).toString(), 'sidecar 2');
  assert.equal((await read(variant())).toString(), 'sidecar 2');
  assert.equal((await read({ ...variant(), sourceKey: 'film-v2' })).toString(), 'sidecar 3');
  assert.equal((await read({ ...variant(), principal: 'bob' })).toString(), 'sidecar 4');
  assert.deepEqual(requests, ['/captions.ass', '/another.ass', '/another.ass', '/another.ass']);
  const later = performance.now() + 30001;
  t.mock.method(performance, 'now', () => later);
  assert.equal((await read(source())).toString(), 'sidecar 5', 'a sidecar can change independently of its video');
  assert.equal(store.stats().burnHits, 2);
  assert.equal(store.stats().burnPrepared, 0);
});

test('aborted and incomplete external ASS reads never populate the prepared-track cache', async t => {
  let media;
  const { store, source } = preparedAss(t, {
    sidecar: async () => {
      if (media.cancel) media.subtitleAbort.abort();
      return new Response('part', { status: 206, headers: { 'content-range': 'bytes 0-3/40' } });
    },
  });
  media = source();
  await SubtitleResources.externalBurn(media, AbortSignal.timeout(2000));
  assert.equal(store.stats().fullTracks, 0);
  media.cancel = true;
  await assert.rejects(SubtitleResources.externalBurn(media, AbortSignal.timeout(2000)), { name: 'AbortError' });
  assert.equal(store.stats().fullTracks, 0);
});

test('speculative ASS preparation verifies the complete native packet timeline before a replacement can reuse it', async t => {
  const { prepareBurn, cachedBurn } = SubtitleResources;
  const { source, store } = preparedAss(t);
  const info = {
    format: { start_time: '2.000000', duration: '10.000000' },
    streams: [{ index: 3, codec_type: 'subtitle', codec_name: 'ass' }],
  };
  const first = source();
  const block = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const bytes = Buffer.from('Dialogue: 0,0:00:03.00,0:00:09.00,Default,,0,0,0,,Hello\n');
  const av1 = {
    ffmpeg: 'ffmpeg',
    processGate: { active: 1, limit: 4, waiters: [] },
    input: (resolve, signal, action) => action('url', {}),
    async run(binary, args, signal, timeout, limit, diagnostic, options) {
      entered.resolve();
      await block.promise;
      signal.throwIfAborted();
      options.packetComplete(
        Buffer.from(
          '#tb 0: 1/1000\n#media_type 0: video\n#tb 1: 1/1000\n#media_type 1: subtitle\n#codec_id 1: ass\n' +
            '0, 2000, 2000, 40, 31, 0x1234abcd\n1, 3000, 3000, 6000, 31, 0x1234abcd\n' +
            '0, 11960, 11960, 40, 31, 0x1234abcd\n',
        ),
      );
      options.outputComplete(bytes);
      return bytes;
    },
  };
  assert.equal(prepareBurn(av1, { ...first, fileSize: 1e10 }, 3, info), undefined);
  assert.equal(prepareBurn(av1, first, 2, info), undefined);
  av1.processGate.active = 3;
  assert.equal(prepareBurn(av1, first, 3, info), undefined);
  av1.processGate.active = 1;
  const done = prepareBurn(av1, first, 3, info);
  await entered.promise;
  assert.equal(cachedBurn(source(), 3, 2), undefined);
  assert.equal(prepareBurn(av1, source(), 3, info), undefined, 'a single background slot');
  assert.equal(store.stats().activeSlots, 1);
  block.resolve();
  await done;
  first.lifecycleAbort.abort();
  assert.deepEqual(cachedBurn(source(), 3, 2, true), bytes);
  assert.equal(store.stats().burnPrepared, 1);
  assert.equal(store.stats().burnHits, 0, 'a scheduling decision is not a playback hit');
  assert.deepEqual(cachedBurn(source(), 3, 2), bytes);
  assert.equal(cachedBurn(source(), 3, 0), undefined, 'clock changed');
  assert.equal(cachedBurn(source(), 2, 2), undefined, 'different file stream');
  assert.equal(store.stats().bytes, bytes.length);
  assert.equal(store.stats().activeSlots, 0);
  store.reserve(store.totalBytes);
  assert.equal(cachedBurn(source(), 3, 2), undefined);
  const cancelled = source();
  const pending = prepareBurn(av1, cancelled, 3, info);
  cancelled.lifecycleAbort.abort();
  await pending;
  assert.equal(store.stats().fullTracks, 0);
  assert.equal(store.stats().activeSlots, 0);
  assert.equal(store.stats().burnHits, 1);
  assert.equal(store.stats().burnPrepared, 1, 'cancelled preparation did not count');
});

test('countdown ASS preparation respects pressure, cancellation and browser font requirements', async t => {
  const { prepareStream } = require('../server/media-delivery');
  const { store, source, track } = preparedAss(t);
  const browser = { ...track, delivery: 'ass' };
  const data = Buffer.from('Dialogue: 0,0:00:01.00,0:00:06.00,Default,,0,0,0,,Ready\n');
  const facts = {
    originSeconds: 0,
    fontAttachments: [],
    probeStats: { slowest: 0.001 },
    frameGridInfo: {
      streams: [{ codec_type: 'subtitle', codec_name: 'ass', index: 2 }],
      format: { start_time: 0, duration: 10 },
    },
  };
  const gate = { active: 0, limit: 4, waiters: [] };
  let factsRead = 0,
    passes = 0;
  let started;
  const av1 = {
    processGate: gate,
    ffmpeg: 'fixture',
    ffprobe: 'fixture',
    mediaFacts: {
      inspect: async () => {
        factsRead++;
        return facts;
      },
    },
    logger: { info() {} },
    input: (resolve, signal, action) => action('loopback', {}),
    async run(binary, args, signal, timeout, limit, diagnostic, options) {
      passes++;
      if (started) {
        started.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
      }
      options.packetComplete(
        Buffer.from(
          '#tb 0: 1/1000\n#media_type 0: video\n#tb 1: 1/1000\n#media_type 1: subtitle\n#codec_id 1: ass\n' +
            '0, 0, 0, 40, 31, 0x1234abcd\n1, 1000, 1000, 5000, 31, 0x1234abcd\n0, 9960, 9960, 40, 31, 0x1234abcd\n',
        ),
      );
      options.outputComplete(data);
      return data;
    },
  };
  const provider = source().provider;
  Object.assign(provider.pipeline, { av1, qualityOptions: [{ id: 'direct' }] });
  provider.source = async () => ({
    media: { ...source(), tracks: { audio: [], subtitles: [browser] }, selection: { subtitle: browser } },
  });
  const prepare = signal =>
    prepareStream(provider, 'film', 'direct', false, undefined, undefined, {
      subtitlePreload: signal,
      authorized: async () => true,
    });
  const cancel = new AbortController();
  await prepare();
  gate.active = 3;
  await prepare(cancel.signal);
  assert.equal(factsRead, 0, 'ordinary playback and a busy process pool do not start a full pass');
  gate.active = 0;
  facts.fontAttachments.push(9);
  await prepare(cancel.signal);
  await store.selection?.done;
  assert.equal(passes, 0, 'a browser track with fonts still needs its original asset bundle');
  facts.fontAttachments.length = 0;
  started = Promise.withResolvers();
  await prepare(cancel.signal);
  await started.promise;
  cancel.abort();
  await store.selection?.done;
  assert.equal(store.stats().fullTracks, 0);
  started = undefined;
  const next = await prepare(AbortSignal.timeout(3000));
  await store.selection?.done;
  assert.deepEqual((await store.load(av1, next)).assets.get('data'), data);
  assert.equal(passes, 2, 'adoption needs no additional extraction');
  assert.equal(store.stats().fullHits, 1);
});

test('whole-track subtitle load clears failed job after slot-wait timeout so Retry succeeds once capacity frees up', async () => {
  const gate = Promise.withResolvers();
  const makeMedia = (id, block) => ({
    captionVersion: 'cap-' + id,
    subtitleAbort: new AbortController(),
    selection: {
      subtitle: {
        available: true,
        delivery: 'ass',
        external: true,
        resources: { data: '/sub/' + id + '.ass' },
      },
    },
    provider: {
      request: async (_path, { signal }) => {
        if (block) {
          await Promise.race([
            gate.promise,
            new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
          ]);
        }
        return new Response('[Script Info]\nTitle: ' + id + '\n', { status: 200 });
      },
    },
  });

  const m1 = makeMedia('slot-1', true);
  const m2 = makeMedia('slot-2', true);
  const m3 = makeMedia('retry-target', false);
  const origTimeout = AbortSignal.timeout;
  try {
    // Occupy both extraction slots.
    const p1 = SubtitleResources.load(null, m1);
    const p2 = SubtitleResources.load(null, m2);
    await new Promise(resolve => setTimeout(resolve, 15));

    // Third whole-track load times out waiting for an extraction slot.
    AbortSignal.timeout = () => {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 25);
      return ctrl.signal;
    };
    let p3;
    try {
      p3 = SubtitleResources.load(null, m3);
    } finally {
      AbortSignal.timeout = origTimeout;
    }
    await assert.rejects(p3);
    assert.equal(m3.subtitleJob, undefined, 'failed slot-wait job must be cleared so Retry does not replay it');

    // Free capacity and retry on the same media/captionVersion.
    gate.resolve();
    await Promise.all([p1, p2]);
    const retried = await SubtitleResources.load(null, m3);
    assert.equal(retried.format, 'ass');
    assert.match(retried.assets.get('data').toString('utf8'), /Title: retry-target/);
  } finally {
    AbortSignal.timeout = origTimeout;
    gate.resolve();
    SubtitleResources.clear(m1);
    SubtitleResources.clear(m2);
    SubtitleResources.clear(m3);
  }
});

test('SubtitleResourceManager enforces caption grants before/after await via mediaStream and isolates unshared principals', async () => {
  const { EventEmitter } = require('node:events');
  const { MediaPipeline } = require('../server/media-pipeline');
  const { mediaStream } = require('../server/http/watch/stream');
  const Subtitles = require('../server/subtitles');

  const pipeline = new MediaPipeline({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  let assExtracts = 0;
  let extFetches = 0;

  pipeline.av1.input = async (_sourceOrFn, _signal, action) => action('http://127.0.0.1:0/src');
  pipeline.av1.run = async (binary, args) => {
    if (binary === 'ffprobe') {
      return Buffer.from(
        JSON.stringify({
          format: { start_time: '0', duration: '60' },
          streams: [
            { index: 0, codec_type: 'video', codec_name: 'h264' },
            { index: 2, codec_type: 'subtitle', codec_name: 'ass' },
          ],
          packets: [],
        }),
      );
    }
    assExtracts++;
    return Buffer.from(
      '[Script Info]\nTitle: SharedASS\n\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi\n',
    );
  };

  const sharedSourceKey = JSON.stringify(['https://plex.example', '1', '5', '/library/parts/5/file', 100, 60, '1']);
  const room = { viewers: new Map() };
  const capVersion = 'aaaaaaaa-1111-2222-3333-444444444444';

  const makeAssViewer = (viewerId, principal, shareKey = ['room-1', 'v1']) => ({
    media: {
      sourceKey: sharedSourceKey,
      shareKey,
      principal,
      captionVersion: capVersion,
      subtitleAbort: new AbortController(),
      lifecycleAbort: new AbortController(),
      tracks: { audio: [], subtitles: [{ id: '22', index: 2, delivery: 'ass', available: true, external: false }] },
      selection: { subtitle: { id: '22', index: 2, delivery: 'ass', available: true, external: false } },
    },
    viewerId,
  });

  const vA = makeAssViewer('vA', 'alice');
  const vB = makeAssViewer('vB', 'bob');
  room.viewers.set('vA', vA);
  room.viewers.set('vB', vB);

  let allowGrantB = true;
  let revokePostAwait = false;
  const { stream } = mediaStream({
    config: {},
    watch: { pipeline, position: () => 0 },
    json: (res, status, body) => {
      res.statusCode = status;
      res.body = body;
      res.headersSent = true;
      res.end(JSON.stringify(body));
    },
    grants: new Map(),
    validGrant: async () => true,
    validCaptionGrant: async (grant, ver) => {
      if (grant.viewerId === 'vB') {
        if (!allowGrantB) return false;
        if (revokePostAwait && grant.checks++ > 0) return false;
      }
      return ver === capVersion;
    },
  });

  const makeRes = () => {
    const res = new EventEmitter();
    res.headersSent = false;
    res.destroyed = false;
    res.writableEnded = false;
    res.headers = {};
    res.setHeader = (k, v) => {
      res.headers[k] = v;
    };
    res.writeHead = (status, hdrs) => {
      res.statusCode = status;
      Object.assign(res.headers, hdrs || {});
      res.headersSent = true;
    };
    res.end = chunk => {
      if (chunk) res.rawBody = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      res.writableEnded = true;
    };
    res.destroy = () => {
      res.destroyed = true;
      res.emit('close');
    };
    return res;
  };

  try {
    // Viewer A extracts ASS once
    const resA = makeRes();
    await stream(
      { method: 'GET', headers: {} },
      resA,
      { id: 'gA', room, viewerId: 'vA', checks: 0 },
      `subtitle-${capVersion}/data`,
    );
    assert.equal(resA.statusCode, 200);
    assert.match(resA.rawBody.toString('utf8'), /SharedASS/);
    assert.equal(assExtracts, 1);

    // Viewer B hits shared SubtitleStore in O(1) without running ffmpeg
    const resB = makeRes();
    await stream(
      { method: 'GET', headers: {} },
      resB,
      { id: 'gB', room, viewerId: 'vB', checks: 0 },
      `subtitle-${capVersion}/data`,
    );
    assert.equal(resB.statusCode, 200);
    assert.match(resB.rawBody.toString('utf8'), /SharedASS/);
    assert.equal(assExtracts, 1);

    // Revoked grant before await returns 403
    allowGrantB = false;
    const resRevokedBefore = makeRes();
    await stream(
      { method: 'GET', headers: {} },
      resRevokedBefore,
      { id: 'gB', room, viewerId: 'vB', checks: 0 },
      `subtitle-${capVersion}/data`,
    );
    assert.equal(resRevokedBefore.statusCode, 403);

    // Revoked grant AFTER await returns 403 without leaking cached bytes
    allowGrantB = true;
    revokePostAwait = true;
    const resRevokedAfter = makeRes();
    await stream(
      { method: 'GET', headers: {} },
      resRevokedAfter,
      { id: 'gB', room, viewerId: 'vB', checks: 0 },
      `subtitle-${capVersion}/data`,
    );
    assert.equal(resRevokedAfter.statusCode, 403);

    // External sidecar cues: shared across shareKey viewers, frozen, revoked properly, isolated without shareKey
    allowGrantB = true;
    revokePostAwait = false;
    const extProvider = principal => ({
      request: async () => {
        extFetches++;
        return new Response(`WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nCue for ${principal}\n`, { status: 200 });
      },
    });
    vA.media.provider = extProvider('alice');
    vB.media.provider = extProvider('bob');
    vA.media.selection = {
      subtitle: { id: '31', delivery: 'text', available: true, external: true, resources: { text: '/sub/31.vtt' } },
    };
    vB.media.selection = {
      subtitle: { id: '31', delivery: 'text', available: true, external: true, resources: { text: '/sub/31.vtt' } },
    };

    const resCuesA = makeRes();
    await stream(
      { method: 'GET', headers: {} },
      resCuesA,
      { id: 'gA', room, viewerId: 'vA', checks: 0 },
      `captions-${capVersion}`,
    );
    assert.equal(resCuesA.statusCode, 200);
    const resCuesB = makeRes();
    await stream(
      { method: 'GET', headers: {} },
      resCuesB,
      { id: 'gB', room, viewerId: 'vB', checks: 0 },
      `captions-${capVersion}`,
    );
    assert.equal(resCuesB.statusCode, 200);
    assert.equal(extFetches, 1, 'shared sidecar cues fetched once for room viewers');
    const cuesDirect = await pipeline.subtitleResources.loadTextCues(vB.media);
    assert.equal(Object.isFrozen(cuesDirect), true);
    assert.equal(Object.isFrozen(cuesDirect[0]), true);

    // Standalone unshared principals do not share across distinct principals
    const unsharedA = {
      ...vA.media,
      shareKey: undefined,
      principal: 'standalone-a',
      provider: extProvider('standalone-a'),
    };
    const unsharedB = {
      ...vB.media,
      shareKey: undefined,
      principal: 'standalone-b',
      provider: extProvider('standalone-b'),
    };
    const cuesUnsharedA = await Subtitles.load({ ...unsharedA, provider: { ...unsharedA.provider, pipeline } });
    const cuesUnsharedB = await Subtitles.load({ ...unsharedB, provider: { ...unsharedB.provider, pipeline } });
    assert.equal(extFetches, 3, 'unshared principals remain isolated');
    assert.equal(cuesUnsharedA[0].text, 'Cue for standalone-a');
    assert.equal(cuesUnsharedB[0].text, 'Cue for standalone-b');
  } finally {
    await pipeline.close();
  }
});

test('quantizeWindow aligns intervals to 5-second outward boundaries', () => {
  const { quantizeWindow } = require('../server/subtitle-resources');
  const q1 = quantizeWindow({ atMs: 10120, beforeMs: 5000, afterMs: 15000 });
  const q2 = quantizeWindow({ atMs: 12890, beforeMs: 5000, afterMs: 15000 });
  assert.deepEqual([q1.qStartMs, q1.qEndMs], [5000, 30000]);
  assert.deepEqual([q2.qStartMs, q2.qEndMs], [5000, 30000]);

  const qSeq = quantizeWindow({ atMs: 30000, beforeMs: 0, afterMs: 60000 });
  assert.deepEqual([qSeq.qStartMs, qSeq.qEndMs], [30000, 90000]);

  const qRetry = quantizeWindow({ atMs: 123400, beforeMs: 60000, afterMs: 60000 });
  assert.equal(qRetry.qStartMs <= 63400, true);
  assert.equal(qRetry.qEndMs >= 183400, true);
  assert.ok(qRetry.qEndMs - qRetry.qStartMs <= 240000);
});

test('SubtitleResourceManager rotates upstream av1.input source on subscriber disconnect and cleans up temp font dirs on close', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { MediaPipeline } = require('../server/media-pipeline');

  const pipeline = new MediaPipeline({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  pipeline.subtitleResources.idleMs = 60;
  const started = Promise.withResolvers();
  let releaseWin;

  pipeline.av1.run = async (binary, args, signal, _t, _l, _d, options) => {
    if (binary === 'ffprobe') {
      if (args.some(a => String(a).includes('stream_tags='))) {
        return Buffer.from(
          JSON.stringify({
            format: { start_time: '0', duration: '60' },
            streams: [
              { index: 0, codec_type: 'video', codec_name: 'h264' },
              { index: 1, codec_type: 'subtitle', codec_name: 'subrip' },
            ],
            packets: [],
          }),
        );
      }
      started.resolve();
      await new Promise((resolve, reject) => {
        releaseWin = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return Buffer.from('packet|0|1.000000|100\nstream|1|subrip\n');
    }
    const buf = Buffer.from('WEBVTT\n\n');
    options?.outputComplete?.(buf);
    return buf;
  };

  try {
    const mediaA = {
      sourceKey: 'sub-rotate-key',
      shareKey: ['room-sr', 'v1'],
      principal: 'alice',
      sourceStart: 'http://upstream.invalid/sub-a',
      captionVersion: 'cap-sr',
      lifecycleAbort: new AbortController(),
      subtitleAbort: new AbortController(),
      tracks: { audio: [], subtitles: [{ id: '1', index: 1, delivery: 'cues', available: true }] },
      selection: { subtitle: { id: '1', index: 1, delivery: 'cues', available: true } },
    };
    const mediaB = {
      ...mediaA,
      principal: 'bob',
      sourceStart: 'http://upstream.invalid/sub-b',
      lifecycleAbort: new AbortController(),
      subtitleAbort: new AbortController(),
    };

    const ctrlA = new AbortController();
    const pA = pipeline.subtitleResources.window(pipeline.av1, mediaA, {
      atMs: 10120,
      beforeMs: 5000,
      afterMs: 15000,
      signal: ctrlA.signal,
    });
    await started.promise;
    const pB = pipeline.subtitleResources.window(pipeline.av1, mediaB, {
      atMs: 12890,
      beforeMs: 5000,
      afterMs: 15000,
    });
    await new Promise(resolve => setImmediate(resolve));

    const bridgeEntry = [...pipeline.av1.inputs.values()].at(-1);
    assert.equal(bridgeEntry.source().sourceStart, 'http://upstream.invalid/sub-a');

    ctrlA.abort();
    mediaA.lifecycleAbort.abort();
    await assert.rejects(pA);
    assert.equal(bridgeEntry.source().sourceStart, 'http://upstream.invalid/sub-b', 'rotates to Viewer B');

    releaseWin();
    const resB = await pB;
    assert.equal(resB.cues, 0);

    // Temp font directory cleanup on close
    const leakedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-subtitles-'));
    pipeline.subtitleResources.tempDirs.add(leakedDir);
    await pipeline.close();
    assert.equal(fs.existsSync(leakedDir), false, 'pipeline.close removes lingering subtitle font temp dirs');
  } finally {
    await pipeline.close();
  }
});

test('dense PGS prefetch preserves current coverage and hands off without a retry loop', async t => {
  const { uburoomSubtitleWindows } = require('../web/watch-subtitles');
  // A display set and repeated palette updates. Either input fits the four
  // replay copies, but the two windows together do not.
  const dense = seconds => {
    const palette = Buffer.alloc(13 + 1282);
    palette.write('PG');
    palette.writeUInt32BE((seconds + 1) * 90000, 2);
    palette[10] = 0x14;
    palette.writeUInt16BE(1282, 11);
    return Buffer.concat([pgsAt(seconds), ...Array(1800).fill(palette)]);
  };
  // The first window shows a cue from 54s until 58s. The next starts
  // at 55s and cannot reconstruct that earlier composition by itself.
  const first = dense(53),
    next = dense(60);
  const played = [],
    errors = [],
    requests = [];
  t.mock.method(global, 'fetch', async url => {
    const at = Number(new URL(url, 'http://fixture').searchParams.get('atMs'));
    requests.push(at);
    return at < 60000 ? windowResponse(first, 0, 60000) : windowResponse(next, 55000, 130000);
  });
  const scheduler = new uburoomSubtitleWindows(
    {
      append: bytes => {
        const usage = scheduler.resourceUsage();
        assert.ok(usage.totalBytes <= usage.limitBytes);
        played.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(2) / 90000);
      },
    },
    '/window',
    () => {},
    undefined,
    error => errors.push(error.message),
  );
  t.after(() => scheduler.destroy());
  const play = async seconds => {
    scheduler.check(seconds);
    await scheduler.fetching?.promise;
    const usage = scheduler.resourceUsage();
    assert.ok(usage.totalBytes <= usage.limitBytes);
    assert.deepEqual(errors, []);
    assert.ok(scheduler.synced(seconds), 'coverage at ' + seconds);
  };
  await play(0);
  await play(40);
  assert.equal(scheduler.synced(65), false, 'future coverage requires a completed replay');
  assert.ok(scheduler.resourceUsage().totalBytes >= first.length + next.length);
  for (const at of [42, 48, 52, 54.9, 55, 56, 10, 55.5]) await play(at);
  assert.deepEqual(played, [54], 'the active cue survives the overlap and a rewind');
  for (const at of [59, 60.1, 65]) await play(at);
  assert.deepEqual(requests, [0, 70000]);
  assert.deepEqual(played, [54, 61]);
  await play(10);
  assert.deepEqual(played, [54, 61, 54]);
  await play(40);
  scheduler.destroy();
  assert.equal(scheduler.resourceUsage().retainedBytes, 0);
});
