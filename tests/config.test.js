'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ROOT, configPath, parseConfig, normalizeConfig, loadConfig } = require('../server/config');
const Policy = require('../server/room-policy');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('example YAML is usable, private inputs are absent and defaults preserve existing paths/policy', () => {
  const config = normalizeConfig(parseConfig(fs.readFileSync(path.join(ROOT, 'config.example.yaml'), 'utf8')));
  assert.equal(config.port, 5756);
  assert.equal(config.transcoding.maxJobs, 5);
  assert.equal(config.host, '127.0.0.1');
  assert.deepEqual(config.trustedProxies, []);
  assert.equal(config.trustedProxyHeader, 'x-forwarded-for');
  assert.deepEqual(config.sources, [], 'the example configures no source until one is filled in');
  assert.equal(config.botToken, '');
  assert.deepEqual(config.channels, []);
  assert.deepEqual(config.roomPermissions, Policy.policy());
  assert.equal(config.pauseOnBuffering, false);
  assert.deepEqual(config.roomAdministrators, { discord: [], plex: [], discordRoles: [], identities: [] });
  assert.deepEqual(config.trustedMembers, { discord: [], plex: [], discordRoles: [], identities: [] });
  assert.deepEqual(config.serverOperator, { identities: [] });
  assert.deepEqual(
    [config.accessPolicy.discordServer, config.accessPolicy.sourceMembers, config.accessPolicy.password],
    [true, [], false],
    'Discord server members are let in by default; nothing else is',
  );
  assert.equal(config.accountFile, path.join(ROOT, 'data/accounts.sqlite'));
  const environment = { HOME: path.join(os.tmpdir(), 'old-home') };
  assert.equal(
    normalizeConfig({}, { environment, platform: 'linux' }).credentialKeyFile,
    path.join(environment.HOME, '.local/share/uburoom/credentials.key'),
  );
});

test('custom file, mount paths, native lists and quoted snowflakes survive from a different cwd', t => {
  const dir = temporary(t),
    file = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    file,
    `
sources:
  - id: 'living-room'
    type: 'plex'
    url: 'http://127.0.0.1:32400'
    token: 'token:#with punctuation'
operator:
  identities: ['discord:456789012345678901', 'plex:102', 'local:alice']
discord:
  client_id: '123456789012345678'
  command_channel_ids: ['234567890123456789']
server:
  host: '0.0.0.0'
  port: 7654
  public_url: 'https://watch.example'
  tls_cert: 'tls/cert.pem'
storage:
  data_directory: './persist'
  credential_key_file: './private/original.key'
rooms:
  viewer_permissions: [playPause, seek]
  admin_plex_ids: ['101']
  admin_discord_ids: ['345678901234567890']
`,
  );
  const config = loadConfig(file);
  assert.equal(config.configFile, file);
  assert.equal(config.tlsCert, path.join(dir, 'tls/cert.pem'));
  assert.equal(config.accountFile, path.join(dir, 'persist/accounts.sqlite'));
  assert.equal(config.credentialKeyFile, path.join(dir, 'private/original.key'));
  assert.equal(config.sources[0].token, 'token:#with punctuation');
  assert.deepEqual(config.serverOperator.identities, [
    { provider: 'discord', subject: '456789012345678901' },
    { provider: 'plex', subject: '102' },
    { provider: 'local', subject: 'alice' },
  ]);
  assert.deepEqual(config.channels, ['234567890123456789']);
  assert.deepEqual(config.roomAdministrators.plex, ['101']);
  assert.equal(config.roomPermissions.viewer.seek, true);
  assert.equal(config.roomPermissions.viewer.chooseMedia, false);
  assert.equal(configPath(['--config', file]), file);
  assert.equal(configPath(['--config=' + file]), file);
  assert.equal(configPath([]), path.join(ROOT, 'config.yaml'));
  assert.throws(() => configPath(['--config']), /requires/);
  assert.throws(() => configPath(['--config=a', '--config=b']), /once/);
});

test('doctor reports a server without Original whose only route is a transcoder no source has', () => {
  const { checkConversionRoute } = require('../scripts/doctor');
  const config = (sources, outputs, allow_original = false) =>
    normalizeConfig({ sources, transcoding: { outputs, allow_original, qualities: [[1080, 8]] } });
  const youtube = [{ id: 'y', type: 'youtube' }],
    plex = [{ id: 'p', type: 'plex', url: 'http://plex.invalid:32400', token: 'fixture' }];
  assert.equal(checkConversionRoute(config(youtube, ['provider']))[0]?.status, 'fail');
  assert.deepEqual(checkConversionRoute(config(plex, ['provider'])), []);
  assert.deepEqual(checkConversionRoute(config(youtube, ['av1'])), []);
  assert.deepEqual(checkConversionRoute(config(youtube, ['provider'], true)), []);
});

test('a server without Original must be allowed to convert', () => {
  for (const transcoding of [{ policy: 'disabled' }, { outputs: [] }]) {
    const offered = { qualities: [[1080, 8]], ...transcoding };
    assert.throws(
      () => normalizeConfig({ transcoding: { ...offered, allow_original: false } }),
      /allow_original: false needs conversion/,
    );
    assert.doesNotThrow(() => normalizeConfig({ transcoding: offered }), 'Original still plays what browsers can');
  }
});

test('direct Plex delivery is per source: a secure origin and a dedicated non-owner token', () => {
  const plex = settings => normalizeConfig({ sources: [{ id: 'p', type: 'plex', ...settings }] }).sources[0];
  const direct = { url: 'http://plex.example', token: 'owner', direct_token: 'dedicated' };
  assert.deepEqual(plex({ ...direct, delivery: 'auto', client_url: 'https://plex.example:32400/' }).delivery, {
    mode: 'auto',
    clientUrl: 'https://plex.example:32400',
    lanClientUrl: '',
    token: 'dedicated',
  });
  assert.deepEqual(
    plex({
      ...direct,
      delivery: 'auto',
      client_url: 'https://plex.example:32400',
      lan_client_url: 'https://plex-lan.example:32400/',
    }).delivery,
    {
      mode: 'auto',
      clientUrl: 'https://plex.example:32400',
      lanClientUrl: 'https://plex-lan.example:32400',
      token: 'dedicated',
    },
  );
  const base = { url: 'http://plex.example', token: 'owner' };
  for (const [settings, message] of [
    [{ ...base, delivery: 'direct' }, /delivery must be proxy or auto/],
    [{ ...direct, delivery: 'auto' }, /client_url/],
    [{ ...base, client_url: 'http://plex.example' }, /HTTPS origin/],
    [{ ...base, client_url: 'https://user:secret@plex.example' }, /HTTPS origin/],
    [{ ...base, client_url: 'https://plex.example/path' }, /HTTPS origin/],
    [
      { ...direct, delivery: 'auto', client_url: 'https://plex.example', lan_client_url: 'http://plex-lan.example' },
      /HTTPS/,
    ],
    // auto needs the dedicated account, never the source's own token, and the token means nothing without auto.
    [{ ...base, delivery: 'auto', client_url: 'https://plex.example' }, /direct_token is required/],
    [{ ...base, direct_token: 'owner', delivery: 'auto', client_url: 'https://plex.example' }, /non-owner/],
    [{ ...direct }, /only with delivery: 'auto'/],
    [{ token: 'owner' }, /url must be/],
    [{ url: 'http://plex.example' }, /token is required/],
    [{ ...base, fallback_token: 'x' }, /unknown Plex setting/],
  ])
    assert.throws(() => plex(settings), message);
});

test('sources: ids, types and names are checked, and two entries cannot be the same server', () => {
  const plex = (id, extra = {}) => ({ id, type: 'plex', url: 'http://' + id + '.example', token: 't', ...extra });
  const config = normalizeConfig({
    sources: [
      plex('living-room', { name: 'Living Room' }),
      plex('cabin'),
      { id: 'jf', type: 'jellyfin', url: 'http://jf.example/base/', api_key: 'k', user: 'Viewer' },
      { id: 'films', type: 'folders', libraries: [{ id: 'films', name: 'Films', paths: ['films'] }] },
      { id: 'tv', type: 'folders', libraries: [{ id: 'tv', name: 'TV', type: 'shows', paths: ['tv'] }] },
    ],
  });
  assert.deepEqual(
    config.sources.map(source => [source.id, source.type, source.name]),
    [
      ['living-room', 'plex', 'Living Room'],
      ['cabin', 'plex', ''],
      ['jf', 'jellyfin', ''],
      ['films', 'folders', ''],
      ['tv', 'folders', ''],
    ],
  );
  assert.equal(config.sources[2].url, 'http://jf.example/base');
  assert.equal(config.sources[4].libraries[0].type, 'shows');
  for (const [sources, message] of [
    ['plex', /sources must be a list/],
    [[{ type: 'plex' }], /id must be/],
    [[{ id: 'bad id', type: 'plex' }], /id must be/],
    [[{ id: 'x', type: 'emby' }], /type must be one of/],
    [[{ ...plex('x'), name: 7 }], /name must be/],
    [[plex('x'), plex('x', { url: 'http://other.example' })], /must not repeat an id/],
    [[plex('a'), plex('b', { url: 'http://a.example' })], /same url/],
    [[plex('a', { machine_identifier: 'm' }), plex('b', { machine_identifier: 'm' })], /same machine_identifier/],
    [
      [
        { id: 'a', type: 'folders', libraries: [{ id: 'films', name: 'A', paths: ['a'] }] },
        { id: 'b', type: 'folders', libraries: [{ id: 'films', name: 'B', paths: ['b'] }] },
      ],
      /repeat a library id/,
    ],
    [
      [
        { id: 'a', type: 'folders', libraries: [{ id: 'one', name: 'A', paths: ['same'] }] },
        { id: 'b', type: 'folders', libraries: [{ id: 'two', name: 'B', paths: ['same'] }] },
      ],
      /repeat a folder/,
    ],
    [[{ id: 'f', type: 'folders', libraries: [] }], /libraries requires/],
    [[{ id: 'j', type: 'jellyfin', url: 'http://jf.example' }], /api_key is required/],
  ])
    assert.throws(() => normalizeConfig({ sources }), message);
});

test('malformed YAML and unsupported structures never echo secret source text', () => {
  const secret = 'super-private-token';
  for (const source of [
    `plex: {token: '${secret}'\n`,
    `plex:\n  token: '${secret}'\n  token: other`,
    `plex: !unknown '${secret}'`,
    `plex: &anchor {token: '${secret}'}\ndiscord: *anchor`,
    `plex: {}\n---\nplex: {token: '${secret}'}`,
  ]) {
    assert.throws(
      () => parseConfig(source),
      error => !error.message.includes(secret),
    );
  }
  for (const value of [
    null,
    [],
    { typo: {} },
    { server: { port: 0 } },
    { operator: { identities: ['discord:alice'] } },
    { operator: { identities: ['jellyfin:1'] } },
    { rooms: { viewer_permissions: ['manageHosts'] } },
    { server: { public_url: 'http://localhost' } },
    { server: { public_url: 'https://private:token@example.com' } },
    { server: { public_url: 'https://example.com/path' } },
    { storage: { credential_key_file: path.join(ROOT, 'key') } },
    { rooms: { default_room_leader: 'invalid' } },
  ]) {
    assert.throws(() => normalizeConfig(value));
  }
  assert.throws(
    () =>
      normalizeConfig({
        access: { discord_server: false, password: true },
        secrets: { server_password: '1234567' },
      }),
    /at least 8 characters/,
  );
  const identityLeader = normalizeConfig({
    rooms: {
      creators: 'nobody',
      default_room_leader: 'local:alice',
      admin_identities: ['local:alice', 'jellyfin:' + 'a'.repeat(32) + ':' + 'b'.repeat(32)],
      trusted_identities: ['discord:100000000000000002'],
    },
  });
  assert.deepEqual(identityLeader.defaultRoomLeader, { provider: 'local', subject: 'alice' });
  assert.equal(identityLeader.defaultRoom, true);
  assert.equal(identityLeader.roomCreators, 'nobody');
  assert.throws(
    () => normalizeConfig({ rooms: { default_room: false, creators: 'nobody' } }),
    /no room to watch in/,
    'a server with no default room and no way to make a room is refused',
  );
  assert.deepEqual(identityLeader.roomAdministrators.identities, [
    { provider: 'local', subject: 'alice' },
    { provider: 'jellyfin:' + 'a'.repeat(32), subject: 'b'.repeat(32) },
  ]);
  assert.deepEqual(identityLeader.trustedMembers.identities, [{ provider: 'discord', subject: '100000000000000002' }]);
});

test('access: entry rules are checked, and each sign-in method is offered only for a rule that needs it', () => {
  const plex = { id: 'living-room', type: 'plex', url: 'http://plex.example', token: 't' },
    folders = { id: 'films', type: 'folders', libraries: [{ id: 'films', name: 'Films', paths: ['films'] }] };
  const policy = (access, extra = {}) => normalizeConfig({ sources: [plex, folders], access, ...extra }).accessPolicy;
  assert.deepEqual(policy({ discord_server: true }), {
    discordServer: true,
    sourceMembers: [],
    password: false,
    accounts: false,
    publicWeb: true,
    discord: true,
    plex: false,
    jellyfin: false,
  });
  const members = policy({ discord_server: false, source_members: ['living-room'] });
  assert.deepEqual([members.discord, members.plex], [false, true], 'a Plex member rule offers Plex sign-in');
  const password = normalizeConfig({
    access: { discord_server: false, password: true },
    secrets: { server_password: 'swordfish' },
  });
  assert.equal(password.accessPolicy.password, true);
  assert.equal(password.serverPassword, 'swordfish');
  assert.equal(JSON.stringify(password.accessPolicy).includes('swordfish'), false, 'the rule never holds the secret');
  assert.equal(policy({ discord_server: false, accounts: true }).accounts, true);
  for (const [access, message, extra] of [
    [{ discord_server: false }, /at least one entry rule/],
    [{ source_members: ['cabin'] }, /not in sources/],
    [{ source_members: ['films'] }, /folders sources have no members/],
    [{ source_members: ['living-room', 'living-room'] }, /repeat/],
    [{ password: true }, /requires secrets.server_password/],
    [{ discord_server: true }, /used only with access.password/, { secrets: { server_password: 'x' } }],
  ])
    assert.throws(() => policy(access, extra), message);
});

test('credential key defaults follow each OS and honor explicit paths without migration', t => {
  const home = temporary(t),
    local = path.join(home, 'local'),
    xdg = path.join(home, 'xdg');
  const key = (platform, environment) => normalizeConfig({}, { platform, environment }).credentialKeyFile;
  assert.equal(key('win32', { HOME: home, LOCALAPPDATA: local }), path.join(local, 'uburoom/credentials.key'));
  assert.equal(key('win32', { USERPROFILE: home }), path.join(home, 'AppData/Local/uburoom/credentials.key'));
  assert.equal(key('linux', { HOME: home }), path.join(home, '.local/share/uburoom/credentials.key'));
  assert.equal(
    key('linux', { HOME: home, XDG_DATA_HOME: xdg, LOCALAPPDATA: local }),
    path.join(xdg, 'uburoom/credentials.key'),
  );
  assert.equal(
    key('linux', { HOME: home, XDG_DATA_HOME: 'relative' }),
    path.join(home, '.local/share/uburoom/credentials.key'),
  );
  assert.equal(
    key('darwin', { HOME: home, XDG_DATA_HOME: xdg, LOCALAPPDATA: local }),
    path.join(home, 'Library/Application Support/uburoom/credentials.key'),
  );
  const original = path.join(home, 'original.key');
  fs.writeFileSync(original, 'unchanged');
  assert.equal(
    normalizeConfig({ storage: { credential_key_file: original } }, { platform: 'linux' }).credentialKeyFile,
    original,
  );
  assert.equal(fs.readFileSync(original, 'utf8'), 'unchanged');
});

test('installation doctor validates isolated configurations and reports actionable failures', async t => {
  const { runDoctor } = require('../scripts/doctor');
  const YAML = require('yaml');
  const dir = temporary(t);
  const isolatedCfg = path.join(dir, 'config.yaml');
  const example = parseConfig(fs.readFileSync(path.join(ROOT, 'config.example.yaml'), 'utf8'));
  example.storage = { data_directory: './data', credential_key_file: './credentials.key' };
  example.server = {
    ...(example.server || {}),
    tls_cert: path.join(ROOT, 'certs/server-cert.pem'),
    tls_key: path.join(ROOT, 'certs/server-key.pem'),
  };
  fs.writeFileSync(isolatedCfg, YAML.stringify(example));

  const valid = await runDoctor({ args: ['--config', isolatedCfg, '--json'], silent: true });
  assert.equal(valid.ok, true);
  assert.ok(valid.passed >= 5);
  assert.equal(valid.failures, 0);

  const missing = await runDoctor({
    args: ['--config', path.join(dir, 'missing-config.yaml'), '--json'],
    silent: true,
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.failures >= 1);
  const configFail = missing.checks.find(c => c.name === 'Config file presence');
  assert.equal(configFail.status, 'fail');
  assert.match(configFail.remediation, /config\.example\.yaml/);
});

test('doctor validates database schema, envelope authentication, and cert-key pair match', async t => {
  const { checkStorageAndKey, checkTlsCertificates } = require('../scripts/doctor');
  const dir = temporary(t);
  const dbFile = path.join(dir, 'test.sqlite');
  const keyFile = path.join(dir, 'credentials.key');
  const { DatabaseSync } = require('node:sqlite');
  const crypto = require('node:crypto');

  // 1. Unsupported PRAGMA user_version
  const db1 = new DatabaseSync(dbFile);
  db1.exec('PRAGMA user_version = 99; CREATE TABLE dummy(id TEXT);');
  db1.close();
  const schemaFail = checkStorageAndKey({ accountFile: dbFile, credentialKeyFile: keyFile });
  const schemaCheck = schemaFail.find(c => c.name === 'Database schema compatibility');
  assert.equal(schemaCheck?.status, 'fail');

  // 2. Schema-valid db with mismatched 32-byte key vs matching key
  fs.unlinkSync(dbFile);
  const { initializeSchema } = require('../server/storage');
  const { credentialVault } = require('../server/accounts');
  const originalKey = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, originalKey);
  const vault = credentialVault(keyFile);

  const db2 = new DatabaseSync(dbFile);
  initializeSchema(db2);
  const sealed = vault.seal({ secret: 'supersecret' });
  db2
    .prepare('INSERT INTO credentials(provider, subject, value) VALUES (?, ?, ?)')
    .run('plex', 'test-user', JSON.stringify(sealed));
  db2.close();

  // Test matching key
  const matchPass = checkStorageAndKey({ accountFile: dbFile, credentialKeyFile: keyFile });
  const matchCheck = matchPass.find(c => c.name === 'Credential key match');
  assert.equal(matchCheck?.status, 'pass');

  // Test mismatched 32-byte key
  const wrongKeyFile = path.join(dir, 'wrong.key');
  fs.writeFileSync(wrongKeyFile, crypto.randomBytes(32));
  const mismatchFail = checkStorageAndKey({ accountFile: dbFile, credentialKeyFile: wrongKeyFile });
  const mismatchCheck = mismatchFail.find(c => c.name === 'Credential key match');
  assert.equal(mismatchCheck?.status, 'fail');

  // Canary-only database (empty credentials) detects mismatched key
  const canaryDbFile = path.join(dir, 'canary.sqlite');
  const db3 = new DatabaseSync(canaryDbFile);
  initializeSchema(db3);
  db3
    .prepare('INSERT INTO meta(key, value) VALUES (?, ?)')
    .run('credentialKeyCanary', JSON.stringify(vault.seal('uburoom-credential-key-v1')));
  db3.close();
  assert.equal(
    checkStorageAndKey({ accountFile: canaryDbFile, credentialKeyFile: keyFile }).find(
      c => c.name === 'Credential key match',
    )?.status,
    'pass',
  );
  assert.equal(
    checkStorageAndKey({ accountFile: canaryDbFile, credentialKeyFile: wrongKeyFile }).find(
      c => c.name === 'Credential key match',
    )?.status,
    'fail',
  );

  // 3. TLS cert-key pair & public_url coverage check
  const certFile = path.join(ROOT, 'certs', 'server-cert.pem');
  const validKeyFile = path.join(ROOT, 'certs', 'server-key.pem');
  const certPass = checkTlsCertificates({
    publicUrl: 'https://localhost:5756',
    tlsCert: certFile,
    tlsKey: validKeyFile,
  });
  const certMatchPass = certPass.find(c => c.name === 'Certificate & key match');
  assert.equal(certMatchPass?.status, 'pass');
  assert.equal(certPass.find(c => c.name === 'Public URL certificate coverage')?.status, 'pass');
  const certUncovered = checkTlsCertificates({
    publicUrl: 'https://other.example:5756',
    tlsCert: certFile,
    tlsKey: validKeyFile,
  });
  assert.equal(certUncovered.find(c => c.name === 'Public URL certificate coverage')?.status, 'warn');

  // Generate mismatched private key
  const { privateKey: wrongPrivateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrongKeyPath = path.join(dir, 'wrong-server-key.pem');
  fs.writeFileSync(wrongKeyPath, wrongPrivateKey.export({ type: 'pkcs8', format: 'pem' }));
  const certFail = checkTlsCertificates({
    publicUrl: 'https://localhost:5756',
    tlsCert: certFile,
    tlsKey: wrongKeyPath,
  });
  const certMatchFail = certFail.find(c => c.name === 'Certificate & key match');
  assert.equal(certMatchFail?.status, 'fail');
});

test('server.trusted_proxies and server.trusted_proxy_header validate addresses, CIDRs and header choices', () => {
  const valid = normalizeConfig({
    server: {
      trusted_proxies: ['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', 'fc00::/7', '::ffff:127.0.0.1'],
      trusted_proxy_header: 'cf-connecting-ip',
    },
  });
  assert.deepEqual(valid.trustedProxies, [
    '127.0.0.1',
    '::1',
    '10.0.0.0/8',
    '172.16.0.0/12',
    'fc00::/7',
    '::ffff:127.0.0.1',
  ]);
  assert.equal(valid.trustedProxyHeader, 'cf-connecting-ip');
  assert.equal(normalizeConfig({ server: { trusted_proxy_header: 'x-real-ip' } }).trustedProxyHeader, 'x-real-ip');
  assert.deepEqual(normalizeConfig({ server: { trusted_proxies: [] } }).trustedProxies, []);
  for (const server of [
    { trusted_proxies: '127.0.0.1' },
    { trusted_proxies: [123] },
    { trusted_proxies: [''] },
    { trusted_proxies: ['not-an-ip'] },
    { trusted_proxies: ['127.0.0.1,10.0.0.1'] },
    { trusted_proxies: [' 127.0.0.1 '] },
    { trusted_proxies: ['10.0.0.0/33'] },
    { trusted_proxies: ['10.0.0.0/-1'] },
    { trusted_proxies: ['10.0.0.0/'] },
    { trusted_proxies: ['10.0.0.0/08'] },
    { trusted_proxies: ['10.0.0.0/8/1'] },
    { trusted_proxies: ['::1/129'] },
    { trusted_proxy_header: 'forwarded' },
    { trusted_proxy_header: 'X-Forwarded-For' },
    { trusted_proxy_header: 123 },
  ]) {
    assert.throws(() => normalizeConfig({ server }));
  }
});

test('.dockerignore excludes secrets, keys, databases and config backups while keeping runtime build files', () => {
  const raw = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  const patterns = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => ({ exclude: !line.startsWith('!'), pattern: line.replace(/^!|\/+$/g, '') }));
  const ignored = candidate => {
    const parts = candidate.split('/');
    const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
    return (
      patterns.findLast(
        ({ pattern }) => pattern === '**' || prefixes.some(prefix => path.posix.matchesGlob(prefix, pattern)),
      )?.exclude ?? false
    );
  };
  for (const sensitive of [
    'secrets/credentials.key',
    '.uburoom-config-20261117/original.yaml',
    'root.key',
    'nested/dir/private.key',
    'certs/server-cert.pem',
    'nested/tls/cert.pem',
    'nested/cert.pfx',
    'nested/cert.p12',
    'data/accounts.sqlite',
    'backup/accounts.sqlite-wal',
    'backup/archive.db',
    'config.yaml',
    'config/config.yaml',
    'config/data/accounts.sqlite',
    'server/.env',
    'server/example/private.key',
  ]) {
    assert.equal(ignored(sensitive), true, `expected .dockerignore to exclude ${sensitive}`);
  }
  for (const required of [
    'package.json',
    'package-lock.json',
    'server/index.js',
    'shared/engine.mjs',
    'web/index.html',
    'diagnostics/report.js',
    'assets/demo/sync-test.mp4',
    'scripts/doctor.js',
    'config.example.yaml',
    'LICENSE',
  ]) {
    assert.equal(ignored(required), false, `expected .dockerignore to preserve ${required}`);
  }
});

test('server.lan_url validates as an optional distinct HTTPS origin and doctor warns on unreachable setups', t => {
  const valid = normalizeConfig({
    server: {
      host: '0.0.0.0',
      public_url: 'https://watch.example',
      lan_url: 'https://192.168.1.10:5756',
    },
  });
  assert.equal(valid.lanUrl, 'https://192.168.1.10:5756');
  assert.equal(
    normalizeConfig({ server: { host: '0.0.0.0', public_url: 'https://watch.example', lan_url: 'auto' } }).lanUrl,
    'auto',
  );
  assert.equal(normalizeConfig({ server: { public_url: 'https://watch.example', lan_url: '' } }).lanUrl, undefined);

  for (const bad of [
    'http://192.168.1.10:5756',
    'https://192.168.1.10:5756/watch',
    'https://192.168.1.10:5756/?a=1',
    'https://user:pass@192.168.1.10:5756',
    'not-a-url',
  ]) {
    assert.throws(
      () => normalizeConfig({ server: { public_url: 'https://watch.example', lan_url: bad } }),
      /server\.lan_url must be 'auto' or an HTTPS origin/,
      `expected ${bad} to be rejected`,
    );
  }
  assert.throws(
    () =>
      normalizeConfig({
        server: { public_url: 'https://watch.example', lan_url: 'https://watch.example:443' },
      }),
    /server\.lan_url must differ from server\.public_url/,
  );

  const { checkConfiguration } = require('../scripts/doctor');
  const dir = temporary(t);
  const loopbackFile = path.join(dir, 'loopback.yaml');
  fs.writeFileSync(
    loopbackFile,
    "server:\n  host: '127.0.0.1'\n  public_url: 'https://watch.example'\n  lan_url: 'https://192.168.1.10:5756'\n",
  );
  const loopbackChecks = checkConfiguration(loopbackFile).checks;
  assert.ok(
    loopbackChecks.some(c => c.name === 'LAN URL bind address' && c.status === 'warn'),
    'expected doctor to warn when lan_url is paired with loopback server.host',
  );

  const proxyFile = path.join(dir, 'proxy.yaml');
  fs.writeFileSync(
    proxyFile,
    "server:\n  listen: 'http-proxy'\n  host: '0.0.0.0'\n  public_url: 'https://watch.example'\n  lan_url: 'https://192.168.1.10:5756'\n  trusted_proxies: ['127.0.0.1']\n",
  );
  const proxyChecks = checkConfiguration(proxyFile).checks;
  assert.ok(
    proxyChecks.some(c => c.name === 'LAN URL with http-proxy' && c.status === 'warn'),
    'expected doctor to warn when lan_url is paired with http-proxy mode',
  );
});

test('Doctor reports Discord destination checks safely when Discord is offline', async t => {
  const guildA = '100000000000000001';
  const guildB = '100000000000000002';
  const textA = '200000000000000001';
  const { checkProviderConnectivity } = require('../scripts/doctor');
  const dir = temporary(t);
  const longHost = 'https://' + 'w'.repeat(90) + '.example.invalid';
  const cfgPath = path.join(dir, 'discord-policy.yaml');
  fs.writeFileSync(
    cfgPath,
    [
      'server:',
      `  public_url: '${longHost}'`,
      'discord:',
      "  bot_token: 'fixture-bot-token-0123456789'",
      `  excluded_guild_ids: ['${guildA}']`,
      '  guild_defaults:',
      `    '${guildA}':`,
      '      external_events: true',
      `      text_channels: ['${textA}']`,
      `    '${guildB}':`,
      '      external_events: true',
      '',
    ].join('\n'),
  );
  const cfg = loadConfig(cfgPath);
  const connWarn = await checkProviderConnectivity(cfg, {
    fetchDiscord: async () => {
      throw new Error('Discord offline');
    },
  });
  assert.ok(connWarn.some(c => c.name === `Discord destination (${guildA})` && c.status === 'warn'));
  assert.ok(connWarn.some(c => c.name === 'Discord External event invite length' && c.status === 'warn'));
  assert.ok(
    connWarn.some(
      c => c.name === 'Discord destination verification' && c.status === 'warn' && c.message.includes('Local'),
    ),
  );
});

test('normalizeConfig resolves sibling ffprobe when tools.ffprobe is blank and prefers bundled ../runtime/ffmpeg over PATH', async t => {
  const foldersSource = require('../server/sources/folders');
  const root = temporary(t);
  const exe = name => (process.platform === 'win32' ? name + '.exe' : name);
  const makeExecutable = filePath => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return filePath;
  };
  const dataDir = path.join(root, 'data');
  const mediaDir = path.join(root, 'Films');
  fs.mkdirSync(mediaDir, { recursive: true });

  const customDir = path.join(root, 'custom-ffmpeg');
  const customFfmpeg = makeExecutable(path.join(customDir, exe('ffmpeg')));
  const customFfprobe = makeExecutable(path.join(customDir, exe('ffprobe')));
  const explicitCfg = normalizeConfig(
    {
      storage: {
        credential_key_file: path.join(os.tmpdir(), 'uburoom-test-key-' + Date.now() + '.key'),
        data_directory: dataDir,
      },
      tools: { ffmpeg: customFfmpeg, ffprobe: '' },
      sources: [{ id: 'films', type: 'folders', libraries: [{ id: 'movies', name: 'Movies', paths: [mediaDir] }] }],
    },
    { base: root, root: path.join(root, 'slot', 'app'), environment: { PATH: '' }, discoverTools: true },
  );
  assert.equal(explicitCfg.ffmpegPath, customFfmpeg);
  assert.equal(explicitCfg.ffprobePath, customFfprobe);
  const folderChecks = await foldersSource.check(explicitCfg.sources[0], {
    ffmpeg: explicitCfg.ffmpegPath,
    ffprobe: explicitCfg.ffprobePath,
  });
  assert.equal(folderChecks.find(row => row.name === 'Folder media tools')?.status, 'pass');

  const slotDir = path.join(root, 'versions', '0.5.3-test');
  const slotAppDir = path.join(slotDir, 'app');
  const bundledFfmpeg = makeExecutable(path.join(slotDir, 'runtime', 'ffmpeg', exe('ffmpeg')));
  const bundledFfprobe = makeExecutable(path.join(slotDir, 'runtime', 'ffmpeg', exe('ffprobe')));
  const pathDir = path.join(root, 'system-path');
  makeExecutable(path.join(pathDir, exe('ffmpeg')));
  makeExecutable(path.join(pathDir, exe('ffprobe')));
  fs.mkdirSync(slotAppDir, { recursive: true });

  const bundledCfg = normalizeConfig(
    {
      storage: {
        credential_key_file: path.join(os.tmpdir(), 'uburoom-test-key2-' + Date.now() + '.key'),
        data_directory: dataDir,
      },
      tools: { ffmpeg: '', ffprobe: '' },
    },
    { base: root, root: slotAppDir, environment: { PATH: pathDir }, discoverTools: true },
  );
  assert.equal(bundledCfg.ffmpegPath, bundledFfmpeg);
  assert.equal(bundledCfg.ffprobePath, bundledFfprobe);

  const overrideCfg = normalizeConfig(
    {
      storage: {
        credential_key_file: path.join(os.tmpdir(), 'uburoom-test-key3-' + Date.now() + '.key'),
        data_directory: dataDir,
      },
      tools: { ffmpeg: customFfmpeg, ffprobe: '' },
    },
    { base: root, root: slotAppDir, environment: { PATH: pathDir }, discoverTools: true },
  );
  assert.equal(overrideCfg.ffmpegPath, customFfmpeg);
});
