'use strict';
const { repositories } = require('./repositories');
const { randomUUID, createHash } = require('node:crypto');
const RoomPolicy = require('./room-policy');
const Engine = require('../shared/engine.mjs');
const { mediaIdentity } = require('../shared/room-protocol.mjs');
const { eventDetails } = require('./event-time');
const { retryDelay } = require('./discord-request');
const { DiscordEventSync } = require('./discord-events');
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const iso = at => new Date(at).toISOString();
const MAX_UPCOMING = 20;
// What one scheduling request may seed into the lineup.
const MAX_SEED = 1;
// Hosts a new room's draft can name: the same people the room's Settings dialog could add.
const MAX_DRAFT_HOSTS = 10;
const SNOWFLAKE = { discord: /^\d{17,20}$/, plex: /^\d{1,20}$/ };
// How long a scheduling receipt answers a retry: well past any reconnect or timeout.
const RECEIPT_MS = 24 * 3600000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const version = ({ title, description, start, end, mystery }) =>
  createHash('sha256')
    .update(JSON.stringify({ title, description, start, end, mystery: !!mystery }))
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
    // One scheduling submission at a time per account and request ID.
    this.submissions = new Map();
    this.discord = new DiscordEventSync(this);
    this.timer = setInterval(() => {
      void this.reconcile();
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
    return row && { ...row, mystery: row.mystery === 1, discord: row.discord ? JSON.parse(row.discord) : null };
  }
  get(key) {
    return this.decode(repositories(this.db).rooms.findRoomEventsById(key));
  }
  forRoom(roomId, now = Date.now()) {
    return repositories(this.db)
      .rooms.listRoomEventsByRoomIdEnd(roomId, iso(now))
      .map(row => this.decode(row));
  }
  upcoming(roomId, now = Date.now()) {
    return !!repositories(this.db).rooms.findRoomEventsByRoomIdEnd(roomId, iso(now));
  }
  // Inside a transaction the caller owns.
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
    repositories(this.db).rooms.deleteRoomEventsById(key);
    await this.registry.flush();
  }
  // Tells the lobby, the room's open tabs and anyone watching it closed that its nights changed.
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
  // Who runs a room's nights and stages its closed lineup: its creator, its assigned hosts and
  // an active administrator. A room's All hosts setting is for playback in an open room; it
  // never lets someone reopen or manage the room while it is closed.
  manager(record, actor) {
    if (actor.guestRoomId) return false;
    if (this.hub.isAdmin(actor)) return true;
    try {
      return RoomPolicy.assigned(record, this.store.account(actor.userId));
    } catch {
      return false;
    }
  }
  // What someone may do with a closed room's lineup: its managers curate; anyone else needs the
  // room's grant for that capability (a guest counts as admitted to their own room).
  mayClosed(record, actor, capability) {
    if (this.manager(record, actor)) return true;
    const account = this.store.account(actor.userId);
    return RoomPolicy.allowed(actor.guestRoomId ? { ...record, guests: [account] } : record, account, capability);
  }
  // What a new room's draft offers this person: whether they may let guests in, and the default.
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
  publication(discord) {
    if (!discord) return null;
    if (discord.failed) return { confirmed: false, failed: true, error: discord.error || 'Discord refused the post.' };
    return {
      confirmed: !!discord.eventId,
      status: discord.status,
      interested: discord.interested ?? null,
      url: this.discord.url(discord),
    };
  }
  present(event, record, actor, now = Date.now()) {
    const manage = this.manager(record, actor);
    return {
      key: event.id,
      roomId: record.id,
      roomName: record.name,
      roomSlug: record.slug,
      title: event.title,
      description: event.description,
      start: event.start,
      end: event.end,
      timeZone: event.timeZone,
      mystery: !!event.mystery,
      live: Date.parse(event.start) <= now,
      active: this.open(record.id),
      canceling: event.state === 'canceling',
      canManage: manage,
      canEdit: manage && this.canSchedule(actor),
      eventVersion: version(event),
      invite: manage ? this.config.publicUrl + '/join/' + record.inviteCode : undefined,
      discord: this.publication(event.discord),
    };
  }
  // The night a closed room shows: the one underway, otherwise the next. Ties break by start
  // time, then by event ID. eventKey selects one night of the room explicitly.
  selected(roomId, eventKey, now = Date.now()) {
    const nights = this.forRoom(roomId, now).filter(event => event.state === 'scheduled');
    if (eventKey) return nights.find(event => event.id === eventKey) || null;
    return nights.find(event => Date.parse(event.start) <= now) || nights[0] || null;
  }
  // Every upcoming or live night in a room this person can see, for the lobby lane.
  // Reads only the database; never asks Discord or a media provider.
  projection(actor, now = Date.now()) {
    const rooms = new Map(),
      events = [];
    for (const row of repositories(this.db).rooms.listRoomEventsByEndState(iso(now))) {
      if (!rooms.has(row.roomId)) rooms.set(row.roomId, this.room(row.roomId));
      const record = rooms.get(row.roomId);
      if (record && this.visible(record, actor)) events.push(this.present(this.decode(row), record, actor, now));
    }
    return {
      events,
      canSchedule: this.canSchedule(actor),
      singleRoom: !!this.config.singleRoom,
      draft: this.draftOptions(actor),
      discord: { configured: this.discord.configured(), available: this.discord.ready() },
      serverNow: now,
    };
  }
  async lobby(actor, current) {
    await this.watch.roomState.eligible(actor, current);
    const value = this.projection(actor);
    if (!(await current())) throw fail('Room access changed', 403);
    return value;
  }
  // A closed room as someone waiting in it sees it: the selected night, the lineup and what
  // this person may do. Opening the room needs its creator, an assigned host or Admin mode.
  staged(id, actor, { eventKey } = {}) {
    const record = this.store.get(id);
    if (!this.visible(record, actor)) throw fail('Room unavailable or private', 403);
    const now = Date.now(),
      manage = this.manager(record, actor),
      open = this.open(id),
      night = this.selected(id, eventKey, now);
    if (eventKey && !night) throw fail('That watch night is no longer scheduled.', 404);
    const summary = this.queue.summary(id),
      page = this.queue.list(id, { limit: 50 });
    const lineup = [...(summary.current ? [{ ...summary.current, current: true }] : []), ...page.items].map(entry => ({
      id: entry.id,
      serverId: entry.serverId,
      mediaId: entry.mediaId,
      type: entry.type,
      title: entry.title,
      parentTitle: entry.parentTitle || null,
      grandparentTitle: entry.grandparentTitle || null,
      thumb: entry.thumb || null,
      duration: entry.duration,
      ...(entry.current ? { current: true, position: entry.position || 0, revealedAt: entry.revealedAt || null } : {}),
    }));
    const mystery = this.watch.roomState.mystery,
      hidden = mystery.hides(record, actor, night),
      shown = hidden ? mystery.lineup(id, lineup) : { items: lineup, mystery: null };
    const nights = manage
      ? this.forRoom(id, now)
          .filter(event => event.state === 'scheduled')
          .map(event => ({
            key: event.id,
            title: event.title,
            start: event.start,
            end: event.end,
            mystery: !!event.mystery,
          }))
      : [];
    return {
      room: { id: record.id, name: record.name, slug: record.slug, visibility: record.visibility, open },
      night: night ? this.present(night, record, actor, now) : null,
      nights,
      lineup: {
        queueRevision: record.queueRevision,
        items: shown.items,
        total: page.total + (summary.current ? 1 : 0),
        runtime: Math.round(lineup.reduce((sum, item) => sum + (item.duration || 0), 0) / 60),
        // Hidden titles, for everyone who doesn't curate a Mystery lineup (server/room-mystery.js).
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
  // One room's events, refreshed from Discord for its hosts.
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
          const guild = await this.discord.guild();
          value.available = true;
          value.guildName = guild.name;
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
        // Fields read by the Share dialog until scheduling moves out of it.
        return {
          ...shown,
          cancel: shown.canceling,
          eventId: discord?.eventId,
          status: discord?.status,
          url: shown.discord?.url,
          statusName: shown.canceling
            ? 'Canceling…'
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
  // Posts a committed night to Discord. A refusal leaves the night scheduled with its
  // publication marked failed, so the host sees it and can retry; an uncertain outcome stays
  // unconfirmed for reconciliation to find.
  async post(event, guild, current) {
    try {
      await this.save(this.discord.merge(event, await this.discord.create(guild, event, current)));
      this.errors.delete(event.roomId);
      return 'posted';
    } catch (error) {
      if (error.status >= 400 && error.status < 500) {
        await this.save({
          ...event,
          discord: { guildId: event.discord.guildId, failed: true, error: this.safeError(error) },
        });
        return 'failed';
      }
      this.errors.set(event.roomId, this.safeError(error));
      return 'pending';
    }
  }
  async command(id, command, actor, ticket) {
    return this.lane(id, async () => {
      const { action, args } = command,
        now = Date.now(),
        current = () => this.check(id, actor, ticket, action !== 'room.event.cancel');
      let record = await current();
      if (action === 'room.event.create') throw fail('Schedule watch nights from the Schedule dialog.', 400);
      let event = this.get(args.eventKey);
      if (
        !event ||
        event.roomId !== id ||
        Date.parse(event.end) <= now ||
        (event.state === 'canceling' && action !== 'room.event.cancel')
      )
        throw fail('Event unavailable. Refresh and try again.', 404);
      if (event.discord?.failed) event = { ...event, discord: null };
      if (event.discord && !event.discord.eventId)
        throw fail('The event could not be confirmed. Check Discord before changing it.', 409);
      if (action === 'room.event.cancel') {
        if (!event.discord || !(this.config.botToken || this.hub.discord.client)) {
          await current();
          await this.remove(event.id);
          this.touched(id);
          return applied('Event canceled.');
        }
        const guild = await this.discord.guild(event.discord.guildId);
        await current();
        event = { ...event, state: 'canceling', updatedAt: now };
        await this.save(event);
        try {
          await this.finishCancel(event, guild, current);
        } catch (error) {
          if (!retryDelay(error)) throw error;
          this.retryCancellation(event.id, id, retryDelay(error));
          return applied('Canceling event…');
        }
        this.errors.delete(id);
        this.touched(id);
        return applied('Event canceled.');
      }
      const posting = args.discord ?? !!event.discord;
      const guild = event.discord || posting ? await this.discord.guild(event.discord?.guildId) : undefined;
      if (event.discord) {
        const remote = await this.discord.remote(guild, event.discord);
        event = this.discord.merge(event, remote);
        if (!this.discord.scheduled(remote)) throw fail('This event has already started. Open it in Discord.', 409);
      }
      if (version(event) !== args.eventVersion) throw fail('The event changed. Refresh before editing it.', 409);
      const planned = eventDetails(args, event);
      record = await current();
      let next = { ...event, ...planned, updatedAt: now };
      if (event.discord && posting)
        next = this.discord.merge(
          next,
          await this.discord.edit(
            guild,
            { ...next, discord: { ...next.discord, invite: this.discord.invite(record) } },
            current,
          ),
        );
      else if (event.discord) {
        await this.discord.cancel(guild, event.discord, current);
        next.discord = null;
      } else if (posting) {
        next.discord = { guildId: guild.id, invite: this.discord.invite(record) };
        await this.save(next);
        const outcome = await this.post(next, guild, current);
        this.touched(id);
        if (outcome === 'failed') return applied('Event updated. Discord refused the post; try again from Edit.');
        return applied(outcome === 'pending' ? 'Event updated. Confirming the Discord post…' : 'Event updated.');
      }
      await this.save(next);
      this.errors.delete(id);
      this.touched(id);
      return applied('Event updated.');
    }).catch(error => {
      throw fail(this.safeError(error), error.status || 503);
    });
  }
  /**
   * Checks a scheduling request before anything is read or written. Returns the night's
   * fields, the room choice and the seeded media references, plus a fingerprint that a retry
   * with the same request ID must match.
   */
  scheduleInput(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('Choose a room.');
    if (typeof data.requestId !== 'string' || !UUID.test(data.requestId))
      throw fail('Reload uburoom and schedule again.');
    const event = Engine.validate({ action: 'room.event.create', args: data }).args;
    eventDetails(event);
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
    const raw = data.seed ?? [];
    if (!Array.isArray(raw) || raw.length > MAX_SEED) throw fail('Choose one movie or episode for the lineup.');
    const seed = raw.map(ref => {
      if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw fail('Choose a movie or episode.');
      const mediaId = mediaIdentity(ref.mediaId)?.id;
      if (!mediaId || (mediaId === 'demo' && ref.serverId !== 'local-demo')) throw fail('Choose a movie or episode.');
      if (typeof ref.serverId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(ref.serverId))
        throw fail('Choose a movie or episode.');
      // A show or a season seeds its episodes in the server's order (server/room/queue-commands.js bulk).
      if (ref.type !== undefined) {
        if (!['show', 'season'].includes(ref.type) || mediaId === 'demo') throw fail('Choose a show or a season.');
        if (ref.includeSpecials !== undefined && typeof ref.includeSpecials !== 'boolean')
          throw fail('Choose whether to include specials.');
        return { serverId: ref.serverId, mediaId, type: ref.type, includeSpecials: !!ref.includeSpecials };
      }
      return { serverId: ref.serverId, mediaId };
    });
    let expectedQueueRevision;
    if (data.expectedQueueRevision !== undefined) {
      if (!Number.isSafeInteger(data.expectedQueueRevision) || data.expectedQueueRevision < 0)
        throw fail('Refresh the lineup and try again.');
      expectedQueueRevision = data.expectedQueueRevision;
    }
    if (room !== 'new' && seed.length && expectedQueueRevision === undefined)
      throw fail('Refresh the lineup and try again.');
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ room, options, hosts, seed, expectedQueueRevision, event }))
      .digest('hex');
    return { requestId: data.requestId, room, options, hosts, seed, expectedQueueRevision, event, fingerprint };
  }
  // Scheduling from the lobby, a room or a media page. The same request ID always answers
  // with the night it made; concurrent retries wait for the first.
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
  // A show's or season's episodes, as its media server orders them.
  async episodes(scope, ref) {
    const serverId = await this.watch.roomState.identify({ id: ref.mediaId, serverId: ref.serverId });
    const provider = await this.hub.mediaFor(scope, serverId);
    const found = await provider.queueItems({ type: ref.type, id: ref.mediaId, includeSpecials: ref.includeSpecials });
    if (!found.length) throw fail('That ' + ref.type + ' has no episodes to add.', 409);
    return found.map(item => this.watch.queueItem(item, serverId));
  }
  // The built-in test video, described by the server rather than the request.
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
  // A retry of a request that already committed. It reports what that request did, as the
  // asker may see it now: a receipt never restores access lost since.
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
    const roomState = this.watch.roomState,
      scope = { ...actor, watchCurrent: current };
    await roomState.eligible(actor, current);
    let roomId = input.room === 'new' ? undefined : input.room;
    if (this.config.singleRoom) {
      const single = await roomState.ensureSingle(actor, current);
      if (roomId && roomId !== single) return refusal('Only the configured shared room is available.', 403);
      roomId = single;
    }
    // Who may schedule here, checked again after every wait.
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
    // Only the media provider says what a seeded item is; the request names it and nothing more.
    const items = [];
    for (const ref of input.seed)
      if (ref.type) items.push(...(await this.episodes(scope, ref)));
      else
        items.push(
          ref.mediaId === 'demo'
            ? this.demoItem()
            : await this.watch.resolvePlayableQueueItem(scope, ref, { verifyServer: true, roomId }),
        );
    // A new room's hosts, named as the directory knows them now.
    const hosts = [];
    for (const person of input.hosts)
      hosts.push(
        person.userId
          ? person
          : { ...person, name: (await this.hub.directory.candidate(person.provider, person.subject)).name },
      );
    await authorized();
    let guild;
    if (input.event.discord === true) {
      guild = await this.discord.guild();
      if (
        roomId &&
        this.forRoom(roomId).some(event => event.discord && !event.discord.eventId && !event.discord.failed)
      )
        throw fail('A previous event could not be confirmed. Check Discord before scheduling another.', 409);
    }
    const write = async () => {
      const record = await authorized();
      if (record && this.watch.rooms.get(record.id)?.transition)
        throw fail('Wait for the current queue operation.', 409);
      const planned = eventDetails(input.event);
      if (record) this.queue.planAppend(record.id, items);
      const at = Date.now();
      let committed;
      this.store.healthy();
      this.registry.transaction(() => {
        // Another submission of this request may have committed while this one waited.
        const existing = this.receipt(actorId, input.requestId);
        if (existing) {
          committed = { replay: existing };
          return;
        }
        const id = record
          ? record.id
          : this.store.insert(actorId, { name: planned.title, isCustom: true, ...input.options });
        // The draft's room options, with the same authority the room's Settings dialog checks.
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
        const appended = this.queue.appendWithin(id, items, {
          expectedRevision: record ? input.expectedQueueRevision : undefined,
          at,
        }).length;
        const saved = this.store.get(id);
        const event = {
          id: randomUUID(),
          roomId: id,
          creatorId: actorId,
          ...planned,
          state: 'scheduled',
          createdAt: at,
          updatedAt: at,
          discord: guild ? { guildId: guild.id, invite: this.discord.invite(saved) } : null,
        };
        this.write(event);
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
      return committed;
    };
    let committed;
    if (!roomId) committed = await write();
    else if (this.watch.rooms.get(roomId)) {
      committed = await this.lane(roomId, write);
      const live = this.watch.rooms.get(roomId);
      // The open room adopts the lineup as written; scheduling never starts playback.
      if (live && committed.record)
        await this.watch.inRoom(
          live,
          () => {
            roomState.apply(live, this.store.get(roomId));
            live.revision++;
            this.watch.changed(live, { lobby: true });
          },
          undefined,
        );
    } else
      committed = await this.lane(roomId, () =>
        roomState.withClosedLock(roomId, () => {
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
    if (guild) {
      const outcome = await this.lane(record.id, () => this.post(event, guild));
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
            await this.finishCancel(event, await this.discord.guild(event.discord.guildId));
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
  // Brings one room's posted events in step with Discord: recovers lost create
  // receipts, finishes cancellations, follows invite rerolls and reads back edits
  // and interested counts. An event canceled or deleted in Discord ends here too.
  async sync(id, record, guild, { finish = true, coalesce = false } = {}) {
    const linked = this.forRoom(id).filter(event => event.discord?.guildId === guild.id && !event.discord.failed);
    if (!linked.length) return;
    const remotes = await this.discord.list(guild, { coalesce }),
      invite = this.discord.location(record);
    for (const event of linked) {
      if (!event.discord.eventId) {
        const found = this.discord.match(remotes, event);
        if (found) {
          await this.save(this.discord.merge(event, found));
          this.touched(id);
        }
        continue;
      }
      if (event.state === 'canceling') {
        if (!finish) continue;
        try {
          await this.finishCancel(event, guild);
          this.touched(id);
        } catch (error) {
          if (retryDelay(error)) this.retryCancellation(event.id, id, retryDelay(error));
          else throw error;
        }
        continue;
      }
      let remote = remotes.get(event.discord.eventId);
      if (this.discord.ended(remote)) {
        await this.remove(event.id);
        this.touched(id);
        continue;
      }
      if (remote.entityMetadata?.location !== invite && invite.length <= 100)
        remote = Object.assign(await this.discord.relocate(guild, event.discord, invite), {
          userCount: remote.userCount,
        });
      const next = this.discord.merge(event, remote);
      if (JSON.stringify(next) !== JSON.stringify(event)) {
        await this.save({ ...next, updatedAt: Date.now() });
        this.touched(id);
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
  async cancelForRoom(id) {
    if (!id) return;
    for (const existing of this.forRoom(id)) clearTimeout(this.cancelTimers.get(existing.id));
    let removed = false;
    await this.lane(id, async () => {
      for (const event of this.forRoom(id)) {
        if (event.discord?.eventId && this.discord.ready()) {
          try {
            const guild = await this.discord.guild(event.discord.guildId);
            await this.finishCancel(event, guild);
            removed = true;
            continue;
          } catch (error) {
            this.watch.hub?.logger?.warn?.(
              'Events',
              'Failed canceling Discord event on room change: ' + (error?.message || error),
            );
          }
        }
        await this.remove(event.id);
        removed = true;
      }
      this.errors.delete(id);
    });
    if (removed) this.touched(id);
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
        await this.sync(id, record, await this.discord.guild(guildId), options);
      }),
    );
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  async reconcile() {
    if (this.stopped) return;
    const now = Date.now(),
      at = iso(now);
    repositories(this.db).rooms.pruneReceipts(now);
    // Ended watch nights leave the lobby; Discord ends its own copy at the end time.
    const ended = repositories(this.db).rooms.listRoomEventsByEnd(at);
    const rooms = new Set(
      repositories(this.db)
        .rooms.listRoomEventsByDiscordEnd(at)
        .map(row => row.roomId),
    );
    await Promise.allSettled([
      ...ended.map(row => this.lane(row.roomId, () => this.remove(row.id))),
      ...(this.discord.ready()
        ? [...rooms]
            .filter(id => !this.lanes.has(id))
            .map(id =>
              this.lane(id, async () => {
                const record = this.room(id);
                if (!record) return;
                await this.syncPosted(id, record, { coalesce: true });
                this.errors.delete(id);
              }).catch(error => this.errors.set(id, this.safeError(error))),
            )
        : []),
    ]);
    for (const roomId of new Set(ended.map(row => row.roomId))) this.touched(roomId);
  }
  async close() {
    this.stopped = true;
    this.discord.close();
    clearInterval(this.timer);
    for (const timer of this.cancelTimers.values()) clearTimeout(timer);
    await Promise.allSettled([...this.lanes.values(), ...this.submissions.values()]);
  }
}
module.exports = { RoomEvents, version, MAX_SEED };
