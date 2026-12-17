'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');

function createMemoryWriter(initial = new Uint8Array(0)) {
  let buf = Buffer.from(initial);
  return {
    async write(position, bytes) {
      const data = Buffer.from(bytes);
      const end = position + data.length;
      if (end > buf.length) {
        const grown = Buffer.alloc(end);
        buf.copy(grown);
        buf = grown;
      }
      data.copy(buf, position);
    },
    async truncate(size) {
      buf = buf.subarray(0, size);
    },
    async readChunk(position, length) {
      return new Uint8Array(buf.subarray(position, position + length));
    },
    async size() {
      return buf.length;
    },
    bytes: () => Buffer.from(buf),
  };
}

function makeResponse(status, body, headers = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const raw =
    body instanceof Uint8Array
      ? body
      : typeof body === 'string'
        ? Buffer.from(body)
        : Buffer.from(JSON.stringify(body));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: name => map.get(name.toLowerCase()) ?? null },
    async json() {
      return JSON.parse(Buffer.from(raw).toString('utf8'));
    },
    async arrayBuffer() {
      return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array(raw) };
          },
          releaseLock() {},
        };
      },
    },
  };
}

describe('browser download runner and storage', () => {
  it('streaming SHA-256 matches Node crypto across empty, small, and multi-block chunked inputs', async () => {
    const { createSha256 } = await import('../web/download-runner.js');
    for (const payload of [Buffer.alloc(0), Buffer.from('hello uburoom'), randomBytes(131072 + 37)]) {
      const expected = createHash('sha256').update(payload).digest('hex');
      const hasher = createSha256();
      for (let i = 0; i < payload.length; i += 1013) {
        hasher.update(new Uint8Array(payload.subarray(i, i + 1013)));
      }
      assert.equal(hasher.hex(), expected);
    }
  });

  it('resumes an original download with Range + If-Range and restarts cleanly if ETag changes', async () => {
    const { runDownload } = await import('../web/download-runner.js');
    const full = randomBytes(4096);
    const partial = full.subarray(0, 1500);
    const writer = createMemoryWriter(partial);
    const seenHeaders = [];

    // Case 1: matching ETag resumes from byte 1500.
    const result = await runDownload({
      statusUrl: '/api/downloads/abc',
      fileUrl: '/api/downloads/abc/file',
      kind: 'original',
      offset: 1500,
      etag: '"o-v1"',
      writer,
      fetchFn: async (url, init = {}) => {
        if (url.endsWith('/abc')) return makeResponse(200, { status: 'ready', size: full.length, etag: '"o-v1"' });
        seenHeaders.push(init.headers || {});
        const slice = full.subarray(1500);
        return makeResponse(206, slice, {
          etag: '"o-v1"',
          'content-range': `bytes 1500-${full.length - 1}/${full.length}`,
          'content-length': slice.length,
        });
      },
    });
    assert.equal(result.size, full.length);
    assert.equal(seenHeaders[0].Range, 'bytes=1500-');
    assert.equal(seenHeaders[0]['If-Range'], '"o-v1"');
    assert.deepEqual(writer.bytes(), full);

    // Case 2: changed ETag forces full restart from byte 0.
    const v2 = randomBytes(3000);
    const writer2 = createMemoryWriter(partial);
    const result2 = await runDownload({
      statusUrl: '/api/downloads/abc',
      fileUrl: '/api/downloads/abc/file',
      kind: 'original',
      offset: 1500,
      etag: '"o-v1"',
      writer: writer2,
      fetchFn: async url => {
        if (url.endsWith('/abc')) return makeResponse(200, { status: 'ready', size: v2.length, etag: '"o-v2"' });
        return makeResponse(200, v2, { etag: '"o-v2"', 'content-length': v2.length });
      },
    });
    assert.equal(result2.size, v2.length);
    assert.equal(result2.etag, '"o-v2"');
    assert.deepEqual(writer2.bytes(), v2);
  });

  it('resumes from what was saved, not what was recorded, when an interrupted write was lost', async () => {
    const { runDownload } = await import('../web/download-runner.js');
    const full = randomBytes(4096);
    for (const saved of [0, 700]) {
      const writer = createMemoryWriter(full.subarray(0, saved));
      await runDownload({
        statusUrl: '/api/downloads/abc',
        fileUrl: '/api/downloads/abc/file',
        kind: 'original',
        offset: 1500,
        etag: '"o-v1"',
        writer,
        fetchFn: async (url, init = {}) => {
          if (url.endsWith('/abc')) return makeResponse(200, { status: 'ready', size: full.length, etag: '"o-v1"' });
          const start = Number(/bytes=(\d+)-/.exec(init.headers?.Range || '')?.[1] || 0);
          return makeResponse(start ? 206 : 200, full.subarray(start), {
            etag: '"o-v1"',
            'content-length': full.length - start,
            ...(start ? { 'content-range': `bytes ${start}-${full.length - 1}/${full.length}` } : {}),
          });
        },
      });
      assert.deepEqual(writer.bytes(), full);
    }
  });

  it('follows a growing converted copy, rewrites mutablePrefix on finish, and verifies SHA-256', async () => {
    const { runDownload } = await import('../web/download-runner.js');
    // Finalized MKV has a rewritten 128-byte header + Cues prefix, while bytes 128..4095 are immutable.
    const bodyTail = randomBytes(4096 - 128);
    const placeholderHeader = Buffer.alloc(128, 0xaa);
    const finalHeader = randomBytes(128);
    const growingBuf = Buffer.concat([placeholderHeader, bodyTail]);
    const finalBuf = Buffer.concat([finalHeader, bodyTail]);
    const expectedSha = createHash('sha256').update(finalBuf).digest('hex');

    let step = 0;
    const states = [
      { status: 'queued', attempt: 1, etag: 'W/"c-1-1"', written: 0, estimatedTotal: 4096 },
      {
        status: 'preparing',
        attempt: 1,
        etag: 'W/"c-1-1"',
        written: 2000,
        estimatedTotal: 4096,
        progress: 0.5,
        encodeSpeed: 2.4,
      },
      { status: 'ready', attempt: 1, etag: '"c-1-1"', size: finalBuf.length, sha256: expectedSha, mutablePrefix: 128 },
    ];
    const writer = createMemoryWriter();
    const statuses = [];

    const result = await runDownload({
      statusUrl: '/api/downloads/conv1',
      fileUrl: '/api/downloads/conv1/file',
      kind: 'converted',
      prepared: true,
      pollIntervalMs: 1,
      writer,
      onProgress: info => statuses.push(info.status),
      fetchFn: async (url, init = {}) => {
        if (url.endsWith('/conv1')) {
          const st = states[Math.min(step, states.length - 1)];
          step++;
          return makeResponse(200, st);
        }
        const range = init.headers?.Range || '';
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m[1]);
        const isFinal = step >= states.length;
        const src = isFinal ? finalBuf : growingBuf.subarray(0, 2000);
        const end = m[2] ? Math.min(Number(m[2]), src.length - 1) : src.length - 1;
        const slice = src.subarray(start, end + 1);
        return makeResponse(206, slice, {
          etag: isFinal ? '"c-1-1"' : 'W/"c-1-1"',
          'content-range': `bytes ${start}-${end}/${isFinal ? finalBuf.length : '*'}`,
          'content-length': slice.length,
        });
      },
    });

    assert.equal(result.size, finalBuf.length);
    assert.equal(result.sha256, expectedSha);
    assert.deepEqual(writer.bytes(), finalBuf);
    assert.ok(statuses.includes('queued'));
    assert.ok(statuses.includes('preparing'));
    assert.ok(statuses.includes('verifying'));
    assert.ok(statuses.includes('ready'));
  });

  it('rejects a converted copy that fails SHA-256 verification and reports server failure reasons', async () => {
    const { runDownload } = await import('../web/download-runner.js');
    const data = randomBytes(512);
    const writer = createMemoryWriter();
    await assert.rejects(
      () =>
        runDownload({
          statusUrl: '/api/downloads/badhash',
          fileUrl: '/api/downloads/badhash/file',
          kind: 'converted',
          prepared: true,
          pollIntervalMs: 1,
          writer,
          fetchFn: async url => {
            if (url.endsWith('/badhash'))
              return makeResponse(200, {
                status: 'ready',
                attempt: 1,
                etag: '"c-2-1"',
                size: 512,
                sha256: '0'.repeat(64),
              });
            return makeResponse(206, data, { etag: '"c-2-1"', 'content-range': 'bytes 0-511/512' });
          },
        }),
      err => err.integrity === true && /integrity/i.test(err.message),
    );

    await assert.rejects(
      () =>
        runDownload({
          statusUrl: '/api/downloads/failed',
          fileUrl: '/api/downloads/failed/file',
          kind: 'converted',
          prepared: true,
          writer: createMemoryWriter(),
          fetchFn: async () => makeResponse(200, { status: 'failed', reason: 'Encoder ran out of disk space' }),
        }),
      err => err.serverFailed === true && /disk space/i.test(err.message),
    );
  });

  it('manages FSA/OPFS storage selection, media matching, and account clearing without deleting user folder files', async () => {
    const { createDownloadStore, memoryBackend, mediaKey, sanitizeFileName } = await import('../web/download-store.js');
    assert.equal(sanitizeFileName('Movie: 2026 / Cut?.mkv'), 'Movie_ 2026 _ Cut_.mkv');

    const removedOpfs = [];
    const removedFsa = [];
    const fakeFsaDir = {
      name: 'MyMovies',
      async queryPermission() {
        return 'granted';
      },
      async requestPermission() {
        return 'granted';
      },
      async removeEntry(name) {
        removedFsa.push(name);
      },
    };
    const fakeOpfsDir = {
      async removeEntry(name) {
        removedOpfs.push(name);
      },
    };

    const store = createDownloadStore({
      backend: memoryBackend(),
      pickDirectory: async () => fakeFsaDir,
      getOpfsRoot: async () => fakeOpfsDir,
      persistStorage: async () => true,
      estimateStorage: async () => ({ quota: 500 * 1024 * 1024, usage: 50 * 1024 * 1024 }),
    });

    const cfg = await store.chooseFolder();
    assert.equal(cfg.mode, 'fsa');
    assert.equal(cfg.folderName, 'MyMovies');

    const quotaOk = await store.checkQuota(100 * 1024 * 1024);
    assert.equal(quotaOk.ok, true);
    const quotaTooBig = await store.checkQuota(400 * 1024 * 1024);
    assert.equal(quotaTooBig.ok, false);

    await store.useAccount('acc-1');
    await store.put({
      localId: 'conv-1',
      accountId: 'acc-1',
      serverId: 'plex-1',
      mediaId: '42',
      mediaKey: mediaKey('plex-1', '42'),
      title: 'Test Film',
      kind: 'converted',
      fileName: 'Test Film (1080p).mkv',
      storage: 'opfs',
      status: 'ready',
      bytesDownloaded: 1000,
      createdAt: 1,
      updatedAt: 1,
      completedAt: 10,
    });
    await store.put({
      localId: 'orig-1',
      accountId: 'acc-1',
      serverId: 'plex-1',
      mediaId: '42',
      mediaKey: mediaKey('plex-1', '42'),
      title: 'Test Film',
      kind: 'original',
      fileName: 'Test Film.mkv',
      storage: 'fsa',
      status: 'ready',
      bytesDownloaded: 2000,
      createdAt: 2,
      updatedAt: 2,
      completedAt: 20,
    });

    // Prefers original over converted for the same media identity.
    const matched = await store.findReady('plex-1', '42', 'acc-1');
    assert.equal(matched?.localId, 'orig-1');

    // Switching accounts clears records and OPFS files, but never deletes FSA user-folder files.
    await store.useAccount('acc-2');
    assert.equal((await store.list()).length, 0);
    assert.equal(removedFsa.length, 0);
  });

  it('HybridRangeReader serves downloaded bytes locally and falls back to HTTP for bytes beyond the download', async () => {
    const { HybridRangeReader } = await import('../web/ubuplayer.js');
    const full = randomBytes(8192);
    let localBytes = 2048;
    const httpCalls = [];
    const localCalls = [];
    const reader = new HybridRangeReader({
      fileSize: full.length,
      getLocalBytes: () => localBytes,
      readLocal: async (start, end) => {
        localCalls.push([start, end]);
        return new Uint8Array(full.subarray(start, end));
      },
      fallback: {
        size: full.length,
        async probe() {
          httpCalls.push(['probe']);
          return { fileSize: full.length, initialBytes: new Uint8Array(full.subarray(0, 1024)) };
        },
        async read(start, end) {
          httpCalls.push([start, end]);
          return new Uint8Array(full.subarray(start, end));
        },
        abort() {},
      },
    });

    // Range within downloaded prefix is served straight from local disk.
    const a = await reader.read(0, 1024);
    assert.deepEqual(Buffer.from(a), full.subarray(0, 1024));
    assert.equal(localCalls.length, 1);
    assert.equal(httpCalls.length, 0);

    // Range beyond downloaded prefix falls back to HTTP.
    const b = await reader.read(4096, 6144);
    assert.deepEqual(Buffer.from(b), full.subarray(4096, 6144));
    assert.equal(httpCalls.length, 1);

    // Once the download grows past 6144, that same range is served locally with no HTTP call.
    localBytes = 7000;
    const c = await reader.read(4096, 6144);
    assert.deepEqual(Buffer.from(c), full.subarray(4096, 6144));
    assert.equal(localCalls.length, 2);
    assert.equal(httpCalls.length, 1);
  });
});
