// @ts-check
/* Browser download manager (Phase 4): coordinates the download store, the dedicated download worker,
 * server download grants/API, account lifecycle, and reactive UI state. */
import {
  checkedFolderFile,
  createDownloadStore,
  hasFolderFile,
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
  /** @type {Map<string, Set<() => void>>} */
  const activeWorkers = new Map();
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
      if (rec.storage === 'fsa' && !hasFolderFile(rec) && !rec.unlinked) {
        await downloadStore.put({
          ...rec,
          status: 'failed',
          unlinked: true,
          error: 'Original folder unknown. The file will stay on disk.',
        });
      } else if (['queued', 'preparing', 'downloading', 'verifying'].includes(rec.status)) {
        await downloadStore.put({ ...rec, status: 'paused', bytesPerSecond: 0 });
      }
    }
    await refreshCache();
    globalThis.addEventListener?.('online', releaseRemoved);
    await releaseRemoved();
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker('/download-worker.js', { type: 'module' });
    worker.addEventListener('message', event => {
      void handleWorkerMessage(event.data);
    });
    worker.addEventListener('error', () => {
      for (const localId of activeWorkers.keys()) {
        void updateRecord(localId, {
          status: 'failed',
          error: 'Download worker stopped unexpectedly',
          bytesPerSecond: 0,
        }).finally(() => finishWorker(localId));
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

  function finishWorker(localId) {
    const waiting = activeWorkers.get(localId);
    activeWorkers.delete(localId);
    for (const resolve of waiting || []) resolve();
  }

  // Wait for the worker to release its file before a cancel or sign-out removes it.
  async function stopWorker(localId) {
    const waiting = activeWorkers.get(localId);
    if (!waiting) return;
    worker.postMessage({ type: 'cancel', localId });
    return /** @type {Promise<void>} */ (new Promise(resolve => waiting.add(resolve)));
  }

  async function handleWorkerMessage(msg) {
    if (!activeWorkers.has(msg?.localId)) return;
    const { localId } = msg;
    if (msg.type === 'saved') {
      await updateRecord(localId, { fileStamp: msg.fileStamp, bytesDownloaded: msg.fileStamp.size });
    } else if (msg.type === 'progress') {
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
      finishWorker(localId);
    } else if (msg.type === 'paused' || msg.type === 'cancelled') {
      await updateRecord(localId, { status: 'paused', bytesPerSecond: 0 });
      finishWorker(localId);
    } else if (msg.type === 'error') {
      await updateRecord(localId, {
        status: 'failed',
        error: msg.error || 'Download failed',
        bytesPerSecond: 0,
        ...(msg.fileChanged ? { unlinked: true } : {}),
        ...(msg.serverFailed || msg.integrity ? { bytesDownloaded: 0 } : {}),
      });
      finishWorker(localId);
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

  // Offline deletion leaves no local file or visible record. Retry only as the account that removed it.
  let releasing, releaseAccount;
  async function releaseRemoved() {
    const accountId = deps.getAccountId?.();
    if (!accountId || !deps.getCsrf?.() || deps.isActivity?.() || deps.getConfig?.()?.downloads?.enabled === false)
      return;
    releaseAccount = accountId;
    return (releasing ??= sendReleases().finally(() => {
      releasing = undefined;
    }));
  }

  async function sendReleases() {
    const signal = AbortSignal.timeout(5000);
    for (const { localId, accountId, serverDownloadId, etag } of downloadStore.pendingReleases()) {
      if (signal.aborted) break;
      if (accountId !== deps.getAccountId?.()) continue;
      if (cachedList.some(rec => rec.serverDownloadId === serverDownloadId)) continue;
      try {
        await apiJson(`/api/downloads/${serverDownloadId}`, {
          method: 'DELETE',
          headers: etag ? { 'X-Download-ETag': etag } : {},
          signal,
        });
      } catch (error) {
        // A retry after the server already released or evicted this copy can return 404.
        if (error.status !== 404) continue;
      }
      await downloadStore.finishRelease(localId).catch(() => {});
    }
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

  async function requestFolderPermission(mode = 'readwrite', record = undefined) {
    const perm = await downloadStore.requestFolderPermission(mode, record);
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

    if (storageMode === 'fsa') {
      const perm = await downloadStore.requestFolderPermission('readwrite', cfg);
      if (perm !== 'granted') throw new Error('Folder access is required to save downloads');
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
    await releaseRemoved();
    const created = await apiJson('/api/downloads', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    const baseName = sanitizeFileName(
      created.name || (params.title || 'video') + (params.kind === 'converted' ? '.mkv' : '.mp4'),
    );
    const target = await downloadStore.reserveFile(baseName, storageMode, cfg.folderHandle);
    const localId = randomId();
    const accountId = deps.getAccountId?.() || '';
    /** @type {import('../download-store.js').DownloadRecord} */
    const record = {
      localId,
      accountId,
      serverId: params.serverId,
      mediaId: params.mediaId,
      mediaKey: mediaKey(params.serverId, params.mediaId),
      title: created.title || params.title || target.fileName,
      subtitle: created.subtitle || params.subtitle,
      type: params.type,
      kind: params.kind,
      quality: params.quality,
      qualityLabel: params.qualityLabel,
      audio: params.audio,
      subtitles: params.subtitles,
      keepAudio: params.keepAudio,
      ...target,
      storage: storageMode,
      status: created.status === 'queued' ? 'queued' : created.status === 'preparing' ? 'preparing' : 'downloading',
      serverDownloadId: created.id,
      etag: created.etag,
      originalTag: created.originalTag,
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

    launchWorker(record, params.prepared || params.kind === 'converted' || created.status !== 'ready');
    return record;
  }

  function launchWorker(record, prepared) {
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
      folderHandle: record.folderHandle,
      fileHandle: record.fileHandle,
      fileStamp: record.fileStamp,
      fileName: record.fileName,
    });
    activeWorkers.set(record.localId, new Set());
  }

  async function pause(localId) {
    if (activeWorkers.has(localId)) {
      worker?.postMessage({ type: 'pause', localId });
    } else {
      await updateRecord(localId, { status: 'paused', bytesPerSecond: 0 });
    }
  }

  async function resume(localId) {
    await init();
    const rec = await downloadStore.get(localId);
    if (!rec || rec.status === 'ready' || activeWorkers.has(localId)) return;

    if (rec.storage === 'fsa') {
      if (rec.unlinked || !hasFolderFile(rec)) throw new Error('The download file cannot be verified');
      const perm = await downloadStore.requestFolderPermission('readwrite', rec);
      if (perm !== 'granted') throw new Error('Folder access is required to resume this download');
      try {
        await checkedFolderFile(rec);
      } catch (error) {
        await markChanged(rec, error);
        throw error;
      }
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
      await releaseRemoved();
      status = await apiJson('/api/downloads', { method: 'POST', body: JSON.stringify(body) });
      serverDownloadId = status.id;
    }

    // A Cancel, sign-out or competing Resume can finish during the grant request.
    if ((await downloadStore.get(localId)) !== rec || activeWorkers.has(localId)) return;
    const updated = await downloadStore.put({
      ...rec,
      serverDownloadId,
      originalTag: status.originalTag,
      status: status.status === 'queued' ? 'queued' : status.status === 'preparing' ? 'preparing' : 'downloading',
      error: undefined,
    });
    await refreshCache();
    launchWorker(updated, rec.kind === 'converted' || status.status !== 'ready');
  }

  async function markChanged(rec, error) {
    if (!error?.fileChanged && error?.name !== 'NotFoundError') return;
    await updateRecord(rec.localId, {
      status: 'failed',
      unlinked: true,
      error: 'The downloaded file changed or moved. Download it again to play it here.',
    });
  }

  async function remove(localId, { deleteFile = true } = {}) {
    await stopWorker(localId);
    const rec = await downloadStore.get(localId);
    if (!rec) return;
    const accountId = deps.getAccountId?.();
    if (accountId && rec.accountId && rec.accountId !== accountId) return;
    if (deleteFile) {
      try {
        await downloadStore.deleteFile(rec);
      } catch (error) {
        await markChanged(rec, error);
        throw error;
      }
    }
    await downloadStore.removeRecord(localId);
    await refreshCache();
    await releaseRemoved();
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

  /**
   * A title can outlive its file. Automatic room playback needs the provider's matching
   * original version. A converted copy can play whole but can never supply original bytes.
   * @param {string} serverId
   * @param {string} mediaId
   * @param {{originalTag?: string, fileSize?: number}} [deliveryInfo]
   */
  function roomCopy(serverId, mediaId, { originalTag, fileSize } = {}) {
    if (!serverId || !mediaId || !originalTag || !Number.isSafeInteger(fileSize) || fileSize <= 0) return {};
    const key = mediaKey(serverId, mediaId);
    const usable = rec =>
      rec.mediaKey === key && !rec.unlinked && (!rec.accountId || rec.accountId === deps.getAccountId?.());
    const matches = rec =>
      usable(rec) &&
      rec.kind === 'original' &&
      rec.status !== 'failed' &&
      rec.etag === originalTag &&
      rec.size === fileSize;
    let ready, original;
    for (const rec of cachedList) {
      if (matches(rec)) {
        if (rec.status === 'ready') {
          original = ready = rec;
          break;
        }
        original ??= rec;
      } else if (
        usable(rec) &&
        rec.kind === 'converted' &&
        rec.status === 'ready' &&
        rec.originalTag === originalTag &&
        (!ready || (rec.completedAt || 0) > (ready.completedAt || 0))
      )
        ready = rec;
    }
    if (!original) return { ready };
    // Progress may advance. Never switch records under an existing reader, even after removal.
    const localId = original.localId;
    const current = () => cachedList.find(rec => rec.localId === localId && matches(rec));
    const getLocalBytes = () => {
      const rec = current();
      return rec?.status === 'ready' ? fileSize : Number(rec?.bytesDownloaded) || 0;
    };
    const readLocal = async (start, end) => {
      const rec = current();
      if (!rec || end > getLocalBytes()) return null;
      const bytes = await downloadStore.readRange(rec, start, end);
      return end <= getLocalBytes() ? bytes : null;
    };
    return { ready, ranges: { getLocalBytes, readLocal } };
  }

  async function openFile(record) {
    const latest = await downloadStore.get(record?.localId);
    const opened = await downloadStore.openFile(latest);
    if (latest?.storage === 'fsa' && latest.status === 'ready') await markChanged(latest, opened.error);
    return opened;
  }

  async function useAccount(accountId) {
    await init();
    const current = await downloadStore.getConfig();
    if (accountId && current.accountId && accountId !== current.accountId) {
      await Promise.all([...activeWorkers.keys()].map(stopWorker));
    }
    await downloadStore.useAccount(accountId);
    await refreshCache();
    if (releaseAccount !== accountId) await releaseRemoved();
  }

  async function forget() {
    await Promise.all([...activeWorkers.keys()].map(stopWorker));
    await downloadStore.forget();
    releaseAccount = undefined;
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
    cancel: remove,
    remove,
    readyFor,
    latestFor,
    roomCopy,
    openFile,
    useAccount,
    forget,
  };
}
