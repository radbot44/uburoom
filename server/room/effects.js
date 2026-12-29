// @ts-check
'use strict';
/** @typedef {import('../types').Room} Room */
/** @typedef {import('../types').Viewer} Viewer */
/** @typedef {import('../types').Actor} Actor */
/** @typedef {import('../types').RoomDescriptor} RoomDescriptor */
/** @typedef {import('../types').EngineCommand} EngineCommand */
/** @typedef {{room: Room, kind: 'preload'|'transition'|'cleanup', controller: AbortController, signal: AbortSignal, committing: boolean, promise: Promise<any>}} MediaWork */
/** @typedef {{countdown: any, mediaId: string, fromMediaVersion?: string, mediaVersion?: string, startAt: number, viewers: Map<string, any>, viewerMedia?: Map<string, any>, work?: MediaWork, dropped?: boolean, media?: any, fallbackStream?: InstanceType<typeof import('../fallback-stream').FallbackStream>, source?: Promise<any>, sourceAdopted?: boolean, expiry?: any}} Preload */

const { FallbackStream } = require('../fallback-stream');
const { runOperation, waitFor, createDeadline } = require('../operation');
const { isProviderOutage } = require('../resilience');
const { clearPlaybackEnd, continuePlaybackEnd } = require('../playback-end');
const { RoomAuthority } = require('../../shared/sync');
const Engine = require('../../shared/engine.mjs');

/**
 * What the room asks of the server: room effects, media work and provider sessions, preloads and provider health.
 * Methods of Watch (server/watch.js), which composes these modules onto its prototype.
 */
module.exports = {
  /**
   * Publishes a finished command. A room-local command that left the room's video as it
   * was reaches only that room's subscribers; anything else reaches the lobby too. A live
   * room publishes through its mailbox, after everything the command did there.
   * @param {string | undefined} roomId
   * @param {string | undefined} action
   * @param {boolean} hadMedia
   */
  published(roomId, action, hadMedia) {
    const room = roomId ? this.rooms.get(roomId) : undefined;
    const roomOnly = Boolean(roomId && Engine.command(action)?.roomLocal && hadMedia === Boolean(room?.media));
    const change = roomOnly ? { roomId, includeLobby: false } : { includeLobby: true };
    if (!room || !this.coordinator.publish(room, change)) this.announce(room, change);
  },
  providerFailed(error, serverId = undefined) {
    if (!isProviderOutage(error)) return false;
    if (serverId) this.providerHealth.set(serverId, Infinity);
    return true;
  },
  providerResponded(serverId) {
    if (serverId && this.providerHealth.get(serverId) === Infinity)
      this.providerHealth.set(serverId, this.clock.now() + 60000);
  },
  admissionResponded(room, actor) {
    for (const viewer of [...room.viewers.values(), ...room.disconnectedViewers.values()])
      if (viewer.userId === actor.userId && this.admissionHealth.get(viewer) === Infinity)
        this.admissionHealth.set(viewer, this.clock.now() + 60000);
  },
  // A viewer already watching keeps their place while a provider cannot answer. Nobody
  // new is admitted, and its next answer applies any real denial.
  retainedThroughOutage(room, actor, error, dependency = 'admission', serverId = undefined) {
    if (!this.providerFailed(error, serverId)) return false;
    let retained = false;
    for (const viewer of [...room.viewers.values(), ...room.disconnectedViewers.values()]) {
      if (viewer.userId !== actor.userId) continue;
      retained = true;
      if (dependency === 'admission') this.admissionHealth.set(viewer, Infinity);
    }
    return retained;
  },
  // Silent unless someone is actually affected, including while recovering after the provider returns.
  providerNotice(room) {
    const now = this.clock.now();
    const serverId = room.media?.roomServerId;
    const until = this.providerHealth.get(serverId);
    if (until <= now) this.providerHealth.delete(serverId);
    // A viewer retrying delivery reports seeking; a brief healthy seek stays below the client's delay.
    return [...room.viewers.values()].some(
      viewer =>
        (until > now || this.admissionHealth.get(viewer) > now) &&
        (['buffering', 'seeking', 'starting', 'error'].includes(viewer.syncQuality?.status) ||
          viewer.media?.playbackError ||
          (room.media && !viewer.media)),
    );
  },
  dropMedia(room, reason = 'media-changed') {
    void this.reporting?.endRoom(room);
    room.media?.lifecycleAbort?.abort();
    room.fallbackStream?.close();
    room.fallbackStream = undefined;
    this.cancelAutoplay(room);
    this.dropPreload(room, room.adoptable);
    this.roomState?.mystery?.clear?.(room);
    this.onRoomMediaDropped?.(room);
    this.stopIngest(room);
    clearPlaybackEnd(room);
    RoomAuthority.clearHumanCheck(room);
    room.disconnectedViewers.clear();
    for (const viewer of room.viewers.values()) {
      viewer.preparing?.abort();
      viewer.media?.lifecycleAbort?.abort();
      this.tracking.end(viewer, reason);
      void this.stopMedia(room, viewer.media);
      void this.reporting?.end(viewer, reason);
      viewer.media = undefined;
      viewer.ready = false;
      if (reason === 'media-changed' || reason === 'room-reset') {
        viewer.compatible = false;
        viewer.fallback = undefined;
        viewer.subtitleOffset = 0;
        if (viewer.trackChoice) {
          viewer.trackChoice.audioId = 'auto';
          if (viewer.trackChoice.subtitleId !== 'off') viewer.trackChoice.subtitleId = 'auto';
        }
      }
    }
  },
  // Work ownership includes preparation and cleanup, not just the durable
  // commit receipt. Preloads have their own lifetime rather than their caller's.
  /**
   * @param {Room} room
   * @param {(work: MediaWork) => any} action
   * @param {{kind?: MediaWork['kind'], signal?: AbortSignal, timeoutMs?: number}} [options]
   * @returns {MediaWork}
   */
  startMediaWork(room, action, { kind = 'preload', signal, timeoutMs } = {}) {
    const controller = new AbortController();
    const limit =
      timeoutMs ??
      (kind === 'transition' || kind === 'preload'
        ? Math.max(30000, ...(this.providers?.list || []).map(p => p.root?.prepareTimeoutMs || 0))
        : 30000);
    const work = {
      room,
      kind,
      controller,
      committing: false,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(limit), ...(signal ? [signal] : [])]),
      promise: Promise.resolve(),
    };
    this.mediaWork.add(work);
    try {
      work.promise = Promise.resolve(
        runOperation(work.signal, () => {
          work.signal.throwIfAborted();
          return action(work);
        }),
      );
    } catch (error) {
      work.promise = Promise.reject(error);
    }
    const done = () => this.mediaWork.delete(work);
    work.promise.then(done, done);
    return work;
  },
  stopMedia(room, media) {
    if (!media) return Promise.resolve();
    return this.startMediaWork(room, () => this.providers.stop(media), { kind: 'cleanup' }).promise;
  },
  async drainMedia(room) {
    const owned = this.shutdownDeadline ? undefined : createDeadline(this.mediaDrainMs);
    const deadline = this.shutdownDeadline || owned.signal;
    try {
      let failure;
      for (;;) {
        const pending = [...this.mediaWork].filter(work => !room || work.room === room);
        if (!pending.length) break;
        for (const work of pending) if (work.kind !== 'cleanup' && !work.committing) work.controller.abort();
        const results = await waitFor(Promise.allSettled(pending.map(work => work.promise)), deadline);
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected' && (pending[index].kind === 'cleanup' || !pending[index].signal.aborted))
            failure ||= result.reason;
        }
      }
      if (failure) throw failure;
    } finally {
      owned?.clear();
    }
  },
  /** Notifies media providers that want to pre-warm upcoming queue items on disk. */
  warmQueue(roomId) {
    if (this.shuttingDown || !roomId || !this.providers) return;
    if (this.hub?.rooms?.get(roomId)?.closed) return;
    const items = this.roomState.queue
      .pending(roomId)
      .slice(0, 2)
      .filter(item => item?.mediaId && item.mediaId !== 'demo');
    if (!items.length) return;
    const byServer = new Map();
    for (const item of items) {
      const key = item.serverId || '';
      if (!byServer.has(key)) byServer.set(key, []);
      byServer.get(key).push({
        id: item.mediaId,
        title: item.title,
        duration: item.duration,
        type: item.type,
        serverId: item.serverId,
      });
    }
    void Promise.allSettled(
      [...byServer.entries()].map(async ([serverId, serverItems]) => {
        const entry = serverId
          ? await this.providers.find(serverId).catch(() => undefined)
          : this.providers.list.length <= 1
            ? this.providers.primary
            : undefined;
        if (!entry?.root?.warmQueue) return;
        try {
          await entry.root.warmQueue(serverItems);
        } catch (error) {
          this.hub?.logger?.warn?.('QueueWarm', error?.message || String(error));
        }
      }),
    );
  },
  /**
   * Prepare-then-adopt for autoplay. During the countdown the next video's metadata, its
   * video check and every viewer's stream are prepared through the normal paths; when the
   * room switches, each viewer adopts theirs instead of starting cold. Anything not adopted
   * is stopped.
   */
  preloadNext(room, countdown, next, actor) {
    this.dropPreload(room);
    if (
      this.shuttingDown ||
      room.closed ||
      !next?.mediaId ||
      next.mediaId === 'demo' ||
      next.serverId?.startsWith('peer:')
    )
      return;
    const fromMediaVersion = room.mediaVersion;
    const preload = (room.preload = /** @type {Preload} */ ({
      countdown: countdown.id,
      mediaId: next.mediaId,
      fromMediaVersion,
      startAt: Number(next.position) || 0,
      viewers: new Map(),
      viewerMedia: new Map(),
    }));
    preload.work = this.startMediaWork(room, async work => {
      const provider = await this.hub.mediaFor(actor, next.serverId, { roomId: room.roomId });
      const source = await provider.prepare(next.mediaId, 'direct', false, undefined, undefined, { sourceOnly: true });
      if (preload.dropped || work.signal.aborted) {
        await this.stopMedia(room, source);
        return;
      }
      source.roomServerId = await this.providers.identify(source);
      source.shareKey ||= [room.roomId, 'next', preload.countdown];
      if (!this.providers.owner(source?.provider)?.direct?.enabled) this.mediaChecks.start(source);
      preload.media = source;
      const settings = this.hub.config.transcoding;
      if (settings?.fallback?.enabled && settings.uburoom && source.tracks) {
        preload.fallbackStream = new FallbackStream({
          av1: this.pipeline.av1,
          settings,
          source,
          shareKey: [room.roomId, 'next', preload.countdown],
          authorized: async () => !preload.dropped && (!provider.allows || (await provider.allows(source.id))),
        });
        preload.fallbackStream.reconcile(preload.startAt, true);
      }
      return source;
    });
    preload.source = preload.work.promise;
    void preload.source.then(
      source => {
        if (!source || preload.dropped || room.mediaVersion !== preload.fromMediaVersion) return;
        for (const [viewerId, viewer] of room.viewers)
          if (!(viewer.delivery?.mode === 'local' && !viewer.delivery.mediaVersion))
            preload.viewers.set(viewerId, this.preloadViewer(room, preload, source, viewerId, viewer));
      },
      () => {},
    );
  },
  /** A viewer's preloaded stream for the room's current video, if it still fits them. */
  takePreload(room, viewerId, viewer, source, provider) {
    const preload = room.adoptable,
      task =
        preload?.media && preload.media === source && preload.mediaVersion === room.mediaVersion
          ? preload.viewers.get(viewerId)
          : undefined;
    if (!task) return;
    preload.viewers.delete(viewerId);
    preload.viewerMedia?.delete(viewerId);
    return task.then(
      result => {
        if (result?.principal === provider.principal && result.choices === this.streamChoices(viewer)) {
          result.adopted = true;
          return result.media;
        }
        if (result?.media) void this.stopMedia(room, result.media);
      },
      () => undefined,
    );
  },
  dropPreload(room, preload = room.preload) {
    if (!preload || preload.dropped) return;
    preload.dropped = true;
    preload.work?.controller.abort();
    preload.fallbackStream?.close();
    preload.fallbackStream = undefined;
    if (room.preload === preload) room.preload = undefined;
    if (room.adoptable === preload) room.adoptable = undefined;
    clearTimeout(preload.expiry);
    const viewers = [...preload.viewers.values()];
    preload.viewers.clear();
    preload.viewerMedia?.clear();
    // Register cleanup before yielding, even when all preparation promises have
    // already settled, so shutdown cannot miss their deferred continuations.
    this.startMediaWork(
      room,
      async () => {
        const results = await Promise.allSettled(viewers);
        for (const result of results)
          if (result.status === 'fulfilled' && result.value?.media && !result.value.adopted)
            await this.providers.stop(result.value.media);
        const source = await preload.source.catch(() => undefined);
        if (!preload.sourceAdopted && source) await this.providers.stop(source);
      },
      { kind: 'cleanup' },
    );
  },
  /** Runs what a committed room event asks of the server, in order. */
  roomEffect(room, effect, removed) {
    switch (effect.type) {
      case 'poll-closed': {
        const { poll, winner } = effect;
        if (poll.onClose !== 'results' && winner?.media) {
          void this.executePollWinAction(room, poll, winner);
        }
        return;
      }
      case 'cancel-autoplay':
        return this.cancelAutoplay(room);
      case 'continuous-handoff':
        return continuePlaybackEnd(room, effect.previousEpoch);
      case 'clear-playback-end':
        return clearPlaybackEnd(room);
      case 'save':
        return void this.roomState.save(room).catch(() => {});
      case 'checkpoint':
        // A save or transition already in flight writes the room itself; a frozen room keeps its last save.
        if (room.saving || room.transition || room.frozen) return;
        return void this.roomState.save(room).catch(() => {});
      case 'hide':
        // Frozen rooms retain their mailbox and command fences until actual close.
        if (room.retainedEntryId === undefined)
          room.retainedEntryId = this.roomState.queue.current(room.roomId)?.id || null;
        return;
      case 'reveal':
        delete room.retainedEntryId;
        return void this.hub.rooms.set(room.roomId, room);
      case 'remove':
        return void this.removeRoom(room, effect.save).catch(() => {});
      case 'viewer-admitted': {
        const viewer = room.viewers.get(effect.viewerId);
        if (viewer) {
          if (effect.event?.alive) viewer.alive = effect.event.alive;
          effect.event?.onAdmitted?.(room, viewer);
        }
        return;
      }
      case 'viewer-joined': {
        const viewer = room.viewers.get(effect.viewerId);
        this.hub.logger.info(
          'Room',
          `Viewer "${viewer?.name || viewer?.userId}" joined "${room.name || room.roomId}" (viewers: ${room.viewers.size})`,
        );
        this.roomState.store.touch(room.roomId);
        return void this.roomState.save(room).catch(() => {});
      }
      case 'viewer-reconnected':
        return this.reporting?.reconnect(room, room.viewers.get(effect.viewerId), effect.saved);
      case 'viewer-removed': {
        const viewer = removed.get(effect.viewerId);
        this.onViewerRemoved?.(effect.viewerId);
        if (viewer) require('./direct').removed(room, viewer);
        if (!viewer) return;
        viewer.preparing?.abort();
        clearTimeout(viewer.streamRetry);
        clearTimeout(viewer.observationTimer);
        this.tracking.end(viewer, effect.tracking);
        void this.providers.stop(viewer.media);
        void this.reporting?.end(viewer, effect.reporting);
        if (effect.left)
          this.hub.logger.info(
            'Room',
            `Viewer "${viewer.name || effect.viewerId}" left "${room.name || room.roomId}" (remaining: ${room.viewers.size})`,
          );
        return;
      }
      case 'reporting-ended':
        return void this.reporting?.endViewer(room, effect.viewerId, effect.reason);
      case 'kicked':
        for (const id of effect.viewerIds)
          if (removed.has(id)) require('./direct').removed(room, removed.get(id), true);
        for (const socket of new Set(effect.viewerIds.map(id => removed.get(id)?.watchSocket).filter(Boolean)))
          socket.watchKick?.(room.roomId);
        return;
      case 'host-elected':
        return void this.confirmHost(room, effect.viewerId, effect.replay).catch(() => {});
      case 'recovery-finished':
        return void this.roomState.recoveries.delete(room.roomId);
      case 'started':
        // The start completes a play someone already asked for; it persists like that play.
        this.reconcileFallback(room);
        return void this.roomState.save(room).catch(() => {});
    }
  },
  /**
   * The election chose this tab using what the room knows. Its connection and media
   * access are checked here, outside the mailbox; a tab that fails is passed over and
   * the room elects again. A playing room resumes through its new host's play.
   */
  async confirmHost(room, viewerId, replay) {
    const viewer = room.viewers.get(viewerId);
    if (!viewer) return;
    const { epoch, mediaVersion, playPauseGeneration } = room;
    const usable = (!viewer.alive || (await viewer.alive())) && (await this.canView(room, viewer.actor));
    if (this.rooms.get(room.roomId) !== room || room.hostViewerId !== viewerId || room.viewers.get(viewerId) !== viewer)
      return;
    if (!usable) {
      (room.passedOverHosts ||= new Set()).add(viewerId);
      void this.coordinator.dispatch(room, { type: 'elect', exclude: [...room.passedOverHosts] });
      return;
    }
    room.passedOverHosts = undefined;
    if (replay && room.playPauseGeneration === playPauseGeneration)
      await this.hub.dispatch(
        { ...viewer.actor, watchViewerId: viewerId, watchHostResume: true },
        { roomId: room.roomId, action: 'media.play' },
        { room, epoch, mediaVersion },
      );
  },
  // Server maintenance, not room lifecycle: provider transcodes nothing holds are ended once a minute.
  maintainProviderSessions() {
    if (this.providers.configured && !this.shuttingDown && Date.now() - (this.sessionsCheckedAt || 0) >= 60000) {
      this.sessionsCheckedAt = Date.now();
      void this.reconcileProviderSessions().catch(() => {});
    }
  },
  /** Transcode sessions that something in uburoom still holds. */
  transcodesInUse() {
    const ids = new Set(),
      add = media => {
        if (media?.transcodeId) ids.add(media.transcodeId);
      },
      addPreload = preload => {
        if (!preload || preload.dropped) return;
        add(preload.media);
        for (const media of preload.viewerMedia?.values() || []) add(media);
      };
    for (const room of this.rooms.values()) {
      add(room.media);
      addPreload(room.preload);
      addPreload(room.adoptable);
      for (const viewer of room.viewers.values()) add(viewer.media);
      for (const viewer of room.disconnectedViewers.values()) add(viewer.media);
    }
    for (const group of this.pipeline?.hlsPool.groups.values() || []) add(group.media);
    return ids;
  },
  reconcileProviderSessions() {
    return this.providers.reconcileSessions(this.transcodesInUse());
  },
};
