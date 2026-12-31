'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const zlib = require('node:zlib');
const { createApp } = require('../server/app');
const { createAssetStore } = require('../server/http/asset-store');
const { hash } = require('../server/core');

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
          res.on('end', () => {
            const bytes = Buffer.concat(chunks);
            resolve({ status: res.statusCode, headers: res.headers, bytes, text: bytes.toString() });
          });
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
  assert.ok(build.reserved.includes('health'), 'the worker leaves other pages at the root alone');
  assert.ok(!build.reserved.includes('lobby'));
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
});

test('static encodings agree on validators and obey HEAD, revalidation and the public allowlist', async t => {
  const { request } = await startApp(t);
  const route = '/ubuplayer-worker.js';
  const get = (encoding, method = 'GET', headers) =>
    request(method, route, { headers: { 'Accept-Encoding': encoding, ...headers } });
  const plain = await get('identity');
  const { etag } = plain.headers;
  assert.ok(etag);
  const conditional = await get('br', 'GET', { 'If-None-Match': '"old", ' + etag.slice(2) });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.headers.vary, 'Accept-Encoding');
  assert.equal(conditional.bytes.length, 0);
  const [br, gzip, head] = await Promise.all([get('gzip, br'), get('br;q=0, gzip'), get('br', 'HEAD')]);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.deepEqual(zlib.brotliDecompressSync(br.bytes), plain.bytes);
  assert.deepEqual(zlib.gunzipSync(gzip.bytes), plain.bytes);
  for (const response of [br, gzip, head]) assert.equal(response.headers.etag, etag);
  assert.equal(Number(head.headers['content-length']), br.bytes.length);
  assert.equal(head.bytes.length, 0);
  for (const url of ['/static-variants/index.json', '/shared/sync/server-clock.mjs', '/vendor/subtitles/unknown.js'])
    assert.equal((await request('GET', url)).status, 404, url);
});

test('concurrent installers share encodes and a damaged packaged variant is rebuilt from the source', async t => {
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'uburoom-assets-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const raw = Buffer.from('repeatable asset data'.repeat(200));
  const id = hash(raw);
  const packaged = zlib.gzipSync(raw, { level: 1 });
  const name = path.join(directory, id + '.gzip');
  fs.writeFileSync(name, packaged);
  fs.writeFileSync(path.join(directory, 'index.json'), JSON.stringify({ [id]: { gzip: hash(packaged) } }));
  const store = createAssetStore({ directory });
  assert.deepEqual(await store.encoded(id, 'gzip', raw), packaged);
  store.close();
  fs.writeFileSync(name, 'incomplete');
  const fresh = createAssetStore({ directory, budget: 1 });
  const load = () => fresh.encoded(id, 'gzip', raw);
  const [a, b] = await Promise.all([load(), load()]);
  assert.equal(a, b);
  assert.deepEqual(zlib.gunzipSync(a), raw);
  assert.notEqual(await load(), a, 'the oversized result was not retained');
  fresh.close();
});

test('a named server names its installed app', async t => {
  const { request } = await startApp(t, { serverName: 'Alice’s room' });
  const manifest = JSON.parse((await request('GET', '/manifest.webmanifest')).text);
  assert.equal(manifest.name, 'uburoom · Alice’s room');
  assert.equal(manifest.short_name, 'Alice’s room');
});
