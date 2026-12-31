// @ts-check
'use strict';
const { fromProvider } = require('./media-provider');
const { repositories } = require('./repositories');
const { UUID, hash, mediaControl } = require('./core');
const { randomUUID } = require('node:crypto');
const RoomPolicy = require('./room-policy');
const { validateCommandEnvelope } = require('../shared/sync/envelope.mjs');
const { mediaIdentity } = require('../shared/room-protocol.mjs');
const Engine = require('../shared/engine.mjs');
const { PlaybackError } = require('./errors');
const { localFormat } = require('../shared/playback-policy.mjs');
const { ObservationError } = require('./playback-tracking');
const { clientAddress } = require('./client-address');
const { COOKIES } = require('./http/sessions');
const { sameLogin } = require('./http/watch/identity');
const { invitePresentation } = require('./room/invite-presentation');
const { REJOIN } = require('./watch');
const { waitFor } = require('./operation');
const { CALLS, splitView, authorityEpoch } = require('../shared/wire-protocol.mjs');
const { roomSyncHistory } = require('./room/sync-history');
const { journalAudience } = require('./room/journal-audience');
const { wantsLocalDelivery } = require('./room/common');
const { libraryProgress } = require('../shared/library-progress.mjs');

/** A room's progress as this person may see it: a Mystery title still hidden from them shows none. */
function roomProgress(watch, roomId, actor, items = null) {
  const liveRoom = watch.rooms.get(roomId);
  const hiding = watch.roomState.mystery.hiding(roomId, actor, { room: liveRoom });
  const currentHidden = !!hiding && watch.roomState.mystery.currentUnrevealed(roomId);
  const bookmark = watch.roomState.store.get(roomId)?.bookmark;
  let history = [];
  try {
    const queue = repositories(watch.roomState.store.db).queue;
    history = items
      ? items.length
        ? queue.libraryProgress(roomId, items, hiding)
        : []
      : queue.listProgress(roomId, hiding);
  } catch {}
  return {
    current: !currentHidden &&
      liveRoom?.media && {
        mediaId: liveRoom.media.id,
        serverId: liveRoom.media.roomServerId || liveRoom.media.serverId,
        duration: liveRoom.media.duration,
        position: watch.position(liveRoom),
      },
    bookmark: !currentHidden &&
      bookmark && {
        mediaId: bookmark.mediaId,
        serverId: bookmark.serverId,
        duration: bookmark.duration,
        position: bookmark.position,
      },
    history,
  };
}

function applyRoomProgress(watch, roomId, actor, items = []) {
  if (!roomId || !items.length) return;
  const progress = libraryProgress(roomProgress(watch, roomId, actor));
  for (const item of items) {
    if (!item) continue;
    const position = progress(item);
    if (position > 0) item.viewOffset = position;
    else delete item.viewOffset;
  }
}

function roomLibraryContinue(watch, roomId, actor, scopeFor) {
  if (!roomId) return [];
  let history = [];
  try {
    const hiding = watch.roomState.mystery.hiding(roomId, actor, { room: watch.rooms.get(roomId) });
    history = repositories(watch.roomState.store.db).queue.libraryContinue(roomId, hiding);
  } catch {
    /* A room without saved history has nothing to continue. */
  }
  return roomContinue(history, scopeFor);
}

/**
 * The room's own Continue watching: what it started and left unfinished (between 10 seconds and 92%, as progress
 * bars count it), newest first, each once. Every item is looked up through this viewer's own access, so one they
 * may not watch is left out, as is one that has gone from its server.
 * @param {any[]} rows The room's history entries, newest first.
 * @param {(serverId: string) => Promise<any>} scopeFor The viewer's own access to a server.
 */
async function roomContinue(rows, scopeFor) {
  const seen = new Set(),
    unfinished = [];
  for (const row of rows) {
    const key = row.serverId + '\n' + row.mediaId;
    if (seen.has(key)) continue;
    seen.add(key);
    const position = Number(row.position || 0),
      duration = Number(row.duration || 0);
    if (row.outcome !== 'completed' && position >= 10 && (!duration || position <= duration * 0.92))
      unfinished.push({ row, position });
    if (unfinished.length >= 10) break;
  }
  // One scope lookup per server for this call only; never kept beyond it.
  const scopes = new Map();
  const scopeOnce = serverId => {
    if (!scopes.has(serverId))
      scopes.set(
        serverId,
        Promise.resolve().then(() => scopeFor(serverId)),
      );
    return scopes.get(serverId);
  };
  const items = await Promise.all(
    unfinished.map(async ({ row, position }) => {
      try {
        const item = await (await scopeOnce(row.serverId)).playableItem(row.mediaId);
        return item && { ...item, serverId: row.serverId, viewOffset: Math.round(position) };
      } catch {
        return undefined;
      }
    }),
  );
  return items.filter(Boolean);
}

const QUEUE_ACTIONS = [
  'add',
  'suggest',
  'suggestion.accept',
  'suggestion.playNow',
  'suggestion.dismiss',
  'suggestion.agree',
  'move',
  'remove',
  'undoRemove',
  'clear',
  'playNow',
  'playEntry',
  'skipTo',
  'bulk',
  'shuffle',
  'undoShuffle',
  'undoEdit',
];
const HISTORY_ACTIONS = ['clear', 'replay', 'goBack'];
// A closed room's lounge takes suggestions and agreement from anyone who may see the room, not only
// its hosts; the command checks the room's grant itself (server/room/queue-commands.js).
const LOUNGE_ACTIONS = new Set(['suggest', 'suggestion.agree']);
const LIBRARY_QUERY = [
  'section',
  'parent',
  'collection',
  'tab',
  'q',
  'genre',
  'year',
  'sort',
  'order',
  'offset',
  'seed',
];
const text = value => (value === undefined || value === null ? null : String(value));

/**
 * The work behind every room connection message and the few GET routes that share it:
 * one function per kind of message, each returning `{status, value}`. Sign-in and room
 * access are checked here for every piece of work; framing belongs to the transports.
 *
 * A `context` is who is asking: the connection's credentials in header form (sign-in
 * reads cookies and bearer tokens), its socket when there is one, and an abort signal.
 * @typedef {{headers: Record<string, any>, signal?: AbortSignal, controlSocket?: {readyState: number, watchHeaders?: Object}, remoteAddress?: string}} Context
 */
function watchOperations({
  config,
  watch,
  hub,
  authorized,
  login,
  mediaGrant,
  captionGrant,
  cookies,
  throttle,
  registry,
  clockEpoch,
  validGrant,
}) {
  const result = (status, value) => ({ status, value });
  const joining = new WeakMap();
  const refusal = error => {
    const known = error.status || error instanceof PlaybackError;
    // The viewer gets a generic line; the operator needs the cause to fix it.
    if (!known) hub.logger?.warn('Request', 'Request failed: ' + (error?.message || String(error)));
    return result([400, 403, 404, 409, 429, 503].includes(error.status) ? error.status : 400, {
      error: known ? error.message : 'Request failed; check the server configuration and try again',
      ...(error.reconnect ? { reconnect: error.reconnect } : {}),
    });
  };
  /**
   * Signs the asker in for one piece of their own work, which also renews their place,
   * claims pending host invites and refreshes their admin standing, then runs it.
   * @param {Context} context
   * @param {{write: boolean, inRoom?: boolean}} options Writes require origin and CSRF proof.
   * @param {(auth: any, current: () => Promise<boolean>) => any} work
   */
  async function asked(context, { write, inRoom = false }, work) {
    try {
      context.signal?.throwIfAborted();
      const auth = await authorized(context, !!context.controlSocket || write);
      if (!auth) return result(401, { error: 'Sign in with Discord' });
      context.signal?.throwIfAborted();
      watch.roomState.people.enter(auth.actor.userId);
      if (context.controlSocket) hub.directory.connected(context.controlSocket, auth.actor.userId);
      if (!auth.actor.guestRoomId) await watch.roomState.claimHosts(auth.actor.userId);
      await hub.refreshAdmin(auth.actor, { activeOnly: inRoom });
      const current = async () =>
        !context.signal?.aborted &&
        (!context.controlSocket || context.controlSocket.readyState === 1) &&
        sameLogin(await login(context), auth.actor);
      return await work(auth, current);
    } catch (error) {
      return refusal(error);
    }
  }
  /**
   * Work addressed to one live room by someone who may see it.
   * @param {Context} context
   * @param {string} roomId
   * @param {(auth: any, room: any, current: () => Promise<boolean>) => any} work
   * @param {{recover?: boolean}} [options] `recover` reopens the room from the database first (a join).
   */
  const inRoom = (context, roomId, work, { recover = false } = {}) =>
    asked(context, { write: true, inRoom: true }, async (auth, current) => {
      if (recover && !watch.rooms.has(roomId)) await watch.roomState.enter(roomId, auth.actor, current);
      const room = watch.rooms.get(roomId);
      if (!(await watch.canView(room, auth.actor))) return result(403, { error: 'Room unavailable or private' });
      if (context.controlSocket && context.controlSocket.readyState !== 1)
        return result(409, { error: 'Room connection changed; retry manually' });
      return work(auth, room, current);
    });
  const ownViewer = async (room, auth, viewerId) => {
    const viewer = room.viewers.get(viewerId);
    return viewer &&
      viewer.userId === auth.actor.userId &&
      (!viewer.alive || (await viewer.alive())) &&
      (await watch.canView(room, auth.actor))
      ? viewer
      : undefined;
  };
  // The command has already published its room, lounge and any listing
  // changes. This flag stays inside the server, outside the wire value.
  const dispatched = applied =>
    applied.status === 'applied'
      ? { ...result(200, applied), published: true }
      : result(applied.httpStatus || { forbidden: 403, unavailable: 409, unsupported: 400 }[applied.status] || 400, {
          error: applied.message,
        });
  /** A saved room the asker may reach, checked before and after the work that reads it. */
  const savedRoom = async (roomId, auth, current) => {
    await watch.roomState.eligible(auth.actor, current);
    await watch.roomState.metadata(roomId, auth.actor);
  };

  /** What a joining tab says about itself, checked and turned into viewer settings. */
  function joinPreferences(preferences) {
    const settings = {};
    if (preferences.volume !== undefined)
      settings.volume = Engine.validate({
        action: 'media.volume.set',
        args: { percent: preferences.volume },
      }).args.percent;
    const allowUbu = config?.ubuplayer !== false && config?.transcoding?.ubuplayer !== false;
    for (const key of ['muted', 'plexReporting', 'plexWatchState'])
      if (preferences[key] !== undefined) settings[key] = preferences[key];
    const rawUbu = preferences.ubuplayer ?? preferences.clientRemux;
    if (rawUbu !== undefined) {
      settings.ubuplayer = allowUbu && Boolean(rawUbu);
      settings.clientRemux = settings.ubuplayer;
    }
    if (preferences.gpuTonemap !== undefined) {
      settings.gpuTonemap = allowUbu && Boolean(rawUbu ?? true) && Boolean(preferences.gpuTonemap);
    }
    // A new viewer's saved subtitle choice shapes their first stream; their own later
    // choices in the room always win.
    if (
      preferences.subtitlePreference !== undefined ||
      preferences.subtitleMode !== undefined ||
      preferences.audioPreference !== undefined
    ) {
      const value = preferences.subtitlePreference || 'auto',
        mode = preferences.subtitleMode || 'auto';
      const language = /^language:([a-z]{2,3}(?:-[a-z0-9]+)*)$/i.exec(value)?.[1];
      const audio =
        preferences.audioPreference !== undefined
          ? /^language:([a-z]{2,3}(?:-[a-z0-9]+)*)$/i.exec(preferences.audioPreference)?.[1]
          : undefined;
      if (
        (!language && !['auto', 'off'].includes(value)) ||
        !['auto', 'burn'].includes(mode) ||
        (preferences.audioPreference !== undefined && !audio)
      )
        throw new Error('Invalid track preference');
      settings.trackChoice = {
        audioId: 'auto',
        subtitleId: value === 'off' ? 'off' : 'auto',
        subtitleMode: mode,
        ...(language ? { subtitleIntent: { language } } : {}),
        ...(audio ? { audioIntent: { language: audio } } : {}),
      };
    }
    return settings;
  }
  /** Admits (or renews) the tab inside the room mailbox. Returns the joined viewer. */
  async function admit(room, auth, context, viewerId, preferences, alive, authenticated) {
    if (preferences.delivery !== undefined && !/^(?:auto|local)$/.test(preferences.delivery))
      throw new Error('Invalid delivery mode');
    const remoteAddress = clientAddress(context, config);
    const sessionCookie = cookies(context)[COOKIES.session];
    const loginHash = context.headers.authorization ? undefined : sessionCookie && hash(sessionCookie);
    return watch.joinAsync(room, auth.actor, viewerId, {
      alive,
      quality: preferences.quality,
      preferences: joinPreferences(preferences),
      onAdmitted: (liveRoom, viewer) => {
        // Capability is set before the first source preparation and never grants access.
        viewer.reportingAuthorized = authenticated;
        if (remoteAddress) viewer.remoteAddress = remoteAddress;
        viewer.activity = !!auth.identity.activity;
        if (viewer.activity && viewer.media?.directHls) {
          watch.tracking.end(viewer, 'delivery-changed');
          void watch.reporting?.end(viewer, 'delivery-changed');
          const previous = viewer.media;
          viewer.media = undefined;
          viewer.mediaVersion = undefined;
          viewer.directDelivery = undefined;
          viewer.directFileResolved = undefined;
          viewer.directProxyVersion = liveRoom.mediaVersion;
          viewer.streamVersion = randomUUID();
          viewer.ready = false;
          void watch.providers.stop(previous);
        }
        if (context.controlSocket) {
          viewer.watchSocket = context.controlSocket;
          viewer.connected = true;
          if (context.controlSocket.watchRtts) viewer.rtts = context.controlSocket.watchRtts;
        }
        if (viewer.browserSubtitles === undefined) viewer.browserSubtitles = preferences.subtitles === 'browser';
        viewer.localCodecs = (preferences.codecs || '').split(',').filter(localFormat);
        const allowUbu = config?.ubuplayer !== false && config?.transcoding?.ubuplayer !== false;
        const nextUbu =
          typeof preferences.ubuplayer === 'boolean'
            ? preferences.ubuplayer
            : typeof preferences.clientRemux === 'boolean'
              ? preferences.clientRemux
              : undefined;
        if (nextUbu !== undefined) {
          viewer.ubuplayer = allowUbu && nextUbu;
          if (!viewer.ubuplayer) viewer.gpuTonemap = false;
        } else if (!allowUbu) {
          viewer.ubuplayer = false;
          viewer.gpuTonemap = false;
        }
        if (typeof preferences.gpuTonemap === 'boolean') {
          viewer.gpuTonemap = Boolean(allowUbu && viewer.ubuplayer && preferences.gpuTonemap);
        }
        if (preferences.delivery !== undefined) {
          viewer.delivery = preferences.delivery === 'local' && allowUbu ? { mode: 'local' } : 'stream';
        } else if (!wantsLocalDelivery(viewer, liveRoom.mediaVersion, allowUbu)) {
          viewer.delivery = 'stream';
        }
        viewer.browserLoginHash = loginHash;
      },
    });
  }
  const signedIn = (context, auth) => {
    const headers = { cookie: context.headers.cookie, authorization: context.headers.authorization };
    const authenticated = async () =>
      sameLogin(await login({ headers: context.controlSocket?.watchHeaders || headers }), auth.actor);
    const alive = async () =>
      (!context.controlSocket || context.controlSocket.readyState === 1) && (await authenticated());
    return { authenticated, alive };
  };
  /**
   * One tab's view of its room as its two lanes (shared/wire-protocol.mjs). The viewer
   * lane carries the tab's stream with its media grant; `renew` extends that grant (the
   * tab's own request), a publication only reads it.
   * @param {Context} context
   * @param {any} auth
   * @param {any} room
   * @param {any} viewer
   * @param {{room?: boolean, viewer?: boolean, journal?: {full?: boolean, sinceSeq?: number, journalId?: string, audienceKey?: string} | false, renew: boolean}} want
   */
  async function project(
    context,
    auth,
    room,
    viewer,
    { room: wantRoom = true, viewer: wantViewer = true, journal: wantJournal = false, renew },
  ) {
    const viewerId = viewer.viewerId;
    // What this projection is a picture of, for the publisher's lane versions.
    const version = watch.roomVersion(room),
      stamp = watch.viewerStamp(room, viewer);
    /** @type {Record<string, any>} */
    const state = watch.view(room, auth.actor, viewerId, undefined, { room: wantRoom, viewer: wantViewer });
    const direct = wantRoom && require('./room/direct').snapshot(watch, room, viewer);
    if (direct) {
      state.peerRoom = direct;
      state.canShareDirect = direct.you.canChooseMedia;
    }
    if (wantViewer) {
      const fallbackMedia = watch.fallbackFor(room, viewer),
        fallbackGrant = fallbackMedia && mediaGrant(room, auth, context, viewerId, true, renew);
      if (fallbackGrant)
        state.fallbackStream = {
          mediaUrl: `/api/watch/media/${fallbackGrant}/start`,
          format: fallbackMedia.format,
          quality: fallbackMedia.quality,
          height: config.transcoding.fallback.height,
          bitrate: config.transcoding.fallback.bitrate,
          defaultAudioId: fallbackMedia.selection.audio?.id,
        };
      state.preparingQuality = !!viewer.media?.bootstrapFallback;
      viewer.directDelivery = undefined;
      if (viewer.media?.embed && !viewer.media.playbackError) {
        state.mediaUrl = `embed:${viewer.media.embed.provider}:${viewer.media.embed.videoId}`;
        state.embed = { ...viewer.media.embed };
      } else {
        const grant =
          viewer.media?.format !== 'local' ? mediaGrant(room, auth, context, viewerId, false, renew) : undefined;
        if (grant) {
          state.mediaUrl = `/api/watch/media/${grant}/start`;
          if (viewer.media.bootstrapFallback) state.mediaUrl = undefined;
          const media = room.viewers.get(viewerId).media;
          if (media.format === 'hls' && media.directHls) {
            state.directHls = { ...media.directHls, session: media.transcodeId };
            state.directDelivery = true;
            viewer.directDelivery = media;
          } else if (!media.bootstrapFallback && viewer.directProxyVersion !== room.mediaVersion) {
            const cached =
              viewer.directFileResolved?.media === media &&
              viewer.directFileResolved.remoteAddress === viewer.remoteAddress
                ? viewer.directFileResolved
                : undefined;
            if (cached?.settled) {
              if (cached.url) {
                state.mediaUrl = cached.url;
                state.directDelivery = true;
                viewer.directDelivery = media;
              } else viewer.directDelivery = undefined;
            } else if (!renew) {
              viewer.directDelivery = undefined;
              if (!cached) {
                const entry = { media, remoteAddress: viewer.remoteAddress, settled: false, url: undefined };
                viewer.directFileResolved = entry;
                const attempt = watch.providers.directFile(media, auth, () => validGrant(grant), viewer.remoteAddress);
                if (attempt) {
                  void Promise.resolve(attempt)
                    .then(async direct => {
                      if (viewer.directFileResolved !== entry || !(await validGrant(grant))) return;
                      entry.settled = true;
                      entry.url = direct || undefined;
                      if (!direct) watch.maybeStartLazyMediaCheck(room);
                      if (
                        direct &&
                        room.viewers.get(viewerId) === viewer &&
                        viewer.media === media &&
                        viewer.directProxyVersion !== room.mediaVersion
                      )
                        watch.changed(room);
                    })
                    .catch(() => {
                      if (viewer.directFileResolved === entry) {
                        entry.settled = true;
                        watch.maybeStartLazyMediaCheck(room);
                      }
                    });
                } else {
                  entry.settled = true;
                  watch.maybeStartLazyMediaCheck(room);
                }
              }
            } else {
              // Only a provider with direct delivery turned on is asked, so nothing else waits on it.
              const attempt = watch.providers.directFile(media, auth, () => validGrant(grant), viewer.remoteAddress);
              const direct = attempt && (await attempt);
              if (attempt && !(await validGrant(grant))) return result(409, { error: 'Playback delivery changed' });
              viewer.directFileResolved = {
                media,
                remoteAddress: viewer.remoteAddress,
                settled: true,
                url: direct || undefined,
              };
              if (direct) {
                state.mediaUrl = direct;
                state.directDelivery = true;
                viewer.directDelivery = media;
              } else {
                viewer.directDelivery = undefined;
                watch.maybeStartLazyMediaCheck(room);
              }
            }
          }
        }
        const subMedia = room.viewers.get(viewerId)?.media;
        const subGrant =
          subMedia?.selection?.subtitle?.available &&
          ['text', 'ass', 'pgs', 'vobsub', 'cues'].includes(subMedia.selection.subtitle.delivery)
            ? (captionGrant || mediaGrant)(room, auth, context, viewerId, renew)
            : undefined;
        if (subGrant && subMedia.selection.subtitle.delivery === 'text')
          state.subtitleUrl = `/api/watch/media/${subGrant}/captions-${subMedia.captionVersion}`;
        else if (subGrant) state.subtitleUrl = `/api/watch/media/${subGrant}/subtitle-${subMedia.captionVersion}`;
      }
    }
    const lanes = splitView(state);
    let journalPayload;
    if (wantJournal) {
      const journal = watch.journal(room);
      if (journal) {
        const visible = entry => !entry.audience || hub.authorize(auth.actor, room, entry.audience).ok;
        const { key: audienceKey, hiding } = journalAudience(watch, hub, room, auth.actor);
        const reset =
          wantJournal.full || wantJournal.journalId !== journal.journalId || wantJournal.audienceKey !== audienceKey;
        const delta = journal.changesSince(reset ? undefined : wantJournal.sinceSeq || 0);
        journalPayload = {
          journalId: journal.journalId,
          full: delta.full,
          head: journal.head,
          entries: delta.entries
            .filter(visible)
            .map(entry => watch.roomState.mystery.journalEntry(room.roomId, entry, hiding)),
          removed: delta.removed.filter(visible).map(entry => entry.seq),
          audienceKey,
        };
      }
    }
    return result(200, {
      version,
      stamp,
      ...(wantRoom ? { room: lanes.room } : {}),
      ...(wantViewer ? { viewer: lanes.viewer } : {}),
      ...(journalPayload ? { journal: journalPayload } : {}),
    });
  }

  /**
   * `join`: admits the tab to the room (the only way in), prepares its stream and
   * answers with both lanes of its view.
   * @param {Context} context
   * @param {{roomId: string, viewerId: string, preferences?: Record<string, any>}} message
   */
  function join(context, { roomId, viewerId, preferences = {} }) {
    const serverReceivedAt = watch.clock.now(),
      receivedMono = performance.now();
    return inRoom(
      context,
      roomId,
      async (auth, room) => {
        if (!UUID.test(viewerId || '')) throw new Error('Invalid viewer');
        const { authenticated, alive } = signedIn(context, auth);
        await watch.roomState.restoreSavedSelection(room, auth.actor, alive, context.signal);
        if (!(await watch.canView(room, auth.actor)) || !(await alive()))
          return result(403, { error: 'Viewing access was revoked' });
        const viewer = await admit(room, auth, context, viewerId, preferences, alive, authenticated);
        const attempt = {};
        joining.set(viewer, attempt);
        let joined = false;
        try {
          const view = await waitFor(
            (async () => {
              await watch.prepareStream(room, auth.actor, viewerId);
              context.signal?.throwIfAborted();
              watch.requestEndingMeta(room);
              watch.reconcileFallback(room);
              if (viewer.streamFailure) throw viewer.streamFailure;
              if (!(await watch.canView(room, auth.actor)) || !(await alive()) || room.viewers.get(viewerId) !== viewer)
                return result(403, { error: 'Viewing access was revoked' });
              const view = await project(context, auth, room, viewer, { renew: true, journal: { full: true } });
              if (view.status !== 200) return view;
              if (!(await alive()) || room.viewers.get(viewerId) !== viewer || joining.get(viewer) !== attempt)
                return result(403, { error: 'Room connection changed' });
              context.signal?.throwIfAborted();
              view.value.timing = {
                serverReceivedAt,
                serverSentAt: watch.clock.now(),
                serverProcessingMs: performance.now() - receivedMono,
                clockEpoch,
              };
              return view;
            })(),
            context.signal,
          );
          joined = view.status === 200;
          return view;
        } finally {
          // An older failed join must never detach a newer join of this viewer.
          if (joining.get(viewer) === attempt) {
            joining.delete(viewer);
            if (!joined && room.viewers.get(viewerId) === viewer)
              await watch.leave(room, auth.actor, viewerId, 'join-aborted');
          }
        }
      },
      { recover: true },
    );
  }
  /**
   * The server's own publication of a tab's view. It reads: it never joins, starts
   * nothing and never asks a provider, so a tab the room let go of has to join again.
   * @param {Context} context
   * @param {string} roomId
   * @param {string} viewerId
   * @param {{room?: boolean, viewer?: boolean, journal?: {full?: boolean, sinceSeq?: number, journalId?: string, audienceKey?: string} | false, renew?: boolean}} [want] The lanes to project.
   */
  async function lanes(context, roomId, viewerId, want = {}) {
    try {
      context.signal?.throwIfAborted();
      const auth = await authorized(context, true);
      if (!auth) return result(401, { error: 'Sign in with Discord' });
      context.signal?.throwIfAborted();
      const room = watch.rooms.get(roomId),
        viewer = room?.viewers.get(viewerId);
      if (!watch.canSee(room, auth.actor, viewer)) return result(403, { error: 'Room unavailable or private' });
      if (context.controlSocket && context.controlSocket.readyState !== 1)
        return result(409, { error: 'Room connection changed; retry manually' });
      // A tab the room let go of (privacy, presence timeout) is not let back in by looking.
      if (!viewer) return result(409, { error: REJOIN, rejoin: true });
      if (viewer.userId !== auth.actor.userId) throw new Error('Viewer identity mismatch');
      // It only waits for this tab's own stream work when projecting the viewer lane.
      if (want.viewer !== false) await viewer.streamWork;
      if (fromProvider(room.media) && viewer.access?.media !== room.media) await watch.checkAccess(room, viewer);
      if (viewer.streamFailure) throw viewer.streamFailure;
      const { alive } = signedIn(context, auth);
      if (!(await alive()) || !watch.canSee(room, auth.actor, viewer) || room.viewers.get(viewerId) !== viewer)
        return result(403, { error: 'Viewing access was revoked' });
      return await project(context, auth, room, viewer, { ...want, renew: !!want.renew });
    } catch (error) {
      return refusal(error);
    }
  }
  /**
   * `leave`: the tab leaves its room.
   * @param {Context} context
   * @param {{roomId: string, viewerId: string}} message
   */
  const leave = (context, { roomId, viewerId }) =>
    inRoom(context, roomId, async (auth, room) => {
      await watch.leave(room, auth.actor, viewerId);
      return result(200, { ok: true });
    });
  /**
   * `command`: one room command through the shared command engine, fenced by the room
   * epoch and expiry the sender saw.
   * @param {Context} context
   * @param {{roomId: string, viewerId?: string, epoch?: string, expiresAt?: number, command: any}} message
   */
  const command = (context, message) =>
    inRoom(context, message.roomId, async (auth, room, current) => {
      if (!throttle('watch-command:' + auth.actor.userId, 120)) return result(429, { error: 'Too many commands' });
      // Only controls require the full epoch from the current playback view.
      const control = mediaControl(message.command?.action);
      const envelope = validateCommandEnvelope(
        {
          viewerId: message.viewerId,
          epoch: control ? message.epoch : authorityEpoch(message.epoch),
          expiresAt: message.expiresAt,
          command: message.command,
        },
        { expectedEpoch: control ? watch.viewEpoch(room) : room.epoch, now: watch.clock.now() },
      );
      if (!envelope.ok) return result(409, { error: 'Room changed or command expired; retry manually' });
      const viewer = room.viewers.get(envelope.coordination.viewerId);
      if (envelope.coordination.viewerId !== undefined && (!viewer || viewer.userId !== auth.actor.userId))
        throw new Error('Invalid viewer');
      const applied = await hub.dispatch(
        {
          ...auth.actor,
          watchCurrent: current,
          ...(viewer ? { watchViewerId: envelope.coordination.viewerId } : {}),
        },
        { ...envelope.payload, roomId: room.roomId, expiresAt: envelope.coordination.expiresAt },
        { room, epoch: room.epoch, mediaVersion: control ? room.mediaVersion : undefined },
      );
      return result(200, applied);
    });
  /**
   * `ready`: the tab reports whether it has buffered the room's current video.
   * @param {Context} context
   * @param {{roomId: string, viewerId: string, mediaVersion?: string, ready?: boolean, readinessVersion?: any, blocker?: unknown, duration?: number}} message
   */
  const ready = (context, message) =>
    inRoom(context, message.roomId, async (auth, room) => {
      const viewer = room.viewers.get(message.viewerId);
      if (message.duration !== undefined && viewer?.userId === auth.actor.userId) {
        await watch.learnDuration(room, viewer, message.mediaVersion, message.duration);
      }
      await watch.ready(
        room,
        auth.actor,
        message.viewerId,
        message.mediaVersion,
        message.ready,
        message.readinessVersion,
        context.controlSocket && room.viewers.get(message.viewerId)?.watchSocket === context.controlSocket
          ? message.blocker
          : undefined,
      );
      return result(200, { ok: true });
    });
  /**
   * `observe`: the tab reports what its player actually decoded.
   * @param {Context} context
   * @param {{roomId: string, viewerId: string, observation: Record<string, any>}} message
   */
  const observe = (context, { roomId, viewerId, observation }) =>
    inRoom(context, roomId, async (auth, room) => {
      const viewer = await ownViewer(room, auth, viewerId);
      if (!viewer) return result(403, { error: 'Playback viewer unavailable' });
      /** @type {Record<string, any>} */
      const data = { ...observation, viewerId };
      if (data.epoch === watch.viewEpoch(room)) data.epoch = room.epoch;
      try {
        if (observation?.duration !== undefined) {
          await watch.learnDuration(room, viewer, data.mediaVersion, observation.duration);
        }
        const previous = viewer.tracking?.previous;
        const observed = watch.tracking.observe(room, viewer, viewerId, data);
        watch.observed(room, viewer);
        if (
          (room.saved.pauseOnBuffering ?? config.pauseOnBuffering) &&
          data.state === 'buffering' &&
          data.stalled !== false &&
          previous?.state === 'playing' &&
          previous.epoch === data.epoch &&
          previous.mediaVersion === data.mediaVersion &&
          previous.streamVersion === data.streamVersion
        )
          await watch.holdForBuffering(room, viewer, data);
        await watch.reporting?.observe(room, viewer, viewerId, data, observed);
        await watch.observeEnd(room, viewer, data, observed);
        return result(200, observed);
      } catch (error) {
        return result(error instanceof ObservationError ? 409 : 503, {
          error: 'Playback observation unavailable',
          rejection: error instanceof ObservationError ? error.rejection : 'storage-failure',
        });
      }
    });

  /** Who the asker is and what this server lets them do. */
  const { isServerOperator } = require('./operator-policy');
  const identity = auth => ({
    name: auth.actor.name,
    owner: hub.isOwner(auth.actor),
    serverOperator: !auth.actor.guestRoomId && isServerOperator(registry, config, auth.actor.userId),
    adminEligible: hub.canAdmin(auth.actor),
    adminMode: hub.isAdmin(auth.actor),
    durableRooms: true,
    roomLimits: watch.roomState.limits,
    canCreateRooms: hub.canCreateRooms(auth.actor),
    defaultRoomId: auth.actor.guestRoomId ? undefined : watch.roomState.defaultId,
    roomPermissionDefaults: RoomPolicy.policy(config.roomPermissions),
    csrf: auth.identity.csrf,
    account: registry.summary(auth.actor.userId),
    guest: registry.isGuest(auth.actor.userId),
    guestRoomId: auth.actor.guestRoomId,
  });
  const listRooms = auth => watch.list(auth.actor, auth.identity.activity === true);
  /**
   * The server's own publication of the lobby lane: who the asker is and the rooms they
   * may see. Like `lanes`, it only reads.
   * @param {Context} context
   */
  async function lobby(context) {
    try {
      context.signal?.throwIfAborted();
      const auth = await authorized(context, true);
      if (!auth) return result(401, { error: 'Sign in with Discord' });
      const rooms = await listRooms(auth);
      // Upcoming nights ride along, filtered for this person; reading them asks no provider.
      const events = watch.events?.projection(auth.actor);
      return result(200, { identity: identity(auth), rooms, ...(events ? { events } : {}) });
    } catch (error) {
      return refusal(error);
    }
  }

  async function library(op, { context, auth, args }) {
    if (auth.actor.guestRoomId && args.room !== undefined && args.room !== auth.actor.guestRoomId)
      return result(403, { error: 'Room unavailable or private' });
    const targetRoomId = auth.actor.guestRoomId || args.room;
    const room = watch.rooms.get(targetRoomId);
    const scopedMedia = (actor, serverId) => hub.mediaFor(actor, serverId, { roomId: room?.roomId });
    const lobbyScope = !auth.actor.guestRoomId && args.room === undefined && args.session === undefined;
    const eligible = async () =>
      !context.signal?.aborted &&
      (lobbyScope || (room && watch.rooms.get(room.roomId) === room && (await watch.canView(room, auth.actor)))) &&
      sameLogin(await login(context), auth.actor);
    if (!(await eligible())) return result(403, { error: 'Library access requires room access' });
    if (op === 'library.room') {
      if (!room || !args.room) return result(400, { error: 'Select a room' });
      const items = args.items ?? [];
      if (
        !Array.isArray(items) ||
        items.length > 32 ||
        items.some(
          pair =>
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            typeof pair[0] !== 'string' ||
            pair[0].length > 256 ||
            typeof pair[1] !== 'string' ||
            pair[1].length > 256 ||
            !mediaIdentity(pair[1]),
        )
      )
        return result(400, { error: 'Select up to 32 media items' });
      const progress = roomProgress(watch, targetRoomId, auth.actor, items);
      const roomItems =
        args.includeContinue === true
          ? await roomLibraryContinue(watch, targetRoomId, auth.actor, serverId => scopedMedia(auth.actor, serverId))
          : undefined;
      if (!(await eligible())) return result(403, { error: 'Library access was revoked' });
      return result(200, { progress, roomItems });
    }
    // The library names the server it is browsing; with none named on single-source setups it is the first one configured.
    let server = text(args.server) ?? undefined;
    if (op === 'library.resolve' && server === undefined) {
      const resolver = watch.providers?.list?.find(p => p.root?.configured && typeof p.root?.resolveUrl === 'function');
      if (!resolver) return result(400, { error: 'No link source is configured' });
      server = await watch.providers.identityOf(resolver);
    }
    const query = Object.fromEntries(
      LIBRARY_QUERY.filter(key => args[key] !== undefined && args[key] !== null).map(key => [key, String(args[key])]),
    );
    const browseHome =
      ![
        'library.art',
        'library.availability',
        'library.item',
        'library.filters',
        'library.resolve',
        'library.shelves',
      ].includes(op) &&
      server === undefined &&
      !['section', 'parent', 'collection'].some(key => query[key]);
    const multiSource = op === 'library.shelves' || browseHome;
    const provider =
      multiSource && (watch.providers?.list?.length ?? 0) > 1 ? undefined : await scopedMedia(auth.actor, server);
    const scopeCurrent = async () =>
      !provider ? true : (await scopedMedia(auth.actor, server)).principal === provider.principal;
    const itemVisible = async () =>
      multiSource
        ? true
        : provider.principal === 'discord-shared' || (await provider.visible(text(args.item), text(args.type)));
    // What the library shows names the server it came from, so a choice can be sent back to it.
    const stamp = async items => {
      if (!items?.length || !provider?.configured) return;
      const serverId = await watch.providers.identify({ serverId: server, provider }).catch(() => undefined);
      if (serverId) for (const item of items) if (item) item.serverId = serverId;
    };
    let data;
    if (op === 'library.art') {
      const kind = text(args.kind) || 'poster';
      let art;
      try {
        art = await provider.artwork(text(args.item), kind, text(args.type));
      } catch (error) {
        // One line naming the picture, so a blank tile can be traced to its server and item.
        hub.logger?.warn(
          'Library',
          `No ${String(kind).slice(0, 20)} picture for ${provider.kind || 'media'} item ${String(text(args.item)).slice(0, 80)}: ${error?.message || error}`,
        );
        throw error?.status === 400 ? error : Object.assign(new Error('Artwork unavailable'), { status: 404 });
      }
      if (!(await eligible()) || !(await scopeCurrent()) || !(await itemVisible()))
        return result(403, { error: 'Library access was revoked' });
      return { status: 200, resource: art };
    } else if (op === 'library.availability') {
      const ids = String(args.items || '').split(',');
      if (ids.length > 80 || ids.some(id => id === 'demo' || !mediaIdentity(id)))
        return result(400, { error: 'Select between 1 and 80 items' });
      data = { items: [...(await provider.availability(ids))].map(([id, available]) => ({ id, available })) };
    } else if (op === 'library.item') {
      data = { item: await provider.details(text(args.item), text(args.type)) };
      await stamp([data.item]);
      if (data.item) {
        if (provider.uploads?.canDelete) {
          data.item.canDelete = provider.uploads.canDelete(data.item.id, auth.actor, hub.serverTier(auth.actor));
          // What deleting it would stop, for its confirmation.
          if (data.item.canDelete)
            data.item.usage = watch.mediaUsage(provider.uploads.identities(data.item.id), room?.roomId);
        }
        if (data.item.uploadScope === 'room' && room && provider.uploads?.canPromote) {
          const isHostActor =
            hub.isAdmin(auth.actor) || require('./room-policy').role(room, auth.actor.userId) !== 'viewer';
          data.item.canPromote = provider.uploads.canPromote(
            data.item.id,
            room.roomId,
            auth.actor,
            hub.serverTier(auth.actor),
            isHostActor,
          );
          if (data.item.canPromote) data.item.promoteRoomId = room.roomId;
        }
        applyRoomProgress(watch, args.room, auth.actor, [data.item]);
      }
    } else if (op === 'library.filters') data = await provider.filters(text(args.section));
    else if (op === 'library.resolve') {
      const url = text(args.url);
      if (!url) return result(400, { error: 'Paste a video or playlist link' });
      if (typeof provider.resolveUrl !== 'function')
        return result(400, { error: 'This source does not resolve links' });
      data = await provider.resolveUrl(url);
      const items = [data?.item, ...(data?.items || [])].filter(Boolean);
      await stamp(items);
      if (items.length) applyRoomProgress(watch, args.room, auth.actor, items);
    } else if (op === 'library.shelves') {
      data = await watch.providers.shelves(auth.actor, scopedMedia);
      // Recently added shows the room's progress as other library tiles do; Continue watching stays the viewer's own.
      if (data.recentlyAdded.length) applyRoomProgress(watch, args.room, auth.actor, data.recentlyAdded);
      data.roomContinue = await roomLibraryContinue(watch, text(args.room), auth.actor, serverId =>
        scopedMedia(auth.actor, serverId),
      );
    } else {
      // With no server and no location named, the front page lists every provider's libraries.
      if (browseHome)
        data = query.q?.trim()
          ? await watch.providers.search(auth.actor, { ...query, continuation: text(args.continuation) }, scopedMedia, {
              signal: context.signal,
              roomId: targetRoomId,
            })
          : await watch.providers.libraries(auth.actor, scopedMedia);
      else {
        data = provider.configured
          ? await provider.browse(query)
          : { items: [], total: 0, offset: 0, nextOffset: null };
        await stamp(data.items);
      }
      data.testVideo = !!watch.demoMedia;
      if (data.items?.length) applyRoomProgress(watch, args.room, auth.actor, data.items);
    }
    if (data.items?.some(item => item.uploadScope === 'room')) {
      const checked = await Promise.all(
        data.items.map(
          async item =>
            item.uploadScope !== 'room' ||
            (room && (await (await scopedMedia(auth.actor, item.serverId)).allows(item.id))),
        ),
      );
      data.items = data.items.filter((_item, index) => checked[index]);
    }
    if (!(await eligible()) || !(await scopeCurrent()) || (op === 'library.item' && !(await itemVisible())))
      return result(403, { error: 'Library access was revoked' });
    return result(200, data);
  }
  /** A page of a saved room's queue or history, or one change to it through the command engine. */
  async function queued(kind, write, { auth, current, roomId, args }) {
    if (auth.actor.guestRoomId && auth.actor.guestRoomId !== roomId)
      return result(403, { error: 'Room unavailable or private' });
    const lounge = write && kind === 'queue' && LOUNGE_ACTIONS.has(args.action);
    if (lounge) await watch.roomState.eligible(auth.actor, current);
    else await savedRoom(roomId, auth, current);
    if (!(await current())) return result(403, { error: 'Room access changed' });
    const room = watch.rooms.get(roomId);
    if (write && !lounge && auth.actor.guestRoomId && !room)
      return result(403, { error: 'Room unavailable or private' });
    if (room && !(await watch.canView(room, auth.actor))) return result(403, { error: 'Room unavailable or private' });
    if (!write) {
      const page = { offset: Number(args.offset || 0), limit: Number(args.limit || 50) };
      const mystery = watch.roomState.mystery,
        hiding = mystery.hiding(roomId, auth.actor, { room }),
        hidden = mystery.hiddenFor(roomId, auth.actor, { room });
      if (kind === 'queue') {
        if (args.eventKey !== undefined) {
          if (typeof args.eventKey !== 'string' || !UUID.test(args.eventKey) || !watch.events)
            return result(400, { error: 'Choose a watch night' });
          const record = watch.roomState.store.get(roomId);
          return result(200, watch.events.nightQueue(record, auth.actor, args.eventKey, page));
        }
        if (args.rankFor) {
          const { serverId, mediaId } = args.rankFor;
          if (typeof serverId !== 'string' || !mediaIdentity(mediaId)) return result(400, { error: 'Invalid media' });
          const queue = watch.roomState.queue;
          const queueRevision = queue.room(roomId).queueRevision;
          const ranks = hidden ? [] : queue.pendingRanks(roomId, serverId, mediaId);
          return result(200, { rank: ranks[0] ?? null, ranks, queueRevision });
        }
        const value = watch.roomState.queue.list(roomId, page);
        return result(200, hidden ? mystery.queuePage(roomId, value) : value);
      }
      return result(200, watch.roomState.queue.history(roomId, { ...page, hiding }));
    }
    if (!throttle('room-queue:' + auth.actor.userId, 60)) return result(429, { error: 'Too many queue operations' });
    if (!(kind === 'queue' ? QUEUE_ACTIONS : HISTORY_ACTIONS).includes(args.action))
      return result(400, { error: `Unsupported ${kind} action` });
    return dispatched(
      await hub.dispatch(
        { ...auth.actor, watchCurrent: current },
        kind === 'queue'
          ? {
              roomId,
              action: 'queue.' + args.action,
              args: { ...args, unfinished: args.unfinished ?? false, includeSpecials: args.includeSpecials ?? false },
            }
          : { roomId, action: 'queue.history.' + args.action, args: { ...args, resume: !!args.resume } },
      ),
    );
  }
  /**
   * The named calls of shared/wire-protocol.mjs (`CALLS`), plus `library.art` for its GET route.
   * @type {Record<string, (input: any) => any>}
   */
  const calls = {
    me: ({ auth }) => result(200, identity(auth)),
    async 'profile.rename'({ auth, args }) {
      if (!throttle('profile-name:' + auth.actor.userId, 20))
        return result(429, { error: 'Too many name changes; try again shortly' });
      const account = await hub.renameAccount(auth.actor.userId, args.name);
      return result(200, { name: account.name });
    },
    'admin.mode'({ auth, args }) {
      if (!hub.canAdmin(auth.actor) || typeof args.enabled !== 'boolean')
        return result(403, { error: 'Only an authorized administrator can change Admin mode' });
      hub.setAdminMode(auth.actor, args.enabled);
      watch.identityChanged();
      return result(200, { adminMode: hub.isAdmin(auth.actor) });
    },
    'library.browse': input => library('library.browse', input),
    'library.item': input => library('library.item', input),
    'library.availability': input => library('library.availability', input),
    'library.filters': input => library('library.filters', input),
    'library.art': input => library('library.art', input),
    'library.resolve': input => library('library.resolve', input),
    'library.shelves': input => library('library.shelves', input),
    'library.room': input => library('library.room', input),
    async 'playback.history'({ auth, current }) {
      const history = await watch.tracking.history(auth.actor.userId);
      if (!(await current())) return result(403, { error: 'Playback history access expired' });
      return result(200, history);
    },
    'rooms.list': async ({ auth }) => result(200, { rooms: await listRooms(auth) }),
    async 'rooms.saved'({ auth, current, args }) {
      await watch.roomState.eligible(auth.actor, current);
      return result(200, await watch.roomState.list(auth.actor, { offset: Number(args.offset || 0), current }));
    },
    async 'rooms.old'({ auth, current }) {
      await watch.roomState.eligible(auth.actor, current);
      return result(200, await watch.roomState.old(auth.actor, current));
    },
    async 'rooms.tidy'({ auth, current, args }) {
      return result(200, await watch.roomState.tidy(auth.actor, args, current));
    },
    async 'rooms.create'({ auth, current, args }) {
      return result(201, { id: await watch.roomState.create(auth.actor, args, current) });
    },
    async 'events.list'({ auth, current }) {
      if (!watch.events)
        return result(200, { events: [], canSchedule: false, discord: { configured: false, available: false } });
      return result(200, await watch.events.lobby(auth.actor, current));
    },
    async 'events.schedule'({ auth, current, args }) {
      if (!watch.events) return result(404, { error: 'Events are unavailable' });
      if (!throttle('room-publish:' + auth.actor.userId, 20))
        return result(429, { error: 'Too many event changes. Try again shortly.' });
      return result(200, await watch.events.schedule(auth.actor, args, current));
    },
    // People a new room's draft can name as hosts: whoever may schedule searches the same directory
    // the room's Settings dialog does, for a room they would lead.
    async 'events.people'({ auth, current, args }) {
      if (!watch.events) return result(404, { error: 'Events are unavailable' });
      if (!throttle('room-people:' + auth.actor.userId, 120)) return result(429, { error: 'Too many searches' });
      await watch.roomState.eligible(auth.actor, current);
      if (!watch.events.canSchedule(auth.actor))
        return result(403, { error: 'Scheduling events is limited on this server.' });
      const found = await hub.directory.search(String(args.q || ''), {
        creatorId: watch.roomState.store.account(auth.actor.userId),
      });
      if (!(await current())) return result(403, { error: 'Room access changed' });
      return result(200, found);
    },
    async 'discord.targets'({ auth, current, args }) {
      if (!watch.events) return result(404, { error: 'Events are unavailable' });
      return result(200, await watch.events.targets(auth.actor, current, args));
    },
    async 'activity.resolve'({ auth, current, args }) {
      if (!watch.events) return result(200, { action: 'lobby' });
      if (args && Object.keys(args).length > 0) return result(400, { error: 'Unsupported activity parameters' });
      return result(200, await watch.events.resolveActivity(auth, current));
    },
    // A closed room as someone waiting in it sees it (the lounge). Reads only local state.
    async 'room.staged'({ auth, current, roomId, args }) {
      if (!watch.events) return result(404, { error: 'Events are unavailable' });
      if (args.eventKey !== undefined && (typeof args.eventKey !== 'string' || !UUID.test(args.eventKey)))
        return result(400, { error: 'Choose a watch night' });
      if (args.code !== undefined && (typeof args.code !== 'string' || !/^[\w-]{8}$/.test(args.code)))
        return result(400, { error: 'Choose a watch night' });
      await watch.roomState.eligible(auth.actor, current);
      const value = watch.events.staged(roomId, auth.actor, { eventKey: args.eventKey, code: args.code });
      if (!(await current())) return result(403, { error: 'Room access changed' });
      return result(200, value);
    },
    async 'room.reopen'({ auth, current, roomId, args }) {
      const eventKey = args?.eventKey;
      const eventVersion = args?.eventVersion;
      if (eventKey !== undefined && (typeof eventKey !== 'string' || !UUID.test(eventKey)))
        return result(400, { error: 'Choose a watch night' });
      if (eventVersion !== undefined && (typeof eventVersion !== 'string' || !/^[0-9a-f]{64}$/.test(eventVersion)))
        return result(400, { error: 'Refresh the watch night' });
      return result(200, {
        id: await watch.roomState.reopen(roomId, auth.actor, current, { eventKey, eventVersion }),
      });
    },
    async 'room.close'({ auth, current, roomId, args }) {
      const room = watch.rooms.get(roomId);
      if (!room) return result(403, { error: 'Room unavailable or private' });
      if (args.completeEvent !== undefined && typeof args.completeEvent !== 'boolean')
        return result(400, { error: 'Choose whether to mark tonight’s event complete' });
      if (args.eventKey !== undefined && (typeof args.eventKey !== 'string' || !UUID.test(args.eventKey)))
        return result(400, { error: 'Choose a watch night' });
      if (
        args.eventVersion !== undefined &&
        (typeof args.eventVersion !== 'string' || !/^[0-9a-f]{64}$/.test(args.eventVersion))
      )
        return result(400, { error: 'Refresh the watch night' });
      return result(
        200,
        await watch.roomState.closeRoom(roomId, auth.actor, authorityEpoch(args.epoch), current, {
          completeEvent: args.completeEvent === true,
          eventKey: args.eventKey,
          eventVersion: args.eventVersion,
        }),
      );
    },
    async 'room.people'({ auth, current, roomId, args }) {
      if (!throttle('room-people:' + auth.actor.userId, 120)) return result(429, { error: 'Too many searches' });
      const check = async () => {
        await savedRoom(roomId, auth, current);
        const room = watch.roomState.store.get(roomId);
        if (!hub.isAdmin(auth.actor) && !RoomPolicy.allowed(room, auth.actor.userId, 'addHosts'))
          throw Object.assign(new Error('Add hosts permission required'), { status: 403 });
        return room;
      };
      const room = await check();
      const members = [...(watch.rooms.get(room.id)?.viewers.values() || [])]
        .filter(v => !v.watchSocket || v.watchSocket.readyState === 1)
        .map(v => v.userId);
      const found = await hub.directory.search(String(args.q || ''), {
        members,
        hosts: room.hosts,
        creatorId: room.creatorId,
        allHosts: room.permissions.allHosts,
        pending: watch.roomState.store.pendingHosts(room.id),
      });
      const latest = await check();
      if (latest.revision !== room.revision) return result(409, { error: 'Room changed; search again' });
      return result(200, found);
    },
    'room.sync': ({ context, roomId, args }) =>
      inRoom(context, roomId, (auth, room) => {
        if (!hub.authorize(auth.actor, room, 'roomSettings').ok)
          return result(403, { error: 'Room sync is available to people who can change room settings' });
        if (!throttle('room-sync:' + auth.actor.userId, 60))
          return result(429, { error: 'Wait a moment before refreshing room sync' });
        const minutes = [1, 5, 15].includes(args.minutes) ? args.minutes : 5;
        return result(200, roomSyncHistory(room, watch.clock.now(), minutes, watch.journal(room)));
      }),
    async 'room.settings'({ auth, current, roomId }) {
      await savedRoom(roomId, auth, current);
      if (!(await current())) return result(403, { error: 'Room access changed' });
      return result(200, watch.roomState.summary(roomId, auth.actor));
    },
    async 'room.settings.edit'({ auth, current, roomId, args }) {
      if (!throttle('room-settings:' + auth.actor.userId, 60)) return result(429, { error: 'Too many room changes' });
      return result(200, await watch.roomState.edit(roomId, auth.actor, args.revision, args.change, current));
    },
    async 'room.events'({ auth, current, roomId }) {
      if (!watch.events) return result(404, { error: 'Events are unavailable' });
      await savedRoom(roomId, auth, current);
      const value = await watch.events.summary(roomId, auth.actor);
      if (!(await current())) return result(403, { error: 'Room access changed' });
      return result(200, value);
    },
    async 'room.events.command'({ auth, current, roomId, args }) {
      if (!watch.events) return result(404, { error: 'Events are unavailable' });
      await savedRoom(roomId, auth, current);
      if (!throttle('room-publish:' + auth.actor.userId, 20))
        return result(429, { error: 'Too many event changes. Try again shortly.' });
      if (Engine.command(args.action)?.service !== 'event') return result(400, { error: 'Unsupported event action' });
      return result(
        200,
        await hub.dispatch({ ...auth.actor, watchCurrent: current }, { roomId, action: args.action, args }),
      );
    },
    async 'room.share'({ auth, current, roomId }) {
      if (!watch.publications) return result(404, { error: 'Sharing is unavailable' });
      await savedRoom(roomId, auth, current);
      const value = await watch.publications.summary(roomId, auth.actor);
      await savedRoom(roomId, auth, current);
      if (!(await current())) return result(403, { error: 'Room access changed' });
      return result(200, { ...value, ...invitePresentation(value.invite.url) });
    },
    async 'room.share.command'({ auth, current, roomId, args }) {
      if (!watch.publications) return result(404, { error: 'Sharing is unavailable' });
      await savedRoom(roomId, auth, current);
      if (!throttle('room-publish:' + auth.actor.userId, 20))
        return result(429, { error: 'Too many publication requests. Try again shortly.' });
      if (!['publish', 'unpublish'].includes(Engine.command(args.action)?.service))
        return result(400, { error: 'Unsupported sharing action' });
      return result(
        200,
        await hub.dispatch(
          { ...auth.actor, watchCurrent: current },
          {
            roomId,
            action: args.action,
            args: args.guildId || args.channelId ? { guildId: args.guildId, channelId: args.channelId } : {},
          },
        ),
      );
    },
    'room.direct': ({ context, roomId, args }) =>
      inRoom(context, roomId, async (auth, room, current) => {
        const viewer = await ownViewer(room, auth, args.viewerId);
        if (!viewer || !context.controlSocket || viewer.watchSocket !== context.controlSocket)
          return result(403, { error: 'Join the room first.' });
        if (!throttle('direct:' + auth.actor.userId, 180)) return result(429, { error: 'Too many requests' });
        return result(
          200,
          await require('./room/direct').request(
            watch,
            room,
            viewer,
            context.controlSocket,
            { ...args, epoch: authorityEpoch(args.epoch) },
            current,
          ),
        );
      }),
    'room.queue': input => queued('queue', false, input),
    'room.queue.command': input => queued('queue', true, input),
    'room.history': input => queued('history', false, input),
    'room.history.command': input => queued('history', true, input),
    // The video check is for the people who run the room; it names server details like free space.
    'room.check': ({ context, roomId, args }) =>
      inRoom(context, roomId, async (auth, room) => {
        if (!hub.authorize(auth.actor, room, 'roomSettings').ok)
          return result(403, { error: 'Only hosts can see the video check' });
        if (!fromProvider(room.media))
          return result(200, {
            items: [],
            level: 'info',
            applicable: false,
            status: 'not-applicable',
            checking: false,
            title: room.media?.title,
          });
        if (args.refresh) {
          if (!throttle('video-check:' + auth.actor.userId, 6))
            return result(429, { error: 'Wait a moment before checking again' });
          watch.mediaChecks.forget(room.media);
          watch.pipeline?.mediaFacts?.forget(room.media?.sourceKey);
        }
        return result(
          200,
          await watch.mediaChecks.report(room.media, {
            allowFileProbe: Boolean(args.refresh) || !watch.isStrictDirectPlexRoom(room),
          }),
        );
      }),
    // A tab whose direct delivery failed asks for the other one. A per-viewer transport
    // failure never converts media or changes room playback.
    'room.delivery': ({ context, roomId, args }) =>
      inRoom(context, roomId, async (auth, room) => {
        const viewer = await ownViewer(room, auth, args.viewerId);
        if (!viewer) return result(403, { error: 'Playback viewer unavailable' });
        const applied = await watch.inRoom(
          room,
          () => {
            if (
              room.viewers.get(args.viewerId) !== viewer ||
              args.mediaVersion !== room.mediaVersion ||
              args.streamVersion !== viewer.streamVersion ||
              !viewer.directDelivery ||
              viewer.directDelivery !== viewer.media
            )
              return false;
            // Fence pending readiness/observations from the old transport.
            watch.tracking.end(viewer, 'delivery-changed');
            void watch.reporting?.end(viewer, 'delivery-changed');
            viewer.directProxyVersion = room.mediaVersion;
            viewer.directDelivery = undefined;
            viewer.directFileResolved = undefined;
            watch.maybeStartLazyMediaCheck(room);
            if (viewer.media?.directHls) {
              const previous = viewer.media;
              viewer.media = undefined;
              viewer.mediaVersion = undefined;
              void watch.providers.stop(previous);
            }
            viewer.streamVersion = randomUUID();
            viewer.ready = false;
            return true;
          },
          undefined,
        );
        if (!applied) return result(409, { error: 'Playback delivery changed' });
        // The tab's stream is prepared again for the other delivery.
        void watch.prepareStream(room, auth.actor, args.viewerId);
        return result(200, { ok: true });
      }),
  };
  /**
   * `call`: one named request.
   * @param {Context} context
   * @param {string} op A key of `CALLS` (or `library.art`).
   * @param {{roomId?: string, args?: Record<string, any>}} [input]
   */
  function call(context, op, { roomId, args = {} } = {}) {
    const spec = op === 'library.art' ? {} : Object.hasOwn(CALLS, op) ? CALLS[op] : undefined;
    if (!spec) return Promise.resolve(result(404, { error: 'Unknown request' }));
    if (
      spec.write &&
      Buffer.byteLength(JSON.stringify(args)) > (op === 'room.direct' && args.action === 'file.signal' ? 34000 : 4096)
    )
      return Promise.resolve(result(400, { error: 'Invalid command data' }));
    if (spec.room && !UUID.test(roomId || '')) return Promise.resolve(result(404, { error: 'Room unavailable' }));
    // The room's own calls sign in through inRoom.
    if (op === 'room.direct' || op === 'room.check' || op === 'room.delivery' || op === 'room.sync')
      return calls[op]({ context, roomId, args });
    return asked(context, { write: !!spec.write }, (auth, current) => {
      return calls[op]({ context, auth, current, roomId, args });
    });
  }
  return { call, join, leave, command, ready, observe, lanes, lobby };
}
module.exports = { watchOperations, roomContinue };
