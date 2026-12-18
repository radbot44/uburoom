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
const { buildYtDlpArgs, buildYtDlpProbeArgs, createWebIngest } = require('../server/sources/uploads/web-ingest');
const { parseHlsMediaPlaylist, parseSidx } = require('../server/container-index');
const { fixture } = require('./helpers/account-app');

const tls = { skip: !fs.existsSync(path.join(__dirname, '../certs/server-cert.pem')) };

function makeSyntheticMp4(dir, name = 'web.mp4', durationSec = 2, { gop } = {}) {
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
      ...(gop ? ['-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0'] : []),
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

test('simultaneous link saves share one storage budget and release it on cancellation', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-quota-'));
  const staging = path.join(directory, '_staging');
  const budget = 4 * 1024 ** 3;
  const manager = createWebIngest({
    directory,
    store: { inProgress: new Map(), usedBytes: () => manager.reservedBytes() },
    source: {
      maxTotalBytes: budget,
      webLinks: { enabled: true, allow: 'members', maxItemBytes: budget, maxDurationMinutes: 60 },
      library: { enabled: true, allow: 'members' },
    },
    pipeline: { av1: { ffprobe: 'fixture', ffmpeg: 'fixture' } },
    webFetchRuntime: {
      ytDlpPath: 'fixture',
      runner: async (_bin, _args, { signal }) => {
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { code: 1, stdout: '', stderr: 'Cancelled' };
      },
    },
  });
  const start = userId =>
    manager.startJob({ actor: { userId }, tier: 'members', url: `https://example.org/${userId}.mp4`, scope: 'saved' });
  async function drained() {
    const deadline = Date.now() + 3000;
    while (fs.readdirSync(staging).length && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(fs.readdirSync(staging), []);
    assert.equal(manager.reservedBytes(), 0);
  }
  t.after(async () => {
    await manager.close();
    try {
      await drained();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  const results = await Promise.allSettled([start('alice'), start('bob')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected')?.reason.status, 507);
  assert.equal(manager.reservedBytes(), budget);
  const [job] = manager.inProgress.values();
  assert.deepEqual(fs.readdirSync(staging), [job.id]);
  await assert.rejects(start('carol'), { status: 507 });
  await manager.cancelOrDismiss(job.id, { userId: job.userId });
  await drained();
  await start('carol');
  assert.equal(manager.reservedBytes(), budget);
});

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

test('the transfer request budget includes requests made during metadata discovery', async t => {
  const upstream = http.createServer((_req, res) => res.end('x'));
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address().port;
  const proxy = await createJobProxy({
    maxRequests: 1,
    maxBytes: 16,
    allowPrivateInTest: true,
    allowedPorts: new Set([port]),
  });
  t.after(async () => {
    await proxy.close();
    await new Promise(resolve => upstream.close(resolve));
  });
  const request = () =>
    new Promise((resolve, reject) => {
      http
        .get(
          {
            host: '127.0.0.1',
            port: proxy.port,
            agent: false,
            path: `http://127.0.0.1:${port}/clip`,
            headers: { 'Proxy-Authorization': 'Basic ' + Buffer.from('uburoom:' + proxy.secret).toString('base64') },
          },
          res => {
            res.resume();
            resolve(res.statusCode);
          },
        )
        .on('error', reject);
    });
  assert.equal(await request(), 200);
  proxy.increaseRequestLimit(2);
  assert.equal(await request(), 200);
  assert.equal(proxy.getRequests(), 2);
  const stopped = await request().catch(error => {
    if (error.code !== 'ECONNRESET') throw error;
    return error.code;
  });
  assert.ok(stopped === 429 || stopped === 'ECONNRESET');
  proxy.increaseRequestLimit(100);
  assert.equal(await request(), 403, 'a stopped job cannot reopen its proxy');
  assert.equal(proxy.getLimitReason(), 'Too many network requests');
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
  'web ingest validates metadata before download and keeps final verification, captions, privacy and cancellation',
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
    let preflightArgs = [];
    let extractedWith;
    let downloadCalls = 0;
    const budgetIncreases = [];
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
          runner: async (_binPath, args, { proxy, signal, onStdoutLine }) => {
            if (args.includes('--dump-single-json')) {
              preflightArgs = args;
              extractedWith = proxy;
              const increase = proxy.increaseRequestLimit;
              proxy.increaseRequestLimit = limit => {
                budgetIncreases.push(limit);
                increase(limit);
              };
              if (mode === 'auth-error') {
                return { code: 1, stdout: '', stderr: 'HTTP Error 401: Private video - sign in to watch' };
              }
              return {
                code: 0,
                stderr: '',
                stdout: JSON.stringify({
                  id: 'vid1',
                  title: 'Fetched Fixture Clip',
                  extractor_key: 'Generic',
                  duration: mode === 'duration-reject' ? 601 : mode === 'unknown-duration' ? undefined : 2,
                  is_live: mode === 'live-reject',
                  filesize_approx: sampleBytes.length,
                  url: args.at(-1),
                  webpage_url: args.at(-1),
                  protocol: mode === 'success' ? 'm3u8_native' : 'https',
                  ext: 'mp4',
                  vcodec: 'avc1',
                }),
              };
            }
            downloadCalls++;
            assert.equal(proxy, extractedWith, 'preflight and download share the byte and request budget');
            lastArgs = args;
            const prefix = args[args.indexOf('-o') + 1].replace('.%(ext)s', '');
            const infoFile = args[args.indexOf('--load-info-json') + 1];
            assert.ok(infoFile && fs.existsSync(infoFile));
            assert.equal(JSON.parse(fs.readFileSync(infoFile, 'utf8')).webpage_url, undefined);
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

    assert.ok(preflightArgs.includes('--simulate'));
    assert.ok(lastArgs.includes('--proxy'));
    assert.ok(lastArgs.includes('--break-on-reject'));
    assert.ok(lastArgs.includes('--match-filter'));
    assert.ok(lastArgs.includes('--load-info-json'));
    assert.ok(lastArgs.includes('m3u8:native'));
    assert.equal(lastArgs.includes('--dump-single-json'), false);
    assert.deepEqual(budgetIncreases, [251]);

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

    // Invalid preflight results never reach the transfer.
    const downloadsBeforeReject = downloadCalls;
    mode = 'live-reject';
    const liveFail = await host.post('/api/watch/uploads/web/start', {
      url: 'https://live.example.org/stream',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(liveFail.status, 202);
    assert.equal((await waitForJob(liveFail.body.job.jobId))?.errorCode, 'live_unsupported');

    mode = 'duration-reject';
    const durFail = await host.post('/api/watch/uploads/web/start', {
      url: 'https://long.example.org/movie.mp4',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(durFail.status, 202);
    assert.equal((await waitForJob(durFail.body.job.jobId))?.errorCode, 'duration_exceeded');
    assert.equal(downloadCalls, downloadsBeforeReject);
    assert.deepEqual(budgetIncreases, [251]);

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
  'real yt-dlp discovers and downloads a local HLS-only stream through the same proxy',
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

    const infoFile = path.join(stagingDir, 'source.json');
    const outTemplate = path.join(stagingDir, 'hlsjob.%(ext)s');
    const context = { stagingDir, proxy, timeoutMs: 30000 };
    const probe = await runContainedProcess(
      ytDlp,
      buildYtDlpProbeArgs({
        proxyUrl: proxy.proxyUrl,
        ffmpeg,
        url: `http://127.0.0.1:${hlsPort}/index.m3u8`,
      }),
      context,
    );
    assert.equal(probe.code, 0, probe.stderr);
    const info = JSON.parse(probe.stdout);
    assert.match(info.protocol, /^m3u8/);
    delete info.formats;
    delete info.webpage_url;
    fs.writeFileSync(infoFile, JSON.stringify(info));
    const requestsAtPreflight = proxy.getRequests();
    const args = buildYtDlpArgs({
      proxyUrl: proxy.proxyUrl,
      maxItemBytes: 16 * 1024 * 1024,
      maxDurationSeconds: 60,
      outTemplate,
      ffmpeg,
      infoFile,
    });

    const result = await runContainedProcess(ytDlp, args, context);
    // yt-dlp exits 0 or 101 (MaxDownloadsReached) once --max-downloads 1 completes.
    assert.ok(
      result.code === 0 || result.code === 101,
      `yt-dlp failed (${result.code}): ${result.stderr}\n${result.stdout}`,
    );
    assert.ok(requestsAtPreflight >= 1 && proxy.getRequests() > requestsAtPreflight, 'the proxy observes both phases');
    const produced = fs.readdirSync(stagingDir).find(f => f.startsWith('hlsjob.') && f.endsWith('.mp4'));
    assert.ok(produced, `expected fetched HLS video file in ${stagingDir}`);
    assert.ok(fs.statSync(path.join(stagingDir, produced)).size > 0);
  },
);

test('parseHlsMediaPlaylist parses VOD MPEG-TS playlists and rejects live, encrypted, master, or fMP4 playlists', () => {
  const vod = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXTINF:3.5,',
    'seg0.ts',
    '#EXTINF:4.0,',
    'seg1.ts',
    '#EXTINF:2.5,',
    'seg2.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsed = parseHlsMediaPlaylist(vod);
  assert.ok(parsed);
  assert.equal(parsed.duration, 10);
  assert.equal(parsed.targetDuration, 4);
  assert.equal(parsed.segments.length, 3);
  assert.equal(parsed.index.secondsFor(0), 0);
  assert.equal(parsed.index.secondsFor(3500), 3.5);
  assert.equal(parsed.index.secondsFor(7500), 7.5);
  assert.equal(parsed.index.secondsFor(10000), 10);

  // Reject live (no ENDLIST), master, encrypted, discontinuity, and fMP4 MAP
  assert.equal(parseHlsMediaPlaylist(vod.replace('#EXT-X-ENDLIST', '')), undefined);
  assert.equal(
    parseHlsMediaPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n#EXT-X-ENDLIST\n'),
    undefined,
  );
  assert.equal(
    parseHlsMediaPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST\n'),
    undefined,
  );
  assert.equal(
    parseHlsMediaPlaylist('#EXTM3U\n#EXTINF:2,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST\n'),
    undefined,
  );
  assert.equal(
    parseHlsMediaPlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\na.m4s\n#EXT-X-ENDLIST\n'),
    undefined,
  );
});

async function waitUntil(check, timeoutMs = 15000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return null;
}

test(
  'direct indexed MP4 web link plays while downloading, enforces seek limits and frontier hold/resume, and completes in place',
  tls,
  async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-mp4-prog-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sampleMp4 = makeSyntheticMp4(tmpDir, 'long-clip.mp4', 16);
    const sampleBytes = fs.readFileSync(sampleMp4);
    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');

    let releaseSecondHalf;
    const secondHalfGate = new Promise(resolve => {
      releaseSecondHalf = resolve;
    });
    let nowMs = 1_700_000_000_000;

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
        uploadsNow: () => nowMs,
        webFetchRuntime: {
          available: true,
          allowPrivateInTest: false,
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          ytDlpPath: process.execPath,
          runner: async (_binPath, args, { signal }) => {
            if (args.includes('--dump-single-json')) {
              return {
                code: 0,
                stderr: '',
                stdout: JSON.stringify({
                  id: 'mp4prog',
                  title: 'Progressive Direct MP4',
                  extractor_key: 'Generic',
                  duration: 16,
                  is_live: false,
                  filesize: sampleBytes.length,
                  url: args.at(-1),
                  webpage_url: args.at(-1),
                  protocol: 'https',
                  ext: 'mp4',
                  vcodec: 'avc1.64001e',
                  acodec: 'mp4a.40.2',
                }),
              };
            }
            const outPath = args[args.indexOf('-o') + 1].replace('.%(ext)s', '.mp4');
            assert.ok(args.includes('--no-part') && args.includes('--fixup'));
            // Write first 65% in three fast steps so IngestTracker measures high throughput and crosses 8s readiness
            const cut1 = Math.floor(sampleBytes.length * 0.25);
            const cut2 = Math.floor(sampleBytes.length * 0.45);
            const cut3 = Math.floor(sampleBytes.length * 0.68);
            fs.writeFileSync(outPath, sampleBytes.subarray(0, cut1));
            await new Promise(r => setTimeout(r, 260));
            nowMs += 1100;
            fs.appendFileSync(outPath, sampleBytes.subarray(cut1, cut2));
            await new Promise(r => setTimeout(r, 260));
            nowMs += 1100;
            fs.appendFileSync(outPath, sampleBytes.subarray(cut2, cut3));
            // Pause before the tail arrives so we can play, seek-test, hold at frontier, and open a live reader
            await Promise.race([
              secondHalfGate,
              new Promise((_, reject) =>
                signal?.addEventListener(
                  'abort',
                  () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
                  {
                    once: true,
                  },
                ),
              ),
            ]);
            nowMs += 1100;
            fs.appendFileSync(outPath, sampleBytes.subarray(cut3));
            return { code: 0, stdout: '', stderr: '' };
          },
        },
      },
    );

    const host = fx.browser();
    await host.discord('host');
    const room = (await host.post('/api/watch/rooms', { name: 'Progressive MP4 Room' })).body;
    const roomObj = fx.app.watch.rooms.get(room.id);
    const hostActor = { userId: roomObj.ownerId, name: 'Host' };
    await fx.app.watch.join(roomObj, hostActor, randomUUID());

    const start = await host.post('/api/watch/uploads/web/start', {
      url: 'https://cdn.example.org/movies/progressive.mp4',
      scope: 'room',
      roomId: room.id,
    });
    assert.equal(start.status, 202, start.text);
    const jobId = start.body.job.jobId;
    assert.equal(start.body.job.queueEntryId, undefined);

    // Queue the in-progress web link AFTER starting (before it is playable)
    const queuedAfterStart = await host.post(`/api/watch/uploads/web/${jobId}/queue`, { roomId: room.id });
    assert.equal(queuedAfterStart.status, 200, JSON.stringify(queuedAfterStart.body));
    let entryId = queuedAfterStart.body.queueEntryId;
    assert.ok(entryId, 'post-start queue attach should return queueEntryId');
    // Re-attaching is idempotent
    const queuedAgain = await host.post(`/api/watch/uploads/web/${jobId}/queue`, { roomId: room.id });
    assert.equal(queuedAgain.status, 200);
    assert.equal(queuedAgain.body.queueEntryId, entryId);
    assert.equal(queuedAgain.body.alreadyQueued, true);

    // Wait for queue entry to promote to 'arriving' BEFORE download completes
    const arrivingRow = await waitUntil(() => {
      const row = fx.app.watch.roomState.queue.getEntry(entryId);
      return row?.uploadState === 'arriving' ? row : null;
    });
    assert.ok(arrivingRow, 'web link should promote to arriving while still downloading');
    assert.equal(arrivingRow.title, 'Progressive Direct MP4');

    const removed = await fx.app.hub.dispatch(hostActor, {
      roomId: room.id,
      action: 'queue.remove',
      args: { entryId },
    });
    assert.equal(removed.status, 'applied', JSON.stringify(removed));
    const intake = await host.request('/api/watch/uploads/intake?roomId=' + room.id);
    assert.equal(intake.body.jobs.find(job => job.jobId === jobId).queueEntryId, undefined);
    const readded = await host.post(`/api/watch/uploads/web/${jobId}/queue`, { roomId: room.id });
    assert.equal(readded.status, 200, readded.text);
    assert.notEqual(readded.body.queueEntryId, entryId);
    entryId = readded.body.queueEntryId;
    assert.equal(fx.app.watch.roomState.queue.getEntry(entryId).uploadState, 'arriving');

    // Load the arriving entry into the room via queue.playEntry
    const uploadSrc = fx.app.watch.providers.list.find(s => s.kind === 'uploads');
    const roomProvider = await uploadSrc.scopeFor(null, { roomId: room.id });
    const playRes = await fx.app.hub.dispatch(hostActor, {
      roomId: room.id,
      action: 'queue.playEntry',
      args: { entryId },
    });
    assert.equal(playRes.status, 'applied', JSON.stringify(playRes));
    assert.ok(roomObj.media?.ingest?.live, 'loaded room media must expose live ingest');
    const horizon = roomObj.media.ingest.playableDuration();
    assert.ok(horizon >= 8 && horizon < 16, `expected partial horizon between 8s and 16s, got ${horizon}`);

    // Seek past horizon - 2s is refused by admitIngest
    const seekTooFar = await fx.app.hub.dispatch(hostActor, {
      roomId: room.id,
      action: 'media.seek.absolute',
      args: { seconds: 15 },
    });
    assert.equal(seekTooFar.status, 'unavailable');
    assert.match(seekTooFar.message, /still arriving/i);

    // Trigger room hold at frontier by placing playhead within HOLD_MARGIN of horizon while playing
    await fx.app.watch.inRoom(roomObj, () => {
      roomObj.state.paused = false;
      roomObj.position = Math.max(0, horizon - 1);
      roomObj.changedAt = fx.app.watch.clock.now();
      fx.app.watch.reviewIngest(roomObj);
    });
    assert.ok(roomObj.ingestHold, 'room must hold when playhead reaches arriving frontier');
    assert.equal(roomObj.state.paused, true);

    // Open a ranged stream covering the whole file BEFORE completion; it must survive completion in place
    const liveRes = await roomProvider.request(roomObj.media.sourceStart, {
      headers: { Range: `bytes=0-${sampleBytes.length - 1}` },
    });
    assert.equal(liveRes.status, 206);
    const streamedPromise = liveRes.arrayBuffer().then(buf => Buffer.from(buf));

    // Release the rest of the download -> completes in place, releases hold, commits uploads_items
    releaseSecondHalf();
    const readyRow = await waitUntil(() => {
      const row = fx.app.watch.roomState.queue.getEntry(entryId);
      return row && !row.uploadState ? row : null;
    });
    assert.ok(readyRow, 'queue entry should transition from arriving to ready');
    assert.equal(readyRow.state, 'current');
    assert.equal(roomObj.media.ingest.live, false);
    assert.equal(roomObj.ingestHold, undefined, 'room hold must release upon completion');

    const streamed = await streamedPromise;
    assert.deepEqual(streamed, sampleBytes, 'active reader must read exact complete file across rename');

    // Finalized file is committed to uploads_items and readyEntry
    const committed = await roomProvider.details(jobId);
    assert.equal(committed.id, jobId);
  },
);

test(
  'cancelling a playing progressive web link unloads the room with a truthful error and cleans up staging',
  tls,
  async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-cancel-prog-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sampleMp4 = makeSyntheticMp4(tmpDir, 'cancel-clip.mp4', 16);
    const sampleBytes = fs.readFileSync(sampleMp4);
    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
    let nowMs = 1_700_000_000_000;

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
        uploadsNow: () => nowMs,
        webFetchRuntime: {
          available: true,
          allowPrivateInTest: false,
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          ytDlpPath: process.execPath,
          runner: async (_binPath, args, { signal }) => {
            if (args.includes('--dump-single-json')) {
              return {
                code: 0,
                stderr: '',
                stdout: JSON.stringify({
                  id: 'mp4cancel',
                  title: 'Cancellable Web Video',
                  extractor_key: 'Generic',
                  duration: 16,
                  is_live: false,
                  filesize: sampleBytes.length,
                  url: args.at(-1),
                  webpage_url: args.at(-1),
                  protocol: 'https',
                  ext: 'mp4',
                  vcodec: 'avc1.64001e',
                  acodec: 'mp4a.40.2',
                }),
              };
            }
            const outPath = args[args.indexOf('-o') + 1].replace('.%(ext)s', '.mp4');
            const cut1 = Math.floor(sampleBytes.length * 0.25);
            const cut2 = Math.floor(sampleBytes.length * 0.45);
            const cut3 = Math.floor(sampleBytes.length * 0.68);
            fs.writeFileSync(outPath, sampleBytes.subarray(0, cut1));
            await new Promise(r => setTimeout(r, 260));
            nowMs += 1100;
            fs.appendFileSync(outPath, sampleBytes.subarray(cut1, cut2));
            await new Promise(r => setTimeout(r, 260));
            nowMs += 1100;
            fs.appendFileSync(outPath, sampleBytes.subarray(cut2, cut3));
            await new Promise((_resolve, reject) => {
              signal?.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
                { once: true },
              );
            });
            return { code: 1, stdout: '', stderr: 'Aborted' };
          },
        },
      },
    );

    const host = fx.browser();
    await host.discord('host');
    const room = (await host.post('/api/watch/rooms', { name: 'Cancel Progressive Room' })).body;
    const roomObj = fx.app.watch.rooms.get(room.id);
    const hostActor = { userId: roomObj.ownerId, name: 'Host' };
    await fx.app.watch.join(roomObj, hostActor, randomUUID());

    const start = await host.post('/api/watch/uploads/web/start', {
      url: 'https://cdn.example.org/movies/cancel-me.mp4',
      scope: 'room',
      roomId: room.id,
      addToQueue: true,
      requestId: randomUUID(),
    });
    assert.equal(start.status, 202);
    const jobId = start.body.job.jobId;
    const entryId = start.body.job.queueEntryId;

    assert.ok(
      await waitUntil(() => fx.app.watch.roomState.queue.getEntry(entryId)?.uploadState === 'arriving'),
      'job should become arriving',
    );
    const playRes = await fx.app.hub.dispatch(hostActor, {
      roomId: room.id,
      action: 'queue.playEntry',
      args: { entryId },
    });
    assert.equal(playRes.status, 'applied');
    assert.ok(roomObj.media?.ingest?.live);

    // Cancel while playing
    const csrf = await host.csrf();
    const cookie = [...host.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const cancelRes = await new Promise((resolve, reject) => {
      const req = https.request(
        fx.config.publicUrl + `/api/watch/uploads/web/${jobId}`,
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
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.canceled, true);

    // Room must unload with truthful error and queue entry must move to history/failed
    const unloaded = await waitUntil(() => !roomObj.media && roomObj.autoplayError);
    assert.ok(unloaded, 'room must unload when playing web link is cancelled');
    assert.match(roomObj.autoplayError, /cancelled/i);
    const failedRow = fx.app.watch.roomState.queue.getEntry(entryId);
    assert.equal(failedRow?.state, 'history');
    assert.equal(failedRow?.uploadState, 'failed');

    // Staging directory must be cleaned up and no committed entry exists
    const stagingPath = path.join(tmpDir, 'saved-uploads', 'source-uploads', '_staging', jobId);
    assert.ok(await waitUntil(() => !fs.existsSync(stagingPath)), 'staging directory must be removed');
    const uploadSrc = fx.app.watch.providers.list.find(s => s.kind === 'uploads');
    assert.equal(uploadSrc.roomUploads.entries.has(jobId), false);
  },
);

test(
  'progressive DASH web link plays while downloading, stays pinned across merge, and cleans up after unload',
  tls,
  async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-dash-prog-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
    const srcMp4 = makeSyntheticMp4(tmpDir, 'dash-src.mp4', 12, { gop: 24 });
    const videoDashPath = path.join(tmpDir, 'dash-video.mp4');
    const audioDashPath = path.join(tmpDir, 'dash-audio.m4a');
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-v',
        'error',
        '-i',
        srcMp4,
        '-an',
        '-c:v',
        'copy',
        '-movflags',
        '+global_sidx+empty_moov+frag_keyframe+default_base_moof',
        '-frag_duration',
        '1000000',
        videoDashPath,
      ],
      { windowsHide: true },
    );
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-v',
        'error',
        '-i',
        srcMp4,
        '-vn',
        '-c:a',
        'copy',
        '-movflags',
        '+global_sidx+empty_moov+frag_keyframe+default_base_moof',
        '-frag_duration',
        '1000000',
        audioDashPath,
      ],
      { windowsHide: true },
    );
    const videoBytes = fs.readFileSync(videoDashPath);
    const audioBytes = fs.readFileSync(audioDashPath);
    const videoSidx = parseSidx(videoBytes, videoBytes.length);
    const audioSidx = parseSidx(audioBytes, audioBytes.length);
    assert.ok(videoSidx && audioSidx, 'synthetic DASH fixtures must have sidx');
    const { dashProgress } = require('./helpers/dash-progress');
    const writePrefix = dashProgress(
      t,
      [3, 6, 9].map(i => ({
        video: videoSidx.segments[Math.min(videoSidx.segments.length - 2, i)].offset,
        audio: audioSidx.segments[Math.min(audioSidx.segments.length - 2, i)].offset,
      })),
    );

    let releaseTail;
    const tailGate = new Promise(resolve => {
      releaseTail = resolve;
    });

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
        webFetchRuntime: {
          available: true,
          allowPrivateInTest: false,
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          ytDlpPath: process.execPath,
          runner: async (_binPath, args, { signal }) => {
            if (args.includes('--dump-single-json')) {
              return {
                code: 0,
                stderr: '',
                stdout: JSON.stringify({
                  id: 'dash1',
                  title: 'Progressive DASH Clip',
                  extractor_key: 'Generic',
                  duration: 12,
                  is_live: false,
                  webpage_url: args.at(-1),
                  requested_formats: [
                    {
                      format_id: 'v1',
                      protocol: 'https',
                      url: 'https://cdn.example.org/dash/video.mp4',
                      ext: 'mp4',
                      vcodec: 'avc1.64001e',
                      acodec: 'none',
                      width: 320,
                      height: 180,
                      filesize: videoBytes.length,
                    },
                    {
                      format_id: 'a1',
                      protocol: 'https',
                      url: 'https://cdn.example.org/dash/audio.m4a',
                      ext: 'm4a',
                      vcodec: 'none',
                      acodec: 'mp4a.40.2',
                      filesize: audioBytes.length,
                    },
                  ],
                }),
              };
            }
            const fmt = args[args.indexOf('--format') + 1];
            const outPath = args[args.indexOf('-o') + 1];
            const data = fmt === 'v1' ? videoBytes : audioBytes;
            const split = await writePrefix(fmt === 'v1' ? 'video' : 'audio', outPath, data, signal);
            await Promise.race([
              tailGate,
              new Promise((_, reject) =>
                signal?.addEventListener(
                  'abort',
                  () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
                  {
                    once: true,
                  },
                ),
              ),
            ]);
            fs.appendFileSync(outPath, data.subarray(split));
            return { code: 0, stdout: '', stderr: '' };
          },
        },
      },
    );

    const host = fx.browser();
    await host.discord('host');
    const room = (await host.post('/api/watch/rooms', { name: 'Progressive DASH Room' })).body;

    const start = await host.post('/api/watch/uploads/web/start', {
      url: 'https://cdn.example.org/watch/dash-clip',
      scope: 'room',
      roomId: room.id,
      addToQueue: true,
      requestId: randomUUID(),
    });
    assert.equal(start.status, 202);
    const jobId = start.body.job.jobId;
    const entryId = start.body.job.queueEntryId;

    assert.ok(
      await waitUntil(() => fx.app.watch.roomState.queue.getEntry(entryId)?.uploadState === 'arriving', 15000),
      'DASH web link should promote to arriving while downloading',
    );
    const uploadSrc = fx.app.watch.providers.list.find(s => s.kind === 'uploads');
    const roomProvider = await uploadSrc.scopeFor(null, { roomId: room.id });
    const media = await roomProvider.prepare(jobId, 'direct', false);
    assert.equal(media.format, 'hls');
    assert.ok(media.ingest?.live);
    assert.ok(media.audioSourceStart);
    assert.ok(media.liveSession);
    const master = await (await roomProvider.request(media.start)).text();
    assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO/);
    const videoM3u8 = await (await roomProvider.request(new URL('video.m3u8', media.start))).text();
    assert.match(videoM3u8, /#EXT-X-PLAYLIST-TYPE:VOD/);

    // Release tail -> merges to final .mp4 and commits, while pinned DASH session remains readable
    releaseTail();
    const settledDash = await waitUntil(() => {
      const row = fx.app.watch.roomState.queue.getEntry(entryId);
      return row && row.uploadState !== 'arriving' ? row : null;
    }, 15000);
    assert.equal(
      settledDash?.uploadState,
      undefined,
      `DASH web link should complete and commit to ready (got ${JSON.stringify(settledDash)})`,
    );
    assert.equal(media.ingest.live, false);
    const pinnedDir = media.liveSession.dir;
    assert.equal(fs.existsSync(pinnedDir), true, 'pinned DASH dir must stay while viewer lease is active');
    const stillReadable = await roomProvider.request(media.sourceStart, { headers: { Range: 'bytes=0-15' } });
    assert.equal(stillReadable.status, 206);
    await stillReadable.arrayBuffer();

    // Releasing the media lease cleans up the pinned staging directory
    await roomProvider.stop(media);
    assert.ok(await waitUntil(() => !fs.existsSync(pinnedDir), 5000), 'pinned DASH dir must clean up after stop()');
    assert.ok(uploadSrc.roomUploads.entries.has(jobId), 'merged MP4 must be committed to uploads');
  },
);

test(
  'real yt-dlp progressive HLS web link plays while downloading through the job proxy and completes in place',
  { skip: tls.skip || !findOnPath('yt-dlp') || !(findBundledTool('ffmpeg') || findOnPath('ffmpeg')) },
  async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-web-hls-prog-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const hlsDir = path.join(tmpDir, 'hls');
    fs.mkdirSync(hlsDir, { recursive: true });

    const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
    const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
    const ytDlp = findOnPath('yt-dlp');
    const srcMp4 = makeSyntheticMp4(tmpDir, 'hls-prog-src.mp4', 12, { gop: 24 });
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-v',
        'error',
        '-i',
        srcMp4,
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
    const segFiles = fs.readdirSync(hlsDir).filter(f => f.endsWith('.ts'));
    assert.ok(segFiles.length >= 10, `expected >=10 HLS segments, got ${segFiles.length}`);

    let releaseLastSegs;
    const lastSegsGate = new Promise(resolve => {
      releaseLastSegs = resolve;
    });
    const gateFrom = segFiles.length - 2;

    const server = http.createServer(async (req, res) => {
      const name = path.basename(String(req.url || '/').split('?')[0]);
      const full = path.join(hlsDir, name);
      if (!fs.existsSync(full)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const m = /^seg(\d+)\.ts$/.exec(name);
      if (m) {
        const idx = Number(m[1]);
        // Pace early segments slightly so IngestTracker collects >=2 rate samples before gating the tail
        if (idx === 4 || idx === 8) await new Promise(r => setTimeout(r, 1100));
        if (idx >= gateFrom) await lastSegsGate;
      }
      res.writeHead(200, {
        'Content-Type': name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      });
      fs.createReadStream(full).pipe(res);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => {
      releaseLastSegs?.();
      server.close();
    });
    const hlsPort = server.address().port;

    const fx = await fixture(
      t,
      undefined,
      {
        ffmpegPath: ffmpeg,
        ffprobePath: ffprobe,
        ytDlpPath: ytDlp,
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
        webFetchRuntime: {
          available: true,
          allowPrivateInTest: true,
          allowedPorts: new Set([hlsPort]),
          lookup: async () => [{ address: '127.0.0.1', family: 4 }],
          ytDlpPath: ytDlp,
          runner: (binPath, args, opts) =>
            runContainedProcess(
              binPath,
              args.map(a => (a === 'http://hls.example.org/index.m3u8' ? `http://127.0.0.1:${hlsPort}/index.m3u8` : a)),
              opts,
            ),
        },
      },
    );

    const host = fx.browser();
    await host.discord('host');
    const room = (await host.post('/api/watch/rooms', { name: 'Progressive HLS Room' })).body;

    const start = await host.post('/api/watch/uploads/web/start', {
      url: 'http://hls.example.org/index.m3u8',
      scope: 'room',
      roomId: room.id,
      addToQueue: true,
      requestId: randomUUID(),
    });
    assert.equal(start.status, 202, start.text);
    const jobId = start.body.job.jobId;
    const entryId = start.body.job.queueEntryId;

    // Wait for promotion to 'arriving' while tail segments are still gated
    assert.ok(
      await waitUntil(() => fx.app.watch.roomState.queue.getEntry(entryId)?.uploadState === 'arriving', 25000),
      'HLS web link should promote to arriving while tail segments are still downloading',
    );
    const uploadSrc = fx.app.watch.providers.list.find(s => s.kind === 'uploads');
    const roomProvider = await uploadSrc.scopeFor(null, { roomId: room.id });
    const media = await roomProvider.prepare(jobId, 'direct', false);
    assert.equal(media.format, 'hls');
    assert.ok(media.ingest?.live);
    const mediaM3u8 = await (await roomProvider.request(media.start)).text();
    assert.match(mediaM3u8, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(mediaM3u8, /seg-0\.ts/);

    // Segment 0 is immediately readable; a gated tail segment waits until released
    const seg0 = await roomProvider.request(new URL('seg-0.ts', media.start));
    assert.equal(seg0.status, 200);
    assert.ok((await seg0.arrayBuffer()).byteLength > 0);

    let tailArrived = false;
    const pendingTail = roomProvider
      .request(new URL(`seg-${gateFrom}.ts`, media.start))
      .then(r => r.arrayBuffer())
      .then(buf => {
        tailArrived = true;
        return buf.byteLength;
      });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(tailArrived, false, 'unarrived HLS segment must wait rather than 404');

    releaseLastSegs();
    assert.ok((await pendingTail) > 0, 'waiting HLS segment must resolve once downloaded');
    assert.ok(
      await waitUntil(() => {
        const row = fx.app.watch.roomState.queue.getEntry(entryId);
        return row && !row.uploadState ? row : null;
      }, 20000),
      'HLS web link should remux and commit to ready',
    );
    assert.equal(media.ingest.live, false);

    const pinnedDir = media.liveSession.dir;
    await roomProvider.stop(media);
    assert.ok(await waitUntil(() => !fs.existsSync(pinnedDir), 5000), 'pinned HLS dir must clean up after stop()');
    assert.ok(uploadSrc.roomUploads.entries.has(jobId), 'remuxed MP4 must be committed to uploads');
  },
);
