'use strict';

const { createHash } = require('node:crypto');
const { UUID } = require('../../core');
const { uploadFailure: failure } = require('../../upload-session');

function uploadQueueIntake({ watch, hub, authorized }) {
  const starts = new Map();
  let nextSweep = 0;

  async function accept(req, actor, roomId, started, job, serverId) {
    const room = watch.rooms.get(roomId);
    if (!room || !job) throw failure('The selected room is unavailable.', 409);
    const epoch = room.epoch;
    const current = async () => {
      const fresh = await authorized(req, true);
      return (
        fresh?.actor.userId === actor.userId &&
        watch.rooms.get(roomId) === room &&
        !room.closed &&
        room.epoch === epoch &&
        !job.canceled
      );
    };
    const pending = { room, id: started.uploadId, initialState: started.initialUploadState || 'uploading' };
    const result = await hub.dispatch(
      { ...actor, watchCurrent: current, watchPendingUpload: pending },
      {
        roomId,
        action: 'queue.add',
        args: {
          item: {
            serverId,
            mediaId: pending.id,
            title: started.title,
            type: 'movie',
            duration: started.duration || 1,
          },
        },
      },
    );
    if (result.status !== 'applied' || !result.added?.id)
      throw failure(result.message || 'Unable to add an entry to this room.', result.httpStatus || 403);
    const binding = { room, epoch, entryId: result.added.id };
    job.queueServerId = serverId;
    job.queueEntryId = binding.entryId;
    job.queueRoomId = roomId;
    let lastUpdate = Date.now();
    let terminal = false;
    job.publishQueue = async (state, details) => {
      if (terminal || ((state === 'uploading' || state === 'fetching') && Date.now() - lastUpdate < 750)) return;
      lastUpdate = Date.now();
      if (state === 'ready' || state === 'failed') terminal = true;
      if (state === 'ready' && !hub.authorize(actor, room, 'queue.add').ok) state = 'failed';
      await watch.uploadQueueUpdate(binding, state, details);
    };
    if (job.canceled) await job.publishQueue('failed');
    return { ...started, queueEntryId: binding.entryId };
  }

  async function start(req, actor, data, { roomId, serverId, store, create, cancel }) {
    if (!roomId) return create();
    if (!UUID.test(roomId) || !UUID.test(data.requestId || ''))
      throw failure('Select a room and supply an upload request ID.');
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [key, receipt] of starts) if (receipt.until <= now) starts.delete(key);
      nextSweep = now + 30_000;
    }
    const key = JSON.stringify([actor.userId, data.requestId]);
    const urlHash = data.url ? createHash('sha256').update(String(data.url)).digest('hex') : '';
    const fingerprint = JSON.stringify([
      serverId,
      roomId,
      data.fileName,
      data.title,
      data.sizeBytes,
      data.scope || '',
      urlHash,
    ]);
    const prior = starts.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw failure('The upload request was already used.', 409);
      const reply = await prior.result;
      if (!store.inProgress.has(reply.uploadId)) throw failure('The upload request has already finished.', 409);
      return reply;
    }
    if (starts.size >= 4096) throw failure('Too many upload requests. Try again shortly.', 503);
    const result = (async () => {
      const started = await create();
      try {
        return await accept(req, actor, roomId, started, store.inProgress.get(started.uploadId), serverId);
      } catch (error) {
        await cancel(started.uploadId).catch(() => {});
        throw error;
      }
    })();
    starts.set(key, { until: now + 24 * 3600_000, fingerprint, result });
    try {
      return await result;
    } catch (error) {
      starts.delete(key);
      throw error;
    }
  }
  async function attach(req, actor, { roomId, serverId, uploadId, store, initialState = 'uploading' }) {
    if (!UUID.test(roomId || '')) throw failure('Select a room to queue this upload.');
    const job = store?.inProgress?.get(uploadId);
    if (!job || job.canceled) throw failure('Upload session not found.', 404);
    if (job.userId !== actor.userId) throw failure('Only the uploader can queue this upload.', 403);
    if (job.queueEntryId && job.queueRoomId === roomId) {
      return { uploadId, queueEntryId: job.queueEntryId, alreadyQueued: true };
    }
    const state = job.playable ? 'arriving' : initialState;
    const duration = Number(job.liveEntry?.duration) || Number(job.info?.duration) || 1;
    return accept(
      req,
      actor,
      roomId,
      { uploadId, title: job.title, initialUploadState: state, duration },
      job,
      serverId,
    );
  }

  return { start, attach };
}

module.exports = { uploadQueueIntake };
