'use strict';

const { createHash } = require('node:crypto');
const { indexedAss, predictAss } = require('./ass-index');
const { rangeInfo } = require('./conversion-reads');
const { read } = require('./subtitle-resources');

// A Cue table is a seek hint, not proof of coverage. Keep only bounded
// framecrc metadata, never credentials, subtitle text or a source lease.
// Every hit needs new authorized range responses from the current provider.
const MAX_WINDOWS = 256;
const MAX_ROOM_WINDOWS = 16;
const MAX_PACKETS = 8192;
const REVISION_TTL = 2 * 60 * 60000;
const ROOM_TTL = 5 * 60000;
const STRONG_ETAG = /^"[\x21\x23-\x7e]{1,256}"$/;

// Paths, validators and even provider-specific source keys may contain
// credentials. Keep none of them in the inventory.
function digest(fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('base64url');
}

function revision(file) {
  return digest([file.size, file.etag, file.modified]);
}

function sameFile(a, b) {
  return a && b && a.size === b.size && a.etag === b.etag && a.modified === b.modified;
}

function observeRange(state, range, response) {
  const file = rangeInfo(range, response);
  if (file && state.file && !sameFile(state.file, file)) state.revisionChanged = true;
  if (!file || state.revisionChanged) state.unverified = true;
  else state.file = file;
}

function validWindow(key, lookback) {
  return (
    Number.isFinite(lookback) &&
    lookback >= 0 &&
    lookback <= 60 &&
    Number.isFinite(key.start) &&
    key.start >= 0 &&
    Number.isFinite(key.end) &&
    key.end > key.start &&
    key.end - key.start <= 120
  );
}

// Copy only verified framecrc fields. In particular, never retain the
// capture object, an input URL, subtitle text or a reference to its owner.
function packetsFor(capture, index) {
  const packets = new Map();
  let count = 0;
  for (const stream of [index, ...capture.siblings]) {
    const records = capture.verified.get(stream);
    if (!Array.isArray(records) || records.length > 64) continue;
    const track = [];
    for (const { pts_time, duration_time, size, checksum } of records) {
      if (
        !Number.isFinite(pts_time) ||
        !Number.isFinite(duration_time) ||
        duration_time <= 0 ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > 65536 ||
        typeof checksum !== 'string' ||
        !/^0x[\da-f]{8}$/i.test(checksum)
      )
        break;
      track.push({ pts_time, duration_time, size, checksum });
    }
    if (track.length !== records.length) continue;
    count += track.length;
    packets.set(stream, track);
  }
  return { packets, count };
}

class AssInventory {
  constructor(now = () => performance.now()) {
    this.now = now;
    this.providers = new WeakMap();
    this.nextProvider = 1;
    this.windows = [];
  }

  scope(key) {
    if (!key?.source) return;
    const { source, provider, path, version, origin, principal } = key;
    if (
      this.closed ||
      !provider ||
      source.provider !== provider ||
      typeof version !== 'string' ||
      !version ||
      source.sourceKey !== version ||
      typeof path !== 'string' ||
      !path ||
      source.start !== path ||
      source.sourceStart !== path ||
      !principal ||
      source.principal !== principal ||
      (provider.principal != null && provider.principal !== principal) ||
      !Number.isFinite(origin) ||
      !Number.isSafeInteger(key.index) ||
      key.index < 0 ||
      !Number.isSafeInteger(source.fileSize) ||
      source.fileSize <= 0 ||
      !source.lifecycleAbort ||
      source.lifecycleAbort.signal.aborted ||
      source.subtitleAbort?.signal.aborted ||
      source.ingest ||
      source.audioSourceStart
    )
      return;
    // A provider is an access scope. Two independent providers may use
    // identical URLs and ETags. Never join their inventories.
    if (!this.providers.has(provider)) this.providers.set(provider, this.nextProvider++);
    const file = digest([this.providers.get(provider), version, path, source.partId, source.fileSize, origin]);
    return { file, id: digest([file, principal, source.shareKey]) };
  }

  trim() {
    const now = this.now();
    let packets = 0,
      scoped = 0;
    this.windows = this.windows.filter(item => {
      if (item.expires <= now || (item.room && ++scoped > MAX_ROOM_WINDOWS)) return false;
      packets += item.count;
      return packets <= MAX_PACKETS;
    });
    if (this.windows.length > MAX_WINDOWS) this.windows.length = MAX_WINDOWS;
  }

  begin(key) {
    const scope = this.scope(key);
    if (!scope) return;
    const siblings = (key.group.info?.streams || [])
      .filter(
        s =>
          s.codec_type === 'subtitle' &&
          s.codec_name === 'ass' &&
          s.index !== key.index &&
          Number.isSafeInteger(s.index) &&
          s.index >= 0,
      )
      .slice(0, 3)
      .map(s => s.index);
    return { id: scope.id, index: key.index, start: key.start, end: key.end, siblings };
  }

  remember(key, lookback, state, capture) {
    const scope = this.scope(key);
    if (
      !scope ||
      !validWindow(key, lookback) ||
      !capture?.verified?.size ||
      state?.unverified ||
      state?.upstreamFailed ||
      state?.sourceChanged ||
      state?.file?.size !== key.source.fileSize ||
      scope.id !== capture.id ||
      key.index !== capture.index ||
      key.start !== capture.start ||
      key.end !== capture.end
    )
      return;
    // Size, Last-Modified and weak ETags cannot establish a revision across
    // viewers. Keep the original short room scope for those responses.
    const strong = STRONG_ETAG.test(state.file.etag);
    const version = revision(state.file);
    this.windows = this.windows.filter(w => w.file !== scope.file || w.version === version);
    if (!strong && !key.source.shareKey) return;
    const { packets, count } = packetsFor(capture, key.index);
    if (!packets.size) return;
    const room = strong ? undefined : scope.id;
    const start = Math.max(0, key.start - lookback);
    // Avoid duplicates displacing other seeks.
    this.windows = this.windows.filter(w => {
      if (w.file !== scope.file) return true;
      if (w.room !== room || w.start !== start || w.end !== key.end) return true;
      return [...w.packets.keys()].some(index => !packets.has(index));
    });
    this.windows.unshift({
      file: scope.file,
      version,
      room,
      packets,
      count,
      start,
      end: key.end,
      expires: this.now() + (strong ? REVISION_TTL : ROOM_TTL),
    });
    this.trim();
  }

  // Choose a continuous set of intervals. Overlapping lookbacks contribute
  // only the portion after the previous cut. Keep every layer at the cut.
  candidate(key, lookback) {
    const scope = this.scope(key);
    if (!scope || !validWindow(key, lookback)) return;
    this.trim();
    const candidates = this.windows.filter(
      w => w.file === scope.file && (!w.room || w.room === scope.id) && w.packets.has(key.index),
    );
    const items = new Set(),
      packets = [];
    const us = seconds => Math.round((key.origin + seconds) * 1e6);
    let version;
    for (let at = Math.max(0, key.start - lookback); at < key.end;) {
      let best;
      for (const w of candidates) {
        if (w.start > at || w.end <= at || (version && w.version !== version)) continue;
        if (w.room && (items.size || w.end < key.end)) continue;
        if (!best || w.end > best.end) best = w;
      }
      if (!best) return;
      const first = us(at),
        end = us(Math.min(best.end, key.end));
      for (const packet of best.packets.get(key.index)) {
        const time = Math.round(packet.pts_time * 1e6);
        if (time >= first && time < end) packets.push(packet);
      }
      if (packets.length > 64) return;
      items.add(best);
      version = best.version;
      at = best.end;
    }
    return { scope, items, version, packets };
  }

  // Scheduling hint only. The lookup still needs current grants and bytes.
  covers(key, lookback) {
    return !!this.candidate(key, lookback);
  }

  async lookup(key, lookback, request, check) {
    const candidate = this.candidate(key, lookback);
    if (!candidate) return;
    return this.#extract(key, lookback, request, check, candidate.scope, candidate);
  }

  // A prediction has no inventory. It may only seed speculative rendering.
  // Its bytes and revision must be checked against a fresh demux on delivery.
  async predict(key, lookback, request, check) {
    const scope = this.scope(key);
    if (!scope || !validWindow(key, lookback)) return;
    return this.#extract(key, lookback, request, check, scope);
  }

  async #extract(key, lookback, request, check, scope, candidate) {
    const { source, index, start: from, end: until } = key;
    const { lifecycleAbort, subtitleAbort } = source;
    let file;
    // Limit speculation independently, within the normal extraction deadline.
    const signal = AbortSignal.any([request, AbortSignal.timeout(2000)]);
    const live = () => {
      request.throwIfAborted();
      check();
      return (
        !signal.aborted &&
        key.source === source &&
        key.index === index &&
        key.start === from &&
        key.end === until &&
        source.lifecycleAbort === lifecycleAbort &&
        source.subtitleAbort === subtitleAbort &&
        this.scope(key)?.id === scope.id &&
        (!candidate || [...candidate.items].every(w => this.windows.includes(w)))
      );
    };
    const range = async (start, end) => {
      if (!live()) return;
      const Range = 'bytes=' + start + '-' + (end - 1);
      const response = await key.provider.request(key.path, {
        method: 'GET',
        streaming: true,
        signal,
        headers: { Accept: '*/*', Range },
      });
      try {
        if (!live()) return;
        const info = rangeInfo(Range, response);
        if (candidate) {
          if (!info || revision(info) !== candidate.version) {
            this.windows = this.windows.filter(w => w.file !== scope.file || w.version !== candidate.version);
            return;
          }
        } else {
          if (!info || info.size !== source.fileSize || !STRONG_ETAG.test(info.etag) || (file && !sameFile(file, info)))
            return;
          file ||= { size: info.size, etag: info.etag, modified: info.modified };
        }
        const data = await read(response, signal, end - start);
        if (live()) return data;
      } finally {
        if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
      }
    };
    let data;
    try {
      const options = {
        read: range,
        index: key.index,
        origin: key.origin,
        start: key.start,
        duration: key.end - key.start,
        lookback,
        size: key.source.fileSize,
        signal,
      };
      data = candidate ? await indexedAss({ ...options, packets: candidate.packets }) : await predictAss(options);
    } catch {
      // A transport failure or local timeout may still permit normal demux.
      // Never use stale bytes or swallow a revoked lease or caller abort.
      check();
    }
    if (!live()) return;
    if (!candidate) return data && file ? { data, file } : undefined;
    const { items } = candidate;
    this.windows = this.windows.filter(w => !items.has(w));
    if (data) {
      this.windows.unshift(...items);
      return data;
    }
  }

  close() {
    this.closed = true;
    this.windows.length = 0;
  }
}
module.exports = { AssInventory, observeRange };
