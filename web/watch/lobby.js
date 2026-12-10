import * as uburoomControls from '../watch-controls.js';
import * as uburoomDialogs from '../watch-dialogs.js';
import * as uburoomIcons from '../icons.js';
import * as uburoomUbumfa from '../ubumfa.js';
import { landingRoom } from '../../shared/landing.mjs';
import { lobbyArt } from './lobby-art.js';
import { $ } from './page.js';
import { store } from './store.js';

/* Outside a room and choosing one: the room list, waiting for a host, opening rooms, the room chooser and new-room form, library loads and invites. */
export function mount(host, deps) {
  // Someone who arrives for a watch night before a host opens its room waits in its
  // lounge (web/watch/lounge.js) and joins from there as soon as the room opens.
  async function selectRoom(id) {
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
      store.room.state = undefined;
      if (deps.journal?.roomId !== id) deps.journal?.clear?.();
      store.lobby.outside = undefined;
      deps.toasts.dismiss('room-removed');
      deps.applyState(next);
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
  const COME_BACK = 'You can come back when you’re ready.';
  const OUTSIDE = {
    left: () => ({ title: 'You left the room', hint: COME_BACK, action: 'Rejoin room' }),
    removed: () => ({ title: 'You were removed from the room', hint: COME_BACK, action: 'Rejoin room' }),
    lost: error => ({ title: 'You’re no longer in the room', hint: error.message, action: 'Rejoin room' }),
    unopened: error => ({
      title: error.status === 429 ? 'The room is full' : 'The room didn’t open',
      hint: error.message,
      action: 'Try again',
    }),
  };
  /**
   * Someone is out of the room they were in, for any reason. Out of the default room, they stay on its stage,
   * free to browse, until they ask to go back in. Out of any other room, the lobby is where they choose next.
   * @param {keyof typeof OUTSIDE} reason @param {string} [roomId] @param {any} [error]
   * @returns {boolean} whether the stage now says why, so nothing else needs to
   */
  function roomOutside(reason, roomId, error) {
    store.lobby.outside = undefined;
    if (roomId && roomId === store.identity.me?.defaultRoomId) {
      store.lobby.outside = OUTSIDE[reason](error);
      uburoomControls.content($('empty-rejoin'), { icon: 'login', label: store.lobby.outside.action });
    }
    applyRooms(store.lobby.knownRooms);
    return !!store.lobby.outside;
  }
  $('empty-rejoin').addEventListener('click', async () => {
    store.lobby.outside = undefined;
    deps.toasts.dismiss('room-removed');
    // A join that failed may have been refused for this viewer's own identity.
    store.identity.viewerId = crypto.randomUUID();
    $('empty-rejoin').disabled = true;
    try {
      await selectRoom(store.identity.me.defaultRoomId);
    } catch (error) {
      roomOutside('unopened', store.identity.me.defaultRoomId, error);
    } finally {
      $('empty-rejoin').disabled = false;
    }
  });
  /** Takes someone who has just arrived to where the landing rule says, once per page load. */
  async function arrive() {
    if (store.lobby.arrived) return;
    store.lobby.arrived = true;
    const home = store.room.selected || store.lobby.lounge ? undefined : landingRoom(store.lobby.knownRooms);
    if (home) await selectRoom(home.id).catch(error => roomOutside('unopened', home.id, error));
  }
  function applyRooms(rooms) {
    store.lobby.knownRooms = rooms;
    if (store.room.selected) deps.syncRoomUrl(store.room.selected);
    $('lobby-error').textContent = '';
    renderRooms($('rooms'), rooms);
    if ($('room-dialog').open && !store.lobby.creating) {
      renderRoomChoices(rooms);
    }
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
    if (!$('room-lobby').hidden) renderRoomChoices(rooms, $('lobby-rooms'));
    deps.lobbyEvents?.render();
    $('status').textContent =
      !store.lobby.outside && !store.room.selected && rooms.length ? 'Choose an active room or create your own.' : '';
    $('create').textContent = 'New room';
    $('create').hidden = !!store.room.selected;
    // A page still entering a room keeps the screen the server painted.
    if (!store.room.selected && !store.identity.directRoomEntry) {
      $('viewers').textContent = '';
      $('close-room').hidden = true;
      $('empty-browse').hidden = true;
      if ($('empty-share')) $('empty-share').hidden = true;
      $('details').textContent = '';
      if (store.lobby.outside) {
        $('title').textContent = rooms.find(room => room.isDefault)?.name || 'Room';
        $('empty-title').textContent = store.lobby.outside.title;
        $('empty-hint').textContent = store.lobby.outside.hint;
      } else {
        $('title').textContent = 'Watch together';
        $('empty-title').textContent = 'Join or create a room';
        $('empty-hint').textContent = rooms.length
          ? 'Choose an active room or create your own.'
          : 'No active rooms. Start one to watch together.';
      }
      deps.lounge.render();
    }
    deps.placeRoomBar();
    renderBrowsing();
    deps.renderVisibility();
  }
  function renderBrowsing() {
    const me = store.identity.me;
    const room = store.room.state?.canBrowse ? store.room.state.id : undefined;
    const account = !me?.guestRoomId || me.guestRoomId === room ? me?.account?.id : undefined;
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
  function renderRoomChoices(rooms, container = $('room-choices')) {
    const lobby = container.id === 'lobby-rooms';
    // One row per room: an open room's night is its card in Upcoming (web/watch-lobby-events.js).
    if (lobby) {
      const nights = new Set(
        (deps.lobbyEvents?.events() || []).filter(event => event.active).map(event => event.roomId),
      );
      rooms = rooms.filter(room => !nights.has(room.id));
    }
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
        room.art,
      ]),
    ]);
    if (container.dataset.roomList === key) return;
    container.dataset.roomList = key;
    uburoomControls.reconcileList(container, rooms, {
      key: room => String(room.id),
      empty:
        container.id !== 'lobby-rooms'
          ? () => {
              const empty = document.createElement('p');
              empty.className = 'hint';
              empty.textContent = 'No active rooms. Create a new room or reopen one of yours.';
              return empty;
            }
          : undefined,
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
        // In the lobby a row leads with what the room is playing.
        const art = lobby ? lobbyArt(document, { fetchArtwork: deps.fetchArtwork, icon: 'film' }) : undefined;
        const main = art ? document.createElement('div') : copy;
        if (art) {
          main.className = 'lobby-row-main';
          main.append(art.element, copy);
        }
        const actions = document.createElement('div');
        actions.className = 'room-actions';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'quiet';
        button.addEventListener('click', async () => {
          const room = entry.item;
          const currentRoom = container.id === 'room-choices' && room.id === store.room.selected;
          if (currentRoom) {
            $('room-dialog').close('cancel');
            return;
          }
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
            $(container.id === 'lobby-rooms' ? 'lobby-error' : 'room-dialog-error').textContent = error.message;
          } finally {
            store.lobby.creating = false;
            button.disabled = !!entry.item.locked;
          }
        });
        actions.append(button);
        row.append(main, actions);
        return {
          el: row,
          refs: {
            name,
            iconEl,
            visibilityIcon,
            nameVal: null,
            info,
            button,
            btnCurrentRoom: null,
            loginIcon: null,
            art,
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
          (room.title || 'No video selected') +
          ' · ' +
          room.viewers +
          ' / ' +
          (room.maxMembers || 20) +
          ' people';
        if (refs.info.textContent !== infoText) refs.info.textContent = infoText;
        refs.art?.update({ art: room.art });
        const currentRoom = container.id === 'room-choices' && room.id === store.room.selected;
        if (refs.button.dataset.joinRoom !== id) refs.button.dataset.joinRoom = id;
        if (refs.btnCurrentRoom !== currentRoom) {
          refs.btnCurrentRoom = currentRoom;
          if (!currentRoom) {
            refs.loginIcon ??= uburoomIcons.icon(document, 'login');
            refs.button.replaceChildren(refs.loginIcon, 'Join');
          } else {
            refs.button.replaceChildren('Cancel');
          }
        }
        refs.button.disabled = !currentRoom && !!room.locked;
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
    'play-pause': 'Viewers can play and pause. Hosts control seeking, video choice and the queue.',
    queue: 'Viewers can use all playback and queue controls. Room management stays with hosts.',
    custom: 'Custom permissions. Selecting this option does not change any permissions.',
  };
  for (const group of [
    'room-create-visibility-group',
    'room-create-preset-group',
    'room-settings-visibility-group',
    'room-permission-preset-group',
  ]) {
    for (const button of $(group).querySelectorAll('button')) button.title = roomOptionHints[button.dataset.value];
  }
  $('room-name').placeholder = uburoomUbumfa.roomName();
  store.lobby.roomNameDraft = '';
  store.lobby.roomVisibilityDraft = 'public';
  store.lobby.roomPresetDraft = 'host-control';
  $('room-create-visibility').addEventListener('change', event => {
    store.lobby.roomVisibilityDraft = event.target.value;
  });
  $('room-name').addEventListener('input', event => {
    store.lobby.roomNameDraft = event.target.value;
  });
  function roomChooserSection(section) {
    $('room-create-form').hidden = section !== 'new';
    $('room-create-actions').hidden = section !== 'new';
    $('room-dialog-footer').hidden = section !== 'new';
    $('room-join').hidden = section !== 'active';
    $('room-reopen').hidden = section !== 'saved' || !store.identity.me?.durableRooms;
    $('room-chooser-nav').hidden = section === 'new';
    $('room-chooser-new').hidden = section === 'new';
    $('room-create-back').hidden = section !== 'new' || !store.identity.me?.durableRooms;
    $('room-dialog-title').textContent = section === 'new' ? 'New room' : 'Rooms';
    for (const [id, value] of [
      ['room-show-active', 'active'],
      ['room-show-saved', 'saved'],
    ])
      $(id).setAttribute('aria-pressed', String(section === value));
    $('room-show-saved').hidden = !store.identity.me?.durableRooms;
    $('room-dialog-hint').textContent = roomChoice
      ? 'Create a room to watch ' +
        roomChoice.title +
        '. Joining follows current playback; reopening restores the saved video.'
      : section === 'new'
        ? 'Choose a name and who can join.'
        : 'Choose an active room or restore one of your saved rooms.';
  }
  let openedAsNew = false;
  async function chooseRoom(item, section = 'active', options = {}) {
    const dialog = $('room-dialog');
    if (dialog.open || store.lobby.creating) return { status: 'cancelled' };
    deps.roomUI.clearDraft();
    roomChoice = item;
    roomChoiceOptions = options;
    openedAsNew = section === 'new';
    $('room-dialog-error').textContent = '';
    delete $('room-choices').dataset.roomList;
    $('room-name').value = store.lobby.roomNameDraft;
    $('room-create-visibility').value = store.lobby.roomVisibilityDraft;
    $('room-create-preset').value = store.lobby.roomPresetDraft;
    roomChooserSection(section);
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
    (section === 'new' ? $('room-name') : section === 'saved' ? $('room-show-saved') : $('room-show-active')).focus();
    void deps.roomUI.loadSaved(0);
    renderRoomChoices(store.lobby.knownRooms);
    return closed;
  }
  uburoomDialogs.register($('room-dialog'), {
    busy: () => store.lobby.creating,
    dirty: () =>
      !$('room-create-form').hidden &&
      (!!$('room-name').value.trim() ||
        store.lobby.roomVisibilityDraft !== 'public' ||
        store.lobby.roomPresetDraft !== 'host-control'),
  });
  $('room-dialog-footer').addEventListener('submit', event => {
    event.preventDefault();
    if (!store.lobby.creating) void createRoom().catch(error => deps.fail(error.message));
  });
  async function createRoom(advanced = deps.roomUI.draftOptions()) {
    if (store.lobby.creating) return;
    store.lobby.creating = true;
    uburoomControls.busy($('room-create'), true, { label: 'Creating room…' });
    try {
      const customTyped = $('room-name').value.trim();
      const created = await deps.call('rooms.create', {
        args: {
          ...advanced,
          visibility: $('room-create-visibility').value,
          name: customTyped || $('room-name').placeholder,
          isCustom: Boolean(customTyped),
          ...(store.identity.me?.durableRooms && $('room-create-preset').value
            ? { permissionPreset: $('room-create-preset').value }
            : {}),
        },
      });
      await selectRoom(created.id);
      if (store.room.selected !== created.id || !store.room.state) throw new Error('Room unavailable. Try again.');
      const item = roomChoice,
        opts = roomChoiceOptions;
      store.lobby.roomNameDraft = '';
      store.lobby.roomVisibilityDraft = 'public';
      store.lobby.roomPresetDraft = 'host-control';
      $('room-name').value = '';
      $('room-name').placeholder = uburoomUbumfa.roomName();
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
  for (const id of ['create', 'lobby-create']) $(id).addEventListener('click', () => void chooseRoom(undefined, 'new'));
  $('choose-room').addEventListener('click', () => void chooseRoom());
  $('room-dialog-close').addEventListener('click', () => uburoomDialogs.close($('room-dialog')));
  $('room-create-cancel').addEventListener('click', () => {
    if (roomChoice || openedAsNew) uburoomDialogs.close($('room-dialog'), 'cancel');
    else roomChooserSection('active');
  });
  $('room-create').addEventListener('click', () => void createRoom().catch(error => deps.fail(error.message)));
  const VISIBILITY_HINTS = {
    public: 'Listed in Active rooms for signed-in members.',
    private: 'Hidden from Active rooms; joinable by invite link or host invite.',
  };
  const PRESET_HINTS = {
    'host-control': 'Only hosts control playback and the queue. Everyone else can watch.',
    queue:
      'Everyone can play, pause, seek, choose videos and edit the queue. Removing people and changing settings stay with hosts.',
  };
  function syncCreateFormHints() {
    const visHint = $('room-create-visibility-hint');
    if (visHint) visHint.textContent = VISIBILITY_HINTS[$('room-create-visibility').value] || VISIBILITY_HINTS.public;
    const presetHint = $('room-create-preset-hint');
    if (presetHint)
      presetHint.textContent =
        PRESET_HINTS[$('room-create-preset').value] || 'Custom permissions configured for this room.';
  }
  uburoomControls.content($('room-create-settings'), {
    icon: 'settings',
    label: 'More options',
    responsive: false,
  });
  $('room-create-settings').title = 'Configure this room before creating it';
  $('room-create-settings').addEventListener('click', () =>
    deps.roomUI.openDraft({
      name: $('room-name').value,
      visibility: $('room-create-visibility').value,
      permissionPreset: $('room-create-preset').value,
    }),
  );
  $('room-create-visibility').addEventListener('change', () => {
    store.lobby.roomVisibilityDraft = $('room-create-visibility').value;
    syncCreateFormHints();
  });
  $('room-create-preset').addEventListener('change', () => {
    store.lobby.roomPresetDraft = $('room-create-preset').value;
    deps.roomUI.updateDraftPreset(store.lobby.roomPresetDraft);
    syncCreateFormHints();
  });
  syncCreateFormHints();
  uburoomControls.tabs($('room-chooser-nav'), {
    selector: '#room-show-active, #room-show-saved',
  });
  $('room-chooser-new').addEventListener('click', () => {
    roomChooserSection('new');
    if (store.lobby.roomNameDraft) $('room-name').value = store.lobby.roomNameDraft;
    $('room-name').focus();
  });
  $('room-create-back').addEventListener('click', () => {
    roomChooserSection('saved');
    void deps.roomUI.loadSaved(0);
  });
  $('room-show-active').addEventListener('click', () => roomChooserSection('active'));
  $('room-show-saved').addEventListener('click', () => roomChooserSection('saved'));
  $('room-chooser-refresh').addEventListener('click', () => {
    void deps.roomUI.loadSaved(0);
    void refreshRooms().catch(error => ($('room-dialog-error').textContent = error.message));
  });
  function browseMedia() {
    const panel = $('library-panel');
    if (store.player.immersive) {
      deps.toggleDrawer(true);
      deps.selectSection('media');
    } else {
      deps.selectSection('media');
      deps.library.reveal('smooth');
    }
    panel.classList.remove('media-glow');
    void panel.offsetWidth;
    panel.classList.add('media-glow');
  }
  $('library-panel').addEventListener('animationend', event => {
    if (event.animationName === 'media-glow') $('library-panel').classList.remove('media-glow');
  });
  if (!$('empty-browse').querySelector('svg')) $('empty-browse').prepend(uburoomIcons.icon(document, 'media'));
  $('empty-browse').addEventListener('click', browseMedia);
  $('close-room').addEventListener('click', async () => {
    const id = store.room.selected;
    if (!id || $('close-room').disabled) return;
    $('close-room').disabled = true;
    try {
      await deps.roomLink.leave(id);
      store.room.selected = undefined;
      roomOutside('left', id);
      deps.unavailable('', 'leave');
      await refreshRooms();
    } catch (error) {
      deps.fail(error.message);
    } finally {
      $('close-room').disabled = !store.room.selected;
      renderLibrary();
    }
  });
  $('admin-end-room').addEventListener('click', () => {
    if (store.room.state?.adminMode) void deps.roomUI.open(store.room.state.id, 'manage');
  });
  $('refresh').addEventListener('click', () => refreshRooms().catch(error => deps.fail(error.message)));
  // Room invites: /join/<code> or a code typed on the sign-in screen. People the
  // server already admits go straight to the room; others may join as guests when
  // the room allows it.
  const INVITE_CODE = /^[a-z]{6}-[a-z]{6}$/;
  function inviteCode(text) {
    const letters = String(text || '')
      .toLowerCase()
      .replace(/[^a-z]/g, '');
    return letters.length === 12 ? letters.slice(0, 6) + '-' + letters.slice(6) : undefined;
  }
  function showInviteCodeBox() {
    $('invite-code-form').hidden = false;
    $('invite-code-form').onsubmit = event => {
      event.preventDefault();
      const code = inviteCode($('invite-code').value);
      if (!code) {
        $('entry-status').textContent = 'An invite code is two six-letter words, like ubumfa-ogdave.';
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
        button.href = button.href.split('?')[0] + '?return=' + encodeURIComponent('/join/' + code);
      discordButton.hidden = !visible.discord;
      $('plex-login').hidden = !visible.plex;
      $('account-sign-in-open').hidden = !visible.accounts;
      showJellyfin(visible.jellyfin || []);
    };
    const enter = room => location.replace('/room/' + room.slug);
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
        $('entry-status').textContent = error.message;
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
        $('entry-status').textContent = error.message;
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
    for (const id of [
      'lobby-create',
      'lobby-reopen',
      'room-chooser-new',
      'create',
      'reopen',
      'choose-room',
      'room-bar',
    ])
      if ($(id)) $(id).hidden = true;
  }
  return {
    INVITE_CODE,
    applyRooms,
    browseMedia,
    chooseRoom,
    createRoom,
    syncCreateFormHints,
    guestRoomClosed,
    inviteCode,
    inviteEntry,
    loadLibraryItem,
    refreshRooms,
    renderBrowsing,
    renderLibrary,
    renderRoomChoices,
    renderRooms,
    roomOutside,
    arrive,
    selectRoom,
    showInviteCodeBox,
    browseMedia,
  };
}
