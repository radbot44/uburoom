/* Watch nights: the list in the lobby's panel and, in a room, the header button's popover; no playback ownership. */
import { byStart } from '../shared/lobby-feature.mjs';
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomMenu from './watch-menu.js';
import * as uburoomPopover from './watch-popover.js';
import {
  besideTileLabel,
  clockLabel,
  dateTile,
  dayLabel,
  isToday,
  patchDateTile,
  whenLabel,
} from './watch/night-time.js';

const SHOWN = 3;
// setTimeout's longest wait; a later boundary is checked again when this one fires.
const LONGEST_WAIT = 2 ** 31 - 1;
function mount({ request, schedule, actions, changed, currentNight, currentState }) {
  const $ = id => document.getElementById(id),
    icons = uburoomIcons,
    dialogs = uburoomDialogs;
  const section = $('lobby-events'),
    lobby = $('room-lobby'),
    list = $('lobby-event-list'),
    empty = $('lobby-events-empty'),
    more = $('lobby-events-more'),
    scheduleButton = $('lobby-schedule'),
    // Phones show no heading: Schedule sits with the room buttons under the list.
    phoneSchedule = $('nights-schedule'),
    openButton = $('nights-open'),
    nightsPopover = $('nights-popover');
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);
  const latestEvents = new Map();
  let expandedLineup;
  function collapseLineup() {
    if (!expandedLineup) return;
    const { copy, preview } = expandedLineup;
    copy.setAttribute('aria-expanded', 'false');
    preview.hidden = true;
    preview.textContent = '';
    expandedLineup = undefined;
  }
  function toggleLineup(event, copy, preview) {
    const wasOpen = expandedLineup?.copy === copy;
    collapseLineup();
    if (!wasOpen) void readLineup(event, copy, preview);
  }
  // Starting a Mystery title changes its visibility even without a queue edit.
  function lineupKey(event) {
    const state = currentState();
    const live = state?.id === event.roomId ? state : null;
    return JSON.stringify([
      event.eventVersion,
      event.mystery,
      event.lineup,
      live?.mediaVersion,
      live?.queueSummary?.queueRevision,
      live?.mystery,
      live?.title,
    ]);
  }
  // Read the server's guest-filtered lineup without joining or subscribing to a different room.
  async function readLineup(event, copy, preview) {
    const pending = { copy, preview, event, key: lineupKey(event) };
    expandedLineup = pending;
    copy.setAttribute('aria-expanded', 'true');
    preview.hidden = false;
    preview.textContent = 'Loading lineup…';
    try {
      const { lineup } = await request('room.staged', { roomId: event.roomId, args: { eventKey: event.key } });
      if (expandedLineup !== pending) return;
      const titles = lineup.items.map(
        (item, i) =>
          (lineup.mystery && item.current ? 'Current · ' : i + 1 + '. ') +
          [item.grandparentTitle, item.title].filter(Boolean).join(' · '),
      );
      if (lineup.mystery?.count) {
        const count = lineup.mystery.count;
        titles.push(count + (count === 1 ? ' mystery title' : ' mystery titles') + ' left');
      } else if (lineup.total > titles.length) titles.push('+' + (lineup.total - titles.length) + ' more');
      preview.textContent = titles.join('\n') || 'No titles yet';
    } catch (error) {
      if (expandedLineup === pending) preview.textContent = error.message;
    }
  }
  nightsPopover.addEventListener('beforetoggle', event => {
    if (event.newState === 'closed') collapseLineup();
  });
  let value,
    expanded = false,
    generation = 0,
    busy = false,
    timer,
    room;

  uburoomMenu.attach(openButton, nightsPopover, { align: 'end' });
  for (const button of [scheduleButton, phoneSchedule])
    button.addEventListener('click', () => {
      // Its part is done; left open it would cover the room. Closed first, it hands focus back to its button.
      if (nightsPopover.matches(':popover-open')) nightsPopover.hidePopover();
      void schedule({ onChange: refresh });
    });
  more.addEventListener('click', () => {
    expanded = !expanded;
    render();
  });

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
  /** The list sits in the lobby's panel; in a room it waits behind the header's button. */
  function place(roomId) {
    if (roomId === room) return;
    collapseLineup();
    room = roomId;
    if (nightsPopover.matches(':popover-open')) nightsPopover.hidePopover();
    if (room) nightsPopover.append(section);
    else $('nights-panel').prepend(section);
    render();
  }
  const started = event => Date.parse(event.start) <= Date.now();
  const when = (event, label = whenLabel) =>
    started(event) ? (event.state === 'active' ? 'On now' : 'Starting now') : label(event.start);

  /** The header button says when the next night is: the one to act on, not the one already being watched. */
  function renderOpenButton(events) {
    openButton.hidden = !room || (!events.length && !value.canSchedule);
    if (openButton.hidden) return;
    const next = events.find(
      event => event.key !== currentNight() && !(event.roomId === room && (event.active || started(event))),
    );
    const soon = next && (started(next) || isToday(next.start));
    const text = !soon
      ? 'Watch nights'
      : started(next)
        ? next.active
          ? 'Open now'
          : 'Starting now'
        : dayLabel(next.start) + ' ' + clockLabel(next.start);
    const label = $('nights-open-label');
    // Phones keep the time alone; the day is today's.
    label.dataset.short = !soon ? '' : started(next) ? text : clockLabel(next.start);
    if (label.textContent !== text) label.textContent = text;
    openButton.classList.toggle('nights-open-soon', !!soon);
    const name = 'Watch nights' + (next ? ': ' + next.title + ', ' + when(next) : '');
    if (openButton.title !== name) {
      openButton.title = name;
      openButton.setAttribute('aria-label', name);
    }
  }

  function createRow(entry) {
    const current = () => latestEvents.get(entry.item.key) || entry.item;
    const row = document.createElement('div');
    row.className = 'night-row';
    const tile = dateTile(document),
      copy = document.createElement('button'),
      titleRow = document.createElement('span'),
      title = document.createElement('strong'),
      interested = document.createElement('span'),
      interestedCount = document.createElement('span'),
      info = document.createElement('span');
    copy.type = 'button';
    copy.className = 'night-copy';
    titleRow.className = 'night-title-row';
    interested.className = 'night-interested';
    interested.hidden = true;
    interested.append(icons.icon(document, 'users'), interestedCount);
    titleRow.append(title, interested);
    info.className = 'night-info';
    const preview = document.createElement('span');
    preview.className = 'night-preview';
    preview.id = 'night-preview-' + entry.item.key;
    preview.hidden = true;
    preview.setAttribute('aria-live', 'polite');
    copy.append(titleRow, info, preview);
    copy.addEventListener('click', () => {
      if (room) return void toggleLineup(current(), copy, preview);
      void guarded(copy, () => (current().active ? actions.join(current()) : actions.lineup(current())));
    });
    const joinButton = document.createElement('button');
    joinButton.type = 'button';
    joinButton.className = 'primary';
    joinButton.textContent = 'Join';
    joinButton.addEventListener('click', () => void guarded(joinButton, () => actions.join(current())));

    const menuButton = document.createElement('button'),
      menu = document.createElement('div');
    menu.id = 'night-menu-' + entry.item.key;
    menu.className = 'room-tools-menu night-menu';
    menu.setAttribute('popover', 'auto');
    menu.setAttribute('role', 'menu');
    menuButton.type = 'button';
    menuButton.className = 'icon-button night-menu-button';
    menuButton.setAttribute('popovertarget', menu.id);
    menuButton.setAttribute('aria-haspopup', 'menu');
    menuButton.setAttribute('aria-expanded', 'false');
    menuButton.setAttribute('aria-controls', menu.id);
    menuButton.append(icons.icon(document, 'dots'));
    uburoomMenu.attach(menuButton, menu, { menu: true, align: 'end' });
    const item = (label, icon, action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'room-tools-item';
      button.setAttribute('role', 'menuitem');
      uburoomControls.content(button, { icon, label, responsive: false });
      button.addEventListener('click', () => void action());
      menu.append(button);
      return button;
    };
    const edit = item('Edit', 'edit', () => schedule({ event: current(), onChange: refresh }));
    const manage = item('Manage lineup', 'queue', () =>
      guarded(menuButton, async () => {
        const event = current();
        const previous = room;
        if (
          previous &&
          previous !== event.roomId &&
          !(await dialogs.confirm('Leave the current room to reorder or remove titles for “' + event.title + '”?', {
            title: 'Manage lineup?',
            cancelLabel: 'Stay here',
            confirmLabel: 'Leave and manage',
          }))
        )
          return;
        const latest = latestEvents.get(event.key);
        if (room !== previous || !latest?.canManage || latest.state === 'active')
          throw new Error('This watch night changed. Check the calendar again.');
        await actions.manageLineup(latest);
      }),
    );
    const open = item('Open room', 'door', () => guarded(menuButton, () => actions.open(current())));
    const invite = item('Copy invite', 'copy', () =>
      guarded(menuButton, async () => {
        await navigator.clipboard.writeText(current().invite);
        popover(menuButton, { text: 'Invite link copied', state: 'success' });
      }),
    );
    const cancel = item('Cancel night', 'trash', () => guarded(menuButton, () => cancelNight(current(), menuButton)));
    cancel.classList.add('night-menu-danger');
    row.append(tile, copy, joinButton, menuButton, menu);
    return {
      el: row,
      refs: {
        tile,
        copy,
        title,
        interested,
        interestedCount,
        info,
        preview,
        joinButton,
        menuButton,
        menu,
        manage,
        open,
        edit,
        invite,
        cancel,
      },
    };
  }
  async function cancelNight(event, anchor) {
    const where =
      event.discord && !event.discord.failed && !event.discord.ended
        ? ' uburoom will also request cancellation of the Discord event.'
        : '';
    const videos = event.lineup?.total ? ' and its videos' : '';
    const confirmed = await dialogs.confirm(
      '“' + event.title + '”' + videos + ' will be removed from the schedule.' + where,
      {
        title: 'Cancel watch night?',
        cancelLabel: 'Keep night',
        confirmLabel: 'Cancel night',
        destructive: true,
      },
    );
    if (!confirmed) return;
    popover(anchor, { text: 'Canceling…', state: 'loading' });
    const result = await request('room.events.command', {
      roomId: event.roomId,
      // The night as this question described it: one changed since is asked about again.
      args: {
        action: 'room.event.cancel',
        eventKey: event.key,
        eventVersion: event.eventVersion,
        lineupVersion: event.lineupVersion,
      },
    });
    await refresh();
    if (result.status !== 'applied') throw new Error(result.message || 'The event could not be canceled.');
    // The row is gone, and with the last one a room's header button too: what is left of the list says so.
    const left = room
      ? [openButton, $('room-tools-btn')]
      : [scheduleButton, phoneSchedule, $('lobby-events-title'), $('section-tab-room')];
    popover(left.find(element => element.getClientRects().length) || scheduleButton, {
      text: result.message,
      state: 'success',
    });
  }
  const setText = (element, text) => {
    if (element.textContent !== text) element.textContent = text;
  };
  function patchRow({ el: row, item: event, index, refs }) {
    if (row.dataset.eventKey !== event.key) row.dataset.eventKey = event.key;
    patchDateTile(refs.tile, event.start, index === 0);
    setText(refs.title, event.title);
    const count = event.lineup?.total;
    const firstTitle = event.lineup?.titles?.[0];
    let lineupLabel;
    if (event.mystery || (count && !firstTitle)) lineupLabel = 'Mystery night';
    else if (firstTitle) lineupLabel = count > 1 ? `${firstTitle}, +${count - 1}` : firstTitle;
    const details = [
      // A room made for the event shares its name; say it once.
      ...(event.roomName === event.title ? [] : [event.roomName]),
      ...(event.roomVisibility ? [event.roomVisibility === 'private' ? 'Private' : 'Public'] : []),
      ...(lineupLabel ? [lineupLabel] : []),
    ];
    if (event.discord?.failed) details.push('Discord refused');
    else if (event.discord?.ended) details.push('Discord event ended');
    else if (event.discord?.movePending) details.push('Moving in Discord');
    else if (event.discord?.pending) details.push('Discord sync pending');
    else if (event.discord?.kind === 'voice')
      details.push(event.discord.channelName ? '#' + event.discord.channelName : 'Discord voice');
    const hasInterested = !!(event.discord && Number.isInteger(event.discord.interested));
    refs.interested.hidden = !hasInterested;
    if (hasInterested) {
      setText(refs.interestedCount, String(event.discord.interested));
      refs.interested.title = event.discord.interested + ' interested';
    }
    setText(refs.info, [when(event, besideTileLabel), ...details].join(' · '));

    if (room) {
      refs.copy.setAttribute('aria-expanded', String(expandedLineup?.copy === refs.copy));
      refs.copy.setAttribute('aria-describedby', refs.preview.id);
    } else {
      refs.copy.removeAttribute('aria-expanded');
      refs.copy.removeAttribute('aria-describedby');
    }
    const action = !room && event.active ? 'Join' : 'See lineup';
    const ariaDetails = hasInterested ? [...details, event.discord.interested + ' interested'] : details;
    refs.copy.setAttribute('aria-label', [event.title, when(event), ...ariaDetails].join(', ') + '. ' + action);
    refs.joinButton.hidden = !room || !event.active || event.roomId === room;
    refs.menuButton.setAttribute('aria-label', 'Options for ' + event.title);
    refs.menuButton.title = 'Options';
    refs.menuButton.hidden = !event.canManage;
    // In its own room the lineup waits at the bottom of the queue; another open room keeps it there.
    refs.manage.hidden = event.state === 'active' || (event.active && event.roomId !== room);
    refs.open.hidden = event.active;
    refs.edit.hidden = !event.canEdit;
    refs.invite.hidden = !event.invite;
    if (refs.menuButton.hidden && refs.menu.matches(':popover-open')) refs.menu.hidePopover();
  }
  function render() {
    if (!value) return;
    const events = byStart(value.events || []);
    latestEvents.clear();
    for (const event of events) latestEvents.set(event.key, event);
    if (expandedLineup) {
      const { event, key, copy, preview } = expandedLineup;
      const next = latestEvents.get(event.key);
      if (!next || (!expanded && events.indexOf(next) >= SHOWN)) collapseLineup();
      else if (lineupKey(next) !== key) void readLineup(next, copy, preview);
    }
    scheduleButton.hidden = phoneSchedule.hidden = !value.canSchedule;
    empty.hidden = !!events.length;
    uburoomControls.reconcileList(list, expanded ? events : events.slice(0, SHOWN), {
      key: event => event.key,
      create: createRow,
      patch: patchRow,
    });
    more.hidden = events.length <= SHOWN;
    more.textContent = expanded ? 'Show fewer' : 'More (' + (events.length - SHOWN) + ')';
    renderOpenButton(events);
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
        if (room || !lobby.hidden) void refresh();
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
    render,
    cancel: cancelNight,
    canSchedule: () => !!value?.canSchedule,
    events: () => value?.events || [],
  };
}
export { mount };
