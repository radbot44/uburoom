/* Plans a watch night beside Media: its posters add titles while this panel stands where Queue was. Editing a scheduled
   night's settings is web/watch-events.js. */
import * as uburoomIcons from '../icons.js';
import * as uburoomPopover from '../watch-popover.js';
import { eventTime, formatter, wallTime } from '../../shared/event-time.mjs';
import { poster } from './lobby-art.js';
import { isEvening, NIGHT_ENDS, clockLabel, durationLabel, nightOf, whenLabel } from './night-time.js';
import {
  MYSTERY_TITLE,
  USUAL_MINUTES,
  cardArg,
  daysAhead,
  discordArg,
  discordChoices,
  fillByServer,
  serverLabel,
  discordReason,
  discordSummary,
  isWhole,
  lineupItem,
  lineupMinutes,
  mediaKey,
  nextQuarter,
  nowStart,
  onDay,
  postFor,
  startAt,
  suggestedName,
  suggestedStart,
} from './night-draft.js';

const NEW_ROOM = 'new',
  PRIVATE_ROOM = 'new-private';
// Titles one submission can add (server/room-events.js).
const MAX_TITLES = 20;
const STEP = 15 * 60 * 1000;
// Days with a button of their own; Later opens the calendar.
const DAY_BUTTONS = 3;
// What happened to a night started from here, by how its room was (night-queue.js begin).
const STARTED = {
  waiting: 'Ready. Press Play when everyone’s here.',
  playing: 'Watch night started.',
  next: 'It starts after this video.',
};
const DISCORD_KEY = 'uburoom.nightDiscord';
const pad = value => String(value).padStart(2, '0');
const dateValue = at => at.getFullYear() + '-' + pad(at.getMonth() + 1) + '-' + pad(at.getDate());
const clockValue = at => pad(at.getHours()) + ':' + pad(at.getMinutes());

/**
 * @param {{request: Function, artwork: Function, every: Function, showMedia: Function, showNight: Function, askStart: Function, startNight: Function, changed: Function,
 *   discordHelp: object}} deps `changed` runs whenever the panel opens, closes or its titles change.
 */
export function mount({ request, artwork, every, showMedia, showNight, askStart, startNight, changed, discordHelp }) {
  const $ = id => document.getElementById(id),
    panel = $('night-planner'),
    form = $('planner-form'),
    room = $('planner-room'),
    name = $('planner-name'),
    nameText = $('planner-name-text'),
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
  const leadRemove = removeButton(() => {
    toggle(picked[0]);
    name.focus({ preventScroll: true });
  });
  $('planner-art').append(lead.element, leadRemove);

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
    // The clocks skip the time asked for that night, so it is no start at all.
    skipped = false,
    // Starting as soon as it is saved, whatever the clock says.
    startsNow = false,
    startChanged = false,
    ownName = false,
    // Anything else chosen here by hand: secrecy, room or where it is posted.
    chosen = false,
    // Someone picked the post channel; until then it follows the event's server.
    ownPost = false,
    choices = { events: [], posts: [] },
    help,
    // The request ID of the last submission, kept while its payload is unchanged so a retry after a timeout
    // returns the night it already made.
    submission;

  const option = (value, label) => new Option(label, value);
  function removeButton(remove) {
    const button = document.createElement('button');
    button.type = 'button';
    button.append(uburoomIcons.icon(document, 'x'));
    button.addEventListener('click', remove);
    return button;
  }
  const nameRemove = (button, item) => {
    button.title = 'Remove ' + suggestedName(item);
    button.setAttribute('aria-label', button.title);
  };
  const secretOn = () => secret.getAttribute('aria-pressed') === 'true';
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
  const nowButton = document.createElement('button');
  nowButton.type = 'button';
  nowButton.textContent = 'Now';
  nowButton.addEventListener('click', () => {
    startsNow = true;
    renderTime();
    render();
  });
  days.prepend(nowButton, ...dayButtons);
  // The clock's own word for it; chosen with the button, so the list never offers it.
  const nowOption = option('now', 'Now');
  nowOption.hidden = true;
  time.prepend(nowOption);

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
  // What the night is called as it stands. A secret one never falls back to its film.
  const title = () =>
    name.value.replace(/\s+/g, ' ').trim() || (secretOn() ? MYSTERY_TITLE : editing?.title || suggestedName(picked[0]));
  // The name follows the first title until someone writes their own.
  function suggest() {
    if (editing || ownName) return;
    const suggested = suggestedName(picked[0]);
    name.value = suggested && secretOn() ? MYSTERY_TITLE : suggested;
  }
  const artOf = item =>
    item && item.thumb !== 'none' && item.mediaId !== 'demo'
      ? { item: item.mediaId, type: item.type || 'movie', server: item.serverId }
      : undefined;
  function renderTitles() {
    const all = [...(existing?.items || []), ...picked];
    lead.update(artOf(all[0]));
    panel.dataset.empty = String(!all.length);
    panel.dataset.many = String(all.length > 1);
    // With two or more, each has its own below.
    leadRemove.hidden = all.length !== 1 || !picked.length;
    if (!leadRemove.hidden) nameRemove(leadRemove, all[0]);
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
          const remove = removeButton(() => {
            const next = row.nextElementSibling || row.previousElementSibling;
            toggle(item);
            (next?.isConnected ? next.querySelector('button') : name)?.focus({ preventScroll: true });
          });
          nameRemove(remove, item);
          row.append(remove);
        }
        return row;
      }),
    );
    titles.scrollLeft = scrollLeft;
  }

  /* When. */
  function setStart(at, { keepWanted = false, gap = false } = {}) {
    start = at;
    skipped = gap;
    startsNow = false;
    startChanged = true;
    if (!keepWanted) wanted = clockValue(at);
    renderTime();
    render();
  }
  function pickDay(ahead) {
    const asked = startAt(wanted, ahead);
    // Tonight moves a passed time on; near the end of the night that can be tomorrow already.
    if (asked.at.getTime() <= Date.now()) setStart(suggestedStart(), { keepWanted: true });
    else setStart(asked.at, { keepWanted: true, gap: asked.skipped });
  }
  function step(by) {
    if (startsNow) return setStart(nextQuarter());
    const at = new Date(start.getTime() + by);
    if (at.getTime() > Date.now()) setStart(at);
  }
  // Day names change when the night ends, and "In 45 min" by the minute, without disturbing anything else.
  function renderTime() {
    if (startsNow) {
      start = nowStart();
      skipped = false;
    }
    const now = Date.now(),
      ahead = daysAhead(start, now),
      // "Tonight" is an evening's word: an afternoon time makes the same button Today.
      tonight = [new Date(now).getHours(), startsNow ? NaN : parseInt(wanted ?? clockValue(start))].some(isEvening),
      night = nightOf(start);
    for (const [index, button] of dayButtons.entries()) {
      const label =
        index === 0
          ? tonight
            ? 'Tonight'
            : 'Today'
          : onDay(new Date(2000, 0, 1, 12), index, now).toLocaleDateString(undefined, { weekday: 'short' });
      if (button.textContent !== label) button.textContent = label;
      button.setAttribute('aria-pressed', String(!startsNow && index === ahead));
    }
    nowButton.setAttribute('aria-pressed', String(startsNow));
    const far = !startsNow && (ahead < 0 || ahead >= DAY_BUTTONS);
    $('planner-date-label').textContent = far
      ? night.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      : 'Later';
    date.parentElement.classList.toggle('is-chosen', far);
    date.min = dateValue(nightOf(now));
    date.value = dateValue(night);
    const value = startsNow ? 'now' : skipped ? wanted : clockValue(start);
    if (![...time.options].some(item => item.value === value)) {
      const after = [...time.options].find(item => item.value > value);
      time.insertBefore(option(value, clockLabel(start)), after || null);
    }
    time.value = value;
    const left = Math.round((start.getTime() - now) / 60000);
    const end = Math.ceil((start.getTime() + (minutes() || USUAL_MINUTES) * 60000) / 300000) * 300000;
    const text = skipped
      ? 'The clocks skip that time. Pick another.'
      : left <= 0
        ? 'That time has passed.'
        : (startsNow
            ? 'Ends'
            : ahead > 0 && start.getHours() < NIGHT_ENDS
              ? // Another night's small hours are the next day's: said in full, so nobody comes a day early.
                'Early ' + start.toLocaleDateString(undefined, { weekday: 'long' }) + ', ends'
              : left < 24 * 60
                ? 'In ' + durationLabel(left) + ', ends'
                : 'Ends') +
          ' about ' +
          clockLabel(end);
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
        JSON.stringify({
          on: discord.checked,
          event: eventSelect.value,
          ...(ownPost ? { post: postSelect.value, ownPost } : {}),
        }),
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
    fillByServer(eventSelect, choices.events, [option('', 'No event')]);
    eventSelect.value = last.event === '' || offered(choices.events, last.event) ? last.event : choices.defaultEvent;
    fillByServer(postSelect, choices.posts, [option('', 'No post')]);
    ownPost = !!last.ownPost && (last.post === '' || offered(choices.posts, last.post));
    postSelect.value = ownPost ? last.post : postFor(choices.posts, eventSelect.value);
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
    for (const [select, items, before, after] of [
      [eventSelect, choices.events, 'Event', ''],
      [postSelect, choices.posts, 'Post', ' now and when it starts'],
    ]) {
      const label = $(select.id + '-label');
      label.textContent = label.title = serverLabel(before, items, select.value, after);
    }
    discordDetail.textContent = !any
      ? help?.text || ''
      : !discord.checked
        ? 'Nothing is posted'
        : discordSummary(choices, event, post);
    discordDetail.title = discordDetail.textContent;
  }

  // The same text laid out beneath the field, so its edit icon follows the last letter (events.css). Text cut
  // short keeps the icon at the corner.
  function placeEdit() {
    const box = nameText.parentElement;
    nameText.firstChild.data = name.value || name.placeholder;
    box.classList.toggle(
      'is-cut',
      nameText.scrollHeight > nameText.clientHeight || nameText.scrollWidth > nameText.clientWidth,
    );
  }
  new ResizeObserver(placeEdit).observe(nameText);

  function render() {
    placeEdit();
    for (const control of [room, name, secret, time, later, date, discord, eventSelect, postSelect, ...dayButtons])
      control.disabled = busy;
    // A night being added to is started from the queue.
    nowButton.disabled = busy || !!editing;
    earlier.disabled = busy || startsNow || start.getTime() - STEP <= Date.now();
    // A name alone is enough for later; only a video can start now.
    save.disabled = busy || skipped || !(picked.length || editing || (!startsNow && name.value.trim()));
    save.textContent = editing ? 'Save' : startsNow ? 'Start' : 'Schedule';
    $('planner-close').disabled = busy;
    for (const button of form.querySelectorAll('.planner-film li button, .planner-art button')) button.disabled = busy;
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
    // What is already picked or typed here is kept: it goes only when someone closes it.
    if (
      open &&
      (picked.length || chosen || startChanged || startsNow || (editing ? name.value !== editing.title : ownName))
    ) {
      showMedia();
      name.focus({ preventScroll: true });
      if (event?.key !== editing?.key || (roomId && roomId !== room.value))
        uburoomPopover.show(save, { text: 'Finish this night or close it first.', state: 'error' });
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
    chosen = false;
    start = event ? new Date(event.start) : suggestedStart();
    wanted = clockValue(start);
    startChanged = false;
    choices = { events: [], posts: [] };
    help = undefined;
    secret.setAttribute('aria-pressed', String(!!event?.mystery));
    name.value = event?.title || '';
    $('planner-heading').textContent = event ? 'Add titles' : 'Watch night';
    startsNow = skipped = ownPost = false;
    const place = event
      ? { id: event.roomId, name: event.roomName }
      : roomId
        ? { id: roomId, name: roomName }
        : undefined;
    fillRooms(place, undefined, [], false);
    // A scheduled night stays in its room.
    room.hidden = !!event;
    slide(() => {
      document.body.dataset.planning = 'true';
      panel.hidden = false;
    });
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
  let settled = Promise.resolve();
  /** Opens or closes the panel, and slides the ones below it to where that puts them. */
  function slide(change) {
    const still =
      document.body.dataset.tabs === 'on' ||
      document.body.classList.contains('immersive') ||
      matchMedia('(prefers-reduced-motion: reduce)').matches;
    const below = still ? [] : [...panel.parentElement.children].filter(e => e !== panel && e.getClientRects().length);
    const tops = below.map(element => element.getBoundingClientRect().top);
    change();
    if (still) return;
    const timing = { duration: 250, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
    const moves = below.map((element, index) => {
      for (const running of element.getAnimations()) if (running.id === 'planner-slide') running.cancel();
      const by = tops[index] - element.getBoundingClientRect().top;
      if (by)
        return element.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], {
          ...timing,
          id: 'planner-slide',
        });
    });
    settled = Promise.allSettled(moves.map(move => move?.finished));
    if (!panel.hidden)
      panel.animate(
        [
          { opacity: 0, transform: 'translateY(-24px)' },
          { opacity: 1, transform: 'none' },
        ],
        timing,
      );
  }
  function close() {
    if (!open) return;
    ticket++;
    open = busy = false;
    slide(() => {
      panel.hidden = true;
      delete document.body.dataset.planning;
    });
    $('planner-channels').hidePopover?.();
    picked = [];
    existing = editing = submission = undefined;
    renderTitles();
    changed();
    const back =
      opener?.isConnected && opener !== document.body && opener.getClientRects().length ? opener : $('queue-title');
    if (back === opener) back.focus({ preventScroll: true });
    return back;
  }

  async function submit() {
    if (busy) return;
    const mine = ticket;
    busy = true;
    render();
    const working = () =>
      uburoomPopover.show(save, {
        text: editing ? 'Saving…' : startsNow ? 'Starting…' : 'Scheduling…',
        state: 'loading',
      });
    working();
    try {
      await loading;
      if (mine !== ticket) return;
      let how;
      // A room that already exists is entered first, so what is on there is settled before anything is saved or
      // posted. A new one has nothing on.
      if (startsNow && room.value !== NEW_ROOM && room.value !== PRIVATE_ROOM) {
        how = await askStart(room.value, title(), () => uburoomPopover.dismiss());
        if (!how || mine !== ticket) return;
        working();
      }
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const args = {
        title: title(),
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
      // A retry says the same time as the try nobody answered, even once it has passed, so it finds the night
      // that one may have made. The server refuses a passed time only when there is none.
      const retry = !!submission && startsNow === submission.now;
      if (startsNow) start = retry ? submission.start : nowStart();
      if (!editing || startChanged) {
        if (start.getTime() <= Date.now() && !retry) throw new Error('That time has passed. Pick a later one.');
        args.startLocal = wallTime(formatter(zone), start);
        args.timeZone = zone;
        // Names a clock change that this wall time cannot say.
        eventTime(args.startLocal, zone);
      }
      const mystery = secretOn();
      if (editing) {
        if (!existing) throw new Error('The lineup didn’t load. Close this and try again.');
        if (args.seed) args.expectedQueueRevision = existing.queueRevision;
        if (mystery !== !!editing.mystery) args.mystery = mystery;
        const lasted = Math.round((Date.parse(editing.end) - Date.parse(editing.start)) / 60000);
        // A night as long as its lineup stays that way; one with a length of its own keeps it.
        const followed = lasted === (lineupMinutes([], existing.runtime) || USUAL_MINUTES);
        const lasts = followed ? minutes() || USUAL_MINUTES : lasted;
        if (args.startLocal || lasts !== lasted) args.durationMinutes = lasts;
      } else {
        args.durationMinutes = minutes() || USUAL_MINUTES;
        args.mystery = mystery;
        if (place === PRIVATE_ROOM) args.visibility = 'private';
        if (choices.events.length + choices.posts.length) {
          args.discord = discord.checked && discordArg(eventSelect.value);
          const card = discord.checked && cardArg(postSelect.value, { announce: !startsNow, showtime: true });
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
        const send = async () => {
          const key = JSON.stringify(payload);
          if (submission?.key !== key) submission = { key, requestId: crypto.randomUUID(), start, now: startsNow };
          const sent = submission;
          try {
            const answer = await request('events.schedule', { args: { ...payload, requestId: sent.requestId } });
            // Answered: whatever comes next is a new request.
            submission = undefined;
            return answer;
          } catch (error) {
            if (error.status >= 400 && error.status < 500) submission = undefined;
            throw error;
          }
        };
        const passed = () => start.getTime() <= Date.now();
        result = await send();
        if (result.status !== 'applied' && startsNow && retry && passed()) {
          // The first try made nothing, and its time is gone: now is later.
          start = nowStart();
          payload.startLocal = wallTime(formatter(zone), start);
          result = await send();
        }
      }
      if (result.status !== 'applied') throw new Error(result.message || 'The watch night could not be saved.');
      if (mine !== ticket) return;
      const target = editing?.roomId || place;
      let confirmation = [result.message.replace(/\.$/, ''), whenLabel(start)].join(' · '),
        state = 'success';
      const done = onChange;
      if (startsNow) {
        const night = {
          key: result.eventKey,
          eventVersion: result.eventVersion,
          roomId: result.roomId,
          title: args.title,
        };
        try {
          confirmation = STARTED[await startNight(night, how)] || 'It’s in the queue. Start it from there.';
        } catch (error) {
          // The night is saved either way: on, or waiting in the queue with a Start button of its own.
          confirmation = error.message;
          state = 'error';
        }
        if (mine !== ticket) return;
      }
      uburoomPopover.dismiss();
      const anchor = close();
      showNight(target, { watch: startsNow });
      await done?.(result);
      // Said once everything is back in place, beside something on screen: what opened this may have scrolled away.
      void settled.then(() => {
        const seen = element => {
          const box = element?.getBoundingClientRect();
          return box?.width > 0 && box.bottom > 0 && box.top < innerHeight;
        };
        const beside = [anchor, $('queue-title'), $('lounge-label'), $('lobby-events-title')].find(seen);
        uburoomPopover.show(beside || anchor, { text: confirmation, state });
      });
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
  for (const control of [room, discord, eventSelect, postSelect])
    control.addEventListener('change', () => {
      chosen = true;
    });
  // The field itself is the control; its icon is a bigger way in, with the text ready to be replaced.
  nameText.addEventListener('pointerdown', event => event.preventDefault());
  nameText.addEventListener('click', () => {
    if (name.disabled) return;
    name.focus({ preventScroll: true });
    name.select();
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
    chosen = true;
    if (name.value === MYSTERY_TITLE) ownName = false;
    suggest();
    render();
  });
  earlier.addEventListener('click', () => step(-STEP));
  later.addEventListener('click', () => step(STEP));
  time.addEventListener('change', () => {
    wanted = time.value;
    const ahead = Math.max(0, daysAhead(start)),
      asked = startAt(wanted, ahead);
    // An hour already gone tonight is tomorrow's.
    pickDay(asked.at.getTime() > Date.now() ? ahead : 1);
  });
  date.addEventListener('change', () => {
    if (!date.value) return renderTime();
    const [year, month, day] = date.value.split('-').map(Number);
    pickDay(Math.max(0, daysAhead(new Date(year, month - 1, day, 12))));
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
      ownPost = false;
      eventSelect.value = choices.defaultEvent;
      postSelect.value = postFor(choices.posts, eventSelect.value);
      // Nothing is the obvious one: it stays off until a channel is picked.
      if (!eventSelect.value && !postSelect.value) {
        discord.checked = false;
        openChannels();
      }
    }
    remember();
    renderDiscord();
  });
  for (const select of [eventSelect, postSelect])
    select.addEventListener('change', () => {
      if (select === postSelect) ownPost = true;
      else if (!ownPost) postSelect.value = postFor(choices.posts, eventSelect.value);
      discord.checked = !!(eventSelect.value || postSelect.value);
      remember();
      renderDiscord();
    });
  function openChannels() {
    const menu = $('planner-channels'),
      box = discordAction.getBoundingClientRect();
    menu.togglePopover();
    if (!menu.matches(':popover-open')) return;
    menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, box.right - menu.offsetWidth)) + 'px';
    menu.style.top = Math.max(8, box.top - menu.offsetHeight - 8) + 'px';
  }
  discordAction.addEventListener('click', () => {
    if (choices.events.length + choices.posts.length) openChannels();
    else help?.run?.();
  });
  every(15000, () => {
    if (open && !busy) renderTime();
  });
  return { open: show, close, active: () => open, has, locked, toggle };
}
