'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const { spawn, execFileSync } = require('node:child_process');

const {
  validateManifest,
  verifyFileSha256,
  ensureCachedBinary,
  verifyVendorAssets,
} = require('../scripts/package-standalone');
const { checkPortable } = require('../scripts/check-docs');
const { readBuildIdentity } = require('../server/build-identity');
const { createCertificate } = require('../server/local-tls');
const { createApp } = require('../server/app');
const { runningSettings } = require('../server/operator-settings');
const { networkChoice } = require('../server/network-settings');
const { silentLogger } = require('../server/logger');

const REPO_ROOT = path.resolve(__dirname, '..');
const APP_VERSION = require('../package.json').version;

async function freePort() {
  const srv = net.createServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise(resolve => srv.close(resolve));
  return port;
}

function client(base) {
  let cookie = '';
  async function request(route, data, headers = {}) {
    const url = new URL(route, base);
    const body = data === undefined ? undefined : JSON.stringify(data);
    const secure = url.protocol === 'https:';
    const answer = await new Promise((resolve, reject) => {
      const req = (secure ? https : http).request(
        url,
        {
          method: data === undefined ? 'GET' : 'POST',
          rejectUnauthorized: false,
          agent: false,
          headers: {
            ...(body ? { 'content-type': 'application/json', origin: url.origin } : {}),
            ...(cookie ? { cookie } : {}),
            ...headers,
          },
        },
        res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    const set = answer.headers['set-cookie'];
    if (set) cookie = set.map(line => line.split(';')[0]).join('; ');
    let json;
    try {
      json = JSON.parse(answer.text);
    } catch {
      json = undefined;
    }
    return { ...answer, body: json };
  }
  return { request, post: (route, data, headers) => request(route, data, headers) };
}

async function waitForHealth(base, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  const c = client(base);
  while (Date.now() < deadline) {
    try {
      const res = await c.request('/health');
      if (res.status === 200 && res.body?.ok) return res.body;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${base}/health`);
}

function linkSlotApp(slotDir, { marker } = {}) {
  const appDir = path.join(slotDir, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  for (const dir of ['server', 'shared', 'scripts']) {
    fs.cpSync(path.join(REPO_ROOT, dir), path.join(appDir, dir), { recursive: true });
  }
  for (const dir of ['web', 'node_modules']) {
    fs.symlinkSync(path.join(REPO_ROOT, dir), path.join(appDir, dir), 'junction');
  }
  fs.copyFileSync(path.join(REPO_ROOT, 'config.example.yaml'), path.join(appDir, 'config.example.yaml'));
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(appDir, 'package.json'));
  if (marker) {
    fs.writeFileSync(
      path.join(slotDir, 'BUILD_INFO.json'),
      JSON.stringify({
        uburoom: {
          version: APP_VERSION,
          commit: marker.padEnd(40, marker[0]),
          shortCommit: marker,
          dirty: false,
          slot: path.basename(slotDir),
        },
      }),
    );
  }
  return appDir;
}

test('manifest rejects floating latest URLs and malformed digests, and verifyFileSha256 deletes 1-bit mismatches', async t => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'standalone-dependencies.json'), 'utf8'));
  validateManifest(manifest);

  const floating = structuredClone(manifest);
  floating['win32-x64'].ffmpeg.url =
    'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-latest.zip';
  assert.throws(() => validateManifest(floating), /latest/);

  const badDigest = structuredClone(manifest);
  badDigest['win32-x64'].node.sha256 = 'not-a-sha256';
  assert.throws(() => validateManifest(badDigest), /sha256/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-sha-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const corrupt = path.join(dir, 'sample.zip');
  fs.writeFileSync(corrupt, Buffer.from('exact-payload-for-hash'));
  assert.throws(() => verifyFileSha256(corrupt, '0'.repeat(64), { deleteOnMismatch: true }), /SHA-256 mismatch/);
  assert.equal(fs.existsSync(corrupt), false, 'corrupt archive must be deleted on mismatch');

  const cacheDir = path.join(dir, 'binaries');
  await assert.rejects(
    ensureCachedBinary(
      {
        archiveFile: 'bad.zip',
        url: 'https://example.invalid/bad.zip',
        sha256: 'a'.repeat(64),
      },
      cacheDir,
      {
        fetchImpl: async () => new Response(Buffer.from('corrupt-bytes'), { status: 200 }),
      },
    ),
    /SHA-256 mismatch/,
  );
  assert.equal(fs.existsSync(path.join(cacheDir, 'bad.zip')), false);
});

test('verifyVendorAssets confirms UbuPlayer libav SHA-256 digests, subtitles WASM, Discord SDK, and hls.js', () => {
  verifyVendorAssets(REPO_ROOT);
});

test('offline links resolve within the original bundle and the slot selected after an update', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-guides-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const slot = name => path.join(root, 'versions', name, 'app');
  const pointer = path.join(root, 'current.txt');
  for (const dir of [root, slot('first'), slot('next')]) {
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), '[Start](docs/README.md#first-run)');
    fs.writeFileSync(path.join(dir, 'docs', 'README.md'), '## First run\n[![Setup](setup.webp)](remote-access.md)');
    for (const file of [
      'LICENSE',
      'config.example.yaml',
      'docs/setup.webp',
      'docs/remote-access.md',
      'docs/privacy-policy.md',
      'docs/terms-of-service.md',
      'docs/third-party.md',
    ]) {
      fs.writeFileSync(path.join(dir, file), '');
    }
  }
  fs.writeFileSync(pointer, 'first\n');
  fs.unlinkSync(path.join(slot('next'), 'docs', 'setup.webp'));
  checkPortable(root);
  fs.writeFileSync(pointer, 'next\n');
  assert.throws(() => checkPortable(root), /setup\.webp/);
  fs.writeFileSync(path.join(slot('next'), 'docs', 'setup.webp'), '');
  checkPortable(root);
  fs.writeFileSync(path.join(root, 'docs', 'README.md'), '## Renamed');
  assert.throws(() => checkPortable(root), /#first-run/);
});

test('createApp() unsupervised hides Restart now (canRestart === false) and guards /api/operator/restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-unsupervised-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const { certPem, keyPem } = createCertificate();
  const config = {
    host: '127.0.0.1',
    port,
    publicUrl: `https://localhost:${port}`,
    accountFile: path.join(dir, 'data', 'accounts.sqlite'),
    credentialKeyFile: path.join(dir, 'keys', 'credentials.key'),
    serverOperator: { identities: [{ provider: 'local', subject: 'op-1' }] },
    accessPolicy: { discordServer: false, sourceMembers: [], password: false, accounts: true, publicWeb: true },
    guests: { enabled: false },
    sources: [],
    logging: { level: 'error', requests: false, file: '' },
  };
  let restartCalls = 0;
  const tailscaleCalls = [];
  const app = createApp(config, {
    logger: silentLogger,
    tls: { cert: certPem, key: keyPem },
    tailscaleRunner: async args => {
      tailscaleCalls.push(args);
      const active = tailscaleCalls.some(call => call.includes('--bg'));
      const value =
        args[0] === 'status'
          ? { BackendState: 'Running', Self: { DNSName: 'box.tail1234.ts.net.' } }
          : active
            ? {
                AllowFunnel: { 'box.tail1234.ts.net:443': true },
                Web: { 'box.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:5756' } } } },
              }
            : {};
      return { code: 0, stdout: JSON.stringify(value), stderr: '' };
    },
    onRestart: () => {
      restartCalls++;
    },
  });
  await app.completeSetup();
  await new Promise(resolve => app.server.listen(port, '127.0.0.1', resolve));

  try {
    assert.equal(runningSettings(config, { canRestart: false }).canRestart, false);

    const op = await app.localAccounts.createFirst({
      username: 'operator',
      name: 'Operator',
      password: 'operator password 1',
      subject: 'op-1',
    });
    await app.registry.flush();

    const anon = client(config.publicUrl);
    assert.equal((await anon.post('/api/operator/restart', {})).status, 401);

    const browser = client(config.publicUrl);
    assert.equal(
      (await browser.post('/api/local-accounts/sign-in', { username: 'operator', password: 'operator password 1' }))
        .status,
      200,
    );
    const csrf = (await browser.request('/api/me')).body.csrf;
    assert.ok(csrf);

    // Missing CSRF / bad Origin rejected
    assert.equal((await browser.post('/api/operator/restart', {})).status, 403);
    assert.equal(
      (await browser.post('/api/operator/restart', {}, { 'x-csrf-token': csrf, origin: 'https://evil.invalid' }))
        .status,
      403,
    );

    // Tailscale: operators may look, and turn Funnel on for a valid port with a valid proof
    const funnel = '/api/operator/network/tailscale/funnel';
    assert.equal((await anon.request('/api/operator/network/tailscale')).status, 401);
    assert.equal(
      (await browser.request('/api/operator/network/tailscale')).body.dnsName,
      'https://box.tail1234.ts.net',
    );
    assert.equal((await browser.post(funnel, { port: 5756 })).status, 403);
    assert.equal((await browser.post(funnel, { port: '5756 && echo' }, { 'x-csrf-token': csrf })).status, 400);
    assert.equal(
      tailscaleCalls.some(args => args.includes('--bg')),
      false,
    );
    const funnelled = await browser.post(funnel, { port: 5756 }, { 'x-csrf-token': csrf });
    assert.equal(funnelled.body.verified, true);
    assert.deepEqual(
      tailscaleCalls.filter(args => args.includes('--bg')),
      [['funnel', '--bg', '5756']],
    );

    // Unsupervised createApp() keeps canRestart false
    const running = (await browser.request('/api/operator/settings')).body;
    assert.equal(running.canRestart, false);

    // Non-operator returns 403
    const createdViewer = app.localAccounts.create({
      username: 'viewer',
      name: 'Viewer',
      actor: op.userId,
    });
    await app.localAccounts.setPassword(createdViewer.link.token, 'viewer password 1');
    const guestUser = createdViewer.account;
    await app.registry.flush();
    const viewerBrowser = client(config.publicUrl);
    assert.equal(
      (
        await viewerBrowser.post('/api/local-accounts/sign-in', {
          username: 'viewer',
          password: 'viewer password 1',
        })
      ).status,
      200,
    );
    const viewerCsrf = (await viewerBrowser.request('/api/me')).body.csrf;
    assert.equal((await viewerBrowser.post('/api/operator/restart', {}, { 'x-csrf-token': viewerCsrf })).status, 403);
    assert.equal((await viewerBrowser.request('/api/operator/network/tailscale')).status, 403);
    assert.equal((await viewerBrowser.post(funnel, { port: 5756 }, { 'x-csrf-token': viewerCsrf })).status, 403);

    // Active viewer in room requires confirmActive: true
    const roomId = await app.watch.roomState.create(
      { userId: op.userId, name: 'Operator' },
      { name: 'Movie Night', visibility: 'public' },
    );
    const room = app.watch.rooms.get(roomId);
    room.viewers.set('v-1', { userId: guestUser.userId, actor: { userId: guestUser.userId, name: 'Viewer' } });

    const conflict = await browser.post('/api/operator/restart', {}, { 'x-csrf-token': csrf });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'ACTIVE_ROOMS');
    assert.equal(conflict.body.openRooms, 1);
    assert.equal(conflict.body.activeViewers, 1);
    assert.equal(restartCalls, 0);

    // Unpaused room with active media (even at 0 connected sockets during reconnect grace) still requires confirmActive
    room.viewers.clear();
    room.media = {
      roomServerId: 'test-src',
      id: 'm-1',
      type: 'movie',
      title: 'Test Movie',
      duration: 120000,
    };
    room.state = { ...(room.state || {}), paused: false };
    const playingConflict = await browser.post('/api/operator/restart', {}, { 'x-csrf-token': csrf });
    assert.equal(playingConflict.status, 409);
    assert.equal(playingConflict.body.code, 'ACTIVE_ROOMS');
    assert.equal(playingConflict.body.openRooms, 1);
    assert.equal(playingConflict.body.activeViewers, 0);
    assert.equal(restartCalls, 0);

    // Alone in a playing room, the operator is not asked: the next request gets past the first check
    // until somebody else joins.
    room.viewers.set('v-op', { userId: op.userId, actor: { userId: op.userId, name: 'Operator' } });
    room.viewers.set('v-1', { userId: guestUser.userId, actor: { userId: guestUser.userId, name: 'Viewer' } });
    const shared = await browser.post('/api/operator/restart', {}, { 'x-csrf-token': csrf });
    assert.equal(shared.status, 409);
    room.viewers.delete('v-1');

    // A newly active viewer must win if they join while the restart audit is being flushed.
    const { audit, flush } = app.registry;
    let requested = false;
    let reachedAuditFlush;
    const atAuditFlush = new Promise(resolve => (reachedAuditFlush = resolve));
    let releaseAuditFlush;
    const waitForViewer = new Promise(resolve => (releaseAuditFlush = resolve));
    app.registry.audit = function (actor, action, data) {
      if (action === 'operator-restart') requested = true;
      return audit.call(this, actor, action, data);
    };
    app.registry.flush = async function () {
      if (requested) {
        requested = false;
        reachedAuditFlush();
        await waitForViewer;
      }
      return flush.call(this);
    };
    const pendingRestart = browser.post('/api/operator/restart', {}, { 'x-csrf-token': csrf });
    let overlapping;
    try {
      // Race the gate against the request so a missing flush fails instead of hanging the suite.
      await Promise.race([atAuditFlush, pendingRestart]);
      overlapping = await browser.post('/api/operator/restart', { confirmActive: true }, { 'x-csrf-token': csrf });
      room.viewers.set('v-1', { userId: guestUser.userId, actor: { userId: guestUser.userId, name: 'Viewer' } });
    } finally {
      releaseAuditFlush();
    }
    const lateViewer = await pendingRestart;
    app.registry.audit = audit;
    app.registry.flush = flush;
    assert.equal(overlapping.status, 409, 'an unaccepted restart must not report success to another request');
    assert.equal(lateViewer.status, 409);
    assert.equal(lateViewer.body.code, 'ACTIVE_ROOMS');
    assert.equal(lateViewer.body.activeViewers, 2);
    assert.equal(restartCalls, 0);

    const health = await browser.request('/health');
    assert.equal(health.headers['cache-control'], 'no-store');
    assert.equal(health.body.service, 'uburoom');
    assert.ok(health.body.bootId);

    const confirmed = await browser.post('/api/operator/restart', { confirmActive: true }, { 'x-csrf-token': csrf });
    assert.equal(confirmed.status, 202);
    assert.equal(confirmed.body.restarting, true);
    assert.equal(confirmed.body.bootId, health.body.bootId);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(restartCalls, 1);
  } finally {
    await app.close();
  }
});

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    } catch {}
  } else {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
}

test('launcher.js supervises setup IPC, exit 75 slot-switching restart, and non-looping error exit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-launcher-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keysDir = path.join(root, 'keys');
  fs.mkdirSync(keysDir, { recursive: true });
  const credKeyFile = path.join(keysDir, 'credentials.key');

  const slot1 = `${APP_VERSION}-g1111111`;
  const slot2 = `${APP_VERSION}-g2222222`;
  const app1 = linkSlotApp(path.join(root, 'versions', slot1), { marker: '1111111' });
  linkSlotApp(path.join(root, 'versions', slot2), { marker: '2222222' });
  fs.writeFileSync(path.join(root, 'current.txt'), `${slot1}\n`);

  // 1. Direct IPC check: server/index.js in loopback setup mode emits uburoom:setup-ready with #code=...
  const ipcPort = await freePort();
  const ipcConfig = path.join(root, 'ipc-missing.yaml');
  const ipcProc = spawn(
    process.execPath,
    [path.join(app1, 'server', 'index.js'), '--config', ipcConfig, '--setup-port', String(ipcPort)],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  try {
    const msg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for uburoom:setup-ready IPC')), 30000);
      ipcProc.on('message', payload => {
        if (payload?.type === 'uburoom:setup-ready') {
          clearTimeout(timer);
          resolve(payload);
        }
      });
      ipcProc.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Setup exited prematurely with ${code}`));
      });
    });
    assert.match(msg.url, new RegExp(`^http://localhost:${ipcPort}/setup#code=`));
  } finally {
    killTree(ipcProc);
    await new Promise(resolve => ipcProc.once('exit', resolve));
  }

  const launcherPath = path.join(app1, 'scripts', 'launcher.js');
  const setupPort = await freePort();

  // 2. Launcher in setup mode boots /health cleanly and --tray-pipe emits setup URL + clean shutdown
  const setupProc = spawn(process.execPath, [launcherPath, '--no-browser', '--setup-port', String(setupPort)], {
    env: { ...process.env, LOCALAPPDATA: keysDir, XDG_DATA_HOME: keysDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const setupBase = `http://localhost:${setupPort}`;
    const health = await waitForHealth(setupBase);
    assert.equal(health.setup, true);
  } finally {
    killTree(setupProc);
    await new Promise(resolve => setupProc.once('exit', resolve));
  }

  const { parseLauncherArgs } = require('../scripts/launcher');
  const parsed = parseLauncherArgs(['--no-browser', '--tray-pipe', '\\\\.\\pipe\\sample', '--setup-port', '1234']);
  assert.equal(parsed.noBrowser, true);
  assert.equal(parsed.trayPipe, '\\\\.\\pipe\\sample');
  assert.deepEqual(parsed.forwardedArgs, ['--setup-port', '1234']);

  function createPipeServer(pipePath) {
    const events = [];
    let clientSocket = null;
    const waiters = [];
    const server = net.createServer(socket => {
      clientSocket = socket;
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          events.push(msg);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].predicate(msg)) {
              const { resolve, timer } = waiters.splice(i, 1)[0];
              clearTimeout(timer);
              resolve(msg);
            }
          }
        }
      });
    });
    const waitForEvent = (predicate, timeoutMs = 30000) => {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for tray pipe event; saw: ${JSON.stringify(events)}`)),
          timeoutMs,
        );
        waiters.push({ predicate, resolve, timer });
      });
    };
    const sendCommand = cmd => {
      assert.ok(clientSocket && !clientSocket.destroyed, 'tray pipe client must be connected');
      clientSocket.write(`${JSON.stringify(cmd)}\n`);
    };
    return { server, events, waitForEvent, sendCommand };
  }

  const pipeSetupPort = await freePort();
  const setupPipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\uburoom-test-setup-${process.pid}-${Date.now()}`
      : path.join(root, 'setup.sock');
  const setupPipe = createPipeServer(setupPipePath);
  await new Promise(resolve => setupPipe.server.listen(setupPipePath, resolve));
  t.after(() => setupPipe.server.close());
  const setupLauncher = spawn(
    process.execPath,
    [launcherPath, '--no-browser', '--tray-pipe', setupPipePath, '--setup-port', String(pipeSetupPort)],
    {
      env: { ...process.env, LOCALAPPDATA: keysDir, XDG_DATA_HOME: keysDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  try {
    const setupMsg = await setupPipe.waitForEvent(ev => ev.type === 'status' && ev.state === 'setup');
    assert.match(setupMsg.url, new RegExp(`^http://localhost:${pipeSetupPort}/setup#code=`));
    setupPipe.sendCommand({ type: 'shutdown' });
    const code = await new Promise(resolve => setupLauncher.once('exit', resolve));
    assert.equal(code, 0, 'launcher must exit cleanly with code 0 on tray shutdown');
  } finally {
    killTree(setupLauncher);
  }

  // 3. Write valid config and verify launcher + exit 75 respawn + slot switch to slot2
  const port = await freePort();
  const certDir = path.join(root, 'config', 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const { certPem, keyPem } = createCertificate();
  fs.writeFileSync(path.join(certDir, 'server-cert.pem'), certPem);
  fs.writeFileSync(path.join(certDir, 'server-key.pem'), keyPem);

  const configFile = path.join(root, 'config', 'config.yaml');
  const logFile = path.join(root, 'config', 'data', 'server.log');
  fs.writeFileSync(
    configFile,
    [
      'server:',
      "  host: '127.0.0.1'",
      `  port: ${port}`,
      `  public_url: 'https://localhost:${port}'`,
      "  tls_cert: 'certs/server-cert.pem'",
      "  tls_key: 'certs/server-key.pem'",
      'storage:',
      `  credential_key_file: '${credKeyFile.replace(/\\/g, '/')}'`,
      'access:',
      '  discord_server: false',
      '  accounts: true',
      'operator:',
      "  identities: ['local:op-launch']",
      'logging:',
      "  level: 'info'",
      '  requests: false',
      `  file: '${logFile.replace(/\\/g, '/')}'`,
      '',
    ].join('\n'),
  );

  // Seed operator local account via temporary createApp before launching supervisor
  const { loadConfig } = require('../server/config');
  const seededConfig = loadConfig(configFile, []);
  const seedApp = createApp(seededConfig, { logger: silentLogger, tls: { cert: certPem, key: keyPem } });
  await seedApp.localAccounts.createFirst({
    username: 'alex',
    name: 'Alex',
    password: 'launch password 1',
    subject: 'op-launch',
  });
  await seedApp.close();

  // Reuse the fixture tray connection so we can wait for a clean database
  // release before the next supervisor takes over, including on Windows.
  const supervisor = spawn(process.execPath, [launcherPath, '--no-browser', '--tray-pipe', setupPipePath], {
    env: { ...process.env, LOCALAPPDATA: keysDir, XDG_DATA_HOME: keysDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let supOut = '';
  supervisor.stdout.on('data', chunk => (supOut += chunk.toString()));
  supervisor.stderr.on('data', chunk => (supOut += chunk.toString()));
  try {
    const appBase = `https://localhost:${port}`;
    const before = await waitForHealth(appBase).catch(err => {
      throw new Error(`${err.message}\nsupervisor output:\n${supOut}`);
    });

    // The same copied app is invoked by the bundled doctor wrapper. A nonexistent config is
    // intentional here: avoid competing with the running server or contacting external providers.
    const doctor = require(path.join(app1, 'scripts', 'doctor.js'));
    const report = await doctor.runDoctor({
      args: ['--config', path.join(root, 'missing-doctor-config.yaml'), '--json'],
      silent: true,
    });
    assert.equal(report.build, `v${APP_VERSION} (g1111111)`);
    assert.equal(report.commit, '1'.repeat(40));

    const browser = client(appBase);
    assert.equal(
      (await browser.post('/api/local-accounts/sign-in', { username: 'alex', password: 'launch password 1' })).status,
      200,
    );
    const running = (await browser.request('/api/operator/settings')).body;
    assert.equal(running.canRestart, true);
    const csrf = (await browser.request('/api/me')).body.csrf;
    assert.ok(csrf);

    // Point current.txt to slot2 before restarting
    fs.writeFileSync(path.join(root, 'current.txt'), `${slot2}\n`);
    const restartRes = await browser.post('/api/operator/restart', {}, { 'x-csrf-token': csrf });
    assert.equal(restartRes.status, 202);
    assert.equal(restartRes.body.supervised, true);
    assert.equal(restartRes.body.bootId, before.bootId);

    // Wait for respawn on the same port and confirm slot2 booted cleanly with WAL/lock intact
    await setupPipe.waitForEvent(() => setupPipe.events.filter(ev => ev.state === 'running').length >= 2);
    const after = await waitForHealth(appBase);
    assert.equal(after.version, before.version);
    assert.notEqual(after.bootId, before.bootId);
    // Health can respond before a queued log write. The previous slot has now flushed and exited.
    assert.ok(fs.readFileSync(logFile, 'utf8').includes(`uburoom v${APP_VERSION} (g1111111) listening`));
    assert.match(supOut, /Restarting uburoom/);
  } finally {
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      const exited = new Promise(resolve => supervisor.once('exit', resolve));
      try {
        setupPipe.sendCommand({ type: 'shutdown' });
      } catch {
        killTree(supervisor);
      }
      await exited;
    }
  }

  assert.match(fs.readFileSync(logFile, 'utf8'), /g2222222/);

  // 4. --tray-pipe server mode switches slot on restart command and exits cleanly on shutdown
  fs.writeFileSync(path.join(root, 'current.txt'), `${slot1}\n`);
  const serverPipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\uburoom-test-server-${process.pid}-${Date.now()}`
      : path.join(root, 'server.sock');
  const serverPipe = createPipeServer(serverPipePath);
  await new Promise(resolve => serverPipe.server.listen(serverPipePath, resolve));
  t.after(() => serverPipe.server.close());
  const serverLauncher = spawn(process.execPath, [launcherPath, '--no-browser', '--tray-pipe', serverPipePath], {
    env: { ...process.env, LOCALAPPDATA: keysDir, XDG_DATA_HOME: keysDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const firstReady = await serverPipe.waitForEvent(ev => ev.type === 'status' && ev.state === 'running');
    assert.equal(firstReady.url, `https://localhost:${port}`);
    const beforeHealth = await waitForHealth(`https://localhost:${port}`);
    fs.writeFileSync(path.join(root, 'current.txt'), `${slot2}\n`);
    const prevRunningCount = serverPipe.events.filter(ev => ev.state === 'running').length;
    serverPipe.sendCommand({ type: 'restart' });
    await serverPipe.waitForEvent(
      () => serverPipe.events.filter(ev => ev.state === 'running').length > prevRunningCount,
    );
    const afterHealth = await waitForHealth(`https://localhost:${port}`);
    assert.notEqual(afterHealth.bootId, beforeHealth.bootId);
    serverPipe.sendCommand({ type: 'shutdown' });
    const code = await new Promise(resolve => serverLauncher.once('exit', resolve));
    assert.equal(code, 0, 'server launcher must exit cleanly with code 0 on tray shutdown');
  } finally {
    killTree(serverLauncher);
  }

  // 5. Corrupt config.yaml exits non-zero ONCE without restart-looping
  fs.writeFileSync(configFile, 'access: [broken');
  const failLauncher = spawn(process.execPath, [launcherPath, '--no-browser'], {
    env: { ...process.env, LOCALAPPDATA: keysDir, XDG_DATA_HOME: keysDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exitCode = await new Promise(resolve => failLauncher.once('exit', code => resolve(code)));
  assert.notEqual(exitCode, 0);
  assert.notEqual(exitCode, 75);
});

test(
  'uburoom-tray.exe builds cleanly with inbox csc.exe, supervises launcher with rotating log, and quits cleanly',
  { skip: process.platform !== 'win32' },
  async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-tray-exe-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const keysDir = path.join(root, 'keys');
    fs.mkdirSync(keysDir, { recursive: true });

    const slot = `${APP_VERSION}-g5555555`;
    linkSlotApp(path.join(root, 'versions', slot), { marker: '5555555' });
    fs.writeFileSync(path.join(root, 'current.txt'), `${slot}\n`);

    const trayExe = path.join(root, 'uburoom-tray.exe');
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(REPO_ROOT, 'tools', 'tray-win', 'build.ps1'),
        '-OutPath',
        trayExe,
      ],
      { stdio: 'pipe', windowsHide: true },
    );
    assert.equal(fs.existsSync(trayExe), true);
    assert.ok(fs.statSync(trayExe).size > 4096);

    const setupPort = await freePort();
    const logPath = path.join(root, 'config', 'data', 'uburoom-launcher.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, `${'previous-log-entry-'.repeat(64)}\n`);

    const trayProc = spawn(
      trayExe,
      [
        '--root',
        root,
        '--node',
        process.execPath,
        '--no-browser',
        '--max-log-bytes',
        '1024',
        '--setup-port',
        String(setupPort),
      ],
      {
        env: { ...process.env, LOCALAPPDATA: keysDir, XDG_DATA_HOME: keysDir },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    try {
      const health = await waitForHealth(`http://localhost:${setupPort}`);
      assert.equal(health.setup, true);

      const deadline = Date.now() + 5000;
      let logText = '';
      while (Date.now() < deadline) {
        if (fs.existsSync(logPath)) {
          logText = fs.readFileSync(logPath, 'utf8');
          if (logText.includes('[tray] Status: setup')) break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(fs.existsSync(logPath), 'uburoom-launcher.log must be created under config/data/');
      assert.ok(fs.existsSync(`${logPath}.1`), 'oversized uburoom-launcher.log must rotate to .1');
      assert.match(fs.readFileSync(`${logPath}.1`, 'utf8'), /previous-log-entry-/);
      assert.match(logText, /\[tray\] Status: setup \(http:\/\/localhost:\d+\/setup\)/);
      // Tray's own status log line must never include the setup #code fragment.
      const trayStatusLine = logText.split(/\r?\n/).find(line => line.includes('[tray] Status: setup'));
      assert.ok(trayStatusLine && !trayStatusLine.includes('#code='));

      // Cleanly quit via --quit (same code path as clicking "Quit uburoom")
      execFileSync(trayExe, ['--root', root, '--quit'], { stdio: 'ignore', windowsHide: true, timeout: 20000 });
      const exitCode = await new Promise((resolve, reject) => {
        if (trayProc.exitCode !== null) return resolve(trayProc.exitCode);
        const timer = setTimeout(() => reject(new Error('Timed out waiting for uburoom-tray.exe to exit')), 10000);
        trayProc.once('exit', code => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      killTree(trayProc);
    }
  },
);

test('startServer() supports unsupervised in-process restart with config validation and fresh bootId', async t => {
  const { startServer } = require('../server/start');
  const { loadConfig } = require('../server/config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-inproc-restart-'));
  let activeServer;
  t.after(async () => {
    await activeServer?.stop({ exitProcess: false });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await freePort();
  const certDir = path.join(dir, 'certs');
  fs.mkdirSync(certDir, { recursive: true });
  const { certPem, keyPem } = createCertificate();
  fs.writeFileSync(path.join(certDir, 'cert.pem'), certPem);
  fs.writeFileSync(path.join(certDir, 'key.pem'), keyPem);
  const configFile = path.join(dir, 'config.yaml');
  const writeCfg = maxOpen =>
    fs.writeFileSync(
      configFile,
      [
        'server:',
        "  host: '127.0.0.1'",
        `  port: ${port}`,
        `  public_url: 'https://localhost:${port}'`,
        "  tls_cert: 'certs/cert.pem'",
        "  tls_key: 'certs/key.pem'",
        'operator:',
        "  identities: ['local:op-inproc']",
        'access:',
        '  accounts: true',
        '  discord_server: false',
        '  source_members: []',
        '  password: false',
        'guests:',
        '  enabled: false',
        'rooms:',
        `  max_open: ${maxOpen}`,
        'sources: []',
        'storage:',
        "  data_directory: 'data'",
        `  credential_key_file: '${path.join(dir, 'keys', 'credentials.key').replace(/\\/g, '/')}'`,
        'logging:',
        "  level: 'error'",
        '  requests: false',
        "  file: ''",
      ].join('\n'),
    );
  writeCfg(4);
  const initialConfig = loadConfig(configFile, []);
  let resolveRestarted;
  const restartedPromise = new Promise(resolve => {
    resolveRestarted = resolve;
  });
  activeServer = await startServer(initialConfig, {
    logger: silentLogger,
    signals: false,
    botStarter: async () => undefined,
    configFile,
    args: [],
    onRestarted: next => {
      activeServer = next;
      resolveRestarted();
    },
  });

  await activeServer.app.localAccounts.createFirst({
    username: 'operator',
    name: 'Operator',
    password: 'operator password 1',
    subject: 'op-inproc',
  });
  await activeServer.app.registry.flush();

  const browser = client(`https://localhost:${port}`);
  assert.equal(
    (await browser.post('/api/local-accounts/sign-in', { username: 'operator', password: 'operator password 1' }))
      .status,
    200,
  );
  const me = (await browser.request('/api/me')).body;
  assert.equal(me.loggedIn, true);
  const account = (await browser.request('/api/account')).body;
  assert.equal(account.serverOperator, true);
  const running = (await browser.request('/api/operator/settings')).body;
  assert.equal(running.canRestart, true);
  assert.equal(running.settings.rooms.limits.maxOpen, 4);
  const beforeSaved = (await browser.request('/api/operator/settings/saved')).body;
  assert.equal(beforeSaved.restartPending, false);

  // Edit config.yaml to a new value; saved settings reports restartPending: true.
  writeCfg(9);
  const afterEditSaved = (await browser.request('/api/operator/settings/saved')).body;
  assert.equal(afterEditSaved.restartPending, true);

  // A spare connection, as browsers open ahead of time, must not hold up the restart.
  const spare = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
  spare.on('error', () => {});
  t.after(() => spare.destroy());
  await new Promise(resolve => spare.once('secureConnect', resolve));
  // A network change on trial (server/network-settings.js): an operator reaching the server keeps it.
  const trialFile = path.join(dir, 'data', 'network-trial.json');
  fs.writeFileSync(trialFile, JSON.stringify({ previous: {}, expected: networkChoice(loadConfig(configFile, [])) }));

  const beforeHealth = (await browser.request('/health')).body;
  const restartRes = await browser.post('/api/operator/restart', {}, { 'x-csrf-token': me.csrf });
  assert.equal(restartRes.status, 202);
  assert.equal(restartRes.body.bootId, beforeHealth.bootId);

  let restartTimeout;
  try {
    await Promise.race([
      restartedPromise,
      new Promise((_, reject) => {
        restartTimeout = setTimeout(() => reject(new Error('Timed out waiting for the in-process restart')), 15000);
      }),
    ]);
  } finally {
    clearTimeout(restartTimeout);
  }
  const afterHealth = (await browser.request('/health')).body;
  assert.ok(afterHealth.bootId && afterHealth.bootId !== beforeHealth.bootId, 'in-process restart creates new bootId');
  assert.equal(fs.existsSync(trialFile), true, 'nobody has signed in yet');

  const afterBrowser = client(`https://localhost:${port}`);
  assert.equal(
    (
      await afterBrowser.post('/api/local-accounts/sign-in', {
        username: 'operator',
        password: 'operator password 1',
      })
    ).status,
    200,
  );
  const afterRunning = (await afterBrowser.request('/api/operator/settings')).body;
  assert.equal(afterRunning.settings.rooms.limits.maxOpen, 9);
  assert.equal(fs.existsSync(trialFile), false);
  const afterRestartSaved = (await afterBrowser.request('/api/operator/settings/saved')).body;
  assert.equal(afterRestartSaved.restartPending, false);
});

test('build identity follows a checkout and marks changed files despite a stale local manifest', t => {
  const version = '0.6.0';
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-build-identity-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + '\n');
  const git = (...args) => execFileSync('git', ['-C', app, ...args], { encoding: 'utf8' }).trim();
  const manifest = path.join(app, 'BUILD_INFO.json');
  writeJson(path.join(app, 'package.json'), { version });
  writeJson(manifest, {
    uburoom: { version: '0.5.3', commit: 'a'.repeat(40), shortCommit: 'aaaaaaa', dirty: false },
  });
  git('init', '-q');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture',
  );
  const commit = git('rev-parse', 'HEAD');
  const baseLabel = `v${version} (g${commit.slice(0, 7)}`;
  assert.deepEqual(readBuildIdentity(app), { version, commit, buildLabel: baseLabel + ')' });
  fs.appendFileSync(manifest, '\n');
  assert.deepEqual(readBuildIdentity(app), { version, commit, buildLabel: baseLabel + '-dirty)' });
});

test('portable identity requires matching package, slot and commit metadata', t => {
  const version = '0.6.0';
  const plain = { version, buildLabel: `v${version}` };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-build-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + '\n');
  const slot = `${version}-gbbbbbbb`;
  const slotDir = path.join(root, 'versions', slot);
  const app = path.join(slotDir, 'app');
  fs.mkdirSync(app, { recursive: true });
  writeJson(path.join(app, 'package.json'), { version });
  const file = path.join(slotDir, 'BUILD_INFO.json');
  const build = { version, commit: 'b'.repeat(40), shortCommit: 'bbbbbbb', dirty: true, slot };
  writeJson(file, { uburoom: build });
  assert.deepEqual(readBuildIdentity(app), {
    version,
    commit: build.commit,
    buildLabel: `v${version} (gbbbbbbb-dirty)`,
  });
  writeJson(file, { uburoom: { ...build, version: '0.5.3' } });
  assert.deepEqual(readBuildIdentity(app), plain);
  writeJson(file, { uburoom: { ...build, shortCommit: 'aaaaaaa' } });
  assert.deepEqual(readBuildIdentity(app), plain);
  writeJson(file, { uburoom: { ...build, slot: 'somewhere-else' } });
  assert.deepEqual(readBuildIdentity(app), plain);

  const exportDir = path.join(slotDir, 'export');
  fs.mkdirSync(exportDir);
  writeJson(path.join(exportDir, 'package.json'), { version });
  writeJson(file, { uburoom: build });
  assert.deepEqual(readBuildIdentity(exportDir), plain);
});
