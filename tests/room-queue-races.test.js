'use strict';
const { validateSources } = require('../server/sources');
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { currentSignal } = require('../server/operation');
const { Accounts, credentialVault } = require('../server/accounts');
const { Hub } = require('../server/core');
const { Watch } = require('../server/watch');
const { wireRooms } = require('./helpers/live-room');

const turn = () => new Promise(setImmediate);
async function roomFixture({ disk = false } = {}) {
  const directory = disk ? fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-room-lifecycle-')) : undefined;
  const file = directory && path.join(directory, 'accounts.sqlite'),
    vault = credentialVault();
  const registry = new Accounts(file, vault);
  const creator = registry.resolve('discord', '111111111111111111', 'Creator').id;
  const actor = {
    userId: creator,
    name: 'Creator',
    watchViewerId: randomUUID(),
  };
  const hub = new Hub({ ownerId: '111111111111111111' }, []);
  hub.access = { isMember: () => true, refresh: async () => true };
  const events = [],
    stopped = [];
  const plex = {
    json: async () => ({ machineIdentifier: 'race-fixture' }),
    prepare: async id => ({
      id,
      kind: 'plex',
      provider: plex,
      duration: 100,
      title: 'Video ' + id,
      type: 'movie',
      resources: new Map(),
    }),
    stop: async media => {
      if (media) {
        stopped.push(media);
        events.push('stop:' + media.id);
      }
    },
    close: async () => {
      events.push('provider-closed');
    },
  };
  const watch = wireRooms(hub, plex, new Watch(hub, plex, undefined, registry));
  clearInterval(watch.roomState.timer);
  const id = await watch.roomState.create(actor, { name: 'Writer race' }),
    room = watch.rooms.get(id);
  watch.join(room, actor, actor.watchViewerId, { alive: async () => true, quality: 'direct' });
  assert.equal(
    (await hub.dispatch(actor, { roomId: id, action: 'media.load', args: { mediaId: '100', quality: 'direct' } }))
      .status,
    'applied',
  );
  await watch.roomState.queue.add(id, creator, {
    serverId: 'race-fixture',
    mediaId: '101',
    type: 'movie',
    title: 'Video 101',
    duration: 100,
  });
  return {
    registry,
    watch,
    hub,
    room,
    id,
    actor,
    plex,
    events,
    stopped,
    file,
    vault,
    async cleanup() {
      await watch.close().catch(() => {});
      hub.close();
      await registry.close();
      if (directory) {
        assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(directory).startsWith('uburoom-room-lifecycle-'));
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}
async function fixture(t) {
  const f = await roomFixture();
  const { registry, watch, hub, room, id, actor } = f;
  room.position = 80;
  room.changedAt = watch.clock.now();
  room.initialGate = false;
  room.manualPaused = true;
  room.state.paused = true;
  const originalFlush = registry.flush.bind(registry);
  let release;
  const held = new Promise(resolve => {
    release = resolve;
  });
  registry.flush = async () => {
    await held;
    await originalFlush();
  };
  const transition = hub.dispatch(actor, { roomId: id, action: 'media.next' });
  const deadline = Date.now() + 1500;
  while (!room.transition?.commit) {
    assert.ok(Date.now() < deadline, 'Transition did not reach writer');
    await turn();
  }
  t.after(async () => {
    release();
    registry.flush = originalFlush;
    await transition;
    await f.cleanup();
  });
  return {
    registry,
    watch,
    hub,
    room,
    id,
    actor,
    transition,
    release,
  };
}

test('viewer expiry during a queue commit cannot checkpoint old media onto the new occurrence', async t => {
  const f = await fixture(t);
  assert.equal(f.watch.roomState.queue.current(f.id).mediaId, '101');
  assert.equal(f.room.media.id, '100', 'live adoption waits for the writer');
  f.room.viewers.get(f.actor.watchViewerId).at = Date.now() - 10001;
  f.watch.review(f.room);
  await turn();
  f.release();
  await f.transition;
  await Promise.allSettled([...f.watch.roomState.pending]);
  const record = f.watch.roomState.store.get(f.id),
    current = f.watch.roomState.queue.current(f.id);
  assert.equal(record.bookmark.mediaId, '101');
  assert.equal(current.position, 0);
  assert.equal(record.bookmark.position, 0);
});

test('stale autoplay retains preload ownership until cancellation cleans up every prepared output', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  await f.watch.roomState.queue.completeCurrent(f.id);
  f.watch.unloadQueueMedia(f.room);
  f.room.manualPaused = false;
  await f.watch.startAutoplayCountdown(f.room);
  const countdown = f.room.autoplayCountdown,
    preload = f.room.preload;
  await preload.source;
  await turn();
  const outputs = await Promise.all(preload.viewers.values());
  assert.equal(outputs.length, 1);
  f.watch.join(f.room, f.actor, randomUUID(), { alive: async () => true, quality: 'direct' });
  const result = await f.hub.dispatch(
    { ...f.actor, watchQueueAdvance: countdown },
    { roomId: f.id, action: 'media.next' },
  );
  assert.equal(result.status, 'unavailable');
  assert.equal(f.room.preload, preload, 'rejection cannot detach ownership before a cleanup scope exists');
  f.watch.cancelAutoplay(f.room);
  await f.watch.drainMedia(f.room);
  assert.equal(f.stopped.filter(media => media === preload.media).length, 1);
  for (const output of outputs) assert.equal(f.stopped.filter(media => media === output.media).length, 1);
  assert.equal(f.room.preload, undefined);
});

test('orderly shutdown captures final progress and restart intent before detaching, after pending checkpoints', async t => {
  const f = await roomFixture({ disk: true });
  t.after(() => f.cleanup());
  f.room.position = 25;
  f.room.changedAt = f.watch.clock.now();
  f.room.initialGate = false;
  f.room.state.paused = true;
  await f.watch.roomState.save(f.room);
  const flush = f.registry.flush.bind(f.registry);
  let release, entered;
  const held = new Promise(resolve => {
      release = resolve;
    }),
    started = new Promise(resolve => {
      entered = resolve;
    });
  f.registry.flush = async () => {
    entered();
    await held;
    return flush();
  };
  const previous = f.watch.roomState.save(f.room);
  await started;
  f.room.position = 80;
  f.room.changedAt = f.watch.clock.now();
  f.room.startAt = undefined;
  f.room.state.paused = false;
  f.room.manualPaused = false;
  const closing = f.watch.close();
  try {
    await turn();
    assert.equal(f.events.includes('provider-closed'), false, 'the final checkpoint still owns storage');
  } finally {
    release();
    f.registry.flush = flush;
  }
  await previous;
  await closing;
  await f.registry.flush();
  await f.registry.close();
  const restarted = new Accounts(f.file, f.vault);
  try {
    const record = new (require('../server/room-store').RoomStore)(restarted).get(f.id);
    assert.ok(record.bookmark.position >= 80 && record.bookmark.position < 81);
    assert.equal(
      restarted.db.prepare("SELECT position FROM watch_queue_entries WHERE roomId=? AND state='current'").get(f.id)
        .position,
      record.bookmark.position,
    );
    assert.equal(record.liveState.wasPlaying, true);
    assert.deepEqual(record.liveState.viewers, [f.actor.userId]);
    assert.deepEqual(Object.keys(record.liveState).sort(), ['viewers', 'wasPlaying']);
    assert.equal(restarted.identity('discord', '111111111111111111').userId, f.actor.userId);
    assert.equal(restarted.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    await restarted.close();
  }
});

test('shutdown cancels preparation and waits for late output cleanup before closing the provider', async t => {
  const f = await roomFixture();
  let release, entered, signal;
  const held = new Promise(resolve => {
      release = resolve;
    }),
    started = new Promise(resolve => {
      entered = resolve;
    });
  const prepare = f.plex.prepare;
  f.plex.prepare = async (...args) => {
    if (args[0] === '101') {
      signal = currentSignal();
      entered();
      await held;
    }
    return prepare(...args);
  };
  t.after(async () => {
    release();
    await f.cleanup();
  });
  const transition = f.hub.dispatch(f.actor, { roomId: f.id, action: 'media.next' });
  await started;
  let closed = false;
  const closing = f.watch.close().then(() => {
    closed = true;
  });
  await turn();
  assert.equal(signal.aborted, true);
  assert.equal(closed, false);
  assert.equal(f.events.includes('provider-closed'), false);
  release();
  assert.equal((await transition).status, 'unavailable');
  await closing;
  assert.ok(f.events.indexOf('stop:101') < f.events.indexOf('provider-closed'));
  assert.equal(f.watch.roomState.queue.current(f.id).mediaId, '100');
  assert.equal(f.watch.mediaWork.size, 0);
});

test('shutdown drains an unfinished preload and bounds a provider that ignores cancellation', async t => {
  const f = await roomFixture({ disk: true });
  let release, entered;
  const held = new Promise(resolve => {
      release = resolve;
    }),
    started = new Promise(resolve => {
      entered = resolve;
    });
  const prepare = f.plex.prepare;
  f.plex.prepare = async (...args) => {
    if (args[0] === '101') {
      entered();
      await held;
    }
    return prepare(...args);
  };
  t.after(async () => {
    release();
    await Promise.allSettled([...f.watch.mediaWork].map(work => work.promise));
    await f.cleanup();
  });
  await f.watch.roomState.queue.completeCurrent(f.id);
  f.watch.unloadQueueMedia(f.room);
  f.room.manualPaused = false;
  await f.watch.startAutoplayCountdown(f.room);
  await started;
  f.watch.mediaDrainMs = 30;
  await assert.rejects(f.watch.close(), error => error.name === 'TimeoutError');
  assert.equal(f.events.includes('provider-closed'), true, 'deadline failure still closes the available subsystems');
  assert.equal(f.watch.reporting.reporters[0].closed, true);
  release();
  await Promise.allSettled([...f.watch.mediaWork].map(work => work.promise));
  await f.watch.drainMedia();
  assert.equal(f.watch.roomState.queue.current(f.id), null, 'a late preload cannot adopt or consume the next entry');
  assert.equal(f.stopped.filter(media => media.id === '101').length, 1);
});

test('a final checkpoint failure still closes provider/reporting and the application database', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-app-lifecycle-'));
  const app = require('../server/app').createApp({
    publicUrl: 'https://localhost',
    ownerId: '111111111111111111',
    guildId: 'guild',
    channels: ['commands'],
    sources: validateSources([{ id: 'plex', type: 'plex', url: 'http://127.0.0.1:32400', token: 'fixture' }]),
    accountFile: path.join(directory, 'accounts.sqlite'),
    credentialKeyFile: path.join(directory, 'original.key'),
  });
  t.after(async () => {
    await app.close().catch(() => {});
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('uburoom-app-lifecycle-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  app.access.connect({ isMember: () => true, refresh: async () => true });
  const userId = app.registry.resolve('discord', '111111111111111111', 'Fixture').id;
  const actor = { userId, name: 'Fixture' };
  const id = await app.watch.roomState.create(actor, { keepEmpty: true });
  app.watch.join(app.watch.rooms.get(id), actor, randomUUID(), { alive: async () => true });
  await Promise.all([...app.watch.roomState.pending]);
  await app.registry.flush();
  const before = app.registry.db.prepare('SELECT * FROM watch_rooms WHERE id=?').get(id);
  app.registry.db.exec(
    "CREATE TRIGGER fail_checkpoint BEFORE UPDATE OF bookmark ON watch_rooms BEGIN SELECT RAISE(ABORT,'Injected final checkpoint failure'); END",
  );
  await assert.rejects(app.close(), /Injected final checkpoint failure/);
  const disk = new (require('node:sqlite').DatabaseSync)(path.join(directory, 'accounts.sqlite'));
  try {
    assert.deepEqual(
      disk.prepare('SELECT * FROM watch_rooms WHERE id=?').get(id),
      before,
      'failed final snapshot rolls back live-state/touch writes before the bookmark',
    );
  } finally {
    disk.close();
  }
  assert.equal(app.watch.reporting.reporters[0].closed, true);
  assert.equal(app.watch.roomState.stopped, true);
  assert.throws(() => app.registry.db.prepare('SELECT 1'), /not open|closed/i);
});

test('shutdown waits for a pending queue commit and the resulting final room save', async t => {
  const f = await fixture(t);
  let closed = false;
  const closing = f.watch.close().then(() => {
    closed = true;
  });
  await turn();
  assert.equal(closed, false, 'shutdown must retain the database and Plex runtime until the queue transition is saved');
  f.release();
  await closing;
  assert.equal(f.watch.rooms.size, 0);
  assert.equal(f.watch.roomState.store.get(f.id).bookmark.mediaId, '101');
});

test('Play next inserts a distinct occurrence in one revision without changing playback', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  const queue = f.watch.roomState.queue;
  const version = f.room.mediaVersion;
  const before = queue.list(f.id);
  const item = before.items[0];
  const add = () =>
    f.hub.dispatch(f.actor, {
      roomId: f.id,
      action: 'queue.add',
      args: { item, playNext: true, expectedRevision: before.queueRevision },
    });
  const result = await add();
  assert.equal(result.status, 'applied');
  assert.equal(result.queueRevision, before.queueRevision + 1);
  assert.notEqual(result.added.id, item.id);
  assert.notEqual((await add()).status, 'applied');
  assert.deepEqual(
    queue.list(f.id).items.map(row => [row.id, row.rank]),
    [
      [result.added.id, 0],
      [item.id, 1],
    ],
  );
  assert.equal(f.room.mediaVersion, version);
});

test('Undo shuffle restores the exact live order once and cannot overwrite a later queue edit', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  const queue = f.watch.roomState.queue;
  const command = (action, expectedRevision) =>
    f.hub.dispatch(f.actor, { roomId: f.id, action, args: { expectedRevision } });
  const first = queue.list(f.id).items[0];
  await queue.add(f.id, f.actor.userId, first);
  const version = f.room.mediaVersion;
  const before = queue.list(f.id);
  const ids = () => queue.list(f.id).items.map(item => item.id);
  const original = ids();
  const shuffled = await command('queue.shuffle', before.queueRevision);
  assert.equal(shuffled.undoable, true);
  assert.deepEqual(ids(), [...original].reverse());
  const restored = await command('queue.undoShuffle', shuffled.queueRevision);
  assert.equal(restored.status, 'applied');
  assert.deepEqual(ids(), original);
  assert.notEqual((await command('queue.undoShuffle', restored.queueRevision)).status, 'applied');
  const again = await command('queue.shuffle', restored.queueRevision);
  const later = await queue.add(f.id, f.actor.userId, first);
  assert.notEqual((await command('queue.undoShuffle', again.queueRevision)).status, 'applied');
  assert.notEqual((await command('queue.undoShuffle', later.queueRevision)).status, 'applied');
  assert.deepEqual(ids(), [original[1], original[0], later.added.id]);
  assert.equal(f.room.mediaVersion, version);
});

test('Undo restores cleared queue and history with original IDs, rejects stale edits and leaves playback alone', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  const queue = f.watch.roomState.queue;
  const command = (action, args = {}) =>
    f.hub.dispatch(f.actor, {
      roomId: f.id,
      action,
      args: { expectedRevision: queue.summary(f.id).queueRevision, ...args },
    });
  const pending = () => queue.list(f.id).items;
  const history = () => queue.history(f.id).items;
  const item = pending()[0];
  await queue.add(f.id, f.actor.userId, item);
  await queue.add(f.id, f.actor.userId, item);
  const before = pending();
  const version = f.room.mediaVersion;
  assert.equal((await command('queue.clear')).undoable, true);
  assert.equal(pending().length, 0);
  assert.equal((await command('queue.undoEdit')).status, 'applied');
  assert.deepEqual(pending(), before);
  assert.equal(f.room.mediaVersion, version);
  assert.notEqual((await command('queue.undoEdit')).status, 'applied');
  assert.equal((await command('queue.skipTo', { entryId: before[2].id })).status, 'applied');
  const prior = history();
  assert.ok(prior.length >= 2);
  assert.equal((await command('queue.remove', { entryId: prior[1].id, role: 'history' })).undoable, true);
  assert.equal((await command('queue.undoEdit')).status, 'applied');
  assert.deepEqual(history(), prior);
  assert.equal((await command('queue.history.clear')).undoable, true);
  assert.equal(history().length, 0);
  assert.equal((await command('queue.undoEdit')).status, 'applied');
  assert.deepEqual(history(), prior);
  await command('queue.history.clear');
  await queue.add(f.id, f.actor.userId, item);
  assert.notEqual((await command('queue.undoEdit')).status, 'applied');
  assert.equal(history().length, 0);
});

test('undo restores only the removed upcoming occurrence at the original revision and rank', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  const queue = f.watch.roomState.queue;
  const command = (action, args) => f.hub.dispatch(f.actor, { roomId: f.id, action, args });
  const first = queue.list(f.id).items[0];
  await queue.add(f.id, f.actor.userId, { ...first, position: 12 });
  const before = queue.list(f.id);
  const remove = () =>
    command('queue.remove', {
      entryId: first.id,
      role: 'upcoming',
      expectedRevision: queue.summary(f.id).queueRevision,
    });
  const removed = await remove();
  assert.equal(removed.undoable, true);
  const undo = { entryId: first.id, expectedRevision: removed.queueRevision };
  assert.notEqual((await command('queue.undoRemove', { ...undo, entryId: before.items[1].id })).status, 'applied');
  assert.equal((await command('queue.undoRemove', undo)).status, 'applied');
  const rows = page => page.items.map(({ id, rank, position }) => ({ id, rank, position }));
  assert.deepEqual(rows(queue.list(f.id)), rows(before));
  assert.notEqual((await command('queue.undoRemove', undo)).status, 'applied');
  const again = await remove();
  await queue.add(f.id, f.actor.userId, first);
  assert.notEqual(
    (await command('queue.undoRemove', { ...undo, expectedRevision: again.queueRevision + 1 })).status,
    'applied',
  );
  assert.ok(!queue.getEntry(first.id));
});

test('a failed undo leaves the queue alone and can be retried once it works', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  const queue = f.watch.roomState.queue;
  const revision = () => queue.summary(f.id).queueRevision;
  const command = (action, args = {}) =>
    f.hub.dispatch(f.actor, { roomId: f.id, action, args: { expectedRevision: revision(), ...args } });
  const first = queue.list(f.id).items[0];
  await queue.add(f.id, f.actor.userId, first);
  const lineup = () => [queue.current(f.id)?.mediaId, ...queue.list(f.id).items.map(item => item.id)];
  const failWrite = () => t.mock.method(queue.registry, 'transaction', () => assert.fail('write failed'));
  const failLoad = () => t.mock.method(f.hub, 'mediaFor', async () => assert.fail('media server timed out'));
  const edits = [
    ['queue.remove', { entryId: first.id, role: 'upcoming' }, 'queue.undoRemove', { entryId: first.id }, failWrite],
    ['queue.clear', {}, 'queue.undoEdit', {}, failWrite],
    ['queue.shuffle', {}, 'queue.undoShuffle', {}, failWrite],
    [
      'queue.remove',
      { entryId: queue.current(f.id).id, role: 'current', advance: false },
      'queue.undoEdit',
      {},
      failLoad,
    ],
  ];
  for (const [action, args, undoAction, undoArgs, fail] of edits) {
    const before = lineup();
    assert.equal((await command(action, args)).undoable, true, action);
    const edited = lineup();
    const undo = { ...undoArgs, expectedRevision: revision() };
    const failure = fail();
    assert.notEqual((await command(undoAction, undo)).status, 'applied', action);
    assert.ok(failure.mock.callCount() > 0, action);
    failure.mock.restore();
    assert.deepEqual(lineup(), edited, action);
    assert.equal(revision(), undo.expectedRevision, action);
    assert.equal((await command(undoAction, undo)).status, 'applied', action);
    assert.deepEqual(lineup(), before, action);
    // Success advanced the revision, so neither the old request nor a current one repeats it.
    assert.notEqual((await command(undoAction, undo)).status, 'applied', action);
    assert.notEqual((await command(undoAction, undoArgs)).status, 'applied', action);
    assert.deepEqual(lineup(), before, action);
  }
});

test('upcoming-role remove is rejected once the entry becomes current, while explicit current remove succeeds', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  const upcoming = f.watch.roomState.queue.list(f.id).items[0];
  assert.equal(upcoming.mediaId, '101');
  // Advance so B (101) becomes the current playing entry.
  assert.equal((await f.hub.dispatch(f.actor, { roomId: f.id, action: 'media.next' })).status, 'applied');
  assert.equal(f.watch.roomState.queue.current(f.id).id, upcoming.id);
  const currentRev = f.watch.roomState.queue.summary(f.id).queueRevision;

  // A stale Upcoming-row remove targeting B with role: 'upcoming' must be rejected even with current revision.
  const staleRes = await f.hub.dispatch(f.actor, {
    roomId: f.id,
    action: 'queue.remove',
    args: {
      entryId: upcoming.id,
      role: 'upcoming',
      expectedRevision: currentRev,
    },
  });
  assert.equal(staleRes.status, 'failed');
  assert.match(staleRes.message || '', /now playing/i);
  assert.equal(f.watch.roomState.queue.current(f.id).id, upcoming.id, 'current playback stays intact');

  // Explicit Now Playing removal (no upcoming role) still removes the current item.
  const currentRes = await f.hub.dispatch(f.actor, {
    roomId: f.id,
    action: 'queue.remove',
    args: {
      entryId: upcoming.id,
      advance: false,
      expectedRevision: currentRev,
    },
  });
  assert.equal(currentRes.status, 'applied');
  assert.equal(f.watch.roomState.queue.current(f.id), null);
  assert.equal(currentRes.undoable, true);
  const undo = await f.hub.dispatch(f.actor, {
    roomId: f.id,
    action: 'queue.undoEdit',
    args: { expectedRevision: currentRes.queueRevision },
  });
  assert.equal(undo.status, 'applied', undo.message);
  assert.equal(f.watch.roomState.queue.current(f.id).mediaId, upcoming.mediaId);
  assert.equal(f.room.manualPaused, true);
});

test('room listing bounds active-room concurrency, preserves order, and drops rooms changed mid-check', async t => {
  const f = await roomFixture();
  t.after(() => f.cleanup());
  f.watch.roomState.limits.maxOpen = 10;
  f.hub.config.roomLimits = { maxOpen: 10 };
  const ids = [f.id];
  for (let i = 2; i <= 6; i++) {
    ids.push(await f.watch.roomState.create(f.actor, { name: 'Room ' + i }));
  }
  let inFlight = 0,
    peak = 0;
  const origCanView = f.watch.canView.bind(f.watch);
  f.watch.canView = async (room, actor) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 15));
    if (room.roomId === ids[2]) {
      // Simulate room 2 closing while other rooms are still being checked.
      f.watch.rooms.delete(ids[1]);
    }
    try {
      return await origCanView(room, actor);
    } finally {
      inFlight--;
    }
  };
  const listed = await f.watch.list(f.actor);
  assert.ok(peak >= 2 && peak <= 3, `expected bounded concurrency 2..3, got ${peak}`);
  assert.deepEqual(
    listed.map(r => r.id),
    ids.filter(id => id !== ids[1]),
    'preserves active room order and omits room closed mid-list',
  );
});
