'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PassThrough } = require('node:stream');
const { mediaStream } = require('../server/http/watch/stream');
const { normalizeConfig } = require('../server/config');
const { MediaProviders } = require('../server/media-providers');
const { LocalIndex, token } = require('../server/sources/folders/library-index');
const { localProvider } = require('../server/sources/folders/provider');

function folder(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of files) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), '');
  }
  return dir;
}

test('a library lists every folder it names, and a file keeps its id when its folder moves', async t => {
  const first = folder(t, ['Heat (1995)/Heat.mkv', 'Alien.mp4']),
    second = folder(t, ['Heat (1995)/Heat.mkv', 'Old/Metropolis.mkv']);
  const warnings = [];
  const index = new LocalIndex([{ id: 'film', name: 'Film', paths: [first, second] }], {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  await index.refresh();
  const entries = index.list('film');
  assert.deepEqual(entries.map(entry => entry.relative).sort(), [
    'Alien.mp4',
    'Heat (1995)/Heat.mkv',
    'Old/Metropolis.mkv',
  ]);
  // The same place in two folders is one file, taken from the first folder listed.
  const heat = index.get(token('film', 'Heat (1995)/Heat.mkv'));
  assert.equal(heat.path, path.join(first, 'Heat (1995)', 'Heat.mkv'));
  assert.match(warnings.join('\n'), /1 files at the same place/);
  // A file's id names its library and place, never the drive, so moving a folder keeps queues and resume positions.
  const moved = new LocalIndex([{ id: 'film', name: 'Film', paths: [second] }]);
  await moved.refresh();
  assert.equal(moved.get(heat.token).path, path.join(second, 'Heat (1995)', 'Heat.mkv'));
});

test('release names list as films, sorted without their article, unless the library keeps file names', async t => {
  const films = folder(t, [
    'The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv',
    '65.2023.2160p.UHD.BluRay.x265-B0MBARDiERS.mkv',
    'Heat (1995)/movie.mkv',
  ]);
  const index = new LocalIndex([
    { id: 'film', name: 'Film', paths: [films] },
    { id: 'raw', name: 'Raw', paths: [films], parseNames: false },
  ]);
  await index.refresh();
  assert.deepEqual(
    index.list('film').map(entry => [entry.title, entry.year]),
    [
      ['65', 2023],
      ['Heat', 1995],
      ['The Matrix', 1999],
    ],
  );
  assert.deepEqual(
    index.list('raw').map(entry => [entry.title, entry.year]),
    [
      ['65 2023 2160p UHD BluRay x265-B0MBARDiERS', 0],
      ['The Matrix 1999 1080p BluRay x264-GROUP', 0],
      ['movie', 0],
    ],
  );
});

test('a folder that cannot be read leaves the library its other folders', async t => {
  const present = folder(t, ['Alien.mp4']);
  const index = new LocalIndex([{ id: 'film', name: 'Film', paths: [path.join(present, 'missing'), present] }], {
    logger: { warn() {} },
  });
  await index.refresh();
  assert.deepEqual(
    index.list('film').map(entry => entry.relative),
    ['Alien.mp4'],
  );
});

test('a scan publishes all libraries together and keeps an upload arriving during the scan', async t => {
  const films = folder(t, ['One.mkv', 'Three.mkv']);
  const absent = path.join(films, 'missing');
  let duringScan;
  const index = new LocalIndex(
    [
      { id: 'film', name: 'Film', paths: [films] },
      { id: 'other', name: 'Other', paths: [absent] },
    ],
    { logger: { warn: () => duringScan?.() } },
  );
  t.after(() => index.close());
  await index.refresh();
  const old = index.get(token('film', 'One.mkv'));
  await index.probe(old, fs.statSync(old.path), async () => ({ duration: 30 }));
  fs.writeFileSync(old.path, 'replaced');
  fs.unlinkSync(path.join(films, 'Three.mkv'));
  const upload = {
    ...old,
    token: token('film', 'Two.mkv'),
    title: 'Two',
    sortTitle: 'Two',
    relative: 'Two.mkv',
    path: path.join(films, 'Two.mkv'),
  };
  // The missing second root reports a warning after the first library has crossed the worker boundary.
  duringScan = () => {
    assert.equal(index.get(old.token), old);
    assert.deepEqual(
      index.list('film').map(entry => entry.title),
      ['One', 'Three'],
    );
    fs.writeFileSync(upload.path, 'new');
    index.insertEntry(upload, { duration: 42 }, fs.statSync(upload.path));
  };
  await index.refresh(true);
  assert.deepEqual(
    index.list('film').map(entry => entry.title),
    ['One', 'Two'],
  );
  assert.equal(index.get(upload.token), upload);
  assert.equal(index.known(upload).duration, 42);
  assert.equal(index.known(index.get(old.token)), undefined);
  assert.equal(index.libraryBytes('film'), 11);
  fs.unlinkSync(upload.path);
  duringScan = () => {
    void index.close();
  };
  await assert.rejects(index.refresh(true), { name: 'AbortError' });
  assert.equal(index.get(upload.token), upload, 'discard the partial scan on shutdown');
});

test('folder rescans share one task across readers and ignore nested directory links', async t => {
  const films = folder(t, ['Ten.mkv']);
  const elsewhere = folder(t, ['Unlisted.mkv']);
  fs.symlinkSync(elsewhere, path.join(films, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const index = new LocalIndex([{ id: 'film', name: 'Film', paths: [films] }]);
  t.after(() => index.close());
  let publications = 0;
  index.onScanned = () => publications++;
  const { runOperation } = require('../server/operation');
  const controller = new AbortController();
  const first = runOperation(controller.signal, () => index.refresh());
  const second = index.refresh();
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  await second;
  assert.equal(publications, 1);
  assert.deepEqual(
    index.list('film').map(entry => entry.title),
    ['Ten'],
  );
});

function fileProxy() {
  const { stream } = mediaStream({
    watch: { pipeline: { hlsPool: { response() {} } } },
    validGrant: async () => true,
    json(res, status, data) {
      res.writeHead(status);
      res.end(JSON.stringify(data));
    },
  });
  return async (media, range, method = 'GET') => {
    const res = new PassThrough();
    res.writeHead = (status, headers) => Object.assign(res, { status, headers });
    await stream({ method, headers: { range } }, res, { media }, 'start');
    return {
      status: res.status,
      headers: new Headers(res.headers),
      body: Buffer.concat(await res.toArray()).toString(),
    };
  };
}

test('a folder grant checks same-size replacements on later ranges and the first fallback from saved bytes', async t => {
  const films = folder(t, ['Film.mkv']);
  const file = path.join(films, 'Film.mkv');
  fs.writeFileSync(file, 'abcdefgh');
  const { LocalMedia } = require('../server/sources/folders/provider');
  const local = new LocalMedia([{ id: 'film', name: 'Film', paths: [films] }], { pipeline: { av1: {} } });
  t.after(() => local.close());
  t.mock.method(local, 'probe', async () => ({ video: {}, streams: [], duration: 60 }));
  const prepared = async () => {
    const { media } = await local.source(token('film', 'Film.mkv'));
    return { ...media, format: 'file', start: media.sourceStart };
  };
  const active = await prepared();
  const saved = await prepared();
  const proxy = fileProxy();
  assert.equal((await proxy(active, 'bytes=0-3')).body, 'abcd');
  fs.writeFileSync(file, '12345678');
  fs.utimesSync(file, 1700000000, 1700000000);
  assert.equal((await proxy(active, 'bytes=4-7')).status, 412);
  assert.equal((await proxy(saved, 'bytes=4-7')).status, 412);
  assert.equal((await proxy(active, undefined, 'HEAD')).status, 412);
  assert.equal((await proxy(await prepared(), 'bytes=4-7')).body, '5678');
});

test('the file proxy hides and pins a strong source validator for the lifetime of a prepared file', async () => {
  let etag = '"private-path-v1"';
  const provider = {
    request: async () => new Response('abcd', { status: 206, headers: { etag, 'content-range': 'bytes 0-3/8' } }),
  };
  const media = { format: 'file', start: 'https://example.invalid/file', provider };
  const proxy = fileProxy();
  const first = await proxy(media, 'bytes=0-3');
  const opaque = first.headers.get('etag');
  assert.match(opaque, /^"o-[\da-f]{32}"$/);
  assert.equal((await proxy(media, 'bytes=0-3')).headers.get('etag'), opaque);
  etag = '"private-path-v2"';
  assert.equal((await proxy(media, 'bytes=0-3')).status, 412);
  assert.equal((await proxy({ ...media }, 'bytes=0-3')).status, 206);
  etag = 'W/"weak"';
  assert.equal((await proxy({ ...media }, 'bytes=0-3')).headers.has('etag'), false);
});

test('a selected sidecar and its resources follow the same file across folder rescans', async t => {
  const films = folder(t, ['Film.mkv', 'Film.fr.srt']);
  const english = path.join(films, 'Film.en.srt');
  const german = path.join(films, 'Film.de.srt');
  fs.writeFileSync(english, 'Hello');
  const { LocalMedia } = require('../server/sources/folders/provider');
  const local = new LocalMedia([{ id: 'film', name: 'Film', paths: [films] }], { pipeline: { av1: {} } });
  t.after(() => local.close());
  t.mock.method(local, 'probe', async () => ({ video: {}, streams: [], duration: 60 }));
  const id = token('film', 'Film.mkv');
  const source = async subtitleId =>
    (await local.source(id, undefined, { subtitleId, subtitleIntent: { language: 'en' } })).media;
  const selected = (await source()).selection.subtitle;
  const { text, data } = selected.resources;
  assert.equal(await (await local.request(text)).text(), 'Hello');

  fs.writeFileSync(german, 'Hallo');
  await local.index.refresh(true);
  assert.equal(await (await local.request(text)).text(), 'Hello');
  const afterInsert = await source(selected.id);
  assert.equal(afterInsert.selection.subtitle.language, 'en');
  assert.deepEqual(afterInsert.selection.subtitle.resources, selected.resources);
  const added = afterInsert.tracks.subtitles.find(track => track.language === 'de');
  assert.equal(await (await local.request(added.resources.text)).text(), 'Hallo');

  fs.unlinkSync(german);
  await local.index.refresh(true);
  assert.equal((await source(selected.id)).selection.subtitle.language, 'en');
  assert.equal(await (await local.request(data)).text(), 'Hello');
  await assert.rejects(local.request(added.resources.text), { status: 404 });

  // French is still available, but cannot take the place of the missing English file.
  fs.unlinkSync(english);
  await local.index.refresh(true);
  await assert.rejects(local.request(text), { status: 404 });
  await assert.rejects(local.request(data), { status: 404 });
  await assert.rejects(source(selected.id), /track does not belong/);
});

test('Media Home lists folder libraries before scanning their files', async t => {
  const films = folder(t, ['Alien.1979.mkv']);
  const provider = localProvider({
    source: { id: 'local', libraries: [{ id: 'film', name: 'Film', paths: [films], type: 'movies' }] },
    pipeline: {},
  });
  const providers = new MediaProviders([provider]);
  t.after(() => providers.close());
  const scan = t.mock.method(provider.root.index, 'scan');

  const home = await providers.libraries({});
  assert.deepEqual(
    home.items.map(({ id, title, serverId }) => ({ id, title, serverId })),
    [{ id: 'film', title: 'Film', serverId: 'folders:local' }],
  );
  assert.equal(scan.mock.callCount(), 0);

  const [listing, shelves] = await Promise.all([provider.root.browse({ section: 'film' }), providers.shelves({})]);
  assert.equal(scan.mock.callCount(), 1, 'browsing and Recently added share the cold scan');
  assert.deepEqual(
    listing.items.map(item => item.title),
    ['Alien'],
  );
  assert.deepEqual(
    shelves.recentlyAdded.map(item => item.title),
    ['Alien'],
  );
});

test('folders sources take a list of folders, resolved beside the config, each used once', () => {
  const base = path.resolve(os.tmpdir(), 'uburoom-base');
  const library = paths => ({
    sources: [{ id: 'local', type: 'folders', libraries: [{ id: 'film', name: 'Film', paths }] }],
  });
  assert.deepEqual(normalizeConfig(library(['films', 'more']), { base, discoverTools: false }).sources[0].libraries, [
    {
      id: 'film',
      name: 'Film',
      paths: [path.join(base, 'films'), path.join(base, 'more')],
      parseNames: true,
      type: 'movies',
    },
  ]);
  const plain = {
    sources: [
      { id: 'local', type: 'folders', libraries: [{ id: 'home', name: 'Home', paths: ['home'], parse_names: false }] },
    ],
  };
  assert.equal(normalizeConfig(plain, { base, discoverTools: false }).sources[0].libraries[0].parseNames, false);
  assert.throws(
    () =>
      normalizeConfig(
        {
          sources: [
            {
              id: 'local',
              type: 'folders',
              libraries: [{ id: 'home', name: 'Home', paths: ['home'], parse_names: 'yes' }],
            },
          ],
        },
        { base, discoverTools: false },
      ),
    /parse_names/,
  );
  for (const paths of [[], 'films', [''], Array(17).fill('x')])
    assert.throws(() => normalizeConfig(library(paths), { base, discoverTools: false }), /paths/);
  assert.throws(
    () =>
      normalizeConfig(
        { sources: [{ id: 'local', type: 'folders', libraries: [{ id: 'film', name: 'Film', path: 'films' }] }] },
        { base, discoverTools: false },
      ),
    /paths/,
  );
  assert.throws(
    () => normalizeConfig(library(['F:/Film', 'f:/film']), { base, platform: 'win32', discoverTools: false }),
    /repeat a folder/,
  );
});

test('Recently added lists local videos newest first, by when each file arrived', async t => {
  const films = folder(t, ['Old.mkv']);
  const old = new Date(Date.now() - 86400000);
  fs.utimesSync(path.join(films, 'Old.mkv'), old, old);
  await new Promise(resolve => setTimeout(resolve, 30));
  fs.writeFileSync(path.join(films, 'New.mkv'), '');
  const { LocalMedia } = require('../server/sources/folders/provider');
  const local = new LocalMedia([{ id: 'film', name: 'Film', paths: [films] }], { pipeline: {} });
  t.after(() => local.close());
  const recent = await local.recentlyAdded();
  assert.deepEqual(
    recent.map(item => item.title),
    ['New', 'Old'],
  );
  assert.ok(recent[0].addedAt >= recent[1].addedAt && recent[0].addedAt > 1e9, 'seconds since 1970, like Plex');
});

test('a local library sorts by release year, date added and title, and filters by year', async t => {
  const films = folder(t, ['Heat.1995.mkv', 'Alien.1979.mkv', 'Arrival.2016.mkv', 'Home video.mkv']);
  const { LocalMedia } = require('../server/sources/folders/provider');
  const local = new LocalMedia([{ id: 'film', name: 'Film', paths: [films] }], { pipeline: {} });
  t.after(() => local.close());
  const titles = async query => (await local.browse({ section: 'film', ...query })).items.map(item => item.title);
  assert.deepEqual(await titles({}), ['Alien', 'Arrival', 'Heat', 'Home video']);
  // A video without a year goes last whichever way the years run.
  assert.deepEqual(await titles({ sort: 'year', order: 'asc' }), ['Alien', 'Heat', 'Arrival', 'Home video']);
  assert.deepEqual(await titles({ sort: 'year', order: 'desc' }), ['Arrival', 'Heat', 'Alien', 'Home video']);
  assert.deepEqual(await titles({ year: '1995' }), ['Heat']);
  assert.deepEqual(await local.filters('film'), {
    genres: [],
    years: ['2016', '1995', '1979'].map(year => ({ id: year, title: year })),
  });
  await assert.rejects(local.browse({ section: 'film', year: 'nineteen' }), /Invalid library query/);
  assert.equal((await local.browse({})).items[0].filters, true);
});

test('shared folder probes outlive one cancelled reader and reject obsolete file versions', async t => {
  const { runOperation, currentSignal } = require('../server/operation');
  const films = folder(t, ['Original.mp4']);
  const index = new LocalIndex([{ id: 'film', name: 'Film', paths: [films] }]);
  t.after(() => index.close());
  await index.refresh();
  const [entry] = index.list('film');
  fs.utimesSync(entry.path, 1700000000, 1700000000);
  const original = fs.statSync(entry.path);
  const started = Promise.withResolvers(),
    first = Promise.withResolvers();
  let calls = 0;
  const probe = async () => {
    calls++;
    started.resolve(currentSignal());
    return first.promise;
  };
  const cancel = new AbortController();
  const abandoned = runOperation(cancel.signal, () => index.probe(entry, original, probe));
  const needed = index.probe(entry, original, probe);
  const signal = await started.promise;
  cancel.abort();
  await assert.rejects(abandoned, { name: 'AbortError' });
  assert.equal(signal.aborted, false, 'another consumer still needs the probe');
  assert.equal(calls, 1);
  // A replacement with identical length and mtime still has a different identity.
  const previous = path.join(films, 'previous');
  fs.renameSync(entry.path, previous);
  fs.writeFileSync(entry.path, '');
  fs.utimesSync(entry.path, original.atime, original.mtime);
  const replaced = fs.statSync(entry.path);
  assert.equal(replaced.mtimeMs, original.mtimeMs);
  const current = await index.probe(entry, replaced, async () => ({ duration: 90 }));
  first.resolve({ duration: 30 });
  await assert.rejects(needed, /changed/);
  assert.equal(index.known(entry), current);
  assert.equal(await index.probe(entry, replaced, probe), current);
  assert.equal(calls, 1);
});

test('bulk folder inspection skips chosen ids, omits unreadable files and preserves episode order', async t => {
  const { LocalMedia } = require('../server/sources/folders/provider');
  const shows = folder(t, [
    'Pilot.S01E01.mp4',
    'Pilot.S01E02.mp4',
    'Pilot.S01E03.mp4',
    'Pilot.S01E04.mp4',
    'Pilot.S00E05.mp4',
  ]);
  const local = new LocalMedia([{ id: 'tv', name: 'TV', type: 'shows', paths: [shows] }], { pipeline: {} });
  t.after(() => local.close());
  await local.index.refresh();
  const [show] = local.index.shows('tv');
  const inspected = [];
  const complete = Promise.withResolvers();
  local.probe = async file => {
    const n = Number(path.basename(file).match(/E(\d+)/)[1]);
    inspected.push(n);
    if (n === 2) throw new Error('Unreadable');
    if (n === 3) await complete.promise;
    if (n === 4) complete.resolve();
    return { duration: n * 100 };
  };
  const items = await local.queueItems({ type: 'show', id: show.token, exclude: id => id === show.episodes[0].token });
  assert.deepEqual(inspected.sort(), [2, 3, 4]);
  assert.deepEqual(
    items.map(item => [item.index, item.duration]),
    [
      [3, 300],
      [4, 400],
    ],
  );
  assert.deepEqual(await local.queueItems({ type: 'show', id: show.token, exclude: () => true }), []);
  assert.equal(inspected.length, 3);
});

test('a shows library groups episodes into shows and seasons in playing order', async t => {
  const tv = folder(t, [
    'Show (2005)/Season 1/Show.S01E02.Second.1080p.mkv',
    'Show (2005)/Season 1/Show.S01E01.Pilot.1080p.mkv',
    'Show (2005)/Season 2/01 - Return.mkv',
    'Show (2005)/Specials/Behind the scenes.mkv',
    'Other.Show.S01E01.720p.mkv',
  ]);
  const { LocalMedia } = require('../server/sources/folders/provider');
  const local = new LocalMedia([{ id: 'tv', name: 'TV', paths: [tv], type: 'shows' }], { pipeline: {} });
  t.after(() => local.close());
  const [library] = (await local.browse({})).items;
  assert.equal(library.mediaType, 'show');
  const shows = (await local.browse({ section: 'tv' })).items;
  assert.deepEqual(
    shows.map(item => [item.type, item.title, item.year, item.count, item.episodeCount]),
    [
      ['show', 'Other Show', undefined, 1, 1],
      ['show', 'Show', 2005, 3, 4],
    ],
  );
  const seasons = (await local.browse({ parent: shows[1].id })).items;
  assert.deepEqual(
    seasons.map(item => [item.type, item.title, item.count]),
    [
      ['season', 'Season 1', 2],
      ['season', 'Season 2', 1],
      ['season', 'Specials', 1],
    ],
  );
  const episodes = (await local.browse({ parent: seasons[0].id })).items;
  assert.deepEqual(
    episodes.map(item => [item.type, item.title, item.index, item.seasonIndex, item.subtitle]),
    [
      ['episode', 'Pilot', 1, 1, 'Show · Season 1 · Episode 1'],
      ['episode', 'Second', 2, 1, 'Show · Season 1 · Episode 2'],
    ],
  );
  assert.equal(episodes[0].showId, shows[1].id);
  assert.equal(episodes[0].parentId, seasons[0].id);
  // An episode steps to its neighbours across seasons, Specials left out.
  const second = await local.details(episodes[1].id).catch(error => error);
  assert.ok(second instanceof Error, 'empty fixture files cannot be read as video');
  assert.deepEqual(local.neighbors(local.index.get(episodes[1].id)), {
    previous: { id: episodes[0].id, title: 'Pilot', index: 1, seasonIndex: 1 },
    next: {
      id: (await local.browse({ parent: seasons[1].id })).items[0].id,
      title: 'Return',
      index: 1,
      seasonIndex: 2,
    },
  });
  // A whole show queues in playing order, without its Specials unless asked.
  local.described = async () => ({ info: {} });
  assert.deepEqual(
    (await local.queueItems({ type: 'show', id: shows[1].id })).map(item => item.title),
    ['Pilot', 'Second', 'Return'],
  );
  assert.deepEqual(
    (await local.queueItems({ type: 'show', id: shows[1].id, includeSpecials: true })).map(item => item.title),
    ['Pilot', 'Second', 'Return', 'Behind the scenes'],
  );
  // A new episode shows in Recently added as its show, once.
  assert.deepEqual((await local.recentlyAdded()).map(item => [item.type, item.title]).sort(), [
    ['show', 'Other Show'],
    ['show', 'Show'],
  ]);
  assert.ok(await local.allows(shows[1].id), 'a show is visible like its episodes');
});

test('filmName, sortTitle and episodeName handle ambiguous years, editions, folder fallback and specials', () => {
  const { filmName, sortTitle, episodeName } = require('../server/sources/folders/names');
  const film = (file, folderName = '', alone = false) => filmName(file, folderName, alone, { latestYear: 2026 });
  assert.deepEqual(film('2049.mkv'), { title: '2049' });
  assert.deepEqual(film('2019.mkv'), { title: '2019' });
  assert.deepEqual(film('2019 Christmas.mp4'), { title: '2019 Christmas' });
  assert.deepEqual(film('Blade Runner (1982) {edition-The Final Cut} {imdb-tt0083658}.mkv'), {
    title: 'Blade Runner',
    year: 1982,
    edition: 'The Final Cut',
  });
  assert.deepEqual(film('movie.mkv', 'Heat (1995)', true), { title: 'Heat', year: 1995 });
  assert.deepEqual(film('movie.mkv', 'Heat (1995)', false), { title: 'movie' });
  assert.deepEqual(film('Heat {edition-Director}.mkv', 'Heat (1995)', true), {
    title: 'Heat',
    year: 1995,
    edition: 'Director',
  });
  assert.equal(sortTitle('A Quiet Place'), 'Quiet Place');
  assert.equal(sortTitle('Theodore'), 'Theodore');
  assert.equal(sortTitle('The'), 'The');

  const ep = (file, folders = []) => episodeName(file, folders, { latestYear: 2026 });
  assert.deepEqual(ep('03 - Pilot.mkv', ['Show', 'Season 2']), { show: 'Show', season: 2, episode: 3, title: 'Pilot' });
  assert.deepEqual(ep('The.Office.US.s02e03e04.720p.mkv', ['The Office (US)']), {
    show: 'The Office (US)',
    season: 2,
    episode: 3,
    title: '',
  });
  assert.deepEqual(ep('Show 1x05 Name.avi'), { show: 'Show', season: 1, episode: 5, title: 'Name' });
  assert.deepEqual(ep('Extras.mkv', ['Show', 'Specials']), { show: 'Show', season: 0, title: 'Extras' });
  assert.deepEqual(ep('Doctor.Who.2005.S01E01.Rose.mkv'), {
    show: 'Doctor Who',
    year: 2005,
    season: 1,
    episode: 1,
    title: 'Rose',
  });
});
