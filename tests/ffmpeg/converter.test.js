'use strict';
// The converter with real FFmpeg, on a small synthetic film: picture and sound from one read
// of the source, joined sample-exactly. Opt-in (`npm run test:ffmpeg`), since it needs FFmpeg
// and encodes on the CPU for about half a minute.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { AV1, CHUNK, AUDIO_LEAD } = require('../../server/av1');
const { run, segments, findOnPath } = require('../../server/media-tools');
const { OpusEncoder } = require('../../server/opus-encoder');
const { ProcessGate } = require('../../server/transcoding-policy');
const { ass } = require('../../scripts/lib/subtitle-fixtures');
const { RoomUploads } = require('../../server/room-uploads');
const { Remux } = require('../../server/remux');
const { uploadIndexLayout } = require('../../shared/upload-index.mjs');
const { parseSidx } = require('../../server/container-index');
const { DashGeneration } = require('../../server/sources/youtube/dash');

const ffmpeg = findOnPath('ffmpeg'),
  ffprobe = findOnPath('ffprobe');
const RATE = 48000,
  TONE = 440,
  SECONDS = 24;

// A file served the way the media server serves one: ranges, read as the converter asks.
function provider(file) {
  return {
    async request(_start, { method = 'GET', headers = {} } = {}) {
      const size = fs.statSync(file).size;
      const range = /^bytes=(\d+)-(\d*)$/.exec(headers.Range || '');
      const start = range ? Number(range[1]) : 0,
        end = range && range[2] ? Number(range[2]) : size - 1;
      const head = {
        'content-type': 'video/x-matroska',
        'accept-ranges': 'bytes',
        'content-length': String(end - start + 1),
        ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
      };
      if (method === 'HEAD') return new Response(null, { status: range ? 206 : 200, headers: head });
      // Read on pull, so a cancelled read leaves nothing queued (Readable.toWeb throws then).
      const handle = await fs.promises.open(file);
      let at = start;
      const body = new ReadableStream({
        async pull(controller) {
          const length = Math.min(256 * 1024, end + 1 - at);
          if (length <= 0) return (controller.close(), handle.close());
          const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, at);
          at += bytesRead;
          controller.enqueue(new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead));
        },
        cancel: () => handle.close(),
      });
      return new Response(body, { status: range ? 206 : 200, headers: head });
    },
  };
}
// The chunk's sound as the player keeps it: its own six seconds from its boundary, mono.
function window(audio, k) {
  const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-ac', '1', '-f', 'f32le', 'pipe:1'], {
    input: audio,
    maxBuffer: 64 << 20,
  });
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4),
    lead = Math.round(AUDIO_LEAD * RATE);
  return { k, samples: samples.subarray(lead, lead + CHUNK * RATE) };
}
// Where the tone sits in a chunk's window, as a phase in milliseconds, and how loud it is.
function tone({ k, samples }) {
  let sin = 0,
    cos = 0;
  for (let i = RATE; i < samples.length - RATE; i++) {
    const t = k * CHUNK + i / RATE;
    sin += samples[i] * Math.sin(2 * Math.PI * TONE * t);
    cos += samples[i] * Math.cos(2 * Math.PI * TONE * t);
  }
  return { phase: (Math.atan2(cos, sin) / (2 * Math.PI * TONE)) * 1000, level: Math.hypot(sin, cos) };
}

test(
  'local conversion combines two growing DASH inputs on one picture and sound timeline',
  { skip: !ffmpeg || !ffprobe, timeout: 60000 },
  async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-dual-dash-'));
    const staging = path.join(directory, 'staged');
    fs.mkdirSync(staging);
    const av1 = new AV1({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, transcoding: { encoder: 'software' } });
    let generation;
    t.after(async () => {
      generation?.fail(new Error('Fixture closed'));
      await av1.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const args = ['-v', 'error', '-f', 'lavfi'];
    const flags = ['-movflags', '+empty_moov+frag_keyframe+global_sidx+dash', '-frag_duration', '2000000', '-f', 'mp4'];
    const video = path.join(directory, 'video.mp4'),
      audio = path.join(directory, 'audio.m4a');
    execFileSync(ffmpeg, [
      ...args,
      '-i',
      `testsrc2=s=320x180:r=24:d=${SECONDS}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-g',
      '48',
      ...flags,
      video,
    ]);
    execFileSync(ffmpeg, [
      ...args,
      '-i',
      `sine=frequency=${TONE}:sample_rate=${RATE}:duration=${SECONDS}`,
      '-c:a',
      'aac',
      ...flags,
      audio,
    ]);
    const picture = fs.readFileSync(video),
      sound = fs.readFileSync(audio);
    generation = new DashGeneration('fixture', staging, {
      video: { filesize: picture.length, width: 320, height: 180, vcodec: 'avc1.42c00b' },
      audio: { filesize: sound.length, acodec: 'mp4a.40.2' },
    });
    for (const [track, bytes] of [
      [generation.tracks.video, picture],
      [generation.tracks.audio, sound],
    ]) {
      const { segments } = parseSidx(bytes, bytes.length);
      fs.writeFileSync(track.file.path, bytes.subarray(0, segments.at(-1).offset));
    }
    await generation.measure();
    const ingest = generation.prepare();
    assert.ok(ingest.live);
    const seen = [];
    const source = {
      id: 'fixture',
      principal: 'fixture',
      sourceKey: 'dual-dash-fixture',
      duration: ingest.duration,
      start: 'video.mp4',
      sourceStart: 'video.mp4',
      audioSourceStart: 'audio.m4a',
      ingest,
      audioIndex: 0,
      provider: {
        request(name, options) {
          seen.push(name);
          return generation.response(name, options, () => {});
        },
      },
    };
    const lease = av1.acquire(source, '720p4', false, 'vp9');
    const seekLease = av1.acquire({ ...source, sourceKey: 'dual-dash-seek-fixture' }, '720p4', false, 'vp9');
    try {
      const baseline = await av1.chunk(lease, 0, AbortSignal.timeout(25000));
      const seeked = await av1.chunk(seekLease, 2, AbortSignal.timeout(25000));
      assert.ok(baseline.video.length > 100 && seeked.video.length > 100);
      const firstTone = tone(window(baseline.audio, 0));
      const seekTone = tone(window(seeked.audio, 2));
      assert.ok(firstTone.level > 100 && seekTone.level > 100, 'audio comes from the second input');
      assert.ok(Math.abs(firstTone.phase - seekTone.phase) < 0.3, 'the seek preserves stream alignment');
      assert.deepEqual(new Set(seen), new Set(['video.mp4', 'audio.m4a']));
      assert.ok(ingest.live, 'both chunks arrived before the final fragments');
    } finally {
      av1.release(lease);
      av1.release(seekLease);
    }
  },
);

test('converted chunks come from one read of the source and join on one sound timeline', { skip: !ffmpeg }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-converter-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Keyframes every 2 s, AC-3 5.1 sound, and a start time that is not zero, as on many rips.
  const film = path.join(directory, 'film.mkv');
  execFileSync(ffmpeg, [
    ...['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=24:d=${SECONDS}`],
    ...['-f', 'lavfi', '-i', `sine=frequency=${TONE}:sample_rate=${RATE}:duration=${SECONDS}`],
    ...['-map', '0', '-map', '1', '-c:v', 'libx264', '-g', '48', '-pix_fmt', 'yuv420p'],
    ...['-c:a', 'ac3', '-ac', '6', '-output_ts_offset', '0.042', film],
  ]);
  const encodes = { decoded: 0, read: 0 };
  const attempts = [];
  const manager = () =>
    new AV1(
      { ffmpegPath: ffmpeg, ffprobePath: ffprobe, transcoding: { encoder: 'software' } },
      (binary, args, ...rest) => {
        // Sound that reads the source opens its URL; the encoder probe opens a generated input.
        if (args.includes('libopus') && (args.includes('pipe:0') || args.some(arg => /^http:/.test(arg)))) {
          encodes[args.includes('pipe:0') ? 'decoded' : 'read']++;
          if (!args.includes('pipe:0'))
            attempts.push('sound read at ' + (args.includes('-ss') ? args[args.indexOf('-ss') + 1] : 0));
        }
        return run(binary, args, ...rest);
      },
      undefined,
      async (binary, args, signal, options) => {
        attempts.push('picture at ' + args[args.indexOf('-ss') + 1]);
        try {
          await segments(binary, args, signal, options);
        } catch (error) {
          attempts.push(error.message);
          throw error;
        }
      },
    );
  const source = { id: '1', partId: '1', principal: 'p', duration: SECONDS, start: 'file', provider: provider(film) };
  const convert = async (from, count) => {
    const av1 = manager(),
      lease = av1.acquire(source, '720p4', false, 'vp9'),
      chunks = [];
    try {
      for (let k = from; k < from + count; k++) {
        const chunk = await av1.chunk(lease, k, AbortSignal.timeout(120000));
        assert.ok(chunk.video.length > 100, `chunk ${k} has a picture`);
        chunks.push(window(chunk.audio, k));
      }
    } finally {
      av1.release(lease);
      await av1.close();
    }
    return chunks;
  };

  const fromStart = await convert(0, 4);
  assert.deepEqual(
    encodes,
    { decoded: 4, read: 0 },
    "every chunk's sound comes from the run's own read: " + attempts.join(', '),
  );
  const tones = fromStart.map(tone);
  for (const { phase } of tones.slice(1))
    assert.ok(Math.abs(phase - tones[0].phase) < 0.001, `every chunk keeps the tone's phase (${phase} ms)`);
  for (const { level } of tones)
    assert.ok(Math.abs(level / tones[1].level - 1) < 0.01, 'the first chunk is as loud as the rest');

  // A seek: a new process from chunk 2, which still has sound to settle on before it.
  await t.test("a seek's sound lands where the same chunk from the start does", async () => {
    const seeked = await convert(2, 2);
    for (const [i, chunk] of seeked.entries()) {
      const before = fromStart[i + 2].samples;
      let most = 0;
      for (let j = 0; j < before.length; j++) most = Math.max(most, Math.abs(before[j] - chunk.samples[j]));
      assert.ok(most < 1e-4, `chunk ${chunk.k} after a seek matches the same chunk from the start (${most})`);
    }
  });
});

test(
  'persistent Opus produces independent, sample-aligned WebM windows and releases its slot',
  { skip: !ffmpeg, timeout: 30000 },
  async t => {
    const gate = new ProcessGate(2);
    const controller = new AbortController();
    const worker = new OpusEncoder(ffmpeg, controller.signal, gate);
    t.after(() => worker.close());
    const lead = Math.round(AUDIO_LEAD * RATE);
    // A different phase for every six-second chunk makes leaking a previous
    // chunk or a flush packet into the next one observable.
    const samples = (k, length = CHUNK * RATE + lead + 1920) => {
      const floats = new Float32Array(length * 2);
      for (let i = 0; i < length; i++) {
        floats[i * 2] = floats[i * 2 + 1] = 0.2 * Math.sin((2 * Math.PI * TONE * (i - lead + k * 11)) / RATE);
      }
      return Buffer.from(floats.buffer);
    };
    const raw = Array.from({ length: 3 }, (_, k) => samples(k));
    const chunks = await Promise.all(raw.map(data => worker.encode(data)));
    assert.equal(gate.active, 1);
    const processId = worker.child.pid;
    // Advance across the two-byte WebM timestamp boundary and then finish
    // with a partial packet, as on the last chunk of a file.
    for (let k = 3; k < 11; k++) assert.ok(await worker.encode(raw[k % 3]));
    const tail = samples(3, lead + 2 * RATE + 17);
    raw.push(tail);
    chunks.push(await worker.encode(tail));
    assert.equal(worker.child.pid, processId);
    controller.abort();
    await worker.close();
    assert.equal(gate.active, 0);
    assert.equal(await worker.encode(raw[0]), undefined);

    const phases = [];
    for (const [k, audio] of chunks.entries()) {
      const pcm = execFileSync(
        ffmpeg,
        ['-v', 'error', '-xerror', '-i', 'pipe:0', '-af', 'pan=mono|c0=c0', '-f', 'f32le', 'pipe:1'],
        {
          input: audio,
          timeout: 5000,
          windowsHide: true,
          maxBuffer: 4 << 20,
        },
      );
      assert.equal(pcm.length, raw[k].length / 2, 'decoder delay and final discard preserve every sample');
      const floats = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
      const kept = floats.subarray(lead, lead + CHUNK * RATE);
      // Measure against the reference across the actual join, not only in the middle of a tone.
      let error = 0;
      for (let i = 0; i < Math.min(RATE, kept.length); i++)
        error += (kept[i] - raw[k].readFloatLE((i + lead) * 8)) ** 2;
      assert.ok(Math.sqrt(error / RATE) < 0.01, 'no delayed packet or discontinuity at the join');
      if (k < 3) phases.push(tone({ samples: kept, k }).phase);
    }
    for (const [k, phase] of phases.entries())
      assert.ok(Math.abs(phase - phases[0] - (k * 11 * 1000) / RATE) < 0.005, 'sub-sample phase accuracy');
  },
);

// Hardware opt-in only. An unavailable encoder must fail this check, never silently switch to software.
for (const encoder of ['qsv', 'nvenc']) {
  const name = encoder.toUpperCase();
  if (process.env['UBUROOM_TEST_' + name] !== '1') continue;
  test(`${name} keeps tagged SDR on the GPU across a seek and multiple output sizes`, { timeout: 90000 }, async t => {
    assert.ok(ffmpeg && ffprobe, name + ' tests need FFmpeg and FFprobe');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `uburoom-sdr-${encoder}-`));
    const film = path.join(directory, 'film.mkv'),
      limits = { windowsHide: true, timeout: 15000, maxBuffer: 4 << 20 },
      runs = [];
    const av1 = new AV1(
      { ffmpegPath: ffmpeg, ffprobePath: ffprobe, transcoding: { encoder, cpuFallback: false } },
      run,
      undefined,
      (binary, args, ...rest) => {
        runs.push(args);
        return segments(binary, args, ...rest);
      },
    );
    t.after(async () => {
      await av1.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    // Put the color description in the H.264 stream as well as the container.
    execFileSync(
      ffmpeg,
      [
        ...['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=24:d=12'],
        ...['-f', 'lavfi', '-i', `sine=frequency=${TONE}:sample_rate=${RATE}:duration=12`],
        ...['-c:v', 'libx264', '-preset', 'ultrafast', '-threads:v', '4', '-g', '48', '-c:a', 'ac3'],
        '-vf',
        'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
        '-x264-params',
        'colorprim=bt709:transfer=bt709:colormatrix=bt709',
        film,
      ],
      limits,
    );
    // Compare decoded luma and chroma at a common thumbnail size. Area averaging keeps
    // the comparison tolerant of different GPU resamplers and AV1 quantization.
    const pixels = input =>
      execFileSync(
        ffmpeg,
        [
          '-v',
          'error',
          ...(input ? ['-i', 'pipe:0'] : ['-ss', String(CHUNK), '-i', film]),
          ...[
            '-an',
            '-vf',
            'scale=96:54:flags=area,format=yuv420p',
            '-fps_mode',
            'passthrough',
            '-f',
            'rawvideo',
            'pipe:1',
          ],
        ],
        { ...limits, input },
      );
    const reference = pixels();
    assert.equal(reference.length, CHUNK * 24 * 96 * 54 * 1.5);
    const source = { id: 'film', duration: 12, start: 'film', provider: provider(film), principal: 'fixture' };
    const qualities = ['720p4', '1080p8', '720p2'];
    const leases = qualities.map(quality => av1.acquire(source, quality));
    try {
      const chunks = await Promise.all(leases.map(lease => av1.chunk(lease, 1, AbortSignal.timeout(30000))));
      assert.equal(runs.length, 1, 'one hardware process serves all renditions');
      const [args] = runs;
      assert.ok(args.includes('-hwaccel') && args.includes('av1_' + encoder));
      assert.doesNotMatch(args[args.indexOf('-filter_complex') + 1], /hwdownload/);
      assert.ok(
        leases.every(lease => lease.group.decodeLevel === 0),
        'no fallback',
      );
      for (const [i, { video }] of chunks.entries()) {
        const quality = qualities[i];
        const probe = execFileSync(
          ffprobe,
          [
            '-v',
            'error',
            '-show_entries',
            'stream=codec_name,width,height,color_range,color_space,color_primaries,color_transfer:frame=key_frame,pts_time',
            ...['-of', 'json', 'pipe:0'],
          ],
          { ...limits, input: video },
        );
        const { frames, streams } = JSON.parse(probe.toString());
        const [stream] = streams;
        assert.equal(stream.codec_name, 'av1');
        assert.deepEqual([stream.width, stream.height], i === 1 ? [1920, 1080] : [1280, 720], quality);
        assert.deepEqual(
          [stream.color_range, stream.color_space, stream.color_primaries, stream.color_transfer],
          ['tv', 'bt709', 'bt709', 'bt709'],
          quality,
        );
        assert.equal(frames.length, CHUNK * 24, quality);
        assert.equal(frames[0].key_frame, 1, quality);
        assert.ok(
          frames.every((frame, n) => Math.abs(Number(frame.pts_time) - n / 24) < 0.002),
          quality,
        );
        const decoded = pixels(video);
        assert.equal(decoded.length, reference.length, quality);
        let error = 0;
        for (let j = 0; j < decoded.length; j++) error += Math.abs(decoded[j] - reference[j]);
        assert.ok(error / decoded.length < 3, `${quality} decoded YUV error ${error / decoded.length}`);
      }
    } finally {
      for (const lease of leases) av1.release(lease);
    }
  });

  for (const rate of ['24', '24000/1001', '30']) {
    test(`${name} shared ASS burn keeps independent six-second chunks at ${rate} fps`, { timeout: 90000 }, async t => {
      assert.ok(ffmpeg && ffprobe, name + ' tests need FFmpeg and FFprobe');
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), `uburoom-${encoder}-`));
      const film = path.join(directory, 'film.mkv'),
        text = path.join(directory, 'cues.ass'),
        duration = rate === '24' ? 42 : 18;
      let runs = 0;
      const av1 = new AV1(
        { ffmpegPath: ffmpeg, ffprobePath: ffprobe, transcoding: { encoder, cpuFallback: false } },
        run,
        undefined,
        (...args) => {
          runs++;
          assert.ok(args[1].includes('av1_' + encoder), 'the selected hardware encoder must be used');
          assert.ok(args[1].includes('-hwaccel'), 'this fixture requires hardware decode');
          return segments(...args);
        },
      );
      av1.processGate = new ProcessGate(6);
      t.after(async () => {
        await av1.close();
        fs.rmSync(directory, { recursive: true, force: true });
      });
      // The first cue straddles the seek at 6 s, the second crosses the 12 s chunk boundary.
      // On the longer film a third cue starts before the 30 s text window restarts at 36 s.
      fs.writeFileSync(text, ass());
      if (duration > 36) fs.appendFileSync(text, 'Dialogue: 0,0:00:31.00,0:00:33.00,Default,,0,0,0,,Restart\n');
      const limits = { windowsHide: true, timeout: 15000 };
      execFileSync(
        ffmpeg,
        [
          ...['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=640x360:r=${rate}:d=${duration}`],
          ...['-f', 'lavfi', '-i', `sine=frequency=${TONE}:sample_rate=${RATE}:duration=${duration}`],
          ...['-itsoffset', '4', '-i', text, '-map', '0:v', '-map', '1:a', '-map', '2:s'],
          ...['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-c:a', 'ac3', '-c:s', 'copy', film],
        ],
        limits,
      );
      const burn = { id: 'text', codec: 'ass', index: 2 };
      const source = {
        id: 'film',
        partId: 'part',
        sourceKey: 'fixture',
        shareKey: ['room', 1],
        duration,
        start: 'film',
        provider: provider(film),
        tracks: { subtitles: [burn] },
        burn,
      };
      const leases = ['360p2', '180p1'].map(quality => av1.acquire({ ...source, principal: quality }, quality));
      const pictures = [];
      try {
        for (let k = 1; k < duration / CHUNK; k++) {
          const chunks = await Promise.all(leases.map(lease => av1.chunk(lease, k, AbortSignal.timeout(30000))));
          chunks.forEach(({ video }, i) => pictures.push({ video, k, height: i ? 180 : 360 }));
        }
        assert.equal(runs, duration > 36 ? 2 : 1, 'one process per text window serves both sizes');
        for (const { group } of leases) assert.equal(group.decodeLevel, 0, 'the first decode route must work');
      } finally {
        for (const lease of leases) av1.release(lease);
      }

      const fps = rate === '24000/1001' ? 24000 / 1001 : Number(rate);
      for (const { video, k, height } of pictures) {
        const options = { ...limits, input: video, maxBuffer: 4 << 20 };
        const raw = execFileSync(
          ffprobe,
          ['-v', 'error', '-show_entries', 'frame=key_frame,pts_time,height', '-of', 'json', 'pipe:0'],
          options,
        );
        const { frames } = JSON.parse(raw.toString());
        const label = `${height}p chunk ${k}`;
        assert.equal(frames.length, Math.round(CHUNK * fps), label);
        assert.equal(frames[0].key_frame, 1, label);
        assert.equal(frames[0].height, height, label);
        assert.ok(
          frames.every((frame, n) => Math.abs(Number(frame.pts_time) - n / fps) < 0.002),
          label,
        );
        if (![1, 2, 6].includes(k)) continue;
        const pixels = execFileSync(
          ffmpeg,
          [
            ...['-v', 'error', '-i', 'pipe:0', '-vf', 'scale=160:90,format=gray'],
            ...['-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'],
          ],
          options,
        );
        const size = 160 * 90;
        assert.equal(pixels.length, frames.length * size, label);
        const lit = (seconds, top) => {
          const start = Math.round(seconds * fps) * size + (top ? 0 : size / 2);
          return pixels.subarray(start, start + size / 2).some(value => value > 80);
        };
        // Only the second cue is positioned at the top by the ASS author.
        assert.ok(lit(0.5, k === 2), `${label} keeps the cue that started before its boundary`);
        assert.ok(!lit(0.5, k !== 2), `${label} preserves cue placement`);
        assert.ok(!lit(4, true) && !lit(4, false), `${label} clears the cue`);
      }
    });
  }
}

for (const ext of ['mkv', 'mp4']) {
  test(
    `the converter decodes an arriving HEVC/E-AC-3 ${ext} through its trailing index`,
    { skip: !ffmpeg || !ffprobe, timeout: 60000 },
    async t => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-sparse-converter-'));
      const film = path.join(directory, `film.${ext}`);
      const av1 = new AV1({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, transcoding: { encoder: 'software' } });
      const remux = new Remux(av1);
      let now = 0;
      const store = new RoomUploads({ config: { enabled: true, directory }, pipeline: { av1 }, now: () => now });
      t.after(async () => {
        await store.close();
        await remux.close();
        await av1.close();
        fs.rmSync(directory, { recursive: true, force: true });
      });
      execFileSync(ffmpeg, [
        ...['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=24:d=${SECONDS}`],
        ...['-f', 'lavfi', '-i', `sine=frequency=${TONE}:sample_rate=${RATE}:duration=${SECONDS}`],
        ...['-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48', '-b:v', '800k'],
        ...['-x265-params', 'pools=2:frame-threads=2:log-level=error'],
        ...(ext === 'mkv' ? ['-bf', '0'] : []),
        ...['-c:a', 'eac3', film],
      ]);
      const bytes = fs.readFileSync(film);
      const layout = await uploadIndexLayout(ext, bytes.length, (start, end) => bytes.subarray(start, end));
      assert.ok(layout?.tail > bytes.length / 2);
      const tail = layout.tail - 4096;
      const room = 'fixture',
        actor = { userId: 'host' };
      const { uploadId } = await store.start(room, actor, { fileName: `film.${ext}`, sizeBytes: bytes.length });
      const upload = store.inProgress.get(uploadId);
      const write = (start, end) => store.writeChunk(room, uploadId, actor, start, bytes.subarray(start, end));
      await write(tail, bytes.length);
      const step = Math.ceil(tail / 7);
      for (let start = 0; start < tail - step && !upload.playable; start += step) {
        now += 1000;
        await write(start, start + step);
        if (start >= 2 * step) await upload.arrival.running;
      }
      const { root } = store.providerForRoom(room);
      const { media } = await root.source(uploadId);
      assert.equal(media.videoCodec, 'hevc');
      assert.equal(media.audioCodec, 'eac3');
      assert.ok(media.ingest.live);
      assert.ok(upload.growing.contiguousBytes < tail);
      const lease = av1.acquire({ ...media, start: media.sourceStart }, '720p4', false, 'vp9');
      try {
        const chunk = await av1.chunk(lease, 0, AbortSignal.timeout(30000));
        assert.ok(chunk.video.length > 100);
        assert.ok(tone(window(chunk.audio, 0)).level > 100);
        assert.ok(upload.growing.writtenBytes < bytes.length, 'the converter finished despite the unwritten gap');
      } finally {
        av1.release(lease);
      }
      assert.equal(remux.available(media), true, 'the index gives copy boundaries while the file is still arriving');
      const copied = await remux.acquire(media, media.selection.audio);
      try {
        const get = async name => {
          const response = await media.hlsProvider.request(new URL(name, media.start).href, {
            signal: AbortSignal.timeout(10000),
          });
          return Buffer.from(await response.arrayBuffer());
        };
        const [init, segment] = await Promise.all([get('init.mp4'), get('seg-1.m4s')]);
        const frames = execFileSync(
          ffmpeg,
          ['-v', 'error', '-i', 'pipe:0', '-map', '0:v', '-f', 'framehash', 'pipe:1'],
          {
            input: Buffer.concat([init, segment]),
          },
        );
        assert.ok(
          frames
            .toString()
            .split('\n')
            .filter(line => line.startsWith('0,')).length > 20,
        );
      } finally {
        await copied.release();
      }
    },
  );
}
