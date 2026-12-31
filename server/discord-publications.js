'use strict';
const { repositories } = require('./repositories');
const { randomBytes } = require('node:crypto');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { discordRequest, retryDelay } = require('./discord-request');
const { waitFor } = require('./operation');
const { MYSTERY_TITLE } = require('./room-mystery');
const { titleArt } = require('./room-card');
const { COVER, seconds } = require('./invite-card');
const { hasAnyDestination } = require('./discord-policy');

const fail = (message, status = 503) => Object.assign(new Error(message), { status });
const PREFIX = 'discordPublication:';
const clean = (value, length = 256) =>
  String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, length);
const markdown = (value, length = 256) => clean(value, length).replace(/([\\`*_{}\[\]()<>#+.!|~])/g, '\\$1');
const MAX_BACKOFF_MS = 5 * 60000;

// Discord is a projection of room state. It never participates in the playback
// tick or owns entry/media authorization. Persist card identities and pending
// moves/cleanups in SQLite (watch_discord_publications), including uncertain create receipts.
class DiscordPublications {
  constructor(watch, registry) {
    this.watch = watch;
    this.hub = watch.hub;
    this.config = this.hub.config;
    this.registry = registry;
    this.records = new Map();
    this.detached = new Map();
    this.lanes = new Map();
    this.sent = new Map();
    this.errors = new Map();
    this.retries = new Map();
    this.lifetime = new AbortController();
    this.posters = new Map();
    this.posterAttempts = new Map();
    this.attachedClients = new WeakSet();
    this.loadStored();
    this.timer = setInterval(() => {
      void this.reconcile();
    }, 5000);
    this.timer.unref();
  }
  loadStored() {
    const repo = repositories(this.registry.db);
    const rows = repo.rooms.listAllPublications().filter(row => row.kind === 'card');
    for (const row of rows) {
      const value = this.fromRow(row);
      if (!value) continue;
      if (row.roomId && !row.pendingOp?.startsWith('delete')) this.records.set(row.roomId, value);
      else this.detached.set(row.id, { rowId: row.id, ...value });
    }
    // Migrate legacy meta-stored card records once on startup.
    const legacy = repo.accounts.listMetaPrefix(PREFIX + '%');
    if (legacy.length) {
      this.registry.transaction(() => {
        for (const entry of legacy) {
          const roomId = entry.key.slice(PREFIX.length);
          if (!this.records.has(roomId)) {
            const parsed = JSON.parse(entry.value);
            this.records.set(roomId, parsed);
            this.writeRow(roomId, parsed);
          }
          repo.accounts.deleteMetaByKey(entry.key);
        }
      });
    }
  }
  fromRow(row) {
    if (!row) return undefined;
    const confirmed = row.confirmed ? JSON.parse(row.confirmed) : null;
    const intended = row.intended ? JSON.parse(row.intended) : null;
    const previous = row.previous ? JSON.parse(row.previous) : null;
    return {
      ...(intended || {}),
      ...(confirmed || {}),
      ...(previous ? { previous } : {}),
      state: row.state,
      pendingOp: row.pendingOp || null,
      attempts: row.attempts || 0,
      nextRetryAt: row.nextRetryAt || 0,
      lastError: row.lastError || undefined,
      dualExists: !!(previous?.messageId && confirmed?.messageId),
    };
  }
  writeRow(id, value, { detachedId } = {}) {
    const repo = repositories(this.registry.db).rooms;
    const rowId = detachedId || 'card:' + id;
    if (!value) {
      repo.deletePublicationById(rowId);
      return;
    }
    const confirmed = value.messageId
      ? {
          guildId: value.guildId,
          channelId: value.channelId,
          channelName: value.channelName,
          messageId: value.messageId,
          active: !!value.active,
          remove: !!value.remove,
          preview: value.preview,
          nonce: value.nonce,
        }
      : null;
    const intended = {
      guildId: value.guildId,
      channelId: value.channelId,
      channelName: value.channelName,
      active: !!value.active,
      remove: !!value.remove,
      nonce: value.nonce,
      preview: value.preview,
    };
    const state =
      value.state ||
      (value.pendingOp === 'cleanup_previous'
        ? 'move_pending'
        : value.remove
          ? 'deleting'
          : value.messageId
            ? 'confirmed'
            : 'pending');
    repo.upsertPublication(
      rowId,
      'card',
      detachedId ? null : id,
      null,
      value.actorId || null,
      state,
      value.guildId || null,
      value.messageId || null,
      JSON.stringify(intended),
      confirmed ? JSON.stringify(confirmed) : null,
      value.previous ? JSON.stringify(value.previous) : null,
      null,
      null,
      value.pendingOp || (value.remove ? 'delete_card' : null),
      value.attempts || 0,
      value.nextRetryAt || 0,
      value.lastError || null,
      Date.now(),
    );
  }
  getRecord(id) {
    try {
      return this.watch.roomState.store.get(id);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  async save(id, value) {
    this.watch.roomState.store.healthy();
    if (value) {
      this.records.set(id, value);
      this.writeRow(id, value);
    } else {
      this.records.delete(id);
      this.sent.delete(id);
      this.errors.delete(id);
      this.retries.delete(id);
      this.posters.delete(id);
      this.posterAttempts.delete(id);
      this.writeRow(id, undefined);
    }
    await this.registry.flush();
  }
  attachClient(client) {
    if (!client || this.attachedClients.has(client)) return;
    this.attachedClients.add(client);
    if (typeof client.on === 'function') {
      const trigger = () => {
        if (!this.stopped) void this.reconcile();
      };
      client.on('ready', trigger);
      client.on('shardResume', trigger);
    }
  }
  lane(id, action) {
    const previous = this.lanes.get(id) || Promise.resolve();
    const task = previous.catch(() => {}).then(action);
    this.lanes.set(id, task);
    task
      .finally(() => {
        if (this.lanes.get(id) === task) this.lanes.delete(id);
      })
      .catch(() => {});
    return task;
  }
  async channel(channelId, guildId) {
    const client = this.hub.discord.client;
    if (!client?.isReady()) throw fail('Discord is unavailable. Try again when the bot reconnects.');
    if (!channelId) throw fail('Discord publishing is unavailable. Try again shortly.');
    const channel = await client.channels.fetch(channelId);
    if (!channel?.guildId || (guildId && channel.guildId !== guildId) || channel.type !== ChannelType.GuildText)
      throw fail('Choose a Discord server text channel the bot can access.');
    const permissions = channel.permissionsFor?.(client.user);
    if (
      permissions &&
      !permissions.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.ReadMessageHistory,
      ])
    ) {
      throw fail(
        'The bot needs View Channel, Send Messages, Embed Links and Read Message History in the publishing channel.',
      );
    }
    return channel;
  }
  async resolveTarget(actor, args) {
    const discordSync = this.watch.events?.discord;
    if (args?.guildId && args?.channelId) {
      if (discordSync) {
        const { channel } = await discordSync.authorizeDestination(actor, {
          kind: 'text',
          guildId: args.guildId,
          channelId: args.channelId,
        });
        return channel;
      }
      return this.channel(args.channelId, args.guildId);
    }
    if (discordSync) {
      const available = await discordSync.targets(actor);
      const chosen =
        available.text.find(ch => ch.isDefault) || (available.text.length === 1 ? available.text[0] : undefined);
      if (chosen) {
        const { channel } = await discordSync.authorizeDestination(actor, {
          kind: 'text',
          guildId: chosen.guildId,
          channelId: chosen.channelId,
        });
        return channel;
      }
      if (available.text.length > 1) throw fail('Choose a Discord text channel to publish to.', 400);
    }
    throw fail('Discord room publishing is not configured.');
  }
  preview(record) {
    const room = this.watch.rooms.get(record.id),
      recovering = this.watch.roomState.recoveries.has(record.id);
    const live = !!room && !room.closed;
    const night = this.nightPost(room);
    const cards = this.watch.cards,
      card = cards.describe(record);
    // A posted card is public: under Mystery it shows a title only once its start revealed it.
    const mystery = this.watch.roomState.mystery,
      masked =
        mystery.active(record, live ? mystery.night(record.id, { room }) : null) &&
        (!live || !room.media || mystery.currentHidden(room));
    return {
      name: live ? card.name : record.name,
      title: masked
        ? (live && room.media) || (recovering && record.bookmark)
          ? MYSTERY_TITLE
          : 'Nothing selected'
        : live
          ? room.media?.title || 'Nothing selected'
          : recovering
            ? record.bookmark?.title || 'Nothing selected'
            : 'Nothing selected',
      subtitle: live && !masked ? room.media?.subtitle || '' : '',
      status:
        !live && !recovering
          ? 'Closed'
          : !live ||
              room.frozen ||
              room.transition ||
              !room.media ||
              room.media.unavailable ||
              room.state.waitingForReady
            ? 'Waiting'
            : room.state.paused
              ? 'Paused'
              : 'Playing',
      viewers: room ? cards.viewers(room) : 0,
      visibility: record.visibility,
      revision: record.revision,
      epoch: room?.epoch,
      invite: this.config.publicUrl + '/join/' + record.inviteCode,
      ...(live
        ? {
            card: {
              state: card.state,
              title: card.title,
              subtitle: card.subtitle,
              startedAt: card.startedAt,
            },
          }
        : {}),
      posterUrl: this.posterUrl(record.id),
      ...(night ? { night } : {}),
    };
  }
  // A room open for a night that is on Discord posts that event: Discord shows its own card
  // for the link (cover, time, Interested), and the post adds the two ways in.
  nightPost(room) {
    const events = this.watch.events;
    if (!room || room.closed || !room.night || !events) return undefined;
    const event = events.get(room.night);
    const discord = event?.discord;
    if (!discord?.eventId || discord.failed) return undefined;
    const voice = (discord.kind || (discord.channelId ? 'voice' : 'external')) === 'voice';
    return {
      title: event.title,
      eventUrl: events.discord.url(discord),
      ...(voice && events.discord.activityUrl(discord.guildId, discord.channelId)
        ? { activityUrl: events.discord.activityUrl(discord.guildId, discord.channelId) }
        : {}),
    };
  }
  // The picture its public card shows now: the night's own cover, else the title's (server/room-card.js).
  art(id) {
    const record = this.getRecord(id),
      room = this.watch.rooms.get(id);
    if (!record || !room || room.closed) return undefined;
    const card = this.watch.cards.describe(record);
    // Between titles the post shows the night's own cover or uburoom's, not the next title's picture.
    return card.art?.cover || room.media ? card.art : undefined;
  }
  posterUrl(id) {
    const poster = this.posters.get(id);
    return poster && poster.key === this.art(id)?.key
      ? this.config.publicUrl + '/api/watch/shared-poster/' + id + '/' + poster.token
      : undefined;
  }
  posterResource(id, token) {
    const publication = this.records.get(id),
      poster = this.posters.get(id);
    if (
      this.stopped ||
      !publication?.active ||
      publication.remove ||
      !poster ||
      poster.token !== token ||
      poster.key !== this.art(id)?.key
    )
      return;
    return { bytes: poster.bytes, type: poster.type };
  }
  async refreshPoster(id, actor) {
    const room = this.watch.rooms.get(id),
      source = this.art(id),
      key = source?.key;
    if (!key) {
      this.posters.delete(id);
      return;
    }
    if (this.posters.get(id)?.key === key) return;
    this.posters.delete(id);
    const keep = art => this.posters.set(id, { key, token: randomBytes(24).toString('hex'), ...art });
    if (source.cover) {
      keep({ bytes: source.cover.bytes, type: source.cover.type });
      return;
    }
    const attempted = this.posterAttempts.get(id);
    if (attempted?.key === key && Date.now() < attempted.retryAt) return;
    this.posterAttempts.set(id, { key, retryAt: Date.now() + 30000 });
    const candidates = [actor, ...[...(room.viewers?.values() || [])].map(viewer => viewer.actor)].filter(Boolean);
    for (const person of [...new Map(candidates.map(candidate => [candidate.userId, candidate])).values()].slice(
      0,
      2,
    )) {
      try {
        const art = await waitFor(
          (async () => {
            if ((person.watchCurrent && !(await person.watchCurrent())) || !(await this.watch.canView(room, person)))
              return;
            const provider = await this.watch.streamScope(person, room.media);
            return titleArt(provider, source, () => this.watch.canView(room, person));
          })(),
          AbortSignal.timeout(2500),
        );
        if (!art) continue;
        if (this.stopped || this.watch.rooms.get(id) !== room || this.art(id)?.key !== key) return;
        keep({ bytes: art.bytes, type: art.type });
        return;
      } catch {
        /* Missing artwork does not prevent publishing or playback. */
      }
    }
  }
  payload(preview, closed = false) {
    const link = (label, url) => ({ type: 2, style: 5, label, url });
    if (preview.night) {
      return {
        content: preview.night.eventUrl,
        allowedMentions: { parse: [] },
        embeds: [],
        components: closed
          ? []
          : [
              {
                type: 1,
                components: [
                  ...(preview.night.activityUrl ? [link('Watch in Discord', preview.night.activityUrl)] : []),
                  link('Watch in browser', preview.invite),
                ],
              },
            ],
      };
    }
    const card = preview.card || {};
    const upNext = ['starting', 'next'].includes(card.state);
    const image = preview.posterUrl || (upNext ? this.config.publicUrl + COVER : undefined);
    return {
      content: '',
      allowedMentions: { parse: [] },
      embeds: [
        {
          title: clean(preview.name),
          color: closed ? 0x7b7f8a : 0xff9954,
          description: (closed ? this.endedLines(preview) : this.liveLines(preview, card, upNext))
            .filter(Boolean)
            .join('\n'),
          ...(!closed && image ? { image: { url: image } } : {}),
        },
      ],
      components: closed
        ? []
        : [
            {
              type: 1,
              components: [link('Watch in browser', preview.invite)],
            },
          ],
    };
  }
  liveLines(preview, card, upNext) {
    const viewers = preview.viewers + (preview.viewers === 1 ? ' viewer' : ' viewers');
    // A room waiting to be reopened after a restart has only its saved title.
    const title = card.title || (preview.title === 'Nothing selected' ? '' : preview.title);
    const status =
      card.state === 'playing'
        ? card.startedAt
          ? `Started <t:${seconds(card.startedAt)}:R>`
          : 'Playing'
        : { paused: 'Paused', starting: 'Starting soon' }[card.state] || (title ? 'Waiting' : 'Nothing playing yet');
    return [
      title && `**${upNext ? 'Up next: ' : ''}${markdown(title)}**`,
      markdown(card.subtitle),
      status + ' · ' + viewers,
    ];
  }
  endedLines({ endedAt, watched }) {
    return [
      endedAt ? `**Ended <t:${seconds(endedAt)}:R>**` : '**Ended**',
      watched ? 'Watched ' + markdown(clean(watched, 700), 700) : '',
    ];
  }
  since(room) {
    const startedAt = this.watch.cards.describe(this.getRecord(room.roomId)).startedAt;
    return Math.min(Date.now(), startedAt || Infinity);
  }
  // What a post keeps once its room closes. It is saved, so later edits and restarts say the same.
  ended(id, publication) {
    if (!publication.active) return publication;
    const { since, ...preview } = publication.preview || {};
    const watched = since && this.getRecord(id) ? this.watch.cards.watched(id, since) : '';
    return { ...publication, active: false, preview: { ...preview, endedAt: Date.now(), watched } };
  }
  async summary(id, actor) {
    const record = this.getRecord(id);
    if (!record) throw fail('Room unavailable', 404);
    const publication = this.records.get(id),
      canManage = this.hub.authorize(actor, record, 'room.host').ok;
    const targets = canManage && this.watch.events?.discord ? await this.watch.events.discord.targets(actor) : null;
    const hasConfigured = !!publication || hasAnyDestination(this.config);
    const value = {
      invite: {
        code: record.inviteCode,
        url: this.config.publicUrl + '/join/' + record.inviteCode,
        visibility: record.visibility,
        defaultRoom: this.watch.roomState.isDefault(record.id),
        guestsAllowed: Boolean(this.hub.guestsEnabled?.() && record.allowGuests),
        signInRequired: Boolean(this.config.guests?.requireSignIn),
        viewersControl: !!(record.permissions?.viewer?.playPause && record.permissions.viewer.chooseMedia),
      },
      preview: this.preview(record),
      canManage,
      configured: hasConfigured,
      canPublish: Boolean(targets && targets.text.length > 0),
      published: !!publication?.active,
      hasPost: !!publication?.messageId,
      removing: !!publication?.remove,
      uncertain: !!publication && !publication.messageId,
      movePending: !!(publication?.previous && publication?.state === 'move_pending'),
      dualExists: !!publication?.dualExists,
      guildId: publication?.guildId,
      channelId: publication?.channelId,
      messageUrl: publication?.messageId
        ? `https://discord.com/channels/${publication.guildId}/${publication.channelId}/${publication.messageId}`
        : undefined,
    };
    if (!canManage)
      return {
        ...value,
        messageUrl: undefined,
        published: false,
        hasPost: false,
        removing: false,
        uncertain: false,
        movePending: false,
        dualExists: false,
      };
    if (targets) value.targets = targets.text;
    if (publication?.channelName) value.channelName = publication.channelName;
    if (publication) {
      try {
        value.channelName = (await this.channel(publication.channelId, publication.guildId)).name;
        value.available = true;
      } catch (error) {
        value.available = false;
        value.error = this.safeError(error);
      }
    } else if (targets) {
      value.available = targets.available && targets.text.length > 0;
      const def = targets.text.find(t => t.isDefault) || targets.text[0];
      if (def) value.channelName = def.channelName;
    }
    if (this.errors.has(id)) value.error = this.errors.get(id);
    else if (publication?.lastError && publication?.state === 'move_pending') value.error = publication.lastError;
    return value;
  }
  safeError(error, subject = 'room post') {
    const wait = retryDelay(error);
    if (wait) return `Discord is busy. Try again in ${Math.max(1, Math.ceil(wait / 1000))} seconds.`;
    return error?.status && error.status < 500 && error.message && !error.code
      ? error.message
      : error?.status === 503
        ? error.message
        : `Discord could not update the ${subject}. Check the bot and permissions, then try again.`;
  }
  async check(room, actor, ticket, target) {
    if (actor.watchCurrent && !(await actor.watchCurrent())) throw fail('Room access changed.', 403);
    const id = room.roomId;
    let media;
    do {
      if (this.watch.rooms.get(id) !== room || room.closed) throw fail('This room is closed.', 409);
      if (this.stopped || this.watch.shuttingDown || !this.hub.current(ticket))
        throw fail('Publishing timed out. Try again.', 409);
      media = room.media;
      const allowed = await this.watch.canView(room, actor);
      if (media === room.media && !allowed) throw fail('Room access changed.', 403);
    } while (media !== room.media);
    const record = this.getRecord(id);
    if (this.watch.rooms.get(id) !== room || room.closed || !record) throw fail('This room is closed.', 409);
    if (this.stopped || this.watch.shuttingDown || !this.hub.current(ticket))
      throw fail('Publishing timed out. Try again.', 409);
    if (!this.hub.authorize(actor, record, 'room.host').ok)
      throw fail('Only room hosts can publish or remove the post.', 403);
    if (target && this.watch.events?.discord) {
      await this.watch.events.discord.authorizeDestination(actor, {
        kind: 'text',
        guildId: target.guildId,
        channelId: target.channelId,
      });
    }
    return record;
  }
  async cleanupPrevious(id, publication) {
    if (!publication?.previous?.messageId) return true;
    const prev = publication.previous;
    try {
      const prevChannel = await this.channel(prev.channelId, prev.guildId);
      await discordRequest(() => prevChannel.messages.delete(prev.messageId), {
        current: () => !this.stopped,
        signal: this.lifetime.signal,
      });
    } catch (error) {
      if (error.code !== 10008) {
        const wait = retryDelay(error) || Math.min(MAX_BACKOFF_MS, 5000 * 2 ** Math.min(publication.attempts || 0, 6));
        await this.save(id, {
          ...publication,
          state: 'move_pending',
          pendingOp: 'cleanup_previous',
          dualExists: true,
          attempts: (publication.attempts || 0) + 1,
          nextRetryAt: Date.now() + wait,
          lastError: 'The old room card could not be removed yet; retrying cleanup.',
        });
        return false;
      }
    }
    const { previous: _removed, dualExists: _dual, ...rest } = publication;
    await this.save(id, {
      ...rest,
      state: 'confirmed',
      pendingOp: null,
      attempts: 0,
      nextRetryAt: 0,
      lastError: undefined,
    });
    return true;
  }
  async command(room, action, actor, ticket, args = {}) {
    if (!room || room.closed) throw fail('This room is closed.', 409);
    const id = room.roomId;
    return this.lane(id, async () => {
      await this.check(room, actor, ticket);
      let publication = this.records.get(id);
      if (action === 'room.unpublish') {
        if (!publication) return { status: 'applied', message: 'Room post removed.' };
        publication = { ...publication, active: false, remove: true, pendingOp: 'delete_card' };
        await this.save(id, publication);
        await this.update(id);
        return { status: 'applied', message: 'Room post removed.' };
      }
      const channel = await this.resolveTarget(actor, args);
      const target = { guildId: channel.guildId, channelId: channel.id };
      await this.check(room, actor, ticket, target);
      if (publication && !publication.messageId) {
        if (publication.channelId === channel.id && publication.guildId === channel.guildId) {
          await this.recoverReceipt(id, channel);
          publication = this.records.get(id);
        }
        if (!publication?.messageId)
          throw fail(
            'The previous post could not be confirmed. Check Discord before retrying; no duplicate was posted.',
            409,
          );
      }
      const moving =
        Boolean(publication?.messageId) &&
        (publication.channelId !== channel.id || publication.guildId !== channel.guildId);
      if (moving && publication.previous?.messageId) {
        const cleaned = await this.cleanupPrevious(id, publication);
        publication = this.records.get(id);
        if (!cleaned) throw fail('Wait for the previous room card move cleanup to finish before moving again.', 409);
      }
      await this.watch.cards.prepare(id);
      await this.refreshPoster(id, actor);
      // When its evening began, so the closed post can say what was watched.
      const since = (publication?.active && publication.preview?.since) || this.since(room);
      let preview = this.preview(await this.check(room, actor, ticket, target));
      const latestPayload = () => {
        preview = this.preview(this.getRecord(id));
        return this.payload(preview);
      };
      if (publication?.messageId && !moving) {
        try {
          await discordRequest(() => channel.messages.edit(publication.messageId, latestPayload()), {
            current: () => this.check(room, actor, ticket, target),
            signal: this.lifetime.signal,
          });
        } catch (error) {
          if (error.code === 10008) await this.save(id, undefined);
          throw error;
        }
        await this.save(id, {
          ...publication,
          preview: { ...preview, since },
          active: true,
          remove: false,
          channelName: channel.name,
          state: publication.previous ? 'move_pending' : 'confirmed',
          pendingOp: publication.previous ? 'cleanup_previous' : null,
        });
        this.sent.set(id, JSON.stringify(this.payload(preview)));
      } else {
        const previousSnapshot = moving
          ? {
              guildId: publication.guildId,
              channelId: publication.channelId,
              channelName: publication.channelName,
              messageId: publication.messageId,
            }
          : undefined;
        const actorId = this.watch.roomState.store.account(actor.userId);
        const nextPub = {
          guildId: channel.guildId,
          channelId: channel.id,
          channelName: channel.name,
          actorId,
          active: true,
          remove: false,
          nonce: randomBytes(12).toString('hex'),
          preview: { ...preview, since },
          state: moving ? 'move_pending' : 'pending',
          pendingOp: moving ? 'move_create' : 'create',
          ...(previousSnapshot ? { previous: previousSnapshot } : {}),
        };
        await this.save(id, nextPub);
        try {
          await this.check(room, actor, ticket, target);
        } catch (error) {
          await this.save(id, previousSnapshot ? publication : undefined);
          throw error;
        }
        try {
          const message = await discordRequest(
            () => channel.send({ ...latestPayload(), nonce: nextPub.nonce, enforceNonce: true }),
            {
              current: () => this.check(room, actor, ticket, target),
              signal: this.lifetime.signal,
            },
          );
          const created = {
            ...nextPub,
            preview: { ...preview, since },
            messageId: message.id,
            state: previousSnapshot ? 'move_pending' : 'confirmed',
            pendingOp: previousSnapshot ? 'cleanup_previous' : null,
            dualExists: !!previousSnapshot,
          };
          await this.save(id, created);
          this.sent.set(id, JSON.stringify(this.payload(preview)));
          if (previousSnapshot) {
            await this.cleanupPrevious(id, created);
          }
        } catch (error) {
          if (error.status >= 400 && error.status < 500) {
            await this.save(id, previousSnapshot ? publication : undefined);
          }
          throw error;
        }
      }
      if (room.closed || this.watch.rooms.get(id) !== room) {
        const value = this.records.get(id);
        if (value) await this.save(id, this.ended(id, value));
        await this.update(id);
        throw fail('The room closed while publishing. Its post is now closed.', 409);
      }
      this.errors.delete(id);
      this.retries.delete(id);
      const finalPub = this.records.get(id);
      return {
        status: 'applied',
        message:
          finalPub?.state === 'move_pending'
            ? 'Room published to new channel; finishing removal of the old card.'
            : 'Room published to Discord.',
      };
    }).catch(error => {
      throw fail(this.safeError(error), error.status || 503);
    });
  }
  async autoPublishForNight(record, event) {
    const target = event?.cardTarget;
    if (!target?.autoPublish || !target.guildId || !target.channelId || !event.autoPublishActorId) return;
    const room = this.watch.rooms.get(record.id);
    if (!room || room.closed) return;
    const actor = { userId: event.autoPublishActorId };
    if (!this.hub.authorize(actor, record, 'room.host').ok) return;
    const ticket = {
      kind: 'service',
      roomId: record.id,
      actor,
      action: 'room.publish',
      deadline: Date.now() + 12000,
      adminEpoch: this.hub.adminEpoch,
    };
    try {
      await this.command(room, 'room.publish', actor, ticket, {
        guildId: target.guildId,
        channelId: target.channelId,
      });
    } catch (error) {
      this.recordError(record.id, error);
      this.hub.logger?.warn?.(
        'Discord',
        'Could not post watch night ' + event.id + ' at showtime: ' + (error?.message || error),
      );
    }
  }
  // The post when a night is scheduled: its Discord event link alone, so Discord shows the event's own
  // card. Checked like any post: the night's poster still hosts the room and may post in that channel.
  // Returns the message ID.
  async announceNight(record, event) {
    const target = event.cardTarget,
      url = this.watch.events?.discord?.url(event.discord);
    if (!url || !target?.guildId || !target.channelId || !event.autoPublishActorId)
      throw fail('This watch night has nothing to post.', 409);
    const actor = { userId: event.autoPublishActorId };
    if (!this.hub.authorize(actor, record, 'room.host').ok)
      throw fail('Whoever chose this post no longer hosts the room.', 403);
    const { channel } = await this.watch.events.discord.authorizeDestination(actor, {
      kind: 'text',
      guildId: target.guildId,
      channelId: target.channelId,
    });
    const message = await discordRequest(() => channel.send({ content: url, allowedMentions: { parse: [] } }));
    return message.id;
  }
  async removeSaved(id, actor, ticket) {
    return this.lane(id, async () => {
      if (actor.watchCurrent && !(await actor.watchCurrent())) throw fail('Room access changed.', 403);
      const record = this.getRecord(id);
      if (this.stopped || !record || !this.hub.current(ticket)) throw fail('Room changed or command expired.', 409);
      if (!this.hub.authorize(actor, record, 'room.host').ok) throw fail('Only room hosts can remove the post.', 403);
      const publication = this.records.get(id);
      if (publication) {
        await this.save(id, { ...publication, active: false, remove: true, pendingOp: 'delete_card' });
        await this.update(id, false, async () => {
          if (actor.watchCurrent && !(await actor.watchCurrent())) return false;
          const current = this.getRecord(id);
          return (
            !this.stopped && !!current && this.hub.current(ticket) && this.hub.authorize(actor, current, 'room.host').ok
          );
        });
      }
      return { status: 'applied', message: 'Room post removed.' };
    }).catch(error => {
      throw fail(this.safeError(error), error.status || 503);
    });
  }
  async deleteDetached(detachedId, entry) {
    try {
      const channel = await this.channel(entry.channelId, entry.guildId);
      if (!entry.messageId && entry.nonce) {
        const messages = await channel.messages.fetch({ limit: 100 });
        const found = [...messages.values()].find(
          message => message.author?.id === this.hub.discord.client.user.id && String(message.nonce) === entry.nonce,
        );
        if (found) entry.messageId = found.id;
      }
      if (entry.messageId) {
        try {
          await discordRequest(() => channel.messages.delete(entry.messageId), {
            current: () => !this.stopped,
            signal: this.lifetime.signal,
          });
        } catch (error) {
          if (error.code !== 10008) throw error;
        }
      }
      if (entry.previous?.messageId) {
        const prevChannel = await this.channel(entry.previous.channelId, entry.previous.guildId);
        try {
          await discordRequest(() => prevChannel.messages.delete(entry.previous.messageId), {
            current: () => !this.stopped,
            signal: this.lifetime.signal,
          });
        } catch (error) {
          if (error.code !== 10008) throw error;
        }
      }
      this.detached.delete(detachedId);
      this.writeRow(null, undefined, { detachedId });
      await this.registry.flush();
    } catch (error) {
      const wait = retryDelay(error) || Math.min(MAX_BACKOFF_MS, 5000 * 2 ** Math.min(entry.attempts || 0, 6));
      entry.attempts = (entry.attempts || 0) + 1;
      entry.nextRetryAt = Date.now() + wait;
      entry.lastError = this.safeError(error);
      this.writeRow(null, entry, { detachedId });
      await this.registry.flush().catch(() => {});
    }
  }
  async removeForDeletedRoom(id) {
    const publication = this.records.get(id);
    if (!publication) return;
    const detachedId = 'deleted-card:' + id + ':' + randomBytes(4).toString('hex');
    const detached = { ...publication, active: false, remove: true, pendingOp: 'delete_card', attempts: 0 };
    this.records.delete(id);
    this.sent.delete(id);
    this.errors.delete(id);
    this.retries.delete(id);
    this.posters.delete(id);
    this.posterAttempts.delete(id);
    this.writeRow(id, undefined);
    this.detached.set(detachedId, { rowId: detachedId, ...detached });
    this.writeRow(null, detached, { detachedId });
    await this.registry.flush();
    if (this.hub.discord.client?.isReady()) {
      await this.deleteDetached(detachedId, this.detached.get(detachedId));
    }
  }
  async recoverReceipt(id, channel) {
    const publication = this.records.get(id);
    if (!publication || publication.messageId) return;
    const messages = await channel.messages.fetch({ limit: 100 });
    const found = [...messages.values()].find(
      message => message.author?.id === this.hub.discord.client.user.id && String(message.nonce) === publication.nonce,
    );
    if (found) {
      await this.save(id, {
        ...publication,
        messageId: found.id,
        state: publication.previous ? 'move_pending' : 'confirmed',
        pendingOp: publication.previous ? 'cleanup_previous' : null,
        dualExists: !!publication.previous,
      });
    }
  }
  roomClosed(id) {
    if (!this.records.has(id) || this.stopped) return;
    void this.lane(id, async () => {
      const value = this.records.get(id);
      if (value) await this.save(id, this.ended(id, value));
      await this.update(id);
    }).catch(error => this.recordError(id, error));
  }
  async update(id, force = false, current = () => !this.stopped) {
    let publication = this.records.get(id);
    if (!publication) return;
    const record = this.getRecord(id),
      room = this.watch.rooms.get(id);
    if (publication.active && (!record || (!room && !this.watch.roomState.recoveries.has(id)))) {
      publication = this.ended(id, publication);
      await this.save(id, publication);
    }
    if (!publication.active) {
      this.posters.delete(id);
      this.posterAttempts.delete(id);
    }
    const channel = await this.channel(publication.channelId, publication.guildId);
    if (!publication.messageId) {
      await this.recoverReceipt(id, channel);
      publication = this.records.get(id);
    }
    if (!publication.messageId)
      throw fail('The room post could not be confirmed. Check Discord; no duplicate was posted.', 409);
    if (publication.remove) {
      try {
        await discordRequest(() => channel.messages.delete(publication.messageId), {
          current,
          signal: this.lifetime.signal,
        });
      } catch (error) {
        if (error.code !== 10008) throw error;
      }
      if (publication.previous?.messageId) {
        await this.cleanupPrevious(id, publication);
      }
      await this.save(id, undefined);
      this.sent.delete(id);
      this.errors.delete(id);
      return;
    }
    if (publication.previous?.messageId) {
      await this.cleanupPrevious(id, publication);
      publication = this.records.get(id);
      if (!publication) return;
    }
    if (publication.active) {
      await this.watch.cards.prepare(id);
      await this.refreshPoster(id);
    }
    // A closed post keeps what it last said. A night's post keeps its event link; Discord's card shows it ended.
    const preview = publication.active && record ? this.preview(record) : publication.preview || {};
    const payload = this.payload(preview, !publication.active);
    const signature = JSON.stringify(payload);
    if (!force && this.sent.get(id) === signature) return;
    try {
      await discordRequest(() => channel.messages.edit(publication.messageId, payload), {
        current,
        signal: this.lifetime.signal,
      });
    } catch (error) {
      if (error.code === 10008) {
        await this.save(id, undefined);
        this.sent.delete(id);
        return;
      }
      throw error;
    }
    this.sent.set(id, signature);
    this.errors.delete(id);
    this.retries.delete(id);
    // Closing keeps what the open room last said, and its night's event even when the night ended first.
    if (publication.active && room && !room.closed && this.records.get(id) === publication) {
      const { since, night } = publication.preview || {};
      await this.save(id, { ...publication, preview: { ...preview, since, night: preview.night || night } });
    }
    if (!record) {
      await this.save(id, undefined);
      this.sent.delete(id);
    }
  }
  notify(id) {
    if (this.stopped || !id || !this.records.has(id) || !this.hub.discord.client?.isReady()) return;
    if (Date.now() < (this.retries.get(id) || 0)) return;
    void this.lane(id, () => this.update(id)).catch(error => this.recordError(id, error));
  }
  async reconcile() {
    if (this.stopped || !this.hub.discord.client?.isReady()) return;
    const now = Date.now();
    await Promise.allSettled([
      ...[...this.records.keys()]
        .filter(id => !this.lanes.has(id) && now >= (this.retries.get(id) || 0))
        .map(id => this.lane(id, () => this.update(id)).catch(error => this.recordError(id, error))),
      ...[...this.detached.entries()]
        .filter(([, entry]) => now >= (entry.nextRetryAt || 0))
        .map(([detachedId, entry]) => this.deleteDetached(detachedId, entry)),
    ]);
  }
  recordError(id, error) {
    this.errors.set(id, this.safeError(error));
    this.retries.set(id, Date.now() + (retryDelay(error) || 30000));
  }
  async close() {
    this.stopped = true;
    this.lifetime.abort();
    clearInterval(this.timer);
    await Promise.allSettled([...this.lanes.values()]);
  }
}
module.exports = { DiscordPublications };
