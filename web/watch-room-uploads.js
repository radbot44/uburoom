/* Chunked file uploads for rooms and saved libraries. */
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
  addBulkToQueue,
  playNow,
  suggestMedia,
  openLibraryItem,
  onLibraryUploaded,
  onTransferStateChange,
  returnToVideo,
  resolveYouTubeUrl,
  openYouTubeLink,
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

  const urlSection = node('section', dialog, undefined, 'room-upload-url-section');
  urlSection.id = 'room-upload-url-section';
  const urlField = node('label', urlSection, undefined, 'room-upload-field');
  node('span', urlField, 'Video or YouTube link');
  const urlRow = node('div', urlField, undefined, 'room-upload-url-row');
  const urlInput = node('input', urlRow);
  urlInput.id = 'room-upload-url-input';
  urlInput.type = 'url';
  urlInput.maxLength = 2048;
  urlInput.autocomplete = 'off';
  urlInput.placeholder = 'Paste a video or YouTube link…';
  const urlClearBtn = node('button', urlRow, 'Clear', 'quiet');
  urlClearBtn.id = 'room-upload-url-clear';
  urlClearBtn.type = 'button';
  urlClearBtn.hidden = true;
  const urlPanel = node('div', urlSection, undefined, 'room-upload-url-panel settings-panel');
  urlPanel.id = 'room-upload-url-panel';
  urlPanel.hidden = true;
  const urlStatus = node('p', urlPanel, '', 'hint room-upload-item-meta');
  urlStatus.id = 'room-upload-url-status';
  urlStatus.setAttribute('aria-live', 'polite');
  const urlActions = node('div', urlPanel, undefined, 'room-upload-item-actions');
  urlActions.id = 'room-upload-url-actions';

  const stagedBox = node('section', dialog, undefined, 'room-upload-staged settings-panel');
  stagedBox.id = 'room-upload-staged';
  stagedBox.hidden = true;
  const stagedInfo = node('div', stagedBox, undefined, 'room-upload-item-info');
  const stagedNameEl = node('strong', stagedInfo, '', 'room-upload-item-title');
  stagedNameEl.id = 'room-upload-staged-name';
  const stagedMetaEl = node('span', stagedInfo, '', 'hint room-upload-item-meta');
  stagedMetaEl.id = 'room-upload-staged-meta';
  const stagedActions = node('div', stagedBox, undefined, 'room-upload-item-actions');
  const stagedSubmitBtn = node('button', stagedActions, 'Upload', 'primary');
  stagedSubmitBtn.id = 'room-upload-staged-submit';
  stagedSubmitBtn.type = 'button';
  const stagedClearBtn = node('button', stagedActions, 'Clear', 'quiet');
  stagedClearBtn.id = 'room-upload-staged-clear';
  stagedClearBtn.type = 'button';

  const dropzone = node('div', dialog, undefined, 'room-upload-dropzone');
  dropzone.id = 'room-upload-dropzone';
  const fileInput = node('input', dropzone);
  fileInput.id = 'room-upload-input';
  fileInput.type = 'file';
  fileInput.accept = ACCEPT;
  fileInput.hidden = true;
  node('p', dropzone, 'Drop a video file anywhere', 'hint room-upload-drop-hint');
  const chooseBtn = node('button', dropzone, undefined, 'primary room-upload-choose');
  chooseBtn.id = 'room-upload-choose';
  chooseBtn.type = 'button';
  chooseBtn.append(uburoomIcons.icon(doc, 'upload'));
  const chooseLabel = node('span', chooseBtn, 'Choose video file');

  const screenDrop = node('div', dialog, undefined, 'room-upload-screen-drop');
  screenDrop.hidden = true;
  screenDrop.setAttribute('aria-hidden', 'true');
  const screenDropCard = node('div', screenDrop, undefined, 'room-upload-screen-drop-card');
  screenDropCard.append(uburoomIcons.icon(doc, 'upload'));
  node('span', screenDropCard, 'Drop video file to upload');

  const activeBox = node('section', dialog, undefined, 'room-upload-active room-upload-item settings-panel');
  activeBox.id = 'room-upload-active';
  activeBox.hidden = true;
  activeBox.setAttribute('aria-live', 'polite');
  const activeHead = node('div', activeBox, undefined, 'room-upload-active-head');
  const filenameEl = node('strong', activeHead, '', 'room-upload-filename room-upload-item-title');
  filenameEl.id = 'room-upload-filename';
  const phaseEl = node('span', activeHead, '', 'hint room-upload-phase');
  phaseEl.id = 'room-upload-phase';
  const progressEl = node('progress', activeBox, undefined, 'room-upload-progress');
  progressEl.id = 'room-upload-progress';
  progressEl.max = 100;
  progressEl.value = 0;
  const bytesEl = node('span', activeBox, '', 'hint room-upload-bytes room-upload-item-meta');
  bytesEl.id = 'room-upload-bytes';
  const activeActions = node('div', activeBox, undefined, 'room-upload-item-actions');
  const activeQueueBtn = node('button', activeActions, undefined, 'quiet');
  activeQueueBtn.id = 'room-upload-active-queue';
  activeQueueBtn.type = 'button';
  activeQueueBtn.append(uburoomIcons.icon(doc, 'queue'));
  const activeQueueLabel = node('span', activeQueueBtn, 'Add to queue');
  const activePlayBtn = node('button', activeActions, undefined, 'primary');
  activePlayBtn.id = 'room-upload-active-play';
  activePlayBtn.type = 'button';
  activePlayBtn.append(uburoomIcons.icon(doc, 'play'));
  node('span', activePlayBtn, 'Play now');
  const cancelBtn = node('button', activeActions, 'Cancel', 'quiet');
  cancelBtn.id = 'room-upload-cancel';
  cancelBtn.type = 'button';

  // Confirmation card after a library upload finishes (quick Play / Queue / Suggest / Open).
  const resultBox = node('section', dialog, undefined, 'room-upload-result settings-panel');
  resultBox.id = 'room-upload-result';
  resultBox.hidden = true;
  resultBox.setAttribute('aria-live', 'polite');

  const jobsSection = node('section', dialog, undefined, 'room-upload-jobs');
  jobsSection.id = 'room-upload-jobs';
  jobsSection.hidden = true;
  node('h3', jobsSection, 'Link fetches');
  const jobsList = node('div', jobsSection, undefined, 'room-upload-jobs-list');
  jobsList.id = 'room-upload-jobs-list';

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
  let intakeSnapshot = null;
  let activeUpload = null;
  let lastLibraryResult = null;
  let actionBusy = false;
  let stagedFile = null;
  let urlClassifyTimer = null;
  let urlClassifyController = null;
  let urlClassifyTicket = 0;
  let urlClassified = null; // { url, result, pending }
  let jobPollTimer = null;
  const prevJobStatuses = new Map();
  const retryWebUrls = new Map();

  uburoomDialogs.register(dialog, { busy: () => Boolean(actionBusy) });
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && actionBusy) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  closeBtn.addEventListener('click', () => {
    if (actionBusy) return;
    uburoomDialogs.close(dialog, 'close');
  });

  function notifyTransferState() {
    onTransferStateChange?.(
      activeUpload
        ? {
            active: true,
            percent: activeUpload.percent,
            indeterminate: activeUpload.indeterminate,
            playable: Boolean(activeUpload.playable),
            phase: activeUpload.phase,
          }
        : { active: false, percent: 0, indeterminate: false, playable: false, phase: '' },
    );
  }

  function currentTarget() {
    if (mode === 'library') return fixedTarget;
    if (selectedDestination === 'room') return null;
    const found = libraryTargets.find(t => targetKey(t) === selectedDestination);
    if (found) return found;
    if (
      intakeSnapshot?.managed &&
      intakeSnapshot?.serverId &&
      selectedDestination === `${intakeSnapshot.serverId}::saved`
    ) {
      return {
        managed: true,
        sourceId: intakeSnapshot.sourceId,
        serverId: intakeSnapshot.serverId,
        libraryId: 'saved',
        name: intakeSnapshot.name || 'Uploads',
        maxFileBytes: intakeSnapshot.webLinks?.maxItemBytes || 0,
        usedBytes: 0,
        maxFolderBytes: 0,
      };
    }
    return null;
  }

  function hasUrlDraft() {
    return Boolean(urlInput.value.trim());
  }

  function isYouTubeDraft() {
    return hasUrlDraft() && urlClassified?.result?.kind === 'youtube';
  }

  function isWebDraft() {
    return hasUrlDraft() && urlClassified?.result?.kind === 'web';
  }

  function isLibraryMode() {
    return mode === 'library' || selectedDestination !== 'room';
  }

  function isGenericUploadsName(name) {
    return !name || name.trim().toLowerCase() === 'uploads';
  }

  function canAcceptFiles() {
    if (mode === 'library') {
      return Boolean(fixedTarget || intakeSnapshot?.files?.library);
    }
    return Boolean(canTempRoom || libraryTargets.length > 0);
  }

  function setError(message) {
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function renderDestinations() {
    if (isYouTubeDraft()) {
      destWrap.hidden = true;
      titleEl.textContent = 'YouTube link';
      return;
    }
    const webMode = isWebDraft();
    const webAvail = intakeSnapshot?.webLinks;
    const filesAvail = canAcceptFiles();
    const linksAvail = Boolean(
      intakeSnapshot?.youtube?.configured || intakeSnapshot?.webLinks?.enabled || getState()?.canAddYouTube,
    );
    if (mode === 'library') {
      destWrap.hidden = true;
      if (!filesAvail) {
        titleEl.textContent = 'Add a video link';
      } else if (fixedTarget && !fixedTarget.managed && !isGenericUploadsName(fixedTarget.name)) {
        titleEl.textContent = 'Upload to ' + fixedTarget.name;
      } else {
        titleEl.textContent = linksAvail ? 'Add video or link' : 'Upload a video';
      }
      return;
    }
    const options = [];
    if (webMode) {
      if (webAvail?.canFetchRoom) {
        const hours = intakeSnapshot?.room?.expireHours ?? snapshot.limits?.expireHours;
        const suffix = hours ? ` (${hours}h)` : '';
        options.push({ value: 'room', label: 'This room only — temporary' + suffix });
      }
      if (webAvail?.canFetchSaved && intakeSnapshot?.serverId) {
        options.push({ value: `${intakeSnapshot.serverId}::saved`, label: intakeSnapshot.name || 'Uploads' });
      }
    } else {
      if (canTempRoom) {
        const hours = snapshot.limits?.expireHours;
        const suffix = hours ? ` (${hours}h)` : '';
        options.push({ value: 'room', label: 'This room only — temporary' + suffix });
      }
      for (const target of libraryTargets) {
        const label = target.sourceName ? `${target.name} (${target.sourceName})` : target.name;
        options.push({ value: targetKey(target), label });
      }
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
    destSelect.disabled = Boolean(actionBusy);
    destWrap.hidden = options.length <= 1;

    const target = currentTarget();
    if (!filesAvail) {
      titleEl.textContent = 'Add a video link';
    } else if (webMode && !options.length) {
      titleEl.textContent = 'Fetch a video link';
    } else if (target && !target.managed && !isGenericUploadsName(target.name) && options.length === 1) {
      titleEl.textContent = 'Upload to ' + target.name;
    } else if (linksAvail) {
      titleEl.textContent = 'Add video or link';
    } else if (!target) {
      titleEl.textContent = 'Add a file to this room';
    } else {
      titleEl.textContent = 'Upload a video';
    }
  }

  function renderLimits() {
    const filesAvail = canAcceptFiles();
    if (isYouTubeDraft() || (!isWebDraft() && !filesAvail)) {
      limitsEl.hidden = true;
      quotaEl.textContent = '';
      return;
    }
    limitsEl.hidden = false;
    if (isWebDraft() && intakeSnapshot?.webLinks) {
      const wl = intakeSnapshot.webLinks;
      const scopeText = selectedDestination === 'room' ? 'Only in this room' : 'Visible to everyone on this server';
      if (wl.canFetch && wl.maxItemBytes) {
        limitsEl.textContent = `Up to ${formatBytes(wl.maxItemBytes)} · Max ${wl.maxDurationMinutes}m · ${scopeText}`;
      } else {
        limitsEl.textContent = wl.unavailableReason || 'Web link fetching is unavailable.';
      }
      quotaEl.textContent = '';
      return;
    }
    chooseLabel.textContent = 'Choose video file';
    const target = currentTarget();
    if (target) {
      const maxFile = formatBytes(target.maxFileBytes);
      const used = formatBytes(target.usedBytes);
      const maxFolder = formatBytes(target.maxFolderBytes);
      limitsEl.textContent = `Up to ${maxFile} · ${used} / ${maxFolder} used · Visible to everyone on this server`;
      quotaEl.textContent = '';
      return;
    }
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
    if (!lastLibraryResult || !isLibraryMode()) {
      if (resultBox.childElementCount) resultBox.replaceChildren();
      delete resultBox.dataset.signature;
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
    const disableActions = Boolean(actionBusy);
    const signature = JSON.stringify([
      item.id,
      targetName,
      canChoose,
      canQueue,
      canSuggest,
      disableActions,
      lastLibraryResult.queued,
    ]);
    if (resultBox.dataset.signature === signature) return;
    resultBox.dataset.signature = signature;
    resultBox.replaceChildren();

    const info = node('div', resultBox, undefined, 'room-upload-item-info');
    node('strong', info, item.title, 'room-upload-item-title');
    node(
      'span',
      info,
      ['Saved to ' + targetName, item.duration ? formatDuration(item.duration) : ''].filter(Boolean).join(' · '),
      'hint room-upload-item-meta',
    );
    const actions = node('div', resultBox, undefined, 'room-upload-item-actions');
    if (canQueue && !lastLibraryResult.queued) {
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
    const ytDraft = isYouTubeDraft();
    const webDraft = isWebDraft();
    const filesAvail = canAcceptFiles();
    const ytConfigured = Boolean(intakeSnapshot?.youtube?.configured || getState()?.canAddYouTube);
    const webEnabled = Boolean(intakeSnapshot?.webLinks?.enabled);
    renderDestinations();
    renderLimits();
    urlSection.hidden = mode === 'library' && !fixedTarget?.managed && !ytConfigured && !webEnabled;
    urlInput.disabled = actionBusy;
    urlClearBtn.hidden = !hasUrlDraft() || actionBusy;
    renderUrlPanel();

    titleWrap.hidden = ytDraft || (!webDraft && (!filesAvail || !libMode));
    titleInput.disabled = actionBusy;
    renderStaged();
    dropzone.hidden = !filesAvail || uploading || ytDraft || webDraft || Boolean(stagedFile);
    activeBox.hidden = !uploading;
    renderJobs();
    filesSection.hidden = mode === 'library' || libMode || !canTempRoom || ytDraft;
    closeBtn.disabled = actionBusy;
    renderResult();
    notifyTransferState();
    if (!uploading) return;
    filenameEl.textContent = activeUpload.title || activeUpload.filename;
    phaseEl.textContent = activeUpload.phase;
    if (activeUpload.indeterminate) {
      progressEl.removeAttribute('value');
    } else {
      progressEl.max = 100;
      progressEl.value = activeUpload.percent;
    }
    const readySuffix =
      !activeUpload.playable && Number.isFinite(activeUpload.readyIn) && activeUpload.readyIn > 0
        ? ' · Ready in ~' + Math.max(1, Math.round(activeUpload.readyIn / 60)) + ' min'
        : '';
    bytesEl.textContent = activeUpload.detail + readySuffix;
    const state = getState?.();
    const inSameRoom = Boolean(
      state?.durable && openRoomId && (!activeUpload.roomId || activeUpload.roomId === openRoomId),
    );
    const canQueue = Boolean(
      inSameRoom && state?.capabilities?.addQueue && (activeUpload.kind === 'room' || activeUpload.target?.managed),
    );
    const canChoose = Boolean(inSameRoom && state?.capabilities?.chooseMedia);
    const isPlaying = Boolean(activeUpload.uploadId && state?.mediaId === activeUpload.uploadId);
    activeQueueBtn.hidden = !canQueue;
    activeQueueLabel.textContent = activeUpload.queued ? 'In queue' : 'Add to queue';
    activeQueueBtn.disabled = Boolean(
      !activeUpload.uploadId || activeUpload.queued || activeUpload.cancelling || actionBusy,
    );
    activePlayBtn.hidden = !canChoose;
    activePlayBtn.disabled = Boolean(
      !activeUpload.playable || !activeUpload.uploadId || isPlaying || activeUpload.cancelling || actionBusy,
    );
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
    const disableActions = Boolean(actionBusy);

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
        const promoteBtn = node('button', actions, 'Save to Uploads', 'quiet');
        promoteBtn.type = 'button';
        promoteBtn.addEventListener('click', async () => {
          if (promoteBtn.dataset.confirm !== 'true') {
            promoteBtn.dataset.confirm = 'true';
            promoteBtn.textContent = 'Confirm sharing';
            setError('Everyone with library access will be able to see this video.');
            return;
          }
          actionBusy = true;
          try {
            const result = await client.requestJson(
              '/api/watch/rooms/' +
                encodeURIComponent(openRoomId) +
                '/uploads/' +
                encodeURIComponent(entry.item.id) +
                '/promote',
              { method: 'POST', body: { confirmShared: true } },
            );
            onLibraryUploaded?.({ serverId: result.item.serverId, libraryId: result.item.section });
            await refreshRoomData();
            setError('');
          } catch (error) {
            setError(error.message);
          } finally {
            actionBusy = false;
            promoteBtn.dataset.confirm = 'false';
            promoteBtn.textContent = 'Save to Uploads';
            renderList();
          }
        });

        return {
          el: row,
          refs: { titleRow, titleNode, playingBadge: null, metaNode, queueBtn, playBtn, removeBtn, promoteBtn },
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
        refs.queueBtn.disabled = disableActions || !canQueue || isQueued;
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
        refs.removeBtn.hidden = item.canRemove === false;
        refs.promoteBtn.hidden = !item.canPromote;
        refs.promoteBtn.disabled = disableActions;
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

  async function promoteRoomUpload(roomId, mediaId) {
    return client.requestJson(
      '/api/watch/rooms/' + encodeURIComponent(roomId) + '/uploads/' + encodeURIComponent(mediaId) + '/promote',
      { method: 'POST', body: { confirmShared: true } },
    );
  }

  function clearJobPoll() {
    if (jobPollTimer) {
      clearTimeout(jobPollTimer);
      jobPollTimer = null;
    }
  }

  function scheduleJobPoll(jobs) {
    clearJobPoll();
    if (!dialog.open) return;
    const hasActive = (jobs || []).some(
      j => j.status === 'queued' || j.status === 'fetching' || j.status === 'probing',
    );
    if (!hasActive) return;
    jobPollTimer = setTimeout(() => {
      jobPollTimer = null;
      if (dialog.open) void fetchIntake();
    }, 1500);
  }

  function handleIntakeJobs(data) {
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    let anyBecameReady = false;
    let savedBecameReady = false;
    let managedRoomReady = false;
    for (const job of jobs) {
      const prev = prevJobStatuses.get(job.jobId);
      if (job.status === 'ready') {
        retryWebUrls.delete(job.jobId);
        if (prev && prev !== 'ready') {
          anyBecameReady = true;
          if (job.scope === 'saved') savedBecameReady = true;
          else if (getState()?.managedRoomUploads) managedRoomReady = true;
        }
      }
      prevJobStatuses.set(job.jobId, job.status);
    }
    scheduleJobPoll(jobs);
    if (anyBecameReady) {
      if (savedBecameReady || managedRoomReady) {
        onLibraryUploaded?.({ serverId: data.serverId, libraryId: 'saved' });
      }
      if (mode === 'room' && openRoomId) void refreshRoomData(loadGeneration);
    }
  }

  async function fetchIntakeSnapshot(roomId = openRoomId) {
    try {
      const query = roomId ? '?roomId=' + encodeURIComponent(roomId) : '';
      const data = await client.requestJson('/api/watch/uploads/intake' + query);
      if (roomId === openRoomId || !openRoomId) intakeSnapshot = data;
      return data;
    } catch {
      return intakeSnapshot;
    }
  }

  async function fetchIntake(ticket = loadGeneration) {
    const roomId = openRoomId;
    const data = await fetchIntakeSnapshot(roomId);
    if (!data || ticket !== loadGeneration || openRoomId !== roomId) return intakeSnapshot;
    intakeSnapshot = data;
    handleIntakeJobs(data);
    if (dialog.open) renderList();
    return data;
  }

  function clearStaged() {
    stagedFile = null;
  }

  function clearUrlDraft() {
    if (urlClassifyTimer) {
      clearTimeout(urlClassifyTimer);
      urlClassifyTimer = null;
    }
    urlClassifyController?.abort();
    urlClassifyController = null;
    urlClassifyTicket++;
    urlInput.value = '';
    urlClassified = null;
    delete urlPanel.dataset.signature;
  }

  function scheduleUrlClassify(immediate = false) {
    const raw = urlInput.value.trim();
    if (urlClassifyTimer) {
      clearTimeout(urlClassifyTimer);
      urlClassifyTimer = null;
    }
    urlClassifyController?.abort();
    urlClassifyController = null;
    const ticket = ++urlClassifyTicket;
    if (!raw) {
      urlClassified = null;
      renderList();
      return;
    }
    urlClassified = { url: raw, pending: true, result: urlClassified?.url === raw ? urlClassified.result : null };
    renderActive();

    const run = async () => {
      const controller = new AbortController();
      urlClassifyController = controller;
      try {
        const result = await client.requestJson('/api/watch/uploads/classify', {
          method: 'POST',
          body: { url: raw, ...(openRoomId ? { roomId: openRoomId } : {}) },
          signal: controller.signal,
        });
        if (ticket !== urlClassifyTicket || urlInput.value.trim() !== raw) return;
        urlClassified = { url: raw, pending: false, result };
        if (result.kind === 'web' && mode === 'room') {
          if (selectedDestination !== 'room' && result.canFetchSaved && intakeSnapshot?.serverId) {
            selectedDestination = `${intakeSnapshot.serverId}::saved`;
          } else if (!result.canFetchRoom && result.canFetchSaved && intakeSnapshot?.serverId) {
            selectedDestination = `${intakeSnapshot.serverId}::saved`;
          }
        }
        renderList();
      } catch (error) {
        if (error?.name === 'AbortError' || ticket !== urlClassifyTicket) return;
        urlClassified = { url: raw, pending: false, error: error?.message || 'Could not check this link.' };
        renderList();
      } finally {
        if (urlClassifyController === controller) urlClassifyController = null;
      }
    };

    if (immediate) void run();
    else urlClassifyTimer = setTimeout(() => void run(), 200);
  }

  async function runYouTubeHandoff(actionType) {
    const raw = urlInput.value.trim();
    if (!raw || actionBusy) return;
    setError('');
    if (actionType === 'open') {
      if (!openYouTubeLink) return;
      uburoomDialogs.close(dialog, 'youtube-handoff');
      await openYouTubeLink(raw);
      return;
    }
    if (!resolveYouTubeUrl) return;
    const ytServerId = urlClassified?.result?.youtube?.serverId;
    actionBusy = true;
    renderList();
    try {
      const resolved = await resolveYouTubeUrl(raw, ytServerId);
      if (resolved?.kind === 'playlist') {
        if (actionType === 'queue' && addBulkToQueue && resolved.id) {
          await addBulkToQueue(
            {
              id: resolved.id,
              type: 'playlist',
              title: resolved.title || 'YouTube playlist',
              serverId: resolved.items?.[0]?.serverId || ytServerId,
            },
            urlActions,
          );
          clearUrlDraft();
          setError('');
          uburoomDialogs.close(dialog, 'youtube-queued');
          return;
        }
        if (openYouTubeLink) {
          actionBusy = false;
          uburoomDialogs.close(dialog, 'youtube-handoff');
          await openYouTubeLink(raw);
          return;
        }
        throw new Error('Open this playlist in YouTube to queue or suggest individual videos.');
      }
      const item = resolved?.item || resolved;
      if (!item?.id) throw new Error('Could not resolve that YouTube link.');
      if (actionType === 'play' && playNow) {
        await playNow(libraryQueuePayload(item), urlActions);
      } else if (actionType === 'queue') {
        await addToQueue(libraryQueuePayload(item), urlActions);
      } else if (actionType === 'suggest' && suggestMedia) {
        await suggestMedia(item);
      }
      clearUrlDraft();
      setError('');
      uburoomDialogs.close(dialog, 'youtube-queued');
    } catch (error) {
      setError(error?.message || 'Could not resolve YouTube link.');
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function startWebFetch(overrideUrl, overrideScope, overrideTitle) {
    const raw = (overrideUrl || urlInput.value).trim();
    if (!raw || actionBusy) return;
    const scope = overrideScope || (isLibraryMode() ? 'saved' : 'room');
    if (scope === 'room' && !openRoomId) return;
    setError('');
    actionBusy = true;
    renderList();
    try {
      const title = (overrideTitle ?? titleInput.value).trim();
      const body = {
        url: raw,
        scope,
        ...(scope === 'room' ? { roomId: openRoomId } : openRoomId ? { roomId: openRoomId } : {}),
        ...(title ? { title } : {}),
      };
      const data = await client.requestJson('/api/watch/uploads/web/start', { method: 'POST', body });
      if (data?.job?.jobId) retryWebUrls.set(data.job.jobId, raw);
      if (!overrideUrl) {
        clearUrlDraft();
        titleInput.value = '';
      }
      await fetchIntake();
    } catch (error) {
      setError(error?.message || 'Could not start web link fetch.');
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function handleJobAction(job, trigger) {
    if (actionBusy) return;
    if (job.status === 'failed' && retryWebUrls.has(job.jobId)) {
      const savedUrl = retryWebUrls.get(job.jobId);
      await client
        .requestJson('/api/watch/uploads/web/' + encodeURIComponent(job.jobId), { method: 'DELETE' })
        .catch(() => {});
      await startWebFetch(savedUrl, job.scope, job.title);
      return;
    }
    actionBusy = true;
    renderList();
    try {
      await client.requestJson('/api/watch/uploads/web/' + encodeURIComponent(job.jobId), { method: 'DELETE' });
      retryWebUrls.delete(job.jobId);
      await fetchIntake();
    } catch (error) {
      setError(error?.message || 'Could not update fetch job.');
      uburoomPopover.show(trigger, { text: error?.message || 'Action failed.', state: 'error' });
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function handleQueueWebJob(job, trigger) {
    if (actionBusy || !openRoomId || !job?.jobId) return;
    setError('');
    actionBusy = true;
    renderList();
    try {
      await client.requestJson('/api/watch/uploads/web/' + encodeURIComponent(job.jobId) + '/queue', {
        method: 'POST',
        body: { roomId: openRoomId },
      });
      await fetchIntake();
    } catch (error) {
      setError(error?.message || 'Could not add link fetch to queue.');
      uburoomPopover.show(trigger, { text: error?.message || 'Could not add to queue.', state: 'error' });
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function handlePlayWebJob(job, trigger) {
    if (actionBusy || !job?.jobId || !job?.serverId) return;
    await handlePlayNow(
      {
        id: job.jobId,
        mediaId: job.jobId,
        serverId: job.serverId,
        type: 'movie',
        title: job.title,
        duration: job.duration || 1,
        hasPoster: false,
        thumb: 'none',
      },
      trigger,
    );
  }

  function renderUrlPanel() {
    if (!hasUrlDraft()) {
      if (urlActions.childElementCount) urlActions.replaceChildren();
      delete urlPanel.dataset.signature;
      urlPanel.hidden = true;
      return;
    }
    urlPanel.hidden = false;
    const raw = urlInput.value.trim();
    const res = urlClassified?.url === raw ? urlClassified.result : null;
    const pending = Boolean(urlClassified?.pending && !res);
    const errText = urlClassified?.url === raw ? urlClassified.error : '';

    let statusText = 'Checking link…';
    const actions = [];
    if (errText) {
      statusText = errText;
    } else if (pending || !res) {
      statusText = 'Checking link…';
    } else if (res.kind === 'youtube') {
      if (!res.valid) {
        statusText = res.error || 'Enter a valid YouTube video or playlist link.';
      } else if (!res.youtube?.configured) {
        statusText = 'YouTube links play through the YouTube source, which is not configured on this server.';
      } else {
        const isPlaylist = res.parsed?.kind === 'playlist';
        const label = isPlaylist ? 'YouTube playlist' : 'YouTube video';
        statusText = `${label} · Plays via ${res.youtube.name || 'YouTube'} without saving a file to Uploads.`;
        if (openRoomId && !isPlaylist && getState()?.capabilities?.chooseMedia && playNow && resolveYouTubeUrl) {
          actions.push({ id: 'yt-play', label: 'Play now', primary: true });
        }
        if (openRoomId && res.canQueue && resolveYouTubeUrl) {
          actions.push({ id: 'yt-queue', label: 'Add to queue', primary: actions.length === 0 });
        } else if (openRoomId && res.canSuggest && suggestMedia && resolveYouTubeUrl) {
          actions.push({ id: 'yt-suggest', label: 'Suggest', primary: actions.length === 0 });
        }
        if (openYouTubeLink) {
          actions.push({
            id: 'yt-open',
            label: isPlaylist ? 'Preview playlist' : 'Open in YouTube',
            primary: actions.length === 0,
          });
        }
      }
    } else if (res.kind === 'web') {
      const canFetchScope =
        mode === 'library' ? res.canFetchSaved : selectedDestination === 'room' ? res.canFetchRoom : res.canFetchSaved;
      if (res.valid && res.canFetch && canFetchScope) {
        statusText = `${res.displayDomain || 'Web video'} · Ready to fetch when you confirm.`;
        actions.push({ id: 'web-fetch', label: 'Fetch video', primary: true });
      } else {
        statusText = res.error || res.unavailableReason || 'Web link fetching is unavailable on this server.';
      }
    } else {
      statusText = res.error || 'Enter a valid http(s) or YouTube link.';
    }

    const sig = JSON.stringify([statusText, actions, Boolean(actionBusy)]);
    if (urlPanel.dataset.signature === sig) return;
    urlPanel.dataset.signature = sig;
    urlStatus.textContent = statusText;
    urlActions.replaceChildren();
    for (const act of actions) {
      const btn = node('button', urlActions, act.label, act.primary ? 'primary' : 'quiet');
      btn.type = 'button';
      btn.dataset.action = act.id;
      btn.disabled = Boolean(actionBusy);
      btn.addEventListener('click', () => {
        if (act.id === 'yt-play') void runYouTubeHandoff('play');
        else if (act.id === 'yt-queue') void runYouTubeHandoff('queue');
        else if (act.id === 'yt-suggest') void runYouTubeHandoff('suggest');
        else if (act.id === 'yt-open') void runYouTubeHandoff('open');
        else if (act.id === 'web-fetch') void startWebFetch();
      });
    }
  }

  function renderStaged() {
    const show = Boolean(stagedFile) && !activeUpload && !isYouTubeDraft() && !isWebDraft();
    stagedBox.hidden = !show;
    if (!show) return;
    stagedNameEl.textContent = stagedFile.name || 'video';
    stagedMetaEl.textContent = formatBytes(stagedFile.size || 0);
    stagedSubmitBtn.disabled = Boolean(activeUpload || actionBusy);
    stagedClearBtn.disabled = Boolean(activeUpload || actionBusy);
  }

  function renderJobs() {
    const jobs = Array.isArray(intakeSnapshot?.jobs) ? intakeSnapshot.jobs : [];
    const visible = jobs.filter(j => !openRoomId || !j.roomId || j.roomId === openRoomId || j.scope === 'saved');
    jobsSection.hidden = visible.length === 0;
    if (!visible.length) {
      if (jobsList.childElementCount) jobsList.replaceChildren();
      return;
    }
    const state = getState?.();
    const canQueue = Boolean(openRoomId && state?.durable && state?.capabilities?.addQueue);
    const canChoose = Boolean(openRoomId && state?.durable && state?.capabilities?.chooseMedia);
    const playingId = state?.mediaId;
    const disableActions = Boolean(actionBusy);
    uburoomControls.reconcileList(jobsList, visible, {
      key: job => String(job.jobId),
      create(entry) {
        const row = node('article', null, undefined, 'room-upload-item');
        const info = node('div', row, undefined, 'room-upload-item-info');
        const titleNode = node('strong', info, '', 'room-upload-item-title');
        const metaNode = node('span', info, '', 'hint room-upload-item-meta');
        const actions = node('div', row, undefined, 'room-upload-item-actions');
        const queueBtn = node('button', actions, undefined, 'quiet');
        queueBtn.type = 'button';
        queueBtn.dataset.action = 'queue-job';
        queueBtn.append(uburoomIcons.icon(doc, 'queue'));
        const queueLabel = node('span', queueBtn, 'Add to queue');
        queueBtn.addEventListener('click', () => void handleQueueWebJob(entry.item, queueBtn));
        const playBtn = node('button', actions, undefined, 'primary');
        playBtn.type = 'button';
        playBtn.dataset.action = 'play-job';
        playBtn.append(uburoomIcons.icon(doc, 'play'));
        node('span', playBtn, 'Play now');
        playBtn.addEventListener('click', () => void handlePlayWebJob(entry.item, playBtn));
        const actionBtn = node('button', actions, 'Cancel', 'quiet');
        actionBtn.type = 'button';
        actionBtn.addEventListener('click', () => void handleJobAction(entry.item, actionBtn));
        return { el: row, refs: { titleNode, metaNode, queueBtn, queueLabel, playBtn, actionBtn } };
      },
      patch(entry) {
        const { el, item: job, refs } = entry;
        el.dataset.jobId = job.jobId;
        if (refs.titleNode.textContent !== job.title) refs.titleNode.textContent = job.title;
        const pct = Number.isInteger(job.progress) ? ` (${job.progress}%)` : '';
        const parts = [
          job.displayDomain || '',
          job.errorMessage || (job.phase || job.status) + pct,
          job.bytesDownloaded ? formatBytes(job.bytesDownloaded) : '',
        ].filter(Boolean);
        const meta = parts.join(' · ');
        if (refs.metaNode.textContent !== meta) refs.metaNode.textContent = meta;
        const active =
          job.status === 'queued' || job.status === 'fetching' || job.status === 'probing' || job.status === 'arriving';
        const isPlayable = Boolean(job.playable || job.status === 'arriving');
        const isPlaying = playingId === job.jobId;
        const queued = Boolean(job.queueEntryId);
        refs.queueBtn.hidden = !active || !canQueue;
        refs.queueLabel.textContent = queued ? 'In queue' : 'Add to queue';
        refs.queueBtn.disabled = disableActions || queued;
        refs.playBtn.hidden = !active || !canChoose;
        refs.playBtn.disabled = disableActions || !isPlayable || isPlaying;
        const retryable = job.status === 'failed' && retryWebUrls.has(job.jobId);
        const btnText = active ? 'Cancel' : retryable ? 'Retry' : 'Dismiss';
        if (refs.actionBtn.textContent !== btnText) refs.actionBtn.textContent = btnText;
        refs.actionBtn.dataset.action = active ? 'cancel-job' : retryable ? 'retry-job' : 'dismiss-job';
        refs.actionBtn.disabled = disableActions;
      },
    });
  }

  async function refreshRoomData(ticket = loadGeneration, { preserveError = false } = {}) {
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
            if (!preserveError) setError(error.message);
          }),
      );
    }
    tasks.push(
      fetchTargets().then(targets => {
        if (ticket !== loadGeneration || openRoomId !== roomId) return;
        libraryTargets = targets;
      }),
    );
    tasks.push(fetchIntake(ticket));
    await Promise.all(tasks);
    if (ticket !== loadGeneration || openRoomId !== roomId) return;
    renderList();
  }

  async function handleAddToQueue(payload, trigger) {
    if (actionBusy) return;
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
    if (actionBusy || !suggestMedia) return;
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
    if (actionBusy) return;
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
    if (actionBusy || !openRoomId) return;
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

  async function handleQueueActiveUpload(trigger) {
    const current = activeUpload;
    if (!current || !current.uploadId || current.queued || current.cancelling || actionBusy || !openRoomId) return;
    setError('');
    actionBusy = true;
    renderActive();
    try {
      const url =
        current.kind === 'library'
          ? '/api/watch/library/uploads/' + encodeURIComponent(current.uploadId) + '/queue'
          : '/api/watch/rooms/' +
            encodeURIComponent(current.roomId) +
            '/uploads/' +
            encodeURIComponent(current.uploadId) +
            '/queue';
      const queued = await client.requestJson(url, {
        method: 'POST',
        body: current.kind === 'library' ? { roomId: openRoomId } : {},
      });
      if (activeUpload === current) {
        current.queued = true;
        current.queueEntryId = queued?.queueEntryId || true;
      }
      uburoomPopover.show(trigger, { text: 'Added to queue', state: 'ok' });
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      actionBusy = false;
      renderActive();
    }
  }

  async function handlePlayActiveUpload(trigger) {
    const current = activeUpload;
    if (!current || !current.uploadId || !current.playable || current.cancelling || actionBusy) return;
    const item = current.item;
    const payload = item
      ? queuePayload(item)
      : {
          id: current.uploadId,
          mediaId: current.uploadId,
          serverId: current.serverId || (current.kind === 'library' ? current.target?.serverId : null),
          type: 'movie',
          title: current.title || current.filename,
          duration: 1,
          hasPoster: false,
          thumb: 'none',
        };
    if (!payload.serverId) return;
    await handlePlayNow(payload, trigger);
  }

  async function cancelRemoteUpload(upload) {
    if (!upload?.uploadId || upload.remoteCanceled) return;
    upload.remoteCanceled = true;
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
    const customTitle = titleInput.value.trim();
    const state = {
      kind,
      roomId,
      target,
      uploadId: null,
      serverId: target?.serverId || null,
      title: customTitle || file.name || 'video',
      filename: file.name || 'video',
      size: file.size,
      phase: 'Uploading…',
      percent: 0,
      indeterminate: false,
      detail: '0 B / ' + formatBytes(file.size) + ' · 0%',
      playable: false,
      readyIn: null,
      item: null,
      queued: false,
      queueEntryId: null,
      remoteCanceled: false,
      controller,
      cancelling: false,
    };
    activeUpload = state;
    clearStaged();
    clearUrlDraft();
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
          : {
              fileName: file.name,
              sizeBytes: file.size,
              ...(customTitle ? { title: customTitle } : {}),
            },
        chunkUrl: (id, offset) => base + '/' + encodeURIComponent(id) + '/chunk?offset=' + offset,
        completeUrl: id => base + '/' + encodeURIComponent(id) + '/complete',
        file,
        signal: controller.signal,
        onStart: started => {
          state.uploadId = started.uploadId;
          if (started.title) state.title = started.title;
          renderActive();
        },
        onProgress: (sent, total) => {
          if (activeUpload !== state || state.cancelling) return;
          const pct = Math.min(100, Math.round((sent / total) * 100));
          state.percent = pct;
          state.detail = formatBytes(sent) + ' / ' + formatBytes(total) + ' · ' + pct + '%';
          renderActive();
        },
        onChunk: chunkRes => {
          if (activeUpload !== state || state.cancelling || !chunkRes) return;
          state.readyIn = Number.isFinite(chunkRes.readyIn) ? chunkRes.readyIn : null;
          if (chunkRes.playable && !state.playable) {
            state.playable = true;
            state.phase = 'Ready to play · Uploading…';
            if (chunkRes.item) {
              state.item = chunkRes.item;
              state.serverId = chunkRes.item.serverId || state.serverId;
            }
          }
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
        lastLibraryResult = { item: completed.item, targetName: target.name, queued: Boolean(state.queued) };
        renderList();
        onLibraryUploaded?.(target);
        if (dialog.open) {
          const focusBtn = resultBox.querySelector('button[data-action="library-play"], button');
          focusBtn?.focus({ preventScroll: true });
        }
      } else {
        renderActive();
        await refreshRoomData(loadGeneration, { preserveError: true });
        if (getState()?.managedRoomUploads && completed.item)
          onLibraryUploaded?.({ serverId: completed.item.serverId, libraryId: 'saved' });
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
      if (!isLib) await refreshRoomData(loadGeneration, { preserveError: true });
    } finally {
      fileInput.value = '';
    }
  }

  destSelect.addEventListener('change', () => {
    if (actionBusy) return;
    selectedDestination = destSelect.value;
    lastLibraryResult = null;
    setError('');
    renderList();
  });

  urlInput.addEventListener('input', () => {
    lastLibraryResult = null;
    setError('');
    if (hasUrlDraft()) clearStaged();
    scheduleUrlClassify(false);
  });

  urlClearBtn.addEventListener('click', () => {
    if (actionBusy) return;
    clearUrlDraft();
    setError('');
    renderList();
    urlInput.focus({ preventScroll: true });
  });

  stagedSubmitBtn.addEventListener('click', () => {
    if (!stagedFile || activeUpload || actionBusy) return;
    const file = stagedFile;
    void uploadFile(file);
  });

  stagedClearBtn.addEventListener('click', () => {
    if (activeUpload || actionBusy) return;
    clearStaged();
    setError('');
    renderList();
  });

  let dragDepth = 0;
  function clearDragState() {
    dragDepth = 0;
    delete dropzone.dataset.drag;
    screenDrop.hidden = true;
  }
  function canHandleFileDrop(event) {
    return (
      dialog.open &&
      canAcceptFiles() &&
      !activeUpload &&
      !actionBusy &&
      !isYouTubeDraft() &&
      !isWebDraft() &&
      Boolean(event.dataTransfer?.types?.includes('Files'))
    );
  }

  dialog.addEventListener('close', () => {
    clearDragState();
    clearJobPoll();
    if (urlClassifyTimer) {
      clearTimeout(urlClassifyTimer);
      urlClassifyTimer = null;
    }
    urlClassifyController?.abort();
    urlClassifyController = null;
  });

  chooseBtn.addEventListener('click', () => {
    if (activeUpload || actionBusy) return;
    fileInput.click();
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void uploadFile(file);
  });
  activeQueueBtn.addEventListener('click', () => {
    void handleQueueActiveUpload(activeQueueBtn);
  });
  activePlayBtn.addEventListener('click', () => {
    void handlePlayActiveUpload(activePlayBtn);
  });
  cancelBtn.addEventListener('click', () => {
    void cancelActiveUpload();
  });

  const win = doc.defaultView || window;
  win.addEventListener('beforeunload', event => {
    if (!activeUpload || activeUpload.cancelling) return;
    event.preventDefault();
    event.returnValue = '';
  });
  win.addEventListener('dragenter', event => {
    if (!canHandleFileDrop(event)) return;
    event.preventDefault();
    dragDepth++;
    dropzone.dataset.drag = 'true';
    screenDrop.hidden = false;
  });
  win.addEventListener('dragover', event => {
    if (!canHandleFileDrop(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dropzone.dataset.drag = 'true';
    screenDrop.hidden = false;
  });
  win.addEventListener('dragleave', event => {
    if (!dialog.open || dragDepth <= 0) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) clearDragState();
  });
  win.addEventListener('drop', event => {
    if (!canHandleFileDrop(event)) return;
    event.preventDefault();
    event.stopPropagation();
    clearDragState();
    const file = event.dataTransfer?.files?.[0];
    if (file) void uploadFile(file);
  });

  function setupDraft(draft) {
    clearStaged();
    clearUrlDraft();
    if (!draft) return;
    if (draft.file) stagedFile = draft.file;
    if (draft.url) {
      urlInput.value = String(draft.url).trim();
      scheduleUrlClassify(true);
    }
  }

  const hasRoomIntake = state => Boolean(state?.canUploadFiles || state?.canAddYouTube);

  async function open(trigger, preferredTarget, draft) {
    const state = getState?.();
    if (!state?.durable || !state.id || (!hasRoomIntake(state) && !draft?.url && !draft?.file)) return;
    mode = 'room';
    fixedTarget = null;
    openRoomId = state.id;
    canTempRoom = Boolean(state.canUploadRoomFiles ?? state.canUploadFiles);
    // Privacy-safe default inside a room: always start on "This room only (temporary)" when available.
    if (preferredTarget && !libraryTargets.some(target => targetKey(target) === targetKey(preferredTarget)))
      libraryTargets = [...libraryTargets, preferredTarget];
    selectedDestination = preferredTarget
      ? targetKey(preferredTarget)
      : canTempRoom
        ? 'room'
        : libraryTargets[0]
          ? targetKey(libraryTargets[0])
          : 'room';
    lastLibraryResult = null;
    titleInput.value = '';
    setupDraft(draft);
    loadGeneration++;
    setError('');
    renderList();
    uburoomDialogs.open(dialog, trigger);
    (draft?.url || !canAcceptFiles() ? urlInput : preferredTarget ? titleInput : closeBtn).focus({
      preventScroll: true,
    });
    await refreshRoomData(loadGeneration);
  }

  async function openLibrary(target, trigger, draft) {
    if (!target) {
      const state = getState?.();
      if (state?.durable && state.id && hasRoomIntake(state)) return open(trigger, undefined, draft);
      mode = 'library';
      openRoomId = null;
      fixedTarget = null;
      selectedDestination = 'saved';
      lastLibraryResult = null;
      titleInput.value = '';
      setupDraft(draft);
      loadGeneration++;
      const ticket = loadGeneration;
      setError('');
      renderList();
      uburoomDialogs.open(dialog, trigger);
      (draft?.url || !canAcceptFiles() ? urlInput : closeBtn).focus({ preventScroll: true });
      await fetchIntake(ticket);
      return;
    }
    if (target.managed && getState()?.durable && hasRoomIntake(getState())) return open(trigger, target, draft);
    mode = 'library';
    openRoomId = null;
    fixedTarget = { ...target };
    selectedDestination = targetKey(target);
    lastLibraryResult = null;
    titleInput.value = '';
    setupDraft(draft);
    loadGeneration++;
    const ticket = loadGeneration;
    setError('');
    renderList();
    uburoomDialogs.open(dialog, trigger);
    (draft?.url ? urlInput : titleInput).focus({ preventScroll: true });
    const [fresh] = await Promise.all([fetchTargets(), fetchIntake(ticket)]);
    if (ticket !== loadGeneration || mode !== 'library') return;
    const match = fresh.find(t => targetKey(t) === targetKey(target));
    if (match) fixedTarget = match;
    renderList();
  }

  async function openWithDraft({ file, url, target, trigger } = {}) {
    const state = getState?.();
    if (state?.durable && state.id && hasRoomIntake(state)) {
      return open(trigger, target, { file, url });
    }
    return openLibrary(target || libraryTargets[0] || fixedTarget || null, trigger, { file, url });
  }

  function syncRoomState(state) {
    if (activeUpload && activeUpload.kind === 'room') {
      if (!state?.durable || state.id !== activeUpload.roomId || !hasRoomIntake(state)) {
        void cancelActiveUpload('Room access changed.');
      }
    }
    if (!dialog.open || mode !== 'room') return;
    if (!state?.durable || state.id !== openRoomId || !hasRoomIntake(state)) {
      if (activeUpload?.kind === 'library') {
        mode = 'library';
        fixedTarget = activeUpload.target;
        openRoomId = null;
        renderActive();
        return;
      }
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
    openWithDraft,
    fetchIntake: fetchIntakeSnapshot,
    refreshIntake: fetchIntake,
    fetchTargets,
    deleteLibraryItem,
    promoteRoomUpload,
    syncRoomState,
    dialog,
  };
}

export { mount };
