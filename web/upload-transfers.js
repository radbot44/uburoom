// @ts-check
/*
 * This tab's file uploads. Files wait in the order they were chosen and go one at a time,
 * so each gets the whole connection and the next starts when the one before finishes.
 * A waiting file exists only here: the server hears of it when its turn comes, and decides
 * then whether it fits. Each upload keeps the File it sends, so this tab can play its own
 * copy of the video instead of streaming back what it uploaded (localFile()).
 */
import { uploadFingerprint } from '../shared/upload-index.mjs';
import { formatBytes } from './upload-client.js';

/**
 * @typedef {{kind: 'room', roomId: string} | {kind: 'library', target: any}} UploadDestination
 * @typedef {{
 *   id: string,
 *   file: File,
 *   destination: UploadDestination,
 *   title: string,
 *   state: 'waiting'|'uploading'|'checking'|'done'|'failed',
 *   percent: number,
 *   detail: string,
 *   fingerprint: Promise<string|undefined>,
 *   uploadId: string|null,
 *   serverId: string|null,
 *   playable: boolean,
 *   readyIn: number|null,
 *   item: any,
 *   queueWanted: boolean,
 *   queueRoomId?: string|null,
 *   queueEntryId?: string,
 *   queueing?: boolean,
 *   queueError?: string,
 *   queued: boolean,
 *   checked?: boolean,
 *   remoteCanceled?: boolean,
 *   limits?: any,
 *   error: string,
 *   duplicate: any,
 *   controller: AbortController,
 * }} Transfer
 */

const sha256 = async bytes =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (bytes)))]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');

/** @param {File} file */
export function fileFingerprint(file) {
  return uploadFingerprint(
    file.size,
    async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
    sha256,
  );
}

const base = destination =>
  destination.kind === 'library'
    ? '/api/watch/library/uploads'
    : '/api/watch/rooms/' + encodeURIComponent(destination.roomId) + '/uploads';

/**
 * @param {{
 *   client: {requestJson: (path: string, options?: any) => Promise<any>, uploadChunked: (options: any) => Promise<any>},
 *   onChange: () => void,
 *   onSettled?: (transfer: Transfer) => void,
 * }} options
 */
export function createUploadTransfers({ client, onChange, onSettled }) {
  /** @type {Transfer[]} */
  const transfers = [];
  /** Files this tab sent, by the identity rooms play them under. */
  const files = new Map();
  let running = false;
  // Sample sequentially so later selections cannot overtake earlier copies.
  let sampled = Promise.resolve();
  const targetKey = d =>
    d.kind === 'room' ? base(d) : JSON.stringify([d.target.serverId, d.target.sourceId, d.target.libraryId]);
  const identity = (serverId, mediaId) => serverId + '\n' + mediaId;

  function changed() {
    onChange();
  }

  function startBody(transfer, fingerprint) {
    const { file, destination, title } = transfer;
    return {
      ...(destination.kind === 'library'
        ? {
            serverId: destination.target.serverId,
            sourceId: destination.target.sourceId,
            libraryId: destination.target.libraryId,
          }
        : {}),
      fileName: file.name,
      sizeBytes: file.size,
      ...(fingerprint ? { fingerprint } : {}),
      ...(title ? { title } : {}),
    };
  }

  function fail(transfer, error) {
    transfer.state = 'failed';
    transfer.error = error?.name === 'AbortError' ? 'Upload cancelled.' : error?.message || 'Upload failed.';
    transfer.duplicate = error?.response?.duplicate || null;
  }

  /** Whether the server already has this file, asked before any of it is sent. */
  async function checkDuplicate(transfer) {
    const fingerprint = await transfer.fingerprint;
    if (!fingerprint || transfer.state !== 'waiting') return;
    const { destination, file } = transfer;
    try {
      const { duplicate } = await client.requestJson(base(destination) + '/check', {
        method: 'POST',
        body: startBody(transfer, fingerprint),
      });
      if (!duplicate || transfer.state !== 'waiting') return;
      transfer.state = 'failed';
      transfer.error =
        duplicate.state === 'uploading'
          ? 'This video is already uploading.'
          : duplicate.scope === 'saved'
            ? 'This video is already saved in Uploads.'
            : 'This video is already in this room.';
      transfer.duplicate = duplicate;
      // The same file is already there: this tab can play it from its own copy too.
      if (duplicate.item && !file.readChunk) files.set(identity(duplicate.item.serverId, duplicate.item.id), file);
      changed();
    } catch {
      /* The start request checks again; a failed check does not hold the file back. */
    }
  }

  async function run(transfer) {
    const { file, destination } = transfer;
    transfer.state = 'uploading';
    transfer.detail = '0 B / ' + formatBytes(file.size) + ' · 0%';
    changed();
    const url = base(destination);
    const fingerprint = await transfer.fingerprint;
    try {
      const completed = await client.uploadChunked({
        startUrl: url + '/start',
        startBody: startBody(transfer, fingerprint),
        chunkUrl: (id, offset) => url + '/' + encodeURIComponent(id) + '/chunk?offset=' + offset,
        completeUrl: id => url + '/' + encodeURIComponent(id) + '/complete',
        file,
        signal: transfer.controller.signal,
        onStart: started => {
          transfer.uploadId = started.uploadId;
          transfer.serverId = started.serverId || null;
          if (started.title) transfer.title = started.title;
          if (started.serverId && !file.readChunk)
            files.set(identity(started.serverId, started.mediaId || started.uploadId), file);
          if (transfer.queueWanted) void queue(transfer).catch(() => {});
          changed();
        },
        onProgress: (sent, total) => {
          if (transfer.state !== 'uploading') return;
          transfer.percent = Math.min(100, Math.round((sent / total) * 100));
          transfer.detail = formatBytes(sent) + ' / ' + formatBytes(total) + ' · ' + transfer.percent + '%';
          changed();
        },
        onChunk: result => {
          if (transfer.state !== 'uploading' || !result) return;
          transfer.readyIn = Number.isFinite(result.readyIn) ? result.readyIn : null;
          if (result.playable && !transfer.playable) {
            transfer.playable = true;
            if (result.item) transfer.item = result.item;
          }
          changed();
        },
        onVerifying: () => {
          transfer.state = 'checking';
          transfer.detail = formatBytes(file.size) + ' uploaded · Checking video streams…';
          changed();
        },
      });
      transfer.item = completed.item || transfer.item;
      if (transfer.item && !file.readChunk) files.set(identity(transfer.item.serverId, transfer.item.id), file);
      transfer.state = 'done';
      transfer.limits = completed.limits;
    } catch (error) {
      const published = transfer.uploadId && (await cancelRemote(transfer));
      if (destination.kind === 'room' && published?.item && published.item.id === transfer.uploadId) {
        transfer.item = published.item;
        transfer.limits = published.limits;
        transfer.state = 'done';
        if (!file.readChunk) files.set(identity(transfer.item.serverId, transfer.item.id), file);
      } else {
        if (transfer.serverId) files.delete(identity(transfer.serverId, transfer.uploadId));
        fail(transfer, error);
      }
    }
    changed();
    onSettled?.(transfer);
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const next = transfers.find(transfer => transfer.state === 'waiting');
        if (!next?.checked) return;
        await run(next);
      }
    } finally {
      running = false;
    }
  }

  async function cancelRemote(transfer) {
    if (!transfer.uploadId || transfer.remoteCanceled) return;
    transfer.remoteCanceled = true;
    try {
      return await client.requestJson(base(transfer.destination) + '/' + encodeURIComponent(transfer.uploadId), {
        method: 'DELETE',
        timeoutMs: 8000,
      });
    } catch {
      /* The server may already have removed the partial upload. */
    }
  }

  async function queue(transfer, roomId) {
    transfer.queueWanted = true;
    transfer.queueRoomId ||= roomId || (transfer.destination.kind === 'room' ? transfer.destination.roomId : null);
    if (!transfer.uploadId || transfer.queued || transfer.queueing) {
      changed();
      return;
    }
    transfer.queueing = true;
    changed();
    try {
      const { destination } = transfer;
      const result = await client.requestJson(
        base(destination) + '/' + encodeURIComponent(transfer.uploadId) + '/queue',
        {
          method: 'POST',
          body: destination.kind === 'library' ? { roomId: transfer.queueRoomId } : {},
        },
      );
      transfer.queueEntryId = result.queueEntryId;
      transfer.queued = true;
    } catch (error) {
      transfer.queueError = error?.message || 'Could not add to queue.';
      throw error;
    } finally {
      transfer.queueWanted = false;
      transfer.queueing = false;
      changed();
    }
  }

  return {
    /** @returns {readonly Transfer[]} */
    get list() {
      return transfers;
    },
    /**
     * Adds a file to the line. A file already waiting or uploading here is refused at once.
     * @param {File} file @param {UploadDestination} destination @param {{title?: string}} [options]
     */
    add(file, destination, { title = '' } = {}) {
      const fingerprint = sampled.then(() => fileFingerprint(file)).catch(() => undefined);
      sampled = fingerprint.then(() => {});
      /** @type {Transfer} */
      const transfer = {
        id: crypto.randomUUID(),
        file,
        destination,
        title: title || file.name.replace(/\.[^.]+$/, '') || 'video',
        state: 'waiting',
        percent: 0,
        detail: 'Waiting to upload · ' + formatBytes(file.size),
        fingerprint,
        uploadId: null,
        serverId: null,
        playable: false,
        readyIn: null,
        item: null,
        queueWanted: false,
        queued: false,
        error: '',
        duplicate: null,
        controller: new AbortController(),
      };
      // Capture competitors at selection time, even if one finishes while we sample.
      const earlier = transfers.filter(
        other =>
          other.file.size === file.size &&
          targetKey(other.destination) === targetKey(destination) &&
          ['waiting', 'uploading', 'checking'].includes(other.state),
      );
      transfers.push(transfer);
      changed();
      void (async () => {
        const mine = await fingerprint;
        if (!transfers.includes(transfer)) return;
        for (const other of earlier) {
          if (mine === undefined) break;
          if ((await other.fingerprint) !== mine || !transfers.includes(other) || other.state === 'failed') continue;
          transfer.state = 'failed';
          transfer.error = 'This video is already in your uploads.';
          changed();
          void pump();
          return;
        }
        if (!transfers.includes(transfer)) return;
        await checkDuplicate(transfer);
        transfer.checked = true;
        void pump();
      })();
      return transfer;
    },
    /** Stops an upload, or takes a waiting file out of the line. @param {Transfer} transfer */
    async cancel(transfer) {
      if (transfer.state === 'waiting') {
        transfers.splice(transfers.indexOf(transfer), 1);
        void pump();
        changed();
        return;
      }
      if (transfer.state !== 'uploading' && transfer.state !== 'checking') return;
      transfer.controller.abort();
      transfer.detail = 'Cancelling…';
      changed();
      await cancelRemote(transfer);
    },
    /** Takes a finished or failed upload off the list. @param {Transfer} transfer */
    dismiss(transfer) {
      if (transfer.state !== 'done' && transfer.state !== 'failed') return;
      transfers.splice(transfers.indexOf(transfer), 1);
      changed();
    },
    /** Queues it in its room now, or as soon as the server has started it. */
    queue,
    /** Cancels every upload headed for a room this tab can no longer upload to. @param {(roomId: string) => boolean} keep */
    async leaveRooms(keep) {
      for (const transfer of [...transfers]) {
        if (transfer.destination.kind === 'room' && !keep(transfer.destination.roomId)) {
          if (transfer.state === 'waiting') transfers.splice(transfers.indexOf(transfer), 1);
          else await this.cancel(transfer);
        }
      }
      void pump();
      changed();
    },
    /** Whether a file is still waiting or being sent. */
    get busy() {
      return transfers.some(transfer => ['waiting', 'uploading', 'checking'].includes(transfer.state));
    },
    /** The upload under way and how many wait behind it, for the queue header's Upload button. */
    get progress() {
      const active = transfers.find(transfer => transfer.state === 'uploading' || transfer.state === 'checking');
      const waiting = transfers.filter(transfer => transfer.state === 'waiting').length;
      return active
        ? {
            active: true,
            percent: active.percent,
            indeterminate: active.state === 'checking',
            playable: active.playable,
            phase:
              (active.state === 'checking' ? 'Checking video' : 'Uploading') +
              (waiting ? ' · ' + waiting + ' waiting' : ''),
          }
        : { active: false, percent: 0, indeterminate: false, playable: false, phase: '' };
    },
    /** The File this tab uploaded as a video, if it still has it. @param {string} serverId @param {string} mediaId */
    localFile(serverId, mediaId) {
      return files.get(identity(serverId, mediaId));
    },
    /** Lets go of a video's File once the server no longer has it. @param {string} serverId @param {string} mediaId */
    forget(serverId, mediaId) {
      files.delete(identity(serverId, mediaId));
      // A completed transfer (or a duplicate pointing at it) can still
      // advertise Play and Queue in either upload dialog.
      const before = transfers.length;
      for (let i = before - 1; i >= 0; i--) {
        const transfer = transfers[i];
        if (transfer.state !== 'done' && transfer.state !== 'failed') continue;
        const item = transfer.item || transfer.duplicate?.item;
        if (item?.serverId === serverId && item.id === mediaId) transfers.splice(i, 1);
      }
      if (before !== transfers.length) changed();
    },
  };
}
