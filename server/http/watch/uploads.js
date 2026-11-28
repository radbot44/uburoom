// @ts-check
'use strict';
const { UUID } = require('../../core');
const RoomPolicy = require('../../room-policy');
const { clientAddress } = require('../../client-address');

/**
 * Host-only HTTP endpoints for chunked room file uploads:
 *   GET    /api/watch/rooms/:roomId/uploads
 *   POST   /api/watch/rooms/:roomId/uploads/start
 *   PUT    /api/watch/rooms/:roomId/uploads/:uploadId/chunk?offset=<n>
 *   POST   /api/watch/rooms/:roomId/uploads/:uploadId/complete
 *   DELETE /api/watch/rooms/:roomId/uploads/:uploadId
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
}) {
  function isStrictHost(room, actor) {
    if (!room || !actor) return false;
    if (actor.guestRoomId || registry?.isGuest?.(actor.userId)) return false;
    if (hub.isAdmin(actor)) return true;
    return RoomPolicy.role(room, actor.userId) !== 'viewer';
  }

  async function requireHost(req, res, roomId, write) {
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
    if (!isStrictHost(room, auth.actor)) {
      json(res, 403, { error: 'Only room hosts can upload files to this room.' });
      return null;
    }
    return { auth, room };
  }

  async function route(req, res, url) {
    const match =
      /^\/api\/watch\/rooms\/([a-f0-9-]{36})\/uploads(?:\/(start)|\/([a-f0-9]{24})(?:\/(chunk|complete))?)?$/.exec(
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
        const ctx = await requireHost(req, res, roomId, false);
        if (!ctx) return true;
        json(res, 200, roomUploads.list(roomId));
        return true;
      }

      // POST /api/watch/rooms/:roomId/uploads/start
      if (req.method === 'POST' && startToken === 'start') {
        if (!throttle('room-upload-start:' + (clientAddress(req, config) || 'local'), 30)) {
          json(res, 429, { error: 'Too many upload attempts; wait a moment and try again.' });
          return true;
        }
        const ctx = await requireHost(req, res, roomId, true);
        if (!ctx) return true;
        const data = await body(req);
        const started = await roomUploads.start(roomId, ctx.auth.actor, {
          fileName: data.fileName,
          sizeBytes: data.sizeBytes,
          title: data.title,
        });
        json(res, 201, started);
        return true;
      }

      // PUT /api/watch/rooms/:roomId/uploads/:uploadId/chunk?offset=<n>
      if (req.method === 'PUT' && uploadId && action === 'chunk') {
        const ctx = await requireHost(req, res, roomId, true);
        if (!ctx) return true;
        const offset = Number(url.searchParams.get('offset'));
        req.setTimeout?.(120000);
        res.setTimeout?.(120000);
        const result = await roomUploads.writeChunk(roomId, uploadId, ctx.auth.actor, offset, req);
        json(res, 200, result);
        return true;
      }

      // POST /api/watch/rooms/:roomId/uploads/:uploadId/complete
      if (req.method === 'POST' && uploadId && action === 'complete') {
        const ctx = await requireHost(req, res, roomId, true);
        if (!ctx) return true;
        req.setTimeout?.(60000);
        res.setTimeout?.(60000);
        const completed = await roomUploads.complete(roomId, uploadId, ctx.auth.actor);
        // Re-check host standing after awaited ffprobe verification.
        const stillRoom = watch.rooms.get(roomId);
        if (!stillRoom || !isStrictHost(stillRoom, ctx.auth.actor)) {
          await roomUploads.cancelOrRemove(roomId, completed.item.id).catch(() => {});
          json(res, 403, { error: 'Host access changed while verifying the upload.' });
          return true;
        }
        json(res, 200, completed);
        return true;
      }

      // DELETE /api/watch/rooms/:roomId/uploads/:uploadId
      if (req.method === 'DELETE' && uploadId && !action) {
        const ctx = await requireHost(req, res, roomId, true);
        if (!ctx) return true;
        const outcome = await roomUploads.cancelOrRemove(roomId, uploadId);
        json(res, 200, outcome);
        return true;
      }

      json(res, 405, { error: 'Method not allowed' });
      return true;
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 400;
      json(res, status, { error: error?.message || 'Upload request failed.' });
      return true;
    }
  }

  return { route, isStrictHost };
}

module.exports = { roomUploadRoutes };
