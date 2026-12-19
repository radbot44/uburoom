// Private room-scoped P2P swarm engine built on top of uburoom's direct WebRTC
// transport (direct-file.mjs), bounded block cache (direct-cache.mjs), and
// progressive sender-authoritative integrity layer (direct-integrity.mjs).
//
// Design guarantees:
// - Strictly room-scoped: zero trackers, zero DHT, zero magnet/.torrent, zero PEX.
// - Never redistributes unverified bytes: every piece is verified against an
//   ECDSA-signed hash page anchored to the room-authoritative `originKey` before
//   being stored in cache or advertised to peers.
// - Explicit upload consent: receivers only serve verified pieces while
//   `contributeEnabled === true`; disabling contribution stops active uploads
//   immediately and notifies peers.
// - Playback-first multi-source scheduling: prioritizes player demand and seeks,
//   then smooth playhead buffer with deterministic contributor striding to avoid
//   duplicate original-sender uploads, then rarest-first body replication, then
//   bounded single-file queue preloading.

import { DIRECT_BLOCK_BYTES } from './direct-cache.mjs';
import { createRateMeter } from './direct-file.mjs';
import {
  SWARM_HASH_PAGE_PIECES,
  SWARM_PIECE_BYTES,
  createOriginVerifier,
  createPieceBitfield,
  createProgressiveOriginHasher,
  decodeBitfield,
  encodeBitfield,
  pageIndexForPiece,
  totalPieceCount,
} from './direct-integrity.mjs';

const HTTP_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_RANGE_BYTES = 1024 * 1024;
const PRELOAD_DEFAULT_BUFFER_SEC = 25;
const PRELOAD_DEFAULT_AHEAD_BYTES = 8 * 1024 * 1024;
const MAX_INFLIGHT_PER_PEER = 2;
const MAX_ENTRY_INFLIGHT = 8;
const PLAYHEAD_URGENT_BLOCKS = 12; // 3 MiB immediate runway
const PLAYHEAD_NEAR_BLOCKS = 64; // 16 MiB smooth lookahead window
const HAVE_COALESCE_MS = 12;
const PEER_BACKOFF_MS = 1500;
const MAX_PEER_STRIKES = 2;
const DEMAND_ENDGAME_DELAY_MS = 1500;
const ROOM_RECONNECT_GRACE_MS = 5000;
const SOFT_PIECE_TIMEOUT_MS = 8000;
const URGENT_ORIGIN_RESCUE_MS = 900;

function makeTypedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'aborted'));
}

/**
 * Create a room-scoped private swarm transfer manager supporting both original
 * senders (progressive hashing + upload) and receiving/contributing viewers
 * (multi-source verified download + consented upload).
 *
 * @param {{
 *   cache: ReturnType<import('./direct-cache.mjs').createDirectCache>,
 *   roomId?: string,
 *   localPeerId?: string,
 *   contributeEnabled?: boolean,
 *   preloadEnabled?: boolean,
 *   preloadBufferThresholdSec?: number,
 *   preloadMinAheadBytes?: number,
 *   onStats?: () => void,
 * }} options
 */
export function createDirectSwarmManager({
  cache,
  roomId = '',
  localPeerId: initialLocalPeerId = '',
  contributeEnabled: initialContribute = false,
  preloadEnabled: initialPreload = true,
  preloadBufferThresholdSec = PRELOAD_DEFAULT_BUFFER_SEC,
  preloadMinAheadBytes = PRELOAD_DEFAULT_AHEAD_BYTES,
  onStats,
}) {
  const pieceSize = cache.blockSize || SWARM_PIECE_BYTES || DIRECT_BLOCK_BYTES;
  let localPeerId = String(initialLocalPeerId || '');
  let contributeEnabled = Boolean(initialContribute);
  let preloadEnabled = Boolean(initialPreload);
  let activeFileId = null;
  let queueOrder = [];
  let activeBufferedAheadSec = 0;
  let closed = false;
  let pumpScheduled = false;
  /** @type {Set<string>} */
  let roomContributorIds = new Set();
  /** @type {Set<string>} */
  let connectingPeerIds = new Set();

  /**
   * Connected peer registry.
   * @type {Map<string, {
   *   peerId: string,
   *   peer: any,
   *   inflight: number,
   *   rateMeter: ReturnType<typeof createRateMeter>,
   *   remoteShares: Map<string, {
   *     all: boolean,
   *     rawB64: string,
   *     declaredCount: number,
   *     bitfield: ReturnType<typeof createPieceBitfield>,
   *     uploading: boolean,
   *     strikes: number,
   *     banned: boolean,
   *     backoffUntil: number,
   *     lastActiveAt: number,
   *   }>,
   * }>}
   */
  const peers = new Map();

  /** @type {Map<string, any>} */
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

  function findEntryByShareId(shareId) {
    if (!shareId) return null;
    for (const entry of entries.values()) {
      if (entry.shareId === shareId) return entry;
    }
    return null;
  }

  function ensurePeerShare(peerRec, shareId, pieceCount = 0) {
    let ps = peerRec.remoteShares.get(shareId);
    if (!ps) {
      ps = {
        all: false,
        rawB64: '',
        declaredCount: 0,
        bitfield: createPieceBitfield(pieceCount),
        uploading: false,
        strikes: 0,
        banned: false,
        backoffUntil: 0,
        lastActiveAt: 0,
      };
      peerRec.remoteShares.set(shareId, ps);
    } else if (pieceCount > 0 && ps.bitfield.length !== pieceCount) {
      ps.bitfield.resize(pieceCount);
      if (ps.all) {
        ps.bitfield.fillAll();
      } else if (ps.rawB64) {
        const decoded = decodeBitfield(ps.rawB64, pieceCount);
        if (decoded) ps.bitfield.applyArray(decoded);
      }
    }
    return ps;
  }

  function reconcilePeerBitfieldsForEntry(entry) {
    if (!entry.shareId || entry.pieceCount <= 0) return;
    for (const peerRec of peers.values()) {
      const ps = peerRec.remoteShares.get(entry.shareId);
      if (ps) {
        ensurePeerShare(peerRec, entry.shareId, entry.pieceCount);
      }
      if (entry.originPeerId && peerRec.peerId === entry.originPeerId) {
        const originPs = ensurePeerShare(peerRec, entry.shareId, entry.pieceCount);
        originPs.all = true;
        originPs.uploading = true;
        originPs.bitfield.fillAll();
      }
    }
  }

  function isPeerOriginFor(entry, peerId) {
    return Boolean(entry.originPeerId && peerId === entry.originPeerId);
  }

  function peerHasPiece(entry, peerRec, blockIdx) {
    if (!peerRec || !peerRec.peer?.isOpen || peerRec.peer.isClosed) return false;
    if (isPeerOriginFor(entry, peerRec.peerId)) {
      const ps = peerRec.remoteShares.get(entry.shareId);
      if (ps?.banned) return false;
      return true;
    }
    if (!entry.swarmEnabled) return false;
    const ps = peerRec.remoteShares.get(entry.shareId);
    if (!ps || ps.banned || !ps.uploading) return false;
    if (ps.all) return true;
    return ps.bitfield.has(blockIdx);
  }

  function peerCanProvideHashPage(entry, peerRec, pageIndex) {
    if (!peerRec || !peerRec.peer?.isOpen || peerRec.peer.isClosed) return false;
    const ps = peerRec.remoteShares.get(entry.shareId);
    if (ps?.banned) return false;
    if (isPeerOriginFor(entry, peerRec.peerId)) return true;
    if (!entry.swarmEnabled || !ps || !ps.uploading) return false;
    if (ps.all) return true;
    const start = pageIndex * SWARM_HASH_PAGE_PIECES;
    const end = Math.min(entry.pieceCount, start + SWARM_HASH_PAGE_PIECES);
    for (let i = start; i < end; i++) {
      if (ps.bitfield.has(i)) return true;
    }
    return false;
  }

  async function readVerifiedCachedRange(entry, start, end) {
    if (closed || !contributeEnabled || !entry.swarmEnabled || entry.status === 'revoked' || !entry.cacheHandle) {
      return null;
    }
    if (start < 0 || end <= start || end > entry.size) return null;
    const firstBlock = Math.floor(start / pieceSize);
    const lastBlock = Math.floor((end - 1) / pieceSize);
    for (let b = firstBlock; b <= lastBlock; b++) {
      if (!entry.verifiedBits.has(b)) return null;
    }
    const parts = [];
    let total = 0;
    for (let b = firstBlock; b <= lastBlock; b++) {
      const blockData = await entry.cacheHandle.getBlock(b);
      if (!blockData || !entry.verifiedBits.has(b)) return null;
      const bStart = b * pieceSize;
      const relStart = Math.max(0, start - bStart);
      const relEnd = Math.min(blockData.byteLength, end - bStart);
      if (relEnd > relStart) {
        parts.push(blockData.subarray(relStart, relEnd));
        total += relEnd - relStart;
      }
    }
    let out;
    if (parts.length === 1 && parts[0].byteLength === end - start) {
      out = parts[0];
    } else {
      out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
    }
    if (out.byteLength !== end - start) return null;
    entry.bytesUploaded += out.byteLength;
    entry.uploadMeter.record(out.byteLength);
    notify();
    return out;
  }

  function buildOutgoingSharesMap() {
    const map = new Map();
    for (const entry of entries.values()) {
      if (!entry.shareId || entry.status === 'revoked') continue;
      if (entry.isOrigin && entry.localFile) {
        map.set(entry.shareId, {
          file: entry.localFile,
          size: entry.size,
          contentTag: entry.contentTag || '',
          getHashPage: pageIdx => entry.originHasher?.getHashPage(pageIdx) || Promise.resolve(null),
          canUpload: () => !closed && entry.status !== 'revoked' && entry.isOrigin,
        });
      } else if (entry.swarmEnabled && entry.size > 0) {
        map.set(entry.shareId, {
          size: entry.size,
          contentTag: entry.contentTag || '',
          getHashPage: async pageIdx => {
            if (closed || !contributeEnabled || entry.status === 'revoked') return null;
            return entry.verifier?.getHashPage(pageIdx) || null;
          },
          canUpload: () =>
            !closed && contributeEnabled && entry.status !== 'revoked' && entry.verifiedBits.haveCount > 0,
          readRange: (a, b) => readVerifiedCachedRange(entry, a, b),
        });
      }
    }
    return map;
  }

  function syncOutgoingShares(targetPeer = null) {
    const map = buildOutgoingSharesMap();
    if (targetPeer) {
      targetPeer.setShares?.(map);
      return;
    }
    for (const peerRec of peers.values()) {
      peerRec.peer.setShares?.(map);
    }
  }

  function sendBitfieldToPeer(peerRec, entry) {
    if (!peerRec.peer?.isOpen || !entry.shareId || entry.status === 'revoked') return;
    if (entry.isOrigin) {
      peerRec.peer.sendControl?.({
        t: 'bf',
        s: entry.shareId,
        all: true,
        n: entry.pieceCount,
        up: true,
      });
      return;
    }
    if (!entry.swarmEnabled || entry.pieceCount <= 0) return;
    if (!contributeEnabled) {
      peerRec.peer.sendControl?.({
        t: 'bf',
        s: entry.shareId,
        empty: true,
        n: entry.pieceCount,
        up: false,
      });
      return;
    }
    if (entry.verifiedBits.haveCount === 0) {
      peerRec.peer.sendControl?.({
        t: 'bf',
        s: entry.shareId,
        empty: true,
        n: entry.pieceCount,
        up: true,
      });
      return;
    }
    if (entry.verifiedBits.complete) {
      peerRec.peer.sendControl?.({
        t: 'bf',
        s: entry.shareId,
        all: true,
        n: entry.pieceCount,
        up: true,
      });
      return;
    }
    peerRec.peer.sendControl?.({
      t: 'bf',
      s: entry.shareId,
      n: entry.pieceCount,
      b: encodeBitfield(entry.verifiedBits.raw()),
      up: true,
    });
  }

  function broadcastControl(msg) {
    for (const peerRec of peers.values()) {
      if (peerRec.peer?.isOpen) {
        peerRec.peer.sendControl?.(msg);
      }
    }
  }

  function flushPendingHaves(entry) {
    if (entry.haveTimer) {
      clearTimeout(entry.haveTimer);
      entry.haveTimer = null;
    }
    if (!entry.pendingHaves.length) return;
    const list = entry.pendingHaves.splice(0, entry.pendingHaves.length);
    if (closed || !entry.shareId || entry.status === 'revoked' || !entry.swarmEnabled) return;
    if (!entry.isOrigin && !contributeEnabled) return;
    broadcastControl({ t: 'have', s: entry.shareId, list });
  }

  function queueHaveBroadcast(entry, pieceIdx) {
    if (!entry.swarmEnabled || entry.status === 'revoked') return;
    if (!entry.isOrigin && !contributeEnabled) return;
    entry.pendingHaves.push(pieceIdx);
    if (entry.pendingHaves.length >= 4) {
      flushPendingHaves(entry);
      return;
    }
    if (!entry.haveTimer) {
      entry.haveTimer = setTimeout(() => flushPendingHaves(entry), HAVE_COALESCE_MS);
    }
  }

  function attachCacheEvictionHandler(entry) {
    entry.unsubEvict?.();
    entry.unsubEvict = null;
    if (!entry.cacheHandle?.onEvict) return;
    entry.unsubEvict = entry.cacheHandle.onEvict(evictedBlocks => {
      if (!evictedBlocks?.length) return;
      const cleared = [];
      for (const b of evictedBlocks) {
        if (entry.verifiedBits.clear(b)) cleared.push(b);
      }
      if (cleared.length && entry.shareId && entry.swarmEnabled && entry.status !== 'revoked') {
        broadcastControl({ t: 'dh', s: entry.shareId, list: cleared });
      }
      notify();
    });
  }

  function openEntryCache(entry, size, contentTag = '') {
    const cleanSize = Math.max(0, Math.floor(Number(size) || 0));
    if (cleanSize <= 0) return null;
    entry.size = cleanSize;
    const nextPieces = totalPieceCount(cleanSize, pieceSize);
    if (entry.pieceCount !== nextPieces) {
      entry.pieceCount = nextPieces;
      entry.verifiedBits.resize(nextPieces);
    }
    if (contentTag) entry.contentTag = contentTag;
    const handle = cache.getOrCreateFile(entry.cacheKey, cleanSize, entry.contentTag);
    if (entry.cacheHandle !== handle) {
      entry.cacheHandle = handle;
      entry.cacheHandle.setAnchorBlock(entry.anchorBlock);
      // Sync verifiedBits from retained cache blocks ONLY if this handle matches our
      // current authenticated share scope (contentTag === shareId for swarm shares).
      const present = handle.exportPresence?.();
      if (present && present.length === nextPieces && handle.presentCount > 0) {
        entry.verifiedBits.applyArray(present);
      } else {
        entry.verifiedBits.clearAll();
      }
      attachCacheEvictionHandler(entry);
    }
    reconcilePeerBitfieldsForEntry(entry);
    syncOutgoingShares();
    return handle;
  }

  function ensureEntry({
    fileId,
    shareId = '',
    originPeerId = '',
    originName = '',
    originKey = '',
    originOnline = true,
    size = 0,
  }) {
    let entry = entries.get(fileId);
    const cleanSize = Math.max(0, Math.floor(Number(size) || 0));
    const pieceCount = totalPieceCount(cleanSize, pieceSize);
    if (!entry) {
      entry = {
        fileId,
        cacheKey: cacheKeyFor(fileId),
        shareId: String(shareId || ''),
        originPeerId: String(originPeerId || ''),
        originName: String(originName || ''),
        originKey: String(originKey || ''),
        originOnline: Boolean(originOnline),
        swarmEnabled: Boolean(originKey),
        isOrigin: false,
        localFile: null,
        originHasher: null,
        verifier: null,
        size: cleanSize,
        pieceCount,
        contentTag: originKey ? String(shareId || '') : '',
        metaVerified: false,
        metaPromise: null,
        cacheHandle: null,
        unsubEvict: null,
        verifiedBits: createPieceBitfield(pieceCount),
        /** @type {Map<number, Promise<boolean>>} */
        hashPagePromises: new Map(),
        /** @type {Map<number, Set<{ blockIdx: number, peerId: string, priority: number, startedAt: number, controller: AbortController, promise: Promise<Uint8Array> }>>} */
        inflightBlocks: new Map(),
        demandReads: 0,
        readGeneration: 0,
        reconnect: null,
        anchorBlock: 0,
        createdAt: performance.now(),
        lastPeerHaveAt: 0,
        tailRescueTimer: null,
        downloadMeter: createRateMeter(),
        uploadMeter: createRateMeter(),
        originBytesReceived: 0,
        peerBytesReceived: 0,
        bytesUploaded: 0,
        duplicateBytes: 0,
        verifiedPieces: 0,
        corruptPiecesRejected: 0,
        pendingHaves: [],
        haveTimer: null,
        status: 'waiting',
        error: '',
        failureCode: '',
        failureStage: '',
        retryable: false,
        retryAttempt: 0,
        maxRetries: 0,
        nextRetryAt: 0,
        reader: null,
      };
      entries.set(fileId, entry);
    }
    if (entry.swarmEnabled && entry.size > 0 && entry.originKey && !entry.verifier) {
      entry.verifier = createOriginVerifier({
        shareId: entry.shareId,
        fileSize: entry.size,
        originKey: entry.originKey,
        pieceSize,
      });
    }
    if (!entry.isOrigin && entry.size > 0 && !entry.cacheHandle) {
      openEntryCache(entry, entry.size, entry.contentTag);
    }
    return entry;
  }

  function handlePeerControl(peerId, msg) {
    const peerRec = peers.get(peerId);
    if (!peerRec || !msg || typeof msg.s !== 'string') return;
    const shareId = msg.s;
    const entry = findEntryByShareId(shareId);
    const knownCount = entry?.pieceCount || (Number.isInteger(msg.n) && msg.n > 0 ? msg.n : 0);
    const ps = ensurePeerShare(peerRec, shareId, knownCount);
    if (ps.banned) return;

    if (msg.t === 'bf') {
      ps.uploading = msg.up !== false;
      ps.all = Boolean(msg.all);
      ps.declaredCount = Number.isInteger(msg.n) && msg.n > 0 ? msg.n : knownCount;
      ps.rawB64 = typeof msg.b === 'string' ? msg.b : '';
      if (msg.empty) {
        ps.all = false;
        ps.rawB64 = '';
        ps.bitfield.clearAll();
      } else if (ps.all) {
        if (ps.bitfield.length > 0) ps.bitfield.fillAll();
      } else if (ps.rawB64 && ps.bitfield.length > 0) {
        const decoded = decodeBitfield(ps.rawB64, ps.bitfield.length);
        if (decoded) ps.bitfield.applyArray(decoded);
      }
      if (entry) entry.lastPeerHaveAt = performance.now();
      schedulePump();
      notify();
      return;
    }

    if (msg.t === 'have') {
      if (!Array.isArray(msg.list) || msg.list.length > 512) return;
      ps.uploading = true;
      for (const idx of msg.list) {
        if (Number.isInteger(idx) && idx >= 0 && idx < ps.bitfield.length) {
          ps.bitfield.set(idx);
        }
      }
      if (entry) entry.lastPeerHaveAt = performance.now();
      schedulePump();
      notify();
      return;
    }

    if (msg.t === 'dh') {
      if (!Array.isArray(msg.list) || msg.list.length > 512) return;
      for (const idx of msg.list) {
        if (Number.isInteger(idx) && idx >= 0 && idx < ps.bitfield.length) {
          ps.bitfield.clear(idx);
        }
      }
      if (entry) {
        // Abort any speculative inflight requests to this peer for evicted pieces.
        const evictedSet = new Set(msg.list);
        for (const [bIdx, tasks] of entry.inflightBlocks) {
          if (!evictedSet.has(bIdx)) continue;
          for (const task of tasks) {
            if (task.peerId === peerId && task.priority >= 1 && !task.controller.signal.aborted) {
              task.controller.abort();
            }
          }
        }
      }
      schedulePump();
      notify();
      return;
    }

    if (msg.t === 'up') {
      ps.uploading = Boolean(msg.on);
      if (!ps.uploading && entry) {
        for (const tasks of entry.inflightBlocks.values()) {
          for (const task of tasks) {
            if (task.peerId === peerId && task.priority >= 1 && !task.controller.signal.aborted) {
              task.controller.abort();
            }
          }
        }
      }
      schedulePump();
      notify();
    }
  }

  function strikePeer(peerRec, shareId, amount = 1) {
    const ps = ensurePeerShare(peerRec, shareId);
    ps.strikes += amount;
    if (ps.strikes >= MAX_PEER_STRIKES) {
      ps.banned = true;
    }
    notify();
  }

  function listConnectedSources(entry) {
    const out = [];
    for (const peerRec of peers.values()) {
      if (!peerRec.peer?.isOpen || peerRec.peer.isClosed) continue;
      const ps = peerRec.remoteShares.get(entry.shareId);
      if (ps?.banned) continue;
      if (isPeerOriginFor(entry, peerRec.peerId)) {
        out.push({ peerRec, isOrigin: true, ps });
      } else if (entry.swarmEnabled && ps && ps.uploading && (ps.all || ps.bitfield.haveCount > 0)) {
        out.push({ peerRec, isOrigin: false, ps });
      }
    }
    return out;
  }

  function computeCollectivelyMissing(entry) {
    if (entry.isOrigin) return 0;
    if (entry.pieceCount <= 0) return entry.size > 0 ? 1 : 0;
    if (entry.verifiedBits.complete) return 0;
    const sources = listConnectedSources(entry);
    for (const s of sources) {
      if (s.isOrigin || s.ps?.all) return 0;
    }
    let missing = 0;
    for (let i = 0; i < entry.pieceCount; i++) {
      if (entry.verifiedBits.has(i)) continue;
      let available = false;
      for (const s of sources) {
        if (s.ps.bitfield.has(i)) {
          available = true;
          break;
        }
      }
      if (!available) missing++;
    }
    return missing;
  }

  async function ensureMeta(entry) {
    if (entry.isOrigin) return { size: entry.size, contentTag: entry.contentTag };
    if (entry.cacheHandle?.complete) return { size: entry.size, contentTag: entry.contentTag };
    if (entry.metaVerified && entry.size > 0 && entry.cacheHandle) {
      return { size: entry.size, contentTag: entry.contentTag };
    }
    // For verified swarm shares, room state already supplies authoritative size + originKey
    // (and every ECDSA-signed hash page binds fileSize cryptographically).
    if (entry.swarmEnabled && entry.size > 0 && entry.originKey) {
      if (!entry.verifier) {
        entry.verifier = createOriginVerifier({
          shareId: entry.shareId,
          fileSize: entry.size,
          originKey: entry.originKey,
          pieceSize,
        });
      }
      openEntryCache(entry, entry.size, entry.shareId);
      entry.metaVerified = true;
      return { size: entry.size, contentTag: entry.contentTag };
    }
    if (entry.metaPromise) return entry.metaPromise;
    const sources = listConnectedSources(entry);
    sources.sort((a, b) => (a.isOrigin ? -1 : b.isOrigin ? 1 : 0));
    const chosen = sources[0]?.peerRec;
    if (!chosen) {
      throw makeTypedError('Sender is unavailable.', 'sender-unavailable');
    }
    entry.metaPromise = (async () => {
      try {
        const meta = await chosen.peer.getMeta(entry.shareId);
        if (closed || entries.get(entry.fileId) !== entry) {
          throw makeTypedError('File transfer closed.', 'closed');
        }
        entry.metaVerified = true;
        openEntryCache(entry, meta.size, entry.swarmEnabled ? entry.shareId : meta.contentTag || '');
        if (entry.swarmEnabled && !entry.verifier && entry.originKey) {
          entry.verifier = createOriginVerifier({
            shareId: entry.shareId,
            fileSize: entry.size,
            originKey: entry.originKey,
            pieceSize,
          });
        }
        notify();
        schedulePump();
        return meta;
      } finally {
        entry.metaPromise = null;
      }
    })();
    return entry.metaPromise;
  }

  async function ensureHashPage(entry, pageIndex, preferredPeerId = '') {
    if (!entry.swarmEnabled || !entry.verifier) return true;
    if (entry.verifier.hasHashPage(pageIndex)) return true;
    const inflight = entry.hashPagePromises.get(pageIndex);
    if (inflight) return inflight;

    const promise = (async () => {
      const candidates = [];
      const seen = new Set();
      const pushCandidate = peerRec => {
        if (!peerRec || seen.has(peerRec.peerId)) return;
        if (!peerRec.peer?.isOpen || peerRec.peer.isClosed) return;
        const ps = peerRec.remoteShares.get(entry.shareId);
        if (ps?.banned) return;
        seen.add(peerRec.peerId);
        candidates.push(peerRec);
      };
      // 1. Prefer the peer that supplied/has the piece (it must already hold the verified page).
      if (preferredPeerId) {
        const pref = peers.get(preferredPeerId);
        if (pref && peerCanProvideHashPage(entry, pref, pageIndex)) pushCandidate(pref);
      }
      // 2. Origin can always hash any page on-demand.
      if (entry.originPeerId) {
        const orig = peers.get(entry.originPeerId);
        if (orig) pushCandidate(orig);
      }
      // 3. Any contributing peer holding at least one piece in this page.
      for (const peerRec of peers.values()) {
        if (peerCanProvideHashPage(entry, peerRec, pageIndex)) pushCandidate(peerRec);
      }
      // 4. Fallback: any open non-banned peer.
      for (const peerRec of peers.values()) {
        const ps = peerRec.remoteShares.get(entry.shareId);
        if (ps && !ps.banned && ps.uploading) pushCandidate(peerRec);
      }

      for (const peerRec of candidates) {
        if (closed || entries.get(entry.fileId) !== entry || entry.status === 'revoked') return false;
        if (entry.verifier.hasHashPage(pageIndex)) return true;
        try {
          const page = await peerRec.peer.getHashPage(entry.shareId, pageIndex);
          if (closed || entries.get(entry.fileId) !== entry) return false;
          const res = await entry.verifier.ingestHashPage(page);
          if (res.ok) return true;
          // Invalid ECDSA signature or tampered page bounds -> immediate ban!
          if (res.reason === 'invalid-signature' || res.reason === 'page-range-mismatch') {
            entry.corruptPiecesRejected++;
            strikePeer(peerRec, entry.shareId, MAX_PEER_STRIKES);
          }
        } catch (err) {
          if (err?.code === 'revoked') return false;
        }
      }
      return entry.verifier.hasHashPage(pageIndex);
    })().finally(() => {
      entry.hashPagePromises.delete(pageIndex);
    });

    entry.hashPagePromises.set(pageIndex, promise);
    return promise;
  }

  function addInflightTask(entry, blockIdx, task) {
    let set = entry.inflightBlocks.get(blockIdx);
    if (!set) {
      set = new Set();
      entry.inflightBlocks.set(blockIdx, set);
    }
    set.add(task);
  }

  function removeInflightTask(entry, blockIdx, task) {
    const set = entry.inflightBlocks.get(blockIdx);
    if (!set) return;
    set.delete(task);
    if (set.size === 0) entry.inflightBlocks.delete(blockIdx);
  }

  function totalEntryInflight(entry) {
    let n = 0;
    for (const set of entry.inflightBlocks.values()) n += set.size;
    return n;
  }

  function hasPeerInflightOnBlock(entry, blockIdx, peerId) {
    const set = entry.inflightBlocks.get(blockIdx);
    if (!set) return false;
    for (const task of set) {
      if (task.peerId === peerId) return true;
    }
    return false;
  }

  function fetchPieceFromPeer(entry, blockIdx, peerRec, priority) {
    const start = blockIdx * pieceSize;
    const end = Math.min(entry.size, start + pieceSize);
    const controller = new AbortController();
    const peerId = peerRec.peerId;
    const isOrigin = isPeerOriginFor(entry, peerId);

    const softTimer =
      priority >= 1
        ? setTimeout(() => {
            if (!controller.signal.aborted) controller.abort();
          }, SOFT_PIECE_TIMEOUT_MS)
        : null;

    peerRec.inflight++;
    const task = {
      blockIdx,
      peerId,
      priority,
      startedAt: performance.now(),
      controller,
      promise: null,
    };
    addInflightTask(entry, blockIdx, task);

    const pageIdx = pageIndexForPiece(blockIdx);
    // Start fetching the signed hash page in parallel with piece bytes so verification
    // adds almost zero extra round-trip latency!
    const hashPageReady = entry.swarmEnabled ? ensureHashPage(entry, pageIdx, peerId) : Promise.resolve(true);

    task.promise = (async () => {
      try {
        const bytes = await peerRec.peer.getRange(entry.shareId, start, end, { signal: controller.signal });
        if (closed || entries.get(entry.fileId) !== entry || entry.status === 'revoked') {
          throw makeTypedError('File transfer closed.', 'closed');
        }
        if (entry.verifiedBits.has(blockIdx)) {
          // Another endgame peer verified this piece first.
          entry.duplicateBytes += bytes.byteLength;
          notify();
          return bytes;
        }
        if (entry.swarmEnabled) {
          const hasPage = await hashPageReady;
          if (!hasPage) {
            throw makeTypedError('Missing signed verification hashes.', 'missing-hash');
          }
          const check = await entry.verifier.verifyPiece(blockIdx, bytes);
          if (!check.ok) {
            entry.corruptPiecesRejected++;
            strikePeer(peerRec, entry.shareId, 1);
            throw makeTypedError('Corrupted piece rejected.', 'corrupt-piece');
          }
        }
        if (closed || entries.get(entry.fileId) !== entry || entry.status === 'revoked') {
          throw makeTypedError('File transfer closed.', 'closed');
        }
        if (entry.verifiedBits.has(blockIdx)) {
          entry.duplicateBytes += bytes.byteLength;
          notify();
          return bytes;
        }
        await entry.cacheHandle.putBlock(blockIdx, bytes);
        entry.verifiedBits.set(blockIdx);
        entry.verifiedPieces++;
        if (isOrigin) {
          entry.originBytesReceived += bytes.byteLength;
        } else {
          entry.peerBytesReceived += bytes.byteLength;
        }
        entry.downloadMeter.record(bytes.byteLength);
        peerRec.rateMeter.record(bytes.byteLength);
        const ps = peerRec.remoteShares.get(entry.shareId);
        if (ps) ps.lastActiveAt = performance.now();

        // Cancel any slower duplicate endgame request for this piece immediately!
        const siblings = entry.inflightBlocks.get(blockIdx);
        if (siblings) {
          for (const other of siblings) {
            if (other !== task && !other.controller.signal.aborted) {
              other.controller.abort();
            }
          }
        }

        queueHaveBroadcast(entry, blockIdx);
        if (entry.cacheHandle.complete) {
          entry.status = 'complete';
          entry.error = '';
          entry.failureCode = '';
          entry.failureStage = '';
          flushPendingHaves(entry);
        }
        notify();
        return bytes;
      } catch (err) {
        const ps = peerRec.remoteShares.get(entry.shareId);
        if (err?.code === 'choked' && ps) {
          ps.uploading = false;
          ps.backoffUntil = performance.now() + PEER_BACKOFF_MS;
        } else if (err?.code === 'unavailable' && ps && !isOrigin) {
          // Peer evicted or no longer holds this piece.
          ps.bitfield.clear(blockIdx);
          ps.backoffUntil = performance.now() + 500;
        } else if (err?.code === 'busy' && ps) {
          ps.backoffUntil = performance.now() + 800;
        } else if (err?.code === 'revoked' && isOrigin) {
          entry.status = 'revoked';
          entry.error = 'Sharing stopped.';
          notify();
        }
        throw err;
      } finally {
        if (softTimer) clearTimeout(softTimer);
        peerRec.inflight = Math.max(0, peerRec.inflight - 1);
        removeInflightTask(entry, blockIdx, task);
        schedulePump();
      }
    })();

    return task;
  }

  function pickBestPeerForPiece(entry, blockIdx, { excludePeerIds = new Set(), preferContributors = true } = {}) {
    const now = performance.now();
    const candidates = [];
    for (const peerRec of peers.values()) {
      if (excludePeerIds.has(peerRec.peerId)) continue;
      if (!peerHasPiece(entry, peerRec, blockIdx)) continue;
      const ps = peerRec.remoteShares.get(entry.shareId);
      if (ps && ps.backoffUntil > now) continue;
      if (hasPeerInflightOnBlock(entry, blockIdx, peerRec.peerId)) continue;
      const isOrigin = isPeerOriginFor(entry, peerRec.peerId);
      candidates.push({
        peerRec,
        isOrigin,
        inflight: peerRec.inflight,
        bps: peerRec.rateMeter.bytesPerSecond(),
      });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      if (preferContributors && a.isOrigin !== b.isOrigin) return a.isOrigin ? 1 : -1;
      if (a.inflight !== b.inflight) return a.inflight - b.inflight;
      return b.bps - a.bps;
    });
    return candidates[0].peerRec;
  }

  function onRoomConnectionLost() {
    const entry = entries.get(activeFileId);
    if (!entry?.swarmEnabled || entry.isOrigin || entry.cacheHandle?.complete || entry.reconnect) return;
    // One deadline per interruption, including reads issued while disconnected.
    // Normal peer departures and exhausted retries do not start this grace.
    entry.reconnect = {
      waiting: new Set(),
      timer: setTimeout(() => endReconnect(entry), ROOM_RECONNECT_GRACE_MS),
    };
  }

  function wakeReads(entry) {
    if (!entry.reconnect) return;
    for (const wake of entry.reconnect.waiting) wake();
    entry.reconnect.waiting.clear();
  }

  function endReconnect(entry) {
    if (!entry?.reconnect) return;
    clearTimeout(entry.reconnect.timer);
    wakeReads(entry);
    entry.reconnect = null;
  }

  function cancelReads(entry) {
    entry.readGeneration++;
    endReconnect(entry);
  }

  async function readDemandBlock(entry, blockIdx, generation) {
    const triedPeers = new Set();
    let attempts = 0;
    while (attempts < 8) {
      if (
        closed ||
        entries.get(entry.fileId) !== entry ||
        entry.status === 'revoked' ||
        generation !== entry.readGeneration
      ) {
        throw makeTypedError('File transfer closed.', 'closed');
      }
      if (entry.cacheHandle && entry.verifiedBits.has(blockIdx)) {
        const cached = await entry.cacheHandle.getBlock(blockIdx);
        if (cached) return cached;
        entry.verifiedBits.clear(blockIdx);
      }

      // Join an existing inflight request for this piece unless it is slow enough for endgame rescue.
      const existingSet = entry.inflightBlocks.get(blockIdx);
      if (existingSet && existingSet.size > 0) {
        const existingList = [...existingSet];
        const oldest = existingList[0];
        const canEndgame = existingList.length < 2 && performance.now() - oldest.startedAt >= DEMAND_ENDGAME_DELAY_MS;
        if (!canEndgame) {
          try {
            return await Promise.any(existingList.map(t => t.promise));
          } catch {
            // Fall through to retry from another healthy peer.
          }
          attempts++;
          continue;
        }
        const rescuePeer = pickBestPeerForPiece(entry, blockIdx, { excludePeerIds: triedPeers });
        if (rescuePeer) {
          const rescueTask = fetchPieceFromPeer(entry, blockIdx, rescuePeer, 0);
          try {
            return await Promise.any([...existingList, rescueTask].map(t => t.promise));
          } catch {
            triedPeers.add(rescuePeer.peerId);
            attempts++;
            continue;
          }
        }
        try {
          return await Promise.any(existingList.map(t => t.promise));
        } catch {
          attempts++;
          continue;
        }
      }

      let peerRec = pickBestPeerForPiece(entry, blockIdx, { excludePeerIds: triedPeers });
      if (!peerRec && triedPeers.size > 0) {
        // Retry once with cleared exclusions in case backoff just expired.
        triedPeers.clear();
        peerRec = pickBestPeerForPiece(entry, blockIdx);
      }
      if (!peerRec) {
        if (entry.reconnect && entry.status !== 'failed') {
          // Peer openings and updated contributor bitfields wake the same
          // demand. Recheck the entry, cache and sources before requesting.
          await new Promise(resolve => entry.reconnect.waiting.add(resolve));
          continue;
        }
        // If no peer has this piece right now, check whether a peer is still connecting.
        const anyConnecting =
          connectingPeerIds.size > 0 || [...peers.values()].some(p => !p.peer.isOpen && !p.peer.isClosed);
        if (anyConnecting && attempts < 3) {
          await new Promise(r => setTimeout(r, 350));
          attempts++;
          continue;
        }
        throw makeTypedError(
          entry.originOnline ? 'Waiting for a source.' : 'Waiting for missing pieces.',
          entry.originOnline ? 'sender-unavailable' : 'missing-pieces',
        );
      }

      const task = fetchPieceFromPeer(entry, blockIdx, peerRec, 0);
      try {
        return await task.promise;
      } catch (err) {
        if (isAbortError(err) && entry.verifiedBits.has(blockIdx)) {
          const cached = await entry.cacheHandle.getBlock(blockIdx);
          if (cached) return cached;
        }
        if (err?.code === 'revoked') throw err;
        triedPeers.add(peerRec.peerId);
        attempts++;
      }
    }
    throw makeTypedError('Could not retrieve verified piece.', 'missing-pieces');
  }

  function cancelNonDemandInflight(exceptFileId = '', minPriority = 1) {
    for (const entry of entries.values()) {
      if (entry.fileId === exceptFileId) continue;
      for (const tasks of entry.inflightBlocks.values()) {
        for (const task of tasks) {
          if (task.priority >= minPriority && !task.controller.signal.aborted) {
            task.controller.abort();
          }
        }
      }
    }
  }

  function contiguousAheadBytes(entry) {
    if (!entry.cacheHandle || entry.size <= 0) return 0;
    let bytes = 0;
    const startBlock = Math.max(0, entry.anchorBlock);
    for (let b = startBlock; b < entry.pieceCount; b++) {
      if (!entry.verifiedBits.has(b)) break;
      const bStart = b * pieceSize;
      bytes += Math.min(pieceSize, entry.size - bStart);
      if (bytes >= preloadMinAheadBytes * 2) break;
    }
    return bytes;
  }

  function canPreloadUpcoming() {
    if (!preloadEnabled) return false;
    if (!activeFileId) return true;
    const active = entries.get(activeFileId);
    if (!active || active.isOrigin || active.cacheHandle?.complete) return true;
    if (
      active.status === 'failed' ||
      active.status === 'revoked' ||
      active.status === 'waiting-missing' ||
      active.status === 'waiting-source' ||
      active.status === 'sender-unavailable'
    ) {
      return true;
    }
    const activeSources = listConnectedSources(active);
    if (activeSources.length === 0) return true;
    if (activeBufferedAheadSec >= preloadBufferThresholdSec) {
      return contiguousAheadBytes(active) >= preloadMinAheadBytes;
    }
    return false;
  }

  function computeContributorStride(entry) {
    if (!entry.swarmEnabled || !contributeEnabled || !localPeerId) {
      return { myRank: -1, stride: 1 };
    }
    const activeSet = new Set();
    activeSet.add(localPeerId);
    for (const peerRec of peers.values()) {
      if (isPeerOriginFor(entry, peerRec.peerId)) continue;
      if (peerRec.peer.isClosed) continue;
      const ps = peerRec.remoteShares.get(entry.shareId);
      if (ps?.banned) continue;
      if (!peerRec.peer.isOpen) {
        if (roomContributorIds.has(peerRec.peerId)) activeSet.add(peerRec.peerId);
        continue;
      }
      if (ps?.uploading || roomContributorIds.has(peerRec.peerId)) {
        activeSet.add(peerRec.peerId);
      }
    }
    for (const id of roomContributorIds) {
      if (id === entry.originPeerId) continue;
      if (connectingPeerIds.has(id)) activeSet.add(id);
    }
    const sorted = [...activeSet].sort();
    const myRank = sorted.indexOf(localPeerId);
    return { myRank, stride: Math.max(1, sorted.length) };
  }

  function hasAnyContributorPiece(entry, contributorList, blockIdx) {
    for (const s of contributorList) {
      if (s.ps.all || s.ps.bitfield.has(blockIdx)) return true;
    }
    return false;
  }

  function pickPieceForContributor(entry, peerRec, contributorList, fits) {
    const ps = peerRec.remoteShares.get(entry.shareId);
    if (!ps || ps.banned || !ps.uploading) return -1;
    const total = entry.pieceCount;
    const anchor = Math.max(0, Math.min(total - 1, entry.anchorBlock));
    const nearEnd = Math.min(total - 1, anchor + PLAYHEAD_NEAR_BLOCKS);
    const hasPiece = idx => ps.all || ps.bitfield.has(idx);
    const eligible = idx =>
      !entry.verifiedBits.has(idx) && !entry.inflightBlocks.has(idx) && hasPiece(idx) && fits(idx);

    // 1. Header [0..3]
    const headerEnd = Math.min(total - 1, 3);
    for (let b = 0; b <= headerEnd; b++) {
      if (eligible(b)) return b;
    }
    // 2. Playback-critical near window [anchor .. nearEnd] in strict playback order.
    for (let b = anchor; b <= nearEnd; b++) {
      if (eligible(b)) return b;
    }
    // 3. Rarest-first outside playback-critical region (forward [nearEnd+1 .. total-1], then wrap [0 .. anchor-1]).
    let bestIdx = -1;
    let bestRarity = Infinity;
    const scanRarest = (from, to) => {
      for (let b = from; b <= to; b++) {
        if (!eligible(b)) continue;
        let rarity = 0;
        for (const c of contributorList) {
          if (c.ps.all || c.ps.bitfield.has(b)) rarity++;
        }
        if (rarity < bestRarity) {
          bestRarity = rarity;
          bestIdx = b;
          if (rarity === 1) return; // cannot beat rarity 1
        }
      }
    };
    if (nearEnd + 1 < total) scanRarest(nearEnd + 1, total - 1);
    if (bestIdx < 0 && anchor > 0) scanRarest(0, anchor - 1);
    return bestIdx;
  }

  function pickPieceForOrigin(entry, contributorList, fits) {
    const total = entry.pieceCount;
    const anchor = Math.max(0, Math.min(total - 1, entry.anchorBlock));
    const urgentEnd = Math.min(total - 1, anchor + PLAYHEAD_URGENT_BLOCKS);
    const nearEnd = Math.min(total - 1, anchor + PLAYHEAD_NEAR_BLOCKS);
    const { myRank, stride } = computeContributorStride(entry);
    const isOriginOnly = b =>
      !entry.verifiedBits.has(b) &&
      !entry.inflightBlocks.has(b) &&
      !hasAnyContributorPiece(entry, contributorList, b) &&
      fits(b);

    // 1. Header [0..3]: if stride === 1 or no contributors, grab sequentially;
    //    if multiple contributors exist, grab own stride slot first for instant diversity.
    const headerEnd = Math.min(total - 1, 3);
    if (stride > 1 && myRank >= 0) {
      for (let b = 0; b <= headerEnd; b++) {
        if (b % stride === myRank && isOriginOnly(b)) return b;
      }
    } else {
      for (let b = 0; b <= headerEnd; b++) {
        if (isOriginOnly(b)) return b;
      }
    }

    // 2. Own stride pieces in near playhead window [anchor .. nearEnd].
    if (stride > 1 && myRank >= 0) {
      for (let b = anchor; b <= nearEnd; b++) {
        if (b % stride === myRank && isOriginOnly(b)) return b;
      }
      // 3. Urgent playback rescue: only if a sibling hasn't delivered urgent pieces after grace.
      const elapsed = performance.now() - entry.createdAt;
      if (elapsed >= URGENT_ORIGIN_RESCUE_MS) {
        for (let b = anchor; b <= urgentEnd; b++) {
          if (isOriginOnly(b)) return b;
        }
      }
      // 4. Own stride pieces in remaining forward body [nearEnd+1 .. total-1], then wrap [0 .. anchor-1].
      for (let b = nearEnd + 1; b < total; b++) {
        if (b % stride === myRank && isOriginOnly(b)) return b;
      }
      for (let b = 0; b < anchor; b++) {
        if (b % stride === myRank && isOriginOnly(b)) return b;
      }
    }

    // 5. Fallback / tail completion: pick any remaining origin-only piece (anchor forward, then wrap).
    // If other contributors are actively reporting new pieces, defer stealing their stride pieces
    // briefly so we avoid duplicate origin uploads during fast parallel swarms.
    if (stride > 1 && myRank >= 0 && contributorList.length > 0) {
      const quietMs = performance.now() - Math.max(entry.createdAt, entry.lastPeerHaveAt || 0);
      if (quietMs < 450) {
        if (!entry.tailRescueTimer) {
          entry.tailRescueTimer = setTimeout(
            () => {
              entry.tailRescueTimer = null;
              schedulePump();
            },
            Math.max(50, 460 - Math.floor(quietMs)),
          );
        }
        return -1;
      }
    }
    for (let b = anchor; b < total; b++) {
      if (isOriginOnly(b)) return b;
    }
    for (let b = 0; b < anchor; b++) {
      if (isOriginOnly(b)) return b;
    }
    return -1;
  }

  function pumpEntry(entry, priority) {
    if (!entry || entry.isOrigin || entry.status === 'revoked' || entry.cacheHandle?.complete) return false;
    const sources = listConnectedSources(entry);
    if (!sources.length) return false;

    if (!entry.metaVerified && !entry.metaPromise) {
      void ensureMeta(entry).catch(() => {});
      // A verified swarm share is ready at once; any other pumps again when its metadata arrives.
      if (!entry.metaVerified) return true;
    }
    if (!entry.cacheHandle || entry.pieceCount <= 0) return false;

    // Reading ahead fills the cache but never churns it: evicting one block to fetch another would
    // go round forever on a file larger than the cache. Only the active file's next few may displace.
    const fitsNow = () => {
      const spare = entry.cacheHandle.canAcceptMoreBackgroundBytes((totalEntryInflight(entry) + 1) * pieceSize);
      return b => spare || (priority === 1 && entry.cacheHandle.canDisplaceFor(b));
    };

    const now = performance.now();
    const contributorList = sources.filter(s => !s.isOrigin);
    const originSource = sources.find(s => s.isOrigin) || null;
    let startedAny = false;

    // 1. Always saturate contributing peers first (maximizes peer-to-peer cross-feeding).
    contributorList.sort((a, b) => b.peerRec.rateMeter.bytesPerSecond() - a.peerRec.rateMeter.bytesPerSecond());
    for (const c of contributorList) {
      while (
        totalEntryInflight(entry) < MAX_ENTRY_INFLIGHT &&
        c.peerRec.inflight < MAX_INFLIGHT_PER_PEER &&
        c.ps.backoffUntil <= now
      ) {
        const pieceIdx = pickPieceForContributor(entry, c.peerRec, contributorList, fitsNow());
        if (pieceIdx < 0) break;
        const task = fetchPieceFromPeer(entry, pieceIdx, c.peerRec, priority);
        task.promise.catch(() => {});
        startedAny = true;
      }
    }

    // 2. Pull origin-only pieces (strictly avoiding pieces any contributor already holds).
    if (originSource && (!originSource.ps || originSource.ps.backoffUntil <= now)) {
      const originMaxInflight = contributorList.length >= 2 ? 1 : MAX_INFLIGHT_PER_PEER;
      while (totalEntryInflight(entry) < MAX_ENTRY_INFLIGHT && originSource.peerRec.inflight < originMaxInflight) {
        const pieceIdx = pickPieceForOrigin(entry, contributorList, fitsNow());
        if (pieceIdx < 0) break;
        const task = fetchPieceFromPeer(entry, pieceIdx, originSource.peerRec, priority);
        task.promise.catch(() => {});
        startedAny = true;
      }
    }

    return startedAny;
  }

  function pump() {
    pumpScheduled = false;
    if (closed) return;

    const active = activeFileId ? entries.get(activeFileId) : null;
    // A completed piece schedules the pump before the reader can request the next
    // one. Reserve the link for the full demuxer range, including its middle pieces.
    if (active?.demandReads) {
      wakeReads(active);
      return;
    }
    if (active && !active.isOrigin && !active.cacheHandle?.complete) {
      pumpEntry(active, 1);
    }

    if (!canPreloadUpcoming()) return;

    // Preload at most ONE upcoming queued file at a time.
    for (const fileId of queueOrder) {
      if (!fileId || fileId === activeFileId) continue;
      const entry = entries.get(fileId);
      if (!entry || entry.isOrigin || entry.cacheHandle?.complete || entry.status === 'revoked') continue;
      if (listConnectedSources(entry).length === 0) continue;
      pumpEntry(entry, 2);
      break;
    }
  }

  function schedulePump() {
    if (closed || pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(pump);
  }

  function createReader(fileId) {
    const entry = entries.get(fileId);
    if (!entry || entry.isOrigin) return null;
    if (entry.reader) return entry.reader;
    const reader = {
      fileId,
      peerPieceBytes: pieceSize,
      get size() {
        return entry.size;
      },
      get complete() {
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
        const generation = entry.readGeneration;
        if (!entry.cacheHandle?.complete && !entry.metaVerified) {
          await ensureMeta(entry);
        }
        const total = entry.size;
        if (start >= total || end <= start) return new Uint8Array(0);
        const clampedStart = Math.max(0, Math.floor(start));
        const clampedEnd = Math.min(total, Math.floor(end));
        if (clampedEnd <= clampedStart) return new Uint8Array(0);

        const firstBlock = Math.floor(clampedStart / pieceSize);
        const lastBlock = Math.floor((clampedEnd - 1) / pieceSize);

        const jumped = Math.abs(firstBlock - entry.anchorBlock) > 8;
        entry.anchorBlock = lastBlock;
        entry.cacheHandle?.setAnchorBlock(lastBlock);
        if (jumped) {
          for (const [bIdx, tasks] of entry.inflightBlocks) {
            if (bIdx < firstBlock || bIdx > lastBlock) {
              for (const task of tasks) {
                if (task.priority >= 1 && !task.controller.signal.aborted) task.controller.abort();
              }
            }
          }
        }
        cancelNonDemandInflight(fileId, 2);

        const parts = [];
        let bytesRead = 0;
        entry.demandReads++;
        try {
          for (let b = firstBlock; b <= lastBlock; b++) {
            const blockData = await readDemandBlock(entry, b, generation);
            const bStart = b * pieceSize;
            const relStart = Math.max(0, clampedStart - bStart);
            const relEnd = Math.min(blockData.byteLength, clampedEnd - bStart);
            if (relEnd > relStart) {
              parts.push(blockData.subarray(relStart, relEnd));
              bytesRead += relEnd - relStart;
            }
          }
        } finally {
          entry.demandReads--;
          schedulePump();
        }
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
      abort() {
        cancelReads(entry);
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

    if (entry.isOrigin) {
      let peerUploadBps = 0;
      let totalUploaded = 0;
      for (const peerRec of peers.values()) {
        const st = peerRec.peer.getStats?.();
        const sr = st?.shareRates?.get(entry.shareId);
        if (sr?.uploadBps) peerUploadBps += sr.uploadBps;
        totalUploaded += st?.bytesSent || 0;
      }
      return {
        fileId: entry.fileId,
        shareId: entry.shareId,
        senderPeerId: entry.originPeerId,
        senderName: entry.originName,
        originOnline: true,
        isOrigin: true,
        swarmEnabled: entry.swarmEnabled,
        totalBytes: entry.size,
        cachedBytes: entry.size,
        percent: 100,
        downloadBps: 0,
        uploadBps: peerUploadBps,
        cachedRanges: entry.size > 0 ? [[0, entry.size]] : [],
        status: entry.status === 'revoked' ? 'revoked' : 'sharing',
        complete: true,
        activeSourceCount: 0,
        connectedSourceCount: 0,
        contributingPeerCount: 0,
        collectivelyComplete: true,
        missingPieceCount: 0,
        originBytesReceived: 0,
        peerBytesReceived: 0,
        bytesUploaded: totalUploaded,
        duplicateBytes: 0,
        verifiedPieces: entry.pieceCount,
        corruptPiecesRejected: 0,
        hashedPages: entry.originHasher?.hashedPageCount || 0,
        totalHashPages: entry.originHasher?.pageCount || 0,
        error: entry.error || '',
        failureCode: '',
        failureStage: '',
        retryable: false,
        retryAttempt: 0,
        maxRetries: 0,
        nextRetryAt: 0,
      };
    }

    const cachedBytes = entry.cacheHandle?.uniqueBytes || 0;
    const totalBytes = entry.size || 0;
    const complete = Boolean(entry.cacheHandle?.complete);
    const percent = totalBytes > 0 ? Math.min(100, (cachedBytes / totalBytes) * 100) : 0;

    let peerDownBps = 0;
    let peerUpBps = 0;
    let activeSources = 0;
    let contributingPeers = 0;
    const connectedSources = listConnectedSources(entry);
    for (const s of connectedSources) {
      if (!s.isOrigin) contributingPeers++;
      const st = s.peerRec.peer.getStats?.();
      const sr = st?.shareRates?.get(entry.shareId);
      if (sr?.downloadBps > 0) peerDownBps += sr.downloadBps;
      if (sr?.uploadBps > 0) peerUpBps += sr.uploadBps;
      if (sr?.downloadBps > 0 || s.peerRec.inflight > 0 || s.ps?.lastActiveAt > performance.now() - 4000) {
        activeSources++;
      }
    }
    // Also count upload rates to peers that are currently downloading from us.
    for (const peerRec of peers.values()) {
      if (!peerRec.peer?.isOpen) continue;
      if (connectedSources.some(s => s.peerRec === peerRec)) continue;
      const st = peerRec.peer.getStats?.();
      const sr = st?.shareRates?.get(entry.shareId);
      if (sr?.uploadBps > 0) peerUpBps += sr.uploadBps;
    }

    const downloadBps = complete ? 0 : Math.max(peerDownBps, entry.downloadMeter.bytesPerSecond());
    const uploadBps = contributeEnabled ? Math.max(peerUpBps, entry.uploadMeter.bytesPerSecond()) : 0;
    const missingPieceCount = complete ? 0 : computeCollectivelyMissing(entry);
    const collectivelyComplete = entry.pieceCount > 0 && missingPieceCount === 0;
    const anySourceHasNeeded =
      !complete &&
      connectedSources.some(s => {
        if (s.isOrigin || s.ps?.all) return true;
        for (let b = 0; b < entry.pieceCount; b++) {
          if (!entry.verifiedBits.has(b) && s.ps.bitfield.has(b)) return true;
        }
        return false;
      });
    const anyConnecting =
      connectingPeerIds.size > 0 || [...peers.values()].some(p => !p.peer.isOpen && !p.peer.isClosed);

    let status = entry.status;
    if (complete) {
      status = 'complete';
    } else if (status === 'revoked') {
      // keep revoked
    } else if (entry.inflightBlocks.size > 0 || entry.metaPromise) {
      status = entry.fileId === activeFileId ? 'downloading' : 'preloading';
    } else if (anySourceHasNeeded) {
      status = entry.fileId === activeFileId ? 'downloading' : 'waiting';
    } else if (status === 'failed' || (status === 'reconnecting' && entry.originOnline)) {
      // preserve terminal failure or active backoff when no healthy peer has needed pieces
    } else if (anyConnecting) {
      status = 'connecting';
    } else if (!entry.originOnline) {
      status = cachedBytes > 0 || connectedSources.length > 0 ? 'waiting-missing' : 'waiting-source';
    } else if (connectedSources.length === 0) {
      status = entry.shareId ? 'waiting' : 'waiting-source';
    } else {
      status = 'waiting';
    }

    return {
      fileId: entry.fileId,
      shareId: entry.shareId,
      senderPeerId: entry.originPeerId,
      senderName: entry.originName,
      originOnline: entry.originOnline,
      isOrigin: false,
      swarmEnabled: entry.swarmEnabled,
      totalBytes,
      cachedBytes,
      percent,
      downloadBps,
      uploadBps,
      cachedRanges: entry.cacheHandle ? entry.cacheHandle.getCachedRanges() : [],
      status,
      complete,
      activeSourceCount: activeSources || (anySourceHasNeeded ? connectedSources.length : 0),
      connectedSourceCount: connectedSources.length,
      contributingPeerCount: contributingPeers,
      collectivelyComplete,
      missingPieceCount,
      originBytesReceived: entry.originBytesReceived,
      peerBytesReceived: entry.peerBytesReceived,
      bytesUploaded: entry.bytesUploaded,
      duplicateBytes: entry.duplicateBytes,
      verifiedPieces: entry.verifiedPieces,
      corruptPiecesRejected: entry.corruptPiecesRejected,
      error: entry.error || '',
      failureCode: entry.failureCode || '',
      failureStage: entry.failureStage || '',
      retryable: Boolean(entry.retryable),
      retryAttempt: entry.retryAttempt || 0,
      maxRetries: entry.maxRetries || 0,
      nextRetryAt: entry.nextRetryAt || 0,
    };
  }

  function registerOriginShare({ fileId, shareId, file, signer, originPeerId = '', originName = '', contentTag = '' }) {
    if (!fileId || !shareId || !file || !signer) return null;
    const prev = entries.get(fileId);
    if (prev && prev.isOrigin && prev.shareId === shareId && prev.localFile === file) {
      if (originPeerId) prev.originPeerId = originPeerId;
      if (originName) prev.originName = originName;
      syncOutgoingShares();
      return prev;
    }
    if (prev?.originHasher) prev.originHasher.stop();
    if (prev?.unsubEvict) prev.unsubEvict();

    const size = Number(file.size) || 0;
    const pieceCount = totalPieceCount(size, pieceSize);
    const hasher = createProgressiveOriginHasher({ file, shareId, signer, pieceSize });
    const verifiedBits = createPieceBitfield(pieceCount);
    verifiedBits.fillAll();

    const entry = {
      fileId,
      cacheKey: cacheKeyFor(fileId),
      shareId,
      originPeerId: originPeerId || localPeerId,
      originName,
      originKey: signer.originKey,
      originOnline: true,
      swarmEnabled: true,
      isOrigin: true,
      localFile: file,
      originHasher: hasher,
      verifier: null,
      size,
      pieceCount,
      contentTag: contentTag || shareId,
      metaVerified: true,
      metaPromise: null,
      cacheHandle: null,
      unsubEvict: null,
      verifiedBits,
      hashPagePromises: new Map(),
      inflightBlocks: new Map(),
      anchorBlock: 0,
      createdAt: performance.now(),
      downloadMeter: createRateMeter(),
      uploadMeter: createRateMeter(),
      originBytesReceived: 0,
      peerBytesReceived: 0,
      bytesUploaded: 0,
      duplicateBytes: 0,
      verifiedPieces: pieceCount,
      corruptPiecesRejected: 0,
      pendingHaves: [],
      haveTimer: null,
      status: 'sharing',
      error: '',
      failureCode: '',
      failureStage: '',
      retryable: false,
      retryAttempt: 0,
      maxRetries: 0,
      nextRetryAt: 0,
      reader: null,
    };
    entries.set(fileId, entry);
    syncOutgoingShares();
    for (const peerRec of peers.values()) {
      sendBitfieldToPeer(peerRec, entry);
    }
    notify();
    return entry;
  }

  function unregisterOriginShare(fileId) {
    const entry = entries.get(fileId);
    if (!entry || !entry.isOrigin) return;
    entry.originHasher?.stop();
    const sid = entry.shareId;
    entries.delete(fileId);
    syncOutgoingShares();
    for (const peerRec of peers.values()) {
      peerRec.peer.cancelQueuedUploads?.(sid);
    }
    notify();
  }

  function registerShare({
    fileId,
    shareId,
    senderPeerId = '',
    originPeerId = '',
    senderName = '',
    originName = '',
    originKey = '',
    originOnline,
    size = 0,
    resetFailure = false,
  }) {
    if (!fileId) return null;
    const effOriginPeer = String(originPeerId || senderPeerId || '');
    const effOriginName = String(originName || senderName || '');
    const effOriginOnline = originOnline !== undefined ? Boolean(originOnline) : Boolean(effOriginPeer);

    const prev = entries.get(fileId);
    if (prev?.isOrigin) {
      // Never overwrite our own active original share with a receiver entry.
      return null;
    }

    const prevShareId = prev?.shareId || '';
    const prevOriginPeer = prev?.originPeerId || '';
    const prevOriginKey = prev?.originKey || '';
    const shareChanged = Boolean(prev && shareId && shareId !== prevShareId);
    const originKeyChanged = Boolean(prev && originKey && prevOriginKey && originKey !== prevOriginKey);
    const originReconnected = Boolean(prev && effOriginPeer && effOriginPeer !== prevOriginPeer);
    const sessionChanged = !prev || shareChanged || originKeyChanged || originReconnected;

    const entry = ensureEntry({
      fileId,
      shareId,
      originPeerId: effOriginPeer,
      originName: effOriginName,
      originKey,
      originOnline: effOriginOnline,
      size,
    });

    if (shareChanged || originKeyChanged) {
      cancelReads(entry);
      // New share grant or different key -> abort inflight and reset verifier/bits so
      // bytes from different cuts/encodes are NEVER mixed.
      for (const tasks of entry.inflightBlocks.values()) {
        for (const task of tasks) {
          if (!task.controller.signal.aborted) task.controller.abort();
        }
      }
      entry.inflightBlocks.clear();
      entry.hashPagePromises.clear();
      entry.metaPromise = null;
      entry.metaVerified = false;
      entry.verifier = null;
      entry.verifiedBits.clearAll();
      entry.cacheHandle = null;
      entry.unsubEvict?.();
      entry.unsubEvict = null;
      entry.contentTag = originKey ? String(shareId || '') : '';
    }

    entry.shareId = String(shareId || entry.shareId);
    entry.originPeerId = effOriginPeer;
    entry.originOnline = effOriginOnline;
    if (effOriginName) entry.originName = effOriginName;
    if (originKey) {
      entry.originKey = originKey;
      entry.swarmEnabled = true;
    }
    const cleanSize = Math.max(0, Math.floor(Number(size) || 0));
    if (cleanSize > 0 && entry.size !== cleanSize) {
      entry.size = cleanSize;
      entry.pieceCount = totalPieceCount(cleanSize, pieceSize);
      entry.verifiedBits.resize(entry.pieceCount);
    }
    if (entry.swarmEnabled && entry.size > 0 && entry.originKey && !entry.verifier) {
      entry.verifier = createOriginVerifier({
        shareId: entry.shareId,
        fileSize: entry.size,
        originKey: entry.originKey,
        pieceSize,
      });
    }
    if (entry.size > 0 && !entry.cacheHandle) {
      openEntryCache(entry, entry.size, entry.contentTag);
    }
    reconcilePeerBitfieldsForEntry(entry);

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
      // Ordinary room snapshots with the same (shareId, originPeerId) must NEVER clear
      // a terminal failure. Only explicit Retry (`resetFailure: true`) or a genuinely new
      // sharing session / sender connection resets it.
      if (resetFailure || sessionChanged) {
        entry.status = 'waiting';
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        entry.retryable = false;
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
        if (shareChanged || originKeyChanged) entry.metaVerified = false;
        changed = true;
      }
    } else if (entry.status === 'reconnecting') {
      if (resetFailure || sessionChanged || !effOriginOnline) {
        entry.status = !effOriginOnline
          ? (entry.cacheHandle?.uniqueBytes || 0) > 0
            ? 'waiting-missing'
            : 'waiting-source'
          : 'waiting';
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        entry.retryable = false;
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
        changed = true;
      }
    } else if (
      entry.status === 'waiting-missing' ||
      entry.status === 'waiting-source' ||
      entry.status === 'sender-unavailable'
    ) {
      if (effOriginOnline || listConnectedSources(entry).length > 0) {
        entry.status = 'waiting';
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        changed = true;
      }
    }

    syncOutgoingShares();
    if (entry.status !== 'failed' && entry.status !== 'revoked' && entry.status !== 'reconnecting') {
      schedulePump();
    }
    if (changed) notify();
    return createReader(fileId);
  }

  function attachPeer(peerId, peer) {
    if (!peerId || !peer) return;
    let peerRec = peers.get(peerId);
    if (!peerRec) {
      peerRec = {
        peerId,
        peer,
        inflight: 0,
        rateMeter: createRateMeter(),
        remoteShares: new Map(),
      };
      peers.set(peerId, peerRec);
    } else {
      const samePeer = peerRec.peer === peer;
      peerRec.peer = peer;
      if (!samePeer) peerRec.inflight = 0;
    }

    syncOutgoingShares(peer);
    for (const entry of entries.values()) {
      if (entry.status === 'revoked') continue;
      if (isPeerOriginFor(entry, peerId)) {
        if (peer.isOpen) endReconnect(entry);
        const ps = ensurePeerShare(peerRec, entry.shareId, entry.pieceCount);
        ps.all = true;
        ps.uploading = true;
        if (entry.pieceCount > 0) ps.bitfield.fillAll();
        if (!entry.isOrigin && !entry.cacheHandle?.complete) {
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
      if (peer.isOpen) {
        sendBitfieldToPeer(peerRec, entry);
      }
    }
    schedulePump();
    notify();
  }

  function detachPeer(
    peerId,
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
    peers.delete(peerId);
    for (const entry of entries.values()) {
      if (entry.isOrigin) continue;
      // Abort only inflight tasks belonging to the departed peer; healthy peers keep running!
      for (const tasks of entry.inflightBlocks.values()) {
        for (const task of tasks) {
          if (task.peerId === peerId && !task.controller.signal.aborted) {
            task.controller.abort();
          }
        }
      }
      if (!isPeerOriginFor(entry, peerId)) continue;
      entry.metaPromise = null;
      if (keepComplete && entry.cacheHandle?.complete) {
        entry.status = 'complete';
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        continue;
      }
      // If other connected swarm peers still hold needed pieces, stay healthy and continue!
      const remainingSources = listConnectedSources(entry);
      if (remainingSources.length > 0 && !failed) {
        entry.error = '';
        entry.failureCode = '';
        entry.failureStage = '';
        entry.status = entry.fileId === activeFileId ? 'downloading' : 'waiting';
        continue;
      }
      if (failed) {
        entry.status = 'failed';
        entry.error = reason || '';
        entry.failureCode = code || '';
        entry.failureStage = stage || '';
        entry.retryable = Boolean(retryable);
        entry.retryAttempt = 0;
        entry.maxRetries = 0;
        entry.nextRetryAt = 0;
      } else if (retrying) {
        entry.status = 'reconnecting';
        entry.error = reason || '';
        entry.failureCode = code || '';
        entry.failureStage = stage || '';
        entry.retryable = Boolean(retryable);
        entry.retryAttempt = attempt;
        entry.maxRetries = maxRetries;
        entry.nextRetryAt = nextRetryAt;
      } else if (!entry.originOnline) {
        entry.status = (entry.cacheHandle?.uniqueBytes || 0) > 0 ? 'waiting-missing' : 'waiting-source';
        entry.error = '';
      } else {
        entry.status = 'waiting-source';
        entry.error = reason || '';
      }
    }
    schedulePump();
    notify();
  }

  function setContributeEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === contributeEnabled) return;
    contributeEnabled = next;
    syncOutgoingShares();
    if (!contributeEnabled) {
      for (const peerRec of peers.values()) {
        peerRec.peer.cancelQueuedUploads?.();
      }
      for (const entry of entries.values()) {
        if (entry.isOrigin || !entry.swarmEnabled || !entry.shareId || entry.status === 'revoked') continue;
        broadcastControl({ t: 'up', s: entry.shareId, on: false });
      }
    } else {
      for (const entry of entries.values()) {
        if (entry.isOrigin || !entry.swarmEnabled || !entry.shareId || entry.status === 'revoked') continue;
        for (const peerRec of peers.values()) {
          sendBitfieldToPeer(peerRec, entry);
        }
      }
    }
    notify();
  }

  function setRoomPeers({ localPeerId: nextLocal, contributorIds = [], connectingIds = [] } = {}) {
    if (nextLocal !== undefined) localPeerId = String(nextLocal || '');
    roomContributorIds = new Set(contributorIds || []);
    connectingPeerIds = new Set(connectingIds || []);
    schedulePump();
  }

  // A disconnected receiver can miss file.revoked. Match the grant, even when
  // its origin is offline, and invalidate old readers before registering replacements.
  function reconcileIncomingShares(grants) {
    const revoked = [];
    for (const [fileId, entry] of entries) {
      if (entry.isOrigin || !entry.shareId || grants.get(fileId)?.id === entry.shareId) continue;
      revoked.push(fileId);
      void revokeShare(fileId, entry.shareId);
    }
    return revoked;
  }

  async function revokeShare(fileId, shareId = '') {
    const entry = entries.get(fileId);
    if (!entry) return;
    if (shareId && entry.shareId && entry.shareId !== shareId) return;
    const oldShareId = entry.shareId;
    endReconnect(entry);
    entries.delete(fileId);
    if (entry.haveTimer) clearTimeout(entry.haveTimer);
    if (entry.tailRescueTimer) clearTimeout(entry.tailRescueTimer);
    entry.originHasher?.stop();
    entry.unsubEvict?.();
    for (const tasks of entry.inflightBlocks.values()) {
      for (const task of tasks) {
        if (!task.controller.signal.aborted) task.controller.abort();
      }
    }
    entry.inflightBlocks.clear();
    entry.hashPagePromises.clear();
    entry.metaPromise = null;
    entry.shareId = '';
    entry.status = 'revoked';
    entry.error = 'Sharing stopped.';
    entry.cacheHandle = null;
    entry.metaVerified = false;
    entry.reader = null;
    syncOutgoingShares();
    for (const peerRec of peers.values()) {
      peerRec.peer.cancelQueuedUploads?.(oldShareId);
      peerRec.remoteShares.delete(oldShareId);
    }
    if (!entry.isOrigin) {
      await cache.deleteFile(entry.cacheKey);
    }
    notify();
  }

  async function clearCache(fileId) {
    const entry = entries.get(fileId);
    if (!entry || entry.isOrigin) return;
    cancelReads(entry);
    for (const tasks of entry.inflightBlocks.values()) {
      for (const task of tasks) {
        if (!task.controller.signal.aborted) task.controller.abort();
      }
    }
    entry.inflightBlocks.clear();
    entry.verifiedBits.clearAll();
    entry.cacheHandle = null;
    entry.unsubEvict?.();
    entry.unsubEvict = null;
    await cache.deleteFile(entry.cacheKey);
    if (entry.shareId && entry.swarmEnabled && entry.status !== 'revoked') {
      broadcastControl({ t: 'bf', s: entry.shareId, empty: true, n: entry.pieceCount, up: false });
    }
    syncOutgoingShares();
    for (const peerRec of peers.values()) {
      peerRec.peer.cancelQueuedUploads?.(entry.shareId);
    }
    notify();
  }

  async function removeFile(fileId) {
    const entry = entries.get(fileId);
    if (!entry) return;
    endReconnect(entry);
    const oldShareId = entry.shareId;
    if (entry.haveTimer) clearTimeout(entry.haveTimer);
    if (entry.tailRescueTimer) clearTimeout(entry.tailRescueTimer);
    entry.originHasher?.stop();
    entry.unsubEvict?.();
    for (const tasks of entry.inflightBlocks.values()) {
      for (const task of tasks) {
        if (!task.controller.signal.aborted) task.controller.abort();
      }
    }
    entry.inflightBlocks.clear();
    entry.hashPagePromises.clear();
    entries.delete(fileId);
    if (!entry.isOrigin && oldShareId && entry.swarmEnabled && entry.status !== 'revoked') {
      broadcastControl({ t: 'bf', s: oldShareId, empty: true, n: entry.pieceCount, up: false });
    }
    syncOutgoingShares();
    for (const peerRec of peers.values()) {
      peerRec.peer.cancelQueuedUploads?.(oldShareId);
      peerRec.remoteShares.delete(oldShareId);
    }
    if (!entry.isOrigin) {
      await cache.deleteFile(entry.cacheKey);
    }
    notify();
  }

  async function pruneFiles(keepFileIds) {
    const keep = keepFileIds instanceof Set ? keepFileIds : new Set(keepFileIds || []);
    for (const fileId of [...entries.keys()]) {
      if (!keep.has(fileId)) await removeFile(fileId);
    }
  }

  async function clearAll() {
    for (const fileId of [...entries.keys()]) {
      const entry = entries.get(fileId);
      if (entry && !entry.isOrigin) {
        await removeFile(fileId);
      }
    }
    await cache.clear();
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const entry of entries.values()) {
      endReconnect(entry);
      if (entry.haveTimer) clearTimeout(entry.haveTimer);
      if (entry.tailRescueTimer) clearTimeout(entry.tailRescueTimer);
      entry.originHasher?.stop();
      entry.unsubEvict?.();
      for (const tasks of entry.inflightBlocks.values()) {
        for (const task of tasks) {
          if (!task.controller.signal.aborted) task.controller.abort();
        }
      }
      entry.inflightBlocks.clear();
    }
    entries.clear();
    peers.clear();
    await cache.clear();
    await cache.close();
  }

  return {
    get preloadEnabled() {
      return preloadEnabled;
    },
    get contributeEnabled() {
      return contributeEnabled;
    },
    setPreloadEnabled(enabled) {
      preloadEnabled = Boolean(enabled);
      if (!preloadEnabled) cancelNonDemandInflight('', 2);
      else schedulePump();
      notify();
    },
    setContributeEnabled,
    setRoomPeers,
    onRoomConnectionLost,
    setActiveFile(fileId) {
      if (activeFileId !== fileId) endReconnect(entries.get(activeFileId));
      activeFileId = fileId || null;
      syncCachePriority();
      cancelNonDemandInflight(activeFileId || '', 2);
      schedulePump();
      notify();
    },
    setQueueOrder(fileIds) {
      queueOrder = Array.isArray(fileIds) ? fileIds.filter(Boolean) : [];
      syncCachePriority();
      schedulePump();
    },
    setActiveBufferAhead(seconds) {
      const next = Math.max(0, Number(seconds) || 0);
      const prev = activeBufferedAheadSec;
      activeBufferedAheadSec = next;
      if (prev < preloadBufferThresholdSec && next >= preloadBufferThresholdSec) {
        schedulePump();
      }
    },
    setActiveBufferedAhead(seconds) {
      const next = Math.max(0, Number(seconds) || 0);
      const prev = activeBufferedAheadSec;
      activeBufferedAheadSec = next;
      if (prev < preloadBufferThresholdSec && next >= preloadBufferThresholdSec) {
        schedulePump();
      }
    },
    registerOriginShare,
    unregisterOriginShare,
    registerShare,
    attachPeer,
    detachPeer,
    handlePeerControl,
    hasFile: fileId => entries.has(fileId),
    getReader: fileId => createReader(fileId),
    hasCompleteCache: fileId => Boolean(entries.get(fileId)?.cacheHandle?.complete),
    getFileStats,
    getAllStats() {
      const map = new Map();
      for (const fileId of entries.keys()) {
        map.set(fileId, getFileStats(fileId));
      }
      return map;
    },
    getPeerSummary(peerId) {
      const peerRec = peers.get(peerId);
      if (!peerRec) return null;
      const st = peerRec.peer.getStats?.() || {};
      return {
        peerId,
        open: Boolean(peerRec.peer.isOpen),
        uploadBps: st.uploadBps || 0,
        downloadBps: st.downloadBps || 0,
        bytesSent: st.bytesSent || 0,
        bytesReceived: st.bytesReceived || 0,
      };
    },
    reconcileIncomingShares,
    revokeShare,
    clearCache,
    removeFile,
    pruneFiles,
    clearAll,
    close,
  };
}
