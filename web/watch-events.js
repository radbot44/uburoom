/* Watch nights: opens the planner for a new night or more titles (web/watch/night-planner.js) and edits a scheduled night's
   settings here. No playback ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomPopover from './watch-popover.js';
import { NIGHT_ENDS, durationLabel } from './watch/night-time.js';
import {
  MYSTERY_TITLE,
  USUAL_MINUTES,
  cardArg,
  discordArg,
  discordChoices,
  discordReason,
  fillByServer,
  serverLabel,
  lineupMinutes as minutesOf,
  postFor,
} from './watch/night-draft.js';
import * as uburoomNightPlanner from './watch/night-planner.js';
import { eventTime, formatter, wallTime } from '../shared/event-time.mjs';

const LENGTHS = [30, 60, 90, 120, 150, 180, 210, 240, 300, 360];
// Discord shows event covers at 2.5:1; uploads are cropped to that here, at a size it keeps sharp.
const COVER_WIDTH = 1600,
  COVER_HEIGHT = 640,
  COVER_MAX_BYTES = 1024 * 1024;
async function coverBlob(file) {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('Choose a JPEG, PNG or WebP image.');
  });
  const canvas = document.createElement('canvas');
  canvas.width = COVER_WIDTH;
  canvas.height = COVER_HEIGHT;
  const scale = Math.max(COVER_WIDTH / bitmap.width, COVER_HEIGHT / bitmap.height);
  const width = bitmap.width * scale,
    height = bitmap.height * scale;
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, (COVER_WIDTH - width) / 2, (COVER_HEIGHT - height) / 2, width, height);
  bitmap.close();
  for (const quality of [0.88, 0.75, 0.6]) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= COVER_MAX_BYTES) return blob;
  }
  throw new Error('That image is too detailed to use as a cover.');
}
function mount({
  request,
  artwork,
  every,
  showMedia,
  showNight,
  askStart,
  startNight,
  planningChanged,
  uploadCover,
  coverImage,
  openAccount,
  openServerSettings,
  canOpenAccount,
  canOpenServerSettings,
}) {
  const $ = id => document.getElementById(id),
    dialog = $('event-dialog'),
    dialogs = uburoomDialogs;
  const form = $('event-form'),
    errorEl = $('event-error');
  const title = $('event-title'),
    description = $('event-description');
  const days = [...$('event-day-group').querySelectorAll('button')],
    date = $('event-date'),
    time = $('event-time'),
    ends = $('event-end');
  const length = $('event-length'),
    lengthHint = $('event-length-hint'),
    zone = $('event-zone'),
    zoneHint = $('event-zone-hint');
  const discordNote = $('event-discord-note'),
    discordNoteText = $('event-discord-note-text'),
    discordNoteAction = $('event-discord-note-action'),
    discordSection = $('event-discord-section'),
    discordDest = $('event-discord-dest'),
    discordStatus = $('event-discord-status');
  const announceRow = $('event-announce-row'),
    announce = $('event-announce'),
    showtimeRow = $('event-showtime-row'),
    showtime = $('event-showtime'),
    cardRow = $('event-card-row'),
    cardChannel = $('event-card-channel');
  const mystery = $('event-mystery');
  const coverRow = $('event-cover-row'),
    coverNote = $('event-cover-note'),
    coverLineup = $('event-cover-lineup'),
    coverUpload = $('event-cover-upload'),
    coverFile = $('event-cover-file'),
    coverPreview = $('event-cover-preview');
  const discard = $('event-discard'),
    save = $('event-save');
  const fields = [title, description, zone, date, time, length, discordDest, announce, showtime, cardChannel, mystery];
  let generation = 0,
    busy = false,
    dirty = false,
    editing,
    originalStart,
    originalDuration,
    originalDiscordKey,
    originalCardKey,
    originalTimeOption,
    // Which day the start follows: tonight and tomorrow move with the time zone.
    day = 'tomorrow',
    moved,
    changed,
    opener,
    useStructuredDiscord = false,
    // The night's lineup, which its length can follow.
    preview;
  // The night's cover: its lineup's art, or an image uploaded here. An upload is sent as
  // soon as it is chosen; Schedule or Save names it by the token the server returns.
  const cover = { choice: 'lineup', original: 'lineup', token: undefined, uploading: false, url: undefined };
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);

  dialogs.register(dialog, { busy: () => busy, dirty: () => dirty });
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (busy || dirty)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  const zones = [
    ...new Set([
      'UTC',
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(Intl.supportedValuesOf?.('timeZone') || []),
    ]),
  ];
  for (const name of zones) zone.append(option(name, name));
  for (let h = 0; h < 24; h++) for (let m = 0; m < 60; m += 15) time.append(option(pad(h) + ':' + pad(m), clock(h, m)));
  for (const field of fields)
    field.addEventListener('input', () => {
      dirty = true;
    });
  zone.addEventListener('change', () => {
    pickDay(day);
    zoneHint.textContent = zoneLabel(zone.value);
  });
  for (const button of days)
    button.addEventListener('click', () => {
      dirty = true;
      pickDay(button.dataset.day);
      if (day === 'date') {
        date.focus({ preventScroll: true });
        try {
          date.showPicker?.();
        } catch {
          // The field alone is enough where a picker cannot open.
        }
      }
    });
  length.addEventListener('change', () => updateEnd());
  // Moving a time across midnight stays on the night that is chosen.
  time.addEventListener('change', () => {
    moved = undefined;
    if (day !== 'date') date.value = dateOn(day === 'tonight' ? tonight() : dayFrom(tonight(), 1));
    updateEnd();
  });
  date.addEventListener('change', () => pickDay(namedDay()));
  mystery.addEventListener('change', () => {
    dirty = true;
    if (mystery.checked && title.value === preview?.items[0]?.title) title.value = MYSTERY_TITLE;
    renderCover();
  });
  // The night is posted in one channel: when it is scheduled, when it starts, or both.
  for (const input of [announce, showtime]) input.addEventListener('change', () => render());
  const posting = () => announce.checked || showtime.checked;
  // Until someone picks a post channel, it follows the event's Discord server.
  let cardTouched = false,
    cardFollows = false,
    eventTargets = [],
    textTargets = [];
  cardChannel.addEventListener('change', () => {
    cardTouched = true;
    nameServers();
  });
  function nameServers() {
    $('event-discord-dest-label').textContent = serverLabel('Discord event', eventTargets, discordDest.value);
    $('event-card-channel-label').textContent = serverLabel('Post', textTargets, cardChannel.value);
  }
  function cardKey() {
    if (announceRow.hidden || !posting()) return '';
    return [cardChannel.value, announce.checked, showtime.checked].join('|');
  }
  function followCard() {
    if (!cardFollows || cardTouched || !textTargets.length) return;
    cardChannel.value = postFor(textTargets, discordDest.value);
  }

  function option(value, label) {
    const element = document.createElement('option');
    element.value = value;
    element.textContent = label;
    return element;
  }
  function pad(value) {
    return String(value).padStart(2, '0');
  }
  function clock(hours, minutes) {
    return (hours % 12 || 12) + ':' + pad(minutes) + ' ' + (hours >= 12 ? 'PM' : 'AM');
  }
  function zoneName(name, at = new Date()) {
    return new Intl.DateTimeFormat('en-US', { timeZone: name, timeZoneName: 'short' })
      .formatToParts(at)
      .find(part => part.type === 'timeZoneName')?.value;
  }
  // "New York (EST)"
  function zoneLabel(name) {
    const place = name.split('/').pop().replaceAll('_', ' '),
      short = zoneName(name);
    return short && short !== place ? place + ' (' + short + ')' : place;
  }

  /* How long the night runs: as long as its lineup, unless someone says otherwise. */
  const lineupMinutes = () => minutesOf([], preview?.runtime);
  const durationMinutes = () => Number(length.value) || lineupMinutes() || USUAL_MINUTES;
  function setLength(minutes) {
    const values = minutes && !LENGTHS.includes(minutes) ? [...LENGTHS, minutes].sort((a, b) => a - b) : LENGTHS;
    length.replaceChildren(
      option('', 'From the lineup'),
      ...values.map(value => option(String(value), durationLabel(value))),
    );
    length.value = minutes ? String(minutes) : '';
  }

  /* When it starts. */
  const dayFrom = (value, days) => new Date(Date.parse(value + 'T00:00Z') + days * 86400000).toISOString().slice(0, 10);
  // A night runs on past midnight: its small hours carry the next date.
  const isSmall = clockTime => Number(clockTime.slice(0, 2)) < NIGHT_ENDS;
  const tonight = () => {
    const now = wallTime(formatter(zone.value), new Date());
    return dayFrom(now.slice(0, 10), isSmall(now.slice(11)) ? -1 : 0);
  };
  const dateOn = night => dayFrom(night, isSmall(time.value) ? 1 : 0);
  // The next half-hour left tonight in the night's zone; undefined once the night is nearly over.
  function nextHalfHour() {
    const format = formatter(zone.value),
      now = Date.now(),
      last = dayFrom(tonight(), 1) + 'T' + pad(NIGHT_ENDS) + ':00';
    // Advance real time through clock changes, then name a valid half-hour in the event zone.
    for (let minutes = 3; minutes <= 180; minutes++) {
      const candidate = wallTime(format, new Date(now + minutes * 60000));
      if (candidate >= last) return undefined;
      if (!candidate.endsWith(':00') && !candidate.endsWith(':30')) continue;
      try {
        eventTime(candidate, zone.value);
        return candidate.slice(11);
      } catch {
        // A repeated wall time cannot be scheduled without choosing UTC.
      }
    }
    return undefined;
  }
  const passed = value => value <= wallTime(formatter(zone.value), new Date(Date.now() + 120000));
  const namedDay = () =>
    date.value === dateOn(tonight()) ? 'tonight' : date.value === dateOn(dayFrom(tonight(), 1)) ? 'tomorrow' : 'date';
  function pickDay(name) {
    day = name;
    // Tonight can move a passed time on; another day gets it back.
    if (name !== 'tonight' && moved?.to === time.value) time.value = moved.from;
    if (name !== 'tonight') moved = undefined;
    if (name === 'tonight') {
      date.value = dateOn(tonight());
      const next = passed(startLocal()) && nextHalfHour();
      if (next) {
        moved = { from: time.value, to: next };
        time.value = next;
        date.value = dateOn(tonight());
      }
    } else if (name === 'tomorrow') date.value = dateOn(dayFrom(tonight(), 1));
    for (const button of days) button.setAttribute('aria-pressed', String(button.dataset.day === name));
    updateEnd();
  }
  const startLocal = () => date.value + 'T' + time.value;
  const startKey = () => JSON.stringify([zone.value, startLocal()]);
  function updateEnd() {
    const lineup = lineupMinutes();
    lengthHint.textContent = lineup
      ? 'The lineup is ' + durationLabel(lineup)
      : durationLabel(USUAL_MINUTES) + ' without a lineup';
    ends.textContent = '';
    if (!date.value || !time.value) return;
    const keepStart = editing && startKey() === originalStart;
    let start, end;
    try {
      start = new Date(keepStart ? editing.start : eventTime(startLocal(), zone.value));
      end =
        keepStart && durationMinutes() === originalDuration
          ? new Date(editing.end)
          : new Date(start.getTime() + durationMinutes() * 60000);
    } catch (error) {
      ends.textContent = error.message;
      return;
    }
    if (end.getTime() <= Date.now() || (!keepStart && passed(startLocal()))) {
      ends.textContent = 'That time has passed.';
      return;
    }
    const [hours, minutes] = wallTime(formatter(zone.value), end).slice(11).split(':').map(Number);
    const elsewhere = zone.value !== Intl.DateTimeFormat().resolvedOptions().timeZone && zoneName(zone.value, end);
    ends.textContent =
      start.toLocaleDateString('en-US', { timeZone: zone.value, weekday: 'short', month: 'short', day: 'numeric' }) +
      '. Ends about ' +
      clock(hours, minutes) +
      (elsewhere ? ' ' + elsewhere : '') +
      '.';
  }
  function showCover(blob) {
    if (cover.url) URL.revokeObjectURL(cover.url);
    cover.url = blob ? URL.createObjectURL(blob) : undefined;
    if (cover.url) coverPreview.src = cover.url;
    else coverPreview.removeAttribute('src');
  }
  // The night has an image of its own: one uploaded now, or the one it was saved with.
  const hasOwnCover = () => !!cover.token || (!!editing && cover.original === 'custom');
  // Covers show on the Discord event, so changing one waits until the night has one.
  function renderCover() {
    const own = cover.choice === 'custom' && hasOwnCover();
    coverRow.hidden = !useStructuredDiscord;
    coverUpload.disabled = busy || cover.uploading || !discordDest.value;
    coverLineup.classList.toggle('event-held', !own);
    coverPreview.classList.toggle('event-held', !own || !cover.url);
    coverUpload.textContent = own ? 'Change image' : 'Upload image';
    if (!cover.uploading)
      coverNote.textContent = !discordDest.value
        ? 'For the Discord event'
        : own
          ? 'Your image'
          : mystery.checked
            ? 'The uburoom picture'
            : 'The first title’s picture';
  }
  coverLineup.addEventListener('click', () => {
    if (cover.uploading) return;
    cover.choice = 'lineup';
    cover.token = undefined;
    dirty = true;
    renderCover();
    coverUpload.focus();
  });
  uburoomControls.segmented($('event-day-group'));
  coverUpload.addEventListener('click', () => {
    if (!cover.uploading) coverFile.click();
  });
  coverFile.addEventListener('change', async () => {
    const file = coverFile.files?.[0];
    coverFile.value = '';
    if (!file) return;
    const ticket = generation;
    cover.uploading = true;
    coverNote.textContent = 'Uploading…';
    render();
    try {
      const blob = await coverBlob(file);
      const token = await uploadCover(blob);
      if (ticket !== generation) return;
      cover.token = token;
      cover.choice = 'custom';
      showCover(blob);
      dirty = true;
    } catch (error) {
      if (ticket === generation) popover(coverUpload, { text: error.message, state: 'error' });
    } finally {
      if (ticket === generation) {
        cover.uploading = false;
        render();
        renderCover();
      }
    }
  });
  discordDest.addEventListener('change', () => {
    followCard();
    nameServers();
    renderCover();
  });
  discordNoteAction.addEventListener('click', () => discordNoteRun?.());
  function render() {
    for (const field of fields) field.disabled = busy;
    coverLineup.disabled = busy || cover.uploading;
    coverUpload.disabled = busy || cover.uploading || !discordDest.value;
    cardRow.hidden = announceRow.hidden || (cardChannel.options.length < 3 && !!cardChannel.value);
    cardChannel.disabled = busy || !posting();
    for (const button of days) button.disabled = busy;
    save.disabled = discard.disabled = busy;
    form.setAttribute('aria-busy', String(busy));
  }
  function discordValueFromEvent(ev) {
    if (!ev?.discord || ev.discord.failed) return '';
    if (ev.discord.kind === 'voice' && ev.discord.channelId)
      return `voice:${ev.discord.guildId}:${ev.discord.channelId}`;
    return ev.discord.guildId ? `external:${ev.discord.guildId}` : '';
  }
  function cardValueFromTarget(target) {
    return target?.guildId && target?.channelId ? `${target.guildId}:${target.channelId}` : '';
  }
  // Says why someone cannot post a night to Discord, when they can do something about it.
  let discordNoteRun;
  function showDiscordNote(targets) {
    const reason = discordReason(targets, { canOpenAccount, canOpenServerSettings, openAccount, openServerSettings });
    discordNoteRun = reason?.run;
    discordNote.hidden = !reason;
    discordNoteText.textContent = reason?.text || '';
    discordNoteAction.hidden = !reason?.action;
    discordNoteAction.textContent = reason?.action || '';
  }
  function fillDiscord(targets, event) {
    const { events, posts } = discordChoices(targets);
    useStructuredDiscord = !!(targets && (events.length || posts.length || event.discord));
    showDiscordNote(targets);
    if (!useStructuredDiscord) {
      discordSection.hidden = announceRow.hidden = showtimeRow.hidden = true;
      originalDiscordKey = '';
      originalCardKey = '';
      return;
    }
    discordSection.hidden = false;
    const desiredDest = discordValueFromEvent(event),
      unlisted = desiredDest && !events.some(item => item.value === desiredDest);
    eventTargets = events;
    fillByServer(discordDest, events, [
      ...(unlisted ? [option(desiredDest, 'Its current Discord channel')] : []),
      option('', 'No event'),
    ]);
    discordDest.value = desiredDest;
    originalDiscordKey = desiredDest;

    const desiredCard = cardValueFromTarget(event.cardTarget),
      unlistedCard = desiredCard && !posts.some(item => item.value === desiredCard),
      canPost = posts.length > 0 || !!unlistedCard;
    textTargets = posts;
    cardTouched = false;
    cardFollows = !desiredCard;
    announceRow.hidden = showtimeRow.hidden = !canPost;
    // The event's server can have no channel to post in: then someone says which, or nothing is posted.
    const choose = option('', 'Choose a channel');
    choose.hidden = true;
    fillByServer(cardChannel, posts, unlistedCard ? [option(desiredCard, 'Current post channel')] : []);
    cardChannel.prepend(choose);
    if (desiredCard) cardChannel.value = desiredCard;
    else {
      cardChannel.value = '';
      followCard();
    }
    nameServers();
    announce.checked = canPost && !!event.cardTarget?.announce;
    showtime.checked = canPost && !!event.cardTarget && event.cardTarget.autoPublish !== false;
    originalCardKey = cardKey();

    const pub = event.discord;
    let statusText = '';
    // One that is simply there needs no line of its own.
    if (pub) {
      if (pub.failed) statusText = 'Refused: ' + (pub.error || 'Discord refused the event.');
      else if (pub.ended) statusText = 'Discord event ended.';
      else if (pub.movePending)
        statusText = pub.dualExists
          ? 'Move pending — waiting to cancel previous Discord event.'
          : 'Moving Discord event…';
      else if (pub.pending) statusText = 'Pending sync to Discord…';
    }
    discordStatus.textContent = statusText;
    discordStatus.hidden = !statusText;
  }
  function fillForm(event) {
    originalTimeOption?.remove();
    originalTimeOption = undefined;
    const name = event.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    if (!zones.includes(name)) {
      zone.append(option(name, name));
      zones.push(name);
    }
    zone.value = name;
    zoneHint.textContent = zoneLabel(name);
    title.value = event.title;
    description.value = event.description || '';
    moved = undefined;
    const [startDate, startTime] = wallTime(formatter(name), new Date(event.start)).split('T');
    const after = [...time.options].find(item => item.value >= startTime);
    if (after?.value !== startTime) {
      originalTimeOption = option(startTime, clock(...startTime.split(':').map(Number)));
      time.insertBefore(originalTimeOption, after || null);
    }
    date.value = startDate;
    time.value = startTime;
    originalStart = startKey();
    originalDuration = Math.max(1, Math.round((Date.parse(event.end) - Date.parse(event.start)) / 60000));
    setLength(originalDuration);
    pickDay(passed(startLocal()) ? 'date' : namedDay());
  }
  const planner = uburoomNightPlanner.mount({
    request,
    artwork,
    every,
    showMedia,
    showNight,
    askStart,
    startNight,
    changed: planningChanged,
    discordHelp: { canOpenAccount, canOpenServerSettings, openAccount, openServerSettings },
  });
  // A new night and more titles are planned beside Media; everything else about a scheduled night is edited here.
  // focus: 'when' for someone who came to change just that, 'lineup' to add titles.
  async function open(options = {}) {
    const { event, focus, onChange } = options;
    if (busy || dialog.open) return;
    if (!event || focus === 'lineup') return planner.open(options);
    const ticket = ++generation;
    opener = document.activeElement;
    editing = event;
    preview = undefined;
    mystery.checked = !!event.mystery;
    cover.choice = cover.original = event.cover === 'custom' ? 'custom' : 'lineup';
    cover.token = undefined;
    cover.uploading = false;
    showCover(undefined);
    changed = onChange;
    dirty = false;
    errorEl.textContent = '';
    busy = true;
    let showedLoader = false;
    const loaderTimer = setTimeout(() => {
      if (ticket === generation && !dialog.open && opener?.isConnected) {
        showedLoader = true;
        popover(opener, { text: 'Loading…', state: 'loading' });
      }
    }, 180);
    try {
      fillForm(event);
      const [targets, existingCover, view] = await Promise.all([
        request('discord.targets').catch(() => null),
        event.cover === 'custom' && event.coverUrl ? coverImage(event.coverUrl).catch(() => null) : null,
        request('room.staged', { roomId: event.roomId, args: { eventKey: event.key } }),
      ]);
      if (ticket !== generation) return;
      preview = view.lineup;
      if (existingCover && !cover.token) showCover(existingCover);
      fillDiscord(targets, event);
      // A night as long as its lineup stays that way when its lineup changes.
      if (lineupMinutes() === originalDuration) setLength();
      updateEnd();
    } catch (error) {
      if (ticket === generation) errorEl.textContent = error.message;
    } finally {
      clearTimeout(loaderTimer);
      if (showedLoader) uburoomPopover.dismiss();
      if (ticket === generation) {
        busy = false;
        render();
        renderCover();
        if (!dialog.open) dialogs.open(dialog);
        (focus === 'when' ? time : title).focus({ preventScroll: true });
      }
    }
  }
  async function submit() {
    if (busy) return;
    const ticket = generation;
    const args = {
      title: title.value,
      description: description.value,
    };
    if (startKey() !== originalStart) {
      args.startLocal = startLocal();
      args.timeZone = zone.value;
      args.durationMinutes = durationMinutes();
    } else if (durationMinutes() !== originalDuration) args.durationMinutes = durationMinutes();
    if (useStructuredDiscord) {
      const nextDestKey = discordSection.hidden ? '' : discordDest.value;
      if (nextDestKey !== originalDiscordKey) args.discord = discordArg(nextDestKey);
      const nextCardKey = cardKey();
      if (nextCardKey !== originalCardKey)
        args.cardTarget = nextCardKey
          ? cardArg(cardChannel.value, { announce: announce.checked, showtime: showtime.checked })
          : null;
    }
    if (args.cardTarget === null && posting() && !announceRow.hidden && !cardChannel.value) {
      popover(cardChannel, { text: 'Choose a channel for the post.', state: 'error' });
      return;
    }
    if (mystery.checked !== !!editing.mystery) args.mystery = mystery.checked;
    if (cover.uploading) {
      popover(save, { text: 'Wait for the cover to upload.', state: 'error' });
      return;
    }
    if (!coverRow.hidden && discordDest.value && cover.choice === 'custom' && cover.token) args.cover = cover.token;
    else if (cover.original === 'custom' && cover.choice === 'lineup') args.cover = 'lineup';
    busy = true;
    render();
    errorEl.textContent = '';
    popover(save, { text: 'Saving…', state: 'loading' });
    try {
      const result = await request('room.events.command', {
        roomId: editing.roomId,
        args: { action: 'room.event.edit', eventKey: editing.key, eventVersion: editing.eventVersion, ...args },
      });
      if (result.status !== 'applied') throw new Error(result.message || 'The event could not be saved.');
      if (ticket !== generation) return;
      const anchor = opener;
      const confirmation = [
        result.message.replace(/\.$/, ''),
        new Date(date.value + 'T00:00Z').toLocaleDateString('en-US', {
          timeZone: 'UTC',
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        }),
        time.selectedOptions[0]?.text,
      ].join(' · ');
      dirty = false;
      busy = false;
      uburoomPopover.dismiss();
      dialogs.close(dialog, 'saved');
      await changed?.(result);
      queueMicrotask(() => popover(anchor, { text: confirmation, state: 'success' }));
    } catch (error) {
      if (ticket === generation && dialog.open) popover(save, { text: error.message, state: 'error' });
    } finally {
      if (ticket === generation) {
        busy = false;
        render();
      }
    }
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    void submit();
  });
  discard.addEventListener('click', () => {
    dirty = false;
    dialogs.close(dialog);
  });
  $('event-dismiss').addEventListener('click', () => {
    dirty = false;
    dialogs.close(dialog);
  });
  dialog.addEventListener('close', () => {
    generation++;
    busy = false;
    dirty = false;
    editing = undefined;
    changed = undefined;
    preview = undefined;
    showCover(undefined);
    cover.token = undefined;
  });
  return { open, planner };
}
export { mount };
