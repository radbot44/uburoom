/* Plans a watch night beside Media: its posters add titles while this panel stands where Queue was. Editing a scheduled
   night's settings is web/watch-events.js. */
import * as uburoomIcons from '../icons.js';
import * as uburoomPopover from '../watch-popover.js';
import { eventTime, formatter, wallTime } from '../../shared/event-time.mjs';
import { poster } from './lobby-art.js';
import { clockLabel, durationLabel, whenLabel } from './night-time.js';
import {
  MYSTERY_TITLE,
  USUAL_MINUTES,
  cardArg,
  daysAhead,
  discordArg,
  discordChoices,
  discordReason,
  isWhole,
  lineupItem,
  lineupMinutes,
  mediaKey,
  onDay,
  postFor,
  suggestedName,
  suggestedStart,
} from './night-draft.js';

const NEW_ROOM = 'new',
  PRIVATE_ROOM = 'new-private';
// Titles one submission can add (server/room-events.js).
const MAX_TITLES = 20;
const STEP = 15 * 60 * 1000;
// Days with a button of their own; Later opens the calendar.
const DAY_BUTTONS = 4;
const DISCORD_KEY = 'uburoom.nightDiscord';
const pad = value => String(value).padStart(2, '0');
const dateValue = at => at.getFullYear() + '-' + pad(at.getMonth() + 1) + '-' + pad(at.getDate());
const clockValue = at => pad(at.getHours()) + ':' + pad(at.getMinutes());

/**
 * @param {{request: Function, artwork: Function, every: Function, showMedia: Function, showNight: Function, changed: Function,
 *   discordHelp: object}} deps `changed` runs whenever the panel opens, closes or its titles change.
 */
export function mount({ request, artwork, every, showMedia, showNight, changed, discordHelp }) {
  const $ = id => document.getElementById(id),
    panel = $('night-planner'),
    form = $('planner-form'),
    room = $('planner-room'),
    name = $('planner-name'),
    length = $('planner-length'),
    secret = $('planner-secret'),
    titles = $('planner-titles'),
    earlier = $('planner-earlier'),
    later = $('planner-later'),
    time = $('planner-time'),
    when = $('planner-when'),
    days = $('planner-days'),
    date = $('planner-date'),
    discordRow = $('planner-discord-row'),
    discord = $('planner-discord'),
    discordDetail = $('planner-discord-detail'),
    discordAction = $('planner-discord-action'),
    eventSelect = $('planner-event'),
    postSelect = $('planner-post'),
    save = $('planner-save');
  const lead = poster(document, { fetchArtwork: artwork, icon: 'film' });
  $('planner-art').append(lead.element);

  let open = false,
    busy = false,
    ticket = 0,
    loading = Promise.resolve(),
    opener,
    onChange,
    // The night being added to; undefined for a new one.
    editing,
    // An edited night's own titles and the queue revision an addition must match.
    existing,
    picked = [],
    start = suggestedStart(),
    // The clock time asked for, which a passed Tonight can move on and another day gives back.
    wanted,
    startChanged = false,
    ownName = false,
    choices = { events: [], posts: [] },
    help,
    // The request ID of the last submission, kept while its payload is unchanged so a retry after a timeout
    // returns the night it already made.
    submission;

  const option = (value, label) => new Option(label, value);
  for (let minutes = 0; minutes < 24 * 60; minutes += 15) {
    const at = new Date(2000, 0, 1, 0, minutes);
    time.append(option(clockValue(at), clockLabel(at)));
  }
  const dayButtons = Array.from({ length: DAY_BUTTONS }, (_, ahead) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.addEventListener('click', () => pickDay(ahead));
    return button;
  });
  days.prepend(...dayButtons);

  const present = () => new Set((existing?.items || []).map(mediaKey));
  const has = item => picked.some(entry => mediaKey(entry) === mediaKey(item)) || present().has(mediaKey(item));
  const locked = item => present().has(mediaKey(item));
  const minutes = () => lineupMinutes(picked, existing?.runtime);

  /* Titles. */
  function toggle(raw) {
    const item = lineupItem(raw);
    if (busy || locked(item)) return;
    if (has(item)) picked = picked.filter(entry => mediaKey(entry) !== mediaKey(item));
    else if (picked.length >= MAX_TITLES) throw new Error('You can add up to ' + MAX_TITLES + ' titles at once.');
    else picked.push(item);
    titlesChanged();
  }
  function titlesChanged() {
    suggest();
    renderTitles();
    renderTime();
    render();
    changed();
  }
  // The name follows the first title until someone writes their own.
  function suggest() {
    if (editing || ownName) return;
    const suggested = suggestedName(picked[0]);
    name.value = suggested && secret.getAttribute('aria-pressed') === 'true' ? MYSTERY_TITLE : suggested;
  }
  const artOf = item =>
    item && item.thumb !== 'none' && item.mediaId !== 'demo'
      ? { item: item.mediaId, type: item.type || 'movie', server: item.serverId }
      : undefined;
  function renderTitles() {
    const all = [...(existing?.items || []), ...picked];
    lead.update(artOf(all[0]));
    panel.dataset.empty = String(!all.length);
    const total = (existing?.total || 0) + picked.length,
      // What it really runs; the night itself lasts at least a quarter of an hour.
      runtime =
        minutes() &&
        Math.ceil(picked.reduce((sum, item) => sum + (Number(item.duration) || 0), 0) / 60 + (existing?.runtime || 0));
    length.textContent = !total
      ? 'Press + on a poster'
      : [
          runtime ? durationLabel(runtime) : '',
          total > 1 ? total + ' titles' : picked.some(isWhole) ? 'Every episode' : '',
        ]
          .filter(Boolean)
          .join(' · ');
    const { scrollLeft } = titles;
    const kept = new Map([...titles.children].map(row => [row.dataset.key, row]));
    titles.replaceChildren(
      ...(all.length > 1 ? all : []).map(item => {
        const key = mediaKey(item) + (locked(item) ? ':kept' : '');
        if (kept.has(key)) return kept.get(key);
        const row = document.createElement('li'),
          art = poster(document, {
            fetchArtwork: artwork,
            icon: isWhole(item) || item.type === 'episode' ? 'tv' : 'film',
          });
        row.dataset.key = key;
        art.update(artOf(item));
        row.append(art.element);
        row.title = suggestedName(item);
        if (!locked(item)) {
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.title = 'Remove ' + suggestedName(item);
          remove.setAttribute('aria-label', remove.title);
          remove.append(uburoomIcons.icon(document, 'x'));
          remove.addEventListener('click', () => {
            const next = row.nextElementSibling || row.previousElementSibling;
            toggle(item);
            (next?.isConnected ? next.querySelector('button') : name)?.focus({ preventScroll: true });
          });
          row.append(remove);
        }
        return row;
      }),
    );
    titles.scrollLeft = scrollLeft;
  }

  /* When. */
  function setStart(at, { keepWanted = false } = {}) {
    start = at;
    startChanged = true;
    if (!keepWanted) wanted = clockValue(at);
    renderTime();
  }
  function pickDay(ahead) {
    const [hours, mins] = wanted.split(':').map(Number);
    let at = onDay(new Date(2000, 0, 1, hours, mins), ahead);
    // Tonight moves a passed time on; near midnight that can be tomorrow already.
    if (at.getTime() <= Date.now()) at = suggestedStart();
    setStart(at, { keepWanted: true });
  }
  function step(by) {
    const at = new Date(start.getTime() + by);
    if (at.getTime() > Date.now()) setStart(at);
  }
  // Day names change at midnight, and "In 45 min" by the minute, without disturbing anything else.
  function renderTime() {
    const now = Date.now(),
      ahead = daysAhead(start, now);
    for (const [index, button] of dayButtons.entries()) {
      const label =
        index === 0
          ? new Date(now).getHours() >= 12
            ? 'Tonight'
            : 'Today'
          : onDay(start, index, now).toLocaleDateString(undefined, { weekday: 'short' });
      if (button.textContent !== label) button.textContent = label;
      button.setAttribute('aria-pressed', String(index === ahead));
    }
    const far = ahead < 0 || ahead >= DAY_BUTTONS;
    $('planner-date-label').textContent = far
      ? start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      : 'Later';
    date.parentElement.classList.toggle('is-chosen', far);
    date.min = dateValue(new Date(now));
    date.value = dateValue(start);
    const value = clockValue(start);
    if (![...time.options].some(item => item.value === value)) {
      const after = [...time.options].find(item => item.value > value);
      time.insertBefore(option(value, clockLabel(start)), after || null);
    }
    time.value = value;
    earlier.disabled = busy || start.getTime() - STEP <= now;
    const left = Math.round((start.getTime() - now) / 60000);
    const end = Math.ceil((start.getTime() + (minutes() || USUAL_MINUTES) * 60000) / 300000) * 300000;
    const text =
      left <= 0
        ? 'That time has passed.'
        : (left < 24 * 60 ? 'In ' + durationLabel(left) + ', ends' : 'Ends') + ' about ' + clockLabel(end);
    if (when.textContent !== text) when.textContent = text;
  }

  /* Where and Discord. */
  function fillRooms(selected, home, saved, canCreate) {
    const place = selected || home;
    const items = place ? [option(place.id, place.name || 'This room')] : [];
    if (!editing && canCreate)
      items.push(option(NEW_ROOM, 'New room, everyone'), option(PRIVATE_ROOM, 'New room, invite only'));
    if (!editing && !place) items.push(...saved.map(item => option(item.id, item.name)));
    room.replaceChildren(...items);
    if (items.length) room.value = items[0].value;
    return items.length;
  }
  function remembered() {
    try {
      return JSON.parse(localStorage.getItem(DISCORD_KEY)) || {};
    } catch {
      return {};
    }
  }
  function remember() {
    try {
      localStorage.setItem(
        DISCORD_KEY,
        JSON.stringify({ on: discord.checked, event: eventSelect.value, post: postSelect.value }),
      );
    } catch {
      // The choice still holds for this night.
    }
  }
  function fillDiscord(targets) {
    choices = discordChoices(targets);
    help = discordReason(targets, discordHelp);
    const last = remembered();
    const offered = (items, value) => items.some(item => item.value === value);
    eventSelect.replaceChildren(...choices.events.map(item => option(item.value, item.label)), option('', 'No event'));
    eventSelect.value = last.event === '' || offered(choices.events, last.event) ? last.event : choices.defaultEvent;
    postSelect.replaceChildren(...choices.posts.map(item => option(item.value, item.label)), option('', 'No post'));
    postSelect.value =
      last.post === '' || offered(choices.posts, last.post)
        ? last.post
        : postFor(choices.posts, eventSelect.value) || '';
    discord.checked = (last.on ?? true) && !!(eventSelect.value || postSelect.value);
  }
  function renderDiscord() {
    const any = choices.events.length + choices.posts.length > 0;
    // Its place is held while it loads and wherever there is nothing to say.
    discordRow.classList.toggle('is-held', !!editing || (!any && !help));
    discord.hidden = !any;
    discordAction.hidden = any ? choices.events.length + choices.posts.length < 2 : !help?.action;
    discordAction.textContent = any ? 'Channels' : help?.action || '';
    const event = choices.events.find(item => item.value === eventSelect.value),
      post = choices.posts.find(item => item.value === postSelect.value);
    discordDetail.textContent = !any
      ? help?.text || ''
      : !discord.checked
        ? 'Nothing is posted'
        : [event && 'Event in ' + event.short, post && (event ? 'posts in ' : 'Posts in ') + post.short]
            .filter(Boolean)
            .join(', ') || 'Choose a channel';
    discordDetail.title = discordDetail.textContent;
  }

  function render() {
    for (const control of [room, name, secret, time, later, date, discord, eventSelect, postSelect, ...dayButtons])
      control.disabled = busy;
    earlier.disabled = busy || start.getTime() - STEP <= Date.now();
    // A name alone is enough: the titles can be settled later.
    save.disabled = busy || !(picked.length || editing || name.value.trim());
    form.setAttribute('aria-busy', String(busy));
    renderDiscord();
  }

  /**
   * Opens the panel. `roomId` plans in that room, `media` starts with a title, and `event` adds to that night.
   * @param {{roomId?: string, roomName?: string, media?: object, event?: object, onChange?: Function}} [options]
   */
  function show({ roomId, roomName, media, event, onChange: done } = {}) {
    if (busy) return;
    // Scheduling from a title while planning adds it to the night already under way.
    if (open && !event && !editing && media) {
      if (!has(lineupItem(media))) toggle(media);
      return;
    }
    const mine = ++ticket;
    open = true;
    opener = document.activeElement;
    onChange = done;
    editing = event;
    existing = undefined;
    picked = media ? [lineupItem(media)] : [];
    submission = undefined;
    ownName = !!event;
    start = event ? new Date(event.start) : suggestedStart();
    wanted = clockValue(start);
    startChanged = false;
    choices = { events: [], posts: [] };
    help = undefined;
    secret.setAttribute('aria-pressed', String(!!event?.mystery));
    name.value = event?.title || '';
    $('planner-heading').textContent = event ? 'Add titles' : 'Watch night';
    save.textContent = event ? 'Save' : 'Schedule';
    const place = event
      ? { id: event.roomId, name: event.roomName }
      : roomId
        ? { id: roomId, name: roomName }
        : undefined;
    fillRooms(place, undefined, [], false);
    // A scheduled night stays in its room.
    room.hidden = !!event;
    document.body.dataset.planning = 'true';
    panel.hidden = false;
    titlesChanged();
    showMedia();
    panel.focus({ preventScroll: true });
    loading = load(mine, place).catch(error => {
      if (mine === ticket) uburoomPopover.show(save, { text: error.message, state: 'error' });
    });
  }
  async function load(mine, place) {
    const [lobby, saved, targets, view] = await Promise.all([
      request('events.list'),
      editing || place ? undefined : request('rooms.saved'),
      editing ? null : request('discord.targets').catch(() => null),
      editing ? request('room.staged', { roomId: editing.roomId, args: { eventKey: editing.key } }) : undefined,
    ]);
    if (mine !== ticket) return;
    if (view) {
      const { queueRevision, items, total, runtime } = view.lineup;
      existing = { queueRevision, items, total, runtime };
    } else {
      const home = lobby.home?.canSchedule ? lobby.home : undefined;
      const rooms = [...(saved?.live || []), ...(saved?.rooms || [])];
      const count = fillRooms(place, home, rooms, lobby.canCreateRooms !== false);
      fillDiscord(targets);
      if (!lobby.canSchedule) throw new Error('Scheduling watch nights is limited on this server.');
      if (!count) throw new Error('Only a room’s hosts can schedule watch nights in it.');
    }
    titlesChanged();
  }
  function close() {
    if (!open) return;
    ticket++;
    open = busy = false;
    panel.hidden = true;
    delete document.body.dataset.planning;
    $('planner-channels').hidePopover?.();
    picked = [];
    existing = editing = submission = undefined;
    renderTitles();
    changed();
    const back = opener?.isConnected && opener.getClientRects().length ? opener : $('queue-title');
    if (back === opener) back.focus({ preventScroll: true });
    return back;
  }

  async function submit() {
    if (busy) return;
    const mine = ticket;
    busy = true;
    render();
    uburoomPopover.show(save, { text: editing ? 'Saving…' : 'Scheduling…', state: 'loading' });
    try {
      await loading;
      if (mine !== ticket) return;
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const args = {
        title: name.value.replace(/\s+/g, ' ').trim() || editing?.title || suggestedName(picked[0]),
        description: editing?.description || '',
      };
      const adding = picked.filter(item => !locked(item));
      if (adding.length)
        args.seed = adding.map(item =>
          isWhole(item)
            ? { serverId: item.serverId, mediaId: item.mediaId, type: item.type }
            : { serverId: item.serverId, mediaId: item.mediaId },
        );
      const place = room.value;
      if (!editing || startChanged) {
        if (start.getTime() <= Date.now()) throw new Error('That time has passed. Pick a later one.');
        args.startLocal = wallTime(formatter(zone), start);
        args.timeZone = zone;
        // Names a clock change that this wall time cannot say.
        eventTime(args.startLocal, zone);
      }
      const secretOn = secret.getAttribute('aria-pressed') === 'true';
      if (editing) {
        if (!existing) throw new Error('The lineup didn’t load. Close this and try again.');
        if (args.seed) args.expectedQueueRevision = existing.queueRevision;
        if (secretOn !== !!editing.mystery) args.mystery = secretOn;
        const lasted = Math.round((Date.parse(editing.end) - Date.parse(editing.start)) / 60000);
        // A night as long as its lineup stays that way; one with a length of its own keeps it.
        const followed = lasted === (lineupMinutes([], existing.runtime) || USUAL_MINUTES);
        const lasts = followed ? minutes() || USUAL_MINUTES : lasted;
        if (args.startLocal || lasts !== lasted) args.durationMinutes = lasts;
      } else {
        args.durationMinutes = minutes() || USUAL_MINUTES;
        args.mystery = secretOn;
        if (place === PRIVATE_ROOM) args.visibility = 'private';
        if (choices.events.length + choices.posts.length) {
          args.discord = discord.checked && discordArg(eventSelect.value);
          const card = discord.checked && cardArg(postSelect.value, { announce: true, showtime: true });
          if (card) args.cardTarget = card;
        }
      }
      let result;
      if (editing)
        result = await request('room.events.command', {
          roomId: editing.roomId,
          args: { action: 'room.event.edit', eventKey: editing.key, eventVersion: editing.eventVersion, ...args },
        });
      else {
        const payload = { room: place === PRIVATE_ROOM ? NEW_ROOM : place, ...args };
        const key = JSON.stringify(payload);
        if (submission?.key !== key) submission = { key, requestId: crypto.randomUUID() };
        result = await request('events.schedule', { args: { ...payload, requestId: submission.requestId } });
      }
      if (result.status !== 'applied') throw new Error(result.message || 'The watch night could not be saved.');
      if (mine !== ticket) return;
      const target = editing?.roomId || place;
      const confirmation = [result.message.replace(/\.$/, ''), whenLabel(start)].join(' · '),
        done = onChange;
      uburoomPopover.dismiss();
      const anchor = close();
      showNight(target);
      await done?.(result);
      queueMicrotask(() => uburoomPopover.show(anchor, { text: confirmation, state: 'success' }));
    } catch (error) {
      if (mine === ticket) uburoomPopover.show(save, { text: error.message, state: 'error' });
    } finally {
      if (mine === ticket) {
        busy = false;
        render();
      }
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void submit();
  });
  $('planner-close').addEventListener('click', () => close());
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || busy || event.target.closest('[popover]')) return;
    event.stopPropagation();
    close();
  });
  name.addEventListener('input', () => {
    ownName = !!name.value.trim();
    render();
  });
  // One line of text in a field that can wrap.
  name.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    name.blur();
  });
  secret.addEventListener('click', () => {
    const on = secret.getAttribute('aria-pressed') !== 'true';
    secret.setAttribute('aria-pressed', String(on));
    if (name.value === MYSTERY_TITLE) ownName = false;
    suggest();
  });
  earlier.addEventListener('click', () => step(-STEP));
  later.addEventListener('click', () => step(STEP));
  time.addEventListener('change', () => {
    const [hours, mins] = time.value.split(':').map(Number),
      ahead = Math.max(0, daysAhead(start));
    const at = onDay(new Date(2000, 0, 1, hours, mins), ahead);
    // An hour already gone today is after midnight.
    setStart(at.getTime() > Date.now() ? at : onDay(at, 1));
  });
  date.addEventListener('change', () => {
    if (!date.value) return renderTime();
    const [year, month, day] = date.value.split('-').map(Number);
    pickDay(Math.max(0, daysAhead(new Date(year, month - 1, day))));
  });
  date.addEventListener('click', () => {
    try {
      date.showPicker?.();
    } catch {
      // The field alone is enough where a picker cannot open.
    }
  });
  discord.addEventListener('change', () => {
    if (discord.checked && !eventSelect.value && !postSelect.value) {
      eventSelect.value = choices.defaultEvent;
      postSelect.value = postFor(choices.posts, eventSelect.value) || '';
    }
    remember();
    renderDiscord();
  });
  for (const select of [eventSelect, postSelect])
    select.addEventListener('change', () => {
      discord.checked = !!(eventSelect.value || postSelect.value);
      remember();
      renderDiscord();
    });
  discordAction.addEventListener('click', () => {
    if (choices.events.length + choices.posts.length) {
      const menu = $('planner-channels'),
        box = discordAction.getBoundingClientRect();
      menu.togglePopover();
      if (!menu.matches(':popover-open')) return;
      menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, box.right - menu.offsetWidth)) + 'px';
      menu.style.top = Math.max(8, box.top - menu.offsetHeight - 8) + 'px';
    } else help?.run?.();
  });
  every(15000, () => {
    if (open && !busy) renderTime();
  });
  return { open: show, close, active: () => open, has, locked, toggle };
}
