'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Events, Status } = require('discord.js');
const { startBot, connectBot } = require('../server/discord');
const { discordAccess } = require('../server/sharing');
const { Admission } = require('../server/admission');
const { accessPolicy } = require('./helpers/access');
const { withinDiscordLimits } = require('../scripts/discord-payload.mjs');

test('Discord Activity bounds collections and total validation work before parsing RPC messages', () => {
  assert.ok(withinDiscordLimits({ cmd: 'DISPATCH', evt: 'READY', nonce: null, data: { v: 1 } }));
  const batch = Array(1024).fill(true);
  assert.ok(withinDiscordLimits({ data: batch }));
  assert.equal(withinDiscordLimits({ data: [...batch, false] }), false);
  assert.equal(withinDiscordLimits(new Array(1025)), false);
  assert.equal(withinDiscordLimits(Array(8).fill(batch)), false);
  assert.equal(withinDiscordLimits(['a'.repeat(524288), 'b'.repeat(524289)]), false);
  assert.equal(withinDiscordLimits(new Set([1])), false);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(withinDiscordLimits(cyclic), false);
});

test('any eligible Discord guild can grant entry, while exclusions, outages and guild removal stay distinct', async () => {
  const client = new EventEmitter();
  client.isReady = () => true;
  const calls = [];
  const guild = (id, roles) => ({
    id,
    available: true,
    shard: { status: Status.Ready },
    members: {
      async fetch() {
        calls.push(id);
        if (!roles) throw Object.assign(new Error('Unknown member'), { code: 10007 });
        return { user: { bot: false }, roles: { cache: new Map(roles.map(role => [role, {}])) } };
      },
    },
  });
  const first = guild('first'),
    second = guild('second', ['role-two']),
    third = guild('third', ['role-three']);
  const excluded = guild('excluded', ['private-role']);
  client.guilds = { cache: new Map([first, second, third, excluded].map(guild => [guild.id, guild])) };
  const access = discordAccess(client, ['excluded']);
  assert.equal(await access.refresh('member'), true);
  assert.deepEqual(calls, ['first', 'second', 'third']);
  assert.equal(access.hasRole('member', 'role-two'), true);
  assert.equal(access.hasRole('member', 'role-three'), true);
  assert.equal(access.hasRole('member', 'private-role'), false);
  third.available = false;
  client.emit(Events.GuildUnavailable, third);
  assert.equal(await access.refresh('member'), true, 'a positive result beats an outage');
  assert.equal(access.hasRole('member', 'role-three'), false);
  let answer;
  second.members.fetch = () => new Promise(resolve => (answer = resolve));
  const checking = access.refresh('member');
  await new Promise(resolve => setImmediate(resolve));
  client.guilds.cache.delete('second');
  client.emit(Events.GuildDelete, second);
  answer({ user: { bot: false } });
  assert.equal(await checking, undefined, 'a removed guild cannot grant a late positive result');
  assert.equal(access.isMember('member'), false);
  assert.equal(await access.refresh('member'), undefined, 'unavailable is distinct from a complete denial');
  client.guilds.cache.delete('third');
  client.emit(Events.GuildDelete, third);
  assert.equal(await access.refresh('member'), false, 'the excluded guild cannot grant entry');
  client.guilds.cache.delete('first');
  assert.equal(await access.refresh('member'), false, 'zero eligible guilds cannot grant entry');
});

test('optional host-directory intents follow application flags without breaking ordinary bot login', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const { IntentsBitField, GatewayIntentBits } = require('discord.js');
  for (const flags of [0, (1 << 13) | (1 << 15)]) {
    const client = fakeClient(async () => {
      queueMicrotask(() => client.emit(Events.ClientReady));
      return 'fixture';
    });
    client.options = { intents: new IntentsBitField([GatewayIntentBits.Guilds]) };
    client.rest = {
      setToken() {},
      async get(route) {
        assert.equal(route, '/oauth2/applications/@me');
        return { flags };
      },
    };
    client.guilds = { cache: new Map() };
    client.users = { fetch: async () => ({ username: 'Owner' }) };
    client.isReady = () => true;
    client.application = { commands: { set: async () => {} } };
    const link = { access: { connect() {} }, discord: {}, setOwnerName() {} };
    await startBot({ botToken: 'fixture', ownerId: 'owner', guildId: 'guild' }, link, {
      createClient: () => client,
    });
    assert.equal(client.options.intents.has(GatewayIntentBits.GuildMembers), !!flags);
    assert.equal(client.options.intents.has(GatewayIntentBits.GuildPresences), !!flags);
  }
});

test('Discord directory pages the configured guild, excludes bots, and rejects connection changes; presence unknown stays unknown', async () => {
  const { Collection, IntentsBitField, GatewayIntentBits } = require('discord.js');
  const client = new EventEmitter();
  client.isReady = () => true;
  client.options = { intents: new IntentsBitField([GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildPresences]) };
  const first = new Collection(
    Array.from({ length: 1000 }, (_, n) => {
      const id = String(100000000000000000n + BigInt(n));
      return [id, { id, displayName: 'User ' + n, user: { bot: n === 0, username: 'alias' + n } }];
    }),
  );
  let calls = 0,
    release;
  const guild = {
    available: true,
    shard: { status: Status.Ready },
    members: {
      async list(options) {
        calls++;
        assert.equal(options.limit, 1000);
        if (calls === 1) return first;
        assert.equal(options.after, first.last().id);
        return new Collection();
      },
    },
    presences: {
      cache: new Map([
        ['person', { status: 'idle' }],
        ['invisible', { status: 'offline' }],
      ]),
    },
  };
  client.guilds = { cache: new Map([['configured', guild]]) };
  const access = discordAccess(client);
  assert.equal((await access.directory()).length, 999);
  assert.equal(calls, 2);
  assert.equal(access.discordOnline('person'), true);
  assert.equal(access.discordOnline('invisible'), false);
  assert.equal(access.discordOnline('unknown'), undefined);
  guild.members.list = () => new Promise(resolve => (release = resolve));
  const request = access.directory();
  client.emit(Events.ShardDisconnect);
  release(new Collection());
  await assert.rejects(request, /connection changed/);
  guild.available = false;
  assert.equal(access.discordOnline('person'), undefined);
  await assert.rejects(access.directory(), /unavailable/);
});

function fakeClient(login) {
  const client = new EventEmitter();
  client.login = login;
  client.destroy = async () => {
    client.destroyed = true;
  };
  return client;
}

test('Discord startup waits for readiness, handles timeouts, and distinguishes sanitized failures', async () => {
  const client = fakeClient(async () => 'private-token');
  let connected = false;
  const connection = connectBot(client, 'private-token', 1000).then(() => {
    connected = true;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connected, false, 'login completion alone is not readiness');
  client.emit(Events.ClientReady);
  await connection;
  assert.equal(connected, true);
  assert.equal(client.listenerCount(Events.ClientReady), 0);
  assert.equal(client.destroyed, undefined);

  // Stalled login timeout destroys client
  const stalled = fakeClient(() => new Promise(() => {}));
  await assert.rejects(connectBot(stalled, 'private-token', 20), /login timed out/);
  assert.equal(stalled.destroyed, true);
  assert.equal(stalled.listenerCount(Events.ClientReady), 0);
  stalled.emit(Events.ClientReady);

  // Error classification and token sanitization
  for (const [error, expected] of [
    [Object.assign(new Error('private-token'), { code: 'TokenInvalid' }), /rejected the bot token/],
    [new Error('Used disallowed intents: private-token'), /rejected the requested privileged Gateway intents/],
    [Object.assign(new Error('private-token'), { cause: { code: 'ECONNRESET' } }), /ECONNRESET/],
  ]) {
    const errClient = fakeClient(async () => {
      throw error;
    });
    await assert.rejects(connectBot(errClient, 'private-token', 1000), result => {
      assert.match(result.message, expected);
      assert.doesNotMatch(result.message, /private-token/);
      return true;
    });
    assert.equal(errClient.destroyed, true);
    assert.equal(errClient.listenerCount(Events.ClientReady), 0);
  }
});

test('Discord membership is fetched per request, caches in-flight lookups, and voice permissions fail closed on shard gaps', async () => {
  const client = new EventEmitter(),
    voice = '111111111111111111';
  let calls = 0,
    present = true,
    role = true;
  const g = {
    name: 'Test guild',
    available: true,
    shard: { status: Status.Ready },
    channels: { cache: new Map([[voice, { id: voice, name: 'Lounge', rawPosition: 0, isVoiceBased: () => true }]]) },
    voiceStates: { cache: new Map([['friend', { channelId: voice }]]) },
    members: {
      fetch: async options => {
        calls++;
        assert.deepEqual(options, { user: 'friend', force: true, cache: false });
        if (!present) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return { user: { bot: false }, roles: { cache: new Map(role ? [['moderator', {}]] : []) } };
      },
    },
  };
  client.guilds = { cache: new Map([['guild', g]]) };
  client.isReady = () => true;
  const access = discordAccess(client);
  assert.equal(await access.refresh('friend'), true);
  assert.equal(access.isMember('friend'), true);
  assert.equal(access.hasRole('friend', 'moderator'), true);
  assert.equal(access.voiceChannel('friend'), voice);
  assert.deepEqual(access.options(), { available: true });
  assert.equal(await access.refresh('friend'), true);
  assert.equal(calls, 2);
  assert.equal(await access.activityVoice('friend', 'guild', voice), true);
  role = false;
  await access.refresh('friend');
  assert.equal(
    access.hasRole('friend', 'moderator'),
    false,
    'a refreshed role removal revokes administrator eligibility',
  );
  role = true;
  await access.refresh('friend');
  g.voiceStates.cache.delete('friend');
  assert.equal(access.voiceChannel('friend'), undefined);
  assert.equal(await access.activityVoice('friend', 'guild', voice), false);
  g.shard.status = Status.Reconnecting;
  client.emit(Events.ShardReconnecting);
  assert.equal(access.isMember('friend'), false);
  assert.equal(access.validVoiceChannel(voice), false);
  assert.equal(access.hasRole('friend', 'moderator'), false);
  assert.equal(access.options().available, false);
  assert.equal(await access.refresh('friend'), undefined);
  assert.equal(await access.activityVoice('friend', 'guild', voice), undefined);
  g.shard.status = Status.Ready;
  present = false;
  assert.equal(await access.refresh('friend'), false);
  assert.equal(access.isMember('friend'), false);
  assert.equal(access.hasRole('friend', 'moderator'), false);

  // Cached membership survives while in-flight fetch is pending and handles timeout/outage
  let delayed = false;
  const prevFetch = g.members.fetch;
  g.members.fetch = async options => {
    if (delayed) {
      await new Promise(r => setTimeout(r, 20));
      throw new Error('Fetch failed');
    }
    return prevFetch(options);
  };
  present = true;
  assert.equal(await access.refresh('friend'), true);
  assert.equal(access.isMember('friend'), true);
  delayed = true;
  g.voiceStates.cache.set('friend', { channelId: voice });
  assert.equal(
    await access.activityVoice('friend', 'guild', voice),
    undefined,
    'membership outage is not a negative answer',
  );
  const inFlight = access.refresh('friend');
  assert.equal(access.isMember('friend'), true, 'cached membership survives while lookup is in-flight');
  const res = await inFlight;
  assert.equal(res, undefined, 'a failed lookup is no answer, not a denial');
  assert.equal(access.isMember('friend'), true, 'valid cached membership survives failed refresh');
});

test('an expired Discord role lookup is not a guild removal, but an explicit negative refresh is', async t => {
  let now = Date.now(),
    removed = false,
    calls = 0;
  t.mock.method(Date, 'now', () => now);
  const client = new EventEmitter();
  client.isReady = () => true;
  const guild = {
    available: true,
    shard: { status: Status.Ready },
    members: {
      async fetch() {
        calls++;
        if (removed) throw Object.assign(new Error('Unknown member'), { code: 10007 });
        return { user: { bot: false }, roles: { cache: new Map([['mod', {}]]) } };
      },
    },
  };
  client.guilds = { cache: new Map([['guild', guild]]) };
  const access = discordAccess(client);
  const policy = new Admission(
    { accessPolicy: accessPolicy() },
    { canonical: id => ({ id }), identities: id => [{ provider: 'discord', subject: id, verified: true }] },
    undefined,
    () => access,
  );
  assert.equal(await policy.admit('viewer'), true);
  assert.equal(access.hasRole('viewer', 'mod'), true);
  now += 4000;
  assert.equal(access.hasRole('viewer', 'mod'), false, 'role authority still expires');
  assert.equal(policy.fresh('viewer'), true);
  assert.equal(await policy.admit('viewer'), true);
  assert.equal(calls, 1, 'no new provider work before the admission deadline');
  removed = true;
  assert.equal(await access.refresh('viewer'), false);
  assert.equal(policy.fresh('viewer'), false);
  assert.equal(await policy.admit('viewer'), false);
});

test('admission survives a provider that gives no answer, but not its denial', async () => {
  let answer = true,
    asked = 0;
  const account = { id: 'viewer', name: 'Viewer' },
    other = { id: 'other', name: 'Other' };
  const registry = {
    canonical: id => (id === 'viewer' ? account : id === 'other' ? other : undefined),
    identities: id => [{ provider: 'discord', subject: id, verified: true }],
  };
  const config = { ownerId: 'owner', accessPolicy: accessPolicy() };
  const policy = new Admission(config, registry, undefined, () => ({
    isMember: () => false,
    refresh: async () => {
      asked++;
      return answer;
    },
  }));
  const due = () => {
    policy.confirmed.get('viewer').recheck = 0;
  };

  assert.equal(await policy.admit('viewer'), true);
  assert.equal(await policy.admit('viewer'), true);
  assert.equal(asked, 1, 'a confirmed viewer is not asked about again before the recheck');

  answer = undefined;
  due();
  assert.equal(await policy.admit('viewer'), true, 'an admitted viewer keeps their place');
  assert.equal(await policy.admit('other'), false, 'nobody new is admitted without an answer');

  answer = false;
  due();
  await policy.admit('viewer');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(policy.fresh('viewer'), false, 'the provider denial still removes them');
  answer = undefined;
  assert.equal(await policy.admit('viewer'), false, 'and nothing is left to keep');
});

test('Discord Rich Presence formatter redacts private rooms, gates timestamps on live playback, and omits unsafe fields', () => {
  const { buildPresenceActivity, equivalentPresence } = require('../web/watch/discord-presence.js');
  const nowMs = 1_700_000_100_000;
  const publicRoom = {
    visibility: 'public',
    roomName: 'Friday Screening',
    mediaId: 'movie-1',
    title: 'Spirited Away',
    subtitle: '2001 · 125m',
    serverNow: nowMs,
    state: { paused: false, waitingForReady: false, position: 100, duration: 1000 },
  };

  assert.equal(buildPresenceActivity({ enabled: false, activity: true, room: publicRoom, nowMs }), null);
  assert.equal(buildPresenceActivity({ enabled: true, activity: false, room: publicRoom, nowMs }), null);
  assert.equal(
    buildPresenceActivity({ enabled: true, serverAllowed: false, activity: true, room: publicRoom, nowMs }),
    null,
  );
  assert.equal(buildPresenceActivity({ enabled: true, activity: true, room: undefined, nowMs }), null);

  const privatePresence = buildPresenceActivity({
    enabled: true,
    activity: true,
    room: { ...publicRoom, visibility: 'private' },
    nowMs,
  });
  assert.deepEqual(privatePresence, { type: 3, details: 'Watching together' });

  const playingPresence = buildPresenceActivity({ enabled: true, activity: true, room: publicRoom, nowMs });
  assert.equal(playingPresence.type, 3);
  assert.equal(playingPresence.details, 'Spirited Away (2001)');
  assert.ok(playingPresence.state.includes('Friday Screening'));
  assert.deepEqual(playingPresence.timestamps, { start: 1_700_000_000, end: 1_700_001_000 });
  assert.equal(playingPresence.assets, undefined);
  assert.equal(playingPresence.secrets, undefined);
  assert.equal(playingPresence.party, undefined);

  // A host's own page shows a Mystery title before it starts. Their status must not.
  const unrevealed = buildPresenceActivity({
    enabled: true,
    activity: true,
    room: { ...publicRoom, night: { title: 'Mystery Saturday' }, mystery: { curator: true, unrevealed: true } },
    nowMs,
  });
  assert.deepEqual(unrevealed, { type: 3, details: 'Mystery title', state: 'Mystery Saturday' });
  // Everyone else's page says so its own way: no times from them either.
  assert.deepEqual(
    buildPresenceActivity({
      enabled: true,
      activity: true,
      room: {
        ...publicRoom,
        title: 'Mystery title',
        night: { title: 'Mystery Saturday' },
        mystery: { current: false },
      },
      nowMs,
    }),
    unrevealed,
  );

  // Continuous playback 10s later yields identical timestamps; small 1s clock jitter stays equivalent.
  const tenSecondsLater = buildPresenceActivity({
    enabled: true,
    activity: true,
    room: { ...publicRoom, serverNow: nowMs + 10_000, state: { ...publicRoom.state, position: 110 } },
    nowMs: nowMs + 10_000,
  });
  assert.deepEqual(tenSecondsLater.timestamps, playingPresence.timestamps);
  assert.equal(
    equivalentPresence(playingPresence, {
      ...playingPresence,
      timestamps: { start: playingPresence.timestamps.start + 1, end: playingPresence.timestamps.end + 1 },
    }),
    true,
  );

  // Pausing or waiting for readiness clears timestamps.
  const paused = buildPresenceActivity({
    enabled: true,
    activity: true,
    room: { ...publicRoom, state: { ...publicRoom.state, paused: true } },
    nowMs,
  });
  assert.equal(paused.timestamps, undefined);
  assert.ok(paused.state.includes('Spirited Away') || /paused/i.test(paused.state));

  const waiting = buildPresenceActivity({
    enabled: true,
    activity: true,
    room: { ...publicRoom, state: { ...publicRoom.state, waitingForReady: true } },
    nowMs,
  });
  assert.equal(waiting.timestamps, undefined);
});

test('Discord Rich Presence controller debounces, suppresses drift, handles consent denial, and clears on leave', async () => {
  const { createPresenceController } = require('../web/watch/discord-presence.js');
  let wallMs = 1_700_000_100_000;
  let enabled = true;
  let allowScope = true;
  let deniedCount = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const sent = [];
  let room = {
    visibility: 'public',
    roomName: 'Main Room',
    mediaId: 'ep-1',
    title: 'Show Episode',
    subtitle: 'S1 · E1',
    serverNow: wallMs,
    state: { paused: false, waitingForReady: false, position: 50, duration: 500 },
  };

  const controller = createPresenceController({
    getSdk: () => ({
      commands: {
        setActivity: async arg => {
          sent.push(arg);
        },
      },
    }),
    isActivity: () => true,
    isEnabled: () => enabled,
    setEnabled: next => {
      enabled = next;
    },
    isServerAllowed: () => true,
    getRoom: () => room,
    ensureScope: async () => allowScope,
    now: () => wallMs,
    debounceMs: 100,
    minIntervalMs: 1000,
    setTimeoutFn: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: wallMs + ms });
      return id;
    },
    clearTimeoutFn: id => timers.delete(id),
    onAuthDenied: () => {
      deniedCount++;
      enabled = false;
    },
  });

  await controller.sync();
  assert.equal(timers.size, 1);
  wallMs += 100;
  for (const [id, entry] of [...timers]) {
    timers.delete(id);
    await entry.fn();
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].activity.details, 'Show Episode');

  // Minor 1s drift update does not schedule another setActivity IPC call.
  wallMs += 5000;
  room = { ...room, serverNow: wallMs, state: { ...room.state, position: 56 } };
  await controller.sync();
  assert.equal(timers.size, 0);

  // Room leave clears presence immediately without waiting on debounce.
  room = undefined;
  await controller.clear();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].activity, null);

  // Denying OAuth consent flips enabled back off cleanly and prevents retry spam.
  allowScope = false;
  room = {
    visibility: 'private',
    roomName: 'Secret',
    mediaId: 'x',
    title: 'Hidden',
    serverNow: wallMs,
    state: { paused: true, waitingForReady: false, position: 0, duration: 100 },
  };
  await controller.setEnabled(true);
  wallMs += 1000;
  for (const [id, entry] of [...timers]) {
    timers.delete(id);
    await entry.fn();
  }
  assert.equal(deniedCount, 1);
  assert.equal(enabled, false);
  await controller.sync();
  assert.equal(timers.size, 0);
});

test('Activity connection separates optional Rich Presence consent from the viewing lease', async t => {
  const { mountModule } = require('./helpers/watch-module');
  const connection = require('../web/watch/connection.js');

  const authorizeCalls = [];
  const authenticateCalls = [];
  let denyRpc = false;
  let rejectRepeatSdkAuthorization = false;
  let renewResponse = 200;
  const requests = [],
    diagnostics = [];
  let sdkReauths = 0;

  const mounted = mountModule(connection, {
    activity: true,
    config: { clientId: 'client-1', discordRichPresence: true },
    token: 'initial-token',
    diagnostics: { record: (event, fields) => diagnostics.push({ event, ...fields }) },
    transport: { reauthenticate: () => sdkReauths++ },
    sdk: {
      commands: {
        authorize: async args => {
          authorizeCalls.push(args);
          if (denyRpc && args.scope.includes('rpc.activities.write')) throw new Error('User denied scope');
          if (rejectRepeatSdkAuthorization) throw new Error('Already authenticated');
          return { code: 'oauth-code-' + authorizeCalls.length };
        },
        authenticate: async args => {
          authenticateCalls.push(args);
          return true;
        },
      },
    },
    fetch: async (url, options) => {
      requests.push({ url, authorization: options.headers.Authorization });
      if (url.endsWith('/activity-renew'))
        return {
          ok: renewResponse === 200,
          status: renewResponse,
          json: async () =>
            renewResponse === 200
              ? { token: 'jwt-3', expiresAt: Date.now() + 3600_000 }
              : { error: 'Fixture refusal', stage: 'activity-instance' },
        };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          token: 'jwt-' + authorizeCalls.length,
          accessToken: 'discord-access-' + authorizeCalls.length,
          expiresAt: Date.now() + 3600_000,
        }),
      };
    },
  });
  t.after(mounted.restore);

  await mounted.api.activityIdentity();
  assert.deepEqual(authorizeCalls[0].scope, ['identify']);
  assert.equal(authorizeCalls[0].prompt, 'none');
  assert.equal(mounted.api.hasRichPresenceScope(), false);

  // Declining incremental RPC consent returns false and keeps existing viewing sign-in intact.
  denyRpc = true;
  assert.equal(await mounted.api.requestRichPresenceScope(), false);
  assert.equal(mounted.view.token, 'initial-token');
  assert.equal(mounted.api.hasRichPresenceScope(), false);
  assert.equal('prompt' in authorizeCalls[1], false);
  assert.deepEqual(authorizeCalls[1].scope, ['identify', 'rpc.activities.write']);

  // Explicit opt-in still requests the optional scope. Ordinary lease renewal
  // must never invoke Discord's authorization again, even if SDK rejects repeats.
  denyRpc = false;
  assert.equal(await mounted.api.requestRichPresenceScope(), true);
  assert.equal(mounted.api.hasRichPresenceScope(), true);
  assert.equal(authenticateCalls.at(-1).access_token, 'discord-access-3');
  const initialReauths = sdkReauths;
  const originalExpiry = Date.now() + 60_000;
  mounted.view.identityRenewAt = 0;
  mounted.view.identityExpiresAt = originalExpiry;
  rejectRepeatSdkAuthorization = true;
  renewResponse = 503;
  await mounted.api.renewIdentity();
  assert.equal(mounted.view.identityExpiresAt, originalExpiry);
  assert.equal(mounted.view.token, 'jwt-3');
  assert.ok(mounted.view.identityRetryAt > Date.now());
  assert.ok(
    diagnostics.some(
      row => row.event === 'identity-renew-failed' && row.identityStage === 'activity-instance' && row.status === 503,
    ),
  );
  const beforeRetry = requests.length;
  await mounted.api.renewIdentity();
  assert.equal(requests.length, beforeRetry, 'do not retry a transient failure every tick');
  mounted.view.identityRetryAt = 0;
  renewResponse = 200;
  await mounted.api.renewIdentity();
  assert.equal(mounted.api.hasRichPresenceScope(), true);
  assert.equal(authorizeCalls.length, 3);
  assert.equal(authenticateCalls.length, 2);
  assert.equal(sdkReauths, initialReauths, 'same bearer needs no second socket hello');
  assert.deepEqual(requests.at(-1), { url: '/api/watch/activity-renew', authorization: 'Bearer jwt-3' });
  assert.ok(mounted.view.identityExpiresAt > originalExpiry);
  mounted.view.identityRenewAt = 0;
  renewResponse = 401;
  await assert.rejects(mounted.api.renewIdentity(), /Fixture refusal/);
  assert.equal(mounted.view.identityRenewAt, Infinity);
  const terminal = requests.length;
  await mounted.api.renewIdentity();
  assert.equal(requests.length, terminal, 'do not loop after a definitive refusal');
});
