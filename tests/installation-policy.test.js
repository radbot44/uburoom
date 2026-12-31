'use strict';
const { accessPolicy } = require('./helpers/access');
const accountApp = require('./helpers/account-app');
const test = require('node:test'),
  assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { accountFixture } = require('../scripts/account-fixture');
const { ConversionPolicy } = require('../server/transcoding-policy');

async function fixture(t, changes = {}) {
  const provider = accountFixture();
  const clientId = '100000000000000010';
  const f = await accountApp.fixture(
    t,
    undefined,
    { accessPolicy: accessPolicy({ sourceMembers: ['plex'] }), clientId, ...changes },
    {
      provider,
      oauthFetch: (url, options) =>
        String(url).endsWith('/activity-instances/fixture-instance')
          ? Promise.resolve(
              Response.json({
                application_id: clientId,
                instance_id: 'fixture-instance',
                location: { kind: 'gc', guild_id: 'guild', channel_id: 'voice' },
                users: [provider.subjects.guest],
              }),
            )
          : provider.discordFetch(url, options),
    },
  );
  f.app.access.connect({
    refresh: async id => f.members.has(id),
    isMember: id => f.members.has(id),
    voiceChannel: () => 'voice',
    validVoiceChannel: id => id === 'voice',
    activityVoice: async (id, guild, channel) => f.members.has(id) && guild === 'guild' && channel === 'voice',
    options: () => ({ available: true }),
  });
  return f;
}

test('codec samples require active admin mode with browser or Activity authorization', async t => {
  const f = await fixture(t),
    browser = f.browser(),
    sample = '/__diagnostics/media/av1.webm';
  assert.equal((await browser.request(sample)).status, 403);
  await browser.discord();
  assert.equal((await browser.request(sample)).status, 403);
  assert.equal((await browser.post('/api/watch/admin-mode', { enabled: true })).status, 200);
  assert.equal((await browser.request(sample)).status, 200);
  await browser.post('/api/watch/admin-mode', { enabled: false });
  assert.equal((await browser.request(sample)).status, 403);
  const activity = f.browser(),
    login = await activity.request('/api/watch/demo-login', { persona: 'host', activity: true });
  const headers = { Authorization: 'Bearer ' + login.body.token };
  assert.equal((await activity.request(sample, undefined, headers)).status, 403);
  assert.equal((await activity.request('/api/watch/admin-mode', { enabled: true }, headers)).status, 200);
  assert.equal((await activity.request(sample, undefined, headers)).status, 200);
  const guest = f.browser(),
    guestLogin = await guest.request('/api/watch/demo-login', { persona: 'guest', activity: true });
  assert.equal(
    (await guest.request(sample, undefined, { Authorization: 'Bearer ' + guestLogin.body.token })).status,
    403,
  );
  await activity.request('/api/watch/admin-mode', { enabled: false }, headers);
  assert.equal((await activity.request(sample, undefined, headers)).status, 403);
});

test('owner-only recovery works with ordinary Discord disabled and rejects another verified Discord user', async t => {
  const f = await fixture(t, {
      accessPolicy: { discord: false, plex: false, password: '', publicWeb: true },
    }),
    browser = f.browser();
  assert.notEqual((await browser.request('/auth/discord')).status, 302);
  let start = await browser.request('/auth/owner'),
    url = new URL(start.headers.location, f.config.publicUrl);
  assert.equal(
    (
      await browser.request(
        '/auth/callback?' + new URLSearchParams({ state: url.searchParams.get('state'), code: 'guest' }),
      )
    ).status,
    403,
  );
  start = await browser.request('/auth/owner');
  url = new URL(start.headers.location, f.config.publicUrl);
  assert.equal(
    (
      await browser.request(
        '/auth/callback?' + new URLSearchParams({ state: url.searchParams.get('state'), code: 'host' }),
      )
    ).status,
    302,
  );
  assert.equal((await browser.request('/api/watch/me')).body.owner, true);
});

test('Activity-only rejects browser sessions and spoofed frame query while accepting verified Activity OAuth', async t => {
  const f = await fixture(t, {
      accessPolicy: accessPolicy({ sourceMembers: ['plex'], publicWeb: false }),
    }),
    browser = f.browser();
  await browser.discord();
  assert.equal((await browser.request('/api/watch/me')).status, 401);
  assert.equal((await browser.request('/api/watch/me?frame_id=spoof')).status, 401);
  assert.equal((await browser.request('/api/watch/rooms')).status, 401);
  const headers = { Origin: 'https://' + f.config.clientId + '.discordsays.com' };
  const issued = await browser.request(
    '/api/watch/activity-login',
    { code: 'guest', instanceId: 'fixture-instance' },
    headers,
  );
  assert.equal(issued.status, 200);
  headers.Authorization = 'Bearer ' + issued.body.token;
  assert.equal((await browser.request('/api/watch/me', undefined, headers)).status, 200);
  const handoff = await browser.request('/api/watch/handoff', {}, headers);
  assert.equal(handoff.status, 200, 'account linking remains possible without public playback');
  f.members.clear();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301000);
  assert.equal(
    (await browser.request('/api/watch/me', undefined, headers)).status,
    401,
    'Activity still needs current Discord membership at its recheck',
  );
});

test('verified Activity renews its own viewing lease without a new OAuth code or room connection', async t => {
  const provider = accountFixture(),
    clientId = '100000000000000010';
  const nowReal = Date.now();
  let now = nowReal,
    profileStatus = 200,
    instanceStatus = 200,
    occupants = [provider.subjects.guest],
    channel = 'voice',
    voice = true,
    exchangeCount = 0,
    profileCount = 0,
    instanceCount = 0;
  const f = await accountApp.fixture(
    t,
    undefined,
    {
      clientId,
      accessPolicy: accessPolicy({ sourceMembers: ['plex'], publicWeb: false }),
    },
    {
      provider,
      oauthFetch: async (url, options) => {
        if (url.endsWith('/token')) {
          exchangeCount++;
          return provider.discordFetch(url, options);
        }
        if (url.endsWith('/activity-instances/fixture-instance')) {
          instanceCount++;
          return Response.json(
            {
              application_id: clientId,
              instance_id: 'fixture-instance',
              location: { kind: 'gc', guild_id: 'guild', channel_id: channel },
              users: occupants,
            },
            { status: instanceStatus },
          );
        }
        profileCount++;
        return profileStatus === 200
          ? provider.discordFetch(url, options)
          : Response.json({}, { status: profileStatus });
      },
    },
  );
  f.app.access.connect({
    refresh: async id => f.members.has(id),
    isMember: id => f.members.has(id),
    voiceChannel: () => 'voice',
    validVoiceChannel: id => id === 'voice',
    activityLocation: (id, guild, place) =>
      voice === undefined ? undefined : voice && f.members.has(id) && guild === 'guild' && place === 'voice',
    activityVoice: async (id, guild, place) =>
      voice === undefined ? undefined : voice && f.members.has(id) && guild === 'guild' && place === 'voice',
    options: () => ({ available: true }),
  });
  t.mock.method(Date, 'now', () => now);
  const browser = f.browser(),
    origin = 'https://' + clientId + '.discordsays.com';
  const begin = () =>
    browser.request('/api/watch/activity-login', { code: 'guest', instanceId: 'fixture-instance' }, { Origin: origin });
  const auth = (await begin()).body;
  const headers = { Origin: origin, Authorization: 'Bearer ' + auth.token };
  const renew = extra =>
    browser.request('/api/watch/activity-renew', { userId: 'forged', instanceId: 'forged' }, extra || headers);
  assert.equal((await renew({ Origin: f.config.publicUrl, Authorization: headers.Authorization })).status, 403);
  assert.equal((await renew({ Origin: origin })).status, 401);
  const demo = (await browser.request('/api/watch/demo-login', { persona: 'guest', activity: true })).body;
  assert.equal((await renew({ Origin: origin, Authorization: 'Bearer ' + demo.token })).status, 401);
  const room = (await browser.request('/api/watch/rooms', {}, headers)).body.id,
    viewerId = randomUUID();
  const viewPath = '/api/watch/rooms/' + room + '?viewer=' + viewerId;
  const joined = await browser.request(viewPath, undefined, headers);
  assert.equal(joined.status, 200);
  const loaded = await browser.request(
    '/api/watch/rooms/' + room + '/command',
    {
      viewerId,
      epoch: joined.body.epoch,
      expiresAt: f.app.watch.clock.now() + 2500,
      command: { action: 'media.load', args: { mediaId: '123', serverId: 'fixture-machine', quality: 'direct' } },
    },
    headers,
  );
  assert.equal(loaded.body.status, 'applied', JSON.stringify(loaded.body));
  const viewer = f.app.watch.rooms.get(room).viewers.get(viewerId),
    socket = viewer.watchSocket;

  now = auth.expiresAt - 60_000;
  const beforeRenew = (await browser.request(viewPath, undefined, headers)).body;
  assert.ok(beforeRenew.mediaUrl);
  instanceStatus = 503;
  const outage = await renew();
  assert.equal(outage.status, 503);
  assert.equal(outage.body.stage, 'activity-instance');
  assert.equal(outage.body.providerStatus, 503);
  assert.equal(outage.body.failure, 'http');
  assert.equal(
    (await browser.request('/api/watch/me', undefined, headers)).status,
    200,
    'outage does not revoke current lease',
  );
  instanceStatus = 200;
  voice = undefined;
  assert.equal((await renew()).status, 503, 'missing voice membership response is not a denial');
  voice = true;
  const renewed = await renew();
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.token, auth.token, 'same credential keeps the room and grant binding intact');
  assert.equal(renewed.body.expiresAt, now + 3600_000);
  assert.equal(renewed.body.accessToken, undefined, 'no Discord access token is returned on ordinary renewal');
  assert.equal(exchangeCount, 1);
  assert.ok(profileCount >= 4 && instanceCount >= 4, 'renewals independently verify provider and activity');
  // Presence and media grants have a separate 15s lease. Exercise the normal
  // room view refresh while crossing the original credential's deadline.
  for (let i = 0; i < 7; i++) {
    now += 10_000;
    const state = await browser.request(viewPath, undefined, headers);
    assert.equal(state.status, 200);
    assert.equal(state.body.mediaUrl, beforeRenew.mediaUrl);
    assert.equal(state.body.streamVersion, beforeRenew.streamVersion);
  }
  assert.ok(now > auth.expiresAt);
  assert.equal((await browser.request(beforeRenew.mediaUrl)).status, 200, 'same grant still serves bytes');
  assert.equal(f.app.watch.rooms.get(room).viewers.get(viewerId), viewer);
  assert.equal(viewer.watchSocket, socket, 'same authenticated socket beyond original one-hour boundary');

  now = renewed.body.expiresAt - 60_000;
  const again = await renew();
  assert.equal(again.status, 200);
  assert.equal(exchangeCount, 1, 'more than one hour of additional viewing requires no new OAuth grant');
  now = again.body.expiresAt - 60_000;
  occupants = [];
  const removed = await renew();
  assert.equal(removed.status, 403);
  assert.equal(removed.body.stage, 'activity-instance');
  occupants = [provider.subjects.guest];
  assert.equal((await renew()).status, 401, 'confirmed removal revokes the old credential');
  assert.equal((await browser.request('/api/watch/me', undefined, headers)).status, 401);

  const newHeaders = async () => ({ Origin: origin, Authorization: 'Bearer ' + (await begin()).body.token });
  const wrongChannel = await newHeaders();
  channel = 'somewhere-else';
  assert.equal((await renew(wrongChannel)).status, 403, 'instance must stay in the originally verified voice channel');
  channel = 'voice';
  const revoked = await newHeaders();
  profileStatus = 401;
  const denied = await renew(revoked);
  assert.equal(denied.status, 401);
  assert.equal(denied.body.stage, 'activity-profile');
  profileStatus = 200;
  assert.equal((await renew(revoked)).status, 401, 'OAuth revocation is not recoverable by reusing the old token');
  const expired = await newHeaders();
  now += 3600_001;
  assert.equal((await renew(expired)).status, 401, 'expired lease cannot be renewed even with valid Discord proof');
});

test('Activity can approve browser Plex linking without enabling browser playback', async t => {
  const f = await fixture(t, {
      accessPolicy: accessPolicy({ sourceMembers: ['plex'], publicWeb: false }),
    }),
    activity = f.browser(),
    browser = f.browser();
  const headers = { Origin: 'https://' + f.config.clientId + '.discordsays.com' };
  const issued = await activity.request(
    '/api/watch/activity-login',
    { code: 'guest', instanceId: 'fixture-instance' },
    headers,
  );
  headers.Authorization = 'Bearer ' + issued.body.token;
  assert.equal((await activity.request('/api/watch/me', undefined, headers)).status, 200);
  const issue = (await activity.request('/api/watch/handoff', { connectPlex: true }, headers)).body;
  await browser.request('/auth/handoff');
  const proof = randomBytes(32).toString('hex');
  const claim = await browser.request('/api/watch/handoff/claim', { code: new URL(issue.url).hash.slice(1), proof });
  assert.equal(claim.status, 200);
  assert.equal(
    (
      await activity.request(
        '/api/watch/handoff/action',
        { id: issue.id, action: 'approve', verification: claim.body.verification },
        headers,
      )
    ).status,
    200,
  );
  const redeem = await browser.request('/api/watch/handoff/redeem', { id: issue.id, proof });
  assert.equal(redeem.status, 200);
  assert.equal(redeem.body.destination, '/auth/plex');
  assert.equal((await browser.plex('alice')).status, 302);
  assert.equal(
    (await browser.request('/api/watch/me')).status,
    401,
    'browser identity cannot play in Activity-only mode',
  );
  assert.equal(
    (await activity.request('/api/watch/me', undefined, headers)).status,
    401,
    'linking revokes the original Activity bearer',
  );
  assert.equal(
    (await activity.request('/api/watch/activity-renew', {}, headers)).status,
    401,
    'renewal cannot resurrect the account-revision-invalidated bearer',
  );
  const renewed = await activity.request(
    '/api/watch/activity-login',
    { code: 'guest', instanceId: 'fixture-instance' },
    { Origin: headers.Origin },
  );
  headers.Authorization = 'Bearer ' + renewed.body.token;
  assert.equal(
    (await activity.request('/api/watch/me', undefined, headers)).status,
    200,
    'fresh Activity authentication uses the linked Plex identity',
  );
});

test('single room fixes creator, assigns configured hosts and requires explicit Admin mode for management/reset', async t => {
  const f = await fixture(t, {
    defaultRoom: true,
    roomCreators: 'nobody',
    roomAdministrators: { discord: ['100000000000000002'], plex: [], discordRoles: [] },
  });
  const browser = f.browser();
  await browser.discord('guest');
  const rooms = await browser.request('/api/watch/rooms');
  assert.equal(rooms.status, 200);
  assert.equal(rooms.body.rooms.length, 1);
  const id = rooms.body.rooms[0].id,
    owner = f.app.registry.identity('discord', f.config.ownerId).userId;
  let details = (await browser.request('/api/watch/rooms/' + id + '/settings')).body;
  assert.equal(details.name, 'Main room');
  assert.equal(details.creator.id, owner);
  assert.equal(details.role, 'host');
  assert.equal(details.capabilities.managePermissions, false);
  assert.equal((await browser.post('/api/watch/rooms', {})).status, 403);
  assert.equal(
    (
      await browser.post('/api/watch/rooms/' + id + '/settings', {
        revision: details.revision,
        change: { action: 'permissions', role: 'viewer', permissions: { seek: true } },
      })
    ).status,
    403,
  );
  assert.equal((await browser.post('/api/watch/admin-mode', { enabled: true })).status, 200);
  details = (await browser.request('/api/watch/rooms/' + id + '/settings')).body;
  assert.equal(details.capabilities.managePermissions, true);
  assert.equal(details.capabilities.transferCreator, false);
  details = (
    await browser.post('/api/watch/rooms/' + id + '/settings', {
      revision: details.revision,
      change: { action: 'permissions', role: 'viewer', permissions: { seek: true } },
    })
  ).body;
  assert.equal(details.permissions.viewer.seek, true);
  assert.equal(
    (
      await browser.post('/api/watch/rooms/' + id + '/settings', {
        revision: details.revision,
        change: { action: 'creator.transfer', userId: details.hosts[0].id },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await browser.post('/api/watch/rooms/' + id + '/settings', {
        revision: details.revision,
        change: { action: 'delete' },
      })
    ).status,
    403,
  );
  const { events, roomState } = f.app.watch;
  const { inviteCode } = roomState.store.get(id);
  assert.ok(inviteCode, 'the room has an invite code before reset');
  const now = Date.now();
  const watchNight = {
    id: randomUUID(),
    roomId: id,
    creatorId: owner,
    title: 'Scheduled watch night',
    description: '',
    start: new Date(now + 60 * 60 * 1000).toISOString(),
    end: new Date(now + 2 * 60 * 60 * 1000).toISOString(),
    timeZone: 'UTC',
    state: 'scheduled',
    createdAt: now,
    updatedAt: now,
    discord: null,
  };
  await events.save(watchNight);
  const result = await browser.post('/api/watch/rooms/' + id + '/settings', {
    revision: details.revision,
    change: { action: 'reset' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.creator.id, owner);
  assert.equal(result.body.id, id);
  assert.equal(result.body.permissions.viewer.seek, true, 'reset returns the room to Everyone');
  const resetRecord = roomState.store.get(id);
  assert.notEqual(resetRecord.inviteCode, inviteCode, 'reset rerolls the room invite code');
  assert.equal(resetRecord.allowGuests, false, 'reset turns guest access off');
  assert.equal(events.get(watchNight.id), undefined, 'reset cancels scheduled watch nights');
  assert.equal((await browser.request('/api/watch/rooms')).body.rooms[0].id, id);
});

test('the default room is ready before anyone arrives, and reading rooms only reads', async t => {
  const f = await fixture(t, { defaultRoom: true, roomCreators: 'members' });
  const roomState = f.app.watch.roomState,
    id = roomState.defaultId,
    browser = f.browser();
  assert.ok(id, 'it exists from startup');
  await browser.discord('guest');
  let writes = 0;
  const { store } = roomState,
    revision = store.get(id).revision,
    announce = f.app.watch.announce;
  f.app.watch.announce = function (...args) {
    writes++;
    return announce.apply(this, args);
  };
  const listed = (await browser.request('/api/watch/rooms')).body.rooms;
  assert.equal(listed[0].id, id, 'it is listed, first, without being open');
  assert.equal(f.app.watch.rooms.has(id), false);
  assert.equal(writes, 0, 'a read publishes nothing');
  assert.equal(store.get(id).revision, revision);
  f.app.watch.announce = announce;

  // Creating rooms works alongside it, and the new room doesn't displace it.
  const made = await browser.post('/api/watch/rooms', {});
  assert.equal(made.status, 201);
  const rooms = (await browser.request('/api/watch/rooms')).body.rooms;
  assert.deepEqual([rooms[0].id, rooms.length], [id, 2]);
  assert.equal(f.app.watch.rooms.has(made.body.id), true, 'and the other room stays open');

  // Anyone admitted can open it: no assigned host is needed.
  const viewer = randomUUID();
  assert.equal((await browser.request('/api/watch/rooms/' + id + '?viewer=' + viewer)).status, 200);
  assert.equal(f.app.watch.rooms.has(id), true);
  const live = f.app.watch.rooms.get(id),
    leaderId = store.get(id).creatorId;
  assert.notEqual(live.hostId, leaderId, 'whoever is present takes control while the leader is away');
  assert.equal(live.waitingForHost, false);

  // It can be reset, not closed, deleted or handed over.
  const admin = f.browser();
  await admin.discord('host');
  assert.equal((await admin.request('/api/watch/rooms/' + id + '?viewer=' + randomUUID())).status, 200);
  assert.equal(live.hostId, leaderId, 'and the leader gets it back on return');
  await admin.post('/api/watch/admin-mode', { enabled: true });
  const details = (await admin.request('/api/watch/rooms/' + id + '/settings')).body;
  assert.equal(details.defaultRoom, true);
  for (const action of ['delete', 'keepEmpty', 'creator.transfer'])
    assert.equal(
      (await admin.post('/api/watch/rooms/' + id + '/settings', { revision: details.revision, change: { action } }))
        .status,
      403,
      action,
    );
  await assert.rejects(
    roomState.closeRoom(id, { userId: details.creator.id }, live.epoch, async () => true),
    /stays open/,
  );
  const renamed = await admin.post('/api/watch/rooms/' + id + '/settings', {
    revision: details.revision,
    change: { action: 'rename', name: 'Club' },
  });
  assert.equal(renamed.status, 200, 'it can be renamed like any room');
  assert.equal(store.get(id).name, 'Club');
});

test('nobody can create rooms when creation is set to nobody, not even in Admin mode', async t => {
  const f = await fixture(t, { defaultRoom: true, roomCreators: 'nobody' });
  const admin = f.browser();
  await admin.discord('host');
  await admin.post('/api/watch/admin-mode', { enabled: true });
  assert.equal((await admin.post('/api/watch/rooms', {})).status, 403);
  const limited = await fixture(t, { roomCreators: 'admins' });
  const member = limited.browser();
  await member.discord('guest');
  assert.equal((await member.post('/api/watch/rooms', {})).status, 403);
  const owner = limited.browser();
  await owner.discord('host');
  assert.equal((await owner.post('/api/watch/rooms', {})).status, 201);
});

test('only admitted lobbies seed the catalog and sections and shelves share a cancellation deadline', async t => {
  const { currentSignal } = require('../server/operation');
  const f = await fixture(t);
  const browser = f.browser();
  const page = async () => {
    const { body } = await browser.request('/');
    return JSON.parse(/<script id="watch-bootstrap" type="application\/json">(.*?)<\/script>/.exec(body)[1]);
  };
  const item = { id: '1', title: 'Fixture film' };
  let reads = 0;
  f.app.watch.providers.shelves = async () => {
    reads++;
    return { continueWatching: [item], recentlyAdded: [] };
  };
  assert.equal((await page()).shelves, undefined);
  assert.equal(reads, 0);
  await browser.discord('host');
  assert.deepEqual((await page()).shelves?.continueWatching, [item]);
  const slow = Promise.withResolvers();
  const rows = { continueWatching: [], recentlyAdded: [] };
  const deadline = setTimeout(() => slow.resolve(rows), 2000);
  let signal;
  f.app.watch.providers.shelves = () => {
    signal = currentSignal();
    return slow.promise;
  };
  try {
    const boot = await page();
    assert.equal(boot.library.status, 200);
    assert.equal(boot.shelves, undefined);
    assert.equal(signal.aborted, true, 'timing out releases the shelf reader');
    f.app.watch.providers.libraries = () => {
      signal = currentSignal();
      return slow.promise;
    };
    const missed = await page();
    assert.equal(missed.lobby, true);
    assert.equal(missed.library, undefined);
    assert.equal(missed.shelves, undefined);
    assert.equal(signal.aborted, true, 'unresponsive sections cannot hold the document');
  } finally {
    clearTimeout(deadline);
    slow.resolve(rows);
  }
});

test('room documents and invites start no optional discovery and a later library read rechecks admission', async t => {
  const f = await fixture(t, { defaultRoom: true, roomCreators: 'members' });
  const browser = f.browser();
  await browser.discord('guest');
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const sections = t.mock.method(f.app.watch.providers, 'libraries', async () => {
    started.resolve();
    await resume.promise;
    return { items: [{ title: 'Private catalog' }] };
  });
  const shelves = t.mock.method(f.app.watch.providers, 'shelves');
  for (const route of ['/no-such-room', '/', '/join/ubumfa-ogdave']) {
    const page = await browser.request(route);
    const boot = JSON.parse(/<script id="watch-bootstrap" type="application\/json">(.*?)<\/script>/.exec(page.body)[1]);
    if (route.startsWith('/join/')) assert.equal(boot.inviteCode, true);
    else assert.equal(boot.targetRoom.id, f.app.watch.roomState.defaultId);
    assert.equal(boot.library, undefined);
    assert.equal(boot.shelves, undefined);
  }
  assert.equal(sections.mock.callCount(), 0);
  assert.equal(shelves.mock.callCount(), 0);
  const read = browser.request('/api/watch/library');
  await started.promise;
  f.members.delete(f.provider.subjects.guest);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301000);
  resume.resolve();
  const denied = await read;
  assert.equal(denied.status, 403);
  assert.equal(denied.body.items, undefined);
});

test('the server’s own address is the default room, /lobby is the lobby, and the server decides first', async t => {
  const f = await fixture(t, { defaultRoom: true, roomCreators: 'members' });
  const id = f.app.watch.roomState.defaultId,
    browser = f.browser();
  await browser.discord('guest');
  const page = async route => {
    const { body } = await browser.request(route);
    return {
      boot: JSON.parse(/<script id="watch-bootstrap" type="application\/json">(.*?)<\/script>/.exec(body)[1]),
      lobbyHidden: /<div id="room-lobby"[^>]*\shidden/.test(body),
    };
  };
  for (const route of ['/', '/no-such-room']) {
    const { boot, lobbyHidden } = await page(route);
    assert.equal(boot.targetRoom?.id, id, route + ' lands in the default room');
    assert.equal(lobbyHidden, true, route + ' never paints the lobby');
  }
  // People watching in another room don't change what an address opens.
  const other = f.browser();
  await other.discord('host');
  const created = (await other.post('/api/watch/rooms', {})).body.id;
  assert.equal((await other.request('/api/watch/rooms/' + created + '?viewer=' + randomUUID())).status, 200);
  assert.equal((await page('/')).boot.targetRoom?.id, id);
  const chooser = await page('/lobby');
  assert.equal(chooser.boot.targetRoom, undefined);
  assert.equal(chooser.boot.lobby, true);
  assert.equal(chooser.lobbyHidden, false, 'the chooser is painted');
  const signedOut = (await f.browser().request('/lobby')).body;
  assert.match(signedOut, /href="\/auth\/discord\?return=%2Flobby"/, 'signing in at the lobby returns there');
  for (const [route, location] of [
    ['/main-room', '/'],
    ['/' + id, '/'],
    ['/room/main-room?n=abcd1234', '/main-room?n=abcd1234'],
    ['/room/movie-club', '/movie-club'],
    ['/room/setup', '/'],
  ]) {
    const { status, headers } = await browser.request(route);
    assert.equal(status, 302, route);
    assert.equal(headers.location, location, route);
  }

  // A private room this person can't see is answered exactly like one that doesn't exist.
  const owner = f.app.registry.identity('discord', f.config.ownerId).userId;
  const hidden = await f.app.watch.roomState.store.create(owner, { name: 'Hidden', visibility: 'private' });
  const refused = await page('/' + hidden.slug);
  assert.equal(refused.boot.targetRoom?.id, id);
  assert.equal(refused.lobbyHidden, true);

  const off = await fixture(t, { roomCreators: 'members' });
  const lobbyFirst = off.browser();
  await lobbyFirst.discord('guest');
  assert.equal((await lobbyFirst.request('/lobby')).headers.location, '/', 'and has no address of its own');
  const { body } = await lobbyFirst.request('/no-such-room');
  assert.match(body, /"lobby":true/, 'with no default room, the lobby is the front door');
  assert.doesNotMatch(body, /<div id="room-lobby"[^>]*\shidden/);
});

test('a single room opens straight in at every address and can never go private', async t => {
  const f = await fixture(t, { defaultRoom: true, roomCreators: 'nobody' });
  const browser = f.browser();
  await browser.discord('guest');
  const id = (await browser.request('/api/watch/rooms')).body.rooms[0].id,
    root = '/api/watch/rooms/' + id,
    store = f.app.watch.roomState.store;
  const bootstrap = html =>
    JSON.parse(/<script id="watch-bootstrap" type="application\/json">(.*?)<\/script>/.exec(html)[1]);
  const lobbyHidden = html => /<div id="room-lobby"[^>]*\shidden/.test(html);
  for (const route of ['/', '/room', '/some-other-room']) {
    const page = await browser.request(route);
    assert.equal(bootstrap(page.body).targetRoom?.id, id, route + ' targets the shared room');
    assert.equal(lobbyHidden(page.body), true, route + ' never paints the lobby');
  }
  const invite = await browser.request('/join/ubumfa-ogdave');
  assert.equal(bootstrap(invite.body).targetRoom, undefined, 'an invite keeps its own page');
  assert.equal(lobbyHidden(invite.body), true);

  const viewer = randomUUID(),
    joined = (await browser.request(root + '?viewer=' + viewer)).body;
  const owner = f.app.registry.identity('discord', f.config.ownerId).userId;
  const change = { action: 'visibility', visibility: 'private' };
  await browser.post('/api/watch/admin-mode', { enabled: true });
  const details = (await browser.request(root + '/settings')).body;
  assert.equal((await browser.post(root + '/settings', { revision: details.revision, change })).status, 403);
  const command = await browser.post(root + '/command', {
    viewerId: viewer,
    epoch: joined.epoch,
    expiresAt: Date.now() + 2900,
    command: { action: 'room.visibility', args: { visibility: 'private' } },
  });
  assert.equal(command.body.status, 'forbidden');
  assert.equal(store.get(id).visibility, 'public');

  // A room made private before this rule becomes public again when the server starts.
  await store.edit(id, owner, store.get(id).revision, change);
  assert.equal(store.get(id).visibility, 'private');
  f.app.watch.roomState.defaultId = undefined;
  f.app.watch.roomState.settleDefaultRoom();
  assert.equal(store.get(id).visibility, 'public');
});

test('conversion policy follows Plex, fails closed when unknown and counts jobs rather than users', async () => {
  let disabled = '1',
    reads = 0;
  const { Plex } = require('../server/sources/plex/plex');
  const server = settings =>
    new Plex({ url: 'http://plex-fixture.invalid:32400', token: 'fixture-owner' }, async () => {
      reads++;
      return new Response(JSON.stringify({ MediaContainer: { Setting: settings() } }));
    });
  const plex = server(() => [{ id: 'TranscoderCanOnlyRemuxVideo', value: disabled }]);
  const policy = new ConversionPolicy({
    policy: 'follow_provider',
    provider: true,
    uburoom: true,
    formats: ['av1'],
    maxJobs: 1,
  });
  await assert.rejects(policy.video('uburoom', 'av1', plex), /media server disables/);
  assert.equal(reads, 1);
  plex.shared.conversionPreference = undefined;
  disabled = '0';
  await policy.video('uburoom', 'av1', plex);
  await policy.video('provider', undefined, plex.scope('viewer-token', 'viewer'));
  assert.equal(reads, 2, 'a viewer scope follows the setting read with the server token');
  const release = policy.acquire();
  assert.throws(() => policy.acquire(), /conversion jobs/);
  release();
  const again = policy.acquire();
  again();
  assert.equal(policy.jobs.size, 0);
  const busy = policy.acquire();
  await assert.rejects(policy.wait({ background: true }), /reserved for viewers/);
  assert.equal(policy.waiters.length, 0, 'fallback does not queue ahead of viewers or reserve a slot while busy');
  busy();
  const background = await policy.wait({ background: true });
  assert.equal(policy.jobs.size, 1);
  background();
  policy.settings.policy = 'disabled';
  await assert.rejects(policy.video('provider'), /disabled/);
  policy.settings.policy = 'override';
  disabled = '1';
  await policy.video('uburoom', 'av1', plex);
  policy.settings.formats = [];
  await assert.rejects(policy.video('uburoom'), /not offered/);
  const missing = new ConversionPolicy({ ...policy.settings, policy: 'follow_provider', formats: ['av1'] });
  await assert.rejects(
    missing.video(
      'uburoom',
      'av1',
      server(() => undefined),
    ),
    /could not be verified/,
  );
});

test('Plex conversions reserve/release shared global capacity and follow video-copy decisions', async () => {
  const provider = accountFixture();
  let onlyRemux = '0',
    copy = false;
  const plex = new (require('../server/sources/plex/plex').Plex)(
    {
      url: 'http://plex-fixture.invalid:32400',
      token: 'fixture-owner',
      transcoding: { policy: 'follow_provider', provider: true, uburoom: true, formats: ['av1'], maxJobs: 1 },
    },
    async (input, options) => {
      const url = new URL(input);
      if (url.pathname === '/:/prefs')
        return new Response(
          JSON.stringify({ MediaContainer: { Setting: [{ id: 'TranscoderCanOnlyRemuxVideo', value: onlyRemux }] } }),
        );
      if (copy && url.pathname.endsWith('/decision')) {
        assert.equal(url.searchParams.get('directStream'), '1');
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  Media: [
                    { videoCodec: 'h264', Part: [{ Stream: [{ streamType: 1, codec: 'h264', decision: 'copy' }] }] },
                  ],
                },
              ],
            },
          }),
        );
      }
      return provider.fetch(input, options);
    },
  );
  // A full pool turns a viewer away after its wait; a short wait keeps the test quick.
  plex.pipeline.conversionPolicy.waitMs = 100;
  try {
    const media = await plex.prepare('1', '720p4', true);
    assert.equal(plex.pipeline.conversionPolicy.jobs.size, 1);
    await assert.rejects(plex.prepare('2', '720p4', true), /conversion jobs/);
    assert.equal(plex.pipeline.conversionPolicy.jobs.size, 1);
    await plex.stop(media);
    assert.equal(plex.pipeline.conversionPolicy.jobs.size, 0);
    plex.shared.conversionPreference = undefined;
    onlyRemux = '1';
    await assert.rejects(plex.prepare('1', '720p4', true), /video transcoding/);
    assert.equal(plex.pipeline.conversionPolicy.jobs.size, 0);
    copy = true;
    const remux = await plex.prepare('1', 'direct', true);
    await plex.stop(remux);
    assert.equal(plex.pipeline.conversionPolicy.jobs.size, 0);
    plex.pipeline.conversionPolicy.settings.policy = 'disabled';
    assert.equal((await plex.prepare('1', 'direct')).format, 'file');
    await assert.rejects(plex.prepare('1', '720p4', true), /disabled/);
  } finally {
    await plex.close();
  }
});

test('Plex requests opportunistic directStream when burn and fallback compatible are inactive, recording decisions', async () => {
  const provider = accountFixture();
  const decisions = [];
  const plex = new (require('../server/sources/plex/plex').Plex)(
    {
      url: 'http://plex-fixture.invalid:32400',
      token: 'fixture-owner',
      transcoding: { policy: 'follow_provider', provider: true, uburoom: true, formats: ['av1'], maxJobs: 2 },
    },
    async (input, options) => {
      const url = new URL(input);
      if (url.pathname === '/:/prefs')
        return new Response(
          JSON.stringify({ MediaContainer: { Setting: [{ id: 'TranscoderCanOnlyRemuxVideo', value: '0' }] } }),
        );
      if (url.pathname === '/library/metadata/901' || url.pathname === '/library/metadata/903') {
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: '901',
                  type: 'movie',
                  title: 'Multi audio movie',
                  duration: 60000,
                  Media: [
                    {
                      videoCodec: 'h264',
                      bitrate: 4000,
                      width: 640,
                      height: 360,
                      Part: [
                        {
                          id: 98,
                          key: '/library/parts/98/file.mkv',
                          Stream: [
                            { id: 10, streamType: 1, codec: 'h264' },
                            { id: 11, index: 1, streamType: 2, codec: 'dts', selected: true },
                            { id: 12, index: 2, streamType: 2, codec: 'ac3' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
        );
      }
      if (url.pathname === '/library/metadata/902') {
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: '902',
                  type: 'movie',
                  title: 'Burn movie',
                  duration: 60000,
                  Media: [
                    {
                      videoCodec: 'h264',
                      bitrate: 4000,
                      width: 640,
                      height: 360,
                      Part: [
                        {
                          id: 99,
                          key: '/library/parts/99/file.mp4',
                          Stream: [
                            { id: 10, streamType: 1, codec: 'h264' },
                            { id: 22, index: 1, streamType: 3, codec: 'pgs', selected: true },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
        );
      }
      if (url.pathname.endsWith('/decision')) {
        const burned = url.searchParams.get('subtitles') === 'burn';
        // Plex re-encodes 903's picture even when asked to copy it, as a tight bitrate cap makes it do.
        const reencoded = url.searchParams.get('path') === '/library/metadata/903';
        decisions.push({
          directStream: url.searchParams.get('directStream'),
          subtitles: url.searchParams.get('subtitles'),
          maxVideoBitrate: url.searchParams.get('maxVideoBitrate'),
        });
        return new Response(
          JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  Media: [
                    {
                      videoCodec: 'h264',
                      Part: [
                        {
                          Stream: [
                            { streamType: 1, codec: 'h264', decision: reencoded ? 'transcode' : 'copy' },
                            {
                              streamType: 2,
                              id: Number(url.searchParams.get('audioStreamID') || 11),
                              codec: 'aac',
                              decision: 'transcode',
                              selected: 1,
                            },
                            ...(burned ? [{ streamType: 3, id: 22, decision: 'burn' }] : []),
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
        );
      }
      if (url.pathname === '/streams/child.m3u8') return new Response('#EXTM3U');
      if (url.pathname.endsWith('/start.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=20000000\n/streams/child.m3u8\n');
      }
      return provider.fetch(input, options);
    },
  );
  try {
    const normal = await plex.prepare('901', 'direct', false, undefined, undefined, { subtitleId: 'off' });
    assert.equal(decisions.at(-1).directStream, '1');
    assert.equal(normal.output.videoDecision, 'copy');
    assert.equal(normal.output.audioDecision, 'transcode');
    assert.equal(
      decisions.at(-1).maxVideoBitrate,
      '200000',
      'a copied original is never held to its own bitrate, which Plex shares with the audio',
    );
    await plex.stop(normal);

    await assert.rejects(
      plex.prepare('903', 'direct', false, undefined, undefined, { subtitleId: 'off' }),
      /re-encode the original video/,
      'Original never accepts a full video transcode in place of a copy',
    );

    const downscaled = await plex.prepare('1', '720p4', false, undefined, undefined, { subtitleId: 'off' });
    assert.equal(decisions.at(-1).directStream, '1');
    await plex.stop(downscaled);

    const fallback = await plex.prepare('901', 'direct', true, undefined, undefined, { subtitleId: 'off' });
    assert.equal(decisions.at(-1).directStream, '0');
    await plex.stop(fallback);

    const burned = await plex.prepare('902', 'direct', false, undefined, undefined, {
      subtitleId: '22',
      subtitleMode: 'burn',
    });
    assert.equal(decisions.at(-1).directStream, '0');
    assert.equal(decisions.at(-1).subtitles, 'burn');
    await plex.stop(burned);
  } finally {
    await plex.close();
  }
});

test('explicit software AV1 uses/probes only software and identical viewers consume one conversion job', async () => {
  const { AV1 } = require('../server/av1');
  const { fakeRuns, fakeTools } = require('./helpers/fake-ffmpeg');
  let releaseEncode, started;
  const encoding = new Promise(resolve => {
      started = resolve;
    }),
    encoderArgs = [];
  const runs = fakeRuns({
    chunk: (args, n) => {
      if (n) return;
      started();
      return new Promise(resolve => {
        releaseEncode = resolve;
      });
    },
  });
  const tools = fakeTools({ streams: [{ index: 0, codec_type: 'video', width: 640, height: 360 }] });
  const manager = new AV1(
    { ffmpegPath: 'fixture', transcoding: { encoder: 'software' } },
    async (binary, args, signal) => {
      if (!args.includes('-show_entries') && !args.includes('libopus')) encoderArgs.push(args);
      return tools(binary, args, signal);
    },
    undefined,
    async (...args) => {
      encoderArgs.push(args[1]);
      return runs.segments(...args);
    },
  );
  runs.manager = manager;
  manager.conversionPolicy = new ConversionPolicy({
    policy: 'override',
    provider: true,
    uburoom: true,
    formats: ['av1'],
    maxJobs: 1,
  });
  const source = {
    id: '1',
    duration: 60,
    start: 'http://fixture',
    shareKey: ['room', 'version'],
    sourceKey: 'same',
    audioIndex: undefined,
  };
  const a = manager.acquire(source, 'direct'),
    b = manager.acquire({ ...source }, 'direct'),
    other = manager.acquire({ ...source, sourceKey: 'other' }, 'direct');
  // The third viewer is turned away after its wait for the one job; a short wait keeps the test quick.
  manager.conversionPolicy.waitMs = 100;
  try {
    const first = manager.chunk(a, 0, new AbortController().signal);
    await encoding;
    const shared = manager.chunk(b, 0, new AbortController().signal);
    assert.equal(manager.conversionPolicy.jobs.size, 1);
    await assert.rejects(manager.chunk(other, 0, new AbortController().signal), /conversion jobs/);
    releaseEncode();
    assert.equal(await first, await shared);
    assert.equal(runs.started.length, 1);
    assert.ok(encoderArgs.every(args => args.includes('libsvtav1') && !args.includes('av1_qsv')));
    for (const lease of [a, b]) manager.release(lease);
    while (manager.conversionPolicy.jobs.size) await new Promise(resolve => setTimeout(resolve, 5));
  } finally {
    releaseEncode?.();
    for (const lease of [a, b, other]) manager.release(lease);
    await manager.close();
  }
});

test('Plex-only single room derives its fixed leader from token or explicit ID, and preserves creator rights', async t => {
  const explicit = await fixture(t, {
      defaultRoom: true,
      roomCreators: 'nobody',
      defaultRoomLeader: { provider: 'plex', subject: '102' },
    }),
    viewer = explicit.browser();
  await viewer.discord('guest');
  const explicitRooms = await viewer.request('/api/watch/rooms');
  assert.equal(explicitRooms.status, 200);
  const record = explicit.app.watch.roomState.store.get(explicitRooms.body.rooms[0].id);
  assert.equal(record.creatorId, explicit.app.registry.identity('plex', '102').userId);

  const f = await fixture(t, {
    defaultRoom: true,
    roomCreators: 'nobody',
    accessPolicy: accessPolicy({ discordServer: false, sourceMembers: ['plex'] }),
    ownerId: '',
    roomAdministrators: { discord: [], plex: ['102'], discordRoles: [] },
  });
  let lookups = 0,
    fail = true;
  const request = f.app.plexAuth.plexTv.request.bind(f.app.plexAuth.plexTv);
  f.app.plexAuth.plexTv.request = async (resource, options) => {
    if (resource === '/user' && options?.token === f.config.sources[0].token) {
      if (fail) throw new Error('fixture rejection');
      lookups++;
      return { id: 101, username: 'token-account' };
    }
    return request(resource, options);
  };
  const leader = f.browser();
  await leader.plex('alice');
  const roomState = f.app.watch.roomState;
  await assert.rejects(roomState.prepareDefaultRoom(), /Cannot identify/, 'failed discovery never assigns a visitor');
  assert.deepEqual((await leader.request('/api/watch/rooms')).body.rooms, [], 'and entry waits without an error');
  assert.equal(f.app.registry.meta('defaultRoomId'), undefined);
  fail = false;
  await roomState.prepareDefaultRoom();
  const rooms = await leader.request('/api/watch/rooms');
  assert.equal(rooms.status, 200);
  const id = rooms.body.rooms[0].id,
    owner = (await leader.request('/api/watch/me')).body.account.id;
  let details = (await leader.request('/api/watch/rooms/' + id + '/settings')).body;
  assert.equal(details.creator.id, owner);
  assert.equal(details.role, 'creator');
  assert.equal(details.capabilities.managePermissions, true);
  const admin = f.browser();
  await admin.plex('bob');
  await admin.request('/api/watch/rooms');
  assert.equal(lookups, 1, 'the record remembers the leader, so entry never asks the source');
  fail = true;
  assert.equal((await admin.request('/api/watch/rooms')).status, 200, 'a source outage cannot block entry');
  roomState.defaultId = undefined;
  assert.equal(roomState.settleDefaultRoom(), true, 'and a restart reuses the remembered leader');
  assert.equal(lookups, 1);
  fail = false;
  details = (await admin.request('/api/watch/rooms/' + id + '/settings')).body;
  assert.equal(details.role, 'host');
  assert.equal(details.capabilities.managePermissions, false);
  assert.equal((await admin.post('/api/watch/admin-mode', { enabled: true })).status, 200);
  details = (await admin.request('/api/watch/rooms/' + id + '/settings')).body;
  assert.equal(details.capabilities.managePermissions, true);
  assert.equal(
    (
      await admin.post('/api/watch/rooms/' + id + '/settings', {
        revision: details.revision,
        change: { action: 'reset' },
      })
    ).status,
    200,
  );
  await admin.post('/api/watch/admin-mode', { enabled: false });
  details = (await admin.request('/api/watch/rooms/' + id + '/settings')).body;
  assert.equal(details.role, 'host', 'reset restores the configured Plex admin as a host');
  assert.equal(details.capabilities.managePermissions, false);
});

test('provider removal rejects leaving only a disabled login provider; owner exception preserves Discord', async t => {
  const fPlexOff = await fixture(t, {
    accessPolicy: accessPolicy(),
  });
  const b1 = fPlexOff.browser();
  await b1.discord('guest');
  const u1 = (await b1.request('/api/account')).body.account;
  fPlexOff.app.registry.link(u1.id, 'plex', '101', 'Alice');
  fPlexOff.app.registry.credential('plex', '101', { token: 'fixture-server-101', authType: 'traditional' });
  await b1.discord('guest');
  assert.equal(fPlexOff.app.registry.identities(u1.id).length, 2);
  const resPlexOff = await b1.post('/api/account/discord/remove', { subject: fPlexOff.provider.subjects.guest });
  assert.equal(resPlexOff.status, 400, 'cannot remove Discord when Plex is disabled');
  assert.equal(fPlexOff.app.registry.identities(u1.id).length, 2, 'identities preserved');

  const fDiscordOff = await fixture(t, {
    accessPolicy: accessPolicy({ discordServer: false, sourceMembers: ['plex'] }),
  });
  const bGuest = fDiscordOff.browser();
  await bGuest.plex('alice');
  const uGuest = (await bGuest.request('/api/account')).body.account;
  fDiscordOff.app.registry.link(uGuest.id, 'discord', fDiscordOff.provider.subjects.guest, 'Guest');
  await bGuest.plex('alice');
  fDiscordOff.config.serverOperator = {
    identities: [{ provider: 'discord', subject: fDiscordOff.provider.subjects.guest }],
  };
  assert.equal(fDiscordOff.app.registry.identities(uGuest.id).length, 2);
  const resGuest = await bGuest.post('/api/account/plex/remove', { subject: '101' });
  assert.equal(resGuest.status, 400, 'regular user cannot remove Plex when Discord is disabled');
  assert.equal(fDiscordOff.app.registry.identities(uGuest.id).length, 2, 'identities preserved');

  const bOwner = fDiscordOff.browser();
  await bOwner.plex('bob');
  const uOwner = (await bOwner.request('/api/account')).body.account;
  fDiscordOff.app.registry.link(uOwner.id, 'discord', fDiscordOff.config.ownerId, 'Host');
  await bOwner.plex('bob');
  assert.equal(fDiscordOff.app.registry.identities(uOwner.id).length, 2);
  const resOwner = await bOwner.post('/api/account/plex/remove', { subject: '102' });
  assert.equal(resOwner.status, 200, 'owner can remove Plex when Discord auth is available via /auth/owner');
  assert.equal(fDiscordOff.app.registry.identities(uOwner.id).length, 1);
  assert.equal(fDiscordOff.app.registry.identities(uOwner.id)[0].provider, 'discord');
});

test('room guests cannot authorize native clients, escape to former rooms or browse after close', async t => {
  const f = await fixture(t, {
    guests: { enabled: true, requireSignIn: false, maxPerRoom: 10, sessionHours: 1 },
  });
  const host = f.browser(),
    former = f.browser();
  await host.discord();
  const hostId = (await host.request('/api/watch/me')).body.account.id;
  const shared = await f.app.hub.mediaFor({ userId: hostId });
  t.mock.method(shared, 'artwork', async () => ({ type: 'image/png', bytes: Buffer.from('fixture-art') }));
  await former.discord('guest');
  const formerId = (await former.request('/api/watch/me')).body.account.id;
  const otherId = (await former.post('/api/watch/rooms', { name: 'Former room' })).body.id;
  const id = (await host.post('/api/watch/rooms', { name: 'Guest room' })).body.id;
  const store = f.app.watch.roomState.store;
  let record = store.get(id);
  record = await store.edit(id, record.creatorId, record.revision, { action: 'guests.allow', enabled: true });
  // Former server members can hold room passes after losing guild membership.
  f.members.delete(f.provider.subjects.guest);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301000);
  const anonymous = f.browser();
  for (const visitor of [former, anonymous]) {
    const joined = await visitor.request('/api/watch/invite', { action: 'join', code: record.inviteCode });
    assert.equal(joined.status, 200);
    assert.equal(joined.body.guest, true);
    assert.equal((await visitor.request('/api/watch/me')).status, 200);
    for (const action of ['claim', 'approve']) {
      const denied = await visitor.request('/api/watch/handoff/native/' + action, {});
      assert.equal(denied.status, 403);
      assert.match(denied.body.error, /Guests cannot authorize/);
    }
    assert.equal((await visitor.request('/api/watch/library')).status, 200, 'open-room library remains available');
    assert.equal((await visitor.request('/api/watch/library?room=' + otherId)).status, 403);
    assert.equal((await visitor.request('/api/watch/library/art?item=1')).status, 200, 'art defaults to guest room');
  }
  for (const part of ['settings', 'queue'])
    assert.equal((await former.request('/api/watch/rooms/' + otherId + '/' + part)).status, 403);
  for (const part of ['reopen', 'settings', 'queue', 'close'])
    assert.equal((await former.post('/api/watch/rooms/' + otherId + '/' + part, {})).status, 403);
  assert.equal((await former.post('/api/watch/rooms/' + id + '/settings', {})).status, 403);
  assert.equal((await former.request('/api/watch/rooms/' + id + '?viewer=' + randomUUID())).status, 200);
  const suggestion = await former.post('/api/watch/rooms/' + id + '/queue', {
    action: 'suggest',
    item: { id: '1' },
  });
  assert.equal(suggestion.status, 200, JSON.stringify(suggestion.body));
  assert.equal(store.get(otherId).creatorId, formerId);
  record = store.get(id);
  await store.edit(id, record.creatorId, record.revision, { action: 'keepEmpty', enabled: true });
  await f.app.watch.remove(id);
  for (const visitor of [former, anonymous]) {
    assert.equal((await visitor.request('/api/watch/library')).status, 403);
    assert.equal(
      (await visitor.post('/api/watch/rooms/' + id + '/queue', { action: 'add', item: { id: '1' } })).status,
      403,
    );
  }
});

test('a signed-in guest entering another room leaves the first, where a removal still keeps them out', async t => {
  const f = await fixture(t, { guests: { enabled: true, requireSignIn: true, maxPerRoom: 10, sessionHours: 1 } });
  const host = f.browser(),
    visitor = f.browser();
  await host.discord();
  await visitor.discord('guest');
  const visitorId = (await visitor.request('/api/watch/me')).body.account.id;
  const store = f.app.watch.roomState.store;
  const rooms = [];
  for (const name of ['First', 'Second']) {
    const id = (await host.post('/api/watch/rooms', { name })).body.id;
    const record = store.get(id);
    rooms.push(await store.edit(id, record.creatorId, record.revision, { action: 'guests.allow', enabled: true }));
    // The host stays in both, so neither closes when its guest leaves.
    assert.equal((await host.request('/api/watch/rooms/' + id + '?viewer=' + randomUUID())).status, 200);
  }
  f.members.delete(f.provider.subjects.guest);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301000);
  const [first, second] = rooms;
  const enter = room => visitor.request('/api/watch/invite', { action: 'join', code: room.inviteCode });
  const visit = room => visitor.request('/api/watch/rooms/' + room.id + '?viewer=' + randomUUID());
  const present = room =>
    [...f.app.watch.rooms.get(room.id).viewers.values()].some(viewer => viewer.userId === visitorId);

  assert.equal((await enter(first)).body.guest, true);
  assert.equal((await visit(first)).status, 200);
  assert.equal(present(first), true);
  assert.equal((await enter(second)).body.guest, true);
  assert.equal(present(first), false, 'their place in the first room ends');
  assert.equal((await visit(first)).status, 403);
  assert.equal((await visit(second)).status, 200);

  // Removed from the second: the pass ends and the invite no longer works.
  const hostActor = { userId: store.get(second.id).creatorId, name: 'Host' };
  const removed = await f.app.hub.dispatch(hostActor, {
    roomId: second.id,
    action: 'room.kick',
    args: { userId: visitorId },
  });
  assert.equal(removed.message, 'Guest removed.');
  await visitor.discord('guest');
  assert.equal((await enter(second)).status, 403);
});

test('an invite is checked again after the sign-in check, so a host’s change meanwhile counts', async t => {
  const f = await fixture(t, { guests: { enabled: true, requireSignIn: true, maxPerRoom: 10, sessionHours: 1 } });
  const host = f.browser(),
    visitor = f.browser();
  await host.discord();
  await visitor.discord('guest');
  const visitorId = (await visitor.request('/api/watch/me')).body.account.id;
  const id = (await host.post('/api/watch/rooms', { name: 'Changing' })).body.id;
  const store = f.app.watch.roomState.store;
  const edit = change => store.edit(id, store.get(id).creatorId, store.get(id).revision, change);
  const during = [
    [() => edit({ action: 'guests.allow', enabled: false }), 403],
    [() => edit({ action: 'invite.reroll' }), 404],
    [() => store.block(id, ['user:' + visitorId]), 403],
  ];
  for (const [change, status] of during) {
    await edit({ action: 'guests.allow', enabled: true });
    const code = store.get(id).inviteCode;
    const admit = t.mock.method(f.app.entryPolicy, 'admit', async () => {
      await change();
      return false;
    });
    const joined = await visitor.request('/api/watch/invite', { action: 'join', code });
    admit.mock.restore();
    assert.equal(joined.status, status, JSON.stringify(joined.body));
    assert.equal(f.app.hub.guestMembers(id).size, 0);
  }
});

test('same-account Activity handoff replaces a browser room-pass cookie with full admission', async t => {
  const f = await fixture(t, { guests: { enabled: true, requireSignIn: true, maxPerRoom: 10, sessionHours: 1 } });
  const host = f.browser(),
    visitor = f.browser(),
    activity = f.browser();
  await host.discord();
  await visitor.discord('guest');
  const id = (await host.post('/api/watch/rooms', {})).body.id;
  const store = f.app.watch.roomState.store;
  let record = store.get(id);
  record = await store.edit(id, record.creatorId, record.revision, { action: 'guests.allow', enabled: true });
  f.members.delete(f.provider.subjects.guest);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301000);
  assert.equal(
    (await visitor.request('/api/watch/invite', { action: 'join', code: record.inviteCode })).body.guest,
    true,
  );
  assert.equal((await visitor.request('/api/watch/me')).body.guestRoomId, id);
  f.members.add(f.provider.subjects.guest);
  const headers = { Origin: 'https://' + f.config.clientId + '.discordsays.com' };
  const issued = await activity.request(
    '/api/watch/activity-login',
    { code: 'guest', instanceId: 'fixture-instance' },
    headers,
  );
  headers.Authorization = 'Bearer ' + issued.body.token;
  const handoff = (await activity.request('/api/watch/handoff', {}, headers)).body;
  await visitor.request('/auth/handoff');
  const proof = randomBytes(32).toString('hex');
  const claim = await visitor.request('/api/watch/handoff/claim', { code: new URL(handoff.url).hash.slice(1), proof });
  assert.equal(claim.status, 200);
  assert.equal(claim.body.switchRequired, false);
  assert.equal(
    (
      await activity.request(
        '/api/watch/handoff/action',
        {
          id: handoff.id,
          action: 'approve',
          verification: claim.body.verification,
        },
        headers,
      )
    ).status,
    200,
  );
  const redeemed = await visitor.request('/api/watch/handoff/redeem', { id: handoff.id, proof });
  assert.equal(redeemed.status, 200);
  assert.ok(redeemed.headers['set-cookie'].some(value => value.startsWith('__Host-uburoom=')));
  const me = await visitor.request('/api/watch/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.guestRoomId, undefined);
});

test('SSR and canonical redirects reveal private room metadata only to authorized viewers', async t => {
  const f = await fixture(t, { guests: { enabled: true, requireSignIn: false, maxPerRoom: 10, sessionHours: 1 } });
  const host = f.browser(),
    member = f.browser(),
    anonymous = f.browser(),
    guest = f.browser();
  await host.discord();
  await member.discord('guest');
  const id = (await host.post('/api/watch/rooms', { name: 'Private screening', visibility: 'private' })).body.id;
  const store = f.app.watch.roomState.store,
    room = f.app.watch.rooms.get(id);
  const slug = room.slug,
    oldSlug = 'private-earlier-address';
  room.previousSlugs = new Set([oldSlug]);
  const guestRoomId = (await host.post('/api/watch/rooms', { name: 'Guest screening' })).body.id;
  let record = store.get(guestRoomId);
  record = await store.edit(guestRoomId, record.creatorId, record.revision, { action: 'guests.allow', enabled: true });
  assert.equal(
    (await guest.request('/api/watch/invite', { action: 'join', code: record.inviteCode })).body.guest,
    true,
  );
  room.media = {
    id: '1',
    title: 'Private film title',
    subtitle: 'Private film subtitle',
    duration: 60,
    resources: new Map(),
  };
  const bootstrap = html =>
    JSON.parse(/<script id="watch-bootstrap" type="application\/json">(.*?)<\/script>/.exec(html)[1]);
  try {
    for (const browser of [anonymous, member, guest]) {
      for (const route of ['/' + slug, '/?room=' + id, '/' + oldSlug]) {
        const page = await browser.request(route);
        assert.equal(page.status, 200);
        assert.equal(bootstrap(page.body).targetRoom, undefined);
        // A signed-out visitor can see the exact address they supplied in
        // each sign-in link. Never discover a slug from an ID or old address.
        let html = page.body;
        if (browser === anonymous && route === '/' + slug) {
          for (const provider of ['discord', 'plex']) {
            html = html.replace(`href="/auth/${provider}?return=${encodeURIComponent(route)}"`, '');
          }
        }
        for (const secret of [slug, 'Private screening', 'Private film title', 'Private film subtitle'])
          assert.equal(html.includes(secret), false, route + ' leaked ' + secret);
      }
      const legacy = await browser.request('/watch?room=' + id);
      assert.equal(legacy.status, 302);
      assert.equal(legacy.headers.location, '/?room=' + id);
    }
    const memberId = (await member.request('/api/watch/me')).body.account.id;
    const invited = await store.invite(id, memberId);
    f.app.watch.roomState.apply(room, invited);
    for (const browser of [host, member]) {
      for (const route of ['/' + slug, '/?room=' + id]) {
        const target = bootstrap((await browser.request(route)).body).targetRoom;
        assert.equal(target.id, id);
        assert.equal(target.slug, slug);
        assert.equal(target.media.title, 'Private film title');
      }
      assert.equal((await browser.request('/watch?room=' + id)).headers.location, '/' + slug);
      assert.equal((await browser.request('/' + oldSlug)).headers.location, '/' + slug);
    }
  } finally {
    room.media = undefined;
  }
});

test('default room leadership resolves default_room_leader and serverOperator.identities and seeds admin_identities', async t => {
  const Policy = require('../server/room-policy');
  const f = await fixture(t, {
    defaultRoom: true,
    roomCreators: 'nobody',
    ownerId: '',
    accessPolicy: { ...accessPolicy({ accounts: true }), plex: true },
    serverOperator: { identities: [{ provider: 'local', subject: 'op-sub' }] },
    roomAdministrators: Policy.configuration({ admin_identities: ['local:admin-sub', 'plex:102'] }).roomAdministrators,
  });
  const op = f.app.registry.resolve('local', 'op-sub', 'Operator');
  const adminUser = f.app.registry.resolve('local', 'admin-sub', 'AdminUser');
  const plexAdmin = f.app.registry.resolve('plex', '102', 'PlexAdmin');
  const ensured = f.app.watch.roomState.store.get(f.app.watch.roomState.defaultId);
  assert.equal(ensured.creatorId, op.id, 'serverOperator.identities[0] leads when defaultRoomLeader and ownerId unset');
  assert.ok(ensured.hosts.includes(adminUser.id));
  assert.ok(ensured.hosts.includes(plexAdmin.id));

  const f2 = await fixture(t, {
    defaultRoom: true,
    roomCreators: 'nobody',
    defaultRoomLeader: { provider: 'local', subject: 'explicit-leader' },
    serverOperator: { identities: [{ provider: 'local', subject: 'op-sub' }] },
  });
  const explicit = f2.app.registry.resolve('local', 'explicit-leader', 'Explicit Leader');
  const ensured2 = f2.app.watch.roomState.store.get(f2.app.watch.roomState.defaultId);
  assert.equal(
    ensured2.creatorId,
    explicit.id,
    'explicit rooms.default_room_leader outranks serverOperator and ownerId',
  );
});

test('explicit Plex default room leader is not replaced by a verified operator on upgrade', async t => {
  const f = await fixture(t, {
    ownerId: '',
    defaultRoomLeader: { provider: 'plex', subject: '102' },
    serverOperator: { identities: [{ provider: 'local', subject: 'verified-op' }] },
    accessPolicy: { ...accessPolicy({ accounts: true }), plex: true },
  });
  const legacyLeader = f.app.registry.resolve('plex', '102', 'Legacy Plex Leader', true);
  const verifiedOp = f.app.registry.resolve('local', 'verified-op', 'Verified Operator', true);
  assert.notEqual(legacyLeader.id, verifiedOp.id, 'legacy Plex leader and verified operator are distinct identities');
  assert.ok(f.app.registry.identity('local', 'verified-op')?.verified);

  // An existing room owned by the Plex leader, recorded by the time the server starts.
  const persisted = await f.app.watch.roomState.store.create(legacyLeader.id, { name: 'Room', visibility: 'public' });
  f.app.registry.meta('defaultRoomId', persisted.id);
  await f.app.registry.flush();

  f.config.defaultRoom = true;
  f.config.roomCreators = 'nobody';
  f.app.watch.roomState.settleDefaultRoom();
  assert.equal(f.app.watch.roomState.defaultId, persisted.id, 'reuses the recorded room');
  const ensured = f.app.watch.roomState.store.get(persisted.id);
  assert.equal(
    ensured.creatorId,
    legacyLeader.id,
    'an explicit Plex rooms.default_room_leader must not be replaced by a verified operator',
  );
});
