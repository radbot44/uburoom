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
const { silentLogger } = require('../server/logger');
const { validateSources } = require('../server/sources');
const { findBundledTool, findOnPath, findSiblingTool } = require('../server/media-tools');
const {
  isPublicAddress,
  classifyUploadUrl,
  validateWebUrlRules,
  compileWebUrlRules,
  checkWebUrlPolicy,
  isProxyTargetBlocked,
} = require('../server/sources/uploads/web-policy');
const { createJobProxy, runContainedProcess } = require('../server/sources/uploads/web-containment');
const { buildYtDlpArgs } = require('../server/sources/uploads/web-ingest');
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

test('validateWebUrlRules and checkWebUrlPolicy enforce domains, wildcards, paths, schemes, and blocklist precedence', () => {
  const validRules = validateWebUrlRules([
    '  vimeo.com  ',
    'vimeo.com',
    '*.sub.example.com',
    'archive.org/details',
    'twitch.tv/*/clip/*',
    'https://cdn.example.org/watch-party/?room=1',
  ]);
  assert.deepEqual(validRules, [
    'vimeo.com',
    '*.sub.example.com',
    'archive.org/details',
    'twitch.tv/*/clip/*',
    'https://cdn.example.org/watch-party/?room=1',
  ]);

  for (const bad of [
    [''],
    ['example.com with spaces'],
    ['user:pass@example.com'],
    ['https://example.com:8443/video'],
    ['ftp://example.com/video'],
    ['localhost'],
    ['127.0.0.1'],
    ['192.168.1.10'],
    ['*.1.1.1.1'],
    ['foo.*.example.com'],
    ['example.com/path#frag'],
  ]) {
    assert.throws(() => validateWebUrlRules(bad, 'test'), `${JSON.stringify(bad)} must be rejected`);
  }
  const tooMany = Array.from({ length: 257 }, (_, i) => `site${i}.example.com`);
  assert.throws(() => validateWebUrlRules(tooMany, 'test'));

  // Apex + subdomain matching without suffix spoofing
  assert.equal(checkWebUrlPolicy('https://vimeo.com/12345', { allowedUrls: ['vimeo.com'] }).allowed, true);
  assert.equal(checkWebUrlPolicy('https://www.vimeo.com/12345', { allowedUrls: ['vimeo.com'] }).allowed, true);
  const spoof = checkWebUrlPolicy('https://evilvimeo.com/12345', { allowedUrls: ['vimeo.com'] });
  assert.equal(spoof.allowed, false);
  assert.equal(spoof.code, 'url_not_allowed');

  // Subdomain-only rule (*.sub.example.com)
  assert.equal(
    checkWebUrlPolicy('https://a.sub.example.com/clip.mp4', { allowedUrls: ['*.sub.example.com'] }).allowed,
    true,
  );
  assert.equal(
    checkWebUrlPolicy('https://sub.example.com/clip.mp4', { allowedUrls: ['*.sub.example.com'] }).allowed,
    false,
  );

  // Path-prefix segment boundaries
  assert.equal(
    checkWebUrlPolicy('https://archive.org/details/clip', { allowedUrls: ['archive.org/details'] }).allowed,
    true,
  );
  assert.equal(
    checkWebUrlPolicy('https://archive.org/details', { allowedUrls: ['archive.org/details'] }).allowed,
    true,
  );
  assert.equal(
    checkWebUrlPolicy('https://archive.org/details2/clip', { allowedUrls: ['archive.org/details'] }).allowed,
    false,
  );

  // Linear wildcard path globs
  assert.equal(
    checkWebUrlPolicy('https://www.twitch.tv/streamer/clip/CoolClip123', {
      allowedUrls: ['twitch.tv/*/clip/*'],
    }).allowed,
    true,
  );
  assert.equal(
    checkWebUrlPolicy('https://www.twitch.tv/streamer/videos/123', {
      allowedUrls: ['twitch.tv/*/clip/*'],
    }).allowed,
    false,
  );

  // Scheme-pinned URL + query prefix
  assert.equal(
    checkWebUrlPolicy('https://cdn.example.org/watch-party/a.mp4?room=1&hd=1', {
      allowedUrls: ['https://cdn.example.org/watch-party/?room=1'],
    }).allowed,
    true,
  );
  assert.equal(
    checkWebUrlPolicy('http://cdn.example.org/watch-party/a.mp4?room=1', {
      allowedUrls: ['https://cdn.example.org/watch-party/?room=1'],
    }).allowed,
    false,
  );
  assert.equal(
    checkWebUrlPolicy('https://cdn.example.org/watch-party/a.mp4?room=2', {
      allowedUrls: ['https://cdn.example.org/watch-party/?room=1'],
    }).allowed,
    false,
  );

  // blocked_urls overrides allowed_urls
  const blockedWins = checkWebUrlPolicy('https://archive.org/details/spam/video.mp4', {
    allowedUrls: ['archive.org'],
    blockedUrls: ['archive.org/details/spam'],
  });
  assert.equal(blockedWins.allowed, false);
  assert.equal(blockedWins.code, 'url_blocked');
  assert.equal(
    checkWebUrlPolicy('https://archive.org/details/good/video.mp4', {
      allowedUrls: ['archive.org'],
      blockedUrls: ['archive.org/details/spam'],
    }).allowed,
    true,
  );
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

  // Verify createJobProxy blocks 302 redirects and CONNECT tunnels to blocked_urls while allowing CDN fetches
  const redirectUpstream = http.createServer((req, res) => {
    if (req.url === '/redir-banned') {
      res.writeHead(302, { Location: `http://banned.example.org:${upPort}/clip.mp4` });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end(Buffer.from('ok-cdn'));
  });
  await new Promise(r => redirectUpstream.listen(0, '127.0.0.1', r));
  t.after(() => redirectUpstream.close());
  const redirPort = redirectUpstream.address().port;

  const compiledBlocked = compileWebUrlRules(['banned.example.org']);
  const policyProxy = await createJobProxy({
    allowedPorts: new Set([upPort, redirPort, 443]),
    allowPrivateInTest: true,
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    isBlockedTarget: target => isProxyTargetBlocked(target, compiledBlocked),
  });
  t.after(() => policyProxy.close());

  const reqPolicyProxy = targetUrl =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: policyProxy.port,
          method: 'GET',
          path: targetUrl,
          headers: {
            'Proxy-Authorization': 'Basic ' + Buffer.from('uburoom:' + policyProxy.secret).toString('base64'),
          },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  // Allowed CDN domain passes
  const cdnOk = await reqPolicyProxy(`http://cdn-assets.other.org:${redirPort}/seg.ts`);
  assert.equal(cdnOk.status, 200);
  assert.equal(cdnOk.body, 'ok-cdn');

  // 302 redirect into blocked_urls domain is rejected with 403
  const redirBlocked = await reqPolicyProxy(`http://approved.example.org:${redirPort}/redir-banned`);
  assert.equal(redirBlocked.status, 403);
  assert.equal(policyProxy.getBlockedReason(), 'Blocked by server URL policy');

  // CONNECT tunnel to blocked_urls domain is rejected with 403
  const connectStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: policyProxy.port,
      method: 'CONNECT',
      path: 'sub.banned.example.org:443',
      headers: {
        'Proxy-Authorization': 'Basic ' + Buffer.from('uburoom:' + policyProxy.secret).toString('base64'),
      },
    });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(connectStatus, 403);
});

test(
  'web link intake is available cross-platform without bwrap and enforces allowed_urls/blocked_urls',
  tls,
  async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-policy-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
    const fx = await fixture(t, undefined, {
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
            web_links: {
              enabled: true,
              allow: 'members',
              max_item_mb: 128,
              max_duration_minutes: 10,
              allowed_urls: ['vimeo.com', 'archive.org'],
              blocked_urls: ['archive.org/details/spam'],
            },
          },
        ],
        { base: tmpDir, platform: process.platform, dataDirectory: tmpDir },
      ),
    });
    const host = fx.browser();
    await host.discord('host');
    const room = (await host.post('/api/watch/rooms', { name: 'Policy Room' })).body;

    // Cross-platform availability without bwrap (no webFetchRuntime override needed)
    const intake = await host.request('/api/watch/uploads/intake?roomId=' + encodeURIComponent(room.id));
    assert.equal(intake.status, 200);
    assert.equal(intake.body.webLinks.enabled, true);
    assert.equal(intake.body.webLinks.available, true);
    assert.equal(intake.body.webLinks.canFetch, true);

    // Classify approved domain -> valid & canFetch
    const okClassify = await host.post('/api/watch/uploads/classify', {
      url: 'https://www.vimeo.com/123456',
      roomId: room.id,
    });
    assert.equal(okClassify.status, 200);
    assert.equal(okClassify.body.kind, 'web');
    assert.equal(okClassify.body.valid, true);
    assert.equal(okClassify.body.canFetch, true);

    // Classify non-whitelisted URL -> disabled with clear reason and zero raw URL leak
    const notAllowedClassify = await host.post('/api/watch/uploads/classify', {
      url: 'https://other.example.org/secret-path/clip.mp4?token=TOPSECRET',
      roomId: room.id,
    });
    assert.equal(notAllowedClassify.status, 200);
    assert.equal(notAllowedClassify.body.kind, 'web');
    assert.equal(notAllowedClassify.body.valid, false);
    assert.equal(notAllowedClassify.body.canFetch, false);
    assert.equal(notAllowedClassify.body.code, 'url_not_allowed');
    assert.equal(JSON.stringify(notAllowedClassify.body).includes('TOPSECRET'), false);

    // Classify blacklisted path under allowed domain -> blocked wins
    const blockedClassify = await host.post('/api/watch/uploads/classify', {
      url: 'https://archive.org/details/spam/secret.mp4?token=TOPSECRET',
      roomId: room.id,
    });
    assert.equal(blockedClassify.status, 200);
    assert.equal(blockedClassify.body.valid, false);
    assert.equal(blockedClassify.body.code, 'url_blocked');
    assert.equal(JSON.stringify(blockedClassify.body).includes('TOPSECRET'), false);

    // Start rejects blacklisted and non-whitelisted URLs with 403 and zero raw URL leak
    const startBlocked = await host.post('/api/watch/uploads/web/start', {
      url: 'https://archive.org/details/spam/secret.mp4?token=TOPSECRET',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(startBlocked.status, 403);
    assert.equal(JSON.stringify(startBlocked.body).includes('TOPSECRET'), false);

    const startNotAllowed = await host.post('/api/watch/uploads/web/start', {
      url: 'https://other.example.org/secret-path/clip.mp4?token=TOPSECRET',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(startNotAllowed.status, 403);
    assert.equal(JSON.stringify(startNotAllowed.body).includes('TOPSECRET'), false);
  },
);

test(
  'webIngest single-pass end-to-end: before_dl metadata, VTT sidecar, match-filter & ffprobe duration, zero URL leaks, cancel',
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

    let mode = 'success'; // 'success' | 'hang' | 'auth-error' | 'live-reject' | 'duration-reject' | 'unknown-duration'
    let lastArgs = [];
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
          allowPrivateInTest: false,
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          ytDlpPath: process.execPath,
          runner: async (_binPath, args, { stagingDir, signal, onStdoutLine }) => {
            lastArgs = args;
            const outIdx = args.indexOf('-o');
            const template = outIdx >= 0 ? args[outIdx + 1] : path.join(stagingDir, 'job.%(ext)s');
            const prefix = template.replace('.%(ext)s', '');
            const printIdx = args.indexOf('--print-to-file');
            const metaFile = printIdx >= 0 ? args[printIdx + 2] : '';

            if (mode === 'auth-error') {
              return { code: 1, stdout: '', stderr: 'HTTP Error 401: Private video - sign in to watch' };
            }
            if (mode === 'live-reject') {
              return {
                code: 101,
                stdout:
                  '[download] vid_live does not pass filter (!is_live & live_status !=? is_upcoming), skipping ..',
                stderr: '',
              };
            }
            if (mode === 'duration-reject') {
              return {
                code: 101,
                stdout: '[download] vid_long does not pass filter (duration <=? 600), skipping ..',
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
            if (metaFile && mode === 'success') {
              fs.writeFileSync(
                metaFile,
                JSON.stringify({
                  id: 'vid1',
                  title: 'Fetched Fixture Clip',
                  extractor_key: 'Generic',
                  duration: 2,
                  filesize_approx: sampleBytes.length,
                  is_live: false,
                }) + '\n',
              );
            }
            onStdoutLine?.('[download]  50.0% of 1.00MiB at 500.00KiB/s ETA 00:01');
            fs.writeFileSync(`${prefix}.mp4`, sampleBytes);
            if (mode === 'success') {
              fs.writeFileSync(`${prefix}.en.vtt`, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello world\n');
            }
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

    const waitForJob = async id => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const cur = await host.request('/api/watch/uploads/intake?roomId=' + encodeURIComponent(room.id));
        const found = cur.body.jobs.find(j => j.jobId === id);
        if (found && (found.status === 'ready' || found.status === 'failed')) return found;
        await new Promise(r => setTimeout(r, 25));
      }
      return null;
    };

    const readyJob = await waitForJob(jobId);
    assert.equal(readyJob?.status, 'ready', JSON.stringify(readyJob));
    assert.equal(readyJob?.title, 'Fetched Fixture Clip');

    // Verify single-pass hardened yt-dlp CLI arguments
    assert.ok(lastArgs.includes('--proxy'));
    assert.ok(lastArgs.includes('--break-on-reject'));
    assert.ok(lastArgs.includes('--match-filter'));
    assert.ok(lastArgs.includes('--print-to-file'));
    assert.ok(lastArgs.includes('m3u8:native'));
    assert.equal(lastArgs.includes('--dump-single-json'), false);

    // Verify room upload item has originType='web', displayDomain, extractor, WebVTT track, and NO raw URL anywhere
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

    // --match-filter live rejection maps to live_unsupported
    mode = 'live-reject';
    const liveFail = await host.post('/api/watch/uploads/web/start', {
      url: 'https://live.example.org/stream',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(liveFail.status, 202);
    assert.equal((await waitForJob(liveFail.body.job.jobId))?.errorCode, 'live_unsupported');

    // --match-filter duration rejection maps to duration_exceeded
    mode = 'duration-reject';
    const durFail = await host.post('/api/watch/uploads/web/start', {
      url: 'https://long.example.org/movie.mp4',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(durFail.status, 202);
    assert.equal((await waitForJob(durFail.body.job.jobId))?.errorCode, 'duration_exceeded');

    // Direct .mp4 with unknown pre-download duration is caught by ffprobe when over limit
    mode = 'unknown-duration';
    const origMaxMin = uploadSrc.sourceConfig.webLinks.maxDurationMinutes;
    uploadSrc.sourceConfig.webLinks.maxDurationMinutes = 0.01; // 0.6s < 2s synthetic mp4
    try {
      const probeDurFail = await host.post('/api/watch/uploads/web/start', {
        url: 'https://direct.example.org/clip.mp4',
        scope: 'room',
        roomId: room.id,
      });
      assert.equal(probeDurFail.status, 202);
      assert.equal((await waitForJob(probeDurFail.body.job.jobId))?.errorCode, 'duration_exceeded');
    } finally {
      uploadSrc.sourceConfig.webLinks.maxDurationMinutes = origMaxMin;
    }

    // Auth error maps safely and never exposes raw URL or token
    mode = 'auth-error';
    const authFail = await host.post('/api/watch/uploads/web/start', {
      url: `https://private.example.org/secret?token=${secretToken}`,
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(authFail.status, 202);
    const failedJob = await waitForJob(authFail.body.job.jobId);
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
  },
);

test(
  'real yt-dlp fetches a local HLS-only (.m3u8) stream through createJobProxy using buildYtDlpArgs',
  { skip: !findOnPath('yt-dlp') || !(findBundledTool('ffmpeg') || findOnPath('ffmpeg')) },
  async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-hls-ytdlp-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const hlsDir = path.join(tmpDir, 'hls');
    const stagingDir = path.join(tmpDir, 'staging');
    fs.mkdirSync(hlsDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });

    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const ytDlp = findOnPath('yt-dlp');
    const mp4 = makeSyntheticMp4(tmpDir, 'hls-src.mp4', 2);
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        mp4,
        '-c',
        'copy',
        '-f',
        'hls',
        '-hls_time',
        '1',
        '-hls_list_size',
        '0',
        '-hls_segment_filename',
        path.join(hlsDir, 'seg%d.ts'),
        path.join(hlsDir, 'index.m3u8'),
      ],
      { windowsHide: true },
    );

    const server = http.createServer((req, res) => {
      const name = path.basename(String(req.url || '/').split('?')[0]);
      const full = path.join(hlsDir, name);
      if (!fs.existsSync(full)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      });
      fs.createReadStream(full).pipe(res);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const hlsPort = server.address().port;

    const proxy = await createJobProxy({
      allowedPorts: new Set([hlsPort]),
      allowPrivateInTest: true,
    });
    t.after(() => proxy.close());

    const metaFile = path.join(stagingDir, 'hlsjob.meta.json');
    const outTemplate = path.join(stagingDir, 'hlsjob.%(ext)s');
    const args = buildYtDlpArgs({
      proxyUrl: proxy.proxyUrl,
      maxItemBytes: 16 * 1024 * 1024,
      maxDurationSeconds: 60,
      metaFile,
      outTemplate,
      ffmpeg,
      url: `http://127.0.0.1:${hlsPort}/index.m3u8`,
    });

    const result = await runContainedProcess(ytDlp, args, {
      stagingDir,
      proxy,
      timeoutMs: 30000,
    });
    // yt-dlp exits 0 or 101 (MaxDownloadsReached) once --max-downloads 1 completes.
    assert.ok(
      result.code === 0 || result.code === 101,
      `yt-dlp failed (${result.code}): ${result.stderr}\n${result.stdout}`,
    );
    assert.ok(proxy.getRequests() >= 2, 'HLS playlist and segments must traverse createJobProxy');
    assert.ok(fs.existsSync(metaFile), 'before_dl metadata file must be written');
    const produced = fs.readdirSync(stagingDir).find(f => f.startsWith('hlsjob.') && !f.endsWith('.meta.json'));
    assert.ok(produced, `expected fetched HLS video file in ${stagingDir}`);
    assert.ok(fs.statSync(path.join(stagingDir, produced)).size > 0);
  },
);
