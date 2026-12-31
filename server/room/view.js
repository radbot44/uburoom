// @ts-check
'use strict';
const { fromProvider, originalTag } = require('../media-provider');
/** @typedef {import('../types').Room} Room */
/** @typedef {import('../types').Viewer} Viewer */
/** @typedef {import('../types').Actor} Actor */
/** @typedef {import('../types').RoomDescriptor} RoomDescriptor */
/** @typedef {import('../types').EngineCommand} EngineCommand */
/** @typedef {{room: Room, kind: 'preload'|'transition'|'cleanup', controller: AbortController, signal: AbortSignal, committing: boolean, promise: Promise<any>}} MediaWork */
/** @typedef {{countdown: any, mediaId: string, startAt: number, viewers: Map<string, any>, work?: MediaWork, dropped?: boolean, media?: any, fallbackStream?: InstanceType<typeof import('../fallback-stream').FallbackStream>, source?: Promise<any>}} Preload */

const { endingState } = require('../../shared/queue-rules.mjs');
const Engine = require('../../shared/engine.mjs');
const { isHost, sameVoice, canWatch } = require('../core');
const { recordRoomSyncTimeline } = require('./sync-history');
const Tracks = require('../media-tracks');
const RoomPolicy = require('../room-policy');
const {
  RoomAuthority,
  aggregateParticipantSyncQuality: syncQualityParticipants,
  timelinePosition,
  controlLead,
  settleRoomTimeline,
  snapshotReadiness,
} = require('../../shared/sync');
const { REJOIN, formatEntrySubtitle, sourceMediaKey } = require('./common');
const { uploadBlocked } = require('../room-queue');
const { publicTitle } = require('../../shared/public-title.mjs');

// A number for each object, so a stamp can tell one stream record from its replacement.
const references = new WeakMap();
let referenceCount = 0;
const reference = value => {
  if (!value || typeof value !== 'object') return value;
  if (!references.has(value)) references.set(value, ++referenceCount);
  return references.get(value);
};

/**
 * The room as each tab sees it: the lobby list, the per-tab view and its timeline projection.
 * Methods of Watch (server/watch.js), which composes these modules onto its prototype.
 */
module.exports = {
  position(room, now = this.clock.now()) {
    return timelinePosition(room, now);
  },
  controlLead(room) {
    return controlLead(room);
  },
  settle(room, now = this.clock.now()) {
    settleRoomTimeline(room, now);
  },
  // The timeline as the room's next lifecycle review would settle it at `now`,
  // worked out on a copy so that looking at a room never moves it. Like the review,
  // it leaves a room whose durable transition is still committing as it is.
  projectTimeline(room, now = this.clock.now()) {
    if (room.transition?.commit) return room;
    const copy = { ...room, state: { ...room.state } };
    this.settle(copy, now);
    copy.state.waitingForReady = copy.initialGate && !copy.manualPaused && !copy.readinessTimedOut;
    copy.state.position = this.position(copy, now);
    copy.state.duration = copy.media?.duration || 0;
    return copy;
  },
  /**
   * The synchronous part of canView for a viewer's published state. The asynchronous
   * part (membership refresh, provider item access) comes from the viewer's last check,
   * which their presence keeps current; a viewer's state never waits on a provider for it.
   */
  canSee(room, actor, viewer) {
    if (!room || this.rooms.get(room.roomId) !== room) return false;
    const retained =
      !canWatch(this.hub.access, actor.userId, actor) && !!(viewer?.access?.ok && viewer.access.media === room.media);
    if (!canWatch(this.hub.access, actor.userId, actor) && !retained) return false;
    if (fromProvider(room.media) && viewer?.access?.media === room.media && !viewer.access.ok) return false;
    return this.hub.authorize(actor, room, retained ? 'room.remain' : 'room.view').ok;
  },
  // Room access with the asynchronous provider checks authorize() leaves out:
  // membership refresh and personal provider access to the current item.
  async canView(room, actor) {
    if (!room || this.rooms.get(room.roomId) !== room) return false;
    let retainedAdmission = false;
    const refreshAdmission = async () => {
      try {
        const admitted = await this.hub.admit(actor.userId, actor);
        this.admissionResponded(room, actor);
        retainedAdmission = false;
        return admitted;
      } catch (error) {
        const retained = this.retainedThroughOutage(room, actor, error);
        if (retained) retainedAdmission = true;
        return retained;
      }
    };
    if (canWatch(this.hub.access, actor.userId, actor)) this.admissionResponded(room, actor);
    else if (!(await refreshAdmission())) return false;
    const media = room.media;
    if (fromProvider(media)) {
      try {
        const allowed = await (await this.streamScope(actor, media, room.roomId)).allows(media.id);
        this.providerResponded(media.roomServerId);
        if (!allowed) return false;
      } catch (error) {
        if (!this.retainedThroughOutage(room, actor, error, 'media', media.roomServerId)) {
          if (error?.status === 403 || error?.status === 404) this.providerResponded(media.roomServerId);
          return false;
        }
      }
    }
    // A provider check can outlast the cached admission. Refresh it before applying current room permissions.
    if (!canWatch(this.hub.access, actor.userId, actor) && !(await refreshAdmission())) return false;
    return (
      this.rooms.get(room.roomId) === room &&
      room.media === media &&
      this.hub.authorize(actor, room, retainedAdmission ? 'room.remain' : 'room.view').ok
    );
  },
  async list(actor, activity = false) {
    const rooms = [];
    // Listing rooms only reads them; the server's sweep keeps their lifecycle.
    const activeRooms = [...this.rooms.values()];
    const checked = new Array(activeRooms.length);
    const concurrency = Math.min(3, activeRooms.length);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < activeRooms.length) {
        const index = nextIndex++;
        const room = activeRooms[index];
        if (!room || this.rooms.get(room.roomId) !== room) continue;
        const accessible = await this.canView(room, actor);
        if (this.rooms.get(room.roomId) !== room) continue;
        if (!accessible && !(activity && room.visibility === 'private' && sameVoice(room, actor, this.hub.access)))
          continue;
        checked[index] = { room, media: room.media, accessible };
      }
    };
    if (concurrency > 0) await Promise.all(Array.from({ length: concurrency }, worker));
    for (const entry of checked) {
      if (!entry) continue;
      const { room, media, accessible } = entry;
      if (this.rooms.get(room.roomId) !== room || room.media !== media) continue;
      if (accessible && !this.hub.authorize(actor, room, 'room.view').ok) continue;
      if (!accessible && !(activity && room.visibility === 'private' && sameVoice(room, actor, this.hub.access)))
        continue;
      const members = [...new Map([...room.viewers.values()].map(v => [v.userId, v.name])).values()];
      const shownTitle = accessible ? this.roomState.mystery.lobbyTitle(room, actor, room.media?.title || '') : '';
      const concealed = !!room.media && shownTitle !== room.media.title;
      // How far in it is, stated so that it only changes when playback does.
      const now = this.clock.now(),
        running = !room.state.paused && !room.frozen && !(room.startAt > now);
      rooms.push({
        maxMembers: Math.min(
          room.saved.maxMembers || this.roomState.limits.maxMembers,
          this.roomState.limits.maxMembers,
        ),
        id: room.roomId,
        name: accessible ? room.name : undefined,
        slug: accessible ? room.slug || room.saved.slug : undefined,
        hostName: room.hostName,
        visibility: room.visibility,
        viewers: members.length,
        ...(accessible
          ? {
              title: room.media && !concealed ? publicTitle(shownTitle, room.media.subtitle).title : shownTitle,
              ...(room.media && !concealed
                ? running
                  ? { startedAt: Math.round((room.changedAt - room.position * 1000) / 1000) * 1000 }
                  : { position: Math.floor(this.position(room, now)) }
                : {}),
              // The lobby row's poster: the playing title's, or the uburoom mark while it is a Mystery.
              ...(concealed
                ? { art: 'mystery' }
                : fromProvider(room.media) && /^[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_-]{1,64})?$/.test(room.media.id)
                  ? { art: { item: room.media.id, type: room.media.type || 'movie', server: room.media.roomServerId } }
                  : {}),
              members,
              canManage: this.hub.authorize(actor, room, 'roomSettings').ok,
            }
          : { locked: true }),
      });
    }
    if (this.roomState)
      for (const [id, recovery] of this.roomState.recoveries) {
        if (this.rooms.has(id) || recovery.until <= this.clock.now()) continue;
        let record;
        try {
          record = this.roomState.store.get(id);
        } catch (error) {
          if (error.status === 404) continue;
          throw error;
        }
        if (!this.hub.authorize(actor, record, 'room.view').ok) continue;
        if (record.bookmark) {
          try {
            const saved = record.bookmark;
            if (!(await (await this.hub.mediaFor(actor, saved.serverId, { roomId: id })).allows(saved.mediaId)))
              continue;
          } catch {
            continue;
          }
        }
        rooms.push({
          id,
          name: record.name,
          slug: record.slug,
          visibility: record.visibility,
          hostName: this.roomState.registry.canonical(record.creatorId)?.name,
          title: this.roomState.mystery.savedTitle(record, actor),
          viewers: 0,
          members: [],
          recovering: true,
          maxMembers: Math.min(record.maxMembers || this.roomState.limits.maxMembers, this.roomState.limits.maxMembers),
        });
      }
    // The default room is always there to enter, open or not, and it comes first.
    const defaultId = this.roomState?.defaultId;
    if (defaultId && !this.rooms.has(defaultId) && !rooms.some(room => room.id === defaultId)) {
      const record = this.roomState.store.get(defaultId);
      if (this.hub.authorize(actor, record, 'room.view').ok)
        rooms.push({
          id: defaultId,
          name: record.name,
          slug: record.slug,
          visibility: record.visibility,
          hostName: this.roomState.registry.canonical(record.creatorId)?.name,
          title: this.roomState.mystery.savedTitle(record, actor),
          viewers: 0,
          members: [],
          canManage: this.hub.authorize(actor, record, 'roomSettings').ok,
          maxMembers: Math.min(record.maxMembers || this.roomState.limits.maxMembers, this.roomState.limits.maxMembers),
        });
    }
    for (const room of rooms) if (room.id === defaultId) room.isDefault = true;
    return rooms.sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId));
  },
  /**
   * The version of a room's shared lane: it rises with every change the room's
   * subscribers should see, and never repeats, not even across a room's reopening.
   * The count belongs to publication, not to the room.
   */
  roomVersion(room) {
    return this.roomVersions.get(room) || 0;
  },
  /**
   * Publishes a change: the room's subscribers are sent its lanes again, and with
   * `lobby` (or no room) every connection is sent the lobby. `progress` sends it only to people outside the
   * room, who read there how far in it is.
   * @param {any} [room]
   * @param {{lobby?: boolean, progress?: boolean}} [scope]
   */
  changed(room, { lobby = false, progress = false } = {}) {
    this.announce(
      room,
      room && !lobby
        ? { roomId: room.roomId, includeLobby: false, ...(progress ? { progress } : {}) }
        : { includeLobby: true },
    );
    if (room) this.publications?.notify(room.roomId);
  },
  // Only this tab needs to recheck its viewer stamp. Do not invalidate the shared version.
  viewerChanged(room, viewerId) {
    this.onPublish?.(room, { roomId: room.roomId, viewerId, includeLobby: false });
  },
  // A closed room's lineup, nights or settings changed: wake only the tabs waiting in its lounge.
  stagedChanged(roomId) {
    this.onPublish?.(undefined, { roomId, includeLobby: false });
  },
  // Every publication passes here: the room's version rises before its subscribers are woken.
  announce(room, change) {
    if (room) {
      this.roomVersions.set(room, ++this.publicationCount);
      recordRoomSyncTimeline(room, this.clock.now());
    }
    this.onPublish?.(room, change);
  },
  /** How far in the room is, as the lobby says it: changed by play, pause and seeks, never by itself. */
  progressStamp(room) {
    const { paused } = room.state;
    return [
      !!paused,
      room.startAt,
      paused ? Math.floor(room.position) : Math.round((room.changedAt - room.position * 1000) / 1000),
    ].join(':');
  },
  /** Include the source and title identity used for access and art, even when two titles share a name. */
  lobbyStamp(room) {
    return JSON.stringify([
      room.name,
      room.slug,
      room.visibility,
      room.saved?.maxMembers,
      room.hostId,
      room.hostName,
      room.media?.roomServerId,
      room.media?.id,
      // A repeated Mystery title is hidden again until this occurrence starts.
      room.mediaEntryId,
      room.media?.type,
      room.media?.title,
      !!room.frozen,
      !!room.closed,
      [...new Map([...room.viewers.values()].map(viewer => [viewer.userId, viewer.name]))],
    ]);
  },
  /**
   * Identifies the state of one tab's own lane (its stream, tracks and settings). The
   * lane is sent again when this differs from what the tab was last sent.
   */
  viewerStamp(room, viewer) {
    const media = viewer.media,
      fallback = this.fallbackFor(room, viewer);
    return [
      room.mediaVersion,
      viewer.streamVersion,
      viewer.observationEpoch,
      viewer.quality,
      viewer.preferredQuality,
      viewer.volume,
      viewer.muted,
      viewer.subtitleOffset,
      viewer.plexReporting,
      viewer.plexWatchState,
      viewer.delivery && viewer.delivery !== 'stream'
        ? `local:${viewer.delivery.mediaVersion || ''}:${viewer.delivery.native ? 1 : 0}`
        : 'stream',
      viewer.ubuplayer,
      viewer.gpuTonemap,
      viewer.directProxyVersion,
      media && viewer.directFileResolved?.media === media ? viewer.directFileResolved.url || '' : '',
      JSON.stringify(viewer.trackChoice),
      JSON.stringify([viewer.unavailableMedia, this.queueUnavailable(room, viewer)]),
      reference(media),
      media?.format,
      media?.playbackError,
      media?.captionVersion,
      media?.bootstrapFallback,
      media?.qualityNotice,
      reference(media?.selection),
      reference(fallback),
    ].join('|');
  },
  // Fetches the ending card's details an empty room needs. Triggered by joins and
  // by media and queue changes (prepareStreams), never by looking at the room.
  requestEndingMeta(room) {
    if (room.media) return;
    const queueSummary = this.roomState.queue.summary(room.roomId);
    const completed = queueSummary?.lastHistory;
    const next = queueSummary?.next || null;
    const endingOffer =
      room.endingOffer?.key === completed?.id + ':' + queueSummary?.queueRevision ? room.endingOffer.offer : null;
    if (!(completed || next || endingOffer)) return;
    const needsOffer =
      !next &&
      completed?.type === 'episode' &&
      room.endingOffer?.key !== completed?.id + ':' + queueSummary?.queueRevision;
    const needsSummary = next && !room.endingMeta?.has(sourceMediaKey(next.serverId, next.mediaId));
    if (needsOffer || needsSummary) void this.refreshEndingMeta(room);
  },
  // Protocol v4 clients echo this opaque token. Qualify it on the wire only:
  // the room's authority epoch also protects uploads that can span many videos.
  viewEpoch(room) {
    return room.epoch + '.' + room.mediaVersion;
  },
  /**
   * What one tab in the room sees. A pure projection: it never joins anyone,
   * refreshes presence or otherwise changes the room.
   * @param {any} room
   * @param {Actor} actor
   * @param {string} viewerId
   */
  view(room, actor, viewerId, now = this.clock.now(), lanes = { room: true, viewer: true }) {
    return this.roomState.registry.withViewReads(() => this.projectView(room, actor, viewerId, now, lanes));
  },
  projectView(room, actor, viewerId, now, lanes) {
    if (this.shuttingDown || room.closed || this.rooms.get(room.roomId) !== room) throw new Error('Room unavailable');
    const viewer = room.viewers.get(viewerId);
    if (!viewer) throw Object.assign(new Error(REJOIN), { status: 409 });
    if (viewer.userId !== actor.userId) throw new Error('Viewer identity mismatch');
    if (!lanes.room && !lanes.viewer) return {};
    const mystery = this.roomState.mystery,
      record = this.roomState.store.get(room.roomId),
      night = mystery.night(room.roomId, { room }),
      hiding = mystery.hiding(room.roomId, actor, { room }),
      hidden = mystery.hides(record, actor, night);
    const personal = lanes.viewer ? this.personalView(room, actor, viewer, hidden) : {};
    if (!lanes.room) {
      return {
        ...personal,
        mediaVersion: room.mediaVersion,
        state: Engine.snapshot({ volume: viewer.volume, muted: viewer.muted }),
      };
    }
    const owner = this.hub.authorize(actor, room, 'roomSettings').ok;
    const timeline = this.projectTimeline(room, now);
    const participants = syncQualityParticipants(room, this.roomState.participants(room.roomId), now);
    // Health details (buffer, stalls, device) are for the people who run the room.
    if (!owner)
      for (const person of participants)
        for (const session of person.syncQuality?.sessions || []) delete session.health;
    const canChooseReadiness = this.hub.authorize(actor, room, 'media.ready.start').ok;
    const { waitingForReady, readiness } = snapshotReadiness(
      timeline,
      undefined,
      canChooseReadiness
        ? tab => {
            const report = tab.readinessBlocker;
            if (report?.id === timeline.readinessId && report?.streamVersion === tab.streamVersion)
              return report?.reason;
            if (tab.preparing || tab.media?.bootstrapFallback) return 'preparing';
          }
        : undefined,
    );
    /** @type {Record<string, any>} */
    const view = {
      id: room.roomId,
      epoch: this.viewEpoch(room),
      revision: timeline.revision,
      mediaVersion: room.mediaVersion,
      serverNow: now,
      ...personal,
      // Everyone in the room may share its invite. In the default room an invite only matters for guests;
      // otherwise the server's own address is the way in.
      ...(this.roomState.isDefault(room.roomId) && !room.saved?.allowGuests
        ? { serverLink: this.hub.config.publicUrl }
        : {
            invite: room.inviteCode
              ? { code: room.inviteCode, url: this.hub.config.publicUrl + '/join/' + room.inviteCode }
              : undefined,
          }),
      startAt: timeline.startAt,
      pauseAt: timeline.pauseAt,
      title: room.media?.title || 'Choose something to watch',
      subtitle: room.media?.subtitle || '',
      mediaId: room.media?.id,
      ...(room.media?.roomServerId || room.media?.serverId
        ? { mediaServerId: room.media.roomServerId || room.media.serverId }
        : {}),
      durationUnknown: !!room.media?.durationUnknown,
      chapters: room.media?.chapters || [],
      markers: room.media?.markers || [],
      // A video still arriving: clients project its playable horizon from this anchor.
      ...(room.ingestAnchor ? { ingest: { ...room.ingestAnchor, holding: !!room.ingestHold } } : {}),
      providerNotice: this.providerNotice(room),
      qualities: this.providers.qualities(room.media),
      ...(() => {
        const queueSummary = this.roomState.queue.summary(room.roomId, { hiding });
        const completed = queueSummary?.lastHistory;
        const next = queueSummary?.next || null;
        const endingOffer =
          room.endingOffer?.key === completed?.id + ':' + queueSummary?.queueRevision ? room.endingOffer.offer : null;
        const hasInterstitial = !room.media && !!(completed || next || endingOffer);
        const nextMeta = next ? room.endingMeta?.get(sourceMediaKey(next.serverId, next.mediaId)) : undefined;
        const ending = hasInterstitial
          ? {
              state: endingState({ countdown: room.autoplayCountdown, next, offer: endingOffer }),
              completed: completed
                ? {
                    entryId: completed.id,
                    mediaId: completed.mediaId,
                    ...(completed.serverId ? { serverId: completed.serverId } : {}),
                    type: completed.type,
                    title: completed.title,
                    subtitle: formatEntrySubtitle(completed),
                    outcome: completed.outcome,
                    ...(completed.uploadState ? { uploadState: completed.uploadState } : {}),
                  }
                : null,
              next: next
                ? {
                    entryId: next.id,
                    mediaId: next.mediaId,
                    ...(next.serverId ? { serverId: next.serverId } : {}),
                    type: next.type,
                    title: next.title,
                    subtitle: nextMeta?.subtitle || formatEntrySubtitle(next),
                    duration: next.duration,
                    ...(next.uploadState ? { uploadState: next.uploadState } : {}),
                    summary: nextMeta?.summary || '',
                    hasLandscape: Boolean(nextMeta?.hasLandscape ?? next.hasLandscape),
                    hasPoster: Boolean(nextMeta?.hasPoster ?? next.hasPoster),
                    source: 'queue',
                  }
                : endingOffer
                  ? {
                      ...endingOffer,
                      source: 'offer',
                    }
                  : null,
              waitingOnUpload: Boolean(room.uploadWaitIntent !== undefined && uploadBlocked(next)),
              hasReadyNext: Boolean(
                uploadBlocked(next) && this.roomState.queue.pending(room.roomId).some(entry => !uploadBlocked(entry)),
              ),
              countdown: room.autoplayCountdown
                ? {
                    id: room.autoplayCountdown.id,
                    startedAt: room.autoplayCountdown.startedAt,
                    durationMs: room.autoplayCountdown.durationMs,
                    endsAt: room.autoplayCountdown.endsAt,
                  }
                : null,
              ...(room.autoplayCancelledBy && next ? { cancelledBy: room.autoplayCancelledBy } : {}),
              error: room.autoplayError || null,
            }
          : null;
        return {
          hasPrevious: this.position(timeline, now) >= 5 || !!completed,
          hasNext: !!queueSummary?.next,
          queueSummary,
          ending,
        };
      })(),
      autoplay: {
        enabled: record.autoplay,
        countdown: room.autoplayCountdown
          ? {
              id: room.autoplayCountdown.id,
              title: room.autoplayCountdown.title,
              endsAt: room.autoplayCountdown.endsAt,
            }
          : null,
        error: room.autoplayError,
      },
      readinessVersion: room.readinessVersion,
      pauseOnBuffering: !!(room.saved.pauseOnBuffering ?? this.hub.config.pauseOnBuffering),
      waitingForReady,
      readiness,
      activities: RoomAuthority.snapshotActivities(
        timeline,
        now,
        action => this.hub.authorize(actor, room, action).ok,
        actor,
      ),
      humanCheck: RoomAuthority.snapshotHumanCheck(timeline, now) || null,
      canCheck: this.hub.authorize(actor, room, 'check.ask').ok,
      recovery: this.roomState.recoveryState(room),
      maxMembers: Math.min(room.saved.maxMembers || this.roomState.limits.maxMembers, this.roomState.limits.maxMembers),
      roomName: room.name,
      slug: room.slug || room.saved.slug,
      durable: true,
      roomRole: RoomPolicy.role(room, actor.userId),
      saveError: room.saveError,
      waitingForHost: !!room.waitingForHost,
      participants,
      // The room's viewer spread, for the people who run it. Self-reported; see sync quality.
      syncSpread: owner && room.syncSpread?.summary ? { ...room.syncSpread.summary } : undefined,
      allHosts: !!room.permissions?.allHosts,
      hostPermissions: { ...room.permissions.host },
      participantPermissions: { ...room.permissions.viewer },
      capabilities: Object.fromEntries(
        [...RoomPolicy.CAPABILITIES, 'managePermissions', 'manageHosts'].map(key => [
          key,
          this.hub.authorize(actor, room, key).ok,
        ]),
      ),
      hostName: room.hostName,
      canBrowse: true,
      isHost: isHost(room, actor),
      ...(() => {
        const isGuest = Boolean(actor.guestRoomId || this.registry?.isGuest?.(actor.userId));
        const actorTier = isGuest ? 'members' : this.hub.serverTier?.(actor) || 'members';
        const managed = this.providers?.roomUploads?.managed && this.providers.roomUploads;
        const uploadsProvider = (this.providers?.list || []).find(provider => provider.kind === 'uploads');
        const canUploadRoomFiles = managed
          ? !isGuest && managed.canUpload(actorTier)
          : Boolean(
              this.hub.config?.uploads?.enabled &&
              !isGuest &&
              (this.hub.isAdmin(actor) || RoomPolicy.role(room, actor.userId) !== 'viewer'),
            );
        const canUploadLibraryFiles = Boolean(
          !isGuest && (this.providers?.list || []).some(provider => provider?.uploads?.canUploadAny?.(actorTier)),
        );
        const canFetchWebLinks = Boolean(
          !isGuest && uploadsProvider?.webIngest?.availability(actor, actorTier, room.roomId)?.canFetch,
        );
        const hasYouTube = (this.providers?.list || []).some(provider => provider.kind === 'youtube');
        const canAddYouTube = Boolean(
          hasYouTube &&
          (this.hub.authorize(actor, room, 'addQueue').ok || this.hub.authorize(actor, room, 'suggestMedia').ok),
        );
        return {
          canUploadRoomFiles,
          managedRoomUploads: !!managed,
          canUploadLibraryFiles,
          canFetchWebLinks,
          canAddYouTube,
          canUploadFiles: canUploadRoomFiles || canUploadLibraryFiles || canFetchWebLinks,
        };
      })(),
      adminMode: this.hub.isAdmin(actor),
      state: Engine.snapshot({ ...timeline.state, volume: viewer.volume, muted: viewer.muted }),
      canManage: owner,
      visibility: room.visibility,
      canPlayback: this.hub.authorize(actor, room, 'media.play').ok,
      viewers: new Set([...room.viewers.values()].map(x => x.userId)).size,
      // Durable suggestions (server/room-suggestions.js), read for this viewer's agreement.
      suggestions: this.roomState?.suggestions.views(room.roomId, this.roomState.queue.account(actor.userId)) || [],
    };
    const eventsSvc = this.roomState.watch.events;
    const presentNight = night && eventsSvc ? eventsSvc.present(night, record, actor, now) : null;
    view.night = presentNight
      ? {
          key: presentNight.key,
          title: presentNight.title,
          start: presentNight.start,
          end: presentNight.end,
          state: presentNight.state,
          eventVersion: presentNight.eventVersion,
          discord: presentNight.discord,
        }
      : null;
    // The nights still to come wait at the bottom of the queue, each with its own lineup.
    const nights = eventsSvc?.waiting(record, actor) || [];
    if (nights.length) {
      view.nights = nights;
      view.queueSeconds = Math.round(this.roomState.queue.pendingSeconds(room.roomId));
    }
    // Curators see the real title, but nothing they share outside the room may name it before it starts.
    const curator = { curator: true, ...(mystery.currentHidden(room) ? { unrevealed: true } : {}) };
    if (!hiding) return { ...view, mystery: mystery.active(record, night) ? curator : null };
    if (!hidden) return mystery.pastView(room, { ...view, mystery: null });
    return mystery.view(room, view);
  },
  personalView(room, actor, viewer, hidden) {
    const unavailable = [...(viewer.unavailableMedia || []), ...this.queueUnavailable(room, viewer)];
    return {
      plexReporting: {
        eligible: !!this.reporting?.isEligible(actor.userId),
        activity: viewer.plexReporting !== false,
        watchState: !!(viewer.plexWatchState && this.reporting?.watchStateAllowed(room.media)),
        watchStateAllowed: !!this.reporting?.watchStateAllowed(room.media),
      },
      observationEpoch: viewer.observationEpoch,
      format: viewer.media?.format,
      container: viewer.media?.container,
      quality: room.media?.kind === 'demo' || viewer.media?.format === 'youtube-embed' ? 'direct' : viewer.quality,
      videoCodec: viewer.media?.videoCodec,
      compatible: !!viewer.media?.compatible,
      streamVersion: viewer.streamVersion,
      audioCodec: viewer.media?.audioCodec,
      bitrate: viewer.media?.bitrate,
      bitrateCeiling: viewer.media?.bitrateCeiling,
      hdr: !!viewer.media?.hdr,
      hdrKind: viewer.media?.hdrKind || 'sdr',
      hdrLabel: viewer.media?.hdrLabel || 'SDR',
      doviProfile: viewer.media?.doviProfile ?? null,
      bitDepth: viewer.media?.bitDepth || 8,
      // A provider failure can include the original item title.
      mediaError:
        viewer.media?.playbackError && hidden && this.roomState.mystery.currentHidden(room)
          ? 'This video is unavailable.'
          : viewer.media?.playbackError,
      unavailableMedia: hidden ? this.roomState.mystery.unavailable(room, unavailable) : unavailable,
      qualityNotice: viewer.media?.qualityNotice,
      preferredQuality: viewer.preferredQuality,
      deliveryInfo: viewer.media
        ? {
            format: viewer.media.format,
            reason: viewer.media.deliveryReason,
            videoCodec: viewer.media.videoCodec,
            audioCodec: viewer.media.audioCodec,
            hdr: !!viewer.media.hdr,
            hdrKind: viewer.media.hdrKind || 'sdr',
            hdrLabel: viewer.media.hdrLabel || 'SDR',
            sourceHdr: !!viewer.media.sourceHdr,
            sourceHdrKind: viewer.media.sourceHdrKind || 'sdr',
            sourceHdrLabel: viewer.media.sourceHdrLabel || 'SDR',
            toneMapped: !!(viewer.media.sourceHdr && !viewer.media.hdr),
            videoDecision: viewer.media.output?.videoDecision,
            audioDecision: viewer.media.output?.audioDecision,
            width: viewer.media.output?.width,
            height: viewer.media.output?.height,
            bitrate: viewer.media.bitrate,
            bitrateCeiling: viewer.media.bitrateCeiling,
            fileSize: viewer.media.fileSize,
            originalTag:
              !hidden && viewer.media.originalVersion && room.media?.originalVersion === viewer.media.originalVersion
                ? originalTag(
                    room.media.roomServerId || room.media.serverId,
                    room.media.id,
                    viewer.media.originalVersion,
                  )
                : undefined,
            encoder: viewer.media.av1Lease?.group.encoder,
            cpuFallback: !!viewer.media.av1Lease?.group.cpuFallback,
          }
        : undefined,
      ...(viewer.media?.tracks
        ? {
            tracks: {
              ...Tracks.publicCatalog(viewer.media.tracks),
              audioChoice: viewer.trackChoice?.audioId || 'auto',
              subtitleChoice: viewer.trackChoice?.subtitleId || 'auto',
              audioId: viewer.media.selection.audio?.id,
              subtitleId: viewer.media.selection.subtitle?.id,
              subtitleOffset: viewer.subtitleOffset || 0,
              subtitleDelivery: viewer.media.selection.subtitle?.delivery,
              subtitleMode: viewer.trackChoice?.subtitleMode || 'auto',
              subtitleError:
                viewer.media.selection.subtitle && !viewer.media.selection.subtitle.available
                  ? viewer.media.selection.subtitle.reason
                  : undefined,
            },
          }
        : {}),
    };
  },
};
