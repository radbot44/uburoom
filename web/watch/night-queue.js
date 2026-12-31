import * as uburoomControls from '../watch-controls.js';
import * as uburoomDialogs from '../watch-dialogs.js';
import * as uburoomIcons from '../icons.js';
import { appendAction, panelFor } from '../watch-menu.js';
import * as uburoomPopover from '../watch-popover.js';
import { poster } from './lobby-art.js';
import {
  durationLabel,
  isLate,
  isMissed,
  isToday,
  isTomorrow,
  leadNight,
  nextChange,
  plannedLabel,
  roundClock,
  titleRuntime,
} from './night-time.js';
import { $ } from './page.js';
import { store } from './store.js';

/* The watch nights waiting at the bottom of a live room's queue (docs/ui-behavior.md "Watch nights"). Each
   is a pink group with its own videos: what people add plays first, and only a host starts a night. The
   stage says which night is next once the queue runs out. */
const PAGE = 100;
// A long lineup starts with this many rows.
const SHOWN = 5;
// setTimeout's longest wait; a later boundary is checked again when this one fires.
const LONGEST_WAIT = 2 ** 31 - 1;

export function mount(deps) {
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const setText = (node, text = '') => {
    if (node.textContent !== text) node.textContent = text;
  };
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);
  const now = () => deps.time.wall();
  const titles = (count, kind = '') => count + ' ' + kind + (count === 1 ? 'title' : 'titles');

  /* Hidden titles as one card: how many and for how long, never which. */
  function mysteryCard() {
    const card = element('div', 'queue-mystery'),
      copy = element('div', 'queue-mystery-copy'),
      title = element('strong'),
      detail = element('span', 'hint');
    copy.append(title, detail);
    card.append(uburoomIcons.icon(document, 'sparkles'), copy);
    return {
      card,
      patch(count, runtime) {
        card.hidden = !count;
        setText(title, titles(count, 'mystery '));
        setText(
          detail,
          (runtime ? durationLabel(runtime) + '. ' : '') +
            (count === 1 ? 'It shows' : 'Each shows') +
            ' when it starts.',
        );
      },
    };
  }
  // A Mystery night that is on keeps its remaining titles in the room's own queue.
  const remaining = mysteryCard();
  remaining.card.id = 'queue-mystery';
  remaining.card.hidden = true;
  const host = element('div', 'queue-nights');
  host.id = 'queue-nights';
  $('queue-body').querySelector('.queue-bottom').before(remaining.card);
  $('queue-body').append(host);

  let roomId,
    editing,
    busy = false,
    timer;
  const toggled = new Set(),
    whole = new Set(),
    pages = new Map();

  function forget() {
    toggled.clear();
    whole.clear();
    pages.clear();
    editing = undefined;
  }

  /* One night's videos, read when its group is open and again when the queue changes. */
  const stamp = (state, night) =>
    [state.epoch, state.queueSummary?.queueRevision, night.eventVersion, night.count, !!night.hidden].join(':');
  async function read(state, night) {
    const wanted = stamp(state, night),
      kept = pages.get(night.key);
    if (night.hidden || kept?.wanted === wanted) return;
    const entry = { page: kept?.page, wanted, error: undefined };
    pages.set(night.key, entry);
    try {
      let items = [],
        page;
      // A long lineup comes a page at a time; one that changes meanwhile is read from the start again.
      do {
        const next = await deps.call('room.queue', {
          roomId: state.id,
          args: { eventKey: night.key, offset: items.length, limit: PAGE },
        });
        if (pages.get(night.key) !== entry) return;
        items = page && page.queueRevision !== next.queueRevision ? [] : [...items, ...next.items];
        page = items.length || !next.total ? next : undefined;
        if (page && !next.items.length) break;
      } while (!page || items.length < page.total);
      entry.page = { ...page, items };
    } catch (error) {
      entry.error = error.message;
    }
    if (pages.get(night.key) === entry) render();
  }

  async function guarded(anchor, action) {
    if (busy) return;
    busy = true;
    anchor.setAttribute('aria-busy', 'true');
    try {
      await action();
    } catch (error) {
      popover(anchor.isConnected && anchor.getClientRects().length ? anchor : host, {
        text: error.message,
        state: 'error',
      });
    } finally {
      busy = false;
      anchor.removeAttribute('aria-busy');
      render();
    }
  }
  async function command(action, night, args = {}) {
    const result = await deps.call('room.events.command', {
      roomId: store.room.selected,
      args: { action, eventKey: night.key, eventVersion: night.eventVersion, ...args },
    });
    if (result.status !== 'applied') throw new Error(result.message || 'That watch night changed. Try again.');
    await deps.lobbyEvents.refresh();
    return result;
  }
  async function lineupCommand(night, args) {
    const page = pages.get(night.key)?.page;
    const result = await deps.call('room.queue.command', {
      roomId: store.room.selected,
      args: { ...args, expectedRevision: page?.queueRevision ?? store.room.state?.queueSummary?.queueRevision },
    });
    if (result?.status && result.status !== 'applied') throw new Error(result.message || 'Try again.');
  }

  /* Starting a night over something that is playing asks which of the two gives way. */
  let question;
  function startQuestion() {
    if (question) return question;
    const dialog = element('dialog', 'watch-dialog dialog-small night-start-dialog'),
      header = element('header'),
      title = element('h2'),
      dismiss = uburoomControls.button(document, { label: 'Close', icon: 'x', iconOnly: true }),
      form = element('form', 'dialog-form'),
      playing = element('p', 'hint'),
      choices = element('fieldset', 'night-start-choices'),
      footer = element('div', 'dialog-footer'),
      cancel = uburoomControls.button(document, { label: 'Cancel', responsive: false }),
      start = uburoomControls.button(document, { label: 'Start', responsive: false });
    dialog.id = 'night-start-dialog';
    title.id = 'night-start-title';
    dialog.setAttribute('aria-labelledby', title.id);
    form.method = 'dialog';
    choices.append(element('legend', 'visually-hidden', 'When to start'));
    const option = (value, label) => {
      const row = element('label', 'night-start-choice'),
        input = element('input'),
        copy = element('span'),
        detail = element('small', 'hint');
      input.type = 'radio';
      input.name = 'night-start';
      input.value = value;
      copy.append(element('strong', '', label), detail);
      row.append(input, copy);
      choices.append(row);
      return { input, detail };
    };
    const next = option('next', 'When this video ends'),
      immediate = option('now', 'Right now');
    immediate.detail.textContent = 'This video goes back in the queue where you left off';
    start.type = 'submit';
    start.className = 'primary';
    start.value = 'start';
    header.append(title, dismiss);
    footer.append(cancel, start);
    form.append(playing, choices, footer);
    dialog.append(header, form);
    document.body.append(dialog);
    uburoomDialogs.register(dialog);
    for (const button of [dismiss, cancel])
      button.addEventListener('click', () => uburoomDialogs.close(dialog, 'cancel'));
    return (question = { dialog, title, playing, next, immediate });
  }
  function ask(night, state) {
    const { dialog, title, playing, next, immediate } = startQuestion();
    if (dialog.open) return Promise.resolve();
    title.textContent = 'Start ' + night.title + '?';
    playing.textContent = state.title + ' is still playing.';
    const left = state.durationUnknown ? 0 : (state.state?.duration || 0) - (state.state?.position || 0),
      minutes = Math.ceil(left / 60);
    next.detail.textContent =
      left <= 0
        ? 'As soon as it’s over'
        : minutes === 1
          ? 'In about a minute'
          : 'In about ' + (minutes < 60 ? minutes + ' minutes' : durationLabel(minutes));
    next.input.checked = true;
    return new Promise(resolve => {
      dialog.addEventListener(
        'close',
        () => resolve(dialog.returnValue === 'start' ? (immediate.input.checked ? 'now' : 'next') : undefined),
        { once: true },
      );
      uburoomDialogs.open(dialog);
      next.input.focus();
    });
  }
  /** Asks how a night gives way to what is on, or takes an idle room as it is. Undefined when called off. */
  async function askStart(night, asking) {
    if (!store.room.state?.mediaId) return 'next';
    asking?.();
    return ask(night, store.room.state);
  }
  /** Starts a night in the current room. `paused` leaves its first video waiting where nothing was on. */
  async function begin(night, { when = 'next', paused = false } = {}) {
    const idle = !store.room.state?.mediaId;
    const result = await command('room.event.start', night, { when, ...(paused ? { paused } : {}) });
    if (result.playing === false)
      throw new Error('The night is on, but its first video didn’t load. ' + result.message);
    return idle && paused ? 'waiting' : idle || when === 'now' ? 'playing' : 'next';
  }
  async function start(night, anchor) {
    const state = store.room.state;
    if (!state || busy) return;
    const when = state.mediaId ? await ask(night, state) : 'next';
    if (!when || store.room.state?.id !== state.id) return;
    await guarded(anchor, async () => {
      const result = await command('room.event.start', night, { when });
      popover($('queue-title'), { text: result.message || 'Watch night started.', state: 'success' });
    });
  }

  // What the scheduler and the cancel question need to know about a night. One whose time passed is on no list.
  async function details(night) {
    const listed = deps.lobbyEvents.events().find(event => event.key === night.key);
    if (listed) return listed;
    const view = await deps.call('room.staged', { roomId: store.room.selected, args: { eventKey: night.key } });
    return view.night;
  }
  const edit = (night, anchor, focus) =>
    guarded(anchor, async () => {
      const event = await details(night);
      await deps.roomEvents.open({ event, focus, onChange: () => deps.lobbyEvents.refresh() });
    });

  /* A night's rows. */
  const lineupRows = {
    key: item => item.id,
    create(entry) {
      const row = element('li', 'queue-night-item'),
        art = poster(document, { fetchArtwork: deps.fetchArtwork, icon: 'film' }),
        copy = element('div', 'queue-night-item-copy'),
        name = element('strong'),
        detail = element('span', 'hint'),
        actions = element('div', 'queue-night-item-actions');
      const act = (label, icon, run) => {
        const button = uburoomControls.button(document, { label, icon, iconOnly: true });
        button.addEventListener('click', () => void guarded(button, () => run(entry.item)));
        actions.append(button);
        return button;
      };
      const move = by => item =>
        lineupCommand(item.night, { action: 'move', entryId: item.id, targetRank: item.rank + by });
      const up = act('Move up', 'arrow-up', move(-1)),
        down = act('Move down', 'arrow-down', move(1)),
        remove = act('Remove', 'x', item => lineupCommand(item.night, { action: 'remove', entryId: item.id }));
      copy.append(name, detail);
      row.append(art.element, copy, actions);
      return { el: row, refs: { art, name, detail, actions, up, down, remove } };
    },
    patch({ item, refs }) {
      setText(refs.name, item.title);
      setText(
        refs.detail,
        [item.grandparentTitle || (item.type === 'episode' ? item.parentTitle : ''), titleRuntime(item.duration)]
          .filter(Boolean)
          .join(' · '),
      );
      refs.art.update(
        item.mediaId && item.mediaId !== 'demo' && item.thumb !== 'none' && !item.serverId?.startsWith('peer:')
          ? { item: item.mediaId, type: item.type || 'movie', server: item.serverId, room: roomId }
          : undefined,
      );
      refs.actions.hidden = !item.editing;
      refs.up.disabled = item.rank <= 0;
      refs.down.disabled = item.rank >= item.total - 1;
      for (const [button, label] of [
        [refs.up, 'Move ' + item.title + ' up'],
        [refs.down, 'Move ' + item.title + ' down'],
        [refs.remove, 'Remove ' + item.title],
      ])
        if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', (button.title = label));
    },
  };

  const groups = {
    key: night => (night.lead ? 'lead:' : 'later:') + night.key,
    create(entry) {
      const night = () => entry.item;
      const group = element('section', 'queue-night'),
        name = element(night().lead ? 'div' : 'button', 'queue-night-name'),
        copy = element('span', 'queue-night-copy'),
        when = element('span', 'queue-night-when'),
        title = element('strong', 'queue-night-title'),
        count = element('span', 'queue-night-count hint'),
        startButton = uburoomControls.button(document, {
          label: 'Start watch night',
          icon: 'player-play',
          responsive: false,
        }),
        more = uburoomControls.button(document, { label: 'More', icon: 'dots', iconOnly: true }),
        note = element('p', 'queue-night-note hint'),
        noteText = element('span'),
        list = element('ul', 'queue-night-list'),
        hidden = mysteryCard(),
        status = element('p', 'queue-night-status hint'),
        footer = element('div', 'queue-night-footer');
      group.dataset.nightKey = night().key;
      list.id = 'queue-night-list-' + night().key;
      copy.append(when, title);
      name.append(copy);
      if (!night().lead) {
        name.type = 'button';
        name.setAttribute('aria-controls', list.id);
        name.append(count, uburoomIcons.icon(document, 'chevron-down'));
        name.addEventListener('click', () => {
          const { key } = night();
          if (!toggled.delete(key)) toggled.add(key);
          render();
        });
      }
      startButton.classList.add('queue-night-start');
      startButton.addEventListener('click', () => void start(night(), startButton));
      more.classList.add('queue-night-more');
      note.append(uburoomIcons.icon(document, 'clock'), noteText);
      const footerButton = (label, icon, run) => {
        const button = uburoomControls.button(document, { label, icon, responsive: false });
        button.addEventListener('click', () => void run(button));
        footer.append(button);
        return button;
      };
      const showAll = footerButton('Show all', undefined, () => {
          whole.add(night().key);
          render();
        }),
        retime = footerButton('Pick a new time', 'calendar-event', button => edit(night(), button, 'when')),
        release = footerButton('Move to queue', undefined, button =>
          guarded(button, async () => {
            const result = await command('room.event.release', night());
            popover($('queue-title'), { text: result.message, state: 'success' });
          }),
        ),
        add = footerButton('Add videos', 'playlist-add', button => edit(night(), button, 'lineup')),
        done = footerButton('Done', undefined, () => {
          editing = undefined;
          render();
          more.focus();
        });
      group.append(name, startButton, more, note, list, hidden.card, status, footer);
      const menu = panelFor(more, 'Watch night', true);
      const item = (label, icon, run) => appendAction(menu, label, icon, () => void run());
      const startItem = item('Start watch night', 'player-play', () => start(night(), more)),
        editItem = item('Edit', 'edit', () => edit(night(), more)),
        arrange = item('Edit lineup', 'queue', () => {
          editing = night().key;
          render();
        }),
        invite = item('Copy invite', 'copy', () =>
          guarded(more, async () => {
            const event = await details(night());
            await navigator.clipboard.writeText(event.invite);
            popover(more, { text: 'Invite link copied', state: 'success' });
          }),
        ),
        cancel = item('Cancel night', 'trash', () =>
          guarded(more, async () => deps.lobbyEvents.cancel(await details(night()), more)),
        );
      cancel.classList.add('night-menu-danger');
      return {
        el: group,
        refs: {
          name,
          when,
          title,
          count,
          startButton,
          more,
          menu,
          note,
          noteText,
          list,
          hidden,
          status,
          footer,
          showAll,
          retime,
          release,
          add,
          done,
          startItem,
          editItem,
          arrange,
          invite,
        },
      };
    },
    patch({ el: group, item: night, refs }) {
      const at = now(),
        missed = isMissed(night, at),
        entry = pages.get(night.key),
        arranging = night.open && night.canManage && editing === night.key;
      group.classList.toggle('queue-night-closed', !night.open);
      setText(refs.when, plannedLabel(night, at));
      setText(refs.title, night.title);
      setText(refs.count, night.count + (night.count === 1 ? ' video' : ' videos'));
      if (!night.lead) refs.name.setAttribute('aria-expanded', String(night.open));
      // Before the day itself, starting early waits in the menu.
      const today = isLate(night, at) || (!missed && isToday(night.start, at));
      refs.startButton.hidden = !night.open || !night.canManage || !today;
      refs.more.hidden = !night.open || !night.canManage;
      if (refs.more.hidden && refs.menu.matches(':popover-open')) refs.menu.hidePopover();
      const label = 'More for ' + night.title;
      if (refs.more.getAttribute('aria-label') !== label) refs.more.setAttribute('aria-label', label);
      refs.startItem.hidden = !refs.startButton.hidden;
      refs.editItem.hidden = !night.canEdit;
      refs.arrange.hidden = arranging || !night.count;
      refs.invite.hidden = missed;
      refs.note.hidden = !night.open || !night.overrun;
      if (night.overrun) setText(refs.noteText, 'Your queue may run until about ' + roundClock(night.overrun));

      const items = night.open && !night.hidden && night.count ? entry?.page?.items || [] : [];
      const shown = whole.has(night.key) || arranging ? items : items.slice(0, SHOWN);
      refs.list.hidden = !shown.length;
      uburoomControls.reconcileList(
        refs.list,
        shown.map((item, rank) => ({ ...item, rank, night, total: entry.page.total, editing: arranging })),
        lineupRows,
      );
      refs.hidden.patch(night.open && night.hidden ? night.count : 0, night.runtime);
      const loading = night.open && !night.hidden && night.count && !entry?.page;
      setText(
        refs.status,
        !night.open ? '' : entry?.error || (loading ? 'Loading…' : night.count ? '' : 'No videos yet'),
      );
      refs.status.hidden = !refs.status.textContent;
      const rest = items.length - shown.length;
      refs.showAll.hidden = !rest;
      if (rest) uburoomControls.content(refs.showAll, { label: 'Show ' + rest + ' more', responsive: false });
      refs.retime.hidden = !night.open || !missed || !night.canEdit || arranging;
      refs.release.hidden = !night.open || !missed || !night.canManage || arranging;
      // With nothing in it yet, videos are what it needs.
      refs.add.hidden = !night.open || !night.canEdit || (!arranging && !!night.count);
      refs.done.hidden = !arranging;
      refs.footer.hidden = [...refs.footer.children].every(button => button.hidden);
    },
  };

  /** Draws the nights and, once nothing is playing, has the stage say which one is next. */
  function render() {
    const state = store.room.state,
      at = now();
    if (state?.id !== roomId) {
      roomId = state?.id;
      forget();
    }
    const nights = state?.nights || [];
    const lead = leadNight(nights, at) || nights[0];
    // The night coming up is open; the rest are a line each, one that never happened last.
    const rows = [lead, ...nights.filter(night => night !== lead)].filter(Boolean).map(night => {
      const first = night === lead;
      return { ...night, lead: first, open: first || toggled.has(night.key) || editing === night.key };
    });
    rows.sort((a, b) => Number(b.lead) - Number(a.lead) || Number(isMissed(a, at)) - Number(isMissed(b, at)));
    if (lead && !isMissed(lead, at) && !isLate(lead, at)) {
      const current = state.mediaId ? Math.max(0, (state.state?.duration || 0) - (state.state?.position || 0)) : 0,
        ends = at + (current + (state.queueSeconds || 0)) * 1000;
      if ((current || state.queueSeconds) && ends > Date.parse(lead.start)) rows[0].overrun = ends;
    }
    // An emptied lineup has nothing to read, and a page on its way for it is dropped.
    for (const key of pages.keys()) if (!nights.some(night => night.key === key && night.count)) pages.delete(key);
    if (editing && !nights.some(night => night.key === editing && night.count)) editing = undefined;
    uburoomControls.reconcileList(host, rows, groups);
    host.hidden = !rows.length;
    for (const night of rows) if (night.open && night.count) void read(state, night);
    remaining.patch(state?.mystery?.count || 0, state?.mystery?.runtime);
    // A room can be a mystery without a night.
    remaining.card.classList.toggle('night-accent', !!state?.night?.mystery);
    clearTimeout(timer);
    if (nights.length)
      timer = setTimeout(
        () => deps.renderVisibility(),
        Math.min(Math.max(nextChange(nights, at) - at + 250, 1000), LONGEST_WAIT),
      );
  }

  /** What an idle stage says about the next night: undefined while the room has something else to show. */
  function stage(state) {
    if (!state || state.mediaId || state.mediaUrl || state.offlineLocal || state.peerRoom?.media) return undefined;
    const at = now(),
      night = leadNight(state.nights, at);
    if (!night || (state.ending && (state.ending.state !== 'finished' || state.ending.error))) return undefined;
    const kicker = plannedLabel(night, at);
    if (isLate(night, at))
      return {
        night,
        kicker,
        title: night.title,
        hint: night.canManage ? 'Start when everyone’s ready.' : 'Waiting for a host to start it.',
        start: !!night.canManage,
        browse: 'Add something first',
      };
    // The queue ran out: it stops at the night instead of playing into it.
    if (!state.ending || !(isToday(night.start, at) || isTomorrow(night.start, at))) return undefined;
    return {
      night,
      kicker,
      title: night.title + ' is next',
      hint: 'Add something to keep watching ' + (isToday(night.start, at) ? 'until then.' : 'tonight.'),
      start: false,
      browse: 'Browse media',
    };
  }
  /** Brings one of this room's nights into view, ready to be rearranged. */
  function show(key, { arrange = false } = {}) {
    const night = store.room.state?.nights?.find(item => item.key === key);
    if (!night) return false;
    toggled.add(key);
    if (arrange && night.canManage) editing = key;
    render();
    deps.selectSection('queue');
    requestAnimationFrame(() =>
      host.querySelector('[data-night-key="' + key + '"]')?.scrollIntoView({ block: 'nearest' }),
    );
    return true;
  }
  $('empty-start').addEventListener('click', event => {
    const shown = stage(store.room.state);
    if (shown?.start) void start(shown.night, event.currentTarget);
  });
  return { nightQueue: { render, stage, show, askStart, begin } };
}
