'use strict';
// Converted downloads with real FFmpeg, as a download client sees them: ask for a copy, start
// downloading it while it is still being encoded, resume, and verify the finished file against the
// size, ETag and SHA-256 the server publishes. Opt-in (`npm run test:ffmpeg`); the encode is a small
// synthetic film on the CPU (VP8), capped by the test timeout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { findOnPath, findBundledTool } = require('../../server/media-tools');
const { downloadApp, sha256 } = require('../helpers/downloads');

const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg'),
  ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe');
const certFile = path.join(__dirname, '../../certs/server-cert.pem');
const skip = !ffmpeg || !ffprobe || !fs.existsSync(certFile);
const FILM = 'Converted Film (2022).mkv';

/** A 12 s film: 640x360 H.264, 5.1 AAC, and one SubRip subtitle track. */
function film(dir) {
  const subtitles = path.join(dir, 'film.srt');
  fs.writeFileSync(subtitles, '1\n00:00:01,000 --> 00:00:04,000\nHello\n\n2\n00:00:06,000 --> 00:00:09,000\nAgain\n');
  const file = path.join(dir, FILM);
  execFileSync(
    ffmpeg,
    [
      ...['-y', '-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=12'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12'],
      ...['-i', subtitles],
      ...['-map', '0:v', '-map', '1:a', '-map', '2:s'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48'],
      ...['-c:a', 'aac', '-ac', '6', '-b:a', '192k', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng'],
      file,
    ],
    { windowsHide: true },
  );
  return fs.readFileSync(file);
}

const until = async (check, what, ms = 60000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
};

test(
  'a converted copy downloads while it is encoded, resumes, and verifies once finished',
  { skip, timeout: 180000 },
  async t => {
    const scratch = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'uburoom-film-'));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const app = await downloadApp(t, {
      files: { [FILM]: film(scratch) },
      transcoding: { policy: 'override', outputs: ['vp8'], qualities: [[360, 1]], max_jobs: 1 },
    });
    const host = await app.person('host');
    const media = await app.mediaId(FILM);

    // The source holds back its last 40% until the client has started downloading, so the encode is
    // certainly still running then (FFmpeg reads a few seconds of the source before it writes anything).
    const held60 = Math.floor(fs.statSync(path.join(app.films, FILM)).size * 0.6);
    let open;
    const gate = new Promise(resolve => (open = resolve));
    const read = app.scope.request.bind(app.scope);
    t.mock.method(app.scope, 'request', async (resource, options = {}) => {
      const response = await read(resource, options);
      if (!response.body || !/\/file\//.test(resource)) return response;
      let passed = 0;
      const held = response.body.pipeThrough(
        new TransformStream({
          async transform(piece, controller) {
            if (passed > held60) await gate;
            passed += piece.length;
            controller.enqueue(piece);
          },
        }),
      );
      return new Response(held, { status: response.status, headers: response.headers });
    });

    const offered = await host.get(`/api/downloads/options?server=${app.serverId}&media=${media}`);
    assert.equal(offered.status, 200, JSON.stringify(offered.body));
    assert.equal(offered.body.converted.available, true, JSON.stringify(offered.body.converted));
    const audio = offered.body.converted.audio.find(track => track.channels === 6);
    const subtitle = offered.body.converted.subtitles[0];
    assert.ok(audio && subtitle, JSON.stringify(offered.body.converted));
    assert.deepEqual(
      offered.body.converted.qualities.map(quality => quality.id),
      ['360p1'],
    );

    const asked = await host.post('/api/downloads', {
      server: app.serverId,
      media,
      kind: 'converted',
      quality: '360p1',
      audio: [audio.id],
      subtitles: [subtitle.id],
    });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    assert.deepEqual(asked.body.media, { serverId: app.serverId, mediaId: media }, 'identifies the room item');
    const original = await host.post('/api/downloads', { server: app.serverId, media, kind: 'original' });
    assert.equal(original.status, 201);
    assert.ok(original.body.etag);
    assert.equal(asked.body.originalTag, original.body.etag, 'converted copy identifies its source version');
    const status = () => host.get(`/api/downloads/${asked.body.id}`).then(reply => reply.body);
    const preparing = await until(async () => {
      const now = await status();
      assert.notEqual(now.status, 'failed', now.reason);
      return now.status === 'preparing' && now.written > 0 && now;
    }, 'the encode to start writing');
    assert.match(preparing.etag, /^W\/"c-/);
    assert.ok(preparing.estimatedTotal > 0);

    // Bytes already written are readable with a range; the whole length is not known yet.
    const early = await host.bytes(asked.body.file, { Range: 'bytes=0-1023' });
    assert.equal(early.status, 206);
    assert.match(early.headers['content-range'], /^bytes 0-\d+\/\*$/);
    // Past what is written: try again shortly.
    const ahead = await host.bytes(asked.body.file, { Range: 'bytes=999999999-' });
    assert.equal(ahead.status, 416);

    // The whole copy, followed as it is written: started now, before the encode can finish.
    let following = false;
    const followed = host.bytes(asked.body.file, {}, { onResponse: () => (following = true) });
    await until(() => following, 'the followed download to start', 10000);
    assert.equal((await status()).status, 'preparing', 'the download started before the encode finished');
    open();
    const whole = await followed;
    assert.equal(whole.status, 200);
    assert.equal(whole.aborted, undefined);

    const ready = await until(async () => {
      const now = await status();
      assert.notEqual(now.status, 'failed', now.reason);
      return now.status === 'ready' && now;
    }, 'the copy to be ready');
    assert.match(ready.etag, /^"c-/);
    assert.equal(ready.size, whole.body.length);
    assert.equal(ready.cuesAtFront, true, 'the index is at the front');
    assert.ok(ready.mutablePrefix > 0 && ready.mutablePrefix < ready.size);

    // Only the bytes before the first cluster were rewritten when the copy was finished: fetch them
    // again, and the followed download is the finished file.
    const prefix = await host.bytes(asked.body.file, {
      Range: `bytes=0-${ready.mutablePrefix - 1}`,
      'If-Range': ready.etag,
    });
    assert.equal(prefix.status, 206);
    const rebuilt = Buffer.concat([prefix.body, whole.body.subarray(ready.mutablePrefix)]);
    assert.equal(sha256(rebuilt), ready.sha256);

    // A dropped connection resumes from where it stopped; the weak tag of the encode still matches.
    const half = Math.floor(ready.size / 2);
    const resumed = await host.bytes(asked.body.file, { Range: `bytes=${half}-`, 'If-Range': preparing.etag });
    assert.equal(resumed.status, 206);
    assert.equal(resumed.headers['content-range'], `bytes ${half}-${ready.size - 1}/${ready.size}`);
    assert.ok(resumed.body.equals(rebuilt.subarray(half)));

    // What it is: VP8 picture, 5.1 Opus, the chosen subtitles, the source's length.
    const saved = path.join(scratch, 'saved.mkv');
    fs.writeFileSync(saved, rebuilt);
    const probe = JSON.parse(
      execFileSync(ffprobe, [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,codec_name,channels:format=duration',
        '-of',
        'json',
        saved,
      ]).toString(),
    );
    assert.deepEqual(
      probe.streams.map(stream => [stream.codec_type, stream.codec_name, stream.channels]),
      [
        ['video', 'vp8', undefined],
        ['audio', 'opus', 6],
        ['subtitle', 'subrip', undefined],
      ],
    );
    assert.ok(Math.abs(Number(probe.format.duration) - 12) < 0.5, probe.format.duration);

    // A second person asking for the same settings gets the same finished copy, not another encode.
    const guest = await app.person('guest');
    const reused = await guest.post('/api/downloads', {
      server: app.serverId,
      media,
      kind: 'converted',
      quality: '360p1',
      audio: [audio.id],
      subtitles: [subtitle.id],
    });
    assert.equal(reused.status, 201);
    assert.equal(reused.body.status, 'ready');
    assert.equal(reused.body.sha256, ready.sha256);
    // The job went back to the shared pool.
    assert.equal(app.f.app.watch.pipeline.conversionPolicy.jobs.size, 0);
  },
);
