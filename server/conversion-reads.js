'use strict';

const { Readable } = require('node:stream');

// An embedded text run inspects packets, extracts cues and then reads the same
// file again for the picture. Keep only bytes already streamed for this attempt.
// The pool grants spare capacity, never a reservation ahead of encoded chunks.
const PAGE = 256 * 1024;
const MAX_READ_BYTES = 160 * 1024 * 1024;

class ConversionReads {
  constructor(available) {
    this.available = available;
    this.pages = new Set();
  }
  get bytes() {
    return this.pages.size * PAGE;
  }
  allocate(owner, key, offset) {
    if (this.bytes + PAGE > Math.min(MAX_READ_BYTES, this.available())) return;
    const page = { owner, key, from: offset, to: offset, data: Buffer.allocUnsafe(PAGE) };
    owner.set(key, page);
    this.pages.add(page);
    return page;
  }
  trim(reserve = 0) {
    const allowance = this.available() - reserve;
    for (const page of this.pages) {
      if (this.bytes <= allowance) break;
      page.owner.delete(page.key);
      this.pages.delete(page);
    }
  }
  window() {
    return new ReadWindow(this);
  }
}

// A prior response never authorizes another request. Require the provider to
// accept the exact range first, and reuse only identity-encoded, sized ranges.
function rangeInfo(range, response) {
  if (response.status !== 206 || response.headers.get('content-encoding')) return;
  const asked = /^bytes=(\d+)-(\d*)$/.exec(range || '');
  const got = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
  if (!asked || !got) return;
  const [, from, last, size] = got.map(Number);
  if (
    !Number.isSafeInteger(size) ||
    from !== Number(asked[1]) ||
    from > last ||
    last !== (asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1) ||
    Number(response.headers.get('content-length')) !== last + 1 - from
  )
    return;
  return { from, last, size, etag: response.headers.get('etag'), modified: response.headers.get('last-modified') };
}

class ReadWindow {
  constructor(pool) {
    this.pool = pool;
    this.pages = new Map();
  }
  close() {
    this.closed = true;
    for (const page of this.pages.values()) this.pool.pages.delete(page);
    this.pages.clear();
  }
  matches(source, info) {
    const first = this.first;
    return (
      !this.closed &&
      source &&
      info &&
      source.provider === first.provider &&
      source.start === first.start &&
      source.sourceKey === first.sourceKey &&
      source.principal === first.principal &&
      info.size === first.size &&
      info.etag === first.etag &&
      info.modified === first.modified
    );
  }
  // At most one contiguous interval per page. Never expose unwritten bytes,
  // mutate a buffer already handed to a socket, or retain a whole upstream slab.
  save(at, bytes) {
    for (let i = 0; !this.closed && i < bytes.length;) {
      const offset = (at + i) % PAGE,
        key = at + i - offset;
      const n = Math.min(bytes.length - i, PAGE - offset);
      const page = this.pages.get(key) || this.pool.allocate(this.pages, key, offset);
      if (page && offset <= page.to && offset + n > page.to) {
        bytes.copy(page.data, page.to, i + page.to - offset, i + n);
        page.to = offset + n;
      }
      i += n;
    }
  }
  lookup(at, last) {
    const offset = at % PAGE,
      page = this.pages.get(at - offset);
    if (!page || offset < page.from || offset >= page.to) return;
    return page.data.subarray(offset, Math.min(page.to, offset + last - at + 1));
  }
  async *read(source, range, response, resume, signal) {
    const info = rangeInfo(range, response);
    if (!info || this.closed) {
      yield* Readable.fromWeb(response.body);
      return;
    }
    this.first ||= {
      ...info,
      provider: source.provider,
      start: source.start,
      sourceKey: source.sourceKey,
      principal: source.principal,
    };
    if (!this.matches(source, info)) {
      this.close();
      yield* Readable.fromWeb(response.body);
      return;
    }
    let at = info.from;
    const last = info.last;
    let piece = this.lookup(at, last);
    if (piece) await response.body.cancel().catch(() => {});
    for (let joins = 0; ; joins++) {
      if (!piece) {
        for await (const bytes of Readable.fromWeb(response.body)) {
          signal.throwIfAborted();
          if (at + bytes.length > last + 1) throw new Error('Source exceeded requested range');
          if (source.subtitleWindow) this.save(at, bytes);
          at += bytes.length;
          yield bytes;
          // Audio preroll can start the picture read just before a cached
          // subtitle interval. Stop streaming at the overlap. Limit rejoins
          // even if memory pressure fragments the cache into many islands.
          if (!source.subtitleWindow && joins < 2 && at <= last) {
            piece = this.lookup(at, last);
            if (piece) break;
          }
        }
        if (!piece) {
          if (at !== last + 1) throw new Error('Incomplete source range');
          return;
        }
      }
      while (piece) {
        signal.throwIfAborted();
        yield piece;
        at += piece.length;
        if (at > last) return;
        piece = this.lookup(at, last);
      }
      // The cached prefix can end at an arbitrary seek or be reclaimed while
      // the consumer is paused. Reopen only the missing suffix and verify it.
      const suffix = 'bytes=' + at + '-' + last;
      response = await resume(suffix);
      const tail = rangeInfo(suffix, response);
      if (!this.matches(source, tail) || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Source range changed during conversion');
      }
    }
  }
}

module.exports = { ConversionReads, rangeInfo };
