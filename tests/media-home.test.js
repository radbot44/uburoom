'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { Plex } = require('../server/sources/plex/plex');
const { plexProvider } = require('../server/sources/plex/provider');
const { MediaProviders } = require('../server/media-providers');
const { libraryProgress } = require('../shared/library-progress.mjs');
const { initializeSchema } = require('../server/storage');
const { repositories } = require('../server/repositories');

test('room progress matches source and item, with personal progress restored outside the room', () => {
  const item = { id: '1', serverId: 'cabin', duration: 1200, viewOffset: 90 };
  const progress = libraryProgress({
    current: { mediaId: '1', serverId: 'main', position: 700, duration: 1200 },
    history: [{ mediaId: '1', serverId: 'cabin', position: 300, duration: 1200 }],
  });
  assert.equal(progress(item), 300);
  assert.equal(progress({ ...item, serverId: 'main' }), 700);
  assert.equal(libraryProgress()(item), 90);
});

test('the room catalog reads the latest occurrence for only the requested source and title', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initializeSchema(db);
  db.exec(`
    INSERT INTO users(id,name) VALUES('owner','Owner');
    INSERT INTO watch_rooms(id,creatorId,name,visibility,revision,checkpointRevision,createdAt,updatedAt,permissions,lastAccessedAt)
      VALUES('room-a','owner','Room A','public',1,1,0,0,'{}',0), ('room-b','owner','Room B','public',1,1,0,0,'{}',0);
  `);
  const insert = db.prepare(`
    INSERT INTO watch_queue_entries(id,roomId,state,serverId,mediaId,type,title,duration,position,outcome,createdAt,endedAt,updatedAt)
      VALUES(?,?,'history',?,'1','movie','Title',1200,?,?,0,?,?)
  `);
  insert.run('a-first', 'room-a', 'main', 290, 'stopped', 1, 1);
  insert.run('a-latest', 'room-a', 'main', 1200, 'completed', 2, 2);
  insert.run('cabin', 'room-a', 'cabin', 600, 'stopped', 3, 3);
  insert.run('b', 'room-b', 'main', 800, 'stopped', 4, 4);
  const queue = repositories(db).queue;
  const progress = queue.libraryProgress('room-a', [['main', '1']]);
  assert.deepEqual(
    progress.map(row => [row.serverId, row.position, row.outcome]),
    [['main', 1200, 'completed']],
  );
  assert.deepEqual(
    queue.libraryContinue('room-a').map(row => [row.serverId, row.position]),
    [['cabin', 600]],
  );
});

test("Continue watching is only ever a viewer's own Plex progress, never the shared account's", async () => {
  const own = [{ id: '1', title: 'Mine', viewOffset: 120 }],
    shared = [{ id: '2', title: 'Shared account', viewOffset: 60 }];
  const registry = {
    identities: userId => (userId === 'signed-in' ? [{ provider: 'plex', verified: true, subject: 'plex-1' }] : []),
    hasCredential: () => true,
  };
  const plexAuth = {
    forUser: async () => ({ continueWatching: async () => own }),
    fallback: () => ({ continueWatching: async () => shared }),
  };
  const provider = plexProvider({ plex: { configured: true }, registry, plexAuth });
  assert.deepEqual(await provider.continueWatching({ userId: 'signed-in' }), own);
  assert.deepEqual(
    await provider.continueWatching({ userId: 'no-plex' }),
    [],
    'a viewer on the shared fallback sees no Continue watching',
  );
  const noPeople = plexProvider({ plex: { configured: true, continueWatching: async () => shared } });
  assert.deepEqual(await noPeople.continueWatching({ userId: 'anyone' }), [], "one configured token is nobody's own");
});

test('Media Home rows merge every server, newest additions first, each item naming its server', async () => {
  const entry = (serverId, { recent = [], resume, fails } = {}) => ({
    kind: serverId,
    root: { configured: true },
    identity: async () => serverId,
    scopeFor: async () => {
      if (fails) throw new Error('offline');
      return { recentlyAdded: async () => recent };
    },
    ...(resume ? { continueWatching: async () => resume } : {}),
  });
  const providers = new MediaProviders([
    entry('plex-a', {
      recent: [
        { id: 'p1', addedAt: 10 },
        { id: 'p2', addedAt: 30 },
      ],
      resume: [{ id: 'p9' }],
    }),
    entry('jellyfin-b', { recent: [{ id: 'j1', addedAt: 20 }] }),
    entry('plex-c', { fails: true }),
  ]);
  const rows = await providers.shelves({ userId: 'viewer' });
  assert.deepEqual(
    rows.recentlyAdded.map(item => [item.id, item.serverId]),
    [
      ['p2', 'plex-a'],
      ['j1', 'jellyfin-b'],
      ['p1', 'plex-a'],
    ],
  );
  assert.deepEqual(rows.continueWatching, [{ id: 'p9', serverId: 'plex-a' }], 'only providers that know your progress');
});

test('Media Home cross-library search fans out across configured providers and stamps server and library', async () => {
  const makeProvider = (serverId, serverName, sections, fails = false) => ({
    kind: 'plex',
    serverName,
    root: { configured: true },
    identity: async () => serverId,
    scopeFor: async () => {
      if (fails) throw new Error('offline');
      return {
        browse: async query => {
          if (!query.section) return { items: sections.map(s => ({ id: s.id, title: s.title })) };
          const sec = sections.find(s => s.id === query.section);
          const q = String(query.q || '').toLowerCase();
          const items = (sec?.items || []).filter(item => item.title.toLowerCase().includes(q));
          return { items, total: items.length, offset: 0, nextOffset: null };
        },
      };
    },
  });
  const providers = new MediaProviders([
    makeProvider('plex-main', 'VIGRID', [
      { id: '1', title: 'Movies', items: [{ id: '10', title: 'Stalker', year: 1979 }] },
      { id: '2', title: 'Anime', items: [{ id: '20', title: 'Paprika', year: 2006 }] },
    ]),
    makeProvider('local-files', 'Local folders', [
      { id: 'film', title: 'Archive', items: [{ id: '10', title: 'Solaris', year: 1972 }] },
    ]),
    makeProvider('plex-down', 'DOWN', [], true),
  ]);
  const res = await providers.search({ userId: 'viewer' }, { q: 's', sort: 'title', order: 'asc' });
  assert.deepEqual(
    res.items.map(item => [item.title, item.serverId, item.sectionTitle, item.serverName]),
    [
      ['Solaris', 'local-files', 'Archive', 'Local folders'],
      ['Stalker', 'plex-main', 'Movies', 'VIGRID'],
    ],
  );
  assert.equal(res.total, null, 'partial results do not promise an exact total');
  assert.equal(res.nextOffset, null);
  assert.equal(res.partial, true);
  assert.equal(res.unavailableCount, 1);
});

test('Media Home cross-library search paginates past page 1 without replaying initial work and merges providers stably', async () => {
  const seenOffsets = [];
  const makeItems = (prefix, count, startIdx = 0) =>
    Array.from({ length: count }, (_, i) => ({
      id: String(startIdx + i + 1),
      title: `${prefix} ${String(startIdx + i + 1).padStart(3, '0')}`,
    }));
  const sixty = makeItems('Film', 60);
  const singleProvider = {
    kind: 'plex',
    serverName: 'MAIN',
    root: { configured: true },
    identity: async () => 'plex-single',
    scopeFor: async () => ({
      browse: async query => {
        if (!query.section) return { items: [{ id: '1', title: 'Movies' }] };
        const offset = Number(query.offset || 0);
        seenOffsets.push(offset);
        const slice = sixty.slice(offset, offset + 48);
        return {
          items: slice,
          total: sixty.length,
          offset,
          nextOffset: offset + slice.length < sixty.length ? offset + slice.length : null,
        };
      },
    }),
  };
  const providers = new MediaProviders([singleProvider]);
  const p1 = await providers.search({ userId: 'u1' }, { q: 'film', sort: 'title', order: 'asc', offset: 0 });
  assert.equal(p1.items.length, 48);
  assert.equal(p1.total, 60);
  assert.equal(p1.nextOffset, 48);
  assert.equal(p1.partial, false);
  const p2 = await providers.search({ userId: 'u1' }, { q: 'film', sort: 'title', order: 'asc', offset: 48 });
  assert.equal(p2.items.length, 12);
  assert.equal(p2.total, 60);
  assert.equal(p2.nextOffset, null);
  assert.deepEqual(seenOffsets, [0, 48], 'scrolling to page 2 does not replay page 0');

  // Mixed-provider merge across pages has no gaps or duplicates and keeps same item ID from two sources.
  const provAItems = Array.from({ length: 35 }, (_, i) => ({
    id: String(i + 1),
    title: `Match ${String(i * 2 + 1).padStart(3, '0')}`,
  }));
  const provBItems = Array.from({ length: 35 }, (_, i) => ({
    id: String(i + 1),
    title: `Match ${String(i * 2 + 2).padStart(3, '0')}`,
  }));
  const makePaged = (serverId, list) => ({
    kind: 'plex',
    serverName: serverId,
    root: { configured: true },
    identity: async () => serverId,
    scopeFor: async () => ({
      browse: async query => {
        if (!query.section) return { items: [{ id: 's1', title: 'Movies' }] };
        const offset = Number(query.offset || 0);
        const slice = list.slice(offset, offset + 20);
        return {
          items: slice,
          total: list.length,
          offset,
          nextOffset: offset + slice.length < list.length ? offset + slice.length : null,
        };
      },
    }),
  });
  const mixed = new MediaProviders([makePaged('srv-a', provAItems), makePaged('srv-b', provBItems)]);
  const m1 = await mixed.search({ userId: 'u1' }, { q: 'match', sort: 'title', order: 'asc', offset: 0 });
  const m2 = await mixed.search({ userId: 'u1' }, { q: 'match', sort: 'title', order: 'asc', offset: m1.nextOffset });
  assert.equal(m1.items.length, 48);
  assert.equal(m2.items.length, 22);
  assert.equal(m2.nextOffset, null);
  const combined = [...m1.items, ...m2.items];
  const keys = new Set(combined.map(x => `${x.serverId}:${x.id}`));
  assert.equal(keys.size, 70, 'all 70 items present with no gaps or duplicates');
  assert.ok(keys.has('srv-a:1') && keys.has('srv-b:1'), 'same item ID from two sources retained');
});

test('Media Home cross-library search distinguishes failed sections, unsupported sections, partial results, and abort', async () => {
  // All sections fail -> throws (retryable unavailable), never masquerades as 0 matches.
  const allFail = new MediaProviders([
    {
      kind: 'plex',
      serverName: 'BROKEN',
      root: { configured: true },
      identity: async () => 'srv-broken',
      scopeFor: async () => ({
        browse: async query => {
          if (!query.section) return { items: [{ id: '1', title: 'Movies' }] };
          throw new Error('search backend down');
        },
      }),
    },
  ]);
  await assert.rejects(() => allFail.search({ userId: 'u1' }, { q: 'test' }), /search backend down/);

  // Healthy + failed section -> partial: true, total: null.
  // Unsupported section (501) -> skipped cleanly without marking partial.
  const mix = new MediaProviders([
    {
      kind: 'plex',
      serverName: 'MIX',
      root: { configured: true },
      identity: async () => 'srv-mix',
      scopeFor: async () => ({
        browse: async query => {
          if (!query.section)
            return {
              items: [
                { id: 'ok', title: 'Movies' },
                { id: 'bad', title: 'Shows' },
                { id: 'unsup', title: 'Photos' },
              ],
            };
          if (query.section === 'bad') throw new Error('section timeout');
          if (query.section === 'unsup') throw Object.assign(new Error('not supported'), { status: 501 });
          return { items: [{ id: '1', title: 'Alien' }], total: 1, offset: 0, nextOffset: null };
        },
      }),
    },
  ]);
  const partialRes = await mix.search({ userId: 'u1' }, { q: 'alien' });
  assert.equal(partialRes.items.length, 1);
  assert.equal(partialRes.partial, true);
  assert.equal(partialRes.total, null, 'partial results never promise an exact total');

  // Abort signal cancels search cleanly.
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => mix.search({ userId: 'u1' }, { q: 'alien' }, undefined, { signal: ac.signal }),
    err => err.name === 'AbortError',
  );
});

test('Media Home cross-library search reports budget-limited results separately from provider failures and exhaustion', async () => {
  // 25 healthy sections where only section 25 matches -> budget limit reached, never a complete zero.
  const twentyFiveSections = Array.from({ length: 25 }, (_, i) => ({ id: 's' + (i + 1), title: 'Lib ' + (i + 1) }));
  const wideProvider = {
    kind: 'plex',
    serverName: 'WIDE',
    root: { configured: true },
    identity: async () => 'srv-wide',
    scopeFor: async () => ({
      browse: async query => {
        if (!query.section) return { items: twentyFiveSections };
        const items = query.section === 's25' ? [{ id: 'hit', title: 'Hidden Gem' }] : [];
        return { items, total: items.length, offset: 0, nextOffset: null };
      },
    }),
  };
  const wide = new MediaProviders([wideProvider]);
  const wideRes = await wide.search({ userId: 'u1' }, { q: 'hidden' });
  assert.equal(wideRes.items.length, 0);
  assert.equal(wideRes.partial, false, 'healthy sections hitting the fetch cap are not provider failures');
  assert.equal(wideRes.limited, true, 'unsearched section 25 marks the result budget-limited');
  assert.equal(wideRes.total, null);
  assert.equal(wideRes.nextOffset, null);
  const actor = { userId: 'u1' };
  const resume = { q: 'hidden', offset: 0, continuation: wideRes.continuation };
  assert.ok(resume.continuation);
  await assert.rejects(wide.search({ userId: 'u2' }, resume), { status: 409 });
  const resolved = await Promise.all([wide.search(actor, resume), wide.search(actor, resume)]);
  assert.deepEqual(resolved[0], resolved[1]);
  assert.deepEqual(
    resolved[0].items.map(item => item.id),
    ['hit'],
  );
  assert.equal(resolved[0].total, 1);
  assert.equal(resolved[0].limited, false);
  assert.equal(resolved[0].continuation, undefined);

  // Mixed provider failure + budget limit reports both partial and limited separately.
  const failingProvider = {
    kind: 'plex',
    serverName: 'DOWN',
    root: { configured: true },
    identity: async () => 'srv-down',
    scopeFor: async () => {
      throw new Error('offline');
    },
  };
  const mixedWide = new MediaProviders([wideProvider, failingProvider]);
  const mixedRes = await mixedWide.search({ userId: 'u1' }, { q: 'hidden' });
  assert.equal(mixedRes.partial, true);
  assert.equal(mixedRes.unavailableCount, 1);
  assert.equal(mixedRes.limited, true);
  assert.equal(mixedRes.total, null);

  // One healthy section with 481 hits stops at 480 (10 pages) and marks limited: true instead of complete.
  const many = Array.from({ length: 481 }, (_, i) => ({
    id: String(i + 1),
    title: `Hit ${String(i + 1).padStart(3, '0')}`,
  }));
  const deepProvider = new MediaProviders([
    {
      kind: 'plex',
      serverName: 'DEEP',
      root: { configured: true },
      identity: async () => 'srv-deep',
      scopeFor: async () => ({
        browse: async query => {
          if (!query.section) return { items: [{ id: 'm1', title: 'Movies' }] };
          const offset = Number(query.offset || 0);
          const slice = many.slice(offset, offset + 48);
          return {
            items: slice,
            total: many.length,
            offset,
            nextOffset: offset + slice.length < many.length ? offset + slice.length : null,
          };
        },
      }),
    },
  ]);
  let offset = 0,
    last;
  for (let page = 0; page < 10; page++) {
    last = await deepProvider.search({ userId: 'u1' }, { q: 'hit', offset });
    if (page < 9) {
      assert.equal(last.limited, true, 'the bounded candidate set is already known to be truncated');
      assert.equal(last.nextOffset, (page + 1) * 48);
      offset = last.nextOffset;
    }
  }
  assert.equal(last.items.length, 48);
  assert.equal(last.nextOffset, null);
  assert.equal(last.partial, false);
  assert.equal(last.limited, true, 'hitting maxSectionPages marks the result limited');
  assert.equal(last.total, null, 'budget-truncated results never claim a complete total');
});

test('search continuation waits for the final head and can retry a canceled page without losing its place', async () => {
  const sections = Array.from({ length: 25 }, (_, i) => ({ id: String(i + 1), title: `Library ${i + 1}` }));
  const lastSection = Promise.withResolvers();
  let hold = true;
  let lastCalls = 0;
  const providers = new MediaProviders([
    {
      root: { configured: true },
      identity: async () => 'fixture',
      scopeFor: async () => ({
        async browse(query) {
          if (!query.section) return { items: sections };
          if (query.section === '25') {
            lastCalls++;
            lastSection.resolve();
            if (hold) await new Promise(() => {});
          }
          const items =
            query.q === 'empty'
              ? []
              : Array.from({ length: 3 }, (_, i) => ({
                  id: `${query.section}-${i}`,
                  title: query.section === '25' ? `A${i}` : `Z${query.section.padStart(2, '0')}-${i}`,
                }));
          return { items, total: items.length, nextOffset: null };
        },
      }),
    },
  ]);
  const actor = { userId: 'viewer' };
  const first = await providers.search(actor, { q: 'some' });
  assert.deepEqual(first.items, []);
  assert.ok(first.continuation);
  const args = { q: 'some', continuation: first.continuation };
  const controller = new AbortController();
  const canceled = assert.rejects(providers.search(actor, args, undefined, { signal: controller.signal }), {
    name: 'AbortError',
  });
  await lastSection.promise;
  const retry = providers.search(actor, args);
  hold = false;
  controller.abort();
  await canceled;
  const page = await retry;
  assert.equal(lastCalls, 2);
  assert.equal(page.items[0].title, 'A0');
  assert.equal(page.partial, false);
  assert.equal(page.nextOffset, 48);
  const next = await providers.search(actor, { q: 'some', offset: page.nextOffset, continuation: page.continuation });
  assert.equal(next.items.length, 27);
  const titles = [...page.items, ...next.items].map(item => item.title);
  assert.deepEqual(titles, titles.toSorted());
  const empty = await providers.search(actor, { q: 'empty' });
  assert.equal(empty.total, null);
  const exhausted = await providers.search(actor, { q: 'empty', continuation: empty.continuation });
  assert.equal(exhausted.total, 0);
  assert.equal(exhausted.continuation, undefined);
});

test('the Plex catalog reads On Deck and recent additions twenty at a time, keeping progress', async t => {
  const requests = [];
  const episode = {
    ratingKey: '7',
    type: 'episode',
    title: 'Halfway',
    index: 4,
    parentIndex: 2,
    grandparentTitle: 'Show',
    duration: 1800000,
    viewOffset: 900000,
  };
  const plex = new Plex({ url: 'http://127.0.0.1:32400', token: 'fixture-private-token' }, url => {
    requests.push(url.pathname + '?' + url.searchParams.get('X-Plex-Container-Size'));
    return new Response(JSON.stringify({ MediaContainer: { Metadata: [episode] } }));
  });
  t.after(() => plex.close());
  const [resume] = await plex.continueWatching();
  assert.equal(resume.title, 'Halfway');
  assert.equal(resume.viewOffset, 900);
  await plex.recentlyAdded();
  assert.deepEqual(requests, ['/library/onDeck?20', '/library/recentlyAdded?20']);
});

test("a room's Continue watching lists what it left unfinished, newest first, through the viewer's own access", async () => {
  const { roomContinue } = require('../server/watch-operations');
  const row = (mediaId, position, duration, outcome = 'stopped', serverId = 'plex') => ({
    serverId,
    mediaId,
    position,
    duration,
    outcome,
  });
  const rows = [
    row('1', 600, 6000), // newest: unfinished
    row('2', 5, 6000), // barely started
    row('3', 5900, 6000), // past 92%: finished in all but name
    row('4', 3000, 6000, 'completed'),
    row('1', 100, 6000), // an older stop of the same film
    row('5', 1200, 6000), // hidden from this viewer
    row('6', 300, 2400, 'stopped', 'local-media'),
  ];
  const items = await roomContinue(rows, async serverId => ({
    playableItem: async id => {
      if (id === '5') throw Object.assign(new Error('Not yours'), { status: 403 });
      return { id, title: 'Item ' + id, server: serverId };
    },
  }));
  assert.deepEqual(
    items.map(item => [item.id, item.serverId, item.viewOffset]),
    [
      ['1', 'plex', 600],
      ['6', 'local-media', 300],
    ],
  );
});
