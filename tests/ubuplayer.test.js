'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

const { createUbuPlayerAdapter } = require('../shared/sync/player-adapter.mjs');
const { mountModule } = require('./helpers/watch-module.js');
const {
  validFileRange,
  validDirectSdp,
  validateDirectIceConfig,
  sanitizeDirectIceServers,
  createDirectRetryController,
  createBandwidthLimiter,
  createDirectPeer,
  createDirectTransferManager,
  createRateMeter,
  fileContentTag,
  collectDirectPeerDiagnostics,
  buildDirectDiagnosticsReport,
} = require('../shared/direct-file.mjs');
const { createDirectCache } = require('../shared/direct-cache.mjs');
const {
  SWARM_PIECE_BYTES,
  createOriginSigner,
  createProgressiveOriginHasher,
  createOriginVerifier,
  encodeBitfield,
  decodeBitfield,
  validOriginPublicKey,
} = require('../shared/direct-integrity.mjs');
const { createDirectSwarmManager } = require('../shared/direct-swarm.mjs');

test('direct file reads stay within one UbuPlayer block and the selected file', () => {
  const block = 1024 * 1024;
  assert.ok(validFileRange(0, block, block + 1));
  assert.ok(validFileRange(block, block + 1, block + 1));
  for (const [start, end] of [
    [0, block + 1],
    [-1, 10],
    [3.5, 10],
    [4, 4],
    [block, block + 2],
    [0, '4'],
  ]) {
    assert.equal(validFileRange(start, end, block + 1), false);
  }
});

test('direct file signaling refuses relays, external discovery candidates and extra media sections', () => {
  const base = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  const candidate = 'a=candidate:1 1 udp 2122260223 device.local 48820 typ host\r\n';
  assert.ok(validDirectSdp(base + candidate));
  assert.equal(validDirectSdp(base), false);
  for (const extra of ['m=audio 9 RTP/AVP 0', candidate.replace('host', 'relay'), candidate.replace('host', 'srflx')]) {
    assert.equal(validDirectSdp(base + candidate + extra), false);
  }
});

function createMockDiskStore({ failQuotaAt = Infinity } = {}) {
  const blocks = new Map();
  const sessions = new Map();
  let storedBytes = 0;
  return {
    blocks,
    sessions,
    get storedBytes() {
      return storedBytes;
    },
    async putBlock(sessionId, fileKey, blockIdx, bytes) {
      const k = `${sessionId}\0${fileKey}\0${blockIdx}`;
      const prev = blocks.get(k);
      const nextBytes = storedBytes - (prev ? prev.byteLength : 0) + bytes.byteLength;
      if (nextBytes > failQuotaAt) {
        const err = new Error('Storage quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      blocks.set(k, bytes.slice());
      storedBytes = nextBytes;
    },
    async getBlock(sessionId, fileKey, blockIdx) {
      const val = blocks.get(`${sessionId}\0${fileKey}\0${blockIdx}`);
      return val ? val.slice() : null;
    },
    async deleteBlock(sessionId, fileKey, blockIdx) {
      const k = `${sessionId}\0${fileKey}\0${blockIdx}`;
      const prev = blocks.get(k);
      if (prev) {
        storedBytes -= prev.byteLength;
        blocks.delete(k);
      }
    },
    async deleteFile(sessionId, fileKey) {
      const prefix = `${sessionId}\0${fileKey}\0`;
      for (const [k, val] of [...blocks.entries()]) {
        if (k.startsWith(prefix)) {
          storedBytes -= val.byteLength;
          blocks.delete(k);
        }
      }
    },
    async deleteSession(sessionId) {
      const prefix = `${sessionId}\0`;
      for (const [k, val] of [...blocks.entries()]) {
        if (k.startsWith(prefix)) {
          storedBytes -= val.byteLength;
          blocks.delete(k);
        }
      }
      sessions.delete(sessionId);
    },
    async touchSession(sessionId, roomId, at) {
      sessions.set(sessionId, { sessionId, roomId, touchedAt: at });
    },
    async sweepStaleSessions(activeId, staleMs, at) {
      let removed = 0;
      for (const [sid, rec] of [...sessions.entries()]) {
        if (sid !== activeId && at - rec.touchedAt > staleMs) {
          await this.deleteSession(sid);
          removed++;
        }
      }
      return removed;
    },
    close() {},
  };
}

function createLoopbackRtcPair() {
  const validSdp =
    'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 1 device.local 5000 typ host\r\n';
  const endpoints = [];
  class FakeDataChannel {
    constructor(owner) {
      this.owner = owner;
      this.readyState = 'connecting';
      this.bufferedAmount = 0;
      this.bufferedAmountLowThreshold = 0;
      this.binaryType = 'arraybuffer';
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      this.onbufferedamountlow = null;
      this.sentMessages = [];
    }
    send(data) {
      if (this.readyState !== 'open') throw new Error('Channel not open');
      const payload =
        data instanceof Uint8Array
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data instanceof ArrayBuffer
            ? data.slice(0)
            : data;
      this.sentMessages.push(payload);
      const remote = this.owner.remote?.channel;
      queueMicrotask(() => {
        if (remote && remote.readyState === 'open') {
          remote.onmessage?.({ data: payload });
        }
      });
    }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      const remote = this.owner.remote?.channel;
      queueMicrotask(() => {
        if (remote && remote.readyState !== 'closed') {
          remote.readyState = 'closed';
          remote.onclose?.();
        }
      });
    }
  }
  class FakePeerConnection {
    constructor() {
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.iceGatheringState = 'complete';
      this.localDescription = null;
      this.remoteDescription = null;
      this.channel = null;
      this.remote = null;
      endpoints.push(this);
      if (endpoints.length === 2) {
        endpoints[0].remote = endpoints[1];
        endpoints[1].remote = endpoints[0];
      }
    }
    createDataChannel() {
      this.channel = new FakeDataChannel(this);
      return this.channel;
    }
    async createOffer() {
      return { type: 'offer', sdp: validSdp };
    }
    async createAnswer() {
      return { type: 'answer', sdp: validSdp };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      if (desc.type === 'answer' && this.remote) {
        queueMicrotask(() => {
          for (const ep of [this, this.remote]) {
            ep.connectionState = 'connected';
            ep.iceConnectionState = 'connected';
            ep.channel.readyState = 'open';
            ep.channel.onopen?.();
          }
        });
      }
    }
    close() {
      this.connectionState = 'closed';
      this.channel?.close();
    }
  }
  return { FakePeerConnection, endpoints };
}

function makePatternBlob(size, seed = 1) {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed * 17) & 0xff;
  return {
    size,
    buf,
    slice(start = 0, end = size) {
      const s = Math.max(0, Math.min(size, start));
      const e = Math.max(s, Math.min(size, end));
      const view = buf.slice(s, e);
      return { arrayBuffer: async () => view.buffer };
    },
  };
}

test('direct block cache tracks exact unique bytes, spills to bounded disk, evicts by priority on quota, and checks content tags', async () => {
  const blockSize = 16 * 1024;
  const disk = createMockDiskStore({ failQuotaAt: 6 * blockSize });
  const cache = createDirectCache({
    sessionId: 'sess-1',
    roomId: 'room-a',
    blockSize,
    maxMemoryBytes: 4 * blockSize,
    maxDiskBytes: 6 * blockSize,
    diskStore: disk,
  });

  const fileA = cache.getOrCreateFile('room-a:f1', 5 * blockSize + 1000, 'tag-a');
  const fileB = cache.getOrCreateFile('room-a:f2', 4 * blockSize, 'tag-b');
  cache.setPriorityOrder(['room-a:f1', 'room-a:f2']);

  // Duplicate putBlock must NOT inflate uniqueBytes.
  const b0 = new Uint8Array(blockSize).fill(1);
  const b1 = new Uint8Array(blockSize).fill(2);
  await fileA.putBlock(0, b0);
  await fileA.putBlock(0, b0);
  await fileA.putBlock(2, b1);
  assert.equal(fileA.uniqueBytes, 2 * blockSize);
  assert.deepEqual(fileA.getCachedRanges(), [
    [0, blockSize],
    [2 * blockSize, 3 * blockSize],
  ]);
  assert.equal(fileA.complete, false);

  // Fill remaining blocks of fileA (6 blocks total > RAM limit of 4 blocks, spills to disk).
  for (let i = 1; i < fileA.blockCount; i++) {
    if (fileA.hasBlock(i)) continue;
    const len = Math.min(blockSize, fileA.size - i * blockSize);
    await fileA.putBlock(i, new Uint8Array(len).fill(i + 10));
  }
  assert.equal(fileA.complete, true);
  assert.equal(fileA.uniqueBytes, fileA.size);
  assert.equal(fileA.percent, 100);
  assert.ok(cache.getStats().ramBytes <= 4 * blockSize, 'RAM stays bounded');

  // Evicted-from-RAM block still reads back cleanly from disk store.
  const readBack = await fileA.getBlock(0);
  assert.equal(readBack[0], 1);

  // Content tag mismatch replaces entry cleanly (never mixes bytes from a different file).
  const evicted = [];
  fileB.onEvict(blocks => evicted.push(...blocks));
  await fileB.putBlock(0, new Uint8Array(blockSize).fill(9));
  const fileBReplaced = cache.getOrCreateFile('room-a:f2', 4 * blockSize, 'tag-b-different');
  assert.equal(fileBReplaced.uniqueBytes, 0);

  // Same-size files with different bytes produce distinct room-scoped content tags.
  const blob1 = makePatternBlob(200 * 1024, 1);
  const blob2 = makePatternBlob(200 * 1024, 2);
  const tag1 = await fileContentTag(blob1, 'room-a');
  const tag2 = await fileContentTag(blob2, 'room-a');
  const tag1OtherRoom = await fileContentTag(blob1, 'room-b');
  assert.notEqual(tag1, tag2);
  assert.notEqual(tag1, tag1OtherRoom);

  await cache.clear();
  assert.equal(disk.storedBytes, 0);
  await cache.close();
});

test('multiplexed direct transfer deduplicates concurrent reads, survives replay and sender disconnect when complete, revokes per-share, and preloads queue in order', async () => {
  const blockSize = 16 * 1024;
  const blob1 = makePatternBlob(4 * blockSize + 512, 3);
  const blob2 = makePatternBlob(3 * blockSize, 7);
  const blob3 = makePatternBlob(2 * blockSize, 11);
  const [tag1, tag2, tag3] = await Promise.all([
    fileContentTag(blob1, 'r1'),
    fileContentTag(blob2, 'r1'),
    fileContentTag(blob3, 'r1'),
  ]);

  const { FakePeerConnection, endpoints } = createLoopbackRtcPair();
  const senderShares = new Map([
    ['share-1', { file: blob1, size: blob1.size, contentTag: tag1 }],
    ['share-2', { file: blob2, size: blob2.size, contentTag: tag2 }],
    ['share-3', { file: blob3, size: blob3.size, contentTag: tag3 }],
  ]);

  let senderPeer, receiverPeer;
  let openCount = 0;
  const bothOpen = new Promise(resolve => {
    const bump = () => {
      if (++openCount === 2) resolve();
    };
    senderPeer = createDirectPeer({
      role: 'sender',
      shares: senderShares,
      signal: sdp => void receiverPeer.accept(sdp),
      onOpen: bump,
      onFailure: () => {},
      RTCPeerConnectionImpl: FakePeerConnection,
    });
    receiverPeer = createDirectPeer({
      role: 'receiver',
      signal: sdp => void senderPeer.accept(sdp),
      onOpen: bump,
      onFailure: () => {},
      RTCPeerConnectionImpl: FakePeerConnection,
    });
  });
  await receiverPeer.offer();
  await bothOpen;

  const cache = createDirectCache({
    sessionId: 'rx-1',
    roomId: 'r1',
    blockSize,
    maxMemoryBytes: 64 * blockSize,
    diskStore: null,
  });
  const mgr = createDirectTransferManager({
    cache,
    roomId: 'r1',
    preloadEnabled: true,
    preloadBufferThresholdSec: 25,
    preloadMinAheadBytes: blockSize,
  });
  mgr.attachPeer('peer-sender', receiverPeer);
  const r1 = mgr.registerShare({ fileId: 'f1', shareId: 'share-1', senderPeerId: 'peer-sender', size: blob1.size });
  const r2 = mgr.registerShare({ fileId: 'f2', shareId: 'share-2', senderPeerId: 'peer-sender', size: blob2.size });
  mgr.registerShare({ fileId: 'f3', shareId: 'share-3', senderPeerId: 'peer-sender', size: blob3.size });
  mgr.setActiveFile('f1');
  mgr.setQueueOrder(['f2', 'f3']);

  // Concurrent overlapping reads of block 0 share a single wire get request.
  const [a, b] = await Promise.all([r1.read(0, 1024), r1.read(512, 2048)]);
  assert.deepEqual(a, blob1.buf.slice(0, 1024));
  assert.deepEqual(b, blob1.buf.slice(512, 2048));

  // Wait for active file f1 and queued f2/f3 to finish downloading over the single peer connection.
  for (let i = 0; i < 80; i++) {
    if (mgr.getFileStats('f1').complete && mgr.getFileStats('f2').complete && mgr.getFileStats('f3').complete) break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(mgr.getFileStats('f1').complete, true);
  assert.equal(mgr.getFileStats('f1').cachedBytes, blob1.size);
  assert.equal(mgr.getFileStats('f2').complete, true);
  assert.equal(mgr.getFileStats('f3').complete, true);

  // Preloaded queued file r2 reads locally with zero extra wire traffic.
  const sentBeforePreloadRead = endpoints[1].channel.sentMessages.length;
  assert.deepEqual(await r2.read(0, 2048), blob2.buf.slice(0, 2048));
  assert.equal(endpoints[1].channel.sentMessages.length, sentBeforePreloadRead);

  // Replay read of f1 performs ZERO additional wire requests.
  const sentBeforeReplay = endpoints[1].channel.sentMessages.length;
  const replayBytes = await r1.read(0, blob1.size);
  assert.deepEqual(replayBytes, blob1.buf);
  assert.equal(endpoints[1].channel.sentMessages.length, sentBeforeReplay);

  // Per-share revocation purges f2 immediately while f1 and f3 remain unaffected.
  senderShares.delete('share-2');
  senderPeer.setShares(senderShares);
  await mgr.revokeShare('f2', 'share-2');
  assert.equal(mgr.hasFile('f2'), false);
  await assert.rejects(
    () => receiverPeer.getRange('share-2', 0, 1024),
    err => err.code === 'revoked',
  );

  // Revoking and immediately re-registering the same fileId must not clobber the new share.
  senderShares.set('share-2b', { file: blob2, size: blob2.size, contentTag: tag2 });
  senderPeer.setShares(senderShares);
  mgr.registerShare({ fileId: 'f2', shareId: 'share-2', senderPeerId: 'peer-sender', size: blob2.size });
  const revokePending = mgr.revokeShare('f2', 'share-2');
  mgr.registerShare({ fileId: 'f2', shareId: 'share-2b', senderPeerId: 'peer-sender', size: blob2.size });
  await revokePending;
  assert.equal(mgr.hasFile('f2'), true);
  assert.equal(mgr.getFileStats('f2').shareId, 'share-2b');

  // Sender disconnects unexpectedly: complete f1 and f3 remain fully readable locally!
  mgr.detachPeer('peer-sender', { keepComplete: true });
  assert.equal(mgr.getFileStats('f1').status, 'complete');
  const afterDisconnect = await r1.read(blockSize, blockSize + 4096);
  assert.deepEqual(afterDisconnect, blob1.buf.slice(blockSize, blockSize + 4096));

  // Rate meter decays cleanly to 0 when idle.
  let fakeNow = 1000;
  const meter = createRateMeter({ windowMs: 2000, staleMs: 1500, now: () => fakeNow });
  meter.record(100000, 1000);
  fakeNow = 1500;
  assert.ok(meter.bytesPerSecond() > 0);
  fakeNow = 3500;
  assert.equal(meter.bytesPerSecond(), 0);

  senderPeer.close();
  receiverPeer.close();
  await mgr.close();
});

test('queue preloading shares peer slots once active title is buffered instead of starving until active finishes', async () => {
  const blockSize = 16 * 1024;
  const activeSize = 12 * blockSize;
  const nextSize = 4 * blockSize;
  const inflight = [];
  const requestedShares = [];

  // Deterministic controllable peer so we can inspect exact slot allocation per tick.
  const peer = {
    isOpen: true,
    isClosed: false,
    get inflightCount() {
      return inflight.length;
    },
    getStats: () => ({ status: 'connected', uploadBps: 0, downloadBps: 0, shareRates: new Map() }),
    async getMeta(shareId) {
      return {
        size: shareId === 'share-active' ? activeSize : nextSize,
        contentTag: `tag-${shareId}`,
      };
    },
    getRange(shareId, start, end, { signal } = {}) {
      requestedShares.push({ shareId, start, end });
      return new Promise((resolve, reject) => {
        const req = {
          shareId,
          start,
          end,
          aborted: false,
          complete() {
            const idx = inflight.indexOf(req);
            if (idx >= 0) inflight.splice(idx, 1);
            resolve(new Uint8Array(end - start).fill(shareId === 'share-active' ? 1 : 2));
          },
        };
        const onAbort = () => {
          req.aborted = true;
          const idx = inflight.indexOf(req);
          if (idx >= 0) inflight.splice(idx, 1);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        inflight.push(req);
      });
    },
  };

  const cache = createDirectCache({
    sessionId: 'rx-preload-slot',
    roomId: 'r-slot',
    blockSize,
    maxMemoryBytes: 32 * blockSize,
    diskStore: null,
  });
  const mgr = createDirectTransferManager({
    cache,
    roomId: 'r-slot',
    preloadEnabled: true,
    preloadBufferThresholdSec: 25,
    preloadMinAheadBytes: 2 * blockSize,
  });

  mgr.attachPeer('sender-1', peer);
  mgr.registerShare({ fileId: 'f-active', shareId: 'share-active', senderPeerId: 'sender-1', size: activeSize });
  mgr.registerShare({ fileId: 'f-next', shareId: 'share-next', senderPeerId: 'sender-1', size: nextSize });
  mgr.setActiveFile('f-active');
  mgr.setQueueOrder(['f-next']);

  const flush = async (turns = 6) => {
    for (let i = 0; i < turns; i++) await new Promise(r => setTimeout(r, 0));
  };

  // Phase 1: activeBufferedAheadSec = 0 (< 25s) -> active gets both slots, next gets 0.
  await flush();
  assert.equal(inflight.length, 2);
  assert.ok(inflight.every(r => r.shareId === 'share-active'));

  // Complete first 2 active blocks so cachedAheadBytes === 2 * blockSize (meeting preloadMinAheadBytes).
  inflight[0].complete();
  inflight[0].complete();
  await flush();
  assert.equal(mgr.getFileStats('f-active').cachedBytes, 2 * blockSize);
  assert.equal(mgr.getFileStats('f-active').complete, false);
  // Still below 25s playback buffer -> still no preload requests.
  assert.equal(
    requestedShares.filter(r => r.shareId === 'share-next').length,
    0,
    'preload must wait until active buffered seconds meet threshold',
  );
  assert.equal(inflight.length, 2);
  assert.ok(inflight.every(r => r.shareId === 'share-active'));

  // Phase 2: active playback buffer reaches 30s -> next title MUST begin preloading while active is still incomplete!
  mgr.setActiveBufferedAhead(30);
  await flush();
  // Release one of the two already-inflight active blocks; the freed slot must go to share-next, not active!
  inflight[0].complete();
  await flush();
  assert.equal(mgr.getFileStats('f-active').complete, false, 'active file is still incomplete');
  const activeInflight = inflight.filter(r => r.shareId === 'share-active');
  const nextInflight = inflight.filter(r => r.shareId === 'share-next');
  assert.equal(activeInflight.length, 1, 'active keeps 1 lookahead slot');
  assert.equal(nextInflight.length, 1, 'upcoming queue item receives 1 preload slot without starvation');

  // Complete the preload block and verify cachedBytes advances for f-next while f-active is still < 50%.
  nextInflight[0].complete();
  await flush();
  assert.equal(mgr.getFileStats('f-next').cachedBytes, blockSize);
  assert.ok(mgr.getFileStats('f-active').percent < 50);
  assert.equal(inflight.filter(r => r.shareId === 'share-next').length, 1);

  // Phase 3: if active buffer drops below threshold (e.g. stall/seek), preload is preempted and active reclaims both slots.
  mgr.setActiveBufferedAhead(5);
  await flush();
  assert.equal(inflight.filter(r => r.shareId === 'share-next').length, 0);
  assert.equal(inflight.filter(r => r.shareId === 'share-active').length, 2);

  await mgr.close();
});

test('registerShare preserves terminal failed status across ordinary room snapshots and resets only on explicit retry or new session', async () => {
  const blockSize = 16 * 1024;
  const cache = createDirectCache({
    sessionId: 'rx-retry-guard',
    roomId: 'r-retry',
    blockSize,
    maxMemoryBytes: 16 * blockSize,
    diskStore: null,
  });
  const mgr = createDirectTransferManager({ cache, roomId: 'r-retry' });

  // Register active file and seed one partial cached block to ensure partial data survives failure & retry.
  mgr.registerShare({
    fileId: 'f1',
    shareId: 'sh-1',
    senderPeerId: 'peer-a',
    senderName: 'Alice',
    size: 4 * blockSize,
  });
  const fh = cache.getFile('r-retry:f1');
  await fh.putBlock(0, new Uint8Array(blockSize).fill(42));
  assert.equal(mgr.getFileStats('f1').cachedBytes, blockSize);

  // Mark peer-a terminally failed.
  mgr.detachPeer('peer-a', {
    reason: 'No direct network path.',
    code: 'no-direct-path',
    stage: 'ice-gathering',
    retryable: false,
    keepComplete: true,
    failed: true,
  });
  assert.equal(mgr.getFileStats('f1').status, 'failed');
  assert.equal(mgr.getFileStats('f1').failureCode, 'no-direct-path');
  assert.equal(mgr.getFileStats('f1').cachedBytes, blockSize, 'partial cache preserved on failure');

  // Repeated ordinary room snapshots with the SAME (shareId, senderPeerId) must NOT reset failed -> waiting.
  let notifyCount = 0;
  const mgr2 = createDirectTransferManager({
    cache: createDirectCache({
      sessionId: 'rx-retry-guard-2',
      roomId: 'r-retry2',
      blockSize,
      maxMemoryBytes: 8 * blockSize,
      diskStore: null,
    }),
    roomId: 'r-retry2',
    onStats: () => {
      notifyCount++;
    },
  });
  mgr2.registerShare({ fileId: 'f1', shareId: 'sh-1', senderPeerId: 'peer-a', size: 2 * blockSize });
  mgr2.detachPeer('peer-a', { reason: 'ICE failed', code: 'ice-failed', stage: 'ice-checking', failed: true });
  const notifyBeforeSnapshots = notifyCount;
  for (let i = 0; i < 5; i++) {
    mgr2.registerShare({
      fileId: 'f1',
      shareId: 'sh-1',
      senderPeerId: 'peer-a',
      senderName: 'Alice',
      size: 2 * blockSize,
    });
  }
  assert.equal(mgr2.getFileStats('f1').status, 'failed');
  assert.equal(mgr2.getFileStats('f1').error, 'ICE failed');
  assert.equal(
    notifyCount,
    notifyBeforeSnapshots,
    'unchanged failed share snapshot does not churn stats notifications',
  );

  // Explicit resetFailure: true (user clicked Retry) resets failed -> waiting while preserving partial cache.
  mgr.registerShare({ fileId: 'f1', shareId: 'sh-1', senderPeerId: 'peer-a', size: 4 * blockSize, resetFailure: true });
  assert.equal(mgr.getFileStats('f1').status, 'waiting');
  assert.equal(mgr.getFileStats('f1').error, '');
  assert.equal(mgr.getFileStats('f1').cachedBytes, blockSize);

  // Mark failed again, then simulate a genuinely new sender peerId (sender reconnected) -> resets cleanly.
  mgr.detachPeer('peer-a', { reason: 'ICE failed', code: 'ice-failed', stage: 'ice-checking', failed: true });
  assert.equal(mgr.getFileStats('f1').status, 'failed');
  mgr.registerShare({ fileId: 'f1', shareId: 'sh-2', senderPeerId: 'peer-a-reconnected', size: 4 * blockSize });
  assert.equal(mgr.getFileStats('f1').status, 'waiting');
  assert.equal(mgr.getFileStats('f1').cachedBytes, blockSize);

  // Mark failed again, then simulate same peerId starting a brand-new shareId -> resets cleanly.
  mgr.detachPeer('peer-a-reconnected', {
    reason: 'ICE failed',
    code: 'ice-failed',
    stage: 'ice-checking',
    failed: true,
  });
  assert.equal(mgr.getFileStats('f1').status, 'failed');
  mgr.registerShare({ fileId: 'f1', shareId: 'sh-3', senderPeerId: 'peer-a-reconnected', size: 4 * blockSize });
  assert.equal(mgr.getFileStats('f1').status, 'waiting');

  await mgr.close();
  await mgr2.close();
});

test('createDirectRetryController separates terminal vs transient failures, applies bounded backoff, and isolates peers', () => {
  const timers = [];
  let nowMs = 1000;
  const ctrl = createDirectRetryController({
    maxRetries: 2,
    baseDelayMs: 500,
    maxDelayMs: 4000,
    jitterMs: 0,
    now: () => nowMs,
    setTimer(fn, ms) {
      const entry = { fn, ms, cancelled: false };
      timers.push(entry);
      return entry;
    },
    clearTimer(entry) {
      if (entry) entry.cancelled = true;
    },
  });

  // 1. Terminal failure on peer-a blocks auto-connect immediately with zero timers.
  const term = ctrl.recordFailure('peer-a', {
    failure: { code: 'ice-failed', stage: 'ice-checking', reason: 'Blocked', retryable: false },
    activeShareIds: ['sh-1'],
    onRetryReady: () => assert.fail('Terminal failure must not schedule auto-retry'),
  });
  assert.equal(term.terminal, true);
  assert.equal(timers.length, 0);
  assert.equal(ctrl.canAutoConnect('peer-a', ['sh-1']).allowed, false);
  // Adding a second queued share on the SAME failed peer must NOT defeat the failed-peer guard.
  assert.equal(ctrl.canAutoConnect('peer-a', ['sh-1', 'sh-2']).allowed, false);
  // Another eligible peer-b is completely unaffected by peer-a's failure.
  assert.equal(ctrl.canAutoConnect('peer-b', ['sh-b1']).allowed, true);
  // When sh-1 is stopped/gone and a genuinely new sh-3 appears, peer-a may make a fresh attempt.
  assert.equal(ctrl.canAutoConnect('peer-a', ['sh-3']).allowed, true);

  // 2. Transient failure on peer-b schedules bounded exponential backoff (500ms, then 1000ms), then turns terminal.
  const retryCalls = [];
  const t1 = ctrl.recordFailure('peer-b', {
    failure: { code: 'connection-lost', stage: 'connected', reason: 'Drop', retryable: true },
    activeShareIds: ['sh-b1'],
    onRetryReady: (pid, info) => retryCalls.push({ pid, ...info }),
  });
  assert.equal(t1.terminal, false);
  assert.equal(t1.attempt, 1);
  assert.equal(t1.delayMs, 500);
  assert.equal(ctrl.canAutoConnect('peer-b', ['sh-b1']).allowed, false);
  assert.equal(ctrl.canAutoConnect('peer-b', ['sh-b1']).state, 'backoff');

  // Fire timer 1 -> triggers retry 1.
  timers[0].fn();
  assert.equal(retryCalls.length, 1);
  assert.equal(retryCalls[0].attempt, 1);

  // Second transient failure -> 1000ms backoff.
  const t2 = ctrl.recordFailure('peer-b', {
    failure: { code: 'connection-lost', stage: 'connected', reason: 'Drop 2', retryable: true },
    activeShareIds: ['sh-b1'],
    onRetryReady: (pid, info) => retryCalls.push({ pid, ...info }),
  });
  assert.equal(t2.terminal, false);
  assert.equal(t2.attempt, 2);
  assert.equal(t2.delayMs, 1000);
  timers[1].fn();
  assert.equal(retryCalls.length, 2);

  // Third failure exhausts maxRetries=2 -> terminal, zero additional timers.
  const t3 = ctrl.recordFailure('peer-b', {
    failure: { code: 'connection-lost', stage: 'connected', reason: 'Drop 3', retryable: true },
    activeShareIds: ['sh-b1'],
    onRetryReady: () => assert.fail('Exhausted retries must not schedule another timer'),
  });
  assert.equal(t3.terminal, true);
  assert.equal(timers.length, 2);
  assert.equal(ctrl.canAutoConnect('peer-b', ['sh-b1']).allowed, false);

  // Explicit resetPeer (user clicks Retry) unlocks immediately.
  ctrl.resetPeer('peer-b');
  assert.equal(ctrl.canAutoConnect('peer-b', ['sh-b1']).allowed, true);

  // 3. Flapping connection (opens and immediately drops before stableAfterMs) still exhausts retries;
  // once stableAfterMs elapses, attempts reset cleanly.
  const flapTimers = [];
  const flapCtrl = createDirectRetryController({
    maxRetries: 1,
    baseDelayMs: 50,
    jitterMs: 0,
    stableAfterMs: 5000,
    setTimer(fn, ms) {
      const entry = { fn, ms, cancelled: false };
      flapTimers.push(entry);
      return entry;
    },
    clearTimer(entry) {
      if (entry) entry.cancelled = true;
    },
  });
  const f1 = flapCtrl.recordFailure('peer-c', {
    failure: { code: 'connection-lost', stage: 'connected', reason: 'Flap 1', retryable: true },
    activeShareIds: ['sh-c'],
    onRetryReady: () => {},
  });
  assert.equal(f1.terminal, false);
  flapTimers[0].fn();
  // Peer opens briefly, then drops BEFORE stability timer fires -> exhausts maxRetries=1!
  flapCtrl.recordOpen('peer-c');
  const stableTimer = flapTimers[1];
  assert.equal(stableTimer.ms, 5000);
  const f2 = flapCtrl.recordFailure('peer-c', {
    failure: { code: 'connection-lost', stage: 'connected', reason: 'Flap 2', retryable: true },
    activeShareIds: ['sh-c'],
    onRetryReady: () => assert.fail('Flapping peer must not loop past maxRetries'),
  });
  assert.equal(f2.terminal, true);
  assert.equal(stableTimer.cancelled, true);

  // Reset, fail once, reopen and let stability timer elapse -> attempts reset back to 0!
  flapCtrl.resetPeer('peer-c');
  flapCtrl.recordFailure('peer-c', {
    failure: { code: 'connection-lost', stage: 'connected', reason: 'Transient', retryable: true },
    activeShareIds: ['sh-c'],
    onRetryReady: () => {},
  });
  flapTimers[flapTimers.length - 1].fn();
  flapCtrl.recordOpen('peer-c');
  flapTimers[flapTimers.length - 1].fn(); // stability timer fires
  assert.equal(flapCtrl.getPeerState('peer-c'), null);

  ctrl.clearAll();
  flapCtrl.clearAll();
});

test('direct ICE config and SDP validation enforce host-only default, optional STUN direct-only mode, and strict relay rejection', () => {
  // Default / empty config -> host-only []
  assert.deepEqual(validateDirectIceConfig(undefined), { ok: true, iceServers: [] });
  assert.deepEqual(validateDirectIceConfig(''), { ok: true, iceServers: [] });
  assert.deepEqual(sanitizeDirectIceServers(null), []);

  // Valid STUN URLs (deduped, IPv4, hostname, IPv6)
  const valid = validateDirectIceConfig([
    'stun:stun.example.org:3478',
    'stuns:[2001:db8::1]:5349',
    'stun:stun.example.org:3478',
  ]);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.iceServers, [{ urls: 'stun:stun.example.org:3478' }, { urls: 'stuns:[2001:db8::1]:5349' }]);

  // Reject TURN, TURNS, credentials, invalid schemes, and >4 servers
  for (const bad of [
    ['turn:relay.example.org:3478'],
    ['turns:relay.example.org:5349'],
    [{ urls: 'stun:stun.example.org:3478', username: 'u', credential: 'p' }],
    ['https://example.org'],
    ['stun:a.invalid', 'stun:b.invalid', 'stun:c.invalid', 'stun:d.invalid', 'stun:e.invalid'],
  ]) {
    assert.equal(validateDirectIceConfig(bad).ok, false);
    assert.deepEqual(sanitizeDirectIceServers(bad), []);
  }

  // createDirectPeer refuses to instantiate with a TURN server
  assert.throws(
    () =>
      createDirectPeer({
        role: 'receiver',
        iceServers: ['turn:relay.example.org:3478'],
        signal: () => {},
        onFailure: () => {},
      }),
    err => err.code === 'relay-rejected',
  );

  // SDP validation: host-only default vs allowServerReflexive=true
  const base = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  const host = 'a=candidate:1 1 udp 2122260223 device.local 48820 typ host\r\n';
  const srflx = 'a=candidate:2 1 udp 1686052607 198.51.100.12 52110 typ srflx raddr 0.0.0.0 rport 0\r\n';
  const prflx = 'a=candidate:3 1 udp 1853824767 203.0.113.5 52111 typ prflx raddr 0.0.0.0 rport 0\r\n';
  const relay = 'a=candidate:4 1 udp 41885439 192.0.2.9 60000 typ relay raddr 198.51.100.12 rport 52110\r\n';

  assert.equal(validDirectSdp(base + host), true);
  assert.equal(validDirectSdp(base + host + srflx), false, 'default host-only mode rejects srflx');
  assert.equal(validDirectSdp(base + host + prflx), false, 'default host-only mode rejects prflx');
  assert.equal(validDirectSdp(base + host + srflx, { allowServerReflexive: true }), true);
  assert.equal(validDirectSdp(base + host + srflx + prflx, { allowServerReflexive: true }), true);
  assert.equal(
    validDirectSdp(base + host + srflx + relay, { allowServerReflexive: true }),
    false,
    'STUN mode still strictly rejects relay',
  );
});

test('direct peer bounds slow ICE gathering, rejects relayed selected pairs via getStats, and redacts raw IPs from diagnostics', async () => {
  const validHostSdp =
    'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 1 device.local 5000 typ host\r\n';
  let signaledSdp = '';
  let relayFailure = null;

  class SlowGatherAndStatsPC {
    constructor(cfg) {
      this.cfg = cfg;
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.iceGatheringState = 'gathering'; // Never fires complete on its own
      this.localDescription = null;
      this.channel = {
        readyState: 'connecting',
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        binaryType: 'arraybuffer',
        send() {},
        close() {
          this.readyState = 'closed';
        },
      };
    }
    createDataChannel() {
      return this.channel;
    }
    async createOffer() {
      return { type: 'offer', sdp: validHostSdp };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async getStats() {
      return new Map([
        [
          'lc1',
          {
            id: 'lc1',
            type: 'local-candidate',
            candidateType: 'srflx',
            protocol: 'udp',
            address: '198.51.100.42',
            port: 54321,
            networkType: 'wifi',
          },
        ],
        [
          'rc1',
          {
            id: 'rc1',
            type: 'remote-candidate',
            candidateType: 'host',
            protocol: 'udp',
            address: '2001:db8::9',
            port: 44444,
          },
        ],
        [
          'cp1',
          {
            id: 'cp1',
            type: 'candidate-pair',
            selected: true,
            state: 'succeeded',
            localCandidateId: 'lc1',
            remoteCandidateId: 'rc1',
            currentRoundTripTime: 0.0245,
            bytesSent: 4096,
            bytesReceived: 8192,
            requestsSent: 5,
            responsesReceived: 5,
          },
        ],
        [
          'dc1',
          {
            id: 'dc1',
            type: 'data-channel',
            label: 'uburoom-file',
            state: 'open',
            bytesSent: 2048,
            bytesReceived: 4096,
            messagesSent: 4,
            messagesReceived: 8,
          },
        ],
      ]);
    }
    close() {
      this.connectionState = 'closed';
    }
  }

  // 1. Bounded iceGatherTimeoutMs completes SDP signaling even if iceGatheringState stays 'gathering'.
  const peer = createDirectPeer({
    role: 'receiver',
    iceServers: ['stun:127.0.0.1:3478'],
    iceGatherTimeoutMs: 30,
    connectTimeoutMs: 5000,
    peerLabel: 'Alice',
    signal: sdp => {
      signaledSdp = sdp;
    },
    onFailure: () => {},
    RTCPeerConnectionImpl: SlowGatherAndStatsPC,
  });
  await peer.offer();
  assert.equal(signaledSdp, validHostSdp, 'bounded gather timeout still emits already-gathered direct SDP');

  // 2. Diagnostics report exposes rich stats without leaking any raw IP address, port, or SDP.
  const diag = await peer.getDiagnostics();
  const report = buildDirectDiagnosticsReport({ iceMode: 'stun', stunConfigured: true, peers: [diag] });
  const serialized = JSON.stringify(report);
  assert.equal(diag.isDirect, true);
  assert.equal(diag.selectedCandidate.localType, 'srflx');
  assert.equal(diag.selectedCandidate.remoteType, 'host');
  assert.equal(diag.selectedCandidate.localIpFamily, 'ipv4');
  assert.equal(diag.selectedCandidate.remoteIpFamily, 'ipv6');
  assert.equal(diag.transportProtocol, 'udp');
  assert.equal(diag.rttMs, 24.5);
  assert.equal(serialized.includes('198.51.100.42'), false, 'raw IPv4 must never appear in diagnostics');
  assert.equal(serialized.includes('2001:db8::9'), false, 'raw IPv6 must never appear in diagnostics');
  assert.equal(serialized.includes('54321'), false, 'raw port must never appear in diagnostics');
  assert.equal(serialized.includes('webrtc-datachannel'), false, 'raw SDP must never appear in diagnostics');
  peer.close();

  // 3. Post-open getStats() defense-in-depth rejects any connection that unexpectedly selects a relay pair.
  class RelayStatsPC extends SlowGatherAndStatsPC {
    constructor(cfg) {
      super(cfg);
      this.iceGatheringState = 'complete';
    }
    async getStats() {
      return new Map([
        ['lc1', { id: 'lc1', type: 'local-candidate', candidateType: 'relay', protocol: 'udp', address: '192.0.2.1' }],
        [
          'rc1',
          { id: 'rc1', type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '198.51.100.2' },
        ],
        [
          'cp1',
          {
            id: 'cp1',
            type: 'candidate-pair',
            selected: true,
            state: 'succeeded',
            localCandidateId: 'lc1',
            remoteCandidateId: 'rc1',
          },
        ],
      ]);
    }
  }
  let relayPcInstance = null;
  const relayPeer = createDirectPeer({
    role: 'receiver',
    signal: () => {},
    onFailure: (msg, detail) => {
      relayFailure = { msg, detail };
    },
    RTCPeerConnectionImpl: class extends RelayStatsPC {
      constructor(cfg) {
        super(cfg);
        relayPcInstance = this;
      }
    },
  });
  relayPcInstance.channel.readyState = 'open';
  relayPcInstance.channel.onopen();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(relayPeer.isClosed, true);
  assert.equal(relayFailure?.detail?.code, 'relay-rejected');

  // Verify standalone collectDirectPeerDiagnostics handles missing/null PC cleanly.
  const emptyDiag = await collectDirectPeerDiagnostics(null, { peerLabel: 'Offline', status: 'failed' });
  assert.equal(emptyDiag.statsAvailable, false);
  assert.equal(emptyDiag.isDirect, null);
});

test('direct swarm integrity: room-scoped SHA-256 and ECDSA hash pages reject tampering, forgeries, and cross-room replay', async () => {
  const payload = new Uint8Array(SWARM_PIECE_BYTES * 3 + 12345);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + (i >> 18) * 7 + 17) & 0xff;
  const blob = new Blob([payload]);

  const signer = await createOriginSigner();
  assert.equal(validOriginPublicKey(signer.originKey), true);
  assert.equal(validOriginPublicKey('not-a-valid-key'), false);

  const hasher = createProgressiveOriginHasher({ file: blob, shareId: 'share-room-a', signer });
  const page0 = await hasher.getHashPage(0);
  assert.ok(page0 && page0.p === 0 && page0.sp === 0 && page0.n === 4);

  const verifier = createOriginVerifier({
    shareId: 'share-room-a',
    fileSize: payload.byteLength,
    originKey: signer.originKey,
  });
  const ingestOk = await verifier.ingestHashPage(page0);
  assert.equal(ingestOk.ok, true);

  // Genuine piece verifies cleanly.
  const piece1 = payload.slice(SWARM_PIECE_BYTES, SWARM_PIECE_BYTES * 2);
  assert.equal((await verifier.verifyPiece(1, piece1)).ok, true);

  // Single flipped bit is rejected.
  const tampered = piece1.slice();
  tampered[100] ^= 0x01;
  assert.deepEqual(await verifier.verifyPiece(1, tampered), { ok: false, reason: 'hash-mismatch' });

  // Wrong piece index (piece-swap attack) is rejected.
  assert.deepEqual(await verifier.verifyPiece(2, piece1), { ok: false, reason: 'hash-mismatch' });

  // Cross-room replay with same originKey but different shareId is rejected.
  const otherRoomVerifier = createOriginVerifier({
    shareId: 'share-room-b',
    fileSize: payload.byteLength,
    originKey: signer.originKey,
  });
  assert.deepEqual(await otherRoomVerifier.ingestHashPage(page0), { ok: false, reason: 'invalid-signature' });

  // Forged page signed by an attacker keypair is rejected.
  const attackerSigner = await createOriginSigner();
  const attackerHasher = createProgressiveOriginHasher({ file: blob, shareId: 'share-room-a', signer: attackerSigner });
  const forgedPage = await attackerHasher.getHashPage(0);
  const freshVerifier = createOriginVerifier({
    shareId: 'share-room-a',
    fileSize: payload.byteLength,
    originKey: signer.originKey,
  });
  assert.deepEqual(await freshVerifier.ingestHashPage(forgedPage), { ok: false, reason: 'invalid-signature' });

  // Forwarded valid signed page from another peer verifies cleanly after origin stops.
  hasher.stop();
  const forwardedPage = verifier.getHashPage(0);
  assert.ok(forwardedPage);
  assert.equal((await freshVerifier.ingestHashPage(forwardedPage)).ok, true);
  assert.equal((await freshVerifier.verifyPiece(1, piece1)).ok, true);

  // Compact bitfield round-trip and malformed input rejection.
  const bits = new Uint8Array([1, 0, 1, 1, 0, 0, 0, 1, 1, 0]);
  const b64 = encodeBitfield(bits);
  assert.deepEqual(decodeBitfield(b64, 10), bits);
  assert.equal(decodeBitfield(b64, 24), null);
});

test('an active peer read survives a brief room reconnect only for the same grant', async t => {
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const signer = await createOriginSigner();
  const hasher = createProgressiveOriginHasher({ file: new Blob([bytes]), shareId: 'movie', signer });
  const page = await hasher.getHashPage(0);
  const share = {
    fileId: 'film',
    shareId: 'movie',
    originPeerId: 'host',
    originKey: signer.originKey,
    size: bytes.length,
  };
  async function interrupt(st, roomLost = true) {
    const manager = createDirectSwarmManager({ cache: createDirectCache({ diskStore: null }) });
    st.after(() => manager.close());
    const reader = manager.registerShare(share);
    const requested = Promise.withResolvers();
    manager.attachPeer('host', {
      isOpen: true,
      getHashPage: async () => page,
      getRange: (_, start, end, { signal }) =>
        new Promise((resolve, reject) => {
          requested.resolve();
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });
    manager.setActiveFile('film');
    const read = reader.read(0, bytes.length);
    let settled = false;
    read.then(
      () => (settled = true),
      () => (settled = true),
    );
    await requested.promise;
    if (roomLost) manager.onRoomConnectionLost();
    manager.detachPeer('host');
    await new Promise(setImmediate);
    assert.equal(settled, !roomLost, 'only a room reconnect should hold the read');
    return { manager, reader, read };
  }

  await t.test('reauthorize and retry the outstanding piece without reopening the player', async st => {
    const { manager, reader, read } = await interrupt(st);
    const renewed = { ...share, originPeerId: 'new-peer' };
    manager.reconcileIncomingShares(new Map([['film', { id: 'movie' }]]));
    assert.equal(manager.registerShare(renewed), reader);
    const requests = [];
    manager.attachPeer('new-peer', {
      isOpen: true,
      getHashPage: async () => page,
      getRange: async (...args) => {
        requests.push(args.slice(0, 3));
        return bytes.slice();
      },
    });
    assert.deepEqual(await read, bytes);
    assert.deepEqual(requests, [['movie', 0, bytes.length]]);
    assert.equal(manager.getFileStats('film').verifiedPieces, 1);
  });

  await t.test('a missed revocation cancels the read before a replacement can serve it', async st => {
    const { manager, read } = await interrupt(st);
    manager.reconcileIncomingShares(new Map([['film', { id: 'replacement' }]]));
    manager.registerShare({ ...share, shareId: 'replacement' });
    await assert.rejects(read, { code: 'closed' });
  });

  await t.test('disconnecting a file cancels its pending read', async st => {
    const { manager, read } = await interrupt(st);
    await manager.removeFile('film');
    await assert.rejects(read, { code: 'closed' });
  });

  await t.test('stopping the player cancels a pending read', async st => {
    const { reader, read } = await interrupt(st);
    reader.abort();
    await assert.rejects(read, { code: 'closed' });
  });

  await t.test('a peer departure without a room disconnect fails immediately', async st => {
    const { read } = await interrupt(st, false);
    await assert.rejects(read, { code: 'sender-unavailable' });
  });

  await t.test('room recovery expires even if no peer reappears', async st => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const { read } = await interrupt(st);
    st.mock.timers.tick(5000);
    await assert.rejects(read, { code: 'sender-unavailable' });
  });
});

test('a peer seek gets every requested piece before speculative transfer resumes', async t => {
  const payload = new Uint8Array(24 * SWARM_PIECE_BYTES);
  for (let i = 0; i < 24; i++) payload[i * SWARM_PIECE_BYTES] = i;
  const signer = await createOriginSigner();
  const hasher = createProgressiveOriginHasher({ file: new Blob([payload]), shareId: 'movie', signer });
  const manager = createDirectSwarmManager({ cache: createDirectCache({ diskStore: null }) });
  t.after(() => manager.close());
  const reader = manager.registerShare({
    fileId: 'film',
    shareId: 'movie',
    originPeerId: 'host',
    originKey: signer.originKey,
    originOnline: true,
    size: payload.byteLength,
  });
  const requests = [];
  manager.attachPeer('host', {
    isOpen: true,
    getHashPage: (_, page) => hasher.getHashPage(page),
    getRange: async (_, start, end) => {
      requests.push(start / SWARM_PIECE_BYTES);
      return payload.slice(start, end);
    },
  });
  await reader.probe();
  requests.length = 0;
  manager.setActiveFile('film');
  const start = 12 * SWARM_PIECE_BYTES;
  const end = 16 * SWARM_PIECE_BYTES;
  assert.deepEqual(await reader.read(start, end), payload.subarray(start, end));
  assert.deepEqual(requests.slice(0, 4), [12, 13, 14, 15]);
  await new Promise(setImmediate);
  assert.ok(requests.includes(16), 'the pump resumes once the range is complete');
});

test('direct swarm reduces origin upload across 4 peers, survives origin departure, rejects corrupt peers, and honors consent and eviction', async () => {
  // In-memory bidirectional DataChannel pair driving real createDirectPeer({ role: 'peer' }) instances.
  const validSdp =
    'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 1 127.0.0.1 9999 typ host\r\n';
  function createConnectedPeerPair({
    onControlA,
    onControlB,
    uploadLimiterA = null,
    uploadLimiterB = null,
    tamperB = null,
  }) {
    let chA;
    let chB;
    const makeChannel = onSend => ({
      readyState: 'connecting',
      binaryType: 'arraybuffer',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      onbufferedamountlow: null,
      send(data) {
        if (this.readyState !== 'open') return;
        onSend(data);
      },
      close() {
        this.readyState = 'closed';
      },
    });
    const deliver = (targetCh, data, tamperFn) => {
      queueMicrotask(() => {
        if (!targetCh || targetCh.readyState !== 'open') return;
        let out = data;
        if (data instanceof Uint8Array) {
          const copy = data.slice();
          if (tamperFn) tamperFn(copy);
          out = copy.buffer;
        }
        targetCh.onmessage?.({ data: out });
      });
    };
    chA = makeChannel(d => deliver(chB, d, null));
    chB = makeChannel(d => deliver(chA, d, tamperB));

    const makePcClass = ch =>
      class {
        constructor() {
          this.iceGatheringState = 'complete';
          this.connectionState = 'connected';
          this.iceConnectionState = 'connected';
          this.localDescription = { sdp: validSdp };
        }
        createDataChannel() {
          return ch;
        }
        async createOffer() {
          return { type: 'offer', sdp: validSdp };
        }
        async createAnswer() {
          return { type: 'answer', sdp: validSdp };
        }
        async setLocalDescription(desc) {
          this.localDescription = desc;
        }
        async setRemoteDescription() {}
        async getStats() {
          return new Map();
        }
        close() {
          ch.close();
        }
      };

    let peerA;
    let peerB;
    peerA = createDirectPeer({
      role: 'peer',
      initiator: true,
      signal: sdp => void peerB.accept(sdp),
      onControl: msg => onControlA?.(msg),
      onFailure: () => {},
      uploadLimiter: uploadLimiterA,
      RTCPeerConnectionImpl: makePcClass(chA),
    });
    peerB = createDirectPeer({
      role: 'peer',
      initiator: false,
      signal: sdp => void peerA.accept(sdp),
      onControl: msg => onControlB?.(msg),
      onFailure: () => {},
      uploadLimiter: uploadLimiterB,
      RTCPeerConnectionImpl: makePcClass(chB),
    });
    chA.readyState = 'open';
    chB.readyState = 'open';
    chA.onopen?.();
    chB.onopen?.();
    return { peerA, peerB };
  }

  async function waitUntil(cond, timeoutMs = 6000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (cond()) return;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.ok(cond(), 'Timed out waiting for swarm condition');
  }

  // Deterministic 16-piece (4 MiB) movie payload.
  const pieceCount = 16;
  const payload = new Uint8Array(SWARM_PIECE_BYTES * pieceCount);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 131 + (i >> 8)) & 0xff;
  const movieBlob = new Blob([payload]);
  const signer = await createOriginSigner();

  // --- A. 1 origin + 4 contributing peers: significant origin upload reduction ---
  const originMgr = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null, maxMemoryBytes: 8 * 1024 * 1024 }),
    roomId: 'room-1',
    localPeerId: 'origin',
    contributeEnabled: true,
  });
  originMgr.registerOriginShare({
    fileId: 'movie-1',
    shareId: 'share-1',
    file: movieBlob,
    signer,
    originPeerId: 'origin',
    originName: 'Origin',
  });

  const guestIds = ['g1', 'g2', 'g3', 'g4'];
  const guests = guestIds.map(id => {
    const cache = createDirectCache({ diskStore: null, maxMemoryBytes: 8 * 1024 * 1024 });
    const mgr = createDirectSwarmManager({
      cache,
      roomId: 'room-1',
      localPeerId: id,
      contributeEnabled: true,
    });
    mgr.setRoomPeers({ localPeerId: id, contributorIds: guestIds });
    mgr.setActiveFile('movie-1');
    mgr.registerShare({
      fileId: 'movie-1',
      shareId: 'share-1',
      originPeerId: 'origin',
      originName: 'Origin',
      originKey: signer.originKey,
      originOnline: true,
      size: payload.byteLength,
    });
    return { id, cache, mgr };
  });

  const allPeers = [];
  // Wire full peer-to-peer mesh among guests first, then connect origin to each guest.
  for (let i = 0; i < guests.length; i++) {
    for (let j = i + 1; j < guests.length; j++) {
      const a = guests[i];
      const b = guests[j];
      const { peerA, peerB } = createConnectedPeerPair({
        onControlA: msg => a.mgr.handlePeerControl(b.id, msg),
        onControlB: msg => b.mgr.handlePeerControl(a.id, msg),
      });
      allPeers.push(peerA, peerB);
      a.mgr.attachPeer(b.id, peerA);
      b.mgr.attachPeer(a.id, peerB);
    }
  }
  const originLinks = [];
  for (const g of guests) {
    const { peerA, peerB } = createConnectedPeerPair({
      onControlA: msg => originMgr.handlePeerControl(g.id, msg),
      onControlB: msg => g.mgr.handlePeerControl('origin', msg),
    });
    allPeers.push(peerA, peerB);
    originLinks.push(peerA);
    originMgr.attachPeer(g.id, peerA);
    g.mgr.attachPeer('origin', peerB);
  }

  await waitUntil(() => guests.every(g => g.mgr.hasCompleteCache('movie-1')));

  let totalOriginBytesSent = 0;
  for (const link of originLinks) totalOriginBytesSent += link.getStats().bytesSent;
  const totalDelivered = payload.byteLength * guests.length;
  // With 4 guests and deterministic striding, origin upload should be dramatically below 4x!
  assert.ok(
    totalOriginBytesSent < payload.byteLength * 2.0,
    `Expected origin upload < 2.0x (${payload.byteLength * 2}), got ${(totalOriginBytesSent / payload.byteLength).toFixed(2)}x`,
  );
  assert.ok(totalOriginBytesSent < totalDelivered * 0.5);

  for (const g of guests) {
    const st = g.mgr.getFileStats('movie-1');
    assert.equal(st.complete, true);
    assert.equal(st.verifiedPieces, pieceCount);
    assert.equal(st.corruptPiecesRejected, 0);
    assert.ok(st.peerBytesReceived > 0, `Guest ${g.id} should receive verified pieces from sibling peers`);
    const readBack = await g.mgr.getReader('movie-1').read(0, 64);
    assert.deepEqual(readBack, payload.subarray(0, 64));
  }

  for (const p of allPeers) p.close();
  await originMgr.close();
  for (const g of guests) await g.mgr.close();

  // --- B. Origin departure with collective completeness (neither guest has 100% alone) ---
  const smallCount = 8;
  const smallPayload = payload.subarray(0, SWARM_PIECE_BYTES * smallCount);
  const smallBlob = new Blob([smallPayload]);
  const signerB = await createOriginSigner();

  const origB = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null, maxMemoryBytes: 4 * 1024 * 1024 }),
    roomId: 'room-2',
    localPeerId: 'origin',
    contributeEnabled: true,
  });
  origB.registerOriginShare({
    fileId: 'film-b',
    shareId: 'share-b',
    file: smallBlob,
    signer: signerB,
    originPeerId: 'origin',
  });

  const peerX = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null, maxMemoryBytes: 4 * 1024 * 1024 }),
    roomId: 'room-2',
    localPeerId: 'peer-x',
    contributeEnabled: true,
  });
  const peerY = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null, maxMemoryBytes: 4 * 1024 * 1024 }),
    roomId: 'room-2',
    localPeerId: 'peer-y',
    contributeEnabled: true,
  });
  for (const [id, mgr] of [
    ['peer-x', peerX],
    ['peer-y', peerY],
  ]) {
    mgr.setRoomPeers({ localPeerId: id, contributorIds: ['peer-x', 'peer-y'] });
    mgr.registerShare({
      fileId: 'film-b',
      shareId: 'share-b',
      originPeerId: 'origin',
      originKey: signerB.originKey,
      originOnline: true,
      size: smallPayload.byteLength,
    });
  }
  // Connect X and Y to origin ONLY (not yet to each other) and let X fetch first half, Y fetch second half.
  const ox = createConnectedPeerPair({
    onControlA: m => origB.handlePeerControl('peer-x', m),
    onControlB: m => peerX.handlePeerControl('origin', m),
  });
  const oy = createConnectedPeerPair({
    onControlA: m => origB.handlePeerControl('peer-y', m),
    onControlB: m => peerY.handlePeerControl('origin', m),
  });
  origB.attachPeer('peer-x', ox.peerA);
  peerX.attachPeer('origin', ox.peerB);
  origB.attachPeer('peer-y', oy.peerA);
  peerY.attachPeer('origin', oy.peerB);

  // Demand-read disjoint halves on X [0..3] and Y [4..7].
  await peerX.getReader('film-b').read(0, SWARM_PIECE_BYTES * 4);
  await peerY.getReader('film-b').read(SWARM_PIECE_BYTES * 4, SWARM_PIECE_BYTES * 8);

  // Origin departs completely BEFORE X and Y have 100%!
  ox.peerA.close();
  ox.peerB.close();
  oy.peerA.close();
  oy.peerB.close();
  peerX.registerShare({
    fileId: 'film-b',
    shareId: 'share-b',
    originPeerId: '',
    originKey: signerB.originKey,
    originOnline: false,
    size: smallPayload.byteLength,
  });
  peerY.registerShare({
    fileId: 'film-b',
    shareId: 'share-b',
    originPeerId: '',
    originKey: signerB.originKey,
    originOnline: false,
    size: smallPayload.byteLength,
  });
  peerX.detachPeer('origin');
  peerY.detachPeer('origin');

  // While disconnected from each other and origin, X truthfully reports waiting-missing.
  assert.equal(peerX.hasCompleteCache('film-b'), false);
  assert.equal(peerX.getFileStats('film-b').status, 'waiting-missing');
  assert.equal(peerX.getFileStats('film-b').missingPieceCount, 4);

  // Connect X <-> Y: neither had 100%, collectively 100% -> both finish without origin!
  peerX.setActiveFile('film-b');
  peerY.setActiveFile('film-b');
  const xy = createConnectedPeerPair({
    onControlA: m => peerX.handlePeerControl('peer-y', m),
    onControlB: m => peerY.handlePeerControl('peer-x', m),
  });
  peerX.attachPeer('peer-y', xy.peerA);
  peerY.attachPeer('peer-x', xy.peerB);

  await waitUntil(() => peerX.hasCompleteCache('film-b') && peerY.hasCompleteCache('film-b'));
  assert.deepEqual(
    await peerX.getReader('film-b').read(SWARM_PIECE_BYTES * 7, SWARM_PIECE_BYTES * 7 + 64),
    smallPayload.subarray(SWARM_PIECE_BYTES * 7, SWARM_PIECE_BYTES * 7 + 64),
  );

  // --- C. Disable contribution mid-session + cache eviction broadcasts dont-have ---
  peerY.setContributeEnabled(false);
  const peerZ = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null, maxMemoryBytes: 512 * 1024 }), // only holds 2 blocks -> forces eviction!
    roomId: 'room-2',
    localPeerId: 'peer-z',
    contributeEnabled: true,
  });
  peerZ.registerShare({
    fileId: 'film-b',
    shareId: 'share-b',
    originPeerId: '',
    originKey: signerB.originKey,
    originOnline: false,
    size: smallPayload.byteLength,
  });
  const yz = createConnectedPeerPair({
    onControlA: m => peerY.handlePeerControl('peer-z', m),
    onControlB: m => peerZ.handlePeerControl('peer-y', m),
  });
  peerY.attachPeer('peer-z', yz.peerA);
  peerZ.attachPeer('peer-y', yz.peerB);
  await new Promise(r => setTimeout(r, 30));
  // Because peerY disabled contribution, peerZ cannot download from peerY (choked / up=false).
  assert.equal(peerZ.getFileStats('film-b').connectedSourceCount, 0);

  // Connect peerX (contributing) to peerZ, read 4 blocks so Z's 512 KiB RAM cache evicts older blocks and sends `dh`.
  const seenDh = [];
  const xz = createConnectedPeerPair({
    onControlA: m => {
      if (m.t === 'dh') seenDh.push(...m.list);
      peerX.handlePeerControl('peer-z', m);
    },
    onControlB: m => peerZ.handlePeerControl('peer-x', m),
  });
  peerX.attachPeer('peer-z', xz.peerA);
  peerZ.attachPeer('peer-x', xz.peerB);
  // Read 6 blocks (exceeds 4-block RAM budget of 1 MiB) so earlier blocks evict and broadcast `dh`.
  for (const b of [2, 3, 4, 5, 6, 7]) {
    await peerZ.getReader('film-b').read(SWARM_PIECE_BYTES * b, SWARM_PIECE_BYTES * (b + 1));
  }
  await waitUntil(() => seenDh.length > 0);
  assert.ok(seenDh.length >= 2, 'Cache eviction must broadcast dont-have to peers');

  // --- D. Corrupted piece rejection & recovery from healthy peer ---
  const peerVictim = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null, maxMemoryBytes: 4 * 1024 * 1024 }),
    roomId: 'room-2',
    localPeerId: 'victim',
    contributeEnabled: true,
  });
  peerVictim.registerShare({
    fileId: 'film-b',
    shareId: 'share-b',
    originPeerId: '',
    originKey: signerB.originKey,
    originOnline: false,
    size: smallPayload.byteLength,
  });
  // Connect a tampering peer (flips byte 0 of binary frames) first so it is tried first, then healthy peerX.
  const badLink = createConnectedPeerPair({
    onControlA: m => peerVictim.handlePeerControl('bad-peer', m),
    onControlB: m => peerX.handlePeerControl('victim-bad', m),
    tamperB: chunk => {
      chunk[0] ^= 0xff;
    },
  });
  const goodLink = createConnectedPeerPair({
    onControlA: m => peerVictim.handlePeerControl('peer-x', m),
    onControlB: m => peerX.handlePeerControl('victim-good', m),
  });
  peerX.attachPeer('victim-bad', badLink.peerB);
  peerVictim.attachPeer('bad-peer', badLink.peerA);
  await new Promise(r => setTimeout(r, 25));
  // First attempt against only the tampering peer must fail verification and record corrupt rejection!
  await assert.rejects(peerVictim.getReader('film-b').read(0, SWARM_PIECE_BYTES));
  assert.ok(peerVictim.getFileStats('film-b').corruptPiecesRejected >= 2, 'Bad peer gets 2 strikes and is banned');
  assert.equal(peerVictim.getFileStats('film-b').cachedBytes, 0, 'Corrupt piece is never cached');

  // Attach healthy peerX -> banned bad-peer is skipped, valid piece verifies and completes cleanly!
  peerX.attachPeer('victim-good', goodLink.peerB);
  peerVictim.attachPeer('peer-x', goodLink.peerA);
  await new Promise(r => setTimeout(r, 25));
  const verifiedBytes = await peerVictim.getReader('film-b').read(0, SWARM_PIECE_BYTES);
  assert.deepEqual(verifiedBytes, smallPayload.subarray(0, SWARM_PIECE_BYTES));
  assert.equal(peerVictim.getFileStats('film-b').cachedBytes, SWARM_PIECE_BYTES);

  // Verify explicit revokeShare deletes cache and refuses further reads.
  await peerX.revokeShare('film-b', 'share-b');
  assert.equal(peerX.getFileStats('film-b'), null);

  // Y missed the revoke while disconnected. A surviving offline grant keeps
  // its complete copy, but the next empty roster must retire even a held reader.
  const heldReader = peerY.getReader('film-b');
  const offlineGrant = new Map([['film-b', { id: 'share-b', source: '' }]]);
  assert.deepEqual(peerY.reconcileIncomingShares(offlineGrant), []);
  assert.equal(heldReader.complete, true);
  assert.deepEqual(await heldReader.read(0, 32), smallPayload.subarray(0, 32));
  assert.deepEqual(peerY.reconcileIncomingShares(new Map()), ['film-b']);
  assert.equal(peerY.getFileStats('film-b'), null);
  assert.equal(heldReader.complete, false);
  await assert.rejects(heldReader.read(0, 32), /closed/);
  assert.deepEqual(peerY.reconcileIncomingShares(new Map()), []);

  // A new grant at the same file ID also retires the old transfer, even when
  // incomplete. Sender-owned files are not receiver cache entries.
  const replacement = new Map([['film-b', { id: 'share-new' }]]);
  assert.deepEqual(peerVictim.reconcileIncomingShares(replacement), ['film-b']);
  assert.equal(peerVictim.getFileStats('film-b'), null);
  assert.deepEqual(origB.reconcileIncomingShares(new Map()), []);

  for (const link of [xy, yz, xz, badLink, goodLink]) {
    link.peerA.close();
    link.peerB.close();
  }

  // --- E. A queued file larger than the cache: preloading starts by itself, fills the cache and stops ---
  const bigOrigin = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null }),
    roomId: 'room-3',
    localPeerId: 'origin',
  });
  bigOrigin.registerOriginShare({
    fileId: 'big',
    shareId: 'share-big',
    file: movieBlob,
    signer,
    originPeerId: 'origin',
  });
  const small = createDirectSwarmManager({
    cache: createDirectCache({ diskStore: null, maxMemoryBytes: SWARM_PIECE_BYTES * 8 }),
    roomId: 'room-3',
    localPeerId: 'small',
    contributeEnabled: true,
  });
  small.registerShare({
    fileId: 'big',
    shareId: 'share-big',
    originPeerId: 'origin',
    originKey: signer.originKey,
    originOnline: true,
    size: payload.byteLength,
  });
  small.setQueueOrder(['big']);
  const bigLink = createConnectedPeerPair({
    onControlA: m => bigOrigin.handlePeerControl('small', m),
    onControlB: m => small.handlePeerControl('origin', m),
  });
  bigOrigin.attachPeer('small', bigLink.peerA);
  small.attachPeer('origin', bigLink.peerB);
  await waitUntil(() => small.getFileStats('big').cachedBytes >= SWARM_PIECE_BYTES * 5);
  await new Promise(r => setTimeout(r, 200));
  assert.ok(
    bigLink.peerA.getStats().bytesSent <= SWARM_PIECE_BYTES * 8,
    'nothing already cached is evicted to preload more',
  );
  // As the active file it still plays through to the end, displacing what is behind.
  small.setActiveFile('big');
  for (let b = 0; b < pieceCount; b++)
    assert.deepEqual(
      await small.getReader('big').read(SWARM_PIECE_BYTES * b, SWARM_PIECE_BYTES * (b + 1)),
      payload.subarray(SWARM_PIECE_BYTES * b, SWARM_PIECE_BYTES * (b + 1)),
    );
  await new Promise(r => setTimeout(r, 200));
  assert.ok(bigLink.peerA.getStats().bytesSent <= payload.byteLength * 2, 'playback does not refetch in a loop');

  // --- F. Stopping uploads answers every queued request, so none waits for its timeout ---
  let releaseRead;
  const gate = new Promise(resolve => (releaseRead = resolve));
  const queueLink = createConnectedPeerPair({});
  const slowShare = {
    size: payload.byteLength,
    readRange: async (a, b) => (await gate, payload.slice(a, b)),
    getHashPage: async () => null,
  };
  queueLink.peerA.setShares(new Map([['slow', slowShare]]));
  const first = queueLink.peerB.getRange('slow', 0, SWARM_PIECE_BYTES).catch(error => error);
  const queued = [
    queueLink.peerB.getRange('slow', 0, SWARM_PIECE_BYTES),
    queueLink.peerB.getHashPage('slow', 0),
    queueLink.peerB.getMeta('slow'),
  ].map(request => request.then(() => 'answered').catch(error => error.code));
  await new Promise(r => setTimeout(r, 25));
  queueLink.peerA.cancelQueuedUploads('slow');
  assert.deepEqual(await Promise.all(queued), ['revoked', 'revoked', 'revoked']);
  releaseRead();
  await first;
  for (const link of [bigLink, queueLink]) {
    link.peerA.close();
    link.peerB.close();
  }
  await bigOrigin.close();
  await small.close();
  await origB.close();
  await peerX.close();
  await peerY.close();
  await peerZ.close();
  await peerVictim.close();
});

test('createBandwidthLimiter paces real peer upload throughput and releases immediately when uncapped', async () => {
  const limiter = createBandwidthLimiter(256 * 1024); // 256 KiB/s
  assert.equal(limiter.limit, 256 * 1024);
  const t0 = performance.now();
  // Consume 6 x 16 KiB = 96 KiB (burst ~25.6 KiB -> remaining ~70.4 KiB -> >= ~240 ms)
  for (let i = 0; i < 6; i++) {
    await limiter.consume(16 * 1024);
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed >= 200, `Expected throttled duration >= 200ms, got ${elapsed.toFixed(1)}ms`);

  // Removing the cap immediately releases any waiting send.
  const t1 = performance.now();
  const pending = limiter.consume(512 * 1024);
  setTimeout(() => limiter.setLimit(0), 25);
  await pending;
  assert.ok(performance.now() - t1 < 250, 'Uncapping limiter should wake pending waiters promptly');
});

// Bit-writer + Annex B emulation-prevention byte injector for building exact HEVC NAL 62 RPU payloads.
class BitBuilder {
  constructor() {
    this.bits = [];
  }
  u(val, n) {
    const unsigned = val >>> 0;
    for (let i = n - 1; i >= 0; i--) this.bits.push((unsigned >>> i) & 1);
  }
  s(val, n) {
    const unsigned = val < 0 ? 2 ** n + val : val;
    for (let i = n - 1; i >= 0; i--) {
      this.bits.push(Math.floor(unsigned / 2 ** i) & 1);
    }
  }
  ue(val) {
    const v = val + 1;
    const len = 31 - Math.clz32(v);
    for (let i = 0; i < len; i++) this.bits.push(0);
    this.u(v, len + 1);
  }
  se(val) {
    const codeNum = val <= 0 ? -2 * val : 2 * val - 1;
    this.ue(codeNum);
  }
  toBytesWithEpb() {
    // Append trailing RBSP stop bit + zero padding
    this.bits.push(1);
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    const rbsp = new Uint8Array(this.bits.length / 8);
    for (let i = 0; i < rbsp.length; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | this.bits[i * 8 + j];
      rbsp[i] = b;
    }
    // Keep 2-byte HEVC NAL header raw, apply EPB escaping to RBSP body
    const out = [rbsp[0], rbsp[1]];
    let zeros = 0;
    for (let i = 2; i < rbsp.length; i++) {
      const byte = rbsp[i];
      if (zeros === 2 && byte <= 3) {
        out.push(0x03);
        zeros = 0;
      }
      out.push(byte);
      zeros = byte === 0 ? zeros + 1 : 0;
    }
    return new Uint8Array(out);
  }
}

test('native rate corrections round off a phase jump while preserving continuous channels and timing', async () => {
  const { NativeAudioJoin } = await import('../web/native-audio-worklet.js');
  for (const sampleRate of [44100, 48000, 96000]) {
    const join = new NativeAudioJoin(sampleRate);
    const frames = 4096;
    const edge = 1024;
    const channels = [440, 9000, 550, 0, 220, 440];
    const input = channels.map((hz, c) =>
      Float32Array.from({ length: frames }, (_, i) => {
        const phase = hz * (i - edge) * ((2 * Math.PI) / sampleRate);
        // A rate join on a block boundary and one in the middle of a later block.
        const jump = (c === 0 && i >= edge) || (c === 5 && i >= edge + 189);
        return hz ? 0.2 * Math.cos(phase + (jump ? Math.PI : 0)) : 0;
      }),
    );
    const output = channels.map(() => new Float32Array(frames));
    for (let start = 0; start < frames; start += 128) {
      if (start === edge) join.arm();
      const block = a => a.subarray(start, start + 128);
      join.process(input.map(block), output.map(block));
    }
    assert.ok(join.delay / sampleRate < 0.004);
    for (const [c, samples] of output.entries()) {
      const aligned = samples.subarray(join.delay);
      const original = input[c].subarray(0, aligned.length);
      if (c !== 0 && c !== 5) {
        assert.deepEqual(aligned, original);
        continue;
      }
      const at = c === 0 ? edge : edge + 189;
      const bend = values => {
        let peak = 0;
        for (let i = 2; i < values.length; i++)
          peak = Math.max(peak, Math.abs(values[i] - 2 * values[i - 1] + values[i - 2]));
        return peak;
      };
      assert.ok(bend(original) > 0.005);
      assert.ok(bend(aligned) < 0.005);
      const margin = Math.ceil(sampleRate * 0.002);
      assert.deepEqual(aligned.subarray(0, at - margin), original.subarray(0, at - margin));
      assert.deepEqual(aligned.subarray(at + margin), original.subarray(at + margin));
      const window = aligned.subarray(at - margin, at + margin);
      assert.ok(Math.sqrt(window.reduce((sum, x) => sum + x * x, 0) / window.length) > 0.1);
    }
  }
});

test('an Original to HLS fade limits cancellation between delayed copies of the same tone', () => {
  const { nativeVideoFade } = require('../web/watch/preferences.js');
  const now = 11;
  const [start, end] = nativeVideoFade(now);
  const delivered = now + 0.02;
  assert.ok(start.at >= delivered, 'a 20 ms delay must not start the mixer partway through the fade');
  assert.ok(end.at > start.at);
  assert.deepEqual([start.previous, start.next, end.previous, end.next], [1, 0, 0, 1]);
  const hz = 440;
  for (const rate of [44100, 48000]) {
    // The same recording can arrive in phase, exactly opposed, or a few ms apart.
    for (const delay of [0, 0.5 / hz, 0.008, 0.019]) {
      let quiet = 0,
        longest = 0,
        energy = 0,
        bend = 0;
      let a = 0,
        b = 0;
      const tone = t => 0.07 * Math.cos(2 * Math.PI * hz * t);
      for (let i = 0; i < rate * (end.at - start.at + 0.04); i++) {
        const t = i / rate - 0.02;
        const progress = Math.max(0, Math.min(1, t / (end.at - start.at)));
        const gain = key => start[key] * (1 - progress) + end[key] * progress;
        const value = gain('previous') * tone(t) + gain('next') * tone(t - delay);
        if (i >= 2) bend = Math.max(bend, Math.abs(value - 2 * b + a));
        a = b;
        b = value;
        energy += value * value;
        if ((i + 1) % 128 === 0) {
          quiet = Math.sqrt(energy / 128) < 0.01 ? quiet + 128 : 0;
          longest = Math.max(longest, quiet);
          energy = 0;
        }
      }
      assert.ok(longest / rate <= 0.02, `${(longest * 1000) / rate} ms of cancellation`);
      assert.ok(bend < 0.005);
    }
  }
});

test('native audio smooths abrupt volume changes while preserving the levels on both sides', async () => {
  const { NativeAudioJoin } = await import('../web/native-audio-worklet.js');
  for (const [from, to] of [
    [0.3, 0.67],
    [0.67, 0.3],
  ]) {
    const join = new NativeAudioJoin(48000);
    const edge = 1024;
    const input = Float32Array.from(
      { length: 2048 },
      (_, i) => (i < edge ? from : to) * 0.125 * Math.cos((2 * Math.PI * 440 * (i - edge)) / 48000),
    );
    const output = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 128) {
      if (i === edge) join.arm();
      join.process([input.subarray(i, i + 128)], [output.subarray(i, i + 128)]);
    }
    const aligned = output.subarray(join.delay);
    assert.ok(Math.abs(input[edge] - input[edge - 1]) > 0.04);
    for (let i = 2; i < aligned.length; i++)
      assert.ok(Math.abs(aligned[i] - 2 * aligned[i - 1] + aligned[i - 2]) < 0.005);
    assert.deepEqual(aligned.subarray(0, edge - 96), input.subarray(0, edge - 96));
    assert.deepEqual(aligned.subarray(edge + 96), input.subarray(edge + 96, aligned.length));
  }
});

test('native audio passes sharp edits unchanged outside the correction window', async () => {
  const { NativeAudioJoin } = await import('../web/native-audio-worklet.js');
  const join = new NativeAudioJoin(48000);
  const samples = new Float32Array(6000);
  samples.fill(0.3, 128, 511);
  samples.fill(-0.8, 5200, 5201);
  const output = new Float32Array(samples.length);
  join.process([samples.subarray(0, 768)], [output.subarray(0, 768)]);
  join.arm();
  join.process([samples.subarray(768)], [output.subarray(768)]);
  assert.deepEqual(output.subarray(join.delay), samples.subarray(0, -join.delay));
});

test('native audio drains once and forgets removed channels when the layout changes', async () => {
  const { NativeAudioJoin } = await import('../web/native-audio-worklet.js');
  const join = new NativeAudioJoin(48000);
  const render = (input, channels) => {
    const output = Array.from({ length: channels }, () => new Float32Array(128));
    join.process(input, output);
    return output;
  };
  const left = new Float32Array(128).fill(0.25);
  const right = new Float32Array(128).fill(-0.5);
  const silent = new Float32Array(128);
  render([left, right], 2);
  render([left], 1);
  assert.deepEqual(render([left, silent], 2), [left, silent]);
  assert.deepEqual(render([], 2), [left, silent]);
  assert.deepEqual(render([], 2)[0].subarray(0, join.delay - 128), left.subarray(0, join.delay - 128));
  assert.deepEqual(render([], 2), [silent, silent]);
  assert.deepEqual(render([left, right], 2), [silent, silent]);
});

test('UbuPlayerAudioCore keeps 5.1 channels discrete through WSOLA stretching and limits them together', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const sr = 48000;
  // Front left, centre and right surround carry tones; front right, LFE and left surround are silent.
  const tones = [300, 0, 500, 0, 0, 800];
  const input = tones.map(f => {
    const plane = new Float32Array(sr * 2);
    for (let i = 0; f && i < plane.length; i++) plane[i] = 0.5 * Math.sin((2 * Math.PI * f * i) / sr);
    return plane;
  });
  const power = (plane, f) => {
    const coeff = 2 * Math.cos((2 * Math.PI * f) / sr);
    let s1 = 0;
    let s2 = 0;
    for (let i = 4800; i < plane.length; i++) {
      const v = plane[i] + coeff * s1 - s2;
      s2 = s1;
      s1 = v;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  };
  const renderSecond = core => {
    const out = tones.map(() => new Float32Array(sr));
    for (let off = 0; off < sr; off += 128) core.render(out.map(p => p.subarray(off, off + 128)));
    return out;
  };

  for (const rate of [1, 1.03, 0.97]) {
    const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 6 });
    core.reset(0, { seekGen: 1, audioGen: 1 });
    core.push(input, 0);
    core.setRate(rate);
    core.playing = true;
    const out = renderSecond(core);
    out.forEach((plane, c) => {
      if (!tones[c]) {
        assert.ok(
          plane.every(v => v === 0),
          `${rate}x: silent channel ${c} stays silent`,
        );
        return;
      }
      const own = power(plane, tones[c]);
      for (const f of tones) {
        if (f && f !== tones[c]) assert.ok(power(plane, f) < own * 0.05, `${rate}x: channel ${c} picked up ${f} Hz`);
      }
    });
    assert.ok(Math.abs(core.currentMediaSample - sr * rate) < 1200, `${rate}x media clock`);
  }

  // A centre peak pulls every channel down by the same gain, so the image does not shift.
  const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 6 });
  core.reset(0, { seekGen: 1, audioGen: 1 });
  const loud = tones.map((_, c) => new Float32Array(4800).fill(c === 2 ? 1.6 : 0.4));
  core.push(loud, 0);
  core.playing = true;
  const out = tones.map(() => new Float32Array(2048));
  core.render(out);
  const i = 2000;
  assert.ok(Math.abs(out[2][i]) <= core.limiterCeiling + 1e-6, 'centre held at the ceiling');
  assert.ok(Math.abs(out[0][i] / out[2][i] - 0.25) < 1e-6, 'front keeps its level relative to the centre');
  assert.ok(Math.abs(out[5][i] / out[2][i] - 0.25) < 1e-6, 'surround keeps its level relative to the centre');
});

test('a late track switch keeps playing buffered sound when only a few new samples remain', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const core = new UbuPlayerAudioCore({ channels: 1, capacityFrames: 8192 });
  const out = new Float32Array(1024);
  core.reset(0, { seekGen: 1, audioGen: 1 });
  core.push([new Float32Array(4096).fill(0.25)], 0);
  core.playing = true;
  core.render([out]);
  core.switchTrack(1, 2);
  // Only 32 samples of this batch are still ahead of the output head.
  core.push([new Float32Array(1056).fill(0.5)], 0);
  assert.equal(core.render([out]).underrun, false);
  assert.ok(out.every(x => x === 0.25));
  core.push([new Float32Array(4096).fill(0.5)], 1056);
  assert.equal(core.render([out]).underrun, false);
  assert.equal(out.at(-1), 0.5);
  assert.equal(core.currentMediaSample, 3072 - core.limiterDelayFrames);
  core.switchTrack(1, 3);
  core.push([new Float32Array(256).fill(0.75)], 3072, true);
  assert.equal(core.trackPending, false, 'the last batch has no successor to wait for');
  assert.equal(core.availableFrames, 256);
});

test('a live track handoff retains queued sound until the replacement catches the running output head', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const core = new UbuPlayerAudioCore({ channels: 1, capacityFrames: 4096 });
  const render = frames => {
    const samples = new Float32Array(frames);
    assert.equal(core.render([samples]).underrun, false);
    return samples;
  };
  core.reset(48000, { seekGen: 3, audioGen: 7 });
  core.push([new Float32Array(4800).fill(0.25)], 48000);
  core.playing = true;
  render(512);
  core.switchTrack(3, 8);
  assert.ok(
    render(512).every(x => x === 0.25),
    'outgoing audio continues while the decoder opens',
  );
  core.push([new Float32Array(512).fill(0.5)], 48000);
  assert.ok(
    render(512).every(x => x === 0.25),
    'a late batch entirely behind the playhead cannot displace sound',
  );
  core.push([new Float32Array(4096).fill(0.5)], 49024);
  const switched = render(1024);
  assert.ok(
    switched.every(x => x >= 0.25 && x <= 0.5),
    'no inserted silence',
  );
  assert.ok(
    switched.some(x => x > 0.25 && x < 0.5),
    'the handoff blends the two waveforms',
  );
  assert.equal(switched.at(-1), 0.5);
  assert.equal(core.currentMediaSample, 48000 + 2560 - core.limiterDelayFrames);
  assert.equal(core.pendingFrames, 0, 'queued overflow from the previous track is gone');
  core.switchTrack(3, 7);
  core.switchTrack(2, 9);
  assert.equal(core.audioGen, 8, 'older audio or seek generations cannot initiate a handoff');
  core.switchTrack(3, 9);
  core.reset(96000, { seekGen: 4, audioGen: 9 });
  core.push([new Float32Array(512).fill(0.125)], 96000);
  assert.equal(render(256).at(-1), 0.125, 'a seek discards a pending switch');
  core.eof = true;
  core.switchTrack(4, 10);
  const drain = core.render([new Float32Array(1024)]);
  assert.equal(drain.ended, false, 'the outgoing track ending must not stop the pending replacement');
  core.push([new Float32Array(512).fill(0.5)], 96512);
  assert.equal(render(256).at(-1), 0.5);
  core.eof = true;
  assert.equal(core.render([new Float32Array(1024)]).ended, true);
});

test('the audio clock remains live through the limiter tail and a new track can resume after drain', async () => {
  const { UbuPlayerAudioCore } = await import('../web/ubuplayer-worklet.js');
  const core = new UbuPlayerAudioCore({ channels: 1, capacityFrames: 4096 });
  core.push([new Float32Array(128).fill(0.25)], 0);
  core.eof = true;
  const out = new Float32Array(128);
  core.render([out]);
  assert.equal(core.drained, false, 'paused prefill is still queued');
  core.playing = true;
  core.render([out]);
  assert.equal(core.availableFrames, 0);
  assert.equal(core.drained, false, 'audio remains in the limiter');
  core.render([out]);
  assert.equal(out[0], 0.25);
  assert.equal(core.drained, true);
  core.switchTrack(0, 1);
  assert.equal(core.drained, false);
  core.push([new Float32Array(128).fill(0.5)], 128, true);
  assert.equal(core.render([out]).underrun, false);
  assert.equal(out.at(-1), 0.5);
});

test('UbuPlayerAudioCore preserves leading silence relative to the start or seek position', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const core = new UbuPlayerAudioCore({ sampleRate: 8000, channels: 1, capacityFrames: 2048 });
  for (const start of [0, 48000]) {
    core.reset(start);
    core.push([new Float32Array(512).fill(0.5)], start + 4000);
    core.playing = true;
    assert.equal(core.currentMediaSample, start);
    const out = new Float32Array(4352);
    for (let i = 0; i < out.length; i += 128) core.render([out.subarray(i, i + 128)]);
    assert.equal(
      out.findIndex(x => x > 0),
      4000 + core.limiterLookahead,
    );
    assert.equal(core.currentMediaSample, start + out.length - core.limiterDelayFrames);
  }
});

test('UbuPlayerAudioCore queues PCM beyond ring capacity instead of replacing it with silence', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const sr = 8000;
  const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 1, capacityFrames: sr * 2 });
  core.reset(0, { seekGen: 1, audioGen: 1 });
  // One low-bitrate demux batch can decode to more audio than the ring holds: send 3 s, then 1 s more.
  const ramp = (start, frames) => Float32Array.from({ length: frames }, (_, i) => 0.1 + ((start + i) % 100) / 1000);
  core.push([ramp(0, sr * 3)], 0);
  core.push([ramp(sr * 3, sr)], sr * 3);
  assert.ok(Math.abs(core.bufferedSeconds - 4) < 0.01, 'queued PCM counts as buffered, so the worker stops reading');
  core.playing = true;
  const out = new Float32Array(sr * 4);
  for (let off = 0; off < out.length; off += 128) core.render([out.subarray(off, off + 128)]);
  const delay = core.limiterLookahead;
  for (let i = 0; i + delay < out.length; i += 97) {
    const want = 0.1 + (i % 100) / 1000;
    assert.ok(Math.abs(out[i + delay] - want) < 1e-6, `frame ${i} plays the pushed sample, not silence`);
  }
  assert.equal(core.pendingFrames, 0);
});

test('UbuPlayerAudioCore WSOLA searches behind the nominal read position as well as ahead', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const sr = 48000;
  const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 1 });
  core.reset(0, { seekGen: 1, audioGen: 1 });
  core.push([Float32Array.from({ length: sr * 2 }, (_, i) => Math.sin((2 * Math.PI * 150 * i) / sr))], 0);
  core.setRate(1.04);
  core.playing = true;
  const offsets = [];
  const match = core.matchScore.bind(core);
  core.matchScore = cand => {
    offsets.push(cand - Math.round(core.readPos));
    return match(cand);
  };
  const out = new Float32Array(sr);
  for (let off = 0; off < out.length; off += 128) core.render([out.subarray(off, off + 128)]);
  assert.ok(Math.min(...offsets) <= -core.wsolaSearch + 2, 'candidates reach the full backward search window');
});

test('createUbuPlayerAdapter and UbuPlayerAudioCore provide pitch-preserved WSOLA sync and start-delay telemetry', async () => {
  const workletMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const { UbuPlayerAudioCore } = workletMod;

  // 1. Verify bit-exact 1.0x passthrough (below -0.2 dBTP limiter ceiling, delayed by limiterLookahead)
  const core1x = new UbuPlayerAudioCore({ sampleRate: 48000 });
  const totalIn = 4800; // 100 ms
  const inL = new Float32Array(totalIn);
  const inR = new Float32Array(totalIn);
  for (let i = 0; i < totalIn; i++) {
    inL[i] = 0.85 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    inR[i] = 0.85 * Math.cos((2 * Math.PI * 440 * i) / 48000);
  }
  core1x.reset(48000, { seekGen: 1, audioGen: 1 });
  core1x.push([inL, inR], 48000);
  core1x.playing = true;
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  core1x.render([outL, outR]);
  const d = core1x.limiterLookahead;
  for (let i = 0; i < d; i++) {
    assert.equal(outL[i], 0);
    assert.equal(outR[i], 0);
  }
  for (let i = d; i < 128; i++) {
    assert.ok(Math.abs(outL[i] - inL[i - d]) < 1e-6, '1.0x passthrough preserves exact Float32 samples');
    assert.ok(Math.abs(outR[i] - inR[i - d]) < 1e-6);
  }
  assert.equal(core1x.currentMediaSample, 48000 + 128 - d);

  // 2. Verify WSOLA micro-rate stretching at 1.03x and 0.97x preserves 440 Hz pitch while advancing media clock at target rate
  for (const rate of [1.03, 0.97]) {
    const core = new UbuPlayerAudioCore({ sampleRate: 48000 });
    const twoSec = 96000;
    const toneL = new Float32Array(twoSec);
    const toneR = new Float32Array(twoSec);
    for (let i = 0; i < twoSec; i++) {
      const v = 0.8 * Math.sin((2 * Math.PI * 440 * i) / 48000);
      toneL[i] = v;
      toneR[i] = v;
    }
    core.reset(0, { seekGen: 1, audioGen: 1 });
    core.push([toneL, toneR], 0);
    core.setRate(rate);
    core.playing = true;

    const renderedOut = new Float32Array(48000); // Render 1.000s of wall-clock audio output
    const bufL = new Float32Array(128);
    const bufR = new Float32Array(128);
    for (let off = 0; off < renderedOut.length; off += 128) {
      const len = Math.min(128, renderedOut.length - off);
      const subL = bufL.subarray(0, len);
      const subR = bufR.subarray(0, len);
      core.render([subL, subR]);
      renderedOut.set(subL, off);
    }

    const expectedMediaSamples = 48000 * rate;
    assert.ok(
      Math.abs(core.currentMediaSample - expectedMediaSamples) < 1200,
      `At ${rate}x, media playhead (${core.currentMediaSample}) tracks expected ${expectedMediaSamples}`,
    );

    // Measure zero-crossings over steady-state [0.1s..0.9s] to confirm 440 Hz pitch is preserved
    let positiveCrossings = 0;
    const startIdx = 4800;
    const endIdx = 43200; // 0.8s window -> expected ~352 cycles of 440 Hz
    for (let i = startIdx + 1; i < endIdx; i++) {
      if (renderedOut[i - 1] <= 0 && renderedOut[i] > 0) positiveCrossings++;
    }
    const measuredHz = positiveCrossings / 0.8;
    assert.ok(
      Math.abs(measuredHz - 440) < 6,
      `Expected pitch-preserved ~440 Hz at ${rate}x, measured ${measuredHz.toFixed(1)} Hz`,
    );
  }

  // 3. Verify createUbuPlayerAdapter contract + measureStart()
  const listeners = new Map();
  let frameCb = null;
  const fakeUbu = {
    readyState: 4,
    currentTime: 12.5,
    duration: 120,
    paused: true,
    ended: false,
    seeking: false,
    playbackRate: 1,
    volume: 1,
    muted: false,
    buffered: { length: 1, start: () => 10, end: () => 35 },
    seek(t) {
      this.currentTime = t;
    },
    setPlaybackRate(r) {
      this.playbackRate = r;
    },
    setAudio(v, m) {
      this.volume = v;
      this.muted = m;
    },
    play() {
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    requestVideoFrameCallback(cb) {
      frameCb = cb;
      return 7;
    },
    cancelVideoFrameCallback() {
      frameCb = null;
    },
  };

  const adapter = createUbuPlayerAdapter(fakeUbu);
  assert.equal(adapter.hasFrameEvidence, true);
  assert.equal(adapter.supportsRateSync, true);
  assert.equal(adapter.bufferModel, 'ranges');
  assert.equal(adapter.bufferedAhead(12.5), 22.5);
  assert.equal(adapter.isBufferedAt(12.5), true);
  adapter.setPlaybackRate(1.02);
  assert.equal(adapter.playbackRate(), 1.02);
  adapter.setAudio(0.45, true);
  assert.equal(fakeUbu.volume, 0.45);
  assert.equal(fakeUbu.muted, true);

  const startPromise = adapter.measureStart();
  await adapter.play();
  const now = performance.now();
  frameCb(now + 18, { expectedDisplayTime: now + 18, mediaTime: 12.54 });
  const delayMs = await startPromise;
  assert.ok(Number.isFinite(delayMs) && delayMs >= 0);
});

test('Dolby Vision RPU parser, NAL 62/63 inspector, BT.2390 tonemap uniforms, and zero-clamp VideoFrame wrapper match libplacebo', async () => {
  const gpuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-gpu.js')).href);
  const {
    createDoviRpuContext,
    parseDolbyVisionRpu,
    inspectHevcPacket,
    computeTonemapUniforms,
    wrapFramePreventingSdrClamp,
  } = gpuMod;

  // Build a bit-exact DV Profile 5 NAL 62 RPU with EPB escaping (0x00 0x00 0x00 -> 0x00 0x00 0x03 0x00)
  const r = new BitBuilder();
  r.u(62 << 1, 8);
  r.u(1, 8);
  r.u(25, 8); // nal_prefix = 25
  r.u(2, 6); // rpu_type = 2
  r.u(18, 11); // rpu_format = 18
  r.u(0, 4); // vdr_rpu_profile = 0
  r.u(0, 4); // vdr_rpu_level = 0
  r.u(1, 1); // vdr_seq_info_present_flag = 1
  r.u(0, 1); // chroma_resampling_explicit_filter_flag = 0
  r.u(0, 2); // coef_data_type = 0
  r.ue(23); // coef_log2_denom = 23
  r.u(0, 2); // vdr_rpu_normalized_idc = 0
  r.u(1, 1); // bl_video_full_range_flag = 1 -> Profile 5
  r.ue(2); // bl_bit_depth_minus8 = 2 (10-bit)
  r.ue(2); // el_bit_depth_minus8 = 2
  r.ue(4); // vdr_bit_depth_minus8 = 4 (12-bit)
  r.u(0, 1); // spatial_resampling_filter_flag = 0
  r.u(0, 3); // reserved_zero_3bits
  r.u(1, 1); // el_spatial_resampling_filter_flag = 1
  r.u(1, 1); // disable_residual_flag = 1
  r.u(1, 1); // vdr_dm_metadata_present_flag = 1
  r.u(0, 1); // use_prev_vdr_rpu_flag = 0
  r.ue(0); // vdr_rpu_id = 0
  r.ue(1); // mapping_color_space = 1 (IPTPQc2)
  r.ue(0); // mapping_chroma_format_idc = 0
  for (let c = 0; c < 3; c++) {
    r.ue(0); // num_pivots_minus2 = 0 (2 pivots)
    r.u(0, 10);
    r.u(1023, 10);
  }
  r.ue(0); // num_x_partitions_minus1 = 0
  r.ue(0); // num_y_partitions_minus1 = 0
  // Component 0 & 1: polynomial order 1 (y = 0 + 1.0 * x); Component 2: MMR order 1
  for (let c = 0; c < 2; c++) {
    r.ue(0); // mapping_idc = 0 (polynomial)
    r.ue(0); // poly_order_minus1 = 0 -> order 1
    r.u(0, 1); // linear_interp_flag = 0
    r.se(0); // coef_int[0] = 0
    r.u(0, 23); // coef_frac[0] = 0
    r.se(1); // coef_int[1] = 1
    r.u(0, 23); // coef_frac[1] = 0
  }
  // Component 2: MMR order 1
  r.ue(1); // mapping_idc = 1 (MMR)
  r.u(0, 2); // mmr_order_minus1 = 0 -> order 1
  r.se(0); // mmr_constant_int = 0
  r.u(0, 23); // mmr_constant_frac = 0
  for (let j = 0; j < 7; j++) {
    r.se(j === 2 ? 1 : 0);
    r.u(0, 23);
  }
  // DM metadata matching FFmpeg 6.1 vdr_dm_metadata_payload
  r.ue(0); // affected_dm_metadata_id = 0
  r.ue(0); // current_dm_metadata_id = 0
  r.ue(0); // scene_refresh_flag = 0
  const yccFixed = [8192, 0, 12900, 8192, -1600, -4600, 8192, 15200, 0];
  for (const v of yccFixed) r.s(v, 16);
  for (const off of [0, 1 << 27, 1 << 27]) r.u(off, 32);
  const lmsFixed = [16384, 0, 0, 0, 16384, 0, 0, 0, 16384];
  for (const v of lmsFixed) r.s(v, 16);
  r.u(65535, 16); // signal_eotf
  r.u(0, 16); // signal_eotf_param0
  r.u(0, 16); // signal_eotf_param1
  r.u(0, 32); // signal_eotf_param2
  r.u(12, 5); // signal_bit_depth
  r.u(1, 2); // signal_color_space
  r.u(0, 2); // signal_chroma_format
  r.u(1, 2); // signal_full_range_flag
  r.u(62, 12); // source_min_pq
  r.u(3079, 12); // source_max_pq (~1000 nits)
  r.u(42, 10); // source_diagonal
  const rpuNal = r.toBytesWithEpb();

  const ctx = createDoviRpuContext(5);
  const parsed = parseDolbyVisionRpu(rpuNal, ctx);
  assert.ok(parsed, 'Parsed HEVC NAL 62 RPU successfully');
  assert.equal(parsed.profile, 5);
  assert.equal(parsed.fullRange, true);
  assert.equal(parsed.mapping.curves[0].mappingIdc[0], 0);
  assert.equal(parsed.mapping.curves[2].mappingIdc[0], 1); // MMR
  assert.equal(parsed.color.sourceMinPq, 62);
  assert.equal(parsed.color.sourceMaxPq, 3079);
  assert.ok(Math.abs(parsed.color.yccToRgbMatrix[0] - 1.0) < 1e-4);

  // Wrap VCL slice (NAL 19 IDR) + NAL 63 (EL) + NAL 62 (RPU) into length-prefixed hvc1 packet
  const vclNal = new Uint8Array([19 << 1, 1, 0xaa, 0xbb, 0xcc]);
  const elNal = new Uint8Array([63 << 1, 1, 0x11, 0x22]);
  const buildLenPrefixed = nals => {
    const total = nals.reduce((acc, n) => acc + 4 + n.length, 0);
    const buf = new Uint8Array(total);
    const dv = new DataView(buf.buffer);
    let off = 0;
    for (const n of nals) {
      dv.setUint32(off, n.length, false);
      buf.set(n, off + 4);
      off += 4 + n.length;
    }
    return buf;
  };
  const combinedPkt = buildLenPrefixed([vclNal, elNal, rpuNal]);
  const inspected = inspectHevcPacket(combinedPkt, 4, createDoviRpuContext(7));
  assert.ok(inspected.rpu, 'Extracted RPU from NAL 62');
  assert.equal(inspected.packetData.byteLength, 4 + vclNal.length, 'Stripped both NAL 63 EL and NAL 62 RPU cleanly');

  // Verify BT.2390 tonemap uniform generation for DV-P5 -> SDR vs HDR10 -> HDR passthrough
  const uboSdr = computeTonemapUniforms({ hdr: true, hdrKind: 'dovi-p5', fullRange: true }, parsed, {
    targetHdr: false,
  });
  assert.equal(uboSdr.isDoviP5, true);
  assert.equal(uboSdr.applyBt2390, true);
  assert.equal(uboSdr.useDoviReshape, true);
  assert.equal(uboSdr.recompressStudioForDovi, false);
  assert.equal(uboSdr.debandEnabled, true);
  assert.ok(uboSdr.srcPeakNits > 900 && uboSdr.srcPeakNits < 1100);

  // Verify DoVi P7/P8.1 studio-range RPU + DM matrix sets recompressStudioForDovi when Chromium
  // already expanded studio [64..940] -> [0..1] during bt709-override upload, avoiding double expansion
  const studioDoviP7Rpu = {
    profile: 7,
    fullRange: false,
    mapping: {
      curves: [
        { numPieces: 1, pivots: new Float32Array(9), mappingIdc: new Uint8Array(8), polyCoeffs: [[0, 1, 0]] },
        { numPieces: 1, pivots: new Float32Array(9), mappingIdc: new Uint8Array(8), polyCoeffs: [[0, 1, 0]] },
        { numPieces: 1, pivots: new Float32Array(9), mappingIdc: new Uint8Array(8), polyCoeffs: [[0, 1, 0]] },
      ],
    },
    color: {
      signalColorSpace: 0,
      yccToRgbMatrix: [
        9574 / 8192,
        0,
        13802 / 8192,
        9574 / 8192,
        -1540 / 8192,
        -5348 / 8192,
        9574 / 8192,
        17610 / 8192,
        0,
      ],
      yccToRgbOffset: [16777216 / 268435456, 0.5, 0.5],
      sourceMinPq: 38,
      sourceMaxPq: 3079,
    },
  };
  const uboP7Expanded = computeTonemapUniforms(
    { hdr: true, hdrKind: 'dovi-hdr10', doviProfile: 7, fullRange: false, maxCll: 992 },
    studioDoviP7Rpu,
    { targetHdr: false, rangeAlreadyExpanded: true },
  );
  assert.equal(uboP7Expanded.useDoviReshape, true);
  assert.equal(uboP7Expanded.recompressStudioForDovi, true);
  assert.equal(uboP7Expanded.fullRange, true);

  const uboP7Planar = computeTonemapUniforms(
    { hdr: true, hdrKind: 'dovi-hdr10', doviProfile: 7, fullRange: false, maxCll: 992 },
    studioDoviP7Rpu,
    { targetHdr: false, inputMode: 'planar10', rangeAlreadyExpanded: false },
  );
  assert.equal(uboP7Planar.useDoviReshape, true);
  assert.equal(uboP7Planar.recompressStudioForDovi, false);
  assert.equal(uboP7Planar.fullRange, false);

  const uboHdrExpanded = computeTonemapUniforms({ hdr: true, hdrKind: 'hdr10', fullRange: false, maxCll: 1000 }, null, {
    targetHdr: false,
    rangeAlreadyExpanded: true,
  });
  assert.equal(uboHdrExpanded.useDoviReshape, false);
  assert.equal(uboHdrExpanded.recompressStudioForDovi, false);
  assert.equal(uboHdrExpanded.fullRange, true);

  // Verify DoVi P5 IPTPQc2 (signalColorSpace === 2) composes LMS_TO_BT2020 * rgbToLmsMatrix
  const p5C2Rpu = {
    ...parsed,
    color: {
      ...parsed.color,
      signalColorSpace: 2,
      rgbToLmsMatrix: [
        17081 / 16384,
        -349 / 16384,
        -349 / 16384,
        -349 / 16384,
        17081 / 16384,
        -349 / 16384,
        -349 / 16384,
        -349 / 16384,
        17081 / 16384,
      ],
    },
  };
  const uboP5C2 = computeTonemapUniforms({ hdr: true, hdrKind: 'dovi-p5', doviProfile: 5, fullRange: true }, p5C2Rpu, {
    targetHdr: false,
  });
  assert.ok(uboP5C2.lmsToRgbMatrix[0] > 3.1 && uboP5C2.lmsToRgbMatrix[1] < -2.2, 'DoVi P5 c2 applies LMS->BT.2020');

  // Verify UbuPlayer does not emit 'playing' on progress while a seek is still waiting for audio
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const player = new ubuMod.UbuPlayer(null, { url: 'https://fixture.invalid/test.mkv' });
  player.hasAudioTrack = true;
  player._paused = false;
  player._seeking = true;
  player._readyState = 2;
  player.seekGen = 3;
  player.anchorMediaTime = 80;
  const emitted = [];
  player.addEventListener('playing', () => emitted.push('playing'));
  player.addEventListener('canplay', () => emitted.push('canplay'));
  player.handleWorkerMessage({
    type: 'progress',
    seekGen: 3,
    bufferedStart: 80,
    bufferedEnd: 95,
    videoEof: false,
    audioEof: false,
  });
  assert.ok(emitted.includes('canplay'), 'canplay fires when video buffer is ahead');
  assert.equal(emitted.includes('playing'), false, 'playing must not fire while seek still awaits audio');
  player.destroy();

  const uboHdr = computeTonemapUniforms({ hdr: true, hdrKind: 'hdr10', maxCll: 1000 }, null, {
    targetHdr: true,
  });
  assert.equal(uboHdr.targetHdr, true);
  assert.equal(uboHdr.applyBt2390, false);
  assert.equal(uboHdr.debandEnabled, false);

  // Verify Chromium Issue 40944011 zero-clamp VideoFrame wrapper
  let constructedOpts = null;
  let closedWrapped = false;
  class FakeVideoFrame {
    constructor(src, opts) {
      constructedOpts = opts;
      this.colorSpace = opts?.colorSpace || src?.colorSpace;
    }
    close() {
      closedWrapped = true;
    }
  }
  const origVF = globalThis.VideoFrame;
  globalThis.VideoFrame = FakeVideoFrame;
  try {
    const gpuBackedHdrFrame = {
      timestamp: 1000,
      duration: 41666,
      format: 'NV12',
      colorSpace: { primaries: 'bt2020', transfer: 'pq', matrix: 'bt2020-ncl', fullRange: false },
    };
    const wrapped = wrapFramePreventingSdrClamp(gpuBackedHdrFrame, {
      hdr: true,
      hdrKind: 'hdr10',
      fullRange: false,
    });
    assert.equal(wrapped.owned, true);
    assert.equal(wrapped.inputMode, 'bt709-override');
    assert.deepEqual(constructedOpts.colorSpace, {
      primaries: 'bt709',
      transfer: 'iec61966-2-1',
      matrix: 'bt709',
      fullRange: true,
    });
    wrapped.frame.close();
    assert.equal(closedWrapped, true);

    const planar10Frame = { format: 'I420P10', colorSpace: { transfer: 'pq' } };
    const directPlanar = wrapFramePreventingSdrClamp(planar10Frame, { hdr: true, hdrKind: 'hdr10' });
    assert.equal(directPlanar.owned, false);
    assert.equal(directPlanar.inputMode, 'planar10');
    assert.equal(directPlanar.frame, planar10Frame);

    // If the browser ignores colorSpace on VideoFrame(frame, init), fall back to passthrough
    let ignoredClosed = false;
    globalThis.VideoFrame = class IgnoredColorSpaceVideoFrame {
      constructor(src) {
        this.colorSpace = src.colorSpace;
      }
      close() {
        ignoredClosed = true;
      }
    };
    const ignored = wrapFramePreventingSdrClamp(gpuBackedHdrFrame, { hdr: true, hdrKind: 'hdr10', fullRange: false });
    assert.equal(ignored.owned, false);
    assert.equal(ignored.inputMode, 'passthrough');
    assert.equal(ignored.frame, gpuBackedHdrFrame);
    assert.equal(ignoredClosed, true);

    // If SPS VUI patching + VideoDecoderConfig.colorSpace already stamped bt709/srgb/fullRange, reuse frame zero-copy
    const vuitaggedFrame = {
      timestamp: 2000,
      format: 'NV12',
      colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'bt709', fullRange: true },
    };
    const zeroCopy = wrapFramePreventingSdrClamp(vuitaggedFrame, { hdr: true, hdrKind: 'hdr10', fullRange: false });
    assert.equal(zeroCopy.owned, false);
    assert.equal(zeroCopy.inputMode, 'bt709-override');
    assert.equal(zeroCopy.frame, vuitaggedFrame);

    // Verify HEVC SPS VUI colour tag patcher rewrites PQ/BT.2020/limited -> sRGB/BT.709/full in hvcC
    const spsBuilder = new BitBuilder();
    spsBuilder.u(0x42, 8); // HEVC NAL 33 header byte 0 ((33 << 1) = 0x42)
    spsBuilder.u(0x01, 8); // HEVC NAL 33 header byte 1
    spsBuilder.u(0, 4); // vps_id
    spsBuilder.u(0, 3); // max_sub_layers_minus1
    spsBuilder.u(1, 1); // temporal_id_nesting_flag
    for (let i = 0; i < 12; i++) spsBuilder.u(0, 8); // general_profile_tier_level (96 bits)
    spsBuilder.ue(0); // sps_id
    spsBuilder.ue(1); // chroma_format_idc (4:2:0)
    spsBuilder.ue(3840); // width
    spsBuilder.ue(2160); // height
    spsBuilder.u(0, 1); // conformance_window_flag
    spsBuilder.ue(2); // bit_depth_luma_minus8 (10-bit)
    spsBuilder.ue(2); // bit_depth_chroma_minus8 (10-bit)
    spsBuilder.ue(4); // log2_max_pic_order_cnt_lsb_minus4
    spsBuilder.u(0, 1); // sps_sub_layer_ordering_info_present_flag
    spsBuilder.ue(4);
    spsBuilder.ue(2);
    spsBuilder.ue(0);
    for (let i = 0; i < 6; i++) spsBuilder.ue(0);
    spsBuilder.u(0, 1); // scaling_list_enabled_flag
    spsBuilder.u(1, 1); // amp
    spsBuilder.u(1, 1); // sao
    spsBuilder.u(0, 1); // pcm
    spsBuilder.ue(0); // num_short_term_ref_pic_sets
    spsBuilder.u(0, 1); // long_term_ref_pics_present_flag
    spsBuilder.u(1, 1); // temporal_mvp
    spsBuilder.u(1, 1); // strong_intra_smoothing
    spsBuilder.u(1, 1); // vui_parameters_present_flag
    spsBuilder.u(0, 1); // aspect_ratio_info_present_flag
    spsBuilder.u(0, 1); // overscan_info_present_flag
    spsBuilder.u(1, 1); // video_signal_type_present_flag
    spsBuilder.u(5, 3); // video_format (unspecified)
    spsBuilder.u(0, 1); // video_full_range_flag (limited)
    spsBuilder.u(1, 1); // colour_description_present_flag
    spsBuilder.u(9, 8); // colour_primaries = BT.2020 (9)
    spsBuilder.u(16, 8); // transfer_characteristics = PQ (16)
    spsBuilder.u(9, 8); // matrix_coeffs = BT.2020nc (9)
    const spsNal = spsBuilder.toBytesWithEpb();
    const hvcc = new Uint8Array(23 + 3 + 2 + spsNal.length);
    hvcc[0] = 1;
    hvcc[21] = 0xff;
    hvcc[22] = 1; // 1 array
    hvcc[23] = 33; // NAL 33 (SPS)
    hvcc[24] = 0;
    hvcc[25] = 1; // 1 NAL
    hvcc[26] = (spsNal.length >> 8) & 0xff;
    hvcc[27] = spsNal.length & 0xff;
    hvcc.set(spsNal, 28);
    const patchedHvcc = gpuMod.patchHvccForRawHdrDecode(hvcc);
    assert.equal(patchedHvcc.patched, true, 'Patched HEVC hvcC SPS VUI color tags');
    const patchedLen = (patchedHvcc.extradata[26] << 8) | patchedHvcc.extradata[27];
    const patchedSps = patchedHvcc.extradata.subarray(28, 28 + patchedLen);
    // Re-running on already-patched SPS succeeds cleanly
    const recheck = gpuMod.patchHevcSpsVuiToSdrFullRange(patchedSps);
    assert.equal(recheck.patched, true);
    assert.deepEqual(recheck.nal, patchedSps, 'SPS VUI patch is idempotent');
  } finally {
    globalThis.VideoFrame = origVF;
  }
});

test('Server planDelivery honors ubuplayerAllowed=false', () => {
  const { planDelivery } = require('../server/delivery-plan.js');

  const allowedPlan = planDelivery({
    quality: 'direct',
    audioTracks: 2,
    ubuplayer: true,
    gpuTonemap: true,
    ubuplayerAllowed: true,
    hdr: true,
    hdrKind: 'dovi-p5',
    hdrDisplay: false,
    outputs: ['av1', 'provider'],
  });
  assert.deepEqual(allowedPlan, { route: 'file', reason: 'original' });

  const disabledPlan = planDelivery({
    quality: 'direct',
    audioTracks: 2,
    ubuplayer: true,
    gpuTonemap: true,
    ubuplayerAllowed: false,
    hdr: true,
    hdrKind: 'dovi-p5',
    hdrDisplay: false,
    outputs: ['av1', 'provider'],
  });
  assert.deepEqual(disabledPlan, { route: 'local', codec: 'av1', reason: 'compatible' });
});

test('Second-pass regressions: 44.1/96 kHz WSOLA, 3rd-order MMR, and autoplay NotAllowedError', async () => {
  const workletMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const gpuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-gpu.js')).href);
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);

  // 1. Verify WSOLA pitch preservation and media clock accuracy at 44100 Hz and 96000 Hz hardware AudioContexts
  for (const sr of [44100, 96000]) {
    const core = new workletMod.UbuPlayerAudioCore({ sampleRate: sr });
    assert.equal(core.wsolaHop, Math.round(sr * 0.01));
    assert.equal(core.wsolaWindow, core.wsolaHop * 2);
    const twoSec = sr * 2;
    const tone = new Float32Array(twoSec);
    for (let i = 0; i < twoSec; i++) tone[i] = 0.75 * Math.sin((2 * Math.PI * 440 * i) / sr);
    core.reset(0, { seekGen: 1, audioGen: 1 });
    core.push([tone, tone], 0);
    core.setRate(1.03);
    core.playing = true;

    const rendered = new Float32Array(sr);
    const qL = new Float32Array(128);
    const qR = new Float32Array(128);
    for (let off = 0; off < rendered.length; off += 128) {
      const n = Math.min(128, rendered.length - off);
      core.render([qL.subarray(0, n), qR.subarray(0, n)]);
      rendered.set(qL.subarray(0, n), off);
    }
    assert.ok(Math.abs(core.currentMediaSample - sr * 1.03) < sr * 0.03);
    let crossings = 0;
    for (let i = Math.floor(sr * 0.1) + 1; i < Math.floor(sr * 0.9); i++) {
      if (rendered[i - 1] <= 0 && rendered[i] > 0) crossings++;
    }
    const hz = crossings / 0.8;
    assert.ok(Math.abs(hz - 440) < 6, `Expected ~440 Hz at ${sr} Hz, got ${hz}`);
  }

  // 2. Verify RPU linear_interp_flag=1 + 3rd-order MMR (all 21 coeffs) + WebGPU 2320-byte UBO + WebGL2 RGBA16F upload
  const b = new BitBuilder();
  b.u(62 << 1, 8);
  b.u(1, 8);
  b.u(25, 8);
  b.u(2, 6);
  b.u(18, 11);
  b.u(0, 4);
  b.u(0, 4);
  b.u(1, 1);
  b.u(0, 1);
  b.u(0, 2);
  b.ue(23);
  b.u(0, 2);
  b.u(1, 1); // full range -> Profile 5
  b.ue(2);
  b.ue(2);
  b.ue(4);
  b.u(0, 1);
  b.u(0, 3);
  b.u(1, 1);
  b.u(1, 1);
  b.u(0, 1); // dm_metadata_present = 0
  b.u(0, 1); // use_prev_vdr_rpu_flag = 0
  b.ue(0);
  b.ue(1);
  b.ue(0);
  for (let c = 0; c < 3; c++) {
    b.ue(0);
    b.u(0, 10);
    b.u(1023, 10);
  }
  b.ue(0);
  b.ue(0);
  // Component 0: poly order 1 with linear_interp_flag = 1 (x0 = 0, x1 = 1)
  b.ue(0);
  b.ue(0);
  b.u(1, 1); // linear_interp_flag = 1
  b.se(0);
  b.u(0, 23); // x0 = 0.0
  b.se(1);
  b.u(0, 23); // x1 = 1.0
  // Component 1: poly order 1
  b.ue(0);
  b.ue(0);
  b.u(0, 1);
  b.se(0);
  b.u(0, 23);
  b.se(1);
  b.u(0, 23);
  // Component 2: MMR order 3 (21 coefficients, setting coeff[20] = 2.0)
  b.ue(1);
  b.u(2, 2); // mmr_order_minus1 = 2 -> order 3!
  b.se(0);
  b.u(0, 23);
  for (let k = 0; k < 21; k++) {
    b.se(k === 20 ? 2 : k === 13 ? 1 : 0);
    b.u(0, 23);
  }
  const rpuOrder3 = gpuMod.parseDolbyVisionRpu(b.toBytesWithEpb(), gpuMod.createDoviRpuContext(5));
  assert.ok(rpuOrder3);
  assert.ok(Math.abs(rpuOrder3.mapping.curves[0].polyCoeffs[0][1] - 1.0) < 1e-5, 'linear_interp slope = 1.0');
  assert.equal(rpuOrder3.mapping.curves[2].mmrOrder[0], 3);
  assert.equal(rpuOrder3.mapping.curves[2].mmrCoeffs[0][20], 2);

  const ubo3 = gpuMod.computeTonemapUniforms({ hdr: true, hdrKind: 'dovi-p5' }, rpuOrder3, { targetHdr: false });
  // Channel 2 -> chroma index 1, piece 0 -> base = (1 * 8 + 0) * 24 = 192; coeff[20] at 192 + 20 = 212
  assert.equal(ubo3.mmrFlat.length, 384, '96 vec4s = 384 floats');
  assert.equal(ubo3.mmrFlat[192 + 13], 1);
  assert.equal(ubo3.mmrFlat[192 + 20], 2);

  // 3. Verify UbuPlayer.play() throws immediate NotAllowedError on suspended unmuted AudioContext,
  //    allows muted autoplay on wall-clock, and re-anchors audio on unmute!
  const prevNav = globalThis.navigator;
  const prevWorker = globalThis.Worker;
  const workerMsgs = [];
  globalThis.Worker = class StubWorker {
    postMessage(msg) {
      workerMsgs.push(msg);
    }
    terminate() {}
  };
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userActivation: { hasBeenActive: false } },
    });
    const suspendedCtx = {
      state: 'suspended',
      sampleRate: 48000,
      currentTime: 0,
      resume: () => new Promise(() => {}), // Simulates Chromium hanging resume() without gesture
    };
    const dummyBlob = new Blob([new Uint8Array(64)]);
    const player = new ubuMod.UbuPlayer(
      null,
      { file: dummyBlob },
      () => 5.0,
      () => {},
      { audioContext: suspendedCtx, muted: false, audioId: 'a1' },
    );
    await new Promise(r => setTimeout(r, 20));
    player.hasAudioTrack = true;
    await assert.rejects(
      () => player.play(),
      err => err?.name === 'NotAllowedError',
      'Unmuted play() without userActivation immediately rejects with NotAllowedError',
    );
    assert.equal(player.paused, true);

    // Muted autoplay succeeds immediately and advances currentTime via wall clock!
    player.setAudio(0.8, true);
    await player.play();
    assert.equal(player.paused, false);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(player.currentTime > 5.03, 'Muted autoplay advances currentTime while AudioContext is suspended');

    // User clicks Unmute: AudioContext transitions to running and resyncs audio to live playhead!
    suspendedCtx.resume = async () => {
      suspendedCtx.state = 'running';
    };
    workerMsgs.length = 0;
    player.setAudio(0.8, false);
    await new Promise(r => setTimeout(r, 20));
    const resyncMsg = workerMsgs.find(m => m.type === 'selectAudio');
    assert.ok(resyncMsg && resyncMsg.time > 5.03, 'Unmuting after muted autoplay re-anchors audio to live playhead');
    player.destroy();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    globalThis.Worker = prevWorker;
  }
});

test('HttpRangeReader handles 206, bounded small 200, and cancels oversized/chunked 200 responses', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { HttpRangeReader } = ubuMod;
  const prevFetch = globalThis.fetch;
  try {
    // 1. Ordinary 206 Partial Content
    globalThis.fetch = async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-3/4' },
      });
    const r206 = new HttpRangeReader('https://example.test/video.mkv');
    const probed206 = await r206.probe();
    assert.equal(probed206.fileSize, 4);
    assert.deepEqual([...probed206.initialBytes], [1, 2, 3, 4]);

    // 2. Small 200 response (<= 4 MiB) succeeds and sets size
    globalThis.fetch = async () =>
      new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { 'content-length': '3' },
      });
    const rSmall200 = new HttpRangeReader('https://example.test/small.mkv');
    const probedSmall = await rSmall200.probe();
    assert.equal(probedSmall.fileSize, 3);
    assert.deepEqual([...probedSmall.initialBytes], [9, 8, 7]);

    // 3. Oversized 200 with Content-Length cancels immediately without reading body
    let canceledHeader = false;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(12 * 1024 * 1024) }),
      body: {
        cancel: async () => {
          canceledHeader = true;
        },
      },
      arrayBuffer: async () => {
        throw new Error('must not materialize oversized 200 body');
      },
    });
    const rBigHeader = new HttpRangeReader('https://example.test/big.mkv', { direct: true });
    await assert.rejects(
      () => rBigHeader.probe(),
      err => err?.kind === 'direct-failed' && /byte-range/i.test(err.message),
    );
    assert.equal(canceledHeader, true);

    // 4. Chunked 200 without Content-Length cancels stream once chunk ceiling is exceeded
    let chunksDelivered = 0;
    let canceledChunked = false;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => {
            chunksDelivered++;
            return { done: false, value: new Uint8Array(1024 * 1024) };
          },
          cancel: async () => {
            canceledChunked = true;
          },
          releaseLock() {},
        }),
      },
    });
    const rChunked = new HttpRangeReader('https://example.test/chunked.mkv', { direct: true });
    await assert.rejects(
      () => rChunked.probe(),
      err => err?.kind === 'direct-failed' && /byte-range/i.test(err.message),
    );
    assert.equal(canceledChunked, true);
    assert.equal(chunksDelivered, 5, 'stops immediately after exceeding 4 MiB ceiling');
  } finally {
    globalThis.fetch = prevFetch;
  }
});
test('HttpRangeReader accepts only complete matching ranges and retries failed slots', async t => {
  const { HttpRangeReader, HTTP_CHUNK_BYTES: start } = await import('../web/ubuplayer.js');
  const fileSize = start + 4;
  const range = `bytes ${start}-${start + 3}/${fileSize}`;
  let headers, length;
  const request = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(new Uint8Array(length), { status: 206, headers }),
  );
  const reader = new HttpRangeReader('/file', { fileSize });
  request.mock.mockImplementationOnce(async () => new Response(null, { status: 412 }));
  await assert.rejects(reader.read(start, fileSize), { kind: 'source-changed', status: 412 });
  assert.equal(reader.hasChunk(1), false);
  for (const [contentRange, bytes, declared] of [
    [`bytes 0-3/${fileSize}`, 4],
    [`bytes ${start}-${start + 1}/${fileSize}`, 2],
    [`bytes ${start}-${start + 3}/${fileSize + 1}`, 4],
    [range, 1],
    [range, 5],
    [range, 4, '999999999'],
    [null, 4],
  ]) {
    headers = {
      ...(contentRange ? { 'content-range': contentRange } : {}),
      ...(declared ? { 'content-length': declared } : {}),
    };
    length = bytes;
    await assert.rejects(reader.read(start, fileSize), /byte-range|changed/);
    assert.equal(reader.hasChunk(1), false);
    assert.equal(reader.size, fileSize);
  }
  // Direct Plex may only expose the length, provided the selected part size is known.
  const direct = new HttpRangeReader('/direct', { fileSize, direct: true });
  assert.equal((await direct.read(start, fileSize)).length, 4);
  headers = { 'content-range': range };
  assert.equal((await reader.read(start, fileSize)).length, 4);
  assert.equal(reader.hasChunk(1), true);
});

test('HttpRangeReader serves probes and reads from a chunk that is still downloading', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { HttpRangeReader, HTTP_CHUNK_BYTES } = ubuMod;
  const prevFetch = globalThis.fetch;
  const MiB = 1024 * 1024;
  const fileSize = 3 * HTTP_CHUNK_BYTES;
  const byteAt = i => (i * 7 + 3) & 0xff;
  const span = (start, end) => Uint8Array.from({ length: end - start }, (_, k) => byteAt(start + k));
  /** @type {Map<number, () => void>} */
  const releaseRest = new Map();
  /** @type {number[]} */
  const requested = [];
  try {
    // The first megabyte arrives at once; the rest of the 4 MiB chunk only when released (a slow link).
    globalThis.fetch = async (_url, init) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range);
      const start = Number(a);
      const end = Number(b) + 1;
      requested.push(start);
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(span(start, start + MiB));
          releaseRest.set(start, () => {
            controller.enqueue(span(start + MiB, end));
            controller.close();
          });
        },
      });
      return new Response(body, {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end - 1}/${fileSize}`, 'content-length': String(end - start) },
      });
    };
    const reader = new HttpRangeReader('https://example.test/remote.mkv');
    const timeout = ms =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('waited for the whole chunk')), ms));
    const probed = await Promise.race([reader.probe(), timeout(500)]);
    assert.equal(probed.fileSize, fileSize);
    assert.equal(probed.initialBytes.length, MiB);
    assert.deepEqual(probed.initialBytes.subarray(MiB - 4), span(MiB - 4, MiB));
    const early = await Promise.race([reader.read(4096, 600 * 1024), timeout(500)]);
    assert.deepEqual(early, span(4096, 600 * 1024), 'bytes already received are served before the chunk completes');
    assert.equal(reader.hasChunk(0), false, 'the chunk is not cached until it has fully arrived');

    // A read past what has arrived waits for it, then the whole chunk is cached, all from one request.
    const late = reader.read(3 * MiB, 3 * MiB + 16);
    releaseRest.get(0)();
    assert.deepEqual(await late, span(3 * MiB, 3 * MiB + 16));
    assert.equal((await reader.getChunk(0)).length, HTTP_CHUNK_BYTES);
    assert.equal(reader.hasChunk(0), true);
    assert.equal(requested.filter(start => start === 0).length, 1, 'chunk 0 was requested once');
    for (const [start, release] of releaseRest) if (start !== 0) release();
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('low-bitrate HTTP seeks fetch only the needed ranges and keep cache coverage truthful', async t => {
  const { HttpRangeReader, HTTP_CHUNK_BYTES } = await import(
    pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href
  );
  const MiB = 1024 * 1024;
  const size = 20 * MiB + 91;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range);
    const start = Number(a);
    const end = Number(b) + 1;
    requests.push([start, end]);
    const bytes = new Uint8Array(end - start);
    for (let offset = start; offset < end; offset += MiB) {
      bytes.fill(offset / MiB, offset - start, offset - start + MiB);
    }
    return new Response(bytes, {
      status: 206,
      headers: { 'content-range': `bytes ${a}-${b}/${size}`, 'content-length': String(bytes.length) },
    });
  });
  const slow = new HttpRangeReader('/low', { fileSize: size, duration: 60, maxChunks: 1 });
  assert.equal((await slow.probe()).initialBytes.length, MiB);
  const target = await slow.read(7 * MiB, 7 * MiB + 128 * 1024);
  assert.equal(target.length, 128 * 1024);
  assert.equal(target[0], 7);
  assert.deepEqual(
    requests,
    [
      [0, MiB],
      [7 * MiB, 8 * MiB],
    ],
    'no unused prefix or competing prefetch',
  );
  assert.equal(slow.hasChunk(1), false, 'one range cannot establish coverage of a whole cache chunk');
  assert.deepEqual([...(await slow.read(7 * MiB - 2, 7 * MiB + 2))], [6, 6, 7, 7]);
  await slow.read(4 * MiB, 6 * MiB);
  // A streaming read may resolve just before the response closes and joins the cache.
  await new Promise(setImmediate);
  assert.equal(slow.hasChunk(1), true);
  assert.equal(requests.length, 5, 'reuse the target bytes across an adjacent read');
  assert.equal((await slow.read(20 * MiB, size)).length, 91);
  await new Promise(setImmediate);
  assert.equal(slow.hasChunk(5), true, 'short final chunk is complete at EOF');
  assert.equal(slow.hasChunk(1), false, 'the byte budget still evicts the oldest range');

  const large = new HttpRangeReader('/remux', { fileSize: size, duration: 2 });
  await large.probe();
  assert.deepEqual(requests.at(-1), [0, HTTP_CHUNK_BYTES], 'high bitrate playback retains full-size requests');
});

test('probeLocalFile keepPrepared enforces one-shot same-File promotion, TTL fallback, abort, and watch cleanup', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { probeLocalFile, UbuPlayer } = ubuMod;

  const prevWorker = globalThis.Worker;
  const prevVideoDecoder = globalThis.VideoDecoder;
  const prevAudioContext = globalThis.AudioContext;
  const workers = [];
  let webCodecsSupported = true;
  let holdProbe = false;

  class FakeWorker {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.messages = [];
      this.closed = false;
      this.terminated = false;
      this.termination = new EventTarget();
      this.onmessage = null;
      this.onerror = null;
      workers.push(this);
    }
    postMessage(msg) {
      this.messages.push(msg);
      if (msg.type === 'close') {
        this.closed = true;
        return;
      }
      if (msg.type === 'init' && msg.probeOnly) {
        if (holdProbe) return;
        queueMicrotask(() => {
          if (this.closed || this.terminated) return;
          this.onmessage?.({
            data: {
              type: 'probed',
              duration: 120,
              video: { codec: 'h264', webCodecsCodec: 'avc1.640028', width: 1920, height: 1080 },
              audioTracks: [{ id: 'local-a-1', default: true }],
              subtitleTracks: [],
              chapters: [],
            },
          });
        });
      }
    }
    terminate() {
      this.terminated = true;
      this.termination.dispatchEvent(new Event('terminated'));
    }
  }

  function makeFakeFile(size = 2048) {
    let sliceCount = 0;
    return {
      size,
      name: 'movie.mkv',
      get sliceCount() {
        return sliceCount;
      },
      slice(start = 0, end = size) {
        sliceCount++;
        const len = Math.max(0, Math.min(size, end) - Math.max(0, start));
        return { arrayBuffer: async () => new Uint8Array(len).buffer };
      },
    };
  }

  globalThis.Worker = FakeWorker;
  globalThis.VideoDecoder = class FakeVideoDecoder {
    static async isConfigSupported() {
      return { supported: webCodecsSupported };
    }
  };
  globalThis.AudioContext = undefined;

  try {
    // 1. Happy path: same-File one-shot promotion reuses probed worker with activate and zero extra file slices
    const fileA = makeFakeFile();
    const fileB = makeFakeFile();
    const probed = await probeLocalFile(fileA, { ubuplayerEnabled: true, keepPrepared: true, preparedTimeoutMs: 5000 });
    assert.equal(workers.length, 1);
    assert.equal(fileA.sliceCount, 1);
    assert.ok(probed.prepared?.isReady());
    // Wrong File reference cannot claim
    assert.equal(probed.prepared.claim(fileB), null);
    assert.ok(probed.prepared.isReady());

    const player1 = new UbuPlayer(
      null,
      { file: fileA, prepared: probed.prepared },
      () => 15,
      () => {},
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(workers.length, 1, 'promoted prepared worker without spawning a second Worker');
    assert.equal(fileA.sliceCount, 1, 'reused probed reader without re-slicing initial bytes');
    assert.equal(probed.prepared.isReady(), false, 'prepared handle is consumed once claimed');
    assert.ok(workers[0].messages.some(m => m.type === 'activate' && m.startTime === 15));
    // Calling dispose() on an already-claimed handle must not close the live player worker
    probed.prepared.dispose();
    assert.equal(workers[0].closed, false);
    player1.destroy();
    assert.equal(workers[0].closed, true);

    // 2. Second attach with the already-consumed handle falls back cleanly to a fresh Worker + init
    const player2 = new UbuPlayer(
      null,
      { file: fileA, prepared: probed.prepared },
      () => 0,
      () => {},
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(workers.length, 2, 'second attach spawns a fresh Worker');
    assert.equal(fileA.sliceCount, 2, 'fresh fallback reads initial bytes');
    assert.ok(workers[1].messages.some(m => m.type === 'init' && !m.probeOnly));
    player2.destroy();

    // 3. TTL expiry auto-disposes idle prepared worker, and post-expiry attach falls back cleanly
    const fileC = makeFakeFile();
    const expiring = await probeLocalFile(fileC, {
      ubuplayerEnabled: true,
      keepPrepared: true,
      preparedTimeoutMs: 15,
    });
    const expiringWorker = workers.at(-1);
    await once(expiringWorker.termination, 'terminated', { signal: AbortSignal.timeout(5000) });
    assert.equal(expiring.prepared.isReady(), false);
    assert.equal(expiringWorker.closed, true);
    assert.equal(expiringWorker.terminated, true);
    const beforeCount = workers.length;
    const player3 = new UbuPlayer(
      null,
      { file: fileC, prepared: expiring.prepared },
      () => 0,
      () => {},
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(workers.length, beforeCount + 1, 'expired prepared handle falls back to fresh attach');
    assert.ok(workers.at(-1).messages.some(m => m.type === 'init'));
    player3.destroy();

    // 4. Unsupported WebCodecs immediately disposes worker and returns prepared: null
    webCodecsSupported = false;
    const unsupported = await probeLocalFile(makeFakeFile(), { ubuplayerEnabled: true, keepPrepared: true });
    assert.equal(unsupported.webCodecsSupported, false);
    assert.equal(unsupported.prepared, null);
    assert.equal(workers.at(-1).closed, true);
    webCodecsSupported = true;

    // 5. Aborting an in-flight probe closes the worker and rejects with AbortError
    holdProbe = true;
    const ac = new AbortController();
    const pendingProbe = probeLocalFile(makeFakeFile(), {
      ubuplayerEnabled: true,
      keepPrepared: true,
      signal: ac.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    const abortedWorker = workers.at(-1);
    ac.abort();
    await assert.rejects(
      () => pendingProbe,
      err => err?.name === 'AbortError',
    );
    assert.equal(abortedWorker.closed, true);
    holdProbe = false;
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.VideoDecoder = prevVideoDecoder;
    globalThis.AudioContext = prevAudioContext;
  }
});

test('probeLocalFile deadline bounds hung codec checks without leaking handles on late resolve or reject', async t => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { probeLocalFile } = ubuMod;

  const prevWorker = globalThis.Worker;
  const prevVideoDecoder = globalThis.VideoDecoder;
  const prevAudioContext = globalThis.AudioContext;

  const workers = [];
  let codecCheckImpl = async () => ({ supported: true });

  async function flush() {
    await new Promise(resolve => setImmediate(resolve));
  }

  async function waitForTermination(worker, maxMs = 5000) {
    let done = false;
    worker.terminated.then(() => {
      done = true;
    });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !done; elapsed += 50) {
      t.mock.timers.tick(50);
      await flush();
    }
    assert.ok(done, 'expected worker to terminate within virtual timer budget');
    await worker.terminated;
  }

  class CountingWorker {
    constructor() {
      this.closeCount = 0;
      this.terminateCount = 0;
      this.onmessage = null;
      this.onerror = null;
      this._resolveTerminated = null;
      this.terminated = new Promise(resolve => {
        this._resolveTerminated = resolve;
      });
      workers.push(this);
    }
    postMessage(msg) {
      if (msg.type === 'close') {
        this.closeCount++;
        return;
      }
      if (msg.type === 'init' && msg.probeOnly) {
        queueMicrotask(() => {
          if (this.closeCount > 0 || this.terminateCount > 0) return;
          this.onmessage?.({
            data: {
              type: 'probed',
              duration: 120,
              video: { codec: 'h264', webCodecsCodec: 'avc1.640028', width: 1920, height: 1080 },
              audioTracks: [
                { id: 'local-a-1', default: true },
                { id: 'local-a-2', default: false },
              ],
              subtitleTracks: [{ id: 'local-s-3', codec: 'ass', delivery: 'ass', available: true }],
              chapters: [],
            },
          });
        });
      }
    }
    terminate() {
      this.terminateCount++;
      this._resolveTerminated?.();
    }
  }

  function makeFakeFile(name = 'movie.mkv', size = 2048) {
    return {
      size,
      name,
      slice(start = 0, end = size) {
        const len = Math.max(0, Math.min(size, end) - Math.max(0, start));
        return { arrayBuffer: async () => new Uint8Array(len).buffer };
      },
    };
  }

  globalThis.Worker = CountingWorker;
  globalThis.VideoDecoder = class DeferredVideoDecoder {
    static isConfigSupported(cfg) {
      return codecCheckImpl(cfg);
    }
  };
  globalThis.AudioContext = undefined;
  t.mock.timers.enable({ apis: ['setTimeout'] });

  try {
    // Hung VideoDecoder.isConfigSupported() is bounded by probe deadline; late resolve/reject cannot leak handles
    let resolveHungCodec;
    let rejectHungCodec;
    let markHungCodec1;
    const hungCodec1Started = new Promise(resolve => {
      markHungCodec1 = resolve;
    });
    codecCheckImpl = () => {
      markHungCodec1();
      return new Promise((resolve, reject) => {
        resolveHungCodec = resolve;
        rejectHungCodec = reject;
      });
    };
    const hungWorkerStart = workers.length;
    const hungProbe1 = assert.rejects(
      () =>
        probeLocalFile(makeFakeFile('hung1.mkv'), { ubuplayerEnabled: true, keepPrepared: true, probeTimeoutMs: 25 }),
      /timed out/i,
    );
    await hungCodec1Started;
    const hungWorker1 = workers[hungWorkerStart];
    t.mock.timers.tick(25);
    await hungProbe1;
    await waitForTermination(hungWorker1);
    assert.equal(hungWorker1.closeCount, 1, 'hung codec check closes worker exactly once');
    assert.equal(hungWorker1.terminateCount, 1, 'hung codec check terminates worker exactly once');
    // Late success after timeout must be ignored cleanly
    resolveHungCodec({ supported: true });
    await flush();
    t.mock.timers.tick(100);
    await flush();
    assert.equal(hungWorker1.closeCount, 1);
    assert.equal(hungWorker1.terminateCount, 1);

    // Late rejection after timeout must also be ignored cleanly
    let markHungCodec2;
    const hungCodec2Started = new Promise(resolve => {
      markHungCodec2 = resolve;
    });
    codecCheckImpl = () => {
      markHungCodec2();
      return new Promise((_, reject) => {
        rejectHungCodec = reject;
      });
    };
    const hungWorkerStart2 = workers.length;
    const hungProbe2 = assert.rejects(
      () =>
        probeLocalFile(makeFakeFile('hung2.mkv'), { ubuplayerEnabled: true, keepPrepared: true, probeTimeoutMs: 25 }),
      /timed out/i,
    );
    await hungCodec2Started;
    const hungWorker2 = workers[hungWorkerStart2];
    t.mock.timers.tick(25);
    await hungProbe2;
    await waitForTermination(hungWorker2);
    assert.equal(hungWorker2.closeCount, 1);
    assert.equal(hungWorker2.terminateCount, 1);
    rejectHungCodec(new Error('late codec check failure'));
    await flush();
    t.mock.timers.tick(100);
    await flush();
    assert.equal(hungWorker2.closeCount, 1);
    assert.equal(hungWorker2.terminateCount, 1);
  } finally {
    t.mock.timers.reset();
    globalThis.Worker = prevWorker;
    globalThis.VideoDecoder = prevVideoDecoder;
    globalThis.AudioContext = prevAudioContext;
  }
});

test('Phase 6 GPU polish: dynamic peak detection, Oklab gamut mapping, deband modes, and GPU scaling', async () => {
  const gpuMod = await import(pathToFileURL(path.join(__dirname, '..', 'web', 'ubuplayer-gpu.js')).href);
  const {
    nitsToPq,
    updateDynamicPeakState,
    perceptualGamutMapBt709,
    computeCanvasTargetSize,
    computeTonemapUniforms,
    SDR_WHITE_NITS,
  } = gpuMod;

  const dstMaxPq = nitsToPq(SDR_WHITE_NITS);
  const srcMinPq = nitsToPq(0.005);

  // 1. Dynamic peak detection: instant initial lock, smooth IIR filtering, scene-cut reset, and dark-scene 1:1 identity
  const s1 = updateDynamicPeakState(null, nitsToPq(1000), 0.35, dstMaxPq, srcMinPq);
  assert.equal(s1.sceneCut, true, 'first frame locks immediately');
  assert.ok(Math.abs(s1.effMaxPq - nitsToPq(1000)) < 1e-6);
  assert.ok(s1.kneeStart > 0 && s1.kneeStart < 1, '1000-nit scene engages BT.2390 shoulder');

  // Small gradual change within same scene -> smooth IIR (no scene cut)
  const s2 = updateDynamicPeakState(s1, nitsToPq(2000), 0.37, dstMaxPq, srcMinPq);
  assert.equal(s2.sceneCut, false, 'small luminance shift does not trigger scene cut');
  assert.ok(s2.effMaxPq > s1.effMaxPq && s2.effMaxPq < nitsToPq(1100), 'peak smooths gradually');

  // Abrupt cut to dark scene (80 nits, below 203-nit SDR white) -> instant reset + 1:1 identity (no brightening!)
  const s3 = updateDynamicPeakState(s2, nitsToPq(80), 0.15, dstMaxPq, srcMinPq);
  assert.equal(s3.sceneCut, true, 'abrupt avg PQ drop triggers scene cut');
  assert.ok(Math.abs(s3.effMaxPq - dstMaxPq) < 1e-6, 'dark scene clamps peak to SDR white');
  assert.equal(s3.maxLumNorm, 1.0, 'dark scene keeps maxLumNorm=1.0');
  assert.equal(s3.kneeStart, 1.0, 'dark scene keeps kneeStart=1.0 (exact 1:1 identity)');

  // 2. Perceptual Oklab gamut mapping: in-gamut passthrough, wide-gamut negative channels, >1.0 highlight compression
  const inGamut = perceptualGamutMapBt709([0.25, 0.5, 0.75]);
  assert.deepEqual(inGamut, [0.25, 0.5, 0.75], 'in-gamut BT.709 passes through untouched');

  // Pure BT.2020 red mapped to BT.709 linear: [1.6605, -0.1246, -0.0182] * 0.5
  const wideRed = perceptualGamutMapBt709([0.8302, -0.0623, -0.0091]);
  assert.ok(
    wideRed.every(c => c >= 0 && c <= 1),
    'wide-gamut red maps inside [0, 1]^3',
  );
  assert.ok(wideRed[0] > wideRed[1] && wideRed[0] > wideRed[2], 'wide-gamut red preserves dominant red hue');

  // Saturated bright highlight > 1.0 (e.g. orange [1.6, 0.7, 0.1]): must stay in [0, 1] without clipping to yellow
  const brightOrange = perceptualGamutMapBt709([1.6, 0.7, 0.1]);
  assert.ok(
    brightOrange.every(c => c >= 0 && c <= 1),
    'bright highlight compresses inside [0, 1]^3',
  );
  assert.ok(brightOrange[0] > brightOrange[1] && brightOrange[1] > brightOrange[2], 'preserves orange hue order');

  // 3. GPU canvas target size & scaling mode
  assert.deepEqual(
    computeCanvasTargetSize(1920, 1080, 3840, 2160, 'high'),
    { width: 3840, height: 2160, scaleMode: 'upscale' },
    '1080p on 4K display upscales to 4K',
  );
  assert.deepEqual(
    computeCanvasTargetSize(3840, 2160, 1920, 1080, 'high'),
    { width: 1920, height: 1080, scaleMode: 'downscale' },
    '4K on 1080p display downscales to 1080p',
  );
  assert.deepEqual(
    computeCanvasTargetSize(1920, 800, 1920, 1080, 'high'),
    { width: 1920, height: 800, scaleMode: 'native' },
    '2.40:1 1920x800 inside 1920x1080 stays native 1:1',
  );
  assert.deepEqual(
    computeCanvasTargetSize(1920, 1080, 3840, 2160, 'standard'),
    { width: 1920, height: 1080, scaleMode: 'native' },
    'standard scaling keeps video native resolution',
  );

  // 4. computeTonemapUniforms respects peakDetect, debandMode, and scalingMode
  const uAutoSdr = computeTonemapUniforms({ hdr: false }, null, { debandMode: 'auto' });
  assert.equal(uAutoSdr.debandEnabled, false, 'deband=auto is off for SDR');
  const uOnSdr = computeTonemapUniforms({ hdr: false }, null, { debandMode: 'on' });
  assert.equal(uOnSdr.debandEnabled, true, 'deband=on enables debanding on SDR');
  const uOffHdr = computeTonemapUniforms({ hdr: true, hdrKind: 'hdr10' }, null, {
    debandMode: 'off',
    peakDetect: false,
  });
  assert.equal(uOffHdr.debandEnabled, false, 'deband=off disables HDR debanding');
  assert.equal(uOffHdr.peakDetectEnabled, false, 'peakDetect=false selects static peak');
});

test('UbuPlayer tracks truthful multi-range historical buffers and HttpRangeReader LRU cache', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '..', 'web', 'ubuplayer.js')).href);
  const { UbuPlayer, HttpRangeReader, mergeBufferedRanges } = ubuMod;

  // Range merging, sorting, and clamping
  assert.deepEqual(
    mergeBufferedRanges(
      [
        { start: 200, end: 215 },
        { start: 10, end: 25 },
        { start: 25.2, end: 40 },
        { start: 700, end: 730 },
      ],
      450,
      462,
      716.5,
    ),
    [
      [10, 40],
      [200, 215],
      [450, 462],
      [700, 716.5],
    ],
  );

  // 3. HttpRangeReader LRU eviction + truthful UbuPlayer multi-range buffered tracking
  const evictedLog = [];
  const reader = new HttpRangeReader('https://example.test/4k-remux.mp4', {
    fileSize: 100 * 1024 * 1024,
    maxChunks: 2,
    onEvict: chunks => evictedLog.push(...chunks),
  });
  reader.storeChunk(1, new Uint8Array(8));
  reader.storeChunk(5, new Uint8Array(8));
  assert.equal(reader.hasChunk(1), true);
  assert.equal(reader.hasChunk(5), true);
  assert.deepEqual(evictedLog, []);

  // Construct a lightweight UbuPlayer instance without booting real Worker/AudioContext
  const player = Object.create(UbuPlayer.prototype);
  player.destroyed = false;
  player._duration = 720;
  player.seekGen = 1;
  player.bufferedStart = 0;
  player.bufferedEnd = 0;
  player.cachedTimeSpans = [];
  player.bufferedRanges = [];
  player.reader = reader;
  player.buffered = {
    length: 0,
    start: index => {
      if (!Number.isInteger(index) || index < 0 || index >= player.bufferedRanges.length) {
        throw new DOMException('Index out of bounds');
      }
      return player.bufferedRanges[index][0];
    },
    end: index => {
      if (!Number.isInteger(index) || index < 0 || index >= player.bufferedRanges.length) {
        throw new DOMException('Index out of bounds');
      }
      return player.bufferedRanges[index][1];
    },
  };
  reader.onEvict = chunks => {
    evictedLog.push(...chunks);
    player.updateBufferedObject();
  };

  // First playback window at 10-25s backed by chunk 1
  player.bufferedStart = 10;
  player.bufferedEnd = 25;
  player.recordChunkSpans([{ start: 10, end: 25, minChunk: 1, maxChunk: 1 }]);
  player.updateBufferedObject();
  assert.equal(player.buffered.length, 1);
  assert.equal(player.buffered.start(0), 10);
  assert.equal(player.buffered.end(0), 25);

  // Seek to 450-465s backed by chunk 5: both historical (10-25s) and active (450-465s) ranges appear
  player.bufferedStart = 450;
  player.bufferedEnd = 465;
  player.recordChunkSpans([{ start: 450, end: 465, minChunk: 5, maxChunk: 5 }]);
  player.updateBufferedObject();
  assert.equal(player.buffered.length, 2);
  assert.deepEqual(
    [
      [player.buffered.start(0), player.buffered.end(0)],
      [player.buffered.start(1), player.buffered.end(1)],
    ],
    [
      [10, 25],
      [450, 465],
    ],
  );
  assert.equal(player.isBufferedAt(15), true);
  assert.equal(player.isBufferedAt(455), true);
  assert.equal(player.isBufferedAt(200), false);
  assert.throws(() => player.buffered.start(2), DOMException);

  // Storing chunk 9 evicts oldest chunk (1) -> historical range 10-25s disappears immediately
  reader.storeChunk(9, new Uint8Array(8));
  assert.deepEqual(evictedLog, [1]);
  assert.equal(reader.hasChunk(1), false);
  assert.equal(player.buffered.length, 1);
  assert.equal(player.buffered.start(0), 450);
  assert.equal(player.buffered.end(0), 465);
  assert.equal(player.isBufferedAt(15), false);

  // Live preset updates resize reader maxChunks and notify worker
  const posted = [];
  player.options = { deviceMemory: 8 };
  player.worker = { postMessage: msg => posted.push(msg) };
  player.setBufferPreset('max');
  assert.equal(reader.maxChunks, 256);
  assert.deepEqual(posted[0], {
    type: 'setBufferBudget',
    maxVideoPacketBytes: 384 * 1024 * 1024,
    maxCachedBlocks: 64,
    aheadSeconds: 120,
  });
  reader.setMaxChunks(1);
  assert.equal(reader.hasChunk(5), false);
  assert.equal(reader.hasChunk(9), true);
});

test('offline playback applies transport-bar relative seeks and tracks-menu track changes', async t => {
  const offlineMod = require('../web/watch/offline-player.js');
  const calls = [];
  const ubu = {
    currentTime: 100,
    selectAudio: id => calls.push(['audio', id]),
    selectSubtitle: id => calls.push(['subtitle', id]),
  };
  const context = mountModule(offlineMod, {
    ubuplayer: ubu,
    state: {
      offlineLocal: true,
      state: { position: 100, duration: 600, paused: false },
      tracks: { audio: [{ id: 'local-a-0' }, { id: 'local-a-1', default: true }], subtitles: [] },
    },
    captions: { setLocalSubtitle: spec => calls.push(['captions', spec]) },
    time: { setInterval() {}, clearInterval() {} },
  });
  t.after(context.restore);
  const run = command => context.api.executeOffline(command);
  // The transport bar and arrow keys send `seconds`.
  await run({ action: 'media.seek.relative', args: { seconds: -15 } });
  assert.equal(ubu.currentTime, 85);
  await run({ action: 'media.tracks.set', args: { mediaVersion: 1, streamVersion: 1, subtitleId: 'local-s-2' } });
  await run({ action: 'media.tracks.set', args: { audioId: 'auto', subtitleId: 'off' } });
  assert.deepEqual(calls, [
    ['subtitle', 'local-s-2'],
    ['audio', 'local-a-1'],
    ['subtitle', null],
    ['captions', null],
  ]);
  assert.equal(context.view.state.tracks.subtitleChoice, 'off');
  const delayed = Promise.withResolvers();
  ubu.selectSubtitle = id => (id ? delayed.promise : Promise.resolve(true));
  const stale = run({ action: 'media.tracks.set', args: { subtitleId: 'local-s-2' } });
  assert.equal(context.view.state.tracks.subtitleChoice, 'off', 'waiting for renderer acceptance');
  await run({ action: 'media.tracks.set', args: { subtitleId: 'off' } });
  delayed.resolve(true);
  assert.equal((await stale).status, 'unavailable');
  assert.equal(context.view.state.tracks.subtitleChoice, 'off');
});

function capturePlayerMessages(t) {
  const posted = [];
  const prevWorker = globalThis.Worker;
  globalThis.Worker = class {
    postMessage(msg) {
      posted.push(msg);
    }
    terminate() {}
  };
  t.after(() => {
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  });
  return posted;
}

test('subtitle selection waits for renderer acceptance and settles interrupted requests without failing playback', async t => {
  const { UbuPlayer } = await import('../web/ubuplayer.js');
  capturePlayerMessages(t);
  const pending = Promise.withResolvers();
  const signals = [];
  const player = new UbuPlayer(null, { file: new Blob(['movie']) }, () => 0, assert.fail, {
    duration: 10,
    onSubtitleInit: (msg, signal) => {
      signals.push(signal);
      return msg.subtitleId === 'slow' ? pending.promise : msg.subtitleId === 'valid';
    },
  });
  t.after(() => player.destroy());
  await new Promise(setImmediate);
  const select = subtitleId => {
    const result = player.selectSubtitle(subtitleId);
    player.handleWorkerMessage({ type: 'subtitleInit', subtitleId, subGen: player.subGen });
    return result;
  };
  const first = select('slow');
  assert.equal(await select('valid'), true);
  assert.equal(await first, false);
  assert.equal(signals[0].aborted, true);
  pending.resolve(true);
  await new Promise(setImmediate);
  assert.equal(player.selectedSubtitleId, 'valid');
  assert.equal(await select('refused'), false);
  const unknown = player.selectSubtitle('missing');
  player.handleWorkerMessage({ type: 'subtitleRejected', subGen: player.subGen });
  assert.equal(await unknown, false);
  const failure = player.selectSubtitle('broken');
  player.handleWorkerMessage({ type: 'error', kind: 'subtitle-switch', subGen: player.subGen });
  assert.equal(await failure, false);
  const beforeSeek = player.selectSubtitle('slow');
  player.seek(2);
  assert.equal(await beforeSeek, false);
  const beforeSwap = player.selectSubtitle('slow');
  await player.setSource({ file: new Blob(['next']) });
  assert.equal(await beforeSwap, false);
  assert.equal(player.destroyed, false);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = player.selectSubtitle('stalled');
  t.mock.timers.tick(16000);
  assert.equal(await stalled, false);
  t.mock.timers.reset();
  const beforeStop = player.selectSubtitle('slow');
  player.destroy();
  assert.equal(await beforeStop, false);
});

test('UbuPlayer accepts a short final audio batch and waits for pictures beyond the header duration', async t => {
  const { UbuPlayer } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  capturePlayerMessages(t);
  const player = new UbuPlayer(null, { file: new Blob(['movie']) }, () => 0, assert.fail, { duration: 3 });
  t.after(() => player.destroy());
  await new Promise(setImmediate);
  const events = [];
  player.addEventListener('ended', () => events.push('ended'));
  const progress = { type: 'progress', bufferedStart: 0, bufferedEnd: 4, mediaEnd: 4, videoEof: true, audioEof: true };
  player.handleWorkerMessage(progress);
  assert.equal(player.clampTime(3.95), 3.95, 'the final picture is reachable');
  Object.assign(player, { _paused: false, anchorMediaTime: 4, anchorPerfMs: performance.now() });
  player.beginAudioSwitch();
  const clock = {
    type: 'clock',
    audioGen: player.audioGen,
    seekGen: player.seekGen,
    bufferedSeconds: 0.05,
    underruns: 0,
  };
  player.handleWorkletMessage(clock);
  assert.equal(player.audioSwitchGen, player.audioGen);
  player.handleWorkletMessage({ ...clock, inputEnded: true });
  assert.equal(player.audioSwitchGen, 0, 'no more samples can arrive to meet the normal threshold');
  assert.notEqual(player.audioDrainedGen, player.audioGen, 'input EOF did not drain the audio');
  const drained = { ...clock, inputEnded: true, eofDrained: true, bufferedSeconds: 0 };
  player.handleWorkletMessage(drained);
  assert.deepEqual(events, [], 'audio alone cannot finish the movie');
  player.handleWorkerMessage({ ...progress, videoDrained: true });
  player.handleWorkerMessage({ ...progress, videoDrained: true });
  assert.deepEqual(events, ['ended']);
});

test('worker draw time is distinct from callback receipt, and lost canvases cannot supply readiness', async t => {
  const { UbuPlayer } = await import('../web/ubuplayer.js');
  capturePlayerMessages(t);
  const failures = [];
  const player = new UbuPlayer(
    null,
    { file: new Blob(['movie']) },
    () => 0,
    (_, err) => failures.push(err.kind),
  );
  t.after(() => player.destroy());
  await new Promise(setImmediate);
  const reports = [];
  player.requestVideoFrameCallback((now, meta) => reports.push({ now, meta }));
  const submissionTime = performance.timeOrigin + performance.now() - 100;
  const frame = {
    type: 'framePresented',
    totalVideoFrames: 1,
    droppedVideoFrames: 0,
    bufferedStart: 0,
    bufferedEnd: 2,
    mediaTime: 0,
    submissionTime,
    width: 320,
    height: 180,
  };
  player.handleWorkerMessage(frame);
  const [{ now, meta }] = reports;
  assert.equal(meta.sampled, true);
  assert.equal(meta.expectedDisplayTime, undefined);
  assert.equal(meta.presentationTime, undefined);
  assert.equal(meta.submissionTime, submissionTime - performance.timeOrigin);
  assert.ok(now - meta.submissionTime >= 99);
  assert.equal(player.readyState, 4);
  const lost = { type: 'rendererLost', message: 'Video rendering context lost.' };
  player.requestVideoFrameCallback(() => reports.push('late'));
  player.handleWorkerMessage(lost);
  player.handleWorkerMessage(frame);
  player.handleWorkerMessage(lost);
  assert.equal(reports.length, 1);
  assert.equal(player.readyState, 0);
  assert.equal(player.buffered.length, 0);
  assert.equal(player.getVideoPlaybackQuality().totalVideoFrames, 0);
  assert.equal(player.ended, false);
  assert.deepEqual(failures, ['render-failed']);
});

test('UbuPlayer ignores late startup and swap probe failures after another source takes over', async t => {
  const { UbuPlayer } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  capturePlayerMessages(t);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const held = probe => ({ reader: { probe: () => probe.promise, abort() {} } });
  const failures = [];
  const player = new UbuPlayer(
    null,
    held(first),
    () => 0,
    message => failures.push(message),
  );
  t.after(() => player.destroy());
  const swap = player.setSource(held(second));
  await player.setSource({ file: new Blob(['third']) }, { audioId: 'local-a-0' }, message => failures.push(message));
  const worker = player.worker;
  player.selectAudio('local-a-1');
  player.selectSubtitle('local-s-2');

  first.reject(new Error('late startup 503'));
  await new Promise(setImmediate);
  second.reject(new Error('late swap 503'));
  await swap;
  assert.deepEqual(failures, []);
  assert.equal(player.destroyed, false);
  assert.equal(player.worker, worker);
  assert.equal(player.selectedAudioId, 'local-a-1');
  assert.equal(player.selectedSubtitleId, 'local-s-2');

  const current = Promise.withResolvers();
  const activeSwap = player.setSource(held(current));
  const error = Object.assign(new Error('current file unavailable'), { kind: 'direct-failed' });
  current.reject(error);
  await assert.rejects(activeSwap, error);
});

test('UbuPlayer reports a current probe failure even after a seek', async t => {
  const { UbuPlayer } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  capturePlayerMessages(t);
  const probe = Promise.withResolvers();
  const failures = [];
  const player = new UbuPlayer(
    null,
    { reader: { probe: () => probe.promise, abort() {} } },
    () => 0,
    (message, error) => failures.push(error),
  );
  t.after(() => player.destroy());
  player.seek(12);
  const error = Object.assign(new Error('expired'), { kind: 'grant-expired' });
  probe.reject(error);
  await new Promise(setImmediate);
  assert.equal(player.destroyed, true);
  assert.deepEqual(failures, [error]);
});

test('a replacement player keeps its metadata and track choices when old worker replies arrive', async t => {
  const { UbuPlayer } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const posted = capturePlayerMessages(t);
  const failures = [];
  const metadata = [];
  const player = new UbuPlayer(
    null,
    { file: new Blob(['first']) },
    () => 0,
    message => failures.push(message),
  );
  t.after(() => player.destroy());
  await new Promise(setImmediate);
  const first = posted.find(msg => msg.type === 'init');
  const probe = Promise.withResolvers();
  const swap = player.setSource(
    { reader: { probe: () => probe.promise, abort() {} } },
    { audioId: 'second', onMetadata: m => metadata.push(m.duration) },
    message => failures.push(message),
  );
  const stale = () => {
    player.handleWorkerMessage({ type: 'ready', sourceGen: first.sourceGen, duration: 4, selectedAudioId: 'first' });
    player.handleWorkerMessage({ type: 'error', sourceGen: first.sourceGen, message: 'old file failed' });
  };
  stale();
  player.selectAudio('third');
  player.selectSubtitle('new-caption');
  probe.resolve({ fileSize: 12, initialBytes: new Uint8Array(12) });
  await swap;
  const current = posted.find(msg => msg.type === 'setSource');
  assert.notEqual(first.sourceGen, current.sourceGen);
  assert.equal(current.audioId, 'third');
  assert.ok(!posted.some(msg => ['selectAudio', 'selectSubtitle'].includes(msg.type)));
  stale();
  player.selectAudio('fourth');
  player.handleWorkerMessage({
    type: 'ready',
    sourceGen: current.sourceGen,
    duration: 6,
    selectedAudioId: 'third',
    audioGen: current.audioGen,
    subGen: current.subGen,
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(metadata, [6]);
  assert.equal(player.selectedAudioId, 'fourth');
  assert.equal(posted.at(-1).subtitleId, 'new-caption');
});

test('late read failures after a seek only revoke playback for a source-wide denial', async t => {
  const { UbuPlayer } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  capturePlayerMessages(t);
  const failures = [];
  let demand;
  const reader = {
    probe: async () => ({ fileSize: 64, initialBytes: new Uint8Array(8) }),
    read: () => demand.promise,
    abort() {},
  };
  const player = new UbuPlayer(
    null,
    { reader },
    () => 0,
    (_, error) => failures.push(error),
  );
  t.after(() => player.destroy());
  await new Promise(setImmediate);
  for (const status of [503, 403]) {
    demand = Promise.withResolvers();
    player.handleWorkerMessage({ type: 'read', id: status, seekGen: player.seekGen, start: 8, end: 16 });
    player.seek(12);
    const error = Object.assign(new Error('range failed'), { kind: 'direct-failed', status });
    demand.reject(error);
    await new Promise(setImmediate);
    assert.deepEqual(failures, status === 403 ? [error] : []);
    assert.equal(player.destroyed, status === 403);
  }
});

test('UbuPlayer seeks made before the worker has a source start there, on the generation the worker reports', async t => {
  const { UbuPlayer } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const posted = capturePlayerMessages(t);
  let releaseProbe;
  const reader = () => ({
    probe: () =>
      new Promise(resolve => {
        releaseProbe = () => resolve({ fileSize: 1000, initialBytes: new Uint8Array(8) });
      }),
    abort() {},
  });
  const until = async cond => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise(r => setTimeout(r, 1));
    assert.ok(cond());
  };

  // First load: the room's sync seek lands while the engine boots and the file is probed.
  const player = new UbuPlayer(
    null,
    { reader: { ...reader(), peerPieceBytes: SWARM_PIECE_BYTES } },
    () => 0,
    () => {},
    {},
  );
  player.seek(42);
  await until(() => releaseProbe);
  releaseProbe();
  await until(() => posted.some(m => m.type === 'init'));
  const init = posted.find(m => m.type === 'init');
  assert.equal(posted.filter(m => m.type === 'seek').length, 0, 'no seek reaches a worker without a source');
  assert.equal(init.seekGen, player.seekGen, 'worker starts on the generation the player waits for');
  assert.equal(init.startTime, 42);
  assert.equal(init.peerPieceBytes, SWARM_PIECE_BYTES);

  // In-place swap: a seek during the new file's probe must not go to the old source.
  posted.length = 0;
  releaseProbe = undefined;
  Object.assign(player, { audioSwitchGen: 1, audioSwitchTargetTime: 0 });
  const swap = player.setSource({ reader: reader() }, {});
  assert.equal(player.audioSwitchGen, 0, 'a track switch in the old source cannot start the new one');
  await until(() => releaseProbe);
  player.seek(7);
  player.handleWorkerMessage({ type: 'read', id: 1, start: 0, end: 8 });
  releaseProbe();
  await swap;
  assert.equal(
    posted.some(m => m.type === 'readResult'),
    false,
    'the new file never answers a read of the old one',
  );
  const next = posted.find(m => m.type === 'setSource');
  assert.equal(posted.filter(m => m.type === 'seek').length, 0, 'the old source is not seeked');
  assert.equal(next.seekGen, player.seekGen);
  assert.equal(next.startTime, 7);
  assert.equal(next.peerPieceBytes, undefined, 'the next reader chooses its own block size');
  player.destroy();
});

test('nearestVsyncShouldPresent locks 24p to exact 5-vblank (120 Hz) and 6-vblank (144 Hz) cadences', async () => {
  const { nearestVsyncShouldPresent } = await import(
    pathToFileURL(path.join(__dirname, '../web/refresh-rate.js')).href
  );
  for (const [displayHz, expectedVblanks] of [
    [120, 5],
    [144, 6],
  ]) {
    const displayFrameSec = 1 / displayHz;
    const contentFrameSec = 1 / 24;
    let nextFrameIdx = 0;
    const presentedAtVblank = [];
    for (let vblank = 0; vblank < displayHz; vblank++) {
      const mediaNow = vblank * displayFrameSec;
      const pts = nextFrameIdx * contentFrameSec;
      if (nearestVsyncShouldPresent({ leadSec: pts - mediaNow, displayFrameSec, clockRate: 1 })) {
        presentedAtVblank.push(vblank);
        nextFrameIdx++;
      }
    }
    for (let i = 1; i < presentedAtVblank.length; i++) {
      assert.equal(
        presentedAtVblank[i] - presentedAtVblank[i - 1],
        expectedVblanks,
        `expected ${expectedVblanks} vblanks between frames at ${displayHz} Hz`,
      );
    }
  }
});

test('master clock eliminates clamp bias/backward snaps, live selectAudio prerolls ahead, and play resets anchors', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const postedWorklet = [];
  for (const outputLatencySec of [0.02, 0.16]) {
    const p = Object.create(ubuMod.UbuPlayer.prototype);
    Object.assign(p, {
      _paused: false,
      _seeking: false,
      _duration: 600,
      _playbackRate: 1.0,
      hasAudioTrack: true,
      audioGen: 0,
      audioSwitchGen: 0,
      workletClockValid: false,
      anchorMediaTime: 10.0,
      anchorContextTime: null,
      downstreamAudioLatencySec: 0.006,
      _lastMonotonicMediaTime: null,
      lastUnderruns: 0,
      underrunWaiting: false,
      seekGen: 0,
      destroyed: false,
      listeners: new Map(),
      options: {},
    });
    let simWallMs = 1000;
    p.audioContext = {
      state: 'running',
      sampleRate: 48000,
      baseLatency: 0.01,
      outputLatency: outputLatencySec - 0.01,
      get currentTime() {
        return 50.0 + (simWallMs - 1000) / 1000;
      },
      getOutputTimestamp() {
        if (simWallMs - 1000 < 24) return { contextTime: 0, performanceTime: performance.now() };
        return {
          contextTime: 50.0 + (simWallMs - 1000) / 1000 - outputLatencySec,
          performanceTime: performance.now(),
        };
      },
    };
    let prev = null;
    let frozen = 0;
    const errorsMs = [];
    for (let tMs = 0; tMs <= 200; tMs += 4) {
      simWallMs = 1000 + tMs;
      if (tMs % 32 === 0) {
        p.handleWorkletMessage({
          type: 'clock',
          seekGen: 0,
          audioGen: 0,
          contextTime: 50.0 + tMs / 1000,
          mediaSample: (10.0 + tMs / 1000) * 48000,
          bufferedSeconds: 5.0,
          underruns: 0,
          playing: true,
          eofDrained: false,
        });
      }
      const cur = p.currentTime;
      const expectedPhysical = 10.0 + tMs / 1000 - outputLatencySec - 0.006;
      errorsMs.push(Math.abs(cur - expectedPhysical) * 1000);
      if (prev !== null) {
        assert.ok(cur >= prev - 1e-6, `Clock snapped backward at ${tMs}ms (${prev} -> ${cur})`);
        if (Math.abs(cur - prev) < 1e-5) frozen++;
      }
      prev = cur;
    }
    const meanErrMs = errorsMs.reduce((a, b) => a + b, 0) / errorsMs.length;
    assert.ok(meanErrMs < 2.0, `Mean clock error ${meanErrMs.toFixed(2)}ms exceeded 2.0ms`);
    assert.equal(frozen, 0);
  }

  const pSwitch = Object.create(ubuMod.UbuPlayer.prototype);
  const postedWorker = [];
  Object.assign(pSwitch, {
    _paused: false,
    _seeking: false,
    _duration: 600,
    _playbackRate: 1.0,
    hasAudioTrack: true,
    selectedAudioId: 'a1',
    audioMode: 'normal',
    audioGen: 1,
    audioSwitchGen: 0,
    workletClockValid: true,
    anchorMediaTime: 25.0,
    anchorContextTime: 100.0,
    anchorPerfMs: performance.now() - 100,
    downstreamAudioLatencySec: 0.006,
    _lastMonotonicMediaTime: 25.0,
    lastUnderruns: 0,
    underrunWaiting: false,
    seekGen: 0,
    destroyed: false,
    abort: new AbortController(),
    listeners: new Map(),
    frameCallbacks: new Map(),
    options: {},
    workletNode: { port: { postMessage: m => postedWorklet.push(m) } },
    worker: { postMessage: m => postedWorker.push(m), terminate() {} },
    bufferBudget: ubuMod.ubuPlayerBufferBudget(8),
    audioContext: {
      state: 'running',
      sampleRate: 48000,
      baseLatency: 0.01,
      outputLatency: 0.04,
      currentTime: 100.2,
      getOutputTimestamp: () => ({ contextTime: 100.15, performanceTime: performance.now() }),
    },
  });
  const beforeSwitch = pSwitch.currentTime;
  pSwitch.selectAudio('a2');
  const resetMsg = postedWorklet.find(m => m.type === 'reset');
  assert.ok(resetMsg && resetMsg.startSample > Math.round(beforeSwitch * 48000));
  pSwitch.handleWorkletMessage({
    type: 'clock',
    seekGen: 0,
    audioGen: resetMsg.audioGen - 1,
    bufferedSeconds: 5,
    eofDrained: true,
  });
  assert.equal(pSwitch.workletBufferedSeconds, 0, 'the old track cannot supply readiness after a switch');
  pSwitch.handleWorkletMessage({
    type: 'clock',
    seekGen: 0,
    audioGen: pSwitch.audioGen,
    contextTime: 100.45,
    mediaSample: resetMsg.startSample,
    bufferedSeconds: 0.25,
    underruns: 0,
    playing: true,
    eofDrained: false,
  });
  assert.ok(pSwitch.currentTime >= beforeSwitch - 1e-6);
  postedWorklet.length = 0;
  pSwitch.selectAudio('a1');
  assert.equal(postedWorker.at(-1).splice, true);
  assert.deepEqual(postedWorklet, [], 'the running worklet stays audible until the new decoder supplies PCM');
  assert.equal(pSwitch.workletClockValid, true);
  pSwitch._paused = true;
  await pSwitch.play();
  assert.equal(pSwitch.workletClockValid, false);
  assert.equal(pSwitch.anchorContextTime, null);
  pSwitch.destroy();
});

test('UbuPlayerAudioCore keeps THD+N < -110 dB, clamps sample-0 spikes, crossfades WSOLA exit cleanly, and preserves anti-phase pitch', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const sr = 48000;
  const N = 4800;
  const sineL = new Float32Array(N);
  const sineR = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    sineL[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / sr);
    sineR[i] = sineL[i];
  }
  const coreThd = new UbuPlayerAudioCore({ sampleRate: sr });
  coreThd.reset(0, { seekGen: 1, audioGen: 1 });
  coreThd.push([sineL, sineR], 0);
  coreThd.playing = true;
  const rendered = new Float32Array(N);
  const bL = new Float32Array(128);
  const bR = new Float32Array(128);
  for (let off = 0; off + 128 <= N; off += 128) {
    coreThd.render([bL, bR]);
    rendered.set(bL, off);
  }
  const d = coreThd.limiterLookahead;
  let errEnergy = 0,
    sigEnergy = 0;
  for (let i = d; i < N - 128; i++) {
    const diff = rendered[i] - sineL[i - d];
    errEnergy += diff * diff;
    sigEnergy += sineL[i - d] * sineL[i - d];
  }
  assert.ok(10 * Math.log10(Math.max(1e-16, errEnergy / sigEnergy)) < -110);

  const coreSpike = new UbuPlayerAudioCore({ sampleRate: sr });
  coreSpike.reset(0, { seekGen: 1, audioGen: 1 });
  coreSpike.push([new Float32Array([2.5, -2.5]), new Float32Array([2.5, -2.5])], 0);
  coreSpike.eof = true;
  coreSpike.playing = true;
  coreSpike.render([bL, bR]);
  let spikeMax = 0;
  for (let i = 0; i < 128; i++) spikeMax = Math.max(spikeMax, Math.abs(bL[i]), Math.abs(bR[i]));
  assert.ok(spikeMax > 0.5 && spikeMax <= 0.9772);

  const inL = new Float32Array(sr * 3);
  const inR = new Float32Array(sr * 3);
  for (let i = 0; i < inL.length; i++) {
    inL[i] = 0.7 * Math.sin((2 * Math.PI * 440 * i) / sr);
    inR[i] = inL[i];
  }
  const wsolaCore = new UbuPlayerAudioCore({ sampleRate: sr });
  wsolaCore.reset(0, { seekGen: 1, audioGen: 1 });
  wsolaCore.push([inL, inR], 0);
  wsolaCore.playing = true;
  const out = new Float32Array(sr * 2);
  for (let off = 0; off < out.length; off += 128) {
    if (off === 128 * 40) wsolaCore.setRate(1.02);
    if (off === 128 * 250) wsolaCore.setRate(1.0);
    wsolaCore.render([bL, bR]);
    out.set(bL, off);
  }
  const nominalSlope = 0.7 * ((2 * Math.PI * 440) / sr);
  let maxSlope = 0;
  for (let i = 128 * 248; i < 128 * 265; i++) maxSlope = Math.max(maxSlope, Math.abs(out[i] - out[i - 1]));
  assert.ok(maxSlope <= nominalSlope * 1.15);

  const antiCore = new UbuPlayerAudioCore({ sampleRate: sr });
  const antiR = Float32Array.from(inL, x => -x);
  antiCore.reset(0, { seekGen: 1, audioGen: 1 });
  antiCore.push([inL, antiR], 0);
  antiCore.setRate(1.025);
  antiCore.playing = true;
  const antiOut = new Float32Array(sr);
  for (let off = 0; off < sr; off += 128) {
    antiCore.render([bL, bR]);
    antiOut.set(bL, off);
  }
  let crossings = 0;
  for (let i = 4800; i < 43200; i++) if (antiOut[i - 1] <= 0 && antiOut[i] > 0) crossings++;
  assert.ok(Math.abs(crossings / 0.8 - 440.0) <= 1.0);
});

test('multi-piece RPU linear_interp_flag=1, cooperative hold()/demand promotion, iPhone policy, and start/destroy race', async () => {
  const gpuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-gpu.js')).href);
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const policyMod = await import(pathToFileURL(path.join(__dirname, '../shared/playback-policy.mjs')).href);

  const b = new BitBuilder();
  b.u(62 << 1, 8);
  b.u(1, 8);
  b.u(25, 8);
  b.u(2, 6);
  b.u(18, 11);
  b.u(0, 4);
  b.u(0, 4);
  b.u(1, 1);
  b.u(0, 1);
  b.u(0, 2);
  b.ue(23);
  b.u(0, 2);
  b.u(1, 1);
  b.ue(2);
  b.ue(2);
  b.ue(4);
  b.u(0, 1);
  b.u(0, 3);
  b.u(1, 1);
  b.u(1, 1);
  b.u(0, 1);
  b.u(0, 1);
  b.ue(0);
  b.ue(1);
  b.ue(0);
  for (let c = 0; c < 3; c++) {
    b.ue(1);
    b.u(0, 10);
    b.u(511, 10);
    b.u(512, 10);
  }
  b.ue(0);
  b.ue(0);
  for (let c = 0; c < 3; c++) {
    b.ue(0);
    b.ue(0);
    b.u(1, 1);
    b.se(0);
    b.u(0, 23);
    b.se(0);
    b.u(1 << 21, 23);
    b.ue(0);
    b.ue(0);
    b.u(1, 1);
    b.se(1);
    b.u(0, 23);
  }
  const multiRpu = gpuMod.parseDolbyVisionRpu(b.toBytesWithEpb(), gpuMod.createDoviRpuContext(5));
  assert.ok(multiRpu);
  const curve0 = multiRpu.mapping.curves[0];
  assert.equal(curve0.numPieces, 2);
  const p1 = curve0.pivots[1];
  assert.ok(Math.abs(curve0.polyCoeffs[0][0] + curve0.polyCoeffs[0][1] * p1 - 0.25) < 1e-4);
  assert.ok(Math.abs(curve0.polyCoeffs[1][0] + curve0.polyCoeffs[1][1] * p1 - 0.25) < 1e-4);

  const pHold = Object.create(ubuMod.UbuPlayer.prototype);
  let abortedCount = 0;
  const holdWorkerMsgs = [];
  const reader = new ubuMod.HttpRangeReader('https://example.test/hold.mkv', { fileSize: 16 * 1024 * 1024 });
  reader.storeChunk(0, new Uint8Array([1, 2, 3]));
  reader.inflightControllers = new Set([{ abort: () => abortedCount++ }]);
  Object.assign(pHold, {
    destroyed: false,
    held: false,
    reader,
    worker: { postMessage: m => holdWorkerMsgs.push(m) },
  });
  pHold.hold(true);
  assert.equal(abortedCount, 1);
  assert.equal(reader.chunks.size, 1);
  pHold.hold(false);
  assert.deepEqual(holdWorkerMsgs.at(-1), { type: 'hold', held: false });

  let resolveFetch;
  let fetchAborted = false;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (_url, init) =>
    new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        fetchAborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      resolveFetch = () =>
        resolve(
          new Response(new Uint8Array([9, 8, 7, 6]), {
            status: 206,
            headers: { 'content-range': 'bytes 4194304-4194307/4194308' },
          }),
        );
    });
  try {
    const promoReader = new ubuMod.HttpRangeReader('https://example.test/promo.mkv', { fileSize: 4 * 1024 * 1024 + 4 });
    const specPromise = promoReader.getChunk(1, { speculative: true });
    const demandPromise = promoReader.getChunk(1);
    assert.equal(promoReader.inflightControllers.size, 0);
    promoReader.abortSpeculative();
    assert.equal(fetchAborted, false);
    resolveFetch();
    const [a, d] = await Promise.all([specPromise, demandPromise]);
    assert.equal(a.byteLength, 4);
    assert.equal(d.byteLength, 4);
  } finally {
    globalThis.fetch = prevFetch;
  }

  const uaIPhone =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
  const uaIPad =
    'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
  assert.equal(policyMod.isIPhone({ userAgent: uaIPhone }), true);
  assert.equal(policyMod.isIPhone({ userAgent: uaIPad }), false);
  const caps = {
    videoDecoder: true,
    audioWorklet: true,
    offscreenCanvas: true,
    wasm: true,
    worker: true,
    localFile: false,
  };
  assert.equal(policyMod.supportsUbuPlayer({ ...caps, navigator: { userAgent: uaIPhone } }), false);
  assert.equal(policyMod.supportsUbuPlayer({ ...caps, navigator: { userAgent: uaIPad } }), true);

  let portClosed = false;
  const pRace = Object.create(ubuMod.UbuPlayer.prototype);
  Object.assign(pRace, {
    destroyed: false,
    abort: new AbortController(),
    reader: {
      async probe() {
        await new Promise(r => setTimeout(r, 15));
        return { fileSize: 1024, initialBytes: new Uint8Array(64) };
      },
      abort() {},
    },
    async initAudioEngine() {
      await new Promise(r => setTimeout(r, 30));
      return {
        close() {
          portClosed = true;
        },
      };
    },
    options: {},
  });
  const startPromise = pRace.start();
  setTimeout(() => {
    pRace.destroyed = true;
    pRace.abort.abort();
  }, 20);
  await startPromise;
  assert.equal(portClosed, true);
});

test('UbuPlayer.createWorkletNode preserves active play state across async init and layout switch', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const createdNodes = [];
  const openedPorts = [];
  const prevAudioWorkletNode = globalThis.AudioWorkletNode;

  class StubAudioWorkletNode {
    constructor(_ctx, _name, _opts) {
      this.messages = [];
      this.disconnected = false;
      this.port = {
        onmessage: null,
        postMessage: (msg, transfer) => {
          this.messages.push(msg);
          if (Array.isArray(transfer)) openedPorts.push(...transfer);
        },
        close() {},
      };
      createdNodes.push(this);
    }
    connect() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  globalThis.AudioWorkletNode = StubAudioWorkletNode;
  try {
    let resolveAddModule;
    const addModulePromise = new Promise(resolve => {
      resolveAddModule = resolve;
    });
    const p = Object.create(ubuMod.UbuPlayer.prototype);
    Object.assign(p, {
      destroyed: false,
      abort: new AbortController(),
      listeners: new Map(),
      options: {},
      _paused: true,
      _seeking: false,
      _ended: false,
      _volume: 1,
      _muted: false,
      _playbackRate: 1,
      hasAudioTrack: true,
      audioOutput: 'stereo',
      chainLatencySec: 0,
      claimedDestination: false,
      workletNode: null,
      audioContext: {
        state: 'running',
        sampleRate: 48000,
        destination: { maxChannelCount: 6, channelCount: 2 },
        audioWorklet: { addModule: () => addModulePromise },
      },
      startClockSyncLoop() {},
      sendClockSync() {},
    });

    // 1. play() called while ensureEngine() is still awaiting ensureWorkletModule()
    const enginePromise = p.ensureEngine({
      onmessage: null,
      onerror: null,
      postMessage() {},
      terminate() {},
    });
    await p.play();
    assert.equal(p._paused, false);
    assert.equal(createdNodes.length, 0);

    resolveAddModule();
    const engine = await enginePromise;
    assert.ok(engine?.workerAudioPort);
    openedPorts.push(engine.workerAudioPort);
    assert.equal(createdNodes.length, 1);
    const firstMsgs = createdNodes[0].messages.map(m => m.type);
    assert.deepEqual(firstMsgs, ['volume', 'rate', 'attachWorkerPort', 'play']);

    // 2. Replacing the worklet node on layout switch while playing posts play to the new node
    const secondPort = p.createWorkletNode('5.1');
    openedPorts.push(secondPort);
    assert.equal(createdNodes.length, 2);
    assert.equal(createdNodes[0].disconnected, true);
    assert.deepEqual(createdNodes[0].messages.at(-1), { type: 'retire' });
    assert.deepEqual(
      createdNodes[1].messages.map(m => m.type),
      ['volume', 'rate', 'attachWorkerPort', 'play'],
    );

    // 3. Creating a worklet node while paused or seeking does not post play
    p._paused = true;
    openedPorts.push(p.createWorkletNode('stereo'));
    assert.deepEqual(
      createdNodes[2].messages.map(m => m.type),
      ['volume', 'rate', 'attachWorkerPort'],
    );
    p._paused = false;
    p._seeking = true;
    openedPorts.push(p.createWorkletNode('stereo'));
    assert.deepEqual(
      createdNodes[3].messages.map(m => m.type),
      ['volume', 'rate', 'attachWorkerPort'],
    );
    p.disconnectWorkletNode();
    p.disconnectWorkletNode();
    for (const node of createdNodes) {
      assert.equal(node.messages.filter(m => m.type === 'retire').length, 1);
      assert.equal(node.disconnected, true);
      assert.equal(node.port.onmessage, null);
    }
  } finally {
    for (const port of openedPorts) {
      try {
        port?.close?.();
      } catch {}
    }
    globalThis.AudioWorkletNode = prevAudioWorkletNode;
  }
});

test('direct block cache counts each block once and keeps nothing of a file dropped mid-read or mid-write', async () => {
  const blockSize = 16 * 1024;
  const blocks = new Map();
  let gate;
  const key = (session, file, block) => [session, file, block].join('|');
  const disk = {
    putBlock: async (session, file, block, bytes) => {
      await gate;
      blocks.set(key(session, file, block), bytes);
    },
    getBlock: async (session, file, block) => {
      await gate;
      return blocks.get(key(session, file, block))?.slice();
    },
    deleteBlock: async (...id) => void blocks.delete(key(...id)),
    deleteFile: async (session, file) => {
      for (const id of [...blocks.keys()]) if (id.startsWith(session + '|' + file + '|')) blocks.delete(id);
    },
    deleteSession: async () => {},
    close() {},
  };
  const cache = createDirectCache({
    blockSize,
    maxMemoryBytes: 4 * blockSize,
    maxDiskBytes: 64 * blockSize,
    diskStore: disk,
  });
  const hold = () => {
    const held = Promise.withResolvers();
    gate = held.promise;
    return () => ((gate = undefined), held.resolve());
  };
  const bytes = new Uint8Array(blockSize).fill(7);
  const file = cache.getOrCreateFile('f', 8 * blockSize, 'tag');

  let release = hold();
  const writes = [file.putBlock(0, bytes), file.putBlock(0, bytes)];
  release();
  await Promise.all(writes);
  assert.equal(cache.getStats().diskBytes, blockSize);

  // Push block 0 out of memory, then read it twice at once.
  for (let i = 1; i < 6; i++) await file.putBlock(i, bytes);
  release = hold();
  const reads = [file.getBlock(0), file.getBlock(0)];
  release();
  for (const read of await Promise.all(reads)) assert.deepEqual(read, bytes);
  assert.ok(cache.getStats().ramBytes <= 4 * blockSize);

  release = hold();
  const late = [file.getBlock(1), file.putBlock(7, bytes)];
  const dropped = cache.deleteFile('f');
  release();
  assert.equal((await late[0]) ?? null, null);
  await Promise.all([late[1], dropped]);
  assert.deepEqual([cache.getStats().ramBytes, cache.getStats().diskBytes, blocks.size], [0, 0, 0]);
  await cache.close();
});

test('UbuPlayer wake-lock eligibility mirrors playing visible video, not paused/audio-only/prepared content', () => {
  const { screenWakeLockEligible: eligible } = require('../web/ubuplayer.js');
  const playing = { playing: true, video: true, connected: true, visible: true };
  assert.equal(eligible({ ...playing, audible: true }), true, 'audible video');
  assert.equal(eligible({ ...playing, audible: true, playing: false }), false);
  assert.equal(eligible({ ...playing, audible: true, video: false }), false, 'audio-only');
  assert.equal(eligible({ ...playing, audible: true, connected: false }), false, 'detached prepared canvas');
  assert.equal(eligible({ ...playing, audible: true, visible: false }), false);
  assert.equal(eligible({ ...playing, intersection: 0.75, viewportShare: 0.2 }), true, 'large muted video');
  assert.equal(eligible({ ...playing, intersection: 0.74, viewportShare: 0.8 }), false, 'mostly offscreen');
  assert.equal(eligible({ ...playing, intersection: 1, viewportShare: 0.19 }), false, 'tiny muted preview');
  assert.equal(eligible({ ...playing, pictureInPicture: true }), true, 'visible Document PiP');
  assert.equal(eligible({ ...playing, pictureInPicture: true, visible: false }), false);
});

function deferredWakeLock() {
  const grant = Promise.withResolvers();
  const sentinel = new EventTarget();
  sentinel.released = false;
  sentinel.releases = 0;
  sentinel.release = async () => {
    if (sentinel.released) return;
    sentinel.released = true;
    sentinel.releases++;
    sentinel.dispatchEvent(new Event('release'));
  };
  return { grant, sentinel };
}

test('UbuPlayer wake-lock lease releases stale in-flight requests and never duplicates a grant', async () => {
  const { createWakeLockLease } = require('../web/ubuplayer.js');
  const lease = createWakeLockLease(),
    requests = [];
  const context = key => ({
    key,
    request: () => {
      const lock = deferredWakeLock();
      requests.push(lock);
      return lock.grant.promise;
    },
  });
  const original = context({}),
    pip = context({});
  const settle = () => new Promise(setImmediate);
  lease.update(original);
  lease.update(original);
  assert.equal(requests.length, 1, 'one request per eligible epoch');
  lease.update(undefined); // paused or new source before grant
  lease.update(original); // resumed before old request settles
  assert.equal(requests.length, 1, 'no parallel pending request');
  requests[0].grant.resolve(requests[0].sentinel);
  await settle();
  assert.equal(requests[0].sentinel.releases, 1);
  assert.equal(requests.length, 2, 'new eligible epoch gets its own request');
  requests[1].grant.resolve(requests[1].sentinel);
  await settle();
  assert.equal(requests[1].sentinel.released, false);
  lease.update(pip);
  assert.equal(requests[1].sentinel.releases, 1, 'old document releases');
  assert.equal(requests.length, 3);
  lease.destroy();
  requests[2].grant.resolve(requests[2].sentinel);
  await settle();
  assert.equal(requests[2].sentinel.releases, 1, 'late PiP grant after destroy is released');
  lease.update(original);
  assert.equal(requests.length, 3, 'destroy prevents new requests');
});

test('UbuPlayer wake-lock denial and OS release do not spin; a new eligible epoch reacquires', async () => {
  const { createWakeLockLease } = require('../web/ubuplayer.js');
  const lease = createWakeLockLease(),
    requests = [];
  const context = {
    key: {},
    request: () => {
      const lock = deferredWakeLock();
      requests.push(lock);
      return lock.grant.promise;
    },
  };
  const settle = () => new Promise(setImmediate);
  lease.update(context);
  requests[0].grant.reject(new Error('permission denied'));
  await settle();
  for (let i = 0; i < 5; i++) lease.update(context);
  assert.equal(requests.length, 1, 'no denial retry burst');
  lease.update(undefined);
  lease.update(context);
  assert.equal(requests.length, 2, 'restore visibility permits another attempt');
  requests[1].grant.resolve(requests[1].sentinel);
  await settle();
  await requests[1].sentinel.release(); // browser revoked lock
  lease.update(context);
  await settle();
  assert.equal(requests.length, 2, 'do not fight OS release');
  lease.update(undefined);
  lease.update(context);
  requests[2].grant.resolve(requests[2].sentinel);
  await settle();
  lease.update(undefined);
  assert.equal(requests[2].sentinel.releases, 1);
  lease.destroy();
});
