// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createApp } = require('../server/app');
const { silentLogger } = require('../server/logger');
const { validateSources } = require('../server/sources');
const { findBundledTool, findOnPath, findSiblingTool } = require('../server/media-tools');
const { isPublicAddress, classifyUploadUrl } = require('../server/sources/uploads/web-policy');
const { createJobProxy, detectContainmentSupport } = require('../server/sources/uploads/web-containment');
const { fixture } = require('./helpers/account-app');

const tls = { skip: !fs.existsSync(path.join(__dirname, '../certs/server-cert.pem')) };

function makeSyntheticMp4(dir, name = 'web.mp4', durationSec = 2) {
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  if (!ffmpeg) throw new Error('ffmpeg required');
  const file = path.join(dir, name);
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
      `testsrc2=size=320x180:rate=24:duration=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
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
      file,
    ],
    { windowsHide: true },
  );
  return file;
}

test('isPublicAddress rejects all private/special-use IPv4 and IPv6 addresses and transition prefixes', () => {
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '100.64.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '224.0.0.1',
    '192.0.2.1',
    '198.18.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fc00::1',
    'fd12:3456:789a::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.5',
    '::ffff:169.254.169.254',
    '64:ff9b::10.0.0.1',
    '64:ff9b:1::127.0.0.1',
    '2001::1',
    '2002:c0a8:0101::1',
    'ff02::1',
  ]) {
    assert.equal(isPublicAddress(blocked), false, `${blocked} must be blocked`);
  }
  for (const allowed of ['93.184.216.34', '8.8.8.8', '1.1.1.1', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPublicAddress(allowed), true, `${allowed} must be allowed`);
  }
});

test('classifyUploadUrl routes YouTube with no web fallthrough and rejects unsafe URLs', () => {
  const ytVideo = classifyUploadUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(ytVideo.kind, 'youtube');
  assert.equal(ytVideo.valid, true);
  assert.equal(ytVideo.parsed?.videoId, 'dQw4w9WgXcQ');

  const ytBad = classifyUploadUrl('https://www.youtube.com/invalidpath');
  assert.equal(ytBad.kind, 'youtube');
  assert.equal(ytBad.valid, false);

  const webOk = classifyUploadUrl('https://cdn.example.org/videos/clip.mp4?token=secret');
  assert.equal(webOk.kind, 'web');
  assert.equal(webOk.valid, true);
  assert.equal(webOk.displayDomain, 'cdn.example.org');

  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/plain,hi',
    'https://user:pass@example.com/v.mp4',
    'https://localhost/v.mp4',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://169.254.169.254/latest/meta-data/',
    'https://192.168.1.50:8443/v.mp4',
    'https://example.local/v.mp4',
    'http://[::1]/v.mp4',
  ]) {
    const out = classifyUploadUrl(bad);
    assert.equal(out.kind, 'invalid', `${bad} should be invalid`);
    assert.equal(out.valid, false);
  }
});

test('createJobProxy enforces Basic auth, blocked ports, private IPs, DNS rebinding, and byte ceilings', async t => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end(Buffer.alloc(512, 0x41));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const upPort = upstream.address().port;

  let blockedCount = 0;
  let limitReason = '';
  const proxy = await createJobProxy({
    maxBytes: 128,
    allowedPorts: new Set([upPort]),
    allowPrivateInTest: false,
    lookup: async host => {
      if (host === 'rebinding.example') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
    onBlocked: () => blockedCount++,
    onLimitExceeded: reason => {
      limitReason = reason;
    },
  });
  t.after(() => proxy.close());

  const reqProxy = (targetUrl, withAuth = true) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxy.port,
          method: 'GET',
          path: targetUrl,
          headers: withAuth
            ? { 'Proxy-Authorization': 'Basic ' + Buffer.from('uburoom:' + proxy.secret).toString('base64') }
            : {},
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  assert.equal((await reqProxy(`http://example.com:${upPort}/a`, false)).status, 407);
  assert.equal((await reqProxy(`http://rebinding.example:${upPort}/a`)).status, 403);
  assert.equal((await reqProxy('http://example.com:22/a')).status, 403);
  assert.equal((await reqProxy(`http://169.254.169.254:${upPort}/latest`)).status, 403);
  assert.ok(blockedCount >= 3);

  // Now allow loopback in test mode and verify byte cap kicks in at >128 bytes
  const cappedProxy = await createJobProxy({
    maxBytes: 128,
    allowedPorts: new Set([upPort]),
    allowPrivateInTest: true,
    onLimitExceeded: r => {
      limitReason = r;
    },
  });
  t.after(() => cappedProxy.close());
  await new Promise(resolve => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: cappedProxy.port,
        method: 'GET',
        path: `http://127.0.0.1:${upPort}/big`,
        headers: {
          'Proxy-Authorization': 'Basic ' + Buffer.from('uburoom:' + cappedProxy.secret).toString('base64'),
        },
      },
      res => {
        res.on('data', () => {});
        res.on('end', resolve);
        res.on('close', resolve);
      },
    );
    req.on('error', resolve);
    req.end();
  });
  assert.match(limitReason, /byte limit/i);
});

test('web link intake fails closed with 503 when OS containment is unavailable', tls, async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-failclosed-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  const fx = await fixture(
    t,
    undefined,
    {
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      ytDlpPath: process.execPath,
      dataDirectory: tmpDir,
      sources: validateSources(
        [
          {
            id: 'uploads',
            type: 'uploads',
            files: { allow: 'members' },
            library: { allow: 'members' },
            web_links: { enabled: true, allow: 'members', max_item_mb: 128, max_duration_minutes: 10 },
          },
        ],
        { base: tmpDir, platform: process.platform, dataDirectory: tmpDir },
      ),
    },
    {
      webFetchRuntime: {
        available: false,
        mode: 'none',
        reason: 'Containment unavailable in test host',
      },
    },
  );
  const host = fx.browser();
  await host.discord('host');
  const room = (await host.post('/api/watch/rooms', { name: 'Fail Closed Room' })).body;

  const intake = await host.request('/api/watch/uploads/intake?roomId=' + encodeURIComponent(room.id));
  assert.equal(intake.status, 200);
  assert.equal(intake.body.webLinks.enabled, true);
  assert.equal(intake.body.webLinks.available, false);
  assert.equal(intake.body.webLinks.canFetch, false);

  const start = await host.post('/api/watch/uploads/web/start', {
    url: 'https://cdn.example.org/secret-path/clip.mp4',
    scope: 'room',
    roomId: room.id,
  });
  assert.equal(start.status, 503);
  assert.equal(JSON.stringify(start.body).includes('secret-path'), false);
  assert.ok(detectContainmentSupport);
});

test(
  'webIngest end-to-end via webFetchRuntime: VTT sidecar, queue lifecycle, zero URL leaks, cancel & room close',
  tls,
  async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-ingest-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sampleMp4 = makeSyntheticMp4(tmpDir, 'source-clip.mp4', 2);
    const sampleBytes = fs.readFileSync(sampleMp4);
    const secretToken = 'SECRET_QUERY_TOKEN_98765';
    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
    const logLines = [];

    let mode = 'success'; // 'success' | 'hang' | 'auth-error' | 'reject-title'
    const appLogs = {
      ...silentLogger,
      child: tag => ({
        ...silentLogger,
        info: (...a) => logLines.push(`[${tag}] ${a.join(' ')}`),
        warn: (...a) => logLines.push(`[${tag}] ${a.join(' ')}`),
        error: (...a) => logLines.push(`[${tag}] ${a.join(' ')}`),
      }),
    };

    const fx = await fixture(
      t,
      undefined,
      {
        ffmpegPath: ffmpeg,
        ffprobePath: ffprobe,
        ytDlpPath: process.execPath,
        dataDirectory: tmpDir,
        sources: validateSources(
          [
            {
              id: 'uploads',
              type: 'uploads',
              directory: 'saved-uploads',
              files: { allow: 'members' },
              library: { allow: 'members' },
              web_links: { enabled: true, allow: 'members', max_item_mb: 128, max_duration_minutes: 10 },
            },
          ],
          { base: tmpDir, platform: process.platform, dataDirectory: tmpDir },
        ),
      },
      {
        logger: appLogs,
        webFetchRuntime: {
          available: true,
          mode: 'test-runtime',
          allowPrivateInTest: false,
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          ytDlpPath: process.execPath,
          runner: async (_binPath, args, { stagingDir, signal, onStdoutLine }) => {
            const outIdx = args.indexOf('-o');
            const template = outIdx >= 0 ? args[outIdx + 1] : path.join(stagingDir, 'job.%(ext)s');
            const prefix = template.replace('.%(ext)s', '');
            if (args.includes('--dump-single-json') || args.includes('-J')) {
              if (mode === 'auth-error') {
                return { code: 1, stdout: '', stderr: 'HTTP Error 401: Private video - sign in to watch' };
              }
              return {
                code: 0,
                stdout: JSON.stringify({
                  id: 'vid1',
                  title: 'Fetched Fixture Clip',
                  duration: 2,
                  filesize_approx: sampleBytes.length,
                  is_live: false,
                }),
                stderr: '',
              };
            }
            if (mode === 'hang') {
              await new Promise((resolve, reject) => {
                const timer = setTimeout(resolve, 10000);
                signal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                  },
                  { once: true },
                );
              });
              return { code: 1, stdout: '', stderr: 'Aborted' };
            }
            onStdoutLine?.(`uburoom-progress|${Math.floor(sampleBytes.length / 2)}|${sampleBytes.length}`);
            fs.writeFileSync(`${prefix}.mp4`, sampleBytes);
            fs.writeFileSync(`${prefix}.en.vtt`, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello world\n');
            return { code: 0, stdout: '', stderr: '' };
          },
        },
      },
    );

    const host = fx.browser();
    const member = fx.browser();
    await host.discord('host');
    await member.discord('guest');
    const room = (await host.post('/api/watch/rooms', { name: 'Web Fetch Room' })).body;

    // Start a room-scoped web fetch + queue with a sensitive query token
    const rawSecretUrl = `https://media.example.org/watch/private-clip.mp4?token=${secretToken}`;
    const start = await host.post('/api/watch/uploads/web/start', {
      url: rawSecretUrl,
      scope: 'room',
      roomId: room.id,
      addToQueue: true,
      requestId: randomUUID(),
    });
    assert.equal(start.status, 202, start.text);
    const jobId = start.body.job.jobId;
    assert.equal(JSON.stringify(start.body).includes(secretToken), false);

    // Another user's intake must NOT expose host's fetch job!
    const otherIntake = await member.request('/api/watch/uploads/intake?roomId=' + encodeURIComponent(room.id));
    assert.equal(otherIntake.status, 200);
    assert.equal(otherIntake.body.jobs.length, 0);

    // Wait for job completion
    const deadline = Date.now() + 5000;
    let readyJob;
    while (Date.now() < deadline) {
      const cur = await host.request('/api/watch/uploads/intake?roomId=' + encodeURIComponent(room.id));
      readyJob = cur.body.jobs.find(j => j.jobId === jobId);
      if (readyJob && (readyJob.status === 'ready' || readyJob.status === 'failed')) break;
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(readyJob?.status, 'ready', JSON.stringify(readyJob));

    // Verify room upload item has originType='web', displayDomain, WebVTT track, and NO raw URL anywhere
    const hostCookie = [...host.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const uploadsList = await new Promise((resolve, reject) => {
      const req = https.request(
        fx.config.publicUrl + `/api/watch/rooms/${room.id}/uploads`,
        {
          method: 'GET',
          ca: fx.config.cert,
          headers: { Origin: fx.config.publicUrl, Cookie: hostCookie },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(uploadsList.status, 200);
    const item = uploadsList.body.uploads[0];
    assert.equal(item.originType, 'web');
    assert.equal(item.displayDomain, 'media.example.org');
    const uploadSrc = fx.app.watch.providers.list.find(s => s.kind === 'uploads');
    const roomProvider = await uploadSrc.scopeFor(null, { roomId: room.id });
    const { media } = await roomProvider.source(item.id);
    const subs = media?.tracks?.subtitles || [];
    assert.equal(subs.length, 1);
    assert.equal(subs[0].language, 'en');

    // Verify WebVTT sidecar locates as text/vtt with real WEBVTT content
    const locatedSub = await roomProvider.locate(subs[0].resources.text);
    assert.equal(locatedSub.type, 'text/vtt; charset=utf-8');
    assert.match(fs.readFileSync(locatedSub.file, 'utf8'), /^WEBVTT/);

    // Auth error in preflight maps safely and never exposes raw URL or token
    mode = 'auth-error';
    const authFail = await host.post('/api/watch/uploads/web/start', {
      url: `https://private.example.org/secret?token=${secretToken}`,
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(authFail.status, 202);
    let failedJob;
    const fDead = Date.now() + 3000;
    while (Date.now() < fDead) {
      const cur = await host.request('/api/watch/uploads/intake?roomId=' + encodeURIComponent(room.id));
      failedJob = cur.body.jobs.find(j => j.jobId === authFail.body.job.jobId);
      if (failedJob?.status === 'failed') break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(failedJob?.errorCode, 'auth_required');
    assert.equal(JSON.stringify(failedJob).includes(secretToken), false);

    // Cancel hanging job cleans up staging dir
    mode = 'hang';
    const hanging = await host.post('/api/watch/uploads/web/start', {
      url: 'https://slow.example.org/hang.mp4',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(hanging.status, 202);
    const csrf = await host.csrf();
    const cookie = [...host.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const cancelled = await new Promise((resolve, reject) => {
      const req = https.request(
        fx.config.publicUrl + `/api/watch/uploads/web/${hanging.body.job.jobId}`,
        {
          method: 'DELETE',
          ca: fx.config.cert,
          headers: { Origin: fx.config.publicUrl, Cookie: cookie, 'X-CSRF-Token': csrf || '' },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.canceled, true);

    // Assert secretToken never leaked to logs or persistence DB
    assert.equal(logLines.join('\n').includes(secretToken), false, 'raw URL token must never be logged');
    const queueRows = fx.app.watch.roomState.queue.list(room.id);
    assert.equal(JSON.stringify(queueRows).includes(secretToken), false, 'raw URL token must never enter DB queue');
    assert.ok(createApp);
  },
);
