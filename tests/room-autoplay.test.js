'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Accounts, credentialVault } = require('../server/accounts');
const { Hub } = require('../server/core');
const { Watch } = require('../server/watch');
const { wireRooms } = require('./helpers/live-room');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Autoplay operation did not settle');
    await delay(5);
  }
}
function gate() {
  let started = false,
    release;
  return {
    get started() {
      return started;
    },
    held: new Promise(resolve => {
      release = resolve;
    }),
    enter: () => {
      started = true;
    },
    release: () => release(),
  };
}

async function fixture(t, { fallback = false } = {}) {
  const registry = new Accounts(undefined, credentialVault());
  const creatorId = registry.resolve('discord', '111111111111111111', 'Creator').id;
  const guestId = registry.resolve('discord', '222222222222222222', 'Host').id;
  const actor = userId => ({
    userId,
    name: userId === creatorId ? 'Creator' : 'Host',
    watchViewerId: randomUUID(),
  });
  const creator = actor(creatorId),
    guest = actor(guestId);
  const hub = new Hub({ ownerId: '111111111111111111' }, []);
  hub.access = { isMember: () => true, refresh: async () => true };
  const stopped = [],
    prepared = [];
  if (fallback)
    hub.config.transcoding = {
      policy: 'override',
      uburoom: true,
      formats: ['av1'],
      fallback: { enabled: true, height: 720, bitrate: 2 },
    };
  const plex = {
    json: async () => ({ machineIdentifier: 'fixture-plex' }),
    prepare: async id => {
      const source = {
        id,
        kind: 'plex',
        provider: plex,
        format: 'file',
        duration: 100,
        title: 'Video ' + id,
        type: 'movie',
        resources: new Map(),
      };
      if (fallback)
        Object.assign(source, {
          sourceStart: 'http://fixture/file',
          sourceKey: id,
          tracks: { audio: [], subtitles: [] },
        });
      prepared.push(source);
      return source;
    },
    stop: async media => {
      if (media) stopped.push(media);
    },
  };
  if (fallback) {
    const { MediaPipeline } = require('../server/media-pipeline');
    const execute = async (_binary, args) =>
      args.includes('-show_entries')
        ? Buffer.from(JSON.stringify({ streams: [{ codec_type: 'video', width: 640, height: 360 }] }))
        : args.includes('pipe:3')
          ? { video: Buffer.alloc(200), audio: Buffer.alloc(100) }
          : Buffer.alloc(200);
    plex.pipeline = new MediaPipeline({ ffmpegPath: 'fixture' }, { execute });
  }
  const watch = wireRooms(hub, plex, new Watch(hub, plex, undefined, registry));
  watch.autoplayDelayMs = 30;
  clearInterval(watch.roomState.timer);
  let controller = creator;
  const id = await watch.roomState.create(creator, { name: 'Autoplay room', keepEmpty: true });
  const room = watch.rooms.get(id),
    queue = watch.roomState.queue,
    store = watch.roomState.store;
  watch.join(room, creator, creator.watchViewerId, { alive: async () => true, quality: 'direct' });
  const command = (action, args, person = controller) =>
    hub.dispatch(person, { roomId: id, action, ...(args ? { args } : {}) });
  assert.equal((await command('media.load', { mediaId: '100', quality: 'direct' })).status, 'applied');
  await watch.prepareViewer(room, creator, creator.watchViewerId);
  const upcoming = [];
  for (const mediaId of ['101', '102'])
    upcoming.push(
      (
        await queue.add(id, creatorId, {
          serverId: 'fixture-plex',
          mediaId,
          type: 'movie',
          title: 'Video ' + mediaId,
          duration: 100,
        })
      ).added,
    );
  assert.equal((await command('media.autoplay.set', { enabled: true })).status, 'applied');
  function playTail() {
    room.position = 96;
    room.changedAt = Date.now();
    room.manualPaused = false;
    room.initialGate = false;
    room.state.paused = false;
    room.pauseAt = room.startAt = undefined;
  }
  playTail();
  let observedAt = Date.now(),
    sequence = 0;
  watch.tracking.now = () => observedAt;
  watch.tracking.clockNow = () => observedAt;
  async function observe(position, state = 'playing', extra = {}) {
    observedAt += 1000;
    sequence++;
    const viewer = room.viewers.get(controller.watchViewerId);
    const data = {
      epoch: room.epoch,
      mediaVersion: room.mediaVersion,
      streamVersion: viewer.streamVersion,
      observationEpoch: viewer.observationEpoch,
      sequence,
      sampleAt: observedAt,
      observedAt,
      position,
      state,
      frames: sequence * 30,
      rate: 1,
      discontinuity: 0,
      ...extra,
    };
    let observed;
    try {
      observed = watch.tracking.observe(room, viewer, controller.watchViewerId, data);
    } catch (e) {
      if (e.name === 'ObservationError' || e.message === 'Invalid or stale playback observation') return;
      throw e;
    }
    await watch.observeEnd(room, viewer, data, observed);
  }
  async function end() {
    for (const position of [96, 97, 98, 99]) await observe(position);
    await observe(100, 'ended');
  }
  const flush = registry.flush.bind(registry);
  t.after(async () => {
    registry.flush = flush;
    delete store.failure;
    watch.tracking.now = Date.now;
    await watch.close();
    hub.close();
    await registry.close();
  });
  return {
    registry,
    hub,
    plex,
    watch,
    room,
    queue,
    store,
    id,
    creator,
    guest,
    upcoming,
    command,
    observe,
    end,
    playTail,
    prepared,
    stopped,
    useController(person) {
      controller = person;
      playTail();
    },
    async hostController() {
      const record = store.get(id);
      watch.roomState.apply(
        room,
        await store.edit(id, creatorId, record.revision, { action: 'host.add', userId: guestId }),
      );
      watch.join(room, guest, guest.watchViewerId, { alive: async () => true, quality: 'direct' });
      await watch.prepareViewer(room, guest, guest.watchViewerId);
      await watch.leave(room, creator, creator.watchViewerId);
      controller = guest;
      playTail();
    },
  };
}

test('subtitle preparation follows the adopted viewer stream and loses access on replacement', async t => {
  const { room, watch, creator } = await fixture(t, { fallback: true });
  const id = creator.watchViewerId;
  const original = room.viewers.get(id).media;
  let transaction, grant;
  t.mock.method(watch.pipeline.subtitleResources, 'prepareSelection', (_av1, media, authorized) => {
    grant = authorized;
  });
  const replacement = await watch.replaceViewer(room, creator, id, async authorized => {
    transaction = authorized;
    return { ...original, requestAss() {} };
  });
  assert.equal(replacement.status, 'applied');
  assert.equal(await transaction(), false, 'the original transaction no longer owns the viewer');
  assert.equal(await grant(), true);
  await watch.replaceViewer(room, creator, id, async () => ({ ...original }));
  assert.equal(await grant(), false, 'a later stream cannot keep this request alive');
});

async function viewerContinues(f) {
  const { watch, room, guest, creator, store, id } = f;
  watch.roomState.apply(
    room,
    await store.edit(id, creator.userId, store.get(id).revision, {
      action: 'permissions',
      role: 'viewer',
      permissions: { continueWithoutHost: true, playPause: true },
    }),
  );
  watch.join(room, guest, guest.watchViewerId, { alive: async () => true, quality: 'direct' });
  await watch.prepareViewer(room, guest, guest.watchViewerId);
  await watch.leave(room, creator, creator.watchViewerId);
  await waitFor(() => room.hostId === guest.userId && !room.state.paused);
  f.useController(guest);
}

test('an automatic host handoff preserves roles and does not credit manual Play or Pause', async t => {
  const f = await fixture(t);
  const journal = f.watch.journal(f.room);
  const before = journal.head;
  await viewerContinues(f);
  const events = journal.since(before);
  assert.deepEqual(
    events
      .filter(e => ['playback.pause', 'playback.play'].includes(e.kind))
      .map(e => [e.kind, e.data.reason, e.actor?.id]),
    [
      ['playback.pause', 'handoff', undefined],
      ['playback.play', 'handoff', undefined],
    ],
  );
  assert.equal(events.find(e => e.kind === 'people.host')?.actor.id, f.guest.userId);
  const leaders = () =>
    f.watch.roomState
      .participants(f.id)
      .filter(person => person.runningPlayback)
      .map(person => [person.id, person.role]);
  assert.deepEqual(leaders(), [[f.guest.userId, 'viewer']]);
  f.watch.join(f.room, f.creator, f.creator.watchViewerId, { alive: async () => true, quality: 'direct' });
  assert.deepEqual(leaders(), [[f.creator.userId, 'creator']]);
  const manual = journal.head;
  assert.equal((await f.command('media.pause', undefined, f.creator)).status, 'applied');
  assert.equal(journal.since(manual).find(e => e.kind === 'playback.pause')?.actor?.id, f.creator.userId);
});

test('a host returning in the final second preserves the continuing viewer’s verified ending', async t => {
  for (const enabled of [true, false]) {
    const f = await fixture(t);
    const { room, watch, creator } = f;
    watch.autoplayDelayMs = 10000;
    if (!enabled) assert.equal((await f.command('media.autoplay.set', { enabled })).status, 'applied');
    await viewerContinues(f);
    for (const position of [96, 97, 98, 99]) await f.observe(position);
    const oldEpoch = room.epoch;
    watch.join(room, creator, creator.watchViewerId, { alive: async () => true, quality: 'direct' });
    assert.equal(room.hostId, creator.userId);
    assert.notEqual(room.epoch, oldEpoch);
    await f.observe(100, 'ended');
    assert.equal(f.queue.history(f.id).total, 1);
    assert.equal(f.queue.history(f.id).items[0].outcome, 'completed');
    assert.equal(f.queue.current(f.id), null);
    assert.equal(!!room.autoplayCountdown, enabled);
    assert.equal(f.queue.pending(f.id).length, 2);
  }
});

test('verified natural ending broadcasts one countdown, atomically archives completion and consumes one upcoming occurrence', async t => {
  const f = await fixture(t, { fallback: true }),
    before = f.queue.current(f.id),
    version = f.room.mediaVersion;
  await f.end();
  const countdown = f.room.autoplayCountdown;
  assert.ok(countdown);
  assert.equal(countdown.nextEntryId, f.upcoming[0].id);
  assert.equal(f.queue.current(f.id), null, 'current entry is completed immediately');
  assert.equal(f.room.media, undefined, 'media is unloaded immediately');
  assert.equal(f.store.get(f.id).bookmark, null, 'bookmark is cleared immediately');
  const snapshot = f.watch.view(f.room, f.creator, f.creator.watchViewerId);
  assert.equal(snapshot.autoplay.countdown.title, 'Video 101');
  assert.equal(snapshot.ending.state, 'countdown');
  assert.equal(snapshot.ending.completed.entryId, before.id);
  assert.equal(snapshot.ending.next.entryId, f.upcoming[0].id);
  await f.observe(100, 'ended');
  assert.equal(f.room.autoplayCountdown, countdown, 'duplicate endings retain one countdown');
  await waitFor(() => f.queue.current(f.id)?.id === f.upcoming[0].id && !f.room.transition);
  assert.notEqual(f.room.mediaVersion, version);
  assert.equal(f.room.media.id, '101');
  assert.equal(f.queue.list(f.id).total, 1);
  const history = f.queue.history(f.id);
  assert.equal(history.total, 1);
  assert.equal(history.items[0].id, before.id);
  assert.equal(history.items[0].outcome, 'completed');
  assert.equal(history.items[0].position, 100);
  assert.equal(f.store.get(f.id).bookmark.mediaId, '101');
  assert.equal(f.store.get(f.id).bookmark.position, 0);
  assert.equal(f.room.autoplayCountdown, undefined);
  // The countdown prepared the viewer's next stream; the switch adopts it instead of starting cold.
  const preloaded = f.prepared.filter(media => media.id === '101');
  assert.equal(preloaded.length, 2, 'one metadata load and one viewer stream, both during the countdown');
  await f.watch.prepareViewer(f.room, f.creator, f.creator.watchViewerId);
  assert.equal(f.room.viewers.get(f.creator.watchViewerId).media, preloaded[1]);
  assert.equal(f.prepared.filter(media => media.id === '101').length, 2, 'no second stream was prepared');
  assert.ok(!f.stopped.includes(preloaded[1]));
  const fallback = f.room.fallbackStream;
  assert.ok(fallback?.media, 'countdown fallback is adopted with its ready chunks');
  const lease = fallback.media.av1Lease;
  assert.equal(lease.released, false);
  f.room.manualPaused = true;
  f.room.state.paused = true;
  f.watch.reconcileFallback(f.room);
  assert.equal(fallback.active, false, 'paused room idles fallback work');
  await f.command('media.load', { mediaId: '102', quality: 'direct' });
  assert.equal(lease.released, true, 'changing the video releases the old fallback');
  f.room.state.paused = false;
  f.watch.reconcileFallback(f.room);
  await waitFor(() => !!f.room.fallbackStream?.media);
  const final = f.room.fallbackStream.media.av1Lease;
  await f.watch.remove(f.id);
  assert.equal(final.released, true, 'closing the room releases its fallback lease');
});

test('Cancel, pause, seek, queue edits and disabling autoplay immediately cancel countdowns without consuming entries', async t => {
  for (const [action, args] of [
    ['media.autoplay.cancel'],
    ['media.pause'],
    ['queue.clear'],
    ['media.autoplay.set', { enabled: false }],
  ])
    await t.test(action, async sub => {
      const f = await fixture(sub),
        before = f.queue.current(f.id);
      await f.end();
      assert.ok(f.room.autoplayCountdown);
      assert.equal((await f.command(action, args)).status, 'applied');
      assert.equal(f.room.autoplayCountdown, undefined);
      await delay(60);
      assert.equal(f.queue.current(f.id), null);
      assert.equal(f.queue.history(f.id).total, 1);
      assert.equal(f.queue.history(f.id).items[0].id, before.id);
    });
});

test('autoplay off unloads ended media and presents upNext interstitial when queue has upcoming items, finished when empty', async t => {
  const f = await fixture(t),
    before = f.queue.current(f.id);
  await f.command('media.autoplay.set', { enabled: false });
  await f.end();
  await delay(60);
  assert.equal(f.room.autoplayCountdown, undefined);
  assert.equal(f.room.media, undefined);
  assert.equal(f.queue.current(f.id), null);
  assert.equal(f.queue.history(f.id).total, 1);
  assert.equal(f.queue.history(f.id).items[0].id, before.id);
  assert.equal(f.queue.history(f.id).items[0].outcome, 'completed');
  let snapshot = f.watch.view(f.room, f.creator, f.creator.watchViewerId);
  assert.equal(snapshot.ending.state, 'upNext');
  assert.equal(snapshot.ending.next.entryId, f.upcoming[0].id);

  // Clearing remaining items transitions ending state to finished
  await f.command('queue.clear');
  snapshot = f.watch.view(f.room, f.creator, f.creator.watchViewerId);
  assert.equal(snapshot.ending.state, 'finished');
  assert.equal(f.room.state.paused, true);
});

test('smart queue-edit countdown rule: appending preserves countdown, head change restarts, clearing cancels', async t => {
  const f = await fixture(t),
    before = f.queue.current(f.id);
  await f.end();
  const countdown = f.room.autoplayCountdown;
  assert.ok(countdown);
  const endsAt = countdown.endsAt;

  // 1. Appending to the back of a non-empty queue preserves the running countdown instance
  const addResult = await f.command('queue.add', {
    item: { serverId: 'fixture-plex', mediaId: '103', type: 'movie', title: 'Video 103', duration: 100 },
  });
  assert.equal(addResult.status, 'applied');
  assert.equal(f.room.autoplayCountdown, countdown, 'same countdown instance continues running');
  assert.equal(f.room.autoplayCountdown.endsAt, endsAt, 'endsAt unchanged');

  // 2. Moving an item to rank 0 changes the head next item, restarting countdown with a new id
  const pending = f.queue.pending(f.id);
  const moveResult = await f.command('queue.move', { entryId: pending[1].id, targetRank: 0 });
  assert.equal(moveResult.status, 'applied');
  assert.ok(f.room.autoplayCountdown);
  assert.notEqual(f.room.autoplayCountdown.id, countdown.id, 'restarts with new countdown id');
  assert.equal(f.room.autoplayCountdown.nextEntryId, pending[1].id, 'points to new head next item');

  // 3. Clearing the queue cancels the countdown and transitions to finished
  const clearResult = await f.command('queue.clear');
  assert.equal(clearResult.status, 'applied');
  assert.equal(f.room.autoplayCountdown, undefined, 'countdown cancelled on empty queue');
  const snapshot = f.watch.view(f.room, f.creator, f.creator.watchViewerId);
  assert.equal(snapshot.ending.state, 'finished');
  assert.equal(snapshot.ending.completed.entryId, before.id);
  assert.equal(snapshot.ending.next, null);
});

test('empty and closed rooms cannot consume the next occurrence', async t => {
  for (const mode of ['empty', 'closed'])
    await t.test(mode, async sub => {
      const f = await fixture(sub),
        before = f.queue.current(f.id);
      await f.end();
      assert.ok(f.room.autoplayCountdown);
      if (mode === 'empty') {
        f.room.viewers.clear();
        f.watch.review(f.room);
      } else await f.watch.remove(f.id);
      assert.equal(f.room.autoplayCountdown, undefined);
      await delay(60);
      assert.equal(f.queue.current(f.id), null);
      assert.equal(f.queue.history(f.id).total, 1);
      assert.equal(f.queue.history(f.id).items[0].id, before.id);
    });
});

test('next media preparation failure preserves the occurrence and reports one truthful failure without retry loops', async t => {
  const f = await fixture(t),
    before = f.queue.current(f.id);
  let attempts = 0;
  f.plex.prepare = async () => {
    attempts++;
    throw Object.assign(new Error('Plex fixture is unavailable'), { status: 503 });
  };
  await f.end();
  await waitFor(() => !f.room.autoplayCountdown && !f.room.transition);
  assert.match(f.room.autoplayError, /Plex fixture is unavailable/);
  assert.equal(f.queue.current(f.id), null);
  assert.equal(f.queue.peekNext(f.id).id, f.upcoming[0].id);
  assert.equal(f.queue.history(f.id).total, 1);
  assert.equal(f.queue.history(f.id).items[0].id, before.id);
  assert.equal(attempts, 1);
  const snapshot = f.watch.view(f.room, f.creator, f.creator.watchViewerId);
  assert.equal(snapshot.ending.state, 'upNext');
  assert.match(snapshot.ending.error, /Plex fixture is unavailable/);
  await delay(60);
  assert.equal(attempts, 1);
});

test('revoked host permissions during media preparation invalidate autoplay before consumption', async t => {
  const f = await fixture(t),
    held = gate(),
    prepare = f.plex.prepare;
  await f.hostController();
  await delay(100);
  f.plex.prepare = async (...args) => {
    if (args[5]?.sourceOnly) {
      held.enter();
      await held.held;
    }
    return prepare(...args);
  };
  const before = f.queue.current(f.id);
  await f.end();
  await waitFor(() => held.started && f.room.transition);
  const record = f.store.get(f.id);
  f.watch.roomState.apply(
    f.room,
    await f.store.edit(f.id, f.creator.userId, record.revision, { action: 'host.remove', userId: f.guest.userId }),
  );
  held.release();
  await waitFor(() => !f.room.transition && !f.room.autoplayCountdown);
  assert.equal(f.queue.current(f.id), null);
  assert.equal(f.queue.peekNext(f.id).id, f.upcoming[0].id);
  assert.equal(f.room.media, undefined);
  assert.equal(f.queue.history(f.id).total, 1);
  assert.equal(f.queue.history(f.id).items[0].id, before.id);
});

test('a failed durable commit cannot adopt prepared media in the live room', async t => {
  const f = await fixture(t);
  await f.end();
  f.registry.flush = async () => {
    throw new Error('Fixture disk failure');
  };
  await waitFor(() => !f.room.autoplayCountdown && !f.room.transition);
  assert.equal(f.room.media, undefined);
  assert.ok(f.store.failure);
  assert.match(f.room.autoplayError, /storage/i);
  assert.ok(
    f.stopped.some(media => media.id === '101'),
    'unadopted prepared stream is released',
  );
});

test('manual Next during an autoplay prepare cancels that attempt and a retry consumes exactly one entry', async t => {
  const f = await fixture(t),
    held = gate(),
    prepare = f.plex.prepare;
  let attempts = 0;
  f.plex.prepare = async (...args) => {
    if (args[5]?.sourceOnly) {
      attempts++;
      held.enter();
      await held.held;
    }
    return prepare(...args);
  };
  f.queue.current(f.id);
  await f.end();
  await waitFor(() => held.started && f.room.transition);
  assert.equal((await f.command('media.next')).status, 'unavailable');
  held.release();
  await waitFor(() => !f.room.transition && !f.room.autoplayCountdown);
  assert.equal(f.queue.current(f.id), null);
  assert.equal(f.queue.history(f.id).total, 1);
  assert.equal(attempts, 1);
  assert.equal((await f.command('media.next')).status, 'applied');
  assert.equal(f.queue.current(f.id).id, f.upcoming[0].id);
  assert.equal(f.queue.history(f.id).total, 1);
  assert.equal(
    f.queue.history(f.id).items[0].outcome,
    'completed',
    'manual advance retains the verified natural ending',
  );
  assert.equal(f.queue.list(f.id).total, 1);
});

test('pause, Cancel and closing while the next item is preparing release it without adopting or consuming it', async t => {
  for (const action of ['media.pause', 'media.autoplay.cancel', 'close'])
    await t.test(action, async sub => {
      const f = await fixture(sub),
        held = gate(),
        prepare = f.plex.prepare;
      f.plex.prepare = async (...args) => {
        if (args[5]?.sourceOnly) {
          held.enter();
          await held.held;
        }
        return prepare(...args);
      };
      f.queue.current(f.id);
      await f.end();
      await waitFor(() => held.started && f.room.transition);
      let closing;
      try {
        if (action === 'close') {
          let closed = false;
          closing = f.watch.remove(f.id).then(() => {
            closed = true;
          });
          await delay(5);
          assert.equal(closed, false, 'Close waits for the canceled preparation to release its output');
        } else assert.equal((await f.command(action)).status, 'applied');
      } finally {
        held.release();
      }
      await closing;
      await waitFor(() => !f.room.transition);
      assert.equal(f.queue.current(f.id), null);
      assert.equal(f.queue.history(f.id).total, 1);
      assert.equal(f.room.media, undefined);
      assert.ok(f.stopped.some(media => media.id === '101'));
    });
});

test('authorized endpoint seeks finish without readiness or watch credit, while the room clock cannot prove completion', async t => {
  for (const mode of ['seek', 'absolute', 'relative', 'clock'])
    await t.test(mode, async sub => {
      const f = await fixture(sub),
        current = f.queue.current(f.id).id;
      if (mode !== 'clock') {
        await f.observe(96);
        await f.observe(97);
        await f.observe(98);
        await f.observe(99);
        const viewer = f.room.viewers.get(f.creator.watchViewerId),
          watched = viewer.tracking.record.watchedSeconds;
        const version = f.room.mediaVersion,
          readiness = f.room.readinessVersion;
        f.room.initialGate = true;
        f.room.readinessTimedOut = true;
        const action = mode === 'seek' ? 'media.seek.end' : 'media.seek.' + mode;
        const args = mode === 'absolute' ? { seconds: 100 } : mode === 'relative' ? { seconds: 15 } : undefined;
        assert.equal((await f.command(action, args)).status, 'applied');
        assert.equal(f.room.initialGate, false);
        assert.equal(f.room.readinessTimedOut, false);
        assert.ok(f.room.autoplayCountdown);
        const countdown = f.room.autoplayCountdown;
        assert.equal((await f.command(action, args)).status, 'applied');
        assert.equal(
          f.room.autoplayCountdown,
          countdown,
          'repeated endpoint intent cannot schedule another completion',
        );
        const saved = f.watch.tracking.db
          .prepare('SELECT record FROM playback_history WHERE userId = ? ORDER BY at DESC LIMIT 1')
          .get(f.creator.userId);
        const savedRecord = saved ? JSON.parse(saved.record) : viewer.tracking?.record;
        assert.equal(savedRecord.watchedSeconds, watched);
        await assert.rejects(
          f.watch.ready(f.room, f.creator, f.creator.watchViewerId, version, true, readiness),
          /Invalid readiness/,
        );
        await waitFor(() => f.queue.current(f.id)?.id === f.upcoming[0].id && !f.room.transition);
        assert.equal(f.queue.history(f.id).items[0].id, current);
        assert.equal(f.queue.history(f.id).items[0].outcome, 'completed');
      } else {
        f.room.position = 100;
        f.watch.review(f.room);
        await delay(60);
        assert.equal(f.room.autoplayCountdown, undefined);
        assert.equal(f.queue.current(f.id).id, current);
        assert.equal(f.queue.history(f.id).total, 0);
        assert.equal(f.room.endedVersion, undefined);
      }
    });
});

test('endpoint completion holds conflicting controls and shutdown until its durable commit', async t => {
  const f = await fixture(t),
    held = gate(),
    flush = f.registry.flush.bind(f.registry);
  await f.command('queue.clear');
  f.registry.flush = async () => {
    held.enter();
    await held.held;
    return flush();
  };
  t.after(() => held.release());
  const completion = f.command('media.seek.end');
  await waitFor(() => held.started && f.room.transition?.commit);
  assert.equal((await f.command('media.play')).status, 'unavailable');
  let closed = false;
  const closing = f.watch.close().then(() => {
    closed = true;
  });
  await delay(10);
  assert.equal(closed, false);
  held.release();
  assert.equal((await completion).status, 'applied');
  await closing;
  assert.equal(f.queue.current(f.id), null);
  assert.equal(f.store.get(f.id).bookmark, null);
});

for (const enabled of [false, true])
  test('first queue addition selects current media and respects auto-play ' + enabled, async t => {
    const f = await fixture(t);
    const id = await f.watch.roomState.create(f.creator, { name: 'Empty queue ' + enabled });
    const room = f.watch.rooms.get(id),
      actor = f.creator;
    f.watch.join(room, actor, actor.watchViewerId, { alive: async () => true, quality: 'direct' });
    const command = (action, args) => f.hub.dispatch(actor, { roomId: id, action, args });
    assert.equal((await command('media.autoplay.set', { enabled })).status, 'applied');
    const item = { serverId: 'fixture-plex', mediaId: '105', type: 'movie', title: 'First', duration: 100 };
    assert.equal((await command('queue.add', { item, expectedRevision: 0 })).status, 'applied');
    assert.equal(room.media.id, '105');
    assert.equal(f.queue.current(id).mediaId, '105');
    assert.equal(f.queue.pending(id).length, 0);
    await f.watch.prepareViewer(room, actor, actor.watchViewerId);
    await f.watch.ready(room, actor, actor.watchViewerId, room.mediaVersion, true, room.readinessVersion);
    assert.equal(room.manualPaused, !enabled);
    assert.equal(room.initialGate, !enabled);
    assert.equal(room.state.paused, !enabled);
    const current = f.queue.current(id).id;
    assert.equal(
      (await command('queue.add', { item: { ...item, mediaId: '106' }, expectedRevision: 1 })).status,
      'applied',
    );
    assert.equal(f.queue.current(id).id, current);
    assert.equal(f.queue.pending(id).length, 1);
  });

test('bulk commands skip active entries, preserve Undo and refuse a stale expansion without a client revision', async t => {
  const f = await fixture(t);
  const pending = () => f.queue.pending(f.id).map(item => item.mediaId);
  const args = { type: 'show', mediaId: '50', unfinished: false, includeSpecials: false };
  const inspected = [];
  let change;
  f.plex.queueItems = async ({ exclude }) => {
    const ids = ['100', '101', '102', '103'].filter(id => !exclude(id));
    inspected.push(...ids);
    await change?.();
    return ids.map(id => ({ id, type: 'episode', title: 'Video ' + id, duration: 100 }));
  };
  const added = await f.command('queue.bulk', args);
  assert.equal(added.status, 'applied', added.message);
  assert.deepEqual(inspected, ['103']);
  assert.deepEqual(pending(), ['101', '102', '103']);
  assert.equal((await f.command('queue.undoEdit', { expectedRevision: added.queueRevision })).status, 'applied');
  assert.deepEqual(pending(), ['101', '102']);
  const revision = f.store.get(f.id).queueRevision;
  change = () => f.queue.remove(f.id, f.creator.userId, f.queue.pending(f.id)[0].id, revision);
  const stale = await f.command('queue.bulk', args);
  assert.notEqual(stale.status, 'applied');
  assert.match(stale.message, /Queue changed/);
  assert.deepEqual(pending(), ['102'], 'only the concurrent removal persisted');
  f.plex.principal = 'before';
  change = () => {
    f.plex.principal = 'after';
  };
  assert.notEqual((await f.command('queue.bulk', args)).status, 'applied');
  assert.deepEqual(pending(), ['102']);
  const permission = async addQueue =>
    f.watch.roomState.apply(
      f.room,
      await f.store.edit(f.id, f.creator.userId, f.store.get(f.id).revision, {
        action: 'permissions',
        role: 'viewer',
        permissions: { addQueue },
      }),
    );
  await permission(true);
  f.watch.join(f.room, f.guest, f.guest.watchViewerId, { alive: async () => true, quality: 'direct' });
  let revoked = false;
  change = async () => {
    await permission(false);
    revoked = true;
  };
  assert.notEqual((await f.command('queue.bulk', args, f.guest)).status, 'applied');
  assert.equal(revoked, true);
  assert.deepEqual(pending(), ['102']);
});

test('an add-only participant can populate empty playback but cannot replace it, including bulk additions', async t => {
  const f = await fixture(t);
  for (const bulk of [false, true]) {
    const id = await f.watch.roomState.create(f.creator, { name: 'Participant additions' });
    const room = f.watch.rooms.get(id);
    const record = f.store.get(id);
    f.watch.roomState.apply(
      room,
      await f.store.edit(id, f.creator.userId, record.revision, {
        action: 'permissions',
        role: 'viewer',
        permissions: { addQueue: true, chooseMedia: false },
      }),
    );
    await f.queue.setAutoplay(id, f.creator.userId, false);
    f.watch.join(room, f.guest, f.guest.watchViewerId, { alive: async () => true, quality: 'direct' });
    f.plex.queueItems = async () =>
      ['105', '106'].map(id => ({ id, type: 'movie', title: 'Video ' + id, duration: 100 }));
    const item = { serverId: 'fixture-plex', mediaId: '105', type: 'movie', title: 'Video 105', duration: 100 };
    const result = await f.hub.dispatch(f.guest, {
      roomId: id,
      action: bulk ? 'queue.bulk' : 'queue.add',
      args: bulk ? { type: 'show', mediaId: '50', unfinished: false, includeSpecials: false } : { item },
    });
    assert.equal(result.status, 'applied', result.message);
    assert.equal(f.queue.current(id).mediaId, '105');
    assert.equal(f.queue.pending(id).length, bulk ? 1 : 0);
    assert.equal(room.manualPaused, true);
    assert.equal(
      (await f.hub.dispatch(f.guest, { roomId: id, action: 'queue.playNow', args: { item } })).status,
      'forbidden',
    );
  }
});

for (const advance of [false, true])
  test(
    'current removal ' + (advance ? 'advances without history' : 'stops without consuming upcoming entries'),
    async t => {
      const f = await fixture(t);
      await f.command('media.next');
      const current = f.queue.current(f.id),
        history = f.queue.history(f.id).items.map(item => item.id);
      const upcoming = f.queue.pending(f.id).map(item => item.id),
        version = f.room.mediaVersion;
      const result = await f.command('queue.remove', {
        entryId: current.id,
        advance,
        expectedRevision: f.store.get(f.id).queueRevision,
      });
      assert.equal(result.status, 'applied', result.message);
      assert.equal(f.queue.getEntry(current.id), null);
      assert.deepEqual(
        f.queue.history(f.id).items.map(item => item.id),
        history,
      );
      assert.notEqual(f.room.mediaVersion, version);
      assert.equal(f.room.autoplayCountdown, undefined);
      if (advance) {
        assert.equal(f.queue.current(f.id).id, upcoming[0]);
        assert.equal(f.room.media.id, f.queue.current(f.id).mediaId);
        assert.equal(f.store.get(f.id).bookmark.mediaId, f.room.media.id);
      } else {
        assert.equal(f.queue.current(f.id), null);
        assert.deepEqual(
          f.queue.pending(f.id).map(item => item.id),
          upcoming,
        );
        assert.equal(f.store.get(f.id).bookmark, null);
        assert.equal(f.room.media, undefined);
        assert.equal(f.room.initialGate, false);
        assert.equal(f.room.state.paused, true);
        assert.equal(f.room.state.duration, 0);
      }
    },
  );

test('discard-and-advance preparation failure and revoked video authority preserve the current occurrence', async t => {
  const f = await fixture(t),
    current = f.queue.current(f.id);
  const revision = f.store.get(f.id).queueRevision;
  const prepare = f.plex.prepare;
  f.plex.prepare = async () => {
    throw new Error('Fixture preparation failed');
  };
  assert.equal(
    (await f.command('queue.remove', { entryId: current.id, advance: true, expectedRevision: revision })).status,
    'failed',
  );
  assert.equal(f.queue.current(f.id).id, current.id);
  assert.equal(f.queue.pending(f.id).length, 2);
  assert.equal(f.queue.history(f.id).total, 0);
  f.plex.prepare = prepare;
  const record = f.store.get(f.id);
  f.watch.roomState.apply(
    f.room,
    await f.store.edit(f.id, f.creator.userId, record.revision, {
      action: 'permissions',
      role: 'viewer',
      permissions: { editQueue: true, chooseMedia: false },
    }),
  );
  f.watch.join(f.room, f.guest, f.guest.watchViewerId, { alive: async () => true, quality: 'direct' });
  assert.notEqual(
    (await f.command('queue.remove', { entryId: current.id, advance: false, expectedRevision: revision }, f.guest))
      .status,
    'applied',
  );
  assert.equal(f.queue.current(f.id).id, current.id);
});

test('Activity attributes only changed Auto-play settings and switching at the end preserves completion', async t => {
  const f = await fixture(t);
  const journal = f.watch.journal(f.room);
  const before = journal.head;
  const set = (enabled, person = f.creator) => f.command('media.autoplay.set', { enabled }, person);
  assert.notEqual((await set(false, f.guest)).status, 'applied');
  for (const enabled of [true, false, false, true]) assert.equal((await set(enabled)).status, 'applied');
  for (const pos of [96, 97, 98, 99]) await f.observe(pos);
  assert.equal((await set(false)).status, 'applied');
  await f.observe(100, 'ended');
  assert.equal(f.room.autoplayCountdown, undefined);
  assert.equal(f.queue.history(f.id).items[0].outcome, 'completed');
  const changes = journal.since(before).filter(entry => entry.kind === 'queue.autoplay');
  assert.deepEqual(
    changes.map(entry => [entry.actor.id, entry.data.enabled]),
    [false, true, false].map(enabled => [f.creator.userId, enabled]),
  );
});

test('the journal records committed queue moves and the actor’s revision-bound Undo once', async t => {
  const f = await fixture(t);
  const journal = f.watch.journal(f.room);
  const before = journal.head;
  const original = f.queue.pending(f.id).map(entry => entry.id);
  const entryId = original[1];
  const moved = await f.command('queue.move', { entryId, targetRank: 0 });
  assert.equal(moved.status, 'applied');
  assert.equal(moved.undoable, true);
  assert.equal(f.queue.pending(f.id)[0].id, entryId);
  const undo = { expectedRevision: moved.queueRevision };
  assert.notEqual((await f.command('queue.undoEdit', undo, f.guest)).status, 'applied');
  assert.equal((await f.command('queue.undoEdit', undo)).status, 'applied');
  assert.deepEqual(
    f.queue.pending(f.id).map(entry => entry.id),
    original,
  );
  assert.notEqual((await f.command('queue.undoEdit', undo)).status, 'applied');
  assert.equal((await f.command('queue.move', { entryId, targetRank: 1 })).status, 'applied');
  const changes = journal.since(before).filter(entry => entry.kind.startsWith('queue.'));
  assert.deepEqual(
    changes.map(e => [e.kind, e.actor.id, e.data.media.entryId, e.data.rank]),
    [
      ['queue.move', f.creator.userId, entryId, 0],
      ['queue.undoMove', f.creator.userId, entryId, 1],
    ],
  );
});

test('journal distinguishes a natural ending, cancellation, and a viewer skipping a title', async t => {
  const f = await fixture(t);
  f.watch.autoplayDelayMs = 10000;
  const journal = f.watch.journal(f.room);
  const before = journal.head;
  await f.end();
  assert.equal((await f.command('media.autoplay.cancel')).status, 'applied');
  const events = journal.since(before);
  assert.equal(
    events.some(entry => entry.kind === 'playback.pause'),
    false,
  );
  assert.equal(events.filter(entry => entry.kind === 'media.end' && entry.data.reason === 'completed').length, 1);
  assert.equal(events.find(entry => entry.kind === 'autoplay.cancel')?.actor?.id, f.creator.userId);
  assert.equal((await f.command('media.next')).status, 'applied');
  const outgoing = f.queue.current(f.id).id;
  const live = journal.head;
  assert.equal((await f.command('media.next')).status, 'applied');
  assert.equal(
    journal.since(live).find(entry => entry.kind === 'media.start')?.data.media.entryId,
    f.queue.current(f.id).id,
  );
  const skipped = journal.since(live).find(entry => entry.kind === 'media.end');
  assert.equal(skipped?.data.media.entryId, outgoing);
  assert.equal(skipped?.data.reason, 'skipped');
  assert.equal(skipped?.actor?.id, f.creator.userId);
});

test('reopen persistence: reopening after video finishes restores ending interstitial with completed and next', async t => {
  const f = await fixture(t),
    before = f.queue.current(f.id);
  await f.end();
  // Cancel countdown so it stays on interstitial
  await f.command('media.autoplay.cancel');
  assert.equal(f.room.autoplayCountdown, undefined);

  // Close room
  await f.watch.remove(f.id);
  assert.equal(f.watch.rooms.has(f.id), false);

  // Reopen room
  await f.watch.roomState.reopen(f.id, f.creator);
  const room = f.watch.rooms.get(f.id);
  assert.ok(room);
  assert.equal(room.media, null);
  f.watch.join(room, f.creator, f.creator.watchViewerId);
  const snapshot = f.watch.view(room, f.creator, f.creator.watchViewerId);
  assert.ok(snapshot.ending);
  assert.equal(snapshot.ending.state, 'upNext');
  assert.equal(snapshot.ending.completed.entryId, before.id);
  assert.equal(snapshot.ending.next.entryId, f.upcoming[0].id);
  assert.equal(snapshot.ending.countdown, null, 'timers are never started on reopen');
});

test('next-episode offer: ending episode with empty queue offers next episode and queue.offer.start starts it', async t => {
  const f = await fixture(t);
  const id = await f.watch.roomState.create(f.creator, { name: 'Offer room' });
  const room = f.watch.rooms.get(id),
    actor = f.creator;
  f.watch.join(room, actor, actor.watchViewerId, { alive: async () => true, quality: 'direct' });
  const command = (action, args, person = actor) =>
    f.hub.dispatch(person, { roomId: id, action, ...(args ? { args } : {}) });

  // Mock Plex prepare for episode type
  const origPrepare = f.plex.prepare;
  f.plex.prepare = async (mediaId, ...args) => {
    const res = await origPrepare(mediaId, ...args);
    if (mediaId === '201' || mediaId === '202') res.type = 'episode';
    return res;
  };

  // Mock Plex with nextEpisodeOffer
  f.plex.nextEpisodeOffer = async mediaId => {
    if (mediaId === '201') {
      return {
        mediaId: '202',
        showId: '50',
        showTitle: 'The Show',
        title: 'Episode 2',
        subtitle: 'The Show · Season 1 · Episode 2',
        parentTitle: 'Season 1 · Episode 2',
        grandparentTitle: 'The Show',
        duration: 100,
        summary: 'Episode 2 summary',
        hasLandscape: true,
        hasPoster: true,
      };
    }
    return null;
  };

  // Load episode 201 into room
  assert.equal((await command('media.load', { mediaId: '201', quality: 'direct' })).status, 'applied');
  await f.watch.prepareViewer(room, actor, actor.watchViewerId);

  // Let episode finish via endpoint seek
  assert.equal((await command('media.seek.end')).status, 'applied');
  assert.equal(room.media, undefined);

  // Wait for offer to resolve
  await waitFor(() => room.endingOffer?.offer?.mediaId === '202');
  const snapshot = f.watch.view(room, actor, actor.watchViewerId);
  assert.ok(snapshot.ending);
  assert.equal(snapshot.ending.state, 'offer');
  assert.equal(snapshot.ending.next.mediaId, '202');
  assert.equal(snapshot.ending.next.source, 'offer');

  // Viewer lacking playPause or addQueue is rejected
  const guestId = f.registry.resolve('discord', '333333333333333333', 'RestrictedGuest').id;
  const guestActor = {
    userId: guestId,
    name: 'RestrictedGuest',
    watchViewerId: randomUUID(),
  };
  const record = f.store.get(id);
  f.watch.roomState.apply(
    room,
    await f.store.edit(id, actor.userId, record.revision, {
      action: 'permissions',
      role: 'viewer',
      permissions: { addQueue: false, playPause: true },
    }),
  );
  f.watch.join(room, guestActor, guestActor.watchViewerId, { alive: async () => true, quality: 'direct' });
  assert.equal((await command('queue.offer.start', { mediaId: '202', showId: '50' }, guestActor)).status, 'forbidden');

  // Authorized user starts offer
  f.plex.details = async mediaId => (mediaId === '202' ? { id: '202', type: 'episode', showId: '50' } : null);
  f.plex.queueItems = async () => [
    { id: '201', type: 'episode', title: 'Episode 1', duration: 100 },
    { id: '202', type: 'episode', title: 'Episode 2', duration: 100 },
    { id: '203', type: 'episode', title: 'Episode 3', duration: 100 },
  ];
  const startResult = await command('queue.offer.start', { mediaId: '202', showId: '50' }, actor);
  assert.equal(startResult.status, 'applied');
  assert.equal(room.media.id, '202');
  assert.equal(f.queue.current(id).mediaId, '202');
  assert.equal(f.queue.pending(id).length, 0, 'starting the offer queues nothing after it');
});

for (const interrupted of ['cancel', 'disconnect']) {
  test(`natural completion survives observer ${interrupted} while a checkpoint is pending`, async t => {
    const { runOperation } = require('../server/operation');
    const f = await fixture(t);
    const record = f.store.get(f.id);
    f.watch.roomState.apply(
      f.room,
      await f.store.edit(f.id, f.creator.userId, record.revision, {
        action: 'host.add',
        userId: f.guest.userId,
      }),
    );
    f.watch.join(f.room, f.guest, f.guest.watchViewerId, { alive: async () => true, quality: 'direct' });
    await f.watch.prepareViewer(f.room, f.guest, f.guest.watchViewerId);
    f.watch.autoplayDelayMs = 10000;
    for (const position of [96, 97, 98, 99]) await f.observe(position);
    await f.room.saving;
    const checkpoint = Promise.withResolvers();
    t.after(() => checkpoint.resolve());
    f.room.saving = checkpoint.promise;
    const controller = new AbortController();
    const completing = runOperation(controller.signal, () => f.observe(100, 'ended'));
    await waitFor(() => f.room.transition?.commit);
    controller.abort();
    let leaving;
    if (interrupted === 'disconnect') {
      f.room.viewers.get(f.creator.watchViewerId).alive = async () => false;
      leaving = f.watch.leave(f.room, f.creator, f.creator.watchViewerId, 'disconnected');
    }
    checkpoint.resolve();
    await completing;
    await leaving;
    assert.equal(f.room.media, undefined);
    assert.equal(f.queue.current(f.id), null);
    assert.equal(f.queue.history(f.id).total, 1, 'exactly one occurrence completes');
    assert.equal(f.queue.history(f.id).items[0].outcome, 'completed');
    assert.equal(f.room.transition, undefined);
    assert.equal(f.queue.pending(f.id).length, 2, 'completion does not prematurely consume the successor');
    if (interrupted === 'cancel') assert.equal(f.room.autoplayCountdown.nextEntryId, f.upcoming[0].id);
    assert.ok(f.room.viewers.has(f.guest.watchViewerId));
  });
}

test('an owned completion aborted before commit does not latch endedVersion or prevent a later completion', async t => {
  const f = await fixture(t);
  await f.command('media.autoplay.set', { enabled: false });
  await f.room.saving;
  const version = f.room.mediaVersion,
    current = f.queue.current(f.id);
  const checkpoint = Promise.withResolvers();
  t.after(() => checkpoint.resolve());
  f.room.saving = checkpoint.promise;
  const completing = f.watch.finishQueueMedia(f.room);
  const rejected = assert.rejects(completing, /abort/i);
  await waitFor(() => f.room.transition?.commit);
  const work = [...f.watch.mediaWork].find(work => work.room === f.room && work.kind === 'transition');
  work.controller.abort();
  checkpoint.resolve();
  await rejected;
  assert.equal(f.room.mediaVersion, version);
  assert.notEqual(f.room.endedVersion, version);
  assert.equal(f.queue.current(f.id).id, current.id);
  assert.equal(f.room.transition, undefined);
  await f.watch.finishQueueMedia(f.room);
  assert.equal(f.room.media, undefined);
  assert.equal(f.queue.history(f.id).total, 1);
});

test('media.toggle pauses near EOF, finished/broken Play and endpointSeek enforce authority, and completion invalidates readiness', async t => {
  const f = await fixture(t);
  await f.command('media.autoplay.set', { enabled: false });
  f.room.position = 99.95;
  f.room.initialGate = false;
  f.room.state.paused = false;

  // Spacebar (media.toggle) while playing near EOF pauses playback rather than advancing/finishing.
  assert.equal((await f.command('media.toggle')).status, 'applied');
  assert.ok(f.room.media, 'media.toggle while playing pauses instead of completing');
  assert.ok(f.room.state.paused || f.room.pauseAt);

  // Play at a broken initial endpoint finishes cleanly instead of replaying (leaving queued 101 unstarted).
  f.room.position = 99.95;
  f.room.initialGate = true;
  f.room.readinessTimedOut = true;
  f.room.pauseAt = undefined;
  f.room.state.paused = true;
  const brokenVersion = f.room.mediaVersion,
    brokenReadiness = f.room.readinessVersion;
  assert.equal((await f.command('media.play')).status, 'applied');
  assert.equal(f.room.position, 0);
  assert.equal(f.room.initialGate, false);
  assert.equal(f.room.media, undefined);
  assert.equal(f.queue.current(f.id), null);
  assert.ok(f.stopped.some(media => media.id === '100'));
  await assert.rejects(
    f.watch.ready(f.room, f.creator, f.creator.watchViewerId, brokenVersion, true, brokenReadiness),
    /Invalid readiness/,
  );

  // Finished Play and endpointSeek require chooseMedia authority.
  const setViewerPerms = async perms =>
    f.watch.roomState.apply(
      f.room,
      await f.store.edit(f.id, f.creator.userId, f.store.get(f.id).revision, {
        action: 'permissions',
        role: 'viewer',
        permissions: perms,
      }),
    );
  await setViewerPerms({ playPause: false, chooseMedia: false });
  f.watch.join(f.room, f.guest, f.guest.watchViewerId, { alive: async () => true, quality: 'direct' });
  assert.equal((await f.command('media.seek.end', undefined, f.guest)).status, 'forbidden');
  assert.equal((await f.command('media.play', undefined, f.guest)).status, 'forbidden');
  assert.equal((await f.command('media.play')).status, 'applied');
  assert.equal(f.room.media.id, '101');
  assert.equal(f.queue.history(f.id).items[0].outcome, 'completed');

  await setViewerPerms({ playPause: true, seek: true, chooseMedia: false });
  f.room.pauseAt = undefined;
  f.room.state.paused = true;
  f.room.position = 99.95;
  assert.equal((await f.command('media.seek.end', undefined, f.guest)).status, 'forbidden');
  assert.equal((await f.command('media.seek.absolute', { seconds: 100 }, f.guest)).status, 'forbidden');
  assert.equal((await f.command('media.play', undefined, f.guest)).status, 'forbidden');

  // Once finished (!room.media && room.endedVersion), non-endpoint seeks return truthful 'unavailable'.
  assert.equal((await f.command('media.seek.end')).status, 'applied');
  assert.equal(f.room.media, undefined);
  assert.equal((await f.command('media.seek.start')).status, 'unavailable');
  assert.equal((await f.command('media.seek.relative', { seconds: -10 })).status, 'unavailable');
});
