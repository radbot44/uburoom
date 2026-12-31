/* Playback queue and history UI; safe DOM only, shared command engine. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { playbackPaused } from './playback-policy.js';
import { panelFor } from './watch-menu.js';
import { bindFileDrop, videoDropError } from './watch-file-drop.js';
import { leadNight } from './watch/night-time.js';
import { bindDisabledReasons, deniedReason, explainDisabled, pickRole } from './watch/room-role.js';
import { syncPosterFill } from './watch-library-pictures.js';
import {
  ENDING_COUNTDOWN_MS,
  QUEUE_UNDO_MS,
  QUEUE_UNDO_RETENTION_MS,
  queueRemainingSeconds,
} from '../shared/queue-rules.mjs';

const queueDenied = state => deniedReason(state, 'change the queue', 'editQueue');
const playDenied = state => deniedReason(state, 'choose what plays', 'chooseMedia');

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) {
    return h + ':' + String(m % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  return m + ':' + String(s % 60).padStart(2, '0');
}

// Load a contiguous range without publishing a partial or stale lineup.
export async function loadThrough(page, index, read, current) {
  const items = page.items.slice();
  const offset = items[0]?.current ? 1 : 0;
  while (items.length <= index) {
    const next = await read({ limit: 100, offset: items.length - offset });
    if (!current() || next.mystery || next.queueRevision !== page.queueRevision || !next.items.length)
      throw new Error('Queue changed. Try again.');
    items.push(...next.items);
  }
  return items;
}

let highlighted, highlightTimer;
export function highlightQueueEntry(row) {
  if (!row?.isConnected) return;
  clearTimeout(highlightTimer);
  highlighted?.classList.remove('queue-highlight');
  highlighted = row;
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  row.classList.add('queue-highlight');
  highlightTimer = setTimeout(() => {
    row.classList.remove('queue-highlight');
    highlighted = undefined;
  }, 2000);
}

function mount(
  host,
  {
    request,
    toasts,
    startup,
    getState,
    contactStale = () => false,
    getMe,
    canCreateRooms,
    homeRoom,
    fail,
    changed,
    execute,
    openLibraryItem,
    itemAction,
    onQueuePage,
    selectQueue,
    artwork,
    openRoomUploads,
    fileDrop,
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
  let lastAutoplayError = '';
  let lastFetchedRevision = -1;
  let lastFetchedRoomId = null;
  let lineupHidden = false;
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

  host.replaceChildren();
  const header = node('header', host, undefined, 'queue-header watch-panel-header');
  const headingGroup = node('div', header, undefined, 'queue-heading-group');
  const heading = node('h2', headingGroup, undefined, 'queue-heading watch-panel-heading');
  const symbol = node('span', heading, undefined, 'watch-panel-symbol');
  symbol.id = 'queue-symbol';
  symbol.setAttribute('aria-hidden', 'true');
  symbol.append(uburoomIcons.icon(doc, 'queue-cards'));
  const queueTitle = node('span', heading, 'Queue', 'watch-panel-title');
  queueTitle.id = 'queue-title';
  const upNext = node('button', headingGroup, '', 'queue-up-next');
  upNext.type = 'button';
  upNext.title = 'Jump to the first upcoming video';
  upNext.setAttribute('aria-controls', 'queue-layout');
  upNext.addEventListener('click', () => {
    const page = upcomingPage();
    if (!page?.items.length) return;
    void showQueueEntry(page, 0).catch(error => uburoomPopover.show(upNext, { text: error.message, state: 'error' }));
  });
  const jump = doc.getElementById('player-queue-jump');
  jump?.addEventListener('click', event => {
    event.preventDefault();
    const page = upcomingPage();
    if (page?.items.length)
      void showQueueEntry(page, 0, selectQueue).catch(error =>
        uburoomPopover.show(jump, { text: error.message, state: 'error' }),
      );
    else {
      selectQueue?.();
      layout.focus();
    }
  });
  upNext.id = 'queue-up-next';
  upNext.hidden = true;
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
  const autoplayPill = uburoomControls.switchPill(doc, { label: 'Auto-play' });
  const autoplayLabel = autoplayPill.element,
    autoplayToggle = autoplayPill.input;
  autoplayToggle.id = 'queue-autoplay';
  headerActions.append(autoplayLabel);
  const body = node('div', host);
  body.id = 'queue-body';
  bindDisabledReasons(body);
  const timeline = node('div', body, undefined, 'queue-timeline');
  const layout = node('div', timeline, undefined, 'queue-layout');
  layout.id = 'queue-layout';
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
      if (suggestionsExpanded) revealRow(suggestionsList.firstElementChild);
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
  const dropHint = node('p', emptyScreen, 'Drop a video anywhere on the page.', 'queue-drop-hint');
  dropHint.hidden = true;
  const emptyActions = node('div', emptyScreen, undefined, 'queue-empty-actions');
  const emptyBrowse = button(emptyActions, 'Browse media', 'media', () => browseMedia());
  node('span', emptyBrowse, 'Browse media');
  emptyBrowse.classList.add('queue-browse');
  const emptyUpload = button(emptyActions, 'Add a file to this room', 'upload', () => openRoomUploads?.(emptyUpload));
  emptyUpload.id = 'queue-empty-upload';
  emptyUpload.hidden = true;
  node('span', emptyUpload, 'Add file');
  const bottom = node('div', body, undefined, 'queue-bottom');
  const finish = node('button', bottom, undefined, 'queue-finish');
  finish.type = 'button';
  finish.hidden = true;
  finish.append(uburoomIcons.icon(doc, 'clock'));
  const finishLabel = node('span', finish);
  let finishDetails = '',
    finishTip;
  function showFinish(duration) {
    if (!finishDetails || finish.hidden) return;
    finishTip = uburoomPopover.show(finish, { state: 'tooltip', text: finishDetails, duration });
  }
  function hideFinish() {
    finishTip?.dismiss();
    finishTip = undefined;
  }
  finish.addEventListener('pointerenter', event => {
    if (event.pointerType === 'mouse') showFinish(0);
  });
  finish.addEventListener('pointerleave', event => {
    if (event.pointerType === 'mouse') hideFinish();
  });
  finish.addEventListener('focus', () => {
    if (finish.matches(':focus-visible')) showFinish(0);
  });
  finish.addEventListener('blur', hideFinish);
  finish.addEventListener('click', () => showFinish(3500));
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const footer = node('div', bottom, undefined, 'queue-footer');

  autoplayToggle.addEventListener('change', async () => {
    if (autoplayPending) return;
    autoplayPending = true;
    renderAutoplay();
    uburoomPopover.show(autoplayLabel, { text: 'Saving…', state: 'loading' });
    try {
      await execute({ action: 'media.autoplay.set', args: { enabled: autoplayToggle.checked } });
      uburoomPopover.show(autoplayLabel, { text: 'Auto-play saved.', state: 'success' });
    } catch (error) {
      const text = !getState()?.capabilities?.autoplay
        ? 'Your room permissions changed. Auto-play is unavailable.'
        : /retry manually/i.test(error.message)
          ? 'Auto-play was not changed. Check the current room settings.'
          : error.message;
      uburoomPopover.show(autoplayLabel, { text, state: 'error' });
    } finally {
      autoplayPending = false;
      renderAutoplay();
    }
  });

  function renderAutoplay() {
    const state = getState();
    autoplayPill.update({
      checked: autoplayPending ? autoplayToggle.checked : state?.autoplay?.enabled !== false,
      disabled: contactStale() || autoplayPending || !state?.capabilities?.autoplay,
      reason: contactStale()
        ? 'Waiting for the room connection.'
        : autoplayPending
          ? 'Saving Auto-play…'
          : !state?.capabilities?.autoplay
            ? deniedReason(state, 'turn Auto-play on or off', 'autoplay')
            : '',
    });
    if (state?.autoplay?.error && state.autoplay.error !== lastAutoplayError) {
      uburoomPopover.show(autoplayLabel, { text: state.autoplay.error, state: 'error' });
    }
    lastAutoplayError = state?.autoplay?.error || '';
  }
  renderAutoplay();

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
        const result = await addBulk({
          type: 'playlist',
          mediaId: item.id,
          ...(item.serverId ? { serverId: item.serverId } : {}),
          unfinished: false,
          includeSpecials: false,
        });
        if (trigger && !result?.undoOffered) {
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
    bulkSpecialLabel.hidden = item.type === 'season';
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
        const result = await addBulk({
          type: item.type,
          mediaId: item.id,
          ...(item.serverId ? { serverId: item.serverId } : {}),
          unfinished: bulkFilter.value === 'unfinished',
          includeSpecials: bulkSpecials.checked,
        });
        bulkDialog.close('added');
        if (trigger && !result?.undoOffered) {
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
    uburoomPopover.show(settingsAutoplayLabel, { text: 'Saving…', state: 'loading' });
    try {
      await saveSettings({ autoplay: settingsAutoplay.checked });
      uburoomPopover.show(settingsAutoplayLabel, { text: 'Auto-play saved.', state: 'success' });
    } catch (error) {
      uburoomPopover.show(settingsAutoplayLabel, { text: error.message, state: 'error' });
    } finally {
      syncSettingsAutoplay();
    }
  });
  function syncSettingsAutoplay() {
    const state = getSettingsState();
    settingsAutoplay.checked = state?.autoplay?.enabled !== false;
    settingsAutoplay.disabled = !state?.capabilities?.autoplay;
  }
  doc.addEventListener('room-playback-settings', syncSettingsAutoplay);
  function motion() {
    return matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
  }

  // Where Now Playing sits in the list, ignoring any sticking: just below the last history row.
  function nowPlayingTop() {
    const above = [...historyView.querySelectorAll('.queue-history-older, .queue-history-entry')].pop();
    if (!above) return 0;
    return above.offsetTop + above.offsetHeight + (parseFloat(getComputedStyle(layout).rowGap) || 0);
  }

  // The list shows four and a half rows, never more than leaves the whole panel inside the window. Rows fit
  // their text (an episode's show line makes it taller), so the tallest row on screen sets the measure.
  function syncQueueViewportHeight() {
    hadHistory = Boolean(layout.querySelector('.queue-history-entry'));
    const styles = getComputedStyle(layout);
    const gap = parseFloat(styles.rowGap) || 0;
    const rowHeight = Math.max(
      0,
      ...[...layout.querySelectorAll('.queue-entry, .queue-history-entry')].map(row => row.offsetHeight),
      sticks() ? nowPlayingBox.offsetHeight : 0,
    );
    const rowsHeight = rowHeight
      ? Math.ceil(4.5 * rowHeight + 4 * gap)
      : parseFloat(styles.getPropertyValue('--queue-max-height')) || 572;
    const minBoxHeight = rowHeight
      ? Math.ceil(rowHeight + (sticks() ? nowPlayingBox.offsetHeight : rowHeight / 2) + gap + 4)
      : parseFloat(styles.getPropertyValue('--queue-min-height')) || 188;
    const panel = host.closest('.queue-panel') || host;
    // The nights below the queue are extra: they never squeeze the rows people are using.
    const nights = doc.getElementById('queue-nights')?.offsetHeight || 0;
    const chrome = panel.offsetHeight - layout.offsetHeight - nights;
    let above = 0;
    if (innerWidth > 1100 && !doc.body.classList.contains('immersive')) {
      const header = doc.getElementById('account');
      const options = doc.getElementById('options-panel');
      const lobbyNights = doc.getElementById('nights-panel');
      above += header && !header.hidden ? header.offsetHeight : 0;
      if (options && !options.hidden) above += options.offsetHeight + 18;
      else if (lobbyNights && !lobbyNights.hidden) above += lobbyNights.offsetHeight + 18;
    }
    const maxBoxHeight = Math.max(minBoxHeight, Math.min(rowsHeight, innerHeight - above - chrome - 24));
    const maxText = maxBoxHeight + 'px';
    if (layout.style.maxHeight !== maxText) layout.style.maxHeight = maxText;
    if (!hadHistory) {
      layout.style.height = '';
      return 0;
    }
    const prevScroll = layout.scrollTop;
    layout.style.height = '';
    const historyOffset = nowPlayingTop();
    const naturalTotal = layout.scrollHeight;
    const visibleTail = Math.max(nowPlayingBox.offsetHeight || 120, naturalTotal - historyOffset);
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
    updateStuck();
  }

  const sticks = () => !host.classList.contains('queue-no-current');
  function entries() {
    return [...layout.querySelectorAll('.queue-entry,.queue-history-entry,.queue-now-playing')].filter(
      row => row.dataset.entryId,
    );
  }
  // The row nearest the top of the list, not counting Now Playing while it is stuck over the list.
  function nearestEntry() {
    const bounds = layout.getBoundingClientRect();
    let closest,
      distance = Infinity;
    for (const row of entries()) {
      if (row === nowPlayingBox && nowPlayingBox.dataset.stuck) continue;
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
    if (target === nowPlayingBox) return centerCurrent(smooth);
    let top = target.offsetTop;
    // A row below Now Playing goes just under it, since Now Playing sticks to the top above it.
    if (sticks() && top > nowPlayingTop())
      top -= nowPlayingBox.offsetHeight + (parseFloat(getComputedStyle(layout).rowGap) || 0);
    layout.scrollTo({ top: Math.max(0, top), behavior: smooth ? motion() : 'instant' });
    updateStuck();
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
  // Marks Now Playing as stuck to the top or bottom edge, where it casts a shadow over the rows scrolling past.
  function updateStuck() {
    let stuck = '';
    if (sticks() && layout.clientHeight) {
      const top = nowPlayingTop();
      if (layout.scrollTop > top + 1) stuck = 'top';
      else if (top + nowPlayingBox.offsetHeight > layout.scrollTop + layout.clientHeight + 1) stuck = 'bottom';
    }
    if ((nowPlayingBox.dataset.stuck || '') !== stuck) {
      if (stuck) nowPlayingBox.dataset.stuck = stuck;
      else delete nowPlayingBox.dataset.stuck;
    }
  }
  let stuckFrame;
  function scheduleStuck() {
    if (stuckFrame) return;
    stuckFrame = requestAnimationFrame(() => {
      stuckFrame = undefined;
      updateStuck();
    });
  }

  // The browser scrolls focused controls into the scrollport without
  // accounting for the Now Playing row pinned over either edge.
  function revealRow(row) {
    if (!row || !layout.clientHeight) return;
    const bounds = layout.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    const pinned = sticks() ? nowPlayingBox.offsetHeight : 0;
    const upcoming = !!(nowPlayingBox.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
    const top = bounds.top + (upcoming ? pinned : 0);
    const bottom = bounds.bottom - (upcoming ? 0 : pinned);
    if (rect.top < top) layout.scrollTop += rect.top - top;
    else if (rect.bottom > bottom) layout.scrollTop += rect.bottom - bottom;
  }
  layout.addEventListener('focusin', event => {
    const row = event.target.closest('.queue-entry,.queue-history-entry,.queue-suggestions-toggle');
    // Mouse focus is already in view. Scrolling it can move the target and
    // dismiss the anchored feedback for a refused click.
    if (row && event.target.matches(':focus-visible'))
      requestAnimationFrame(() => {
        if (row.contains(doc.activeElement)) revealRow(row);
      });
  });
  function queuePosition() {
    const row = nearestEntry();
    return {
      room: getState()?.id,
      current: nowPlayingBox.dataset.entryId,
      top: layout.scrollTop,
      row,
      offset: row && row.getBoundingClientRect().top - layout.getBoundingClientRect().top,
    };
  }
  function restoreQueuePosition(saved) {
    if (
      !saved ||
      !layout.clientWidth ||
      saved.room !== getState()?.id ||
      saved.current !== nowPlayingBox.dataset.entryId
    )
      return;
    const top =
      saved.row && layout.contains(saved.row)
        ? layout.scrollTop + saved.row.getBoundingClientRect().top - layout.getBoundingClientRect().top - saved.offset
        : saved.top;
    layout.scrollTo({ top, behavior: 'instant' });
    updateStuck();
  }
  layout.addEventListener('scroll', scheduleStuck, { passive: true });
  // Choosing Now Playing brings it to the top, with what plays next below it.
  nowPlayingBox.addEventListener('click', event => {
    if (!sticks() || event.target.closest('button, a, input, .queue-art-link')) return;
    centerCurrent(true);
  });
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
  // A taller viewport can clamp the scroll position. Keep the intended
  // anchor across the return rotation unless the viewer has scrolled since.
  let measuredWidth = 0,
    resizeAnchor,
    restoredTop;
  function resizeQueue() {
    if (!layout.clientWidth) return;
    if (centerPending || !measuredWidth) {
      resizeAnchor = undefined;
      centerCurrent();
    } else {
      if (
        !resizeAnchor ||
        layout.scrollTop !== restoredTop ||
        resizeAnchor.current !== nowPlayingBox.dataset.entryId ||
        !resizeAnchor.row?.isConnected
      )
        resizeAnchor = queuePosition();
      syncQueueViewportHeight();
      restoreQueuePosition(resizeAnchor);
      restoredTop = layout.scrollTop;
    }
    measuredWidth = layout.clientWidth;
  }
  new ResizeObserver(() => {
    if (!layout.clientWidth) return;
    if (measuredWidth !== layout.clientWidth || centerPending) resizeQueue();
    else updateStuck();
  }).observe(layout);
  addEventListener('resize', resizeQueue);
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
          // Asked within the room, which is what lets its uploads answer.
          const roomId = getState()?.id;
          const params = new URLSearchParams({
            item: img.dataset.item,
            kind: 'poster',
            type: img.dataset.type,
            ...(img.dataset.server ? { server: img.dataset.server } : {}),
            ...(roomId ? { room: roomId } : {}),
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

  const isPeerFile = item => item?.serverId?.startsWith('peer:');
  const isRoomFile = item =>
    typeof item?.serverId === 'string' && (item.serverId.startsWith('room-upload:') || isPeerFile(item));

  // File rooms can offer a copy chooser instead of a library page.
  function itemActionLabel(item) {
    if (!openLibraryItem || isRoomFile(item) || !(item.mediaId || item.id)) return '';
    const action = itemAction?.(item) ?? 'View in library';
    return action ? action + ': ' + (item.title || 'Unknown title') : '';
  }

  function openInMedia(item) {
    if (!itemActionLabel(item)) return;
    openLibraryItem({
      id: item.mediaId || item.id,
      type: item.type || 'movie',
      title: item.title,
      ...(item.serverId ? { serverId: item.serverId } : {}),
    });
  }

  function createArt(parent, getItem) {
    const backdrop = node('div', parent, undefined, 'queue-row-backdrop');
    backdrop.setAttribute('aria-hidden', 'true');
    const box = node('div', parent, undefined, 'queue-art');
    box.addEventListener('click', () => {
      const item = getItem();
      if (item) openInMedia(item);
    });
    return { backdrop, box, artKey: '', img: null };
  }

  function patchArt(refs, item) {
    const roomFile = isRoomFile(item);
    const action = itemActionLabel(item);
    refs.box.classList.toggle('queue-art-link', Boolean(action));
    if (action && refs.box.title !== action) refs.box.title = action;
    else if (!action && refs.box.title) refs.box.removeAttribute('title');
    const artKey = JSON.stringify([
      artworkGeneration,
      item.mediaId || item.id || '',
      item.type || 'movie',
      item.serverId || '',
      item.thumb || '',
      roomFile,
    ]);
    if (refs.artKey === artKey) return;
    refs.artKey = artKey;
    if (refs.img && observedImages.has(refs.img)) {
      imageObserver.unobserve(refs.img);
      observedImages.delete(refs.img);
    }
    refs.img = null;
    refs.backdrop.style.backgroundImage = '';
    refs.box.classList.remove('queue-art-fill');
    refs.box.replaceChildren(uburoomIcons.icon(doc, item.type === 'episode' ? 'tv' : 'film'));
    if (
      !artwork ||
      isPeerFile(item) ||
      item.thumb === 'none' ||
      !/^[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_-]{1,64})?$/.test(item.mediaId || item.id || '')
    )
      return;
    const img = node('img', refs.box);
    img.alt = '';
    img.decoding = 'async';
    img.dataset.item = item.mediaId || item.id;
    img.dataset.type = item.type || 'movie';
    if (item.serverId) img.dataset.server = item.serverId;
    img.addEventListener('load', () => syncPosterFill(refs.box, img, { fillClass: 'queue-art-fill' }));
    refs.img = img;
    const cached = images.get(img.dataset.item + ':' + img.dataset.type);
    if (cached) {
      img.src = cached;
      if (img.complete && img.naturalWidth > 0) syncPosterFill(refs.box, img, { fillClass: 'queue-art-fill' });
      refs.backdrop.style.backgroundImage = 'url(' + cached + ')';
    } else {
      observedImages.add(img);
      imageObserver.observe(img);
    }
  }

  function createTitle(parent, className, getItem) {
    const line = doc.createElement('div');
    line.className = 'queue-title-line';
    parent.prepend(line);
    const info = node('button', line, undefined, 'queue-title-info');
    info.hidden = true;
    info.setAttribute('aria-label', 'Show full title');
    info.append(uburoomIcons.icon(doc, 'info-circle'));
    const panel = panelFor(info, 'Full title');
    panel.classList.add('queue-title-panel');
    const refs = { line, className, getItem, target: null, subtitleEl: null, isLink: null, info, panel };
    // Compare with the whole line, including the button's space. Measuring just
    // the shortened label would leave the button visible after resizing wider.
    refs.fit = () => {
      if (!line.clientWidth || !refs.target) return;
      const clipped =
        refs.target.scrollWidth > line.clientWidth ||
        (refs.subtitleEl && refs.subtitleEl.scrollWidth > line.clientWidth);
      if (!clipped && panel.matches(':popover-open')) panel.hidePopover();
      info.hidden = !clipped;
    };
    new ResizeObserver(refs.fit).observe(line);
    return refs;
  }

  function patchTitle(refs, item) {
    const action = itemActionLabel(item);
    const wantLink = Boolean(action);
    if (!refs.target || refs.isLink !== wantLink) {
      const nextTarget = doc.createElement(wantLink ? 'button' : 'strong');
      nextTarget.className = 'queue-title-link ' + refs.className;
      if (wantLink) {
        nextTarget.type = 'button';
        nextTarget.addEventListener('click', () => {
          const current = refs.getItem();
          if (current) openInMedia(current);
        });
      }
      if (refs.target) refs.target.replaceWith(nextTarget);
      else refs.line.prepend(nextTarget);
      refs.target = nextTarget;
      refs.isLink = wantLink;
    }
    const text = item.title || 'Unknown title';
    if (refs.target.textContent !== text) refs.target.textContent = text;
    if (wantLink && refs.target.title !== action) {
      refs.target.title = action;
      if (itemAction) refs.target.setAttribute('aria-label', action);
    }
    const subtitle = formatSubtitle(item);
    if (subtitle) {
      if (!refs.subtitleEl) {
        refs.subtitleEl = doc.createElement('p');
        refs.subtitleEl.className = 'hint queue-entry-subtitle';
        refs.line.after(refs.subtitleEl);
      }
      if (refs.subtitleEl.textContent !== subtitle) refs.subtitleEl.textContent = subtitle;
    } else if (refs.subtitleEl) {
      refs.subtitleEl.remove();
      refs.subtitleEl = null;
    }
    const full = subtitle ? text + '\n' + subtitle : text;
    if (refs.panel.textContent !== full) {
      refs.panel.textContent = full;
      refs.info.setAttribute('aria-label', 'Show full title: ' + text);
      refs.fit();
    }
  }

  function renderHeaderBadge(summary) {
    const qLen = summary?.pendingCount ?? currentQueue.total ?? 0;
    const upNextText = qLen + ' up next';
    if (upNext.textContent !== upNextText) {
      upNext.textContent = upNextText;
      upNext.setAttribute('aria-label', upNextText + '. ' + upNext.title);
    }
    upNext.hidden = !getState()?.durable || !qLen;
    if (jump) jump.hidden = upNext.hidden;
    const badge = doc.getElementById('queue-count-badge');
    if (badge) {
      badge.textContent = String(qLen);
      badge.hidden = qLen === 0;
    }
  }

  function canDropVideo(state) {
    return Boolean(fileDrop && state?.durable && state.id && fileDrop.allowed(state));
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
        state.queueSummary?.historyCount ||
        currentHistory.items.length ||
        state.suggestions?.length
      );
    timeline.hidden = noEntries;
    autoplayLabel.hidden = !state;
    const canUpload = Boolean(
      openRoomUploads && state?.durable && (state?.canUploadFiles || state?.canAddYouTube || state?.canShareDirect),
    );
    uploadOpen.hidden = emptyUpload.hidden = !canUpload;
    emptyScreen.hidden = !noEntries;
    host.classList.toggle('queue-is-empty', noEntries);
    const shared = !canCreateRooms?.();
    const night = leadNight(state?.nights);
    const role = pickRole(state);
    host.classList.toggle('queue-before-night', noEntries && !!night);
    emptyTitle.textContent = state
      ? night
        ? 'Nothing queued before this night'
        : 'The queue is empty'
      : shared
        ? 'The queue lives in the room'
        : 'The queue lives in a room';
    emptyText.textContent = state
      ? role === 'watch'
        ? 'Hosts choose what plays here.'
        : role === 'suggest'
          ? 'Suggest a video for this room.'
          : night
            ? 'Add anything. It plays first.'
            : 'Add movies and episodes to play in order.'
      : (homeRoom?.() ? 'Join ' + homeRoom() : shared ? 'Join the room' : 'Join or start a room') +
        ' to see what’s next.';
    dropHint.hidden = !noEntries || !canDropVideo(state);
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

  let nowPlayingRefs = null;
  let nowPlayingEmptyBrowse = null;
  let nowPlayingEmptyLabel = null;
  let endingTitle;
  function updateCountdown(message) {
    if (nowPlayingEmptyLabel && nowPlayingEmptyLabel.textContent !== message)
      nowPlayingEmptyLabel.textContent = message;
  }

  // The transport owns the displayed playhead. Room pushes alone can
  // leave the two clocks several seconds apart between updates.
  function updatePosition(position, duration) {
    if (!nowPlayingRefs || !Number.isFinite(position)) return;
    const { meta, progress } = nowPlayingRefs;
    const text = formatTime(position) + ' / ' + formatTime(duration);
    if (meta.textContent !== text) {
      meta.textContent = text;
      updateUpcomingTimes(position);
    }
    if (progress.max !== (duration || 1)) progress.max = duration || 1;
    const value = Math.max(0, Math.min(position, duration));
    if (progress.value !== value) progress.value = value;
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
      !(state?.queueSummary?.pendingCount || state?.queueSummary?.historyCount),
    );
    updateViewsVisibility();
    if (empty) {
      delete nowPlayingBox.dataset.entryId;
      if (currentKey !== 'empty' || !nowPlayingEmptyBrowse) {
        nowPlayingRefs = null;
        nowPlayingBox.replaceChildren();
        nowPlayingEmptyLabel = node('p', nowPlayingBox);
        endingTitle = node('strong', nowPlayingBox, '', 'queue-ending-title');
        const browse = button(nowPlayingBox, 'Browse media', 'media', () => browseMedia(), false);
        node('span', browse, 'Browse media');
        browse.classList.add('queue-browse');
        nowPlayingEmptyBrowse = browse;
        currentKey = 'empty';
      }
      const ending = state?.ending;
      const nextTitle = !state?.queueSummary?.mystery && ending?.next?.title;
      endingTitle.hidden = !nextTitle;
      if (endingTitle.textContent !== (nextTitle || '')) endingTitle.textContent = nextTitle || '';
      if (ending?.state !== 'countdown' || !nowPlayingEmptyLabel.textContent)
        updateCountdown(
          ending?.state === 'countdown'
            ? 'Up next'
            : ending?.cancelledBy
              ? 'Auto-play canceled'
              : ending?.next
                ? 'Waiting for playback'
                : ending?.completed
                  ? 'Playback ended'
                  : 'No video selected',
        );
      nowPlayingEmptyBrowse.hidden = !!ending && !!state?.canBrowse;
      nowPlayingEmptyBrowse.disabled = !state ? !getMe?.() : !state?.canBrowse;
      if (centerPending) requestAnimationFrame(() => centerCurrent());
      return;
    }
    const current = state?.queueSummary?.current;
    const item = current || { title: state?.title || 'Nothing currently playing', mediaId: state?.mediaId };
    const duration = current?.duration || state?.state?.duration || 0;
    const position = state?.state?.position ?? current?.position ?? 0;
    if (!nowPlayingRefs || currentKey !== target) {
      currentKey = target;
      nowPlayingEmptyBrowse = nowPlayingEmptyLabel = endingTitle = null;
      nowPlayingBox.replaceChildren();
      const refs = { target, item };
      const top = node('div', nowPlayingBox, undefined, 'queue-now-playing-header');
      node('span', top, 'Now playing', 'queue-section-label');
      const moves = node('div', top, undefined, 'queue-move-actions');
      refs.removeBtn = action(
        moves,
        'Remove current video',
        'close',
        () => removeCurrent(target, refs.currentId),
        false,
        'queue-current-remove',
      );
      refs.artRefs = createArt(nowPlayingBox, () => refs.item);
      const body = node('div', nowPlayingBox, undefined, 'queue-now-playing-body');
      refs.meta = node('div', body, '', 'queue-now-playing-meta');
      refs.progress = node('progress', body, undefined, 'queue-progress');
      refs.progress.setAttribute('aria-label', 'Current video progress');
      refs.titleRefs = createTitle(body, 'queue-now-playing-title', () => refs.item);
      const actions = node('div', nowPlayingBox, undefined, 'queue-entry-actions');
      refs.playbackState = node('span', actions, '', 'queue-entry-caption queue-playback-state');
      const playBtn = button(
        actions,
        'Play',
        'play',
        async () => {
          try {
            const latest = requireNowPlaying(target);
            if (!latest.canPlayback || !latest.capabilities?.playPause) return;
            await execute({ action: playbackPaused(latest) ? 'media.play' : 'media.pause' });
          } catch (error) {
            uburoomPopover.show(playBtn, { text: error.message, state: 'error' });
          }
        },
        false,
        'icon-button quiet queue-current-toggle',
      );
      refs.playBtn = playBtn;
      refs.skipBtn = action(
        actions,
        'Skip to next video',
        'end',
        () => {
          const latest = requireNowPlaying(target);
          if (latest.hasNext && latest.capabilities?.chooseMedia) return execute({ action: 'media.next' });
        },
        false,
        'queue-current-skip',
      );
      nowPlayingRefs = refs;
    }
    nowPlayingRefs.item = item;
    nowPlayingRefs.currentId = current?.id;
    nowPlayingBox.dataset.entryId = current?.id || '';
    nowPlayingRefs.removeBtn.disabled =
      contactStale() || !current?.id || !state?.capabilities?.editQueue || !state?.capabilities?.chooseMedia;
    patchArt(nowPlayingRefs.artRefs, item);
    patchTitle(nowPlayingRefs.titleRefs, item);
    const playbackLabel = contactStale()
      ? 'Checking connection…'
      : current || state?.mediaId
        ? state?.waitingForReady
          ? 'Waiting for viewers…'
          : playbackPaused(state)
            ? 'Paused'
            : 'Playing'
        : '';
    if (nowPlayingRefs.playbackState.textContent !== playbackLabel) {
      nowPlayingRefs.playbackState.textContent = playbackLabel;
    }
    if (!nowPlayingRefs.meta.textContent || !state?.mediaUrl || !state?.state?.duration)
      updatePosition(position, duration);
    nowPlayingRefs.playBtn.disabled =
      contactStale() || !state?.mediaId || !state.canPlayback || !state.capabilities?.playPause;
    nowPlayingRefs.skipBtn.disabled = contactStale() || !state?.hasNext || !state?.capabilities?.chooseMedia;
    const label = playbackPaused(state) ? 'Play' : 'Pause';
    if (nowPlayingRefs.playBtn.getAttribute('aria-label') !== label) {
      if (!nowPlayingRefs.playBtn.dataset.reason) nowPlayingRefs.playBtn.title = label;
      nowPlayingRefs.playBtn.setAttribute('aria-label', label);
      nowPlayingRefs.playBtn.replaceChildren(uburoomIcons.icon(doc, label === 'Play' ? 'play' : 'pause'));
    }
    const can = contactStale() ? undefined : state?.capabilities;
    explainDisabled(
      nowPlayingRefs.removeBtn,
      can && !(can.editQueue && can.chooseMedia)
        ? deniedReason(state, 'remove the current video', 'editQueue', 'chooseMedia')
        : '',
      'Remove current video',
    );
    explainDisabled(
      nowPlayingRefs.playBtn,
      can && !can.playPause ? deniedReason(state, 'play or pause', 'playPause') : '',
      label,
    );
    explainDisabled(
      nowPlayingRefs.skipBtn,
      !can
        ? ''
        : !can.chooseMedia
          ? deniedReason(state, 'skip', 'chooseMedia')
          : !state.hasNext
            ? 'Nothing is queued next.'
            : '',
      'Skip to next video',
    );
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

  function setPageActionState(btn, baseDisabled, rowStale) {
    const base = String(Boolean(baseDisabled));
    if (btn.dataset.baseDisabled !== base) btn.dataset.baseDisabled = base;
    const disabled = Boolean(baseDisabled || rowStale);
    if (btn.disabled !== disabled) btn.disabled = disabled;
  }

  // A push disables stale actions before the replacement page arrives.
  // Browsers blur a disabled button, even when its row survives reconciliation.
  let pendingFocus;
  function rememberQueueFocus() {
    const action = doc.activeElement;
    const row = action?.closest?.('.queue-entry, .queue-history-entry');
    if (row && layout.contains(row) && action.matches(':focus-visible'))
      pendingFocus = { action, row, selection: queueSelection };
  }
  const cancelQueueFocus = () => {
    pendingFocus = undefined;
  };
  for (const type of ['pointerdown', 'keydown', 'focusin']) doc.addEventListener(type, cancelQueueFocus, true);

  function restoreQueueFocus() {
    if (!pendingFocus || contactStale() || !isPageCurrent(getState())) return;
    const { action, row, selection } = pendingFocus;
    cancelQueueFocus();
    if (
      selection !== queueSelection ||
      !layout.clientWidth ||
      (doc.activeElement !== doc.body && doc.activeElement !== action)
    )
      return;
    if (!row.isConnected) {
      layout.focus({ preventScroll: true });
      return;
    }
    const next =
      action.isConnected && !action.disabled && !action.hidden
        ? action
        : row.querySelector('.queue-action-up:enabled, .queue-action-down:enabled');
    if (next) next.focus({ preventScroll: true });
    else {
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
    }
    revealRow(row);
  }

  function syncPageActionStates(state) {
    const pageStale = contactStale() || !isPageCurrent(state);
    if (pageStale) rememberQueueFocus();
    const currentId = String(state?.queueSummary?.current?.id || '');
    const canEdit = !!state?.capabilities?.editQueue;
    const upcomingItems = currentQueue.items || [];
    const historyItems = currentHistory.items || [];
    upNext.disabled = pageStale || lineupHidden || !upcomingItems.length;
    const lists = [
      upcomingView.querySelector(':scope > #queue-upcoming-list'),
      historyView.querySelector(':scope > #queue-history-list'),
    ];
    // The new current occurrence can arrive before its replacement queue
    // page. Withhold that old ranking, including its now-incorrect Next badge.
    if (lists[0]) lists[0].hidden = !!currentId && upcomingItems.some(item => String(item.id) === currentId);
    for (const list of lists) {
      if (!list) continue;
      for (const row of list.querySelectorAll(':scope > .queue-entry, :scope > .queue-history-entry')) {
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
          layout.focus({ preventScroll: true });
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

  function updateFinish(state) {
    const summary = state?.queueSummary;
    const current = summary?.current;
    const includeQueue = state?.autoplay?.enabled !== false && summary?.pendingCount > 0;
    // A partial or stale page would make a long queue look shorter than it is.
    const complete = isPageCurrent(state) && currentQueue.items.length === summary?.pendingCount;
    const seconds =
      current && !summary.mystery && (!includeQueue || complete)
        ? queueRemainingSeconds(
            {
              duration: current.duration || state.state?.duration,
              position: state.state?.position ?? current.position,
            },
            includeQueue ? currentQueue.items : [],
          )
        : null;
    finish.hidden = !seconds;
    if (!seconds) return hideFinish();
    const count = 1 + (includeQueue ? currentQueue.items.length : 0);
    const minutes = Math.ceil(seconds / 60);
    const time = [minutes >= 60 && Math.floor(minutes / 60) + 'h', minutes % 60 && (minutes % 60) + 'm']
      .filter(Boolean)
      .join(' ');
    const details = time + ' remaining · ' + count + (count === 1 ? ' video' : ' videos');
    if (finishDetails !== details) {
      finishDetails = details;
      finishTip?.update(details);
    }
    const now = new Date();
    const end = new Date(now.getTime() + seconds * 1000);
    const when =
      end.toDateString() === now.toDateString()
        ? clock.format(end)
        : end.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const subject = !includeQueue && summary.pendingCount ? 'This video ends' : 'Ends';
    const text = subject + ' around ' + when.replaceAll(' ', '\u00a0') + (state.state?.paused ? ' if played now' : '');
    if (finishLabel.textContent !== text) finishLabel.textContent = text;
    const label = text + '. ' + details;
    if (finish.ariaLabel !== label) finish.ariaLabel = label;
  }
  // Paused rooms can go quiet for minutes at a time.
  every(15000, () => {
    const state = getState();
    if (state?.state?.paused && !finish.hidden) updateFinish(state);
  });

  function updateUpcomingTimes(position) {
    const state = getState();
    if (position === undefined) updateFinish(state);
    const duration = state?.queueSummary?.current?.duration || state?.state?.duration || 0;
    const timed = state?.mediaId && duration && state.autoplay?.enabled && !contactStale();
    let remaining = Math.max(0, duration - (position ?? state?.state?.position ?? 0));
    const ranks = upcomingView.querySelectorAll('.queue-rank');
    const captions = upcomingView.querySelectorAll('.queue-entry-caption');
    const items = currentQueue.items || [];
    items.forEach((item, i) => {
      if (ranks[i]) {
        ranks[i].textContent = i === 0 ? 'NEXT' : '#' + (i + 1);
        ranks[i].classList.toggle('queue-next', i === 0);
      }
      if (captions[i]) {
        const label = timed
          ? 'Up in ' + formatTime(Math.ceil(remaining + ((i + 1) * ENDING_COUNTDOWN_MS) / 1000))
          : i === 0
            ? 'Up next'
            : 'Queued';
        if (captions[i].textContent !== label) captions[i].textContent = label;
      }
      remaining += Math.max(0, item.duration - (item.position || 0));
    });
  }

  function upcomingPage() {
    const state = getState();
    if (lineupHidden || state?.queueSummary?.mystery || !isPageCurrent(state)) return;
    return currentQueue;
  }

  async function loadUpcomingThrough(page, index) {
    if (page !== upcomingPage() || index < 0 || index >= page.total) throw new Error('Queue changed. Try again.');
    if (page.items[index]) return page;
    const roomId = lastFetchedRoomId;
    const items = await loadThrough(
      page,
      index,
      args => request('room.queue', { roomId, args }),
      () => upcomingPage() === page,
    );
    if (page !== upcomingPage()) throw new Error('Queue changed. Try again.');
    currentQueue = { ...page, items };
    onQueuePage?.();
    renderTab();
    return currentQueue;
  }

  async function showQueueEntry(page, index, selectQueue) {
    const loaded = await loadUpcomingThrough(page, index);
    if (loaded !== upcomingPage()) return;
    selectQueue?.();
    // Wait for the phone tab's size change and scroll restoration before positioning the row.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (loaded !== upcomingPage() || !layout.clientWidth) return;
        const row = entries().find(entry => entry.dataset.entryId === loaded.items[index].id);
        centerEntry(row, false);
        highlightQueueEntry(row);
        revealRow(row);
      }),
    );
  }

  async function moveQueueEntryNext(page, index) {
    if (page !== upcomingPage() || index < 1) throw new Error('Queue changed. Try again.');
    const pageSnapshot = pageTarget('upcoming');
    let item = page.items[index];
    if (!item) {
      const result = await request('room.queue', { roomId: pageSnapshot.roomId, args: { offset: index, limit: 1 } });
      if (page !== upcomingPage() || result.queueRevision !== pageSnapshot.revision || !result.items[0])
        throw new Error('Queue changed. Try again.');
      item = result.items[0];
    }
    return playNext({ item, pageSnapshot });
  }

  function renderUpcoming() {
    const state = getState(),
      items = currentQueue.items || [];
    const canEdit = !!state?.capabilities?.editQueue,
      canChoose = !!state?.capabilities?.chooseMedia;
    let list = upcomingView.querySelector(':scope > #queue-upcoming-list');
    if (!list) {
      upcomingView.replaceChildren();
      list = node('div', upcomingView, undefined, 'queue-list queue-upcoming-list');
      list.id = 'queue-upcoming-list';
    }
    const pageStale = !isPageCurrent(state);
    const currentId = state?.queueSummary?.current?.id || '';
    const pageSnapshot = pageTarget('upcoming');
    const rows = items.map((item, i) => ({ key: 'item:' + item.id, item, i, pageSnapshot }));
    uburoomControls.reconcileList(list, rows, {
      key: row => row.key,
      create(entry) {
        const row = node('article', null, undefined, 'queue-entry');
        const top = node('div', row, undefined, 'queue-entry-top');
        node('span', top, '', 'queue-rank');
        const moves = node('div', top, undefined, 'queue-move-actions');
        const nextBtn = pageAction(
          moves,
          'Play next',
          'top',
          () => playNext(entry.item),
          false,
          false,
          'queue-action-next',
        );
        const upBtn = pageAction(
          moves,
          'Move earlier',
          'up',
          () => moveItem(entry.item.item, entry.item.item.rank - 1, entry.item.pageSnapshot),
          false,
          false,
          'queue-action-up',
        );
        const downBtn = pageAction(
          moves,
          'Move later',
          'down',
          () => moveItem(entry.item.item, entry.item.item.rank + 1, entry.item.pageSnapshot),
          false,
          false,
          'queue-action-down',
        );
        const removeBtn = pageAction(
          moves,
          'Remove from queue',
          'close',
          () => removeItem(entry.item.item.id, entry.item.pageSnapshot),
          false,
          false,
          'queue-action-remove',
        );
        const artRefs = createArt(row, () => entry.item.item);
        const info = node('div', row, undefined, 'queue-entry-info');
        const meta = node('span', info, '', 'queue-meta');
        const titleRefs = createTitle(info, 'queue-entry-title', () => entry.item.item);
        const actions = node('div', row, undefined, 'queue-entry-actions');
        node('span', actions, 'Queue', 'queue-entry-caption');
        const playBtn = pageAction(
          actions,
          'Play now',
          'play',
          () => playEntry(entry.item.item.id, false, entry.item.pageSnapshot),
          false,
          false,
          'queue-action-play',
        );
        const skipBtn = pageAction(
          actions,
          'Skip to',
          'player-track-next',
          () => playEntry(entry.item.item.id, true, entry.item.pageSnapshot),
          false,
          false,
          'queue-action-skip',
        );
        return {
          el: row,
          refs: { nextBtn, upBtn, downBtn, removeBtn, artRefs, titleRefs, meta, playBtn, skipBtn },
        };
      },
      patch(entry) {
        const { el, refs } = entry;
        const item = entry.item.item;
        const i = entry.item.i;
        const id = String(item.id);
        const rowStale = pageStale || (!!currentId && id === String(currentId));
        const skipLabel = i === 0 ? 'Skip to' : 'Skip ' + i + (i === 1 ? ' item to' : ' items to');
        if (el.dataset.entryId !== id) el.dataset.entryId = id;
        if (el.dataset.stale !== String(rowStale)) el.dataset.stale = String(rowStale);
        el.classList.toggle('queue-entry-stale', rowStale);
        // Move earlier already takes the second item straight to Next.
        refs.nextBtn.hidden = !canEdit || i < 2;
        setPageActionState(refs.nextBtn, refs.nextBtn.hidden, rowStale);
        setPageActionState(refs.upBtn, !canEdit || i === 0, rowStale);
        setPageActionState(refs.downBtn, !canEdit || item.rank === currentQueue.total - 1, rowStale);
        setPageActionState(refs.removeBtn, !canEdit, rowStale);
        explainDisabled(refs.upBtn, canEdit ? '' : queueDenied(getState()), 'Move earlier');
        explainDisabled(refs.downBtn, canEdit ? '' : queueDenied(getState()), 'Move later');
        explainDisabled(refs.removeBtn, canEdit ? '' : queueDenied(getState()), 'Remove from queue');
        patchArt(refs.artRefs, item);
        patchTitle(refs.titleRefs, item);
        const durText =
          item.uploadState === 'probing'
            ? 'Checking video…'
            : item.uploadState === 'fetching'
              ? 'Fetching' + (Number.isInteger(item.uploadProgress) ? ' · ' + item.uploadProgress + '%' : '…')
              : item.uploadState === 'uploading'
                ? 'Uploading' +
                  (Number.isInteger(item.uploadProgress) ? ' · ' + item.uploadProgress + '%' : '…') +
                  (Number.isFinite(item.uploadReadyIn)
                    ? ' · Ready in ~' + Math.max(1, Math.round(item.uploadReadyIn / 60)) + ' min'
                    : '')
                : item.uploadState === 'arriving'
                  ? formatTime(item.duration) + ' · Still uploading'
                  : formatTime(item.duration);
        if (refs.meta.textContent !== durText) refs.meta.textContent = durText;
        // An arriving upload plays while the rest of it comes in.
        const blocked = !!item.uploadState && item.uploadState !== 'arriving';
        setPageActionState(refs.playBtn, !canChoose || blocked, rowStale);
        setPageActionState(refs.skipBtn, !canChoose || blocked, rowStale);
        if (refs.skipBtn.getAttribute('aria-label') !== skipLabel) {
          if (!refs.skipBtn.dataset.reason) refs.skipBtn.title = skipLabel;
          refs.skipBtn.setAttribute('aria-label', skipLabel);
        }
        explainDisabled(refs.playBtn, canChoose ? '' : playDenied(getState()), 'Play now');
        explainDisabled(refs.skipBtn, canChoose ? '' : playDenied(getState()), skipLabel);
      },
    });
    updateUpcomingTimes();
    let actions = footer.querySelector('.queue-footer-actions');
    if (!actions) actions = node('div', footer, undefined, 'queue-footer-actions watch-control-group');
    let more = actions.querySelector('.queue-load-more-upcoming');
    if (!lineupHidden && items.length < currentQueue.total) {
      if (!more) {
        more = button(actions, 'Load more upcoming', undefined, async () => {
          const selection = queueSelection;
          try {
            await loadUpcomingThrough(currentQueue, currentQueue.items.length);
          } catch (error) {
            if (selection === queueSelection) uburoomPopover.show(more, { text: error.message, state: 'error' });
          }
        });
        more.classList.add('queue-load-more-upcoming');
        uburoomControls.content(more, { label: 'Load more upcoming' });
      }
    } else if (more) {
      more.remove();
    }
    let shuffle = footer.querySelector('#queue-shuffle');
    if (!shuffle) {
      shuffle = action(null, 'Shuffle queue', 'shuffle', shuffleUpcoming, !canEdit || items.length < 2);
      uburoomControls.content(shuffle, { label: 'Shuffle queue', icon: 'shuffle', iconOnly: true });
      shuffle.classList.add('watch-control-solid-disabled', 'queue-shuffle');
      shuffle.id = 'queue-shuffle';
      footer.insertBefore(shuffle, actions);
    }
    shuffle.disabled = !canEdit || items.length < 2;
    shuffle.title = shuffle.disabled
      ? canEdit
        ? 'Add at least two upcoming videos to shuffle.'
        : queueDenied(getState())
      : 'Shuffle queue';
    let clear = actions.querySelector('#queue-clear-queue');
    if (!clear) {
      clear = button(actions, 'Clear queue', undefined, () => confirmClear(clear, false), !canEdit || !items.length);
      uburoomControls.content(clear, { label: 'Clear queue' });
      clear.classList.add('watch-control-solid-disabled');
      clear.id = 'queue-clear-queue';
    }
    clear.disabled = !canEdit || !items.length;
    clear.title = clear.disabled
      ? canEdit
        ? 'There are no upcoming videos to clear.'
        : queueDenied(getState())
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
        () => confirmClear(clear, true),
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
        : queueDenied(getState())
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
              selection = queueSelection,
              revision = lastFetchedRevision,
              currentItems = currentHistory.items || [];
            older.disabled = true;
            try {
              const page = await request('room.history', {
                roomId,
                args: { limit: 100, offset: currentItems.length },
              });
              if (
                selection !== queueSelection ||
                getState()?.id !== roomId ||
                lastFetchedRevision !== revision ||
                page.queueRevision !== revision ||
                getState()?.queueSummary?.queueRevision !== revision
              )
                return;
              currentHistory = { items: [...currentItems, ...page.items], total: page.total };
              renderTab();
            } catch (error) {
              if (selection === queueSelection) uburoomPopover.show(older, { text: error.message, state: 'error' });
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
    const reversed = [...items].reverse();
    const pageStale = !isPageCurrent(state);
    const currentId = state?.queueSummary?.current?.id || '';
    const historySnapshot = pageTarget('history');
    const canEditHistory = !!state?.capabilities?.editQueue;
    uburoomControls.reconcileList(list, reversed, {
      key: item => String(item.id),
      create(entry) {
        const row = node('article', null, undefined, 'queue-history-entry');
        const top = node('div', row, undefined, 'queue-entry-top');
        const status = node('span', top, undefined, 'queue-history-status queue-rank');
        const outcomeLabel = node('span', status, '', 'queue-outcome-label');
        const moves = node('div', top, undefined, 'queue-move-actions');
        const removeBtn = pageAction(
          moves,
          'Remove from history',
          'close',
          () => removeItem(entry.item.id, entry.refs.snapshot),
          false,
          false,
          'queue-action-remove',
        );
        const artRefs = createArt(row, () => entry.item);
        const info = node('div', row, undefined, 'queue-entry-info');
        const meta = node('span', info, '', 'queue-meta');
        const titleRefs = createTitle(info, 'queue-entry-title', () => entry.item);
        const actions = node('div', row, undefined, 'queue-entry-actions');
        node('span', actions, 'History', 'queue-entry-caption');
        const goBackBtn = pageAction(
          actions,
          'Restart from here',
          'player-track-prev',
          () => replayHistory(entry.item.id, true, true, entry.refs.snapshot),
          false,
          false,
          'queue-item-go-back',
        );
        const restartBtn = pageAction(
          actions,
          'Restart now',
          'rotate-clockwise',
          () => replayHistory(entry.item.id, false, false, entry.refs.snapshot),
          false,
          false,
          'queue-item-restart',
        );
        return {
          el: row,
          refs: {
            snapshot: historySnapshot,
            status,
            outcomeLabel,
            removeBtn,
            artRefs,
            titleRefs,
            meta,
            goBackBtn,
            restartBtn,
          },
        };
      },
      patch(entry) {
        const { el, item, refs } = entry;
        refs.snapshot = historySnapshot;
        const id = String(item.id);
        const rowStale = pageStale || (!!currentId && id === String(currentId));
        const outcome = item.outcome || 'interrupted';
        const label =
          item.uploadState === 'failed'
            ? 'Upload failed'
            : item.uploadState === 'interrupted'
              ? 'Upload interrupted'
              : outcome === 'completed'
                ? 'Completed'
                : outcome === 'skipped'
                  ? 'Skipped'
                  : 'Stopped';
        if (el.dataset.entryId !== id) el.dataset.entryId = id;
        if (el.dataset.stale !== String(rowStale)) el.dataset.stale = String(rowStale);
        el.classList.toggle('queue-entry-stale', rowStale);
        const statusClass = 'queue-history-status queue-rank outcome-' + outcome;
        if (refs.status.className !== statusClass) refs.status.className = statusClass;
        if (refs.status.title !== label) refs.status.title = label;
        const upperLabel = label.toUpperCase();
        if (refs.outcomeLabel.textContent !== upperLabel) refs.outcomeLabel.textContent = upperLabel;
        setPageActionState(refs.removeBtn, !canEditHistory, rowStale);
        patchArt(refs.artRefs, item);
        patchTitle(refs.titleRefs, item);
        const metaText =
          outcome === 'completed'
            ? formatTime(item.duration)
            : formatTime(item.position) + ' / ' + formatTime(item.duration);
        if (refs.meta.textContent !== metaText) refs.meta.textContent = metaText;
        setPageActionState(refs.goBackBtn, !canChoose || !!item.uploadState, rowStale);
        setPageActionState(refs.restartBtn, !canChoose || !!item.uploadState, rowStale);
      },
    });
  }

  // A push can reorder the list without moving the mouse. Keep the intended
  // occurrence in place, even when a different row is nearest the sticky header.
  let aimed;
  layout.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || event.buttons) return;
    const button = event.target.closest('button');
    const row = button?.closest('[data-entry-id]');
    aimed = row ? { button, row, x: event.clientX, y: event.clientY } : undefined;
  });
  const clearAim = () => {
    aimed = undefined;
  };
  layout.addEventListener('pointerleave', clearAim);
  layout.addEventListener('wheel', clearAim, { passive: true });
  layout.addEventListener('keydown', clearAim);
  layout.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse') clearAim();
  });
  layout.addEventListener(
    'click',
    event => {
      // The scroll range can run out, or the row itself can disappear.
      // Never turn an edit into Play now (or removal) at the same pixel.
      if (
        !aimed?.refreshed ||
        !event.detail ||
        Math.abs(event.clientX - aimed.x) > 1 ||
        Math.abs(event.clientY - aimed.y) > 1
      )
        return;
      const button = event.target.closest('button');
      if (button === aimed.button) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      uburoomPopover.show(button || layout, { text: 'Queue changed. Point to the action again.', state: 'error' });
    },
    true,
  );

  function renderTab() {
    rememberQueueFocus();
    const hovered = aimed && layout.contains(aimed.row) ? aimed.row : undefined;
    if (aimed) aimed.refreshed = true;
    const anchorRow = !centerPending && layout.clientWidth ? hovered || nearestEntry() : undefined;
    const anchorId = anchorRow?.dataset.entryId;
    const anchorTop = anchorRow?.getBoundingClientRect().top;
    renderUpcoming();
    renderHistory();
    if (isPageCurrent(getState())) bottom.style.minHeight = '';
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
      // New rows can be taller or shorter (an episode's show line), so the list's measure may change.
      if (layout.clientWidth) syncQueueViewportHeight();
      if (anchorId && anchorTop !== undefined) {
        const retained = entries().find(row => row.dataset.entryId === anchorId);
        if (retained) {
          const delta = retained.getBoundingClientRect().top - anchorTop;
          if (Math.abs(delta) > 1) layout.scrollTop += delta;
        }
      }
      updateStuck();
    }
    scheduleStuck();
    restoreQueueFocus();
  }

  // A queue page can arrive moments before the room push that carries its revision. Wait for
  // that push instead of asking for the whole room again; only a push that never comes needs a resync.
  const LANE_WAIT_MS = 2000;
  const laneWaiters = new Set();
  function laneCaughtUp() {
    const revision = getState()?.queueSummary?.queueRevision ?? 0;
    for (const waiter of [...laneWaiters]) if (revision >= waiter.revision) waiter.done(true);
  }
  function awaitLane(revision) {
    if ((getState()?.queueSummary?.queueRevision ?? 0) >= revision) return Promise.resolve(true);
    return new Promise(resolve => {
      const waiter = {
        revision,
        done: ok => {
          laneWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          resolve(ok);
        },
      };
      waiter.timer = setTimeout(() => waiter.done(false), LANE_WAIT_MS);
      laneWaiters.add(waiter);
    });
  }

  // After a queue command, pages read after it was sent are enough: the server pushes the room's
  // new queue revision too, and a newer revision is fetched through the normal check.
  let commandSentAt = -Infinity,
    readFrom = -Infinity,
    completedFrom = -Infinity;
  // These may load a video or read a whole series before they answer.
  const SLOW_ACTIONS = new Set(['bulk', 'playNow', 'playEntry', 'skipTo', 'remove', 'replay', 'goBack', 'undoEdit']);
  /**
   * Sends every queue and history edit. `acknowledged` runs as soon as the server answers, before
   * the lists are read again, and is the only place an edit gets to offer Undo.
   * @param {any} state the room the edit was made in
   * @param {{action: string} & Record<string, any>} args
   * @param {{history?: boolean, acknowledged?: (result: any, offer: (title: string, args: any, original?: any) => boolean) => void}} [options]
   */
  async function sendEdit(state, args, { history = false, acknowledged } = {}) {
    if (contactStale()) throw new Error('Wait for the room connection before editing.');
    const selection = queueSelection;
    commandSentAt = performance.now();
    const result = await request(
      history ? 'room.history.command' : 'room.queue.command',
      { roomId: state.id, args },
      SLOW_ACTIONS.has(args.action) ? { timeoutMs: 35000 } : {},
    );
    acknowledged?.(result, (title, undoArgs, original = state) =>
      offerUndo(title, original, selection, result?.queueRevision, undoArgs, args.entryId),
    );
    await fetchAfterCommand();
    return result;
  }
  function fetchAfterCommand() {
    if (completedFrom >= commandSentAt) return Promise.resolve();
    if (fetching && readFrom >= commandSentAt) return fetching;
    return fetchData(true);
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
        readFrom = performance.now();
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
          if (!(await awaitLane(qRes.queueRevision))) await changed();
          if (!stillSelected()) {
            refetchNeeded = true;
            continue;
          }
          if (
            !!qRes.mystery !== lineupHidden ||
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
          completedFrom = readFrom;
          lastFetchedRevision = qRes.queueRevision;
          lastFetchedRoomId = roomId;
          onQueuePage?.();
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

  // A queue or history command is answered only after the server has pushed the room's new state
  // to this tab, so a command needs no resync of its own; only a conflict (409) asks for one.
  async function add(item, trigger, { playNext = false } = {}) {
    const state = getState();
    if (!state?.id || !state.durable) throw new Error('Durable room required');
    return sendEdit(
      state,
      { action: 'add', item, expectedRevision: queueRevision(state), ...(playNext ? { playNext } : {}) },
      {
        acknowledged: (result, offer) => {
          const offered = offerAddition(offer, result, (playNext ? 'Playing next · ' : 'Added · ') + item.title);
          if (!offered && trigger) {
            uburoomPopover.show(trigger, { text: 'Added ' + (item.title || 'item') + ' to queue.', state: 'success' });
          }
        },
      },
    );
  }

  // Hosts may submit a file or a provider-specific batch outside the shared Media browser.
  function trackAddition() {
    const state = getState();
    const selection = queueSelection;
    return (result, title) =>
      state?.id &&
      offerAddition((label, args) => offerUndo(label, state, selection, result.queueRevision, args), result, title);
  }

  function offerAddition(offer, result, title) {
    if (result?.undoable) return offer(title, { action: 'undoEdit' });
    const entry = result?.added;
    if (!entry?.id || entry.state === 'current' || getState()?.queueSummary?.current?.id === entry.id) return false;
    return offer(title, { action: 'remove', entryId: entry.id, role: 'upcoming' });
  }

  async function playNow(item) {
    const state = getState();
    if (!state?.id || !state.durable) throw new Error('Durable room required');
    return sendEdit(state, { action: 'playNow', item, expectedRevision: queueRevision(state) });
  }

  async function addBulk(args) {
    const state = getState();
    if (!state?.id || !state.durable) throw new Error('Durable room required');
    let undoOffered = false;
    const result = await sendEdit(
      state,
      { action: 'bulk', ...args, expectedRevision: queueRevision(state) },
      {
        acknowledged: (result, offer) => {
          if (result?.undoable) undoOffered = offer('Added ' + result.addedCount + ' to queue', { action: 'undoEdit' });
        },
      },
    );
    return { ...result, undoOffered };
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

  async function playNext({ item, pageSnapshot }) {
    return moveItem(item, 0, pageSnapshot, 'Playing next');
  }

  async function moveItem(item, targetRank, target, label = 'Moved') {
    const { id: entryId, rank } = item;
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    try {
      return await sendEdit(
        resolved.state,
        { action: 'move', entryId, targetRank, expectedRevision: resolved.expectedRevision },
        {
          acknowledged: (result, offer) =>
            void offer(
              label + ' · ' + item.title,
              result.undoable ? { action: 'undoEdit' } : { action: 'move', entryId, targetRank: rank },
            ),
        },
      );
    } catch (err) {
      if (err?.status === 409 || /queue changed/i.test(err?.message || '')) {
        await changed();
        await fetchAfterCommand();
      }
      throw err;
    }
  }

  async function shuffleUpcoming() {
    const state = getState();
    if (!state?.id || !state.durable) throw new Error('Durable room required');
    await sendEdit(
      state,
      { action: 'shuffle', expectedRevision: queueRevision(state) },
      {
        acknowledged: (result, offer) => {
          if (result?.undoable) offer('Queue shuffled', { action: 'undoShuffle' });
        },
      },
    );
  }

  // The latest edit this viewer can still reverse. Its five seconds start when the server answers,
  // stop while an attempt is in flight, and start again if that attempt failed without changing
  // the queue. Anything that changes the queue, the room or the permission withdraws it.
  let undo;
  // Put Undo and Dismiss immediately after the edited control for this offer.
  // Leave the usual tab order intact for other rows and on leaving the toast.
  doc.addEventListener('keydown', event => {
    if (
      !undo ||
      undo.pending ||
      event.key !== 'Tab' ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      !undo.focusEntryId
    )
      return;
    const target = event.target;
    const toast = doc.querySelector('[data-toast="queue-undo"]');
    if (!toast || !toasts.enabled || doc.querySelector('dialog[open], :popover-open')) return;
    if (
      !event.shiftKey &&
      layout.contains(target) &&
      target.closest('[data-entry-id]')?.dataset.entryId === undo.focusEntryId &&
      !undo.visited
    ) {
      const action = toast.querySelector('.watch-toast-action');
      if (!action?.getClientRects().length) return;
      undo.origin = target;
      undo.visited = true;
      action.focus({ preventScroll: true });
      if (doc.activeElement === action) event.preventDefault();
    } else if (toast.contains(target) && undo.origin?.isConnected) {
      if (event.shiftKey && target.matches('.watch-toast-action')) {
        event.preventDefault();
        undo.visited = false;
        undo.origin.focus({ preventScroll: true });
      } else if (!event.shiftKey && target.matches('.watch-toast-dismiss')) {
        undo.origin.focus({ preventScroll: true });
      }
    }
  });
  doc.addEventListener('keydown', event => {
    if (
      !undo ||
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.altKey ||
      event.shiftKey ||
      event.ctrlKey === event.metaKey ||
      event.key?.toLowerCase() !== 'z' ||
      event.target.isContentEditable ||
      event.target.closest?.('input, textarea, select, [role="textbox"], [role="menu"]') ||
      doc.querySelector('dialog[open], :popover-open')
    )
      return;
    event.preventDefault();
    void undoQueueAction(undo);
  });

  function forgetUndo() {
    clearTimeout(undo?.timer);
    undo = undefined;
  }
  function dismissUndo() {
    forgetUndo();
    toasts.dismiss('queue-undo');
  }
  function canUndo(saved) {
    const state = getState();
    return (
      saved.selection === queueSelection &&
      state?.id === saved.roomId &&
      state.epoch === saved.epoch &&
      state.queueSummary?.queueRevision === saved.revision &&
      !!state.capabilities?.editQueue
    );
  }
  async function undoQueueAction(saved, fromToast = false) {
    if (undo !== saved || saved.pending) return;
    if (!canUndo(saved)) return dismissUndo();
    saved.pending = true;
    clearTimeout(saved.timer);
    toasts.dismiss('queue-undo');
    let acknowledged = false;
    try {
      await sendEdit(
        getState(),
        { ...saved.args, expectedRevision: saved.revision },
        {
          acknowledged: () => {
            acknowledged = true;
            if (undo === saved) forgetUndo();
          },
        },
      );
      // The timed Undo button disappears on activation. Return to the restored
      // occurrence unless focus has already moved elsewhere.
      if (
        fromToast &&
        saved.selection === queueSelection &&
        (doc.activeElement === doc.body || doc.activeElement?.closest('[data-toast="queue-undo"]'))
      ) {
        const row = entries().find(el => el.dataset.entryId === saved.focusEntryId);
        if (row && layout.clientWidth) {
          highlightQueueEntry(row);
          revealRow(row);
        } else if (layout.clientWidth) layout.focus({ preventScroll: true });
      }
    } catch (error) {
      if (saved.selection === queueSelection) fail(error.message);
      if (acknowledged || undo !== saved) return;
      // The server refused it for good, or the queue has moved on. Otherwise nothing changed.
      if ([403, 404, 409].includes(error.status) || !canUndo(saved)) forgetUndo();
      else showUndo(saved);
    }
  }
  async function removeItem(entryId, target) {
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    const history = resolved.role === 'history';
    const item = (history ? currentHistory : currentQueue).items.find(entry => entry.id === entryId);
    await sendEdit(
      resolved.state,
      {
        action: 'remove',
        entryId,
        expectedRevision: resolved.expectedRevision,
        ...(resolved.role ? { role: resolved.role } : {}),
      },
      {
        acknowledged: (result, offer) => {
          if (item && result?.undoable)
            offer('Removed ' + item.title, history ? { action: 'undoEdit' } : { action: 'undoRemove', entryId });
        },
      },
    );
  }

  function offerUndo(title, original, selection, revision, args, focusEntryId) {
    const saved = { title, args, selection, roomId: original.id, epoch: original.epoch, revision, focusEntryId };
    return Number.isSafeInteger(revision) && canUndo(saved) && showUndo(saved);
  }

  function showUndo(saved) {
    // Keyboard Undo has its own lifetime, even when the bell is muted mid-offer.
    forgetUndo();
    saved.pending = false;
    undo = saved;
    let remaining = QUEUE_UNDO_MS;
    let started = performance.now();
    const limit = started + QUEUE_UNDO_RETENTION_MS - QUEUE_UNDO_MS;
    const hold = active => {
      if (undo !== saved || saved.pending) return;
      const now = performance.now();
      if (started !== undefined) remaining -= now - started;
      started = active ? undefined : now;
      clearTimeout(saved.timer);
      saved.timer = setTimeout(dismissUndo, active ? limit - now : Math.min(limit - now, remaining));
    };
    hold(false);
    // Let the caller show its usual anchored feedback when no toast is visible.
    if (!toasts.enabled) return false;
    toasts.show('queue-undo', {
      title: saved.title,
      hint: /Mac|iPhone|iPad/.test(navigator.platform) ? 'Undo with ⌘ + Z' : 'Undo with Ctrl + Z',
      countdownMs: QUEUE_UNDO_MS,
      onHold: hold,
      onClose: () => hold(false),
      action: { label: 'Undo', run: () => void undoQueueAction(saved, true) },
      onDismiss: () => {
        if (undo === saved) {
          if (saved.origin?.isConnected && doc.activeElement?.closest('[data-toast="queue-undo"]'))
            saved.origin.focus({ preventScroll: true });
          forgetUndo();
        }
      },
    });
    return true;
  }

  async function removeCurrent(target, entryId) {
    const state = requireNowPlaying(target);
    if (!entryId || !state.capabilities?.editQueue || !state.capabilities?.chooseMedia) return;
    // Preserve the revision from the same snapshot that confirmed this exact occurrence.
    // The server can then reject a concurrent transition instead of removing a history item.
    const expectedRevision = state.queueSummary.queueRevision;
    if (!Number.isInteger(expectedRevision)) throw new Error('Wait for the queue to refresh before removing.');
    await sendEdit(
      state,
      { action: 'remove', entryId, role: 'current', advance: false, expectedRevision },
      {
        acknowledged: (result, offer) => {
          // Unloading changes the playback epoch. Only arm Undo on the new, empty stage.
          const after = getState();
          if (result?.undoable && after?.id === state.id && !after.mediaId && !after.queueSummary?.current)
            offer('Removed current video', { action: 'undoEdit' }, after);
        },
      },
    );
  }

  async function confirmClear(trigger, history) {
    const state = getState();
    const page = history ? currentHistory : currentQueue;
    if (busy || !state?.capabilities?.editQueue || !isPageCurrent(state) || !page.items.length) return;
    const selection = queueSelection;
    const expectedRevision = lastFetchedRevision;
    const count = page.total;
    const title = history
      ? lineupHidden
        ? 'Clear all room history?'
        : 'Clear ' + count + (count === 1 ? ' history entry?' : ' history entries?')
      : 'Clear ' + count + (count === 1 ? ' upcoming video?' : ' upcoming videos?');
    const message = history
      ? 'This clears playback history for everyone in the room.'
      : 'This clears the queue for everyone in the room.';
    if (
      !(await popups.confirm(message, {
        title,
        destructive: true,
        confirmLabel: history ? 'Clear history' : 'Clear queue',
      }))
    )
      return;
    if (selection !== queueSelection || getState()?.id !== state.id) return;
    busy = true;
    try {
      // Never clear a newer lineup than the one the editor confirmed.
      if (!isPageCurrent(getState()) || expectedRevision !== lastFetchedRevision)
        throw new Error('The queue changed. Review it and try again.');
      await sendEdit(
        state,
        { action: 'clear', expectedRevision },
        {
          history,
          acknowledged: (result, offer) => {
            if (result?.undoable) offer(history ? 'History cleared' : 'Queue cleared', { action: 'undoEdit' });
          },
        },
      );
    } catch (error) {
      if (selection === queueSelection) uburoomPopover.show(trigger, { text: error.message, state: 'error' });
    } finally {
      busy = false;
    }
  }

  async function playEntry(entryId, skipPrevious = false, target) {
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    await sendEdit(resolved.state, {
      action: skipPrevious ? 'skipTo' : 'playEntry',
      entryId,
      skipPrevious,
      expectedRevision: resolved.expectedRevision,
    });
  }

  async function replayHistory(entryId, resume, restore = false, target) {
    const resolved = requirePageTarget(target, entryId);
    if (!resolved) {
      void fetchData(true);
      return;
    }
    await sendEdit(
      resolved.state,
      { action: restore ? 'goBack' : 'replay', entryId, resume, expectedRevision: resolved.expectedRevision },
      { history: true },
    );
  }

  // Suggestions go through the room's command engine like every other playback change.
  async function suggestionCommand(action, suggestionId, extra = {}) {
    const added = action === 'accept' && trackAddition();
    const result = await execute({ action: 'queue.suggestion.' + action, args: { suggestionId, ...extra } });
    if (added) added(result, 'Added suggestion to queue');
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
    const key = JSON.stringify([
      state?.id,
      state?.capabilities,
      suggestions,
      suggestionsExpanded,
      artworkGeneration,
      contactStale(),
    ]);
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
    suggestionsPollBtn.disabled = contactStale();
    const capabilities = contactStale() ? {} : state?.capabilities || {};
    uburoomControls.reconcileList(suggestionsList, suggestionsExpanded ? suggestions : [], {
      key: entry => String(entry.id),
      create(entry) {
        const row = node('article', null, undefined, 'queue-entry queue-entry-suggestion');
        const top = node('div', row, undefined, 'queue-entry-top');
        const supportersEl = node('span', top, '', 'queue-suggestion-supporters');
        const moves = node('div', top, undefined, 'queue-move-actions');
        const agreeBtn = action(
          moves,
          'Agree with suggestion',
          'bulb',
          () => suggestionCommand('agree', entry.item.id, { agree: !entry.item.agreed }),
          false,
          'queue-suggestion-agree',
        );
        const agreeCount = node('span', agreeBtn, '', 'queue-suggestion-count');
        const dismissBtn = action(
          moves,
          'Dismiss suggestion',
          'close',
          () => suggestionCommand('dismiss', entry.item.id),
          false,
          'queue-action-remove',
        );
        const artRefs = createArt(row, () => entry.item.item || {});
        const info = node('div', row, undefined, 'queue-entry-info');
        const meta = node('span', info, '', 'queue-meta');
        const titleRefs = createTitle(info, 'queue-entry-title', () => entry.item.item || {});
        const actions = node('div', row, undefined, 'queue-entry-actions');
        node('span', actions, 'Suggestion', 'queue-entry-caption');
        const acceptBtn = action(
          actions,
          'Add to queue',
          'queue',
          () => suggestionCommand('accept', entry.item.id),
          false,
          'queue-action-pin',
        );
        const playBtn = action(
          actions,
          'Play now',
          'play',
          () => suggestionCommand('playNow', entry.item.id),
          false,
          'queue-action-play',
        );
        return {
          el: row,
          refs: { supportersEl, agreeBtn, agreeCount, dismissBtn, artRefs, titleRefs, meta, acceptBtn, playBtn },
        };
      },
      patch(entry) {
        const { el, refs } = entry;
        const suggestion = entry.item;
        const item = suggestion.item || {};
        if (el.dataset.suggestionId !== String(suggestion.id)) el.dataset.suggestionId = String(suggestion.id);
        const supText = supportersText(suggestion.supporters);
        if (refs.supportersEl.textContent !== supText) refs.supportersEl.textContent = supText;
        const count = suggestion.supporters.length;
        const agreeLabel = suggestion.agreed
          ? count === 1
            ? 'Withdraw suggestion'
            : 'Stop agreeing'
          : 'Agree with suggestion';
        const fullAgreeLabel = agreeLabel + ' (' + count + (count === 1 ? ' agrees)' : ' agree)');
        refs.agreeBtn.disabled = !capabilities.suggestMedia;
        if (refs.agreeBtn.title !== agreeLabel) refs.agreeBtn.title = agreeLabel;
        if (refs.agreeBtn.getAttribute('aria-pressed') !== String(!!suggestion.agreed)) {
          refs.agreeBtn.setAttribute('aria-pressed', String(!!suggestion.agreed));
        }
        if (refs.agreeBtn.getAttribute('aria-label') !== fullAgreeLabel) {
          refs.agreeBtn.setAttribute('aria-label', fullAgreeLabel);
        }
        if (refs.agreeCount.textContent !== String(count)) refs.agreeCount.textContent = String(count);
        refs.dismissBtn.disabled = !capabilities.addQueue;
        patchArt(refs.artRefs, item);
        patchTitle(refs.titleRefs, item);
        const durText = formatTime(item.duration);
        if (refs.meta.textContent !== durText) refs.meta.textContent = durText;
        refs.acceptBtn.disabled = !capabilities.addQueue;
        refs.playBtn.disabled = !capabilities.chooseMedia;
      },
    });
    updateViewsVisibility();
    if (hadRows !== !suggestionsView.hidden) scheduleStuck();
  }

  function render(queueSummary) {
    laneCaughtUp();
    const state = getState();
    const panel = doc.getElementById('queue-panel');
    if (!panel) return;
    const visible = !state || !!state?.durable;
    const roomId = state?.durable ? state.id : null;
    const opening = roomId !== lastFetchedRoomId;
    // Only viewers whose pages are redacted get a Mystery summary, even at zero
    // hidden titles. Curator changes and Mystery toggles leave queueRevision alone.
    const hidden = !!queueSummary?.mystery;
    const selectionChanged = opening || hidden !== lineupHidden;
    if (
      undo &&
      (selectionChanged ||
        state?.epoch !== undo.epoch ||
        !state?.capabilities?.editQueue ||
        queueSummary?.queueRevision !== undo.revision)
    )
      dismissUndo();
    // On a short desktop the queue is pinned by its bottom edge. Hiding stale
    // estimates and actions must not move the rows while a new page is in flight.
    if (selectionChanged || isPageCurrent(state) || !visible) bottom.style.minHeight = '';
    else if (!bottom.style.minHeight && bottom.offsetHeight) bottom.style.minHeight = bottom.offsetHeight + 'px';
    if (selectionChanged) {
      startup.cancel('queue');
      lineupHidden = hidden;
      queueSelection++;
      failedRevision = null;
      fetchErrorMessage = '';
      fetchRetrying = false;
      retryHadFocus = false;
    }
    panel.hidden = !visible;
    renderAutoplay();
    if (!visible) {
      if (jump) jump.hidden = true;
      if (lastFetchedRoomId) {
        clearArtwork();
        lastFetchedRoomId = null;
        lastFetchedRevision = -1;
      }
      if (bulkDialog.open) bulkDialog.close();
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

    if (selectionChanged) {
      currentQueue = { items: [], total: 0, queueRevision: 0 };
      currentHistory = { items: [], total: 0 };
      if (opening) {
        currentKey = '';
        centerPending = centerAfterFetch = true;
      }
      clearArtwork();
      lastFetchedRoomId = state.id;
      lastFetchedRevision = -1;
      renderTab();
    }
    if (lastFetchedRevision < 0 || lastFetchedRevision === queueSummary?.queueRevision) updateUpcomingTimes();
    else {
      finish.hidden = true;
      hideFinish();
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
    updateViewsVisibility();
    if (queueSummary) {
      if (queueSummary.queueRevision > lastFetchedRevision || state.id !== lastFetchedRoomId) {
        const pages = fetchData();
        if (opening && (queueSummary.pendingCount || queueSummary.historyCount)) startup.queueRead(host, pages);
      }
    }
  }

  if (fileDrop) {
    const overlay = node('div', null, undefined, 'room-upload-screen-drop');
    overlay.setAttribute('aria-hidden', 'true');
    const card = node('div', overlay, undefined, 'room-upload-screen-drop-card');
    card.append(uburoomIcons.icon(doc, 'upload'), 'Drop one video file');
    bindFileDrop(doc, {
      enabled() {
        return !doc.querySelector('dialog[open]') && canDropVideo(getState());
      },
      showDrop(active) {
        if (active) (doc.fullscreenElement || doc.body).append(overlay);
        else overlay.remove();
      },
      onFiles(files) {
        const error = videoDropError(files, fileDrop.accept);
        if (error) return fail(error);
        void fileDrop.openDraft(files[0]);
      },
    });
  }

  function setUploadProgress(transfer) {
    const active = Boolean(transfer?.active);
    uploadOpen.classList.toggle('is-uploading', active);
    if (active) {
      const compact = transfer.indeterminate ? '…' : `${transfer.percent ?? 0}%`;
      const detail = transfer.phase ? `${transfer.phase} (${compact})` : `Uploading (${compact})`;
      uburoomControls.content(uploadOpen, { label: compact, icon: 'upload', iconOnly: false });
      uploadOpen.title = detail;
      uploadOpen.setAttribute('aria-label', detail);
    } else {
      uburoomControls.content(uploadOpen, { label: 'Add a file to this room', icon: 'upload', iconOnly: true });
      uploadOpen.title = 'Add a file to this room';
      uploadOpen.setAttribute('aria-label', 'Add a file to this room');
    }
  }

  let rememberedPosition;
  return {
    setUploadProgress,
    updatePosition,
    updateCountdown,
    rememberPosition() {
      if (layout.clientWidth) rememberedPosition = queuePosition();
    },
    restorePosition() {
      const saved = rememberedPosition;
      if (saved && layout.clientWidth) {
        rememberedPosition = undefined;
        requestAnimationFrame(() => restoreQueuePosition(saved));
      }
    },
    render,
    upcomingPage,
    showQueueEntry,
    moveQueueEntryNext,
    trackAddition,
    add,
    playNow,
    bulk,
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
