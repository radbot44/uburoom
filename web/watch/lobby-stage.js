import { lobbyFeature } from '../../shared/lobby-feature.mjs';
import * as uburoomIcons from '../icons.js';
import * as uburoomPopover from '../watch-popover.js';
import { backdrop } from './lobby-art.js';
import { dateTile, dayLabel, clockLabel, patchDateTile, untilLabel, whenLabel } from './night-time.js';
import { $ } from './page.js';
import { store } from './store.js';

/* The lobby on the stage (docs/ui-behavior.md "Lobby"): one open room or the next watch night with its
   artwork, and the night after it along the bottom. A closed room's lounge is the same screen counting
   down to its night. What to feature is shared/lobby-feature.mjs, which the server paints from too. */
const DAY = 24 * 60 * 60 * 1000;

export function mount(host, deps) {
  const art = backdrop($('lobby-backdrop'), { fetchArtwork: deps.fetchArtwork });
  const joinButton = $('lobby-join'),
    lineupButton = $('lobby-lineup'),
    openButton = $('lobby-open'),
    nextButton = $('lobby-next-action'),
    inviteButton = $('lobby-invite'),
    moreButton = $('lobby-more-rooms');
  const tile = dateTile(document);
  $('lobby-next').prepend(tile);
  // What the buttons act on, as last drawn.
  let shown = {},
    busy = false;

  const setText = (element, text = '') => {
    if (element.textContent !== text) element.textContent = text;
    element.hidden = !text;
  };
  // An icon and a label, as the server paints them.
  const setLabel = (button, icon, label) => {
    if (button.textContent === label) return;
    const text = document.createElement('span');
    text.textContent = label;
    button.replaceChildren(uburoomIcons.icon(document, icon), text);
  };
  async function guarded(button, action) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    $('lobby-error').textContent = '';
    try {
      await action();
    } catch (error) {
      $('lobby-error').textContent = error.message;
    } finally {
      busy = false;
      button.disabled = false;
    }
  }
  const viewers = count => count + (count === 1 ? ' viewer' : ' viewers');

  /** Which watch night the lounge waits for, as the lists know it: its invite comes from there. */
  function listed(key) {
    return deps.lobbyEvents.events().find(event => event.key === key);
  }
  function loungeView(now) {
    const { night, capabilities: can } = store.lobby.lounge.view;
    const start = Date.parse(night.start),
      ahead = start - now;
    // Close enough to count down; further out, the night's own name says more than "Starts in 163h".
    const counting = ahead < DAY;
    const ask = can.open ? 'Open the room when everyone’s ready' : 'Waiting for host';
    return {
      mode: 'lounge',
      label: ahead > 0 ? whenLabel(night.start, now) : 'Now',
      title: ahead <= 0 ? 'Starting now' : counting ? 'Starts in ' + untilLabel(night.start, now) : night.title,
      detail: counting ? night.title + ' · ' + ask : ask,
      art: night,
      invite: listed(night.key)?.invite || night.invite,
    };
  }
  function roomView(room) {
    const outside = store.lobby.outside;
    const count = room.viewers || 0;
    return {
      mode: 'room',
      label: 'Open now',
      title: room.name || room.hostName || 'Room',
      detail:
        (room.recovering ? 'Recovering · ' : '') +
        (count ? (room.title ? 'Watching ' + room.title + ' · ' : '') + viewers(count) : 'Nobody’s here right now'),
      // Why someone is out of the default room, unless they simply left it.
      note: outside?.note,
      art: room,
      room,
      join: outside?.action || 'Join room',
    };
  }
  function nightView(night, now) {
    const titles = night.lineup?.titles || [];
    return {
      mode: 'night',
      label: 'Next watch night',
      title: night.title,
      detail: [
        Date.parse(night.start) <= now ? 'Starting now' : dayLabel(night.start, now) + ' at ' + clockLabel(night.start),
        titles.join(', '),
      ]
        .filter(Boolean)
        .join(' · '),
      art: night,
      night,
    };
  }
  function emptyView() {
    // A guest only ever sees their own room.
    if (store.identity.me.guestRoomId)
      return {
        mode: 'empty',
        title: 'This room isn’t open right now',
        detail: 'You can join once a host opens it again.',
      };
    return {
      mode: 'empty',
      title: 'Nothing on yet',
      detail:
        store.identity.me?.canCreateRooms === false
          ? 'You can join here once a room opens.'
          : 'Start a room to watch together.',
    };
  }

  /** Draws the lobby or the lounge. Text only changes where it differs, so focus stays put. */
  function render() {
    if (host.hidden || !store.identity.me) return;
    const now = deps.time.wall(),
      events = deps.lobbyEvents.events();
    const feature = store.lobby.lounge
      ? { others: 0 }
      : lobbyFeature({
          rooms: store.lobby.knownRooms,
          events,
          home: store.lobby.outside && store.identity.me.defaultRoomId,
          now,
        });
    const view = store.lobby.lounge
      ? loungeView(now)
      : feature.room
        ? roomView(feature.room)
        : feature.night
          ? nightView(feature.night, now)
          : emptyView();
    shown = { room: view.room, night: view.night, next: feature.next, invite: view.invite };
    host.dataset.mode = view.mode;
    setText($('lobby-label'), view.label);
    setText($('lobby-title'), view.title);
    setText($('lobby-detail'), view.detail);
    setText($('lobby-note'), view.note);
    void art(view.art ? { art: view.art.art, coverUrl: view.art.coverUrl } : {});

    joinButton.hidden = !view.room;
    if (view.room) setLabel(joinButton, 'login', view.join);
    // A night whose room is already open is joined, never waited for.
    lineupButton.hidden = !view.night;
    openButton.hidden = !view.night?.canManage || view.night.active;
    inviteButton.hidden = !view.invite;
    $('lounge-actions').hidden = $('lounge-back').hidden = view.mode !== 'lounge';
    const empty = view.mode === 'empty';
    $('lobby-create').classList.toggle('primary', empty);
    $('lobby-create').classList.toggle('quiet', !empty);
    $('lobby-actions').hidden = view.mode === 'lounge';

    // The same way to the other rooms on the stage and, on phones, under Watch nights.
    const others = feature.room
      ? feature.others + ' more room' + (feature.others === 1 ? '' : 's')
      : feature.others + ' room' + (feature.others === 1 ? '' : 's');
    for (const button of [moreButton, $('choose-room')]) {
      button.hidden = !feature.others;
      if (feature.others) setLabel(button, 'armchair-2', others);
    }

    const next = feature.next;
    $('lobby-next').hidden = !next;
    if (!next) return;
    const started = Date.parse(next.start) <= now;
    // The next night stands out wherever it is named; the one after that waits its turn.
    patchDateTile(tile, next.start, !!feature.room);
    const lead = feature.room ? 'Next watch night' : 'After that';
    $('lobby-next-lead').textContent = lead + ' · ';
    $('lobby-next-when').textContent = started ? (next.active ? 'On now' : 'Starting now') : whenLabel(next.start, now);
    $('lobby-next').classList.toggle('lobby-next-soon', !!feature.room);
    $('lobby-next-title').textContent = next.title;
    nextButton.hidden = next.active && next.roomId === feature.room?.id;
    setLabel(nextButton, next.active ? 'login' : 'chevron-right', next.active ? 'Join room' : 'See lineup');
  }

  async function join() {
    const { room } = shown;
    if (!room) return;
    if (store.lobby.outside) return deps.rejoinHome();
    await deps.selectRoom(room.id);
    if (!store.room.state || store.room.selected !== room.id) throw new Error('Room unavailable. Choose another room.');
  }
  joinButton.addEventListener('click', () => void guarded(joinButton, join));
  lineupButton.addEventListener('click', () => void guarded(lineupButton, () => deps.nightActions.lineup(shown.night)));
  openButton.addEventListener('click', () => void guarded(openButton, () => deps.nightActions.open(shown.night)));
  nextButton.addEventListener(
    'click',
    () =>
      void guarded(nextButton, () =>
        shown.next.active ? deps.nightActions.join(shown.next) : deps.nightActions.lineup(shown.next),
      ),
  );
  inviteButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(shown.invite);
      uburoomPopover.show(inviteButton, { text: 'Invite link copied', state: 'success' });
    } catch (error) {
      uburoomPopover.show(inviteButton, { text: error.message, state: 'error' });
    }
  });
  moreButton.addEventListener('click', () => void deps.chooseRoom());
  setLabel(inviteButton, 'copy', 'Copy invite');
  setLabel(lineupButton, 'list-details', 'See lineup');
  setLabel(openButton, 'door', 'Open room now');

  // Countdowns, "Tonight" and "Starting now" move with the clock, not with a message.
  deps.every(30000, () => {
    render();
    deps.lobbyEvents.render();
  });
  return { lobbyStage: { render } };
}
