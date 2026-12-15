'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { normalizeConfig } = require('../server/config');
const { AV1 } = require('../server/av1');
const { fakeRuns, fakeTools } = require('./helpers/fake-ffmpeg');
const { ConversionPolicy } = require('../server/transcoding-policy');
const { Plex } = require('../server/sources/plex/plex');
const Playback = require('../web/playback-policy');
const Engine = require('../shared/engine.mjs');
const { accountFixture } = require('../scripts/account-fixture');

test('local codec configuration and fallback commands are ordered, bounded allowlists', () => {
  assert.deepEqual(normalizeConfig({ transcoding: { outputs: ['vp9', 'provider', 'av1'] } }).transcoding.formats, [
    'vp9',
    'av1',
  ]);
  assert.deepEqual(normalizeConfig({}).transcoding.outputs, ['av1', 'provider']);
  for (const outputs of [['h264'], ['vp9', 'vp9'], ['__proto__'], 'vp8'])
    assert.throws(() => normalizeConfig({ transcoding: { outputs } }));
  for (const codec of ['av1', 'vp9', 'vp8'])
    assert.equal(
      Engine.validate({ action: 'media.quality.set', args: { quality: 'direct', fallback: codec } }).args.fallback,
      codec,
    );
  assert.throws(() =>
    Engine.validate({ action: 'media.quality.set', args: { quality: 'direct', fallback: '__proto__' } }),
  );
  assert.deepEqual(
    Playback.fallbackCodecs(['vp9', 'vp8', 'av1'], new Set(['vp9']), mime => !mime.includes('av01')),
    ['vp8'],
  );
});

test('encoder probes are isolated by codec and unsupported NVENC obeys CPU fallback', async () => {
  const calls = [],
    manager = new AV1(
      { ffmpegPath: 'fixture', transcoding: { encoder: 'nvenc', cpuFallback: true } },
      async (_file, args) => {
        calls.push(args[args.indexOf('-c:v') + 1]);
        return Buffer.alloc(200);
      },
    );
  try {
    assert.equal(await manager.selectEncoder('av1'), 'nvenc');
    assert.equal(await manager.selectEncoder('vp9'), 'software');
    assert.equal(await manager.selectEncoder('vp8'), 'software');
    await manager.selectEncoder('vp9');
    assert.deepEqual(calls, ['av1_nvenc', 'libvpx-vp9', 'libvpx']);
  } finally {
    await manager.close();
  }
  const strict = new AV1({ ffmpegPath: 'fixture', transcoding: { encoder: 'nvenc', cpuFallback: false } }, async () => {
    throw new Error('Must not invoke unsupported encoder');
  });
  try {
    await assert.rejects(strict.selectEncoder('vp9'), /NVENC/);
    await assert.rejects(strict.selectEncoder('vp8'), /NVENC/);
  } finally {
    await strict.close();
  }
});

test('VP8 and VP9 chunks share only identical codec/source/quality/audio and preserve global accounting', async () => {
  const encodes = [],
    sounds = [],
    policy = new ConversionPolicy({ policy: 'override', uburoom: true, formats: ['vp8', 'vp9'], maxJobs: 1 });
  const runs = fakeRuns({
    duration: 120,
    chunk: (args, n) => {
      assert.equal(policy.jobs.size, 1);
      if (!n)
        encodes.push({ encoder: args[args.indexOf('-c:v') + 1], maps: args.filter((_, i) => args[i - 1] === '-map') });
    },
  });
  const manager = new AV1(
    { ffmpegPath: 'fixture', transcoding: { encoder: 'software' } },
    fakeTools(
      {
        streams: [
          { index: 0, codec_type: 'video', width: 640, height: 360 },
          { index: 2, codec_type: 'audio' },
        ],
      },
      { audio: args => sounds.push(args.filter((_, i) => args[i - 1] === '-map')) },
    ),
    undefined,
    runs.segments,
  );
  runs.manager = manager;
  manager.conversionPolicy = policy;
  manager.input = async (_source, _signal, action) => action('synthetic');
  const source = {
    id: '1',
    duration: 120,
    partId: 'part',
    sourceKey: 'source',
    shareKey: ['room', 'version'],
    principal: 'alice',
    audioIndex: 2,
  };
  const a = manager.acquire(source, '720p4', false, 'vp9'),
    b = manager.acquire({ ...source, principal: 'bob' }, '720p4', false, 'vp9'),
    c = manager.acquire(source, '720p4', false, 'vp8');
  try {
    assert.equal(a.group, b.group);
    assert.notEqual(a.group, c.group);
    assert.throws(
      () => manager.acquire({ ...source, audioIndex: 4 }, '720p4', true, 'vp9'),
      e => e.conversionCapacity,
    );
    const signal = new AbortController().signal;
    assert.equal(await manager.chunk(a, 0, signal), await manager.chunk(b, 0, signal));
    // One conversion job: the VP8 viewer gets it once the VP9 run yields at a chunk boundary.
    await manager.chunk(c, 0, signal);
    assert.deepEqual(
      encodes.map(v => v.encoder),
      ['libvpx-vp9', 'libvpx'],
    );
    assert.deepEqual(encodes[0].maps, ['[v0]', '0:2'], 'the picture process also copies the chosen sound out');
    assert.deepEqual(sounds[0], [], "the first chunk's sound is encoded from the run's decode");
    assert.ok(policy.jobs.size <= 1);
    policy.settings.formats = ['vp8'];
    await assert.rejects(manager.chunk(a, 15, signal), /VP9.*not offered/);
  } finally {
    for (const lease of [a, b, c]) manager.release(lease);
    await manager.close();
  }
});

test('simultaneous VP8 and VP9 requests cannot bypass the shared conversion limit', async () => {
  let releaseFirst, started;
  const firstStarted = new Promise(resolve => {
      started = resolve;
    }),
    encodes = [];
  const policy = new ConversionPolicy({ policy: 'override', uburoom: true, formats: ['vp8', 'vp9'], maxJobs: 1 });
  const runs = fakeRuns({
    duration: 6,
    chunk: async args => {
      encodes.push(args[args.indexOf('-c:v') + 1]);
      if (encodes.length === 1) {
        started();
        await new Promise(resolve => {
          releaseFirst = resolve;
        });
      }
      assert.equal(policy.jobs.size, 1);
    },
  });
  const manager = new AV1(
    { ffmpegPath: 'fixture', transcoding: { encoder: 'software', maxJobs: 2 } },
    fakeTools({ streams: [{ index: 0, codec_type: 'video', width: 640, height: 360 }] }),
    undefined,
    runs.segments,
  );
  manager.conversionPolicy = policy;
  manager.input = async (_source, _signal, action) => action('synthetic');
  const a = manager.acquire({ id: '1', duration: 6 }, 'direct', false, 'vp8'),
    b = manager.acquire({ id: '1', duration: 6 }, 'direct', false, 'vp9');
  try {
    const first = manager.chunk(a, 0, new AbortController().signal);
    await firstStarted;
    const second = manager.chunk(b, 0, new AbortController().signal);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(encodes, ['libvpx']);
    assert.equal(policy.jobs.size, 1);
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(encodes, ['libvpx', 'libvpx-vp9']);
    while (policy.jobs.size) await new Promise(resolve => setTimeout(resolve, 5));
  } finally {
    releaseFirst?.();
    manager.release(a);
    manager.release(b);
    await manager.close();
  }
});

test('local VP8/VP9 preparation enforces allowed formats, Plex policy and subtitle boundaries', async () => {
  const fixture = accountFixture(),
    settings = normalizeConfig({ transcoding: { policy: 'override', outputs: ['vp9', 'vp8'] } }).transcoding;
  const plex = new Plex(
    {
      url: 'http://plex-fixture.invalid:32400',
      token: 'fixture-owner',
      ffmpegPath: 'fixture',
      transcoding: settings,
    },
    async (input, options) => {
      const response = await fixture.fetch(input, options);
      if (new URL(input).pathname === '/library/metadata/1') {
        const data = await response.json();
        data.MediaContainer.Metadata[0].Media[0].Part[0].Stream = [{ id: 42, streamType: 3, codec: 'ass' }];
        return new Response(JSON.stringify(data));
      }
      return response;
    },
  );
  try {
    for (const codec of ['vp8', 'vp9']) {
      const media = await plex.prepare('1', 'direct', true, undefined, codec);
      assert.equal(media.format, codec);
      assert.equal(media.videoCodec, codec);
      assert.equal(media.av1Lease.group.codec, codec);
      await plex.stop(media);
    }
    await assert.rejects(plex.prepare('1', 'direct', true, undefined, 'av1'), /not offered/);
    settings.policy = 'follow_provider';
    plex.transcode.videoConversionDisabled = async () => true;
    await assert.rejects(plex.prepare('1', 'direct', true, undefined, 'vp9'), /media server disables/);
    settings.policy = 'override';
    const burned = await plex.prepare('1', 'direct', true, undefined, 'vp8', { subtitleId: '42' });
    assert.equal(burned.av1Lease.group.source.burn.id, '42');
    await plex.stop(burned);
    // With no fallback, the first output this viewer can decode wins.
    plex.pipeline.av1.selectEncoder = async () => 'qsv';
    const first = await plex.prepare('1', '720p4', false, undefined, undefined, { localCodecs: ['vp8'] });
    assert.equal(first.format, 'vp8');
    await plex.stop(first);
  } finally {
    await plex.close();
  }
});

test('peer updates clear on source loss once and attach when the reader arrives', () => {
  const waiting = { mediaVersion: 'a', format: 'local', peerRoom: { media: { fileId: 'file' } } };
  const playing = { ...waiting, mediaUrl: 'local-file:reader' };
  const stream = { mediaVersion: 'a', mediaSource: playing.mediaUrl };
  assert.equal(Playback.streamChange(stream, playing, waiting, false).mediaChanged, true);
  stream.mediaSource = undefined;
  assert.deepEqual(Playback.streamChange(stream, waiting, { ...waiting }, false), {
    mediaChanged: false,
    changed: false,
    seamless: false,
  });
  assert.equal(Playback.streamChange(stream, waiting, playing, false).changed, true);
  assert.equal(Playback.streamChange(stream, waiting, { ...waiting, mediaVersion: 'b' }, false).changed, true);
  assert.equal(Playback.streamChange(stream, waiting, { ...waiting, peerRoom: null }, false).changed, true);
});

test('a local quality refresh keeps the decoder only for the same live title and tracks', () => {
  const previous = { mediaVersion: 'a', format: 'av1', mediaUrl: 'first', tracks: { audioId: 'en' } };
  const next = { ...previous, mediaUrl: 'second' };
  const stream = { mediaVersion: 'a', mediaSource: 'first', av1: { abort: new AbortController() } };
  assert.deepEqual(Playback.streamChange(stream, previous, next, false), {
    seamless: true,
    changed: false,
    mediaChanged: false,
  });
  for (const replacement of [
    { mediaVersion: 'b' },
    { tracks: { audioId: 'fr' } },
    { tracks: { audioId: 'en', subtitleDelivery: 'burn', subtitleId: 'cc' } },
  ])
    assert.equal(Playback.streamChange(stream, previous, { ...next, ...replacement }, false).changed, true);
  stream.av1.abort.abort();
  assert.equal(Playback.streamChange(stream, previous, next, false).changed, true);
});
