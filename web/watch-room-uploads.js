/* Unified chunked HTTP upload dialog for temporary room uploads and writable folder libraries. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { ACCEPT, formatBytes, formatDuration, createUploadClient } from './upload-client.js';

function formatRemaining(expiresAt) {
  const ms = Math.max(0, Number(expiresAt || 0) - Date.now());
  const hours = Math.ceil(ms / 3600000);
  if (hours <= 1) return 'Expires in <1h';
  return 'Expires in ' + hours + 'h';
}

const targetKey = target => `${target.serverId}::${target.libraryId}`;

function mount({
  getState,
  getToken,
  getCsrf,
  addToQueue,
  playNow,
  suggestMedia,
  openLibraryItem,
  onLibraryUploaded,
  returnToVideo,
  doc = document,
}) {
  const client = createUploadClient({ getToken, getCsrf });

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

  // Destination picker (shown only in room mode when the user has >1 upload destination).
  const destWrap = node('div', dialog, undefined, 'room-upload-dest');
  destWrap.id = 'room-upload-dest';
  destWrap.hidden = true;
  const destLabel = node('label', destWrap, undefined, 'room-upload-field');
  node('span', destLabel, 'Save to');
  const destSelect = node('select', destLabel);
  destSelect.id = 'room-upload-dest-select';

  const limitsEl = node('p', dialog, '', 'hint room-uploads-limits');
  limitsEl.id = 'room-uploads-limits';

  const errorEl = node('p', dialog, '', 'room-upload-error');
  errorEl.id = 'room-upload-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  // Optional title input (shown when uploading to a writable library).
  const titleWrap = node('label', dialog, undefined, 'room-upload-field room-upload-title-field');
  titleWrap.id = 'room-upload-title-wrap';
  titleWrap.hidden = true;
  node('span', titleWrap, 'Title (optional)');
  const titleInput = node('input', titleWrap);
  titleInput.id = 'room-upload-title-input';
  titleInput.type = 'text';
  titleInput.maxLength = 140;
  titleInput.autocomplete = 'off';
  titleInput.placeholder = 'Defaults to file name';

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
  const chooseLabel = node('span', chooseBtn, 'Choose video file');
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

  // Confirmation card after a library upload finishes (quick Play / Queue / Suggest / Open).
  const resultBox = node('section', dialog, undefined, 'room-upload-result settings-panel');
  resultBox.id = 'room-upload-result';
  resultBox.hidden = true;
  resultBox.setAttribute('aria-live', 'polite');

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

  // Dialog state
  let mode = 'room'; // 'room' | 'library'
  let openRoomId = null;
  let fixedTarget = null;
  let loadGeneration = 0;
  let canTempRoom = false;
  let libraryTargets = [];
  let selectedDestination = 'room'; // 'room' or targetKey(target)
  let snapshot = { items: [], usedBytes: 0, limits: null };
  let activeUpload = null;
  let lastLibraryResult = null;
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

  function currentTarget() {
    if (mode === 'library') return fixedTarget;
    if (selectedDestination === 'room') return null;
    return libraryTargets.find(t => targetKey(t) === selectedDestination) || null;
  }

  function isLibraryMode() {
    return mode === 'library' || selectedDestination !== 'room';
  }

  function setError(message) {
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function renderDestinations() {
    if (mode === 'library') {
      destWrap.hidden = true;
      titleEl.textContent = fixedTarget ? 'Upload to ' + fixedTarget.name : 'Upload to library';
      return;
    }
    const options = [];
    if (canTempRoom) {
      const hours = snapshot.limits?.expireHours;
      const suffix = hours ? ` (${hours}h)` : '';
      options.push({ value: 'room', label: 'This room only — temporary' + suffix });
    }
    for (const target of libraryTargets) {
      const label = target.sourceName ? `${target.name} (${target.sourceName})` : target.name;
      options.push({ value: targetKey(target), label });
    }
    const valid = options.some(opt => opt.value === selectedDestination);
    if (!valid && options.length) selectedDestination = options[0].value;

    const sig = JSON.stringify(options);
    if (destSelect.dataset.signature !== sig) {
      destSelect.dataset.signature = sig;
      destSelect.replaceChildren();
      for (const opt of options) {
        const el = node('option', destSelect, opt.label);
        el.value = opt.value;
      }
    }
    destSelect.value = selectedDestination;
    destSelect.disabled = Boolean(activeUpload || actionBusy);
    destWrap.hidden = options.length <= 1;

    const target = currentTarget();
    if (!target) {
      titleEl.textContent = 'Add a file to this room';
    } else if (options.length === 1) {
      titleEl.textContent = 'Upload to ' + target.name;
    } else {
      titleEl.textContent = 'Upload a video';
    }
  }

  function renderLimits() {
    const target = currentTarget();
    if (target) {
      const maxFile = formatBytes(target.maxFileBytes);
      const used = formatBytes(target.usedBytes);
      const maxFolder = formatBytes(target.maxFolderBytes);
      limitsEl.textContent = `Up to ${maxFile} · ${used} / ${maxFolder} used · Visible to everyone on this server`;
      chooseLabel.textContent = 'Upload to ' + target.name;
      quotaEl.textContent = '';
      return;
    }
    chooseLabel.textContent = 'Choose video file';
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

  function renderResult() {
    resultBox.replaceChildren();
    if (!lastLibraryResult || !isLibraryMode()) {
      resultBox.hidden = true;
      return;
    }
    resultBox.hidden = false;
    const { item, targetName } = lastLibraryResult;
    const state = getState?.();
    const inDurableRoom = Boolean(state?.durable && state?.id);
    const canChoose = inDurableRoom && Boolean(state?.capabilities?.chooseMedia);
    const canQueue = inDurableRoom && Boolean(state?.capabilities?.addQueue);
    const canSuggest =
      inDurableRoom && !canQueue && Boolean(state?.capabilities?.suggestMedia) && Boolean(suggestMedia);
    const disableActions = Boolean(activeUpload || actionBusy);

    const info = node('div', resultBox, undefined, 'room-upload-item-info');
    node('strong', info, item.title, 'room-upload-item-title');
    node(
      'span',
      info,
      ['Saved to ' + targetName, item.duration ? formatDuration(item.duration) : ''].filter(Boolean).join(' · '),
      'hint room-upload-item-meta',
    );
    const actions = node('div', resultBox, undefined, 'room-upload-item-actions');
    if (canQueue) {
      const queueBtn = node('button', actions, undefined, 'quiet');
      queueBtn.type = 'button';
      queueBtn.dataset.action = 'library-queue';
      queueBtn.disabled = disableActions;
      queueBtn.append(uburoomIcons.icon(doc, 'queue'));
      node('span', queueBtn, 'Add to queue');
      queueBtn.addEventListener('click', () => void handleAddToQueue(libraryQueuePayload(item), queueBtn));
    } else if (canSuggest) {
      const suggestBtn = node('button', actions, undefined, 'quiet');
      suggestBtn.type = 'button';
      suggestBtn.dataset.action = 'library-suggest';
      suggestBtn.disabled = disableActions;
      suggestBtn.append(uburoomIcons.icon(doc, 'queue'));
      node('span', suggestBtn, 'Suggest');
      suggestBtn.addEventListener('click', () => void handleSuggest(item, suggestBtn));
    }
    if (canChoose) {
      const playBtn = node('button', actions, undefined, 'primary');
      playBtn.type = 'button';
      playBtn.dataset.action = 'library-play';
      playBtn.disabled = disableActions;
      playBtn.append(uburoomIcons.icon(doc, 'play'));
      node('span', playBtn, 'Play now');
      playBtn.addEventListener('click', () => void handlePlayNow(libraryQueuePayload(item), playBtn));
    } else if (openLibraryItem && mode === 'library') {
      const openBtn = node('button', actions, 'View details', 'quiet');
      openBtn.type = 'button';
      openBtn.disabled = disableActions;
      openBtn.addEventListener('click', () => {
        uburoomDialogs.close(dialog, 'open-item');
        void openLibraryItem(item);
      });
    }
  }

  function renderActive() {
    const uploading = Boolean(activeUpload);
    const libMode = isLibraryMode();
    renderDestinations();
    renderLimits();
    titleWrap.hidden = uploading || !libMode;
    titleInput.disabled = uploading || actionBusy;
    dropzone.hidden = uploading;
    activeBox.hidden = !uploading;
    filesSection.hidden = mode === 'library' || libMode || !canTempRoom;
    closeBtn.disabled = uploading || actionBusy;
    renderResult();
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

  function libraryQueuePayload(item) {
    return {
      id: item.id,
      mediaId: item.id,
      serverId: item.serverId,
      type: item.type || 'movie',
      title: item.title,
      duration: item.duration || 0,
      hasPoster: Boolean(item.hasPoster),
    };
  }

  function renderList() {
    renderActive();
    if (filesSection.hidden) return;
    const state = getState?.();
    const items = snapshot.items || [];
    emptyEl.hidden = items.length > 0;
    const playingId = state?.mediaId;
    const canQueue = Boolean(state?.capabilities?.addQueue);
    const canChoose = Boolean(state?.capabilities?.chooseMedia);
    const disableActions = Boolean(activeUpload || actionBusy);

    uburoomControls.reconcileList(listEl, items, {
      key: item => String(item.id),
      create(entry) {
        const row = node('article', null, undefined, 'room-upload-item');
        const info = node('div', row, undefined, 'room-upload-item-info');
        const titleRow = node('div', info, undefined, 'room-upload-item-title-row');
        const titleNode = node('strong', titleRow, '', 'room-upload-item-title');
        const metaNode = node('span', info, '', 'hint room-upload-item-meta');

        const actions = node('div', row, undefined, 'room-upload-item-actions');
        const queueBtn = node('button', actions, undefined, 'quiet');
        queueBtn.type = 'button';
        queueBtn.dataset.action = 'queue';
        queueBtn.append(uburoomIcons.icon(doc, 'queue'));
        node('span', queueBtn, 'Add to queue');
        queueBtn.addEventListener('click', () => void handleAddToQueue(queuePayload(entry.item), queueBtn));

        const playBtn = node('button', actions, undefined, 'primary');
        playBtn.type = 'button';
        playBtn.dataset.action = 'play';
        playBtn.append(uburoomIcons.icon(doc, 'play'));
        node('span', playBtn, 'Play now');
        playBtn.addEventListener('click', () => void handlePlayNow(queuePayload(entry.item), playBtn));

        const removeBtn = node('button', actions, undefined, 'icon-button');
        removeBtn.type = 'button';
        removeBtn.dataset.action = 'remove';
        removeBtn.append(uburoomIcons.icon(doc, 'trash'));
        removeBtn.addEventListener('click', () => void handleRemove(entry.item, removeBtn));

        return {
          el: row,
          refs: { titleRow, titleNode, playingBadge: null, metaNode, queueBtn, playBtn, removeBtn },
        };
      },
      patch(entry) {
        const { el: row, item, refs } = entry;
        const id = String(item.id);
        const isPlaying = playingId === id || Boolean(item.playing);
        const isQueued = Boolean(item.queued);
        const metaText = [formatDuration(item.duration), formatBytes(item.sizeBytes), formatRemaining(item.expiresAt)]
          .filter(Boolean)
          .join(' · ');
        if (row.dataset.uploadId !== id) row.dataset.uploadId = id;
        if (refs.titleNode.textContent !== item.title) refs.titleNode.textContent = item.title;
        if (isPlaying) {
          if (!refs.playingBadge)
            refs.playingBadge = node('span', refs.titleRow, 'Playing', 'room-upload-playing-badge');
        } else if (refs.playingBadge) {
          refs.playingBadge.remove();
          refs.playingBadge = null;
        }
        if (refs.metaNode.textContent !== metaText) refs.metaNode.textContent = metaText;
        refs.queueBtn.disabled = disableActions || !canQueue;
        refs.playBtn.disabled = disableActions || !canChoose;
        const removeAria = 'Remove ' + item.title;
        if (refs.removeBtn.getAttribute('aria-label') !== removeAria) {
          refs.removeBtn.setAttribute('aria-label', removeAria);
        }
        const removeTitle = isPlaying
          ? 'Stop playback before removing this file'
          : isQueued
            ? 'Remove this file from the queue before deleting it'
            : 'Remove file';
        if (refs.removeBtn.title !== removeTitle) refs.removeBtn.title = removeTitle;
        refs.removeBtn.disabled = disableActions || isPlaying || isQueued;
      },
    });
  }

  async function fetchTargets() {
    try {
      const data = await client.requestJson('/api/watch/library/uploads/targets');
      return Array.isArray(data.targets) ? data.targets : [];
    } catch {
      return [];
    }
  }

  async function deleteLibraryItem(serverId, mediaId) {
    return client.requestJson(
      '/api/watch/library/items/' + encodeURIComponent(serverId) + '/' + encodeURIComponent(mediaId),
      { method: 'DELETE' },
    );
  }

  async function refreshRoomData(ticket = loadGeneration) {
    const roomId = openRoomId;
    if (mode !== 'room' || !roomId) return;
    const tasks = [];
    if (canTempRoom) {
      tasks.push(
        client
          .requestJson('/api/watch/rooms/' + encodeURIComponent(roomId) + '/uploads')
          .then(data => {
            if (ticket !== loadGeneration || openRoomId !== roomId) return;
            snapshot = {
              items: Array.isArray(data.uploads) ? data.uploads : [],
              usedBytes: Number(data.limits?.usedBytes) || 0,
              limits: data.limits || snapshot.limits,
            };
          })
          .catch(error => {
            if (ticket !== loadGeneration || openRoomId !== roomId) return;
            setError(error.message);
          }),
      );
    }
    tasks.push(
      fetchTargets().then(targets => {
        if (ticket !== loadGeneration || openRoomId !== roomId) return;
        libraryTargets = targets;
      }),
    );
    await Promise.all(tasks);
    if (ticket !== loadGeneration || openRoomId !== roomId) return;
    renderList();
  }

  async function handleAddToQueue(payload, trigger) {
    if (actionBusy || activeUpload) return;
    setError('');
    actionBusy = true;
    renderList();
    try {
      await addToQueue(payload, trigger);
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function handleSuggest(item, trigger) {
    if (actionBusy || activeUpload || !suggestMedia) return;
    setError('');
    actionBusy = true;
    renderList();
    try {
      await suggestMedia(item);
      uburoomPopover.show(trigger, { text: 'Suggested for this room', state: 'ok' });
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function handlePlayNow(payload, trigger) {
    if (actionBusy || activeUpload) return;
    setError('');
    actionBusy = true;
    renderList();
    try {
      await playNow(payload);
      actionBusy = false;
      renderActive();
      uburoomDialogs.close(dialog, 'play');
      returnToVideo?.();
    } catch (error) {
      actionBusy = false;
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
      renderList();
    }
  }

  async function handleRemove(item, trigger) {
    if (actionBusy || activeUpload || !openRoomId) return;
    setError('');
    actionBusy = true;
    renderList();
    try {
      await client.requestJson(
        '/api/watch/rooms/' + encodeURIComponent(openRoomId) + '/uploads/' + encodeURIComponent(item.id),
        { method: 'DELETE' },
      );
      await refreshRoomData();
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function cancelRemoteUpload(upload) {
    if (!upload?.uploadId) return;
    const url =
      upload.kind === 'library'
        ? '/api/watch/library/uploads/' + encodeURIComponent(upload.uploadId)
        : '/api/watch/rooms/' + encodeURIComponent(upload.roomId) + '/uploads/' + encodeURIComponent(upload.uploadId);
    try {
      await client.requestJson(url, { method: 'DELETE', timeoutMs: 8000 });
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
    await cancelRemoteUpload(current);
  }

  async function uploadFile(file) {
    if (!file || activeUpload || actionBusy) return;
    const target = currentTarget();
    const kind = target ? 'library' : 'room';
    const roomId = openRoomId;
    if (kind === 'room' && !roomId) return;

    setError('');
    if (!file.size) {
      setError('Selected file is empty.');
      return;
    }
    const maxFileBytes = target ? target.maxFileBytes : snapshot.limits?.maxFileBytes;
    if (maxFileBytes && file.size > maxFileBytes) {
      setError('File exceeds the ' + formatBytes(maxFileBytes) + ' limit.');
      return;
    }

    const controller = new AbortController();
    const customTitle = kind === 'library' ? titleInput.value.trim() : '';
    const state = {
      kind,
      roomId,
      target,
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
    lastLibraryResult = null;
    renderList();

    const isLib = kind === 'library';
    const base = isLib ? '/api/watch/library/uploads' : '/api/watch/rooms/' + encodeURIComponent(roomId) + '/uploads';

    try {
      const completed = await client.uploadChunked({
        startUrl: base + '/start',
        startBody: isLib
          ? {
              serverId: target.serverId,
              sourceId: target.sourceId,
              libraryId: target.libraryId,
              fileName: file.name,
              sizeBytes: file.size,
              ...(customTitle ? { title: customTitle } : {}),
            }
          : { fileName: file.name, sizeBytes: file.size },
        chunkUrl: (id, offset) => base + '/' + encodeURIComponent(id) + '/chunk?offset=' + offset,
        completeUrl: id => base + '/' + encodeURIComponent(id) + '/complete',
        file,
        signal: controller.signal,
        onStart: started => {
          state.uploadId = started.uploadId;
        },
        onProgress: (sent, total) => {
          if (activeUpload !== state || state.cancelling) return;
          const pct = Math.min(100, Math.round((sent / total) * 100));
          state.percent = pct;
          state.detail = formatBytes(sent) + ' / ' + formatBytes(total) + ' · ' + pct + '%';
          renderActive();
        },
        onVerifying: () => {
          state.phase = 'Verifying video…';
          state.indeterminate = true;
          state.detail = formatBytes(file.size) + ' uploaded · Checking video streams…';
          renderActive();
        },
      });

      activeUpload = null;
      if (isLib) {
        titleInput.value = '';
        if (completed.limits) {
          if (fixedTarget && targetKey(fixedTarget) === targetKey(target))
            fixedTarget = { ...fixedTarget, ...completed.limits };
          libraryTargets = libraryTargets.map(t =>
            targetKey(t) === targetKey(target) ? { ...t, ...completed.limits } : t,
          );
        }
        lastLibraryResult = { item: completed.item, targetName: target.name };
        renderList();
        onLibraryUploaded?.(target);
        const focusBtn = resultBox.querySelector('button[data-action="library-play"], button');
        focusBtn?.focus({ preventScroll: true });
      } else {
        renderActive();
        await refreshRoomData();
        const createdId = completed.item?.id;
        if (createdId && dialog.open) {
          const createdPlayBtn = listEl.querySelector(
            '.room-upload-item[data-upload-id="' + createdId + '"] button[data-action="play"]',
          );
          createdPlayBtn?.focus({ preventScroll: true });
        }
      }
    } catch (error) {
      const wasCancelled = state.cancelling || error?.name === 'AbortError';
      if (state.uploadId) await cancelRemoteUpload(state);
      if (activeUpload === state) activeUpload = null;
      renderActive();
      if (wasCancelled) {
        setError('Upload cancelled.');
      } else {
        setError(error?.message || 'Upload failed.');
      }
      if (!isLib) await refreshRoomData();
    } finally {
      fileInput.value = '';
    }
  }

  destSelect.addEventListener('change', () => {
    if (activeUpload || actionBusy) return;
    selectedDestination = destSelect.value;
    lastLibraryResult = null;
    setError('');
    renderList();
  });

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
    mode = 'room';
    fixedTarget = null;
    openRoomId = state.id;
    canTempRoom = Boolean(state.canUploadRoomFiles ?? state.canUploadFiles);
    // Privacy-safe default inside a room: always start on "This room only (temporary)" when available.
    selectedDestination = canTempRoom ? 'room' : libraryTargets[0] ? targetKey(libraryTargets[0]) : 'room';
    lastLibraryResult = null;
    titleInput.value = '';
    loadGeneration++;
    setError('');
    renderList();
    uburoomDialogs.open(dialog, trigger);
    closeBtn.focus({ preventScroll: true });
    await refreshRoomData(loadGeneration);
  }

  async function openLibrary(target, trigger) {
    if (!target) return;
    mode = 'library';
    openRoomId = null;
    fixedTarget = { ...target };
    selectedDestination = targetKey(target);
    lastLibraryResult = null;
    titleInput.value = '';
    loadGeneration++;
    const ticket = loadGeneration;
    setError('');
    renderList();
    uburoomDialogs.open(dialog, trigger);
    titleInput.focus({ preventScroll: true });
    const fresh = await fetchTargets();
    if (ticket !== loadGeneration || mode !== 'library') return;
    const match = fresh.find(t => targetKey(t) === targetKey(target));
    if (match) fixedTarget = match;
    renderList();
  }

  function syncRoomState(state) {
    if (!dialog.open || mode !== 'room') return;
    if (!state?.durable || state.id !== openRoomId || !state.canUploadFiles) {
      if (activeUpload) void cancelActiveUpload('Room access changed.');
      openRoomId = null;
      uburoomDialogs.close(dialog, 'room-changed');
      return;
    }
    canTempRoom = Boolean(state.canUploadRoomFiles ?? state.canUploadFiles);
    renderList();
  }

  return {
    open,
    openLibrary,
    fetchTargets,
    deleteLibraryItem,
    syncRoomState,
    dialog,
  };
}

export { mount };
