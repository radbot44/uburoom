// @ts-check
/* Dedicated worker for browser downloads (Phase 4): runs resumable downloads off the UI thread,
 * writing to OPFS via FileSystemSyncAccessHandle or to a user-chosen folder via FileSystemWritableFileStream. */
import { runDownload } from './download-runner.js';
import { checkedFolderFile, fileStamp } from './download-store.js';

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
function openWritableStreamWriter(handle, record, onSaved) {
  let writable;
  let committedFile;
  async function reopen() {
    if (writable) return;
    if (record) await checkedFolderFile(record);
    writable = await handle.createWritable({ keepExistingData: true, mode: 'exclusive' });
  }
  async function commit() {
    if (!writable) return;
    const stream = writable;
    writable = undefined;
    try {
      // FSA commits a swap file at close. Abort it if something changed the target during the transfer.
      if (record) await checkedFolderFile(record);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
    committedFile = await handle.getFile();
    if (record) {
      record.fileStamp = await fileStamp(committedFile);
      onSaved(record.fileStamp);
    }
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
      const file = committedFile || (await handle.getFile());
      return new Uint8Array(await file.slice(position, position + length).arrayBuffer());
    },
    async size() {
      await commit();
      const file = committedFile || (record ? await checkedFolderFile(record) : await handle.getFile());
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
  const { localId, statusUrl, fileUrl, kind, prepared, offset, etag, attempt, storage, fileName } = msg;
  if (active.has(localId)) return;
  const controller = new AbortController();
  active.set(localId, controller);

  let writer;
  try {
    writer =
      storage === 'fsa'
        ? openWritableStreamWriter(msg.fileHandle, msg, stamp => {
            self.postMessage({ type: 'saved', localId, fileStamp: stamp });
          })
        : await openOpfsWriter(fileName);
    // Retrying a failed integrity check starts with an empty file, even if the source shrank.
    if (!offset && (await writer.size()) > 0) await writer.truncate(0);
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
        if (info.status !== 'ready') self.postMessage({ type: 'progress', localId, info });
      },
    });
    if (writer.close) await writer.close();
    writer = undefined;
    self.postMessage({ type: 'done', localId, result });
  } catch (error) {
    let reasonType = controller.signal.aborted ? controller.signal.reason?.reasonType || 'pause' : null;
    if (writer?.close) {
      try {
        await writer.close();
      } catch (closeError) {
        reasonType = null;
        error = closeError;
      }
    }
    if (reasonType === 'pause') {
      self.postMessage({ type: 'paused', localId });
    } else if (reasonType === 'cancel') {
      self.postMessage({ type: 'cancelled', localId });
    } else {
      self.postMessage({
        type: 'error',
        localId,
        error: error?.message || 'Download failed',
        status: error?.status,
        serverFailed: !!error?.serverFailed,
        integrity: !!error?.integrity,
        fileChanged: !!error?.fileChanged,
      });
    }
  } finally {
    active.delete(localId);
  }
});
