// @ts-check
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');

const MAX_BYTES = 1024 * 1024;
const STAGED_MS = 15 * 60000;
const MAX_STAGED = 50;
const TOKEN = /^[0-9a-f]{32}$/;
const EVENT_ID = /^[0-9a-f-]{36}$/i;
/** @type {Record<string, string>} */
const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** @param {Buffer} bytes */
function sniff(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  return undefined;
}

/**
 * A watch night's own cover, chosen in the scheduler instead of the lineup's art.
 * An upload is staged first (socket messages are small) and named by a token that
 * only its uploader can use; Schedule or Save then keeps it beside the database as
 * event-covers/<event id>.<ext>. A cover whose night is gone is removed by sweep().
 */
class EventCovers {
  /** @param {string} [dataDirectory] without one (an in-memory database), covers stay in memory */
  constructor(dataDirectory) {
    this.directory = dataDirectory ? path.join(dataDirectory, 'event-covers') : undefined;
    /** @type {Map<string, {bytes: Buffer, type: string}>} */
    this.memory = new Map();
    /** @type {Map<string, {owner: string, bytes: Buffer, type: string, expires: number}>} */
    this.staged = new Map();
    /** @type {Map<string, {key: string, image: string, type: string, bytes: Buffer} | null>} */
    this.cache = new Map();
  }
  /**
   * @param {string} owner the uploading account
   * @param {Buffer} bytes
   */
  stage(owner, bytes) {
    if (bytes.length > MAX_BYTES) throw Object.assign(new Error('Use a cover image of up to 1 MB.'), { status: 413 });
    const type = sniff(bytes);
    if (!type) throw Object.assign(new Error('Use a JPEG, PNG or WebP cover image.'), { status: 415 });
    const now = Date.now();
    for (const [token, entry] of this.staged) if (entry.expires <= now) this.staged.delete(token);
    if (this.staged.size >= MAX_STAGED) this.staged.delete(this.staged.keys().next().value);
    const token = randomBytes(16).toString('hex');
    this.staged.set(token, { owner, bytes, type, expires: now + STAGED_MS });
    return token;
  }
  /**
   * The staged upload a Schedule or Save names; refuses another person's or an expired one.
   * @param {string} owner
   * @param {string} token
   */
  take(owner, token) {
    const entry = TOKEN.test(token) ? this.staged.get(token) : undefined;
    if (!entry || entry.owner !== owner || entry.expires <= Date.now())
      throw Object.assign(new Error('Upload the cover image again.'), { status: 409 });
    return entry;
  }
  /**
   * @param {string} eventId
   * @param {{bytes: Buffer, type: string}} cover
   */
  save(eventId, cover) {
    if (!EVENT_ID.test(eventId)) throw new Error('Invalid event');
    for (const [token, entry] of this.staged) if (entry.bytes === cover.bytes) this.staged.delete(token);
    this.cache.delete(eventId);
    if (!this.directory) {
      this.memory.set(eventId, { bytes: cover.bytes, type: cover.type });
      return;
    }
    fs.mkdirSync(this.directory, { recursive: true });
    const file = path.join(this.directory, eventId + '.' + EXTENSIONS[cover.type]);
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, cover.bytes, { mode: 0o600 });
    this.removeFiles(eventId, file);
    fs.renameSync(temporary, file);
  }
  /** @param {string} eventId */
  remove(eventId) {
    if (!EVENT_ID.test(eventId)) return;
    this.removeFiles(eventId);
    this.cache.delete(eventId);
  }
  /**
   * @param {string} eventId
   * @param {string} [keep]
   */
  removeFiles(eventId, keep) {
    this.memory.delete(eventId);
    if (!this.directory) return;
    for (const extension of Object.values(EXTENSIONS)) {
      const file = path.join(this.directory, eventId + '.' + extension);
      if (file !== keep) fs.rmSync(file, { force: true });
    }
  }
  /**
   * The night's cover, or null when it follows its lineup.
   * @param {string} eventId
   */
  get(eventId) {
    if (!EVENT_ID.test(eventId)) return null;
    if (this.cache.has(eventId)) return this.cache.get(eventId) || null;
    let found = null;
    const describe = (/** @type {Buffer} */ bytes, /** @type {string} */ type) => ({
      key: 'custom:' + createHash('sha256').update(bytes).digest('hex').slice(0, 16),
      type,
      bytes,
      image: `data:${type};base64,${bytes.toString('base64')}`,
    });
    const held = this.memory.get(eventId);
    if (held) found = describe(held.bytes, held.type);
    else if (this.directory)
      for (const [type, extension] of Object.entries(EXTENSIONS)) {
        try {
          found = describe(fs.readFileSync(path.join(this.directory, eventId + '.' + extension)), type);
          break;
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
        }
      }
    this.cache.set(eventId, found);
    return found;
  }
  /**
   * Removes covers whose night no longer exists (a deleted room takes its nights with it).
   * @param {(eventId: string) => boolean} exists
   */
  sweep(exists) {
    for (const eventId of this.memory.keys()) if (!exists(eventId)) this.remove(eventId);
    if (!this.directory) return;
    let names;
    try {
      names = fs.readdirSync(this.directory);
    } catch {
      return;
    }
    for (const name of names) {
      const eventId = name.split('.')[0];
      if (name.endsWith('.tmp')) fs.rmSync(path.join(this.directory, name), { force: true });
      else if (EVENT_ID.test(eventId) && !exists(eventId)) this.remove(eventId);
    }
  }
}

module.exports = { EventCovers, MAX_BYTES, TOKEN };
