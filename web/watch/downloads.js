// @ts-check
/* Browser download manager (Phase 4): coordinates the download store, the dedicated download worker,
 * server download grants/API, account lifecycle, and reactive UI state. */
import {
  createDownloadStore,
  mediaKey,
  sanitizeFileName,
  supportsFolderPicker,
  supportsOpfs,
} from '../download-store.js';

function randomId() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  return 'dl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/**
 * @param {{
 *   getCsrf: () => string | undefined,
 *   getAccountId: () => string | undefined,
 *   getConfig: () => any,
 *   isActivity?: () => boolean,
 *   store?: ReturnType<typeof createDownloadStore>,
 * }} deps
 */
export function createDownloadManager(deps) {
  const downloadStore = deps.store || createDownloadStore();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Worker|undefined} */
  let worker;
  /** @type {import('../download-store.js').DownloadRecord[]} */
  let cachedList = [];
  /** @type {import('../download-store.js').StorageConfig} */
  let cachedConfig = { id: 'storage', mode: null };
  /** @type {Set<string>} */
  const activeWorkerIds = new Set();
  let initialized = false;

  const notify = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {}
    }
  };

  async function refreshCache() {
    cachedConfig = await downloadStore.getConfig();
    cachedList = await downloadStore.list();
    notify();
  }

  async function init() {
    if (initialized) return;
    initialized = true;
    await downloadStore.ensureLoaded();
    const list = await downloadStore.list();
    // Any transfer interrupted by a reload becomes paused so the user can resume it cleanly.
    for (const rec of list) {
      if (['queued', 'preparing', 'downloading', 'verifying'].includes(rec.status)) {
        await downloadStore.put({ ...rec, status: 'paused', bytesPerSecond: 0 });
      }
    }
    await refreshCache();
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker('/download-worker.js', { type: 'module' });
    worker.addEventListener('message', event => {
      void handleWorkerMessage(event.data);
    });
    worker.addEventListener('error', () => {
      for (const localId of [...activeWorkerIds]) {
        activeWorkerIds.delete(localId);
        void updateRecord(localId, {
          status: 'failed',
          error: 'Download worker stopped unexpectedly',
          bytesPerSecond: 0,
        });
      }
    });
    return worker;
  }

  async function updateRecord(localId, patch) {
    const existing = await downloadStore.get(localId);
    if (!existing) return;
    await downloadStore.put({ ...existing, ...patch });
    await refreshCache();
  }

  async function handleWorkerMessage(msg) {
    if (!msg?.localId) return;
    const { localId } = msg;
    if (msg.type === 'progress') {
      const info = msg.info || {};
      await updateRecord(localId, {
        status: info.status || 'downloading',
        bytesDownloaded: info.bytesDownloaded ?? undefined,
        ...(info.size !== undefined ? { size: info.size } : {}),
        ...(info.written !== undefined ? { written: info.written } : {}),
        ...(info.estimatedTotal !== undefined ? { estimatedTotal: info.estimatedTotal } : {}),
        ...(info.encodeSpeed !== undefined ? { encodeSpeed: info.encodeSpeed } : {}),
        ...(info.encodeProgress !== undefined ? { encodeProgress: info.encodeProgress } : {}),
        ...(info.bytesPerSecond !== undefined ? { bytesPerSecond: info.bytesPerSecond } : {}),
        ...(info.etag ? { etag: info.etag } : {}),
        ...(info.attempt !== undefined ? { attempt: info.attempt } : {}),
        error: undefined,
      });
    } else if (msg.type === 'done') {
      activeWorkerIds.delete(localId);
      const res = msg.result || {};
      await updateRecord(localId, {
        status: 'ready',
        bytesDownloaded: res.bytesDownloaded ?? res.size ?? 0,
        size: res.size,
        etag: res.etag,
        attempt: res.attempt,
        sha256: res.sha256,
        mutablePrefix: res.mutablePrefix,
        bytesPerSecond: 0,
        error: undefined,
        completedAt: Date.now(),
      });
    } else if (msg.type === 'paused') {
      activeWorkerIds.delete(localId);
      await updateRecord(localId, { status: 'paused', bytesPerSecond: 0 });
    } else if (msg.type === 'cancelled') {
      activeWorkerIds.delete(localId);
      await downloadStore.removeRecord(localId);
      await refreshCache();
    } else if (msg.type === 'error') {
      activeWorkerIds.delete(localId);
      await updateRecord(localId, {
        status: 'failed',
        error: msg.error || 'Download failed',
        bytesPerSecond: 0,
        ...(msg.serverFailed || msg.integrity ? { bytesDownloaded: 0 } : {}),
      });
    }
  }

  async function apiJson(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.method && options.method !== 'GET' && options.method !== 'HEAD') {
      const csrf = deps.getCsrf?.();
      if (csrf) headers['X-CSRF-Token'] = csrf;
      if (options.body && !headers['content-type']) headers['content-type'] = 'application/json';
    }
    const res = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers,
    });
    let data;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) {
      throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), {
        status: res.status,
        limit: data?.limit,
        reason: data?.reason,
      });
    }
    return data;
  }

  /** Whether the server allows downloads for the current signed-in user. */
  function serverEnabled() {
    if (deps.isActivity?.()) return false;
    return Boolean(deps.getConfig?.()?.downloads?.enabled);
  }

  /** Whether Chrome/Edge folder picker needs to be chosen before the first download. */
  function needsStorageChoice() {
    return supportsFolderPicker() && !cachedConfig.mode;
  }

  async function chooseFolder() {
    const next = await downloadStore.chooseFolder();
    cachedConfig = next;
    notify();
    return next;
  }

  async function useBrowserStorage() {
    const next = await downloadStore.useBrowserStorage();
    cachedConfig = next;
    notify();
    return next;
  }

  async function requestFolderPermission(mode = 'readwrite') {
    const perm = await downloadStore.requestFolderPermission(mode);
    await refreshCache();
    return perm;
  }

  async function checkFolderPermission(mode = 'read') {
    return downloadStore.checkFolderPermission(mode);
  }

  /** Fetch available download options (original, converted qualities/tracks) for an item. */
  async function fetchOptions(serverId, mediaId) {
    const q = new URLSearchParams({ server: serverId, media: mediaId });
    return apiJson('/api/downloads/options?' + q.toString());
  }

  /** Start a new download (original or converted). */
  async function start(params) {
    await init();
    const cfg = await downloadStore.getConfig();
    const storageMode = cfg.mode || (supportsOpfs() ? 'opfs' : null);
    if (!storageMode) throw new Error('No download storage is available in this browser');

    let folderHandle;
    if (storageMode === 'fsa') {
      const perm = await downloadStore.requestFolderPermission('readwrite');
      if (perm !== 'granted') throw new Error('Folder access is required to save downloads');
      folderHandle = (await downloadStore.getConfig()).folderHandle;
    } else if (params.estimatedSize) {
      const quota = await downloadStore.checkQuota(params.estimatedSize);
      if (!quota.ok) throw new Error('Not enough browser storage space for this download');
    }

    const body = {
      server: params.serverId,
      media: params.mediaId,
      kind: params.kind,
      ...(params.kind === 'converted'
        ? {
            ...(params.quality ? { quality: params.quality } : {}),
            ...(params.audio?.length ? { audio: params.audio } : {}),
            ...(params.subtitles ? { subtitles: params.subtitles } : {}),
            ...(params.keepAudio ? { keepAudio: true } : {}),
          }
        : {}),
    };
    const created = await apiJson('/api/downloads', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const baseName = sanitizeFileName(
      created.name || (params.title || 'video') + (params.kind === 'converted' ? '.mkv' : '.mp4'),
    );
    const fileName = await downloadStore.allocateFileName(baseName);
    const localId = randomId();
    const accountId = deps.getAccountId?.() || '';
    /** @type {import('../download-store.js').DownloadRecord} */
    const record = {
      localId,
      accountId,
      serverId: params.serverId,
      mediaId: params.mediaId,
      mediaKey: mediaKey(params.serverId, params.mediaId),
      title: created.title || params.title || fileName,
      subtitle: created.subtitle || params.subtitle,
      type: params.type,
      kind: params.kind,
      quality: params.quality,
      qualityLabel: params.qualityLabel,
      audio: params.audio,
      subtitles: params.subtitles,
      keepAudio: params.keepAudio,
      fileName,
      storage: storageMode,
      status: created.status === 'queued' ? 'queued' : created.status === 'preparing' ? 'preparing' : 'downloading',
      serverDownloadId: created.id,
      etag: created.etag,
      attempt: created.attempt,
      size: created.size,
      estimatedTotal: created.estimatedTotal || params.estimatedSize,
      bytesDownloaded: 0,
      written: created.written || 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await downloadStore.put(record);
    await refreshCache();

    launchWorker(record, folderHandle, params.prepared || params.kind === 'converted' || created.status !== 'ready');
    return record;
  }

  function launchWorker(record, folderHandle, prepared) {
    activeWorkerIds.add(record.localId);
    ensureWorker().postMessage({
      type: 'start',
      localId: record.localId,
      statusUrl: `/api/downloads/${record.serverDownloadId}`,
      fileUrl: `/api/downloads/${record.serverDownloadId}/file`,
      kind: record.kind,
      prepared: Boolean(prepared),
      offset: record.bytesDownloaded || 0,
      etag: record.etag || '',
      attempt: record.attempt,
      storage: record.storage,
      folderHandle: record.storage === 'fsa' ? folderHandle : undefined,
      fileName: record.fileName,
    });
  }

  async function pause(localId) {
    if (activeWorkerIds.has(localId)) {
      worker?.postMessage({ type: 'pause', localId });
    } else {
      await updateRecord(localId, { status: 'paused', bytesPerSecond: 0 });
    }
  }

  async function resume(localId) {
    await init();
    const rec = await downloadStore.get(localId);
    if (!rec || rec.status === 'ready' || activeWorkerIds.has(localId)) return;

    let folderHandle;
    if (rec.storage === 'fsa') {
      const perm = await downloadStore.requestFolderPermission('readwrite');
      if (perm !== 'granted') throw new Error('Folder access is required to resume this download');
      folderHandle = (await downloadStore.getConfig()).folderHandle;
    }

    // Verify the server grant still exists; if the server restarted, re-request a grant for the same parameters.
    let serverDownloadId = rec.serverDownloadId;
    let status;
    if (serverDownloadId) {
      try {
        status = await apiJson(`/api/downloads/${serverDownloadId}`);
      } catch (err) {
        if (err.status !== 404) throw err;
        serverDownloadId = undefined;
      }
    }
    if (!serverDownloadId) {
      const body = {
        server: rec.serverId,
        media: rec.mediaId,
        kind: rec.kind,
        ...(rec.kind === 'converted'
          ? {
              ...(rec.quality ? { quality: rec.quality } : {}),
              ...(rec.audio?.length ? { audio: rec.audio } : {}),
              ...(rec.subtitles ? { subtitles: rec.subtitles } : {}),
              ...(rec.keepAudio ? { keepAudio: true } : {}),
            }
          : {}),
      };
      status = await apiJson('/api/downloads', { method: 'POST', body: JSON.stringify(body) });
      serverDownloadId = status.id;
    }

    const updated = await downloadStore.put({
      ...rec,
      serverDownloadId,
      status: status.status === 'queued' ? 'queued' : status.status === 'preparing' ? 'preparing' : 'downloading',
      error: undefined,
    });
    await refreshCache();
    launchWorker(updated, folderHandle, rec.kind === 'converted' || status.status !== 'ready');
  }

  async function cancel(localId) {
    const rec = await downloadStore.get(localId);
    if (!rec) return;
    if (rec.serverDownloadId) {
      void apiJson(`/api/downloads/${rec.serverDownloadId}`, { method: 'DELETE' }).catch(() => {});
    }
    if (activeWorkerIds.has(localId)) {
      worker?.postMessage({ type: 'cancel', localId });
    } else {
      await downloadStore.deleteFile(rec);
      await downloadStore.removeRecord(localId);
      await refreshCache();
    }
  }

  async function remove(localId, { deleteFile = true } = {}) {
    const rec = await downloadStore.get(localId);
    if (!rec) return;
    if (activeWorkerIds.has(localId)) {
      await cancel(localId);
      return;
    }
    if (deleteFile) await downloadStore.deleteFile(rec);
    await downloadStore.removeRecord(localId);
    await refreshCache();
  }

  /** Synchronous lookup of a ready download for a media item (for UI badges & offline Play). */
  function readyFor(serverId, mediaId) {
    const key = mediaKey(serverId, mediaId);
    let fallback;
    for (const rec of cachedList) {
      if (rec.mediaKey !== key || rec.status !== 'ready') continue;
      if (rec.kind === 'original') return rec;
      if (!fallback || (rec.completedAt || 0) > (fallback.completedAt || 0)) fallback = rec;
    }
    return fallback;
  }

  /** Synchronous lookup of any active/paused/ready download for a media item. */
  function latestFor(serverId, mediaId) {
    const key = mediaKey(serverId, mediaId);
    return cachedList.find(rec => rec.mediaKey === key);
  }

  /** Synchronous lookup of an original download (ready, downloading, or paused) for hybrid playback buffering. */
  function originalFor(serverId, mediaId) {
    const key = mediaKey(serverId, mediaId);
    for (const rec of cachedList) {
      if (rec.mediaKey !== key || rec.kind !== 'original' || rec.status === 'failed') continue;
      return rec;
    }
    return undefined;
  }

  /** Bytes currently saved locally for an original download of this item (0 if none). */
  function localBytesFor(serverId, mediaId) {
    const rec = originalFor(serverId, mediaId);
    if (!rec) return 0;
    if (rec.status === 'ready') return Number(rec.size || rec.bytesDownloaded || 0);
    return Number(rec.bytesDownloaded || 0);
  }

  /** Read already-downloaded bytes for an original download of this item, or null if unavailable. */
  async function readOriginalRange(serverId, mediaId, start, end) {
    const rec = originalFor(serverId, mediaId);
    if (!rec) return null;
    return downloadStore.readRange(rec, start, end);
  }

  async function openFile(record) {
    return downloadStore.openFile(record);
  }

  async function useAccount(accountId) {
    await init();
    await downloadStore.useAccount(accountId);
    await refreshCache();
  }

  async function forget() {
    for (const localId of [...activeWorkerIds]) {
      worker?.postMessage({ type: 'cancel', localId });
    }
    activeWorkerIds.clear();
    await downloadStore.forget();
    await refreshCache();
  }

  return {
    init,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    list: () => cachedList,
    config: () => cachedConfig,
    activeCount: () =>
      cachedList.filter(r => ['queued', 'preparing', 'downloading', 'verifying'].includes(r.status)).length,
    serverEnabled,
    supportsFolderPicker,
    supportsOpfs,
    needsStorageChoice,
    chooseFolder,
    useBrowserStorage,
    checkFolderPermission,
    requestFolderPermission,
    fetchOptions,
    start,
    pause,
    resume,
    cancel,
    remove,
    readyFor,
    latestFor,
    originalFor,
    localBytesFor,
    readOriginalRange,
    openFile,
    useAccount,
    forget,
  };
}
