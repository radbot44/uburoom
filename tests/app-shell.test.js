'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { createApp } = require('../server/app');

const root = path.join(__dirname, '..');
const cert = fs.readFileSync(path.join(root, 'certs/server-cert.pem'));

async function startApp(t, extra = {}) {
  const config = {
    cert,
    key: fs.readFileSync(path.join(root, 'certs/server-key.pem')),
    publicUrl: 'https://localhost:6768',
    ownerId: 'demo-host',
    guildId: 'guild',
    channels: ['commands'],
    demo: true,
    sources: [],
    ...extra,
  };
  const app = createApp(config);
  app.access.connect({ isMember: () => true, refresh: async () => true, options: () => ({ available: true }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  config.publicUrl = 'https://localhost:' + app.server.address().port;
  t.after(() => app.close());
  const request = (method, route, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        config.publicUrl + route,
        { method, ca: cert, headers: { Origin: config.publicUrl, ...headers } },
        res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  return { request };
}

test('the service worker keeps only app files, every one of them served', async t => {
  const { request } = await startApp(t);
  const script = await request('GET', '/service-worker.js');
  assert.equal(script.status, 200);
  const build = JSON.parse(/^self\.uburoomBuild = (.*);$/m.exec(script.text)[1]);
  const cachePrefix = 'uburoom-' + require('../package.json').version + '-';
  assert.ok(build.cache.startsWith(cachePrefix));
  assert.match(build.cache.slice(cachePrefix.length), /^[0-9a-f]{16}$/);
  // The player's lazily loaded files must be there to play offline.
  for (const route of ['/offline', '/ubuplayer-worker.js', '/ubuplayer-worklet.js', '/shared/sync/timing.mjs'])
    assert.ok(build.files.includes(route), route);
  assert.ok(build.files.some(route => /^\/vendor\/libav\/libav-.*\.wasm$/.test(route)));
  assert.ok(build.files.includes('/vendor/subtitles/jassub-worker.wasm'));
  // Never an API, sign-in, socket or media address, and not the worker itself.
  for (const route of build.files)
    assert.doesNotMatch(route, /^\/(?:api|auth|watch-socket|media)(?:\/|$)|service-worker/);
  // Installing fails as a whole on any missing file, so each must be served.
  for (const route of build.files) {
    const response = await request('GET', route);
    assert.equal(response.status, 200, route);
  }
});

test('the offline shell carries no one’s data, and watch pages name the build', async t => {
  const { request } = await startApp(t);
  const login = await request('POST', '/api/watch/demo-login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ persona: 'host' }),
  });
  assert.equal(login.status, 200);
  const auth = { Authorization: 'Bearer ' + JSON.parse(login.text).token };
  const shell = await request('GET', '/offline', { headers: auth });
  assert.equal(shell.status, 200);
  assert.equal(shell.headers['set-cookie'], undefined);
  const bootstrap = /<script id="watch-bootstrap" type="application\/json">(.*?)<\/script>/s.exec(shell.text)[1];
  assert.deepEqual(JSON.parse(bootstrap), { offlineShell: true });
  const script = await request('GET', '/service-worker.js');
  const cache = JSON.parse(/^self\.uburoomBuild = (.*);$/m.exec(script.text)[1]).cache;
  const page = await request('GET', '/', { headers: auth });
  assert.equal(page.headers['uburoom-build'], cache);
  assert.match(page.headers['content-security-policy'], /manifest-src 'self'/);
  const manifest = JSON.parse((await request('GET', '/manifest.webmanifest')).text);
  assert.equal(manifest.start_url, '/');
  // Unnamed, the app is told apart from other servers' by its address.
  assert.equal(manifest.name, 'uburoom · localhost:6768');
});

test('a named server names its installed app', async t => {
  const { request } = await startApp(t, { serverName: 'Alice’s room' });
  const manifest = JSON.parse((await request('GET', '/manifest.webmanifest')).text);
  assert.equal(manifest.name, 'uburoom · Alice’s room');
  assert.equal(manifest.short_name, 'Alice’s room');
});
