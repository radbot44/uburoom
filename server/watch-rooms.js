// @ts-check
'use strict';
const { repositories } = require('./repositories');
const { DEFAULT_ROOM_NAME, RoomStore, deduplicateSlug, newInviteCode } = require('./room-store');
const ubumfa = require('../shared/ubumfa.mjs');
const { RoomQueue } = require('./room-queue');
const { RoomSuggestions } = require('./room-suggestions');
const { RoomMystery, MYSTERY_TITLE } = require('./room-mystery');
const Policy = require('./room-policy');
const { canWatch } = require('./core');
const { aggregateParticipantSyncQuality: syncQualityParticipants, applyTimelineCommand } = require('../shared/sync');
const failure = (message, status = 409) => Object.assign(new Error(message), { status });
const DEFAULT_ROOM_RETRY_MS = 30000;
// How long a room nobody kept waits for someone to finish its video.
const UNFINISHED_MS = 7 * 86400000;
const unfinished = item => !!item && item.position < item.duration * 0.9;

// Durable lifecycle decisions. Watch retains the player, viewers and live clock.
class WatchRooms {
  constructor(watch, registry) {
    this.watch = watch;
    this.registry = registry;
    this.pending = new Set();
    this.opening = new Map();
    this.closing = new Map();
    this.closedLocks = new Map();
    this.creating = 0;
    this.limits = require('./room-limits').limits(watch.hub.config);
    this.people = new (require('./room-presence').RoomPresence)(this.limits.maxPeople, () => watch.clock.now());
    this.recoveries = new Map();
    this.store = new RoomStore(registry, {
      limits: this.limits,
      defaults: watch.hub.config.roomPermissions,
      isAdmin: id =>
        watch.hub.isAdmin({
          userId: id,
          discordId: registry.identities(id).find(identity => identity.provider === 'discord' && identity.verified)
            ?.subject,
        }),
      guests: id => watch.hub.guestMembers(id) || [],
      defaultAllowGuests: !!(watch.hub.config.guests?.enabled && watch.hub.config.guests?.defaultAllow !== false),
    });
    this.queue = new RoomQueue(registry, this.store);
    this.mystery = new RoomMystery(this);
    this.suggestions = new RoomSuggestions(registry, { now: () => watch.clock.now(), limits: this.limits });
    registry.transaction(() => {
      for (const { roomId } of repositories(this.store.db).queue.listOverHistoryLimit(this.limits.maxHistory)) {
        this.queue.pruneHistory(roomId);
        repositories(this.store.db).rooms.updateRoomsSetQueueRevisionById(roomId);
      }
    });
    for (const { id } of repositories(this.store.db).rooms.listRoomsByLiveState()) {
      const record = this.store.get(id);
      this.recoveries.set(id, { ...record.liveState, until: Infinity });
    }
    this.settleDefaultRoom();
    // Storage maintenance; each room's own checkpoint is an effect of its room timer.
    this.timer = setInterval(() => {
      void this.track(this.maintain()).catch(() => {});
    }, 5000);
    this.timer.unref();
  }
  track(promise) {
    this.pending.add(promise);
    promise.then(
      () => this.pending.delete(promise),
      () => this.pending.delete(promise),
    );
    return promise;
  }
  startRecovery(now = this.watch.clock.now()) {
    this.readyAt = now;
    void this.track(this.prepareDefaultRoom().catch(() => {}));
    for (const recovery of this.recoveries.values()) {
      recovery.until = now + this.limits.recoverySeconds * 1000;
      for (const id of recovery.viewers) this.people.reserve(this.store.account(id), recovery.until);
    }
  }
  /**
   * Why an empty room stays, or null when it goes. Rooms are temporary unless someone keeps them: a watch
   * night protects one until it ends, and an unfinished video for a week. A queue alone does not.
   * @returns {'kept'|'night'|'untidied'|'unfinished'|null}
   */
  reason(record) {
    if (this.isDefault(record.id) || record.keepEmpty) return 'kept';
    if (this.watch.events.upcoming(record.id)) return 'night';
    if (record.untidied) return 'untidied';
    if (this.unfinished(record) && this.expiresAt(record) > this.watch.clock.now()) return 'unfinished';
    return null;
  }
  /** The video someone could pick up again, playing or saved. */
  unfinished(record) {
    if (record.bookmark) return unfinished(record.bookmark) ? record.bookmark : undefined;
    const current = this.queue.current(record.id);
    return unfinished(current) ? current : undefined;
  }
  expiresAt(record) {
    return record.lastAccessedAt + UNFINISHED_MS;
  }
  checkCapacity(room, userId) {
    const now = this.watch.clock.now(),
      members = new Set([...room.viewers.values()].map(v => this.store.account(v.userId)));
    for (const saved of room.disconnectedViewers.values())
      if (saved.expires > now) members.add(this.store.account(saved.userId));
    if (room.recovery?.until > now) for (const id of room.recovery.viewers) members.add(this.store.account(id));
    const record = this.store.get(room.roomId),
      maximum = Math.min(record.maxMembers || this.limits.maxMembers, this.limits.maxMembers);
    if (!members.has(userId) && members.size >= maximum) throw failure('Room full; try again when someone leaves', 429);
  }
  async recover(id, actor, current) {
    const recovery = this.recoveries.get(id);
    if (!recovery || recovery.until <= this.watch.clock.now()) return;
    if (actor.guestRoomId && actor.guestRoomId !== id) return;
    const record = this.store.get(id);
    if (record.visibility === 'private' && !Policy.assigned(record, actor.userId) && !this.watch.hub.isAdmin(actor))
      return;
    await this.eligible(actor, current);
    if (!this.opening.has(id)) {
      const opening = (async () => {
        await this.closedLocks.get(id);
        let media;
        try {
          const saved = record.bookmark;
          if (saved) {
            if (!(await this.watch.providers.recorded(saved, { roomId: id })))
              throw failure('The saved media server changed', 409);
            const provider = await this.watch.hub.mediaFor(actor, saved.serverId, { roomId: id });
            media =
              saved.mediaId === 'demo'
                ? this.watch.demoMedia && { ...this.watch.demoMedia, id: 'demo', resources: new Map() }
                : await this.savedSource(provider, saved);
            if (!media || Math.abs(media.duration - saved.duration) > 0.5 || (media.type && media.type !== saved.type))
              throw failure('The saved video changed or is unavailable', 409);
            media.roomServerId = saved.serverId;
          }
          await this.eligible(actor, current);
          if (this.recoveries.get(id) !== recovery || recovery.until <= this.watch.clock.now()) return;
          const latest = this.store.get(id);
          if (latest.checkpointRevision !== record.checkpointRevision || latest.revision !== record.revision)
            throw failure('Room changed during recovery', 409);
          this.watch.create(actor, latest.visibility, latest);
          const room = this.watch.rooms.get(id);
          this.watch.journal(room)?.append({ at: this.watch.clock.now(), kind: 'room.recovered' });
          room.media = media || null;
          room.mediaEntryId = media ? this.queue.current(id)?.id : undefined;
          media = undefined;
          room.position = saved?.position || 0;
          room.state.seekable = !!room.media;
          room.manualPaused = !recovery.wasPlaying;
          room.recovery = recovery;
          if (recovery.night) room.night = recovery.night;
          if (recovery.nightWaits) room.nightWaits = { ...recovery.nightWaits, started: undefined };
          room.hostId = record.creatorId;
          room.hostName = this.registry.canonical(record.creatorId)?.name || 'Host';
          room.initialGate = !!room.media;
          if (room.media) this.watch.beginReadiness(room);
        } finally {
          if (media) await this.watch.providers.stop(media);
        }
      })();
      this.opening.set(id, opening);
      opening.finally(() => this.opening.delete(id)).catch(() => {});
    }
    await this.opening.get(id);
  }
  recoveryState(room) {
    if (!room.recovery) return;
    const present = new Set([...room.viewers.values()].map(v => this.store.account(v.userId)));
    return {
      until: room.recovery.until,
      missing: new Set(room.recovery.viewers.map(id => this.store.account(id)).filter(id => !present.has(id))).size,
    };
  }
  // A recovered room that was playing starts again once everyone it saved is back
  // and ready (the room core's automatic start; no host actor is needed).
  recoveryReady(room) {
    const recovery = room.recovery;
    return (
      !!recovery &&
      recovery.until > this.watch.clock.now() &&
      !!recovery.wasPlaying &&
      !!room.media &&
      !this.recoveryState(room).missing &&
      [...room.viewers.values()].every(v => v.ready && v.version === room.mediaVersion)
    );
  }
  finishRecovery(room) {
    room.recovery = undefined;
    this.recoveries.delete(room.roomId);
  }
  withClosedLock(id, action) {
    const previous = this.closedLocks.get(id) || Promise.resolve();
    const run = previous.then(action);
    const cleanup = () => {
      if (this.closedLocks.get(id) === tail) this.closedLocks.delete(id);
    };
    const tail = run.then(cleanup, cleanup);
    this.closedLocks.set(id, tail);
    return run;
  }
  async maintain(now = this.watch.clock.now()) {
    if (this.stopped || !this.readyAt) return;
    if (!this.defaultId && now >= (this.defaultRoomRetryAt || 0)) void this.prepareDefaultRoom().catch(() => {});
    this.maintainAt = now;
    if (this.maintaining) {
      this.maintainDirty = true;
      return;
    }
    this.maintaining = true;
    this.maintainDirty = true;
    try {
      while (this.maintainDirty && !this.stopped) {
        this.maintainDirty = false;
        const tickNow = this.maintainAt;
        for (const [id, recovery] of this.recoveries)
          if (recovery.until <= tickNow) {
            this.recoveries.delete(id);
            const room = this.watch.rooms.get(id);
            if (room) {
              await this.watch.inRoom(
                room,
                () => {
                  room.recovery = undefined;
                  this.freeze(room);
                },
                undefined,
              );
              if (!room.viewers.size) await this.watch.remove(id);
              else await this.save(room);
            } else {
              repositories(this.store.db).rooms.clearLiveState(id);
              await this.registry.flush();
              await this.deleteEmpty(id);
            }
          }
        for (const { id } of repositories(this.store.db).rooms.listTemporaryRooms(tickNow - UNFINISHED_MS))
          if (!this.closing.has(id)) await this.deleteEmpty(id);
        // Only rooms somebody kept wait this long; the others go by the rules above.
        if (!this.limits.inactiveDays) continue;
        const cutoff = tickNow - this.limits.inactiveDays * 86400000;
        let count = /** @type {{n:number}} */ (repositories(this.store.db).rooms.count()).n;
        for (const { id } of repositories(this.store.db).rooms.listRoomsByLastAccessedAt(cutoff)) {
          if (count <= this.limits.minRetained) break;
          const idle = () => {
            const record = this.saved(id);
            return (
              !!record?.keepEmpty &&
              record.lastAccessedAt <= cutoff &&
              !record.untidied &&
              !this.isDefault(id) &&
              !this.protectedRoom(id)
            );
          };
          if (this.closing.has(id) || !idle()) continue;
          if (await this.destroy(id, idle)) count--;
        }
      }
    } finally {
      this.maintaining = false;
    }
  }
  /** A room's record, or undefined once it is deleted. */
  saved(id) {
    try {
      return this.store.get(id);
    } catch (error) {
      if (error.status === 404) return undefined;
      throw error;
    }
  }
  async deleteEmpty(id) {
    const empty = () => {
      if (this.stopped || this.watch.rooms.has(id) || this.recoveries.has(id) || this.opening.has(id)) return false;
      const record = this.saved(id);
      return !!record && !this.reason(record);
    };
    if (empty()) await this.destroy(id, empty);
  }
  /** Looks again at a closed room whose reason to stay may just have gone. */
  settle(id) {
    if (id && !this.stopped) void this.track(this.deleteEmpty(id)).catch(() => {});
  }
  /**
   * Deletes a closed room with everything published for it. It waits its turn behind the room's other work,
   * which can change the answer, so `still` decides again once nothing else can: reopening and scheduling
   * wait for the same lock. The lock comes before the room's night lane everywhere.
   * @param {string} id @param {() => boolean} still @returns {Promise<boolean>} whether it went
   */
  destroy(id, still) {
    return this.withClosedLock(id, async () => {
      if (!(await this.withdraw(id, still))) return false;
      await this.store.destroy(id);
      return true;
    });
  }
  /** Cancels a room's nights and takes down its posts, inside its closed lock. */
  async withdraw(id, still) {
    if (!still()) return false;
    if ((await this.watch.events?.cancelForRoom?.(id, still)) === false) return false;
    await this.watch.publications?.removeForDeletedRoom?.(id);
    this.watch.onRoomClosed?.(id);
    return true;
  }
  async eligible(actor, current = async () => true) {
    const hub = this.watch.hub;
    if (
      this.stopped ||
      !(await current()) ||
      (!canWatch(hub.access, actor.userId, actor) && !(await hub.admit(actor.userId, actor)))
    ) {
      throw failure('Room access expired; sign in again', 403);
    }
    await hub.refreshAdmin(actor);
    if (this.stopped || !(await current())) throw failure('Room connection changed; retry manually', 403);
  }
  async claimHosts(userId) {
    let lobbyChanged = false;
    for (const id of await this.store.claimHosts(userId)) {
      const room = this.watch.rooms.get(id);
      if (room) {
        lobbyChanged = true;
        await this.watch.inRoom(
          room,
          () => {
            this.apply(room, this.store.get(id));
            room.revision++;
            this.watch.changed(room, { lobby: true });
          },
          undefined,
        );
        void this.watch.coordinator.dispatch(room, { type: 'roles' });
      }
    }
    if (lobbyChanged) this.watch.changed?.(undefined, { lobby: true });
  }
  apply(room, record) {
    const previous = room.saved;
    if (previous && previous.revision > record.revision) {
      if (record.checkpointRevision > previous.checkpointRevision) {
        previous.checkpointRevision = record.checkpointRevision;
        previous.bookmark = record.bookmark;
      }
      if (record.queueRevision > previous.queueRevision) previous.queueRevision = record.queueRevision;
      return;
    }
    if (previous && previous.checkpointRevision > record.checkpointRevision) {
      record = { ...record, checkpointRevision: previous.checkpointRevision, bookmark: previous.bookmark };
    }
    if (previous && previous.queueRevision > record.queueRevision) {
      record = { ...record, queueRevision: previous.queueRevision };
    }
    room.saved = record;
    if (room.slug && record.slug && room.slug !== record.slug) {
      room.previousSlugs ||= new Set();
      room.previousSlugs.add(room.slug);
    }
    Object.assign(room, {
      creatorId: record.creatorId,
      hosts: record.hosts,
      invited: record.invited,
      inviteCode: record.inviteCode,
      permissions: record.permissions,
      name: record.name,
      slug: record.slug,
      ubumfaWord: record.ubumfaWord,
      visibility: record.visibility,
      ownerId: record.creatorId,
    });
  }
  reserve(replacing = false) {
    if (
      new Set([...this.watch.rooms.keys(), ...this.recoveries.keys(), ...this.opening.keys()]).size +
        this.creating -
        (replacing ? 1 : 0) >=
      this.limits.maxOpen
    )
      throw failure('Open room limit reached; close an active room first', 429);
  }
  async create(actor, options, current) {
    if (actor.guestRoomId) throw failure('Guests cannot create rooms', 403);
    await this.eligible(actor, current);
    if (!this.watch.hub.canCreateRooms(actor)) throw failure('Room creation is limited on this server', 403);
    this.reserve();
    this.creating++;
    try {
      const record = await this.store.create(actor.userId, options);
      await this.eligible(actor, current);
      return this.watch.create(actor, record.visibility, record);
    } finally {
      this.creating--;
    }
  }
  // A saved room that stays closed, such as one made for a scheduled watch night.
  async createClosed(actor, options, current) {
    if (actor.guestRoomId) throw failure('Guests cannot create rooms', 403);
    await this.eligible(actor, current);
    if (!this.watch.hub.canCreateRooms(actor)) throw failure('Room creation is limited on this server', 403);
    const record = await this.store.create(actor.userId, options);
    await this.eligible(actor, current);
    return record.id;
  }
  /** The server id this media, or a reference that names its server, is recorded under. */
  identify(media) {
    return this.watch.providers.identify(media);
  }
  async savedSource(provider, saved) {
    try {
      return await provider.prepare(saved.mediaId, 'direct', false, undefined, undefined, { sourceOnly: true });
    } catch (error) {
      if (error.code !== 'MEDIA_UNAVAILABLE') throw error;
      return {
        id: saved.mediaId,
        title: saved.title,
        duration: saved.duration,
        type: saved.type,
        kind: provider.kind,
        resources: new Map(),
        unavailable: true,
        playbackError: error.message,
      };
    }
  }
  /** @param {string} id @param {any} actor @param {any} current @param {{eventKey?: string, eventVersion?: string}} [options] */
  async reopen(id, actor, current, { eventKey, eventVersion } = {}) {
    if (actor.guestRoomId) throw failure('Guests cannot reopen rooms', 403);
    const isDefault = this.isDefault(id);
    await this.eligible(actor, current);
    await this.closing.get(id);
    await this.closedLocks.get(id);
    if (!isDefault) {
      if (this.recoveries.has(id)) await this.recover(id, actor, current);
      this.store.restore(id, actor.userId);
    } else if (eventKey) this.store.restore(id, actor.userId);
    if (eventKey) {
      const { version: eventVersionHash } = require('./room-events');
      const night = this.watch.events?.get(eventKey);
      if (!night || night.roomId !== id) throw failure('That watch night does not belong to this room', 404);
      if (!['scheduled', 'active'].includes(night.state)) throw failure('That watch night is no longer scheduled', 409);
      if (eventVersion && eventVersionHash(night) !== eventVersion)
        throw failure('The watch night changed; refresh before opening', 409);
      if (!this.watch.events.withinShowtimeWindow(night))
        throw failure('You can open a room for a watch night up to 60 minutes before its scheduled start', 409);
      // Before the room opens, rather than after.
      if (night.state !== 'active') this.watch.events.liveClash(night, actor);
    }
    if (isDefault) {
      await this.openDefaultRoom(actor, current);
      if (eventKey)
        await this.watch.events?.activateForShowtime?.(id, eventKey, { expectedVersion: eventVersion, actor });
      return id;
    }
    const existing = this.watch.rooms.get(id);
    if (existing && !existing.frozen) {
      if (eventKey)
        await this.watch.events?.activateForShowtime?.(id, eventKey, { expectedVersion: eventVersion, actor });
      return id;
    }
    if (!this.opening.has(id)) {
      this.reserve(!!existing);
      const opening = (async () => {
        if (existing) await this.watch.remove(id);
        const record = this.store.restore(id, actor.userId),
          saved = record.bookmark;
        let media,
          adopted = false;
        try {
          if (saved) {
            if (!(await this.watch.providers.recorded(saved, { roomId: id })))
              throw failure('This room belongs to another media server; choose a new video');
            if (saved.mediaId === 'demo') {
              if (!this.watch.demoMedia) throw failure('The saved test video is unavailable');
              media = { ...this.watch.demoMedia, id: 'demo', resources: new Map() };
            } else {
              const provider = await this.watch.hub.mediaFor(actor, saved.serverId, { roomId: id });
              media = await this.savedSource(provider, saved);
            }
            if (Math.abs(media.duration - saved.duration) > 0.5 || (media.type && media.type !== saved.type)) {
              throw failure(
                'The saved video changed. Clear its saved video in room settings before choosing it again.',
              );
            }
            media.roomServerId = saved.serverId;
          }
          await this.eligible(actor, current);
          const latest = this.store.restore(id, actor.userId);
          if (latest.revision !== record.revision || latest.checkpointRevision !== record.checkpointRevision)
            throw failure('The saved room changed; reopen it again');
          const opened = this.watch.create(actor, latest.visibility, latest),
            room = this.watch.rooms.get(opened);
          room.media = media || null;
          room.mediaEntryId = media ? this.queue.current(id)?.id : undefined;
          room.position = Math.min(saved?.position || 0, media?.duration || 0);
          room.state.seekable = !!media;
          room.state.paused = true;
          room.manualPaused = true;
          if (media) {
            room.initialGate = true;
            this.watch.beginReadiness(room);
          }
          adopted = true;
          if (eventKey) {
            await this.watch.events?.activateForShowtime?.(opened, eventKey, { expectedVersion: eventVersion, actor });
          }
          return opened;
        } finally {
          if (media && !adopted) await this.watch.providers.stop(media);
        }
      })();
      this.opening.set(id, opening);
      opening.then(
        () => this.opening.delete(id),
        () => this.opening.delete(id),
      );
    }
    const opened = await this.opening.get(id);
    await this.eligible(actor, current);
    this.store.restore(id, actor.userId);
    return opened;
  }
  isOpen(id) {
    const room = this.watch.rooms.get(id);
    return this.recoveries.has(id) || (!!room && !room.frozen);
  }
  /**
   * The saved queues someone can go back to: unfinished videos first, then rooms waiting for a watch night,
   * then rooms that stay. The default room and open temporary rooms are in the list of rooms instead.
   * @param {any} actor @param {{offset?: number, limit?: number, current?: () => Promise<boolean>}} [options]
   */
  async list(actor, { offset = 0, limit = 50, current } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw failure('Invalid room page', 400);
    if (actor.guestRoomId) return { rooms: [], total: 0, unfinished: 0, kept: 0, old: 0, live: [] };
    await this.years(this.savedEntries(actor).all.slice(offset, offset + limit), actor, current);
    // Read again: what this person may see can change while the years load.
    const { all, groups, live, old } = this.savedEntries(actor);
    return {
      rooms: all.slice(offset, offset + limit).map(entry => this.savedRow(entry, actor)),
      total: all.length,
      unfinished: groups.unfinished.length,
      kept: groups.kept.length,
      old,
      live,
      suggestedName: this.store.suggestedName(actor.userId),
      ...(this.limits.inactiveDays ? { inactiveDays: this.limits.inactiveDays } : {}),
    };
  }
  /** Loads the years the rows name, so the rows themselves are read in one go. */
  async years(entries, actor, current) {
    await Promise.all(
      entries.map(entry => {
        const { shown, hidden } = this.savedTitle(entry, actor);
        return shown && !hidden && this.watch.cards.year(entry.record.id, shown);
      }),
    );
    if (current && !(await current())) throw failure('Room access changed', 403);
  }
  savedEntries(actor) {
    const groups = { unfinished: [], night: [], kept: [] };
    // Not saved for later, but still theirs to schedule in: the default room and open rooms nobody kept.
    const live = [];
    let old = 0;
    for (const record of this.store.assigned(actor.userId)) {
      if (this.isDefault(record.id)) {
        live.push({ id: record.id, name: record.name });
        continue;
      }
      if (this.tidies(record, actor) && !this.protectedRoom(record.id)) old++;
      const reason = this.reason(record),
        open = this.isOpen(record.id);
      if (open && !['kept', 'night'].includes(reason)) {
        live.push({ id: record.id, name: record.name });
        continue;
      }
      // Nothing left to come back to: it is about to go.
      if (!reason) continue;
      const group =
        reason === 'night'
          ? 'night'
          : reason === 'kept' || (record.untidied && !this.unfinished(record))
            ? 'kept'
            : 'unfinished';
      groups[group].push({ record, group, open });
    }
    return { all: [...groups.unfinished, ...groups.night, ...groups.kept], groups, live, old };
  }
  /** The title a saved room shows, and whether Mystery hides it from this person. */
  savedTitle({ record, group }, actor) {
    const { id } = record,
      resume = this.unfinished(record),
      night = group === 'night' ? this.watch.events.forRoom(id)[0] : undefined,
      pending = night ? this.watch.events.lineupEntries(night) : this.queue.pending(id),
      shown = resume || pending[0],
      concealed = !!shown && this.mystery.hides(record, actor, night || this.mystery.night(id));
    // A title that has already started stays named under Mystery.
    const hidden = concealed && !(resume && this.mystery.shown(this.queue.current(id)));
    return { resume, night, pending, shown, hidden };
  }
  /** One saved room: what to resume, or what plays next. A hidden lineup is only counted. */
  savedRow({ record, group, open }, actor) {
    const { id } = record,
      admin = this.watch.hub.isAdmin(actor),
      { resume, night, pending, shown, hidden } = this.savedTitle({ record, group }, actor);
    return {
      id,
      name: record.name,
      slug: record.slug,
      visibility: record.visibility,
      group,
      active: open,
      ...(record.creatorId === this.store.account(actor.userId)
        ? {}
        : { creatorName: this.registry.canonical(record.creatorId)?.name || 'Room member' }),
      ...(shown ? { title: hidden ? MYSTERY_TITLE : this.watch.cards.title(shown) } : {}),
      ...(shown && !hidden && shown.mediaId !== 'demo'
        ? { art: { item: shown.mediaId, type: shown.type, server: shown.serverId } }
        : {}),
      ...(resume && !hidden
        ? { position: resume.position, remaining: Math.max(0, resume.duration - resume.position) }
        : {}),
      queued: pending.length,
      ...(night
        ? {
            night: {
              title: night.title,
              start: night.start,
              ...(this.watch.events.missed(night) ? { missed: true } : {}),
            },
          }
        : {}),
      lastAccessedAt: record.lastAccessedAt,
      ...(group === 'unfinished' && !record.untidied ? { expiresAt: this.expiresAt(record) } : {}),
      canKeep: !record.keepEmpty && (admin || Policy.allowed(record, actor.userId, 'roomSettings')),
      canDelete: admin || Policy.allowed(record, actor.userId, 'deleteRoom'),
    };
  }
  /** Whether this person decides if a room from before rooms were temporary stays. */
  tidies(record, actor) {
    return record.untidied && (this.watch.hub.isAdmin(actor) || record.creatorId === this.store.account(actor.userId));
  }
  /** Rooms the tidy-up may not delete: someone is in one, or a watch night needs it. */
  protectedRoom(id) {
    return this.watch.rooms.has(id) || this.isOpen(id) || this.opening.has(id) || this.watch.events.upcoming(id);
  }
  /** The old rooms this person can choose between. */
  async old(actor, current) {
    if (actor.guestRoomId) return { rooms: [] };
    const entries = () =>
      this.store
        .assigned(actor.userId)
        .filter(record => this.tidies(record, actor) && !this.protectedRoom(record.id))
        .map(record => ({ record, group: 'old', open: false }));
    await this.years(entries(), actor, current);
    return {
      rooms: entries()
        .map(entry => {
          const row = this.savedRow(entry, actor);
          // An administrator deletes someone else's room only by choosing to.
          return { ...row, suggested: entry.record.keepEmpty || !!row.creatorName };
        })
        .sort((a, b) => Number(!!a.creatorName) - Number(!!b.creatorName)),
    };
  }
  /**
   * The one-time tidy-up: keeps the chosen old rooms and deletes the others named. Rooms that opened or
   * gained a watch night since are kept. A room not named stays undecided.
   */
  async tidy(actor, { keep = [], remove = [] } = {}, current = async () => true) {
    if (actor.guestRoomId) throw failure('Guests cannot change rooms', 403);
    const ids = [keep, remove].flat();
    if (!Array.isArray(keep) || !Array.isArray(remove) || ids.some(id => typeof id !== 'string'))
      throw failure('Choose which rooms to keep', 400);
    if (new Set(ids).size !== ids.length) throw failure('A room can’t be both kept and deleted', 400);
    await this.eligible(actor, current);
    const pending = id => {
      const record = this.store.get(id);
      if (!this.watch.hub.isAdmin(actor) && record.creatorId !== this.store.account(actor.userId))
        throw failure('Only a room’s creator can tidy it up', 403);
      return record.untidied;
    };
    const known = list =>
      list.filter(id => {
        try {
          return pending(id);
        } catch (error) {
          // Deleted meanwhile, from another tab or by an administrator.
          if (error.status === 404) return false;
          throw error;
        }
      });
    const kept = known(keep),
      doomed = known(remove);
    const guarded = this.store
      .assigned(actor.userId)
      .filter(record => this.tidies(record, actor) && this.protectedRoom(record.id))
      .map(record => record.id);
    let deleted = 0,
      saved = 0;
    const saving = new Set([...kept, ...guarded]);
    for (const id of doomed) {
      if (!(await current())) throw failure('Room connection changed', 403);
      if (await this.destroy(id, () => !!known([id]).length && !this.protectedRoom(id))) deleted++;
      else if (known([id]).length) saving.add(id);
    }
    // Keeping a room counts as using it, so old age does not delete it straight after.
    // Each waits its turn behind anyone deleting it, and counts only if it is still there.
    for (const id of saving) {
      const kept = await this.withClosedLock(id, () => {
        if (!known([id]).length) return false;
        this.registry.transaction(() => {
          const { rooms } = repositories(this.store.db);
          rooms.updateRoomsSetKeepEmptyById(1, this.store.now(), id);
          rooms.updateRoomsSetRevisionById(id);
        });
        return true;
      });
      if (!kept) continue;
      saved++;
      const room = this.watch.rooms.get(id);
      if (room) await this.watch.inRoom(room, () => this.apply(room, this.store.get(id)), undefined);
    }
    await this.registry.flush();
    return { kept: saved, deleted };
  }
  participants(id) {
    const record = this.store.get(id),
      room = this.watch.rooms.get(id);
    const now = this.watch.clock.now();
    const activeAndRecovering = [
      ...(room?.viewers.values() || []),
      ...[...(room?.disconnectedViewers.values() || [])].filter(viewer => viewer.expires > now),
    ];
    const here = new Set(activeAndRecovering.map(viewer => viewer.userId));
    // Someone assigned in configuration isn't listed until they have actually signed in.
    const known = userId => here.has(userId) || !!this.registry.canonical(userId)?.signedInAt;
    return [...new Set([record.creatorId, ...record.hosts, ...here])].filter(known).map(userId => ({
      id: userId,
      name: this.registry.canonical(userId)?.name || 'Room member',
      role: Policy.role(record, userId),
      explicitHost: record.hosts.includes(userId),
      ...(room?.viewers.get(room.hostViewerId)?.userId === userId ? { runningPlayback: true } : {}),
      present: [...(room?.viewers.values() || [])].some(viewer => viewer.userId === userId),
      // guest: the name is not verified. passGuest: in this room through a pass, so never a host.
      ...(this.registry.isGuest?.(userId) ? { guest: true } : {}),
      ...(record.guests?.includes(userId) ? { passGuest: true } : {}),
    }));
  }
  summary(id, actor) {
    const record = this.store.get(id),
      room = this.watch.rooms.get(id),
      hiding = this.mystery.hiding(id, actor, { room }),
      hidden = this.mystery.hiddenFor(id, actor, { room }),
      summary = this.queue.summary(id, { hiding }),
      queueSummary =
        hiding && !hidden ? this.mystery.pastView({ roomId: id }, { queueSummary: summary }).queueSummary : summary;
    const person = userId => ({
      id: userId,
      name: this.registry.canonical(userId)?.name || 'Room member',
      ...(this.registry.isGuest?.(userId) ? { guest: true } : {}),
      ...(record.guests?.includes(userId) ? { passGuest: true } : {}),
    });
    const candidates = [
      ...new Set([
        record.creatorId,
        ...record.hosts,
        ...[...(room?.viewers.values() || [])].map(viewer => viewer.userId),
      ]),
    ];
    const viewerList = [...new Set([...(room?.viewers.values() || [])].map(viewer => viewer.userId))].map(person);
    const viewers =
      room && !room.frozen ? syncQualityParticipants(room, viewerList, this.watch.clock.now()) : viewerList;
    if (!(this.watch.hub.isAdmin(actor) || Policy.allowed(record, actor.userId, 'roomSettings')))
      for (const viewer of viewers) for (const session of viewer.syncQuality?.sessions || []) delete session.health;
    return {
      id,
      createdAt: record.createdAt,
      lastAccessedAt: record.lastAccessedAt,
      keepEmpty: record.keepEmpty,
      maxMembers: record.maxMembers,
      pauseOnBuffering: !!(record.pauseOnBuffering ?? this.watch.hub.config.pauseOnBuffering),
      mystery: record.mystery,
      canMystery: !actor.guestRoomId && (this.watch.hub.isAdmin(actor) || Policy.assigned(record, actor.userId)),
      serverMaxMembers: this.limits.maxMembers,
      ...(record.keepEmpty ? {} : { unfinishedDays: UNFINISHED_MS / 86400000 }),
      defaultRoom: this.isDefault(id),
      name: record.name,
      slug: record.slug,
      visibility: record.visibility,
      revision: record.revision,
      active: !!room && !room.frozen,
      hasLiveRoom: !!room,
      epoch: room?.epoch,
      hasBookmark: !!record.bookmark,
      creator: person(record.creatorId),
      hosts: record.hosts.map(person),
      candidates: candidates.map(person),
      viewers,
      actorId: actor.userId,
      allHosts: !!record.permissions.allHosts,
      canSetAllHosts: record.creatorId === actor.userId && !actor.guestRoomId,
      pendingHosts: this.store.pendingHosts(id),
      role: Policy.role(record, actor.userId),
      permissions: record.permissions,
      invite: this.inviteSummary(record, actor),
      autoplay: { enabled: record.autoplay },
      queueSummary: hidden ? this.mystery.queueSummary(id, queueSummary) : queueSummary,
      mediaId:
        hidden && !this.mystery.revealedEntry(id, queueSummary.current?.id) ? undefined : record.bookmark?.mediaId,
      capabilities: Object.fromEntries(
        [...Policy.CAPABILITIES, ...Policy.CREATOR_ONLY].map(key => [
          key,
          this.isDefault(id) && key === 'transferCreator'
            ? false
            : this.isDefault(id) && key === 'deleteRoom'
              ? this.watch.hub.isAdmin(actor) || record.creatorId === actor.userId
              : this.watch.hub.isAdmin(actor) || Policy.allowed(record, actor.userId, key),
        ]),
      ),
    };
  }
  async edit(id, actor, revision, change, current) {
    if (actor.guestRoomId) throw failure('Guests cannot edit room settings', 403);
    await this.eligible(actor, current);
    if (this.isDefault(id)) {
      if (change?.action === 'keepEmpty') throw failure('The default room is always kept', 403);
      if (change?.action === 'visibility') throw failure('The default room is always public', 403);
      if (change?.action === 'creator.transfer')
        throw failure('The default room’s creator is set in server configuration', 403);
      if (change?.action === 'delete') throw failure('The default room can be reset but not deleted', 403);
      if (change?.action === 'reset') return this.resetDefaultRoom(id, actor, revision, current);
    }
    const room = this.watch.rooms.get(id);
    if (change?.action === 'bookmark.clear' && room) throw failure('Close the room before clearing its saved video');
    await this.metadata(id, actor);
    if (!(await current())) throw failure('Room connection changed', 403);
    if (change?.action === 'host.pending.add') {
      if (!this.watch.hub.isAdmin(actor) && !Policy.allowed(this.store.get(id), actor.userId, 'addHosts'))
        throw failure('Add hosts permission required', 403);
      const candidate = await this.watch.hub.directory.candidate(change.provider, change.subject);
      await this.eligible(actor, current);
      await this.metadata(id, actor);
      change = { ...change, name: candidate.name };
    }
    if (change?.action === 'guests.allow' && !this.watch.hub.canAllowGuests(this.store.get(id), actor))
      throw failure('You can’t change whether this room allows guests', 403);
    if (
      ['invite.reroll', 'guests.allow', 'guests.removeAll', 'invite.revoke'].includes(change?.action) &&
      actor.guestRoomId
    )
      throw failure('Guests can’t change the room invite', 403);
    if (change?.action === 'delete') {
      this.store.checkEdit(id, actor.userId, revision, change);
      this.recoveries.delete(id);
      if (room) await this.watch.remove(id, false);
      await this.eligible(actor, current);
      return this.withClosedLock(id, async () => {
        this.store.checkEdit(id, actor.userId, revision, change);
        const closed = () => !this.watch.rooms.has(id) && !this.opening.has(id);
        if (!(await this.withdraw(id, closed))) throw failure('The room opened again; close it before deleting it');
        await this.store.edit(id, actor.userId, revision, change);
        return { deleted: true };
      });
    }
    const runEdit = async () => {
      const record = await this.store.edit(id, actor.userId, revision, change);
      // Removing guests or revoking an invite takes effect at once, through the kick notice.
      if (change.action === 'guests.removeAll') await this.watch.hub.endGuestSessions(id);
      if (change.action === 'invite.revoke') await this.removeFromRoom(id, [this.store.account(change.userId)]);
      if (room && change.action === 'pauseOnBuffering') {
        await this.watch.inRoom(
          room,
          () => {
            this.apply(room, record);
            this.recordEdit(room, actor, change);
            room.revision++;
            if (room.bufferingViewerId && !(room.saved.pauseOnBuffering ?? this.watch.hub.config.pauseOnBuffering)) {
              const action = room.waitingForHost ? 'media.pause' : 'media.play';
              applyTimelineCommand(room, { action }, { now: this.watch.clock.now() });
              this.watch.review(room);
            }
          },
          undefined,
        );
        this.watch.publications?.notify?.(id);
        return this.summary(id, actor);
      }
      if (room && this.watch.rooms.get(id) === room) {
        await this.watch.inRoom(
          room,
          () => {
            this.apply(room, record);
            this.recordEdit(room, actor, change);
            room.revision++;
            this.watch.changed(room, { lobby: true });
            if (change.action === 'autoplay') this.watch.cancelAutoplay(room);
          },
          undefined,
        );
        if (change.action === 'visibility') {
          void this.watch.coordinator.dispatch(room, { type: 'visibility' });
        } else if (!['autoplay', 'rename', 'keepEmpty', 'maxMembers', 'mystery'].includes(change.action)) {
          void this.watch.coordinator.dispatch(room, { type: 'roles' });
        }
      }
      if (['invite.reroll', 'guests.removeAll', 'guests.allow'].includes(change.action)) {
        this.watch.events?.inviteChanged?.(id);
      }
      this.watch.publications?.notify?.(id);
      if (!room && change.action === 'keepEmpty') this.settle(id);
      return this.summary(id, actor);
    };
    return room ? runEdit() : this.withClosedLock(id, runEdit);
  }
  /** Records a declared journal entry for a room settings or role edit inside the mailbox. */
  recordEdit(room, actor, change) {
    if (!room || !change?.action) return;
    const action = change.action;
    if (action === 'visibility') {
      this.watch.record(room, {
        kind: 'room.visibility',
        actor,
        audience: 'roomSettings',
        data: { visibility: change.visibility },
      });
    } else if (action === 'guests.allow') {
      this.watch.record(room, {
        kind: 'room.guests',
        actor,
        audience: 'roomSettings',
        data: { allowGuests: !!change.allowGuests },
      });
    } else if (action === 'guests.removeAll') {
      this.watch.record(room, {
        kind: 'room.guests',
        actor,
        audience: 'roomSettings',
        data: { removedAll: true },
      });
    } else if (action === 'invite.reroll') {
      this.watch.record(room, {
        kind: 'room.invite',
        actor,
        audience: 'roomSettings',
        data: { rerolled: true },
      });
    } else if (action === 'invite.revoke') {
      const targetName = this.registry.canonical(change.userId)?.name || 'Participant';
      this.watch.record(room, {
        kind: 'room.invite',
        actor,
        audience: 'roomSettings',
        data: { revoked: { id: change.userId, name: targetName } },
      });
    } else if (action === 'permissions') {
      this.watch.record(room, {
        kind: 'room.permissions',
        actor,
        audience: 'roomSettings',
        data: { ...(change.preset ? { preset: change.preset } : {}) },
      });
    } else if (['rename', 'keepEmpty', 'maxMembers', 'pauseOnBuffering', 'autoplay', 'mystery'].includes(action)) {
      this.watch.record(room, {
        kind: 'room.settings',
        actor,
        audience: 'roomSettings',
        data: { setting: action },
      });
    } else if (['host.add', 'host.remove', 'host.relinquish', 'creator.transfer'].includes(action)) {
      const targetId = change.userId || (action === 'host.relinquish' ? actor.userId : undefined);
      const targetName = targetId ? this.registry.canonical(targetId)?.name || 'Participant' : undefined;
      this.watch.record(room, {
        kind: 'people.role',
        actor,
        data: {
          change: action,
          ...(targetId ? { target: { id: targetId, name: targetName } } : {}),
        },
      });
    }
  }
  // Removes these accounts' viewers from a live room with the ordinary kick notice.
  async removeFromRoom(id, userIds) {
    const room = this.watch.rooms.get(id);
    if (!room) return;
    for (const [viewerId, viewer] of [...room.viewers])
      if (userIds.includes(viewer.userId)) {
        viewer.watchSocket?.watchKick?.(id);
        await this.watch.leave(room, viewer.actor, viewerId, 'kicked');
      }
  }
  inviteSummary(record, actor) {
    const hub = this.watch.hub,
      host = hub.isAdmin(actor) || Policy.role(record, actor.userId) !== 'viewer';
    return {
      code: record.inviteCode,
      url: hub.config.publicUrl + '/join/' + record.inviteCode,
      allowGuests: record.allowGuests,
      guestsEnabled: !!hub.guestsEnabled(),
      canAllowGuests: !!hub.canAllowGuests(record, actor),
      canManage: host && !actor.guestRoomId,
      invited:
        record.visibility === 'private' && host
          ? record.invited.map(userId => ({ id: userId, name: this.registry.canonical(userId)?.name || 'Room member' }))
          : [],
    };
  }
  async metadata(id, actor) {
    if (actor.guestRoomId && actor.guestRoomId !== id) throw failure('Room unavailable', 403);
    const record = this.store.get(id);
    if (Policy.assigned(record, actor.userId) || this.watch.hub.isAdmin(actor)) return;
    const room = this.watch.rooms.get(id);
    if (!room || !(await this.watch.canView(room, actor))) throw failure('Room unavailable', 403);
  }
  /**
   * @param {string} id
   * @param {any} actor
   * @param {number} epoch
   * @param {() => Promise<boolean>} current
   * @param {{completeEvent?: boolean, eventKey?: string, eventVersion?: string}} [options]
   */
  async closeRoom(id, actor, epoch, current, { completeEvent = false, eventKey, eventVersion } = {}) {
    if (actor.guestRoomId) throw failure('Guests cannot close rooms', 403);
    if (this.isDefault(id)) throw failure('The default room stays open; use Reset room', 403);
    await this.eligible(actor, current);
    await this.metadata(id, actor);
    const room = this.watch.rooms.get(id);
    if (!room || room.epoch !== epoch) throw failure('Room changed; refresh before closing');
    if (!this.watch.hub.authorize(actor, room, 'closeRoom').ok) throw failure('Room close permission required', 403);
    if (!(await current()) || this.watch.rooms.get(id) !== room || room.epoch !== epoch)
      throw failure('Room connection changed');
    if (completeEvent) {
      const targetKey = eventKey || room.night;
      if (!targetKey || (room.night && room.night !== targetKey))
        throw failure('No matching active watch night to complete', 409);
      await this.watch.events?.completeForClose?.(id, { eventKey: targetKey, eventVersion });
    }
    await this.watch.remove(id);
    return { ok: true };
  }
  freeze(room, at = this.watch.clock.now()) {
    this.watch.cancelAutoplay(room);
    room.position = this.watch.position(room, Math.max(room.changedAt, at));
    room.changedAt = this.watch.clock.now();
    room.pauseAt = room.startAt = undefined;
    room.state.paused = true;
    room.manualPaused = true;
    room.revision++;
    this.watch.changed(room);
  }
  isDefault(id) {
    return !!id && id === this.defaultId;
  }
  /** The default room starts with everyone in control: server defaults for hosts, playback and queue for viewers. */
  defaultRoomPermissions() {
    return { ...Policy.policy(this.store.defaults), viewer: Policy.preset('queue').viewer };
  }
  /** The accounts room administration assigns as the default room's hosts. */
  defaultRoomHosts(leaderId) {
    const { roomAdministrators: admins } = this.watch.hub.config;
    return [
      ...new Set([
        ...(admins?.discord || []).map(
          subject => this.registry.resolve('discord', subject, 'Assigned account', false).id,
        ),
        ...(admins?.plex || []).map(subject => this.registry.resolve('plex', subject, 'Assigned account', false).id),
        ...(admins?.identities || []).map(
          entry => this.registry.resolve(entry.provider, entry.subject, 'Assigned account', false).id,
        ),
      ]),
    ].filter(id => id !== leaderId);
  }
  /**
   * Creates or updates the default room's record from configuration, once. Runs at startup and never
   * from reading rooms. A leader who needs a media source to identify is asked for only until the
   * room exists; after that the record remembers them, so an outage can't block entry.
   * @param {any} [lookedUp] the token owner, when `prepareDefaultRoom` had to ask
   * @returns {boolean} whether the room is settled
   */
  settleDefaultRoom(lookedUp) {
    const hub = this.watch.hub;
    if (!hub.config.defaultRoom || this.defaultId) return true;
    let id = this.registry.meta('defaultRoomId');
    let record;
    if (id) {
      try {
        record = this.store.get(id);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    const leader = hub.configuredRoomLeader() || lookedUp;
    if (!record && !leader) return false;
    const leaderId = leader?.id || record.creatorId,
      hosts = this.defaultRoomHosts(leaderId),
      previous = JSON.parse(this.registry.meta('defaultRoomHosts') || '[]');
    this.registry.transaction(() => {
      const rooms = repositories(this.store.db).rooms;
      if (!record) {
        id = this.store.insert(leaderId, {
          name: DEFAULT_ROOM_NAME,
          isCustom: true,
          visibility: 'public',
          keepEmpty: true,
          reserved: true,
          permissions: this.defaultRoomPermissions(),
        });
        this.registry.meta('defaultRoomId', id);
      } else if (record.creatorId !== leaderId) rooms.updateRoomsSetCreatorIdById(leaderId, id);
      for (const host of hosts) if (!previous.includes(host)) rooms.insertRoomHosts(id, host);
      for (const host of previous) if (!hosts.includes(host)) rooms.deleteRoomHostsByRoomIdUserId(id, host);
      rooms.updateRoomsApplyDefaultRoomRules(id);
      this.registry.meta('defaultRoomHosts', JSON.stringify(hosts));
    });
    this.defaultId = id;
    void this.track(this.registry.flush());
    return true;
  }
  /** Settles the default room when that takes asking a media source, as a first start on Plex can. */
  async prepareDefaultRoom() {
    if (this.settleDefaultRoom() || this.stopped) return;
    this.defaultRoomRetryAt = this.watch.clock.now() + DEFAULT_ROOM_RETRY_MS;
    try {
      this.settleDefaultRoom(await this.watch.hub.tokenOwnerRoomLeader());
    } catch (error) {
      if (!this.defaultRoomFailed)
        this.watch.hub.logger.warn('Room', 'The default room is waiting for its leader: ' + error.message);
      this.defaultRoomFailed = true;
      throw error;
    }
    await this.registry.flush();
    if (this.defaultId) this.watch.changed(undefined, { lobby: true });
  }
  /** Reaches the room someone is joining, opening it when it needs that. */
  enter(id, actor, current) {
    return this.isDefault(id) ? this.openDefaultRoom(actor, current) : this.recover(id, actor, current);
  }
  /**
   * Opens the default room's live state for whoever arrives first. Anyone admitted may: it needs no
   * assigned host, and a saved video that can't be reached leaves a note in the room instead of
   * keeping people out of it.
   */
  async openDefaultRoom(actor, current = async () => true) {
    const id = this.defaultId;
    if (!id) throw failure('The room isn’t ready yet; try again shortly', 503);
    await this.eligible(actor, current);
    await this.closing.get(id);
    await this.closedLocks.get(id);
    if (this.recoveries.has(id) && !this.watch.rooms.has(id)) {
      try {
        await this.recover(id, actor, current);
      } catch (error) {
        if (error.status === 403) throw error;
      }
    }
    if (!this.watch.rooms.has(id)) {
      if (!this.opening.has(id)) {
        const opening = this.adoptDefaultRoom(id, actor);
        this.opening.set(id, opening);
        opening.then(
          () => this.opening.delete(id),
          () => this.opening.delete(id),
        );
      }
      await this.opening.get(id);
    }
    await this.eligible(actor, current);
    return id;
  }
  async adoptDefaultRoom(id, actor) {
    const record = this.store.get(id),
      leader = this.registry.canonical(record.creatorId);
    this.watch.create(actor, record.visibility, record);
    const room = this.watch.rooms.get(id);
    room.hostId = record.creatorId;
    room.hostName = leader?.signedInAt ? leader.name : 'Host';
    room.recovery = this.recoveries.get(id);
    if (record.bookmark) {
      const saved = record.bookmark;
      let media,
        adopted = false;
      try {
        if (await this.watch.providers.recorded(saved, { roomId: id })) {
          const provider = await this.watch.hub.mediaFor(actor, saved.serverId, { roomId: id });
          media =
            saved.mediaId === 'demo'
              ? this.watch.demoMedia && { ...this.watch.demoMedia, id: 'demo', resources: new Map() }
              : await this.savedSource(provider, saved);
          if (!media || Math.abs(media.duration - saved.duration) > 0.5 || (media.type && media.type !== saved.type)) {
            room.saveError = 'The saved video could not be restored. Choose media after checking library access.';
          } else {
            room.media = media;
            room.mediaEntryId = this.queue.current(id)?.id;
            room.position = Math.min(saved.position, media.duration);
            media.roomServerId = saved.serverId;
            room.state.seekable = true;
            room.state.paused = true;
            room.manualPaused = true;
            room.initialGate = true;
            this.watch.beginReadiness(room);
            adopted = true;
          }
        } else {
          room.saveError = 'The saved video could not be restored. Choose media after checking library access.';
        }
      } catch {
        room.saveError = 'The saved video could not be restored. Choose media after checking library access.';
      } finally {
        if (media && !adopted) await this.watch.providers.stop(media);
      }
    }
    return id;
  }
  async resetDefaultRoom(id, actor, revision, current) {
    const record = this.store.get(id),
      room = this.watch.rooms.get(id);
    if (!this.watch.hub.isAdmin(actor) && record.creatorId !== actor.userId)
      throw failure('Room creator rights required to reset', 403);
    if (revision !== record.revision) throw failure('Room changed; refresh before resetting');
    if (!(await current())) throw failure('Room access changed', 403);
    // Reserve the live room in its mailbox; the reset is written outside and applied back inside.
    const reserve = () => {
      if (room.transition) throw failure('Wait for the current queue or media operation before resetting');
      room.transition = { kind: 'media' };
      this.freeze(room);
      this.watch.invalidateControls(room);
      return true;
    };
    if (room && !(await this.watch.inRoom(room, reserve, false)))
      throw failure('Room changed; refresh before resetting');
    try {
      await this.watch.events?.cancelForRoom?.(id);
      await this.watch.publications?.removeForDeletedRoom?.(id);
      this.watch.onRoomClosed?.(id);
      if (room) await room.saving?.catch(() => {});
      const hosts = this.defaultRoomHosts(record.creatorId);
      this.registry.transaction(() => {
        const repos = repositories(this.store.db);
        repos.rooms.deleteRoomEventsByRoomId(id);
        this.suggestions.purgeWithin(id);
        repos.rooms.deleteRoomInvitesByRoomId(id);
        repos.rooms.deleteRoomInviteBlocksByRoomId(id);
        repos.queue.deleteRoomProgressByRoomId(id);
        repos.queue.deleteQueueEntriesByRoomId(id);
        repos.rooms.deleteRoomHostsByRoomId(id);
        repos.rooms.deleteRoomHostGrantsByRoomId(id);
        repos.rooms.deleteRoomJournalByRoomId(id);
        for (const host of hosts) repos.rooms.insertRoomHosts(id, host);
        this.registry.meta('defaultRoomHosts', JSON.stringify(hosts));
        repos.rooms.resetRoom(
          JSON.stringify(this.defaultRoomPermissions()),
          DEFAULT_ROOM_NAME,
          deduplicateSlug(this.store.db, ubumfa.slugify(DEFAULT_ROOM_NAME), id),
          newInviteCode(this.store.db),
          id,
        );
      });
      await this.registry.flush();
      this.recoveries.delete(id);
      await this.watch.hub.endGuestSessions?.(id);
      if (room) await this.watch.inRoom(room, () => this.resetLive(room, id), undefined);
      return this.summary(id, actor);
    } finally {
      if (room?.transition?.kind === 'media') room.transition = undefined;
    }
  }
  /** Applies a written reset to the live room, inside its mailbox. */
  resetLive(room, id) {
    this.finishRecovery(room);
    const old = room.media;
    this.watch.dropMedia(room, 'room-reset');
    room.media = null;
    room.mediaEntryId = undefined;
    room.night = room.nightWaits = undefined;
    void this.watch.providers.stop(old);
    room.position = 0;
    room.mediaVersion = require('node:crypto').randomUUID();
    room.initialGate = false;
    room.bufferingViewerId = undefined;
    room.state.seekable = false;
    room.readinessVersion = undefined;
    room.readinessStartAt = undefined;
    room.readinessTimedOut = undefined;
    room.endedVersion = undefined;
    room.endingOffer = undefined;
    room.endingMeta = undefined;
    room.autoplayError = undefined;
    room.saveError = undefined;
    this.watch.journal(room)?.clear();
    room.journalSavedSeq = 0;
    this.apply(room, this.store.get(id));
    void this.watch.coordinator.dispatch(room, { type: 'roles', invalidate: false });
  }
  savedSelectionChanged(room) {
    return room.retainedEntryId !== undefined && room.retainedEntryId !== (this.queue.current(room.roomId)?.id || null);
  }
  // Queue edits keep the old source and reconnect reservations until a host actually
  // returns. Prepare its new saved selection before replacing that retained snapshot.
  async restoreSavedSelection(room, actor, current, signal) {
    if (!room.viewers.size && room.transition) throw failure('Wait for the current queue operation');
    if (!this.savedSelectionChanged(room)) {
      delete room.retainedEntryId;
      return;
    }
    const watch = this.watch;
    const work = await watch.inRoom(
      room,
      () => {
        if (room.viewers.size) throw failure('Room unavailable or private', 403);
        if (room.transition) throw failure('Wait for the current queue operation');
        room.transition = { kind: 'media' };
        return watch.startMediaWork(
          room,
          async work => {
            const record = this.store.get(room.roomId),
              saved = record.bookmark;
            let media,
              adopted = false;
            try {
              if (saved) {
                if (!(await watch.providers.recorded(saved, { roomId: room.roomId })))
                  throw failure('The saved media server changed');
                if (saved.mediaId === 'demo') {
                  if (!watch.demoMedia) throw failure('The saved test video is unavailable');
                  media = { ...watch.demoMedia, id: 'demo', resources: new Map() };
                } else {
                  const provider = await watch.hub.mediaFor(actor, saved.serverId, { roomId: room.roomId });
                  media = await this.savedSource(provider, saved);
                  if (
                    (await watch.hub.mediaFor(actor, saved.serverId, { roomId: room.roomId })).principal !==
                    provider.principal
                  )
                    throw failure('Media access changed', 403);
                }
                if (Math.abs(media.duration - saved.duration) > 0.5 || (media.type && media.type !== saved.type))
                  throw failure('The saved video changed; choose it again');
                media.roomServerId = saved.serverId;
              }
              await this.eligible(actor, current);
              if (!(await watch.canView(room, actor))) throw failure('Room access changed', 403);
              work.signal.throwIfAborted();
              const applied = await watch.inRoom(
                room,
                () => {
                  const latest = this.store.get(room.roomId);
                  if (
                    room.closed ||
                    room.viewers.size ||
                    latest.revision !== record.revision ||
                    latest.checkpointRevision !== record.checkpointRevision ||
                    latest.queueRevision !== record.queueRevision
                  )
                    throw failure('The saved selection changed; reconnect again');
                  work.signal.throwIfAborted();
                  if (media) {
                    watch.adoptQueueMedia(room, {
                      prepared: media,
                      args: { position: saved.position },
                      old: room.media,
                      actor,
                    });
                    room.manualPaused = true;
                  } else watch.unloadQueueMedia(room);
                  // The new generation has no participants yet. Clearing old-media
                  // grace must not let an already armed presence timer close it
                  // between adoption and the returning tab's admission.
                  room.hadViewers = false;
                  room.lastActivity = watch.clock.now();
                  delete room.retainedEntryId;
                  room.disconnectedWasPlaying = false;
                  this.apply(room, latest);
                  adopted = true;
                  return true;
                },
                false,
              );
              if (!applied) throw failure('Room is closing');
            } finally {
              if (media && !adopted) await watch.providers.stop(media);
              if (room.transition?.kind === 'media') room.transition = undefined;
            }
          },
          { kind: 'transition', signal },
        );
      },
      undefined,
    );
    if (!work) throw failure('Room is closing');
    await work.promise;
  }
  capture(room, { closing = false, at = this.watch.clock.now() } = {}) {
    const media = room.media;
    const bookmark = media
      ? {
          serverId: media.roomServerId,
          mediaId: media.id,
          type: media.type || 'movie',
          title: media.title,
          duration: media.duration,
          position: this.watch.position(room, at),
        }
      : null;
    const viewers = [
      ...new Set(
        [...room.viewers.values(), ...[...room.disconnectedViewers.values()].filter(v => v.expires > at)].map(
          v => v.userId,
        ),
      ),
    ];
    const live = closing
      ? null
      : room.recovery || {
          viewers,
          wasPlaying:
            !this.savedSelectionChanged(room) &&
            (!room.state.paused ||
              (room.initialGate && !room.manualPaused) ||
              (room.frozen && !!room.disconnectedWasPlaying)),
        };
    return {
      bookmark,
      preserveSelection: this.savedSelectionChanged(room),
      live: live ? { viewers: [...live.viewers], wasPlaying: live.wasPlaying } : null,
      active: !!room.viewers.size,
    };
  }
  hydrateJournal(room) {
    const journal = this.watch.journal(room);
    if (!journal) return;
    const rows = repositories(this.store.db).rooms.listRoomJournal(room.roomId, journal.limit);
    const entries = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.entry);
        if (parsed && typeof parsed === 'object') entries.push({ ...parsed, seq: row.seq, at: row.at });
      } catch {
        /* Skip malformed persisted journal rows. */
      }
    }
    journal.hydrate({ entries });
    room.journalSavedSeq = journal.head;
  }
  save(room, { closing = false, final = false } = {}) {
    if (room.transition?.commit)
      return this.track(room.transition?.commit.then(() => this.save(room, { closing, final })));
    const captured = final ? this.capture(room, { closing, at: room.removalAt ?? this.watch.clock.now() }) : undefined;
    const previous = room.saving ? room.saving.catch(() => {}) : Promise.resolve();
    const saving = previous
      .then(async () => {
        if (!final && this.watch.rooms.get(room.roomId) !== room) return;
        const { bookmark, preserveSelection, live, active } = captured || this.capture(room, { closing });
        const record = this.store.get(room.roomId);
        const journal = this.watch.journal(room);
        const pendingJournal = journal ? journal.pendingWrite(room.journalSavedSeq || 0) : null;
        const saved = this.registry.transaction(() => {
          const roomsRepo = repositories(this.store.db).rooms;
          roomsRepo.saveLiveState(
            live
              ? JSON.stringify({
                  viewers: live.viewers.map(id => this.store.account(id)),
                  wasPlaying: live.wasPlaying,
                  ...(room.night ? { night: room.night } : {}),
                  ...(room.nightWaits ? { nightWaits: room.nightWaits } : {}),
                })
              : null,
            record.id,
          );
          if (pendingJournal && (pendingJournal.entries.length || pendingJournal.deletes.length)) {
            for (const seq of pendingJournal.deletes) {
              roomsRepo.deleteRoomJournalEntry(record.id, seq);
            }
            for (const entry of pendingJournal.entries) {
              roomsRepo.insertRoomJournalEntry(record.id, entry.seq, entry.at, JSON.stringify(entry));
            }
            const cutoff = pendingJournal.trimThrough;
            if (cutoff > 0) roomsRepo.trimRoomJournal(record.id, cutoff);
          }
          if (active) this.store.touch(record.id);
          if (preserveSelection) return this.store.get(record.id);
          if (bookmark) this.queue.checkpoint(record.id, bookmark.position);
          return this.store.writeCheckpoint(record.id, record.checkpointRevision, bookmark);
        });
        const committed = await this.store.commit(saved);
        if (pendingJournal && journal?.journalId === pendingJournal.journalId) {
          room.journalSavedSeq = Math.max(room.journalSavedSeq || 0, pendingJournal.head);
          journal.acknowledgeDeletes(pendingJournal.deletes);
        }
        this.apply(room, committed);
        if (room.saveError) {
          room.saveError = undefined;
          this.watch.changed(room);
        }
      })
      .catch(error => {
        room.saveError = 'Room progress could not be saved. Check server storage.';
        this.watch.changed(room);
        this.freeze(room);
        throw error;
      });
    room.saving = saving;
    const clear = () => {
      if (room.saving === saving) room.saving = undefined;
    };
    saving.then(clear, clear);
    return this.track(saving);
  }
  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.opening.values(), ...this.pending]);
  }
}
module.exports = { WatchRooms };
