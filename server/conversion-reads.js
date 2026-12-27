'use strict';

const { Readable } = require('node:stream');

// An embedded text run inspects packets, extracts cues and then reads the same
// file again for the picture. A contiguous run may need its predecessor's
// final GOP for audio preroll, even if no subtitle preparation ran ahead.
// The pool grants spare capacity, never a reservation ahead of encoded chunks.
const PAGE = 256 * 1024;
const MAX_READ_BYTES = 160 * 1024 * 1024;
const TAIL_PAGES = (24 * 1024 * 1024) / PAGE;

function sameSource(a, b) {
  return (
    a.provider === b.provider &&
    a.start === b.start &&
    a.sourceKey === b.sourceKey &&
    a.principal === b.principal &&
    JSON.stringify(a.shareKey) === b.share &&
    a.lifecycleAbort === b.lifecycleAbort &&
    a.subtitleAbort === b.subtitleAbort
  );
}

function scope(source) {
  const { provider, start, sourceKey, principal, lifecycleAbort, subtitleAbort } = source;
  return {
    provider,
    start,
    sourceKey,
    principal,
    lifecycleAbort,
    subtitleAbort,
    share: JSON.stringify(source.shareKey),
  };
}

function authorized(state) {
  const { group, source, scope } = state;
  return (
    !state.dead &&
    (!group ||
      (sameSource(source, scope) &&
        !source.lifecycleAbort?.signal.aborted &&
        !source.subtitleAbort?.signal.aborted &&
        !source.ingest &&
        !source.audioSourceStart &&
        [...group.leases].some(lease => !lease.released && lease.source === source)))
  );
}

class ConversionReads {
  constructor(available) {
    this.available = available;
    this.pages = new Set();
    this.groups = new Map();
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
  drop(state) {
    state.dead = true;
    clearTimeout(state.expiry);
    for (const page of state.pages.values()) this.pages.delete(page);
    state.pages.clear();
    if (this.groups.get(state.group) === state) this.groups.delete(state.group);
  }
  release(source) {
    for (const state of this.groups.values()) if (state.source === source) this.drop(state);
  }
  close() {
    this.closed = true;
    for (const state of this.groups.values()) this.drop(state);
    for (const page of this.pages) page.owner.delete(page.key);
    this.pages.clear();
  }
  window(group, source, start) {
    if (!group) return new ReadWindow(this, { pages: new Map() });
    let state = this.groups.get(group);
    if (state) {
      if (state.next !== start || state.source !== source || !authorized(state)) this.drop(state);
      else state.active?.close(start);
      if (state.dead) state = undefined;
    }
    if (!state) {
      // The source object itself is the lease identity. Freeze the fields
      // checked on every bridge response, including a cloned subtitle input.
      state = { group, source, scope: scope(source), pages: new Map() };
      if (
        !source.sourceKey ||
        !source.provider ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !authorized(state) ||
        this.closed
      )
        this.drop(state);
      else this.groups.set(group, state);
    }
    clearTimeout(state.expiry);
    state.next = undefined;
    state.ahead = undefined;
    return (state.active = new ReadWindow(this, state, start));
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
  constructor(pool, state, start, speculative = false) {
    this.pool = pool;
    this.state = state;
    this.pages = state.pages;
    this.start = start;
    this.speculative = speculative;
  }
  expect(next) {
    if (this.state.active === this && Number.isSafeInteger(next) && next > this.start) this.state.next = next;
  }
  ahead(next) {
    const state = this.state;
    if (this.closed || state.active !== this || state.ahead || !authorized(state)) return;
    this.expect(next);
    if (state.next !== next || !Number.isSafeInteger(next)) return;
    return (state.ahead = new ReadWindow(this.pool, state, next, true));
  }
  close(next) {
    if (this.closed) return;
    this.closed = true;
    const state = this.state;
    if (this.speculative) {
      // The next foreground reader may already have claimed this window.
      if (state.ahead !== this) return;
      state.ahead = undefined;
      if (next === true) return;
    } else {
      if (!state.group || !Number.isSafeInteger(next) || next <= this.start || !authorized(state))
        return this.pool.drop(state);
      state.next = next;
      state.active = undefined;
      state.expiry = setTimeout(() => this.pool.drop(state), 30000).unref();
    }
    let kept = 0;
    for (const page of [...this.pages.values()].reverse()) {
      // Warmed pages belong to the next demux. Only cap the old tail.
      if (this.speculative ? page.window !== this.start : page.window >= next || ++kept <= TAIL_PAGES) continue;
      this.pages.delete(page.key);
      this.pool.pages.delete(page);
    }
  }
  touch(page) {
    if (!this.state.group || page.window > this.start) return;
    if (page.window !== this.start) page.played = undefined;
    page.window = this.start;
    this.pages.delete(page.key);
    this.pages.set(page.key, page);
  }
  // Only credit bytes after the bridge accepted them. A read starting in
  // the middle of a page cannot prove that its earlier bytes were served.
  played(at, length) {
    const end = at + length;
    for (let key = at - (at % PAGE); key < end; key += PAGE) {
      const page = this.pages.get(key);
      if (!page || page.window !== this.start) continue;
      const previous = page.played ?? page.from;
      if (at <= key + previous) page.played = Math.max(previous, Math.min(end - key, page.to));
    }
  }
  // A speculative demux may run alongside the previous video. Reclaim
  // only fully served pages from this group, keeping the latest GOP tail.
  reclaim() {
    if (!this.speculative || this.pool.bytes > this.pool.available()) return false;
    let oldest,
      count = 0;
    for (const page of this.pages.values()) {
      if (page.window >= this.start || page.played !== page.to) continue;
      oldest ||= page;
      if (++count <= TAIL_PAGES) continue;
      this.pages.delete(oldest.key);
      this.pool.pages.delete(oldest);
      return true;
    }
    return false;
  }
  matches(source, info) {
    const { first } = this.state;
    return (
      !this.closed &&
      !this.pool.closed &&
      authorized(this.state) &&
      source &&
      info &&
      sameSource(source, this.state.scope) &&
      info.size === first.size &&
      info.etag === first.etag &&
      info.modified === first.modified
    );
  }
  // At most one contiguous interval per page. Never expose unwritten bytes,
  // mutate a buffer already handed to a socket, or retain a whole upstream slab.
  save(at, bytes) {
    if (this.pool.closed || this.state.dead) return;
    for (let i = 0; !this.closed && i < bytes.length;) {
      const offset = (at + i) % PAGE,
        key = at + i - offset;
      const n = Math.min(bytes.length - i, PAGE - offset);
      let page = this.pages.get(key) || this.pool.allocate(this.pages, key, offset);
      if (!page && this.reclaim()) page = this.pool.allocate(this.pages, key, offset);
      if (page) this.touch(page);
      if (page && offset < page.from && offset + n >= page.from) {
        bytes.copy(page.data, offset, i, i + page.from - offset);
        page.from = offset;
        page.played = undefined;
      }
      if (page && offset <= page.to && offset + n > page.to) {
        bytes.copy(page.data, page.to, i + page.to - offset, i + n);
        page.to = offset + n;
      }
      i += n;
    }
  }
  lookup(at, last) {
    if (this.closed || this.state.dead || this.pool.closed) return;
    const offset = at % PAGE,
      page = this.pages.get(at - offset);
    if (!page || offset < page.from || offset >= page.to) return;
    // Borrowing a prefix must not give a failed lookahead ownership of it.
    if (!this.speculative || page.window === this.start) this.touch(page);
    return page.data.subarray(offset, Math.min(page.to, offset + last - at + 1));
  }
  // A speculative reply without usable range headers cannot establish a
  // cache hit. Only conflicting evidence invalidates the active picture read.
  async stopAhead(source, response) {
    const { first } = this.state;
    const size = /\/(\d+)$/.exec(response.headers.get('content-range') || '');
    const changed = (old, value) => old != null && value != null && old !== value;
    const invalid =
      !authorized(this.state) ||
      !sameSource(source, this.state.scope) ||
      response.status === 401 ||
      response.status === 403 ||
      changed(first?.size, size && Number(size[1])) ||
      changed(first?.etag, response.headers.get('etag')) ||
      changed(first?.modified, response.headers.get('last-modified'));
    if (invalid) this.pool.drop(this.state);
    this.close();
    await response.body?.cancel().catch(() => {});
    throw new Error(invalid ? 'Source changed during conversion' : 'Unverified speculative source range');
  }
  async *read(source, range, response, resume, signal) {
    const info = rangeInfo(range, response);
    if (!info || this.closed || this.state.dead || this.pool.closed) {
      if (this.speculative) await this.stopAhead(source, response);
      if (!info && !this.closed) this.pool.drop(this.state);
      yield* Readable.fromWeb(response.body);
      return;
    }
    this.state.scope ||= scope(source);
    this.state.first ||= info;
    if (!this.matches(source, info)) {
      if (this.speculative) await this.stopAhead(source, response);
      this.pool.drop(this.state);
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
          if (source.subtitleWindow || this.state.group) this.save(at, bytes);
          at += bytes.length;
          yield bytes;
          if (this.state.group && !source.subtitleWindow) this.played(at - bytes.length, bytes.length);
          // Audio preroll can start the picture read just before a cached
          // subtitle interval. Stop streaming at the overlap. Limit rejoins
          // even if memory pressure fragments the cache into many islands.
          if ((!source.subtitleWindow || this.state.group) && joins < 2 && at <= last) {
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
        if (!this.matches(source, info)) {
          if (!this.closed) this.pool.drop(this.state);
          throw new Error('Source changed during conversion');
        }
        yield piece;
        if (this.state.group && !source.subtitleWindow) this.played(at, piece.length);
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
        if (this.speculative) await this.stopAhead(source, response);
        if (!this.closed) this.pool.drop(this.state);
        await response.body?.cancel().catch(() => {});
        throw new Error('Source range changed during conversion');
      }
    }
  }
}

module.exports = { ConversionReads, rangeInfo };
