'use strict';

const { waitFor, runOperation } = require('./operation');

// Keep verified, rendered ASS input for the lifetime of its exact authorized
// source. A different owner gets a fresh lookup even if the video is shared.
const LIMIT = 8 * 1024 * 1024;
const MAX_WINDOWS = 16;
const MAX_AGE = 90000;

// FFmpeg's ASS timestamps are centiseconds. Preserve the original bytes and
// event order, including simultaneous layers and overrides. Unknown records
// or a changed header require a normal extraction with the full lookback.
function events(data, boundary, before) {
  if (!data.length) return { header: '', lines: [] };
  const raw = data.toString('latin1');
  const at = raw.search(/^Dialogue:/m);
  if (at < 0) return;
  const header = raw.slice(0, at),
    lines = [];
  const clock = (h, m, s, cs) => ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 100 + Number(cs);
  for (const line of raw.slice(at).split('\n')) {
    if (!line.trim()) continue;
    const m = /^Dialogue:\s*[^,]*,(\d+):(\d\d):(\d\d)\.(\d\d),(\d+):(\d\d):(\d\d)\.(\d\d),/.exec(line);
    if (!m) return;
    const start = clock(...m.slice(1, 5));
    // An event rounded up to the cut could also be present in the next file.
    if (before && start === boundary) return;
    if (before ? start < boundary && clock(...m.slice(5, 9)) > boundary : start >= boundary) lines.push(line);
  }
  return { header, lines };
}

function stitch(previous, next, boundary) {
  const a = events(previous, boundary, true);
  if (!a) return;
  const b = events(next, boundary, false);
  if (!b || (a.header && b.header && a.header !== b.header)) return;
  if (!a.lines.length && !b.lines.length) return Buffer.alloc(0);
  const data = Buffer.from((b.header || a.header) + [...a.lines, ...b.lines].join('\n') + '\n', 'latin1');
  return data.length <= 4 * 1024 * 1024 ? data : undefined;
}

function matches(entry, key) {
  return (
    entry.source === key.source &&
    entry.group === key.group &&
    entry.principal === key.principal &&
    entry.provider === key.provider &&
    entry.path === key.path &&
    entry.version === key.version &&
    entry.index === key.index &&
    entry.origin === key.origin
  );
}

class BurnWindows {
  constructor(available) {
    this.available = available;
    this.entries = new Set();
    this.bytes = 0;
  }
  // Plan around the work already in flight. A pending window is only
  // a scheduling hint. get() still checks ownership and retries a miss.
  coverage(key) {
    let end = key.start;
    const pending = this.pending;
    if (pending && !pending.controller.signal.aborted && matches(pending, key) && pending.start === key.start)
      end = pending.end;
    const now = performance.now();
    for (const entry of this.entries) {
      if (now - entry.at <= MAX_AGE && matches(entry, key) && entry.start <= key.start) end = Math.max(end, entry.end);
    }
    return end;
  }
  drop(entry) {
    if (this.entries.delete(entry)) this.bytes -= entry.data.length;
  }
  trim(reserve = 0) {
    const limit = Math.min(LIMIT, this.available() - reserve);
    for (const entry of this.entries) {
      if (this.bytes <= limit && this.entries.size <= MAX_WINDOWS) break;
      this.drop(entry);
    }
  }
  release(source) {
    if (this.pending && this.pending.source === source) this.pending.controller.abort();
    for (const entry of this.entries) if (entry.source === source) this.drop(entry);
  }
  close() {
    this.pending?.controller.abort();
    this.entries.clear();
    this.bytes = 0;
  }
  // Only one speculative read per converter. It must not make playback depend
  // on its success. A seek can cancel it and a failed read retries on demand.
  prepare(key, action) {
    if (this.pending) return;
    const controller = new AbortController();
    const job = (this.pending = { ...key, controller });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    job.done = Promise.resolve()
      .then(() =>
        runOperation(signal, () => {
          signal.throwIfAborted();
          return action(signal);
        }),
      )
      .catch(() => {})
      .finally(() => {
        if (this.pending === job) this.pending = undefined;
      });
    return job;
  }
  async get(key, signal, read, valid, ahead = false) {
    const pending = this.pending;
    if (!ahead && pending && pending.source === key.source) {
      if (matches(pending, key) && pending.start === key.start && pending.end >= key.end)
        await waitFor(pending.done, signal);
      else pending.controller.abort();
    }
    signal.throwIfAborted();
    let previous;
    const now = performance.now();
    for (const entry of this.entries) {
      if (now - entry.at > MAX_AGE) {
        this.drop(entry);
        continue;
      }
      if (!matches(entry, key)) continue;
      if (entry.start <= key.start && entry.end >= key.end && valid()) return entry.data;
      if (entry.end === key.start && key.origin === 0) previous = entry;
    }
    let data;
    if (previous && valid()) {
      const next = await read(0);
      signal.throwIfAborted();
      if (valid()) data = stitch(previous.data, next, key.start * 100);
    }
    data ??= await read(key.lookback);
    signal.throwIfAborted();
    if (valid()) {
      const entry = { ...key, at: performance.now(), data: Buffer.from(data) };
      this.entries.add(entry);
      this.bytes += entry.data.length;
      this.trim();
    }
    return data;
  }
}

module.exports = { BurnWindows };
