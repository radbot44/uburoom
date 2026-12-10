/* Watch-night scheduler shared by every entry point; no playback ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomPopover from './watch-popover.js';
import { eventTime, formatter, wallTime, MAX_EVENT_MINUTES } from '../shared/event-time.mjs';

const NEW_ROOM = 'new';
// The neutral title a Mystery night suggests in place of the title it was scheduled from.
const MYSTERY_TITLE = 'Mystery night';
// Hosts a new room's draft can name (server/room-events.js).
const MAX_DRAFT_HOSTS = 10;
// How much of a room's current lineup the preview lists before summarizing the rest.
const LINEUP_SHOWN = 6;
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
  const roomRow = $('event-room-row'),
    roomSelect = $('event-room');
  const lineupRow = $('event-lineup'),
    lineupList = $('event-lineup-list'),
    lineupNote = $('event-lineup-note');
  const title = $('event-title'),
    titleCount = $('event-title-count'),
    description = $('event-description');
  const zoneToggle = $('event-zone-toggle'),
    zoneDisplay = $('event-zone-display'),
    zoneWrapper = $('event-zone-wrapper'),
    zone = $('event-zone');
  const chips = [...$('event-start-group').querySelectorAll('button')],
    date = $('event-date'),
    time = $('event-time');
  const pills = [...$('event-duration-group').querySelectorAll('button')],
    runtimePill = $('event-duration-runtime'),
    endBadge = $('event-end-badge');
  const customRow = $('event-custom-duration-row'),
    customSelect = $('event-custom-duration');
  const discordNote = $('event-discord-note'),
    discordNoteText = $('event-discord-note-text'),
    discordNoteAction = $('event-discord-note-action'),
    discordSection = $('event-discord-section'),
    discordDest = $('event-discord-dest'),
    cardRow = $('event-card-row'),
    cardChannel = $('event-card-channel'),
    discordStatus = $('event-discord-status');
  const roomOptions = $('event-room-options'),
    hostSearch = $('event-host-search'),
    hostResults = $('event-host-results'),
    hostStatus = $('event-host-status'),
    hostList = $('event-host-list'),
    guestsRow = $('event-guests-row'),
    allowGuests = $('event-allow-guests');
  const mystery = $('event-mystery'),
    mysteryWarning = $('event-mystery-warning');
  const coverRow = $('event-cover-row'),
    coverNote = $('event-cover-note'),
    coverLineup = $('event-cover-lineup'),
    coverOwn = $('event-cover-own'),
    coverOwnRow = $('event-cover-own-row'),
    coverUpload = $('event-cover-upload'),
    coverFile = $('event-cover-file'),
    coverPreview = $('event-cover-preview');
  const discard = $('event-discard'),
    save = $('event-save');
  const fields = [
    roomSelect,
    title,
    description,
    zone,
    date,
    time,
    customSelect,
    discordDest,
    cardChannel,
    mystery,
    hostSearch,
    allowGuests,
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
    getDuration,
    changed,
    opener,
    useStructuredDiscord = false,
    // The movie or episode this night was scheduled from, seeded into its lineup.
    media,
    // The chosen existing room's lineup revision, which an append must match.
    preview,
    // The title the night was suggested from, which Mystery swaps for a neutral one.
    suggestedTitle,
    // A new room's hosts: people found in the directory, saved with the night.
    draftHosts = [],
    searchTimer,
    searchGeneration = 0,
    lineupGeneration = 0,
    // The request ID of the last submission, kept while its payload is unchanged so a retry
    // after a timeout or reconnect returns the night it already made.
    submission;
  // The night's cover: its lineup's art, or an image uploaded here. An upload is sent as
  // soon as it is chosen; Schedule or Save names it by the token the server returns.
  const cover = { choice: 'lineup', original: 'lineup', token: undefined, uploading: false, url: undefined };
  const popover = (anchor, options) => uburoomPopover.show(anchor, options);
  let duration = 60,
    customMinutes = 90;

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
  title.addEventListener('input', () => {
    titleCount.textContent = title.value.length + ' / 100';
  });
  zoneToggle.addEventListener('click', () => {
    const expanded = zoneToggle.getAttribute('aria-expanded') === 'true';
    zoneToggle.setAttribute('aria-expanded', String(!expanded));
    zoneWrapper.hidden = expanded;
  });
  zone.addEventListener('change', () => {
    zoneDisplay.textContent = zoneLabel(zone.value);
    const selected = chips.find(chip => chip.getAttribute('aria-pressed') === 'true');
    if (selected) preset(selected.dataset.preset);
    else updateEnd();
  });
  for (const chip of chips)
    chip.addEventListener('click', () => {
      dirty = true;
      preset(chip.dataset.preset);
    });
  for (const field of [date, time])
    field.addEventListener('change', () => {
      pressChip(null);
      updateEnd();
    });
  for (const pill of pills)
    pill.addEventListener('click', () => {
      dirty = true;
      const value = pill.dataset.duration;
      setDuration(value === 'custom' || value === 'runtime' ? value : Number(value));
    });
  mystery.addEventListener('change', () => {
    dirty = true;
    if (mystery.checked && title.value === suggestedTitle) title.value = MYSTERY_TITLE;
    else if (!mystery.checked && title.value === MYSTERY_TITLE && suggestedTitle) title.value = suggestedTitle;
    titleCount.textContent = title.value.length + ' / 100';
    renderMystery();
  });
  $('event-mystery-new-room').addEventListener('click', () => {
    dirty = true;
    roomSelect.value = NEW_ROOM;
    void updateLineup();
  });
  hostSearch.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const query = hostSearch.value.trim();
    if (!query) return void showResults([]);
    searchTimer = setTimeout(() => void searchHosts(query), 250);
  });
  customSelect.addEventListener('change', () => {
    customMinutes = Number(customSelect.value) || 90;
    updateEnd();
  });
  // The night is posted in one channel: when it is scheduled, at showtime, or both.
  const cardWhen = $('event-card-when');
  const postPill = label =>
    uburoomControls.switchPill(document, {
      label,
      onChange: () => {
        dirty = true;
        render();
      },
    });
  const announcePill = postPill('When scheduled'),
    showtimePill = postPill('At showtime');
  cardWhen.replaceChildren(announcePill.element, showtimePill.element);
  const posting = () => announcePill.input.checked || showtimePill.input.checked;
  // Until someone picks a post channel, it follows the event's Discord server.
  let cardTouched = false,
    cardFollows = false,
    textTargets = [];
  cardChannel.addEventListener('change', () => {
    cardTouched = true;
  });
  function cardKey() {
    if (cardRow.hidden || !posting()) return '';
    return [cardChannel.value, announcePill.input.checked, showtimePill.input.checked].join('|');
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
  function zoneLabel(name) {
    try {
      const short = new Intl.DateTimeFormat('en-US', { timeZone: name, timeZoneName: 'short' })
        .formatToParts(new Date())
        .find(part => part.type === 'timeZoneName')?.value;
      return short ? name + ' (' + short + ')' : name;
    } catch {
      return name;
    }
  }
  function durationLabel(minutes) {
    const h = Math.floor(minutes / 60),
      m = minutes % 60;
    return h === 0 ? m + 'm' : m === 0 ? h + 'h' : h + 'h ' + m + 'm';
  }
  function videoMinutes() {
    const seconds = Number(media ? media.duration : getDuration?.());
    return Number.isFinite(seconds) && seconds > 60 ? Math.ceil(seconds / 60) : undefined;
  }
  // The video's runtime plus a quarter hour, when known and short enough for one night.
  function runtimeMinutes() {
    const video = videoMinutes();
    return video && video + 15 <= MAX_EVENT_MINUTES ? video + 15 : undefined;
  }
  function customOptions(selected = customMinutes) {
    const options = [30, 45, 75, 90, 105, 135, 150, 165, 210, 240],
      video = videoMinutes();
    if (video && !options.includes(video)) options.push(video);
    if (!options.includes(selected)) options.push(selected);
    customSelect.replaceChildren(
      ...options
        .sort((a, b) => a - b)
        .map(minutes => {
          const element = option(String(minutes), durationLabel(minutes));
          element.selected = minutes === selected;
          return element;
        }),
    );
  }
  function setDuration(value) {
    duration = value;
    for (const pill of pills) pill.setAttribute('aria-pressed', String(pill.dataset.duration === String(value)));
    customRow.hidden = value !== 'custom';
    if (value === 'custom') customOptions();
    updateEnd();
  }
  function pressChip(name) {
    for (const chip of chips) chip.setAttribute('aria-pressed', String(chip.dataset.preset === name));
  }
  function preset(name) {
    pressChip(name);
    const now = new Date(),
      format = formatter(zone.value);
    let target;
    if (name === 'next30') {
      // Advance real time through clock changes, then display a valid half-hour in the event zone.
      for (let minutes = 3; minutes <= 180; minutes++) {
        const candidate = wallTime(format, new Date(now.getTime() + minutes * 60000));
        if (!candidate.endsWith(':00') && !candidate.endsWith(':30')) continue;
        try {
          eventTime(candidate, zone.value);
          target = candidate;
          break;
        } catch {
          // A repeated wall time cannot be scheduled without choosing UTC.
        }
      }
    } else {
      const today = wallTime(format, now).slice(0, 10);
      const tonight = today + 'T20:00';
      const tomorrow = new Date(Date.parse(today + 'T00:00Z') + 86400000).toISOString().slice(0, 10);
      target =
        name === 'tomorrow8' || tonight <= wallTime(format, new Date(now.getTime() + 120000))
          ? tomorrow + 'T20:00'
          : tonight;
    }
    if (!target) return;
    [date.value, time.value] = target.split('T');
    updateEnd();
  }
  const startLocal = () => date.value + 'T' + time.value;
  const startKey = () => JSON.stringify([zone.value, startLocal()]);
  const durationMinutes = () =>
    duration === 'custom' ? Number(customSelect.value) || 90 : duration === 'runtime' ? runtimeMinutes() : duration;
  function updateEnd() {
    endBadge.textContent = '';
    if (!date.value || !time.value) return;
    const keepStart = editing && startKey() === originalStart;
    let end;
    try {
      const start = keepStart ? editing.start : eventTime(startLocal(), zone.value);
      end =
        keepStart && durationMinutes() === originalDuration
          ? new Date(editing.end)
          : new Date(Date.parse(start) + durationMinutes() * 60000);
    } catch (error) {
      endBadge.textContent = error.message;
      return;
    }
    const format = formatter(zone.value),
      now = new Date(),
      today = wallTime(format, now).slice(0, 10),
      tomorrow = new Date(Date.parse(today + 'T00:00Z') + 86400000).toISOString().slice(0, 10),
      [endDay, endTime] = wallTime(format, end).split('T'),
      [hours, minutes] = endTime.split(':').map(Number);
    const when =
      endDay === today
        ? 'today'
        : endDay === tomorrow
          ? 'tomorrow'
          : end.toLocaleDateString('en-US', { timeZone: zone.value, month: 'short', day: 'numeric' });
    const short = new Intl.DateTimeFormat('en-US', { timeZone: zone.value, timeZoneName: 'short' })
      .formatToParts(end)
      .find(part => part.type === 'timeZoneName')?.value;
    endBadge.textContent = 'Ends ' + when + ' at ' + clock(hours, minutes) + (short ? ' ' + short : '');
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
  // Own image shows its preview and the Upload button; choosing a segment never opens the picker.
  function renderCover() {
    const posting = useStructuredDiscord && !discordSection.hidden && !!discordDest.value;
    coverRow.hidden = !posting;
    coverLineup.setAttribute('aria-pressed', String(cover.choice === 'lineup'));
    coverOwn.setAttribute('aria-pressed', String(cover.choice === 'custom'));
    coverOwnRow.hidden = cover.choice !== 'custom';
    coverPreview.hidden = !cover.url;
    coverUpload.textContent = hasOwnCover() ? 'Change image' : 'Upload image';
    if (!cover.uploading)
      coverNote.textContent =
        cover.choice === 'lineup'
          ? 'The first title’s artwork, or the uburoom cover'
          : hasOwnCover()
            ? ''
            : 'JPEG, PNG or WebP, cropped to fit';
  }
  for (const [control, choice] of [
    [coverLineup, 'lineup'],
    [coverOwn, 'custom'],
  ])
    control.addEventListener('click', () => {
      if (cover.choice === choice || cover.uploading) return;
      cover.choice = choice;
      dirty = true;
      renderCover();
    });
  for (const group of ['event-start-group', 'event-duration-group', 'event-cover-group'])
    uburoomControls.segmented($(group));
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
      showCover(blob);
      dirty = true;
      coverNote.textContent = '';
    } catch (error) {
      if (ticket === generation) coverNote.textContent = error.message;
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
  });
  discordNoteAction.addEventListener('click', () => discordNoteRun?.());
  function render() {
    for (const field of fields) field.disabled = busy;
    coverLineup.disabled = coverOwn.disabled = coverUpload.disabled = busy || cover.uploading;
    roomSelect.disabled = busy || !!editing;
    cardChannel.disabled = busy || !posting();
    announcePill.update({ disabled: busy });
    showtimePill.update({ disabled: busy });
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
      discordSection.hidden = true;
      originalDiscordKey = '';
      originalCardKey = '';
      return;
    }
    discordSection.hidden = false;
    const destOptions = [option('', "Don't post to Discord")];
    let defaultDest = '';
    for (const item of ext) {
      const value = `external:${item.guildId}`;
      destOptions.push(option(value, `${item.guildName} · No voice channel` + outsideNote(item)));
      if (item.isDefault && !defaultDest) defaultDest = value;
    }
    for (const item of voice) {
      const value = `voice:${item.guildId}:${item.channelId}`;
      destOptions.push(option(value, `${item.guildName} · Voice: ${item.channelName}` + outsideNote(item)));
      if (item.isDefault && !defaultDest) defaultDest = value;
    }
    // Voice is the usual home for a night: its Activity link opens uburoom in that channel.
    if (!defaultDest && voice.length === 1) defaultDest = `voice:${voice[0].guildId}:${voice[0].channelId}`;
    const desiredDest = event ? discordValueFromEvent(event) : defaultDest;
    if (desiredDest && !destOptions.some(o => o.value === desiredDest)) {
      destOptions.push(option(desiredDest, 'Current Discord destination'));
    }
    discordDest.replaceChildren(...destOptions);
    discordDest.value = desiredDest;
    originalDiscordKey = desiredDest;

    const textOptions = text.map(item =>
      option(`${item.guildId}:${item.channelId}`, `${item.guildName} · #${item.channelName}` + outsideNote(item)),
    );
    const desiredCard = event ? cardValueFromTarget(event.cardTarget) : '';
    if (desiredCard && !textOptions.some(o => o.value === desiredCard)) {
      textOptions.push(option(desiredCard, 'Current post channel'));
    }
    textTargets = text;
    cardTouched = false;
    cardFollows = !desiredCard;
    if (textOptions.length) {
      cardRow.hidden = false;
      cardChannel.replaceChildren(...textOptions);
      if (desiredCard) cardChannel.value = desiredCard;
      else followCard();
      announcePill.update({ checked: !!event?.cardTarget?.announce });
      showtimePill.update({ checked: Boolean(event?.cardTarget && event.cardTarget.autoPublish !== false) });
      originalCardKey = cardKey();
    } else {
      cardRow.hidden = true;
      cardChannel.replaceChildren();
      announcePill.update({ checked: false });
      showtimePill.update({ checked: false });
      originalCardKey = '';
    }

    const pub = event?.discord;
    let statusText = '';
    if (pub) {
      if (pub.failed) statusText = 'Refused: ' + (pub.error || 'Discord refused the event.');
      else if (pub.ended) statusText = 'Discord event ended.';
      else if (pub.movePending)
        statusText = pub.dualExists
          ? 'Move pending — waiting to cancel previous Discord event.'
          : 'Moving Discord event…';
      else if (pub.pending) statusText = 'Pending sync to Discord…';
      else if (pub.confirmed)
        statusText =
          'Confirmed in Discord' + (Number.isInteger(pub.interested) ? ` · ${pub.interested} interested` : '');
    }
    discordStatus.textContent = statusText;
    discordStatus.hidden = !statusText;
  }
  let canCreateRooms = true,
    defaultRoomId;
  function fillRooms(rooms, selected, selectedName) {
    // An event stays in its room; only a new one chooses.
    const options = editing || !canCreateRooms ? [] : [option(NEW_ROOM, 'New room')];
    for (const room of rooms) if (!editing || room.id === selected) options.push(option(room.id, room.name));
    if (selected && !options.some(item => item.value === selected))
      options.push(option(selected, selectedName || 'This room'));
    roomSelect.replaceChildren(...options);
    // A night goes where people already are, when this person can put it there.
    roomSelect.value =
      selected || (options.some(item => item.value === defaultRoomId) ? defaultRoomId : options[0]?.value || '');
    return options.length;
  }
  function fillForm(event, suggested) {
    originalTimeOption?.remove();
    originalTimeOption = undefined;
    const name = event?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    if (!zones.includes(name)) {
      zone.append(option(name, name));
      zones.push(name);
    }
    zone.value = name;
    zoneDisplay.textContent = zoneLabel(name);
    zoneWrapper.hidden = true;
    zoneToggle.setAttribute('aria-expanded', 'false');
    title.value = event?.title || suggested || '';
    titleCount.textContent = title.value.length + ' / 100';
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
      pressChip(null);
      const minutes = Math.max(1, Math.round((Date.parse(event.end) - Date.parse(event.start)) / 60000));
      originalDuration = minutes;
      if ([60, 120, 180].includes(minutes)) setDuration(minutes);
      else {
        customMinutes = minutes;
        setDuration('custom');
      }
    } else {
      preset('next30');
      const video = videoMinutes();
      setDuration(
        runtimeMinutes() ? 'runtime' : !video || video <= 75 ? 60 : video <= 135 ? 120 : video <= 195 ? 180 : 120,
      );
    }
    const runtime = !event && runtimeMinutes();
    runtimePill.hidden = !runtime;
    if (runtime) runtimePill.title = 'Runtime ' + durationLabel(videoMinutes()) + ' + 15m = ' + durationLabel(runtime);
  }
  // Room options belong to a new room; an existing room changes in its own Settings.
  function renderRoomOptions() {
    roomOptions.hidden = !!editing || roomRow.hidden || roomSelect.value !== NEW_ROOM;
  }
  // A Mystery night on a room whose lineup guests can already see would keep no secret.
  function renderMystery() {
    mysteryWarning.hidden = !(
      mystery.checked &&
      !editing &&
      roomSelect.value !== NEW_ROOM &&
      preview?.roomId === roomSelect.value &&
      preview.visible
    );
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
          if (draftHosts.length >= MAX_DRAFT_HOSTS) {
            hostStatus.textContent = 'A room can start with up to ' + MAX_DRAFT_HOSTS + ' hosts.';
            return;
          }
          dirty = true;
          draftHosts.push(person);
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
      showResults(found.results);
      hostStatus.textContent = found.results.length ? '' : found.notices?.[0] || 'No one found.';
    } catch (error) {
      if (ticket === searchGeneration && dialog.open) hostStatus.textContent = error.message;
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
  function lineupEntry(item, adding) {
    const row = document.createElement('li');
    row.className = 'event-lineup-item' + (adding ? ' event-lineup-add' : '');
    const name = document.createElement('span');
    name.className = 'event-lineup-title';
    name.textContent = item.title;
    row.append(name);
    const subtitle = item.grandparentTitle || (item.type === 'episode' ? item.parentTitle : '');
    if (subtitle) {
      const detail = document.createElement('span');
      detail.className = 'hint';
      detail.textContent = subtitle;
      row.append(detail);
    }
    if (adding) {
      const badge = document.createElement('span');
      badge.className = 'event-lineup-badge';
      // A show or a season adds its episodes in order.
      badge.textContent = item.type === 'show' || item.type === 'season' ? 'Adds every episode' : 'Adds';
      row.append(badge);
    }
    return row;
  }
  function renderLineup(existing, adds, note) {
    const rows = existing.slice(0, LINEUP_SHOWN).map(item => lineupEntry(item, false));
    if (existing.length > LINEUP_SHOWN) {
      const more = document.createElement('li');
      more.className = 'event-lineup-more hint';
      more.textContent = '+' + (existing.length - LINEUP_SHOWN) + ' more';
      rows.push(more);
    }
    lineupList.replaceChildren(...rows, ...adds.map(item => lineupEntry(item, true)));
    lineupNote.textContent = note;
  }
  const mediaKey = item => item.serverId + ':' + item.mediaId;
  // Shows exactly what scheduling will add: the new room's lineup, or an existing room's queue
  // (which every night in that room shares) followed by what this night appends.
  async function updateLineup() {
    const ticket = ++lineupGeneration,
      room = roomSelect.value,
      adding = media ? [media] : [];
    preview = undefined;
    renderRoomOptions();
    renderMystery();
    if (editing) {
      lineupRow.hidden = true;
      return;
    }
    if (roomRow.hidden || room === NEW_ROOM) {
      lineupRow.hidden = !adding.length;
      renderLineup([], adding, roomRow.hidden ? 'Adds to the room’s queue' : 'In the new room');
      return;
    }
    lineupRow.hidden = false;
    renderLineup([], [], 'Loading…');
    try {
      const view = await request('room.staged', { roomId: room });
      if (ticket !== lineupGeneration || !dialog.open) return;
      // Guests already see this lineup unless the room's own Mystery hides it.
      preview = {
        roomId: room,
        queueRevision: view.lineup.queueRevision,
        visible: view.lineup.total > 0 && !view.mystery?.room,
      };
      renderMystery();
      const present = new Set(view.lineup.items.map(mediaKey));
      const adds = adding.filter(item => !present.has(mediaKey(item)));
      if (!view.lineup.items.length && !adds.length) {
        lineupRow.hidden = !adding.length;
        renderLineup([], [], '');
      } else
        renderLineup(
          view.lineup.items,
          adds,
          adding.length && !adds.length ? 'Already in the lineup' : 'Events in this room share its queue',
        );
    } catch (error) {
      if (ticket === lineupGeneration && dialog.open) renderLineup([], adding, error.message);
    }
  }
  roomSelect.addEventListener('change', () => void updateLineup());
  // Opens the scheduler. roomId preselects a room; event edits that event in its room.
  // media: a movie or episode ({serverId, mediaId, title, type, duration, ...}) to seed the lineup.
  async function open({
    roomId,
    roomName,
    event,
    title: suggested,
    duration: currentDuration,
    media: seed,
    onChange,
  } = {}) {
    if (busy || dialog.open) return;
    const ticket = ++generation;
    const selected = event ? event.roomId : roomId;
    opener = document.activeElement;
    editing = event;
    media = event ? undefined : seed;
    submission = undefined;
    if (media && !suggested)
      suggested =
        media.type === 'episode' && media.grandparentTitle ? media.grandparentTitle + ': ' + media.title : media.title;
    suggestedTitle = suggested;
    draftHosts = [];
    hostSearch.value = '';
    hostStatus.textContent = '';
    showResults([]);
    renderHosts();
    roomOptions.open = false;
    guestsRow.hidden = true;
    mystery.checked = !!event?.mystery;
    mysteryWarning.hidden = true;
    cover.choice = cover.original = event?.cover === 'custom' ? 'custom' : 'lineup';
    cover.token = undefined;
    cover.uploading = false;
    showCover(undefined);
    if (event?.cover === 'custom' && event.coverUrl)
      coverImage(event.coverUrl)
        .then(blob => {
          if (ticket === generation && !cover.token) {
            showCover(blob);
            renderCover();
          }
        })
        .catch(() => {});
    getDuration = currentDuration;
    changed = onChange;
    dirty = false;
    heading.textContent = event ? 'Edit event' : 'Schedule event';
    save.textContent = event ? 'Save' : 'Schedule';
    errorEl.textContent = '';
    fillRooms([], selected, event?.roomName || roomName);
    fillForm(event, suggested);
    lineupRow.hidden = true;
    discordNote.hidden = true;
    discordSection.hidden = true;
    useStructuredDiscord = false;
    busy = true;
    render();
    renderCover();
    dialogs.open(dialog);
    try {
      const [lobby, saved, targets] = await Promise.all([
        request('events.list'),
        event ? { rooms: [] } : request('rooms.saved'),
        request('discord.targets').catch(() => null),
      ]);
      if (ticket !== generation || !dialog.open) return;
      canCreateRooms = lobby.canCreateRooms !== false;
      defaultRoomId = lobby.defaultRoomId;
      const choices = fillRooms(saved.rooms, selected, event?.roomName || roomName);
      roomRow.hidden = !canCreateRooms && choices === 1;
      if (!choices) errorEl.textContent = 'Only a room’s hosts can schedule events in it.';
      fillDiscord(targets, lobby, event);
      renderCover();
      guestsRow.hidden = !lobby.draft?.canAllowGuests;
      allowGuests.checked = !!lobby.draft?.allowGuests;
      renderRoomOptions();
      if (!event && !lobby.canSchedule) errorEl.textContent = 'Scheduling events is limited on this server.';
      void updateLineup();
    } catch (error) {
      if (ticket === generation && dialog.open) errorEl.textContent = error.message;
    } finally {
      if (ticket === generation) {
        busy = false;
        render();
        const active = dialog.ownerDocument.activeElement;
        if (dialog.open && (!dialog.contains(active) || active === dialog || active === $('event-dismiss')))
          title.focus();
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
          ? { guildId, channelId, autoPublish: showtimePill.input.checked, announce: announcePill.input.checked }
          : null;
      if (!editing ? cardTarget : nextCardKey !== originalCardKey) args.cardTarget = cardTarget;
    }
    if (!editing || mystery.checked !== !!editing.mystery) args.mystery = mystery.checked;
    if (cover.uploading) {
      popover(save, { text: 'Wait for the cover to upload.', state: 'error' });
      return;
    }
    if (!coverRow.hidden && cover.choice === 'custom' && !hasOwnCover()) {
      popover(coverUpload, { text: 'Upload a cover image, or choose From lineup.', state: 'error' });
      return;
    }
    if (!coverRow.hidden && cover.choice === 'custom' && cover.token) args.cover = cover.token;
    else if (editing && cover.original === 'custom' && cover.choice === 'lineup') args.cover = 'lineup';
    if (!editing && !roomOptions.hidden) {
      if (draftHosts.length)
        args.hosts = draftHosts.map(person =>
          person.userId ? { userId: person.userId } : { provider: person.provider, subject: person.subject },
        );
      if (!guestsRow.hidden) args.allowGuests = allowGuests.checked;
    }
    if (!editing && media) {
      args.seed = [
        media.type === 'show' || media.type === 'season'
          ? { serverId: media.serverId, mediaId: media.mediaId, type: media.type }
          : { serverId: media.serverId, mediaId: media.mediaId },
      ];
      if (!roomRow.hidden && room !== NEW_ROOM) {
        if (preview?.roomId !== room) {
          popover(save, { text: 'Wait for the lineup to load.', state: 'error' });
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
        if (!editing && args.expectedQueueRevision !== undefined) void updateLineup();
        throw new Error(result.message || 'The event could not be saved.');
      }
      if (ticket !== generation) return;
      const anchor = opener;
      dirty = false;
      busy = false;
      uburoomPopover.dismiss();
      dialogs.close(dialog, 'saved');
      await changed?.(result);
      queueMicrotask(() => popover(anchor, { text: result.message, state: 'success' }));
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
    media = undefined;
    preview = undefined;
    submission = undefined;
    showCover(undefined);
    cover.token = undefined;
    lineupGeneration++;
    searchGeneration++;
    clearTimeout(searchTimer);
    draftHosts = [];
  });
  return { open };
}
export { mount };
