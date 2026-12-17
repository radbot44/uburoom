// Bounded temporary block cache for direct peer-to-peer file transfers.
// Keeps hot blocks in RAM (LRU) and spills to origin-private IndexedDB so
// multi-gigabyte files never fill memory or touch the user's Downloads folder.
// Entries are strictly scoped to a room session + file key, never inferred from
// names or durations, and cleaned up on room leave or stale-session sweep.

export const DIRECT_BLOCK_BYTES = 256 * 1024;
const DEFAULT_MAX_MEMORY_BYTES = 48 * 1024 * 1024;
const DEFAULT_MAX_DISK_BYTES = 512 * 1024 * 1024;
// Blocks this close to the playhead are the last evicted.
const PROTECTED_WINDOW_BYTES = 4 * 1024 * 1024;
const MIN_DISK_BYTES = 64 * 1024 * 1024;
const MAX_AUTO_DISK_BYTES = 1536 * 1024 * 1024;
const DEFAULT_STALE_MS = 10 * 60 * 1000;
const TOUCH_INTERVAL_MS = 30 * 1000;
const DB_NAME = 'uburoom-direct-cache-v1';
const DB_VERSION = 1;
const STORE_BLOCKS = 'blocks';
const STORE_SESSIONS = 'sessions';

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed.'));
  });
}

function idbTransactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

function isQuotaError(err) {
  if (!err) return false;
  return (
    err.name === 'QuotaExceededError' ||
    err.code === 22 ||
    err.code === 1014 ||
    /quota/i.test(String(err.message || ''))
  );
}

/**
 * Create a temporary disk-backed block store using IndexedDB.
 * Returns null if IndexedDB is unavailable or blocked (e.g. Node or private mode).
 * @param {{ dbName?: string, indexedDB?: IDBFactory }} [options]
 */
export async function openIndexedDbBlockStore({ dbName = DB_NAME, indexedDB: idb = globalThis.indexedDB } = {}) {
  if (!idb || typeof idb.open !== 'function') return null;
  let db;
  try {
    const req = idb.open(dbName, DB_VERSION);
    req.onupgradeneeded = () => {
      const target = req.result;
      if (!target.objectStoreNames.contains(STORE_BLOCKS)) {
        target.createObjectStore(STORE_BLOCKS);
      }
      if (!target.objectStoreNames.contains(STORE_SESSIONS)) {
        target.createObjectStore(STORE_SESSIONS, { keyPath: 'sessionId' });
      }
    };
    db = await idbRequest(req);
  } catch {
    return null;
  }

  let closed = false;
  db.onversionchange = () => {
    closed = true;
    try {
      db.close();
    } catch {}
  };

  async function putBlock(sessionId, fileKey, blockIdx, bytes) {
    if (closed) throw new Error('Cache store closed.');
    const tx = db.transaction(STORE_BLOCKS, 'readwrite');
    tx.objectStore(STORE_BLOCKS).put(bytes, [sessionId, fileKey, blockIdx]);
    await idbTransactionDone(tx);
  }

  async function getBlock(sessionId, fileKey, blockIdx) {
    if (closed) return null;
    const tx = db.transaction(STORE_BLOCKS, 'readonly');
    const val = await idbRequest(tx.objectStore(STORE_BLOCKS).get([sessionId, fileKey, blockIdx]));
    if (!val) return null;
    if (val instanceof Uint8Array) return val;
    if (val instanceof ArrayBuffer) return new Uint8Array(val);
    if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    return null;
  }

  async function deleteBlock(sessionId, fileKey, blockIdx) {
    if (closed) return;
    const tx = db.transaction(STORE_BLOCKS, 'readwrite');
    tx.objectStore(STORE_BLOCKS).delete([sessionId, fileKey, blockIdx]);
    await idbTransactionDone(tx).catch(() => {});
  }

  async function deleteFile(sessionId, fileKey) {
    if (closed) return;
    const tx = db.transaction(STORE_BLOCKS, 'readwrite');
    const range = globalThis.IDBKeyRange.bound([sessionId, fileKey, 0], [sessionId, fileKey, Number.MAX_SAFE_INTEGER]);
    tx.objectStore(STORE_BLOCKS).delete(range);
    await idbTransactionDone(tx).catch(() => {});
  }

  async function deleteSession(sessionId) {
    if (closed) return;
    const tx = db.transaction([STORE_BLOCKS, STORE_SESSIONS], 'readwrite');
    const range = globalThis.IDBKeyRange.bound([sessionId, '', 0], [sessionId, '\uffff', Number.MAX_SAFE_INTEGER]);
    tx.objectStore(STORE_BLOCKS).delete(range);
    tx.objectStore(STORE_SESSIONS).delete(sessionId);
    await idbTransactionDone(tx).catch(() => {});
  }

  async function touchSession(sessionId, roomId, now = Date.now()) {
    if (closed) return;
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    tx.objectStore(STORE_SESSIONS).put({ sessionId, roomId, touchedAt: now });
    await idbTransactionDone(tx).catch(() => {});
  }

  async function sweepStaleSessions(activeSessionId, staleMs = DEFAULT_STALE_MS, now = Date.now()) {
    if (closed) return 0;
    let removed = 0;
    try {
      const tx = db.transaction(STORE_SESSIONS, 'readonly');
      const all = (await idbRequest(tx.objectStore(STORE_SESSIONS).getAll())) || [];
      for (const rec of all) {
        if (!rec?.sessionId || rec.sessionId === activeSessionId) continue;
        if (!Number.isFinite(rec.touchedAt) || now - rec.touchedAt > staleMs) {
          await deleteSession(rec.sessionId);
          removed++;
        }
      }
    } catch {}
    return removed;
  }

  function close() {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {}
  }

  return {
    putBlock,
    getBlock,
    deleteBlock,
    deleteFile,
    deleteSession,
    touchSession,
    sweepStaleSessions,
    close,
  };
}

/**
 * In-memory block cache for a single room session, backed by an optional disk
 * store (IndexedDB in browsers, injectable mock store in tests).
 *
 * Tracks exact unique bytes currently retained per file using a presence bitset,
 * enforces both RAM and disk budgets with priority-aware eviction, and supports
 * protecting hot blocks around active playback from eviction.
 *
 * @param {{
 *   sessionId?: string,
 *   roomId?: string,
 *   blockSize?: number,
 *   maxMemoryBytes?: number,
 *   maxDiskBytes?: number,
 *   diskStore?: any,
 *   estimateStorage?: () => Promise<{ quota?: number, usage?: number } | null>,
 *   staleMs?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createDirectCache(options = {}) {
  const sessionId = options.sessionId || globalThis.crypto?.randomUUID?.() || `s-${Date.now()}-${Math.random()}`;
  const roomId = String(options.roomId || '');
  const blockSize = Math.max(16 * 1024, Math.floor(Number(options.blockSize) || DIRECT_BLOCK_BYTES));
  const maxMemoryBytes = Math.max(
    blockSize * 4,
    Math.floor(Number(options.maxMemoryBytes) || DEFAULT_MAX_MEMORY_BYTES),
  );
  let maxDiskBytes =
    options.maxDiskBytes !== undefined
      ? Math.max(0, Math.floor(Number(options.maxDiskBytes) || 0))
      : DEFAULT_MAX_DISK_BYTES;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_STALE_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const estimateStorage =
    typeof options.estimateStorage === 'function'
      ? options.estimateStorage
      : () => globalThis.navigator?.storage?.estimate?.().catch(() => null) ?? Promise.resolve(null);

  let diskStore = options.diskStore === undefined ? undefined : options.diskStore;
  let diskDisabled = diskStore === null || maxDiskBytes === 0;
  let diskInitPromise = null;
  let closed = false;
  let touchTimer = null;

  /** @type {Map<string, FileCacheEntry>} */
  const files = new Map();
  // Global RAM LRU: key = `${fileKey}\0${blockIdx}` -> { fileKey, blockIdx, bytes }
  /** @type {Map<string, { fileKey: string, blockIdx: number, bytes: Uint8Array }>} */
  const ramLru = new Map();
  let ramBytes = 0;
  let diskBytes = 0;
  // Ordered list of file keys from highest priority (index 0, active playback) to lowest.
  let priorityOrder = [];

  async function initDisk() {
    if (closed || diskDisabled) return null;
    if (diskStore) return diskStore;
    if (!diskInitPromise) {
      diskInitPromise = (async () => {
        if (options.maxDiskBytes === undefined) {
          const est = await estimateStorage().catch(() => null);
          if (est && Number.isFinite(est.quota) && est.quota > 0) {
            const avail = Math.max(0, est.quota - (Number(est.usage) || 0));
            const dynamicCap = Math.floor(avail * 0.4);
            maxDiskBytes = Math.max(MIN_DISK_BYTES, Math.min(MAX_AUTO_DISK_BYTES, dynamicCap));
            if (avail < MIN_DISK_BYTES) {
              maxDiskBytes = Math.max(0, Math.floor(avail * 0.5));
            }
          }
        }
        if (maxDiskBytes < blockSize) {
          diskDisabled = true;
          return null;
        }
        const store = await openIndexedDbBlockStore();
        if (closed) {
          store?.close();
          return null;
        }
        if (!store) {
          diskDisabled = true;
          return null;
        }
        diskStore = store;
        await store.touchSession(sessionId, roomId, now());
        void store.sweepStaleSessions(sessionId, staleMs, now());
        if (!touchTimer && typeof setInterval === 'function') {
          touchTimer = setInterval(() => {
            if (!closed && diskStore) void diskStore.touchSession(sessionId, roomId, now());
          }, TOUCH_INTERVAL_MS);
          touchTimer.unref?.();
        }
        return store;
      })();
    }
    return diskInitPromise;
  }

  function blockLength(fileSize, blockIdx) {
    const start = blockIdx * blockSize;
    if (start >= fileSize || blockIdx < 0) return 0;
    return Math.min(blockSize, fileSize - start);
  }

  function ramKey(fileKey, blockIdx) {
    return `${fileKey}\0${blockIdx}`;
  }

  function isProtectedBlock(entry, blockIdx) {
    // Always protect header blocks (first 1 MiB) and the window around the current demand playhead.
    const headerBlocks = Math.ceil((1024 * 1024) / blockSize);
    if (blockIdx < headerBlocks) return true;
    if (entry.anchorBlock >= 0) {
      const windowBlocks = Math.ceil(PROTECTED_WINDOW_BYTES / blockSize);
      if (Math.abs(blockIdx - entry.anchorBlock) <= windowBlocks) return true;
    }
    return false;
  }

  function evictRamToBudget(protectedFileKey = '', protectedBlockIdx = -1) {
    if (ramBytes <= maxMemoryBytes) return;
    // Prefer evicting blocks that are already safely persisted to disk; if disk is disabled,
    // evicting from RAM also removes the block from the file's retained set.
    for (let pass = 0; pass < 3 && ramBytes > maxMemoryBytes; pass++) {
      for (const [k, item] of ramLru) {
        if (ramBytes <= maxMemoryBytes) break;
        if (item.fileKey === protectedFileKey && item.blockIdx === protectedBlockIdx) continue;
        const entry = files.get(item.fileKey);
        if (!entry) {
          ramLru.delete(k);
          ramBytes -= item.bytes.byteLength;
          continue;
        }
        const onDisk = entry.diskPresent[item.blockIdx] === 1;
        // Pass 0: only evict blocks already backed on disk.
        // Pass 1: evict unbacked non-protected blocks (RAM-only fallback).
        // Pass 2: evict any remaining non-current block.
        if (pass === 0 && !onDisk) continue;
        if (pass === 1 && isProtectedBlock(entry, item.blockIdx)) continue;
        ramLru.delete(k);
        ramBytes -= item.bytes.byteLength;
        entry.ramPresent[item.blockIdx] = 0;
        if (!onDisk) {
          removePresentBit(entry, item.blockIdx);
        }
      }
    }
  }

  /** Counts a block just written to disk once, or takes it back if its file was dropped meanwhile. */
  async function countStored(store, entry, blockIdx) {
    if (closed) return;
    if (files.get(entry.key) !== entry) {
      // A file registered again under this key may have stored its own copy.
      if (!files.has(entry.key)) await store.deleteBlock(sessionId, entry.key, blockIdx).catch(() => {});
      return;
    }
    if (entry.diskPresent[blockIdx] === 1) return;
    entry.diskPresent[blockIdx] = 1;
    diskBytes += blockLength(entry.size, blockIdx);
  }

  function removePresentBit(entry, blockIdx) {
    if (entry.present[blockIdx] !== 1) return;
    entry.present[blockIdx] = 0;
    entry.uniqueBytes -= blockLength(entry.size, blockIdx);
    entry.presentCount--;
    entry.dirtyRanges = true;
    entry.notifyEvict([blockIdx]);
  }

  function priorityRank(fileKey) {
    const idx = priorityOrder.indexOf(fileKey);
    return idx >= 0 ? idx : priorityOrder.length + 10;
  }

  async function evictDiskBytes(neededBytes, excludeFileKey = '', excludeBlockIdx = -1) {
    if (!diskStore || diskDisabled) return 0;
    let freed = 0;
    // Build candidate files ordered from lowest priority to highest priority.
    const candidates = [...files.values()].sort((a, b) => priorityRank(b.key) - priorityRank(a.key));
    for (const entry of candidates) {
      if (freed >= neededBytes) break;
      const isExcludedFile = entry.key === excludeFileKey;
      // Never evict active playback file to make room for a lower-priority file.
      if (!isExcludedFile && priorityRank(entry.key) < priorityRank(excludeFileKey)) continue;
      const victimBlocks = [];
      for (let i = entry.blockCount - 1; i >= 0; i--) {
        if (entry.diskPresent[i] !== 1) continue;
        if (isExcludedFile && (i === excludeBlockIdx || isProtectedBlock(entry, i))) continue;
        victimBlocks.push(i);
      }
      // If active file, evict farthest from anchor first.
      if (isExcludedFile && entry.anchorBlock >= 0) {
        victimBlocks.sort((a, b) => Math.abs(b - entry.anchorBlock) - Math.abs(a - entry.anchorBlock));
      }
      for (const idx of victimBlocks) {
        if (freed >= neededBytes) break;
        const len = blockLength(entry.size, idx);
        entry.diskPresent[idx] = 0;
        diskBytes = Math.max(0, diskBytes - len);
        freed += len;
        if (entry.ramPresent[idx] !== 1) {
          removePresentBit(entry, idx);
        }
        await diskStore.deleteBlock(sessionId, entry.key, idx).catch(() => {});
      }
    }
    return freed;
  }

  function createFileEntry(fileKey, size, contentTag = '') {
    const totalSize = Math.max(0, Math.floor(Number(size) || 0));
    const blockCount = totalSize > 0 ? Math.ceil(totalSize / blockSize) : 0;
    const evictListeners = new Set();
    const entry = {
      key: fileKey,
      size: totalSize,
      contentTag: String(contentTag || ''),
      blockSize,
      blockCount,
      present: new Uint8Array(blockCount),
      ramPresent: new Uint8Array(blockCount),
      diskPresent: new Uint8Array(blockCount),
      uniqueBytes: 0,
      presentCount: 0,
      anchorBlock: 0,
      dirtyRanges: true,
      cachedRangesCache: [],
      evictListeners,
      notifyEvict(blocks) {
        for (const fn of evictListeners) {
          try {
            fn(blocks);
          } catch {}
        }
      },
    };
    files.set(fileKey, entry);
    return entry;
  }

  function getOrCreateFile(fileKey, size, contentTag = '') {
    const existing = files.get(fileKey);
    if (existing) {
      if (existing.size === size && (!contentTag || !existing.contentTag || existing.contentTag === contentTag)) {
        if (contentTag && !existing.contentTag) existing.contentTag = contentTag;
        return wrapFileHandle(existing);
      }
      // File size or content tag changed -> never mix bytes from a different file.
      void deleteFile(fileKey);
    }
    return wrapFileHandle(createFileEntry(fileKey, size, contentTag));
  }

  function computeRanges(entry) {
    if (!entry.dirtyRanges) return entry.cachedRangesCache;
    const out = [];
    let start = -1;
    for (let i = 0; i < entry.blockCount; i++) {
      if (entry.present[i] === 1) {
        if (start < 0) start = i * blockSize;
      } else if (start >= 0) {
        out.push([start, Math.min(entry.size, i * blockSize)]);
        start = -1;
      }
    }
    if (start >= 0) out.push([start, entry.size]);
    entry.cachedRangesCache = out;
    entry.dirtyRanges = false;
    return out;
  }

  function wrapFileHandle(entry) {
    return {
      key: entry.key,
      size: entry.size,
      blockSize,
      blockCount: entry.blockCount,
      get contentTag() {
        return entry.contentTag;
      },
      set contentTag(tag) {
        entry.contentTag = String(tag || '');
      },
      get uniqueBytes() {
        return entry.uniqueBytes;
      },
      get presentCount() {
        return entry.presentCount;
      },
      get complete() {
        return entry.size > 0 && entry.uniqueBytes === entry.size;
      },
      get percent() {
        return entry.size > 0 ? Math.min(100, (entry.uniqueBytes / entry.size) * 100) : 0;
      },
      exportPresence() {
        return entry.present.slice();
      },
      hasBlock(blockIdx) {
        return blockIdx >= 0 && blockIdx < entry.blockCount && entry.present[blockIdx] === 1;
      },
      hasByteRange(start, end) {
        if (entry.size <= 0 || end <= start) return false;
        const clampedStart = Math.max(0, start);
        const clampedEnd = Math.min(entry.size, end);
        if (clampedEnd <= clampedStart) return false;
        const first = Math.floor(clampedStart / blockSize);
        const last = Math.floor((clampedEnd - 1) / blockSize);
        for (let i = first; i <= last; i++) {
          if (entry.present[i] !== 1) return false;
        }
        return true;
      },
      hasChunk(chunkIdx, chunkBytes = 4 * 1024 * 1024) {
        if (!Number.isInteger(chunkIdx) || chunkIdx < 0 || entry.size <= 0) return false;
        const start = chunkIdx * chunkBytes;
        if (start >= entry.size) return false;
        return this.hasByteRange(start, Math.min(entry.size, start + chunkBytes));
      },
      getCachedRanges() {
        return computeRanges(entry).map(([a, b]) => [a, b]);
      },
      setAnchorBlock(blockIdx) {
        if (Number.isInteger(blockIdx) && blockIdx >= 0 && blockIdx < entry.blockCount) {
          entry.anchorBlock = blockIdx;
        }
      },
      onEvict(fn) {
        if (typeof fn !== 'function') return () => {};
        entry.evictListeners.add(fn);
        return () => entry.evictListeners.delete(fn);
      },
      /**
       * Find the next missing block starting at `startBlock`, optionally wrapping
       * around to `0` once `blockCount - 1` is reached.
       */
      nextMissingBlock(startBlock = 0, { wrap = true } = {}) {
        if (entry.presentCount >= entry.blockCount) return -1;
        const from = Math.max(0, Math.min(entry.blockCount - 1, Math.floor(startBlock)));
        for (let i = from; i < entry.blockCount; i++) {
          if (entry.present[i] === 0) return i;
        }
        if (wrap) {
          for (let i = 0; i < from; i++) {
            if (entry.present[i] === 0) return i;
          }
        }
        return -1;
      },
      /** How many contiguous bytes are cached starting from `startBlock`. */
      cachedAheadBytes(startBlock = entry.anchorBlock) {
        let total = 0;
        const from = Math.max(0, Math.floor(startBlock));
        for (let i = from; i < entry.blockCount; i++) {
          if (entry.present[i] !== 1) break;
          total += blockLength(entry.size, i);
        }
        return total;
      },
      async putBlock(blockIdx, bytes) {
        if (closed || files.get(entry.key) !== entry) return false;
        if (!Number.isInteger(blockIdx) || blockIdx < 0 || blockIdx >= entry.blockCount) return false;
        const expected = blockLength(entry.size, blockIdx);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== expected) return false;

        // Place in RAM LRU immediately so concurrent/immediate playback reads hit RAM.
        const rk = ramKey(entry.key, blockIdx);
        const existingRam = ramLru.get(rk);
        if (existingRam) {
          ramLru.delete(rk);
          ramBytes -= existingRam.bytes.byteLength;
        }
        const copy = bytes.slice();
        ramLru.set(rk, { fileKey: entry.key, blockIdx, bytes: copy });
        ramBytes += copy.byteLength;
        entry.ramPresent[blockIdx] = 1;

        if (entry.present[blockIdx] !== 1) {
          entry.present[blockIdx] = 1;
          entry.uniqueBytes += expected;
          entry.presentCount++;
          entry.dirtyRanges = true;
        }

        // Persist asynchronously to bounded disk store when available.
        const store = await initDisk();
        if (store && !closed && !diskDisabled && files.get(entry.key) === entry) {
          if (entry.diskPresent[blockIdx] !== 1) {
            if (diskBytes + expected > maxDiskBytes) {
              await evictDiskBytes(diskBytes + expected - maxDiskBytes, entry.key, blockIdx);
            }
            if (diskBytes + expected <= maxDiskBytes) {
              try {
                await store.putBlock(sessionId, entry.key, blockIdx, copy);
                await countStored(store, entry, blockIdx);
              } catch (err) {
                if (isQuotaError(err)) {
                  const freed = await evictDiskBytes(Math.max(expected * 8, 8 * 1024 * 1024), entry.key, blockIdx);
                  if (freed >= expected) {
                    try {
                      await store.putBlock(sessionId, entry.key, blockIdx, copy);
                      await countStored(store, entry, blockIdx);
                    } catch {
                      // Shrink effective disk cap so we stop thrashing quota.
                      maxDiskBytes = Math.max(0, diskBytes);
                    }
                  } else {
                    maxDiskBytes = Math.max(0, diskBytes);
                  }
                } else {
                  diskDisabled = true;
                }
              }
            }
          }
        }

        evictRamToBudget(entry.key, blockIdx);
        return true;
      },
      async getBlock(blockIdx) {
        if (closed || files.get(entry.key) !== entry) return null;
        if (!Number.isInteger(blockIdx) || blockIdx < 0 || blockIdx >= entry.blockCount) return null;
        if (entry.present[blockIdx] !== 1) return null;

        const rk = ramKey(entry.key, blockIdx);
        const ramHit = ramLru.get(rk);
        if (ramHit) {
          // Refresh LRU recency.
          ramLru.delete(rk);
          ramLru.set(rk, ramHit);
          return ramHit.bytes;
        }

        if (entry.diskPresent[blockIdx] === 1 && diskStore && !diskDisabled) {
          try {
            const diskHit = await diskStore.getBlock(sessionId, entry.key, blockIdx);
            // The file may have been dropped, or this block read, replaced or evicted, during that wait.
            if (closed || files.get(entry.key) !== entry) return null;
            const inRam = ramLru.get(rk);
            if (inRam) return inRam.bytes;
            if (entry.diskPresent[blockIdx] !== 1) return diskHit || null;
            if (diskHit && diskHit.byteLength === blockLength(entry.size, blockIdx)) {
              ramLru.set(rk, { fileKey: entry.key, blockIdx, bytes: diskHit });
              ramBytes += diskHit.byteLength;
              entry.ramPresent[blockIdx] = 1;
              evictRamToBudget(entry.key, blockIdx);
              return diskHit;
            }
          } catch {}
          if (closed || files.get(entry.key) !== entry) return null;
          // Missing/corrupt disk block -> truthfully clear presence so transport refetches it.
          if (entry.diskPresent[blockIdx] === 1) {
            entry.diskPresent[blockIdx] = 0;
            diskBytes = Math.max(0, diskBytes - blockLength(entry.size, blockIdx));
          }
          const inRam = ramLru.get(rk);
          if (inRam) return inRam.bytes;
        }

        removePresentBit(entry, blockIdx);
        return null;
      },
      canAcceptMoreBackgroundBytes(extraBytes = blockSize) {
        if (closed) return false;
        if (!diskDisabled && maxDiskBytes > 0) {
          return diskBytes + extraBytes <= maxDiskBytes;
        }
        // In RAM-only mode, leave headroom for active playback demand reads.
        return ramBytes + extraBytes <= Math.floor(maxMemoryBytes * 0.8);
      },
      /**
       * Whether fetching this block early may displace cached blocks: only just ahead of the playhead,
       * where eviction protects it, and only when the cache holds that window several times over.
       */
      canDisplaceFor(blockIdx) {
        if (closed || blockIdx < entry.anchorBlock || !isProtectedBlock(entry, blockIdx)) return false;
        const budget = !diskDisabled && maxDiskBytes > 0 ? maxDiskBytes : maxMemoryBytes;
        return budget >= PROTECTED_WINDOW_BYTES * 4;
      },
    };
  }

  async function deleteFile(fileKey) {
    const entry = files.get(fileKey);
    if (!entry) return;
    files.delete(fileKey);
    for (let i = 0; i < entry.blockCount; i++) {
      if (entry.ramPresent[i] === 1) {
        const rk = ramKey(fileKey, i);
        const hit = ramLru.get(rk);
        if (hit) {
          ramLru.delete(rk);
          ramBytes -= hit.bytes.byteLength;
        }
      }
      if (entry.diskPresent[i] === 1) {
        diskBytes = Math.max(0, diskBytes - blockLength(entry.size, i));
      }
    }
    entry.evictListeners.clear();
    if (diskStore && !diskDisabled) {
      await diskStore.deleteFile(sessionId, fileKey).catch(() => {});
    }
  }

  function setPriorityOrder(fileKeys) {
    priorityOrder = Array.isArray(fileKeys) ? fileKeys.filter(Boolean) : [];
  }

  function getStats() {
    return {
      sessionId,
      ramBytes,
      maxMemoryBytes,
      diskBytes,
      maxDiskBytes: diskDisabled ? 0 : maxDiskBytes,
      diskEnabled: !diskDisabled && maxDiskBytes > 0,
      fileCount: files.size,
    };
  }

  async function clear() {
    for (const key of [...files.keys()]) {
      await deleteFile(key);
    }
    ramLru.clear();
    ramBytes = 0;
    diskBytes = 0;
    if (diskStore && !diskDisabled) {
      await diskStore.deleteSession(sessionId).catch(() => {});
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(touchTimer);
    touchTimer = null;
    await clear();
    diskStore?.close?.();
    diskStore = null;
  }

  return {
    sessionId,
    blockSize,
    getOrCreateFile,
    getFile: fileKey => {
      const entry = files.get(fileKey);
      return entry ? wrapFileHandle(entry) : null;
    },
    deleteFile,
    setPriorityOrder,
    getStats,
    initDisk,
    clear,
    close,
  };
}
