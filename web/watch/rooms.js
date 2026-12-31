/* Which room to be in, and the ones to come back to: the rooms menu on the room's name and in the lobby, Saved
   queues and tidying up old rooms (docs/ui-behavior.md "Rooms menu", "Saved queues"). No playback ownership. */
import { inSentence, progressLabel, remainingLabel, viewersLabel } from '../../shared/room-text.mjs';
import * as uburoomControls from '../watch-controls.js';
import * as uburoomDialogs from '../watch-dialogs.js';
import * as uburoomIcons from '../icons.js';
import { panelFor, appendAction } from '../watch-menu.js';
import { poster } from './lobby-art.js';
import { whenLabel } from './night-time.js';
import { $ } from './page.js';
import { store } from './store.js';

const DAY = 24 * 60 * 60 * 1000;
const TIDY_LATER = 'uburoom.tidyRoomsLater';
const PAGE = 50;

/** "today", "yesterday", "Sunday", "Dec 18" or "Dec 18, 2025". */
export function dayAgo(at, now = Date.now()) {
  const day = new Date(at),
    midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const days = Math.ceil((midnight.getTime() - at) / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return day.toLocaleDateString(undefined, { weekday: 'long' });
  return shortDate(at, now);
}
function shortDate(at, now = Date.now()) {
  const day = new Date(at);
  return day.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(day.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  });
}
/** "Goes away in 5 days". */
export function goesAway(at, now = Date.now()) {
  const days = Math.ceil((at - now) / DAY);
  return days <= 1 ? 'Goes away within a day' : 'Goes away in ' + days + ' days';
}
const queued = count => count + ' in the queue';

/** What a saved row says under its poster: its name first when it was kept, the film first when it wasn't. */
export function savedText(room, now = Date.now()) {
  const last = 'Last watched ' + dayAgo(room.lastAccessedAt, now),
    whose = room.creatorName ? room.creatorName + ' started it' : '';
  const join = parts => parts.filter(Boolean).join(' · ');
  if (room.group === 'unfinished' && room.title)
    return {
      title: room.title,
      // A hidden Mystery title doesn't say how long it is.
      line: room.remaining === undefined ? 'Unfinished' : remainingLabel(room.remaining),
      meta: join([room.name, room.expiresAt ? goesAway(room.expiresAt, now) : last]),
    };
  const meta = join([room.queued ? queued(room.queued) : '', last, whose]);
  if (room.night) return { title: room.name, line: room.night.title + ' · ' + whenLabel(room.night.start, now), meta };
  return {
    title: room.name,
    line: !room.title
      ? 'Nothing in the queue'
      : room.position === undefined
        ? 'Next: ' + room.title
        : room.title + ', ' + remainingLabel(room.remaining || 0).toLowerCase(),
    meta,
  };
}
/** "The High Sign (1921), 14 minutes in", "12 in the queue" or "Nothing playing". */
export function oldText(room) {
  const film = room.title
    ? room.title + (room.position === undefined ? '' : ', ' + progressLabel(room.position).toLowerCase())
    : '';
  return (
    [room.creatorName, film, room.queued ? queued(room.queued) : ''].filter(Boolean).join(' · ') || 'Nothing playing'
  );
}

// Rooms one tidy-up request can name and stay under the server's size limit.
const TIDY_BATCH = 50;

export function mount(host, deps) {
  const doc = document;
  const me = () => store.identity.me;
  // Rooms of their own to come back to: not for guests, nor where only some people may start rooms.
  const canSave = () => !!me()?.durableRooms && !me().guestRoomId && me().canCreateRooms !== false;
  const canStart = () => !!me() && !me().guestRoomId && me().canCreateRooms !== false;
  const homeName = () => {
    const id = me()?.defaultRoomId;
    return id ? store.lobby.knownRooms?.find(room => room.id === id)?.name || 'Main room' : undefined;
  };
  function element(tag, className, text) {
    const result = doc.createElement(tag);
    if (className) result.className = className;
    if (text !== undefined) result.textContent = text;
    return result;
  }
  const setText = (target, text = '') => {
    if (target.textContent !== text) target.textContent = text;
    target.hidden = !text;
  };

  /* The rooms menu. */
  const menus = [];
  let summary = '';
  function savedSummary(result) {
    if (result.old) return result.old + (result.old === 1 ? ' old room' : ' old rooms') + ' to tidy up';
    const nights = result.total - result.kept - result.unfinished;
    return (
      [
        result.kept ? result.kept + ' kept' : '',
        result.unfinished ? result.unfinished + ' unfinished' : '',
        nights ? nights + ' for watch nights' : '',
      ]
        .filter(Boolean)
        .join(', ') || 'Nothing saved yet'
    );
  }
  function menuItem(icon, run) {
    const button = element('button', 'room-tools-item rooms-menu-item');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    const copy = element('span', 'rooms-menu-copy'),
      name = element('strong'),
      detail = element('small', 'hint'),
      end = element('span', 'rooms-menu-end');
    end.setAttribute('aria-hidden', 'true');
    copy.append(name, detail);
    const symbol = element('span', 'rooms-menu-symbol');
    symbol.append(uburoomIcons.icon(doc, icon));
    button.append(symbol, copy, end);
    button.addEventListener('click', run);
    return { button, symbol, name, detail, end, icon };
  }
  async function enter(room) {
    if (room.id === store.room.selected) return;
    try {
      await deps.selectRoom(room.id);
    } catch (error) {
      if (store.room.selected) deps.fail(error.message);
      else $('lobby-error').textContent = error.message;
    }
  }
  function fillRooms(menu) {
    const home = me()?.defaultRoomId;
    const rooms = [...(store.lobby.knownRooms || [])].sort(
      (a, b) => Number(b.id === home) - Number(a.id === home) || (b.viewers || 0) - (a.viewers || 0),
    );
    uburoomControls.reconcileList(menu.rooms, rooms, {
      key: room => String(room.id),
      create(entry) {
        const item = menuItem('users', () => void enter(entry.item));
        return { el: item.button, refs: item };
      },
      patch({ item: room, refs, el }) {
        const here = room.id === store.room.selected;
        if (el.dataset.roomId !== String(room.id)) el.dataset.roomId = String(room.id);
        const icon = room.id === home ? 'home' : room.visibility === 'private' ? 'lock' : 'users';
        if (refs.icon !== icon) refs.symbol.replaceChildren(uburoomIcons.icon(doc, (refs.icon = icon)));
        const name = room.name || room.hostName || 'Room';
        if (refs.name.textContent !== name) refs.name.textContent = name;
        const detail = here
          ? 'You’re here'
          : room.locked
            ? 'Invite only'
            : [room.title || 'Nothing playing', room.viewers ? viewersLabel(room.viewers) : '']
                .filter(Boolean)
                .join(' · ');
        if (refs.detail.textContent !== detail) refs.detail.textContent = detail;
        const end = here ? 'here' : room.locked ? '' : 'join';
        if (refs.state !== end) {
          refs.state = end;
          refs.end.replaceChildren(...(here ? [uburoomIcons.icon(doc, 'check')] : end ? ['Join'] : []));
          if (here) el.setAttribute('aria-current', 'true');
          else el.removeAttribute('aria-current');
        }
        el.disabled = !!room.locked && !here;
      },
    });
    menu.saved.button.hidden = !canSave();
    menu.start.button.hidden = !canStart();
    menu.divider.hidden = !rooms.length || (menu.saved.button.hidden && menu.start.button.hidden);
    menu.saved.detail.textContent = summary || '\u00a0';
    const separate = !!homeName() || !!store.room.selected;
    menu.start.name.textContent = separate ? 'Start a separate room' : 'Start a room';
  }
  /** Makes `trigger` open the rooms menu. It lives on the body, clear of the stage's own colours. */
  function roomsMenu(trigger) {
    const panel = panelFor(trigger, 'Rooms', true, 'start');
    panel.classList.add('rooms-menu');
    doc.body.append(panel);
    const saved = menuItem('queue-cards', () => void openSaved()),
      start = menuItem('plus', () => void deps.startRoom());
    saved.name.textContent = 'Saved queues';
    saved.end.append(uburoomIcons.icon(doc, 'chevron-right'));
    start.detail.textContent = 'For a second group or another queue';
    const menu = { panel, saved, start, rooms: element('div', 'rooms-menu-rooms'), divider: element('hr') };
    menu.rooms.setAttribute('role', 'presentation');
    panel.append(menu.rooms, menu.divider, saved.button, start.button);
    panel.addEventListener('beforetoggle', event => {
      if (event.newState !== 'open') return;
      fillRooms(menu);
      if (!canSave()) return;
      deps
        .call('rooms.saved')
        .then(result => {
          summary = savedSummary(result);
          fillRooms(menu);
        })
        .catch(() => {});
    });
    menus.push(menu);
  }
  const trigger = $('rooms-open');
  roomsMenu(trigger);
  for (const id of ['choose-room', 'lobby-more-rooms']) roomsMenu($(id));

  /* Saved queues. */
  const dialog = $('saved-queues-dialog'),
    status = $('saved-queues-status'),
    error = $('saved-queues-error');
  const groups = { unfinished: $('saved-unfinished'), night: $('saved-nights'), kept: $('saved-kept') };
  let offset = 0,
    generation = 0,
    working = false,
    tidySeen = false;
  uburoomDialogs.register(dialog, { busy: () => working });

  /** Runs one row's action with the dialog held, and says what went wrong. */
  async function act(message, run) {
    if (working) return;
    working = true;
    generation++;
    error.textContent = '';
    status.textContent = message;
    dialog.setAttribute('aria-busy', 'true');
    const controls = [...dialog.querySelectorAll('.saved-rooms button')].filter(control => !control.disabled);
    for (const control of controls) control.disabled = true;
    let done;
    try {
      await run();
      done = true;
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      working = false;
      status.textContent = '';
      dialog.removeAttribute('aria-busy');
      for (const control of controls) control.disabled = false;
    }
    return done;
  }
  async function enterSaved(room) {
    if (room.active && room.id === store.room.selected) return dialog.close('cancel');
    const done = await act(room.active ? 'Joining…' : 'Opening…', async () => {
      const opened = room.active ? room : await deps.call('room.reopen', { roomId: room.id }, { timeoutMs: 35000 });
      await deps.selectRoom(opened.id);
      if (!store.room.state) throw new Error('Room unavailable');
    });
    if (done) dialog.close('opened');
  }
  // Settings changes carry the revision they were made against.
  async function change(room, value) {
    const { revision } = await deps.call('room.settings', { roomId: room.id });
    await deps.call('room.settings.edit', { roomId: room.id, args: { revision, change: value } });
  }
  async function keep(room) {
    if (!(await act('Keeping…', () => change(room, { action: 'keepEmpty', enabled: true })))) return;
    await load();
    [...dialog.querySelectorAll('.saved-room')]
      .find(row => row.dataset.roomId === String(room.id))
      ?.lastElementChild.lastElementChild?.focus();
  }
  async function remove(room) {
    const confirmed = await uburoomDialogs.confirm('Its queue and history go with it. This cannot be undone.', {
      title: 'Delete “' + room.name + '”?',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!confirmed || !(await act('Deleting…', () => change(room, { action: 'delete' })))) return;
    await load();
    $('saved-queues-close').focus();
  }
  function savedRow(entry) {
    const row = element('div', 'saved-room');
    const art = poster(doc, { fetchArtwork: deps.fetchArtwork, icon: 'device-tv' });
    const copy = element('div', 'saved-room-copy'),
      title = element('strong'),
      line = element('p'),
      meta = element('p', 'hint');
    copy.append(title, line, meta);
    const actions = element('div', 'room-actions');
    row.append(art.element, copy, actions);
    const add = options => {
      const control = uburoomControls.button(doc, { responsive: false, ...options });
      actions.append(control);
      return control;
    };
    const { group } = entry.item;
    let keepButton, more, menu;
    if (group === 'unfinished') keepButton = add({ label: 'Keep', action: () => void keep(entry.item) });
    else {
      more = add({ label: 'More for this room', icon: 'dots', iconOnly: true });
      menu = panelFor(more, 'Room', true);
      appendAction(menu, 'Settings', 'settings', () => {
        dialog.close('settings');
        void deps.roomUI.open(entry.item.id, 'general', { fromSaved: true });
      });
    }
    const removeItem = menu && appendAction(menu, 'Delete', 'trash', () => void remove(entry.item));
    const primary = add({ label: 'Open', action: () => void enterSaved(entry.item) });
    if (group === 'unfinished') primary.className = 'primary';
    return { el: row, refs: { art, title, line, meta, keepButton, more, removeItem, primary } };
  }
  function patchRow({ el: row, item: room, refs }) {
    const text = savedText(room);
    if (row.dataset.roomId !== String(room.id)) row.dataset.roomId = String(room.id);
    refs.art.update(room.art);
    for (const part of ['title', 'line', 'meta']) setText(refs[part], text[part]);
    if (refs.keepButton) refs.keepButton.hidden = !room.canKeep;
    if (refs.removeItem) refs.removeItem.hidden = !room.canDelete;
    refs.more?.setAttribute('aria-label', 'More for ' + room.name);
    const label = room.active
      ? room.id === store.room.selected
        ? 'You’re here'
        : 'Join'
      : room.group === 'unfinished' && room.title
        ? 'Resume'
        : 'Open';
    if (refs.label === label) return;
    refs.label = label;
    uburoomControls.content(refs.primary, {
      label,
      icon: { Join: 'login', Resume: 'player-play' }[label],
      responsive: false,
    });
  }
  async function load(next = offset) {
    const ticket = ++generation;
    if (!dialog.querySelector('.saved-room')) status.textContent = 'Loading…';
    try {
      const result = await deps.call('rooms.saved', { args: { offset: next } });
      if (ticket !== generation || !dialog.open) return;
      // The last row of a later page is gone: show the page before it.
      if (next && !result.rooms.length) return load(Math.max(0, next - PAGE));
      offset = next;
      summary = savedSummary(result);
      for (const [group, section] of Object.entries(groups)) {
        const rooms = result.rooms.filter(room => room.group === group);
        section.hidden = !rooms.length;
        uburoomControls.reconcileList(section.querySelector('.saved-rooms'), rooms, {
          key: room => String(room.id),
          create: savedRow,
          patch: patchRow,
        });
      }
      $('saved-kept-hint').textContent = result.inactiveDays
        ? 'These stay until you delete them, or nobody opens them for ' + result.inactiveDays + ' days.'
        : 'These stay until you delete them.';
      $('saved-old').hidden = !result.old;
      $('saved-old-text').textContent =
        result.old + (result.old === 1 ? ' old room is' : ' old rooms are') + ' waiting for you to choose.';
      status.textContent = result.total
        ? result.total > PAGE
          ? next + 1 + '–' + (next + result.rooms.length) + ' of ' + result.total
          : ''
        : 'Nothing saved yet. Turn on Keep this room to come back to its queue.';
      $('saved-queues-pages').hidden = result.total <= PAGE;
      $('saved-queues-previous').disabled = !next;
      $('saved-queues-next').disabled = next + PAGE >= result.total;
      return result;
    } catch (failure) {
      if (ticket === generation) {
        status.textContent = '';
        error.textContent = failure.message;
      }
    }
  }
  const tidyLater = () => {
    try {
      return localStorage.getItem(TIDY_LATER) === 'true';
    } catch {
      return false;
    }
  };
  async function openSaved() {
    if (dialog.open || !canSave()) return;
    error.textContent = '';
    uburoomDialogs.open(dialog);
    const result = await load(0);
    // Rooms from before they went away by themselves: asked about once, then a line at the top.
    if (!result?.old || tidySeen || tidyLater() || !dialog.open || working) return;
    openTidy();
  }
  dialog.addEventListener('close', () => {
    if (!dialog.open) generation++;
  });
  for (const id of ['saved', 'lobby-saved']) $(id).addEventListener('click', () => void openSaved());
  $('saved-queues-close').addEventListener('click', () => uburoomDialogs.close(dialog));
  $('saved-queues-previous').addEventListener('click', () => void load(Math.max(0, offset - PAGE)));
  $('saved-queues-next').addEventListener('click', () => void load(offset + PAGE));
  $('saved-old-open').addEventListener('click', () => openTidy());

  /* Tidying up rooms from before. Nothing is deleted until this is confirmed. */
  const tidy = $('tidy-rooms-dialog'),
    tidyList = $('tidy-rooms-list'),
    tidyKeep = $('tidy-rooms-keep'),
    tidyApply = $('tidy-rooms-apply');
  let tidying = false;
  uburoomDialogs.register(tidy, { busy: () => tidying });
  const boxes = () => [...tidyList.querySelectorAll('input')];
  function countTidy() {
    const all = boxes(),
      kept = all.filter(box => box.checked).length,
      gone = all.length - kept;
    tidyApply.disabled = tidying || !all.length;
    tidyKeep.disabled = tidying;
    tidyKeep.hidden = !gone;
    tidyApply.className = gone ? 'danger-button' : 'primary';
    tidyApply.textContent = !gone ? 'Keep all' : kept ? 'Keep ' + kept + ', delete ' + gone : 'Delete ' + gone;
  }
  async function openTidy() {
    tidySeen = true;
    $('tidy-rooms-error').textContent = '';
    tidyList.replaceChildren();
    $('tidy-rooms-status').textContent = 'Loading…';
    countTidy();
    uburoomDialogs.open(tidy);
    try {
      const { rooms } = await deps.call('rooms.old');
      if (!tidy.open) return;
      $('tidy-rooms-status').textContent = rooms.length ? '' : 'No old rooms left to tidy up.';
      tidyList.replaceChildren(
        ...rooms.flatMap((room, index) => {
          const row = element('label', 'tidy-room'),
            box = element('input'),
            copy = element('span', 'saved-room-copy');
          box.type = 'checkbox';
          box.value = room.id;
          box.checked = !!room.suggested;
          copy.append(element('strong', '', room.name), element('small', 'hint', oldText(room)));
          row.append(box, copy, element('small', 'hint', shortDate(room.lastAccessedAt)));
          // Rooms an administrator didn't start come last, under their own heading.
          return room.creatorName && !rooms[index - 1]?.creatorName
            ? [element('h3', 'tidy-rooms-others', 'Other people’s rooms'), row]
            : [row];
        }),
      );
      countTidy();
    } catch (failure) {
      $('tidy-rooms-status').textContent = '';
      $('tidy-rooms-error').textContent = failure.message;
    }
  }
  tidyList.addEventListener('change', countTidy);
  async function applyTidy(all) {
    if (tidying) return;
    const chosen = boxes();
    tidying = true;
    countTidy();
    for (const box of chosen) box.disabled = true;
    tidy.setAttribute('aria-busy', 'true');
    $('tidy-rooms-error').textContent = '';
    try {
      for (let start = 0; start < chosen.length; start += TIDY_BATCH) {
        const batch = chosen.slice(start, start + TIDY_BATCH);
        await deps.call(
          'rooms.tidy',
          {
            args: {
              keep: batch.filter(box => all || box.checked).map(box => box.value),
              remove: all ? [] : batch.filter(box => !box.checked).map(box => box.value),
            },
          },
          { timeoutMs: 35000 },
        );
        // Done with: trying again after a failure sends only the rest.
        for (const box of batch) box.closest('.tidy-room').remove();
      }
      tidying = false;
      tidy.close('done');
    } catch (failure) {
      $('tidy-rooms-error').textContent = failure.message;
    } finally {
      tidying = false;
      tidy.removeAttribute('aria-busy');
      for (const box of chosen) box.disabled = false;
      countTidy();
    }
    if (!tidy.open) await load(0);
  }
  tidyKeep.addEventListener('click', () => void applyTidy(true));
  tidyApply.addEventListener('click', () => void applyTidy(false));
  $('tidy-rooms-later').addEventListener('click', () => {
    try {
      localStorage.setItem(TIDY_LATER, 'true');
    } catch {
      /* It asks again next time. */
    }
    uburoomDialogs.close(tidy);
  });
  $('tidy-rooms-close').addEventListener('click', () => uburoomDialogs.close(tidy));

  /** Brings the menu and its button up to date with the open rooms and what this person may do. */
  function render() {
    const others = (store.lobby.knownRooms || []).some(room => room.id !== store.room.selected);
    const usable =
      !!me() && !me().guestRoomId && !store.room.state?.offlineLocal && (others || canStart() || canSave());
    if (trigger.disabled === usable) trigger.disabled = !usable;
    const label = $('options-title').textContent + (usable ? ', switch room' : '');
    if (trigger.getAttribute('aria-label') !== label) trigger.setAttribute('aria-label', label);
    for (const id of ['saved', 'lobby-saved']) $(id).hidden = !canSave();
    $('saved').hidden ||= !!store.room.selected;
    const start = homeName() ? 'Separate room' : 'New room';
    for (const id of ['create', 'lobby-create']) {
      const span = $(id).querySelector('span');
      if (span.textContent !== start) span.textContent = start;
    }
    for (const menu of menus) if (menu.panel.matches(':popover-open')) fillRooms(menu);
  }
  return { rooms: { render, openSaved, homeName, homeInSentence: () => inSentence(homeName()) } };
}
