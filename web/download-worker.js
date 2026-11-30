// @ts-check
/* Dedicated worker for browser downloads (Phase 4): runs resumable downloads off the UI thread,
 * writing to OPFS via FileSystemSyncAccessHandle or to a user-chosen folder via FileSystemWritableFileStream. */
import { runDownload } from './download-runner.js';

const OPFS_SUBDIR = 'uburoom-downloads';

/** @type {Map<string, AbortController>} */
const active = new Map();

/** Open a FileWriter backed by OPFS FileSystemSyncAccessHandle (fast, random-access in workers). */
async function openOpfsWriter(fileName) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(OPFS_SUBDIR, { create: true });
  const handle = await dir.getFileHandle(fileName, { create: true });
  if (typeof handle.createSyncAccessHandle === 'function') {
    const sync = await handle.createSyncAccessHandle();
    return {
      async write(position, bytes) {
        sync.write(bytes, { at: position });
      },
      async truncate(size) {
        sync.truncate(size);
      },
      async readChunk(position, length) {
        const buf = new Uint8Array(length);
        const read = sync.read(buf, { at: position });
        return read === length ? buf : buf.subarray(0, read);
      },
      async size() {
        return sync.getSize();
      },
      async flush() {
        sync.flush();
      },
      async close() {
        sync.flush();
        sync.close();
      },
    };
  }
  return openWritableStreamWriter(handle);
}

/** Open a FileWriter backed by FileSystemFileHandle.createWritable (FSA user folder or OPFS fallback). */
async function openWritableStreamWriter(handle) {
  let writable = await handle.createWritable({ keepExistingData: true });
  let closed = false;
  async function reopen() {
    if (!closed) return;
    writable = await handle.createWritable({ keepExistingData: true });
    closed = false;
  }
  async function commit() {
    if (closed) return;
    await writable.close();
    closed = true;
  }
  return {
    async write(position, bytes) {
      await reopen();
      await writable.write({ type: 'write', position, data: bytes });
    },
    async truncate(size) {
      await reopen();
      await writable.truncate(size);
    },
    async readChunk(position, length) {
      await commit();
      const file = await handle.getFile();
      return new Uint8Array(await file.slice(position, position + length).arrayBuffer());
    },
    async size() {
      await commit();
      const file = await handle.getFile();
      return file.size;
    },
    async flush() {
      await commit();
    },
    async close() {
      await commit();
    },
  };
}

async function openWriter(storage, folderHandle, fileName) {
  if (storage === 'fsa') {
    if (!folderHandle) throw new Error('Downloads folder handle is missing');
    const handle = await folderHandle.getFileHandle(fileName, { create: true });
    return openWritableStreamWriter(handle);
  }
  return openOpfsWriter(fileName);
}

async function deletePartial(storage, folderHandle, fileName) {
  try {
    const dir =
      storage === 'fsa'
        ? folderHandle
        : await (await navigator.storage.getDirectory()).getDirectoryHandle(OPFS_SUBDIR, { create: true });
    if (dir) await dir.removeEntry(fileName).catch(() => {});
  } catch {}
}

self.addEventListener('message', async event => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  if (msg.type === 'pause' || msg.type === 'cancel') {
    const controller = active.get(msg.localId);
    if (controller) {
      controller.abort(Object.assign(new Error(msg.type), { reasonType: msg.type }));
    }
    return;
  }

  if (msg.type !== 'start') return;
  const { localId, statusUrl, fileUrl, kind, prepared, offset, etag, attempt, storage, folderHandle, fileName } = msg;
  if (active.has(localId)) return;
  const controller = new AbortController();
  active.set(localId, controller);

  let writer;
  try {
    writer = await openWriter(storage, folderHandle, fileName);
    const result = await runDownload({
      statusUrl,
      fileUrl,
      kind,
      prepared,
      offset,
      etag,
      attempt,
      writer,
      signal: controller.signal,
      onProgress(info) {
        self.postMessage({ type: 'progress', localId, info });
      },
    });
    if (writer.close) await writer.close();
    writer = undefined;
    self.postMessage({ type: 'done', localId, result });
  } catch (error) {
    if (writer?.close) {
      try {
        await writer.close();
      } catch {}
    }
    const reasonType = controller.signal.aborted ? controller.signal.reason?.reasonType || 'pause' : null;
    if (reasonType === 'pause') {
      self.postMessage({ type: 'paused', localId });
    } else if (reasonType === 'cancel') {
      await deletePartial(storage, folderHandle, fileName);
      self.postMessage({ type: 'cancelled', localId });
    } else {
      if (error?.serverFailed || error?.integrity) {
        await deletePartial(storage, folderHandle, fileName);
      }
      self.postMessage({
        type: 'error',
        localId,
        error: error?.message || 'Download failed',
        status: error?.status,
        serverFailed: !!error?.serverFailed,
        integrity: !!error?.integrity,
      });
    }
  } finally {
    active.delete(localId);
  }
});
