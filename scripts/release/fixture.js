'use strict';
// This CLI also runs beside an installed Windows or Docker build. Load every application
// module from that exact build. Use only in a disposable profile with empty state and key paths.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const [mode, application, file, portText] = process.argv.slice(2);
const port = Number(portText);
assert.ok(
  ['seed', 'inspect', 'login'].includes(mode) &&
    application &&
    file &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535,
  'Expected seed|inspect|login <app directory> <fixture config> <port>',
);
const root = path.resolve(application);
const configFile = path.resolve(file);
const folder = path.dirname(configFile);
const origin = 'https://localhost:' + port;
const load = name => require(path.join(root, 'server', name));
const build = load('build-identity').readBuildIdentity(root, { inspectDirty: false, timeout: 10000 });
const subject = 'release-fixture-operator';
const credentials = { username: 'releasefixture', password: 'Disposable release fixture password' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => fs.readFileSync(name);

function seedConfig() {
  const media = path.join(folder, 'movies');
  const settings = {
    server: { host: '127.0.0.1', port, public_url: origin },
    operator: { identities: ['local:' + subject] },
    access: { accounts: true, discord_server: false },
    sources: [{ id: 'local', type: 'folders', libraries: [{ id: 'films', name: 'Films', paths: [media] }] }],
  };
  const config = load('config').normalizeConfig(settings, { base: folder });
  for (const target of [configFile, media, config.accountFile, config.credentialKeyFile, config.tlsKey, config.tlsCert])
    assert.ok(!fs.existsSync(target), 'Seeding requires a clean installation and an isolated key directory');
  fs.mkdirSync(media, { recursive: true });
  for (const title of ['One', 'Two', 'Three'])
    fs.copyFileSync(path.join(root, 'assets/demo/sync-test.mp4'), path.join(media, title + '.mp4'));
  load('local-tls').writeCertificate({ directory: path.dirname(config.tlsCert), dnsNames: ['localhost'] });
  fs.writeFileSync(configFile, require(path.join(root, 'node_modules/yaml')).stringify(settings), { flag: 'wx' });
}

async function populate(app) {
  const { registry, watch } = app;
  const { store, queue } = watch.roomState;
  const { userId } = await app.localAccounts.createFirst({ ...credentials, name: 'Operator', subject });
  registry.credential('plex', '999001', { token: 'release-fixture-token' });
  const { id } = await store.create(userId, { name: 'Release room', visibility: 'private', keepEmpty: true });
  const provider = await watch.providers.select('folders:local');
  const { items } = await provider.root.browse({ section: 'films' });
  assert.equal(items.length, 3);
  const [first, ...rest] = items.map(item => ({ ...item, mediaId: item.id, serverId: 'folders:local', duration: 60 }));
  await queue.playNow(id, userId, first);
  for (const item of rest) await queue.add(id, userId, item);
  const room = store.get(id);
  await store.checkpoint(id, room.checkpointRevision, { ...room.bookmark, position: 3.25 });
  registry.meta('release-fixture', JSON.stringify({ userId, id }));
  await registry.flush();
}

async function state(config) {
  const tls = { cert: read(config.tlsCert), key: read(config.tlsKey) };
  const app = load('app').createApp(config, { logger: load('logger').silentLogger, tls });
  try {
    if (mode === 'seed') await populate(app);
    const { registry, watch } = app;
    const { store, queue } = watch.roomState;
    const { userId, id } = JSON.parse(registry.meta('release-fixture'));
    const room = store.get(id);
    assert.equal(room.creatorId, userId);
    assert.equal(registry.canonical(userId).id, userId);
    assert.equal(registry.credential('plex', '999001').token, 'release-fixture-token');
    const encrypted = registry.db
      .prepare('SELECT value FROM credentials WHERE provider=? AND subject=?')
      .get('plex', '999001');
    const order = queue.list(id).items.map(item => [item.id, item.title, item.mediaId]);
    assert.equal(order.length, 2);
    assert.equal(room.bookmark.position, 3.25);
    const schema = registry.db.prepare('PRAGMA user_version').get().user_version;
    assert.equal(schema, load('storage').SCHEMA_VERSION);
    return {
      version: build.version,
      commit: build.commit,
      schema,
      account: userId,
      room: id,
      roomName: room.name,
      order,
      bookmark: room.bookmark.position,
      encrypted: hash(encrypted.value),
      key: hash(read(config.credentialKeyFile)),
      tls: hash(Buffer.concat([tls.cert, tls.key])),
      yaml: hash(read(configFile)),
    };
  } finally {
    await app.close();
  }
}

async function login(config) {
  const ca = read(config.tlsCert);
  const headers = { origin, 'content-type': 'application/json' };
  function request(route, payload, timeout = 120000) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        origin + route,
        {
          ca,
          family: 4,
          headers,
          method: payload ? 'POST' : 'GET',
          signal: AbortSignal.timeout(timeout),
        },
        res => {
          const chunks = [];
          res.on('data', data => chunks.push(data));
          res.on('error', reject);
          res.on('end', () => {
            if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
            if (res.headers['set-cookie'])
              headers.cookie = res.headers['set-cookie'].map(c => c.split(';')[0]).join('; ');
            resolve(Buffer.concat(chunks));
          });
        },
      );
      req.on('error', reject);
      req.end(payload && JSON.stringify(payload));
    }).catch(error => {
      const detail = error.code === 'ABORT_ERR' ? 'timed out after ' + timeout + ' ms' : error.message;
      throw Object.assign(new Error(route + ': ' + detail, { cause: error }), { code: error.code });
    });
  }
  // Inno Setup exits before bootstrap has restarted the tray.
  const deadline = Date.now() + 90000;
  for (;;) {
    try {
      const health = JSON.parse(await request('/health', undefined, Math.max(1, deadline - Date.now())));
      assert.ok(
        health.ok && !health.setup && health.version === build.version,
        'Expected the selected build to be running',
      );
      break;
    } catch (error) {
      if (Date.now() >= deadline || !['ECONNREFUSED', 'ECONNRESET'].includes(error.code)) throw error;
      await delay(300);
    }
  }
  await request('/api/local-accounts/sign-in', credentials);
  const me = JSON.parse(await request('/api/me'));
  assert.ok(me.loggedIn && me.csrf);
  headers['x-csrf-token'] = me.csrf;
  const archive = await request('/api/operator/backup', { confirm: true });
  assert.ok(archive.length > 100 && archive.readUInt32LE() === 0x04034b50, 'Expected a backup ZIP');
  return { version: build.version, signedIn: true, backup: true };
}

async function main() {
  if (mode === 'seed') seedConfig();
  const config = load('config').loadConfig(configFile, []);
  assert.ok(
    config.serverOperator.identities.some(id => id.provider === 'local' && id.subject === subject),
    'Refusing a non-fixture configuration',
  );
  assert.equal(config.publicUrl, origin);
  console.log(JSON.stringify(mode === 'login' ? await login(config) : await state(config)));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
