// @ts-check
'use strict';

const { UUID } = require('../../core');
const RoomPolicy = require('../../room-policy');
const { clientAddress } = require('../../client-address');
const { classifyUploadUrl, checkWebUrlPolicy } = require('../../sources/uploads/web-policy');

function uploadIntakeRoutes({
  config,
  watch,
  hub,
  registry,
  authorized,
  allowedOrigin,
  body,
  json,
  throttle,
  uploadQueue,
}) {
  const isGuest = actor => !actor?.userId || Boolean(actor.guestRoomId || registry?.isGuest?.(actor.userId));

  const isStrictHost = (room, actor) => {
    if (!room || !actor || isGuest(actor)) return false;
    if (hub.isAdmin(actor)) return true;
    return RoomPolicy.role(room, actor.userId) !== 'viewer';
  };

  function findManagedUploads() {
    return (watch.providers?.list || []).find(provider => provider.kind === 'uploads');
  }

  function findYouTube() {
    return (watch.providers?.list || []).find(provider => provider.kind === 'youtube');
  }

  async function resolveRoom(roomId, actor) {
    if (!roomId || !UUID.test(roomId)) return null;
    const room = watch.rooms.get(roomId);
    if (!room || room.closed) return null;
    if (!(await watch.canView(room, actor))) return null;
    return room;
  }

  async function buildIntake(actor, room) {
    const guest = isGuest(actor);
    await hub.refreshAdmin(actor);
    const tier = guest ? 'members' : hub.serverTier(actor);
    const managed = findManagedUploads();
    const yt = findYouTube();
    const roomFiles = Boolean(
      !guest &&
      room &&
      (managed ? managed.roomUploads?.canUpload?.(tier) : config.uploads?.enabled && isStrictHost(room, actor)),
    );
    const libraryFiles = Boolean(
      !guest && (watch.providers?.list || []).some(provider => provider?.uploads?.canUploadAny?.(tier)),
    );
    const webLinks = managed?.webIngest
      ? managed.webIngest.availability(actor, tier, room?.roomId || null)
      : {
          enabled: false,
          available: false,
          canFetch: false,
          canFetchRoom: false,
          canFetchSaved: false,
          maxItemBytes: 0,
          maxDurationMinutes: 0,
          unavailableReason: 'Web link fetching requires a configured Uploads source.',
        };
    const youtube = yt
      ? {
          configured: true,
          serverId: 'youtube',
          name: yt.label || 'YouTube',
          delivery: yt.root?.delivery || 'auto',
        }
      : {
          configured: false,
          serverId: null,
          name: 'YouTube',
          delivery: null,
        };
    const jobs = !guest && managed?.webIngest ? managed.webIngest.jobsForUser(actor.userId) : [];
    const activeUploads = [];
    if (room && !guest) {
      for (const job of watch.providers.roomUploads.inProgress.values()) {
        if (job.userId !== actor.userId) continue;
        if (job.roomId !== room.roomId && !job.libraryId) continue;
        activeUploads.push({ uploadId: job.id, queueEntryId: uploadQueue.liveEntryId(job, room.roomId) || null });
      }
      for (const job of jobs) {
        const active = managed.webIngest.inProgress.get(job.jobId);
        if (active) job.queueEntryId = uploadQueue.liveEntryId(active, room.roomId);
      }
    }
    return {
      managed: Boolean(managed),
      sourceId: managed?.id || null,
      serverId: managed ? 'uploads:' + managed.id : null,
      name: managed?.label || 'Uploads',
      tier,
      isGuest: guest,
      files: {
        enabled: Boolean(managed ? managed.sourceConfig?.files?.enabled : config.uploads?.enabled || libraryFiles),
        room: roomFiles,
        library: libraryFiles,
      },
      room: {
        enabled: Boolean(managed ? managed.sourceConfig?.room?.enabled : config.uploads?.enabled),
        expireHours: managed?.sourceConfig?.room?.expireHours ?? config.uploads?.expireHours ?? 24,
      },
      library: {
        enabled: Boolean(managed ? managed.sourceConfig?.library?.enabled : libraryFiles),
      },
      webLinks,
      youtube,
      jobs,
      activeUploads,
    };
  }

  async function route(req, res, url) {
    if (!url.pathname.startsWith('/api/watch/uploads/')) return false;

    try {
      // GET /api/watch/uploads/intake?roomId=<optional>
      if (req.method === 'GET' && url.pathname === '/api/watch/uploads/intake') {
        const auth = await authorized(req, false);
        if (!auth) {
          json(res, 401, { error: 'Sign in required' });
          return true;
        }
        const room = await resolveRoom(url.searchParams.get('roomId'), auth.actor);
        json(res, 200, await buildIntake(auth.actor, room));
        return true;
      }

      // POST /api/watch/uploads/classify
      if (req.method === 'POST' && url.pathname === '/api/watch/uploads/classify') {
        if (!allowedOrigin(req)) {
          json(res, 403, { error: 'Forbidden origin' });
          return true;
        }
        const auth = await authorized(req, true);
        if (!auth) {
          json(res, 401, { error: 'Sign in required' });
          return true;
        }
        const data = await body(req);
        const room = await resolveRoom(data.roomId, auth.actor);
        const classified = classifyUploadUrl(data.url);
        const intake = await buildIntake(auth.actor, room);

        if (classified.kind === 'youtube') {
          json(res, 200, {
            kind: 'youtube',
            valid: Boolean(classified.valid && intake.youtube.configured),
            parsed: classified.valid ? classified.parsed : undefined,
            error: !classified.valid
              ? classified.error
              : !intake.youtube.configured
                ? 'No YouTube source is configured on this server.'
                : undefined,
            youtube: intake.youtube,
            canQueue: Boolean(room && hub.authorize(auth.actor, room, 'addQueue').ok),
            canSuggest: Boolean(room && hub.authorize(auth.actor, room, 'suggestMedia').ok),
          });
          return true;
        }
        if (classified.kind === 'web') {
          const managed = findManagedUploads();
          const policy = checkWebUrlPolicy(classified.url, {
            allowedUrls: managed?.sourceConfig?.webLinks?.allowedUrls,
            blockedUrls: managed?.sourceConfig?.webLinks?.blockedUrls,
          });
          if (!policy.allowed) {
            json(res, 200, {
              kind: 'web',
              valid: false,
              displayDomain: classified.displayDomain,
              code: policy.code,
              error: policy.error,
              canFetch: false,
              canFetchRoom: false,
              canFetchSaved: false,
              unavailableReason: policy.error,
            });
            return true;
          }
          json(res, 200, {
            kind: 'web',
            valid: true,
            displayDomain: classified.displayDomain,
            canFetch: intake.webLinks.canFetch,
            canFetchRoom: intake.webLinks.canFetchRoom,
            canFetchSaved: intake.webLinks.canFetchSaved,
            unavailableReason: intake.webLinks.unavailableReason,
          });
          return true;
        }
        json(res, 200, { kind: 'invalid', valid: false, error: classified.error });
        return true;
      }

      // POST /api/watch/uploads/web/start
      if (req.method === 'POST' && url.pathname === '/api/watch/uploads/web/start') {
        if (!allowedOrigin(req)) {
          json(res, 403, { error: 'Forbidden origin' });
          return true;
        }
        if (!throttle('web-upload-start:' + (clientAddress(req, config) || 'local'), 20)) {
          json(res, 429, { error: 'Too many link fetch attempts; wait a moment and try again.' });
          return true;
        }
        const auth = await authorized(req, true);
        if (!auth) {
          json(res, 401, { error: 'Sign in required' });
          return true;
        }
        if (isGuest(auth.actor)) {
          json(res, 403, { error: 'Guests cannot fetch web links.' });
          return true;
        }
        const managed = findManagedUploads();
        if (!managed?.webIngest) {
          json(res, 404, { error: 'Managed Uploads source is not configured on this server.' });
          return true;
        }
        const data = await body(req);
        const scope = data.scope === 'room' ? 'room' : data.scope === 'saved' ? 'saved' : '';
        if (!scope) {
          json(res, 400, { error: 'Select whether to keep this video in the room or save to Uploads.' });
          return true;
        }
        const roomId = typeof data.roomId === 'string' ? data.roomId : '';
        let room = null;
        let epoch;
        if (scope === 'room' || data.addToQueue === true) {
          room = await resolveRoom(roomId, auth.actor);
          if (!room) {
            json(res, 409, { error: 'The selected room is unavailable.' });
            return true;
          }
          epoch = room.epoch;
        }

        await hub.refreshAdmin(auth.actor);
        const tier = hub.serverTier(auth.actor);

        const verifyAuth = async () => {
          const fresh = await authorized(req, true);
          if (!fresh || fresh.actor.userId !== auth.actor.userId || isGuest(fresh.actor)) return false;
          await hub.refreshAdmin(fresh.actor);
          if (!managed.webIngest.canFetch(hub.serverTier(fresh.actor), scope, fresh.actor)) return false;
          if (scope === 'room') {
            if (watch.rooms.get(roomId) !== room || room.closed || room.epoch !== epoch) return false;
            if (!(await watch.canView(room, fresh.actor))) return false;
          }
          return true;
        };

        const create = () =>
          managed.webIngest.startJob({
            actor: auth.actor,
            tier,
            url: data.url,
            scope,
            roomId: scope === 'room' ? roomId : null,
            title: data.title,
            verifyAuth,
          });

        const started =
          data.addToQueue === true
            ? await uploadQueue.start(
                req,
                auth.actor,
                { ...data, scope },
                {
                  roomId,
                  serverId: await managed.identity(),
                  store: managed.webIngest,
                  create,
                  cancel: id => managed.webIngest.cancelOrDismiss(id, auth.actor),
                },
              )
            : await create();

        json(res, 202, { job: started });
        return true;
      }

      // POST /api/watch/uploads/web/:jobId/queue
      const queueMatch = /^\/api\/watch\/uploads\/web\/([a-f0-9]{24})\/queue$/.exec(url.pathname);
      if (req.method === 'POST' && queueMatch) {
        if (!allowedOrigin(req)) {
          json(res, 403, { error: 'Forbidden origin' });
          return true;
        }
        const auth = await authorized(req, true);
        if (!auth) {
          json(res, 401, { error: 'Sign in required' });
          return true;
        }
        const managed = findManagedUploads();
        if (!managed?.webIngest) {
          json(res, 404, { error: 'Web upload job not found.' });
          return true;
        }
        const data = await body(req);
        const roomId = typeof data.roomId === 'string' ? data.roomId : '';
        const room = await resolveRoom(roomId, auth.actor);
        if (!room) {
          json(res, 409, { error: 'The selected room is unavailable.' });
          return true;
        }
        const queued = await uploadQueue.attach(req, auth.actor, {
          roomId,
          serverId: await managed.identity(),
          uploadId: queueMatch[1],
          store: managed.webIngest,
          initialState: 'fetching',
        });
        json(res, 200, queued);
        return true;
      }

      // DELETE /api/watch/uploads/web/:jobId
      const delMatch = /^\/api\/watch\/uploads\/web\/([a-f0-9]{24})$/.exec(url.pathname);
      if (req.method === 'DELETE' && delMatch) {
        if (!allowedOrigin(req)) {
          json(res, 403, { error: 'Forbidden origin' });
          return true;
        }
        const auth = await authorized(req, true);
        if (!auth) {
          json(res, 401, { error: 'Sign in required' });
          return true;
        }
        const managed = findManagedUploads();
        if (!managed?.webIngest) {
          json(res, 404, { error: 'Web upload job not found.' });
          return true;
        }
        const outcome = await managed.webIngest.cancelOrDismiss(delMatch[1], auth.actor, (rId, actor) =>
          isStrictHost(watch.rooms.get(rId), actor),
        );
        json(res, 200, outcome);
        return true;
      }

      return false;
    } catch (error) {
      if (error instanceof SyntaxError) {
        json(res, 400, { error: 'Invalid JSON request body.' });
        return true;
      }
      const exposed = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600;
      json(res, exposed ? error.status : 500, { error: (exposed && error.message) || 'Upload intake failed.' });
      return true;
    }
  }

  return { route };
}

module.exports = { uploadIntakeRoutes };
