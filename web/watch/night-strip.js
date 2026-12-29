import * as uburoomIcons from '../icons.js';
import * as uburoomPopover from '../watch-popover.js';
import { whenLabel } from './night-time.js';
import { $ } from './page.js';
import { store } from './store.js';

/* The top of a live room's Queue panel (docs/ui-behavior.md "Watch nights"): the night the room
   opened for, as one slim row ("Tonight · 8:00 PM · Movie Night") with Edit and Copy invite for its
   hosts, and, for everyone who doesn't curate a Mystery lineup, its hidden titles as one card. */
export function mount(deps) {
  const element = (tag, className, id) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (id) node.id = id;
    return node;
  };
  const iconButton = (id, label, icon) => {
    const button = element('button', 'icon-button', id);
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(uburoomIcons.icon(document, icon));
    button.hidden = true;
    return button;
  };
  const shared = element('p', 'queue-plan-note hint', 'queue-plan-note');
  shared.hidden = true;
  const strip = element('div', 'queue-night', 'queue-night'),
    label = element('span', 'queue-night-label', 'queue-night-label'),
    status = element('span', 'queue-night-status hint', 'queue-night-status'),
    edit = iconButton('queue-night-edit', 'Edit event', 'edit'),
    copy = iconButton('queue-night-copy', 'Copy invite', 'copy'),
    startRow = element('div', 'queue-night-start', 'queue-night-start'),
    startSelect = element('select', 'queue-night-start-select', 'queue-night-start-select'),
    startBtn = element('button', 'quiet', 'queue-night-start-button'),
    card = element('div', 'queue-mystery', 'queue-mystery'),
    cardTitle = element('strong'),
    cardDetail = element('span', 'hint', 'queue-mystery-detail');
  strip.hidden = status.hidden = startRow.hidden = startSelect.hidden = card.hidden = true;
  strip.append(label, status, edit, copy);
  startSelect.setAttribute('aria-label', 'Qualifying watch night');
  startBtn.type = 'button';
  startBtn.textContent = 'Start watch night';
  startRow.append(startSelect, startBtn);
  cardTitle.textContent = 'Mystery lineup';
  card.append(cardTitle, cardDetail);
  // Above the queue timeline, inside the panel the Queue UI built.
  $('queue-body').prepend(strip, shared, startRow, card);
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);
  let selectedNightKey,
    starting = false;
  startSelect.addEventListener('change', () => {
    selectedNightKey = startSelect.value;
  });

  const when = night => (Date.parse(night.start) <= Date.now() ? 'Now' : whenLabel(night.start));
  function minutes(total) {
    const hours = Math.floor(total / 60),
      rest = total % 60;
    return hours ? hours + 'h' + (rest ? ' ' + rest + 'm' : '') : rest + 'm';
  }
  // The night as the lobby lists it: its hosts' edit and invite come from there.
  const listed = () => deps.lobbyEvents.events().find(event => event.key === store.room.state?.night?.key);

  function render() {
    const state = store.room.state,
      night = state?.night;
    // A future night uses this live queue even before anyone starts the event.
    const future =
      state?.durable && (state.canManage || state.capabilities?.editQueue || state.capabilities?.chooseMedia)
        ? deps.lobbyEvents
            .events()
            .filter(
              event => event.roomId === state.id && event.key !== night?.key && Date.parse(event.start) > Date.now(),
            )
        : [];
    const next = future[0];
    const message = next
      ? 'Skipping or changing this queue also changes ' +
        next.title +
        (future.length > 1 ? ' and ' + (future.length - 1) + ' more watch nights' : ' · ' + when(next))
      : '';
    if (shared.textContent !== message) shared.textContent = message;
    shared.hidden = !message;
    const skip = $('next');
    if (message) skip.setAttribute('aria-describedby', shared.id);
    else if (skip.getAttribute('aria-describedby') === shared.id) skip.removeAttribute('aria-describedby');
    strip.hidden = !night;
    if (night) {
      const text = when(night) + ' · ' + night.title;
      if (label.textContent !== text) label.textContent = text;
      const statusText = night.discord?.ended ? 'Discord event ended' : night.discord?.failed ? 'Discord refused' : '';
      status.textContent = statusText;
      status.hidden = !statusText;
      const event = listed();
      edit.hidden = !event?.canEdit;
      copy.hidden = !event?.canManage || !event.invite;
      startRow.hidden = true;
    } else {
      status.hidden = true;
      const qualifying = !!(state?.canManage && state?.qualifyingNights?.length) ? state.qualifyingNights : [];
      startRow.hidden = !qualifying.length;
      if (qualifying.length > 1) {
        if (!selectedNightKey || !qualifying.some(item => item.key === selectedNightKey))
          selectedNightKey = qualifying[0].key;
        const sameOptions =
          startSelect.options.length === qualifying.length &&
          qualifying.every(
            (item, i) =>
              startSelect.options[i].value === item.key &&
              startSelect.options[i].textContent === when(item) + ' · ' + item.title,
          );
        if (!sameOptions) {
          startSelect.replaceChildren(
            ...qualifying.map(item => {
              const opt = document.createElement('option');
              opt.value = item.key;
              opt.textContent = when(item) + ' · ' + item.title;
              return opt;
            }),
          );
        }
        if (startSelect.value !== selectedNightKey) startSelect.value = selectedNightKey;
        startSelect.hidden = false;
      } else {
        startSelect.hidden = true;
        selectedNightKey = qualifying.length === 1 ? qualifying[0].key : undefined;
      }
      startBtn.disabled = starting || !selectedNightKey;
    }
    const hidden = state?.mystery?.count ? state.mystery : null;
    card.hidden = !hidden;
    if (hidden) {
      const text =
        hidden.count +
        (hidden.count === 1 ? ' title' : ' titles') +
        (hidden.runtime ? ' · ' + minutes(hidden.runtime) : '') +
        ' · Each shows when it starts';
      if (cardDetail.textContent !== text) cardDetail.textContent = text;
    }
  }
  startBtn.addEventListener('click', async () => {
    const state = store.room.state;
    const qualifying = state?.qualifyingNights || [];
    const chosen = qualifying.find(item => item.key === selectedNightKey) || qualifying[0];
    if (!chosen || starting || !store.room.selected) return;
    starting = true;
    startBtn.disabled = true;
    startSelect.disabled = true;
    try {
      const result = await deps.call('room.events.command', {
        roomId: store.room.selected,
        args: { action: 'room.event.start', eventKey: chosen.key, eventVersion: chosen.eventVersion },
      });
      if (result.status !== 'applied') throw new Error(result.message || 'Could not start that watch night.');
      await deps.lobbyEvents.refresh();
      popover(strip, { text: result.message || 'Watch night started.', state: 'success' });
    } catch (error) {
      popover(startBtn, { text: error.message, state: 'error' });
    } finally {
      starting = false;
      startSelect.disabled = false;
      render();
    }
  });
  edit.addEventListener('click', () => {
    const event = listed();
    if (event) deps.roomEvents.open({ event, onChange: () => deps.lobbyEvents.refresh() });
  });
  copy.addEventListener('click', async () => {
    const event = listed();
    if (!event?.invite) return;
    try {
      await navigator.clipboard.writeText(event.invite);
      popover(copy, { text: 'Invite link copied', state: 'success' });
    } catch (error) {
      popover(copy, { text: error.message, state: 'error' });
    }
  });
  return { nightStrip: { render } };
}
