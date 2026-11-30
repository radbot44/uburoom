// @ts-check
/* Downloads UI (Phase 4): header button, Downloads list dialog (storage status, progress, pause/resume/cancel,
 * play/delete), and Download options dialog (first-time folder choice, original vs converted, quality and tracks). */
import { reconcileList } from '../watch-controls.js';
import * as uburoomDialogs from '../watch-dialogs.js';
import * as uburoomIcons from '../icons.js';
import { $ } from './page.js';

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function formatSpeed(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return '';
  return formatBytes(n) + '/s';
}

/**
 * @param {Document} doc
 * @param {{
 *   downloads: ReturnType<typeof import('./downloads.js').createDownloadManager>,
 *   isOffline: () => boolean,
 *   isGuest: () => boolean,
 *   isSignedIn: () => boolean,
 *   playDownload: (record: any) => Promise<void>,
 *   toasts?: any,
 * }} deps
 */
export function mount(doc, deps) {
  const { downloads } = deps;
  const trigger = $('downloads-open');
  const badge = $('downloads-open-badge');
  const listDialog = $('downloads-dialog');
  const storageBar = $('downloads-storage-bar');
  const listContainer = $('downloads-list');
  const listError = $('downloads-dialog-error');
  const optionsDialog = $('download-options-dialog');
  const optionsBody = $('download-options-body');
  const optionsError = $('download-options-error');
  const optionsSubmit = $('download-options-submit');

  let currentOptionsItem = null;
  let currentOptionsData = null;
  let optionsBusy = false;

  function showListError(message) {
    if (!listError) return;
    listError.textContent = message || '';
    listError.hidden = !message;
  }

  function showOptionsError(message) {
    if (!optionsError) return;
    optionsError.textContent = message || '';
    optionsError.hidden = !message;
  }

  function renderTrigger() {
    if (!trigger) return;
    const list = downloads.list();
    const canSee = (downloads.serverEnabled() && deps.isSignedIn() && !deps.isGuest()) || list.length > 0;
    trigger.hidden = !canSee;
    const active = downloads.activeCount();
    if (badge) {
      badge.hidden = active <= 0;
      badge.textContent = active > 0 ? String(active) : '';
    }
    trigger.title = active > 0 ? `Downloads (${active} active)` : 'Downloads';
    trigger.setAttribute('aria-label', trigger.title);
  }

  async function renderStorageBar() {
    if (!storageBar) return;
    const cfg = downloads.config();
    storageBar.replaceChildren();

    const info = doc.createElement('div');
    info.className = 'downloads-storage-info';
    const title = doc.createElement('p');
    title.className = 'downloads-storage-title';
    title.append(uburoomIcons.icon(doc, 'folder'));
    const label = doc.createElement('span');

    const actions = doc.createElement('div');
    actions.className = 'downloads-storage-actions';

    if (cfg.mode === 'fsa') {
      label.textContent = 'Folder: ' + (cfg.folderName || 'Downloads');
      title.append(label);
      info.append(title);
      const perm = await downloads.checkFolderPermission('readwrite');
      if (perm !== 'granted') {
        const allowBtn = doc.createElement('button');
        allowBtn.type = 'button';
        allowBtn.className = 'primary';
        allowBtn.textContent = 'Allow folder access';
        allowBtn.addEventListener('click', async () => {
          showListError('');
          try {
            await downloads.requestFolderPermission('readwrite');
            void renderStorageBar();
          } catch (err) {
            showListError(err?.message || 'Could not access folder');
          }
        });
        actions.append(allowBtn);
      }
      if (downloads.supportsFolderPicker()) {
        const changeBtn = doc.createElement('button');
        changeBtn.type = 'button';
        changeBtn.className = 'quiet';
        changeBtn.textContent = 'Change folder';
        changeBtn.addEventListener('click', async () => {
          showListError('');
          try {
            await downloads.chooseFolder();
          } catch (err) {
            if (err?.name !== 'AbortError') showListError(err?.message || 'Could not change folder');
          }
        });
        actions.append(changeBtn);
      }
    } else if (cfg.mode === 'opfs') {
      label.textContent = 'Browser storage';
      title.append(label);
      info.append(title);
      const warn = doc.createElement('p');
      warn.className = 'downloads-storage-warning';
      warn.textContent = 'Clearing site data deletes downloads.';
      info.append(warn);
      if (downloads.supportsFolderPicker()) {
        const pickBtn = doc.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'quiet';
        pickBtn.textContent = 'Choose folder';
        pickBtn.addEventListener('click', async () => {
          showListError('');
          try {
            await downloads.chooseFolder();
          } catch (err) {
            if (err?.name !== 'AbortError') showListError(err?.message || 'Could not select folder');
          }
        });
        actions.append(pickBtn);
      }
    } else {
      label.textContent = 'No downloads folder chosen yet';
      title.append(label);
      info.append(title);
      if (downloads.supportsFolderPicker()) {
        const pickBtn = doc.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'primary';
        pickBtn.textContent = 'Choose folder';
        pickBtn.addEventListener('click', async () => {
          showListError('');
          try {
            await downloads.chooseFolder();
          } catch (err) {
            if (err?.name !== 'AbortError') showListError(err?.message || 'Could not select folder');
          }
        });
        actions.append(pickBtn);
      }
      if (downloads.supportsOpfs()) {
        const opfsBtn = doc.createElement('button');
        opfsBtn.type = 'button';
        opfsBtn.className = 'quiet';
        opfsBtn.textContent = 'Use browser storage';
        opfsBtn.addEventListener('click', () => void downloads.useBrowserStorage());
        actions.append(opfsBtn);
      }
    }

    storageBar.append(info, actions);
  }

  function statusSummary(rec) {
    if (rec.status === 'queued') return { text: 'Waiting for a conversion slot on the server…', cls: '' };
    if (rec.status === 'preparing') {
      const parts = ['Preparing on server'];
      if (typeof rec.encodeProgress === 'number' && rec.encodeProgress > 0)
        parts.push(Math.round(rec.encodeProgress * 100) + '%');
      if (typeof rec.encodeSpeed === 'number' && rec.encodeSpeed > 0) parts.push(rec.encodeSpeed.toFixed(1) + '×');
      if (rec.bytesDownloaded > 0) parts.push('Downloaded ' + formatBytes(rec.bytesDownloaded));
      return { text: parts.join(' · '), cls: '' };
    }
    if (rec.status === 'downloading') {
      const parts = ['Downloading'];
      if (rec.size) parts.push(`${formatBytes(rec.bytesDownloaded)} / ${formatBytes(rec.size)}`);
      else if (rec.bytesDownloaded > 0) parts.push(formatBytes(rec.bytesDownloaded));
      const spd = formatSpeed(rec.bytesPerSecond);
      if (spd) parts.push(spd);
      return { text: parts.join(' · '), cls: '' };
    }
    if (rec.status === 'verifying') return { text: 'Verifying integrity…', cls: '' };
    if (rec.status === 'paused') {
      const parts = ['Paused'];
      if (rec.size) parts.push(`${formatBytes(rec.bytesDownloaded)} / ${formatBytes(rec.size)}`);
      else if (rec.bytesDownloaded > 0) parts.push(formatBytes(rec.bytesDownloaded));
      return { text: parts.join(' · '), cls: '' };
    }
    if (rec.status === 'ready') {
      const parts = ['Ready'];
      if (rec.size) parts.push(formatBytes(rec.size));
      return { text: parts.join(' · '), cls: 'is-ready' };
    }
    return { text: rec.error || 'Download failed', cls: 'is-error' };
  }

  function progressFraction(rec) {
    if (rec.status === 'verifying') return 1;
    if (rec.status === 'queued') return null;
    if (rec.size && rec.size > 0) return Math.min(1, Math.max(0, (rec.bytesDownloaded || 0) / rec.size));
    if (rec.estimatedTotal && rec.estimatedTotal > 0 && rec.bytesDownloaded > 0)
      return Math.min(0.99, rec.bytesDownloaded / rec.estimatedTotal);
    if (typeof rec.encodeProgress === 'number' && rec.encodeProgress > 0) return Math.min(0.99, rec.encodeProgress);
    return null;
  }

  function renderList() {
    renderTrigger();
    if (!listDialog?.open || !listContainer) return;
    void renderStorageBar();
    const list = downloads.list();
    const offline = deps.isOffline();
    reconcileList(listContainer, list, {
      key: rec => rec.localId,
      empty: () => {
        const empty = doc.createElement('p');
        empty.className = 'downloads-empty';
        empty.textContent =
          'No downloads yet. Open any movie or episode to download it for offline viewing or local room playback.';
        return empty;
      },
      create(entry) {
        const row = doc.createElement('div');
        row.className = 'download-row';

        const top = doc.createElement('div');
        top.className = 'download-row-top';

        const info = doc.createElement('div');
        info.className = 'download-row-info';

        const title = doc.createElement('p');
        title.className = 'download-row-title';
        info.append(title);

        const meta = doc.createElement('p');
        meta.className = 'download-row-meta';
        info.append(meta);

        const statusEl = doc.createElement('p');
        statusEl.className = 'download-row-status';
        info.append(statusEl);

        const actions = doc.createElement('div');
        actions.className = 'download-row-actions';

        const pauseBtn = doc.createElement('button');
        pauseBtn.type = 'button';
        pauseBtn.className = 'quiet';
        pauseBtn.textContent = 'Pause';
        pauseBtn.addEventListener('click', () => void downloads.pause(entry.item.localId));

        const cancelBtn = doc.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'quiet';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => void downloads.cancel(entry.item.localId));

        const resumeBtn = doc.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.className = 'primary';
        resumeBtn.addEventListener('click', async () => {
          showListError('');
          try {
            await downloads.resume(entry.item.localId);
          } catch (err) {
            showListError(err?.message || 'Could not resume download');
          }
        });

        const playBtn = doc.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'primary';
        playBtn.textContent = 'Play';
        playBtn.addEventListener('click', async () => {
          showListError('');
          try {
            listDialog.close();
            await deps.playDownload(entry.item);
          } catch (err) {
            showListError(err?.message || 'Could not play download');
          }
        });

        const delBtn = doc.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'quiet';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', () => void downloads.remove(entry.item.localId, { deleteFile: true }));

        top.append(info, actions);
        row.append(top);

        const bar = doc.createElement('div');
        bar.className = 'download-progress';
        const fill = doc.createElement('div');
        fill.className = 'download-progress-fill';
        bar.append(fill);

        return {
          el: row,
          refs: {
            title,
            meta,
            statusEl,
            actions,
            actionGroup: '',
            pauseBtn,
            cancelBtn,
            resumeBtn,
            playBtn,
            delBtn,
            bar,
            fill,
          },
        };
      },
      patch(entry) {
        const { el: row, item: rec, refs } = entry;
        if (row.dataset.localId !== rec.localId) row.dataset.localId = rec.localId;
        const titleText = rec.title || rec.fileName;
        if (refs.title.textContent !== titleText) refs.title.textContent = titleText;
        const kindLabel =
          rec.kind === 'converted'
            ? 'Converted' + (rec.qualityLabel ? ' · ' + rec.qualityLabel : rec.quality ? ' · ' + rec.quality : '')
            : 'Original';
        const metaText = [rec.subtitle, kindLabel, rec.storage === 'fsa' ? 'Folder' : 'Browser storage']
          .filter(Boolean)
          .join(' · ');
        if (refs.meta.textContent !== metaText) refs.meta.textContent = metaText;
        const statusInfo = statusSummary(rec);
        const statusClass = 'download-row-status' + (statusInfo.cls ? ' ' + statusInfo.cls : '');
        if (refs.statusEl.className !== statusClass) refs.statusEl.className = statusClass;
        if (refs.statusEl.textContent !== statusInfo.text) refs.statusEl.textContent = statusInfo.text;

        const isActive = ['queued', 'preparing', 'downloading'].includes(rec.status);
        const isResumable = rec.status === 'paused' || rec.status === 'failed';
        const isReady = rec.status === 'ready';
        const nextGroup = isActive ? 'active' : isResumable ? 'resumable' : isReady ? 'ready' : 'none';
        if (refs.actionGroup !== nextGroup) {
          refs.actionGroup = nextGroup;
          if (nextGroup === 'active') refs.actions.replaceChildren(refs.pauseBtn, refs.cancelBtn);
          else if (nextGroup === 'resumable') refs.actions.replaceChildren(refs.resumeBtn, refs.cancelBtn);
          else if (nextGroup === 'ready') refs.actions.replaceChildren(refs.playBtn, refs.delBtn);
          else refs.actions.replaceChildren();
        }
        if (isResumable) {
          const resumeLabel = rec.status === 'failed' ? 'Retry' : 'Resume';
          if (refs.resumeBtn.textContent !== resumeLabel) refs.resumeBtn.textContent = resumeLabel;
          refs.resumeBtn.disabled = offline;
        }

        const showProgress = ['queued', 'preparing', 'downloading', 'verifying', 'paused'].includes(rec.status);
        if (showProgress) {
          if (refs.bar.parentNode !== row) row.append(refs.bar);
          const frac = progressFraction(rec);
          const fillClass = 'download-progress-fill' + (frac === null ? ' is-indeterminate' : '');
          if (refs.fill.className !== fillClass) refs.fill.className = fillClass;
          const width = frac !== null ? Math.round(frac * 100) + '%' : '';
          if (refs.fill.style.width !== width) refs.fill.style.width = width;
        } else if (refs.bar.parentNode === row) {
          refs.bar.remove();
        }
      },
    });
  }

  function openDownloadsDialog() {
    if (!listDialog) return;
    showListError('');
    uburoomDialogs.open(listDialog, trigger);
    renderList();
  }

  function renderOptionsDialog() {
    if (!optionsBody) return;
    optionsBody.replaceChildren();
    showOptionsError('');

    if (currentOptionsItem) {
      const heading = doc.createElement('div');
      const t = doc.createElement('p');
      t.className = 'download-options-title';
      t.textContent = currentOptionsItem.title || 'Download';
      heading.append(t);
      if (currentOptionsItem.subtitle) {
        const sub = doc.createElement('p');
        sub.className = 'download-options-subtitle';
        sub.textContent = currentOptionsItem.subtitle;
        heading.append(sub);
      }
      optionsBody.append(heading);
    }

    // First-time Chrome/Edge folder choice right inside the dialog.
    if (downloads.needsStorageChoice()) {
      if (optionsSubmit) optionsSubmit.hidden = true;
      const box = doc.createElement('div');
      box.className = 'download-storage-prompt';
      const p = doc.createElement('p');
      p.textContent =
        'Choose a folder on your computer for downloads. Installed apps keep permission to this folder across restarts.';
      const row = doc.createElement('div');
      row.className = 'download-storage-prompt-actions';

      const pick = doc.createElement('button');
      pick.type = 'button';
      pick.className = 'primary';
      pick.textContent = 'Choose downloads folder';
      pick.addEventListener('click', async () => {
        showOptionsError('');
        try {
          await downloads.chooseFolder();
          renderOptionsDialog();
        } catch (err) {
          if (err?.name !== 'AbortError') showOptionsError(err?.message || 'Could not open folder picker');
        }
      });

      const opfs = doc.createElement('button');
      opfs.type = 'button';
      opfs.className = 'quiet';
      opfs.textContent = 'Use browser storage instead';
      opfs.addEventListener('click', async () => {
        await downloads.useBrowserStorage();
        renderOptionsDialog();
      });

      row.append(pick, opfs);
      box.append(p, row);
      optionsBody.append(box);
      return;
    }

    if (optionsSubmit) optionsSubmit.hidden = false;

    if (!currentOptionsData) {
      if (optionsSubmit) optionsSubmit.disabled = true;
      const loading = doc.createElement('p');
      loading.className = 'hint';
      loading.textContent = 'Checking download options…';
      optionsBody.append(loading);
      return;
    }

    const data = currentOptionsData;
    const origOk = Boolean(data.original?.available);
    const convOk = Boolean(data.converted?.available);
    if (optionsSubmit) optionsSubmit.disabled = optionsBusy || (!origOk && !convOk);

    const choices = doc.createElement('div');
    choices.className = 'download-kind-choices';

    const defaultKind = origOk ? 'original' : convOk ? 'converted' : '';

    const makeChoice = (kind, titleText, hintText, enabled) => {
      const label = doc.createElement('label');
      label.className = 'download-kind-option' + (enabled ? '' : ' is-disabled');
      const radio = doc.createElement('input');
      radio.type = 'radio';
      radio.name = 'download-kind';
      radio.value = kind;
      radio.disabled = !enabled;
      radio.checked = enabled && kind === defaultKind;
      const text = doc.createElement('span');
      text.className = 'download-kind-text';
      const main = doc.createElement('span');
      main.className = 'download-kind-label';
      main.textContent = titleText;
      const hint = doc.createElement('span');
      hint.className = 'download-kind-hint';
      hint.textContent = hintText;
      text.append(main, hint);
      label.append(radio, text);
      return { label, radio };
    };

    const origHint = origOk
      ? [
          data.original.size ? formatBytes(data.original.size) : 'Original file',
          data.original.prepared ? 'Prepared on server first' : 'Untouched source file',
        ]
          .filter(Boolean)
          .join(' · ')
      : data.original?.reason || 'Unavailable';
    const convHint = convOk
      ? 'Matroska copy · starts downloading while encoding'
      : data.converted?.reason || 'Unavailable';

    const origChoice = makeChoice('original', 'Original file', origHint, origOk);
    const convChoice = makeChoice('converted', 'Converted copy', convHint, convOk);
    choices.append(origChoice.label, convChoice.label);
    optionsBody.append(choices);

    // Converted options section
    const convSection = doc.createElement('div');
    convSection.className = 'download-converted-fields';
    convSection.hidden = defaultKind !== 'converted';

    if (convOk) {
      const qualities = data.converted.qualities || [];
      if (qualities.length) {
        const qWrap = doc.createElement('div');
        const qLabel = doc.createElement('label');
        qLabel.className = 'download-field-label';
        qLabel.htmlFor = 'download-quality-select';
        qLabel.textContent = 'Quality';
        const select = doc.createElement('select');
        select.id = 'download-quality-select';
        select.name = 'quality';
        for (const q of qualities) {
          const opt = doc.createElement('option');
          opt.value = q.id;
          opt.textContent = q.label || q.id;
          select.append(opt);
        }
        qWrap.append(qLabel, select);
        convSection.append(qWrap);
      }

      if (data.converted.tracksKnown === false) {
        const note = doc.createElement('p');
        note.className = 'hint';
        note.textContent = 'Audio and subtitle tracks are included automatically once fetched.';
        convSection.append(note);
      } else {
        const audioTracks = data.converted.audio || [];
        if (audioTracks.length) {
          const aWrap = doc.createElement('div');
          const aLabel = doc.createElement('span');
          aLabel.className = 'download-field-label';
          aLabel.textContent = 'Audio tracks';
          const list = doc.createElement('div');
          list.className = 'download-track-list';
          for (const track of audioTracks) {
            const item = doc.createElement('label');
            item.className = 'download-track-item';
            const cb = doc.createElement('input');
            cb.type = 'checkbox';
            cb.name = 'audio';
            cb.value = track.id;
            cb.checked =
              track.id === data.converted.defaultAudio || (audioTracks.length === 1 && !data.converted.defaultAudio);
            item.append(cb, doc.createTextNode(track.label || track.id));
            list.append(item);
          }
          aWrap.append(aLabel, list);
          convSection.append(aWrap);
        }

        const keepWrap = doc.createElement('label');
        keepWrap.className = 'download-track-item';
        const keepCb = doc.createElement('input');
        keepCb.type = 'checkbox';
        keepCb.name = 'keepAudio';
        keepWrap.append(keepCb, doc.createTextNode('Keep original audio tracks (no audio re-encode)'));
        convSection.append(keepWrap);

        const subTracks = data.converted.subtitles || [];
        if (subTracks.length) {
          const sWrap = doc.createElement('div');
          const sLabel = doc.createElement('span');
          sLabel.className = 'download-field-label';
          sLabel.textContent = 'Subtitles';
          const list = doc.createElement('div');
          list.className = 'download-track-list';
          for (const track of subTracks) {
            const item = doc.createElement('label');
            item.className = 'download-track-item';
            const cb = doc.createElement('input');
            cb.type = 'checkbox';
            cb.name = 'subtitles';
            cb.value = track.id;
            cb.checked = Boolean(track.default || track.forced);
            item.append(cb, doc.createTextNode(track.label || track.id));
            list.append(item);
          }
          sWrap.append(sLabel, list);
          convSection.append(sWrap);
        }
      }
    }

    const syncKind = () => {
      convSection.hidden = !convChoice.radio.checked;
    };
    origChoice.radio.addEventListener('change', syncKind);
    convChoice.radio.addEventListener('change', syncKind);
    optionsBody.append(convSection);

    if (downloads.config().mode === 'opfs') {
      const warn = doc.createElement('p');
      warn.className = 'downloads-storage-warning';
      warn.textContent = 'Saved in browser storage. Clearing site data deletes downloads.';
      optionsBody.append(warn);
    }
  }

  async function openOptions(item, returnFocusEl) {
    if (!optionsDialog || !item?.serverId || !item?.id) return;
    currentOptionsItem = {
      serverId: item.serverId,
      mediaId: item.id,
      title: item.title,
      subtitle: item.subtitle,
      type: item.type,
    };
    currentOptionsData = null;
    optionsBusy = false;
    uburoomDialogs.open(optionsDialog, returnFocusEl);
    renderOptionsDialog();

    try {
      const data = await downloads.fetchOptions(item.serverId, item.id);
      if (currentOptionsItem?.mediaId !== item.id) return;
      currentOptionsData = data;
      renderOptionsDialog();
    } catch (err) {
      if (currentOptionsItem?.mediaId !== item.id) return;
      showOptionsError(err?.message || 'Could not load download options');
      if (optionsSubmit) optionsSubmit.disabled = true;
    }
  }

  async function submitOptions() {
    if (!currentOptionsItem || !currentOptionsData || optionsBusy) return;
    const form = $('download-options-form');
    const kind = form?.querySelector('input[name="download-kind"]:checked')?.value;
    if (!kind) return;

    optionsBusy = true;
    if (optionsSubmit) {
      optionsSubmit.disabled = true;
      optionsSubmit.textContent = 'Starting…';
    }
    showOptionsError('');

    try {
      const qualitySelect = form.querySelector('select[name="quality"]');
      const quality = qualitySelect?.value;
      const qualityLabel = qualitySelect?.selectedOptions?.[0]?.textContent;
      const audio = [...form.querySelectorAll('input[name="audio"]:checked')].map(el => el.value);
      const subtitles = [...form.querySelectorAll('input[name="subtitles"]:checked')].map(el => el.value);
      const keepAudio = Boolean(form.querySelector('input[name="keepAudio"]')?.checked);

      await downloads.start({
        serverId: currentOptionsItem.serverId,
        mediaId: currentOptionsItem.mediaId,
        title: currentOptionsData.title || currentOptionsItem.title,
        subtitle: currentOptionsData.subtitle || currentOptionsItem.subtitle,
        type: currentOptionsData.type || currentOptionsItem.type,
        kind,
        quality: kind === 'converted' ? quality : undefined,
        qualityLabel: kind === 'converted' ? qualityLabel : undefined,
        audio: kind === 'converted' && audio.length ? audio : undefined,
        subtitles: kind === 'converted' ? subtitles : undefined,
        keepAudio: kind === 'converted' ? keepAudio : undefined,
        estimatedSize: kind === 'original' ? currentOptionsData.original?.size : undefined,
        prepared: kind === 'converted' || Boolean(currentOptionsData.original?.prepared),
      });
      optionsDialog.close('started');
      openDownloadsDialog();
    } catch (err) {
      showOptionsError(err?.message || 'Could not start download');
    } finally {
      optionsBusy = false;
      if (optionsSubmit) {
        optionsSubmit.disabled = false;
        optionsSubmit.textContent = 'Download';
      }
    }
  }

  if (trigger) trigger.addEventListener('click', openDownloadsDialog);
  $('downloads-dialog-close')?.addEventListener('click', () => listDialog?.close());
  $('download-options-close')?.addEventListener('click', () => optionsDialog?.close());
  $('download-options-cancel')?.addEventListener('click', () => optionsDialog?.close());
  $('download-options-form')?.addEventListener('submit', event => {
    event.preventDefault();
    void submitOptions();
  });

  downloads.subscribe(() => renderList());
  renderTrigger();

  return {
    renderTrigger,
    openDownloadsDialog,
    openOptions,
  };
}
