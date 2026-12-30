'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Remux, Boxes } = require('../server/remux');
const { AV1 } = require('../server/av1');
const { normalizeConfig } = require('../server/config');

test('remux retains fragmented boxes across every header split, including extended sizes', () => {
  const regular = Buffer.from('0000000c6d64617412345678', 'hex'),
    extended = Buffer.from('000000016d646174000000000000001112', 'hex');
  const bytes = Buffer.concat([regular, extended, regular]);
  for (let split = 0; split <= bytes.length; split++) {
    const boxes = new Boxes();
    const units = [...boxes.push(bytes.subarray(0, split)), ...boxes.push(bytes.subarray(split))];
    boxes.finish();
    assert.deepEqual(
      units.map(box => box.type),
      ['mdat', 'mdat', 'mdat'],
    );
    assert.deepEqual(
      units.map(box => Buffer.concat(box.parts, box.size)),
      [regular, extended, regular],
    );
    for (const box of units) for (const part of box.parts) assert.equal(part.buffer, bytes.buffer);
  }
});

test('remux rejects malformed sizes and incomplete boxes, including a split extended header', () => {
  for (const hex of [
    '000000006d646174',
    '000000076d646174',
    'ffffffff6d646174',
    '000000016d646174000000000000000f',
    '000000016d646174ffffffffffffffff',
  ]) {
    const boxes = new Boxes();
    assert.throws(() => boxes.push(Buffer.from(hex, 'hex')), /box size/);
  }
  for (const hex of ['0000', '000000016d6461740000', '0000000b6d646174ab']) {
    const boxes = new Boxes();
    boxes.push(Buffer.from(hex, 'hex'));
    assert.throws(() => boxes.finish(), /ended inside/);
  }
});

function fixture(t, synthetic = false) {
  const file = path.join(__dirname, '../assets/demo/sync-test.mp4');
  const owner = new Remux(new AV1(normalizeConfig({})));
  if (synthetic) {
    owner.boundaries = async () => Array.from({ length: 200 }, (_, index) => index * 6);
    owner.open = async (_source, signal) =>
      new Promise(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
  }
  t.after(() => owner.close());
  const media = () => ({
    id: 'fixture',
    sourceKey: file,
    sourceStart: 'fixture',
    videoCodec: 'h264',
    duration: synthetic ? 1200 : 60,
    title: 'Generated sync fixture',
    provider: { filePath: async () => file },
  });
  const acquire = async (room = 'room') => {
    const source = media();
    const lease = await owner.acquire(source, { id: 'audio', ordinal: 0 }, [room, 'version']);
    return { media: source, lease, session: lease.session };
  };
  const store = (session, index) =>
    session.store({ id: 'fixture', controller: new AbortController() }, index, Buffer.from('segment-' + index));
  return { owner, acquire, store };
}

test('real remux isolates rooms, shares same-room leases and serves concurrent anchor/mid-stream requests', async t => {
  const f = fixture(t),
    a = await f.acquire(),
    b = await f.acquire(),
    other = await f.acquire('other');
  assert.equal(a.session, b.session);
  assert.notEqual(a.session, other.session);
  const get = async (viewer, index) => {
    const response = await viewer.media.hlsProvider.request(new URL('seg-' + index + '.m4s', viewer.media.start).href, {
      signal: AbortSignal.timeout(20000),
    });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  const [anchor, middle] = await Promise.all([get(a, 0), get(b, 1)]);
  assert.ok(anchor.length > 100);
  assert.ok(middle.length > 100);
  assert.deepEqual(await get(b, 0), anchor, 'late anchor fetch never restarts the encoder');
  assert.equal(a.session.cursors.get(b.lease).index, 1, 'anchor requests preserve this lease playhead');
  assert.equal(a.session.cursors.get(a.lease).index, 0);
  const head = await b.media.hlsProvider.request(new URL('seg-1.m4s', b.media.start).href, { method: 'HEAD' });
  assert.equal(head.body, null);
  assert.equal(Number(head.headers.get('content-length')), middle.length);
  await a.lease.release();
  assert.equal(a.session.cursors.has(a.lease), false);
  assert.equal(b.session.closed, false);
  await b.lease.release();
  assert.equal(b.session.closed, true);
});

test('remux uses verified presentation and decode boundaries without seeking into an arriving file', async t => {
  const { owner } = fixture(t);
  const media = {
    videoCodec: 'hevc',
    sourceStart: 'fixture',
    duration: 10,
    ingest: { live: true },
    keyframes: [
      { pts: 0, dts: -0.08 },
      { pts: 2, dts: 1.92 },
      { pts: 7, dts: 6.92 },
    ],
    provider: { filePath: async () => assert.fail('The indexed file should not be probed') },
  };
  assert.equal(owner.available(media), true);
  const points = await owner.boundaries(media, AbortSignal.timeout(1000));
  assert.deepEqual(points, [0, 2, 7]);
  assert.deepEqual(points.dts, [-0.08, 1.92, 6.92]);
  assert.equal(owner.available({ ...media, keyframes: [{ pts: 0 }] }), false, 'cues alone cannot supply reordered DTS');
});

test('remux preemption settles skipped waiters promptly and cancellation removes pending waiters', async t => {
  const f = fixture(t, true),
    a = await f.acquire();
  await f.store(a.session, 0);
  const controller = new AbortController();
  const first = a.session.segment(1, controller.signal, a.lease);
  const rejected = assert.rejects(first, /moved; retry/);
  await new Promise(resolve => setImmediate(resolve));
  const later = a.session.segment(20, controller.signal, a.lease);
  const cancelled = assert.rejects(later, /cancelled/);
  await Promise.race([
    rejected,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Skipped waiter hung')), 1000);
      timer.unref();
    }),
  ]);
  controller.abort();
  await cancelled;
  assert.equal(a.session.waiters.has(20), false);
});

test('remux retains per-lease windows and segment zero within a bounded segment cache', async t => {
  const f = fixture(t, true),
    a = await f.acquire(),
    b = await f.acquire();
  a.session.cursors.set(a.lease, { index: 10, at: Date.now() });
  a.session.cursors.set(b.lease, { index: 180, at: Date.now() });
  for (let index = 0; index < 200; index++) await f.store(a.session, index);
  assert.ok(a.session.segments.has(0));
  assert.ok(a.session.segments.has(10));
  assert.ok(a.session.segments.has(180));
  assert.ok(a.session.segments.size <= 64);
  const before = a.session.segments.get(10).file;
  await a.lease.release();
  a.session.pace();
  assert.equal(a.session.segments.has(10), false, 'released lease no longer pins trailing segments');
  assert.ok(a.session.segments.has(0));
  // Files evicted by pacing are unlinked asynchronously.
  for (let retry = 0; retry < 100 && fs.existsSync(before); retry++)
    await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(fs.promises.stat(before), { code: 'ENOENT' });
});

test('an opened remux segment survives pacing unlink, while aborted and HEAD requests close handles', async t => {
  const f = fixture(t, true),
    a = await f.acquire();
  await f.store(a.session, 0);
  a.session.cursors.set(a.lease, { index: 10, at: Date.now() });
  await f.store(a.session, 10);
  const opened = await a.session.segment(10, undefined, a.lease);
  a.session.cursors.set(a.lease, { index: 100, at: Date.now() });
  a.session.pace();
  assert.equal(a.session.segments.has(10), false);
  await fs.promises.rm(opened.file, { force: true });
  assert.equal((await opened.handle.readFile()).toString(), 'segment-10');
  await opened.handle.close();
  const signal = AbortSignal.abort();
  await assert.rejects(a.session.segment(0, signal, a.lease), /cancelled/);
});

test('a backward same-lease request cannot pause a run ahead of an outstanding forward request', async t => {
  const f = fixture(t, true),
    a = await f.acquire();
  await f.store(a.session, 0);
  const forward = a.session.segment(20, undefined, a.lease);
  await new Promise(resolve => setImmediate(resolve));
  const backward = a.session.segment(1, undefined, a.lease);
  await new Promise(resolve => setImmediate(resolve));
  const run = a.session.run;
  run.child = { stdout: { pause() {}, resume() {} } };
  await a.session.store(run, 1, Buffer.from('backward'));
  const first = await backward;
  await first.handle.close();
  run.head = 12;
  a.session.pace();
  assert.equal(run.paused, false, 'the pending forward request still supplies demand');
  await a.session.store(run, 20, Buffer.from('forward'));
  const second = await forward;
  assert.equal((await second.handle.readFile()).toString(), 'forward');
  await second.handle.close();
});

test('remux response cancellation, abort and HEAD release opened file descriptors', async t => {
  const f = fixture(t, true),
    a = await f.acquire();
  await f.store(a.session, 0);
  const opened = [],
    original = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await original(...args);
    opened.push(handle);
    return handle;
  });
  const url = new URL('seg-0.m4s', a.media.start).href;
  await a.media.hlsProvider.request(url, { method: 'HEAD' });
  assert.equal(opened.at(-1).fd, -1);
  const cancelled = await a.media.hlsProvider.request(url);
  await cancelled.body.cancel();
  const controller = new AbortController();
  const aborted = await a.media.hlsProvider.request(url, { signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted.arrayBuffer());
  for (let retry = 0; retry < 100 && opened.some(handle => handle.fd !== -1); retry++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(opened.every(handle => handle.fd === -1));
});

test('MP4 copy indexes keep keyframe spacing, signed decode times and the opened file revision', async t => {
  const { localFileRevision } = require('../server/media-provider');
  const { owner } = fixture(t);
  const dir = await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(), 'ubu-remux-index-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.mp4');
  await fs.promises.copyFile(path.join(__dirname, '../assets/demo/sync-test.mp4'), file);
  const stat = await fs.promises.stat(file);
  const source = {
    sourceKey: 'movie',
    sourceStart: 'fixture',
    container: 'mp4',
    duration: 60,
    videoCodec: 'h264',
    fileSize: stat.size,
    provider: { filePath: async () => file },
    copyRevision: { local: localFileRevision(stat) },
  };
  const signal = AbortSignal.timeout(10000);
  if (process.platform === 'win32') {
    const { verifyFile } = require('../server/remux-index');
    const pathStat = { ...source, copyRevision: { local: localFileRevision(stat, 0) } };
    const handleStat = { ...stat, dev: 123, isFile: () => true };
    verifyFile(pathStat, handleStat, true);
    assert.throws(() => verifyFile(pathStat, { ...handleStat, ino: 1 }, true), /changed/);
    const other = { ...source, copyRevision: { local: localFileRevision(stat, 456) } };
    assert.throws(() => verifyFile(other, handleStat, true), /changed/);
  }
  const result = await owner.boundaries(source, signal);
  assert.equal(result.indexedCopy, true);
  assert.deepEqual(result, [0, 20.833333, 41.666667]);
  assert.ok(result.dts[0] < 0 && result.dts[1] > result.dts[0]);
  const lease = await owner.acquire(source, null, 'room');
  await fs.promises.utimes(file, new Date(), new Date(stat.mtimeMs - 5000));
  await assert.rejects(
    owner.open(lease.session.source, signal, () => assert.fail('stale revision')),
    /changed/,
  );
  const replacement = { ...source, copyRevision: { local: localFileRevision(await fs.promises.stat(file)) } };
  assert.notEqual(await owner.boundaries(replacement, signal), result);
  await lease.release();
});

test('copy indexes share a conditional remote range while retaining independent cancellation and fallback', async t => {
  const { owner } = fixture(t);
  const { copyIndex, requestRevision } = require('../server/remux-index');
  const bytes = await fs.promises.readFile(path.join(__dirname, '../assets/demo/sync-test.mp4'));
  let unblock,
    started,
    requests = 0,
    etag = '"revision"',
    shift = 0;
  const pending = new Promise(resolve => {
    started = resolve;
  });
  const release = new Promise(resolve => {
    unblock = resolve;
  });
  const source = {
    sourceKey: 'remote',
    sourceStart: 'movie',
    container: 'mp4',
    duration: 60,
    videoCodec: 'h264',
    fileSize: bytes.length,
    copyRevision: { etag },
    provider: {
      async request(_, { headers, signal }) {
        requests++;
        started();
        await release;
        signal.throwIfAborted();
        assert.equal(headers['If-Match'], '"revision"');
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
        return new Response(bytes.subarray(Number(from), Number(to) + 1), {
          status: 206,
          headers: {
            ETag: etag,
            'Content-Length': String(Number(to) - Number(from) + 1),
            'Content-Range': 'bytes ' + (Number(from) + shift) + '-' + to + '/' + bytes.length,
          },
        });
      },
    },
  };
  const signal = AbortSignal.timeout(10000);
  const first = new AbortController();
  const cancelled = assert.rejects(owner.boundaries(source, first.signal), { name: 'AbortError' });
  await pending;
  const second = owner.boundaries(source, signal);
  first.abort();
  unblock();
  await cancelled;
  const points = await second;
  assert.deepEqual(points, [0, 20.833333, 41.666667]);
  assert.equal(points.indexedCopy, true);
  assert.equal(requests, 1);

  shift = 1;
  assert.equal(await copyIndex(source, undefined, 12, signal), undefined, 'mispositioned bytes cannot be used');
  shift = 0;
  etag = '"new-revision"';
  await assert.rejects(requestRevision(source, { signal, headers: { Range: 'bytes=0-255' } }), /revision/);
  const probe = new Error('fallback probe selected');
  owner.open = async () => {
    throw probe;
  };
  const mismatched = { ...source, sourceKey: 'different' };
  await assert.rejects(owner.boundaries(mismatched, signal), probe);
  etag = '"revision"';
  const badDuration = { ...source, duration: 61 };
  await assert.rejects(owner.boundaries(badDuration, signal), probe);
  const edit = bytes.indexOf('elst');
  assert.ok(edit > 0);
  bytes.writeUInt32BE(2, edit + 8);
  assert.equal(await copyIndex(source, undefined, 12, signal), undefined, 'complex edits must use the probe');
});
