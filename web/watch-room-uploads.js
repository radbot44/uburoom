/* Chunked file uploads for rooms and saved libraries. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import { bindFileDrop, videoDropError } from './watch-file-drop.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { ACCEPT, formatBytes, formatDuration, createUploadClient, deleteUploadMessage } from './upload-client.js';
import { createUploadTransfers } from './upload-transfers.js';

function formatRemaining(expiresAt) {
  const ms = Math.max(0, Number(expiresAt || 0) - Date.now());
  const hours = Math.ceil(ms / 3600000);
  if (hours <= 1) return 'Expires in <1h';
  return 'Expires in ' + hours + 'h';
}

const targetKey = target => `${target.serverId}::${target.libraryId}`;

function mount({
  direct,
  getState,
  getToken,
  getCsrf,
  addToQueue,
  addBulkToQueue,
  playNow,
  suggestMedia,
  openLibraryItem,
  onLibraryUploaded,
  onUploadRemoved,
  onTransferStateChange,
  returnToVideo,
  artwork,
  resolveYouTubeUrl,
  openYouTubeLink,
  doc = document,
}) {
  const client = createUploadClient({ getToken, getCsrf });
  const transfers = createUploadTransfers({
    client,
    onChange: renderTransfers,
    onSettled: transfer => void settled(transfer),
  });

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
  node('span', destLabel, 'Add as');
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
  const urlLabel = node('span', urlField, 'Video or YouTube link');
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
  fileInput.multiple = true;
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
  const dropLabel = node('span', screenDropCard, 'Drop video file to upload');

  const jobsSection = node('section', dialog, undefined, 'room-upload-jobs');
  jobsSection.id = 'room-upload-jobs';
  jobsSection.hidden = true;
  node('h3', jobsSection, 'Link fetches');
  const jobsList = node('div', jobsSection, undefined, 'room-upload-jobs-list');
  jobsList.id = 'room-upload-jobs-list';

  // Files on their way to a saved library, and the ones saved from this dialog.
  const savesSection = node('section', dialog, undefined, 'room-upload-files-section');
  savesSection.id = 'room-upload-saves-section';
  savesSection.hidden = true;
  node('div', savesSection, undefined, 'room-upload-files-head').append(node('h3', null, 'Your uploads'));
  const savesList = node('div', savesSection, undefined, 'room-upload-list');
  savesList.id = 'room-upload-saves-list';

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
  let actionBusy = false;
  let listPollTimer = null;
  let queueCheck;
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
    onTransferStateChange?.(transfers.progress);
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

  function browserFile() {
    return selectedDestination === 'direct' || selectedDestination === 'copies';
  }

  function isLibraryMode() {
    return mode === 'library' || (selectedDestination !== 'room' && !browserFile());
  }

  function isGenericUploadsName(name) {
    return !name || name.trim().toLowerCase() === 'uploads';
  }

  function canShare() {
    return Boolean(mode === 'room' && direct?.capable && getState()?.canShareDirect);
  }

  function canAcceptFiles() {
    if (mode === 'library') {
      return Boolean(fixedTarget || intakeSnapshot?.files?.library);
    }
    return Boolean(canShare() || canTempRoom || libraryTargets.length > 0);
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
        options.push({
          value: `${intakeSnapshot.serverId}::saved`,
          label: 'Save to ' + (intakeSnapshot.name || 'Uploads'),
        });
      }
    } else {
      if (canTempRoom) options.push({ value: 'room', label: 'This room only · Temporary' });
      if (canShare()) {
        options.push({ value: 'direct', label: 'Share directly' });
        options.push({ value: 'copies', label: 'Everyone has a copy' });
      }
      for (const target of libraryTargets) {
        const source = target.sourceName && target.sourceName !== target.name ? ' (' + target.sourceName + ')' : '';
        const label = 'Save to ' + target.name + source;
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
    if (canShare() && browserFile() && !isWebDraft()) {
      const copies = selectedDestination === 'copies';
      limitsEl.textContent = copies
        ? 'Each viewer picks their own file. Use the same cut.'
        : 'Room members can download this file and see your IP address. Keep this tab open.';
      chooseLabel.textContent = copies ? 'Choose my copy' : 'Choose a file to share';
      quotaEl.textContent = '';
      return;
    }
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
    const target = currentTarget();
    chooseLabel.textContent = target ? 'Choose file to save' : 'Choose file to share';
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

  function renderActive() {
    const libMode = isLibraryMode();
    const ytDraft = isYouTubeDraft();
    const webDraft = isWebDraft();
    const filesAvail = canAcceptFiles();
    const ytConfigured = Boolean(intakeSnapshot?.youtube?.configured || getState()?.canAddYouTube);
    const webEnabled = Boolean(intakeSnapshot?.webLinks?.enabled);
    renderDestinations();
    renderLimits();
    // In a room its own state answers at once, so the field is right before the intake arrives.
    const state = getState();
    const youtube = mode === 'room' ? !!state?.canAddYouTube : ytConfigured;
    const web = mode === 'room' ? !!state?.canFetchWebLinks : webEnabled;
    const unknown = mode === 'library' && !intakeSnapshot && (!fixedTarget || fixedTarget.managed);
    urlSection.hidden = !youtube && !web && !unknown && !hasUrlDraft();
    const linkLabel = youtube === web ? 'Video or YouTube link' : youtube ? 'YouTube link' : 'Video link';
    if (urlLabel.textContent !== linkLabel) {
      urlLabel.textContent = linkLabel;
      urlInput.placeholder =
        youtube === web ? 'Paste a video or YouTube link…' : 'Paste a ' + (youtube ? 'YouTube' : 'video') + ' link…';
    }
    urlInput.disabled = actionBusy;
    urlClearBtn.hidden = !hasUrlDraft() || actionBusy;
    renderUrlPanel();

    titleWrap.hidden = ytDraft || (!webDraft && (!filesAvail || !libMode));
    titleInput.disabled = actionBusy;
    renderStaged();
    // Another file can always join the line behind the uploads already in it.
    dropzone.hidden = !filesAvail || ytDraft || webDraft || Boolean(stagedFile);
    renderJobs();
    filesSection.hidden = mode === 'library' || browserFile() || !canTempRoom || ytDraft;
    closeBtn.disabled = actionBusy;
    notifyTransferState();
  }

  function queuePayload(item) {
    return {
      id: item.id,
      mediaId: item.id,
      serverId: item.serverId,
      type: 'movie',
      title: item.title,
      duration: item.duration || 1,
      hasPoster: Boolean(item.hasPoster),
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

  /** This tab's uploads into the room open here, then the room's own list, in one order. */
  function roomRows() {
    const rows = [];
    const mine = new Set();
    for (const transfer of transfers.list) {
      if (transfer.destination.kind !== 'room' || transfer.destination.roomId !== openRoomId) continue;
      if (transfer.uploadId) mine.add(transfer.uploadId);
      rows.push({ key: transfer.uploadId || 'transfer:' + transfer.id, transfer });
    }
    for (const item of snapshot.items || []) if (!mine.has(item.id)) rows.push({ key: String(item.id), item });
    return rows;
  }

  function saveRows() {
    return transfers.list
      .filter(transfer => transfer.destination.kind === 'library')
      .map(transfer => ({ key: transfer.uploadId || 'transfer:' + transfer.id, transfer }));
  }

  /**
   * What one row shows and offers. A row is either this tab's upload (waiting, sending,
   * checking, failed, or saved to a library) or an upload the room's list reports.
   */
  function rowView(row) {
    const state = getState?.();
    const inRoom = Boolean(openRoomId && state?.durable && state.id === openRoomId);
    const canQueue = inRoom && Boolean(state?.capabilities?.addQueue);
    const canChoose = inRoom && Boolean(state?.capabilities?.chooseMedia);
    const canSuggest = inRoom && !canQueue && Boolean(state?.capabilities?.suggestMedia && suggestMedia);
    const playingId = state?.mediaId;
    const busy = Boolean(actionBusy);
    const view = { title: '', playing: false, meta: '', error: false, progress: null };
    const playItem = (item, label = 'Play now') =>
      canChoose && {
        label,
        disabled: busy || playingId === item.id,
        run: btn => handlePlayNow(queuePayload(item), btn),
      };
    const queueItem = (item, queued) =>
      canQueue
        ? {
            label: queued ? 'In queue' : uburoomControls.queueAddLabel(getState()),
            disabled: busy || queued,
            run: btn => handleAddToQueue(queuePayload(item), btn),
          }
        : canSuggest && { label: 'Suggest', disabled: busy, run: btn => handleSuggest(item, btn) };

    if (row.transfer) {
      const transfer = row.transfer;
      const target = transfer.destination.kind === 'library' ? transfer.destination.target : null;
      view.title = transfer.title;
      view.playing = Boolean(transfer.uploadId && playingId === transfer.uploadId);
      if (transfer.state === 'failed') {
        view.meta = transfer.error;
        view.error = true;
        const existing = transfer.duplicate?.item;
        if (existing) {
          view.queue = queueItem(existing, false);
          view.play = playItem(existing);
        }
        view.dismiss = { label: 'Dismiss', run: () => transfers.dismiss(transfer) };
        return view;
      }
      if (transfer.state === 'done') {
        const item = transfer.item;
        if (item?.hasPoster) view.picture = { serverId: item.serverId, id: item.id };
        view.meta = ['Saved to ' + (target?.name || 'Uploads'), item?.duration ? formatDuration(item.duration) : '']
          .filter(Boolean)
          .join(' · ');
        if (item) {
          view.queue = canQueue
            ? {
                label: transfer.queued ? 'In queue' : uburoomControls.queueAddLabel(getState()),
                disabled: busy || transfer.queued,
                run: async btn => {
                  if (await handleAddToQueue(libraryQueuePayload(item), btn)) transfer.queued = true;
                },
              }
            : canSuggest && { label: 'Suggest', disabled: busy, run: btn => handleSuggest(item, btn) };
          view.play = canChoose
            ? { label: 'Play now', disabled: busy, run: btn => handlePlayNow(libraryQueuePayload(item), btn) }
            : mode === 'library' &&
              openLibraryItem && {
                label: 'View details',
                disabled: busy,
                run: () => {
                  uburoomDialogs.close(dialog, 'open-item');
                  void openLibraryItem(item);
                },
              };
        }
        view.dismiss = { label: 'Dismiss', run: () => transfers.dismiss(transfer) };
        return view;
      }
      const readyIn =
        !transfer.playable && Number.isFinite(transfer.readyIn) && transfer.readyIn > 0
          ? 'Ready in ~' + Math.max(1, Math.round(transfer.readyIn / 60)) + ' min'
          : '';
      view.meta = [
        transfer.playable && transfer.state === 'uploading' ? 'Ready to play' : '',
        transfer.detail,
        readyIn,
        target ? 'To ' + target.name : '',
      ]
        .filter(Boolean)
        .join(' · ');
      if (transfer.state !== 'waiting')
        view.progress = { percent: transfer.percent, indeterminate: transfer.state === 'checking' };
      if (canQueue && (!target || target.managed))
        view.queue = {
          label: transfer.queued ? 'In queue' : transfer.queueWanted ? 'Queued once it starts' : 'Add to queue',
          disabled: busy || transfer.queueWanted || transfer.queued,
          run: btn => queueTransfer(transfer, btn),
        };
      if (canChoose)
        view.play = {
          label: 'Play now',
          disabled: busy || !transfer.playable || !transfer.uploadId || view.playing,
          run: btn => playTransfer(transfer, btn),
        };
      view.dismiss = { label: 'Cancel', run: () => void transfers.cancel(transfer) };
      return view;
    }

    const item = row.item;
    view.title = item.title;
    view.playing = playingId === String(item.id) || Boolean(item.playing);
    if (item.state && item.state !== 'ready') {
      // Someone's upload still arriving (or one this tab no longer tracks).
      const percent = item.sizeBytes ? Math.min(100, Math.floor((item.receivedBytes / item.sizeBytes) * 100)) : 0;
      view.progress = { percent, indeterminate: item.state === 'checking' };
      view.meta = [
        item.state === 'checking' ? 'Checking video' : item.state === 'arriving' ? 'Still uploading' : 'Uploading',
        percent + '%',
        formatBytes(item.sizeBytes),
        item.uploadedByName ? 'By ' + item.uploadedByName : '',
      ]
        .filter(Boolean)
        .join(' · ');
      if (item.state === 'arriving') view.play = playItem(item);
      if (item.canRemove !== false)
        view.remove = {
          label: 'Cancel the upload of ' + item.title,
          disabled: busy,
          run: btn => removeUpload(item, btn),
        };
      return view;
    }
    if (item.hasPoster) view.picture = { serverId: item.serverId, id: item.id };
    view.meta = [formatDuration(item.duration), formatBytes(item.sizeBytes), formatRemaining(item.expiresAt)]
      .filter(Boolean)
      .join(' · ');
    view.queue = {
      label: item.queued ? 'In queue' : uburoomControls.queueAddLabel(getState()),
      disabled: busy || !canQueue || Boolean(item.queued),
      run: btn => handleAddToQueue(queuePayload(item), btn),
    };
    view.play = { label: 'Play now', disabled: busy || !canChoose, run: btn => handlePlayNow(queuePayload(item), btn) };
    if (item.canRemove !== false)
      view.remove = { label: 'Delete ' + item.title, disabled: busy, run: btn => removeUpload(item, btn) };
    if (item.canPromote) view.promote = { disabled: busy, run: btn => promoteFromRow(item, btn) };
    return view;
  }

  /** Row pictures, kept while the page lives (a few dozen at most). */
  const pictures = new Map();
  function loadPicture(img, { serverId, id }) {
    const key = serverId + '\n' + id;
    if (!pictures.has(key)) {
      const params = new URLSearchParams({ item: id, kind: 'landscape', type: 'movie', server: serverId });
      if (openRoomId) params.set('room', openRoomId);
      pictures.set(
        key,
        artwork('/api/watch/library/art?' + params, AbortSignal.timeout(20000)).then(
          blob => URL.createObjectURL(blob),
          () => {
            pictures.delete(key);
            return '';
          },
        ),
      );
    }
    void pictures.get(key).then(url => {
      if (img.dataset.picture !== key) return;
      if (url) img.src = url;
      else img.remove();
    });
    return key;
  }

  function patchPicture(refs, picture) {
    const key = picture && artwork ? picture.serverId + '\n' + picture.id : '';
    if ((refs.img?.dataset.picture || '') === key) return;
    refs.img?.remove();
    refs.img = null;
    if (!key) return;
    const img = node('img', refs.thumb);
    img.alt = '';
    img.decoding = 'async';
    img.dataset.picture = key;
    refs.img = img;
    loadPicture(img, picture);
  }

  function actionButton(parent, icon, label, className, action, entry, part) {
    const btn = node('button', parent, undefined, className);
    btn.type = 'button';
    btn.dataset.action = action;
    if (icon) btn.append(uburoomIcons.icon(doc, icon));
    const text = label === undefined ? null : node('span', btn, label);
    btn.addEventListener('click', () => void entry.view?.[part]?.run?.(btn));
    return { btn, text };
  }

  function patchButton({ btn, text }, spec) {
    btn.hidden = !spec;
    if (!spec) return;
    if (text && spec.label && text.textContent !== spec.label) text.textContent = spec.label;
    btn.disabled = Boolean(spec.disabled);
  }

  function renderRows(listNode, rows) {
    uburoomControls.reconcileList(listNode, rows, {
      key: row => row.key,
      create(entry) {
        const row = node('article', null, undefined, 'room-upload-item');
        const head = node('div', row, undefined, 'room-upload-item-head');
        const thumb = node('div', head, undefined, 'room-upload-item-thumb');
        thumb.append(uburoomIcons.icon(doc, 'film'));
        const info = node('div', head, undefined, 'room-upload-item-info');
        const titleRow = node('div', info, undefined, 'room-upload-item-title-row');
        const titleNode = node('strong', titleRow, '', 'room-upload-item-title');
        const metaNode = node('span', info, '', 'hint room-upload-item-meta');
        const progress = node('progress', row, undefined, 'room-upload-progress');
        progress.max = 100;
        const actions = node('div', row, undefined, 'room-upload-item-actions');
        const queue = actionButton(actions, 'queue', 'Add to queue', 'quiet', 'queue', entry, 'queue');
        const play = actionButton(actions, 'play', 'Play now', 'primary', 'play', entry, 'play');
        const dismiss = actionButton(actions, null, 'Cancel', 'quiet', 'dismiss', entry, 'dismiss');
        const remove = actionButton(actions, 'trash', undefined, 'icon-button', 'remove', entry, 'remove');
        const promote = actionButton(actions, null, 'Save to Uploads', 'quiet', 'promote', entry, 'promote');
        return {
          el: row,
          refs: {
            thumb,
            img: null,
            titleRow,
            titleNode,
            playingBadge: null,
            metaNode,
            progress,
            queue,
            play,
            dismiss,
            remove,
            promote,
          },
        };
      },
      patch(entry) {
        const view = rowView(entry.item);
        entry.view = view;
        const { el, refs } = entry;
        const id = entry.item.item?.id || entry.item.transfer?.uploadId || '';
        if (el.dataset.uploadId !== id) el.dataset.uploadId = id;
        if (refs.titleNode.textContent !== view.title) refs.titleNode.textContent = view.title;
        if (view.playing && !refs.playingBadge)
          refs.playingBadge = node('span', refs.titleRow, 'Playing', 'room-upload-playing-badge');
        else if (!view.playing && refs.playingBadge) {
          refs.playingBadge.remove();
          refs.playingBadge = null;
        }
        patchPicture(refs, view.picture);
        if (refs.metaNode.textContent !== view.meta) refs.metaNode.textContent = view.meta;
        refs.metaNode.classList.toggle('error', view.error);
        refs.progress.hidden = !view.progress;
        if (view.progress?.indeterminate) refs.progress.removeAttribute('value');
        else if (view.progress) refs.progress.value = view.progress.percent;
        patchButton(refs.queue, view.queue);
        patchButton(refs.play, view.play);
        patchButton(refs.dismiss, view.dismiss);
        patchButton(refs.remove, view.remove);
        if (view.remove) {
          if (refs.remove.btn.getAttribute('aria-label') !== view.remove.label)
            refs.remove.btn.setAttribute('aria-label', view.remove.label);
          refs.remove.btn.title = view.remove.label;
        }
        patchButton(refs.promote, view.promote);
      },
    });
  }

  function renderTransfers() {
    // The summary names only the current and next entries. Check the rest once per revision.
    if (dialog.open && openRoomId) {
      const summary = getState()?.queueSummary;
      const id = queuedTransfer(openRoomId)?.queueEntryId;
      if (id && summary && id !== summary.current?.id && id !== summary.next?.id) {
        const revision = summary.queueRevision;
        const retry = queueCheck?.id === id && queueCheck.revision === revision;
        if (!retry || Date.now() >= queueCheck.retryAt) {
          queueCheck = { id, revision, retry, retryAt: Infinity };
          void fetchIntake(loadGeneration, queueCheck);
        }
      }
    }
    renderList();
  }

  function renderList() {
    renderActive();
    const saves = saveRows();
    savesSection.hidden = !saves.length || isYouTubeDraft();
    renderRows(savesList, saves);
    if (filesSection.hidden) return;
    const rows = roomRows();
    emptyEl.hidden = rows.length > 0;
    renderRows(listEl, rows);
  }

  async function promoteFromRow(item, btn) {
    if (actionBusy || !openRoomId) return;
    const roomId = openRoomId;
    const confirmed = await uburoomDialogs.confirm(
      'Everyone with library access will be able to see “' + item.title + '”.',
      { title: 'Save to Uploads?', confirmLabel: 'Confirm sharing' },
    );
    if (!confirmed || actionBusy || openRoomId !== roomId || !dialog.open || !btn.isConnected || btn.hidden) return;
    actionBusy = true;
    renderList();
    try {
      const result = await promoteRoomUpload(roomId, item.id);
      onLibraryUploaded?.({ serverId: result.item.serverId, libraryId: result.item.section });
      await refreshRoomData();
      setError('');
    } catch (error) {
      setError(error.message);
    } finally {
      actionBusy = false;
      renderList();
    }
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
    const result = await client.requestJson(
      '/api/watch/library/items/' + encodeURIComponent(serverId) + '/' + encodeURIComponent(mediaId),
      { method: 'DELETE' },
    );
    transfers.forget(serverId, mediaId);
    return result;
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
      j => j.status === 'queued' || j.status === 'fetching' || j.status === 'probing' || j.status === 'arriving',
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

  // This tab sends one file at a time. Waiting files and peer replacements have no queue binding.
  function queuedTransfer(roomId) {
    return transfers.list.find(
      t => t.queueRoomId === roomId && t.queueEntryId && (t.state === 'uploading' || t.state === 'checking'),
    );
  }

  async function fetchIntakeSnapshot(roomId = openRoomId, check) {
    const transfer = queuedTransfer(roomId);
    const entryId = transfer?.queueEntryId;
    try {
      const query = roomId ? '?roomId=' + encodeURIComponent(roomId) : '';
      const data = await client.requestJson('/api/watch/uploads/intake' + query);
      // A completed file leaves activeUploads, and an older response may predate a re-add.
      if (
        entryId &&
        transfer.queueEntryId === entryId &&
        data.activeUploads?.some(item => item.uploadId === transfer.uploadId && item.queueEntryId === null)
      ) {
        transfer.queued = false;
        transfer.queueEntryId = undefined;
        transfer.queueRoomId = null;
      }
      if (roomId === openRoomId || !openRoomId) intakeSnapshot = data;
      return data;
    } catch {
      // A later progress update can retry a missed removal once, without polling.
      if (check && !check.retry) check.retryAt = Date.now() + 1000;
      return intakeSnapshot;
    }
  }

  async function fetchIntake(ticket = loadGeneration, check) {
    const roomId = openRoomId;
    const data = await fetchIntakeSnapshot(roomId, check);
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
    const show = Boolean(stagedFile) && !isYouTubeDraft() && !isWebDraft();
    stagedBox.hidden = !show;
    if (!show) return;
    stagedNameEl.textContent = stagedFile.name || 'video';
    stagedMetaEl.textContent = formatBytes(stagedFile.size || 0);
    stagedSubmitBtn.textContent =
      selectedDestination === 'copies'
        ? 'Add to queue'
        : selectedDestination === 'direct'
          ? 'Share directly'
          : 'Upload';
    stagedSubmitBtn.disabled = Boolean(actionBusy);
    stagedClearBtn.disabled = Boolean(actionBusy);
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
    scheduleListPoll();
  }

  /** Someone else's upload is still arriving: follow it while the dialog is open. */
  function scheduleListPoll() {
    clearTimeout(listPollTimer);
    listPollTimer = null;
    const mine = new Set(transfers.list.map(transfer => transfer.uploadId).filter(Boolean));
    const arriving = (snapshot.items || []).some(item => item.state && item.state !== 'ready' && !mine.has(item.id));
    if (!dialog.open || mode !== 'room' || !arriving) return;
    listPollTimer = setTimeout(() => {
      listPollTimer = null;
      if (dialog.open) void refreshRoomData(loadGeneration, { preserveError: true });
    }, 2000);
  }

  async function handleAddToQueue(payload, trigger) {
    if (actionBusy) return false;
    setError('');
    actionBusy = true;
    renderList();
    try {
      await addToQueue(payload, trigger);
      return true;
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
      return false;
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

  async function removeUpload(item, trigger) {
    if (actionBusy || !openRoomId) return;
    const roomId = openRoomId;
    const arriving = item.state && item.state !== 'ready';
    const { confirmed } = await uburoomDialogs.confirmWithOption(
      arriving
        ? 'Cancel the upload of “' + item.title + '”? What has arrived so far is deleted.'
        : deleteUploadMessage(item.title, { playingHere: Boolean(item.playing), queuedHere: Boolean(item.queued) }),
      { destructive: true, confirmLabel: arriving ? 'Cancel upload' : 'Delete' },
    );
    if (!confirmed || actionBusy || openRoomId !== roomId) return;
    setError('');
    actionBusy = true;
    renderList();
    try {
      await client.requestJson(
        '/api/watch/rooms/' + encodeURIComponent(roomId) + '/uploads/' + encodeURIComponent(item.id) + '/remove',
        { method: 'DELETE', timeoutMs: 60000 },
      );
      transfers.forget(item.serverId, item.id);
      onUploadRemoved?.(item);
      await refreshRoomData();
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      actionBusy = false;
      renderList();
    }
  }

  async function queueTransfer(transfer, trigger) {
    try {
      await transfers.queue(transfer, openRoomId);
      if (transfer.queued) uburoomPopover.show(trigger, { text: 'Added to queue', state: 'ok' });
    } catch (error) {
      setError(error.message);
      uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    }
  }

  async function playTransfer(transfer, trigger) {
    if (!transfer.uploadId || !transfer.playable || !transfer.serverId) return;
    await handlePlayNow(
      transfer.item
        ? queuePayload(transfer.item)
        : {
            id: transfer.uploadId,
            mediaId: transfer.uploadId,
            serverId: transfer.serverId,
            type: 'movie',
            title: transfer.title,
            duration: 1,
            hasPoster: false,
          },
      trigger,
    );
  }

  /** An upload finished or failed: the room's list now has it, or the library does. */
  async function settled(transfer) {
    const { destination } = transfer;
    if (transfer.state === 'done' && transfer.item && transfer.peerEntry)
      void direct.uploaded(transfer.peerEntry, transfer.item);
    if (destination.kind === 'library') {
      if (transfer.state !== 'done') return;
      const { target } = destination;
      if (transfer.limits) {
        if (fixedTarget && targetKey(fixedTarget) === targetKey(target))
          fixedTarget = { ...fixedTarget, ...transfer.limits };
        libraryTargets = libraryTargets.map(t =>
          targetKey(t) === targetKey(target) ? { ...t, ...transfer.limits } : t,
        );
      }
      onLibraryUploaded?.(target);
      renderList();
      return;
    }
    if (transfer.state === 'done' && getState()?.managedRoomUploads && transfer.item)
      onLibraryUploaded?.({ serverId: transfer.item.serverId, libraryId: 'saved' });
    if (dialog.open && mode === 'room' && openRoomId === destination.roomId)
      await refreshRoomData(loadGeneration, { preserveError: true });
    // The room's own list shows it from here, in the same row.
    if (transfer.state === 'done') transfers.dismiss(transfer);
  }

  /** Puts chosen files in line for the destination picked now; each is checked before it waits. */
  function queueFiles(files) {
    const list = [...files].filter(Boolean);
    if (!list.length) return;
    if (mode === 'room' && !isLibraryMode()) {
      try {
        localStorage.setItem('uburoom.fileMode', selectedDestination);
      } catch {}
    }
    if (mode === 'room' && browserFile()) {
      if (!canShare() || actionBusy || openRoomId !== getState()?.id) return;
      const id = openRoomId;
      actionBusy = true;
      renderList();
      void direct
        .add(id, list, selectedDestination === 'copies')
        .then(() => {
          if (openRoomId === id) dialog.close();
        })
        .catch(err => setError(err.message))
        .finally(() => {
          actionBusy = false;
          clearStaged();
          renderList();
        });
      return;
    }
    const target = currentTarget();
    if (!target && (mode !== 'room' || !openRoomId)) return;
    const destination = target ? { kind: 'library', target } : { kind: 'room', roomId: openRoomId };
    const maxFileBytes = target ? target.maxFileBytes : snapshot.limits?.maxFileBytes;
    const maxTotal = target ? target.maxFolderBytes : snapshot.limits?.maxTotalBytes;
    const used = target ? target.usedBytes : snapshot.usedBytes;
    const sameDestination = transfer =>
      transfer.destination.kind === destination.kind &&
      (target
        ? targetKey(transfer.destination.target) === targetKey(target)
        : transfer.destination.roomId === destination.roomId);
    // Uploads already started count in `used`; waiting ones are only known here.
    let waiting = transfers.list
      .filter(transfer => transfer.state === 'waiting' && sameDestination(transfer))
      .reduce((total, transfer) => total + transfer.file.size, 0);
    const refused = [];
    const title = list.length === 1 ? titleInput.value.trim() : '';
    for (const file of list) {
      if (!file.size) refused.push(file.name + ' is empty.');
      else if (maxFileBytes && file.size > maxFileBytes)
        refused.push(file.name + ' is over the ' + formatBytes(maxFileBytes) + ' limit.');
      else if (maxTotal && used + waiting + file.size > maxTotal)
        refused.push(file.name + ' does not fit in the ' + formatBytes(maxTotal) + ' of upload space.');
      else {
        waiting += file.size;
        transfers.add(file, destination, { title });
      }
    }
    titleInput.value = '';
    clearStaged();
    clearUrlDraft();
    setError(refused.join(' '));
    renderList();
  }

  destSelect.addEventListener('change', () => {
    if (actionBusy) return;
    selectedDestination = destSelect.value;
    setError('');
    renderList();
  });

  urlInput.addEventListener('input', () => {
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
    if (!stagedFile || actionBusy) return;
    queueFiles([stagedFile]);
  });

  stagedClearBtn.addEventListener('click', () => {
    if (actionBusy) return;
    clearStaged();
    setError('');
    renderList();
  });

  const win = doc.defaultView || window;
  const clearDragState = bindFileDrop(win, {
    preventNavigation: true,
    enabled: () => dialog.open && canAcceptFiles() && !actionBusy && !isYouTubeDraft() && !isWebDraft(),
    showDrop(active) {
      dropLabel.textContent = stagedFile ? 'Drop to replace this video' : 'Drop video file to upload';
      if (active) dropzone.dataset.drag = 'true';
      else delete dropzone.dataset.drag;
      screenDrop.hidden = !active;
    },
    onFiles(files) {
      if (!stagedFile) return queueFiles(files);
      // Replacing a draft must not send it before the user confirms.
      const error = videoDropError(files, ACCEPT);
      setError(error);
      if (error) return;
      stagedFile = files[0];
      renderStaged();
    },
  });

  dialog.addEventListener('close', () => {
    clearDragState();
    clearJobPoll();
    clearTimeout(listPollTimer);
    listPollTimer = null;
    if (urlClassifyTimer) {
      clearTimeout(urlClassifyTimer);
      urlClassifyTimer = null;
    }
    urlClassifyController?.abort();
    urlClassifyController = null;
  });

  chooseBtn.addEventListener('click', () => {
    if (actionBusy) return;
    fileInput.click();
  });
  fileInput.addEventListener('change', () => {
    queueFiles(fileInput.files || []);
    fileInput.value = '';
  });

  win.addEventListener('beforeunload', event => {
    if (!transfers.busy) return;
    event.preventDefault();
    event.returnValue = '';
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

  const hasRoomIntake = state =>
    Boolean(state?.canUploadFiles || state?.canAddYouTube || (direct?.capable && state?.canShareDirect));

  async function open(trigger, preferredTarget, draft) {
    const state = getState?.();
    if (!state?.durable || !state.id || (!hasRoomIntake(state) && !draft?.url && !draft?.file)) return;
    mode = 'room';
    fixedTarget = null;
    openRoomId = state.id;
    canTempRoom = Boolean(state.canUploadRoomFiles ?? state.canUploadFiles);
    let remembered;
    try {
      remembered = localStorage.getItem('uburoom.fileMode');
    } catch {}
    if (preferredTarget && !libraryTargets.some(target => targetKey(target) === targetKey(preferredTarget)))
      libraryTargets = [...libraryTargets, preferredTarget];
    selectedDestination = preferredTarget
      ? targetKey(preferredTarget)
      : canShare() && ['direct', 'copies'].includes(remembered)
        ? remembered
        : canTempRoom
          ? 'room'
          : canShare()
            ? 'direct'
            : libraryTargets[0]
              ? targetKey(libraryTargets[0])
              : 'room';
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
    // Uploads go only to the room this tab is in, while it may still upload there.
    const allowed = roomId => Boolean(state?.durable && state.id === roomId && hasRoomIntake(state));
    if (transfers.list.some(transfer => transfer.destination.kind === 'room' && !allowed(transfer.destination.roomId)))
      void transfers.leaveRooms(allowed);
    if (!dialog.open || mode !== 'room') return;
    if (!allowed(openRoomId)) {
      openRoomId = null;
      uburoomDialogs.close(dialog, 'room-changed');
      return;
    }
    canTempRoom = Boolean(state.canUploadRoomFiles ?? state.canUploadFiles);
    renderTransfers();
  }

  return {
    open,
    openLibrary,
    openWithDraft,
    fileDrop: {
      accept: ACCEPT,
      allowed: state =>
        state.canUploadRoomFiles || state.canUploadLibraryFiles || (direct?.capable && state.canShareDirect),
      openDraft: file => openWithDraft({ file }),
    },
    fetchIntake: fetchIntakeSnapshot,
    refreshIntake: fetchIntake,
    fetchTargets,
    deleteLibraryItem,
    promoteRoomUpload,
    uploadPeer(file, entry) {
      const view = getState();
      if (!view?.canUploadRoomFiles || view.id !== entry.roomId) return;
      const transfer = transfers.add(file, { kind: 'room', roomId: entry.roomId });
      transfer.peerEntry = entry;
      transfer.queued = true;
    },
    async savePeer(file, trigger) {
      const roomId = getState()?.id;
      const targets = await fetchTargets();
      if (roomId !== getState()?.id) return;
      if (!targets.length) throw new Error('No writable library available.');
      return openLibrary(targets[0], trigger, { file });
    },
    syncRoomState,
    /** The File this tab uploaded as a video, to play it here without streaming it back. */
    localFile: (serverId, mediaId) => transfers.localFile(serverId, mediaId),
    dialog,
  };
}

export { mount };
