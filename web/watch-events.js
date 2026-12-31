/* Watch-night scheduler shared by every entry point; no playback ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { durationLabel, titleRuntime } from './watch/night-time.js';
import { syncPosterFill } from './watch-library-pictures.js';
import { eventTime, formatter, wallTime, MAX_EVENT_MINUTES } from '../shared/event-time.mjs';

const NEW_ROOM = 'new';
// The neutral title a Mystery night suggests in place of the title it was scheduled from.
const MYSTERY_TITLE = 'Mystery night';
// Hosts a new room's draft can name (server/room-events.js).
const MAX_DRAFT_HOSTS = 10;
// Titles a scheduler draft can stage at once (server/room-events.js).
const MAX_DRAFT_SEED = 20;
// How much of a room's current lineup the preview lists before summarizing the rest.
const LINEUP_SHOWN = 6;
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
  const roomSelect = $('event-room'),
    roomAudience = $('event-room-audience'),
    visibilityRow = $('event-visibility-row'),
    visibility = $('event-visibility');
  const lineupRow = $('event-lineup'),
    lineupPicker = $('event-lineup-picker'),
    lineupList = $('event-lineup-list'),
    lineupNote = $('event-lineup-note'),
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
  const discordCard = $('event-discord-card'),
    discordNote = $('event-discord-note'),
    discordNoteText = $('event-discord-note-text'),
    discordNoteAction = $('event-discord-note-action'),
    discordSection = $('event-discord-section'),
    discordDest = $('event-discord-dest'),
    cardRow = $('event-card-row'),
    cardChannel = $('event-card-channel'),
    discordStatus = $('event-discord-status');
  const roomOptions = $('event-room-options'),
    roomOptionsSummary = $('event-room-options-summary'),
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
    visibility,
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
    getDuration,
    changed,
    opener,
    useStructuredDiscord = false,
    // Titles staged in this scheduler draft to seed or append on save.
    draftLineup = [],
    // The chosen existing room's lineup preview and revision, which an append must match.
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
  let duration = 60,
    customMinutes = 90;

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
    const selectedIndex = chips.findIndex(chip => chip.getAttribute('aria-pressed') === 'true');
    updateStartPresets();
    if (selectedIndex >= 0) preset(chips[selectedIndex].dataset.preset);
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
    renderCover();
  });
  allowGuests.addEventListener('change', () => {
    dirty = true;
    renderRoomOptionsSummary();
  });
  $('event-mystery-new-room').addEventListener('click', () => {
    dirty = true;
    roomSelect.value = NEW_ROOM;
    void updateLineup();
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
  function videoMinutes() {
    if (draftLineup.length) {
      const total = draftLineup.reduce((sum, item) => {
        const seconds = Number(item.duration);
        return Number.isFinite(seconds) && seconds > 0 ? sum + seconds : sum;
      }, 0);
      return total > 60 ? Math.ceil(total / 60) : undefined;
    }
    const seconds = Number(getDuration?.());
    return Number.isFinite(seconds) && seconds > 60 ? Math.ceil(seconds / 60) : undefined;
  }
  // The video's runtime plus a quarter hour, when known and short enough for one night.
  function runtimeMinutes() {
    const video = videoMinutes();
    return video && video + 15 <= MAX_EVENT_MINUTES ? video + 15 : undefined;
  }
  function refreshRuntimePill() {
    const runtime = !editing && runtimeMinutes();
    runtimePill.hidden = !runtime;
    if (runtime) runtimePill.title = 'Runtime ' + durationLabel(videoMinutes()) + ' + 15m = ' + durationLabel(runtime);
    if (duration === 'runtime') {
      if (!runtime) setDuration(60);
      else updateEnd();
    }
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
  function eveningPresets(now, timeZone) {
    const format = formatter(timeZone);
    const today = wallTime(format, now).slice(0, 10);
    const cutoff = wallTime(format, new Date(now.getTime() + 120000));
    const dayAfter = days => new Date(Date.parse(today + 'T00:00Z') + days * 86400000);
    const tomorrow = dayAfter(1).toISOString().slice(0, 10);
    if (today + 'T20:00' > cutoff) {
      return [
        { id: 'tonight8', label: 'Tonight 8:00 PM', target: today + 'T20:00' },
        { id: 'tomorrow8', label: 'Tomorrow 8:00 PM', target: tomorrow + 'T20:00' },
      ];
    }
    if (today + 'T22:00' > cutoff) {
      return [
        { id: 'tonight10', label: 'Tonight 10:00 PM', target: today + 'T22:00' },
        { id: 'tomorrow8', label: 'Tomorrow 8:00 PM', target: tomorrow + 'T20:00' },
      ];
    }
    let weekend = dayAfter(2);
    for (let offset = 2; offset <= 8; offset++) {
      const candidate = dayAfter(offset);
      const day = candidate.getUTCDay();
      if (day === 0 || day === 6) {
        weekend = candidate;
        break;
      }
    }
    const weekday = weekend.getUTCDay() === 0 ? 'Sun' : 'Sat';
    return [
      { id: 'tomorrow8', label: 'Tomorrow 8:00 PM', target: tomorrow + 'T20:00' },
      { id: 'weekend8', label: weekday + ' 8:00 PM', target: weekend.toISOString().slice(0, 10) + 'T20:00' },
    ];
  }
  function updateStartPresets(now = new Date()) {
    const slots = eveningPresets(now, zone.value);
    for (let i = 0; i < slots.length; i++) {
      const chip = chips[i + 1];
      if (!chip) continue;
      chip.dataset.preset = slots[i].id;
      chip.textContent = slots[i].label;
    }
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
      target = eveningPresets(now, zone.value).find(slot => slot.id === name)?.target;
    }
    if (!target) return;
    [date.value, time.value] = target.split('T');
    updateEnd();
  }
  const startLocal = () => date.value + 'T' + time.value;
  const startKey = () => JSON.stringify([zone.value, startLocal()]);
  const durationMinutes = () =>
    duration === 'custom'
      ? Number(customSelect.value) || 90
      : duration === 'runtime'
        ? (runtimeMinutes() ?? 60)
        : duration;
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
          ? mystery.checked
            ? 'Uses the uburoom cover while Mystery night is on'
            : 'The first title’s artwork, or the uburoom cover'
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
    roomSelect.disabled = busy || !!editing || roomSelect.options.length < 2;
    lineupBrowse.disabled = busy;
    cardChannel.hidden = !posting();
    cardChannel.disabled = busy || !posting();
    announcePill.update({ disabled: busy });
    showtimePill.update({ disabled: busy });
    save.disabled = discard.disabled = busy;
    form.setAttribute('aria-busy', String(busy));
  }
  function syncDiscordCard() {
    discordCard.hidden = discordNote.hidden && discordSection.hidden;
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
    syncDiscordCard();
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
      syncDiscordCard();
      return;
    }
    discordSection.hidden = false;
    syncDiscordCard();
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
    const options = editing || !canCreateRooms ? [] : [option(NEW_ROOM, 'New room · Separate lineup')];
    for (const room of rooms) if (!editing || room.id === selected) options.push(option(room.id, room.name));
    if (selected && !options.some(item => item.value === selected))
      options.push(option(selected, selectedName || 'This room'));
    roomSelect.replaceChildren(...options);
    // Tools targets this room. A general plan starts apart from live playback when possible.
    const fallback = options.find(item => item.value === defaultRoomId) || options[0];
    roomSelect.value = selected || (canCreateRooms ? NEW_ROOM : fallback?.value || '');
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
    updateStartPresets();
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
      const video = videoMinutes();
      setDuration(
        runtimeMinutes() ? 'runtime' : !video || video <= 75 ? 60 : video <= 135 ? 120 : video <= 195 ? 180 : 120,
      );
      preset('next30');
    }
    const runtime = !event && runtimeMinutes();
    runtimePill.hidden = !runtime;
    if (runtime) runtimePill.title = 'Runtime ' + durationLabel(videoMinutes()) + ' + 15m = ' + durationLabel(runtime);
  }
  function renderRoomOptionsSummary() {
    const parts = [draftHosts.length ? draftHosts.length + 1 + ' hosts' : 'Just you'];
    if (!guestsRow.hidden) parts.push(allowGuests.checked ? 'Guests allowed' : 'Members only');
    roomOptionsSummary.textContent = '· ' + parts.join(' · ');
  }
  // Room options belong to a new room; an existing room changes in its own Settings.
  function renderRoomOptions() {
    const isNewRoom = !editing && roomSelect.value === NEW_ROOM;
    visibilityRow.hidden = roomOptions.hidden = !isNewRoom;
    roomAudience.hidden = true;
    roomAudience.textContent = '';
    renderRoomOptionsSummary();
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
    renderRoomOptionsSummary();
  }
  function normalizeLineupItem(item) {
    return {
      serverId: item.serverId,
      mediaId: item.mediaId || item.id,
      title: item.title,
      type: item.type,
      duration: item.duration,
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
  function lineupEntry(item, { adding = false, index = -1, totalAdded = 0 } = {}) {
    const row = document.createElement('li');
    row.className = 'event-lineup-item' + (adding ? ' event-lineup-add' : '');
    const copy = document.createElement('div');
    copy.className = 'event-lineup-copy';
    const name = document.createElement('span');
    name.className = 'event-lineup-title';
    const episode = item.type === 'episode';
    const series = episode && (item.showTitle || item.grandparentTitle);
    name.textContent = series || item.title;
    copy.append(name);
    const subtitle = episode
      ? [episodeNumber(item), series && item.title].filter(Boolean).join(' · ')
      : item.grandparentTitle;
    const identity = [name.textContent, subtitle].filter(Boolean).join(' · ');
    copy.title = identity;
    if (subtitle) {
      const detail = document.createElement('span');
      detail.className = 'hint';
      detail.textContent = subtitle;
      copy.append(detail);
    }
    row.append(copy);
    if (adding) {
      const badge = document.createElement('span');
      badge.className = 'event-lineup-badge';
      // A show or a season adds its episodes in order.
      badge.textContent = item.type === 'show' || item.type === 'season' ? 'Adds every episode' : 'Adds';
      row.append(badge);
      const actions = document.createElement('div');
      actions.className = 'event-lineup-actions';
      if (totalAdded > 1) {
        if (index > 0)
          actions.append(smallIconButton('Move ' + identity + ' up', 'arrow-up', () => moveLineup(item, -1)));
        if (index < totalAdded - 1)
          actions.append(smallIconButton('Move ' + identity + ' down', 'arrow-down', () => moveLineup(item, 1)));
      }
      actions.append(smallIconButton('Remove ' + identity, 'x', () => removeFromLineup(item)));
      row.append(actions);
    }
    return row;
  }
  function renderLineup(existing, adds, note) {
    const rows = existing.slice(0, LINEUP_SHOWN).map(item => lineupEntry(item));
    if (existing.length > LINEUP_SHOWN) {
      const more = document.createElement('li');
      more.className = 'event-lineup-more hint';
      more.textContent = '+' + (existing.length - LINEUP_SHOWN) + ' more';
      rows.push(more);
    }
    const addedRows = adds.map((item, index) => lineupEntry(item, { adding: true, index, totalAdded: adds.length }));
    lineupList.replaceChildren(...rows, ...addedRows);
    lineupNote.textContent = note;
  }
  function renderCurrentLineup() {
    const room = editing ? editing.roomId : roomSelect.value;
    if (!editing && room === NEW_ROOM) {
      renderLineup([], draftLineup, 'Playback waits for a host to open the room');
      return;
    }
    const existing = preview?.roomId === room ? preview.items : [];
    const present = new Set(existing.map(mediaKey));
    const adds = draftLineup.filter(item => !present.has(mediaKey(item)));
    const note =
      draftLineup.length && !adds.length
        ? 'Already in this room’s queue'
        : preview?.open
          ? 'Live queue · Skipping a title changes this lineup'
          : editing
            ? 'To reorder or remove, choose Manage lineup in the night’s menu'
            : 'Uses this room’s queue';
    renderLineup(existing, adds, note);
  }
  function addToLineup(raw) {
    const item = normalizeLineupItem(raw);
    if (!item.serverId || !item.mediaId) return;
    if (isPresent(item)) return;
    if (draftLineup.length >= MAX_DRAFT_SEED) {
      lineupStatus.textContent = 'You can stage up to ' + MAX_DRAFT_SEED + ' titles at once.';
      return;
    }
    dirty = true;
    draftLineup.push(item);
    lineupStatus.textContent = '';
    if (!editing && (!title.value.trim() || title.value === suggestedTitle)) {
      const next = suggestTitleFromItem(draftLineup[0]);
      if (next) {
        suggestedTitle = next;
        if (!mystery.checked) {
          title.value = next;
          titleCount.textContent = title.value.length + ' / 100';
        }
      }
    }
    renderCurrentLineup();
    refreshRuntimePill();
    updateBrowseCount();
    if (browseDialog.open) renderBrowseList();
  }
  function removeFromLineup(target) {
    const index = typeof target === 'number' ? target : draftLineup.indexOf(target);
    if (index < 0 || index >= draftLineup.length) return;
    dirty = true;
    draftLineup.splice(index, 1);
    renderCurrentLineup();
    refreshRuntimePill();
    updateBrowseCount();
    if (browseDialog.open) renderBrowseList();
  }
  function moveLineup(target, delta) {
    const index = typeof target === 'number' ? target : draftLineup.indexOf(target);
    const next = index + delta;
    if (index < 0 || next < 0 || index >= draftLineup.length || next >= draftLineup.length) return;
    dirty = true;
    [draftLineup[index], draftLineup[next]] = [draftLineup[next], draftLineup[index]];
    renderCurrentLineup();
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
    browseCount.textContent = n === 0 ? 'No titles staged' : n === 1 ? '1 title staged' : n + ' titles staged';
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
  // Shows exactly what scheduling will add: the new room's lineup, or an existing room's queue
  // (which every night in that room shares) followed by what this night appends.
  async function updateLineup({ preOpen = false } = {}) {
    const ticket = ++lineupGeneration,
      room = editing ? editing.roomId : roomSelect.value;
    preview = undefined;
    renderRoomOptions();
    renderMystery();
    if (!editing && (room === NEW_ROOM || !room)) {
      renderCurrentLineup();
      return;
    }
    if (!preOpen) renderLineup([], draftLineup, 'Loading…');
    try {
      const view = await request('room.staged', { roomId: room });
      if (ticket !== lineupGeneration || (!preOpen && !dialog.open)) return;
      // Guests already see this lineup unless the room's own Mystery hides it.
      preview = {
        roomId: room,
        queueRevision: view.lineup.queueRevision,
        open: view.room.open,
        visible: view.lineup.total > 0 && !view.mystery?.room,
        items: view.lineup.items,
      };
      roomAudience.textContent =
        (view.room.visibility === 'private' ? 'Private' : 'Public') +
        (view.room.guestsAllowed ? ' · Guests allowed' : ' · Members only');
      roomAudience.hidden = false;
      renderMystery();
      renderCurrentLineup();
    } catch (error) {
      if (ticket === lineupGeneration && (preOpen || dialog.open)) {
        renderLineup([], draftLineup, error.message);
      }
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
    draftLineup = !event && seed ? [normalizeLineupItem(seed)] : [];
    submission = undefined;
    if (draftLineup.length && !suggested) suggested = suggestTitleFromItem(draftLineup[0]);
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
    roomOptions.open = false;
    visibility.value = 'public';
    guestsRow.hidden = true;
    mystery.checked = !!event?.mystery;
    mysteryWarning.hidden = true;
    cover.choice = cover.original = event?.cover === 'custom' ? 'custom' : 'lineup';
    cover.token = undefined;
    cover.uploading = false;
    showCover(undefined);
    getDuration = currentDuration;
    changed = onChange;
    dirty = false;
    heading.textContent = event ? 'Edit event' : 'Schedule event';
    save.textContent = event ? 'Save' : 'Schedule';
    errorEl.textContent = '';
    fillRooms([], selected, event?.roomName || roomName);
    fillForm(event, suggested);
    lineupRow.hidden = false;
    renderCurrentLineup();
    discordNote.hidden = true;
    discordSection.hidden = true;
    syncDiscordCard();
    useStructuredDiscord = false;
    busy = true;
    render();
    renderCover();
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
      ]);
      if (ticket !== generation) return;
      if (existingCover && !cover.token) showCover(existingCover);
      canCreateRooms = lobby.canCreateRooms !== false;
      defaultRoomId = lobby.defaultRoomId;
      const choices = fillRooms([...saved.live, ...saved.rooms], selected, event?.roomName || roomName);
      if (!choices) errorEl.textContent = 'Only a room’s hosts can schedule events in it.';
      fillDiscord(targets, lobby, event);
      renderCover();
      guestsRow.hidden = !lobby.draft?.canAllowGuests;
      allowGuests.checked = !!lobby.draft?.allowGuests;
      renderRoomOptions();
      if (!event && !lobby.canSchedule) errorEl.textContent = 'Scheduling events is limited on this server.';
      await updateLineup({ preOpen: true });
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
      if (visibility.value === 'private') args.visibility = 'private';
      if (draftHosts.length)
        args.hosts = draftHosts.map(person =>
          person.userId ? { userId: person.userId } : { provider: person.provider, subject: person.subject },
        );
      if (!guestsRow.hidden) args.allowGuests = allowGuests.checked;
    }
    const targetRoom = editing ? editing.roomId : room;
    const present = existingKeys();
    const pendingSeed =
      editing || room !== NEW_ROOM ? draftLineup.filter(item => !present.has(mediaKey(item))) : draftLineup;
    if (pendingSeed.length) {
      args.seed = pendingSeed.map(item =>
        item.type === 'show' || item.type === 'season'
          ? { serverId: item.serverId, mediaId: item.mediaId, type: item.type }
          : { serverId: item.serverId, mediaId: item.mediaId },
      );
      if (editing || room !== NEW_ROOM) {
        if (preview?.roomId !== targetRoom) {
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
        if (args.expectedQueueRevision !== undefined) void updateLineup();
        throw new Error(result.message || 'The event could not be saved.');
      }
      if (ticket !== generation) return;
      const anchor = opener;
      const confirmation = [
        result.message.replace(/\.$/, ''),
        date.value,
        time.selectedOptions[0]?.text,
        zone.value,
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
