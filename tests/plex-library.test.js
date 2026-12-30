'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Plex } = require('../server/sources/plex/plex');
const { watchHttp } = require('../server/watch-http');
const { MediaProviders } = require('../server/media-providers');
const movie = (id, more = {}) => ({
  ratingKey: String(id),
  type: 'movie',
  title: 'Movie ' + id,
  year: 2020,
  duration: 6000000,
  thumb: `/library/metadata/${id}/thumb/123`,
  ...more,
});
const json = data => new Response(JSON.stringify({ MediaContainer: data }));
function fixture(handler, files) {
  return new Plex({ url: 'http://127.0.0.1:32400', token: 'fixture-private-token' }, (url, options) => {
    if (files && url.searchParams.get('checkFiles') === '1') {
      const ids = url.pathname.split('/').pop().split(',');
      return json({ Metadata: files.filter(item => ids.includes(item.ratingKey)) });
    }
    return handler(url, options);
  });
}

// The registry a route fixture needs: its one catalog, recorded under a fixed server id.
const providersOf = plex =>
  new MediaProviders([{ kind: 'plex', root: plex, identity: async () => 'fixture-plex', scopeFor: async () => plex }]);

// Library routes only touch room presence and saved progress; these tests have none.
const roomStateStub = {
  people: { enter() {} },
  claimHosts: async () => {},
  store: { get: () => undefined, db: { prepare: () => ({ all: () => [] }) } },
  mystery: { hiddenFor: () => false },
};

test('library pagination and native search/sort/filter queries cover titles beyond the former 200-item cutoff', async t => {
  const rows = Array.from({ length: 250 }, (_, i) => movie(i + 1)),
    requests = [];
  const plex = fixture(async (url, options) => {
    requests.push(url);
    assert.equal(options.headers['X-Plex-Token'], 'fixture-private-token');
    assert.equal(String(url).includes('fixture-private-token'), false);
    const filtered = rows.filter(
      x => !url.searchParams.get('title') || x.title.includes(url.searchParams.get('title')),
    );
    const start = Number(url.searchParams.get('X-Plex-Container-Start')),
      size = Math.min(Number(url.searchParams.get('X-Plex-Container-Size')), 120);
    return json({ totalSize: filtered.length, Metadata: filtered.slice(start, start + size) });
  }, rows);
  t.after(() => plex.close());
  const first = await plex.browse({ section: '1', sort: 'year', order: 'desc', genre: '5', year: '2020' });
  assert.equal(first.items.length, 48);
  assert.equal(first.total, 250);
  assert.equal(first.nextOffset, 48);
  assert.equal(requests[0].searchParams.get('sort'), 'year:desc');
  assert.equal(requests[0].searchParams.get('genre'), '5');
  assert.equal(requests[0].searchParams.get('year'), '2020');
  const last = await plex.browse({ section: '1', offset: 240 });
  assert.equal(last.items[0].id, '241');
  assert.equal(last.nextOffset, null);
  const found = await plex.browse({ section: '1', q: 'Movie 250' });
  assert.equal(found.items[0].id, '250');
  assert.equal(found.total, 1);
  const before = requests.length;
  await Promise.all([plex.browse({ section: '1', q: 'Movie 250' }), plex.browse({ section: '1', q: 'Movie 250' })]);
  assert.equal(requests.length, before, 'short-lived catalog cache coalesces repeated queries');
  for (const query of [
    { section: '../secret' },
    { parent: 'https://evil.test' },
    { section: '1', sort: 'unsafe' },
    { section: '1', offset: '-1' },
    { section: '1', q: 'x'.repeat(201) },
  ])
    await assert.rejects(plex.browse(query));
});

test('collection order is retained; filtering reads all child pages instead of filtering a partial collection', async t => {
  const rows = Array.from({ length: 245 }, (_, i) => movie(245 - i)),
    starts = [];
  rows[rows.length - 1].title = 'Needle beyond the first two hundred';
  rows[0].Genre = [
    { id: 2, tag: 'Drama' },
    { id: 3, tag: 'Thriller' },
  ];
  const plex = fixture(async url => {
    if (url.pathname.endsWith('/genre')) return json({ Directory: [{ key: '5', title: 'Action' }] });
    if (url.pathname.endsWith('/year')) return json({ Directory: [] });
    if (url.pathname.startsWith('/library/metadata/'))
      return json({
        Metadata: [
          movie(245, {
            Genre: [
              { id: 2, tag: 'Drama' },
              { id: 3, tag: 'Thriller' },
              { id: 5, tag: 'Action' },
            ],
          }),
        ],
      });
    assert.equal(url.pathname, '/library/collections/9/children');
    const start = Number(url.searchParams.get('X-Plex-Container-Start')),
      size = Math.min(Number(url.searchParams.get('X-Plex-Container-Size')), 120);
    starts.push(start);
    return json({ totalSize: rows.length, Metadata: rows.slice(start, start + size) });
  }, rows);
  t.after(() => plex.close());
  const ordered = await plex.browse({ section: '1', collection: '9', sort: 'default' });
  assert.equal(ordered.items[0].id, '245');
  const found = await plex.browse({ section: '1', collection: '9', q: 'Needle', sort: 'default' });
  assert.ok(found.items.some(x => x.id === '1'));
  assert.deepEqual(starts, [0, 0, 120, 240]);
  const ascending = await plex.browse({ section: '1', collection: '9', sort: 'title' });
  assert.equal(ascending.items[0].id, '2');
  const genreFiltered = await plex.browse({ section: '1', collection: '9', genre: '5', sort: 'default' });
  assert.equal(genreFiltered.total, 1);
  assert.equal(genreFiltered.items[0].id, '245');
});

test('random sort uses one full-library shuffle across pages and a new seed produces a new order', async t => {
  const rows = Array.from({ length: 620 }, (_, i) => movie(i + 1));
  let requests = 0;
  const plex = fixture(async url => {
    requests++;
    const start = Number(url.searchParams.get('X-Plex-Container-Start')),
      size = Number(url.searchParams.get('X-Plex-Container-Size'));
    return json({ totalSize: rows.length, Metadata: rows.slice(start, start + size) });
  }, rows);
  t.after(() => plex.close());
  const seed = 'a'.repeat(32),
    first = await plex.browse({ section: '1', sort: 'random', seed }),
    next = await plex.browse({ section: '1', sort: 'random', seed, offset: 48 });
  assert.equal(first.total, 620);
  assert.equal(requests, 2, 'matching catalog fetched once, in bounded batches');
  assert.equal(new Set([...first.items, ...next.items].map(x => x.id)).size, 96);
  assert.ok(first.items.some(x => Number(x.id) > 200));
  assert.deepEqual(
    (await plex.browse({ section: '1', sort: 'random', seed })).items.map(x => x.id),
    first.items.map(x => x.id),
  );
  assert.notDeepEqual(
    (await plex.browse({ section: '1', sort: 'random', seed: 'b'.repeat(32) })).items.map(x => x.id),
    first.items.map(x => x.id),
  );
  await assert.rejects(plex.browse({ section: '1', sort: 'random', seed: 'unsafe' }));
});

test('editions, people and ratings are sanitized; private artwork paths never leave the server', async t => {
  let imageRequests = 0;
  const artworkRequests = [];
  const plex = fixture(async url => {
    if (url.pathname === '/photo/:/transcode') {
      imageRequests++;
      artworkRequests.push([
        url.searchParams.get('url'),
        url.searchParams.get('width'),
        url.searchParams.get('height'),
        url.searchParams.get('format'),
      ]);
      return new Response(Buffer.from('fixture image'), { headers: { 'Content-Type': 'image/jpeg' } });
    }
    return json({
      Metadata: [
        movie(2, {
          editionTitle: 'The Final Cut',
          librarySectionID: 1,
          art: '/library/metadata/2/art/99',
          Image: [
            { type: 'coverPoster', url: '/library/metadata/2/thumb/1' },
            { type: 'clearLogo', url: '/library/metadata/2/clearLogo/5' },
          ],
          summary: 'Synopsis',
          Director: [{ tag: 'Director' }],
          Role: [{ tag: 'Actor' }],
          rating: 8.4,
          ratingImage: 'imdb://image.rating',
          Media: [{ videoResolution: '1080', videoCodec: 'h264', Part: [{ key: '/library/parts/2/0/file.mp4' }] }],
        }),
      ],
    });
  });
  t.after(() => plex.close());
  const detail = await plex.details('2');
  assert.equal(detail.edition, 'The Final Cut');
  assert.equal(detail.section, '1', 'details name their library, so Media can show it as current');
  assert.deepEqual(detail.cast, ['Actor']);
  assert.equal(detail.ratings[0].source, 'IMDb');
  assert.equal(detail.hasPoster, true);
  assert.equal(detail.hasBackdrop, true);
  assert.equal(detail.hasLogo, true);
  assert.equal(JSON.stringify(detail).includes('/library/metadata'), false);
  assert.equal(JSON.stringify(detail).includes('fixture-private-token'), false);
  assert.match((await plex.prepare('2', 'direct')).subtitle, /The Final Cut/);
  await plex.artwork('2');
  await plex.artwork('2');
  assert.equal(imageRequests, 1);
  await plex.artwork('2', 'backdrop');
  await plex.artwork('2', 'logo');
  assert.deepEqual(artworkRequests.slice(1), [
    ['/library/metadata/2/art/99', '1280', '720', null],
    ['/library/metadata/2/clearLogo/5', '720', '280', 'png'],
  ]);
  const [unsafe, episodeLogo] = plex.items([
    movie(3, {
      thumb: 'https://evil.test/private.jpg',
      art: 'https://evil.test/private.jpg',
      Image: [{ type: 'clearLogo', url: 'https://evil.test/logo.png' }],
    }),
    movie(10, { type: 'episode', Image: [{ type: 'clearLogo', url: '/library/metadata/10/clearLogo/5' }] }),
  ]);
  assert.equal(unsafe.hasPoster, false);
  assert.equal(unsafe.hasBackdrop, false);
  assert.equal(unsafe.hasLogo, false);
  assert.equal(episodeLogo.hasLogo, false, 'an episode uses no show logo');
  for (const kind of ['unsafe', 'constructor', '__proto__', 'art'])
    await assert.rejects(plex.artwork('2', kind), /Invalid artwork/);
  await assert.rejects(plex.artwork('10', 'logo'), /Artwork unavailable/);
  const progressItems = plex.items([
    movie(10, { duration: 6000000, viewOffset: 125000 }),
    movie(11, { duration: 6000000, viewOffset: 5000 }),
    movie(12, { duration: 6000000, viewOffset: 5800000 }),
    movie(13, { duration: 6000000 }),
  ]);
  assert.equal(progressItems[0].viewOffset, 125);
  assert.equal(progressItems[1].viewOffset, undefined);
  assert.equal(progressItems[2].viewOffset, undefined);
  assert.equal(progressItems[3].viewOffset, undefined);
});

test('Plex episode preparation requires a playable file and tolerates a missing show list', async t => {
  const { runOperation } = require('../server/operation');
  const episode = index => movie(index, { type: 'episode', index, parentIndex: 1, grandparentRatingKey: '10' });
  const part = { id: '5', key: '/library/parts/5/file.mp4', accessible: true };
  const selected = { ...episode(2), Media: [{ id: '4', container: 'mp4', Part: [part] }] };
  const cancel = new AbortController();
  let list = () => new Response(null, { status: 404 });
  const plex = fixture(async url => {
    if (url.pathname === '/library/metadata/2') return json({ Metadata: [selected] });
    if (url.pathname === '/library/metadata/10/allLeaves') return list();
    return new Response(null, { status: 404 });
  });
  t.after(() => plex.close());
  const prepare = id => plex.prepare(id, 'direct', false, undefined, undefined, { sourceOnly: true });
  assert.equal((await plex.details('2')).id, '2');
  await assert.rejects(plex.queueItems({ type: 'show', id: '10' }), { status: 404 });
  const alone = await prepare('2');
  assert.equal(new URL(alone.start).pathname, part.key);
  assert.equal(alone.previousId, undefined);
  assert.equal(alone.nextId, undefined);
  await assert.rejects(prepare('99'), { status: 404 });
  part.accessible = false;
  await assert.rejects(prepare('2'), { code: 'MEDIA_UNAVAILABLE' });
  part.accessible = true;

  // The request is canceled just as the optional list fails.
  list = () => {
    cancel.abort(new Error('Selection changed'));
    return new Response(null, { status: 404 });
  };
  await assert.rejects(
    runOperation(cancel.signal, () => prepare('2')),
    error => error === cancel.signal.reason,
  );

  list = () => json({ Metadata: [episode(1), selected, episode(3)] });
  const restored = await prepare('2');
  assert.equal(restored.previousId, '1');
  assert.equal(restored.nextId, '3');
});

test('show and season queue expansion pages the complete corpus, sorts cross-season episodes and filters Specials', async t => {
  const episodes = Array.from({ length: 245 }, (_, index) =>
    movie(index + 1, {
      type: 'episode',
      parentIndex: Math.floor(index / 80),
      index: (index % 80) + 1,
      parentTitle: 'Season ' + Math.floor(index / 80),
      grandparentTitle: 'Paged show',
    }),
  ).reverse();
  const requests = [];
  const plex = fixture(async url => {
    requests.push(url.pathname + ':' + url.searchParams.get('X-Plex-Container-Start'));
    const rows = url.pathname.endsWith('/children')
      ? episodes.filter(item => item.parentIndex === (url.pathname.includes('/500/') ? 0 : 2))
      : episodes;
    const start = Number(url.searchParams.get('X-Plex-Container-Start')),
      size = Math.min(Number(url.searchParams.get('X-Plex-Container-Size')), 120);
    return json({ totalSize: rows.length, Metadata: rows.slice(start, start + size) });
  }, episodes);
  t.after(() => plex.close());
  const normal = await plex.queueItems({ type: 'show', id: '50' });
  assert.equal(normal.length, 165);
  assert.equal(normal[0].id, '81');
  assert.equal(normal[normal.length - 1].id, '245');
  assert.equal(normal[0].parentTitle, 'Season 1');
  assert.deepEqual(requests.slice(0, 3), [
    '/library/metadata/50/allLeaves:0',
    '/library/metadata/50/allLeaves:120',
    '/library/metadata/50/allLeaves:240',
  ]);
  const all = await plex.queueItems({ type: 'show', id: '50', includeSpecials: true });
  assert.equal(all.length, 245);
  assert.equal(all[0].id, '1');
  const season = await plex.queueItems({ type: 'season', id: '52' });
  assert.equal(season.length, 80);
  assert.equal(season[0].id, '161');
  const specials = await plex.queueItems({ type: 'season', id: '500', includeSpecials: false });
  assert.equal(specials.length, 80);
  assert.equal(specials[0].id, '1');
});

test('random scopes accept a movie library or expand mixed collections without duplicating episodes', async t => {
  const episode = movie(3, { type: 'episode', parentIndex: 1, index: 1 });
  const plex = fixture(
    async url => {
      if (url.pathname === '/library/sections')
        return json({
          Directory: [
            { key: '1', type: 'movie' },
            { key: '2', type: 'show' },
          ],
        });
      if (url.pathname === '/library/sections/1/all') return json({ totalSize: 1, Metadata: [movie(1)] });
      if (url.pathname === '/library/collections/9/children')
        return json({ totalSize: 3, Metadata: [movie(1), movie(50, { type: 'show' }), episode] });
      if (url.pathname === '/library/metadata/50/allLeaves')
        return json({ totalSize: 2, Metadata: [episode, movie(4, { type: 'episode', parentIndex: 0, index: 1 })] });
      throw new Error('Unexpected fixture request');
    },
    [movie(1), episode, movie(4, { type: 'episode' })],
  );
  t.after(() => plex.close());
  assert.deepEqual(
    (await plex.queueItems({ type: 'library', id: '1' })).map(item => item.id),
    ['1'],
  );
  await assert.rejects(plex.queueItems({ type: 'library', id: '2' }), /movie library/);
  assert.deepEqual(
    (await plex.queueItems({ type: 'collection', id: '9' })).map(item => item.id),
    ['1', '3'],
  );
  assert.deepEqual(
    (await plex.queueItems({ type: 'collection', id: '9', includeSpecials: true })).map(item => item.id),
    ['1', '4', '3'],
  );
});

test('queue catalog expansion rejects incomplete, stuck and oversized upstream pagination', async t => {
  const stuck = fixture(async () =>
    json({ totalSize: 240, Metadata: Array.from({ length: 120 }, (_, i) => movie(i + 1)) }),
  );
  const incomplete = fixture(async url =>
    json({
      totalSize: 240,
      Metadata: Number(url.searchParams.get('X-Plex-Container-Start'))
        ? []
        : Array.from({ length: 120 }, (_, i) => movie(i + 1)),
    }),
  );
  const large = fixture(async () => json({ totalSize: 20001, Metadata: [] }));
  const shows = Array.from({ length: 201 }, (_, index) => movie(index + 1, { type: 'show' }));
  let emptyRequests = 0;
  const emptyNested = fixture(async url => {
    emptyRequests++;
    if (url.pathname.startsWith('/library/metadata/')) return json({ totalSize: 0, Metadata: [] });
    const start = Number(url.searchParams.get('X-Plex-Container-Start')),
      size = Math.min(Number(url.searchParams.get('X-Plex-Container-Size')), 120);
    return json({ totalSize: shows.length, Metadata: shows.slice(start, start + size) });
  });
  t.after(() => Promise.all([stuck.close(), incomplete.close(), large.close(), emptyNested.close()]));
  await assert.rejects(stuck.queueItems({ type: 'show', id: '50' }), /did not advance/);
  await assert.rejects(incomplete.queueItems({ type: 'show', id: '50' }), /before all items/);
  await assert.rejects(large.queueItems({ type: 'show', id: '50' }), /20000-item/);
  await assert.rejects(emptyNested.queueItems({ type: 'collection', id: '900' }), /200-request expansion limit/);
  assert.equal(emptyRequests, 200);
});

test('every room-scoped library route rejects inaccessible viewers and rechecks access before returning awaited private data or artwork', async () => {
  let manage = true,
    waiting,
    finish,
    calls = 0;
  const room = { roomId: 'room' },
    rooms = new Map([['room', room]]);
  const wait = () => {
    calls++;
    waiting?.();
    return new Promise(resolve => {
      finish = resolve;
    });
  };
  const plexStub = { configured: true, browse: wait, details: wait, filters: wait, artwork: wait, availability: wait };
  const hub = {
    mediaFor: async () => plexStub,
    canWatch: () => true,
    admit: async () => true,
    refreshAdmin: async () => {},
    guestsEnabled: () => false,
    authorize: (actor, s, action) => ({ ok: action === 'roomSettings' && manage && actor.userId === 'host' }),
  };
  const routes = watchHttp({
    config: { publicUrl: 'https://localhost' },
    hub,
    watch: {
      clock: { now: () => Date.now() },
      rooms,
      roomState: roomStateStub,
      canView: async (room, actor) => manage && actor.userId === 'host',
      plex: plexStub,
      providers: providersOf(plexStub),
    },
    user: async req => ({ userId: req.headers.cookie }),
    webActor: identity => identity,
    throttle: () => true,
    json: (res, status, data) => {
      res.status = status;
      res.data = data;
    },
  });
  for (const suffix of ['', '/item', '/filters', '/art', '/availability']) {
    const res = {};
    await routes.route(
      { method: 'GET', headers: { cookie: 'guest' }, socket: {} },
      res,
      new URL('https://localhost/api/watch/library' + suffix + '?room=room&items=1'),
    );
    assert.equal(res.status, 403);
  }
  assert.equal(calls, 0);
  for (const suffix of ['', '/art', '/availability']) {
    manage = true;
    const ready = new Promise(resolve => {
      waiting = resolve;
    });
    const res = {};
    const work = routes.route(
      { method: 'GET', headers: { cookie: 'host' }, socket: {} },
      res,
      new URL('https://localhost/api/watch/library' + suffix + '?room=room&items=1'),
    );
    await ready;
    manage = false;
    finish(
      suffix === '/availability'
        ? new Map([['1', false]])
        : suffix
          ? { type: 'image/jpeg', bytes: Buffer.from('private image') }
          : { items: [{ title: 'private title' }] },
    );
    await work;
    assert.equal(res.status, 403);
    assert.equal(JSON.stringify(res.data).includes('private title'), false);
  }
  routes.close();
});

test('lobby catalog, details, filters and artwork recheck identity and Plex scope after awaited reads', async () => {
  let signedIn = true,
    principal = 'viewer',
    waiting,
    finish;
  const wait = () => {
    waiting();
    return new Promise(resolve => {
      finish = resolve;
    });
  };
  const plex = {
    configured: true,
    principal: 'viewer',
    browse: wait,
    details: wait,
    filters: wait,
    artwork: wait,
    availability: wait,
    visible: async () => true,
  };
  const hub = {
    canWatch: () => true,
    admit: async () => true,
    refreshAdmin: async () => {},
    guestsEnabled: () => false,
    mediaFor: async () => ({ ...plex, principal }),
  };
  const routes = watchHttp({
    config: { publicUrl: 'https://localhost' },
    hub,
    watch: {
      clock: { now: () => Date.now() },
      rooms: new Map(),
      roomState: roomStateStub,
      providers: providersOf(plex),
    },
    user: async () => (signedIn ? { userId: 'viewer' } : undefined),
    webActor: identity => identity,
    throttle: () => true,
    json: (res, status, data) => {
      res.status = status;
      res.data = data;
    },
  });
  try {
    for (const suffix of ['', '/item', '/filters', '/art', '/availability']) {
      for (const revoke of [
        () => {
          signedIn = false;
        },
        () => {
          principal = 'changed';
        },
      ]) {
        signedIn = true;
        principal = 'viewer';
        const ready = new Promise(resolve => {
            waiting = resolve;
          }),
          res = {};
        const work = routes.route(
          { method: 'GET', headers: {}, socket: {} },
          res,
          new URL('https://localhost/api/watch/library' + suffix + '?items=1'),
        );
        await ready;
        revoke();
        finish(
          suffix === '/availability'
            ? new Map([['1', false]])
            : suffix === '/art'
              ? { type: 'image/png', bytes: Buffer.from('private') }
              : { items: [{ title: 'private' }] },
        );
        await work;
        assert.equal(res.status, 403);
        assert.equal(JSON.stringify(res.data).includes('private'), false);
      }
    }
    signedIn = false;
    const denied = {};
    await routes.route(
      { method: 'GET', headers: {}, socket: {} },
      denied,
      new URL('https://localhost/api/watch/library'),
    );
    assert.equal(denied.status, 401);
  } finally {
    routes.close();
  }
});

test('room watch party history takes priority over personal Plex progress in library listings and details', async () => {
  const { libraryProgress } = require('../shared/library-progress.mjs');
  let canView = true;
  const room = {
    roomId: 'room-1',
    media: { id: '10', duration: 7200 },
  };
  const rooms = new Map([['room-1', room]]);
  const hub = {
    canWatch: () => true,
    admit: async () => true,
    refreshAdmin: async () => {},
    guestsEnabled: () => false,
    mediaFor: async () => plex,
    authorize: () => ({ ok: true }),
  };
  const mockItems = [
    { id: '10', title: 'Live In Room', duration: 7200, viewOffset: 300 },
    { id: '20', title: 'Personal Only', duration: 7200, viewOffset: 450 },
  ];
  const plex = {
    configured: true,
    principal: 'discord-shared',
    browse: async () => ({ items: mockItems.map(x => ({ ...x })), total: 2 }),
    details: async id => ({ ...mockItems.find(x => x.id === id) }),
    visible: async () => true,
  };
  const watch = {
    clock: { now: () => Date.now() },
    rooms,
    roomState: roomStateStub,
    position: () => 1500,
    canView: async () => canView,
    plex,
    providers: providersOf(plex),
  };
  const routes = watchHttp({
    config: { publicUrl: 'https://localhost' },
    hub,
    watch,
    user: async () => ({ userId: 'host' }),
    webActor: id => id,
    throttle: () => true,
    json: (res, status, data) => {
      res.status = status;
      res.data = data;
    },
  });
  try {
    const listRes = {};
    await routes.route(
      { method: 'GET', headers: {}, socket: {} },
      listRes,
      new URL('https://localhost/api/watch/library?room=room-1'),
    );
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.items[0].viewOffset, 1500, 'room position took priority over personal viewOffset');
    assert.equal(listRes.data.items[1].viewOffset, 450, 'personal viewOffset kept when room has no history');

    const itemRes = {};
    await routes.route(
      { method: 'GET', headers: {}, socket: {} },
      itemRes,
      new URL('https://localhost/api/watch/library/item?room=room-1&item=10'),
    );
    assert.equal(itemRes.status, 200);
    assert.equal(itemRes.data.item.viewOffset, 1500);

    const accountRes = {};
    await routes.route(
      { method: 'GET', headers: {}, socket: {} },
      accountRes,
      new URL('https://localhost/api/watch/library/item?item=10'),
    );
    assert.equal(accountRes.data.item.viewOffset, 300, 'catalog details carry personal progress independently');
    const context = { headers: {}, cachedLogin: () => ({ userId: 'host' }) };
    const args = { room: 'room-1', items: [['', '10']] };
    const overlay = await routes.operations.call(context, 'library.room', { args });
    assert.equal(overlay.status, 200);
    assert.equal(libraryProgress(overlay.value.progress)(accountRes.data.item), 1500);
    canView = false;
    assert.equal((await routes.operations.call(context, 'library.room', { args })).status, 403);
  } finally {
    routes.close();
  }
});

test('only fresh matching Plex preparation facts can supply personal track catalogs', async t => {
  const part = {
    id: '7',
    key: '/library/parts/7/file.mp4',
    size: 120000,
    Stream: [
      { id: 1, streamType: 1, codec: 'h264', index: 0 },
      { id: 2, streamType: 2, codec: 'aac', index: 1 },
      { id: 3, streamType: 2, codec: 'aac', index: 2 },
    ],
  };
  const item = movie(1, { updatedAt: 100, librarySectionID: '4', Media: [{ id: 23, Part: [part] }] });
  let requests = 0;
  const plex = fixture(() => {
    requests++;
    return json({ Metadata: [item] });
  });
  t.after(() => plex.close());
  const id = '1:23';
  const { media: source } = await plex.source(id);
  const preparation = {};
  const status = await plex.availability([id], { preparation });
  assert.equal(status.get(id), true);
  const [a, b] = await Promise.all([
    plex.source(id, source, { preparation }),
    plex.source(id, source, { preparation }),
  ]);
  assert.equal(requests, 2);
  assert.notEqual(a.media.source, b.media.source);
  assert.notEqual(a.media.subtitleAbort, b.media.subtitleAbort);
  assert.deepEqual(a.media.sourceSelection, b.media.sourceSelection);
  const later = {};
  await plex.availability([id], { preparation: later });
  await plex.source(id, source, { preparation: later });
  assert.equal(requests, 3, 'a warm catalog result cannot supply a new preparation');
  await plex.source('1', source, { preparation });
  assert.equal(requests, 4, 'a different selector requires its own read');
  await plex.scope('other-token', 'other-user').source(id, source, { preparation });
  assert.equal(requests, 5, 'another principal never receives these facts');
  plex.invalidateAccess();
  await plex.source(id, source, { preparation });
  assert.equal(requests, 6);
  item.updatedAt++;
  const changed = {};
  await plex.availability([id], { preparation: changed, fresh: true });
  await plex.source(id, source, { preparation: changed });
  assert.equal(requests, 8, 'the post-commit answer has a different revision');
  item.updatedAt--;
  const hidden = {};
  await plex.availability([id], { preparation: hidden, fresh: true });
  plex.shared.libraries = new Set(['5']);
  await assert.rejects(plex.source(id, source, { preparation: hidden }), { libraryOff: true });
  assert.equal(requests, 10);
});

test('file checks mark missing library entries and reject playback before subtitles or queue expansion', async t => {
  const rows = [movie(1), movie(2)],
    checked = rows.map((item, index) => ({
      ...item,
      Media: [
        {
          id: index + 1,
          Part: [
            { id: index + 1, key: '/library/parts/' + (index + 1) + '/file.mp4', exists: !index, accessible: !index },
          ],
        },
      ],
    }));
  const plex = fixture(async url => {
    if (url.pathname === '/library/sections') return json({ Directory: [{ key: '1', type: 'movie' }] });
    if (url.pathname.startsWith('/library/metadata/')) {
      assert.equal(url.searchParams.get('checkFiles'), '1');
      const ids = url.pathname.split('/').pop().split(',');
      return json({ Metadata: checked.filter(item => ids.includes(item.ratingKey)) });
    }
    return json({ totalSize: rows.length, Metadata: rows });
  });
  t.after(() => plex.close());
  const result = await plex.browse({ section: '1' });
  assert.deepEqual(
    result.items.map(item => item.available),
    [true, true],
    'Listing renders before file checks',
  );
  assert.deepEqual(
    [...(await plex.availability(['1', '2']))],
    [
      ['1', true],
      ['2', false],
    ],
  );
  assert.deepEqual(
    (await plex.browse({ section: '1' })).items.map(item => item.available),
    [true, false],
    'Known per-item statuses are included immediately',
  );
  assert.deepEqual(
    (await plex.queueItems({ type: 'library', id: '1' })).map(item => item.id),
    ['1'],
  );
  await assert.rejects(plex.playableItem('2'), { code: 'MEDIA_UNAVAILABLE' });
  await assert.rejects(plex.prepare('2', 'direct', false, undefined, undefined, { subtitleId: 'auto' }), {
    code: 'MEDIA_UNAVAILABLE',
  });
  checked[1].Media.push({ ...checked[0].Media[0], id: 3 });
  assert.equal(
    (await plex.prepare('2', 'direct', false, undefined, undefined, { sourceOnly: true })).sourceSelection.mediaId,
    '3',
  );
});

test('slow file checks never hold catalog reads and overlapping requests reuse item checks within their Plex scope', async t => {
  let release,
    started,
    checks = 0;
  const ready = new Promise(resolve => {
      started = resolve;
    }),
    hold = new Promise(resolve => {
      release = resolve;
    });
  const plex = fixture(async url => {
    if (url.searchParams.has('checkFiles')) {
      checks++;
      started();
      await hold;
      return json({ Metadata: [movie(1, { Media: [{ Part: [{ exists: false, accessible: false }] }] }), movie(2)] });
    }
    return json({ totalSize: 2, Metadata: [movie(1), movie(2)] });
  });
  t.after(() => plex.close());
  const initial = await plex.browse({ section: '1' });
  assert.equal(initial.items.length, 2);
  assert.equal(checks, 0);
  const first = plex.availability(['1', '2']);
  await ready;
  const overlap = plex.availability(['1']);
  assert.equal((await plex.browse({ section: '1' })).items.length, 2, 'Listing returns while file check remains held');
  assert.equal(checks, 1);
  release();
  assert.equal((await first).get('1'), false);
  assert.equal((await overlap).get('1'), false);
  assert.equal((await plex.availability(['2', '1'])).get('1'), false);
  assert.equal(checks, 1, 'Changed batch order reuses item results');
  assert.equal((await plex.browse({ section: '1' })).items[0].available, false);
  const personal = plex.scope('fixture-personal-token', 'fixture-personal');
  assert.equal(
    (await personal.browse({ section: '1' })).items[0].available,
    true,
    'Private scopes do not reuse another scope status',
  );
  await personal.availability(['1']);
  assert.equal(checks, 2);
});

test('multi-media movies expand into separate edition cards and details returns otherEditions', async t => {
  const multiMediaMovie = movie(20, {
    title: 'Blade Runner',
    year: 1982,
    duration: 7000000,
    librarySectionID: '1',
    Media: [
      {
        id: 101,
        videoResolution: '4k',
        videoCodec: 'hevc',
        bitrate: 24000,
        container: 'mkv',
        Part: [{ id: 1, key: '/library/parts/1/file.mkv' }],
      },
      {
        id: 102,
        videoResolution: '1080',
        videoCodec: 'h264',
        bitrate: 8000,
        container: 'mp4',
        Part: [{ id: 2, key: '/library/parts/2/file.mp4' }],
      },
    ],
  });
  const siblingCut = movie(21, {
    title: 'Blade Runner',
    year: 1982,
    duration: 7020000,
    editionTitle: "Director's Cut",
    librarySectionID: '1',
    Media: [
      {
        id: 103,
        videoResolution: '1080',
        videoCodec: 'h264',
        bitrate: 8500,
        container: 'mp4',
        Part: [{ id: 3, key: '/library/parts/3/file.mp4' }],
      },
    ],
  });

  const plex = fixture(async url => {
    if (url.pathname === '/library/sections/1/all') {
      return json({ Metadata: [multiMediaMovie, siblingCut] });
    }
    if (url.pathname === '/library/metadata/20') {
      return json({ Metadata: [multiMediaMovie] });
    }
    if (url.pathname === '/library/metadata/21') {
      return json({ Metadata: [siblingCut] });
    }
    return json({ Metadata: [] });
  });
  t.after(() => plex.close());

  const expanded = plex.items([multiMediaMovie]);
  assert.equal(expanded.length, 2);
  assert.equal(expanded[0].id, '20:101');
  assert.equal(expanded[0].edition, '4K HEVC');
  assert.equal(expanded[1].id, '20:102');
  assert.equal(expanded[1].edition, '1080p H264');

  const detail = await plex.details('20:101');
  assert.equal(detail.id, '20:101');
  assert.ok(Array.isArray(detail.otherEditions));
  // Sibling internal Media (102) and sibling section item (21)
  assert.equal(detail.otherEditions.length, 2);
  assert.equal(detail.otherEditions[0].id, '20:102');
  assert.equal(detail.otherEditions[0].edition, '1080p H264');
  assert.equal(detail.otherEditions[1].id, '21');
  assert.equal(detail.otherEditions[1].edition, "Director's Cut");

  const prepared = await plex.prepare('20:102', 'direct', false, undefined, undefined, { sourceOnly: true });
  assert.equal(prepared.id, '20:102');
  assert.equal(prepared.sourceSelection.mediaId, '102');
});

test('cold item authorization coalesces consumers, cancels independently and fences invalidated results', async t => {
  const { runOperation } = require('../server/operation');
  let calls = 0,
    release;
  const plex = fixture(async () => {
    calls++;
    await new Promise(resolve => (release = resolve));
    return json({ Metadata: [movie(1)] });
  });
  t.after(() => plex.close());
  const cancel = new AbortController(),
    first = runOperation(cancel.signal, () => plex.allows('1'));
  const rejected = assert.rejects(first);
  const others = Array.from({ length: 19 }, () => plex.allows('1'));
  await new Promise(setImmediate);
  cancel.abort();
  await rejected;
  release();
  assert.ok((await Promise.all(others)).every(Boolean));
  assert.equal(calls, 1);
  plex.invalidateAccess();
  const stale = plex.allows('1');
  const staleRejected = assert.rejects(stale);
  await new Promise(setImmediate);
  plex.invalidateAccess();
  release();
  await staleRejected;
  assert.equal(plex.allowedItems.size, 0, 'an invalidated check cannot repopulate access cache');
});
test('a failed availability check rejects its callers without crashing the server on an unhandled rejection', async t => {
  const plex = fixture(async () => new Response(null, { status: 503 }));
  t.after(() => plex.close());
  await assert.rejects(plex.availability(['1', '2']), /temporarily unavailable/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plex.fileCache.size, 0, 'failed checks are not cached');
});

test('details and browse propagate container-level librarySectionID when metadata omits it', async t => {
  const plex = fixture(url => {
    if (url.pathname === '/library/metadata/301')
      return json({
        librarySectionID: 2,
        Metadata: [{ ratingKey: '301', type: 'season', title: 'Season 1', parentRatingKey: '300' }],
      });
    if (url.pathname === '/library/metadata/301/children')
      return json({
        librarySectionID: 2,
        Metadata: [{ ratingKey: '302', type: 'episode', title: 'Pilot', index: 1, parentIndex: 1 }],
      });
    return json({ Metadata: [] });
  });
  t.after(() => plex.close());
  const season = await plex.details('301', 'season');
  assert.equal(season.section, '2');
  const episodes = await plex.browse({ parent: '301' });
  assert.equal(episodes.items[0].section, '2');
});
