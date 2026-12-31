'use strict';
// First-run setup (docs/first-run-setup.md): setup mode starts only without a config file, every step
// is behind the setup code and session, each step is checked by the server, the first config is
// written once (valid, private, never over an existing file) and the operator arrives in the normal
// app on the same port already signed in. No answer carries a token, key or password.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const YAML = require('yaml');

// Setup's config leaves the credential key at its default place: keep it in a temporary folder.
const KEYS = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-setup-keys-'));
process.env.LOCALAPPDATA = KEYS;
process.env.XDG_DATA_HOME = KEYS;
process.env.HOME = KEYS;
test.after(() => fs.rmSync(KEYS, { recursive: true, force: true }));

const { startServer, startWithSetup } = require('../server/start');
const { LocalAccountsRepo } = require('../server/repositories/local-accounts');
const { needsSetup, allowedHost, startSetup } = require('../server/setup');
const { createSetupGuard, MAX_WRONG, SESSION_MS } = require('../server/setup/code');
const { runTailscale, probeTailscale, enableTailscaleFunnel } = require('../server/setup/tailscale');
const { createNetworkRouteDrafts } = require('../web/setup/network-drafts.js');
const { NO_TAILSCALE, describeTailscale } = require('../web/tailscale-status.js');
const { createSourceFlow, SourceFlowClosed } = require('../web/setup/source-flow.js');
const { createConfigFile } = require('../server/config-editor');
const { loadConfig } = require('../server/config');
const { silentLogger } = require('../server/logger');
const { plexFake, jellyfinFake, discordFake, DISCORD } = require('./helpers/setup-fakes');
const { controlClient } = require('./helpers/control-client');

const SECRETS =
  /fixture-living-room-token|fixture-plex-account|jf-new-key|jf-admin-token|jf-password|fixture-discord-secret|fixture-discord-bot-token|setup password 1|server pass 1/;

/** A logger that keeps what setup announces (the setup code). */
function capture() {
  const lines = [];
  const child = { ...silentLogger, info: message => lines.push(message), warn: message => lines.push(message) };
  return { lines, logger: { ...silentLogger, child: tag => (tag === 'Setup' ? child : silentLogger) } };
}
const codeOf = lines =>
  [...lines]
    .reverse()
    .find(line => line.startsWith('Setup code: '))
    ?.slice(12);
const linkOf = lines => new URL(lines.findLast(line => line.startsWith('Open ')).slice(5));

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

/** Raw requests (any Host, self-signed HTTPS), keeping one cookie jar. */
function client(base, { host, secure = base.startsWith('https:') } = {}) {
  let cookie = '';
  const seen = [];
  async function request(route, data, headers = {}) {
    const url = new URL(route, base);
    const body = data === undefined ? undefined : JSON.stringify(data);
    const answer = await new Promise((resolve, reject) => {
      const req = (secure ? https : http).request(
        url,
        {
          method: data === undefined ? 'GET' : 'POST',
          rejectUnauthorized: false,
          agent: false,
          headers: {
            ...(host ? { host } : {}),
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
    seen.push(answer.text);
    let json;
    try {
      json = JSON.parse(answer.text);
    } catch {
      json = undefined;
    }
    return { ...answer, body: json };
  }
  return { request, post: (route, data, headers) => request(route, data, headers), seen, cookie: () => cookie };
}

/** Setup mode on a free port in an empty folder, with fake Plex, Jellyfin and Discord. */
async function setupFixture(t, { host, args = [], youtubeRunner, tailscaleRunner, makePlex = plexFake } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-setup-'));
  fs.mkdirSync(path.join(directory, 'Films'));
  const configFile = path.join(directory, 'config', 'config.yaml');
  const { lines, logger } = capture();
  const plex = makePlex(),
    jellyfin = jellyfinFake(),
    discord = discordFake();
  const port = await freePort();
  const { setup, started } = await startWithSetup({
    configFile,
    args: ['--setup-port', String(port), ...(host ? ['--setup-host', host] : []), ...args],
    logger,
    signals: false,
    botStarter: async () => undefined,
    setup: {
      plexFetch: plex.plexFetch,
      jellyfinFetch: jellyfin.jellyfinFetch,
      jellyfinDiscover: jellyfin.jellyfinDiscover,
      discordFetch: discord.discordFetch,
      ...(youtubeRunner ? { youtubeRunner } : {}),
      ...(tailscaleRunner ? { tailscaleRunner } : {}),
    },
    appOptions: {
      plexFetch: plex.plexFetch,
      jellyfinFetch: jellyfin.jellyfinFetch,
      ...(youtubeRunner ? { youtubeRunner } : {}),
    },
  });
  t.after(async () => {
    await setup.close();
    const normal = await Promise.race([started, new Promise(resolve => setTimeout(resolve, 10))]).catch(() => {});
    await normal?.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = (host && host !== '127.0.0.1' ? 'https' : 'http') + '://localhost:' + port;
  const browser = client(base);
  return { directory, configFile, lines, port, base, browser, started, plex, discord };
}
async function signIn(f) {
  const answer = await f.browser.post('/setup/api/code', { code: codeOf(f.lines) });
  assert.equal(answer.status, 200);
  return answer;
}
const step = (f, flow, name, data = {}) =>
  f.browser.post('/setup/api/sources/setup/step', { flow, step: name, ...data });

const operator = { username: 'alex', password: 'setup password 1' };

async function localDraft(f) {
  await signIn(f);
  const { post } = f.browser;
  assert.equal((await post('/setup/api/account/create', operator)).status, 200);
  const { flow } = (await post('/setup/api/sources/setup', { type: 'folders' })).body;
  assert.equal((await step(f, flow, 'choose', { path: path.join(f.directory, 'Films'), type: 'movies' })).status, 200);
  assert.equal((await post('/setup/api/sources', { action: 'add', flow, name: 'Films' })).status, 200);
  const rules = { sourceMembers: [], password: null, accounts: true, guests: false, discord: false };
  assert.equal((await post('/setup/api/access', rules)).status, 200);
  assert.equal((await post('/setup/api/network', { where: 'computer', port: f.port })).status, 200);
}

test('setup can keep a saved server password only until the rule is cleared', async t => {
  const f = await setupFixture(t);
  await localDraft(f);
  const save = changes =>
    f.browser.post('/setup/api/access', { accounts: true, sourceMembers: [], password: null, ...changes });
  const view = async () => (await f.browser.request('/setup/api/access')).body;
  const empty = await save({ keepPassword: true });
  assert.equal(empty.status, 400);
  assert.match(empty.body.error, /server password/i);
  assert.equal((await view()).password, false);

  const enabled = await save({ password: 'one shared password' });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.password, true);
  const kept = await save({ keepPassword: true, guests: true });
  assert.equal(kept.body.password, true);
  assert.equal((await view()).guests, true);
  assert.equal((await save({ keepPassword: false })).body.password, false);
  assert.equal((await save({ keepPassword: true })).status, 400);
  assert.equal((await view()).password, false);
});

async function restartAndSignIn(configFile) {
  const config = loadConfig(configFile, []);
  const normal = await startServer(config, {
    configFile,
    signals: false,
    botStarter: async () => {},
    logger: silentLogger,
  });
  try {
    const accounts = normal.app.localAccounts.list();
    assert.equal(accounts.length, 1);
    assert.deepEqual(config.serverOperator.identities, [{ provider: 'local', subject: accounts[0].subject }]);
    const web = client(config.publicUrl);
    assert.equal((await web.post('/api/local-accounts/sign-in', operator)).status, 200);
    const { body } = await web.request('/api/account');
    assert.equal(body.serverOperator, true);
    assert.equal(body.account.id, accounts[0].userId);
    return body.account.id;
  } finally {
    await normal.stop();
  }
}

test('blocked first key and failed operator insert leave setup retryable, then one operator survives restart', async t => {
  const f = await setupFixture(t);
  process.env.LOCALAPPDATA = process.env.XDG_DATA_HOME = process.env.HOME = f.directory;
  t.after(() => {
    process.env.LOCALAPPDATA = process.env.XDG_DATA_HOME = process.env.HOME = KEYS;
  });
  const keyParent =
    process.platform === 'darwin' ? path.join(f.directory, 'Library', 'Application Support') : f.directory;
  const keyDir = path.join(keyParent, 'uburoom');
  const keyFile = path.join(keyDir, 'credentials.key');
  const db = path.join(path.dirname(f.configFile), 'data', 'accounts.sqlite');
  fs.mkdirSync(keyParent, { recursive: true });
  fs.writeFileSync(keyDir, 'obstruction', { flag: 'wx' });
  await localDraft(f);
  const { post } = f.browser;
  const checks = (await post('/setup/api/check', {})).body.checks;
  assert.equal(checks.find(row => row.id === 'key').status, 'fail');
  assert.equal((await post('/setup/api/finish', {})).status, 409);
  assert.equal(needsSetup(f.configFile), true);
  assert.equal(fs.existsSync(db), false);
  assert.equal(fs.readFileSync(keyDir, 'utf8'), 'obstruction');
  fs.unlinkSync(keyDir);

  const insert = t.mock.method(
    LocalAccountsRepo.prototype,
    'insert',
    () => {
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    },
    { times: 1 },
  );
  const failed = await post('/setup/api/finish', {});
  assert.equal(failed.status, 500);
  assert.equal(insert.mock.callCount(), 1, f.lines.at(-1));
  assert.match(failed.body.error, /retry/);
  assert.equal(failed.body.url, undefined);
  assert.equal(needsSetup(f.configFile), true);
  assert.equal(fs.existsSync(db), false);
  const key = fs.readFileSync(keyFile);
  assert.equal(key.length, 32);

  const finished = await post('/setup/api/finish', {});
  assert.equal(finished.status, 200, finished.text);
  const normal = await f.started;
  const url = new URL(finished.body.url);
  const ticket = new URLSearchParams(url.hash.slice(1)).get('ticket');
  const web = client(url.origin);
  assert.equal((await web.post('/api/setup-handoff', { ticket })).status, 200);
  const { body } = await web.request('/api/account');
  assert.equal(body.serverOperator, true);
  await normal.stop();
  assert.equal(await restartAndSignIn(f.configFile), body.account.id);
  assert.deepEqual(fs.readFileSync(keyFile), key);
  for (const text of f.browser.seen) assert.doesNotMatch(text, SECRETS);
});

test('a stop after config creation resumes the saved operator without replacing another database', async t => {
  const f = await setupFixture(t);
  await localDraft(f);
  const db = path.join(path.dirname(f.configFile), 'data', 'accounts.sqlite');
  const link = fs.linkSync;
  const fault = t.mock.method(fs, 'linkSync', (file, destination) => {
    if (destination === db) throw new Error('interrupted publication');
    return link(file, destination);
  });
  assert.equal((await f.browser.post('/setup/api/finish', {})).status, 500);
  assert.equal(needsSetup(f.configFile), false, f.lines.at(-1));
  await assert.rejects(f.started, /interrupted publication/);
  fault.mock.restore();
  assert.equal(fs.existsSync(db), false);
  const { credentialKeyFile } = loadConfig(f.configFile, []);
  const key = fs.readFileSync(credentialKeyFile);
  const config = fs.readFileSync(f.configFile);
  fs.renameSync(credentialKeyFile, credentialKeyFile + '.held');
  try {
    await assert.rejects(restartAndSignIn(f.configFile), { code: 'ENOENT' });
    assert.equal(fs.existsSync(credentialKeyFile), false);
    assert.equal(fs.existsSync(db), false);
  } finally {
    fs.renameSync(credentialKeyFile + '.held', credentialKeyFile);
  }
  fs.writeFileSync(db, 'other database', { flag: 'wx' });
  await assert.rejects(restartAndSignIn(f.configFile), /Existing account data/);
  assert.equal(fs.readFileSync(db, 'utf8'), 'other database');
  fs.unlinkSync(db);
  const afterLink = t.mock.method(fs, 'linkSync', (file, destination) => {
    link(file, destination);
    if (destination === db) throw new Error('interrupted after link');
  });
  await assert.rejects(restartAndSignIn(f.configFile), /interrupted after link/);
  afterLink.mock.restore();
  const id = await restartAndSignIn(f.configFile);
  assert.equal(await restartAndSignIn(f.configFile), id);
  assert.deepEqual(fs.readFileSync(credentialKeyFile), key);
  assert.deepEqual(fs.readFileSync(f.configFile), config);
});

test('setup starts only when the config file is missing', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-setup-start-'));
  try {
    const file = path.join(directory, 'config.yaml');
    assert.equal(needsSetup(file), true);
    // An invalid config is not missing: it fails to load as before, never falling back to setup.
    fs.writeFileSync(file, 'access: [nonsense');
    assert.equal(needsSetup(file), false);
    assert.throws(() => loadConfig(file, []), /Invalid config.yaml/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the setup code: wrong guesses count, the tenth makes a new code, and a session expires', () => {
  const codes = [];
  let now = 1000;
  const guard = createSetupGuard({ announce: code => codes.push(code), now: () => now });
  assert.match(codes[0], /^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}-[A-Z2-7]{2}$/);
  for (let i = 1; i < MAX_WRONG; i++) assert.deepEqual(guard.exchange('WRONG-CODE'), { error: 'wrong' });
  assert.deepEqual(guard.exchange('WRONG-CODE'), { error: 'locked' });
  assert.equal(codes.length, 2);
  assert.deepEqual(guard.exchange(codes[0]), { error: 'wrong' }, 'the old code stops working');
  // Typed in lowercase without dashes still matches.
  const first = guard.exchange(codes[1].toLowerCase().replace(/-/g, ' '));
  assert.ok('session' in first);
  assert.equal(guard.valid(first.session), true);
  const second = guard.exchange(codes[1]);
  assert.equal(guard.valid(first.session), false, 'a new exchange ends the old session');
  now += SESSION_MS;
  assert.equal(guard.valid(second.session), false, 'sessions last 30 minutes');
});

test('setup answers only its own host and origin, and nothing without the session', async t => {
  const f = await setupFixture(t);
  assert.equal((await f.browser.request('/health')).status, 200);
  assert.equal(allowedHost('evil.example:5756'), undefined);
  assert.equal(allowedHost('192.168.1.5:5756'), '192.168.1.5');
  const rebound = client(f.base, { host: 'evil.example:' + f.port });
  assert.equal((await rebound.request('/setup')).status, 421, 'a DNS-rebinding page is refused');
  assert.equal((await f.browser.request('/setup/api/state')).status, 401);
  // A cross-site page can't post the code.
  const foreign = await f.browser.post(
    '/setup/api/code',
    { code: codeOf(f.lines) },
    { origin: 'https://evil.example' },
  );
  assert.equal(foreign.status, 403);
  const wrong = await f.browser.post('/setup/api/code', { code: 'AAAA-BBBB' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, 'wrong');
  for (let i = 1; i < MAX_WRONG - 1; i++) await f.browser.post('/setup/api/code', { code: 'AAAA-BBBB' });
  const locked = await f.browser.post('/setup/api/code', { code: 'AAAA-BBBB' });
  assert.equal(locked.status, 429);
  assert.equal(f.lines.filter(line => line.startsWith('Setup code: ')).length, 2, 'a new code is shown');
  const freshLink = linkOf(f.lines);
  assert.equal(freshLink.origin, f.base);
  assert.equal(freshLink.pathname, '/setup');
  assert.equal(new URLSearchParams(freshLink.hash.slice(1)).get('code'), codeOf(f.lines));
  const signed = await signIn(f);
  assert.match(signed.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.equal((await f.browser.request('/setup/api/state')).status, 200);
  // With the session, a post from another origin is still refused.
  const crossSite = await f.browser.post('/setup/api/account/clear', {}, { origin: 'https://evil.example' });
  assert.equal(crossSite.status, 403);
});

test('each step is checked by the server', async t => {
  const f = await setupFixture(t);
  await signIn(f);
  const { post } = f.browser;
  // 2. Your account
  assert.match((await post('/setup/api/account/create', { username: 'alex', password: 'short' })).body.error, /10/);
  assert.equal(
    (await post('/setup/api/account/create', { username: '-bad name-', password: 'setup password 1' })).status,
    400,
  );
  const created = await post('/setup/api/account/create', { username: 'Alex', password: 'setup password 1' });
  assert.deepEqual(created.body.account, { provider: 'local', name: 'alex' });
  // 3. Sources: a folder through the folders module's own steps.
  assert.equal((await post('/setup/api/sources/setup', { type: 'nothing' })).status, 400);
  const { flow } = (await post('/setup/api/sources/setup', { type: 'folders' })).body;
  assert.equal((await step(f, flow, 'nonsense')).status, 400);
  assert.equal(
    (await step(f, flow, 'choose', { path: path.join(f.directory, 'missing'), type: 'movies' })).status,
    404,
  );
  assert.equal((await step(f, flow, 'choose', { path: path.join(f.directory, 'Films'), type: 'movies' })).status, 200);
  const added = await post('/setup/api/sources', { action: 'add', flow, name: 'Films' });
  assert.deepEqual(
    added.body.sources.map(source => [source.id, source.type, source.name]),
    [['films', 'folders', 'Films']],
  );
  assert.equal((await post('/setup/api/sources', { action: 'add', flow })).status, 400, 'a flow adds once');
  // 4. Who can get in
  const access = (await f.browser.request('/setup/api/access')).body;
  assert.deepEqual(access.operator, { accounts: true, sources: [] });
  const rules = { sourceMembers: [], password: null, accounts: true, guests: true, discord: false };
  assert.match(
    (await post('/setup/api/access', { ...rules, accounts: false, password: 'server pass 1' })).body.error,
    /local accounts/,
  );
  assert.match((await post('/setup/api/access', { ...rules, password: 'short' })).body.error, /8 characters/);
  assert.match((await post('/setup/api/access', { ...rules, discord: true })).body.error, /Discord/);
  assert.match((await post('/setup/api/access', { ...rules, sourceMembers: ['films'] })).body.error, /from the list/);
  assert.equal(
    (
      await post('/setup/api/access/discord', {
        clientId: DISCORD.application,
        clientSecret: 'wrong',
        botToken: DISCORD.token,
      })
    ).status,
    400,
  );
  assert.equal(
    (await post('/setup/api/access/discord', { clientId: '1', clientSecret: 'x', botToken: DISCORD.token })).status,
    400,
  );
  const discord = await post('/setup/api/access/discord', {
    clientId: DISCORD.application,
    clientSecret: DISCORD.secret,
    botToken: DISCORD.token,
  });
  assert.equal(discord.status, 200);
  assert.deepEqual(discord.body.discordSetup.servers, [{ id: '100000000000000020', name: 'Movie Night Crew' }]);
  assert.match(discord.body.discordSetup.inviteUrl, /client_id=100000000000000010&scope=bot/);
  assert.equal(
    (await post('/setup/api/access', { ...rules, discord: true, excludedGuildIds: ['forged'] })).status,
    400,
  );
  const exclusions = await post('/setup/api/access', {
    ...rules,
    discord: true,
    excludedGuildIds: ['100000000000000020'],
  });
  assert.deepEqual(exclusions.body.excludedGuildIds, ['100000000000000020']);
  assert.equal((await post('/setup/api/access', { ...rules, discord: true, password: 'server pass 1' })).status, 200);
  // 5. Where people watch
  assert.equal((await post('/setup/api/network', { where: 'computer', port: 70000 })).status, 400);
  assert.equal((await post('/setup/api/network', { where: 'moon', port: 5756 })).status, 400);
  const network = await post('/setup/api/network', { where: 'computer', port: '5757' });
  assert.equal(network.body.computer, 'https://localhost:5757');
  assert.equal((await f.browser.request('/setup/api/access')).body.redirectUrl, 'https://localhost:5757/auth/callback');
  const checks = await post('/setup/api/check', {});
  assert.equal(checks.status, 200);
  assert.equal(checks.body.discordRedirect, 'https://localhost:5757/auth/callback');
  // Nothing written yet, and nothing secret in any answer.
  assert.equal(fs.existsSync(f.configFile), false);
  for (const text of f.browser.seen) assert.doesNotMatch(text, SECRETS);
});

test('finishing writes one valid private config and hands over, signed in, on the same port', async t => {
  let checking, proceed;
  const f = await setupFixture(t, {
    makePlex: () => {
      const plex = plexFake();
      return {
        ...plex,
        plexFetch: async (...args) => {
          if (checking) {
            checking();
            await proceed;
          }
          return plex.plexFetch(...args);
        },
      };
    },
  });
  await signIn(f);
  const { post } = f.browser;
  // 2. Plex sign-in: waiting until plex.tv approves the PIN.
  assert.match((await post('/setup/api/account/plex', {})).body.url, /^https:\/\/app\.plex\.tv\/auth#\?/);
  assert.deepEqual((await post('/setup/api/account/plex', { poll: true })).body, { waiting: true });
  assert.deepEqual((await post('/setup/api/account/plex', { poll: true })).body.account, {
    provider: 'plex',
    name: 'alexwatches',
  });
  // 3. A Plex source through the Plex module's steps, with the step 2 sign-in; relays never tried.
  const { flow } = (await post('/setup/api/sources/setup', { type: 'plex' })).body;
  assert.deepEqual((await step(f, flow, 'start')).body, { signedIn: true, ready: false });
  const servers = (await step(f, flow, 'servers')).body.servers;
  assert.deepEqual(
    servers.map(server => [server.name, server.reachable]),
    [
      ['Living Room', true],
      ['Mom’s server', false],
    ],
  );
  assert.ok(!f.plex.state.seen.some(seen => seen.startsWith('relay.invalid')));
  const chosen = await step(f, flow, 'choose', { server: 'machine-lr' });
  assert.equal(chosen.body.libraries.length, 4);
  const added = await post('/setup/api/sources', { action: 'add', flow, libraries: ['1', '2'] });
  assert.equal(added.body.sources[0].id, 'living-room');
  const all = await post('/setup/api/sources', { action: 'update', id: 'living-room', libraries: null });
  assert.equal(all.status, 200);
  assert.equal(all.body.sources[0].offered, null);
  const renamed = await post('/setup/api/sources', {
    action: 'update',
    id: 'living-room',
    name: 'Den',
    libraries: ['1'],
  });
  assert.deepEqual(renamed.body.sources[0].offered, ['1']);
  const folderFlow = (await post('/setup/api/sources/setup', { type: 'folders' })).body.flow;
  assert.equal(
    (await step(f, folderFlow, 'choose', { path: path.join(f.directory, 'Films'), type: 'movies' })).status,
    200,
  );
  assert.equal(
    (await post('/setup/api/sources', { action: 'add', flow: folderFlow, name: 'Family Films' })).status,
    200,
  );
  // 4. The operator's own way in is their Plex source.
  const access = (await f.browser.request('/setup/api/access')).body;
  assert.deepEqual(access.operator, { accounts: false, sources: ['living-room'] });
  assert.equal(access.directSharing, true);
  const rules = {
    sourceMembers: ['living-room'],
    password: null,
    accounts: true,
    guests: true,
    discord: false,
    directSharing: false,
  };
  assert.match((await post('/setup/api/access', { ...rules, sourceMembers: [] })).body.error, /Plex sources/);
  assert.equal((await post('/setup/api/access', rules)).status, 200);
  assert.equal((await f.browser.request('/setup/api/access')).body.directSharing, false);
  // 5. The port setup listens on now: the app takes it over.
  assert.equal((await post('/setup/api/network', { where: 'computer', port: f.port })).status, 200);
  // 6. Check, then finish.
  const checks = (await post('/setup/api/check', {})).body.checks;
  assert.deepEqual(
    checks.map(row => [row.id, row.status]),
    [
      ['port', 'pass'],
      ['sources', 'pass'],
      ['certificate', 'pass'],
      ['storage', 'pass'],
      ['key', 'pass'],
    ],
  );
  // Another tab cannot change the answers while they are checked and written.
  const gate = Promise.withResolvers(),
    reached = Promise.withResolvers();
  proceed = gate.promise;
  checking = reached.resolve;
  const finishing = post('/setup/api/finish', {});
  await reached.promise;
  assert.equal((await post('/setup/api/account/clear', {})).status, 409);
  checking = undefined;
  gate.resolve();
  const finished = await finishing;
  assert.equal(finished.status, 200, finished.text);
  const { app } = await f.started;
  for (const text of f.browser.seen) assert.doesNotMatch(text, SECRETS);

  // The config: valid as the server loads it, private, and never written again.
  const config = loadConfig(f.configFile, []);
  assert.deepEqual(config.serverOperator.identities, [{ provider: 'plex', subject: '101' }]);
  assert.deepEqual(config.accessPolicy.sourceMembers, ['living-room']);
  assert.equal(config.accessPolicy.discordServer, false);
  assert.equal(config.guests.enabled, true);
  assert.equal(config.directSharing, false);
  const editor = require('../server/config-editor').createConfigEditor(f.configFile);
  assert.equal((await editor.readEditable()).settings['rooms.direct_sharing'], false);
  assert.equal(config.port, f.port);
  assert.equal(config.host, '127.0.0.1');
  const raw = YAML.parse(fs.readFileSync(f.configFile, 'utf8'));
  assert.deepEqual(raw.sources[0], {
    id: 'living-room',
    type: 'plex',
    name: 'Den',
    url: 'http://plex-lr.invalid:32400',
    token: 'fixture-living-room-token',
    machine_identifier: 'machine-lr',
    libraries: ['1'],
  });
  assert.match(fs.readFileSync(f.configFile, 'utf8'), /# NEVER SHARE THE SECTION BELOW! #/, 'comments are kept');
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.configFile).mode & 0o077, 0);
  assert.equal(
    fs.readdirSync(path.dirname(f.configFile)).filter(name => name.startsWith('.uburoom-config-')).length,
    0,
  );
  await assert.rejects(createConfigFile(f.configFile, fs.readFileSync(f.configFile)), { code: 'CONFIG_EXISTS' });

  // The normal app answers on the same port; setup's routes are gone.
  const ticket = new URL(finished.body.url).hash.slice('#ticket='.length);
  assert.equal(new URL(finished.body.url).origin, 'https://localhost:' + f.port);
  const browser = client('https://localhost:' + f.port);
  assert.equal((await browser.request('/health')).status, 200);
  assert.notEqual((await browser.post('/setup/api/code', { code: codeOf(f.lines) })).status, 200);
  assert.equal((await browser.request('/setup/api/state')).status, 404);
  // The ticket signs the operator in once, from the app's own origin only.
  assert.equal((await browser.post('/api/setup-handoff', { ticket }, { origin: f.base })).status, 403);
  assert.equal((await browser.post('/api/setup-handoff', { ticket: 'wrong' })).status, 400);
  assert.equal((await browser.post('/api/setup-handoff', { ticket })).status, 200);
  assert.equal((await browser.post('/api/setup-handoff', { ticket })).status, 400, 'the ticket works once');
  const me = (await browser.request('/api/me')).body;
  assert.equal(me.loggedIn, true);
  assert.equal(me.name, 'alexwatches');
  const account = (await browser.request('/api/account')).body;
  assert.equal(account.serverOperator, true);
  // Admitted through the Plex source's members rule, with the Plex sign-in setup stored.
  assert.equal(await app.access.refreshWatch(account.account.id), true);
  const catalog = await controlClient(t, config, fs.readFileSync(config.tlsCert)).request(
    '/api/watch/library',
    undefined,
    { Cookie: browser.cookie(), 'X-CSRF-Token': me.csrf },
  );
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  assert.deepEqual(
    catalog.body.items.map(({ title }) => title),
    ['Movies', 'Family Films'],
  );
});

test('a canceled setup source cannot deliver a late reply or error to the next editor', async t => {
  const f = await setupFixture(t);
  await signIn(f);
  for (const delayed of ['open', 'server', 'error']) {
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    const flow = createSourceFlow(async (path, data) => {
      const { status, body } = await f.browser.post(path, data);
      if (delayed === 'open' ? data.type === 'jellyfin' : data.step === 'server') {
        held.resolve(status);
        await release.promise;
      }
      if (status !== 200) throw new Error(body.error);
      return body;
    });
    const url = delayed === 'error' ? '' : 'http://jellyfin-cabin.invalid:8096';
    const pending = flow.start('jellyfin').then(() => flow.step('server', { url }));
    assert.equal(await held.promise, delayed === 'error' ? 400 : 200);
    flow.close();
    await flow.start('uploads');
    release.resolve();
    await assert.rejects(pending, SourceFlowClosed);
    assert.equal((await flow.step('configure')).ready, true);
  }
});

test('setup saves the latest checked Plex machine even when two servers share a library ID', async t => {
  let pauseLivingRoom,
    failMom = false;
  const f = await setupFixture(t, {
    makePlex() {
      const plex = plexFake({ approveAfter: 0 });
      return {
        ...plex,
        async plexFetch(input, options) {
          const { hostname, pathname } = new URL(input);
          if (hostname === 'plex-lr.invalid' && pathname === '/library/sections' && pauseLivingRoom) {
            const { started, release } = pauseLivingRoom;
            started.resolve();
            await release.promise;
          }
          if (hostname !== 'plex-mom.invalid') return plex.plexFetch(input, options);
          if (pathname === '/library/sections' && failMom) return new Response('{}', { status: 502 });
          if (pathname === '/library/sections')
            return Response.json({
              MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Mom’s movies' }] },
            });
          return Response.json({ MediaContainer: { machineIdentifier: 'machine-mom', totalSize: 1 } });
        },
      };
    },
  });
  await signIn(f);
  const { post } = f.browser;
  await post('/setup/api/account/plex', {});
  assert.equal((await post('/setup/api/account/plex', { poll: true })).body.account.provider, 'plex');
  const { flow } = (await post('/setup/api/sources/setup', { type: 'plex' })).body;
  await step(f, flow, 'start');
  assert.ok((await step(f, flow, 'servers')).body.servers.every(server => server.reachable));
  const choose = server => step(f, flow, 'choose', { server });
  const add = () => post('/setup/api/sources', { action: 'add', flow, libraries: ['1'] });
  assert.equal((await choose('machine-lr')).body.libraries[0].id, '1');
  assert.equal((await step(f, flow, 'address', { url: 'invalid' })).status, 400);
  assert.equal((await add()).status, 400, 'a failed address check invalidates the earlier choice');

  for (const failing of [true, false]) {
    failMom = failing;
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    pauseLivingRoom = { started, release };
    const old = choose('machine-lr');
    let newest;
    try {
      await started.promise;
      assert.equal((await add()).status, 400, 'Add waits for the pending choice');
      newest = await choose('machine-mom');
    } finally {
      release.resolve();
      pauseLivingRoom = undefined;
    }
    assert.equal((await old).status, 409);
    if (failing) {
      assert.notEqual(newest.status, 200);
      assert.equal((await add()).status, 400, 'the old response cannot restore readiness');
    } else {
      assert.equal(newest.status, 200);
      assert.deepEqual(
        newest.body.libraries.map(({ id, name }) => [id, name]),
        [['1', 'Mom’s movies']],
      );
    }
  }

  const added = await add();
  assert.equal(added.status, 200);
  const sourceMembers = [added.body.sources[0].id];
  assert.equal((await post('/setup/api/access', { sourceMembers, accounts: false })).status, 200);
  assert.equal((await post('/setup/api/network', { where: 'computer', port: f.port })).status, 200);
  const finished = await post('/setup/api/finish', {});
  assert.equal(finished.status, 200, finished.text);
  await f.started;
  const [saved] = YAML.parse(fs.readFileSync(f.configFile, 'utf8')).sources;
  assert.equal(saved.machine_identifier, 'machine-mom');
  assert.deepEqual(saved.libraries, ['1']);
});

test('in a container: an empty config folder, HTTPS setup and a server reachable through its published port', async t => {
  let f;
  const forward = net.createServer(socket => {
    const target = net.connect(f.port, '127.0.0.1');
    socket.on('error', () => target.destroy());
    target.on('error', () => socket.destroy());
    socket.pipe(target).pipe(socket);
  });
  await new Promise(resolve => forward.listen(0, '127.0.0.1', resolve));
  t.after(() => forward.close());
  const publishedPort = forward.address().port;
  const published = `https://127.0.0.1:${publishedPort}`;
  f = await setupFixture(t, { host: '0.0.0.0', args: ['--setup-published', '--setup-origin', published] });
  f.browser = client(published);
  assert.equal(fs.existsSync(path.dirname(f.configFile)), false, 'the config folder starts empty (or missing)');
  // The image's health check reaches setup over HTTPS.
  assert.deepEqual((await f.browser.request('/health')).body, { ok: true, service: 'uburoom', setup: true });
  const link = linkOf(f.lines);
  assert.equal(link.origin, published);
  assert.equal((await f.browser.request(link.href)).status, 200);
  assert.equal((await f.browser.request('/setup/api/state')).status, 401, 'opening setup alone grants no session');
  const code = new URLSearchParams(link.hash.slice(1)).get('code');
  assert.equal(code, codeOf(f.lines));
  const signed = await f.browser.post('/setup/api/code', { code });
  assert.equal(signed.status, 200);
  assert.match(signed.headers['set-cookie'][0], /; Secure/);
  const options = (await f.browser.request('/setup/api/network')).body;
  assert.equal(options.port, f.port);
  assert.equal(options.computer, published);
  assert.equal(options.home, undefined);
  assert.equal((await f.browser.post('/setup/api/network', { where: 'computer', port: publishedPort })).status, 400);
  assert.match((await f.browser.post('/setup/api/network', { where: 'home', port: f.port })).body.error, /LAN address/);
  const lanHost = `192.168.1.8:${publishedPort}`;
  const lan = await f.browser.post(
    '/setup/api/network',
    { where: 'home', port: f.port },
    {
      host: lanHost,
      origin: `https://${lanHost}`,
    },
  );
  assert.equal(lan.body.home, `https://${lanHost}`);
  await f.browser.post('/setup/api/account/create', { username: 'alex', password: 'setup password 1' });
  const { flow } = (await f.browser.post('/setup/api/sources/setup', { type: 'folders' })).body;
  await step(f, flow, 'choose', { path: path.join(f.directory, 'Films'), type: 'shows' });
  await f.browser.post('/setup/api/sources', { action: 'add', flow });
  await f.browser.post('/setup/api/access', {
    sourceMembers: [],
    password: null,
    accounts: true,
    guests: true,
    discord: false,
  });
  await f.browser.post('/setup/api/network', { where: 'computer', port: f.port });
  const finished = await f.browser.post('/setup/api/finish', {});
  assert.equal(finished.status, 200, finished.text);
  await f.started;
  const config = loadConfig(f.configFile, []);
  // "This computer" in a container still listens on every interface, or the published port can't reach it.
  assert.equal(finished.body.where, 'computer');
  assert.equal(finished.body.defaultRoom, config.defaultRoom);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, f.port);
  assert.equal(config.publicUrl, published);
  assert.equal(new URL(finished.body.url).origin, published);
  assert.ok(fs.existsSync(config.tlsCert) && fs.existsSync(config.tlsKey));
  assert.ok(config.tlsCert.startsWith(path.dirname(f.configFile)));
  const browser = client(published);
  assert.equal((await browser.request('/health')).status, 200);
  const ticket = new URLSearchParams(new URL(finished.body.url).hash.slice(1)).get('ticket');
  assert.equal((await browser.post('/api/setup-handoff', { ticket })).status, 200);
});

test('setup refuses an advertised origin that would send the code to the wrong destination', async () => {
  for (const setupOrigin of ['http://localhost:6756', 'https://example.com', 'https://localhost:6756/path']) {
    await assert.rejects(
      startSetup({ configFile: 'unused.yaml', host: '0.0.0.0', port: 0, setupOrigin, logger: silentLogger }),
      /--setup-origin must be a https:\/\/ origin/,
    );
  }
});

test('internet https + allowLan returns localUrl handoff, and http-proxy sets /health CORS while keeping guardProxy strict', async t => {
  // 1. Direct HTTPS + allowLan returns both publicUrl and localUrl, and localUrl redeems the handoff ticket
  const f1 = await setupFixture(t);
  await signIn(f1);
  await f1.browser.post('/setup/api/account/create', { username: 'alex', password: 'setup password 1' });
  const flow1 = (await f1.browser.post('/setup/api/sources/setup', { type: 'folders' })).body.flow;
  await step(f1, flow1, 'choose', { path: path.join(f1.directory, 'Films'), type: 'movies' });
  await f1.browser.post('/setup/api/sources', { action: 'add', flow: flow1 });
  await f1.browser.post('/setup/api/access', {
    sourceMembers: [],
    password: null,
    accounts: true,
    guests: false,
    discord: false,
  });
  await f1.browser.post('/setup/api/network', {
    where: 'internet',
    port: f1.port,
    route: 'https',
    publicUrl: 'https://watch.example.com',
    allowLan: true,
  });
  const fin1 = await f1.browser.post('/setup/api/finish', {});
  assert.equal(fin1.status, 200, fin1.text);
  assert.equal(fin1.body.where, 'internet');
  assert.equal(fin1.body.defaultRoom, loadConfig(f1.configFile, []).defaultRoom);
  assert.equal(new URL(fin1.body.url).origin, 'https://watch.example.com');
  assert.equal(new URL(fin1.body.localUrl).origin, `https://localhost:${f1.port}`);
  await f1.started;
  const localTicket = new URLSearchParams(new URL(fin1.body.localUrl).hash.slice(1)).get('ticket');
  const localClient = client(`https://localhost:${f1.port}`);
  assert.equal((await localClient.post('/api/setup-handoff', { ticket: localTicket })).status, 200);

  // 2. Cloudflare http-proxy mode returns proxy metadata on /setup/api/check and /health permits browser CORS probe
  const f2 = await setupFixture(t);
  await signIn(f2);
  await f2.browser.post('/setup/api/account/create', { username: 'alex', password: 'setup password 1' });
  const flow2 = (await f2.browser.post('/setup/api/sources/setup', { type: 'folders' })).body.flow;
  await step(f2, flow2, 'choose', { path: path.join(f2.directory, 'Films'), type: 'movies' });
  await f2.browser.post('/setup/api/sources', { action: 'add', flow: flow2 });
  await f2.browser.post('/setup/api/access', {
    sourceMembers: [],
    password: null,
    accounts: true,
    guests: false,
    discord: false,
  });
  await f2.browser.post('/setup/api/network', {
    where: 'internet',
    port: f2.port,
    route: 'cloudflare',
    publicUrl: 'https://watch.example.com',
    trustedProxies: '127.0.0.1, ::1',
  });
  const check2 = await f2.browser.post('/setup/api/check', {});
  assert.equal(check2.status, 200);
  assert.equal(check2.body.httpProxy.port, f2.port);
  assert.equal(check2.body.httpProxy.publicUrl, 'https://watch.example.com');
  const fin2 = await f2.browser.post('/setup/api/finish', {});
  assert.equal(fin2.status, 200, fin2.text);
  assert.equal(fin2.body.listen, 'http-proxy');
  await f2.started;

  // Direct plain HTTP /health works with CORS header, while non-/health without X-Forwarded-Proto: https still gets 421
  const proxyClient = client(`http://127.0.0.1:${f2.port}`, { secure: false });
  const health = await proxyClient.request('/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers['access-control-allow-origin'], '*');
  const missingProto = await proxyClient.request('/api/account');
  assert.equal(missingProto.status, 421);
});

test('tailscale probe and funnel helper detect state, degrade cleanly, and reject command injection', async () => {
  for (const runner of [
    async () => ({ code: null, stdout: '', stderr: '', errorCode: 'ENOENT' }),
    async () => ({ code: null, stdout: '', stderr: '', timedOut: true }),
  ]) {
    const res = await probeTailscale({ runner });
    assert.equal(res.loggedIn, false);
    assert.equal(res.funnelActive, false);
  }
  const detected = await probeTailscale({
    runner: async args => {
      if (args[0] === 'status') {
        return {
          code: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: 'MediaBox.tail1234.ts.net.', CapMap: { 'https://tailscale.com/cap/funnel': [] } },
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          AllowFunnel: { 'mediabox.tail1234.ts.net:443': true },
          Web: { 'mediabox.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:5756' } } } },
        }),
        stderr: '',
      };
    },
  });
  assert.equal(detected.dnsName, 'https://mediabox.tail1234.ts.net');
  assert.equal(detected.funnelActive, true);
  assert.equal(detected.funnelPort, 5756);

  const blocked = await enableTailscaleFunnel(5756, {
    runner: async () => ({ code: 1, stdout: '', stderr: 'Funnel is not enabled on your tailnet.' }),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.command, 'tailscale funnel --bg 5756');

  await assert.rejects(
    () =>
      enableTailscaleFunnel(/** @type {any} */ ('5756 && echo hi'), {
        runner: async () => ({ code: 0, stdout: '', stderr: '' }),
      }),
    { status: 400 },
  );

  // Windows mid-wizard install fallback: when PATH lookup fails with ENOENT, checks ProgramFiles\Tailscale\tailscale.exe
  const { EventEmitter } = require('node:events');
  const seenBinaries = [];
  const winRes = await runTailscale(['status', '--json'], {
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    fileExists: candidate => candidate === 'C:\\Program Files\\Tailscale\\tailscale.exe',
    spawnImpl: /** @type {any} */ (
      binary => {
        seenBinaries.push(binary);
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill() {},
        });
        queueMicrotask(() => {
          if (binary === 'tailscale') {
            child.emit('error', Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' }));
            return;
          }
          child.stdout.emit('data', Buffer.from('{"BackendState":"Running"}'));
          child.emit('close', 0);
        });
        return child;
      }
    ),
  });
  assert.deepEqual(seenBinaries, ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe']);
  assert.equal(winRes.code, 0);

  // Blocking CLI approval prompt returns needsApproval + enableUrl immediately without waiting for timeoutMs
  let childKilled = false;
  const startedAt = Date.now();
  const ready = { ...NO_TAILSCALE, installed: true, loggedIn: true, dnsName: 'https://box.ts.net' };
  assert.equal(describeTailscale(NO_TAILSCALE, null, { port: 5756 }).link, 'download');
  assert.equal(describeTailscale(ready, null, { port: 5756 }).canEnable, true);
  // A container cannot run Tailscale on its host: show the command instead.
  const inDocker = describeTailscale(ready, null, { port: 5756, published: true });
  assert.deepEqual([inDocker.canEnable, inDocker.showCommand], [false, true]);
  // Funnel serving another port still needs turning on here.
  const elsewhere = { ...ready, funnelActive: true, funnelPort: 8096 };
  assert.equal(describeTailscale(elsewhere, null, { port: 5756 }).canEnable, true);
  assert.equal(describeTailscale(elsewhere, null, { port: 8096 }).canEnable, false);

  const approval = await enableTailscaleFunnel(5756, {
    timeoutMs: 5000,
    runner: (args, opts) =>
      runTailscale(args, {
        ...opts,
        platform: 'linux',
        spawnImpl: /** @type {any} */ (
          () => {
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill() {
                childKilled = true;
                queueMicrotask(() => child.emit('close', null));
              },
            });
            queueMicrotask(() => {
              child.stderr.emit(
                'data',
                Buffer.from(
                  'Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n  https://login.tailscale.com/f/funnel?node=abc123\n',
                ),
              );
            });
            return child;
          }
        ),
      }),
  });
  assert.equal(approval.ok, false);
  assert.equal(approval.needsApproval, true);
  assert.equal(approval.enableUrl, 'https://login.tailscale.com/f/funnel?node=abc123');
  assert.equal(childKilled, true);
  assert.ok(Date.now() - startedAt < 1000, 'approval URL resolves without waiting out CLI timeout');
});

test('setup Step 5 Tailscale probe and Funnel enable reject unauthenticated/invalid ports and handle ACL fallback', async t => {
  let allowFunnel = false;
  let activePort = null;
  const tailscaleRunner = async args => {
    if (args[0] === 'status') {
      return {
        code: 0,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: {
            DNSName: 'livingroom.tail9999.ts.net.',
            Capabilities: allowFunnel ? ['https://tailscale.com/cap/funnel'] : [],
          },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'funnel' && args[1] === 'status') {
      return {
        code: 0,
        stdout: JSON.stringify(
          activePort
            ? {
                AllowFunnel: { 'livingroom.tail9999.ts.net:443': true },
                Web: {
                  'livingroom.tail9999.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${activePort}` } } },
                },
              }
            : {},
        ),
        stderr: '',
      };
    }
    if (args[0] === 'funnel' && args[1] === '--bg') {
      if (!allowFunnel) {
        return { code: 1, stdout: '', stderr: 'Access denied: tailscale operator permission required.\n' };
      }
      activePort = Number(args[2]);
      return { code: 0, stdout: 'Available on the internet:\nhttps://livingroom.tail9999.ts.net/\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unknown command' };
  };

  const f = await setupFixture(t, { tailscaleRunner });
  assert.equal((await f.browser.request('/setup/network-drafts.js')).status, 200);
  assert.equal((await f.browser.request('/setup/api/network/tailscale')).status, 401);
  await signIn(f);

  const defaultNet = await f.browser.request('/setup/api/network');
  assert.equal(defaultNet.status, 200);
  assert.equal(defaultNet.body.route, 'tailscale');

  const savedDefaultRoute = await f.browser.post('/setup/api/network', {
    where: 'internet',
    port: f.port,
    publicUrl: 'https://livingroom.tail9999.ts.net',
  });
  assert.equal(savedDefaultRoute.status, 200);
  assert.equal(savedDefaultRoute.body.route, 'tailscale');
  assert.deepEqual(savedDefaultRoute.body.trustedProxies, ['127.0.0.1', '::1']);

  // Switching from Caddy back to bare-metal Tailscale never leaks Caddy's proxy IP or public URL
  const savedCaddy = await f.browser.post('/setup/api/network', {
    where: 'internet',
    port: f.port,
    route: 'caddy',
    publicUrl: 'https://watch.example.com',
    trustedProxies: '10.0.0.5',
  });
  assert.equal(savedCaddy.status, 200);
  assert.deepEqual(savedCaddy.body.trustedProxies, ['10.0.0.5']);

  const uiDrafts = createNetworkRouteDrafts();
  const loadedCaddy = uiDrafts.loadFromServer(savedCaddy.body);
  assert.equal(loadedCaddy.route, 'caddy');
  assert.equal(loadedCaddy.publicUrl, 'https://watch.example.com');
  assert.equal(loadedCaddy.trustedProxies, '10.0.0.5');
  const switchedFromSavedCaddy = uiDrafts.switchRoute('tailscale', {
    publicUrl: loadedCaddy.publicUrl,
    trustedProxies: loadedCaddy.trustedProxies,
  });
  assert.equal(switchedFromSavedCaddy.publicUrl, 'https://livingroom.tail9999.ts.net');
  assert.equal(switchedFromSavedCaddy.trustedProxies, '127.0.0.1, ::1');

  // When only Caddy was ever saved on the server, returning from Step 6 and switching to Tailscale auto-fills dnsName
  const caddyOnlyDrafts = createNetworkRouteDrafts();
  const loadedCaddyOnly = caddyOnlyDrafts.loadFromServer({
    where: 'internet',
    port: f.port,
    published: false,
    route: 'caddy',
    publicUrl: 'https://watch.example.com',
    trustedProxies: ['10.0.0.5'],
    routes: { caddy: { publicUrl: 'https://watch.example.com', trustedProxies: ['10.0.0.5'] } },
  });
  const switchedCaddyOnly = caddyOnlyDrafts.switchRoute('tailscale', {
    publicUrl: loadedCaddyOnly.publicUrl,
    trustedProxies: loadedCaddyOnly.trustedProxies,
    detectedDnsName: 'https://livingroom.tail9999.ts.net',
  });
  assert.equal(switchedCaddyOnly.publicUrl, 'https://livingroom.tail9999.ts.net');
  assert.equal(switchedCaddyOnly.trustedProxies, '127.0.0.1, ::1');

  // First entry on Step 5: auto-filled Tailscale URL does not leak to Caddy, and Caddy draft does not leak to Tailscale
  const freshDrafts2 = createNetworkRouteDrafts();
  freshDrafts2.loadFromServer({ where: 'home', port: f.port, published: false, route: 'tailscale' });
  assert.equal(
    freshDrafts2.autofillTailscale('https://livingroom.tail9999.ts.net', ''),
    'https://livingroom.tail9999.ts.net',
  );
  const onCaddy = freshDrafts2.switchRoute('caddy', {
    publicUrl: 'https://livingroom.tail9999.ts.net',
    trustedProxies: '127.0.0.1, ::1',
  });
  assert.equal(onCaddy.publicUrl, '');
  const backToTailscale = freshDrafts2.switchRoute('tailscale', {
    publicUrl: 'https://watch.example.com',
    trustedProxies: '10.0.0.5',
    detectedDnsName: 'https://livingroom.tail9999.ts.net',
  });
  assert.equal(backToTailscale.publicUrl, 'https://livingroom.tail9999.ts.net');
  assert.equal(backToTailscale.trustedProxies, '127.0.0.1, ::1');

  // Even if a hidden DOM input still held '10.0.0.5', buildPayload and the server both enforce loopback proxies
  const tailscalePayload = freshDrafts2.buildPayload({
    where: 'internet',
    port: String(f.port),
    publicUrl: backToTailscale.publicUrl,
    trustedProxies: '10.0.0.5',
  });
  assert.equal(tailscalePayload.trustedProxies, '127.0.0.1, ::1');

  // Switching back to Caddy restores Caddy's own URL and proxy IP draft
  const restoredCaddy = freshDrafts2.switchRoute('caddy', {
    publicUrl: backToTailscale.publicUrl,
    trustedProxies: backToTailscale.trustedProxies,
  });
  assert.equal(restoredCaddy.publicUrl, 'https://watch.example.com');
  assert.equal(restoredCaddy.trustedProxies, '10.0.0.5');

  // Server also ignores any stale non-loopback trustedProxies sent for bare-metal Tailscale
  const switchedServerTailscale = await f.browser.post('/setup/api/network', {
    where: 'internet',
    port: f.port,
    route: 'tailscale',
    publicUrl: 'https://livingroom.tail9999.ts.net',
    trustedProxies: '10.0.0.5',
  });
  assert.equal(switchedServerTailscale.status, 200);
  assert.deepEqual(switchedServerTailscale.body.trustedProxies, ['127.0.0.1', '::1']);
  assert.deepEqual(switchedServerTailscale.body.routes.caddy, {
    publicUrl: 'https://watch.example.com',
    trustedProxies: ['10.0.0.5'],
  });

  const probed = await f.browser.request('/setup/api/network/tailscale');
  assert.equal(probed.status, 200);
  assert.equal(probed.body.dnsName, 'https://livingroom.tail9999.ts.net');

  assert.equal((await f.browser.post('/setup/api/network/tailscale/funnel', { port: 70000 })).status, 400);

  const denied = await f.browser.post('/setup/api/network/tailscale/funnel', { port: f.port });
  assert.equal(denied.status, 200);
  assert.equal(denied.body.ok, false);

  allowFunnel = true;
  const enabled = await f.browser.post('/setup/api/network/tailscale/funnel', { port: f.port });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.ok, true);
  assert.equal(enabled.body.status.funnelPort, f.port);
});

test('doctor checks yt-dlp and containment according to source requirements', async t => {
  const { checkMediaTools, checkSources } = require('../scripts/doctor');
  const { validateSources } = require('../server/sources');
  const { YtDlpManager } = require('../server/ytdlp-manager');
  const { findBundledTool, findOnPath } = require('../server/media-tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-doctor-ytdlp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe');

  // File-only Uploads source: absent yt-dlp stays pass, no web link containment error
  const fileOnlyCfg = {
    dataDirectory: dir,
    ytDlpPath: '',
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    sources: validateSources([{ id: 'uploads', type: 'uploads' }], {
      base: dir,
      platform: process.platform,
      dataDirectory: dir,
    }),
  };
  const fileSrcChecks = await checkSources(fileOnlyCfg);
  assert.ok(fileSrcChecks.some(c => c.name.startsWith('Uploads storage') && c.status === 'pass'));
  assert.equal(
    fileSrcChecks.some(c => c.name.startsWith('Uploads web link containment')),
    false,
    'file-only Uploads must not report containment check',
  );

  // YouTube delivery=ytdlp with missing yt-dlp fails, whereas embed does not require yt-dlp
  const origResolve = YtDlpManager.prototype.resolve;
  YtDlpManager.prototype.resolve = () => ({
    source: 'none',
    path: '',
    ok: false,
    overrideConfigured: false,
    rollbackAvailable: false,
    error: 'yt-dlp missing in test',
  });
  try {
    const ytDlpRequired = await checkMediaTools({
      dataDirectory: dir,
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      sources: validateSources([{ id: 'youtube', type: 'youtube', delivery: 'ytdlp' }], {
        base: dir,
        platform: process.platform,
        dataDirectory: dir,
      }),
    });
    assert.equal(ytDlpRequired.find(c => c.name === 'yt-dlp binary')?.status, 'fail');

    const ytEmbed = await checkMediaTools({
      dataDirectory: dir,
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      sources: validateSources([{ id: 'youtube', type: 'youtube', delivery: 'embed' }], {
        base: dir,
        platform: process.platform,
        dataDirectory: dir,
      }),
    });
    assert.equal(ytEmbed.find(c => c.name === 'yt-dlp binary')?.status, 'pass');

    // Uploads with web_links enabled checks yt-dlp and does not require Linux bwrap containment
    const webCfg = {
      dataDirectory: dir,
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      sources: validateSources([{ id: 'uploads', type: 'uploads', web_links: { enabled: true } }], {
        base: dir,
        platform: process.platform,
        dataDirectory: dir,
      }),
    };
    const webSrcChecks = await checkSources(webCfg);
    assert.equal(webSrcChecks.find(c => c.name.startsWith('Uploads web link yt-dlp'))?.status, 'fail');
    assert.equal(
      webSrcChecks.some(c => c.name.startsWith('Uploads web link containment')),
      false,
      'cross-platform web_links must not report Linux bwrap containment check',
    );
  } finally {
    YtDlpManager.prototype.resolve = origResolve;
  }
});
