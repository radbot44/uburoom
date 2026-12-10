/* Lobby Upcoming list for watch nights; no playback ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { lobbyArt } from './watch/lobby-art.js';

const SHOWN = 3;
// setTimeout's longest wait; a later boundary is checked again when this one fires.
const LONGEST_WAIT = 2 ** 31 - 1;
function mount({ request, schedule, join, reopen, wait, changed, artwork, roomInfo }) {
  const $ = id => document.getElementById(id),
    icons = uburoomIcons,
    dialogs = uburoomDialogs;
  const section = $('lobby-events'),
    list = $('lobby-event-list'),
    more = $('lobby-events-more'),
    scheduleButton = $('lobby-schedule');
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);
  const latestEvents = new Map();
  let value,
    expanded = false,
    generation = 0,
    busy = false,
    timer,
    room;

  if (!scheduleButton.querySelector('svg')) scheduleButton.prepend(icons.icon(document, 'calendar-event'));
  scheduleButton.addEventListener('click', () => void schedule({ onChange: refresh }));
  more.addEventListener('click', () => {
    expanded = !expanded;
    render();
  });

  function day(at) {
    return at.getFullYear() + '-' + at.getMonth() + '-' + at.getDate();
  }
  // "Tonight · 8:00 PM", "Tomorrow · 8:00 PM" or "Sat, Nov 14 · 8:00 PM", in the viewer's own zone.
  function when(event) {
    const start = new Date(event.start),
      now = new Date(),
      tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const time = start.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const label =
      day(start) === day(now)
        ? start.getHours() >= 17
          ? 'Tonight'
          : 'Today'
        : day(start) === day(tomorrow)
          ? 'Tomorrow'
          : start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    return label + ' · ' + time;
  }
  function iconButton(label, icon, action, className = 'icon-button') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className + ' lobby-event-icon';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.append(icons.icon(document, icon));
    button.addEventListener('click', () => void action(button));
    return button;
  }
  function textButton(label, icon, action, className = 'quiet') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    if (icon) button.append(icons.icon(document, icon));
    button.append(label);
    button.addEventListener('click', () => void action(button));
    return button;
  }
  async function guarded(button, action) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      popover(button, { text: error.message, state: 'error' });
    } finally {
      busy = false;
      if (button.isConnected) button.disabled = false;
    }
  }
  /** In a room, the list moves to its panel and shows that room's nights; outside, every night. */
  function place(roomId) {
    if (roomId === room) return;
    room = roomId;
    const home = room ? $('room-upcoming') : $('lobby-event-home');
    if (section.parentElement !== home) home.append(section);
    render();
  }
  function render() {
    // A night whose room is open is that room's one row in the lobby (web/watch/lobby.js),
    // so it always shows, ahead of nights still to come.
    const events = (value?.events || [])
      .filter(event => !room || event.roomId === room)
      .sort((a, b) => Number(b.active) - Number(a.active));
    latestEvents.clear();
    for (const event of events) latestEvents.set(event.key, event);
    scheduleButton.hidden = !value?.canSchedule;
    section.hidden = !events.length;
    const shownEvents = expanded ? events : events.slice(0, SHOWN);
    uburoomControls.reconcileList(list, shownEvents, {
      key: event => event.key,
      create(entry) {
        const current = () => latestEvents.get(entry.item.key) || entry.item;
        const row = document.createElement('div');
        row.className = 'saved-room lobby-event';
        const copy = document.createElement('div'),
          name = document.createElement('strong'),
          info = document.createElement('p');
        const iconEl = icons.icon(document, 'calendar-event');
        name.append(iconEl);
        info.className = 'hint';
        copy.append(name, info);
        const art = lobbyArt(document, { fetchArtwork: artwork, icon: 'calendar-event' });
        const main = document.createElement('div');
        main.className = 'lobby-row-main';
        main.append(art.element, copy);
        const actions = document.createElement('div');
        actions.className = 'room-actions';

        const joinBtn = textButton('Join', 'login', button => guarded(button, () => join(current().roomId)), 'quiet');
        const openBtn = textButton(
          'Open room',
          undefined,
          button =>
            guarded(button, () =>
              reopen(
                current().roomId,
                current().qualifiesShowtime ? current().key : undefined,
                current().qualifiesShowtime ? current().eventVersion : undefined,
              ),
            ),
          'quiet',
        );
        // Before the room opens, its lounge shows the night's lineup; hosts stage it there.
        const lineupBtn = textButton(
          'Lineup',
          'list-details',
          button => guarded(button, () => wait(current().roomId, current().key)),
          'quiet',
        );
        const editBtn = iconButton('Edit event', 'edit', () => schedule({ event: current(), onChange: refresh }));
        const copyBtn = iconButton('Copy invite', 'copy', button =>
          guarded(button, async () => {
            await navigator.clipboard.writeText(current().invite);
            popover(button, { text: 'Invite link copied', state: 'success' });
          }),
        );
        const cancelBtn = iconButton('Cancel event', 'trash', button =>
          guarded(button, async () => {
            const latest = current();
            const release = button.closest('dialog') ? dialogs.hold(button.closest('dialog')) : () => {};
            try {
              const where = latest.discord ? ' It is also canceled in Discord.' : '';
              if (!(await dialogs.confirm('Cancel “' + latest.title + '”?' + where, { destructive: true }))) return;
            } finally {
              release();
            }
            popover(button, { text: 'Canceling…', state: 'loading' });
            const result = await request('room.events.command', {
              roomId: latest.roomId,
              args: { action: 'room.event.cancel', eventKey: latest.key },
            });
            if (result.status !== 'applied') throw new Error(result.message || 'The event could not be canceled.');
            await refresh();
            popover(scheduleButton, { text: result.message, state: 'success' });
          }),
        );

        row.append(main, actions);
        return {
          el: row,
          refs: {
            name,
            iconEl,
            title: null,
            info,
            actions,
            art,
            joinBtn,
            openBtn,
            lineupBtn,
            editBtn,
            copyBtn,
            cancelBtn,
          },
        };
      },
      patch(entry) {
        const { el: row, item: event, refs } = entry;
        if (row.dataset.eventKey !== event.key) row.dataset.eventKey = event.key;
        if (refs.title !== event.title) {
          refs.title = event.title;
          refs.name.textContent = event.title;
          refs.name.prepend(refs.iconEl);
        }
        // An open room's night carries the room's own line: what plays and who is there.
        const live = event.active && !room ? roomInfo?.(event.roomId) : undefined;
        // A room made for the event shares its name; say it once.
        const details = [
          event.live ? 'Starting now' : when(event),
          ...(room || event.roomName === event.title ? [] : [event.roomName]),
          ...(live?.title ? [live.title] : []),
          ...(live ? [live.viewers + ' / ' + (live.maxMembers || 20) + ' people'] : []),
        ];
        refs.art.update({ art: live?.art || event.art, coverUrl: event.coverUrl });
        if (event.discord?.conflict) details.push('Discord conflict');
        else if (event.discord?.failed) details.push('Discord refused');
        else if (event.discord?.ended) details.push('Discord event ended');
        else if (event.discord?.movePending) details.push('Moving in Discord');
        else if (event.discord?.pending) details.push('Discord sync pending');
        else if (event.discord?.kind === 'voice') details.push('Discord voice');
        if (event.discord && Number.isInteger(event.discord.interested))
          details.push(event.discord.interested + ' interested');
        const infoText = details.join(' · ');
        if (refs.info.textContent !== infoText) refs.info.textContent = infoText;

        const btnClass = event.live ? 'primary' : 'quiet';
        if (refs.joinBtn.className !== btnClass) refs.joinBtn.className = btnClass;
        if (refs.openBtn.className !== btnClass) refs.openBtn.className = btnClass;

        const wanted = [];
        // Already here: a night only needs opening when its time has come.
        if (room) {
          if (event.canManage && !event.active && event.qualifiesShowtime) wanted.push(refs.openBtn);
        } else if (event.active) wanted.push(refs.joinBtn);
        else {
          if (event.canManage) wanted.push(refs.openBtn);
          wanted.push(refs.lineupBtn);
        }
        if (event.canManage) {
          if (event.canEdit) wanted.push(refs.editBtn);
          if (event.invite) wanted.push(refs.copyBtn);
          wanted.push(refs.cancelBtn);
        }
        const sameOrder =
          refs.actions.children.length === wanted.length &&
          wanted.every((node, idx) => refs.actions.children[idx] === node);
        if (!sameOrder) {
          let cursor = refs.actions.firstChild;
          for (const node of wanted) {
            if (node === cursor) cursor = cursor.nextSibling;
            else refs.actions.insertBefore(node, cursor);
          }
          while (cursor) {
            const next = cursor.nextSibling;
            cursor.remove();
            cursor = next;
          }
        }
      },
    });
    more.hidden = events.length <= SHOWN;
    more.textContent = expanded ? 'Show fewer' : 'More (' + (events.length - SHOWN) + ')';
  }
  async function refresh() {
    const ticket = ++generation;
    try {
      const next = await request('events.list');
      if (ticket !== generation) return;
      value = next;
      render();
      changed?.();
    } catch {
      /* The lobby keeps its last list; the next refresh, push or reconnect brings it back. */
    }
    arm();
  }
  // Changes arrive with the lobby's own pushes; only time moves a night to "Starting now" or
  // off the list, so the list reads again at the next start or end. A hidden lobby reads
  // again when it comes back into view (web/watch/layout.js).
  function arm() {
    clearTimeout(timer);
    const now = Date.now();
    let next = Infinity;
    for (const event of value?.events || [])
      for (const at of [Date.parse(event.start), Date.parse(event.end)]) if (at > now) next = Math.min(next, at);
    if (next === Infinity) return;
    timer = setTimeout(
      () => {
        if (!$('room-lobby').hidden) void refresh();
      },
      Math.min(Math.max(next - now + 250, 1000), LONGEST_WAIT),
    );
  }
  /** The lobby's pushed or bootstrapped list. */
  function hydrate(next) {
    if (!next) return;
    ++generation;
    value = next;
    render();
    changed?.();
    arm();
  }
  return {
    place,
    refresh,
    hydrate,
    render: () => value && render(),
    canSchedule: () => !!value?.canSchedule,
    events: () => value?.events || [],
  };
}
// Shared wording for when an event starts, relative to the viewer's own day.
function startsLabel(event) {
  const start = new Date(event.start),
    now = new Date(),
    tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const same = (a, b) => a.toDateString() === b.toDateString();
  const time = start.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (same(start, now)) return time;
  return (
    (same(start, tomorrow)
      ? 'tomorrow'
      : start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })) +
    ' · ' +
    time
  );
}
export { mount, startsLabel };
