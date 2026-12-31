'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { ChannelType, Events, GuildScheduledEventEntityType, GuildScheduledEventStatus } = require('discord.js');
const { createApp } = require('../server/app');
const { controlClient } = require('./helpers/control-client');
const { stripManagedFooter } = require('../server/discord-events');
const { version, lineupVersion } = require('../server/room-events');

const certFile = path.join(__dirname, '../certs/server-cert.pem');
const tls = { skip: !fs.existsSync(certFile) };

function makeMultiGuildDiscord() {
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
    failNextCreate: new Map(),
    failNextEdit: new Map(),
    failNextSend: new Map(),
    loseNextCreate: new Map(),
    rateLimitNextEdit: new Map(),
    invites: new Map(),
  };

  function addGuild(id, name, { canManageEvents = true } = {}) {
    const channels = new Map();
    const remotes = new Map();
    const messages = new Map();
    const guild = {
      id,
      name,
      available: true,
      members: {
        me: { permissions: { has: () => canManageEvents } },
        fetchMe: async () => ({ permissions: { has: () => canManageEvents } }),
      },
      channels: {
        cache: channels,
        fetch: async chId => {
          if (chId) {
            const ch = channels.get(chId);
            if (!ch) throw Object.assign(new Error('Unknown channel'), { code: 10003, status: 404 });
            return ch;
          }
          return channels;
        },
      },
      scheduledEvents: {
        async fetch(options = {}) {
          if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
          if (options.guildScheduledEvent) {
            const found = remotes.get(options.guildScheduledEvent);
            if (!found) throw Object.assign(new Error('Unknown event'), { code: 10070, status: 404 });
            return found;
          }
          return new Map(remotes);
        },
        async create(payload) {
          state.calls.push({ guildId: id, method: 'event-create', payload: structuredClone(payload) });
          if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
          const failErr = state.failNextCreate.get(id);
          if (failErr) {
            state.failNextCreate.delete(id);
            throw failErr;
          }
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
            image: payload.image || null,
            creatorId: client.user.id,
          };
          remotes.set(evId, ev);
          if (state.loseNextCreate.get(id)) {
            state.loseNextCreate.delete(id);
            throw new TypeError('Fixture lost HTTP response after create');
          }
          return { ...ev };
        },
        async edit(evId, payload) {
          state.calls.push({ guildId: id, method: 'event-edit', evId, payload: structuredClone(payload) });
          if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
          const rl = state.rateLimitNextEdit.get(id);
          if (rl) {
            state.rateLimitNextEdit.delete(id);
            throw Object.assign(new Error('Rate limited'), { name: 'RateLimitError', status: 429, retryAfter: rl });
          }
          const failErr = state.failNextEdit.get(evId) || state.failNextEdit.get(id);
          if (failErr) {
            state.failNextEdit.delete(evId);
            state.failNextEdit.delete(id);
            throw failErr;
          }
          const existing = remotes.get(evId);
          if (!existing) throw Object.assign(new Error('Unknown event'), { code: 10070, status: 404 });
          for (const [k, v] of Object.entries(payload)) {
            if (k === 'scheduledStartTime') existing.scheduledStartTimestamp = Date.parse(v);
            else if (k === 'scheduledEndTime') existing.scheduledEndTimestamp = Date.parse(v);
            else if (k === 'channel') existing.channelId = v || null;
            else existing[k] = structuredClone(v);
          }
          return { ...existing };
        },
      },
    };
    state.guilds.set(id, { guild, channels, remotes, messages });
    client.guilds.cache.set(id, guild);
    state.membersByGuild.set(id, new Set());
    return guild;
  }

  function addChannel(guildId, chId, name, type, { permitted = true } = {}) {
    const g = state.guilds.get(guildId);
    const messages = g.messages;
    const ch = {
      id: chId,
      guildId,
      name,
      type,
      permitted,
      permissionsFor: () => ({ has: () => ch.permitted }),
      async createInvite(options) {
        state.calls.push({ guildId, chId, method: 'invite-create', options: structuredClone(options) });
        if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
        const code = 'inv' + ++seq;
        state.invites.set(code, { code, channelId: chId, ...structuredClone(options) });
        return { code };
      },
      async send(payload) {
        state.calls.push({ guildId, chId, method: 'send', payload: structuredClone(payload) });
        if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
        const failErr = state.failNextSend.get(chId) || state.failNextSend.get(guildId);
        if (failErr) {
          state.failNextSend.delete(chId);
          state.failNextSend.delete(guildId);
          throw failErr;
        }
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
          state.calls.push({ guildId, chId, method: 'msg-edit', mId, payload: structuredClone(payload) });
          const msg = messages.get(mId);
          if (!msg || msg.channelId !== chId)
            throw Object.assign(new Error('Unknown message'), { code: 10008, status: 404 });
          Object.assign(msg, structuredClone(payload));
          return msg;
        },
        async delete(mId) {
          state.calls.push({ guildId, chId, method: 'msg-delete', mId });
          if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
          const msg = messages.get(mId);
          if (!msg || msg.channelId !== chId)
            throw Object.assign(new Error('Unknown message'), { code: 10008, status: 404 });
          messages.delete(mId);
        },
      },
    };
    g.channels.set(chId, ch);
    state.channels.set(chId, ch);
    return ch;
  }

  client.user = { id: 'fixture-bot' };
  client.fetchInvite = async code => {
    if (!state.invites.has(code)) throw Object.assign(new Error('Unknown Invite'), { code: 10006, status: 404 });
    return state.invites.get(code);
  };
  client.isReady = () => !state.offline;
  client.guilds = {
    cache: new Map(),
    fetch: async id => {
      const g = state.guilds.get(id)?.guild;
      if (!g) throw Object.assign(new Error('Unknown guild'), { status: 404 });
      return g;
    },
  };
  client.channels = {
    cache: state.channels,
    fetch: async id => {
      if (state.offline) throw Object.assign(new Error('Discord offline'), { status: 503 });
      const ch = state.channels.get(id);
      if (!ch) throw Object.assign(new Error('Unknown channel'), { code: 10003, status: 404 });
      return ch;
    },
  };

  return {
    ...state,
    addGuild,
    addChannel,
    setMember(guildId, subject, present = true) {
      if (!state.membersByGuild.has(guildId)) state.membersByGuild.set(guildId, new Set());
      if (present) state.membersByGuild.get(guildId).add(subject);
      else state.membersByGuild.get(guildId).delete(subject);
    },
  };
}

async function createMultiFixture(t, { disk = false, settings = {}, mockDiscord = makeMultiGuildDiscord() } = {}) {
  const cert = fs.readFileSync(certFile);
  const directory = disk ? fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-wn-discord-')) : undefined;
  const subjects = {
    owner: '100000000000000001',
    host: '100000000000000002',
    guest: '100000000000000003',
  };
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
    ...settings,
    ...(disk
      ? {
          accountFile: path.join(directory, 'accounts.sqlite'),
          credentialKeyFile: path.join(directory, 'original.key'),
        }
      : {}),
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
      checkGuildMember: async (guildId, discordId) => mockDiscord.membersByGuild.get(guildId)?.has(discordId) ?? false,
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
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });

  async function login(persona) {
    const identity = await new Promise((resolve, reject) => {
      const req = https.request(
        config.publicUrl + '/api/watch/demo-login',
        { method: 'POST', ca: cert, headers: { Origin: config.publicUrl, 'Content-Type': 'application/json' } },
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
    cert,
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

function futureNight(hoursAhead = 48, extra = {}) {
  const start = new Date(Date.now() + hoursAhead * 3600000).toISOString().slice(0, 16);
  return {
    title: 'Multi-Guild Night',
    description: 'Doors open',
    startLocal: start,
    durationMinutes: 120,
    timeZone: 'UTC',
    ...extra,
  };
}

test(
  'two fixture guilds enforce allowlists, refuse bot-writable unapproved, Stage, and excluded guilds, and say why none are offered',
  tls,
  async t => {
    const GUILD_A = '100000000000000010';
    const GUILD_B = '100000000000000020';
    const TEXT_APPROVED = '200000000000000011';
    const TEXT_UNAPPROVED = '200000000000000012';
    const VOICE_APPROVED = '300000000000000011';
    const VOICE_UNAPPROVED = '300000000000000012';
    const STAGE_CHANNEL = '400000000000000011';
    const TEXT_EXCLUDED = '200000000000000021';
    const VOICE_EXCLUDED = '300000000000000021';

    const discord = makeMultiGuildDiscord();
    discord.addGuild(GUILD_A, 'Alpha Guild');
    discord.addGuild(GUILD_B, 'Excluded Guild');
    discord.addChannel(GUILD_A, TEXT_APPROVED, 'watch-cards', ChannelType.GuildText);
    discord.addChannel(GUILD_A, TEXT_UNAPPROVED, 'bot-writable-unapproved', ChannelType.GuildText);
    discord.addChannel(GUILD_A, VOICE_APPROVED, 'Theater Voice', ChannelType.GuildVoice);
    discord.addChannel(GUILD_A, VOICE_UNAPPROVED, 'Unapproved Voice', ChannelType.GuildVoice);
    discord.addChannel(GUILD_A, STAGE_CHANNEL, 'Stage Auditorium', ChannelType.GuildStageVoice);
    discord.addChannel(GUILD_B, TEXT_EXCLUDED, 'excluded-text', ChannelType.GuildText);
    discord.addChannel(GUILD_B, VOICE_EXCLUDED, 'excluded-voice', ChannelType.GuildVoice);

    const f = await createMultiFixture(t, {
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordExcludedGuildIds: [GUILD_B],
        discordGuildDefaults: {
          [GUILD_A]: {
            externalEvents: true,
            textChannels: [TEXT_APPROVED],
            voiceChannels: [VOICE_APPROVED, STAGE_CHANNEL], // Stage must still be refused by channel type check
            defaultTextChannel: TEXT_APPROVED,
            defaultVoiceChannel: VOICE_APPROVED,
          },
          [GUILD_B]: {
            externalEvents: true,
            textChannels: [TEXT_EXCLUDED],
            voiceChannels: [VOICE_EXCLUDED],
          },
        },
      },
    });
    discord.setMember(GUILD_A, f.subjects.host, true);
    discord.setMember(GUILD_B, f.subjects.host, true);
    const host = await f.login('host');

    const targetsRes = await host.call('/api/watch/discord/targets');
    assert.equal(targetsRes.status, 200);
    assert.deepEqual(
      targetsRes.body.external.map(x => x.guildId),
      [GUILD_A],
    );
    assert.deepEqual(
      targetsRes.body.voice.map(v => v.channelId),
      [VOICE_APPROVED],
      'Stage channels are excluded from targets',
    );
    assert.deepEqual(
      targetsRes.body.text.map(c => c.channelId),
      [TEXT_APPROVED],
    );

    // 1. Unapproved bot-writable voice channel is refused.
    const unapprovedVoice = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_UNAPPROVED },
    });
    assert.equal(unapprovedVoice.body.status, 'forbidden');

    // 2. Stage channel is refused even if listed.
    const stageRes = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: STAGE_CHANNEL },
    });
    assert.equal(stageRes.body.status, 'forbidden');

    // 3. Excluded guild always wins over guild_defaults.
    const excludedRes = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(),
      discord: { kind: 'external', guildId: GUILD_B },
    });
    assert.equal(excludedRes.body.status, 'forbidden');

    // 4. Approved voice destination succeeds.
    const okVoice = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_APPROVED },
    });
    assert.equal(okVoice.body.status, 'applied', JSON.stringify(okVoice.body));
    const roomId = okVoice.body.roomId;
    const remoteEvents = [...discord.guilds.get(GUILD_A).remotes.values()];
    assert.equal(remoteEvents.length, 1);
    assert.equal(remoteEvents[0].entityType, GuildScheduledEventEntityType.Voice);
    assert.equal(remoteEvents[0].channelId, VOICE_APPROVED);
    // Links come first on one masked-link line (keeping ?n= inside the markdown URL so it
    // never wraps): the channel's Activity invite and the room's own link.
    const [linksLine] = remoteEvents[0].description.split('\n');
    const invites = discord.calls.filter(call => call.method === 'invite-create');
    assert.equal(invites.length, 1);
    assert.equal(invites[0].chId, VOICE_APPROVED);
    assert.equal(invites[0].options.temporary, true);
    assert.equal(invites[0].options.maxAge, 0);
    assert.equal(invites[0].options.targetApplication, f.config.clientId);
    const [code] = [...discord.invites.keys()];
    assert.ok(
      linksLine.startsWith(
        '[Watch in Discord](https://discord.gg/' + code + ') · [Watch in browser](' + f.config.publicUrl + '/join/',
      ),
      linksLine,
    );
    assert.match(linksLine, /\?n=[A-Za-z0-9_-]{8}\)$/);
    const listed = await host.call('/api/watch/events');
    const voiceEvent = listed.body.events.find(ev => ev.roomId === roomId);
    assert.equal(voiceEvent?.discord?.channelName, 'Theater Voice');
    // Another night in the same channel reuses that invite.
    const second = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(72),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_APPROVED },
    });
    assert.equal(second.body.status, 'applied', JSON.stringify(second.body));
    assert.equal(discord.calls.filter(call => call.method === 'invite-create').length, 1);
    // Overlapping nights cannot share one voice channel: its invite cannot say which room.
    const clash = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(49, { title: 'Overlap Night' }),
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_APPROVED },
    });
    assert.notEqual(clash.body.status, 'applied');
    assert.match(clash.body.message, /“Multi-Guild Night” already uses that voice channel/);
    // A server manager revokes it: the next full pass makes a new one and rewrites the event.
    discord.invites.delete(code);
    await f.app.watch.events.reconcile({ full: true });
    await f.app.watch.events.reconcile();
    const [renewed] = [...discord.invites.keys()];
    assert.notEqual(renewed, code);
    assert.ok(
      [...discord.guilds.get(GUILD_A).remotes.values()].every(remote =>
        remote.description.startsWith('[Watch in Discord](https://discord.gg/' + renewed + ')'),
      ),
    );

    // 5. Open room and test text channel approval: unapproved bot-writable channel is refused, approved succeeds.
    const liveRoom = (await host.call('/api/watch/rooms/' + roomId + '/reopen', {})).body.id;
    const joined = await host.call('/api/watch/rooms/' + liveRoom + '?viewer=' + randomUUID());
    assert.equal(joined.status, 200);
    const badCard = await host.call('/api/watch/rooms/' + liveRoom + '/share', {
      action: 'room.publish',
      guildId: GUILD_A,
      channelId: TEXT_UNAPPROVED,
    });
    assert.notEqual(badCard.body.status, 'applied');
    assert.equal(discord.guilds.get(GUILD_A).messages.size, 0);
    const okCard = await host.call('/api/watch/rooms/' + liveRoom + '/share', {
      action: 'room.publish',
      guildId: GUILD_A,
      channelId: TEXT_APPROVED,
    });
    assert.equal(okCard.body.status, 'applied', JSON.stringify(okCard.body));
    assert.equal(discord.guilds.get(GUILD_A).messages.size, 1);

    // 6. Empty destinations say why: a member of no allowed server, or nothing set up at all.
    const outsider = await f.login('guest');
    const outsiderTargets = (await outsider.call('/api/watch/discord/targets')).body;
    assert.equal(outsiderTargets.reason, 'not-member', JSON.stringify(outsiderTargets));
    assert.equal(outsiderTargets.privileged, false);
    const bare = await createMultiFixture(t, { mockDiscord: discord, settings: { events: { schedulers: 'members' } } });
    const bareTargets = (await (await bare.login('host')).call('/api/watch/discord/targets')).body;
    assert.equal(bareTargets.reason, 'unconfigured', JSON.stringify(bareTargets));
    assert.deepEqual([bareTargets.external, bareTargets.voice], [[], []]);
  },
);

test(
  'short /j/ redirect enforces case-insensitive lowercase invite redirect and >100 char External URL refusal, while artwork respects grant loss & Mystery',
  tls,
  async t => {
    const GUILD_A = '100000000000000010';
    const discord = makeMultiGuildDiscord();
    discord.addGuild(GUILD_A, 'Alpha');
    const f = await createMultiFixture(t, {
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordGuildDefaults: { [GUILD_A]: { externalEvents: true } },
      },
    });
    discord.setMember(GUILD_A, f.subjects.host, true);
    const host = await f.login('host');

    const created = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(),
      discord: { kind: 'external', guildId: GUILD_A },
    });
    assert.equal(created.body.status, 'applied', JSON.stringify(created.body));
    const record = f.app.watch.roomState.store.get(created.body.roomId);

    // A cover chosen in the scheduler: uploaded first, then named by Save; Discord gets
    // it, the night shows it, and choosing the lineup again goes back to automatic art.
    const upload = (identity, bytes, type = 'image/png') =>
      new Promise((resolve, reject) => {
        const req = https.request(
          f.config.publicUrl + '/api/watch/events/covers',
          {
            method: 'POST',
            ca: f.cert,
            headers: { Origin: f.config.publicUrl, Authorization: 'Bearer ' + identity.token, 'Content-Type': type },
          },
          res => {
            let raw = '';
            res.on('data', b => (raw += b));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
          },
        );
        req.on('error', reject);
        req.end(bytes);
      });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('cover')]);
    assert.equal((await upload(host.identity, Buffer.from('not an image'))).status, 415);
    const staged = await upload(host.identity, png);
    assert.equal(staged.status, 200, JSON.stringify(staged.body));
    const editCover = async cover => {
      const night = (await host.call('/api/watch/rooms/' + record.id + '/events')).body.events[0];
      return host.call('/api/watch/rooms/' + record.id + '/events', {
        action: 'room.event.edit',
        title: night.title,
        description: night.description,
        eventKey: night.key,
        eventVersion: night.eventVersion,
        cover,
      });
    };
    const stolen = await editCover(f.app.watch.events.covers.stage('another-account', png));
    assert.notEqual(stolen.body.status, 'applied', 'only the uploader can use a staged cover');
    assert.match(stolen.body.message, /Upload the cover image again/);
    assert.equal((await editCover(staged.body.cover)).body.status, 'applied');
    const posted = [...discord.guilds.get(GUILD_A).remotes.values()][0];
    assert.equal(posted.image, 'data:image/png;base64,' + png.toString('base64'));
    const shown = (await host.call('/api/watch/rooms/' + record.id + '/events')).body.events[0];
    assert.equal(shown.cover, 'custom');
    const fetched = await new Promise((resolve, reject) =>
      https
        .get(
          f.config.publicUrl + shown.coverUrl,
          { ca: f.cert, headers: { Authorization: 'Bearer ' + host.identity.token } },
          res => {
            const chunks = [];
            res.on('data', b => chunks.push(b));
            res.on('end', () => resolve(Buffer.concat(chunks)));
          },
        )
        .on('error', reject),
    );
    assert.deepEqual(fetched, png);
    assert.equal((await editCover('lineup')).body.status, 'applied');
    assert.equal(posted.image, f.app.watch.events.discord.placeholderCover());
    assert.equal((await host.call('/api/watch/rooms/' + record.id + '/events')).body.events[0].cover, 'lineup');

    // /j/<code> redirects 302 to lowercase /join/<code>.
    const redir = await new Promise((resolve, reject) => {
      const req = https.request(
        f.config.publicUrl + '/j/' + record.inviteCode.toUpperCase(),
        { method: 'GET', ca: f.cert },
        res => resolve({ status: res.statusCode, location: res.headers.location }),
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(redir.status, 302);
    assert.equal(redir.location, '/join/' + record.inviteCode.toLowerCase());

    // Long public URL pushing even /j/ over 100 chars is refused cleanly without creating an orphaned room.
    f.app.watch.events.config = { ...f.app.watch.events.config, publicUrl: 'https://' + 'x'.repeat(90) + '.invalid' };
    const tooLong = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(),
      discord: { kind: 'external', guildId: GUILD_A },
    });
    assert.equal(tooLong.body.status, 'failed');
    assert.match(tooLong.body.message, /100 characters/);

    // A Mystery night shows the uburoom cover, never its titles' art; so does a person who
    // lost access, and the art follows once access returns.
    const placeholder = f.app.watch.events.discord.placeholderCover();
    const baseEv = f.app.watch.events.forRoom(record.id)[0];
    const mysteryEv = { ...baseEv, mystery: true };
    const mysteryArt = await f.app.watch.events.discord.fetchCover(record, mysteryEv, {
      userId: f.subjects.host,
      watchCurrent: async () => true,
    });
    assert.equal(mysteryArt.coverKey, 'uburoom');
    assert.equal(mysteryArt.image, placeholder);

    let grantActive = true;
    const mockRecord = { ...record };
    f.app.watch.roomState.queue.nights.appendWithin(baseEv, [
      {
        serverId: 'srv',
        mediaId: 'med-1',
        title: 'Cover Movie',
        type: 'movie',
        duration: 3600,
      },
    ]);
    f.app.watch.streamScope = async () => ({
      artwork: async () => ({ type: 'image/png', bytes: png }),
    });
    grantActive = false;
    const lostGrant = await f.app.watch.events.discord.fetchCover(
      mockRecord,
      { ...baseEv, mystery: false },
      {
        userId: f.subjects.host,
        watchCurrent: async () => grantActive,
      },
    );
    assert.equal(lostGrant.image, placeholder);
    assert.equal(lostGrant.coverKey, null);
    grantActive = true;
    const gainedGrant = await f.app.watch.events.discord.fetchCover(
      mockRecord,
      { ...baseEv, mystery: false },
      {
        userId: f.subjects.host,
        watchCurrent: async () => grantActive,
      },
    );
    assert.match(gainedGrant.image, /^data:image\/png;base64,/);

    // Posted with an empty lineup, the night has the uburoom cover; a title added later
    // becomes the cover on the next sync, even with nobody in the room.
    const remote = [...discord.guilds.get(GUILD_A).remotes.values()][0];
    assert.equal(remote.image, placeholder);
    const art = Buffer.concat([png, Buffer.from([4, 5, 6])]);
    f.app.watch.catalogScope = async () => ({
      artwork: async () => ({ type: 'image/png', bytes: art }),
      playableItem: async () => ({ title: 'Cover Movie', year: 2026 }),
    });
    await f.app.watch.events.reconcile();
    assert.equal(remote.image, 'data:image/png;base64,' + art.toString('base64'));
    assert.equal(remote.description.replace(/\u200B/g, ''), 'Cover Movie (2026)\n\nDoors open');
  },
);

test(
  'Gateway updates, deletes, UserAdd/Remove snapshot reconcile, Ready/Resume, lost creates found by night code, durable backoff retry, failed & partial guild/card moves, and local expiry cleanup',
  tls,
  async t => {
    const GUILD_A = '100000000000000010';
    const GUILD_B = '100000000000000020';
    const TEXT_A = '200000000000000011';
    const TEXT_B = '200000000000000021';
    const discord = makeMultiGuildDiscord();
    discord.addGuild(GUILD_A, 'Guild Alpha');
    discord.addGuild(GUILD_B, 'Guild Beta');
    discord.addChannel(GUILD_A, TEXT_A, 'alpha-cards', ChannelType.GuildText);
    discord.addChannel(GUILD_B, TEXT_B, 'beta-cards', ChannelType.GuildText);

    const f = await createMultiFixture(t, {
      disk: true,
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordGuildDefaults: {
          [GUILD_A]: { textChannels: [TEXT_A], externalEvents: true },
          [GUILD_B]: { textChannels: [TEXT_B], externalEvents: true },
        },
      },
    });
    discord.setMember(GUILD_A, f.subjects.host, true);
    discord.setMember(GUILD_B, f.subjects.host, true);
    let host = await f.login('host');

    // 1. Outage while Gateway connected queues durable retry and recovers across server restart without duplicates.
    discord.failNextCreate.set(GUILD_A, Object.assign(new Error('Upstream timeout'), { status: 503 }));
    const res1 = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(24, { title: 'Retry Across Restart' }),
      discord: { kind: 'external', guildId: GUILD_A },
    });
    assert.equal(res1.body.status, 'applied', JSON.stringify(res1.body));
    const room1 = res1.body.roomId;
    const ev1 = f.app.watch.events.forRoom(room1)[0];
    const pubRowBeforeRestart = f.app.watch.events.getPub(ev1.id);
    assert.equal(pubRowBeforeRestart.state, 'pending');
    assert.equal(pubRowBeforeRestart.pendingOp, 'create');

    await f.restart();
    host = await f.login('host');
    // Force retry timer due and reconcile with full=true (simulating Ready/ShardResume).
    discord.client.emit(Events.ShardResume);
    await new Promise(resolve => setTimeout(resolve, 60));
    const afterRestartEv = f.app.watch.events.forRoom(room1)[0];
    assert.ok(afterRestartEv.discord.eventId, 'pending create succeeds after restart');
    assert.equal(discord.guilds.get(GUILD_A).remotes.size, 1);

    // 2. Gateway GuildScheduledEventUpdate & UserAdd/UserRemove snapshot reconcile.
    const remote1 = discord.guilds.get(GUILD_A).remotes.get(afterRestartEv.discord.eventId);
    remote1.name = 'Renamed in Discord';
    discord.client.emit(Events.GuildScheduledEventUpdate, remote1, remote1);
    remote1.userCount = 6;
    discord.client.emit(Events.GuildScheduledEventUserAdd, { id: remote1.id, guildId: GUILD_A }, { id: 'u1' });
    discord.client.emit(Events.GuildScheduledEventUserAdd, { id: remote1.id, guildId: GUILD_A }, { id: 'u2' });
    discord.client.emit(Events.GuildScheduledEventUserRemove, { id: remote1.id, guildId: GUILD_A }, { id: 'u1' });
    await new Promise(resolve => setTimeout(resolve, 260));
    const afterGateway = f.app.watch.events.forRoom(room1)[0];
    assert.equal(afterGateway.title, 'Renamed in Discord');
    assert.equal(afterGateway.discord.interested, 6, 'coalesced snapshot reflects authoritative userCount');

    // 3. Cross-guild move failure leaves original event usable; partial move (delete fails) surfaces movePending and cleans up on retry.
    const curEv1 = f.app.watch.events.forRoom(room1)[0];
    discord.failNextCreate.set(GUILD_B, Object.assign(new Error('Missing permissions'), { status: 403 }));
    const failedMove = await host.call('/api/watch/rooms/' + room1 + '/events', {
      action: 'room.event.edit',
      title: curEv1.title,
      description: curEv1.description || '',
      eventKey: curEv1.id,
      eventVersion: (await host.call('/api/watch/rooms/' + room1 + '/events')).body.events[0].eventVersion,
      discord: { kind: 'external', guildId: GUILD_B },
    });
    assert.equal(
      discord.guilds.get(GUILD_A).remotes.has(afterRestartEv.discord.eventId),
      true,
      'old event kept when move create fails',
    );
    assert.equal(failedMove.body.status, 'forbidden', JSON.stringify(failedMove.body));
    assert.equal(f.app.watch.events.forRoom(room1)[0].discord.guildId, GUILD_A);

    // Now fail cleanup of old event in Guild A while creating new in Guild B -> move_pending + dualExists.
    // Reading the summary syncs the event first, so the staged failure meets the cleanup.
    const evSummary1 = (await host.call('/api/watch/rooms/' + room1 + '/events')).body.events[0];
    discord.failNextEdit.set(afterRestartEv.discord.eventId, Object.assign(new Error('503'), { status: 503 }));
    const partialMove = await host.call('/api/watch/rooms/' + room1 + '/events', {
      action: 'room.event.edit',
      title: evSummary1.title,
      description: evSummary1.description || '',
      eventKey: evSummary1.key,
      eventVersion: evSummary1.eventVersion,
      discord: { kind: 'external', guildId: GUILD_B },
    });
    assert.equal(partialMove.body.status, 'applied', JSON.stringify(partialMove.body));
    const summaryDuringMove = (await host.call('/api/watch/rooms/' + room1 + '/events')).body.events[0];
    assert.equal(summaryDuringMove.discord.movePending, true);
    await f.app.watch.events.reconcile({ full: true });
    assert.equal(
      discord.guilds.get(GUILD_A).remotes.get(afterRestartEv.discord.eventId).status,
      GuildScheduledEventStatus.Canceled,
    );
    const summaryAfterCleanup = (await host.call('/api/watch/rooms/' + room1 + '/events')).body.events[0];
    assert.equal(summaryAfterCleanup.discord.movePending, undefined);
    assert.equal(summaryAfterCleanup.discord.guildId, GUILD_B);

    // 4. Local expiry cancels and cleans up retained remote event even after window ends.
    const movedRemoteId = summaryAfterCleanup.discord.url.split('/').pop();
    f.app.watch.events.db
      .prepare('UPDATE watch_room_events SET start=?, end=? WHERE id=?')
      .run(new Date(Date.now() - 7200000).toISOString(), new Date(Date.now() - 1000).toISOString(), evSummary1.key);
    await f.app.watch.events.reconcile();
    assert.equal(f.app.watch.events.forRoom(room1).length, 0);
    assert.equal(discord.guilds.get(GUILD_B).remotes.get(movedRemoteId).status, GuildScheduledEventStatus.Canceled);

    // 5. A create whose reply was lost is found by the night's code; a copy a retry made is canceled.
    discord.loseNextCreate.set(GUILD_A, true);
    const dupRes = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(30, { title: 'Duplicate Lost Create' }),
      discord: { kind: 'external', guildId: GUILD_A },
    });
    const room2 = dupRes.body.roomId;
    const ev2 = f.app.watch.events.forRoom(room2)[0];
    assert.equal(ev2.discord.eventId, undefined, 'the lost reply leaves the post unconfirmed');
    const [landed] = [...discord.guilds.get(GUILD_A).remotes.values()].filter(r => r.name === 'Duplicate Lost Create');
    assert.match(landed.entityMetadata.location, /\?n=[\w-]{8}$/, 'the location carries the night code');
    discord.guilds.get(GUILD_A).remotes.set('ev-99999', { ...landed, id: 'ev-99999' });
    await f.app.watch.events.reconcile({ full: true });
    const found2 = f.app.watch.events.forRoom(room2)[0];
    assert.equal(found2.discord.eventId, landed.id, 'the first copy is adopted');
    assert.equal(f.app.watch.events.getPub(ev2.id).state, 'confirmed');
    assert.equal(
      discord.guilds.get(GUILD_A).remotes.get('ev-99999').status,
      GuildScheduledEventStatus.Canceled,
      'the extra copy is canceled',
    );
    assert.equal(
      discord.calls.filter(c => c.method === 'event-create' && c.payload.name === 'Duplicate Lost Create').length,
      1,
      'a found event is not created again',
    );

    // 6. Card channel move with failure cleans up old or preserves original.
    await host.call('/api/watch/rooms/' + room2 + '/reopen', {});
    await host.call('/api/watch/rooms/' + room2 + '?viewer=' + randomUUID());
    await host.call('/api/watch/rooms/' + room2 + '/share', {
      action: 'room.publish',
      guildId: GUILD_A,
      channelId: TEXT_A,
    });
    assert.equal(discord.guilds.get(GUILD_A).messages.size, 1);
    discord.failNextSend.set(TEXT_B, Object.assign(new Error('Forbidden'), { status: 403 }));
    await host.call('/api/watch/rooms/' + room2 + '/share', {
      action: 'room.publish',
      guildId: GUILD_B,
      channelId: TEXT_B,
    });
    assert.equal(discord.guilds.get(GUILD_A).messages.size, 1, 'old card remains when move target send fails');
    await host.call('/api/watch/rooms/' + room2 + '/share', {
      action: 'room.publish',
      guildId: GUILD_B,
      channelId: TEXT_B,
    });
    assert.equal(discord.guilds.get(GUILD_A).messages.size, 0, 'old card deleted after successful move');
    assert.equal(discord.guilds.get(GUILD_B).messages.size, 1);

    // Deleting room deletes associated Discord card and cleans up events.
    const settings2 = (await host.call('/api/watch/rooms/' + room2 + '/settings')).body;
    await host.call('/api/watch/rooms/' + room2 + '/settings', {
      revision: settings2.revision,
      change: { action: 'delete' },
    });
    assert.equal(discord.guilds.get(GUILD_B).messages.size, 0);
  },
);

function windowTimes(minutesFromNow, durationMinutes = 120) {
  const start = new Date(Date.now() + minutesFromNow * 60000).toISOString().slice(0, 16);
  return { startLocal: start, durationMinutes, timeZone: 'UTC' };
}

test(
  'opening for a night keeps the 60m window, starting one does not; explicit multi-night selection on reopen and open-room start, auto-publishes cards, and scopes close completion to the selected night',
  tls,
  async t => {
    const GUILD_A = '100000000000000010';
    const TEXT_A = '200000000000000011';
    const VOICE_A = '300000000000000011';
    const discord = makeMultiGuildDiscord();
    discord.addGuild(GUILD_A, 'Alpha Guild');
    discord.addChannel(GUILD_A, TEXT_A, 'showtime-cards', ChannelType.GuildText);
    discord.addChannel(GUILD_A, VOICE_A, 'Stage Room', ChannelType.GuildVoice);

    const f = await createMultiFixture(t, {
      disk: true,
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordGuildDefaults: {
          [GUILD_A]: { textChannels: [TEXT_A], voiceChannels: [VOICE_A], externalEvents: true },
        },
      },
    });
    discord.setMember(GUILD_A, f.subjects.host, true);
    const host = await f.login('host');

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

    const tooEarlyReopen = await host.call('/api/watch/rooms/' + roomId + '/reopen', {
      eventKey: night2.key,
      eventVersion: night2.eventVersion,
    });
    assert.notEqual(tooEarlyReopen.status, 200);
    assert.equal(f.app.watch.rooms.has(roomId), false);

    const plainOpen = await host.call('/api/watch/rooms/' + roomId + '/reopen', {});
    assert.equal(plainOpen.status, 200);
    const viewerId = randomUUID();
    const joinedPlain = await host.call('/api/watch/rooms/' + roomId + '?viewer=' + viewerId);
    assert.equal(joinedPlain.status, 200);
    assert.equal(joinedPlain.body.night, null);
    assert.deepEqual(
      joinedPlain.body.nights.map(night => night.key),
      [night1.key, night2.key],
    );

    const staleStart = await host.call('/api/watch/rooms/' + roomId + '/events', {
      action: 'room.event.start',
      eventKey: night1.key,
      eventVersion: '0'.repeat(64),
    });
    assert.notEqual(staleStart.body.status, 'applied');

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
    // The post is the night's own Discord event, with its two ways in.
    const [nightPost] = discord.guilds.get(GUILD_A).messages.values();
    assert.equal(nightPost.content, 'https://discord.com/events/' + GUILD_A + '/' + ev1Remote.id);
    assert.deepEqual(nightPost.embeds, []);
    const buttons = nightPost.components[0].components;
    assert.deepEqual(
      buttons.map(button => button.label),
      ['Watch in Discord', 'Watch in browser'],
    );
    assert.match(buttons[0].url, /^https:\/\/discord\.gg\//);
    assert.ok(buttons[1].url.endsWith('/join/' + f.app.watch.roomState.store.get(roomId).inviteCode));

    const roomEpoch = afterStartView.body.epoch;
    const closeWithoutComplete = await host.call('/api/watch/rooms/' + roomId + '/close', { epoch: roomEpoch });
    assert.equal(closeWithoutComplete.status, 200);
    assert.equal(f.app.watch.events.get(night1.key).state, 'active');
    assert.equal(f.app.watch.events.get(night2.key).state, 'scheduled');

    const n1Fresh = (await host.call('/api/watch/events')).body.events.find(e => e.key === night1.key);
    const reopenWithN1 = await host.call('/api/watch/rooms/' + roomId + '/reopen', {
      eventKey: n1Fresh.key,
      eventVersion: n1Fresh.eventVersion,
    });
    assert.equal(reopenWithN1.status, 200);
    const v2 = randomUUID();
    const joinedActive = await host.call('/api/watch/rooms/' + roomId + '?viewer=' + v2);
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
    // Closed, it keeps the event link without the ways in.
    assert.equal(cardMsgs[0].content, 'https://discord.com/events/' + GUILD_A + '/' + ev1Remote.id);
    assert.deepEqual(cardMsgs[0].components, []);
  },
);

test('Voice auto-completion and Discord outages never interrupt local playback or room controls', tls, async t => {
  const GUILD_A = '100000000000000010';
  const TEXT_A = '200000000000000011';
  const VOICE_A = '300000000000000011';
  const discord = makeMultiGuildDiscord();
  discord.addGuild(GUILD_A, 'Alpha Guild');
  discord.addChannel(GUILD_A, TEXT_A, 'cards', ChannelType.GuildText);
  discord.addChannel(GUILD_A, VOICE_A, 'Voice Cinema', ChannelType.GuildVoice);

  const f = await createMultiFixture(t, {
    disk: true,
    mockDiscord: discord,
    settings: {
      events: { schedulers: 'members' },
      discordGuildDefaults: {
        [GUILD_A]: { textChannels: [TEXT_A], voiceChannels: [VOICE_A], externalEvents: true },
      },
    },
  });
  discord.setMember(GUILD_A, f.subjects.host, true);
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

  discord.offline = false;
  await f.app.watch.events.reconcile({ full: true });
  const remoteVoice = [...discord.guilds.get(GUILD_A).remotes.values()][0];
  remoteVoice.status = GuildScheduledEventStatus.Completed;
  discord.client.emit(Events.GuildScheduledEventUpdate, remoteVoice, remoteVoice);
  await new Promise(resolve => setTimeout(resolve, 40));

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
    const discord = makeMultiGuildDiscord();
    discord.addGuild(GUILD_A, 'Alpha Guild');
    discord.addChannel(GUILD_A, VOICE_A, 'Lounge A', ChannelType.GuildVoice);
    discord.addChannel(GUILD_A, VOICE_B, 'Lounge B', ChannelType.GuildVoice);

    const f = await createMultiFixture(t, {
      disk: true,
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordGuildDefaults: {
          [GUILD_A]: { voiceChannels: [VOICE_A, VOICE_B], externalEvents: true },
        },
      },
    });
    discord.setMember(GUILD_A, f.subjects.host, true);
    const host = await f.login('host');

    await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      title: 'Private Night',
      description: '',
      visibility: 'private',
      // Back to back with the next night: overlapping nights cannot share a voice channel.
      ...windowTimes(15, 5),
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
    const pubRoom = pubRes.body.roomId;

    const noVoice = await host.call('/api/watch/activity/resolve');
    assert.equal(noVoice.status, 200);
    assert.equal(noVoice.body.action, 'lobby');

    const spoofed = await host.call('/api/watch/activity/resolve', { guildId: GUILD_A, channelId: VOICE_A });
    assert.equal(spoofed.status, 400);

    const guestActivity = await f.activityLogin(f.subjects.guest, GUILD_A, VOICE_A);
    const guestResolve = await guestActivity.call('/api/watch/activity/resolve');
    assert.equal(guestResolve.body.action, 'lounge');
    assert.equal(guestResolve.body.roomId, pubRoom);

    const hostActivity = await f.activityLogin(f.subjects.host, GUILD_A, VOICE_A);
    const bothClosed = await hostActivity.call('/api/watch/activity/resolve');
    assert.equal(bothClosed.body.action, 'choose');
    assert.equal(bothClosed.body.choices.length, 2);

    const pubEv = (await host.call('/api/watch/events')).body.events.find(e => e.roomId === pubRoom);
    await host.call('/api/watch/rooms/' + pubRoom + '/reopen', {
      eventKey: pubEv.key,
      eventVersion: pubEv.eventVersion,
    });
    const livePriority = await hostActivity.call('/api/watch/activity/resolve');
    assert.equal(livePriority.body.action, 'join');
    assert.equal(livePriority.body.roomId, pubRoom);
    assert.equal(livePriority.body.eventKey, pubEv.key);
  },
);

test(
  'unconfirmed cancels, refused moves, unknown membership, overlapping reconciles and nights that end live',
  tls,
  async t => {
    const GUILD_A = '100000000000000010';
    const GUILD_B = '100000000000000020';
    const VOICE_A = '300000000000000011';
    const discord = makeMultiGuildDiscord();
    discord.addGuild(GUILD_A, 'Guild Alpha');
    discord.addGuild(GUILD_B, 'Guild Beta');
    discord.addChannel(GUILD_A, VOICE_A, 'Voice Cinema', ChannelType.GuildVoice);
    const f = await createMultiFixture(t, {
      disk: true,
      mockDiscord: discord,
      settings: {
        events: { schedulers: 'members' },
        discordGuildDefaults: {
          [GUILD_A]: { voiceChannels: [VOICE_A], externalEvents: true },
          [GUILD_B]: { externalEvents: true },
        },
      },
    });
    discord.setMember(GUILD_A, f.subjects.host, true);
    discord.setMember(GUILD_B, f.subjects.host, true);
    const host = await f.login('host');
    const events = () => f.app.watch.events;
    const remotesNamed = (guildId, name) =>
      [...discord.guilds.get(guildId).remotes.values()].filter(r => r.name === name);
    const schedule = async (title, extra = {}) => {
      const res = await host.call('/api/watch/events', {
        room: 'new',
        requestId: randomUUID(),
        ...futureNight(40, { title }),
        discord: { kind: 'external', guildId: GUILD_A },
        ...extra,
      });
      assert.equal(res.body.status, 'applied', JSON.stringify(res.body));
      return { roomId: res.body.roomId, event: events().forRoom(res.body.roomId)[0] };
    };

    // Canceling a night whose post is unconfirmed still cancels the event that landed.
    discord.loseNextCreate.set(GUILD_A, true);
    const lost = await schedule('Lost Then Canceled');
    assert.equal(lost.event.discord.eventId, undefined);
    const cancel = await host.call('/api/watch/rooms/' + lost.roomId + '/events', {
      action: 'room.event.cancel',
      eventKey: lost.event.id,
      eventVersion: version(lost.event),
      lineupVersion: lineupVersion([]),
    });
    assert.equal(cancel.body.status, 'applied', JSON.stringify(cancel.body));
    assert.equal(events().forRoom(lost.roomId).length, 0, 'the night is gone at once');
    await events().reconcile({ full: true });
    assert.deepEqual(
      remotesNamed(GUILD_A, 'Lost Then Canceled').map(r => r.status),
      [GuildScheduledEventStatus.Canceled],
    );

    // A move whose new server then refuses the host keeps the old event and its night.
    const moving = await schedule('Moving Night');
    const oldId = moving.event.discord.eventId;
    assert.ok(oldId);
    const summary = (await host.call('/api/watch/rooms/' + moving.roomId + '/events')).body.events[0];
    discord.failNextCreate.set(GUILD_B, Object.assign(new Error('Upstream timeout'), { status: 503 }));
    await host.call('/api/watch/rooms/' + moving.roomId + '/events', {
      action: 'room.event.edit',
      title: summary.title,
      description: summary.description || '',
      eventKey: summary.key,
      eventVersion: summary.eventVersion,
      discord: { kind: 'external', guildId: GUILD_B },
    });
    assert.equal(events().getPub(moving.event.id).pendingOp, 'move_create');
    discord.setMember(GUILD_B, f.subjects.host, false);
    await events().reconcile({ full: true });
    const restored = events().forRoom(moving.roomId)[0];
    assert.equal(restored.discord.guildId, GUILD_A, 'the night is back on its old server');
    assert.equal(restored.discord.eventId, oldId);
    assert.equal(events().getPub(moving.event.id).state, 'confirmed');
    assert.equal(discord.guilds.get(GUILD_A).remotes.get(oldId).status, GuildScheduledEventStatus.Scheduled);
    discord.setMember(GUILD_B, f.subjects.host, true);

    // Membership Discord cannot confirm yet is retried, not refused for good; one reconcile at a time.
    discord.failNextCreate.set(GUILD_A, Object.assign(new Error('Upstream timeout'), { status: 503 }));
    const unsure = await schedule('Unsure Member');
    const raw = f.app.access.raw();
    const checkGuildMember = raw.checkGuildMember;
    raw.checkGuildMember = async () => undefined;
    await events().reconcile({ full: true });
    assert.equal(events().getPub(unsure.event.id).state, 'pending', 'unknown membership is not a refusal');
    raw.checkGuildMember = checkGuildMember;
    await Promise.all([events().reconcile({ full: true }), events().reconcile({ full: true })]);
    assert.ok(events().forRoom(unsure.roomId)[0].discord.eventId);
    assert.equal(remotesNamed(GUILD_A, 'Unsure Member').length, 1, 'overlapping reconciles post once');

    // A night that ends without being closed as complete leaves its live event to Discord.
    const live = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      title: 'Ends Live',
      description: '',
      startLocal: new Date(Date.now() + 10 * 60000).toISOString().slice(0, 16),
      durationMinutes: 120,
      timeZone: 'UTC',
      discord: { kind: 'voice', guildId: GUILD_A, channelId: VOICE_A },
    });
    const liveRoom = live.body.roomId;
    const liveEvent = (await host.call('/api/watch/rooms/' + liveRoom + '/events')).body.events[0];
    await host.call('/api/watch/rooms/' + liveRoom + '/reopen', {
      eventKey: liveEvent.key,
      eventVersion: liveEvent.eventVersion,
    });
    await events().reconcile({ full: true });
    const [liveRemote] = remotesNamed(GUILD_A, 'Ends Live');
    assert.equal(liveRemote.status, GuildScheduledEventStatus.Active);
    events()
      .db.prepare('UPDATE watch_room_events SET start=?, end=? WHERE id=?')
      .run(new Date(Date.now() - 7200000).toISOString(), new Date(Date.now() - 1000).toISOString(), liveEvent.key);
    liveRemote.scheduledEndTimestamp = Date.now() + 30000;
    await events().reconcile({ full: true });
    assert.equal(events().forRoom(liveRoom).length, 0);
    assert.equal(liveRemote.status, GuildScheduledEventStatus.Active, 'Discord ends it at its scheduled end');
  },
);

test('a night posts its event link once when scheduled; admins see a note on servers they are not in', tls, async t => {
  const GUILD_A = '100000000000000010';
  const GUILD_B = '100000000000000020';
  const TEXT_A = '200000000000000011';
  const TEXT_B = '200000000000000021';
  const discord = makeMultiGuildDiscord();
  discord.addGuild(GUILD_A, 'Guild Alpha');
  discord.addGuild(GUILD_B, 'Guild Beta');
  discord.addChannel(GUILD_A, TEXT_A, 'nights', ChannelType.GuildText);
  discord.addChannel(GUILD_B, TEXT_B, 'other', ChannelType.GuildText);
  const f = await createMultiFixture(t, {
    disk: true,
    mockDiscord: discord,
    settings: {
      events: { schedulers: 'members' },
      // The guest persona stands in for the server owner here.
      serverOperator: { identities: [{ provider: 'discord', subject: '100000000000000003' }] },
      discordGuildDefaults: {
        [GUILD_A]: { textChannels: [TEXT_A], externalEvents: true },
        [GUILD_B]: { textChannels: [TEXT_B], externalEvents: true },
      },
    },
  });
  discord.setMember(GUILD_A, f.subjects.host, true);
  const host = await f.login('host');
  const sends = () => discord.calls.filter(call => call.method === 'send' && call.chId === TEXT_A);

  const res = await host.call('/api/watch/events', {
    room: 'new',
    requestId: randomUUID(),
    ...futureNight(30, { title: 'Announced Night' }),
    discord: { kind: 'external', guildId: GUILD_A },
    cardTarget: { guildId: GUILD_A, channelId: TEXT_A, autoPublish: false, announce: true },
  });
  assert.equal(res.body.status, 'applied', JSON.stringify(res.body));
  const night = f.app.watch.events.forRoom(res.body.roomId)[0];
  assert.equal(sends().length, 1, 'posted when scheduled');
  assert.equal(sends()[0].payload.content, f.app.watch.events.discord.url(night.discord), 'the event link alone');
  assert.equal(sends()[0].payload.components, undefined);
  assert.ok(night.cardTarget.announced && night.cardTarget.announced !== 'sending');

  const summary = (await host.call('/api/watch/rooms/' + res.body.roomId + '/events')).body.events[0];
  const edited = await host.call('/api/watch/rooms/' + res.body.roomId + '/events', {
    action: 'room.event.edit',
    title: 'Announced Night, renamed',
    description: summary.description || '',
    eventKey: summary.key,
    eventVersion: summary.eventVersion,
    cardTarget: { guildId: GUILD_A, channelId: TEXT_A, autoPublish: true, announce: true },
  });
  assert.equal(edited.body.status, 'applied', JSON.stringify(edited.body));
  await f.app.watch.events.reconcile({ full: true });
  assert.equal(sends().length, 1, 'an edit or a sync does not post it again');

  // Members are offered only servers they are in; the owner sees the rest with a note.
  const hostTargets = (await host.call('/api/watch/discord/targets')).body;
  assert.deepEqual(
    hostTargets.external.map(t => t.guildId),
    [GUILD_A],
  );
  assert.equal(hostTargets.external[0].outside, undefined);
  const owner = await f.login('guest');
  const ownerTargets = (await owner.call('/api/watch/discord/targets')).body;
  assert.deepEqual(
    ownerTargets.external.map(t => [t.guildId, !!t.outside]),
    [
      [GUILD_A, true],
      [GUILD_B, true],
    ],
  );
  discord.setMember(GUILD_A, f.subjects.guest, true);
  const ownerAgain = (await owner.call('/api/watch/discord/targets')).body;
  assert.deepEqual(
    ownerAgain.external.map(t => [t.guildId, !!t.outside]),
    [
      [GUILD_A, false],
      [GUILD_B, true],
    ],
  );
});

test('the host text reads back from every event description layout', () => {
  const header =
    'Watch in Discord: https://discord.gg/abc\nWatch in a browser: https://x/join/y?n=AAAAAAAA\nLineup: A, B';
  const maskedHeader =
    '[Watch in Discord](https://discord.gg/abc) · [Watch in a browser](https://x/join/y?n=AAAAAAAA)\nThe Weight (2026), Next Movie (1999)\u200B';
  const externalLineup = 'The Weight (2026), Video With No Year\u200B';
  const host = 'Doors at 8.\n\nBring snacks.';
  assert.equal(stripManagedFooter(maskedHeader + '\n\n' + host), host, 'masked links + unprefixed lineup');
  const current = maskedHeader.replace('Watch in a browser', 'Watch in browser');
  assert.equal(stripManagedFooter(current + '\n\n' + host), host, 'the current browser label');
  assert.equal(stripManagedFooter(maskedHeader), '', 'masked links + unprefixed lineup, no host text');
  assert.equal(stripManagedFooter(externalLineup + '\n\n' + host), host, 'external unprefixed lineup + host text');
  assert.equal(stripManagedFooter(externalLineup), '', 'external unprefixed lineup only');
  assert.equal(stripManagedFooter(header + '\n\n' + host), host, 'a blank line after uburoom’s lines');
  assert.equal(stripManagedFooter(header + '\n\n───\n' + host), host, 'the earlier ─── rule');
  assert.equal(stripManagedFooter(host + '\n\n───\nLineup: A'), host, 'the first footer layout');
  assert.equal(stripManagedFooter(header), '', 'no host text');
  assert.equal(stripManagedFooter(host), host, 'a description uburoom never wrote');
});

test('a night and its Discord post change together, and a refusal never strands or empties it', tls, async t => {
  const GUILD = '100000000000000010';
  const discord = makeMultiGuildDiscord();
  discord.addGuild(GUILD, 'Guild Alpha');
  const f = await createMultiFixture(t, {
    mockDiscord: discord,
    settings: { events: { schedulers: 'members' }, discordGuildDefaults: { [GUILD]: { externalEvents: true } } },
  });
  discord.setMember(GUILD, f.subjects.host, true);
  const host = await f.login('host'),
    guest = await f.login('guest');
  const { events, roomState } = f.app.watch;
  const refused = () => Object.assign(new Error('Missing Permissions'), { status: 403 });
  const schedule = async title => {
    const { body } = await host.call('/api/watch/events', {
      room: 'new',
      requestId: randomUUID(),
      ...futureNight(40, { title }),
      visibility: 'public',
      discord: { kind: 'external', guildId: GUILD },
    });
    assert.equal(body.status, 'applied', JSON.stringify(body));
    return body.roomId;
  };
  const shown = async roomId => (await host.call('/api/watch/rooms/' + roomId + '/events')).body.events[0];
  const send = async (roomId, action, extra = {}) => {
    const { key, title, eventVersion, lineupVersion: lineup } = await shown(roomId);
    return host.call('/api/watch/rooms/' + roomId + '/events', {
      action,
      eventKey: key,
      eventVersion,
      ...(action === 'room.event.edit' ? { title, description: '' } : { lineupVersion: lineup }),
      ...extra,
    });
  };
  const picks = key => roomState.queue.nights.entries(key).length;

  // Secret picks added to a public night: Discord refuses, so nothing of the edit is saved.
  const secret = await schedule('Secret picks');
  const { key } = await shown(secret);
  const edit = () =>
    send(secret, 'room.event.edit', {
      mystery: true,
      seed: [{ serverId: 'local-demo', mediaId: 'demo' }],
      expectedQueueRevision: roomState.store.get(secret).queueRevision,
    });
  discord.failNextEdit.set(GUILD, refused());
  assert.notEqual((await edit()).body.status, 'applied');
  assert.equal(picks(key), 0);
  assert.equal(events.get(key).mystery, false);
  // The same edit then goes through whole, and Discord hears only of a mystery title.
  const applied = await edit();
  assert.equal(applied.body.status, 'applied', JSON.stringify(applied.body));
  assert.equal(picks(key), 1);
  assert.equal(events.get(key).mystery, true);
  const lounge = (await guest.call('/api/watch/rooms/' + secret + '/staged', {})).body;
  assert.equal(lounge.lineup.items.length, 0, JSON.stringify(lounge));
  const remote = [...discord.guilds.get(GUILD).remotes.values()].find(item => item.name === 'Secret picks');
  assert.match(remote.description, /1 mystery title/);

  // A video added while Discord answers a cancel is not deleted with the night.
  const busy = await schedule('Busy night');
  const asSeen = await shown(busy),
    busyKey = asSeen.key;
  const { fetchGuild } = events.discord;
  let release, asked;
  const held = new Promise(resolve => (release = resolve)),
    waiting = new Promise(resolve => (asked = resolve));
  events.discord.fetchGuild = async id => {
    asked();
    await held;
    return fetchGuild.call(events.discord, id);
  };
  const cancel = host.call('/api/watch/rooms/' + busy + '/events', {
    action: 'room.event.cancel',
    eventKey: busyKey,
    eventVersion: asSeen.eventVersion,
    lineupVersion: asSeen.lineupVersion,
  });
  await waiting;
  f.app.watch.roomState.registry.transaction(() =>
    roomState.queue.nights.appendWithin(events.get(busyKey), [
      { serverId: 'local-demo', mediaId: 'demo', type: 'movie', title: 'Late', duration: 60 },
    ]),
  );
  release();
  assert.notEqual((await cancel).body.status, 'applied');
  events.discord.fetchGuild = fetchGuild;
  assert.equal(picks(busyKey), 1);
  assert.equal((await send(busy, 'room.event.cancel')).body.status, 'applied', 'asked again, it goes');

  // A post Discord refused leaves a night its host can still cancel or edit.
  for (const action of ['room.event.cancel', 'room.event.edit']) {
    discord.failNextCreate.set(GUILD, refused());
    const roomId = await schedule('Refused ' + action);
    assert.equal((await shown(roomId)).discord.failed, true);
    const result = await send(
      roomId,
      action,
      action === 'room.event.edit' ? { discord: { kind: 'external', guildId: GUILD } } : {},
    );
    assert.equal(result.body.status, 'applied', JSON.stringify(result.body));
    if (action === 'room.event.edit') assert.ok((await shown(roomId)).discord.confirmed);
  }

  // The last place in a lineup is held for an edit while Discord answers it.
  const full = await schedule('Nearly full');
  const fullKey = (await shown(full)).key;
  const { nights } = roomState.queue;
  const film = n => ({ serverId: 'fixture', mediaId: String(n), type: 'movie', title: 'Film ' + n, duration: 60 });
  const append = items => roomState.registry.transaction(() => nights.appendWithin(events.get(fullKey), items));
  append(Array.from({ length: roomState.queue.maxPending - 1 }, (_, n) => film(n + 1)));
  const seeded = { seed: [{ serverId: 'local-demo', mediaId: 'demo' }] };
  for (const extra of [{ title: 'Renamed' }, { discord: null }]) {
    const { edit: remoteEdit } = discord.guilds.get(GUILD).guild.scheduledEvents;
    const { scheduledEvents } = discord.guilds.get(GUILD).guild;
    let raced;
    scheduledEvents.edit = async (...args) => {
      // The host's own change, not a routine refresh of the event's text.
      if (args[1].name || args[1].status) {
        assert.throws(() => append([film(900)]), /exceed the queue limit/);
        raced = true;
      }
      return remoteEdit(...args);
    };
    const saved = await send(full, 'room.event.edit', {
      ...seeded,
      ...extra,
      expectedQueueRevision: roomState.queue.room(full).queueRevision,
    });
    scheduledEvents.edit = remoteEdit;
    assert.equal(saved.body.status, 'applied', JSON.stringify(saved.body));
    assert.equal(raced, true);
    assert.equal(picks(fullKey), roomState.queue.maxPending);
    roomState.registry.transaction(() => nights.removeWithin(nights.entries(fullKey).at(-1)));
  }
  assert.equal(events.get(fullKey).title, 'Renamed');
  append([film(901)]);
  assert.equal(picks(fullKey), roomState.queue.maxPending, 'the place is free again');

  // A live night that ran on while Discord was away is extended there afterwards.
  const running = await schedule('Runs on');
  const [night] = events.forRoom(running);
  const copy = discord.guilds.get(GUILD).remotes.get(night.discord.eventId);
  copy.status = GuildScheduledEventStatus.Active;
  const longer = new Date(Date.parse(night.end) + 3600000).toISOString();
  await events.save({ ...night, state: 'active', end: longer });
  await events.reconcile({ full: true });
  assert.equal(copy.scheduledEndTimestamp, Date.parse(longer));
  // One started days early is over here long before Discord's end: it is completed there too.
  await events.save({ ...events.get(night.id), end: new Date(Date.now() - 1000).toISOString() });
  await events.reconcile({ full: true });
  await events.reconcile({ full: true });
  assert.equal(copy.status, GuildScheduledEventStatus.Completed);

  // Canceled from Discord's side, the night takes the empty room it kept with it.
  const away = await schedule('Canceled there');
  const eventId = events.forRoom(away)[0].discord.eventId;
  discord.guilds.get(GUILD).remotes.delete(eventId);
  await events.reconcile({ full: true });
  assert.equal(events.forRoom(away).length, 0);
  for (let n = 0; roomState.saved(away) && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(roomState.saved(away), undefined);
});
