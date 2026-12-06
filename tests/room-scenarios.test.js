'use strict';
// End-to-end controlled-clock room scenarios covering unique multi-viewer
// server invariants (grant renewal, wall-clock steps, slow Plex non-blocking,
// and Plex session cleanup).
const test = require('node:test');
const assert = require('node:assert/strict');
const { runScenario } = require('./helpers/room-scenarios/harness');

async function openRoom(s, names = ['bob']) {
  const alice = await s.tab('alice');
  await alice.connect();
  const created = await alice.createRoom({ name: 'Scenario room' });
  assert.equal(created.ok, true);
  assert.equal((await alice.join()).ok, true);
  await s.advance(1000);
  const others = {};
  for (const name of names) {
    const viewer = (others[name] = await s.tab(name));
    await viewer.connect();
    assert.equal((await viewer.join(alice.roomId)).ok, true);
    await s.advance(1000);
  }
  return { alice, ...others };
}

test('viewing grants renew automatically over 40s of idle playback with zero commands', async () => {
  await runScenario({
    name: 'long-playback-grants',
    async run(s) {
      const { alice, bob } = await openRoom(s);
      assert.equal((await alice.command('media.load', { mediaId: '1', quality: 'direct' })).ok, true);
      await s.advance(1000);
      assert.equal((await alice.ready()).ok, true);
      assert.equal((await bob.ready()).ok, true);
      await s.advance(1000);
      for (let seconds = 0; seconds < 40; seconds += 10) {
        assert.equal(await alice.mediaStatus(), 200);
        assert.equal(await bob.mediaStatus(), 200);
        await s.advance(10000);
      }
      assert.equal(await alice.mediaStatus(), 200);
      assert.equal(await bob.mediaStatus(), 200);
    },
  });
});

test('server wall-clock steps keep playback controllable and observe watchedSeconds monotonic', async () => {
  await runScenario({
    name: 'server-wall-clock-step',
    async run(s) {
      const { alice, bob } = await openRoom(s);
      assert.equal((await alice.command('media.load', { mediaId: 'demo', quality: 'direct' })).ok, true);
      await s.advance(1000);
      assert.equal((await alice.ready()).ok, true);
      assert.equal((await bob.ready()).ok, true);
      await s.advance(3000);

      s.clock.stepWall(-5000);
      await s.advance(3000);
      assert.equal((await bob.command('media.pause')).ok, true);
      await s.advance(1000);
      assert.equal((await alice.command('media.play')).ok, true);
      await s.advance(3000);

      s.clock.stepWall(10000);
      await s.advance(3000);
      assert.equal((await alice.command('media.seek.absolute', { seconds: 30 })).ok, true);
      await s.advance(1000);
      assert.equal((await alice.ready()).ok, true);
      assert.equal((await bob.ready()).ok, true);
      await s.advance(3000);

      const watch = s.server.app.watch;
      const room = watch.rooms.get(alice.roomId);
      const viewer = room.viewers.get(alice.viewerId);
      let sequence = 0;
      for (const wallStep of [0, 30000, -40000]) {
        s.clock.stepWall(wallStep);
        const observed = await alice.request('observe after wall step', transport =>
          transport.observe(alice.roomId, alice.viewerId, {
            epoch: room.epoch,
            mediaVersion: room.mediaVersion,
            streamVersion: viewer.streamVersion,
            observationEpoch: viewer.observationEpoch,
            sequence: ++sequence,
            sampleAt: performance.now(),
            observedAt: watch.clock.now(),
            position: watch.position(room),
            state: 'playing',
            frames: sequence * 30,
            rate: 1,
            discontinuity: 0,
          }),
        );
        assert.equal(observed.ok, true, JSON.stringify(observed));
        assert.equal(observed.value.watchedSeconds, sequence - 1);
        await s.advance(1000);
      }
    },
  });
});

test('slow Plex lookup does not stall room commands and canceled/finished prepares leak zero sessions', async () => {
  const run = await runScenario({
    name: 'slow-plex-during-commands',
    async run(s) {
      const { alice, bob } = await openRoom(s);
      const carol = await s.tab('carol');
      assert.equal((await alice.command('media.load', { mediaId: 'demo', quality: 'direct' })).ok, true);
      await s.advance(1000);
      assert.equal((await alice.ready()).ok, true);
      assert.equal((await bob.ready()).ok, true);
      await s.advance(1000);

      s.server.plex.hold();
      const loading = alice.background(() => alice.command('media.load', { mediaId: '1', quality: 'direct' }));
      assert.equal((await bob.command('media.pause')).ok, true);
      const queued = await alice.queueAdd({ mediaId: '3', title: 'Extra video', duration: 60 });
      assert.deepEqual({ ok: queued.ok, status: queued.status }, { ok: false, status: 409 });
      assert.equal((await bob.command('media.play')).ok, true);
      await carol.connect();
      const joining = carol.background(() => carol.join(alice.roomId));
      await s.advance(2000);

      s.server.plex.release();
      const [loadRes, joinRes] = await Promise.all([loading, joining]);
      assert.equal(loadRes.ok, true);
      assert.equal(joinRes.ok, true);
      await s.advance(2000);
      assert.equal((await alice.command('media.load', { mediaId: '1', quality: 'direct' })).ok, true);
      await s.advance(1000);
      assert.equal((await alice.ready()).ok, true);
      assert.equal((await bob.ready()).ok, true);
      assert.equal((await carol.ready()).ok, true);
    },
  });
  assert.ok(run.plexSessions.started > 0);
  assert.equal(run.plexSessions.open.size, 0);
});

test('Plex quality switching, unsupported quality refusal, queue next, and EOF stop all prepared sessions', async () => {
  const run = await runScenario({
    name: 'plex-item-playback',
    async run(s) {
      const { alice, bob } = await openRoom(s);
      assert.equal((await alice.command('media.load', { mediaId: '1', quality: 'direct' })).ok, true);
      await s.advance(1000);
      assert.equal((await alice.ready()).ok, true);
      assert.equal((await bob.ready()).ok, true);
      await s.advance(3000);

      assert.equal((await bob.command('media.quality.set', { quality: '720p4' })).ok, true);
      await s.advance(1000);
      assert.equal((await bob.ready()).ok, true);
      assert.equal((await alice.queueAdd({ mediaId: '2', title: 'Second item', duration: 60 })).ok, true);
      await s.advance(2000);

      assert.equal((await alice.command('media.next')).ok, true);
      await s.advance(1000);
      assert.equal((await alice.ready()).ok, true);
      assert.equal((await bob.ready()).ok, true);
      assert.equal((await alice.command('media.autoplay.set', { enabled: false })).ok, true);
      await s.advance(1000);

      const badQuality = await bob.command('media.quality.set', { quality: '360p1' });
      assert.equal(badQuality.ok, false);
      assert.equal((await alice.command('media.seek.absolute', { seconds: 60 })).ok, true);
      await s.advance(10000);
    },
  });
  assert.ok(run.plexSessions.started > 0);
  assert.equal(run.plexSessions.open.size, 0);
});
