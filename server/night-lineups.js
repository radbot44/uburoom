// @ts-check
'use strict';
const { repositories } = require('./repositories');

// Where a queue entry came from once its night released it, with that night's id after a colon. A Mystery
// night's title stays secret until it starts, even after that night ends or another begins.
const FROM_NIGHT = 'watch-night';
const FROM_MYSTERY = 'mystery-night';
// In place of a start time: everyone could already read this title before it started.
const PUBLIC_EARLY = 1;

/** The provenance of the videos a night releases. @param {{id: string, mystery?: boolean}} event */
const fromNight = event => (event.mystery ? FROM_MYSTERY : FROM_NIGHT) + ':' + event.id;
/** Whether a title came from a Mystery night. @param {any} entry */
const isSecret = entry => String(entry?.provenance || '').startsWith(FROM_MYSTERY);

/** Whether a Mystery night's title has yet to start: its name is secret, even once it leaves the queue. @param {any} entry */
const isUnseen = entry => isSecret(entry) && !entry.revealedAt;

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

/**
 * Watch nights' own lineups (docs/rooms-and-queues.md "Watch nights"). A night's videos wait apart from its
 * room's queue, in 'planned' entries ranked within that night, so nothing in the queue plays them early and
 * nothing added to the queue lands among them. Starting the night releases them to the front of the queue.
 * Every write here runs inside a transaction the caller owns and moves the room's queue revision on.
 */
class NightLineups {
  /** @param {InstanceType<typeof import('./room-queue').RoomQueue>} queue */
  constructor(queue) {
    this.queue = queue;
    /** @type {Map<string, number>} places held in a lineup for an edit still being posted (reserve) */
    this.held = new Map();
  }
  /**
   * Holds places in a night's lineup while its host's edit waits for Discord, so nobody else fills them and
   * the edit can be saved once Discord has it. Returns what lets them go.
   * @param {string} eventId @param {number} count
   */
  reserve(eventId, count) {
    this.held.set(eventId, count);
    return () => void this.held.delete(eventId);
  }
  get repo() {
    return repositories(this.queue.db).queue;
  }
  entries(eventId) {
    this.queue.healthy();
    return this.repo.listPlanned(eventId).map(row => this.queue.entry(row));
  }
  /** @returns {{count: number, seconds: number}} */
  summary(eventId) {
    this.queue.healthy();
    return this.repo.summarizePlanned(eventId);
  }
  /** The videos a show's or season's episodes are checked against. */
  /** @param {string} [eventId] */
  selection(eventId) {
    const selection = this.queue.bulkSelection(undefined);
    for (const entry of eventId ? this.entries(eventId) : []) selection.remember(entry);
    return selection;
  }
  /**
   * The items an append would add, in order: validated and without repeats. Throws before any write when
   * they would overflow the lineup, which may be as long as a queue.
   * @param {string|undefined} eventId Undefined for a night not scheduled yet.
   * @param {any[]} rawItems
   */
  planAppend(eventId, rawItems) {
    const planned = eventId ? this.entries(eventId) : [];
    const items = this.queue.distinct(planned, rawItems);
    const held = (eventId && this.held.get(eventId)) || 0;
    if (planned.length + held + items.length > this.queue.maxPending)
      throw fail('The lineup would exceed the queue limit (maximum ' + this.queue.maxPending + ' videos)');
    return { items, count: planned.length };
  }
  /**
   * Adds videos to a night's lineup, last or first. Returns the new entry ids.
   * @param {{id: string, roomId: string}} event @param {any[]} rawItems
   * @param {{expectedRevision?: number, first?: boolean, at?: number}} [options]
   */
  appendWithin(event, rawItems, { expectedRevision, first = false, at = this.queue.now() } = {}) {
    this.queue.assertRevision(this.queue.room(event.roomId), expectedRevision);
    const { items, count } = this.planAppend(event.id, rawItems);
    if (!items.length) return [];
    if (first) this.repo.shiftPlanned(event.id, 0, items.length, at);
    const ids = this.queue.insertPending(event.roomId, items, first ? 0 : count, at);
    for (const id of ids) this.repo.plan(id, event.id);
    this.queue.bumpQueueRevision(event.roomId, at);
    return ids;
  }
  /** @param {{id: string, roomId: string}} event @param {string} entryId @param {number} targetRank */
  moveWithin(event, entryId, targetRank) {
    const order = this.entries(event.id);
    const from = order.findIndex(entry => entry.id === entryId);
    if (from < 0) throw fail('Queue item unavailable', 404);
    if (!Number.isInteger(targetRank) || targetRank < 0 || targetRank >= order.length)
      throw fail('Invalid target rank', 400);
    if (from === targetRank) return;
    order.splice(targetRank, 0, ...order.splice(from, 1));
    const at = this.queue.now();
    order.forEach((entry, rank) => this.repo.rankStatement.run(rank, at, entry.id));
    this.queue.bumpQueueRevision(event.roomId, at);
  }
  /** Removes one video, closing the gap it leaves. @param {any} entry a planned entry */
  removeWithin(entry, at = this.queue.now()) {
    this.repo.deleteQueueEntriesById(entry.id);
    this.repo.shiftPlanned(entry.eventId, entry.rank, -1, at);
    this.queue.bumpQueueRevision(entry.roomId, at);
  }
  /**
   * Moves a night's videos into its room's queue: ahead of everything there when the night starts, or after
   * it when the host only wants them queued. What the queue already held stays public if the night is a
   * Mystery, which hides the queue from then on, unless one was hiding it already (`hidden`). The room's own
   * limit is for adding, not for this.
   * @param {{id: string, roomId: string, mystery?: boolean}} event
   * @param {{first?: boolean, hidden?: boolean, at?: number}} [options]
   * @returns {string[]} the entries, in order
   */
  releaseWithin(event, { first = true, hidden = false, at = this.queue.now() } = {}) {
    const ids = this.entries(event.id).map(entry => entry.id);
    if (first && event.mystery && !hidden && !this.queue.room(event.roomId).mystery)
      this.repo.revealQueue(event.roomId, PUBLIC_EARLY);
    if (!ids.length) return ids;
    const pending = this.repo.countPending(event.roomId).count;
    if (first) this.repo.shiftPendingRanks(ids.length, at, event.roomId);
    this.repo.releasePlanned(event.id, first ? 0 : pending, fromNight(event), at);
    this.queue.bumpQueueRevision(event.roomId, at);
    return ids;
  }
  /** A night already on was made a Mystery, or stopped being one: its titles still to start follow. */
  setMystery(event) {
    this.repo.relabelReleased(event.roomId, fromNight({ ...event, mystery: !event.mystery }), fromNight(event));
  }
}
/** The provenance of a fresh occurrence of something played before: a title that has shown stays shown. */
const replayed = entry => (entry.revealedAt && isSecret(entry) ? FROM_NIGHT : entry.provenance || null);
module.exports = { NightLineups, PUBLIC_EARLY, fromNight, isSecret, isUnseen, replayed };
