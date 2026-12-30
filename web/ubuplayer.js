// @ts-check
import * as uburoomPlayback from './playback-policy.js';

/* UbuPlayer: Native WebCodecs + AudioWorklet + OffscreenCanvas client media engine.
 * Drives `/ubuplayer-worker.js` and `/ubuplayer-worklet.js` over either a local File/Blob
 * or an HTTP Range URL without any hidden `<video>` element or MediaSource SourceBuffers.
 * Hardware audio output drives covered intervals. Video without sound uses monotonic time.
 */

export const HTTP_CHUNK_BYTES = 4 * 1024 * 1024;
const SAMPLE_RATE = 48000;
const PROBE_TIMEOUT_MS = 15000;
const SUBTITLE_TIMEOUT_MS = 16000; // Allow the renderer's 15 s startup timeout to surface first.
const PREPARED_WORKER_TTL_MS = 30000;

/**
 * Scale UbuPlayer's memory budgets to device RAM (or an explicit user preset) so 4K remuxes
 * get generous lookahead and seek history on desktop without risking tab OOMs on low-memory devices.
 * Note: Chromium caps `navigator.deviceMemory` at 8 GB for privacy, so the default
 * desktop tier (8 GB or unreported) gets 160 MB packets + 32 MB worker blocks + 192 MB HTTP cache.
 * @param {number} [deviceMemoryGb]
 * @param {'auto' | 'large' | 'max' | string} [preset]
 */
export function ubuPlayerBufferBudget(
  deviceMemoryGb = /** @type {Navigator & {deviceMemory?: number}} */ (globalThis.navigator)?.deviceMemory,
  preset = 'auto',
) {
  if (preset === 'large') {
    return {
      maxVideoPacketBytes: 256 * 1024 * 1024,
      maxCachedBlocks: 48,
      maxHttpChunks: 128,
      aheadSeconds: 60,
    };
  }
  if (preset === 'max') {
    return {
      maxVideoPacketBytes: 384 * 1024 * 1024,
      maxCachedBlocks: 64,
      maxHttpChunks: 256,
      aheadSeconds: 120,
    };
  }
  const mem = Number(deviceMemoryGb);
  if (Number.isFinite(mem) && mem > 0 && mem <= 4) {
    return {
      maxVideoPacketBytes: 96 * 1024 * 1024,
      maxCachedBlocks: 24,
      maxHttpChunks: 16,
      aheadSeconds: 30,
    };
  }
  if (Number.isFinite(mem) && mem >= 16) {
    return {
      maxVideoPacketBytes: 160 * 1024 * 1024,
      maxCachedBlocks: 32,
      maxHttpChunks: 64,
      aheadSeconds: 30,
    };
  }
  return {
    maxVideoPacketBytes: 160 * 1024 * 1024,
    maxCachedBlocks: 32,
    maxHttpChunks: 48,
    aheadSeconds: 30,
  };
}

/**
 * Merge historical cached time spans with the active demux window into sorted,
 * non-overlapping `[start, end]` pairs clamped to `[0, duration]`.
 * @param {Array<{ start: number, end: number }>} spans
 * @param {number} activeStart
 * @param {number} activeEnd
 * @param {number} [duration]
 * @param {number} [gapTolerance]
 * @returns {Array<[number, number]>}
 */
export function mergeBufferedRanges(spans, activeStart, activeEnd, duration = 0, gapTolerance = 0.25) {
  const cap = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  /** @type {Array<[number, number]>} */
  const raw = [];
  if (Array.isArray(spans)) {
    for (const s of spans) {
      if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
      const a = Math.max(0, Math.min(cap, s.start));
      const b = Math.max(0, Math.min(cap, s.end));
      if (b > a) raw.push([a, b]);
    }
  }
  if (Number.isFinite(activeStart) && Number.isFinite(activeEnd)) {
    const a = Math.max(0, Math.min(cap, activeStart));
    const b = Math.max(0, Math.min(cap, activeEnd));
    if (b > a) raw.push([a, b]);
  }
  if (raw.length === 0) return [];
  raw.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  /** @type {Array<[number, number]>} */
  const merged = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = raw[i];
    if (cur[0] <= prev[1] + gapTolerance) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }
  return merged;
}
const workletModulesLoaded = new WeakMap();
const STEREO_LAYOUT = 0x3;
const LAYOUT_5_1 = 0x60f; // FL FR FC LFE SL SR
const LAYOUT_7_1 = 0x63f; // FL FR FC LFE BL BR SL SR
const LAYOUT_CHANNELS = new Map([
  [STEREO_LAYOUT, 2],
  [LAYOUT_5_1, 6],
  [LAYOUT_7_1, 8],
]);
// Players currently holding each context's destination at a discrete surround channel count.
const destinationClaims = new WeakMap();

/**
 * Speaker layout UbuPlayer sends to this context's output: the device's own 5.1 or 7.1 for
 * `auto`, stereo for `stereo` or for devices that report fewer than six channels.
 * @param {BaseAudioContext | null | undefined} audioContext
 * @param {string} [preference]
 */
export function speakerLayoutFor(audioContext, preference = 'auto') {
  if (preference === 'stereo') return STEREO_LAYOUT;
  const max = Number(audioContext?.destination?.maxChannelCount) || 2;
  return max >= 8 ? LAYOUT_7_1 : max >= 6 ? LAYOUT_5_1 : STEREO_LAYOUT;
}

/** Plain speaker label (`Stereo`, `5.1`, `7.1`) for a layout. */
export function speakerLayoutLabel(layout) {
  return layout === LAYOUT_7_1 ? '7.1' : layout === LAYOUT_5_1 ? '5.1' : 'Stereo';
}

/** Hold the destination at `channels` discrete channels; restored when the last holder releases. */
function claimDestination(audioContext, channels) {
  const dest = audioContext.destination;
  let claim = destinationClaims.get(audioContext);
  if (!claim) {
    claim = { holders: 0, channelCount: dest.channelCount, channelInterpretation: dest.channelInterpretation };
    destinationClaims.set(audioContext, claim);
  }
  dest.channelCount = channels;
  dest.channelInterpretation = 'discrete';
  claim.holders++;
}

function releaseDestination(audioContext) {
  const claim = destinationClaims.get(audioContext);
  if (!claim || --claim.holders > 0) return;
  destinationClaims.delete(audioContext);
  try {
    audioContext.destination.channelCount = claim.channelCount;
    audioContext.destination.channelInterpretation = claim.channelInterpretation;
  } catch {}
}

function createAbortError() {
  if (typeof DOMException === 'function') return new DOMException('Aborted', 'AbortError');
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export class BlobRangeReader {
  constructor(file) {
    this.file = file;
    this.size = file.size;
  }
  async probe() {
    const end = Math.min(this.size, 1024 * 1024);
    const bytes = new Uint8Array(await this.file.slice(0, end).arrayBuffer());
    return { fileSize: this.size, initialBytes: bytes };
  }
  async read(start, end) {
    if (start >= this.size || end <= start) return new Uint8Array(0);
    const buf = await this.file.slice(start, Math.min(this.size, end)).arrayBuffer();
    return new Uint8Array(buf);
  }
  hasChunk(chunkIdx) {
    return Number.isInteger(chunkIdx) && chunkIdx >= 0 && chunkIdx * HTTP_CHUNK_BYTES < this.size;
  }
  abort() {}
}

/**
 * Hybrid range reader: serves byte ranges already downloaded to disk (`end <= getLocalBytes()`)
 * straight from the local partial file, and falls back to HTTP Range requests for bytes beyond
 * what has been downloaded so far.
 */
export class HybridRangeReader {
  constructor({ readLocal, getLocalBytes, fallback, fileSize = 0 }) {
    this.readLocal = readLocal;
    this.getLocalBytes = getLocalBytes;
    this.fallback = fallback;
    this.rangeBytes = fallback?.rangeBytes;
    this.size = Number(fileSize) > 0 ? Number(fileSize) : fallback?.size;
  }
  hasChunk(chunkIdx) {
    if (!Number.isInteger(chunkIdx) || chunkIdx < 0) return false;
    const localBytes = Number(this.getLocalBytes?.()) || 0;
    const chunkEnd =
      this.size > 0 ? Math.min(this.size, (chunkIdx + 1) * HTTP_CHUNK_BYTES) : (chunkIdx + 1) * HTTP_CHUNK_BYTES;
    if (chunkIdx * HTTP_CHUNK_BYTES < localBytes && chunkEnd <= localBytes) return true;
    return typeof this.fallback?.hasChunk === 'function' ? this.fallback.hasChunk(chunkIdx) : false;
  }
  async probe() {
    const localBytes = Number(this.getLocalBytes?.()) || 0;
    const knownSize = Number(this.size) || 0;
    const probeSpan = knownSize > 0 ? Math.min(knownSize, 1024 * 1024) : 1024 * 1024;
    if (knownSize > 0 && localBytes >= probeSpan) {
      const local = await this.readLocal(0, probeSpan).catch(() => null);
      if (local && local.byteLength >= probeSpan) {
        return { fileSize: knownSize, initialBytes: local };
      }
    }
    const probed = await this.fallback.probe();
    if (probed?.fileSize > 0) this.size = probed.fileSize;
    return probed;
  }
  async read(start, end) {
    if (end <= start) return new Uint8Array(0);
    const localBytes = Number(this.getLocalBytes?.()) || 0;
    const clampedEnd = this.size > 0 ? Math.min(this.size, end) : end;
    if (clampedEnd <= localBytes) {
      const local = await this.readLocal(start, clampedEnd).catch(() => null);
      if (local && local.byteLength >= clampedEnd - start) return local;
    }
    return this.fallback.read(start, end);
  }
  abortSpeculative() {
    this.fallback?.abortSpeculative?.();
  }
  abort() {
    this.fallback?.abort?.();
  }
}

const PROBE_BYTES = 1024 * 1024;

/**
 * @typedef {{ buf: Uint8Array | null, received: number, waiters: Set<{ need: number, resolve: (b: Uint8Array) => void }>, notify: () => void }} ChunkProgress
 */

/** @returns {ChunkProgress} */
function chunkProgress() {
  return {
    buf: null,
    received: 0,
    waiters: new Set(),
    notify() {
      for (const waiter of [...this.waiters]) {
        if (this.received >= waiter.need && this.buf) {
          this.waiters.delete(waiter);
          waiter.resolve(this.buf);
        }
      }
    },
  };
}

/**
 * Read a range response into one buffer, publishing how much has arrived after every piece.
 * @param {ReadableStream<Uint8Array>} body
 * @param {number} expected
 * @param {ChunkProgress} [progress]
 */
async function readBodyInto(body, expected, progress) {
  const reader = body.getReader();
  const buf = new Uint8Array(expected);
  let received = 0;
  if (progress) progress.buf = buf;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (received + value.byteLength > buf.length) {
        await reader.cancel().catch(() => {});
        throw new Error('Media server exceeded the requested byte-range.');
      }
      buf.set(value, received);
      received += value.byteLength;
      if (progress) {
        progress.received = received;
        // A complete slot is available only after the stream confirms its length.
        if (received < expected) progress.notify();
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  return received === buf.length ? buf : buf.subarray(0, received);
}

export class HttpRangeReader {
  /**
   * @param {string} url
   * @param {{ direct?: boolean, fileSize?: number, duration?: number, signal?: AbortSignal, maxChunks?: number, onEvict?: (evicted: number[]) => void }} [options]
   */
  constructor(url, { direct = false, fileSize, duration, signal, maxChunks, onEvict } = {}) {
    this.url = url;
    this.direct = direct;
    this.size = Number(fileSize) > 0 ? Number(fileSize) : undefined;
    // When a chunk spans over four seconds of media, a cold seek can spend seconds
    // downloading an unused prefix. Keep the same cache coordinates and byte budget.
    this.rangeBytes =
      this.size > HTTP_CHUNK_BYTES &&
      Number.isFinite(duration) &&
      duration > 0 &&
      this.size / duration < HTTP_CHUNK_BYTES / 4
        ? PROBE_BYTES
        : HTTP_CHUNK_BYTES;
    this.rangesPerChunk = HTTP_CHUNK_BYTES / this.rangeBytes;
    this.signal = signal;
    this.maxChunks = Math.max(1, Math.floor(Number(maxChunks) || ubuPlayerBufferBudget().maxHttpChunks));
    this.onEvict = typeof onEvict === 'function' ? onEvict : null;
    this.etag = undefined;
    this.chunks = new Map();
    this.inflight = new Map();
    this.inflightControllers = new Set();
  }
  setMaxChunks(maxChunks) {
    this.maxChunks = Math.max(1, Math.floor(Number(maxChunks) || ubuPlayerBufferBudget().maxHttpChunks));
    this.trimCache();
  }
  trimCache() {
    /** @type {number[]} */
    const evicted = [];
    while (this.chunks.size > this.maxChunks * this.rangesPerChunk) {
      const oldest = this.chunks.keys().next().value;
      this.chunks.delete(oldest);
      evicted.push(Math.floor(oldest / this.rangesPerChunk));
    }
    if (evicted.length > 0 && typeof this.onEvict === 'function') {
      this.onEvict(evicted);
    }
  }
  hasChunk(chunkIdx) {
    if (this.rangesPerChunk === 1) return this.chunks.has(chunkIdx);
    const first = chunkIdx * this.rangesPerChunk;
    const end = Math.min(first + this.rangesPerChunk, Math.ceil(this.size / this.rangeBytes));
    for (let i = first; i < end; i++) {
      if (this.chunks.get(i)?.length !== Math.min(this.rangeBytes, this.size - i * this.rangeBytes)) return false;
    }
    return first < end;
  }
  /**
   * @param {string} rangeHeader
   * @param {AbortSignal} [extraSignal]
   * @returns {RequestInit}
   */
  fetchInit(rangeHeader, extraSignal) {
    const signals = [this.signal, extraSignal, AbortSignal.timeout(this.direct ? 10000 : 35000)].filter(Boolean);
    return {
      headers: { Range: rangeHeader },
      ...(this.direct
        ? { mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' }
        : { credentials: 'same-origin' }),
      signal: AbortSignal.any(signals),
    };
  }
  /**
   * @param {number} start
   * @param {number} endInclusive
   * @param {AbortSignal} [extraSignal]
   * @param {ChunkProgress} [progress] Filled as a range response arrives, so reads need not wait
   *   for the whole span (see bytesUpTo).
   * @returns {Promise<Uint8Array>}
   */
  async fetchSpan(start, endInclusive, extraSignal, progress) {
    let response;
    try {
      response = await fetch(this.url, this.fetchInit(`bytes=${start}-${endInclusive}`, extraSignal));
    } catch (err) {
      if (this.direct && err?.name !== 'AbortError') err.kind = 'direct-failed';
      throw err;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      /** @type {Error & { status?: number, kind?: string }} */
      const error = new Error(
        response.status === 412
          ? 'Underlying media file changed during playback.'
          : 'Media stream byte range could not load.',
      );
      error.status = response.status;
      if (response.status === 412) error.kind = 'source-changed';
      else if (this.direct) error.kind = 'direct-failed';
      else if ([401, 403].includes(response.status)) error.kind = 'grant-expired';
      throw error;
    }
    try {
      const etag = response.headers.get('etag');
      const changed = () =>
        Object.assign(new Error('Underlying media file changed during playback.'), { kind: 'source-changed' });
      if (this.etag && etag && this.etag !== etag) throw changed();
      const header = response.headers.get('content-range');
      const len = response.headers.get('content-length');
      const invalid = () => new Error('Media server returned an invalid byte-range.');
      const whole = response.status === 200;
      let size = this.size;
      if (whole) {
        if (start !== 0 || header || size > HTTP_CHUNK_BYTES) throw invalid();
        if (!size && len !== null) size = Number(len);
      } else {
        if (response.status !== 206) throw invalid();
        if (header !== null) {
          const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
          if (!match) throw invalid();
          const total = Number(match[3]);
          if (size && size !== total) throw changed();
          size = total;
          if (Number(match[1]) !== start || Number(match[2]) !== Math.min(endInclusive, size - 1)) throw invalid();
        } else if (!this.direct || !size) {
          // Cross-origin Plex may hide Content-Range. Its selected part must supply the size.
          throw invalid();
        }
      }
      if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) throw invalid();
      const expected = whole ? size : Math.min(endInclusive + 1, size) - start;
      if (
        !response.body ||
        (expected !== undefined && (expected <= 0 || expected > HTTP_CHUNK_BYTES)) ||
        (len !== null && Number(len) !== expected)
      )
        throw invalid();
      // Validate coordinates and total before publishing any prefix to the decoder.
      if (etag) this.etag = etag;
      if (size) this.size = size;
      const bytes = await readBodyInto(response.body, expected ?? HTTP_CHUNK_BYTES, whole ? undefined : progress);
      if (!bytes.length || (expected !== undefined && bytes.length !== expected)) throw invalid();
      if (!this.size) this.size = bytes.length;
      return bytes;
    } catch (error) {
      if (!response.bodyUsed) await response.body?.cancel?.().catch(() => {});
      if (this.direct && error?.name !== 'AbortError' && !error.kind) error.kind = 'direct-failed';
      throw error;
    }
  }
  async probe() {
    // Only the first megabyte is needed to open the file; the rest of chunk 0 keeps arriving.
    const head = await this.bytesUpTo(0, PROBE_BYTES);
    if (!this.size) throw new Error('Could not determine media file byte length for range playback.');
    const initial = head.subarray(0, Math.min(this.size, PROBE_BYTES)).slice();
    return { fileSize: this.size, initialBytes: initial };
  }
  /**
   * Serve the first `need` bytes of a range while the rest is still downloading.
   * Bytes past `need` may not have arrived yet.
   * @param {number} chunkIdx
   * @param {number} need
   * @returns {Promise<Uint8Array>}
   */
  async bytesUpTo(chunkIdx, need) {
    const full = this.getChunk(chunkIdx);
    const progress = this.inflight.get(chunkIdx)?.progress;
    if (!progress) return full;
    if (progress.buf && progress.received >= need && need < progress.buf.length) {
      // Late errors invalidate the slot even when this caller used only an earlier prefix.
      void full.catch(() => {});
      return progress.buf;
    }
    return new Promise((resolve, reject) => {
      const waiter = { need, resolve };
      progress.waiters.add(waiter);
      full.then(
        bytes => {
          progress.waiters.delete(waiter);
          resolve(bytes);
        },
        err => {
          progress.waiters.delete(waiter);
          reject(err);
        },
      );
    });
  }
  storeChunk(chunkIdx, bytes) {
    if (this.chunks.has(chunkIdx)) this.chunks.delete(chunkIdx);
    this.chunks.set(chunkIdx, bytes);
    this.trimCache();
  }
  async getChunk(chunkIdx, { speculative = false } = {}) {
    if (this.chunks.has(chunkIdx)) {
      const hit = this.chunks.get(chunkIdx);
      this.chunks.delete(chunkIdx);
      this.chunks.set(chunkIdx, hit);
      return hit;
    }
    const existing = this.inflight.get(chunkIdx);
    if (existing) {
      if (!speculative && existing.speculative) {
        existing.speculative = false;
        if (existing.controller) this.inflightControllers.delete(existing.controller);
      }
      return existing.promise;
    }
    const start = chunkIdx * this.rangeBytes;
    if (this.size && start >= this.size) return new Uint8Array(0);
    const endInclusive = this.size ? Math.min(this.size - 1, start + this.rangeBytes - 1) : start + this.rangeBytes - 1;
    const controller = speculative && typeof AbortController === 'function' ? new AbortController() : null;
    const entry = { promise: null, controller, speculative: Boolean(speculative), progress: chunkProgress() };
    if (controller && entry.speculative) this.inflightControllers.add(controller);
    const req = this.fetchSpan(start, endInclusive, controller?.signal, entry.progress)
      .then(bytes => {
        this.storeChunk(chunkIdx, bytes);
        return bytes;
      })
      .finally(() => {
        if (controller) this.inflightControllers.delete(controller);
        if (this.inflight.get(chunkIdx) === entry) this.inflight.delete(chunkIdx);
      });
    entry.promise = req;
    this.inflight.set(chunkIdx, entry);
    return req;
  }
  async read(start, end) {
    if (this.size && start >= this.size) return new Uint8Array(0);
    const clampedEnd = this.size ? Math.min(this.size, end) : end;
    if (clampedEnd <= start) return new Uint8Array(0);
    const firstChunk = Math.floor(start / this.rangeBytes);
    const lastChunk = Math.floor((clampedEnd - 1) / this.rangeBytes);
    const parts = [];
    let total = 0;
    for (let idx = firstChunk; idx <= lastChunk; idx++) {
      const chunkStart = idx * this.rangeBytes;
      const chunk = await this.bytesUpTo(idx, Math.min(this.rangeBytes, clampedEnd - chunkStart));
      const relStart = Math.max(0, start - chunkStart);
      const relEnd = Math.min(chunk.length, clampedEnd - chunkStart);
      if (relEnd > relStart) {
        const sub = chunk.subarray(relStart, relEnd);
        parts.push(sub);
        total += sub.length;
      }
    }
    // Don't compete with the bytes needed to resume on a slower stream.
    if (
      this.rangesPerChunk === 1 &&
      firstChunk === lastChunk &&
      this.size &&
      (lastChunk + 1) * HTTP_CHUNK_BYTES < this.size
    ) {
      if (!this.chunks.has(lastChunk + 1) && !this.inflight.has(lastChunk + 1)) {
        void this.getChunk(lastChunk + 1, { speculative: true }).catch(() => {});
      }
    }
    if (parts.length === 1) return parts[0].slice();
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }
  abortSpeculative() {
    if (!this.inflightControllers) return;
    for (const controller of [...this.inflightControllers]) {
      try {
        controller.abort();
      } catch {}
    }
    this.inflightControllers.clear();
  }
  abort() {
    this.abortSpeculative();
    this.chunks.clear();
    this.inflight.clear();
  }
}

let gpuWarmup = null;

/**
 * Ask this page for a WebGPU adapter once, ahead of any UbuPlayer. The first adapter request in a
 * page starts WebGPU in the browser's GPU process (about 400 ms measured on Chrome 158 / Windows),
 * and the player's worker pays that at every start unless the page already holds an adapter, after
 * which the worker's request takes about 50 ms. The adapter is kept, so the warm-up lasts.
 * @returns {Promise<unknown> | null}
 */
export function warmUbuPlayerGpu() {
  if (gpuWarmup) return gpuWarmup;
  const gpu = typeof navigator === 'undefined' ? null : /** @type {any} */ (navigator).gpu;
  if (typeof gpu?.requestAdapter !== 'function') return null;
  gpuWarmup = Promise.resolve()
    .then(() => gpu.requestAdapter({ powerPreference: 'high-performance' }))
    .catch(() => null);
  return gpuWarmup;
}

async function ensureWorkletModule(audioContext) {
  let pending = workletModulesLoaded.get(audioContext);
  if (!pending) {
    pending = audioContext.audioWorklet.addModule('/ubuplayer-worklet.js');
    workletModulesLoaded.set(audioContext, pending);
    pending.catch(() => workletModulesLoaded.delete(audioContext));
  }
  return pending;
}

/**
 * Probe a local File/Blob via `ubuplayer-worker.js` without loading `/vendor/libav/*`
 * on the main thread or when `ubuplayer` is disabled.
 * When `keepPrepared` is true, returns a bounded one-shot `prepared` handle that
 * `UbuPlayer` can promote directly into playback without re-initializing LibAV demux.
 * @param {Blob} file
 * @param {{reader?: Pick<BlobRangeReader, "probe" | "read">, ubuplayerEnabled?: boolean, keepPrepared?: boolean, probeTimeoutMs?: number, preparedTimeoutMs?: number, signal?: AbortSignal}} [options]
 */
export async function probeLocalFile(file, options = {}) {
  if (options?.ubuplayerEnabled === false) {
    throw new Error('UbuPlayer client playback is disabled.');
  }
  const signal = options?.signal;
  if (signal?.aborted) throw createAbortError();
  const reader = options.reader || new BlobRangeReader(file);
  const { fileSize, initialBytes } = await reader.probe();
  if (signal?.aborted) throw createAbortError();
  const keepPrepared = Boolean(options?.keepPrepared);
  const probeTimeoutMs =
    Number.isFinite(options?.probeTimeoutMs) && Number(options.probeTimeoutMs) >= 0
      ? Number(options.probeTimeoutMs)
      : PROBE_TIMEOUT_MS;
  const worker = new Worker('/ubuplayer-worker.js', { type: 'module' });
  return new Promise((resolve, reject) => {
    let settled = false;
    let workerClosed = false;
    let workerErrored = false;
    let probeDone = false;
    const closeWorker = ({ immediate = false } = {}) => {
      if (workerClosed) return;
      workerClosed = true;
      worker.onerror = null;
      worker.onmessage = null;
      if (immediate) {
        worker.terminate();
        return;
      }
      try {
        worker.postMessage({ type: 'close' });
      } catch {}
      setTimeout(() => worker.terminate(), 50);
    };
    const stopDeadline = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const settleReject = (err, closeOpts) => {
      if (settled) return;
      settled = true;
      stopDeadline();
      closeWorker(closeOpts);
      reject(err);
    };
    const settleResolve = value => {
      if (settled) return;
      settled = true;
      stopDeadline();
      resolve(value);
    };
    const onAbort = () => settleReject(createAbortError());
    const timer = setTimeout(() => {
      settleReject(new Error('Timed out reading local file headers.'), { immediate: !probeDone });
    }, probeTimeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onerror = ev => {
      workerErrored = true;
      if (probeDone) {
        closeWorker();
        return;
      }
      settleReject(ev.error || new Error(ev.message || 'Could not inspect local file.'));
    };
    worker.onmessage = async event => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'read') {
        try {
          const bytes = await reader.read(msg.start, msg.end);
          if (!workerClosed) {
            worker.postMessage({ type: 'readResult', id: msg.id, bytes: bytes.buffer }, [bytes.buffer]);
          }
        } catch (err) {
          if (!workerClosed) {
            worker.postMessage({ type: 'readResult', id: msg.id, error: err.message });
          }
        }
      } else if (msg.type === 'probed') {
        if (settled || probeDone) return;
        probeDone = true;
        if (!keepPrepared) closeWorker();
        let webCodecsSupported = typeof VideoDecoder === 'function' && Boolean(msg.video?.webCodecsCodec);
        if (webCodecsSupported && typeof VideoDecoder.isConfigSupported === 'function') {
          try {
            const check = await VideoDecoder.isConfigSupported({
              codec: msg.video.webCodecsCodec,
              codedWidth: msg.video.width || 1920,
              codedHeight: msg.video.height || 1080,
            });
            webCodecsSupported = Boolean(check?.supported);
          } catch {
            webCodecsSupported = false;
          }
        }
        if (settled) return;
        if (signal?.aborted) {
          settleReject(createAbortError());
          return;
        }
        if (!keepPrepared || !webCodecsSupported || workerErrored || workerClosed) {
          closeWorker();
          settleResolve({
            ...msg,
            fileSize,
            webCodecsSupported,
            mseSupported: webCodecsSupported,
            ...(keepPrepared ? { prepared: null } : {}),
          });
          return;
        }
        stopDeadline();
        let disposed = false;
        let claimed = false;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let idleTimer = null;
        const dispose = () => {
          if (disposed || claimed) return;
          disposed = true;
          if (idleTimer !== null) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
          closeWorker();
        };
        const ttlMs =
          Number.isFinite(options?.preparedTimeoutMs) && Number(options.preparedTimeoutMs) >= 0
            ? Number(options.preparedTimeoutMs)
            : PREPARED_WORKER_TTL_MS;
        idleTimer = setTimeout(dispose, ttlMs);
        worker.onerror = () => dispose();
        worker.onmessage = ev => {
          if (ev?.data?.type === 'error') dispose();
        };
        const prepared = {
          file,
          fileSize,
          isReady: () => !disposed && !claimed && !workerClosed,
          claim(expectedFile) {
            if (disposed || claimed || workerClosed || expectedFile !== file) return null;
            claimed = true;
            if (idleTimer !== null) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
            worker.onerror = null;
            worker.onmessage = null;
            return { worker, reader, fileSize };
          },
          dispose,
        };
        settleResolve({ ...msg, fileSize, webCodecsSupported, mseSupported: webCodecsSupported, prepared });
      } else if (msg.type === 'error') {
        workerErrored = true;
        if (probeDone) {
          closeWorker();
          return;
        }
        settleReject(new Error(msg.message || 'Unsupported media file.'));
      }
    };
    worker.postMessage(
      {
        type: 'init',
        probeOnly: true,
        fileSize,
        initialBytes: initialBytes.buffer,
      },
      [initialBytes.buffer],
    );
  });
}

export class UbuPlayer {
  /**
   * @param {HTMLCanvasElement | null} canvasElement
   * @param {{file?: Blob, prepared?: {claim?: (file: Blob) => {worker: Worker, reader: any, fileSize: number} | null, dispose?: () => void} | null, url?: string, direct?: boolean, fileSize?: number}} input
   * @param {()=>number} target
   * @param {(message: string, error?: any)=>void} failed
   * @param {Record<string, any>} [options]
   */
  constructor(canvasElement, input, target, failed, options = {}) {
    this.canvasElement = canvasElement;
    this.input = input;
    this.target = target;
    this.failed = failed;
    this.options = options;
    this.abort = new AbortController();
    this.destroyed = false;
    this.held = false;

    this.seekGen = 0;
    this.audioGen = 0;
    this.subGen = 0;
    /** @type {{ resolve: (accepted: boolean) => void, timer: ReturnType<typeof setTimeout>, abort: AbortController } | undefined} */
    this.subtitleRequest = undefined;

    this._readyState = 0;
    this._duration = Number(options.duration) > 0 ? Number(options.duration) : NaN;
    this._paused = true;
    this._ended = false;
    this._seeking = false;
    this._playbackRate = 1.0;
    this._volume = Number.isFinite(options.volume) ? Math.max(0, Math.min(1, options.volume)) : 1.0;
    this._muted = Boolean(options.muted);

    this.videoWidth = 0;
    this.videoHeight = 0;
    this.totalVideoFrames = 0;
    this.droppedVideoFrames = 0;
    this.bufferedStart = 0;
    this.bufferedEnd = 0;
    this.bufferPreset =
      options.bufferPreset === 'large' || options.bufferPreset === 'max' ? options.bufferPreset : 'auto';
    this.bufferBudget = ubuPlayerBufferBudget(options.deviceMemory, this.bufferPreset);
    /** @type {Array<{ start: number, end: number, minChunk: number, maxChunk: number }>} */
    this.cachedTimeSpans = [];
    /** @type {Array<[number, number]>} */
    this.bufferedRanges = [];
    this.resetDrain();
    this.hasAudioTrack = true;
    this.wakeLockStarted = false;
    this.screenWakeLock = createPlayerWakeLock(canvasElement, () => ({
      enabled: this.options.screenWakeLock !== false,
      video: this.videoWidth > 0 && this.videoHeight > 0,
      audible: this.hasAudioTrack && !!this.selectedAudioId && !this._muted && this._volume > 0,
    }));

    this.selectedAudioId = options.audioId || null;
    this.selectedSubtitleId = options.subtitleId || null;
    this.audioMode = ['normal', 'dialogue', 'night'].includes(options.audioMode) ? options.audioMode : 'normal';
    this.audioOutput = options.audioOutput === 'stereo' ? 'stereo' : 'auto';
    this.targetHdr = Boolean(options.targetHdr);
    this.peakDetect = options.peakDetect !== false;
    this.debandMode = options.debandMode === 'on' || options.debandMode === 'off' ? options.debandMode : 'auto';
    this.scalingMode = options.scalingMode === 'standard' ? 'standard' : 'high';
    this.viewportObserver = null;
    this._lastViewportW = 0;
    this._lastViewportH = 0;
    this.surroundDialogueActive = false;
    // Layout of the worklet node and the destination it feeds; activeOutputLayout is what the
    // current track actually plays as (stereo tracks stay stereo on surround speakers).
    this.outputLayout = STEREO_LAYOUT;
    this.activeOutputLayout = STEREO_LAYOUT;
    this.claimedDestination = false;
    this.audioPassthrough = false;

    // Master audio clock state anchored to AudioContext.getOutputTimestamp()
    this.audioContext = options.audioContext || null;
    this.ownsAudioContext = false;
    // Stereo output goes through the page's audio chain (and its latency); discrete surround goes
    // straight to the destination, since that chain's compressor is stereo-only.
    this.audioDestination = options.audioDestination || null;
    this.chainLatencySec =
      Number(options.downstreamAudioLatencySec) > 0 ? Number(options.downstreamAudioLatencySec) : 0;
    this.downstreamAudioLatencySec = this.chainLatencySec;
    this.workletNode = null;
    this.anchorMediaTime = Math.max(0, Number(target?.()) || 0);
    this.anchorContextTime = null;
    this.anchorPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._lastMonotonicMediaTime = null;
    this.workletClockValid = false;
    this.lastUnderruns = 0;
    this.underrunWaiting = false;
    this.audioSwitchGen = 0;
    this.audioSwitchTargetTime = null;
    this.audioSwitchPlayTimer = null;
    this.seekFrameReady = false;
    this.workletBufferedSeconds = 0;

    this.listeners = new Map();
    this.frameCallbacks = new Map();
    this.nextFrameCbId = 1;
    this.clockSyncTimer = null;

    this.buffered = {
      length: 0,
      start: index => {
        if (!Number.isInteger(index) || index < 0 || index >= this.bufferedRanges.length) {
          throw new DOMException('Index out of bounds');
        }
        return this.bufferedRanges[index][0];
      },
      end: index => {
        if (!Number.isInteger(index) || index < 0 || index >= this.bufferedRanges.length) {
          throw new DOMException('Index out of bounds');
        }
        return this.bufferedRanges[index][1];
      },
    };

    this.sourceGen = 0;
    this._workerInitialized = false;
    this._sourcePending = false;
    this._pendingEngine = null;
    this.prepared = input.file && input.prepared ? input.prepared : null;
    this.reader = this.createReader(input);
    this._engineReady = null;

    const gen = this.sourceGen;
    void this.start().catch(err => this.fail(err, gen));
  }

  attachReaderEvict(reader) {
    if (!reader) return reader;
    const http =
      reader instanceof HttpRangeReader ? reader : reader.fallback instanceof HttpRangeReader ? reader.fallback : null;
    if (http) {
      http.setMaxChunks(this.bufferBudget.maxHttpChunks);
      if (!http.onEvict) {
        http.onEvict = () => {
          if (!this.destroyed) this.updateBufferedObject();
        };
      }
    } else if ('onEvict' in reader && !reader.onEvict) {
      reader.onEvict = () => {
        if (!this.destroyed) this.updateBufferedObject();
      };
    }
    return reader;
  }

  /**
   * Live-update the buffer size preset (`auto` | `large` | `max`) on an active player.
   * @param {'auto' | 'large' | 'max' | string} preset
   */
  setBufferPreset(preset) {
    if (this.destroyed) return;
    const next = preset === 'large' || preset === 'max' ? preset : 'auto';
    this.bufferPreset = next;
    this.bufferBudget = ubuPlayerBufferBudget(this.options.deviceMemory, next);
    const http =
      this.reader instanceof HttpRangeReader
        ? this.reader
        : this.reader?.fallback instanceof HttpRangeReader
          ? this.reader.fallback
          : null;
    http?.setMaxChunks(this.bufferBudget.maxHttpChunks);
    this.worker?.postMessage({
      type: 'setBufferBudget',
      maxVideoPacketBytes: this.bufferBudget.maxVideoPacketBytes,
      maxCachedBlocks: this.bufferBudget.maxCachedBlocks,
      aheadSeconds: Math.max(uburoomPlayback.BUFFER.ahead, this.bufferBudget.aheadSeconds),
    });
  }

  createReader(input) {
    if (typeof input?.readerFactory === 'function')
      return this.attachReaderEvict(input.readerFactory(this.abort.signal));
    if (input?.reader) return this.attachReaderEvict(input.reader);
    if (input?.file) return new BlobRangeReader(input.file);
    return new HttpRangeReader(input.url, {
      direct: !!input.direct,
      fileSize: input.fileSize,
      duration: this._duration,
      signal: this.abort.signal,
      maxChunks: this.bufferBudget.maxHttpChunks,
      onEvict: () => {
        if (!this.destroyed) this.updateBufferedObject();
      },
    });
  }

  /**
   * Swap the underlying byte reader in place for the exact same file (e.g. upgrading HTTP to a
   * finished or growing local download). Keeps the worker, demuxer, decoders, GPU, and audio untouched.
   */
  swapReader(nextReader) {
    if (this.destroyed || !nextReader || nextReader === this.reader) return;
    const prev = this.reader;
    this.reader = this.attachReaderEvict(nextReader);
    prev?.abort?.();
    this.updateBufferedObject();
  }

  /**
   * Plug-and-play source swap: keeps the Worker, libav WASM, OffscreenCanvas/GPU renderer, and
   * AudioWorklet alive while reopening the demuxer and decoders on the new source at the current playhead.
   */
  async setSource(input, nextOptions = {}, nextOnError) {
    if (this.destroyed) return;
    this.finishSubtitle(false);
    const gen = ++this.sourceGen;
    this._sourcePending = true;
    // A reader factory owns its signal for just this source. The worker,
    // canvas and audio context are reused independently of that signal.
    const previous = this.abort;
    this.abort = new AbortController();
    previous.abort();
    this.stopScreenWakeLock();
    if (typeof nextOnError === 'function') this.failed = nextOnError;
    this.input = input;
    this.options = { ...this.options, ...nextOptions };
    this._duration = Number(nextOptions.duration) > 0 ? Number(nextOptions.duration) : NaN;
    this.selectedAudioId = nextOptions.audioId ?? null;
    this.selectedSubtitleId = nextOptions.subtitleId ?? null;
    this.metadata = undefined;
    this.seekGen++;
    this.audioGen++;
    this.subGen++;
    this.cancelAudioSwitch();

    const prevReader = this.reader;
    this.reader = this.createReader(input);
    prevReader?.abort?.();

    this.resetDrain();
    this._ended = false;
    this._seeking = true;
    this.seekFrameReady = false;
    this.totalVideoFrames = 0;
    this.droppedVideoFrames = 0;
    this.workletClockValid = false;
    this.workletBufferedSeconds = 0;
    this.underrunWaiting = false;
    this._readyState = 1;

    const startPos = Math.max(0, Number(this.target?.()) || 0);
    this.anchorMediaTime = startPos;
    this._lastMonotonicMediaTime = null;
    this.bufferedStart = startPos;
    this.bufferedEnd = startPos;
    this.cachedTimeSpans = [];
    this.updateBufferedObject();
    this.workletNode?.port.postMessage({ type: 'pause' });

    let probed;
    try {
      probed = await this.reader.probe();
    } catch (error) {
      if (this.destroyed || this.abort.signal.aborted || this.sourceGen !== gen) return;
      throw error;
    }
    if (this.destroyed || this.abort.signal.aborted || this.sourceGen !== gen) return;

    const engine = await this.ensureEngine(null);
    if (this.destroyed || this.abort.signal.aborted || this.sourceGen !== gen) return;

    const vp = this.measureViewportSize();
    this._lastViewportW = vp.width;
    this._lastViewportH = vp.height;

    const initialBytes = probed.initialBytes;
    const firstInit = !this._workerInitialized;
    this._workerInitialized = true;
    /** @type {Transferable[]} */
    const transfers = [];
    if (initialBytes) transfers.push(initialBytes.buffer);
    if (firstInit && engine?.offscreen) transfers.push(engine.offscreen);
    if (firstInit && engine?.workerAudioPort) transfers.push(engine.workerAudioPort);

    this.worker?.postMessage(
      {
        type: firstInit ? 'init' : 'setSource',
        sourceGen: gen,
        // Current generations and position, not those at the call: a seek during the probe still counts.
        seekGen: this.seekGen,
        audioGen: this.audioGen,
        subGen: this.subGen,
        fileSize: probed.fileSize,
        peerPieceBytes: this.reader.peerPieceBytes,
        httpRangeBytes: this.reader.rangeBytes,
        initialBytes: initialBytes ? initialBytes.buffer : null,
        duration: Number.isFinite(this._duration) ? this._duration : 0,
        audioMode: this.audioMode,
        outputLayout: this.outputLayout,
        targetHdr: this.targetHdr,
        peakDetect: this.peakDetect,
        debandMode: this.debandMode,
        scalingMode: this.scalingMode,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        audioId: this.selectedAudioId,
        subtitleId: this.selectedSubtitleId,
        serverAudioIds: this.options.serverAudioIds,
        startTime: this.anchorMediaTime,
        aheadSeconds: Math.max(uburoomPlayback.BUFFER.ahead, this.bufferBudget.aheadSeconds),
        maxVideoPacketBytes: this.bufferBudget.maxVideoPacketBytes,
        maxCachedBlocks: this.bufferBudget.maxCachedBlocks,
        httpChunkBytes: HTTP_CHUNK_BYTES,
        sampleRate: this.audioContext?.sampleRate || SAMPLE_RATE,
        ...(firstInit ? { canvas: engine?.offscreen || null, audioPort: engine?.workerAudioPort || null } : {}),
      },
      transfers,
    );
    this._sourcePending = false;
    if (firstInit) {
      this._pendingEngine = null;
      this.startViewportObserver();
    }
    if (this.held) {
      this.worker?.postMessage({ type: 'hold', held: true });
    }
  }

  get readyState() {
    return this._readyState;
  }

  get duration() {
    return this._duration;
  }

  get paused() {
    return this._paused;
  }

  get ended() {
    return this._ended;
  }

  get seeking() {
    return this._seeking;
  }

  get playbackRate() {
    return this._playbackRate;
  }

  set playbackRate(rate) {
    this.setPlaybackRate(rate);
  }

  get volume() {
    return this._volume;
  }

  set volume(v) {
    this.setAudio(v, this._muted);
  }

  get muted() {
    return this._muted;
  }

  set muted(m) {
    this.setAudio(this._volume, Boolean(m));
  }

  get currentTime() {
    if (this._paused || this._seeking) {
      return this.clampTime(this.anchorMediaTime);
    }
    let raw;
    if (
      this.hasAudioTrack &&
      !this.audioSwitchGen &&
      this.audioContext &&
      this.audioContext.state === 'running' &&
      this.workletClockValid &&
      this.anchorContextTime !== null
    ) {
      const outTime = this.hardwareOutputContextTime();
      const downstreamSec = Number(this.downstreamAudioLatencySec) || 0;
      const deltaCtx = outTime - this.anchorContextTime - downstreamSec;
      raw = this.clampTime(this.anchorMediaTime + deltaCtx * this._playbackRate);
    } else {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const elapsed = Math.max(0, (now - this.anchorPerfMs) / 1000);
      raw = this.clampTime(this.anchorMediaTime + elapsed * this._playbackRate);
    }
    if (Number.isFinite(this._lastMonotonicMediaTime)) {
      raw = Math.max(this._lastMonotonicMediaTime, raw);
    }
    this._lastMonotonicMediaTime = raw;
    return raw;
  }

  set currentTime(seconds) {
    this.seek(seconds);
  }

  clampTime(t) {
    const pos = Math.max(0, Number(t) || 0);
    return Number.isFinite(this._duration) && this._duration > 0 ? Math.min(this._duration, pos) : pos;
  }

  hardwareOutputContextTime() {
    if (!this.audioContext) return 0;
    if (typeof this.audioContext.getOutputTimestamp === 'function') {
      try {
        const ts = this.audioContext.getOutputTimestamp();
        if (ts && Number.isFinite(ts.contextTime) && ts.contextTime > 0 && Number.isFinite(ts.performanceTime)) {
          const nowPerf = typeof performance !== 'undefined' ? performance.now() : ts.performanceTime;
          return ts.contextTime + Math.max(0, (nowPerf - ts.performanceTime) / 1000);
        }
      } catch {}
    }
    const fallbackLat = (Number(this.audioContext.baseLatency) || 0) + (Number(this.audioContext.outputLatency) || 0);
    return Math.max(0, (Number(this.audioContext.currentTime) || 0) - fallbackLat);
  }

  recordChunkSpans(spans) {
    if (!Array.isArray(spans) || spans.length === 0) return;
    for (const s of spans) {
      if (
        !s ||
        !Number.isFinite(s.start) ||
        !Number.isFinite(s.end) ||
        !(s.end > s.start) ||
        !Number.isInteger(s.minChunk) ||
        !Number.isInteger(s.maxChunk) ||
        s.minChunk < 0 ||
        s.maxChunk < s.minChunk
      ) {
        continue;
      }
      const prev = this.cachedTimeSpans[this.cachedTimeSpans.length - 1];
      if (
        prev &&
        prev.minChunk === s.minChunk &&
        prev.maxChunk === s.maxChunk &&
        s.start <= prev.end + 0.5 &&
        s.end >= prev.start - 0.5
      ) {
        prev.start = Math.min(prev.start, s.start);
        prev.end = Math.max(prev.end, s.end);
      } else {
        this.cachedTimeSpans.push({
          start: s.start,
          end: s.end,
          minChunk: s.minChunk,
          maxChunk: s.maxChunk,
        });
      }
    }
  }

  updateBufferedObject() {
    const canCheck = typeof this.reader?.hasChunk === 'function';
    if (canCheck && this.cachedTimeSpans.length > 0) {
      this.cachedTimeSpans = this.cachedTimeSpans.filter(s => {
        for (let c = s.minChunk; c <= s.maxChunk; c++) {
          if (!this.reader.hasChunk(c)) return false;
        }
        return true;
      });
    } else if (!canCheck) {
      this.cachedTimeSpans = [];
    }
    this.bufferedRanges = mergeBufferedRanges(
      this.cachedTimeSpans,
      this.bufferedStart,
      this.bufferedEnd,
      this._duration,
    );
    this.buffered.length = this.bufferedRanges.length;
  }

  bufferedAhead(position = this.currentTime) {
    return uburoomPlayback.bufferedAhead(this.buffered, position);
  }

  isBufferedAt(position, toleranceSeconds = 0.05) {
    if (!Number.isFinite(position)) return false;
    for (const [start, end] of this.bufferedRanges) {
      if (position >= start - toleranceSeconds && position < end) return true;
    }
    return false;
  }

  getVideoPlaybackQuality() {
    return {
      totalVideoFrames: this.totalVideoFrames,
      droppedVideoFrames: this.droppedVideoFrames,
    };
  }

  addEventListener(type, listener) {
    if (typeof listener !== 'function') return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  startScreenWakeLock() {
    if (this.destroyed || this._paused || this._ended || this._sourcePending || this._seeking) return;
    if (!this.wakeLockStarted) {
      this.wakeLockStarted = true;
      this.screenWakeLock?.start();
    }
  }

  stopScreenWakeLock() {
    this.wakeLockStarted = false;
    this.screenWakeLock?.stop();
  }

  emit(type, detail) {
    if (type === 'playing') this.startScreenWakeLock();
    else if (type === 'pause' || type === 'ended') this.stopScreenWakeLock();
    else if (type === 'resize') this.screenWakeLock?.refresh();
    const set = this.listeners.get(type);
    if (set) {
      for (const fn of [...set]) {
        try {
          fn({ type, detail, target: this });
        } catch {}
      }
    }
    this.options.onStateChange?.(type, this);
  }

  requestVideoFrameCallback(callback) {
    if (typeof callback !== 'function') return 0;
    const id = this.nextFrameCbId++;
    this.frameCallbacks.set(id, callback);
    return id;
  }

  cancelVideoFrameCallback(id) {
    this.frameCallbacks.delete(id);
  }

  hold(held = true) {
    const next = Boolean(held);
    if (this.destroyed || this.held === next) return;
    this.held = next;
    if (next) {
      this.reader?.abortSpeculative?.();
    }
    this.worker?.postMessage({ type: 'hold', held: next });
  }

  async initAudioEngine() {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!this.audioContext && typeof AudioCtx === 'function') {
      this.audioContext = new AudioCtx({ sampleRate: SAMPLE_RATE, latencyHint: 'playback' });
      this.ownsAudioContext = true;
    }
    if (!this.audioContext || typeof AudioWorkletNode !== 'function' || !this.audioContext.audioWorklet) {
      return null;
    }
    await ensureWorkletModule(this.audioContext);
    if (this.destroyed || this.abort.signal.aborted) return null;
    return this.createWorkletNode(speakerLayoutFor(this.audioContext, this.audioOutput));
  }

  /**
   * Build the worklet node for `layout`, replacing any current one, and return the worker's end
   * of its PCM port. Falls back to stereo if the destination refuses the surround channel count.
   */
  createWorkletNode(layout) {
    const ctx = /** @type {AudioContext} */ (this.audioContext);
    const surround = layout !== STEREO_LAYOUT;
    if (surround && !this.claimedDestination) {
      try {
        claimDestination(ctx, LAYOUT_CHANNELS.get(layout) || 2);
        this.claimedDestination = true;
      } catch {
        layout = STEREO_LAYOUT;
      }
    } else if (surround) {
      ctx.destination.channelCount = LAYOUT_CHANNELS.get(layout) || 2;
    }
    if (layout === STEREO_LAYOUT && this.claimedDestination) {
      releaseDestination(ctx);
      this.claimedDestination = false;
    }
    const channels = LAYOUT_CHANNELS.get(layout) || 2;
    const node = new AudioWorkletNode(ctx, 'ubuplayer-worklet', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
      channelCount: channels,
      channelCountMode: 'explicit',
      channelInterpretation: 'discrete',
      processorOptions: { sampleRate: ctx.sampleRate || SAMPLE_RATE },
    });
    this.disconnectWorkletNode();
    node.connect(layout === STEREO_LAYOUT ? this.audioDestination || ctx.destination : ctx.destination);
    node.port.onmessage = ev => this.handleWorkletMessage(ev.data);
    node.port.postMessage({ type: 'volume', volume: this._volume, muted: this._muted });
    node.port.postMessage({ type: 'rate', rate: this._playbackRate });
    this.workletNode = node;
    this.outputLayout = layout;
    this.downstreamAudioLatencySec = layout === STEREO_LAYOUT ? this.chainLatencySec : 0;
    const channel = new MessageChannel();
    node.port.postMessage({ type: 'attachWorkerPort' }, [channel.port1]);
    if (!this._paused && !this._seeking) {
      node.port.postMessage({ type: 'play' });
    }
    return channel.port2;
  }

  disconnectWorkletNode() {
    const node = this.workletNode;
    if (!node) return;
    this.workletNode = null;
    // Disconnecting a source node does not stop its processor on a shared context.
    node.port.onmessage = null;
    try {
      node.port.postMessage({ type: 'retire' });
    } catch {}
    try {
      node.port.close?.();
      node.disconnect();
    } catch {}
  }

  ensureEngine(claimedWorker) {
    if (this._engineReady) return this._engineReady;
    this._engineReady = (async () => {
      const workerAudioPort = await this.initAudioEngine();
      if (this.destroyed || this.abort.signal.aborted) {
        try {
          workerAudioPort?.close?.();
        } catch {}
        claimedWorker?.terminate?.();
        return null;
      }
      let offscreen = null;
      if (this.canvasElement && typeof this.canvasElement.transferControlToOffscreen === 'function') {
        offscreen = this.canvasElement.transferControlToOffscreen();
      }
      if (claimedWorker) {
        this.worker = claimedWorker;
      } else {
        this.worker = new Worker('/ubuplayer-worker.js', { type: 'module' });
      }
      this.worker.onerror = ev => this.fail(ev.error || new Error(ev.message || 'UbuPlayer worker crashed.'));
      this.worker.onmessage = event => this.handleWorkerMessage(event.data);
      this._pendingEngine = { offscreen, workerAudioPort };
      return this._pendingEngine;
    })();
    return this._engineReady;
  }

  async start() {
    const gen = this.sourceGen;
    const claimed = this.input?.file ? this.prepared?.claim?.(this.input.file) || null : null;
    this.prepared = null;

    let fileSize;
    let initialBytes = null;
    if (claimed) {
      fileSize = claimed.fileSize;
      this.reader = claimed.reader;
    }

    // Boot AudioWorklet, OffscreenCanvas, and Worker concurrently with probing.
    const enginePromise = this.ensureEngine(claimed ? claimed.worker : null);
    // A probe that fails or is superseded returns before awaiting the engine; its failure is not news then.
    enginePromise.catch(() => {});

    if (!claimed) {
      const probed = await this.reader.probe();
      if (this.destroyed || this.abort.signal.aborted || this.sourceGen !== gen) return;
      fileSize = probed.fileSize;
      initialBytes = probed.initialBytes;
    }

    const engine = await enginePromise;
    if (this.destroyed || this.abort.signal.aborted || this.sourceGen !== gen || !engine) return;

    // A seek made while the engine booted is where playback starts; the worker learns its generation below.
    const startPos = this._seeking ? this.anchorMediaTime : Math.max(0, Number(this.target?.()) || 0);
    this.anchorMediaTime = startPos;
    this._lastMonotonicMediaTime = null;
    this.bufferedStart = startPos;
    this.bufferedEnd = startPos;

    this._workerInitialized = true;
    /** @type {Transferable[]} */
    const transfers = [];
    if (initialBytes) transfers.push(initialBytes.buffer);
    if (engine.offscreen) transfers.push(engine.offscreen);
    if (engine.workerAudioPort) transfers.push(engine.workerAudioPort);

    const vp = this.measureViewportSize();
    this._lastViewportW = vp.width;
    this._lastViewportH = vp.height;

    this.worker.postMessage(
      {
        type: claimed ? 'activate' : 'init',
        sourceGen: gen,
        ...(claimed ? {} : { fileSize, initialBytes: initialBytes.buffer }),
        peerPieceBytes: this.reader.peerPieceBytes,
        httpRangeBytes: this.reader.rangeBytes,
        seekGen: this.seekGen,
        audioGen: this.audioGen,
        subGen: this.subGen,
        duration: Number.isFinite(this._duration) ? this._duration : 0,
        audioMode: this.audioMode,
        outputLayout: this.outputLayout,
        targetHdr: this.targetHdr,
        peakDetect: this.peakDetect,
        debandMode: this.debandMode,
        scalingMode: this.scalingMode,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        audioId: this.selectedAudioId,
        subtitleId: this.selectedSubtitleId,
        serverAudioIds: this.options.serverAudioIds,
        startTime: startPos,
        aheadSeconds: Math.max(uburoomPlayback.BUFFER.ahead, this.bufferBudget.aheadSeconds),
        maxVideoPacketBytes: this.bufferBudget.maxVideoPacketBytes,
        maxCachedBlocks: this.bufferBudget.maxCachedBlocks,
        httpChunkBytes: HTTP_CHUNK_BYTES,
        canvas: engine.offscreen,
        sampleRate: this.audioContext?.sampleRate || SAMPLE_RATE,
        audioPort: engine.workerAudioPort,
      },
      transfers,
    );
    this._pendingEngine = null;
    this.startViewportObserver();
    if (this.held) {
      this.worker.postMessage({ type: 'hold', held: true });
    }
  }

  finishSeekIfReady() {
    if (!this._seeking || !this.seekFrameReady) return;
    const audioReady =
      !this.hasAudioTrack ||
      this.audioEof ||
      this.workletBufferedSeconds >= 0.15 ||
      (this.audioContext?.state !== 'running' && this.bufferedAhead(this.currentTime) >= 0.15);
    if (!audioReady) return;
    this._seeking = false;
    this.seekFrameReady = false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.anchorPerfMs = now;
    this.anchorContextTime = null;
    this.workletClockValid = false;
    if (!this._paused) {
      this.workletNode?.port.postMessage({ type: 'play' });
    }
    this.sendClockSync();
    if (this._readyState < 4 && (this.bufferedAhead(this.currentTime) >= 0.25 || this.videoEof)) {
      this._readyState = 4;
      this.emit('canplay');
    }
    this.emit('seeked');
    if (!this._paused) this.emit('playing');
  }

  handleWorkletMessage(msg) {
    if (!msg || this.destroyed) return;
    if (msg.type === 'clock') {
      if (msg.seekGen !== this.seekGen || msg.audioGen !== this.audioGen || this._sourcePending) return;
      this.workletBufferedSeconds = Number(msg.bufferedSeconds) || 0;
      // A silent movie still has a worklet. Empty quanta have no media clock.
      if (!this.hasAudioTrack) return;
      if (this.audioSwitchGen) {
        // A final batch can be shorter than the normal startup threshold.
        // Waiting for it to drain while the worklet is paused would deadlock.
        if (msg.audioGen >= this.audioSwitchGen && (this.workletBufferedSeconds >= 0.1 || msg.inputEnded)) {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const liveWall = this.clampTime(
            this.anchorMediaTime + Math.max(0, (now - this.anchorPerfMs) / 1000) * this._playbackRate,
          );
          const targetPos = this.audioSwitchTargetTime;
          if (!this._paused && !msg.playing && Number.isFinite(targetPos) && liveWall < targetPos - 0.015) {
            if (!this.audioSwitchPlayTimer) {
              const waitMs = Math.max(
                1,
                Math.round(((targetPos - liveWall) * 1000) / Math.max(0.5, this._playbackRate)),
              );
              const switchGen = this.audioSwitchGen;
              this.audioSwitchPlayTimer = setTimeout(() => {
                this.audioSwitchPlayTimer = null;
                if (!this.destroyed && !this._paused && this.audioSwitchGen === switchGen) {
                  this.workletNode?.port.postMessage({ type: 'play' });
                }
              }, waitMs);
            }
            return;
          }
          if (this.audioSwitchPlayTimer) {
            clearTimeout(this.audioSwitchPlayTimer);
            this.audioSwitchPlayTimer = null;
          }
          this.audioSwitchGen = 0;
          this.audioSwitchTargetTime = null;
          this.lastUnderruns = msg.underruns;
          if (!this._paused && !msg.playing) {
            this.workletNode?.port.postMessage({ type: 'play' });
          }
        } else {
          return;
        }
      }
      if (this._seeking) {
        this.finishSeekIfReady();
        return;
      }
      const sampleRate = this.audioContext?.sampleRate || SAMPLE_RATE;
      const mediaSec = (Number(msg.mediaSample) || 0) / sampleRate;
      if (msg.eofDrained && this.audioDrainedGen !== this.audioGen) {
        // Let the picture run past the last audible sample without jumping
        // forward by the output latency or re-anchoring on subsequent quanta.
        this.audioDrainedGen = this.audioGen;
        this.anchorMediaTime = this.currentTime;
        this.anchorPerfMs = performance.now();
        this.anchorContextTime = null;
        this.workletClockValid = false;
      } else if (!msg.eofDrained && msg.playing && !this._paused) {
        this.anchorMediaTime = mediaSec;
        this.anchorContextTime = Number.isFinite(msg.contextTime) ? msg.contextTime : this.hardwareOutputContextTime();
        this.anchorPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this.workletClockValid = true;
      }
      if (!this._paused) {
        if (!msg.eofDrained && msg.underruns > this.lastUnderruns && this.workletBufferedSeconds < 0.05) {
          this.lastUnderruns = msg.underruns;
          if (!this.underrunWaiting) {
            this.underrunWaiting = true;
            if (this._readyState > 2) this._readyState = 2;
            this.emit('waiting');
          }
        } else if (this.underrunWaiting && (this.workletBufferedSeconds >= 0.25 || msg.eofDrained)) {
          this.underrunWaiting = false;
          this._readyState = 4;
          this.emit('canplay');
          this.emit('playing');
        }
        if (!msg.eofDrained) this.emit('timeupdate');
        this.finishIfDrained();
      }
    }
  }

  resetDrain() {
    this.videoEof = false;
    this.audioEof = false;
    this.videoDrained = false;
    this.audioDrainedGen = -1;
    this.mediaEnd = 0;
  }

  finishIfDrained() {
    if (this.destroyed || this._paused || this._seeking || this._ended || !this.videoDrained || !this.audioEof) return;
    if (this.hasAudioTrack && this.audioContext?.state === 'running' && this.audioDrainedGen !== this.audioGen) return;
    // Allow ordinary container padding. A substantially truncated input must
    // not earn completion by running the clock over missing media.
    const end = this._duration > 0 ? this._duration : this.mediaEnd;
    const truncated = end > this.mediaEnd + 2;
    if (this.currentTime < (truncated ? this.mediaEnd : end)) return;
    if (truncated) {
      this.fail(new Error('The media ended before its declared duration.'));
      return;
    }
    this._ended = true;
    this.pause();
    this.emit('ended');
  }

  handleWorkerMessage(msg) {
    if (msg?.type === 'rendererLost' && !this.destroyed) {
      // A transferred canvas belongs to this worker across source changes.
      // Withdraw readiness and frame evidence before notifying the host.
      this.anchorMediaTime = this.currentTime;
      this._paused = true;
      this._seeking = this._ended = this.seekFrameReady = false;
      this._readyState = this.totalVideoFrames = this.droppedVideoFrames = 0;
      this.videoWidth = this.videoHeight = 0;
      this.bufferedStart = this.bufferedEnd = 0;
      this.cachedTimeSpans = [];
      this.updateBufferedObject();
      this.resetDrain();
      this.emit('emptied');
      this.fail(Object.assign(new Error(msg.message), { kind: 'render-failed' }));
      return;
    }
    // The page replaces its callbacks before the next probe resolves. A reply
    // from the old worker task must never be interpreted by the new source.
    if (!msg || this.destroyed || this._sourcePending) return;
    if (msg.sourceGen !== undefined && msg.sourceGen !== this.sourceGen) return;
    if (msg.seekGen !== undefined && msg.seekGen !== this.seekGen) return;
    if (msg.type === 'read') {
      const sourceGen = this.sourceGen;
      const obsolete = () =>
        (msg.seekGen !== undefined && msg.seekGen !== this.seekGen) ||
        (msg.subGen !== undefined && msg.subGen !== this.subGen);
      const runRead = reader =>
        reader
          .read(msg.start, msg.end)
          .then(bytes => {
            if (this.destroyed || this.sourceGen !== sourceGen || obsolete()) return;
            this.worker?.postMessage({ type: 'readResult', sourceGen, id: msg.id, bytes: bytes.buffer }, [
              bytes.buffer,
            ]);
          })
          .catch(err => {
            if (this.destroyed || this.sourceGen !== sourceGen) return;
            if (this.reader !== reader) {
              if (!obsolete()) void runRead(this.reader);
              return;
            }
            // Denied access applies to the source. A transient failure of an
            // abandoned read belongs only to the previous position.
            const sourceFailure =
              err?.kind === 'grant-expired' ||
              err?.kind === 'source-changed' ||
              err?.status === 401 ||
              err?.status === 403;
            if (obsolete() && !sourceFailure) return;
            if (err?.kind === 'direct-failed' || sourceFailure) {
              this.fail(err);
              return;
            }
            this.worker?.postMessage({ type: 'readResult', sourceGen, id: msg.id, error: err.message });
          });
      void runRead(this.reader);
      return;
    }
    if (msg.type === 'subtitleRejected' || (msg.type === 'error' && msg.kind === 'subtitle-switch')) {
      if (msg.subGen === this.subGen) this.selectSubtitle(null);
      return;
    }
    if (msg.type === 'error') {
      if (msg.audioGen !== undefined && msg.audioGen !== this.audioGen) return;
      if (msg.subGen !== undefined && msg.subGen !== this.subGen) return;
      const error = Object.assign(new Error(msg.message || 'UbuPlayer playback failed.'), {
        ...(msg.kind ? { kind: msg.kind } : {}),
      });
      this.fail(error);
      return;
    }
    if (msg.type === 'ready') {
      if (msg.duration > 0) this._duration = msg.duration;
      this.videoWidth = msg.video?.width || 0;
      this.videoHeight = msg.video?.height || 0;
      this.hasAudioTrack = Boolean(msg.selectedAudioId && msg.audioTracks?.length > 0);
      if (msg.audioGen === undefined || msg.audioGen === this.audioGen) this.selectedAudioId = msg.selectedAudioId;
      this.surroundDialogueActive = Boolean(msg.surroundDialogueActive);
      this.activeOutputLayout = LAYOUT_CHANNELS.has(msg.outputLayout) ? msg.outputLayout : STEREO_LAYOUT;
      this.metadata = {
        duration: msg.duration,
        rendererBackend: msg.rendererBackend,
        hdrOutputActive: msg.hdrOutputActive,
        video: msg.video,
        audioTracks: msg.audioTracks,
        subtitleTracks: msg.subtitleTracks,
        chapters: msg.chapters,
      };
      if (this._readyState < 1) {
        this._readyState = 1;
        this.emit('loadedmetadata');
      }
      this.options.onResize?.(this.videoWidth, this.videoHeight);
      this.emit('resize');
      this.options.onMetadata?.(this.metadata);
      this.options.onAudioStateChange?.();
      if (this.selectedSubtitleId && msg.subGen === this.subGen && msg.subtitleId !== this.selectedSubtitleId) {
        this.selectSubtitle(this.selectedSubtitleId);
      }
      return;
    }
    if (msg.type === 'progress') {
      this.bufferedStart = msg.bufferedStart;
      this.bufferedEnd = msg.bufferedEnd;
      this.videoEof = Boolean(msg.videoEof);
      this.videoDrained = Boolean(msg.videoDrained);
      this.mediaEnd = msg.mediaEnd;
      // Some containers understate duration. Clamping the clock before the
      // last queued picture would prevent that picture from ever being due.
      if (this._duration > 0 && Number.isFinite(msg.mediaEnd) && msg.mediaEnd > this._duration) {
        this._duration = msg.mediaEnd;
      }
      this.audioEof = Boolean(msg.audioEof);
      if (Array.isArray(msg.chunkSpans) && msg.chunkSpans.length > 0) {
        this.recordChunkSpans(msg.chunkSpans);
      }
      this.updateBufferedObject();
      if (this._seeking) this.finishSeekIfReady();
      const ahead = this.bufferedAhead(this.currentTime);
      if (this._readyState >= 2 && (ahead >= 0.5 || this.videoEof)) {
        if (this._readyState < 4) {
          this._readyState = 4;
          this.emit('canplay');
          if (!this._paused && !this._seeking) this.emit('playing');
        }
      }
      this.finishIfDrained();
      return;
    }
    if (msg.type === 'framePresented') {
      this.totalVideoFrames = msg.totalVideoFrames;
      this.droppedVideoFrames = msg.droppedVideoFrames;
      if (msg.width > 0 && msg.height > 0 && (msg.width !== this.videoWidth || msg.height !== this.videoHeight)) {
        this.videoWidth = msg.width;
        this.videoHeight = msg.height;
        this.options.onResize?.(this.videoWidth, this.videoHeight);
        this.emit('resize');
      }
      if (Number.isFinite(msg.bufferedEnd)) {
        this.bufferedStart = msg.bufferedStart;
        this.bufferedEnd = msg.bufferedEnd;
        this.updateBufferedObject();
      }
      if (this._readyState < 3) {
        this._readyState = this.bufferedAhead(this.currentTime) >= 0.25 || this.videoEof ? 4 : 2;
        this.emit('loadeddata');
        this.emit('canplay');
      }
      if (this._seeking) {
        this.seekFrameReady = true;
        this.finishSeekIfReady();
      }
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (this.frameCallbacks.size > 0) {
        const callbacks = [...this.frameCallbacks.values()];
        this.frameCallbacks.clear();
        const meta = {
          sampled: true,
          submissionTime: Number.isFinite(msg.submissionTime) ? msg.submissionTime - performance.timeOrigin : undefined,
          width: this.videoWidth,
          height: this.videoHeight,
          mediaTime: msg.mediaTime,
          presentedFrames: this.totalVideoFrames,
        };
        for (const cb of callbacks) {
          try {
            cb(now, meta);
          } catch {}
        }
      }
      // A player already running when its first frame arrives may reach canplay
      // without emitting a separate playing event. Only actual playback qualifies.
      if (this._readyState >= 3) this.startScreenWakeLock();
      this.options.onFrame?.(msg.mediaTime, now);
      return;
    }
    if (msg.type === 'seeked') {
      this.sendClockSync();
      return;
    }
    if (msg.type === 'audioSwitched') {
      if (msg.audioGen !== this.audioGen) return;
      this.selectedAudioId = msg.selectedAudioId;
      this.surroundDialogueActive = Boolean(msg.surroundDialogueActive);
      this.activeOutputLayout = LAYOUT_CHANNELS.has(msg.outputLayout) ? msg.outputLayout : STEREO_LAYOUT;
      this.screenWakeLock?.refresh();
      this.options.onAudioStateChange?.();
      return;
    }
    if (msg.type === 'audioModeApplied') {
      if (msg.audioGen !== this.audioGen) return;
      this.surroundDialogueActive = Boolean(msg.surroundDialogueActive);
      this.activeOutputLayout = LAYOUT_CHANNELS.has(msg.outputLayout) ? msg.outputLayout : STEREO_LAYOUT;
      this.options.onAudioStateChange?.();
      return;
    }
    if (msg.type === 'subtitleInit') {
      if (msg.subGen !== this.subGen || msg.subtitleId !== this.selectedSubtitleId) return;
      // An initial track supplied with the source also needs a cancellable renderer.
      if (!this.subtitleRequest) void this.beginSubtitleRequest();
      const request = this.subtitleRequest;
      const finish = accepted => {
        if (!request || this.subtitleRequest !== request) return;
        if (accepted === true) this.finishSubtitle(true);
        else this.selectSubtitle(null);
      };
      try {
        Promise.resolve(this.options.onSubtitleInit?.(msg, request?.abort.signal)).then(finish, () => finish(false));
      } catch {
        finish(false);
      }
      return;
    }
    if (msg.type === 'subtitleReset') {
      if (msg.subGen !== this.subGen) return;
      this.options.onSubtitleReset?.();
      return;
    }
    if (msg.type === 'subtitleCues') {
      if (msg.subGen !== this.subGen) return;
      this.options.onSubtitleCues?.(msg.cues);
      return;
    }
    if (msg.type === 'subtitleData') {
      if (msg.subGen !== this.subGen) return;
      this.options.onSubtitleData?.(msg.format, new Uint8Array(msg.data));
    }
  }

  sendClockSync() {
    if (!this.worker || this.destroyed) return;
    this.worker.postMessage({
      type: 'clockSync',
      mediaTime: this.currentTime,
      paused: this._paused,
      playbackRate: this._playbackRate,
    });
  }

  startClockSyncLoop() {
    if (this.clockSyncTimer) return;
    this.clockSyncTimer = setInterval(() => {
      if (this.destroyed || this._paused) return;
      this.screenWakeLock?.checkDocument();
      if (this.canvasElement?.ownerDocument !== this.viewportDocument) this.startViewportObserver();
      this.sendClockSync();
      if (!this.hasAudioTrack || this.audioDrainedGen === this.audioGen || this.audioContext?.state !== 'running') {
        this.emit('timeupdate');
      }
      this.finishIfDrained();
    }, 50);
  }

  stopClockSyncLoop() {
    if (!this.clockSyncTimer) return;
    clearInterval(this.clockSyncTimer);
    this.clockSyncTimer = null;
  }

  makeAutoplayError() {
    if (typeof DOMException === 'function') {
      return new DOMException('Playback requires user interaction.', 'NotAllowedError');
    }
    const err = new Error('Playback requires user interaction.');
    err.name = 'NotAllowedError';
    return err;
  }

  resyncAudioToPlayhead() {
    if (this.destroyed || !this.worker || !this.hasAudioTrack || !this.selectedAudioId) return;
    const aGen = ++this.audioGen;
    const pos = this.currentTime;
    const sampleRate = this.audioContext?.sampleRate || SAMPLE_RATE;
    this.anchorMediaTime = pos;
    this.anchorPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._lastMonotonicMediaTime = pos;
    this.workletClockValid = false;
    this.workletNode?.port.postMessage({
      type: 'reset',
      seekGen: this.seekGen,
      audioGen: aGen,
      startSample: Math.round(pos * sampleRate),
    });
    if (!this._paused) {
      this.workletNode?.port.postMessage({ type: 'play' });
    }
    this.worker.postMessage({
      type: 'selectAudio',
      audioGen: aGen,
      audioId: this.selectedAudioId,
      time: pos,
      aheadSeconds: Math.max(uburoomPlayback.BUFFER.ahead, this.bufferBudget.aheadSeconds),
    });
  }

  async play() {
    if (this.destroyed) return;
    const gen = this.sourceGen;
    if (this.audioContext && this.audioContext.state === 'suspended') {
      if (this.hasAudioTrack && !this._muted) {
        const activation = globalThis.navigator?.userActivation;
        if (activation && activation.hasBeenActive === false) {
          throw this.makeAutoplayError();
        }
        let timer;
        try {
          await Promise.race([
            this.audioContext.resume(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(this.makeAutoplayError()), 450);
            }),
          ]);
        } catch {
          if (this.destroyed || this.sourceGen !== gen) return;
          throw this.makeAutoplayError();
        } finally {
          clearTimeout(timer);
        }
        if (this.destroyed || this.sourceGen !== gen) return;
        if (this.audioContext.state !== 'running') {
          throw this.makeAutoplayError();
        }
      } else {
        void Promise.resolve(this.audioContext.resume()).catch(() => {});
      }
    }
    if (this._ended) {
      this._ended = false;
      this.seek(0);
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.anchorPerfMs = now;
    this.anchorContextTime = null;
    this.workletClockValid = false;
    this._paused = false;
    if (!this._seeking) {
      this.workletNode?.port.postMessage({ type: 'play' });
    }
    this.sendClockSync();
    this.startClockSyncLoop();
    this.emit('play');
    if (this._readyState >= 3 && !this._seeking) {
      this.emit('playing');
    }
  }

  pause() {
    if (this.destroyed || this._paused) return;
    const frozenTime = this.currentTime;
    this._paused = true;
    this.anchorMediaTime = frozenTime;
    this._lastMonotonicMediaTime = frozenTime;
    this.anchorPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this.audioSwitchPlayTimer) {
      clearTimeout(this.audioSwitchPlayTimer);
      this.audioSwitchPlayTimer = null;
    }
    this.workletNode?.port.postMessage({ type: 'pause' });
    this.stopClockSyncLoop();
    this.sendClockSync();
    this.emit('pause');
  }

  /** Forgets a track switch in progress: a seek or a new source starts its own sound. */
  cancelAudioSwitch() {
    clearTimeout(this.audioSwitchPlayTimer);
    this.audioSwitchPlayTimer = null;
    this.audioSwitchGen = 0;
    this.audioSwitchTargetTime = null;
  }

  seek(seconds) {
    if (this.destroyed || this.held || !Number.isFinite(seconds)) return;
    const clamped = this.clampTime(seconds);
    if (!this._seeking && Math.abs(clamped - this.currentTime) < 0.02 && this._readyState >= 2) return;
    this._ended = false;
    this._seeking = true;
    this.seekFrameReady = false;
    this.resetDrain();
    this.workletBufferedSeconds = 0;
    this.underrunWaiting = false;
    this.cancelAudioSwitch();
    if (this.subtitleRequest) this.selectSubtitle(null);
    this.anchorMediaTime = clamped;
    this._lastMonotonicMediaTime = null;
    this.anchorPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.workletClockValid = false;
    if (this._readyState > 1) this._readyState = 1;
    const gen = ++this.seekGen;
    const sampleRate = this.audioContext?.sampleRate || SAMPLE_RATE;
    this.workletNode?.port.postMessage({ type: 'pause' });
    this.workletNode?.port.postMessage({
      type: 'reset',
      seekGen: gen,
      audioGen: this.audioGen,
      startSample: Math.round(clamped * sampleRate),
    });
    // Before the worker has this source, start() or setSource() sends this position and generation with it.
    if (!this._workerInitialized || this._sourcePending) {
      this.emit('seeking');
      return;
    }
    this.worker?.postMessage({
      type: 'seek',
      seekGen: gen,
      time: clamped,
      aheadSeconds: Math.max(uburoomPlayback.BUFFER.ahead, this.bufferBudget.aheadSeconds),
    });
    this.emit('seeking');
  }

  setPlaybackRate(rate) {
    if (this.destroyed || !Number.isFinite(rate) || rate <= 0) return;
    const clamped = Math.max(0.5, Math.min(2.0, rate));
    if (Math.abs(clamped - this._playbackRate) < 1e-5) return;
    const pos = this.currentTime;
    this.anchorMediaTime = pos;
    this.anchorPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.anchorContextTime = null;
    this.workletClockValid = false;
    this._playbackRate = clamped;
    this.workletNode?.port.postMessage({ type: 'rate', rate: clamped });
    this.sendClockSync();
    this.emit('ratechange');
  }

  setAudio(volumeUnit, muted) {
    if (this.destroyed) return;
    const wasMuted = this._muted;
    const wasAudible = this.hasAudioTrack && !this._muted && this._volume > 0;
    if (Number.isFinite(volumeUnit)) this._volume = Math.max(0, Math.min(1, volumeUnit));
    if (typeof muted === 'boolean') this._muted = muted;
    this.workletNode?.port.postMessage({ type: 'volume', volume: this._volume, muted: this._muted });
    if (wasMuted && !this._muted && !this._paused && this.hasAudioTrack && this.audioContext?.state === 'suspended') {
      const needResync = !this.workletClockValid;
      const { seekGen, audioGen } = this;
      void Promise.resolve(this.audioContext.resume())
        .then(() => {
          if (this.seekGen !== seekGen || this.audioGen !== audioGen || this._sourcePending) return;
          if (!this.destroyed && !this._paused && this.audioContext?.state === 'running' && needResync) {
            this.resyncAudioToPlayhead();
          }
        })
        .catch(() => {});
    }
    if (wasAudible !== (this.hasAudioTrack && !this._muted && this._volume > 0)) this.screenWakeLock?.refresh();
    this.emit('volumechange');
  }

  beginAudioSwitch() {
    if (this.audioSwitchPlayTimer) {
      clearTimeout(this.audioSwitchPlayTimer);
      this.audioSwitchPlayTimer = null;
    }
    const aGen = ++this.audioGen;
    this.audioSwitchGen = aGen;
    const pos = this.currentTime;
    const targetPos = this._paused ? pos : this.clampTime(pos + 0.25);
    const sampleRate = this.audioContext?.sampleRate || SAMPLE_RATE;
    this.anchorMediaTime = pos;
    this.anchorPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._lastMonotonicMediaTime = pos;
    this.audioSwitchTargetTime = targetPos;
    this.workletClockValid = false;
    this.workletBufferedSeconds = 0;
    this.underrunWaiting = false;
    if (!this._paused) {
      this.workletNode?.port.postMessage({ type: 'pause' });
    }
    this.workletNode?.port.postMessage({
      type: 'reset',
      seekGen: this.seekGen,
      audioGen: aGen,
      startSample: Math.round(targetPos * sampleRate),
    });
    return { aGen, targetPos };
  }

  selectAudio(audioId) {
    if (this.destroyed || audioId === this.selectedAudioId) return;
    this.selectedAudioId = audioId;
    if (!this.worker || this._sourcePending || this._workerInitialized === false) return;
    // A running worklet can switch tracks in place. Don't silence it or switch
    // the master clock to wall time while waiting for the new decoder.
    const splice =
      !this._paused &&
      !this._seeking &&
      !this.audioSwitchGen &&
      this.workletClockValid &&
      this.audioContext?.state === 'running' &&
      this.workletBufferedSeconds >= 0.15;
    const { aGen, targetPos } = splice
      ? { aGen: ++this.audioGen, targetPos: this.currentTime }
      : this.beginAudioSwitch();
    this.worker.postMessage({
      type: 'selectAudio',
      splice,
      audioGen: aGen,
      audioId,
      time: targetPos,
      aheadSeconds: Math.max(uburoomPlayback.BUFFER.ahead, this.bufferBudget.aheadSeconds),
    });
  }

  setAudioMode(mode) {
    const nextMode = ['normal', 'dialogue', 'night'].includes(mode) ? mode : 'normal';
    if (this.destroyed || nextMode === this.audioMode) return;
    this.audioMode = nextMode;
    this.applyAudioProcessing();
  }

  /** Switch between the device's surround layout (`auto`) and a stereo downmix, in place. */
  setAudioOutput(preference) {
    const next = preference === 'stereo' ? 'stereo' : 'auto';
    if (this.destroyed || next === this.audioOutput) return;
    this.audioOutput = next;
    // Before the worker starts, the next start reads audioOutput; a new port now would be orphaned.
    if (!this.workletNode || !this.worker || !this.audioContext) return;
    const layout = speakerLayoutFor(this.audioContext, next);
    if (layout === this.outputLayout) return;
    this.applyAudioProcessing(this.createWorkletNode(layout));
  }

  /** Re-decode audio from the playhead with the current mode and layout (and a new worklet port). */
  applyAudioProcessing(audioPort = null) {
    if (!this.worker) return;
    const { aGen, targetPos } = this.beginAudioSwitch();
    this.worker.postMessage(
      {
        type: 'setAudioProcessing',
        mode: this.audioMode,
        outputLayout: this.outputLayout,
        audioGen: aGen,
        time: targetPos,
        ...(audioPort ? { audioPort } : {}),
      },
      audioPort ? [audioPort] : [],
    );
  }

  measureViewportSize() {
    const el = this.canvasElement;
    if (!el || typeof el.getBoundingClientRect !== 'function') return { width: 0, height: 0 };
    const rect = el.getBoundingClientRect();
    const dpr = el.ownerDocument?.defaultView?.devicePixelRatio || globalThis.devicePixelRatio || 1;
    const width = Math.round(Math.max(0, Number(rect?.width) || 0) * dpr);
    const height = Math.round(Math.max(0, Number(rect?.height) || 0) * dpr);
    return { width, height };
  }

  syncViewportSize() {
    if (this.destroyed || !this.worker) return;
    this.screenWakeLock?.refresh();
    const { width, height } = this.measureViewportSize();
    if (width <= 0 || height <= 0) return;
    if (width === this._lastViewportW && height === this._lastViewportH) return;
    this._lastViewportW = width;
    this._lastViewportH = height;
    this.worker.postMessage({ type: 'setViewportSize', width, height });
  }

  startViewportObserver() {
    // An observer created in the opener can miss resizes in the PiP window.
    const doc = this.canvasElement?.ownerDocument;
    if (this.viewportObserver && doc === this.viewportDocument) return;
    this.viewportDocument = doc;
    try {
      this.viewportObserver?.disconnect();
      const Observer = doc?.defaultView?.ResizeObserver || globalThis.ResizeObserver;
      if (!this.canvasElement || !Observer) return;
      this.viewportObserver = new Observer(() => this.syncViewportSize());
      this.viewportObserver.observe(this.canvasElement);
    } catch {
      this.viewportObserver = null;
    }
  }

  setHdrTarget(wantHdr) {
    const next = Boolean(wantHdr);
    if (this.destroyed || next === this.targetHdr) return;
    this.targetHdr = next;
    this.worker?.postMessage({ type: 'setHdrTarget', targetHdr: next });
  }

  setVideoOptions(opts = {}) {
    if (this.destroyed) return;
    const nextPeak = typeof opts.peakDetect === 'boolean' ? opts.peakDetect : this.peakDetect;
    const nextDeband =
      opts.debandMode === 'on' || opts.debandMode === 'off' || opts.debandMode === 'auto'
        ? opts.debandMode
        : this.debandMode;
    const nextScaling =
      opts.scalingMode === 'high' || opts.scalingMode === 'standard' ? opts.scalingMode : this.scalingMode;
    if (nextPeak === this.peakDetect && nextDeband === this.debandMode && nextScaling === this.scalingMode) return;
    this.peakDetect = nextPeak;
    this.debandMode = nextDeband;
    this.scalingMode = nextScaling;
    this.worker?.postMessage({
      type: 'setVideoOptions',
      peakDetect: this.peakDetect,
      debandMode: this.debandMode,
      scalingMode: this.scalingMode,
    });
  }

  /** @returns {Promise<boolean>} */
  beginSubtitleRequest() {
    return new Promise(resolve => {
      const timer = setTimeout(() => this.selectSubtitle(null), SUBTITLE_TIMEOUT_MS);
      this.subtitleRequest = { resolve, timer, abort: new AbortController() };
    });
  }

  finishSubtitle(accepted) {
    const request = this.subtitleRequest;
    if (!request) return;
    this.subtitleRequest = undefined;
    clearTimeout(request.timer);
    if (!accepted) request.abort.abort();
    request.resolve(accepted);
  }

  /** Resolves true only once the host has accepted the selected renderer. @returns {Promise<boolean>} */
  selectSubtitle(subtitleId) {
    if (this.destroyed) return Promise.resolve(false);
    this.finishSubtitle(false);
    this.selectedSubtitleId = subtitleId || null;
    const gen = ++this.subGen;
    const result = this.selectedSubtitleId ? this.beginSubtitleRequest() : Promise.resolve(true);
    // During a probe, init/setSource will carry this generation and selection.
    if (!this.worker || this._sourcePending || this._workerInitialized === false) return result;
    const pos = this.currentTime;
    this.worker.postMessage({
      type: 'selectSubtitle',
      subGen: gen,
      subtitleId: this.selectedSubtitleId,
      time: this.selectedSubtitleId ? pos : undefined,
      aheadSeconds: Math.max(uburoomPlayback.BUFFER.ahead, this.bufferBudget.aheadSeconds),
    });
    return result;
  }

  fail(error, sourceGen = this.sourceGen) {
    // A probe may reject after this player and its error callback have moved on to a new source.
    if (this.destroyed || this.sourceGen !== sourceGen) return;
    const message = error?.message || 'UbuPlayer playback failed.';
    this.destroy();
    this.failed?.(message, error);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.finishSubtitle(false);
    this.screenWakeLock?.destroy();
    this.stopClockSyncLoop();
    if (this.viewportObserver) {
      try {
        this.viewportObserver.disconnect();
      } catch {}
      this.viewportObserver = null;
    }
    this.viewportDocument = null;
    if (this.audioSwitchPlayTimer) {
      clearTimeout(this.audioSwitchPlayTimer);
      this.audioSwitchPlayTimer = null;
    }
    this.abort.abort();
    this.prepared?.dispose?.();
    this.prepared = null;
    this.reader?.abort();
    this.frameCallbacks.clear();
    this.listeners.clear();
    // An engine built but never handed to the worker still holds the PCM port.
    try {
      this._pendingEngine?.workerAudioPort?.close?.();
    } catch {}
    this._pendingEngine = null;
    this.disconnectWorkletNode();
    if (this.claimedDestination && this.audioContext) {
      releaseDestination(this.audioContext);
      this.claimedDestination = false;
    }
    if (this.ownsAudioContext && this.audioContext) {
      try {
        void this.audioContext.close();
      } catch {}
      this.audioContext = null;
    }
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'close' });
      } catch {}
      const w = this.worker;
      this.worker = undefined;
      setTimeout(() => w.terminate(), 50);
    }
  }
}

// UbuPlayer presents on a canvas, so it does not inherit the browser's native
// video-element screen lock. Keep the asynchronous lock ownership separate
// from decoding, audio clocks and room playback policy.

/**
 * The browser may deny or revoke a lock. Try once per eligible document
 * epoch; a visibility/eligibility change permits another attempt. The
 * current request owns its result even when the player changes state.
 * @typedef {{key: object, request: () => Promise<WakeLockSentinel>}} LockContext
 */
export function createWakeLockLease() {
  /** @type {LockContext | undefined} */
  let wanted;
  /** @type {WakeLockSentinel | undefined} */
  let held;
  let generation = 0,
    attempted = -1,
    pending = false,
    destroyed = false;

  /** @param {WakeLockSentinel | undefined} lock */
  function release(lock) {
    if (!lock || lock.released) return;
    try {
      void lock.release().catch(() => {});
    } catch {}
  }

  function acquire() {
    if (destroyed || !wanted || held || pending || attempted === generation) return;
    const context = wanted,
      revision = generation;
    attempted = revision;
    pending = true;
    void (async () => {
      try {
        const lock = await context.request();
        if (destroyed || revision !== generation || !wanted || lock.released) {
          release(lock);
          return;
        }
        held = lock;
        lock.addEventListener(
          'release',
          () => {
            if (held === lock) held = undefined;
            // Do not fight a browser/system revocation. A later eligible epoch
            // (e.g. hiding and restoring the page) may acquire again.
          },
          { once: true },
        );
      } catch {
        // Unsupported, denied or revoked is not a playback failure.
      } finally {
        pending = false;
        // A pause, source change or document move may have made this request
        // obsolete while the next eligible epoch was waiting for it.
        acquire();
      }
    })();
  }

  /** @param {LockContext} [context] */
  function update(context) {
    if (destroyed || wanted?.key === context?.key) return;
    wanted = context;
    generation++;
    const prior = held;
    held = undefined;
    release(prior);
    acquire();
  }

  return {
    update,
    destroy() {
      update(undefined);
      destroyed = true;
    },
  };
}

/** Native-like eligibility. Silent/muted images must be large and mostly on-screen. */
export function screenWakeLockEligible({
  playing = false,
  video = false,
  connected = false,
  visible = false,
  audible = false,
  pictureInPicture = false,
  intersection = 0,
  viewportShare = 0,
} = {}) {
  return (
    playing &&
    video &&
    connected &&
    visible &&
    (audible || pictureInPicture || (intersection >= 0.75 && viewportShare >= 0.2))
  );
}

/**
 * Own the canvas's document, not the opener, so Document PiP releases the old
 * document's lock and can take its own when supported.
 * @param {HTMLCanvasElement | null} canvas
 * @param {() => {enabled: boolean, video: boolean, audible: boolean}} state
 */
export function createPlayerWakeLock(canvas, state) {
  const lease = createWakeLockLease();
  /** @type {Document | undefined} */
  let owner;
  /** @type {Document | undefined} */
  let lastDocument;
  /** @type {Window | undefined} */
  let ownerWindow;
  /** @type {IntersectionObserver | undefined} */
  let observer;
  let observedThreshold;
  let playing = false,
    connected = false,
    pageHidden = false,
    intersection = 0;

  function hidePage() {
    pageHidden = true;
    lease.update(undefined);
  }
  function showPage() {
    pageHidden = false;
    refresh();
  }
  function unbind() {
    const priorObserver = observer,
      priorOwner = owner,
      priorWindow = ownerWindow;
    observer = owner = ownerWindow = undefined;
    observedThreshold = undefined;
    intersection = 0;
    pageHidden = false;
    lease.update(undefined);
    // The PiP document may already be closing. Release the lease even if
    // removing an observer/listener on that old document is no longer possible.
    try {
      priorObserver?.disconnect();
    } catch {}
    try {
      priorOwner?.removeEventListener('visibilitychange', refresh);
      priorOwner?.removeEventListener('fullscreenchange', refresh);
      priorWindow?.removeEventListener('resize', refresh);
      priorWindow?.removeEventListener('pagehide', hidePage);
      priorWindow?.removeEventListener('pageshow', showPage);
    } catch {}
  }

  function bind() {
    const doc = canvas?.ownerDocument;
    if (doc === owner) return;
    unbind();
    const win = doc?.defaultView;
    if (!doc || !win || !canvas?.isConnected || !win.navigator?.wakeLock?.request) return;
    owner = doc;
    ownerWindow = win;
    doc.addEventListener('visibilitychange', refresh);
    doc.addEventListener('fullscreenchange', refresh);
    win.addEventListener('resize', refresh);
    win.addEventListener('pagehide', hidePage);
    win.addEventListener('pageshow', showPage);
    observeAt(0.75);
  }

  // Native Chromium uses both target fraction and fraction of the viewport.
  // The public observer supplies target fraction only; derive the second
  // threshold from the canvas/viewport area and update it on resize.
  function observeAt(threshold) {
    if (!owner || !canvas || observedThreshold === threshold) return;
    const doc = owner;
    observedThreshold = threshold;
    observer?.disconnect();
    observer = undefined;
    const Observer = doc.defaultView?.IntersectionObserver;
    if (typeof Observer !== 'function') return;
    try {
      const next = new Observer(
        entries => {
          if (owner !== doc || observer !== next) return;
          const entry = entries.find(entry => entry.target === canvas);
          if (!entry) return;
          intersection = entry.isIntersecting ? entry.intersectionRatio : 0;
          refresh();
        },
        { threshold: [0, 0.75, threshold, 1] },
      );
      observer = next;
      next.observe(canvas);
    } catch {
      observer?.disconnect();
      observer = undefined;
    }
  }

  function refresh() {
    try {
      reconcile();
    } catch {
      // Wake-lock API/document failures must never interrupt media playback.
      unbind();
    }
  }
  function reconcile() {
    const status = state();
    lastDocument = canvas?.ownerDocument;
    connected = Boolean(canvas?.isConnected);
    if (!playing || !status.enabled || !status.video || !connected) {
      unbind();
      return;
    }
    bind();
    const lock = ownerWindow?.navigator?.wakeLock;
    if (!owner || !lock || !ownerWindow) {
      lease.update(undefined);
      return;
    }
    const pip =
      /** @type {Window & { documentPictureInPicture?: {window?: Window} }} */ (globalThis.window)
        ?.documentPictureInPicture?.window === ownerWindow;
    const visible = !pageHidden && owner.visibilityState === 'visible';
    let viewportShare = 0;
    if (visible && !status.audible && !pip && canvas) {
      const rect = canvas.getBoundingClientRect();
      const width = owner.documentElement.clientWidth || ownerWindow.innerWidth,
        height = owner.documentElement.clientHeight || ownerWindow.innerHeight;
      if (width > 0 && height > 0) {
        const area = (Math.max(0, rect.width) * Math.max(0, rect.height)) / (width * height);
        // The extra target threshold is meaningful for canvases near 20% of
        // the viewport, where 75% visibility alone could still be too small.
        observeAt(Math.round(Math.min(1, Math.max(0.75, area > 0 ? 0.2 / area : 1)) * 1000) / 1000);
        if (!observer) {
          const intersectWidth = Math.max(0, Math.min(rect.right, width) - Math.max(0, rect.left));
          const intersectHeight = Math.max(0, Math.min(rect.bottom, height) - Math.max(0, rect.top));
          intersection =
            rect.width > 0 && rect.height > 0 ? (intersectWidth * intersectHeight) / (rect.width * rect.height) : 0;
        }
        viewportShare = area * intersection;
      }
    }
    lease.update(
      screenWakeLockEligible({
        playing,
        video: status.video,
        connected,
        visible,
        audible: status.audible,
        pictureInPicture: pip,
        intersection,
        viewportShare,
      })
        ? { key: owner, request: () => lock.request('screen') }
        : undefined,
    );
  }

  return {
    start() {
      playing = true;
      refresh();
    },
    refresh,
    // Canvas adoption can leave a ResizeObserver in the old document. The
    // existing player clock only checks identity here, never layout per tick.
    checkDocument() {
      if (playing && (canvas?.ownerDocument !== lastDocument || Boolean(canvas?.isConnected) !== connected)) refresh();
    },
    stop() {
      playing = false;
      unbind();
    },
    destroy() {
      playing = false;
      unbind();
      lease.destroy();
    },
  };
}
