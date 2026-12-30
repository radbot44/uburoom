// @ts-check
'use strict';
const { fromProvider } = require('../media-provider');
/** @typedef {import('../types').Room} Room */
/** @typedef {import('../types').Viewer} Viewer */
/** @typedef {import('../types').Actor} Actor */
/** @typedef {import('../types').RoomDescriptor} RoomDescriptor */
/** @typedef {import('../types').EngineCommand} EngineCommand */
/** @typedef {{room: Room, kind: 'preload'|'transition'|'cleanup', controller: AbortController, signal: AbortSignal, committing: boolean, promise: Promise<any>}} MediaWork */
/** @typedef {{countdown: any, mediaId: string, startAt: number, viewers: Map<string, any>, work?: MediaWork, dropped?: boolean, media?: any, fallbackStream?: InstanceType<typeof import('../fallback-stream').FallbackStream>, source?: Promise<any>}} Preload */

const { FallbackStream } = require('../fallback-stream');
const { SharedTask, currentSignal, runOperation, waitFor } = require('../operation');
const { randomUUID } = require('node:crypto');
const Engine = require('../../shared/engine.mjs');
const { PlaybackError } = require('../errors');
const { PlaybackTracking } = require('../playback-tracking');
const SubtitleResources = require('../subtitle-resources');
const { TRANSCODE_PING_MS, expired, wantsLocalDelivery } = require('./common');
const queueProbes = new WeakMap();

/**
 * Each viewer's own stream: preparation, quality, preloads, retries and fallback delivery.
 * Methods of Watch (server/watch.js), which composes these modules onto its prototype.
 */
module.exports = {
  /**
   * Start a viewer's first text subtitle window as soon as their stream exists, with the
   * same bounds the player asks for first, so its request finds it ready. Image and ASS
   * subtitles load differently and are left alone; extraction stays capped by its module.
   */
  warmSubtitles(media, seconds) {
    if (media?.selection?.subtitle?.delivery !== 'cues' || media.unavailable) return;
    const store = this.pipeline?.subtitleResources || SubtitleResources;
    void store
      .window(this.pipeline?.av1, media, {
        atMs: Math.max(0, seconds || 0) * 1000,
        beforeMs: 5000,
        afterMs: 15000,
      })
      .catch(() => {});
  },
  /**
   * True when the room's current media comes from a Plex provider with Direct Delivery
   * enabled AND no active viewer or fallback stream is pulling media bytes through uburoom.
   */
  isStrictDirectPlexRoom(room, media = room?.media) {
    if (!room || !media || room.media !== media) return false;
    const owner = this.providers.owner(media.provider);
    if (!owner?.direct?.enabled) return false;
    if (room.fallbackStream?.active) return false;
    for (const viewer of room.viewers.values()) {
      if (!viewer.media || viewer.media.format === 'local' || viewer.media.unavailable) continue;
      if (viewer.media.av1Lease || viewer.media.remuxLease) return false;
      if (viewer.media.format === 'hls' && !viewer.media.directHls) return false;
      if (viewer.directProxyVersion === room.mediaVersion) return false;
      if (
        viewer.directFileResolved?.media === viewer.media &&
        viewer.directFileResolved.settled &&
        !viewer.directFileResolved.url
      ) {
        return false;
      }
    }
    return true;
  },
  maybeStartLazyMediaCheck(room) {
    if (!room?.media) return;
    if (this.providers.owner(room.media.provider)?.direct?.enabled && !this.isStrictDirectPlexRoom(room)) {
      this.mediaChecks.start(room.media);
    }
  },
  // What a viewer's stream depends on; a preload is adopted only if none of it changed.
  /** The provider that holds a room's video, as this person may use it. */
  streamScope(actor, media, roomId) {
    return this.hub.mediaFor(
      actor,
      fromProvider(media) ? media.roomServerId : undefined,
      roomId ? { roomId } : undefined,
    );
  },
  /** A provider's catalog for work no one person asked for: as a viewer sees it, else as configured. */
  async catalogScope(actor, serverId, roomId) {
    const opts = roomId ? { roomId } : undefined;
    return actor ? this.hub.mediaFor(actor, serverId, opts) : (await this.providers.select(serverId, opts)).root;
  },
  streamChoices(viewer) {
    const allowUbu = this.ubuplayerEnabled();
    const canUbu = allowUbu && Boolean(viewer.ubuplayer);
    return JSON.stringify([
      viewer.preferredQuality || viewer.quality,
      viewer.compatible,
      viewer.fallback,
      viewer.trackChoice,
      viewer.browserSubtitles,
      viewer.localCodecs,
      canUbu,
      canUbu && Boolean(viewer.gpuTonemap),
    ]);
  },
  preloadViewer(room, preload, source, viewerId, viewer) {
    const current = () =>
      !this.shuttingDown && !room.closed && !preload.dropped && room.viewers.get(viewerId) === viewer;
    return this.startMediaWork(
      room,
      async work => {
        const provider = await this.streamScope(viewer.actor, source, room.roomId),
          choices = this.streamChoices(viewer);
        const authorized = async () =>
          current() &&
          (!viewer.alive || (await viewer.alive())) &&
          (await this.canView(room, viewer.actor)) &&
          current();
        if (!(await authorized())) return;
        const media = await this.prepareQuality(
          room,
          viewer,
          provider,
          source,
          viewer.preferredQuality || viewer.quality,
          viewer.compatible,
          viewer.fallback,
          authorized,
          { shareKey: [room.roomId, 'next', preload.countdown], subtitlePreload: work.signal },
        ).catch(async error => {
          await this.discardFailed(error);
          throw error;
        });
        if (!current() || work.signal.aborted) {
          await this.stopMedia(room, media);
          return;
        }
        preload.viewerMedia?.set(viewerId, media);
        this.warmSubtitles(media, preload.startAt);
        return { media, choices, principal: provider.principal };
      },
      { signal: preload.work?.signal },
    ).promise;
  },
  /** Stops what a failed preparation left behind, when nobody keeps it to recover from. */
  async discardFailed(error) {
    const media = error?.media;
    if (!media) return;
    error.media = undefined;
    await this.providers.stop(media);
  },
  async prepareQuality(room, viewer, provider, source, requested, compatible, fallback, authorized, extraOptions) {
    const opts =
      typeof authorized === 'object' && authorized !== null && typeof authorized !== 'function'
        ? { ...authorized, ...extraOptions }
        : { authorized, ...extraOptions };
    const authFn = opts.authorized;
    if (source.unavailable)
      source = await provider.prepare(source.id, 'direct', false, undefined, undefined, { sourceOnly: true });
    const { candidates, playable } = require('../quality-options');
    const choices = this.providers.qualities(source);
    if (!choices.length)
      throw new PlaybackError(
        'No configured quality is available for this video. Ask the owner to offer a lower quality or Original.',
      );
    const options = playable(choices, requested, source),
      quality = options[0].id,
      wanted = Engine.qualityId(requested),
      // The default preference on a server without Original: nobody asked for anything else.
      unchosen = wanted === 'direct' && !choices.some(q => q.id === 'direct'),
      aboveCeiling = !unchosen && !candidates(choices, requested, source).length;
    const allowUbu = this.ubuplayerEnabled();
    const canUbu = allowUbu && Boolean(viewer.ubuplayer);
    const prepare = (value, sharedOnly = false) =>
      this.prepareOutput(room, viewer, provider, source, value, compatible, fallback, {
        ...viewer.trackChoice,
        browserSubtitles: viewer.browserSubtitles,
        localCodecs: viewer.localCodecs,
        ubuplayer: canUbu,
        gpuTonemap: canUbu && Boolean(viewer.gpuTonemap),
        shareKey: [room.roomId, room.mediaVersion],
        shareWaitMs: 8000,
        ...opts,
        authorized: authFn,
        sharedOnly,
      });
    let media;
    try {
      media = await prepare(quality);
    } catch (error) {
      if (!error.conversionCapacity) throw error;
      try {
        for (const option of options.slice(1)) {
          try {
            media = await prepare(option.id, true);
            break;
          } catch (next) {
            if (!next.conversionCapacity) throw next;
            await this.discardFailed(next);
          }
        }
      } catch (next) {
        await this.discardFailed(error);
        throw next;
      }
      if (!media) throw error;
      await this.discardFailed(error);
    }
    const playing = choices.find(q => q.id === media.quality)?.label || media.quality;
    media.qualityNotice = aboveCeiling
      ? 'Your preferred quality is not offered for this video. Playing ' + playing + '.'
      : !unchosen && media.quality !== wanted && media.quality !== 'direct'
        ? 'Your requested quality is unavailable. Playing ' +
          playing +
          '. You can try your preferred quality again later.'
        : '';
    return media;
  },
  prepareOutput(room, viewer, provider, source, quality, compatible, fallback, choices) {
    return provider.prepare(source.id, quality, compatible, source, fallback, {
      ...choices,
      directPlan: () => this.providers.directPlan(provider, viewer, room, choices.authorized),
    });
  },
  queueUnavailable(room, viewer) {
    const probe = queueProbes.get(viewer);
    if (!probe || probe.media !== room.media || probe.revision !== this.roomState.queue.room(room.roomId).queueRevision)
      return [];
    return probe.missing;
  },
  refreshQueueAvailability(room, viewer) {
    const queue = this.roomState.queue;
    const media = room.media;
    const revision = queue.room(room.roomId).queueRevision;
    const actor = viewer.actor;
    const previous = queueProbes.get(viewer);
    const sameScope =
      previous && previous.media === media && previous.revision === revision && previous.actor === actor;
    if (sameScope && (previous.running || this.clock.now() < previous.retryAt)) return;
    previous?.controller.abort();
    const entries = queue.pending(room.roomId).filter(item => item.mediaId !== 'demo');
    const probe = {
      media,
      revision,
      actor,
      missing: sameScope ? previous.missing : [],
      running: true,
      retryAt: 0,
      controller: new AbortController(),
    };
    queueProbes.set(viewer, probe);
    if (!sameScope && previous?.missing.length) this.viewerChanged(room, viewer.viewerId);
    if (!entries.length) {
      probe.running = false;
      probe.retryAt = this.clock.now() + 15000;
      return;
    }
    const current = () =>
      this.rooms.get(room.roomId) === room &&
      room.media === media &&
      room.viewers.get(viewer.viewerId) === viewer &&
      viewer.actor === actor &&
      viewer.access?.ok !== false &&
      queueProbes.get(viewer) === probe &&
      queue.room(room.roomId).queueRevision === revision;
    const bySource = new Map();
    for (const item of entries) {
      const serverId = item.serverId ?? media?.roomServerId;
      if (!bySource.has(serverId)) bySource.set(serverId, []);
      bySource.get(serverId).push(item);
    }
    const signal = AbortSignal.any([probe.controller.signal, AbortSignal.timeout(5000)]);
    const sources = bySource.entries();
    const absent = new Set();
    const check = async () => {
      for (const [serverId, items] of sources) {
        if (signal.aborted || !current()) return;
        try {
          const scope = await waitFor(this.hub.mediaFor(actor, serverId, { roomId: room.roomId }), signal);
          if (!scope.availability || !current()) continue;
          const status = await waitFor(scope.availability(items.map(item => item.mediaId)), signal);
          if (!current()) return;
          for (const item of items) if (status.get(item.mediaId) === false) absent.add(item);
        } catch {
          // Unknown queue availability is independent of the current stream.
        }
      }
    };
    // Start after the current preparation has had a chance to issue its requests.
    setImmediate(() => {
      void runOperation(signal, () => Promise.all([check(), check()])).finally(() => {
        probe.running = false;
        probe.retryAt = this.clock.now() + 15000;
        if (!current()) return;
        const missing = entries
          .filter(item => absent.has(item))
          .map(({ id, mediaId, title, serverId }) => ({
            id,
            mediaId,
            title,
            serverId: serverId ?? media?.roomServerId,
          }));
        if (JSON.stringify(missing) === JSON.stringify(probe.missing)) return;
        probe.missing = missing;
        this.viewerChanged(room, viewer.viewerId);
      });
    });
  },
  async prepareViewer(room, actor, viewerId, preparation = {}) {
    const viewer = room.viewers.get(viewerId),
      version = room.mediaVersion;
    if (!viewer || viewer.userId !== actor.userId || viewer.access?.ok === false) return;
    this.refreshQueueAvailability(room, viewer);
    const needsProvider = fromProvider(room.media);
    let provider;
    if (needsProvider) {
      try {
        provider = await this.streamScope(actor, room.media, room.roomId);
      } catch (error) {
        // The provider cannot answer: keep what the viewer has and try again shortly.
        if (this.providerFailed(error, room.media?.roomServerId)) {
          this.retryStream(room, viewerId, 1000);
          return viewer.media;
        }
        throw error;
      }
    }
    if (room.mediaVersion !== version || room.viewers.get(viewerId) !== viewer) return;
    const source = room.media;
    viewer.unavailableMedia = [];
    if (needsProvider && provider?.availability) {
      let available;
      try {
        available = (await provider.availability([source.id], { preparation })).get(source.id);
        this.providerResponded(source.roomServerId);
      } catch (error) {
        if (!this.providerFailed(error, source.roomServerId)) throw error;
      }
      if (room.mediaVersion !== version || room.viewers.get(viewerId) !== viewer) return;
      if (available === false) {
        const item = this.roomState.queue.current(room.roomId);
        viewer.unavailableMedia = [
          {
            id: item?.mediaId === source.id && item?.serverId === source.roomServerId ? item.id : source.id,
            mediaId: source.id,
            title: source.title,
            serverId: source.roomServerId,
          },
        ];
        if (!viewer.media?.unavailable) {
          this.tracking.end(viewer, 'media-unavailable');
          void this.reporting?.end(viewer, 'media-unavailable');
          await this.providers.stop(viewer.media);
        }
        return this.inRoom(room, () => {
          if (room.mediaVersion !== version || room.viewers.get(viewerId) !== viewer) return;
          viewer.media = {
            id: room.media.id,
            title: room.media.title,
            duration: room.media.duration,
            kind: room.media.kind,
            format: 'unavailable',
            resources: new Map(),
            unavailable: true,
            playbackError: room.media.title + ' is unavailable.',
          };
          viewer.mediaVersion = version;
          viewer.streamVersion = randomUUID();
          viewer.ready = false;
          void this.coordinator.dispatch(room, { type: 'stream', viewerId, available: false });
          this.changed(room);
          return viewer.media;
        });
      }
      if (available === true && viewer.media?.unavailable) viewer.media = undefined;
    }
    const browserFile = source?.kind === 'peer';
    const wantLocal = browserFile || wantsLocalDelivery(viewer, version, this.ubuplayerEnabled());
    if (!wantLocal && viewer.delivery !== 'stream') viewer.delivery = 'stream';
    if (!room.media) return;
    if (wantLocal) {
      if (
        viewer.media &&
        viewer.mediaVersion === version &&
        viewer.media.format === 'local' &&
        (!viewer.media.principal || !provider || viewer.media.principal === provider.principal)
      )
        return viewer.media;
      let preparedLocal;
      if (needsProvider && typeof provider?.prepare === 'function' && typeof provider?.stop === 'function') {
        try {
          preparedLocal = await provider.prepare(room.media.id, 'direct', false, room.media, undefined, {
            ...viewer.trackChoice,
            preparation,
            browserSubtitles: viewer.browserSubtitles,
            sourceOnly: true,
          });
        } catch {
          preparedLocal = undefined;
        }
      }
      return this.inRoom(room, () => {
        if (
          room.mediaVersion !== version ||
          room.viewers.get(viewerId) !== viewer ||
          (!browserFile && !wantsLocalDelivery(viewer, version, this.ubuplayerEnabled()))
        ) {
          if (preparedLocal && typeof preparedLocal.provider?.stop === 'function')
            void this.providers.stop(preparedLocal);
          return;
        }
        this.tracking.end(viewer, 'stream-changed');
        void this.reporting?.end(viewer, 'stream-changed');
        const previous = viewer.media;
        viewer.directDelivery = undefined;
        viewer.directFileResolved = undefined;
        if (preparedLocal && typeof preparedLocal.provider?.stop === 'function' && preparedLocal.tracks) {
          preparedLocal.format = 'local';
          preparedLocal.deliveryReason = 'local-file';
          preparedLocal.shareKey ||= [room.roomId, version];
          preparedLocal.subtitleAbort ||= new AbortController();
          if (previous) SubtitleResources.transfer(previous, preparedLocal);
          viewer.media = preparedLocal;
        } else {
          viewer.media = {
            id: room.media.id,
            title: room.media.title,
            duration: room.media.duration,
            kind: room.media.kind,
            format: 'local',
            deliveryReason: 'local-file',
            ...(provider?.principal ? { principal: provider.principal } : {}),
            resources: new Map(),
            subtitleAbort: new AbortController(),
            chapters: room.media.chapters || [],
            markers: room.media.markers || [],
          };
        }
        if (previous && previous !== viewer.media) void this.providers.stop(previous);
        viewer.mediaVersion = version;
        viewer.streamVersion = randomUUID();
        viewer.ready = false;
        void this.coordinator.dispatch(room, { type: 'stream', viewerId, available: true });
        this.changed(room);
        return viewer.media;
      });
    }
    const leavingLocal = !wantLocal && viewer.media?.format === 'local';
    const background =
      !!this.fallbackFor(room, viewer) && (viewer.media?.bootstrapFallback || viewer.media?.playbackError);
    if (
      viewer.media &&
      !leavingLocal &&
      viewer.mediaVersion === version &&
      (!viewer.media.principal || !provider || viewer.media.principal === provider.principal) &&
      (!background || this.clock.now() < (viewer.fallbackRetryAt || 0))
    )
      return viewer.media;
    // Collapse concurrent polls for this one viewer, never across viewers.
    if (viewer.preparing) {
      if (background) return viewer.media;
      await Promise.race([
        this.joinPreparation(viewer.preparing, room.media?.roomServerId),
        viewer.preparing.bootstrap || viewer.preparing.promise,
      ]);
      return room.mediaVersion !== version ? this.prepareViewer(room, actor, viewerId) : viewer.media;
    }
    if (background) {
      viewer.fallbackRetryAt = this.clock.now() + 60000;
      this.retryStream(room, viewerId, 60000);
    }
    let bootstrapReady;
    const bootstrap = new Promise(resolve => {
      bootstrapReady = resolve;
    });
    /** @type {InstanceType<typeof SharedTask> & {bootstrap?: Promise<void>}} */
    const job = new SharedTask(
      async () => {
        // Bootstrap and the chosen output share one preparation lifetime, so
        // concurrent polls cannot create competing metadata or conversion work.
        if ((!viewer.media || leavingLocal) && this.fallbackFor(room, viewer)) {
          await this.replaceViewer(
            room,
            actor,
            viewerId,
            async (authorized, source) => {
              const media = await provider.prepare(
                source.id,
                viewer.preferredQuality || viewer.quality,
                false,
                source,
                undefined,
                {
                  ...viewer.trackChoice,
                  browserSubtitles: viewer.browserSubtitles,
                  sourceOnly: true,
                  authorized,
                  preparation,
                },
              );
              if (media.selection?.subtitle?.delivery === 'burn') {
                await this.providers.stop(media);
                return this.prepareQuality(
                  room,
                  viewer,
                  provider,
                  source,
                  viewer.preferredQuality || viewer.quality,
                  viewer.compatible,
                  viewer.fallback,
                  authorized,
                  { preparation },
                );
              }
              media.bootstrapFallback = true;
              return media;
            },
            { retainUnavailable: true },
          );
          if (viewer.media?.bootstrapFallback) {
            viewer.fallbackRetryAt = this.clock.now() + 60000;
            this.retryStream(room, viewerId, 60000);
            void job.join(new AbortController().signal).catch(() => {});
            bootstrapReady();
          } else return;
        }
        await this.replaceViewer(
          room,
          actor,
          viewerId,
          async (authorized, source) =>
            source.kind === 'demo'
              ? source
              : (await this.takePreload(room, viewerId, viewer, source, provider)) ||
                this.prepareQuality(
                  room,
                  viewer,
                  provider,
                  source,
                  viewer.preferredQuality || viewer.quality,
                  viewer.compatible,
                  viewer.fallback,
                  authorized,
                  { preparation },
                ),
          { retainUnavailable: true },
        );
        if (viewer.media?.quality) viewer.quality = viewer.media.quality;
        if (room.mediaVersion === version && room.state.paused) this.warmSubtitles(viewer.media, this.position(room));
      },
      { timeoutMs: 120000, idleMs: 15000 },
    );
    job.bootstrap = bootstrap;
    job.promise
      .finally(() => {
        if (viewer.preparing === job) viewer.preparing = undefined;
      })
      .catch(() => {});
    viewer.preparing = job;
    if (background) {
      void job.join(new AbortController().signal).catch(() => {});
      return viewer.media;
    }
    await Promise.race([this.joinPreparation(job, source?.roomServerId), bootstrap]);
    return room.mediaVersion !== version ? this.prepareViewer(room, actor, viewerId) : viewer.media;
  },
  // Superseded preparation is not a failed request. A 4xx here would tell this
  // viewer the room is gone merely because someone else changed the media.
  async joinPreparation(job, serverId) {
    try {
      await job.join();
    } catch (error) {
      currentSignal()?.throwIfAborted();
      if (!job.signal.aborted && !this.providerFailed(error, serverId)) throw error;
    }
  },
  /**
   * @param {Room} room
   * @param {Actor} actor
   * @param {string} viewerId
   * @param {(authorized: () => Promise<boolean>, source: any) => Promise<any>} prepare
   * @param {{ticket?: import('../core').Ticket, retainUnavailable?: boolean, accept?: (media: any) => boolean}} [options]
   */
  async replaceViewer(
    room,
    actor,
    viewerId,
    prepare,
    { ticket = undefined, retainUnavailable = false, accept = () => true } = {},
  ) {
    const viewer = room.viewers.get(viewerId),
      version = room.mediaVersion,
      current = viewer?.media,
      stream = viewer?.streamVersion,
      source = room.media;
    if (!viewer || viewer.userId !== actor.userId)
      return { status: 'unavailable', message: 'Room changed or command expired.' };
    const signal = currentSignal();
    const matches = () =>
      !signal?.aborted &&
      room.mediaVersion === version &&
      room.viewers.get(viewerId) === viewer &&
      viewer.media === current &&
      viewer.streamVersion === stream;
    const admitted = () => matches() && (!ticket || this.hub.current(ticket));
    const authorized = async () =>
      admitted() && (await this.canView(room, actor)) && (!viewer.alive || (await viewer.alive())) && admitted();
    let media,
      adopted = false;
    try {
      if (!(await authorized())) return { status: 'unavailable', message: 'Room changed or command expired.' };
      try {
        media = await prepare(authorized, source);
      } catch (error) {
        if (retainUnavailable && error.code === 'MEDIA_UNAVAILABLE') {
          media = {
            id: source.id,
            title: source.title,
            duration: source.duration,
            kind: source.kind,
            resources: new Map(),
            unavailable: true,
            format: 'unavailable',
            playbackError: error.message,
          };
        } else {
          const failure = /** @type {InstanceType<typeof PlaybackError> & {media?: any}} */ (error);
          if (!retainUnavailable || !(failure instanceof PlaybackError) || !failure.media) {
            await this.discardFailed(failure);
            throw error;
          }
          // Preserve the catalog so Off/another subtitle can recover a failed burn.
          media = failure.media;
          media.format = 'unavailable';
          media.playbackError = error.message;
        }
      }
      const usable = await authorized();
      // Back in the mailbox: the stream is adopted only by the same viewer, video and stream.
      return await this.inRoom(room, () => {
        if (!usable || !admitted()) return expired();
        if (!accept(media)) throw new PlaybackError('This stream could not be refreshed.');
        this.tracking.end(viewer, 'stream-changed');
        void this.reporting?.end(viewer, 'stream-changed');
        viewer.media = media;
        if (media.format !== 'local') viewer.delivery = 'stream';
        viewer.mediaVersion = version;
        viewer.streamVersion = randomUUID();
        viewer.directDelivery = undefined;
        viewer.directFileResolved = undefined;
        adopted = true;
        this.maybeStartLazyMediaCheck(room);
        if (media.unavailable) {
          const mediaServerId = fromProvider(media) ? media.roomServerId : undefined;
          const entry = this.roomState.queue.current(room.roomId);
          const matchingEntry =
            entry && entry.mediaId === media.id && (entry.serverId ?? mediaServerId) === mediaServerId
              ? entry
              : undefined;
          viewer.unavailableMedia = [
            ...(viewer.unavailableMedia || []).filter(
              item => item.mediaId !== media.id || (item.serverId ?? undefined) !== mediaServerId,
            ),
            {
              id: matchingEntry?.id || media.id,
              mediaId: media.id,
              title: media.title,
              ...(mediaServerId ? { serverId: mediaServerId } : {}),
            },
          ];
        }
        // A viewer with no stream can never report ready, so the room stops waiting for them
        // until they have one again.
        void this.coordinator.dispatch(room, { type: 'stream', viewerId, available: media.format !== 'unavailable' });
        if (current && current !== media) {
          SubtitleResources.transfer(current, media);
          void this.providers.stop(current);
        }
        if (media.requestAss && !media.unavailable) {
          // The transaction grant names the previous stream. An export can
          // outlive that transaction, so recheck the adopted stream itself.
          const active = () =>
            !this.shuttingDown &&
            !room.closed &&
            this.rooms.get(room.roomId) === room &&
            room.mediaVersion === version &&
            room.viewers.get(viewerId) === viewer &&
            viewer.media === media;
          const canRead = async () =>
            active() && (await this.canView(room, actor)) && (!viewer.alive || (await viewer.alive())) && active();
          this.pipeline?.subtitleResources?.prepareSelection?.(this.pipeline.av1, media, canRead);
        }
        return { status: 'applied' };
      });
    } finally {
      if (media && !adopted && media !== current && media !== room.media) await this.providers.stop(media);
    }
  },
  /**
   * Starts preparing every viewer's stream and checking the queue's availability, after
   * the room's media or queue changed. Each viewer's next state waits for their own stream.
   */
  prepareStreams(room) {
    if (this.rooms.get(room.roomId) !== room) return;
    const adoptable = room.adoptable;
    // A new identity for this post-commit check only. The provider can reuse
    // fresh file facts within it, never a grant, track choice or decoder.
    const preparation = {};
    const works = [...room.viewers].map(([viewerId, viewer]) =>
      this.prepareStream(room, viewer.actor, viewerId, preparation),
    );
    if (adoptable) {
      const pending = [
        ...works,
        ...[...room.viewers.values()].map(viewer => viewer.preparing?.promise).filter(Boolean),
      ];
      void Promise.allSettled(pending).then(() => {
        if (room.adoptable === adoptable) this.dropPreload(room, adoptable);
      });
    }
    this.requestEndingMeta(room);
    this.reconcileFallback(room);
  },
  /**
   * Prepares one viewer's stream (join, delivery change, retries). Returns the work,
   * which the viewer's published state waits for; nothing else does.
   * @returns {Promise<void>}
   */
  prepareStream(room, actor, viewerId, preparation = {}) {
    const viewer = room.viewers.get(viewerId);
    if (!viewer || this.shuttingDown || room.closed) return Promise.resolve();
    clearTimeout(viewer.streamRetry);
    const version = room.mediaVersion;
    const work = this.checkAccess(room, viewer)
      .then(ok => {
        if (!ok || room.viewers.get(viewerId) !== viewer) return;
        return this.prepareViewer(room, actor, viewerId, version === room.mediaVersion ? preparation : undefined);
      })
      .then(
        () => {
          const changed = viewer.streamFailure !== undefined;
          viewer.streamFailure = undefined;
          if (changed) this.changed(room);
          this.keepTranscodes(room);
        },
        error => {
          // Shown to this viewer until a retry succeeds, as the old once-a-second poll did.
          const changed = !viewer.streamFailure || viewer.streamFailure.message !== error.message;
          viewer.streamFailure = error;
          if (changed) this.changed(room);
          this.retryStream(room, viewerId, 1000);
        },
      );
    viewer.streamWork = work;
    void work.finally(() => {
      if (viewer.streamWork === work) viewer.streamWork = undefined;
    });
    return work;
  },
  /** Prepares a viewer's stream again after `ms` (a provider outage, a failure, a fallback retry). */
  retryStream(room, viewerId, ms) {
    const viewer = room.viewers.get(viewerId);
    if (!viewer) return;
    clearTimeout(viewer.streamRetry);
    viewer.streamRetry = setTimeout(() => {
      if (this.rooms.get(room.roomId) === room && room.viewers.get(viewerId) === viewer)
        void this.prepareStream(room, viewer.actor, viewerId);
    }, ms);
    viewer.streamRetry.unref?.();
  },
  /** Keeps open provider transcodes alive while any viewer streams through one. */
  keepTranscodes(room) {
    const ping = () => {
      const media = new Map(
        [...room.viewers.values()].filter(v => v.media?.transcodeId).map(v => [v.media.transcodeId, v.media]),
      );
      if (this.rooms.get(room.roomId) !== room || !media.size) {
        clearInterval(room.transcodePing);
        room.transcodePing = undefined;
        return;
      }
      for (const item of media.values()) void this.providers.ping(item);
    };
    if (room.transcodePing || ![...room.viewers.values()].some(v => v.media?.transcodeId)) return;
    room.transcodePing = setInterval(ping, TRANSCODE_PING_MS);
    room.transcodePing.unref?.();
    ping();
  },
  /** Ends a viewer's playback observation once it goes quiet (see PlaybackTracking). */
  observed(room, viewer) {
    clearTimeout(viewer.observationTimer);
    if (!viewer.tracking) return;
    viewer.observationTimer = setTimeout(() => {
      if (!viewer.tracking) return;
      this.tracking.expire(viewer);
      if (!viewer.tracking) void this.reporting?.end(viewer, 'observation-timeout');
      else this.observed(room, viewer);
    }, PlaybackTracking.OBSERVATION_GAP_MS + 1);
    viewer.observationTimer.unref?.();
  },
  reconcileFallback(room) {
    const settings = this.hub.config.transcoding;
    if (
      !settings?.fallback?.enabled ||
      !settings.uburoom ||
      settings.policy === 'disabled' ||
      !room.media ||
      !room.viewers.size ||
      !fromProvider(room.media)
    ) {
      room.fallbackStream?.close();
      room.fallbackStream = undefined;
      clearInterval(room.fallbackTimer);
      room.fallbackTimer = undefined;
      return;
    }
    if (!room.fallbackStream && room.media.tracks && this.pipeline?.av1) {
      const source = room.media,
        version = room.mediaVersion;
      room.fallbackStream = new FallbackStream({
        av1: this.pipeline.av1,
        settings,
        source,
        shareKey: [room.roomId, version],
        authorized: async () => {
          if (this.rooms.get(room.roomId) !== room || room.mediaVersion !== version) return false;
          for (const viewer of room.viewers.values())
            if ((!viewer.alive || (await viewer.alive())) && (await this.canView(room, viewer.actor))) return true;
          return false;
        },
        event: (event, fields) => this.hub.logger.info('Fallback', event, fields),
      });
    }
    const media = room.fallbackStream?.media;
    // Active fallback viewers retain their group even between chunk requests.
    // The existing health report distinguishes them from speculative warming.
    if (
      media &&
      [...room.viewers.values()].some(
        viewer =>
          viewer.syncQuality?.health?.format === media.format &&
          viewer.syncQuality.health.quality === media.quality &&
          this.clock.now() - viewer.syncQuality.updatedAt < 15000,
      )
    )
      media.av1Lease.group.viewerDemandAt = performance.now();
    room.fallbackStream?.reconcile(this.position(room), !room.state.paused);
    if (room.fallbackStream?.active) this.maybeStartLazyMediaCheck(room);
    // The fallback encoder follows the playhead once a second while it exists.
    if (room.fallbackStream && !room.fallbackTimer) {
      room.fallbackTimer = setInterval(() => {
        if (this.rooms.get(room.roomId) === room) this.reconcileFallback(room);
        else {
          clearInterval(room.fallbackTimer);
          room.fallbackTimer = undefined;
        }
      }, 1000);
      room.fallbackTimer.unref?.();
    }
  },
  fallbackFor(room, viewer) {
    const media = room.fallbackStream?.media;
    return media &&
      !media.av1Lease?.released &&
      viewer.media?.format !== 'local' &&
      !wantsLocalDelivery(viewer, room.mediaVersion, this.ubuplayerEnabled()) &&
      !viewer.media?.unavailable &&
      viewer.media?.selection?.subtitle?.delivery !== 'burn' &&
      viewer.localCodecs?.includes(media.format)
      ? media
      : undefined;
  },
};
