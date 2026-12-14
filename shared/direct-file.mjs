// Direct, ordered byte ranges and multiplexed multi-file transfer for UbuPlayer.
// The embedding room owns consent, authenticated signaling and the lifetime of each pair.
// Strictly private direct WebRTC DataChannels: host-only by default, optional STUN-only
// candidate discovery when explicitly configured; never TURN, trackers, DHT, or relays.

import { DIRECT_BLOCK_BYTES } from './direct-cache.mjs';
import { buildDirectDiagnosticsReport, collectDirectPeerDiagnostics } from './direct-diagnostics.mjs';

export { buildDirectDiagnosticsReport, collectDirectPeerDiagnostics };

const MAX_RANGE_BYTES = 1024 * 1024;
const FRAME_BYTES = 16 * 1024;
const MAX_SENDER_PENDING = 16;
const MAX_CONTROL_JSON_CHARS = 65536;
const MAX_RECEIVER_INFLIGHT = 2;
const HIGH_WATER_MARK = 512 * 1024;
const LOW_WATER_MARK = 128 * 1024;
const ICE_GATHER_TIMEOUT_MS = 3500;
const CONNECT_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 25000;
const DISCONNECT_GRACE_MS = 5000;
const HTTP_CHUNK_BYTES = 4 * 1024 * 1024;
const PRELOAD_DEFAULT_BUFFER_SEC = 25;
const PRELOAD_DEFAULT_AHEAD_BYTES = 8 * 1024 * 1024;
const MAX_STUN_SERVERS = 4;
const STUN_URL_RE = /^stuns?:(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i;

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

/**
 * Validate and normalize an optional STUN-only ICE server list.
 * Strictly forbids turn:/turns: URLs and credentials so direct mode can never
 * silently fall back to relayed media transfers.
 *
 * Accepts:
 * - undefined / null / '' / [] -> { ok: true, iceServers: [] } (host-only default)
 * - string (comma/whitespace-separated stun: URLs)
 * - Array<string | { urls: string | string[] }>
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, iceServers: Array<{ urls: string }>, error?: string }}
 */
export function validateDirectIceConfig(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, iceServers: [] };
  }
  const items =
    typeof raw === 'string'
      ? raw
          .split(/[\s,]+/)
          .map(s => s.trim())
          .filter(Boolean)
      : Array.isArray(raw)
        ? raw
        : null;
  if (!items) {
    return { ok: false, iceServers: [], error: 'ICE server configuration must be a list of STUN URLs.' };
  }
  const urls = [];
  const seen = new Set();
  for (const entry of items) {
    let rawUrls;
    if (typeof entry === 'string') {
      rawUrls = [entry];
    } else if (entry && typeof entry === 'object') {
      if ('username' in entry || 'credential' in entry || 'credentialType' in entry) {
        return { ok: false, iceServers: [], error: 'Direct ICE configuration does not allow credentials or TURN.' };
      }
      rawUrls = Array.isArray(entry.urls) ? entry.urls : typeof entry.urls === 'string' ? [entry.urls] : null;
      if (!rawUrls) {
        return { ok: false, iceServers: [], error: 'ICE server entry is missing a valid urls field.' };
      }
    } else {
      return { ok: false, iceServers: [], error: 'Invalid ICE server entry.' };
    }
    for (const u of rawUrls) {
      if (typeof u !== 'string') {
        return { ok: false, iceServers: [], error: 'ICE server URL must be a string.' };
      }
      const trimmed = u.trim();
      if (!trimmed) continue;
      if (/^turns?:/i.test(trimmed)) {
        return { ok: false, iceServers: [], error: 'TURN relay servers are not permitted for direct transfers.' };
      }
      const match = STUN_URL_RE.exec(trimmed);
      if (!match) {
        return { ok: false, iceServers: [], error: `Unsupported STUN server URL: ${trimmed}` };
      }
      const port = match[2] ? Number(match[2]) : null;
      if (port !== null && (port < 1 || port > 65535)) {
        return { ok: false, iceServers: [], error: `Invalid STUN server port: ${trimmed}` };
      }
      const normalized = trimmed.toLowerCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        urls.push(trimmed);
      }
    }
  }
  if (urls.length > MAX_STUN_SERVERS) {
    return { ok: false, iceServers: [], error: `At most ${MAX_STUN_SERVERS} STUN servers may be configured.` };
  }
  return { ok: true, iceServers: urls.map(u => ({ urls: u })) };
}

/**
 * Convenience helper that returns only validated STUN-only RTCIceServer entries
 * (or [] if unset/invalid). Never returns TURN/relay servers.
 * @param {unknown} raw
 * @returns {Array<{ urls: string }>}
 */
export function sanitizeDirectIceServers(raw) {
  const checked = validateDirectIceConfig(raw);
  return checked.ok ? checked.iceServers : [];
}

// Only accept a single, data-only session with direct candidates.
// By default (`allowServerReflexive: false`), strictly requires `typ host` only.
// When `allowServerReflexive: true` (optional STUN mode), accepts direct `host`,
// `srflx`, and `prflx` candidates while strictly rejecting `typ relay` and unknown types.
export function validDirectSdp(sdp, { allowServerReflexive = false } = {}) {
  const maxLen = allowServerReflexive ? 32768 : 16384;
  const maxCandidates = allowServerReflexive ? 96 : 64;
  if (typeof sdp !== 'string' || sdp.length > maxLen || !sdp.startsWith('v=0')) return false;
  const sections = sdp.match(/^m=.*/gm) || [];
  const candidates = sdp.match(/^a=candidate:.*/gim) || [];
  if (
    sections.length !== 1 ||
    !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/i.test(sections[0]) ||
    candidates.length === 0 ||
    candidates.length > maxCandidates
  ) {
    return false;
  }
  if (allowServerReflexive) {
    return candidates.every(line => / typ (?:host|srflx|prflx)(?: |$)/i.test(line) && !/ typ relay(?: |$)/i.test(line));
  }
  return candidates.every(line => / typ host(?: |$)/i.test(line) && !/ typ (?:relay|srflx|prflx)(?: |$)/i.test(line));
}

/**
 * Reusable per-peer connection retry & backoff controller.
 *
 * Separates transient connection drops (bounded exponential backoff retries) from
 * terminal failures (e.g. NAT/firewall blocking direct paths or unsupported browser),
 * prevents ordinary room state snapshots and queue updates from resetting terminal
 * failures, isolates failures per peer, and supports fresh attempts on explicit retry
 * or genuinely new sharing sessions.
 *
 * @param {{
 *   maxRetries?: number,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   jitterMs?: number,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (id: any) => void,
 * }} [options]
 */
export function createDirectRetryController({
  maxRetries = 2,
  baseDelayMs = 1000,
  maxDelayMs = 6000,
  jitterMs = 250,
  stableAfterMs = 10000,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
} = {}) {
  /** @type {Map<string, { state: 'idle' | 'open' | 'backoff' | 'failed', attempts: number, timer: any, stableTimer: any, nextRetryAt: number, failedShareIds: Set<string>, lastFailure: any }>} */
  const peers = new Map();

  function cancelTimers(rec) {
    if (rec?.timer != null) {
      clearTimer(rec.timer);
      rec.timer = null;
    }
    if (rec?.stableTimer != null) {
      clearTimer(rec.stableTimer);
      rec.stableTimer = null;
    }
  }

  function clearPeer(peerId) {
    const rec = peers.get(peerId);
    if (!rec) return;
    cancelTimers(rec);
    peers.delete(peerId);
  }

  function canAutoConnect(peerId, activeShareIds = []) {
    const rec = peers.get(peerId);
    if (!rec) return { allowed: true, state: 'idle' };
    if (rec.state === 'backoff') {
      return {
        allowed: false,
        state: 'backoff',
        attempt: rec.attempts,
        maxRetries,
        nextRetryAt: rec.nextRetryAt,
        failure: rec.lastFailure,
      };
    }
    if (rec.state === 'failed') {
      const activeSet = new Set(activeShareIds.filter(Boolean));
      // If any previously failed shareId is still active on this peer, stay terminally failed.
      // Ordinary room snapshots, play/pause, readiness, and adding unrelated queued shares
      // will NOT defeat the failed-peer guard.
      // If ALL previously failed shareIds are gone (e.g. explicit stop + fresh re-share) and
      // there is a genuinely new shareId, allow a fresh attempt.
      let anyFailedStillActive = false;
      for (const sid of rec.failedShareIds) {
        if (activeSet.has(sid)) {
          anyFailedStillActive = true;
          break;
        }
      }
      if (!anyFailedStillActive && activeSet.size > 0) {
        clearPeer(peerId);
        return { allowed: true, state: 'idle', reason: 'new-session' };
      }
      return {
        allowed: false,
        state: 'failed',
        attempt: rec.attempts,
        maxRetries,
        failure: rec.lastFailure,
      };
    }
    return { allowed: true, state: 'idle' };
  }

  function recordOpen(peerId) {
    const rec = peers.get(peerId);
    if (!rec) return;
    cancelTimers(rec);
    if (rec.attempts <= 0 || stableAfterMs <= 0) {
      peers.delete(peerId);
      return;
    }
    // Keep retry counter alive across rapid open->drop flapping until the link stays up
    // for stableAfterMs, preventing infinite reconnect storms on flaky paths.
    rec.state = 'open';
    rec.nextRetryAt = 0;
    rec.failedShareIds.clear();
    rec.stableTimer = setTimer(() => {
      if (peers.get(peerId) === rec && rec.state === 'open') {
        peers.delete(peerId);
      }
    }, stableAfterMs);
  }

  function recordFailure(peerId, { failure = null, activeShareIds = [], onRetryReady } = {}) {
    const prev = peers.get(peerId);
    cancelTimers(prev);
    const prevAttempts = prev?.attempts || 0;
    const retryable = Boolean(failure?.retryable);
    const activeIds = activeShareIds.filter(Boolean);

    if (retryable && prevAttempts < maxRetries && activeIds.length > 0 && typeof onRetryReady === 'function') {
      const attempt = prevAttempts + 1;
      const base = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
      const delayMs = Math.max(0, Math.round(base + jitter));
      const nextRetryAt = now() + delayMs;
      const rec = {
        state: 'backoff',
        attempts: attempt,
        timer: null,
        stableTimer: null,
        nextRetryAt,
        failedShareIds: new Set(prev?.failedShareIds || []),
        lastFailure: failure,
      };
      peers.set(peerId, rec);
      rec.timer = setTimer(() => {
        if (peers.get(peerId) !== rec) return;
        rec.timer = null;
        rec.state = 'idle';
        rec.nextRetryAt = 0;
        onRetryReady(peerId, { attempt, maxRetries });
      }, delayMs);
      return {
        terminal: false,
        state: 'backoff',
        attempt,
        maxRetries,
        delayMs,
        nextRetryAt,
        failure,
      };
    }

    const failedIds = new Set(prev?.failedShareIds || []);
    for (const sid of activeIds) failedIds.add(sid);
    const rec = {
      state: 'failed',
      attempts: prevAttempts,
      timer: null,
      stableTimer: null,
      nextRetryAt: 0,
      failedShareIds: failedIds,
      lastFailure: failure,
    };
    peers.set(peerId, rec);
    return {
      terminal: true,
      state: 'failed',
      attempt: prevAttempts,
      maxRetries,
      delayMs: 0,
      nextRetryAt: 0,
      failure,
    };
  }

  function prunePeers(livePeerIds) {
    const live = livePeerIds instanceof Set ? livePeerIds : new Set(livePeerIds || []);
    for (const peerId of [...peers.keys()]) {
      if (!live.has(peerId)) clearPeer(peerId);
    }
  }

  function getPeerState(peerId) {
    const rec = peers.get(peerId);
    if (!rec) return null;
    return {
      state: rec.state,
      attempts: rec.attempts,
      maxRetries,
      nextRetryAt: rec.nextRetryAt,
      failedShareIds: [...rec.failedShareIds],
      lastFailure: rec.lastFailure,
    };
  }

  function clearAll() {
    for (const peerId of [...peers.keys()]) clearPeer(peerId);
  }

  return {
    canAutoConnect,
    recordOpen,
    recordFailure,
    resetPeer: clearPeer,
    prunePeers,
    getPeerState,
    clearAll,
  };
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
 * Shared token-bucket upload bandwidth limiter across one or more peer connections.
 * Enforces an aggregate bytes-per-second ceiling on real WebRTC DataChannel payload
 * frames (`limitBytesPerSec <= 0` means unlimited).
 *
 * @param {number} [initialBytesPerSec=0]
 */
export function createBandwidthLimiter(initialBytesPerSec = 0) {
  let limitBps = Math.max(0, Math.floor(Number(initialBytesPerSec) || 0));
  let tokens = 0;
  let lastRefillAt = performance.now();
  /** @type {Set<() => void>} */
  const waiters = new Set();

  function maxBurst() {
    if (limitBps <= 0) return 0;
    return Math.min(128 * 1024, Math.max(FRAME_BYTES, Math.floor(limitBps * 0.1)));
  }

  function refill(now = performance.now()) {
    if (limitBps <= 0) {
      tokens = 0;
      lastRefillAt = now;
      return;
    }
    const elapsedSec = Math.max(0, (now - lastRefillAt) / 1000);
    lastRefillAt = now;
    const burst = maxBurst();
    tokens = Math.min(burst, tokens + elapsedSec * limitBps);
  }

  function wakeWaiters() {
    for (const wake of [...waiters]) wake();
  }

  function setLimit(nextBytesPerSec) {
    limitBps = Math.max(0, Math.floor(Number(nextBytesPerSec) || 0));
    lastRefillAt = performance.now();
    tokens = maxBurst();
    wakeWaiters();
  }

  async function consume(bytes, isCancelled) {
    if (limitBps <= 0 || bytes <= 0) return;
    refill();
    tokens -= bytes;
    if (tokens >= 0) return;
    const waitMs = Math.max(1, Math.ceil((-tokens / limitBps) * 1000));
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      waiters.add(finish);
      if (isCancelled?.()) finish();
    });
  }

  tokens = maxBurst();

  return {
    get limit() {
      return limitBps;
    },
    setLimit,
    consume,
    wakeAll: wakeWaiters,
  };
}

/**
 * Multiplexed WebRTC DataChannel peer supporting multiple authorized files over a
 * single direct RTCPeerConnection (host-only by default, optional STUN-only when
 * explicitly configured; never TURN or relayed transfers).
 *
 * - role === 'sender': answers offers, serves validated block requests for shares in
 *   its live authorized share map (`setShares`), supports mid-block cancellation and
 *   immediate revocation without closing unrelated authorized files.
 * - role === 'receiver': initiates offers, requests file metadata and byte ranges for
 *   any shareId offered by this sender, supports cancellation and truthful speed metering.
 * - role === 'peer': symmetric bidirectional swarm peer supporting concurrent upload
 *   and download, signed hash-page exchange (`hreq`/`hres`), and availability control
 *   messages (`bf`/`have`/`dh`/`up`) over one multiplexed connection (`initiator` picks
 *   the offerer deterministically to prevent WebRTC glare).
 *
 * @param {{
 *   role: 'sender' | 'receiver' | 'peer',
 *   initiator?: boolean,
 *   shares?: Map<string, {
 *     file?: Blob,
 *     readRange?: (start: number, end: number) => Promise<Uint8Array | null>,
 *     getHashPage?: (pageIndex: number) => Promise<object | null>,
 *     canUpload?: () => boolean,
 *     size: number,
 *     contentTag?: string,
 *   }>,
 *   signal: (sdp: string) => void,
 *   onOpen?: () => void,
 *   onClose?: () => void,
 *   onFailure: (message: string, detail?: { stage: string, code: string, reason: string, retryable: boolean, at: number }) => void,
 *   onActivity?: () => void,
 *   onControl?: (msg: any) => void,
 *   uploadLimiter?: ReturnType<typeof createBandwidthLimiter> | null,
 *   iceServers?: Array<string | { urls: string | string[] }> | string,
 *   allowServerReflexive?: boolean,
 *   iceGatherTimeoutMs?: number,
 *   connectTimeoutMs?: number,
 *   disconnectGraceMs?: number,
 *   peerLabel?: string,
 *   RTCPeerConnectionImpl?: typeof RTCPeerConnection,
 * }} options
 */
export function createDirectPeer({
  role,
  initiator,
  shares: initialShares,
  signal,
  onOpen,
  onClose,
  onFailure,
  onActivity,
  onControl,
  uploadLimiter: initialUploadLimiter = null,
  iceServers: rawIceServers,
  allowServerReflexive = false,
  iceGatherTimeoutMs = ICE_GATHER_TIMEOUT_MS,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  disconnectGraceMs = DISCONNECT_GRACE_MS,
  peerLabel = '',
  RTCPeerConnectionImpl = globalThis.RTCPeerConnection,
}) {
  const checkedIce = validateDirectIceConfig(rawIceServers);
  if (!checkedIce.ok) {
    throw makeTypedError(checkedIce.error || 'Invalid direct ICE server configuration.', 'relay-rejected');
  }
  const iceServers = checkedIce.iceServers;
  const effectiveAllowSrflx = Boolean(allowServerReflexive || iceServers.length > 0);
  const iceMode = effectiveAllowSrflx ? 'stun' : 'host-only';

  const canSend = role === 'sender' || role === 'peer';
  const canReceive = role === 'receiver' || role === 'peer';
  const isOfferer = role === 'receiver' || (role === 'peer' && Boolean(initiator));
  const createdAt = performance.now();
  const pc = new RTCPeerConnectionImpl({ iceServers });
  const channel = pc.createDataChannel('uburoom-file', { negotiated: true, id: 0, ordered: true });
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = LOW_WATER_MARK;

  let shares = initialShares instanceof Map ? new Map(initialShares) : new Map();
  let uploadLimiter = initialUploadLimiter || null;
  let closed = false;
  let opened = false;
  let accepted = false;
  let gathered;
  let gatherTimer = null;
  let gatherStartAt = null;
  let gatherDoneAt = null;
  let openedAt = null;
  let resumeSend;
  let disconnectTimer = null;
  let lastFailure = null;
  let appBytesSent = 0;
  let appBytesReceived = 0;
  let connectTimer = setTimeout(() => {
    fail('Direct connection timed out. Try your own copy.', {
      code: accepted ? 'connect-timeout' : 'signal-timeout',
      stage: accepted ? 'ice-checking' : 'signaling',
      retryable: !accepted,
    });
  }, connectTimeoutMs);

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
  /** @type {Map<number, { id: number, type: 'meta' | 'get' | 'hreq', shareId: string, expected: number, bytes: Uint8Array | null, offset: number, resolve: Function, reject: Function, timer: any }>} */
  const pending = new Map();
  /** @type {{ id: number, shareId: string, expected: number, bytes: Uint8Array, offset: number } | null} */
  let activeBinary = null;

  function clearTimers() {
    clearTimeout(connectTimer);
    connectTimer = null;
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
    clearTimeout(gatherTimer);
    gatherTimer = null;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimers();
    gathered?.();
    resumeSend?.();
    uploadLimiter?.wakeAll?.();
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

  function fail(message = 'Direct connection lost.', detail = {}) {
    if (closed) return;
    const failure = {
      stage: String(detail.stage || (opened ? 'connected' : accepted ? 'ice-checking' : 'signaling')),
      code: String(detail.code || (opened ? 'connection-lost' : 'connect-failed')),
      reason: String(message || 'Direct connection lost.'),
      retryable: detail.retryable !== undefined ? Boolean(detail.retryable) : opened,
      at: Date.now(),
    };
    lastFailure = failure;
    close();
    onFailure?.(failure.reason, failure);
  }

  function handleConnectionState() {
    if (closed) return;
    const state = pc.connectionState;
    const ice = pc.iceConnectionState;
    if (state === 'failed' || state === 'closed' || ice === 'failed') {
      fail('Direct connection lost.', {
        code: opened ? 'connection-lost' : 'ice-failed',
        stage: opened ? 'connected' : 'ice-checking',
        retryable: opened,
      });
      return;
    }
    if (state === 'disconnected' || ice === 'disconnected') {
      if (!disconnectTimer) {
        disconnectTimer = setTimeout(() => {
          if (!closed && (pc.connectionState !== 'connected' || channel.readyState !== 'open')) {
            fail('Direct connection lost.', {
              code: 'disconnected',
              stage: opened ? 'connected' : 'ice-checking',
              retryable: opened,
            });
          }
        }, disconnectGraceMs);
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
  channel.onclose = () =>
    fail('Direct connection closed.', {
      code: opened ? 'channel-closed' : 'channel-failed',
      stage: opened ? 'data-channel' : 'ice-checking',
      retryable: opened,
    });
  channel.onerror = () =>
    fail('Direct connection error.', {
      code: opened ? 'channel-error' : 'channel-failed',
      stage: opened ? 'data-channel' : 'ice-checking',
      retryable: opened,
    });
  channel.onbufferedamountlow = () => {
    const fn = resumeSend;
    resumeSend = null;
    fn?.();
  };

  async function describe(description) {
    gatherStartAt = performance.now();
    await pc.setLocalDescription(description);
    if (!closed && pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(gatherTimer);
          gatherTimer = null;
          pc.onicegatheringstatechange = null;
          pc.onicecandidate = null;
          resolve();
        };
        gathered = finish;
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') finish();
        };
        pc.onicecandidate = ev => {
          if (ev && ev.candidate === null) finish();
        };
        if (iceGatherTimeoutMs > 0) {
          // Bound non-trickle ICE gathering so an unreachable virtual adapter or STUN
          // server cannot stall SDP exchange until connectTimeoutMs expires.
          gatherTimer = setTimeout(finish, iceGatherTimeoutMs);
        }
      });
    }
    if (closed) return;
    gatherDoneAt = performance.now();
    const sdp = pc.localDescription?.sdp || '';
    if (!validDirectSdp(sdp, { allowServerReflexive: effectiveAllowSrflx })) {
      return fail('No direct network path. Try your own copy.', {
        code: 'no-direct-path',
        stage: 'ice-gathering',
        retryable: false,
      });
    }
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
        if (
          !share ||
          (!share.file && typeof share.readRange !== 'function' && typeof share.getHashPage !== 'function')
        ) {
          sendJson({ t: 'err', id: req.id, code: 'revoked' });
          continue;
        }
        const shareSize = Number(share.size) || Number(share.file?.size) || 0;
        if (req.t === 'meta') {
          if (shareSize <= 0) {
            sendJson({ t: 'err', id: req.id, code: 'unavailable' });
            continue;
          }
          sendJson({
            t: 'meta',
            id: req.id,
            s: req.s,
            size: shareSize,
            tag: share.contentTag || '',
          });
          continue;
        }
        if (req.t === 'hreq') {
          if (!Number.isInteger(req.p) || req.p < 0 || typeof share.getHashPage !== 'function') {
            sendJson({ t: 'err', id: req.id, code: 'unavailable' });
            continue;
          }
          let page = null;
          try {
            page = await share.getHashPage(req.p);
          } catch {
            page = null;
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
          if (!page) {
            sendJson({ t: 'err', id: req.id, code: 'unavailable' });
            continue;
          }
          sendJson({ t: 'hres', id: req.id, s: req.s, page });
          continue;
        }
        if (req.t === 'get') {
          if (typeof share.canUpload === 'function' && !share.canUpload()) {
            sendJson({ t: 'err', id: req.id, code: 'choked' });
            continue;
          }
          if (!validFileRange(req.a, req.b, shareSize)) {
            sendJson({ t: 'err', id: req.id, code: 'invalid-range' });
            continue;
          }
          let bytes = null;
          try {
            if (typeof share.readRange === 'function') {
              bytes = await share.readRange(req.a, req.b);
            } else if (share.file) {
              bytes = new Uint8Array(await share.file.slice(req.a, req.b).arrayBuffer());
            }
          } catch {
            sendJson({ t: 'err', id: req.id, code: 'read-error' });
            continue;
          }
          if (closed) return;
          if (cancelledIds.delete(req.id)) {
            sendJson({ t: 'aborted', id: req.id });
            continue;
          }
          const latestShare = shares.get(req.s);
          if (!latestShare) {
            sendJson({ t: 'err', id: req.id, code: 'revoked' });
            continue;
          }
          if (typeof latestShare.canUpload === 'function' && !latestShare.canUpload()) {
            sendJson({ t: 'err', id: req.id, code: 'choked' });
            continue;
          }
          if (!bytes) {
            sendJson({ t: 'err', id: req.id, code: 'unavailable' });
            continue;
          }
          if (bytes.byteLength !== req.b - req.a) {
            sendJson({ t: 'err', id: req.id, code: 'read-error' });
            continue;
          }
          if (!sendJson({ t: 'ok', id: req.id, s: req.s, a: req.a, b: req.b, n: bytes.byteLength })) return;
          let aborted = false;
          for (let offset = 0; offset < bytes.byteLength; offset += FRAME_BYTES) {
            const curShare = shares.get(req.s);
            const choked = Boolean(curShare && typeof curShare.canUpload === 'function' && !curShare.canUpload());
            if (cancelledIds.delete(req.id) || !curShare || choked) {
              sendJson({ t: 'aborted', id: req.id, ...(choked ? { code: 'choked' } : {}) });
              aborted = true;
              break;
            }
            if (channel.bufferedAmount > HIGH_WATER_MARK) {
              await new Promise(resolve => {
                resumeSend = resolve;
              });
            }
            if (closed) return;
            const chunk = bytes.subarray(offset, offset + FRAME_BYTES);
            if (uploadLimiter && uploadLimiter.limit > 0) {
              await uploadLimiter.consume(chunk.byteLength, () => {
                const live = shares.get(req.s);
                return (
                  closed ||
                  cancelledIds.has(req.id) ||
                  !live ||
                  (typeof live.canUpload === 'function' && !live.canUpload())
                );
              });
            }
            if (closed) return;
            const postShare = shares.get(req.s);
            const postChoked = Boolean(
              postShare && typeof postShare.canUpload === 'function' && !postShare.canUpload(),
            );
            if (cancelledIds.delete(req.id) || !postShare || postChoked) {
              sendJson({ t: 'aborted', id: req.id, ...(postChoked ? { code: 'choked' } : {}) });
              aborted = true;
              break;
            }
            channel.send(chunk);
            appBytesSent += chunk.byteLength;
            uploadMeter.record(chunk.byteLength);
            meterFor(shareUploadMeters, req.s).record(chunk.byteLength);
            onActivity?.();
          }
          if (aborted) continue;
        }
      }
    } catch {
      fail('Direct transfer failed.', { code: 'transfer-failed', stage: 'transfer', retryable: true });
    } finally {
      senderActive = false;
    }
  }

  function handleSenderRequest(msg) {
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
    if (msg.t !== 'meta' && msg.t !== 'get' && msg.t !== 'hreq') {
      return fail('Unsupported peer request.', { code: 'protocol-error', stage: 'protocol', retryable: false });
    }
    if (!Number.isSafeInteger(msg.id) || msg.id <= 0 || typeof msg.s !== 'string' || msg.s.length > 64) {
      return fail('Invalid peer request.', { code: 'protocol-error', stage: 'protocol', retryable: false });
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

  function handleReceiverResponse(msg) {
    if (!Number.isSafeInteger(msg.id)) {
      return fail('Malformed peer response.', { code: 'protocol-error', stage: 'protocol', retryable: false });
    }
    if (msg.t === 'aborted') {
      if (activeBinary?.id === msg.id) activeBinary = null;
      finishPending(msg.id, req => {
        if (msg.code === 'choked') {
          req.reject(makeTypedError('Peer stopped uploading.', 'choked'));
        } else {
          req.reject(makeAbortError('Transfer cancelled.'));
        }
      });
      return;
    }
    if (msg.t === 'err') {
      if (activeBinary?.id === msg.id) activeBinary = null;
      const code = typeof msg.code === 'string' ? msg.code : 'unavailable';
      const label =
        code === 'revoked'
          ? 'Sharing was stopped.'
          : code === 'choked'
            ? 'Peer stopped uploading.'
            : code === 'busy'
              ? 'Sender is busy.'
              : 'File range unavailable.';
      finishPending(msg.id, req => req.reject(makeTypedError(label, code)));
      return;
    }
    if (msg.t === 'meta') {
      if (!Number.isSafeInteger(msg.size) || msg.size <= 0) {
        return fail('Invalid file size from peer.', { code: 'protocol-error', stage: 'protocol', retryable: false });
      }
      finishPending(msg.id, req =>
        req.resolve({
          size: msg.size,
          contentTag: typeof msg.tag === 'string' ? msg.tag : '',
        }),
      );
      return;
    }
    if (msg.t === 'hres') {
      if (!msg.page || typeof msg.page !== 'object') {
        return fail('Invalid hash page response.', { code: 'protocol-error', stage: 'protocol', retryable: false });
      }
      finishPending(msg.id, req => req.resolve(msg.page));
      return;
    }
    if (msg.t === 'ok') {
      if (activeBinary) {
        return fail('Unexpected overlapping transfer frame.', {
          code: 'protocol-error',
          stage: 'protocol',
          retryable: false,
        });
      }
      const req = pending.get(msg.id);
      if (!req || req.type !== 'get' || msg.n !== req.expected) {
        // Might have been cancelled locally; accept and discard or fail if unexpected size.
        if (!req && Number.isSafeInteger(msg.n) && msg.n > 0 && msg.n <= MAX_RANGE_BYTES) {
          activeBinary = { id: msg.id, shareId: String(msg.s || ''), expected: msg.n, bytes: null, offset: 0 };
          return;
        }
        return fail('Unexpected transfer length.', { code: 'protocol-error', stage: 'protocol', retryable: false });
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
    fail('Unsupported peer message.', { code: 'protocol-error', stage: 'protocol', retryable: false });
  }

  function handleJsonMessage(raw) {
    if (typeof raw !== 'string' || raw.length > MAX_CONTROL_JSON_CHARS) {
      return fail('Malformed peer message.', { code: 'protocol-error', stage: 'protocol', retryable: false });
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return fail('Malformed peer message.', { code: 'protocol-error', stage: 'protocol', retryable: false });
    }
    if (!msg || typeof msg !== 'object') {
      return fail('Malformed peer message.', { code: 'protocol-error', stage: 'protocol', retryable: false });
    }
    if (msg.t === 'bf' || msg.t === 'have' || msg.t === 'dh' || msg.t === 'up') {
      if (typeof msg.s !== 'string' || !msg.s || msg.s.length > 64) {
        return fail('Invalid swarm control message.', { code: 'protocol-error', stage: 'protocol', retryable: false });
      }
      onControl?.(msg);
      return;
    }
    const isOutboundReq =
      msg.t === 'cancel' || msg.t === 'get' || msg.t === 'hreq' || (msg.t === 'meta' && msg.size === undefined);
    if (isOutboundReq) {
      if (!canSend) {
        return fail('Unexpected peer request.', { code: 'protocol-error', stage: 'protocol', retryable: false });
      }
      handleSenderRequest(msg);
      return;
    }
    const isInboundRes =
      msg.t === 'aborted' ||
      msg.t === 'err' ||
      msg.t === 'ok' ||
      msg.t === 'hres' ||
      (msg.t === 'meta' && msg.size !== undefined);
    if (isInboundRes) {
      if (!canReceive) {
        return fail('Unexpected peer response.', { code: 'protocol-error', stage: 'protocol', retryable: false });
      }
      handleReceiverResponse(msg);
      return;
    }
    fail('Unsupported peer message.', { code: 'protocol-error', stage: 'protocol', retryable: false });
  }

  function handleReceiverBinary(buf) {
    if (!activeBinary) {
      return fail('Unexpected binary frame.', { code: 'protocol-error', stage: 'protocol', retryable: false });
    }
    const len = buf.byteLength;
    if (!len || len > FRAME_BYTES || activeBinary.offset + len > activeBinary.expected) {
      return fail('Invalid binary frame size.', { code: 'protocol-error', stage: 'protocol', retryable: false });
    }
    if (activeBinary.bytes) {
      activeBinary.bytes.set(new Uint8Array(buf), activeBinary.offset);
    }
    activeBinary.offset += len;
    appBytesReceived += len;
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

  function getDiagnostics(extraMeta = {}) {
    const connectMs = openedAt !== null ? Math.max(0, Math.round(openedAt - createdAt)) : null;
    const iceGatherMs =
      gatherStartAt !== null && gatherDoneAt !== null ? Math.max(0, Math.round(gatherDoneAt - gatherStartAt)) : null;
    return collectDirectPeerDiagnostics(pc, {
      peerLabel: extraMeta.peerLabel || peerLabel || role,
      role,
      iceMode,
      status: extraMeta.status || (closed ? (lastFailure ? 'failed' : 'closed') : opened ? 'connected' : 'connecting'),
      channelState: channel.readyState,
      iceGatherMs,
      connectMs,
      openedAt,
      uploadBps: uploadMeter.bytesPerSecond(),
      downloadBps: downloadMeter.bytesPerSecond(),
      appBytesSent,
      appBytesReceived,
      retryAttempts: extraMeta.retryAttempts || 0,
      failure: extraMeta.failure || lastFailure,
    });
  }

  channel.onopen = () => {
    if (closed) return;
    opened = true;
    openedAt = performance.now();
    clearTimeout(connectTimer);
    connectTimer = null;
    // Defense in depth: verify the selected ICE candidate pair is direct and never relayed.
    void getDiagnostics().then(diag => {
      if (!closed && diag.isDirect === false) {
        fail('Relayed connection blocked.', {
          code: 'relay-rejected',
          stage: 'connected',
          retryable: false,
        });
      }
    });
    onOpen?.();
  };

  channel.onmessage = event => {
    if (closed) return;
    const data = event.data;
    if (typeof data === 'string') {
      handleJsonMessage(data);
      return;
    }
    if (!canReceive) {
      return fail('Unexpected binary frame.', { code: 'protocol-error', stage: 'protocol', retryable: false });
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
    fail('Unsupported peer payload.', { code: 'protocol-error', stage: 'protocol', retryable: false });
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
        fail('File transfer stalled.', { code: 'transfer-stalled', stage: 'transfer', retryable: true });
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
    get hasOpened() {
      return opened;
    },
    get iceMode() {
      return iceMode;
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
    getHashPage(shareId, pageIndex, { signal: reqSignal } = {}) {
      return sendRequest({ t: 'hreq', s: shareId, p: pageIndex }, { type: 'hreq', shareId, signal: reqSignal });
    },
    getRange(shareId, start, end, { signal: reqSignal } = {}) {
      return sendRequest(
        { t: 'get', s: shareId, a: start, b: end },
        { type: 'get', shareId, expected: end - start, signal: reqSignal },
      );
    },
    sendControl(msg) {
      return sendJson(msg);
    },
    setUploadLimiter(nextLimiter) {
      uploadLimiter = nextLimiter || null;
      uploadLimiter?.wakeAll?.();
    },
    cancelQueuedUploads(shareId = '') {
      for (let i = senderQueue.length - 1; i >= 0; i--) {
        const queued = senderQueue[i];
        if (!shareId || queued.s === shareId) {
          senderQueue.splice(i, 1);
          if (queued.t === 'get') sendJson({ t: 'err', id: queued.id, code: shareId ? 'revoked' : 'choked' });
        }
      }
      uploadLimiter?.wakeAll?.();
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
        status: closed ? (lastFailure ? 'failed' : 'closed') : opened ? 'connected' : 'connecting',
        iceMode,
        uploadBps: uploadMeter.bytesPerSecond(),
        downloadBps: downloadMeter.bytesPerSecond(),
        bytesSent: appBytesSent,
        bytesReceived: appBytesReceived,
        shareRates,
      };
    },
    getDiagnostics,
    getFailure: () => lastFailure,
    close,
    async offer() {
      try {
        await describe(await pc.createOffer());
      } catch {
        fail('Could not create direct connection offer.', {
          code: 'offer-failed',
          stage: 'offer',
          retryable: false,
        });
      }
    },
    async accept(sdp) {
      if (closed || accepted || !validDirectSdp(sdp, { allowServerReflexive: effectiveAllowSrflx })) {
        return fail('Invalid direct connection description.', {
          code: 'invalid-sdp',
          stage: 'signaling',
          retryable: false,
        });
      }
      accepted = true;
      try {
        await pc.setRemoteDescription({ type: isOfferer ? 'answer' : 'offer', sdp });
        if (!isOfferer && !closed) await describe(await pc.createAnswer());
      } catch {
        fail('Could not accept direct connection description.', {
          code: 'accept-failed',
          stage: 'signaling',
          retryable: false,
        });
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
        failureCode: '',
        failureStage: '',
        retryable: false,
        retryAttempt: 0,
        maxRetries: 0,
        nextRetryAt: 0,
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
    // If the active file's peer failed or is unavailable, do not starve eligible queued files on other healthy peers.
    if (active.status === 'failed' || active.status === 'sender-unavailable' || active.status === 'revoked') {
      return true;
    }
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
    else if (
      status === 'revoked' ||
      status === 'failed' ||
      status === 'reconnecting' ||
      status === 'sender-unavailable'
    ) {
      // preserve terminal, backoff-reconnecting, or waiting status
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
      failureCode: entry.failureCode || '',
      failureStage: entry.failureStage || '',
      retryable: Boolean(entry.retryable),
      retryAttempt: entry.retryAttempt || 0,
      maxRetries: entry.maxRetries || 0,
      nextRetryAt: entry.nextRetryAt || 0,
    };
  }

  function registerShare({ fileId, shareId, senderPeerId, senderName = '', size = 0, resetFailure = false }) {
    if (!fileId) return null;
    const prev = entries.get(fileId);
    const prevShareId = prev?.shareId || '';
    const prevSenderPeerId = prev?.senderPeerId || '';
    const sessionChanged =
      !prev ||
      (Boolean(shareId) && shareId !== prevShareId) ||
      (Boolean(senderPeerId) && senderPeerId !== prevSenderPeerId);
    const entry = ensureEntry({ fileId, shareId, senderPeerId, senderName, size });
    entry.shareId = shareId;
    entry.senderPeerId = senderPeerId;
    if (senderName) entry.senderName = senderName;

    let changed = sessionChanged;
    if (entry.cacheHandle?.complete) {
      if (entry.status !== 'complete' || entry.error) {
        entry.status = 'complete';
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        entry.retryable = false;
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
        changed = true;
      }
    } else if (entry.status === 'failed' || entry.status === 'revoked') {
      // Ordinary room snapshots with the same (shareId, senderPeerId) must NEVER
      // clear a terminal failure. Only an explicit retry (`resetFailure: true`) or
      // a genuinely new sharing session / sender connection resets it.
      if (resetFailure || sessionChanged) {
        entry.status = 'waiting';
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        entry.retryable = false;
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
        entry.metaVerified = false;
        changed = true;
      }
    } else if (entry.status === 'reconnecting') {
      if (resetFailure || sessionChanged) {
        entry.status = 'waiting';
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        entry.retryable = false;
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
        if (sessionChanged) entry.metaVerified = false;
        changed = true;
      }
    } else if (entry.status === 'sender-unavailable') {
      // Share is now present again in live room state (e.g. room WS reconnected or sender returned).
      entry.status = 'waiting';
      entry.error = '';
      entry.failureCode = '';
      entry.failureStage = '';
      entry.retryable = false;
      entry.retryAttempt = 0;
      entry.maxRetries = 0;
      entry.nextRetryAt = 0;
      if (sessionChanged) entry.metaVerified = false;
      changed = true;
    }

    if (entry.status !== 'failed' && entry.status !== 'revoked' && entry.status !== 'reconnecting') {
      schedulePump();
    }
    if (changed) notify();
    return createReader(fileId);
  }

  function attachPeer(senderPeerId, peer) {
    peers.set(senderPeerId, peer);
    for (const entry of entries.values()) {
      if (entry.senderPeerId === senderPeerId && !entry.cacheHandle?.complete) {
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        entry.retryable = false;
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
        entry.status = peer.isOpen ? (entry.fileId === activeFileId ? 'downloading' : 'waiting') : 'connecting';
      }
    }
    schedulePump();
    notify();
  }

  function detachPeer(
    senderPeerId,
    {
      reason = '',
      code = '',
      stage = '',
      retryable = false,
      retrying = false,
      attempt = 0,
      maxRetries = 0,
      nextRetryAt = 0,
      keepComplete = true,
      failed = false,
    } = {},
  ) {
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
        entry.failureCode = '';
        entry.failureStage = '';
        entry.retryable = false;
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
      } else {
        entry.status = failed ? 'failed' : retrying ? 'reconnecting' : 'sender-unavailable';
        entry.error = reason || '';
        entry.failureCode = code || '';
        entry.failureStage = stage || '';
        entry.retryable = Boolean(retryable);
        entry.retryAttempt = retrying ? attempt : 0;
        entry.maxRetries = retrying ? maxRetries : 0;
        entry.nextRetryAt = retrying ? nextRetryAt : 0;
      }
    }
    schedulePump();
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
