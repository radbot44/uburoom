// @ts-check
'use strict';
const { createHash } = require('node:crypto');
const { MYSTERY_TITLE } = require('./room-mystery');
const { PUBLIC_EARLY } = require('./night-lineups');
const { fromProvider } = require('./media-provider');
const { imageType } = require('./image-type');
const { waitFor } = require('./operation');
const { publicTitle } = require('../shared/public-title.mjs');

const YEAR_TIMEOUT_MS = 1000;
const YEAR_RETRY_MS = 30000;
const ART_MAX_BYTES = 2000000;
const LINEUP_TITLES = 3;
// A saved place picked up another day counts from when the room opened, not from its first start.
const RESUMED_MS = 12 * 3600000;
const LIVE_NIGHTS = ['scheduled', 'active'];

/**
 * Each night's links carry a short code (?n=…). It tells which night a link is for, and finds a Discord
 * event again when the reply to its create was lost.
 * @param {string} eventId
 */
function nightCode(eventId) {
  return createHash('sha256')
    .update('uburoom-night:' + eventId)
    .digest('base64url')
    .slice(0, 8);
}

/** @param {number} seconds */
function runtime(seconds) {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours ? hours + ' hr' : '', minutes % 60 ? (minutes % 60) + ' min' : ''].filter(Boolean).join(' ');
}

/**
 * A title's own picture: its backdrop, else its poster.
 * @param {any} provider @param {{id: string, type: string}} item
 * @param {() => boolean | Promise<boolean>} [allowed] asked before each read and after the last
 * @returns {Promise<{bytes: Buffer, type: string, wide: boolean} | undefined>}
 */
async function titleArt(provider, { id, type }, allowed = () => true) {
  if (!provider?.artwork) return;
  for (const kind of ['backdrop', 'poster']) {
    if (!(await allowed())) return;
    const art = await provider.artwork(id, kind, type).catch(() => undefined);
    if (!Buffer.isBuffer(art?.bytes) || art.bytes.length > ART_MAX_BYTES) continue;
    if (!art.type || imageType(art.bytes) !== art.type) continue;
    if (!(await allowed())) return;
    return { bytes: art.bytes, type: art.type, wide: kind === 'backdrop' };
  }
}

/**
 * What a room looks like from outside: the one public description behind its invite previews, its Discord
 * post and its nights' Discord events. It never depends on who asks, so a hidden Mystery title stays hidden
 * even for a host. Each surface decides who may see it at all, and lays it out its own way.
 */
class RoomCards {
  /** @param {any} watch */
  constructor(watch) {
    this.watch = watch;
    /** @type {Map<string, number>} 0 records a title without a year */
    this.years = new Map();
    /** @type {Map<string, number>} when to ask again after a source did not answer */
    this.yearRetries = new Map();
  }
  get events() {
    return this.watch.events;
  }
  get mystery() {
    return this.watch.roomState.mystery;
  }
  get queue() {
    return this.watch.roomState.queue;
  }
  static key(entry) {
    return `${entry?.serverId || ''}:${entry?.mediaId}`;
  }
  /** Looks up a title's year once. A source that is slow or away costs only the year. */
  async year(roomId, entry) {
    const direct = Number(entry?.year);
    if (Number.isSafeInteger(direct) && direct > 0) return direct;
    if (!entry?.mediaId || entry.mediaId === 'demo') return undefined;
    const key = RoomCards.key(entry);
    if (this.years.has(key)) return this.years.get(key) || undefined;
    if ((this.yearRetries.get(key) || 0) > Date.now()) return undefined;
    if (this.yearRetries.size >= 2000) this.yearRetries.clear();
    this.yearRetries.set(key, Date.now() + YEAR_RETRY_MS);
    try {
      const item = await waitFor(
        (async () => {
          const provider = await this.watch.catalogScope(undefined, entry.serverId, roomId);
          return typeof provider?.playableItem === 'function' ? provider.playableItem(entry.mediaId) : undefined;
        })(),
        AbortSignal.timeout(YEAR_TIMEOUT_MS),
      );
      if (!item) return undefined;
      const year = Number(item.year);
      const valid = Number.isSafeInteger(year) && year > 0 ? year : 0;
      if (this.years.size >= 2000) this.years.clear();
      this.years.set(key, valid);
      this.yearRetries.delete(key);
      return valid || undefined;
    } catch {
      return undefined;
    }
  }
  /** Reads the years a room's lineup names, so describing it stays synchronous. */
  async prepare(roomId, night = this.night(roomId, this.watch.rooms.get(roomId))) {
    await Promise.all(
      (night ? this.events.lineupEntries(night) : this.entries(roomId))
        .slice(0, LINEUP_TITLES)
        .map(entry => this.year(roomId, entry)),
    );
  }
  entries(roomId) {
    const current = this.queue.current(roomId);
    return [...(current ? [current] : []), ...this.queue.pending(roomId)];
  }
  title(entry) {
    return publicTitle(entry.title, '', entry.year || this.years.get(RoomCards.key(entry))).title;
  }
  titles(entries) {
    const extra = entries.length - LINEUP_TITLES;
    return (
      entries
        .slice(0, LINEUP_TITLES)
        .map(entry => this.title(entry))
        .join(', ') + (extra > 0 ? ` (+${extra} more)` : '')
    );
  }
  /** One line naming a night's lineup. Under Mystery: a title that has started, then a count and runtime. */
  lineup(record, night) {
    const entries = this.events.lineupEntries(night);
    if (!entries.length) return '';
    if (!this.mystery.active(record, night)) return this.titles(entries);
    const [current] = entries;
    const hidden = entries.filter(entry => !this.mystery.shown(entry));
    const length = runtime(hidden.reduce((sum, entry) => sum + (entry.duration || 0), 0));
    return [
      ...(hidden.includes(current) ? [] : [this.title(current)]),
      ...(hidden.length ? [hidden.length + (hidden.length === 1 ? ' mystery title' : ' mystery titles'), length] : []),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  /** Titles that started since a moment, oldest first. One that was only public, not played, has no start. */
  watched(roomId, since) {
    const current = this.queue.current(roomId);
    const seen = [
      ...this.queue.history(roomId, { limit: 100, hiding: 2 }).items.reverse(),
      ...(current ? [current] : []),
    ].filter(entry => entry.revealedAt > PUBLIC_EARLY && entry.revealedAt >= since);
    return this.titles(
      seen.filter((entry, index) => seen.findIndex(item => RoomCards.key(item) === RoomCards.key(entry)) === index),
    );
  }
  /** The night a link names, else the one the open room is showing, else the one its lounge counts down to. */
  night(roomId, room, code) {
    if (!this.events) return null;
    const named =
      code &&
      this.events.forRoom(roomId).find(event => LIVE_NIGHTS.includes(event.state) && nightCode(event.id) === code);
    return named || (room ? this.mystery.night(roomId, { room }) : this.events.selected(roomId));
  }
  /**
   * @param {{id: string, name: string, mystery?: boolean}} record
   * @param {{code?: string}} [options] the night code a shared link carries
   */
  describe(record, { code } = {}) {
    const live = this.watch.rooms.get(record.id);
    const room = live && !live.closed ? live : undefined;
    const night = this.night(record.id, room, code);
    // An open room can be showing something else while a link names a later night.
    const showing = !!room && (!night || room.night === night.id);
    const cover = night && this.events.covers.get(night.id);
    const card = {
      name: night?.title || record.name,
      open: showing && !room.frozen,
      night: night ? { start: night.start, timeZone: night.timeZone, ...this.links(night) } : undefined,
      viewers: showing ? this.viewers(room) : 0,
      ...(cover ? { art: { key: cover.key, roomId: record.id, cover } } : {}),
    };
    if (showing && room.media) return { ...card, ...this.playing(record, night, room, card.art) };
    if (showing) {
      const next = this.queue.pending(record.id)[0];
      const title = next && (this.mystery.shown(next) ? this.title(next) : MYSTERY_TITLE);
      return {
        ...card,
        state: next ? 'next' : 'idle',
        title,
        lineup: night ? this.lineup(record, night) : '',
        art: card.art || (night ? this.lineupArt(record, night) : undefined),
      };
    }
    if (!night) return { ...card, state: 'idle' };
    return {
      ...card,
      state: 'planned',
      lineup: this.lineup(record, night),
      art: card.art || this.lineupArt(record, night),
    };
  }
  /** The first title's picture stands for a lineup, except under Mystery. */
  lineupArt(record, night) {
    return this.mystery.active(record, night) ? undefined : this.source(record.id, this.events.lineupEntries(night)[0]);
  }
  playing(record, night, room, cover) {
    const media = room.media;
    // During a transition the queue may already point to the next video. Only the loaded occurrence counts.
    const entry = room.mediaEntryId && this.queue.getEntry(room.mediaEntryId);
    const started = entry?.roomId === record.id && entry.revealedAt > PUBLIC_EARLY ? entry.revealedAt : undefined;
    const hidden = this.mystery.active(record, night) && !(entry?.roomId === record.id && this.mystery.shown(entry));
    const shown = hidden
      ? { title: MYSTERY_TITLE, subtitle: '' }
      : publicTitle(
          media.title || 'Nothing selected',
          media.subtitle,
          this.years.get(`${media.roomServerId}:${media.id}`),
        );
    const state =
      room.frozen || media.unavailable
        ? 'waiting'
        : room.transition || (entry && !started)
          ? 'starting'
          : room.state.paused
            ? 'paused'
            : 'playing';
    const opened = room.openedAt || 0;
    return {
      ...shown,
      state,
      hidden,
      startedAt: started && started < opened - RESUMED_MS ? opened : started,
      art:
        cover ||
        (hidden || state === 'starting' || !fromProvider(media)
          ? undefined
          : this.source(record.id, { serverId: media.roomServerId, mediaId: media.id, type: media.type }, entry?.id)),
    };
  }
  source(roomId, entry, occurrence = '') {
    if (!entry?.mediaId || !entry.serverId || entry.mediaId === 'demo') return undefined;
    const { serverId, mediaId, type } = entry;
    return {
      key: `${serverId}:${mediaId}:${occurrence}`,
      roomId,
      serverId,
      id: String(mediaId),
      type: type || 'movie',
    };
  }
  viewers(room) {
    return new Set(
      [...room.viewers.values()]
        .filter(viewer => !viewer.watchSocket || viewer.watchSocket.readyState === 1)
        .map(viewer => viewer.userId),
    ).size;
  }
  links(night) {
    const discord = night.discord;
    if (!discord?.eventId || discord.failed) return {};
    return {
      eventUrl: this.events.discord.url(discord),
      // A link pasted anywhere can be read by anyone, so it opens the channel for people already in that
      // Discord server. Only posts inside the server carry the channel's own invite.
      ...(discord.channelId && discord.kind !== 'external'
        ? { channelUrl: `https://discord.com/channels/${discord.guildId}/${discord.channelId}` }
        : {}),
    };
  }
}

module.exports = { RoomCards, titleArt, nightCode };
