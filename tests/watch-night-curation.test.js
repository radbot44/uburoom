'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Accounts, credentialVault } = require('../server/accounts');
const { Hub } = require('../server/core');
const { Watch } = require('../server/watch');
const { version, lineupVersion } = require('../server/room-events');
const { MYSTERY_TITLE } = require('../server/room-mystery');
const { watchOperations } = require('../server/watch-operations');
const { wireRooms } = require('./helpers/live-room');

test('watch-night search and the lineup agree on runtimes without rounding every clip up', async () => {
  const { titleRuntime } = await import('../web/watch/night-time.js');
  assert.equal(titleRuntime(0), '');
  assert.equal(titleRuntime(47), '47s');
  assert.equal(titleRuntime(123), '2m');
  assert.equal(titleRuntime(189), '3m');
  assert.equal(titleRuntime(3599), '1h');
  assert.equal(titleRuntime(3690), '1h 2m');
});

// A live room with a host and an ordinary viewer, on a clock the test moves.
async function fixture(t, roomLimits) {
  let now = 1000000;
  const clock = { now: () => now, advance: ms => (now += ms) };
  const registry = new Accounts(undefined, credentialVault());
  const hostId = registry.resolve('discord', '111111111111111111', 'Host').id;
  const viewerId = registry.resolve('discord', '222222222222222222', 'Viewer').id;
  const hub = new Hub({ ownerId: '111111111111111111', roomLimits });
  hub.clock = clock;
  hub.access = { isMember: () => true, refresh: async () => true };
  const catalog = new Map([
    ['101', { id: '101', type: 'movie', title: 'Movie 101', duration: 3600, thumb: '/t/101' }],
    ['103', { id: '103', type: 'movie', title: 'Movie 103', duration: 5400, thumb: '/t/103' }],
    ['105', { id: '105', type: 'movie', title: 'Movie 105', duration: 3600 }],
    ['106', { id: '106', type: 'movie', title: 'Movie 106', duration: 3600 }],
  ]);
  const plex = {
    principal: 'plex-host',
    json: async () => ({ machineIdentifier: 'fixture-plex' }),
    playableItem: async id => ({ ...catalog.get(String(id)) }),
    prepare: async id => ({ id, kind: 'plex', resources: new Map(), ...catalog.get(String(id)) }),
    stop: async () => {},
    close: async () => {},
  };
  const watch = wireRooms(hub, plex, new Watch(hub, plex, undefined, registry));
  clearInterval(watch.roomState.timer);
  const host = { userId: hostId, name: 'Host', watchViewerId: randomUUID() };
  const viewer = { userId: viewerId, name: 'Viewer', watchViewerId: randomUUID() };
  const roomId = await watch.roomState.create(host, { name: 'Mystery Room', keepEmpty: true });
  const room = watch.rooms.get(roomId);
  watch.join(room, host, host.watchViewerId, { alive: async () => true, quality: 'direct' });
  watch.join(room, viewer, viewer.watchViewerId, { alive: async () => true, quality: 'direct' });
  t.after(async () => {
    await watch.close().catch(() => {});
    hub.close();
    await registry.close();
  });
  const dispatch = (actor, action, args) => hub.dispatch(actor, { roomId, action, args });
  const view = actor => watch.view(watch.rooms.get(roomId), actor, actor.watchViewerId);
  const setRoomMystery = async enabled => {
    const record = watch.roomState.store.get(roomId);
    return watch.roomState.edit(roomId, host, record.revision, { action: 'mystery', enabled }, async () => true);
  };
  return { clock, registry, hub, plex, watch, room, roomId, host, viewer, dispatch, view, setRoomMystery };
}

test('independent room and viewer projections preserve Mystery and recheck the administrator on each view', async t => {
  const f = await fixture(t);
  const { splitView } = require('../shared/wire-protocol.mjs');
  const { viewer, registry, hub, watch, room } = f;
  await f.setRoomMystery(true);
  const tab = room.viewers.get(viewer.watchViewerId);
  tab.unavailableMedia = [{ title: 'Unrevealed' }];
  const projection = (shared, personal) =>
    splitView(watch.view(room, viewer, viewer.watchViewerId, f.clock.now(), { room: shared, viewer: personal }));
  const full = projection(true, true);
  assert.equal(full.viewer.unavailableMedia[0].title, MYSTERY_TITLE);
  assert.deepEqual(projection(false, true).viewer, full.viewer);
  assert.deepEqual(projection(true, false).room, full.room);
  assert.equal(full.room.canManage, false);
  const policy = require('../server/room-policy');
  hub.config.roomAdministrators = { discord: [], plex: ['staff'], identities: [], discordRoles: [] };
  hub.adminEligible = actor => policy.administrator(registry, hub.config, actor.userId, hub.access);
  registry.link(viewer.userId, 'plex', 'staff', 'Viewer');
  hub.adminUsers.add(viewer.userId);
  assert.equal(projection(true, false).room.canManage, true);
  registry.unlink(viewer.userId, 'plex', 'staff');
  assert.equal(projection(true, false).room.canManage, false);
  assert.deepEqual(projection(false, true).viewer, full.viewer);
});

const video = (mediaId, duration = 3600) => ({
  serverId: 'fixture-plex',
  mediaId,
  type: 'movie',
  title: 'Movie ' + mediaId,
  duration,
});
const ticket = (f, actor) => ({ deadline: Infinity, adminEpoch: f.hub.adminEpoch, actor });
/** A night's own lineup, by media. */
const lineup = (f, key) => f.watch.roomState.queue.nights.entries(key).map(entry => entry.mediaId);

async function startPlayback(f) {
  const room = f.watch.rooms.get(f.roomId);
  for (const [viewerId, tab] of room.viewers)
    await f.watch.ready(room, tab.actor, viewerId, room.mediaVersion, true, room.readinessVersion);
  return room;
}

test('a viewer-only delivery failure cannot reveal the Mystery title before it starts', async t => {
  const f = await fixture(t);
  await f.setRoomMystery(true);
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  const id = f.viewer.watchViewerId;
  const tab = f.room.viewers.get(id);
  await tab.streamWork;
  const message = 'Movie 101 is unavailable.';
  tab.media = { ...tab.media, playbackError: message };
  assert.equal(f.view(f.viewer).mediaError, 'This video is unavailable.');
  const personal = () => f.watch.view(f.room, f.viewer, id, f.clock.now(), { room: false, viewer: true });
  assert.equal(personal().mediaError, 'This video is unavailable.');
  await f.setRoomMystery(false);
  assert.equal(personal().mediaError, message);
});

test('a matching suggestion survives a hidden selection and leaves only at the accepted start', async t => {
  const f = await fixture(t);
  const { mystery, suggestions } = f.watch.roomState;
  await f.setRoomMystery(true);
  for (const id of ['101', '103']) {
    assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id } })).status, 'applied');
    assert.equal((await f.dispatch(f.viewer, 'queue.suggest', { item: { id } })).status, 'applied');
  }
  const ids = () =>
    suggestions
      .list(f.roomId)
      .map(s => s.item.mediaId)
      .sort();
  assert.deepEqual(ids(), ['101', '103']);
  const room = await startPlayback(f);
  if (room.startAt > f.clock.now()) {
    assert.equal(mystery.observe(room), false);
    assert.deepEqual(ids(), ['101', '103']);
    f.clock.advance(room.startAt - f.clock.now());
    mystery.observe(room);
  }
  assert.equal(f.view(f.viewer).title, 'Movie 101');
  assert.deepEqual(ids(), ['103']);
  assert.deepEqual(
    f.view(f.host).suggestions.map(s => s.item.mediaId),
    ['103'],
  );
  assert.equal(mystery.observe(room), false);
  assert.equal((await f.dispatch(f.viewer, 'queue.suggest', { item: { id: '101' } })).status, 'failed');
});

test('playing a second copy of a revealed Mystery title updates the lobby before its next start', async t => {
  const f = await fixture(t);
  await f.setRoomMystery(true);
  const load = action => f.dispatch(f.host, action, { item: { id: '101' } });
  assert.equal((await load('queue.add')).status, 'applied');
  const room = await startPlayback(f);
  if (room.startAt > f.clock.now()) f.clock.advance(room.startAt - f.clock.now());
  f.watch.roomState.mystery.observe(room);
  const card = async () => (await f.watch.list(f.viewer)).find(entry => entry.id === f.roomId);
  assert.equal((await card()).title, 'Movie 101');
  const previous = room.mediaEntryId;
  const updates = [];
  f.watch.onPublish = (_, change) => {
    if (change.includeLobby) updates.push(room.mediaEntryId);
  };
  assert.equal((await load('queue.playNow')).status, 'applied');
  assert.notEqual(room.mediaEntryId, previous);
  assert.equal((await card()).art, 'mystery');
  assert.ok(updates.includes(room.mediaEntryId), 'the new hidden occurrence must replace the visible lobby card');
});

test('a recovery listing changes when an identically named video requires different access', async t => {
  const f = await fixture(t);
  const { queue, recoveries } = f.watch.roomState;
  const id = await f.watch.roomState.createClosed(f.host, { name: 'Recovery', visibility: 'public' });
  const { added } = await queue.addBulk(
    id,
    f.host.userId,
    ['101', '103'].map(mediaId => ({ serverId: 'fixture-plex', mediaId, type: 'movie', title: 'Same', duration: 60 })),
  );
  recoveries.set(id, { until: Infinity });
  f.plex.allows = async mediaId => mediaId === '101';
  const listed = async () => (await f.watch.list(f.viewer)).some(entry => entry.id === id);
  await queue.playEntry(id, f.host.userId, added[0].id);
  const before = f.watch.events.queueLobbyStamp(id);
  assert.equal(await listed(), true);
  await queue.playEntry(id, f.host.userId, added[1].id, { skipPrevious: true });
  assert.equal(await listed(), false);
  assert.notEqual(f.watch.events.queueLobbyStamp(id), before);
});

test('a Mystery lineup hides titles from everyone but its curators until each occurrence starts', async t => {
  const f = await fixture(t);
  const { mystery } = f.watch.roomState;
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '103' } })).status, 'applied');
  const before = f.view(f.viewer);
  assert.equal(before.title, 'Movie 101', 'without Mystery the lineup is ordinary');
  assert.equal(before.mystery, null);

  // Only the room's curators can turn Mystery on.
  const record = f.watch.roomState.store.get(f.roomId);
  await assert.rejects(
    f.watch.roomState.edit(f.roomId, f.viewer, record.revision, { action: 'mystery', enabled: true }, async () => true),
    /permission/,
  );
  const summary = await f.setRoomMystery(true);
  assert.equal(summary.mystery, true);

  // Selected and preparing: the viewer sees one summary, never a hidden title, ID or artwork.
  const hidden = f.view(f.viewer);
  assert.equal(hidden.title, MYSTERY_TITLE);
  assert.equal(hidden.queueSummary.current.hidden, true);
  assert.equal(hidden.queueSummary.next.hidden, true);
  assert.deepEqual(hidden.mystery, { count: 2, runtime: 150, current: false });
  const serialized = JSON.stringify(hidden);
  for (const leak of ['Movie 101', 'Movie 103', '/t/101', '/t/103', '"103"'])
    assert.equal(serialized.includes(leak), false, 'the viewer view never carries ' + leak);
  const curator = f.view(f.host);
  assert.equal(curator.title, 'Movie 101');
  assert.deepEqual(curator.mystery, { curator: true, unrevealed: true });
  assert.equal(curator.queueSummary.next.title, 'Movie 103');

  // Queue, history and journal reads hide the same titles.
  const page = mystery.queuePage(f.roomId, f.watch.roomState.queue.list(f.roomId));
  assert.deepEqual(page.items, []);
  assert.deepEqual(page.mystery, { count: 1, runtime: 90 });
  const added = {
    kind: 'queue.add',
    data: { media: { title: 'Movie 103', subtitle: '', entryId: f.watch.roomState.queue.pending(f.roomId)[0].id } },
  };
  assert.equal(mystery.journalEntry(f.roomId, added, 2).data.media.title, MYSTERY_TITLE);
  const lobby = (await f.watch.list(f.viewer)).find(entry => entry.id === f.roomId);
  assert.equal(lobby.title, MYSTERY_TITLE);
  // The lobby row's poster is the uburoom mark, never the hidden title's art; curators see the title's.
  assert.equal(lobby.art, 'mystery');
  assert.equal((await f.watch.list(f.host)).find(entry => entry.id === f.roomId).art?.item, '101');
  // Suggesting a hidden title is never refused as a duplicate, so a refusal can't reveal it; its
  // curators, who see the lineup, still are.
  const probe = await f.dispatch(f.viewer, 'queue.suggest', { item: { id: '103' } });
  assert.equal(probe.status, 'applied');
  const curatorProbe = await f.dispatch(f.host, 'queue.suggest', { item: { id: '101' } });
  assert.equal(curatorProbe.status, 'failed');
  assert.match(curatorProbe.message, /already playing/);
  assert.equal(
    (await f.dispatch(f.host, 'queue.suggestion.dismiss', { suggestionId: probe.suggestion.id })).status,
    'applied',
  );

  // The accepted start reveals the current occurrence, once and for good.
  const room = await startPlayback(f);
  if (room.startAt > f.clock.now()) {
    assert.equal(mystery.observe(room), false, 'a countdown still ahead keeps it hidden');
    f.clock.advance(room.startAt - f.clock.now());
    mystery.observe(room);
  }
  const current = f.watch.roomState.queue.current(f.roomId);
  assert.ok(current.revealedAt, 'the start is recorded on the occurrence');
  const revealed = f.view(f.viewer);
  assert.equal(revealed.title, 'Movie 101');
  assert.equal((await f.watch.list(f.viewer)).find(entry => entry.id === f.roomId).art?.item, '101');
  assert.deepEqual(revealed.mystery, { count: 1, runtime: 90, current: true });
  assert.equal(revealed.queueSummary.next.hidden, true, 'advancing never reveals the next title early');
  const shown = await f.dispatch(f.viewer, 'queue.suggest', { item: { id: '101' } });
  assert.equal(shown.status, 'failed', 'a title that has shown is refused as usual');
  assert.match(shown.message, /already playing/);
  assert.equal(
    mystery.journalEntry(f.roomId, { kind: 'queue.add', data: { media: { title: 'Movie 101', entryId: current.id } } })
      .data.media.title,
    'Movie 101',
  );

  // Pausing and seeking back to the start keep it revealed.
  assert.equal((await f.dispatch(f.host, 'media.pause')).status, 'applied');
  assert.equal((await f.dispatch(f.host, 'media.seek.absolute', { seconds: 0 })).status, 'applied');
  assert.equal(f.view(f.viewer).title, 'Movie 101');

  // Turning the room preference off shows everything; the reveal stays recorded.
  await f.setRoomMystery(false);
  assert.equal(f.view(f.viewer).queueSummary.next.title, 'Movie 103');
});

test('Mystery history counts and pages revealed occurrences across skipped titles', async t => {
  const f = await fixture(t);
  await f.setRoomMystery(true);
  const { mystery, queue } = f.watch.roomState;
  const { added } = await queue.addBulk(
    f.roomId,
    f.host.userId,
    ['101', '102', '103', '104', '105', '106', '107', '108'].map(mediaId => ({
      serverId: 'fixture-plex',
      mediaId,
      type: 'movie',
      title: 'Movie ' + mediaId,
      duration: 60,
    })),
  );
  // Each skip archives a revealed title and its unrevealed successor at the same time.
  await queue.playEntry(f.roomId, f.host.userId, added[0].id);
  for (const index of [2, 4, 6]) {
    mystery.repo.reveal(added[index - 2].id, f.clock.now());
    await queue.playEntry(f.roomId, f.host.userId, added[index].id, { skipPrevious: true });
  }
  const ops = watchOperations({
    watch: f.watch,
    hub: f.hub,
    authorized: async ctx => ({ actor: ctx.actor }),
    login: async ctx => ctx.actor,
  });
  const history = async (actor, offset, limit, total) => {
    const result = await ops.call({ headers: {}, actor }, 'room.history', {
      roomId: f.roomId,
      args: { offset, limit },
    });
    assert.equal(result.status, 200, result.value.error);
    assert.equal(result.value.total, total);
    const summary = f.view(actor).queueSummary;
    assert.equal(summary.historyCount, total);
    assert.equal(summary.historyLength, total);
    assert.equal(summary.pendingCount, 1);
    assert.equal(result.value.queueRevision, summary.queueRevision);
    const settings = await ops.call({ headers: {}, actor }, 'room.settings', { roomId: f.roomId });
    assert.equal(settings.status, 200, settings.value.error);
    assert.deepEqual(settings.value.queueSummary, summary);
    assert.equal(settings.value.mediaId, summary.current.mediaId);
    return result.value.items.map(item => item.mediaId);
  };
  assert.deepEqual(await history(f.viewer, 0, 1, 3), ['105']);
  assert.deepEqual(await history(f.viewer, 1, 2, 3), ['103', '101']);
  assert.deepEqual(await history(f.viewer, 3, 1, 3), []);
  assert.deepEqual(await history(f.host, 0, 3, 6), ['106', '105', '104']);
  await f.setRoomMystery(false);
  assert.deepEqual(await history(f.viewer, 1, 3, 6), ['105', '104', '103']);
});

test('hidden titles stay out of library progress, saved-room cards and continuation offers until their reveal', async t => {
  const f = await fixture(t);
  const { mystery, queue, store } = f.watch.roomState;
  const { repositories } = require('../server/repositories');
  const { journalAudience } = require('../server/room/journal-audience');
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  await f.setRoomMystery(true);
  const current = queue.current(f.roomId);
  const progress = repositories(store.db).queue;
  const pair = [[current.serverId, '101']];
  assert.equal(progress.libraryProgress(f.roomId, pair, 2).length, 0);
  assert.equal(progress.listProgress(f.roomId, 2).length, 0);
  assert.equal(progress.libraryProgress(f.roomId, pair).length, 1, 'curators read it as usual');

  const saved = { ...store.get(f.roomId), bookmark: { title: 'Movie 101', mediaId: '101' } };
  assert.equal(mystery.savedTitle(saved, f.viewer), MYSTERY_TITLE);
  assert.equal(mystery.savedTitle(saved, f.host), 'Movie 101');

  // The next episode of a title nobody has seen start would name its show.
  const room = f.watch.rooms.get(f.roomId);
  const ending = {
    state: 'offer',
    completed: { entryId: current.id, title: 'Movie 101' },
    next: { source: 'offer', mediaId: '102', title: 'Movie 102' },
  };
  const masked = () => mystery.view(room, { ending }).ending;
  assert.equal(masked().next, null);
  assert.equal(masked().state, 'finished');

  // The reveal opens all of it, and gives the viewer a fresh copy of the journal.
  const audience = actor => journalAudience(f.watch, f.hub, room, actor).key;
  const before = [audience(f.viewer), audience(f.host)];
  mystery.repo.reveal(current.id, f.clock.now());
  assert.notEqual(audience(f.viewer), before[0]);
  assert.equal(audience(f.host), before[1]);
  assert.equal(progress.libraryProgress(f.roomId, pair, 2).length, 1);
  assert.equal(mystery.savedTitle(saved, f.viewer), 'Movie 101');
  assert.equal(masked().next.title, 'Movie 102');
  assert.equal(masked().state, 'offer');
});

test('a night’s Mystery applies to the live room opened for it, and only its own context', async t => {
  const f = await fixture(t);
  const { mystery, store } = f.watch.roomState;
  const events = f.watch.events;
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  const night = (key, overrides = {}) => ({
    id: key,
    roomId: f.roomId,
    creatorId: store.account(f.host.userId),
    title: 'Saturday',
    description: '',
    start: new Date(Date.now() + 3600000).toISOString(),
    end: new Date(Date.now() + 7200000).toISOString(),
    timeZone: 'UTC',
    state: 'scheduled',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    discord: null,
    mystery: true,
    ...overrides,
  });
  const saturday = randomUUID();
  f.registry.transaction(() => {
    events.write(night(saturday));
    f.watch.roomState.queue.nights.appendWithin(events.get(saturday), [video('103')]);
  });
  const room = f.watch.rooms.get(f.roomId);

  // Opened without a night, the room's own preference (off) applies: a future night masks nothing.
  assert.equal(f.view(f.viewer).title, 'Movie 101');
  // Opened for the Mystery night, it is hidden for viewers and still whole for its curators.
  room.night = saturday;
  assert.equal(f.view(f.viewer).title, MYSTERY_TITLE);
  assert.equal(f.view(f.host).title, 'Movie 101');
  assert.deepEqual(f.view(f.viewer).night.key, saturday);
  // Closed, the queue is not the lineup of a night still to come; the room preference was never written.
  assert.equal(store.get(f.roomId).mystery, false);
  assert.equal(mystery.hiddenFor(f.roomId, f.viewer, { eventKey: saturday }), false);
  // Its lobby card shows the uburoom mark to viewers and the first title's poster to curators.
  const card = actor => events.projection(actor).events.find(event => event.key === saturday);
  assert.equal(card(f.viewer).art, 'mystery');
  assert.equal(card(f.host).art?.item, '103');
  // The open room keeps its night: another one cannot take its place until this one is over.
  const sunday = randomUUID();
  f.registry.transaction(() => events.write(night(sunday, { mystery: false })));
  await assert.rejects(
    f.watch.roomState.reopen(f.roomId, f.host, async () => true, { eventKey: sunday }),
    /already open for another watch night/,
  );
  assert.equal(room.night, saturday);
  assert.equal(events.get(sunday).state, 'scheduled');
  // Canceling the night leaves the room preference alone and stops hiding.
  f.registry.transaction(() => events.write(night(saturday, { state: 'canceling' })));
  assert.equal(f.view(f.viewer).title, 'Movie 101');
  assert.equal(mystery.active(store.get(f.roomId), null), false);
});

test('a closed room’s lounge shows a Mystery night’s lineup as one summary to non-curators', async t => {
  const f = await fixture(t, { maxQueue: 100 });
  const events = f.watch.events;
  await f.watch.remove(f.roomId);
  const key = randomUUID(),
    nights = f.watch.roomState.queue.nights;
  f.registry.transaction(() => {
    events.write({
      id: key,
      roomId: f.roomId,
      creatorId: f.watch.roomState.store.account(f.host.userId),
      title: 'Mystery night',
      description: '',
      start: new Date(Date.now() + 3600000).toISOString(),
      end: new Date(Date.now() + 7200000).toISOString(),
      timeZone: 'UTC',
      state: 'scheduled',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      discord: null,
      mystery: true,
    });
    nights.appendWithin(events.get(key), [video('101', 3600), video('103', 5400)]);
  });
  // The lobby names a closed night's titles to its curators only.
  const listed = actor => events.projection(actor).events.find(event => event.key === key).lineup;
  assert.deepEqual(listed(f.viewer), { total: 2 });
  assert.deepEqual(listed(f.host), { total: 2, titles: ['Movie 101', 'Movie 103'] });
  const guest = events.staged(f.roomId, f.viewer);
  assert.deepEqual(guest.lineup.items, []);
  assert.deepEqual(guest.lineup.mystery, { count: 2, runtime: 150 });
  assert.deepEqual(guest.mystery, { active: true, room: false, hidden: true });
  assert.equal(JSON.stringify(guest).includes('Movie 10'), false);
  const host = events.staged(f.roomId, f.host);
  assert.equal(host.lineup.items.length, 2);
  assert.equal(host.lineup.mystery, null);
  assert.equal(host.nights[0].mystery, true);

  // The lounge displays at most 51 titles.
  // Count every duration before rounding the full runtime to minutes.
  f.registry.transaction(() =>
    nights.appendWithin(
      events.get(key),
      Array.from({ length: 71 }, (_, i) => video(String(200 + i), 61)),
    ),
  );
  const full = events.staged(f.roomId, f.host).lineup;
  assert.equal(full.items.length, 51);
  assert.equal(full.total, 73);
  assert.equal(full.runtime, 222);
  const hidden = events.staged(f.roomId, f.viewer).lineup;
  assert.deepEqual(hidden.items, []);
  assert.deepEqual(hidden.mystery, { count: 73, runtime: full.runtime });
});

test('a new room’s draft saves its hosts and guests with the night, and a show seeds its episodes', async t => {
  const f = await fixture(t);
  const events = f.watch.events;
  const episodes = [1, 2, 3].map(n => ({
    id: '30' + n,
    type: 'episode',
    title: 'Episode ' + n,
    index: n,
    duration: 1500,
    grandparentTitle: 'Show',
  }));
  f.plex.queueItems = async ({ type, id }) => (type === 'show' && id === '300' ? episodes : []);
  f.hub.canScheduleEvents = () => true;
  let guestsAllowed = true;
  f.hub.canAllowGuests = () => guestsAllowed;
  f.hub.directory = { candidate: async (provider, subject) => ({ provider, subject, name: 'Pending Pat' }) };
  const at = new Date(Date.now() + 48 * 3600000).toISOString().slice(0, 16);
  const night = extra => ({
    room: 'new',
    requestId: randomUUID(),
    title: 'Mystery night',
    description: '',
    startLocal: at,
    durationMinutes: 120,
    timeZone: 'UTC',
    mystery: true,
    seed: [{ serverId: 'fixture-plex', mediaId: '300', type: 'show' }],
    ...extra,
  });
  const current = async () => true;
  const made = await events.schedule(
    f.host,
    night({
      allowGuests: true,
      hosts: [{ userId: f.viewer.userId }, { provider: 'discord', subject: '333333333333333333' }],
    }),
    current,
  );
  assert.equal(made.status, 'applied', made.message);
  assert.equal(made.appended, 3, 'a show seeds every episode in order');
  const record = f.watch.roomState.store.get(made.roomId);
  assert.equal(record.allowGuests, true);
  assert.deepEqual(record.hosts, [f.watch.roomState.store.account(f.viewer.userId)]);
  assert.deepEqual(
    f.watch.roomState.store.pendingHosts(made.roomId).map(person => person.name),
    ['Pending Pat'],
  );
  assert.deepEqual(lineup(f, made.eventKey), ['301', '302', '303']);
  assert.deepEqual(f.watch.roomState.queue.pending(made.roomId), [], 'the room’s queue stays empty');
  assert.equal(events.get(made.eventKey).mystery, true);
  assert.equal(record.mystery, false, 'a night’s Mystery never writes the room preference');

  // Refused room options and oversized seeds write nothing at all.
  const rooms = () => f.registry.db.prepare('SELECT count(*) AS n FROM watch_rooms').get().n;
  const before = rooms();
  guestsAllowed = false;
  const refused = await events.schedule(f.host, night({ allowGuests: true }), current);
  assert.equal(refused.status, 'forbidden');
  guestsAllowed = true;
  const limit = f.watch.roomState.queue.maxPending;
  f.watch.roomState.queue.maxPending = 2;
  try {
    const oversized = await events.schedule(f.host, night(), current);
    assert.equal(oversized.status, 'failed');
    assert.match(oversized.message, /queue limit/);
  } finally {
    f.watch.roomState.queue.maxPending = limit;
  }
  assert.equal(rooms(), before, 'no orphaned room or partial lineup');
  const existing = await events.schedule(f.host, night({ room: made.roomId, hosts: [] }), current);
  assert.equal(existing.status, 'failed', 'an existing room changes in its own settings');
});

test('Mystery redacts serverId and mediaId on unavailable unrevealed queue items while curators keep details', async t => {
  const f = await fixture(t);
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '103' } })).status, 'applied');
  await f.setRoomMystery(true);

  const room = f.watch.rooms.get(f.roomId);
  const current = f.watch.roomState.queue.current(f.roomId);
  const pending = f.watch.roomState.queue.pending(f.roomId)[0];
  const viewerTab = room.viewers.get(f.viewer.watchViewerId);
  const hostTab = room.viewers.get(f.host.watchViewerId);
  const missingCurrent = {
    id: current.id,
    mediaId: current.mediaId,
    title: current.title,
    serverId: current.serverId,
  };
  const missingPending = {
    id: pending.id,
    mediaId: pending.mediaId,
    title: pending.title,
    serverId: 'other-plex',
  };
  viewerTab.unavailableMedia = [missingCurrent, missingPending];
  hostTab.unavailableMedia = [missingCurrent, missingPending];

  const viewerView = f.view(f.viewer);
  const serializedViewer = JSON.stringify(viewerView);
  const serializedUnavailable = JSON.stringify(viewerView.unavailableMedia);
  assert.equal(viewerView.unavailableMedia.length, 2);
  for (const item of viewerView.unavailableMedia) {
    assert.equal(item.title, MYSTERY_TITLE);
    assert.equal(item.hidden, true);
    assert.equal('serverId' in item, false);
    assert.equal('mediaId' in item, false);
  }
  for (const leak of ['Movie 101', 'Movie 103', 'fixture-plex', 'other-plex', '"101"', '"103"']) {
    assert.equal(serializedUnavailable.includes(leak), false, 'unavailableMedia must not leak ' + leak);
  }
  for (const leak of ['Movie 101', 'Movie 103', 'other-plex', '"103"']) {
    assert.equal(serializedViewer.includes(leak), false, 'serialized viewer response must not leak ' + leak);
  }

  // Curators still see full unavailableMedia details.
  const hostView = f.view(f.host);
  assert.equal(hostView.unavailableMedia[0].serverId, 'fixture-plex');
  assert.equal(hostView.unavailableMedia[0].mediaId, '101');
  assert.equal(hostView.unavailableMedia[1].serverId, 'other-plex');
  assert.equal(hostView.unavailableMedia[1].mediaId, '103');

  // Once the current item is revealed, its unavailableMedia entry keeps its details while pending stays redacted.
  f.watch.roomState.mystery.repo.reveal(current.id, f.clock.now());
  const afterReveal = f.view(f.viewer);
  assert.equal(afterReveal.unavailableMedia[0].mediaId, '101');
  assert.equal(afterReveal.unavailableMedia[0].serverId, 'fixture-plex');
  assert.equal(afterReveal.unavailableMedia[1].title, MYSTERY_TITLE);
  assert.equal('serverId' in afterReveal.unavailableMedia[1], false);
  assert.equal('mediaId' in afterReveal.unavailableMedia[1], false);
});

test('an edited lineup rechecks duplicate-only selections and does not lose a concurrent removal', async t => {
  const f = await fixture(t);
  f.hub.canScheduleEvents = () => true;
  const events = f.watch.events,
    queue = f.watch.roomState.queue;
  const episode = id => ({ id, type: 'episode', duration: 90, title: 'Episode ' + id });
  const seed = [{ serverId: 'fixture-plex', mediaId: '300', type: 'show' }];
  const schedule = () =>
    events.schedule(
      f.host,
      {
        room: f.roomId,
        requestId: randomUUID(),
        title: 'Episode night',
        description: '',
        startLocal: new Date(Date.now() + 48 * 3600000).toISOString().slice(0, 16),
        durationMinutes: 120,
        timeZone: 'UTC',
        seed,
      },
      async () => true,
    );
  let key;
  const append = async () => {
    const event = events.get(key);
    const args = { eventKey: key, eventVersion: version(event), title: event.title, description: '', seed };
    args.expectedQueueRevision = queue.room(f.roomId).queueRevision;
    return events.command(f.roomId, { action: 'room.event.edit', args }, f.host, ticket(f, f.host));
  };
  const skipped = [];
  let afterExpansion;
  f.plex.queueItems = async ({ exclude }) => {
    const ids = ['301', '302', '303'].filter(id => {
      if (!exclude(id)) return true;
      skipped.push(id);
      return false;
    });
    await afterExpansion?.();
    return ids.map(episode);
  };
  const inspected = [];
  f.plex.playableItem = async id => {
    inspected.push(id);
    if (id === '301') throw new Error('Unavailable');
    return episode(id);
  };
  const made = await schedule();
  assert.equal(made.appended, 3);
  key = made.eventKey;
  const duplicate = await append();
  assert.equal(duplicate.status, 'applied', duplicate.message);
  assert.deepEqual(lineup(f, key), ['301', '302', '303']);
  assert.deepEqual(inspected, ['301', '302'], 'stop after one duplicate proves the show is playable');
  assert.deepEqual(skipped, ['301', '302', '303']);
  afterExpansion = () => f.registry.transaction(() => queue.nights.removeWithin(queue.nights.entries(key)[0]));
  await assert.rejects(append(), error => error.status === 409 && /Queue changed/.test(error.message));
  assert.deepEqual(lineup(f, key), ['302', '303']);
  // Another night is its own lineup: the same show goes into it in full.
  afterExpansion = undefined;
  const second = await schedule();
  assert.equal(second.appended, 3);
  assert.equal(events.forRoom(f.roomId).length, 2);
});

test('scheduling and editing accept multiple staged titles and enforce queue revision on edit', async t => {
  const f = await fixture(t);
  const events = f.watch.events;
  const origPlayable = f.plex.playableItem;
  f.plex.playableItem = async id =>
    String(id) === '102'
      ? { id: '102', type: 'movie', title: 'Movie 102', duration: 4200, thumb: '/t/102' }
      : origPlayable(id);
  f.hub.canScheduleEvents = () => true;
  const at = new Date(Date.now() + 48 * 3600000).toISOString().slice(0, 16);
  const current = async () => true;

  const made = await events.schedule(
    f.host,
    {
      room: 'new',
      requestId: randomUUID(),
      title: 'Double feature',
      description: '',
      startLocal: at,
      durationMinutes: 180,
      timeZone: 'UTC',
      seed: [
        { serverId: 'fixture-plex', mediaId: '101' },
        { serverId: 'fixture-plex', mediaId: '102' },
      ],
    },
    current,
  );
  assert.equal(made.status, 'applied', made.message);
  assert.equal(made.appended, 2);
  assert.deepEqual(lineup(f, made.eventKey), ['101', '102']);

  // Editing with a stale queue revision is refused without appending.
  const queueRev = f.watch.roomState.store.get(made.roomId).queueRevision;
  await assert.rejects(
    events.command(
      made.roomId,
      {
        action: 'room.event.edit',
        args: {
          eventKey: made.eventKey,
          eventVersion: made.eventVersion,
          title: 'Triple feature',
          seed: [{ serverId: 'fixture-plex', mediaId: '103' }],
          expectedQueueRevision: queueRev + 1,
        },
      },
      f.host,
      ticket(f, f.host),
    ),
    err => err.status === 409,
  );
  assert.deepEqual(lineup(f, made.eventKey), ['101', '102']);

  // Editing with the current queue revision appends the newly staged title.
  const edited = await events.command(
    made.roomId,
    {
      action: 'room.event.edit',
      args: {
        eventKey: made.eventKey,
        eventVersion: made.eventVersion,
        title: 'Triple feature',
        description: '',
        seed: [{ serverId: 'fixture-plex', mediaId: '103' }],
        expectedQueueRevision: queueRev,
      },
    },
    f.host,
    ticket(f, f.host),
  );
  assert.equal(edited.status, 'applied');
  assert.deepEqual(lineup(f, made.eventKey), ['101', '102', '103']);
});

// A live room with a night in it: `offset` minutes from now, playing `ids`.
async function planned(f, ids, { offset = 24 * 60, length = 120, ...extra } = {}) {
  const at = minutes => new Date(Date.now() + minutes * 60000).toISOString();
  const key = randomUUID(),
    { events } = f.watch;
  f.registry.transaction(() => {
    events.write({
      id: key,
      roomId: f.roomId,
      creatorId: f.watch.roomState.store.account(f.host.userId),
      title: 'Silent Saturday',
      description: '',
      start: at(offset),
      end: at(offset + length),
      timeZone: 'UTC',
      state: 'scheduled',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      discord: null,
      mystery: false,
      ...extra,
    });
    f.watch.roomState.queue.nights.appendWithin(
      events.get(key),
      ids.map(id => video(id, id === '103' ? 5400 : 3600)),
    );
  });
  return key;
}
const eventCommand = (f, key, action, args = {}, actor = f.host) =>
  f.watch.events.command(
    f.roomId,
    {
      action,
      args: {
        eventKey: key,
        eventVersion: version(f.watch.events.get(key)),
        lineupVersion: lineupVersion(f.watch.roomState.queue.nights.entries(key)),
        ...args,
      },
    },
    actor,
    ticket(f, actor),
  );
const queued = f => f.watch.roomState.queue.pending(f.roomId).map(entry => entry.mediaId);

test('a night’s videos wait below the queue, and nothing plays them until a host starts it', async t => {
  const f = await fixture(t);
  const { queue } = f.watch.roomState;
  const key = await planned(f, ['103', '105']);
  // People still use the room: the first video added plays, and the night stays put.
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  assert.equal(queue.current(f.roomId).mediaId, '101');
  assert.deepEqual(queued(f), []);
  assert.deepEqual(lineup(f, key), ['103', '105']);
  const [night] = f.view(f.viewer).nights;
  assert.deepEqual([night.key, night.count, night.runtime, night.mystery], [key, 2, 150, undefined]);
  // The end of the queue is the end of playback: no countdown runs into the night, even once it is late.
  const { start, end } = f.watch.events.get(key);
  const late = { start: new Date(Date.now() - 600000).toISOString(), end };
  f.registry.transaction(() => f.watch.events.write({ ...f.watch.events.get(key), ...late }));
  await f.watch.finishQueueMedia(f.room, {});
  assert.ok(!f.room.media);
  assert.equal(f.room.autoplayCountdown, undefined);
  assert.equal(f.watch.nextCandidate(f.roomId), null);
  assert.deepEqual(lineup(f, key), ['103', '105']);
  f.registry.transaction(() => f.watch.events.write({ ...f.watch.events.get(key), start }));
  // Clearing the queue leaves it alone too.
  await queue.clear(f.roomId, f.host.userId, queue.room(f.roomId).queueRevision);
  assert.deepEqual(lineup(f, key), ['103', '105']);
});

test('only a night’s hosts change its lineup, in an open room as in its lounge', async t => {
  const f = await fixture(t);
  const { queue } = f.watch.roomState;
  const key = await planned(f, ['103']);
  const revision = () => queue.room(f.roomId).queueRevision;
  const add = actor =>
    f.dispatch(actor, 'queue.add', { item: { id: '101' }, eventKey: key, expectedRevision: revision() });
  assert.notEqual((await add(f.viewer)).status, 'applied');
  assert.deepEqual(lineup(f, key), ['103']);
  assert.equal((await add(f.host)).status, 'applied');
  assert.deepEqual(lineup(f, key), ['103', '101']);
  assert.notEqual((await add(f.host)).status, 'applied', 'a video is in a lineup once');
  assert.ok(!f.room.media, 'adding to a night never plays');
  const [first, second] = queue.nights.entries(key);
  const change = (actor, action, args) => f.dispatch(actor, action, { expectedRevision: revision(), ...args });
  assert.notEqual((await change(f.viewer, 'queue.move', { entryId: second.id, targetRank: 0 })).status, 'applied');
  assert.equal((await change(f.host, 'queue.move', { entryId: second.id, targetRank: 0 })).status, 'applied');
  assert.deepEqual(lineup(f, key), ['101', '103']);
  assert.equal((await change(f.host, 'queue.remove', { entryId: second.id })).status, 'applied');
  assert.deepEqual(
    queue.nights.entries(key).map(entry => [entry.id, entry.rank]),
    [[first.id, 0]],
  );
  // A video deleted from its source leaves every lineup.
  assert.deepEqual(await queue.withdrawMedia([{ serverId: 'fixture-plex', mediaId: '103' }]), [f.roomId]);
  assert.deepEqual(lineup(f, key), []);
});

test('a night starts after the video that is on, and the queue carries on after it', async t => {
  const f = await fixture(t);
  const { queue } = f.watch.roomState;
  for (const id of ['101', '103'])
    assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id } })).status, 'applied');
  const key = await planned(f, ['105', '106'], { offset: -20, length: 60 });
  await assert.rejects(eventCommand(f, key, 'room.event.start', {}, f.viewer), error => error.status === 403);
  const started = await eventCommand(f, key, 'room.event.start');
  assert.equal(started.status, 'applied', started.message);
  assert.equal(queue.current(f.roomId).mediaId, '101', 'nothing is cut short');
  assert.deepEqual(queued(f), ['105', '106', '103']);
  assert.deepEqual(lineup(f, key), []);
  const night = f.watch.events.get(key);
  assert.equal(night.state, 'active');
  assert.ok(Date.parse(night.end) >= Date.now() + 7190000, 'a late start keeps its whole length');
  assert.equal(f.view(f.viewer).night.key, key);
  assert.equal(f.view(f.viewer).nights, undefined);
  // Canceling it now does not take its videos out of the queue.
  await eventCommand(f, key, 'room.event.cancel');
  assert.deepEqual(queued(f), ['105', '106', '103']);
});

test('a night started right now puts the video that is on back in the queue where it was', async t => {
  const f = await fixture(t);
  const { queue } = f.watch.roomState;
  for (const id of ['101', '105'])
    assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id } })).status, 'applied');
  f.room.position = 1200;
  const earlier = await planned(f, []);
  assert.equal((await eventCommand(f, earlier, 'room.event.start')).status, 'applied', 'any time, even a day early');
  const key = await planned(f, ['103', '106'], { mystery: true });
  const started = await eventCommand(f, key, 'room.event.start', { when: 'now' });
  assert.equal(started.message, 'Watch night started.');
  assert.equal(f.watch.events.get(earlier).state, 'completed', 'one night at a time');
  assert.equal(queue.current(f.roomId).mediaId, '103');
  assert.deepEqual(queued(f), ['106', '101', '105']);
  const [, resumed] = queue.pending(f.roomId);
  assert.equal(resumed.position, 1200);
  // What the queue already showed stays public; the night's own titles are hidden.
  const page = f.watch.roomState.mystery.queuePage(f.roomId, queue.list(f.roomId));
  assert.deepEqual(
    page.items.map(entry => entry.mediaId),
    ['101', '105'],
  );
  assert.equal(page.mystery.count, 1);
});

test('a night started in an idle room can hold its first video for Play', async t => {
  const f = await fixture(t);
  const { queue } = f.watch.roomState;
  const key = await planned(f, ['103', '105']);
  assert.equal((await eventCommand(f, key, 'room.event.start', { when: 'next', paused: true })).status, 'applied');
  assert.equal(queue.current(f.roomId).mediaId, '103');
  assert.deepEqual(queued(f), ['105']);
  assert.equal(f.room.manualPaused, true, 'it waits for a person, not for buffering');
  assert.equal(f.room.state.paused, true);
  assert.equal(f.watch.events.get(key).state, 'active');
  // Started over a video, the people are already here: it plays.
  const second = await planned(f, ['106']);
  await eventCommand(f, second, 'room.event.start', { when: 'now', paused: true });
  assert.equal(queue.current(f.roomId).mediaId, '106');
  assert.equal(f.room.manualPaused, false);
});

test('a night that never started waits for its hosts, who can queue its videos or pick a new time', async t => {
  const f = await fixture(t);
  const { events } = f.watch;
  const { store } = f.watch.roomState;
  const key = await planned(f, ['101', '103'], { offset: -300 });
  const empty = await planned(f, [], { offset: -300 });
  await events.reconcile();
  assert.ok(!events.get(empty), 'a night with nothing left to play is over');
  assert.equal(events.get(key).state, 'scheduled');
  assert.equal(events.upcoming(f.roomId), true, 'its room is kept');
  assert.equal(events.projection(f.host).events.length, 0, 'the lobby stops announcing it');
  assert.equal(f.view(f.viewer).nights[0].key, key);
  const local = new Date(Date.now() + 48 * 3600000).toISOString().slice(0, 16);
  f.hub.canScheduleEvents = () => true;
  const moved = await eventCommand(f, key, 'room.event.edit', {
    title: 'Silent Saturday',
    description: '',
    startLocal: local,
    timeZone: 'UTC',
    durationMinutes: 150,
  });
  assert.equal(moved.status, 'applied');
  assert.equal(events.projection(f.host).events.length, 1);
  assert.deepEqual(lineup(f, key), ['101', '103']);
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '103' } })).status, 'applied');
  const released = await eventCommand(f, key, 'room.event.release');
  assert.equal(released.message, 'Moved to the queue.');
  assert.deepEqual(queued(f), ['101', '103']);
  assert.ok(!events.get(key));
  assert.ok(store.get(f.roomId));
});

/** What an ordinary viewer is told of the queue: its shown titles and how many are hidden. */
const seenQueue = f => {
  const page = f.watch.roomState.queue.list(f.roomId);
  const { mystery } = f.watch.roomState;
  if (!mystery.hiddenFor(f.roomId, f.viewer, { room: f.room })) return [page.items.map(item => item.mediaId), 0];
  const shown = mystery.queuePage(f.roomId, page);
  return [shown.items.map(item => item.mediaId), shown.mystery.count];
};

test('a Mystery night’s titles stay hidden until each plays, whatever happens to the night', async t => {
  const f = await fixture(t);
  const { queue, mystery } = f.watch.roomState;
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  await startPlayback(f);
  f.clock.advance(10000);
  f.watch.roomState.mystery.observe(f.room);
  const first = await planned(f, ['103'], { mystery: true });
  assert.equal((await eventCommand(f, first, 'room.event.start')).status, 'applied');
  assert.deepEqual(seenQueue(f), [[], 1]);
  // Another Mystery takes over before the first one's film played.
  const second = await planned(f, ['105'], { mystery: true });
  assert.equal((await eventCommand(f, second, 'room.event.start')).status, 'applied');
  assert.deepEqual(queued(f), ['105', '103']);
  assert.deepEqual(seenQueue(f), [[], 2], 'the earlier surprise is still one');
  // The night itself ends.
  await eventCommand(f, second, 'room.event.cancel');
  assert.deepEqual(seenQueue(f), [[], 2]);
  assert.equal(mystery.night(f.roomId, { room: f.room })?.mystery, undefined);
  // An ordinary video added now is nobody's secret.
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '106' } })).status, 'applied');
  assert.deepEqual(seenQueue(f), [['106'], 2]);
  assert.equal(f.watch.cards.watched(f.roomId, 0), 'Movie 101', 'only what played was watched');
  // Each shows when it plays, and what played before stays shown.
  const [secret] = queue.pending(f.roomId);
  assert.equal((await f.dispatch(f.host, 'queue.playEntry', { entryId: secret.id })).status, 'applied');
  assert.equal(f.view(f.viewer).title, MYSTERY_TITLE);
  await startPlayback(f);
  f.clock.advance(10000);
  f.watch.roomState.mystery.observe(f.room);
  assert.equal(f.view(f.viewer).title, 'Movie 105');
});

test('making a night that is on a Mystery, or stopping, changes its titles still to play', async t => {
  const f = await fixture(t);
  f.hub.canScheduleEvents = () => true;
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  const key = await planned(f, ['103'], { mystery: true });
  await eventCommand(f, key, 'room.event.start');
  const edit = mystery =>
    eventCommand(f, key, 'room.event.edit', { title: 'Silent Saturday', description: '', mystery });
  assert.equal((await edit(false)).status, 'applied');
  assert.deepEqual(seenQueue(f), [['103'], 0]);
  assert.equal((await edit(true)).status, 'applied');
  assert.equal(seenQueue(f)[1], 1);
});

test('a passed-over Mystery title stays secret in the room’s history, and one night’s setting is its own', async t => {
  const f = await fixture(t);
  f.hub.canScheduleEvents = () => true;
  const { queue } = f.watch.roomState;
  const first = await planned(f, ['103', '105'], { mystery: true });
  assert.equal((await eventCommand(f, first, 'room.event.start', { paused: true })).status, 'applied');
  const second = await planned(f, ['106'], { mystery: true });
  assert.equal((await eventCommand(f, second, 'room.event.start')).status, 'applied');
  const open = await eventCommand(f, second, 'room.event.edit', {
    title: 'Silent Saturday',
    description: '',
    mystery: false,
  });
  assert.equal(open.status, 'applied');
  assert.deepEqual(seenQueue(f), [['106'], 1], 'only the second night’s film became public');
  assert.equal(f.view(f.viewer).title, MYSTERY_TITLE);
  assert.doesNotMatch(JSON.stringify(f.watch.cards.describe(f.watch.roomState.store.get(f.roomId))), /Movie 10[35]/);
  // The first film is passed over before it plays, and the other leaves the queue: nothing is hidden any more.
  const pending = queue.pending(f.roomId);
  const last = pending.find(entry => entry.mediaId === '105');
  assert.equal((await f.dispatch(f.host, 'queue.remove', { entryId: last.id })).status, 'applied');
  const play = pending.find(entry => entry.mediaId === '106');
  assert.equal((await f.dispatch(f.host, 'queue.playEntry', { entryId: play.id })).status, 'applied');
  assert.deepEqual(
    queue.history(f.roomId).items.map(item => item.mediaId),
    ['103'],
  );
  const { hiding } = f.watch.roomState.mystery;
  const level = actor => hiding.call(f.watch.roomState.mystery, f.roomId, actor, { room: f.room });
  assert.deepEqual([level(f.host), level(f.viewer)], [0, 1]);
  assert.equal(queue.history(f.roomId, { hiding: level(f.viewer) }).total, 0);
  const view = f.view(f.viewer);
  assert.equal(view.queueSummary.lastHistory, null);
  assert.equal(view.queueSummary.historyCount, 0);
  assert.doesNotMatch(JSON.stringify(view), /Movie 103/);
  assert.equal(f.view(f.host).queueSummary.lastHistory.mediaId, '103', 'its hosts still see it');
  const entry = { data: { media: { entryId: queue.history(f.roomId).items[0].id, title: 'Movie 103' } } };
  assert.equal(f.watch.roomState.mystery.journalEntry(f.roomId, entry, 1).data.media.title, MYSTERY_TITLE);
});

test('the Activity log never names a Mystery title that left before it started', async t => {
  const f = await fixture(t);
  const { queue, store } = f.watch.roomState;
  const { journalAudience } = require('../server/room/journal-audience');
  const log = actor => {
    const { hiding } = journalAudience(f.watch, f.hub, f.room, actor);
    return JSON.stringify(
      f.watch
        .journal(f.room)
        .snapshot()
        .entries.map(entry => f.watch.roomState.mystery.journalEntry(f.roomId, entry, hiding)),
    );
  };
  const first = await planned(f, ['103', '105'], { mystery: true });
  await eventCommand(f, first, 'room.event.start', { paused: true });
  const second = await planned(f, ['106', '101']);
  await eventCommand(f, second, 'room.event.start', { when: 'next' });
  const entry = id => queue.pending(f.roomId).find(item => item.mediaId === id).id;
  assert.equal((await f.dispatch(f.host, 'queue.playEntry', { entryId: entry('106') })).status, 'applied');
  assert.equal((await f.dispatch(f.host, 'queue.remove', { entryId: entry('105') })).status, 'applied');
  assert.equal((await f.dispatch(f.host, 'queue.remove', { entryId: entry('101') })).status, 'applied');
  assert.match(log(f.host), /Movie 105/);
  assert.doesNotMatch(log(f.viewer), /Movie 10[35]/);
  assert.match(log(f.viewer), /Movie 101/, 'a public title is still named');
  await queue.historyClear(f.roomId, f.host.userId);
  assert.doesNotMatch(log(f.viewer), /Movie 10[35]/, 'nor once the history is cleared');

  // One that did start stays named, though the entries from before it did are older than that.
  const third = await planned(f, ['103'], { mystery: true });
  await eventCommand(f, third, 'room.event.start', { when: 'now' });
  assert.doesNotMatch(log(f.viewer), /Movie 103/);
  await f.watch.roomState.save(f.room);
  await startPlayback(f);
  f.clock.advance(10000);
  assert.equal(f.watch.roomState.mystery.observe(f.room), true);
  f.registry.transaction(() => store.db.prepare('DELETE FROM watch_queue_entries WHERE roomId=?').run(f.roomId));
  await eventCommand(f, third, 'room.event.cancel');
  assert.match(log(f.viewer), /Movie 103/);
  const saved = store.db.prepare('SELECT entry FROM watch_room_journal WHERE roomId=?').all(f.roomId);
  assert.ok(saved.some(row => row.entry.includes('Movie 103') && !JSON.parse(row.entry).data.media.secret));
});

test('a leftover secret title hides itself, not an ordinary video in the history', async t => {
  const f = await fixture(t);
  const { mystery, queue } = f.watch.roomState;
  const first = await planned(f, ['103'], { mystery: true });
  const second = await planned(f, ['101', '106']);
  await eventCommand(f, first, 'room.event.start', { paused: true });
  await eventCommand(f, second, 'room.event.start', { when: 'next' });
  // Put the secret one back in the queue, unplayed, and pass over an ordinary one.
  const at = id => queue.pending(f.roomId).find(item => item.mediaId === id).id;
  await f.dispatch(f.host, 'queue.playEntry', { entryId: at('101') });
  await f.dispatch(f.host, 'queue.add', { item: { id: '103' } });
  f.registry.transaction(() =>
    f.registry.db
      .prepare("UPDATE watch_queue_entries SET provenance='mystery-night:x' WHERE mediaId='103' AND state='pending'")
      .run(),
  );
  await f.dispatch(f.host, 'queue.playEntry', { entryId: at('106') });
  const hiding = mystery.hiding(f.roomId, f.viewer, { room: f.room });
  assert.equal(mystery.hiddenFor(f.roomId, f.viewer, { room: f.room }), true, 'its lineup is still a mystery');
  assert.deepEqual(
    queue.history(f.roomId, { hiding }).items.map(item => item.mediaId),
    ['101'],
  );
  assert.equal(f.view(f.viewer).queueSummary.lastHistory.mediaId, '101', 'the summary agrees');
});

test('a waiting night keeps its place while its new end is being saved, and can be canceled as shown', async t => {
  const f = await fixture(t);
  f.hub.canScheduleEvents = () => true;
  const { events, roomState } = f.watch;
  const discord = { kind: 'voice', guildId: 'g', channelId: 'c' };
  const key = await planned(f, ['101'], { offset: -30, length: 60, discord });
  await eventCommand(f, key, 'room.event.start', { paused: true });
  assert.equal(f.room.nightWaits.key, key, 'held for Play, it has not started');
  const past = () => events.write({ ...events.get(key), end: new Date(Date.now() - 1000).toISOString() });
  past();
  const shown = () => events.present(events.forRoom(f.roomId)[0], roomState.store.get(f.roomId), f.host).eventVersion;
  const before = shown();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(shown(), before);
  assert.equal(before, version(events.get(key)), 'what is shown is what canceling asks about');
  // The first video begins while the room's nights are busy with something else.
  let release;
  const busy = events.lane(f.roomId, () => new Promise(resolve => (release = resolve)));
  await new Promise(resolve => setImmediate(resolve));
  const swept = events.reconcile();
  await startPlayback(f);
  Object.assign(f.room, { startAt: undefined });
  f.room.state.paused = false;
  events.began(f.room);
  const clash = { id: randomUUID(), roomId: randomUUID(), discord };
  assert.throws(() => events.liveClash(clash, f.host), /is on in that voice channel now/);
  assert.equal(events.forRoom(f.roomId).length, 1);
  release();
  await Promise.all([busy, swept]);
  await events.lane(f.roomId, async () => {});
  assert.equal(events.get(key)?.state, 'active', 'the sweep behind it leaves it be');
  assert.ok(Date.parse(events.get(key).end) > Date.now() + 3500000);
  assert.equal(f.room.nightWaits, undefined);
});

test('a night started days early is that night now, and frees its channel when it is over', async t => {
  const f = await fixture(t);
  const key = await planned(f, ['101'], { offset: 72 * 60 });
  assert.equal((await eventCommand(f, key, 'room.event.start')).status, 'applied');
  const night = f.watch.events.get(key);
  assert.ok(Math.abs(Date.parse(night.start) - Date.now()) < 60000);
  assert.ok(Math.abs(Date.parse(night.end) - Date.now() - 7200000) < 60000);
  // A few minutes early is no different, and opening the doors early leaves the plan as it is.
  for (const begins of [true, false]) {
    const g = await fixture(t);
    const soon = await planned(g, ['103'], { offset: 45 });
    const { start, end } = g.watch.events.get(soon);
    if (begins) await eventCommand(g, soon, 'room.event.start');
    else await g.watch.events.markActive(g.roomId, soon);
    const night = g.watch.events.get(soon);
    if (begins) assert.ok(Math.abs(Date.parse(night.end) - Date.now() - 7200000) < 60000);
    else assert.deepEqual([night.start, night.end], [start, end]);
  }
});

test('a night waiting behind a video does not end before its own first one', async t => {
  const f = await fixture(t);
  const { events } = f.watch;
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  await startPlayback(f);
  const key = await planned(f, ['105'], { offset: -20, length: 60, mystery: true });
  assert.equal((await eventCommand(f, key, 'room.event.start')).status, 'applied');
  assert.equal(f.room.nightWaits.key, key);
  // The video before it was paused for hours: the night's time passes with nothing of it played.
  events.write({ ...events.get(key), end: new Date(Date.now() - 1000).toISOString() });
  await events.reconcile();
  assert.equal(events.get(key)?.state, 'active');
  assert.ok(Date.parse(events.get(key).end) > Date.now() + 3500000);
  assert.deepEqual(seenQueue(f), [[], 1]);
  // Nor does another night take its voice channel in the moment before that is written down.
  const discord = { kind: 'voice', guildId: 'g', channelId: 'c', eventId: 'e1' };
  const late = () => events.write({ ...events.get(key), discord, end: new Date(Date.now() - 1000).toISOString() });
  late();
  const clash = { id: randomUUID(), roomId: randomUUID(), discord };
  assert.throws(() => events.liveClash(clash, f.host), /is on in that voice channel now/);
  assert.ok(events.standing(events.get(key)));
  events.write({ ...events.get(key), discord: null });
  // Up next and still paused is not started either.
  const [first] = f.watch.roomState.queue.pending(f.roomId);
  assert.equal((await f.dispatch(f.host, 'queue.playEntry', { entryId: first.id })).status, 'applied');
  assert.equal(f.watch.roomState.queue.pending(f.roomId).length, 0);
  await events.reconcile();
  assert.ok(Date.parse(events.get(key).end) > Date.now() + 3500000);
  // Once it plays, it has its whole length from then, and ends like any other.
  events.write({ ...events.get(key), end: new Date(Date.now() + 1000).toISOString() });
  await startPlayback(f);
  f.clock.advance(10000);
  events.began(f.room);
  await events.lane(f.roomId, async () => {});
  assert.equal(f.room.nightWaits, undefined);
  assert.ok(Date.parse(events.get(key).end) > Date.now() + 3500000);
});

test('hosts change and cancel the night they were shown, through the command every client sends', async t => {
  const f = await fixture(t);
  f.hub.canScheduleEvents = () => true;
  const { events, roomState } = f.watch;
  const key = await planned(f, ['101'], { offset: -30, length: 120 });
  const { start } = events.get(key);
  const night = () => events.present(events.get(key), roomState.store.get(f.roomId), f.host);
  const shown = night();
  const send = (action, args) =>
    f.watch.hub.dispatch(f.host, {
      roomId: f.roomId,
      action,
      args: { eventKey: key, eventVersion: shown.eventVersion, ...args },
    });
  const add = revision =>
    send('room.event.edit', {
      title: 'Silent Saturday',
      description: '',
      durationMinutes: 150,
      seed: [{ serverId: 'fixture-plex', mediaId: '103' }],
      expectedQueueRevision: revision,
    });
  const { queueRevision } = roomState.store.get(f.roomId);
  const stale = await add(queueRevision + 1);
  assert.notEqual(stale.status, 'applied');
  assert.deepEqual(lineup(f, key), ['101']);
  const added = await add(queueRevision);
  assert.equal(added.status, 'applied', added.message);
  assert.deepEqual(lineup(f, key), ['101', '103'], 'the picks arrive');
  assert.equal(events.get(key).start, start, 'a start that has passed is kept');
  // The question named a night with one video.
  const refused = await send('room.event.cancel', { lineupVersion: shown.lineupVersion });
  assert.notEqual(refused.status, 'applied');
  assert.deepEqual(lineup(f, key), ['101', '103']);
  const now = night();
  const canceled = await send('room.event.cancel', {
    eventVersion: now.eventVersion,
    lineupVersion: now.lineupVersion,
  });
  assert.equal(canceled.status, 'applied', canceled.message);
  assert.equal(events.get(key), undefined);
});

test('a voice channel holds one night at a time, however early they start', async t => {
  const f = await fixture(t);
  const { events } = f.watch;
  const discord = { kind: 'voice', guildId: 'g', channelId: 'c', eventId: 'e1', confirmed: true };
  const other = await f.watch.roomState.createClosed(f.host, {
    name: 'Next door',
    visibility: 'public',
    keepEmpty: true,
  });
  const key = await planned(f, ['101'], { discord });
  const busy = await planned({ ...f, roomId: other }, [], { offset: -10, discord: { ...discord, eventId: 'e2' } });
  events.write({ ...events.get(busy), state: 'active' });
  await assert.rejects(eventCommand(f, key, 'room.event.start'), /is on in that voice channel now/);
  assert.equal(events.get(key).state, 'scheduled');
  assert.deepEqual(lineup(f, key), ['101']);
});

test('an invite’s night is the one its lounge shows, and an old missed one waits its turn', async t => {
  const f = await fixture(t);
  const { events } = f.watch;
  const { nightCode } = require('../server/room-card');
  const missed = await planned(f, ['101'], { offset: -600 }),
    next = await planned(f, ['103'], { offset: 600 }),
    later = await planned(f, ['105'], { offset: 6000 });
  const lounge = options => events.staged(f.roomId, f.viewer, options);
  assert.equal(lounge().night.key, next);
  assert.equal(lounge({ code: nightCode(later) }).night.key, later);
  assert.equal(lounge({ code: nightCode(later) }).linked, true);
  assert.equal(lounge({ code: 'AAAAAAAA' }).night.key, next, 'a link to a night that is over shows the next one');
  assert.equal(lounge({ code: nightCode(missed) }).night.key, missed);
});

test('the lobby hears of a seek and a pause, and not of time passing', async t => {
  const f = await fixture(t);
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  await startPlayback(f);
  f.clock.advance(20000);
  const stamp = () => f.watch.progressStamp(f.room);
  const before = stamp();
  f.clock.advance(3000);
  assert.equal(stamp(), before);
  Object.assign(f.room, { position: 1500, changedAt: f.clock.now() });
  assert.notEqual(stamp(), before);
  const sought = stamp();
  f.room.state.paused = true;
  assert.notEqual(stamp(), sought);
});

test('clearing a queue a night left over its limit can be undone', async t => {
  const f = await fixture(t);
  const { queue, store } = f.watch.roomState;
  assert.equal((await f.dispatch(f.host, 'queue.add', { item: { id: '101' } })).status, 'applied');
  const key = await planned(f, ['103', '105', '106']);
  assert.equal((await eventCommand(f, key, 'room.event.start')).status, 'applied');
  queue.maxPending = 2;
  const items = queue.pending(f.roomId);
  await queue.clear(f.roomId, f.host.userId, store.get(f.roomId).queueRevision);
  const restored = { kind: 'clear', items };
  await queue.undoEdit(f.roomId, f.host.userId, restored, store.get(f.roomId).queueRevision);
  assert.deepEqual(queued(f), ['103', '105', '106']);
});

test('a retry finds the night it already made, even once its start has passed', async t => {
  const f = await fixture(t);
  f.hub.canScheduleEvents = () => true;
  const { events } = f.watch;
  const real = Date.now,
    startsAt = new Date(Math.ceil((real() + 60000) / 60000) * 60000);
  const args = {
    room: f.roomId,
    requestId: randomUUID(),
    title: 'Right now',
    description: '',
    startLocal: startsAt.toISOString().slice(0, 16),
    timeZone: 'UTC',
    durationMinutes: 120,
    seed: [{ serverId: 'fixture-plex', mediaId: '101' }],
  };
  const schedule = body => events.schedule(f.host, body, async () => true);
  const first = await schedule(args);
  assert.equal(first.status, 'applied', first.message);
  t.mock.method(Date, 'now', () => real() + 10 * 60000);
  const retry = await schedule(args);
  assert.equal(retry.eventKey, first.eventKey, retry.message);
  assert.equal(events.forRoom(f.roomId).length, 1);
  const unseen = await schedule({ ...args, requestId: randomUUID() }).catch(error => error);
  assert.match(unseen.message, /must start in the future/);
  assert.equal(events.forRoom(f.roomId).length, 1);
});
