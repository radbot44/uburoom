// @ts-check
'use strict';
const { repositories } = require('./repositories');
const {
  historyReplayPlan,
  shuffleQueue,
  rememberQueueShuffle,
  findQueueShuffle,
} = require('../shared/queue-rules.mjs');
const { mediaIdentity } = require('../shared/room-protocol.mjs');

const { randomUUID, randomInt } = require('node:crypto');
const Policy = require('./room-policy');
const { NightLineups, replayed } = require('./night-lineups');

/**
 * Options shared by the queue-advancing operations.
 * @typedef {{currentPosition?:number,expectedRevision?:number,guard?:()=>boolean,
 *   skipPrevious?:boolean,initialAdd?:boolean,discardCurrent?:boolean,outcome?:string,currentEntryId?:string,
 *   nextEntryId?:string}} QueueAdvanceOptions
 */
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_PENDING = 50;
const MAX_HISTORY = 150;

function error(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function cleanText(value, limit, label) {
  if (
    typeof value !== 'string' ||
    /[\u0000-\u001f\u007f-\u009f]/.test(value) ||
    !value.trim() ||
    value.trim().length > limit
  ) {
    throw error('Invalid ' + label);
  }
  return value.trim();
}

function optionalText(value, limit) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/.test(value) || value.trim().length > limit) {
    return null;
  }
  return value.trim();
}

function cleanNumber(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw error('Invalid ' + label);
  }
  return value;
}

function validateItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw error('Invalid queue item');
  const serverId = cleanText(raw.serverId, 200, 'Media server identity');
  const mediaId = mediaIdentity(raw.mediaId)?.id;
  if (!mediaId) throw error('Invalid media identity');
  if (mediaId === 'demo' && serverId !== 'local-demo') throw error('Invalid demo media source');
  if (!['movie', 'episode'].includes(raw.type)) throw error('Invalid media type');
  const title = cleanText(raw.title, 200, 'title');
  const parentTitle = optionalText(raw.parentTitle, 200);
  const grandparentTitle = optionalText(raw.grandparentTitle, 200);
  const thumb = optionalText(raw.thumb, 500);
  const duration = cleanNumber(raw.duration, 0.001, 1e9, 'duration');
  const provenance = optionalText(raw.provenance, 100);
  const position =
    raw.position !== undefined
      ? Math.min(Math.max(0, cleanNumber(raw.position, 0, duration, 'position')), duration)
      : 0;
  return {
    serverId,
    mediaId,
    type: raw.type,
    title,
    parentTitle,
    grandparentTitle,
    thumb,
    duration,
    position,
    provenance,
  };
}

/**
 * The video an entry names: which server and item, and how to show it. Every entry a viewer receives (queue
 * and history pages, and the summary's current, next and last-history entries) carries all of these, so
 * opening one from anywhere reaches the same server.
 */
function mediaFields(row) {
  return {
    serverId: row.serverId,
    mediaId: row.mediaId,
    type: row.type,
    title: row.title,
    parentTitle: row.parentTitle || null,
    grandparentTitle: row.grandparentTitle || null,
    thumb: row.thumb || null,
    duration: row.duration,
  };
}

function rowToEntry(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.roomId,
    state: row.state,
    rank: row.rank,
    ...mediaFields(row),
    position: row.position,
    outcome: row.outcome || null,
    provenance: row.provenance || null,
    createdAt: row.createdAt,
    startedAt: row.startedAt || null,
    endedAt: row.endedAt || null,
    updatedAt: row.updatedAt,
    revealedAt: row.revealedAt || null,
    ...(row.uploadState ? { uploadState: row.uploadState, uploadProgress: row.uploadProgress } : {}),
    ...(row.eventId ? { eventId: row.eventId } : {}),
  };
}

class RoomQueue {
  /**
   * @param {InstanceType<typeof import('./accounts').Accounts>} registry
   * @param {InstanceType<typeof import('./room-store').RoomStore>} store
   * @param {{now?: () => number,randomIndex?:(max:number)=>number}} [options]
   */
  constructor(registry, store, { now, randomIndex = randomInt } = {}) {
    this.registry = registry;
    this.db = registry.db;
    this.store = store;
    this.randomIndex = randomIndex;
    /** @type {Map<string, number>} Seconds until a blocked upload should play early; kept in memory, sent with progress. */
    this.uploadReadyIn = new Map();
    this.maxPending = store.limits.maxQueue;
    this.maxHistory = store.limits.maxHistory;
    this.nights = new NightLineups(this);
    let lastNow = 0;
    this.now =
      typeof now === 'function'
        ? now
        : () => {
            const n = Date.now();
            lastNow = n > lastNow ? n : lastNow + 1;
            return lastNow;
          };
    // Upload bytes do not survive a restart, so no unfinished upload can play again: pending
    // entries leave the queue, and a current or watched 'arriving' entry is marked interrupted
    // (with its room's bookmark cleared) before rooms recover their saved state.
    const interrupted = this.db
      .prepare(
        `SELECT id,roomId FROM watch_queue_entries
      WHERE (state='pending' AND uploadState IN ('uploading','fetching','probing','arriving'))
        OR (state<>'pending' AND uploadState='arriving')`,
      )
      .all();
    for (const row of interrupted) {
      const previous = this.updateUpload(row.roomId, row.id, 'interrupted');
      if (previous && previous.previous === 'current') repositories(this.db).rooms.clearLiveState(row.roomId);
    }
  }

  healthy() {
    this.store.healthy();
  }

  /** @param {any} row */
  entry(row) {
    return rowToEntry(row);
  }

  room(roomId) {
    return this.store.get(roomId);
  }

  account(userId) {
    return this.store.account(userId);
  }

  assertRevision(room, expectedRevision) {
    if (
      expectedRevision !== undefined &&
      (!Number.isSafeInteger(expectedRevision) || expectedRevision !== room.queueRevision)
    ) {
      throw error('Queue changed. Check the new order and try again.', 409);
    }
  }

  assertAllowed(room, userId, capability) {
    const canonical = this.account(userId);
    if (this.store.isAdmin(canonical) !== true && !Policy.allowed(room, canonical, capability)) {
      throw error('Room queue permission required', 403);
    }
  }

  bumpQueueRevision(roomId, at = this.now()) {
    repositories(this.db).rooms.updateRoomsSetQueueRevisionUpdatedAtLastAccessedAtById(at, at, roomId);
  }

  // Keep the entry, rank and history intact when a browser file finishes uploading.
  async attachUpload(roomId, userId, original, item, position = 0) {
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'chooseMedia');
    const entry = this.getEntry(original.id);
    if (
      !entry ||
      entry.roomId !== roomId ||
      entry.state !== original.state ||
      !['current', 'pending'].includes(entry.state) ||
      entry.serverId !== 'peer:' + roomId ||
      entry.mediaId !== original.mediaId ||
      Math.abs(entry.duration - item.duration) > 1
    )
      throw error('File or queue changed.', 409);
    const at = this.now();
    position = Math.min(position, item.duration);
    this.registry.transaction(() => {
      this.db
        .prepare('UPDATE watch_queue_entries SET serverId=?,mediaId=?,duration=?,position=?,updatedAt=? WHERE id=?')
        .run(item.serverId, item.mediaId, item.duration, position, at, entry.id);
      if (entry.state === 'current') {
        const bookmark = {
          serverId: item.serverId,
          mediaId: item.mediaId,
          title: entry.title,
          type: entry.type,
          duration: item.duration,
          position,
        };
        repositories(this.db).rooms.saveQueueBookmark(JSON.stringify(bookmark), at, roomId);
      } else this.bumpQueueRevision(roomId, at);
    });
    await this.store.commit();
  }

  getEntry(entryId) {
    this.healthy();
    if (!UUID.test(entryId)) return null;
    const row = repositories(this.db).queue.findEntry(entryId);
    return rowToEntry(row);
  }

  current(roomId) {
    this.healthy();
    if (!UUID.test(roomId)) return null;
    const row = repositories(this.db).queue.findCurrent(roomId);
    return rowToEntry(row);
  }

  peekNext(roomId) {
    this.healthy();
    if (!UUID.test(roomId)) return null;
    const row = repositories(this.db).queue.findNextPending(roomId);
    return rowToEntry(row);
  }

  lastHistory(roomId) {
    this.healthy();
    if (!UUID.test(roomId)) return null;
    const row = repositories(this.db).queue.findLatestHistory(roomId);
    return rowToEntry(row);
  }

  /**
   * @param {string} roomId
   * @param {string} userId
   * @param {any} rawItem
   * @param {{expectedRevision?:number, playNext?:boolean, within?: () => void, upload?: boolean | 'uploading' | 'fetching' | 'arriving'}} [options] within runs inside the write's transaction
   */
  async add(roomId, userId, rawItem, { expectedRevision, playNext, within, upload } = {}) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'addQueue');
    if (playNext) this.assertAllowed(room, userId, 'editQueue');
    if (expectedRevision !== undefined) this.assertRevision(room, expectedRevision);
    const item = validateItem(rawItem);

    const pendingCount = /** @type {{count:number}} */ (repositories(this.db).queue.countPending(roomId)).count;
    if (playNext && !pendingCount) throw error('Queue changed. Check the new order and try again.', 409);
    if (pendingCount >= this.maxPending) {
      throw error('Queue limit reached (maximum ' + this.maxPending + ' upcoming items)', 400);
    }

    const id = randomUUID(),
      at = this.now();
    this.registry.transaction(() => {
      const repo = repositories(this.db).queue;
      if (playNext) repo.shiftRanksAfter(-1, at, roomId, -1);
      repo.insertQueueEntries(
        id,
        roomId,
        'pending',
        playNext ? 0 : pendingCount,
        item.serverId,
        item.mediaId,
        item.type,
        item.title,
        item.parentTitle,
        item.grandparentTitle,
        item.thumb,
        item.duration,
        item.position,
        null,
        item.provenance,
        at,
        null,
        null,
        at,
      );
      this.bumpQueueRevision(roomId, at);
      if (upload) {
        const initialState = upload === 'fetching' || upload === 'arriving' ? upload : 'uploading';
        const initialProgress = initialState === 'uploading' ? 0 : null;
        this.db
          .prepare('UPDATE watch_queue_entries SET uploadState=?, uploadProgress=? WHERE id=?')
          .run(initialState, initialProgress, id);
      }
      within?.();
    });

    await this.store.commit();
    return { added: this.getEntry(id), queueRevision: room.queueRevision + 1 };
  }

  /** Every video waiting in a room's watch nights. */
  planned(roomId) {
    return repositories(this.db).queue.listPlannedByRoom(roomId).map(rowToEntry);
  }

  pending(roomId) {
    return repositories(this.db).queue.listPending(roomId).map(rowToEntry);
  }

  /**
   * Moves an upload's queue entry through its lifecycle. A pending entry is blocked while
   * uploading, fetching or probing; 'arriving' makes it playable while its file still comes in,
   * so it may also be current or already in history when the upload ends with 'ready' or a failure.
   * `readyIn` estimates when an uploading entry will turn 'arriving'; it is never stored and
   * reaches browsers only with the next change this makes.
   * @returns {false | {previous: string}} the entry's state before the change
   */
  updateUpload(roomId, id, state, { progress = null, item = null, readyIn = null } = {}) {
    const entry = this.getEntry(id);
    if (entry?.roomId !== roomId || !entry.uploadState) return false;
    if ((state === 'uploading' || state === 'fetching') && Number.isFinite(readyIn))
      this.uploadReadyIn.set(id, readyIn);
    else this.uploadReadyIn.delete(id);
    const arriving = entry.uploadState === 'arriving';
    if (entry.state !== 'pending' && !arriving) return false;
    if (state === entry.uploadState && progress === entry.uploadProgress) return false;
    // Progress only applies while blocked; an arriving entry is already playable.
    if (arriving && state !== 'ready' && state !== 'failed' && state !== 'interrupted') return false;
    const at = this.now();
    const named = () => {
      if (item?.id !== entry.mediaId || item.serverId !== entry.serverId) throw error('Upload identity changed', 409);
      return {
        title: typeof item.title === 'string' && item.title.trim() ? cleanText(item.title, 200, 'title') : entry.title,
        duration: cleanNumber(item.duration, 0.001, 1e9, 'duration'),
      };
    };
    this.registry.transaction(() => {
      if ((state === 'failed' || state === 'interrupted') && entry.state === 'history') {
        this.db
          .prepare('UPDATE watch_queue_entries SET uploadState=?,uploadProgress=NULL,updatedAt=? WHERE id=?')
          .run(state, at, id);
      } else if (state === 'failed' || state === 'interrupted') {
        this.db
          .prepare(
            `UPDATE watch_queue_entries SET state='history',rank=NULL,outcome='interrupted',
          endedAt=?,updatedAt=?,uploadState=?,uploadProgress=NULL WHERE id=?`,
          )
          .run(at, at, state, id);
        if (entry.state === 'pending') repositories(this.db).queue.closeRankGap(at, roomId, entry.rank);
        // The room's bookmark names the file that will never be complete.
        else repositories(this.db).rooms.clearBookmark(roomId);
        this.pruneHistory(roomId);
      } else if (state === 'ready' || state === 'arriving') {
        const { title, duration } = named();
        this.db
          .prepare(
            `UPDATE watch_queue_entries SET title=?,duration=?,uploadState=?,uploadProgress=NULL,updatedAt=?
          WHERE id=?`,
          )
          .run(title, duration, state === 'ready' ? null : 'arriving', at, id);
      } else {
        this.db
          .prepare('UPDATE watch_queue_entries SET uploadState=?,uploadProgress=?,updatedAt=? WHERE id=?')
          .run(state, progress, at, id);
      }
      this.bumpQueueRevision(roomId, at);
    });
    return { previous: entry.state };
  }

  insertPending(roomId, items, startRank, at) {
    const insert = repositories(this.db).queue.insertStatement;
    return items.map((item, index) => {
      const id = randomUUID();
      insert.run(
        id,
        roomId,
        'pending',
        startRank + index,
        item.serverId,
        item.mediaId,
        item.type,
        item.title,
        item.parentTitle,
        item.grandparentTitle,
        item.thumb,
        item.duration,
        item.position,
        null,
        item.provenance,
        at,
        null,
        null,
        at,
      );
      return id;
    });
  }

  /**
   * Snapshot for planning an expansion. A provider can skip known duplicates before
   * inspecting files. Never reuse this snapshot to commit after awaiting that work.
   * @param {string|undefined} roomId Undefined for a new scheduled room.
   */
  bulkSelection(roomId, unfinished = false) {
    const pending = roomId ? this.pending(roomId) : [];
    const current = roomId && this.current(roomId);
    // Both parts may contain colons. A control character is invalid in either.
    const seen = new Set();
    const remember = item => seen.add(item.serverId + '\0' + item.mediaId);
    for (const item of pending) remember(item);
    if (current) remember(current);
    if (roomId && unfinished)
      for (const row of repositories(this.db).queue.listRoomProgressByRoomId(roomId)) remember(row);
    return { pendingCount: pending.length, remember, has: (serverId, mediaId) => seen.has(serverId + '\0' + mediaId) };
  }

  /** Validated items without repeats, or anything among `entries`. */
  distinct(entries, rawItems) {
    const selection = this.bulkSelection(undefined);
    for (const entry of entries) selection.remember(entry);
    return this.unseen(selection, rawItems);
  }

  uniqueItems(roomId, rawItems, unfinished = false) {
    const selection = this.bulkSelection(roomId, unfinished);
    return { items: this.unseen(selection, rawItems), pendingCount: selection.pendingCount };
  }

  unseen(selection, rawItems) {
    const items = [];
    for (const raw of rawItems) {
      const item = validateItem(raw);
      if (selection.has(item.serverId, item.mediaId)) continue;
      selection.remember(item);
      items.push(item);
    }
    return items;
  }

  /**
   * The items an append would add, in order: validated, without anything already queued or
   * playing and without repeats. Throws before any write when they would overflow the queue.
   * @param {string} roomId
   * @param {any[]} rawItems
   */
  planAppend(roomId, rawItems) {
    const { items, pendingCount } = this.uniqueItems(roomId, rawItems);
    if (pendingCount + items.length > this.maxPending)
      throw error('The lineup would exceed the queue limit (maximum ' + this.maxPending + ' upcoming items)', 409);
    return { items, skipped: rawItems.length - items.length };
  }

  /**
   * Appends to a room's queue inside a transaction the caller owns (one that may also have
   * created the room), checking the expected queue revision first. Returns the new entry ids.
   * @param {string} roomId
   * @param {any[]} rawItems
   * @param {{expectedRevision?:number, at?:number}} [options]
   */
  appendWithin(roomId, rawItems, { expectedRevision, at = this.now() } = {}) {
    this.assertRevision(this.room(roomId), expectedRevision);
    const { items } = this.planAppend(roomId, rawItems);
    if (!items.length) return [];
    const ids = this.insertPending(roomId, items, this.pending(roomId).length, at);
    this.bumpQueueRevision(roomId, at);
    return ids;
  }

  /**
   * @param {string} roomId
   * @param {string} userId
   * @param {any[]} rawItems
   * @param {{expectedRevision?:number,unfinished?:boolean}} [options]
   */
  async addBulk(roomId, userId, rawItems, { expectedRevision, unfinished = false } = {}) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'addQueue');
    this.assertRevision(room, expectedRevision);
    if (!Array.isArray(rawItems) || rawItems.length > 20000 || typeof unfinished !== 'boolean')
      throw error('Invalid bulk queue selection');
    const { items, pendingCount } = this.uniqueItems(roomId, rawItems, unfinished);
    if (pendingCount + items.length > this.maxPending)
      throw error(
        'Adding ' +
          items.length +
          ' items would exceed the queue limit (maximum ' +
          this.maxPending +
          ' upcoming items)',
      );
    if (!items.length) return { added: [], addedCount: 0, queueRevision: room.queueRevision };
    const at = this.now();
    let ids;
    this.registry.transaction(() => {
      ids = this.insertPending(roomId, items, pendingCount, at);
      this.bumpQueueRevision(roomId, at);
    });
    await this.store.commit();
    return { added: ids.map(id => this.getEntry(id)), addedCount: ids.length, queueRevision: room.queueRevision + 1 };
  }

  /**
   * @param {string} roomId
   * @param {string} userId
   * @param {number} expectedRevision
   * @param {{liveRoom?: {epoch?: unknown}, undo?: boolean}} [options]
   */
  async shuffle(roomId, userId, expectedRevision, { liveRoom, undo = false } = {}) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'editQueue');
    this.assertRevision(room, expectedRevision);
    const items = repositories(this.db).queue.listPendingIds(roomId);
    if (undo) {
      const restored = liveRoom && findQueueShuffle(liveRoom, userId, items, expectedRevision);
      if (!restored) throw error('This shuffle can no longer be undone.', 409);
      return this.writeOrder(roomId, room.queueRevision, restored);
    }
    if (items.length < 2) return { queueRevision: room.queueRevision };
    const order = shuffleQueue(items, this.randomIndex);
    const result = await this.writeOrder(roomId, room.queueRevision, items);
    if (liveRoom) rememberQueueShuffle(liveRoom, userId, order, result.queueRevision);
    return { ...result, undoable: !!liveRoom };
  }

  async writeOrder(roomId, revision, items) {
    const at = this.now();
    this.registry.transaction(() => {
      const update = repositories(this.db).queue.rankStatement;
      items.forEach((item, rank) => update.run(rank, at, item.id));
      this.bumpQueueRevision(roomId, at);
    });
    await this.store.commit();
    return { queueRevision: revision + 1 };
  }

  async setAutoplay(roomId, userId, enabled) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'autoplay');
    if (typeof enabled !== 'boolean') throw error('Choose autoplay on or off');
    const at = this.now();
    this.registry.transaction(() => {
      repositories(this.db).rooms.updateRoomsSetAutoplayRevisionUpdatedAtLastAccessedAtById(
        enabled ? 1 : 0,
        at,
        at,
        roomId,
      );
    });
    await this.store.commit();
    return { autoplay: enabled, changed: room.autoplay !== enabled, revision: room.revision + 1 };
  }

  async move(roomId, userId, entryId, targetRank, expectedRevision) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'editQueue');
    this.assertRevision(room, expectedRevision);

    const entry = this.getEntry(entryId);
    if (!entry || entry.roomId !== roomId || entry.state !== 'pending') {
      throw error('Queue item unavailable', 404);
    }

    const rows = repositories(this.db).queue.listPendingIds(roomId);
    const fromIndex = rows.findIndex(row => row.id === entryId);
    if (fromIndex === -1) throw error('Queue item unavailable', 404);
    if (!Number.isInteger(targetRank) || targetRank < 0 || targetRank >= rows.length) {
      throw error('Invalid target rank', 400);
    }
    if (fromIndex === targetRank) {
      return { queueRevision: room.queueRevision };
    }

    const [moved] = rows.splice(fromIndex, 1);
    rows.splice(targetRank, 0, moved);
    return this.writeOrder(roomId, room.queueRevision, rows);
  }

  async remove(roomId, userId, entryId, expectedRevision, { allowCurrent = false } = {}) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'editQueue');
    this.assertRevision(room, expectedRevision);

    const entry = this.getEntry(entryId);
    if (
      !entry ||
      entry.roomId !== roomId ||
      !['pending', 'history', ...(allowCurrent ? ['current'] : [])].includes(entry.state)
    ) {
      throw error('Queue item unavailable', 404);
    }

    if (entry.state === 'current') this.assertAllowed(room, userId, 'chooseMedia');
    const at = this.now();
    this.registry.transaction(() => {
      repositories(this.db).queue.deleteQueueEntriesById(entryId);
      if (entry.state === 'pending') {
        repositories(this.db).queue.closeRankGap(at, roomId, entry.rank);
      }
      if (entry.state === 'current') repositories(this.db).rooms.clearBookmark(roomId);
      this.bumpQueueRevision(roomId, at);
    });

    await this.store.commit();
    return { removed: entryId, queueRevision: room.queueRevision + 1 };
  }

  // Only called with the server's saved occurrence, at the revision that removed it.
  async restoreRemoved(roomId, userId, item, expectedRevision) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'editQueue');
    this.assertRevision(room, expectedRevision);
    const repo = repositories(this.db).queue;
    const count = repo.countPending(roomId).count;
    // At the revision that removed it, so it fits wherever it was, even in a queue a watch night overfilled.
    if (item.roomId !== roomId || item.state !== 'pending' || item.rank > count) {
      throw error('Cannot restore this video.', 409);
    }
    const at = this.now();
    this.registry.transaction(() => {
      repo.shiftRanksAfter(-1, at, roomId, item.rank - 1);
      repo.insertStatement.run(
        item.id,
        roomId,
        'pending',
        item.rank,
        item.serverId,
        item.mediaId,
        item.type,
        item.title,
        item.parentTitle,
        item.grandparentTitle,
        item.thumb,
        item.duration,
        item.position,
        null,
        item.provenance,
        item.createdAt,
        item.startedAt,
        null,
        at,
      );
      if (item.revealedAt) repo.reveal(item.id, item.revealedAt);
      this.bumpQueueRevision(roomId, at);
    });
    await this.store.commit();
    return { queueRevision: room.queueRevision + 1 };
  }

  /** @param {{serverId: string, mediaId: string}[]} identities @returns {string[]} rooms where it is current or upcoming */
  roomsWithMedia(identities) {
    this.healthy();
    const repo = repositories(this.db);
    return [
      ...new Set(
        identities.flatMap(({ serverId, mediaId }) =>
          repo.queue.findActiveByMedia(serverId, mediaId).map(row => row.roomId),
        ),
      ),
    ];
  }

  /**
   * A video that can no longer play anywhere (its file was deleted) leaves every queue in
   * one transaction: upcoming entries go, and a current entry ends as interrupted where it
   * was. Rooms named in `keepCurrent` have the video loaded and end it themselves, through
   * the same interruption as a failed upload, so their current entry is left to them.
   * Server authority: whoever caused it was authorized for the file, not for each room.
   * @param {{serverId: string, mediaId: string}[]} identities
   * @param {{keepCurrent?: Set<string>}} [options]
   * @returns {Promise<string[]>} the rooms whose queue changed
   */
  async withdrawMedia(identities, { keepCurrent = new Set() } = {}) {
    this.healthy();
    const repo = repositories(this.db);
    const entries = identities.flatMap(({ serverId, mediaId }) =>
      repo.queue.findActiveByMedia(serverId, mediaId).map(rowToEntry),
    );
    const changed = new Set();
    const at = this.now();
    this.registry.transaction(() => {
      // Highest rank first, so each closed gap leaves the lower ranks still correct.
      for (const entry of entries.sort((a, b) => (b.rank ?? -1) - (a.rank ?? -1))) {
        if (entry.state === 'planned') this.nights.removeWithin(entry, at);
        else if (entry.state === 'pending') {
          repo.queue.deleteQueueEntriesById(entry.id);
          repo.queue.closeRankGap(at, entry.roomId, entry.rank);
        } else if (!keepCurrent.has(entry.roomId)) {
          // A room that is not playing it kept its place in the bookmark.
          const bookmark = this.room(entry.roomId)?.bookmark;
          const position = bookmark?.mediaId === entry.mediaId ? bookmark.position : entry.position;
          repo.queue.interruptCurrent(
            Math.min(entry.duration || Infinity, Math.max(0, Number(position) || 0)),
            at,
            at,
            entry.id,
            { lostUpload: true },
          );
          repo.rooms.clearBookmark(entry.roomId);
        } else continue;
        changed.add(entry.roomId);
      }
      for (const roomId of changed) {
        this.bumpQueueRevision(roomId, at);
        this.pruneHistory(roomId);
      }
    });
    if (changed.size) await this.store.commit();
    return [...changed];
  }

  // Keep the original row order for skipped episodes with identical history timestamps.
  historyForUndo(roomId, entryId = undefined) {
    this.healthy();
    const query = "SELECT rowid AS sequence, * FROM watch_queue_entries WHERE roomId=? AND state='history'";
    return entryId
      ? this.db.prepare(query + ' AND id=?').all(roomId, entryId)
      : this.db.prepare(query + ' ORDER BY rowid').all(roomId);
  }

  /** @param {string} roomId @param {string} userId @param {Exclude<import('../shared/queue-rules.mjs').QueueEdit, {kind:'current'|'move'}>} edit @param {number} expectedRevision */
  async undoEdit(roomId, userId, edit, expectedRevision) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'editQueue');
    this.assertRevision(room, expectedRevision);
    const repo = repositories(this.db).queue;
    const at = this.now();
    this.registry.transaction(() => {
      if (edit.kind === 'bulk') {
        const tail = this.pending(roomId).slice(-edit.ids.length);
        if (tail.length !== edit.ids.length || tail.some((entry, i) => entry.id !== edit.ids[i]))
          throw error('The queue changed.', 409);
        for (const entry of tail) repo.deleteQueueEntriesById(entry.id);
      } else {
        const history = edit.kind === 'history';
        const state = history ? 'history' : 'pending';
        const count = history ? repo.countHistory(roomId, false).count : repo.countPending(roomId).count;
        // A watch night can leave the queue longer than its limit; clearing it can still be undone.
        if (history ? count + edit.items.length > this.maxHistory : count) throw error('The queue changed.', 409);
        // Another room may have reused a deleted rowid. In that case append in original order.
        const restore = this.db.prepare(`INSERT INTO watch_queue_entries
          (rowid,id,roomId,state,rank,serverId,mediaId,type,title,parentTitle,grandparentTitle,thumb,duration,
           position,outcome,provenance,createdAt,startedAt,endedAt,updatedAt,revealedAt,uploadState,uploadProgress)
          VALUES(CASE WHEN NOT EXISTS(SELECT 1 FROM watch_queue_entries WHERE rowid=?) THEN ? END,
            ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const item of edit.items) {
          if (item.roomId !== roomId || item.state !== state) throw error('Invalid queue entry.', 409);
          const sequence = edit.items.length === 1 ? (item.sequence ?? null) : null;
          restore.run(
            sequence,
            sequence,
            item.id,
            roomId,
            state,
            item.rank,
            item.serverId,
            item.mediaId,
            item.type,
            item.title,
            item.parentTitle,
            item.grandparentTitle,
            item.thumb,
            item.duration,
            item.position,
            item.outcome,
            item.provenance,
            item.createdAt,
            item.startedAt,
            item.endedAt,
            item.updatedAt,
            item.revealedAt,
            item.uploadState ?? null,
            item.uploadProgress ?? null,
          );
        }
      }
      this.bumpQueueRevision(roomId, at);
    });
    await this.store.commit();
    return { queueRevision: expectedRevision + 1 };
  }

  async clear(roomId, userId, expectedRevision) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'editQueue');
    this.assertRevision(room, expectedRevision);

    const at = this.now();
    this.registry.transaction(() => {
      repositories(this.db).queue.clearPending(roomId);
      this.bumpQueueRevision(roomId, at);
    });

    await this.store.commit();
    return { cleared: true, queueRevision: room.queueRevision + 1 };
  }

  /**
   * @param {string} roomId @param {string} userId @param {any} rawItem @param {number} [currentPosition]
   * @param {{initialAdd?: boolean, within?: () => void}} [options] within runs inside the write's transaction
   */
  async playNow(roomId, userId, rawItem, currentPosition = 0, { initialAdd = false, within } = {}) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, initialAdd ? 'addQueue' : 'chooseMedia');
    if (initialAdd && (this.current(roomId) || this.pending(roomId).length))
      throw error('Queue is no longer empty', 409);
    const item = validateItem(rawItem);

    const at = this.now(),
      id = randomUUID();
    const current = this.current(roomId);

    this.registry.transaction(() => {
      if (current) {
        const clamped = Math.min(Math.max(0, currentPosition || 0), current.duration);
        repositories(this.db).queue.interruptCurrent(clamped, at, at, current.id);
      }

      repositories(this.db).queue.insertQueueEntries(
        id,
        roomId,
        'current',
        null,
        item.serverId,
        item.mediaId,
        item.type,
        item.title,
        item.parentTitle,
        item.grandparentTitle,
        item.thumb,
        item.duration,
        item.position || 0,
        null,
        item.provenance || 'manual',
        at,
        at,
        null,
        at,
      );

      const bookmark = {
        serverId: item.serverId,
        mediaId: item.mediaId,
        type: item.type,
        title: item.title,
        duration: item.duration,
        position: item.position || 0,
      };
      repositories(this.db).rooms.saveQueueBookmark(JSON.stringify(bookmark), at, roomId);

      this.pruneHistory(roomId);
      within?.();
    });

    await this.store.commit();
    return { current: this.getEntry(id), previous: current, queueRevision: room.queueRevision + 1 };
  }

  /**
   * @param {string} roomId
   * @param {string} userId
   * @param {string} entryId
   * @param {QueueAdvanceOptions & {requeueAfter?: number}} [options] requeueAfter puts the video this one
   *   replaces back in the queue, where it was left, after that many of the next ones
   */
  async playEntry(
    roomId,
    userId,
    entryId,
    { skipPrevious = false, currentPosition = 0, expectedRevision, guard, initialAdd = false, requeueAfter } = {},
  ) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, initialAdd ? 'addQueue' : 'chooseMedia');
    if (initialAdd && (this.current(roomId) || this.pending(roomId)[0]?.id !== entryId))
      throw error('Queue selection changed', 409);
    this.assertRevision(room, expectedRevision);
    if (guard && guard() !== true) throw error('Playback changed before queue advance', 409);

    const target = this.getEntry(entryId);
    if (!target || target.roomId !== roomId || target.state !== 'pending') {
      throw error('Queue entry unavailable', 404);
    }

    const current = this.current(roomId);
    const at = this.now();

    const clampedPosition = current ? Math.min(Math.max(0, currentPosition || 0), current.duration) : 0;

    this.registry.transaction(() => {
      if (current && requeueAfter === undefined)
        repositories(this.db).queue.interruptCurrent(clampedPosition, at, at, current.id);

      if (skipPrevious) {
        repositories(this.db).queue.skipBefore(at, at, roomId, target.rank);

        repositories(this.db).queue.shiftRanksAfter(target.rank + 1, at, roomId, target.rank);
      } else {
        repositories(this.db).queue.closeSuccessorGap(at, roomId, target.rank);
      }

      if (current && requeueAfter !== undefined) {
        const rank = Math.min(requeueAfter, repositories(this.db).queue.countPending(roomId).count - 1);
        repositories(this.db).queue.shiftRanksAfter(-1, at, roomId, rank - 1);
        repositories(this.db).queue.requeueCurrent(current.id, { rank, position: clampedPosition, at });
      }
      repositories(this.db).queue.startEntry(at, at, target.id);

      const bookmark = {
        serverId: target.serverId,
        mediaId: target.mediaId,
        type: target.type,
        title: target.title,
        duration: target.duration,
        position: target.position || 0,
      };
      repositories(this.db).rooms.saveQueueBookmark(JSON.stringify(bookmark), at, roomId);
      this.pruneHistory(roomId);
    });

    await this.store.commit();
    return {
      current: this.getEntry(target.id),
      previous: current,
      queueRevision: room.queueRevision + 1,
    };
  }

  /** @param {string} roomId @param {{interruptedAt?: number}} [options] */
  async completeCurrent(roomId, { interruptedAt } = {}) {
    this.healthy();
    const room = this.room(roomId);
    const current = this.current(roomId);
    if (!current) return { queueRevision: room.queueRevision };
    const at = this.now();
    this.registry.transaction(() => {
      const { queue, rooms } = repositories(this.db);
      if (interruptedAt === undefined) {
        queue.completeCurrent(at, at, current.id);
        queue.insertRoomProgress(roomId, current.serverId, current.mediaId);
      } else {
        // A withdrawn or failed upload cannot be replayed. An ordinary switch
        // to another title also interrupts playback, but keeps its history playable.
        queue.interruptCurrent(Math.min(current.duration, Math.max(0, interruptedAt)), at, at, current.id, {
          lostUpload: true,
        });
      }

      rooms.clearQueueBookmark(at, roomId);

      this.pruneHistory(roomId);
    });
    await this.store.commit();
    return { completed: current, queueRevision: room.queueRevision + 1 };
  }

  /**
   * @param {string} roomId
   * @param {string} userId
   * @param {QueueAdvanceOptions} [options]
   */
  async next(
    roomId,
    userId,
    {
      currentPosition = 0,
      outcome = 'skipped',
      expectedRevision,
      currentEntryId,
      nextEntryId,
      guard,
      discardCurrent = false,
      initialAdd = false,
    } = {},
  ) {
    this.healthy();
    const room = this.room(roomId);
    const current = this.current(roomId);
    if (!current && !discardCurrent) {
      const canonical = this.account(userId);
      if (
        this.store.isAdmin(canonical) !== true &&
        !Policy.allowed(room, canonical, 'chooseMedia') &&
        !Policy.allowed(room, canonical, 'playPause') &&
        !(initialAdd && (Policy.allowed(room, canonical, 'addQueue') || Policy.allowed(room, canonical, 'editQueue')))
      ) {
        throw error('Room queue permission required', 403);
      }
    } else {
      this.assertAllowed(room, userId, 'chooseMedia');
    }
    if (discardCurrent) this.assertAllowed(room, userId, 'editQueue');
    this.assertRevision(room, expectedRevision);

    const nextPending = this.peekNext(roomId);
    if (currentEntryId !== undefined && currentEntryId !== (current?.id || null)) {
      throw error('Queue changed. Check the new order and try again.', 409);
    }
    if (nextEntryId !== undefined) {
      const validNextId = nextPending ? nextEntryId === nextPending.id : nextEntryId === null;
      if (!validNextId) throw error('Queue changed. Check the new order and try again.', 409);
    }
    if (guard && guard() !== true) throw error('Playback changed before queue advance', 409);
    if (!nextPending) return { current: null, previous: null, queueRevision: room.queueRevision };

    const at = this.now();
    const validOutcome = ['completed', 'skipped', 'interrupted'].includes(outcome) ? outcome : 'skipped';

    this.registry.transaction(() => {
      if (current && discardCurrent) repositories(this.db).queue.deleteQueueEntriesById(current.id);
      else if (current) {
        const clamped =
          validOutcome === 'completed'
            ? current.duration
            : Math.min(Math.max(0, currentPosition || 0), current.duration);
        repositories(this.db).queue.endCurrent(clamped, validOutcome, at, at, current.id);
        if (validOutcome === 'completed')
          repositories(this.db).queue.insertRoomProgress(roomId, current.serverId, current.mediaId);
      }

      repositories(this.db).queue.startSuccessor(at, at, nextPending.id);
      repositories(this.db).queue.updateQueueEntriesSetRankUpdatedAtByRoomIdState(at, roomId);
      const bookmark = {
        serverId: nextPending.serverId,
        mediaId: nextPending.mediaId,
        type: nextPending.type,
        title: nextPending.title,
        duration: nextPending.duration,
        position: nextPending.position || 0,
      };
      repositories(this.db).rooms.saveQueueBookmark(JSON.stringify(bookmark), at, roomId);
      this.pruneHistory(roomId);
    });

    await this.store.commit();
    return {
      current: this.getEntry(nextPending.id),
      previous: current,
      queueRevision: room.queueRevision + 1,
    };
  }

  async previous(roomId, userId, currentPosition = 0, thresholdSeconds = 5) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'chooseMedia');

    const current = this.current(roomId);
    if (current && currentPosition >= thresholdSeconds) {
      const at = this.now();
      this.registry.transaction(() => {
        repositories(this.db).queue.updateQueueEntriesSetPositionUpdatedAtById(at, current.id);
        const bookmark = room.bookmark ? { ...room.bookmark, position: 0 } : null;
        repositories(this.db).rooms.savePositionBookmark(bookmark ? JSON.stringify(bookmark) : null, at, roomId);
      });
      await this.store.commit();
      return { action: 'restart', position: 0, current, queueRevision: room.queueRevision };
    }

    const last = this.lastHistory(roomId);
    if (!last) {
      if (current) {
        const at = this.now();
        this.registry.transaction(() => {
          repositories(this.db).queue.updateQueueEntriesSetPositionUpdatedAtById(at, current.id);
          const bookmark = room.bookmark ? { ...room.bookmark, position: 0 } : null;
          repositories(this.db).rooms.savePositionBookmark(bookmark ? JSON.stringify(bookmark) : null, at, roomId);
        });
        await this.store.commit();
      }
      return { action: 'restart', position: 0, current, queueRevision: room.queueRevision };
    }

    // Replay prior history entry as a fresh occurrence
    const id = randomUUID(),
      at = this.now();
    this.registry.transaction(() => {
      if (current) {
        const clamped = Math.min(Math.max(0, currentPosition || 0), current.duration);
        repositories(this.db).queue.interruptCurrent(clamped, at, at, current.id);
      }

      repositories(this.db).queue.insertQueueEntries(
        id,
        roomId,
        'current',
        null,
        last.serverId,
        last.mediaId,
        last.type,
        last.title,
        last.parentTitle,
        last.grandparentTitle,
        last.thumb,
        last.duration,
        0,
        null,
        replayed(last),
        at,
        at,
        null,
        at,
      );

      const bookmark = {
        serverId: last.serverId,
        mediaId: last.mediaId,
        type: last.type,
        title: last.title,
        duration: last.duration,
        position: 0,
      };
      repositories(this.db).rooms.saveQueueBookmark(JSON.stringify(bookmark), at, roomId);

      this.pruneHistory(roomId);
    });

    await this.store.commit();
    return { action: 'replayed', current: this.getEntry(id), previous: current, queueRevision: room.queueRevision + 1 };
  }

  /**
   * @param {string} roomId
   * @param {string} userId
   * @param {string} historyEntryId
   * @param {{resume?:boolean,restore?:boolean,expectedRevision?:number}} [options]
   * @param {number} [currentPosition]
   */
  async historyReplay(
    roomId,
    userId,
    historyEntryId,
    { resume = false, restore = false, expectedRevision } = {},
    currentPosition = 0,
  ) {
    this.healthy();
    const room = this.room(roomId);
    if (!restore && !this.current(roomId)) {
      const canonical = this.account(userId);
      if (
        this.store.isAdmin(canonical) !== true &&
        !Policy.allowed(room, canonical, 'chooseMedia') &&
        !Policy.allowed(room, canonical, 'playPause')
      ) {
        throw error('Room queue permission required', 403);
      }
    } else {
      this.assertAllowed(room, userId, 'chooseMedia');
    }
    this.assertRevision(room, expectedRevision);

    const historyEntry = this.getEntry(historyEntryId);
    if (!historyEntry || historyEntry.roomId !== roomId || historyEntry.state !== 'history') {
      throw error('History entry unavailable', 404);
    }

    const current = this.current(roomId);
    const history = restore ? repositories(this.db).queue.listHistory(roomId).map(rowToEntry) : [];
    const plan = historyReplayPlan(historyEntry, {
      history,
      current,
      restore,
      resume,
      space: restore ? this.maxPending - this.pending(roomId).length : Infinity,
    });
    if (!plan) throw error('Going back would exceed the queue limit (maximum ' + this.maxPending + ' upcoming items)');
    const { restored, position: targetPosition } = plan;
    const id = randomUUID(),
      at = this.now();
    let restoredIds = [];

    this.registry.transaction(() => {
      if (restore) {
        repositories(this.db).queue.shiftPendingRanks(restored.length, at, roomId);
        restoredIds = this.insertPending(
          roomId,
          restored.map(item => ({ ...item, position: 0, provenance: replayed(item) })),
          0,
          at,
        );
        const remove = repositories(this.db).queue.deleteStatement;
        for (const item of restored) remove.run(item.id);
      } else if (current) {
        const clamped = Math.min(Math.max(0, currentPosition || 0), current.duration);
        repositories(this.db).queue.interruptCurrent(clamped, at, at, current.id);
      }

      repositories(this.db).queue.insertQueueEntries(
        id,
        roomId,
        'current',
        null,
        historyEntry.serverId,
        historyEntry.mediaId,
        historyEntry.type,
        historyEntry.title,
        historyEntry.parentTitle,
        historyEntry.grandparentTitle,
        historyEntry.thumb,
        historyEntry.duration,
        targetPosition,
        null,
        replayed(historyEntry),
        at,
        at,
        null,
        at,
      );
      // Explicit replay moves this selection out of history. The new occurrence
      // keeps a fresh identity so stale observations cannot target its timeline.
      repositories(this.db).queue.deleteQueueEntriesById(historyEntryId);

      const bookmark = {
        serverId: historyEntry.serverId,
        mediaId: historyEntry.mediaId,
        type: historyEntry.type,
        title: historyEntry.title,
        duration: historyEntry.duration,
        position: targetPosition,
      };
      repositories(this.db).rooms.saveQueueBookmark(JSON.stringify(bookmark), at, roomId);

      this.pruneHistory(roomId);
    });

    await this.store.commit();
    return {
      replayed: this.getEntry(id),
      previous: current,
      restored: restoredIds.map(id => this.getEntry(id)),
      queueRevision: room.queueRevision + 1,
    };
  }

  async historyClear(roomId, userId) {
    this.healthy();
    const room = this.room(roomId);
    this.assertAllowed(room, userId, 'editQueue');

    const at = this.now();
    this.registry.transaction(() => {
      repositories(this.db).queue.clearHistory(roomId);
      this.bumpQueueRevision(roomId, at);
    });

    await this.store.commit();
    return { cleared: true, queueRevision: room.queueRevision + 1 };
  }

  checkpoint(roomId, position) {
    this.healthy();
    if (!UUID.test(roomId)) return;
    const at = this.now();
    repositories(this.db).queue.updateQueueEntriesSetPositionUpdatedAtByRoomIdState(
      Math.max(0, position || 0),
      at,
      roomId,
    );
  }

  /** How long everything still queued runs, in seconds. */
  pendingSeconds(roomId) {
    this.healthy();
    return repositories(this.db).queue.pendingSeconds(roomId);
  }

  pendingRanks(roomId, serverId, mediaId) {
    this.healthy();
    return repositories(this.db).queue.pendingRanks(roomId, serverId, mediaId);
  }

  list(roomId, { offset = 0, limit = 50 } = {}) {
    this.healthy();
    if (!UUID.test(roomId)) throw error('Room unavailable', 404);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw error('Invalid queue page');
    }
    const room = this.room(roomId);
    const rows = repositories(this.db).queue.pagePending(roomId, limit, offset);
    const count = repositories(this.db).queue.countPending(roomId).count;
    const items = rows.map(rowToEntry);
    for (const item of items) {
      const readyIn =
        item.uploadState === 'uploading' || item.uploadState === 'fetching'
          ? this.uploadReadyIn.get(item.id)
          : undefined;
      if (readyIn !== undefined) item.uploadReadyIn = readyIn;
    }
    return { items, total: count, queueRevision: room.queueRevision };
  }

  /** @param {string} roomId @param {{offset?: number, limit?: number, hiding?: number}} [options] hiding: RoomMystery.hiding */
  history(roomId, { offset = 0, limit = 50, hiding = 0 } = {}) {
    this.healthy();
    if (!UUID.test(roomId)) throw error('Room unavailable', 404);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw error('Invalid history page');
    }
    const queue = repositories(this.db).queue;
    const rows = queue.pageHistory(roomId, limit, offset, hiding);
    const count = queue.countHistory(roomId, hiding).count;
    return { items: rows.map(rowToEntry), total: count, queueRevision: this.room(roomId).queueRevision };
  }

  /** @param {string} roomId @param {{hiding?: number}} [options] hiding: RoomMystery.hiding */
  summary(roomId, { hiding = 0 } = {}) {
    this.healthy();
    if (!UUID.test(roomId)) return null;
    const pendingCount =
      /** @type {{c:number}|undefined} */ (repositories(this.db).queue.countPendingSummary(roomId))?.c || 0;
    const historyCount = repositories(this.db).queue.countHistory(roomId, hiding).count;
    const currentRow = repositories(this.db).queue.findCurrent(roomId);
    const nextRow = repositories(this.db).queue.findNextPending(roomId);
    // The ending card still describes the actual last occurrence, redacted by RoomMystery.
    const lastHistoryRow = repositories(this.db).queue.findLatestHistory(roomId);
    const roomRow = /** @type {{queueRevision:number,autoplay:number}|undefined} */ (
      repositories(this.db).rooms.findQueueSettings(roomId)
    );

    return {
      queueLength: pendingCount,
      historyLength: historyCount,
      pendingCount,
      historyCount,
      queueRevision: roomRow?.queueRevision ?? 0,
      autoplay: roomRow?.autoplay === 1,
      current: currentRow
        ? {
            id: currentRow.id,
            ...mediaFields(currentRow),
            position: currentRow.position,
            startedAt: currentRow.startedAt || null,
            revealedAt: currentRow.revealedAt || null,
          }
        : null,
      next: nextRow ? { id: nextRow.id, ...mediaFields(nextRow) } : null,
      lastHistory: lastHistoryRow
        ? {
            id: lastHistoryRow.id,
            ...mediaFields(lastHistoryRow),
            position: lastHistoryRow.position,
            outcome: lastHistoryRow.outcome || null,
            ...(lastHistoryRow.uploadState ? { uploadState: lastHistoryRow.uploadState } : {}),
            endedAt: lastHistoryRow.endedAt || null,
            revealedAt: lastHistoryRow.revealedAt || null,
          }
        : null,
    };
  }

  pruneHistory(roomId) {
    repositories(this.db).queue.trimHistory(roomId, roomId, this.maxHistory);
  }

  updateCurrentDuration(roomId, mediaId, duration) {
    this.healthy();
    if (!UUID.test(roomId || '') || typeof mediaId !== 'string' || !mediaId) return;
    if (!Number.isFinite(duration) || duration <= 0 || duration > 1e9) return;
    const at = this.now();
    return this.registry.transaction(() => {
      const repos = repositories(this.db);
      repos.queue.updateCurrentDuration(duration, at, roomId, mediaId);
      const row = this.room(roomId);
      if (row?.bookmark?.mediaId === mediaId) {
        repos.rooms.savePositionBookmark(JSON.stringify({ ...row.bookmark, duration }), at, roomId);
      }
      return this.store ? this.store.get(roomId) : undefined;
    });
  }
}

/** Whether a queue entry's upload is not yet playable. */
function uploadBlocked(entry) {
  return ['uploading', 'fetching', 'probing'].includes(entry?.uploadState);
}

module.exports = { RoomQueue, MAX_PENDING, MAX_HISTORY, uploadBlocked };
