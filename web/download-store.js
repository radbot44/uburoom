// @ts-check
/* Browser download storage (Phase 4): IndexedDB metadata + either a user-chosen folder via the
 * File System Access API (Chrome/Edge) or browser-managed OPFS storage with navigator.storage.persist()
 * (Firefox and fallback). Signing out or losing admission clears OPFS files and records; files already
 * saved to a user's real folder are never deleted on sign-out or revocation. */

const DB_NAME = 'uburoom-downloads';
const DB_VERSION = 1;
const SETTINGS_STORE = 'settings';
const RECORDS_STORE = 'records';
const OPFS_SUBDIR = 'uburoom-downloads';
const QUOTA_MARGIN_BYTES = 100 * 1024 * 1024;

export const mediaKey = (serverId, mediaId) => `${serverId || ''}\0${mediaId || ''}`;

/** Turn a server-provided filename into a safe single-segment filename for FSA or OPFS. */
export function sanitizeFileName(name, fallback = 'video.mkv') {
  const raw = String(name || '')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  const clean = raw.slice(0, 180).trim();
  return clean || fallback;
}

/** Build a unique filename inside a directory when a file with the same name already exists. */
export function uniqueFileName(baseName, existingNames) {
  const safe = sanitizeFileName(baseName);
  if (!existingNames || !existingNames.has(safe.toLowerCase())) return safe;
  const dot = safe.lastIndexOf('.');
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!existingNames.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

export function supportsFolderPicker() {
  return typeof globalThis.showDirectoryPicker === 'function';
}

export function supportsOpfs() {
  return typeof globalThis.navigator?.storage?.getDirectory === 'function';
}

/**
 * @typedef {{
 *   localId: string,
 *   accountId: string,
 *   serverId: string,
 *   mediaId: string,
 *   mediaKey: string,
 *   title: string,
 *   subtitle?: string,
 *   type?: string,
 *   kind: 'original' | 'converted',
 *   quality?: string,
 *   qualityLabel?: string,
 *   audio?: string[],
 *   subtitles?: string[],
 *   keepAudio?: boolean,
 *   fileName: string,
 *   storage: 'fsa' | 'opfs',
 *   status: 'queued' | 'preparing' | 'downloading' | 'paused' | 'verifying' | 'ready' | 'failed',
 *   serverDownloadId?: string,
 *   etag?: string,
 *   attempt?: number,
 *   size?: number,
 *   bytesDownloaded: number,
 *   written?: number,
 *   estimatedTotal?: number,
 *   encodeSpeed?: number,
 *   encodeProgress?: number,
 *   bytesPerSecond?: number,
 *   sha256?: string,
 *   mutablePrefix?: number,
 *   error?: string,
 *   createdAt: number,
 *   updatedAt: number,
 *   completedAt?: number,
 * }} DownloadRecord
 */

/**
 * @typedef {{
 *   id: 'storage',
 *   mode: 'fsa' | 'opfs' | null,
 *   folderHandle?: any,
 *   folderName?: string,
 *   persisted?: boolean,
 *   accountId?: string,
 * }} StorageConfig
 */

function indexedDbBackend() {
  /** @type {Promise<IDBDatabase>|undefined} */
  let dbPromise;
  function open() {
    if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB is unavailable'));
    return (dbPromise ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SETTINGS_STORE)) db.createObjectStore(SETTINGS_STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(RECORDS_STORE)) db.createObjectStore(RECORDS_STORE, { keyPath: 'localId' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = undefined;
        reject(req.error || new Error('Could not open downloads database'));
      };
    }));
  }
  async function tx(storeName, mode, run) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      let out;
      transaction.oncomplete = () => resolve(out);
      transaction.onerror = () => reject(transaction.error || new Error('Downloads database error'));
      transaction.onabort = () => reject(transaction.error || new Error('Downloads database aborted'));
      out = run(transaction.objectStore(storeName));
    });
  }
  const reqVal = req =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  return {
    async getConfig() {
      const db = await open();
      return reqVal(db.transaction(SETTINGS_STORE, 'readonly').objectStore(SETTINGS_STORE).get('storage'));
    },
    async putConfig(config) {
      await tx(SETTINGS_STORE, 'readwrite', store => store.put({ ...config, id: 'storage' }));
    },
    async listRecords() {
      const db = await open();
      return (await reqVal(db.transaction(RECORDS_STORE, 'readonly').objectStore(RECORDS_STORE).getAll())) || [];
    },
    async getRecord(localId) {
      const db = await open();
      return reqVal(db.transaction(RECORDS_STORE, 'readonly').objectStore(RECORDS_STORE).get(localId));
    },
    async putRecord(record) {
      await tx(RECORDS_STORE, 'readwrite', store => store.put(record));
    },
    async deleteRecord(localId) {
      await tx(RECORDS_STORE, 'readwrite', store => store.delete(localId));
    },
    async clearRecords() {
      await tx(RECORDS_STORE, 'readwrite', store => store.clear());
    },
  };
}

export function memoryBackend() {
  /** @type {StorageConfig|undefined} */
  let config;
  /** @type {Map<string, DownloadRecord>} */
  const records = new Map();
  return {
    async getConfig() {
      return config ? { ...config } : undefined;
    },
    async putConfig(next) {
      config = { ...next, id: 'storage' };
    },
    async listRecords() {
      return [...records.values()].map(r => ({ ...r }));
    },
    async getRecord(localId) {
      const r = records.get(localId);
      return r ? { ...r } : undefined;
    },
    async putRecord(record) {
      records.set(record.localId, { ...record });
    },
    async deleteRecord(localId) {
      records.delete(localId);
    },
    async clearRecords() {
      records.clear();
    },
  };
}

/**
 * @param {{
 *   backend?: ReturnType<typeof indexedDbBackend>,
 *   pickDirectory?: () => Promise<any>,
 *   getOpfsRoot?: () => Promise<any>,
 *   persistStorage?: () => Promise<boolean>,
 *   estimateStorage?: () => Promise<{quota?: number, usage?: number}>,
 * }} [options]
 */
export function createDownloadStore(options = {}) {
  const backend = options.backend || indexedDbBackend();
  const pickDirectory =
    options.pickDirectory ||
    (async () => {
      if (!supportsFolderPicker()) throw new Error('Folder selection is not supported in this browser');
      return globalThis.showDirectoryPicker({ id: 'uburoom-downloads', mode: 'readwrite' });
    });
  const getOpfsRoot =
    options.getOpfsRoot ||
    (async () => {
      if (!supportsOpfs()) throw new Error('Browser storage is not available in this browser');
      const root = await navigator.storage.getDirectory();
      return root.getDirectoryHandle(OPFS_SUBDIR, { create: true });
    });
  const persistStorage =
    options.persistStorage ||
    (async () => {
      try {
        if (typeof navigator?.storage?.persist === 'function') return await navigator.storage.persist();
      } catch {}
      return false;
    });
  const estimateStorage =
    options.estimateStorage ||
    (async () => {
      try {
        if (typeof navigator?.storage?.estimate === 'function') return await navigator.storage.estimate();
      } catch {}
      return {};
    });

  /** @type {StorageConfig} */
  let config = { id: 'storage', mode: null };
  /** @type {Map<string, DownloadRecord>} */
  const records = new Map();
  let loaded = false;
  let loadPromise;

  async function ensureLoaded() {
    if (loaded) return;
    return (loadPromise ??= (async () => {
      try {
        const stored = await backend.getConfig();
        if (stored) config = { ...stored, id: 'storage' };
        else if (!supportsFolderPicker() && supportsOpfs()) {
          config = { id: 'storage', mode: 'opfs', persisted: false };
        }
        const list = await backend.listRecords();
        for (const rec of list) records.set(rec.localId, rec);
      } catch {
        /* IndexedDB unavailable in private/restricted context; stay in memory. */
      }
      loaded = true;
    })());
  }

  async function getConfig() {
    await ensureLoaded();
    return { ...config };
  }

  async function saveConfig(patch) {
    await ensureLoaded();
    config = { ...config, ...patch, id: 'storage' };
    try {
      await backend.putConfig(config);
    } catch {}
    return { ...config };
  }

  /** Choose a real downloads folder on Chrome/Edge via the File System Access API. */
  async function chooseFolder() {
    await ensureLoaded();
    const handle = await pickDirectory();
    return saveConfig({ mode: 'fsa', folderHandle: handle, folderName: handle?.name || 'Downloads' });
  }

  /** Use browser-managed OPFS storage and request persistent storage. */
  async function useBrowserStorage() {
    await ensureLoaded();
    const persisted = await persistStorage();
    return saveConfig({ mode: 'opfs', folderHandle: undefined, folderName: undefined, persisted });
  }

  async function checkFolderPermission(mode = 'read') {
    await ensureLoaded();
    if (!config.folderHandle || typeof config.folderHandle.queryPermission !== 'function') return 'denied';
    try {
      return await config.folderHandle.queryPermission({ mode });
    } catch {
      return 'denied';
    }
  }

  async function requestFolderPermission(mode = 'readwrite') {
    await ensureLoaded();
    if (!config.folderHandle || typeof config.folderHandle.requestPermission !== 'function') return 'denied';
    try {
      return await config.folderHandle.requestPermission({ mode });
    } catch {
      return 'denied';
    }
  }

  /**
   * Resolve the directory handle for a given storage mode (`fsa` or `opfs`).
   * @param {'fsa' | 'opfs'} storageMode
   * @param {'read' | 'readwrite'} [permMode]
   */
  async function directoryFor(storageMode, permMode = 'read') {
    await ensureLoaded();
    if (storageMode === 'fsa') {
      if (!config.folderHandle) return { handle: null, needsFolder: true };
      const perm = await checkFolderPermission(permMode);
      if (perm !== 'granted') return { handle: null, needsPermission: true };
      return { handle: config.folderHandle };
    }
    const handle = await getOpfsRoot();
    return { handle };
  }

  /** Check available storage quota before starting a browser-managed OPFS download. */
  async function checkQuota(estimatedBytes) {
    if (!estimatedBytes || estimatedBytes <= 0) return { ok: true };
    const { quota, usage } = await estimateStorage();
    if (!quota || quota <= 0) return { ok: true };
    const available = Math.max(0, quota - (usage || 0));
    const ok = available >= estimatedBytes + QUOTA_MARGIN_BYTES;
    return { ok, availableBytes: available, quotaBytes: quota, usageBytes: usage || 0 };
  }

  async function list() {
    await ensureLoaded();
    return [...records.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  async function get(localId) {
    await ensureLoaded();
    return records.get(localId);
  }

  async function put(record) {
    await ensureLoaded();
    const next = { ...record, updatedAt: Date.now() };
    records.set(next.localId, next);
    try {
      await backend.putRecord(next);
    } catch {}
    return next;
  }

  async function removeRecord(localId) {
    await ensureLoaded();
    records.delete(localId);
    try {
      await backend.deleteRecord(localId);
    } catch {}
  }

  /** Find a ready local download matching a room's media identity. */
  async function findReady(serverId, mediaId, accountId) {
    await ensureLoaded();
    const key = mediaKey(serverId, mediaId);
    let fallback;
    for (const rec of records.values()) {
      if (rec.mediaKey !== key || rec.status !== 'ready') continue;
      if (accountId && rec.accountId && rec.accountId !== accountId) continue;
      // Prefer original over converted if both exist, else newest.
      if (rec.kind === 'original') return rec;
      if (!fallback || (rec.completedAt || 0) > (fallback.completedAt || 0)) fallback = rec;
    }
    return fallback;
  }

  /** Open a ready download as a File object for UbuPlayer's BlobRangeReader. */
  async function openFile(record) {
    await ensureLoaded();
    if (!record) return { missing: true };
    const dir = await directoryFor(record.storage, 'read');
    if (dir.needsPermission) return { needsPermission: true };
    if (dir.needsFolder || !dir.handle) return { missing: true };
    try {
      const fileHandle = await dir.handle.getFileHandle(record.fileName);
      const file = await fileHandle.getFile();
      return { file };
    } catch (error) {
      if (error?.name === 'NotAllowedError') return { needsPermission: true };
      return { missing: true, error };
    }
  }

  /**
   * Read a byte range from a ready or in-progress (.part) download on disk without interfering
   * with the background download worker. Returns null if the bytes are not on disk or unreadable.
   */
  async function readRange(record, start, end) {
    await ensureLoaded();
    if (!record?.fileName || end <= start) return null;
    const dir = await directoryFor(record.storage, 'read');
    if (dir.needsPermission || dir.needsFolder || !dir.handle) return null;
    const names = record.status === 'ready' ? [record.fileName] : [record.fileName + '.part', record.fileName];
    for (const name of names) {
      try {
        const handle = await dir.handle.getFileHandle(name);
        const file = await handle.getFile();
        if (file.size < end) continue;
        const buf = await file.slice(start, end).arrayBuffer();
        return new Uint8Array(buf);
      } catch {}
    }
    return null;
  }

  /** Delete the underlying file for a record (used for cancel or explicit user delete). */
  async function deleteFile(record) {
    await ensureLoaded();
    if (!record?.fileName) return;
    try {
      const dir = await directoryFor(record.storage, 'readwrite');
      if (!dir.handle) return;
      await dir.handle.removeEntry(record.fileName).catch(() => {});
      await dir.handle.removeEntry(record.fileName + '.part').catch(() => {});
    } catch {}
  }

  /** Clear all OPFS files and download records (called on sign-out, revocation, or account switch). */
  async function forget() {
    await ensureLoaded();
    try {
      if (supportsOpfs()) {
        const dir = await getOpfsRoot();
        for (const rec of records.values()) {
          if (rec.storage !== 'opfs' || !rec.fileName) continue;
          await dir.removeEntry(rec.fileName).catch(() => {});
          await dir.removeEntry(rec.fileName + '.part').catch(() => {});
        }
      }
    } catch {}
    records.clear();
    try {
      await backend.clearRecords();
    } catch {}
    await saveConfig({ accountId: undefined });
  }

  /** Bind storage to the active signed-in account; switching accounts clears OPFS and records. */
  async function useAccount(accountId) {
    await ensureLoaded();
    if (!accountId) return;
    if (config.accountId && config.accountId !== accountId) await forget();
    if (config.accountId !== accountId) await saveConfig({ accountId });
  }

  /** Reserve a non-colliding file name in the active storage directory. */
  async function allocateFileName(baseName) {
    await ensureLoaded();
    const existing = new Set([...records.values()].map(r => (r.fileName || '').toLowerCase()));
    return uniqueFileName(baseName, existing);
  }

  return {
    ensureLoaded,
    getConfig,
    saveConfig,
    chooseFolder,
    useBrowserStorage,
    checkFolderPermission,
    requestFolderPermission,
    directoryFor,
    checkQuota,
    list,
    get,
    put,
    removeRecord,
    findReady,
    openFile,
    readRange,
    deleteFile,
    forget,
    useAccount,
    allocateFileName,
  };
}
