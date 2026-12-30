'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Jellyfin } = require('../server/sources/jellyfin/provider');

test('overlapping Jellyfin queue reads share only live work on the same source and survive one cancellation', async t => {
  const { runOperation } = require('../server/operation');
  const a = 'a'.repeat(32),
    b = 'b'.repeat(32);
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const calls = [];
  const source = name => {
    const provider = new Jellyfin(
      { url: 'http://' + name + '.invalid', apiKey: 'fixture', user: 'Viewer' },
      {
        pipeline: {},
        fetcher: async (url, { signal }) => {
          if (url.pathname === '/Users') return Response.json([{ Name: 'Viewer', Id: a }]);
          calls.push(url.host);
          started.resolve();
          await release.promise;
          signal.throwIfAborted();
          return Response.json({ Items: [{ Id: name === 'first' ? a : b }] });
        },
      },
    );
    t.after(() => provider.close());
    return provider;
  };
  const first = source('first'),
    second = source('second');
  const controller = new AbortController();
  const cancelled = runOperation(controller.signal, () => first.availability([a, b]));
  await started.promise;
  const reverse = first.availability([b, a]),
    other = second.availability([a, b]);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  release.resolve();
  assert.deepEqual(
    [...(await reverse)],
    [
      [b, false],
      [a, true],
    ],
  );
  assert.deepEqual(
    [...(await other)],
    [
      [a, false],
      [b, true],
    ],
  );
  assert.deepEqual(calls, ['first.invalid', 'second.invalid']);
  await first.availability([a, b]);
  assert.equal(calls.length, 3);
});

test('Jellyfin checks cold queue ancestors in bounded groups and refuses a changed library scope', async t => {
  const library = 'a'.repeat(32),
    ids = Array.from({ length: 12 }, (_, i) => String(i).padStart(32, '0'));
  const counts = { ancestors: 0, views: 0, active: 0, peak: 0 };
  let malformed = false;
  const source = new Jellyfin(
    { url: 'http://test.invalid', apiKey: 'fixture', user: 'Viewer', libraries: [library] },
    {
      pipeline: {},
      fetcher: async url => {
        if (url.pathname === '/Users') return Response.json([{ Name: 'Viewer', Id: library }]);
        if (url.pathname === '/Items') return Response.json(malformed ? {} : { Items: ids.map(Id => ({ Id })) });
        if (url.pathname === '/UserViews') {
          counts.views++;
          return Response.json({ Items: [{ Id: library, CollectionType: 'movies' }] });
        }
        assert.match(url.pathname, /\/Ancestors$/);
        counts.ancestors++;
        counts.peak = Math.max(counts.peak, ++counts.active);
        await new Promise(resolve => setImmediate(resolve));
        counts.active--;
        return Response.json([{ Id: library }]);
      },
    },
  );
  t.after(() => source.close());
  const checks = await Promise.all([source.availability(ids), source.availability(ids)]);
  for (const check of checks)
    assert.deepEqual(
      [...check.values()],
      ids.map(() => true),
    );
  assert.deepEqual(counts, { ancestors: 12, views: 1, active: 0, peak: 4 });
  const pending = source.availability(ids);
  source.offered.clear();
  await assert.rejects(pending, /settings changed/);
  assert.deepEqual(
    [...(await source.availability(ids)).values()],
    ids.map(() => false),
  );
  malformed = true;
  await assert.rejects(source.availability(ids), /Invalid Jellyfin/);
});

test('a malformed Jellyfin library list does not mark an available queue item missing for the next refresh', async t => {
  const id = '1'.repeat(32),
    library = '2'.repeat(32);
  let failures = 1;
  const source = new Jellyfin(
    { url: 'http://test.invalid', apiKey: 'fixture', user: 'Viewer', libraries: [library] },
    {
      pipeline: {},
      fetcher: async url => {
        if (url.pathname === '/Users') return Response.json([{ Name: 'Viewer', Id: id }]);
        if (url.pathname === '/Items') return Response.json({ Items: [{ Id: id }] });
        if (url.pathname === '/UserViews')
          return Response.json(failures-- ? {} : { Items: [{ Id: library, CollectionType: 'movies' }] });
        assert.match(url.pathname, /\/Ancestors$/);
        return Response.json([{ Id: library }]);
      },
    },
  );
  t.after(() => source.close());
  await assert.rejects(source.availability([id]), /Invalid Jellyfin libraries/);
  assert.equal((await source.availability([id])).get(id), true);
});

test('Jellyfin prepares only the selected embedded ASS from the authorized version without blocking playback', async t => {
  const { SubtitleResourceManager } = require('../server/subtitle-resources');
  const { ass } = require('../scripts/lib/subtitle-fixtures');
  const id = 'a'.repeat(32);
  const streams = [{ index: 2, codec_type: 'subtitle', codec_name: 'ass' }];
  const metadata = { frameGridInfo: { format: { start_time: 0, duration: 60 }, streams } };
  const store = new SubtitleResourceManager({ mediaFacts: { inspect: async () => metadata } });
  t.after(() => store.close());
  const pipeline = {
    subtitleResources: store,
    av1: {
      ffmpeg: 'fixture',
      processGate: { active: 0, limit: 4, waiters: [] },
      acquire: source => ({ source }),
      logger: { info() {} },
    },
    conversionPolicy: { video() {} },
    usableOutputs: () => ['av1'],
    qualityOptions: [{ id: 'direct' }],
    maxTranscodeQuality: () => ({ bitrate: 4000 }),
  };
  const requests = [];
  let pending, allowed;
  const jellyfin = new Jellyfin(
    { url: 'http://jellyfin.invalid:8096/base', apiKey: 'private-fixture', user: 'Viewer' },
    {
      pipeline,
      fetcher: async (url, options) => {
        requests.push({ url, options });
        return pending.promise;
      },
    },
  );
  t.after(() => jellyfin.close());
  jellyfin.one = async () => ({
    Id: id,
    Name: 'Film',
    Type: 'Movie',
    RunTimeTicks: 600000000,
    MediaSources: ['first', 'second'].map(Id => ({
      Id,
      Container: 'mkv',
      Size: 4 * 1024 ** 3,
      MediaStreams: [
        { Type: 'Video', Codec: 'hevc', Index: 0 },
        { Type: 'Subtitle', Codec: 'ass', Index: 1 },
        { Type: 'Subtitle', Codec: 'ass', Index: 2 },
      ],
    })),
  });
  for (const mode of ['malformed', 'revoked', 'partial', 'ok']) {
    pending = Promise.withResolvers();
    allowed = true;
    const media = await jellyfin.prepare(id + ':second', 'direct', false, undefined, undefined, {
      subtitleId: 's2',
      subtitleMode: 'burn',
      subtitlePreload: AbortSignal.timeout(3000),
      authorized: () => allowed,
    });
    const done = store.selection.done;
    await new Promise(resolve => setImmediate(resolve));
    const source = media.av1Lease.source;
    assert.equal(source.burn.external, false);
    assert.equal(store.cachedBurn(source, 2, 0), undefined);
    const { url, options } = requests.at(-1);
    assert.equal(url.pathname, '/base/Videos/' + id + '/second/Subtitles/2/Stream.ass');
    assert.equal(url.search, '?copyTimestamps=true');
    assert.match(new Headers(options.headers).get('authorization'), /Token="private-fixture"/);
    assert.equal(options.redirect, 'manual');
    if (mode === 'revoked') allowed = false;
    pending.resolve(
      new Response(mode === 'malformed' ? '<html>Error</html>' : ass(), { status: mode === 'partial' ? 206 : 200 }),
    );
    await done;
    assert.deepEqual(store.cachedBurn(source, 2, 0), mode === 'ok' ? ass() : undefined);
    assert.equal(store.cachedBurn(source, 1, 0), undefined);
    assert.equal(store.stats().activeSlots, 0);
  }
  assert.equal(requests.length, 4);
  assert.equal(store.stats().burnPrepared, 1);
});

test('Jellyfin requests stay on the configured server, carry the key only as a header and act as the configured user', async () => {
  const user = 'a'.repeat(32),
    item = 'b'.repeat(32),
    seen = [];
  const jellyfin = new Jellyfin(
    { url: 'http://jellyfin.invalid:8096/base', apiKey: 'fixture-key', user: 'Viewer' },
    {
      pipeline: {},
      fetcher: async (input, options) => {
        const url = new URL(input);
        seen.push({ url, authorization: new Headers(options.headers).get('authorization') });
        if (url.pathname === '/base/Users')
          return Response.json([
            { Id: 'c'.repeat(32), Name: 'Owner' },
            { Id: user, Name: 'viewer' },
          ]);
        return Response.json({ Items: url.searchParams.get('ids') === item ? [{ Id: item, Type: 'Movie' }] : [] });
      },
    },
  );
  for (const resource of [
    'http://elsewhere.invalid/Items',
    'http://jellyfin.invalid:8096/other/Items',
    '/Items',
    '../x',
  ])
    assert.throws(() => jellyfin.url(resource), /Invalid Jellyfin resource/);
  assert.equal(jellyfin.url('Items?api_key=x&ApiKey=y&a=1').search, '?a=1');
  assert.equal(await jellyfin.allows(item), true);
  assert.equal(await jellyfin.allows('d'.repeat(32)), false, 'an item the configured user cannot see is not watchable');
  assert.equal(await jellyfin.allows('../../System/Info'), false);
  await assert.rejects(jellyfin.source('../../System/Info'), /Invalid Jellyfin item/);
  assert.ok(seen.length >= 3);
  for (const { url, authorization } of seen) {
    assert.ok(url.href.startsWith('http://jellyfin.invalid:8096/base/'));
    assert.ok(!url.href.includes('fixture-key'));
    assert.match(authorization, /^MediaBrowser .*Token="fixture-key"$/);
    if (url.pathname !== '/base/Users') assert.equal(url.searchParams.get('userId'), user);
  }
});

test('Jellyfin backdrops and title logos use the right images at their sizes, and other kinds are refused first', async () => {
  const user = 'a'.repeat(32),
    movie = 'b'.repeat(32),
    show = 'c'.repeat(32),
    episode = 'd'.repeat(32),
    images = [];
  const jellyfin = new Jellyfin(
    { url: 'http://jellyfin.invalid:8096', apiKey: 'fixture-key', user: 'Viewer' },
    {
      pipeline: {},
      fetcher: async input => {
        const url = new URL(input);
        if (url.pathname === '/Users') return Response.json([{ Id: user, Name: 'Viewer' }]);
        if (url.pathname.includes('/Images/')) {
          images.push([url.pathname, url.searchParams.get('maxWidth')]);
          return new Response(Buffer.from('fixture image'), { headers: { 'Content-Type': 'image/jpeg' } });
        }
        return Response.json({ Items: [] });
      },
    },
  );
  const [film, part] = jellyfin.items([
    { Id: movie, Type: 'Movie', Name: 'Film', BackdropImageTags: ['x'], ImageTags: { Primary: 'p', Logo: 'l' } },
    {
      Id: episode,
      Type: 'Episode',
      Name: 'Part',
      ParentBackdropImageTags: ['y'],
      ParentBackdropItemId: show,
      ImageTags: { Logo: 'l' },
    },
  ]);
  assert.equal(film.hasBackdrop, true);
  assert.equal(part.hasBackdrop, true);
  assert.equal(film.hasLogo, true);
  assert.equal(part.hasLogo, false, 'an episode page is titled by the episode, not a logo');
  await jellyfin.artwork(movie, 'backdrop');
  await jellyfin.artwork(episode, 'backdrop');
  await jellyfin.artwork(movie, 'logo');
  await assert.rejects(jellyfin.artwork(episode, 'logo'), /Artwork unavailable/);
  assert.deepEqual(images, [
    [`/Items/${movie}/Images/Backdrop`, '1280'],
    [`/Items/${show}/Images/Backdrop`, '1280'],
    [`/Items/${movie}/Images/Logo`, '720'],
  ]);
  for (const kind of ['constructor', '__proto__', 'art'])
    await assert.rejects(jellyfin.artwork(movie, kind), /Invalid artwork/);
  assert.equal(images.length, 3, 'a refused kind never reaches Jellyfin');
});

test('Jellyfin details name the user library an item sits in, and leave it out when that cannot be told', async () => {
  const user = 'a'.repeat(32),
    movie = 'b'.repeat(32),
    library = 'e'.repeat(32),
    folder = 'f'.repeat(32);
  let ancestors = [{ Id: folder.toUpperCase() }, { Id: library.toUpperCase() }];
  const jellyfin = new Jellyfin(
    { url: 'http://jellyfin.invalid:8096', apiKey: 'fixture-key', user: 'Viewer' },
    {
      pipeline: {},
      fetcher: async input => {
        const url = new URL(input);
        if (url.pathname === '/Users') return Response.json([{ Id: user, Name: 'Viewer' }]);
        if (url.pathname === '/UserViews')
          return Response.json({ Items: [{ Id: library, Name: 'Films', CollectionType: 'movies' }] });
        if (url.pathname === `/Items/${movie}/Ancestors`)
          return ancestors ? Response.json(ancestors) : new Response('', { status: 500 });
        if (url.pathname === '/Items') return Response.json({ Items: [{ Id: movie, Type: 'Movie', Name: 'Film' }] });
        return Response.json({ Items: [] });
      },
    },
  );
  assert.equal((await jellyfin.details(movie)).section, library);
  ancestors = [{ Id: folder }];
  assert.equal((await jellyfin.details(movie)).section, undefined, 'an item outside the user libraries names none');
  ancestors = null;
  const detail = await jellyfin.details(movie);
  assert.equal(detail.section, undefined, 'a failed lookup leaves the library out');
  assert.equal(detail.title, 'Film', 'and still shows the details');
});

test('Jellyfin episode preparation requires a playable file and tolerates a missing series list', async t => {
  const { runOperation } = require('../server/operation');
  const id = index => String(index).repeat(32);
  const selected = {
    Id: id(2),
    Type: 'Episode',
    SeriesId: id(4),
    ParentIndexNumber: 1,
    RunTimeTicks: 1800 * 1e7,
    MediaSources: [{ Id: 'file', Container: 'mp4', MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }] }],
  };
  const cancel = new AbortController();
  let list = () => new Response(null, { status: 404 });
  const jellyfin = new Jellyfin(
    { url: 'http://jellyfin.invalid:8096', apiKey: 'fixture-key', user: 'Viewer' },
    {
      pipeline: { av1: { logger: { info() {} } } },
      fetcher: async url => {
        if (url.pathname === '/Users') return Response.json([{ Id: id(5), Name: 'Viewer' }]);
        if (url.pathname === '/Items')
          return Response.json({ Items: url.searchParams.get('ids') === selected.Id ? [selected] : [] });
        if (url.pathname === `/Shows/${selected.SeriesId}/Episodes`) return list();
        return new Response(null, { status: 404 });
      },
    },
  );
  t.after(() => jellyfin.close());
  const prepare = itemId => jellyfin.prepare(itemId, 'direct', false, undefined, undefined, { sourceOnly: true });
  assert.equal((await jellyfin.details(selected.Id)).id, selected.Id);
  await assert.rejects(jellyfin.queueItems({ type: 'show', id: selected.SeriesId }), { status: 404 });
  const alone = await prepare(selected.Id);
  assert.equal(new URL(alone.start).pathname, `/Videos/${selected.Id}/stream`);
  assert.equal(alone.previousId, undefined);
  assert.equal(alone.nextId, undefined);
  await assert.rejects(prepare(id(9)), { status: 404 });
  selected.IsMissing = true;
  await assert.rejects(prepare(selected.Id), { code: 'MEDIA_UNAVAILABLE' });
  selected.IsMissing = false;

  // The request is canceled just as the optional list fails.
  list = () => {
    cancel.abort(new Error('Selection changed'));
    return new Response(null, { status: 404 });
  };
  await assert.rejects(
    runOperation(cancel.signal, () => prepare(selected.Id)),
    error => error === cancel.signal.reason,
  );

  list = () => Response.json({ Items: [{ Id: id(1) }, selected, { Id: id(3) }] });
  const restored = await prepare(selected.Id);
  assert.equal(restored.previousId, id(1));
  assert.equal(restored.nextId, id(3));
});

test('Jellyfin queueItems keeps Season 0 episodes when queueing a Specials season directly, while show queueing excludes them by default', async () => {
  const user = 'a'.repeat(32),
    showId = 'b'.repeat(32),
    specialsSeasonId = 'c'.repeat(32),
    specialEp = {
      Id: 'd'.repeat(32),
      Type: 'Episode',
      Name: 'Holiday Special',
      ParentIndexNumber: 0,
      IndexNumber: 1,
      RunTimeTicks: 1800 * 1e7,
    },
    regularEp = {
      Id: 'e'.repeat(32),
      Type: 'Episode',
      Name: 'Pilot',
      ParentIndexNumber: 1,
      IndexNumber: 1,
      RunTimeTicks: 2400 * 1e7,
    };
  const jellyfin = new Jellyfin(
    { url: 'http://jellyfin.invalid:8096', apiKey: 'fixture-key', user: 'Viewer' },
    {
      pipeline: {},
      fetcher: async input => {
        const url = new URL(input);
        if (url.pathname === '/Users') return Response.json([{ Id: user, Name: 'Viewer' }]);
        if (url.pathname === `/Shows/${showId}/Episodes`) return Response.json({ Items: [specialEp, regularEp] });
        if (url.pathname === '/Items' && url.searchParams.get('parentId') === specialsSeasonId)
          return Response.json({ Items: [specialEp] });
        return Response.json({ Items: [] });
      },
    },
  );
  const showDefault = await jellyfin.queueItems({ type: 'show', id: showId, includeSpecials: false });
  assert.deepEqual(
    showDefault.map(item => item.id),
    [regularEp.Id],
  );
  const specialsSeason = await jellyfin.queueItems({
    type: 'season',
    id: specialsSeasonId,
    includeSpecials: false,
  });
  assert.deepEqual(
    specialsSeason.map(item => item.id),
    [specialEp.Id],
  );
});
