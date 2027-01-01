import * as uburoomControls from '../watch-controls.js';
import * as uburoomIcons from '../icons.js';
import { closePictureInPicture } from '../watch-player-ui.js';
import { $ } from './page.js';
import { PHONE_LAYOUT, SINGLE_COLUMN_LAYOUT } from './breakpoints.js';
import { store } from './store.js';

/* Page layout: section panels and tabs, the drawer, theater, the phone player, fullscreen and Picture-in-Picture, and the Discord Activity layout. */
export function mount(host, deps) {
  // Move the actual shells so their controls, state and listeners stay shared.
  const sections = [
    // In the lobby and the lounge, Watch nights stands where the Room panel will be.
    ['room', 'Room', 'options-panel'],
    ['queue', 'Queue', 'queue-panel'],
    ['media', 'Media', 'library-panel'],
  ];
  let mobileSection;
  const sectionTabs = $('section-tabs') || document.createElement('nav');
  if (!sectionTabs.parentElement) {
    sectionTabs.id = 'section-tabs';
    sectionTabs.hidden = true;
    sectionTabs.setAttribute('role', 'tablist');
    sectionTabs.setAttribute('aria-label', 'Room sections');
    $('viewing-section').after(sectionTabs);
  }
  for (const [key, label, panel] of sections) {
    let tab = $('section-tab-' + key);
    if (!tab) {
      tab = document.createElement('button');
      tab.id = 'section-tab-' + key;
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', panel);
      tab.dataset.section = key;
      tab.append(
        uburoomIcons.icon(document, key === 'room' ? 'armchair-2' : key === 'queue' ? 'queue-cards' : 'clapperboard'),
      );
      tab.append(document.createTextNode(label));
      sectionTabs.append(tab);
    }
    tab.addEventListener('click', () => selectSection(key));
  }
  function revealQueue(pageTop) {
    requestAnimationFrame(() => {
      if (mobileSection !== 'queue' || sectionTabs.hidden || store.player.immersive) return;
      const layout = $('queue-layout');
      if (!layout?.clientWidth) return;
      if (pageTop !== undefined) window.scrollTo({ top: pageTop, behavior: 'instant' });
      const bounds = layout.getBoundingClientRect();
      // The inner list can retain the right row while the page itself hides it.
      const deep = layout.querySelector('.queue-now-playing[data-stuck="top"]');
      if (bounds.top + Math.min(deep ? layout.clientHeight : 200, layout.clientHeight) > innerHeight)
        sectionTabs.scrollIntoView({ block: 'start', behavior: 'instant' });
    });
  }
  function selectSection(key, focus = false) {
    if (mobileSection === 'queue' && key !== 'queue') deps.queueUI.rememberPosition();
    mobileSection = key;
    updateSectionTabs();
    if (key === 'queue') {
      deps.queueUI.restorePosition();
      revealQueue();
    }
    if (focus) $('section-tab-' + key).focus();
  }
  function updateSectionTabs() {
    // The drawer is one column at any size.
    const tabbed = store.player.immersive || store.player.layout === 'phone' || singleColumnLayout.matches;
    // On entry to the tabbed layout, keep an active editor in view. An
    // explicit tab change after that must still win over the previous focus.
    if (tabbed && sectionTabs.hidden) {
      const focused = sections.find(([, , id]) => $(id).contains(document.activeElement));
      if (focused) mobileSection = focused[0];
    }
    document.body.dataset.tabs = tabbed ? 'on' : 'off';
    if (!mobileSection && tabbed && store.identity.me)
      mobileSection = store.room.state && !store.room.state.durable ? 'media' : 'room';
    if (mobileSection === 'queue' && store.room.state && !store.room.state.durable) mobileSection = 'media';
    sectionTabs.hidden = !tabbed;
    // A guest's library is scoped to the live room, never the waiting area.
    const waitingGuest = !!store.identity.me?.guestRoomId && !store.room.state;
    $('section-tab-media').hidden = waitingGuest;
    if (waitingGuest && (!mobileSection || mobileSection === 'media'))
      mobileSection = store.lobby.lounge ? 'queue' : 'room';
    const nights = !$('nights-panel').hidden;
    for (const [key, , id] of sections) {
      const panel = $(key === 'room' && nights ? 'nights-panel' : id),
        tab = $('section-tab-' + key),
        active = key === (mobileSection || 'media');
      if (key === 'room' && tab.dataset.nights !== String(nights)) {
        tab.dataset.nights = String(nights);
        tab.setAttribute('aria-controls', panel.id);
        tab.replaceChildren(
          uburoomIcons.icon(document, nights ? 'calendar-event' : 'armchair-2'),
          nights ? 'Nights' : 'Room',
        );
      }
      tab.disabled = key === 'queue' && !!store.room.state && !store.room.state.durable;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      panel.classList.toggle('section-tab-inactive', tabbed && !active);
      if (tabbed) {
        panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', tab.id);
      } else {
        panel.removeAttribute('role');
        panel.removeAttribute('aria-labelledby');
      }
    }
  }
  uburoomControls.tabs(sectionTabs, {
    onSelect: tab => selectSection(tab.dataset.section, true),
  });
  const drawer = document.createElement('aside');
  drawer.id = 'drawer';
  drawer.classList.add('drawer');
  drawer.hidden = true;
  drawer.setAttribute('aria-label', 'Menu');
  document.body.append(drawer);
  const shells = [
    'account',
    'section-tabs',
    'nights-panel',
    'options-panel',
    'queue-panel',
    'library-panel',
    'night-planner',
    'status',
    'error',
    'diagnostic-actions',
    'acceleration-help',
  ].map(id => {
    const element = $(id),
      marker = document.createComment(id);
    element.before(marker);
    return { element, marker };
  });
  function toggleDrawer(show = drawer.hidden) {
    $('library-panel').classList.remove('panel-glow');
    show = !!show && store.player.immersive && !document.body.classList.contains('activity-pip');
    const parent = document.fullscreenElement === $('stage') ? $('stage') : document.body;
    if (drawer.parentElement !== parent) parent.append(drawer);
    parent.append($('drawer-close'));
    $('drawer-close').hidden = !show;
    drawer.hidden = !show;
    $('stage').classList.toggle('drawer-open', show);
    $('drawer-open').setAttribute('aria-expanded', String(show));
    deps.captions?.place();
  }
  function returnToVideo() {
    toggleDrawer(false);
    window.scrollTo({ top: 0, behavior: 'instant' });
    $('stage').focus({ preventScroll: true });
  }
  $('library-top').addEventListener('click', returnToVideo);
  function setTheater(enabled, remember = true) {
    store.player.theater = !deps.activity && store.player.layout !== 'phone' && !!enabled;
    document.body.classList.toggle('theater', store.player.theater);
    $('theater').setAttribute('aria-pressed', String(store.player.theater));
    $('theater').ariaLabel = store.player.theater ? 'Exit theater mode' : 'Theater mode';
    if (remember && !deps.activity) {
      try {
        localStorage.setItem('uburoom.watchMode', store.player.theater ? 'theater' : 'normal');
      } catch {}
    }
    updateViewingLayout();
  }
  // The phone layout follows the phone breakpoint, and stays while fullscreen lasts so rotating a phone does
  // not switch layouts under the video. One value in the store, mirrored to body[data-layout] for the CSS.
  const phoneLayout = matchMedia(PHONE_LAYOUT);
  const singleColumnLayout = matchMedia(SINGLE_COLUMN_LAYOUT);
  function placePrompts() {
    const inline = store.player.layout === 'phone' && !store.player.immersive && !document.fullscreenElement;
    const parent = $(inline ? 'viewing-section' : 'stage');
    for (const id of ['poll-card', 'human-check-prompt', 'break-card']) {
      const card = $(id);
      if (card.parentElement !== parent) parent.append(card);
    }
  }
  function updateMobilePlayer() {
    const mobile = phoneLayout.matches || (!!document.fullscreenElement && store.player.layout === 'phone');
    store.player.layout = mobile ? 'phone' : 'wide';
    document.body.dataset.layout = store.player.layout;
    placePrompts();
    if (mobile && store.player.theater && !store.player.immersive && !document.fullscreenElement)
      setTheater(false, false);
    updateSectionTabs();
  }
  function updateViewingLayout() {
    if (!store.player.immersive)
      document.documentElement.style.setProperty(
        '--watch-header-height',
        $('viewing-section').getBoundingClientRect().top + scrollY + 'px',
      );
  }
  const viewingLayoutObserver = new ResizeObserver(updateViewingLayout);
  viewingLayoutObserver.observe($('account'));
  viewingLayoutObserver.observe($('viewing-section'));
  window.addEventListener('scroll', () => document.body.classList.toggle('page-scrolled', scrollY > 0), {
    passive: true,
  });
  let queuePageTop;
  function updateFullscreenLayout() {
    const immersive = deps.activity || document.fullscreenElement === $('stage');
    const movingQueue = immersive !== store.player.immersive && mobileSection === 'queue' && !deps.activity;
    if (movingQueue && immersive) {
      queuePageTop = scrollY;
      deps.queueUI.rememberPosition();
    }
    store.player.immersive = immersive;
    const drawerOpen = !drawer.hidden;
    document.body.classList.toggle('immersive', store.player.immersive);
    placePrompts();
    for (const { element, marker } of shells) store.player.immersive ? drawer.append(element) : marker.after(element);
    $('drawer-open').hidden = $('drawer-close').hidden = !store.player.immersive;
    toggleDrawer(drawerOpen);
    placeRoomBar();
    updateSectionTabs();
    updateViewingLayout();
    if (movingQueue && !immersive) {
      deps.queueUI.restorePosition();
      revealQueue(queuePageTop);
    }
    if (!immersive) queuePageTop = undefined;
  }
  /** Shows the lobby (or the lounge) on the stage and Watch nights beside it, or the room and its panel. */
  function placeRoomBar() {
    $('room-bar').hidden = !store.identity.me && $('auth-overlay').hidden;
    // A removed guest's sign-in ended with their room: there is nothing left for them to choose.
    const lobbyHidden =
      !store.identity.me || Boolean(store.room.selected || store.identity.directRoomEntry) || !!store.lobby.guestEnded;
    const opening = $('room-lobby').hidden && !lobbyHidden;
    $('room-lobby').hidden = $('nights-panel').hidden = lobbyHidden;
    $('options-panel').hidden = !lobbyHidden || (!store.identity.me && $('auth-overlay').hidden);
    deps.lobbyEvents?.place(store.room.selected);
    updateSectionTabs();
    if (opening) {
      deps.lobbyStage?.render();
      // The nights list refreshes whenever the lobby comes back into view.
      if (store.connection.transport?.ready && store.identity.me?.durableRooms) void deps.lobbyEvents.refresh();
    }
  }
  function updatePipVisibility() {
    const noDocPipUbu = deps.surface.isUbuPlayer() && !deps.supportsDocPiP;
    $('pip').hidden = deps.activity || !deps.supportsPiP || noDocPipUbu;
  }
  function updateActivityLayout(event) {
    if (event) store.player.layoutMode = event.layout_mode;
    const pip =
      deps.activity &&
      (store.player.layoutMode === 1 ||
        (store.player.layoutMode === undefined && innerWidth <= 480 && innerHeight <= 300));
    document.body.classList.toggle('activity-pip', pip);
    if (pip) toggleDrawer(false);
    if (pip && $('account-dialog').open) $('account-dialog').close();
    if (pip) {
      store.player.playerUI?.reset();
      if ($('tracks-dialog').open) $('tracks-dialog').close();
    }
    updatePipVisibility();
  }
  document.body.classList.toggle('activity', deps.activity);
  $('fullscreen').hidden = $('theater').hidden = deps.activity;
  updatePipVisibility();
  if (deps.activity) {
    $('brand-link').href = '/' + location.search;
    $('brand-link').setAttribute('aria-label', 'uburoom watch');
    $('welcome').hidden = true;
  } else {
    $('brand-link').href = '/';
    $('brand-link').setAttribute('aria-label', 'uburoom watch');
  }
  updateMobilePlayer();
  phoneLayout.addEventListener('change', updateMobilePlayer);
  singleColumnLayout.addEventListener('change', updateMobilePlayer);
  setTheater(store.player.theater, false);
  updateFullscreenLayout();
  updateActivityLayout();
  let previousWidth = innerWidth;
  window.addEventListener('resize', () => {
    updateMobilePlayer();
    if (previousWidth !== innerWidth && mobileSection === 'queue') revealQueue();
    previousWidth = innerWidth;
    updateActivityLayout();
    deps.renderTransport();
  });
  for (const id of ['fullscreen', 'theater', 'notifications-toggle']) {
    $(id).addEventListener('click', event => {
      // Leave keyboard activation on the button. After a pointer click the
      // next Space belongs to playback, even if the controls have faded.
      if (event.detail && event.currentTarget.ownerDocument.activeElement === event.currentTarget)
        $('stage').focus({ preventScroll: true });
    });
  }
  $('theater').addEventListener('click', async () => {
    if (deps.activity) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        setTheater(true);
      } else setTheater(!store.player.theater);
    } catch (error) {
      deps.fail(error.message);
    }
  });

  let openingPiP = false;
  let restoreStage;
  function closeDocumentPiP() {
    const win = store.player.pipWindow;
    if (!win) return;
    restoreStage();
    closePictureInPicture(win);
  }
  async function togglePictureInPicture() {
    if (deps.activity || !deps.supportsPiP || openingPiP) return;
    if (store.player.pipWindow) return closeDocumentPiP();
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return;
    }
    if (!store.room.state?.mediaUrl || $('pip').disabled) return;

    if (deps.supportsDocPiP) {
      const stage = $('stage'),
        placeholder = $('pip-placeholder'),
        room = store.room.selected;
      const width = Math.min(Math.max(deps.surface.width() || stage.clientWidth || 640, 320), 1920);
      const height = Math.min(Math.max(deps.surface.height() || stage.clientHeight || 360, 180), 1080);
      openingPiP = true;
      let win;
      try {
        win = await window.documentPictureInPicture.requestWindow({
          width,
          height,
          preferInitialWindowPlacement: true,
        });
        if (document.fullscreenElement === stage) await document.exitFullscreen();
      } catch (error) {
        win?.close();
        throw error;
      } finally {
        openingPiP = false;
      }
      if (win.closed || room !== store.room.selected || !store.room.state?.mediaUrl || $('pip').disabled) {
        win.close();
        return;
      }
      for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) {
        win.document.head.append(sheet.cloneNode(true));
      }
      win.document.title = document.title || 'uburoom';
      const syncPipTheme = event => {
        win.document.documentElement.dataset.theme =
          event?.detail?.theme || document.documentElement.dataset.theme || 'dark';
      };
      syncPipTheme();
      window.addEventListener('uburoom-theme', syncPipTheme);
      win.document.body.className = 'pip-window';
      const sprite = document.getElementById('icon-sprite');
      if (sprite && !win.document.getElementById('icon-sprite'))
        win.document.body.append(win.document.importNode(sprite, true));
      win.document.addEventListener('keydown', deps.handleStageKeydown);
      restoreStage = () => {
        if (store.player.pipWindow !== win) return;
        window.removeEventListener('uburoom-theme', syncPipTheme);
        win.document.removeEventListener('keydown', deps.handleStageKeydown);
        win.removeEventListener('pagehide', restoreStage);
        restoreStage = undefined;
        store.player.playerUI.reset();
        deps.surface.beforeStageMove(window);
        placeholder.before(stage);
        store.player.pipWindow = null;
        placeholder.hidden = true;
        deps.observePlayerVisibility();
        deps.renderTransport();
        if (store.room.state?.ending) deps.renderEnding(store.room.state);
        if (document.activeElement === document.body || document.activeElement === $('pip-return'))
          stage.focus({ preventScroll: true });
      };
      win.addEventListener('pagehide', restoreStage);
      store.player.playerUI.reset();
      store.player.pipWindow = win;
      placeholder.hidden = false;
      deps.surface.beforeStageMove(win);
      win.document.body.append(stage);
      deps.observePlayerVisibility();
      deps.renderTransport();
    } else if (deps.supportsVideoPiP && deps.surface.canRequestVideoPiP()) {
      await deps.video.requestPictureInPicture();
      const tracks = store.room.state?.tracks;
      const hasSubtitles = !!tracks?.subtitleId;
      const subtitleTrack = tracks?.subtitles?.find(track => track.id === tracks.subtitleId);
      const isBurned =
        (tracks?.subtitleDelivery || subtitleTrack?.delivery || tracks?.subtitleMode || 'auto') === 'burn';
      if (hasSubtitles && !isBurned) {
        deps.toasts.show('pip-subtitles', {
          title: 'Subtitles in Picture-in-Picture',
          hint: 'Client subtitles require Document PiP or burn-in.',
          symbol: 'subtitles',
          duration: 8000,
          action: {
            label: 'Burn-in settings',
            run: () => {
              store.player.playerUI.openDialog('subtitle-mode');
            },
          },
        });
      }
    }
  }
  $('pip').addEventListener('click', () => {
    togglePictureInPicture().catch(error => deps.fail(error.message));
  });
  $('pip-return').addEventListener('click', closeDocumentPiP);
  deps.surface.addEventListener('enterpictureinpicture', () => {
    deps.renderTransport();
  });
  deps.surface.addEventListener('leavepictureinpicture', () => {
    deps.renderTransport();
  });
  $('drawer-open').addEventListener('click', () => {
    if (!store.player.immersive) return;
    toggleDrawer();
    if (!drawer.hidden) $('drawer-close').focus();
  });
  $('drawer-close').addEventListener('click', () => {
    toggleDrawer(false);
    $('drawer-open').focus();
  });
  // Pressing the picture closes the drawer. The player's own controls work beside it, and must not move mid-press.
  document.addEventListener('pointerdown', event => {
    if (
      !drawer.hidden &&
      !event.composedPath().some(node => ['drawer', 'drawer-open', 'drawer-close'].includes(node.id)) &&
      !event
        .composedPath()
        .some(
          node =>
            node instanceof HTMLDialogElement ||
            node.matches?.('button, .transport, .player-settings-menu, .viewer-telemetry-card, .room-tools-menu'),
        )
    ) {
      toggleDrawer(false);
      $('stage').focus({ preventScroll: true });
    }
  });
  deps.glyph('ending-exit', 'fullscreenExit');
  $('ending-exit').addEventListener('click', () => {
    if (document.fullscreenElement === $('stage')) $('fullscreen').click();
  });
  $('fullscreen').addEventListener('click', event => {
    // iPhones allow fullscreen only on the video itself, never on the player around it.
    if (!$('stage').requestFullscreen)
      return !deps.surface.isUbuPlayer() && deps.video.webkitEnterFullscreen
        ? deps.video.webkitEnterFullscreen()
        : deps.fail('This browser cannot go fullscreen.');
    (document.fullscreenElement ? document.exitFullscreen() : $('stage').requestFullscreen()).catch(error =>
      deps.fail(error.message),
    );
  });
  deps.surface.addEventListener('webkitbeginfullscreen', () => {
    if (deps.captions.nativeFullscreen(true))
      deps.toasts.show('native-fullscreen-subtitles', {
        title: 'Subtitles need burn-in here',
        hint: 'Choose Burn-in in Subtitle settings to see them in iPhone fullscreen.',
        symbol: 'subtitles',
      });
  });
  deps.surface.addEventListener('webkitendfullscreen', () => {
    deps.captions.nativeFullscreen(false);
  });
  document.addEventListener('fullscreenchange', () => {
    updateMobilePlayer();
    updateFullscreenLayout();
    deps.glyph('fullscreen', document.fullscreenElement ? 'fullscreenExit' : 'fullscreen');
    $('fullscreen').ariaLabel = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
  });
  return {
    closeDocumentPiP,
    drawer,
    placeRoomBar,
    returnToVideo,
    selectSection,
    toggleDrawer,
    updateActivityLayout,
    updatePipVisibility,
    updateSectionTabs,
  };
}
