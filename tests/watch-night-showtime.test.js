'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { ChannelType, Events, GuildScheduledEventStatus } = require('discord.js');
const { createApp } = require('../server/app');
const { controlClient } = require('./helpers/control-client');

const certFile = path.join(__dirname, '../certs/server-cert.pem');
const tls = { skip: !fs.existsSync(certFile) };

function makeDiscordHarness() {
  const client = new EventEmitter();
  let seq = 100;
  const state = {
    client,
    offline: false,
    guilds: new Map(),
    channels: new Map(),
    calls: [],
    membersByGuild: new Map(),
    verifiedLocations: new Map(),
    failNextEdit: new Map(),
  };

  function addGuild(id, name) {
    const channels = new Map();
    const remotes = new Map();
    const messages = new Map();
    const guild = {
      id,
      name,
      available: true,
      members: {
        me: { permissions: { has: () => true } },
        fetchMe: async () => guild.members.me,
      },
      channels: {
        cache: channels,
        fetch: async chId => (chId ? channels.get(chId) : channels),
      },
      scheduledEvents: {
        async fetch(options = {}) {
          if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
          if (options.guildScheduledEvent) {
            const ev = remotes.get(options.guildScheduledEvent);
            if (!ev) throw Object.assign(new Error('Unknown event'), { code: 10070, status: 404 });
            return ev;
          }
          return new Map(remotes);
        },
        async create(payload) {
          state.calls.push({ guildId: id, method: 'event-create', payload: structuredClone(payload) });
          if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
          const evId = 'ev-' + ++seq;
          const ev = {
            id: evId,
            guildId: id,
            name: payload.name,
            description: payload.description || '',
            scheduledStartTimestamp: Date.parse(payload.scheduledStartTime),
            scheduledEndTimestamp: Date.parse(payload.scheduledEndTime),
            entityMetadata: payload.entityMetadata ? structuredClone(payload.entityMetadata) : null,
            channelId: payload.channel || null,
            entityType: payload.entityType,
            status: GuildScheduledEventStatus.Scheduled,
            userCount: 0,
            creatorId: client.user.id,
          };
          remotes.set(evId, ev);
          return { ...ev };
        },
        async edit(evId, payload) {
          state.calls.push({ guildId: id, method: 'event-edit', evId, payload: structuredClone(payload) });
          if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
          const fail = state.failNextEdit.get(evId) || state.failNextEdit.get(id);
          if (fail) {
            state.failNextEdit.delete(evId);
            state.failNextEdit.delete(id);
            throw fail;
          }
          const ev = remotes.get(evId);
          if (!ev) throw Object.assign(new Error('Unknown event'), { code: 10070, status: 404 });
          for (const [k, v] of Object.entries(payload)) {
            if (k === 'scheduledStartTime') ev.scheduledStartTimestamp = Date.parse(v);
            else if (k === 'scheduledEndTime') ev.scheduledEndTimestamp = Date.parse(v);
            else if (k === 'channel') ev.channelId = v || null;
            else ev[k] = structuredClone(v);
          }
          return { ...ev };
        },
      },
    };
    state.guilds.set(id, { guild, channels, remotes, messages });
    client.guilds.cache.set(id, guild);
    state.membersByGuild.set(id, new Set());
    return guild;
  }

  function addChannel(guildId, chId, name, type) {
    const g = state.guilds.get(guildId);
    const messages = g.messages;
    const ch = {
      id: chId,
      guildId,
      name,
      type,
      permissionsFor: () => ({ has: () => true }),
      async send(payload) {
        state.calls.push({ guildId, chId, method: 'send', payload: structuredClone(payload) });
        if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
        const mId = 'msg-' + ++seq;
        const msg = { ...structuredClone(payload), id: mId, channelId: chId, author: { id: client.user.id } };
        messages.set(mId, msg);
        return msg;
      },
      messages: {
        async fetch() {
          return messages;
        },
        async edit(mId, payload) {
          const msg = messages.get(mId);
          if (!msg) throw Object.assign(new Error('Unknown message'), { code: 10008, status: 404 });
          Object.assign(msg, structuredClone(payload));
          return msg;
        },
        async delete(mId) {
          messages.delete(mId);
        },
      },
    };
    g.channels.set(chId, ch);
    state.channels.set(chId, ch);
    return ch;
  }

  client.user = { id: 'fixture-bot' };
  client.isReady = () => !state.offline;
  client.guilds = { cache: new Map(), fetch: async id => state.guilds.get(id)?.guild };
  client.channels = { cache: state.channels, fetch: async id => state.channels.get(id) };

  return { ...state, addGuild, addChannel };
}

async function createShowtimeFixture(t, { settings = {}, mockDiscord = makeDiscordHarness() } = {}) {
  const cert = fs.readFileSync(certFile);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-wn-showtime-'));
  const subjects = { owner: '100000000000000001', host: '100000000000000002', guest: '100000000000000003' };
  const config = {
    cert,
    key: fs.readFileSync(path.join(__dirname, '../certs/server-key.pem')),
    publicUrl: 'https://localhost',
    ownerId: subjects.owner,
    clientId: '100000000000000777',
    clientSecret: 'fixture-client-secret',
    guildId: '100000000000000010',
    channels: ['fixture'],
    demo: true,
    unifiedAccounts: true,
    demoSubjects: subjects,
    accountFile: path.join(directory, 'accounts.sqlite'),
    credentialKeyFile: path.join(directory, 'original.key'),
    ...settings,
  };
  let activityPersona = { id: subjects.host, guildId: '', channelId: '' };
  const oauthFetch = async input => {
    const u = String(input);
    if (u.includes('/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    if (u.includes('/users/@me'))
      return new Response(JSON.stringify({ id: activityPersona.id, username: 'User', global_name: 'User' }), {
        status: 200,
      });
    if (u.includes('/activity-instances/'))
      return new Response(
        JSON.stringify({
          application_id: config.clientId,
          instance_id: 'inst-1',
          users: [activityPersona.id],
          location: { kind: 'gc', guild_id: activityPersona.guildId, channel_id: activityPersona.channelId },
        }),
        { status: 200 },
      );
    return new Response('{}', { status: 404 });
  };
  let app;
  async function start() {
    app = createApp(config, { oauthFetch });
    app.access.connect({
      isMember: () => true,
      refresh: async () => true,
      checkGuildMember: async (guildId, subject) => mockDiscord.membersByGuild.get(guildId)?.has(subject) ?? false,
      activityVoice: async (subject, guildId, channelId) => {
        const verified = mockDiscord.verifiedLocations.get(subject);
        return !!verified && verified.guildId === guildId && verified.channelId === channelId;
      },
      activityLocation: (subject, guildId, channelId) => {
        const verified = mockDiscord.verifiedLocations.get(subject);
        return !!verified && verified.guildId === guildId && verified.channelId === channelId;
      },
      voiceChannel: () => undefined,
      validVoiceChannel: () => false,
      hasRole: () => false,
      options: () => ({ available: true }),
    });
    app.hub.discord.client = mockDiscord.client;
    clearInterval(app.watch.roomState.timer);
    clearInterval(app.watch.events.timer);
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    config.publicUrl = 'https://localhost:' + app.server.address().port;
    app.watch.events.config.publicUrl = config.publicUrl;
    app.watch.publications.config.publicUrl = config.publicUrl;
  }
  await start();
  const controls = controlClient(t, config, cert);
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function login(persona, extraHeaders = {}) {
    const identity = await new Promise((resolve, reject) => {
      const req = https.request(
        config.publicUrl + '/api/watch/demo-login',
        {
          method: 'POST',
          ca: cert,
          headers: { Origin: config.publicUrl, 'Content-Type': 'application/json', ...extraHeaders },
        },
        res => {
          let raw = '';
          res.on('data', b => (raw += b));
          res.on('end', () => resolve(JSON.parse(raw)));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ persona }));
    });
    return {
      identity,
      call: (route, data) => controls.request(route, data, { Authorization: 'Bearer ' + identity.token }),
    };
  }
  async function activityLogin(subject, guildId, channelId) {
    activityPersona = { id: subject, guildId, channelId };
    mockDiscord.verifiedLocations.set(subject, { guildId, channelId });
    const origin = `https://${config.clientId}.discordsays.com`;
    const identity = await new Promise((resolve, reject) => {
      const req = https.request(
        config.publicUrl + '/api/watch/activity-login',
        { method: 'POST', ca: cert, headers: { Origin: origin, 'Content-Type': 'application/json' } },
        res => {
          let raw = '';
          res.on('data', b => (raw += b));
          res.on('end', () => resolve(JSON.parse(raw)));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ code: 'fixture', instanceId: 'inst-1' }));
    });
    return {
      identity,
      call: (route, data) =>
        controls.request(route, data, { Origin: origin, Authorization: 'Bearer ' + identity.token }),
    };
  }

  return {
    get app() {
      return app;
    },
    config,
    subjects,
    discord: mockDiscord,
    login,
    activityLogin,
    async restart() {
      await app.close();
      await start();
    },
  };
}

function windowTimes(minutesFromNow, durationMinutes = 120) {
  const start = new Date(Date.now() + minutesFromNow * 60000).toISOString().slice(0, 16);
  return { startLocal: start, durationMinutes, timeZone: 'UTC' };
}

test(
  'showtime enforces 60m window, explicit multi-night selection on reopen and open-room start, auto-publishes cards, and scopes close completion to the selected night',
  tls,
  async t => {
    const GUILD_A = '100000000000000010';
    const TEXT_A = '200000000000000011';
    const VOICE_A = '300000000000000011';
    const discord = makeDiscordHarness();
    discord.addGuild(GUILD_A, 'Alpha Guild');
    discord.addChannel(GUILD_A, TEXT_A, 'showtime-cards', ChannelType.GuildText);
    discord.addChannel(GUILD_A, VOICE_A, 'Stage Room', ChannelType.GuildVoice);

    const f = await createShowtimeFixture(t, {
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordGuildDefaults: {
          [GUILD_A]: { textChannels: [TEXT_A], voiceChannels: [VOICE_A], externalEvents: true },
        },
      },
    });
    discord.membersByGuild.get(GUILD_A).add(f.subjects.host);
    const host = await f.login('host');

    // Night 1 is within the 60m showtime window (starts in 25m); Night 2 is too early (starts in 4h).
    const firstRes = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      title: 'Tonight Feature',
      description: '',
      ...windowTimes(25),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_A },
      cardTarget: { guildId: GUILD_A, channelId: TEXT_A, autoPublish: true },
    });
    assert.equal(firstRes.body.status, 'applied');
    const roomId = firstRes.body.roomId;

    const secondRes = await host.call('/api/watch/events', {
      room: roomId,
      requestId: randomUUID(),
      title: 'Later Double',
      description: '',
      ...windowTimes(240),
      discord: { kind: 'external', guildId: GUILD_A },
    });
    assert.equal(secondRes.body.status, 'applied');

    const lobbyEvents = (await host.call('/api/watch/events')).body.events;
    const night1 = lobbyEvents.find(e => e.title === 'Tonight Feature');
    const night2 = lobbyEvents.find(e => e.title === 'Later Double');
    assert.equal(night1.qualifiesShowtime, true);
    assert.equal(night2.qualifiesShowtime, false);

    // 1. Out-of-window explicit reopen is refused cleanly.
    const tooEarlyReopen = await host.call('/api/watch/rooms/' + roomId + '/reopen', {
      eventKey: night2.key,
      eventVersion: night2.eventVersion,
    });
    assert.notEqual(tooEarlyReopen.status, 200);
    assert.equal(f.app.watch.rooms.has(roomId), false);

    // 2. Plain reopen (without eventKey) opens the room unassociated, showing qualifyingNights to managers.
    const plainOpen = await host.call('/api/watch/rooms/' + roomId + '/reopen', {});
    assert.equal(plainOpen.status, 200);
    const viewerId = randomUUID();
    const joinedPlain = await host.call('/api/watch/rooms/' + roomId + '?viewer=' + viewerId);
    assert.equal(joinedPlain.status, 200);
    assert.equal(joinedPlain.body.night, null);
    assert.equal(joinedPlain.body.qualifyingNights.length, 1);
    assert.equal(joinedPlain.body.qualifyingNights[0].key, night1.key);

    // 3. Stale eventVersion is rejected when starting a qualifying night in an open room.
    const staleStart = await host.call('/api/watch/rooms/' + roomId + '/events', {
      action: 'room.event.start',
      eventKey: night1.key,
      eventVersion: '0'.repeat(64),
    });
    assert.notEqual(staleStart.body.status, 'applied');

    // 4. Valid explicit start attaches Night 1, activates Discord Voice event, and auto-publishes the live card!
    const validStart = await host.call('/api/watch/rooms/' + roomId + '/events', {
      action: 'room.event.start',
      eventKey: night1.key,
      eventVersion: night1.eventVersion,
    });
    assert.equal(validStart.body.status, 'applied', JSON.stringify(validStart.body));
    await new Promise(resolve => setTimeout(resolve, 40));
    const afterStartView = await host.call('/api/watch/rooms/' + roomId + '?viewer=' + viewerId);
    assert.equal(afterStartView.body.night.key, night1.key);
    assert.equal(afterStartView.body.night.state, 'active');
    const ev1Remote = [...discord.guilds.get(GUILD_A).remotes.values()].find(r => r.name === 'Tonight Feature');
    assert.equal(ev1Remote.status, GuildScheduledEventStatus.Active, 'Discord event transitioned to Active');
    assert.equal(discord.guilds.get(GUILD_A).messages.size, 1, 'showtime card auto-published');

    // 5. Closing WITHOUT completeEvent closes the room without completing Night 1 or Night 2.
    const roomEpoch = afterStartView.body.epoch;
    const closeWithoutComplete = await host.call('/api/watch/rooms/' + roomId + '/close', { epoch: roomEpoch });
    assert.equal(closeWithoutComplete.status, 200);
    assert.equal(f.app.watch.events.get(night1.key).state, 'active');
    assert.equal(f.app.watch.events.get(night2.key).state, 'scheduled');

    // 6. Reopen for Night 1 with fresh eventVersion and close WITH scoped completeEvent.
    const n1Fresh = (await host.call('/api/watch/events')).body.events.find(e => e.key === night1.key);
    const reopenWithN1 = await host.call('/api/watch/rooms/' + roomId + '/reopen', {
      eventKey: n1Fresh.key,
      eventVersion: n1Fresh.eventVersion,
    });
    assert.equal(reopenWithN1.status, 200);
    const v2 = randomUUID();
    const joinedActive = await host.call('/api/watch/rooms/' + roomId + '?viewer=' + v2);
    // Stale eventVersion on close is rejected without closing room.
    const staleClose = await host.call('/api/watch/rooms/' + roomId + '/close', {
      epoch: joinedActive.body.epoch,
      completeEvent: true,
      eventKey: n1Fresh.key,
      eventVersion: '1'.repeat(64),
    });
    assert.equal(staleClose.status, 409);
    assert.equal(Boolean(f.app.watch.rooms.get(roomId).closed), false);

    const n1Current = (await host.call('/api/watch/rooms/' + roomId + '?viewer=' + v2)).body.night;
    const scopedClose = await host.call('/api/watch/rooms/' + roomId + '/close', {
      epoch: joinedActive.body.epoch,
      completeEvent: true,
      eventKey: n1Current.key,
      eventVersion: n1Current.eventVersion,
    });
    assert.equal(scopedClose.status, 200);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(f.app.watch.events.get(night1.key).state, 'completed');
    assert.equal(ev1Remote.status, GuildScheduledEventStatus.Completed, 'Night 1 Discord event marked Completed');
    assert.equal(f.app.watch.events.get(night2.key).state, 'scheduled', 'unrelated future Night 2 untouched');
    const cardMsgs = [...discord.guilds.get(GUILD_A).messages.values()];
    assert.equal(cardMsgs.length, 1);
    assert.equal(cardMsgs[0].embeds[0].description, 'This room is closed.');
  },
);

test('Voice auto-completion and Discord outages never interrupt local playback or room controls', tls, async t => {
  const GUILD_A = '100000000000000010';
  const TEXT_A = '200000000000000011';
  const VOICE_A = '300000000000000011';
  const discord = makeDiscordHarness();
  discord.addGuild(GUILD_A, 'Alpha Guild');
  discord.addChannel(GUILD_A, TEXT_A, 'cards', ChannelType.GuildText);
  discord.addChannel(GUILD_A, VOICE_A, 'Voice Cinema', ChannelType.GuildVoice);

  const f = await createShowtimeFixture(t, {
    mockDiscord: discord,
    settings: {
      events: { schedulers: 'members' },
      discordGuildDefaults: {
        [GUILD_A]: { textChannels: [TEXT_A], voiceChannels: [VOICE_A], externalEvents: true },
      },
    },
  });
  discord.membersByGuild.get(GUILD_A).add(f.subjects.host);
  const host = await f.login('host');

  const res = await host.call('/api/watch/events', {
    room: 'new',
    requestId: randomUUID(),
    title: 'Voice Showtime',
    description: '',
    ...windowTimes(10),
    discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_A },
    cardTarget: { guildId: GUILD_A, channelId: TEXT_A, autoPublish: true },
  });
  const roomId = res.body.roomId;
  const ev = (await host.call('/api/watch/events')).body.events[0];

  // Take Discord completely offline BEFORE reopening with showtime + auto-publish card.
  discord.offline = true;
  const reopen = await host.call('/api/watch/rooms/' + roomId + '/reopen', {
    eventKey: ev.key,
    eventVersion: ev.eventVersion,
  });
  assert.equal(reopen.status, 200, 'room opens locally despite Discord outage');
  const vid = randomUUID();
  const state1 = await host.call('/api/watch/rooms/' + roomId + '?viewer=' + vid);
  assert.equal(state1.status, 200);
  assert.equal(state1.body.night.key, ev.key);

  // Simulate Discord recovering then Discord auto-completing the Voice event after voice departure.
  discord.offline = false;
  await f.app.watch.events.reconcile({ full: true });
  const remoteVoice = [...discord.guilds.get(GUILD_A).remotes.values()][0];
  remoteVoice.status = GuildScheduledEventStatus.Completed;
  discord.client.emit(Events.GuildScheduledEventUpdate, remoteVoice, remoteVoice);
  await new Promise(resolve => setTimeout(resolve, 40));

  // Room MUST still be open and playback unblocked; night strip reflects ended Discord status independently.
  const liveRoom = f.app.watch.rooms.get(roomId);
  assert.equal(Boolean(liveRoom.closed), false, 'local room stays open when Voice event auto-completes');
  const state2 = await host.call('/api/watch/rooms/' + roomId + '?viewer=' + vid);
  assert.equal(state2.body.night.key, ev.key);
  assert.equal(state2.body.night.discord.ended, true);
});

test(
  'activity.resolve follows server-verified voice location precedence, respects room privacy, and returns choose/lobby cleanly',
  tls,
  async t => {
    const GUILD_A = '100000000000000010';
    const VOICE_A = '300000000000000011';
    const VOICE_B = '300000000000000012';
    const discord = makeDiscordHarness();
    discord.addGuild(GUILD_A, 'Alpha Guild');
    discord.addChannel(GUILD_A, VOICE_A, 'Lounge A', ChannelType.GuildVoice);
    discord.addChannel(GUILD_A, VOICE_B, 'Lounge B', ChannelType.GuildVoice);

    const f = await createShowtimeFixture(t, {
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordGuildDefaults: {
          [GUILD_A]: { voiceChannels: [VOICE_A, VOICE_B], externalEvents: true },
        },
      },
    });
    discord.membersByGuild.get(GUILD_A).add(f.subjects.host);
    const host = await f.login('host');

    // Create two qualifying rooms bound to VOICE_A: one private, one public.
    const privRes = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      title: 'Private Night',
      description: '',
      visibility: 'private',
      ...windowTimes(15),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_A },
    });
    const pubRes = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      title: 'Public Night',
      description: '',
      visibility: 'public',
      ...windowTimes(20),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_A },
    });
    const privRoom = privRes.body.roomId;
    const pubRoom = pubRes.body.roomId;

    // 1. Without verified voice location, resolves to lobby (no spoofable client parameters accepted).
    const noVoice = await host.call('/api/watch/activity/resolve');
    assert.equal(noVoice.status, 200);
    assert.equal(noVoice.body.action, 'lobby');

    // Spoofing location params returns 400.
    const spoofed = await host.call('/api/watch/activity/resolve', { guildId: GUILD_A, channelId: VOICE_A });
    assert.equal(spoofed.status, 400);

    // 2. Set verified location via Activity login for guest -> sees ONLY Public Night (never Private Night!).
    const guestActivity = await f.activityLogin(f.subjects.guest, GUILD_A, VOICE_A);
    const guestResolve = await guestActivity.call('/api/watch/activity/resolve');
    assert.equal(guestResolve.body.action, 'lounge');
    assert.equal(guestResolve.body.roomId, pubRoom);

    // 3. Host can see both closed qualifying rooms -> resolves to 'choose' with both choices.
    const hostActivity = await f.activityLogin(f.subjects.host, GUILD_A, VOICE_A);
    const bothClosed = await hostActivity.call('/api/watch/activity/resolve');
    assert.equal(bothClosed.body.action, 'choose');
    assert.equal(bothClosed.body.choices.length, 2);

    // 4. Open Public Night with its showtime -> live-associated room takes precedence and returns 'join'!
    const pubEv = (await host.call('/api/watch/events')).body.events.find(e => e.roomId === pubRoom);
    await host.call('/api/watch/rooms/' + pubRoom + '/reopen', {
      eventKey: pubEv.key,
      eventVersion: pubEv.eventVersion,
    });
    const livePriority = await hostActivity.call('/api/watch/activity/resolve');
    assert.equal(livePriority.body.action, 'join');
    assert.equal(livePriority.body.roomId, pubRoom);
    assert.equal(livePriority.body.eventKey, pubEv.key);

    // Keep test quiet about unused variables
    assert.ok(privRoom);
  },
);
