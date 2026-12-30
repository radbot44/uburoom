'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Accounts, credentialVault } = require('../server/accounts');
const { RoomStore } = require('../server/room-store');
const { RoomQueue, MAX_PENDING } = require('../server/room-queue');
const { queueRemainingSeconds } = require('../shared/queue-rules.mjs');

test('the queue action describes whether the first title will play, stay paused or be staged', async () => {
  const { queueAddLabel } = await import('../web/watch-controls.js');
  const live = { durable: true, autoplay: { enabled: true } };
  assert.equal(queueAddLabel(live), 'Add and play');
  assert.equal(queueAddLabel({ ...live, autoplay: { enabled: false } }), 'Add paused');
  assert.equal(queueAddLabel({ ...live, staging: true }), 'Add to lineup');
  assert.equal(queueAddLabel({ ...live, mediaId: 'first' }), 'Add to queue');
  assert.equal(queueAddLabel({ ...live, hasNext: true }), 'Add to queue');
  assert.equal(queueAddLabel({ ...live, queueSummary: { mystery: { count: 2 } } }), 'Add to queue');
  assert.equal(queueAddLabel({ ...live, autoplay: { enabled: true, countdown: {} } }), 'Add to queue');
});

test('finish estimates include resume positions and countdowns and require known runtimes', () => {
  const current = { duration: 1200, position: 300 };
  const upcoming = [{ duration: 1800, position: 120 }, { duration: 900 }];
  assert.equal(queueRemainingSeconds(current, []), 900);
  assert.equal(queueRemainingSeconds(current, upcoming), 3500);
  assert.equal(queueRemainingSeconds({ duration: 0 }, upcoming), null);
  assert.equal(queueRemainingSeconds(current, [...upcoming, { duration: 0 }]), null);
  assert.equal(queueRemainingSeconds({ duration: 1200, position: 1201 }, []), null);
});

function fixture(t, { disk = false, defaults, isAdmin } = {}) {
  const directory = disk ? fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-queue-test-')) : undefined;
  const file = directory && path.join(directory, 'accounts.sqlite'),
    vault = credentialVault();
  let registry = new Accounts(file, vault);
  let store = new RoomStore(registry, { defaults, isAdmin });
  let queue = new RoomQueue(registry, store);

  const creator = registry.resolve('discord', '111111111111111111', 'Creator').id;
  const host = registry.resolve('plex', '101', 'Host').id;
  const viewer = registry.resolve('discord', '222222222222222222', 'Viewer').id;

  t.after(async () => {
    await Promise.resolve(registry.close()).catch(() => {});
    if (directory) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  return {
    get registry() {
      return registry;
    },
    get store() {
      return store;
    },
    get queue() {
      return queue;
    },
    creator,
    host,
    viewer,
    file,
    async restart() {
      await registry.close();
      registry = new Accounts(file, vault);
      store = new RoomStore(registry, { defaults, isAdmin });
      queue = new RoomQueue(registry, store);
    },
  };
}

const sampleItem = (n = 1) => ({
  serverId: 'plex-server-1',
  mediaId: String(100 + n),
  type: 'episode',
  title: `Episode ${n}`,
  parentTitle: 'Season 1',
  grandparentTitle: 'Great Show',
  duration: 1800,
  thumb: `/library/metadata/${100 + n}/thumb`,
});

test('explicit source versions round-trip through current queue, checkpoint and disk restart', async t => {
  const f = fixture(t, { disk: true });
  const room = await f.store.create(f.creator);
  await f.queue.playNow(room.id, f.creator, { ...sampleItem(), mediaId: '123:456' });
  await f.queue.add(room.id, f.creator, sampleItem(2));
  const saved = f.store.get(room.id);
  assert.equal(saved.bookmark.mediaId, '123:456');
  await f.store.checkpoint(room.id, saved.checkpointRevision, { ...saved.bookmark, position: 45 });
  await f.restart();
  assert.equal(f.store.get(room.id).bookmark.mediaId, '123:456');
  assert.equal(f.store.get(room.id).bookmark.position, 45);
  assert.equal(f.queue.current(room.id).mediaId, '123:456');
  assert.equal(f.queue.list(room.id).total, 1);
  assert.equal(f.queue.list(room.id).items[0].title, 'Episode 2');
  await assert.rejects(f.queue.playNow(room.id, f.creator, { ...sampleItem(), mediaId: '123:456:789' }));
  assert.equal(f.store.get(room.id).bookmark.mediaId, '123:456');
});

test('permission to append does not let a viewer put a new item ahead of the queue', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator);
  await f.store.edit(room.id, f.creator, room.revision, {
    action: 'permissions',
    role: 'viewer',
    permissions: { addQueue: true, editQueue: false },
  });
  const first = await f.queue.add(room.id, f.viewer, sampleItem(1));
  await assert.rejects(
    f.queue.add(room.id, f.viewer, sampleItem(2), { playNext: true, expectedRevision: first.queueRevision }),
    /Room queue permission required/,
  );
  assert.equal(f.queue.summary(room.id).next.id, first.added.id);
  assert.equal(f.queue.summary(room.id).queueRevision, first.queueRevision);
});

test('add appends to queue, updates queueRevision, and rejects exceeding MAX_PENDING', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator, { name: 'Queue Room' });
  await assert.rejects(f.queue.add(room.id, f.viewer, sampleItem(1)), /Room queue permission required/);
  await f.store.edit(room.id, f.creator, room.revision, { action: 'host.add', userId: f.host });

  const added1 = await f.queue.add(room.id, f.creator, sampleItem(1));
  assert.equal(added1.added.rank, 0);
  assert.equal(added1.added.title, 'Episode 1');
  assert.equal(added1.queueRevision, 1);

  const added2 = await f.queue.add(room.id, f.host, sampleItem(2), { expectedRevision: 1 });
  assert.equal(added2.added.rank, 1);
  assert.equal(added2.added.title, 'Episode 2');
  assert.equal(added2.queueRevision, 2);

  const list = f.queue.list(room.id);
  assert.equal(list.total, 2);
  assert.equal(list.items[0].id, added1.added.id);
  assert.equal(list.items[1].id, added2.added.id);

  // Stale expectedRevision rejected
  await assert.rejects(f.queue.add(room.id, f.creator, sampleItem(3), { expectedRevision: 1 }), /Queue changed/);
});

test('move reindexes pending items transactionally and rejects stale queueRevision', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator);
  const e1 = (await f.queue.add(room.id, f.creator, sampleItem(1))).added;
  const e2 = (await f.queue.add(room.id, f.creator, sampleItem(2))).added;
  const e3 = (await f.queue.add(room.id, f.creator, sampleItem(3))).added;

  // Stale revision rejects
  await assert.rejects(f.queue.move(room.id, f.creator, e3.id, 0, 1), /Queue changed/);

  // Move e3 (currently at rank 2) to rank 0 with correct revision (3)
  const moved = await f.queue.move(room.id, f.creator, e3.id, 0, 3);
  assert.equal(moved.queueRevision, 4);

  const list = f.queue.list(room.id);
  assert.equal(list.items[0].id, e3.id);
  assert.equal(list.items[0].rank, 0);
  assert.equal(list.items[1].id, e1.id);
  assert.equal(list.items[1].rank, 1);
  assert.equal(list.items[2].id, e2.id);
  assert.equal(list.items[2].rank, 2);
});

test('remove deletes entry, reindexes remaining, and rejects stale queueRevision', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator);
  const e1 = (await f.queue.add(room.id, f.creator, sampleItem(1))).added;
  const e2 = (await f.queue.add(room.id, f.creator, sampleItem(2))).added;
  const e3 = (await f.queue.add(room.id, f.creator, sampleItem(3))).added;

  const res = await f.queue.remove(room.id, f.creator, e2.id, 3);
  assert.equal(res.removed, e2.id);
  assert.equal(res.queueRevision, 4);

  const list = f.queue.list(room.id);
  assert.equal(list.total, 2);
  assert.equal(list.items[0].id, e1.id);
  assert.equal(list.items[0].rank, 0);
  assert.equal(list.items[1].id, e3.id);
  assert.equal(list.items[1].rank, 1);
});

test('playNow interrupts current item, saves progress in history, and sets new current', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator);

  // Play item 1
  const p1 = await f.queue.playNow(room.id, f.creator, sampleItem(1));
  assert.equal(p1.current.title, 'Episode 1');
  assert.equal(p1.previous, null);
  assert.equal(f.queue.current(room.id).id, p1.current.id);

  // Play item 2 while item 1 is at 450s
  const p2 = await f.queue.playNow(room.id, f.creator, sampleItem(2), 450);
  assert.equal(p2.current.title, 'Episode 2');
  assert.equal(p2.previous.id, p1.current.id);

  // Check history
  const history = f.queue.history(room.id);
  assert.equal(history.total, 1);
  assert.equal(history.items[0].id, p1.current.id);
  assert.equal(history.items[0].outcome, 'interrupted');
  assert.equal(history.items[0].position, 450);

  // Check room bookmark updated
  const storedRoom = f.store.get(room.id);
  assert.equal(storedRoom.bookmark.title, 'Episode 2');
});

test('next advances pending to current, archives old current with outcome, and reindexes pending', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator);
  const e1 = (await f.queue.add(room.id, f.creator, sampleItem(1))).added;
  const e2 = (await f.queue.add(room.id, f.creator, sampleItem(2))).added;

  // First advance to next (nothing was playing yet)
  const n1 = await f.queue.next(room.id, f.creator);
  assert.equal(n1.current.id, e1.id);
  assert.equal(n1.previous, null);

  const remaining = f.queue.list(room.id);
  assert.equal(remaining.total, 1);
  assert.equal(remaining.items[0].id, e2.id);
  assert.equal(remaining.items[0].rank, 0);

  // Advance to next while e1 was playing at 1800s (completed)
  const n2 = await f.queue.next(room.id, f.creator, { currentPosition: 1800, outcome: 'completed' });
  assert.equal(n2.current.id, e2.id);
  assert.equal(n2.previous.id, e1.id);

  const hist = f.queue.history(room.id);
  assert.equal(hist.total, 1);
  assert.equal(hist.items[0].id, e1.id);
  assert.equal(hist.items[0].outcome, 'completed');
  assert.equal(hist.items[0].position, 1800);
});

test('previous restarts current if position >= 5s, otherwise replays history as fresh occurrence', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator);
  await f.queue.add(room.id, f.creator, sampleItem(1));
  await f.queue.add(room.id, f.creator, sampleItem(2));

  // Advance to item 1, then item 2
  await f.queue.next(room.id, f.creator);
  await f.queue.next(room.id, f.creator, { currentPosition: 1750, outcome: 'completed' });

  // Now current is item 2.
  // 1. Position = 10s (>= 5s): restarts current
  const r1 = await f.queue.previous(room.id, f.creator, 10);
  assert.equal(r1.action, 'restart');
  assert.equal(r1.position, 0);
  assert.equal(f.queue.current(room.id).title, 'Episode 2');

  // 2. Position = 2s (< 5s): replays item 1 from history as fresh occurrence!
  const r2 = await f.queue.previous(room.id, f.creator, 2);
  assert.equal(r2.action, 'replayed');
  assert.equal(r2.current.title, 'Episode 1');
  assert.notEqual(r2.current.id, r1.current.id); // New occurrence UUID!
  assert.equal(r2.current.state, 'current');

  // Episode 2 should now be in history as interrupted at 2s
  const hist = f.queue.history(room.id);
  assert.equal(hist.total, 2);
  assert.equal(hist.items[0].title, 'Episode 2');
  assert.equal(hist.items[0].outcome, 'interrupted');
});

test('historyReplay consumes the selected history row, preserves the interrupted video and persists a fresh occurrence', async t => {
  const f = fixture(t, { disk: true });
  const room = await f.store.create(f.creator);
  await f.queue.playNow(room.id, f.creator, sampleItem(1));
  await f.queue.playNow(room.id, f.creator, sampleItem(2), 600); // archives item 1 at 600s

  const hist = f.queue.history(room.id);
  const item1HistId = hist.items[0].id;
  assert.equal(hist.items[0].position, 600);

  // Resume item 1
  const resumed = await f.queue.historyReplay(room.id, f.creator, item1HistId, { resume: true });
  assert.equal(resumed.replayed.title, 'Episode 1');
  assert.notEqual(resumed.replayed.id, item1HistId); // Fresh UUID
  assert.equal(resumed.replayed.position, 600);
  assert.equal(f.queue.getEntry(item1HistId), null);
  assert.equal(f.queue.history(room.id).total, 1);
  assert.equal(f.queue.history(room.id).items[0].title, 'Episode 2');
  await assert.rejects(
    f.queue.historyReplay(room.id, f.creator, item1HistId, { resume: true }),
    /History entry unavailable/,
  );

  // Start over item 2
  const item2Hist = f.queue.history(room.id).items[0];
  const restarted = await f.queue.historyReplay(room.id, f.creator, item2Hist.id, { resume: false });
  assert.equal(restarted.replayed.title, 'Episode 2');
  assert.equal(restarted.replayed.position, 0);
  assert.equal(f.queue.getEntry(item2Hist.id), null);
  await f.restart();
  assert.equal(f.queue.current(room.id).id, restarted.replayed.id);
  assert.equal(f.queue.history(room.id).total, 1);
  assert.equal(f.queue.history(room.id).items[0].title, 'Episode 1');
});

test('Go back restores newer history and current ahead of pending items with fresh identities and durable order', async t => {
  const f = fixture(t, { disk: true }),
    room = await f.store.create(f.creator);
  const first = (await f.queue.playNow(room.id, f.creator, sampleItem(1))).current;
  const target = (await f.queue.playNow(room.id, f.creator, sampleItem(2), 200)).current;
  const newer = (await f.queue.playNow(room.id, f.creator, sampleItem(3), 300)).current;
  const current = (await f.queue.playNow(room.id, f.creator, sampleItem(4), 400)).current;
  const pending = (await f.queue.add(room.id, f.creator, sampleItem(5))).added;
  const revision = f.queue.summary(room.id).queueRevision;
  await assert.rejects(f.queue.historyReplay(room.id, f.viewer, target.id, { restore: true }), /permission required/);
  await assert.rejects(
    f.queue.historyReplay(room.id, f.creator, target.id, { restore: true, expectedRevision: revision - 1 }),
    /Queue changed/,
  );
  const result = await f.queue.historyReplay(room.id, f.creator, target.id, {
    restore: true,
    expectedRevision: revision,
  });
  assert.equal(result.replayed.title, 'Episode 2');
  assert.equal(result.replayed.position, 300);
  assert.notEqual(result.replayed.id, target.id);
  const next = f.queue.list(room.id).items;
  assert.deepEqual(
    next.map(item => item.title),
    ['Episode 3', 'Episode 4', 'Episode 5'],
  );
  assert.deepEqual(
    next.map(item => item.rank),
    [0, 1, 2],
  );
  assert.deepEqual(
    next.map(item => item.position),
    [0, 0, 0],
  );
  assert.notEqual(next[0].id, newer.id);
  assert.notEqual(next[1].id, current.id);
  assert.equal(next[2].id, pending.id);
  assert.deepEqual(
    f.queue.history(room.id).items.map(item => item.id),
    [first.id],
  );
  await f.restart();
  assert.deepEqual(
    f.queue.list(room.id).items.map(item => item.id),
    next.map(item => item.id),
  );
  assert.equal(f.queue.current(room.id).id, result.replayed.id);
});

test('Go back capacity failures are atomic and completed targets restart from zero', async t => {
  const f = fixture(t),
    room = await f.store.create(f.creator);
  const target = (await f.queue.playNow(room.id, f.creator, sampleItem(1))).current;
  await f.queue.completeCurrent(room.id);
  await f.queue.playNow(room.id, f.creator, sampleItem(2));
  await f.queue.addBulk(
    room.id,
    f.creator,
    Array.from({ length: MAX_PENDING }, (_, i) => sampleItem(i + 3)),
  );
  const revision = f.queue.summary(room.id).queueRevision;
  await assert.rejects(
    f.queue.historyReplay(room.id, f.creator, target.id, { restore: true }),
    /exceed the queue limit/,
  );
  assert.equal(f.queue.summary(room.id).queueRevision, revision);
  assert.equal(f.queue.current(room.id).title, 'Episode 2');
  assert.equal(f.queue.history(room.id).items[0].id, target.id);
  await f.queue.clear(room.id, f.creator, revision);
  const result = await f.queue.historyReplay(room.id, f.creator, target.id, { restore: true });
  assert.equal(result.replayed.position, 0);
  assert.equal(f.queue.list(room.id).items[0].title, 'Episode 2');
});

test('bulk append deduplicates active occurrences, filters only completed room history and preserves rewatch identities', async t => {
  const f = fixture(t),
    room = await f.store.create(f.creator);
  const first = (await f.queue.playNow(room.id, f.creator, sampleItem(1))).current;
  await f.queue.add(room.id, f.creator, sampleItem(2));
  await f.queue.next(room.id, f.creator, { outcome: 'completed' });
  await f.queue.add(room.id, f.creator, sampleItem(3));
  const server = sampleItem(1).serverId;
  const selection = f.queue.bulkSelection(room.id, true);
  assert.deepEqual(
    ['101', '102', '103', '104'].map(key => selection.has(server, key)),
    [true, true, true, false],
  );
  assert.equal(selection.has('another-server', '101'), false);
  selection.remember({ serverId: 'source:part', mediaId: '101' });
  assert.equal(selection.has('source', 'part:101'), false, 'the source and item ids are independent');
  assert.equal(f.queue.bulkSelection(room.id, false).has(server, '101'), false);
  const skipped = await f.queue.addBulk(
    room.id,
    f.creator,
    [sampleItem(1), sampleItem(2), sampleItem(3), sampleItem(4), sampleItem(4)],
    { unfinished: true },
  );
  assert.deepEqual(
    skipped.added.map(item => item.mediaId),
    ['104'],
  );
  const rewatch = await f.queue.addBulk(room.id, f.creator, [sampleItem(1)]);
  assert.equal(rewatch.added[0].mediaId, '101');
  assert.notEqual(rewatch.added[0].id, first.id);
  const otherServer = await f.queue.addBulk(room.id, f.creator, [{ ...sampleItem(1), serverId: 'another-server' }], {
    unfinished: true,
  });
  assert.equal(otherServer.added.length, 1);
  await assert.rejects(f.queue.addBulk(room.id, f.viewer, [sampleItem(5)]), /permission/);
  await assert.rejects(f.queue.addBulk(room.id, f.creator, [sampleItem(5)], { expectedRevision: 0 }), /Queue changed/);
});

test('bulk overflow and insertion failures leave all entries and revisions unchanged', async t => {
  const f = fixture(t),
    room = await f.store.create(f.creator);
  await f.queue.addBulk(
    room.id,
    f.creator,
    Array.from({ length: MAX_PENDING - 1 }, (_, index) => sampleItem(index + 1)),
  );
  const revision = f.store.get(room.id).queueRevision;
  await assert.rejects(
    f.queue.addBulk(room.id, f.creator, [sampleItem(500), sampleItem(501)]),
    /Adding 2 items would exceed/,
  );
  assert.equal(f.queue.list(room.id).total, MAX_PENDING - 1);
  assert.equal(f.store.get(room.id).queueRevision, revision);
  await f.queue.clear(room.id, f.creator, revision);
  const before = f.store.get(room.id).queueRevision;
  f.registry.db.exec(
    "CREATE TEMP TRIGGER reject_bulk BEFORE INSERT ON watch_queue_entries WHEN NEW.mediaId = '102' BEGIN SELECT RAISE(ABORT, 'fixture insertion failure'); END",
  );
  await assert.rejects(
    f.queue.addBulk(room.id, f.creator, [sampleItem(1), sampleItem(2)]),
    /fixture insertion failure/,
  );
  assert.equal(f.queue.list(room.id).total, 0);
  assert.equal(f.store.get(room.id).queueRevision, before);
});

test('shuffle reorders only pending occurrences with contiguous ranks and current/edit fences', async t => {
  const f = fixture(t),
    room = await f.store.create(f.creator);
  const current = (await f.queue.playNow(room.id, f.creator, sampleItem(1))).current;
  await f.queue.addBulk(room.id, f.creator, [sampleItem(2), sampleItem(3), sampleItem(4)]);
  const before = f.queue.list(room.id);
  f.queue.randomIndex = () => 0;
  const shuffled = await f.queue.shuffle(room.id, f.creator, before.queueRevision);
  const after = f.queue.list(room.id);
  assert.deepEqual(
    after.items.map(item => item.mediaId),
    ['103', '104', '102'],
  );
  assert.deepEqual(
    after.items.map(item => item.rank),
    [0, 1, 2],
  );
  assert.equal(f.queue.current(room.id).id, current.id);
  assert.equal(shuffled.queueRevision, before.queueRevision + 1);
  await assert.rejects(f.queue.shuffle(room.id, f.creator, before.queueRevision), /Queue changed/);
  await assert.rejects(f.queue.shuffle(room.id, f.viewer, shuffled.queueRevision), /permission/);
});

test('remove deletes only the chosen history occurrence with permission and revision checks', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator, { name: 'History removal' });
  const first = (await f.queue.playNow(room.id, f.creator, sampleItem(1))).current;
  const second = (await f.queue.playNow(room.id, f.creator, sampleItem(2))).current;
  const pending = (await f.queue.add(room.id, f.creator, sampleItem(3))).added;
  await assert.rejects(f.queue.remove(room.id, f.viewer, first.id, 3));
  await assert.rejects(f.queue.remove(room.id, f.creator, first.id, 2));
  await assert.rejects(f.queue.remove(room.id, f.creator, second.id, 3));
  await assert.rejects(f.queue.move(room.id, f.creator, first.id, 0, 3));
  await f.queue.remove(room.id, f.creator, first.id, 3);
  assert.equal(f.queue.getEntry(first.id), null);
  assert.equal(f.queue.current(room.id).id, second.id);
  assert.equal(f.queue.pending(room.id)[0].id, pending.id);
  assert.equal(f.queue.summary(room.id).queueRevision, 4);
});

test('explicit current removal clears its bookmark and survives restart with other history and queue intact', async t => {
  const f = fixture(t, { disk: true });
  const room = await f.store.create(f.creator);
  const old = (await f.queue.playNow(room.id, f.creator, sampleItem(1))).current;
  const current = (await f.queue.playNow(room.id, f.creator, sampleItem(2))).current;
  const upcoming = (await f.queue.add(room.id, f.creator, sampleItem(3))).added;
  await assert.rejects(f.queue.remove(room.id, f.creator, current.id, 3), /unavailable/);
  await f.queue.remove(room.id, f.creator, current.id, 3, { allowCurrent: true });
  await f.restart();
  assert.equal(f.queue.current(room.id), null);
  assert.equal(f.store.get(room.id).bookmark, null);
  assert.equal(f.queue.getEntry(current.id), null);
  assert.deepEqual(
    f.queue.pending(room.id).map(item => item.id),
    [upcoming.id],
  );
  assert.deepEqual(
    f.queue.history(room.id).items.map(item => item.id),
    [old.id],
  );
});

test('history trimming preserves completed-item exclusions', async t => {
  const f = fixture(t),
    room = await f.store.create(f.creator),
    corpus = Array.from({ length: 6 }, (_, i) => sampleItem(i + 1));
  f.queue.maxHistory = 1;
  await f.queue.playNow(room.id, f.creator, corpus[0]);
  await f.queue.addBulk(room.id, f.creator, corpus.slice(1, 4));
  await f.queue.next(room.id, f.creator, { outcome: 'completed' });
  await f.queue.next(room.id, f.creator, { outcome: 'completed' });
  await f.queue.next(room.id, f.creator, { outcome: 'completed' });
  assert.equal(f.queue.history(room.id).total, 1);
  const added = await f.queue.addBulk(room.id, f.creator, corpus, { unfinished: true });
  assert.equal(
    added.added.some(item => item.mediaId === corpus[0].mediaId),
    false,
  );
  assert.equal(
    added.added.some(item => item.mediaId === corpus[1].mediaId),
    false,
  );
});

test('configured queues above 100 support bounded pages and moves beyond the old fixed rank limit', async t => {
  const f = fixture(t),
    room = await f.store.create(f.creator);
  f.queue.maxPending = 120;
  const entries = (
    await f.queue.addBulk(
      room.id,
      f.creator,
      Array.from({ length: 110 }, (_, i) => sampleItem(i + 1)),
    )
  ).added;
  const Protocol = require('../shared/room-protocol.mjs');
  const command = Protocol.validate({ action: 'queue.move', args: { entryId: entries[0].id, targetRank: 109 } });
  await f.queue.move(room.id, f.creator, command.args.entryId, command.args.targetRank);
  assert.equal(f.queue.list(room.id, { limit: 100 }).items.length, 100);
  assert.equal(f.queue.list(room.id, { offset: 100, limit: 100 }).items.length, 10);
  assert.equal(f.queue.list(room.id, { offset: 109, limit: 1 }).items[0].id, entries[0].id);
  assert.deepEqual(f.queue.pendingRanks(room.id, entries[0].serverId, entries[0].mediaId), [109]);
  assert.deepEqual(f.queue.pendingRanks(room.id, 'other-server', entries[0].mediaId), []);
  await f.queue.add(room.id, f.creator, entries[0], { playNext: true });
  assert.deepEqual(f.queue.pendingRanks(room.id, entries[0].serverId, entries[0].mediaId), [0, 110]);
  const liveRoom = { epoch: 'open' };
  const before = f.queue.pending(room.id).map(entry => entry.id);
  const shuffled = await f.queue.shuffle(room.id, f.creator, f.queue.summary(room.id).queueRevision, { liveRoom });
  await f.queue.shuffle(room.id, f.creator, shuffled.queueRevision, { liveRoom, undo: true });
  assert.deepEqual(
    f.queue.pending(room.id).map(entry => entry.id),
    before,
  );
});

test('summary entries name their video exactly as queue and history entries do', async t => {
  const f = fixture(t);
  const room = await f.store.create(f.creator);
  for (const n of [1, 2, 3]) await f.queue.add(room.id, f.creator, sampleItem(n));
  await f.queue.next(room.id, f.creator);
  await f.queue.next(room.id, f.creator, { currentPosition: 1800, outcome: 'completed' });
  const summary = f.queue.summary(room.id),
    pending = f.queue.list(room.id).items[0],
    played = f.queue.history(room.id).items[0];
  // The fields a viewer needs to open the video: the server above all, which Now Playing and Next once lacked.
  const video = entry =>
    Object.fromEntries(
      ['serverId', 'mediaId', 'type', 'title', 'parentTitle', 'grandparentTitle', 'thumb', 'duration'].map(key => [
        key,
        entry[key],
      ]),
    );
  assert.deepEqual(video(summary.next), video(pending));
  assert.deepEqual(video(summary.lastHistory), video(played));
  assert.deepEqual(video(summary.current), video(sampleItem(2)));
  assert.equal(summary.current.serverId, 'plex-server-1');
});
