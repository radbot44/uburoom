/* Lobby Upcoming list for watch nights; no playback ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';

const SHOWN = 3;
function mount({ request, schedule, join, reopen, changed }) {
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
    timer;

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
  function render() {
    const events = value?.events || [];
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
        const actions = document.createElement('div');
        actions.className = 'room-actions';

        const joinBtn = textButton('Join', 'login', button => guarded(button, () => join(current().roomId)), 'quiet');
        const openBtn = textButton(
          'Open room',
          undefined,
          button => guarded(button, () => reopen(current().roomId)),
          'quiet',
        );
        const waitingEl = document.createElement('span');
        waitingEl.className = 'hint';
        waitingEl.textContent = 'Waiting for host';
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

        row.append(copy, actions);
        return {
          el: row,
          refs: { name, iconEl, title: null, info, actions, joinBtn, openBtn, waitingEl, editBtn, copyBtn, cancelBtn },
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
        // A room made for the event shares its name; say it once.
        const details = [
          event.live ? 'Starting now' : when(event),
          ...(event.roomName === event.title ? [] : [event.roomName]),
        ];
        if (event.discord && Number.isInteger(event.discord.interested))
          details.push(event.discord.interested + ' interested');
        const infoText = details.join(' · ');
        if (refs.info.textContent !== infoText) refs.info.textContent = infoText;

        const btnClass = event.live ? 'primary' : 'quiet';
        if (refs.joinBtn.className !== btnClass) refs.joinBtn.className = btnClass;
        if (refs.openBtn.className !== btnClass) refs.openBtn.className = btnClass;

        const wanted = [];
        if (event.active) wanted.push(refs.joinBtn);
        else if (event.canManage) wanted.push(refs.openBtn);
        else wanted.push(refs.waitingEl);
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
      /* The lobby keeps its last list; the next refresh retries. */
    }
    clearTimeout(timer);
    // "Starting now" and end times move on their own; Discord counts change slowly.
    timer = setTimeout(() => {
      if (!$('room-lobby').hidden) void refresh();
    }, 60000);
  }
  function hydrate(next) {
    if (!next) return;
    value = next;
    render();
    changed?.();
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!$('room-lobby').hidden) void refresh();
    }, 60000);
  }
  return { refresh, hydrate, canSchedule: () => !!value?.canSchedule, events: () => value?.events || [] };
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
