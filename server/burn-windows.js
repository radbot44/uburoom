'use strict';

const { isUtf8 } = require('node:buffer');
const { waitFor, runOperation } = require('./operation');

// Keep verified, rendered ASS input for the lifetime of its exact authorized
// source. A different owner gets a fresh lookup even if the video is shared.
const LIMIT = 8 * 1024 * 1024;
const MAX_WINDOWS = 16;
const MAX_AGE = 90000;
const MAX_ASS = 4 * 1024 * 1024;
const STYLE_FORMAT =
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, ' +
  'Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding';
const clock = (h, m, s, cs) => ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 100 + Number(cs);

// Only compare the native layout emitted by the ASS muxer. A second format,
// hidden section or retimed script could change how libass reads the same
// bytes. Unsupported layouts still work through ordinary verified demux.
function activeEvents(data, start, end) {
  if (!Buffer.isBuffer(data) || data.length > MAX_ASS || !isUtf8(data)) return;
  if (!data.length) return { header: '', lines: [] };
  const raw = data.toString();
  if (!raw.endsWith('\n') || /\r(?!\n)|(?![\r\n\t])\p{Cc}|\p{Zl}|\p{Zp}/u.test(raw)) return;
  const format =
    /^\[Events\]\r?\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r?\n/m.exec(
      raw.slice(0, 16384),
    );
  if (!format) return;
  const intro = raw
    .slice(0, format.index)
    .split(/\r?\n/)
    .filter(line => line && !line.startsWith(';'));
  const styles = intro.indexOf('[V4+ Styles]');
  if (intro[0] !== '[Script Info]' || styles < 2 || styles + 2 >= intro.length) return;
  let version = false;
  for (const line of intro.slice(1, styles)) {
    const key = /^([A-Za-z][A-Za-z0-9 ]*):/.exec(line)?.[1].trim();
    if (!key || /^(Dialogue|Comment|Format|Style|Command|Movie|Picture|Sound)$/i.test(key)) return;
    if (/^Timer$/i.test(key) && !/^Timer: 100(?:\.0+)?$/.test(line)) return;
    if (/^ScriptType$/i.test(key)) {
      if (version || line !== 'ScriptType: v4.00+') return;
      version = true;
    }
  }
  if (!version || intro[styles + 1] !== STYLE_FORMAT) return;
  for (const row of intro.slice(styles + 2)) {
    const fields = row.slice(7).split(',');
    if (!row.startsWith('Style: ') || fields.length !== 23 || fields.some(field => !field.trim())) return;
  }

  const header = raw.slice(0, format.index + format[0].length);
  const lines = [];
  for (let at = header.length; at < raw.length;) {
    const next = raw.indexOf('\n', at) + 1;
    const line = raw.slice(at, next);
    const event =
      /^Dialogue: -?\d{1,10},(\d):([0-5]\d):([0-5]\d)\.(\d\d),(\d):([0-5]\d):([0-5]\d)\.(\d\d),[^,]+,[^,]*,(?:\d{1,10},){3}[^,]*,/.exec(
        line,
      );
    if (!event) return;
    const from = clock(...event.slice(1, 5)) / 100;
    const until = clock(...event.slice(5, 9)) / 100;
    if (from >= until) return;
    if (from < end && until > start) lines.push(line);
    at = next;
  }
  return { header, lines };
}

// Compare independently at each cut. Preserve the complete original lines
// (including their endings), ordering, layers, overrides and exact timing.
// A verified quiet window is an empty Buffer, with no header to compare.
function matchesAssChunk(predicted, verified, startSeconds, endSeconds) {
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds < 0 || endSeconds <= startSeconds)
    return false;
  const a = activeEvents(predicted, startSeconds, endSeconds);
  if (!a) return false;
  if (predicted === verified) return true;
  const b = activeEvents(verified, startSeconds, endSeconds);
  if (!b || (a.header && b.header && a.header !== b.header)) return false;
  return a.lines.length === b.lines.length && a.lines.every((line, i) => line === b.lines[i]);
}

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
  return data.length <= MAX_ASS ? data : undefined;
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
  async get(key, signal, read, valid, ahead = false, fresh) {
    const pending = this.pending;
    if ((!ahead || fresh) && pending && pending.source === key.source) {
      if (!fresh && matches(pending, key) && pending.start === key.start && pending.end >= key.end)
        await waitFor(pending.done, signal);
      else pending.controller.abort();
    }
    signal.throwIfAborted();
    // An independent check must read its own packets. Only its just-verified
    // predecessor may carry an overlapping line across the second cut.
    let previous = key.origin === 0 ? fresh?.previous : undefined;
    const now = performance.now();
    for (const entry of this.entries) {
      if (now - entry.at > MAX_AGE) {
        this.drop(entry);
        continue;
      }
      if (fresh || !matches(entry, key)) continue;
      if (entry.start <= key.start && entry.end >= key.end && valid()) return entry.data;
      if (entry.end === key.start && key.origin === 0) previous = entry.data;
    }
    let data;
    if (previous && valid()) {
      const next = await read(0);
      signal.throwIfAborted();
      if (valid()) data = stitch(previous, next, key.start * 100);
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

module.exports = { BurnWindows, matchesAssChunk };
