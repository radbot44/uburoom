import * as uburoomIcons from '../icons.js';
import * as uburoomPopover from '../watch-popover.js';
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
  const strip = element('div', 'queue-night', 'queue-night'),
    label = element('span', 'queue-night-label', 'queue-night-label'),
    edit = iconButton('queue-night-edit', 'Edit event', 'edit'),
    copy = iconButton('queue-night-copy', 'Copy invite', 'copy'),
    card = element('div', 'queue-mystery', 'queue-mystery'),
    cardTitle = element('strong'),
    cardDetail = element('span', 'hint', 'queue-mystery-detail');
  strip.hidden = card.hidden = true;
  strip.append(label, edit, copy);
  cardTitle.textContent = 'Mystery lineup';
  card.append(cardTitle, cardDetail);
  // Above the queue timeline, inside the panel the Queue UI built.
  $('queue-body').prepend(strip, card);
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);

  // This night as its row reads it, in the viewer's own day.
  function when(night, now = Date.now()) {
    const start = new Date(night.start);
    if (start.getTime() <= now) return 'Now';
    const today = new Date(now),
      tomorrow = new Date(now);
    tomorrow.setDate(today.getDate() + 1);
    const time = start.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const day =
      start.toDateString() === today.toDateString()
        ? start.getHours() >= 17
          ? 'Tonight'
          : 'Today'
        : start.toDateString() === tomorrow.toDateString()
          ? 'Tomorrow'
          : start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    return day + ' · ' + time;
  }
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
    strip.hidden = !night;
    if (night) {
      const text = when(night) + ' · ' + night.title;
      if (label.textContent !== text) label.textContent = text;
      const event = listed();
      edit.hidden = !event?.canEdit;
      copy.hidden = !event?.canManage || !event.invite;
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
