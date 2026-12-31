'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  https = require('node:https');
const { randomUUID } = require('node:crypto');
const { createApp } = require('../server/app');
const { controlClient } = require('./helpers/control-client');
const certFile = path.join(__dirname, '../certs/server-cert.pem');
const tls = { skip: !fs.existsSync(certFile) };

/** What a client sends back about the night it is showing. */
const seen = ({ key, eventVersion, lineupVersion }) => ({ eventKey: key, eventVersion, lineupVersion });

test(
  'Discord scheduled events preserve explicit times and consent across closure/restart, reject stale edits and recover uncertain creation',
  tls,
  async t => {
    const { eventTime } = require('../server/event-time');
    assert.equal(eventTime('2030-01-11T20:00', 'America/New_York'), '2030-01-12T01:00:00.000Z');
    assert.throws(() => eventTime('2030-03-10T02:30', 'America/New_York'), /does not exist/);
    assert.throws(() => eventTime('2030-11-03T01:30', 'America/New_York'), /occurs twice/);
    const f = await fixture(t, true, { ...publishTo('share-channel-guild') }),
      creator = await f.login('host'),
      viewer = await f.login('guest');
    const remote = require('./helpers/discord-channel').discordChannel({ ...f.config, guildId: 'share-channel-guild' });
    remote.attach(f.app.hub);
    const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
      root = '/api/watch/rooms/' + id;
    await creator.call(root + '?viewer=' + randomUUID());
    await viewer.call(root + '?viewer=' + randomUUID());
    const planned = {
      title: 'Planned watch night',
      description: 'Bring popcorn',
      startLocal: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 16),
      endLocal: new Date(Date.now() + 2 * 86400000 + 7200000).toISOString().slice(0, 16),
      timeZone: 'UTC',
    };
    const schedule = async (client, extra = {}) =>
      client.call('/api/watch/events', { room: id, requestId: randomUUID(), discord: true, ...planned, ...extra });
    assert.equal((await schedule(viewer)).body.status, 'forbidden');
    assert.equal(remote.events.size, 0);
    remote.channel.eventPermitted = false;
    assert.notEqual((await schedule(creator)).body.status, 'applied');
    remote.channel.eventPermitted = true;
    await f.app.watch.remove(id);
    assert.equal((await schedule(creator)).body.status, 'applied', 'a closed saved room can be scheduled');
    assert.equal(f.app.watch.rooms.has(id), false, 'scheduling never opens a room');
    assert.equal(remote.events.size, 1);
    const native = [...remote.events.values()][0];
    assert.equal(native.name, planned.title);
    assert.equal(native.scheduledStartTimestamp, Date.parse(planned.startLocal + 'Z'));
    await f.restart();
    remote.attach(f.app.hub);
    const returning = await f.login('host');
    await f.app.watch.events.reconcile();
    assert.equal(remote.events.size, 1);
    assert.equal(f.app.watch.rooms.has(id), false);
    const edit = async change =>
      returning.call(root + '/settings', {
        revision: (await returning.call(root + '/settings')).body.revision,
        change,
      });
    await edit({ action: 'invite.reroll' });
    await f.app.watch.events.reconcile();
    assert.ok(native.entityMetadata.location.includes(f.app.watch.roomState.store.get(id).inviteCode + '?n='));
    const stale = (await returning.call(root + '/events')).body.events[0];
    native.name = 'Changed in Discord';
    const args = {
      action: 'room.event.edit',
      revision: (await returning.call(root + '/settings')).body.revision,
      ...planned,
      eventKey: stale.key,
      eventVersion: stale.eventVersion,
    };
    assert.notEqual((await returning.call(root + '/events', args)).body.status, 'applied');
    assert.equal(native.name, 'Changed in Discord');
    const current = (await returning.call(root + '/events')).body.events[0];
    await edit({ action: 'rename', name: 'Changed while editing an event', isCustom: true });
    await edit({ action: 'invite.reroll' });
    await f.app.watch.events.reconcile();
    const automatic = (await returning.call(root + '/events')).body.events[0];
    assert.equal(
      automatic.eventVersion,
      current.eventVersion,
      'automatic invite updates do not conflict with event details',
    );
    assert.equal(
      (
        await returning.call(root + '/events', {
          ...args,
          eventVersion: current.eventVersion,
          title: 'Updated watch night',
        })
      ).body.status,
      'applied',
    );
    assert.ok(native.entityMetadata.location.includes(f.app.watch.roomState.store.get(id).inviteCode + '?n='));
    const updated = (await returning.call(root + '/events')).body.events[0];
    await edit({ action: 'rename', name: 'Room changed after event edit', isCustom: true });
    native.name = 'Event changed again';
    remote.channel.eventRateLimit = { remaining: 1, wait: 50 };
    const eventConfig = f.app.watch.events.config;
    f.app.watch.events.config = { ...eventConfig, publicUrl: 'https://' + 'x'.repeat(110) + '.invalid' };
    try {
      assert.equal(
        (
          await returning.call(root + '/events', {
            action: 'room.event.cancel',
            revision: args.revision,
            ...seen(updated),
          })
        ).body.status,
        'applied',
        'cancellation does not validate an unused invite URL',
      );
    } finally {
      f.app.watch.events.config = eventConfig;
    }
    assert.equal(native.status, 4);
    assert.equal(f.app.watch.events.forRoom(id).length, 0);
    const times = {
      startLocal: planned.startLocal.slice(0, 14) + '07',
      endLocal: planned.endLocal.slice(0, 14) + '07',
    };
    assert.equal((await schedule(returning, times)).body.status, 'applied');
    const offGrid = (await returning.call(root + '/events')).body.events[0];
    const rename = {
      action: 'room.event.edit',
      eventKey: offGrid.key,
      eventVersion: offGrid.eventVersion,
      title: 'Rename only',
      description: '',
    };
    assert.equal((await returning.call(root + '/events', rename)).body.status, 'applied');
    const renamed = (await returning.call(root + '/events')).body.events[0];
    assert.equal(renamed.title, 'Rename only');
    assert.equal(renamed.start, offGrid.start);
    assert.equal(renamed.end, offGrid.end);
    assert.equal(renamed.eventId, offGrid.eventId);
    const nativeOffGrid = remote.events.get(renamed.eventId);
    assert.equal(nativeOffGrid.scheduledStartTimestamp, Date.parse(offGrid.start));
    assert.equal(nativeOffGrid.scheduledEndTimestamp, Date.parse(offGrid.end));
    assert.equal(
      (
        await returning.call(root + '/events', {
          ...rename,
          eventVersion: renamed.eventVersion,
          durationMinutes: 90,
          discord: false,
        })
      ).body.status,
      'applied',
    );
    const unlinked = (await returning.call(root + '/events')).body.events[0];
    assert.equal(unlinked.start, renamed.start);
    assert.equal(Date.parse(unlinked.end) - Date.parse(unlinked.start), 90 * 60000);
    assert.equal(unlinked.eventId, undefined);
    assert.equal(nativeOffGrid.status, 4);
    await returning.call(root + '/events', { action: 'room.event.cancel', ...seen(unlinked) });
    assert.equal(
      (await schedule(returning, { title: 'First event at this time', revision: args.revision })).body.status,
      'applied',
      'an old room revision does not block scheduling',
    );
    assert.equal(
      (await schedule(returning, { title: 'Second event at this time' })).body.status,
      'applied',
      'two events can share a start time',
    );
    for (const event of (await returning.call(root + '/events')).body.events) {
      assert.equal(
        (await returning.call(root + '/events', { action: 'room.event.cancel', ...seen(event) })).body.status,
        'applied',
      );
    }
    assert.equal(f.app.watch.events.forRoom(id).length, 0);
    remote.channel.loseEventReceipt = true;
    const uncertain = (await schedule(returning)).body;
    assert.equal(uncertain.status, 'applied', 'a lost Discord response leaves the night scheduled');
    assert.equal(uncertain.publication.confirmed, false);
    const recovered = (await returning.call(root + '/events')).body.events;
    assert.equal(recovered.length, 1);
    assert.ok(recovered[0].eventId);
    const creations = remote.calls.filter(call => call.method === 'event-create').length;
    await f.app.watch.events.reconcile();
    assert.equal(remote.calls.filter(call => call.method === 'event-create').length, creations);
    remote.channel.eventRateLimit = { remaining: 1, wait: 9000 };
    assert.equal(
      (await returning.call(root + '/events', { action: 'room.event.cancel', ...seen(recovered[0]) })).body.status,
      'applied',
    );
    const pending = (await returning.call(root + '/events')).body;
    assert.equal(pending.available, true, 'a rate limit does not become a disconnected bot');
    assert.equal(pending.events[0].cancel, true);
    await f.app.watch.events.reconcile();
    assert.equal(f.app.watch.events.forRoom(id).length, 0, 'accepted cancellation completes without reopening Share');
  },
);

test(
  'lobby watch nights follow room visibility and scheduler tier, keep their room and survive restart',
  tls,
  async t => {
    const f = await fixture(t, true, {
      ...publishTo(),
      events: { schedulers: 'admins' },
      roomAdministrators: { discord: ['100000000000000002'], plex: [], discordRoles: [] },
    });
    const remote = require('./helpers/discord-channel').discordChannel(f.config);
    remote.attach(f.app.hub);
    f.roleUsers.delete(f.subjects.guest2);
    const scheduler = await f.login('guest'),
      member = await f.login('guest2');
    const at = hours => new Date(Date.now() + hours * 3600000).toISOString().slice(0, 16);
    const night = (extra = {}) => ({
      title: 'Movie night',
      description: '',
      startLocal: at(48),
      endLocal: at(50),
      timeZone: 'UTC',
      ...extra,
    });
    const lobby = (await member.call('/api/watch/events')).body;
    assert.equal(lobby.canSchedule, false, JSON.stringify(lobby));
    assert.equal(
      (await member.call('/api/watch/events', { room: 'new', requestId: randomUUID(), ...night() })).body.status,
      'forbidden',
      'members below the tier cannot schedule',
    );
    const rooms = () => f.app.watch.roomState.store.db.prepare('SELECT COUNT(*) AS n FROM watch_rooms').get().n,
      before = rooms();
    assert.equal(
      (
        await scheduler.call('/api/watch/events', {
          room: 'new',
          requestId: randomUUID(),
          ...night({ startLocal: at(-1) }),
        })
      ).body.status,
      'failed',
    );
    assert.equal(rooms(), before, 'a rejected form leaves no room behind');
    const created = (
      await scheduler.call('/api/watch/events', { room: 'new', requestId: randomUUID(), discord: false, ...night() })
    ).body;
    assert.equal(created.status, 'applied');
    assert.equal(remote.events.size, 0, 'posting to Discord is optional');
    assert.equal(f.app.watch.rooms.has(created.roomId), false, 'scheduling never opens a room');
    const record = f.app.watch.roomState.store.get(created.roomId);
    assert.equal(record.name, 'Movie night');
    assert.equal(f.app.watch.roomState.reason(record), 'night');
    await f.app.watch.roomState.deleteEmpty(created.roomId);
    assert.ok(f.app.watch.roomState.store.get(created.roomId), 'an upcoming event keeps its room');
    const listed = (await member.call('/api/watch/events')).body.events;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].canManage, false);
    assert.equal(listed[0].invite, undefined);
    await scheduler.call('/api/watch/rooms/' + created.roomId + '/settings', {
      revision: record.revision,
      change: { action: 'visibility', visibility: 'private' },
    });
    assert.equal(
      (await member.call('/api/watch/events')).body.events.length,
      0,
      'private room events are hidden from people outside the room',
    );
    const mine = (await scheduler.call('/api/watch/events')).body.events[0];
    assert.equal(mine.canEdit, true);
    assert.match(mine.invite, new RegExp('/join/' + record.inviteCode + '\\?n=[\\w-]{8}$'));
    assert.equal(
      (
        await scheduler.call('/api/watch/rooms/' + created.roomId + '/events', {
          action: 'room.event.edit',
          ...night({ title: 'Double feature', discord: true }),
          eventKey: mine.key,
          eventVersion: mine.eventVersion,
        })
      ).body.status,
      'applied',
    );
    const native = [...remote.events.values()][0];
    assert.equal(native.name, 'Double feature', 'an edit can post the event to Discord');
    native.userCount = 4;
    await f.app.watch.events.reconcile();
    await f.restart();
    remote.attach(f.app.hub);
    const after = (await (await f.login('guest')).call('/api/watch/events')).body.events;
    assert.equal(after.length, 1);
    assert.equal(after[0].discord.interested, 4, 'the Discord interested count is kept');
    f.app.watch.events.db
      .prepare('UPDATE watch_room_events SET start=?,end=?')
      .run(new Date(Date.now() - 7200000).toISOString(), new Date(Date.now() - 60000).toISOString());
    await f.app.watch.events.reconcile();
    assert.equal(
      (await (await f.login('host')).call('/api/watch/events')).body.events.length,
      0,
      'an ended event leaves the lobby',
    );
    await Promise.all(f.app.watch.roomState.pending);
    assert.equal(f.app.watch.roomState.saved(created.roomId), undefined, 'and the room made for it goes with it');
  },
);

test(
  'scheduling a watch night commits its room, lineup and receipt once, answers retries and stages closed rooms',
  tls,
  async t => {
    const f = await fixture(t, true, { events: { schedulers: 'members' } });
    const host = await f.login('host'),
      guest = await f.login('guest');
    const db = f.app.watch.events.db,
      queue = f.app.watch.roomState.queue;
    const count = table => db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
    const at = hours => new Date(Date.now() + hours * 3600000).toISOString().slice(0, 16);
    const night = (extra = {}) => ({
      title: 'Friday film',
      description: '',
      startLocal: at(48),
      durationMinutes: 120,
      timeZone: 'UTC',
      discord: false,
      ...extra,
    });
    const schedule = (client, body) => client.call('/api/watch/events', body).then(response => response.body);
    const staged = (client, id, args) => client.call('/api/watch/rooms/' + id + '/staged', args);
    const rooms = count('watch_rooms');
    // The request names the media; the server describes it.
    const seed = [{ serverId: 'local-demo', mediaId: 'demo', title: 'Spoofed', duration: 1 }];
    const first = { room: 'new', requestId: randomUUID(), seed, ...night() };
    const [a, b] = await Promise.all([schedule(host, first), schedule(host, first)]);
    assert.equal(a.status, 'applied', JSON.stringify(a));
    assert.deepEqual([b.roomId, b.eventKey], [a.roomId, a.eventKey], 'concurrent retries converge');
    assert.equal(a.appended, 1);
    const roomId = a.roomId;
    assert.equal(count('watch_rooms'), rooms + 1);
    assert.equal(count('watch_room_events'), 1);
    assert.equal(count('watch_request_receipts'), 1);
    assert.equal(f.app.watch.rooms.has(roomId), false, 'scheduling opens no room and starts no stream');
    const [entry] = queue.nights.entries(a.eventKey);
    assert.equal(queue.pending(roomId).length, 0, 'the lineup is the night’s, not the queue');
    assert.equal(entry.title, f.app.watch.demoMedia.title || 'Test video');
    assert.equal(entry.duration, f.app.watch.demoMedia.duration);
    const retry = await schedule(host, first);
    assert.deepEqual([retry.status, retry.eventKey, retry.appended], ['applied', a.eventKey, 1], 'a lost response');
    assert.equal(count('watch_room_events'), 1);
    assert.equal(queue.nights.entries(a.eventKey).length, 1);
    const reused = await schedule(host, { ...first, title: 'Another night' });
    assert.equal(reused.status, 'failed', 'a request ID names one payload');
    assert.equal(count('watch_room_events'), 1);

    // Another night in the same room has its own lineup, whatever the first one plays.
    const second = await schedule(host, {
      room: roomId,
      requestId: randomUUID(),
      seed: [{ serverId: 'local-demo', mediaId: 'demo' }],
      ...night({ title: 'Saturday', startLocal: at(24) }),
    });
    assert.equal(second.status, 'applied', JSON.stringify(second));
    assert.equal(second.appended, 1);
    assert.equal(queue.nights.entries(a.eventKey).length, 1);

    // A failure inside the transaction leaves nothing behind.
    const limits = f.app.watch.roomState.store.limits;
    f.app.watch.roomState.store.limits = { ...limits, maxSaved: count('watch_rooms') };
    try {
      const full = await schedule(host, { room: 'new', requestId: randomUUID(), seed, ...night() });
      assert.equal(full.status, 'failed');
    } finally {
      f.app.watch.roomState.store.limits = limits;
    }
    assert.equal(count('watch_rooms'), rooms + 1, 'no orphaned room');
    assert.equal(count('watch_room_events'), 2);
    assert.equal(count('watch_request_receipts'), 2);

    // The lounge shows the next night, or the one underway; a night can be chosen explicitly.
    let view = (await staged(guest, roomId)).body;
    assert.equal(view.night.key, second.eventKey, 'the next night');
    assert.equal(view.lineup.items.length, 1);
    assert.deepEqual(view.capabilities, { suggest: true, curate: false, stage: false, open: false, schedule: false });
    assert.equal(view.night.invite, undefined, 'only managers get the invite');
    db.prepare('UPDATE watch_room_events SET start=? WHERE id=?').run(
      new Date(Date.now() - 60000).toISOString(),
      a.eventKey,
    );
    view = (await staged(guest, roomId)).body;
    assert.equal(view.night.key, a.eventKey, 'the night underway');
    assert.equal(view.night.live, true);
    assert.equal((await staged(guest, roomId, { eventKey: second.eventKey })).body.night.key, second.eventKey);
    const hostView = (await staged(host, roomId)).body;
    assert.deepEqual(hostView.capabilities, { suggest: true, curate: true, stage: true, open: true, schedule: true });
    assert.equal(hostView.nights.length, 2);

    // All hosts gives no say over a closed room.
    const settings = (await host.call('/api/watch/rooms/' + roomId + '/settings')).body;
    await host.call('/api/watch/rooms/' + roomId + '/settings', {
      revision: settings.revision,
      change: { action: 'allHosts', enabled: true },
    });
    assert.equal((await staged(guest, roomId)).body.capabilities.stage, false);
    const added = await guest.call('/api/watch/rooms/' + roomId + '/queue', {
      action: 'clear',
      expectedRevision: f.app.watch.roomState.store.get(roomId).queueRevision,
    });
    assert.equal(added.status, 403);
    const edited = await guest.call('/api/watch/rooms/' + roomId + '/events', {
      action: 'room.event.edit',
      ...night({ title: 'Renamed by All hosts' }),
      eventKey: second.eventKey,
      eventVersion: hostView.nights.length && view.night.eventVersion,
    });
    assert.notEqual(edited.body.status, 'applied');
    const latest = (await host.call('/api/watch/rooms/' + roomId + '/settings')).body;
    await host.call('/api/watch/rooms/' + roomId + '/settings', {
      revision: latest.revision,
      change: { action: 'visibility', visibility: 'private' },
    });
    assert.equal((await staged(guest, roomId)).status, 403, 'a private room stays hidden');

    // A canceled night answers its retry with that outcome.
    const keeping = (await host.call('/api/watch/rooms/' + roomId + '/settings')).body;
    await host.call('/api/watch/rooms/' + roomId + '/settings', {
      revision: keeping.revision,
      change: { action: 'keepEmpty', enabled: true },
    });
    for (const event of (await host.call('/api/watch/rooms/' + roomId + '/events')).body.events)
      await host.call('/api/watch/rooms/' + roomId + '/events', { action: 'room.event.cancel', ...seen(event) });
    const canceled = await schedule(host, first);
    assert.equal(canceled.status, 'canceled');
    assert.equal(count('watch_room_events'), 0);

    // A staged first video waiting at its start keeps the room.
    const userId = (await host.call('/api/watch/me')).body.account.id;
    await queue.clear(roomId, userId, f.app.watch.roomState.store.get(roomId).queueRevision);
    await queue.playNow(roomId, userId, { ...entry, position: 0 });
    assert.equal(queue.pending(roomId).length, 0);
    assert.ok(f.app.watch.roomState.reason(f.app.watch.roomState.store.get(roomId)));
    db.prepare('UPDATE watch_rooms SET bookmark=NULL,keepEmpty=0 WHERE id=?').run(roomId);
    assert.equal(f.app.watch.roomState.reason(f.app.watch.roomState.store.get(roomId)), 'unfinished');
    await f.app.watch.roomState.deleteEmpty(roomId);
    assert.ok(f.app.watch.roomState.store.get(roomId));
  },
);

test(
  'explicit Discord publication uses current room details, enforces host authority and preserves stable posts across restart',
  tls,
  async t => {
    const f = await fixture(t, true, { ...publishTo('share-channel-guild') });
    const remote = require('./helpers/discord-channel').discordChannel({ ...f.config, guildId: 'share-channel-guild' });
    remote.attach(f.app.hub);
    const creator = await f.login('host'),
      host = await f.login('guest');
    const id = (await creator.call('/api/watch/rooms', { keepEmpty: true, name: 'Movie night' })).body.id,
      root = '/api/watch/rooms/' + id;
    await creator.call(root + '?viewer=' + randomUUID());
    await host.call(root + '?viewer=' + randomUUID());
    const share = async (client, action = 'room.publish', preview) =>
      client.call(root + '/share', { action, ...(preview || (await client.call(root + '/share')).body.preview) });
    const edit = async change =>
      creator.call(root + '/settings', { revision: (await creator.call(root + '/settings')).body.revision, change });
    assert.equal((await share(host)).body.status, 'forbidden');
    assert.equal(remote.calls.length, 0);
    await edit({ action: 'host.add', userId: (await host.call('/api/watch/me')).body.account.id });
    await edit({ action: 'permissions', role: 'host', permissions: { roomSettings: false } });
    const stale = (await host.call(root + '/share')).body.preview;
    await creator.call(root + '?viewer=' + randomUUID());
    f.app.watch.invalidateControls(f.app.watch.rooms.get(id));
    await edit({ action: 'rename', name: 'Updated movie night', isCustom: true });
    remote.channel.beforeFetch = async () => {
      remote.channel.beforeFetch = undefined;
      await edit({ action: 'rename', name: 'Changed during publishing', isCustom: true });
      await edit({ action: 'invite.reroll' });
      f.app.watch.invalidateControls(f.app.watch.rooms.get(id));
    };
    assert.equal(
      (await share(host, 'room.publish', stale)).body.status,
      'applied',
      'a host with Room settings disabled can publish after joins, settings and playback changes',
    );
    const messageId = [...remote.messages.keys()][0];
    assert.equal(remote.messages.get(messageId).embeds[0].title, 'Changed during publishing');
    assert.ok(
      remote.messages
        .get(messageId)
        .components[0].components[0].url.endsWith(f.app.watch.roomState.store.get(id).inviteCode),
    );
    assert.equal(
      (await creator.call(root + '/share', { action: 'room.publish' })).body.status,
      'applied',
      'publishing needs no preview snapshot',
    );
    await share(creator);
    assert.equal(
      remote.calls.filter(call => call.method === 'send').length,
      1,
      'publishing twice edits the same message',
    );
    const oldPreview = (await host.call(root + '/share')).body.preview;
    await creator.call(root + '?viewer=' + randomUUID());
    f.app.watch.invalidateControls(f.app.watch.rooms.get(id));
    await edit({ action: 'rename', name: 'Changed after opening Share', isCustom: true });
    remote.channel.deleteRateLimit = { remaining: 1, wait: 50 };
    assert.equal(
      (await share(creator, 'room.unpublish', oldPreview)).body.status,
      'applied',
      'room and playback changes do not block post removal',
    );
    assert.equal(remote.messages.has(messageId), false);
    await share(creator);
    const currentMessageId = [...remote.messages.keys()][0];
    await edit({ action: 'visibility', visibility: 'private' });
    await edit({ action: 'invite.reroll' });
    await f.app.watch.publications.reconcile();
    assert.match(
      remote.messages.get(currentMessageId).components[0].components[0].url,
      new RegExp(f.app.watch.roomState.store.get(id).inviteCode + '$'),
    );
    await f.restart();
    remote.attach(f.app.hub);
    const returning = await f.login('host');
    await returning.call(root + '?viewer=' + randomUUID());
    await f.app.watch.publications.reconcile();
    assert.equal(f.app.watch.publications.records.get(id).messageId, currentMessageId);
    assert.equal(remote.calls.filter(call => call.method === 'send').length, 2);
    await f.app.watch.remove(id);
    await f.app.watch.publications.reconcile();
    const closed = remote.messages.get(currentMessageId);
    assert.deepEqual(closed.components, []);
    assert.match(closed.embeds[0].description, /^\*\*Ended <t:\d+:R>\*\*$/);
    const ended = closed.embeds[0].description;
    assert.notEqual(
      (await share(returning, 'room.publish', stale)).body.status,
      'applied',
      'a closed room cannot be published',
    );
    await returning.call(root + '/reopen', {});
    await f.app.watch.publications.reconcile();
    assert.deepEqual(remote.messages.get(currentMessageId).components, [], 'reopening does not republish');
    assert.equal(remote.messages.get(currentMessageId).embeds[0].description, ended, 'a closed post keeps its end');
    assert.equal((await share(returning)).body.status, 'applied');
    assert.equal(remote.messages.size, 1);
    remote.channel.offline = true;
    assert.notEqual((await share(returning, 'room.unpublish')).body.status, 'applied');
    assert.equal(
      (await returning.call(root + '/share')).body.removing,
      true,
      'offline removal is retained and reported as pending',
    );
    remote.channel.offline = false;
    await f.app.watch.publications.reconcile();
    assert.equal(remote.messages.size, 0);
    await share(returning);
    await f.app.watch.remove(id);
    assert.equal(
      (await share(returning, 'room.unpublish')).body.status,
      'applied',
      'a host can remove the closed room card without reopening',
    );
    assert.equal(remote.messages.size, 0);
  },
);

test(
  'Discord publication fences revoked authority, rejects unsafe destinations and reconciles a lost create receipt without duplication',
  tls,
  async t => {
    const f = await fixture(t, false, { ...publishTo() }),
      creator = await f.login('host'),
      host = await f.login('guest');
    const remote = require('./helpers/discord-channel').discordChannel(f.config);
    remote.attach(f.app.hub);
    const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
      root = '/api/watch/rooms/' + id;
    await creator.call(root + '?viewer=' + randomUUID());
    await host.call(root + '?viewer=' + randomUUID());
    const hostId = (await host.call('/api/watch/me')).body.account.id;
    const edit = async change =>
      creator.call(root + '/settings', { revision: (await creator.call(root + '/settings')).body.revision, change });
    await edit({ action: 'host.add', userId: hostId });
    const dispatch = async client => {
      const p = (await client.call(root + '/share')).body.preview;
      return client.call(root + '/share', { action: 'room.publish', epoch: p.epoch, revision: p.revision });
    };
    assert.equal(
      (
        await creator.call(root + '/command', {
          command: { action: 'room.publish' },
          epoch: (await creator.call(root + '/settings')).body.epoch,
          expiresAt: Date.now() - 1,
        })
      ).status,
      409,
    );
    assert.equal(remote.messages.size, 0, 'expired publication cannot post');
    remote.channel.guildId = undefined;
    assert.notEqual((await dispatch(creator)).body.status, 'applied');
    assert.equal(remote.messages.size, 0);
    remote.channel.guildId = f.config.guildId;
    const preview = (await host.call(root + '/share')).body.preview;
    remote.channel.beforeFetch = async () => {
      remote.channel.beforeFetch = undefined;
      await edit({ action: 'host.remove', userId: hostId });
    };
    assert.notEqual(
      (await host.call(root + '/share', { action: 'room.publish', epoch: preview.epoch, revision: preview.revision }))
        .body.status,
      'applied',
    );
    assert.equal(remote.messages.size, 0);
    remote.channel.loseReceipt = true;
    assert.notEqual((await dispatch(creator)).body.status, 'applied');
    assert.equal(remote.messages.size, 1);
    assert.equal((await dispatch(creator)).body.status, 'applied');
    assert.equal(remote.messages.size, 1);
    assert.equal(remote.calls.filter(call => call.method === 'send').length, 1);
    const messageId = [...remote.messages.keys()][0];
    remote.messages.delete(messageId);
    await edit({ action: 'rename', name: 'Changed title', isCustom: true });
    await f.app.watch.publications.reconcile();
    assert.equal(f.app.watch.publications.records.has(id), false, 'a manually deleted post is not recreated');
    const finalPreview = (await creator.call(root + '/share')).body.preview;
    remote.channel.beforeSend = async () => {
      remote.channel.beforeSend = undefined;
      await f.app.watch.remove(id);
    };
    assert.notEqual(
      (
        await creator.call(root + '/share', {
          action: 'room.publish',
          epoch: finalPreview.epoch,
          revision: finalPreview.revision,
        })
      ).body.status,
      'applied',
    );
    await f.app.watch.publications.reconcile();
    assert.deepEqual(
      [...remote.messages.values()][0].components,
      [],
      'closure during an external send cannot leave an active Join',
    );
  },
);

test(
  'Discord room posters expose only bounded cached artwork for the active publication and current media',
  tls,
  async t => {
    const f = await fixture(t, false, { ...publishTo() }),
      creator = await f.login('host');
    const remote = require('./helpers/discord-channel').discordChannel(f.config);
    remote.attach(f.app.hub);
    const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
      root = '/api/watch/rooms/' + id;
    await creator.call(root + '?viewer=' + randomUUID());
    const room = f.app.watch.rooms.get(id),
      actor = [...room.viewers.values()][0].actor;
    const image = fs.readFileSync(path.join(__dirname, '../web/assets/app-icon-192.png'));
    let reads = 0,
      allowed = true;
    const originalPlexFor = f.app.hub.mediaFor;
    f.app.hub.mediaFor = async () => ({
      allows: async () => allowed,
      artwork: async () => {
        reads++;
        return { type: 'image/png', bytes: image };
      },
    });
    room.media = {
      id: '42',
      title: 'Poster movie',
      kind: 'plex',
      format: 'unavailable',
      unavailable: true,
      duration: 60,
      resources: new Map(),
      roomServerId: 'fixture-server',
      type: 'movie',
    };
    const get = url =>
      new Promise((resolve, reject) =>
        https
          .get(url, { ca: f.cert }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode,
                bytes: Buffer.concat(chunks),
                type: response.headers['content-type'],
              }),
            );
          })
          .on('error', reject),
      );
    try {
      await f.app.watch.publications.refreshPoster(id, actor);
      const before = f.app.watch.publications.posterUrl(id);
      assert.ok(before);
      assert.equal((await get(before)).status, 404, 'unpublished artwork is not public');
      const preview = (await creator.call(root + '/share')).body.preview;
      assert.equal(
        (
          await creator.call(root + '/share', {
            action: 'room.publish',
            epoch: preview.epoch,
            revision: preview.revision,
          })
        ).body.status,
        'applied',
      );
      const message = [...remote.messages.values()][0],
        url = message.embeds[0].image.url;
      assert.equal(new URL(url).origin, f.config.publicUrl);
      assert.ok(!url.includes('token'));
      const result = await get(url);
      assert.equal(result.status, 200);
      assert.deepEqual(result.bytes, image);
      assert.equal(result.type, 'image/png');
      const calls = reads;
      await get(url);
      assert.equal(reads, calls, 'anonymous image requests never call Plex');
      assert.equal((await get(url.replace(/.$/, 'z'))).status, 404);
      room.media = { ...room.media, id: '43' };
      assert.equal((await get(url)).status, 404, 'the previous title cannot serve a new title poster');
      await f.app.watch.publications.reconcile();
      const next = message.embeds[0].image.url;
      assert.notEqual(next, url);
      assert.equal((await get(next)).status, 200);
      room.media = { ...room.media, id: '44' };
      allowed = false;
      await f.app.watch.publications.reconcile();
      assert.equal(message.embeds[0].image, undefined, 'denied artwork has no implicit provider fallback');
      allowed = true;
      assert.equal((await creator.call(root + '/share', { action: 'room.unpublish' })).body.status, 'applied');
      assert.equal((await get(next)).status, 404, 'removal revokes the cached artwork URL');
    } finally {
      room.media = undefined;
      f.app.hub.mediaFor = originalPlexFor;
    }
  },
);

test(
  'kick permission protects leader/self/hosts, removes every target tab, fences stale subscriptions and allows manual rejoining',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host'),
      host = await f.login('guest'),
      viewer = await f.login('guest2');
    const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
      root = '/api/watch/rooms/' + id;
    const creatorId = (await creator.call('/api/watch/me')).body.account.id;
    const hostId = (await host.call('/api/watch/me')).body.account.id;
    const viewerId = (await viewer.call('/api/watch/me')).body.account.id;
    await creator.call(root + '?viewer=' + randomUUID());
    await host.call(root + '?viewer=' + randomUUID());
    const tabs = [randomUUID(), randomUUID()];
    for (const tab of tabs) assert.equal((await viewer.call(root + '?viewer=' + tab)).status, 200);
    const edit = async change => {
      const current = await creator.call(root + '/settings');
      return creator.call(root + '/settings', { revision: current.body.revision, change });
    };
    const kick = async (client, userId) =>
      client.call(root + '/command', {
        command: { action: 'room.kick', args: { userId } },
        epoch: (await creator.call(root + '/settings')).body.epoch,
        expiresAt: Date.now() + 2000,
      });
    assert.equal((await kick(viewer, hostId)).body.status, 'forbidden');
    assert.equal((await edit({ action: 'host.add', userId: hostId })).status, 200);
    assert.equal((await kick(host, creatorId)).body.status, 'forbidden');
    assert.equal((await kick(host, hostId)).body.status, 'forbidden');
    await edit({ action: 'host.add', userId: viewerId });
    assert.equal((await kick(host, viewerId)).body.status, 'forbidden');
    await edit({ action: 'host.remove', userId: viewerId });
    await edit({ action: 'permissions', role: 'host', permissions: { kickParticipants: false } });
    assert.equal((await kick(host, viewerId)).body.status, 'forbidden');
    await edit({ action: 'permissions', role: 'host', permissions: { kickParticipants: true } });
    assert.equal((await kick(host, viewerId)).body.status, 'applied');
    const room = f.app.watch.rooms.get(id);
    assert.equal(
      [...room.viewers.values()].some(person => person.userId === viewerId),
      false,
    );
    for (const tab of tabs) assert.equal((await viewer.call(root + '?viewer=' + tab)).status, 403);
    const replacement = randomUUID();
    assert.equal((await viewer.call(root + '?viewer=' + replacement)).status, 200);
    assert.equal((await kick(creator, hostId)).body.status, 'applied');
    assert.equal(room.viewers.get(replacement).userId, viewerId);
    await host.call(root + '?viewer=' + randomUUID());
    assert.equal((await viewer.call('/api/watch/admin-mode', { enabled: true })).status, 200);
    assert.equal((await kick(viewer, hostId)).body.status, 'applied', 'active admin may remove hosts');
    assert.equal((await kick(viewer, creatorId)).body.status, 'forbidden', 'even an admin cannot kick the leader');
    await viewer.call('/api/watch/admin-mode', { enabled: false });
    assert.equal((await kick(creator, 'invalid')).body.status, 'unsupported');
  },
);

test(
  'privacy changes remove viewers, reconnect reservations and readiness waiters even in Everyone is host mode',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host'),
      guest = await f.login('guest');
    const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
      root = '/api/watch/rooms/' + id;
    const a = randomUUID(),
      b = randomUUID();
    await creator.call(root + '?viewer=' + a);
    await guest.call(root + '?viewer=' + b);
    const edit = async change => {
      const current = await creator.call(root + '/settings');
      return creator.call(root + '/settings', { revision: current.body.revision, change });
    };
    await edit({ action: 'allHosts', enabled: true });
    const room = f.app.watch.rooms.get(id),
      guestId = (await guest.call('/api/watch/me')).body.account.id;
    room.initialViewers.add(b);
    room.disconnectedViewers.set(randomUUID(), {
      userId: guestId,
      expires: Date.now() + 60000,
      mediaVersion: room.mediaVersion,
    });
    // The header uses the shared Engine command; settings uses the durable edit.
    for (const header of [true, false]) {
      const result = header
        ? await command(creator, id, a, 'room.visibility', { visibility: 'private' })
        : await edit({ action: 'visibility', visibility: 'private' });
      assert.equal(result.status, 200);
      assert.equal(room.visibility, 'private');
      assert.equal(
        [...room.viewers.values()].some(v => v.userId === guestId),
        false,
      );
      assert.equal(room.initialViewers.has(b), false);
      assert.equal(
        [...room.disconnectedViewers.values()].some(v => v.userId === guestId),
        false,
      );
      assert.equal((await creator.call(root + '?viewer=' + a)).body.viewers, 1);
      assert.deepEqual((await guest.call('/api/watch/rooms')).body.rooms, []);
      assert.equal((await guest.call(root + '?viewer=' + b)).status, 403);
      await edit({ action: 'visibility', visibility: 'public' });
      assert.equal((await guest.call(root + '?viewer=' + b)).status, 200);
    }
  },
);

test(
  'room-scoped People search and pending hosts recheck authority and activate only on provider sign-in',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host');
    const id = (await creator.call('/api/watch/rooms', { name: 'Host directory', keepEmpty: true })).body.id;
    const root = '/api/watch/rooms/' + id;
    const edit = async (client, change) => {
      const current = await creator.call(root + '/settings');
      return client.call(root + '/settings', { revision: current.body.revision, change });
    };
    f.app.hub.directory.discord = async () => [{ subject: f.subjects.guest, name: 'Future guest' }];
    const count = f.app.registry.directory().length;
    const found = await creator.call(root + '/people?q=Future');
    assert.equal(found.status, 200);
    assert.equal(found.body.results[0].userId, undefined);
    assert.equal(
      (
        await edit(creator, {
          action: 'host.pending.add',
          provider: 'discord',
          subject: f.subjects.guest,
          name: 'Forged name',
        })
      ).status,
      200,
    );
    assert.equal(f.app.registry.directory().length, count);
    assert.equal(
      f.app.watch.roomState.store.pendingHosts(id)[0].name,
      'Future guest',
      'Provider label is authoritative',
    );
    const guest = await f.login('guest');
    const me = await guest.call('/api/watch/me');
    assert.equal(me.status, 200);
    assert.equal(f.app.watch.roomState.store.pendingHosts(id).length, 0);
    assert.ok(f.app.watch.roomState.store.get(id).hosts.includes(me.body.account.id));
    assert.equal((await guest.call(root + '/people?q=Demo')).status, 403);
    assert.equal(
      (await edit(creator, { action: 'permissions', role: 'host', permissions: { addHosts: true } })).status,
      200,
    );
    assert.equal((await guest.call(root + '/people?q=Demo')).status, 200);
    assert.equal((await edit(guest, { action: 'host.remove', userId: me.body.account.id })).status, 403);
    // Suspend an external lookup, then revoke the caller's delegation while it waits.
    let entered, finish;
    const waiting = new Promise(resolve => (entered = resolve)),
      release = new Promise(resolve => (finish = resolve));
    f.app.hub.directory.cache.clear();
    f.app.hub.directory.discord = async () => {
      entered();
      await release;
      return [];
    };
    const search = guest.call(root + '/people?q=Demo');
    await waiting;
    await edit(creator, { action: 'permissions', role: 'host', permissions: { addHosts: false } });
    finish();
    assert.equal((await search).status, 403);
  },
);

test(
  'All hosts and pending assignments persist over restart without promoting arbitrary users into private rooms',
  tls,
  async t => {
    const f = await fixture(t, true),
      creator = await f.login('host');
    const id = (
      await creator.call('/api/watch/rooms', {
        name: 'Persistent roles',
        visibility: 'private',
        keepEmpty: true,
        permissions: { allHosts: true },
      })
    ).body.id;
    f.app.hub.directory.discord = async () => [{ subject: '100000000000000088', name: 'Future' }];
    let settings = (await creator.call('/api/watch/rooms/' + id + '/settings')).body;
    assert.equal(
      (
        await creator.call('/api/watch/rooms/' + id + '/settings', {
          revision: settings.revision,
          change: { action: 'host.pending.add', provider: 'discord', subject: '100000000000000088' },
        })
      ).status,
      200,
    );
    await f.restart();
    const leader = await f.login('host'),
      guest = await f.login('guest');
    settings = (await leader.call('/api/watch/rooms/' + id + '/settings')).body;
    assert.equal(settings.allHosts, true);
    assert.equal(settings.pendingHosts.length, 1);
    assert.deepEqual(settings.hosts, []);
    assert.equal((await guest.call('/api/watch/rooms/saved')).body.rooms.length, 0);
    assert.equal((await guest.call('/api/watch/rooms/' + id + '/settings')).status, 403);
    assert.equal((await guest.call('/api/watch/rooms/' + id + '/reopen', {})).status, 403);
  },
);

// The one text channel the Discord fixture offers, allowed for publishing in its server.
const SHARE_CHANNEL = '100000000000000050';
const publishTo = (guildId = 'fixture') => ({
  discordGuildDefaults: {
    [guildId]: { externalEvents: true, textChannels: [SHARE_CHANNEL], defaultTextChannel: SHARE_CHANNEL },
  },
});

async function fixture(t, disk = false, settings = {}) {
  const cert = fs.readFileSync(certFile),
    directory = disk ? fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-room-live-')) : undefined;
  const subjects = { host: '100000000000000001', guest: '100000000000000002', guest2: '100000000000000003' },
    role = '100000000000000099';
  const config = {
    cert,
    key: fs.readFileSync(path.join(__dirname, '../certs/server-key.pem')),
    publicUrl: 'https://localhost',
    ownerId: subjects.host,
    guildId: 'fixture',
    channels: ['fixture'],
    demo: true,
    unifiedAccounts: true,
    demoSubjects: subjects,
    roomAdministrators: { discord: [], plex: [], discordRoles: [role] },
    ...settings,
    ...(disk
      ? {
          accountFile: path.join(directory, 'accounts.sqlite'),
          credentialKeyFile: path.join(directory, 'original.key'),
        }
      : {}),
  };
  const roleUsers = new Set([subjects.guest2]);
  let app;
  async function start() {
    app = createApp(config);
    app.access.connect({
      isMember: () => true,
      refresh: async () => true,
      voiceChannel: () => undefined,
      validVoiceChannel: () => false,
      hasRole: (id, requested) => requested === role && roleUsers.has(id),
      checkGuildMember: async () => true,
      options: () => ({ available: true }),
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    config.publicUrl = 'https://localhost:' + app.server.address().port;
  }
  await start();
  const controls = controlClient(t, config, cert);
  t.after(async () => {
    await app.close();
    if (directory) {
      assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('uburoom-room-live-'));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  async function login(persona) {
    const identity = await new Promise((resolve, reject) => {
      const request = https.request(
        config.publicUrl + '/api/watch/demo-login',
        { method: 'POST', ca: cert, headers: { Origin: config.publicUrl, 'Content-Type': 'application/json' } },
        response => {
          let raw = '';
          response.on('data', bytes => (raw += bytes));
          response.on('end', () => resolve(JSON.parse(raw)));
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify({ persona }));
    });
    return { call: (route, data) => controls.request(route, data, { Authorization: 'Bearer ' + identity.token }) };
  }
  return {
    get app() {
      return app;
    },
    config,
    cert,
    login,
    roleUsers,
    subjects,
    async restart() {
      await app.close();
      await start();
    },
  };
}
async function command(client, id, viewer, action, args) {
  const response = await client.call('/api/watch/rooms/' + id + '?viewer=' + viewer);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const state = response.body;
  const applied = await client.call('/api/watch/rooms/' + id + '/command', {
    viewerId: viewer,
    epoch: state.epoch,
    expiresAt: Date.now() + 2900,
    command: { action, args },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  return applied;
}

test('reopen is authorized, and the join that follows it admits only a valid viewer', tls, async t => {
  const f = await fixture(t),
    creator = await f.login('host'),
    guest = await f.login('guest');
  const id = (await creator.call('/api/watch/rooms', { name: 'Atomic reopen', keepEmpty: true })).body.id;
  const first = (await creator.call('/api/watch/rooms/' + id + '?viewer=' + randomUUID())).body;
  await creator.call('/api/watch/rooms/' + id + '/close', { epoch: first.epoch });
  assert.equal((await guest.call('/api/watch/rooms/' + id + '/reopen', { viewerId: randomUUID() })).status, 403);
  assert.equal(f.app.watch.rooms.has(id), false, 'Someone who may not reopen the room cannot open it');
  assert.equal((await creator.call('/api/watch/rooms/' + id + '/reopen', { viewerId: 'invalid' })).status, 400);
  assert.equal(f.app.watch.rooms.get(id).viewers.size, 0, 'An invalid viewer is never admitted');
  const viewer = randomUUID(),
    opened = await creator.call('/api/watch/rooms/' + id + '/reopen', {
      viewerId: viewer,
      quality: 'direct',
      subtitles: 'browser',
    });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.id, id);
  assert.equal(opened.body.state.id, id);
  assert.equal(opened.body.state.roomName, 'Atomic reopen');
  assert.ok(
    f.app.watch.rooms.get(id).viewers.has(viewer),
    'The join that follows admits the viewer and returns its authorized state',
  );
});

test(
  'authenticated durable rooms close/reopen and survive a server restart with stable roles, paused progress and fresh epochs',
  tls,
  async t => {
    const f = await fixture(t, true),
      creator = await f.login('host'),
      host = await f.login('guest');
    const id = (await creator.call('/api/watch/rooms', { name: 'Saved fixture room', visibility: 'public' })).body.id,
      viewer = randomUUID();
    await command(creator, id, viewer, 'media.load', { mediaId: 'demo', quality: 'direct' });
    await command(creator, id, viewer, 'media.pause');
    await command(creator, id, viewer, 'media.seek.absolute', { seconds: 23.5 });
    let settings = (await creator.call('/api/watch/rooms/' + id + '/settings')).body;
    const hostId = (await host.call('/api/watch/me')).body.account.id;
    settings = (
      await creator.call('/api/watch/rooms/' + id + '/settings', {
        revision: settings.revision,
        change: { action: 'host.add', userId: hostId },
      })
    ).body;
    const epoch = settings.epoch,
      creatorId = settings.creator.id;
    assert.equal((await creator.call('/api/watch/rooms/' + id + '/close', { epoch: randomUUID() })).status, 409);
    assert.equal((await creator.call('/api/watch/rooms/' + id + '/close', { epoch })).status, 200);
    assert.equal(f.app.watch.rooms.size, 0);
    assert.equal((await host.call('/api/watch/rooms/saved')).body.rooms[0].name, 'Saved fixture room');
    await f.restart();
    const returning = await f.login('guest');
    const results = await Promise.all([
      returning.call('/api/watch/rooms/' + id + '/reopen', {}),
      returning.call('/api/watch/rooms/' + id + '/reopen', {}),
    ]);
    assert.ok(results.every(result => result.status === 200 && result.body.id === id));
    assert.equal(f.app.watch.rooms.size, 1);
    const state = (await returning.call('/api/watch/rooms/' + id + '?viewer=' + randomUUID())).body;
    assert.equal(state.state.paused, true);
    assert.equal(state.state.position, 23.5);
    assert.notEqual(state.epoch, epoch);
    settings = (await returning.call('/api/watch/rooms/' + id + '/settings')).body;
    assert.equal(settings.creator.id, creatorId);
    assert.equal(settings.hosts[0].id, hostId);
    await returning.call('/api/watch/rooms/' + id + '/close', { epoch: settings.epoch });
    f.app.watch.demoMedia = undefined;
    assert.equal((await returning.call('/api/watch/rooms/' + id + '/reopen', {})).status, 409);
    assert.ok(f.app.watch.roomState.store.get(id).bookmark, 'unavailable media retains the bookmark');
    settings = (await returning.call('/api/watch/rooms/' + id + '/settings')).body;
    assert.equal(
      (
        await returning.call('/api/watch/rooms/' + id + '/settings', {
          revision: settings.revision,
          change: { action: 'bookmark.clear' },
        })
      ).status,
      200,
    );
    assert.equal((await returning.call('/api/watch/rooms/' + id + '/reopen', {})).status, 200);
  },
);

test(
  'viewer defaults, private host management, stale edits and host-departure permissions are enforced through room sockets',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host'),
      guest = await f.login('guest');
    const id = (await creator.call('/api/watch/rooms', { name: 'Permission room' })).body.id,
      a = randomUUID(),
      b = randomUUID();
    await command(creator, id, a, 'media.load', { mediaId: 'demo', quality: 'direct' });
    await guest.call('/api/watch/rooms/' + id + '?viewer=' + b);
    assert.equal((await command(guest, id, b, 'media.pause')).body.status, 'applied');
    assert.equal((await command(guest, id, b, 'media.seek.absolute', { seconds: 2 })).body.status, 'forbidden');
    assert.equal(
      (await command(guest, id, b, 'media.load', { mediaId: 'demo', quality: 'direct' })).body.status,
      'forbidden',
    );
    await command(creator, id, a, 'media.play');
    await creator.call('/api/watch/rooms/' + id + '/leave', { viewerId: a });
    const room = f.app.watch.rooms.get(id);
    assert.ok(room);
    assert.equal(room.state.paused, true);
    assert.equal((await command(guest, id, b, 'media.play')).body.status, 'forbidden');
    const selectionPolicy = (await creator.call('/api/watch/rooms/' + id + '/settings')).body;
    await creator.call('/api/watch/rooms/' + id + '/settings', {
      revision: selectionPolicy.revision,
      change: { action: 'permissions', role: 'viewer', permissions: { chooseMedia: true } },
    });
    assert.equal(
      (await command(guest, id, b, 'media.ready.start', { readinessId: room.readinessId })).body.status,
      'forbidden',
      'readiness override cannot bypass Continue without host',
    );
    await creator.call('/api/watch/rooms/' + id + '?viewer=' + a);
    let settings = (await creator.call('/api/watch/rooms/' + id + '/settings')).body;
    const before = settings.revision;
    settings = (
      await creator.call('/api/watch/rooms/' + id + '/settings', {
        revision: before,
        change: { action: 'permissions', role: 'viewer', permissions: { seek: true, continueWithoutHost: true } },
      })
    ).body;
    assert.equal(
      (
        await creator.call('/api/watch/rooms/' + id + '/settings', {
          revision: before,
          change: { action: 'rename', name: 'Stale edit' },
        })
      ).status,
      409,
    );
    assert.equal((await command(guest, id, b, 'media.seek.absolute', { seconds: 7 })).body.status, 'applied');
    await creator.call('/api/watch/rooms/' + id + '/leave', { viewerId: a });
    assert.equal((await command(guest, id, b, 'media.play')).body.status, 'applied');
    const guestId = (await guest.call('/api/watch/me')).body.account.id;
    await creator.call('/api/watch/rooms/' + id + '?viewer=' + a);
    settings = (await creator.call('/api/watch/rooms/' + id + '/settings')).body;
    settings = (
      await creator.call('/api/watch/rooms/' + id + '/settings', {
        revision: settings.revision,
        change: { action: 'host.add', userId: guestId },
      })
    ).body;
    settings = (
      await creator.call('/api/watch/rooms/' + id + '/settings', {
        revision: settings.revision,
        change: { action: 'visibility', visibility: 'private' },
      })
    ).body;
    assert.equal((await guest.call('/api/watch/rooms/' + id + '?viewer=' + b)).status, 200);
    assert.equal(
      (
        await guest.call('/api/watch/rooms/' + id + '/settings', {
          revision: settings.revision,
          change: { action: 'host.remove', userId: settings.creator.id },
        })
      ).status,
      403,
    );
    const transferred = await creator.call('/api/watch/rooms/' + id + '/settings', {
      revision: settings.revision,
      change: { action: 'creator.transfer', userId: guestId },
    });
    assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
    assert.equal((await guest.call('/api/watch/rooms/' + id + '?viewer=' + b)).body.roomRole, 'creator');
    f.app.watch.canView = async () => false;
    const inaccessible = await guest.call('/api/watch/rooms/' + id + '/settings');
    assert.equal(inaccessible.status, 200, 'creator management does not require playback entitlement');
    assert.equal(
      (await guest.call('/api/watch/rooms/' + id + '/close', { epoch: inaccessible.body.epoch })).status,
      200,
    );
  },
);

test(
  'configured role administrators explicitly enable creator rights and lose private access when the role or mode is removed',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host'),
      admin = await f.login('guest2');
    const id = (
      await creator.call('/api/watch/rooms', { name: 'Private room', visibility: 'private', keepEmpty: true })
    ).body.id;
    assert.equal((await admin.call('/api/watch/me')).body.adminEligible, true);
    assert.equal((await admin.call('/api/watch/rooms/saved')).body.total, 0);
    assert.equal((await admin.call('/api/watch/rooms/' + id + '/settings')).status, 403);
    assert.equal((await admin.call('/api/watch/admin-mode', { enabled: true })).body.adminMode, true);
    assert.equal((await admin.call('/api/watch/rooms/saved')).body.total, 1);
    let settings = (await admin.call('/api/watch/rooms/' + id + '/settings')).body;
    assert.ok(settings.capabilities.manageHosts);
    assert.equal(settings.hosts.length, 0);
    const oldSlug = f.app.watch.rooms.get(id).slug;
    settings = (
      await admin.call('/api/watch/rooms/' + id + '/settings', {
        revision: settings.revision,
        change: { action: 'rename', name: 'Moderated name' },
      })
    ).body;
    assert.equal(settings.creator.name, 'Demo host');
    const active = f.app.watch.rooms.get(id);
    assert.equal(active.slug, 'moderated-name');
    assert.ok(active.previousSlugs.has(oldSlug));
    const redirect = await new Promise((resolve, reject) => {
      https
        .get(f.config.publicUrl + '/room/' + oldSlug, { ca: f.cert }, res => {
          resolve({ status: res.statusCode, location: res.headers.location });
        })
        .on('error', reject);
    });
    assert.equal(redirect.status, 200, 'unauthenticated requests cannot resolve a private room rename');
    assert.equal(redirect.location, undefined);
    assert.equal((await admin.call('/api/watch/admin-mode', { enabled: false })).body.adminMode, false);
    assert.equal((await admin.call('/api/watch/rooms/saved')).body.total, 0);
    await admin.call('/api/watch/admin-mode', { enabled: true });
    f.roleUsers.clear();
    assert.equal((await admin.call('/api/watch/me')).body.adminMode, false);
    f.roleUsers.add(f.subjects.guest2);
    assert.equal(
      (await admin.call('/api/watch/me')).body.adminMode,
      false,
      'role restoration cannot reactivate old consent',
    );
    assert.equal((await admin.call('/api/watch/rooms/' + id + '/settings')).status, 403);
  },
);

test(
  'queue Play now and Skip to dispatch through validation and history replay consumes only the selected row',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host'),
      guest = await f.login('guest');
    const id = (await creator.call('/api/watch/rooms', { name: 'Queue selections' })).body.id,
      viewer = randomUUID();
    const route = '/api/watch/rooms/' + id;
    await command(creator, id, viewer, 'media.load', { mediaId: 'demo', quality: 'direct' });
    const entries = [];
    for (const title of ['First', 'Second', 'Third', 'Fourth', 'Fifth']) {
      const added = await creator.call(route + '/queue', {
        action: 'add',
        item: {
          serverId: 'local-demo',
          mediaId: 'demo',
          type: 'movie',
          title,
          duration: f.app.watch.demoMedia.duration,
        },
      });
      assert.equal(added.status, 200);
      entries.push(added.body.added);
    }
    const play = {
      action: 'playEntry',
      entryId: entries[2].id,
      expectedRevision: f.app.watch.roomState.queue.summary(id).queueRevision,
    };
    assert.equal((await guest.call(route + '/queue', play)).status, 403);
    assert.equal((await creator.call(route + '/queue', { ...play, expectedRevision: 0 })).status, 409);
    assert.equal((await creator.call(route + '/queue', play)).status, 200);
    let state = (await creator.call(route + '?viewer=' + viewer)).body;
    assert.equal(state.queueSummary.current.id, entries[2].id);
    assert.deepEqual(
      (await creator.call(route + '/queue')).body.items.map(item => item.title),
      ['First', 'Second', 'Fourth', 'Fifth'],
    );
    await command(creator, id, viewer, 'media.pause');
    await command(creator, id, viewer, 'media.seek.absolute', { seconds: 17 });
    const skipped = await creator.call(route + '/queue', {
      action: 'skipTo',
      entryId: entries[3].id,
      expectedRevision: state.queueSummary.queueRevision,
    });
    assert.equal(skipped.status, 200);
    const remaining = (await creator.call(route + '/queue')).body.items;
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].title, 'Fifth');
    assert.equal(remaining[0].rank, 0, 'Skip to reindexes the remaining queue from zero');
    const history = (await creator.call(route + '/history')).body;
    assert.equal(history.items.find(item => item.id === entries[0].id).outcome, 'skipped');
    assert.equal(history.items.find(item => item.id === entries[1].id).outcome, 'skipped');
    const savedDemo = f.app.watch.demoMedia;
    f.app.watch.demoMedia = undefined;
    assert.equal(
      (await creator.call(route + '/history', { action: 'replay', entryId: entries[2].id, resume: true })).status,
      400,
    );
    assert.ok(f.app.watch.roomState.queue.getEntry(entries[2].id), 'failed preparation preserves the source history');
    f.app.watch.demoMedia = savedDemo;
    assert.equal(
      (await creator.call(route + '/history', { action: 'replay', entryId: entries[2].id, resume: true })).status,
      200,
    );
    state = (await creator.call(route + '?viewer=' + viewer)).body;
    assert.equal(state.state.position, 17);
    assert.equal(state.queueSummary.current.title, 'Third');
    assert.notEqual(state.queueSummary.current.id, entries[2].id);
    assert.equal(f.app.watch.roomState.queue.getEntry(entries[2].id), null);
    assert.equal(state.queueSummary.historyCount, history.total);
    assert.equal(
      (await creator.call(route + '/history', { action: 'replay', entryId: entries[3].id, resume: false })).status,
      200,
    );
    state = (await creator.call(route + '?viewer=' + viewer)).body;
    assert.equal(state.state.position, 0);
    assert.equal(state.queueSummary.current.title, 'Fourth');
    assert.equal(f.app.watch.roomState.queue.getEntry(entries[3].id), null);
    const oldest = (await creator.call(route + '/history')).body.items.at(-1);
    const goBack = { action: 'goBack', entryId: oldest.id, expectedRevision: state.queueSummary.queueRevision };
    assert.equal((await guest.call(route + '/history', goBack)).status, 403);
    assert.equal((await creator.call(route + '/history', { ...goBack, expectedRevision: 0 })).status, 409);
    assert.equal((await creator.call(route + '/history', goBack)).status, 200);
    state = (await creator.call(route + '?viewer=' + viewer)).body;
    assert.equal(state.queueSummary.current.title, oldest.title);
    assert.equal(state.queueSummary.historyCount, 0);
    assert.deepEqual(
      (await creator.call(route + '/queue')).body.items.map(item => item.title),
      ['First', 'Second', 'Third', 'Fourth', 'Fifth'],
    );
  },
);

test(
  'live bulk commands normalize Plex episodes, enforce capabilities before catalog access and reject stale revisions',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host'),
      guest = await f.login('guest');
    const id = (await creator.call('/api/watch/rooms', { name: 'Bulk queue room' })).body.id,
      a = randomUUID(),
      b = randomUUID();
    await command(creator, id, a, 'media.load', { mediaId: 'demo', quality: 'direct' });
    const room = f.app.watch.rooms.get(id),
      originalMedia = room.mediaVersion,
      current = f.app.watch.roomState.queue.current(id);
    const episodes = [301, 302, 303].map((id, index) => ({
      id: String(id),
      type: 'episode',
      title: 'Episode ' + (index + 1),
      duration: 120,
      showTitle: 'Fixture show',
      parentTitle: 'Season 1',
    }));
    const requests = [],
      catalog = {
        principal: 'bulk-fixture',
        queueItems: async ({ exclude, ...query }) => {
          assert.deepEqual(
            episodes.filter(item => exclude(item.id)),
            [],
            'all three episodes are new candidates',
          );
          requests.push(query);
          return episodes;
        },
      };
    f.app.hub.mediaFor = async () => catalog;
    f.app.watch.providers.primary.identity = async () => 'fixture-plex';
    await guest.call('/api/watch/rooms/' + id + '?viewer=' + b);
    const bulk = { action: 'bulk', type: 'show', mediaId: '900', unfinished: true, includeSpecials: true };
    assert.equal((await guest.call('/api/watch/rooms/' + id + '/queue', bulk)).status, 403);
    assert.equal(requests.length, 0, 'an unprivileged viewer cannot trigger a Plex expansion');
    let listed = (await creator.call('/api/watch/rooms/' + id + '/queue')).body;
    const staleRevision = listed.queueRevision;
    const expanded = await creator.call('/api/watch/rooms/' + id + '/queue', {
      ...bulk,
      expectedRevision: listed.queueRevision,
    });
    assert.equal(expanded.status, 200, JSON.stringify(expanded.body));
    assert.equal(expanded.body.addedCount, 3);
    assert.deepEqual(requests, [{ type: 'show', id: '900', includeSpecials: true }]);
    listed = (await creator.call('/api/watch/rooms/' + id + '/queue')).body;
    assert.deepEqual(
      listed.items.map(item => [item.mediaId, item.serverId, item.type, item.title]),
      episodes.map(item => [item.id, 'fixture-plex', 'episode', item.title]),
    );
    assert.equal(f.app.watch.roomState.queue.current(id).id, current.id);
    assert.equal(room.mediaVersion, originalMedia);
    for (const action of ['bulk', 'shuffle']) {
      const response = await creator.call('/api/watch/rooms/' + id + '/queue', {
        ...(action === 'bulk' ? bulk : { action }),
        expectedRevision: staleRevision,
      });
      assert.equal(response.status, 409, JSON.stringify(response.body));
      assert.match(response.body.error, /Queue changed/);
    }
    assert.equal(requests.length, 1, 'stale bulk commands fail before fetching catalog pages');
  },
);

test('held bulk expansions recheck a guest capability and active viewer after Plex returns', tls, async t => {
  for (const revoke of ['permission', 'viewer'])
    await t.test(revoke, async sub => {
      const f = await fixture(sub),
        creator = await f.login('host'),
        guest = await f.login('guest');
      const id = (await creator.call('/api/watch/rooms', { name: 'Revoked bulk room' })).body.id,
        a = randomUUID(),
        b = randomUUID();
      await command(creator, id, a, 'media.load', { mediaId: 'demo', quality: 'direct' });
      let settings = (await creator.call('/api/watch/rooms/' + id + '/settings')).body;
      settings = (
        await creator.call('/api/watch/rooms/' + id + '/settings', {
          revision: settings.revision,
          change: { action: 'permissions', role: 'viewer', permissions: { addQueue: true } },
        })
      ).body;
      await guest.call('/api/watch/rooms/' + id + '?viewer=' + b);
      let started = false,
        release;
      const held = new Promise(resolve => {
        release = resolve;
      });
      const catalog = {
        principal: 'held-bulk-fixture',
        queueItems: async () => {
          started = true;
          await held;
          return [{ id: '301', type: 'episode', title: 'Held episode', duration: 120 }];
        },
      };
      f.app.hub.mediaFor = async () => catalog;
      f.app.watch.providers.primary.identity = async () => 'fixture-plex';
      const before = f.app.watch.roomState.queue.list(id),
        current = f.app.watch.roomState.queue.current(id);
      const pending = guest.call('/api/watch/rooms/' + id + '/queue', {
        action: 'bulk',
        type: 'show',
        mediaId: '900',
        includeSpecials: false,
        unfinished: false,
        expectedRevision: before.queueRevision,
      });
      try {
        const deadline = Date.now() + 2000;
        while (!started && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(started, true, 'the allowed guest reached the awaited Plex expansion');
        if (revoke === 'permission') {
          const updated = await creator.call('/api/watch/rooms/' + id + '/settings', {
            revision: settings.revision,
            change: { action: 'permissions', role: 'viewer', permissions: { addQueue: false } },
          });
          assert.equal(updated.status, 200, JSON.stringify(updated.body));
        } else assert.equal((await guest.call('/api/watch/rooms/' + id + '/leave', { viewerId: b })).status, 200);
      } finally {
        release();
      }
      const rejected = await pending;
      assert.equal(rejected.status, 403, JSON.stringify(rejected.body));
      const after = f.app.watch.roomState.queue.list(id);
      assert.equal(after.total, 0);
      assert.equal(after.queueRevision, before.queueRevision);
      assert.equal(f.app.watch.roomState.queue.current(id).id, current.id);
    });
});

test(
  'closed room shuffle and clear use the saved Engine branch while ordinary viewers cannot discover or edit it',
  tls,
  async t => {
    const f = await fixture(t),
      creator = await f.login('host'),
      guest = await f.login('guest');
    const id = (await creator.call('/api/watch/rooms', { name: 'Closed queue room' })).body.id,
      viewer = randomUUID();
    await command(creator, id, viewer, 'media.load', { mediaId: 'demo', quality: 'direct' });
    const episodes = [301, 302, 303].map(id => ({
      id: String(id),
      type: 'episode',
      title: 'Episode ' + id,
      duration: 120,
    }));
    let requests = 0;
    const catalog = {
      principal: 'saved-queue-fixture',
      queueItems: async () => {
        requests++;
        return episodes;
      },
    };
    f.app.hub.mediaFor = async () => catalog;
    f.app.watch.providers.primary.identity = async () => 'fixture-plex';
    assert.equal(
      (
        await creator.call('/api/watch/rooms/' + id + '/queue', {
          action: 'bulk',
          type: 'show',
          mediaId: '900',
          unfinished: false,
          includeSpecials: false,
        })
      ).status,
      200,
    );
    const settings = (await creator.call('/api/watch/rooms/' + id + '/settings')).body;
    assert.equal((await creator.call('/api/watch/rooms/' + id + '/close', { epoch: settings.epoch })).status, 200);
    assert.equal(f.app.watch.rooms.has(id), false);
    assert.equal(f.app.hub.rooms.has(id), false);
    assert.equal((await guest.call('/api/watch/rooms/saved')).body.total, 0);
    for (const data of [undefined, { action: 'shuffle' }]) {
      assert.equal((await guest.call('/api/watch/rooms/' + id + '/queue', data)).status, 403);
    }
    assert.equal(requests, 1, 'hidden-room requests do not fetch its catalog');
    let listed = (await creator.call('/api/watch/rooms/' + id + '/queue')).body;
    const originalIds = listed.items.map(item => item.id).sort();
    const shuffled = await creator.call('/api/watch/rooms/' + id + '/queue', {
      action: 'shuffle',
      expectedRevision: listed.queueRevision,
    });
    assert.equal(shuffled.status, 200, JSON.stringify(shuffled.body));
    listed = (await creator.call('/api/watch/rooms/' + id + '/queue')).body;
    assert.deepEqual(listed.items.map(item => item.id).sort(), originalIds);
    assert.deepEqual(
      listed.items.map(item => item.rank),
      [0, 1, 2],
    );
    assert.equal(
      (
        await creator.call('/api/watch/rooms/' + id + '/queue', {
          action: 'clear',
          expectedRevision: listed.queueRevision,
        })
      ).status,
      200,
    );
    listed = (await creator.call('/api/watch/rooms/' + id + '/queue')).body;
    assert.equal(listed.total, 0);
    const saved = f.app.watch.roomState.store.get(id);
    assert.equal(saved.bookmark.mediaId, 'demo');
    assert.equal(f.app.watch.rooms.has(id), false);
  },
);

test('empty disposal honors the keep toggle, queue and 90 percent retention boundary', tls, async t => {
  const f = await fixture(t),
    creator = await f.login('host');
  const make = async options => (await creator.call('/api/watch/rooms', options)).body.id;
  const empty = await make({ name: 'Disposable' });
  await f.app.watch.remove(empty);
  assert.throws(() => f.app.watch.roomState.store.get(empty), /unavailable/);
  const kept = await make({ name: 'Kept', keepEmpty: true });
  await f.app.watch.remove(kept);
  assert.equal(f.app.watch.roomState.store.get(kept).keepEmpty, true);
  for (const fraction of [0.89, 0.9]) {
    const id = await make({ name: 'Progress' }),
      viewer = randomUUID();
    await command(creator, id, viewer, 'media.load', { mediaId: 'demo', quality: 'direct' });
    await command(creator, id, viewer, 'media.pause');
    const room = f.app.watch.rooms.get(id);
    await command(creator, id, viewer, 'media.seek.absolute', { seconds: room.media.duration * fraction });
    await f.app.watch.remove(id);
    if (fraction < 0.9) assert.ok(f.app.watch.roomState.store.get(id).bookmark);
    else assert.throws(() => f.app.watch.roomState.store.get(id), /unavailable/);
  }
});

test('a room nobody kept waits a week for its unfinished video, and a queue alone never saves it', tls, async t => {
  const f = await fixture(t),
    creator = await f.login('host'),
    state = f.app.watch.roomState,
    db = state.store.db,
    day = 86400000;
  const saved = async () => (await creator.call('/api/watch/rooms/saved')).body;
  const start = async options => (await creator.call('/api/watch/rooms', options)).body.id;
  const item = { serverId: 'fixture-server', mediaId: '9', type: 'movie', title: 'Next film', duration: 60 };
  const queued = await start({}),
    half = await start({}),
    kept = await start({ name: 'Sunday films', keepEmpty: true });
  const userId = state.store.get(queued).creatorId;
  for (const id of [queued, kept]) await state.queue.addBulk(id, userId, [item]);
  const viewer = randomUUID();
  await command(creator, half, viewer, 'media.load', { mediaId: 'demo', quality: 'direct' });
  await command(creator, half, viewer, 'media.pause');
  await command(creator, half, viewer, 'media.seek.absolute', { seconds: 10 });
  assert.equal((await saved()).unfinished, 0, 'an open room nobody kept is in the list of rooms instead');
  for (const id of [queued, half, kept]) await f.app.watch.remove(id);
  assert.throws(() => state.store.get(queued), /unavailable/, 'a queue alone does not save a room');

  const list = await saved();
  assert.deepEqual([list.total, list.unfinished, list.kept, list.old], [2, 1, 1, 0]);
  assert.deepEqual(
    list.rooms.map(room => [room.id, room.group, room.queued]),
    [
      [half, 'unfinished', 0],
      [kept, 'kept', 1],
    ],
  );
  assert.ok(list.rooms[0].remaining > 0);
  assert.equal(list.rooms[0].expiresAt, state.store.get(half).lastAccessedAt + 7 * day);
  assert.equal(list.rooms[1].title, 'Next film');
  assert.equal(list.rooms[1].expiresAt, undefined);

  const age = (id, days) =>
    db.prepare('UPDATE watch_rooms SET lastAccessedAt=? WHERE id=?').run(f.app.watch.clock.now() - days * day, id);
  age(half, 6.9);
  age(kept, 400);
  await state.maintain();
  assert.ok(state.store.get(half), 'still within its week');
  age(half, 7.1);
  await state.maintain();
  assert.throws(() => state.store.get(half), /unavailable/);
  assert.ok(state.store.get(kept), 'a kept room stays until someone deletes it');
});

test('old rooms stay until their creator tidies up, which keeps the chosen, open and planned ones', tls, async t => {
  const f = await fixture(t),
    creator = await f.login('host'),
    guest = await f.login('guest'),
    state = f.app.watch.roomState,
    db = state.store.db;
  // Marked as the migration marks them, before any of them closes.
  db.exec(
    'CREATE TEMP TRIGGER old AFTER INSERT ON watch_rooms BEGIN UPDATE watch_rooms SET untidied=1 WHERE id=NEW.id; END',
  );
  const ids = {};
  for (const name of ['open', 'keep', 'drop', 'later', 'night'])
    ids[name] = (await creator.call('/api/watch/rooms', { name })).body.id;
  await f.app.watch.remove(ids.keep);
  ids.other = (await guest.call('/api/watch/rooms', { name: 'other' })).body.id;
  db.prepare('UPDATE watch_rooms SET lastAccessedAt=1000').run();
  for (const [name, id] of Object.entries(ids))
    if (f.app.watch.rooms.has(id) && name !== 'open') await f.app.watch.remove(id);
  const start = Date.now() + 86400000;
  const scheduled = await creator.call('/api/watch/events', {
    room: ids.night,
    requestId: randomUUID(),
    discord: false,
    title: 'Saturday',
    description: '',
    startLocal: new Date(start).toISOString().slice(0, 16),
    endLocal: new Date(start + 7200000).toISOString().slice(0, 16),
    timeZone: 'UTC',
  });
  assert.equal(scheduled.body.status, 'applied', JSON.stringify(scheduled.body));
  await state.maintain();
  for (const id of Object.values(ids)) assert.ok(state.store.get(id), 'nothing old is deleted before the choice');

  assert.deepEqual(
    (await creator.call('/api/watch/rooms/old')).body.rooms.map(room => room.name).sort(),
    ['drop', 'keep', 'later'],
    'open rooms, planned rooms and other people’s rooms are not offered',
  );
  const tidy = (client, body) => client.call('/api/watch/rooms/tidy', body);
  assert.equal((await tidy(creator, { remove: [ids.other] })).status, 403);
  assert.equal((await tidy(creator, { keep: [ids.keep], remove: [ids.keep] })).status, 400);
  const done = await tidy(creator, { keep: [ids.keep], remove: [ids.drop, ids.open, randomUUID()] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { kept: 3, deleted: 1 });
  assert.ok(state.store.get(ids.keep).lastAccessedAt > 1000, 'keeping a room counts as using it');
  assert.throws(() => state.store.get(ids.drop), /unavailable/);
  for (const name of ['keep', 'open', 'night']) {
    const { keepEmpty, untidied } = state.store.get(ids[name]);
    assert.deepEqual([keepEmpty, untidied], [true, false], name);
  }
  assert.equal(state.store.get(ids.later).untidied, true, 'a room not named stays undecided');
  assert.equal((await creator.call('/api/watch/rooms/saved')).body.old, 1);
});

test('a room’s cleanup, scheduling and reopening take turns, and each looks again before deleting', tls, async t => {
  const f = await fixture(t, true, { roomLimits: { minRetained: 0, inactiveDays: 1 } }),
    creator = await f.login('host'),
    state = f.app.watch.roomState,
    { events } = f.app.watch,
    db = state.store.db;
  const start = async name => {
    const id = (await creator.call('/api/watch/rooms', { name, keepEmpty: true })).body.id;
    await f.app.watch.remove(id);
    return id;
  };
  const age = id => db.prepare('UPDATE watch_rooms SET lastAccessedAt=1000 WHERE id=?').run(id);
  const hold = () => {
    let release;
    const held = new Promise(resolve => (release = resolve));
    return { held, release };
  };
  const at = Date.now() + 86400000;
  const plan = room =>
    creator.call('/api/watch/events', {
      room,
      requestId: randomUUID(),
      discord: false,
      title: 'Saturday',
      description: '',
      startLocal: new Date(at).toISOString().slice(0, 16),
      durationMinutes: 120,
      timeZone: 'UTC',
    });

  // Tidying and scheduling the same room, both behind other night work, used to wait on each other for good.
  const both = await start('Both');
  db.prepare('UPDATE watch_rooms SET untidied=1 WHERE id=?').run(both);
  const work = hold();
  const busy = events.lane(both, () => work.held);
  const tidied = creator.call('/api/watch/rooms/tidy', { remove: [both] }),
    planned = plan(both);
  await new Promise(resolve => setTimeout(resolve, 50));
  work.release();
  await busy;
  const [tidy, night] = await Promise.all([tidied, planned]);
  assert.equal(tidy.status, 200, JSON.stringify(tidy.body));
  assert.equal(night.body.status === 'applied', !!state.saved(both), 'one of them wins, and the other says so');

  // Keeping a room someone is already deleting reports what became of it.
  const contested = await start('Contested');
  db.prepare('UPDATE watch_rooms SET untidied=1 WHERE id=?').run(contested);
  const slow = hold();
  const posts = f.app.watch.publications.removeForDeletedRoom;
  let deleting;
  const reached = new Promise(resolve => (deleting = resolve));
  f.app.watch.publications.removeForDeletedRoom = async id => {
    deleting();
    await slow.held;
    return posts.call(f.app.watch.publications, id);
  };
  const gone = state.destroy(contested, () => true);
  await reached;
  const keeping = creator.call('/api/watch/rooms/tidy', { keep: [contested] });
  await new Promise(resolve => setTimeout(resolve, 50));
  slow.release();
  assert.equal(await gone, true);
  f.app.watch.publications.removeForDeletedRoom = posts;
  assert.equal((await keeping).body.kept, 0);

  // Old age: the room is opened, kept again or given a night while the sweep waits.
  const kept = await start('Kept'),
    old = await start('Old');
  age(kept);
  age(old);
  const gate = hold();
  const waiting = [kept, old].map(id => events.lane(id, () => gate.held));
  const swept = state.maintain(Date.now());
  await new Promise(resolve => setTimeout(resolve, 20));
  db.prepare('UPDATE watch_rooms SET lastAccessedAt=? WHERE id=?').run(Date.now(), kept);
  gate.release();
  await Promise.all([swept, ...waiting]);
  assert.ok(state.saved(kept), 'used again meanwhile');
  assert.equal(state.saved(old), undefined);

  // Selecting Keep is using the room.
  age(kept);
  const { revision } = state.store.get(kept);
  const edited = await creator.call('/api/watch/rooms/' + kept + '/settings', {
    revision,
    change: { action: 'keepEmpty', enabled: true },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await state.maintain(Date.now());
  assert.ok(state.saved(kept));

  // An ended night's sweep, waiting while its host moves the night.
  assert.equal((await plan(kept)).body.status, 'applied');
  const [event] = events.forRoom(kept);
  const move = (from, to) =>
    db
      .prepare('UPDATE watch_room_events SET start=?,end=? WHERE id=?')
      .run(new Date(from).toISOString(), new Date(to).toISOString(), event.id);
  move(Date.now() - 7200000, Date.now() - 60000);
  const later = hold();
  const moving = events.lane(kept, () => later.held.then(() => move(at, at + 7200000)));
  const reconciled = events.reconcile();
  await new Promise(resolve => setTimeout(resolve, 20));
  later.release();
  await Promise.all([moving, reconciled]);
  assert.ok(events.get(event.id), 'the moved night survives');
});

test('Saved queues and Tidy up show only what someone may still see, and whose room it is', tls, async t => {
  const f = await fixture(t),
    creator = await f.login('host'),
    state = f.app.watch.roomState;
  const id = (await creator.call('/api/watch/rooms', { name: 'Films', keepEmpty: true })).body.id;
  const item = { serverId: 'fixture-server', mediaId: '9', type: 'movie', title: 'Next film', duration: 60 };
  await state.queue.addBulk(id, state.store.get(id).creatorId, [item]);
  await f.app.watch.remove(id);
  const actor = { userId: state.store.get(id).creatorId, name: 'Host' };
  const { cards } = f.app.watch;
  const year = cards.year;
  t.after(() => (cards.year = year));
  let allowed = true;
  cards.year = async () => void (allowed = false);
  await assert.rejects(state.list(actor, { current: async () => allowed }), error => error.status === 403);
  // A room deleted during the lookup is not in the answer either.
  cards.year = async () => void (await state.destroy(id, () => true));
  assert.deepEqual((await state.list(actor)).rooms, []);
});

test('inactivity cleanup respects its floor, occupied rooms and last access rather than checkpoints', tls, async t => {
  const f = await fixture(t, false, { roomLimits: { minRetained: 1, inactiveDays: 1 } }),
    creator = await f.login('host');
  const state = f.app.watch.roomState,
    ids = [];
  for (let i = 0; i < 3; i++) {
    const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id;
    ids.push(id);
    await f.app.watch.remove(id);
    state.store.db.prepare('UPDATE watch_rooms SET lastAccessedAt=? WHERE id=?').run(1000 + i, id);
  }
  await state.maintain(Date.now());
  assert.equal(state.store.db.prepare('SELECT COUNT(*) AS n FROM watch_rooms').get().n, 1);
  assert.equal(state.store.get(ids[2]).id, ids[2]);
  const room = state.store.get(ids[2]);
  await state.store.checkpoint(room.id, room.checkpointRevision, null);
  assert.equal(state.store.get(room.id).lastAccessedAt, 1002, 'background writes are not access');
});

test('room and server capacity count accounts once and reserve disconnected people', tls, async t => {
  const f = await fixture(t, false, { roomLimits: { maxMembers: 1, maxPeople: 2 } }),
    creator = await f.login('host'),
    guest = await f.login('guest'),
    third = await f.login('guest2');
  const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id;
  const a = randomUUID(),
    b = randomUUID();
  assert.equal((await creator.call('/api/watch/rooms/' + id + '?viewer=' + a)).status, 200);
  assert.equal((await creator.call('/api/watch/rooms/' + id + '?viewer=' + b)).status, 200);
  assert.equal((await guest.call('/api/watch/rooms/' + id + '?viewer=' + randomUUID())).status, 429);
  assert.equal((await third.call('/api/watch/me')).status, 429);
  const room = f.app.watch.rooms.get(id);
  for (const v of room.viewers.values()) v.at = Date.now() - 11000;
  f.app.watch.review(room);
  // Every viewer has lapsed, so the room is frozen. Anyone admitted can wake it, but those who dropped keep their places.
  assert.equal((await guest.call('/api/watch/rooms/' + id + '?viewer=' + randomUUID())).status, 429);
  assert.equal((await creator.call('/api/watch/rooms/' + id + '?viewer=' + a)).status, 200);
});

test(
  'reboot recovery waits for expected participants, expires paused, and honors pause or permitted Play',
  tls,
  async t => {
    const f = await fixture(t, true),
      creator = await f.login('host'),
      guest = await f.login('guest');
    const id1 = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
      a1 = randomUUID(),
      b1 = randomUUID();
    const id2 = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
      a2 = randomUUID(),
      b2 = randomUUID();
    const closed = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id;

    await command(creator, id1, a1, 'media.load', { mediaId: 'demo', quality: 'direct' });
    await guest.call('/api/watch/rooms/' + id1 + '?viewer=' + b1);
    await command(creator, id1, a1, 'media.play');

    await command(creator, id2, a2, 'media.load', { mediaId: 'demo', quality: 'direct' });
    await guest.call('/api/watch/rooms/' + id2 + '?viewer=' + b2);
    await command(creator, id2, a2, 'media.play');

    await f.app.watch.remove(closed);
    await f.restart();
    assert.equal(f.app.watch.roomState.recoveries.has(closed), false);

    const host = await f.login('host'),
      viewer = await f.login('guest');
    const joined = await viewer.call('/api/watch/rooms/' + id1 + '?viewer=' + b1);
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(joined.body.recovery.missing, 1);
    assert.equal(joined.body.state.paused, true);

    // Ready with missing participant keeps paused recovery; expiry clears recovery paused.
    const room1 = f.app.watch.rooms.get(id1);
    for (const [key, v] of room1.viewers)
      await f.app.watch.ready(room1, v.actor, key, room1.mediaVersion, true, room1.readinessVersion);
    assert.ok(room1.recovery, 'missing viewer prevents resume');

    // Permitted Play bypasses waiting for missing participant; explicit Pause cancels resume intent.
    await host.call('/api/watch/rooms/' + id2 + '?viewer=' + a2);
    const room2 = f.app.watch.rooms.get(id2);
    assert.equal(room2.recovery.wasPlaying, true);
    assert.equal((await command(host, id2, a2, 'media.play')).body.status, 'applied');
    assert.equal(room2.recovery, undefined);
    await command(host, id2, a2, 'media.pause');
    assert.equal(room2.manualPaused, true);
    assert.equal(room2.state.paused, true);

    await f.app.watch.roomState.maintain(room1.recovery.until + 1);
    assert.equal(room1.recovery, undefined);
    assert.equal(room1.state.paused, true);
    assert.equal(room1.manualPaused, true);

    // Re-establish resume across returning participants when all expected viewers become ready.
    await command(host, id2, a2, 'media.play');
    await viewer.call('/api/watch/rooms/' + id2 + '?viewer=' + b2);
    await f.restart();
    const host2 = await f.login('host'),
      viewer2 = await f.login('guest');
    await host2.call('/api/watch/rooms/' + id2 + '?viewer=' + a2);
    await viewer2.call('/api/watch/rooms/' + id2 + '?viewer=' + b2);
    const resumed = f.app.watch.rooms.get(id2);
    for (const [key, v] of resumed.viewers)
      await f.app.watch.ready(resumed, v.actor, key, resumed.mediaVersion, true, resumed.readinessVersion);
    assert.equal(resumed.recovery, undefined);
    assert.equal(resumed.manualPaused, false);
  },
);

test('saved and open limits remain separate under concurrent room creation', tls, async t => {
  const f = await fixture(t, false, { roomLimits: { maxSaved: 3, maxOpen: 2, minRetained: 0 } }),
    creator = await f.login('host');
  const attempts = await Promise.all(
    Array.from({ length: 3 }, () => creator.call('/api/watch/rooms', { keepEmpty: true })),
  );
  assert.equal(attempts.filter(reply => reply.status === 201).length, 2);
  assert.equal(attempts.filter(reply => reply.status === 429).length, 1);
  await f.app.watch.remove(attempts.find(reply => reply.status === 201).body.id);
  assert.equal((await creator.call('/api/watch/rooms', { keepEmpty: true })).status, 201);
  for (const id of [...f.app.watch.rooms.keys()]) await f.app.watch.remove(id);
  assert.equal(
    (await creator.call('/api/watch/rooms', { keepEmpty: true })).status,
    429,
    'closed records still consume saved slots',
  );
});

test('missing queue media remains removable, blocks raw additions and restores without a media grant', tls, async t => {
  const f = await fixture(t),
    client = await f.login('host'),
    viewer = randomUUID();
  const id = (await client.call('/api/watch/rooms', { keepEmpty: true })).body.id,
    root = '/api/watch/rooms/' + id;
  await client.call(root + '?viewer=' + viewer);
  const room = f.app.watch.rooms.get(id),
    queue = f.app.watch.roomState.queue,
    plex = f.app.watch.providers.primary.root;
  const item = { serverId: 'fixture-server', mediaId: '9', type: 'movie', title: 'Missing movie', duration: 60 };
  f.app.hub.mediaFor = async () => plex;
  plex.allows = async () => true;
  f.app.watch.providers.primary.identity = async () => item.serverId;
  plex.availability = async ids => new Map(ids.map(id => [id, false]));
  const missing = () =>
    Object.assign(new Error('Missing movie is unavailable.'), { code: 'MEDIA_UNAVAILABLE', status: 409 });
  plex.playableItem = async () => {
    throw missing();
  };
  plex.prepare = async () => {
    throw missing();
  };
  const rejected = await command(client, id, viewer, 'queue.add', {
    item,
    queueRevision: queue.room(id).queueRevision,
  });
  assert.notEqual(rejected.body.status, 'applied');
  assert.equal(queue.pending(id).length, 0);
  await queue.playNow(id, room.ownerId, item);
  room.media = await f.app.watch.roomState.savedSource(plex, { ...item, position: 0 });
  room.media.roomServerId = item.serverId;
  const response = await client.call(root + '?viewer=' + viewer);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const state = response.body;
  assert.equal(state.unavailableMedia[0].mediaId, '9');
  assert.equal(state.mediaError, 'Missing movie is unavailable.');
  assert.equal(state.mediaUrl, undefined);
  assert.equal(state.tracks, undefined);
  assert.equal((await client.call(root + '/close', { epoch: state.epoch })).status, 200);
  const reopened = await client.call(root + '/reopen', { viewerId: viewer });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.equal(reopened.body.state.unavailableMedia[0].mediaId, '9');
  assert.equal(reopened.body.state.mediaUrl, undefined);
  const entry = queue.current(id);
  const removed = await command(client, id, viewer, 'queue.remove', {
    entryId: entry.id,
    queueRevision: queue.room(id).queueRevision,
  });
  assert.equal(removed.body.status, 'applied');
  assert.deepEqual((await client.call(root + '?viewer=' + viewer)).body.unavailableMedia, []);
});

test('scheduling goes to the default room when nobody can create rooms, and opens the night there', tls, async t => {
  const f = await fixture(t, false, { defaultRoom: true, roomCreators: 'nobody', events: { schedulers: 'members' } }),
    host = await f.login('host'),
    id = f.app.watch.roomState.defaultId;
  const at = hours => new Date(Date.now() + hours * 3600000).toISOString().slice(0, 16);
  const night = (room, start = 48) => ({
    room,
    requestId: randomUUID(),
    title: 'Movie night',
    description: '',
    startLocal: at(start),
    endLocal: at(start + 2),
    timeZone: 'UTC',
  });
  const listed = (await host.call('/api/watch/events')).body;
  assert.deepEqual([listed.canCreateRooms, listed.home.id, listed.home.canSchedule], [false, id, true]);
  assert.notEqual((await host.call('/api/watch/events', night('new'))).body.status, 'applied');
  const before = f.app.watch.roomState.store.db.prepare('SELECT COUNT(*) AS n FROM watch_rooms').get().n;
  const scheduled = await host.call('/api/watch/events', night(id));
  assert.equal(scheduled.body.status, 'applied', JSON.stringify(scheduled.body));
  assert.equal(f.app.watch.roomState.store.db.prepare('SELECT COUNT(*) AS n FROM watch_rooms').get().n, before);
  const event = (await host.call('/api/watch/events')).body.events.find(entry => entry.roomId === id);
  assert.ok(event, 'the night is listed against the default room');
});

for (const [sharedRoom, ending] of [
  [false, 'reconnect'],
  [true, 'restart'],
]) {
  test(
    `frozen ${sharedRoom ? 'single' : 'standard'} rooms keep queue fences and reconnect grace through ${ending}`,
    tls,
    async t => {
      const f = await fixture(t, ending === 'restart', sharedRoom ? { defaultRoom: true, roomCreators: 'nobody' } : {}),
        creator = await f.login('host');
      const id = sharedRoom
        ? (await creator.call('/api/watch/rooms')).body.rooms[0].id
        : (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id;
      const viewerId = randomUUID();
      await command(creator, id, viewerId, 'media.load', { mediaId: 'demo', quality: 'direct' });
      const watch = f.app.watch,
        room = watch.rooms.get(id),
        viewer = room.viewers.get(viewerId);
      room.position = 20;
      room.changedAt = watch.clock.now();
      room.state.paused = true;
      viewer.trackChoice = { audioId: 'fixture-audio', subtitleId: 'off' };
      viewer.at = watch.clock.now() - 10001;
      watch.review(room);
      await room.saving;
      assert.equal(room.frozen, true);
      assert.equal(f.app.hub.rooms.get(id), room);
      const saved = room.disconnectedViewers.get(viewerId),
        version = room.mediaVersion,
        media = room.media;
      assert.ok(saved);
      assert.equal(
        (await f.app.hub.dispatch(viewer.actor, { roomId: id, action: 'media.play' })).status,
        'unavailable',
      );
      const item = { serverId: 'local-demo', mediaId: 'demo', type: 'movie', title: 'Fixture', duration: 60 };
      const add = await creator.call('/api/watch/rooms/' + id + '/queue', { action: 'add', item });
      assert.equal(add.status, 200, JSON.stringify(add.body));
      const selected = await creator.call('/api/watch/rooms/' + id + '/queue', { action: 'playNow', item });
      assert.equal(selected.status, 200, JSON.stringify(selected.body));
      assert.equal(room.frozen, true);
      assert.equal(room.media, media);
      assert.equal(room.mediaVersion, version);
      assert.equal(room.disconnectedViewers.get(viewerId), saved);
      assert.deepEqual(saved.trackChoice, { audioId: 'fixture-audio', subtitleId: 'off' });
      assert.equal(watch.roomState.store.get(id).bookmark.position, 0);
      assert.equal(watch.roomState.store.get(id).bookmark.mediaId, 'demo');
      assert.equal(room.viewers.size, 0);
      assert.equal((await creator.call('/api/watch/rooms')).status, 200);
      watch.review(room);
      assert.equal(
        watch.roomState.savedSelectionChanged(room),
        true,
        'repeated review retains the old occurrence fence',
      );
      if (ending === 'reconnect') {
        const recorded = watch.providers.recorded;
        const entered = Promise.withResolvers(),
          gate = Promise.withResolvers();
        t.after(() => gate.resolve(false));
        watch.providers.recorded = async () => {
          entered.resolve();
          return gate.promise;
        };
        const attempt = creator.call('/api/watch/rooms/' + id + '?viewer=' + viewerId);
        await entered.promise;
        assert.equal(room.disconnectedViewers.get(viewerId), saved, 'preparation retains old-media grace');
        assert.equal(room.viewers.size, 0);
        const competing = await creator.call('/api/watch/rooms/' + id + '/queue', { action: 'playNow', item });
        assert.equal(competing.status, 409, JSON.stringify(competing.body));
        gate.resolve(false);
        assert.equal((await attempt).status, 409);
        assert.equal(room.disconnectedViewers.get(viewerId), saved, 'failed preparation keeps the reservation');
        assert.equal(room.mediaVersion, version);
        watch.providers.recorded = recorded;
        const joined = await creator.call('/api/watch/rooms/' + id + '?viewer=' + viewerId);
        assert.equal(joined.status, 200, JSON.stringify(joined.body));
        assert.equal(watch.rooms.get(id), room);
        assert.equal(room.frozen, false);
        assert.notEqual(room.mediaVersion, version, 'same video selected as a fresh queue occurrence');
        assert.equal(room.position, 0);
        assert.equal(room.manualPaused, true);
        assert.equal(room.disconnectedViewers.size, 0);
        assert.notEqual(room.viewers.get(viewerId).trackChoice?.audioId, 'fixture-audio');
      } else if (ending === 'restart') {
        await f.restart();
        const returning = await f.login('host');
        assert.equal(f.app.watch.roomState.store.get(id).bookmark.position, 0);
        if (!sharedRoom) {
          const reopened = await returning.call('/api/watch/rooms/' + id + '/reopen', {});
          assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
        }
        const joined = await returning.call('/api/watch/rooms/' + id + '?viewer=' + viewerId);
        assert.equal(joined.status, 200, JSON.stringify(joined.body));
        assert.equal(f.app.watch.rooms.get(id).position, 0);
        return;
      }
      // A later close must not overwrite the durable bookmark selected while frozen.
      await watch.remove(id);
      assert.equal(watch.roomState.store.get(id).bookmark.position, 0);
    },
  );
}

test('deleting a recovery-window room clears its reservation before the row disappears', tls, async t => {
  const f = await fixture(t, true),
    creator = await f.login('host');
  const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id;
  await command(creator, id, randomUUID(), 'media.load', { mediaId: 'demo', quality: 'direct' });
  await f.restart();
  const returning = await f.login('host'),
    state = f.app.watch.roomState;
  assert.equal(state.recoveries.has(id), true);
  let record = state.store.get(id);
  assert.equal(
    (
      await returning.call('/api/watch/rooms/' + id + '/settings', {
        revision: record.revision - 1,
        change: { action: 'delete' },
      })
    ).status,
    409,
  );
  assert.equal(state.recoveries.has(id), true, 'stale deletion cannot erase recovery');
  const deleted = await returning.call('/api/watch/rooms/' + id + '/settings', {
    revision: record.revision,
    change: { action: 'delete' },
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(state.recoveries.has(id), false);
  assert.equal((await returning.call('/api/watch/rooms')).status, 200);
  await state.maintain();
  await state.deleteEmpty(id);
});

test('room deletion waits for media cleanup while preserving the row and a healthy lobby', tls, async t => {
  const f = await fixture(t),
    creator = await f.login('host');
  const id = (await creator.call('/api/watch/rooms', { keepEmpty: true })).body.id,
    viewerId = randomUUID();
  await command(creator, id, viewerId, 'media.load', { mediaId: 'demo', quality: 'direct' });
  const watch = f.app.watch,
    record = watch.roomState.store.get(id);
  const gate = Promise.withResolvers();
  let stopping = false,
    finished = false;
  const stop = watch.providers.stop.bind(watch.providers);
  t.mock.method(watch.providers, 'stop', async media => {
    if (media) {
      stopping = true;
      await gate.promise;
    }
    return stop(media);
  });
  t.after(() => gate.resolve());
  const deleting = creator
    .call('/api/watch/rooms/' + id + '/settings', { revision: record.revision, change: { action: 'delete' } })
    .then(value => {
      finished = true;
      return value;
    });
  const deadline = performance.now() + 2000;
  while (!stopping) {
    assert.ok(performance.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(finished, false);
  assert.equal(watch.roomState.store.get(id).id, id);
  assert.equal((await creator.call('/api/watch/rooms')).status, 200);
  await watch.roomState.maintain();
  gate.resolve();
  assert.equal((await deleting).status, 200);
  assert.throws(() => watch.roomState.store.get(id), /unavailable/);
  assert.equal(watch.rooms.has(id), false);
  assert.equal(f.app.hub.rooms.has(id), false);
  assert.equal((await creator.call('/api/watch/rooms')).status, 200);
});

test('watch night maintenance handles transient failures and stops on read-only storage', async t => {
  const f = await fixture(t, false);
  const events = f.app.watch.events;
  const logs = [];
  const before = events.hub.logger;
  events.hub.logger = { warn: (tag, msg) => logs.push(msg) };
  try {
    const original = events.covers.sweep;
    events.covers.sweep = () => {
      throw new Error('temporary failure');
    };
    await events.backgroundReconcile();
    assert.match(logs.pop(), /temporary failure/);
    events.covers.sweep = original;
    await events.backgroundReconcile();
    assert.equal(logs.length, 0);
    events.db.exec('PRAGMA query_only=ON');
    await events.backgroundReconcile();
    assert.throws(() => events.store.healthy(), /storage unavailable/);
    assert.match(logs.pop(), /restart/);
  } finally {
    events.db.exec('PRAGMA query_only=OFF');
    events.store.failure = undefined;
    events.hub.logger = before;
  }
});

test('withClosedLock preserves caller error without unhandledRejection and keeps later operations working', async t => {
  const f = await fixture(t, false);
  const roomState = f.app.watch.roomState;
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const roomId = randomUUID();
  const boom = new Error('closed-room edit failed');
  await assert.rejects(
    roomState.withClosedLock(roomId, async () => {
      throw boom;
    }),
    err => err === boom,
  );
  // Allow any unhandled rejection microtasks/timers to fire.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, [], 'rejected closed-room lock must not leave an unhandledRejection');
  assert.equal(roomState.closedLocks.has(roomId), false, 'lock entry cleaned up after rejection');

  const next = await roomState.withClosedLock(roomId, async () => 'recovered');
  assert.equal(next, 'recovered', 'later closed-room operations still run cleanly');
  assert.equal(roomState.closedLocks.has(roomId), false);
});

test(
  'background Watch Night reconciliation coalesces in-flight Discord lists per guild without caching or stalling host summaries',
  tls,
  async t => {
    const f = await fixture(t, false, { ...publishTo() }),
      creator = await f.login('host');
    const events = f.app.watch.events;
    const creatorId = (await creator.call('/api/watch/me')).body.account.id;
    const start = new Date(Date.now() + 2 * 86400000).toISOString(),
      end = new Date(Date.now() + 2 * 86400000 + 7200000).toISOString();
    const { ChannelType, GuildScheduledEventEntityType } = require('discord.js');

    const makeGuild = id => {
      const remotes = new Map();
      const state = { id, remotes, listCalls: 0, activeLists: 0, peakActiveLists: 0, failNext: null, beforeList: null };
      state.guild = {
        id,
        name: 'Guild ' + id,
        members: {
          me: { permissions: { has: () => true } },
          fetchMe: async () => state.guild.members.me,
        },
        scheduledEvents: {
          async fetch(options = {}) {
            if (options.guildScheduledEvent) {
              const found = remotes.get(options.guildScheduledEvent);
              if (!found) throw Object.assign(new Error('Unknown event'), { code: 10070, status: 404 });
              return found;
            }
            assert.equal(options.cache, false);
            assert.equal(options.withUserCount, true);
            state.listCalls++;
            state.activeLists++;
            state.peakActiveLists = Math.max(state.peakActiveLists, state.activeLists);
            try {
              if (state.beforeList) {
                const custom = await state.beforeList();
                if (custom) return custom;
              }
              await new Promise(resolve => setTimeout(resolve, 15));
              if (state.failNext) {
                const err = state.failNext;
                state.failNext = null;
                throw err;
              }
              return new Map(remotes);
            } finally {
              state.activeLists--;
            }
          },
          async edit(eventId, payload) {
            const existing = remotes.get(eventId);
            if (!existing) throw Object.assign(new Error('Unknown event'), { code: 10070, status: 404 });
            if (payload.entityMetadata) existing.entityMetadata = structuredClone(payload.entityMetadata);
            if (payload.status !== undefined) existing.status = payload.status;
            return { ...existing };
          },
        },
      };
      return state;
    };

    const guildA = makeGuild('guild-a'),
      guildB = makeGuild('guild-b');
    const guilds = new Map([
      [guildA.id, guildA.guild],
      [guildB.id, guildB.guild],
    ]);
    f.app.hub.discord.client = {
      user: { id: 'fixture-bot' },
      isReady: () => true,
      channels: {
        fetch: async () => ({ id: SHARE_CHANNEL, guildId: guildA.id, type: ChannelType.GuildText }),
      },
      guilds: {
        fetch: async id => {
          const found = guilds.get(id);
          if (!found) throw new Error('Unexpected guild ' + id);
          return found;
        },
      },
    };

    const roomsA = [],
      roomsB = [];
    const seedRoom = async (guildState, index) => {
      const roomId = (
        await creator.call('/api/watch/rooms', { keepEmpty: true, name: `Room ${guildState.id}-${index}` })
      ).body.id;
      await f.app.watch.remove(roomId);
      const record = f.app.watch.roomState.store.get(roomId);
      const localId = randomUUID();
      const invite = events.discord.link(record, localId);
      const eventId = `${guildState.id}-ev-${index}`;
      const title = `Watch night ${guildState.id}-${index}`;
      const remote = {
        id: eventId,
        name: title,
        description: '',
        scheduledStartTimestamp: Date.parse(start),
        scheduledEndTimestamp: Date.parse(end),
        entityMetadata: { location: invite },
        entityType: GuildScheduledEventEntityType.External,
        status: 1,
        userCount: 2,
        creatorId: 'fixture-bot',
      };
      guildState.remotes.set(eventId, remote);
      await events.save({
        id: localId,
        roomId,
        creatorId,
        title,
        description: '',
        start,
        end,
        timeZone: 'UTC',
        state: 'scheduled',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        discord: { guildId: guildState.id, eventId, status: 1, invite, interested: 2 },
      });
      return { roomId, localId, eventId, invite };
    };

    for (let i = 0; i < 6; i++) roomsA.push(await seedRoom(guildA, i));
    for (let i = 0; i < 2; i++) roomsB.push(await seedRoom(guildB, i));

    let saveCalls = 0;
    const origSave = events.save.bind(events);
    t.mock.method(events, 'save', async event => {
      saveCalls++;
      return origSave(event);
    });

    // 1. 6 unchanged rooms in guild A + 2 in guild B -> 1 list call per guild, zero writes, no TTL cache.
    await events.reconcile();
    assert.equal(guildA.listCalls, 1);
    assert.equal(guildA.peakActiveLists, 1);
    assert.equal(guildB.listCalls, 1);
    assert.equal(guildB.peakActiveLists, 1);
    assert.equal(saveCalls, 0);
    assert.equal(events.discord.lists.size, 0);

    await events.reconcile();
    assert.equal(guildA.listCalls, 2);
    assert.equal(guildB.listCalls, 2);
    assert.equal(saveCalls, 0);

    // 2. Another guild's event with the same ID must not bleed into guild A.
    guildB.remotes.set(roomsA[0].eventId, {
      ...guildA.remotes.get(roomsA[0].eventId),
      name: 'Guild B spoof',
      userCount: 99,
    });
    await events.reconcile();
    assert.equal(events.get(roomsA[0].localId).title, 'Watch night guild-a-0');
    assert.equal(saveCalls, 0);
    guildB.remotes.delete(roomsA[0].eventId);

    // 3. Failed list deletes nothing, emits no unhandledRejection, and retries cleanly on the next pass.
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    guildA.failNext = new Error('Temporary Discord outage');
    await events.reconcile();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(events.discord.lists.size, 0);
    for (const r of roomsA) {
      assert.equal(events.forRoom(r.roomId).length, 1, 'failed list must not delete local events');
      assert.ok(events.errors.has(r.roomId), 'failed list records per-room error');
    }
    assert.equal(events.errors.has(roomsB[0].roomId), false, 'healthy guild succeeds independently');
    await events.reconcile();
    assert.equal(events.errors.size, 0, 'subsequent healthy pass clears errors');

    // 4. Changed count/title updates only the matching event.
    saveCalls = 0;
    guildA.remotes.get(roomsA[3].eventId).name = 'Updated watch night';
    guildA.remotes.get(roomsA[3].eventId).userCount = 7;
    await events.reconcile();
    assert.equal(saveCalls, 1, 'only the changed room writes');
    assert.equal(events.get(roomsA[3].localId).title, 'Updated watch night');
    assert.equal(events.get(roomsA[3].localId).discord.interested, 7);

    // 5. Host summary after a mutation gets a fresh list even while a background reconcile list is in flight.
    const bgStarted = Promise.withResolvers(),
      bgRelease = Promise.withResolvers(),
      laneRelease = Promise.withResolvers();
    t.after(() => {
      bgRelease.resolve();
      laneRelease.resolve();
    });
    let intercepted = false;
    guildA.beforeList = async () => {
      if (intercepted) return null;
      intercepted = true;
      const stale = new Map([...guildA.remotes.entries()].map(([k, v]) => [k, { ...v }]));
      bgStarted.resolve();
      await bgRelease.promise;
      return stale;
    };
    const room5 = roomsA[5];
    const holdLane = events.lane(room5.roomId, () => laneRelease.promise);
    const bgPass = events.reconcile();
    await bgStarted.promise;
    assert.equal(events.discord.lists.has(guildA.id), true, 'background list is in flight');
    laneRelease.resolve();
    await holdLane;
    guildA.remotes.get(room5.eventId).name = 'Fresh after mutation';
    guildA.remotes.get(room5.eventId).userCount = 11;
    const hostSummary = (await creator.call('/api/watch/rooms/' + room5.roomId + '/events')).body;
    assert.equal(hostSummary.events[0].title, 'Fresh after mutation');
    assert.equal(hostSummary.events[0].discord.interested, 11);
    bgRelease.resolve();
    await bgPass;
    assert.equal(events.discord.lists.size, 0);
  },
);
