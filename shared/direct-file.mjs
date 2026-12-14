// Direct, ordered byte ranges and multiplexed multi-file transfer for UbuPlayer.
// The embedding room owns consent, authenticated signaling and the lifetime of each pair.
// Strictly private host-candidate-only WebRTC DataChannels: no STUN, TURN, trackers or relays.

import { DIRECT_BLOCK_BYTES } from './direct-cache.mjs';

const MAX_RANGE_BYTES = 1024 * 1024;
const FRAME_BYTES = 16 * 1024;
const MAX_SENDER_PENDING = 8;
const MAX_RECEIVER_INFLIGHT = 2;
const HIGH_WATER_MARK = 512 * 1024;
const LOW_WATER_MARK = 128 * 1024;
const CONNECT_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 25000;
const DISCONNECT_GRACE_MS = 2500;
const HTTP_CHUNK_BYTES = 4 * 1024 * 1024;
const PRELOAD_DEFAULT_BUFFER_SEC = 25;
const PRELOAD_DEFAULT_AHEAD_BYTES = 8 * 1024 * 1024;

export function validFileRange(start, end, size) {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= size &&
    end - start <= MAX_RANGE_BYTES
  );
}

// Only accept a single, data-only session with host candidates. Both ends
// gather completely before signaling; there is no later trickle channel.
export function validDirectSdp(sdp) {
  if (typeof sdp !== 'string' || sdp.length > 16384 || !sdp.startsWith('v=0')) return false;
  const sections = sdp.match(/^m=.*/gm) || [];
  const candidates = sdp.match(/^a=candidate:.*/gim) || [];
  return (
    sections.length === 1 &&
    /^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/i.test(sections[0]) &&
    candidates.length > 0 &&
    candidates.length <= 48 &&
    candidates.every(line => / typ host(?: |$)/i.test(line) && !/ typ (?:relay|srflx|prflx)/i.test(line))
  );
}

/**
 * Sliding-window transfer speed meter (bytes/second). Returns 0 once idle.
 * @param {{ windowMs?: number, staleMs?: number, now?: () => number }} [options]
 */
export function createRateMeter({ windowMs = 2500, staleMs = 2000, now = () => performance.now() } = {}) {
  const samples = [];
  let totalWindowBytes = 0;
  let lastAt = 0;

  function prune(t) {
    const cutoff = t - windowMs;
    while (samples.length && samples[0].at < cutoff) {
      totalWindowBytes -= samples.shift().bytes;
    }
    if (!samples.length) totalWindowBytes = 0;
  }

  return {
    record(bytes, at = now()) {
      const n = Number(bytes);
      if (!(n > 0)) return;
      samples.push({ at, bytes: n });
      totalWindowBytes += n;
      lastAt = at;
      prune(at);
    },
    bytesPerSecond(at = now()) {
      prune(at);
      if (!samples.length || at - lastAt > staleMs) return 0;
      const spanMs = Math.max(350, Math.min(windowMs, at - samples[0].at + 200));
      return Math.round((totalWindowBytes * 1000) / spanMs);
    },
    reset() {
      samples.length = 0;
      totalWindowBytes = 0;
      lastAt = 0;
    },
  };
}

/**
 * Compute an ephemeral, room-scoped content tag for a local File/Blob so a receiver
 * can verify whether a re-shared file matches an existing partial cache without ever
 * inferring identity from filenames or durations and without publishing a persistent hash.
 * @param {Blob} file
 * @param {string} roomScope
 */
export async function fileContentTag(file, roomScope = '') {
  if (!file || typeof file.slice !== 'function' || !globalThis.crypto?.subtle) return '';
  const size = Number(file.size) || 0;
  const sampleSize = 64 * 1024;
  const parts = [new TextEncoder().encode(`${roomScope}:${size}:`)];
  const offsets = [0];
  if (size > sampleSize * 2) offsets.push(Math.floor((size - sampleSize) / 2));
  if (size > sampleSize) offsets.push(Math.max(0, size - sampleSize));
  for (const start of offsets) {
    const end = Math.min(size, start + sampleSize);
    const buf = await file.slice(start, end).arrayBuffer();
    parts.push(new Uint8Array(buf));
  }
  const totalLen = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) {
    combined.set(p, offset);
    offset += p.byteLength;
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', combined);
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function makeAbortError(message = 'Transfer cancelled.') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function makeTypedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Multiplexed WebRTC DataChannel peer supporting multiple authorized files over a
 * single host-candidate-only RTCPeerConnection.
 *
 * - role === 'sender': answers offers, serves validated block requests for shares in
 *   its live authorized share map (`setShares`), supports mid-block cancellation and
 *   immediate revocation without closing unrelated authorized files.
 * - role === 'receiver': initiates offers, requests file metadata and byte ranges for
 *   any shareId offered by this sender, supports cancellation and truthful speed metering.
 *
 * @param {{
 *   role: 'sender' | 'receiver',
 *   shares?: Map<string, { file: Blob, size: number, contentTag?: string }>,
 *   signal: (sdp: string) => void,
 *   onOpen?: () => void,
 *   onClose?: () => void,
 *   onFailure: (message: string) => void,
 *   onActivity?: () => void,
 *   RTCPeerConnectionImpl?: typeof RTCPeerConnection,
 * }} options
 */
export function createDirectPeer({
  role,
  shares: initialShares,
  signal,
  onOpen,
  onClose,
  onFailure,
  onActivity,
  RTCPeerConnectionImpl = globalThis.RTCPeerConnection,
}) {
  const isSender = role === 'sender';
  const pc = new RTCPeerConnectionImpl({ iceServers: [] });
  const channel = pc.createDataChannel('uburoom-file', { negotiated: true, id: 0, ordered: true });
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = LOW_WATER_MARK;

  let shares = initialShares instanceof Map ? new Map(initialShares) : new Map();
  let closed = false;
  let opened = false;
  let accepted = false;
  let gathered;
  let resumeSend;
  let disconnectTimer = null;
  let connectTimer = setTimeout(() => fail('Direct connection timed out. Try your own copy.'), CONNECT_TIMEOUT_MS);

  const uploadMeter = createRateMeter();
  const downloadMeter = createRateMeter();
  const shareUploadMeters = new Map();
  const shareDownloadMeters = new Map();

  function meterFor(map, shareId) {
    let m = map.get(shareId);
    if (!m) {
      m = createRateMeter();
      map.set(shareId, m);
    }
    return m;
  }

  // Sender state
  const senderQueue = [];
  const cancelledIds = new Set();
  let senderActive = false;

  // Receiver state
  let nextReqId = 1;
  /** @type {Map<number, { id: number, type: 'meta' | 'get', shareId: string, expected: number, bytes: Uint8Array | null, offset: number, resolve: Function, reject: Function, timer: any }>} */
  const pending = new Map();
  /** @type {{ id: number, shareId: string, expected: number, bytes: Uint8Array, offset: number } | null} */
  let activeBinary = null;

  function clearTimers() {
    clearTimeout(connectTimer);
    connectTimer = null;
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimers();
    gathered?.();
    resumeSend?.();
    senderQueue.length = 0;
    cancelledIds.clear();
    activeBinary = null;
    for (const req of pending.values()) {
      clearTimeout(req.timer);
      req.reject(makeTypedError('Direct connection closed.', 'closed'));
    }
    pending.clear();
    try {
      channel.close();
    } catch {}
    try {
      pc.close();
    } catch {}
    onClose?.();
  }

  function fail(message = 'Direct connection lost.') {
    if (closed) return;
    close();
    onFailure?.(message);
  }

  function handleConnectionState() {
    if (closed) return;
    const state = pc.connectionState;
    const ice = pc.iceConnectionState;
    if (state === 'failed' || state === 'closed' || ice === 'failed') {
      fail('Direct connection lost.');
      return;
    }
    if (state === 'disconnected' || ice === 'disconnected') {
      if (!disconnectTimer) {
        disconnectTimer = setTimeout(() => {
          if (!closed && (pc.connectionState !== 'connected' || channel.readyState !== 'open')) {
            fail('Direct connection lost.');
          }
        }, DISCONNECT_GRACE_MS);
      }
      return;
    }
    if (state === 'connected') {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  }

  pc.onconnectionstatechange = handleConnectionState;
  pc.oniceconnectionstatechange = handleConnectionState;
  channel.onclose = () => fail('Direct connection closed.');
  channel.onerror = () => fail('Direct connection error.');
  channel.onbufferedamountlow = () => {
    const fn = resumeSend;
    resumeSend = null;
    fn?.();
  };

  async function describe(description) {
    await pc.setLocalDescription(description);
    if (!closed && pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        gathered = resolve;
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') resolve();
        };
      });
    }
    if (closed) return;
    const sdp = pc.localDescription?.sdp || '';
    if (!validDirectSdp(sdp)) return fail('No direct network path. Try your own copy.');
    signal(sdp);
  }

  function sendJson(obj) {
    if (closed || channel.readyState !== 'open') return false;
    channel.send(JSON.stringify(obj));
    return true;
  }

  async function pumpSender() {
    if (senderActive || closed) return;
    senderActive = true;
    try {
      while (!closed && senderQueue.length > 0) {
        const req = senderQueue.shift();
        if (cancelledIds.delete(req.id)) {
          sendJson({ t: 'aborted', id: req.id });
          continue;
        }
        const share = shares.get(req.s);
        if (!share || !share.file) {
          sendJson({ t: 'err', id: req.id, code: 'revoked' });
          continue;
        }
        if (req.t === 'meta') {
          sendJson({
            t: 'meta',
            id: req.id,
            s: req.s,
            size: share.file.size,
            tag: share.contentTag || '',
          });
          continue;
        }
        if (req.t === 'get') {
          if (!validFileRange(req.a, req.b, share.file.size)) {
            sendJson({ t: 'err', id: req.id, code: 'invalid-range' });
            continue;
          }
          let bytes;
          try {
            bytes = new Uint8Array(await share.file.slice(req.a, req.b).arrayBuffer());
          } catch {
            sendJson({ t: 'err', id: req.id, code: 'read-error' });
            continue;
          }
          if (closed) return;
          if (cancelledIds.delete(req.id)) {
            sendJson({ t: 'aborted', id: req.id });
            continue;
          }
          if (!shares.has(req.s)) {
            sendJson({ t: 'err', id: req.id, code: 'revoked' });
            continue;
          }
          if (bytes.byteLength !== req.b - req.a) {
            sendJson({ t: 'err', id: req.id, code: 'read-error' });
            continue;
          }
          if (!sendJson({ t: 'ok', id: req.id, s: req.s, a: req.a, b: req.b, n: bytes.byteLength })) return;
          let aborted = false;
          for (let offset = 0; offset < bytes.byteLength; offset += FRAME_BYTES) {
            if (cancelledIds.delete(req.id) || !shares.has(req.s)) {
              sendJson({ t: 'aborted', id: req.id });
              aborted = true;
              break;
            }
            if (channel.bufferedAmount > HIGH_WATER_MARK) {
              await new Promise(resolve => {
                resumeSend = resolve;
              });
            }
            if (closed) return;
            if (cancelledIds.delete(req.id) || !shares.has(req.s)) {
              sendJson({ t: 'aborted', id: req.id });
              aborted = true;
              break;
            }
            const chunk = bytes.subarray(offset, offset + FRAME_BYTES);
            channel.send(chunk);
            uploadMeter.record(chunk.byteLength);
            meterFor(shareUploadMeters, req.s).record(chunk.byteLength);
            onActivity?.();
          }
          if (aborted) continue;
        }
      }
    } catch {
      fail('Direct transfer failed.');
    } finally {
      senderActive = false;
    }
  }

  function handleSenderMessage(raw) {
    if (typeof raw !== 'string' || raw.length > 256) return fail('Malformed peer request.');
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return fail('Malformed peer request.');
    }
    if (!msg || typeof msg !== 'object') return fail('Malformed peer request.');
    if (msg.t === 'cancel') {
      if (!Number.isSafeInteger(msg.id) || msg.id <= 0) return;
      const queuedIdx = senderQueue.findIndex(r => r.id === msg.id);
      if (queuedIdx >= 0) {
        senderQueue.splice(queuedIdx, 1);
        sendJson({ t: 'aborted', id: msg.id });
      } else {
        cancelledIds.add(msg.id);
        if (cancelledIds.size > 64) {
          cancelledIds.delete(cancelledIds.values().next().value);
        }
      }
      return;
    }
    if (msg.t !== 'meta' && msg.t !== 'get') return fail('Unsupported peer request.');
    if (!Number.isSafeInteger(msg.id) || msg.id <= 0 || typeof msg.s !== 'string' || msg.s.length > 64) {
      return fail('Invalid peer request.');
    }
    if (senderQueue.length >= MAX_SENDER_PENDING) {
      sendJson({ t: 'err', id: msg.id, code: 'busy' });
      return;
    }
    senderQueue.push(msg);
    void pumpSender();
  }

  function finishPending(id, fn) {
    const req = pending.get(id);
    if (!req) return;
    pending.delete(id);
    clearTimeout(req.timer);
    fn(req);
  }

  function handleReceiverControl(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return fail('Malformed peer response.');
    }
    if (!msg || typeof msg !== 'object' || !Number.isSafeInteger(msg.id)) return fail('Malformed peer response.');
    if (msg.t === 'aborted') {
      if (activeBinary?.id === msg.id) activeBinary = null;
      finishPending(msg.id, req => req.reject(makeAbortError('Transfer cancelled.')));
      return;
    }
    if (msg.t === 'err') {
      if (activeBinary?.id === msg.id) activeBinary = null;
      const code = typeof msg.code === 'string' ? msg.code : 'unavailable';
      const label =
        code === 'revoked' ? 'Sharing was stopped.' : code === 'busy' ? 'Sender is busy.' : 'File range unavailable.';
      finishPending(msg.id, req => req.reject(makeTypedError(label, code)));
      return;
    }
    if (msg.t === 'meta') {
      if (!Number.isSafeInteger(msg.size) || msg.size <= 0) {
        return fail('Invalid file size from peer.');
      }
      finishPending(msg.id, req =>
        req.resolve({
          size: msg.size,
          contentTag: typeof msg.tag === 'string' ? msg.tag : '',
        }),
      );
      return;
    }
    if (msg.t === 'ok') {
      if (activeBinary) return fail('Unexpected overlapping transfer frame.');
      const req = pending.get(msg.id);
      if (!req || req.type !== 'get' || msg.n !== req.expected) {
        // Might have been cancelled locally; accept and discard or fail if unexpected size.
        if (!req && Number.isSafeInteger(msg.n) && msg.n > 0 && msg.n <= MAX_RANGE_BYTES) {
          activeBinary = { id: msg.id, shareId: String(msg.s || ''), expected: msg.n, bytes: null, offset: 0 };
          return;
        }
        return fail('Unexpected transfer length.');
      }
      activeBinary = {
        id: msg.id,
        shareId: req.shareId,
        expected: msg.n,
        bytes: new Uint8Array(msg.n),
        offset: 0,
      };
      return;
    }
    fail('Unsupported peer message.');
  }

  function handleReceiverBinary(buf) {
    if (!activeBinary) return fail('Unexpected binary frame.');
    const len = buf.byteLength;
    if (!len || len > FRAME_BYTES || activeBinary.offset + len > activeBinary.expected) {
      return fail('Invalid binary frame size.');
    }
    if (activeBinary.bytes) {
      activeBinary.bytes.set(new Uint8Array(buf), activeBinary.offset);
    }
    activeBinary.offset += len;
    downloadMeter.record(len);
    if (activeBinary.shareId) meterFor(shareDownloadMeters, activeBinary.shareId).record(len);
    onActivity?.();
    if (activeBinary.offset === activeBinary.expected) {
      const done = activeBinary;
      activeBinary = null;
      if (done.bytes) {
        finishPending(done.id, req => req.resolve(done.bytes));
      }
    }
  }

  channel.onopen = () => {
    if (closed) return;
    opened = true;
    clearTimeout(connectTimer);
    connectTimer = null;
    onOpen?.();
  };

  channel.onmessage = event => {
    if (closed) return;
    const data = event.data;
    if (isSender) {
      handleSenderMessage(data);
      return;
    }
    if (typeof data === 'string') {
      handleReceiverControl(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      handleReceiverBinary(data);
      return;
    }
    if (typeof Blob === 'function' && data instanceof Blob) {
      void data.arrayBuffer().then(buf => {
        if (!closed) handleReceiverBinary(buf);
      });
      return;
    }
    fail('Unsupported peer payload.');
  };

  function cancelRequest(id) {
    const req = pending.get(id);
    if (!req) return;
    pending.delete(id);
    clearTimeout(req.timer);
    if (activeBinary?.id === id) {
      activeBinary.bytes = null; // discard remaining frames until aborted or complete
    }
    sendJson({ t: 'cancel', id });
    req.reject(makeAbortError('Transfer cancelled.'));
  }

  function sendRequest(payload, { type, shareId, expected = 0, signal: reqSignal } = {}) {
    if (closed || !opened || channel.readyState !== 'open') {
      return Promise.reject(makeTypedError('Direct connection unavailable.', 'closed'));
    }
    if (reqSignal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    const id = nextReqId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => cancelRequest(id);
      const cleanup = () => {
        reqSignal?.removeEventListener?.('abort', onAbort);
      };
      const timer = setTimeout(() => {
        cleanup();
        cancelRequest(id);
        fail('File transfer stalled.');
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, {
        id,
        type,
        shareId,
        expected,
        bytes: null,
        offset: 0,
        resolve: val => {
          cleanup();
          resolve(val);
        },
        reject: err => {
          cleanup();
          reject(err);
        },
        timer,
      });
      reqSignal?.addEventListener?.('abort', onAbort, { once: true });
      if (!sendJson({ ...payload, id })) {
        cleanup();
        clearTimeout(timer);
        pending.delete(id);
        reject(makeTypedError('Direct connection closed.', 'closed'));
      }
    });
  }

  return {
    role,
    get isOpen() {
      return opened && !closed && channel.readyState === 'open';
    },
    get isClosed() {
      return closed;
    },
    get inflightCount() {
      return pending.size;
    },
    setShares(nextShares) {
      shares = nextShares instanceof Map ? new Map(nextShares) : new Map();
      // Prune stale per-share meters for removed shares.
      for (const key of shareUploadMeters.keys()) {
        if (!shares.has(key)) shareUploadMeters.delete(key);
      }
    },
    getMeta(shareId, { signal: reqSignal } = {}) {
      return sendRequest({ t: 'meta', s: shareId }, { type: 'meta', shareId, signal: reqSignal });
    },
    getRange(shareId, start, end, { signal: reqSignal } = {}) {
      return sendRequest(
        { t: 'get', s: shareId, a: start, b: end },
        { type: 'get', shareId, expected: end - start, signal: reqSignal },
      );
    },
    getStats() {
      const shareRates = new Map();
      for (const [sid, meter] of shareUploadMeters) {
        const bps = meter.bytesPerSecond();
        if (bps > 0) shareRates.set(sid, { uploadBps: bps, downloadBps: 0 });
      }
      for (const [sid, meter] of shareDownloadMeters) {
        const bps = meter.bytesPerSecond();
        const cur = shareRates.get(sid) || { uploadBps: 0, downloadBps: 0 };
        if (bps > 0) shareRates.set(sid, { ...cur, downloadBps: bps });
      }
      return {
        status: closed ? 'closed' : opened ? 'connected' : 'connecting',
        uploadBps: uploadMeter.bytesPerSecond(),
        downloadBps: downloadMeter.bytesPerSecond(),
        shareRates,
      };
    },
    close,
    async offer() {
      try {
        await describe(await pc.createOffer());
      } catch {
        fail('Could not create direct connection offer.');
      }
    },
    async accept(sdp) {
      if (closed || accepted || !validDirectSdp(sdp)) return fail('Invalid direct connection description.');
      accepted = true;
      try {
        await pc.setRemoteDescription({ type: isSender ? 'offer' : 'answer', sdp });
        if (isSender && !closed) await describe(await pc.createAnswer());
      } catch {
        fail('Could not accept direct connection description.');
      }
    },
  };
}

/**
 * Coordinates cached P2P file reception, demand-first prioritization, opportunistic
 * active lookahead, and bounded 1-at-a-time background queue preloading across one
 * or more multiplexed sender peer connections.
 *
 * @param {{
 *   cache: ReturnType<import('./direct-cache.mjs').createDirectCache>,
 *   roomId?: string,
 *   preloadEnabled?: boolean,
 *   preloadBufferThresholdSec?: number,
 *   preloadMinAheadBytes?: number,
 *   onStats?: () => void,
 * }} options
 */
export function createDirectTransferManager({
  cache,
  roomId = '',
  preloadEnabled: initialPreload = true,
  preloadBufferThresholdSec = PRELOAD_DEFAULT_BUFFER_SEC,
  preloadMinAheadBytes = PRELOAD_DEFAULT_AHEAD_BYTES,
  onStats,
}) {
  const blockSize = cache.blockSize || DIRECT_BLOCK_BYTES;
  let preloadEnabled = Boolean(initialPreload);
  let activeFileId = null;
  let queueOrder = [];
  let activeBufferedAheadSec = 0;
  let closed = false;
  let pumpScheduled = false;

  /** @type {Map<string, ReturnType<typeof createDirectPeer>>} */
  const peers = new Map();
  /** @type {Map<string, FileTransferEntry>} */
  const entries = new Map();

  function cacheKeyFor(fileId) {
    return `${roomId}:${fileId}`;
  }

  function notify() {
    onStats?.();
  }

  function syncCachePriority() {
    const ordered = [];
    if (activeFileId) ordered.push(cacheKeyFor(activeFileId));
    for (const id of queueOrder) {
      if (id && id !== activeFileId) ordered.push(cacheKeyFor(id));
    }
    cache.setPriorityOrder(ordered);
  }

  function ensureEntry({ fileId, shareId = '', senderPeerId = '', senderName = '', size = 0 }) {
    let entry = entries.get(fileId);
    if (!entry) {
      const rateMeter = createRateMeter();
      entry = {
        fileId,
        cacheKey: cacheKeyFor(fileId),
        shareId,
        senderPeerId,
        senderName,
        size: Math.max(0, Math.floor(Number(size) || 0)),
        contentTag: '',
        metaVerified: false,
        metaPromise: null,
        cacheHandle: null,
        status: 'idle',
        error: '',
        rateMeter,
        // Demand requests: blockIdx -> { promise, waiters: Set<AbortSignal>, controller, priority: 0|1|2 }
        inflightBlocks: new Map(),
        // Pending demand block queue (ordered by urgency)
        demandQueue: [],
        anchorBlock: 0,
        evictCallbacks: new Set(),
        reader: null,
      };
      if (entry.size > 0) {
        entry.cacheHandle = cache.getOrCreateFile(entry.cacheKey, entry.size);
        entry.cacheHandle.onEvict(blocks => {
          for (const fn of entry.evictCallbacks) {
            try {
              fn(blocks);
            } catch {}
          }
          notify();
        });
      }
      entries.set(fileId, entry);
    } else {
      if (shareId) entry.shareId = shareId;
      if (senderPeerId) entry.senderPeerId = senderPeerId;
      if (senderName) entry.senderName = senderName;
      if (size > 0 && entry.size === 0) {
        entry.size = Math.floor(size);
        entry.cacheHandle = cache.getOrCreateFile(entry.cacheKey, entry.size, entry.contentTag);
        entry.cacheHandle.onEvict(blocks => {
          for (const fn of entry.evictCallbacks) {
            try {
              fn(blocks);
            } catch {}
          }
          notify();
        });
      }
    }
    return entry;
  }

  function cancelNonDemandInflight(exceptFileId = '', minPriority = 1) {
    for (const entry of entries.values()) {
      if (exceptFileId && entry.fileId === exceptFileId && minPriority > 1) continue;
      for (const task of entry.inflightBlocks.values()) {
        if (task.priority >= minPriority && !task.controller.signal.aborted) {
          task.controller.abort();
        }
      }
    }
  }

  async function ensureMeta(entry) {
    if (entry.cacheHandle?.complete) return { size: entry.size, contentTag: entry.contentTag };
    if (entry.metaVerified && entry.size > 0 && entry.cacheHandle) {
      return { size: entry.size, contentTag: entry.contentTag };
    }
    if (entry.metaPromise) return entry.metaPromise;
    const peer = peers.get(entry.senderPeerId);
    if (!peer || !peer.isOpen || !entry.shareId) {
      throw makeTypedError('Sender is currently unavailable.', 'sender-unavailable');
    }
    entry.metaPromise = (async () => {
      const meta = await peer.getMeta(entry.shareId);
      if (closed || entries.get(entry.fileId) !== entry) throw makeAbortError();
      const prevHandle = entry.cacheHandle;
      const mismatch =
        prevHandle &&
        (prevHandle.size !== meta.size ||
          (prevHandle.contentTag && meta.contentTag && prevHandle.contentTag !== meta.contentTag));
      if (mismatch) {
        await cache.deleteFile(entry.cacheKey);
        entry.cacheHandle = null;
      }
      entry.size = meta.size;
      entry.contentTag = meta.contentTag || '';
      entry.metaVerified = true;
      if (!entry.cacheHandle) {
        entry.cacheHandle = cache.getOrCreateFile(entry.cacheKey, entry.size, entry.contentTag);
        entry.cacheHandle.onEvict(blocks => {
          for (const fn of entry.evictCallbacks) {
            try {
              fn(blocks);
            } catch {}
          }
          notify();
        });
      } else if (entry.contentTag && !entry.cacheHandle.contentTag) {
        entry.cacheHandle.contentTag = entry.contentTag;
      }
      if (entry.cacheHandle.complete) {
        entry.status = 'complete';
      }
      notify();
      return meta;
    })().finally(() => {
      entry.metaPromise = null;
    });
    return entry.metaPromise;
  }

  function fetchBlock(entry, blockIdx, priority) {
    const existing = entry.inflightBlocks.get(blockIdx);
    if (existing) {
      if (priority < existing.priority) existing.priority = priority;
      return existing.promise;
    }
    const peer = peers.get(entry.senderPeerId);
    if (!peer || !peer.isOpen || !entry.shareId) {
      return Promise.reject(makeTypedError('Sender is currently unavailable.', 'sender-unavailable'));
    }
    const start = blockIdx * blockSize;
    const end = Math.min(entry.size, start + blockSize);
    if (end <= start) return Promise.resolve(new Uint8Array(0));

    const controller = new AbortController();
    const task = { blockIdx, priority, controller, promise: null };

    const promise = (async () => {
      if (priority === 0) {
        // Demand read preempts any background queue preloading immediately.
        cancelNonDemandInflight('', 2);
      }
      const bytes = await peer.getRange(entry.shareId, start, end, { signal: controller.signal });
      if (closed || entries.get(entry.fileId) !== entry) throw makeAbortError();
      entry.rateMeter.record(bytes.byteLength);
      if (entry.cacheHandle) {
        await entry.cacheHandle.putBlock(blockIdx, bytes);
        if (entry.cacheHandle.complete) {
          entry.status = 'complete';
          entry.error = '';
        }
      }
      notify();
      return bytes;
    })()
      .catch(err => {
        if (err?.code === 'revoked') {
          void revokeShare(entry.fileId, entry.shareId);
        }
        throw err;
      })
      .finally(() => {
        if (entry.inflightBlocks.get(blockIdx) === task) {
          entry.inflightBlocks.delete(blockIdx);
        }
        schedulePump();
      });

    task.promise = promise;
    entry.inflightBlocks.set(blockIdx, task);
    return promise;
  }

  async function readBlock(entry, blockIdx, priority = 0) {
    if (entry.cacheHandle?.hasBlock(blockIdx)) {
      const hit = await entry.cacheHandle.getBlock(blockIdx);
      if (hit) return hit;
    }
    if (!entry.metaVerified && !entry.cacheHandle?.complete) {
      await ensureMeta(entry);
      if (entry.cacheHandle?.hasBlock(blockIdx)) {
        const hit = await entry.cacheHandle.getBlock(blockIdx);
        if (hit) return hit;
      }
    }
    return fetchBlock(entry, blockIdx, priority);
  }

  function hasPendingDemand(fileId = activeFileId) {
    const entry = fileId ? entries.get(fileId) : null;
    if (!entry) return false;
    for (const task of entry.inflightBlocks.values()) {
      if (task.priority === 0) return true;
    }
    return false;
  }

  function canPreloadUpcoming() {
    if (!preloadEnabled || closed) return false;
    if (!activeFileId) return true;
    const active = entries.get(activeFileId);
    if (!active) return true;
    if (hasPendingDemand(activeFileId)) return false;
    if (active.cacheHandle?.complete) return true;
    if (!active.cacheHandle) return false;
    const aheadBytes = active.cacheHandle.cachedAheadBytes(active.anchorBlock);
    return activeBufferedAheadSec >= preloadBufferThresholdSec && aheadBytes >= preloadMinAheadBytes;
  }

  function schedulePump() {
    if (closed || pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      pumpBackground();
    });
  }

  function selectPreloadTarget() {
    if (!canPreloadUpcoming()) return null;
    for (const id of queueOrder) {
      if (!id || id === activeFileId) continue;
      const entry = entries.get(id);
      if (!entry || !entry.shareId || !entry.senderPeerId) continue;
      if (entry.cacheHandle?.complete) {
        entry.status = 'complete';
        continue;
      }
      const peer = peers.get(entry.senderPeerId);
      if (!peer?.isOpen) continue;
      return entry;
    }
    return null;
  }

  function preloadTargetNeedsPeerSlot(entry) {
    if (!entry || entry.cacheHandle?.complete) return false;
    if (!entry.metaVerified) return true;
    return Boolean(
      entry.cacheHandle?.canAcceptMoreBackgroundBytes(blockSize) && findNextUnscheduledBlock(entry, 0, false) >= 0,
    );
  }

  function pumpBackground() {
    if (closed) return;

    const preloadAllowed = canPreloadUpcoming();
    const targetPreload = preloadAllowed ? selectPreloadTarget() : null;

    // 1. Active file opportunistic lookahead (Priority 1)
    if (activeFileId) {
      const active = entries.get(activeFileId);
      if (active && !active.cacheHandle?.complete && active.shareId && active.senderPeerId) {
        const peer = peers.get(active.senderPeerId);
        if (peer?.isOpen && !hasPendingDemand(activeFileId)) {
          if (!active.metaVerified) {
            if (!active.metaPromise) {
              void ensureMeta(active)
                .then(() => schedulePump())
                .catch(() => {});
            }
            return;
          }
          if (active.cacheHandle && active.cacheHandle.canAcceptMoreBackgroundBytes(blockSize)) {
            // Once active playback is comfortably buffered ahead and an upcoming title on the
            // same sender is eligible to preload, keep one slot for active lookahead and reserve
            // one slot so background queue preloading is not starved until active hits 100%.
            const shareSlotWithPreload =
              Boolean(targetPreload) &&
              targetPreload.senderPeerId === active.senderPeerId &&
              preloadTargetNeedsPeerSlot(targetPreload);
            const activeSlotLimit = shareSlotWithPreload
              ? Math.max(1, MAX_RECEIVER_INFLIGHT - 1)
              : MAX_RECEIVER_INFLIGHT;
            while (active.inflightBlocks.size < activeSlotLimit && peer.inflightCount < MAX_RECEIVER_INFLIGHT) {
              const nextBlock = findNextUnscheduledBlock(active, active.anchorBlock, true);
              if (nextBlock < 0) break;
              active.status = 'downloading';
              void fetchBlock(active, nextBlock, 1).catch(() => {});
            }
          }
        }
      }
    }

    // 2. Bounded 1-at-a-time background queue preloading (Priority 2)
    if (!preloadAllowed) {
      // Pause and preempt any active preload if current playback needs priority.
      cancelNonDemandInflight('', 2);
      for (const id of queueOrder) {
        if (id === activeFileId) continue;
        const entry = entries.get(id);
        if (entry && entry.status === 'preloading') {
          entry.status = entry.cacheHandle?.complete ? 'complete' : 'waiting';
        }
      }
      return;
    }

    // Cancel any preload running for a lower-priority queued file (e.g. after queue reorder).
    for (const entry of entries.values()) {
      if (entry.fileId === activeFileId || entry === targetPreload) continue;
      for (const task of entry.inflightBlocks.values()) {
        if (task.priority >= 2 && !task.controller.signal.aborted) {
          task.controller.abort();
        }
      }
      if (entry.status === 'preloading') {
        entry.status = entry.cacheHandle?.complete ? 'complete' : 'waiting';
      }
    }

    if (!targetPreload) return;
    const peer = peers.get(targetPreload.senderPeerId);
    if (!peer?.isOpen) return;

    if (!targetPreload.metaVerified) {
      if (!targetPreload.metaPromise) {
        targetPreload.status = 'preloading';
        notify();
        void ensureMeta(targetPreload)
          .then(() => schedulePump())
          .catch(() => {});
      }
      return;
    }

    if (targetPreload.cacheHandle && targetPreload.cacheHandle.canAcceptMoreBackgroundBytes(blockSize)) {
      // Strictly 1 inflight block for background preload so active playback always has instant headroom.
      if (targetPreload.inflightBlocks.size < 1 && peer.inflightCount < MAX_RECEIVER_INFLIGHT) {
        const nextBlock = findNextUnscheduledBlock(targetPreload, 0, false);
        if (nextBlock >= 0) {
          targetPreload.status = 'preloading';
          notify();
          void fetchBlock(targetPreload, nextBlock, 2).catch(() => {});
        }
      }
    }
  }

  function findNextUnscheduledBlock(entry, startBlock, wrap) {
    if (!entry.cacheHandle || entry.cacheHandle.complete) return -1;
    const count = entry.cacheHandle.blockCount;
    const from = Math.max(0, Math.min(count - 1, Math.floor(startBlock)));
    for (let i = from; i < count; i++) {
      if (!entry.cacheHandle.hasBlock(i) && !entry.inflightBlocks.has(i)) return i;
    }
    if (wrap) {
      for (let i = 0; i < from; i++) {
        if (!entry.cacheHandle.hasBlock(i) && !entry.inflightBlocks.has(i)) return i;
      }
    }
    return -1;
  }

  function createReader(fileId) {
    const entry = entries.get(fileId);
    if (!entry) return null;
    if (entry.reader) return entry.reader;
    let onEvictFn = null;
    const unsub = blocks => {
      if (typeof onEvictFn === 'function') onEvictFn(blocks);
    };
    entry.evictCallbacks.add(unsub);

    const reader = {
      fileId,
      get size() {
        return entry.size;
      },
      get onEvict() {
        return onEvictFn;
      },
      set onEvict(fn) {
        onEvictFn = typeof fn === 'function' ? fn : null;
      },
      isComplete() {
        return Boolean(entry.cacheHandle?.complete);
      },
      hasChunk(chunkIdx) {
        return Boolean(entry.cacheHandle?.hasChunk(chunkIdx, HTTP_CHUNK_BYTES));
      },
      async probe() {
        if (!entry.cacheHandle?.complete && !entry.metaVerified) {
          await ensureMeta(entry);
        }
        const probeEnd = Math.min(entry.size, MAX_RANGE_BYTES);
        const initialBytes = await reader.read(0, probeEnd);
        return { fileSize: entry.size, initialBytes };
      },
      async read(start, end) {
        if (closed || entries.get(fileId) !== entry) {
          throw makeTypedError('File transfer closed.', 'closed');
        }
        if (!entry.cacheHandle?.complete && !entry.metaVerified) {
          await ensureMeta(entry);
        }
        const total = entry.size;
        if (start >= total || end <= start) return new Uint8Array(0);
        const clampedStart = Math.max(0, Math.floor(start));
        const clampedEnd = Math.min(total, Math.floor(end));
        if (clampedEnd <= clampedStart) return new Uint8Array(0);

        const firstBlock = Math.floor(clampedStart / blockSize);
        const lastBlock = Math.floor((clampedEnd - 1) / blockSize);

        // Detect seek jump and reprioritize immediately.
        const jumped = Math.abs(firstBlock - entry.anchorBlock) > 8;
        entry.anchorBlock = lastBlock;
        entry.cacheHandle?.setAnchorBlock(lastBlock);
        if (jumped) {
          // Cancel speculative lookahead from the old playback position so the seek wins immediately.
          for (const task of entry.inflightBlocks.values()) {
            if (task.priority >= 1 && (task.blockIdx < firstBlock || task.blockIdx > lastBlock)) {
              task.controller.abort();
            }
          }
        }
        cancelNonDemandInflight('', 2);

        const parts = [];
        let bytesRead = 0;
        for (let b = firstBlock; b <= lastBlock; b++) {
          const blockData = await readBlock(entry, b, 0);
          const bStart = b * blockSize;
          const relStart = Math.max(0, clampedStart - bStart);
          const relEnd = Math.min(blockData.byteLength, clampedEnd - bStart);
          if (relEnd > relStart) {
            parts.push(blockData.subarray(relStart, relEnd));
            bytesRead += relEnd - relStart;
          }
        }
        schedulePump();
        if (parts.length === 1) return parts[0].slice();
        const out = new Uint8Array(bytesRead);
        let offset = 0;
        for (const p of parts) {
          out.set(p, offset);
          offset += p.byteLength;
        }
        return out;
      },
      abortSpeculative() {
        cancelNonDemandInflight('', 1);
      },
      // UbuPlayer calls abort() when tearing down/rebuilding a decoder (e.g. Watch Again).
      // Keep the cache and peer connection alive; only pause speculative work.
      abort() {
        cancelNonDemandInflight('', 2);
      },
      getStats() {
        return getFileStats(fileId);
      },
    };
    entry.reader = reader;
    return reader;
  }

  function getFileStats(fileId) {
    const entry = entries.get(fileId);
    if (!entry) return null;
    const cachedBytes = entry.cacheHandle?.uniqueBytes || 0;
    const totalBytes = entry.size || 0;
    const complete = Boolean(entry.cacheHandle?.complete);
    const percent = totalBytes > 0 ? Math.min(100, (cachedBytes / totalBytes) * 100) : 0;
    const peer = entry.senderPeerId ? peers.get(entry.senderPeerId) : null;
    const peerShareRate = peer?.getStats?.().shareRates?.get(entry.shareId)?.downloadBps || 0;
    const downloadBps = complete ? 0 : Math.max(peerShareRate, entry.rateMeter.bytesPerSecond());
    let status = entry.status;
    if (complete) status = 'complete';
    else if (status === 'revoked' || status === 'failed' || status === 'sender-unavailable') {
      // preserve terminal/waiting status
    } else if (!peer || peer.isClosed) {
      status = entry.shareId ? 'waiting' : 'sender-unavailable';
    } else if (!peer.isOpen) {
      status = 'connecting';
    } else if (entry.fileId === activeFileId) {
      status = 'downloading';
    } else if (entry.inflightBlocks.size > 0 || entry.metaPromise) {
      status = 'preloading';
    } else {
      status = 'waiting';
    }
    return {
      fileId: entry.fileId,
      shareId: entry.shareId,
      senderPeerId: entry.senderPeerId,
      senderName: entry.senderName,
      totalBytes,
      cachedBytes,
      percent,
      downloadBps,
      uploadBps: 0,
      cachedRanges: entry.cacheHandle ? entry.cacheHandle.getCachedRanges() : [],
      status,
      complete,
      error: entry.error || '',
    };
  }

  function registerShare({ fileId, shareId, senderPeerId, senderName = '', size = 0 }) {
    if (!fileId) return null;
    const entry = ensureEntry({ fileId, shareId, senderPeerId, senderName, size });
    entry.shareId = shareId;
    entry.senderPeerId = senderPeerId;
    if (senderName) entry.senderName = senderName;
    if (entry.status === 'sender-unavailable' || entry.status === 'failed' || entry.status === 'revoked') {
      entry.status = entry.cacheHandle?.complete ? 'complete' : 'waiting';
      entry.error = '';
      entry.metaVerified = false;
    }
    schedulePump();
    notify();
    return createReader(fileId);
  }

  function attachPeer(senderPeerId, peer) {
    peers.set(senderPeerId, peer);
    for (const entry of entries.values()) {
      if (entry.senderPeerId === senderPeerId && !entry.cacheHandle?.complete) {
        entry.error = '';
        entry.status = peer.isOpen ? (entry.fileId === activeFileId ? 'downloading' : 'waiting') : 'connecting';
      }
    }
    schedulePump();
    notify();
  }

  function detachPeer(senderPeerId, { reason = '', keepComplete = true, failed = false } = {}) {
    peers.delete(senderPeerId);
    for (const entry of entries.values()) {
      if (entry.senderPeerId !== senderPeerId) continue;
      for (const task of entry.inflightBlocks.values()) {
        if (!task.controller.signal.aborted) task.controller.abort();
      }
      entry.inflightBlocks.clear();
      entry.metaPromise = null;
      if (keepComplete && entry.cacheHandle?.complete) {
        entry.status = 'complete';
        entry.error = '';
      } else {
        entry.status = failed ? 'failed' : 'sender-unavailable';
        entry.error = reason || '';
      }
    }
    notify();
  }

  async function revokeShare(fileId, shareId = '') {
    const entry = entries.get(fileId);
    if (!entry) return;
    if (shareId && entry.shareId && entry.shareId !== shareId) return;
    entries.delete(fileId);
    for (const task of entry.inflightBlocks.values()) {
      if (!task.controller.signal.aborted) task.controller.abort();
    }
    entry.inflightBlocks.clear();
    entry.metaPromise = null;
    entry.shareId = '';
    entry.status = 'revoked';
    entry.error = 'Sharing stopped.';
    entry.cacheHandle = null;
    entry.metaVerified = false;
    entry.reader = null;
    await cache.deleteFile(entry.cacheKey);
    notify();
  }

  async function removeFile(fileId) {
    const entry = entries.get(fileId);
    if (!entry) return;
    for (const task of entry.inflightBlocks.values()) {
      if (!task.controller.signal.aborted) task.controller.abort();
    }
    entry.inflightBlocks.clear();
    entry.metaPromise = null;
    entries.delete(fileId);
    await cache.deleteFile(entry.cacheKey);
    notify();
  }

  async function pruneFiles(keepFileIds) {
    const keep = keepFileIds instanceof Set ? keepFileIds : new Set(keepFileIds || []);
    for (const fileId of [...entries.keys()]) {
      if (!keep.has(fileId)) {
        await removeFile(fileId);
      }
    }
  }

  function setActiveFile(fileId) {
    if (activeFileId === fileId) return;
    activeFileId = fileId || null;
    if (activeFileId) {
      // Immediately preempt lower-priority background queue preloads when switching titles.
      cancelNonDemandInflight(activeFileId, 2);
    }
    syncCachePriority();
    schedulePump();
    notify();
  }

  function setQueueOrder(fileIds) {
    queueOrder = Array.isArray(fileIds) ? fileIds.filter(Boolean) : [];
    syncCachePriority();
    schedulePump();
  }

  function setPreloadEnabled(enabled) {
    preloadEnabled = Boolean(enabled);
    if (!preloadEnabled) {
      cancelNonDemandInflight('', 2);
    }
    schedulePump();
    notify();
  }

  function setActiveBufferedAhead(seconds) {
    const next = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    const prevReady = activeBufferedAheadSec >= preloadBufferThresholdSec;
    activeBufferedAheadSec = next;
    const nowReady = activeBufferedAheadSec >= preloadBufferThresholdSec;
    if (nowReady !== prevReady) schedulePump();
  }

  async function clearAll() {
    for (const entry of entries.values()) {
      for (const task of entry.inflightBlocks.values()) {
        if (!task.controller.signal.aborted) task.controller.abort();
      }
      entry.inflightBlocks.clear();
    }
    entries.clear();
    peers.clear();
    activeFileId = null;
    queueOrder = [];
    await cache.clear();
    notify();
  }

  async function close() {
    closed = true;
    await clearAll();
    await cache.close();
  }

  return {
    registerShare,
    attachPeer,
    detachPeer,
    revokeShare,
    removeFile,
    pruneFiles,
    getReader: fileId => (entries.has(fileId) ? createReader(fileId) : null),
    hasFile: fileId => entries.has(fileId),
    getFileStats,
    getAllStats() {
      const out = new Map();
      for (const fileId of entries.keys()) {
        out.set(fileId, getFileStats(fileId));
      }
      return out;
    },
    setActiveFile,
    setQueueOrder,
    setPreloadEnabled,
    getPreloadEnabled: () => preloadEnabled,
    setActiveBufferedAhead,
    pump: schedulePump,
    clearAll,
    close,
  };
}

/**
 * Legacy single-file wrapper retained for compatibility.
 * @param {{file?: File, signal: (sdp: string) => void, onReader?: (reader: object) => void,
 *   onFailure: (message: string) => void}} options
 */
export function directFilePeer({ file, signal, onReader, onFailure }) {
  const defaultShareId = 'default';
  const shares = file ? new Map([[defaultShareId, { file, size: file.size }]]) : new Map();
  const peer = createDirectPeer({
    role: file ? 'sender' : 'receiver',
    shares,
    signal,
    onFailure,
    onOpen: () => {
      if (file) return;
      void peer
        .getMeta(defaultShareId)
        .then(({ size }) => {
          onReader?.({
            size,
            read: (start, end) => peer.getRange(defaultShareId, start, end),
            async probe() {
              return {
                fileSize: size,
                initialBytes: await peer.getRange(defaultShareId, 0, Math.min(size, MAX_RANGE_BYTES)),
              };
            },
            abort() {},
          });
        })
        .catch(() => peer.close());
    },
  });
  return {
    close: peer.close,
    offer: peer.offer,
    accept: peer.accept,
  };
}
