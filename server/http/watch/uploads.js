// @ts-check
'use strict';
const { UUID } = require('../../core');
const RoomPolicy = require('../../room-policy');
const { clientAddress } = require('../../client-address');
const { roomUploadServer } = require('../../room-uploads');
const { isUploadFingerprint } = require('../../../shared/upload-index.mjs');

/**
 * HTTP endpoints for chunked room file uploads:
 *   GET    /api/watch/rooms/:roomId/uploads
 *   POST   /api/watch/rooms/:roomId/uploads/check
 *   POST   /api/watch/rooms/:roomId/uploads/start
 *   PUT    /api/watch/rooms/:roomId/uploads/:uploadId/chunk?offset=<n>
 *   POST   /api/watch/rooms/:roomId/uploads/:uploadId/complete
 *   DELETE /api/watch/rooms/:roomId/uploads/:uploadId (partial only)
 *   DELETE /api/watch/rooms/:roomId/uploads/:uploadId/remove (confirmed removal)
 */
function roomUploadRoutes({
  config,
  watch,
  hub,
  registry,
  roomUploads,
  authorized,
  allowedOrigin,
  body,
  json,
  throttle,
  uploadQueue,
}) {
  function isStrictHost(room, actor) {
    if (!room || !actor) return false;
    if (actor.guestRoomId || registry?.isGuest?.(actor.userId)) return false;
    if (hub.isAdmin(actor)) return true;
    return RoomPolicy.role(room, actor.userId) !== 'viewer';
  }

  function canIntake(room, actor) {
    if (!actor?.userId) return false;
    if (roomUploads.managed) {
      if (actor.guestRoomId || registry?.isGuest?.(actor.userId)) return false;
      return roomUploads.canUpload(hub.serverTier(actor));
    }
    return isStrictHost(room, actor);
  }

  async function requireRoom(req, res, roomId, write, intake = false) {
    if (!roomUploads?.enabled) {
      json(res, 404, { error: 'Room file uploads are disabled on this server.' });
      return null;
    }
    if (write && !allowedOrigin(req)) {
      json(res, 403, { error: 'Forbidden origin' });
      return null;
    }
    const auth = await authorized(req, write);
    if (!auth) {
      json(res, 401, { error: 'Sign in required' });
      return null;
    }
    const room = watch.rooms.get(roomId);
    if (!room || !(await watch.canView(room, auth.actor))) {
      json(res, 403, { error: 'Room unavailable or private' });
      return null;
    }
    await hub.refreshAdmin(auth.actor);
    if ((!roomUploads.managed && !isStrictHost(room, auth.actor)) || (intake && !canIntake(room, auth.actor))) {
      json(res, 403, {
        error: roomUploads.managed
          ? 'Your account cannot upload a file to this room.'
          : 'Only room hosts can upload files to this room.',
      });
      return null;
    }
    if (watch.rooms.get(roomId) !== room || room.closed) {
      json(res, 409, { error: 'The room closed or changed.' });
      return null;
    }
    return { auth, room, epoch: room.epoch };
  }

  async function checkJobEpoch(res, ctx, roomId, uploadId) {
    const job = roomUploads.managed && roomUploads.inProgress.get(uploadId);
    if (!job || job.roomId !== roomId || job.userId !== ctx.auth.actor.userId || job.roomEpoch === ctx.epoch)
      return true;
    await roomUploads.cancelOrRemove(roomId, uploadId);
    json(res, 409, { error: 'The room changed while the upload was running.' });
    return false;
  }

  async function route(req, res, url) {
    const match =
      /^\/api\/watch\/rooms\/([a-f0-9-]{36})\/uploads(?:\/(start|check)|\/([a-f0-9]{24})(?:\/(chunk|complete|promote|queue|remove))?)?$/.exec(
        url.pathname,
      );
    if (!match) return false;
    const [, roomId, startToken, uploadId, action] = match;
    if (!UUID.test(roomId)) {
      json(res, 404, { error: 'Room not found' });
      return true;
    }

    try {
      // GET /api/watch/rooms/:roomId/uploads
      if (req.method === 'GET' && !startToken && !uploadId) {
        const ctx = await requireRoom(req, res, roomId, false);
        if (!ctx) return true;
        const listed = roomUploads.list(roomId);
        if (roomUploads.managed) {
          const actor = ctx.auth.actor;
          const host = isStrictHost(ctx.room, actor);
          const canSave =
            !actor.guestRoomId && !registry?.isGuest?.(actor.userId) && roomUploads.canPromote(hub.serverTier(actor));
          for (const item of listed.uploads) {
            const owner = roomUploads.entries.get(item.id)?.uploadedBy ?? roomUploads.inProgress.get(item.id)?.userId;
            const own = owner === actor.userId;
            item.canRemove = host || own;
            item.canPromote = item.state === 'ready' && canSave && (host || own);
          }
        }
        json(res, 200, listed);
        return true;
      }

      // POST /api/watch/rooms/:roomId/uploads/check: whether a file is already here, before it is sent.
      if (req.method === 'POST' && startToken === 'check') {
        const ctx = await requireRoom(req, res, roomId, true, true);
        if (!ctx) return true;
        const data = await body(req);
        if (!Number.isSafeInteger(data.sizeBytes) || !isUploadFingerprint(data.fingerprint)) {
          json(res, 400, { error: 'The file could not be identified.' });
          return true;
        }
        json(res, 200, {
          duplicate: (await roomUploads.duplicateOf(roomId, data.sizeBytes, data.fingerprint)) || null,
        });
        return true;
      }

      // POST /api/watch/rooms/:roomId/uploads/start
      if (req.method === 'POST' && startToken === 'start') {
        if (!throttle('room-upload-start:' + (clientAddress(req, config) || 'local'), 30)) {
          json(res, 429, { error: 'Too many upload attempts; wait a moment and try again.' });
          return true;
        }
        const ctx = await requireRoom(req, res, roomId, true, true);
        if (!ctx) return true;
        const data = await body(req);
        const create = async () => {
          const started = await roomUploads.start(roomId, ctx.auth.actor, {
            fileName: data.fileName,
            sizeBytes: data.sizeBytes,
            title: data.title,
            fingerprint: data.fingerprint,
          });
          const job = roomUploads.managed && roomUploads.inProgress.get(started.uploadId);
          if (job) job.roomEpoch = ctx.epoch;
          return started;
        };
        const started =
          data.addToQueue === true && roomUploads.managed
            ? await uploadQueue.start(req, ctx.auth.actor, data, {
                roomId,
                serverId: roomUploads.serverId || roomUploadServer(roomId),
                store: roomUploads,
                create,
                cancel: id => roomUploads.cancelOrRemove(roomId, id),
              })
            : await create();
        if (watch.rooms.get(roomId) !== ctx.room || ctx.room.epoch !== ctx.epoch || ctx.room.closed) {
          await roomUploads.cancelOrRemove(roomId, started.uploadId).catch(() => {});
          json(res, 409, { error: 'The room closed or changed.' });
          return true;
        }
        json(res, 201, started);
        return true;
      }

      // PUT /api/watch/rooms/:roomId/uploads/:uploadId/chunk?offset=<n>
      if (req.method === 'PUT' && uploadId && action === 'chunk') {
        const ctx = await requireRoom(req, res, roomId, true, true);
        if (!ctx) return true;
        if (!(await checkJobEpoch(res, ctx, roomId, uploadId))) return true;
        const offset = Number(url.searchParams.get('offset'));
        // A chunk may take minutes on a slow uplink: it is bounded by idle time, not total time.
        req.liftBodyDeadline?.();
        req.setTimeout?.(120000);
        res.setTimeout?.(120000);
        const result = await roomUploads.writeChunk(roomId, uploadId, ctx.auth.actor, offset, req);
        json(res, 200, result);
        return true;
      }

      // POST /api/watch/rooms/:roomId/uploads/:uploadId/complete
      if (req.method === 'POST' && uploadId && action === 'complete') {
        const ctx = await requireRoom(req, res, roomId, true, true);
        if (!ctx) return true;
        if (!(await checkJobEpoch(res, ctx, roomId, uploadId))) return true;
        req.setTimeout?.(60000);
        res.setTimeout?.(60000);
        const completed = await roomUploads.complete(roomId, uploadId, ctx.auth.actor, {
          verifyAuth: async () => {
            const fresh = await authorized(req, true);
            if (!fresh || fresh.actor.userId !== ctx.auth.actor.userId) return false;
            await hub.refreshAdmin(fresh.actor);
            if (watch.rooms.get(roomId) !== ctx.room || !(await watch.canView(ctx.room, fresh.actor))) return false;
            return (
              watch.rooms.get(roomId) === ctx.room && ctx.room.epoch === ctx.epoch && canIntake(ctx.room, fresh.actor)
            );
          },
        });
        json(res, 200, completed);
        return true;
      }

      if (req.method === 'POST' && uploadId && action === 'promote' && roomUploads.managed) {
        const data = await body(req);
        const ctx = await requireRoom(req, res, roomId, true);
        if (!ctx) return true;
        const actor = ctx.auth.actor;
        const entry = roomUploads.entries.get(uploadId);
        if (!entry || entry.roomId !== roomId || entry.deleting) {
          json(res, 404, { error: 'Room upload unavailable.' });
          return true;
        }
        if (
          data.confirmShared !== true ||
          actor.guestRoomId ||
          registry?.isGuest?.(actor.userId) ||
          !roomUploads.canPromote(hub.serverTier(actor)) ||
          (entry.uploadedBy !== actor.userId && !isStrictHost(ctx.room, actor))
        ) {
          json(res, 403, { error: 'Saving this upload requires permission and confirmation of library sharing.' });
          return true;
        }
        json(res, 200, { item: roomUploads.promote(roomId, uploadId) });
        return true;
      }

      // POST /api/watch/rooms/:roomId/uploads/:uploadId/queue
      if (req.method === 'POST' && uploadId && action === 'queue') {
        const ctx = await requireRoom(req, res, roomId, true, true);
        if (!ctx) return true;
        if (!(await checkJobEpoch(res, ctx, roomId, uploadId))) return true;
        const queued = await uploadQueue.attach(req, ctx.auth.actor, {
          roomId,
          serverId: roomUploads.serverId || roomUploadServer(roomId),
          uploadId,
          store: roomUploads,
          initialState: 'uploading',
        });
        json(res, 200, queued);
        return true;
      }

      // DELETE /api/watch/rooms/:roomId/uploads/:uploadId
      if (req.method === 'DELETE' && uploadId && (!action || action === 'remove')) {
        const ctx = await requireRoom(req, res, roomId, true);
        if (!ctx) return true;
        if (roomUploads.managed && !isStrictHost(ctx.room, ctx.auth.actor)) {
          const owner = roomUploads.inProgress.get(uploadId)?.userId || roomUploads.entries.get(uploadId)?.uploadedBy;
          if (owner !== ctx.auth.actor.userId) {
            json(res, 403, { error: 'You cannot remove this upload.' });
            return true;
          }
        }
        const outcome = await roomUploads.cancelOrRemove(roomId, uploadId, {
          actor: ctx.auth.actor,
          remove: action === 'remove',
        });
        json(res, 200, outcome);
        return true;
      }

      json(res, 405, { error: 'Method not allowed' });
      return true;
    } catch (error) {
      const status =
        Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
          ? error.status
          : error instanceof SyntaxError
            ? 400
            : 500;
      json(res, status, {
        error: (error?.status && error.message) || 'Upload request failed.',
        ...(error?.duplicate ? { duplicate: error.duplicate } : {}),
      });
      return true;
    }
  }

  return { route, isStrictHost };
}

module.exports = { roomUploadRoutes };
