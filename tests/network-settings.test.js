'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const { loadConfig } = require('../server/config');
const { createConfigEditor } = require('../server/config-editor');
const { certificateCovers, createCertificate } = require('../server/local-tls');
const { silentLogger } = require('../server/logger');
const { createNetworkTrial, networkChanges, networkChoice, resolveNetwork } = require('../server/network-settings');

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

/** A configured server in a folder of its own, open to this computer only. */
function installation(t, { port = 6767, commonName = 'uburoom', server = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-network-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const certs = path.join(dir, 'data', 'certs');
  fs.mkdirSync(certs, { recursive: true });
  const { certPem, keyPem } = createCertificate({ commonName });
  fs.writeFileSync(path.join(certs, 'server-cert.pem'), certPem);
  fs.writeFileSync(path.join(certs, 'server-key.pem'), keyPem);
  const file = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    file,
    '# kept comment\n' +
      YAML.stringify({
        server: {
          host: '127.0.0.1',
          port,
          public_url: `https://localhost:${port}`,
          tls_cert: 'data/certs/server-cert.pem',
          tls_key: 'data/certs/server-key.pem',
          ...server,
        },
        operator: { identities: ['local:operator'] },
        access: { accounts: true, discord_server: false, source_members: [], password: false },
        guests: { enabled: false },
        sources: [],
        storage: {
          data_directory: 'data',
          credential_key_file: path.join(dir, 'keys', 'credentials.key').replaceAll('\\', '/'),
        },
        logging: { level: 'error', requests: false, file: '' },
      }),
  );
  const editor = createConfigEditor(file, { logger: silentLogger });
  const network = { origin: `https://localhost:${port}`, published: false, runningPort: port };
  return {
    ...{ dir, file, certs, editor, network, trial: path.join(dir, 'data', 'network-trial.json') },
    load: () => loadConfig(file, []),
    settings: () => YAML.parse(fs.readFileSync(file, 'utf8')).server,
    async save(change) {
      const { revision, settings } = await editor.readEditable({ network });
      return editor.save(
        {
          revision,
          changes: {
            'server.network': { ...settings['server.network'], trustedProxies: ['127.0.0.1', '::1'], ...change },
          },
        },
        { network },
      );
    },
  };
}
const context = { origin: 'https://localhost:6767', published: false };

test('a network choice expands to matching server settings and reads back as itself', async t => {
  const f = installation(t);
  await f.save({ where: 'internet', route: 'cloudflare', publicUrl: 'https://watch.example.com' });
  const server = f.settings();
  assert.equal(server.public_url, 'https://watch.example.com');
  assert.equal(server.listen, 'http-proxy');
  assert.equal(server.trusted_proxy_header, 'cf-connecting-ip');
  assert.equal(server.host || '127.0.0.1', '127.0.0.1');
  const { where, route, publicUrl } = networkChoice(f.load());
  assert.deepEqual(
    { where, route, publicUrl },
    { where: 'internet', route: 'cloudflare', publicUrl: 'https://watch.example.com' },
  );
  assert.match(fs.readFileSync(f.file, 'utf8'), /# kept comment/);
});

test('saving an unchanged choice changes nothing and keeps hand-written details', t => {
  const f = installation(t, {
    server: { public_url: 'https://192.168.1.20:6767', host: '192.168.1.20', lan_url: 'https://media.local:6767' },
  });
  const config = f.load();
  assert.deepEqual(networkChanges(config, networkChoice(config), context).changes, {});
  const moved = networkChanges(config, { ...networkChoice(config), port: 7000 }, context).changes;
  assert.deepEqual(moved, { port: 7000, public_url: 'https://192.168.1.20:7000' });
});

test('a proxy on another machine can reach the listener; a local one stays on loopback', () => {
  const resolve = trustedProxies =>
    resolveNetwork(
      { where: 'internet', route: 'caddy', publicUrl: 'https://watch.example.com', trustedProxies },
      { port: 6767, options: /** @type {any} */ ({}), published: false },
    ).host;
  assert.equal(resolve(['127.0.0.1', '::1']), '127.0.0.1');
  assert.equal(resolve(['192.168.1.5']), '0.0.0.0');
});

test('a refused network choice says why and writes nothing', async t => {
  const f = installation(t);
  const before = fs.readFileSync(f.file, 'utf8');
  await assert.rejects(f.save({ where: 'internet', route: 'caddy', publicUrl: 'watch.example.com' }), {
    code: 'CONFIG_NETWORK',
    message: /HTTPS address/,
  });
  const busy = net.createServer();
  await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve));
  t.after(() => busy.close());
  const { port } = /** @type {net.AddressInfo} */ (busy.address());
  await assert.rejects(f.save({ port }), { code: 'CONFIG_NETWORK', message: /can’t be used/ });
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.equal(fs.existsSync(f.trial), false);
});

test('a direct address gets a certificate that covers it; someone else’s certificate is never replaced', async t => {
  const direct = { where: 'internet', route: 'https', publicUrl: 'https://watch.example.com', allowLan: false };
  const own = installation(t);
  await own.save(direct);
  const pem = fs.readFileSync(path.join(own.certs, 'server-cert.pem'));
  assert.ok(certificateCovers(pem, ['watch.example.com', 'localhost']));
  const custom = installation(t, { commonName: 'someone else' });
  const before = fs.readFileSync(path.join(custom.certs, 'server-cert.pem'), 'utf8');
  await assert.rejects(custom.save(direct), { code: 'CONFIG_NETWORK', message: /certificate/ });
  assert.equal(fs.readFileSync(path.join(custom.certs, 'server-cert.pem'), 'utf8'), before);
});

test('a network change is dropped unless confirmed, and later edits elsewhere survive', async t => {
  const f = installation(t);
  const original = f.settings();
  await f.save({ where: 'internet', route: 'caddy', publicUrl: 'https://typo.example.com' });
  await f.save({ where: 'internet', route: 'caddy', publicUrl: 'https://second.example.com' });
  const { revision } = await f.editor.readEditable({ network: f.network });
  await f.editor.save({ revision, changes: { 'server.name': 'Living room' } });
  let restarted;
  const restart = new Promise(resolve => (restarted = resolve));
  const services = {
    restore: previous => f.editor.restoreNetwork(previous),
    restart: () => restarted(),
    logger: silentLogger,
    delay: 20,
  };
  const trial = createNetworkTrial(f.load(), services);
  const keepAlive = setTimeout(() => {}, 10000);
  trial.start();
  await restart;
  clearTimeout(keepAlive);
  assert.deepEqual(f.settings(), { ...original, name: 'Living room' });
  assert.equal(fs.existsSync(f.trial), false);

  await f.save({ where: 'internet', route: 'caddy', publicUrl: 'https://right.example.com' });
  const kept = createNetworkTrial(f.load(), services);
  kept.confirm();
  assert.equal(await kept.revert('late'), false);
  assert.equal(f.settings().public_url, 'https://right.example.com');
  assert.equal(fs.existsSync(f.trial), false);
});

test('a hand edit after a saved network change ends the trial', async t => {
  const f = installation(t);
  await f.save({ where: 'internet', route: 'caddy', publicUrl: 'https://one.example.com' });
  fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('one.example.com', 'two.example.com'));
  const trial = createNetworkTrial(f.load(), { restore: assert.fail, restart: assert.fail, logger: silentLogger });
  assert.equal(trial.active, false);
  assert.equal(fs.existsSync(f.trial), false);
});

test('a server that cannot listen at its new port starts again at the previous one', async t => {
  const { startServer } = require('../server/start');
  const port = await freePort();
  const f = installation(t, { port });
  const next = await freePort();
  await f.save({ port: next });
  // Taken between saving and the restart.
  const busy = net.createServer();
  await new Promise(resolve => busy.listen(next, '127.0.0.1', resolve));
  t.after(() => busy.close());
  const server = await startServer(f.load(), {
    ...{ logger: silentLogger, signals: false, botStarter: async () => undefined, configFile: f.file, args: [] },
  });
  try {
    assert.equal(f.settings().port, port);
    assert.equal(fs.existsSync(f.trial), false);
  } finally {
    await server.stop({ exitProcess: false });
  }
});
