// @ts-check
'use strict';
const { randomUUID } = require('node:crypto');
const { repositories } = require('./repositories');

const failure = (message, status = 409) => Object.assign(new Error(message), { status });

/**
 * A room's suggestions, kept in the database so they survive close and restart. A suggestion
 * lives while at least one account agrees with it: whoever suggested it is its first supporter,
 * and suggesting a video already suggested agrees with it. Every writer runs synchronously inside
 * the caller's transaction or its own; accepting removes the suggestion in the same transaction
 * that queues its video, so concurrent accepts add it once.
 */
class RoomSuggestions {
  /** @param {any} registry @param {{now?: () => number, limits?: any}} [options] */
  constructor(registry, { now = Date.now, limits = {} } = {}) {
    this.registry = registry;
    this.db = registry.db;
    this.now = now;
    this.maxRoom = limits.maxSuggestions ?? 25;
    this.maxLed = limits.maxSuggestionsPerViewer ?? 3;
  }
  get repo() {
    return repositories(this.db).suggestions;
  }
  decode(row) {
    return (
      row && {
        id: row.id,
        roomId: row.roomId,
        item: JSON.parse(row.item),
        createdAt: row.createdAt,
        supporters: JSON.parse(row.supporters),
      }
    );
  }
  /** @param {string} roomId */
  list(roomId) {
    return this.repo.list(roomId).map(row => this.decode(row));
  }
  /** @param {string} roomId @param {string} id */
  get(roomId, id) {
    return this.decode(this.repo.get(roomId, id));
  }
  /** One suggestion as a viewer sees it. @param {any} entry @param {string} canonical */
  view(entry, canonical) {
    return {
      id: entry.id,
      item: { ...entry.item },
      supporters: entry.supporters.map(supporter => supporter.name),
      agreed: entry.supporters.some(supporter => supporter.accountId === canonical),
      createdAt: entry.createdAt,
    };
  }
  /** @param {string} roomId @param {string} canonical */
  views(roomId, canonical) {
    return this.list(roomId).map(entry => this.view(entry, canonical));
  }
  /**
   * Suggests a server-described video, or agrees with it when it is already suggested.
   * @param {string} roomId @param {any} item @param {{accountId: string, name: string}} supporter
   * @param {() => string | null} duplicate why the video cannot be suggested (already queued or playing)
   */
  suggest(roomId, item, supporter, duplicate) {
    return this.registry.transaction(() => {
      const existing = this.repo.findByMedia(roomId, item.serverId, item.mediaId);
      if (existing) {
        this.repo.insertSupporter(existing.id, supporter.accountId, supporter.name, this.now());
        return this.get(roomId, existing.id);
      }
      const reason = duplicate();
      if (reason) throw failure(reason);
      if (this.repo.count(roomId) >= this.maxRoom)
        throw failure(`Suggestion limit reached (maximum ${this.maxRoom} pending items)`);
      // Only suggestions an account leads count toward its limit; agreeing is free.
      if (this.repo.countLed(roomId, supporter.accountId) >= this.maxLed)
        throw failure(`You already have ${this.maxLed} pending suggestions in this room`);
      const id = randomUUID(),
        at = this.now();
      this.repo.insert(id, roomId, item.serverId, item.mediaId, JSON.stringify(item), at);
      this.repo.insertSupporter(id, supporter.accountId, supporter.name, at);
      return this.get(roomId, id);
    });
  }
  /**
   * Agrees or withdraws. The last account to withdraw takes the suggestion away.
   * @returns the suggestion, or undefined once it is gone
   */
  agree(roomId, id, supporter, agree) {
    return this.registry.transaction(() => {
      if (!this.repo.get(roomId, id)) throw failure('Suggestion not found', 404);
      if (agree) this.repo.insertSupporter(id, supporter.accountId, supporter.name, this.now());
      else this.repo.deleteSupporter(id, supporter.accountId);
      if (!this.repo.countSupporters(id)) {
        this.repo.delete(roomId, id);
        return undefined;
      }
      return this.get(roomId, id);
    });
  }
  /** A host turns a suggestion down. */
  dismiss(roomId, id) {
    this.registry.transaction(() => {
      if (!this.repo.delete(roomId, id).changes) throw failure('Suggestion not found', 404);
    });
  }
  /**
   * Inside the transaction that queues an accepted suggestion's video: removes it, or refuses
   * when another accept or a dismissal already took it, which rolls the queue write back.
   * @returns the suggestion as it was
   */
  takeWithin(roomId, id) {
    const entry = this.get(roomId, id);
    if (!entry || !this.repo.delete(roomId, id).changes) throw failure('Suggestion not found', 404);
    return entry;
  }
  /** Resolve the suggestion only once the room reveals this exact source and title. */
  resolvePlayingWithin(roomId, entry) {
    const matching = this.repo.findByMedia(roomId, entry.serverId, entry.mediaId);
    return !!matching && !!this.repo.delete(roomId, matching.id).changes;
  }
  /** Room deletion cascades; a single-room reset clears them explicitly. Inside a transaction. */
  purgeWithin(roomId) {
    this.repo.deleteByRoom(roomId);
  }
}
module.exports = { RoomSuggestions };
