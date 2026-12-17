// @ts-check
/* Resumable download runner (Phase 4): implements the client protocol in docs/downloads.md for both
 * direct originals (Range + If-Range/ETag) and prepared/converted copies (following growing MKV files,
 * handling 416 Retry-After, restarting on attempt/ETag change, rewriting mutablePrefix on finish, and
 * verifying final size and SHA-256 in constant memory). Runs inside web/download-worker.js and in Node tests. */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

/** Constant-memory streaming SHA-256 (WebCrypto digest requires the whole file in RAM). */
export function createSha256() {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const block = new Uint8Array(64);
  let blockLen = 0;
  let totalBytes = 0;

  function compress(src, offset) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((src[j] << 24) | (src[j + 1] << 16) | (src[j + 2] << 8) | src[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0],
      b = h[1],
      c = h[2],
      d = h[3],
      e = h[4],
      f = h[5],
      g = h[6],
      hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return {
    update(chunk) {
      const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      let pos = 0;
      totalBytes += data.byteLength;
      if (blockLen > 0) {
        const need = 64 - blockLen;
        if (data.byteLength < need) {
          block.set(data, blockLen);
          blockLen += data.byteLength;
          return;
        }
        block.set(data.subarray(0, need), blockLen);
        compress(block, 0);
        pos = need;
        blockLen = 0;
      }
      while (pos + 64 <= data.byteLength) {
        compress(data, pos);
        pos += 64;
      }
      if (pos < data.byteLength) {
        block.set(data.subarray(pos), 0);
        blockLen = data.byteLength - pos;
      }
    },
    hex() {
      const totalBits = totalBytes * 8;
      const pad = new Uint8Array(blockLen < 56 ? 64 - blockLen : 128 - blockLen);
      pad[0] = 0x80;
      const high = Math.floor(totalBits / 0x100000000);
      const low = totalBits >>> 0;
      const view = new DataView(pad.buffer);
      view.setUint32(pad.length - 8, high, false);
      view.setUint32(pad.length - 4, low, false);
      this.update(pad);
      let out = '';
      for (let i = 0; i < 8; i++) out += h[i].toString(16).padStart(8, '0');
      return out;
    },
  };
}

export const normalizeEtag = value =>
  String(value || '')
    .trim()
    .replace(/^W\//i, '');

function parseContentRange(header) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(header || '').trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? undefined : Number(m[3]) };
}

async function readError(response, fallback) {
  try {
    const data = await response.json();
    if (data?.error) return data.error;
  } catch {}
  return fallback;
}

function sleep(ms, signal) {
  return /** @type {Promise<void>} */ (
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    })
  );
}

/**
 * @typedef {{
 *   write: (position: number, bytes: Uint8Array) => Promise<void>,
 *   truncate: (size: number) => Promise<void>,
 *   readChunk: (position: number, length: number) => Promise<Uint8Array>,
 *   size: () => Promise<number>,
 *   flush?: () => Promise<void>,
 *   close?: () => Promise<void>,
 * }} FileWriter
 */

/**
 * Run one resumable download (original or prepared/converted copy) to completion or pause/failure.
 * @param {{
 *   statusUrl: string,
 *   fileUrl: string,
 *   kind: 'original' | 'converted',
 *   prepared?: boolean,
 *   offset?: number,
 *   etag?: string,
 *   attempt?: number,
 *   writer: FileWriter,
 *   fetchFn?: typeof fetch,
 *   signal?: AbortSignal,
 *   pollIntervalMs?: number,
 *   onProgress?: (info: Record<string, any>) => void,
 * }} opts
 */
export async function runDownload(opts) {
  const fetchFn = opts.fetchFn || globalThis.fetch.bind(globalThis);
  const signal = opts.signal;
  const writer = opts.writer;
  const pollMs = opts.pollIntervalMs ?? 1000;
  const emit = info => opts.onProgress?.(info);

  let offset = Math.max(0, Number(opts.offset) || 0);
  let etag = opts.etag || '';
  let attempt = opts.attempt;
  let totalSize;
  let lastReportAt = 0;
  let speedBytes = 0;
  let speedStart = Date.now();
  let currentBps = 0;

  const trackSpeed = added => {
    speedBytes += added;
    const now = Date.now();
    const elapsed = now - speedStart;
    if (elapsed >= 500) {
      currentBps = Math.round((speedBytes * 1000) / elapsed);
      speedBytes = 0;
      speedStart = now;
    }
  };

  async function resetToZero() {
    offset = 0;
    await writer.truncate(0);
    // Saved now, so an interruption cannot bring the old copy's bytes back under the new one.
    if (writer.flush) await writer.flush();
    emit({ bytesDownloaded: 0 });
  }

  // A folder write is only saved when its file closes, so a closed tab can leave less than was recorded.
  if (offset > 0) offset = Math.min(offset, await writer.size());

  /** Stream a fetch response body into `writer` starting at `startPos`. */
  async function streamBody(response, startPos, progressBase) {
    let pos = startPos;
    const reader = response.body?.getReader?.();
    if (!reader) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength) {
        await writer.write(pos, buf);
        pos += buf.byteLength;
        trackSpeed(buf.byteLength);
      }
      return pos;
    }
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        await writer.write(pos, value);
        pos += value.byteLength;
        trackSpeed(value.byteLength);
        const now = Date.now();
        if (now - lastReportAt >= 200) {
          lastReportAt = now;
          emit({ ...progressBase, bytesDownloaded: Math.max(offset, pos), bytesPerSecond: currentBps });
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
    return pos;
  }

  /** Poll GET /api/downloads/:id and return status JSON. */
  async function fetchStatus() {
    const res = await fetchFn(opts.statusUrl, { credentials: 'same-origin', cache: 'no-store', signal });
    if (!res.ok) {
      const msg = await readError(res, `Download status failed (${res.status})`);
      throw Object.assign(new Error(msg), { status: res.status });
    }
    return res.json();
  }

  /** Verify final size and SHA-256 of the written file in 2 MiB chunks. */
  async function verifyIntegrity(expectedSize, expectedSha256) {
    emit({ status: 'verifying', bytesDownloaded: offset, size: expectedSize });
    if (writer.flush) await writer.flush();
    const actualSize = await writer.size();
    if (expectedSize !== undefined && actualSize !== expectedSize) {
      throw Object.assign(
        new Error(`Downloaded file size mismatch (expected ${expectedSize} bytes, got ${actualSize})`),
        { integrity: true },
      );
    }
    if (!expectedSha256) return;
    const hasher = createSha256();
    const CHUNK = 2 * 1024 * 1024;
    let pos = 0;
    while (pos < actualSize) {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      const chunk = await writer.readChunk(pos, Math.min(CHUNK, actualSize - pos));
      if (!chunk || !chunk.byteLength) break;
      hasher.update(chunk);
      pos += chunk.byteLength;
    }
    const digest = hasher.hex();
    if (digest !== expectedSha256.toLowerCase()) {
      throw Object.assign(new Error('Downloaded file failed integrity check'), { integrity: true });
    }
  }

  // First check status to discover whether this is a direct original or a prepared copy (converted or fetched).
  let status = await fetchStatus();
  const isPrepared =
    opts.prepared ||
    opts.kind === 'converted' ||
    status.status === 'queued' ||
    status.status === 'preparing' ||
    status.attempt !== undefined ||
    status.sha256 !== undefined;

  if (!isPrepared) {
    // Direct original: Range + If-Range with stable ETag.
    if (status.status === 'failed') throw new Error(status.reason || 'Download failed');
    totalSize = status.size;
    if (status.etag && etag && normalizeEtag(status.etag) !== normalizeEtag(etag)) {
      await resetToZero();
    }
    if (status.etag) etag = status.etag;

    // Loop handles transient retries or ETag restart cleanly.
    for (let retries = 0; retries < 3;) {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      /** @type {Record<string, string>} */
      const headers = {};
      if (offset > 0) {
        headers.Range = `bytes=${offset}-`;
        if (etag) headers['If-Range'] = etag;
      }
      const res = await fetchFn(opts.fileUrl, { credentials: 'same-origin', cache: 'no-store', headers, signal });
      if (res.status === 416) {
        // Already at or past EOF? Check size.
        if (totalSize && offset >= totalSize) break;
        await resetToZero();
        retries++;
        continue;
      }
      if (res.status === 503) {
        const wait = Math.min(10000, Math.max(1000, Number(res.headers.get('retry-after') || 2) * 1000));
        await sleep(wait, signal);
        retries++;
        continue;
      }
      if (!res.ok) {
        const msg = await readError(res, `Download failed (${res.status})`);
        throw Object.assign(new Error(msg), { status: res.status });
      }
      const respEtag = res.headers.get('etag');
      if (respEtag) etag = respEtag;
      if (res.status === 200) {
        if (offset > 0) await resetToZero();
        const len = Number(res.headers.get('content-length'));
        if (len > 0) totalSize = len;
        emit({ status: 'downloading', bytesDownloaded: offset, size: totalSize, etag });
        offset = await streamBody(res, 0, { status: 'downloading', size: totalSize, etag });
      } else if (res.status === 206) {
        const cr = parseContentRange(res.headers.get('content-range'));
        if (cr?.total) totalSize = cr.total;
        if (cr && cr.start !== offset) {
          await resetToZero();
          retries++;
          continue;
        }
        emit({ status: 'downloading', bytesDownloaded: offset, size: totalSize, etag });
        offset = await streamBody(res, offset, { status: 'downloading', size: totalSize, etag });
      }
      if (totalSize && offset < totalSize) {
        retries++;
        continue;
      }
      break;
    }
    if (writer.flush) await writer.flush();
    const finalSize = await writer.size();
    if (totalSize && finalSize !== totalSize) {
      throw Object.assign(new Error('Download ended before all bytes were received'), { retryable: true });
    }
    emit({ status: 'ready', bytesDownloaded: finalSize, size: finalSize, etag });
    return { size: finalSize, etag, bytesDownloaded: finalSize };
  }

  // Prepared copy (converted MKV or fetched original): follow growing file, handle attempt restarts,
  // rewrite mutablePrefix on ready, and verify SHA-256.
  for (;;) {
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    if (status.status === 'failed') {
      throw Object.assign(new Error(status.reason || 'Server preparation failed'), { serverFailed: true });
    }
    // Detect attempt or ETag change (e.g. server restarted mid-encode) -> start over from byte 0.
    const nextEtag = status.etag || '';
    if (
      (attempt !== undefined && status.attempt !== undefined && status.attempt !== attempt) ||
      (etag && nextEtag && normalizeEtag(etag) !== normalizeEtag(nextEtag))
    ) {
      await resetToZero();
    }
    if (status.attempt !== undefined) attempt = status.attempt;
    if (nextEtag) etag = nextEtag;

    if (status.status === 'queued') {
      emit({
        status: 'queued',
        bytesDownloaded: offset,
        written: 0,
        estimatedTotal: status.estimatedTotal,
        etag,
        attempt,
      });
      await sleep(pollMs, signal);
      status = await fetchStatus();
      continue;
    }

    const available = status.status === 'ready' ? status.size : status.written || 0;
    const progressBase = {
      status: status.status === 'ready' ? 'downloading' : 'preparing',
      bytesDownloaded: offset,
      written: available,
      size: status.status === 'ready' ? status.size : undefined,
      estimatedTotal: status.estimatedTotal,
      encodeSpeed: status.encodeSpeed,
      encodeProgress: status.progress,
      etag,
      attempt,
    };
    emit(progressBase);

    if (available > offset) {
      /** @type {Record<string, string>} */
      const headers = { Range: `bytes=${offset}-` };
      if (etag) headers['If-Match'] = etag;
      const res = await fetchFn(opts.fileUrl, { credentials: 'same-origin', cache: 'no-store', headers, signal });
      if (res.status === 412) {
        // Attempt changed between status poll and file read -> restart from 0.
        await resetToZero();
        etag = '';
        status = await fetchStatus();
        continue;
      }
      if (res.status === 416) {
        const wait = Math.min(5000, Math.max(300, Number(res.headers.get('retry-after') || 1) * 1000));
        await sleep(wait, signal);
        status = await fetchStatus();
        continue;
      }
      if (res.status === 503) {
        const wait = Math.min(10000, Math.max(1000, Number(res.headers.get('retry-after') || 2) * 1000));
        await sleep(wait, signal);
        status = await fetchStatus();
        continue;
      }
      if (!res.ok) {
        const msg = await readError(res, `Download failed (${res.status})`);
        throw Object.assign(new Error(msg), { status: res.status });
      }
      const respEtag = res.headers.get('etag');
      if (respEtag && etag && normalizeEtag(respEtag) !== normalizeEtag(etag)) {
        await resetToZero();
        etag = respEtag;
        status = await fetchStatus();
        continue;
      }
      if (respEtag) etag = respEtag;
      if (res.status === 200) {
        await resetToZero();
        offset = await streamBody(res, 0, progressBase);
      } else if (res.status === 206) {
        offset = await streamBody(res, offset, progressBase);
      }
    }

    if (status.status === 'ready' && offset >= status.size) {
      // Rewrite mutablePrefix (Matroska header + reserved Cues space finalized by FFmpeg at end).
      const prefix = Number(status.mutablePrefix) || 0;
      if (prefix > 0) {
        const endByte = Math.min(prefix, status.size) - 1;
        /** @type {Record<string, string>} */
        const headers = { Range: `bytes=0-${endByte}` };
        if (etag) headers['If-Match'] = etag;
        const res = await fetchFn(opts.fileUrl, { credentials: 'same-origin', cache: 'no-store', headers, signal });
        if (res.status === 412) {
          await resetToZero();
          etag = '';
          status = await fetchStatus();
          continue;
        }
        if (!res.ok) {
          const msg = await readError(res, `Could not finalize file header (${res.status})`);
          throw Object.assign(new Error(msg), { status: res.status });
        }
        const prefixBuf = new Uint8Array(await res.arrayBuffer());
        await writer.write(0, prefixBuf);
      }
      await verifyIntegrity(status.size, status.sha256);
      emit({
        status: 'ready',
        bytesDownloaded: status.size,
        size: status.size,
        etag,
        attempt,
        sha256: status.sha256,
        mutablePrefix: status.mutablePrefix,
      });
      return {
        size: status.size,
        etag,
        attempt,
        sha256: status.sha256,
        mutablePrefix: status.mutablePrefix,
        bytesDownloaded: status.size,
      };
    }

    if (status.status !== 'ready') {
      await sleep(pollMs, signal);
    }
    status = await fetchStatus();
  }
}
