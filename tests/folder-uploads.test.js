'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const YAML = require('yaml');
const { createApp } = require('../server/app');
const { validateSources, checkSources } = require('../server/sources');
const { loadConfig } = require('../server/config');
const { createConfigEditor } = require('../server/config-editor');
const { findBundledTool, findOnPath, findSiblingTool } = require('../server/media-tools');
const { LocalIndex } = require('../server/sources/folders/library-index');
const { FolderUploads, STAGING_DIR } = require('../server/sources/folders/uploads');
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

test('folder upload targets skip cold discovery for ineligible actors and share an eligible browse scan', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-upload-targets-'));
  const library = {
    id: 'vault',
    name: 'Vault',
    paths: [dir],
    type: 'movies',
    upload: { enabled: true, allow: 'trusted', maxFileBytes: 1024, maxFolderBytes: 4096 },
  };
  const index = new LocalIndex([library]);
  const uploads = new FolderUploads({
    sourceId: 'local',
    serverId: 'folders:local',
    libraries: [library],
    index,
    localMedia: null,
    pipeline: null,
    now: () => 1000,
    idlePartialMs: 500,
  });
  t.after(async () => {
    index.close();
    await uploads.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'Indexed.mp4'), Buffer.alloc(16));
  const stalePart = path.join(dir, 'abandoned.part');
  fs.writeFileSync(stalePart, 'partial');
  uploads.inProgress.set('abandoned', { id: 'abandoned', partFile: stalePart, lastActivityAt: 0 });
  const cleanup = t.mock.method(uploads, 'sweep');
  const refresh = t.mock.method(index, 'refresh');
  const scan = t.mock.method(index, 'scan');

  assert.deepEqual(await uploads.targetsForActor('members'), []);
  assert.equal(refresh.mock.callCount(), 0);
  assert.equal(cleanup.mock.callCount(), 1);
  await cleanup.mock.calls[0].result;
  assert.equal(uploads.inProgress.size, 0);
  assert.equal(fs.existsSync(stalePart), false);

  library.upload.enabled = false;
  assert.deepEqual(await uploads.targetsForActor('operator'), []);
  assert.equal(refresh.mock.callCount(), 0);
  library.upload.enabled = true;

  const browsing = index.refresh();
  const discovery = uploads.targetsForActor('trusted');
  const [targets] = await Promise.all([discovery, browsing]);
  assert.equal(scan.mock.callCount(), 1);
  assert.deepEqual(
    targets.map(({ serverId, libraryId, usedBytes, maxFileBytes, maxFolderBytes }) => ({
      serverId,
      libraryId,
      usedBytes,
      maxFileBytes,
      maxFolderBytes,
    })),
    [{ serverId: 'folders:local', libraryId: 'vault', usedBytes: 16, maxFileBytes: 1024, maxFolderBytes: 4096 }],
  );
});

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

  // Doctor check includes Library upload folder write check
  const checks = await checkSources([customSrc], { connectionOnly: true });
  const uploadCheck = checks.find(c => c.name.startsWith('Library upload folder'));
  assert.ok(uploadCheck, 'expected Library upload folder doctor check');
  assert.equal(uploadCheck.status, 'pass');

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
  } = {},
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-folder-uploads-'));
  const vaultDir = path.join(tmpDir, 'vault');
  const roDir = path.join(tmpDir, 'movies');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });

  // Place a manual non-uburoom file and an orphaned staging partial before startup.
  const manualFile = makeSyntheticMp4(vaultDir, 'Manual Movie (2024).mp4', 1);
  fs.mkdirSync(path.join(vaultDir, STAGING_DIR), { recursive: true });
  const orphanPart = path.join(vaultDir, STAGING_DIR, 'deadbeef0000111122223333.part');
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

  async function uploadToVault(user, { fileName = 'RPReplay_Final1732.mp4', title, bytes = sampleBytes } = {}) {
    const start = await httpRequest('POST', '/api/watch/library/uploads/start', {
      headers: { ...user.headers(true), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'folders:local',
        libraryId: 'vault',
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
  'writable folder uploads stage, verify, collide safely, appear live, and keep manual files strictly read-only',
  tls,
  async t => {
    const f = await createUploadAppFixture(t, { trustedIds: ['demo-guest'] });

    // Startup swept orphaned .part file inside .uburoom-staging
    assert.equal(fs.existsSync(f.orphanPart), false, 'orphaned .part should be removed at startup');

    const owner = await f.login('host'); // owner => admins tier
    const trusted = await f.login('guest'); // listed in trustedIds => trusted tier
    const member = await f.login('guest2'); // plain member => below trusted

    // Targets endpoint filters by server tier
    const trustedTargets = await f.httpRequest('GET', '/api/watch/library/uploads/targets', {
      headers: trusted.headers(),
    });
    assert.equal(trustedTargets.status, 200);
    assert.equal(trustedTargets.json.targets.length, 1);
    assert.equal(trustedTargets.json.targets[0].libraryId, 'vault');
    assert.equal(trustedTargets.json.targets[0].serverId, 'folders:local');

    const memberTargets = await f.httpRequest('GET', '/api/watch/library/uploads/targets', {
      headers: member.headers(),
    });
    assert.equal(memberTargets.status, 200);
    assert.equal(memberTargets.json.targets.length, 0);

    // Plain member is rejected on upload start
    const denied = await f.uploadToVault(member, { title: 'Nope' });
    assert.equal(denied.start.status, 403);

    // Invalid video is rejected by FFprobe and its staged partial is cleaned up
    const bad = await f.uploadToVault(trusted, {
      fileName: 'not-video.mp4',
      bytes: Buffer.from('not a real mp4 file'),
    });
    assert.equal(bad.start.status, 201);
    assert.equal(bad.complete.status, 422);
    assert.deepEqual(fs.readdirSync(path.join(f.vaultDir, STAGING_DIR)), []);

    // Trusted user uploads with custom title (including Windows-unsafe chars)
    const first = await f.uploadToVault(trusted, { title: 'CON: Best Clip? 2025' });
    assert.equal(first.complete.status, 200, JSON.stringify(first.complete.json));
    const item1 = first.complete.json.item;
    assert.equal(item1.title, 'CON: Best Clip? 2025');
    assert.equal(item1.canDelete, true);

    // Disk filename is sanitized and immediately visible in browse + details (preserving exact display title despite parse_names: true)
    const filesAfterFirst = fs.readdirSync(f.vaultDir).filter(n => !n.startsWith('.'));
    assert.ok(filesAfterFirst.includes('CON Best Clip 2025.mp4'), `unexpected files: ${filesAfterFirst.join(', ')}`);

    const browse = await f.httpRequest('GET', '/api/watch/library?server=folders%3Alocal&section=vault', {
      headers: trusted.headers(),
    });
    assert.equal(browse.status, 200);
    const found1 = browse.json.items.find(i => i.id === item1.id);
    assert.ok(found1, 'uploaded item must appear immediately in library browse');
    assert.equal(found1.title, 'CON: Best Clip? 2025');

    // Collision appends short hex suffix instead of overwriting
    const second = await f.uploadToVault(trusted, { title: 'CON: Best Clip? 2025' });
    assert.equal(second.complete.status, 200);
    const item2 = second.complete.json.item;
    assert.notEqual(item2.id, item1.id);
    const filesAfterSecond = fs.readdirSync(f.vaultDir).filter(n => !n.startsWith('.'));
    assert.ok(
      filesAfterSecond.some(n => /^CON Best Clip 2025 \[[a-f0-9]{4}\]\.mp4$/.test(n)),
      `expected collision suffix in ${filesAfterSecond.join(', ')}`,
    );

    // Manual non-uburoom file is strictly read-only: canDelete=false and DELETE refused EVEN for owner/admin
    const manualEntry = browse.json.items.find(i => i.title === 'Manual Movie');
    assert.ok(manualEntry, 'manual file should be indexed');
    const manualDetails = await f.httpRequest(
      'GET',
      `/api/watch/library/item?server=folders%3Alocal&item=${encodeURIComponent(manualEntry.id)}`,
      { headers: owner.headers() },
    );
    assert.equal(manualDetails.status, 200);
    assert.equal(manualDetails.json.item.canDelete, false);
    const delManual = await f.httpRequest(
      'DELETE',
      `/api/watch/library/items/${encodeURIComponent('folders:local')}/${encodeURIComponent(manualEntry.id)}`,
      { headers: owner.headers(true) },
    );
    assert.equal(delManual.status, 403);
    assert.equal(fs.existsSync(f.manualFile), true, 'manual file must never be deleted');

    // Uploader sees canDelete=true, plain member sees canDelete=false and gets 403 on DELETE
    const memberDetails = await f.httpRequest(
      'GET',
      `/api/watch/library/item?server=folders%3Alocal&item=${encodeURIComponent(item1.id)}`,
      { headers: member.headers() },
    );
    assert.equal(memberDetails.json.item.canDelete, false);
    const memberDel = await f.httpRequest(
      'DELETE',
      `/api/watch/library/items/${encodeURIComponent('folders:local')}/${encodeURIComponent(item1.id)}`,
      { headers: member.headers(true) },
    );
    assert.equal(memberDel.status, 403);

    // Uploader deletes their own upload
    const uploaderDel = await f.httpRequest(
      'DELETE',
      `/api/watch/library/items/${encodeURIComponent('folders:local')}/${encodeURIComponent(item1.id)}`,
      { headers: trusted.headers(true) },
    );
    assert.equal(uploaderDel.status, 200);
    assert.equal(fs.existsSync(path.join(f.vaultDir, 'CON Best Clip 2025.mp4')), false);

    // Admin/owner deletes another user's upload (uploader_or_admin policy)
    const ownerDel = await f.httpRequest(
      'DELETE',
      `/api/watch/library/items/${encodeURIComponent('folders:local')}/${encodeURIComponent(item2.id)}`,
      { headers: owner.headers(true) },
    );
    assert.equal(ownerDel.status, 200);
  },
);

test(
  'delete_policy admins_only, active playback 409 lock, post-probe auth revocation, and external rename reconciliation',
  tls,
  async t => {
    const f = await createUploadAppFixture(t, { trustedIds: ['demo-guest'], deletePolicy: 'admins_only' });
    const owner = await f.login('host');
    const trusted = await f.login('guest');

    // Upload succeeds for trusted member
    const up = await f.uploadToVault(trusted, { title: 'Locked Clip' });
    assert.equal(up.complete.status, 200);
    const item = up.complete.json.item;

    // Under admins_only, uploader cannot delete their own upload, while owner (admins tier) can
    const uploaderDetails = await f.httpRequest(
      'GET',
      `/api/watch/library/item?server=folders%3Alocal&item=${encodeURIComponent(item.id)}`,
      { headers: trusted.headers() },
    );
    assert.equal(uploaderDetails.json.item.canDelete, false);
    const uploaderDel = await f.httpRequest(
      'DELETE',
      `/api/watch/library/items/${encodeURIComponent('folders:local')}/${encodeURIComponent(item.id)}`,
      { headers: trusted.headers(true) },
    );
    assert.equal(uploaderDel.status, 403);

    // Simulate active playback in a room -> DELETE returns 409 Conflict even for owner
    const fakeRoom = {
      media: { id: item.id, roomServerId: 'folders:local' },
      viewers: new Map(),
    };
    f.app.watch.rooms.set('00000000-0000-4000-8000-000000000001', fakeRoom);
    const whilePlaying = await f.httpRequest(
      'DELETE',
      `/api/watch/library/items/${encodeURIComponent('folders:local')}/${encodeURIComponent(item.id)}`,
      { headers: owner.headers(true) },
    );
    assert.equal(whilePlaying.status, 409);
    f.app.watch.rooms.delete('00000000-0000-4000-8000-000000000001');

    // External rename on disk reconciles out of folder_uploads -> file becomes strictly read-only
    fs.renameSync(path.join(f.vaultDir, 'Locked Clip.mp4'), path.join(f.vaultDir, 'Manually Renamed.mp4'));
    const localProvider = f.app.watch.providers.list[0].root;
    await localProvider.index.refresh(true);
    const renamedEntry = localProvider.index.list('vault').find(e => e.relative === 'Manually Renamed.mp4');
    assert.ok(renamedEntry);
    assert.equal(localProvider.uploads.recordByToken(item.id), undefined, 'stale record should be pruned');
    const delRenamed = await f.httpRequest(
      'DELETE',
      `/api/watch/library/items/${encodeURIComponent('folders:local')}/${encodeURIComponent(renamedEntry.token)}`,
      { headers: owner.headers(true) },
    );
    assert.equal(delRenamed.status, 403);

    // Post-probe auth revocation: demote trusted user between chunk and complete -> 403 and no file left behind
    const start = await f.httpRequest('POST', '/api/watch/library/uploads/start', {
      headers: { ...trusted.headers(true), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'folders:local',
        libraryId: 'vault',
        fileName: 'revoked.mp4',
        sizeBytes: f.sampleBytes.length,
        title: 'Revoked Clip',
      }),
    });
    assert.equal(start.status, 201);
    const chunk = await f.httpRequest('PUT', `/api/watch/library/uploads/${start.json.uploadId}/chunk?offset=0`, {
      headers: { ...trusted.headers(true), 'Content-Type': 'application/octet-stream' },
      body: f.sampleBytes,
    });
    assert.equal(chunk.status, 200);
    // Remove trusted standing before complete
    f.config.trustedMembers.discord = [];
    const complete = await f.httpRequest('POST', `/api/watch/library/uploads/${start.json.uploadId}/complete`, {
      headers: { ...trusted.headers(true), 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(complete.status, 403);
    assert.equal(fs.existsSync(path.join(f.vaultDir, 'Revoked Clip.mp4')), false);
    assert.deepEqual(fs.readdirSync(path.join(f.vaultDir, STAGING_DIR)), []);

    // Quota enforcement + in-flight declaredSize reservation:
    const vaultLib = localProvider.libraries.find(l => l.id === 'vault');
    const origLimit = vaultLib.upload.maxFolderBytes;
    const origFileLimit = vaultLib.upload.maxFileBytes;
    vaultLib.upload.maxFolderBytes = localProvider.uploads.usedBytes('vault') + 50000;
    vaultLib.upload.maxFileBytes = 100000;
    try {
      // First start reserves 40000 bytes
      const s1 = await f.httpRequest('POST', '/api/watch/library/uploads/start', {
        headers: { ...owner.headers(true), 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: 'folders:local', libraryId: 'vault', fileName: 'a.mp4', sizeBytes: 40000 }),
      });
      assert.equal(s1.status, 201);
      // Second start (20000 bytes) exceeds remaining 10000 bytes -> 507
      const s2 = await f.httpRequest('POST', '/api/watch/library/uploads/start', {
        headers: { ...owner.headers(true), 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: 'folders:local', libraryId: 'vault', fileName: 'b.mp4', sizeBytes: 20000 }),
      });
      assert.equal(s2.status, 507);
      // Canceling s1 releases reserved quota so s2 succeeds
      const cancel = await f.httpRequest('DELETE', `/api/watch/library/uploads/${s1.json.uploadId}`, {
        headers: owner.headers(true),
      });
      assert.equal(cancel.status, 200);
      const s3 = await f.httpRequest('POST', '/api/watch/library/uploads/start', {
        headers: { ...owner.headers(true), 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: 'folders:local', libraryId: 'vault', fileName: 'b.mp4', sizeBytes: 20000 }),
      });
      assert.equal(s3.status, 201);
      await f.httpRequest('DELETE', `/api/watch/library/uploads/${s3.json.uploadId}`, { headers: owner.headers(true) });
    } finally {
      vaultLib.upload.maxFolderBytes = origLimit;
      vaultLib.upload.maxFileBytes = origFileLimit;
    }
  },
);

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
