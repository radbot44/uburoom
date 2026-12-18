// @ts-check
'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');

/**
 * The prepared-file store: files uburoom makes or fetches for downloads (converted copies, and originals
 * whose source cannot be read again later, such as YouTube's cache), one folder, one JSON manifest per
 * copy beside its file. A copy is shared by everyone who asks for the same settings of the same file.
 *
 * - Status is truthful: `queued` (waiting for a conversion job), `preparing` (being written; bytes
 *   already written can be read), `ready` (finished, with size, ETag and SHA-256), `failed` (with a reason).
 * - People who asked for a copy hold it; `max_copies_per_person` counts holds on copies that are not failed.
 * - A copy is deleted `keep_hours` after its last use, never while a download of it is still running.
 * - New copies must fit the disk budget; copies nobody holds go first, least recently used first.
 * - A restart cannot resume an encode: an unfinished copy starts again as a new attempt, whose ETag differs.
 *
 * @typedef {'queued'|'preparing'|'ready'|'failed'} CopyStatus
 * @typedef {Object} Copy
 * @property {string} id
 * @property {string} key - Everything that makes its bytes what they are.
 * @property {'converted'|'fetched'} kind
 * @property {string} serverId
 * @property {string} sourceId
 * @property {string} mediaId
 * @property {string} library
 * @property {string} title
 * @property {string} [subtitle]
 * @property {string} name - The file name to save as.
 * @property {string} [contentType]
 * @property {any} settings - For a converted copy: quality, audio, subtitles; recorded as asked.
 * @property {CopyStatus} status
 * @property {string} [reason]
 * @property {number} attempt
 * @property {string[]} holders
 * @property {Record<string, string>} [grantHashes] - Last grant per holder, for release only after expiry or restart.
 * @property {number} created
 * @property {number} lastUsed
 * @property {number} [finished]
 * @property {number} [size]
 * @property {string} [sha256]
 * @property {number} [mutablePrefix] - Bytes before the first cluster, rewritten when the copy is finished.
 * @property {boolean} [cuesAtFront]
 * @property {number} [estimatedTotal]
 * @property {number} [reserved] - Bytes set aside in the budget while it is written.
 */

const ACTIVE = new Set(['queued', 'preparing', 'ready']),
  STATUSES = new Set([...ACTIVE, 'failed']);
const ID = /^[a-f0-9]{32}$/;

class PreparedStore extends EventEmitter {
  /**
   * @param {{directory: string, maxTotalBytes: number, keepMs: number, now?: () => number, logger?: any}} options
   */
  constructor({ directory, maxTotalBytes, keepMs, now = Date.now, logger }) {
    super();
    this.setMaxListeners(0);
    this.directory = directory;
    this.maxTotalBytes = maxTotalBytes;
    this.keepMs = keepMs;
    this.now = now;
    this.logger = logger;
    /** @type {Map<string, Copy>} */
    this.copies = new Map();
    /** Open downloads per copy id. */
    this.readers = new Map();
    /** Bytes written so far, per copy being prepared (kept in memory; the file says the rest). */
    this.progress = new Map();
    this.writes = new Map();
  }
  static id(key) {
    return createHash('sha256').update(key).digest('hex').slice(0, 32);
  }
  file(copy) {
    return path.join(this.directory, `${copy.id}.${copy.attempt}${path.extname(copy.name) || '.bin'}`);
  }
  manifest(id) {
    return path.join(this.directory, id + '.json');
  }
  /**
   * Reads the manifests. Copies that were queued or being written start again as a new attempt (their
   * partial file is deleted); only generated orphan files are removed.
   * @returns {Promise<Copy[]>} The copies to start again.
   */
  async open() {
    await fsp.mkdir(this.directory, { recursive: true });
    const restart = [];
    const names = (await fsp.readdir(this.directory, { withFileTypes: true }))
      .filter(entry => entry.isFile())
      .map(entry => entry.name);
    for (const name of names) {
      if (!name.endsWith('.json') || !ID.test(name.slice(0, -5))) continue;
      let copy;
      try {
        copy = JSON.parse(await fsp.readFile(path.join(this.directory, name), 'utf8'));
      } catch {
        await fsp.rm(path.join(this.directory, name), { force: true });
        continue;
      }
      if (
        !copy ||
        !Number.isSafeInteger(copy.attempt) ||
        copy.attempt < 1 ||
        typeof copy.name !== 'string' ||
        copy.id !== name.slice(0, -5) ||
        !STATUSES.has(copy.status) ||
        !Array.isArray(copy.holders)
      )
        continue;
      this.copies.set(copy.id, copy);
      if (copy.status === 'queued' || copy.status === 'preparing') {
        await fsp.rm(this.file(copy), { force: true });
        copy.attempt++;
        copy.status = 'queued';
        delete copy.reason;
        delete copy.size;
        delete copy.sha256;
        delete copy.mutablePrefix;
        if (copy.holders.length) restart.push(copy);
        await this.save(copy);
      } else if (copy.status === 'ready') {
        try {
          const stat = await fsp.stat(this.file(copy));
          if (stat.size !== copy.size) throw new Error('size');
        } catch {
          await this.remove(copy);
        }
      }
    }
    const kept = new Set(
      [...this.copies.values()].flatMap(copy => [copy.id + '.json', path.basename(this.file(copy))]),
    );
    for (const name of names)
      if (!kept.has(name) && /^[a-f0-9]{32}\.[1-9]\d*\.[a-zA-Z0-9]{1,12}$/.test(name))
        await fsp.rm(path.join(this.directory, name), { force: true });
    for (const copy of [...this.copies.values()])
      if (!copy.holders.length && copy.status !== 'ready') await this.remove(copy);
    return restart;
  }
  get(id) {
    return this.copies.get(id);
  }
  /** Writes a copy's manifest (in order, through a temporary file). */
  save(copy) {
    const previous = this.writes.get(copy.id) || Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        if (this.copies.get(copy.id) !== copy) return;
        const file = this.manifest(copy.id),
          temporary = file + '.' + process.pid + '.tmp';
        const { reserved, estimatedTotal, ...stored } = copy;
        await fsp.writeFile(temporary, JSON.stringify(stored));
        await fsp.rename(temporary, file);
      });
    this.writes.set(copy.id, next);
    next
      .finally(() => {
        if (this.writes.get(copy.id) === next) this.writes.delete(copy.id);
      })
      .catch(() => {});
    return next;
  }
  /**
   * The copy with this key, made (queued) when there is none; a failed one with the same key starts again.
   * @param {Omit<Copy, 'id'|'status'|'attempt'|'holders'|'created'|'lastUsed'>} fields
   */
  async ensure(fields) {
    const id = PreparedStore.id(fields.key);
    let copy = this.copies.get(id);
    if (copy && copy.status !== 'failed') return { copy, created: false };
    if (copy) {
      await fsp.rm(this.file(copy), { force: true });
      copy.attempt++;
      copy.status = 'queued';
      delete copy.reason;
      copy.lastUsed = this.now();
      await this.save(copy);
      return { copy, created: true };
    }
    copy = { ...fields, id, status: 'queued', attempt: 1, holders: [], created: this.now(), lastUsed: this.now() };
    this.copies.set(id, copy);
    await this.save(copy);
    return { copy, created: true };
  }
  /** Copies this person holds that count against their limit. */
  heldBy(userId) {
    return [...this.copies.values()].filter(copy => ACTIVE.has(copy.status) && copy.holders.includes(userId));
  }
  async hold(copy, userId, grantId) {
    copy.lastUsed = this.now();
    const held = copy.holders.includes(userId);
    const previous = copy.grantHashes?.[userId];
    if (!held) copy.holders.push(userId);
    if (grantId) (copy.grantHashes ??= {})[userId] = PreparedStore.id(grantId);
    try {
      await this.save(copy);
    } catch (error) {
      if (!held) copy.holders = copy.holders.filter(holder => holder !== userId);
      if (previous) copy.grantHashes[userId] = previous;
      else if (copy.grantHashes) delete copy.grantHashes[userId];
      throw error;
    }
  }
  /** An old DELETE must never release a later grant or another person's hold on the same copy. */
  heldForRelease(userId, grantId, etag) {
    const hash = PreparedStore.id(grantId);
    let legacy;
    for (const copy of this.copies.values()) {
      if (!copy.holders.includes(userId)) continue;
      const expected = copy.grantHashes?.[userId];
      if (expected === hash) return copy;
      // Older manifests only have the holder and the copy identified by the download's ETag.
      if (!expected && etag?.replace(/^W\//, '') === `"c-${copy.id}-${copy.attempt}"`) legacy = copy;
    }
    return legacy;
  }
  /** Lets go of a person's hold; resolves whether anyone still holds the copy. */
  async release(copy, userId) {
    const hash = copy.grantHashes?.[userId];
    copy.holders = copy.holders.filter(holder => holder !== userId);
    if (copy.grantHashes) delete copy.grantHashes[userId];
    try {
      await this.save(copy);
    } catch (error) {
      // A retry must still find this hold if the manifest write failed.
      if (!copy.holders.includes(userId)) copy.holders.push(userId);
      if (hash) copy.grantHashes[userId] ??= hash;
      throw error;
    }
    return copy.holders.length > 0;
  }
  async set(copy, patch) {
    Object.assign(copy, patch);
    await this.save(copy);
    this.emit('change', copy);
  }
  /** Bytes written so far: the finished size, or what the encoder has put on disk. */
  async written(copy) {
    if (copy.status === 'ready') return copy.size || 0;
    try {
      return (await fsp.stat(this.file(copy))).size;
    } catch {
      return 0;
    }
  }
  /** Marks a copy in use for the length of one download; returns the release. */
  reading(copy) {
    copy.lastUsed = this.now();
    this.readers.set(copy.id, (this.readers.get(copy.id) || 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      copy.lastUsed = this.now();
      const left = (this.readers.get(copy.id) || 1) - 1;
      if (left) this.readers.set(copy.id, left);
      else this.readers.delete(copy.id);
    };
  }
  /** Disk the store's copies take or have set aside. */
  usedBytes(except) {
    let total = 0;
    for (const copy of this.copies.values()) {
      if (copy === except) continue;
      if (copy.status === 'ready') total += copy.size || 0;
      else if (copy.status !== 'failed') total += Math.max(copy.reserved || 0, this.progress.get(copy.id) || 0);
    }
    return total;
  }
  /**
   * Sets aside room for a copy about to be written, removing copies nobody holds or reads (oldest use first)
   * to make it. Resolves false when it cannot fit.
   * @param {Copy} copy @param {number} bytes
   */
  async reserve(copy, bytes) {
    if (bytes > this.maxTotalBytes) return false;
    const spare = [...this.copies.values()]
      .filter(other => other !== copy && !other.holders.length && !this.readers.get(other.id))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    while (this.usedBytes(copy) + bytes > this.maxTotalBytes) {
      const next = spare.shift();
      if (!next) return false;
      await this.remove(next);
    }
    copy.reserved = bytes;
    return true;
  }
  /** Deletes a copy's file and manifest. */
  async remove(copy) {
    if (this.copies.get(copy.id) !== copy) return;
    this.copies.delete(copy.id);
    this.progress.delete(copy.id);
    await (this.writes.get(copy.id) || Promise.resolve()).catch(() => {});
    await Promise.all([fsp.rm(this.file(copy), { force: true }), fsp.rm(this.manifest(copy.id), { force: true })]);
    this.emit('removed', copy);
  }
  /**
   * Removes copies past `keep_hours` since their last use (failed ones too), unless a download of them
   * is still running; resolves the copies removed.
   */
  async sweep() {
    const removed = [];
    for (const copy of [...this.copies.values()]) {
      if (this.readers.get(copy.id)) continue;
      if (copy.status === 'queued' || copy.status === 'preparing') continue;
      if (this.now() - copy.lastUsed < this.keepMs) continue;
      await this.remove(copy);
      removed.push(copy);
    }
    return removed;
  }
  async close() {
    await Promise.allSettled([...this.writes.values()]);
  }
}

module.exports = { PreparedStore };
