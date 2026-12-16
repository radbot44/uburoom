'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { planDelivery } = require('../server/delivery-plan');
const { createStaticFiles } = require('../server/http/static');
const personalCommands = require('../server/room/personal-commands');
const { PlaybackError } = require('../server/errors');
const viewerStreams = require('../server/room/viewer-streams');
const Engine = require('../shared/engine.mjs');
const PlaybackPolicy = require('../shared/playback-policy.mjs');
const WireProtocol = require('../shared/wire-protocol.mjs');

test('DeliveryPlan and playback-policy preserve route=file for UbuPlayer Original streams including dovi-p5 and HDR-on-SDR', () => {
  assert.deepEqual(
    planDelivery({
      quality: 'direct',
      compatible: false,
      burn: false,
      audioTracks: 3,
      remux: true,
      ubuplayer: true,
      ubuplayerAllowed: true,
      outputs: ['av1', 'provider'],
    }),
    { route: 'file', reason: 'original' },
  );

  // Operator ubuplayerAllowed=false overrides client-advertised ubuplayer/clientRemux
  assert.deepEqual(
    planDelivery({
      quality: 'direct',
      compatible: false,
      burn: false,
      audioTracks: 3,
      remux: true,
      ubuplayer: true,
      clientRemux: true,
      ubuplayerAllowed: false,
      outputs: ['av1', 'provider'],
    }),
    { route: 'remux', reason: 'multiple-audio' },
  );

  // Server-side dovi-p5 and HDR-on-SDR planDelivery checks
  assert.deepEqual(
    planDelivery({
      quality: 'direct',
      compatible: false,
      burn: false,
      audioTracks: 1,
      hdr: true,
      hdrKind: 'dovi-p5',
      hdrDisplay: false,
      ubuplayer: true,
      gpuTonemap: true,
      ubuplayerAllowed: true,
      outputs: ['av1', 'provider'],
    }),
    { route: 'file', reason: 'original' },
  );
  assert.deepEqual(
    planDelivery({
      quality: 'direct',
      compatible: false,
      burn: false,
      audioTracks: 1,
      hdr: true,
      hdrKind: 'dovi-p5',
      hdrDisplay: false,
      ubuplayer: true,
      gpuTonemap: true,
      ubuplayerAllowed: false,
      outputs: ['av1', 'provider'],
    }),
    { route: 'local', codec: 'av1', reason: 'compatible' },
  );

  const canPlayMp4Only = mime => (/^video\/mp4/i.test(mime) && /avc1|hvc1/i.test(mime) ? 'probably' : '');
  const sdrScreen = () => ({ matches: false });

  const dtsMkvSource = {
    format: 'file',
    container: 'mkv',
    videoCodec: 'h264',
    audioCodec: 'dca',
    bitDepth: 8,
    hdr: false,
    tracks: { audio: [{ id: 'a1' }, { id: 'a2' }] },
  };
  assert.equal(PlaybackPolicy.needsCompatible(dtsMkvSource, canPlayMp4Only, sdrScreen, 'auto', false), true);
  assert.equal(
    PlaybackPolicy.needsCompatible(dtsMkvSource, canPlayMp4Only, sdrScreen, 'auto', {
      ubuplayer: true,
      gpuTonemap: true,
    }),
    false,
  );
  assert.equal(
    PlaybackPolicy.needsUbuPlayer(dtsMkvSource, canPlayMp4Only, sdrScreen, 'auto', { gpuTonemap: true }),
    true,
  );
});

test('media.delivery.set and media.quality.set ubuplayer/gpuTonemap validate cleanly', () => {
  const mediaVersion = randomUUID();
  const validLocal = Engine.validate({
    action: 'media.delivery.set',
    args: { mode: 'local', mediaVersion },
  });
  assert.equal(validLocal.args.mode, 'local');
  assert.equal(validLocal.args.mediaVersion, mediaVersion);

  const validQuality = Engine.validate({
    action: 'media.quality.set',
    args: { quality: 'direct', ubuplayer: true, gpuTonemap: true, reset: true },
  });
  assert.equal(validQuality.args.ubuplayer, true);
  assert.equal(validQuality.args.gpuTonemap, true);

  assert.equal(
    WireProtocol.clientMessageError({
      type: 'join',
      id: 1,
      roomId: randomUUID(),
      viewerId: randomUUID(),
      preferences: { quality: 'direct', ubuplayer: true, gpuTonemap: true, clientRemux: true, delivery: 'local' },
    }),
    undefined,
  );
});

test('static file server gates wasm-unsafe-eval CSP on ubuplayer-worker.js by config.ubuplayer and caches libav wasm immutably', async () => {
  const serveWithConfig = async (cfg, route) => {
    const staticFiles = createStaticFiles({ config: cfg });
    const staticRoute = staticFiles.routes().find(r => r.name === 'static files');
    const asset = await staticFiles.lookup(route);
    assert.ok(asset, `expected static asset for ${route}`);
    const headers = {};
    let status = 0;
    const res = {
      setHeader(k, v) {
        headers[k.toLowerCase()] = v;
      },
      writeHead(code, map) {
        status = code;
        for (const [k, v] of Object.entries(map || {})) headers[k.toLowerCase()] = v;
      },
      end() {},
    };
    await staticRoute.handle({ req: { method: 'HEAD', headers: {} }, res, route }, asset);
    return { status, headers };
  };

  const workerEnabled = await serveWithConfig({ ubuplayer: true }, '/ubuplayer-worker.js');
  assert.equal(workerEnabled.status, 200);
  assert.match(workerEnabled.headers['content-security-policy'] || '', /wasm-unsafe-eval/);
  assert.equal(workerEnabled.headers['cache-control'], 'public, no-cache');

  const workerDisabled = await serveWithConfig({ ubuplayer: false }, '/ubuplayer-worker.js');
  assert.equal(workerDisabled.status, 200);
  assert.doesNotMatch(workerDisabled.headers['content-security-policy'] || '', /wasm-unsafe-eval/);

  const wasmFile = fs.readdirSync(path.join(__dirname, '../web/vendor/libav')).find(f => f.endsWith('.wasm'));
  assert.ok(wasmFile, 'expected built libav .wasm asset');
  const wasm = await serveWithConfig({ ubuplayer: true }, `/vendor/libav/${wasmFile}`);
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers['content-type'], 'application/wasm');
  assert.equal(wasm.headers['cache-control'], 'public, max-age=31536000, immutable');

  const wrapperEnabled = await serveWithConfig({ ubuplayer: true }, '/vendor/libav/libav-uburoom.mjs');
  assert.equal(wrapperEnabled.status, 200);
  assert.match(wrapperEnabled.headers['content-security-policy'] || '', /wasm-unsafe-eval/);

  const wrapperDisabled = await serveWithConfig({ ubuplayer: false }, '/vendor/libav/libav-uburoom.mjs');
  assert.equal(wrapperDisabled.status, 200);
  assert.doesNotMatch(wrapperDisabled.headers['content-security-policy'] || '', /wasm-unsafe-eval/);
});

test('switching quality from local delivery atomically switches viewer.delivery to stream via replaceViewer', async () => {
  const viewerId = randomUUID();
  const userId = randomUUID();
  const viewer = {
    userId,
    name: 'Viewer',
    quality: 'direct',
    preferredQuality: 'direct',
    delivery: { mode: 'local', mediaVersion: 'mv-1', native: false },
    volume: 100,
    muted: false,
    media: { format: 'local', quality: 'direct' },
    streamVersion: 'sv-1',
  };
  const room = {
    roomId: 'room-1',
    mediaVersion: 'mv-1',
    media: { id: 'm-1', kind: 'movie', format: 'file' },
    state: { paused: false, position: 10, duration: 100, revision: 1, epoch: 1 },
    viewers: new Map([[viewerId, viewer]]),
  };
  const ctx = {
    ...personalCommands,
    replaceViewer: viewerStreams.replaceViewer,
    ubuplayerEnabled: () => true,
    hub: { logger: { info() {}, warn() {} }, current: () => true },
    canView: async () => true,
    inRoom: async (_room, fn) => fn(),
    tracking: { end() {} },
    maybeStartLazyMediaCheck() {},
    coordinator: { dispatch() {} },
    changed() {},
    providers: { stop() {} },
    streamScope: async () => ({}),
    prepareQuality: async () => ({ format: 'file', quality: 'direct' }),
  };
  const run = ctx.personal(
    room,
    { action: 'media.quality.set', args: { quality: 'direct', ubuplayer: true, gpuTonemap: true, reset: true } },
    { handler: 'quality' },
    { userId, watchViewerId: viewerId },
    {},
  );
  const res = typeof run === 'function' ? await run() : run;
  assert.equal(res.status, 'applied');
  assert.equal(viewer.delivery, 'stream');
  assert.equal(viewer.media.format, 'file');

  // When a stream change is already in progress, media.quality.set rejects without mutating preferences or delivery.
  viewer.delivery = { mode: 'local', mediaVersion: 'mv-1', native: false };
  viewer.preferredQuality = '720p4';
  viewer.ubuplayer = true;
  viewer.preparing = {};
  const busyRes = ctx.personal(
    room,
    { action: 'media.quality.set', args: { quality: 'direct', ubuplayer: false, gpuTonemap: false, reset: true } },
    { handler: 'quality' },
    { userId, watchViewerId: viewerId },
    {},
  );
  assert.equal(busyRes.status, 'unavailable');
  assert.equal(viewer.preferredQuality, '720p4');
  assert.equal(viewer.ubuplayer, true);
  assert.equal(viewer.delivery.mode, 'local');
});

test('leaving a local file keeps it when the room stream cannot be prepared', async () => {
  const internal = new Error('connect ECONNREFUSED 10.0.0.5:32400');
  for (const streamFailure of [new PlaybackError('Plex is unavailable.'), internal, undefined]) {
    const viewerId = randomUUID();
    const delivery = { mode: 'local', mediaVersion: 'mv-1', native: false };
    const viewer = { delivery, ready: true, media: { format: 'local' } };
    const room = {
      mediaVersion: 'mv-1',
      media: { kind: 'movie', format: 'file' },
      viewers: new Map([[viewerId, viewer]]),
    };
    const ctx = {
      ...personalCommands,
      ubuplayerEnabled: () => true,
      hub: { current: () => true },
      inRoom: async (_room, fn) => fn(),
      tracking: { end() {} },
      changed() {},
      playerUpdated: () => ({ status: 'applied' }),
      async prepareStream() {
        viewer.streamFailure = streamFailure;
      },
    };
    const leave = () =>
      ctx.changeDelivery(room, viewer, { mode: 'auto', mediaVersion: 'mv-1' }, { watchViewerId: viewerId }, {})();
    const result = await leave();
    assert.equal(result.status, 'failed');
    if (streamFailure instanceof PlaybackError) assert.equal(result.message, streamFailure.message);
    else assert.doesNotMatch(result.message, /ECONNREFUSED/);
    assert.equal(viewer.delivery, delivery);
    assert.equal(viewer.ready, true);
    assert.equal(viewer.streamFailure, undefined);

    ctx.prepareStream = async () => {
      viewer.media = { format: 'file' };
    };
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await leave()).status, 'applied');
    assert.equal(viewer.delivery, 'stream');
  }
});

test('a local file keeps the language being heard across code spellings', () => {
  const { audioInLanguage } = require('../web/playback-policy');
  const tracks = [
    { id: 'en', language: 'eng', default: true },
    { id: 'fr', language: 'fra' },
    { id: 'de', language: 'ger' },
  ];
  for (const code of ['fra', 'fre', 'fr']) assert.equal(audioInLanguage(tracks, code).id, 'fr');
  assert.equal(audioInLanguage(tracks, 'deu').id, 'de');
  for (const code of [undefined, '', 'und', 'jpn', 'not a code'])
    assert.equal(audioInLanguage(tracks, code), undefined);
});
