// @ts-check
'use strict';
/** @typedef {import('../types').Room} Room */
/** @typedef {import('../types').Viewer} Viewer */
/** @typedef {import('../types').Actor} Actor */
/** @typedef {import('../types').RoomDescriptor} RoomDescriptor */
/** @typedef {import('../types').EngineCommand} EngineCommand */
/** @typedef {{room: Room, kind: 'preload'|'transition'|'cleanup', controller: AbortController, signal: AbortSignal, committing: boolean, promise: Promise<any>}} MediaWork */
/** @typedef {{countdown: any, mediaId: string, startAt: number, viewers: Map<string, any>, work?: MediaWork, dropped?: boolean, media?: any, fallbackStream?: InstanceType<typeof import('../fallback-stream').FallbackStream>, source?: Promise<any>}} Preload */

const { randomUUID } = require('node:crypto');
const Engine = require('../../shared/engine.mjs');
const { mediaIdentity } = require('../../shared/room-protocol.mjs');
const RoomPolicy = require('../room-policy');
const { clearPlaybackEnd } = require('../playback-end');
const { uploadBlocked } = require('../room-queue');
const {
  rememberQueueRemoval,
  findQueueRemoval,
  rememberQueueEdit,
  findQueueEdit,
} = require('../../shared/queue-rules.mjs');

function textField(value, max, label, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw Object.assign(new Error('Invalid ' + label), { status: 400 });
    return undefined;
  }
  if (typeof value !== 'string') throw Object.assign(new Error('Invalid ' + label), { status: 400 });
  const cleaned = value.trim();
  if (!cleaned) {
    if (required) throw Object.assign(new Error('Invalid ' + label), { status: 400 });
    return undefined;
  }
  if (cleaned.length > max) throw Object.assign(new Error(label + ' exceeds limit'), { status: 400 });
  return cleaned;
}

/** Whether loaded media is one of a video's identities (its source's, or a room upload's). */
function isMedia(media, identities) {
  return (
    !!media &&
    identities.some(
      ({ serverId, mediaId }) =>
        media.id === mediaId && (media.roomServerId === serverId || media.provider?.principal === serverId),
    )
  );
}

function validateSuggestionItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Invalid suggestion item'), { status: 400 });
  }
  const serverId = textField(item.serverId, 200, 'Media server identity', true);
  const mediaId = mediaIdentity(item.mediaId)?.id;
  if (!mediaId) throw Object.assign(new Error('Invalid media identity'), { status: 400 });
  if (mediaId === 'demo' && serverId !== 'local-demo') {
    throw Object.assign(new Error('Invalid demo media source'), { status: 400 });
  }
  if (!['movie', 'episode'].includes(item.type)) {
    throw Object.assign(new Error('Select a movie or episode'), { status: 400 });
  }
  const title = textField(item.title, 200, 'title', true);
  const parentTitle = textField(item.parentTitle, 200, 'parent title');
  const grandparentTitle = textField(item.grandparentTitle, 200, 'series title');
  // 'none' records that the provider has no picture for this item.
  const thumb = textField(item.thumb ?? (item.hasPoster === false ? 'none' : undefined), 500, 'artwork path');
  const duration = item.duration;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0.001 || duration > 1e9) {
    throw Object.assign(new Error('Invalid media duration'), { status: 400 });
  }
  return {
    serverId,
    mediaId,
    type: item.type,
    title,
    ...(parentTitle ? { parentTitle } : {}),
    ...(grandparentTitle ? { grandparentTitle } : {}),
    ...(thumb ? { thumb } : {}),
    duration,
    ...(Number.isSafeInteger(item.year) ? { year: item.year } : {}),
    ...(item.hasPoster !== undefined ? { hasPoster: !!item.hasPoster } : {}),
    ...(item.hasLandscape !== undefined ? { hasLandscape: !!item.hasLandscape } : {}),
  };
}

function sameMedia(a, b) {
  if (!a || !b) return false;
  const aMedia = String(a.mediaId || a.id || '');
  const bMedia = String(b.mediaId || b.id || '');
  if (!aMedia || aMedia !== bMedia) return false;
  const aServer = a.serverId || a.roomServerId || (aMedia === 'demo' ? 'local-demo' : '');
  const bServer = b.serverId || b.roomServerId || (bMedia === 'demo' ? 'local-demo' : '');
  return !aServer || !bServer || aServer === bServer;
}

// Why a video cannot be suggested: it is already playing or queued. Suggesting a video that is
// already suggested agrees with it instead (server/room-suggestions.js). Under Mystery a suggester
// who can't see the lineup is never told a hidden title is in it, so a refusal can't reveal one:
// a matching suggestion leaves when the current title is revealed.
function duplicateSuggestionReason(queue, roomId, room, item, hidden, night) {
  const current = queue.current(roomId);
  if (hidden) {
    return current?.revealedAt && sameMedia(current, item) ? 'This item is already playing' : null;
  }
  if (sameMedia(room?.media, item) || sameMedia(current, item)) {
    return 'This item is already playing';
  }
  const waiting = [...queue.pending(roomId), ...(night ? queue.nights.entries(night.id) : [])];
  if (waiting.some(entry => sameMedia(entry, item))) {
    return 'This item is already in the queue';
  }
  return null;
}

/**
 * Queue commands.
 * Methods of Watch (server/watch.js), which composes these modules onto its prototype.
 */
module.exports = {
  queueItem(item, serverId) {
    let parentTitle = item.parentTitle;
    const epNum = Number.isInteger(item.index)
      ? item.index
      : typeof item.episode === 'number' && Number.isInteger(item.episode)
        ? item.episode
        : undefined;
    if (item.type === 'episode' && Number.isInteger(epNum)) {
      const epStr = 'Episode ' + epNum;
      if (parentTitle && !parentTitle.includes('Episode')) {
        parentTitle = parentTitle + ' · ' + epStr;
      } else if (!parentTitle) {
        parentTitle = epStr;
      }
    }
    return {
      ...item,
      serverId,
      mediaId: String(item.mediaId || item.id || ''),
      type: item.type === 'demo' || item.mediaId === 'demo' || item.id === 'demo' ? 'movie' : item.type,
      parentTitle,
      grandparentTitle: item.grandparentTitle || item.showTitle,
    };
  },
  /** @param {Actor} actor @param {any} raw @param {{verifyServer?: boolean, roomId?: string}} [options] */
  async resolvePlayableQueueItem(actor, raw, { verifyServer = false, roomId } = {}) {
    const rawId = raw.mediaId || raw.id;
    const scopeOpts = roomId ? { roomId } : undefined;
    // A provider that cannot answer leaves a named server unconfirmed, not refused.
    if (
      verifyServer &&
      raw.serverId &&
      !(await this.providers.recorded({ ...raw, mediaId: rawId }, scopeOpts).catch(() => true))
    )
      throw Object.assign(new Error('Media server identity mismatch'), { status: 400 });
    const serverId = raw.serverId || (await this.roomState.identify({ id: rawId }));
    const provider = await this.hub.mediaFor(actor, serverId, scopeOpts);
    const checked = provider.playableItem && rawId !== 'demo' ? await provider.playableItem(rawId) : raw;
    if ((await this.hub.mediaFor(actor, serverId, scopeOpts)).principal !== provider.principal)
      throw Object.assign(new Error('Media access changed'), { status: 403 });
    return this.queueItem(checked, serverId);
  },
  /**
   * Suggesting, agreeing and dismissing, in an open room or a closed room's lounge. Suggestions are
   * durable (server/room-suggestions.js): they survive close and restart, and live while at least
   * one account agrees. In a closed room anyone who may see it and suggest there may suggest or
   * agree; only its creator, assigned hosts and Admin mode dismiss.
   * @param {string} id @param {EngineCommand} command @param {any} actor @param {import('../core').Ticket} ticket
   */
  async suggestionCommand(id, command, actor, ticket) {
    if (!this.roomState) throw Object.assign(new Error('Saved rooms are unavailable'), { status: 400 });
    const { action, args } = command,
      declared = /** @type {NonNullable<ReturnType<typeof Engine.command>>} */ (Engine.command(action)),
      queue = this.roomState.queue,
      suggestions = this.roomState.suggestions;
    const room = this.rooms.get(id);
    const currentRequest = async () =>
      this.hub.current(ticket) && (!actor.watchCurrent || (await actor.watchCurrent())) && this.hub.current(ticket);
    await this.roomState.eligible(actor, currentRequest);
    const canonical = queue.account(actor.userId);
    const permitted = () => {
      if (this.rooms.get(id) !== room) throw Object.assign(new Error('Room opened or closed; retry'), { status: 409 });
      if (room) {
        if (!this.hub.authorize(actor, room, action).ok)
          throw Object.assign(new Error('Room queue permission required'), { status: 403 });
        if (!actor.guestRoomId) queue.assertAllowed(queue.room(id), actor.userId, declared.capability);
        return;
      }
      const record = this.roomState.store.get(id);
      if (!this.events.visible(record, actor)) throw Object.assign(new Error('Room unavailable'), { status: 403 });
      const allowed =
        action === 'queue.suggestion.dismiss'
          ? this.events.manager(record, actor)
          : this.events.mayClosed(record, actor, declared.capability);
      if (!allowed) throw Object.assign(new Error('Room queue permission required'), { status: 403 });
    };
    const check = async () => {
      if (!(await currentRequest()) || (room && !(await this.canView(room, actor))) || !(await currentRequest()))
        throw Object.assign(new Error('Room access changed; retry manually'), { status: 403 });
      permitted();
    };
    // A closed room's suggestions are visible only in its lounge.
    const touched = async () => {
      if (!room) return this.stagedChanged(id);
      await this.inRoom(
        room,
        () => {
          room.revision++;
          room.lastActivity = this.clock.now();
          this.changed(room);
        },
        undefined,
      );
    };
    const supporter = { accountId: canonical, name: Engine.senderName(actor.name) };
    await check();
    if (action === 'queue.suggest') {
      const item = validateSuggestionItem(
        await this.resolvePlayableQueueItem(actor, args.item, { verifyServer: true, roomId: id }),
      );
      await check();
      const hidden = this.roomState.mystery.hiddenFor(id, actor, { room });
      // In a closed room's lounge, suggestions are for the night it waits for, whose lineup may be hidden.
      const next = room ? null : this.events.selected(id);
      const night = next && !this.roomState.mystery.hides(queue.room(id), actor, next) ? next : null;
      const suggestion = suggestions.suggest(id, item, supporter, () =>
        duplicateSuggestionReason(queue, id, room, item, hidden, night),
      );
      await touched();
      return { status: 'applied', suggestion: suggestions.view(suggestion, canonical) };
    }
    let suggestion;
    if (action === 'queue.suggestion.dismiss') suggestions.dismiss(id, args.suggestionId);
    else suggestion = suggestions.agree(id, args.suggestionId, supporter, !!args.agree);
    await touched();
    return { status: 'applied', ...(suggestion ? { suggestion: suggestions.view(suggestion, canonical) } : {}) };
  },
  async queueCommand(id, command, actor, ticket) {
    if (!this.roomState) throw Object.assign(new Error('Saved rooms are unavailable'), { status: 400 });
    const initialRoom = this.rooms.get(id);
    if (!initialRoom) {
      return this.roomState.withClosedLock(id, async () => {
        if (this.rooms.get(id)) throw Object.assign(new Error('Room opened; retry manually'), { status: 409 });
        return this.runQueueCommand(id, command, actor, ticket, undefined);
      });
    }
    return this.runQueueCommand(id, command, actor, ticket, initialRoom);
  },
  /**
   * A change to a watch night's lineup, which its hosts may make in an open room or a closed room's lounge:
   * adding titles or a show, accepting a suggestion, reordering or removing. Playback is not touched.
   */
  async nightQueueCommand(id, command, actor, ticket, room, eventKey) {
    const { action, args } = command,
      { queue, suggestions, store } = this.roomState,
      nights = queue.nights;
    const check = async () => {
      const current = async () =>
        this.hub.current(ticket) && (!actor.watchCurrent || (await actor.watchCurrent())) && this.hub.current(ticket);
      if (!(await current()) || this.rooms.get(id) !== room)
        throw Object.assign(new Error('Room access changed; retry manually'), { status: 403 });
      const event = this.events.get(eventKey);
      if (event?.roomId !== id || event.state !== 'scheduled')
        throw Object.assign(new Error('That watch night is no longer scheduled.'), { status: 409 });
      if (!this.events.manager(store.get(id), actor))
        throw Object.assign(new Error('Only the night’s hosts can change its lineup.'), { status: 403 });
      if (room?.transition) throw Object.assign(new Error('Wait for the current queue operation'), { status: 409 });
      return event;
    };
    await this.roomState.eligible(actor, async () => this.hub.current(ticket));
    let event = await check();
    const revision = args.expectedRevision ?? queue.room(id).queueRevision;
    queue.assertRevision(queue.room(id), revision);
    let items = [];
    const suggestion = action === 'queue.suggestion.accept' ? suggestions.get(id, args.suggestionId) : undefined;
    if (action === 'queue.suggestion.accept' && !suggestion)
      throw Object.assign(new Error('Suggestion not found'), { status: 404 });
    if (action === 'queue.bulk') items = await this.events.episodes(actor, args, nights.selection(event.id));
    else if (['queue.add', 'queue.playNow'].includes(action) || suggestion)
      items = [await this.resolvePlayableQueueItem(actor, suggestion?.item || args.item, { roomId: id })];
    event = await check();
    const listing = this.events.queueLobbyStamp(id);
    let added = [];
    this.roomState.registry.transaction(() => {
      queue.assertRevision(queue.room(id), revision);
      // Canceling a night claims it: nothing joins a lineup about to go.
      if (this.events.get(eventKey)?.state !== 'scheduled')
        throw Object.assign(new Error('That watch night is no longer scheduled.'), { status: 409 });
      if (action === 'queue.move') nights.moveWithin(event, args.entryId, args.targetRank);
      else if (action === 'queue.remove') nights.removeWithin(queue.getEntry(args.entryId));
      else {
        added = nights.appendWithin(event, items, { first: action === 'queue.playNow' });
        if (!added.length && action !== 'queue.bulk')
          throw Object.assign(new Error('It’s already in the lineup.'), { status: 409 });
      }
      if (suggestion) suggestions.takeWithin(id, suggestion.id);
    });
    await store.commit();
    await this.events.adoptQueue(id);
    if (listing !== this.events.queueLobbyStamp(id)) this.changed(undefined, { lobby: true });
    return {
      status: 'applied',
      queueRevision: queue.room(id).queueRevision,
      ...(added.length ? { addedCount: added.length } : {}),
    };
  },
  async runQueueCommand(id, command, actor, ticket, room) {
    const { action, args } = command,
      declared = /** @type {NonNullable<ReturnType<typeof Engine.command>>} */ (Engine.command(action)),
      queue = this.roomState.queue;
    let activeRoom;
    const upload = action === 'queue.add' && actor.watchPendingUpload;
    if (upload && (!room || room !== upload.room || args.item.mediaId !== upload.id))
      throw Object.assign(new Error('Upload room changed'), { status: 409 });
    if (['queue.suggest', 'queue.suggestion.dismiss', 'queue.suggestion.agree'].includes(action)) {
      return this.suggestionCommand(id, command, actor, ticket);
    }
    const planned = ['queue.move', 'queue.remove'].includes(action) ? queue.getEntry(args.entryId)?.eventId : undefined;
    const nightKey = args.eventKey || planned;
    if (nightKey) return this.nightQueueCommand(id, command, actor, ticket, room, nightKey);
    const accepting = action === 'queue.suggestion.accept' || action === 'queue.suggestion.playNow';
    const playNext = action === 'queue.add' && args.playNext === true;
    if (action === 'queue.suggestion.playNow' && !room) {
      throw Object.assign(new Error('Open the room to play a suggestion'), { status: 409 });
    }
    if (room?.transition) throw Object.assign(new Error('Wait for the current queue operation'), { status: 409 });
    const currentRequest = async () =>
      this.hub.current(ticket) && (!actor.watchCurrent || (await actor.watchCurrent())) && this.hub.current(ticket);
    await this.roomState.eligible(actor, currentRequest);
    await this.roomState.metadata(id, actor);
    const check = async () => {
      if (
        !(await currentRequest()) ||
        this.rooms.get(id) !== room ||
        (room && !(await this.canView(room, actor))) ||
        !(await currentRequest())
      ) {
        throw Object.assign(new Error('Room access changed; retry manually'), { status: 403 });
      }
      if (room && accepting && !this.hub.authorize(actor, room, action).ok) {
        throw Object.assign(new Error('Room queue permission required'), { status: 403 });
      }
      if (playNext) queue.assertAllowed(queue.room(id), actor.userId, 'editQueue');
      if (declared.idle && !room?.media && !queue.current(id)) {
        const r = queue.room(id),
          canonical = queue.account(actor.userId);
        if (
          this.roomState.store.isAdmin(canonical) !== true &&
          !RoomPolicy.allowed(r, canonical, declared.capability) &&
          !RoomPolicy.allowed(r, canonical, declared.idle)
        ) {
          throw Object.assign(new Error('Room queue permission required'), { status: 403 });
        }
      } else {
        queue.assertAllowed(queue.room(id), actor.userId, declared.capability);
      }
    };
    await check();
    let revision = args.expectedRevision;
    const transitionToken = room ? { kind: 'queue', id: randomUUID() } : undefined;
    // Reserve the room in its mailbox: one queue or media transition at a time.
    const reserve = () => {
      activeRoom = room && !room.frozen && room.viewers.size > 0 ? room : undefined;
      if (revision === undefined) revision = queue.room(id).queueRevision;
      queue.assertRevision(queue.room(id), revision);
      if (room?.transition) throw Object.assign(new Error('Wait for the current queue operation'), { status: 409 });
      if (room && accepting) {
        if (!this.hub.current(ticket) || !this.hub.authorize(actor, room, action).ok) {
          throw Object.assign(new Error('Room queue permission required'), { status: 403 });
        }
      }
      const priorCountdown = room?.autoplayCountdown;
      const wasEmptyQueue = !priorCountdown && !queue.current(id) && !queue.pending(id).length;
      let acceptedSuggestion;
      if (accepting) {
        // Read here; removed in the same transaction that queues its video (within, below).
        acceptedSuggestion = this.roomState.suggestions.get(id, args.suggestionId);
        if (!acceptedSuggestion) throw Object.assign(new Error('Suggestion not found'), { status: 404 });
        if (
          action === 'queue.suggestion.accept' &&
          !(room && !room.media && wasEmptyQueue) &&
          queue.pending(id).length >= queue.maxPending
        ) {
          throw Object.assign(new Error('Queue limit reached (maximum ' + queue.maxPending + ' upcoming items)'), {
            status: 400,
          });
        }
      }
      if (room) {
        if (!activeRoom && room.retainedEntryId === undefined) room.retainedEntryId = queue.current(id)?.id || null;
        room.transition = transitionToken;
        if (room.media) {
          this.cancelAutoplay(room);
          clearPlaybackEnd(room);
        }
      }
      return { priorCountdown, wasEmptyQueue, acceptedSuggestion };
    };
    const reserved = room ? await this.inRoom(room, reserve, undefined) : reserve();
    if (!reserved) throw Object.assign(new Error('Room access changed; retry manually'), { status: 403 });
    const { priorCountdown, wasEmptyQueue, acceptedSuggestion } = reserved;
    // Accepting removes the suggestion inside the queue write, so a concurrent accept or a
    // dismissal rolls this one back and the video is queued once.
    const within = acceptedSuggestion
      ? () => void this.roomState.suggestions.takeWithin(id, acceptedSuggestion.id)
      : undefined;
    /** @type {Array<{kind: string, actor?: any, data?: Record<string, any>}>} */
    const journalEvents = [];
    const describeQueueEntry = entry =>
      entry
        ? {
            title: entry.title || 'Untitled',
            subtitle: entry.grandparentTitle || entry.parentTitle || '',
            ...(entry.id ? { entryId: entry.id } : {}),
            ...this.roomState.mystery.secrecy(entry),
          }
        : undefined;
    try {
      const previousListing = this.events.queueLobbyStamp(id);
      let value;
      if (action === 'queue.remove' && (args.advance || queue.current(id)?.id === args.entryId)) {
        if (args.role && args.role !== 'current')
          throw Object.assign(new Error('Queue item is now playing; refresh before removing'), { status: 409 });
        const removedEntry = queue.current(id);
        if (removedEntry?.id !== args.entryId)
          throw Object.assign(new Error('Current video changed; refresh before removing'), { status: 409 });
        queue.assertAllowed(queue.room(id), actor.userId, 'chooseMedia');
        if (args.advance && !this.nextCandidate(id))
          throw Object.assign(new Error('No next video is available'), { status: 409 });
        if (activeRoom) {
          const position = this.position(room);
          const outcome = await this.changeQueueMedia(room, command, actor, ticket, { transition: transitionToken });
          if (outcome?.status === 'applied') {
            await this.inRoom(
              room,
              () => {
                this.record(room, {
                  kind: 'queue.remove',
                  actor,
                  data: { media: describeQueueEntry(removedEntry) },
                });
              },
              undefined,
            );
          }
          if (
            outcome?.status === 'applied' &&
            !args.advance &&
            !removedEntry.uploadState &&
            !room.media &&
            queue.room(id).queueRevision === revision + 1
          ) {
            rememberQueueEdit(room, actor.userId, { kind: 'current', item: removedEntry, position }, revision + 1);
            return { ...outcome, undoable: true, queueRevision: revision + 1 };
          }
          return outcome;
        }
        value = args.advance
          ? await queue.next(id, actor.userId, {
              expectedRevision: revision,
              currentEntryId: args.entryId,
              discardCurrent: true,
            })
          : await queue.remove(id, actor.userId, args.entryId, revision, { allowCurrent: true });
        journalEvents.push({ kind: 'queue.remove', actor, data: { media: describeQueueEntry(removedEntry) } });
      } else if (action === 'queue.add' || action === 'queue.playNow' || accepting) {
        const raw = acceptedSuggestion ? acceptedSuggestion.item : args.item;
        const item =
          upload && room === upload.room && raw.mediaId === upload.id
            ? raw
            : await this.resolvePlayableQueueItem(actor, raw, { roomId: id });
        await check();
        queue.assertRevision(queue.room(id), revision);
        const playNow = action === 'queue.playNow' || action === 'queue.suggestion.playNow';
        const mediaDesc = describeQueueEntry(item);
        // The accepted suggestion left with the queue write; the room says who suggested it.
        const accepted = {
          kind: 'suggestion.accepted',
          actor,
          data: {
            media: mediaDesc,
            playNow,
            ...(acceptedSuggestion?.supporters?.[0]
              ? {
                  suggestedBy: {
                    id: acceptedSuggestion.supporters[0].accountId,
                    name: acceptedSuggestion.supporters[0].name,
                  },
                }
              : {}),
          },
        };
        const settle = async () => {
          if (!acceptedSuggestion) return;
          if (!room) return void journalEvents.push(accepted);
          await this.inRoom(room, () => this.record(room, accepted), undefined);
        };
        if (!upload && !playNext && activeRoom && (playNow || (!room.media && wasEmptyQueue))) {
          const outcome = await this.changeQueueMedia(
            room,
            { action: 'media.load', args: { mediaId: item.mediaId, serverId: item.serverId } },
            actor,
            ticket,
            {
              transition: transitionToken,
              within,
              ...(playNow
                ? {}
                : { initialAdd: true, forcePlay: !!room.endedVersion && !!this.roomState.store.get(id).autoplay }),
            },
          );
          if (outcome?.status === 'applied') {
            if (acceptedSuggestion) await settle();
            else if (playNow) {
              await this.inRoom(
                room,
                () => {
                  this.record(room, { kind: 'queue.playNow', actor, data: { media: mediaDesc } });
                },
                undefined,
              );
            }
          }
          return outcome;
        }
        value = playNow
          ? await queue.playNow(id, actor.userId, item, queue.current(id)?.position || 0, { within })
          : await queue.add(id, actor.userId, item, {
              expectedRevision: revision,
              playNext,
              within,
              upload: upload ? upload.initialState || true : false,
            });
        await settle();
        if (!acceptedSuggestion) {
          journalEvents.push({
            kind: playNow ? 'queue.playNow' : 'queue.add',
            actor,
            data: { media: describeQueueEntry(value?.entry || item) },
          });
        }
      } else if (action === 'queue.offer.start') {
        if (!activeRoom)
          throw Object.assign(new Error('Rejoin the room before starting an episode offer'), { status: 409 });
        if (!this.hub.authorize(actor, room, 'addQueue').ok || !this.hub.authorize(actor, room, 'playPause').ok) {
          throw Object.assign(new Error('Room permission required'), { status: 403 });
        }
        if (room.media || queue.current(id) || queue.pending(id).length) {
          throw Object.assign(new Error('Queue is no longer empty'), { status: 409 });
        }
        const serverId = await this.roomState.identify({ id: args.mediaId, serverId: args.serverId });
        const provider = await this.hub.mediaFor(actor, serverId);
        const checked = provider.playableItem
          ? await provider.playableItem(args.mediaId)
          : { id: args.mediaId, type: 'episode' };
        if ((await this.hub.mediaFor(actor, serverId)).principal !== provider.principal) {
          throw Object.assign(new Error('Media access changed'), { status: 403 });
        }
        await check();
        queue.assertRevision(queue.room(id), revision);
        return this.changeQueueMedia(
          room,
          { action: 'media.load', args: { mediaId: checked.id || args.mediaId, serverId } },
          actor,
          ticket,
          { initialAdd: true, forcePlay: true, transition: transitionToken },
        );
      } else if (action === 'queue.playEntry' || action === 'queue.skipTo') {
        const skipPrevious = action === 'queue.skipTo' || !!args.skipPrevious;
        if (activeRoom) {
          return this.changeQueueMedia(
            room,
            { action: 'queue.playEntry', args: { entryId: args.entryId, skipPrevious } },
            actor,
            ticket,
            { transition: transitionToken },
          );
        }
        value = await queue.playEntry(id, actor.userId, args.entryId, { skipPrevious, expectedRevision: revision });
      } else if (action === 'queue.bulk') {
        const serverId = await this.roomState.identify({ id: args.mediaId, serverId: args.serverId });
        const provider = await this.hub.mediaFor(actor, serverId);
        const principal = provider.principal;
        let selection;
        const items = await provider.queueItems({
          type: args.type,
          id: args.mediaId,
          includeSpecials: args.includeSpecials,
          exclude: mediaId => (selection ??= queue.bulkSelection(id, args.unfinished)).has(serverId, mediaId),
        });
        if ((await this.hub.mediaFor(actor, serverId)).principal !== principal)
          throw Object.assign(new Error('Media access changed'), { status: 403 });
        await check();
        value = await queue.addBulk(
          id,
          actor.userId,
          items.map(item => this.queueItem(item, serverId)),
          { expectedRevision: revision, unfinished: args.unfinished },
        );
        if (activeRoom && !room.media && wasEmptyQueue && value.addedCount) {
          const started = await this.changeQueueMedia(
            room,
            { action: 'queue.playEntry', args: { entryId: queue.pending(id)[0].id } },
            actor,
            ticket,
            {
              initialAdd: true,
              forcePlay: !!room.endedVersion && !!this.roomState.store.get(id).autoplay,
              transition: transitionToken,
            },
          );
          if (started?.status !== 'applied' || started.queueRevision !== value.queueRevision + 1) return started;
          value = { ...started, added: value.added.slice(1), addedCount: value.addedCount };
        }
        if (activeRoom && value.added.length) {
          rememberQueueEdit(
            activeRoom,
            actor.userId,
            { kind: 'bulk', ids: value.added.map(entry => entry.id) },
            value.queueRevision,
          );
          value.undoable = true;
        }
      } else if (action === 'queue.move') {
        const entry = queue.getEntry(args.entryId);
        value = await queue.move(id, actor.userId, args.entryId, args.targetRank, revision);
        if (activeRoom && entry && entry.rank !== args.targetRank) {
          rememberQueueEdit(
            activeRoom,
            actor.userId,
            { kind: 'move', entryId: entry.id, rank: entry.rank },
            value.queueRevision,
          );
          value.undoable = true;
          journalEvents.push({
            kind: 'queue.move',
            actor,
            data: { media: describeQueueEntry(entry), rank: args.targetRank },
          });
        }
      } else if (action === 'queue.remove') {
        const removedEntry = queue.pending(id).find(entry => entry.id === args.entryId);
        const history = activeRoom && args.role === 'history' ? queue.historyForUndo(id, args.entryId) : [];
        value = await queue.remove(id, actor.userId, args.entryId, revision);
        if (activeRoom && history.length) {
          rememberQueueEdit(activeRoom, actor.userId, { kind: 'history', items: history }, value.queueRevision);
          value = { ...value, undoable: true };
        }
        if (removedEntry) {
          if (activeRoom && !removedEntry.uploadState && args.role === 'upcoming') {
            rememberQueueRemoval(activeRoom, actor.userId, removedEntry, removedEntry.rank, value.queueRevision);
            value = { ...value, undoable: true };
          }
          journalEvents.push({ kind: 'queue.remove', actor, data: { media: describeQueueEntry(removedEntry) } });
        }
      } else if (action === 'queue.undoRemove') {
        const saved = activeRoom && findQueueRemoval(activeRoom, actor.userId, args.entryId, args.expectedRevision);
        if (!saved) throw Object.assign(new Error('This removal can no longer be undone.'), { status: 409 });
        value = await queue.restoreRemoved(id, actor.userId, saved.item, revision);
        journalEvents.push({ kind: 'queue.undoRemove', actor, data: { media: describeQueueEntry(saved.item) } });
      } else if (action === 'queue.clear') {
        const items = queue.pending(id);
        const clearedCount = items.length;
        value = await queue.clear(id, actor.userId, revision);
        if (activeRoom && clearedCount && !items.some(item => item.uploadState)) {
          rememberQueueEdit(activeRoom, actor.userId, { kind: 'queue', items }, value.queueRevision);
          value = { ...value, undoable: true };
        }
        if (clearedCount > 0) {
          journalEvents.push({ kind: 'queue.remove', actor, data: { cleared: true, count: clearedCount } });
        }
      } else if (action === 'queue.shuffle' || action === 'queue.undoShuffle') {
        const undo = action === 'queue.undoShuffle';
        value = await queue.shuffle(id, actor.userId, undo ? args.expectedRevision : revision, {
          liveRoom: activeRoom,
          undo,
        });
        if (value.queueRevision !== revision)
          journalEvents.push({ kind: undo ? 'queue.undoShuffle' : 'queue.shuffle', actor });
      } else if (action === 'queue.history.clear') {
        const items = activeRoom ? queue.historyForUndo(id) : [];
        value = await queue.historyClear(id, actor.userId);
        if (activeRoom && items.length) {
          rememberQueueEdit(activeRoom, actor.userId, { kind: 'history', items }, value.queueRevision);
          value = { ...value, undoable: true };
        }
      } else if (action === 'queue.undoEdit') {
        const edit = activeRoom && findQueueEdit(activeRoom, actor.userId, args.expectedRevision);
        if (!edit) throw Object.assign(new Error('This edit can no longer be undone.'), { status: 409 });
        if (edit.kind === 'current') {
          queue.assertAllowed(queue.room(id), actor.userId, 'chooseMedia');
          if (room.media || queue.current(id))
            throw Object.assign(new Error('Current video changed.'), { status: 409 });
          return this.changeQueueMedia(
            room,
            {
              action: 'media.load',
              args: { mediaId: edit.item.mediaId, serverId: edit.item.serverId, position: edit.position },
            },
            actor,
            ticket,
            { transition: transitionToken, restoreCurrent: edit.item },
          );
        }
        if (edit.kind === 'move') {
          const entry = queue.getEntry(edit.entryId);
          value = await queue.move(id, actor.userId, edit.entryId, edit.rank, revision);
          journalEvents.push({
            kind: 'queue.undoMove',
            actor,
            data: { media: describeQueueEntry(entry), rank: edit.rank },
          });
        } else {
          value = await queue.undoEdit(id, actor.userId, edit, revision);
          journalEvents.push({ kind: 'queue.undoEdit', actor, data: { edit: edit.kind } });
        }
      } else if (action === 'queue.history.replay' || action === 'queue.history.goBack') {
        if (activeRoom) {
          return this.changeQueueMedia(room, command, actor, ticket, { transition: transitionToken });
        }
        value = await queue.historyReplay(id, actor.userId, args.entryId, {
          resume: args.resume,
          restore: action === 'queue.history.goBack',
          expectedRevision: revision,
        });
      }
      // Back in the mailbox: the live room adopts the queue as written.
      if (!room) this.stagedChanged(id);
      if (previousListing !== this.events.queueLobbyStamp(id)) this.changed(undefined, { lobby: true });
      const countdown =
        room &&
        (await this.inRoom(
          room,
          () => {
            const latest = this.roomState.store.get(id);
            this.roomState.apply(room, latest);
            if (upload && wasEmptyQueue && activeRoom && !room.media && latest.autoplay) {
              room.manualPaused = false;
              room.uploadWaitIntent = room.playbackIntent || 0;
            }
            for (const entry of journalEvents) this.record(room, entry);
            if (!activeRoom || room.media) return;
            const afterNext = this.nextCandidate(id);
            if (!priorCountdown) {
              if (afterNext && !uploadBlocked(afterNext) && room.uploadWaitIntent === (room.playbackIntent || 0)) {
                if (room.transition === transitionToken) room.transition = undefined;
                return { restarting: this.startAutoplayCountdown(room) };
              }
              return;
            }
            if (this.reconcileCountdown(room)) {
              if (room.transition === transitionToken) room.transition = undefined;
              return { restarting: this.startAutoplayCountdown(room) };
            }
          },
          false,
        ));
      if (countdown?.restarting) await countdown.restarting;
      if (room && countdown !== false)
        await this.inRoom(
          room,
          () => {
            void this.refreshEndingMeta(room);
            room.revision++;
            // The queue changed: check its availability and everyone's stream again.
            if (activeRoom) this.prepareStreams(room);
          },
          undefined,
        );
      this.warmQueue(id);
      return { status: 'applied', ...value };
    } finally {
      if (room && transitionToken && room.transition === transitionToken && transitionToken.kind === 'queue') {
        room.transition = undefined;
      }
    }
  },
  nextCandidate(roomId) {
    return this.roomState.queue.peekNext(roomId);
  },
  async uploadQueueUpdate(binding, state, details) {
    const { room, entryId, epoch } = binding;
    if (!room) return;
    if (room.closed || this.rooms.get(room.roomId) !== room) {
      if (state === 'failed' || state === 'ready')
        this.roomState.queue.updateUpload(room.roomId, entryId, 'interrupted');
      return;
    }
    const outcome = await this.inRoom(
      room,
      () => {
        if (room.closed || ((state === 'uploading' || state === 'fetching') && room.transition)) return false;
        const updated = this.roomState.queue.updateUpload(
          room.roomId,
          entryId,
          room.epoch === epoch ? state : 'interrupted',
          details,
        );
        if (!updated) return false;
        this.roomState.apply(room, this.roomState.store.get(room.roomId));
        // The video playing now was still arriving and will never be complete: the room ends
        // it the way any video that cannot continue ends (finishQueueMedia, below).
        if (updated.previous === 'current' && !!room.media && (state === 'failed' || state === 'interrupted')) {
          room.revision++;
          this.changed(room);
          return { interrupted: room.mediaVersion };
        }
        const restart = this.reconcileCountdown(room);
        room.revision++;
        this.changed(room);
        const latest = this.roomState.store.get(room.roomId);
        const next = this.nextCandidate(room.roomId);
        return {
          advance:
            restart ||
            Boolean(
              room.epoch === epoch &&
              !room.media &&
              !room.autoplayCountdown &&
              latest.autoplay &&
              next &&
              !uploadBlocked(next) &&
              room.uploadWaitIntent === (room.playbackIntent || 0),
            ),
        };
      },
      false,
    );
    if (outcome?.interrupted)
      await this.finishQueueMedia(room, {
        interruptedVersion: outcome.interrupted,
        reason: details?.message || 'The upload stopped before finishing.',
      });
    else if (outcome?.advance) await this.startAutoplayCountdown(room);
  },
  /**
   * A video that can no longer play anywhere (its file is being deleted) leaves every room.
   * Upcoming entries go; a room playing it ends it as interrupted, with `reason` on the
   * interstitial, and Auto-play counts down to the next video as after any ending; a room not
   * playing it interrupts its current entry where it was. Server authority: the caller checked
   * the right to delete the file, which outranks each room's playback permissions.
   * @param {{serverId: string, mediaId: string}[]} identities
   * @param {{reason: string, actor?: any, title?: string}} options
   * @returns {Promise<boolean>} whether no room plays the video any more
   */
  async withdrawMedia(identities, { reason, actor, title }) {
    const matches = media => isMedia(media, identities);
    const inUse = room => matches(room.media) || matches(room.preload?.media);
    const touched = new Set();
    const secret = new Set(
      [...this.rooms.keys()].filter(roomId => this.roomState.mystery.keepsSecret(roomId, identities)),
    );
    // A room changing videos as the file leaves is let finish, then looked at again.
    for (let pass = 0; pass < 3; pass++) {
      const loaded = [...this.rooms.values()].filter(room => matches(room.media));
      const changed = await this.roomState.queue.withdrawMedia(identities, {
        keepCurrent: new Set(loaded.map(room => room.roomId)),
      });
      await Promise.all(changed.map(roomId => this.adoptWithdrawal(roomId, touched, { actor, title, secret })));
      await Promise.all(
        loaded.map(async room => {
          await this.adoptWithdrawal(room.roomId, touched, { actor, title, secret });
          await this.finishQueueMedia(room, { interruptedVersion: room.mediaVersion, reason });
        }),
      );
      if (![...this.rooms.values()].some(inUse)) return true;
      await Promise.allSettled(
        [...this.mediaWork].filter(work => work.kind === 'transition').map(work => work.promise),
      );
    }
    return ![...this.rooms.values()].some(inUse);
  },
  /**
   * Where a video is in use, for a deletion's confirmation: whether `roomId` plays or queues
   * it, and how many other rooms do. A closed room's current entry counts as queued.
   * @param {{serverId: string, mediaId: string}[]} identities @param {string} [roomId]
   */
  mediaUsage(identities, roomId) {
    const playing = new Set(
      [...this.rooms.values()].filter(room => isMedia(room.media, identities)).map(room => room.roomId),
    );
    const queued = new Set(this.roomState.queue.roomsWithMedia(identities).filter(id => !playing.has(id)));
    const others = set => [...set].filter(id => id !== roomId).length;
    return {
      playingHere: playing.has(roomId),
      queuedHere: queued.has(roomId),
      playingElsewhere: others(playing),
      queuedElsewhere: others(queued),
    };
  },
  /** A live room adopts the queue a withdrawal wrote, once per room records who deleted the video. */
  async adoptWithdrawal(roomId, touched, { actor, title, secret }) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const restart = await this.inRoom(
      room,
      () => {
        if (room.closed || this.rooms.get(roomId) !== room) return false;
        this.roomState.apply(room, this.roomState.store.get(roomId));
        if (!touched.has(roomId)) {
          touched.add(roomId);
          this.record(room, {
            kind: 'media.deleted',
            actor,
            data: { media: { title: title || 'Untitled', ...(secret.has(roomId) ? { secret: true } : {}) } },
          });
        }
        const again = this.reconcileCountdown(room);
        room.revision++;
        this.changed(room);
        if (room.media) this.prepareStreams(room);
        return again;
      },
      false,
    );
    void this.refreshEndingMeta(room);
    if (restart) await this.startAutoplayCountdown(room);
  },
};
