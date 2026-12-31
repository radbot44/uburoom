/* Watch-night scheduler shared by every entry point; no playback ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { durationLabel, titleRuntime } from './watch/night-time.js';
import { poster } from './watch/lobby-art.js';
import { syncPosterFill } from './watch-library-pictures.js';
import { eventTime, formatter, wallTime, MAX_EVENT_MINUTES } from '../shared/event-time.mjs';

const NEW_ROOM = 'new',
  // The segment for a room picked from the list below it.
  SAVED = 'saved';
// The neutral title a Mystery night suggests in place of the title it was scheduled from.
const MYSTERY_TITLE = 'Mystery night';
// Hosts a new room's draft can name (server/room-events.js).
const MAX_DRAFT_HOSTS = 10;
// Titles a scheduler draft can stage at once (server/room-events.js).
const MAX_DRAFT_SEED = 20;
// How much of an edited night's lineup is listed before summarizing the rest.
const LINEUP_SHOWN = 6;
// What a night lasts when its lineup cannot say, and the shortest one worth announcing.
const USUAL_MINUTES = 120,
  SHORTEST_MINUTES = 15;
const LENGTHS = [30, 60, 90, 120, 150, 180, 210, 240, 300, 360];
const EVENING = '20:00';
const CONTAINER_TYPES = new Set(['show', 'season', 'collection', 'folder']);
const NON_STAGEABLE_TYPES = new Set(['collection', 'folder', 'playlist']);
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
    heading = $('event-dialog-title'),
    errorEl = $('event-error');
  const whereRow = $('event-where-row'),
    whereIcon = $('event-where-icon'),
    whereName = $('event-where-name'),
    whereDetail = $('event-where-detail'),
    whereChange = $('event-where-change'),
    where = $('event-where'),
    roomGroup = $('event-room-group'),
    roomSelect = $('event-room'),
    separate = $('event-separate'),
    visibility = $('event-visibility');
  const lineupPicker = $('event-lineup-picker'),
    lineupList = $('event-lineup-list'),
    lineupSearch = $('event-lineup-search'),
    lineupBrowse = $('event-lineup-browse'),
    lineupResults = $('event-lineup-results'),
    lineupStatus = $('event-lineup-status');
  const browseDialog = $('event-browse-dialog'),
    browseClose = $('event-browse-close'),
    browseBack = $('event-browse-back'),
    browseCrumb = $('event-browse-crumb'),
    browseSearch = $('event-browse-search'),
    browseStatus = $('event-browse-status'),
    browseList = $('event-browse-list'),
    browseMore = $('event-browse-more'),
    browseCount = $('event-browse-count'),
    browseDone = $('event-browse-done');
  const title = $('event-title'),
    description = $('event-description');
  const days = [...$('event-day-group').querySelectorAll('button')],
    date = $('event-date'),
    time = $('event-time'),
    ends = $('event-end');
  const more = $('event-more'),
    moreLabel = $('event-more-label'),
    options = $('event-options');
  const length = $('event-length'),
    lengthHint = $('event-length-hint'),
    lengthChange = $('event-length-change'),
    zone = $('event-zone'),
    zoneHint = $('event-zone-hint'),
    zoneChange = $('event-zone-change');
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
  const hostSearch = $('event-host-search'),
    hostResults = $('event-host-results'),
    hostStatus = $('event-host-status'),
    hostList = $('event-host-list'),
    guestsRow = $('event-guests-row'),
    allowGuests = $('event-allow-guests');
  const mystery = $('event-mystery');
  const coverRow = $('event-cover-row'),
    coverNote = $('event-cover-note'),
    coverLineup = $('event-cover-lineup'),
    coverUpload = $('event-cover-upload'),
    coverFile = $('event-cover-file'),
    coverPreview = $('event-cover-preview');
  const discard = $('event-discard'),
    save = $('event-save');
  const fields = [
    roomSelect,
    visibility,
    title,
    description,
    zone,
    date,
    time,
    length,
    discordDest,
    announce,
    showtime,
    cardChannel,
    mystery,
    hostSearch,
    allowGuests,
    lineupSearch,
  ];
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
    changed,
    opener,
    useStructuredDiscord = false,
    // Titles staged in this scheduler draft to seed or append on save.
    draftLineup = [],
    // An edited night's lineup and its queue's revision, which an append must match.
    preview,
    // The title the night was suggested from, which Mystery swaps for a neutral one.
    suggestedTitle,
    // A new room's hosts: people found in the directory, saved with the night.
    draftHosts = [],
    searchTimer,
    searchGeneration = 0,
    hostResultsQuery = '',
    lineupSearchTimer,
    lineupSearchGeneration = 0,
    lineupResultsQuery = '',
    suppressLineupFocusOpen = false,
    lineupGeneration = 0,
    followLineupResults,
    artController,
    browseStack = [],
    browseItems = [],
    browseNextOffset = null,
    browseGeneration = 0,
    browseSearchTimer,
    // The request ID of the last submission, kept while its payload is unchanged so a retry
    // after a timeout or reconnect returns the night it already made.
    submission;
  // The night's cover: its lineup's art, or an image uploaded here. An upload is sent as
  // soon as it is chosen; Schedule or Save names it by the token the server returns.
  const cover = { choice: 'lineup', original: 'lineup', token: undefined, uploading: false, url: undefined };
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);

  dialogs.register(dialog, { busy: () => busy, dirty: () => dirty });
  dialogs.register(browseDialog, {});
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
  more.addEventListener('click', () => showOptions(options.hidden));
  function showOptions(open) {
    options.hidden = !open;
    more.setAttribute('aria-expanded', String(open));
    moreLabel.textContent = open ? 'Fewer options' : 'More options';
  }
  // A setting most nights never touch: its value and Change, then its choices.
  function choosing(select, button, open) {
    select.hidden = !open;
    button.hidden = open;
  }
  for (const [select, button] of [
    [length, lengthChange],
    [zone, zoneChange],
  ])
    button.addEventListener('click', () => {
      choosing(select, button, true);
      select.focus();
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
        date.focus();
        try {
          date.showPicker?.();
        } catch {
          // The field alone is enough where a picker cannot open.
        }
      }
    });
  for (const field of [date, time, length]) field.addEventListener('change', () => updateEnd());
  whereChange.addEventListener('click', () => {
    openWhere(true);
    (roomGroup.querySelector('[aria-pressed="true"]') || discordDest).focus();
  });
  mystery.addEventListener('change', () => {
    dirty = true;
    if (mystery.checked && title.value === suggestedTitle) title.value = MYSTERY_TITLE;
    else if (!mystery.checked && title.value === MYSTERY_TITLE && suggestedTitle) title.value = suggestedTitle;
    renderCover();
  });
  hostSearch.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchGeneration++;
    hostResultsQuery = '';
    showResults([]);
    hostStatus.textContent = '';
    const query = hostSearch.value.trim();
    if (!query) return;
    searchTimer = setTimeout(() => void searchHosts(query), 250);
  });
  hostSearch.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && hostResults.childElementCount) {
      event.preventDefault();
      event.stopPropagation();
      hostResultsQuery = '';
      showResults([]);
      hostStatus.textContent = '';
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (hostResultsQuery && hostResultsQuery === hostSearch.value.trim()) {
        hostResults.querySelector('button[role="option"]:not(:disabled)')?.click();
      }
    }
  });
  // The night is posted in one channel: when it is scheduled, when it starts, or both.
  for (const input of [announce, showtime]) input.addEventListener('change', () => render());
  const posting = () => announce.checked || showtime.checked;
  // Until someone picks a post channel, it follows the event's Discord server.
  let cardTouched = false,
    cardFollows = false,
    textTargets = [];
  cardChannel.addEventListener('change', () => {
    cardTouched = true;
  });
  function cardKey() {
    if (announceRow.hidden || !posting()) return '';
    return [cardChannel.value, announce.checked, showtime.checked].join('|');
  }
  function followCard() {
    if (!cardFollows || cardTouched || !textTargets.length) return;
    const guildId = discordDest.value.split(':')[1];
    const inServer = textTargets.filter(t => t.guildId === guildId);
    const chosen =
      inServer.find(t => t.isDefault) || inServer[0] || textTargets.find(t => t.isDefault) || textTargets[0];
    cardChannel.value = `${chosen.guildId}:${chosen.channelId}`;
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
  function lineupMinutes() {
    const added = draftLineup.filter(item => !existingKeys().has(mediaKey(item)));
    // A show or a season is read when the night is saved.
    if (added.some(item => item.type === 'show' || item.type === 'season')) return undefined;
    const seconds = added.reduce((sum, item) => sum + (Number(item.duration) || 0), (preview?.runtime || 0) * 60);
    return seconds > 0 ? Math.min(MAX_EVENT_MINUTES, Math.max(SHORTEST_MINUTES, Math.ceil(seconds / 60))) : undefined;
  }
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
  const today = () => wallTime(formatter(zone.value), new Date()).slice(0, 10);
  const dayAfter = value => new Date(Date.parse(value + 'T00:00Z') + 86400000).toISOString().slice(0, 10);
  // The next half-hour left today in the night's zone; undefined once the day is nearly over.
  function nextHalfHour() {
    const format = formatter(zone.value),
      now = Date.now(),
      day = today();
    // Advance real time through clock changes, then name a valid half-hour in the event zone.
    for (let minutes = 3; minutes <= 180; minutes++) {
      const candidate = wallTime(format, new Date(now + minutes * 60000));
      if (!candidate.startsWith(day)) return undefined;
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
  function pickDay(name) {
    day = name;
    const first = today();
    if (name === 'tonight') {
      date.value = first;
      const next = passed(startLocal()) && nextHalfHour();
      if (next) time.value = next;
    } else if (name === 'tomorrow') date.value = dayAfter(first);
    date.hidden = name !== 'date';
    for (const button of days) button.setAttribute('aria-pressed', String(button.dataset.day === name));
    updateEnd();
  }
  const startLocal = () => date.value + 'T' + time.value;
  const startKey = () => JSON.stringify([zone.value, startLocal()]);
  function updateEnd() {
    const lineup = lineupMinutes();
    lengthHint.textContent = length.value
      ? durationLabel(Number(length.value))
      : lineup
        ? 'From the lineup, ' + durationLabel(lineup)
        : 'About ' + durationLabel(USUAL_MINUTES);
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
  // Covers show on the Discord event, so the row appears only when the night posts there.
  function renderCover() {
    const own = cover.choice === 'custom' && hasOwnCover();
    coverRow.hidden = !(useStructuredDiscord && !discordSection.hidden && !!discordDest.value);
    coverLineup.hidden = !own;
    coverPreview.hidden = !own || !cover.url;
    coverUpload.textContent = own ? 'Change image' : 'Upload image';
    if (!cover.uploading)
      coverNote.textContent = own
        ? 'Your image'
        : mystery.checked
          ? 'The uburoom picture, so nothing is given away'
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
  for (const group of [$('event-day-group'), roomGroup]) uburoomControls.segmented(group);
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
    renderCover();
    renderWhere();
  });
  discordNoteAction.addEventListener('click', () => discordNoteRun?.());
  function render() {
    for (const field of fields) field.disabled = busy;
    coverLineup.disabled = coverUpload.disabled = busy || cover.uploading;
    lineupBrowse.disabled = busy;
    cardRow.hidden = announceRow.hidden || !posting() || cardChannel.options.length < 2;
    for (const button of [...days, ...roomGroup.children, whereChange]) button.disabled = busy;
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
  function discordArgFromSelect(val) {
    if (!val) return false;
    const parts = val.split(':');
    if (parts[0] === 'voice' && parts[1] && parts[2]) return { kind: 'voice', guildId: parts[1], channelId: parts[2] };
    if (parts[0] === 'external' && parts[1]) return { kind: 'external', guildId: parts[1] };
    return false;
  }
  // Says why someone cannot post a night to Discord, when they can do something about it.
  let discordNoteRun;
  function showDiscordNote(targets) {
    const reason = targets && !targets.external?.length && !targets.voice?.length ? targets.reason : undefined;
    let text = '',
      action = '';
    discordNoteRun = undefined;
    if (reason === 'unlinked') {
      text = 'Connect your Discord account to post this night to Discord.';
      if (canOpenAccount?.()) [action, discordNoteRun] = ['Account settings', openAccount];
    } else if (reason === 'not-member') {
      text = 'Your Discord account isn’t in a server this uburoom posts to.';
    } else if (reason === 'unconfigured' && targets.privileged) {
      if (canOpenServerSettings?.()) {
        text = 'No Discord channels are set up for watch nights yet.';
        [action, discordNoteRun] = ['Set up in Server settings', openServerSettings];
      } else
        text = 'No Discord channels are set up for watch nights yet. The server owner can add them in Server settings.';
    } else if (reason === 'unavailable' && targets.privileged) {
      text = 'The bot can’t use any of the Discord channels set up for watch nights. Check its permissions in Discord.';
    }
    discordNote.hidden = !text;
    discordNoteText.textContent = text;
    discordNoteAction.hidden = !action;
    discordNoteAction.textContent = action;
  }
  // Only the owner and admins are offered servers they are not in; the note says so.
  const outsideNote = item => (item.outside ? ' (you’re not in this server)' : '');
  function fillDiscord(targets, lobby, event) {
    const ext = targets?.external || [],
      voice = targets?.voice || [],
      text = targets?.text || [];
    useStructuredDiscord = !!(targets && (ext.length || voice.length || text.length || event?.discord));
    showDiscordNote(targets);
    if (!useStructuredDiscord) {
      discordSection.hidden = announceRow.hidden = showtimeRow.hidden = true;
      originalDiscordKey = '';
      originalCardKey = '';
      return;
    }
    discordSection.hidden = false;
    const destOptions = [option('', 'Don’t post')];
    let defaultDest = '';
    for (const item of ext) {
      const value = `external:${item.guildId}`;
      destOptions.push(option(value, `${item.guildName}, no voice channel` + outsideNote(item)));
      if (item.isDefault && !defaultDest) defaultDest = value;
    }
    for (const item of voice) {
      const value = `voice:${item.guildId}:${item.channelId}`;
      destOptions.push(option(value, `${item.channelName} in ${item.guildName}` + outsideNote(item)));
      if (item.isDefault && !defaultDest) defaultDest = value;
    }
    // Voice is the usual home for a night: its Activity link opens uburoom in that channel.
    if (!defaultDest && voice.length === 1) defaultDest = `voice:${voice[0].guildId}:${voice[0].channelId}`;
    const desiredDest = event ? discordValueFromEvent(event) : defaultDest;
    if (desiredDest && !destOptions.some(o => o.value === desiredDest)) {
      destOptions.push(option(desiredDest, 'its current Discord channel'));
    }
    discordDest.replaceChildren(...destOptions);
    discordDest.value = desiredDest;
    originalDiscordKey = desiredDest;

    const textOptions = text.map(item =>
      option(`${item.guildId}:${item.channelId}`, `#${item.channelName} in ${item.guildName}` + outsideNote(item)),
    );
    const desiredCard = event ? cardValueFromTarget(event.cardTarget) : '';
    if (desiredCard && !textOptions.some(o => o.value === desiredCard)) {
      textOptions.push(option(desiredCard, 'Current post channel'));
    }
    textTargets = text;
    cardTouched = false;
    cardFollows = !desiredCard;
    announceRow.hidden = showtimeRow.hidden = !textOptions.length;
    cardChannel.replaceChildren(...textOptions);
    if (desiredCard) cardChannel.value = desiredCard;
    else followCard();
    announce.checked = !!textOptions.length && !!event?.cardTarget?.announce;
    showtime.checked = !!textOptions.length && !!event?.cardTarget && event.cardTarget.autoPublish !== false;
    originalCardKey = cardKey();

    const pub = event?.discord;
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
  let canCreateRooms = true,
    home;
  /** Where the night can be: the Main room, or the room it was opened from, and a room of its own. */
  function fillRooms(rooms, selected, selectedName) {
    const place = selected ? { id: selected, name: selectedName } : home;
    const choices = [];
    if (place)
      choices.push(option(place.id, place.name || rooms.find(room => room.id === place.id)?.name || 'This room'));
    // An event stays in its room; only a new one chooses.
    if (!editing && canCreateRooms) choices.push(option(NEW_ROOM, home || place ? 'Separate room' : 'New room'));
    if (!editing && !place) for (const room of rooms) choices.push(option(room.id, room.name));
    roomSelect.replaceChildren(...choices);
    if (choices.length) roomSelect.value = choices[0].value;
    const segment = (value, label, icon) => {
      const button = uburoomControls.button(document, { label, icon, responsive: false });
      button.className = 'group-button';
      button.dataset.room = value;
      button.addEventListener('click', () => {
        dirty = true;
        roomSelect.value =
          value === SAVED ? [...roomSelect.options].find(item => item.value !== NEW_ROOM).value : value;
        renderWhere();
      });
      return button;
    };
    const segments = place
      ? choices.map(item =>
          segment(
            item.value,
            item.textContent,
            item.value === NEW_ROOM ? 'users' : item.value === home?.id ? 'home' : 'armchair-2',
          ),
        )
      : [
          ...(canCreateRooms ? [segment(NEW_ROOM, 'New room', 'users')] : []),
          ...(choices.some(item => item.value !== NEW_ROOM) ? [segment(SAVED, 'A saved room', 'armchair-2')] : []),
        ];
    roomGroup.replaceChildren(...segments);
    return choices.length;
  }
  const newRoom = () => !editing && roomSelect.value === NEW_ROOM;
  function openWhere(open) {
    where.hidden = !open;
    whereRow.hidden = open;
  }
  // The room and what Discord hears about it, as one line until someone changes it.
  function renderWhere() {
    const value = roomSelect.value,
      listed = !!roomGroup.querySelector('[data-room="' + SAVED + '"]'),
      apart = newRoom();
    for (const button of roomGroup.children)
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.room === value || (button.dataset.room === SAVED && !apart)),
      );
    roomGroup.hidden = roomGroup.children.length < 2;
    roomSelect.hidden = !listed || apart;
    for (const item of roomSelect.options) item.hidden = listed && item.value === NEW_ROOM;
    separate.hidden = !apart;
    whereIcon.replaceChildren(
      uburoomIcons.icon(document, apart ? 'users' : value && value === home?.id ? 'home' : 'armchair-2'),
    );
    whereName.textContent = roomSelect.selectedOptions[0]?.textContent || '';
    whereDetail.textContent = !useStructuredDiscord
      ? ''
      : discordDest.value
        ? 'Posts to ' + discordDest.selectedOptions[0].textContent
        : 'Doesn’t post to Discord';
    whereDetail.hidden = !whereDetail.textContent;
    whereChange.hidden = !!editing && !useStructuredDiscord;
  }
  roomSelect.addEventListener('change', renderWhere);
  function fillForm(event, suggested) {
    originalTimeOption?.remove();
    originalTimeOption = undefined;
    const name = event?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    if (!zones.includes(name)) {
      zone.append(option(name, name));
      zones.push(name);
    }
    zone.value = name;
    zoneHint.textContent = zoneLabel(name);
    choosing(zone, zoneChange, false);
    choosing(length, lengthChange, false);
    title.value = event?.title || suggested || '';
    description.value = event?.description || '';
    if (event) {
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
      const first = today();
      pickDay(
        startDate === dayAfter(first) ? 'tomorrow' : startDate === first && !passed(startLocal()) ? 'tonight' : 'date',
      );
    } else {
      originalStart = originalDuration = undefined;
      setLength();
      time.value = EVENING;
      // This evening while there is still time to tell people, then tomorrow's.
      pickDay(passed(today() + 'T' + EVENING) ? 'tomorrow' : 'tonight');
    }
  }
  const personKey = person => (person.userId ? 'u:' + person.userId : 'p:' + person.provider + ':' + person.subject);
  function showResults(results) {
    hostSearch.setAttribute('aria-expanded', String(!!results.length));
    hostResults.replaceChildren(
      ...results.map(person => {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'option');
        const chosen = draftHosts.some(host => personKey(host) === personKey(person));
        button.disabled = chosen || !!person.assigned;
        const name = document.createElement('strong');
        name.textContent = person.name;
        const caption = document.createElement('small');
        caption.className = 'hint';
        caption.textContent = person.caption + (chosen ? ' · Added' : person.assigned ? ' · Already a host' : '');
        button.append(name, caption);
        button.addEventListener('click', () => {
          if (!hostResults.contains(button) || !hostResultsQuery || hostResultsQuery !== hostSearch.value.trim())
            return;
          if (draftHosts.length >= MAX_DRAFT_HOSTS) {
            hostStatus.textContent = 'A room can start with up to ' + MAX_DRAFT_HOSTS + ' hosts.';
            return;
          }
          dirty = true;
          draftHosts.push(person);
          clearTimeout(searchTimer);
          searchGeneration++;
          hostResultsQuery = '';
          hostSearch.value = '';
          showResults([]);
          hostStatus.textContent = '';
          renderHosts();
          hostSearch.focus();
        });
        return button;
      }),
    );
  }
  async function searchHosts(query) {
    const ticket = ++searchGeneration;
    hostStatus.textContent = 'Searching…';
    try {
      const found = await request('events.people', { args: { q: query } });
      if (ticket !== searchGeneration || !dialog.open) return;
      hostResultsQuery = query;
      showResults(found.results);
      hostStatus.textContent = found.results.length ? '' : found.notices?.[0] || 'No one found.';
    } catch (error) {
      if (ticket === searchGeneration && dialog.open) {
        hostResultsQuery = '';
        hostStatus.textContent = error.message;
      }
    }
  }
  function renderHosts() {
    hostList.replaceChildren(
      ...draftHosts.map(person => {
        const row = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = person.name;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'quiet';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', 'Remove ' + person.name);
        remove.disabled = busy;
        remove.addEventListener('click', () => {
          dirty = true;
          draftHosts = draftHosts.filter(host => host !== person);
          renderHosts();
          hostSearch.focus();
        });
        row.append(name, remove);
        return row;
      }),
    );
  }
  function normalizeLineupItem(item) {
    return {
      serverId: item.serverId,
      mediaId: item.mediaId || item.id,
      title: item.title,
      type: item.type,
      duration: item.duration,
      thumb: item.thumb,
      year: item.year,
      grandparentTitle: item.showTitle || item.grandparentTitle,
      parentTitle: item.parentTitle,
      seasonIndex: item.seasonIndex,
      index: item.index,
    };
  }
  function suggestTitleFromItem(item) {
    if (!item) return undefined;
    return item.type === 'episode' && item.grandparentTitle ? item.grandparentTitle + ': ' + item.title : item.title;
  }
  function episodeNumber(item) {
    const season = Number.isInteger(item.seasonIndex) ? 'S' + item.seasonIndex : item.parentTitle;
    const episode = Number.isInteger(item.index) ? 'E' + item.index : '';
    return [season, episode].filter(Boolean).join(' · ');
  }
  function itemCaption(item) {
    const parts = [];
    if (item.type === 'episode') {
      const series = item.showTitle || item.grandparentTitle;
      if (series) parts.push(series);
      const number = episodeNumber(item);
      if (number) parts.push(number);
    } else if (item.type === 'show') {
      parts.push('Show');
    } else if (item.type === 'season') {
      if (item.parentTitle) parts.push(item.parentTitle);
      parts.push('Season');
    } else if (item.type === 'movie') {
      parts.push('Movie');
    }
    if (item.year) parts.push(String(item.year));
    if (item.edition) parts.push(item.edition);
    const length = titleRuntime(Number(item.duration));
    if (length) parts.push(length);
    return parts.join(' · ');
  }
  const mediaKey = item => item.serverId + ':' + (item.mediaId || item.id);
  const existingKeys = () => new Set((preview?.items || []).map(mediaKey));
  const isStaged = item => draftLineup.some(entry => mediaKey(entry) === mediaKey(item));
  const isPresent = item => isStaged(item) || existingKeys().has(mediaKey(item));
  function smallIconButton(label, iconName, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'icon-button';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.disabled = busy;
    button.append(uburoomIcons.icon(document, iconName));
    button.addEventListener('click', onClick);
    return button;
  }
  function lineupEntry(item, index = -1) {
    const row = document.createElement('li'),
      copy = document.createElement('div'),
      name = document.createElement('strong'),
      detail = document.createElement('span');
    row.className = 'event-lineup-item';
    copy.className = 'event-lineup-copy';
    detail.className = 'hint';
    const episode = item.type === 'episode';
    const series = episode && (item.showTitle || item.grandparentTitle);
    const whole = item.type === 'show' || item.type === 'season';
    name.textContent = series || item.title;
    // A show or a season adds its episodes in order.
    detail.textContent = [
      episode ? episodeNumber(item) : item.grandparentTitle,
      series && item.title,
      whole ? 'Every episode' : titleRuntime(Number(item.duration)),
    ]
      .filter(Boolean)
      .join(' · ');
    const identity = [name.textContent, episode && series ? item.title : ''].filter(Boolean).join(' · ');
    copy.title = identity;
    copy.append(name, detail);
    const art = poster(document, { fetchArtwork: artwork, icon: episode || whole ? 'tv' : 'film' });
    const id = String(item.mediaId || item.id || '');
    art.update(
      item.thumb !== 'none' && id !== 'demo'
        ? { item: id, type: item.type || 'movie', server: item.serverId }
        : undefined,
    );
    row.append(art.element, copy);
    if (index < 0) return row;
    const actions = document.createElement('div');
    actions.className = 'event-lineup-actions';
    if (index > 0) actions.append(smallIconButton('Move ' + identity + ' up', 'arrow-up', () => moveLineup(item, -1)));
    actions.append(smallIconButton('Remove ' + identity, 'x', () => removeFromLineup(item)));
    row.append(actions);
    return row;
  }
  // An edited night's own videos come first; what this draft adds follows and can still be taken out.
  function renderLineup() {
    const existing = preview?.items || [],
      present = existingKeys(),
      adds = draftLineup.filter(item => !present.has(mediaKey(item)));
    const rows = existing.slice(0, LINEUP_SHOWN).map(item => lineupEntry(item));
    const rest = (preview?.total || 0) - rows.length;
    if (rest > 0) {
      const more = document.createElement('li');
      more.className = 'event-lineup-more hint';
      more.textContent = '+' + rest + ' more';
      rows.push(more);
    }
    lineupList.replaceChildren(...rows, ...adds.map((item, index) => lineupEntry(item, index)));
    updateEnd();
  }
  // The name follows the first title until someone writes their own.
  function suggestName() {
    if (editing || (title.value.trim() && title.value !== suggestedTitle && title.value !== MYSTERY_TITLE)) return;
    const own = title.value === MYSTERY_TITLE && !mystery.checked;
    if (own) return;
    suggestedTitle = suggestTitleFromItem(draftLineup[0]);
    title.value = (suggestedTitle && mystery.checked ? MYSTERY_TITLE : suggestedTitle)?.slice(0, 100) || '';
  }
  function lineupChanged() {
    dirty = true;
    suggestName();
    renderLineup();
    updateBrowseCount();
    if (browseDialog.open) renderBrowseList();
  }
  function addToLineup(raw) {
    const item = normalizeLineupItem(raw);
    if (!item.serverId || !item.mediaId) return;
    if (isPresent(item)) return;
    if (draftLineup.length >= MAX_DRAFT_SEED) {
      lineupStatus.textContent = 'You can add up to ' + MAX_DRAFT_SEED + ' titles at once.';
      return;
    }
    draftLineup.push(item);
    lineupStatus.textContent = '';
    lineupChanged();
  }
  function removeFromLineup(target) {
    const index = typeof target === 'number' ? target : draftLineup.indexOf(target);
    if (index < 0 || index >= draftLineup.length) return;
    draftLineup.splice(index, 1);
    lineupChanged();
    if (!browseDialog.open) lineupSearch.focus();
  }
  function moveLineup(target, delta) {
    const index = draftLineup.indexOf(target),
      next = index + delta;
    if (index < 0 || next < 0 || next >= draftLineup.length) return;
    [draftLineup[index], draftLineup[next]] = [draftLineup[next], draftLineup[index]];
    lineupChanged();
  }
  const artCache = new Map(),
    artPending = new Map();
  function clearLineupArt() {
    artController?.abort();
    artController = undefined;
    for (const url of artCache.values()) URL.revokeObjectURL(url);
    artCache.clear();
    artPending.clear();
  }
  function loadLineupArt(item) {
    const id = item.mediaId || item.id || '';
    if (!artwork || item.thumb === 'none' || !/^[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_-]{1,64})?$/.test(id)) {
      return Promise.resolve(undefined);
    }
    const type = item.type || 'movie';
    const key = (item.serverId || '') + ':' + id + ':' + type;
    if (artCache.has(key)) return Promise.resolve(artCache.get(key));
    if (artPending.has(key)) return artPending.get(key);
    artController ||= new AbortController();
    const signal = artController.signal;
    const params = new URLSearchParams({ item: id, kind: 'poster', type });
    if (item.serverId) params.set('server', item.serverId);
    const promise = artwork('/api/watch/library/art?' + params, signal)
      .then(blob => {
        if (signal.aborted) return undefined;
        const url = URL.createObjectURL(blob);
        artCache.set(key, url);
        return url;
      })
      .catch(() => undefined)
      .finally(() => {
        if (artPending.get(key) === promise) artPending.delete(key);
      });
    artPending.set(key, promise);
    return promise;
  }
  function attachLineupArt(item, artBox, backdrop) {
    const apply = url => {
      if (!url || !artBox.isConnected) return;
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.addEventListener('load', () => syncPosterFill(artBox, img, { fillClass: 'event-lineup-art-fill' }));
      img.src = url;
      artBox.append(img);
      if (img.complete && img.naturalWidth > 0) syncPosterFill(artBox, img, { fillClass: 'event-lineup-art-fill' });
      backdrop.style.backgroundImage = 'url(' + url + ')';
    };
    const id = item.mediaId || item.id || '';
    const key = (item.serverId || '') + ':' + id + ':' + (item.type || 'movie');
    if (artCache.has(key)) return apply(artCache.get(key));
    void loadLineupArt(item).then(apply);
  }
  function isLineupResultsOpen() {
    return lineupResults.matches(':popover-open');
  }
  function placeLineupResults() {
    if (!isLineupResultsOpen()) return;
    const anchor = lineupPicker.getBoundingClientRect();
    if (!anchor.width && !anchor.height) return void closeLineupResults();
    const width = Math.min(anchor.width, window.innerWidth - 16);
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.left));
    const below = window.innerHeight - anchor.bottom - 16;
    const above = anchor.top - 16;
    const placeBelow = below >= 180 || below >= above;
    const maxHeight = Math.max(120, Math.min(320, placeBelow ? below : above));
    lineupResults.style.setProperty('--w', Math.round(width) + 'px');
    lineupResults.style.setProperty('--x', Math.round(left) + 'px');
    lineupResults.style.setProperty('--max-h', Math.round(maxHeight) + 'px');
    const height = Math.min(lineupResults.scrollHeight || maxHeight, maxHeight);
    const top = placeBelow ? anchor.bottom + 8 : Math.max(8, anchor.top - height - 8);
    lineupResults.style.setProperty('--y', Math.round(top) + 'px');
  }
  function closeLineupResults() {
    followLineupResults?.abort();
    followLineupResults = undefined;
    if (isLineupResultsOpen()) lineupResults.hidePopover();
    lineupSearch.setAttribute('aria-expanded', 'false');
  }
  function openLineupResults() {
    if (!dialog.open || !lineupResults.childElementCount) return;
    if (!isLineupResultsOpen()) lineupResults.showPopover();
    lineupSearch.setAttribute('aria-expanded', String(!!lineupResults.querySelector('button[role="option"]')));
    placeLineupResults();
    followLineupResults?.abort();
    followLineupResults = new AbortController();
    const { signal } = followLineupResults;
    dialog.addEventListener('scroll', placeLineupResults, { passive: true, signal });
    window.addEventListener('resize', placeLineupResults, { passive: true, signal });
    document.addEventListener(
      'pointerdown',
      event => {
        if (!lineupPicker.contains(event.target) && !lineupResults.contains(event.target)) closeLineupResults();
      },
      { capture: true, signal },
    );
  }
  function showLineupMessage(text) {
    if (!text) return void showLineupResults([]);
    const message = document.createElement('p');
    message.className = 'event-lineup-results-message hint';
    message.setAttribute('role', 'status');
    message.textContent = text;
    lineupResults.replaceChildren(message);
    openLineupResults();
  }
  function lineupLibraryLabel(item, multiServer) {
    if (item.sectionTitle) {
      return multiServer && item.serverName ? item.sectionTitle + ' (' + item.serverName + ')' : item.sectionTitle;
    }
    return item.serverName || '';
  }
  function showLineupResults(results) {
    if (!results.length) {
      lineupResults.replaceChildren();
      closeLineupResults();
      return;
    }
    const multiServer = new Set(results.map(item => item.serverId).filter(Boolean)).size > 1;
    lineupResults.replaceChildren(
      ...results.map(item => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'event-lineup-result';
        button.setAttribute('role', 'option');
        const staged = isStaged(item),
          inQueue = existingKeys().has(mediaKey(item));
        button.disabled = staged || inQueue;

        const backdrop = document.createElement('span');
        backdrop.className = 'event-lineup-result-backdrop';
        backdrop.setAttribute('aria-hidden', 'true');

        const art = document.createElement('span');
        art.className = 'event-lineup-result-art';
        art.setAttribute('aria-hidden', 'true');
        const fallbackIcon = item.type === 'episode' || item.type === 'show' || item.type === 'season' ? 'tv' : 'film';
        art.append(uburoomIcons.icon(document, fallbackIcon));

        const body = document.createElement('span');
        body.className = 'event-lineup-result-body';

        const library = lineupLibraryLabel(item, multiServer);
        const badgeText = staged
          ? 'Added'
          : inQueue
            ? 'In lineup'
            : item.type === 'show' || item.type === 'season'
              ? 'Adds every episode'
              : '';
        if (library || badgeText) {
          const top = document.createElement('span');
          top.className = 'event-lineup-result-top';
          const lib = document.createElement('span');
          lib.className = 'event-lineup-result-library';
          lib.textContent = library;
          top.append(lib);
          if (badgeText) {
            const badge = document.createElement('span');
            badge.className = 'event-lineup-badge';
            badge.textContent = badgeText;
            top.append(badge);
          }
          body.append(top);
        }

        const name = document.createElement('strong');
        name.className = 'event-lineup-result-title';
        name.textContent = item.title;
        body.append(name);

        const metaText = itemCaption(item);
        if (metaText) {
          const caption = document.createElement('span');
          caption.className = 'event-lineup-result-meta';
          caption.textContent = metaText;
          body.append(caption);
        }

        button.append(backdrop, art, body);
        attachLineupArt(item, art, backdrop);
        button.addEventListener('click', () => {
          if (
            !lineupResults.contains(button) ||
            !lineupResultsQuery ||
            lineupResultsQuery !== lineupSearch.value.trim()
          )
            return;
          addToLineup(item);
          clearTimeout(lineupSearchTimer);
          lineupSearchGeneration++;
          lineupResultsQuery = '';
          lineupSearch.value = '';
          showLineupResults([]);
          lineupStatus.textContent = '';
          lineupSearch.focus();
        });
        return button;
      }),
    );
    openLineupResults();
  }
  async function searchLineup(query) {
    const ticket = ++lineupSearchGeneration;
    lineupResultsQuery = '';
    lineupStatus.textContent = '';
    showLineupMessage('Searching…');
    try {
      const found = await request('library.browse', { args: { q: query, limit: 12 } });
      if (ticket !== lineupSearchGeneration || !dialog.open) return;
      const items = (found.items || []).filter(item => item.serverId && item.id && !NON_STAGEABLE_TYPES.has(item.type));
      if (items.length) {
        lineupResultsQuery = query;
        showLineupResults(items);
      } else {
        lineupResultsQuery = '';
        showLineupMessage('No matching titles found.');
      }
    } catch (error) {
      if (ticket === lineupSearchGeneration && dialog.open) {
        lineupResultsQuery = '';
        showLineupResults([]);
        lineupStatus.textContent = error.message;
      }
    }
  }
  lineupSearch.addEventListener('input', () => {
    clearTimeout(lineupSearchTimer);
    lineupSearchGeneration++;
    lineupResultsQuery = '';
    showLineupResults([]);
    lineupStatus.textContent = '';
    const query = lineupSearch.value.trim();
    if (!query) return;
    lineupSearchTimer = setTimeout(() => void searchLineup(query), 250);
  });
  lineupSearch.addEventListener('focus', () => {
    if (suppressLineupFocusOpen) return;
    if (lineupSearch.value.trim() && lineupResults.childElementCount && !isLineupResultsOpen()) openLineupResults();
  });
  lineupSearch.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (isLineupResultsOpen() && lineupResultsQuery && lineupResultsQuery === lineupSearch.value.trim()) {
        lineupResults.querySelector('button[role="option"]:not(:disabled)')?.click();
      }
      return;
    }
    if (event.key === 'Escape' && isLineupResultsOpen()) {
      event.preventDefault();
      event.stopPropagation();
      closeLineupResults();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const options = [...lineupResults.querySelectorAll('button[role="option"]:not(:disabled)')];
      if (!options.length) return;
      event.preventDefault();
      if (!isLineupResultsOpen()) openLineupResults();
      (event.key === 'ArrowDown' ? options[0] : options[options.length - 1]).focus();
    }
  });
  lineupResults.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeLineupResults();
      suppressLineupFocusOpen = true;
      lineupSearch.focus();
      suppressLineupFocusOpen = false;
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const options = [...lineupResults.querySelectorAll('button[role="option"]:not(:disabled)')];
    if (!options.length) return;
    event.preventDefault();
    const index = options.indexOf(document.activeElement);
    if (event.key === 'Home') return void options[0].focus();
    if (event.key === 'End') return void options[options.length - 1].focus();
    if (event.key === 'ArrowUp' && index <= 0) return void lineupSearch.focus();
    const next =
      event.key === 'ArrowDown' ? (index + 1) % options.length : (index - 1 + options.length) % options.length;
    options[next].focus();
  });
  function updateBrowseCount() {
    const n = draftLineup.length;
    browseCount.textContent = n === 0 ? 'Nothing added yet' : n === 1 ? '1 title added' : n + ' titles added';
  }
  function renderBrowseList() {
    const atRoot = !browseStack.length && !browseSearch.value.trim();
    browseList.replaceChildren(
      ...browseItems.map(item => {
        const li = document.createElement('li');
        li.className = 'event-browse-row';
        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'event-browse-main';
        const copy = document.createElement('div');
        copy.className = 'event-browse-copy';
        const titleEl = document.createElement('strong');
        titleEl.textContent = item.title;
        copy.append(titleEl);
        if (atRoot) {
          const meta = document.createElement('small');
          meta.className = 'hint';
          meta.textContent = item.serverName || 'Library';
          copy.append(meta);
          main.append(copy);
          main.addEventListener('click', () => {
            browseStack.push({ kind: 'section', title: item.title, server: item.serverId, section: item.id });
            void loadBrowse();
          });
          li.append(main);
          return li;
        }
        const meta = document.createElement('small');
        meta.className = 'hint';
        meta.textContent = itemCaption(item);
        if (meta.textContent) copy.append(meta);
        main.append(copy);
        const isContainer = CONTAINER_TYPES.has(item.type);
        const stagedIdx = draftLineup.findIndex(entry => mediaKey(entry) === mediaKey(item));
        const inQueue = existingKeys().has(mediaKey(item));
        if (stagedIdx >= 0 || inQueue) li.classList.add('is-added');
        if (isContainer) {
          main.addEventListener('click', () => {
            browseSearch.value = '';
            browseStack.push({ kind: 'parent', title: item.title, server: item.serverId, parent: item.id });
            void loadBrowse();
          });
          li.append(main);
          if (item.type === 'show' || item.type === 'season') {
            const action = document.createElement('button');
            action.type = 'button';
            action.className = 'quiet';
            if (stagedIdx >= 0) {
              action.textContent = 'Remove';
              action.addEventListener('click', () => removeFromLineup(stagedIdx));
            } else if (inQueue) {
              action.textContent = 'In lineup';
              action.disabled = true;
            } else {
              action.textContent = 'Add all';
              action.addEventListener('click', () => addToLineup(item));
            }
            li.append(action);
          }
          return li;
        }
        const toggle = () => {
          if (stagedIdx >= 0) removeFromLineup(stagedIdx);
          else if (!inQueue) addToLineup(item);
        };
        main.disabled = inQueue;
        main.addEventListener('click', toggle);
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'quiet';
        if (stagedIdx >= 0) {
          action.textContent = 'Remove';
          action.addEventListener('click', () => removeFromLineup(stagedIdx));
        } else if (inQueue) {
          action.textContent = 'In lineup';
          action.disabled = true;
        } else {
          action.textContent = 'Add';
          action.addEventListener('click', () => addToLineup(item));
        }
        li.append(main, action);
        return li;
      }),
    );
  }
  async function loadBrowse({ append = false } = {}) {
    const ticket = ++browseGeneration;
    const q = browseSearch.value.trim();
    const top = browseStack[browseStack.length - 1];
    browseBack.hidden = !q && !browseStack.length;
    browseCrumb.textContent = q ? 'Search: ' + q : top ? top.title : 'Libraries';
    browseMore.hidden = true;
    if (!append) {
      browseItems = [];
      browseNextOffset = null;
      browseList.replaceChildren();
      browseStatus.textContent = 'Loading…';
    }
    try {
      let args;
      if (q) args = { q, limit: 30 };
      else if (!top) args = {};
      else if (top.kind === 'section')
        args = { server: top.server, section: top.section, offset: append ? browseNextOffset || 0 : 0, limit: 40 };
      else args = { server: top.server, parent: top.parent, offset: append ? browseNextOffset || 0 : 0, limit: 60 };
      const data = await request('library.browse', { args });
      if (ticket !== browseGeneration || !browseDialog.open) return;
      const incoming = (data.items || []).filter(item =>
        !top && !q ? item.id && item.serverId : item.id && item.serverId && item.type !== 'playlist',
      );
      browseItems = append ? [...browseItems, ...incoming] : incoming;
      browseNextOffset = !q && top && data.nextOffset != null ? data.nextOffset : null;
      browseMore.hidden = browseNextOffset == null;
      browseStatus.textContent = browseItems.length ? '' : q ? 'No matching titles found.' : 'Nothing here yet.';
      renderBrowseList();
    } catch (error) {
      if (ticket === browseGeneration && browseDialog.open) browseStatus.textContent = error.message;
    }
  }
  lineupBrowse.addEventListener('click', () => {
    if (busy) return;
    closeLineupResults();
    clearTimeout(browseSearchTimer);
    browseStack = [];
    browseSearch.value = '';
    updateBrowseCount();
    dialogs.open(browseDialog);
    void loadBrowse();
  });
  browseBack.addEventListener('click', () => {
    if (browseSearch.value.trim()) browseSearch.value = '';
    else browseStack.pop();
    void loadBrowse();
  });
  browseSearch.addEventListener('input', () => {
    clearTimeout(browseSearchTimer);
    browseSearchTimer = setTimeout(() => void loadBrowse(), 250);
  });
  browseMore.addEventListener('click', () => void loadBrowse({ append: true }));
  browseClose.addEventListener('click', () => dialogs.close(browseDialog));
  browseDone.addEventListener('click', () => dialogs.close(browseDialog));
  browseDialog.addEventListener('close', () => {
    // A rapid reopen can start the next library read before the previous
    // dialog's queued close event arrives. That read still owns its result.
    if (browseDialog.open) return;
    browseGeneration++;
    clearTimeout(browseSearchTimer);
  });
  /** Reads an edited night's lineup: what it already holds, and the revision an addition must match. */
  async function loadLineup() {
    const ticket = ++lineupGeneration;
    preview = undefined;
    if (!editing) return;
    const view = await request('room.staged', { roomId: editing.roomId, args: { eventKey: editing.key } });
    if (ticket !== lineupGeneration) return;
    preview = {
      queueRevision: view.lineup.queueRevision,
      items: view.lineup.items,
      total: view.lineup.total,
      runtime: view.lineup.runtime,
    };
  }
  // Opens the scheduler. roomId preselects a room; event edits that event in its room.
  // media: a movie or episode ({serverId, mediaId, title, type, duration, ...}) to seed the lineup.
  // focus: 'when' or 'lineup' for someone who came to change just that.
  async function open({ roomId, roomName, event, media: seed, focus, onChange } = {}) {
    if (busy || dialog.open) return;
    const ticket = ++generation;
    const selected = event ? event.roomId : roomId;
    opener = document.activeElement;
    editing = event;
    draftLineup = !event && seed ? [normalizeLineupItem(seed)] : [];
    submission = undefined;
    preview = undefined;
    const suggested = suggestTitleFromItem(draftLineup[0])?.slice(0, 100);
    suggestedTitle = suggested;
    draftHosts = [];
    hostResultsQuery = '';
    hostSearch.value = '';
    hostStatus.textContent = '';
    showResults([]);
    renderHosts();
    lineupResultsQuery = '';
    suppressLineupFocusOpen = false;
    lineupSearch.value = '';
    lineupStatus.textContent = '';
    showLineupResults([]);
    openWhere(false);
    showOptions(false);
    visibility.value = 'public';
    guestsRow.hidden = true;
    mystery.checked = !!event?.mystery;
    cover.choice = cover.original = event?.cover === 'custom' ? 'custom' : 'lineup';
    cover.token = undefined;
    cover.uploading = false;
    showCover(undefined);
    changed = onChange;
    dirty = false;
    heading.textContent = event ? 'Edit watch night' : 'Schedule a watch night';
    save.textContent = event ? 'Save' : 'Schedule';
    errorEl.textContent = '';
    fillRooms([], selected, event?.roomName || roomName);
    fillForm(event, suggested);
    renderLineup();
    discordNote.hidden = discordStatus.hidden = true;
    discordSection.hidden = announceRow.hidden = showtimeRow.hidden = true;
    useStructuredDiscord = false;
    busy = true;
    render();
    renderCover();
    renderWhere();
    let showedLoader = false;
    const loaderTimer = setTimeout(() => {
      if (ticket === generation && !dialog.open && opener?.isConnected) {
        showedLoader = true;
        popover(opener, { text: 'Loading…', state: 'loading' });
      }
    }, 180);
    try {
      const [lobby, saved, targets, existingCover] = await Promise.all([
        request('events.list'),
        event ? { rooms: [], live: [] } : request('rooms.saved'),
        request('discord.targets').catch(() => null),
        event?.cover === 'custom' && event.coverUrl ? coverImage(event.coverUrl).catch(() => null) : null,
        loadLineup(),
      ]);
      if (ticket !== generation) return;
      if (existingCover && !cover.token) showCover(existingCover);
      canCreateRooms = lobby.canCreateRooms !== false;
      home = lobby.home?.canSchedule ? lobby.home : undefined;
      const choices = fillRooms([...saved.live, ...saved.rooms], selected, event?.roomName || roomName);
      if (!choices) errorEl.textContent = 'Only a room’s hosts can schedule watch nights in it.';
      fillDiscord(targets, lobby, event);
      renderCover();
      guestsRow.hidden = !lobby.draft?.canAllowGuests;
      allowGuests.checked = !!lobby.draft?.allowGuests;
      if (!event && !lobby.canSchedule) errorEl.textContent = 'Scheduling watch nights is limited on this server.';
      // A night as long as its lineup stays that way when its lineup changes.
      if (event && lineupMinutes() === originalDuration) setLength();
      renderLineup();
      renderWhere();
    } catch (error) {
      if (ticket === generation) errorEl.textContent = error.message;
    } finally {
      clearTimeout(loaderTimer);
      if (showedLoader) uburoomPopover.dismiss();
      if (ticket === generation) {
        busy = false;
        render();
        if (!dialog.open) dialogs.open(dialog);
        const active = dialog.ownerDocument.activeElement;
        if (dialog.open && (!dialog.contains(active) || active === dialog || active === $('event-dismiss')))
          (focus === 'when' ? time : focus === 'lineup' || !event ? lineupSearch : title).focus();
        if (focus === 'when') time.scrollIntoView({ block: 'center' });
      }
    }
  }
  async function submit() {
    if (busy) return;
    const ticket = generation,
      room = roomSelect.value;
    const args = {
      title: title.value,
      description: description.value,
    };
    if (!editing || startKey() !== originalStart) {
      args.startLocal = startLocal();
      args.timeZone = zone.value;
      args.durationMinutes = durationMinutes();
    } else if (durationMinutes() !== originalDuration) args.durationMinutes = durationMinutes();
    if (useStructuredDiscord) {
      const nextDestKey = discordSection.hidden ? '' : discordDest.value;
      if (!editing || nextDestKey !== originalDiscordKey) args.discord = discordArgFromSelect(nextDestKey);
      const nextCardKey = cardKey();
      const [guildId, channelId] = cardChannel.value.split(':');
      const cardTarget =
        nextCardKey && guildId && channelId
          ? { guildId, channelId, autoPublish: showtime.checked, announce: announce.checked }
          : null;
      if (!editing ? cardTarget : nextCardKey !== originalCardKey) args.cardTarget = cardTarget;
    }
    if (!editing || mystery.checked !== !!editing.mystery) args.mystery = mystery.checked;
    if (cover.uploading) {
      popover(save, { text: 'Wait for the cover to upload.', state: 'error' });
      return;
    }
    if (!coverRow.hidden && cover.choice === 'custom' && cover.token) args.cover = cover.token;
    else if (editing && cover.original === 'custom' && cover.choice === 'lineup') args.cover = 'lineup';
    if (newRoom()) {
      if (visibility.value === 'private') args.visibility = 'private';
      if (draftHosts.length)
        args.hosts = draftHosts.map(person =>
          person.userId ? { userId: person.userId } : { provider: person.provider, subject: person.subject },
        );
      if (!guestsRow.hidden) args.allowGuests = allowGuests.checked;
    }
    const present = existingKeys();
    const pendingSeed = draftLineup.filter(item => !present.has(mediaKey(item)));
    if (pendingSeed.length) {
      args.seed = pendingSeed.map(item =>
        item.type === 'show' || item.type === 'season'
          ? { serverId: item.serverId, mediaId: item.mediaId, type: item.type }
          : { serverId: item.serverId, mediaId: item.mediaId },
      );
      if (editing) {
        if (!preview) {
          popover(save, { text: 'The lineup didn’t load. Close this and try again.', state: 'error' });
          return;
        }
        args.expectedQueueRevision = preview.queueRevision;
      }
    }
    if (!editing) {
      // The same submission keeps its request ID; any change makes a new night.
      const key = JSON.stringify({ room, ...args });
      if (submission?.key !== key) submission = { key, requestId: crypto.randomUUID() };
      args.requestId = submission.requestId;
    }
    busy = true;
    render();
    errorEl.textContent = '';
    popover(save, { text: editing ? 'Saving…' : 'Scheduling…', state: 'loading' });
    try {
      const result = editing
        ? await request('room.events.command', {
            roomId: editing.roomId,
            args: { action: 'room.event.edit', eventKey: editing.key, eventVersion: editing.eventVersion, ...args },
          })
        : await request('events.schedule', { args: { room, ...args } });
      if (result.status !== 'applied') {
        // A changed lineup needs a fresh look before the night can append to it.
        if (args.expectedQueueRevision !== undefined)
          void loadLineup()
            .then(renderLineup)
            .catch(() => {});
        throw new Error(result.message || 'The event could not be saved.');
      }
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
    draftLineup = [];
    preview = undefined;
    submission = undefined;
    showCover(undefined);
    cover.token = undefined;
    lineupGeneration++;
    lineupSearchGeneration++;
    lineupResultsQuery = '';
    suppressLineupFocusOpen = false;
    clearTimeout(lineupSearchTimer);
    showLineupResults([]);
    clearLineupArt();
    searchGeneration++;
    hostResultsQuery = '';
    clearTimeout(searchTimer);
    draftHosts = [];
    if (browseDialog.open) dialogs.close(browseDialog);
  });
  return { open };
}
export { mount };
