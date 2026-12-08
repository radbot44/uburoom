// @ts-check
'use strict';
const Policy = require('../../room-policy');
const { clientAddress } = require('../../client-address');
const { isUploadFingerprint } = require('../../../shared/upload-index.mjs');

/**
 * HTTP endpoints for persistent uploads into opt-in writable media libraries:
 *   GET    /api/watch/library/uploads/targets
 *   POST   /api/watch/library/uploads/check
 *   POST   /api/watch/library/uploads/start
 *   PUT    /api/watch/library/uploads/:uploadId/chunk?offset=<n>
 *   POST   /api/watch/library/uploads/:uploadId/complete
 *   DELETE /api/watch/library/uploads/:uploadId
 *   DELETE /api/watch/library/items/:serverId/:mediaId
 */
function libraryUploadRoutes({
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
  function uploadProviders() {
    return (watch.providers?.list || []).filter(provider => provider?.uploads?.enabled);
  }

  function findPartialProvider(uploadId) {
    return uploadProviders().find(provider => provider.uploads.hasPartial(uploadId));
  }

  /** @param {{serverId?: string, sourceId?: string}} selector */
  async function findProviderByServerOrSource({ serverId, sourceId }, providers = uploadProviders()) {
    for (const provider of providers) {
      if (sourceId && provider.id === sourceId) return provider;
      if (serverId) {
        const identity = await watch.providers.identityOf(provider).catch(() => undefined);
        if (identity === serverId) return provider;
      }
    }
    return undefined;
  }

  function isGuest(actor) {
    return !actor?.userId || Boolean(actor.guestRoomId || registry?.isGuest?.(actor.userId));
  }

  async function requireMember(req, res, write, { allowGuestRead = false } = {}) {
    if (write && !allowedOrigin(req)) {
      json(res, 403, { error: 'Forbidden origin' });
      return null;
    }
    const auth = await authorized(req, write);
    if (!auth) {
      json(res, 401, { error: 'Sign in required' });
      return null;
    }
    if (isGuest(auth.actor)) {
      if (allowGuestRead) return { auth, guest: true, tier: 'members' };
      json(res, 403, { error: 'Guests cannot upload or delete library files.' });
      return null;
    }
    await hub.refreshAdmin(auth.actor);
    const tier = hub.serverTier(auth.actor);
    return { auth, guest: false, tier };
  }

  async function route(req, res, url) {
    const uploadMatch =
      /^\/api\/watch\/library\/uploads\/(?:(targets|check|start)|([a-f0-9]{24})(?:\/(chunk|complete|queue))?)$/.exec(
        url.pathname,
      );
    const deleteItemMatch =
      req.method === 'DELETE' ? /^\/api\/watch\/library\/items\/([^/]+)\/([^/]+)$/.exec(url.pathname) : null;

    if (!uploadMatch && !deleteItemMatch) return false;

    try {
      // DELETE /api/watch/library/items/:serverId/:mediaId
      if (deleteItemMatch) {
        const ctx = await requireMember(req, res, true);
        if (!ctx) return true;
        let serverId, mediaId;
        try {
          serverId = decodeURIComponent(deleteItemMatch[1]);
          mediaId = decodeURIComponent(deleteItemMatch[2]);
        } catch {
          json(res, 400, { error: 'Invalid media identifier.' });
          return true;
        }
        const provider = await findProviderByServerOrSource(
          { serverId },
          (watch.providers?.list || []).filter(provider => provider.uploads?.deleteItem),
        );
        if (!provider?.uploads?.deleteItem) {
          json(res, 403, { error: 'Only files uploaded through uburoom can be deleted here.' });
          return true;
        }
        const outcome = await provider.uploads.deleteItem(mediaId, ctx.auth.actor, ctx.tier);
        json(res, 200, outcome);
        return true;
      }

      const [, tokenAction, uploadId, chunkAction] = uploadMatch;

      // GET /api/watch/library/uploads/targets
      if (req.method === 'GET' && tokenAction === 'targets') {
        const ctx = await requireMember(req, res, false, { allowGuestRead: true });
        if (!ctx) return true;
        if (ctx.guest) {
          json(res, 200, { targets: [] });
          return true;
        }
        const targets = [];
        for (const provider of uploadProviders()) {
          const list = await provider.uploads.targetsForActor(ctx.tier);
          for (const item of list) {
            targets.push({
              ...item,
              ...(provider.label ? { sourceName: provider.label } : {}),
            });
          }
        }
        json(res, 200, { targets });
        return true;
      }

      // POST /api/watch/library/uploads/check: whether a file is already saved, before it is sent.
      if (req.method === 'POST' && tokenAction === 'check') {
        const ctx = await requireMember(req, res, true);
        if (!ctx) return true;
        const data = await body(req);
        const provider = await findProviderByServerOrSource({
          serverId: typeof data.serverId === 'string' ? data.serverId : undefined,
          sourceId: typeof data.sourceId === 'string' ? data.sourceId : undefined,
        });
        if (!provider?.uploads?.canUpload?.(ctx.tier)) {
          json(res, 404, { error: 'Uploads are not enabled for that library.' });
          return true;
        }
        if (!Number.isSafeInteger(data.sizeBytes) || !isUploadFingerprint(data.fingerprint)) {
          json(res, 400, { error: 'The file could not be identified.' });
          return true;
        }
        const duplicate = await provider.uploads.duplicateOf?.(
          String(data.libraryId || ''),
          data.sizeBytes,
          data.fingerprint,
        );
        json(res, 200, { duplicate: duplicate || null });
        return true;
      }

      // POST /api/watch/library/uploads/start
      if (req.method === 'POST' && tokenAction === 'start') {
        if (!throttle('library-upload-start:' + (clientAddress(req, config) || 'local'), 30)) {
          json(res, 429, { error: 'Too many upload attempts; wait a moment and try again.' });
          return true;
        }
        const ctx = await requireMember(req, res, true);
        if (!ctx) return true;
        const data = await body(req);
        const provider = await findProviderByServerOrSource({
          serverId: typeof data.serverId === 'string' ? data.serverId : undefined,
          sourceId: typeof data.sourceId === 'string' ? data.sourceId : undefined,
        });
        if (!provider?.uploads) {
          json(res, 404, { error: 'Uploads are not enabled for that library.' });
          return true;
        }
        const create = () =>
          provider.uploads.start(String(data.libraryId || ''), ctx.auth.actor, ctx.tier, {
            fileName: data.fileName,
            sizeBytes: data.sizeBytes,
            title: data.title,
            fingerprint: data.fingerprint,
          });
        const started =
          provider.uploads.managed && data.addToQueue === true
            ? await uploadQueue.start(req, ctx.auth.actor, data, {
                roomId: data.roomId,
                serverId: await provider.identity(),
                store: provider.uploads,
                create,
                cancel: id => provider.uploads.cancel(id, ctx.auth.actor),
              })
            : await create();
        json(res, 201, started);
        return true;
      }

      // PUT /api/watch/library/uploads/:uploadId/chunk?offset=<n>
      if (req.method === 'PUT' && uploadId && chunkAction === 'chunk') {
        const ctx = await requireMember(req, res, true);
        if (!ctx) return true;
        const provider = findPartialProvider(uploadId);
        if (!provider) {
          json(res, 404, { error: 'Upload session not found.' });
          return true;
        }
        if (provider.uploads.canUpload && !provider.uploads.canUpload(ctx.tier)) {
          json(res, 403, { error: 'Upload permission changed.' });
          return true;
        }
        const offset = Number(url.searchParams.get('offset'));
        // A chunk may take minutes on a slow uplink: it is bounded by idle time, not total time.
        req.liftBodyDeadline?.();
        req.setTimeout?.(120000);
        res.setTimeout?.(120000);
        const result = await provider.uploads.writeChunk(uploadId, ctx.auth.actor, offset, req);
        json(res, 200, result);
        return true;
      }

      // POST /api/watch/library/uploads/:uploadId/queue
      if (req.method === 'POST' && uploadId && chunkAction === 'queue') {
        const ctx = await requireMember(req, res, true);
        if (!ctx) return true;
        const provider = findPartialProvider(uploadId);
        if (!provider?.uploads?.managed) {
          json(res, 404, { error: 'Upload session not found.' });
          return true;
        }
        const data = await body(req);
        const queued = await uploadQueue.attach(req, ctx.auth.actor, {
          roomId: typeof data.roomId === 'string' ? data.roomId : '',
          serverId: await provider.identity(),
          uploadId,
          store: provider.uploads,
          initialState: 'uploading',
        });
        json(res, 200, queued);
        return true;
      }

      // POST /api/watch/library/uploads/:uploadId/complete
      if (req.method === 'POST' && uploadId && chunkAction === 'complete') {
        const ctx = await requireMember(req, res, true);
        if (!ctx) return true;
        const provider = findPartialProvider(uploadId);
        if (!provider) {
          json(res, 404, { error: 'Upload session not found.' });
          return true;
        }
        const partial = provider.uploads.inProgress.get(uploadId);
        const targetLibrary = partial ? provider.uploads.writableLibrary(partial.libraryId) : undefined;
        req.setTimeout?.(60000);
        res.setTimeout?.(60000);
        const completed = await provider.uploads.complete(uploadId, ctx.auth.actor, {
          verifyAuth: async () => {
            const fresh = await authorized(req, true);
            if (!fresh || fresh.actor.userId !== ctx.auth.actor.userId || isGuest(fresh.actor)) return false;
            await hub.refreshAdmin(fresh.actor);
            if (!targetLibrary) return false;
            return Policy.tierAtLeast(hub.serverTier(fresh.actor), targetLibrary.upload.allow);
          },
        });
        json(res, 200, completed);
        return true;
      }

      // DELETE /api/watch/library/uploads/:uploadId
      if (req.method === 'DELETE' && uploadId && !chunkAction) {
        const ctx = await requireMember(req, res, true);
        if (!ctx) return true;
        const provider = findPartialProvider(uploadId);
        if (!provider) {
          json(res, 404, { error: 'Upload session not found.' });
          return true;
        }
        const outcome = await provider.uploads.cancel(uploadId, ctx.auth.actor);
        json(res, 200, outcome);
        return true;
      }

      json(res, 405, { error: 'Method not allowed' });
      return true;
    } catch (error) {
      if (error instanceof SyntaxError) {
        json(res, 400, { error: 'Invalid JSON request body.' });
        return true;
      }
      const exposed = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600;
      json(res, exposed ? error.status : 500, {
        error: (exposed && error.message) || 'Upload request failed.',
        ...(exposed && error.duplicate ? { duplicate: error.duplicate } : {}),
      });
      return true;
    }
  }

  return { route };
}

module.exports = { libraryUploadRoutes };
