'use strict';
const { accessPolicy } = require('./helpers/access');
// Any number of sources (phase 2 of docs/media-sources-plan.md): every source is equal, media is
// routed by the server identity it is recorded under, and a source that is gone leaves its media
// unavailable rather than deleted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixture } = require('./helpers/account-app');
const { validateSources } = require('../server/sources');
const { MediaProviders } = require('../server/media-providers');

const tls = { skip: !fs.existsSync(path.join(__dirname, '../certs/server-cert.pem')) };
const JELLYFIN_SERVER = 'f'.repeat(32);

/** A Jellyfin server with one user and one film library. */
async function jellyfinFetch(input, options = {}) {
  const url = new URL(input);
  if (!/Token="fixture-jellyfin-key"/.test(new Headers(options.headers).get('authorization') || ''))
    return new Response('{}', { status: 401 });
  if (url.pathname === '/System/Info/Public')
    return Response.json({ Id: JELLYFIN_SERVER, ServerName: 'Fixture Jellyfin' });
  if (url.pathname === '/Users') return Response.json([{ Id: 'a'.repeat(32), Name: 'Viewer' }]);
  if (url.pathname === '/UserViews')
    return Response.json({ Items: [{ Id: 'c'.repeat(32), Name: 'Jellyfin Films', CollectionType: 'movies' }] });
  return Response.json({ Items: [], TotalRecordCount: 0 });
}

/**
 * Plex server A is the account fixture's own (`fixture-machine`). Plex server B answers at another
 * address with machine id `machine-b`; on plex.tv only Bob (102) can reach it, and Alice (101) only A.
 */
function twoPlexFetch(input, options, provider, { sameMachine = false } = {}) {
  const url = new URL(input),
    token = options.headers?.['X-Plex-Token'];
  if (url.hostname === 'plex-b.invalid' && url.pathname === '/')
    return Response.json({
      MediaContainer: { machineIdentifier: sameMachine ? 'fixture-machine' : 'machine-b', friendlyName: 'Cabin Plex' },
    });
  if (url.hostname === 'plex-b.invalid' && url.pathname === '/library/sections' && token === 'fixture-owner-b')
    return Response.json({ MediaContainer: { Directory: [{ key: '7', type: 'movie', title: 'Cabin Movies' }] } });
  if (url.hostname === 'clients.plex.tv' && url.pathname === '/api/v2/resources' && token === 'fixture-user-102')
    return Response.json([{ clientIdentifier: 'machine-b', provides: 'server', accessToken: 'fixture-server-102' }]);
  if (token === 'fixture-owner-b')
    return provider.fetch(input, { ...options, headers: { ...options.headers, 'X-Plex-Token': 'fixture-owner' } });
  return provider.fetch(input, options);
}

async function sources(t, list, { sameMachine = false, disk = {}, members } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['films', 'tv']) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, name + ' (2020).mp4'), '');
  }
  const all = {
    a: { id: 'living-room', type: 'plex', url: 'http://plex-fixture.invalid:32400', token: 'fixture-owner' },
    b: { id: 'cabin', type: 'plex', name: 'The Cabin', url: 'http://plex-b.invalid:32400', token: 'fixture-owner-b' },
    jf: {
      id: 'jf',
      type: 'jellyfin',
      url: 'http://jellyfin.invalid:8096',
      api_key: 'fixture-jellyfin-key',
      user: 'Viewer',
    },
    films: {
      id: 'films',
      type: 'folders',
      name: 'Film Folder',
      libraries: [{ id: 'films', name: 'Films', paths: ['films'] }],
    },
    tv: { id: 'tv', type: 'folders', libraries: [{ id: 'tv', name: 'TV', type: 'shows', paths: ['tv'] }] },
  };
  const f = await fixture(
    t,
    (input, options, provider) => twoPlexFetch(input, options, provider, { sameMachine }),
    {
      // Unless a test names them, every Plex source's members may come in.
      accessPolicy: accessPolicy({
        sourceMembers: members || list.filter(key => all[key].type === 'plex').map(key => all[key].id),
      }),
      ...disk,
      sources: validateSources(
        list.map(key => all[key]),
        { base: dir, platform: process.platform, dataDirectory: path.join(dir, 'data') },
      ),
    },
    { jellyfinFetch },
  );
  return f;
}

test(
  'two Plex servers, a Jellyfin server and two folder sources list together, each named and routed by identity',
  tls,
  async t => {
    const f = await sources(t, ['a', 'b', 'jf', 'films', 'tv']);
    const viewer = f.browser();
    await viewer.discord('guest');
    const userId = (await viewer.request('/api/watch/me')).body.account.id;
    const home = await viewer.request('/api/watch/library');
    assert.equal(home.status, 200);
    const cards = home.body.items.map(item => [item.title, item.sourceId, item.serverId, item.serverName || '']);
    assert.deepEqual(cards, [
      ['Fixture Movies', 'living-room', 'fixture-machine', 'Fixture Plex'],
      ['Cabin Movies', 'cabin', 'machine-b', 'The Cabin'],
      ['Jellyfin Films', 'jf', JELLYFIN_SERVER, 'Fixture Jellyfin'],
      ['Films', 'films', 'folders:films', 'Film Folder'],
      ['TV', 'tv', 'folders:tv', ''],
    ]);
    // Each server id reaches its own source, never another of the same type.
    const providers = f.app.watch.providers;
    for (const [serverId, id] of [
      ['fixture-machine', 'living-room'],
      ['machine-b', 'cabin'],
      [JELLYFIN_SERVER, 'jf'],
      ['folders:films', 'films'],
      ['folders:tv', 'tv'],
    ]) {
      const provider = await providers.select(serverId);
      assert.equal(provider.id, id);
      assert.equal(await f.app.hub.mediaFor({ userId }, serverId), await provider.scopeFor({ userId }));
    }
    await assert.rejects(providers.select(), { status: 400 });
    await assert.rejects(providers.select(''), { status: 400 });
    assert.notEqual(
      await providers.select('fixture-machine').then(p => p.root),
      await providers.select('machine-b').then(p => p.root),
    );
    // The page learns each source's id, name, type and availability, and nothing else.
    const config = (await viewer.request('/api/watch/config')).body;
    assert.deepEqual(
      config.sources.map(source => [source.id, source.type, source.available]),
      [
        ['living-room', 'plex', true],
        ['cabin', 'plex', true],
        ['jf', 'jellyfin', true],
        ['films', 'folders', true],
        ['tv', 'folders', true],
      ],
    );
    assert.equal(config.sources[1].name, 'The Cabin');
    const text = JSON.stringify(config) + JSON.stringify(home.body);
    for (const secret of ['fixture-owner', 'fixture-jellyfin-key', 'plex-b.invalid', 'jellyfin.invalid', os.tmpdir()])
      assert.equal(text.includes(secret), false, secret + ' never reaches a browser');
    // Each source pins its own server identity under its own id.
    assert.equal(f.app.registry.meta('source:living-room:identity'), 'fixture-machine');
    assert.equal(f.app.registry.meta('source:cabin:identity'), 'machine-b');
    assert.equal(f.app.registry.meta('source:jf:identity'), JELLYFIN_SERVER);
    assert.equal(f.app.registry.meta('plexMachineIdentifier'), undefined, 'no global Plex pin');
  },
);

test('a server id with no configured source is unavailable, not deleted, and comes back when its source returns', async () => {
  const cabin = {
    id: 'cabin',
    type: 'plex',
    kind: 'plex',
    root: { configured: true },
    identity: async () => 'machine-b',
  };
  const films = {
    id: 'films',
    type: 'folders',
    kind: 'local',
    root: { configured: true },
    identity: async () => 'folders:films',
  };
  const without = new MediaProviders([films]);
  assert.equal(await without.available('machine-b'), false);
  assert.equal(await without.recorded({ serverId: 'machine-b', mediaId: '1' }), false);
  await assert.rejects(without.select('machine-b'), error => error.unavailable === true && error.status === 409);
  assert.equal((await without.select('folders:films')).id, 'films', 'the other sources are unaffected');
  // Adding the same server back, under any source id, restores what was recorded under it.
  const back = new MediaProviders([films, { ...cabin, id: 'cabin-again' }]);
  assert.equal(await back.available('machine-b'), true);
  assert.equal((await back.select('machine-b')).id, 'cabin-again');
});

test('a removed source leaves its queue entries in place, unavailable, until it is configured again', tls, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-removed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const disk = { accountFile: path.join(dir, 'accounts.sqlite'), credentialKeyFile: path.join(dir, 'original.key') };
  const run = async list => {
    const f = await sources(t, list, { disk });
    const actor = { userId: f.app.registry.resolve('discord', f.provider.subjects.host, 'Host').id, name: 'Host' };
    return { f, actor };
  };
  // Record an entry under Plex server B in a durable room.
  let { f, actor } = await run(['a', 'b']);
  const roomId = await f.app.watch.roomState.create(actor, { keepEmpty: true });
  await f.app.watch.roomState.queue.add(roomId, actor.userId, {
    mediaId: '7',
    serverId: 'machine-b',
    type: 'movie',
    title: 'Cabin film',
    duration: 120,
  });
  await f.app.close();
  // Restarted without Cabin: the entry is still there, and its server is unavailable.
  ({ f } = await run(['a']));
  assert.deepEqual(
    f.app.watch.roomState.queue.pending(roomId).map(entry => [entry.mediaId, entry.serverId]),
    [['7', 'machine-b']],
    'removing a source deletes nothing',
  );
  await assert.rejects(f.app.watch.providers.select('machine-b'), { unavailable: true });
  await f.app.close();
  // Cabin back, under a new source id: the same server, so the same entry plays again.
  ({ f } = await run(['a', 'b']));
  assert.equal(f.app.watch.roomState.queue.pending(roomId)[0].serverId, 'machine-b');
  assert.equal((await f.app.watch.providers.select('machine-b')).id, 'cabin');
  await f.app.close();
});

test('two sources that report the same server are refused rather than guessed between', tls, async t => {
  const f = await sources(t, ['a', 'b'], { sameMachine: true });
  await assert.rejects(f.app.watch.providers.verify(), /living-room and cabin report the same server/);
  await assert.rejects(f.app.watch.providers.select('fixture-machine'), error => error.status === 503);
});

test('a member rule admits the members of the sources it names, and only those', tls, async t => {
  // Bob (102) can reach only Plex server B (cabin); Alice (101) only A (living-room).
  const both = await sources(t, ['a', 'b']);
  for (const persona of ['alice', 'bob']) {
    const browser = both.browser();
    assert.equal((await browser.plex(persona)).status, 302);
    assert.equal((await browser.request('/api/watch/me')).status, 200, persona + ' is a member of a named source');
  }
  const onlyA = await sources(t, ['a', 'b'], { members: ['living-room'] });
  const bob = onlyA.browser();
  assert.equal((await bob.plex('bob')).status, 302, 'signing in proves who Bob is');
  assert.equal(
    (await bob.request('/api/watch/me')).status,
    401,
    'membership of B does not admit through a rule naming A',
  );
  const alice = onlyA.browser();
  await alice.plex('alice');
  assert.equal((await alice.request('/api/watch/me')).status, 200);
  // Who gets in changes no media: Alice still sees Cabin's library, whose members the rule leaves out.
  assert.match(JSON.stringify((await alice.request('/api/watch/library')).body), /Cabin Movies/);
  // With no member rule naming a Plex source, Plex sign-in is not offered and admits nobody.
  const none = await sources(t, ['a', 'jf'], { members: [] });
  const visitor = none.browser();
  assert.equal((await visitor.plex('alice')).status, 302, 'linking a Plex account still works as identity');
  assert.equal((await visitor.request('/api/watch/admission')).body.identity, true);
  assert.equal((await visitor.request('/api/watch/me')).status, 401);
  assert.equal((await visitor.request('/api/watch/config')).body.plexSignIn, false);
  assert.equal((await both.browser().request('/api/watch/config')).body.plexSignIn, true);
});

test(
  'multi-source availability and ending-screen metadata qualify by source + mediaId when raw IDs collide',
  tls,
  async t => {
    const { randomUUID } = require('node:crypto');
    const f = await sources(t, ['a', 'b']);
    const watch = f.app.watch;
    const host = f.app.registry.resolve('discord', f.provider.subjects.host, 'Host');
    const actor = { userId: host.id, name: 'Host' };
    const serverA = 'fixture-machine';
    const serverB = 'machine-b';
    const roomId = await watch.roomState.create(actor, {
      name: 'Collision Room',
      visibility: 'public',
      keepEmpty: true,
    });
    const room = watch.rooms.get(roomId);
    const record = { id: roomId };
    const viewerId = randomUUID();
    await watch.join(room, actor, viewerId);

    let availA = true;
    let availB = false;
    const makeScope = (serverId, getAvail, detailsObj) => ({
      principal: 'owner:' + serverId,
      availability: async ids => new Map(ids.map(id => [id, getAvail()])),
      allows: async () => true,
      details: async () => detailsObj,
      prepare: async () => ({
        id: '42',
        title: serverId === serverA ? 'Film A' : 'Film B',
        duration: 60,
        kind: 'movie',
        format: 'file',
        roomServerId: serverId,
        resources: new Map(),
        provider: { id: serverId },
      }),
      stop: async () => {},
    });
    const scopeA = makeScope(serverA, () => availA, {
      summary: 'Summary from A',
      subtitle: 'Subtitle A',
      hasLandscape: true,
      hasPoster: false,
    });
    const scopeB = makeScope(serverB, () => availB, {
      summary: 'Summary from B',
      subtitle: 'Subtitle B',
      hasLandscape: false,
      hasPoster: true,
    });
    const origMediaFor = watch.hub.mediaFor;
    const origCatalogScope = watch.catalogScope;
    t.after(() => {
      watch.hub.mediaFor = origMediaFor;
      watch.catalogScope = origCatalogScope;
    });
    watch.hub.mediaFor = async (_actor, serverId) => (serverId === serverB ? scopeB : scopeA);
    watch.catalogScope = async (_actor, serverId) => (serverId === serverB ? scopeB : scopeA);

    // Queue item from B has raw mediaId '42'; current room.media from A also has raw mediaId '42'.
    await watch.roomState.queue.add(record.id, host.id, {
      serverId: serverB,
      mediaId: '42',
      type: 'movie',
      title: 'Film B',
      duration: 60,
    });
    room.media = {
      id: '42',
      title: 'Film A',
      duration: 60,
      kind: 'movie',
      format: 'file',
      roomServerId: serverA,
      provider: scopeA,
      resources: new Map(),
    };
    room.mediaVersion = randomUUID();
    const viewer = room.viewers.get(viewerId);
    viewer.delivery = { mode: 'local' };

    // Case 1: A is available, B is unavailable -> current item (A) stays available, only B is listed unavailable
    // once the background queue availability probe finishes.
    await watch.prepareViewer(room, actor, viewerId);
    assert.notEqual(viewer.media?.unavailable, true, 'available source A current item is not marked unavailable by B');
    assert.equal(viewer.unavailableMedia.length, 0, 'current-item unavailability stays empty when A is available');
    for (let i = 0; i < 40 && watch.view(room, actor, viewerId).unavailableMedia.length === 0; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const case1Unavailable = watch.view(room, actor, viewerId).unavailableMedia;
    assert.equal(case1Unavailable.length, 1);
    assert.equal(case1Unavailable[0].serverId, serverB);
    assert.equal(case1Unavailable[0].title, 'Film B');

    // Case 2: Flip availability (A unavailable, B available) -> current item (A) MUST be detected as unavailable
    // even though the queue already has a different-source entry with raw mediaId '42'.
    availA = false;
    availB = true;
    await watch.prepareViewer(room, actor, viewerId);
    assert.equal(viewer.media?.unavailable, true, 'unavailable source A current item is detected despite B in queue');
    assert.equal(viewer.unavailableMedia.length, 1);
    assert.equal(viewer.unavailableMedia[0].serverId, serverA);
    assert.equal(viewer.unavailableMedia[0].title, 'Film A');

    // Case 3: Ending-screen metadata with completed item from A ('42') and next item from B ('42').
    // Complete A into history while B ('42') remains pending next.
    await watch.roomState.queue.playNow(record.id, host.id, {
      serverId: serverA,
      mediaId: '42',
      type: 'movie',
      title: 'Film A',
      duration: 60,
    });
    await watch.roomState.queue.completeCurrent(record.id);
    room.media = undefined;
    room.endingMeta = undefined;
    await watch.refreshEndingMeta(room);
    const view = watch.view(room, actor, viewerId);
    assert.equal(view.ending?.completed?.serverId, serverA);
    assert.equal(view.ending?.next?.serverId, serverB);
    assert.equal(view.ending?.next?.summary, 'Summary from B', 'ending next summary comes from B, not A');
    assert.equal(view.ending?.next?.subtitle, 'Subtitle B', 'ending next subtitle comes from B, not A');
    assert.equal(view.ending?.next?.hasLandscape, false);
    assert.equal(view.ending?.next?.hasPoster, true);
  },
);

test('MediaProviders routes warmed sources without waiting on cold or failing sources, detects identity changes, and invalidates newly discovered duplicates', async () => {
  const { MediaProviders } = require('../server/media-providers');
  const gateB = Promise.withResolvers();
  let bCalls = 0;
  let bMode = 'hold';
  let aId = 'server-a';
  const sourceA = {
    id: 'a',
    label: 'Source A',
    root: { configured: true },
    async identity() {
      if (aId === 'changed')
        throw Object.assign(new Error('The configured Plex server identity changed'), {
          status: 503,
          identityChanged: true,
        });
      return aId;
    },
    scopeFor: async () => ({ principal: 'a' }),
  };
  const sourceB = {
    id: 'b',
    label: 'Source B',
    root: { configured: true },
    async identity() {
      bCalls++;
      if (bMode === 'hold') return gateB.promise;
      if (bMode === 'fail') throw Object.assign(new Error('B offline'), { status: 503 });
      if (bMode === 'duplicate') return 'server-a';
      return 'server-b';
    },
    scopeFor: async () => ({ principal: 'b' }),
  };
  const providers = new MediaProviders([sourceA, sourceB]);

  // Cold A resolves without waiting on held B.
  assert.equal(await providers.select('server-a'), sourceA);
  // Warmed A resolves without invoking B again.
  const callsAfterWarm = bCalls;
  assert.equal(await providers.select('server-a'), sourceA);
  assert.equal(bCalls, callsAfterWarm, 'warmed A does not re-probe cold/pending B');

  // Release B into failure, verify B fails while A keeps working, then recover B.
  gateB.reject(Object.assign(new Error('B offline'), { status: 503 }));
  await new Promise(resolve => setImmediate(resolve));
  bMode = 'fail';
  providers.identities.get(sourceB).retryAt = 0;
  await assert.rejects(providers.select('server-b'), { status: 503 });
  assert.equal(await providers.select('server-a'), sourceA);
  bMode = 'ok';
  providers.identities.get(sourceB).retryAt = 0;
  assert.equal(await providers.select('server-b'), sourceB);

  // Newly discovered duplicate invalidates previously usable mapping for server-a.
  bMode = 'duplicate';
  providers.identities.get(sourceB).retryAt = 0;
  await assert.rejects(providers.verify(), { status: 503 });
  await assert.rejects(providers.select('server-a'), { status: 503 });

  // Verified replacement clears conflict; identity change invalidates source A.
  bMode = 'ok';
  providers.identities.get(sourceB).retryAt = 0;
  assert.equal(await providers.select('server-a'), sourceA);
  aId = 'changed';
  providers.identities.get(sourceA).retryAt = 0;
  await assert.rejects(providers.select('server-a'), { status: 503, identityChanged: true });
});

test(
  'current playback preparation, rejoin, grant checks, and seeks do not wait on stalled queue availability and fence late results',
  tls,
  async t => {
    const { randomUUID } = require('node:crypto');
    const f = await sources(t, ['a', 'b']);
    const watch = f.app.watch;
    const host = f.app.registry.resolve('discord', f.provider.subjects.host, 'Host');
    const actor = { userId: host.id, name: 'Host' };
    const serverA = 'fixture-machine';
    const serverB = 'machine-b';
    const roomId = await watch.roomState.create(actor, {
      name: 'Isolated Queue',
      visibility: 'public',
      keepEmpty: true,
    });
    const room = watch.rooms.get(roomId);
    const viewerId = randomUUID();
    await watch.join(room, actor, viewerId);

    let allowA = true;
    let availA = true;
    const probeBStarted = Promise.withResolvers();
    const probeBRelease = Promise.withResolvers();
    const scopeA = {
      principal: 'owner:' + serverA,
      allows: async () => allowA,
      availability: async ids => new Map(ids.map(id => [id, availA])),
      prepare: async () => ({
        id: '42',
        title: 'Film A',
        duration: 120,
        kind: 'movie',
        format: 'file',
        roomServerId: serverA,
        principal: 'owner:' + serverA,
        resources: new Map(),
        provider: { id: serverA },
      }),
      stop: async () => {},
    };
    const scopeB = {
      principal: 'owner:' + serverB,
      allows: async () => true,
      availability: async ids => {
        probeBStarted.resolve();
        await probeBRelease.promise;
        return new Map(ids.map(id => [id, false]));
      },
      stop: async () => {},
    };
    const origMediaFor = watch.hub.mediaFor;
    t.after(() => {
      watch.hub.mediaFor = origMediaFor;
    });
    watch.hub.mediaFor = async (_actor, serverId) => (serverId === serverB ? scopeB : scopeA);

    await watch.roomState.queue.add(roomId, host.id, {
      serverId: serverB,
      mediaId: '42',
      type: 'movie',
      title: 'Film B',
      duration: 120,
    });
    room.media = {
      id: '42',
      title: 'Film A',
      duration: 120,
      kind: 'movie',
      format: 'file',
      roomServerId: serverA,
      provider: scopeA,
      resources: new Map(),
    };
    room.mediaVersion = randomUUID();
    room.state.duration = 120;
    const viewer = room.viewers.get(viewerId);
    viewer.media = await scopeA.prepare();
    viewer.mediaVersion = room.mediaVersion;

    // Prepare and rejoin finish immediately while B's queue probe is held.
    const prepared = await watch.prepareViewer(room, actor, viewerId);
    assert.equal(prepared, viewer.media);
    await probeBStarted.promise;
    assert.equal(await watch.canView(room, actor), true, 'current grant check stays fast while B queue probe is held');
    await watch.join(room, actor, viewerId);
    const seeked = await f.app.hub.dispatch(actor, { roomId, action: 'media.seek.absolute', args: { seconds: 30 } });
    assert.equal(seeked.status, 'applied', 'seek on A completes while B queue probe is held');

    // Mutate queue revision before releasing B -> late B result must be fenced and never publish stale annotation.
    await watch.roomState.queue.clear(roomId, host.id);
    probeBRelease.resolve();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(
      watch.view(room, actor, viewerId).unavailableMedia,
      [],
      'stale B probe result is fenced after queue change',
    );

    // Actual denial of A stays authoritative.
    allowA = false;
    assert.equal(await watch.canView(room, actor), false, 'real denial on A remains authoritative');
  },
);

test(
  'integrated source isolation: two sources sharing item 42 keep A bytes, seek, rejoin, peer readiness, and separate personal history while B stalls and recovers',
  tls,
  async t => {
    const { randomUUID } = require('node:crypto');
    const bytesA = Buffer.from('SOURCE-A-ITEM-42-PAYLOAD-BYTES');
    const bytesB = Buffer.from('SOURCE-B-ITEM-42-DIFFERENT-PAYLOAD');
    let bIdentityGate;
    let bQueueGate;
    const f = await fixture(
      t,
      async (input, options, provider) => {
        const url = new URL(input);
        if (url.hostname === 'plex-b.invalid') {
          if (url.pathname === '/') {
            if (bIdentityGate) await bIdentityGate.promise;
            return Response.json({ MediaContainer: { machineIdentifier: 'machine-b', friendlyName: 'Cabin Plex' } });
          }
          if (url.pathname === '/library/metadata/42') {
            if (bQueueGate) await bQueueGate.promise;
            return Response.json({
              MediaContainer: {
                Metadata: [
                  {
                    ratingKey: '42',
                    type: 'movie',
                    title: 'Source B Item 42',
                    duration: 120000,
                    Media: [
                      {
                        videoCodec: 'h264',
                        audioCodec: 'aac',
                        container: 'mp4',
                        bitrate: 2000,
                        width: 1280,
                        height: 720,
                        Part: [
                          {
                            id: 42,
                            key: '/library/parts/42/file',
                            Stream: [
                              { id: 1, streamType: 1, codec: 'h264' },
                              { id: 2, streamType: 2, codec: 'aac', selected: true },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            });
          }
          if (url.pathname === '/library/parts/42/file') {
            return new Response(bytesB, {
              status: 200,
              headers: {
                'Content-Type': 'video/mp4',
                'Content-Length': String(bytesB.length),
                'Accept-Ranges': 'bytes',
              },
            });
          }
        }
        if (url.hostname === 'plex-fixture.invalid') {
          if (url.pathname === '/library/metadata/42') {
            return Response.json({
              MediaContainer: {
                Metadata: [
                  {
                    ratingKey: '42',
                    type: 'movie',
                    title: 'Source A Item 42',
                    duration: 120000,
                    Media: [
                      {
                        videoCodec: 'h264',
                        audioCodec: 'aac',
                        container: 'mp4',
                        bitrate: 2000,
                        width: 1280,
                        height: 720,
                        Part: [
                          {
                            id: 42,
                            key: '/library/parts/42/file',
                            Stream: [
                              { id: 1, streamType: 1, codec: 'h264' },
                              { id: 2, streamType: 2, codec: 'aac', selected: true },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            });
          }
          if (url.pathname === '/library/parts/42/file') {
            return new Response(bytesA, {
              status: 200,
              headers: {
                'Content-Type': 'video/mp4',
                'Content-Length': String(bytesA.length),
                'Accept-Ranges': 'bytes',
              },
            });
          }
        }
        return twoPlexFetch(input, options, provider);
      },
      {
        accessPolicy: accessPolicy({ sourceMembers: ['living-room', 'cabin'] }),
        sources: validateSources([
          { id: 'living-room', type: 'plex', url: 'http://plex-fixture.invalid:32400', token: 'fixture-owner' },
          {
            id: 'cabin',
            type: 'plex',
            name: 'The Cabin',
            url: 'http://plex-b.invalid:32400',
            token: 'fixture-owner-b',
          },
        ]),
      },
    );
    const hostBrowser = f.browser();
    const guestBrowser = f.browser();
    await hostBrowser.discord('host');
    await guestBrowser.discord('guest');
    const hostUserId = (await hostBrowser.request('/api/watch/me')).body.account.id;
    const hostActor = { userId: hostUserId, name: 'Host' };
    const guestUserId = (await guestBrowser.request('/api/watch/me')).body.account.id;
    const guestActor = { userId: guestUserId, name: 'Guest' };

    const cert = fs.readFileSync(path.join(__dirname, '../certs/server-cert.pem'));
    const { WebSocket } = require('ws');
    const { WatchTransport } = require('../web/watch-transport');
    const openSocket = async browser => {
      const me = (await browser.request('/api/watch/me')).body;
      const cookie = [...browser.jar].map(([k, v]) => `${k}=${v}`).join('; ');
      class Client extends WebSocket {
        constructor(url) {
          super(url, { ca: cert, origin: f.config.publicUrl, headers: { Cookie: cookie } });
        }
      }
      const sock = new WatchTransport({
        url: f.config.publicUrl.replace('https:', 'wss:') + '/watch-socket',
        identity: () => ({ csrf: me.csrf }),
        WebSocket: Client,
      });
      await sock.connect();
      t.after(() => sock.close());
      return sock;
    };
    const hostSock = await openSocket(hostBrowser);
    const guestSock = await openSocket(guestBrowser);

    // Warm A, then stall B's identity and queue availability independently.
    const serverA = await f.app.watch.providers.list[0].identity();
    assert.equal(serverA, 'fixture-machine');
    const created = await hostSock.call('rooms.create', { args: { name: 'Integrated A/B', visibility: 'public' } });
    const roomId = created.room?.id ?? created.id;
    const hostViewerId = randomUUID();
    const guestViewerId = randomUUID();
    await hostSock.join(roomId, hostViewerId, { quality: 'direct' });
    await guestSock.join(roomId, guestViewerId, { quality: 'direct' });

    bIdentityGate = Promise.withResolvers();
    bQueueGate = Promise.withResolvers();
    // Expire B's identity cache so B's identity is stalled independently while A is warmed.
    f.app.watch.providers.identities.delete(f.app.watch.providers.list[1]);

    // Load A/42 and enqueue B/42 directly into the queue.
    const room = f.app.watch.rooms.get(roomId);
    const loadedA = await hostSock.command(roomId, {
      viewerId: hostViewerId,
      epoch: room.epoch,
      expiresAt: Date.now() + 2500,
      command: { action: 'media.load', args: { serverId: serverA, mediaId: '42', quality: 'direct' } },
    });
    assert.equal(loadedA.status, 'applied');
    await f.app.watch.roomState.queue.add(roomId, hostUserId, {
      serverId: 'machine-b',
      mediaId: '42',
      type: 'movie',
      title: 'Source B Item 42',
      duration: 120,
    });

    // Both viewers get A's real bytes, seek on A, same-tab rejoin on A, and fresh readiness while B is stalled.
    const rejoinedHost = await hostSock.join(roomId, hostViewerId, { quality: 'direct' });
    const guestView = await guestSock.join(roomId, guestViewerId, { quality: 'direct' });
    const hostRes = await hostBrowser.request(rejoinedHost.viewer.state.mediaUrl);
    assert.equal(hostRes.status, 200);
    assert.equal(hostRes.body, bytesA.toString('utf8'), 'host receives source A bytes');
    const guestRes = await guestBrowser.request(guestView.viewer.state.mediaUrl);
    assert.equal(guestRes.status, 200);
    assert.equal(guestRes.body, bytesA.toString('utf8'), 'peer receives source A bytes');

    const seeked = await hostSock.command(roomId, {
      viewerId: hostViewerId,
      epoch: room.epoch,
      expiresAt: Date.now() + 2500,
      command: { action: 'media.seek.absolute', args: { seconds: 15 } },
    });
    assert.equal(seeked.status, 'applied');
    const readyState = f.app.watch.view(room, hostActor, hostViewerId);
    await hostSock.reportReady(roomId, hostViewerId, {
      mediaVersion: readyState.mediaVersion,
      ready: true,
      readinessVersion: readyState.readinessVersion,
    });
    await guestSock.reportReady(roomId, guestViewerId, {
      mediaVersion: readyState.mediaVersion,
      ready: true,
      readinessVersion: readyState.readinessVersion,
    });

    // Record 1 credited second on A/42 for host.
    const hostViewer = room.viewers.get(hostViewerId);
    const nowA = Date.now();
    for (let seq = 1; seq <= 2; seq++) {
      await hostSock.observe(roomId, hostViewerId, {
        sequence: seq,
        mediaVersion: room.mediaVersion,
        streamVersion: hostViewer.streamVersion,
        observationEpoch: hostViewer.observationEpoch,
        sampleAt: seq * 1000,
        observedAt: nowA - (3 - seq) * 1000,
        position: 15 + seq,
        state: 'playing',
        rate: 1,
        frames: 30 * seq,
        discontinuity: 0,
      });
    }

    // Recover B, play B/42, verify B bytes and record 1 credited second on B/42.
    bIdentityGate.resolve();
    bQueueGate.resolve();
    bIdentityGate = undefined;
    bQueueGate = undefined;
    const loadedB = await hostSock.command(roomId, {
      viewerId: hostViewerId,
      epoch: room.epoch,
      expiresAt: Date.now() + 2500,
      command: { action: 'media.load', args: { serverId: 'machine-b', mediaId: '42', quality: 'direct' } },
    });
    assert.equal(loadedB.status, 'applied');
    const hostB = await hostSock.join(roomId, hostViewerId, { quality: 'direct' });
    const hostBRes = await hostBrowser.request(hostB.viewer.state.mediaUrl);
    assert.equal(hostBRes.status, 200);
    assert.equal(hostBRes.body, bytesB.toString('utf8'), 'host receives source B bytes');

    const hostViewerB = room.viewers.get(hostViewerId);
    const nowB = Date.now();
    for (let seq = 1; seq <= 2; seq++) {
      await hostSock.observe(roomId, hostViewerId, {
        sequence: seq,
        mediaVersion: room.mediaVersion,
        streamVersion: hostViewerB.streamVersion,
        observationEpoch: hostViewerB.observationEpoch,
        sampleAt: seq * 1000,
        observedAt: nowB - (3 - seq) * 1000,
        position: seq,
        state: 'playing',
        rate: 1,
        frames: 30 * seq,
        discontinuity: 0,
      });
    }
    assert.equal(f.app.watch.canSee(room, guestActor, room.viewers.get(guestViewerId)), true);
    await hostSock.leave(roomId, hostViewerId);
    await guestSock.leave(roomId, guestViewerId);

    // Inspect personal history totals: A/42 and B/42 remain completely separate.
    const history = await f.app.watch.tracking.history(hostUserId);
    const totals = history.totals
      .filter(row => row.mediaId === '42')
      .sort((a, b) => a.serverId.localeCompare(b.serverId));
    assert.deepEqual(totals, [
      { serverId: 'fixture-machine', mediaId: '42', watchedSeconds: 1, sourceSeconds: 1 },
      { serverId: 'machine-b', mediaId: '42', watchedSeconds: 1, sourceSeconds: 1 },
    ]);
  },
);
