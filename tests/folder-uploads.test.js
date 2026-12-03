'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const YAML = require('yaml');
const { createApp } = require('../server/app');
const { validateSources, checkSources } = require('../server/sources');
const { loadConfig } = require('../server/config');
const { createConfigEditor } = require('../server/config-editor');
const { findBundledTool, findOnPath, findSiblingTool } = require('../server/media-tools');
const { token } = require('../server/sources/folders/library-index');

const { fixture } = require('./helpers/account-app');

const certFile = path.join(__dirname, '../certs/server-cert.pem');
const keyFile = path.join(__dirname, '../certs/server-key.pem');
const tls = { skip: !fs.existsSync(certFile) };

function makeSyntheticMp4(dir, name = 'sample.mp4', durationSec = 2) {
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  if (!ffmpeg) throw new Error('ffmpeg is required for folder-uploads tests');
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

test('folders library upload config validates shorthand, object form, bounds and rejects shows libraries', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-folder-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vault = path.join(dir, 'vault');
  const tv = path.join(dir, 'tv');
  fs.mkdirSync(vault);
  fs.mkdirSync(tv);

  // Shorthand `upload: true` expands to safe defaults
  const [shortSrc] = validateSources(
    [
      {
        id: 'local',
        type: 'folders',
        libraries: [{ id: 'vault', name: 'Shared Vault', paths: [vault], upload: true }],
      },
    ],
    { base: dir, platform: process.platform, dataDirectory: path.join(dir, 'data') },
  );
  assert.deepEqual(shortSrc.libraries[0].upload, {
    enabled: true,
    allow: 'trusted',
    maxFileMb: 2048,
    maxFolderGb: 50,
    maxFileBytes: 2048 * 1024 * 1024,
    maxFolderBytes: 50 * 1024 * 1024 * 1024,
    deletePolicy: 'uploader_or_admin',
  });

  // Object form with custom values
  const [customSrc] = validateSources(
    [
      {
        id: 'local',
        type: 'folders',
        libraries: [
          {
            id: 'vault',
            name: 'Shared Vault',
            paths: [vault],
            upload: {
              enabled: true,
              allow: 'members',
              max_file_mb: 512,
              max_folder_gb: 2,
              delete_policy: 'admins_only',
            },
          },
        ],
      },
    ],
    { base: dir, platform: process.platform, dataDirectory: path.join(dir, 'data') },
  );
  assert.equal(customSrc.libraries[0].upload.allow, 'members');
  assert.equal(customSrc.libraries[0].upload.maxFileMb, 512);
  assert.equal(customSrc.libraries[0].upload.maxFolderGb, 2);
  assert.equal(customSrc.libraries[0].upload.deletePolicy, 'admins_only');

  // Existing upload records keep a policy, while folder connectivity requires read access.
  const checks = await checkSources([customSrc], { connectionOnly: true });
  assert.equal(checks.find(c => c.name.startsWith('Library folder')).status, 'pass');
  assert.equal(
    checks.some(c => c.name.startsWith('Library upload folder')),
    false,
  );

  // Rejects shows library with uploads enabled
  assert.throws(
    () =>
      validateSources(
        [
          {
            id: 'local',
            type: 'folders',
            libraries: [{ id: 'tv', name: 'TV', type: 'shows', paths: [tv], upload: true }],
          },
        ],
        { base: dir, platform: process.platform, dataDirectory: path.join(dir, 'data') },
      ),
    /shows libraries do not support uploads/i,
  );

  // Rejects invalid tier, delete_policy, and folder limit smaller than max file
  assert.throws(
    () =>
      validateSources(
        [
          {
            id: 'local',
            type: 'folders',
            libraries: [{ id: 'vault', name: 'Vault', paths: [vault], upload: { allow: 'authenticated' } }],
          },
        ],
        { base: dir, platform: process.platform, dataDirectory: path.join(dir, 'data') },
      ),
    /upload\.allow/,
  );
  assert.throws(
    () =>
      validateSources(
        [
          {
            id: 'local',
            type: 'folders',
            libraries: [
              { id: 'vault', name: 'Vault', paths: [vault], upload: { max_file_mb: 2048, max_folder_gb: 1 } },
            ],
          },
        ],
        { base: dir, platform: process.platform, dataDirectory: path.join(dir, 'data') },
      ),
    /max_folder_gb must be at least/,
  );
  assert.throws(
    () =>
      validateSources(
        [
          {
            id: 'local',
            type: 'folders',
            libraries: [{ id: 'vault', name: 'Vault', paths: [vault], upload: { delete_policy: 'anyone' } }],
          },
        ],
        { base: dir, platform: process.platform, dataDirectory: path.join(dir, 'data') },
      ),
    /delete_policy/,
  );
});

async function createUploadAppFixture(
  t,
  {
    trustedIds = ['demo-guest'],
    adminIds = [],
    deletePolicy = 'uploader_or_admin',
    maxFolderGb = 1,
    allow = 'trusted',
    managed = false,
  } = {},
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-folder-uploads-'));
  const vaultDir = path.join(tmpDir, 'vault');
  const roDir = path.join(tmpDir, 'movies');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });

  // Place a manual non-uburoom file and an orphaned staging partial before startup.
  const manualFile = makeSyntheticMp4(vaultDir, 'Manual Movie (2024).mp4', 1);
  fs.mkdirSync(path.join(vaultDir, '.uburoom-staging'), { recursive: true });
  const orphanPart = path.join(vaultDir, '.uburoom-staging', 'deadbeef0000111122223333.part');
  fs.writeFileSync(orphanPart, 'orphan-bytes');

  const samplePath = makeSyntheticMp4(tmpDir, 'clip-source.mp4', 2);
  const sampleBytes = fs.readFileSync(samplePath);

  const cert = fs.readFileSync(certFile);
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  const sources = validateSources(
    [
      {
        id: 'local',
        type: 'folders',
        name: 'Local Media',
        libraries: [
          { id: 'movies', name: 'Movies', paths: [roDir] },
          {
            id: 'vault',
            name: 'Shared Vault',
            paths: [vaultDir],
            parse_names: true,
            upload: {
              enabled: true,
              allow,
              max_file_mb: 10,
              max_folder_gb: maxFolderGb,
              delete_policy: deletePolicy,
            },
          },
        ],
      },
      ...(managed
        ? [
            {
              type: 'uploads',
              id: 'uploads',
              name: 'Saved videos',
              files: { allow: 'members', max_file_mb: 10 },
              library: { allow: 'trusted' },
            },
          ]
        : []),
    ],
    { base: tmpDir, platform: process.platform, dataDirectory: path.join(tmpDir, 'data') },
  );

  const config = {
    cert,
    key: fs.readFileSync(keyFile),
    publicUrl: 'https://localhost:6768',
    ownerId: 'demo-host',
    guildId: 'guild',
    channels: ['commands'],
    demo: true,
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    ...(managed
      ? {
          accountFile: path.join(tmpDir, 'accounts.sqlite'),
          credentialKeyFile: path.join(tmpDir, 'credentials.key'),
        }
      : {}),
    sources,
    trustedMembers: { discord: trustedIds, plex: [], discordRoles: [], identities: [] },
    roomAdministrators: { discord: adminIds, plex: [], discordRoles: [], identities: [] },
    guests: {
      enabled: true,
      defaultAllow: true,
      issuers: 'admins',
      requireSignIn: false,
      maxPerRoom: 10,
      sessionHours: 24,
    },
  };
  const app = createApp(config);
  app.access.connect({ isMember: () => true, refresh: async () => true, options: () => ({ available: true }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  config.publicUrl = 'https://localhost:' + app.server.address().port;
  t.after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function httpRequest(method, urlPath, { headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        config.publicUrl + urlPath,
        { method, ca: cert, headers: { Origin: config.publicUrl, ...headers } },
        res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            let json;
            try {
              json = JSON.parse(buffer.toString('utf8'));
            } catch {}
            resolve({ status: res.statusCode, headers: res.headers, body: buffer, json });
          });
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.end(body);
      else req.end();
    });
  }

  async function login(persona) {
    const res = await httpRequest('POST', '/api/watch/demo-login', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ persona }),
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const auth = res.json;
    const me = await httpRequest('GET', '/api/watch/me', {
      headers: { Authorization: 'Bearer ' + auth.token },
    });
    assert.equal(me.status, 200, JSON.stringify(me.json));
    return {
      token: auth.token,
      csrf: me.json.csrf,
      userId: me.json.account.id,
      headers: (write = false) => ({
        Authorization: 'Bearer ' + auth.token,
        ...(write && me.json.csrf ? { 'X-CSRF-Token': me.json.csrf } : {}),
      }),
    };
  }

  async function uploadToVault(
    user,
    {
      fileName = 'RPReplay_Final1732.mp4',
      title,
      bytes = sampleBytes,
      serverId = 'folders:local',
      libraryId = 'vault',
    } = {},
  ) {
    const start = await httpRequest('POST', '/api/watch/library/uploads/start', {
      headers: { ...user.headers(true), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId,
        libraryId,
        fileName,
        sizeBytes: bytes.length,
        ...(title ? { title } : {}),
      }),
    });
    if (start.status !== 201) return { start };
    const chunk = await httpRequest('PUT', `/api/watch/library/uploads/${start.json.uploadId}/chunk?offset=0`, {
      headers: { ...user.headers(true), 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    if (chunk.status !== 200) return { start, chunk };
    const complete = await httpRequest('POST', `/api/watch/library/uploads/${start.json.uploadId}/complete`, {
      headers: { ...user.headers(true), 'Content-Type': 'application/json' },
      body: '{}',
    });
    return { start, chunk, complete };
  }

  return {
    app,
    config,
    tmpDir,
    vaultDir,
    roDir,
    manualFile,
    orphanPart,
    sampleBytes,
    httpRequest,
    login,
    uploadToVault,
  };
}

test(
  'folder uploads are retired while an attributed file keeps its original media identity and deletion policy',
  tls,
  async t => {
    const f = await createUploadAppFixture(t, { managed: true, deletePolicy: 'admins_only' });
    const host = await f.login('host');
    const viewer = await f.login('guest');
    const start = await f.uploadToVault(host);
    assert.equal(start.start.status, 404);
    assert.equal(fs.readFileSync(f.orphanPart, 'utf8'), 'orphan-bytes');
    const folder = f.config.sources.find(source => source.id === 'local');
    const name = 'Existing upload.mp4';
    const file = path.join(f.vaultDir, name);
    fs.writeFileSync(file, f.sampleBytes);
    const id = token('vault', name);
    f.app.registry.db
      .prepare('INSERT INTO folder_uploads VALUES(?,?,?,?,?,?,?,?,?)')
      .run('local', 'vault', name, id, 'Existing attribution', name, f.sampleBytes.length, viewer.userId, Date.now());
    const { create } = require('../server/sources/folders');
    const original = f.app.watch.providers.list.find(provider => provider.id === 'local').root;
    const provider = create(folder, { registry: f.app.registry, pipeline: original.pipeline });
    try {
      const details = await provider.root.details(id);
      assert.equal(details.id, id);
      assert.equal(details.title, 'Existing attribution');
      assert.equal(details.uploaded, true);
      await assert.rejects(provider.root.uploads.deleteItem(id, viewer, 'trusted'), { status: 403 });
      await assert.rejects(
        provider.root.uploads.deleteItem(token('vault', path.basename(f.manualFile)), host, 'operator'),
        { status: 403 },
      );
      assert.equal(await provider.root.uploads.deleteItem(id, host, 'operator').then(result => result.removed), true);
      assert.equal(fs.existsSync(file), false);
      assert.equal(fs.existsSync(f.manualFile), true);
    } finally {
      await provider.root.close();
    }
  },
);

test('managed saved uploads use the library routes, durable storage, playback and deletion policy', tls, async t => {
  const f = await createUploadAppFixture(t, { managed: true });
  const host = await f.login('host');
  const viewer = await f.login('guest2');
  const serverId = 'uploads:uploads';
  const libraryId = 'saved';
  const allowed = { serverId, libraryId, title: 'Managed test film' };
  const catalog = await f.app.watch.providers.libraries({ userId: host.userId });
  assert.equal(catalog.items.find(item => item.serverId === serverId)?.title, 'Saved videos');
  const denied = await f.uploadToVault(viewer, allowed);
  assert.equal(denied.start.status, 403);

  const uploaded = await f.uploadToVault(host, allowed);
  assert.equal(uploaded.complete?.status, 200, JSON.stringify(uploaded.complete?.json));
  const id = uploaded.complete.json.item.id;
  assert.match(id, /^[a-f0-9]{24}$/);
  assert.equal(uploaded.complete.json.item.serverId, serverId);
  const dir = path.join(f.tmpDir, 'data', 'uploads', 'source-uploads');
  assert.deepEqual(fs.readdirSync(dir), [id + '.mp4']);

  const provider = await f.app.watch.providers.find(serverId);
  const scope = await provider.scopeFor({ userId: viewer.userId });
  const { items } = await scope.browse({ section: libraryId, q: 'test film' });
  assert.deepEqual(
    items.map(item => item.id),
    [id],
  );
  const prepared = await scope.source(id);
  assert.equal(prepared.media.sourceWidth, 320);
  assert.equal(prepared.media.principal, serverId);
  const original = await scope.download(id);
  const range = await original.read({ headers: { Range: 'bytes=0-23' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), f.sampleBytes.subarray(0, 24));

  const target = '/api/watch/library/items/' + encodeURIComponent(serverId) + '/' + id;
  assert.equal((await f.httpRequest('DELETE', target, { headers: viewer.headers(true) })).status, 403);
  const { create } = require('../server/sources/uploads');
  const reopenedDb = new DatabaseSync(f.config.accountFile, { readOnly: true });
  const reopened = create(
    f.config.sources.find(source => source.id === 'uploads'),
    {
      registry: { db: reopenedDb },
      pipeline: scope.pipeline,
    },
  );
  try {
    assert.equal((await reopened.root.details(id)).title, allowed.title);
  } finally {
    await reopened.root.close();
    reopenedDb.close();
  }
  assert.equal((await f.httpRequest('DELETE', target, { headers: host.headers(true) })).status, 200);
  assert.equal(await scope.allows(id), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test(
  'Server Settings edits both temporary room uploads and per-library folder upload settings cleanly',
  tls,
  async t => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'uburoom-settings-uploads-'));
    t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const vault = path.join(dir, 'media', 'vault');
    fs.mkdirSync(vault, { recursive: true });
    const file = path.join(dir, 'config.yaml');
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
sources:
  - id: 'home'
    type: 'folders'
    libraries:
      - id: 'vault'
        name: 'Vault'
        paths: ['media/vault']
uploads:
  enabled: false
  max_file_mb: 4096
  max_total_mb: 20480
  expire_hours: 24
storage:
  credential_key_file: './original.key'
`,
      { mode: 0o600 },
    );

    // 1. config-editor round-trips uploads.* and rejects invalid max_total_mb < max_file_mb
    const editor = createConfigEditor(file);
    const initial = await editor.readEditable();
    assert.equal(initial.settings['uploads.enabled'], false);
    assert.equal(initial.settings['uploads.expire_hours'], 24);
    await assert.rejects(
      editor.save({
        revision: initial.revision,
        changes: { 'uploads.max_file_mb': 4096, 'uploads.max_total_mb': 1024 },
      }),
      /Invalid proposed configuration/,
    );
    const saved = await editor.save({
      revision: initial.revision,
      changes: {
        'uploads.enabled': true,
        'uploads.max_file_mb': 1024,
        'uploads.max_total_mb': 8192,
        'uploads.expire_hours': 12,
      },
    });
    assert.ok(saved.revision);
    const reloaded = loadConfig(file);
    assert.equal(reloaded.uploads.enabled, true);
    assert.equal(reloaded.uploads.maxFileBytes, 1024 * 1024 * 1024);
    assert.equal(reloaded.uploads.maxTotalBytes, 8192 * 1024 * 1024);
    assert.equal(reloaded.uploads.expireHours, 12);

    // 2. /api/operator/sources enables and then disables per-library folder upload settings
    const f = await fixture(t, undefined, {
      ...loadConfig(file),
      accountFile: undefined,
      credentialKeyFile: undefined,
    });
    const operator = f.browser();
    await operator.discord('guest');

    const before = (await operator.request('/api/operator/sources')).body;
    const enableRes = await operator.post('/api/operator/sources', {
      revision: before.revision,
      action: 'update',
      id: 'home',
      settings: {
        libraries: [
          {
            id: 'vault',
            name: 'Vault',
            type: 'movies',
            paths: [vault],
            upload: { enabled: true, allow: 'trusted', maxFileMb: 512, maxFolderGb: 10, deletePolicy: 'admins_only' },
          },
        ],
      },
    });
    assert.equal(enableRes.status, 200, JSON.stringify(enableRes.body));
    const parsedEnabled = YAML.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(parsedEnabled.sources[0].libraries[0].upload, {
      enabled: true,
      allow: 'trusted',
      max_file_mb: 512,
      max_folder_gb: 10,
      delete_policy: 'admins_only',
    });

    // Disable removes upload key cleanly
    const disableRes = await operator.post('/api/operator/sources', {
      revision: enableRes.body.revision,
      action: 'update',
      id: 'home',
      settings: {
        libraries: [{ id: 'vault', name: 'Vault', type: 'movies', paths: [vault], upload: false }],
      },
    });
    assert.equal(disableRes.status, 200, JSON.stringify(disableRes.body));
    const parsedDisabled = YAML.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsedDisabled.sources[0].libraries[0].upload, undefined);
  },
);
