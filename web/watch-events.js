/* Watch-night scheduler shared by every entry point; no playback ownership. */
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomPopover from './watch-popover.js';
import { eventTime, formatter, wallTime, MAX_EVENT_MINUTES } from '../shared/event-time.mjs';

const NEW_ROOM = 'new';
// How much of a room's current lineup the preview lists before summarizing the rest.
const LINEUP_SHOWN = 6;
function mount({ request }) {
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
  const chips = [...dialog.querySelectorAll('.event-chip')],
    date = $('event-date'),
    time = $('event-time');
  const pills = [...dialog.querySelectorAll('.event-duration-pill')],
    runtimePill = $('event-duration-runtime'),
    endBadge = $('event-end-badge');
  const customRow = $('event-custom-duration-row'),
    customSelect = $('event-custom-duration');
  const discordRow = $('event-discord-row'),
    discord = $('event-discord');
  const discard = $('event-discard'),
    save = $('event-save');
  const fields = [roomSelect, title, description, zone, date, time, customSelect, discord];
  let generation = 0,
    busy = false,
    dirty = false,
    editing,
    originalStart,
    originalDuration,
    originalTimeOption,
    getDuration,
    changed,
    opener,
    // The movie or episode this night was scheduled from, seeded into its lineup.
    media,
    // The chosen existing room's lineup revision, which an append must match.
    preview,
    lineupGeneration = 0,
    // The request ID of the last submission, kept while its payload is unchanged so a retry
    // after a timeout or reconnect returns the night it already made.
    submission;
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
  customSelect.addEventListener('change', () => {
    customMinutes = Number(customSelect.value) || 90;
    updateEnd();
  });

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
  function render() {
    for (const field of fields) field.disabled = busy;
    roomSelect.disabled = busy || !!editing;
    save.disabled = discard.disabled = busy;
    form.setAttribute('aria-busy', String(busy));
  }
  function fillRooms(rooms, selected, selectedName) {
    // An event stays in its room; only a new one chooses.
    const options = editing ? [] : [option(NEW_ROOM, 'New room')];
    for (const room of rooms) if (!editing || room.id === selected) options.push(option(room.id, room.name));
    if (selected && !options.some(item => item.value === selected))
      options.push(option(selected, selectedName || 'This room'));
    roomSelect.replaceChildren(...options);
    roomSelect.value = selected || NEW_ROOM;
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
      badge.textContent = 'Adds';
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
      preview = { roomId: room, queueRevision: view.lineup.queueRevision };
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
    getDuration = currentDuration;
    changed = onChange;
    dirty = false;
    heading.textContent = event ? 'Edit event' : 'Schedule event';
    save.textContent = event ? 'Save' : 'Schedule';
    errorEl.textContent = '';
    fillRooms([], selected, event?.roomName || roomName);
    fillForm(event, suggested);
    lineupRow.hidden = true;
    discordRow.hidden = true;
    busy = true;
    render();
    dialogs.open(dialog);
    try {
      const [lobby, saved] = await Promise.all([
        request('events.list'),
        event ? { rooms: [] } : request('rooms.saved'),
      ]);
      if (ticket !== generation || !dialog.open) return;
      // Single-room mode always schedules into the shared room.
      roomRow.hidden = !!lobby.singleRoom;
      fillRooms(saved.rooms, selected, event?.roomName || roomName);
      discordRow.hidden = !lobby.discord?.configured;
      discord.checked = event ? !!event.discord : true;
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
    if (!editing || (!discordRow.hidden && discord.checked !== !!editing.discord))
      args.discord = !discordRow.hidden && discord.checked;
    if (!editing && media) {
      args.seed = [{ serverId: media.serverId, mediaId: media.mediaId }];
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
    lineupGeneration++;
  });
  return { open };
}
export { mount };
