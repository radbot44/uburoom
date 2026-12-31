'use strict';
const { repositories } = require('./repositories');
const { randomUUID, createHash, randomBytes } = require('node:crypto');
const RoomPolicy = require('./room-policy');
const Engine = require('../shared/engine.mjs');
const { mediaIdentity } = require('../shared/room-protocol.mjs');
const { eventDetails } = require('./event-time');
const { retryDelay } = require('./discord-request');
const { DiscordEventSync, nightCode } = require('./discord-events');
const { fromNight } = require('./night-lineups');
const { EventCovers } = require('./event-covers');
const { currentSignal } = require('./operation');
const path = require('node:path');
const { Events, GuildScheduledEventStatus } = require('discord.js');

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const iso = at => new Date(at).toISOString();
const MAX_UPCOMING = 20;
// Titles the lobby names for a closed night.
const LINEUP_TITLES = 3;
const MAX_SEED = 20;
const LINEUP_PAGE = 51;
const MAX_DRAFT_HOSTS = 10;
const SNOWFLAKE = { discord: /^\d{17,20}$/, plex: /^\d{1,20}$/ };
const RECEIPT_MS = 24 * 3600000;
const SHOWTIME_EARLY_MS = 60 * 60000;
const MAX_BACKOFF_MS = 5 * 60000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENDED_STATUSES = [GuildScheduledEventStatus.Completed, GuildScheduledEventStatus.Canceled];

const destKey = discord =>
  discord
    ? [discord.kind || (discord.channelId ? 'voice' : 'external'), discord.guildId, discord.channelId || null]
    : null;
const version = ({ title, description, start, end, savedEnd, mystery, discord, cardTarget }) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        title,
        description,
        start,
        // What is stored, where a waiting night's end is worked out (waitingNight).
        end: savedEnd || end,
        mystery: !!mystery,
        dest: destKey(discord),
        // Which message announced the night is a record, not part of what was scheduled.
        cardTarget: cardTarget ? { ...cardTarget, announced: undefined } : null,
      }),
    )
    .digest('hex');
/** Which videos a night holds, in order: canceling it deletes them, so it names the lineup that was seen. */
const lineupVersion = entries =>
  createHash('sha256')
    .update(entries.map(entry => entry.id).join())
    .digest('hex');
const applied = message => ({ status: 'applied', message });
const refusal = (message, httpStatus, status = httpStatus === 403 ? 'forbidden' : 'failed') => ({
  status,
  message,
  httpStatus,
});

// Scheduled watch nights. Each belongs to one saved room, is seen by whoever can
// see that room, keeps the room from cleanup until it ends and leaves the lobby
// at its end time. Scheduling commits the room, its seeded lineup, the night and a
// request receipt in one transaction; posting to Discord follows that commit and
// mirrors the night. Changes run one at a time per room.
class RoomEvents {
  constructor(watch, registry) {
    this.watch = watch;
    this.hub = watch.hub;
    this.config = this.hub.config;
    this.registry = registry;
    this.db = registry.db;
    this.lanes = new Map();
    this.errors = new Map();
    this.cancelTimers = new Map();
    this.submissions = new Map();
    this.guildRefreshTimers = new Map();
    this.attachedClients = new WeakSet();
    this.discord = new DiscordEventSync(this);
    this.covers = new EventCovers(
      this.config.dataDirectory || (this.config.accountFile ? path.dirname(this.config.accountFile) : undefined),
    );
    this.timer = setInterval(() => {
      this.backgroundReconcile();
    }, 30000);
    this.timer.unref();
  }
  get store() {
    return this.watch.roomState.store;
  }
  get queue() {
    return this.watch.roomState.queue;
  }
  decode(row) {
    return (
      row && {
        ...row,
        mystery: row.mystery === 1,
        discord: row.discord ? JSON.parse(row.discord) : null,
        cardTarget: row.cardTarget ? JSON.parse(row.cardTarget) : null,
      }
    );
  }
  decodePub(row) {
    return (
      row && {
        ...row,
        intended: row.intended ? JSON.parse(row.intended) : null,
        confirmed: row.confirmed ? JSON.parse(row.confirmed) : null,
        previous: row.previous ? JSON.parse(row.previous) : null,
      }
    );
  }
  /**
   * What a night plays, in order: its own lineup until it starts, then its room's queue, which took
   * the lineup over.
   */
  lineupEntries(event) {
    // `adding` is what an edit still being posted will add.
    if (event.state !== 'active') return [...this.queue.nights.entries(event.id), ...(event.adding || [])];
    const current = this.queue.current(event.roomId);
    return [...(current ? [current] : []), ...this.queue.pending(event.roomId)];
  }
  /** Whether a night's time passed without it starting. It waits for its hosts to decide. */
  missed(event, now = Date.now()) {
    return event.state === 'scheduled' && Date.parse(event.end) <= now;
  }
  /** Whether a night still stands: coming up, on, or missed with videos left to play. */
  standing(event, now = Date.now()) {
    return !!event && this.forRoom(event.roomId, now).some(item => item.id === event.id);
  }
  get(key) {
    return this.decode(repositories(this.db).rooms.findRoomEventsById(key));
  }
  getPub(eventId) {
    return this.decodePub(repositories(this.db).rooms.findPublicationByEventId(eventId));
  }
  writePub(pub) {
    const repo = repositories(this.db).rooms;
    repo.upsertPublication(
      pub.id,
      'event',
      pub.roomId ?? null,
      pub.eventId ?? null,
      pub.actorId ?? null,
      pub.state,
      pub.remoteGuildId ?? null,
      pub.remoteId ?? null,
      pub.intended ? JSON.stringify(pub.intended) : null,
      pub.confirmed ? JSON.stringify(pub.confirmed) : null,
      pub.previous ? JSON.stringify(pub.previous) : null,
      pub.lastVersion ?? null,
      pub.coverKey ?? null,
      pub.pendingOp ?? null,
      pub.attempts || 0,
      pub.nextRetryAt || 0,
      pub.lastError ?? null,
      pub.updatedAt || Date.now(),
    );
  }
  async savePub(pub) {
    this.store.healthy();
    this.writePub(pub);
    await this.registry.flush();
  }
  async deletePub(id) {
    this.store.healthy();
    repositories(this.db).rooms.deletePublicationById(id);
    await this.registry.flush();
  }
  forRoom(roomId, now = Date.now()) {
    const rows = repositories(this.db).rooms.listRoomEventsByRoomIdEnd(roomId, iso(now));
    return this.withWaiting(rows, [this.watch.rooms.get(roomId)], now);
  }
  /** Stored nights, each that still waits in one of these rooms with the end it will really have. */
  withWaiting(rows, rooms, now) {
    const waiting = rooms.flatMap(room => this.waitingNight(room, now) || []);
    return rows
      .filter(row => !waiting.some(event => event.id === row.id))
      .map(row => this.decode(row))
      .concat(waiting);
  }
  /**
   * The night an open room is on that waits for its first video, or whose first video has just begun, when
   * the end stored for it is too soon. It has its whole length to run, so it still stands and still holds its
   * voice channel until that is written down (extend).
   */
  waitingNight(room, now = Date.now()) {
    const event = room?.nightWaits && this.get(room.nightWaits.key);
    if (event?.state !== 'active' || !this.waitingStart(event)) return undefined;
    const { started, length } = room.nightWaits,
      end = Date.parse(event.end);
    // One still waiting is left as planned until that time comes.
    if (started ? end >= started + length : end > now) return undefined;
    return { ...event, end: iso((started || now) + length), savedEnd: event.end };
  }
  /** Every night coming up or on, in every room. */
  nightsAhead(now = Date.now()) {
    const rows = repositories(this.db).rooms.listRoomEventsByEndState(iso(now));
    return this.withWaiting(rows, [...this.watch.rooms.values()], now);
  }
  upcoming(roomId, now = Date.now()) {
    return !!repositories(this.db).rooms.findRoomEventsByRoomIdEnd(roomId, iso(now));
  }
  write(event) {
    repositories(this.db).rooms.insertRoomEvents(
      event.id,
      event.roomId,
      event.creatorId,
      event.title,
      event.description,
      event.start,
      event.end,
      event.timeZone,
      event.state,
      event.createdAt,
      event.updatedAt,
      event.discord ? JSON.stringify(event.discord) : null,
      event.mystery ? 1 : 0,
      event.cardTarget ? JSON.stringify(event.cardTarget) : null,
      event.autoPublishActorId || null,
    );
  }
  async save(event) {
    this.store.healthy();
    this.write(event);
    await this.registry.flush();
  }
  async remove(key) {
    this.store.healthy();
    clearTimeout(this.cancelTimers.get(key));
    this.cancelTimers.delete(key);
    const roomId = this.get(key)?.roomId;
    repositories(this.db).rooms.deleteRoomEventsById(key);
    await this.registry.flush();
    // The room may have stayed only for this night, however it went.
    this.watch.roomState.settle?.(roomId);
    this.covers.remove(key);
  }
  touched(roomId) {
    const live = roomId && this.watch.rooms.get(roomId);
    if (live) {
      live.revision++;
      this.watch.changed?.(live, { lobby: true });
    } else this.watch.changed?.(undefined, { lobby: true });
    if (roomId) this.watch.stagedChanged?.(roomId);
  }
  lane(id, action) {
    const task = (this.lanes.get(id) || Promise.resolve()).catch(() => {}).then(action);
    this.lanes.set(id, task);
    task
      .finally(() => {
        if (this.lanes.get(id) === task) this.lanes.delete(id);
      })
      .catch(() => {});
    return task;
  }
  room(id) {
    try {
      return this.store.get(id);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  visible(record, actor) {
    if (actor.guestRoomId) return actor.guestRoomId === record.id;
    return this.hub.isAdmin(actor) || record.visibility === 'public' || RoomPolicy.admitted(record, actor.userId);
  }
  manager(record, actor) {
    if (actor.guestRoomId) return false;
    if (this.hub.isAdmin(actor)) return true;
    try {
      return RoomPolicy.assigned(record, this.store.account(actor.userId));
    } catch {
      return false;
    }
  }
  mayClosed(record, actor, capability) {
    if (this.manager(record, actor)) return true;
    const account = this.store.account(actor.userId);
    return RoomPolicy.allowed(actor.guestRoomId ? { ...record, guests: [account] } : record, account, capability);
  }
  draftOptions(actor) {
    try {
      const draft = { creatorId: this.store.account(actor.userId), hosts: [], guests: [] };
      return {
        canAllowGuests: !!this.hub.guestsEnabled() && !!this.hub.canAllowGuests(draft, actor),
        allowGuests: !!this.store.defaultAllowGuests,
      };
    } catch {
      return { canAllowGuests: false, allowGuests: false };
    }
  }
  canSchedule(actor) {
    return !actor.guestRoomId && !!this.hub.canScheduleEvents(actor);
  }
  safeError(error) {
    return this.watch.publications.safeError(error, 'event');
  }
  open(roomId) {
    const live = this.watch.rooms.get(roomId);
    return !!live && !live.frozen;
  }
  withinShowtimeWindow(event, now = Date.now()) {
    if (!event) return false;
    const start = Date.parse(event.start);
    const end = Date.parse(event.end);
    return now >= start - SHOWTIME_EARLY_MS && now < end;
  }
  publication(discord, pub) {
    if (!discord && !pub) return null;
    if (discord?.failed || pub?.state === 'failed')
      return {
        confirmed: false,
        failed: true,
        state: 'failed',
        error: discord?.error || pub?.lastError || 'Discord refused the post.',
      };
    const status = discord?.status ?? pub?.confirmed?.status;
    const ended = pub?.state === 'ended' || ENDED_STATUSES.includes(status);
    const movePending = pub?.state === 'move_pending' || !!discord?.movePending;
    const channelName = discord?.channelId
      ? this.discord.channelName(discord.guildId, discord.channelId) || discord.channelName
      : undefined;
    return {
      confirmed: !!(discord?.eventId || pub?.confirmed?.eventId),
      ...(movePending ? { movePending: true, dualExists: !!(pub?.previous?.eventId && pub?.confirmed?.eventId) } : {}),
      ...(ended ? { ended: true, state: 'ended' } : {}),
      ...(pub?.pendingOp && !ended && !movePending ? { pending: true } : {}),
      kind: discord?.kind || (discord?.channelId ? 'voice' : 'external'),
      guildId: discord?.guildId,
      ...(discord?.channelId ? { channelId: discord.channelId } : {}),
      ...(channelName ? { channelName } : {}),
      status,
      interested: discord?.interested ?? null,
      url: this.discord.url(discord),
      ...(pub?.lastError && (movePending || pub?.pendingOp) ? { error: pub.lastError } : {}),
    };
  }
  present(event, record, actor, now = Date.now()) {
    const manage = this.manager(record, actor);
    const pub = this.getPub(event.id);
    return {
      key: event.id,
      roomId: record.id,
      roomName: record.name,
      roomVisibility: record.visibility,
      roomSlug: record.slug,
      title: event.title,
      description: event.description,
      start: event.start,
      end: event.end,
      timeZone: event.timeZone,
      state: event.state,
      mystery: !!event.mystery,
      live: Date.parse(event.start) <= now,
      ...(this.missed(event, now) ? { missed: true } : {}),
      qualifiesShowtime: ['scheduled', 'active'].includes(event.state) && this.withinShowtimeWindow(event, now),
      active: this.open(record.id),
      canceling: event.state === 'canceling',
      canManage: manage,
      canEdit: manage && this.canSchedule(actor),
      eventVersion: version(event),
      ...(manage ? { lineupVersion: lineupVersion(this.queue.nights.entries(event.id)) } : {}),
      ...this.coverView(event),
      ...this.artView(event, record, actor),
      ...this.lineupView(event, record, actor),
      // Tagged with the night's code, so its preview shows this night.
      invite: manage ? this.discord.link(record, event.id, 'voice') : undefined,
      discord: this.publication(event.discord, pub),
      ...(manage && event.cardTarget ? { cardTarget: event.cardTarget } : {}),
    };
  }
  /** A room's nights still to come, as the bottom of its queue shows them: soonest first, missed ones too. */
  waiting(record, actor) {
    const mystery = this.watch.roomState.mystery,
      canManage = this.manager(record, actor),
      canEdit = canManage && this.canSchedule(actor);
    return this.forRoom(record.id)
      .filter(event => event.state === 'scheduled')
      .map(event => {
        const { count, seconds } = this.queue.nights.summary(event.id);
        return {
          key: event.id,
          title: event.title,
          start: event.start,
          end: event.end,
          eventVersion: version(event),
          count,
          runtime: Math.round(seconds / 60),
          canManage,
          canEdit,
          ...(mystery.active(record, event) ? { mystery: true, hidden: mystery.hides(record, actor, event) } : {}),
        };
      });
  }
  /** One night's lineup, a page at a time, for the bottom of its room's queue. */
  nightQueue(record, actor, eventKey, { offset, limit }) {
    const event = this.get(eventKey);
    if (!event || event.roomId !== record.id || !this.standing(event))
      throw fail('That watch night is no longer scheduled.', 404);
    if (![offset, limit].every(Number.isSafeInteger) || offset < 0 || limit < 1 || limit > 100)
      throw fail('Invalid queue page');
    const entries = event.state === 'scheduled' ? this.queue.nights.entries(event.id) : [];
    const mystery = this.watch.roomState.mystery;
    const page = { total: entries.length, queueRevision: record.queueRevision };
    if (mystery.hides(record, actor, event)) return { ...page, items: [], mystery: mystery.summary(entries) };
    return { ...page, items: entries.slice(offset, offset + limit) };
  }
  // A night with its own cover names it; otherwise the cover follows the lineup.
  coverView(event) {
    const cover = this.covers.get(event.id);
    return cover
      ? { cover: 'custom', coverUrl: '/api/watch/events/' + event.id + '/cover?v=' + cover.key.slice(7) }
      : { cover: 'lineup' };
  }
  // What the lobby says a night will play: how many titles and the first few. A Mystery keeps its titles,
  // and once a night is on, its open room says what it is playing instead.
  lineupView(event, record, actor) {
    if (event.state === 'active' && this.open(record.id)) return {};
    return this.lineup(event, this.watch.roomState.mystery.hides(record, actor, event));
  }
  lineup(event, hidden) {
    const entries = this.lineupEntries(event),
      total = entries.length;
    if (!total) return {};
    if (hidden) return { lineup: { total } };
    const titles = entries
      .slice(0, LINEUP_TITLES)
      .map(item => item.grandparentTitle || item.title)
      .filter((title, index, all) => title && all.indexOf(title) === index);
    return { lineup: { total, titles } };
  }
  // The lobby's artwork: the night's own cover, the uburoom mark while its lineup is a
  // Mystery to this person, or the lineup's first title.
  artView(event, record, actor) {
    if (this.covers.get(event.id)) return {};
    if (this.watch.roomState.mystery.hides(record, actor, event)) return { art: 'mystery' };
    return this.lineupArt(event);
  }
  lineupArt(event) {
    const [first] = this.lineupEntries(event);
    if (
      !first?.mediaId ||
      first.mediaId === 'demo' ||
      !/^[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_-]{1,64})?$/.test(first.mediaId)
    )
      return {};
    return { art: { item: first.mediaId, type: first.type || 'movie', server: first.serverId } };
  }
  // Queue edits can affect a closed room's saved title, a scheduled
  // lineup, or the first item's artwork even in an open room. Compare
  // these facts locally. Each recipient still gets a fresh, filtered view.
  queueLobbyStamp(id) {
    const nights = this.forRoom(id);
    const state = this.watch.roomState;
    const saved = !this.watch.rooms.has(id) && (state.isDefault(id) || state.recoveries.has(id));
    if (!nights.length && !saved) return;
    const bookmark = saved ? this.room(id)?.bookmark : undefined;
    return JSON.stringify([
      bookmark?.title,
      // Recovery listing eligibility depends on access to this exact title.
      saved && state.recoveries.has(id) && [bookmark?.serverId, bookmark?.mediaId],
      saved && state.mystery.currentUnrevealed(id),
      nights.map(event => [
        !(event.state === 'active' && this.open(id)) && this.lineup(event, false),
        !this.covers.get(event.id) && this.lineupArt(event),
      ]),
    ]);
  }
  /** The night a room's lounge shows: the one asked for, else the one on, coming up, or missed, in that order. */
  selected(roomId, eventKey, now = Date.now(), code) {
    const nights = this.forRoom(roomId, now).filter(event => ['scheduled', 'active'].includes(event.state));
    const linked = code && nights.find(event => nightCode(event.id) === code);
    if (linked) return linked;
    if (eventKey) return nights.find(event => event.id === eventKey) || null;
    return (
      nights.find(event => event.state === 'active') ||
      nights.find(event => !this.missed(event, now)) ||
      nights[0] ||
      null
    );
  }
  projection(actor, now = Date.now()) {
    const rooms = new Map(),
      events = [];
    for (const event of this.nightsAhead(now)) {
      if (!rooms.has(event.roomId)) rooms.set(event.roomId, this.room(event.roomId));
      const record = rooms.get(event.roomId);
      if (record && this.visible(record, actor)) events.push(this.present(event, record, actor, now));
    }
    return {
      events,
      canSchedule: this.canSchedule(actor),
      canCreateRooms: this.hub.canCreateRooms(actor),
      home: this.home(actor),
      draft: this.draftOptions(actor),
      discord: { configured: this.discord.configured(), available: this.discord.ready() },
      serverNow: now,
    };
  }
  // The room everyone shares, and whether this person can plan nights in it.
  home(actor) {
    const id = actor.guestRoomId ? undefined : this.watch.roomState.defaultId,
      record = id && this.store.get(id);
    if (!record) return undefined;
    return { id, name: record.name, canSchedule: this.manager(record, actor) && this.canSchedule(actor) };
  }
  async lobby(actor, current) {
    await this.watch.roomState.eligible(actor, current);
    const value = this.projection(actor);
    if (!(await current())) throw fail('Room access changed', 403);
    return value;
  }
  async targets(actor, current) {
    await this.watch.roomState.eligible(actor, current);
    if (!this.canSchedule(actor)) throw fail('Scheduling events is limited on this server.', 403);
    const value = await this.discord.targets(actor);
    if (!(await current())) throw fail('Room access changed', 403);
    return value;
  }
  /** `code` is a night's code from an invite link; one that is over falls back to the room's next night. */
  staged(id, actor, { eventKey, code } = {}) {
    const record = this.store.get(id);
    if (!this.visible(record, actor)) throw fail('Room unavailable or private', 403);
    const now = Date.now(),
      manage = this.manager(record, actor),
      open = this.open(id),
      night = this.selected(id, eventKey, now, code);
    if (eventKey && !night) throw fail('That watch night is no longer scheduled.', 404);
    // With no night to wait for, the room's own queue is what it would play.
    const entries = this.lineupEntries(night || { state: 'active', roomId: id });
    const lineup = entries.slice(0, LINEUP_PAGE).map(entry => ({
      id: entry.id,
      serverId: entry.serverId,
      mediaId: entry.mediaId,
      type: entry.type,
      title: entry.title,
      parentTitle: entry.parentTitle || null,
      grandparentTitle: entry.grandparentTitle || null,
      thumb: entry.thumb || null,
      duration: entry.duration,
      ...(entry.state === 'current'
        ? { current: true, position: entry.position || 0, revealedAt: entry.revealedAt || null }
        : {}),
    }));
    const mystery = this.watch.roomState.mystery,
      hidden = mystery.hides(record, actor, night),
      shown = hidden ? mystery.lineup(entries, lineup) : { items: lineup, mystery: null };
    const nights = manage
      ? this.forRoom(id, now)
          .filter(event => ['scheduled', 'active'].includes(event.state))
          .map(event => ({
            key: event.id,
            title: event.title,
            start: event.start,
            end: event.end,
            state: event.state,
            eventVersion: version(event),
            qualifiesShowtime: this.withinShowtimeWindow(event, now),
            mystery: !!event.mystery,
          }))
      : [];
    return {
      room: {
        id: record.id,
        name: record.name,
        slug: record.slug,
        visibility: record.visibility,
        guestsAllowed: !!(record.allowGuests && this.hub.guestsEnabled?.()),
        open,
      },
      night: night ? this.present(night, record, actor, now) : null,
      ...(code && night && nightCode(night.id) === code ? { linked: true } : {}),
      nights,
      lineup: {
        queueRevision: record.queueRevision,
        items: shown.items,
        total: entries.length,
        runtime: Math.round(entries.reduce((sum, entry) => sum + entry.duration, 0) / 60),
        mystery: shown.mystery,
      },
      mystery: { active: mystery.active(record, night), room: record.mystery, hidden },
      suggestions: this.watch.roomState.suggestions.views(id, this.store.account(actor.userId)),
      capabilities: {
        suggest: this.mayClosed(record, actor, 'suggestMedia'),
        curate: manage,
        stage: manage && !open,
        open: manage && !actor.guestRoomId,
        schedule: manage && this.canSchedule(actor),
      },
      serverNow: now,
    };
  }
  async summary(id, actor) {
    return this.lane(id, async () => {
      const record = this.store.get(id),
        canManage = this.manager(record, actor);
      const value = {
        configured: this.discord.configured(),
        canManage,
        canSchedule: canManage && this.canSchedule(actor),
        events: [],
      };
      if (!this.visible(record, actor)) return value;
      if (canManage && value.configured) {
        try {
          const targets = await this.discord.targets(actor);
          value.available = targets.available;
          const firstGuild = targets.external[0] || targets.voice[0];
          if (firstGuild) value.guildName = firstGuild.guildName;
        } catch (error) {
          value.available ??= false;
          value.error = this.safeError(error);
        }
      }
      if (canManage && this.discord.ready()) {
        try {
          await this.syncPosted(id, record, { finish: false });
        } catch (error) {
          value.error = this.safeError(error);
        }
      }
      if (this.errors.has(id) && !value.error) value.error = this.errors.get(id);
      value.events = this.forRoom(id).map(event => {
        const shown = this.present(event, record, actor),
          discord = event.discord;
        return {
          ...shown,
          cancel: shown.canceling,
          eventId: discord?.eventId,
          status: discord?.status,
          url: shown.discord?.url,
          statusName: shown.canceling
            ? 'Canceling…'
            : shown.discord?.movePending
              ? 'Move pending'
              : !discord
                ? 'Scheduled'
                : discord.failed
                  ? 'Not posted'
                  : discord.eventId
                    ? { 1: 'Scheduled', 2: 'Active', 3: 'Completed', 4: 'Canceled' }[discord.status] || 'Unavailable'
                    : 'Unconfirmed',
        };
      });
      return value;
    });
  }
  async check(id, actor, ticket, scheduling = true) {
    if (actor.watchCurrent && !(await actor.watchCurrent())) throw fail('Room access changed.', 403);
    if (this.stopped || this.watch.shuttingDown || !this.hub.current(ticket))
      throw fail('Event change timed out. Try again.', 409);
    const record = this.store.get(id);
    if (!this.manager(record, actor)) throw fail('Only room hosts can schedule or change events.', 403);
    if (scheduling && !this.canSchedule(actor)) throw fail('Scheduling events is limited on this server.', 403);
    return record;
  }
  async resolveEventTarget(actor, rawDiscord) {
    if (!rawDiscord) return null;
    if (rawDiscord === true) {
      const available = await this.discord.targets(actor);
      if (!available.available) throw fail('Discord is reconnecting. Try again shortly.');
      if (available.external.length === 1 && !available.voice.length)
        return { kind: 'external', guildId: available.external[0].guildId };
      const defaultVoice = available.voice.find(v => v.isDefault);
      if (defaultVoice && !available.external.length)
        return { kind: 'voice', guildId: defaultVoice.guildId, channelId: defaultVoice.channelId };
      throw fail('Choose a Discord destination for this watch night.', 400);
    }
    if (typeof rawDiscord === 'object') {
      const target = {
        kind: rawDiscord.kind,
        guildId: rawDiscord.guildId,
        ...(rawDiscord.kind === 'voice' ? { channelId: rawDiscord.channelId } : {}),
      };
      await this.discord.authorizeDestination(actor, target);
      return target;
    }
    throw fail('Choose a Discord event destination.', 400);
  }
  /** Starting a night early must not put two at once in one voice channel. */
  liveClash(event, actor) {
    const target = event.discord;
    if (!target?.channelId || target.failed) return;
    for (const other of this.nightsAhead()) {
      if (other.state !== 'active' || other.roomId === event.roomId) continue;
      if (other.discord?.channelId !== target.channelId || other.discord.failed) continue;
      const record = this.room(other.roomId);
      const name = record && actor && this.visible(record, actor) ? `“${other.title}”` : 'Another watch night';
      throw fail(name + ' is on in that voice channel now. Pick another channel, or start when it’s over.', 409);
    }
  }
  // One night per voice channel at a time: the channel's Activity invite cannot say which
  // room it means, so uburoom picks the room from the channel (resolveActivity).
  channelClash(target, { start, end, timeZone }, exceptId, actor) {
    if (target?.kind !== 'voice') return;
    const from = Date.parse(start),
      to = Date.parse(end);
    for (const other of this.nightsAhead()) {
      if (other.id === exceptId) continue;
      if (other.discord?.guildId !== target.guildId || other.discord?.channelId !== target.channelId) continue;
      if (other.discord.failed || !(Date.parse(other.start) < to && from < Date.parse(other.end))) continue;
      const record = this.room(other.roomId);
      if (!record || !this.visible(record, actor))
        throw fail('Another watch night already uses that voice channel then. Pick another channel or time.', 409);
      const zone = { timeZone: timeZone || other.timeZone };
      const day = new Intl.DateTimeFormat('en-US', { ...zone, weekday: 'short', month: 'short', day: 'numeric' });
      const clock = new Intl.DateTimeFormat('en-US', { ...zone, hour: 'numeric', minute: '2-digit' });
      throw fail(
        `“${other.title}” already uses that voice channel on ${day.format(new Date(other.start))}, ` +
          `${clock.format(new Date(other.start))}–${clock.format(new Date(other.end))}. Pick another channel or time.`,
        409,
      );
    }
  }
  // Where the night is posted: when it is scheduled (announce), at showtime (autoPublish), or both.
  async resolveCardTarget(actor, rawCard) {
    if (!rawCard) return null;
    const autoPublish = rawCard.autoPublish !== false,
      announce = rawCard.announce === true;
    if (!autoPublish && !announce) return null;
    await this.discord.authorizeDestination(actor, {
      kind: 'text',
      guildId: rawCard.guildId,
      channelId: rawCard.channelId,
    });
    return { guildId: rawCard.guildId, channelId: rawCard.channelId, autoPublish, announce };
  }
  // Posts a scheduled night's Discord event link once, in its post channel; Discord shows the event's
  // own card (time, cover, Interested). Runs in the room's lane. The message is recorded first, so a
  // retry after a lost answer cannot post twice; a refusal is logged and not tried again.
  async announce(eventId) {
    const event = this.get(eventId);
    const target = event?.cardTarget;
    if (!target?.announce || target.announced || !event.discord?.eventId || event.discord.failed) return;
    if (!['scheduled', 'active'].includes(event.state) || Date.parse(event.end) <= Date.now()) return;
    if (ENDED_STATUSES.includes(event.discord.status)) return;
    const record = this.room(event.roomId);
    if (!record) return;
    await this.save({ ...event, cardTarget: { ...target, announced: 'sending' } });
    let announced;
    try {
      announced = await this.watch.publications.announceNight(record, event);
    } catch (error) {
      // A refusal (permissions, membership) stays refused; a Discord outage is tried again later.
      if (!(error.status >= 400 && error.status < 500)) announced = undefined;
      else announced = 'refused';
      this.hub.logger?.warn?.(
        'Events',
        'Could not post watch night ' + event.id + ' when scheduled: ' + (error?.message || error),
      );
    }
    const latest = this.get(eventId);
    if (latest?.cardTarget) await this.save({ ...latest, cardTarget: { ...latest.cardTarget, announced } });
  }
  backoffMs(attempts, error) {
    const rate = retryDelay(error);
    if (rate) return Math.max(rate, 250) + 50;
    return Math.min(MAX_BACKOFF_MS, 5000 * 2 ** Math.min(attempts || 0, 6));
  }
  // Posts a committed night to Discord. A refusal leaves the night scheduled with its
  // publication marked failed; an uncertain outcome stays unconfirmed for backoff/Gateway repair.
  async post(event, record, actor, current) {
    const target = {
      kind: event.discord.kind || 'external',
      guildId: event.discord.guildId,
      ...(event.discord.channelId ? { channelId: event.discord.channelId } : {}),
    };
    const pubId = 'event:' + event.id;
    const actorId = actor ? this.store.account(actor.userId) : this.getPub(event.id)?.actorId || event.creatorId;
    const cover = await this.discord.fetchCover(record, event, actor);
    try {
      await this.discord.authorizeDestination(actor, target);
      if (current && !(await current())) throw fail('Event change timed out. Try again.', 409);
    } catch (error) {
      const movingPub = this.getPub(event.id);
      if (error.status >= 400 && error.status < 500) {
        if (movingPub?.previous?.eventId) await this.restorePrevious(event, actorId, movingPub.previous, error);
        const failed = { ...event, discord: { ...target, failed: true, error: this.safeError(error) } };
        await this.save(failed);
        await this.savePub({
          id: pubId,
          roomId: event.roomId,
          eventId: event.id,
          actorId,
          state: 'failed',
          remoteGuildId: target.guildId,
          intended: { ...target, title: event.title, start: event.start, end: event.end },
          pendingOp: null,
          lastError: this.safeError(error),
          updatedAt: Date.now(),
        });
        return 'failed';
      }
      this.errors.set(event.roomId, this.safeError(error));
      // A move keeps its old event (previous) until the new one is confirmed.
      await this.savePub({
        id: pubId,
        roomId: event.roomId,
        eventId: event.id,
        actorId,
        state: movingPub?.previous ? 'move_pending' : 'pending',
        remoteGuildId: target.guildId,
        remoteId: movingPub?.remoteId || null,
        confirmed: movingPub?.confirmed || null,
        previous: movingPub?.previous || null,
        intended: {
          ...target,
          title: event.title,
          description: event.description,
          start: event.start,
          end: event.end,
          invite: event.discord.invite,
        },
        pendingOp: movingPub?.previous ? 'move_create' : 'create',
        attempts: 1,
        nextRetryAt: Date.now() + this.backoffMs(0, error),
        lastError: this.safeError(error),
        updatedAt: Date.now(),
      });
      return 'pending';
    }
    const guild = await this.discord.fetchGuild(target.guildId);
    if (target.kind === 'voice') await this.discord.ensureActivityInvite(guild, target.channelId, current);
    const inviteUrl =
      target.kind === 'external' ? this.discord.invite(record, event.id) : this.discord.link(record, event.id, 'voice');
    const prepared = { ...event, discord: { ...target, invite: inviteUrl } };
    const description = await this.discord.composeDescription(record, prepared, { kind: target.kind, inviteUrl });
    const existingPub = this.getPub(event.id);
    await this.savePub({
      id: pubId,
      roomId: event.roomId,
      eventId: event.id,
      actorId,
      state: existingPub?.previous ? 'move_pending' : 'pending',
      remoteGuildId: target.guildId,
      remoteId: existingPub?.remoteId || null,
      intended: { ...target, title: event.title, description, start: event.start, end: event.end, invite: inviteUrl },
      confirmed: existingPub?.confirmed || null,
      previous: existingPub?.previous || null,
      pendingOp: existingPub?.previous ? 'move_create' : 'create',
      attempts: existingPub?.attempts || 0,
      nextRetryAt: 0,
      updatedAt: Date.now(),
    });
    try {
      const remote = await this.discord.create(guild, prepared, current, { description, image: cover.image });
      const merged = this.discord.merge(prepared, remote);
      await this.save(merged);
      const latestPub = this.getPub(event.id);
      const hasPrev = !!latestPub?.previous?.eventId;
      await this.savePub({
        id: pubId,
        roomId: event.roomId,
        eventId: event.id,
        actorId,
        state: hasPrev ? 'move_pending' : 'confirmed',
        remoteGuildId: guild.id,
        remoteId: remote.id,
        intended: { ...target, title: event.title, description, start: event.start, end: event.end, invite: inviteUrl },
        confirmed: {
          guildId: guild.id,
          channelId: remote.channelId || target.channelId,
          kind: target.kind,
          eventId: remote.id,
          status: remote.status,
          invite: inviteUrl,
          interested: remote.userCount ?? null,
        },
        previous: latestPub?.previous || null,
        lastVersion: version(merged),
        coverKey: cover.coverKey || null,
        pendingOp: hasPrev ? 'cleanup_previous' : null,
        attempts: 0,
        nextRetryAt: 0,
        lastError: null,
        updatedAt: Date.now(),
      });
      this.errors.delete(event.roomId);
      return 'posted';
    } catch (error) {
      if (error.status >= 400 && error.status < 500) {
        const latestPub = this.getPub(event.id);
        if (latestPub?.previous?.eventId) await this.restorePrevious(event, actorId, latestPub.previous, error);
        await this.save({
          ...event,
          discord: { ...target, failed: true, error: this.safeError(error) },
        });
        await this.savePub({
          id: pubId,
          roomId: event.roomId,
          eventId: event.id,
          actorId,
          state: 'failed',
          remoteGuildId: target.guildId,
          intended: { ...target, title: event.title, start: event.start, end: event.end },
          pendingOp: null,
          lastError: this.safeError(error),
          updatedAt: Date.now(),
        });
        return 'failed';
      }
      const latestPub = this.getPub(event.id);
      const attempts = (latestPub?.attempts || 0) + 1;
      await this.savePub({
        id: pubId,
        roomId: event.roomId,
        eventId: event.id,
        actorId,
        state: latestPub?.previous ? 'move_pending' : 'pending',
        remoteGuildId: target.guildId,
        remoteId: latestPub?.remoteId || null,
        intended: { ...target, title: event.title, description, start: event.start, end: event.end, invite: inviteUrl },
        confirmed: latestPub?.confirmed || null,
        previous: latestPub?.previous || null,
        pendingOp: latestPub?.previous ? 'move_create' : 'create',
        attempts,
        nextRetryAt: Date.now() + this.backoffMs(attempts - 1, error),
        lastError: this.safeError(error),
        updatedAt: Date.now(),
      });
      this.errors.set(event.roomId, this.safeError(error));
      return 'pending';
    }
  }
  // A refused move puts the night back on its old Discord event, which stays usable.
  async restorePrevious(event, actorId, previous, error) {
    await this.save({ ...event, discord: { ...previous } });
    await this.savePub({
      id: 'event:' + event.id,
      roomId: event.roomId,
      eventId: event.id,
      actorId,
      state: 'confirmed',
      remoteGuildId: previous.guildId,
      remoteId: previous.eventId,
      intended: previous,
      confirmed: previous,
      previous: null,
      pendingOp: null,
      lastError: null,
      updatedAt: Date.now(),
    });
    throw error;
  }
  async cleanupPreviousEvent(pub) {
    if (!pub?.previous?.eventId) return true;
    const prev = pub.previous;
    try {
      const prevGuild = await this.discord.fetchGuild(prev.guildId);
      await this.discord.cancel(prevGuild, prev, () => !this.stopped);
    } catch (error) {
      const attempts = (pub.attempts || 0) + 1;
      await this.savePub({
        ...pub,
        state: 'move_pending',
        pendingOp: 'cleanup_previous',
        attempts,
        nextRetryAt: Date.now() + this.backoffMs(attempts - 1, error),
        lastError: 'The previous Discord event could not be removed yet; retrying cleanup.',
        updatedAt: Date.now(),
      });
      return false;
    }
    await this.savePub({
      ...pub,
      state: ENDED_STATUSES.includes(pub.confirmed?.status) ? 'ended' : 'confirmed',
      previous: null,
      pendingOp: null,
      attempts: 0,
      nextRetryAt: 0,
      lastError: null,
      updatedAt: Date.now(),
    });
    return true;
  }
  async command(id, command, actor, ticket) {
    // Lets go of places held in the lineup for an edit (NightLineups.reserve).
    let release = () => {};
    let kept = false;
    return this.lane(id, async () => {
      const { action, args } = command,
        now = Date.now(),
        current = () =>
          this.check(
            id,
            actor,
            ticket,
            !['room.event.cancel', 'room.event.start', 'room.event.release'].includes(action),
          );
      let record = await current();
      if (action === 'room.event.create') throw fail('Schedule watch nights from the Schedule dialog.', 400);
      let event = this.get(args.eventKey);
      if (
        !this.standing(event, now) ||
        event.roomId !== id ||
        (event.state === 'canceling' && action !== 'room.event.cancel')
      )
        throw fail('Event unavailable. Refresh and try again.', 404);
      if (action === 'room.event.start') {
        return this.startInOpenRoom(id, event, args, current, actor);
      }
      // Asked of the night as it is stored, before a refused post is set aside below.
      if (version(event) !== args.eventVersion && event.state !== 'canceling')
        throw fail(
          action === 'room.event.cancel'
            ? 'This watch night changed. Check it, then cancel again.'
            : 'The event changed. Refresh and try again.',
          409,
        );
      if (action === 'room.event.release') {
        if (event.state !== 'scheduled') throw fail('This watch night has already started.', 409);
        ({ kept, event } = await this.releaseLineup(id, event));
      }
      const ending = action === 'room.event.cancel' || action === 'room.event.release';
      // Canceling takes only what its host saw. Asked again right before the night goes, with nothing
      // awaited in between: a lineup may change while Discord answers.
      const confirmed = () => {
        const stored = this.get(event.id);
        if (stored?.state === 'canceling') return;
        if (
          !stored ||
          version(stored) !== args.eventVersion ||
          lineupVersion(this.queue.nights.entries(event.id)) !== args.lineupVersion
        )
          throw fail('This watch night changed. Check it, then cancel again.', 409);
      };
      if (ending) confirmed();
      if (event.discord?.failed) event = { ...event, discord: null };
      const pub = this.getPub(event.id);
      if (event.discord && !event.discord.eventId && !ending)
        throw fail('The event could not be confirmed. Check Discord before changing it.', 409);
      if (ending) {
        // A post still unconfirmed may have reached Discord: the night goes now, and the
        // background repair finds its event (or a move's old one) and cancels it.
        if (!event.discord?.eventId && event.discord && (pub?.pendingOp || pub?.previous?.eventId)) {
          await current();
          confirmed();
          await this.detachAndRemove(event, { ...pub, nextRetryAt: 0 });
          this.touched(id);
          return applied('Event canceled.');
        }
        if (!event.discord?.eventId || !(this.config.botToken || this.hub.discord.client)) {
          await current();
          confirmed();
          await this.remove(event.id);
          await this.deletePub('event:' + event.id);
          this.touched(id);
          return applied('Event canceled.');
        }
        const guild = await this.discord.fetchGuild(event.discord.guildId).catch(() => null);
        await current();
        confirmed();
        event = { ...event, state: 'canceling', updatedAt: now };
        await this.save(event);
        const pubId = 'event:' + event.id;
        const cancelPub = {
          id: pubId,
          roomId: id,
          eventId: event.id,
          actorId: pub?.actorId || this.store.account(actor.userId),
          state: 'canceling',
          remoteGuildId: event.discord.guildId,
          remoteId: event.discord.eventId,
          confirmed: event.discord,
          previous: pub?.previous || null,
          pendingOp: 'cancel',
          attempts: 0,
          nextRetryAt: 0,
          updatedAt: now,
        };
        await this.savePub(cancelPub);
        try {
          if (!guild) throw fail('Discord is reconnecting. Try again shortly.');
          await this.finishCancel(event, guild, current);
          if (cancelPub.previous?.eventId) {
            const prevGuild = await this.discord.fetchGuild(cancelPub.previous.guildId).catch(() => null);
            if (prevGuild) await this.discord.cancel(prevGuild, cancelPub.previous).catch(() => {});
          }
          await this.deletePub(pubId);
        } catch (error) {
          const wait = retryDelay(error) || this.backoffMs(0, error);
          await this.savePub({
            ...cancelPub,
            attempts: 1,
            nextRetryAt: Date.now() + wait,
            lastError: this.safeError(error),
            updatedAt: Date.now(),
          });
          if (retryDelay(error)) this.retryCancellation(event.id, id, retryDelay(error));
          if (!guild || !this.discord.ready()) {
            await this.detachAndRemove(event, cancelPub);
            this.touched(id);
            return applied('Event canceled.');
          }
          return applied('Canceling event…');
        }
        this.errors.delete(id);
        this.touched(id);
        return applied('Event canceled.');
      }
      const editSeed = args.seed !== undefined ? this.parseSeed(args.seed) : [];
      let editExpectedQueueRevision;
      if (editSeed.length) {
        if (!Number.isSafeInteger(args.expectedQueueRevision) || args.expectedQueueRevision < 0)
          throw fail('Refresh the lineup and try again.');
        editExpectedQueueRevision = args.expectedQueueRevision;
      }
      let nextCardTarget =
        args.cardTarget === undefined ? event.cardTarget : await this.resolveCardTarget(actor, args.cardTarget);
      // The night stays announced in a channel it was already posted to.
      const announced = event.cardTarget?.announced;
      if (
        nextCardTarget &&
        announced &&
        nextCardTarget.guildId === event.cardTarget.guildId &&
        nextCardTarget.channelId === event.cardTarget.channelId
      )
        nextCardTarget = { ...nextCardTarget, announced };
      let requestedTarget;
      if (args.discord === undefined) {
        requestedTarget = event.discord
          ? {
              kind: event.discord.kind || (event.discord.channelId ? 'voice' : 'external'),
              guildId: event.discord.guildId,
              ...(event.discord.channelId ? { channelId: event.discord.channelId } : {}),
            }
          : null;
      } else {
        requestedTarget = await this.resolveEventTarget(actor, args.discord);
      }
      if (requestedTarget) await this.discord.authorizeDestination(actor, requestedTarget);
      if (event.discord?.eventId) {
        const oldGuild = await this.discord.fetchGuild(event.discord.guildId);
        const remote = await this.discord.remote(oldGuild, event.discord);
        event = this.discord.merge(event, remote);
        if (!this.discord.scheduled(remote)) throw fail('This event has already started. Open it in Discord.', 409);
        if (version(event) !== args.eventVersion) throw fail('The event changed. Refresh before editing it.', 409);
      }
      const planned = eventDetails(args, event);
      this.channelClash(requestedTarget, planned, event.id, actor);
      const editSeedItems = editSeed.length
        ? await this.resolveSeedItems({ ...actor, watchCurrent: current }, editSeed, id, event.id)
        : [];
      const nextCover =
        args.cover && args.cover !== 'lineup' ? this.covers.take(this.store.account(actor.userId), args.cover) : null;
      record = await current();
      let adding = [];
      if (editSeedItems.length) {
        if (this.watch.rooms.get(id)?.transition) throw fail('Wait for the current queue operation.', 409);
        this.queue.assertRevision(this.queue.room(id), editExpectedQueueRevision);
        adding = (event.state === 'active' ? this.queue : this.queue.nights)
          .planAppend(event.state === 'active' ? id : event.id, editSeedItems)
          .items.map(item => ({ ...item, roomId: id, eventId: event.id, state: 'planned' }));
        if (event.state !== 'active') release = this.queue.nights.reserve(event.id, adding.length);
      }
      const actorId = this.store.account(actor.userId);
      let next = {
        ...event,
        ...planned,
        cardTarget: nextCardTarget,
        autoPublishActorId: nextCardTarget ? actorId : null,
        updatedAt: now,
        // What Discord is told about before any of it is saved (commitEdit).
        ...(adding.length ? { adding } : {}),
        ...(args.cover === undefined ? {} : { cover: nextCover ? this.covers.describe(nextCover) : null }),
      };
      const commit = () => {
        release();
        return this.commitEdit(event, next, nextCover);
      };
      const oldKind = event.discord ? event.discord.kind || (event.discord.channelId ? 'voice' : 'external') : null;
      const newKind = requestedTarget ? requestedTarget.kind : null;
      const sameGuildSameKind =
        event.discord?.eventId &&
        requestedTarget &&
        oldKind === newKind &&
        event.discord.guildId === requestedTarget.guildId &&
        (newKind !== 'voice' || event.discord.channelId === requestedTarget.channelId);
      const sameGuildVoiceSwitch =
        event.discord?.eventId &&
        requestedTarget &&
        oldKind === 'voice' &&
        newKind === 'voice' &&
        event.discord.guildId === requestedTarget.guildId &&
        event.discord.channelId !== requestedTarget.channelId;

      if (event.discord?.eventId && !requestedTarget) {
        const oldGuild = await this.discord.fetchGuild(event.discord.guildId);
        await this.discord.cancel(oldGuild, event.discord, current);
        next.discord = null;
        await this.deletePub('event:' + event.id);
      } else if (event.discord?.eventId && (sameGuildSameKind || sameGuildVoiceSwitch)) {
        const guild = await this.discord.fetchGuild(requestedTarget.guildId);
        if (newKind === 'voice') await this.discord.ensureActivityInvite(guild, requestedTarget.channelId, current);
        const inviteUrl =
          newKind === 'external' ? this.discord.invite(record, event.id) : this.discord.link(record, event.id, newKind);
        const cover = await this.discord.fetchCover(record, next, actor, { previousCoverKey: pub?.coverKey });
        record = await current();
        await this.discord.authorizeDestination(actor, requestedTarget);
        const prepared = { ...next, discord: { ...event.discord, ...requestedTarget, invite: inviteUrl } };
        const description = await this.discord.composeDescription(record, prepared, { kind: newKind, inviteUrl });
        const remote = await this.discord.edit(guild, prepared, current, { description, image: cover.image });
        next = this.discord.merge(prepared, remote);
        await this.savePub({
          id: 'event:' + event.id,
          roomId: id,
          eventId: event.id,
          actorId,
          state: pub?.previous ? 'move_pending' : 'confirmed',
          remoteGuildId: guild.id,
          remoteId: remote.id,
          intended: {
            ...requestedTarget,
            title: next.title,
            description,
            start: next.start,
            end: next.end,
            invite: inviteUrl,
          },
          confirmed: {
            guildId: guild.id,
            channelId: remote.channelId || requestedTarget.channelId,
            kind: newKind,
            eventId: remote.id,
            status: remote.status,
            invite: inviteUrl,
            interested: remote.userCount ?? null,
          },
          previous: pub?.previous || null,
          lastVersion: version(next),
          coverKey: cover.coverKey || null,
          pendingOp: pub?.previous ? 'cleanup_previous' : null,
          attempts: 0,
          nextRetryAt: 0,
          lastError: null,
          updatedAt: Date.now(),
        });
      } else if (event.discord?.eventId && requestedTarget) {
        // Cross-guild or entity-type change: preserve previous identity, create replacement, then retire previous.
        const previousSnapshot = {
          guildId: event.discord.guildId,
          channelId: event.discord.channelId,
          kind: oldKind,
          eventId: event.discord.eventId,
          status: event.discord.status,
        };
        const pubId = 'event:' + event.id;
        next.discord = { ...requestedTarget, invite: this.discord.link(record, event.id, requestedTarget.kind) };
        await this.savePub({
          id: pubId,
          roomId: id,
          eventId: event.id,
          actorId,
          state: 'move_pending',
          remoteGuildId: requestedTarget.guildId,
          intended: next.discord,
          confirmed: previousSnapshot,
          previous: previousSnapshot,
          pendingOp: 'move_create',
          attempts: 0,
          nextRetryAt: 0,
          updatedAt: now,
        });
        await commit();
        const outcome = await this.post(next, record, actor, current);
        const updatedPub = this.getPub(event.id);
        if (outcome === 'posted' && updatedPub?.previous?.eventId) {
          await this.cleanupPreviousEvent(updatedPub);
        }
        this.touched(id);
        const finalPub = this.getPub(event.id);
        if (finalPub?.state === 'move_pending')
          return applied('Event moved; finishing removal of the previous Discord event.');
        return applied(outcome === 'pending' ? 'Event updated. Confirming the Discord move…' : 'Event updated.');
      } else if (requestedTarget) {
        next.discord = { ...requestedTarget, invite: this.discord.link(record, event.id, requestedTarget.kind) };
        await commit();
        const outcome = await this.post(next, record, actor, current);
        this.touched(id);
        if (outcome === 'failed') return applied('Event updated. Discord refused the post; try again from Edit.');
        return applied(outcome === 'pending' ? 'Event updated. Confirming the Discord post…' : 'Event updated.');
      }
      await commit();
      this.errors.delete(id);
      this.touched(id);
      return applied('Event updated.');
    })
      .then(async result => {
        // An edit can turn on the post when scheduled, or move it to another channel.
        if (command.action === 'room.event.release')
          return applied(kept ? 'Moved to the queue. The room is kept.' : 'Moved to the queue.');
        if (command.action === 'room.event.start') return this.playNight(id, result, command.args, actor, ticket);
        if (command.action === 'room.event.edit')
          await this.lane(id, () => this.announce(command.args.eventKey)).catch(() => {});
        return result;
      })
      .catch(error => {
        release();
        throw fail(this.safeError(error), error.status || 503);
      });
  }
  /**
   * Saves an edit as one change: the night, whether it is secret, its cover and the videos added to it. When
   * Discord has a copy to change, that comes first, so a refusal leaves everything as it was.
   */
  async commitEdit(event, next, cover) {
    const { adding = [] } = next;
    this.store.healthy();
    this.registry.transaction(() => {
      if (event.state !== 'active') this.queue.nights.appendWithin(next, adding);
      else {
        if (!!event.mystery !== !!next.mystery) this.queue.nights.setMystery(next);
        this.queue.appendWithin(
          event.roomId,
          adding.map(item => ({ ...item, provenance: fromNight(next) })),
        );
      }
      this.write(next);
    });
    if (cover) this.covers.save(event.id, cover);
    else if (next.cover === null) this.covers.remove(event.id);
    delete next.adding;
    delete next.cover;
    await this.registry.flush();
    if (adding.length || (event.state === 'active' && !!event.mystery !== !!next.mystery))
      await this.adoptQueue(event.roomId);
  }
  /** The live room takes up a queue changed from here, as it does a queue command's. */
  async adoptQueue(roomId, change) {
    const live = this.watch.rooms.get(roomId);
    if (!live || live.closed) return this.watch.stagedChanged?.(roomId);
    const restart = await this.watch.inRoom(
      live,
      () => {
        this.watch.roomState.apply(live, this.store.get(roomId));
        change?.(live);
        const again = this.watch.reconcileCountdown(live);
        live.revision++;
        this.watch.changed(live, { lobby: true });
        if (live.media) this.watch.prepareStreams(live);
        return again;
      },
      false,
    );
    if (restart) void this.watch.startAutoplayCountdown(live).catch(() => {});
  }
  /** Gives a night's videos to its room's queue, after what is already there. */
  async releaseLineup(roomId, event) {
    if (this.watch.rooms.get(roomId)?.transition) throw fail('Wait for the current queue operation.', 409);
    this.store.healthy();
    // A queue alone keeps no closed room, and its host has just asked to keep this one's.
    const kept = !this.watch.rooms.get(roomId) && !this.store.get(roomId).keepEmpty;
    // The night takes nothing more once its lineup has gone.
    const released = { ...event, state: 'canceling', updatedAt: Date.now() };
    this.registry.transaction(() => {
      this.queue.nights.releaseWithin(event, { first: false });
      this.write(released);
      if (kept) repositories(this.db).rooms.updateRoomsSetKeepEmptyById(1, this.store.now(), roomId);
    });
    await this.registry.flush();
    await this.adoptQueue(roomId);
    return { kept, event: released };
  }
  /** An open room stays with the night it was opened for until that night is over. */
  assertNoOtherNight(roomId, eventKey) {
    const live = this.watch.rooms.get(roomId);
    if (!live?.night || live.closed || live.frozen || live.night === eventKey) return;
    const existing = this.get(live.night);
    if (existing && ['scheduled', 'active'].includes(existing.state))
      throw fail('This room is already open for another watch night.', 409);
  }
  /**
   * A host starts a night in its open room: at any time, since only a host starts one. Its videos take the
   * front of the queue, and the night the room was on until now is over.
   */
  async startInOpenRoom(id, event, { eventVersion: expectedVersion, when, paused }, current, actor) {
    const live = this.watch.rooms.get(id);
    if (!live || live.closed || live.frozen) throw fail('Open the room before attaching a watch night.', 409);
    if (version(event) !== expectedVersion) throw fail('The event changed. Refresh before starting it.', 409);
    if (!['scheduled', 'active'].includes(event.state))
      throw fail('This watch night has already ended or been canceled.', 409);
    if (live.transition) throw fail('Wait for the current queue operation.', 409);
    if (!(await current())) throw fail('Room access changed.', 403);
    if (event.state !== 'active') this.liveClash(event, actor);
    const earlier = live.night && live.night !== event.id ? this.get(live.night) : null;
    if (earlier && ['scheduled', 'active'].includes(earlier.state)) {
      const done = await this.markCompleted(id, { eventKey: earlier.id });
      if (done) void this.lane(id, () => this.completeRemote(this.get(done.eventId), done)).catch(() => {});
    }
    const lineup = this.queue.nights.entries(event.id).map(entry => entry.id);
    // Behind a video that plays on, or with its first one held for Play, the night counts from that first one.
    const behind = !!live.media && when !== 'now',
      waits = lineup.length > 0 && (behind || (!live.media && !!paused));
    live.nightWaits = waits ? { key: event.id, length: this.nightLength(event), entries: lineup } : undefined;
    const delay = waits && behind ? Math.max(0, (live.media.duration || 0) - this.watch.position(live)) * 1000 : 0;
    await this.showtime(id, await this.markActive(id, event.id, { delay, hidden: !!earlier?.mystery, begins: true }));
    return { ...applied('Watch night started.'), lineup };
  }
  /**
   * Plays a night that just started, outside the room's lane: at once in an idle room or when its host said
   * so, and otherwise when the video that is on ends. A video it cuts short goes back in the queue, after
   * the night, where it was left. In an idle room, `paused` leaves the first video waiting for Play.
   */
  async playNight(id, { lineup, ...result }, { when, paused = false }, actor, ticket) {
    const live = this.watch.rooms.get(id);
    if (!lineup?.length || !live || live.closed || (live.media && when !== 'now')) return result;
    const played = await this.watch.changeQueueMedia(
      live,
      { action: 'queue.playEntry', args: { entryId: lineup[0] } },
      actor,
      ticket,
      live.media ? { forcePlay: true, requeueAfter: lineup.length - 1 } : { forcePlay: !paused, startPaused: paused },
    );
    return played?.status === 'applied'
      ? result
      : { ...result, playing: false, message: played?.message || result.message };
  }
  // Opening a room for a night. The night's own record changes in the room's lane, so a
  // background sync holding an older copy cannot write it back over the change.
  async activateForShowtime(roomId, eventKey, options = {}) {
    return this.showtime(roomId, await this.lane(roomId, () => this.markActive(roomId, eventKey, options)));
  }
  /** How long a night runs: as planned, or as long as its lineup. */
  nightLength(event) {
    return Math.max(
      Date.parse(event.end) - Date.parse(event.start),
      this.queue.nights.summary(event.id).seconds * 1000,
    );
  }
  /**
   * A night that waited for the video before it runs its whole length from its own first one, however long
   * that took. Called after every room change.
   */
  began(room) {
    const waits = room.nightWaits;
    if (!waits || waits.started || !room.media || room.state?.paused || room.startAt > this.watch.clock.now()) return;
    if (!waits.entries.includes(room.mediaEntryId)) return;
    // It holds its place (waitingNight) until its new end is saved; a failure is tried again on the next change.
    waits.started = Date.now();
    void this.lane(room.roomId, () => this.extend(waits)).then(
      () => {
        if (room.nightWaits === waits) room.nightWaits = undefined;
      },
      () => {
        waits.started = undefined;
      },
    );
  }
  async extend({ key, length, started }) {
    const event = this.get(key);
    if (event?.state !== 'active') return;
    const end = Math.max(Date.parse(event.end), (started || Date.now()) + length);
    await this.save({ ...event, end: iso(end), updatedAt: Date.now() });
    this.touched(event.roomId);
    // Discord's copy ends when the night now does (sync), at once or when Discord is back.
    this.inviteChanged(event.roomId);
  }
  /** What an open room's night still waits behind, while any of its videos are left to play. */
  waitingStart(event) {
    const live = this.watch.rooms.get(event.roomId),
      waits = live && !live.closed && !live.frozen && live.nightWaits;
    if (!waits || waits.key !== event.id) return undefined;
    if (waits.started) return waits;
    // One already up but not yet playing has not started the night either.
    const left = [this.queue.current(event.roomId), ...this.queue.pending(event.roomId)];
    return left.some(entry => entry && waits.entries.includes(entry.id)) ? waits : undefined;
  }
  async markActive(roomId, eventKey, { expectedVersion, delay = 0, hidden = false, begins = false, actor } = {}) {
    const event = this.get(eventKey);
    if (!event || event.roomId !== roomId) throw fail('That watch night does not belong to this room.', 404);
    if (!['scheduled', 'active'].includes(event.state)) throw fail('That watch night is no longer scheduled.', 409);
    if (expectedVersion && version(event) !== expectedVersion)
      throw fail('The watch night changed. Refresh before opening it.', 409);
    this.assertNoOtherNight(roomId, eventKey);
    if (event.state === 'active') return event;
    this.liveClash(event, actor);
    const now = Date.now();
    // A night its host starts (`begins`) is on from now for its whole length, early or late. Opening its
    // room ahead of time only opens the doors: it still runs to its planned end.
    const whole = now + delay + this.nightLength(event);
    const updated = {
      ...event,
      state: 'active',
      ...(begins && Date.parse(event.start) > now ? { start: iso(now) } : {}),
      end: iso(begins ? whole : Math.max(Date.parse(event.end), whole)),
      updatedAt: now,
    };
    this.store.healthy();
    this.registry.transaction(() => {
      this.queue.nights.releaseWithin(event, { hidden });
      this.write(updated);
    });
    await this.registry.flush();
    return updated;
  }
  async showtime(roomId, updated) {
    const live = this.watch.rooms.get(roomId);
    if (live && !live.closed) {
      await this.adoptQueue(roomId, room => {
        room.night = updated.id;
      });
      await this.watch.roomState.save(live).catch(() => {});
    }
    this.touched(roomId);
    // Background Discord activation and optional showtime room card; never block or fail local open.
    if (updated.discord?.eventId) {
      void this.lane(roomId, () => this.activateRemote(updated)).catch(error =>
        this.errors.set(roomId, this.safeError(error)),
      );
    }
    const record = this.room(roomId);
    if (record && updated.cardTarget?.autoPublish) {
      void this.watch.publications?.autoPublishForNight?.(record, updated).catch(() => {});
    }
    return updated;
  }
  async activateRemote(queued) {
    const event = this.get(queued.id);
    if (!event?.discord?.eventId) return;
    const pub = this.getPub(event.id);
    if (pub?.state === 'ended' || ENDED_STATUSES.includes(event.discord?.status)) return;
    const actor = pub?.actorId ? { userId: pub.actorId } : undefined;
    try {
      const target = {
        kind: event.discord.kind || 'external',
        guildId: event.discord.guildId,
        ...(event.discord.channelId ? { channelId: event.discord.channelId } : {}),
      };
      await this.discord.authorizeDestination(actor, target);
      const guild = await this.discord.fetchGuild(event.discord.guildId);
      const remote = await this.discord.activate(guild, event.discord, () => !this.stopped, { end: event.end });
      const merged = this.discord.merge(event, remote);
      await this.save(merged);
      const ended = ENDED_STATUSES.includes(remote.status);
      if (pub) {
        await this.savePub({
          ...pub,
          state: ended ? 'ended' : 'confirmed',
          confirmed: {
            ...pub.confirmed,
            status: remote.status,
            interested: remote.userCount ?? pub.confirmed?.interested,
          },
          pendingOp: null,
          attempts: 0,
          nextRetryAt: 0,
          lastError: null,
          updatedAt: Date.now(),
        });
      }
      this.touched(event.roomId);
    } catch (error) {
      if (error.code === 10070 || error.status === 404) {
        if (pub) await this.savePub({ ...pub, state: 'ended', pendingOp: null, updatedAt: Date.now() });
        return;
      }
      if (error.status >= 400 && error.status < 500) {
        if (pub) {
          await this.savePub({ ...pub, pendingOp: null, lastError: this.safeError(error), updatedAt: Date.now() });
        }
        this.errors.set(event.roomId, this.safeError(error));
        return;
      }
      if (pub) {
        const attempts = (pub.attempts || 0) + 1;
        await this.savePub({
          ...pub,
          pendingOp: 'activate',
          attempts,
          nextRetryAt: Date.now() + this.backoffMs(attempts - 1, error),
          lastError: this.safeError(error),
          updatedAt: Date.now(),
        });
      }
    }
  }
  async completeForClose(roomId, options = {}) {
    if (!options.eventKey) return;
    const done = await this.lane(roomId, () => this.markCompleted(roomId, options));
    if (done) void this.lane(roomId, () => this.completeRemote(this.get(done.eventId), done)).catch(() => {});
  }
  // Returns the publication to complete in Discord, if any.
  async markCompleted(roomId, { eventKey, eventVersion }) {
    const event = this.get(eventKey);
    if (!event || event.roomId !== roomId) throw fail('That watch night does not belong to this room.', 404);
    if (eventVersion && version(event) !== eventVersion)
      throw fail('The watch night changed. Refresh before closing.', 409);
    const now = Date.now();
    const completed = { ...event, state: 'completed', updatedAt: now };
    await this.save(completed);
    this.touched(roomId);
    const pub = this.getPub(event.id);
    if (event.discord?.eventId && pub?.state !== 'ended' && !ENDED_STATUSES.includes(event.discord.status)) {
      const nextPub = pub
        ? { ...pub, pendingOp: 'complete', attempts: 0, nextRetryAt: 0, updatedAt: now }
        : {
            id: 'event:' + event.id,
            roomId,
            eventId: event.id,
            actorId: event.creatorId,
            state: 'confirmed',
            remoteGuildId: event.discord.guildId,
            remoteId: event.discord.eventId,
            confirmed: event.discord,
            pendingOp: 'complete',
            attempts: 0,
            nextRetryAt: 0,
            updatedAt: now,
          };
      await this.savePub(nextPub);
      return nextPub;
    }
  }
  async completeRemote(event, pub) {
    if (!pub || pub.state === 'ended' || ENDED_STATUSES.includes(pub.confirmed?.status)) {
      if (pub && pub.pendingOp) await this.savePub({ ...pub, state: 'ended', pendingOp: null, updatedAt: Date.now() });
      return;
    }
    try {
      const guild = await this.discord.fetchGuild(pub.remoteGuildId || pub.confirmed?.guildId);
      const remote = await this.discord.complete(guild, pub.confirmed || event?.discord, () => !this.stopped);
      if (event) {
        const latest = this.get(event.id);
        if (latest) await this.save(this.discord.merge(latest, remote));
      }
      await this.savePub({
        ...pub,
        state: 'ended',
        confirmed: { ...pub.confirmed, status: remote.status },
        pendingOp: null,
        attempts: 0,
        nextRetryAt: 0,
        lastError: null,
        updatedAt: Date.now(),
      });
      if (event?.roomId) this.touched(event.roomId);
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.code !== 429) {
        await this.savePub({ ...pub, pendingOp: null, lastError: this.safeError(error), updatedAt: Date.now() });
        return;
      }
      const attempts = (pub.attempts || 0) + 1;
      await this.savePub({
        ...pub,
        pendingOp: 'complete',
        attempts,
        nextRetryAt: Date.now() + this.backoffMs(attempts - 1, error),
        lastError: this.safeError(error),
        updatedAt: Date.now(),
      });
    }
  }
  async resolveActivity(auth, current) {
    const loc = auth.identity?.activityLocation;
    if (!loc?.guildId || !loc?.channelId) return { action: 'lobby' };
    if (this.hub.access.raw()?.activityLocation?.(loc.subject, loc.guildId, loc.channelId) !== true)
      return { action: 'lobby' };
    await this.watch.roomState.eligible(auth.actor, current);
    const now = Date.now();
    const roomCache = new Map();
    const matches = [];
    for (const event of this.nightsAhead(now)) {
      if (!event?.discord || event.discord.guildId !== loc.guildId || event.discord.channelId !== loc.channelId)
        continue;
      if (!roomCache.has(event.roomId)) roomCache.set(event.roomId, this.room(event.roomId));
      const record = roomCache.get(event.roomId);
      if (!record || !this.visible(record, auth.actor)) continue;
      const liveRoom = this.watch.rooms.get(record.id);
      const isLiveAssociated = !!liveRoom && !liveRoom.closed && !liveRoom.frozen && liveRoom.night === event.id;
      const isQualifying = this.withinShowtimeWindow(event, now);
      if (!isLiveAssociated && !isQualifying) continue;
      matches.push({
        eventKey: event.id,
        eventVersion: version(event),
        roomId: record.id,
        roomName: record.name,
        title: event.title,
        start: event.start,
        open: !!liveRoom && !liveRoom.closed && !liveRoom.frozen,
        liveAssociated: isLiveAssociated,
      });
    }
    if (!matches.length) return { action: 'lobby' };
    const liveAssociated = matches.filter(m => m.liveAssociated);
    if (liveAssociated.length === 1) return { action: 'join', ...liveAssociated[0] };
    if (liveAssociated.length > 1) return { action: 'choose', choices: liveAssociated.slice(0, 10) };
    if (matches.length === 1) {
      const chosen = matches[0];
      return { action: chosen.open ? 'join' : 'lounge', ...chosen };
    }
    return { action: 'choose', choices: matches.slice(0, 10) };
  }
  scheduleInput(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('Choose a room.');
    if (typeof data.requestId !== 'string' || !UUID.test(data.requestId))
      throw fail('Reload uburoom and schedule again.');
    const event = Engine.validate({ action: 'room.event.create', args: data }).args;
    // A start that has passed since the first try is refused only once no night answers to this request.
    eventDetails(event, undefined, { anyStart: true });
    const room = data.room;
    if (room !== 'new' && (typeof room !== 'string' || !UUID.test(room))) throw fail('Choose a room.');
    const options = {};
    if (room === 'new') {
      if (data.roomName !== undefined) {
        if (
          typeof data.roomName !== 'string' ||
          !data.roomName.trim() ||
          data.roomName.trim().length > 100 ||
          /[\u0000-\u001f\u007f]/.test(data.roomName)
        )
          throw fail('Use a room name of 1–100 characters.');
        options.name = data.roomName.trim();
      }
      if (data.visibility !== undefined) {
        if (!['public', 'private'].includes(data.visibility)) throw fail('Choose who can see the room.');
        options.visibility = data.visibility;
      }
      if (data.allowGuests !== undefined) {
        if (typeof data.allowGuests !== 'boolean') throw fail('Choose whether the room allows guests.');
        options.allowGuests = data.allowGuests;
      }
    } else if (
      data.roomName !== undefined ||
      data.visibility !== undefined ||
      data.allowGuests !== undefined ||
      data.hosts !== undefined
    )
      throw fail('Change an existing room in its settings.');
    const rawHosts = data.hosts ?? [];
    if (!Array.isArray(rawHosts) || rawHosts.length > MAX_DRAFT_HOSTS)
      throw fail(`Choose up to ${MAX_DRAFT_HOSTS} hosts.`);
    const hosts = rawHosts.map(person => {
      if (person && typeof person.userId === 'string' && person.userId.length <= 100) return { userId: person.userId };
      if (person && SNOWFLAKE[person.provider]?.test(person.subject))
        return { provider: person.provider, subject: person.subject };
      throw fail('Search for the host again.');
    });
    const seed = this.parseSeed(data.seed ?? []);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ room, options, hosts, seed, event }))
      .digest('hex');
    return { requestId: data.requestId, room, options, hosts, seed, event, fingerprint };
  }
  async schedule(actor, data, current) {
    let input;
    try {
      input = this.scheduleInput(data);
    } catch (error) {
      return refusal(error.message, error.status || 400);
    }
    if (!this.canSchedule(actor)) return refusal('Scheduling events is limited on this server.', 403);
    let actorId;
    try {
      actorId = this.store.account(actor.userId);
    } catch (error) {
      return refusal(error.message, error.status || 403);
    }
    const key = actorId + ':' + input.requestId;
    if (!this.submissions.has(key)) {
      const run = this.submit(actor, actorId, input, current).catch(error =>
        refusal(error.status ? error.message : this.safeError(error), error.status || 503),
      );
      this.submissions.set(key, run);
      run.finally(() => this.submissions.delete(key)).catch(() => {});
    }
    return this.submissions.get(key);
  }
  parseSeed(raw) {
    if (!Array.isArray(raw) || raw.length > MAX_SEED) throw fail(`Choose up to ${MAX_SEED} titles for the lineup.`);
    return raw.map(ref => {
      if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw fail('Choose a movie or episode.');
      const mediaId = mediaIdentity(ref.mediaId)?.id;
      if (!mediaId || (mediaId === 'demo' && ref.serverId !== 'local-demo')) throw fail('Choose a movie or episode.');
      if (typeof ref.serverId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(ref.serverId))
        throw fail('Choose a movie or episode.');
      if (ref.type !== undefined) {
        if (!['show', 'season'].includes(ref.type) || mediaId === 'demo') throw fail('Choose a show or a season.');
        if (ref.includeSpecials !== undefined && typeof ref.includeSpecials !== 'boolean')
          throw fail('Choose whether to include specials.');
        return { serverId: ref.serverId, mediaId, type: ref.type, includeSpecials: !!ref.includeSpecials };
      }
      return { serverId: ref.serverId, mediaId };
    });
  }
  /** The videos chosen for a night's lineup, without the episodes already in it. */
  async resolveSeedItems(scope, seed, roomId, eventId) {
    const items = [];
    const selection = seed.some(ref => ref.type) ? this.queue.nights.selection(eventId) : undefined;
    for (const ref of seed) {
      const resolved = ref.type
        ? await this.episodes(scope, ref, selection)
        : [
            ref.mediaId === 'demo'
              ? this.demoItem()
              : await this.watch.resolvePlayableQueueItem(scope, ref, { verifyServer: true, roomId }),
          ];
      for (const item of resolved) {
        selection?.remember(item);
        items.push(item);
      }
    }
    return items;
  }
  async episodes(scope, ref, selection) {
    const serverId = await this.watch.roomState.identify({ id: ref.mediaId, serverId: ref.serverId });
    const provider = await this.hub.mediaFor(scope, serverId);
    const principal = provider.principal;
    const skipped = [];
    const found = await provider.queueItems({
      type: ref.type,
      id: ref.mediaId,
      includeSpecials: ref.includeSpecials,
      exclude: mediaId => {
        if (!selection.has(serverId, mediaId)) return false;
        skipped.push(mediaId);
        return true;
      },
    });
    // Scheduling accepts a duplicate-only selection but refuses an unavailable show.
    // Keep one playable duplicate so the normal revision and append checks still run.
    if (!found.length) {
      for (const mediaId of skipped) {
        currentSignal()?.throwIfAborted();
        try {
          found.push(await provider.playableItem(mediaId));
          break;
        } catch {
          currentSignal()?.throwIfAborted();
        }
      }
    }
    if ((await this.hub.mediaFor(scope, serverId)).principal !== principal) throw fail('Media access changed', 403);
    if (!found.length) throw fail('That ' + ref.type + ' has no episodes to add.', 409);
    return found.map(item => this.watch.queueItem(item, serverId));
  }
  demoItem() {
    const media = this.watch.demoMedia;
    if (!media) throw fail('The test video is unavailable.', 404);
    return {
      serverId: 'local-demo',
      mediaId: 'demo',
      type: 'movie',
      title: media.title || 'Test video',
      duration: media.duration,
    };
  }
  receipt(actorId, requestId) {
    return repositories(this.db).rooms.findReceipt(actorId, requestId, Date.now());
  }
  replay(row, input, actor) {
    if (row.fingerprint !== input.fingerprint)
      return refusal('This request was already used for a different watch night. Schedule again.', 409);
    const result = JSON.parse(row.result),
      record = this.room(result.roomId);
    if (record && !this.visible(record, actor)) return refusal('Room unavailable or private', 403);
    const event = record && this.get(result.eventId);
    if (!event || event.roomId !== record.id)
      return { ...refusal('This watch night was canceled.', 410, 'canceled'), roomId: result.roomId };
    return this.outcome(record, event, actor, result.appended, 'Event scheduled.');
  }
  outcome(record, event, actor, appended, message) {
    const shown = this.present(event, record, actor);
    return {
      status: 'applied',
      message,
      roomId: record.id,
      roomSlug: record.slug,
      eventKey: event.id,
      eventVersion: shown.eventVersion,
      appended,
      publication: shown.discord,
    };
  }
  async submit(actor, actorId, input, current) {
    const done = this.receipt(actorId, input.requestId);
    if (done) return this.replay(done, input, actor);
    eventDetails(input.event);
    const roomState = this.watch.roomState,
      scope = { ...actor, watchCurrent: current };
    await roomState.eligible(actor, current);
    let roomId = input.room === 'new' ? undefined : input.room;
    if (!roomId && !this.hub.canCreateRooms(actor)) return refusal('Room creation is limited on this server.', 403);
    const cover =
      input.event.cover && input.event.cover !== 'lineup' ? this.covers.take(actorId, input.event.cover) : null;
    const authorized = async () => {
      if (!(await current())) throw fail('Room access changed.', 403);
      if (this.stopped || this.watch.shuttingDown) throw fail('Event change timed out. Try again.', 409);
      if (!this.canSchedule(actor)) throw fail('Scheduling events is limited on this server.', 403);
      if (!roomId) return undefined;
      const record = this.store.get(roomId);
      if (!this.visible(record, actor) || !this.manager(record, actor))
        throw fail('Only room hosts can schedule or change events.', 403);
      return record;
    };
    await authorized();
    const items = await this.resolveSeedItems(scope, input.seed, roomId);
    const hosts = [];
    for (const person of input.hosts)
      hosts.push(
        person.userId
          ? person
          : { ...person, name: (await this.hub.directory.candidate(person.provider, person.subject)).name },
      );
    await authorized();
    const discordTarget = await this.resolveEventTarget(actor, input.event.discord);
    const cardTarget = await this.resolveCardTarget(actor, input.event.cardTarget);
    if (discordTarget) {
      if (
        roomId &&
        this.forRoom(roomId).some(event => event.discord && !event.discord.eventId && !event.discord.failed)
      )
        throw fail('A previous event could not be confirmed. Check Discord before scheduling another.', 409);
    }
    const write = async () => {
      const record = await authorized();
      const planned = eventDetails(input.event);
      this.channelClash(discordTarget, planned, null, actor);
      this.queue.nights.planAppend(undefined, items);
      if (record && this.watch.rooms.get(record.id)?.transition)
        throw fail('Wait for the current queue operation.', 409);
      const at = Date.now();
      let committed;
      this.store.healthy();
      this.registry.transaction(() => {
        const existing = this.receipt(actorId, input.requestId);
        if (existing) {
          committed = { replay: existing };
          return;
        }
        const id = record
          ? record.id
          : this.store.insert(actorId, { name: planned.title, isCustom: true, ...input.options });
        if (!record) {
          const draft = this.store.get(id);
          if (draft.allowGuests && !this.hub.canAllowGuests(draft, actor))
            throw fail('You can’t let guests into rooms on this server.', 403);
          for (const person of hosts)
            if (person.userId) this.store.addHostWithin(draft, person.userId);
            else this.store.addPendingHostWithin(draft, person, actorId, at);
        }
        if (record && this.forRoom(id, at).length >= MAX_UPCOMING)
          throw fail(`A room can have at most ${MAX_UPCOMING} upcoming events.`, 409);
        const saved = this.store.get(id);
        const eventId = randomUUID();
        const event = {
          id: eventId,
          roomId: id,
          creatorId: actorId,
          ...planned,
          state: 'scheduled',
          createdAt: at,
          updatedAt: at,
          discord: discordTarget
            ? {
                ...discordTarget,
                invite:
                  discordTarget.kind === 'external'
                    ? this.discord.invite(saved, eventId)
                    : this.discord.link(saved, eventId, 'voice'),
              }
            : null,
          cardTarget,
          autoPublishActorId: cardTarget ? actorId : null,
        };
        this.write(event);
        const appended = this.queue.nights.appendWithin(event, items, { at }).length;
        repositories(this.db).rooms.insertReceipt(
          actorId,
          input.requestId,
          'events.schedule',
          input.fingerprint,
          JSON.stringify({ roomId: id, eventId: event.id, appended }),
          at,
          at + RECEIPT_MS,
        );
        committed = { record: saved, event, appended };
      });
      await this.registry.flush();
      if (cover && committed.event) this.covers.save(committed.event.id, cover);
      return committed;
    };
    let committed;
    if (!roomId) committed = await write();
    else if (this.watch.rooms.get(roomId)) {
      committed = await this.lane(roomId, write);
      const live = this.watch.rooms.get(roomId);
      if (live && committed.record) await this.adoptQueue(roomId);
    } else
      // The closed room's lock, then its night lane: the order deleting a room takes them in.
      committed = await roomState.withClosedLock(roomId, () =>
        this.lane(roomId, () => {
          if (this.watch.rooms.get(roomId) || roomState.opening.has(roomId))
            throw fail('The room opened. Try again.', 409);
          return write();
        }),
      );
    if (committed.replay) return this.replay(committed.replay, input, actor);
    const { record, appended } = committed;
    let event = committed.event,
      message = 'Event scheduled.';
    this.touched(record.id);
    if (discordTarget) {
      const outcome = await this.lane(record.id, async () => {
        const posted = await this.post(event, record, actor);
        if (posted === 'posted') await this.announce(event.id);
        return posted;
      });
      event = this.get(event.id) || event;
      message =
        outcome === 'posted'
          ? 'Event scheduled and posted to Discord.'
          : outcome === 'failed'
            ? 'Event scheduled. Discord refused the post; try again from Edit.'
            : 'Event scheduled. Confirming the Discord post…';
      this.touched(record.id);
    }
    return this.outcome(record, event, actor, appended, message);
  }
  async finishCancel(event, guild, current) {
    await this.discord.cancel(guild, event.discord, current);
    await this.remove(event.id);
  }
  retryCancellation(key, id, wait) {
    clearTimeout(this.cancelTimers.get(key));
    const timer = setTimeout(
      () => {
        this.cancelTimers.delete(key);
        if (this.stopped) return;
        void this.lane(id, async () => {
          const event = this.get(key);
          if (event?.state === 'canceling') {
            await this.finishCancel(event, await this.discord.fetchGuild(event.discord.guildId));
            await this.deletePub('event:' + key);
            this.touched(id);
          }
        }).catch(error => {
          if (retryDelay(error)) this.retryCancellation(key, id, retryDelay(error));
          else this.errors.set(id, this.safeError(error));
        });
      },
      Math.max(wait, 1000) + 50,
    );
    timer.unref();
    this.cancelTimers.set(key, timer);
  }
  /** A night missed with videos left stays for its hosts; Discord's copy of it is over. */
  async detachMissed(event, pub) {
    if (!pub?.remoteId && !pub?.pendingOp) {
      await this.save({ ...event, discord: null });
      await this.deletePub('event:' + event.id);
    } else await this.detachAndRemove(event, { ...pub, nextRetryAt: 0 }, { keep: true });
  }
  async detachAndRemove(event, pub, { keep = false } = {}) {
    const detachedId = 'deleted-event:' + event.id + ':' + randomBytes(4).toString('hex');
    const base = pub || {
      remoteGuildId: event.discord.guildId,
      remoteId: event.discord.eventId,
      confirmed: event.discord,
      intended: event.discord,
    };
    const record = {
      ...base,
      intended: {
        ...(base.intended || event.discord),
        night: nightCode(event.id),
        ...(event.state === 'active' ? { over: event.end } : {}),
      },
    };
    this.store.healthy();
    this.registry.transaction(() => {
      if (pub?.id) repositories(this.db).rooms.deletePublicationById(pub.id);
      this.writePub({
        ...record,
        id: detachedId,
        roomId: null,
        eventId: null,
        state: 'canceling',
        pendingOp: record.remoteId ? 'cancel' : 'reconcile_end',
        attempts: record.attempts || 0,
        nextRetryAt: record.nextRetryAt || 0,
        updatedAt: Date.now(),
      });
      if (keep) this.write({ ...event, discord: null });
      else repositories(this.db).rooms.deleteRoomEventsById(event.id);
    });
    await this.registry.flush();
    if (!keep) this.watch.roomState.settle?.(event.roomId);
  }
  // Ends extra copies of a night that a create retried after a lost reply made.
  async dropDuplicates(guild, duplicates = []) {
    for (const copy of duplicates) {
      await this.discord
        .cancel(guild, { eventId: copy.id }, () => !this.stopped)
        .catch(error =>
          this.hub.logger?.warn?.(
            'Events',
            'Could not remove duplicate Discord event ' + copy.id + ': ' + (error?.message || error),
          ),
        );
    }
  }
  async sync(id, record, guild, { finish = true, coalesce = false } = {}) {
    const linked = this.forRoom(id).filter(event => event.discord?.guildId === guild.id && !event.discord.failed);
    if (!linked.length) return;
    const remotes = await this.discord.list(guild, { coalesce });
    for (const event of linked) {
      const pub = this.getPub(event.id);
      const kind = event.discord.kind || (event.discord.channelId ? 'voice' : 'external');
      const invite = this.discord.link(record, event.id, kind);
      if (!event.discord.eventId) {
        const expectedDesc =
          pub?.intended?.description ??
          (await this.discord.composeDescription(record, event, { kind, inviteUrl: invite }));
        const { match: found, duplicates } = this.discord.matchOutcome(remotes, event, {
          description: expectedDesc,
          inviteUrl: event.discord.invite || invite,
        });
        await this.dropDuplicates(guild, duplicates);
        if (found) {
          const merged = this.discord.merge(event, found);
          await this.save(merged);
          const hasPrev = !!pub?.previous?.eventId;
          await this.savePub({
            ...(pub || { id: 'event:' + event.id, roomId: id, eventId: event.id, actorId: event.creatorId }),
            state: hasPrev ? 'move_pending' : ENDED_STATUSES.includes(found.status) ? 'ended' : 'confirmed',
            remoteGuildId: guild.id,
            remoteId: found.id,
            confirmed: {
              guildId: guild.id,
              channelId: found.channelId || event.discord.channelId,
              kind: event.discord.kind || (found.channelId ? 'voice' : 'external'),
              eventId: found.id,
              status: found.status,
              invite: found.entityMetadata?.location || event.discord.invite,
              interested: found.userCount ?? null,
            },
            pendingOp: hasPrev ? 'cleanup_previous' : null,
            attempts: 0,
            nextRetryAt: 0,
            lastError: null,
            updatedAt: Date.now(),
          });
          if (hasPrev) await this.cleanupPreviousEvent(this.getPub(event.id));
          this.touched(id);
        }
        continue;
      }
      if (event.state === 'canceling') {
        if (!finish) continue;
        try {
          await this.finishCancel(event, guild);
          await this.deletePub('event:' + event.id);
          this.touched(id);
        } catch (error) {
          if (retryDelay(error)) this.retryCancellation(event.id, id, retryDelay(error));
          else throw error;
        }
        continue;
      }
      let remote = remotes.get(event.discord.eventId);
      // Copies of this night made by a create retried after a lost reply.
      const copies = this.discord.matchOutcome(remotes, event);
      await this.dropDuplicates(
        guild,
        [copies.match, ...copies.duplicates].filter(
          copy => copy && copy.id !== remote?.id && this.discord.tagged(copy, event.id),
        ),
      );
      if (this.discord.ended(remote)) {
        // Remote ended/deleted (e.g., Voice auto-complete after voice departure):
        // if live room is actively using this night, reflect Discord status without closing playback;
        // otherwise if local room isn't open for it, keep scheduled/ended state accurately.
        const liveRoom = this.watch.rooms.get(id);
        const liveForThis = liveRoom && !liveRoom.closed && liveRoom.night === event.id;
        if (liveForThis || event.state === 'active') {
          const updated = {
            ...event,
            discord: { ...event.discord, status: remote?.status ?? GuildScheduledEventStatus.Canceled },
            updatedAt: Date.now(),
          };
          await this.save(updated);
          if (pub) {
            await this.savePub({
              ...pub,
              state: 'ended',
              confirmed: { ...pub.confirmed, status: updated.discord.status },
              pendingOp: null,
              attempts: 0,
              nextRetryAt: 0,
              updatedAt: Date.now(),
            });
          }
          this.touched(id);
          continue;
        }
        // Canceled or deleted in Discord: gone here too, unless its time simply passed.
        if (event.state === 'scheduled' && Date.parse(event.start) <= Date.now()) await this.detachMissed(event, null);
        else {
          await this.remove(event.id);
          await this.deletePub('event:' + event.id);
        }
        this.touched(id);
        continue;
      }
      if (kind === 'voice') await this.discord.ensureActivityInvite(guild, event.discord.channelId);
      // A night that ran on, perhaps while Discord was away, ends there when it does here.
      if (event.state === 'active' && Date.parse(event.end) > remote.scheduledEndTimestamp)
        try {
          remote = Object.assign(await this.discord.extend(guild, event.discord, event.end), {
            userCount: remote.userCount,
          });
        } catch (error) {
          if (retryDelay(error) || !(error.status >= 400 && error.status < 500)) throw error;
          this.errors.set(id, this.safeError(error));
        }
      // Text edited in Discord wins; uburoom's own lines (links, lineup) follow the room.
      const merged = this.discord.merge(event, remote);
      const desiredDesc = await this.discord.composeDescription(record, merged, { kind, inviteUrl: invite });
      // The cover follows the lineup's first title.
      const cover = this.discord.scheduled(remote)
        ? await this.discord.fetchCover(record, merged, null, { previousCoverKey: pub?.coverKey })
        : { image: undefined, coverKey: pub?.coverKey };
      const needsInviteRelocate =
        (kind === 'external' && remote.entityMetadata?.location !== invite && invite.length <= 100) ||
        (remote.description || '') !== desiredDesc ||
        cover.image !== undefined;
      if (needsInviteRelocate) {
        remote = Object.assign(
          await this.discord.relocate(guild, { ...event.discord, kind }, invite, desiredDesc, cover.image),
          { userCount: remote.userCount },
        );
      }
      const next = this.discord.merge(event, remote);
      if (JSON.stringify(next) !== JSON.stringify(event)) {
        await this.save({ ...next, updatedAt: Date.now() });
        this.touched(id);
      }
      // A night confirmed in Discord after it was scheduled is posted now.
      if (this.discord.scheduled(remote)) await this.announce(event.id);
      if (pub) {
        const nextInterested = remote.userCount ?? pub.confirmed?.interested ?? null;
        const coverKey = cover.coverKey ?? null;
        if (
          pub.confirmed?.status !== remote.status ||
          pub.confirmed?.interested !== nextInterested ||
          (pub.coverKey ?? null) !== coverKey
        ) {
          await this.savePub({
            ...pub,
            coverKey,
            confirmed: { ...pub.confirmed, status: remote.status, interested: nextInterested },
            updatedAt: Date.now(),
          });
        }
      }
    }
  }
  inviteChanged(id) {
    if (this.stopped || !id || !this.discord.ready() || !this.forRoom(id).some(event => event.discord?.eventId)) return;
    void this.lane(id, async () => {
      const record = this.room(id);
      if (!record) return;
      await this.syncPosted(id, record);
      this.errors.delete(id);
    }).catch(error => this.errors.set(id, this.safeError(error)));
  }
  /** @param {string} id @param {() => boolean} [still] asked again in the lane; false leaves the nights be */
  async cancelForRoom(id, still) {
    if (!id) return;
    let removed = false;
    const went = await this.lane(id, async () => {
      if (still && !still()) return false;
      for (const existing of this.forRoom(id)) clearTimeout(this.cancelTimers.get(existing.id));
      for (const event of this.forRoom(id)) {
        const pub = this.getPub(event.id);
        if (event.discord?.eventId && this.discord.ready()) {
          try {
            const guild = await this.discord.fetchGuild(event.discord.guildId);
            await this.finishCancel(event, guild);
            if (pub?.previous?.eventId) {
              const prevGuild = await this.discord.fetchGuild(pub.previous.guildId).catch(() => null);
              if (prevGuild) await this.discord.cancel(prevGuild, pub.previous).catch(() => {});
            }
            await this.deletePub('event:' + event.id);
            removed = true;
            continue;
          } catch (error) {
            this.watch.hub?.logger?.warn?.(
              'Events',
              'Failed canceling Discord event on room change: ' + (error?.message || error),
            );
          }
        }
        if (event.discord && !event.discord.failed && (event.discord.eventId || pub?.pendingOp)) {
          await this.detachAndRemove(event, pub);
        } else {
          await this.remove(event.id);
          await this.deletePub('event:' + event.id);
        }
        removed = true;
      }
      this.errors.delete(id);
      return true;
    });
    if (removed) this.touched(id);
    return went;
  }
  async syncPosted(id, record, options) {
    const ids = new Set(
      this.forRoom(id)
        .filter(event => !event.discord?.failed)
        .map(event => event.discord?.guildId)
        .filter(Boolean),
    );
    const results = await Promise.allSettled(
      [...ids].map(async guildId => {
        await this.sync(id, record, await this.discord.fetchGuild(guildId), options);
      }),
    );
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  attachClient(client) {
    if (!client || this.attachedClients.has(client)) return;
    this.attachedClients.add(client);
    if (typeof client.on !== 'function') return;
    const reconcileAll = () => {
      if (!this.stopped) this.backgroundReconcile(true);
    };
    client.on(Events.ClientReady, reconcileAll);
    client.on(Events.ShardResume, reconcileAll);
    // The bot usually logs in before this is attached, so its Ready has already passed.
    if (typeof client.isReady === 'function' && client.isReady()) queueMicrotask(reconcileAll);
    client.on(Events.GuildScheduledEventUpdate, (_oldEvent, newEvent) => {
      if (this.stopped || !newEvent?.id) return;
      this.background('Discord event update', () => this.onGatewayEventUpdate(newEvent));
    });
    client.on(Events.GuildScheduledEventDelete, remote => {
      if (this.stopped || !remote?.id) return;
      this.background('Discord event deletion', () => this.onGatewayEventDelete(remote));
    });
    const scheduleGuildSnapshot = guildId => {
      if (this.stopped || !guildId || this.guildRefreshTimers.has(guildId)) return;
      const timer = setTimeout(() => {
        this.guildRefreshTimers.delete(guildId);
        if (!this.stopped) this.background('Discord guild refresh', () => this.reconcileGuild(guildId));
      }, 200);
      timer.unref?.();
      this.guildRefreshTimers.set(guildId, timer);
    };
    client.on(Events.GuildScheduledEventUserAdd, remote => scheduleGuildSnapshot(remote?.guildId));
    client.on(Events.GuildScheduledEventUserRemove, remote => scheduleGuildSnapshot(remote?.guildId));
  }
  async onGatewayEventUpdate(remote) {
    const rows = repositories(this.db).rooms.listPublicationsByRemote(remote.guildId, remote.id);
    for (const raw of rows) {
      if (raw.kind !== 'event' || !raw.roomId || !raw.eventId) continue;
      await this.lane(raw.roomId, async () => {
        const pub = this.getPub(raw.eventId);
        const event = this.get(raw.eventId);
        if (!event || !pub) return;
        // Once terminal locally/remotely, ignore non-terminal stale updates.
        if (pub.state === 'ended' && !ENDED_STATUSES.includes(remote.status)) return;
        if (ENDED_STATUSES.includes(remote.status)) {
          const updated = {
            ...event,
            discord: { ...event.discord, status: remote.status },
            updatedAt: Date.now(),
          };
          await this.save(updated);
          await this.savePub({
            ...pub,
            state: 'ended',
            confirmed: { ...pub.confirmed, status: remote.status },
            pendingOp: null,
            attempts: 0,
            nextRetryAt: 0,
            updatedAt: Date.now(),
          });
          this.touched(event.roomId);
          return;
        }
        if (!this.discord.owned(remote)) return;
        const next = this.discord.merge(event, remote);
        if (JSON.stringify(next) !== JSON.stringify(event)) {
          await this.save({ ...next, updatedAt: Date.now() });
          this.touched(event.roomId);
        }
        await this.savePub({
          ...pub,
          confirmed: {
            ...pub.confirmed,
            status: remote.status,
            ...(Number.isSafeInteger(remote.userCount) ? { interested: remote.userCount } : {}),
          },
          updatedAt: Date.now(),
        });
      }).catch(() => {});
    }
  }
  async onGatewayEventDelete(remote) {
    const rows = repositories(this.db).rooms.listPublicationsByRemote(remote.guildId, remote.id);
    for (const raw of rows) {
      if (raw.kind !== 'event' || !raw.roomId || !raw.eventId) continue;
      await this.lane(raw.roomId, async () => {
        const pub = this.getPub(raw.eventId);
        const event = this.get(raw.eventId);
        if (!pub) return;
        if (event) {
          await this.save({
            ...event,
            discord: { ...event.discord, status: GuildScheduledEventStatus.Canceled },
            updatedAt: Date.now(),
          });
        }
        await this.savePub({
          ...pub,
          state: 'ended',
          confirmed: { ...pub.confirmed, status: GuildScheduledEventStatus.Canceled },
          pendingOp: null,
          attempts: 0,
          nextRetryAt: 0,
          updatedAt: Date.now(),
        });
        this.touched(raw.roomId);
      }).catch(() => {});
    }
  }
  async reconcileGuild(guildId) {
    if (this.stopped || !this.discord.ready()) return;
    let guild;
    try {
      guild = await this.discord.fetchGuild(guildId);
    } catch {
      return;
    }
    const rows = repositories(this.db).rooms.listAllPublications();
    const roomIds = new Set(
      rows.filter(r => r.kind === 'event' && r.roomId && r.remoteGuildId === guildId).map(r => r.roomId),
    );
    await Promise.allSettled(
      [...roomIds]
        .filter(id => !this.lanes.has(id))
        .map(id =>
          this.lane(id, async () => {
            const record = this.room(id);
            if (!record) return;
            await this.sync(id, record, guild, { coalesce: true });
          }),
        ),
    );
  }
  // Each repair runs in its room's lane (a detached record's own), on the record as it is
  // then: an overlapping reconcile that already finished the work finds nothing to do.
  async repairPublication(rawPub) {
    const queued = this.decodePub(rawPub);
    if (!queued?.pendingOp) return;
    await this.lane(queued.roomId || queued.id, async () => {
      const pub = this.decodePub(repositories(this.db).rooms.findPublicationById(queued.id));
      if (pub?.pendingOp !== queued.pendingOp || (pub.nextRetryAt || 0) > queued.nextRetryAt) return;
      await this.repairNow(pub);
    });
  }
  async repairNow(pub) {
    if (pub.pendingOp === 'cleanup_previous') {
      if (pub.roomId) await this.cleanupPreviousEvent(pub);
      return;
    }
    if (pub.pendingOp === 'complete') {
      const event = pub.eventId ? this.get(pub.eventId) : null;
      await this.completeRemote(event, pub);
      return;
    }
    if (pub.pendingOp === 'cancel' || pub.pendingOp === 'reconcile_end') {
      try {
        const guildId = pub.remoteGuildId || pub.confirmed?.guildId || pub.intended?.guildId;
        if (!guildId) {
          await this.deletePub(pub.id);
          return;
        }
        const guild = await this.discord.fetchGuild(guildId);
        // During a move, confirmed still names the old event; that one is pub.previous.
        const confirmedId = pub.confirmed?.eventId !== pub.previous?.eventId ? pub.confirmed?.eventId : undefined;
        let remoteId = pub.remoteId || confirmedId;
        if (!remoteId && pub.intended) {
          const remotes = await this.discord.list(guild, { coalesce: true });
          const { match, duplicates } = this.discord.matchOutcome(
            remotes,
            {
              title: pub.intended.title,
              description: pub.intended.description || '',
              start: pub.intended.start,
              end: pub.intended.end,
              discord: pub.intended,
            },
            { description: pub.intended.description, inviteUrl: pub.intended.invite, code: pub.intended.night },
          );
          await this.dropDuplicates(guild, duplicates);
          if (match) remoteId = match.id;
        }
        if (remoteId) {
          const remote = await this.discord.remote(guild, { eventId: remoteId }).catch(err => {
            if (err.code === 10070) return null;
            throw err;
          });
          if (remote && remote.status === GuildScheduledEventStatus.Scheduled) {
            await this.discord.cancel(guild, { eventId: remoteId }, () => !this.stopped);
          } else if (
            // A live one is left to end at its own time, unless that is later than the night's, which its host
            // started early.
            remote?.status === GuildScheduledEventStatus.Active &&
            remote.scheduledEndTimestamp > Date.parse(pub.intended?.over) + 60000
          )
            await this.discord.complete(guild, { eventId: remoteId }, () => !this.stopped);
        }
        if (pub.previous?.eventId) {
          const prevGuild = await this.discord.fetchGuild(pub.previous.guildId);
          await this.discord.cancel(prevGuild, pub.previous, () => !this.stopped);
        }
        await this.deletePub(pub.id);
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.code !== 429) {
          await this.savePub({ ...pub, pendingOp: null, lastError: this.safeError(error), updatedAt: Date.now() });
          return;
        }
        const attempts = (pub.attempts || 0) + 1;
        await this.savePub({
          ...pub,
          attempts,
          nextRetryAt: Date.now() + this.backoffMs(attempts - 1, error),
          lastError: this.safeError(error),
          updatedAt: Date.now(),
        });
      }
      return;
    }
    if ((pub.pendingOp === 'create' || pub.pendingOp === 'move_create') && pub.roomId && pub.eventId) {
      await (async () => {
        const record = this.room(pub.roomId);
        const event = this.get(pub.eventId);
        if (!record || !event || Date.parse(event.end) <= Date.now()) {
          await this.deletePub(pub.id);
          return;
        }
        const guildId = pub.intended?.guildId || event.discord?.guildId;
        const guild = await this.discord.fetchGuild(guildId);
        const remotes = await this.discord.list(guild, { coalesce: true });
        const { match, duplicates } = this.discord.matchOutcome(remotes, event, {
          description: pub.intended?.description,
          inviteUrl: pub.intended?.invite,
        });
        await this.dropDuplicates(guild, duplicates);
        if (match) {
          const merged = this.discord.merge(event, match);
          await this.save(merged);
          const hasPrev = !!pub.previous?.eventId;
          const nextPub = {
            ...pub,
            state: hasPrev ? 'move_pending' : 'confirmed',
            remoteId: match.id,
            confirmed: {
              guildId: guild.id,
              channelId: match.channelId || pub.intended?.channelId,
              kind: pub.intended?.kind || (match.channelId ? 'voice' : 'external'),
              eventId: match.id,
              status: match.status,
              invite: match.entityMetadata?.location || pub.intended?.invite,
              interested: match.userCount ?? null,
            },
            pendingOp: hasPrev ? 'cleanup_previous' : null,
            attempts: 0,
            nextRetryAt: 0,
            lastError: null,
            updatedAt: Date.now(),
          };
          await this.savePub(nextPub);
          if (hasPrev) await this.cleanupPreviousEvent(nextPub);
          this.touched(pub.roomId);
          return;
        }
        const actor = pub.actorId ? { userId: pub.actorId } : { userId: event.creatorId };
        await this.post(event, record, actor);
        const after = this.getPub(event.id);
        if (after?.previous?.eventId && after?.confirmed?.eventId) await this.cleanupPreviousEvent(after);
        this.touched(pub.roomId);
      })().catch(() => {});
      return;
    }
    if (pub.pendingOp === 'activate' && pub.eventId) {
      const event = this.get(pub.eventId);
      if (event) await this.activateRemote(event).catch(() => {});
    }
  }
  backgroundReconcile(full = false) {
    return this.background('Watch night maintenance', () => this.reconcile({ full }));
  }
  async background(operation, run) {
    if (this.stopped || this.store.failure) return;
    try {
      await run();
    } catch (error) {
      if (this.stopped) return;
      // SQLite READONLY, IOERR, CORRUPT and NOTADB require operator recovery.
      const unsafe = [8, 10, 11, 26].includes(error?.errcode & 255);
      if (unsafe) {
        this.store.failure = error;
        clearInterval(this.timer);
      }
      this.hub.logger?.warn?.(
        'Events',
        operation + (unsafe ? ' failed, check the database and restart: ' : ' failed: ') + (error?.message || error),
      );
    }
  }
  // One reconcile at a time. A request during a run waits for it, then runs once more for
  // everyone who asked meanwhile (as a full run if any of them wanted one).
  reconcile({ full = false } = {}) {
    if (this.stopped) return Promise.resolve();
    if (!this.reconciling) {
      const run = this.reconcileOnce({ full }).finally(() => {
        if (this.reconciling === run) this.reconciling = null;
      });
      this.reconciling = run;
      return run;
    }
    this.reconcileFull ||= full;
    this.reconcileNext ??= this.reconciling
      .catch(() => {})
      .then(() => {
        const wantFull = this.reconcileFull;
        this.reconcileFull = false;
        this.reconcileNext = null;
        return this.reconcile({ full: wantFull });
      });
    return this.reconcileNext;
  }
  async reconcileOnce({ full = false } = {}) {
    if (this.stopped) return;
    const now = Date.now(),
      at = iso(now);
    repositories(this.db).rooms.pruneReceipts(now);
    this.covers.sweep(id => !!repositories(this.db).rooms.findRoomEventsById(id));
    const ended = repositories(this.db).rooms.listRoomEventsByEnd(at);
    for (const row of ended) {
      await this.lane(row.roomId, async () => {
        const event = this.get(row.id);
        // It may have been moved or started while this waited for its turn.
        if (!event || Date.parse(event.end) > Date.now()) return;
        const waits = this.waitingStart(event);
        if (waits) return this.extend(waits);
        const pub = this.getPub(row.id);
        if (this.missed(event) && this.queue.nights.summary(event.id).count)
          return event.discord ? this.detachMissed(event, pub) : undefined;
        if (pub && pub.state !== 'ended' && pub.state !== 'failed' && (pub.remoteId || pub.pendingOp)) {
          await this.detachAndRemove(event, {
            ...pub,
            nextRetryAt: 0,
          });
        } else {
          await this.remove(row.id);
          await this.deletePub('event:' + row.id);
        }
      });
    }
    const rooms = new Set(
      repositories(this.db)
        .rooms.listRoomEventsByDiscordEnd(at)
        .map(row => row.roomId),
    );
    if (full) await this.discord.checkActivityInvites().catch(() => {});
    const pendingPubs = this.discord.ready()
      ? repositories(this.db).rooms.listPendingPublications(full ? now + MAX_BACKOFF_MS * 10 : now)
      : [];
    await Promise.allSettled([
      ...(this.discord.ready()
        ? [
            ...pendingPubs.filter(p => p.kind === 'event').map(p => this.repairPublication(p)),
            ...[...rooms]
              .filter(id => !this.lanes.has(id))
              .map(id =>
                this.lane(id, async () => {
                  const record = this.room(id);
                  if (!record) return;
                  await this.syncPosted(id, record, { coalesce: true });
                  this.errors.delete(id);
                }).catch(error => this.errors.set(id, this.safeError(error))),
              ),
          ]
        : []),
    ]);
    for (const roomId of new Set(ended.map(row => row.roomId))) {
      this.touched(roomId);
      this.watch.roomState.settle(roomId);
    }
  }
  async close() {
    this.stopped = true;
    this.discord.close();
    clearInterval(this.timer);
    for (const timer of this.cancelTimers.values()) clearTimeout(timer);
    for (const timer of this.guildRefreshTimers.values()) clearTimeout(timer);
    this.guildRefreshTimers.clear();
    await Promise.allSettled([
      this.reconciling,
      this.reconcileNext,
      ...this.lanes.values(),
      ...this.submissions.values(),
    ]);
  }
}
module.exports = { RoomEvents, version, lineupVersion, MAX_SEED, SHOWTIME_EARLY_MS };
