'use strict';
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const {
  ChannelType,
  InviteTargetType,
  PermissionFlagsBits,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
} = require('discord.js');
const { discordRequest } = require('./discord-request');
const { guildPolicy } = require('./discord-policy');
const { isServerOperator } = require('./operator-policy');
const { waitFor } = require('./operation');
const { repositories } = require('./repositories');

const fail = (message, status = 503) => Object.assign(new Error(message), { status });
const iso = at => new Date(at).toISOString();
const ENDED = [GuildScheduledEventStatus.Completed, GuildScheduledEventStatus.Canceled];
const DELIMITER = '\n\n───\n';
const DISCORD_LINE = 'Watch in Discord: ';
const BROWSER_LINE = 'Watch in a browser: ';
const LINEUP_LINE = 'Lineup: ';
const COVER_TIMEOUT_MS = 2500;
const COVER_MAX_BYTES = 2 * 1024 * 1024;
const COVER_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const INVITE_KEY = 'discordActivityInvite:';
const INVITE_RETRY_MS = 10 * 60000;
const COVER_RETRY_MS = 10 * 60000;
const PLACEHOLDER_KEY = 'uburoom';
const PLACEHOLDER_FILE = path.join(__dirname, '../web/assets/discord-event-cover.png');
const NIGHT_TAG = /[?&]n=([A-Za-z0-9_-]{8})(?![A-Za-z0-9_-])/;

// Each night's Discord event carries a short code on its browser link (?n=…), so a
// create whose reply was lost is found again by that code, never by looks alone.
function nightCode(eventId) {
  return createHash('sha256')
    .update('uburoom-night:' + eventId)
    .digest('base64url')
    .slice(0, 8);
}
const tagOf = remote =>
  NIGHT_TAG.exec(remote.entityMetadata?.location || '')?.[1] || NIGHT_TAG.exec(remote.description || '')?.[1];
// Oldest first: Discord IDs are snowflakes, so a shorter or smaller ID was made earlier.
const oldest = (a, b) => a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// uburoom writes its links and lineup first (a phone's event list shows only the first
// line), then the host's own text. Events posted before that kept them in a footer.
function stripManagedFooter(description) {
  const text = String(description || '');
  const idx = text.indexOf(DELIMITER);
  const first = text.split('\n', 1)[0];
  if ([DISCORD_LINE, BROWSER_LINE, LINEUP_LINE].some(line => first.startsWith(line)))
    return idx >= 0 ? text.slice(idx + DELIMITER.length) : '';
  return idx >= 0 ? text.slice(0, idx) : text;
}

// Discord's copy of an uburoom watch night: an External or Voice scheduled event.
// uburoom owns the event; this reads back details edited in Discord and the
// interested count, and never decides access.
class DiscordEventSync {
  constructor(events) {
    this.events = events;
    this.hub = events.hub;
    this.lifetime = new AbortController();
    this.lists = new Map();
    this.invites = new Map();
    this.inviteFailures = new Map();
    this.coverFailures = new Map();
    this._legacyShareGuild = undefined;
  }
  get config() {
    return this.events.config;
  }
  configured() {
    if (this.config.shareChannelId && (this.config.botToken || this.hub.discord.client)) return true;
    const defaults = this.config.discordGuildDefaults || {};
    const excluded = new Set(this.config.discordExcludedGuildIds || []);
    return (
      Boolean(this.config.botToken || this.hub.discord.client) &&
      Object.entries(defaults).some(
        ([guildId, entry]) =>
          !excluded.has(guildId) && (entry.externalEvents || entry.voiceChannels?.length || entry.textChannels?.length),
      )
    );
  }
  ready() {
    return !!this.hub.discord.client?.isReady();
  }
  request(action, current) {
    return discordRequest(action, { signal: this.lifetime.signal, ...(current ? { current } : {}) });
  }
  async legacyShareGuildId() {
    const channelId = this.config.shareChannelId;
    if (!channelId) return undefined;
    const client = this.hub.discord.client;
    if (!client) return undefined;
    if (
      this._legacyShareGuild?.client === client &&
      this._legacyShareGuild?.channelId === channelId &&
      this._legacyShareGuild.guildId
    ) {
      return this._legacyShareGuild.guildId;
    }
    const cached = client.channels?.cache?.get?.(channelId);
    if (cached?.guildId) {
      this._legacyShareGuild = { client, channelId, guildId: cached.guildId };
      return cached.guildId;
    }
    if (!client.isReady()) return undefined;
    try {
      const channel = await this.request(() => client.channels.fetch(channelId));
      if (channel?.guildId && channel.type === ChannelType.GuildText) {
        this._legacyShareGuild = { client, channelId, guildId: channel.guildId };
        return channel.guildId;
      }
    } catch {
      /* Missing or unreachable legacy share channel. */
    }
    return undefined;
  }
  async fetchGuild(guildId) {
    const client = this.hub.discord.client;
    if (!client?.isReady()) throw fail('Discord is reconnecting. Try again shortly.');
    const cached = client.guilds?.cache?.get?.(guildId);
    if (cached) return cached;
    if (typeof client.guilds?.fetch === 'function') return this.request(() => client.guilds.fetch(guildId));
    throw fail('That Discord server is unavailable.');
  }
  async fetchChannel(guild, channelId) {
    const client = this.hub.discord.client;
    const cached = guild?.channels?.cache?.get?.(channelId) || client?.channels?.cache?.get?.(channelId);
    if (cached) return cached;
    if (typeof client?.channels?.fetch === 'function') return this.request(() => client.channels.fetch(channelId));
    return undefined;
  }
  async botMember(guild) {
    return (
      guild.members?.me ||
      (typeof guild.members?.fetchMe === 'function' ? await this.request(() => guild.members.fetchMe()) : undefined)
    );
  }
  isPrivilegedActor(actor) {
    if (!actor) return false;
    return !!(this.hub.isAdmin(actor) || isServerOperator(this.events.registry, this.config, actor.userId));
  }
  async verifyActorGuildMembership(actor, guildId) {
    if (!actor) return;
    if (actor.guestRoomId) throw fail('Guests cannot publish to Discord.', 403);
    if (this.isPrivilegedActor(actor)) return;
    const rawAccess = this.hub.access?.raw?.();
    const hasExplicitDefaults = Object.keys(this.config.discordGuildDefaults || {}).length > 0;
    if (!rawAccess?.checkGuildMember && !hasExplicitDefaults) {
      // Legacy share_channel_id-only test fixtures without checkGuildMember rely on ordinary admission.
      return;
    }
    if (!rawAccess?.checkGuildMember) {
      throw fail('You must be a verified member of that Discord server to publish there.', 403);
    }
    const accountId = this.events.store.account(actor.userId);
    const discordIdentity = this.events.registry
      .identities(accountId)
      .find(identity => identity.provider === 'discord' && identity.verified === 1);
    if (!discordIdentity) throw fail('Connect a Discord account that belongs to that server to publish there.', 403);
    const member = await rawAccess.checkGuildMember(guildId, discordIdentity.subject);
    // Unknown (Discord still connecting, or unreachable) is not a refusal: the post retries.
    if (member === undefined) throw fail('Discord could not confirm your membership yet. Try again shortly.', 503);
    if (member !== true) throw fail('You must be a member of that Discord server to publish there.', 403);
  }
  async authorizeDestination(actor, target) {
    if (!target || !target.guildId) throw fail('Choose an approved Discord destination.', 400);
    const legacyGuildId = await this.legacyShareGuildId();
    const policy = guildPolicy(this.config, target.guildId, { legacyShareGuildId: legacyGuildId });
    if (policy.excluded) throw fail('That Discord server is excluded on this server.', 403);
    if (target.kind === 'external') {
      if (!policy.externalEvents) throw fail('External Discord events are not enabled for this server.', 403);
    } else if (target.kind === 'voice') {
      if (!target.channelId || !policy.voiceChannels.includes(target.channelId))
        throw fail('That Discord voice channel is not enabled for watch nights.', 403);
    } else if (target.kind === 'text') {
      if (!target.channelId || !policy.textChannels.includes(target.channelId))
        throw fail('That Discord text channel is not enabled for publishing.', 403);
    } else {
      throw fail('Unsupported Discord destination.', 400);
    }
    if (actor) await this.verifyActorGuildMembership(actor, target.guildId);
    const guild = await this.fetchGuild(target.guildId);
    if (guild.available === false) throw fail('That Discord server is temporarily unavailable.');
    const me = await this.botMember(guild);
    if (target.kind === 'external' || target.kind === 'voice') {
      if (me?.permissions && !me.permissions.has(PermissionFlagsBits.CreateEvents))
        throw fail('The bot needs Create Events in the Discord server.', 403);
    }
    let channel;
    if (target.kind === 'voice') {
      channel = await this.fetchChannel(guild, target.channelId);
      if (!channel || channel.guildId !== guild.id || channel.type !== ChannelType.GuildVoice)
        throw fail('Choose an ordinary Discord voice channel in that server.', 403);
      const perms = typeof channel.permissionsFor === 'function' && me ? channel.permissionsFor(me) : null;
      if (perms && !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]))
        throw fail('The bot needs View Channel and Connect in that Discord voice channel.', 403);
    } else if (target.kind === 'text') {
      channel = await this.fetchChannel(guild, target.channelId);
      if (!channel || channel.guildId !== guild.id || channel.type !== ChannelType.GuildText)
        throw fail('Choose a Discord server text channel the bot can access.', 403);
      const perms = typeof channel.permissionsFor === 'function' && me ? channel.permissionsFor(me) : null;
      if (
        perms &&
        !perms.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.ReadMessageHistory,
        ])
      ) {
        throw fail(
          'The bot needs View Channel, Send Messages, Embed Links and Read Message History in the publishing channel.',
          403,
        );
      }
    }
    return { guild, channel, policy };
  }
  async guild(guildId) {
    const client = this.hub.discord.client;
    if (!client?.isReady()) throw fail('Discord is reconnecting. Try again shortly.');
    if (!guildId) {
      if (!this.config.shareChannelId) throw fail('Choose a Discord server to post watch nights.');
      const channel = await this.request(() => client.channels.fetch(this.config.shareChannelId));
      if (!channel?.guildId || channel.type !== ChannelType.GuildText)
        throw fail('Choose a Discord server text channel the bot can access.');
      guildId = channel.guildId;
    }
    const guild = await this.fetchGuild(guildId);
    const member = await this.botMember(guild);
    if (member?.permissions && !member.permissions.has(PermissionFlagsBits.CreateEvents))
      throw fail('The bot needs Create Events in the Discord server.');
    return guild;
  }
  async targets(actor) {
    const client = this.hub.discord.client;
    const ready = !!client?.isReady();
    if (!ready) {
      return { configured: this.configured(), available: false, external: [], voice: [], text: [], legacy: false };
    }
    const legacyGuildId = await this.legacyShareGuildId();
    const isPrivileged = this.isPrivilegedActor(actor);
    const rawAccess = this.hub.access?.raw?.();
    let discordSubject;
    if (!isPrivileged && rawAccess?.checkGuildMember) {
      try {
        const accountId = this.events.store.account(actor.userId);
        discordSubject = this.events.registry
          .identities(accountId)
          .find(identity => identity.provider === 'discord' && identity.verified === 1)?.subject;
      } catch {
        discordSubject = undefined;
      }
    }
    const candidateIds = new Set(Object.keys(this.config.discordGuildDefaults || {}));
    if (legacyGuildId) candidateIds.add(legacyGuildId);
    const external = [];
    const voice = [];
    const text = [];
    let legacy = false;
    for (const guildId of candidateIds) {
      const policy = guildPolicy(this.config, guildId, { legacyShareGuildId: legacyGuildId });
      if (policy.excluded || !policy.configured) continue;
      if (!isPrivileged && rawAccess?.checkGuildMember) {
        if (!discordSubject) continue;
        const member = await rawAccess.checkGuildMember(guildId, discordSubject).catch(() => undefined);
        if (member !== true) continue;
      }
      let guild;
      try {
        guild = await this.fetchGuild(guildId);
      } catch {
        continue;
      }
      if (!guild || guild.available === false) continue;
      const me = await this.botMember(guild).catch(() => undefined);
      const canCreate = !me?.permissions || me.permissions.has(PermissionFlagsBits.CreateEvents);
      if (policy.legacy) legacy = true;
      if (policy.externalEvents && canCreate) {
        external.push({
          guildId,
          guildName: guild.name || guildId,
          legacy: !!policy.legacy,
        });
      }
      for (const cid of policy.voiceChannels) {
        if (!canCreate) continue;
        const ch = await this.fetchChannel(guild, cid).catch(() => undefined);
        if (!ch || ch.guildId !== guildId || ch.type !== ChannelType.GuildVoice) continue;
        const perms = typeof ch.permissionsFor === 'function' && me ? ch.permissionsFor(me) : null;
        if (perms && !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) continue;
        voice.push({
          guildId,
          guildName: guild.name || guildId,
          channelId: cid,
          channelName: ch.name || cid,
          isDefault: policy.defaultVoiceChannel === cid,
        });
      }
      for (const cid of policy.textChannels) {
        const ch = await this.fetchChannel(guild, cid).catch(() => undefined);
        if (!ch || ch.guildId !== guildId || ch.type !== ChannelType.GuildText) continue;
        const perms = typeof ch.permissionsFor === 'function' && me ? ch.permissionsFor(me) : null;
        if (
          perms &&
          !perms.has([
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.EmbedLinks,
            PermissionFlagsBits.ReadMessageHistory,
          ])
        )
          continue;
        text.push({
          guildId,
          guildName: guild.name || guildId,
          channelId: cid,
          channelName: ch.name || cid,
          isDefault: policy.defaultTextChannel === cid,
          legacy: !!policy.legacy,
        });
      }
    }
    return {
      configured: this.configured(),
      available: true,
      external,
      voice,
      text,
      legacy,
    };
  }
  location(record) {
    const longUrl = this.config.publicUrl + '/join/' + record.inviteCode;
    if (longUrl.length <= 100) return longUrl;
    return this.config.publicUrl + '/j/' + record.inviteCode;
  }
  // The room link tagged with the night's code. An External event's location allows 100
  // characters, so a server with a long public URL drops the tag there and its lost
  // creates fall back to matching by look-alike details.
  link(record, eventId, kind = 'external') {
    const base = this.location(record);
    const tagged = base + '?n=' + nightCode(eventId);
    return kind === 'voice' || tagged.length <= 100 ? tagged : base;
  }
  invite(record, eventId) {
    const url = this.link(record, eventId, 'external');
    if (url.length > 100)
      throw fail('Discord event locations allow at most 100 characters. This server needs a shorter public URL.', 400);
    return url;
  }
  // A Voice event carries both ways in: the channel's Activity invite and the room's own
  // link. External events already show the room link as their location.
  composeDescription(record, event, { kind = 'external', inviteUrl } = {}) {
    const hostText = stripManagedFooter(event.description || '').trim();
    const mystery = this.events.watch.roomState.mystery;
    const roomMystery = mystery.active(record, event);
    const lines = [];
    if (kind === 'voice') {
      const activity = this.activityUrl(event.discord?.guildId, event.discord?.channelId);
      if (activity) lines.push(DISCORD_LINE + activity);
      if (inviteUrl) lines.push(BROWSER_LINE + inviteUrl);
    }
    const queue = this.events.queue;
    const current = queue.current(record.id);
    const pending = queue.pending(record.id);
    if (roomMystery) {
      const hidden = [current, ...pending].filter(entry => entry && !entry.revealedAt);
      const shown = current?.revealedAt ? [current] : [];
      if (shown.length || hidden.length) {
        const parts = [];
        if (shown.length) parts.push(shown[0].title);
        if (hidden.length) {
          const mins = Math.round(hidden.reduce((sum, entry) => sum + (entry.duration || 0), 0) / 60);
          parts.push(
            `${hidden.length} ${hidden.length === 1 ? 'mystery title' : 'mystery titles'}` +
              (mins ? ` (${mins}m)` : ''),
          );
        }
        lines.push(LINEUP_LINE + parts.join(' · '));
      }
    } else {
      const all = [...(current ? [current] : []), ...pending];
      if (all.length) {
        const titles = all.slice(0, 3).map(entry => entry.title);
        const extra = all.length > 3 ? ` (+${all.length - 3} more)` : '';
        lines.push(LINEUP_LINE + titles.join(', ') + extra);
      }
    }
    if (!lines.length) return hostText.slice(0, 1000);
    const header = lines.join('\n').slice(0, 1000);
    const maxHost = Math.max(0, 1000 - DELIMITER.length - header.length);
    const boundedHost = hostText.length > maxHost ? hostText.slice(0, Math.max(0, maxHost - 1)) + '…' : hostText;
    return header + (boundedHost ? DELIMITER + boundedHost : '');
  }
  // One Activity invite per voice channel, kept and reused: it opens uburoom in that
  // channel, and uburoom picks the room from the channel (RoomEvents.resolveActivity).
  // It grants temporary membership, so someone who joins the server through a shared
  // link leaves it again when they leave voice. The bot cannot revoke invites; a server
  // manager can, and checkActivityInvites then makes a new one.
  activityKey(guildId, channelId) {
    return INVITE_KEY + guildId + ':' + channelId;
  }
  savedInvite(guildId, channelId) {
    if (!guildId || !channelId) return undefined;
    try {
      const saved = JSON.parse(this.events.registry.meta(this.activityKey(guildId, channelId)) || 'null');
      return saved?.code && saved.appId === this.config.clientId ? saved : undefined;
    } catch {
      return undefined;
    }
  }
  activityUrl(guildId, channelId) {
    const saved = this.savedInvite(guildId, channelId);
    return saved ? 'https://discord.gg/' + saved.code : undefined;
  }
  // Resolves to the channel's invite URL, or undefined when Discord refuses one (the
  // event then carries only the browser link); a refusal is tried again later.
  async ensureActivityInvite(guild, channelId, current) {
    if (!guild?.id || !channelId || !/^\d{17,20}$/.test(this.config.clientId || '')) return undefined;
    const existing = this.activityUrl(guild.id, channelId);
    if (existing) return existing;
    const key = this.activityKey(guild.id, channelId);
    if ((this.inviteFailures.get(key) || 0) > Date.now()) return undefined;
    if (!this.invites.has(key)) {
      const task = (async () => {
        try {
          const channel = await this.fetchChannel(guild, channelId);
          if (!channel || channel.type !== ChannelType.GuildVoice || typeof channel.createInvite !== 'function')
            return undefined;
          const invite = await this.request(
            () =>
              channel.createInvite({
                maxAge: 0,
                maxUses: 0,
                temporary: true,
                unique: true,
                targetType: InviteTargetType.EmbeddedApplication,
                targetApplication: this.config.clientId,
                reason: 'uburoom: opens watch nights in this voice channel',
              }),
            current,
          );
          if (!invite?.code) return undefined;
          this.events.store.healthy();
          this.events.registry.meta(
            key,
            JSON.stringify({ code: invite.code, appId: this.config.clientId, createdAt: Date.now() }),
          );
          this.inviteFailures.delete(key);
          return 'https://discord.gg/' + invite.code;
        } catch (error) {
          this.inviteFailures.set(key, Date.now() + INVITE_RETRY_MS);
          this.hub.logger?.warn?.(
            'Events',
            'Could not make a Discord Activity invite for voice channel ' +
              channelId +
              ': ' +
              (error?.message || error),
          );
          return undefined;
        } finally {
          this.invites.delete(key);
        }
      })();
      this.invites.set(key, task);
    }
    return this.invites.get(key);
  }
  // Forgets invites a server manager revoked, so the next sync makes new ones and
  // rewrites the events that carried them.
  async checkActivityInvites() {
    const client = this.hub.discord.client;
    if (!client?.isReady() || typeof client.fetchInvite !== 'function') return;
    for (const row of repositories(this.events.db).accounts.listMetaPrefix(INVITE_KEY + '%')) {
      let saved;
      try {
        saved = JSON.parse(row.value);
      } catch {
        saved = undefined;
      }
      if (!saved?.code) continue;
      try {
        await this.request(() => client.fetchInvite(saved.code));
      } catch (error) {
        if (error?.code !== 10006) continue;
        this.events.store.healthy();
        repositories(this.events.db).accounts.deleteMetaByKey(row.key);
      }
    }
  }
  placeholderCover() {
    this._placeholder ??= 'data:image/png;base64,' + fs.readFileSync(PLACEHOLDER_FILE).toString('base64');
    return this._placeholder;
  }
  // The cover is the lineup's first title (a backdrop, else its poster); a Mystery night,
  // an empty lineup or missing art shows the uburoom cover. image: undefined leaves
  // Discord's cover as it is, so an unchanged coverKey costs nothing.
  async fetchCover(record, event, actor, { previousCoverKey } = {}) {
    const placeholder = (coverKey = PLACEHOLDER_KEY) =>
      previousCoverKey === PLACEHOLDER_KEY
        ? { image: undefined, coverKey: PLACEHOLDER_KEY }
        : { image: this.placeholderCover(), coverKey };
    // A cover the host chose wins, even for a Mystery night.
    const own = this.events.covers.get(event.id);
    if (own) return { image: previousCoverKey === own.key ? undefined : own.image, coverKey: own.key };
    if (this.events.watch.roomState.mystery.active(record, event)) return placeholder();
    const queue = this.events.queue;
    const live = this.events.watch.rooms.get(record.id);
    const targetItem =
      (live && !live.closed && live.media
        ? { serverId: live.media.roomServerId, mediaId: live.media.id, type: live.media.type }
        : null) ||
      queue.current(record.id) ||
      queue.pending(record.id)[0];
    if (!targetItem || !targetItem.mediaId || targetItem.mediaId === 'demo') return placeholder();
    const coverKey = `${targetItem.serverId || ''}:${targetItem.mediaId}`;
    if (previousCoverKey && previousCoverKey === coverKey) return { image: undefined, coverKey };
    const unchanged = () => (previousCoverKey ? { image: undefined, coverKey: previousCoverKey } : placeholder(null));
    const media = { id: targetItem.mediaId, roomServerId: targetItem.serverId, type: targetItem.type };
    const people = [actor, ...[...(live?.viewers?.values() || [])].map(viewer => viewer.actor)].filter(Boolean);
    // Background art that just failed is not fetched again on every sync.
    if (!people.length && (this.coverFailures.get(coverKey) || 0) > Date.now()) return unchanged();
    // Someone asked: their access counts. A background refresh is the room's own work.
    const scopes = people.length
      ? [...new Map(people.map(person => [person.userId, person])).values()].slice(0, 2).map(person => async () => {
          if (person.watchCurrent && !(await person.watchCurrent())) return undefined;
          return this.events.watch.streamScope(person, media);
        })
      : [() => this.events.watch.catalogScope(undefined, targetItem.serverId, record.id)];
    for (const scope of scopes) {
      try {
        const art = await waitFor(
          (async () => {
            const provider = await scope();
            if (!provider?.artwork) return;
            return (
              (await provider.artwork(targetItem.mediaId, 'backdrop', targetItem.type).catch(() => undefined)) ||
              (await provider.artwork(targetItem.mediaId, 'poster', targetItem.type))
            );
          })(),
          AbortSignal.timeout(COVER_TIMEOUT_MS),
        );
        if (
          !art ||
          !COVER_TYPES.includes(art.type) ||
          !Buffer.isBuffer(art.bytes) ||
          art.bytes.length > COVER_MAX_BYTES
        )
          continue;
        this.coverFailures.delete(coverKey);
        return { image: `data:${art.type};base64,${art.bytes.toString('base64')}`, coverKey };
      } catch {
        /* Missing or timed-out cover art never blocks event publication. */
      }
    }
    if (!people.length) this.coverFailures.set(coverKey, Date.now() + COVER_RETRY_MS);
    return unchanged();
  }
  owned(remote) {
    const botId = this.hub.discord.client?.user?.id;
    return (
      !!botId &&
      remote.creatorId === botId &&
      [GuildScheduledEventEntityType.External, GuildScheduledEventEntityType.Voice].includes(remote.entityType)
    );
  }
  url(discord) {
    return discord?.eventId ? `https://discord.com/events/${discord.guildId}/${discord.eventId}` : undefined;
  }
  // Discord edits flow back into the uburoom event; a missing count keeps the last one.
  merge(event, remote) {
    const kind = remote.entityType === GuildScheduledEventEntityType.Voice ? 'voice' : 'external';
    return {
      ...event,
      title: remote.name,
      description: stripManagedFooter(remote.description || ''),
      start: iso(remote.scheduledStartTimestamp),
      end: iso(remote.scheduledEndTimestamp),
      discord: {
        ...event.discord,
        ...(kind === 'voice' || event.discord?.kind ? { kind } : {}),
        ...(remote.channelId ? { channelId: remote.channelId } : {}),
        eventId: remote.id,
        status: remote.status,
        invite: remote.entityMetadata?.location || event.discord?.invite,
        ...(Number.isSafeInteger(remote.userCount) ? { interested: remote.userCount } : {}),
      },
    };
  }
  async remote(guild, discord) {
    const remote = await this.request(() =>
      guild.scheduledEvents.fetch({ guildScheduledEvent: discord.eventId, force: true, withUserCount: true }),
    );
    if (!this.owned(remote)) throw fail('This event is no longer managed by uburoom.', 409);
    return remote;
  }
  list(guild, { coalesce = false } = {}) {
    const fetch = () => this.request(() => guild.scheduledEvents.fetch({ cache: false, withUserCount: true }));
    if (!coalesce) return fetch();
    const pending = this.lists.get(guild.id);
    if (pending) return pending;
    const request = fetch();
    const clear = () => {
      if (this.lists.get(guild.id) === request) this.lists.delete(guild.id);
    };
    this.lists.set(guild.id, request);
    request.then(clear, clear);
    return request;
  }
  tagged(remote, eventId) {
    return this.owned(remote) && tagOf(remote) === nightCode(eventId);
  }
  // Finds the event a create whose reply was lost made. Events carrying this night's code
  // are all its own: the oldest live one is kept and the rest are duplicates from a retried
  // create. An event without any code (posted before codes, or from a server whose public
  // URL is too long for one) is matched only by its exact details; extra look-alikes are
  // left alone, since they might belong to another night.
  matchOutcome(remotes, event, { description, inviteUrl, code } = {}) {
    const owned = [...remotes.values()].filter(remote => this.owned(remote));
    const night = code || (event.id ? nightCode(event.id) : undefined);
    const tagged = night ? owned.filter(remote => tagOf(remote) === night) : [];
    if (tagged.length) {
      const live = tagged.filter(remote => !ENDED.includes(remote.status)).sort(oldest);
      const [match = tagged.sort(oldest)[0], ...duplicates] = live;
      return { match, duplicates };
    }
    const kind = event.discord?.kind || (event.discord?.channelId ? 'voice' : 'external');
    const expectedEntityType =
      kind === 'voice' ? GuildScheduledEventEntityType.Voice : GuildScheduledEventEntityType.External;
    const expectedDescription = description ?? event.description ?? '';
    const expectedLocation = inviteUrl ?? event.discord?.invite;
    const found = owned.filter(remote => {
      if (tagOf(remote) || remote.entityType !== expectedEntityType) return false;
      if (remote.name !== event.title) return false;
      if ((remote.description || '') !== expectedDescription) return false;
      if (remote.scheduledStartTimestamp !== Date.parse(event.start)) return false;
      if (remote.scheduledEndTimestamp !== Date.parse(event.end)) return false;
      if (kind === 'voice') return remote.channelId === event.discord?.channelId;
      return remote.entityMetadata?.location === expectedLocation;
    });
    return { match: found.sort(oldest)[0], duplicates: [] };
  }
  create(guild, event, current, { description, image } = {}) {
    const kind = event.discord?.kind || (event.discord?.channelId ? 'voice' : 'external');
    const payload = {
      name: event.title,
      description: (description ?? event.description) || undefined,
      scheduledStartTime: event.start,
      scheduledEndTime: event.end,
      privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
      ...(image ? { image } : {}),
      ...(kind === 'voice'
        ? {
            entityType: GuildScheduledEventEntityType.Voice,
            channel: event.discord.channelId,
          }
        : {
            entityType: GuildScheduledEventEntityType.External,
            entityMetadata: { location: event.discord.invite },
          }),
    };
    return this.request(() => guild.scheduledEvents.create(payload), current);
  }
  edit(guild, event, current, { description, image } = {}) {
    const kind = event.discord?.kind || (event.discord?.channelId ? 'voice' : 'external');
    const payload = {
      name: event.title,
      description: description ?? event.description,
      scheduledStartTime: event.start,
      scheduledEndTime: event.end,
      ...(image !== undefined ? { image } : {}),
      ...(kind === 'voice'
        ? { channel: event.discord.channelId }
        : { entityMetadata: { location: event.discord.invite } }),
    };
    return this.request(() => guild.scheduledEvents.edit(event.discord.eventId, payload), current);
  }
  relocate(guild, discord, invite, description, image) {
    const payload = {
      ...(discord.kind === 'voice' ? {} : { entityMetadata: { location: invite } }),
      ...(description !== undefined ? { description } : {}),
      ...(image !== undefined ? { image } : {}),
    };
    return this.request(
      () => guild.scheduledEvents.edit(discord.eventId, payload),
      () => !this.events.stopped,
    );
  }
  async activate(guild, discord, current) {
    const remote = await this.remote(guild, discord);
    if (remote.status === GuildScheduledEventStatus.Active || ENDED.includes(remote.status)) return remote;
    return this.request(
      () => guild.scheduledEvents.edit(discord.eventId, { status: GuildScheduledEventStatus.Active }),
      current,
    );
  }
  async complete(guild, discord, current) {
    let remote;
    try {
      remote = await this.remote(guild, discord);
    } catch (error) {
      if (error.code === 10070) return { id: discord.eventId, status: GuildScheduledEventStatus.Canceled };
      throw error;
    }
    if (ENDED.includes(remote.status)) return remote;
    const status =
      remote.status === GuildScheduledEventStatus.Active
        ? GuildScheduledEventStatus.Completed
        : GuildScheduledEventStatus.Canceled;
    return this.request(() => guild.scheduledEvents.edit(discord.eventId, { status }), current);
  }
  // Ends Discord's copy; an event Discord already removed counts as ended.
  async cancel(guild, discord, current) {
    let remote;
    try {
      remote = await this.remote(guild, discord);
    } catch (error) {
      if (error.code !== 10070) throw error;
    }
    if (remote && !ENDED.includes(remote.status)) {
      const status =
        remote.status === GuildScheduledEventStatus.Active
          ? GuildScheduledEventStatus.Completed
          : GuildScheduledEventStatus.Canceled;
      await this.request(() => guild.scheduledEvents.edit(discord.eventId, { status }), current);
    }
  }
  ended(remote) {
    return !remote || !this.owned(remote) || ENDED.includes(remote.status);
  }
  scheduled(remote) {
    return remote.status === GuildScheduledEventStatus.Scheduled;
  }
  close() {
    this.lifetime.abort();
    this.lists.clear();
  }
}
module.exports = { DiscordEventSync, stripManagedFooter, nightCode };
