// @ts-check
'use strict';
const path = require('node:path');

const TYPES = {
  '.mkv': 'video/x-matroska',
  '.mka': 'audio/x-matroska',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
};
/** The extension a response's type names, for a file whose name has none. */
const EXTENSIONS = {
  'video/x-matroska': '.mkv',
  'video/webm': '.webm',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/mp2t': '.ts',
  'audio/mp4': '.m4a',
  'audio/webm': '.weba',
};

const contentType = name => TYPES[path.extname(name || '').toLowerCase()] || 'application/octet-stream';

/**
 * One `Range: bytes=` header against what can be read: `null` with no header, `'invalid'` when it is
 * malformed or asks for more than one range, else the first and last byte (inclusive, `end` capped).
 * @param {string | undefined} header
 * @param {number} length - Bytes readable now.
 * @returns {null | 'invalid' | 'unsatisfiable' | {start: number, end: number}}
 */
function parseRange(header, length) {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2])) return 'invalid';
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || !length) return 'unsatisfiable';
    return { start: Math.max(0, length - suffix), end: length - 1 };
  }
  const start = Number(match[1]),
    end = match[2] ? Number(match[2]) : Math.max(start, length - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return 'invalid';
  if (start >= length) return 'unsatisfiable';
  return { start, end: Math.min(end, length - 1) };
}

/** An entity tag's opaque part, so a weak tag of a copy still being written matches its strong one. */
const opaque = tag =>
  String(tag || '')
    .trim()
    .replace(/^W\//, '');

/**
 * Whether conditional headers let this request go ahead: `If-Match` refuses (412) a changed file,
 * `If-Range` downgrades a resumed request for changed bytes to the whole file.
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {string} etag
 * @returns {{ok: boolean, useRange: boolean}}
 */
function conditions(headers, etag) {
  const match = headers['if-match'];
  if (
    match !== undefined &&
    !String(match)
      .split(',')
      .some(tag => tag.trim() === '*' || opaque(tag) === opaque(etag))
  )
    return { ok: false, useRange: false };
  const ifRange = headers['if-range'];
  return { ok: true, useRange: ifRange === undefined || opaque(ifRange) === opaque(etag) };
}

/** `Content-Disposition` for saving the file under its own name. */
function disposition(name) {
  const plain = String(name || 'download')
    .replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, '_')
    .slice(0, 200);
  const ascii = plain.replace(/[^\x20-\x7e]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(plain)}`;
}

/**
 * The server-wide cap on download serving (`downloads.max_upload_mbps`), shared by every response in
 * arrival order. A cap of 0 lets bytes through at once.
 */
class UploadCap {
  /** @param {number} mbps @param {{now?: () => number}} [options] */
  constructor(mbps, { now = () => performance.now() } = {}) {
    this.rate = (mbps * 1e6) / 8 / 1000; // bytes per millisecond
    this.now = now;
    this.next = 0;
  }
  get capped() {
    return this.rate > 0;
  }
  /**
   * Waits until `bytes` may be sent.
   * @param {number} bytes @param {AbortSignal} [signal]
   */
  async take(bytes, signal) {
    if (!this.capped) return;
    const now = this.now();
    // A quarter second of credit, so a burst does not wait on its first piece.
    const start = Math.max(this.next, now - 250);
    this.next = start + bytes / this.rate;
    const wait = this.next - now;
    if (wait > 1) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(done, wait);
        function done() {
          signal?.removeEventListener('abort', aborted);
          resolve(undefined);
        }
        function aborted() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        signal?.addEventListener('abort', aborted, { once: true });
      });
    }
  }
}

/**
 * Writes a body to a response through the upload cap, honouring backpressure; resolves when written,
 * rejects when the response closes or the signal aborts first.
 * @param {AsyncIterable<Uint8Array>} body
 * @param {import('node:http').ServerResponse} res
 * @param {{cap: UploadCap, signal?: AbortSignal, onBytes?: (n: number) => void}} options
 */
async function send(body, res, { cap, signal, onBytes }) {
  const closed = new Promise((_, reject) => {
    res.once('close', () => reject(Object.assign(new Error('Download connection closed'), { closed: true })));
  });
  closed.catch(() => {});
  for await (const piece of body) {
    signal?.throwIfAborted();
    if (res.destroyed) throw Object.assign(new Error('Download connection closed'), { closed: true });
    // Large pieces are cut so the cap stays smooth.
    for (let at = 0; at < piece.length; at += 64 * 1024) {
      const part = piece.subarray(at, at + 64 * 1024);
      await Promise.race([cap.take(part.length, signal), closed]);
      onBytes?.(part.length);
      if (!res.write(part)) await Promise.race([new Promise(resolve => res.once('drain', resolve)), closed]);
    }
  }
  res.end();
}

module.exports = { parseRange, conditions, disposition, contentType, EXTENSIONS, UploadCap, send, opaque };
