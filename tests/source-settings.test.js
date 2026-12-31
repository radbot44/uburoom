'use strict';
// Server settings → Sources over HTTP (phase 6 of docs/archive/media-sources-plan.md): the operator lists,
// edits, adds and removes sources in config.yaml, applied after a restart. Only the operator may, every
// change rechecks the revision, and no answer carries a token, API key or password.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const { fixture } = require('./helpers/account-app');
const { loadConfig } = require('../server/config');

const tls = { skip: !fs.existsSync(path.join(__dirname, '../certs/server-cert.pem')) };
const SECRETS = /fixture-owner|fixture-cabin-token|fixture-user-|jf-admin-token|jf-new-key|jf-password/;

test('Sources protects pending edits and sign-in, but allows dismissal after reverting', () => {
  const { hasSourceChanges } = require('../web/server-settings-sources.js');
  const source = { name: 'Films', folders: [{ name: 'Library', paths: ['a', 'b'] }] };
  const edit = { name: 'edit', source, sourceName: source.name, libraries: structuredClone(source.folders) };
  assert.equal(hasSourceChanges(edit), false);
  assert.equal(hasSourceChanges({ ...edit, sourceName: '' }), true);
  assert.equal(hasSourceChanges({ ...edit, picking: 0 }), true);
  edit.libraries[0].paths.reverse();
  assert.equal(hasSourceChanges(edit), true);
  edit.libraries[0].paths.reverse();
  assert.equal(hasSourceChanges(edit), false);
  assert.equal(hasSourceChanges({ name: 'add', phase: 'waiting' }), true);
  assert.equal(hasSourceChanges({ name: 'add', modified: () => true }), true);
  assert.equal(hasSourceChanges({ name: 'list' }), false);
});

/** plex.tv lists two servers for Alice: Cabin answers on its local address; Away never answers; relays are never tried. */
function plexFetch(input, options, provider, seen) {
  const url = new URL(input),
    token = options?.headers?.['X-Plex-Token'];
  seen.push(url.host + url.pathname);
  if (url.hostname === 'relay.invalid') throw new Error('A relay was tried');
  if (url.hostname === 'clients.plex.tv' && url.pathname === '/api/v2/resources' && token === 'fixture-user-101')
    return Response.json([
      {
        name: 'Cabin',
        clientIdentifier: 'machine-c',
        provides: 'server',
        owned: true,
        accessToken: 'fixture-cabin-token',
        connections: [
          { uri: 'https://relay.invalid:443', local: false, relay: true },
          { uri: 'http://plex-c.invalid:32400', local: true, relay: false },
        ],
      },
      {
        name: 'Away',
        clientIdentifier: 'machine-x',
        provides: 'server',
        accessToken: 'fixture-away-token',
        connections: [{ uri: 'http://away.invalid:32400', local: false, relay: false }],
      },
    ]);
  if (url.hostname === 'away.invalid') throw new Error('unreachable');
  if (url.hostname === 'plex-c.invalid') {
    if (url.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'machine-c' } });
    if (token !== 'fixture-cabin-token') return new Response('{}', { status: 401 });
    if (url.pathname === '/library/sections')
      return Response.json({
        MediaContainer: {
          Directory: [
            { key: '4', type: 'movie', title: 'Cabin Movies' },
            { key: '5', type: 'show', title: 'Cabin Shows' },
          ],
        },
      });
    if (/^\/library\/sections\/\d+\/all$/.test(url.pathname))
      return Response.json({ MediaContainer: { totalSize: url.pathname.includes('/4/') ? 12 : 3, size: 0 } });
  }
  if (url.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'fixture-machine' } });
  return provider.fetch(input, options);
}

/** A Jellyfin server: an administrator signs in once, uburoom makes its API key, and Viewer's libraries are offered. */
const JF_SERVER = '1'.repeat(32),
  JF_ADMIN = '2'.repeat(32),
  JF_VIEWER = '3'.repeat(32),
  JF_FILMS = '4'.repeat(32);
function jellyfinFetch(calls, beforeViews) {
  return async (input, options = {}) => {
    const url = new URL(input),
      auth = new Headers(options.headers).get('authorization') || '';
    calls.push(options.method + ' ' + url.pathname);
    if (url.pathname === '/System/Info/Public')
      return Response.json({ Id: JF_SERVER, ServerName: 'Den Jellyfin', ProductName: 'Jellyfin Server' });
    if (url.pathname === '/QuickConnect/Enabled') return Response.json(false);
    if (url.pathname === '/Users/AuthenticateByName') {
      const sent = JSON.parse(options.body);
      if (sent.Username !== 'admin' || sent.Pw !== 'jf-password') return new Response('', { status: 401 });
      return Response.json({
        User: { Id: JF_ADMIN, Name: 'admin', Policy: { IsAdministrator: true } },
        AccessToken: 'jf-admin-token',
        ServerId: JF_SERVER,
      });
    }
    if (url.pathname === '/Auth/Keys' && /Token="jf-admin-token"/.test(auth))
      return options.method === 'POST'
        ? new Response(null, { status: 204 })
        : Response.json({
            Items: [{ AppName: 'uburoom', AccessToken: 'jf-new-key-1', DateCreated: new Date().toISOString() }],
          });
    if (url.pathname === '/Sessions/Logout') return new Response(null, { status: 204 });
    if (!/Token="jf-new-key-1"/.test(auth)) return new Response('{}', { status: 401 });
    if (url.pathname === '/Users')
      return Response.json([
        { Id: JF_ADMIN, Name: 'admin', Policy: { IsAdministrator: true } },
        { Id: JF_VIEWER, Name: 'Viewer', Policy: {} },
      ]);
    if (url.pathname === '/UserViews') {
      const result = await beforeViews?.(url.searchParams.get('userId'));
      if (result) return result;
      return Response.json({ Items: [{ Id: JF_FILMS, Name: 'Den Films', CollectionType: 'movies' }] });
    }
    if (url.pathname === '/Items') return Response.json({ Items: [], TotalRecordCount: 7 });
    return Response.json({ Items: [] });
  };
}

async function sourcesFixture(t, { beforeViews } = {}) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'uburoom-sources-http-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'Home Films'));
  const file = path.join(directory, 'config.yaml');
  await fs.promises.writeFile(
    file,
    `secrets:
  server_password: 'fixture-private-password'
access:
  password: true
  source_members: ['plex'] # members of the first Plex
operator:
  identities: ['discord:100000000000000002']
discord:
  client_id: '100000000000000010'
  client_secret: 'fixture-private-client-secret'
  owner_id: '100000000000000001'
# Keep this sources comment
sources:
  - id: 'plex'
    type: 'plex'
    url: 'http://plex-fixture.invalid:32400'
    token: 'fixture-owner'
storage:
  credential_key_file: './original.key'
`,
    { mode: 0o600 },
  );
  const seen = [],
    jellyfinCalls = [];
  const f = await fixture(
    t,
    (input, options, provider) => plexFetch(input, options, provider, seen),
    { ...loadConfig(file), accountFile: undefined, credentialKeyFile: undefined },
    { jellyfinFetch: jellyfinFetch(jellyfinCalls, beforeViews) },
  );
  const operator = f.browser();
  await operator.discord('guest');
  const call = async (route, data) => {
    const response = await operator.post(route, data);
    assert.doesNotMatch(JSON.stringify(response.body), SECRETS, route + ' answered a secret');
    return response;
  };
  const step = async (flow, name, data = {}) => call('/api/operator/sources/setup/step', { flow, step: name, ...data });
  const read = () => YAML.parse(fs.readFileSync(file, 'utf8'));
  return { ...f, file, directory, operator, call, step, read, seen, jellyfinCalls };
}

test('Uploads source settings persist limits and scope policy without moving storage', tls, async t => {
  const f = await sourcesFixture(t);
  const readSources = () => f.operator.request('/api/operator/sources');
  const listed = await readSources();
  const opened = await f.call('/api/operator/sources/setup', { type: 'uploads' });
  assert.equal(opened.status, 200);
  const flow = opened.body.flow;
  assert.equal((await f.step(flow, 'configure', { directory: 'saved-media', max_total_gb: 10 })).status, 200);
  const added = await f.call('/api/operator/sources', {
    revision: listed.body.revision,
    action: 'add',
    flow,
    name: 'Uploads',
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const saved = added.body.sources.find(source => source.type === 'uploads');
  assert.equal(saved.pending, true);
  assert.equal(fs.existsSync(path.join(f.directory, 'saved-media')), false);

  const configText = fs
    .readFileSync(f.file, 'utf8')
    .replace('max_total_gb: 10', 'max_total_gb: 10 # keep this limit note');
  fs.writeFileSync(f.file, configText);
  const refreshed = await readSources();
  const revised = await f.call('/api/operator/sources', {
    revision: refreshed.body.revision,
    action: 'update',
    id: saved.id,
    name: 'Saved clips',
    settings: { files: { enabled: false }, library: { delete_policy: 'admins_only' } },
  });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  const updated = revised.body.sources.find(source => source.id === saved.id);
  assert.equal(updated.settings.files.enabled, false);
  assert.equal(updated.settings.library.delete_policy, 'admins_only');
  assert.equal(updated.settings.directory, 'saved-media');
  assert.match(fs.readFileSync(f.file, 'utf8'), /# keep this limit note/);
  assert.equal(loadConfig(f.file, []).sources.find(source => source.id === saved.id).maxTotalBytes, 10 * 1024 ** 3);
});

test('removing a Jellyfin operator sign-in warns and identifies the exact recovery backup', tls, async t => {
  const f = await sourcesFixture(t);
  const file = f.read();
  const source = {
    id: 'den',
    type: 'jellyfin',
    url: 'http://jf-fixture.invalid:8096',
    api_key: 'jf-new-key-1',
    user: 'Viewer',
  };
  file.sources.push(source);
  file.operator.identities.push(`jellyfin:${JF_SERVER}:${JF_ADMIN}`);
  fs.writeFileSync(f.file, YAML.stringify(file));
  const load = async () => {
    const result = await f.operator.request('/api/operator/sources');
    assert.equal(result.status, 200);
    assert.doesNotMatch(JSON.stringify(result.body), new RegExp(JF_ADMIN));
    return result.body;
  };
  assert.equal((await load()).sources.find(entry => entry.id === 'den').operatorSignInRisk, undefined);
  file.access.source_members.push('den');
  const original = YAML.stringify(file);
  fs.writeFileSync(f.file, original);
  const { revision, sources } = await load();
  assert.equal(sources.find(entry => entry.id === 'den').operatorSignInRisk, true);
  const removed = await f.call('/api/operator/sources', { revision, action: 'remove', id: 'den' });
  assert.equal(removed.status, 200);
  assert.equal(fs.readFileSync(removed.body.recoveryBackup, 'utf8'), original);
  assert.deepEqual(f.read().access.source_members, ['plex']);
});

test('only the operator reads or changes sources, and every answer leaves secrets out', tls, async t => {
  const f = await sourcesFixture(t);
  const other = f.browser();
  await other.discord('host');
  assert.equal((await other.request('/api/operator/sources')).status, 403);
  assert.equal((await other.post('/api/operator/sources/setup', { type: 'plex' })).status, 403);
  assert.equal((await f.browser().request('/api/operator/sources')).status, 401);
  // A POST without the CSRF proof is refused even for the operator.
  assert.equal((await f.operator.request('/api/operator/sources', { action: 'remove', id: 'plex' })).status, 403);

  const listed = await f.operator.request('/api/operator/sources');
  assert.equal(listed.status, 200);
  assert.doesNotMatch(JSON.stringify(listed.body), SECRETS);
  assert.deepEqual(
    listed.body.sources.map(source => [source.id, source.type, source.offered, source.pending]),
    [['plex', 'plex', null, false]],
  );
  const details = await f.operator.request('/api/operator/sources/details?id=plex');
  assert.equal(details.body.status.status, 'pass');
  assert.deepEqual(details.body.libraries, [
    { id: '1', name: 'Fixture Movies', type: 'movies', count: 0, offered: true },
  ]);
});

test('editing renames a source and saves the libraries it offers, waiting for a restart', tls, async t => {
  const f = await sourcesFixture(t);
  const { revision } = (await f.operator.request('/api/operator/sources')).body;
  const saved = await f.call('/api/operator/sources', {
    revision,
    action: 'update',
    id: 'plex',
    name: 'Living Room',
    libraries: ['1'],
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.restartRequired, true);
  assert.deepEqual(saved.body.sources[0], {
    id: 'plex',
    type: 'plex',
    name: 'Living Room',
    address: 'plex-fixture.invalid:32400',
    offered: ['1'],
    selectLibraries: true,
    pending: true,
  });
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /# Keep this sources comment/);
  assert.equal(f.read().sources[0].name, 'Living Room');
  assert.deepEqual(f.read().sources[0].libraries, ['1']);
  // The running server is unchanged until a restart.
  assert.equal(f.config.sources[0].libraries, null);
  // A stale revision is refused, and nothing is written.
  const stale = await f.call('/api/operator/sources', { revision, action: 'update', id: 'plex', name: 'Other' });
  assert.equal(stale.status, 409);
  assert.equal(f.read().sources[0].name, 'Living Room');
  const all = await f.call('/api/operator/sources', {
    revision: saved.body.revision,
    action: 'update',
    id: 'plex',
    libraries: null,
  });
  assert.equal(all.status, 200);
  assert.equal(all.body.sources[0].offered, null);
  assert.equal(f.read().sources[0].libraries, undefined);
});

test('adding Plex: PIN sign-in, servers tested from here without relays, then libraries', tls, async t => {
  const f = await sourcesFixture(t);
  const { flow } = (await f.call('/api/operator/sources/setup', { type: 'plex' })).body;
  const started = await f.step(flow, 'start');
  assert.match(started.body.url, /^https:\/\/app\.plex\.tv\/auth#\?/);
  assert.equal((await f.step(flow, 'servers')).body.waiting, true);
  const pin = new URLSearchParams(started.body.url.split('#?')[1]).get('code').replace('fixture-code-', '');
  f.provider.choose(pin, 'alice');
  const servers = await f.step(flow, 'servers');
  assert.equal(servers.status, 200);
  assert.deepEqual(
    servers.body.servers.map(server => [server.id, server.reachable, server.address || server.reason]),
    [
      ['machine-c', true, 'plex-c.invalid:32400'],
      ['machine-x', false, 'uburoom can’t reach this server from this computer'],
    ],
  );
  assert.ok(!f.seen.some(where => where.startsWith('relay.invalid')), 'a relay connection was never tried');
  assert.equal((await f.step(flow, 'choose', { server: 'machine-x' })).status, 400);
  const chosen = await f.step(flow, 'choose', { server: 'machine-c' });
  assert.equal(chosen.body.ready, true);
  assert.deepEqual(chosen.body.libraries, [
    { id: '4', name: 'Cabin Movies', type: 'movies', count: 12 },
    { id: '5', name: 'Cabin Shows', type: 'shows', count: 3 },
  ]);
  const { revision } = (await f.operator.request('/api/operator/sources')).body;
  // Only libraries the server has can be offered.
  assert.equal(
    (await f.call('/api/operator/sources', { revision, action: 'add', flow, libraries: ['9'] })).status,
    400,
  );
  const added = await f.call('/api/operator/sources', {
    revision,
    action: 'add',
    flow,
    name: 'Cabin',
    libraries: ['4'],
  });
  assert.equal(added.status, 200);
  assert.deepEqual(f.read().sources[1], {
    id: 'cabin',
    type: 'plex',
    name: 'Cabin',
    url: 'http://plex-c.invalid:32400',
    token: 'fixture-cabin-token',
    machine_identifier: 'machine-c',
    libraries: ['4'],
  });
  // The flow is used up.
  assert.equal((await f.step(flow, 'choose', { server: 'machine-c' })).status, 410);
});

test('adding Jellyfin: administrator sign-in makes an API key, then a user and its libraries', tls, async t => {
  let pauseAdmin,
    failViewer = false;
  const f = await sourcesFixture(t, {
    async beforeViews(user) {
      if (user === JF_ADMIN && pauseAdmin) {
        const { started, release } = pauseAdmin;
        started.resolve();
        await release.promise;
      }
      if (user === JF_VIEWER && failViewer) return new Response('{}', { status: 503 });
    },
  });
  const { flow } = (await f.call('/api/operator/sources/setup', { type: 'jellyfin' })).body;
  const server = await f.step(flow, 'server', { url: 'http://jf.invalid:8096' });
  assert.deepEqual(server.body, {
    name: 'Den Jellyfin',
    address: 'http://jf.invalid:8096',
    quickConnect: false,
    ready: false,
  });
  assert.equal((await f.step(flow, 'password', { username: 'admin', password: 'wrong' })).status, 401);
  const signed = await f.step(flow, 'password', { username: 'admin', password: 'jf-password' });
  assert.equal(signed.status, 200);
  assert.deepEqual(
    signed.body.users.map(user => user.name),
    ['admin', 'Viewer'],
  );
  assert.ok(f.jellyfinCalls.includes('POST /Sessions/Logout'), "the administrator's sign-in is ended");
  const { revision } = (await f.operator.request('/api/operator/sources')).body;
  const choose = user => f.step(flow, 'user', { user });
  const add = () => f.call('/api/operator/sources', { revision, action: 'add', flow, libraries: [JF_FILMS] });
  assert.deepEqual(
    (await choose(JF_ADMIN)).body.libraries.map(library => library.id),
    [JF_FILMS],
  );
  failViewer = true;
  assert.equal((await choose(JF_VIEWER)).status, 503);
  assert.equal((await add()).status, 400, 'a failed user check invalidates the earlier choice');

  failViewer = false;
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  pauseAdmin = { started, release };
  const old = choose(JF_ADMIN);
  try {
    await started.promise;
    assert.equal((await add()).status, 400, 'Add waits for libraries');
    const user = await choose(JF_VIEWER);
    assert.deepEqual(user.body.libraries, [{ id: JF_FILMS, name: 'Den Films', type: 'movies', count: 7 }]);
  } finally {
    release.resolve();
  }
  assert.equal((await old).status, 409);
  assert.equal((await add()).status, 200);
  assert.deepEqual(f.read().sources[1], {
    id: 'den-jellyfin',
    type: 'jellyfin',
    name: 'Den Jellyfin',
    url: 'http://jf.invalid:8096',
    api_key: 'jf-new-key-1',
    user: 'Viewer',
    libraries: [JF_FILMS],
  });
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /jf-password|jf-admin-token/);
});

test('adding a folder browses this machine, and removing a source keeps the rest valid', tls, async t => {
  const f = await sourcesFixture(t);
  const { flow } = (await f.call('/api/operator/sources/setup', { type: 'folders' })).body;
  const listing = await f.step(flow, 'browse', { path: f.directory });
  // The fixture's data folder sits beside it.
  assert.deepEqual(
    listing.body.folders.map(folder => folder.name),
    ['data', 'Home Films'],
  );
  assert.equal(listing.body.path, f.directory);
  assert.equal((await f.step(flow, 'browse', { path: 'relative/path' })).status, 400);
  const films = listing.body.folders.find(folder => folder.name === 'Home Films');
  const chosen = await f.step(flow, 'choose', { path: films.path, type: 'movies' });
  assert.equal(chosen.body.name, 'Home Films');
  let { revision } = (await f.operator.request('/api/operator/sources')).body;
  const added = await f.call('/api/operator/sources', { revision, action: 'add', flow, name: 'Home Films' });
  assert.equal(added.status, 200);
  assert.deepEqual(f.read().sources[1], {
    id: 'home-films',
    type: 'folders',
    name: 'Home Films',
    libraries: [
      { id: 'home-films', name: 'Home Films', paths: [path.join(f.directory, 'Home Films')], type: 'movies' },
    ],
  });
  // A folders source's libraries are its folders, not a list to switch.
  revision = added.body.revision;
  assert.equal(
    (await f.call('/api/operator/sources', { revision, action: 'update', id: 'home-films', libraries: [] })).status,
    400,
  );
  // Removing the Plex source also takes it out of the member rule that named it.
  const removed = await f.call('/api/operator/sources', { revision, action: 'remove', id: 'plex' });
  assert.equal(removed.status, 200);
  assert.deepEqual(
    f.read().sources.map(source => source.id),
    ['home-films'],
  );
  assert.deepEqual(f.read().access.source_members, []);
  assert.deepEqual(
    removed.body.removed.map(source => source.id),
    ['plex'],
  );
});

test('Uploads web_links settings validate quota, round-trip, and reorder sources preserving YAML', tls, async t => {
  const f = await sourcesFixture(t);
  const { revision } = (await f.operator.request('/api/operator/sources')).body;
  const opened = await f.call('/api/operator/sources/setup', { type: 'uploads' });
  const flow = opened.body.flow;

  // Reject web_links.max_item_mb larger than max_total_gb when enabled
  const badQuota = await f.step(flow, 'configure', {
    max_total_gb: 1,
    web_links: { enabled: true, allow: 'admins', max_item_mb: 2048, max_duration_minutes: 30 },
  });
  assert.equal(badQuota.status, 400);

  // Reject invalid web_links URL policy rules
  const badUrlRule = await f.step(flow, 'configure', {
    max_total_gb: 5,
    web_links: { enabled: true, allowed_urls: ['http://127.0.0.1/private'] },
  });
  assert.equal(badUrlRule.status, 400);

  // Valid configure + add persists web_links (including allowed_urls and blocked_urls) to config.yaml
  const okStep = await f.step(flow, 'configure', {
    max_total_gb: 5,
    web_links: {
      enabled: true,
      allow: 'admins',
      max_item_mb: 512,
      max_duration_minutes: 25,
      allowed_urls: ['vimeo.com', 'clips.twitch.tv'],
      blocked_urls: ['example.com/ads/'],
    },
  });
  assert.equal(okStep.status, 200);
  const added = await f.call('/api/operator/sources', { revision, action: 'add', flow, name: 'Uploads' });
  assert.equal(added.status, 200);
  const saved = f.read().sources.find(s => s.id === 'uploads');
  assert.deepEqual(saved.web_links, {
    enabled: true,
    allow: 'admins',
    max_item_mb: 512,
    max_duration_minutes: 25,
    allowed_urls: ['vimeo.com', 'clips.twitch.tv'],
    blocked_urls: ['example.com/ads/'],
  });

  // Update toggles web_links off while preserving other settings
  const updated = await f.call('/api/operator/sources', {
    revision: added.body.revision,
    action: 'update',
    id: 'uploads',
    settings: {
      web_links: {
        enabled: false,
        allow: 'admins',
        max_item_mb: 1024,
        max_duration_minutes: 60,
        allowed_urls: [],
        blocked_urls: ['tiktok.com'],
      },
    },
  });
  assert.equal(updated.status, 200);
  assert.equal(f.read().sources.find(s => s.id === 'uploads').web_links.enabled, false);
  assert.deepEqual(f.read().sources.find(s => s.id === 'uploads').web_links.blocked_urls, ['tiktok.com']);

  // Invalid reorder payloads (missing/duplicate/unknown ids) are refused; valid reorder swaps order.
  const nextRevision = updated.body.revision;
  assert.equal(
    (await f.call('/api/operator/sources', { revision: nextRevision, action: 'reorder', ids: ['plex'] })).status,
    400,
  );
  assert.equal(
    (await f.call('/api/operator/sources', { revision: nextRevision, action: 'reorder', ids: ['plex', 'plex'] }))
      .status,
    400,
  );
  assert.equal(
    (await f.call('/api/operator/sources', { revision: nextRevision, action: 'reorder', ids: ['plex', 'nope'] }))
      .status,
    400,
  );
  const reordered = await f.call('/api/operator/sources', {
    revision: nextRevision,
    action: 'reorder',
    ids: ['uploads', 'plex'],
  });
  assert.equal(reordered.status, 200);
  assert.equal(reordered.body.orderChanged, true);
  assert.equal(reordered.body.restartPending, true);
  assert.deepEqual(
    reordered.body.sources.map(s => s.id),
    ['uploads', 'plex'],
  );
  assert.deepEqual(
    f.read().sources.map(s => s.id),
    ['uploads', 'plex'],
  );
});

const FOLDER_SOURCES_YAML = `# Keep this sources comment
sources:
  - id: 'home'
    type: 'folders'
    name: 'Home'
    libraries:
      - id: 'films' # films keep this id
        name: 'Films'
        paths: ['media/films', 'media/more films'] # relative to this file
        parse_names: false
      - id: 'tv'
        name: 'TV'
        type: 'shows'
        paths:
          - 'media/tv'
  - id: 'other'
    type: 'folders'
    libraries:
      - id: 'kids'
        name: 'Kids'
        paths: ['media/kids']
`;

async function foldersEditFixture(t) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'uburoom-folders-edit-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  for (const name of ['films', 'more films', 'tv', 'kids', 'docs', 'extra'])
    fs.mkdirSync(path.join(directory, 'media', name), { recursive: true });
  fs.writeFileSync(path.join(directory, 'media', 'a file.txt'), '');
  const file = path.join(directory, 'config.yaml');
  await fs.promises.writeFile(
    file,
    `access:
  discord_server: true
operator:
  identities: ['discord:100000000000000002']
discord:
  client_id: '100000000000000010'
  client_secret: 'fixture-private-client-secret'
  owner_id: '100000000000000001'
${FOLDER_SOURCES_YAML}storage:
  credential_key_file: './original.key'
`,
    { mode: 0o600 },
  );
  const f = await fixture(t, undefined, { ...loadConfig(file), accountFile: undefined, credentialKeyFile: undefined });
  const operator = f.browser();
  await operator.discord('guest');
  const media = name => path.join(directory, 'media', name);
  const read = () => YAML.parse(fs.readFileSync(file, 'utf8'));
  const text = () => fs.readFileSync(file, 'utf8');
  const shown = async () =>
    (await operator.request('/api/operator/sources')).body.sources.find(source => source.id === 'home').folders;
  const edit = async (libraries, extra = {}) => {
    const { revision } = (await operator.request('/api/operator/sources')).body;
    return operator.post('/api/operator/sources', {
      revision,
      action: 'update',
      id: 'home',
      settings: { libraries },
      ...extra,
    });
  };
  return { ...f, file, directory, operator, media, read, text, shown, edit };
}
const wantedFolders = libraries =>
  libraries.map(({ id, name, type, paths }) => ({ id, name, type, paths: [...paths] }));

test('folders source edits keep library ids, comments, and relative paths round-tripped', tls, async t => {
  const f = await foldersEditFixture(t);
  const before = f.text();
  // Unchanged edit leaves the file byte-for-byte identical.
  assert.equal((await f.edit(wantedFolders(await f.shown()))).status, 200);
  assert.equal(f.text(), before);

  let libraries = wantedFolders(await f.shown());
  libraries[1].paths.push(f.media('docs'));
  const added = await f.edit(libraries);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(f.read().sources[0].libraries[1], {
    id: 'tv',
    name: 'TV',
    type: 'shows',
    paths: ['media/tv', f.media('docs')],
  });
  assert.match(f.text(), /- id: 'films' # films keep this id/);
  assert.match(f.text(), /paths: \['media\/films', 'media\/more films'\] # relative to this file/);
  assert.match(f.text(), /parse_names: false/);
  assert.match(f.text(), /# Keep this sources comment/);
  assert.equal(f.text().slice(f.text().indexOf("  - id: 'other'")), before.slice(before.indexOf("  - id: 'other'")));

  libraries = wantedFolders(await f.shown());
  libraries[0].paths = [f.media('more films')];
  assert.equal((await f.edit(libraries)).status, 200);
  assert.deepEqual(f.read().sources[0].libraries[0], {
    id: 'films',
    name: 'Films',
    paths: ['media/more films'],
    parse_names: false,
  });

  libraries = wantedFolders(await f.shown());
  libraries[0].name = 'Movies';
  libraries[0].type = 'shows';
  assert.equal((await f.edit(libraries)).status, 200);
  assert.deepEqual(f.read().sources[0].libraries[0], {
    id: 'films',
    name: 'Movies',
    paths: ['media/more films'],
    parse_names: false,
    type: 'shows',
  });
});

test('adding and removing a folders library gives a unique id across every folders source', tls, async t => {
  const f = await foldersEditFixture(t);
  const libraries = wantedFolders(await f.shown());
  libraries.push({ name: 'Kids', type: 'movies', paths: [f.media('extra')] });
  const added = await f.edit(libraries);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const saved = f.read().sources[0].libraries;
  assert.deepEqual(
    saved.map(library => library.id),
    ['films', 'tv', 'kids-2'],
  );
  assert.deepEqual(saved[2], { id: 'kids-2', name: 'Kids', paths: [f.media('extra')], type: 'movies' });
  const kept = wantedFolders(await f.shown()).filter(library => library.id !== 'tv');
  assert.equal((await f.edit(kept)).status, 200);
  assert.deepEqual(
    f.read().sources[0].libraries.map(library => library.id),
    ['films', 'kids-2'],
  );
  assert.ok(!/id: 'tv'/.test(f.text().slice(0, f.text().indexOf("- id: 'other'"))));
});

test(
  'folders edits refuse empty libraries/folders, unreadable folders and duplicates without writing',
  tls,
  async t => {
    const f = await foldersEditFixture(t);
    const before = f.text();
    const libraries = wantedFolders(await f.shown());
    const refused = async (change, pattern, extra) => {
      const response = await f.edit(change, extra);
      assert.equal(response.status, 400, JSON.stringify(response.body));
      assert.match(response.body.error, pattern);
      assert.equal(f.text(), before);
    };
    await refused([{ ...libraries[0], paths: [] }, libraries[1]], /at least one folder/);
    await refused([], /at least one library/);
    await refused([libraries[0], { ...libraries[1], paths: [f.media('missing')] }], /can’t be opened/);
    await refused([libraries[0], { ...libraries[1], paths: ['media/docs'] }], /Choose a folder/);
    await refused(
      [libraries[0], { ...libraries[1], paths: [path.join(f.directory, 'media', 'a file.txt')] }],
      /Choose a folder/,
    );
    await refused([libraries[0], { ...libraries[1], id: 'gone' }], /no longer saved/);
    await refused([libraries[0], { ...libraries[1], type: 'music' }], /Movies or Shows/);
    await refused(
      [libraries[0], { ...libraries[1], paths: [f.media('tv'), f.media('films')] }],
      /must not repeat a folder/,
    );
    const twice = await f.edit([
      libraries[0],
      { ...libraries[1], paths: [f.media('tv'), f.media('tv'), f.media('docs')] },
    ]);
    assert.equal(twice.status, 200);
    assert.deepEqual(f.read().sources[0].libraries[1].paths, ['media/tv', f.media('docs')]);
  },
);
