import * as uburoomControls from '../watch-controls.js';
import * as uburoomIcons from '../icons.js';
import * as uburoomPopover from '../watch-popover.js';
import { highlightQueueEntry, loadThrough } from '../watch-queue-ui.js';
import { poster } from './lobby-art.js';
import { durationLabel, titleRuntime, whenLabel } from './night-time.js';
import { $ } from './page.js';
import { store } from './store.js';

/* A closed room's lounge (docs/ui-behavior.md "Watch nights"): whoever arrives for its watch
   night waits here and joins as soon as a host opens the room. The stage counts down to the night
   (web/watch/lobby-stage.js) and the Queue panel holds its lineup.
   Its hosts stage the lineup from the library and open the room; anyone the room lets suggest
   suggests and agrees from the library, and its hosts accept or dismiss. Under Mystery everyone
   else sees the hidden titles as one summary card. No player, no playback. */
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
// setTimeout's longest wait; a later boundary is checked again when this one fires.
const LONGEST_WAIT = 2 ** 31 - 1;

const ADDS = new Set(['add', 'playNow', 'bulk', 'suggestion.accept']);

const nightCode = value => (/^[\w-]{8}$/.test(value || '') ? value : undefined);

export function mount(host, deps) {
  const section = $('lounge'),
    list = $('lounge-lineup'),
    suggestionsSection = $('lounge-suggestions'),
    suggestionList = $('lounge-suggestion-list'),
    runtime = $('lounge-runtime'),
    empty = $('lounge-empty'),
    openButton = $('lounge-open'),
    browseButton = $('lounge-browse'),
    backButton = $('lounge-back');
  const nightSelect = document.createElement('select');
  nightSelect.id = 'lounge-night-select';
  nightSelect.className = 'lounge-night-select';
  nightSelect.setAttribute('aria-label', 'Watch night to start');
  nightSelect.hidden = true;
  openButton.parentElement.insertBefore(nightSelect, openButton);
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);
  // A /room/<slug> link waiting for the room and night lists that resolve its slug.
  let pending,
    generation = 0,
    busy = false,
    timer,
    selectedOpenNightKey,
    // The night the link that opened this page names (?n=), until it has been shown.
    linked = nightCode(deps.params.get('n'));

  nightSelect.addEventListener('change', () => {
    selectedOpenNightKey = nightSelect.value;
  });

  for (const [button, icon] of [
    [openButton, 'door'],
    [browseButton, 'playlist-add'],
    [backButton, 'arrow-left'],
  ])
    if (!button.querySelector('svg')) button.prepend(uburoomIcons.icon(document, icon));

  function roomId(target) {
    if (UUID.test(target)) return target;
    return (
      store.lobby.knownRooms.find(room => room.slug === target || room.id === target)?.id ||
      deps.lobbyEvents.events().find(event => event.roomSlug === target)?.roomId
    );
  }
  /**
   * Waits in a closed room for its watch night. Resolves true when the lounge (or the room
   * itself, already open) is showing; false when the room has no night to wait for.
   * @param {string} target the room's id or, from a /room/<slug> link, its slug
   * @param {{eventKey?: string}} [options] a night other than the next one
   */
  async function enter(target, { eventKey } = {}) {
    const id = roomId(target);
    if (!id) {
      pending = { target, eventKey };
      return false;
    }
    pending = undefined;
    const ticket = ++generation;
    let view;
    try {
      view = await deps.call('room.staged', {
        roomId: id,
        args: { watch: true, ...(eventKey ? { eventKey } : linked ? { code: linked } : {}) },
      });
    } catch (error) {
      if (ticket === generation && store.lobby.lounge?.roomId === id) leave({ message: error.message });
      return false;
    }
    if (ticket !== generation || store.room.selected) return false;
    if (view.linked && !view.room.open) {
      eventKey = view.night.key;
      linked = undefined;
    }
    return show(id, eventKey, view);
  }
  // The room and night lists changed: a slug link waiting on them may now resolve.
  function resolve() {
    if (pending && !store.room.selected && !store.lobby.lounge && roomId(pending.target))
      void enter(pending.target, pending);
  }
  function show(id, eventKey, view) {
    if (view.room.open) {
      void join(id);
      return true;
    }
    if (!view.night) {
      if (store.lobby.lounge?.roomId === id) leave({ message: 'That watch night is over.' });
      return false;
    }
    const entering = store.lobby.lounge?.roomId !== id;
    store.lobby.lounge = { roomId: id, eventKey, view };
    if (entering) {
      deps.syncRoomUrl(id, view.room.slug);
      deps.placeRoomBar();
      // Phones open on the lineup, which the stage has no room for.
      deps.selectSection('queue');
    }
    render();
    deps.library.refreshSuggestions();
    return true;
  }
  // The room opened, by this host or another: everyone waiting goes straight in.
  async function join(id) {
    try {
      await deps.selectRoom(id);
    } catch (error) {
      if (store.lobby.lounge?.roomId === id)
        popover(openButton.hidden ? backButton : openButton, {
          text: error.message,
          state: 'error',
        });
      return;
    }
    if (store.room.selected !== id) return;
    close();
    void showLinked(id);
  }
  /** Brings the night a link named into view in its open room's queue. */
  async function showLinked(id) {
    const code = linked;
    if (!code) return;
    linked = undefined;
    try {
      const view = await deps.call('room.staged', { roomId: id, args: { code } });
      if (view.linked && store.room.selected === id) deps.nightQueue.show(view.night.key);
    } catch {
      // The room itself is open; the night is in its queue.
    }
  }
  /** What keeps the link's night on the way through sign-in and joining. */
  const nightQuery = () => (linked ? '?n=' + linked : '');
  // Stops showing the lounge; the room's own join ends the server's watch.
  function close() {
    generation++;
    pending = undefined;
    selectedOpenNightKey = undefined;
    nightSelect.hidden = true;
    nightSelect.replaceChildren();
    clearTimeout(timer);
    if (!store.lobby.lounge) return;
    store.lobby.lounge = undefined;
    section.hidden = true;
    $('queue-content').hidden = false;
    deps.selectSection('room');
    uburoomControls.reconcileList(list, [], { key: item => item.id, create: createRow, patch: patchRow });
    uburoomControls.reconcileList(suggestionList, [], suggestionRows);
    deps.library.refreshSuggestions();
  }
  /** Back to the lobby, telling the server this tab stopped watching. */
  function leave({ message } = {}) {
    const lounge = store.lobby.lounge;
    close();
    if (!lounge) return;
    void deps.call('room.staged', { roomId: lounge.roomId, args: { watch: false } }).catch(() => {});
    deps.syncRoomUrl(null);
    deps.placeRoomBar();
    deps.applyRooms(store.lobby.knownRooms);
    if (message) deps.fail(message);
  }
  /** A pushed lounge view, for the room this tab waits in. */
  function receive(message) {
    const lounge = store.lobby.lounge;
    if (!lounge || message.roomId !== lounge.roomId || store.room.selected) return;
    if (!message.view) leave({ message: message.error });
    else show(lounge.roomId, lounge.eventKey, message.view);
  }
  // After a reconnect the server no longer knows this tab waits here.
  function rewatch() {
    const lounge = store.lobby.lounge;
    if (lounge && !store.room.selected) void enter(lounge.roomId, { eventKey: lounge.eventKey });
  }
  async function refresh() {
    const lounge = store.lobby.lounge;
    if (lounge) await enter(lounge.roomId, { eventKey: lounge.eventKey });
  }

  function iconButton(label, icon, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'icon-button';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.append(uburoomIcons.icon(document, icon));
    button.addEventListener('click', () => void guarded(button, action));
    return button;
  }
  async function guarded(button, action) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      if (error?.status === 409) await refresh();
      if (store.lobby.lounge) popover(button.isConnected ? button : list, { text: error.message, state: 'error' });
    } finally {
      busy = false;
      if (button.isConnected) button.disabled = false;
    }
  }
  async function queueCommand(args, options) {
    const lounge = store.lobby.lounge;
    if (!lounge) throw new Error('Room unavailable');
    // What is added here belongs to the night, not to the room's queue.
    const { night } = lounge.view;
    if (night?.state === 'scheduled' && ADDS.has(args.action)) args = { ...args, eventKey: night.key };
    const result = await deps.call(
      'room.queue.command',
      { roomId: lounge.roomId, args: { ...args, expectedRevision: lounge.view.lineup.queueRevision } },
      options,
    );
    await refresh();
    return result;
  }
  // One lineup row, kept across pushes so focus and scroll stay put; patch() brings it up to date.
  function createRow(entry) {
    const row = document.createElement('li');
    if (entry.item.more) {
      row.className = 'lounge-more hint';
      return { el: row, refs: {} };
    }
    // Hidden titles collapse into one card: how many, and for how long.
    if (entry.item.mystery) {
      row.className = 'lounge-item lounge-mystery';
      const copy = document.createElement('div'),
        name = document.createElement('strong'),
        detail = document.createElement('span');
      copy.className = 'lounge-item-copy';
      detail.className = 'hint';
      name.textContent = 'Mystery lineup';
      copy.append(name, detail);
      row.append(uburoomIcons.icon(document, 'sparkles'), copy);
      return { el: row, refs: { detail } };
    }
    row.className = 'lounge-item';
    const copy = document.createElement('div'),
      name = document.createElement('strong'),
      detail = document.createElement('span'),
      badge = document.createElement('span'),
      actions = document.createElement('div'),
      art = poster(document, { fetchArtwork: deps.fetchArtwork, icon: 'film' });
    copy.className = 'lounge-item-copy';
    detail.className = 'hint';
    badge.className = 'lounge-first';
    badge.textContent = 'Up first';
    actions.className = 'lounge-item-actions';
    const current = () => entry.item;
    const up = iconButton('Move up', 'arrow-up', () =>
        queueCommand({ action: 'move', entryId: current().id, targetRank: current().rank - 1 }),
      ),
      down = iconButton('Move down', 'arrow-down', () =>
        queueCommand({ action: 'move', entryId: current().id, targetRank: current().rank + 1 }),
      ),
      remove = iconButton('Remove', 'x', () => queueCommand({ action: 'remove', entryId: current().id }));
    actions.append(up, down, remove);
    copy.append(badge, name, detail);
    row.append(art.element, copy, actions);
    return { el: row, refs: { art, name, detail, badge, actions, up, down, remove } };
  }
  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  const setLabel = (button, label) => {
    if (button.getAttribute('aria-label') === label) return;
    button.setAttribute('aria-label', label);
    button.title = label;
  };
  function patchRow({ el, item, refs }) {
    if (item.more) return setText(el, '+' + item.more + ' more');
    if (item.mystery)
      return setText(
        refs.detail,
        item.mystery.count +
          (item.mystery.count === 1 ? ' title' : ' titles') +
          (item.mystery.runtime ? ' · ' + durationLabel(item.mystery.runtime) : '') +
          ' · Each shows when it starts',
      );
    setText(refs.name, item.title);
    setText(
      refs.detail,
      [item.grandparentTitle || (item.type === 'episode' ? item.parentTitle : ''), titleRuntime(item.duration)]
        .filter(Boolean)
        .join(' · '),
    );
    el.classList.toggle('lounge-item-current', !!item.current);
    refs.badge.hidden = !item.first;
    refs.art.update(
      item.mediaId && item.mediaId !== 'demo'
        ? { item: item.mediaId, type: item.type || 'movie', server: item.serverId }
        : undefined,
    );
    refs.actions.hidden = !!item.current || !item.stage;
    refs.up.hidden = item.rank <= 0;
    refs.down.hidden = item.rank >= item.pending - 1;
    setLabel(refs.up, 'Move ' + item.title + ' up');
    setLabel(refs.down, 'Move ' + item.title + ' down');
    setLabel(refs.remove, 'Remove ' + item.title);
  }
  const suggestionRows = {
    key: item => item.id,
    create(entry) {
      const row = document.createElement('li');
      row.className = 'lounge-item';
      const copy = document.createElement('div'),
        name = document.createElement('strong'),
        detail = document.createElement('span'),
        actions = document.createElement('div');
      copy.className = 'lounge-item-copy';
      detail.className = 'hint';
      actions.className = 'lounge-item-actions';
      const current = () => entry.item;
      const agree = iconButton('Agree', 'thumb-up', () =>
          suggestion({ action: 'suggestion.agree', suggestionId: current().id, agree: !current().agreed }),
        ),
        accept = iconButton('Add to lineup', 'playlist-add', () =>
          suggestion({ action: 'suggestion.accept', suggestionId: current().id }),
        ),
        dismiss = iconButton('Dismiss', 'x', () =>
          suggestion({ action: 'suggestion.dismiss', suggestionId: current().id }),
        );
      actions.append(agree, accept, dismiss);
      copy.append(name, detail);
      row.append(copy, actions);
      return { el: row, refs: { name, detail, agree, accept, dismiss } };
    },
    patch({ item, refs }) {
      const title = item.item.title || 'Untitled';
      setText(refs.name, title);
      setText(
        refs.detail,
        [item.item.grandparentTitle, 'Suggested by ' + item.supporters.join(', ')].filter(Boolean).join(' · '),
      );
      refs.agree.hidden = !item.canSuggest;
      refs.agree.setAttribute('aria-pressed', String(!!item.agreed));
      setLabel(
        refs.agree,
        item.agreed
          ? (item.supporters.length === 1 ? 'Withdraw suggestion of ' : 'Stop agreeing with ') + title
          : 'Agree with suggesting ' + title,
      );
      refs.accept.hidden = refs.dismiss.hidden = !item.canCurate;
      setLabel(refs.accept, 'Add ' + title + ' to the lineup');
      setLabel(refs.dismiss, 'Dismiss ' + title);
    },
  };
  async function showQueueEntry(page, index) {
    const lounge = store.lobby.lounge;
    const current = () => store.lobby.lounge?.view?.lineup === page && !store.room.selected;
    if (!current() || page.mystery) return;
    if (!page.items[index]) {
      const read = args => deps.call('room.queue', { roomId: lounge.roomId, args });
      const items = await loadThrough(page, index, read, current);
      if (!current()) return;
      page.items = items;
      render();
    }
    deps.selectSection('queue');
    requestAnimationFrame(() => {
      if (current()) highlightQueueEntry(list.children[index]);
    });
  }

  /** Draws the lineup in the Queue panel and has the stage count down. Returns whether someone is waiting. */
  function render() {
    const lounge = store.lobby.lounge;
    if (!lounge || store.room.selected) return false;
    const { view } = lounge,
      night = view.night,
      can = view.capabilities,
      now = deps.time.wall();
    const start = Date.parse(night.start),
      end = Date.parse(night.end);
    const items = view.lineup.items,
      pending = items.filter(item => !item.current).length,
      hidden = view.lineup.mystery;
    let rank = 0;
    const rows = items.map((item, index) => ({
      ...item,
      first: index === 0,
      rank: item.current ? -1 : rank++,
      pending,
      stage: can.stage,
    }));
    if (hidden?.count) rows.push({ id: 'mystery', mystery: hidden });
    else if (view.lineup.total > items.length) rows.push({ id: 'more', more: view.lineup.total - items.length });
    uburoomControls.reconcileList(list, rows, { key: item => item.id, create: createRow, patch: patchRow });
    empty.hidden = rows.length > 0;
    empty.textContent = can.stage ? 'Nothing in the lineup yet. Add media to stage it.' : 'Nothing in the lineup yet.';
    // The Mystery card already says how many and how long.
    runtime.textContent =
      view.lineup.total && !hidden?.count
        ? durationLabel(view.lineup.runtime) +
          // Its curators see the whole lineup and are reminded who doesn't.
          (view.mystery?.active && !view.mystery.hidden ? ' · Mystery for guests' : '')
        : '';
    const suggestions = (view.suggestions || []).map(entry => ({
      ...entry,
      canSuggest: can.suggest,
      canCurate: can.curate,
    }));
    uburoomControls.reconcileList(suggestionList, suggestions, suggestionRows);
    suggestionsSection.hidden = !suggestions.length;
    const qualifying = (view.nights || []).filter(item => item.qualifiesShowtime);
    if (can.open && qualifying.length > 1) {
      const options = [
        ...qualifying.map(item => ({
          value: item.key,
          label: whenLabel(item.start, now) + ' · ' + item.title,
        })),
        { value: '', label: 'Open without starting a watch night' },
      ];
      const preferred =
        selectedOpenNightKey !== undefined && options.some(o => o.value === selectedOpenNightKey)
          ? selectedOpenNightKey
          : qualifying.some(item => item.key === (lounge.eventKey || night?.key))
            ? lounge.eventKey || night?.key
            : qualifying[0].key;
      selectedOpenNightKey = preferred;
      const sameOptions =
        nightSelect.options.length === options.length &&
        options.every(
          (o, i) => nightSelect.options[i].value === o.value && nightSelect.options[i].textContent === o.label,
        );
      if (!sameOptions) {
        nightSelect.replaceChildren(
          ...options.map(o => {
            const opt = document.createElement('option');
            opt.value = o.value;
            opt.textContent = o.label;
            return opt;
          }),
        );
      }
      if (nightSelect.value !== selectedOpenNightKey) nightSelect.value = selectedOpenNightKey;
      nightSelect.hidden = false;
    } else {
      nightSelect.hidden = true;
      selectedOpenNightKey = qualifying.length === 1 ? qualifying[0].key : undefined;
    }
    openButton.hidden = !can.open;
    browseButton.hidden = !can.stage;
    $('lounge-note').hidden = !rows.length;
    $('queue-content').hidden = true;
    section.hidden = false;
    deps.lobbyStage.render();
    // "Starting now" begins at the start; at the end the server picks the next night or none.
    clearTimeout(timer);
    const next = (start > now ? start : end) - now;
    // One whose time passed stays until its hosts decide.
    if (next <= 0) return true;
    timer = setTimeout(() => (start > now ? render() : void refresh()), Math.min(Math.max(next, 1000), LONGEST_WAIT));
    return true;
  }

  /**
   * What the library treats as the room while someone waits in a closed one: a host stages it (adding
   * queues, Play puts a video first); anyone the room lets suggest suggests and agrees.
   */
  function player() {
    const lounge = store.lobby.lounge;
    if (!lounge || store.room.selected) return undefined;
    const can = lounge.view.capabilities;
    if (!can.stage && !can.suggest) return undefined;
    return {
      id: lounge.roomId,
      durable: true,
      staging: !!can.stage,
      capabilities: { addQueue: !!can.stage, suggestMedia: !!can.suggest },
      suggestions: lounge.view.suggestions || [],
    };
  }
  /** A suggestion, agreement, acceptance or dismissal in the closed room. */
  async function suggestion(args) {
    const result = await queueCommand(args, { timeoutMs: 35000 });
    if (result?.status && result.status !== 'applied') throw new Error(result.message || 'Try again.');
    return result;
  }
  /** Stages every episode of a show or a season. */
  async function bulk(item, trigger) {
    try {
      const result = await queueCommand(
        {
          action: 'bulk',
          type: item.type,
          mediaId: String(item.id),
          ...(item.serverId ? { serverId: item.serverId } : {}),
          unfinished: false,
          includeSpecials: false,
        },
        { timeoutMs: 35000 },
      );
      if (result?.status && result.status !== 'applied') throw new Error(result.message || 'Try again.');
      if (trigger) popover(trigger, { text: 'Added the episodes to the lineup.', state: 'success' });
    } catch (error) {
      if (trigger) popover(trigger, { text: error.message, state: 'error' });
    }
  }
  /** Adds a library video to the staged lineup, or puts it first. */
  async function stage(item, { first = false, trigger } = {}) {
    await queueCommand({ action: first ? 'playNow' : 'add', item }, { timeoutMs: 35000 });
    const text = first ? (item.title || 'It') + ' is up first.' : 'Added ' + (item.title || 'item') + ' to the lineup.';
    popover(trigger || (browseButton.hidden ? backButton : browseButton), { text, state: 'success' });
    return { status: 'applied' };
  }

  openButton.addEventListener(
    'click',
    () =>
      void guarded(openButton, async () => {
        const lounge = store.lobby.lounge;
        if (!lounge) return;
        const qualifying = (lounge.view.nights || []).filter(item => item.qualifiesShowtime);
        const explicitKey = !nightSelect.hidden ? nightSelect.value : selectedOpenNightKey;
        const chosen = explicitKey ? qualifying.find(item => item.key === explicitKey) : undefined;
        const args = chosen
          ? { eventKey: chosen.key, ...(chosen.eventVersion ? { eventVersion: chosen.eventVersion } : {}) }
          : !nightSelect.hidden && nightSelect.value === ''
            ? {}
            : lounge.eventKey && qualifying.some(item => item.key === lounge.eventKey)
              ? { eventKey: lounge.eventKey }
              : {};
        const opened = await deps.call('room.reopen', { roomId: lounge.roomId, args }, { timeoutMs: 35000 });
        await deps.selectRoom(opened.id);
        if (store.room.selected === opened.id) close();
      }),
  );
  browseButton.addEventListener('click', () => deps.browseMedia());
  backButton.addEventListener('click', () => leave());

  return {
    lounge: {
      enter,
      resolve,
      receive,
      rewatch,
      showLinked,
      nightQuery,
      render,
      player,
      stage,
      suggestion,
      bulk,
      leave,
      close,
      showQueueEntry,
    },
  };
}
