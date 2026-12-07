// @ts-check
'use strict';

/**
 * Pure readers of container indexes: which bytes of a file a player needs to decode
 * through a given media time. No processes, no I/O.
 */

const MAX_SAMPLES = 4_000_000;

/** @param {Buffer} buf @param {number} at */
function u64(buf, at) {
  const value = buf.readBigUInt64BE(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Box value too large');
  return Number(value);
}

/**
 * Yields the boxes in buf[start, end) as {type, start, body, end}.
 * @param {Buffer} buf @param {number} start @param {number} end
 */
function* boxes(buf, start, end) {
  let at = start;
  while (at + 8 <= end) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > end) return;
      size = u64(buf, at + 8);
      body = at + 16;
    } else if (size === 0) size = end - at;
    if (size < body - at) throw new Error('Invalid box size');
    yield { type, start: at, body, end: at + size };
    at += size;
  }
}

/** @param {Buffer} buf @param {number} start @param {number} end @param {string} type */
function child(buf, start, end, type) {
  for (const box of boxes(buf, start, end)) if (box.type === type) return box;
}

/**
 * Finds a fast-start MP4's movie box in the file's first bytes.
 * @param {Buffer} head the file's first bytes
 * @returns {{moov: {start: number, end: number}} | {needBytes: number} | {notFastStart: true} | undefined}
 *   `needBytes` when the moov box starts in `head` but ends past it; undefined when the head is not ISO-BMFF.
 */
function findMoov(head) {
  let first = true;
  try {
    for (const box of boxes(head, 0, Number.MAX_SAFE_INTEGER)) {
      if (first && box.type !== 'ftyp') return undefined;
      first = false;
      if (box.type === 'mdat') return { notFastStart: true };
      if (box.type === 'moov')
        return box.end <= head.length ? { moov: { start: box.body, end: box.end } } : { needBytes: box.end };
      if (box.start + 8 > head.length) break;
    }
  } catch {
    return undefined;
  }
  return first ? undefined : { needBytes: head.length + 64 * 1024 };
}

/**
 * The decode time and file extent of every sample in one track.
 * @param {Buffer} buf @param {{body: number, end: number}} trak
 */
function trackSamples(buf, trak) {
  const mdia = child(buf, trak.body, trak.end, 'mdia');
  if (!mdia) return;
  const mdhd = child(buf, mdia.body, mdia.end, 'mdhd');
  const stbl = (() => {
    const minf = child(buf, mdia.body, mdia.end, 'minf');
    return minf && child(buf, minf.body, minf.end, 'stbl');
  })();
  if (!mdhd || !stbl) return;
  const timescale =
    buf.readUInt8(mdhd.body) === 1 ? buf.readUInt32BE(mdhd.body + 20) : buf.readUInt32BE(mdhd.body + 12);
  const stts = child(buf, stbl.body, stbl.end, 'stts');
  const stsz = child(buf, stbl.body, stbl.end, 'stsz');
  const stsc = child(buf, stbl.body, stbl.end, 'stsc');
  const stco = child(buf, stbl.body, stbl.end, 'stco');
  const co64 = child(buf, stbl.body, stbl.end, 'co64');
  if (!(timescale > 0) || !stts || !stsz || !stsc || !(stco || co64)) return;

  const fixedSize = buf.readUInt32BE(stsz.body + 4);
  const count = buf.readUInt32BE(stsz.body + 8);
  if (count > MAX_SAMPLES || (!fixedSize && stsz.body + 12 + count * 4 > stsz.end)) throw new Error('Invalid stsz');
  const sizeOf = i => fixedSize || buf.readUInt32BE(stsz.body + 12 + i * 4);

  const times = new Float64Array(count);
  let sample = 0,
    ticks = 0;
  const sttsEntries = buf.readUInt32BE(stts.body + 4);
  for (let e = 0; e < sttsEntries && sample < count; e++) {
    const at = stts.body + 8 + e * 8;
    if (at + 8 > stts.end) throw new Error('Invalid stts');
    const n = buf.readUInt32BE(at),
      delta = buf.readUInt32BE(at + 4);
    for (let k = 0; k < n && sample < count; k++, sample++, ticks += delta) times[sample] = ticks / timescale;
  }
  for (; sample < count; sample++) times[sample] = ticks / timescale;

  const chunks = co64 || stco;
  const chunkCount = buf.readUInt32BE(chunks.body + 4);
  const wide = chunks === co64;
  if (chunks.body + 8 + chunkCount * (wide ? 8 : 4) > chunks.end) throw new Error('Invalid chunk offsets');
  const chunkOffset = c => (wide ? u64(buf, chunks.body + 8 + c * 8) : buf.readUInt32BE(chunks.body + 8 + c * 4));
  const stscEntries = buf.readUInt32BE(stsc.body + 4);
  if (stsc.body + 8 + stscEntries * 12 > stsc.end) throw new Error('Invalid stsc');

  const ends = new Float64Array(count);
  sample = 0;
  for (let e = 0; e < stscEntries && sample < count; e++) {
    const at = stsc.body + 8 + e * 12;
    const firstChunk = buf.readUInt32BE(at) - 1,
      perChunk = buf.readUInt32BE(at + 4);
    const lastChunk = e + 1 < stscEntries ? buf.readUInt32BE(at + 12) - 1 : chunkCount;
    for (let c = firstChunk; c < lastChunk && sample < count; c++) {
      let offset = chunkOffset(c);
      for (let k = 0; k < perChunk && sample < count; k++, sample++) {
        offset += sizeOf(sample);
        ends[sample] = offset;
      }
    }
  }
  if (sample < count) throw new Error('Sample table is incomplete');
  return { times, ends };
}

/**
 * Reads a fast-start MP4 movie box into its byte demand: for each decode time, the
 * furthest byte any track needs to reach it.
 * @param {Buffer} head the file's first bytes, holding the whole moov box
 * @returns {MoovIndex}
 */
function parseMoovIndex(head) {
  const found = findMoov(head);
  if (!found || !('moov' in found)) throw new Error('No complete fast-start movie box');
  const { start, end } = found.moov;
  const mvhd = child(head, start, end, 'mvhd');
  if (!mvhd) throw new Error('No movie header');
  const v1 = head.readUInt8(mvhd.body) === 1;
  const timescale = head.readUInt32BE(mvhd.body + (v1 ? 20 : 12));
  const duration = (v1 ? u64(head, mvhd.body + 24) : head.readUInt32BE(mvhd.body + 16)) / timescale;
  /** @type {{times: Float64Array, ends: Float64Array}[]} */
  const tracks = [];
  for (const box of boxes(head, start, end)) {
    if (box.type !== 'trak') continue;
    const samples = trackSamples(head, box);
    if (samples?.times.length) tracks.push(samples);
  }
  if (!tracks.length || !(duration > 0)) throw new Error('No samples');
  const total = tracks.reduce((sum, track) => sum + track.times.length, 0);
  if (total > MAX_SAMPLES) throw new Error('Too many samples');
  const order = new Uint32Array(total);
  const times = new Float64Array(total),
    ends = new Float64Array(total);
  let n = 0;
  for (const track of tracks)
    for (let i = 0; i < track.times.length; i++, n++) {
      times[n] = track.times[i];
      ends[n] = track.ends[i];
      order[n] = n;
    }
  order.sort((a, b) => times[a] - times[b]);
  const sortedTimes = new Float64Array(total),
    demand = new Float64Array(total);
  let furthest = 0;
  for (let i = 0; i < total; i++) {
    sortedTimes[i] = times[order[i]];
    furthest = Math.max(furthest, ends[order[i]]);
    demand[i] = furthest;
  }
  return new MoovIndex(duration, sortedTimes, demand, end);
}

class MoovIndex {
  /** @param {number} duration @param {Float64Array} times @param {Float64Array} demand @param {number} headerEnd */
  constructor(duration, times, demand, headerEnd) {
    this.duration = duration;
    this.times = times;
    this.demand = demand;
    this.headerEnd = headerEnd;
  }
  /** Bytes [0, B(t)) a player needs to decode through media time t. */
  bytesFor(t) {
    let lo = 0,
      hi = this.times.length - 1,
      found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.times[mid] <= t) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found < 0 ? this.headerEnd : Math.max(this.headerEnd, this.demand[found]);
  }
  /** The media time playable from bytes [0, bytes): the first sample still missing starts there. */
  secondsFor(bytes) {
    if (bytes < this.headerEnd) return 0;
    let lo = 0,
      hi = this.demand.length - 1,
      first = this.demand.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.demand[mid] > bytes) {
        first = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return first >= this.demand.length ? this.duration : Math.min(this.duration, this.times[first]);
  }
  /**
   * Each sample's (time, bytes) step for a readiness check over the bytes not yet here.
   * @param {number} after bytes already on disk
   * @returns {Generator<[number, number]>}
   */
  *stepsAfter(after) {
    let previous = -1;
    for (let i = 0; i < this.demand.length; i++) {
      if (this.demand[i] <= after || this.demand[i] === previous) continue;
      previous = this.demand[i];
      yield [this.times[i], this.demand[i]];
    }
  }
}

module.exports = { findMoov, parseMoovIndex, MoovIndex };
