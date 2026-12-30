// @ts-check
'use strict';
const { ebmlChildren, ebmlUint } = require('../shared/upload-index.mjs');

/**
 * Pure readers of container indexes: which bytes of a file a player needs to decode
 * through a given media time. No processes, no I/O.
 */

const MAX_SAMPLES = 4_000_000;
const MAX_CUE_POINTS = 250_000;
const MAX_COPY_POINTS = 65_536;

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
  while (at + 8 <= Math.min(end, buf.length)) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > Math.min(end, buf.length)) return;
      size = u64(buf, at + 8);
      body = at + 16;
    } else if (size === 0) size = end - at;
    if (size < body - at) throw new Error('Invalid box size');
    if (end <= buf.length && at + size > end) throw new Error('Box exceeds its parent');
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
 * @param {Buffer} buf @param {{body: number, end: number}} trak @param {number} sampleBudget
 */
function trackSamples(buf, trak, sampleBudget) {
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
  if (count > sampleBudget || (!fixedSize && stsz.body + 12 + count * 4 > stsz.end)) throw new Error('Invalid stsz');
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

  const starts = new Float64Array(count),
    ends = new Float64Array(count);
  sample = 0;
  for (let e = 0; e < stscEntries && sample < count; e++) {
    const at = stsc.body + 8 + e * 12;
    const firstChunk = buf.readUInt32BE(at) - 1,
      perChunk = buf.readUInt32BE(at + 4);
    const lastChunk = e + 1 < stscEntries ? buf.readUInt32BE(at + 12) - 1 : chunkCount;
    if (firstChunk < 0 || firstChunk >= lastChunk || lastChunk > chunkCount || !perChunk)
      throw new Error('Invalid stsc');
    for (let c = firstChunk; c < lastChunk && sample < count; c++) {
      let offset = chunkOffset(c);
      for (let k = 0; k < perChunk && sample < count; k++, sample++) {
        starts[sample] = offset;
        offset += sizeOf(sample);
        ends[sample] = offset;
      }
    }
  }
  if (sample < count) throw new Error('Sample table is incomplete');
  return { times, starts, ends, timescale, stbl };
}

/** The decode times of a track's sync samples, or undefined when every sample is one. */
function syncTimes(buf, { times, stbl }) {
  const sync = child(buf, stbl.body, stbl.end, 'stss');
  if (!sync) return;
  const count = buf.readUInt32BE(sync.body + 4);
  if (count > MAX_SAMPLES || sync.body + 8 + count * 4 > sync.end) throw new Error('Invalid stss');
  const seeks = new Float64Array(count);
  for (let n = 0; n < count; n++) {
    const sample = buf.readUInt32BE(sync.body + 8 + n * 4) - 1;
    if (sample < 0 || sample >= times.length || (n && times[sample] < seeks[n - 1])) throw new Error('Invalid stss');
    seeks[n] = times[sample];
  }
  return seeks;
}

/** MP4 sync samples with presentation and decode times, including a simple rate-1 edit. */
function mp4Keyframes(buf, trak, { times, timescale, stbl }, movieScale, all = false) {
  const edit = child(buf, trak.body, trak.end, 'edts');
  const elst = edit && child(buf, edit.body, edit.end, 'elst');
  let shift = 0;
  if (elst) {
    const v1 = buf[elst.body] === 1;
    const count = buf.readUInt32BE(elst.body + 4);
    const width = v1 ? 20 : 12;
    if (count < 1 || count > 2 || elst.body + 8 + count * width > elst.end) return [];
    let at = elst.body + 8;
    const mediaTime = () => (v1 ? Number(buf.readBigInt64BE(at + 8)) : buf.readInt32BE(at + 4));
    if (count === 2) {
      if (mediaTime() !== -1) return [];
      shift = (v1 ? u64(buf, at) : buf.readUInt32BE(at)) / movieScale;
      at += width;
    }
    const from = mediaTime();
    if (!Number.isSafeInteger(from) || from < 0 || buf.readUInt32BE(at + width - 4) !== 65536) return [];
    shift -= from / timescale;
  }
  const sync = child(buf, stbl.body, stbl.end, 'stss');
  const count = sync ? buf.readUInt32BE(sync.body + 4) : times.length;
  if (count > MAX_SAMPLES || (sync && sync.body + 8 + count * 4 > sync.end)) return [];
  const ctts = child(buf, stbl.body, stbl.end, 'ctts');
  let run = ctts ? ctts.body + 8 : 0,
    through = 0,
    composition = 0,
    previous = -1;
  const keyframes = [];
  for (let n = 0; n < count; n++) {
    const sample = sync ? buf.readUInt32BE(sync.body + 8 + n * 4) - 1 : n;
    if (sample <= previous || sample >= times.length) return [];
    previous = sample;
    while (ctts && sample >= through) {
      if (run + 8 > ctts.end) return [];
      through += buf.readUInt32BE(run);
      composition = buf[ctts.body] === 1 ? buf.readInt32BE(run + 4) : buf.readUInt32BE(run + 4);
      run += 8;
    }
    const dts = times[sample] + shift;
    const pts = dts + composition / timescale;
    // Keep the GOP containing the start and sample subsequent seek points for the playlist.
    if (all || !keyframes.length || pts - keyframes.at(-1).pts >= 1) {
      if (keyframes.length >= MAX_COPY_POINTS) return [];
      keyframes.push({ pts, dts });
    }
  }
  return keyframes;
}

// FFprobe's packet times have six decimals and round exact midpoint values
// to the even microsecond. Keep the seek argument identical at those ties.
function packetSeconds(time) {
  const us = time * 1e6;
  const rounded = Math.round(us);
  return (us === rounded - 0.5 && rounded % 2 !== 0 ? rounded - 1 : rounded) / 1e6;
}

/**
 * A completed MP4 may replace FFprobe's sampled keyframe searches only for
 * one unambiguous video timeline. Reuse the upload parser's sample offsets,
 * edits and composition timestamps without sorting the other tracks.
 * @param {Buffer} buf movie box body
 * @param {{duration:number,codec:string,step:number,firstByte:number,lastByte:number}} options
 */
function copyPoints(buf, { duration, codec, step, firstByte, lastByte }) {
  const inside = (parent, type) => child(buf, parent.body, parent.end, type);
  const movie = { body: 0, end: buf.length };
  const header = inside(movie, 'mvhd');
  if (!header || inside(movie, 'mvex') || buf[header.body] > 1) return;
  const wide = buf[header.body] === 1;
  const scale = buf.readUInt32BE(header.body + (wide ? 20 : 12));
  const seconds = (wide ? u64(buf, header.body + 24) : buf.readUInt32BE(header.body + 16)) / scale;
  if (!scale || !Number.isFinite(duration) || Math.abs(seconds - duration) > 0.05) return;
  let video;
  for (const box of boxes(buf, 0, buf.length)) {
    if (box.type !== 'trak') continue;
    const media = inside(box, 'mdia');
    const handler = media && inside(media, 'hdlr');
    if (!handler) return;
    if (buf.toString('latin1', handler.body + 8, handler.body + 12) !== 'vide') continue;
    if (video) return;
    video = box;
  }
  if (!video) return;
  const edit = inside(video, 'edts');
  if (edit) {
    const list = inside(edit, 'elst');
    if (!list || buf[list.body] > 1 || buf.readUInt32BE(list.body + 4) !== 1) return;
    const length = buf[list.body] ? u64(buf, list.body + 8) : buf.readUInt32BE(list.body + 8);
    if (Math.abs(length / scale - duration) > 0.05) return;
  }

  const samples = trackSamples(buf, video, MAX_SAMPLES);
  if (!samples) return;
  const { stbl, times, starts, ends } = samples;
  const desc = inside(stbl, 'stsd'),
    sync = inside(stbl, 'stss');
  if (!desc || !sync || buf.readUInt32BE(desc.body + 4) !== 1 || buf.readUInt32BE(sync.body + 4) > MAX_COPY_POINTS)
    return;
  const format = buf.toString('latin1', desc.body + 12, desc.body + 16);
  if (/^(h264|avc1)$/i.test(codec) ? !['avc1', 'avc3'].includes(format) : !['hvc1', 'hev1'].includes(format)) return;
  for (let i = 0; i < times.length; i++) {
    if (starts[i] < firstByte || ends[i] > lastByte || starts[i] >= ends[i]) return;
    if (i && (starts[i] < ends[i - 1] || times[i] <= times[i - 1])) return;
  }
  for (const name of ['stts', 'ctts']) {
    const table = inside(stbl, name);
    if (!table) continue;
    const n = buf.readUInt32BE(table.body + 4);
    if (buf[table.body] !== 0 || table.body + 8 + n * 8 !== table.end) return;
    let count = 0;
    for (let i = 0; i < n; i++) count += buf.readUInt32BE(table.body + 8 + 8 * i);
    if (count !== times.length) return;
  }

  const frames = mp4Keyframes(buf, video, samples, scale, true);
  if (!frames.length || Math.abs(frames[0].pts) > 1e-6 || buf.readUInt32BE(sync.body + 8) !== 1) return;
  const points = [];
  let next = 0;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i],
      limit = frames[i + 1]?.pts ?? duration;
    // Reject a missing run of sync entries longer than two bridge seeks.
    if (!(limit > frame.pts && limit - frame.pts <= 24)) return;
    if (next + 1e-6 >= limit) continue;
    // One seek at each step lands on the preceding keyframe. Repeated
    // intervals in a long GOP still produce just one playlist boundary.
    const pts = Math.max(0, packetSeconds(frame.pts));
    if (!points.length || pts - points.at(-1).pts >= 1) points.push({ pts, dts: packetSeconds(frame.dts) });
    next = Math.ceil((limit - 1e-6) / step) * step;
  }
  return points;
}

/**
 * Reads an MP4 movie box into its byte demand: for each decode time, the
 * furthest byte any track needs to reach it.
 * @param {Buffer} head the file's first bytes, or the exact movie box when `movie` is supplied
 * @param {{start: number, end: number, headerEnd: number, size: number}} [movie]
 * @returns {MoovIndex}
 */
function parseMoovIndex(head, movie) {
  const found = movie ? { moov: movie } : findMoov(head);
  if (!found || !('moov' in found)) throw new Error('No complete movie box');
  const { start, end } = found.moov;
  const mvhd = child(head, start, end, 'mvhd');
  if (!mvhd) throw new Error('No movie header');
  const v1 = head.readUInt8(mvhd.body) === 1;
  const timescale = head.readUInt32BE(mvhd.body + (v1 ? 20 : 12));
  const duration = (v1 ? u64(head, mvhd.body + 24) : head.readUInt32BE(mvhd.body + 16)) / timescale;
  /** @type {{times: Float64Array, starts: Float64Array, ends: Float64Array}[]} */
  const tracks = [];
  let keyframes,
    seeks,
    total = 0;
  for (const box of boxes(head, start, end)) {
    if (box.type !== 'trak') continue;
    const samples = trackSamples(head, box, MAX_SAMPLES - total);
    if (!samples?.times.length) continue;
    tracks.push(samples);
    total += samples.times.length;
    const mdia = child(head, box.body, box.end, 'mdia');
    const handler = child(head, mdia.body, mdia.end, 'hdlr');
    if (!keyframes && handler && head.toString('latin1', handler.body + 8, handler.body + 12) === 'vide') {
      keyframes = mp4Keyframes(head, box, samples, timescale);
      seeks = syncTimes(head, samples);
    }
  }
  if (!tracks.length || !(duration > 0)) throw new Error('No samples');
  const order = new Uint32Array(total);
  const times = new Float64Array(total),
    starts = new Float64Array(total),
    ends = new Float64Array(total);
  let n = 0;
  for (const track of tracks)
    for (let i = 0; i < track.times.length; i++, n++) {
      times[n] = track.times[i];
      starts[n] = track.starts[i];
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
    if (furthest > (movie?.size ?? Infinity)) throw new Error('Media sample lies outside the file');
    demand[i] = furthest;
  }
  // Playing from a sample onward needs no byte before the nearest one any later sample starts at.
  const from = new Float64Array(total);
  let nearest = Infinity;
  for (let i = total - 1; i >= 0; i--) from[i] = nearest = Math.min(nearest, starts[order[i]]);
  return new MoovIndex(duration, sortedTimes, demand, movie?.headerEnd ?? end, keyframes, from, seeks);
}

/** Matroska cue timestamps and conservative byte demand through each cued cluster. */
function parseMkvCues(info, tracks, cues, { segment, firstCluster, index }) {
  let scale = 1e6,
    duration = 0;
  for (const field of ebmlChildren(info)) {
    if (field.id === 0x2ad7b1) scale = ebmlUint(info, field);
    if (field.id === 0x4489) {
      const width = field.end - field.body;
      duration = width === 4 ? info.readFloatBE(field.body) : width === 8 ? info.readDoubleBE(field.body) : 0;
    }
  }
  duration *= scale / 1e9;
  let video;
  for (const entry of ebmlChildren(tracks)) {
    if (entry.id !== 0xae) continue;
    let number, type;
    for (const field of ebmlChildren(tracks, entry.body, entry.end)) {
      if (field.id === 0xd7) number = ebmlUint(tracks, field);
      if (field.id === 0x83) type = ebmlUint(tracks, field);
    }
    if (type === 1 && number > 0) {
      video = number;
      break;
    }
  }
  if (!video || !Number.isFinite(duration) || duration <= 0) throw new Error('No indexed Matroska video duration');
  const mediaEnd = index.start > firstCluster ? index.start : segment.end;
  const demand = [],
    times = [],
    keyframes = [];
  for (const point of ebmlChildren(cues)) {
    if (point.id !== 0xbb) continue;
    let time, position;
    for (const field of ebmlChildren(cues, point.body, point.end)) {
      if (field.id === 0xb3) time = (ebmlUint(cues, field) * scale) / 1e9;
      if (field.id !== 0xb7) continue;
      let track, cluster;
      for (const item of ebmlChildren(cues, field.body, field.end)) {
        if (item.id === 0xf7) track = ebmlUint(cues, item);
        if (item.id === 0xf1) cluster = ebmlUint(cues, item);
      }
      if (track === video && cluster !== undefined) position = segment.body + cluster;
    }
    if (time === undefined || position === undefined) continue;
    if (
      position < firstCluster ||
      position >= mediaEnd ||
      time < 0 ||
      time >= duration ||
      (keyframes.length && time <= keyframes.at(-1).pts) ||
      keyframes.length >= MAX_CUE_POINTS
    )
      throw new Error('Invalid Matroska cue');
    keyframes.push({ pts: time, dts: undefined });
    if (demand.at(-1) === position) continue;
    if (demand.at(-1) > position) throw new Error('Unordered Matroska clusters');
    // An interval is playable only after the entire set of clusters before the next cue is here.
    times.push(times.length ? time : 0);
    demand.push(position);
  }
  if (!times.length) throw new Error('No Matroska video cues');
  // Each cued cluster starts a stretch that ends where the next cued cluster begins.
  const starts = Float64Array.from(demand);
  demand.shift();
  demand.push(mediaEnd);
  // Preserve the complete byte index even if a copy playlist would be too large.
  const frames = keyframes.length <= MAX_COPY_POINTS ? keyframes : [];
  return new MoovIndex(duration, Float64Array.from(times), Float64Array.from(demand), firstCluster, frames, starts);
}

/** The first index whose value is at least `value`. @param {Float64Array} sorted @param {number} value */
function lowerBound(sorted, value) {
  let lo = 0,
    hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The first index whose value is past `value`. @param {Float64Array} sorted @param {number} value */
function upperBound(sorted, value) {
  let lo = 0,
    hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Steps in media time order: playing from step i needs bytes from `starts[i]` on (never
 * decreasing), and playing through step i needs every byte before `demand[i]`. Playback can
 * begin only at a seek point: every step when `seeks` is absent, else the times in `seeks`.
 */
class MoovIndex {
  /**
   * @param {number} duration @param {Float64Array} times @param {Float64Array} demand @param {number} headerEnd
   * @param {{pts: number, dts?: number}[]} [keyframes]
   * @param {Float64Array} [starts] defaults to each step beginning where the one before it ends
   * @param {Float64Array} [seeks] sorted step times playback can begin at
   */
  constructor(duration, times, demand, headerEnd, keyframes = [], starts, seeks) {
    this.duration = duration;
    this.times = times;
    this.demand = demand;
    this.headerEnd = headerEnd;
    this.keyframes = keyframes;
    this.starts = starts || Float64Array.from(demand, (_, i) => (i ? demand[i - 1] : headerEnd));
    this.seeks = seeks?.length ? seeks : undefined;
  }
  /** The first media byte a player needs to begin at media time t: its seek point's. */
  startFor(t) {
    let i;
    if (this.seeks) i = lowerBound(this.times, this.seeks[Math.max(0, upperBound(this.seeks, t) - 1)]);
    else i = Math.max(0, upperBound(this.times, t) - 1);
    return i < this.starts.length ? Math.max(this.headerEnd, this.starts[i]) : this.demand[this.demand.length - 1];
  }
  /** The earliest seek point whose bytes all lie at or after `byte`, or undefined. */
  timeFrom(byte) {
    const i = lowerBound(this.starts, byte);
    if (i >= this.starts.length) return;
    if (!this.seeks) return this.times[i];
    // Steps sharing a time can start earlier than the one found.
    for (let k = lowerBound(this.seeks, this.times[i]); k < this.seeks.length; k++)
      if (this.startFor(this.seeks[k]) >= byte) return this.seeks[k];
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
  /**
   * The media time playable through `bytes`: the first sample still missing starts there.
   * From bytes [0, bytes), or from a seek point whose stretch [startFor(t), bytes) is on disk.
   */
  secondsFor(bytes) {
    if (bytes < this.headerEnd) return 0;
    const first = this.firstMissing(bytes);
    return first >= this.demand.length ? this.duration : Math.min(this.duration, this.times[first]);
  }
  firstMissing(bytes) {
    let lo = 0,
      hi = this.demand.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.demand[mid] > bytes) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
  /**
   * Exact maximum over distinct steps after the covered bytes. Within each block
   * demand and time never decrease. Charging its largest demand at its earliest
   * time therefore gives an upper bound, even when later bytes are already here.
   * Visit the tail first to get a useful bound early for a slow sender.
   * @param {number} after @param {number} position @param {number} lead
   * @param {(bytes: number) => number} arrival seconds until that byte demand is met
   */
  waitAfter(after, position, lead, arrival) {
    const { times, demand } = this;
    const first = this.firstMissing(after);
    const score = (i, j) => arrival(demand[j]) - Math.max(0, times[i] - position - lead);
    let wait = 0;
    for (let last = demand.length - 1; last >= first && times[last] >= position; last -= 256) {
      const start = Math.max(first, last - 255);
      if (score(start, last) <= wait) continue;
      for (let i = last; i >= start && times[i] >= position; i--) {
        // Repeated demand belongs only to its first time, even across blocks.
        if (i > first && demand[i] === demand[i - 1]) continue;
        wait = Math.max(wait, score(i, i));
        if (wait === Infinity) return wait;
      }
    }
    return wait;
  }
}

/** A single-level DASH sidx for one fragmented ISO-BMFF track. */
function parseSidx(head, size) {
  let movie = false;
  for (const box of boxes(head, 0, size)) {
    if (box.end > head.length) return;
    if (box.start === 0 && box.type !== 'ftyp') throw new Error('No DASH file type box');
    if (box.type === 'moov') movie = true;
    if (box.type === 'moof' || box.type === 'mdat') throw new Error('No DASH index before the fragments');
    if (box.type !== 'sidx') continue;
    if (!movie) throw new Error('No DASH initialization metadata');
    const v = head[box.body];
    if ((v !== 0 && v !== 1) || box.end - box.body < (v ? 32 : 24)) throw new Error('Invalid DASH index');
    const scale = head.readUInt32BE(box.body + 8);
    const firstOffset = v ? u64(head, box.body + 20) : head.readUInt32BE(box.body + 16);
    const firstTime = (v ? u64(head, box.body + 12) : head.readUInt32BE(box.body + 12)) / scale;
    let at = box.body + (v ? 30 : 22);
    const count = head.readUInt16BE(at);
    at += 2;
    if (!scale || !count || at + count * 12 > box.end) throw new Error('Invalid DASH index table');
    const segments = [];
    let offset = box.end + firstOffset,
      ticks = 0;
    for (let n = 0; n < count; n++, at += 12) {
      const length = head.readUInt32BE(at),
        duration = head.readUInt32BE(at + 4);
      if (!length || length >= 0x80000000 || !duration || offset > size - length)
        throw new Error('Invalid DASH segment range');
      segments.push({ offset, size: length, startSec: ticks / scale, durationSec: duration / scale });
      offset += length;
      ticks += duration;
    }
    const duration = ticks / scale;
    const index = new MoovIndex(
      duration,
      Float64Array.from(segments, segment => segment.startSec),
      Float64Array.from(segments, segment => segment.offset + segment.size),
      box.end,
    );
    return { initEnd: box.end, mediaEnd: offset, duration, firstTime, segments, index };
  }
}

/**
 * Parses a VOD HLS media playlist into segment durations and an IngestTracker-compatible index.
 * Rejects live/sliding playlists, master playlists, encrypted streams, discontinuities, and fMP4/byterange playlists.
 * @param {string} text
 */
function parseHlsMediaPlaylist(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('#EXTM3U')) return undefined;
  const lines = text.split(/\r?\n/);
  let endList = false;
  let targetDuration = 0;
  let pendingDuration = null;
  const segments = [];
  let startSec = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF')) return undefined;
    if (line.startsWith('#EXT-X-DISCONTINUITY') || line.startsWith('#EXT-X-MAP') || line.startsWith('#EXT-X-BYTERANGE'))
      return undefined;
    if (line.startsWith('#EXT-X-KEY:')) {
      if (!/METHOD=NONE(?:,|$)/.test(line)) return undefined;
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const value = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (Number.isFinite(value) && value > 0) targetDuration = value;
      continue;
    }
    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const durText = line.slice('#EXTINF:'.length).split(',')[0].trim();
      const dur = Number(durText);
      if (!Number.isFinite(dur) || dur <= 0) return undefined;
      pendingDuration = dur;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingDuration === null) return undefined;
    const endSec = startSec + pendingDuration;
    segments.push({ index: segments.length, durationSec: pendingDuration, startSec, endSec });
    startSec = endSec;
    pendingDuration = null;
  }
  if (!endList || !segments.length || !(startSec > 0)) return undefined;
  const maxSeg = segments.reduce((peak, seg) => Math.max(peak, seg.durationSec), 0);
  const effectiveTarget = Math.max(1, Math.ceil(targetDuration || maxSeg));
  // Demand is cumulative completed media milliseconds so IngestTracker measures media-ms/s accurately
  // even when segment durations vary.
  const times = Float64Array.from(segments, seg => seg.startSec);
  const demand = Float64Array.from(segments, seg => Math.max(1, Math.round(seg.endSec * 1000)));
  const index = new MoovIndex(startSec, times, demand, 0);
  return {
    duration: startSec,
    targetDuration: effectiveTarget,
    segments,
    index,
  };
}

module.exports = {
  boxes,
  copyPoints,
  MoovIndex,
  findMoov,
  parseMoovIndex,
  parseMkvCues,
  parseSidx,
  parseHlsMediaPlaylist,
};
