'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { AV1 } = require('../../server/av1');
const { indexedAss, predictAss } = require('../../server/ass-index');
const SubtitleResources = require('../../server/subtitle-resources');

function pgsAt(seconds = 0) {
  const data = Buffer.from(require('../../scripts/lib/subtitle-fixtures').pgs());
  for (let offset = 0; offset < data.length; offset += 13 + data.readUInt16BE(offset + 11)) {
    data.writeUInt32BE(data.readUInt32BE(offset + 2) + seconds * 90000, offset + 2);
  }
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

async function verifyPredictionLease(inventory, key) {
  for (const fault of ['weak', 'changed', 'modified', 'revoked', 'cancelled']) {
    const stop = new AbortController();
    let calls = 0,
      response;
    const provider = {
      async request(path, options) {
        const upstream = await key.provider.request(path, options);
        if (++calls === 1 && fault !== 'weak') return upstream;
        const headers = new Headers(upstream.headers);
        if (fault === 'weak') headers.set('etag', 'W/' + headers.get('etag'));
        if (fault === 'changed') headers.set('etag', '"replaced"');
        if (fault === 'modified') headers.set('last-modified', 'Sat, 01 Jan 2000 00:00:00 GMT');
        if (fault === 'revoked') source.lifecycleAbort.abort();
        if (fault === 'cancelled') stop.abort();
        response = new Response(upstream.body, { status: upstream.status, headers });
        return response;
      },
    };
    const source = { ...key.source, provider, lifecycleAbort: new AbortController() };
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
    const result = inventory.predict({ ...key, provider, source }, 15, signal, () => signal.throwIfAborted());
    if (fault === 'cancelled') await assert.rejects(result, { name: 'AbortError' });
    else assert.equal(await result, undefined, fault);
    assert.equal(calls, fault === 'weak' ? 1 : 2);
    assert.ok(response.bodyUsed, 'rejected response released');
  }
}

async function verifyAssIndex(file, tool, origin, text, last) {
  const { packets } = JSON.parse(
    tool('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      '3',
      '-show_entries',
      'packet=stream_index,pts_time,duration_time,size,pos',
      '-of',
      'json',
      file,
    ]),
  );
  const checksums = tool('ffmpeg', [
    '-v',
    'error',
    '-nostdin',
    '-i',
    file,
    '-map',
    '0:3',
    '-c',
    'copy',
    '-f',
    'framecrc',
    'pipe:1',
  ])
    .toString()
    .match(/^0,.*?0x[\da-f]{8}/gim);
  assert.equal(checksums?.length, packets.length);
  for (const [i, packet] of packets.entries()) packet.checksum = checksums[i].slice(-10);
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let transferred = 0,
      requests = 0;
    const read = async (at, end) => {
      requests++;
      transferred += end - at;
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(end - at), 0, end - at, at);
      return buffer.subarray(0, bytesRead);
    };
    const options = {
      read,
      packets,
      index: 3,
      size,
      origin,
      start: 3600,
      duration: 30,
      lookback: 15,
      signal: AbortSignal.timeout(10000),
    };
    const indexed = await indexedAss(options);
    assert.equal(indexed?.toString(), text, 'retains offset, overlapping cue, styles and both simultaneous layers');
    assert.ok(transferred < 128 * 1024 && requests <= 8, 'bounded index, cluster and subtitle reads');
    const cold = { ...options, packets: undefined };
    assert.deepEqual(await predictAss(cold), indexed);
    assert.deepEqual(await predictAss({ ...cold, lookback: 1 }), indexed, 'prediction includes a long active cue');
    assert.deepEqual(await predictAss({ ...cold, start: 100 }), Buffer.alloc(0), 'quiet prediction');
    assert.equal(await predictAss({ ...cold, index: 2 }), undefined, 'no prediction for a bitmap track');
    assert.deepEqual(await indexedAss({ ...options, start: 7170 }), last, 'last event is accounted for');
    assert.equal(await indexedAss({ ...options, lookback: 1 }), undefined, 'active cue predates the verified lookback');
    const adjacent = await indexedAss({ ...options, lookback: 0 });
    assert.equal(adjacent?.toString().match(/^Dialogue:/gm)?.length, 2, 'stitching takes only the two new layers');
    assert.deepEqual(await indexedAss({ ...options, start: 100, packets: [] }), Buffer.alloc(0));
    const window = packets.filter(p => +p.pts_time >= origin + 3585 && +p.pts_time < origin + 3630);
    assert.equal(window.length, 3);
    const inventory = window.map(({ stream_index, pts_time, duration_time, size, checksum }) => ({
      stream_index,
      pts_time: +pts_time,
      duration_time: +duration_time,
      size: +size,
      checksum,
    }));
    assert.deepEqual(
      await indexedAss({ ...options, packets: inventory }),
      indexed,
      'window evidence needs no packet positions',
    );
    assert.equal(await indexedAss({ ...options, packets: undefined }), undefined);
    assert.equal(await indexedAss({ ...options, packets: inventory.slice(0, -1) }), undefined, 'missing layer');
    assert.equal(await indexedAss({ ...options, start: 7170, packets: [] }), undefined, 'unverified final cue');
    // Hide the final CueTrack by changing its track number in the returned
    // Cues only. An independent inventory still requires that final event.
    const missingLast = async (at, end) => {
      const data = await read(at, end);
      if (end === size) {
        const tag = data.lastIndexOf(Buffer.from([0xf7, 0x81, 4]));
        assert.ok(tag >= 0);
        data[tag + 2] = 3;
      }
      return data;
    };
    // The exact same damaged index can look like a quiet window on a
    // cold seek. Only the verified path knows the last event is missing.
    assert.deepEqual(await predictAss({ ...cold, start: 7170, read: missingLast }), Buffer.alloc(0));
    assert.ok(last.length);
    assert.equal(await indexedAss({ ...options, start: 7170, read: missingLast }), undefined, 'missing EOF cue');
    assert.equal(await indexedAss({ ...options, index: 2, packets: [] }), undefined, 'bitmap stream');
    for (const change of [
      { stream_index: 2 },
      { size: 1 },
      { duration_time: 0.25 },
      { pts_time: +window[2].pts_time + 0.001 },
      { pos: 1 },
    ]) {
      const changed = [...window.slice(0, -1), { ...window[2], ...change }];
      assert.equal(await indexedAss({ ...options, packets: changed }), undefined, 'disagreeing packet evidence');
    }
    const damaged = position => async (at, end) => {
      const data = await read(at, end);
      if (at <= position && position < end) data[position - at] ^= 2;
      return data;
    };
    assert.equal(
      await indexedAss({ ...options, read: damaged(+window[2].pos + 3) }),
      undefined,
      'a malformed last block invalidates the whole window',
    );
    assert.equal(await predictAss({ ...cold, read: damaged(+window[2].pos + 3) }), undefined);
    assert.equal(
      await indexedAss({ ...options, packets: inventory, read: damaged(+window[2].pos + 3 + +window[2].size) }),
      undefined,
      'same-size text damage disagrees with the packet checksum',
    );
    const denied = new Error('source revoked');
    await assert.rejects(
      indexedAss({
        ...options,
        read: async () => {
          throw denied;
        },
      }),
      denied,
    );
    assert.equal(await indexedAss({ ...options, read: async (a, b) => read(a, b - 1) }), undefined, 'short ranges');
    const stop = new AbortController();
    const cancelled = async (a, b) => {
      const result = await read(a, b);
      stop.abort();
      return result;
    };
    await assert.rejects(indexedAss({ ...options, read: cancelled, signal: stop.signal }), { name: 'AbortError' });
  } finally {
    await handle.close();
  }
}

test(
  'generated two-hour MKV windows seek over HTTP ranges, preserve offset timing, and clean up cancelled extraction',
  { timeout: 90000 },
  async t => {
    const available = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
    if (available.error) {
      t.skip('Operator-supplied FFmpeg is unavailable');
      return;
    }
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-pgs-window-'));
    const tool = (binary, args) => {
      const result = spawnSync(binary, args, { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
      assert.equal(result.status, 0, result.stderr?.toString());
      return result.stdout;
    };
    const subtitle = path.join(directory, 'generated.sup');
    await fsp.writeFile(subtitle, Buffer.concat([pgsAt(), pgsAt(3600), pgsAt(7180)]));
    const styled = path.join(directory, 'generated.ass');
    await fsp.writeFile(
      styled,
      require('../../scripts/lib/subtitle-fixtures').ass().toString() +
        'Dialogue: 0,0:59:58.00,1:00:03.00,Default,,0,0,0,,Across the seek\n' +
        'Dialogue: 1,1:00:04.25,1:00:09.50,Default,,0,0,0,,{\\an8}Sign\n' +
        'Dialogue: 0,1:00:04.25,1:00:10.00,Default,,0,0,0,,Dialogue\n' +
        'Dialogue: 0,1:59:58.00,1:59:59.00,Default,,0,0,0,,Distant cue\n',
    );
    const alternate = path.join(directory, 'alternate.ass');
    await fsp.writeFile(alternate, (await fsp.readFile(styled, 'utf8')).replace('{\\an8}Sign', '{\\an8}字幕'));
    let file,
      requests = [],
      delivered = 0,
      ignoreRanges = false,
      stall = false,
      requested;
    const upstream = http.createServer(async (req, res) => {
      if (stall) {
        requested?.();
        return;
      }
      const stat = await fsp.stat(file),
        match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const start = match && !ignoreRanges ? Number(match[1]) : 0,
        end = match && match[2] && !ignoreRanges ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      requests.push(start);
      if (start >= stat.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
        res.end();
        return;
      }
      res.writeHead(match && !ignoreRanges ? 206 : 200, {
        'Content-Type': 'video/x-matroska',
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        ETag: '"' + path.basename(file) + '"',
        ...(match && !ignoreRanges ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size } : {}),
      });
      try {
        await pipeline(
          fs.createReadStream(file, { start, end }),
          new Transform({
            transform(chunk, encoding, callback) {
              delivered += chunk.length;
              callback(null, chunk);
            },
          }),
          res,
        );
      } catch {}
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const plex = { request: (url, options) => fetch(url, options) };
    const av1 = (plex.av1 = new AV1({ ffmpegPath: 'ffmpeg' }));
    const media = windowMedia();
    media.provider = plex;
    media.selection.subtitle.index = 2;
    media.sourceStart = 'http://127.0.0.1:' + upstream.address().port + '/generated.mkv';
    try {
      for (const origin of [0, 120]) {
        delete media.subtitleOrigin;
        media.sourceKey = 'generated-' + origin;
        file = path.join(directory, 'origin-' + origin + '.mkv');
        tool('ffmpeg', [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=size=64x64:rate=1:duration=7200',
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=8000:cl=mono',
          '-i',
          subtitle,
          '-i',
          styled,
          '-i',
          alternate,
          '-map',
          '0:v',
          '-map',
          '1:a',
          '-map',
          '2:s',
          '-map',
          '3:s',
          '-map',
          '4:s',
          '-t',
          '7200',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-g',
          '10',
          '-c:a',
          'pcm_u8',
          '-c:s',
          'copy',
          '-output_ts_offset',
          String(origin),
          file,
        ]);
        const reference = JSON.parse(
          tool('ffprobe', [
            '-v',
            'error',
            '-show_entries',
            'packet=pts_time',
            '-select_streams',
            's:0',
            '-of',
            'json',
            file,
          ]),
        );
        const expected = reference.packets.map(p => Math.round((Number(p.pts_time) - origin) * 1000));
        assert.ok(expected.length > 0 && expected.every(ms => ms >= 0), 'generated cues sit after the offset origin');
        assert.ok((await fsp.stat(file)).size > 50 * 1024 * 1024);
        for (const atMs of [0, 3600000, 7190000, 100000]) {
          SubtitleResources.clear(media);
          requests = [];
          delivered = 0;
          const started = performance.now(),
            result = await SubtitleResources.window(plex.av1, media, { atMs });
          const pts = [];
          for (let offset = 0; offset < result.data.length; offset += 13 + result.data.readUInt16BE(offset + 11))
            if (result.data[offset + 10] === 0x16) pts.push(Math.round(result.data.readUInt32BE(offset + 2) / 90));
          assert.deepEqual(
            pts,
            expected.filter(ms => ms >= result.startMs && ms < result.endMs),
          );
          assert.ok(delivered < (await fsp.stat(file)).size / 2, 'window must not scan the entire container');
          if (atMs >= 3600000)
            assert.ok(
              requests.some(start => start > 0),
              'late extraction uses nonzero byte ranges',
            );
          t.diagnostic(
            JSON.stringify({
              origin,
              atMs,
              ms: Math.round(performance.now() - started),
              sourceBytes: delivered,
              cuePtsMs: pts,
            }),
          );
          assert.equal(av1.inputs.size, 0);
          assert.equal(av1.jobs.size, 0);
        }

        // A single output -to would read the whole hour up to the distant cue.
        // Retain the authored style, source offset and both simultaneous events.
        const source = {
          ...media,
          start: media.sourceStart,
          subtitleWindow: true,
          lifecycleAbort: new AbortController(),
          shareKey: ['fixture', 1],
          fileSize: (await fsp.stat(file)).size,
        };
        const streams = [3, 4].map(index => ({ index, codec_type: 'subtitle', codec_name: 'ass' }));
        const key = av1.cueKey({ source, group: { info: { streams } } }, 3, origin, 3600, 30);
        const burn = (start, codec, lookback = 15, capture) => {
          delivered = 0;
          const signal = AbortSignal.timeout(20000);
          const inventory = capture && av1.assInventory.begin(capture);
          if (capture) assert.deepEqual(inventory.siblings, [4]);
          return av1.input(source, signal, async (url, state) => {
            const data = await SubtitleResources.burnText(av1, url, 3, origin, start, 30, lookback, signal, {
              codec,
              inventory,
            });
            if (inventory) av1.assInventory.remember(capture, lookback, state, inventory);
            return data;
          });
        };
        const text = (await burn(3600)).toString();
        assert.ok(delivered < (await fsp.stat(file)).size / 2, 'sparse ASS stops at the last expected event');
        assert.match(text, /Style: Default,Liberation Sans/);
        assert.ok(text.includes(origin ? '1:01:58.00,1:02:03.00' : '0:59:58.00,1:00:03.00'));
        assert.ok(text.includes('Across the seek'));
        assert.ok(text.includes('{\\an8}Sign'));
        assert.match(text, /,,Dialogue\r?$/m);
        assert.equal(text.match(/^Dialogue:/gm)?.length, 3);
        assert.equal((await burn(100)).length, 0, 'verified quiet coverage needs no ASS overlay');
        assert.ok(delivered < (await fsp.stat(file)).size / 2, 'quiet windows stop without a future subtitle');
        const last = await burn(7170);
        await verifyAssIndex(file, tool, origin, text, last);
        requests = [];
        delivered = 0;
        const request = AbortSignal.timeout(5000);
        const predicted = await av1.assInventory.predict(key, 15, request, () => request.throwIfAborted());
        assert.equal(predicted?.data.toString(), text, 'cold HTTP prediction retains the authored bytes and timing');
        assert.deepEqual(predicted.file, {
          size: source.fileSize,
          etag: '"' + path.basename(file) + '"',
          modified: null,
        });
        assert.ok(requests.length >= 2 && requests.length <= 8 && delivered > 0 && delivered < 128 * 1024);
        assert.equal(av1.assInventory.covers(key, 15), false, 'a prediction never establishes coverage');
        await verifyPredictionLease(av1.assInventory, key);
        const original = av1.run,
          tools = [];
        av1.run = (binary, args, ...rest) => {
          tools.push(args.includes('framecrc') ? 'packet pass' : binary);
          return original(binary, args, ...rest);
        };
        try {
          assert.equal((await burn(3600, 'ass')).toString(), text, 'a single read preserves exact ASS bytes');
          assert.ok(delivered < (await fsp.stat(file)).size / 2, 'a sparse ASS window stays bounded');
          assert.equal((await burn(100, 'ass')).length, 0, 'video alone verifies a quiet window');
          assert.ok(delivered < (await fsp.stat(file)).size / 2, 'a quiet window also stays bounded');
          assert.deepEqual(await burn(7170, 'ass'), last, 'last video frame proves coverage through EOF');
          const before = (await burn(3570, 'ass', 15, { ...key, start: 3570, end: 3600 })).toString();
          assert.ok(before.includes(origin ? '1:01:58.00,1:02:03.00' : '0:59:58.00,1:00:03.00'));
          const after = (await burn(3600, 'ass', 0, key)).toString();
          assert.ok(after.includes('{\\an8}Sign'));
          assert.match(after, /,,Dialogue\r?$/m);
          // The seek spans two inventories. Neither alone covers both
          // the crossing cue and the simultaneous layers after the cut.
          for (const index of [3, 4]) {
            requests = [];
            const signal = AbortSignal.timeout(5000);
            const data = await av1.assInventory.lookup({ ...key, index }, 15, signal, () => signal.throwIfAborted());
            assert.equal(data?.toString(), index === 3 ? text : text.replace('{\\an8}Sign', '{\\an8}字幕'));
            assert.ok(requests.length >= 2 && requests.length <= 8 && requests.some(offset => offset > 0));
          }
          source.lifecycleAbort.abort();
          // The active viewer still opens every range through their own
          // lease, even after the room that demuxed the track has gone.
          for (const shareKey of [['later-room', 2], undefined]) {
            const track = { id: 'alt', codec: 'ass', delivery: 'burn', available: true, index: 4 };
            const next = {
              ...source,
              principal: 'another-viewer',
              lifecycleAbort: new AbortController(),
              subtitleAbort: new AbortController(),
              shareKey,
              duration: 7200,
              selection: { subtitle: track },
              burn: track,
            };
            const lease = av1.acquire(next, '720p4');
            try {
              const target = av1.cueKey(lease, 4, origin, 3600, 30);
              requests = [];
              delivered = 0;
              const started = performance.now();
              assert.equal(av1.assInventory.covers(target, 15), true);
              assert.equal(requests.length, 0, 'a scheduling hint reads no bytes');
              const signal = AbortSignal.timeout(5000);
              const data = await av1.assInventory.lookup(target, 15, signal, () => {
                signal.throwIfAborted();
                assert.ok(av1.cueOwner(target));
              });
              assert.equal(data?.toString(), text.replace('{\\an8}Sign', '{\\an8}字幕'));
              assert.ok(requests.length >= 2 && requests.length <= 8 && delivered > 0 && delivered < 128 * 1024);
              t.diagnostic(
                JSON.stringify({
                  indexed: shareKey ? 'new room' : 'standalone',
                  origin,
                  ms: Math.round(performance.now() - started),
                  ranges: requests.length,
                  sourceBytes: delivered,
                }),
              );
            } finally {
              av1.release(lease);
            }
          }
          assert.deepEqual(tools, Array(5).fill('packet pass'));
        } finally {
          av1.run = original;
        }
      }
      SubtitleResources.clear(media);
      ignoreRanges = true;
      await assert.rejects(SubtitleResources.window(plex.av1, media, { atMs: 3600000 }), /failed/);
      assert.equal(av1.inputs.size, 0);
      assert.equal(av1.jobs.size, 0);
      ignoreRanges = false;
      stall = true;
      const controller = new AbortController(),
        waiting = new Promise(resolve => (requested = resolve));
      const pending = SubtitleResources.window(plex.av1, media, { atMs: 3600000, signal: controller.signal });
      await waiting;
      controller.abort();
      await assert.rejects(pending);
      await Promise.allSettled([...av1.jobs]);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(av1.inputs.size, 0);
      assert.equal(av1.jobs.size, 0);
      assert.equal(media.windowJobs.size, 0);
    } finally {
      media.subtitleAbort.abort();
      SubtitleResources.clear(media);
      await av1.close();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
      for (const name of await fsp.readdir(directory)) await fsp.unlink(path.join(directory, name));
      await fsp.rmdir(directory);
    }
  },
);

test('dense audio packet metadata stays within the PGS inspection budget', { timeout: 60000 }, async t => {
  const available = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  if (available.error) return t.skip('Operator-supplied FFmpeg is unavailable');
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-pgs-dense-'));
  const file = path.join(directory, 'dense.mkv');
  const subtitle = path.join(directory, 'generated.sup');
  const media = windowMedia();
  media.sourceKey = 'dense';
  media.selection.subtitle.index = 2;
  const av1 = new AV1({ ffmpegPath: 'ffmpeg' });
  av1.input = (_source, _signal, action) => action(file);
  try {
    await fsp.writeFile(subtitle, Buffer.concat([pgsAt(), pgsAt(80)]));
    // Two tracks at the packet cadence of 48 kHz TrueHD without needing its experimental encoder.
    const result = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-copyts',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=mono:d=124,asetnsamples=n=40',
        '-i',
        subtitle,
        '-map',
        '0:a',
        '-map',
        '0:a',
        '-map',
        '1:s',
        '-c:a',
        'pcm_u8',
        '-c:s',
        'copy',
        file,
      ],
      { windowsHide: true, timeout: 20000 },
    );
    assert.equal(result.status, 0, result.stderr?.toString());
    const first = await SubtitleResources.window(av1, media);
    assert.deepEqual(first.data, pgsAt());
    const recovery = await SubtitleResources.window(av1, media, { atMs: 60000, beforeMs: 60000 });
    assert.deepEqual(recovery.data, Buffer.concat([pgsAt(), pgsAt(80)]));
  } finally {
    SubtitleResources.clear(media);
    await av1.close();
    for (const name of await fsp.readdir(directory)) await fsp.unlink(path.join(directory, name));
    await fsp.rmdir(directory);
  }
});

test('keyframe preroll cannot displace a PGS packet from a bounded seek', { timeout: 60000 }, async t => {
  const available = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  if (available.error) return t.skip('Operator-supplied FFmpeg is unavailable');
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-pgs-preroll-'));
  const file = path.join(directory, 'offset.mkv');
  const subtitle = path.join(directory, 'generated.sup');
  const media = windowMedia();
  media.sourceKey = 'preroll';
  delete media.subtitleOrigin;
  media.selection.subtitle.index = 2;
  const av1 = new AV1({ ffmpegPath: 'ffmpeg' });
  av1.input = (_source, _signal, action) => action(file);
  try {
    // With B-frames and keyframes every two seconds, FFmpeg can start
    // copying at 28s while FFprobe's first packet is at 30.375s.
    await fsp.writeFile(subtitle, Buffer.concat([pgsAt(), pgsAt(24), pgsAt(30.375), pgsAt(36.5)]));
    const result = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=size=64x64:rate=24:duration=50',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=8000:cl=mono',
        '-i',
        subtitle,
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-map',
        '2:s',
        '-t',
        '50',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-bf',
        '3',
        '-g',
        '48',
        '-c:a',
        'pcm_u8',
        '-c:s',
        'copy',
        '-output_ts_offset',
        '5.125',
        file,
      ],
      { windowsHide: true, timeout: 20000 },
    );
    assert.equal(result.status, 0, result.stderr?.toString());
    const { data } = await SubtitleResources.window(av1, media, { atMs: 45000 });
    const pts = [];
    for (let at = 0; at < data.length; at += 13 + data.readUInt16BE(at + 11))
      if (data[at + 10] === 0x16) pts.push(data.readUInt32BE(at + 2) / 90);
    assert.deepEqual(
      pts.filter(ms => ms >= 30000),
      [30375, 34375, 36500, 40500],
    );
  } finally {
    SubtitleResources.clear(media);
    await av1.close();
    for (const name of await fsp.readdir(directory)) await fsp.unlink(path.join(directory, name));
    await fsp.rmdir(directory);
  }
});
