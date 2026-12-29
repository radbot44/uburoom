// @ts-check
'use strict';
const { fromProvider } = require('../media-provider');
const { candidates } = require('../quality-options');
/** @typedef {import('../types').Room} Room */
/** @typedef {import('../types').Viewer} Viewer */
/** @typedef {import('../types').Actor} Actor */
/** @typedef {import('../types').RoomDescriptor} RoomDescriptor */
/** @typedef {import('../types').EngineCommand} EngineCommand */
/** @typedef {{room: Room, kind: 'preload'|'transition'|'cleanup', controller: AbortController, signal: AbortSignal, committing: boolean, promise: Promise<any>}} MediaWork */
/** @typedef {{countdown: any, mediaId: string, startAt: number, viewers: Map<string, any>, work?: MediaWork, dropped?: boolean, media?: any, fallbackStream?: InstanceType<typeof import('../fallback-stream').FallbackStream>, source?: Promise<any>}} Preload */

const { randomUUID } = require('node:crypto');
const Engine = require('../../shared/engine.mjs');
const { PlaybackError } = require('../errors');
const Tracks = require('../media-tracks');
const SubtitleResources = require('../subtitle-resources');
const { expired } = require('./common');

/**
 * A viewer's personal commands: quality, audio and subtitles, stream refresh and player settings.
 * Methods of Watch (server/watch.js), which composes these modules onto its prototype.
 */
module.exports = {
  /**
   * A viewer's own stream change (quality, tracks, refresh) runs outside the mailbox;
   * `viewer.change` is the handle on it while it runs, and a second change waits for it.
   * @param {Viewer} viewer
   * @param {() => Promise<any>} run
   */
  changeStream(viewer, run) {
    if (viewer.preparing || viewer.change)
      return { status: 'unavailable', message: 'Wait for your stream to finish loading.' };
    const change = run();
    viewer.change = change;
    const clear = () => {
      if (viewer.change === change) viewer.change = undefined;
    };
    change.then(clear, clear);
    return () => change;
  },
  /** A personal command for the actor's own tab: quality, tracks, stream, player or reporting. */
  personal(room, command, declared, actor, ticket) {
    const { action, args } = command;
    const viewer = room.viewers.get(actor.watchViewerId);
    if (!viewer || viewer.userId !== actor.userId)
      return { status: 'unsupported', message: 'Use your watch player for personal audio and quality.' };
    if (declared.handler === 'tracks') return this.changeTracks(room, viewer, args, actor, ticket);
    if (declared.handler === 'stream') return this.refreshStream(room, viewer, args, actor, ticket);
    if (declared.handler === 'delivery') return this.changeDelivery(room, viewer, args, actor, ticket);
    if (declared.handler === 'quality') {
      const hasActiveMedia = Boolean(
        room.media && room.media.kind !== 'demo' && room.media.kind !== 'peer' && room.media.format !== 'youtube-embed',
      );
      if (hasActiveMedia && (viewer.preparing || viewer.change))
        return { status: 'unavailable', message: 'Wait for your stream to finish loading.' };
      const allowUbu = this.ubuplayerEnabled();
      if (typeof args.ubuplayer === 'boolean') {
        viewer.ubuplayer = allowUbu && args.ubuplayer;
        if (!viewer.ubuplayer) viewer.gpuTonemap = false;
      }
      if (typeof args.gpuTonemap === 'boolean') {
        viewer.gpuTonemap = Boolean(allowUbu && viewer.ubuplayer && args.gpuTonemap);
      }
      let preferredQuality = viewer.preferredQuality;
      if (!args.compatible && !args.fallback && args.quality) {
        // A new choice this video cannot honor is refused. A saved preference the client
        // sends again still plays, as it does on joining: through what the server offers.
        const wanted = Engine.qualityId(args.quality);
        if (
          hasActiveMedia &&
          wanted !== viewer.preferredQuality &&
          !candidates(this.providers.qualities(room.media), wanted, room.media).length
        )
          return { status: 'failed', message: 'That quality is not available for this video.' };
        preferredQuality = wanted;
      }
      if (!hasActiveMedia) {
        viewer.preferredQuality = preferredQuality;
        if (!args.compatible && !args.fallback && args.quality) viewer.delivery = 'stream';
        return { status: 'applied', message: 'Preferred quality updated for future videos.' };
      }
      // Commit preferences with the replacement. A refused output leaves the
      // viewer on the same stream with the same choices for the next video.
      const compatible = args.compatible === true || (!args.reset && !!viewer.compatible);
      const fallback = args.fallback || (args.reset ? undefined : viewer.fallback);
      if (args.fallback)
        this.hub.logger.info(
          'Delivery',
          `Viewer "${viewer.name || actor.userId}" moving to ${args.fallback}: ${args.reason || 'no reason given'}`,
        );
      return this.changeStream(viewer, async () => {
        try {
          const result = await this.replaceViewer(
            room,
            actor,
            actor.watchViewerId,
            async (authorized, source) =>
              this.prepareQuality(
                room,
                viewer,
                await this.streamScope(actor, room.media, room.roomId),
                source,
                args.quality,
                compatible,
                fallback,
                authorized,
                { replacing: !!viewer.media && !viewer.media.playbackError && !viewer.media.unavailable },
              ),
            { ticket },
          );
          if (result.status !== 'applied') {
            this.hub.logger.warn('Delivery', `Quality change not applied: ${result.message || result.status}`);
            return result;
          }
          viewer.quality = viewer.media.quality;
          viewer.preferredQuality = preferredQuality;
          viewer.compatible = compatible;
          viewer.fallback = fallback;
          return this.playerUpdated(room, viewer);
        } catch (error) {
          if (error instanceof PlaybackError) {
            this.hub.logger.warn('Delivery', `Quality change failed: ${error.message}`);
            return { status: 'failed', message: error.message };
          }
          throw error;
        }
      });
    }
    if (declared.handler === 'player') {
      if (action === 'media.volume.set') {
        viewer.volume = args.percent;
        viewer.muted = false;
      } else viewer.muted = action === 'media.mute';
    } else if (declared.handler === 'reporting') {
      if (typeof args.activity === 'boolean') viewer.plexReporting = args.activity;
      if (typeof args.watchState === 'boolean') viewer.plexWatchState = args.watchState;
      this.reporting?.updateConsent(viewer, { activity: viewer.plexReporting, watchState: viewer.plexWatchState });
      return {
        status: 'applied',
        message: 'Your reporting preferences updated.',
        state: Engine.snapshot({ ...room.state, volume: viewer.volume, muted: viewer.muted }),
        plexReporting: {
          eligible: !!this.reporting?.isEligible(actor.userId),
          activity: viewer.plexReporting !== false,
          watchState: !!(viewer.plexWatchState && this.reporting?.watchStateAllowed(room.media)),
          watchStateAllowed: !!this.reporting?.watchStateAllowed(room.media),
        },
      };
    }
    return this.playerUpdated(room, viewer);
  },
  playerUpdated(room, viewer) {
    return {
      status: 'applied',
      message: 'Your player updated.',
      state: Engine.snapshot({ ...room.state, volume: viewer.volume, muted: viewer.muted }),
    };
  },
  changeTracks(room, viewer, args, actor, ticket) {
    const current = viewer.media,
      version = room.mediaVersion;
    if (!current?.tracks || !fromProvider(current))
      return { status: 'unsupported', message: 'Audio and subtitles are unavailable for this video.' };
    if (viewer.preparing || viewer.change)
      return { status: 'unavailable', message: 'Wait for your stream to finish loading.' };
    if (args.mediaVersion !== version || args.streamVersion !== viewer.streamVersion)
      return { status: 'unavailable', message: 'Track selection expired. Choose again for the current video.' };
    return this.changeStream(viewer, () => this.applyTracks(room, viewer, args, actor, ticket, current, version));
  },
  async applyTracks(room, viewer, args, actor, ticket, current, version) {
    const choices = {
      ...viewer.trackChoice,
      audioId: args.audioId ?? viewer.trackChoice?.audioId ?? 'auto',
      subtitleId: args.subtitleId ?? viewer.trackChoice?.subtitleId ?? 'auto',
      subtitleMode: args.subtitleMode ?? viewer.trackChoice?.subtitleMode ?? 'auto',
    };
    if (args.audioId === 'auto') choices.audioIntent = undefined;
    if (['auto', 'off'].includes(args.subtitleId)) choices.subtitleIntent = undefined;
    let selection;
    try {
      selection = Tracks.select(current.tracks, choices);
      if (selection.subtitle?.delivery === 'burn' && args.subtitleOffset !== undefined && args.subtitleOffset !== 0)
        throw new PlaybackError('Burned subtitles cannot be shifted in this player.');
      if (args.audioId && args.audioId !== 'auto') choices.audioIntent = Tracks.intent(selection.audio);
      if (args.subtitleId && !['auto', 'off'].includes(args.subtitleId))
        choices.subtitleIntent = Tracks.intent(selection.subtitle);
      const burnChanged =
        current.format !== 'local' &&
        (selection.subtitle?.delivery === 'burn' || current.selection.subtitle?.delivery === 'burn') &&
        (selection.subtitle?.id !== current.selection.subtitle?.id ||
          selection.subtitle?.delivery !== current.selection.subtitle?.delivery);
      const allowUbu = this.ubuplayerEnabled();
      const canUbuPlayer = allowUbu && Boolean(viewer.ubuplayer);
      const clientHandlesAudio =
        (current.format === 'local' && (allowUbu || (viewer.delivery !== 'stream' && viewer.delivery?.native))) ||
        (current.format === 'file' && canUbuPlayer && !viewer.compatible && !viewer.fallback);
      if (
        (!clientHandlesAudio && selection.audio?.id !== current.selection.audio?.id) ||
        burnChanged ||
        current.playbackError
      ) {
        const result = await this.replaceViewer(
          room,
          actor,
          actor.watchViewerId,
          async (authorized, source) =>
            this.prepareQuality(
              room,
              viewer,
              await this.streamScope(actor, room.media, room.roomId),
              source,
              viewer.quality,
              viewer.compatible,
              viewer.fallback,
              {
                ...choices,
                browserSubtitles: viewer.browserSubtitles,
                localCodecs: viewer.localCodecs,
                ubuplayer: canUbuPlayer,
                gpuTonemap: canUbuPlayer && Boolean(viewer.gpuTonemap),
                shareKey: [room.roomId, version],
                authorized,
                replacing: !current.playbackError && !current.unavailable,
              },
            ),
          { ticket },
        );
        if (result.status !== 'applied') return result;
      } else {
        const alive = !viewer.alive || (await viewer.alive()),
          access = await this.canView(room, actor);
        // Back in the mailbox: the new selection applies only to the same stream.
        const applied = await this.inRoom(
          room,
          () => {
            if (
              !alive ||
              !access ||
              !this.hub.current(ticket) ||
              version !== room.mediaVersion ||
              viewer.media !== current ||
              room.viewers.get(actor.watchViewerId) !== viewer
            )
              return false;
            if (selection.subtitle?.id !== current.selection.subtitle?.id) {
              current.subtitleAbort?.abort();
              current.subtitleAbort = new AbortController();
              current.subtitleCache?.clear();
              SubtitleResources.clear(current);
              current.captionVersion = randomUUID();
            }
            current.selection = selection;
            if (selection.audio?.codec) current.audioCodec = selection.audio.codec;
            return true;
          },
          false,
          undefined,
          actor.watchViewerId,
        );
        if (!applied) return expired();
      }
      viewer.trackChoice = choices;
      if (selection.subtitle?.delivery === 'burn') viewer.subtitleOffset = 0;
      else if (args.subtitleOffset !== undefined) viewer.subtitleOffset = args.subtitleOffset;
      return { status: 'applied', message: 'Your audio and subtitles updated.' };
    } catch (error) {
      return {
        status: 'failed',
        message:
          error instanceof PlaybackError
            ? error.message
            : 'Audio and subtitles could not be updated. Your previous selection is unchanged.',
      };
    }
  },
  changeDelivery(room, viewer, args, actor, ticket) {
    if (!room.media || args.mediaVersion !== room.mediaVersion)
      return {
        status: 'unavailable',
        message: 'Playback source selection expired. Choose again for the current video.',
      };
    if (room.media.format === 'youtube-embed')
      return { status: 'unsupported', message: 'Local files cannot replace embedded YouTube playback.' };
    if (args.mode === 'local' && !this.ubuplayerEnabled() && args.native !== true) {
      return {
        status: 'unsupported',
        message: 'Local file playback requires UbuPlayer, which is disabled on this server.',
      };
    }
    if (viewer.preparing || viewer.change)
      return { status: 'unavailable', message: 'Wait for your stream to finish loading.' };
    return this.changeStream(viewer, async () => {
      const wantLocal = args.mode === 'local';
      const version = room.mediaVersion;
      const before = { delivery: viewer.delivery, ready: viewer.ready };
      const leavingLocal = !wantLocal && room.media.kind !== 'peer' && viewer.media?.format === 'local';
      const updated = await this.inRoom(
        room,
        () => {
          if (
            !this.hub.current(ticket) ||
            room.mediaVersion !== version ||
            room.viewers.get(actor.watchViewerId) !== viewer
          )
            return false;
          if (wantLocal && !this.ubuplayerEnabled() && args.native !== true) return 'disabled';
          viewer.delivery = wantLocal
            ? { mode: 'local', mediaVersion: version, native: args.native === true }
            : 'stream';
          if (!wantLocal && viewer.media?.format === 'local') {
            this.tracking.end(viewer, 'stream-changed');
            void this.reporting?.end(viewer, 'stream-changed');
            viewer.ready = false;
          }
          return true;
        },
        false,
      );
      if (updated === 'disabled') {
        return {
          status: 'unsupported',
          message: 'Local file playback requires UbuPlayer, which is disabled on this server.',
        };
      }
      if (!updated) return expired();
      await this.prepareStream(room, actor, actor.watchViewerId);
      if (leavingLocal && room.mediaVersion === version && viewer.media?.format === 'local') {
        const failure = viewer.streamFailure,
          reason = failure instanceof PlaybackError ? failure.message : undefined;
        await this.inRoom(
          room,
          () => {
            if (room.viewers.get(actor.watchViewerId) !== viewer || room.mediaVersion !== version) return;
            clearTimeout(viewer.streamRetry);
            Object.assign(viewer, before, { streamFailure: undefined });
          },
          false,
        );
        this.changed(room);
        return {
          status: 'failed',
          message: reason || 'The room stream could not start. Still playing your local file.',
        };
      }
      this.changed(room);
      return {
        ...this.playerUpdated(room, viewer),
        message: wantLocal ? 'Switched to local file playback.' : 'Switched back to the room stream.',
      };
    });
  },
  refreshStream(room, viewer, args, actor, ticket) {
    const current = viewer.media,
      version = room.mediaVersion;
    if (!fromProvider(current) || !room.media || current.format !== 'hls')
      return { status: 'unsupported', message: 'This stream cannot be refreshed.' };
    if (viewer.preparing || viewer.change)
      return { status: 'unavailable', message: 'Wait for your stream to finish loading.' };
    if (args.mediaVersion !== version || args.streamVersion !== viewer.streamVersion)
      return { status: 'unavailable', message: 'Stream refresh expired.' };
    return this.changeStream(viewer, async () => {
      try {
        const result = await this.replaceViewer(
          room,
          actor,
          actor.watchViewerId,
          async (authorized, source) =>
            this.prepareQuality(
              room,
              viewer,
              await this.streamScope(actor, room.media, room.roomId),
              source,
              viewer.quality,
              viewer.compatible,
              viewer.fallback,
              {
                ...viewer.trackChoice,
                browserSubtitles: viewer.browserSubtitles,
                localCodecs: viewer.localCodecs,
                shareKey: [room.roomId, version],
                excludeLease: current.hlsLease || current.remuxLease,
                authorized,
              },
            ),
          { ticket, accept: media => media.format === 'hls' },
        );
        return result.status === 'applied' ? { status: 'applied', message: 'Your stream refreshed.' } : result;
      } catch (error) {
        return {
          status: 'failed',
          message: error instanceof PlaybackError ? error.message : 'This stream could not be refreshed.',
        };
      }
    });
  },
};
