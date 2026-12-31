import * as uburoomControls from './watch-controls.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { videoDropError } from './watch-file-drop.js';
import { ACCEPT } from './upload-client.js';
import { mediaIdentity } from '../shared/room-protocol.mjs';
import { libraryProgress, libraryProgressKey } from '../shared/library-progress.mjs';
import { pictureLoader } from './watch-library-pictures.js';
import { libraryChoices } from './watch-library-choices.js';
import { combineSections, DOWNLOADS_CARD, homeCards, libraryKey, SYNC_CARD } from '../shared/library-cards.mjs';
import { libraryScroll } from './watch-library-scroll.js';
import { libraryDetails } from './watch-library-details.js';
import { libraryShelves } from './watch-library-shelves.js';

/* One safe-DOM library browser for the website, fullscreen drawer and Activity. */

function mount(
  host,
  {
    request,
    artwork,
    load,
    close,
    getPlayer,
    getQueuePage,
    lookupQueueRank,
    showQueueEntry,
    moveQueueEntryNext,
    addToQueue,
    addBulkToQueue,
    suggestMedia,
    agreeSuggestion,
    initialLibrary,
    startup,
    initialShelves,
    initialAccount,
    syncRoomLocation,
    isAdmin = () => false,
    fetchUploadTargets,
    fetchUploadIntake,
    openLibraryUpload,
    openUploadsDialog,
    openUploadsWithDraft,
    deleteLibraryItem,
    promoteRoomUpload,
    canDownload = () => false,
    hasDownload = () => false,
    downloadStatus = () => undefined,
    openDownload,
    downloadsStatus = () => ({ shown: false, active: 0, ready: 0 }),
    openDownloads,
    playOffline,
    scheduleItem,
    canSchedule = () => false,
    night,
  },
) {
  const doc = host.ownerDocument;
  host.replaceChildren();
  function node(tag, parent, text, className) {
    const n = doc.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (className) n.className = className;
    parent?.append(n);
    return n;
  }
  function button(parent, label, symbol, className = 'library-key') {
    const b = node('button', parent, undefined, className);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.title = label;
    if (symbol) b.append(uburoomIcons.icon(doc, symbol));
    return b;
  }
  function option(select, value, label) {
    const n = node('option', select, label);
    n.value = value;
  }
  function select(parent, label) {
    const s = node('select', parent);
    s.setAttribute('aria-label', label);
    return s;
  }
  const header =
    doc.getElementById('library-header') || host.closest('#library-panel')?.querySelector('.library-header');
  const controls = uburoomControls;
  header?.classList.add('watch-panel-header');
  header?.querySelector('h2')?.classList.add('watch-panel-heading');
  const headerLeft = doc.getElementById('library-header-left') || header?.querySelector('.library-header-left');
  const headerRight = doc.getElementById('library-header-right') || header?.querySelector('.library-header-right');
  const topWrap = headerRight?.querySelector('.library-top');
  if (topWrap) controls.content(topWrap.querySelector('button'), { label: 'Back to top', icon: 'arrow-bar-to-up' });
  const navParent = headerLeft || host;
  navParent.querySelector('.library-navigation-history')?.remove();
  const historyGroup = node(
    'div',
    navParent,
    undefined,
    'library-navigation-history watch-control-group watch-header-actions',
  );
  historyGroup.setAttribute('role', 'group');
  historyGroup.setAttribute('aria-label', 'Navigation');
  const previous = button(historyGroup, 'Back', 'left', 'library-key');
  previous.id = 'library-back';
  const next = button(historyGroup, 'Forward', 'right', 'library-key');
  next.id = 'library-forward';
  const home = button(historyGroup, 'Libraries home', 'home', 'library-key');
  home.id = 'library-home';
  for (const [control, label, icon] of [
    [previous, 'Back', 'left'],
    [next, 'Forward', 'right'],
    [home, 'Libraries home', 'home'],
  ]) {
    controls.content(control, { label, icon, iconOnly: true });
    control.classList.add('watch-control-solid-disabled');
  }
  const choices = libraryChoices({
    doc,
    parent: historyGroup,
    menuParent: header || host,
    header,
    headerRight,
    fitSearch,
    node,
    button,
    onChoose: library =>
      library.source === 'downloads' ? openDownloads?.() : void chooseLibrary(library, screen?.tab),
  });
  const tools = node('div', host, undefined, 'library-tools');
  const row = node('div', tools, undefined, 'library-toolbar watch-toolbar');
  const searchField = node('div', row, undefined, 'search-field');
  searchField.append(uburoomIcons.icon(doc, 'search'));
  const search = node('input', searchField);
  search.type = 'search';
  search.id = 'search';
  search.placeholder = 'Search this library';
  search.setAttribute('aria-label', 'Search this library');
  search.setAttribute('aria-keyshortcuts', '/');
  search.maxLength = 200;
  node('kbd', searchField, '/').setAttribute('aria-hidden', 'true');
  doc.addEventListener('keydown', event => {
    if (
      event.key !== '/' ||
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.target.isContentEditable ||
      event.target.closest?.('input, textarea, select, [role="textbox"], [role="menu"]') ||
      doc.querySelector('dialog[open], :popover-open') ||
      row.hidden ||
      search.readOnly ||
      search.disabled ||
      search.closest('[inert]')
    )
      return;
    // Both hosts put Media behind a tab on narrower screens. File rooms have no Media tab.
    if (host.closest('.section-tab-inactive')) {
      const tab = doc.getElementById('section-tab-media');
      if (!tab?.getClientRects().length || tab.disabled) return;
      tab.click();
    }
    if (!search.getClientRects().length) return;
    event.preventDefault();
    search.focus();
    search.select();
  });
  const toolControls = node('div', row, undefined, 'tool-controls watch-control-group');
  function fitSearch() {
    if (!headerLeft) return;
    // The navigation is non-shrinking unless reduced to a single More button.
    const inline =
      !row.hidden &&
      doc.body.dataset.layout !== 'phone' &&
      !historyGroup.querySelector('.library-more:not([hidden])') &&
      headerLeft.getBoundingClientRect().right - historyGroup.getBoundingClientRect().right >= 240;
    const parent = inline ? headerLeft : row;
    if (searchField.parentElement === parent) return;
    const before = inline ? null : toolControls;
    if (parent.moveBefore && searchField.isConnected) parent.moveBefore(searchField, before);
    else {
      const focused = doc.activeElement === search;
      parent.insertBefore(searchField, before);
      if (focused) search.focus({ preventScroll: true });
    }
  }
  const sortWrap = node('div', toolControls, undefined, 'sort-wrap');
  const sort = select(sortWrap, 'Sort library');
  sort.id = 'library-sort';
  sortWrap.append(uburoomIcons.icon(doc, 'chevron'));
  const direction = button(toolControls, 'Ascending', 'sort', 'library-key library-direction');
  direction.id = 'library-direction';
  direction.classList.add('library-direction');
  controls.content(direction, { label: 'Ascending', icon: 'sort', iconOnly: true });
  direction.classList.add('watch-control-solid-disabled');
  const filterHolder = node('div', toolControls, undefined, 'filter-holder');
  const filterButton = button(
    filterHolder,
    'Filters',
    'filter',
    'library-key watch-control watch-control-responsive watch-control-solid-disabled',
  );
  filterButton.id = 'library-filters-toggle';
  filterButton.classList.add('library-filters-toggle');
  filterButton.append(node('span', null, 'Filters', 'filter-label watch-control-label'));
  filterButton.setAttribute('aria-expanded', 'false');
  filterButton.setAttribute('aria-controls', 'library-filters');
  // Upload acts on the library being browsed, so it sits with Sort and Filters.
  const scopeActions = node('div', toolControls, undefined, 'library-scope-actions');
  scopeActions.hidden = true;
  const views = node('div', toolControls, undefined, 'library-views view-switch watch-segmented watch-segmented-view');
  views.setAttribute('role', 'group');
  views.setAttribute('aria-label', 'Library view');
  const viewButtons = ['cards', 'list', 'posters'].map(view => {
    const b = button(
      views,
      view[0].toUpperCase() + view.slice(1),
      'library' + view[0].toUpperCase() + view.slice(1),
      'library-key group-button',
    );
    b.dataset.view = view;
    b.append(node('span', null, view[0].toUpperCase() + view.slice(1)));
    return b;
  });
  controls.segmented(views);
  const filters = node('div', tools, undefined, 'library-filters');
  filters.id = 'library-filters';
  filters.hidden = true;
  const genreLabel = node('label', filters, 'Genre');
  const genre = select(genreLabel, 'Genre');
  const yearLabel = node('label', filters, 'Year');
  const year = select(yearLabel, 'Year');
  const filterStatus = node('span', filters, undefined, 'hint');
  const chips = node('div', tools, undefined, 'library-filter-chips');
  const overview = node('div', host, undefined, 'library-overview');
  overview.hidden = true;
  const linkBar = node('div', host, undefined, 'library-link-bar');
  linkBar.hidden = true;
  const linkHead = node('div', linkBar, undefined, 'library-link-head');
  const linkStatus = node('p', linkHead, '', 'hint library-link-status');
  linkStatus.setAttribute('role', 'status');
  linkStatus.setAttribute('aria-live', 'polite');
  const linkClear = button(linkHead, 'Dismiss preview', 'close', 'quiet library-link-clear');
  linkClear.hidden = true;
  const linkResults = node('div', linkBar, undefined, 'library-link-results');
  const results = node('div', host, undefined, 'library');
  results.id = 'library';
  const footer = node('div', host, undefined, 'library-footer');
  const note = node('p', footer, '', 'hint');
  note.id = 'library-note';
  note.setAttribute('role', 'status');
  note.setAttribute('aria-live', 'polite');
  const retry = button(footer, 'Retry', 'refresh');
  retry.append(node('span', null, 'Retry'));
  retry.hidden = true;
  controls.content(retry, { label: 'Retry', icon: 'refresh' });
  const sentinel = node('div', host, undefined, 'library-sentinel');
  sentinel.setAttribute('aria-hidden', 'true');
  sentinel.hidden = true;
  const count = node('p', host, '', 'library-count visually-hidden');
  count.setAttribute('role', 'status');
  count.setAttribute('aria-live', 'polite');
  const landing = node('div', host, undefined, 'library-landing');
  landing.hidden = true;
  linkBar.before(landing);
  tools.hidden = true;
  row.hidden = true;
  chips.hidden = true;
  count.hidden = true;
  results.hidden = true;
  const navigationControls = [home, search, sort, filterButton, ...viewButtons];
  const scroll = libraryScroll({
    doc,
    host,
    header,
    tools,
    filters,
    results,
    ends: [footer, landing, sentinel],
    onScrolledChange: () => choices.fit(),
  });
  let toolsScreen;
  let catalog,
    room,
    roomRead,
    roomData,
    roomReadAt = 0,
    roomChecked = new Set(),
    roomProgressRows = new Map(),
    progressFor = libraryProgress(),
    generation = 0,
    controller,
    detailController,
    linkController,
    linkResolveVersion = 0,
    catalogController,
    timer,
    busy = false,
    // The server can't be reached: the saved catalog shows, and what needs the server says so.
    offline = false,
    playing;
  let sections = [],
    trail = [],
    screen,
    filterSection,
    facetRead,
    facetFailed = false,
    requestVersion = 0,
    errorAction,
    testVideo = false;
  let visits = [],
    visitIndex = 0,
    historyEpoch,
    historyMoving = false;
  const homes = new Map(),
    availabilityReads = new Set();
  let view = 'cards';
  try {
    const saved = localStorage.getItem('uburoom-library-view');
    if (['cards', 'list', 'posters'].includes(saved)) view = saved;
  } catch {}
  const demoItem = {
    id: 'demo',
    type: 'demo',
    title: 'uburoom synchronization test',
    duration: 60,
    summary: 'A short picture and sound sample for checking shared playback.',
  };
  function context(library, tab = 'library') {
    return {
      library,
      section: library?.id,
      server: library?.serverId,
      tab,
      title: library?.title || 'Test video',
      kind: 'library',
      q: '',
      genre: '',
      year: '',
      sort: 'title',
      order: 'asc',
      seed: newSeed(),
      items: [],
      total: null,
      nextOffset: null,
      scroll: 0,
    };
  }
  function homeContext() {
    return { ...context(), title: 'Libraries', kind: 'home' };
  }
  // Browser history holds only opaque indices. Private catalog data remains in
  // account-scoped memory, and is discarded when catalog eligibility changes.
  function historyState(index = visitIndex) {
    return { ...history.state, uburoomLibrary: { epoch: historyEpoch, index } };
  }
  function saveVisit() {
    if (screen) visits[visitIndex] = { screen, trail: [...trail] };
  }
  function beginHistory() {
    historyEpoch = newSeed();
    visits = [];
    visitIndex = 0;
    historyMoving = false;
    history.scrollRestoration = 'manual';
    // A root guard keeps an ordinary mouse/browser Back at Home on /watch.
    history.replaceState(historyState(-1), '');
    history.pushState(historyState(0), '');
    saveVisit();
  }
  function pushVisit() {
    visits = visits.slice(0, visitIndex + 1);
    visitIndex++;
    saveVisit();
    history.pushState(historyState(), '');
  }
  function cancelAvailability() {
    for (const read of availabilityReads) read.abort();
    availabilityReads.clear();
  }
  function cancelReads() {
    cancelAvailability();
    clearTimeout(timer);
    controller?.abort();
    detailController?.abort();
    requestVersion++;
    resetStatus();
  }
  function saveHome() {
    const root = [...trail, screen].find(x => x?.kind === 'library');
    if (root?.library) homes.set(JSON.stringify([libraryKey(root.library), root.tab]), root);
  }
  function prepareNavigation() {
    rememberScroll();
    saveVisit();
    saveHome();
    cancelReads();
    scroll.reserveHeight();
  }
  function goHistory(delta) {
    if (historyMoving || !catalog || visitIndex + delta < 0 || visitIndex + delta >= visits.length) return;
    historyMoving = true;
    history.go(delta);
  }
  window.addEventListener('popstate', event => {
    const entry = event.state?.uburoomLibrary;
    if (!historyEpoch) return;
    syncRoomLocation();
    if (entry?.epoch === historyEpoch && entry.index === -1) {
      history.go(1);
      return;
    }
    if (entry?.epoch !== historyEpoch || !visits[entry.index]) {
      history.replaceState(historyState(), '');
      historyMoving = false;
      return;
    }
    rememberScroll();
    saveVisit();
    saveHome();
    cancelReads();
    visitIndex = entry.index;
    ({ screen, trail } = visits[visitIndex]);
    historyMoving = false;
    if (!catalog || !screen) return;
    restoreScreen();
    if (screen.library !== filterSection) void fetchFacets(screen.library);
    if (refreshAfterPop) {
      refreshAfterPop = false;
      if (screen.kind === 'library') void loadPage(false);
      else if (screen.kind === 'home') loadShelves();
    }
  });
  function goHome() {
    if (!catalog || (screen.kind === 'home' && !screen.q)) return;
    prepareNavigation();
    screen = homeContext();
    trail = [];
    pushVisit();
    renderResults();
    scroll.position();
  }
  function newSeed() {
    return crypto.randomUUID().replace(/-/g, '');
  }
  function clearResults() {
    results.replaceChildren();
  }
  const layoutObserver = new ResizeObserver(entries => {
    const updates = [];
    for (const { target } of entries) {
      if (target === host) {
        // Match the Cards/Posters grid, including its two-column phone layout.
        const width = host.getBoundingClientRect().width;
        if (!width) continue;
        const gap = width <= 440 ? 12 : 14,
          columns = width <= 440 ? 2 : Math.max(1, Math.floor((width + gap) / (160 + gap)));
        updates.push([host, '--library-poster-width', (width - gap * (columns - 1)) / columns + 'px']);
      }
      if (target === header) updates.push([header.parentElement, '--media-header-height', header.offsetHeight + 'px']);
    }
    // Batch writes after measurements so loaded rows do not each force layout.
    for (const [target, property, value] of updates)
      if (target.style.getPropertyValue(property) !== value) target.style.setProperty(property, value);
    // Return search to the toolbar before paint when the header becomes a phone layout.
    if (entries.some(entry => entry.target === header)) choices.fit();
  });
  layoutObserver.observe(host);
  if (header) layoutObserver.observe(header);
  function measureHeader() {
    if (header) header.parentElement.style.setProperty('--media-header-height', header.offsetHeight + 'px');
  }
  function rememberScroll() {
    if (screen) {
      screen.scroll = scroll.scrollElement().scrollTop;
      screen.anchor = scroll.captureAnchor();
    }
  }
  function restoreScroll(value) {
    const current = screen,
      version = generation;
    requestAnimationFrame(() => {
      if (catalog && screen === current && generation === version) scroll.scrollElement().scrollTop = value;
    });
  }
  const pageObserver = new IntersectionObserver(
    entries => {
      if (
        entries.some(x => x.isIntersecting) &&
        catalog &&
        screen?.kind !== 'details' &&
        (screen?.kind !== 'home' || !!screen?.q) &&
        (screen?.nextOffset != null || screen?.continuation) &&
        !screen.loading &&
        !screen.pageError
      )
        void loadPage(true);
    },
    { rootMargin: '320px 0px' },
  );
  function watchNextPage() {
    pageObserver.unobserve(sentinel);
    sentinel.hidden =
      !screen ||
      screen.kind === 'details' ||
      (screen.kind === 'home' && !screen.q) ||
      (screen.nextOffset == null && !screen.continuation);
    if (!sentinel.hidden && !screen.loading && !screen.pageError) pageObserver.observe(sentinel);
  }
  // Catalog reads use the account; the server applies a guest's room grant automatically.
  // A page opened from outside a library (an episode from the queue, then its show) names its item's server.
  const scoped = (query = {}) => {
    const server = screen?.server;
    return { ...(server ? { server } : {}), ...query };
  };
  function playable(item) {
    return ['movie', 'episode', 'demo'].includes(item.type);
  }
  function identity(item) {
    return item.title + (item.edition ? ' · ' + item.edition : '');
  }
  function runtime(seconds) {
    if (seconds > 0 && seconds < 60) return Math.max(1, Math.floor(seconds)) + 's';
    const minutes = Math.round(seconds / 60);
    return minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm' : minutes + 'm';
  }
  function metadata(item) {
    if (item.type === 'collection') return (item.count || item.episodeCount || 0) + ' items';
    if (item.type === 'season') {
      const episodes = item.episodeCount || item.count || 0;
      return episodes + (episodes === 1 ? ' episode' : ' episodes');
    }
    return [
      item.type === 'episode'
        ? Number.isInteger(item.index)
          ? 'Episode ' + item.index
          : ''
        : item.endYear && item.endYear !== item.year
          ? item.year + '–' + item.endYear
          : item.year,
      item.type === 'show'
        ? item.count
          ? item.count + (item.count === 1 ? ' season' : ' seasons')
          : ''
        : item.duration
          ? runtime(item.duration)
          : '',
      item.edition,
      !screen?.section && item.sectionTitle
        ? item.serverName && new Set(sections.map(s => s.serverId)).size > 1
          ? item.sectionTitle + ' (' + item.serverName + ')'
          : item.sectionTitle
        : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  const pictures = pictureLoader({
    doc,
    serverFor: item => item.serverId || screen?.server,
    fetchArt: (server, item, kind, type, signal) => {
      const params = new URLSearchParams({ ...(server ? { server } : {}), item, kind, type });
      return artwork('/api/watch/library/art?' + params, signal);
    },
  });
  const { prefetch: prefetchArt, picture } = pictures;
  const artItems = new WeakMap(),
    resumeItems = new WeakMap();
  function patchProgress(box, item, position) {
    let track = box.querySelector('.library-progress');
    if (position > 0 && item.duration > 0) {
      if (!track) {
        track = node('div', box, undefined, 'library-progress');
        node('div', track, undefined, 'library-progress-fill');
      }
      const width = Math.min(100, (position / item.duration) * 100).toFixed(1) + '%';
      if (track.firstElementChild.style.width !== width) track.firstElementChild.style.width = width;
    } else track?.remove();
  }
  function art(parent, item, landscape = false, projectRoom = true) {
    const box = node('div', parent, undefined, 'library-art' + (landscape ? ' landscape' : ''));
    const fallback = node('span', box, undefined, 'library-art-fallback');
    fallback.append(
      uburoomIcons.icon(
        doc,
        item.type === 'collection' ? 'layout-grid' : ['show', 'season', 'episode'].includes(item.type) ? 'tv' : 'film',
      ),
    );
    node('span', fallback, item.title);
    if (landscape ? item.hasLandscape : item.hasPoster) picture(box, item, landscape ? 'landscape' : 'poster');
    if (projectRoom) artItems.set(box, item);
    patchProgress(box, item, projectRoom ? progressFor(item) : item.viewOffset);
    box.classList.toggle('unavailable', item.available === false);
    node('span', box, 'Unavailable', 'library-unavailable').hidden = item.available !== false;
    return box;
  }
  function signalError(message, action) {
    note.textContent = message;
    note.classList.add('library-error');
    retry.hidden = !action;
    errorAction = action;
  }
  function signalNotice(message) {
    note.textContent = message;
    note.classList.remove('library-error');
    retry.hidden = true;
    errorAction = undefined;
  }
  function resetStatus() {
    note.textContent = '';
    note.classList.remove('library-error');
    retry.hidden = true;
    errorAction = undefined;
  }
  function itemMediaKey(item) {
    const raw = String(item?.mediaId || item?.id || '');
    return mediaIdentity(raw)?.id || raw;
  }
  // The room's pending suggestion of this video, if any.
  function suggestionFor(item) {
    const key = itemMediaKey(item);
    if (!key || key === 'demo') return undefined;
    return (getPlayer?.()?.suggestions || []).find(entry => itemMediaKey(entry?.item) === key);
  }
  function canChooseMedia(player = getPlayer?.()) {
    if (offline || !player?.durable || !player.capabilities) return true;
    return player.staging ? !!player.capabilities.addQueue : !!player.capabilities.chooseMedia;
  }
  function canAddQueue(p = getPlayer?.()) {
    return !!p?.durable && (p?.capabilities ? !!p.capabilities.addQueue : true);
  }
  // While a watch night is planned beside Media, its add buttons add to that night and take titles out again.
  const nightItems = new WeakMap();
  const planning = () => !!night?.active();
  function syncNightButton(b) {
    const item = nightItems.get(b),
      on = planning() && !!item;
    if (b.classList.contains('library-night-only')) b.hidden = !on;
    if (b.dataset.night === undefined && !on) return b.classList.contains('library-night-only');
    const text = b.querySelector(':scope > span');
    if (!on) {
      delete b.dataset.night;
      b.removeAttribute('aria-pressed');
      b.querySelector('svg')?.replaceWith(uburoomIcons.icon(doc, 'queue'));
      if (b.dataset.nightText) {
        text.textContent = b.dataset.nightText;
        delete b.dataset.nightText;
      }
      if (b.dataset.nightLabel) {
        b.title = b.dataset.nightLabel;
        b.setAttribute('aria-label', b.title);
        delete b.dataset.nightLabel;
      }
      return b.classList.contains('library-night-only');
    }
    const added = night.has(item);
    if (b.dataset.night === undefined) {
      b.dataset.nightLabel = b.getAttribute('aria-label') || '';
      if (text) b.dataset.nightText = text.textContent;
    }
    if (b.dataset.night !== String(added)) {
      b.dataset.night = String(added);
      b.querySelector('svg')?.replaceWith(uburoomIcons.icon(doc, added ? 'check' : 'plus'));
      b.setAttribute('aria-pressed', String(added));
      b.title = (added ? 'In the watch night: ' : 'Add to the watch night: ') + identity(item);
      b.setAttribute('aria-label', b.title);
      if (text) text.textContent = added ? 'In watch night' : 'Add to watch night';
    }
    b.hidden = false;
    b.disabled = b.dataset.unavailable === 'true' || offline || night.locked(item);
    return true;
  }
  function toggleNight(b, item) {
    if (!planning()) return false;
    try {
      night.toggle(item);
    } catch (error) {
      uburoomPopover.show(b, { text: error.message, state: 'error' });
    }
    return true;
  }
  function syncQueueButton(b, p = getPlayer?.()) {
    const next = b.dataset.queueItem === 'next';
    if (syncNightButton(b)) return;
    if (!next && b.dataset.identity) {
      const label = b.dataset.queued === 'true' ? 'Add again' : uburoomControls.queueAddLabel(p);
      const name =
        label === 'Add to queue' ? 'Add ' + b.dataset.identity + ' to queue' : label + ' · ' + b.dataset.identity;
      if (b.title !== name) {
        b.title = name;
        b.setAttribute('aria-label', name);
      }
      const text = b.querySelector('span');
      if (text && text.textContent !== label) text.textContent = label;
    }
    b.hidden =
      !canAddQueue(p) ||
      (next &&
        (!p?.hasNext || !p.capabilities?.editQueue || p.staging || p.queueSummary?.mystery || positionIndex === 0));
    b.disabled =
      b.hidden ||
      (next && (!positionPage || positionPending)) ||
      b.dataset.unavailable === 'true' ||
      busy ||
      b.dataset.pending === 'true';
  }
  function canSuggest() {
    const p = getPlayer?.();
    return !!suggestMedia && !!p?.durable && !!p?.capabilities?.suggestMedia;
  }
  // A suggested video's bulb stays lit, shows how many agree once more than one does, and toggles your agreement.
  function syncSuggestButton(b) {
    const entry = suggestionFor({ id: b.dataset.suggest });
    const count = entry?.supporters.length || 0;
    const itemTitle = b.dataset.identity || 'item';
    const label = !entry
      ? 'Suggest ' + itemTitle
      : entry.agreed
        ? (count === 1 ? 'Withdraw suggestion of ' : 'Stop agreeing with ') + itemTitle
        : 'Agree with suggesting ' + itemTitle;
    b.hidden = !canSuggest();
    if (b.querySelector('.library-suggest-label')) {
      const primary =
        !b.hidden && !canChooseMedia() && !isNowPlaying({ id: b.dataset.suggest, serverId: b.dataset.serverId });
      b.classList.toggle('primary', primary);
      b.classList.toggle('quiet', !primary);
    }
    b.dataset.suggested = String(!!entry);
    b.setAttribute('aria-pressed', String(!!entry?.agreed));
    b.disabled = b.dataset.unavailable === 'true' || busy || !canSuggest();
    b.title = label + (count ? ' (' + count + (count === 1 ? ' agrees)' : ' agree)') : '');
    b.setAttribute('aria-label', b.title);
    const text = b.querySelector('.library-suggest-label');
    if (text) text.textContent = entry ? 'Suggested' : 'Suggest';
    const counter = b.querySelector('.library-suggest-count');
    counter.textContent = String(count);
    counter.hidden = count < 2;
  }
  // Keep the details page and its focused action intact as the room queue changes.
  let positionLabel,
    positionRoom,
    positionPage,
    positionIndex = -1,
    positionPending = false,
    positionFailed = false;
  function setQueuePosition(label, item, indices = []) {
    positionIndex = indices[0] ?? -1;
    const queued = indices.length > 0;
    label.hidden = !queued;
    // Reuse the buttons so reorders and background page reads preserve keyboard focus.
    const page = positionPage;
    const visible = indices.slice(0, 100);
    const links = label.querySelectorAll('.library-queue-position');
    const focusedId = label.contains(doc.activeElement) && doc.activeElement.dataset.entryId;
    const focusIndex = focusedId && visible.findIndex(index => String(page.items[index]?.id) === focusedId);
    for (let i = visible.length; i < links.length; i++) {
      links[i].previousElementSibling?.remove();
      links[i].remove();
    }
    visible.forEach((index, i) => {
      if (i) {
        const separator = links[i]?.previousElementSibling || node('span', label);
        const connector = i === visible.length - 1 ? 'and' : '·';
        if (separator.textContent !== connector) separator.textContent = connector;
      }
      const link = links[i] || button(label, '', null, 'library-queue-position');
      link.removeAttribute('aria-disabled');
      link.dataset.entryId = page.items[index]?.id ?? '';
      const text =
        '#' + (index + 1) + (i === visible.length - 1 ? (indices.length > 100 ? ' … in queue' : ' in queue') : '');
      if (link.textContent !== text) link.textContent = text;
      link.title = 'Show ' + identity(item) + ' at #' + (index + 1) + ' in queue';
      link.setAttribute('aria-label', link.title);
      link.onclick = async () => {
        if (label !== positionLabel || page !== getQueuePage()) return;
        try {
          await showQueueEntry(page, index);
        } catch (error) {
          uburoomPopover.show(link, { text: error.message, state: 'error' });
        }
      };
    });
    if (focusIndex >= 0 && focusedId)
      label.querySelectorAll('.library-queue-position')[focusIndex]?.focus({ preventScroll: true });
    const add = overview.querySelector('.library-detail-actions .library-queue-add');
    if (add) {
      add.dataset.queued = String(queued);
      syncQueueButton(add);
    }
    const next = overview.querySelector('.library-queue-next');
    if (next) syncQueueButton(next);
    details.syncDeleteWarning();
  }
  function refreshQueuePosition() {
    const label = overview.querySelector('.library-queue-positions');
    if (!label) {
      positionLabel = positionPage = undefined;
      positionIndex = -1;
      positionPending = false;
      return;
    }
    const page = getQueuePage?.();
    const player = getPlayer?.();
    const sameDetail = positionLabel === label && positionRoom === player?.id;
    if (sameDetail && positionPage === page && !player?.queueSummary?.mystery) return;
    // Room updates invalidate the page before its replacement arrives. Keep the
    // focused control mounted without exposing an actionable stale rank.
    if (
      sameDetail &&
      !page &&
      player?.durable &&
      player.queueSummary?.pendingCount &&
      !player.queueSummary.mystery &&
      !label.hidden
    ) {
      positionPage = undefined;
      positionPending = true;
      for (const link of label.querySelectorAll('.library-queue-position')) {
        link.setAttribute('aria-disabled', 'true');
        link.title = link.textContent = 'Updating…';
        link.setAttribute('aria-label', 'Updating queue');
      }
      return;
    }
    positionRoom = player?.id;
    positionLabel = label;
    positionPage = page;
    const item = screen?.detail;
    positionPending = false;
    positionFailed = false;
    if (!item || !page || page.mystery) return setQueuePosition(label, item);
    const serverId = item.serverId || (item.id === 'demo' ? 'local-demo' : screen.server);
    const mediaId = itemMediaKey(item);
    if (!serverId || !mediaId) return setQueuePosition(label, item);
    const indices = page.items.flatMap((entry, index) =>
      entry.serverId === serverId && entry.mediaId === mediaId ? [index] : [],
    );
    const partial = !!lookupQueueRank && page.items.length < page.total && !!getPlayer?.()?.id;
    positionPending = partial && !indices.length;
    setQueuePosition(label, item, indices);
    if (partial) {
      // Ask only for matching ranks, even if the first copy is already visible.
      return lookupQueueRank(getPlayer().id, { serverId, mediaId })
        .then(result => {
          if (label !== positionLabel || page !== getQueuePage()) return;
          if (result.queueRevision !== page.queueRevision) throw new Error('Queue changed.');
          positionPending = false;
          // A closed room's lineup includes its saved current video before the pending ranks.
          const offset = page.items[0]?.current ? 1 : 0;
          const ranks = result.ranks ?? (Number.isInteger(result.rank) ? [result.rank] : []);
          const matches = ranks.map(rank => rank + offset);
          if (offset && indices[0] === 0) matches.unshift(0);
          setQueuePosition(label, item, matches);
        })
        .catch(() => {
          if (label !== positionLabel || page !== getQueuePage()) return;
          // Retry on Play next rather than risk appending a second copy after a failed lookup.
          positionPending = false;
          positionFailed = !indices.length;
          setQueuePosition(label, item, indices);
        });
    }
  }
  function syncSuggestions() {
    refreshQueuePosition();
    const root = host.closest('#library-panel') || host;
    const player = getPlayer?.();
    for (const b of root.querySelectorAll('[data-queue-item]')) syncQueueButton(b, player);
    for (const b of root.querySelectorAll('[data-suggest]')) syncSuggestButton(b);
    for (const b of root.querySelectorAll('[data-play]')) syncStaging(b);
    details.syncDeleteWarning();
    for (const b of overview.querySelectorAll('[data-action="resume"]')) patchResume(b, resumeItems.get(b));
  }
  function setBusy(value) {
    busy = value;
    const root = host.closest('#library-panel') || host;
    for (const b of root.querySelectorAll('[data-play]')) {
      const canPlayOffline = offline && b.dataset.action === 'play' && b.dataset.downloaded === 'true';
      b.disabled = b.dataset.unavailable === 'true' || busy || !!playing || !catalog || (offline && !canPlayOffline);
      connectionLabel(b);
    }
    // Losing the connection must not blur an in-progress query or clear its selection.
    search.readOnly = offline;
    search.setAttribute('aria-disabled', String(offline));
    const durable = !!getPlayer()?.durable;
    for (const b of root.querySelectorAll('[data-queue]:not([data-queue-item])')) {
      if (syncNightButton(b)) continue;
      b.hidden = !durable;
      b.disabled = b.dataset.unavailable === 'true' || busy || !canAddQueue();
    }
    for (const b of root.querySelectorAll('[data-library-upload]')) {
      b.disabled = busy;
    }
    scopeActions.hidden = ![...scopeActions.children].some(el => !el.hidden);
    syncSuggestions();
  }
  /** Offline, a play action reads "Needs a connection" (docs/ui-behavior.md), unless downloaded; back online, its own label returns. */
  function connectionLabel(b) {
    const text = b.querySelector(':scope > span:last-child');
    const label = 'Needs a connection';
    const needsConn = offline && !(b.dataset.action === 'play' && b.dataset.downloaded === 'true');
    if (needsConn) {
      if (b.getAttribute('aria-label') !== label) {
        b.dataset.onlineLabel = b.getAttribute('aria-label') || '';
        b.dataset.onlineText = text?.textContent ?? '';
      }
      b.setAttribute('aria-label', label);
      b.title = label;
      if (text) text.textContent = label;
    } else if (b.dataset.onlineLabel !== undefined) {
      b.setAttribute('aria-label', b.dataset.onlineLabel);
      b.title = b.dataset.onlineLabel;
      if (text) text.textContent = b.dataset.onlineText || '';
      delete b.dataset.onlineLabel;
      delete b.dataset.onlineText;
    }
  }
  function setOffline(value) {
    if (offline === value) return;
    offline = value;
    setBusy(busy);
    renderTools();
  }
  function formatTimestamp(value) {
    const seconds = Math.floor(value || 0),
      minutes = Math.floor(seconds / 60);
    return (
      (seconds >= 3600 ? Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') : minutes) +
      ':' +
      String(seconds % 60).padStart(2, '0')
    );
  }
  function isNowPlaying(item, player = getPlayer?.()) {
    if (offline || !player?.id || player.staging || !player.mediaId) return false;
    const server = item.serverId || (item.id === 'demo' ? 'local-demo' : screen?.server);
    const source = player.mediaServerId || player.queueSummary?.current?.serverId;
    return !!server && server === source && itemMediaKey(item) === itemMediaKey(player);
  }

  async function play(item, options = {}) {
    if (isNowPlaying(item)) return close();
    if (!canChooseMedia() || item.available === false || busy || playing || !catalog) return;
    if (offline) {
      if (hasDownload(item) && playOffline) await playOffline(item);
      return;
    }
    const version = generation;
    const attempt = (playing = {});
    setBusy(busy);
    resetStatus();
    note.textContent = 'Loading ' + identity(item) + '…';
    try {
      const result = await load(item, options);
      if (version !== generation || playing !== attempt) return;
      if (result?.status === 'cancelled') {
        note.textContent = '';
        return;
      }
      if (result?.status !== 'applied') throw new Error('Playback was not accepted; try again.');
      note.textContent = '';
      close();
    } catch (error) {
      if (version === generation && playing === attempt) signalError(error.message, () => play(item, options));
    } finally {
      if (version === generation && playing === attempt) {
        playing = undefined;
        setBusy(busy);
      }
    }
  }
  function playButton(parent, item, large = false) {
    const b = button(parent, 'Play ' + identity(item), 'play', large ? 'library-play-now primary' : 'library-play');
    b.dataset.play = item.id;
    b.dataset.serverId = item.serverId || '';
    b.dataset.action = 'play';
    b.dataset.unavailable = String(item.available === false);
    const downloaded = Boolean(hasDownload(item));
    b.dataset.downloaded = String(downloaded);
    b.disabled = item.available === false || (offline && !downloaded);
    if (large) b.append(node('span', null, 'Play now'));
    b.dataset.identity = identity(item);
    b.dataset.large = String(large);
    connectionLabel(b);
    syncStaging(b);
    b.addEventListener('click', () => void play(item));
    return b;
  }
  // Staging a closed room, Play puts the video first in its lineup instead; playback waits for the room to open.
  function syncStaging(b) {
    if (b.dataset.action !== 'play') return;
    if (offline) {
      b.hidden = false;
      return;
    }
    const player = getPlayer?.();
    const staging = !!player?.staging;
    const current = isNowPlaying({ id: b.dataset.play, serverId: b.dataset.serverId }, player);
    b.hidden = !current && !canChooseMedia(player);
    const label = current
      ? 'Now playing · Back to player'
      : staging
        ? 'Stage ' + b.dataset.identity + ' first'
        : 'Play ' + b.dataset.identity;
    b.classList.toggle('library-now-playing', current);
    if (b.getAttribute('aria-label') === label) return;
    b.setAttribute('aria-label', label);
    b.title = label;
    const text = b.dataset.large === 'true' ? b.querySelector(':scope > span:last-child') : undefined;
    if (text) text.textContent = current ? 'Now playing' : staging ? 'Stage first' : 'Play now';
  }
  // Schedule a watch night around this movie or episode, seeding its lineup.
  function scheduleButton(parent, item) {
    if (!scheduleItem) return;
    const b = button(
      parent,
      'Schedule a watch night with ' + identity(item),
      'calendar-event',
      'quiet library-schedule',
    );
    b.dataset.unavailable = String(item.available === false);
    b.disabled = item.available === false || offline;
    b.append(node('span', null, 'Schedule'));
    b.addEventListener('click', () => {
      if (!b.disabled) scheduleItem(item, b);
    });
    return b;
  }
  function syncDownloadButton(b, item) {
    const status = downloadStatus(item);
    const allowed = canDownload(item);
    b.hidden = !status && !allowed;
    if (b.hidden) return;
    const isReady = status?.status === 'ready';
    const isActive = status && ['queued', 'preparing', 'downloading', 'verifying'].includes(status.status);
    const label = isReady
      ? 'Downloaded'
      : isActive
        ? 'Downloading…'
        : status?.status === 'paused'
          ? 'Download paused'
          : 'Download';
    const iconName = isReady ? 'check' : 'download';
    b.replaceChildren(uburoomIcons.icon(doc, iconName), node('span', null, label));
    b.setAttribute('aria-label', label);
    b.title = label;
  }
  function downloadButton(parent, item) {
    if (!openDownload) return;
    const b = button(parent, 'Download', 'download', 'quiet library-detail-download');
    b.dataset.downloadItem = item.id;
    b.dataset.serverId = item.serverId || '';
    syncDownloadButton(b, item);
    b.addEventListener('click', () => openDownload(item, b));
    return b;
  }
  function refreshDownloads() {
    if (screen && catalog) {
      const { shown, active } = downloadsStatus();
      if (screen.kind === 'home') syncDownloadsCard();
      else if (downloadsShown !== shown + ':' + active) renderChoices();
    }
    const root = host.closest('#library-panel') || host;
    for (const b of root.querySelectorAll('[data-play]')) {
      const downloaded = Boolean(hasDownload({ serverId: b.dataset.serverId, id: b.dataset.play }));
      b.dataset.downloaded = String(downloaded);
    }
    for (const b of root.querySelectorAll('[data-download-item]')) {
      syncDownloadButton(b, { serverId: b.dataset.serverId, id: b.dataset.downloadItem });
    }
    setBusy(busy);
  }
  function resumeButton(parent, item) {
    const b = button(parent, '', 'play', 'library-resume quiet');
    b.dataset.play = item.id;
    b.dataset.action = 'resume';
    b.dataset.unavailable = String(item.available === false);
    b.append(node('span', null));
    resumeItems.set(b, item);
    patchResume(b, item);
    b.disabled = offline;
    connectionLabel(b);
    b.addEventListener('click', () => {
      const position = progressFor(item);
      if (position > 0) void play(item, { position, resume: true });
    });
    return b;
  }
  function patchResume(b, item) {
    const position = progressFor(item);
    b.hidden = position === 0 || isNowPlaying(item) || !canChooseMedia();
    const label = 'Resume at ' + formatTimestamp(position);
    if (b.getAttribute('aria-label') !== label) {
      b.setAttribute('aria-label', label);
      b.title = label;
      b.lastElementChild.textContent = label;
      connectionLabel(b);
    }
  }
  function queueButton(parent, item, { large = false, playNext = false } = {}) {
    const b = button(
      parent,
      playNext ? 'Play next' : 'Add ' + identity(item) + ' to queue',
      playNext ? 'top' : 'queue',
      playNext ? 'library-queue-next quiet' : large ? 'library-queue-add quiet' : 'library-queue-add',
    );
    b.dataset.unavailable = String(item.available === false);
    b.dataset.queue = item.id;
    b.dataset.queueItem = playNext ? 'next' : 'true';
    // Keep Add again in the same grid slot as Add to queue.
    if (large && !playNext) b.dataset.fullLabel = 'Add to queue';
    b.dataset.identity = identity(item);
    if (large) b.append(node('span', null, playNext ? 'Play next' : 'Add to queue'));
    if (!playNext && item.id !== 'demo') nightItems.set(b, item);
    syncQueueButton(b);
    b.addEventListener('click', async event => {
      event.stopPropagation();
      if (b.disabled || !addToQueue) return;
      if (!playNext && toggleNight(b, item)) return;
      const keyboard = event.detail === 0;
      b.dataset.pending = 'true';
      b.disabled = true;
      try {
        if (playNext && positionFailed) {
          positionPage = undefined;
          await refreshQueuePosition();
          if (!b.isConnected || positionFailed) throw new Error('Could not check the queue. Try again.');
        }
        if (playNext && (positionPending || !positionPage || positionPage !== getQueuePage())) {
          throw new Error('Wait for the queue to refresh.');
        }
        if (playNext && positionIndex === 0) return;
        if (playNext && positionIndex > 0) {
          await moveQueueEntryNext(positionPage, positionIndex);
        } else await addToQueue(item, b, { playNext });
      } catch (error) {
        uburoomPopover.show(b, { text: error.message, state: 'error' });
      } finally {
        delete b.dataset.pending;
        syncQueueButton(b);
        if (keyboard && b.isConnected && (doc.activeElement === doc.body || doc.activeElement === b)) {
          (b.hidden ? positionLabel?.firstElementChild : b)?.focus({ preventScroll: true });
        }
      }
    });
    return b;
  }
  function suggestButton(parent, item, large = false) {
    const b = button(parent, 'Suggest ' + identity(item), 'bulb', large ? 'library-suggest quiet' : 'library-suggest');
    b.dataset.unavailable = String(item.available === false);
    b.dataset.suggest = item.id;
    b.dataset.serverId = item.serverId || '';
    b.dataset.identity = identity(item);
    if (large) b.append(node('span', null, 'Suggest', 'library-suggest-label'));
    node('span', b, '', 'library-suggest-count');
    syncSuggestButton(b);
    b.addEventListener('click', async event => {
      event.stopPropagation();
      if (b.disabled) return;
      const entry = suggestionFor(item);
      b.disabled = true;
      try {
        if (!entry) await suggestMedia(item);
        else await agreeSuggestion(entry.id, !entry.agreed);
        const text = !entry
          ? 'Suggested'
          : entry.agreed
            ? entry.supporters.length === 1
              ? 'Suggestion withdrawn'
              : 'No longer agreeing'
            : 'Agreed';
        uburoomPopover.show(b, { text, state: 'success' });
      } catch (error) {
        uburoomPopover.show(b, { text: error.message, state: 'error' });
      } finally {
        syncSuggestButton(b);
      }
    });
    return b;
  }
  function bulkButton(parent, item) {
    const label = 'Add ' + (item.type === 'season' ? 'season' : 'show') + ' to queue';
    const b = button(parent, label, 'queue', 'library-queue-add quiet');
    b.dataset.queue = item.id;
    b.append(node('span', null, label));
    if (item.id !== 'demo') nightItems.set(b, item);
    syncNightButton(b);
    b.onclick = () => {
      if (!b.disabled && !toggleNight(b, item)) void addBulkToQueue(item, b);
    };
    return b;
  }
  function extras(parent, item, full = false) {
    const line = node('div', parent, undefined, 'library-extras');
    line.hidden = item.available !== false && !item.contentRating && !item.genres?.length;
    node('span', line, 'Unavailable', 'library-availability').hidden = item.available !== false;
    if (item.contentRating) node('span', line, item.contentRating, 'library-rating');
    if (item.genres?.length) node('span', line, (full ? item.genres : item.genres.slice(0, 2)).join(' · '));
  }
  /**
   * One title as a tile. On Media Home a row passes its container and a shape ('landscape' for Continue
   * watching, 'poster' for Recently added): there every title, episodes too, is a picture tile, and it opens
   * from its own server as a page opened from outside a library does.
   */
  function tile(item, { parent = results, shape } = {}) {
    const episode = item.type === 'episode' && !shape,
      row = !shape && (episode || view === 'list');
    const open = () => void openItem(item, shape ? { outside: true } : undefined);
    const card = node('article', parent, undefined, 'library-tile' + (episode ? ' episode' : ''));
    card.dataset.item = item.id;
    if (item.serverId) card.dataset.server = item.serverId;
    card.classList.toggle('unavailable', item.available === false);
    if (item.hasLogo || item.hasBackdrop) {
      // Resting a mouse pointer (or keyboard focus) on a title starts its details pictures, so they are often
      // ready by the time it opens; passing over it on the way elsewhere does not.
      let intent;
      const start = () => {
        clearTimeout(intent);
        intent = setTimeout(() => prefetchArt(item), 150);
      };
      const stop = () => clearTimeout(intent);
      card.addEventListener('pointerenter', event => event.pointerType === 'mouse' && start());
      card.addEventListener('pointerleave', stop);
      card.addEventListener('focusin', start);
      card.addEventListener('focusout', stop);
    }
    if (row) {
      card.classList.add('library-row');
      card.addEventListener('click', event => {
        if (event.target.closest('button,a,input,select,textarea,summary')) return;
        const selection = doc.getSelection();
        if (selection?.toString() && card.contains(selection.anchorNode)) return;
        open();
      });
    }
    const picture = art(card, item, shape ? shape === 'landscape' : episode, shape !== 'landscape');
    button(picture, 'View ' + identity(item), '', 'library-open').addEventListener('click', open);
    const copy = node('div', card, undefined, 'library-copy');
    const title = button(copy, 'View ' + identity(item), undefined, 'library-title');
    title.textContent = item.title;
    title.addEventListener('click', open);
    node('p', copy, shape === 'landscape' ? resumeLine(item) : metadata(item), 'library-meta');
    if (row) {
      extras(copy, item);
      if (episode && item.summary) node('p', copy, item.summary, 'library-episode-summary');
    }
    if (playable(item)) {
      if (row) {
        const actions = node('div', card, undefined, 'library-row-actions');
        playButton(actions, item);
        if (addToQueue) queueButton(actions, item);
        if (suggestMedia && item.id !== 'demo') suggestButton(actions, item);
      } else {
        playButton(picture, item);
        if (addToQueue) queueButton(picture, item);
        if (suggestMedia && item.id !== 'demo') suggestButton(picture, item);
      }
    } else {
      const target = row ? node('div', card, undefined, 'library-row-actions') : picture;
      const b = button(target, 'Browse ' + item.title, 'right', 'library-browse');
      b.addEventListener('click', open);
      // A whole show or season can be planned from its poster; the queue takes them from their page.
      if (night && ['show', 'season'].includes(item.type)) {
        const add = button(target, '', 'plus', 'library-queue-add library-night-only');
        add.dataset.unavailable = String(item.available === false);
        add.dataset.queue = item.id;
        nightItems.set(add, item);
        add.addEventListener('click', event => {
          event.stopPropagation();
          if (!add.disabled) toggleNight(add, item);
        });
        syncNightButton(add);
      }
    }
    return card;
  }
  // Under a Continue watching tile: where an episode sits in its show, or how much of a movie is left.
  function resumeLine(item) {
    if (item.type === 'episode')
      return [
        item.showTitle,
        Number.isInteger(item.seasonIndex) ? 'S' + item.seasonIndex : '',
        Number.isInteger(item.index) ? 'E' + item.index : '',
      ]
        .filter(Boolean)
        .join(' · ');
    const left = item.duration > 0 && item.viewOffset > 0 ? item.duration - item.viewOffset : 0;
    return left > 60 ? runtime(left) + ' left' : metadata(item);
  }
  // Catalog shelves have the account's lifetime. The room row is read separately.
  let shelfData = null,
    shelfAt = 0,
    shelfRead;
  const shelfHost = node('div', null, undefined, 'library-shelves');
  const librariesTitle = node('h3', null, 'Libraries', 'library-shelf-title');
  function patchShelfProgress(card, item, shape) {
    const box = card.querySelector('.library-art');
    if (box) {
      if (shape !== 'landscape') artItems.set(box, item);
      patchProgress(box, item, shape === 'landscape' ? item.viewOffset : progressFor(item));
    }
    if (shape === 'landscape') {
      const meta = card.querySelector('.library-meta');
      if (meta) meta.textContent = resumeLine(item);
    }
  }
  const shelves = libraryShelves({ host: shelfHost, node, button, tile, patchProgress: patchShelfProgress });
  // The page owns first-paint timing. Reads started after Home is visible
  // update it in place, without reopening the startup region.
  let openingHome;
  function firstHome() {
    resetStatus();
    renderResults();
    saveVisit();
    if (!openingHome) return;
    startup.homeReady(
      openingHome,
      () => pictures.prepareVisible(landing),
      pending => {
        // When no rows are available at the deadline, keep the usable cards
        // under the pointer. Late rows follow them until the next Home visit.
        if (!shelfHost.childElementCount && pending.some(key => key === 'shelves' || key === 'progress')) {
          landing.append(shelfHost);
          librariesTitle.hidden = false;
        }
      },
    );
  }
  function renderShelves() {
    scroll.preserveVisible(landing.querySelectorAll('.library-shelf, .library-home-card'), () => {
      const hasRows = shelves.render([
        // What this room started and left unfinished, before each viewer's own Plex progress.
        { title: 'Continue in this room', items: roomData?.roomItems, shape: 'landscape' },
        { title: 'Continue watching', items: shelfData?.continueWatching, shape: 'landscape' },
        { title: 'Recently added', items: shelfData?.recentlyAdded, shape: 'poster' },
      ]);
      librariesTitle.hidden = !hasRows && landing.lastElementChild !== shelfHost;
    });
    setBusy(busy);
  }
  function loadShelves() {
    if (!catalog || Date.now() - shelfAt < 60000 || shelfRead) return;
    const version = generation;
    // Asked once the page has finished starting: the library can render Libraries home while it is still being
    // mounted (from the page's first paint), before the connection a request goes through exists.
    const signal = catalogController.signal;
    const read = Promise.resolve()
      .then(() => request('library.shelves', {}, signal))
      .then(data => {
        if (version !== generation) return;
        shelfData = data;
        shelfAt = Date.now();
        if (screen?.kind === 'home') {
          renderShelves();
          refreshRoomMedia();
        }
      })
      .catch(() => {})
      .finally(() => {
        if (shelfRead === read) shelfRead = undefined;
      });
    shelfRead = read;
    openingHome?.wait('shelves', read);
  }
  function showRoomMedia(data) {
    roomData = data;
    progressFor = libraryProgress(data?.progress);
    if (screen?.kind === 'home') renderShelves();
    for (const box of host.querySelectorAll('.library-art')) {
      const item = artItems.get(box);
      if (item) patchProgress(box, item, progressFor(item));
    }
    for (const b of overview.querySelectorAll('[data-action="resume"]')) patchResume(b, resumeItems.get(b));
  }
  async function refreshRoomMedia() {
    if (!catalog || !room || roomRead) return;
    const now = Date.now();
    const expired = now - roomReadAt >= 60000;
    if (expired) {
      roomChecked.clear();
      roomProgressRows.clear();
    }
    const includeContinue = screen?.kind === 'home' && (expired || roomData?.roomItems === undefined);
    const pending = new Map();
    for (const box of host.querySelectorAll('.library-art')) {
      const item = artItems.get(box);
      if (!item || !playable(item) || item.id === 'demo') continue;
      const server = item.serverId || screen?.server || '';
      const key = libraryProgressKey(server, item.id);
      if (!roomChecked.has(key)) pending.set(key, [server, item.id]);
    }
    if (!pending.size && !includeContinue) return;
    const read = (roomRead = new AbortController());
    const progressReady = openingHome?.hold('progress');
    if (progressReady) read.signal.addEventListener('abort', progressReady, { once: true });
    const wanted = room;
    const entries = [...pending];
    const encode = new TextEncoder();
    let applied = false;
    try {
      let progress, roomItems;
      let offset = 0;
      do {
        const start = offset;
        let bytes = 0;
        // Keep room progress batches inside the socket's 8 KiB message limit.
        while (offset < entries.length && offset - start < 32) {
          bytes += encode.encode(entries[offset][0]).length + 1;
          if (offset > start && bytes > 7000) break;
          offset++;
        }
        const batch = entries.slice(start, offset);
        const data = await request(
          'library.room',
          { room: wanted, items: batch.map(([, pair]) => pair), includeContinue: start === 0 && includeContinue },
          read.signal,
        );
        if (read.signal.aborted) return;
        progress = data.progress;
        roomItems ??= data.roomItems;
        for (const [key] of batch) roomChecked.add(key);
        for (const row of progress.history) roomProgressRows.set(libraryProgressKey(row.serverId, row.mediaId), row);
      } while (offset < entries.length);
      roomReadAt = now;
      showRoomMedia({
        progress: { ...progress, history: [...roomProgressRows.values()] },
        roomItems: roomItems ?? roomData?.roomItems,
      });
      applied = true;
    } catch (error) {
      if (!read.signal.aborted && [401, 403].includes(error.status)) showRoomMedia(undefined);
    } finally {
      if (roomRead === read) {
        roomRead = undefined;
        if (applied) void refreshRoomMedia();
      }
      progressReady?.();
    }
  }
  // Opening a catalog and attaching its first managed room can request the
  // same sections in one turn. A later room owns a different list of uploads.
  let sectionRead;
  function loadSections(first = false) {
    const player = getPlayer();
    const scope = player?.managedRoomUploads ? player.id : undefined;
    if (sectionRead && !sectionRead.signal.aborted && sectionRead.scope === scope) return sectionRead.promise;
    const opening = first || sectionRead?.opening;
    sectionRead?.controller.abort();
    const controller = new AbortController();
    const signal = AbortSignal.any([catalogController.signal, controller.signal]);
    const read = { scope, signal, controller, opening };
    sectionRead = read;
    read.promise = request('library.browse', {}, signal)
      .then(data => {
        if (signal.aborted) return;
        const before = JSON.stringify(sections);
        sections = combineSections(data.items || []);
        testVideo = !!data.testVideo;
        if (opening) firstHome();
        else if (before !== JSON.stringify(sections) && screen?.kind === 'home' && !screen.q) renderResults();
        else renderTools();
      })
      .catch(error => {
        if (signal.aborted || !opening) return;
        openingHome?.cancel();
        signalError(error.message, () => {
          if (signal.aborted) return;
          loadShelves();
          void loadSections(true);
        });
        // Saved films need no library, least of all when there is no connection to read one.
        syncDownloadsCard();
        landing.hidden = !landing.querySelector('[data-downloads]');
      })
      .finally(() => {
        if (sectionRead === read) sectionRead = undefined;
      });
    return read.promise;
  }
  let roomCatalog = false;
  function setRoom(id, managed = false) {
    if (room !== id || roomCatalog !== managed) {
      const catalogChanged = roomCatalog || managed;
      if (room && playing) {
        playing = undefined;
        resetStatus();
      }
      room = id;
      roomCatalog = managed;
      roomRead?.abort();
      roomRead = undefined;
      roomReadAt = 0;
      roomChecked.clear();
      roomProgressRows.clear();
      showRoomMedia(undefined);
      if (catalogChanged && screen && catalog) {
        controller?.abort();
        detailController?.abort();
        ++requestVersion;
        for (const page of new Set([...homes.values(), ...visits.map(visit => visit?.screen), ...trail, screen])) {
          if (!page) continue;
          if (page.detail?.uploadScope === 'room') Object.assign(page, homeContext());
          if (Array.isArray(page.items)) page.items = page.items.filter(item => item.uploadScope !== 'room');
          if (page.library?.source === 'uploads' || (page.kind === 'home' && page.q)) page.dirty = true;
        }
        screen.loading = false;
        renderResults();
        if (screen.dirty) void loadPage(false, { uploadRefresh: true });
        else if (screen.detail && !screen.detailsLoaded) void getDetails(screen.detail, screen);
        const managedSections = loadSections();
        openingHome?.wait('managed sections', managedSections);
      }
      void refreshRoomMedia();
      if (fetchUploadIntake && catalog) {
        const roomId = id;
        const hadUploads = canUseUploadsSection();
        const roomControls = fetchUploadIntake(roomId).then(intake => {
          if (room !== roomId || !catalog) return;
          uploadIntake = intake || null;
          syncHomeUploadButtons();
          if (screen && hadUploads !== canUseUploadsSection()) {
            renderTools();
            setBusy(busy);
          }
        });
        openingHome?.wait('room controls', roomControls);
      }
    }
  }
  // Downloads sits with the libraries but opens its own window; its button says while something is under way.
  let downloadsShown;
  function renderChoices() {
    const { shown, active } = downloadsStatus();
    downloadsShown = shown + ':' + active;
    const downloads = { id: 'downloads', source: 'downloads', title: 'Downloads' + (active ? ' · ' + active : '') };
    choices.render(shown ? [...sections, downloads] : sections, screen.library, screen.kind !== 'home');
  }
  function renderTools() {
    if (!screen) return;
    navigationControls.forEach(n => {
      n.disabled = false;
    });
    previous.disabled = visitIndex === 0;
    next.disabled = visitIndex >= visits.length - 1;
    home.disabled = screen.kind === 'home' && !screen.q;
    previous.title = previous.disabled ? 'No earlier Media page.' : 'Back';
    next.title = next.disabled ? 'No later Media page.' : 'Forward';
    home.title = home.disabled ? 'Already at Libraries home.' : 'Libraries home';
    const details = screen.kind === 'details',
      atHome = screen.kind === 'home',
      homeSearching = atHome && Boolean(screen.q),
      showHomeBar = atHome && sections.length > 0,
      collectionIndex = screen.kind === 'library' && screen.tab === 'collections';
    const section = screen.library;
    const isLinkSection = !details && !atHome && (section?.source === 'link' || screen.source === 'link');
    const isCombinedUploads = !details && !atHome && Boolean(section?.source === 'uploads' && section?.hasYouTube);
    const uploadTarget =
      !details && !atHome && screen.kind === 'library' && screen.tab === 'library' && section
        ? uploadTargets.get((section.serverId || '') + '::' + section.id)
        : undefined;
    const canShowUploadsBtn = Boolean(
      !details &&
      !atHome &&
      screen.kind === 'library' &&
      screen.tab === 'library' &&
      ((uploadTarget && openLibraryUpload) ||
        (openUploadsDialog &&
          ((section?.source === 'uploads' && (canUseUploadsSection() || section?.hasYouTube)) ||
            section?.source === 'link'))),
    );
    const sourceFilter = isCombinedUploads ? screen.sourceFilter || 'all' : 'all';
    const scopeSig = JSON.stringify([
      uploadTarget ? [uploadTarget.serverId, uploadTarget.libraryId, uploadTarget.name] : null,
      canShowUploadsBtn,
      isLinkSection,
      isCombinedUploads,
      sourceFilter,
    ]);
    if (scopeActions.dataset.signature !== scopeSig) {
      scopeActions.dataset.signature = scopeSig;
      scopeActions.replaceChildren();
      if (isCombinedUploads) {
        const seg = node('div', scopeActions, undefined, 'watch-segmented library-source-filter');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', 'Filter source');
        for (const [val, label] of [
          ['all', 'All'],
          ['saved', 'Saved'],
          ['youtube', 'YouTube'],
        ]) {
          const btn = node('button', seg, label, 'library-key group-button');
          btn.type = 'button';
          btn.setAttribute('aria-pressed', String(sourceFilter === val));
          btn.onclick = () => {
            if ((screen.sourceFilter || 'all') === val) return;
            screen.sourceFilter = val;
            void loadPage(false);
          };
        }
        controls.segmented(seg);
      }
      if (canShowUploadsBtn) {
        const isNamedFolder = Boolean(uploadTarget && !uploadTarget.managed);
        const label = isNamedFolder
          ? 'Upload to ' + uploadTarget.name
          : isLinkSection
            ? 'Add a YouTube link'
            : 'Add video or link';
        const btnText = isNamedFolder ? 'Upload' : 'Add';
        const upBtn = button(
          scopeActions,
          label,
          isLinkSection ? 'youtube' : 'upload',
          'library-key watch-control watch-control-responsive',
        );
        upBtn.id = 'library-upload-open';
        upBtn.dataset.libraryUpload = 'true';
        upBtn.append(node('span', null, btnText, 'watch-control-label'));
        upBtn.addEventListener('click', () => {
          if (uploadTarget && openLibraryUpload) openLibraryUpload(uploadTarget, upBtn);
          else openUploadsDialog?.(upBtn);
        });
      }
    }
    tools.hidden = details || (atHome && !showHomeBar && !homeSearching);
    const screenChanged = toolsScreen !== screen;
    if (screenChanged) {
      toolsScreen = screen;
      scroll.tuck(false);
    }
    row.hidden = details || (atHome && !showHomeBar && !homeSearching);
    toolControls.hidden = atHome && !homeSearching;
    // Home has no library buttons, so phones give its search their place (web/styles/library.css).
    host.closest('#library-panel')?.classList.toggle('library-at-home', atHome && !tools.hidden);
    renderChoices();
    const hasLinkPreview = Boolean(linkResults.childElementCount || linkStatus.textContent);
    linkBar.hidden = !hasLinkPreview || (!isLinkSection && !isCombinedUploads);
    sortWrap.hidden = isLinkSection;
    direction.hidden = isLinkSection;
    chips.hidden = details || atHome;
    filterButton.hidden =
      isLinkSection ||
      !screen.section ||
      section?.filters === false ||
      collectionIndex ||
      ['show', 'season'].includes(screen.kind);
    filterButton.classList.toggle('filter-active', !filters.hidden || !!(screen.genre || screen.year));
    const filterSpan = filterButton.querySelector('.filter-label');
    if (filterSpan)
      filterSpan.textContent =
        screen.genre || screen.year ? 'Filters (' + ((screen.genre ? 1 : 0) + (screen.year ? 1 : 0)) + ')' : 'Filters';
    if (filterButton.hidden || details || atHome) {
      filters.hidden = true;
      filterButton.setAttribute('aria-expanded', 'false');
      filterButton.classList.remove('filter-active');
    }
    if (screenChanged && search.value !== screen.q) search.value = screen.q || '';
    search.placeholder = atHome
      ? 'Search all libraries'
      : isLinkSection
        ? 'Filter cached videos'
        : screen.kind === 'season' || screen.onlySeason
          ? 'Search episodes'
          : collectionIndex
            ? 'Search collections'
            : 'Search this library';
    if (offline) search.placeholder = 'Search needs a connection';
    search.setAttribute('aria-label', search.placeholder);
    const hasDefaultSort = !!(screen.parent || screen.collection);
    const hasRuntimeSort = !collectionIndex && (screen.kind !== 'show' || !!screen.onlySeason);
    const sortSig = JSON.stringify([hasDefaultSort, collectionIndex, hasRuntimeSort, screen.sort, screen.order]);
    if (sort.dataset.signature !== sortSig) {
      sort.dataset.signature = sortSig;
      sort.replaceChildren();
      if (hasDefaultSort) option(sort, 'default', 'Default order');
      option(sort, 'title', screen.sort === 'title' && screen.order === 'desc' ? 'Title Z–A' : 'Title A–Z');
      if (!collectionIndex) {
        option(sort, 'added', screen.sort === 'added' && screen.order === 'asc' ? 'Oldest added' : 'Recently added');
        option(sort, 'year', screen.sort === 'year' && screen.order === 'asc' ? 'Oldest release' : 'Newest release');
        if (hasRuntimeSort)
          option(
            sort,
            'runtime',
            screen.sort === 'runtime' && screen.order === 'desc' ? 'Longest runtime' : 'Shortest runtime',
          );
      }
      option(sort, 'random', 'Random');
    }
    sort.value = screen.sort;
    direction.disabled = screen.sort === 'default';
    direction.title = direction.ariaLabel =
      screen.sort === 'random'
        ? 'Shuffle again'
        : screen.order === 'asc'
          ? 'Ascending: switch to descending'
          : 'Descending: switch to ascending';
    if (direction.disabled) direction.title = 'Default order cannot be reversed.';
    const dirIcon = screen.sort === 'random' ? 'refresh' : 'sort';
    if (direction.dataset.icon !== dirIcon) {
      direction.dataset.icon = dirIcon;
      direction.replaceChildren(uburoomIcons.icon(doc, dirIcon));
    }
    direction.dataset.order = screen.sort === 'random' ? '' : screen.order;
    genre.value = screen.genre;
    year.value = screen.year;
    const chipsSig = JSON.stringify([
      screen.genre || '',
      screen.genre ? genre.selectedOptions[0]?.textContent || screen.genre : '',
      screen.year || '',
      screen.year ? year.selectedOptions[0]?.textContent || screen.year : '',
    ]);
    if (chips.dataset.signature !== chipsSig) {
      chips.dataset.signature = chipsSig;
      chips.replaceChildren();
      for (const [key, control] of [
        ['genre', genre],
        ['year', year],
      ])
        if (screen[key]) {
          const label = control.selectedOptions[0]?.textContent || screen[key];
          const b = button(chips, 'Remove ' + label, 'close', 'library-filter-chip');
          b.append(node('span', null, label));
          b.onclick = () => {
            screen[key] = '';
            void query();
          };
        }
    }
    host.dataset.view = view;
    viewButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
    count.hidden = details || (atHome && !homeSearching);
    count.textContent = screen.loading
      ? 'Loading…'
      : screen.partial && screen.limited
        ? screen.items.length + ' loaded (partial, limit reached)'
        : screen.partial
          ? screen.items.length + ' loaded (partial)'
          : screen.limited
            ? screen.items.length + ' loaded (limit reached)'
            : screen.total == null
              ? screen.items.length + ' loaded'
              : screen.items.length < screen.total
                ? screen.items.length + ' of ' + screen.total + ' items'
                : screen.total + (screen.total === 1 ? ' item' : ' items');
    results.classList.toggle('episodes', screen.kind === 'season' || !!screen.onlySeason);
    results.hidden = details || (atHome && !homeSearching);
    landing.hidden = !atHome || homeSearching;
    footer.hidden = atHome && !homeSearching;
    // Navigation can wrap differently after rendering. Publish its height before
    // restoring the visible item so the sticky toolbar uses the final offset.
    measureHeader();
  }
  function renderLanding() {
    landing.replaceChildren();
    landing.append(shelfHost, librariesTitle);
    renderShelves();
    for (const [index, card] of homeCards(sections).entries()) {
      const library = sections[index];
      const { item, open } = homeCard(card);
      open.dataset.section = card.id;
      open.dataset.tab = 'library';
      open.onclick = () => void chooseLibrary(library, 'library');
      if (card.collections) {
        const more = button(item, card.title + ' collections', 'layout-grid', 'library-home-collections');
        more.append(node('span', null, 'Collections'));
        more.dataset.section = card.id;
        more.dataset.tab = 'collections';
        more.onclick = () => void chooseLibrary(library, 'collections');
      }
      if ((library.source === 'uploads' || library.source === 'link') && (openLibraryUpload || openUploadsDialog)) {
        const isYtOnly = library.source === 'link';
        const btnLabel = isYtOnly ? 'Add a YouTube link' : 'Add video or link';
        const upload = button(item, btnLabel, isYtOnly ? 'youtube' : 'upload', 'library-home-collections');
        upload.append(node('span', null, 'Add'));
        upload.dataset.homeUpload = library.serverId + '::' + library.id;
        upload.dataset.homeUploads = 'true';
        if (isYtOnly || library.hasYouTube) upload.dataset.homeYoutube = 'true';
        upload.onclick = () => {
          const target = uploadTargets.get(upload.dataset.homeUpload);
          if (target && openLibraryUpload) openLibraryUpload(target, upload);
          else if (canUseUploadsSection() || isYtOnly || library.hasYouTube) openUploadsDialog?.(upload);
        };
      }
    }
    syncDownloadsCard();
    if (testVideo && isAdmin()) {
      const { open } = homeCard(SYNC_CARD);
      open.dataset.action = 'play';
      open.dataset.play = 'demo';
      open.dataset.identity = SYNC_CARD.title;
      open.onclick = () => void play(demoItem);
    }
    syncHomeUploadButtons();
    // Refresh stale rows when returning from another page.
    loadShelves();
  }
  /** The Downloads card after the libraries: added, removed or brought up to date in place. */
  function syncDownloadsCard() {
    let open = landing.querySelector('[data-downloads]');
    const { shown, active, ready } = downloadsStatus();
    if (!shown || screen?.kind !== 'home' || screen.q) {
      open?.closest('.library-home-item').remove();
      return;
    }
    if (!open) {
      const card = homeCard(DOWNLOADS_CARD);
      open = card.open;
      open.dataset.downloads = '';
      open.setAttribute('aria-haspopup', 'dialog');
      open.onclick = () => openDownloads?.();
      landing.querySelector('[data-play="demo"]')?.closest('.library-home-item').before(card.item);
    }
    const text = active ? active + ' downloading' : ready ? ready + ' on this device' : DOWNLOADS_CARD.source.text;
    const line = open.querySelector('.library-home-source > span');
    if (line.textContent !== text) line.textContent = text;
    const label = DOWNLOADS_CARD.title + ', ' + text;
    if (open.getAttribute('aria-label') !== label) open.setAttribute('aria-label', label);
  }
  /** A card's frame and its main button: the icon at the top, the name and server at the bottom. */
  function homeCard(card) {
    const item = node('div', landing, undefined, 'library-home-item');
    const open = button(item, card.title, undefined, 'library-home-card');
    node('span', open, undefined, 'library-home-icon').append(uburoomIcons.icon(doc, card.icon));
    const text = node('span', open, undefined, 'library-home-text');
    node('span', text, card.title, 'library-home-title');
    if (card.source) {
      const source = node('span', text, undefined, 'library-home-source');
      if (card.source.logo) {
        const logo = node('img', source);
        logo.src = card.source.logo;
        logo.alt = card.source.label;
        logo.width = 16;
        logo.height = 16;
      }
      node('span', source, card.source.text);
    }
    return { item, open };
  }
  function renderResults(reuseImages = false) {
    if (screen.kind !== 'home' || screen.q) openingHome?.cancel();
    if (reuseImages) pictures.reuse(host.querySelectorAll('.library-art img, .library-detail-backdrop img'));
    renderTools();
    clearResults();
    if (screen.kind === 'home' && !screen.q) renderLanding();
    // Away from Home its rows hold no tiles: hidden copies would linger behind the page being browsed.
    else {
      shelves.clear();
      landing.replaceChildren();
    }
    if ((screen.kind !== 'home' || !!screen.q) && screen.kind !== 'details') {
      screen.items.forEach(item => tile(item));
      if (!screen.items.length && screen.loading)
        for (let i = 0; i < 3; i++) {
          const placeholder = node('div', results, undefined, 'library-skeleton');
          placeholder.setAttribute('aria-hidden', 'true');
        }
      if (!screen.items.length && !screen.loading && !screen.pageError) {
        const currentSection = screen.library;
        const isLink = currentSection?.source === 'link' || screen.source === 'link';
        node(
          'p',
          results,
          screen.continuation
            ? 'Searching more libraries…'
            : screen.partial && screen.limited
              ? 'Not all libraries were searched, and some could not be reached. Narrow your search to check more.'
              : screen.partial
                ? 'No matches in the available libraries.'
                : screen.limited
                  ? 'Not all libraries were searched. Narrow your search to check more.'
                  : screen.q || screen.genre || screen.year
                    ? 'No matches. Try another search or clear the filters.'
                    : isLink
                      ? 'Use Add to paste a YouTube video or playlist link.'
                      : currentSection?.source === 'uploads' && currentSection?.hasYouTube
                        ? 'Use Add to upload a video or paste a YouTube or web link.'
                        : screen.tab === 'collections'
                          ? 'No collections in this library.'
                          : 'No titles here yet.',
          'library-empty',
        );
      }
    }
    // A page opened from the queue knows only a title until its details arrive; it shows nothing until then
    // rather than a bare placeholder that is replaced a moment later.
    summary(screen.outside && !screen.detailsLoaded ? undefined : screen.detail);
    pictures.endReuse();
    watchNextPage();
    setBusy(busy);
    void refreshRoomMedia();
  }
  function updateAvailability(root, item) {
    const missing = item.available === false;
    if (root.classList.contains('library-tile')) root.classList.toggle('unavailable', missing);
    root.querySelector('.library-art')?.classList.toggle('unavailable', missing);
    for (const label of root.querySelectorAll('.library-unavailable,.library-availability')) label.hidden = !missing;
    const line = root.querySelector('.library-extras');
    if (line) line.hidden = !missing && !item.contentRating && !item.genres?.length;
    for (const b of root.querySelectorAll('[data-play],[data-queue],[data-suggest]'))
      b.dataset.unavailable = String(missing);
  }
  async function checkAvailability(items, current) {
    const groups = new Map();
    for (const item of items) {
      if (!['movie', 'episode'].includes(item.type) || !item.id) continue;
      const server = item.serverId || current?.server || '';
      if (!groups.has(server)) groups.set(server, new Set());
      groups.get(server).add(item.id);
    }
    // Offline there is nothing to check against; every play action already needs a connection.
    if (!groups.size || offline) return;
    const read = new AbortController(),
      version = generation;
    availabilityReads.add(read);
    try {
      for (const [server, idSet] of groups) {
        const ids = [...idSet];
        // Keep batches within the room connection's message limit, including 20-digit IDs.
        for (let offset = 0; offset < ids.length; offset += 32) {
          const data = await request(
            'library.availability',
            { ...(server ? { server } : {}), items: ids.slice(offset, offset + 32).join(',') },
            read.signal,
          );
          if (version !== generation || screen !== current || read.signal.aborted) return;
          const statuses = new Map(data.items.map(item => [item.id, item.available]));
          const cards = new Map(
            [...results.children].map(card => [(card.dataset.server || server) + ':' + card.dataset.item, card]),
          );
          for (const item of current.items)
            if ((item.serverId || current?.server || '') === server && statuses.has(item.id)) {
              item.available = statuses.get(item.id);
              const card = cards.get(server + ':' + item.id);
              if (card) updateAvailability(card, item);
            }
          if (
            current.detail &&
            (current.detail.serverId || current?.server || '') === server &&
            statuses.has(current.detail.id)
          ) {
            current.detail.available = statuses.get(current.detail.id);
            updateAvailability(overview, current.detail);
          }
          setBusy(busy);
        }
      }
    } catch (error) {
      if (version === generation && current === screen && error.name !== 'AbortError')
        signalError(
          'Availability could not be checked. ' + error.message,
          () => void checkAvailability(items, current),
        );
    } finally {
      availabilityReads.delete(read);
    }
  }
  // The notice describes the cached page, not the navigation that originally fetched it.
  function renderBrowseStatus() {
    if (screen.kind === 'details' || (screen.kind === 'home' && !screen.q)) return;
    if (screen.continuation && !screen.items.length) return;
    if (screen.partial && screen.limited)
      signalError(
        'Some libraries could not be searched and the search limit was reached. Narrow your search to see more.',
        () => void loadPage(false),
      );
    else if (screen.partial)
      signalError('Some libraries could not be searched. Showing partial results.', () => void loadPage(false));
    else if (screen.limited) signalNotice('Not all libraries were searched. Narrow your search to see more.');
  }
  async function loadPage(append = false, { uploadRefresh = false } = {}) {
    if (!catalog || !screen || screen.kind === 'details' || (screen.kind === 'home' && !screen.q)) return;
    if (append && (screen.loading || (screen.nextOffset == null && !screen.continuation))) return;
    if (append && screen.dirty) {
      await query();
      return;
    }
    controller?.abort();
    controller = new AbortController();
    const version = ++requestVersion,
      current = screen,
      catalogVersion = generation;
    const keepListing = uploadRefresh && !current.loading && current.total != null;
    const previousPartial = current.partial,
      previousLimited = current.limited;
    const wasEmpty = !current.items.length;
    resetStatus();
    current.pageError = false;
    if (!append) {
      current.partial = false;
      current.limited = false;
    }
    current.loading = true;
    if (append || keepListing) renderTools();
    else renderResults();
    pageObserver.unobserve(sentinel);
    try {
      const query = {
        section: current.section,
        tab: current.tab,
        q: current.q,
        genre: current.genre,
        year: current.year,
        sort: current.sort,
        order: current.order,
        seed: current.seed,
        offset: append ? (current.nextOffset ?? current.items.length) : 0,
        ...(append && current.continuation ? { continuation: current.continuation } : {}),
      };
      if (current.parent) query.parent = current.parent;
      if (current.collection) query.collection = current.collection;
      let data;
      if (!current.section && !current.parent && !current.collection && !sections.length)
        data = {
          items: [demoItem].filter(x => x.title.toLowerCase().includes(current.q.toLowerCase())),
          total: 1,
          nextOffset: null,
        };
      else if (current.library?.linkedYouTube && current.tab === 'library' && !current.parent) {
        const sf = current.sourceFilter || 'all';
        const ytLib = current.library.linkedYouTube;
        const fetchUp = sf !== 'youtube' && (!append || current.upNextOffset != null);
        const fetchYt = sf !== 'saved' && (!append || current.ytNextOffset != null);
        const upOffset = append ? current.upNextOffset : 0;
        const ytOffset = append ? current.ytNextOffset : 0;
        const ytQuery = {
          section: ytLib.id,
          tab: 'library',
          q: current.q,
          sort: current.sort,
          order: current.order,
          seed: current.seed,
          offset: ytOffset,
          server: ytLib.serverId,
          ...(room ? { room } : {}),
        };
        const [upData, ytData] = await Promise.all([
          fetchUp
            ? request('library.browse', scoped({ ...query, offset: upOffset }), controller.signal)
            : Promise.resolve(null),
          fetchYt
            ? request('library.browse', ytQuery, controller.signal).catch(() => ({
                items: [],
                total: 0,
                nextOffset: null,
              }))
            : Promise.resolve(null),
        ]);
        if (version !== requestVersion || catalogVersion !== generation || current !== screen) return;
        if (!append) {
          current.upNextOffset = upData ? (upData.nextOffset ?? null) : null;
          current.ytNextOffset = ytData ? (ytData.nextOffset ?? null) : null;
          current.upTotal = upData ? (upData.total ?? upData.items?.length ?? 0) : 0;
          current.ytTotal = ytData ? (ytData.total ?? ytData.items?.length ?? 0) : 0;
        } else {
          if (upData) {
            current.upNextOffset = upData.nextOffset ?? null;
            if (upData.total != null) current.upTotal = upData.total;
          }
          if (ytData) {
            current.ytNextOffset = ytData.nextOffset ?? null;
            if (ytData.total != null) current.ytTotal = ytData.total;
          }
        }
        const mergedItems = [...(upData?.items || []), ...(ytData?.items || [])];
        if (current.sort === 'title') {
          const dir = current.order === 'desc' ? -1 : 1;
          mergedItems.sort((a, b) => dir * String(a.title || '').localeCompare(String(b.title || '')));
        } else if (current.sort === 'runtime') {
          const dir = current.order === 'desc' ? -1 : 1;
          mergedItems.sort((a, b) => dir * ((Number(a.duration) || 0) - (Number(b.duration) || 0)));
        } else if (current.sort === 'year') {
          const dir = current.order === 'asc' ? 1 : -1;
          mergedItems.sort((a, b) => dir * ((Number(a.year) || 0) - (Number(b.year) || 0)));
        } else if (current.sort === 'random') {
          const seed = String(current.seed || '0');
          const hash = key => {
            let h = 2166136261;
            const s = seed + ':' + key;
            for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
            return h >>> 0;
          };
          mergedItems.sort((a, b) => hash((a.serverId || '') + ':' + a.id) - hash((b.serverId || '') + ':' + b.id));
        } else {
          const dir = current.order === 'asc' ? 1 : -1;
          mergedItems.sort((a, b) => dir * ((Number(a.addedAt) || 0) - (Number(b.addedAt) || 0)));
        }
        const hasMore = current.upNextOffset != null || current.ytNextOffset != null;
        const baseCount = append ? current.items.length : 0;
        data = {
          ...(upData || ytData || {}),
          items: mergedItems,
          total: (sf === 'youtube' ? 0 : current.upTotal || 0) + (sf === 'saved' ? 0 : current.ytTotal || 0),
          nextOffset: hasMore ? baseCount + mergedItems.length : null,
        };
      } else data = await request('library.browse', scoped(query), controller.signal);
      if (version !== requestVersion || catalogVersion !== generation || current !== screen) return;
      // Use the complete child result, rather than the listing's season count.
      // A Specials folder counts as another season and keeps normal browsing.
      if (
        !append &&
        current.kind === 'show' &&
        !current.onlySeason &&
        !query.q &&
        !query.genre &&
        !query.year &&
        data.items.length === 1 &&
        data.items[0].type === 'season' &&
        data.nextOffset == null &&
        (data.total == null || data.total === 1)
      ) {
        current.onlySeason = data.items[0];
        current.parent = current.onlySeason.id;
        data = await request('library.browse', scoped({ ...query, parent: current.parent }), controller.signal);
      }
      if (version !== requestVersion || catalogVersion !== generation || current !== screen) return;
      const itemKey = x => (x.serverId || '') + ':' + x.id;
      const seen = new Set(append ? current.items.map(itemKey) : []),
        added = data.items.filter(x => {
          const k = itemKey(x);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      const sameListing =
        keepListing &&
        previousPartial === Boolean(data.partial) &&
        previousLimited === Boolean(data.limited) &&
        JSON.stringify(current.items) === JSON.stringify(added);
      if (!sameListing) current.items = append ? [...current.items, ...added] : added;
      current.total = data.total;
      current.nextOffset = data.nextOffset;
      current.continuation = data.continuation;
      current.partial = !!data.partial;
      current.limited = !!data.limited;
      if (data.source) current.source = data.source;
      if (!append) current.uploadRefreshPending = false;
      current.loading = false;
      if (append && !wasEmpty) {
        renderTools();
        added.forEach(tile);
        watchNextPage();
        setBusy(busy);
        void refreshRoomMedia();
      } else if (sameListing) {
        renderTools();
        watchNextPage();
      } else if (keepListing) {
        const anchor = scroll.captureAnchor();
        renderResults(true);
        if (anchor.scroll > 0) scroll.restoreAnchor(anchor);
      } else renderResults();
      renderBrowseStatus();
      void checkAvailability(added, current);
      if (!current.items.length && current.continuation && current.continuation !== query.continuation) {
        queueMicrotask(() => {
          if (version === requestVersion && current === screen) void loadPage(true);
        });
      }
    } catch (error) {
      if (version !== requestVersion || catalogVersion !== generation || error.name === 'AbortError') return;
      current.loading = false;
      current.pageError = true;
      if (append || keepListing) renderTools();
      else renderResults();
      signalError(error.message, () => void loadPage(append, { uploadRefresh }));
    }
  }
  function findLibrary(sectionId, serverId) {
    if (!sectionId) return undefined;
    const key = libraryKey({ id: sectionId, serverId });
    return sections.find(
      section => libraryKey(section) === key || (section.linkedYouTube && libraryKey(section.linkedYouTube) === key),
    );
  }
  // A page opened outside any library takes on its item's library, on the same server, as the current one.
  function adoptLibrary(current, full) {
    if (current.section || !full.section) return;
    const library = findLibrary(full.section, current.server ?? full.serverId);
    if (!library) return;
    current.section = library.id;
    current.library = library;
    current.server = full.serverId || library.serverId;
    renderTools();
  }
  let uploadTargets = new Map();
  let uploadIntake = null;
  let uploadTargetsVersion = 0;
  let refreshAfterPop = false;
  function canUseUploadsSection() {
    return Boolean(
      (uploadIntake?.files?.room && room) || uploadIntake?.files?.library || uploadIntake?.webLinks?.canFetch,
    );
  }
  function syncHomeUploadButtons() {
    for (const button of landing.querySelectorAll('[data-home-upload]')) {
      const hasTarget = uploadTargets.has(button.dataset.homeUpload);
      const hasSectionUpload =
        button.dataset.homeUploads === 'true' &&
        (canUseUploadsSection() || button.dataset.homeYoutube === 'true') &&
        Boolean(openUploadsDialog);
      button.hidden = !hasTarget && !hasSectionUpload;
    }
  }
  async function refreshUploadTargets() {
    if ((!fetchUploadTargets && !fetchUploadIntake) || !catalog) {
      uploadTargets = new Map();
      uploadIntake = null;
      syncHomeUploadButtons();
      if (screen) {
        renderTools();
        setBusy(busy);
      }
      return;
    }
    const ticket = ++uploadTargetsVersion;
    const [list, intake] = await Promise.all([
      fetchUploadTargets ? fetchUploadTargets() : Promise.resolve([]),
      fetchUploadIntake ? fetchUploadIntake(room) : Promise.resolve(null),
    ]);
    if (ticket !== uploadTargetsVersion) return;
    const next = new Map();
    for (const target of list || []) next.set((target.serverId || '') + '::' + target.libraryId, target);
    uploadTargets = next;
    if (intake) uploadIntake = intake;
    syncHomeUploadButtons();
    if (screen) {
      renderTools();
      setBusy(busy);
    }
  }
  // Both the room upload dialog and the library can remove a title. A saved
  // navigation entry must never restore controls for the deleted copy.
  function onUploadRemoved(item) {
    if (!screen || !catalog) return;
    const matches = entry => entry?.id === item.id && (!item.serverId || entry.serverId === item.serverId);
    const active = matches(screen.detail);
    const library = screen.library;
    for (const page of new Set([...homes.values(), ...visits.map(visit => visit?.screen), ...trail, screen])) {
      if (!page) continue;
      if (matches(page.detail)) {
        Object.assign(page, homeContext(), { detail: undefined });
      } else if (page.items?.some(matches)) {
        page.items = page.items.filter(entry => !matches(entry));
        page.dirty = true;
      }
    }
    if (active) {
      cancelReads();
      if (trail.length && visitIndex > 0) {
        refreshAfterPop = true;
        goHistory(-1);
      } else if (library) void chooseLibrary(library, 'library');
      else goHome();
    } else if (screen.dirty && !search.matches(':focus')) {
      renderResults();
      void loadPage(false, { uploadRefresh: true });
    } else if (screen.kind === 'home' && !screen.q) loadShelves();
    void refreshUploadTargets();
  }
  const details = libraryDetails({
    doc,
    overview,
    // Playback or queue membership can change after the details response. Keep
    // the server's other-room counts and any state not visible to this viewer.
    uploadUsage(item) {
      const usage = { ...item.usage };
      const player = getPlayer?.();
      if (!offline && player?.id && !player.staging) usage.playingHere = isNowPlaying(item, player);
      if (positionLabel && positionPage && !positionPage.mystery && !positionPending && !positionFailed)
        usage.queuedHere = positionIndex >= 0;
      if (usage.playingHere) usage.queuedHere = false;
      return usage;
    },
    node,
    button,
    picture,
    art,
    metadata,
    extras,
    runtime,
    playable,
    actions: {
      play: playButton,
      resume: resumeButton,
      queue: queueButton,
      suggest: suggestButton,
      download: downloadButton,
      schedule: scheduleButton,
      bulk: bulkButton,
      promoteUpload: promoteRoomUpload
        ? async item => {
            await promoteRoomUpload(item.promoteRoomId, item.id);
            void refreshUploadTargets();
            for (const visit of visits) {
              if (visit?.screen?.library?.source === 'uploads') visit.screen.uploadRefreshPending = true;
            }
            if (screen?.kind === 'details') await getDetails(item, screen);
          }
        : undefined,
      deleteUpload: deleteLibraryItem
        ? async item => {
            await deleteLibraryItem(item.serverId, item.id);
            onUploadRemoved(item);
          }
        : undefined,
    },
    can: {
      queue: !!addToQueue,
      suggest: !!suggestMedia,
      bulk: !!addBulkToQueue,
      schedule: () => !!scheduleItem && canSchedule(),
    },
    openItem: (...args) => openItem(...args),
    openParent: target => openParent(target),
  });
  const summary = item => details.render(item);
  async function getDetails(item, current) {
    detailController?.abort();
    detailController = new AbortController();
    const version = generation;
    try {
      const full =
        item.id === 'demo'
          ? demoItem
          : (
              await request(
                'library.item',
                scoped({ item: item.id, type: item.type, ...(item.serverId ? { server: item.serverId } : {}) }),
                detailController.signal,
              )
            ).item;
      if (version !== generation || screen !== current) return;
      current.detail = full;
      current.detailsLoaded = true;
      adoptLibrary(current, full);
      summary(full);
      setBusy(busy);
      void refreshRoomMedia();
      void checkAvailability([full], current);
    } catch (error) {
      if (version === generation && screen === current && error.name !== 'AbortError')
        signalError('Details could not load. ' + error.message, () => void getDetails(item, current));
    }
  }
  // `outside`: opened from elsewhere (the queue), so not inside the library on screen; the item's own
  // server answers, and its library becomes current once its details say which it is.
  async function openItem(item, { outside = false } = {}) {
    prefetchArt(item);
    if (!screen) screen = homeContext();
    prepareNavigation();
    screen.focusItem = item.id;
    trail.push(screen);
    const from = outside ? homeContext() : screen;
    const itemLibrary = from.library || findLibrary(item.section, item.serverId ?? from.server);
    screen = {
      ...context(itemLibrary, from.tab),
      title: item.title,
      kind: playable(item) ? 'details' : item.type,
      detail: item,
      sort: 'default',
    };
    if (item.serverId) screen.server = item.serverId;
    else if (!screen.section && from.server) screen.server = from.server;
    if (outside) screen.outside = true;
    if (item.type === 'collection') screen.collection = item.id;
    else if (!playable(item)) screen.parent = item.id;
    pushVisit();
    renderResults();
    scroll.position('instant', actionsBelow());
    void getDetails(item, screen);
    if (!playable(item)) await loadPage();
  }
  /** Whether a title just opened has its Play and queue buttons below the window. */
  function actionsBelow() {
    const row = host.querySelector('.library-detail-actions');
    return !!row?.offsetHeight && row.getBoundingClientRect().bottom > innerHeight;
  }
  // Going back to a show or season already on the way here restores it as it was left.
  function openParent(target) {
    const entry = [...trail]
      .reverse()
      .find(
        entry =>
          (entry.kind === target.type && entry.detail?.id === target.id) ||
          (target.type === 'season' && entry.onlySeason?.id === target.id),
      );
    if (entry) returnTo(entry);
    else void openItem(target);
  }
  function returnTo(entry) {
    const index = trail.indexOf(entry);
    if (index < 0) return;
    prepareNavigation();
    screen = entry;
    trail = trail.slice(0, index);
    pushVisit();
    restoreScreen(true);
  }
  function restoreScreen(reveal = false) {
    scroll.reserveHeight();
    screen.loading = false;
    renderResults();
    renderBrowseStatus();
    if (reveal) scroll.position();
    else if (screen.anchor?.id) scroll.restoreAnchor(screen.anchor);
    else {
      scroll.roomForScroll(screen.scroll);
      restoreScroll(screen.scroll);
    }
    const current = screen;
    requestAnimationFrame(() => {
      if (screen === current && current.focusItem)
        [...results.querySelectorAll('.library-tile')]
          .find(n => n.dataset.item === current.focusItem)
          ?.querySelector('.library-open')
          ?.focus({ preventScroll: true });
    });
    if (screen.detail && !screen.detailsLoaded) void getDetails(screen.detail, screen);
    else void checkAvailability(screen.detail ? [...screen.items, screen.detail] : screen.items, screen);
    if (!['details', 'home'].includes(screen.kind)) {
      if (screen.dirty) void query();
      else if (screen.uploadRefreshPending) void loadPage(false, { uploadRefresh: true });
      else if (!screen.items.length && screen.total == null) void loadPage();
    }
  }
  async function fetchFacets(library) {
    const read = (facetRead = Symbol());
    filterSection = library;
    facetFailed = false;
    filterStatus.textContent = 'Loading filters…';
    for (const [control, label] of [
      [genre, 'All genres'],
      [year, 'All years'],
    ]) {
      control.replaceChildren();
      option(control, '', label);
      control.disabled = true;
    }
    if (!library) {
      filterStatus.textContent = '';
      return;
    }
    const version = generation;
    try {
      const value = await request('library.filters', scoped({ section: library.id }), catalogController.signal);
      if (version !== generation || read !== facetRead) return;
      for (const [control, values] of [
        [genre, value.genres],
        [year, value.years],
      ]) {
        values.forEach(x => option(control, x.id, x.title));
        control.disabled = false;
      }
      // A library with no genres (a local one) offers only the filters it has.
      genreLabel.hidden = !value.genres.length;
      filterStatus.textContent = '';
      renderTools();
    } catch (error) {
      if (version === generation && read === facetRead && error.name !== 'AbortError') {
        facetFailed = true;
        filterStatus.textContent = 'Filters unavailable. Reopen to retry.';
      }
    }
  }
  async function chooseLibrary(library, tab = 'library') {
    if (
      screen?.kind === 'library' &&
      screen.library &&
      libraryKey(screen.library) === libraryKey(library) &&
      screen.tab === tab
    )
      return;
    prepareNavigation();
    trail = [];
    const saved = homes.get(JSON.stringify([libraryKey(library), tab]));
    screen = saved || context(library, tab);
    pushVisit();
    if (saved) restoreScreen(true);
    else {
      renderResults();
      scroll.position();
      void loadPage();
    }
    if (filterSection !== library) void fetchFacets(library);
  }
  async function query() {
    clearTimeout(timer);
    screen.dirty = false;
    screen.items = [];
    screen.nextOffset = null;
    screen.continuation = undefined;
    scroll.reserveHeight();
    const promise = loadPage();
    scroll.position();
    await promise;
  }
  previous.onclick = () => goHistory(-1);
  next.onclick = () => goHistory(1);
  home.onclick = goHome;
  search.oninput = () => {
    screen.q = search.value.trim();
    screen.dirty = true;
    clearTimeout(timer);
    if (screen.kind === 'home' && !screen.q) {
      screen.dirty = false;
      screen.items = [];
      screen.total = null;
      screen.nextOffset = null;
      screen.continuation = undefined;
      screen.loading = false;
      screen.partial = false;
      screen.limited = false;
      screen.pageError = false;
      cancelReads();
      renderResults();
      return;
    }
    timer = setTimeout(() => void query(), 220);
  };
  sort.onchange = () => {
    screen.sort = sort.value;
    screen.order = ['added', 'year'].includes(screen.sort) ? 'desc' : 'asc';
    if (screen.sort === 'random') screen.seed = newSeed();
    void query();
  };
  direction.onclick = () => {
    if (screen.sort === 'random') screen.seed = newSeed();
    else screen.order = screen.order === 'asc' ? 'desc' : 'asc';
    void query();
  };
  genre.onchange = () => {
    screen.genre = genre.value;
    void query();
  };
  year.onchange = () => {
    screen.year = year.value;
    void query();
  };
  filterButton.onclick = () => {
    filters.hidden = !filters.hidden;
    filterButton.setAttribute('aria-expanded', String(!filters.hidden));
    filterButton.classList.toggle('filter-active', !filters.hidden || !!(screen.genre || screen.year));
    if (!filters.hidden && (screen.library !== filterSection || facetFailed)) void fetchFacets(screen.library);
  };
  viewButtons.forEach(
    b =>
      (b.onclick = () => {
        if (view === b.dataset.view) return;
        const anchor = scroll.captureAnchor();
        scroll.reserveHeight();
        view = b.dataset.view;
        try {
          localStorage.setItem('uburoom-library-view', view);
        } catch {}
        renderResults(true);
        scroll.restoreAnchor(anchor);
      }),
  );
  function clearLinkPreview() {
    linkController?.abort();
    linkResolveVersion++;
    linkStatus.textContent = '';
    linkResults.replaceChildren();
    linkClear.hidden = true;
    linkBar.hidden = true;
  }
  async function resolveLink(rawUrl, targetServerId) {
    if (!catalog) return;
    const url = String(rawUrl || '').trim();
    if (!url) return;
    linkController?.abort();
    linkController = new AbortController();
    const resolveId = ++linkResolveVersion;
    const catalogVersion = generation;
    linkBar.hidden = false;
    linkClear.hidden = false;
    linkStatus.textContent = 'Resolving YouTube link…';
    linkResults.replaceChildren();
    try {
      const data = await request(
        'library.resolve',
        scoped({ url, ...(targetServerId ? { server: targetServerId } : {}) }),
        linkController.signal,
      );
      if (resolveId !== linkResolveVersion || catalogVersion !== generation) return;
      if (data.kind === 'playlist') {
        const plTitle = data.title || 'YouTube playlist';
        linkStatus.textContent =
          plTitle + ' · ' + (data.items?.length || 0) + (data.items?.length === 1 ? ' video' : ' videos');
        const bar = node('div', linkResults, undefined, 'library-link-playlist');
        const info = node('div', bar, undefined, 'library-link-playlist-info');
        node('strong', info, plTitle);
        if (data.channelTitle) node('span', info, data.channelTitle, 'hint');
        if (data.items?.length && addBulkToQueue && canAddQueue()) {
          const section = screen?.library;
          const bulkBtn = button(bar, 'Add playlist to queue', 'queue', 'primary library-queue-add');
          bulkBtn.dataset.queue = data.id;
          bulkBtn.dataset.queueItem = 'true';
          bulkBtn.append(node('span', null, `Add all ${data.items.length} to queue`));
          bulkBtn.onclick = () => {
            if (!bulkBtn.disabled) {
              void addBulkToQueue(
                {
                  id: data.id,
                  type: 'playlist',
                  title: plTitle,
                  serverId: data.items[0]?.serverId || targetServerId || section?.serverId || screen?.server,
                },
                bulkBtn,
              );
            }
          };
        }
        const grid = node('div', linkResults, undefined, 'library-link-grid library');
        for (const item of data.items || []) tile(item, { parent: grid, shape: 'landscape' });
      } else if (data.kind === 'video' && data.item) {
        linkStatus.textContent = '';
        const grid = node('div', linkResults, undefined, 'library-link-grid library');
        tile(data.item, { parent: grid, shape: 'landscape' });
        if (data.playlist?.url) {
          const rowHint = node('div', linkResults, undefined, 'library-link-playlist-hint');
          const plBtn = button(rowHint, 'Load full playlist', 'queue', 'quiet');
          plBtn.append(node('span', null, 'This link includes a playlist — load playlist instead'));
          plBtn.onclick = () => void resolveLink(data.playlist.url, targetServerId);
        }
      } else {
        linkStatus.textContent = 'Could not resolve that YouTube link.';
      }
      setBusy(busy);
    } catch (err) {
      if (resolveId !== linkResolveVersion || catalogVersion !== generation || err.name === 'AbortError') return;
      linkStatus.textContent = err.message || 'Could not resolve YouTube link.';
    }
  }
  linkClear.addEventListener('click', clearLinkPreview);
  retry.onclick = () => errorAction?.();
  let initialData = initialLibrary;
  async function setCatalog(account, guestRoom) {
    if (catalog?.account === account && catalog?.guestRoom === guestRoom) return;
    openingHome?.cancel();
    openingHome = account ? startup.beginMedia(host) : undefined;
    if (openingHome) {
      const opening = openingHome;
      opening.finished.then(reason => {
        if (openingHome !== opening) return;
        openingHome = undefined;
        if (reason !== 'cancelled' && screen?.kind === 'home' && !screen.q && !landing.hidden)
          startup.rememberHome(host);
      });
    }
    cancelAvailability();
    catalog = account ? { account, guestRoom } : undefined;
    room = undefined;
    roomRead?.abort();
    roomRead = roomData = undefined;
    roomReadAt = 0;
    roomChecked.clear();
    roomProgressRows.clear();
    progressFor = libraryProgress();
    generation++;
    requestVersion++;
    controller?.abort();
    detailController?.abort();
    linkController?.abort();
    linkResolveVersion++;
    clearTimeout(timer);
    catalogController?.abort();
    catalogController = new AbortController();
    shelfData = null;
    shelfRead = undefined;
    shelfAt = 0;
    shelves.clear();
    pictures.reset();
    homes.clear();
    sections = [];
    trail = [];
    screen = undefined;
    playing = undefined;
    testVideo = false;
    screen = homeContext();
    if (catalog) beginHistory();
    else historyEpoch = undefined;
    pageObserver.unobserve(sentinel);
    sentinel.hidden = true;
    host.style.minHeight = '';
    clearResults();
    landing.replaceChildren();
    landing.hidden = true;
    overview.replaceChildren();
    overview.hidden = true;
    choices.clear();
    chips.dataset.signature = '';
    chips.replaceChildren();
    chips.hidden = true;
    row.hidden = true;
    fitSearch();
    clearLinkPreview();
    results.hidden = true;
    scopeActions.dataset.signature = '';
    scopeActions.replaceChildren();
    scopeActions.hidden = true;
    sort.dataset.signature = '';
    resetStatus();
    if (catalog) signalNotice('Loading libraries…');
    footer.hidden = !catalog;
    count.hidden = !catalog;
    count.textContent = catalog ? 'Loading libraries…' : '';
    tools.hidden = true;
    navigationControls.forEach(n => {
      n.disabled = true;
    });
    direction.disabled = true;
    previous.disabled = next.disabled = true;
    genre.replaceChildren();
    year.replaceChildren();
    search.value = '';
    filterSection = undefined;
    filterStatus.textContent = '';
    filters.hidden = true;
    filterButton.classList.remove('filter-active');
    const bootstrap = initialData;
    initialData = undefined;
    const rows = initialShelves;
    initialShelves = undefined;
    if (!catalog) {
      uploadTargets = new Map();
      uploadIntake = null;
      return;
    }
    openingHome.wait('upload controls', refreshUploadTargets());
    if (!guestRoom && account === initialAccount && bootstrap) {
      if (rows) {
        shelfData = rows;
        shelfAt = Date.now();
      }
      const data = bootstrap;
      sections = combineSections(data.items || []);
      testVideo = !!data.testVideo;
      firstHome();
      return;
    }
    loadShelves();
    await loadSections(true);
  }
  function canAcceptFileDrop(event) {
    if (!openUploadsWithDraft || !catalog || doc.querySelector('dialog[open]')) return false;
    if (!event?.dataTransfer?.types?.includes('Files')) return false;
    return uploadTargets.size > 0 || Boolean((room && uploadIntake?.files?.room) || uploadIntake?.files?.library);
  }
  host.addEventListener('dragover', event => {
    if (!canAcceptFileDrop(event)) return;
    event.preventDefault();
    host.dataset.uploadDrop = 'true';
  });
  host.addEventListener('dragleave', event => {
    if (!host.contains(event.relatedTarget)) delete host.dataset.uploadDrop;
  });
  host.addEventListener('drop', event => {
    delete host.dataset.uploadDrop;
    if (!canAcceptFileDrop(event)) return;
    event.preventDefault();
    const files = event.dataTransfer.files;
    const error = videoDropError(files, ACCEPT);
    if (error) return signalError(error);
    const target =
      screen?.kind === 'library' && screen.library
        ? uploadTargets.get((screen.library.serverId || '') + '::' + screen.library.id)
        : undefined;
    void openUploadsWithDraft({ file: files[0], target });
  });

  if (initialData && initialAccount) void setCatalog(initialAccount);
  return {
    setCatalog,
    setRoom,
    setBusy,
    setOffline,
    refreshDownloads,
    openItem,
    async openYouTubeLink(rawUrl) {
      const ytSection = sections.find(section => section?.source === 'link' || section?.linkedYouTube);
      if (!ytSection) return false;
      await chooseLibrary(ytSection, 'library');
      const cleaned = String(rawUrl || '').trim();
      const targetServerId = ytSection.linkedYouTube?.serverId || ytSection.serverId;
      if (cleaned) await resolveLink(cleaned, targetServerId);
      else openUploadsDialog?.();
      return true;
    },
    reveal: (behavior, toTop) => scroll.position(behavior, toTop),
    refreshSuggestions: syncSuggestions,
    /** The watch night being planned started, ended or changed its titles. */
    refreshNight: () => setBusy(busy),
    refreshQueuePosition,
    refreshUploadTargets,
    onUploadRemoved,
    onLibraryUploaded: target => {
      void refreshUploadTargets();
      // A completion can arrive after the viewer leaves the destination. Refresh its saved pages when reopened.
      for (const page of new Set([...homes.values(), ...visits.map(visit => visit.screen), screen])) {
        if (
          page?.kind === 'library' &&
          page.tab === 'library' &&
          page.server === target.serverId &&
          page.section === target.libraryId
        ) {
          page.uploadRefreshPending = true;
          if (page === screen && !page.dirty) void loadPage(false, { uploadRefresh: true });
        }
      }
      if (screen?.kind === 'home') {
        if (screen.q) void loadPage(false, { uploadRefresh: true });
        else loadShelves();
      }
    },
    refreshShelves: () => {
      void refreshRoomMedia();
      if (screen?.kind === 'home') loadShelves();
    },
    /** Admin mode shows or hides the sync test video's card on Libraries home. */
    refreshAdmin: () => {
      if (screen?.kind !== 'home' || !testVideo) return;
      const existing = landing.querySelector('[data-play="demo"]')?.closest('.library-home-item');
      if (isAdmin() && !existing) {
        const { open } = homeCard(SYNC_CARD);
        open.dataset.action = 'play';
        open.dataset.play = 'demo';
        open.dataset.identity = SYNC_CARD.title;
        open.onclick = () => void play(demoItem);
        setBusy(busy);
      } else if (!isAdmin() && existing) {
        existing.remove();
      }
    },
  };
}
export { mount, homeCards, SYNC_CARD };
