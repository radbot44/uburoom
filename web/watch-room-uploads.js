/* Host-only room file uploads dialog; upload-first over chunked HTTP, safe DOM only. */
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';

const ACCEPT = '.mp4,.m4v,.mov,.webm,.mkv,.ts,.m2ts,.avi,.mpg,.mpeg,.wmv,video/*';

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1073741824) return (n / 1073741824).toFixed(n >= 10 * 1073741824 ? 0 : 1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(n >= 100 * 1048576 ? 0 : 1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return h + ':' + String(m % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  return m + ':' + String(s % 60).padStart(2, '0');
}

function formatRemaining(expiresAt) {
  const ms = Math.max(0, Number(expiresAt || 0) - Date.now());
  const hours = Math.ceil(ms / 3600000);
  if (hours <= 1) return 'Expires in <1h';
  return 'Expires in ' + hours + 'h';
}

function mount({ getState, getToken, getCsrf, addToQueue, playNow, returnToVideo, doc = document }) {
  function node(tag, parent, text, className) {
    const el = doc.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    parent?.append(el);
    return el;
  }

  const dialog = node('dialog', doc.body, undefined, 'watch-dialog room-uploads-dialog');
  dialog.id = 'room-uploads-dialog';
  dialog.setAttribute('aria-labelledby', 'room-uploads-title');

  const header = node('header', dialog);
  const titleEl = node('h2', header, 'Add a file to this room');
  titleEl.id = 'room-uploads-title';
  const closeBtn = node('button', header, undefined, 'icon-button');
  closeBtn.id = 'room-uploads-close';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.title = 'Close';
  closeBtn.append(uburoomIcons.icon(doc, 'close'));

  const limitsEl = node('p', dialog, '', 'hint room-uploads-limits');
  limitsEl.id = 'room-uploads-limits';

  const errorEl = node('p', dialog, '', 'room-upload-error');
  errorEl.id = 'room-upload-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const dropzone = node('div', dialog, undefined, 'room-upload-dropzone');
  dropzone.id = 'room-upload-dropzone';
  const fileInput = node('input', dropzone);
  fileInput.id = 'room-upload-input';
  fileInput.type = 'file';
  fileInput.accept = ACCEPT;
  fileInput.hidden = true;
  const chooseBtn = node('button', dropzone, undefined, 'primary room-upload-choose');
  chooseBtn.id = 'room-upload-choose';
  chooseBtn.type = 'button';
  chooseBtn.append(uburoomIcons.icon(doc, 'upload'));
  node('span', chooseBtn, 'Choose video file');
  node('p', dropzone, 'Or drop a video file here', 'hint room-upload-drop-hint');

  const activeBox = node('section', dialog, undefined, 'room-upload-active settings-panel');
  activeBox.id = 'room-upload-active';
  activeBox.hidden = true;
  activeBox.setAttribute('aria-live', 'polite');
  const activeHead = node('div', activeBox, undefined, 'room-upload-active-head');
  const filenameEl = node('strong', activeHead, '', 'room-upload-filename');
  filenameEl.id = 'room-upload-filename';
  const phaseEl = node('span', activeHead, '', 'hint room-upload-phase');
  phaseEl.id = 'room-upload-phase';
  const progressEl = node('progress', activeBox, undefined, 'room-upload-progress');
  progressEl.id = 'room-upload-progress';
  progressEl.max = 100;
  progressEl.value = 0;
  const activeFoot = node('div', activeBox, undefined, 'room-upload-active-foot');
  const bytesEl = node('span', activeFoot, '', 'hint room-upload-bytes');
  bytesEl.id = 'room-upload-bytes';
  const cancelBtn = node('button', activeFoot, 'Cancel', 'quiet');
  cancelBtn.id = 'room-upload-cancel';
  cancelBtn.type = 'button';

  const filesSection = node('section', dialog, undefined, 'room-upload-files-section');
  filesSection.id = 'room-upload-files-section';
  const filesHead = node('div', filesSection, undefined, 'room-upload-files-head');
  node('h3', filesHead, 'Uploaded to this room');
  const quotaEl = node('span', filesHead, '', 'hint room-upload-quota');
  quotaEl.id = 'room-upload-quota';
  const emptyEl = node('p', filesSection, 'No uploaded files in this room yet.', 'hint room-upload-empty');
  emptyEl.id = 'room-upload-empty';
  const listEl = node('div', filesSection, undefined, 'room-upload-list');
  listEl.id = 'room-upload-list';

  let openRoomId = null;
  let loadGeneration = 0;
  let snapshot = { items: [], usedBytes: 0, limits: null };
  let activeUpload = null;
  let actionBusy = false;

  uburoomDialogs.register(dialog, { busy: () => Boolean(activeUpload || actionBusy) });
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (activeUpload || actionBusy)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  closeBtn.addEventListener('click', () => {
    if (activeUpload || actionBusy) return;
    uburoomDialogs.close(dialog, 'close');
  });

  function authHeaders(write = false) {
    const headers = {};
    const token = getToken?.();
    if (token) headers.Authorization = 'Bearer ' + token;
    if (write) {
      const csrf = getCsrf?.();
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    return headers;
  }

  async function requestJson(path, { method = 'GET', body, signal, timeoutMs = 15000 } = {}) {
    const write = method !== 'GET' && method !== 'HEAD';
    const headers = authHeaders(write);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: combinedSignal,
    });
    let value = {};
    try {
      value = await response.json();
    } catch {}
    if (!response.ok) {
      throw Object.assign(new Error(value.error || 'Request failed'), { status: response.status, response: value });
    }
    return value;
  }

  function sendChunk(path, chunk, { onProgress, signal }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => {
        try {
          xhr.abort();
        } catch {}
        done(reject, Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' }));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });

      xhr.open('PUT', path, true);
      xhr.timeout = 120000;
      const headers = authHeaders(true);
      headers['Content-Type'] = 'application/octet-stream';
      for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
      xhr.upload.onprogress = event => {
        if (event.lengthComputable && onProgress) onProgress(event.loaded);
      };
      xhr.onload = () => {
        let value = {};
        try {
          value = JSON.parse(xhr.responseText || '{}');
        } catch {}
        if (xhr.status >= 200 && xhr.status < 300) {
          done(resolve, value);
        } else {
          done(
            reject,
            Object.assign(new Error(value.error || 'Upload failed'), { status: xhr.status, response: value }),
          );
        }
      };
      xhr.onerror = () => done(reject, new Error('Network error while uploading chunk.'));
      xhr.ontimeout = () => done(reject, new Error('Chunk upload timed out.'));
      xhr.onabort = () => done(reject, Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' }));
      xhr.send(chunk);
    });
  }

  function setError(message) {
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function renderLimits() {
    const limits = snapshot.limits;
    if (!limits) {
      limitsEl.textContent = 'Only available in this room.';
      quotaEl.textContent = '';
      return;
    }
    const maxFile = formatBytes(limits.maxFileBytes);
    const hours = limits.expireHours;
    const expiry = hours === 1 ? '1 hour' : hours + ' hours';
    limitsEl.textContent =
      'Up to ' + maxFile + ' · Expires when the room closes or after ' + expiry + ' · Only in this room';
    quotaEl.textContent = formatBytes(snapshot.usedBytes) + ' / ' + formatBytes(limits.maxTotalBytes) + ' used';
  }

  function renderActive() {
    const uploading = Boolean(activeUpload);
    dropzone.hidden = uploading;
    activeBox.hidden = !uploading;
    closeBtn.disabled = uploading || actionBusy;
    if (!uploading) return;
    filenameEl.textContent = activeUpload.filename;
    phaseEl.textContent = activeUpload.phase;
    if (activeUpload.indeterminate) {
      progressEl.removeAttribute('value');
    } else {
      progressEl.max = 100;
      progressEl.value = activeUpload.percent;
    }
    bytesEl.textContent = activeUpload.detail;
    cancelBtn.disabled = activeUpload.cancelling;
  }

  function queuePayload(item) {
    return {
      id: item.id,
      mediaId: item.id,
      serverId: item.serverId,
      type: 'movie',
      title: item.title,
      duration: item.duration,
      hasPoster: false,
      thumb: 'none',
    };
  }

  function renderList() {
    renderLimits();
    const state = getState?.();
    const items = snapshot.items || [];
    emptyEl.hidden = items.length > 0;
    const existingRows = new Map(
      [...listEl.querySelectorAll(':scope > .room-upload-item')].map(el => [el.dataset.uploadId, el]),
    );
    const wantedIds = new Set(items.map(item => String(item.id)));
    for (const [id, el] of existingRows) {
      if (!wantedIds.has(id)) el.remove();
    }
    let cursor = listEl.firstChild;
    const playingId = state?.mediaId;
    const canQueue = Boolean(state?.capabilities?.addQueue);
    const canChoose = Boolean(state?.capabilities?.chooseMedia);
    const disableActions = Boolean(activeUpload || actionBusy);

    for (const item of items) {
      const id = String(item.id);
      const isPlaying = playingId === id || Boolean(item.playing);
      const isQueued = Boolean(item.queued);
      const metaText = [formatDuration(item.duration), formatBytes(item.sizeBytes), formatRemaining(item.expiresAt)]
        .filter(Boolean)
        .join(' · ');
      const sig = JSON.stringify([id, item.title, metaText, isPlaying, isQueued, canQueue, canChoose, disableActions]);
      let row = existingRows.get(id);
      if (!row || row.dataset.signature !== sig) {
        const nextRow = node('article', null, undefined, 'room-upload-item');
        nextRow.dataset.uploadId = id;
        nextRow.dataset.signature = sig;

        const info = node('div', nextRow, undefined, 'room-upload-item-info');
        const titleRow = node('div', info, undefined, 'room-upload-item-title-row');
        node('strong', titleRow, item.title, 'room-upload-item-title');
        if (isPlaying) node('span', titleRow, 'Playing', 'room-upload-playing-badge');
        node('span', info, metaText, 'hint room-upload-item-meta');

        const actions = node('div', nextRow, undefined, 'room-upload-item-actions');
        const queueBtn = node('button', actions, undefined, 'quiet');
        queueBtn.type = 'button';
        queueBtn.dataset.action = 'queue';
        queueBtn.disabled = disableActions || !canQueue;
        queueBtn.append(uburoomIcons.icon(doc, 'queue'));
        node('span', queueBtn, 'Add to queue');
        queueBtn.addEventListener('click', () => void handleAddToQueue(item, queueBtn));

        const playBtn = node('button', actions, undefined, 'primary');
        playBtn.type = 'button';
        playBtn.dataset.action = 'play';
        playBtn.disabled = disableActions || !canChoose;
        playBtn.append(uburoomIcons.icon(doc, 'play'));
        node('span', playBtn, 'Play now');
        playBtn.addEventListener('click', () => void handlePlayNow(item, playBtn));

        const removeBtn = node('button', actions, undefined, 'icon-button');
        removeBtn.type = 'button';
        removeBtn.dataset.action = 'remove';
        removeBtn.setAttribute('aria-label', 'Remove ' + item.title);
        removeBtn.title = isPlaying
          ? 'Stop playback before removing this file'
          : isQueued
            ? 'Remove this file from the queue before deleting it'
            : 'Remove file';
        removeBtn.disabled = disableActions || isPlaying || isQueued;
        removeBtn.append(uburoomIcons.icon(doc, 'trash'));
        removeBtn.addEventListener('click', () => void handleRemove(item, removeBtn));

        if (row) {
          if (cursor === row) cursor = nextRow;
          row.replaceWith(nextRow);
        }
        row = nextRow;
      }
      if (row !== cursor) listEl.insertBefore(row, cursor);
      cursor = row.nextSibling;
    }
  }

  async function refreshList(ticket = loadGeneration) {
    const roomId = openRoomId;
    if (!roomId) return;
    try {
      const data = await requestJson('/api/watch/rooms/' + encodeURIComponent(roomId) + '/uploads');
      if (ticket !== loadGeneration || openRoomId !== roomId) return;
      snapshot = {
        items: Array.isArray(data.uploads) ? data.uploads : [],
        usedBytes: Number(data.limits?.usedBytes) || 0,
        limits: data.limits || snapshot.limits,
      };
      renderList();
    } catch (error) {
      if (ticket !== loadGeneration || openRoomId !== roomId) return;
      setError(error.message);
    }
  }

  async function handleAddToQueue(item, trigger) {
    if (actionBusy || activeUpload) return;
    setError('');
    actionBusy = true;
    renderActive();
    renderList();
    try {
      await addToQueue(queuePayload(item), trigger);
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      actionBusy = false;
      renderActive();
      renderList();
    }
  }

  async function handlePlayNow(item, trigger) {
    if (actionBusy || activeUpload) return;
    setError('');
    actionBusy = true;
    renderActive();
    renderList();
    try {
      await playNow(queuePayload(item));
      actionBusy = false;
      renderActive();
      uburoomDialogs.close(dialog, 'play');
      returnToVideo?.();
    } catch (error) {
      actionBusy = false;
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
      renderActive();
      renderList();
    }
  }

  async function handleRemove(item, trigger) {
    if (actionBusy || activeUpload || !openRoomId) return;
    setError('');
    actionBusy = true;
    renderActive();
    renderList();
    try {
      await requestJson(
        '/api/watch/rooms/' + encodeURIComponent(openRoomId) + '/uploads/' + encodeURIComponent(item.id),
        { method: 'DELETE' },
      );
      await refreshList();
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      actionBusy = false;
      renderActive();
      renderList();
    }
  }

  async function cancelRemoteUpload(roomId, uploadId) {
    if (!roomId || !uploadId) return;
    try {
      await requestJson('/api/watch/rooms/' + encodeURIComponent(roomId) + '/uploads/' + encodeURIComponent(uploadId), {
        method: 'DELETE',
        timeoutMs: 8000,
      });
    } catch {
      /* Ignore cleanup races if the server already removed the partial upload. */
    }
  }

  async function cancelActiveUpload(reason = 'Upload cancelled.') {
    const current = activeUpload;
    if (!current || current.cancelling) return;
    current.cancelling = true;
    current.phase = 'Cancelling…';
    current.detail = reason;
    renderActive();
    current.controller.abort();
    if (current.uploadId) await cancelRemoteUpload(current.roomId, current.uploadId);
  }

  async function uploadFile(file) {
    const roomId = openRoomId;
    if (!file || !roomId || activeUpload || actionBusy) return;
    setError('');
    if (!file.size) {
      setError('Selected file is empty.');
      return;
    }
    const maxFileBytes = snapshot.limits?.maxFileBytes;
    if (maxFileBytes && file.size > maxFileBytes) {
      setError('File exceeds the ' + formatBytes(maxFileBytes) + ' limit.');
      return;
    }

    const controller = new AbortController();
    const state = {
      roomId,
      uploadId: null,
      filename: file.name || 'video',
      size: file.size,
      phase: 'Uploading…',
      percent: 0,
      indeterminate: false,
      detail: '0 B / ' + formatBytes(file.size) + ' · 0%',
      controller,
      cancelling: false,
    };
    activeUpload = state;
    renderActive();
    renderList();

    const base = '/api/watch/rooms/' + encodeURIComponent(roomId) + '/uploads';
    try {
      const started = await requestJson(base + '/start', {
        method: 'POST',
        body: { fileName: file.name, sizeBytes: file.size },
        signal: controller.signal,
      });
      state.uploadId = started.uploadId;
      const chunkBytes = Math.max(65536, Number(started.chunkBytes) || 8 * 1024 * 1024);

      let offset = 0;
      while (offset < file.size) {
        if (controller.signal.aborted) throw Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' });
        const end = Math.min(offset + chunkBytes, file.size);
        const chunk = file.slice(offset, end);
        const baseOffset = offset;
        const result = await sendChunk(
          base + '/' + encodeURIComponent(state.uploadId) + '/chunk?offset=' + offset,
          chunk,
          {
            signal: controller.signal,
            onProgress: loaded => {
              if (activeUpload !== state || state.cancelling) return;
              const sent = Math.min(file.size, baseOffset + loaded);
              const pct = Math.min(100, Math.round((sent / file.size) * 100));
              state.percent = pct;
              state.detail = formatBytes(sent) + ' / ' + formatBytes(file.size) + ' · ' + pct + '%';
              renderActive();
            },
          },
        );
        offset = Number(result.receivedBytes) || end;
        const pct = Math.min(100, Math.round((offset / file.size) * 100));
        state.percent = pct;
        state.detail = formatBytes(offset) + ' / ' + formatBytes(file.size) + ' · ' + pct + '%';
        renderActive();
      }

      if (controller.signal.aborted) throw Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' });
      state.phase = 'Verifying video…';
      state.indeterminate = true;
      state.detail = formatBytes(file.size) + ' uploaded · Checking video streams…';
      renderActive();

      const completed = await requestJson(base + '/' + encodeURIComponent(state.uploadId) + '/complete', {
        method: 'POST',
        body: {},
        signal: controller.signal,
        timeoutMs: 60000,
      });
      activeUpload = null;
      renderActive();
      await refreshList();
      const createdId = completed.item?.id;
      if (createdId && dialog.open) {
        const createdPlayBtn = listEl.querySelector(
          '.room-upload-item[data-upload-id="' + createdId + '"] button[data-action="play"]',
        );
        createdPlayBtn?.focus({ preventScroll: true });
      }
    } catch (error) {
      const wasCancelled = state.cancelling || error?.name === 'AbortError';
      if (state.uploadId) await cancelRemoteUpload(roomId, state.uploadId);
      if (activeUpload === state) activeUpload = null;
      renderActive();
      if (wasCancelled) {
        setError('Upload cancelled.');
      } else {
        setError(error?.message || 'Upload failed.');
      }
      await refreshList();
    } finally {
      fileInput.value = '';
    }
  }

  chooseBtn.addEventListener('click', () => {
    if (activeUpload || actionBusy) return;
    fileInput.click();
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void uploadFile(file);
  });
  cancelBtn.addEventListener('click', () => {
    void cancelActiveUpload();
  });

  dropzone.addEventListener('dragover', event => {
    event.preventDefault();
    if (!activeUpload && !actionBusy) dropzone.dataset.drag = 'true';
  });
  dropzone.addEventListener('dragleave', event => {
    if (!dropzone.contains(event.relatedTarget)) delete dropzone.dataset.drag;
  });
  dropzone.addEventListener('drop', event => {
    event.preventDefault();
    delete dropzone.dataset.drag;
    const file = event.dataTransfer?.files?.[0];
    if (file) void uploadFile(file);
  });

  async function open(trigger) {
    const state = getState?.();
    if (!state?.durable || !state.id || !state.canUploadFiles) return;
    openRoomId = state.id;
    loadGeneration++;
    setError('');
    renderActive();
    renderList();
    uburoomDialogs.open(dialog, { trigger, focus: closeBtn });
    await refreshList(loadGeneration);
  }

  function syncRoomState(state) {
    if (!dialog.open) return;
    if (!state?.durable || state.id !== openRoomId || !state.canUploadFiles) {
      if (activeUpload) void cancelActiveUpload('Room access changed.');
      openRoomId = null;
      uburoomDialogs.close(dialog, 'room-changed');
      return;
    }
    renderList();
  }

  return {
    open,
    syncRoomState,
    dialog,
  };
}

export { mount };
