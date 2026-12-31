import * as uburoomControls from '../watch-controls.js';
import * as uburoomDialogs from '../watch-dialogs.js';
import * as uburoomIcons from '../icons.js';
import * as uburoomUbumfa from '../ubumfa.js';
import { LOBBY, roomPath } from '../../shared/addresses.mjs';
import { landingRoom } from '../../shared/landing.mjs';
import { viewersLabel } from '../../shared/room-text.mjs';
import { $ } from './page.js';
import { store } from './store.js';

// Accept both the address shown in Share and the URL copied by its button.
// Only extract a local room code. Never navigate to the supplied address.
export function inviteInput(text, origin) {
  let value = String(text || '').trim();
  if (value.includes('/')) {
    try {
      const base = new URL(origin);
      const link = new URL(/^(?:https?:\/\/|\/)/i.test(value) ? value : base.protocol + '//' + value, base);
      if (link.origin !== base.origin || link.username || link.password) return;
      const path = /^\/join\/([^/]+)\/?$/.exec(link.pathname);
      if (!path) return;
      value = decodeURIComponent(path[1]);
    } catch {
      return;
    }
  }
  const match = /^([a-z]{6})[\s-]*([a-z]{6})$/i.exec(value);
  return match ? (match[1] + '-' + match[2]).toLowerCase() : undefined;
}

/* Outside a room and choosing one: the room list, waiting for a host, opening rooms, starting a separate room, library loads and invites. */
export function mount(host, deps) {
  // Someone who arrives for a watch night before a host opens its room waits in its
  // lounge (web/watch/lounge.js) and joins from there as soon as the room opens.
  let entering;
  // The room opening and the button that opened it both bring someone in: one join serves both.
  function selectRoom(id) {
    if (entering?.id !== id) {
      const current = { id, joined: enterRoom(id) };
      entering = current;
      const done = () => {
        if (entering === current) entering = undefined;
      };
      current.joined.then(done, done);
    }
    return entering.joined;
  }
  async function enterRoom(id) {
    if (store.lobby.lounge && store.lobby.lounge.roomId !== id) deps.lounge.leave();
    deps.time.clearTimeout(store.connection.disconnectGraceTimer);
    store.connection.disconnectGraceTimer = undefined;
    store.connection.disconnectExtended = false;
    deps.hideDisconnectToast();
    if (id === store.room.selected) return;
    if (store.lobby.switchingRoom) throw new Error('Wait for the room to open.');
    store.lobby.switchingRoom = true;
    const previous = store.room.selected;
    try {
      const exchange = deps.time.clock.begin();
      const hlsReady = deps.ensureHls().catch(() => {});
      let next;
      try {
        next = await deps.roomLink.join(id);
      } catch (error) {
        if (error?.status === 403) store.identity.viewerId = crypto.randomUUID();
        throw error;
      }
      if (next.format === 'hls') await hlsReady;
      if (next.id !== id) throw new Error('Room changed while opening. Try again.');
      deps.syncRoomUrl(id, next.slug);
      store.stream.qualityPending = false;
      store.connection.stateRequestSequence++;
      deps.time.clock.add(exchange, next.timing);
      const now = deps.time.mono(),
        revision = deps.time.observation.update(
          next.observationEpoch,
          deps.time.clock.read().serverTime ?? next.serverNow,
          now,
          now,
        );
      if (revision !== store.player.observationClockRevision) {
        store.player.observationBreak++;
        store.player.observationClockRevision = revision;
      }
      if ($('tracks-dialog').open) $('tracks-dialog').close();
      store.player.trackContext = undefined;
      deps.clearPlayer('room-select');
      store.room.selected = id;
      deps.direct?.leave();
      store.room.state = undefined;
      if (deps.journal?.roomId !== id) deps.journal?.clear?.();
      store.lobby.outside = undefined;
      deps.toasts.dismiss('room-removed');
      const entry = deps.startup.enterRoom();
      try {
        deps.applyState(next);
        entry.rendered();
      } catch (error) {
        entry.cancel();
        throw error;
      }
      deps.placeRoomBar();
      deps.fail(store.player.playbackError);
      void deps.reportReadiness();
      if (previous) void deps.roomLink.leave(previous).catch(() => {});
      if (store.player.immersive && !previous && store.room.state?.canBrowse && !store.room.state.mediaId)
        deps.toggleDrawer(true);
    } finally {
      store.lobby.switchingRoom = false;
    }
  }
  function renderRooms(host, rooms, join = id => selectRoom(id)) {
    const key = JSON.stringify([
      store.room.selected,
      rooms.map(room => [
        room.id,
        room.name,
        room.hostName,
        room.visibility,
        room.viewers,
        room.maxMembers,
        room.locked,
        room.members,
      ]),
    ]);
    if (host.dataset.roomList === key) return;
    host.dataset.roomList = key;
    uburoomControls.reconcileList(host, rooms, {
      key: room => String(room.id),
      empty: () => {
        const empty = document.createElement('span');
        empty.className = 'hint';
        empty.textContent = 'No active rooms';
        return empty;
      },
      create(entry) {
        const button = document.createElement('button');
        button.type = 'button';
        const visibilityIcon = entry.item.visibility === 'private' ? 'lock' : 'website';
        const iconEl = uburoomIcons.icon(document, visibilityIcon);
        const nameEl = document.createElement('span');
        nameEl.dataset.part = 'name';
        const countEl = document.createElement('span');
        countEl.dataset.part = 'count';
        button.append(iconEl, nameEl, uburoomIcons.icon(document, 'users'), countEl);
        button.addEventListener('click', () => entry.refs.join(entry.item.id).catch(error => deps.fail(error.message)));
        return { el: button, refs: { join, iconEl, visibilityIcon, nameEl, countEl } };
      },
      patch(entry) {
        const { el: button, item: room, refs } = entry;
        refs.join = join;
        const id = String(room.id);
        const visibilityIcon = room.visibility === 'private' ? 'lock' : 'website';
        if (button.dataset.roomId !== id) button.dataset.roomId = id;
        if (refs.visibilityIcon !== visibilityIcon) {
          const nextIcon = uburoomIcons.icon(document, visibilityIcon);
          refs.iconEl.replaceWith(nextIcon);
          refs.iconEl = nextIcon;
          refs.visibilityIcon = visibilityIcon;
        }
        if (button.dataset.visibilityIcon !== visibilityIcon) button.dataset.visibilityIcon = visibilityIcon;
        button.disabled = !!room.locked;
        const nameText = room.name || room.hostName;
        if (refs.nameEl.textContent !== nameText) refs.nameEl.textContent = nameText;
        const countText = room.maxMembers ? room.viewers + ' / ' + room.maxMembers : String(room.viewers);
        if (refs.countEl.textContent !== countText) refs.countEl.textContent = countText;
        const nextTitle = room.locked
          ? 'Private - No one can join'
          : room.members?.length
            ? room.members.join('\n')
            : 'No viewers yet';
        if (button.title !== nextTitle) button.title = nextTitle;
        const ariaLabel =
          (room.name || room.hostName) +
          (room.visibility === 'private' ? ', private' : '') +
          ', ' +
          room.viewers +
          ' viewers';
        if (button.getAttribute('aria-label') !== ariaLabel) button.setAttribute('aria-label', ariaLabel);
        const pressed = String(room.id === store.room.selected);
        if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
      },
    });
  }
  async function refreshRooms() {
    try {
      const { rooms } = await deps.call('rooms.list');
      applyRooms(rooms);
    } catch (error) {
      if (!store.room.state) $('lobby-error').textContent = error.message;
      throw error;
    }
  }
  // What the lobby's stage says above Join, when someone didn't simply leave.
  const OUTSIDE = {
    left: () => ({ action: 'Join' }),
    removed: () => ({ note: 'You were removed from the room', action: 'Join' }),
    lost: error => ({ note: 'You’re no longer in the room. ' + error.message, action: 'Join' }),
    unopened: error => ({
      note: (error.status === 429 ? 'The room is full. ' : 'The room didn’t open. ') + error.message,
      action: 'Try again',
    }),
  };
  /**
   * Someone is out of the room they were in, for any reason. The lobby is where they choose next; out of the
   * default room, it leads with that room so they can go back in, and says why they are out.
   * @param {keyof typeof OUTSIDE} reason @param {string} [roomId] @param {any} [error]
   * @returns {boolean} whether the lobby now says why, so nothing else needs to
   */
  function roomOutside(reason, roomId, error) {
    store.lobby.outside = roomId && roomId === store.identity.me?.defaultRoomId ? OUTSIDE[reason](error) : undefined;
    applyRooms(store.lobby.knownRooms);
    lostRoom = reason === 'lost' && roomId ? { id: roomId, message: error.message } : undefined;
    return !!store.lobby.outside;
  }
  /** Back into the default room, as the lobby's Join or Try again asks. */
  async function rejoinHome() {
    const id = store.identity.me.defaultRoomId;
    deps.toasts.dismiss('room-removed');
    // A join that failed may have been refused for this viewer's own identity.
    store.identity.viewerId = crypto.randomUUID();
    try {
      await selectRoom(id);
    } catch (error) {
      roomOutside('unopened', id, error);
    }
  }
  /** Takes someone who has just arrived to where the landing rule says, once per page load. */
  async function arrive() {
    if (store.lobby.arrived) return;
    store.lobby.arrived = true;
    const chosen = store.room.selected || store.lobby.lounge || (!deps.activity && location.pathname === LOBBY),
      home = chosen ? undefined : landingRoom(store.lobby.knownRooms);
    if (home) await selectRoom(home.id).catch(error => roomOutside('unopened', home.id, error));
  }
  let lostRoom;
  function applyRooms(rooms) {
    store.lobby.knownRooms = rooms;
    if (lostRoom && (store.room.selected || rooms.some(room => room.id === lostRoom.id && !room.locked))) {
      if (!store.room.selected && $('error').textContent === lostRoom.message) deps.fail('');
      lostRoom = undefined;
    }
    if (store.room.selected) deps.syncRoomUrl(store.room.selected);
    deps.renderElsewhere();
    $('lobby-error').textContent = '';
    renderRooms($('rooms'), rooms);
    if ($('room-dialog').open && roomChoice && !store.lobby.creating) renderRoomChoices(rooms);
    // Loss of room access is confirmed through the joined room's responses.
    if (store.room.selected && !store.connection.reconnecting && !store.lobby.switchingRoom) {
      const listed = rooms.find(room => room.id === store.room.selected);
      if (!listed || listed.locked) {
        deps.diagnostics.record('room-list-unavailable', {
          roomListState: listed?.locked ? 'locked' : 'missing',
          roomCount: rooms.length,
          connectionId: store.connection.transport?.connectionId,
          visibility: document.visibilityState,
        });
      }
    }
    deps.lobbyEvents?.render();
    $('status').textContent = '';
    $('create').hidden = !!store.room.selected;
    // A page still entering a room keeps the screen the server painted, and an offline video keeps its own.
    if (!store.room.selected && !store.identity.directRoomEntry && !store.room.state?.offlineLocal) {
      $('viewers').textContent = '';
      $('close-room').hidden = true;
      $('empty-browse').hidden = true;
      if ($('empty-share')) $('empty-share').hidden = true;
      $('details').textContent = '';
      $('title').textContent = 'Watch together';
      deps.lounge.render();
    }
    deps.placeRoomBar();
    deps.lobbyStage.render();
    deps.rooms.render();
    renderBrowsing();
    deps.renderVisibility();
  }
  function renderBrowsing() {
    const me = store.identity.me;
    const room = store.room.state?.canBrowse ? store.room.state.id : undefined;
    // Join first. The room determines the catalog scope and shelves require
    // the live connection. A failed join can still land in the lobby.
    const entering = store.identity.directRoomEntry && !store.room.state;
    const account = !entering && (!me?.guestRoomId || me.guestRoomId === room) ? me?.account?.id : undefined;
    $('library-panel').hidden = !account && $('auth-overlay').hidden && (!me || !!store.room.state || !!me.guestRoomId);
    deps.keepCatalog(me);
    void deps.library.setCatalog(account, account ? me.guestRoomId : undefined);
    deps.library.setRoom(account ? room : undefined, !!store.room.state?.managedRoomUploads);
    deps.library.setBusy(store.room.pending || store.connection.reconnecting);
  }
  function renderLibrary() {
    deps.library.setBusy(store.room.pending || store.connection.reconnecting);
  }
  async function loadLibraryItem(item, options = {}) {
    return deps.execute({
      action: 'media.load',
      args: {
        mediaId: item.id,
        ...(item.serverId ? { serverId: item.serverId } : {}),
        quality: item.id === 'demo' ? 'direct' : store.preferences.preferredQuality,
        ...options,
      },
    });
  }
  let roomChoice, roomChoiceOptions;
  /** Open rooms to join in place of starting one, when a video was picked from the lobby. */
  function renderRoomChoices(rooms) {
    const container = $('room-choices');
    const key = JSON.stringify([
      store.room.selected,
      rooms.map(room => [
        room.id,
        room.name,
        room.hostName,
        room.visibility,
        room.title,
        room.viewers,
        room.maxMembers,
        room.recovering,
        room.locked,
      ]),
    ]);
    if (container.dataset.roomList === key) return;
    container.dataset.roomList = key;
    uburoomControls.reconcileList(container, rooms, {
      key: room => String(room.id),
      empty: () => {
        const empty = document.createElement('p');
        empty.className = 'hint';
        empty.textContent = 'No open rooms.';
        return empty;
      },
      create(entry) {
        const row = document.createElement('div');
        row.className = 'saved-room';
        const copy = document.createElement('div'),
          name = document.createElement('strong'),
          info = document.createElement('p');
        const visibilityIcon = entry.item.visibility === 'private' ? 'lock' : 'website';
        const iconEl = uburoomIcons.icon(document, visibilityIcon);
        name.append(iconEl);
        info.className = 'hint';
        copy.append(name, info);
        const actions = document.createElement('div');
        actions.className = 'room-actions';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'quiet';
        button.append(uburoomIcons.icon(document, 'login'), 'Join');
        button.addEventListener('click', async () => {
          const room = entry.item;
          if (store.lobby.creating) return;
          store.lobby.creating = true;
          button.disabled = true;
          $('lobby-error').textContent = '';
          try {
            await selectRoom(room.id);
            if (!store.room.state || store.room.selected !== room.id)
              throw new Error('Room unavailable. Choose another room.');
            $('room-dialog').close('joined');
          } catch (error) {
            $('room-dialog-error').textContent = error.message;
          } finally {
            store.lobby.creating = false;
            button.disabled = !!entry.item.locked;
          }
        });
        actions.append(button);
        row.append(copy, actions);
        return {
          el: row,
          refs: {
            name,
            iconEl,
            visibilityIcon,
            nameVal: null,
            info,
            button,
          },
        };
      },
      patch(entry) {
        const { el: row, item: room, refs } = entry;
        const id = String(room.id);
        if (row.dataset.roomId !== id) row.dataset.roomId = id;
        const visibilityIcon = room.visibility === 'private' ? 'lock' : 'website';
        const nameVal = room.name || room.hostName || '';
        if (refs.visibilityIcon !== visibilityIcon || refs.nameVal !== nameVal) {
          if (refs.visibilityIcon !== visibilityIcon) {
            refs.iconEl = uburoomIcons.icon(document, visibilityIcon);
            refs.visibilityIcon = visibilityIcon;
          }
          refs.nameVal = nameVal;
          refs.name.replaceChildren(refs.iconEl, nameVal);
        }
        const infoText =
          (room.recovering ? 'Recovering · ' : '') +
          (room.title || 'Nothing playing') +
          (room.viewers ? ' · ' + viewersLabel(room.viewers) : '');
        if (refs.info.textContent !== infoText) refs.info.textContent = infoText;
        if (refs.button.dataset.joinRoom !== id) refs.button.dataset.joinRoom = id;
        refs.button.disabled = !!room.locked;
      },
    });
  }
  for (const btn of $('room-create-visibility-group')?.querySelectorAll('button') || []) {
    btn.prepend(uburoomIcons.icon(document, btn.dataset.value === 'private' ? 'lock' : 'website'));
  }
  for (const btn of $('room-settings-visibility-group')?.querySelectorAll('button') || []) {
    btn.prepend(uburoomIcons.icon(document, btn.dataset.value === 'private' ? 'lock' : 'website'));
  }
  const roomOptionHints = {
    public: 'Eligible viewers can find and join this room.',
    private: 'Hosts and invited viewers can join.',
    'host-control': 'Hosts control playback and the queue. Viewers have no controls.',
    'play-pause': 'Viewers can play, pause and suggest videos. Hosts control seeking and the queue.',
    queue: 'Viewers can use all playback and queue controls. Room management stays with hosts.',
    custom: 'Custom permissions. Selecting this option does not change any permissions.',
  };
  for (const group of [
    'room-create-visibility-group',
    'room-settings-visibility-group',
    'room-permission-preset-group',
  ]) {
    for (const button of $(group).querySelectorAll('button')) button.title = roomOptionHints[button.dataset.value];
  }
  store.lobby.roomNameDraft = '';
  store.lobby.roomVisibilityDraft = 'public';
  // The name it gets unless someone types another. Theirs already numbered, the server says once asked.
  let suggested = '';
  const typedName = () => ($('room-name').value.trim() === suggested ? '' : $('room-name').value.trim());
  function suggest(name) {
    const untouched = !store.lobby.roomNameDraft;
    suggested = name;
    if (!untouched || $('room-name').value === name) return;
    const selected = document.activeElement === $('room-name');
    $('room-name').value = name;
    if (selected) $('room-name').select();
  }
  $('room-name').addEventListener('input', () => {
    store.lobby.roomNameDraft = typedName();
  });
  /**
   * Starts a room beside the others. With a video picked from the lobby, an open room can be joined instead.
   * @param {any} [item] what to play once it opens @param {object} [options]
   */
  async function startRoom(item, options = {}) {
    const dialog = $('room-dialog');
    if (dialog.open || store.lobby.creating) return { status: 'cancelled' };
    const canCreate = store.identity.me?.canCreateRooms !== false;
    if (!canCreate && !item) return { status: 'cancelled' };
    deps.roomUI.clearDraft();
    roomChoice = item;
    roomChoiceOptions = options;
    $('room-dialog-error').textContent = '';
    const home = deps.rooms.homeName(),
      separate = !!home || !!store.room.selected;
    $('room-dialog-title').textContent = !canCreate
      ? 'Join a room'
      : separate
        ? 'Start a separate room'
        : 'Start a room';
    $('room-dialog-hint').textContent = !canCreate
      ? 'Join a room to watch together.'
      : (item ? item.title + ' starts once it opens. ' : '') +
        (home && !item
          ? deps.rooms.homeInSentence().replace(/^t/, 'T') + ' keeps going. This one gets its own link and queue.'
          : 'It gets its own link and queue.');
    $('room-create-form').hidden = $('room-dialog-footer').hidden = !canCreate;
    $('room-join').hidden = !item || (canCreate && !store.lobby.knownRooms?.length);
    $('room-join-title').hidden = !canCreate;
    if (item) {
      delete $('room-choices').dataset.roomList;
      renderRoomChoices(store.lobby.knownRooms);
    }
    const name = store.identity.me?.account?.name || store.identity.me?.name;
    suggested = name ? name + '’s room' : '';
    $('room-name').value = store.lobby.roomNameDraft || suggested;
    $('room-create-visibility').value = store.lobby.roomVisibilityDraft;
    $('room-keep').checked = false;
    syncCreateFormHints();
    const closed = new Promise(resolve =>
      dialog.addEventListener(
        'close',
        () => {
          roomChoice = undefined;
          roomChoiceOptions = undefined;
          resolve({ status: dialog.returnValue === 'cancel' || !dialog.returnValue ? 'cancelled' : 'applied' });
        },
        { once: true },
      ),
    );
    uburoomDialogs.open(dialog);
    if (canCreate) {
      $('room-name').focus();
      $('room-name').select();
      if (store.identity.me?.durableRooms)
        void deps
          .call('rooms.saved')
          .then(result => dialog.open && result.suggestedName && suggest(result.suggestedName))
          .catch(() => {});
    }
    return closed;
  }
  uburoomDialogs.register($('room-dialog'), {
    busy: () => store.lobby.creating,
    dirty: () =>
      !$('room-create-form').hidden &&
      (!!store.lobby.roomNameDraft || store.lobby.roomVisibilityDraft !== 'public' || $('room-keep').checked),
  });
  $('room-dialog-footer').addEventListener('submit', event => {
    event.preventDefault();
    if (!store.lobby.creating) void createRoom().catch(error => deps.fail(error.message));
  });
  async function createRoom(advanced = deps.roomUI.draftOptions()) {
    if (store.lobby.creating) return;
    store.lobby.creating = true;
    uburoomControls.busy($('room-create'), true, { label: 'Starting room…' });
    try {
      const name = typedName();
      const created = await deps.call('rooms.create', {
        args: {
          ...advanced,
          visibility: $('room-create-visibility').value,
          ...(store.identity.me?.durableRooms ? { keepEmpty: $('room-keep').checked } : {}),
          ...(name ? { name, isCustom: true } : { name: undefined, isCustom: false }),
        },
      });
      await selectRoom(created.id);
      if (store.room.selected !== created.id || !store.room.state) throw new Error('Room unavailable. Try again.');
      const item = roomChoice,
        opts = roomChoiceOptions;
      store.lobby.roomNameDraft = '';
      store.lobby.roomVisibilityDraft = 'public';
      $('room-dialog').close('created');
      deps.roomUI.clearDraft();
      renderLibrary();
      if (item) {
        const result = await loadLibraryItem(item, opts);
        if (result?.status !== 'applied') throw new Error('Playback was not accepted; try again from the library.');
        deps.returnToVideo();
      }
    } catch (error) {
      if ($('room-dialog').open) $('room-dialog-error').textContent = error.message;
      else deps.fail(error.message);
      if (advanced && Object.keys(advanced).length) throw error;
    } finally {
      store.lobby.creating = false;
      uburoomControls.busy($('room-create'), false);
    }
  }
  /** More options edited the room before it exists: the short form follows. */
  function draftEdited(options) {
    store.lobby.roomNameDraft = options.name === suggested ? '' : options.name;
    $('room-name').value = options.name;
    $('room-create-visibility').value = store.lobby.roomVisibilityDraft = options.visibility;
    $('room-keep').checked = options.keepEmpty;
    syncCreateFormHints();
  }
  for (const id of ['create', 'lobby-create']) $(id).addEventListener('click', () => void startRoom());
  for (const id of ['room-dialog-close', 'room-create-cancel'])
    $(id).addEventListener('click', () => uburoomDialogs.close($('room-dialog'), 'cancel'));
  $('room-create').addEventListener('click', () => void createRoom().catch(error => deps.fail(error.message)));
  const VISIBILITY_HINTS = {
    public: 'Members see it in the list of rooms.',
    private: 'Only people you invite can find it.',
  };
  uburoomControls.reserveHint($('room-create-visibility-hint'), VISIBILITY_HINTS);
  function syncCreateFormHints() {
    $('room-create-visibility-hint').textContent =
      VISIBILITY_HINTS[$('room-create-visibility').value] || VISIBILITY_HINTS.public;
  }
  uburoomControls.content($('room-create-settings'), {
    icon: 'settings',
    label: 'More options',
    responsive: false,
  });
  $('room-create-settings').title = 'Configure this room before it starts';
  $('room-create-settings').addEventListener('click', () =>
    deps.roomUI.openDraft({
      name: $('room-name').value.trim() || suggested,
      visibility: $('room-create-visibility').value,
      keepEmpty: $('room-keep').checked,
    }),
  );
  $('room-create-visibility').addEventListener('change', () => {
    store.lobby.roomVisibilityDraft = $('room-create-visibility').value;
    syncCreateFormHints();
  });
  // Media fills the window for choosing from, unless that would take a video off the screen.
  const revealMedia = () => {
    const { state } = store.room;
    deps.library.reveal(
      'smooth',
      !(state?.mediaId || state?.mediaUrl || state?.offlineLocal || state?.peerRoom?.media),
    );
  };
  /** Points out the panel a button just brought up. */
  function glow(panel) {
    panel.classList.remove('panel-glow');
    void panel.offsetWidth;
    panel.classList.add('panel-glow');
  }
  for (const panel of [$('library-panel'), $('night-planner')])
    panel.addEventListener('animationend', event => {
      if (event.animationName === 'panel-glow') panel.classList.remove('panel-glow');
    });
  /** Brings Media into view beside the watch night planner, and points out the planner. */
  function showPlanner() {
    glow($('night-planner'));
    $('room-column').scrollTop = 0;
    if (store.player.immersive) deps.toggleDrawer(true);
    deps.selectSection('media');
    if (store.player.immersive) return;
    // The tabs start the page, so the posters have the room above the docked planner.
    if (!$('section-tabs').hidden) $('section-tabs').scrollIntoView({ block: 'start', behavior: 'smooth' });
    else revealMedia();
  }
  /** Where a night just planned can be seen: its room's queue, or the nights list. One that is on is up on the stage. */
  function showNight(roomId, { watch = false } = {}) {
    if (watch && !store.player.immersive) $('stage').scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (!$('section-tabs').hidden) deps.selectSection(store.room.selected === roomId ? 'queue' : 'room');
  }
  function browseMedia() {
    if (store.player.immersive) {
      deps.toggleDrawer(true);
      deps.selectSection('media');
    } else {
      deps.selectSection('media');
      revealMedia();
    }
    glow($('library-panel'));
  }
  if (!$('empty-browse').querySelector('svg')) $('empty-browse').prepend(uburoomIcons.icon(document, 'media'));
  $('empty-browse').addEventListener('click', browseMedia);
  async function leaveToLobby() {
    const id = store.room.selected;
    if (!id || $('close-room').disabled) return false;
    $('close-room').disabled = true;
    try {
      await deps.roomLink.leave(id);
      if (store.room.selected !== id) return false;
      store.room.selected = undefined;
      roomOutside('left', id);
      deps.unavailable('', 'leave');
      await refreshRooms();
      return !store.room.selected;
    } catch (error) {
      deps.fail(error.message);
      return false;
    } finally {
      $('close-room').disabled = !store.room.selected;
      renderLibrary();
    }
  }
  $('close-room').addEventListener('click', () => void leaveToLobby());
  $('admin-end-room').addEventListener('click', () => {
    if (store.room.state?.adminMode) void deps.roomUI.open(store.room.state.id, 'manage');
  });
  $('refresh').addEventListener('click', () => refreshRooms().catch(error => deps.fail(error.message)));
  // Room invites: /join/<code> or a code typed on the sign-in screen. People the
  // server already admits go straight to the room; others may join as guests when
  // the room allows it.
  function inviteCode(text) {
    const letters = String(text || '')
      .toLowerCase()
      .replace(/[^a-z]/g, '');
    return letters.length === 12 ? letters.slice(0, 6) + '-' + letters.slice(6) : undefined;
  }
  function inviteCodeError(message) {
    $('invite-code-error').textContent = message;
    $('invite-code').setAttribute('aria-invalid', String(!!message));
  }
  function showInviteCodeBox() {
    $('invite-code-form').hidden = false;
    $('invite-code').oninput = () => inviteCodeError('');
    $('invite-code-form').onsubmit = event => {
      event.preventDefault();
      const code = inviteInput($('invite-code').value, location.origin);
      if (!code) {
        inviteCodeError('That isn’t a link for this server or a code like ubumfa-ogdave.');
        $('invite-code').focus();
        return;
      }
      location.assign('/join/' + code);
    };
  }
  async function inviteEntry(discordButton, code, showJellyfin) {
    const show = (title, message) => {
      $('auth-loading').hidden = true;
      $('welcome').hidden = false;
      document.body.classList.remove('auth-pending');
      $('empty-title').textContent = title;
      $('empty-hint').textContent = '';
      $('entry-status').textContent = message;
      $('entry-form').hidden = true;
      $('entry-recheck').hidden = true;
      $('entry-plex-activity').hidden = true;
    };
    const signIn = visible => {
      for (const button of [discordButton, $('plex-login')])
        button.href =
          button.href.split('?')[0] + '?return=' + encodeURIComponent('/join/' + code + deps.lounge.nightQuery());
      discordButton.hidden = !visible.discord;
      $('plex-login').hidden = !visible.plex;
      $('account-sign-in-open').hidden = !visible.accounts;
      showJellyfin(visible.jellyfin || []);
    };
    const enter = room => location.replace(roomPath(room) + deps.lounge.nightQuery());
    const joinFailed = error => {
      if (error.status !== 404) {
        $('entry-status').textContent = error.message;
        return;
      }
      $('guest-join').hidden = true;
      signIn({});
      show('Invite unavailable', error.message);
      showInviteCodeBox();
      $('invite-code').focus();
    };
    if (!code) {
      signIn({});
      show('Invite code not recognized', 'An invite code is two six-letter words, like ubumfa-ogdave.');
      showInviteCodeBox();
      return;
    }
    let preview;
    try {
      preview = await deps.api('/api/watch/invite', { action: 'preview', code });
    } catch (error) {
      signIn({});
      show('Invite unavailable', error.message);
      showInviteCodeBox();
      return;
    }
    if (preview.guest) return enter(preview.room);
    const access = preview.access || preview.providers || store.identity.config.access || {};
    const providers = {
      discord:
        access.discord !== false && !!preview.providers.discord && store.identity.config.access?.discord !== false,
      plex:
        !!access.plex &&
        !!preview.providers.plex &&
        store.identity.config.unifiedAccounts &&
        store.identity.config.plexSignIn,
      accounts: !!access.accounts && !!store.identity.config.unifiedAccounts,
      jellyfin: access.jellyfin || store.identity.config.access?.jellyfin || [],
    };
    if (preview.member || (preview.signedIn && preview.guestsAllowed)) {
      show(
        'Joining ' + preview.room.name,
        (preview.signedIn ? 'Signed in as ' + preview.name + '. ' : '') + 'Joining the room…',
      );
      signIn({});
      try {
        enter((await deps.api('/api/watch/invite', { action: 'join', code })).room);
      } catch (error) {
        joinFailed(error);
      }
      return;
    }
    signIn(providers);
    if (!preview.guestsAllowed) {
      show(
        'Join ' + preview.room.name,
        'Sign in with an account that can join this server. This room isn’t taking guests right now.',
      );
      return;
    }
    if (preview.signInRequired) {
      show(
        'Join ' + preview.room.name,
        providers.jellyfin.length || providers.accounts
          ? 'Sign in to join this room.'
          : 'Sign in with Discord or Plex to join as a guest.',
      );
      return;
    }
    show('Join ' + preview.room.name + ' as a guest', 'Pick a name to show in the room.');
    // A room invite asks for the name first, above the ways in.
    $('entry-ways').before($('guest-join'));
    $('guest-join').hidden = false;
    const name = $('guest-name'),
      roll = $('guest-name-roll');
    if (!roll.firstChild)
      uburoomControls.content(roll, { label: 'New random name', icon: 'arrows-shuffle', iconOnly: true });
    const rollName = () => {
      name.value = uburoomUbumfa.ubunym().fullName;
    };
    if (!name.value) rollName();
    roll.onclick = rollName;
    $('guest-join').onsubmit = async event => {
      event.preventDefault();
      const button = $('guest-join-submit');
      button.disabled = true;
      try {
        enter((await deps.api('/api/watch/invite', { action: 'join', code, name: name.value })).room);
      } catch (error) {
        joinFailed(error);
        button.disabled = false;
      }
    };
  }
  // A guest only ever sees their own room.
  function guestRoomClosed() {
    $('auth-loading').hidden = $('auth-overlay').hidden = true;
    document.body.classList.remove('auth-pending');
    $('empty-title').textContent = 'This room isn’t open right now';
    $('empty-hint').textContent = 'You can join once a host opens it again.';
    for (const id of ['lobby-create', 'lobby-saved', 'create', 'saved', 'choose-room', 'room-bar'])
      if ($(id)) $(id).hidden = true;
  }
  return {
    applyRooms,
    startRoom,
    createRoom,
    draftEdited,
    guestRoomClosed,
    inviteCode,
    inviteEntry,
    loadLibraryItem,
    refreshRooms,
    renderBrowsing,
    renderLibrary,
    leaveToLobby,
    rejoinHome,
    renderRooms,
    roomOutside,
    arrive,
    selectRoom,
    showInviteCodeBox,
    browseMedia,
    showPlanner,
    showNight,
  };
}
