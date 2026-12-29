'use strict';
const { clientAddress } = require('../../client-address');
const { currentSignal, runOperation, waitFor } = require('../../operation');
const { landingRoom } = require('../../../shared/landing.mjs');

/** What the watch page is given before it opens a connection: public configuration and its first reads. */
function pageBootstrap({
  config,
  watch,
  hub,
  registry,
  entryPolicy,
  diagnosticLog,
  rawLogin,
  login,
  webActor,
  operations,
}) {
  const publicConfig = () => ({
    watchVersion: 19,
    keepDiagnostics: diagnosticLog ? config.diagnostics.keepDays : 0,
    unifiedAccounts: true,
    accountDemo: !!config.demo,
    watchUrl: config.publicUrl,
    clientId: config.clientId,
    discordRichPresence: config.discordRichPresence !== false,
    demo: !!config.demo,
    // Every media source by name and type, and whether it is available; never an address or credential.
    sources: watch.providers.summary(),
    // Plex sign-in is offered for entry only when an access rule admits Plex accounts.
    plexSignIn: !!entryPolicy?.public()?.plex,
    // Linking a Plex account (for personal watch-state sync) needs some Plex source to sync with.
    plexLink: (watch.providers.list || []).some(provider => provider.memberIdentity === 'plex'),
    testVideo: !!watch.demoMedia,
    access: entryPolicy?.public(),
    guests: !!hub.guestsEnabled(),
    ubuplayer: config.ubuplayer !== false && config.transcoding?.ubuplayer !== false,
    localFormats:
      config.transcoding && (!config.transcoding.uburoom || config.transcoding.policy === 'disabled')
        ? []
        : config.transcoding?.formats || ['av1'],
    outputs: config.transcoding?.policy === 'disabled' ? [] : config.transcoding?.outputs,
    // uburoom can keep a picture and convert only its sound itself (server/remux.js).
    copyVideo:
      config.transcoding?.policy !== 'disabled' && !!(watch.pipeline?.av1?.ffmpeg && watch.pipeline.av1.ffprobe),
    roomUploads: config.uploads?.enabled
      ? {
          enabled: true,
          maxFileBytes: config.uploads.maxFileBytes,
          maxTotalBytes: config.uploads.maxTotalBytes,
          chunkBytes: 8 * 1024 * 1024,
          expireHours: config.uploads.expireHours,
        }
      : { enabled: false },
    downloads: config.downloads?.enabled
      ? {
          enabled: true,
          allowOriginal: !!config.downloads.allowOriginal,
          allowConverted: !!config.downloads.converted,
        }
      : { enabled: false, allowOriginal: false, allowConverted: false },
  });
  async function admissionStatus(req, cachedRaw = rawLogin, cachedLogin = login) {
    const identity = await cachedRaw(req);
    return {
      identity: !!identity,
      activityOnly: !config.accessPolicy.publicWeb && !identity?.activity,
      admitted: !!identity && !!(await cachedLogin(req)),
      csrf: identity?.csrf,
      pendingIdentity: identity
        ? { name: identity.name, csrf: identity.csrf, account: registry.summary(identity.userId) }
        : undefined,
    };
  }
  // Only the lobby needs a catalog for its first paint. Give both reads one
  // budget, including the sections. A source may ignore cancellation, so also
  // stop waiting for it and never let late results mutate the page.
  async function lobbyCatalog(ctx, initial) {
    const client = currentSignal();
    const deadline = AbortSignal.timeout(80);
    const signal = client ? AbortSignal.any([client, deadline]) : deadline;
    const read = op =>
      waitFor(
        runOperation(signal, () => operations.call({ ...ctx, signal }, op)),
        signal,
      ).catch(() => undefined);
    const [library, shelves] = await Promise.all([read('library.browse'), read('library.shelves')]);
    if (library?.status === 200) {
      initial.library = library;
      if (shelves?.status === 200) initial.shelves = shelves.value;
    }
  }
  async function bootstrap(req) {
    const initial = { config: publicConfig() };
    const reqUrl = new URL(req.url, config.publicUrl);
    const query = reqUrl.searchParams;
    if (query.has('frame_id') || (config.demo && ['host', 'guest', 'guest2'].includes(query.get('demo'))))
      return initial;
    if (/^\/join\/([^/]+)$/.test(reqUrl.pathname)) initial.inviteCode = true;
    const rawPromise = rawLogin(req);
    const loginPromise = login(req);
    const cachedRaw = () => rawPromise;
    const cachedLogin = () => loginPromise;
    try {
      const ctx = {
        headers: req.headers,
        remoteAddress: clientAddress(req, config),
        cachedLogin: () => loginPromise,
      };
      initial.me = await operations.call(ctx, 'me');
      if (initial.me.status === 200) {
        const [rooms, events] = await Promise.all([
          operations.call(ctx, 'rooms.list'),
          operations.call(ctx, 'events.list'),
        ]);
        initial.rooms = rooms;
        if (events?.status === 200) initial.events = events;
        initial.admission = {
          identity: true,
          activityOnly: false,
          admitted: true,
          csrf: initial.me.value.csrf,
        };
      } else {
        initial.admission = await admissionStatus(req, cachedRaw, cachedLogin);
      }
      const roomMatch = /^\/room\/([a-z0-9-]+)$/i.exec(reqUrl.pathname);
      const requested = roomMatch ? roomMatch[1] : reqUrl.searchParams.get('room');
      let refused = false;
      if (initial.me.status === 200 && requested) {
        const identity = await cachedLogin(req);
        const actor = identity && webActor(identity);
        let record;
        let roomId, roomSlug, roomName;
        try {
          const room = watch.roomState.store.getBySlug(requested);
          record = room;
          roomId = room.id;
          roomSlug = room.slug;
          roomName = room.name;
        } catch {
          const activeRoom = [...watch.rooms.values()].find(r => r.previousSlugs?.has(requested.toLowerCase()));
          if (activeRoom) {
            roomId = activeRoom.roomId;
            roomSlug = activeRoom.slug;
            roomName = activeRoom.name;
          }
        }
        if (!roomId && watch.rooms) {
          const activeRoom = [...watch.rooms.values()].find(r => r?.slug === requested || r?.roomId === requested);
          if (activeRoom) {
            roomId = activeRoom.roomId;
            roomSlug = activeRoom.slug;
            roomName = activeRoom.name;
          }
        }
        const active = watch.rooms?.get(roomId);
        refused = !!roomId;
        if (roomId && actor && hub.authorize(actor, active || record, 'room.view').ok) {
          refused = false;
          initial.targetRoom = { id: roomId, slug: roomSlug, name: roomName };
          if (active?.media?.title) {
            initial.targetRoom.media = {
              title: active.media.title,
              subtitle: active.media.subtitle || (active.media.year ? String(active.media.year) : ''),
            };
          } else {
            const listed =
              initial.rooms?.status === 200 && Array.isArray(initial.rooms.value?.rooms)
                ? initial.rooms.value.rooms.find(r => r.id === roomId || r.slug === roomSlug)
                : undefined;
            if (listed?.title && listed.title !== 'No video selected') {
              initial.targetRoom.media = { title: listed.title, subtitle: listed.subtitle || '' };
            }
          }
        }
      }
      // The first screen is decided here, so the page never shows one and then swaps to another. A room
      // this person can't see is left to the page, which can show its waiting screen. The Activity signs
      // in after this page loads, an invite has its own page and a room's guest only has that room.
      if (
        initial.me.status === 200 &&
        initial.rooms?.status === 200 &&
        !initial.targetRoom &&
        !refused &&
        !initial.inviteCode &&
        !initial.me.value.guestRoomId &&
        !reqUrl.searchParams.has('frame_id')
      ) {
        const home = landingRoom(initial.rooms.value.rooms);
        if (home) {
          const media = home.title && home.title !== 'No video selected' ? { title: home.title } : undefined;
          initial.targetRoom = { id: home.id, slug: home.slug, name: home.name, ...(media ? { media } : {}) };
        } else {
          initial.lobby = true;
          await lobbyCatalog(ctx, initial);
        }
      }
    } catch {
      initial.me = { status: 503, value: { error: 'Sign-in temporarily unavailable. Try again.' } };
    }
    return initial;
  }
  return { publicConfig, admissionStatus, bootstrap };
}
module.exports = { pageBootstrap };
