/* Playback queue and history UI; safe DOM only, shared command engine. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { syncPosterFill } from './watch-library-pictures.js';

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) {
    return h + ':' + String(m % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  return m + ':' + String(s % 60).padStart(2, '0');
}

function mount(
  host,
  {
    request,
    getState,
    getMe,
    fail,
    changed,
    execute,
    openLibraryItem,
    artwork,
    openSettings,
    openRoomUploads,
    browseMedia,
    openPoll,
    getSettingsState = getState,
    saveSettings,
    // The page's scheduler (web/watch/scheduler.js); a plain interval elsewhere.
    every = (ms, run) => setInterval(run, ms),
  },
) {
  const doc = host.ownerDocument;
  let centerPending = true,
    hadHistory = false;
  let centerAfterFetch = true;
  let currentKey = '';
  let currentTargetKey;
  let capabilityKey = '';

  function formatSubtitle(item) {
    if (!item) return '';
    const parts = [];
    if (item.grandparentTitle) parts.push(item.grandparentTitle);
    if (item.parentTitle) parts.push(item.parentTitle);
    if (item.type === 'episode' && Number.isInteger(item.index)) {
      const hasEpisode = parts.some(p => /episode/i.test(p));
      if (!hasEpisode) {
        parts.push('Episode ' + item.index);
      }
    }
    return parts.join(' · ');
  }
  let currentQueue = { items: [], total: 0, queueRevision: 0 };
  let currentHistory = { items: [], total: 0 };
  let fetching = null;
  let refetchNeeded = false;
  let refetchForce = false;
  let busy = false;
  let autoplayPending = false;
  let bulkPending = false;
  let autoPending = false;
  let lastAutoplayError = '';
  let lastFetchedRevision = -1;
  let lastFetchedRoomId = null;
  let queueSelection = 0;
  let lastSuggestionsKey = '';
  let suggestionsExpanded = false;

  function node(tag, parent, text, className) {
    const el = doc.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    parent?.append(el);
    return el;
  }

  function button(parent, label, iconName, action, disabled = false, className = 'quiet') {
    const b = node('button', parent, undefined, className);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.disabled = disabled;
    if (iconName) {
      b.append(uburoomIcons.icon(doc, iconName));
    } else {
      b.textContent = label;
    }
    if (action) b.addEventListener('click', action);
    return b;
  }

  const popups = uburoomDialogs;
  const confirm = message => popups.confirm(message, { destructive: true });

  host.replaceChildren();
  const header = node('header', host, undefined, 'queue-header watch-panel-header');
  const heading = node('h2', header, undefined, 'queue-heading watch-panel-heading');
  const symbol = node('span', heading, undefined, 'watch-panel-symbol');
  symbol.id = 'queue-symbol';
  symbol.setAttribute('aria-hidden', 'true');
  symbol.append(uburoomIcons.icon(doc, 'player-track-next'));
  const queueTitle = node('span', heading, 'Queue', 'watch-panel-title');
  queueTitle.id = 'queue-title';
  const headerActions = node('div', header, undefined, 'queue-header-actions watch-control-group watch-header-actions');
  const uploadOpen = button(
    headerActions,
    'Add a file to this room',
    'upload',
    () => openRoomUploads?.(uploadOpen),
    false,
    'icon-button',
  );
  uburoomControls.content(uploadOpen, { label: 'Add a file to this room', icon: 'upload', iconOnly: true });
  uploadOpen.id = 'queue-upload-open';
  uploadOpen.classList.add('queue-upload-open', 'watch-header-control');
  uploadOpen.hidden = true;
  const autoOpen = button(headerActions, 'Queue settings', 'settings', () => openSettings(), false, 'icon-button');
  uburoomControls.content(autoOpen, { label: 'Queue settings', icon: 'settings', iconOnly: true });
  autoOpen.id = 'queue-auto-open';
  autoOpen.classList.add('queue-auto-open', 'watch-header-control');
  const body = node('div', host);
  body.id = 'queue-body';
  // Second header row: the continuation switches, then Jump to Now Playing.
  const toolbar = node('div', header, undefined, 'queue-toolbar watch-toolbar');
  const continuation = node('div', toolbar, undefined, 'queue-continuation queue-quick-controls watch-control-group');
  const autoplayPill = uburoomControls.switchPill(doc, { label: 'Auto-play' });
  const autoplayLabel = autoplayPill.element,
    autoplayToggle = autoplayPill.input;
  autoplayToggle.id = 'queue-autoplay';
  const autoPill = uburoomControls.switchPill(doc, { label: 'Auto-queue', accent: 'secondary' });
  const autoLabel = autoPill.element,
    autoToggle = autoPill.input;
  autoToggle.id = 'queue-auto-toggle';
  autoToggle.classList.add('queue-auto-toggle');
  continuation.append(autoplayLabel, autoLabel);
  const centerButton = button(toolbar, 'Jump to Now Playing', 'center', () => centerCurrent(true));
  uburoomControls.content(centerButton, { label: 'Jump to Now Playing', icon: 'center' });
  centerButton.id = 'queue-center';
  centerButton.classList.add('queue-center');
  const timeline = node('div', body, undefined, 'queue-timeline');
  const navigation = node('div', timeline, undefined, 'queue-navigation');
  const previousButton = button(navigation, 'Scroll toward history', 'up', () => scrollEntries(-1));
  previousButton.id = 'queue-scroll-previous';
  const previousCount = node('span', previousButton, '', 'queue-navigation-count');
  const nextButton = button(navigation, 'Scroll toward upcoming videos', 'down', () => scrollEntries(1));
  const nextCount = node('span', nextButton, '', 'queue-navigation-count');
  nextButton.id = 'queue-scroll-next';
  const layout = node('div', timeline, undefined, 'queue-layout');
  layout.tabIndex = 0;
  layout.setAttribute('role', 'region');
  layout.setAttribute('aria-label', 'Playback queue timeline');
  const historyView = node('section', layout, undefined, 'queue-view queue-history-view');
  historyView.id = 'queue-history-view';
  historyView.setAttribute('aria-label', 'Playback history');
  const nowPlayingBox = node('div', layout, undefined, 'queue-now-playing');
  // Pending suggestions sit between Now Playing and Upcoming: absent when there are none, one row when collapsed.
  const suggestionsView = node('section', layout, undefined, 'queue-suggestions');
  suggestionsView.id = 'queue-suggestions';
  suggestionsView.setAttribute('aria-label', 'Suggestions');
  suggestionsView.hidden = true;
  const suggestionsToggle = button(
    suggestionsView,
    'Show suggestions',
    undefined,
    () => {
      suggestionsExpanded = !suggestionsExpanded;
      renderSuggestions();
    },
    false,
    'quiet queue-suggestions-toggle',
  );
  suggestionsToggle.id = 'queue-suggestions-toggle';
  suggestionsToggle.setAttribute('aria-controls', 'queue-suggestions-list');
  const suggestionsPollBtn = button(
    suggestionsView,
    'Poll these',
    undefined,
    () => {
      const options = suggestionPollOptions();
      if (options.length < 2) return;
      openPoll?.({ question: 'Which suggestion should we watch next?', options });
    },
    false,
    'quiet queue-suggestions-poll',
  );
  suggestionsPollBtn.id = 'queue-suggestions-poll';
  suggestionsPollBtn.hidden = true;
  const suggestionsList = node('div', suggestionsView, undefined, 'queue-list queue-suggestions-list');
  suggestionsList.id = 'queue-suggestions-list';
  const upcomingView = node('section', layout, undefined, 'queue-view queue-upcoming-view');
  upcomingView.id = 'queue-upcoming-view';
  upcomingView.setAttribute('aria-label', 'Upcoming videos');
  const emptyScreen = node('section', body, undefined, 'queue-empty-screen');
  emptyScreen.id = 'queue-empty-screen';
  emptyScreen.append(uburoomIcons.icon(doc, 'queue'));
  const emptyTitle = node('h3', emptyScreen, '', 'queue-empty-title');
  const emptyText = node(
    'p',
    emptyScreen,
    'Join or create a room, then add movies and episodes here. They play in order for everyone.',
    'queue-empty-text',
  );
  const emptyActions = node('div', emptyScreen, undefined, 'queue-empty-actions');
  const emptyBrowse = button(emptyActions, 'Browse media', 'media', () => browseMedia());
  node('span', emptyBrowse, 'Browse media');
  const emptyUpload = button(emptyActions, 'Add a file to this room', 'upload', () => openRoomUploads?.(emptyUpload));
  emptyUpload.id = 'queue-empty-upload';
  emptyUpload.hidden = true;
  node('span', emptyUpload, 'Add file');
  const footer = node('div', body, undefined, 'queue-footer');

  let rememberedAuto = null,
    rememberedRoom,
    lastAutoNextKey = '';
  autoToggle.addEventListener('change', async () => {
    if (autoPending) return;
    autoPending = true;
    renderContinuation();
    uburoomPopover.show(autoLabel, { text: 'Saving…', state: 'loading' });
    const targetAuto = autoToggle.checked
      ? rememberedAuto || { mode: 'continue', scope: null, includeSpecials: false }
      : { mode: 'off', scope: null, includeSpecials: false };
    try {
      await mutate('auto', targetAuto);
      await changed();
      uburoomPopover.show(autoLabel, { text: 'Auto-queue saved.', state: 'success' });
    } catch (error) {
      uburoomPopover.show(autoLabel, { text: error.message, state: 'error' });
    } finally {
      autoPending = false;
      renderContinuation();
    }
  });

  autoplayToggle.addEventListener('change', async () => {
    if (autoplayPending) return;
    autoplayPending = true;
    renderContinuation();
    uburoomPopover.show(autoplayLabel, { text: 'Saving…', state: 'loading' });
    try {
      await execute({ action: 'media.autoplay.set', args: { enabled: autoplayToggle.checked } });
      uburoomPopover.show(autoplayLabel, { text: 'Auto-play saved.', state: 'success' });
    } catch (error) {
      uburoomPopover.show(autoplayLabel, { text: error.message, state: 'error' });
    } finally {
      autoplayPending = false;
      renderContinuation();
    }
  });

  function renderContinuation() {
    const state = getState();
    autoplayPill.update({
      checked: autoplayPending ? autoplayToggle.checked : state?.autoplay?.enabled !== false,
      disabled: autoplayPending || !state?.capabilities?.autoplay,
      reason: autoplayPending
        ? 'Saving Auto-play…'
        : !state?.capabilities?.autoplay
          ? 'Auto-play is unavailable for your role.'
          : '',
    });
    autoOpen.disabled = !state?.durable;
    autoOpen.title = autoOpen.disabled ? 'Join a room to change queue settings.' : 'Queue settings';
    const auto = state?.queueSummary?.autoQueue;
    if (rememberedRoom !== state?.id) {
      rememberedAuto = null;
      rememberedRoom = state?.id;
    }
    if (auto?.mode && auto.mode !== 'off')
      rememberedAuto = { mode: auto.mode, scope: auto.scope, includeSpecials: auto.includeSpecials };
    autoPill.update({
      checked: autoPending ? autoToggle.checked : !!auto?.mode && auto.mode !== 'off',
      disabled: autoPending || !state?.capabilities?.editQueue,
      reason: autoPending
        ? 'Saving Auto-queue…'
        : !state?.capabilities?.editQueue
          ? 'Queue editing is unavailable for your role.'
          : '',
    });
    if (state?.autoplay?.error && state.autoplay.error !== lastAutoplayError) {
      uburoomPopover.show(autoplayLabel, { text: state.autoplay.error, state: 'error' });
    }
    lastAutoplayError = state?.autoplay?.error || '';
  }
  renderContinuation();

  const bulkDialog = node('dialog', doc.body, undefined, 'watch-dialog queue-dialog');
  bulkDialog.id = 'queue-bulk-dialog';
  bulkDialog.setAttribute('aria-labelledby', 'queue-bulk-title');
  const bulkHeader = node('header', bulkDialog);
  const bulkTitle = node('h2', bulkHeader, 'Add episodes to queue');
  bulkTitle.id = 'queue-bulk-title';
  const bulkDescription = node('p', bulkDialog, '', 'hint');
  const bulkFilterLabel = node('label', bulkDialog, 'Episodes');
  const bulkFilter = node('select', bulkFilterLabel);
  bulkFilter.id = 'queue-bulk-filter';
  for (const [value, label] of [
    ['all', 'All episodes'],
    ['unfinished', 'Unfinished by this room'],
  ]) {
    const option = node('option', bulkFilter, label);
    option.value = value;
  }
  const bulkSpecialLabel = node('label', bulkDialog, undefined, 'watch-switch-label');
  const bulkSpecials = node('input', bulkSpecialLabel);
  bulkSpecials.type = 'checkbox';
  bulkSpecials.id = 'queue-bulk-specials';
  bulkSpecials.className = 'watch-switch';
  bulkSpecials.setAttribute('role', 'switch');
  bulkSpecialLabel.append(doc.createTextNode('Include Specials (Season 0)'));
  node(
    'p',
    bulkDialog,
    'Current and upcoming episodes are excluded. The server limits upcoming videos; an addition that exceeds its limit is rejected in full.',
    'hint',
  );
  const bulkStatus = node('p', bulkDialog, '', 'hint');
  bulkStatus.setAttribute('role', 'status');
  const bulkActions = node('footer', bulkDialog, undefined, 'dialog-footer');
  const bulkCancel = button(bulkActions, 'Cancel', undefined, () => popups.close(bulkDialog));
  const bulkSubmit = button(bulkActions, 'Add to queue', undefined, undefined, false, 'primary');
  bulkSubmit.id = 'queue-bulk-submit';
  let bulkDirty = false;
  bulkFilter.addEventListener('change', () => {
    bulkDirty = true;
  });
  bulkSpecials.addEventListener('change', () => {
    bulkDirty = true;
  });
  popups.register(bulkDialog, { busy: () => bulkPending, dirty: () => bulkDirty });

  async function bulk(item, trigger) {
    if (item.type === 'playlist') {
      const roomId = getState()?.id;
      if (!roomId || !getState()?.capabilities?.addQueue) return;
      try {
        const result = await mutate('bulk', {
          type: 'playlist',
          mediaId: item.id,
          ...(item.serverId ? { serverId: item.serverId } : {}),
          unfinished: false,
          includeSpecials: false,
        });
        if (trigger) {
          uburoomPopover.show(trigger, {
            text:
              'Videos added to queue' + (Number.isInteger(result?.addedCount) ? ': ' + result.addedCount : '') + '.',
            state: 'success',
          });
        }
      } catch (error) {
        if (trigger) uburoomPopover.show(trigger, { text: error.message, state: 'error' });
      }
      return;
    }
    if (bulkDialog.open) return;
    const roomId = getState()?.id;
    if (!roomId) return;
    bulkTitle.textContent = 'Add ' + (item.type === 'season' ? 'season' : 'show') + ' to queue';
    bulkDescription.textContent =
      item.title + (item.episodeCount ? ' · ' + item.episodeCount + ' episodes available' : '');
    bulkDirty = false;
    bulkStatus.textContent = '';
    bulkSubmit.disabled = bulkCancel.disabled = false;
    bulkSubmit.onclick = async () => {
      if (getState()?.id !== roomId || !getState()?.capabilities?.addQueue) {
        bulkDialog.close();
        return;
      }
      bulkPending = true;
      bulkSubmit.disabled = bulkCancel.disabled = bulkFilter.disabled = bulkSpecials.disabled = true;
      bulkStatus.textContent = 'Loading episodes…';
      try {
        const result = await mutate('bulk', {
          type: item.type,
          mediaId: item.id,
          ...(item.serverId ? { serverId: item.serverId } : {}),
          unfinished: bulkFilter.value === 'unfinished',
          includeSpecials: bulkSpecials.checked,
        });
        bulkDialog.close('added');
        if (trigger) {
          uburoomPopover.show(trigger, {
            text:
              'Episodes added to queue' + (Number.isInteger(result?.addedCount) ? ': ' + result.addedCount : '') + '.',
            state: 'success',
          });
        }
      } catch (error) {
        bulkStatus.textContent = error.message;
      } finally {
        bulkPending = false;
        bulkSubmit.disabled = bulkCancel.disabled = bulkFilter.disabled = bulkSpecials.disabled = false;
      }
    };
    popups.open(bulkDialog);
    bulkFilter.focus();
  }

  const playbackControls = doc.getElementById('room-playback-controls');
  const settingsAutoplayLabel = node('label', playbackControls, undefined, 'watch-switch-label');
  const settingsAutoplay = node('input', settingsAutoplayLabel);
  settingsAutoplay.type = 'checkbox';
  settingsAutoplay.id = 'room-autoplay';
  settingsAutoplay.className = 'watch-switch';
  settingsAutoplay.setAttribute('role', 'switch');
  settingsAutoplayLabel.append(doc.createTextNode('Auto-play next video'));
  settingsAutoplay.addEventListener('change', async () => {
    settingsAutoplay.disabled = true;
    setAutoNotice('Saving…');
    try {
      await saveSettings({ autoplay: settingsAutoplay.checked });
      setAutoNotice('Saved', true);
    } catch (error) {
      setAutoNotice(error.message);
    } finally {
      settingsAutoplay.checked = getSettingsState()?.autoplay?.enabled !== false;
      settingsAutoplay.disabled = !getSettingsState()?.capabilities?.autoplay;
    }
  });
  const autoDialog = node('section', playbackControls, undefined, 'queue-settings settings-panel');
  autoDialog.id = 'queue-auto-dialog';
  autoDialog.setAttribute('aria-labelledby', 'queue-auto-title');
  node('h3', autoDialog, 'Auto-queue').id = 'queue-auto-title';
  const autoMode = node('select', autoDialog);
  autoMode.id = 'queue-auto-mode';
  autoMode.hidden = true;
  for (const [value, label] of [
    ['off', 'Off'],
    ['continue', 'Continue'],
    ['following', 'In order'],
    ['random', 'Shuffle'],
  ]) {
    const option = node('option', autoMode, label);
    option.value = value;
  }
  const autoModeGroup = node('div', autoDialog, undefined, 'button-group watch-segmented');
  autoModeGroup.id = 'queue-auto-mode-group';
  autoModeGroup.classList.add('queue-auto-mode-group');
  autoModeGroup.setAttribute('role', 'group');
  autoModeGroup.setAttribute('aria-labelledby', 'queue-auto-title');
  const modeButtons = new Map();
  for (const [value, label] of [
    ['off', 'Off'],
    ['continue', 'Continue'],
    ['following', 'In order'],
    ['random', 'Shuffle'],
  ]) {
    const btn = node('button', autoModeGroup, label, 'group-button');
    btn.type = 'button';
    btn.dataset.value = value;
    btn.title =
      value === 'off'
        ? 'Do not generate queued videos automatically.'
        : value === 'continue'
          ? 'Automatically queue the next episode of the last TV show in the queue.'
          : value === 'following'
            ? 'Queue episodes in order from the selected show.'
            : 'Shuffle videos from the selected source.';
    btn.setAttribute('aria-pressed', String(value === 'off'));
    btn.addEventListener('click', () => {
      if (autoMode.value !== value) {
        autoMode.value = value;
        autoMode.dispatchEvent(new Event('change', { bubbles: true }));
        syncAutoModeButtons();
      }
    });
    modeButtons.set(value, btn);
  }
  function syncAutoModeButtons() {
    for (const [val, btn] of modeButtons) {
      btn.setAttribute('aria-pressed', String(autoMode.value === val));
      btn.disabled = autoMode.disabled || (val === 'following' && draftScope.type !== 'show');
    }
  }
  uburoomControls.segmented(autoModeGroup);
  const autoSource = node('p', autoDialog, '', 'hint');
  autoSource.id = 'queue-auto-source';
  const sourceChange = button(autoDialog, 'Change source', undefined, () => {
    sourcePicker.hidden = false;
    void browseSources();
  });
  sourceChange.id = 'queue-source-change';
  sourceChange.classList.add('queue-source-change');
  const sourcePicker = node('section', autoDialog, undefined, 'queue-source-picker');
  sourcePicker.id = 'queue-source-picker';
  sourcePicker.hidden = true;
  const sourceTitle = node('strong', sourcePicker, 'Choose source');
  const sourceNotice = node('p', sourcePicker, '', 'hint');
  sourceNotice.setAttribute('role', 'status');
  const sourceRows = node('div', sourcePicker);
  const sourceNav = node('div', sourcePicker, undefined, 'dialog-actions');
  button(sourceNav, 'Libraries', undefined, () => void browseSources());
  button(sourceNav, 'Close picker', 'close', () => {
    sourcePicker.hidden = true;
  });
  let draftScope = { type: 'show' },
    sourceTicket = 0,
    autoRoom,
    autoTicket = 0,
    hasAutoDraft = false,
    autoNoticeTimer;
  popups.register(doc.getElementById('room-settings-dialog'), { dirty: () => hasAutoDraft, busy: () => autoPending });
  const sourceNames = new Map();
  function setAutoNotice(text, transient = false) {
    clearTimeout(autoNoticeTimer);
    autoNotice.textContent = text;
    if (transient)
      autoNoticeTimer = setTimeout(() => {
        if (autoNotice.textContent === text) autoNotice.textContent = '';
      }, 2500);
  }
  function sourceKey(scope, state = getSettingsState()) {
    return (
      scope.type +
      ':' +
      (scope.id || 'current:' + (state?.queueSummary?.current?.grandparentTitle || state?.mediaId || 'none'))
    );
  }
  function chooseSource(scope, title) {
    ++autoTicket;
    draftScope = scope;
    sourceNames.set(sourceKey(scope), title);
    autoSource.textContent = title;
    if (scope.type !== 'show' && autoMode.value === 'following') autoMode.value = 'random';
    sourcePicker.hidden = true;
    sourceChange.focus();
    autoDraftChanged();
  }
  async function browseSources(query = {}, title = 'Libraries') {
    const ticket = ++sourceTicket,
      roomId = getSettingsState()?.id;
    sourceTitle.textContent = title;
    sourceRows.replaceChildren();
    sourceNotice.textContent = 'Loading…';
    try {
      const data = await request('library.browse', { args: query });
      if (ticket !== sourceTicket || roomId !== getSettingsState()?.id || sourcePicker.hidden) return;
      sourceNotice.textContent = data.items.length ? '' : 'No sources available.';
      for (const item of data.items) {
        const row = node('div', sourceRows, undefined, 'source-row');
        node('span', row, item.title);
        if (item.type === 'library') {
          if (item.mediaType === 'movie')
            button(row, 'Use library', undefined, () => chooseSource({ type: 'library', id: item.id }, item.title));
          else button(row, 'Shows', undefined, () => void browseSources({ section: item.id }, item.title));
          button(
            row,
            'Collections',
            undefined,
            () => void browseSources({ section: item.id, tab: 'collections' }, item.title + ' collections'),
          );
        } else if (['show', 'collection'].includes(item.type))
          button(row, 'Use source', undefined, () => chooseSource({ type: item.type, id: item.id }, item.title));
      }
      if (data.nextOffset !== null && data.nextOffset !== undefined)
        button(
          sourceRows,
          'Next page',
          undefined,
          () => void browseSources({ ...query, offset: data.nextOffset }, title),
        );
      if (Number(query.offset) > 0)
        button(
          sourceRows,
          'Previous page',
          undefined,
          () => void browseSources({ ...query, offset: Math.max(0, Number(query.offset) - 48) }, title),
        );
    } catch (error) {
      if (ticket === sourceTicket) sourceNotice.textContent = error.message;
    }
  }
  async function sourceName(scope, state, ticket) {
    const key = sourceKey(scope, state);
    if (sourceNames.has(key)) {
      if (ticket === autoTicket && draftScope === scope) autoSource.textContent = sourceNames.get(key);
      return;
    }
    autoSource.textContent = 'Loading source…';
    try {
      let title;
      if (!scope.id) title = state.queueSummary?.current?.grandparentTitle;
      else if (scope.type === 'library')
        title = (await request('library.browse')).items.find(item => item.id === scope.id)?.title;
      else title = (await request('library.item', { args: { item: scope.id, type: scope.type } })).item.title;
      if (ticket !== autoTicket || getSettingsState()?.id !== state.id || draftScope !== scope) return;
      autoSource.textContent = title || 'Choose a source';
      if (title) sourceNames.set(key, title);
    } catch (error) {
      if (ticket === autoTicket && draftScope === scope)
        autoSource.textContent = 'Source unavailable: ' + error.message;
    }
  }
  function updateAutoFields() {
    autoActions.hidden = !hasAutoDraft;
    const hideSource = autoMode.value === 'off' || autoMode.value === 'continue';
    autoSource.hidden = sourceChange.hidden = hideSource;
    autoSpecialLabel.hidden = hideSource || draftScope.type !== 'show';
    autoMode.querySelector('[value=following]').disabled = draftScope.type !== 'show';
    if (hideSource) sourcePicker.hidden = true;
    syncAutoModeButtons();
  }
  function autoDraftChanged() {
    const saved = getSettingsState()?.queueSummary?.autoQueue;
    const usesSource = ['following', 'random'].includes(autoMode.value);
    hasAutoDraft =
      autoMode.value !== (saved?.mode || 'off') ||
      (usesSource &&
        (draftScope.type !== (saved?.scope?.type || 'show') ||
          draftScope.id !== saved?.scope?.id ||
          (draftScope.type === 'show' && autoSpecials.checked !== !!saved?.includeSpecials)));
    updateAutoFields();
  }
  autoMode.addEventListener('change', autoDraftChanged);
  const autoSpecialLabel = node('label', autoDialog, undefined, 'watch-switch-label');
  const autoSpecials = node('input', autoSpecialLabel);
  autoSpecials.type = 'checkbox';
  autoSpecials.id = 'queue-auto-specials';
  autoSpecials.className = 'queue-auto-specials watch-switch';
  autoSpecials.setAttribute('role', 'switch');
  autoSpecialLabel.append(doc.createTextNode('Include Specials (Season 0)'));
  autoSpecials.addEventListener('change', autoDraftChanged);
  const autoNotice = node('p', autoDialog, '', 'hint');
  autoNotice.setAttribute('role', 'status');
  const autoActions = node('div', autoDialog, undefined, 'dialog-actions queue-settings-footer');
  const autoCancel = button(autoActions, 'Discard changes', undefined, () => {
    hasAutoDraft = false;
    void openAuto();
    modeButtons.get(autoMode.value)?.focus();
  });
  const autoSave = button(autoActions, 'Save auto-queue', undefined, undefined, false, 'primary');
  autoSave.id = 'queue-auto-save';
  const progressRow = node('div', autoDialog, undefined, 'queue-progress-row');
  const autoReset = button(progressRow, 'Reset auto-queue progress', undefined, async () => {
    if (
      !(await confirm(
        'Reset auto-queue progress? Episode progress and repeat prevention will restart. Upcoming items and visible history stay unchanged.',
      ))
    )
      return;
    autoReset.disabled = true;
    setAutoNotice('Resetting…');
    try {
      await saveSettings({ resetProgress: true });
      setAutoNotice('Auto-queue progress reset', true);
      await changed();
    } catch (error) {
      setAutoNotice(error.message);
    } finally {
      autoReset.disabled = !getSettingsState()?.capabilities?.editQueue;
    }
  });
  autoReset.id = 'queue-auto-progress-reset';
  doc.addEventListener('room-playback-settings', () => {
    if (!autoPending && (!hasAutoDraft || autoRoom !== getSettingsState()?.id)) void openAuto();
  });
  async function openAuto(source) {
    const state = getSettingsState(),
      roomId = state?.id;
    if (!roomId) return;
    if (source) await openSettings();
    if (getSettingsState()?.id !== roomId) return;
    const config = state.queueSummary?.autoQueue;
    if (autoRoom !== roomId) {
      hasAutoDraft = false;
      sourceNames.clear();
    }
    autoRoom = roomId;
    if (!hasAutoDraft || source) {
      autoMode.value = source ? 'random' : config?.mode || 'off';
      autoSpecials.checked = !!config?.includeSpecials;
      draftScope = source?.scope || config?.scope || { type: 'show' };
      if (source) hasAutoDraft = true;
    }
    const ticket = ++autoTicket;
    if (source?.title) sourceNames.set(sourceKey(draftScope, state), source.title);
    void sourceName(draftScope, state, ticket);
    sourcePicker.hidden = true;
    progressRow.hidden = autoReset.hidden = !!state.draft;
    autoReset.disabled = !state.capabilities?.editQueue;
    setAutoNotice('');
    autoSave.disabled = autoMode.disabled = autoSpecials.disabled = !state.capabilities?.editQueue;
    settingsAutoplay.checked = state.autoplay?.enabled !== false;
    settingsAutoplay.disabled = !state.capabilities?.autoplay;
    sourceChange.disabled = !state.capabilities?.editQueue;
    updateAutoFields();

    autoSave.onclick = async () => {
      if (getSettingsState()?.id !== roomId || !getSettingsState()?.capabilities?.editQueue) {
        return;
      }
      autoPending = true;
      autoSave.disabled =
        autoCancel.disabled =
        autoMode.disabled =
        autoSpecials.disabled =
        sourceChange.disabled =
          true;
      setAutoNotice('Saving…');
      try {
        const hasScope = ['following', 'random'].includes(autoMode.value);
        const selectedScope = hasScope ? { ...draftScope } : null;
        await saveSettings({
          autoQueue: {
            mode: autoMode.value,
            scope: selectedScope,
            includeSpecials: hasScope && draftScope.type === 'show' && autoSpecials.checked,
          },
        });
        hasAutoDraft = false;
        updateAutoFields();
        setAutoNotice('Saved', true);
        await changed();
      } catch (error) {
        setAutoNotice(error.message);
      } finally {
        autoPending = false;
        autoSave.disabled =
          autoCancel.disabled =
          autoMode.disabled =
          autoSpecials.disabled =
          sourceChange.disabled =
            !getSettingsState()?.capabilities?.editQueue;
        syncAutoModeButtons();
        if (!hasAutoDraft && [doc.body, autoSave].includes(doc.activeElement)) modeButtons.get(autoMode.value)?.focus();
      }
    };
  }

  function motion() {
    return matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
  }

  function nowPlayingScrollOffset() {
    return Math.max(
      0,
      Math.round(layout.scrollTop + nowPlayingBox.getBoundingClientRect().top - layout.getBoundingClientRect().top),
    );
  }

  function syncQueueViewportHeight() {
    hadHistory = Boolean(layout.querySelector('.queue-history-entry'));
    layout.style.paddingBlock = '';
    if (!hadHistory) {
      layout.style.height = '';
      return 0;
    }
    const prevScroll = layout.scrollTop;
    layout.style.height = '';
    layout.scrollTop = 0;
    const historyOffset = nowPlayingScrollOffset();
    const naturalTotal = layout.scrollHeight;
    const visibleTail = Math.max(nowPlayingBox.offsetHeight || 120, naturalTotal - historyOffset);
    const styles = getComputedStyle(layout);
    const maxBoxHeight = parseFloat(styles.maxHeight) || 540;
    const minBoxHeight = parseFloat(styles.getPropertyValue('--queue-min-height')) || 260;
    layout.style.height = Math.min(maxBoxHeight, naturalTotal, Math.max(minBoxHeight, visibleTail)) + 'px';
    layout.scrollTop = prevScroll;
    return historyOffset;
  }

  function centerCurrent(smooth = false) {
    if (!layout.clientWidth) return;
    // Park Now Playing at the top of the timeline: upcoming rows stay visible immediately below,
    // while playback history remains scrollable above Now Playing without wasting vertical space.
    const historyOffset = syncQueueViewportHeight();
    layout.scrollTo({
      top: hadHistory ? historyOffset : 0,
      behavior: smooth ? motion() : 'instant',
    });
    centerPending = false;
    updateNavigation();
  }

  function entries() {
    return [...layout.querySelectorAll('.queue-entry,.queue-history-entry,.queue-now-playing')].filter(
      row => row.dataset.entryId,
    );
  }
  function nearestEntry() {
    const bounds = layout.getBoundingClientRect();
    let closest,
      distance = Infinity;
    for (const row of entries()) {
      const rect = row.getBoundingClientRect();
      const delta = Math.abs(rect.top - bounds.top);
      if (delta < distance) {
        closest = row;
        distance = delta;
      }
    }
    return closest;
  }
  function centerEntry(target, smooth = true) {
    if (!target || timeline.hidden) return;
    const rect = target.getBoundingClientRect(),
      bounds = layout.getBoundingClientRect();
    layout.scrollTo({
      top: Math.max(0, layout.scrollTop + rect.top - bounds.top),
      behavior: smooth ? motion() : 'instant',
    });
    updateNavigation();
  }
  function directionTarget(direction) {
    const rows = entries(),
      selected = nearestEntry();
    const index = rows.indexOf(selected);
    if (index === -1) return undefined;
    return rows[index + direction];
  }
  function scrollEntries(direction) {
    centerEntry(directionTarget(direction));
  }
  function updateNavigation() {
    if (!layout.clientWidth) return;
    const atTop = layout.scrollTop <= 2;
    const atBottom = layout.scrollTop >= layout.scrollHeight - layout.clientHeight - 2;
    previousButton.disabled = atTop || !directionTarget(-1);
    nextButton.disabled = atBottom || !directionTarget(1);
  }
  let navFrame;
  function scheduleNavigation() {
    if (navFrame) return;
    navFrame = requestAnimationFrame(() => {
      navFrame = undefined;
      updateNavigation();
    });
  }

  layout.addEventListener('scroll', scheduleNavigation, { passive: true });
  layout.addEventListener('keydown', event => {
    if (event.target !== layout) return;
    if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      scrollEntries(event.key === 'ArrowUp' ? -1 : 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      centerCurrent(true);
    }
  });
  let measuredWidth = 0;
  new ResizeObserver(() => {
    if (!layout.clientWidth) return;
    const resized = measuredWidth !== layout.clientWidth;
    measuredWidth = layout.clientWidth;
    if (resized || centerPending) centerCurrent();
  }).observe(layout);
  renderHeaderBadge(getState()?.queueSummary);
  requestAnimationFrame(() => centerCurrent());

  const images = new Map();
  const imageRequests = new Map();
  let artworkQueue = [];
  let artworkActive = 0;
  let artworkGeneration = 0;
  let imageController = new AbortController();
  const observedImages = new Set();
  const handleArtIntersections = entries => {
    for (const entry of entries)
      if (entry.isIntersecting) {
        imageObserver.unobserve(entry.target);
        observedImages.delete(entry.target);
        artworkQueue.push(entry.target);
      }
    pumpArtwork();
  };
  const imageObserver = new IntersectionObserver(handleArtIntersections, { root: layout, rootMargin: '200px' });

  function pumpArtwork() {
    const generation = artworkGeneration;
    while (artworkActive < 4 && artworkQueue.length) {
      const img = artworkQueue.shift();
      if (!img.isConnected) continue;
      artworkActive++;
      void loadArtwork(img).finally(() => {
        if (generation === artworkGeneration) {
          artworkActive--;
          pumpArtwork();
        }
      });
    }
  }

  function clearArtwork() {
    imageController.abort();
    imageController = new AbortController();
    artworkGeneration++;
    artworkActive = 0;
    artworkQueue = [];
    imageObserver.disconnect();
    observedImages.clear();
    imageRequests.clear();
    for (const url of images.values()) URL.revokeObjectURL(url);
    images.clear();
  }

  async function loadArtwork(img) {
    const key = img.dataset.item + ':' + img.dataset.type;
    const signal = imageController.signal;
    try {
      if (!images.has(key)) {
        if (!imageRequests.has(key)) {
          const params = new URLSearchParams({
            item: img.dataset.item,
            kind: 'poster',
            type: img.dataset.type,
            ...(img.dataset.server ? { server: img.dataset.server } : {}),
          });
          imageRequests.set(
            key,
            artwork('/api/watch/library/art?' + params, signal).then(blob => {
              if (!signal.aborted) {
                images.set(key, URL.createObjectURL(blob));
                while (images.size > 220) {
                  const first = images.keys().next().value;
                  URL.revokeObjectURL(images.get(first));
                  images.delete(first);
                  imageRequests.delete(first);
                }
              }
            }),
          );
        }
        await imageRequests.get(key);
      }
      if (!signal.aborted && img.isConnected && images.has(key)) {
        img.src = images.get(key);
        const backdrop = img.parentElement?.parentElement?.querySelector('.queue-row-backdrop');
        if (backdrop) backdrop.style.backgroundImage = 'url(' + images.get(key) + ')';
      }
    } catch {
      if (!signal.aborted) {
        imageRequests.delete(key);
        // A poster that opens Media keeps saying so.
        if (!img.parentNode?.classList.contains('queue-art-link'))
          img.parentNode?.setAttribute('title', 'Artwork unavailable');
        img.remove();
      }
    }
  }

  const isRoomUpload = item => typeof item?.serverId === 'string' && item.serverId.startsWith('room-upload:');

  // Opens a queued video's page in Media.
  function openInMedia(item) {
    if (isRoomUpload(item)) return;
    openLibraryItem({
      id: item.mediaId || item.id,
      type: item.type || 'movie',
      title: item.title,
      ...(item.serverId ? { serverId: item.serverId } : {}),
    });
  }

  function art(parent, item) {
    node('div', parent, undefined, 'queue-row-backdrop').setAttribute('aria-hidden', 'true');
    const box = node('div', parent, undefined, 'queue-art');
    const roomFile = isRoomUpload(item);
    // The poster is a pointer shortcut to the title's link, which stays the keyboard and screen reader route.
    if (openLibraryItem && !roomFile && (item.mediaId || item.id)) {
      box.classList.add('queue-art-link');
      box.title = 'View in library: ' + item.title;
      box.addEventListener('click', () => openInMedia(item));
    }
    box.append(uburoomIcons.icon(doc, item.type === 'episode' ? 'tv' : 'film'));
    if (
      roomFile ||
      !artwork ||
      item.thumb === 'none' ||
      !/^[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_-]{1,64})?$/.test(item.mediaId || item.id || '')
    )
      return;
    const img = node('img', box);
    img.alt = '';
    img.decoding = 'async';
    img.dataset.item = item.mediaId || item.id;
    img.dataset.type = item.type || 'movie';
    if (item.serverId) img.dataset.server = item.serverId;
    img.addEventListener('load', () => syncPosterFill(box, img, { fillClass: 'queue-art-fill' }));
    const cached = images.get(img.dataset.item + ':' + img.dataset.type);
    if (cached) {
      img.src = cached;
      if (img.complete && img.naturalWidth > 0) syncPosterFill(box, img, { fillClass: 'queue-art-fill' });
      parent.querySelector('.queue-row-backdrop').style.backgroundImage = 'url(' + cached + ')';
    } else {
      observedImages.add(img);
      imageObserver.observe(img);
    }
  }

  function renderHeaderBadge(summary) {
    const qLen = summary?.pendingCount ?? currentQueue.total ?? 0;
    const hLen = summary?.historyCount ?? currentHistory.total ?? 0;
    previousCount.textContent = hLen ? hLen + ' past' : '';
    // Without history the button has nothing to scroll to and would cover Now Playing.
    previousButton.classList.toggle('queue-navigation-idle', !hLen);
    timeline.classList.toggle('queue-has-history', hLen > 0);
    nextCount.textContent = qLen ? qLen + ' queued' : '';
    // Nothing queued leaves nothing below to scroll to.
    nextButton.classList.toggle('queue-navigation-idle', !qLen);
    timeline.classList.toggle('queue-has-upcoming', qLen > 0);
    const badge = doc.getElementById('queue-count-badge');
    if (badge) {
      badge.textContent = String(qLen);
      badge.hidden = qLen === 0;
    }
  }

  function title(parent, item, className) {
    const targetId = item.mediaId || item.id;
    const target = node(
      openLibraryItem && targetId && !isRoomUpload(item) ? 'button' : 'strong',
      parent,
      item.title || 'Unknown title',
      'queue-title-link ' + className,
    );
    if (target.tagName === 'BUTTON') {
      target.type = 'button';
      target.title = 'View in library: ' + item.title;
      target.addEventListener('click', () => openInMedia(item));
    }
    const subtitle = formatSubtitle(item);
    if (subtitle) node('p', parent, subtitle, 'hint queue-entry-subtitle');
  }

  function updateViewsVisibility() {
    const state = getState();
    const noEntries =
      !state ||
      !(
        state.mediaId ||
        state.queueSummary?.current ||
        state.queueSummary?.pendingCount ||
        currentQueue.items.length ||
        state.queueSummary?.autoQueue?.next ||
        state.queueSummary?.historyCount ||
        currentHistory.items.length ||
        state.suggestions?.length
      );
    timeline.hidden = centerButton.hidden = noEntries;
    toolbar.hidden = autoOpen.hidden = !state;
    const canUpload = Boolean(openRoomUploads && state?.durable && state?.canUploadFiles);
    uploadOpen.hidden = emptyUpload.hidden = !canUpload;
    emptyScreen.hidden = !noEntries;
    host.classList.toggle('queue-is-empty', noEntries);
    emptyTitle.textContent = state ? 'The queue is empty' : 'The queue lives in a room';
    emptyText.hidden = !!state;
    emptyBrowse.disabled = !getMe?.() || (!!state && !state.canBrowse);
  }

  // Now Playing is a view of the latest room snapshot, not of the paged queue.
  function nowPlayingTarget(state) {
    return JSON.stringify([
      state?.id,
      state?.epoch,
      state?.queueSummary?.current?.id,
      state?.mediaId,
      state?.mediaVersion,
    ]);
  }

  function requireNowPlaying(target) {
    const state = getState();
    if (!state?.durable || nowPlayingTarget(state) !== target) {
      throw new Error('The current video changed. Try again from Now Playing.');
    }
    return state;
  }

  function renderNowPlaying(state) {
    const target = nowPlayingTarget(state);
    if (currentTargetKey !== target) {
      currentTargetKey = target;
      centerPending = centerAfterFetch = true;
    }
    const empty = !state?.mediaId && !state?.queueSummary?.current;
    host.classList.toggle('queue-no-current', empty);
    host.classList.toggle(
      'queue-no-entries',
      !(state?.queueSummary?.pendingCount || state?.queueSummary?.autoQueue?.next || state?.queueSummary?.historyCount),
    );
    updateViewsVisibility();
    if (empty) {
      delete nowPlayingBox.dataset.entryId;
      const key = JSON.stringify(['empty', state?.id, state ? !!state.canBrowse : !!getMe?.()]);
      if (currentKey !== key) {
        nowPlayingBox.replaceChildren();
        node('p', nowPlayingBox, 'No video selected');
        const browse = button(
          nowPlayingBox,
          'Browse media',
          'media',
          () => browseMedia(),
          !state ? !getMe?.() : !state?.canBrowse,
        );
        node('span', browse, 'Browse media');
        currentKey = key;
      }
      if (centerPending) requestAnimationFrame(() => centerCurrent());
      return;
    }
    const current = state?.queueSummary?.current;
    const item = current || { title: state?.title || 'Nothing currently playing', mediaId: state?.mediaId };
    const duration = current?.duration || state?.state?.duration || 0;
    const position = state?.state?.position ?? current?.position ?? 0;
    const key = JSON.stringify([
      target,
      item.mediaId,
      item.title,
      item.thumb,
      formatSubtitle(item),
      state?.capabilities?.playPause,
      state?.capabilities?.editQueue,
      state?.capabilities?.chooseMedia,
    ]);
    if (currentKey !== key) {
      currentKey = key;
      nowPlayingBox.replaceChildren();
      nowPlayingBox.dataset.entryId = current?.id || '';
      const top = node('div', nowPlayingBox, undefined, 'queue-now-playing-header');
      node('span', top, 'Now playing', 'queue-section-label');
      const moves = node('div', top, undefined, 'queue-move-actions');
      action(
        moves,
        'Remove current video',
        'close',
        () => removeCurrent(target, current?.id),
        !current?.id || !state?.capabilities?.editQueue || !state?.capabilities?.chooseMedia,
        'queue-current-remove',
      );
      art(nowPlayingBox, item);
      const body = node('div', nowPlayingBox, undefined, 'queue-now-playing-body');
      title(body, item, 'queue-now-playing-title');
      node('div', body, '', 'queue-now-playing-meta');
      const progress = node('progress', body, undefined, 'queue-progress');
      progress.setAttribute('aria-label', 'Current video progress');
      const actions = node('div', nowPlayingBox, undefined, 'queue-entry-actions');
      node('span', actions, '', 'queue-entry-caption queue-playback-state');
      const playBtn = button(
        actions,
        'Play',
        'play',
        async () => {
          try {
            const latest = requireNowPlaying(target);
            if (!latest.capabilities?.playPause) return;
            await execute({ action: latest.state?.paused ? 'media.play' : 'media.pause' });
          } catch (error) {
            uburoomPopover.show(playBtn, { text: error.message, state: 'error' });
          }
        },
        !state?.mediaId || !state?.capabilities?.playPause,
        'icon-button quiet queue-current-toggle',
      );
      action(
        actions,
        'Skip to next video',
        'end',
        () => {
          const latest = requireNowPlaying(target);
          if (latest.hasNext && latest.capabilities?.chooseMedia) return execute({ action: 'media.next' });
        },
        !state?.hasNext || !state?.capabilities?.chooseMedia,
        'queue-current-skip',
      );
    }
    nowPlayingBox.querySelector('.queue-playback-state').textContent =
      current || state?.mediaId ? (state?.state?.paused ? 'Paused' : 'Playing') : '';
    nowPlayingBox.querySelector('.queue-now-playing-meta').textContent =
      formatTime(position) + ' / ' + formatTime(duration);
    const progress = nowPlayingBox.querySelector('progress');
    progress.max = duration || 1;
    progress.value = Math.min(position, duration);
    const toggle = nowPlayingBox.querySelector('.queue-current-toggle');
    nowPlayingBox.querySelector('.queue-current-skip').disabled = !state?.hasNext || !state?.capabilities?.chooseMedia;
    const label = state?.state?.paused ? 'Play' : 'Pause';
    if (toggle.title !== label) {
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
      toggle.replaceChildren(uburoomIcons.icon(doc, state?.state?.paused ? 'play' : 'pause'));
    }
    if (centerPending) requestAnimationFrame(() => centerCurrent());
  }

  function action(parent, label, icon, callback, disabled, className = '') {
    let btn;
    btn = button(
      parent,
      label,
      icon,
      async () => {
        if (busy) return;
        busy = true;
        try {
          await callback();
        } catch (error) {
          uburoomPopover.show(btn, { text: error.message, state: 'error' });
        } finally {
          busy = false;
        }
      },
      disabled,
      'icon-button quiet ' + className,
    );
    return btn;
  }

  function pageAction(parent, label, icon, callback, baseDisabled, rowStale, className = '') {
    const btn = action(parent, label, icon, callback, Boolean(baseDisabled || rowStale), className);
    btn.dataset.baseDisabled = String(Boolean(baseDisabled));
    return btn;
  }

  function replaceRowPreservingFocus(row, nextRow) {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    let focusClass = null;
    if (active && row.contains(active)) {
      const classes = [...(active.classList || [])];
      focusClass = classes.find(c => c.startsWith('queue-action-') || c.startsWith('queue-item-')) || null;
    }
    row.replaceWith(nextRow);
    if (focusClass) {
      const match = nextRow.querySelector('.' + focusClass);
      const target = match && !match.disabled ? match : nextRow.querySelector('button:not([disabled])') || nextRow;
      target?.focus?.();
    }
  }

  function syncPageActionStates(state) {
    const pageStale = !isPageCurrent(state);
    const currentId = String(state?.queueSummary?.current?.id || '');
    const canEdit = !!state?.capabilities?.editQueue;
    const upcomingItems = currentQueue.items || [];
    const historyItems = currentHistory.items || [];
    const lists = [
      upcomingView.querySelector(':scope > #queue-upcoming-list'),
      historyView.querySelector(':scope > #queue-history-list'),
    ];
    for (const list of lists) {
      if (!list) continue;
      for (const row of list.querySelectorAll(
        ':scope > .queue-entry:not(.queue-entry-auto), :scope > .queue-history-entry',
      )) {
        const rowStale = pageStale || (!!currentId && row.dataset.entryId === currentId);
        row.dataset.stale = String(rowStale);
        row.classList.toggle('queue-entry-stale', rowStale);
        for (const btn of row.querySelectorAll('button[data-base-disabled]')) {
          btn.disabled = btn.dataset.baseDisabled === 'true' || rowStale;
        }
      }
    }
    const shuffle = footer.querySelector('#queue-shuffle');
    if (shuffle) shuffle.disabled = !canEdit || upcomingItems.length < 2 || pageStale;
    const clearQ = footer.querySelector('#queue-clear-queue');
    if (clearQ) clearQ.disabled = !canEdit || !upcomingItems.length || pageStale;
    const clearH = footer.querySelector('#queue-clear-history');
    if (clearH) clearH.disabled = !canEdit || !historyItems.length || pageStale;
    const moreUpcoming = footer.querySelector('.queue-load-more-upcoming');
    if (moreUpcoming) moreUpcoming.disabled = pageStale;
    const olderHistory = historyView.querySelector(':scope > .queue-history-older');
    if (olderHistory) olderHistory.disabled = pageStale;
  }

  let fetchErrorMessage = '';
  let failedRevision = null;
  let fetchRetrying = false;
  let retryHadFocus = false;
  function renderFetchStatus() {
    let banner = footer.querySelector('.queue-sync-status');
    if (!fetchErrorMessage) {
      if (banner) {
        const restoreFocus = retryHadFocus || banner.contains(doc.activeElement);
        retryHadFocus = false;
        banner.remove();
        if (restoreFocus && (!doc.activeElement || doc.activeElement === doc.body)) {
          if (!autoOpen.disabled) autoOpen.focus({ preventScroll: true });
        }
      }
      return;
    }
    if (!banner) {
      banner = node('div', null, undefined, 'queue-sync-status');
      banner.setAttribute('role', 'status');
      footer.prepend(banner);
    }
    let message = banner.querySelector('.queue-sync-message');
    if (!message) message = node('span', banner, '', 'queue-sync-message');
    message.textContent = fetchRetrying ? 'Retrying queue refresh…' : 'Queue could not refresh: ' + fetchErrorMessage;
    let retry = banner.querySelector('.queue-sync-retry');
    if (!retry) {
      retry = button(
        banner,
        'Retry',
        'refresh',
        () => {
          if (fetching) return;
          retryHadFocus = doc.activeElement === retry;
          fetchRetrying = true;
          renderFetchStatus();
          void fetchData(true);
        },
        false,
        'quiet queue-sync-retry',
      );
      uburoomControls.content(retry, { label: 'Retry', icon: 'refresh' });
    }
    uburoomControls.busy(retry, fetchRetrying, { label: 'Retrying…' });
    if (!fetchRetrying && retryHadFocus) {
      retryHadFocus = false;
      if (!doc.activeElement || doc.activeElement === doc.body) retry.focus?.({ preventScroll: true });
    }
  }

  function updateUpcomingTimes() {
    const state = getState();
    const duration = state?.queueSummary?.current?.duration || state?.state?.duration || 0;
    let remaining = Math.max(0, duration - (state?.state?.position || 0));
    const ranks = upcomingView.querySelectorAll('.queue-rank');
    const captions = upcomingView.querySelectorAll('.queue-entry-caption');
    const items = currentQueue.items || [];
    items.forEach((item, i) => {
      if (ranks[i]) {
        ranks[i].textContent = i === 0 ? 'NEXT' : '#' + (i + 1);
        ranks[i].classList.toggle('queue-next', i === 0);
      }
      if (captions[i]) captions[i].textContent = 'Up in ' + formatTime(remaining);
      remaining += Math.max(0, item.duration - (item.position || 0));
    });
    const autoRow = upcomingView.querySelector('.queue-entry-auto');
    if (autoRow) {
      const autoCaption = autoRow.querySelector('.queue-entry-caption');
      if (autoCaption) autoCaption.textContent = 'Auto · Up in ' + formatTime(remaining);
    }
  }

  function renderUpcoming() {
    const state = getState(),
      items = currentQueue.items || [];
    const autoNext = state?.queueSummary?.autoQueue?.mode !== 'off' ? state?.queueSummary?.autoQueue?.next : null;
    const canEdit = !!state?.capabilities?.editQueue,
      canChoose = !!state?.capabilities?.chooseMedia;
    let list = upcomingView.querySelector(':scope > #queue-upcoming-list');
    if (!list) {
      upcomingView.replaceChildren();
      list = node('div', upcomingView, undefined, 'queue-list queue-upcoming-list');
      list.id = 'queue-upcoming-list';
    }
    const existingRows = new Map(
      [...list.querySelectorAll(':scope > .queue-entry')].map(el => [el.dataset.entryId, el]),
    );
    const wantedIds = new Set(items.map(item => String(item.id)));
    const showAuto = !!(autoNext && items.length >= (currentQueue.total || items.length));
    const autoEntryId = showAuto ? 'auto:' + autoNext.mediaId : null;
    if (autoEntryId) wantedIds.add(autoEntryId);
    for (const [id, el] of existingRows) {
      if (!wantedIds.has(id)) el.remove();
    }
    let cursor = list.firstChild;
    const pageStale = !isPageCurrent(state);
    const currentId = state?.queueSummary?.current?.id || '';
    const pageSnapshot = pageTarget('upcoming');
    items.forEach((item, i) => {
      const id = String(item.id);
      const rowStale = pageStale || (!!currentId && id === String(currentId));
      const skipLabel = i === 0 ? 'Skip to' : 'Skip ' + i + (i === 1 ? ' item to' : ' items to');
      const sig = JSON.stringify([
        item.id,
        item.mediaId,
        item.title,
        item.thumb,
        item.duration,
        formatSubtitle(item),
        item.rank,
        i,
        currentQueue.total,
        canEdit,
        canChoose,
        skipLabel,
        pageSnapshot.roomId,
        pageSnapshot.revision,
      ]);
      let row = existingRows.get(id);
      if (!row || row.dataset.signature !== sig) {
        const nextRow = node('article', null, undefined, 'queue-entry');
        nextRow.dataset.entryId = id;
        nextRow.dataset.signature = sig;
        nextRow.dataset.stale = String(rowStale);
        nextRow.classList.toggle('queue-entry-stale', rowStale);
        const top = node('div', nextRow, undefined, 'queue-entry-top');
        node('span', top, '', 'queue-rank');
        const moves = node('div', top, undefined, 'queue-move-actions');
        pageAction(
          moves,
          'Move earlier',
          'up',
          () => moveItem(item.id, item.rank - 1, pageSnapshot),
          !canEdit || i === 0,
          rowStale,
          'queue-action-up',
        );
        pageAction(
          moves,
          'Move later',
          'down',
          () => moveItem(item.id, item.rank + 1, pageSnapshot),
          !canEdit || item.rank === currentQueue.total - 1,
          rowStale,
          'queue-action-down',
        );
        pageAction(
          moves,
          'Remove from queue',
          'close',
          () => removeItem(item.id, pageSnapshot),
          !canEdit,
          rowStale,
          'queue-action-remove',
        );
        art(nextRow, item);
        const info = node('div', nextRow, undefined, 'queue-entry-info');
        title(info, item, 'queue-entry-title');
        node('span', info, formatTime(item.duration), 'queue-meta');
        const actions = node('div', nextRow, undefined, 'queue-entry-actions');
        node('span', actions, 'Queue', 'queue-entry-caption');
        pageAction(
          actions,
          'Play now',
          'play',
          () => playEntry(item.id, false, pageSnapshot),
          !canChoose,
          rowStale,
          'queue-action-play',
        );
        pageAction(
          actions,
          skipLabel,
          'player-track-next',
          () => playEntry(item.id, true, pageSnapshot),
          !canChoose,
          rowStale,
          'queue-action-skip',
        );
        if (row) {
          if (cursor === row) cursor = nextRow;
          replaceRowPreservingFocus(row, nextRow);
        }
        row = nextRow;
      }
      if (row !== cursor) list.insertBefore(row, cursor);
      cursor = row.nextSibling;
    });
    if (showAuto && autoEntryId) {
      const canIdlePlay = !state?.mediaId && !state?.queueSummary?.current && !!state?.capabilities?.playPause;
      const isShuffle = state?.queueSummary?.autoQueue?.mode === 'random';
      const autoSkipLabel =
        items.length === 0 ? 'Skip to' : 'Skip ' + items.length + (items.length === 1 ? ' item to' : ' items to');
      const sig = JSON.stringify([
        autoEntryId,
        autoNext.title,
        autoNext.thumb,
        autoNext.duration,
        formatSubtitle(autoNext),
        !!state?.capabilities?.addQueue,
        canEdit,
        canChoose,
        canIdlePlay,
        isShuffle,
        autoSkipLabel,
      ]);
      let row = existingRows.get(autoEntryId);
      if (!row || row.dataset.signature !== sig) {
        const nextRow = node('article', null, undefined, 'queue-entry queue-entry-auto');
        nextRow.dataset.entryId = autoEntryId;
        nextRow.dataset.signature = sig;
        const top = node('div', nextRow, undefined, 'queue-entry-top');
        node('span', top, 'AUTO', 'queue-rank queue-rank-auto');
        const moves = node('div', top, undefined, 'queue-move-actions');
        action(
          moves,
          'Add to queue',
          'queue',
          async () => {
            await mutate('auto.pin');
            await changed();
          },
          !state?.capabilities?.addQueue,
          'queue-action-pin',
        );
        action(
          moves,
          'Skip suggestion',
          isShuffle ? 'refresh' : 'end',
          async () => {
            await mutate('auto.skip');
            await changed();
          },
          !canEdit,
          'queue-action-auto-skip',
        );
        art(nextRow, autoNext);
        const info = node('div', nextRow, undefined, 'queue-entry-info');
        title(info, autoNext, 'queue-entry-title');
        node('span', info, formatTime(autoNext.duration), 'queue-meta');
        const actions = node('div', nextRow, undefined, 'queue-entry-actions');
        node('span', actions, 'Auto-queue', 'queue-entry-caption');
        action(
          actions,
          'Play now',
          'play',
          async () => {
            await mutate('auto.playNow');
            await changed();
          },
          !canChoose && !canIdlePlay,
          'queue-action-play',
        );
        action(
          actions,
          autoSkipLabel,
          'player-track-next',
          async () => {
            if (!items.length) await execute({ action: 'media.next' });
            else {
              await mutate('auto.playNow', { skipPrevious: true });
              await changed();
            }
          },
          !canChoose,
          'queue-action-skip',
        );
        if (row) {
          if (cursor === row) cursor = nextRow;
          row.replaceWith(nextRow);
        }
        row = nextRow;
      }
      if (row !== cursor) list.insertBefore(row, cursor);
    }
    updateUpcomingTimes();
    let actions = footer.querySelector('.queue-footer-actions');
    if (!actions) actions = node('div', footer, undefined, 'queue-footer-actions watch-control-group');
    let more = actions.querySelector('.queue-load-more-upcoming');
    if (items.length < currentQueue.total) {
      if (!more) {
        more = button(actions, 'Load more upcoming', undefined, async () => {
          const roomId = getState()?.id,
            revision = lastFetchedRevision,
            currentItems = currentQueue.items || [];
          try {
            const page = await request('room.queue', { roomId, args: { limit: 100, offset: currentItems.length } });
            if (
              getState()?.id !== roomId ||
              lastFetchedRevision !== revision ||
              page.queueRevision !== revision ||
              getState()?.queueSummary?.queueRevision !== revision
            )
              return;
            currentQueue = { ...currentQueue, items: [...currentItems, ...page.items], total: page.total };
            renderTab();
          } catch (error) {
            uburoomPopover.show(more, { text: error.message, state: 'error' });
          }
        });
        more.classList.add('queue-load-more-upcoming');
        uburoomControls.content(more, { label: 'Load more upcoming' });
      }
    } else if (more) {
      more.remove();
    }
    let shuffle = actions.querySelector('#queue-shuffle');
    if (!shuffle) {
      shuffle = action(actions, 'Shuffle queue', 'shuffle', () => mutate('shuffle'), !canEdit || items.length < 2);
      uburoomControls.content(shuffle, { label: 'Shuffle queue', icon: 'shuffle', iconOnly: true });
      shuffle.classList.add('watch-control-solid-disabled');
      shuffle.id = 'queue-shuffle';
    }
    shuffle.disabled = !canEdit || items.length < 2;
    shuffle.title = shuffle.disabled
      ? canEdit
        ? 'Add at least two upcoming videos to shuffle.'
        : 'Queue editing is unavailable for your role.'
      : 'Shuffle queue';
    let clear = actions.querySelector('#queue-clear-queue');
    if (!clear) {
      clear = button(
        actions,
        'Clear queue',
        undefined,
        async () => {
          if (busy || !getState()?.capabilities?.editQueue || !currentQueue.items.length) return;
          const roomId = getState().id;
          if ((await confirm('Clear all upcoming videos from the queue?')) && getState()?.id === roomId) {
            busy = true;
            try {
              await clearQueue();
            } catch (error) {
              uburoomPopover.show(clear, { text: error.message, state: 'error' });
            } finally {
              busy = false;
            }
          }
        },
        !canEdit || !items.length,
      );
      uburoomControls.content(clear, { label: 'Clear queue' });
      clear.classList.add('watch-control-solid-disabled');
      clear.id = 'queue-clear-queue';
    }
    clear.disabled = !canEdit || !items.length;
    clear.title = clear.disabled
      ? canEdit
        ? 'There are no upcoming videos to clear.'
        : 'Queue editing is unavailable for your role.'
      : 'Clear queue';
  }

  function renderHistory() {
    let footerActions = footer.querySelector('.queue-footer-actions');
    if (!footerActions) footerActions = node('div', footer, undefined, 'queue-footer-actions watch-control-group');
    const state = getState(),
      items = currentHistory.items || [];
    const canChoose = !!state?.capabilities?.chooseMedia;
    let clear = footerActions.querySelector('#queue-clear-history');
    if (!clear) {
      clear = button(
        footerActions,
        'Clear history',
        undefined,
        async () => {
          if (busy || !getState()?.capabilities?.editQueue || !currentHistory.items.length) return;
          const roomId = getState().id;
          if ((await confirm('Clear all playback history for this room?')) && getState()?.id === roomId) {
            busy = true;
            try {
              await clearHistory();
            } catch (error) {
              uburoomPopover.show(clear, { text: error.message, state: 'error' });
            } finally {
              busy = false;
            }
          }
        },
        !state?.capabilities?.editQueue || !items.length,
        'queue-clear-history',
      );
      uburoomControls.content(clear, { label: 'Clear history' });
      clear.classList.add('watch-control-solid-disabled');
      clear.id = 'queue-clear-history';
      footerActions.prepend(clear);
    }
    clear.disabled = !state?.capabilities?.editQueue || !items.length;
    clear.title = clear.disabled
      ? state?.capabilities?.editQueue
        ? 'There is no playback history to clear.'
        : 'Queue editing is unavailable for your role.'
      : 'Clear history';
    let older = historyView.querySelector(':scope > .queue-history-older');
    if (items.length < currentHistory.total) {
      if (!older) {
        older = button(
          historyView,
          'Load older history',
          undefined,
          async () => {
            const roomId = getState()?.id,
              revision = lastFetchedRevision,
              currentItems = currentHistory.items || [];
            older.disabled = true;
            try {
              const page = await request('room.history', {
                roomId,
                args: { limit: 100, offset: currentItems.length },
              });
              if (
                getState()?.id !== roomId ||
                lastFetchedRevision !== revision ||
                page.queueRevision !== revision ||
                getState()?.queueSummary?.queueRevision !== revision
              )
                return;
              currentHistory = { items: [...currentItems, ...page.items], total: page.total };
              renderTab();
            } catch (error) {
              uburoomPopover.show(older, { text: error.message, state: 'error' });
            } finally {
              older.disabled = false;
            }
          },
          false,
          'quiet queue-history-older',
        );
        historyView.prepend(older);
      }
    } else if (older) {
      older.remove();
    }
    let list = historyView.querySelector(':scope > #queue-history-list');
    if (!list) {
      list = node('div', historyView, undefined, 'queue-list queue-history-list');
      list.id = 'queue-history-list';
    }
    const existingRows = new Map(
      [...list.querySelectorAll(':scope > .queue-history-entry')].map(el => [el.dataset.entryId, el]),
    );
    const reversed = [...items].reverse();
    const wantedIds = new Set(reversed.map(item => String(item.id)));
    for (const [id, el] of existingRows) {
      if (!wantedIds.has(id)) el.remove();
    }
    let cursor = list.firstChild;
    const pageStale = !isPageCurrent(state);
    const currentId = state?.queueSummary?.current?.id || '';
    const historySnapshot = pageTarget('history');
    for (const item of reversed) {
      const id = String(item.id);
      const rowStale = pageStale || (!!currentId && id === String(currentId));
      const outcome = item.outcome || 'interrupted';
      const sig = JSON.stringify([
        item.id,
        item.mediaId,
        item.title,
        item.thumb,
        item.duration,
        item.position,
        outcome,
        formatSubtitle(item),
        !!state?.capabilities?.editQueue,
        canChoose,
        historySnapshot.roomId,
        historySnapshot.revision,
      ]);
      let row = existingRows.get(id);
      if (!row || row.dataset.signature !== sig) {
        const nextRow = node('article', null, undefined, 'queue-history-entry');
        nextRow.dataset.entryId = id;
        nextRow.dataset.signature = sig;
        nextRow.dataset.stale = String(rowStale);
        nextRow.classList.toggle('queue-entry-stale', rowStale);
        const label = outcome === 'completed' ? 'Completed' : outcome === 'skipped' ? 'Skipped' : 'Stopped';
        const top = node('div', nextRow, undefined, 'queue-entry-top');
        const status = node('span', top, undefined, 'queue-history-status queue-rank outcome-' + outcome);
        const moves = node('div', top, undefined, 'queue-move-actions');
        pageAction(
          moves,
          'Remove from history',
          'close',
          () => removeItem(item.id, historySnapshot),
          !state?.capabilities?.editQueue,
          rowStale,
          'queue-action-remove',
        );
        status.title = label;
        node('span', status, label.toUpperCase(), 'queue-outcome-label');
        art(nextRow, item);
        const info = node('div', nextRow, undefined, 'queue-entry-info');
        title(info, item, 'queue-entry-title');
        node(
          'span',
          info,
          outcome === 'completed'
            ? formatTime(item.duration)
            : formatTime(item.position) + ' / ' + formatTime(item.duration),
          'queue-meta',
        );
        const actions = node('div', nextRow, undefined, 'queue-entry-actions');
        node('span', actions, 'History', 'queue-entry-caption');
        pageAction(
          actions,
          'Restart from here',
          'player-track-prev',
          () => replayHistory(item.id, true, true, historySnapshot),
          !canChoose,
          rowStale,
          'queue-item-go-back',
        );
        pageAction(
          actions,
          'Restart now',
          'rotate-clockwise',
          () => replayHistory(item.id, false, false, historySnapshot),
          !canChoose,
          rowStale,
          'queue-item-restart',
        );
        if (row) {
          if (cursor === row) cursor = nextRow;
          replaceRowPreservingFocus(row, nextRow);
        }
        row = nextRow;
      }
      if (row !== cursor) list.insertBefore(row, cursor);
      cursor = row.nextSibling;
    }
  }

  function renderTab() {
    const anchorRow = !centerPending && layout.clientWidth ? nearestEntry() : undefined;
    const anchorId = anchorRow?.dataset.entryId;
    const anchorTop = anchorRow?.getBoundingClientRect().top;
    renderUpcoming();
    renderHistory();
    syncPageActionStates(getState());
    renderFetchStatus();
    updateViewsVisibility();
    for (const img of observedImages)
      if (!img.isConnected) {
        imageObserver.unobserve(img);
        observedImages.delete(img);
      }
    if (Boolean(layout.querySelector('.queue-history-entry')) !== hadHistory) centerPending = true;
    if (centerPending) requestAnimationFrame(() => centerCurrent());
    else {
      if (anchorId && anchorTop !== undefined) {
        const retained = entries().find(row => row.dataset.entryId === anchorId);
        if (retained) {
          const delta = retained.getBoundingClientRect().top - anchorTop;
          if (Math.abs(delta) > 1) layout.scrollTop += delta;
        }
      }
      updateNavigation();
    }
    scheduleNavigation();
  }

  function fetchData(force = false) {
    refetchForce ||= force;
    if (fetching) {
      refetchNeeded = true;
      return fetching;
    }
    fetching = (async () => {
      let retrySelection, retryRevision;
      do {
        refetchNeeded = false;
        const force = refetchForce;
        refetchForce = false;
        const state = getState();
        if (!state?.durable || !state.id) break;
        const roomId = state.id,
          rev = state.queueSummary?.queueRevision ?? 0,
          selection = queueSelection;
        if (!force && (failedRevision === rev || (lastFetchedRoomId === roomId && lastFetchedRevision >= rev))) break;
        if (force) retrySelection = undefined;
        const stillSelected = () => {
          const current = getState();
          return queueSelection === selection && current?.id === roomId && current.durable;
        };
        try {
          const [qRes, hRes] = await Promise.all([
            request('room.queue', { roomId, args: { limit: 100 } }),
            request('room.history', { roomId, args: { limit: 100 } }),
          ]);
          if (!stillSelected()) {
            refetchNeeded = true;
            continue;
          }
          if ((getState()?.queueSummary?.queueRevision ?? 0) < qRes.queueRevision) await changed();
          if (!stillSelected()) {
            refetchNeeded = true;
            continue;
          }
          if (
            qRes.queueRevision !== hRes.queueRevision ||
            qRes.queueRevision !== getState()?.queueSummary?.queueRevision
          ) {
            if (
              !refetchForce &&
              retrySelection === selection &&
              retryRevision === rev &&
              (getState()?.queueSummary?.queueRevision ?? 0) === rev
            ) {
              failedRevision = rev;
              throw new Error('Queue and history are out of sync.');
            }
            retrySelection = selection;
            retryRevision = rev;
            refetchNeeded = true;
            continue;
          }
          // Only publish Queue and History pages that match the current room revision.
          fetchErrorMessage = '';
          failedRevision = null;
          fetchRetrying = false;
          currentQueue = qRes;
          currentHistory = hRes;
          lastFetchedRevision = qRes.queueRevision;
          lastFetchedRoomId = roomId;
          if (centerAfterFetch) {
            centerPending = true;
            centerAfterFetch = false;
          }
          renderTab();
        } catch (error) {
          if (!stillSelected() || (getState()?.queueSummary?.queueRevision ?? 0) !== rev) {
            refetchNeeded = true;
            continue;
          }
          fetchErrorMessage = error?.message || 'Unable to load queue';
          fetchRetrying = false;
          syncPageActionStates(getState());
          renderFetchStatus();
          if (failedRevision !== rev) fail?.(fetchErrorMessage);
          break;
        }
      } while (refetchNeeded);
    })().finally(() => {
      fetching = null;
      if (fetchRetrying) {
        fetchRetrying = false;
        renderFetchStatus();
      }
    });
    return fetching;
  }

  function queueRevision(state) {
    return Math.max(
      state.queueSummary?.queueRevision ?? 0,
      lastFetchedRoomId === state.id ? (currentQueue.queueRevision ?? 0) : 0,
    );
  }

  async function add(item, trigger) {
    const state = getState();
    if (!state?.id || !state.durable) throw new Error('Durable room required');
    const roomId = state.id;
    const rev = queueRevision(state);
    const res = await request('room.queue.command', {
      roomId,
      args: { action: 'add', item, expectedRevision: rev },
    });
    if (trigger) {
      uburoomPopover.show(trigger, { text: 'Added ' + (item.title || 'item') + ' to queue.', state: 'success' });
    }
    await fetchData(true);
    return res;
  }

  async function playNow(item) {
    const state = getState();
    if (!state?.id || !state.durable) throw new Error('Durable room required');
    const roomId = state.id;
    const rev = queueRevision(state);
    const res = await request(
      'room.queue.command',
      {
        roomId,
        args: { action: 'playNow', item, expectedRevision: rev },
      },
      { timeoutMs: 35000 },
    );
    await fetchData(true);
    await changed();
    return res;
  }

  async function mutate(action, args = {}) {
    const state = getState();
    if (!state?.id || !state.durable) throw new Error('Durable room required');
    const expectedRevision = queueRevision(state);
    const result = await request(
      'room.queue.command',
      { roomId: state.id, args: { action, ...args, expectedRevision } },
      ['bulk', 'auto', 'auto.skip', 'auto.pin', 'auto.playNow', 'playEntry', 'skipTo', 'remove'].includes(action)
        ? { timeoutMs: 35000 }
        : {},
    );
    await fetchData(true);
    return result;
  }

  function isPageCurrent(state) {
    if (!state?.id || !state.durable) return false;
    if (lastFetchedRoomId !== state.id || lastFetchedRevision < 0) return false;
    const summaryRev = state.queueSummary?.queueRevision;
    if (Number.isInteger(summaryRev) && lastFetchedRevision !== summaryRev) return false;
    return true;
  }

  function pageTarget(role) {
    return {
      roomId: lastFetchedRoomId,
      revision: lastFetchedRevision,
      role,
    };
  }

  function requirePageTarget(target, entryId) {
    const state = getState();
    if (!state?.id || !state.durable) return null;
    if (target) {
      if (target.roomId !== state.id || !Number.isInteger(target.revision) || target.revision < 0) return null;
      const summaryRev = state.queueSummary?.queueRevision;
      if (Number.isInteger(summaryRev) && target.revision !== summaryRev) return null;
      if (lastFetchedRoomId !== state.id || lastFetchedRevision !== target.revision) return null;
      if (
        target.role !== 'current' &&
        entryId != null &&
        String(state.queueSummary?.current?.id || '') === String(entryId)
      )
        return null;
      return { state, expectedRevision: target.revision, role: target.role };
    }
    return { state, expectedRevision: queueRevision(state), role: undefined };
  }

  async function moveItem(entryId, targetRank, target) {
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    try {
      await request('room.queue.command', {
        roomId: resolved.state.id,
        args: { action: 'move', entryId, targetRank, expectedRevision: resolved.expectedRevision },
      });
    } catch (err) {
      if (err?.status === 409 || /queue changed/i.test(err?.message || '')) {
        await changed();
        await fetchData(true);
      }
      throw err;
    }
    await changed();
    await fetchData(true);
  }

  async function removeItem(entryId, target) {
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    await request('room.queue.command', {
      roomId: resolved.state.id,
      args: {
        action: 'remove',
        entryId,
        expectedRevision: resolved.expectedRevision,
        ...(resolved.role ? { role: resolved.role } : {}),
      },
    });
    await fetchData(true);
  }

  async function removeCurrent(target, entryId) {
    const state = requireNowPlaying(target);
    if (!entryId || !state.capabilities?.editQueue || !state.capabilities?.chooseMedia) return;
    // Preserve the revision from the same snapshot that confirmed this exact occurrence.
    // The server can then reject a concurrent transition instead of removing a history item.
    const expectedRevision = state.queueSummary.queueRevision;
    if (!Number.isInteger(expectedRevision)) throw new Error('Wait for the queue to refresh before removing.');
    await request(
      'room.queue.command',
      { roomId: state.id, args: { action: 'remove', entryId, advance: false, expectedRevision } },
      { timeoutMs: 35000 },
    );
    await changed();
    await fetchData(true);
  }

  async function clearQueue() {
    const state = getState();
    if (!state?.id || !isPageCurrent(state)) {
      void fetchData(true);
      return;
    }
    await request('room.queue.command', {
      roomId: state.id,
      args: { action: 'clear', expectedRevision: lastFetchedRevision },
    });
    await fetchData(true);
  }

  async function playEntry(entryId, skipPrevious = false, target) {
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    await request(
      'room.queue.command',
      {
        roomId: resolved.state.id,
        args: {
          action: skipPrevious ? 'skipTo' : 'playEntry',
          entryId,
          skipPrevious,
          expectedRevision: resolved.expectedRevision,
        },
      },
      { timeoutMs: 35000 },
    );
    await fetchData(true);
    await changed();
  }

  async function replayHistory(entryId, resume, restore = false, target) {
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    await request(
      'room.history.command',
      {
        roomId: resolved.state.id,
        args: {
          action: restore ? 'goBack' : 'replay',
          entryId,
          resume,
          expectedRevision: resolved.expectedRevision,
        },
      },
      { timeoutMs: 35000 },
    );
    await fetchData(true);
    await changed();
  }

  async function clearHistory() {
    const state = getState();
    if (!state?.id || !isPageCurrent(state)) {
      void fetchData(true);
      return;
    }
    await request('room.history.command', {
      roomId: state.id,
      args: { action: 'clear', expectedRevision: lastFetchedRevision },
    });
    await fetchData(true);
    await changed();
  }

  // Suggestions go through the room's command engine like every other playback change.
  async function suggestionCommand(action, suggestionId, extra = {}) {
    const result = await execute({ action: 'queue.suggestion.' + action, args: { suggestionId, ...extra } });
    if (action === 'accept' || action === 'playNow') await fetchData(true);
    return result;
  }

  // Most agreed first, then oldest first.
  function rankedSuggestions(state) {
    return [...(state?.suggestions || [])].sort(
      (a, b) => b.supporters.length - a.supporters.length || a.createdAt - b.createdAt,
    );
  }

  function suggestionPollOptions() {
    return rankedSuggestions(getState())
      .slice(0, 6)
      .map(({ id, item }) => ({
        label: item.title.slice(0, 100),
        media: { serverId: item.serverId, mediaId: item.mediaId, type: item.type, title: item.title, suggestionId: id },
      }));
  }

  function supportersText(supporters) {
    const [first = 'A viewer', ...others] = supporters;
    return 'Suggested by ' + first + (others.length ? ' +' + others.length : '');
  }

  function renderSuggestions() {
    const state = getState();
    const suggestions = state?.durable ? rankedSuggestions(state) : [];
    const key = JSON.stringify([state?.id, state?.capabilities, suggestions, suggestionsExpanded]);
    if (key === lastSuggestionsKey) return;
    lastSuggestionsKey = key;
    const hadRows = !suggestionsView.hidden;
    suggestionsView.hidden = !suggestions.length;
    if (!suggestions.length) suggestionsExpanded = false;
    const label = suggestions.length === 1 ? '1 suggestion' : suggestions.length + ' suggestions';
    suggestionsToggle.replaceChildren(
      uburoomIcons.icon(doc, 'bulb'),
      node('span', null, label, 'queue-suggestions-label'),
      uburoomIcons.icon(doc, 'chevron'),
    );
    suggestionsToggle.setAttribute('aria-expanded', String(suggestionsExpanded));
    suggestionsToggle.setAttribute('aria-label', (suggestionsExpanded ? 'Hide ' : 'Show ') + label);
    suggestionsToggle.title = suggestionsExpanded ? 'Hide suggestions' : 'Show suggestions';
    suggestionsPollBtn.hidden = !(openPoll && suggestions.length >= 2 && state?.capabilities?.runPolls);
    suggestionsList.hidden = !suggestionsExpanded;
    if (!suggestionsExpanded) {
      suggestionsList.replaceChildren();
    } else {
      const existingRows = new Map(
        [...suggestionsList.querySelectorAll(':scope > .queue-entry-suggestion')].map(el => [
          el.dataset.suggestionId,
          el,
        ]),
      );
      const wantedIds = new Set(suggestions.map(entry => String(entry.id)));
      for (const [id, el] of existingRows) {
        if (!wantedIds.has(id)) el.remove();
      }
      let cursor = suggestionsList.firstChild;
      for (const entry of suggestions) {
        const id = String(entry.id);
        const sig = JSON.stringify([entry, state.capabilities]);
        let row = existingRows.get(id);
        if (!row || row.dataset.signature !== sig) {
          const nextRow = suggestionRow(entry, state);
          nextRow.dataset.signature = sig;
          if (row) {
            if (cursor === row) cursor = nextRow;
            row.replaceWith(nextRow);
          }
          row = nextRow;
        }
        if (row !== cursor) suggestionsList.insertBefore(row, cursor);
        cursor = row.nextSibling;
      }
    }
    updateViewsVisibility();
    if (hadRows !== !suggestionsView.hidden) scheduleNavigation();
  }

  function suggestionRow(entry, state) {
    const item = entry.item || {};
    const capabilities = state.capabilities || {};
    const row = node('article', null, undefined, 'queue-entry queue-entry-suggestion');
    row.dataset.suggestionId = entry.id;
    const top = node('div', row, undefined, 'queue-entry-top');
    node('span', top, supportersText(entry.supporters), 'queue-suggestion-supporters');
    const moves = node('div', top, undefined, 'queue-move-actions');
    const count = entry.supporters.length;
    const agreeLabel = entry.agreed ? (count === 1 ? 'Withdraw suggestion' : 'Stop agreeing') : 'Agree with suggestion';
    const agree = action(
      moves,
      agreeLabel,
      'bulb',
      () => suggestionCommand('agree', entry.id, { agree: !entry.agreed }),
      !capabilities.suggestMedia,
      'queue-suggestion-agree',
    );
    agree.setAttribute('aria-pressed', String(!!entry.agreed));
    agree.setAttribute('aria-label', agreeLabel + ' (' + count + (count === 1 ? ' agrees)' : ' agree)'));
    node('span', agree, String(count), 'queue-suggestion-count');
    action(
      moves,
      'Dismiss suggestion',
      'close',
      () => suggestionCommand('dismiss', entry.id),
      !capabilities.addQueue,
      'queue-action-remove',
    );
    art(row, item);
    const info = node('div', row, undefined, 'queue-entry-info');
    title(info, item, 'queue-entry-title');
    node('span', info, formatTime(item.duration), 'queue-meta');
    const actions = node('div', row, undefined, 'queue-entry-actions');
    node('span', actions, 'Suggestion', 'queue-entry-caption');
    action(
      actions,
      'Add to queue',
      'queue',
      () => suggestionCommand('accept', entry.id),
      !capabilities.addQueue,
      'queue-action-pin',
    );
    action(
      actions,
      'Play now',
      'play',
      () => suggestionCommand('playNow', entry.id),
      !capabilities.chooseMedia,
      'queue-action-play',
    );
    return row;
  }

  function render(queueSummary) {
    const state = getState();
    const panel = doc.getElementById('queue-panel');
    if (!panel) return;
    const visible = !state || !!state?.durable;
    const roomId = state?.durable ? state.id : null;
    if (roomId !== lastFetchedRoomId) {
      queueSelection++;
      failedRevision = null;
      fetchErrorMessage = '';
      fetchRetrying = false;
      retryHadFocus = false;
    }
    panel.hidden = !visible;
    renderContinuation();
    if (!visible) {
      if (lastFetchedRoomId) {
        clearArtwork();
        lastFetchedRoomId = null;
        lastFetchedRevision = -1;
      }
      if (bulkDialog.open) bulkDialog.close();
      autoNotice.textContent = '';
      return;
    }
    if (!state) {
      if (lastFetchedRoomId) {
        clearArtwork();
        lastFetchedRoomId = null;
        lastFetchedRevision = -1;
      }
      currentQueue = { items: [], total: 0, queueRevision: 0 };
      currentHistory = { items: [], total: 0 };
      renderTab();
      renderNowPlaying(state);
      renderSuggestions();
      renderHeaderBadge();
      return;
    }

    if (state.id !== lastFetchedRoomId) {
      currentQueue = { items: [], total: 0, queueRevision: 0 };
      currentHistory = { items: [], total: 0 };
      currentKey = '';
      centerPending = centerAfterFetch = true;
      clearArtwork();
      lastFetchedRoomId = state.id;
      lastFetchedRevision = -1;
      renderTab();
    }
    if (lastFetchedRevision < 0 || lastFetchedRevision === queueSummary?.queueRevision) {
      const autoNextKey = JSON.stringify(
        queueSummary?.autoQueue?.mode !== 'off' ? queueSummary?.autoQueue?.next || null : null,
      );
      if (autoNextKey !== lastAutoNextKey) {
        lastAutoNextKey = autoNextKey;
        renderTab();
      }
      updateUpcomingTimes();
    }
    const permissions = JSON.stringify(state.capabilities);
    if (permissions !== capabilityKey) {
      capabilityKey = permissions;
      renderTab();
    }
    syncPageActionStates(state);
    renderNowPlaying(state);
    renderSuggestions();
    renderHeaderBadge(queueSummary);
    if (queueSummary) {
      if (queueSummary.queueRevision > lastFetchedRevision || state.id !== lastFetchedRoomId) {
        void fetchData();
      }
    }
  }

  let rememberedPosition;
  return {
    rememberPosition() {
      if (layout.clientWidth) rememberedPosition = { room: getState()?.id, top: layout.scrollTop };
    },
    restorePosition() {
      const saved = rememberedPosition;
      if (layout.clientWidth && saved?.room === getState()?.id)
        requestAnimationFrame(() => {
          if (!layout.clientWidth) return;
          layout.scrollTo({ top: saved.top, behavior: 'instant' });
          updateNavigation();
        });
    },
    render,
    add,
    playNow,
    bulk,
    openAuto,
    suggestionPollOptions,
    fetchData,
    get selectedEntryId() {
      return null;
    },
    selectEntry(entryId) {
      centerEntry(entries().find(row => row.dataset.entryId === entryId));
    },
  };
}

export { mount };
