'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AV1,
  outputSpec,
  decodeRoute,
  decodeRoutes,
  cpuPlaceboRoute,
  frameGrids,
  soundDecodeCommand,
} = require('../server/av1');
const { PlaybackError } = require('../server/errors');
const { fakeRuns, fakeTools } = require('./helpers/fake-ffmpeg');
const { classifyHdr, run, segments } = require('../server/media-tools');
const { Plex } = require('../server/sources/plex/plex');
const Engine = require('../shared/engine.mjs');

test('AV1 derives a bounded source frame clock for CFR film and high frame rate video', () => {
  const spec = rate =>
    outputSpec({ streams: [{ codec_type: 'video', width: 640, height: 360, r_frame_rate: rate }] }, 'direct');
  assert.equal(spec('24000/1001').frameRate, '24000/1001');
  assert.equal(spec('60/1').frameRate, '60/1');
  for (const rate of ['0/0', '24000/0', '1000000/1', '-24/1', '24;anything'])
    assert.equal(spec(rate).frameRate, undefined);
  assert.equal(
    outputSpec(
      { streams: [{ codec_type: 'video', width: 640, height: 360, r_frame_rate: '0/0', avg_frame_rate: '25/1' }] },
      'direct',
    ).frameRate,
    '25/1',
  );
  assert.doesNotMatch(spec('60/1').filter, /(^|,)fps=/);
});

function manage(config, execute, runs, logger) {
  const manager = new AV1({ ffmpegPath: 'fixture', ...config }, execute, logger, runs.segments);
  runs.manager = manager;
  return manager;
}
const VIDEO = { streams: [{ codec_type: 'video', width: 640, height: 360 }, { codec_type: 'audio' }] };
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
const graph = args => args[args.indexOf('-filter_complex') + 1];

test('a failed speculative AV1 chunk stays bounded without poisoning other chunks', async () => {
  // The last 0.018 s holds no frame, so the run ends before that chunk.
  const runs = fakeRuns({
    duration: 18.018,
    chunk: (args, n) => (Number(args[args.indexOf('-ss') + 1]) + n * 6 >= 18 ? false : undefined),
  });
  const manager = manage({}, fakeTools(VIDEO), runs);
  const lease = manager.acquire({ id: '1', duration: 18.018, start: 'http://fixture' }, 'direct'),
    signal = new AbortController().signal;
  try {
    const current = await manager.chunk(lease, 2, signal);
    await assert.rejects(manager.chunk(lease, 3, signal), /no video/);
    await assert.rejects(manager.chunk(lease, 3, signal), /no video/);
    assert.equal(runs.started.length, 1, 'the empty tail is tried once, by the run already there');
    assert.equal(await manager.chunk(lease, 2, signal), current, 'buffered current chunk survives');
    assert.ok((await manager.chunk(lease, 0, signal)).video.length, 'seek back can still encode another chunk');
    assert.equal(runs.started.length, 2);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('AV1 retries an isolated failed chunk after monotonic cooldown despite wall-clock steps', async t => {
  let mono = 1000,
    wall = Date.now();
  t.mock.method(performance, 'now', () => mono);
  t.mock.method(Date, 'now', () => wall);
  let unavailable = true,
    probes = 0;
  const runs = fakeRuns({
    duration: 90,
    chunk: () => {
      if (unavailable) throw new PlaybackError('Temporary source failure');
    },
  });
  const manager = manage(
    { transcoding: { encoder: 'qsv', cpuFallback: false } },
    fakeTools(VIDEO, {
      probe: () => {
        if (++probes === 1) throw new PlaybackError('Temporary probe failure');
      },
    }),
    runs,
  );
  const lease = manager.acquire({ id: '1', duration: 90, start: 'http://fixture' }, 'direct'),
    signal = new AbortController().signal;
  try {
    await assert.rejects(manager.chunk(lease, 4, signal), /Temporary probe failure/);
    assert.equal(probes, 1);
    assert.equal(runs.started.length, 0);
    wall += 30000;
    await assert.rejects(manager.chunk(lease, 4, signal), /Temporary probe failure/);
    assert.equal(probes, 1, 'wall steps cannot bypass the failure cooldown');
    mono += 5001;
    await assert.rejects(manager.chunk(lease, 4, signal), /Temporary source failure/);
    assert.equal(probes, 2);
    assert.equal(runs.started.length, 1);
    unavailable = false;
    wall -= 40000;
    await assert.rejects(manager.chunk(lease, 4, signal), /Temporary source failure/);
    assert.equal(runs.started.length, 1);
    mono += 5001;
    const recovered = await manager.chunk(lease, 4, signal);
    assert.ok(recovered.video.length);
    assert.equal(runs.started.length, 2);
    assert.equal(await manager.chunk(lease, 4, signal), recovered);
    assert.equal(runs.started.length, 2);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('hardware decode falls back to the CPU for the stream only when the CPU proves the GPU failed', async () => {
  let gpu = 0,
    cpu = 0;
  const warnings = [],
    tonemapped = [];
  const runs = fakeRuns({
    duration: 120,
    chunk: (args, n) => {
      if (n) return;
      if (args.includes('-hwaccel')) {
        gpu++;
        assert.match(graph(args), /scale_cuda=1920:1080:format=p010le,hwdownload/);
        tonemapped.push(graph(args).includes('libplacebo'));
        assert.ok(!args.includes('hevc_qsv'));
        throw Object.assign(new PlaybackError('decode failed'), { exitFailure: true });
      }
      cpu++;
    },
  });
  const manager = manage(
    { transcoding: { encoder: 'nvenc', cpuFallback: false } },
    fakeTools({
      streams: [
        {
          codec_type: 'video',
          width: 3840,
          height: 2160,
          pix_fmt: 'yuv420p10le',
          color_transfer: 'smpte2084',
          r_frame_rate: '24000/1001',
        },
        { codec_type: 'audio' },
      ],
    }),
    runs,
    { warn: (_, message) => warnings.push(message) },
  );
  const lease = manager.acquire({ id: '1', duration: 120, start: 'http://fixture' }, 'direct'),
    signal = new AbortController().signal;
  try {
    await manager.chunk(lease, 0, signal);
    assert.deepEqual([gpu, cpu], [2, 1]);
    assert.deepEqual(tonemapped, [true, false]);
    assert.equal(lease.group.decodeLevel, 2);
    assert.equal(warnings.length, 1);
    await manager.chunk(lease, 1, signal);
    assert.deepEqual([gpu, cpu], [2, 1], 'the working process carries on');
    await manager.chunk(lease, 15, signal);
    assert.deepEqual([gpu, cpu], [2, 2], 'a later process skips the failed routes');
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('NVENC decodes HDR on Vulkan first and steps down to CUDA when Vulkan fails', async () => {
  const hdr = {
    codec_type: 'video',
    codec_name: 'hevc',
    width: 3840,
    height: 2160,
    pix_fmt: 'yuv420p10le',
    color_transfer: 'smpte2084',
    r_frame_rate: '24000/1001',
  };
  const spec = outputSpec({ streams: [hdr] }, '1080p8');
  const [vulkan, cuda, cudaOnly, cpu, extra] = decodeRoutes(spec, 'nvenc', true, 'win32');
  assert.match(vulkan.filter, /^setpts=PTS-STARTPTS,libplacebo=w=1920:h=1080:.*,hwupload=derive_device=cuda$/);
  assert.match(vulkan.burnFilter, /libplacebo=.*,hwdownload,format=nv12$/, 'burned subtitles overlay on the CPU');
  assert.equal(vulkan.scale(1280, 720), 'scale_cuda=1280:720');
  assert.ok(vulkan.input.includes('vulkan=v@cu'), 'Vulkan decodes on the encoding GPU');
  assert.match(cuda.filter, /scale_cuda=1920:1080:format=p010le,hwdownload/);
  assert.ok(cudaOnly && cpu === undefined && extra === undefined);
  for (const other of [
    decodeRoutes({ ...spec, sourceCodec: 'vp9' }, 'nvenc', true, 'win32'),
    decodeRoutes(spec, 'qsv', true, 'win32'),
    decodeRoutes(outputSpec({ streams: [{ ...hdr, pix_fmt: 'yuv420p', color_transfer: 'bt709' }] }, '1080p8'), 'nvenc'),
  ])
    assert.ok(!other.some(route => route?.input.includes('vulkan=v@cu')));

  const routes = [],
    warnings = [];
  const runs = fakeRuns({
    chunk: (args, n) => {
      if (n) return;
      routes.push(args[args.indexOf('-hwaccel') + 1]);
      if (args.includes('vulkan=v@cu')) {
        // NVENC takes the CUDA frames as they are: no conversion back to system memory.
        assert.ok(!args.includes('-pix_fmt'));
        throw Object.assign(new PlaybackError('vulkan crashed'), { exitFailure: true });
      }
      assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p');
    },
  });
  const manager = manage(
    { transcoding: { encoder: 'nvenc', cpuFallback: false } },
    fakeTools({ streams: [hdr, { codec_type: 'audio' }] }),
    runs,
    { warn: (_, message) => warnings.push(message) },
  );
  const lease = manager.acquire({ id: '1', duration: 60, start: 'http://fixture' }, '1080p8');
  try {
    await manager.chunk(lease, 0, new AbortController().signal);
    assert.deepEqual(routes, ['vulkan', 'cuda']);
    assert.equal(lease.group.decodeLevel, 1);
    assert.match(warnings[0], /^Vulkan decode failed/);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

const SDR709 = {
  index: 0,
  codec_type: 'video',
  codec_name: 'h264',
  width: 1920,
  height: 1080,
  pix_fmt: 'yuv420p',
  color_range: 'tv',
  color_space: 'bt709',
  color_primaries: 'bt709',
  color_transfer: 'bt709',
  r_frame_rate: '60/1',
};

const INTEL_PQ = {
  ...SDR709,
  codec_name: 'hevc',
  width: 3840,
  height: 2160,
  pix_fmt: 'yuv420p10le',
  color_space: 'bt2020nc',
  color_primaries: 'bt2020',
  color_transfer: 'smpte2084',
};

test('the Intel HDR route requires clean AV1 and an explicit limited-range 10-bit PQ source', () => {
  const spec = changes => outputSpec({ streams: [{ ...INTEL_PQ, ...changes }] }, '1080p8');
  const routes = decodeRoutes(spec(), 'qsv', true, 'win32');
  const [fast, fallback] = routes;
  assert.match(fast.filter, /libplacebo=.*tonemapping=bt.2390:peak_detect=0/);
  assert.doesNotMatch(fast.filter, /tonemap=1|tonemap_opencl/);
  assert.match(fallback.filter, /vpp_qsv=.*hwdownload,format=p010le,libplacebo=/);
  for (const change of [
    { color_range: undefined },
    { color_range: 'pc' },
    { color_primaries: undefined },
    { color_space: 'bt2020c' },
    { color_transfer: 'arib-std-b67' },
    { side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, bl_signal_compatibility_id: 1 }] },
    { pix_fmt: 'yuv420p' },
    { codec_name: 'vp9' },
  ])
    assert.ok(!decodeRoutes(spec(change), 'qsv', true, 'win32').some(route => route?.label === fast.label));
  for (const other of [
    decodeRoutes(spec(), 'qsv', true, 'win32', false),
    decodeRoutes(spec(), 'qsv', false, 'win32'),
    decodeRoutes(spec(), 'nvenc', true, 'win32'),
    decodeRoutes(spec(), 'qsv', true, 'linux'),
  ])
    assert.ok(!other.some(route => route?.label === fast.label));
});

test('Intel HDR shares one tone map and one upload before QSV scales each smaller size', async () => {
  const manager = new AV1();
  const outputs = ['720p4', '1080p8', '720p2'].map(quality => ({
    spec: outputSpec({ streams: [INTEL_PQ] }, quality),
    source: { duration: 12 },
  }));
  const lead = outputs[1].spec;
  const [route] = decodeRoutes(lead, 'qsv', true, 'win32');
  try {
    const args = manager.runCommand('fixture', outputs, lead, route, 0, { end: 2 }, null, {}, 'qsv', 'av1');
    const filters = graph(args);
    assert.equal(args[args.indexOf('-filter_hw_device') + 1], 'q');
    assert.ok(!args.includes('-pix_fmt'));
    assert.equal(filters.match(/libplacebo=/g)?.length, 1);
    assert.equal(filters.match(/hwupload/g)?.length, 1);
    assert.match(filters, /format=nv12,hwupload,format=qsv,split=2/);
    assert.match(filters, /vpp_qsv=w=1280:h=720:format=nv12,split=2\[v0\]\[v2\]/);
    assert.match(filters, /\[s1\]null\[v1\]/);
    assert.doesNotMatch(filters.slice(filters.indexOf('libplacebo')), /hwdownload|\bscale=/);
    const single = manager.runCommand('fixture', [outputs[1]], lead, route, 0, { end: 2 }, null, {}, 'qsv', 'av1');
    assert.doesNotMatch(graph(single), /hwupload/);
    assert.ok(single.includes('-pix_fmt'));
  } finally {
    await manager.close();
  }
});

test('SDR frames bypass color conversion only for matching limited-range 8-bit BT.709', () => {
  const spec = changes => outputSpec({ streams: [{ ...SDR709, ...changes }] }, '720p4');
  for (const encoder of ['nvenc', 'qsv']) {
    for (const changes of [
      { color_range: 'pc' },
      { color_range: undefined },
      { color_space: 'smpte170m' },
      { color_space: undefined },
      { color_primaries: 'unknown' },
      { color_transfer: undefined },
      { pix_fmt: 'yuv420p10le' },
      { side_data_list: [{ dv_profile: 8, bl_signal_compatibility_id: 2 }] },
    ]) {
      const routes = decodeRoutes(spec(changes), encoder);
      assert.match(routes[0].filter, /hwdownload.*out_color_matrix=bt709/);
      assert.ok(!routes.some(route => route?.gpuFrames));
    }
    assert.deepEqual(decodeRoutes(spec(), encoder, false), [undefined]);
    assert.ok(decodeRoutes(spec({ codec_name: 'av1' }), encoder)[0].gpuFrames);
  }
});

for (const encoder of ['nvenc', 'qsv']) {
  test(`${encoder} keeps clean SDR frames on the GPU and retries via download on the same device`, async () => {
    const warnings = [];
    const runs = fakeRuns({
      duration: 12,
      chunk: args => {
        if (!graph(args).includes('hwdownload'))
          throw Object.assign(new PlaybackError('GPU frame rejected'), { exitFailure: true });
      },
    });
    const info = { streams: [{ ...SDR709, width: 3840, height: 2160 }] };
    const manager = manage({ transcoding: { encoder, cpuFallback: false } }, fakeTools(info), runs, {
      warn: (_, message) => warnings.push(message),
    });
    const source = { id: '1', duration: 12, start: 'http://fixture' };
    const leases = ['720p4', '1080p8', '720p2'].map(q => manager.acquire(source, q));
    try {
      const chunks = await Promise.all(leases.map(lease => manager.chunk(lease, 1, AbortSignal.timeout(3000))));
      assert.deepEqual(
        chunks.map(c => c.video.length),
        [200, 201, 202],
      );
      assert.equal(runs.started.length, 2);
      const [gpu, retry] = runs.started;
      assert.ok(gpu.includes('-hwaccel'));
      assert.ok(!gpu.includes('-pix_fmt'));
      assert.equal(gpu.filter(arg => arg === '60/1').length, 3);
      const scale = encoder === 'nvenc' ? /scale_cuda=1280:720/g : /vpp_qsv=w=1280:h=720/g;
      assert.equal(graph(gpu).match(scale)?.length, 1, 'scale once for both 720p bitrates');
      assert.doesNotMatch(graph(gpu).split(';')[0], /scale_cuda=|vpp_qsv=/, 'split before scaling the 4K input');
      assert.match(graph(gpu), /(?:scale_cuda=1920:1080|vpp_qsv=w=1920:h=1080):format=nv12\[v1\]/);
      assert.match(graph(gpu), /split=2\[v0\]\[v2\]/);
      assert.equal(retry[retry.indexOf('-hwaccel') + 1], gpu[gpu.indexOf('-hwaccel') + 1]);
      assert.match(graph(retry), /hwdownload/);
      assert.ok(retry.includes('-pix_fmt'));
      assert.ok(leases.every(lease => lease.group.decodeLevel === 1 && lease.group.encoder === encoder));
      assert.match(warnings[0], /^GPU scaling failed/);
    } finally {
      for (const lease of leases) manager.release(lease);
      await manager.close();
    }
  });
}

test('a short AV1 probe retries the same GPU route with normal analysis before falling back', async () => {
  const info = { format: { start_time: '0' }, streams: [{ ...SDR709, avg_frame_rate: '60/1' }] };
  for (const encoder of ['qsv', 'nvenc']) {
    const runs = fakeRuns({
      duration: 12,
      chunk: args => {
        if (args.includes('-probesize') && encoder === 'qsv') return false;
        if (encoder === 'nvenc' && !graph(args).includes('hwdownload'))
          throw Object.assign(new PlaybackError('stream discovery failed'), { exitFailure: true });
      },
    });
    const manager = manage({ transcoding: { encoder, cpuFallback: false } }, fakeTools(info), runs);
    const lease = manager.acquire({ id: 'film', duration: 12, start: 'http://fixture', sourceKey: 'v1' }, '720p4');
    try {
      await manager.chunk(lease, 1, AbortSignal.timeout(3000));
      const [fast, normal, fallback] = runs.started;
      assert.equal(fast[fast.indexOf('-analyzeduration') + 1], '1000000');
      assert.equal(fast[fast.indexOf('-probesize') + 1], '1048576');
      assert.ok(fast.indexOf('-probesize') < fast.indexOf('-i'));
      assert.equal(graph(fast), graph(normal));
      assert.equal(fast[fast.indexOf('-ss') + 1], normal[normal.indexOf('-ss') + 1]);
      assert.ok(runs.started.slice(1).every(args => !args.includes('-probesize') && args.includes('-hwaccel')));
      assert.equal(lease.group.decodeLevel, encoder === 'qsv' ? 0 : 1);
      if (encoder === 'nvenc') assert.match(graph(fallback), /hwdownload/);
      else {
        assert.equal(runs.started.length, 2);
        await manager.chunk(lease, 0, AbortSignal.timeout(3000));
        assert.ok(!runs.started[2].includes('-probesize'), 'a proved full-probe requirement survives seeks');
      }
    } finally {
      manager.release(lease);
      await manager.close();
    }
  }
});

test('late audio from a failed probe cannot reject the replacement chunk', async () => {
  const started = Promise.withResolvers(),
    stale = Promise.withResolvers();
  const runs = fakeRuns({
    duration: 6,
    chunk: async args => {
      if (args.includes('-probesize')) {
        await started.promise;
        throw Object.assign(new PlaybackError('probe failed'), { exitFailure: true });
      }
      stale.reject(new PlaybackError('old audio failed'));
      await new Promise(setImmediate);
    },
  });
  const info = {
    format: { start_time: '0' },
    streams: [
      { ...SDR709, avg_frame_rate: '60/1' },
      { index: 1, codec_type: 'audio', codec_name: 'ac3', sample_rate: '48000' },
    ],
  };
  const tools = fakeTools(info, {
    audio: () => {
      if (runs.started.length === 1) {
        started.resolve();
        return stale.promise;
      }
    },
  });
  const manager = manage({ transcoding: { encoder: 'qsv' } }, tools, runs);
  const lease = manager.acquire({ id: 'film', duration: 6, start: 'http://fixture', sourceKey: 'v1' }, '720p4');
  try {
    const chunk = await manager.chunk(lease, 0, AbortSignal.timeout(3000));
    assert.ok(chunk.audio.length && chunk.video.length);
    assert.equal(runs.started.length, 2);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('short analysis requires a stable, identified single input and an unambiguous clock', async t => {
  const video = { ...SDR709, avg_frame_rate: '60/1' };
  const burn = { id: 'sub', codec: 'ass', index: 1 };
  const subtitle = { index: 1, codec_type: 'subtitle', codec_name: 'ass' };
  for (const [changes, streams, expected] of [
    [{ burn }, [video, subtitle], true],
    [{ burn: { ...burn, external: true } }, [video, subtitle], false],
    [{ burn: { ...burn, codec: 'pgs' } }, [video, { ...subtitle, codec_name: 'hdmv_pgs_subtitle' }], false],
    [{ sourceKey: undefined }, [video], false],
    [{ ingest: { live: true } }, [video], false],
    [{ audioSourceStart: 'http://sound' }, [video], false],
    [{}, [{ ...video, avg_frame_rate: '30/1' }], false],
    [{}, [video, { ...video, index: 1 }], false],
    [{}, [video, { index: 1, codec_type: 'audio' }], false],
  ]) {
    const runs = fakeRuns({ duration: 6 });
    const info = { format: { start_time: '0' }, streams };
    const manager = manage({ transcoding: { encoder: 'qsv' } }, fakeTools(info), runs);
    t.mock.method(manager, 'burnInput', async () => ({ file: 'cues.ass', offset: 0 }));
    const source = { id: 'film', duration: 6, start: 'http://fixture', sourceKey: 'v1', ...changes };
    const lease = manager.acquire(source, '720p4');
    try {
      await manager.chunk(lease, 0, AbortSignal.timeout(3000));
      assert.equal(runs.started[0].includes('-probesize'), expected);
    } finally {
      manager.release(lease);
      await manager.close();
    }
  }
});

test('tagged SDR still downloads for text overlays and VP9', async t => {
  const runs = fakeRuns({ duration: 6 });
  const info = { streams: [SDR709, { index: 1, codec_type: 'subtitle', codec_name: 'ass' }] };
  const manager = manage({ transcoding: { encoder: 'qsv' } }, fakeTools(info), runs);
  t.mock.method(manager, 'burnInput', async () => ({ file: 'cues.ass', offset: 0 }));
  const source = { id: 'film', duration: 6, start: 'http://fixture' };
  const burn = manager.acquire({ ...source, burn: { id: 'sub', codec: 'ass', index: 1 } }, '720p4');
  const vp9 = manager.acquire(source, '720p4', false, 'vp9');
  try {
    await manager.chunk(burn, 0, AbortSignal.timeout(3000));
    await manager.chunk(vp9, 0, AbortSignal.timeout(3000));
    assert.match(graph(runs.started[0]), /hwdownload.*subtitles=/);
    assert.match(graph(runs.started[1]), /hwdownload/);
    assert.ok(runs.started[1].includes('vp9_qsv'));
  } finally {
    manager.release(burn);
    manager.release(vp9);
    await manager.close();
  }
});

test('quality tiers respect source bitrate/resolution; AV1 clamps Original to the highest configured quality and tonemaps PQ/HLG', async () => {
  const plex = new Plex({});
  assert.deepEqual(
    plex.pipeline.qualities({ sourceHeight: 1080, sourceBitrate: 13000 }).map(q => q.id),
    ['direct', '1080p12', '1080p8', '720p4', '720p2'],
  );
  assert.deepEqual(
    plex.pipeline.qualities({ sourceHeight: 720, sourceBitrate: 1500 }).map(q => q.id),
    ['direct'],
  );
  const onlyAbove = ids => {
    plex.pipeline.qualityOptions = ids.map(id => Engine.QUALITIES.find(q => q.id === id));
  };
  onlyAbove(['1080p8', '720p4']);
  assert.deepEqual(
    plex.pipeline.qualities({ sourceHeight: 720, sourceBitrate: 3000 }).map(q => q.id),
    ['720p4'],
    'a source below every offer plays through the cheapest that keeps its picture',
  );
  assert.deepEqual(
    plex.pipeline.qualities({ sourceHeight: 1080, sourceBitrate: 3000 }).map(q => q.id),
    ['1080p8'],
    'not a smaller picture for the sake of a lower ceiling',
  );
  assert.equal(
    plex.pipeline.qualities({ sourceHeight: 720, sourceBitrate: 3000 })[0].label,
    '720p · 3 Mbps',
    'the label says what a source below every offer plays at',
  );
  const { MediaPipeline } = require('../server/media-pipeline');
  const offered = (settings, media) => {
    const pipeline = Object.create(MediaPipeline.prototype);
    pipeline.qualityOptions = ['direct', '1080p8'].map(id => Engine.QUALITIES.find(q => q.id === id));
    pipeline.conversionPolicy = { settings };
    return pipeline.qualities({ sourceHeight: 2160, sourceBitrate: 40000, ...media }).map(q => q.id);
  };
  const transcoder = { startTranscode() {} };
  assert.deepEqual(offered({ policy: 'disabled', outputs: ['av1'] }), ['direct']);
  assert.deepEqual(offered({ policy: 'override', outputs: [] }), ['direct']);
  assert.deepEqual(offered({ policy: 'override', outputs: ['provider'] }, { provider: {} }), ['direct']);
  assert.deepEqual(offered({ policy: 'override', outputs: ['provider'] }, { provider: transcoder }), [
    'direct',
    '1080p8',
  ]);
  assert.deepEqual(offered({ policy: 'override', outputs: ['av1'] }, { provider: {} }), ['direct', '1080p8']);
  assert.equal(
    outputSpec(
      { streams: [{ codec_type: 'video', width: 1920, height: 1080 }], format: { bit_rate: '5000000' } },
      '1080p8',
    ).bitrate,
    5000,
    'a conversion spends no more than its source has',
  );
  const info = {
    streams: [{ codec_type: 'video', width: 7680, height: 4320, color_transfer: 'smpte2084' }, { codec_type: 'audio' }],
    format: { bit_rate: '80000000' },
  };
  const original = outputSpec(info, 'direct');
  assert.equal(original.width, 1920);
  assert.equal(original.height, 1080);
  assert.equal(original.bitrate, 20000);
  const customMax = outputSpec(info, 'direct', { id: '2160p25', width: 3840, height: 2160, bitrate: 25000 });
  assert.equal(customMax.width, 3840);
  assert.equal(customMax.height, 2160);
  assert.equal(customMax.bitrate, 25000);
  assert.equal(original.hdr, true);
  assert.equal(original.hdrKind, 'hdr10');
  assert.match(original.filter, /tonemap=/);
  assert.equal(original.audio, true);
  assert.equal(outputSpec(info, '720p2').bitrate, 2000);
  assert.doesNotMatch(
    outputSpec({ streams: [{ codec_type: 'video', width: 640, height: 360 }] }, '1080p20').filter,
    /tonemap/,
  );
  assert.equal(outputSpec({ streams: [{ codec_type: 'video', width: 640, height: 360 }] }, '1080p20').width, 640);
  assert.equal(
    Engine.validate({ action: 'media.quality.set', args: { quality: '720p4', fallback: 'av1' } }).args.fallback,
    'av1',
  );
  assert.throws(() => Engine.validate({ action: 'media.quality.set', args: { quality: '720p4', fallback: 'cpu' } }));

  // Distinguish Dolby Vision profiles (Profile 5 vs Profile 7/8.1 HDR10 base, 8.4 HLG base, 8.2 SDR base)
  const doviP5 = outputSpec(
    {
      streams: [
        {
          codec_type: 'video',
          width: 3840,
          height: 2160,
          pix_fmt: 'yuv420p10le',
          color_transfer: 'unspecified',
          side_data_list: [
            { side_data_type: 'DOVI configuration record', dv_profile: 5, bl_signal_compatibility_id: 0 },
          ],
        },
      ],
    },
    '1080p8',
  );
  assert.equal(doviP5.hdr, true);
  assert.equal(doviP5.hdrKind, 'dovi-p5');
  assert.equal(doviP5.doviP5, true);
  assert.deepEqual(doviP5.tonemap, []);
  assert.doesNotMatch(doviP5.filter, /zscale/);
  assert.equal(decodeRoute(doviP5, 'nvenc', 'win32', false), undefined);
  assert.equal(decodeRoute(doviP5, 'software', 'darwin', true), undefined);
  assert.match(
    decodeRoute(doviP5, 'nvenc', 'win32', true).filter,
    /^setpts=PTS-STARTPTS,hwdownload,format=p010le,libplacebo=.*apply_dolbyvision=1$/,
  );
  const qsvPlacebo = decodeRoute(doviP5, 'qsv', 'win32', true);
  assert.ok(!qsvPlacebo.input.includes('qsv=q@d') && !qsvPlacebo.filter.includes('vpp_qsv'));
  // HDR10 on QSV shrinks on the GPU, still in HDR, so only the output size is copied to libplacebo.
  const hdr10 = outputSpec(
    {
      streams: [
        { codec_type: 'video', width: 3840, height: 2160, pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084' },
      ],
    },
    '1080p8',
  );
  const qsvScaled = decodeRoute(hdr10, 'qsv', 'win32', true);
  assert.match(
    qsvScaled.filter,
    /^setpts=PTS-STARTPTS,hwmap=derive_device=qsv,format=qsv,vpp_qsv=w=1920:h=1080:format=p010le,hwdownload,format=p010le,libplacebo=w=1920:h=1080:/,
  );
  assert.ok(qsvScaled.input.includes('qsv=q@d') && qsvScaled.input.at(-1) === 'v', 'libplacebo filters on Vulkan');
  assert.doesNotMatch(qsvScaled.filter, /tonemap=1/, 'the GPU only scales; libplacebo tonemaps');
  assert.match(cpuPlaceboRoute(doviP5, 'win32').filter, /format=p010le,libplacebo=.*apply_dolbyvision=1/);

  const doviP7 = outputSpec(
    {
      streams: [
        {
          codec_type: 'video',
          width: 3840,
          height: 2160,
          pix_fmt: 'yuv420p10le',
          color_transfer: 'smpte2084',
          side_data_list: [
            { side_data_type: 'DOVI configuration record', dv_profile: 7, bl_signal_compatibility_id: 1 },
          ],
        },
      ],
    },
    '1080p8',
  );
  assert.equal(doviP7.hdr, true);
  assert.equal(doviP7.hdrKind, 'dovi-hdr10');
  assert.equal(doviP7.doviP5, false);
  assert.match(
    doviP7.filter,
    /setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,zscale=t=linear:npl=100/,
  );

  const doviHlg = classifyHdr({ DOVIPresent: 1, DOVIProfile: 8, DOVIBLCompatID: 4, colorTrc: 'arib-std-b67' });
  assert.equal(doviHlg.hdr, true);
  assert.equal(doviHlg.kind, 'dovi-hlg');
  assert.equal(doviHlg.transfer, 'arib-std-b67');

  const doviSdr = outputSpec(
    {
      streams: [
        {
          codec_type: 'video',
          width: 1920,
          height: 1080,
          pix_fmt: 'yuv420p10le',
          color_transfer: 'bt709',
          side_data_list: [
            { side_data_type: 'DOVI configuration record', dv_profile: 8, bl_signal_compatibility_id: 2 },
          ],
        },
      ],
    },
    '1080p8',
  );
  assert.equal(doviSdr.hdr, false);
  assert.equal(doviSdr.hdrKind, 'dovi-sdr');
  assert.doesNotMatch(doviSdr.filter, /tonemap/);

  // DV Profile 5 steps down from hardware decode + libplacebo to software decode + libplacebo, never raw CPU zscale
  const filters = [];
  const p5Runs = fakeRuns({
    chunk: (args, n) => {
      if (n) return;
      filters.push(graph(args));
      if (args.includes('-hwaccel')) throw Object.assign(new Error('hwaccel failed'), { exitFailure: true });
    },
  });
  const p5Manager = manage(
    { transcoding: { encoder: 'nvenc', cpuFallback: false } },
    fakeTools({
      streams: [
        {
          codec_type: 'video',
          width: 3840,
          height: 2160,
          pix_fmt: 'yuv420p10le',
          side_data_list: [
            { side_data_type: 'DOVI configuration record', dv_profile: 5, bl_signal_compatibility_id: 0 },
          ],
        },
      ],
    }),
    p5Runs,
  );
  const p5Lease = p5Manager.acquire({ id: 'p5', duration: 60, start: 'http://127.0.0.1:1/file' }, '1080p8');
  try {
    await p5Manager.chunk(p5Lease, 0, new AbortController().signal);
    assert.equal(filters.length, 2);
    assert.ok(filters.every(f => f.includes('libplacebo=')));
  } finally {
    p5Manager.release(p5Lease);
    await p5Manager.close();
  }
});

test('AV1 isolates source audio and Plex scopes, maps the exact stream and refuses a missing choice', async () => {
  const sounds = [];
  const runs = fakeRuns();
  const manager = manage(
    {},
    fakeTools(
      {
        streams: [
          { index: 0, codec_type: 'video', width: 640, height: 360 },
          { index: 2, codec_type: 'audio' },
          { index: 4, codec_type: 'audio' },
        ],
      },
      { audio: args => sounds.push(args.filter((_, i) => args[i - 1] === '-map')) },
    ),
    runs,
  );
  const source = {
    id: '1',
    partId: '5',
    principal: 'first',
    audioIndex: 2,
    audioOrdinal: 0,
    duration: 60,
    start: 'http://fixture',
  };
  const a = manager.acquire(source, 'direct'),
    b = manager.acquire({ ...source, audioIndex: 4, audioOrdinal: 1 }, 'direct'),
    c = manager.acquire({ ...source, principal: 'second' }, 'direct');
  const missing = manager.acquire({ ...source, audioIndex: 9 }, 'direct'),
    signal = new AbortController().signal;
  try {
    assert.notEqual(a.group, b.group);
    assert.notEqual(a.group, c.group);
    await manager.chunk(b, 0, signal);
    assert.deepEqual(
      runs.started[0].filter((_, i) => runs.started[0][i - 1] === '-map'),
      ['[v0]', '0:4'],
      'the process copies only the chosen sound out',
    );
    assert.equal(runs.decoders[0].length, 1, 'one decoder, for the one stream copied');
    assert.deepEqual(sounds[0], [], 'the sound is encoded from the decode, reading nothing itself');
    await assert.rejects(manager.chunk(missing, 0, signal), /selected audio track/);
    assert.equal(runs.started.length, 1, 'a missing choice starts no process');
  } finally {
    for (const lease of [a, b, c, missing]) manager.release(lease);
    await manager.close();
  }
});

test('sound for fixed-frame codecs is cut on one sample-exact timeline, so chunks join seamlessly', async () => {
  // Matroska's millisecond packet times put separately seeking processes up to a millisecond
  // apart, which clicked at every join; snapping to the stream's own frame grid removes it.
  const commands = [];
  const manager = manage(
    {},
    fakeTools(
      {
        streams: [
          { codec_type: 'video', width: 640, height: 360 },
          { index: 1, codec_type: 'audio', codec_name: 'dts', sample_rate: '48000' },
          { index: 2, codec_type: 'audio', codec_name: 'pcm_s24le', sample_rate: '48000' },
        ],
        // DTS from 46 ms; the PCM packets are of no one size, so it keeps its own times.
        packets: [
          { stream_index: 1, pts_time: '0.046000' },
          ...Array.from({ length: 30 }, (_, i) => ({ stream_index: 2, pts_time: String(i * 0.005 + (i % 3) * 0.002) })),
        ],
      },
      { audio: args => commands.push(args) },
    ),
    // No decoded sound reaches memory, so every chunk's sound reads the source itself.
    fakeRuns({ copyLead: 0, decoded: () => false }),
  );
  const lease = manager.acquire({ id: '1', duration: 60, start: 'http://fixture' }, '720p4'),
    pcm = manager.acquire({ id: '1', duration: 60, start: 'http://fixture', audioIndex: 2 }, '720p4'),
    signal = new AbortController().signal;
  try {
    // Chunk 1 first, so it is its process's first chunk and reads the source itself.
    await manager.chunk(lease, 1, signal);
    await manager.chunk(pcm, 1, signal);
    await manager.chunk(lease, 0, signal);
    const filter = args => args[args.indexOf('-af') + 1];
    const dts = commands.filter(args => args.includes('0:a:0'));
    const second = dts.find(args => /first_pts=278088,/.test(filter(args)));
    assert.ok(second, 'chunk 1 starts AUDIO_LEAD before 6 s, at its 48 kHz sample');
    assert.ok(second.includes('-noaccurate_seek') && second.includes('-copyts'));
    assert.equal(Number(second[second.indexOf('-ss') + 1]), 5.7935 - 2, 'decoding starts before the chunk');
    const first = dts.find(args => /first_pts=-9912/.test(filter(args)));
    assert.ok(!first.includes('-ss'));
    const other = commands.find(args => args.includes('0:2'));
    assert.ok(other.includes('-copyts'), 'PCM is cut on the same source times');
  } finally {
    manager.release(lease);
    manager.release(pcm);
    await manager.close();
  }
});

test("each audio stream's frame grid starts at its first packet, and source-dependent grids are checked", () => {
  // TrueHD access units are 1/1200 s; Blu-ray discs put a major sync every 128 after the first.
  const syncs = [0, 79, 207, 335, 463],
    truehd = Array.from({ length: 500 }, (_, i) => ({
      stream_index: 1,
      pts_time: (Math.round((0.5 + i / 1200) * 1000) / 1000).toFixed(3),
      flags: syncs.includes(i) ? 'K_' : '__',
    }));
  const blocks = (index, step, jitter = () => 0) =>
    Array.from({ length: 40 }, (_, i) => ({ stream_index: index, pts_time: String(i * step + jitter(i)) }));
  const info = frameGrids({
    streams: [
      { index: 0, codec_type: 'video' },
      { index: 1, codec_type: 'audio', codec_name: 'truehd', sample_rate: '48000' },
      { index: 2, codec_type: 'audio', codec_name: 'flac', sample_rate: '48000' },
      { index: 3, codec_type: 'audio', codec_name: 'pcm_s16le', sample_rate: '48000' },
      { index: 4, codec_type: 'audio', codec_name: 'ac3', sample_rate: '48000' },
      { index: 5, codec_type: 'audio', codec_name: 'truehd', sample_rate: '48000' },
    ],
    packets: [
      ...truehd,
      ...blocks(2, 4096 / 48000),
      ...blocks(3, 0.01, i => (i % 2 ? 0.003 : 0)),
      { stream_index: 4, pts_time: '0.037000' },
      // Major syncs at uneven intervals.
      ...truehd.map((p, i) => ({ ...p, stream_index: 5, flags: [0, 79, 207, 300, 463].includes(i) ? 'K_' : '__' })),
    ],
  });
  const [, hd, flac, pcm, ac3, uneven] = info.streams;
  assert.equal(info.packets, undefined);
  // The grid counts the first interval's 79 units from the start, not the second sync's rounded time.
  assert.deepEqual([hd.first_pts, hd.grid_from, hd.major_sync_units], [0.5, 0.5 + (79 * 40) / 48000, 128]);
  assert.deepEqual([flac.first_pts, flac.even_packets], [0, true]);
  assert.equal(pcm.even_packets, undefined, 'packets of no one size are not snapped');
  assert.deepEqual([ac3.first_pts, ac3.even_packets], [0.037, undefined]);
  assert.deepEqual([uneven.first_pts, uneven.major_sync_units], [undefined, undefined]);
  const command = soundDecodeCommand(0, 5.7935, ac3);
  assert.ok(command.indexOf('-cons_noisegen') < command.indexOf('-i'), "AC-3's dither does not depend on the seek");
});

test('busy or failed persistent Opus falls back to the same PCM windows without leaking a process slot', async t => {
  const { ProcessGate } = require('../server/transcoding-policy');
  const { OpusEncoder } = require('../server/opus-encoder');
  const opened = t.mock.method(OpusEncoder.prototype, 'open');
  for (const limit of [1, 3]) {
    const windows = [];
    // A missing binary forces a genuine spawn failure. The ordinary per-chunk
    // encoder still sees all the samples from the run and no new source URL.
    const manager = manage(
      { ffmpegPath: process.execPath + '.missing' },
      fakeTools(VIDEO, { audio: (args, _signal, input) => windows.push({ args, input }) }),
      fakeRuns({ duration: 12 }),
    );
    const gate = (manager.processGate = new ProcessGate(limit));
    const lease = manager.acquire({ id: 'opus', duration: 12, start: 'http://fixture' }, '720p4');
    try {
      for (const k of [0, 1]) await manager.chunk(lease, k, AbortSignal.timeout(5000));
      assert.equal(windows.length, 2);
      assert.ok(windows.every(({ args, input }) => args.includes('pipe:0') && input.length === 299832 * 8));
      assert.equal(await opened.mock.calls[0].result, limit > 1);
    } finally {
      manager.release(lease);
      await manager.close();
      opened.mock.resetCalls();
    }
    assert.equal(gate.active, 0);
    assert.equal(gate.waiters.length, 0);
  }
});

test('a run decodes its sound once from its own read, and later chunks encode from it', async () => {
  const encodes = [];
  // The process stops handing sound over after chunk 2, as one stopped mid-run would.
  const runs = fakeRuns({ decoded: (_args, n) => n < 3 });
  const manager = manage(
    {},
    fakeTools(
      {
        streams: [
          { codec_type: 'video', width: 640, height: 360 },
          { index: 1, codec_type: 'audio', codec_name: 'dts' },
        ],
        format: { start_time: '0.042000' },
      },
      { audio: (args, _signal, input) => encodes.push({ args, input }) },
    ),
    runs,
  );
  const lease = manager.acquire({ id: '1', duration: 60, start: 'http://fixture' }, '720p4'),
    signal = new AbortController().signal;
  try {
    for (const k of [0, 1, 2]) await manager.chunk(lease, k, signal);
    const run = runs.started[0],
      copy = run.slice(run.lastIndexOf('-map'));
    assert.equal(run.filter(arg => arg === '-i').length, 1, 'the source is opened once');
    assert.deepEqual(copy.slice(0, 2), ['-map', '0:a:0']);
    assert.ok(copy.includes('copy') && copy.at(-1) === 'pipe:1');
    assert.equal(copy[copy.indexOf('-output_ts_offset') + 1], '0.042', 'the copy keeps the source times');
    const [decode] = runs.decoders[0];
    assert.ok(decode.includes('-copyts') && decode.includes('pipe:0'));
    const decoded = encodes.filter(({ args }) => args.includes('pipe:0')),
      read = encodes.filter(({ args }) => !args.includes('pipe:0'));
    assert.equal(read.length, 0, 'no chunk reads the source for its sound');
    assert.equal(decoded.length, 3);
    assert.ok(
      decoded.every(({ input }) => input.length === 299832 * 8),
      'each chunk encodes its window: the lead, six seconds and 40 ms',
    );
    await manager.chunk(lease, 3, signal);
    const fallback = encodes.slice(3).filter(({ args }) => !args.includes('pipe:0'));
    assert.ok(fallback.length && fallback.every(({ args }) => !args.includes('pipe:0')));
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('AV1 shares encodes across principals, carries over active leases, cancels last-viewer runs and evicts speculative work', async () => {
  const reads = [];
  const runs = fakeRuns({ duration: 120, read: true });
  const manager = manage(
    {},
    fakeTools({
      streams: [
        { index: 0, codec_type: 'video', width: 640, height: 360 },
        { index: 2, codec_type: 'audio' },
      ],
    }),
    runs,
  );
  const source = principal => ({
    id: '1',
    partId: '5',
    sourceKey: 'same-authorized-file',
    shareKey: ['room', 'generation'],
    principal,
    duration: 120,
    audioIndex: 2,
    audioOrdinal: 0,
    start: 'part',
    provider: {
      request: async () => {
        reads.push(principal);
        return new Response(Buffer.alloc(16));
      },
    },
  });
  const a = manager.acquire(source('alice'), '720p4'),
    b = manager.acquire(source('bob'), '720p4');
  const otherRoom = manager.acquire({ ...source('alice'), shareKey: ['other-room', 'generation'] }, '720p4');
  const otherSource = manager.acquire({ ...source('alice'), sourceKey: 'another-file' }, '720p4');
  const otherAudio = manager.acquire({ ...source('alice'), audioIndex: 4 }, '720p4');
  const signal = new AbortController().signal;
  try {
    assert.equal(a.group, b.group);
    for (const lease of [otherRoom, otherSource, otherAudio]) assert.notEqual(lease.group, a.group);
    const [first, second] = await Promise.all([manager.chunk(a, 0, signal), manager.chunk(b, 0, signal)]);
    assert.equal(first, second);
    assert.equal(runs.started.length, 1);
    assert.deepEqual(new Set(reads), new Set(['alice']), 'the run reads with the lease that started it');
    manager.release(a);
    const before = reads.length;
    while (runs.produced[0] < 11) await tick();
    await manager.chunk(b, 12, signal);
    assert.equal(runs.started.length, 1, 'the run carries on for the remaining viewer');
    assert.ok(reads.length > before);
    assert.deepEqual(new Set(reads.slice(before)), new Set(['bob']), 'after alice leaves, reads use bob');
    manager.release(b);
    assert.equal(manager.groups.size, 3);
    manager.release(otherRoom);
    manager.release(otherSource);
    manager.release(otherAudio);
    assert.equal(manager.groups.size, 0);
    await tick();
    assert.equal(runs.aborted[0], true, 'the last viewer leaving stops the process');
    assert.equal(manager.inputs.size, 0);
    await assert.rejects(manager.chunk(b, 2, signal), /replaced/);
    const speculative = manager.acquire({ ...source('spec'), id: 'fallback' }, '720p2', false, 'av1', {
      background: true,
    });
    const viewers = Array.from({ length: 7 }, (_, index) =>
      manager.acquire({ ...source('v' + index), id: 'viewer-' + index }, 'direct'),
    );
    const urgent = manager.acquire({ ...source('u'), id: 'urgent' }, 'direct');
    assert.equal(
      speculative.released,
      true,
      'speculative fallback yields a group slot to a viewer without raising the cap',
    );
    assert.equal(manager.groups.size, 8);
    for (const lease of [...viewers, urgent]) manager.release(lease);
  } finally {
    for (const lease of [a, b, otherRoom, otherSource, otherAudio]) manager.release(lease);
    await manager.close();
  }
});

test('AV1 fails closed on encoder errors, bounds chunk offsets, and cancels work nobody holds', async () => {
  assert.throws(() => new AV1({}).acquire({ id: '1' }, 'direct'), /tools.ffmpeg/);
  let calls = 0;
  const failing = manage(
    { transcoding: { encoder: 'qsv', cpuFallback: false } },
    async () => {
      calls++;
      throw new PlaybackError('Hardware unavailable');
    },
    fakeRuns(),
  );
  const lease = failing.acquire({ id: '1', duration: 60 }, '720p4'),
    signal = new AbortController().signal;
  await assert.rejects(failing.chunk(lease, 0, signal), /Hardware unavailable/);
  await assert.rejects(failing.chunk(lease, 0, signal), /Hardware unavailable/);
  assert.equal(calls, 1, 'a persistent encoder failure does not launch repeated jobs');
  await assert.rejects(failing.chunk(lease, 100, signal), /Invalid/);
  failing.release(lease);
  await failing.close();

  const runs = fakeRuns({ chunk: () => new Promise(() => {}) });
  const waiting = manage({}, fakeTools({ streams: [{ codec_type: 'video', width: 640, height: 360 }] }), runs);
  const active = waiting.acquire({ id: '2', duration: 60, start: 'http://source' }, 'direct'),
    client = new AbortController();
  const chunk = waiting.chunk(active, 0, client.signal);
  while (!runs.started.length) await tick();
  client.abort();
  await assert.rejects(chunk, /disconnected/);
  waiting.release(active);
  await tick();
  assert.equal(runs.aborted[0], true);
  await waiting.close();
});

test('a fresh AV1 request joins the run after an earlier request for that chunk was cancelled', async () => {
  let settleFirst;
  const first = new Promise(resolve => (settleFirst = resolve));
  const runs = fakeRuns({ chunk: (_, n) => (n === 0 ? first : new Promise(() => {})) });
  const manager = manage({}, fakeTools(VIDEO), runs);
  const lease = manager.acquire({ id: '1', duration: 60, start: 'http://fixture' }, 'direct'),
    cancelled = new AbortController();
  try {
    const old = manager.chunk(lease, 0, cancelled.signal);
    while (!runs.started.length) await tick();
    cancelled.abort();
    await assert.rejects(old, /disconnected/);
    const fresh = manager.chunk(lease, 0, new AbortController().signal);
    settleFirst();
    const bytes = await fresh;
    assert.equal(runs.started.length, 1, 'the process kept going for the next request');
    assert.equal(
      lease.group.chunks.get(0)?.bytes,
      bytes,
      'late cancellation cannot delete the replacement cache entry',
    );
    assert.equal(lease.group.bytes, 250, 'only the delivered chunk counts against the cache budget');
  } finally {
    settleFirst();
    manager.release(lease);
    await manager.close();
  }
});

test('the WebM memory watchdog identifies its own limit failure', async () => {
  await assert.rejects(
    run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], undefined, 5000, 1024, undefined, {
      memoryLimit: 1024,
      memoryInterval: 10,
      memory: async () => 1025,
    }),
    { code: 'conversion-memory-limit', exitFailure: true },
  );
});

test('run does not fail or kill on process exit race during memoryCheck', async () => {
  const res = await run(
    process.execPath,
    ['-e', 'process.stdout.write("ok"); process.exit(0)'],
    undefined,
    5000,
    1024,
    undefined,
    {
      memoryInterval: 10,
      memory: async pid => {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch {
            break;
          }
          await new Promise(r => setTimeout(r, 10));
        }
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      },
    },
  );
  assert.equal(res.toString(), 'ok');
});

test('shared probe survives one cancelled chunk and source fallback is learned for the run', async () => {
  let releaseProbe, entered;
  const started = new Promise(resolve => (entered = resolve));
  let probes = 0,
    hardware = 0,
    software = 0;
  const runs = fakeRuns({
    chunk: (args, n) => {
      if (n) return;
      if (args[args.indexOf('-c:v') + 1] === 'av1_qsv') {
        hardware++;
        throw Object.assign(new PlaybackError('Source encoder failure'), { encoderFailure: true, exitFailure: true });
      }
      software++;
    },
  });
  const tools = fakeTools({ streams: [{ codec_type: 'video', width: 640, height: 360 }] });
  const manager = manage(
    { transcoding: { encoder: 'qsv', cpuFallback: true, maxJobs: 2 } },
    async (binary, args, signal) => {
      if (args.includes('-show_entries')) {
        probes++;
        entered();
        await new Promise((resolve, reject) => {
          releaseProbe = resolve;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return tools(binary, args, signal);
    },
    runs,
  );
  manager.input = async (_, signal, action) => action('http://fixture');
  const lease = manager.acquire({ id: '1', duration: 60, start: 'http://fixture' }, 'direct'),
    firstAbort = new AbortController();
  try {
    const first = manager.chunk(lease, 0, firstAbort.signal),
      rejected = assert.rejects(first, /disconnected/);
    await started;
    const second = manager.chunk(lease, 1, new AbortController().signal);
    await new Promise(setImmediate);
    firstAbort.abort();
    await rejected;
    releaseProbe();
    assert.ok((await second).video.length);
    assert.equal(probes, 1);
    for (let index = 2; index < 5; index++) await manager.chunk(lease, index, new AbortController().signal);
    assert.equal(hardware, 1);
    assert.equal(software, 1, 'one software process carries on after the hardware encoder failed');
    assert.equal(lease.group.encoder, 'software');
  } finally {
    releaseProbe?.();
    manager.release(lease);
    await tick();
    assert.equal(manager.pendingBytes, 0);
    await manager.close();
  }
});

test('recent AV1 fallback demand survives wall steps and yields capacity only after monotonic expiry', async t => {
  let mono = 1000,
    wall = Date.now();
  t.mock.method(performance, 'now', () => mono);
  t.mock.method(Date, 'now', () => wall);
  const manager = manage({}, fakeTools({ streams: [{ codec_type: 'video', width: 640, height: 360 }] }), fakeRuns());
  const source = { id: 'fallback', duration: 60, start: 'http://fixture' };
  const fallback = manager.acquire(source, 'direct', false, 'av1', { background: true });
  const viewers = Array.from({ length: 7 }, (_, index) => manager.acquire({ ...source, id: String(index) }, 'direct'));
  let urgent;
  try {
    await manager.chunk(fallback, 0, new AbortController().signal);
    for (const step of [30000, -40000]) {
      wall += step;
      assert.throws(() => manager.acquire({ ...source, id: 'urgent' }, 'direct'), /busy/);
      assert.equal(fallback.released, false);
    }
    mono += 15001;
    urgent = manager.acquire({ ...source, id: 'urgent' }, 'direct');
    assert.equal(fallback.released, true);
    assert.equal(manager.groups.size, 8);
  } finally {
    for (const lease of [fallback, ...viewers, urgent]) manager.release(lease);
    await manager.close();
  }
});

const SHARED = {
  streams: [
    { index: 0, codec_type: 'video', width: 1920, height: 1080 },
    { index: 1, codec_type: 'audio' },
    { index: 2, codec_type: 'audio' },
  ],
};

test('qualities of one source asking together share one process that decodes once, and one sound per choice', async () => {
  const sounds = [];
  // Twelve seconds: chunk 1 is the run's only chunk.
  const runs = fakeRuns({ duration: 12 });
  const manager = manage(
    {},
    fakeTools(SHARED, {
      audio: args => sounds.push(args),
    }),
    runs,
  );
  const source = { id: '1', partId: '5', principal: 'alice', duration: 12, start: 'http://fixture' };
  const a = manager.acquire(source, '1080p8'),
    b = manager.acquire(source, '720p4'),
    c = manager.acquire({ ...source, audioIndex: 2, audioOrdinal: 1 }, '720p2'),
    burned = manager.acquire({ ...source, burn: { id: 's', index: 3, codec: 'ass' } }, '720p4'),
    signal = new AbortController().signal;
  try {
    assert.notEqual(burned.group.batchKey, a.group.batchKey, 'clean video never picks up a subtitle');
    const chunks = await Promise.all([a, b, c].map(lease => manager.chunk(lease, 1, signal)));
    assert.equal(runs.started.length, 1, 'qualities asking for the same chunk join one process');
    const shared = runs.started[0];
    assert.equal(graph(shared).match(/split=(\d)/)?.[1], '3', 'one decode feeds all three qualities');
    assert.equal((graph(shared).match(/scale=1280:720/g) || []).length, 2, 'smaller qualities scale from the largest');
    assert.equal(shared.filter(arg => arg === '-i').length, 1, 'the picture opens the source once');
    assert.deepEqual(
      shared.filter((_, i) => shared[i - 1] === '-map'),
      ['[v0]', '[v1]', '[v2]', '0:a:0', '0:2'],
      'each audio choice is copied out once, for one decode each',
    );
    assert.equal(runs.decoders[0].length, 2);
    assert.ok(shared.includes('-force_key_frames') && shared.includes('segment'), 'chunks cut at forced keyframes');
    assert.deepEqual(
      chunks.map(bytes => bytes.video.length),
      [200, 201, 202],
      'each quality receives its own output',
    );
    assert.equal(sounds.length, 2, 'two qualities with the same audio share one sound encode');
    assert.ok(
      sounds.every(args => args.includes('pipe:0')),
      "each comes from its choice's decode, not the source",
    );
    assert.ok(chunks.every(bytes => bytes.audio.length));
  } finally {
    for (const lease of [a, b, c, burned]) manager.release(lease);
    await manager.close();
  }
});

const TEXT_SOURCE = {
  id: 'film',
  partId: 'part',
  shareKey: ['room', 3],
  sourceKey: 'file',
  duration: 60,
  start: 'http://fixture',
  burn: { id: 'text', index: 3, codec: 'ass' },
};
const TEXT_INFO = {
  streams: [
    { ...SHARED.streams[0], codec_name: 'hevc', pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084' },
    ...SHARED.streams.slice(1),
    { index: 3, codec_type: 'subtitle', codec_name: 'ass' },
    { index: 4, codec_type: 'subtitle', codec_name: 'ass' },
  ],
};

for (const [encoder, idr, format] of [
  ['qsv', '-forced_idr', 'nv12'],
  ['nvenc', '-forced-idr', 'yuv420p'],
]) {
  test(`automatic ${encoder.toUpperCase()} shares a text window and renders once per size with independent sound`, async t => {
    const runs = fakeRuns();
    const manager = manage(
      {},
      fakeTools(TEXT_INFO, {
        probe(args) {
          if (encoder === 'nvenc' && args.includes('av1_qsv')) throw new PlaybackError('No Intel encoder');
        },
      }),
      runs,
    );
    const prepare = t.mock.method(manager, 'burnInput', async (_source, _url, start) => ({
      file: 'cues.ass',
      offset: start,
    }));
    const leases = ['720p4', '1080p8', '720p2'].map((q, i) =>
      manager.acquire({ ...TEXT_SOURCE, principal: String(i), audioIndex: i === 2 ? 2 : 1 }, q),
    );
    const get = k => Promise.all(leases.map(lease => manager.chunk(lease, k, AbortSignal.timeout(3000))));
    try {
      const bytes = await get(0);
      assert.deepEqual(
        bytes.map(o => o.video.length),
        [200, 201, 202],
      );
      assert.equal(bytes[0].audio, bytes[1].audio);
      assert.notEqual(bytes[0].audio, bytes[2].audio);
      assert.equal(runs.started.length, 1);
      const args = runs.started[0],
        filters = graph(args);
      assert.equal(args.filter(arg => arg === 'av1_' + encoder).length, 3);
      assert.equal(args.filter((arg, i) => arg === idr && args[i + 1] === '1').length, 3);
      assert.equal(args.filter((arg, i) => arg === '-pix_fmt' && args[i + 1] === format).length, 3);
      assert.ok(filters.includes('format=' + format + ',split=2[v0][v2]'));
      if (encoder === 'qsv') assert.match(filters, /vpp_qsv=w=1920:h=1080/);
      assert.equal(filters.match(/libplacebo=/g)?.length, 1);
      assert.equal(filters.match(/subtitles=/g)?.length, 2);
      assert.match(filters, /scale=1280:720,.*subtitles=[^;]+split=2\[v0\]\[v2\]/);
      assert.equal(runs.decoders[0].length, 2);
      for (let k = 1; k <= 5; k++) await get(k);
      assert.equal(runs.started.length, 2);
      assert.deepEqual(
        prepare.mock.calls.map(c => c.arguments.slice(2, 4)),
        [
          [0, 30],
          [30, 30],
        ],
      );
      assert.match(graph(runs.started[1]), /setpts=PTS\+30\/TB/);
    } finally {
      for (const lease of leases) manager.release(lease);
      await manager.close();
    }
  });
}

test('software AV1 fallback and QSV VP9 keep their text burns independent', async t => {
  for (const [codec, encoder] of [
    ['av1', 'libsvtav1'],
    ['vp9', 'vp9_qsv'],
  ]) {
    const runs = fakeRuns({ duration: 6 });
    const manager = manage(
      {},
      fakeTools(TEXT_INFO, {
        probe(args) {
          if (args.includes('av1_qsv') || args.includes('av1_nvenc')) throw new PlaybackError('No AV1 hardware');
        },
      }),
      runs,
    );
    t.mock.method(manager, 'burnInput', async () => ({ file: 'cues.ass', offset: 0 }));
    const leases = ['1080p8', '720p4'].map(q => manager.acquire({ ...TEXT_SOURCE, duration: 6 }, q, false, codec));
    try {
      await Promise.all(leases.map(lease => manager.chunk(lease, 0, AbortSignal.timeout(3000))));
      assert.equal(runs.started.length, 2);
      assert.ok(runs.started.every(args => args.includes(encoder) && graph(args).includes('subtitles=')));
    } finally {
      for (const lease of leases) manager.release(lease);
      await manager.close();
    }
  }
});

test('a new NVENC burn window leaves the previous window running for outstanding audio', async t => {
  const runs = fakeRuns({ duration: 60 });
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), runs);
  t.mock.method(manager, 'burnInput', async (_source, _url, start) => ({ file: 'cues.ass', offset: start }));
  const pending = Promise.withResolvers(),
    decoded = manager.decoded.bind(manager);
  t.mock.method(manager, 'decoded', async (run, memory, k, duration) => {
    const delay = k === 4 && memory === run.current.memory.get('0:2');
    const audio = await decoded(run, memory, k, duration);
    if (delay) await pending.promise;
    return audio;
  });
  const a = manager.acquire({ ...TEXT_SOURCE, audioIndex: 1 }, '1080p8'),
    b = manager.acquire({ ...TEXT_SOURCE, audioIndex: 2 }, '720p4'),
    get = (lease, k) => manager.chunk(lease, k, AbortSignal.timeout(3000));
  try {
    for (let k = 0; k < 4; k++) await Promise.all([get(a, k), get(b, k)]);
    const last = get(b, 4);
    await get(a, 4);
    const previous = b.group.run;
    assert.ok(previous.pending.get(4)?.has(b.group));
    await get(a, 5);
    assert.equal(b.group.run, previous);
    pending.resolve();
    assert.ok((await last).audio.length);
  } finally {
    pending.resolve();
    manager.release(a);
    manager.release(b);
    await manager.close();
  }
});

test('NVENC keeps different text, bitmap, sidecar, room and clean outputs out of the burn batch', async t => {
  const runs = fakeRuns({ duration: 6 });
  const manager = manage({ transcoding: { encoder: 'nvenc', maxJobs: 5 } }, fakeTools(TEXT_INFO), runs);
  t.mock.method(manager, 'burnInput', async ({ burn }) =>
    burn.codec === 'pgs' ? { bitmap: true, runIn: 0 } : { file: burn.id + '.ass', offset: 0 },
  );
  const selections = [
    {},
    { burn: { ...TEXT_SOURCE.burn, id: 'other', index: 4 } },
    { burn: { ...TEXT_SOURCE.burn, external: true } },
    { burn: { id: 'image', codec: 'pgs', index: 5 } },
    { shareKey: ['room', 4] },
    { burn: undefined },
  ];
  const leases = selections.map(changes => manager.acquire({ ...TEXT_SOURCE, duration: 6, ...changes }, '720p4'));
  try {
    await Promise.all(leases.map(lease => manager.chunk(lease, 0, AbortSignal.timeout(3000))));
    assert.equal(runs.started.length, selections.length);
    assert.equal(runs.started.filter(args => graph(args).includes('subtitles=')).length, 4);
    assert.equal(runs.started.filter(args => graph(args).includes('overlay=')).length, 1);
    assert.equal(runs.started.filter(args => graph(args).includes('hwupload=derive_device=cuda')).length, 1);
  } finally {
    for (const lease of leases) manager.release(lease);
    await manager.close();
  }
});

test('NVENC splits stale track mappings and keeps the selected subtitle on each output', async t => {
  const runs = fakeRuns({ duration: 6 });
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), runs);
  t.mock.method(manager, 'burnInput', async ({ burn }) => ({ file: burn.index + '.ass', offset: 0 }));
  // The provider still calls this stream 9. The two catalogs disagree about
  // its position among ASS tracks, so the matching catalog id isn't enough.
  const burn = { ...TEXT_SOURCE.burn, index: 9 },
    other = { ...burn, id: 'second' };
  const lease = (subtitles, quality) =>
    manager.acquire({ ...TEXT_SOURCE, duration: 6, burn, tracks: { subtitles } }, quality);
  const a = lease([burn, other], '1080p8'),
    b = lease([other, burn], '720p4'),
    c = lease([other, burn], '1080p8');
  try {
    assert.notEqual(a.group, c.group, 'an exact quality match must also honor the file track');
    manager.release(c);
    const signal = AbortSignal.timeout(3000);
    const chunks = await Promise.all([manager.chunk(a, 0, signal), manager.chunk(b, 0, signal)]);
    assert.ok(chunks.every(chunk => chunk.video.length));
    assert.equal(runs.started.length, 2);
    for (const args of runs.started) {
      const expected = args[args.indexOf('-b:v') + 1] === '8000k' ? '3.ass' : '4.ass';
      assert.ok(graph(args).includes(`subtitles=filename='${expected}'`));
    }
  } finally {
    manager.release(a);
    manager.release(b);
    await manager.close();
  }
});

test('the conversion bridge reauthorizes cached subtitle ranges and resumes at the first missing byte', async () => {
  const { resilientFetch } = require('../server/resilience');
  const manager = new AV1(),
    reads = manager.readCache.window(),
    requests = [];
  const file = Buffer.from('0123456789abcdefghijklmnop');
  let allowed = true;
  const provider = {
    request: resilientFetch(async (_, { headers }) => {
      requests.push(headers.Range);
      if (!allowed) return new Response(null, { status: 403 });
      const [, start, end] = /^bytes=(\d+)-(\d*)$/.exec(headers.Range);
      const from = Number(start),
        last = end ? Number(end) : file.length - 1;
      return new Response(file.subarray(from, last + 1), {
        status: 206,
        headers: {
          'Content-Range': 'bytes ' + from + '-' + last + '/' + file.length,
          'Content-Length': String(last + 1 - from),
          ETag: '"first"',
        },
      });
    }),
  };
  const source = { provider, sourceKey: 'one', start: 'movie', subtitleWindow: true };
  try {
    await manager.input(
      source,
      AbortSignal.timeout(5000),
      async (url, state) => {
        const get = range => fetch(url, { headers: { Range: range } });
        assert.equal(await (await get('bytes=3-9')).text(), '3456789');
        assert.ok(manager.retainedBytes > 0);
        source.subtitleWindow = false;
        assert.equal(await (await get('bytes=4-15')).text(), '456789abcdef');
        assert.deepEqual(requests, ['bytes=3-9', 'bytes=4-15', 'bytes=10-15']);
        assert.equal(await (await get('bytes=3-6')).text(), '3456');
        allowed = false;
        assert.equal((await get('bytes=3-6')).status, 403, 'a cached prefix cannot hide revoked access');
        assert.equal(requests.length, 5);
        assert.equal(state.requests, 5);
      },
      { wait: async () => {} },
      reads,
    );
  } finally {
    reads.close();
    assert.equal(manager.retainedBytes, 0);
    await manager.close();
  }
});

test('source reads use only spare conversion bytes and cannot cross holes, windows or file versions', async () => {
  const manager = new AV1();
  const page = 256 * 1024;
  manager.maxBytes = 2 * page;
  const a = manager.readCache.window(),
    b = manager.readCache.window();
  try {
    a.save(page - 2, Buffer.from('abcdef'));
    assert.equal(manager.retainedBytes, manager.maxBytes);
    assert.equal(a.lookup(page - 3, page), undefined);
    assert.equal(a.lookup(page - 2, page + 4).toString(), 'ab');
    assert.equal(a.lookup(page, page + 4).toString(), 'cdef');
    assert.equal(b.lookup(page, page + 4), undefined);
    b.save(0, Buffer.from('xy'));
    assert.equal(b.lookup(0, 1), undefined);
    manager.pruneAll(page);
    assert.equal(manager.retainedBytes, page);
    manager.pruneAll(2 * page);
    assert.equal(manager.retainedBytes, 0);
    assert.equal(a.lookup(page, page + 4), undefined);
    const response = (text, tag) =>
      new Response(text, {
        status: 206,
        headers: { ETag: tag, 'Content-Range': 'bytes 0-2/3', 'Content-Length': '3' },
      });
    const source = { start: 'one', sourceKey: 'one', provider: {}, subtitleWindow: true };
    const fetchBytes = async body => {
      const chunks = [];
      for await (const chunk of b.read(
        source,
        'bytes=0-',
        body,
        () => assert.fail('no suffix'),
        AbortSignal.timeout(3000),
      ))
        chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    };
    assert.equal(await fetchBytes(response('abc', '"v1"')), 'abc');
    assert.equal(await fetchBytes(response('xyz', '"v2"')), 'xyz');
    assert.equal(manager.retainedBytes, 0);
  } finally {
    a.close();
    b.close();
    await manager.close();
  }
});

test('a cached prefix cannot be joined to a changed, ignored or incomplete suffix', async () => {
  const manager = new AV1();
  const source = { start: 'movie', sourceKey: 'part', provider: {}, subtitleWindow: true };
  const reply = (from, last, bytes, etag = '"v1"') =>
    new Response(bytes, {
      status: 206,
      headers: {
        ETag: etag,
        'Content-Range': 'bytes ' + from + '-' + last + '/5',
        'Content-Length': String(last - from + 1),
      },
    });
  try {
    for (const suffix of [reply(2, 4, 'abc', '"v2"'), new Response('abcde'), reply(2, 4, 'ab')]) {
      const reads = manager.readCache.window();
      const resume = async range => {
        assert.equal(range, 'bytes=2-4');
        return suffix;
      };
      const read = (range, response) =>
        Array.fromAsync(reads.read(source, range, response, resume, AbortSignal.timeout(3000)));
      try {
        await read('bytes=0-1', reply(0, 1, 'ab'));
        await assert.rejects(read('bytes=0-', reply(0, 4, 'abcde')), /changed|Incomplete/);
      } finally {
        reads.close();
      }
    }
  } finally {
    await manager.close();
  }
});

test('a cached conversion stops if the active authority changes before a held write', async () => {
  const manager = new AV1(),
    reads = manager.readCache.window();
  let source = {
    sourceKey: 'key',
    start: 'part',
    principal: 'a',
    subtitleWindow: true,
    provider: {
      request: async () =>
        new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-2/3', 'Content-Length': '3' } }),
    },
  };
  try {
    await manager.input(
      () => source,
      AbortSignal.timeout(3000),
      async (url, state) => {
        const get = async () => (await fetch(url, { headers: { Range: 'bytes=0-' } })).text();
        assert.equal(await get(), 'abc');
        source.subtitleWindow = false;
        await assert.rejects(get());
        assert.equal(state.upstreamFailed, true);
      },
      {
        wait: async () => {
          if (!source.subtitleWindow) source = { ...source, principal: 'b' };
        },
      },
      reads,
    );
  } finally {
    reads.close();
    await manager.close();
  }
});

test('a costly muxed seek primes the copied sound across windows without shifting the subtitle clock', async t => {
  const runs = fakeRuns({ copyLead: 0, duration: 60 });
  const info = {
    format: { bit_rate: 40000000, start_time: '0' },
    streams: [
      { ...TEXT_INFO.streams[0], r_frame_rate: '30/1' },
      { index: 1, codec_type: 'audio', codec_name: 'ac3', sample_rate: '48000' },
      TEXT_INFO.streams[3],
    ],
  };
  const audio = [];
  const manager = manage(
    { transcoding: { encoder: 'nvenc' } },
    fakeTools(info, { audio: args => audio.push(args) }),
    runs,
  );
  t.mock.method(manager, 'burnInput', async (_source, _url, start) => ({ file: 'cues.ass', offset: start }));
  const lease = manager.acquire({ ...TEXT_SOURCE, audioIndex: 1 }, '1080p8');
  try {
    await manager.sourceInfo(lease.group, lease.group.source, AbortSignal.timeout(3000));
    lease.group.probed = { seconds: 0.1, slowest: 0.05 };
    for (let i = 1; i <= 6; i++) await manager.chunk(lease, i, AbortSignal.timeout(3000));
    assert.equal(runs.started.length, 2);
    for (const [i, start] of [6, 36].entries()) {
      const args = runs.started[i];
      assert.equal(args[args.indexOf('-ss') + 1], String(start - 1));
      assert.equal(args[args.indexOf('-output_ts_offset') + 1], String(start - 1));
      assert.ok(graph(args).startsWith('[0:v:0]trim=start=1,setpts=PTS-STARTPTS,'));
      assert.ok(graph(args).includes('setpts=PTS+' + start + '/TB,subtitles='));
    }
    assert.ok(audio.length >= 6 && audio.every(args => args.includes('pipe:0')));
    assert.equal(runs.started[0][runs.started[0].lastIndexOf('-t') + 1], '32', 'copy includes the lead and tail');
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('audio pre-roll is selective and a late copy still reads the source for the first chunk', async () => {
  for (const [options, seek, reread] of [
    [{}, 5, false],
    [{ codec: 'eac3' }, 5, false],
    [{ late: true }, 5, true],
    [{ fast: true }, 6, true],
    [{ split: true }, 6, true],
    [{ origin: '0.125' }, 6, true],
    [{ bitrate: 8000000 }, 6, true],
    [{ codec: 'dts' }, 6, true],
    [{ rate: 44100 }, 6, true],
  ]) {
    const runs = fakeRuns({ copyLead: options.late ? -1 : 0, duration: 12 });
    const info = {
      format: { bit_rate: options.bitrate ?? 40000000, start_time: options.origin ?? '0' },
      streams: [
        { ...TEXT_INFO.streams[0], r_frame_rate: '30/1' },
        { index: 1, codec_type: 'audio', codec_name: options.codec || 'aac', sample_rate: options.rate || 48000 },
      ],
    };
    const audio = [];
    const manager = manage(
      { transcoding: { encoder: 'qsv' } },
      fakeTools(info, { audio: args => audio.push(args) }),
      runs,
    );
    const source = { id: 'film', start: 'picture', sourceKey: 'film', duration: 12, audioIndex: 1 };
    if (options.split) source.audioSourceStart = 'sound';
    const lease = manager.acquire(source, '1080p8');
    lease.group.info = info;
    lease.group.probed = { seconds: 0.1, slowest: options.fast ? 0.002 : 0.05 };
    try {
      await manager.chunk(lease, 1, AbortSignal.timeout(3000));
      const [args] = runs.started;
      assert.equal(args[args.indexOf('-ss') + 1], String(seek), JSON.stringify(options));
      assert.equal(
        audio.some(args => !args.includes('pipe:0')),
        reread,
        JSON.stringify(options),
      );
    } finally {
      manager.release(lease);
      await manager.close();
    }
  }
});

test('NVENC refuses a shared picture when the provider ignored the subtitle range', async () => {
  const runs = fakeRuns({ duration: 6 }),
    tools = fakeTools(TEXT_INFO);
  const manager = manage(
    { transcoding: { encoder: 'nvenc' } },
    async (binary, args, ...rest) => {
      if (!args.includes('-show_packets')) return tools(binary, args, ...rest);
      const response = await fetch(args.at(-1), { headers: { Range: 'bytes=32-' } });
      await response.arrayBuffer();
      // A demuxer can still return prior packets on a failed seek. This isn't proof of silence.
      return Buffer.from('packet|0|0.000000|1200\nstream|0|hevc|video\nstream|3|ass|subtitle\n');
    },
    runs,
  );
  const provider = { request: async () => new Response('entire file', { status: 200 }) };
  const source = { ...TEXT_SOURCE, duration: 6, provider };
  const leases = ['720p4', '1080p8'].map(quality => manager.acquire(source, quality));
  try {
    assert.throws(
      () => manager.acquire(source, '720p2', true),
      error => error.conversionCapacity,
    );
    await Promise.all(
      leases.map(lease =>
        assert.rejects(manager.chunk(lease, 0, AbortSignal.timeout(3000)), /before the window was verified/),
      ),
    );
    assert.equal(runs.started.length, 0, 'an unverified empty window must never produce clean video');
  } finally {
    for (const lease of leases) manager.release(lease);
    await manager.close();
  }
});

test('a shared burn retries the same chunk with the surviving lease when a cached read loses its owner', async t => {
  const runs = fakeRuns({ duration: 6 });
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), runs);
  const stop = new AbortController(),
    seen = [],
    requests = [];
  const provider = {
    async request(start) {
      requests.push(start);
      if (requests.length === 2) {
        // The first read filled the window. Its owner leaves during reauthorization.
        stop.abort();
        manager.release(first);
      }
      return new Response(start, { status: 206, headers: { 'Content-Range': 'bytes 0-2/3', 'Content-Length': '3' } });
    },
  };
  t.mock.method(manager, 'burnInput', async (_source, url) => {
    for (let i = 0; i < 2; i++) {
      const response = await fetch(url, { headers: { Range: 'bytes=0-' } });
      seen.push(await response.text());
    }
    return { file: 'cues.ass', offset: 0 };
  });
  const lease = (start, quality) =>
    manager.acquire({ ...TEXT_SOURCE, duration: 6, provider, principal: start, start }, quality);
  const first = lease('old', '1080p8'),
    second = lease('new', '720p4');
  first.group.slowReads = true;
  try {
    const left = assert.rejects(manager.chunk(first, 0, stop.signal), /disconnected/);
    const kept = await manager.chunk(second, 0, AbortSignal.timeout(3000));
    await left;
    assert.ok(kept.video.length);
    assert.deepEqual(requests, ['old', 'old', 'new', 'new']);
    assert.deepEqual(seen, ['old', 'new', 'new']);
    assert.equal(runs.started.length, 1);
    assert.match(graph(runs.started[0]), /subtitles=/);
  } finally {
    manager.release(first);
    manager.release(second);
    await manager.close();
  }
});

test('a late burn request during extraction gets its own picture and the remaining viewer keeps the run', async t => {
  const runs = fakeRuns({ duration: 6 });
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), runs);
  manager.timing.gather = 0;
  const pending = Promise.withResolvers(),
    entered = Promise.withResolvers();
  t.mock.method(manager, 'burnInput', async (source, url) => {
    if (source.principal === 'first') {
      entered.resolve(url);
      await pending.promise;
    }
    return { file: 'cues.ass', offset: 0 };
  });
  const lease = (principal, quality) => manager.acquire({ ...TEXT_SOURCE, duration: 6, principal }, quality);
  const a = lease('first', '1080p8'),
    b = lease('second', '720p4'),
    c = lease('late', '720p2');
  const stop = new AbortController(),
    signal = AbortSignal.timeout(3000);
  try {
    const left = assert.rejects(manager.chunk(a, 0, stop.signal), /disconnected/);
    const kept = manager.chunk(b, 0, signal);
    const url = await entered.promise;
    stop.abort();
    manager.release(a);
    await left;
    assert.equal(manager.inputs.get(new URL(url).pathname).source().principal, 'second');
    const late = await manager.chunk(c, 0, signal);
    pending.resolve();
    assert.ok(late.video.length && (await kept).video.length);
    assert.equal(runs.started.length, 2);
    assert.ok(runs.started.every(args => graph(args).includes('subtitles=')));
  } finally {
    pending.resolve();
    for (const item of [a, b, c]) manager.release(item);
    await manager.close();
  }
});

test('a quality added while its siblings convert restarts the run with it; one that leaves is dropped', async () => {
  const runs = fakeRuns({ duration: 300 });
  const manager = manage({}, fakeTools(SHARED), runs);
  const source = { id: '1', partId: '5', principal: 'alice', duration: 300, start: 'http://fixture' };
  const a = manager.acquire(source, '1080p8'),
    b = manager.acquire(source, '720p4'),
    signal = new AbortController().signal;
  let c;
  try {
    await Promise.all([manager.chunk(a, 0, signal), manager.chunk(b, 0, signal)]);
    assert.equal(runs.started.length, 1);
    c = manager.acquire(source, '720p2');
    assert.ok((await manager.chunk(c, 0, signal)).video.length);
    assert.equal(runs.started.length, 2);
    await tick();
    assert.equal(runs.aborted[0], true, 'the old process stops');
    assert.equal(graph(runs.started[1]).match(/split=(\d)/)?.[1], '3', 'the new process converts all three');
    manager.release(b);
    const later = await Promise.all([manager.chunk(a, 12, signal), manager.chunk(c, 12, signal)]);
    assert.ok(later.every(bytes => bytes.video.length));
    assert.equal(runs.started.length, 2, 'a quality leaving costs no restart');
  } finally {
    for (const lease of [a, b, c]) if (lease) manager.release(lease);
    await manager.close();
  }
});

test('a failed shared run converts each quality alone, and the source is not shared again', async () => {
  const warnings = [];
  const runs = fakeRuns({
    duration: 300,
    chunk: (args, n) => {
      if (!n && args.filter(arg => /^segments:/.test(arg)).length > 1)
        throw Object.assign(new PlaybackError('split unsupported'), { exitFailure: true });
    },
  });
  const manager = manage({}, fakeTools(SHARED), runs, { warn: (_, message) => warnings.push(message), info() {} });
  const source = { id: '1', partId: '5', principal: 'alice', duration: 300, start: 'http://fixture' };
  const a = manager.acquire(source, '1080p8'),
    b = manager.acquire(source, '720p4'),
    signal = new AbortController().signal;
  try {
    const [x, y] = await Promise.all([manager.chunk(a, 0, signal), manager.chunk(b, 0, signal)]);
    assert.ok(x.video.length && y.video.length, 'both qualities still play');
    assert.equal(runs.started.length, 3, 'one failed shared process, then one per quality');
    assert.equal(warnings.filter(message => /Shared conversion failed/.test(message)).length, 1);
    await Promise.all([manager.chunk(a, 30, signal), manager.chunk(b, 30, signal)]);
    assert.equal(runs.started.length, 5);
    assert.ok(
      runs.started.slice(3).every(args => args.filter(arg => /^segments:/.test(arg)).length === 1),
      'a source whose shared conversion failed is not retried shared',
    );
  } finally {
    for (const lease of [a, b]) manager.release(lease);
    await manager.close();
  }
});

test('a seek outside the converted range starts a new process there and stops the abandoned one', async () => {
  const runs = fakeRuns({ duration: 600 });
  const manager = manage({}, fakeTools(VIDEO), runs);
  const lease = manager.acquire({ id: '1', duration: 600, start: 'http://fixture' }, '720p4'),
    signal = new AbortController().signal;
  try {
    await manager.chunk(lease, 0, signal);
    await manager.chunk(lease, 2, signal);
    assert.equal(runs.started.length, 1, 'chunks ahead come from the same process');
    await manager.chunk(lease, 50, signal);
    assert.equal(runs.started.length, 2);
    assert.equal(runs.started[1][runs.started[1].indexOf('-ss') + 1], '300');
    await tick();
    assert.equal(runs.aborted[0], true);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('a run holds its source past the look-ahead, stops when held, and resumes at the next missing chunk', async () => {
  const runs = fakeRuns({ duration: 600 });
  const manager = manage({}, fakeTools(VIDEO), runs);
  manager.timing.idle = 40;
  const lease = manager.acquire({ id: '1', duration: 600, start: 'http://fixture' }, '720p4'),
    signal = new AbortController().signal;
  try {
    await manager.chunk(lease, 0, signal);
    while (!runs.aborted[0]) await tick();
    assert.equal(runs.produced[0], 11, 'the playhead chunk and a minute ahead of it, then held');
    assert.deepEqual(
      [...lease.group.chunks].filter(([, entry]) => entry.bytes).map(([index]) => index),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    assert.equal(manager.active, 0, 'a held run gives back its slot');
    await manager.chunk(lease, 11, signal);
    assert.equal(runs.started.length, 2);
    assert.equal(runs.started[1][runs.started[1].indexOf('-ss') + 1], '66');
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('look-ahead requests extend a run only to the chunk asked for, so it stays near the playhead', async () => {
  const runs = fakeRuns({ duration: 600 });
  const manager = manage({}, fakeTools(VIDEO), runs);
  const lease = manager.acquire({ id: '1', duration: 600, start: 'http://fixture' }, '720p4'),
    signal = new AbortController().signal;
  try {
    await manager.chunk(lease, 0, signal);
    // The player fetches its next minute, chunk by chunk, none of them at the playhead.
    for (let index = 1; index <= 12; index++) await manager.chunk(lease, index, signal, { urgent: false });
    await tick();
    assert.equal(runs.started.length, 1);
    assert.equal(lease.group.run.target, 12, 'the target is the furthest chunk asked for');
    assert.equal(runs.produced[0], 13, 'nothing beyond it is converted');
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('a process failing mid-run keeps its chunks and starts again where it stopped, on the same path', async () => {
  let failed = false;
  const runs = fakeRuns({
    duration: 600,
    chunk: (_, n) => {
      if (n === 3 && !failed) {
        failed = true;
        throw Object.assign(new PlaybackError('device lost'), { exitFailure: true });
      }
    },
  });
  const manager = manage({}, fakeTools(VIDEO), runs);
  const lease = manager.acquire({ id: '1', duration: 600, start: 'http://fixture' }, '720p4'),
    signal = new AbortController().signal;
  try {
    await manager.chunk(lease, 0, signal);
    assert.ok((await manager.chunk(lease, 3, signal)).video.length);
    assert.equal(runs.started.length, 2);
    assert.equal(runs.started[1][runs.started[1].indexOf('-ss') + 1], '18');
    assert.equal(lease.group.decodeLevel || 0, 0, 'a failure after progress is not a reason to step down');
    for (const index of [0, 1, 2]) assert.ok(lease.group.chunks.get(index).bytes, 'finished chunks stay');
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('a run gives its slot to waiting work at a chunk boundary', async () => {
  let hold;
  const held = new Promise(resolve => (hold = resolve));
  const runs = fakeRuns({
    duration: 600,
    chunk: (args, n) => (args.includes('http://one') && n === 1 ? held : undefined),
  });
  const manager = manage({ transcoding: { maxJobs: 1 } }, fakeTools(VIDEO), runs);
  manager.input = async (source, _signal, action) =>
    action(typeof source === 'function' ? 'http://' + source().id : 'http://' + source.id);
  const one = manager.acquire({ id: 'one', duration: 600, start: 'x' }, '720p4'),
    two = manager.acquire({ id: 'two', duration: 600, start: 'x' }, '720p4'),
    signal = new AbortController().signal;
  try {
    await manager.chunk(one, 0, signal);
    const other = manager.chunk(two, 0, signal);
    await tick();
    assert.equal(runs.started.length, 1, 'the other source waits for the only slot');
    hold();
    assert.ok((await other).video.length, 'the first run yields after its chunk');
    assert.ok(one.group.chunks.get(1)?.bytes, 'the chunk in progress was finished first');
    assert.equal(one.group.chunks.has(2), false);
    assert.ok((await manager.chunk(one, 2, signal)).video.length, 'and its viewers get their turn back');
  } finally {
    manager.release(one);
    manager.release(two);
    await manager.close();
  }
});

test('run returns every WebM output of one process in pipe order', async () => {
  // Node stands in for FFmpeg: it writes each output file it is given, sized by position.
  const script =
    "const fs=require('fs'),h=Buffer.from([0x1a,0x45,0xdf,0xa3,0x1f,0x43,0xb6,0x75]);process.argv.slice(1).filter(a=>a.endsWith('.webm')).forEach((f,i)=>{const b=Buffer.alloc(100+i);h.copy(b);fs.writeFileSync(f,b)})";
  const outputs = await run(
    process.execPath,
    ['-e', script, 'webm', 'pipe:1', 'pipe:3', 'pipe:4', 'pipe:5'],
    undefined,
  );
  assert.deepEqual(
    outputs.map(bytes => bytes.length),
    [100, 101, 102, 103],
  );
  const pair = await run(process.execPath, ['-e', script, 'webm', 'pipe:1', 'pipe:3'], undefined);
  assert.deepEqual([pair.video.length, pair.audio.length], [100, 101]);
});

test('six shared qualities with real chunk sizes fit memory: the run waits rather than evicting unread chunks', async () => {
  const MB = 1024 * 1024,
    sizes = { 20000: 11 * MB, 12000: 7 * MB, 8000: 4.5 * MB, 4000: 2.3 * MB, 2000: 1.3 * MB };
  const runs = fakeRuns({
    duration: 600,
    chunk: args => args.filter((_, i) => args[i - 1] === '-b:v').map(rate => sizes[parseInt(rate)] || 4.5 * MB),
  });
  const manager = manage(
    {},
    fakeTools({
      streams: [
        { index: 0, codec_type: 'video', width: 3840, height: 2160 },
        { index: 1, codec_type: 'audio' },
      ],
      format: { bit_rate: '8000000' },
    }),
    runs,
  );
  // An 8 Mbps source: converted Original is its own sixth output, not the 20 Mbps one.
  const source = { id: '1', partId: '5', principal: 'p', duration: 600, start: 'x', sourceBitrate: 8000 };
  const leases = ['direct', '1080p20', '1080p12', '1080p8', '720p4', '720p2'].map(q => manager.acquire(source, q));
  const signal = new AbortController().signal;
  try {
    assert.equal(new Set(leases.map(lease => lease.group)).size, 6);
    await Promise.all(leases.map(lease => manager.chunk(lease, 0, signal)));
    assert.equal(runs.started.length, 1, 'six qualities fit one shared process');
    assert.equal(graph(runs.started[0]).match(/split=(\d)/)[1], '6');
    await tick();
    assert.ok(manager.retainedBytes + manager.pendingBytes <= manager.maxBytes);
    for (const lease of leases) {
      await manager.chunk(lease, 1, signal);
      await manager.chunk(lease, 2, signal);
    }
    assert.equal(runs.started.length, 1, 'every quality reads its chunks from the one process');
    assert.ok(
      leases.every(lease => [...lease.group.chunks.values()].every(entry => !entry.error)),
      'a full cache holds the run instead of failing chunks',
    );
  } finally {
    for (const lease of leases) manager.release(lease);
    await tick();
    assert.equal(manager.pendingBytes, 0);
    await manager.close();
  }
});

test('converted Original shares the top quality output only when the source reaches its bitrate', () => {
  const manager = new AV1({ ffmpegPath: 'fixture' });
  const source = { id: '1', partId: '5', principal: 'p', duration: 60, start: 'x' };
  try {
    const remux = { ...source, sourceBitrate: 68000 },
      top = manager.acquire(remux, '1080p20'),
      original = manager.acquire(remux, 'direct');
    assert.equal(original.group, top.group, 'a 68 Mbps source converts Original to exactly 1080p20');
    const light = { ...source, id: '2', sourceBitrate: 8000 },
      lightTop = manager.acquire(light, '1080p20'),
      lightOriginal = manager.acquire(light, 'direct');
    assert.notEqual(lightOriginal.group, lightTop.group, 'an 8 Mbps Original keeps its own lower bitrate');
    const unknown = manager.acquire({ ...source, id: '3' }, 'direct');
    assert.equal(unknown.group.quality, 'direct');
    for (const lease of [top, original, lightTop, lightOriginal, unknown]) manager.release(lease);
  } finally {
    manager.close();
  }
});

test('segments hands over each finished segment in order and only a real end finishes the last', async () => {
  // Node stands in for FFmpeg: it opens each output's segments in turn, as the muxer does.
  const script = `const fs=require('fs'),h=Buffer.from([0x1a,0x45,0xdf,0xa3,0x1f,0x43,0xb6,0x75]);const [count,code]=process.argv.slice(-2).map(Number);
    const files=process.argv.slice(1,-2);let n=0;
    const step=()=>{if(n===count)process.exit(code);for(const f of files){const b=Buffer.alloc(100+n);h.copy(b);fs.writeFileSync(f.replace('%d',n),b);}n++;setTimeout(step,60)};step();`;
  const collect = async (count, code, ended = () => true) => {
    const seen = [];
    const done = segments(
      process.execPath,
      ['-e', script, 'segments:0', 'segments:1', String(count), String(code)],
      undefined,
      {
        onSegment: (output, n, bytes) => seen.push([output, n, bytes.length]),
        ended,
        poll: 10,
      },
    );
    return { seen, done };
  };
  let { seen, done } = await collect(3, 0);
  await done;
  assert.deepEqual(
    seen.filter(([output]) => output === 0),
    [
      [0, 0, 100],
      [0, 1, 101],
      [0, 2, 102],
    ],
  );
  assert.equal(seen.length, 6);
  ({ seen, done } = await collect(3, 1));
  await assert.rejects(done, error => error.exitFailure === true);
  assert.deepEqual(
    seen.filter(([output]) => output === 1).map(([, n]) => n),
    [0, 1],
    'a failed process keeps its finished segments, not the one it was writing',
  );
  ({ seen, done } = await collect(2, 0, () => false));
  await assert.rejects(done, /stopped before its end/);
  assert.deepEqual(
    seen.map(([, n]) => n),
    [0, 0],
  );
});

test('a watcher failure falls back to polling and oversized output is refused', async t => {
  const fs = require('node:fs');
  const watch = fs.watch;
  let observed = false;
  t.mock.method(fs, 'watch', (...args) => {
    const watcher = watch(...args);
    queueMicrotask(() => {
      observed = true;
      watcher.emit('error', new Error('directory unavailable'));
    });
    return watcher;
  });
  const script = "require('fs').writeFileSync(process.argv[1].replace('%d','0'),Buffer.alloc(4096))";
  await assert.rejects(
    segments(process.execPath, ['-e', script, 'segments:0'], undefined, {
      maxSegment: 128,
      onSegment() {
        assert.fail();
      },
    }),
    /supported limit/,
  );
  assert.equal(observed, true);
});

test('segments respects cancellation during temporary directory creation', async () => {
  const controller = new AbortController();
  const pending = segments(process.execPath, ['-e', 'process.exit(0)', 'segments:0'], controller.signal, {
    onSegment() {},
  });
  controller.abort(new Error('cancelled before launch'));
  await assert.rejects(pending, /cancelled before launch/);
});

test('segments stops a process whose route quietly lost its hardware decoder', async () => {
  // FFmpeg replaces a Vulkan decoder that fails setup with the CPU and carries on, slowly.
  const started = Date.now();
  await assert.rejects(
    segments(
      process.execPath,
      [
        '-e',
        "console.error('Failed setup for format vulkan: hwaccel initialisation returned error.');setInterval(()=>{},1000)",
        'segments:0',
      ],
      undefined,
      { onSegment() {}, failOn: /Failed setup for format vulkan/, poll: 10 },
    ),
    error => error.exitFailure === true,
  );
  assert.ok(Date.now() - started < 5000);
});

test('segments hands its copied sound to every decoder, and a failed decoder does not stop it', async () => {
  // Node stands in for FFmpeg: the process writes 4 MB to stdout, more than a pipe holds,
  // one decoder counts what it reads, the other fails at once.
  const decoded = [0, 0],
    ends = [];
  await segments(
    process.execPath,
    ['-e', 'const b=Buffer.alloc(1<<20,7);for(let i=0;i<4;i++)process.stdout.write(b)', 'segments:0'],
    undefined,
    {
      onSegment() {},
      poll: 10,
      sound: {
        commands: [
          ['-e', "let n=0;process.stdin.on('data',d=>n+=d.length).on('end',()=>process.stdout.write(String(n)))"],
          ['-e', 'process.exit(1)'],
        ],
        onData: (i, bytes) => (decoded[i] += Number(bytes.toString())),
        onEnd: (i, ok) => ends.push([i, ok]),
      },
    },
  );
  assert.equal(decoded[0], 4 << 20, 'the working decoder read the whole copy');
  assert.deepEqual(ends.sort(), [
    [0, true],
    [1, false],
  ]);
});

test('run feeds its input to a WebM encode on stdin and returns only the WebM output', async () => {
  // Node stands in for FFmpeg: it copies standard input to the file that replaced pipe:1.
  const script =
    "const c=[];process.stdin.on('data',d=>c.push(d)).on('end',()=>require('fs').writeFileSync(process.argv.at(-1),Buffer.concat(c)))";
  const input = Buffer.alloc(4000, 3);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x1f, 0x43, 0xb6, 0x75]).copy(input);
  const output = await run(
    process.execPath,
    ['-e', script, '--', '-i', 'pipe:0', '-f', 'webm', 'pipe:1'],
    undefined,
    5000,
    1 << 20,
    undefined,
    {
      input,
    },
  );
  assert.deepEqual(output, input);
  // Streamed, the output is read from stdout as written, with no file.
  const streamed = await run(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout)', '--', '-i', 'pipe:0', '-f', 'webm', 'pipe:1'],
    undefined,
    5000,
    1 << 20,
    undefined,
    { input, stream: true },
  );
  assert.deepEqual(streamed, input);
});

test("a run's first chunk takes decoded sound only when the copy began early enough before it", async () => {
  // A seek copies sound from the keyframe before the seek point: usually seconds before, but
  // a keyframe right at it leaves the first chunk no sound to settle Opus on.
  for (const [copyLead, reads] of [
    [2, 0],
    [0, 1],
  ]) {
    const encodes = [];
    const manager = manage(
      {},
      fakeTools(
        {
          streams: [
            { codec_type: 'video', width: 640, height: 360 },
            { index: 1, codec_type: 'audio', codec_name: 'dts' },
          ],
        },
        { audio: args => encodes.push(args) },
      ),
      fakeRuns({ copyLead }),
    );
    const lease = manager.acquire({ id: '1', duration: 60, start: 'http://fixture' }, '720p4');
    try {
      await manager.chunk(lease, 5, new AbortController().signal);
      const read = encodes.filter(args => !args.includes('pipe:0'));
      assert.equal(read.length, reads, `copy from ${copyLead} s before the seek`);
      if (reads) assert.match(read[0][read[0].indexOf('-af') + 1], /first_pts=1430088,/);
    } finally {
      manager.release(lease);
      await manager.close();
    }
  }
});

test('the copy start is read from the first block of each track, once the head has arrived', () => {
  const { copyStarts } = require('../server/av1');
  // Segment and Cluster of unknown size, a cluster time of 29.5 s, one block per track.
  const unknown = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
  const head = Buffer.from([
    ...[0x18, 0x53, 0x80, 0x67, ...unknown],
    ...[0x15, 0x49, 0xa9, 0x66, 0x87, 0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40],
    ...[0x1f, 0x43, 0xb6, 0x75, ...unknown],
    ...[0xe7, 0x82, 0x73, 0x3c],
    ...[0xa3, 0x84, 0x81, 0x00, 0x00, 0x80],
    ...[0xa3, 0x84, 0x82, 0x00, 0x0b, 0x80],
  ]);
  assert.deepEqual(
    copyStarts(head, 2),
    new Map([
      [1, 29.5],
      [2, 29.511],
    ]),
  );
  assert.equal(copyStarts(head.subarray(0, head.length - 3), 2), undefined, 'a block still arriving');
});

test('idle timeout during memoryWait does not fail waiting chunks and resumes once memory frees', async () => {
  const runs = fakeRuns({ duration: 120, chunk: () => [6 * 1024 * 1024] });
  const manager = manage({}, fakeTools(VIDEO), runs);
  manager.maxBytes = 10.5 * 1024 * 1024;
  manager.timing = { gather: 5, idle: 25, stall: 5000 };
  const source = { id: '1', partId: '5', principal: 'p', duration: 120, start: 'http://fixture' };
  const lease = manager.acquire(source, '720p4');
  const signal = new AbortController().signal;
  try {
    // Chunk 0 encodes; chunk 1 pre-encodes (6MB, !fetched ahead of lastIndex = 0) and evicts chunk 0.
    const c0 = await manager.chunk(lease, 0, signal);
    assert.ok(c0.video.length);
    for (let i = 0; i < 40 && !lease.group.chunks.get(1)?.bytes; i++) await tick();
    assert.ok(lease.group.chunks.get(1)?.bytes, 'lookahead chunk 1 pre-encoded');
    // Request chunk 2 in background so lastIndex stays 0 and chunk 1 remains protected, tripping memoryWait.
    const pending2 = manager.chunk(lease, 2, signal, { urgent: true, background: true });
    // Wait longer than timing.idle (25ms) so idleTimer fires while memoryWait is closed.
    await new Promise(resolve => setTimeout(resolve, 60));
    // Now viewer consumes chunk 1 -> wakeMemoryWaiters() fires without waiting for any polling timer.
    await manager.chunk(lease, 1, signal);
    const c2 = await pending2;
    assert.ok(c2.video.length, 'pending chunk succeeds once memory frees after idle memoryWait');
    assert.equal(lease.group.chunks.get(2)?.error, undefined);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('a shared run keeps one of the slots its qualities waited for and returns the rest', async () => {
  const runs = fakeRuns({ duration: 12 });
  const manager = manage({}, fakeTools(SHARED), runs);
  const source = { id: '1', partId: '5', principal: 'alice', duration: 12, start: 'http://fixture' };
  let held = 2;
  const slot = () => ({ conversionRelease: () => held-- });
  const a = manager.acquire(source, '1080p8', false, 'av1', slot()),
    b = manager.acquire(source, '720p4', false, 'av1', slot()),
    signal = new AbortController().signal;
  try {
    await Promise.all([a, b].map(lease => manager.chunk(lease, 1, signal)));
    assert.equal(runs.started.length, 1);
    await tick();
    assert.equal(held, 0, 'both slots are free once the run ends, though both viewers still watch');
  } finally {
    for (const lease of [a, b]) manager.release(lease);
    await manager.close();
  }
  assert.equal(held, 0, 'no slot is returned twice');
});

test('matching pictures across audio choices share one video encode and cache buffer per quality', async () => {
  const runs = fakeRuns({ duration: 12 });
  const manager = manage({}, fakeTools(SHARED), runs);
  const source = { ...TEXT_SOURCE, burn: undefined, duration: 12 };
  const a = manager.acquire({ ...source, audioIndex: 1 }, '1080p8'),
    b = manager.acquire({ ...source, audioIndex: 2 }, '1080p8'),
    c = manager.acquire({ ...source, audioIndex: 2 }, '1080p12'),
    other = manager.acquire({ ...source, audioIndex: 2, duration: 18 }, '1080p8');
  const get = (lease, k) => manager.chunk(lease, k, AbortSignal.timeout(3000));
  try {
    assert.notEqual(a.group, b.group);
    assert.notEqual(other.group.batchKey, b.group.batchKey, 'a different timeline cannot reuse the picture');
    for (const k of [0, 1]) {
      const [first, second, third] = await Promise.all([get(a, k), get(b, k), get(c, k)]);
      assert.equal(first.video, second.video);
      assert.notEqual(first.audio, second.audio);
      assert.notEqual(second.video, third.video);
      assert.equal(second.audio, third.audio);
      assert.equal(await get(b, k), second);
    }
    assert.equal(runs.started.length, 1);
    const [args] = runs.started;
    assert.deepEqual(
      args.filter((_, i) => args[i - 1] === '-map'),
      ['[v0]', '[v1]', '0:1', '0:2'],
    );
    assert.equal(runs.decoders[0].length, 2);
    assert.equal(manager.pendingBytes, 0);
    assert.equal(manager.retainedBytes, 2 * (200 + 201 + 50 + 50));
    manager.release(b);
    assert.equal(manager.retainedBytes, 2 * (200 + 201 + 50 + 50), 'both buffers still have other consumers');
    manager.release(a);
    assert.equal(manager.retainedBytes, 2 * (201 + 50));
    manager.release(c);
    assert.equal(manager.retainedBytes, 0);
  } finally {
    for (const lease of [a, b, c, other]) manager.release(lease);
    await manager.close();
  }
});

test('one text picture stays reserved for the slow audio track after the first viewer leaves', async t => {
  const runs = fakeRuns({ duration: 6 });
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), runs);
  t.mock.method(manager, 'burnInput', async () => ({ file: 'cues.ass', offset: 0 }));
  const slow = Promise.withResolvers(),
    decoded = manager.decoded.bind(manager);
  t.mock.method(manager, 'decoded', async (run, memory, k, duration) => {
    const wait = memory === run.current.memory.get('0:2');
    const bytes = await decoded(run, memory, k, duration);
    if (wait) await slow.promise;
    return bytes;
  });
  const a = manager.acquire({ ...TEXT_SOURCE, duration: 6, audioIndex: 1 }, '1080p8'),
    b = manager.acquire({ ...TEXT_SOURCE, duration: 6, audioIndex: 2 }, '1080p8');
  manager.maxBytes = manager.chunkBytes(a.group) + 256 * 1024;
  const get = lease => manager.chunk(lease, 0, AbortSignal.timeout(3000));
  try {
    const ready = get(a),
      waiting = get(b),
      first = await ready;
    assert.equal(runs.started.length, 1);
    assert.equal(runs.started[0].filter(arg => arg === 'av1_nvenc').length, 1);
    assert.equal(graph(runs.started[0]).match(/subtitles=/g)?.length, 1);
    const held = manager.pendingBytes + manager.retainedBytes;
    assert.ok(manager.pendingBytes > 0 && manager.pendingBytes < 256 * 1024, 'only the second audio is outstanding');
    manager.release(a);
    assert.equal(manager.retainedBytes, 0);
    assert.equal(manager.pendingBytes, held - first.audio.length, 'the pending viewer retains the encoded picture');
    slow.resolve();
    const second = await waiting;
    assert.equal(second.video, first.video);
    assert.notEqual(second.audio, first.audio);
    assert.equal(manager.pendingBytes, 0);
    assert.equal(manager.retainedBytes, second.video.length + second.audio.length);
  } finally {
    slow.resolve();
    for (const lease of [a, b]) manager.release(lease);
    await manager.close();
  }
});

test('a missing or failed audio selection cannot take down another audio choice sharing the picture', async () => {
  for (const audioIndex of [2, 9]) {
    const runs = fakeRuns({ duration: 6, decoded: () => false });
    const manager = manage(
      {},
      fakeTools(SHARED, {
        audio(args) {
          if (args.includes('0:2')) throw new PlaybackError('Audio encode failed');
        },
      }),
      runs,
    );
    const source = { ...TEXT_SOURCE, burn: undefined, duration: 6 };
    const bad = manager.acquire({ ...source, audioIndex }, '1080p8'),
      good = manager.acquire({ ...source, audioIndex: 1 }, '1080p8');
    const get = lease => manager.chunk(lease, 0, AbortSignal.timeout(3000));
    try {
      const [, chunk] = await Promise.all([
        assert.rejects(get(bad), audioIndex === 2 ? /Audio encode failed/ : /selected audio track/),
        get(good),
      ]);
      assert.equal(await get(good), chunk);
      assert.ok(chunk.video.length && chunk.audio.length);
      assert.equal(manager.pendingBytes, 0);
      assert.equal(manager.retainedBytes, chunk.video.length + chunk.audio.length);
      assert.equal(runs.started.length, 1);
      assert.equal(runs.started[0].filter(arg => /^segments:/.test(arg)).length, 1);
    } finally {
      for (const lease of [bad, good]) manager.release(lease);
      await manager.close();
    }
  }
});

test('cancelling the first audio group leaves its sibling with one reserved picture and a live encode', async () => {
  const entered = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const runs = fakeRuns({
    duration: 6,
    chunk: () => {
      entered.resolve();
      return finish.promise;
    },
  });
  const manager = manage({}, fakeTools(SHARED), runs);
  const source = { ...TEXT_SOURCE, shareKey: undefined, principal: 'alice', duration: 6, burn: undefined };
  const a = manager.acquire({ ...source, audioIndex: 1 }, '720p4'),
    b = manager.acquire({ ...source, audioIndex: 2 }, '720p4'),
    other = manager.acquire({ ...source, sourceKey: 'replacement', audioIndex: 2 }, '720p4');
  const cancelled = new AbortController();
  try {
    assert.notEqual(b.group.batchKey, other.group.batchKey, 'an unshared principal still requires the same file');
    const left = assert.rejects(manager.chunk(a, 0, cancelled.signal), /disconnected/),
      kept = manager.chunk(b, 0, AbortSignal.timeout(3000));
    await entered.promise;
    const before = manager.pendingBytes;
    cancelled.abort();
    manager.release(a);
    await left;
    assert.ok(before > manager.pendingBytes);
    assert.equal(manager.pendingBytes, manager.chunkBytes(b.group));
    finish.resolve();
    const bytes = await kept;
    assert.equal(runs.started.length, 1);
    assert.ok(!runs.aborted[0]);
    assert.equal(manager.retainedBytes, bytes.video.length + bytes.audio.length);
    assert.equal(manager.pendingBytes, 0);
  } finally {
    finish.resolve();
    for (const lease of [a, b, other]) manager.release(lease);
    await manager.close();
  }
});

test('a fast seek with two distinct sound choices primes both copies in one video read', async () => {
  const runs = fakeRuns({ copyLead: 0, duration: 12 });
  const info = {
    format: { bit_rate: 40000000, start_time: '0' },
    streams: [
      { ...TEXT_INFO.streams[0], r_frame_rate: '30/1' },
      ...[1, 2].map(index => ({ index, codec_type: 'audio', codec_name: 'ac3', sample_rate: '48000' })),
    ],
  };
  const audio = [];
  const manager = manage(
    { transcoding: { encoder: 'nvenc' } },
    fakeTools(info, { audio: args => audio.push(args) }),
    runs,
  );
  const leases = [1, 2].map(audioIndex =>
    manager.acquire({ ...TEXT_SOURCE, burn: undefined, duration: 12, audioIndex }, '1080p8'),
  );
  try {
    await Promise.all(leases.map(lease => manager.chunk(lease, 1, AbortSignal.timeout(3000))));
    assert.equal(runs.started.length, 1);
    const [args] = runs.started;
    assert.equal(args[args.indexOf('-ss') + 1], '5');
    assert.equal(audio.length, 2);
    assert.ok(audio.every(a => a.includes('pipe:0')));
  } finally {
    for (const lease of leases) manager.release(lease);
    await manager.close();
  }
});

test('a second viewer crossing the ASS window boundary cannot cancel the last pending sound', async t => {
  const runs = fakeRuns(),
    info = { ...TEXT_INFO, format: { bit_rate: 40000000, start_time: '0' } };
  const entered = Promise.withResolvers(),
    finish = Promise.withResolvers();
  let calls = 0;
  const manager = manage(
    { transcoding: { encoder: 'nvenc' } },
    fakeTools(info, {
      audio: async () => {
        if (!calls++) {
          entered.resolve();
          await finish.promise;
        }
      },
    }),
    runs,
  );
  manager.processGate = new (require('../server/transcoding-policy').ProcessGate)(6);
  t.mock.method(require('../server/subtitle-resources'), 'burnText', async () => Buffer.alloc(0));
  const src = { ...TEXT_SOURCE, provider: {}, audioIndex: 1 };
  const first = manager.acquire(src, '1080p8'),
    other = manager.acquire({ ...src }, '1080p8');
  first.group.slowReads = true;
  const signal = AbortSignal.timeout(4000);
  try {
    const a = manager.chunk(first, 0, signal);
    await entered.promise;
    assert.equal(first.group.run.next, 1);
    const b = manager.chunk(other, 1, signal);
    finish.resolve();
    for (const chunk of await Promise.all([a, b])) assert.ok(chunk.video.length && chunk.audio.length);
    assert.equal(runs.started.length, 2);
  } finally {
    finish.resolve();
    manager.release(first);
    manager.release(other);
    await manager.close();
  }
});

// Use the real bridge and range identity checks. Rendered segment sizes
// distinguish provisional output from a replacement on the same GPU.
function predictedSeek(t, { miss, changed = false, replace } = {}) {
  const { ProcessGate } = require('../server/transcoding-policy');
  const { waitFor } = require('../server/operation');
  const header = require('../scripts/lib/subtitle-fixtures').ass().toString().split('Dialogue:')[0];
  const crossing = 'Dialogue: 0,0:00:16.50,0:00:37.00,Default,,0,0,0,,Across both cuts\n';
  const later = 'Dialogue: 1,0:00:37.00,0:00:40.00,Default,,0,0,0,,Late\n';
  const rendered = [Promise.withResolvers(), Promise.withResolvers()];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const runs = fakeRuns({
    chunk(_args, n) {
      rendered[n]?.resolve();
      return [runs.started.length === 1 ? 210 + n : 310 + n];
    },
  });
  const manager = manage(
    { transcoding: { encoder: 'nvenc' } },
    fakeTools({ ...TEXT_INFO, format: { start_time: '0', bit_rate: 40000000 } }),
    runs,
  );
  manager.processGate = new ProcessGate(8);
  let requests = 0;
  const provider = {
    request: async () => {
      const replaced = replace && requests++ > 0;
      if (replaced) await replace;
      return new Response(Buffer.from('data'), {
        status: 206,
        headers: {
          'content-range': 'bytes 0-3/100000',
          'content-length': '4',
          etag: replaced ? '"new"' : '"original"',
        },
      });
    },
  };
  const source = {
    ...TEXT_SOURCE,
    provider,
    principal: 'user',
    sourceStart: TEXT_SOURCE.start,
    fileSize: 100000,
    audioIndex: 1,
    lifecycleAbort: new AbortController(),
    subtitleAbort: new AbortController(),
  };
  const lease = manager.acquire(source, '1080p8');
  lease.group.slowReads = true;
  const checks = [];
  const predictions = t.mock.method(manager.assInventory, 'predict', async () => ({
    data: Buffer.from(header + (miss === 0 ? '' : crossing) + (miss === 1 ? '' : later)),
    file: { size: 100000, etag: changed ? '"another"' : '"original"', modified: null },
  }));
  t.mock.method(
    require('../server/subtitle-resources'),
    'burnText',
    async (_m, url, index, origin, start, span, lookback, signal) => {
      checks.push([start, span, lookback]);
      const res = await fetch(url, { headers: { Range: 'bytes=0-3' }, signal });
      assert.equal(await res.text(), 'data');
      await waitFor(gates[start === 30 ? 0 : 1].promise, signal);
      return Buffer.from(header + (start === 30 ? crossing : later));
    },
  );
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    manager.release(lease);
    await manager.close();
  });
  const signal = AbortSignal.timeout(4000);
  return {
    manager,
    source,
    lease,
    checks,
    predictions,
    runs,
    gates,
    rendered: n => waitFor(rendered[n].promise, signal),
    get: k => manager.chunk(lease, k, signal),
  };
}

test('cold ASS keeps each predicted picture private until its own verification passes', async t => {
  const { lease, runs, gates, checks, rendered, get } = predictedSeek(t);
  const first = get(5);
  await rendered(0);
  assert.equal(lease.group.chunks.get(5).bytes, undefined);
  const joined = get(5);
  const next = get(6);
  gates[0].resolve();
  const picture = await first;
  assert.equal(picture.video.length, 210);
  assert.equal((await joined).video, picture.video);
  await rendered(1);
  assert.equal(lease.group.chunks.get(6).bytes, undefined);
  gates[1].resolve();
  assert.equal((await next).video.length, 211);
  assert.deepEqual(checks, [
    [30, 6, 15],
    [36, 6, 0],
  ]);
  assert.equal(runs.started.length, 1);
});

for (const [title, options] of [
  ['first cue', { miss: 0 }],
  ['last cue', { miss: 1 }],
  ['source revision', { changed: true }],
]) {
  test('cold ASS retries the first unverified chunk on the same GPU after a mismatched ' + title, async t => {
    const { lease, runs, gates, rendered, get, predictions } = predictedSeek(t, options);
    const first = get(5);
    await rendered(0);
    const next = get(6);
    gates[0].resolve();
    gates[1].resolve();
    const [a, b] = await Promise.all([first, next]);
    assert.equal(a.video.length, options.miss === 1 ? 210 : 310);
    assert.equal(b.video.length, options.miss === 1 ? 310 : 311);
    assert.equal((await get(5)).video, a.video);
    assert.equal((await get(6)).video, b.video);
    assert.equal(predictions.mock.callCount(), 1);
    assert.equal(runs.started.length, 2);
    assert(runs.started.every(args => args.includes('av1_nvenc')));
    assert.equal(lease.group.decodeLevel, 0);
  });
}

test('a new revision during the second cold ASS check invalidates the earlier cue window', async t => {
  const replacement = Promise.withResolvers();
  const { runs, gates, checks, rendered, get } = predictedSeek(t, { replace: replacement.promise });
  const first = get(5);
  await rendered(0);
  const second = get(6);
  gates[0].resolve();
  try {
    assert.equal((await first).video.length, 210);
  } finally {
    replacement.resolve();
    gates[1].resolve();
  }
  assert.equal((await second).video.length, 310);
  assert.equal((await get(5)).video.length, 210);
  assert.equal(runs.started.length, 2);
  // A successful retry may already be preparing the next window.
  const secondChecks = checks.filter(([start]) => start === 36);
  assert.deepEqual(secondChecks[0], [36, 6, 0]);
  assert.deepEqual(secondChecks.at(-1), [36, 6, 15]);
});

test('a cold ASS verifier losing its owner reopens the same chunk for a surviving viewer', async t => {
  const { lease, source, rendered, gates, runs, manager } = predictedSeek(t);
  const survivor = manager.acquire(
    {
      ...source,
      principal: 'second',
      lifecycleAbort: new AbortController(),
      subtitleAbort: new AbortController(),
    },
    '1080p8',
  );
  assert.equal(survivor.group, lease.group);
  const stop = new AbortController();
  try {
    const left = assert.rejects(manager.chunk(lease, 5, stop.signal), /disconnected/);
    await rendered(0);
    const kept = manager.chunk(survivor, 5, AbortSignal.timeout(4000));
    stop.abort();
    manager.release(lease);
    source.lifecycleAbort.abort();
    gates[0].resolve();
    gates[1].resolve();
    await left;
    assert.equal((await kept).video.length, 310);
    assert.equal(runs.started.length, 2);
    assert.equal(lease.group.decodeLevel, 0);
  } finally {
    manager.release(survivor);
  }
});

test('revoking subtitle access while a predicted picture waits releases no speculative video', async t => {
  const { lease, source, rendered, get, manager } = predictedSeek(t);
  const first = get(5);
  await rendered(0);
  source.subtitleAbort.abort();
  await assert.rejects(first);
  assert.equal(lease.group.chunks.get(5)?.bytes, undefined);
  assert.equal(manager.burnWindows.bytes, 0);
});

test('slow ASS can encode the first six seconds while the next verified window is still loading', async t => {
  const runs = fakeRuns();
  const info = { ...TEXT_INFO, format: { bit_rate: 40000000, start_time: '0' } };
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(info), runs);
  const { ProcessGate } = require('../server/transcoding-policy');
  manager.processGate = new ProcessGate(6);
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers(),
    reads = [];
  const signal = AbortSignal.timeout(4000);
  t.mock.method(
    require('../server/subtitle-resources'),
    'burnText',
    async (_av1, _url, _track, _origin, start, span, lookback) => {
      reads.push([start, span, lookback]);
      if (start === 24) {
        ready.resolve();
        await release.promise;
      }
      return Buffer.alloc(0);
    },
  );
  const lease = manager.acquire({ ...TEXT_SOURCE, provider: {}, audioIndex: 1 }, '1080p8');
  lease.group.slowReads = true;
  try {
    const first = manager.chunk(lease, 3, signal);
    const picture = await first;
    assert.ok(picture.video.length);
    assert.equal(runs.started.length, 1);
    assert.equal(runs.started[0][runs.started[0].indexOf('-t') + 1], '6');
    assert.deepEqual(reads[0], [18, 6, 15]);
    assert.equal(reads[1][0], 24);
    assert.equal(reads[1][2], 0);
    await ready.promise;
    const next = manager.chunk(lease, 4, signal);
    release.resolve();
    assert.ok((await next).video.length);
    assert.equal(reads.filter(r => r[0] === 24).length, 1);
    assert.equal(runs.started.length, 2);
    assert.equal(Number(runs.started[1][runs.started[1].indexOf('-t') + 1]), reads[1][1]);
    assert.ok(reads[1][1] > 6);
  } finally {
    release.resolve();
    manager.release(lease);
    await manager.close();
  }
});

test('a seek abandons speculative ASS and restores full lookback on the new range', async t => {
  const runs = fakeRuns(),
    info = { ...TEXT_INFO, format: { bit_rate: 40000000, start_time: '0' } };
  const manager = manage({ transcoding: { encoder: 'qsv' } }, fakeTools(info), runs);
  const { ProcessGate } = require('../server/transcoding-policy');
  manager.processGate = new ProcessGate(6);
  const reads = [];
  let ahead;
  t.mock.method(
    require('../server/subtitle-resources'),
    'burnText',
    async (_av1, _url, _track, _origin, start, span, lookback, signal) => {
      reads.push([start, span, lookback]);
      if (start === 6) {
        ahead = signal;
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return Buffer.alloc(0);
    },
  );
  const lease = manager.acquire({ ...TEXT_SOURCE, provider: {}, audioIndex: 1 }, '1080p8');
  lease.group.slowReads = true;
  try {
    await manager.chunk(lease, 0, AbortSignal.timeout(3000));
    assert.equal(ahead.aborted, false);
    await manager.chunk(lease, 7, AbortSignal.timeout(3000));
    assert.equal(ahead.aborted, true);
    assert.deepEqual(reads.slice(2), [[42, 6, 15]]);
    assert.equal(runs.started.length, 2);
    await manager.chunk(lease, 3, AbortSignal.timeout(3000));
    assert.deepEqual(reads.slice(3), [[18, 6, 15]]);
    await manager.chunk(lease, 4, AbortSignal.timeout(3000));
    assert.equal(reads[4][0], 24);
    assert.equal(reads[4][2], 0);
    assert.ok(reads[5][0] > 24, 'contiguous playback restarts preparation');
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('a busy converter keeps the two-chunk ASS fallback without reserving another process', async t => {
  const runs = fakeRuns(),
    info = { ...TEXT_INFO, format: { bit_rate: 40000000, start_time: '0' } };
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(info), runs);
  const { ProcessGate } = require('../server/transcoding-policy');
  manager.processGate = new ProcessGate(1);
  const reads = [];
  t.mock.method(
    require('../server/subtitle-resources'),
    'burnText',
    async (_av1, _url, _track, _origin, start, span, lookback) => {
      reads.push([start, span, lookback]);
      return Buffer.alloc(0);
    },
  );
  const lease = manager.acquire({ ...TEXT_SOURCE, provider: {}, audioIndex: 1 }, '1080p8');
  lease.group.slowReads = true;
  try {
    await manager.chunk(lease, 0, AbortSignal.timeout(3000));
    assert.deepEqual(reads, [[0, 12, 15]]);
    assert.equal(manager.burnWindows.pending, undefined);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('slow high-rate ASS reads two chunks at a time and restores lookback after a seek', async t => {
  const runs = fakeRuns();
  const info = { ...TEXT_INFO, format: { bit_rate: 12000000, start_time: '0' } };
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(info), runs);
  const reads = [];
  t.mock.method(
    require('../server/subtitle-resources'),
    'burnText',
    async (_manager, _url, _index, _origin, start, length, lead) => {
      reads.push([start, length, lead]);
      return Buffer.alloc(0);
    },
  );
  const lease = manager.acquire({ ...TEXT_SOURCE, provider: {}, audioIndex: 1 }, '1080p8');
  lease.group.slowReads = true;
  try {
    for (const k of [1, 2, 3, 4, 7, 8]) await manager.chunk(lease, k, AbortSignal.timeout(3000));
    assert.deepEqual(reads, [
      [6, 12, 15],
      [18, 12, 0],
      [42, 12, 15],
    ]);
    assert.equal(runs.started.length, 3);
  } finally {
    manager.release(lease);
    await manager.close();
  }
});

test('a slow ASS window covers every chunk that joined during the probe', async t => {
  const runs = fakeRuns();
  const info = { ...TEXT_INFO, format: { bit_rate: 40000000, start_time: '0' } };
  const manager = manage({ transcoding: { encoder: 'qsv' } }, fakeTools(info), runs);
  t.mock.method(require('../server/subtitle-resources'), 'burnText', async () => Buffer.alloc(0));
  const source = { ...TEXT_SOURCE, provider: {}, audioIndex: 1 };
  const leases = ['1080p8', '720p4'].map(quality => manager.acquire(source, quality));
  leases[0].group.slowReads = true;
  try {
    const chunks = await Promise.all(leases.map((lease, i) => manager.chunk(lease, i * 2, AbortSignal.timeout(3000))));
    assert.ok(chunks.every(chunk => chunk.video.length));
    assert.equal(runs.started.length, 1);
    const [args] = runs.started;
    assert.equal(args[args.indexOf('-t') + 1], '18');
  } finally {
    for (const lease of leases) manager.release(lease);
    await manager.close();
  }
});

test('fast, low-rate, prepared and background ASS keep the ordinary first window', async t => {
  const resources = require('../server/subtitle-resources');
  t.mock.method(resources, 'cachedBurn', source => (source.id === 'prepared' ? Buffer.alloc(0) : undefined));
  t.mock.method(resources, 'burnText', async () => Buffer.alloc(0));
  for (const id of ['fast', 'low', 'prepared', 'background']) {
    const runs = fakeRuns();
    const info = { ...TEXT_INFO, format: { bit_rate: id === 'low' ? 8000000 : 40000000, start_time: '0' } };
    const manager = manage({ transcoding: { encoder: 'qsv' } }, fakeTools(info), runs);
    const lease = manager.acquire({ ...TEXT_SOURCE, id, provider: {}, audioIndex: 1 }, '1080p8');
    lease.group.slowReads = id !== 'fast';
    try {
      await manager.chunk(lease, 0, AbortSignal.timeout(3000), { background: id === 'background' });
      const [args] = runs.started;
      assert.equal(args[args.indexOf('-t') + 1], '30', id);
    } finally {
      manager.release(lease);
      await manager.close();
    }
  }
});

test('only consecutive low-rate text runs grow and reuse their authorized cue window', async t => {
  const runs = fakeRuns({ duration: 120 });
  const manager = manage(
    { transcoding: { encoder: 'nvenc' } },
    fakeTools({ ...TEXT_INFO, format: { bit_rate: 3000000, start_time: '0' } }),
    runs,
  );
  const reads = [];
  t.mock.method(
    require('../server/subtitle-resources'),
    'burnText',
    async (_manager, _url, index, origin, start, length, lead) => {
      reads.push([index, origin, start, length, lead]);
      return Buffer.alloc(0);
    },
  );
  const lease = manager.acquire({ ...TEXT_SOURCE, provider: {}, duration: 120, audioIndex: 1 }, '1080p8');
  try {
    for (let i = 0; i < 20; i++) await manager.chunk(lease, i, AbortSignal.timeout(3000));
    assert.equal(runs.started.length, 2);
    assert.deepEqual(reads, [
      [3, 0, 0, 30, 15],
      [3, 0, 30, 90, 0],
    ]);
    const group = lease.group;
    assert.equal(manager.textEnd(group, 6, false), 11);
    group.slowReads = true;
    assert.equal(manager.textEnd(group, 6, true), 11);
    group.slowReads = false;
    const key = manager.cueKey(lease, 3, 0, 36, 30);
    const signal = AbortSignal.timeout(3000);
    await manager.cues(key, 'fixture', {}, signal);
    assert.equal(reads.length, 2);
    lease.source.principal = 'changed';
    const state = {};
    await assert.rejects(manager.cues(key, 'fixture', state, signal), /Source changed/);
    assert.ok(state.sourceChanged);
  } finally {
    manager.release(lease);
    assert.equal(manager.burnWindows.entries.size, 0);
    await manager.close();
  }
});

test('adjacent ASS windows retain overlapping layers and retry ambiguous or incompatible cuts', async () => {
  const { BurnWindows } = require('../server/burn-windows');
  const windows = new BurnWindows(() => 1024 * 1024);
  const signal = AbortSignal.timeout(3000);
  const key = { source: {}, group: {}, provider: {}, version: 1, index: 3, origin: 0, start: 0, end: 30, lookback: 15 };
  const header = '[Script Info]\r\n[Events]\r\n';
  const overlap = 'Dialogue: 2,0:00:28.00,0:00:32.00,Default,,0,0,0,,{\\i1}日本語\r\n';
  const other = overlap.replace('2,', '5,').replace('日本語', 'Autre');
  const ended = other.replace('32.00', '30.00');
  const newCue = other.replace('28.00', '30.00');
  const leads = [];
  const get = (k, data) =>
    windows.get(
      k,
      signal,
      async lead => {
        leads.push(lead);
        return Buffer.from(data);
      },
      () => true,
    );
  const next = { ...key, start: 30, end: 60 };
  await get(key, header + ended + overlap + other);
  assert.equal((await get(next, header + newCue)).toString(), header + overlap + other + newCue);
  assert.deepEqual(leads, [15, 0]);
  assert.equal((await get({ ...next, start: 36, end: 42 }, '')).toString(), header + overlap + other + newCue);
  for (const mismatch of [
    { principal: 'another' },
    { source: {} },
    { group: {} },
    { version: 2 },
    { index: 4 },
    { provider: {} },
    { origin: 1 },
  ])
    await get({ ...next, ...mismatch }, '');
  assert.deepEqual(leads.slice(2), Array(7).fill(15));
  windows.trim(1024 * 1024 + 1);
  assert.equal(windows.bytes, 0);
  for (const prior of [header + newCue, header + 'Dialogue: bad\n', '; changed\n' + header + overlap]) {
    await get(key, prior);
    await get(next, header + newCue);
    assert.deepEqual(leads.slice(-3), [15, 0, 15]);
    windows.release(key.source);
  }
  await get(key, header + overlap);
  assert.equal((await get(next, '')).toString(), header + overlap);
  windows.close();
  assert.equal(windows.bytes, 0);
});

test('subtitle lookahead waits for demand and spare capacity and cancels on release', async t => {
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), fakeRuns());
  const lease = manager.acquire({ ...TEXT_SOURCE, provider: {} }, '1080p8');
  const key = manager.cueKey(lease, 3, 0, 0, 30);
  const run = { end: 5, target: 6, priority: {} };
  const prepare = () => manager.prepareCues(run, { cueKey: key });
  const gate = (manager.processGate = { active: 1, limit: 3, waiters: [] });
  const { promise, resolve } = Promise.withResolvers();
  const call = t.mock.method(require('../server/subtitle-resources'), 'burnText', async (...args) => {
    const signal = args[7];
    resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  try {
    prepare();
    assert.equal(manager.burnWindows.pending, undefined);
    lease.group.lastIndex = 3;
    gate.active = 2;
    prepare();
    assert.equal(manager.burnWindows.pending, undefined);
    gate.active = 1;
    lease.group.slowReads = true;
    prepare();
    assert.equal(manager.burnWindows.pending, undefined);
    lease.group.slowReads = false;
    prepare();
    prepare();
    const job = manager.burnWindows.pending;
    assert.ok(job);
    const signal = await promise;
    assert.equal(call.mock.callCount(), 1);
    manager.release(lease);
    await job.done;
    assert.equal(signal.aborted, true);
    assert.equal(manager.inputs.size, 0);
    assert.equal(manager.burnWindows.pending, undefined);
  } finally {
    await manager.close();
  }
});

test('waiting for an ASS preview counts against the foreground extraction deadline', async t => {
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), fakeRuns());
  const lease = manager.acquire({ ...TEXT_SOURCE, provider: {} }, '1080p8');
  const key = manager.cueKey(lease, 3, 0, 0, 30);
  const { promise, resolve } = Promise.withResolvers();
  manager.burnWindows.prepare(key, () => promise);
  const pending = manager.burnWindows.pending;
  const request = new AbortController(),
    budget = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => budget.signal);
  const read = t.mock.method(require('../server/subtitle-resources'), 'burnText', async () => Buffer.alloc(0));
  try {
    const waiting = manager.cues(key, 'fixture', {}, request.signal);
    budget.abort();
    await assert.rejects(waiting, /extraction timed out/);
    assert.equal(pending.controller.signal.aborted, false);
    assert.equal(request.signal.aborted, false);
    assert.equal(read.mock.callCount(), 0);
  } finally {
    resolve();
    await pending.done;
    manager.release(lease);
    await manager.close();
  }
});

test('subtitle inventory combines only continuous windows of one verified revision across current leases', () => {
  const { AssInventory } = require('../server/ass-inventory');
  let now = 0;
  const cache = new AssInventory(() => now);
  const provider = {};
  const path = 'movie?secret-access-key';
  const key = (principal, shareKey, access = provider) => {
    const source = {
      start: path,
      sourceStart: path,
      sourceKey: 'secret-source-key',
      fileSize: 50000,
      principal,
      provider: access,
      shareKey,
      lifecycleAbort: new AbortController(),
      subtitleAbort: new AbortController(),
    };
    return {
      source,
      provider: access,
      group: {},
      path,
      version: source.sourceKey,
      principal,
      origin: 0,
      start: 30,
      end: 42,
      index: 3,
    };
  };
  const first = key('secret-viewer', ['secret-room', 1]);
  const other = key('viewer2', ['later', 1]);
  const standalone = key('viewer3');
  const packet = (pts_time, size) => ({
    pts_time,
    duration_time: 2,
    size,
    checksum: '0x12345678',
    text: 'secret-subtitle',
  });
  const remember = (item, lookback, events, tag = '"secret-revision"') => {
    const capture = cache.begin(item);
    capture.verified = new Map([[3, events]]);
    cache.remember(item, lookback, { file: { size: 50000, etag: tag } }, capture);
  };
  remember({ ...first, end: 36 }, 15, [packet(22, 15), packet(34, 20)]);
  remember({ ...first, start: 36.001 }, 0, [packet(40, 30)]);
  assert.equal(cache.covers(other, 15), false, 'a millisecond gap needs a demux');
  remember({ ...first, start: 36 }, 0, [packet(36, 21), packet(36, 22), packet(40, 30)]);
  first.source.lifecycleAbort.abort();
  now = 60 * 60000;
  assert.equal(cache.covers(first, 15), false);
  assert.equal(cache.covers(other, 15), true);
  assert.equal(cache.covers(standalone, 15), true);
  assert.equal(cache.covers(key('viewer3', undefined, {}), 15), false, 'same URL on a different provider');
  assert.equal(cache.covers({ ...other, start: 29 }, 15), false);
  assert.equal(cache.covers({ ...other, index: 4 }, 15), false);
  assert.deepEqual(
    cache.candidate(other, 15).packets.map(p => p.size),
    [15, 20, 21, 22, 30],
  );
  remember({ ...standalone, start: 36 }, 3, [packet(34, 20), packet(36, 21), packet(36, 22), packet(40, 30)]);
  const candidate = cache.candidate(other, 15);
  assert.deepEqual(
    candidate.packets.map(p => p.size),
    [15, 20, 21, 22, 30],
    'overlap does not duplicate cues',
  );
  assert.doesNotMatch(JSON.stringify([cache.windows, candidate.packets]), /secret-/);
  now = 120 * 60000;
  assert.equal(cache.covers(other, 15), false, 'using a window does not extend its lifetime');
  assert.equal(cache.covers({ ...other, start: 36 }, 3), true);
  remember({ ...other, end: 36 }, 15, [], '"new-revision"');
  assert.equal(cache.covers(other, 15), false, 'never combine different ETags');
  assert.equal(cache.covers({ ...other, start: 36 }, 3), false, 'the old revision was retired');
  standalone.source.subtitleAbort.abort();
  assert.equal(cache.covers({ ...standalone, end: 36 }, 15), false);
  cache.close();
  assert.equal(cache.covers({ ...other, end: 36 }, 15), false);
});

test('subtitle inventory confines weak validators to a short-lived room and bounds retained packet metadata', () => {
  const { AssInventory } = require('../server/ass-inventory');
  let now = 0;
  const cache = new AssInventory(() => now);
  const provider = {};
  const source = {
    provider,
    sourceStart: 'file',
    start: 'file',
    sourceKey: 'source',
    principal: 'viewer',
    fileSize: 50000,
    shareKey: ['room', 1],
    lifecycleAbort: new AbortController(),
  };
  const key = {
    source,
    provider,
    group: {},
    path: source.start,
    version: source.sourceKey,
    principal: source.principal,
    origin: 0,
    start: 0,
    end: 12,
    index: 3,
  };
  const standalone = { ...key, source: { ...source, shareKey: undefined } };
  const remember = (item, etag, events = []) => {
    const capture = cache.begin(item);
    capture.verified = new Map([[3, events]]);
    cache.remember(item, 0, { file: { size: 50000, etag, modified: 'Sun, 27 Dec 2026 00:00:00 GMT' } }, capture);
  };
  for (const tag of [null, 'W/"v1"', 'unquoted', '"v1", "v2"', '""']) {
    remember(standalone, tag);
    remember(key, tag);
    assert.equal(cache.covers(key, 0), true);
    assert.equal(cache.covers(standalone, 0), false);
    assert.equal(cache.covers({ ...key, source: { ...source, shareKey: ['other', 1] } }, 0), false);
    now += 5 * 60000;
    assert.equal(cache.covers(key, 0), false);
  }
  for (let i = 0; i < 270; i++) remember({ ...key, start: i, end: i + 1 }, '"stable"');
  assert.equal(cache.windows.length, 256);
  assert.equal(cache.covers({ ...key, end: 1 }, 0), false);
  for (let i = 0; i < 135; i++) {
    const events = Array.from({ length: 64 }, () => ({
      pts_time: i,
      duration_time: 1,
      size: 5,
      checksum: '0x12345678',
    }));
    remember({ ...key, start: i, end: i + 1 }, '"dense"', events);
  }
  assert.equal(
    cache.windows.reduce((n, w) => n + w.count, 0),
    8192,
  );
  assert.equal(cache.covers({ ...key, start: 134, end: 135 }, 0), true);
  assert.equal(cache.covers({ ...key, start: 133, end: 135 }, 0), false, 'respect the indexed reader packet cap');
});

test('subtitle inventory never extends its coverage or crosses source, access or response boundaries', async () => {
  const { AssInventory, observeRange } = require('../server/ass-inventory');
  const cache = new AssInventory();
  let calls = 0,
    cancelled = 0,
    revoking;
  const response = (tag = 'W/"v1"') =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      }),
      {
        status: 206,
        headers: {
          'content-type': 'video/x-matroska',
          'content-range': 'bytes 0-16383/50000',
          'content-length': '16384',
          etag: tag,
        },
      },
    );
  const provider = {
    request: async (path, options) => {
      calls++;
      assert.equal(path, 'movie');
      assert.equal(options.headers.Range, 'bytes=0-16383');
      revoking?.abort();
      return response('"v2"');
    },
  };
  const source = {
    sourceStart: 'movie',
    start: 'movie',
    sourceKey: 'film',
    provider,
    principal: 'owner',
    partId: 1,
    fileSize: 50000,
    shareKey: ['room', 1],
    lifecycleAbort: new AbortController(),
  };
  const key = {
    source,
    provider,
    group: {},
    path: source.sourceStart,
    version: 'film',
    principal: 'owner',
    origin: 0,
    start: 30,
    end: 42,
    index: 3,
  };
  const capture = cache.begin(key);
  capture.verified = new Map([[3, []]]);
  const signal = AbortSignal.timeout(2000);
  const get = (item, lookback = 15) => cache.lookup(item, lookback, signal, () => signal.throwIfAborted());
  const state = {};
  observeRange(state, 'bytes=0-16383', response());
  const mixed = { ...state };
  observeRange(mixed, 'bytes=0-16383', response('"v2"'));
  for (const bad of [mixed, { ...state, upstreamFailed: true }, { ...state, sourceChanged: true }, {}])
    cache.remember(key, 15, bad, capture);
  assert.equal(await get(key), undefined);
  cache.remember(key, 15, state, capture);
  for (const changes of [
    { index: 4 },
    { origin: 1 },
    { version: 'replacement' },
    { principal: 'other' },
    { provider: { ...provider } },
    { start: 29 },
    { end: 43 },
    { source: { ...source, shareKey: ['room', 2] } },
    { source: { ...source, partId: 2 } },
    { source: { ...source, fileSize: 50001 } },
  ]) {
    assert.equal(await get({ ...key, ...changes }), undefined);
  }
  assert.equal(calls, 0);
  // Same file identity, changed range validator. Cancel the body, demux
  // afresh, and do not keep trying a stale index on every request.
  assert.equal(await get(key), undefined);
  assert.equal(await get(key), undefined);
  assert.equal(calls, 1);
  assert.equal(cancelled, 1);
  cache.remember(key, 15, state, capture);
  revoking = new AbortController();
  await assert.rejects(
    cache.lookup(key, 15, revoking.signal, () => revoking.signal.throwIfAborted()),
    { name: 'AbortError' },
  );
  assert.equal(cancelled, 2);
  source.lifecycleAbort.abort();
  assert.equal(await get(key), undefined);
  assert.equal(calls, 2);
});

function readLease() {
  const source = {
    provider: {},
    principal: 'one',
    start: 'movie',
    sourceKey: 'movie-v1',
    lifecycleAbort: new AbortController(),
  };
  const group = { leases: new Set([{ source }]) };
  return { group, source };
}

const readReply = (data, first, last, headers = {}) =>
  new Response(data, {
    status: 206,
    headers: {
      'content-range': `bytes ${first}-${last}/10`,
      'content-length': String(last - first + 1),
      ...headers,
    },
  });

async function readSpan(reads, source, range, reply, resume = () => assert.fail('unexpected suffix')) {
  const chunks = await Array.fromAsync(reads.read(source, range, reply, resume, AbortSignal.timeout(3000)));
  return Buffer.concat(chunks).toString();
}

async function streamingPrefix(pool, version) {
  const { group, source } = readLease();
  const reads = pool.window(group, source, 0);
  const text = { ...source, subtitleWindow: true };
  const abort = new AbortController();
  let input;
  const body = new ReadableStream({
    start(controller) {
      input = controller;
      input.enqueue(Buffer.from('abcd'));
    },
  });
  const scan = reads.read(text, 'bytes=0-', readReply(body, 0, 9, version), assert.fail, abort.signal);
  assert.equal((await scan.next()).value.toString(), 'abcd');
  return { source, reads, input, scan, abort };
}

test('in-flight ASS pages extend multiple authorized ranges only as far as each requested', async () => {
  const av1 = new AV1();
  const version = { etag: '"movie-v1"' };
  const { source, reads, input, scan } = await streamingPrefix(av1.readCache, version);
  try {
    const signal = AbortSignal.timeout(3000);
    const picture = reads.read(source, 'bytes=2-', readReply('cdefghij', 2, 9, version), assert.fail, signal);
    const ahead = reads.ahead(2);
    const text = { ...source, subtitleWindow: true };
    const other = ahead.read(text, 'bytes=1-6', readReply('bcdefg', 1, 6, version), assert.fail, signal);
    assert.equal((await picture.next()).value.toString(), 'cd');
    assert.equal((await other.next()).value.toString(), 'bcd');
    const tails = Promise.all([picture.next(), other.next()]);
    input.enqueue(Buffer.from('efghij'));
    input.close();
    assert.equal((await scan.next()).value.toString(), 'efghij');
    const pieces = (await tails).map(x => x.value.toString());
    assert.deepEqual(pieces, ['efghij', 'efg']);
    for (const stream of [scan, picture, other]) assert.ok((await stream.next()).done);
    assert.equal(av1.readCache.bytes, 256 * 1024);
  } finally {
    await scan.return();
    await av1.close();
  }
});

test('in-flight sharing skips weak revisions and resumes an exact suffix on timeout or producer loss', async () => {
  const av1 = new AV1();
  const unverified = { weak: { etag: 'W/"v1"' }, missing: {}, invalid: { etag: '"v1", "v2"' } };
  try {
    for (const mode of [...Object.keys(unverified), 'timeout', 'abort', 'closed', 'trim']) {
      const version = unverified[mode] || { etag: '"v1"' };
      const { source, reads, input, scan, abort } = await streamingPrefix(av1.readCache, version);
      const suffixes = [];
      const resume = range => {
        suffixes.push(range);
        return readReply('efghij', 4, 9, version);
      };
      const signal = AbortSignal.timeout(3000);
      const picture = reads.read(source, 'bytes=2-', readReply('cdefghij', 2, 9, version), resume, signal);
      assert.equal((await picture.next()).value.toString(), 'cd');
      const pending = picture.next();
      await Promise.resolve();
      assert.equal(suffixes.length, unverified[mode] ? 1 : 0, mode);
      if (mode === 'abort') abort.abort();
      if (mode === 'closed') await scan.return();
      if (mode === 'trim') {
        av1.maxBytes = 0;
        av1.readCache.trim();
        input.enqueue(Buffer.from('efghij'));
        await scan.next();
        assert.equal(av1.readCache.bytes, 0);
      }
      assert.equal((await pending).value.toString(), 'efghij', mode);
      assert.ok((await picture.next()).done);
      assert.deepEqual(suffixes, ['bytes=4-9']);
      await scan.return();
      reads.close();
    }
  } finally {
    await av1.close();
  }
});

test('in-flight readers abandon waits without reopening after cancellation or lost authority', async () => {
  const av1 = new AV1();
  const version = { etag: '"v1"' };
  try {
    for (const mode of ['abort', 'release', 'changed']) {
      const { source, reads, scan } = await streamingPrefix(av1.readCache, version);
      const controller = new AbortController();
      const reply = readReply('cdefghij', 2, 9, version);
      const picture = reads.read(source, 'bytes=2-', reply, assert.fail, controller.signal);
      assert.equal((await picture.next()).value.toString(), 'cd');
      const failure = assert.rejects(picture.next(), mode === 'abort' ? /aborted/i : /changed/);
      if (mode === 'abort') controller.abort();
      if (mode === 'release') av1.readCache.release(source);
      if (mode === 'changed') {
        const other = readReply('xxxx', 0, 3, { etag: '"v2"' });
        assert.equal(await readSpan(reads, source, 'bytes=0-3', other), 'xxxx');
      }
      await failure;
      assert.equal(av1.readCache.bytes, mode === 'abort' ? 256 * 1024 : 0);
      await scan.return();
      reads.close();
    }
  } finally {
    await av1.close();
  }
});

test('a contiguous ASS window reuses the preceding picture tail only after a fresh range grant', async () => {
  const av1 = new AV1();
  const pool = av1.readCache;
  const { group, source } = readLease();
  try {
    const previous = pool.window(group, source, 0);
    await readSpan(previous, source, 'bytes=3-7', readReply('defgh', 3, 7));
    previous.close(2);
    const next = pool.window(group, source, 2);
    const first = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('abcd'));
      },
    });
    const resume = async range => {
      assert.equal(range, 'bytes=8-9');
      return readReply('ij', 8, 9);
    };
    const text = { ...source, subtitleWindow: true };
    assert.equal(await readSpan(next, text, 'bytes=0-', readReply(first, 0, 9), resume), 'abcdefghij');
    assert.equal(await readSpan(next, source, 'bytes=0-', new Response('denied', { status: 403 })), 'denied');
    assert.equal(pool.bytes, 0);
  } finally {
    pool.close();
    await av1.close();
  }
});

test('an uncacheable ASS lookahead leaves an active picture prefix usable unless the revision changed', async () => {
  const av1 = new AV1();
  const pool = av1.readCache;
  try {
    for (const mode of ['initial', 'suffix', 'changed']) {
      const { group, source } = readLease();
      const text = { ...source, subtitleWindow: true };
      const version = { etag: '"v1"' };
      const reads = pool.window(group, source, 0);
      await readSpan(reads, text, 'bytes=0-3', readReply('abcd', 0, 3, version));
      const ahead = reads.ahead(2);
      const head = () => readReply('abcdefghij', 0, 9, version);
      const resume = async range => {
        assert.equal(range, 'bytes=4-9');
        return readReply('efghij', 4, 9, version);
      };
      const picture = reads.read(source, 'bytes=0-', head(), resume, AbortSignal.timeout(3000));
      assert.equal((await picture.next()).value.toString(), 'abcd');
      const unverified = readReply('efghij', 4, 9, mode === 'changed' ? { etag: '"v2"' } : version);
      unverified.headers.delete('content-length');
      const scan =
        mode === 'suffix'
          ? readSpan(ahead, text, 'bytes=0-', head(), async () => unverified)
          : readSpan(ahead, text, 'bytes=4-', unverified);
      await assert.rejects(scan, mode === 'changed' ? /changed/ : /Unverified/);
      assert.ok(unverified.bodyUsed);
      if (mode === 'changed') {
        assert.equal(pool.bytes, 0);
        await assert.rejects(picture.next(), /changed/);
      } else {
        assert.equal(reads.lookup(0, 3).toString(), 'abcd');
        assert.equal(Buffer.concat(await Array.fromAsync(picture)).toString(), 'efghij');
      }
      reads.close();
    }
  } finally {
    pool.close();
    await av1.close();
  }
});

test('a foreground window can take over an in-flight ASS scan without losing prepared bytes', async () => {
  const av1 = new AV1();
  const pool = av1.readCache;
  const { group, source } = readLease();
  const text = { ...source, subtitleWindow: true };
  const version = { etag: '"v1"', 'last-modified': 'Wed, 16 Dec 2026 10:00:00 GMT' };
  try {
    const first = pool.window(group, source, 0);
    const ahead = first.ahead(2);
    await readSpan(ahead, text, 'bytes=4-6', readReply('efg', 4, 6, version));
    const next = pool.window(group, source, 2);
    first.close();
    await readSpan(ahead, text, 'bytes=7-9', readReply('hij', 7, 9, version));
    ahead.close(true);
    let cancelled = false;
    const body = new ReadableStream({ cancel: () => (cancelled = true) });
    assert.equal(await readSpan(next, source, 'bytes=4-', readReply(body, 4, 9, version)), 'efghij');
    assert.ok(cancelled);
    next.close(4);
    const fresh = pool.window(group, source, 4);
    const changed = readReply('other!', 4, 9, { ...version, 'last-modified': 'Thu, 17 Dec 2026 10:00:00 GMT' });
    assert.equal(await readSpan(fresh, source, 'bytes=4-', changed), 'other!');
    assert.equal(pool.bytes, 0);
  } finally {
    pool.close();
    await av1.close();
  }
});

test('read tails are bounded per lease and discarded on seek, failed preparation, release and revocation', async () => {
  const av1 = new AV1();
  const pool = av1.readCache;
  const { group, source } = readLease();
  const page = 256 * 1024;
  try {
    const first = pool.window(group, source, 0);
    for (let i = 0; i < 100; i++) first.save(i * page, Buffer.from([i]));
    const ahead = first.ahead(2);
    ahead.save(100 * page, Buffer.from('a'));
    first.close(2);
    ahead.close();
    assert.equal(pool.bytes, 24 * 1024 * 1024);
    const next = pool.window(group, source, 2);
    assert.equal(next.lookup(0, 1), undefined);
    assert.equal(next.lookup(99 * page, 99 * page)[0], 99);
    assert.equal(next.lookup(100 * page, 100 * page), undefined);
    next.close(4);
    const seek = pool.window(group, source, 7);
    assert.equal(pool.bytes, 0);
    seek.save(0, Buffer.from('b'));
    seek.close(9);
    const other = { ...source };
    group.leases.add({ source: other });
    const replacement = pool.window(group, other, 9);
    assert.equal(pool.bytes, 0, 'a different lease with identical fields cannot inherit bytes');
    replacement.save(0, Buffer.from('c'));
    replacement.close(11);
    pool.release(other);
    assert.equal(pool.bytes, 0);
    const last = pool.window(group, source, 11);
    last.save(0, Buffer.from('d'));
    last.close(13);
    source.lifecycleAbort.abort();
    pool.window(group, source, 13);
    assert.equal(pool.bytes, 0);
  } finally {
    pool.close();
    await av1.close();
  }
});

test('lookahead at capacity recycles only consumed video pages older than the preroll tail', async () => {
  const av1 = new AV1();
  const { group, source } = readLease();
  const page = 256 * 1024;
  av1.maxBytes = 99 * page;
  const reads = av1.readCache.window(group, source, 0);
  const read = (from, last, bytes) => {
    const range = from + '-' + last;
    const response = new Response(bytes, {
      status: 206,
      headers: { 'content-range': 'bytes ' + range + '/' + 110 * page, 'content-length': String(last - from + 1) },
    });
    return readSpan(reads, source, 'bytes=' + range, response);
  };
  try {
    reads.save(0, Buffer.from('abc'));
    assert.equal(await read(1, 2, 'bc'), 'bc');
    reads.save(page, Buffer.from('d'));
    for (let i = 2; i < 99; i++) await read(i * page, i * page, 'e');
    assert.equal(av1.retainedBytes, av1.maxBytes);
    const ahead = reads.ahead(2);
    ahead.save(99 * page, Buffer.from('f'));
    ahead.save(100 * page, Buffer.from('g'));
    assert.equal(av1.retainedBytes, av1.maxBytes);
    assert.equal(reads.lookup(0, 2).toString(), 'abc', 'a partially consumed page stays');
    assert.equal(reads.lookup(page, page).toString(), 'd', 'unread subtitle bytes stay');
    assert.equal(reads.lookup(2 * page, 2 * page), undefined, 'the oldest served page made room');
    assert.equal(reads.lookup(3 * page, 3 * page).toString(), 'e');
    assert.equal(ahead.lookup(99 * page, 99 * page).toString(), 'f');
    assert.equal(ahead.lookup(100 * page, 100 * page), undefined, 'the protected tail cannot be recycled');
    ahead.close(true);
    reads.close(2);
    av1.readCache.trim(av1.maxBytes);
    assert.equal(av1.retainedBytes, 0);
    av1.readCache.window(group, source, 2).close();
  } finally {
    av1.readCache.close();
    await av1.close();
  }
});

test('audio preroll can enter a cached subtitle range after a streamed prefix', async () => {
  const av1 = new AV1(),
    reads = av1.readCache.window();
  const source = { start: 'movie', sourceKey: 'part', provider: {}, principal: 'owner' };
  const reply = (body, from, last) =>
    new Response(body, {
      status: 206,
      headers: {
        'content-range': 'bytes ' + from + '-' + last + '/10',
        'content-length': String(last - from + 1),
        etag: '"movie"',
      },
    });
  const signal = AbortSignal.timeout(2000);
  const tails = [];
  const resume = async range => {
    tails.push(range);
    return reply('ij', 8, 9);
  };
  try {
    await Array.fromAsync(
      reads.read({ ...source, subtitleWindow: true }, 'bytes=3-7', reply('defgh', 3, 7), resume, signal),
    );
    let cancelled = false;
    const first = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('abcd'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const out = await Array.fromAsync(reads.read(source, 'bytes=0-', reply(first, 0, 9), resume, signal));
    assert.equal(Buffer.concat(out).toString(), 'abcdefghij');
    assert.equal(cancelled, true);
    assert.deepEqual(tails, ['bytes=8-9']);
  } finally {
    reads.close();
    await av1.close();
  }
});

test('a shared ASS sidecar reopens on the surviving lease if its first owner leaves mid-read', async () => {
  const runs = fakeRuns({ duration: 6 });
  const manager = manage({ transcoding: { encoder: 'nvenc' } }, fakeTools(TEXT_INFO), runs);
  const requests = [];
  const burn = {
    ...TEXT_SOURCE.burn,
    external: true,
    delivery: 'burn',
    available: true,
    resources: { data: 'sub.ass' },
  };
  const lease = principal =>
    manager.acquire(
      {
        ...TEXT_SOURCE,
        principal,
        duration: 6,
        shareKey: ['room', 1],
        start: 'video',
        sourceStart: 'video',
        lifecycleAbort: new AbortController(),
        subtitleAbort: new AbortController(),
        selection: { subtitle: burn },
        burn,
        provider: {
          async request(path, { signal }) {
            assert.equal(path, 'sub.ass');
            requests.push(principal);
            if (principal === 'first') {
              manager.release(first);
              first.source.lifecycleAbort.abort();
              signal.throwIfAborted();
            }
            return new Response('[Script Info]\\n');
          },
        },
      },
      '1080p8',
    );
  const first = lease('first'),
    next = lease('second');
  try {
    assert.equal(first.group, next.group);
    const signal = AbortSignal.timeout(3000);
    const [, chunk] = await Promise.all([manager.chunk(first, 0, signal), manager.chunk(next, 0, signal)]);
    assert.ok(chunk.video.length);
    assert.deepEqual(requests, ['first', 'second']);
    assert.equal(runs.started.length, 1);
    assert.match(graph(runs.started[0]), /subtitles=/);
  } finally {
    manager.release(first);
    manager.release(next);
    await manager.close();
  }
});
