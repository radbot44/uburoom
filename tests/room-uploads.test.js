'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { WebSocket } = require('ws');
const { createApp } = require('../server/app');
const { RoomUploads, roomUploadServer } = require('../server/room-uploads');
const { validateSources } = require('../server/sources');
const { findBundledTool, findOnPath, findSiblingTool } = require('../server/media-tools');
const { token } = require('../server/sources/folders/library-index');
const { PROTOCOL_VERSION, serverMessageError } = require('../shared/wire-protocol.mjs');
const { uploadFingerprint } = require('../shared/upload-index.mjs');
const { hello } = require('./helpers/wire-paths');

const certFile = path.join(__dirname, '../certs/server-cert.pem');
const keyFile = path.join(__dirname, '../certs/server-key.pem');

let cachedSampleDir;
let cachedSamplePath;
function sampleMp4Bytes() {
  if (!cachedSamplePath) {
    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    if (!ffmpeg) throw new Error('ffmpeg is required for room-uploads tests');
    cachedSampleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-uploads-sample-'));
    cachedSamplePath = path.join(cachedSampleDir, 'sample.mp4');
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x180:rate=24:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        '-movflags',
        '+faststart',
        cachedSamplePath,
      ],
      { windowsHide: true },
    );
  }
  return fs.readFileSync(cachedSamplePath);
}
test.after(() => {
  if (cachedSampleDir) fs.rmSync(cachedSampleDir, { recursive: true, force: true });
});

// The same video with a different trailing free box: another file to duplicate detection, same length.
function uniqueSampleBytes() {
  const box = Buffer.alloc(16);
  box.writeUInt32BE(16, 0);
  box.write('free', 4, 'ascii');
  randomBytes(8).copy(box, 8);
  return Buffer.concat([sampleMp4Bytes(), box]);
}

function writeSampleMp4(dir, name = 'sample.mp4') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, uniqueSampleBytes());
  return file;
}

async function createFixture(t, { uploads = {}, uploadsNow, managed } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-uploads-test-'));
  const uploadDir = path.join(tmpDir, 'room-uploads');
  const cert = fs.readFileSync(certFile);
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  const config = {
    cert,
    key: fs.readFileSync(keyFile),
    publicUrl: 'https://localhost:6768',
    ownerId: 'demo-host',
    guildId: 'guild',
    channels: ['commands'],
    demo: true,
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    ...(managed
      ? {
          sources: validateSources(
            [
              {
                id: 'uploads',
                type: 'uploads',
                ...managed,
              },
            ],
            { base: tmpDir, platform: process.platform, dataDirectory: tmpDir },
          ),
        }
      : {}),
    uploads: {
      enabled: true,
      maxFileBytes: 10 * 1024 * 1024,
      maxTotalBytes: 20 * 1024 * 1024,
      expireHours: 24,
      directory: uploadDir,
      ...uploads,
    },
  };
  const app = createApp(config, { uploadsNow });
  app.access.connect({ isMember: () => true, refresh: async () => true, options: () => ({ available: true }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  config.publicUrl = 'https://localhost:' + app.server.address().port;
  t.after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function httpRequest(method, urlPath, { headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        config.publicUrl + urlPath,
        {
          method,
          ca: cert,
          headers: { Origin: config.publicUrl, ...headers },
        },
        res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            let json;
            try {
              json = JSON.parse(buffer.toString('utf8'));
            } catch {}
            resolve({ status: res.statusCode, headers: res.headers, body: buffer, json });
          });
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.end(body);
      else req.end();
    });
  }

  async function login(persona) {
    const res = await httpRequest('POST', '/api/watch/demo-login', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ persona }),
    });
    assert.equal(res.status, 200, `demo-login(${persona}) failed: ${JSON.stringify(res.json)}`);
    return res.json;
  }

  function authHeaders(identity, extra = {}) {
    return {
      Authorization: 'Bearer ' + identity.token,
      ...(identity.csrf ? { 'X-CSRF-Token': identity.csrf } : {}),
      ...extra,
    };
  }

  async function connectWs(identity) {
    const ws = new WebSocket(config.publicUrl.replace('https:', 'wss:') + '/watch-socket', {
      ca: cert,
      origin: config.publicUrl,
    });
    const waiting = new Map();
    const states = [];
    let seq = 0;
    ws.on('message', raw => {
      const msg = JSON.parse(raw);
      assert.equal(serverMessageError(msg), undefined);
      if (msg.type === 'room' || msg.type === 'viewer') states.push(msg);
      if (msg.type === 'ack' || (msg.type === 'error' && msg.id !== undefined)) {
        const cb = waiting.get(msg.id);
        if (cb) {
          waiting.delete(msg.id);
          cb(msg);
        }
      }
    });
    await once(ws, 'open');
    const first = once(ws, 'message');
    ws.send(JSON.stringify(hello({ token: identity.token, csrf: identity.csrf })));
    const welcome = JSON.parse((await first)[0]);
    assert.equal(welcome.type, 'welcome');
    assert.equal(welcome.protocol, PROTOCOL_VERSION);
    t.after(() => ws.close());
    return {
      ws,
      states,
      call(op, payload = {}) {
        return new Promise(resolve => {
          const id = ++seq;
          waiting.set(id, resolve);
          ws.send(JSON.stringify({ type: 'call', id, op, ...payload }));
        });
      },
      command(roomId, action, args = {}, extra = {}) {
        return new Promise(resolve => {
          const id = ++seq;
          waiting.set(id, resolve);
          ws.send(
            JSON.stringify({
              type: 'command',
              id,
              roomId,
              expiresAt: Date.now() + 2500,
              ...extra,
              command: { action, args },
            }),
          );
        });
      },
      join(roomId, viewerId) {
        return new Promise(resolve => {
          const id = ++seq;
          waiting.set(id, resolve);
          ws.send(JSON.stringify({ type: 'join', id, roomId, viewerId, preferences: {} }));
        });
      },
    };
  }

  async function uploadWholeFile(roomId, identity, filePath, fileName = path.basename(filePath), chunkSize = 65536) {
    const bytes = fs.readFileSync(filePath);
    const start = await httpRequest('POST', `/api/watch/rooms/${encodeURIComponent(roomId)}/uploads/start`, {
      headers: authHeaders(identity, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fileName, sizeBytes: bytes.length }),
    });
    assert.equal(start.status, 201, `start failed: ${JSON.stringify(start.json)}`);
    const { uploadId } = start.json;
    let offset = 0;
    while (offset < bytes.length) {
      const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
      const put = await httpRequest(
        'PUT',
        `/api/watch/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`,
        {
          headers: authHeaders(identity, { 'Content-Type': 'application/octet-stream' }),
          body: slice,
        },
      );
      assert.equal(put.status, 200, `chunk failed: ${JSON.stringify(put.json)}`);
      offset = put.json.receivedBytes;
    }
    const complete = await httpRequest(
      'POST',
      `/api/watch/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(uploadId)}/complete`,
      {
        headers: authHeaders(identity, { 'Content-Type': 'application/json' }),
        body: '{}',
      },
    );
    return { start, complete };
  }

  return { app, config, tmpDir, uploadDir, httpRequest, login, authHeaders, connectWs, uploadWholeFile };
}

test('managed room uploads are tier-gated, room-scoped and promoted without changing media identity or quota', async t => {
  const fx = await createFixture(t, { managed: { files: { allow: 'members' }, library: { allow: 'admins' } } });
  const host = await fx.login('host');
  const member = await fx.login('guest2');
  const client = await fx.connectWs(host);
  async function newRoom(name, connection = client) {
    const added = await connection.call('rooms.create', { args: { name, visibility: 'public' } });
    assert.equal(added.type, 'ack');
    const joined = await connection.join(added.value.id, randomUUID());
    assert.equal(joined.type, 'ack');
    return added.value.id;
  }
  const room = await newRoom('Private media fixture');
  const media = writeSampleMp4(fx.tmpDir, 'managed-room.mp4');
  const { complete } = await fx.uploadWholeFile(room, member, media);
  assert.equal(complete.status, 200, JSON.stringify(complete.json));
  const { id, serverId } = complete.json.item;
  const read = async roomId =>
    client.call('library.browse', {
      args: { server: serverId, section: 'saved', ...(roomId ? { room: roomId } : {}) },
    });
  assert.deepEqual((await read()).value.items, []);
  assert.equal((await read(room)).value.items[0]?.uploadScope, 'room');
  const other = await newRoom('Other room fixture', await fx.connectWs(member));
  assert.deepEqual((await read(other)).value.items, []);

  const promote = (actor, confirmShared) =>
    fx.httpRequest('POST', `/api/watch/rooms/${room}/uploads/${id}/promote`, {
      headers: fx.authHeaders(actor, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ confirmShared }),
    });
  assert.equal((await promote(member, true)).status, 403);
  assert.equal((await promote(host, false)).status, 403);
  const quota = fx.app.roomUploads.usedBytes();
  const promoted = await promote(host, true);
  assert.equal(promoted.status, 200, JSON.stringify(promoted.json));
  assert.equal(promoted.json.item.id, id);
  assert.equal(promoted.json.item.serverId, serverId);
  assert.equal(promoted.json.item.uploadedByName, complete.json.item.uploadedByName);
  assert.equal(fx.app.roomUploads.usedBytes(), quota);
  await fx.app.watch.remove(room, false);
  assert.equal((await read()).value.items[0]?.id, id);
});

for (const managed of [undefined, {}]) {
  test(`direct files stay scoped and switch to a ${managed ? 'managed' : 'room-only'} upload in place`, async t => {
    const fx = await createFixture(t, { managed });
    const host = await fx.login('host');
    const ws = await fx.connectWs(host);
    const other = await fx.connectWs(host);
    const {
      value: { id: roomId },
    } = await ws.call('rooms.create', { args: { name: 'Direct', visibility: 'public' } });
    const viewerId = randomUUID();
    const joined = await ws.join(roomId, viewerId);
    const { epoch, peerRoom } = joined.value.room.state;
    const self = peerRoom.viewers.find(peer => peer.peerId === peerRoom.you.peerId);
    assert.ok(joined.value.room.state.participants.some(person => person.id === self.personId));
    const { originKey } = await require('../shared/direct-integrity.mjs').createOriginSigner();
    const args = {
      viewerId,
      epoch,
      peerId: peerRoom.you.peerId,
      expiresAt: Date.now() + 5000,
      action: 'file.add',
      title: 'Movie',
      size: sampleMp4Bytes().length,
      duration: 2,
      originKey,
    };
    assert.equal((await other.call('room.direct', { roomId, args })).status, 403);
    const added = await ws.call('room.direct', { roomId, args });
    assert.equal(added.type, 'ack', JSON.stringify(added));
    const room = fx.app.watch.rooms.get(roomId);
    assert.equal(room.media.id, added.value.fileId);
    assert.equal(room.media.kind, 'peer');
    assert.equal(await fx.app.watch.providers.find('peer:' + roomId, { roomId: randomUUID() }), undefined);
    const stopped = await ws.call('room.direct', {
      roomId,
      args: { ...args, epoch: room.epoch, action: 'file.stop', shareId: added.value.shareId },
    });
    assert.equal(stopped.type, 'ack');
    const reclaimed = await ws.call('room.direct', {
      roomId,
      args: {
        ...args,
        epoch: room.epoch,
        action: 'file.share',
        fileId: added.value.fileId,
        shareId: added.value.shareId,
      },
    });
    assert.equal(reclaimed.status, 409, 'a reconnect cannot recreate a revoked grant');
    const { complete } = await fx.uploadWholeFile(roomId, host, cachedSamplePath);
    assert.equal(complete.status, 200);
    const queue = fx.app.watch.roomState.queue;
    const entryId = queue.current(roomId).id;
    const attached = await ws.call('room.direct', {
      roomId,
      args: {
        ...args,
        epoch: room.epoch,
        expiresAt: Date.now() + 5000,
        action: 'file.uploaded',
        entryId,
        fileId: added.value.fileId,
        mediaId: complete.json.item.id,
      },
    });
    assert.equal(attached.type, 'ack', JSON.stringify(attached));
    assert.equal(queue.current(roomId).id, entryId);
    assert.equal(room.media.id, complete.json.item.id);
    assert.equal(queue.lastHistory(roomId), null);

    const later = await ws.call('room.direct', {
      roomId,
      args: { ...args, ownCopies: true, epoch: room.epoch, expiresAt: Date.now() + 5000 },
    });
    assert.equal(later.type, 'ack', JSON.stringify(later));
    const pending = queue.pending(roomId)[0];
    assert.equal(pending.mediaId, later.value.fileId);
    const replaced = await ws.call('room.direct', {
      roomId,
      args: {
        ...args,
        epoch: room.epoch,
        expiresAt: Date.now() + 5000,
        action: 'file.uploaded',
        entryId: pending.id,
        fileId: later.value.fileId,
        mediaId: complete.json.item.id,
      },
    });
    assert.equal(replaced.type, 'ack', JSON.stringify(replaced));
    assert.equal(queue.pending(roomId)[0].id, pending.id);
    assert.equal(queue.pending(roomId)[0].mediaId, complete.json.item.id);
    assert.equal(queue.current(roomId).id, entryId);
  });
}

for (const outcome of ['ready', 'failed', 'skipped']) {
  test(`managed queue waits for the accepted upload and handles ${outcome} in place`, async t => {
    const fx = await createFixture(t, { managed: {} });
    fx.app.watch.autoplayDelayMs = 40;
    const host = await fx.login('host');
    const ws = await fx.connectWs(host);
    const created = await ws.call('rooms.create', { args: { name: 'Pending upload lineup', visibility: 'public' } });
    const roomId = created.value.id;
    const viewerId = randomUUID();
    const joined = await ws.join(roomId, viewerId);
    const room = fx.app.watch.rooms.get(roomId);
    const command = (action, args = {}) =>
      ws.command(roomId, action, args, { epoch: fx.app.watch.viewEpoch(room), viewerId });
    assert.equal(joined.type, 'ack');
    assert.equal((await command('media.autoplay.set', { enabled: true })).type, 'ack');
    const mediaPath = writeSampleMp4(fx.tmpDir, 'queued-fixture.mp4');
    const clipA = (await fx.uploadWholeFile(roomId, host, mediaPath, 'First clip.mp4')).complete.json.item;
    const played = await ws.call('room.queue.command', {
      roomId,
      args: { action: 'playNow', item: { ...clipA, type: 'movie' } },
    });
    assert.equal(played.type, 'ack', JSON.stringify(played));
    assert.equal(room.media?.id, clipA.id);
    const media = fs.readFileSync(mediaPath);
    const mediaB = uniqueSampleBytes();
    const mediaC = uniqueSampleBytes();
    const base = `/api/watch/rooms/${roomId}/uploads`;
    const post = (suffix, data) =>
      fx.httpRequest('POST', base + suffix, {
        headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(data),
      });
    const start = (fileName, requestId) =>
      post('/start', { fileName, sizeBytes: media.length, addToQueue: true, requestId });
    const put = (job, bytes) =>
      fx.httpRequest('PUT', `${base}/${job.uploadId}/chunk?offset=0`, {
        headers: fx.authHeaders(host, { 'Content-Type': 'application/octet-stream' }),
        body: bytes,
      });
    const requestId = randomUUID();
    const b = await start('Second clip.mp4', requestId);
    assert.equal(b.status, 201, JSON.stringify(b.json));
    assert.deepEqual((await start('Second clip.mp4', requestId)).json, b.json);
    const c = await start('Third clip.mp4', randomUUID());
    assert.equal(c.status, 201, JSON.stringify(c.json));
    assert.equal((await put(c.json, mediaC)).status, 200);
    assert.equal((await post('/' + c.json.uploadId + '/complete', {})).status, 200);
    const queue = fx.app.watch.roomState.queue;
    assert.deepEqual(
      queue.pending(roomId).map(row => [row.id, row.uploadState || 'ready']),
      [
        [b.json.queueEntryId, 'uploading'],
        [c.json.queueEntryId, 'ready'],
      ],
    );
    assert.equal(room.media.id, clipA.id);
    const finish = () => fx.app.watch.finishQueueMedia(room, { mediaVersion: room.mediaVersion, epoch: room.epoch });
    await finish();
    assert.equal(room.media, undefined);
    assert.equal(room.autoplayCountdown, undefined);
    assert.notEqual(room.uploadWaitIntent, undefined);
    if (outcome === 'skipped') assert.equal((await command('media.next')).type, 'ack');
    assert.equal((await put(b.json, outcome === 'failed' ? Buffer.alloc(media.length) : mediaB)).status, 200);
    const completedB = await post('/' + b.json.uploadId + '/complete', {});
    assert.equal(completedB.status, outcome === 'failed' ? 422 : 200, JSON.stringify(completedB.json));
    async function expectPlaying(id) {
      const deadline = Date.now() + 8000;
      while (room.media?.id !== id) {
        assert.ok(Date.now() < deadline, 'autoplay did not reach the expected upload');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    if (outcome === 'ready') {
      await expectPlaying(b.json.uploadId);
      assert.equal(queue.current(roomId).id, b.json.queueEntryId);
      await finish();
    } else {
      const ended = queue.getEntry(b.json.queueEntryId);
      assert.equal(ended.state, 'history');
      assert.equal(outcome === 'failed' ? ended.uploadState : ended.outcome, outcome);
    }
    await expectPlaying(c.json.uploadId);
    assert.equal(queue.current(roomId).id, c.json.queueEntryId);
  });
}

test('room uploads enforce host-only access, limits, verification, cancel cleanup, playback, and cross-room isolation', async t => {
  const fx = await createFixture(t, {
    uploads: {
      enabled: true,
      maxFileBytes: 2 * 1024 * 1024,
      maxTotalBytes: 3 * 1024 * 1024,
      expireHours: 24,
    },
  });
  const mp4 = writeSampleMp4(fx.tmpDir, 'clip.mp4');
  const mp4Bytes = fs.readFileSync(mp4);

  const host = await fx.login('host');
  const viewer = await fx.login('guest');
  const hostWs = await fx.connectWs(host);
  const viewerWs = await fx.connectWs(viewer);

  // Create Room A (host) with permissive viewer permissions to prove uploads still require strict host role.
  const roomARes = await hostWs.call('rooms.create', {
    args: {
      name: 'Room A',
      visibility: 'public',
      permissions: {
        viewer: { playPause: true, seek: true, addQueue: true, chooseMedia: true, editQueue: true },
      },
    },
  });
  assert.equal(roomARes.type, 'ack', `create Room A failed: ${JSON.stringify(roomARes)}`);
  const roomA = roomARes.value.id;

  // Create Room B (second account is creator/host of Room B).
  const roomBRes = await viewerWs.call('rooms.create', { args: { name: 'Room B', visibility: 'public' } });
  assert.equal(roomBRes.type, 'ack', `create Room B failed: ${JSON.stringify(roomBRes)}`);
  const roomB = roomBRes.value.id;

  const hostJoined = await hostWs.join(roomA, randomUUID());
  const viewerJoined = await viewerWs.join(roomA, randomUUID());
  assert.equal(hostJoined.type, 'ack', `host join failed: ${JSON.stringify(hostJoined)}`);
  assert.equal(viewerJoined.type, 'ack', `viewer join failed: ${JSON.stringify(viewerJoined)}`);
  assert.equal(hostJoined.value?.room?.state?.canUploadFiles, true);
  assert.equal(viewerJoined.value?.room?.state?.canUploadFiles, false);

  // Plain viewer in Room A is refused (403) even with addQueue/chooseMedia permissions.
  const viewerList = await fx.httpRequest('GET', `/api/watch/rooms/${roomA}/uploads`, {
    headers: fx.authHeaders(viewer),
  });
  assert.equal(viewerList.status, 403);
  const viewerStart = await fx.httpRequest('POST', `/api/watch/rooms/${roomA}/uploads/start`, {
    headers: fx.authHeaders(viewer, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileName: 'clip.mp4', sizeBytes: mp4Bytes.length }),
  });
  assert.equal(viewerStart.status, 403);

  // File size limit (413) and unsupported extension (415) enforced server-side.
  const tooBig = await fx.httpRequest('POST', `/api/watch/rooms/${roomA}/uploads/start`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileName: 'huge.mp4', sizeBytes: 3 * 1024 * 1024 }),
  });
  assert.equal(tooBig.status, 413);

  const badExt = await fx.httpRequest('POST', `/api/watch/rooms/${roomA}/uploads/start`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileName: 'notes.txt', sizeBytes: 1024 }),
  });
  assert.equal(badExt.status, 415);

  // Cancel cleans up partial .part file and frees quota; partial upload cannot be queued.
  const cancelStart = await fx.httpRequest('POST', `/api/watch/rooms/${roomA}/uploads/start`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileName: 'cancelled.mp4', sizeBytes: 1500000 }),
  });
  assert.equal(cancelStart.status, 201);
  const cancelId = cancelStart.json.uploadId;
  const partPath = path.join(fx.uploadDir, cancelId + '.part');
  const partialChunk = await fx.httpRequest('PUT', `/api/watch/rooms/${roomA}/uploads/${cancelId}/chunk?offset=0`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/octet-stream' }),
    body: Buffer.alloc(65536, 0x41),
  });
  assert.equal(partialChunk.status, 200);
  assert.equal(fs.existsSync(partPath), true, 'partial file exists while uploading');

  // Partial file is NOT queueable before completion/verification.
  const queuePartial = await hostWs.call('room.queue.command', {
    roomId: roomA,
    args: {
      action: 'add',
      expectedRevision: 0,
      item: { id: cancelId, mediaId: cancelId, serverId: roomUploadServer(roomA), type: 'movie', title: 'cancelled' },
    },
  });
  assert.equal(queuePartial.type, 'error', 'partial upload must not be queueable');

  // Quota check includes active partial reservation (1.5 MB reserved + 1.9 MB > 3 MB total -> 507).
  const overQuota = await fx.httpRequest('POST', `/api/watch/rooms/${roomA}/uploads/start`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileName: 'quota.mp4', sizeBytes: 1900000 }),
  });
  assert.equal(overQuota.status, 507);

  // Cancel deletes .part and frees quota.
  const cancelled = await fx.httpRequest('DELETE', `/api/watch/rooms/${roomA}/uploads/${cancelId}`, {
    headers: fx.authHeaders(host),
  });
  assert.equal(cancelled.status, 200);
  assert.equal(fs.existsSync(partPath), false, 'cancel must delete .part file');

  const afterCancelList = await fx.httpRequest('GET', `/api/watch/rooms/${roomA}/uploads`, {
    headers: fx.authHeaders(host),
  });
  assert.equal(afterCancelList.status, 200);
  assert.equal(afterCancelList.json.limits.usedBytes, 0);

  // Corrupt non-video file is rejected by ffprobe on /complete and cleaned up.
  const corruptStart = await fx.httpRequest('POST', `/api/watch/rooms/${roomA}/uploads/start`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileName: 'fake.mp4', sizeBytes: 2048 }),
  });
  assert.equal(corruptStart.status, 201);
  const corruptId = corruptStart.json.uploadId;
  await fx.httpRequest('PUT', `/api/watch/rooms/${roomA}/uploads/${corruptId}/chunk?offset=0`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/octet-stream' }),
    body: Buffer.alloc(2048, 0x20),
  });
  const corruptComplete = await fx.httpRequest('POST', `/api/watch/rooms/${roomA}/uploads/${corruptId}/complete`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: '{}',
  });
  assert.equal(corruptComplete.status, 422);
  assert.equal(fs.existsSync(path.join(fx.uploadDir, corruptId + '.part')), false, 'corrupt .part deleted');

  // Complete a valid synthetic MP4 upload in multiple chunks.
  const { complete } = await fx.uploadWholeFile(roomA, host, mp4, 'Synthetic Clip.mp4', 16384);
  assert.equal(complete.status, 200, `complete failed: ${JSON.stringify(complete.json)}`);
  const uploaded = complete.json.item;
  assert.equal(uploaded.title, 'Synthetic Clip');
  assert.equal(uploaded.serverId, roomUploadServer(roomA));
  assert.ok(uploaded.duration > 1.5 && uploaded.duration < 3);

  // Never appears in global library or library item lookups.
  const libItem = await hostWs.call('library.item', {
    args: { id: uploaded.id, server: uploaded.serverId, type: 'movie' },
  });
  assert.equal(libItem.type, 'error', 'global library.item must refuse room-upload serverId');

  // Cross-room isolation: Room B host cannot list, delete, queue, or load Room A's file.
  const roomBList = await fx.httpRequest('GET', `/api/watch/rooms/${roomB}/uploads`, {
    headers: fx.authHeaders(viewer),
  });
  assert.equal(roomBList.status, 200);
  assert.deepEqual(roomBList.json.uploads, []);

  const roomBDelete = await fx.httpRequest('DELETE', `/api/watch/rooms/${roomB}/uploads/${uploaded.id}`, {
    headers: fx.authHeaders(viewer),
  });
  assert.equal(roomBDelete.status, 404);

  const roomBViewerId = randomUUID();
  const roomBJoined = await viewerWs.join(roomB, roomBViewerId);
  const crossQueue = await viewerWs.call('room.queue.command', {
    roomId: roomB,
    args: {
      action: 'add',
      expectedRevision: 0,
      item: {
        id: uploaded.id,
        mediaId: uploaded.id,
        serverId: uploaded.serverId,
        type: 'movie',
        title: uploaded.title,
      },
    },
  });
  assert.equal(crossQueue.type, 'error', 'Room B must be refused queueing Room A upload');
  assert.equal(crossQueue.status, 403);

  const crossLoad = await viewerWs.command(
    roomB,
    'media.load',
    {
      mediaId: uploaded.id,
      serverId: uploaded.serverId,
    },
    { epoch: roomBJoined.value.room.state.epoch, viewerId: roomBViewerId },
  );
  assert.ok(
    crossLoad.type === 'error' || (crossLoad.type === 'ack' && crossLoad.value?.status !== 'applied'),
    `Room B must be refused loading Room A upload, got: ${JSON.stringify(crossLoad)}`,
  );
  assert.equal(fx.app.watch.rooms.get(roomB).media, null, 'Room B must not load Room A upload');

  // Host plays the verified file in Room A via room.queue.command playNow.
  const playRes = await hostWs.call('room.queue.command', {
    roomId: roomA,
    args: {
      action: 'playNow',
      expectedRevision: 0,
      item: {
        id: uploaded.id,
        mediaId: uploaded.id,
        serverId: uploaded.serverId,
        type: 'movie',
        title: uploaded.title,
        duration: uploaded.duration,
      },
    },
  });
  assert.equal(playRes.type, 'ack', `playNow failed: ${JSON.stringify(playRes)}`);

  // Viewer stream receives an authorized mediaUrl and streams valid MP4 bytes with HTTP Range support.
  await new Promise(resolve => setTimeout(resolve, 250));
  const viewerMediaState = hostWs.states.filter(m => m.type === 'viewer' && m.state?.mediaUrl).at(-1);
  assert.ok(viewerMediaState?.state?.mediaUrl, 'host viewer received authorized mediaUrl');
  const rangeRes = await fx.httpRequest('GET', viewerMediaState.state.mediaUrl, {
    headers: { Range: 'bytes=0-1023' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.body.length, 1024);
  assert.equal(rangeRes.body.subarray(4, 8).toString('ascii'), 'ftyp', 'serves real MP4 bytes');

  // Deleting the file while it plays ends it for the room as interrupted, says who deleted it
  // on the interstitial and in the activity, and removes the file.
  const storedFile = path.join(fx.uploadDir, uploaded.id + '.mp4');
  assert.equal(fs.existsSync(storedFile), true);
  const lateCancel = await fx.httpRequest('DELETE', `/api/watch/rooms/${roomA}/uploads/${uploaded.id}`, {
    headers: fx.authHeaders(host),
  });
  assert.equal(lateCancel.json.item.id, uploaded.id);
  assert.ok(fx.app.watch.rooms.get(roomA).media);
  assert.ok(fs.existsSync(storedFile));
  const delPlaying = await fx.httpRequest('DELETE', `/api/watch/rooms/${roomA}/uploads/${uploaded.id}/remove`, {
    headers: fx.authHeaders(host),
  });
  assert.equal(delPlaying.status, 200, JSON.stringify(delPlaying.json));
  const liveA = fx.app.watch.rooms.get(roomA);
  assert.equal(liveA.media, undefined, 'the room unloads the deleted video');
  assert.ok(liveA.endedVersion, 'the room shows the interstitial');
  assert.match(liveA.autoplayError, /deleted this video/);
  const summary = fx.app.watch.roomState.queue.summary(roomA);
  assert.equal(summary.current, null);
  assert.equal(summary.lastHistory?.mediaId, uploaded.id);
  assert.equal(summary.lastHistory?.outcome, 'interrupted');
  assert.equal(summary.lastHistory?.uploadState, 'interrupted', 'deleted uploads cannot be replayed');
  assert.ok(
    fx.app.watch
      .journal(roomA)
      .snapshot()
      .entries.some(entry => entry.kind === 'media.deleted'),
  );
  assert.equal(fs.existsSync(storedFile), false, 'the deleted file is gone');

  // Closing a room deletes its uploaded files on disk immediately.
  const { complete: inB } = await fx.uploadWholeFile(roomB, viewer, mp4, 'Room B Clip.mp4', 16384);
  assert.equal(inB.status, 200, `complete failed: ${JSON.stringify(inB.json)}`);
  const roomBFile = path.join(fx.uploadDir, inB.json.item.id + '.mp4');
  assert.equal(fs.existsSync(roomBFile), true);
  await fx.app.watch.remove(roomB, false);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(fs.existsSync(roomBFile), false, 'closing room deletes its uploaded files');
});

test('a repeat upload is refused, and deleting one ends it in the room whatever the uploader may do there', async t => {
  const fx = await createFixture(t, { managed: { files: { allow: 'members' }, library: { allow: 'admins' } } });
  const host = await fx.login('host');
  const member = await fx.login('guest2');
  const hostWs = await fx.connectWs(host);
  const memberWs = await fx.connectWs(member);
  // Viewers here cannot choose what plays or edit the queue.
  const created = await hostWs.call('rooms.create', {
    args: {
      name: 'Deletion fixture',
      visibility: 'public',
      permissions: { viewer: { chooseMedia: false, editQueue: false } },
    },
  });
  assert.equal(created.type, 'ack', JSON.stringify(created));
  const roomId = created.value.id;
  const hostViewer = randomUUID();
  assert.equal((await hostWs.join(roomId, hostViewer)).type, 'ack');
  assert.equal((await memberWs.join(roomId, randomUUID())).type, 'ack');
  const room = fx.app.watch.rooms.get(roomId);
  const firstFile = writeSampleMp4(fx.tmpDir, 'first.mp4');
  const first = (await fx.uploadWholeFile(roomId, member, firstFile, 'First.mp4')).complete.json.item;
  const second = (await fx.uploadWholeFile(roomId, member, writeSampleMp4(fx.tmpDir, 'second.mp4'), 'Second.mp4'))
    .complete.json.item;

  // The same file again: refused when asked, when started, and when sent without saying what it is.
  const bytes = fs.readFileSync(firstFile);
  const fingerprint = await uploadFingerprint(
    bytes.length,
    async (start, end) => bytes.subarray(start, end),
    async part => createHash('sha256').update(part).digest('hex'),
  );
  const post = (action, body) =>
    fx.httpRequest('POST', `/api/watch/rooms/${roomId}/uploads/${action}`, {
      headers: fx.authHeaders(member, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
  assert.equal((await post('check', { sizeBytes: bytes.length, fingerprint })).json.duplicate?.item?.id, first.id);
  const again = await post('start', { fileName: 'again.mp4', sizeBytes: bytes.length, fingerprint });
  assert.equal(again.status, 409);
  assert.equal(again.json.duplicate.item.id, first.id);
  const resent = await fx.uploadWholeFile(roomId, member, firstFile, 'Again.mp4');
  assert.equal(resent.complete.status, 409);
  assert.equal(resent.complete.json.duplicate.item.id, first.id);
  assert.equal((await post('check', { sizeBytes: bytes.length + 1, fingerprint })).json.duplicate, null);

  // The host plays the first with the second queued and Auto-play on.
  const autoplay = await hostWs.command(
    roomId,
    'media.autoplay.set',
    { enabled: true },
    {
      epoch: room.epoch,
      viewerId: hostViewer,
    },
  );
  assert.equal(autoplay.type, 'ack');
  const queueCommand = async (action, item) =>
    hostWs.call('room.queue.command', {
      roomId,
      args: {
        action,
        expectedRevision: fx.app.watch.roomState.queue.summary(roomId).queueRevision,
        item: { id: item.id, mediaId: item.id, serverId: item.serverId, type: 'movie', title: item.title },
      },
    });
  assert.equal((await queueCommand('playNow', first)).type, 'ack');
  assert.equal((await queueCommand('add', second)).type, 'ack');
  assert.equal(room.media?.id, first.id);

  // Its uploader deletes it: the room ends it as interrupted and counts down to the next.
  const remove = item =>
    fx.httpRequest('DELETE', `/api/watch/rooms/${roomId}/uploads/${item.id}/remove`, {
      headers: fx.authHeaders(member),
    });
  const removedFirst = await remove(first);
  assert.equal(removedFirst.status, 200, JSON.stringify(removedFirst.json));
  assert.equal(room.media, undefined);
  assert.ok(room.endedVersion, 'the room shows the interstitial');
  const queue = fx.app.watch.roomState.queue;
  assert.equal(queue.summary(roomId).lastHistory?.mediaId, first.id);
  assert.equal(queue.summary(roomId).lastHistory?.outcome, 'interrupted');
  assert.equal(room.autoplayCountdown?.nextEntryId, queue.pending(roomId)[0]?.id);

  // Deleting the next one ends the countdown and leaves the queue empty.
  assert.equal((await remove(second)).status, 200);
  assert.equal(room.autoplayCountdown, undefined);
  assert.deepEqual(queue.pending(roomId), []);
  assert.equal(
    fx.app.watch
      .journal(roomId)
      .snapshot()
      .entries.filter(entry => entry.kind === 'media.deleted').length,
    2,
  );
  const listed = await fx.httpRequest('GET', `/api/watch/rooms/${roomId}/uploads`, { headers: fx.authHeaders(host) });
  assert.deepEqual(listed.json.uploads, []);
});

test('RoomUploads reserves room capacity before opening staging files', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-upload-capacity-'));
  const store = new RoomUploads({
    config: { enabled: true, directory, maxFileBytes: 4, maxTotalBytes: 4 },
    pipeline: { av1: { ffprobe: 'fixture' } },
  });
  t.after(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const actor = { userId: randomUUID(), name: 'Uploader' };
  const first = store.start(randomUUID(), actor, { fileName: 'one.mp4', sizeBytes: 4 });
  await assert.rejects(store.start(randomUUID(), actor, { fileName: 'two.mp4', sizeBytes: 4 }), { status: 507 });
  await first;
  assert.equal(store.usedBytes(), 4);
});

function uploadStoreFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-upload-duplicate-'));
  const store = new RoomUploads({
    config: { enabled: true, directory },
    pipeline: { av1: { ffprobe: 'fixture' } },
    sharedScope: 'saved',
  });
  t.after(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  store.probe = async () => ({ duration: 1, streams: [], video: {} });
  return { store, directory, roomId: randomUUID(), alice: { userId: randomUUID() }, bob: { userId: randomUUID() } };
}

test('a verified upload prepares a native ASS default only for its own completed entry', async t => {
  const { SubtitleResourceManager } = require('../server/subtitle-resources');
  const { store, roomId, alice } = uploadStoreFixture(t);
  const subtitles = (store.pipeline.subtitleResources = new SubtitleResourceManager());
  t.after(() => subtitles.close());
  const bytes = Buffer.from('media');
  const text = Buffer.from('Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,Hello\n');
  const streams = [
    { index: 1, codec_type: 'subtitle', codec_name: 'ass' },
    { index: 3, codec_type: 'subtitle', codec_name: 'ass', disposition: { default: 1 } },
  ];
  store.probe = async () => ({ duration: 10, startTime: 0, knownStartTime: true, video: {}, streams });
  const release = Promise.withResolvers();
  const acquired = [];
  Object.assign(store.pipeline.av1, {
    ffmpeg: 'fixture',
    processGate: { active: 0, limit: 6, waiters: [] },
    async input(resolve, signal, action) {
      const source = resolve();
      const response = await source.provider.request(source.start, { signal });
      acquired.push(Buffer.from(await response.arrayBuffer()));
      return action('loopback', {});
    },
    async run(binary, args, signal, timeout, limit, diagnostic, options) {
      await release.promise;
      options.packetComplete(
        Buffer.from(
          '#tb 0: 1/1000\n#media_type 0: video\n#tb 1: 1/1000\n#media_type 1: subtitle\n#codec_id 1: ass\n' +
            '0, 0, 0, 40, 31, 0x1234abcd\n1, 1000, 1000, 4000, 31, 0x1234abcd\n0, 9960, 9960, 40, 31, 0x1234abcd\n',
        ),
      );
      options.outputComplete(text);
      return text;
    },
  });
  const { uploadId } = await store.start(roomId, alice, { fileName: 'sample.mkv', sizeBytes: bytes.length });
  await store.writeChunk(roomId, uploadId, alice, 0, bytes);
  assert.equal(subtitles.preparation, undefined);
  await store.complete(roomId, uploadId, alice, { verifyAuth: async () => true });
  const done = subtitles.preparation.done;
  const provider = store.providerForRoom(roomId).root;
  const { media } = await provider.source(uploadId, undefined, { subtitleId: 's3', subtitleMode: 'burn' });
  const playback = {
    ...media,
    start: media.sourceStart,
    burn: media.selection.subtitle,
    shareKey: [roomId, 12],
    lifecycleAbort: new AbortController(),
  };
  assert.equal(subtitles.cachedBurn(playback, 3, 0), undefined);
  release.resolve();
  await done;
  assert.deepEqual(acquired, [bytes]);
  assert.deepEqual(subtitles.cachedBurn(playback, 3, 0), text);
  assert.equal(subtitles.cachedBurn(playback, 1, 0), undefined);
  const other = store.providerForRoom(randomUUID()).root;
  assert.equal(subtitles.cachedBurn({ ...playback, provider: other }, 3, 0), undefined);
  await store.deleteEntry(store.entries.get(uploadId));
  assert.equal(subtitles.cachedBurn(playback, 3, 0), undefined, 'no access after withdrawal');
});

test('RoomUploads reserves one copy when two viewers start the same file together', async t => {
  const { store, roomId, alice, bob } = uploadStoreFixture(t);
  const file = {
    fileName: 'clip.mp4',
    sizeBytes: 4,
    fingerprint: 'v1:4:' + createHash('sha256').update('test').digest('hex'),
  };
  // Both requests start before either can return from an asynchronous lookup.
  const [first, second] = await Promise.allSettled([store.start(roomId, alice, file), store.start(roomId, bob, file)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason?.status, 409);
  assert.equal(second.reason.duplicate.state, 'uploading');
  assert.equal(store.usedBytes(), file.sizeBytes);
  // A different room cannot see either the reservation or the duplicate warning.
  await store.start(randomUUID(), bob, file);
  assert.equal(store.usedBytes(), 2 * file.sizeBytes);
});

test('RoomUploads publishes one verified copy when the same bytes finish during authorization', async t => {
  const { store, directory, roomId, alice, bob } = uploadStoreFixture(t);
  const bytes = Buffer.from('test');
  async function send(actor) {
    const { uploadId } = await store.start(roomId, actor, { fileName: 'clip.mp4', sizeBytes: bytes.length });
    await store.writeChunk(roomId, uploadId, actor, 0, bytes);
    return uploadId;
  }
  const first = await send(alice);
  const second = await send(bob);
  const checking = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delayed = store.complete(roomId, first, alice, {
    verifyAuth: () => {
      checking.resolve();
      return release.promise;
    },
  });
  await checking.promise;
  const { item } = await store.complete(roomId, second, bob).finally(() => release.resolve(true));
  await assert.rejects(delayed, { status: 409, duplicate: { state: 'ready', scope: 'room', item } });
  assert.deepEqual(
    store.list(roomId).uploads.map(item => item.id),
    [second],
  );
  assert.equal(store.usedBytes(), bytes.length);
  assert.deepEqual(fs.readdirSync(directory).sort(), [second + '.mp4', 'index.json']);
});

test('RoomUploads checks a saved file without a fingerprint only while it is available', async t => {
  const { store, roomId, alice, bob } = uploadStoreFixture(t);
  const bytes = Buffer.from('test');
  const file = { fileName: 'clip.mp4', sizeBytes: bytes.length };
  const { uploadId } = await store.start(store.sharedScope, alice, file);
  await store.writeChunk(store.sharedScope, uploadId, alice, 0, bytes);
  const { item } = await store.complete(store.sharedScope, uploadId, alice);
  const saved = store.entries.get(uploadId);
  const fingerprint = saved.fingerprint;
  delete saved.fingerprint;
  await assert.rejects(store.start(roomId, bob, { ...file, fingerprint }), {
    status: 409,
    duplicate: { state: 'ready', scope: 'saved', item },
  });
  saved.deleting = true;
  assert.equal(await store.duplicateOf(roomId, bytes.length, fingerprint), undefined);
  saved.deleting = false;
  saved.expiresAt = store.now();
  assert.equal(await store.duplicateOf(roomId, bytes.length, fingerprint), undefined);
});

test('RoomUploads keeps a verified file private if access changes before publication', async t => {
  const { store, directory, roomId, alice: actor } = uploadStoreFixture(t);
  const bytes = Buffer.from('test');
  const { uploadId } = await store.start(roomId, actor, { fileName: 'clip.mp4', sizeBytes: bytes.length });
  await store.writeChunk(roomId, uploadId, actor, 0, bytes);

  await assert.rejects(
    store.complete(roomId, uploadId, actor, {
      verifyAuth: async () => {
        // Listed only as an upload still being checked, never as a finished file.
        assert.deepEqual(
          store.list(roomId).uploads.map(item => [item.id, item.state]),
          [[uploadId, 'checking']],
        );
        assert.equal(store.inProgress.has(uploadId), true);
        return false;
      },
    }),
    { status: 403 },
  );
  assert.deepEqual(store.list(roomId).uploads, []);
  assert.equal(store.usedBytes(), 0);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('RoomUploads persists verified metadata across restarts and wipes orphans', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-uploads-unit-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  const mp4Bytes = sampleMp4Bytes();
  const roomId = randomUUID();
  const actor = { userId: 'user-1', name: 'Host' };

  const storeConfig = {
    enabled: true,
    maxFileBytes: 5 * 1024 * 1024,
    maxTotalBytes: 10 * 1024 * 1024,
    expireHours: 1,
    directory: uploadDir,
  };
  const pipeline = {
    av1: {
      ffmpeg,
      ffprobe,
      run: async (bin, args) => execFileSync(bin, args, { windowsHide: true }),
    },
    release: async () => {},
  };

  const store1 = new RoomUploads({ config: storeConfig, pipeline });
  const started = await store1.start(roomId, actor, { fileName: 'persist.mp4', sizeBytes: mp4Bytes.length });
  await store1.writeChunk(roomId, started.uploadId, actor, 0, mp4Bytes);
  const { item: entry } = await store1.complete(roomId, started.uploadId, actor);

  const orphanPart = path.join(uploadDir, 'a'.repeat(24) + '.part');
  const orphanFile = path.join(uploadDir, 'unreferenced.mp4');
  fs.writeFileSync(orphanPart, 'partial');
  fs.writeFileSync(orphanFile, 'junk');

  const store2 = new RoomUploads({ config: storeConfig, pipeline });
  assert.equal(fs.existsSync(orphanPart), false, 'orphaned .part wiped on startup');
  assert.equal(fs.readFileSync(orphanFile, 'utf8'), 'junk');
  fs.writeFileSync(orphanPart, 'partial');
  fs.writeFileSync(path.join(uploadDir, 'index.json'), '{');
  new RoomUploads({ config: storeConfig, pipeline });
  assert.equal(fs.readFileSync(orphanPart, 'utf8'), 'partial');
  assert.equal(store2.list(roomId).uploads.length, 1, 'verified file survived restart');
  assert.equal(store2.list(roomId).uploads[0].id, entry.id);
});

test('abandoned partial upload after a full chunk is swept without restart and frees quota', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-upload-reap-'));
  let clockNow = Date.now();
  const store = new RoomUploads({
    config: {
      enabled: true,
      directory,
      maxFileBytes: 200 * 1024,
      maxTotalBytes: 220 * 1024,
      chunkBytes: 64 * 1024,
      idlePartialMs: 1000,
      expireHours: 24,
    },
    pipeline: { av1: { ffprobe: 'fixture' } },
    now: () => clockNow,
  });
  t.after(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  store.probe = async () => ({ duration: 2, streams: [], video: {} });
  const roomId = randomUUID();
  const actor = { userId: randomUUID(), name: 'Host' };
  const started = await store.start(roomId, actor, { fileName: 'abandoned.mp4', sizeBytes: 180 * 1024 });
  await store.writeChunk(roomId, started.uploadId, actor, 0, Buffer.alloc(64 * 1024, 0x55));
  const partFile = path.join(directory, started.uploadId + '.part');
  assert.equal(fs.statSync(partFile).size, 64 * 1024);
  await assert.rejects(store.start(roomId, actor, { fileName: 'blocked.mp4', sizeBytes: 50 * 1024 }), { status: 507 });

  clockNow += 2500;
  await store.sweep(true);
  assert.equal(fs.existsSync(partFile), false, 'abandoned .part removed without restart');
  assert.equal(store.usedBytes(), 0, 'abandoned quota reservation freed without restart');
  const next = await store.start(roomId, actor, { fileName: 'after-reap.mp4', sizeBytes: 50 * 1024 });
  assert.ok(next.uploadId);
});

test('queued and playing uploads survive expiry through autoplay and are reclaimed once no longer queued or playing', async t => {
  let clockNow = Date.now();
  const fx = await createFixture(t, {
    uploadsNow: () => clockNow,
    uploads: {
      enabled: true,
      maxFileBytes: 5 * 1024 * 1024,
      maxTotalBytes: 10 * 1024 * 1024,
      expireHours: 1,
    },
  });
  fx.app.watch.autoplayDelayMs = 40;

  const clip1File = writeSampleMp4(fx.tmpDir, 'clip-one.mp4');
  const clip2File = writeSampleMp4(fx.tmpDir, 'clip-two.mp4');
  const clip3File = writeSampleMp4(fx.tmpDir, 'clip-three.mp4');

  const host = await fx.login('host');
  const hostWs = await fx.connectWs(host);
  const created = await hostWs.call('rooms.create', { args: { name: 'Expiry Autoplay Room', visibility: 'public' } });
  assert.equal(created.type, 'ack');
  const roomId = created.value.id;
  const viewerId = randomUUID();
  const joined = await hostWs.join(roomId, viewerId);
  assert.equal(joined.type, 'ack');

  const { complete: c1 } = await fx.uploadWholeFile(roomId, host, clip1File, 'Clip One.mp4', 32768);
  const { complete: c2 } = await fx.uploadWholeFile(roomId, host, clip2File, 'Clip Two.mp4', 32768);
  const { complete: c3 } = await fx.uploadWholeFile(roomId, host, clip3File, 'Clip Three.mp4', 32768);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.equal(c3.status, 200);
  const clip1 = c1.json.item;
  const clip2 = c2.json.item;
  const clip3 = c3.json.item;
  const clip1Disk = path.join(fx.uploadDir, clip1.id + '.mp4');
  const clip2Disk = path.join(fx.uploadDir, clip2.id + '.mp4');
  const clip3Disk = path.join(fx.uploadDir, clip3.id + '.mp4');

  // Enable autoplay, play Clip One, and queue Clip Two + Clip Three.
  const autoOn = await hostWs.command(
    roomId,
    'media.autoplay.set',
    { enabled: true },
    { epoch: joined.value.room.state.epoch, viewerId },
  );
  assert.equal(autoOn.type, 'ack', `media.autoplay.set failed: ${JSON.stringify(autoOn)}`);
  const play1 = await hostWs.call('room.queue.command', {
    roomId,
    args: {
      action: 'playNow',
      expectedRevision: 0,
      item: {
        id: clip1.id,
        mediaId: clip1.id,
        serverId: clip1.serverId,
        type: 'movie',
        title: clip1.title,
        duration: clip1.duration,
      },
    },
  });
  assert.equal(play1.type, 'ack', `playNow clip1 failed: ${JSON.stringify(play1)}`);

  const room = fx.app.watch.rooms.get(roomId);
  const queueItem = async clip => {
    const rev = fx.app.watch.roomState.queue.summary(roomId).queueRevision;
    const res = await hostWs.call('room.queue.command', {
      roomId,
      args: {
        action: 'add',
        expectedRevision: rev,
        item: {
          id: clip.id,
          mediaId: clip.id,
          serverId: clip.serverId,
          type: 'movie',
          title: clip.title,
          duration: clip.duration,
        },
      },
    });
    assert.equal(res.type, 'ack', `queue ${clip.title} failed: ${JSON.stringify(res)}`);
    return res.value.added;
  };
  await queueItem(clip2);
  const queuedEntry3 = await queueItem(clip3);

  // Advance clock past all three uploads' expiry and sweep -> playing and queued files survive!
  clockNow += 2 * 3600 * 1000;
  await fx.app.roomUploads.sweep(true);
  assert.equal(fs.existsSync(clip1Disk), true, 'playing expired file kept on disk');
  assert.equal(fs.existsSync(clip2Disk), true, 'queued expired file kept on disk');
  assert.equal(fs.existsSync(clip3Disk), true, 'second queued expired file kept on disk');

  // Removing expired Clip Three from the queue makes it reclaimable immediately on sweep.
  const revBeforeRemove = fx.app.watch.roomState.queue.summary(roomId).queueRevision;
  const removed3 = await hostWs.call('room.queue.command', {
    roomId,
    args: { action: 'remove', entryId: queuedEntry3.id, expectedRevision: revBeforeRemove },
  });
  assert.equal(removed3.type, 'ack');
  await fx.app.roomUploads.sweep(true);
  assert.equal(fs.existsSync(clip3Disk), false, 'expired Clip Three reclaimed once removed from queue');

  // Expired files cannot be newly queued again, even while kept for existing queue/playback.
  const revAfterRemove = fx.app.watch.roomState.queue.summary(roomId).queueRevision;
  const reQueue = await hostWs.call('room.queue.command', {
    roomId,
    args: {
      action: 'add',
      expectedRevision: revAfterRemove,
      item: {
        id: clip2.id,
        mediaId: clip2.id,
        serverId: clip2.serverId,
        type: 'movie',
        title: clip2.title,
        duration: clip2.duration,
      },
    },
  });
  assert.equal(reQueue.type, 'error', 'expired file must not be newly queueable');

  // Drive Clip One through natural playback end so autoplay advances to expired queued Clip Two!
  const waitFor = async (predicate, label, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, `${label} timed out`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const viewer = room.viewers.get(viewerId);
  await waitFor(() => Boolean(viewer?.media), 'clip1 viewer media prepared');

  let obsSeq = 0;
  let obsAt = Date.now();
  fx.app.watch.tracking.now = () => obsAt;
  fx.app.watch.tracking.clockNow = () => obsAt;
  const sendObserve = async (position, state = 'playing') => {
    obsSeq++;
    obsAt += 500;
    const data = {
      epoch: room.epoch,
      mediaVersion: room.mediaVersion,
      streamVersion: viewer.streamVersion,
      observationEpoch: viewer.observationEpoch,
      sequence: obsSeq,
      sampleAt: obsAt,
      observedAt: obsAt,
      position,
      state,
      frames: obsSeq * 15,
      rate: 1,
      discontinuity: 0,
    };
    const observed = fx.app.watch.tracking.observe(room, viewer, viewerId, data);
    await fx.app.watch.observeEnd(room, viewer, data, observed);
  };
  const finishCurrent = async () => {
    const dur = room.media.duration || 2;
    room.position = 0.1;
    room.changedAt = fx.app.watch.clock.now();
    room.manualPaused = false;
    room.initialGate = false;
    room.state.paused = false;
    room.pauseAt = room.startAt = undefined;
    const steps = [0.1, 0.6, 1.1, Math.max(1.2, dur - 0.2)];
    for (const p of steps) {
      room.position = p;
      room.changedAt = fx.app.watch.clock.now();
      await sendObserve(p, 'playing');
    }
    room.position = dur;
    room.changedAt = fx.app.watch.clock.now();
    await sendObserve(dur, 'ended');
  };

  await finishCurrent();
  await waitFor(() => room.media?.id === clip2.id, 'autoplay advanced to expired queued Clip Two');
  await waitFor(() => viewer.media?.id === clip2.id, 'viewer stream prepared for Clip Two');

  // Clip One is now in history (neither playing nor queued) -> reclaimed; Clip Two stays on disk and streams!
  await fx.app.roomUploads.sweep(true);
  assert.equal(fs.existsSync(clip1Disk), false, 'expired Clip One reclaimed after autoplay moved on');
  assert.equal(fs.existsSync(clip2Disk), true, 'expired Clip Two stays on disk while playing');

  await waitFor(
    () => hostWs.states.some(m => m.type === 'viewer' && m.state?.mediaUrl && room.media?.id === clip2.id),
    'viewer mediaUrl pushed for Clip Two',
  );
  const clip2MediaState = hostWs.states.filter(m => m.type === 'viewer' && m.state?.mediaUrl).at(-1);
  const rangeRes = await fx.httpRequest('GET', clip2MediaState.state.mediaUrl, {
    headers: { Range: 'bytes=0-1023' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.body.subarray(4, 8).toString('ascii'), 'ftyp', 'expired Clip Two streams valid MP4 bytes');

  // Finish Clip Two -> moves to history, no longer queued or playing -> reclaimed on sweep!
  await finishCurrent();
  await waitFor(() => !room.media, 'Clip Two finished and unloaded');
  await fx.app.roomUploads.sweep(true);
  assert.equal(fs.existsSync(clip2Disk), false, 'expired Clip Two reclaimed once playback finished');
  assert.equal(fx.app.roomUploads.usedBytes(), 0, 'all expired upload quota reclaimed');
});

test('managed uploads refuse room guests even when files.allow is members and stamp canPromote on library.item', async t => {
  const { fixture: accFixture } = require('./helpers/account-app');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-managed-guest-'));
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  const f = await accFixture(t, undefined, {
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    guests: { enabled: true, requireSignIn: false, maxPerRoom: 10, sessionHours: 1 },
    sources: validateSources(
      [{ id: 'uploads', type: 'uploads', files: { allow: 'members' }, library: { allow: 'admins' } }],
      {
        base: tmpDir,
        platform: process.platform,
        dataDirectory: tmpDir,
      },
    ),
  });
  // After the app's own teardown, which stops pictures still being made from its files.
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const rawHttp = async (method, urlPath, browser, payload, contentType = 'application/json') => {
    const csrf = await browser.csrf();
    const cookie = [...browser.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const body = payload === undefined ? undefined : Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
    return new Promise((resolve, reject) => {
      const req = https.request(
        f.config.publicUrl + urlPath,
        {
          method,
          ca: f.config.cert,
          headers: {
            Origin: f.config.publicUrl,
            Cookie: cookie,
            'X-CSRF-Token': csrf || '',
            'Content-Type': contentType,
          },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try {
              parsed = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, body: parsed ?? text });
          });
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.end(body);
      else req.end();
    });
  };
  const host = f.browser();
  await host.discord('host');
  const room = (await host.post('/api/watch/rooms', { name: 'Guest Managed Test' })).body;
  const store = f.app.watch.roomState.store;
  let rec = store.get(room.id);
  rec = await store.edit(room.id, rec.creatorId, rec.revision, { action: 'guests.allow', enabled: true });

  const guest = f.browser();
  const joined = await guest.request('/api/watch/invite', { action: 'join', code: rec.inviteCode });
  assert.equal(joined.status, 200);
  const startGuest = await rawHttp('POST', `/api/watch/rooms/${room.id}/uploads/start`, guest, {
    fileName: 'nope.mp4',
    sizeBytes: 1024,
  });
  assert.equal(startGuest.status, 403);

  // Host uploads to room scope -> canPromote stamped on library.item; deleting entry rejects promotion with 404.
  const media = writeSampleMp4(tmpDir, 'promote-meta.mp4');
  const bytes = fs.readFileSync(media);
  const s = await rawHttp('POST', `/api/watch/rooms/${room.id}/uploads/start`, host, {
    fileName: 'promote-meta.mp4',
    sizeBytes: bytes.length,
  });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  const putRes = await rawHttp(
    'PUT',
    `/api/watch/rooms/${room.id}/uploads/${s.body.uploadId}/chunk?offset=0`,
    host,
    bytes,
    'application/octet-stream',
  );
  assert.equal(putRes.status, 200);
  const done = await rawHttp('POST', `/api/watch/rooms/${room.id}/uploads/${s.body.uploadId}/complete`, host, {});
  assert.equal(done.status, 200);
  const itemId = done.body.item.id;

  const hostMe = (await host.request('/api/watch/me')).body;
  const hostCookie = [...host.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const details = await new Promise((resolve, reject) => {
    const sock = new WebSocket(f.config.publicUrl.replace('https:', 'wss:') + '/watch-socket', {
      ca: f.config.cert,
      origin: f.config.publicUrl,
      headers: { Cookie: hostCookie },
    });
    sock.on('error', reject);
    sock.on('open', () => sock.send(JSON.stringify(hello({ csrf: hostMe.csrf }))));
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'welcome') {
        sock.send(JSON.stringify({ type: 'join', id: 1, roomId: room.id, viewerId: randomUUID() }));
      } else if (msg.id === 1) {
        sock.send(
          JSON.stringify({
            type: 'call',
            id: 2,
            op: 'library.item',
            args: { server: done.body.item.serverId, item: itemId, room: room.id },
          }),
        );
      } else if (msg.id === 2) {
        sock.close();
        resolve(msg);
      }
    });
  });
  assert.equal(details.type, 'ack', JSON.stringify(details));
  assert.equal(details.value.item.canPromote, true);
  assert.equal(details.value.item.promoteRoomId, room.id);

  const deletingEntry = f.app.roomUploads.entries.get(itemId);
  assert.ok(deletingEntry);
  deletingEntry.deleting = true;
  const promoteDeleting = await rawHttp('POST', `/api/watch/rooms/${room.id}/uploads/${itemId}/promote`, host, {
    confirmShared: true,
  });
  assert.equal(promoteDeleting.status, 404);
});

test('pending managed queue: autoplay disable clears wait, reorder preserves, remove stays removed, room close interrupts', async t => {
  const fx = await createFixture(t, { managed: {} });
  fx.app.watch.autoplayDelayMs = 40;
  const host = await fx.login('host');
  const ws = await fx.connectWs(host);
  const created = await ws.call('rooms.create', { args: { name: 'Pending Queue Behavior', visibility: 'public' } });
  const roomId = created.value.id;
  const viewerId = randomUUID();
  await ws.join(roomId, viewerId);
  const room = fx.app.watch.rooms.get(roomId);
  const queue = fx.app.watch.roomState.queue;
  const command = (action, args = {}) =>
    ws.command(roomId, action, args, { epoch: fx.app.watch.viewEpoch(room), viewerId });
  assert.equal((await command('media.autoplay.set', { enabled: true })).type, 'ack');

  const media1 = writeSampleMp4(fx.tmpDir, 'pending-1.mp4');
  const media2 = writeSampleMp4(fx.tmpDir, 'pending-2.mp4');
  const b1 = fs.readFileSync(media1);
  const b2 = fs.readFileSync(media2);

  const startPending = async (name, size, reqId) => {
    const res = await fx.httpRequest('POST', `/api/watch/rooms/${roomId}/uploads/start`, {
      headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fileName: name, sizeBytes: size, addToQueue: true, requestId: reqId }),
    });
    assert.equal(res.status, 201);
    return res.json;
  };

  const s1 = await startPending('pending-1.mp4', b1.length, randomUUID());
  const s2 = await startPending('pending-2.mp4', b2.length, randomUUID());
  const entries = queue.pending(roomId);
  assert.equal(entries.length, 2);
  const [e1, e2] = entries;
  assert.equal(e1.uploadState, 'uploading');
  assert.equal(e2.uploadState, 'uploading');

  // Disabling autoplay cancels uploadWaitIntent when on ending state
  room.uploadWaitIntent = { setAt: Date.now() };
  assert.equal((await command('media.autoplay.set', { enabled: false })).type, 'ack');
  assert.equal(room.uploadWaitIntent, undefined);

  // Reorder pending e2 before e1 while uploading, then complete e1 -> order remains [e2, e1]
  const mv = await command('queue.move', { entryId: e2.id, targetRank: 0 });
  assert.equal(mv.type, 'ack', JSON.stringify(mv));
  assert.equal(
    (
      await fx.httpRequest('PUT', `/api/watch/rooms/${roomId}/uploads/${s1.uploadId}/chunk?offset=0`, {
        headers: fx.authHeaders(host, { 'Content-Type': 'application/octet-stream' }),
        body: b1,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fx.httpRequest('POST', `/api/watch/rooms/${roomId}/uploads/${s1.uploadId}/complete`, {
        headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
        body: '{}',
      })
    ).status,
    200,
  );
  const afterComplete = queue.pending(roomId);
  assert.deepEqual(
    afterComplete.map(e => e.id),
    [e2.id, e1.id],
    'reordering pending entries must survive completion',
  );

  // Remove pending entry e2 BEFORE complete -> late complete does NOT resurrect it
  const rm = await command('queue.remove', { entryId: e2.id });
  assert.equal(rm.type, 'ack', JSON.stringify(rm));
  const sent = await fx.httpRequest('PUT', `/api/watch/rooms/${roomId}/uploads/${s2.uploadId}/chunk?offset=0`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/octet-stream' }),
    body: b2,
  });
  assert.equal(sent.status, 200);
  const completed = await fx.httpRequest('POST', `/api/watch/rooms/${roomId}/uploads/${s2.uploadId}/complete`, {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: '{}',
  });
  assert.equal(completed.status, 200);
  assert.deepEqual(
    queue.pending(roomId).map(e => e.id),
    [e1.id],
    'late complete must not re-add removed pending entry',
  );

  // Start a 3rd pending upload then close the room -> queue upload marked interrupted
  const s3 = await startPending('pending-3.mp4', b1.length, randomUUID());
  const pendingBeforeClose = queue.pending(roomId).find(e => e.mediaId === s3.uploadId);
  assert.ok(pendingBeforeClose);
  await fx.app.watch.remove(roomId, false);
  const closeDeadline = Date.now() + 2000;
  let closedEntry;
  while (Date.now() < closeDeadline) {
    closedEntry = queue.getEntry(pendingBeforeClose.id);
    if (closedEntry?.state === 'history') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(closedEntry?.state, 'history');
  assert.equal(closedEntry?.outcome, 'interrupted');
  assert.equal(closedEntry?.uploadState, 'interrupted');
  assert.equal(fx.app.roomUploads.inProgress.has(s3.uploadId), false);
});

test('startup recovery marks uploading, fetching, probing and arriving queue entries as interrupted', async t => {
  const { Accounts, credentialVault } = require('../server/accounts');
  const { RoomStore } = require('../server/room-store');
  const { RoomQueue } = require('../server/room-queue');
  const registry = new Accounts(undefined, credentialVault());
  t.after(() => registry.close());
  const store = new RoomStore(registry);
  const creator = registry.resolve('discord', '999999999999999999', 'Creator').id;
  const created = await store.create(creator, { name: 'Recover Test' });
  const now = Date.now();
  const insert = registry.db.prepare(
    `INSERT INTO watch_queue_entries
      (id,roomId,state,rank,serverId,mediaId,type,title,duration,position,uploadState,createdAt,updatedAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  for (const [idx, [id, st]] of [
    ['00000000-0000-4000-8000-000000000001', 'uploading'],
    ['00000000-0000-4000-8000-000000000002', 'fetching'],
    ['00000000-0000-4000-8000-000000000003', 'probing'],
    ['00000000-0000-4000-8000-000000000004', null],
    ['00000000-0000-4000-8000-000000000005', 'arriving'],
  ].entries()) {
    insert.run(id, created.id, 'pending', idx, 'uploads', 'm-' + idx, 'movie', id, 10, 0, st, now, now);
  }
  // The room was playing an upload that was still arriving: its bytes are gone after a restart.
  insert.run(
    '00000000-0000-4000-8000-000000000006',
    created.id,
    'current',
    null,
    'uploads',
    'm-6',
    'movie',
    'Live',
    10,
    4,
    'arriving',
    now,
    now,
  );
  registry.db
    .prepare('UPDATE watch_rooms SET bookmark=?, liveState=? WHERE id=?')
    .run(JSON.stringify({ mediaId: 'm-6', position: 4 }), JSON.stringify({ wasPlaying: true }), created.id);
  const q = new RoomQueue(registry, store);
  for (const id of [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000005',
    '00000000-0000-4000-8000-000000000006',
  ]) {
    const entry = q.getEntry(id);
    assert.equal(entry?.state, 'history');
    assert.equal(entry?.uploadState, 'interrupted');
    assert.equal(entry?.outcome, 'interrupted');
  }
  assert.deepEqual(
    q.pending(created.id).map(e => [e.id, e.uploadState]),
    [['00000000-0000-4000-8000-000000000004', undefined]],
  );
  assert.equal(q.current(created.id), null);
  const saved = registry.db.prepare('SELECT bookmark, liveState FROM watch_rooms WHERE id=?').get(created.id);
  assert.deepEqual({ ...saved }, { bookmark: null, liveState: null });
});

async function createLibraryUploadFixture(t) {
  const { fixture } = require('./helpers/account-app');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-library-uploads-'));
  const vaultDir = path.join(tmpDir, 'vault');
  const roDir = path.join(tmpDir, 'movies');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
  const manualFile = writeSampleMp4(vaultDir, 'Manual Movie (2024).mp4');
  fs.mkdirSync(path.join(vaultDir, '.uburoom-staging'), { recursive: true });
  const orphanPart = path.join(vaultDir, '.uburoom-staging', 'deadbeef0000111122223333.part');
  fs.writeFileSync(orphanPart, 'orphan-bytes');
  const sampleBytes = sampleMp4Bytes();
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  const f = await fixture(t, undefined, {
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    accountFile: path.join(tmpDir, 'accounts.sqlite'),
    credentialKeyFile: path.join(tmpDir, 'credentials.key'),
    sources: validateSources(
      [
        {
          id: 'local',
          type: 'folders',
          name: 'Local Media',
          libraries: [
            { id: 'movies', name: 'Movies', paths: [roDir] },
            {
              id: 'vault',
              name: 'Shared Vault',
              paths: [vaultDir],
              parse_names: true,
              upload: {
                enabled: true,
                allow: 'admins',
                max_file_mb: 10,
                max_folder_gb: 1,
                delete_policy: 'admins_only',
              },
            },
          ],
        },
        {
          type: 'uploads',
          id: 'uploads',
          name: 'Saved videos',
          files: { allow: 'members', max_file_mb: 10 },
          library: { allow: 'admins' },
        },
      ],
      { base: tmpDir, platform: process.platform, dataDirectory: path.join(tmpDir, 'data') },
    ),
  });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const rawHttp = async (method, urlPath, user, payload, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        f.config.publicUrl + urlPath,
        {
          method,
          ca: f.config.cert,
          headers: {
            Origin: f.config.publicUrl,
            Cookie: [...user.jar].map(([k, v]) => `${k}=${v}`).join('; '),
            'X-CSRF-Token': headers['X-CSRF-Token'] || '',
            ...headers,
          },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            let json;
            try {
              json = JSON.parse(body.toString('utf8'));
            } catch {}
            resolve({ status: res.statusCode, body, json });
          });
        },
      );
      req.on('error', reject);
      if (payload !== undefined) req.end(payload);
      else req.end();
    });
  const loginUser = async persona => {
    const b = f.browser();
    await b.discord(persona);
    const me = (await b.request('/api/watch/me')).body;
    return { browser: b, userId: me.account.id, csrf: me.csrf };
  };
  const uploadTo = async (user, { serverId, libraryId, title, fileName = 'RPReplay_Final1732.mp4' }) => {
    const start = await rawHttp(
      'POST',
      '/api/watch/library/uploads/start',
      user.browser,
      JSON.stringify({ serverId, libraryId, fileName, sizeBytes: sampleBytes.length, ...(title ? { title } : {}) }),
      { 'X-CSRF-Token': user.csrf, 'Content-Type': 'application/json' },
    );
    if (start.status !== 201) return { start };
    const chunk = await rawHttp(
      'PUT',
      `/api/watch/library/uploads/${start.json.uploadId}/chunk?offset=0`,
      user.browser,
      sampleBytes,
      { 'X-CSRF-Token': user.csrf, 'Content-Type': 'application/octet-stream' },
    );
    const complete = await rawHttp(
      'POST',
      `/api/watch/library/uploads/${start.json.uploadId}/complete`,
      user.browser,
      '{}',
      { 'X-CSRF-Token': user.csrf, 'Content-Type': 'application/json' },
    );
    return { start, chunk, complete };
  };
  return { f, tmpDir, vaultDir, manualFile, orphanPart, sampleBytes, loginUser, uploadTo, rawHttp };
}

test('retired folder uploads cannot attribute or delete a same-size replacement at the original media id', async t => {
  const fx = await createLibraryUploadFixture(t);
  const host = await fx.loginUser('host');
  const viewer = await fx.loginUser('guest');
  const start = await fx.uploadTo(host, { serverId: 'folders:local', libraryId: 'vault' });
  assert.equal(start.start.status, 404);
  assert.equal(fs.readFileSync(fx.orphanPart, 'utf8'), 'orphan-bytes');

  const folder = fx.f.config.sources.find(source => source.id === 'local');
  const name = 'Existing upload.mp4';
  const file = path.join(fx.vaultDir, name);
  const first = Buffer.from(fx.sampleBytes);
  first[first.length - 1] ^= 1;
  fs.writeFileSync(file, first);
  const id = token('vault', name);
  fx.f.app.registry.db
    .prepare('INSERT INTO folder_uploads VALUES(?,?,?,?,?,?,?,?,?)')
    .run('local', 'vault', name, id, 'Existing attribution', name, fx.sampleBytes.length, viewer.userId, Date.now());
  fs.unlinkSync(file);
  fs.writeFileSync(file, fx.sampleBytes);
  // Reopen the source after the replacement, as on a server restart.
  const { create } = require('../server/sources/folders');
  const original = fx.f.app.watch.providers.list.find(provider => provider.id === 'local').root;
  const provider = create(folder, { registry: fx.f.app.registry, pipeline: original.pipeline });
  try {
    const details = await provider.root.details(id);
    assert.equal(details.id, id);
    assert.notEqual(details.title, 'Existing attribution');
    assert.equal(details.uploaded, undefined);
    assert.equal(details.uploadedByName, undefined);
    assert.equal(provider.uploads, undefined);
    const target = '/api/watch/library/items/' + encodeURIComponent('folders:local') + '/' + id;
    for (const user of [viewer, host]) {
      const result = await fx.rawHttp('DELETE', target, user.browser, undefined, { 'X-CSRF-Token': user.csrf });
      assert.equal(result.status, 403);
    }
    assert.deepEqual(fs.readFileSync(file), fx.sampleBytes);
    assert.equal(fs.existsSync(fx.manualFile), true);
    assert.ok(fx.f.app.registry.db.prepare('SELECT 1 FROM folder_uploads WHERE token=?').get(id));
  } finally {
    await provider.root.close();
  }
});

test('managed saved uploads use the library routes, durable storage, playback and deletion policy', async t => {
  const fx = await createLibraryUploadFixture(t);
  const host = await fx.loginUser('host');
  const viewer = await fx.loginUser('guest2');
  const serverId = 'uploads:uploads';
  const libraryId = 'saved';
  const allowed = { serverId, libraryId, title: 'Managed test film' };
  const catalog = await fx.f.app.watch.providers.libraries({ userId: host.userId });
  assert.equal(catalog.items.find(item => item.serverId === serverId)?.title, 'Saved videos');
  assert.equal((await fx.uploadTo(viewer, allowed)).start.status, 403);

  const uploaded = await fx.uploadTo(host, allowed);
  assert.equal(uploaded.complete?.status, 200, JSON.stringify(uploaded.complete?.json));
  const id = uploaded.complete.json.item.id;
  assert.match(id, /^[a-f0-9]{24}$/);
  assert.equal(uploaded.complete.json.item.serverId, serverId);
  const dir = path.join(fx.tmpDir, 'data', 'uploads', 'source-uploads');
  assert.deepEqual(fs.readdirSync(dir), [id + '.mp4']);

  const provider = await fx.f.app.watch.providers.find(serverId);
  const scope = await provider.scopeFor({ userId: viewer.userId });
  const { items } = await scope.browse({ section: libraryId, q: 'test film' });
  assert.deepEqual(
    items.map(item => item.id),
    [id],
  );
  const prepared = await scope.source(id);
  assert.equal(prepared.media.sourceWidth, 320);
  assert.equal(prepared.media.principal, serverId);
  const original = await scope.download(id);
  const range = await original.read({ headers: { Range: 'bytes=0-23' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), fx.sampleBytes.subarray(0, 24));

  const target = '/api/watch/library/items/' + encodeURIComponent(serverId) + '/' + id;
  assert.equal(
    (await fx.rawHttp('DELETE', target, viewer.browser, undefined, { 'X-CSRF-Token': viewer.csrf })).status,
    403,
  );
  const { create } = require('../server/sources/uploads');
  const { createJobDirectory } = require('../server/staging');
  const staging = path.join(dir, '_staging');
  const unfinished = path.join(staging, 'a'.repeat(24));
  const unmarked = path.join(staging, 'b'.repeat(24));
  await createJobDirectory(unfinished);
  fs.mkdirSync(unmarked);
  fs.writeFileSync(path.join(staging, 'notes.txt'), 'keep');
  const reopenedDb = new DatabaseSync(fx.f.config.accountFile, { readOnly: true });
  const reopened = create(
    fx.f.config.sources.find(source => source.id === 'uploads'),
    { registry: { db: reopenedDb }, pipeline: scope.pipeline },
  );
  try {
    assert.equal((await reopened.root.details(id)).title, allowed.title);
  } finally {
    await reopened.root.close();
    reopenedDb.close();
  }
  const deletion = await fx.rawHttp('DELETE', target, host.browser, undefined, { 'X-CSRF-Token': host.csrf });
  assert.equal(deletion.status, 200);
  assert.equal(deletion.json.removed, true);
  assert.equal(await scope.allows(id), false);
  // On Windows the poster worker can still hold the file. Access must end
  // immediately, but a pending deletion finishes on the next storage sweep.
  if (deletion.json.cleanupPending) {
    await scope.store.art?.close();
    await scope.store.sweep(true);
  }
  assert.deepEqual(fs.readdirSync(dir), ['_staging']);
  assert.equal(fs.existsSync(unfinished), false);
  assert.ok(fs.existsSync(unmarked));
  assert.equal(fs.readFileSync(path.join(staging, 'notes.txt'), 'utf8'), 'keep');
});

test('media indexing transfers the same sample tables and discards aborted and queued work', async () => {
  const { readIndex } = require('../server/index-reader');
  const { findMoov, parseMoovIndex } = require('../server/container-index');
  const bytes = sampleMp4Bytes();
  const { moov } = findMoov(bytes);
  const layout = { ...moov, size: bytes.length, headerEnd: moov.end };
  const run = signal => readIndex([Buffer.from(bytes.subarray(0, moov.end))], layout, signal);
  const first = new AbortController(),
    second = new AbortController();
  const active = assert.rejects(run(first.signal), { name: 'AbortError' });
  const queued = assert.rejects(run(second.signal), { name: 'AbortError' });
  const next = run(AbortSignal.timeout(10000));
  const third = new AbortController();
  const extra = assert.rejects(run(third.signal), { name: 'AbortError' });
  await assert.rejects(run(AbortSignal.timeout(10000)), { conversionCapacity: true });
  third.abort();
  second.abort();
  await new Promise(resolve => setImmediate(resolve));
  first.abort();
  await Promise.all([active, queued, extra]);
  const result = await next;
  assert.deepEqual(result, parseMoovIndex(bytes));
  assert.equal(result.secondsFor(bytes.length), result.duration);
  await assert.rejects(readIndex([Buffer.alloc(16)], undefined, AbortSignal.timeout(10000)), /No complete movie box/);
});

test('sample bounds preserve exact wait through bursts, repeated demand and sparse arrivals', t => {
  const { MoovIndex } = require('../server/container-index');
  const { IngestTracker, LEAD_SECONDS } = require('../server/ingest');
  const { GrowingFile } = require('../server/growing-file');
  const times = Float64Array.from({ length: 1536 }, (_, i) => i / 30);
  let size = 0;
  const demand = Float64Array.from(times, (_, i) => {
    if (i % 7) size += i === 713 ? 2000000 : 1200;
    return size;
  });
  const index = new MoovIndex(52, times, demand, 0);
  const file = new GrowingFile({ path: 'unused', size });
  file.noteWrite(0, demand[270]);
  let now = 0;
  const tracker = new IngestTracker({ file, index, now: () => now, steerable: true });
  t.after(() => tracker.close());
  for (const rate of [13000, 18000, 70000]) {
    now += 1000;
    file.noteWrite(file.writeEnd, file.writeEnd + rate);
    for (const position of [0, 2, 17, times[714], 49]) {
      tracker.want('viewer', position);
      const end = tracker.stretchEnd(position);
      const speed = tracker.feeding(end) ? tracker.effectiveByteRate() : 0;
      let expected = 0;
      for (let i = 0; i < times.length; i++) {
        if (demand[i] <= end || demand[i] === demand[i - 1] || times[i] < position) continue;
        const delay = speed ? file.missingBytesBetween(end, demand[i]) / speed : Infinity;
        expected = Math.max(expected, delay - Math.max(0, times[i] - position - LEAD_SECONDS));
      }
      assert.equal(tracker.waitSeconds(position), expected);
      const ready = tracker.playableUntil(position) >= tracker.readyThrough(position) && expected === 0;
      assert.equal(tracker.canPlayFrom(position), ready);
    }
  }
  tracker.want('viewer', 0);
  const old = tracker.waitSeconds();
  file.noteWrite(demand[600], demand[800]);
  assert.ok(tracker.waitSeconds() < old, 'a write beyond a gap reduces wait without changing the prefix');
  tracker.want('viewer', 49);
  assert.equal(tracker.waitSeconds(), Infinity, 'redirecting the writer discards the estimate');
});

test('progressive ingest: moov index, growing reads and readiness over unarrived bytes', async t => {
  const { GrowingFile } = require('../server/growing-file');
  const { findMoov, parseMoovIndex } = require('../server/container-index');
  const { IngestTracker } = require('../server/ingest');
  const bytes = sampleMp4Bytes();
  const index = parseMoovIndex(bytes);
  assert.ok(Math.abs(index.duration - 2) < 0.1);
  assert.ok(index.headerEnd > 0 && index.headerEnd < bytes.length);
  assert.equal(index.secondsFor(index.headerEnd - 1), 0);
  assert.equal(index.secondsFor(bytes.length), index.duration);
  const mid = index.secondsFor(Math.floor(bytes.length / 2));
  assert.ok(mid > 0 && mid < index.duration);
  assert.ok(index.bytesFor(mid) > Math.floor(bytes.length / 2) - 1);
  assert.ok('needBytes' in findMoov(bytes.subarray(0, 100)));
  // A file whose media data comes first is not fast-start.
  const ftypEnd = bytes.readUInt32BE(0);
  const late = Buffer.concat([bytes.subarray(0, ftypEnd), Buffer.from([0, 0, 0, 8, 0x6d, 0x64, 0x61, 0x74])]);
  assert.deepEqual(findMoov(late), { notFastStart: true });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-growing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const part = path.join(dir, 'x.part');
  fs.writeFileSync(part, bytes.subarray(0, 1000));
  const file = new GrowingFile({ path: part, size: bytes.length });
  file.noteWrite(0, 1000);
  const tail = bytes.length - 200;
  const handle = await fs.promises.open(part, 'r+');
  await handle.write(bytes, tail, bytes.length - tail, tail);
  file.noteWrite(tail, bytes.length);
  assert.equal(file.contiguousBytes, 1000, 'the sparse file size does not count as available media');
  assert.deepEqual(Buffer.from(await new Response(file.stream({ start: tail })).arrayBuffer()), bytes.subarray(tail));
  const waits = [];
  let waitingForGap;
  const gap = new Promise(resolve => {
    waitingForGap = resolve;
  });
  const reader = file.stream({
    start: 500,
    onWaitChange: waiting => {
      waits.push(waiting);
      if (waiting) waitingForGap();
    },
  });
  const reading = new Response(reader).arrayBuffer();
  await gap;
  await handle.write(bytes, 1000, tail - 1000, 1000);
  await handle.close();
  file.noteWrite(1000, tail);
  let renamed, releaseRename;
  const moved = new Promise(resolve => {
    renamed = resolve;
  });
  const pauseRename = new Promise(resolve => {
    releaseRename = resolve;
  });
  const finalizing = file.finalize(path.join(dir, 'x.mp4'), async (from, to) => {
    await fs.promises.rename(from, to);
    renamed();
    await pauseRename;
  });
  await moved;
  const lateRead = new Response(file.stream({ start: tail })).arrayBuffer();
  await new Promise(resolve => setImmediate(resolve));
  releaseRename();
  await finalizing;
  assert.deepEqual(Buffer.from(await lateRead), bytes.subarray(tail));
  assert.deepEqual(Buffer.from(await reading), bytes.subarray(500));
  assert.deepEqual(waits, [true, false]);
  assert.equal(file.openReaders, 0);

  // A failed transfer errors a waiting reader instead of ending it cleanly.
  fs.writeFileSync(part, bytes.subarray(0, 10));
  const broken = new GrowingFile({ path: part, size: bytes.length });
  broken.noteWrite(0, 10);
  const pending = new Response(broken.stream()).arrayBuffer();
  broken.fail(new Error('The upload stopped before finishing.'));
  await assert.rejects(pending, /upload stopped/);

  // Readiness counts only media time still to arrive, and reaches zero once all bytes are here.
  let now = 0;
  const growing = new GrowingFile({ path: part, size: bytes.length });
  const tracker = new IngestTracker({ file: growing, index, now: () => now });
  t.after(() => tracker.close());
  assert.equal(tracker.canPlayFrom(0), false);
  assert.equal(tracker.readySeconds(0), Infinity, 'no estimate before a rate is known');
  const step = Math.ceil(bytes.length / 40);
  for (let at = step; at < bytes.length; at += step) {
    now += 1000;
    growing.noteWrite(growing.contiguousBytes, at);
  }
  assert.ok(tracker.effectiveByteRate() > 0);
  assert.ok(tracker.waitSeconds(0) > 0, 'two seconds of media at 1/40 of the file per second needs a head start');
  assert.ok(tracker.readySeconds(0) >= tracker.waitSeconds(0) && Number.isFinite(tracker.readySeconds(0)));
  now += 16000;
  tracker.check();
  assert.equal(tracker.stalled, true);
  assert.equal(tracker.readySeconds(0), Infinity, 'silence invalidates the old transfer rate');
  growing.noteWrite(growing.contiguousBytes, bytes.length - 1);
  assert.equal(tracker.stalled, false);
  assert.equal(tracker.effectiveByteRate(), 0, 'wait for fresh samples after the stall');
  growing.noteWrite(growing.contiguousBytes, bytes.length);
  assert.equal(tracker.stalled, false);
  assert.equal(tracker.waitSeconds(0), 0);
  assert.equal(tracker.playableDuration(), index.duration);
  assert.equal(tracker.canPlayFrom(0), true);
});

test('progressive ingest: a stretch in the middle plays from its own seek point and the writer goes where a room waits', t => {
  const { GrowingFile } = require('../server/growing-file');
  const { parseMoovIndex } = require('../server/container-index');
  const { IngestTracker } = require('../server/ingest');
  const bytes = longSampleBytes('faststart');
  const index = parseMoovIndex(bytes);
  // Keyframes every two seconds: playing from 13 s begins at the one at 12 s.
  assert.equal(index.startFor(13), index.startFor(12));
  assert.ok(index.startFor(12) > index.startFor(10) && index.startFor(10) > index.headerEnd);
  assert.ok(Math.abs(index.timeFrom(index.startFor(12)) - 12) < 0.2);
  assert.ok(Math.abs(index.timeFrom(index.startFor(12) + 1) - 14) < 0.2);

  let now = 0;
  const file = new GrowingFile({ path: 'unread', size: bytes.length });
  const tracker = new IngestTracker({ file, index, now: () => now, steerable: true });
  t.after(() => tracker.close());
  file.noteWrite(0, index.bytesFor(4));
  const head = tracker.playableDuration();
  assert.ok(head >= 3 && head < 6, `head ${head}`);
  assert.equal(tracker.nextSpan()?.[0], file.coveredEnd(0), 'with no room waiting the writer goes on in order');

  tracker.want('room', 15);
  // The same writes at half the speed must still wait, even with the lead on disk.
  const slow = new IngestTracker({ file, index, now: () => now * 2, steerable: true });
  t.after(() => slow.close());
  slow.want('room', 15);
  const from = tracker.stretchStart(15);
  // Browsers read whole 32 KiB blocks: the stretch starts at the block boundary before the seek point.
  assert.ok(from % 65536 === 0 && from <= index.startFor(15) && index.startFor(15) - from < 65536);
  assert.equal(tracker.playableUntil(15), 15, 'nothing plays where nothing has arrived');
  assert.deepEqual(tracker.nextSpan(), [from, bytes.length]);
  assert.equal(tracker.readySeconds(15), Infinity, 'no estimate before a rate is known');

  const until = index.bytesFor(20);
  for (let n = 1; n <= 5; n++) {
    now += 1000;
    file.noteWrite(file.coveredEnd(from), Math.round(from + ((until - from) * n) / 5));
  }
  assert.ok(tracker.playableUntil(15) >= 19, `stretch to ${tracker.playableUntil(15)}`);
  assert.equal(tracker.playableDuration(), head, 'the start is unchanged');
  const { ranges, growing } = tracker.horizon();
  assert.equal(ranges.length, 2, JSON.stringify(ranges));
  assert.ok(Math.abs(ranges[1][0] - 14) < 0.2 && growing === 1, JSON.stringify(ranges));
  assert.ok(tracker.playableUntil(15) < 23, 'less than the startup buffer');
  assert.equal(tracker.canPlayFrom(15), true, 'enough lead and the upload can keep up');
  assert.equal(tracker.readySeconds(15), 0);
  assert.equal(tracker.canPlayFrom(18), false, 'less than three seconds of lead');
  assert.equal(slow.canPlayFrom(15), false);
  assert.ok(slow.readySeconds(15) > 0 && Number.isFinite(slow.readySeconds(15)));
  assert.equal(tracker.readySeconds(2), Infinity, 'nor the start, while the writer is elsewhere');
  assert.equal(tracker.nextSpan()?.[0], file.coveredEnd(from), 'the stretch keeps growing');

  // Once the waited-for stretch reaches the end, the earliest gap fills.
  tracker.want('room');
  now += 1000;
  file.noteWrite(file.coveredEnd(from), bytes.length);
  assert.deepEqual(tracker.nextSpan(), [file.coveredEnd(0), from]);
  assert.equal(tracker.canPlayFrom(15), true);
  file.noteWrite(file.coveredEnd(0), from);
  assert.equal(tracker.nextSpan(), undefined);
  assert.deepEqual(tracker.playableRanges(), [[0, index.duration]]);
});

test('sparse uploads reject overlap and cannot finalize a file with a gap', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-overlapping-upload-'));
  const store = new RoomUploads({ config: { enabled: true, directory }, pipeline: { av1: { ffprobe: 'unused' } } });
  t.after(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  store.probe = async () => assert.fail('A file with a gap must not be probed');
  const roomId = randomUUID(),
    actor = { userId: 'uploader' };
  const { uploadId } = await store.start(roomId, actor, { fileName: 'sparse.mp4', sizeBytes: 100 });
  const write = (offset, length) => store.writeChunk(roomId, uploadId, actor, offset, Buffer.alloc(length, 1));
  assert.equal((await write(90, 10)).receivedBytes, 10);
  const [first, second] = await Promise.allSettled([write(0, 50), write(49, 2)]);
  assert.equal(first.value.receivedBytes, 60);
  assert.equal(second.reason.status, 409);
  assert.equal(fs.statSync(store.partPath(uploadId)).size, 100);
  await assert.rejects(store.complete(roomId, uploadId, actor), { status: 400, message: /incomplete/ });
  assert.equal(fs.existsSync(store.partPath(uploadId)), false);
});

const longSamples = new Map();
function longSampleBytes(format) {
  if (!longSamples.has(format)) {
    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-uploads-long-'));
    const file = path.join(dir, `long.${format === 'mkv' ? 'mkv' : 'mp4'}`);
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x90:rate=24:duration=40',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=40',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-g',
        '48',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '32k',
        ...(format === 'faststart' ? ['-movflags', '+faststart'] : []),
        file,
      ],
      { windowsHide: true },
    );
    longSamples.set(format, fs.readFileSync(file));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return longSamples.get(format);
}

for (const [format, ending] of [
  ['faststart', 'complete'],
  ['faststart', 'cancel'],
  ['tail-moov', 'complete'],
  ['mkv', 'complete'],
]) {
  test(`a ${format} upload plays while it arrives, holds the room at its frontier and ${ending}s in place`, async t => {
    let clock = Date.now();
    const fx = await createFixture(t, { managed: {}, uploadsNow: () => clock });
    const host = await fx.login('host');
    const ws = await fx.connectWs(host);
    const roomId = (await ws.call('rooms.create', { args: { name: 'Arriving', visibility: 'public' } })).value.id;
    const viewerId = randomUUID();
    assert.equal((await ws.join(roomId, viewerId)).type, 'ack');
    const room = fx.app.watch.rooms.get(roomId);
    const command = (action, args = {}) =>
      ws.command(roomId, action, args, { epoch: fx.app.watch.viewEpoch(room), viewerId });
    const media = longSampleBytes(format);
    const base = `/api/watch/rooms/${roomId}/uploads`;
    const post = (suffix, data) =>
      fx.httpRequest('POST', base + suffix, {
        headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(data),
      });
    const job = (
      await post('/start', {
        fileName: format === 'mkv' ? 'Arriving.mkv' : 'Arriving.mp4',
        sizeBytes: media.length,
        addToQueue: true,
        requestId: randomUUID(),
      })
    ).json;
    const queue = fx.app.watch.roomState.queue;
    // A blocked upload's estimate rides along with its progress and ends once it can play.
    const listed = () => queue.list(roomId).items.find(entry => entry.id === job.queueEntryId);
    assert.ok(queue.updateUpload(roomId, job.queueEntryId, 'uploading', { progress: 1, readyIn: 90 }));
    assert.equal(listed().uploadReadyIn, 90);
    const step = Math.ceil(media.length / 20); // two media seconds per wall second
    let sent = 0;
    const putRange = (start, end) =>
      fx.httpRequest('PUT', `${base}/${job.uploadId}/chunk?offset=${start}`, {
        headers: fx.authHeaders(host, { 'Content-Type': 'application/octet-stream' }),
        body: media.subarray(start, end),
      });
    let stop = media.length;
    if (format !== 'faststart') {
      const { uploadIndexLayout } = require('../shared/upload-index.mjs');
      const layout = await uploadIndexLayout(format === 'mkv' ? 'mkv' : 'mp4', media.length, (start, end) =>
        media.subarray(start, end),
      );
      stop = layout.tail - 16384;
      assert.ok(stop > media.length / 2, 'fixture has a trailing index');
      assert.equal(job.sparse, true);
      const tail = await putRange(stop, media.length);
      assert.equal(tail.status, 200, JSON.stringify(tail.json));
      assert.equal(tail.json.receivedBytes, media.length - stop);
      assert.equal((await putRange(stop - 1, stop + 1)).status, 409);
    }
    let reply;
    const put = async end => {
      const res = await putRange(sent, end);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      reply = res.json;
      sent = end;
      clock += 1000;
    };
    // Sends one step of what the last reply asked for, as the browser does.
    const follow = async (size = step) => {
      const { start, end } = reply.next;
      const res = await putRange(start, Math.min(end, start + size));
      assert.equal(res.status, 200, JSON.stringify(res.json));
      reply = res.json;
      clock += 1000;
    };
    const until = async (check, what) => {
      const deadline = Date.now() + 8000;
      while (!check()) {
        assert.ok(Date.now() < deadline, what);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    // Keep the later 30 s seek outside the uploaded prefix even if the
    // background probe takes longer than ten chunks on a busy machine.
    while (sent < 10 * step && queue.getEntry(job.queueEntryId).uploadState !== 'arriving') {
      await put(Math.min(stop, sent + step));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await until(
      () => queue.getEntry(job.queueEntryId).uploadState === 'arriving',
      'the upload never became playable before its end',
    );
    assert.equal(listed().uploadReadyIn, undefined);
    // Saved promotion, listings and Downloads still see only finished files: the room's own
    // upload list shows it as arriving.
    assert.deepEqual(
      fx.app.roomUploads.list(roomId).uploads.map(item => [item.id, item.state]),
      [[job.uploadId, 'arriving']],
    );

    if (format === 'faststart' && ending === 'complete') {
      const original = job.queueEntryId;
      const attach = () => post('/' + job.uploadId + '/queue', {});
      const active = async () =>
        (await fx.httpRequest('GET', '/api/watch/uploads/intake?roomId=' + roomId, { headers: fx.authHeaders(host) }))
          .json.activeUploads;
      assert.equal((await command('queue.remove', { entryId: original })).type, 'ack');
      assert.deepEqual(queue.pending(roomId), []);
      assert.deepEqual(await active(), [{ uploadId: job.uploadId, queueEntryId: null }]);
      const [first, second] = await Promise.all([attach(), attach()]);
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.equal(second.status, 200, JSON.stringify(second.json));
      job.queueEntryId = first.json.queueEntryId;
      assert.notEqual(job.queueEntryId, original);
      assert.equal(second.json.queueEntryId, job.queueEntryId);
      assert.deepEqual(await active(), [{ uploadId: job.uploadId, queueEntryId: job.queueEntryId }]);
      assert.deepEqual(
        queue.pending(roomId).map(entry => [entry.id, entry.mediaId, entry.uploadState]),
        [[job.queueEntryId, job.uploadId, 'arriving']],
      );
    }
    assert.equal((await command('media.play')).type, 'ack');
    await until(() => room.media?.id === job.uploadId, 'the arriving upload did not load');
    assert.equal(queue.current(roomId).uploadState, 'arriving');
    const repeated = await post('/' + job.uploadId + '/queue', {});
    assert.equal(repeated.json.alreadyQueued, true);
    assert.equal(repeated.json.queueEntryId, job.queueEntryId);
    assert.deepEqual(queue.pending(roomId), []);
    assert.ok(room.media.ingest.live);
    const horizon = room.media.ingest.playableDuration();
    assert.ok(horizon > 2 && horizon < 40, `horizon ${horizon}`);
    assert.deepEqual(room.ingestAnchor.ranges[0], [0, horizon]);
    assert.equal(room.ingestAnchor.steerable, true);
    assert.equal((await command('media.seek.absolute', { seconds: 1 })).type, 'ack');

    // Reaching the frontier holds the whole room, not one viewer.
    await fx.app.watch.inRoom(room, () => {
      room.position = horizon - 1;
      fx.app.watch.reviewIngest(room);
    });
    assert.ok(room.ingestHold);
    assert.equal(room.state.paused, true);
    assert.equal(room.initialGate, false);
    assert.equal(room.ingestAnchor.rate, 0, 'a held room projects no growth');
    assert.equal((await command('media.play')).type, 'ack');
    assert.ok(room.ingestHold, 'play waits for the upload instead of resuming at the frontier');
    // While held, the published horizon still moves as more arrives, never ahead of it.
    const heldAnchor = room.ingestAnchor;
    // A fixed byte count may advance only one 2 s MKV cue. Cross the
    // 3 s publication threshold while leaving the room short of readiness.
    await put(room.media.ingest.index.bytesFor(horizon + 3));
    await until(() => room.ingestAnchor.ranges[0][1] > heldAnchor.ranges[0][1], 'the held horizon never moved');
    assert.ok(room.ingestHold);
    assert.equal(room.ingestAnchor.rate, 0);
    assert.ok(room.ingestAnchor.ranges[0][1] <= room.media.ingest.playableDuration());

    if (ending === 'complete') {
      // Seeking into a part not sent yet moves the wait there and asks the uploader for it.
      const target = 30;
      assert.equal(room.media.ingest.playableUntil(target), target, 'the target has not arrived');
      assert.ok(
        room.media.ingest.stretchStart(target) > room.media.ingest.file.coveredEnd(0) + 65536,
        `the target lies past a gap (playable to ${room.media.ingest.playableDuration()})`,
      );
      assert.equal((await command('media.seek.absolute', { seconds: target })).type, 'ack');
      assert.ok(room.ingestHold, 'the room waits at the target');
      assert.ok(Math.abs(room.position - target) < 0.01);
      // The reply to the chunk already on its way says where to go.
      await follow(1);
      // The in-order upload may already have reached a little past the target's seek point.
      assert.ok(reply.next.start >= room.media.ingest.stretchStart(target));
      assert.equal(reply.next.start, room.media.ingest.stretchEnd(target), 'the next chunk is where the room waits');
      while (reply.next.start >= room.media.ingest.stretchStart(target)) await follow();
      await until(() => !room.ingestHold, 'the hold did not release once the target arrived');
      assert.equal(room.initialGate, true, 'release starts everyone together through the readiness gate');
      assert.ok(Math.abs(room.position - target) < 0.01, 'the room plays from where it waited');
      assert.ok(sent < room.media.ingest.stretchStart(target), 'the part before the target is still missing');
      assert.ok(room.ingestAnchor.ranges.length >= 2, JSON.stringify(room.ingestAnchor.ranges));
      // With the target's stretch complete, the earliest gap fills in.
      assert.equal(reply.next.start, room.media.ingest.file.coveredEnd(0));
      while (reply.next) await follow();
      const completed = await post('/' + job.uploadId + '/complete', {});
      assert.equal(completed.status, 200, JSON.stringify(completed.json));
      await until(() => room.ingestAnchor === undefined, 'the finished upload still reports a horizon');
      assert.equal(queue.current(roomId).id, job.queueEntryId);
      assert.equal(queue.current(roomId).uploadState, undefined);
      assert.equal(room.media.id, job.uploadId);
      assert.equal(JSON.parse(room.media.sourceKey).length, 2);
      assert.equal(fx.app.roomUploads.list(roomId).uploads.length, 1);
    } else {
      const version = room.mediaVersion;
      const cancelled = await fx.httpRequest('DELETE', `${base}/${job.uploadId}`, { headers: fx.authHeaders(host) });
      assert.ok(cancelled.status < 300, JSON.stringify(cancelled.json));
      await until(() => room.media === undefined, 'the cancelled upload kept playing');
      assert.notEqual(room.mediaVersion, version);
      assert.match(room.autoplayError, /upload stopped/);
      const ended = queue.getEntry(job.queueEntryId);
      assert.equal(ended.state, 'history');
      assert.equal(ended.uploadState, 'failed');
      assert.deepEqual(
        queue.history(roomId).items.map(item => item.outcome),
        ['interrupted'],
      );
      assert.equal(room.ingestHold, undefined);
      assert.equal(room.initialGate, false);
    }
  });
}

test('cancel during a held Play now seek interrupts the unqueued upload once and advances both viewers', async t => {
  let clock = Date.now();
  const fx = await createFixture(t, { managed: {}, uploadsNow: () => clock });
  const { watch } = fx.app;
  watch.autoplayDelayMs = 150;
  const host = await fx.login('host');
  const ws = await fx.connectWs(host);
  const peer = await fx.connectWs(await fx.login('guest2'));
  const roomId = (await ws.call('rooms.create', { args: { name: 'Play now', visibility: 'public' } })).value.id;
  const viewerId = randomUUID();
  assert.equal((await ws.join(roomId, viewerId)).type, 'ack');
  assert.equal((await peer.join(roomId, randomUUID())).type, 'ack');
  const room = watch.rooms.get(roomId);
  const queue = watch.roomState.queue;
  const command = (action, args) => ws.command(roomId, action, args, { epoch: watch.viewEpoch(room), viewerId });
  const lineup = (action, item) =>
    ws.call('room.queue.command', {
      roomId,
      args: { action, expectedRevision: queue.summary(roomId).queueRevision, item: { ...item, type: 'movie' } },
    });
  assert.equal((await command('media.autoplay.set', { enabled: true })).type, 'ack');
  const next = await fx.uploadWholeFile(roomId, host, writeSampleMp4(fx.tmpDir, 'next.mp4'), 'Next.mp4');
  const bytes = longSampleBytes('faststart');
  const base = `/api/watch/rooms/${roomId}/uploads`;
  const start = await fx.httpRequest('POST', base + '/start', {
    headers: fx.authHeaders(host, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileName: 'Arriving.mp4', sizeBytes: bytes.length }),
  });
  assert.equal(start.status, 201);
  assert.equal(start.json.queueEntryId, undefined);
  const path = base + '/' + start.json.uploadId;
  const step = Math.ceil(bytes.length / 20);
  let item;
  for (let at = 0; at < bytes.length - step && !item; at += step) {
    const chunk = await fx.httpRequest('PUT', path + '/chunk?offset=' + at, {
      headers: fx.authHeaders(host, { 'Content-Type': 'application/octet-stream' }),
      body: bytes.subarray(at, at + step),
    });
    assert.equal(chunk.status, 200);
    if (chunk.json.playable) item = chunk.json.item;
    clock += 1000;
    if (!item) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(item);
  assert.equal((await lineup('playNow', item)).type, 'ack');
  assert.equal((await lineup('add', next.complete.json.item)).type, 'ack');
  assert.equal((await command('media.seek.absolute', { seconds: 33 })).type, 'ack');
  assert.ok(room.ingestHold);
  const version = room.mediaVersion;
  const cancel = await fx.httpRequest('DELETE', path, { headers: fx.authHeaders(host) });
  assert.equal(cancel.json.canceled, true);
  const deadline = Date.now() + 5000;
  while (room.media?.id !== next.complete.json.item.id) {
    assert.ok(Date.now() < deadline, 'autoplay did not leave the canceled upload');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(room.viewers.size, 2);
  assert.notEqual(room.mediaVersion, version);
  assert.equal(room.ingestHold, undefined);
  assert.equal(queue.current(roomId).mediaId, next.complete.json.item.id);
  assert.deepEqual(
    queue.history(roomId).items.map(entry => [entry.mediaId, entry.outcome]),
    [[item.id, 'interrupted']],
  );
});

test('upload selection keeps the first copy per destination and ignores unknown fingerprints', async () => {
  const { createUploadTransfers } = await import('../web/upload-transfers.js');
  const starts = [];
  const finished = Promise.withResolvers();
  const client = {
    requestJson: async () => ({}),
    uploadChunked: async ({ file }) => {
      starts.push(file.name);
      return {};
    },
  };
  const queue = createUploadTransfers({
    client,
    onChange() {},
    onSettled() {
      if (!queue.busy) finished.resolve();
    },
  });
  const room = { kind: 'room', roomId: 'one' };
  const file = name => new File(['same'], name);
  queue.add(file('first.mp4'), room);
  const duplicate = queue.add(file('second.mp4'), room);
  for (const libraryId of ['a', 'b'])
    queue.add(file(libraryId), { kind: 'library', target: { serverId: 's', libraryId } });
  for (const name of ['unknown-1', 'unknown-2']) {
    const unknown = file(name);
    unknown.slice = () => {
      throw new Error('read failed');
    };
    queue.add(unknown, room);
  }
  await finished.promise;
  assert.equal(duplicate.state, 'failed');
  assert.deepEqual(starts, ['first.mp4', 'a', 'b', 'unknown-1', 'unknown-2']);
});

test('deleting a saved upload forgets its file and completed actions only on its own server', async () => {
  const { createUploadTransfers } = await import('../web/upload-transfers.js');
  const finished = Promise.withResolvers();
  const queue = createUploadTransfers({
    client: {
      requestJson: async () => ({}),
      uploadChunked: async ({ file }) => ({ item: { serverId: file.name, id: 'clip' } }),
    },
    onChange() {},
    onSettled() {
      if (!queue.busy) finished.resolve();
    },
  });
  for (const serverId of ['one', 'two'])
    queue.add(new File([serverId], serverId), { kind: 'library', target: { serverId, libraryId: 'saved' } });
  await finished.promise;
  assert.equal(queue.list.length, 2);
  assert.equal(queue.localFile('one', 'clip').name, 'one');
  queue.forget('one', 'clip');
  assert.equal(queue.localFile('one', 'clip'), undefined);
  assert.deepEqual(
    queue.list.map(transfer => transfer.item.serverId),
    ['two'],
  );
});

test('a lost completion reply reconciles the published room upload by ID', async () => {
  const { createUploadTransfers } = await import('../web/upload-transfers.js');
  const finished = Promise.withResolvers();
  const item = { id: 'saved', serverId: 'room' };
  const queue = createUploadTransfers({
    client: {
      requestJson: async (path, options) => (options.method === 'DELETE' ? { item } : {}),
      uploadChunked: async ({ onStart, onVerifying }) => {
        onStart({ uploadId: item.id });
        onVerifying();
        throw new Error('lost reply');
      },
    },
    onChange() {},
    onSettled: finished.resolve,
  });
  queue.add(new File(['test'], 'film.mp4'), { kind: 'room', roomId: 'one' });
  const result = await finished.promise;
  assert.equal(result.state, 'done');
  assert.equal(result.item, item);
});

test('a failed preparation stops its media unless the failure hands it to the caller', async () => {
  const { prepareStream } = require('../server/media-delivery');
  const { PlaybackError } = require('../server/errors');
  for (const handedOver of [false, true]) {
    const stopped = [];
    const media = { tracks: { audio: [] }, selection: {}, hdrKind: 'sdr' };
    const provider = {
      pipeline: {
        qualityOptions: [{ id: '720p4' }],
        usableOutputs: async () => {
          throw Object.assign(new PlaybackError('No conversion'), handedOver ? { media } : {});
        },
      },
      source: async () => ({ media, detail: {} }),
      stop: async value => stopped.push(value),
    };
    await assert.rejects(prepareStream(provider, '1', '720p4'), /No conversion/);
    assert.deepEqual(stopped, handedOver ? [] : [media]);
  }
});
