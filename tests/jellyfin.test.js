'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Jellyfin } = require('../server/sources/jellyfin/provider');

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
