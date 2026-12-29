'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { downloadApp, sha256 } = require('./helpers/downloads');
const { downloadSettings, libraryOffered } = require('../server/downloads/settings');
const { parseRange, conditions } = require('../server/downloads/serve');
const { matroskaLayout } = require('../server/downloads/matroska');
const { ConnectionCapacity } = require('../server/connection-capacity');
const { ConversionPolicy } = require('../server/transcoding-policy');
const { DownloadGrants } = require('../server/admission/downloads');

const certFile = path.join(__dirname, '../certs/server-cert.pem');
const tls = { skip: !fs.existsSync(certFile) };
const FILM = 'Fixture Film (2020).mkv';

test('download settings: defaults, library choices by source id, and converted copies following transcoding', () => {
  const context = {
    transcoding: { policy: 'follow_provider', formats: ['av1'] },
    sources: [{ id: 'local' }, { id: 'yt' }],
    dataDirectory: '/data',
    resolve: value => '/base/' + value,
  };
  const defaults = downloadSettings(undefined, context);
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.maxCopiesPerPerson, 3);
  assert.equal(defaults.maxUploadMbps, 0);
  assert.equal(defaults.keepHours, 72);
  assert.equal(defaults.maxTotalBytes, 100 * 1024 ** 3);
  assert.equal(defaults.converted, true);
  assert.equal(libraryOffered(defaults, 'local', 'anything'), true);

  const chosen = downloadSettings({ libraries: { local: ['films'], yt: true } }, context);
  assert.equal(libraryOffered(chosen, 'local', 'films'), true);
  assert.equal(libraryOffered(chosen, 'local', 'shows'), false);
  assert.equal(libraryOffered(chosen, 'yt', ''), true);
  // A source left out of the list offers nothing.
  assert.equal(libraryOffered(downloadSettings({ libraries: { yt: true } }, context), 'local', 'films'), false);
  assert.throws(() => downloadSettings({ libraries: { missing: true } }, context), /not in sources/);
  assert.throws(() => downloadSettings({ libraries: { local: [1] } }, context), /library ids/);
  assert.throws(() => downloadSettings({ max_copies_per_person: 0 }, context), /1 to 50/);

  const off = downloadSettings({}, { ...context, transcoding: { policy: 'disabled', formats: ['av1'] } });
  assert.equal(off.converted, false);
  assert.match(off.convertedOff, /disabled/);
  assert.equal(off.allowOriginal, true);
  const providerOnly = downloadSettings({}, { ...context, transcoding: { policy: 'override', formats: [] } });
  assert.equal(providerOnly.converted, false);
  assert.match(providerOnly.convertedOff, /av1, vp9 or vp8/);
});

test('ranges and conditional requests: resume only the same bytes', () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=10-', 100), { start: 10, end: 99 });
  assert.deepEqual(parseRange('bytes=10-500', 100), { start: 10, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,5-6', 100), 'invalid');
  assert.deepEqual(conditions({ 'if-range': '"a"' }, '"a"'), { ok: true, useRange: true });
  assert.deepEqual(conditions({ 'if-range': '"old"' }, '"a"'), { ok: true, useRange: false });
  assert.deepEqual(conditions({ 'if-match': '"old"' }, '"a"'), { ok: false, useRange: false });
  // A copy still being written carries a weak tag that its finished copy matches.
  assert.deepEqual(conditions({ 'if-range': 'W/"c-1"' }, '"c-1"'), { ok: true, useRange: true });
});

test('matroska layout finds the first cluster and cues written before it', () => {
  const element = (id, payload) => Buffer.concat([Buffer.from(id), Buffer.from([0x80 | payload.length]), payload]);
  const ebml = element([0x1a, 0x45, 0xdf, 0xa3], Buffer.alloc(4));
  const cues = element([0x1c, 0x53, 0xbb, 0x6b], Buffer.alloc(12));
  const cluster = element([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(20));
  // A segment of unknown size, as a live writer starts one.
  const segmentHead = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const segment = Buffer.concat([segmentHead, cues, cluster]);
  const layout = matroskaLayout(Buffer.concat([ebml, segment]));
  assert.equal(layout.cuesAtFront, true);
  assert.equal(layout.firstCluster, ebml.length + 12 + cues.length);
  assert.deepEqual(matroskaLayout(Buffer.from('not matroska')), { cuesAtFront: false });
});

test('connections: downloads and room sockets share one budget', () => {
  const capacity = new ConnectionCapacity(2);
  let sockets = 1;
  capacity.sockets = () => sockets;
  const first = capacity.beginDownload();
  assert.ok(first);
  assert.equal(capacity.full(), true);
  assert.equal(capacity.beginDownload(), undefined);
  first();
  first();
  assert.equal(capacity.downloads, 0);
  sockets = 2;
  assert.equal(capacity.beginDownload(), undefined);
});

test('conversion jobs: a queued download waits behind viewers and takes a job only when one is free', async () => {
  const policy = new ConversionPolicy({ maxJobs: 1 });
  const live = policy.acquire();
  let queued;
  const waiting = policy.queue().then(release => (queued = release));
  // A viewer waiting for a job goes before the queued download.
  const viewer = policy.wait({ timeoutMs: 2000 });
  await new Promise(resolve => setImmediate(resolve));
  live();
  const viewerRelease = await viewer;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queued, undefined, 'the download is still queued while a viewer holds the job');
  assert.equal(policy.jobs.size, 1);
  viewerRelease();
  await waiting;
  assert.equal(policy.jobs.size, 1, 'the download now holds the shared job');
  // A viewer arriving now waits for it, like any conversion job.
  await assert.rejects(policy.wait({ timeoutMs: 50 }), error => error.conversionCapacity);
  queued();
  assert.equal(policy.jobs.size, 0);
  const controller = new AbortController();
  const blocker = policy.acquire();
  const cancelled = policy.queue({ signal: controller.signal });
  controller.abort(new Error('stop'));
  await assert.rejects(cancelled, /stop/);
  blocker();
});

test('grants: decided by settings and admission, rechecked on use, revoked with access', async () => {
  let admitted = true;
  const settings = downloadSettings(
    { enabled: true, libraries: { local: ['films'] } },
    {
      transcoding: { policy: 'override', formats: ['av1'] },
      sources: [{ id: 'local' }],
      dataDirectory: '/d',
      resolve: v => v,
    },
  );
  const grants = new DownloadGrants({ admission: { admit: async () => admitted }, settings });
  const auth = { identity: {}, actor: { userId: 'u1' } };
  await grants.decide({ ...auth, sourceId: 'local', library: 'films', kind: 'original' });
  await assert.rejects(
    grants.decide({ ...auth, sourceId: 'local', library: 'shows', kind: 'original' }),
    /not offered/,
  );
  await assert.rejects(
    grants.decide({
      identity: { guestRoom: 'r' },
      actor: { userId: 'u1', guestRoomId: 'r' },
      sourceId: 'local',
      library: 'films',
      kind: 'original',
    }),
    /Room guests/,
  );
  const grant = grants.issue({ actor: auth.actor, kind: 'original', serverId: 's', sourceId: 'local', mediaId: 'm' });
  assert.equal(
    grants.issue({ actor: auth.actor, kind: 'original', serverId: 's', sourceId: 'local', mediaId: 'm' }),
    grant,
  );
  assert.equal(await grants.check(grant.id, auth, { library: 'films' }), grant);
  assert.equal(await grants.check(grant.id, { ...auth, actor: { userId: 'u2' } }), undefined, 'not another person');
  assert.equal(
    await grants.check(grant.id, auth, { library: 'shows' }),
    undefined,
    'not after a move out of the offered library',
  );
  admitted = false;
  assert.equal(await grants.check(grant.id, auth), undefined, 'not once admission ends');
  admitted = true;
  grants.revokeUsers(['u1']);
  assert.equal(grant.abort.signal.aborted, true);
  assert.equal(await grants.check(grant.id, auth), undefined);
});

test('original download: fetch, resume, verify, and a changed file is detected', tls, async t => {
  const original = randomBytes(3 * 1024 * 1024 + 17);
  let clock = Date.now();
  const app = await downloadApp(t, { files: { [FILM]: original }, now: () => clock });
  const host = await app.person('host');
  const media = await app.mediaId(FILM);

  const offered = await host.get(`/api/downloads/options?server=${app.serverId}&media=${media}`);
  assert.equal(offered.status, 200, JSON.stringify(offered.body));
  assert.equal(offered.body.original.available, true);
  assert.equal(offered.body.original.size, original.length);
  assert.deepEqual(offered.body.media, { serverId: app.serverId, mediaId: media });

  const asked = await host.post('/api/downloads', { server: app.serverId, media, kind: 'original' });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.equal(asked.body.status, 'ready');
  assert.deepEqual(asked.body.media, { serverId: app.serverId, mediaId: media }, 'identifies the room item');
  const { file, etag } = asked.body;

  // Fetch the first part, then resume the rest with If-Range, as a dropped connection would.
  const first = await host.bytes(file, { Range: 'bytes=0-1048575' });
  assert.equal(first.status, 206);
  assert.equal(first.headers.etag, etag);
  assert.equal(first.headers['content-range'], `bytes 0-1048575/${original.length}`);
  const rest = await host.bytes(file, { Range: 'bytes=1048576-', 'If-Range': etag });
  assert.equal(rest.status, 206);
  assert.equal(sha256(Buffer.concat([first.body, rest.body])), sha256(original));
  const whole = await host.bytes(file);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['content-length'], String(original.length));
  assert.match(whole.headers['content-disposition'], /attachment; filename="Fixture Film \(2020\)\.mkv"/);
  assert.ok(whole.body.equals(original));
  const head = await host.bytes(file, {}, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.etag, etag);

  // Even within the description cache's lifetime, a same-size replacement can't resume under the old tag.
  const replaced = path.join(app.films, FILM);
  fs.writeFileSync(replaced, Buffer.alloc(original.length));
  fs.utimesSync(replaced, 1700000000, 1700000000);
  const stale = await host.bytes(file, { Range: 'bytes=1048576-', 'If-Range': etag });
  assert.equal(stale.status, 412);

  // The file changes on disk: its ETag changes, a resume gets the whole new file, and If-Match refuses.
  const changed = Buffer.concat([original, Buffer.from('changed')]);
  fs.writeFileSync(path.join(app.films, FILM), changed);
  clock += 16000; // past the 15 s an item is reused for one download's range requests
  const resumed = await host.bytes(file, { Range: 'bytes=1048576-', 'If-Range': etag });
  assert.equal(resumed.status, 200, 'a resume of changed bytes starts over');
  assert.notEqual(resumed.headers.etag, etag);
  assert.ok(resumed.body.equals(changed));
  const strict = await host.bytes(file, { Range: 'bytes=1048576-', 'If-Match': etag });
  assert.equal(strict.status, 412);

  // Another person cannot use this grant; revoking access ends it.
  const guest = await app.person('guest');
  assert.equal((await guest.bytes(file)).status, 404);
  const hostId = app.f.app.registry.identity('discord', app.f.provider.subjects.host).userId;
  await app.f.app.downloads.revokeUsers([hostId]);
  assert.equal((await host.bytes(file)).status, 404);
  assert.equal((await host.get(`/api/downloads/${asked.body.id}`)).status, 404);
});

test('configuration blocks libraries and kinds that are not offered', tls, async t => {
  const app = await downloadApp(t, {
    downloads: { libraries: { local: ['other'] }, allow_converted: false },
    files: { [FILM]: randomBytes(4096) },
  });
  const host = await app.person('host');
  const media = await app.mediaId(FILM);
  const offered = await host.get(`/api/downloads/options?server=${app.serverId}&media=${media}`);
  assert.equal(offered.status, 200);
  assert.equal(offered.body.original.available, false);
  assert.match(offered.body.original.reason, /not offered from this library/);
  assert.equal(offered.body.converted.available, false);
  const refused = await host.post('/api/downloads', { server: app.serverId, media, kind: 'original' });
  assert.equal(refused.status, 403);
  const converted = await host.post('/api/downloads', { server: app.serverId, media, kind: 'converted' });
  assert.equal(converted.status, 403);
  // A room upload or the built-in demo is not a library item.
  assert.equal(
    (await host.post('/api/downloads', { server: 'local-demo', media: 'demo', kind: 'original' })).status,
    400,
  );
});

test('upload cap and connection budget hold while a download is served', tls, async t => {
  const original = randomBytes(128 * 1024);
  const app = await downloadApp(t, {
    downloads: { max_upload_mbps: 1 },
    files: { [FILM]: original },
    server: { max_connections: 1 },
  });
  const host = await app.person('host');
  const media = await app.mediaId(FILM);
  const asked = await host.post('/api/downloads', { server: app.serverId, media, kind: 'original' });
  assert.equal(asked.status, 201);
  const started = performance.now();
  let second;
  const first = host.bytes(
    asked.body.file,
    {},
    {
      onResponse: () => {
        // While the first download holds the only connection, a second is refused.
        second = host.bytes(asked.body.file);
      },
    },
  );
  const done = await first;
  const elapsed = (performance.now() - started) / 1000;
  assert.ok(done.body.equals(original));
  // 128 KiB at 1 Mbps is about 1.05 s, less the quarter second of credit.
  assert.ok(elapsed >= 0.45, `served in ${elapsed.toFixed(2)} s`);
  const refused = await second;
  assert.equal(refused.status, 503);
  assert.equal(app.f.app.downloads.store.readers.size, 0);
  // Once the first has finished, its place is free again.
  assert.equal((await host.bytes(asked.body.file, { Range: 'bytes=0-9' })).status, 206);
});

test('per-person cap counts prepared copies, and a copy someone else waits for survives a cancel', tls, async t => {
  const app = await downloadApp(t, {
    downloads: { max_copies_per_person: 1 },
    transcoding: { policy: 'override', outputs: ['vp8'], max_jobs: 1 },
    files: { [FILM]: randomBytes(4096), 'Second Film (2021).mkv': randomBytes(4096) },
  });
  const { downloads } = app.f.app;
  const { pipeline } = app.f.app.watch;
  // Encoding is not under test here: the one job stays taken, so copies wait in the queue.
  const busy = pipeline.conversionPolicy.acquire();
  t.after(() => busy());
  t.mock.method(pipeline.av1, 'selectEncoder', async () => 'software');
  t.mock.method(pipeline.mediaFacts, 'inspect', async () => ({
    frameGridInfo: { streams: [{ codec_type: 'video', width: 3840, height: 2160, r_frame_rate: '24/1' }], format: {} },
  }));
  const host = await app.person('host');
  const guest = await app.person('guest');
  const first = await app.mediaId(FILM);
  const second = await app.mediaId('Second Film (2021).mkv');
  // Tracks are read through the source; the fixture files are not real videos, so stub what it reports.
  t.mock.method(app.scope, 'source', async id => ({
    media: {
      id,
      duration: 10,
      sourceStart: 'uburoom-local://media/file/' + id,
      tracks: { audio: [{ id: 'a1', index: 1, channels: 2 }], subtitles: [] },
      selection: { audio: { id: 'a1' } },
      sourceHeight: 2160,
      sourceWidth: 3840,
    },
    detail: {},
  }));
  const ask = (person, media, quality) =>
    person.post('/api/downloads', { server: app.serverId, media, kind: 'converted', ...(quality ? { quality } : {}) });
  const mine = await ask(host, first);
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  assert.equal(mine.body.status, 'queued');
  assert.equal((await ask(host, first)).status, 201, 'asking again for the same copy is not another copy');
  const over = await ask(host, second);
  assert.equal(over.status, 429);
  assert.equal(over.body.limit, 'copies');

  // The guest shares the host's copy: same settings, one encode.
  const shared = await ask(guest, first);
  assert.equal(shared.status, 201);
  const copy = downloads.store.get(downloads.grants.grants.get(mine.body.id).copyId);
  assert.deepEqual(copy.holders.length, 2);
  // The host cancels: the copy stays for the guest, and the host may ask for another.
  assert.equal((await host.remove(`/api/downloads/${mine.body.id}`)).status, 200);
  assert.equal(downloads.store.get(copy.id), copy);
  assert.equal((await ask(host, second)).status, 201);
  // The guest cancels too: nobody waits, so the queued copy is removed.
  assert.equal((await guest.remove(`/api/downloads/${shared.body.id}`)).status, 200);
  assert.equal(downloads.store.get(copy.id), undefined);
});

test('prepared store: a restart starts an unfinished copy again as a new attempt', async t => {
  const os = require('node:os');
  const { PreparedStore } = require('../server/downloads/store');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const options = { directory, maxTotalBytes: 1024 * 1024, keepMs: 3600000 };
  const store = new PreparedStore(options);
  await store.open();
  const fields = {
    key: 'k',
    kind: 'converted',
    serverId: 's',
    sourceId: 'local',
    mediaId: 'm',
    library: 'films',
    title: 'T',
    name: 'T.mkv',
    settings: {},
  };
  const { copy } = await store.ensure(fields);
  await store.hold(copy, 'u1', 'first-grant');
  await store.hold(copy, 'legacy');
  await store.set(copy, { status: 'preparing' });
  fs.writeFileSync(store.file(copy), 'partial');
  const unheld = (await store.ensure({ ...fields, key: 'nobody' })).copy;
  await store.close();

  fs.mkdirSync(path.join(directory, 'subfolder'));
  fs.writeFileSync(path.join(directory, 'family.json'), 'keep');
  const reopened = new PreparedStore(options);
  const restart = await reopened.open();
  assert.equal(fs.readFileSync(path.join(directory, 'family.json'), 'utf8'), 'keep');
  assert.ok(fs.statSync(path.join(directory, 'subfolder')).isDirectory());
  assert.deepEqual(
    restart.map(item => item.id),
    [copy.id],
  );
  const again = reopened.get(copy.id);
  assert.equal(reopened.heldForRelease('u1', 'first-grant'), again, 'the hold can still be released after restart');
  assert.equal(reopened.heldForRelease('u2', 'first-grant'), undefined);
  assert.equal(reopened.heldForRelease('legacy', 'unknown', `W/"c-${again.id}-2"`), again);
  assert.equal(again.status, 'queued');
  assert.equal(again.attempt, 2, 'a new attempt, so its ETag differs from the bytes a client may hold');
  assert.equal(fs.existsSync(path.join(directory, `${copy.id}.1.mkv`)), false, 'the partial file is gone');
  assert.equal(reopened.get(unheld.id), undefined, 'an unfinished copy nobody holds is removed');
});

test('prepared store: an expired copy is not deleted while it is being downloaded', async t => {
  const os = require('node:os');
  const { PreparedStore } = require('../server/downloads/store');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let clock = 1000;
  const store = new PreparedStore({ directory, maxTotalBytes: 100, keepMs: 72 * 3600000, now: () => clock });
  await store.open();
  const base = {
    kind: 'converted',
    serverId: 's',
    sourceId: 'local',
    mediaId: 'm',
    library: '',
    title: 'T',
    name: 'T.mkv',
    settings: {},
  };
  const { copy } = await store.ensure({ ...base, key: 'a' });
  fs.writeFileSync(store.file(copy), Buffer.alloc(60));
  await store.set(copy, { status: 'ready', size: 60 });
  const reading = store.reading(copy);
  clock += 73 * 3600000;
  assert.deepEqual(await store.sweep(), [], 'kept while a download runs');
  // The budget cannot take its room either while it is read.
  const other = (await store.ensure({ ...base, key: 'b' })).copy;
  assert.equal(await store.reserve(other, 60), false);
  reading();
  clock += 73 * 3600000;
  assert.deepEqual(
    (await store.sweep()).map(item => item.id),
    [copy.id],
  );
  assert.equal(store.get(copy.id), undefined);
  assert.equal(await store.reserve(other, 60), true);
});

const until = async (check, what, ms = 20000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};

test('a source that must be fetched first (YouTube) is served from the store and verifies', tls, async t => {
  const original = randomBytes(700 * 1024);
  const app = await downloadApp(t, { files: { 'Fetched.mkv': original } });
  const own = app.scope.download.bind(app.scope);
  t.mock.method(app.scope, 'download', async id => ({ ...(await own(id)), fetch: true, name: 'video' }));
  const host = await app.person('host');
  const media = await app.mediaId('Fetched.mkv');
  const { Writable } = require('node:stream');
  const broken = t.mock.method(
    fs,
    'createWriteStream',
    () =>
      new Writable({
        write(chunk, encoding, done) {
          done(new Error('disk full'));
        },
      }),
  );
  const first = await host.post('/api/downloads', { server: app.serverId, media, kind: 'original' });
  await until(
    async () => (await host.get('/api/downloads/' + first.body.id)).body.status === 'failed',
    'failed disk write',
  );
  broken.mock.restore();
  const asked = await host.post('/api/downloads', { server: app.serverId, media, kind: 'original' });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const ready = await until(async () => {
    const now = (await host.get(`/api/downloads/${asked.body.id}`)).body;
    assert.notEqual(now.status, 'failed', now.reason);
    return now.status === 'ready' && now;
  }, 'the fetched copy');
  assert.equal(ready.size, original.length);
  assert.equal(ready.sha256, sha256(original));
  assert.equal(ready.name, 'video.mkv', 'named from the type the source answered with');
  const whole = await host.bytes(asked.body.file);
  assert.ok(whole.body.equals(original));
  assert.equal(whole.headers.etag, ready.etag);
  const tail = await host.bytes(asked.body.file, { Range: 'bytes=-100', 'If-Range': ready.etag });
  assert.equal(tail.status, 206);
  assert.ok(tail.body.equals(original.subarray(-100)));
});

test(
  'a prepared download can be released after expiry without touching another viewer or a newer hold',
  tls,
  async t => {
    let now = Date.now();
    const app = await downloadApp(t, {
      now: () => now,
      downloads: { max_copies_per_person: 1 },
      files: { [FILM]: randomBytes(4096), 'Other.mkv': randomBytes(4096) },
    });
    const own = app.scope.download.bind(app.scope);
    t.mock.method(app.scope, 'download', async id => ({ ...(await own(id)), fetch: true }));
    const host = await app.person('host');
    const guest = await app.person('guest');
    const first = await app.mediaId(FILM),
      second = await app.mediaId('Other.mkv');
    const ask = (person, media) => person.post('/api/downloads', { server: app.serverId, media, kind: 'original' });
    const { downloads } = app.f.app;
    const { body } = await ask(host, first);
    const route = '/api/downloads/' + body.id;
    await until(async () => (await host.get(route)).body.status === 'ready', 'prepared original');
    const saved = await host.bytes(body.file);
    // Re-requesting the same copy can reuse a live grant. A failed manifest write
    // must preserve that grant and leave no hold for a new requester.
    const unavailable = t.mock.method(downloads.store, 'save', async () => {
      throw new Error('disk full');
    });
    assert.equal((await ask(host, first)).status, 500);
    assert.equal((await ask(guest, first)).status, 500);
    unavailable.mock.restore();
    assert.equal((await host.get(route)).status, 200);
    assert.equal((await guest.get('/api/downloads')).body.copies.held, 0);
    now += 13 * 3600000;
    downloads.sweep();
    assert.equal((await host.get(route)).status, 404);
    assert.equal((await ask(host, second)).status, 429);
    const shared = await ask(guest, first);
    assert.equal((await guest.remove(route)).status, 404);
    const broken = t.mock.method(downloads.store, 'save', async () => {
      throw new Error('disk full');
    });
    assert.equal((await host.remove(route)).status, 500);
    broken.mock.restore();
    assert.equal((await host.remove(route)).status, 200);
    assert.deepEqual((await guest.bytes(shared.body.file)).body, saved.body);
    assert.equal((await guest.get('/api/downloads')).body.copies.held, 1);
    assert.equal((await host.get('/api/downloads')).body.copies.held, 0);

    // A delayed duplicate DELETE with the same ETag cannot drop a newly issued hold, even after grant loss.
    const next = await ask(host, first);
    downloads.grants.close();
    const headers = { 'X-CSRF-Token': host.me.csrf, 'X-Download-ETag': saved.headers.etag };
    assert.equal((await host.bytes(route, headers, { method: 'DELETE' })).status, 404);
    assert.equal((await ask(host, second)).status, 429);
    assert.equal((await host.remove('/api/downloads/' + next.body.id)).status, 200);
    const other = await ask(host, second);
    assert.equal(other.status, 201);
    await until(async () => (await host.get('/api/downloads/' + other.body.id)).body.status === 'ready', 'other copy');
  },
);

test('a failed encode is marked failed with its reason, frees its place, and starts again when asked', tls, async t => {
  const app = await downloadApp(t, {
    downloads: { max_copies_per_person: 1 },
    transcoding: { policy: 'override', outputs: ['vp8'] },
    files: { [FILM]: randomBytes(4096) },
  });
  const { pipeline } = app.f.app.watch;
  t.mock.method(app.scope, 'source', async id => ({
    media: {
      id,
      duration: 10,
      sourceStart: 'uburoom-local://media/file/' + id,
      tracks: { audio: [{ id: 'a1', index: 1, channels: 2 }], subtitles: [] },
      selection: { audio: { id: 'a1' } },
      sourceHeight: 2160,
    },
    detail: {},
  }));
  t.mock.method(pipeline.av1, 'selectEncoder', async () => 'software');
  const inspect = t.mock.method(pipeline.mediaFacts, 'inspect', async () => {
    throw new Error('This file could not be probed');
  });
  const host = await app.person('host');
  const media = await app.mediaId(FILM);
  const asked = await host.post('/api/downloads', { server: app.serverId, media, kind: 'converted' });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const failed = await until(async () => {
    const now = (await host.get(`/api/downloads/${asked.body.id}`)).body;
    return now.status === 'failed' && now;
  }, 'the encode to fail');
  assert.equal(failed.reason, 'This file could not be probed');
  assert.equal((await host.bytes(asked.body.file)).status, 410);
  const hostId = app.f.app.registry.identity('discord', app.f.provider.subjects.host).userId;
  assert.equal(app.f.app.downloads.store.heldBy(hostId).length, 0, 'a failed copy does not count against the limit');
  assert.equal(pipeline.conversionPolicy.jobs.size, 0, 'no job is left taken');
  // Asking again is a new attempt.
  inspect.mock.mockImplementation(async () => new Promise(() => {}));
  const again = await host.post('/api/downloads', { server: app.serverId, media, kind: 'converted' });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.attempt, 2);
  assert.notEqual(again.body.etag, failed.etag);
});

test('Server settings save download settings to config.yaml, and a removed source leaves the library list', async t => {
  const os = require('node:os');
  const YAML = require('yaml');
  const { createConfigEditor } = require('../server/config-editor');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-download-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'films'));
  fs.mkdirSync(path.join(dir, 'more'));
  const file = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    file,
    [
      'sources:',
      "  - { id: 'local', type: 'folders', libraries: [{ id: 'films', name: 'Films', paths: ['films'] }] }",
      "  - { id: 'other', type: 'folders', libraries: [{ id: 'more', name: 'More', paths: ['more'] }] }",
      'downloads:',
      '  enabled: false # Let admitted viewers download media.',
      '',
    ].join('\n'),
  );
  const editor = createConfigEditor(file);
  const initial = await editor.readEditable();
  assert.equal(initial.settings['downloads.libraries'], null, 'every library');
  assert.equal(initial.settings['downloads.directory'], '');
  const saved = await editor.save({
    revision: initial.revision,
    changes: {
      'downloads.enabled': true,
      'downloads.libraries': { local: ['films'], other: true },
      'downloads.max_upload_mbps': 40,
      'downloads.directory': 'prepared',
    },
  });
  const written = fs.readFileSync(file, 'utf8');
  assert.match(written, /enabled: true # Let admitted viewers download media\./, 'comments are kept');
  const parsed = YAML.parse(written);
  assert.deepEqual(parsed.downloads.libraries, { local: ['films'], other: true });
  assert.equal(parsed.downloads.directory, 'prepared');
  const reread = await editor.readEditable();
  assert.deepEqual(reread.settings['downloads.libraries'], { local: ['films'], other: true });
  assert.equal(reread.settings['downloads.directory'], 'prepared', 'as written, not resolved');

  // Removing a source takes its download choice with it; the file stays valid.
  const sources = await editor.readSources();
  await editor.saveSources({ revision: sources.revision, change: { action: 'remove', id: 'other' } });
  assert.deepEqual(YAML.parse(fs.readFileSync(file, 'utf8')).downloads.libraries, { local: ['films'] });

  // Back to every library: the setting is left out.
  const again = await editor.readEditable();
  await editor.save({ revision: again.revision, changes: { 'downloads.libraries': null } });
  assert.equal(YAML.parse(fs.readFileSync(file, 'utf8')).downloads.libraries, undefined);
  assert.notEqual(saved.revision, again.revision);
});

test('enabled transfer stores cannot overlap each other, a library or the data root', () => {
  const { normalizeConfig } = require('../server/config');
  for (const directory of ['data', 'incoming/cache', 'films/converted']) {
    assert.throws(
      () =>
        normalizeConfig({
          uploads: { enabled: true, directory: 'incoming' },
          downloads: { enabled: true, directory },
          sources: [{ id: 'local', type: 'folders', libraries: [{ id: 'films', name: 'Films', paths: ['films'] }] }],
        }),
      /must be separate/,
    );
  }
});

test('active provider caches need dedicated storage, including through junctions', t => {
  const { normalizeConfig } = require('../server/config');
  const os = require('node:os');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-paths-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'incoming'));
  fs.symlinkSync(
    path.join(base, 'incoming'),
    path.join(base, 'alias'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const check = (cache_directory, delivery = 'auto') =>
    normalizeConfig(
      {
        uploads: { enabled: true, directory: 'incoming' },
        downloads: { enabled: true, directory: 'prepared' },
        sources: [
          { id: 'yt', type: 'youtube', delivery, cache_directory },
          { id: 'local', type: 'folders', libraries: [{ id: 'films', name: 'Films', paths: ['media/films'] }] },
        ],
      },
      { base },
    );
  for (const dir of [
    'incoming',
    'alias/cache',
    'prepared/cache',
    'media',
    'data/diagnostics',
    'data/tools',
    'data/certs',
  ])
    assert.throws(() => check(dir), /must be separate/);
  assert.doesNotThrow(() => check('incoming', 'embed'));
  assert.doesNotThrow(() => check('data/youtube-cache', 'ytdlp'));
});

test('storage preview respects operator access, holds and active readers without deleting files', async t => {
  const { f, person } = await downloadApp(t);
  const host = await person();
  const endpoint = '/api/operator/storage';
  assert.equal((await host.get(endpoint)).status, 403);
  f.config.serverOperator = { identities: [{ provider: 'discord', subject: f.provider.subjects.host }] };
  const store = f.app.downloads.store;
  const { copy } = await store.ensure({ key: 'preview', kind: 'converted', name: 'film.mkv', settings: {} });
  fs.writeFileSync(store.file(copy), 'movie');
  await store.set(copy, { status: 'ready', size: 5 });
  const preview = async () => {
    const response = await host.get(endpoint);
    assert.equal(response.status, 200);
    return response.body.rows.find(row => row.name === 'Prepared downloads');
  };
  const release = store.reading(copy);
  assert.equal((await preview()).reclaimable, 0);
  release();
  assert.equal((await preview()).reclaimable, 5);
  await store.hold(copy, 'fixture');
  assert.equal((await preview()).items.length, 0);
  assert.equal(fs.readFileSync(store.file(copy), 'utf8'), 'movie');
});
