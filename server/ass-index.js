// @ts-check
'use strict';
const { isUtf8 } = require('node:buffer');
const { uploadIndexLayout, ebmlElement, ebmlChildren, ebmlUint } = require('../shared/upload-index.mjs');

// Cues identify where to look. Only a separate, completed demux of the
// selected stream establishes which packets the window must contain.
const MAX_PACKETS = 64,
  MAX_BYTES = 2 * 1024 * 1024,
  MAX_READS = 66,
  MAX_ASS_MS = 10 * 60 * 60 * 1000; // ASS uses a single digit for hours.

function check(ok) {
  if (!ok) throw new Error('Unsupported Matroska subtitle index.');
}

function children(data, parent) {
  check(parent.end <= data.length);
  const result = [];
  for (const child of ebmlChildren(data, parent.body, parent.end)) {
    check(result.length < 128);
    result.push(child);
  }
  return result;
}

function field(entries, id) {
  const matches = entries.filter(e => e.id === id);
  check(matches.length === 1 && matches[0].body < matches[0].end);
  return matches[0];
}

function uint(data, entries, id) {
  return ebmlUint(data, field(entries, id));
}

function bytes(data, entries, id) {
  const e = field(entries, id);
  return data.subarray(e.body, e.end);
}

// Restrict the shortcut to untransformed ASS on a millisecond clock.
// A track number in a Block is not an FFprobe stream index. Require
// consecutive TrackNumbers, in file order, and a one-byte track VINT.
function assHeader(head, layout, index) {
  const ebml = children(head, ebmlElement(head, 0, head.length));
  check(bytes(head, ebml, 0x4282).toString() === 'matroska');
  const prefix = children(head, { body: layout.segment.body, end: layout.firstCluster });
  field(prefix, layout.info.id);
  field(prefix, layout.tracks.id);
  check(uint(head, children(head, layout.info), 0x2ad7b1) === 1000000);
  const tracks = children(head, layout.tracks).filter(e => e.id === 0xae);
  check(index < tracks.length && tracks.length <= 126);
  const entries = tracks.map((track, i) => {
    const fields = children(head, track);
    check(uint(head, fields, 0xd7) === i + 1 && [1, 2, 17].includes(uint(head, fields, 0x83)));
    return fields;
  });
  const selected = entries[index];
  check(uint(head, selected, 0x83) === 17 && bytes(head, selected, 0x86).toString() === 'S_TEXT/ASS');
  // Content encodings, track timestamp scales, offsets, codec delay and seek preroll.
  check(!selected.some(e => [0x6d80, 0x23314f, 0x537f, 0x56aa, 0x56bb].includes(e.id)));
  const header = bytes(head, selected, 0x63a2);
  check(isUtf8(header) && !header.includes(0));
  const text = header.toString();
  check(/^\[Script Info\]\r?\n/.test(text) && !/^Dialogue:/im.test(text));
  check(text.match(/^\[Events\]/gim)?.length === 1);
  check(
    /\[Events\]\r?\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r?\n$/.test(text),
  );
  return header;
}

function milliseconds(seconds) {
  check(typeof seconds === 'number' || (typeof seconds === 'string' && /^\d+(\.\d+)?$/.test(seconds)));
  const value = Number(seconds) * 1000;
  check(value >= 0 && value < MAX_ASS_MS && Math.abs(value - Math.round(value)) < 0.000001);
  return Math.round(value);
}

function inventory(packets, index, first, end) {
  check(Array.isArray(packets) && packets.length <= 8192);
  const wanted = [];
  for (const packet of packets) {
    check(packet.stream_index === undefined || Number(packet.stream_index) === index);
    const time = milliseconds(packet.pts_time);
    if (time < first || time >= end) continue;
    const size = packet.size === undefined ? undefined : Number(packet.size);
    const duration = packet.duration_time === undefined ? undefined : milliseconds(packet.duration_time);
    const pos = packet.pos === undefined ? undefined : Number(packet.pos);
    const checksum = packet.checksum;
    check(checksum === undefined || (typeof checksum === 'string' && /^0x[\da-f]{8}$/i.test(checksum)));
    check(size !== undefined || duration !== undefined);
    check(size === undefined || (Number.isSafeInteger(size) && size > 0 && size <= 65536));
    check(pos === undefined || (Number.isSafeInteger(pos) && pos > 0));
    check(wanted.length < MAX_PACKETS && time >= (wanted.at(-1)?.time ?? 0));
    wanted.push({ time, size, duration, pos, checksum });
  }
  return wanted;
}

function cues(data, layout, track, first, cut, end, wanted) {
  const selected = [];
  let points = 0,
    found = false;
  for (const point of ebmlChildren(data)) {
    check(++points <= 16384);
    if (point.id === 0xbf || point.id === 0xec) continue;
    check(point.id === 0xbb);
    const entries = children(data, point);
    const time = uint(data, entries, 0xb3);
    if (wanted && (time >= end || (time < first && cut === first))) continue;
    for (const position of entries) {
      if (position.id !== 0xb7) continue;
      const fields = children(data, position);
      if (uint(data, fields, 0xf7) !== track) continue;
      found = true;
      if (time >= end) continue;
      const duration = uint(data, fields, 0xb2);
      if (wanted && time < first) {
        // An event still visible at the seek but older than our verified
        // lookback requires normal demux. On adjoining windows the caller
        // uses zero lookback and carries overlapping events across the cut.
        check(time + duration <= cut);
        continue;
      }
      // For a prediction, keep any event overlapping the lookback. A
      // separate demux must still confirm every event before playback.
      if (!wanted && time + duration <= first) continue;
      check(fields.length === 4);
      const cluster = layout.segment.body + uint(data, fields, 0xf1);
      const offset = uint(data, fields, 0xf0);
      // Native ASS durations are exact centiseconds. Avoid guessing about
      // a remuxer's end-time rounding for non-integral durations.
      check(duration > 0 && duration % 10 === 0 && time + duration + 5 < MAX_ASS_MS);
      check(cluster >= layout.firstCluster && offset > 0 && cluster + offset + 12 < layout.segment.end);
      check(selected.length < (wanted?.length ?? MAX_PACKETS));
      selected.push({ time, duration, cluster, offset });
    }
  }
  // Demux order also disambiguates layers with identical start times.
  selected.sort((a, b) => a.cluster - b.cluster || a.offset - b.offset);
  if (!wanted) {
    check(found); // No subtitle index at all is not a useful prediction.
    return selected;
  }
  check(selected.length === wanted.length);
  return selected.map((cue, i) => {
    const packet = wanted[i];
    check(packet.time === cue.time && (packet.duration === undefined || packet.duration === cue.duration));
    return { ...cue, packet };
  });
}

// Fetch cluster headers and small block ranges together. CueRelativePosition
// is measured from the cluster *body*, following its 5–12 byte EBML header.
async function ranges(get, size, selected) {
  const headers = new Map(),
    ranges = [];
  for (const cue of selected) {
    const { cluster, offset, packet } = cue;
    if (!headers.has(cluster)) headers.set(cluster, { at: cluster, end: Math.min(size, cluster + 128) });
    const at = cluster + offset;
    const end = Math.min(size, at + (packet ? (packet.size ?? 8192) : 2048) + 64);
    let range = ranges.at(-1);
    if (range && at <= range.end + 128) range.end = Math.max(range.end, end);
    else ranges.push((range = { at, end }));
    cue.range = range;
    cue.header = headers.get(cluster);
  }
  const tasks = [...headers.values(), ...ranges];
  check(tasks.length <= MAX_READS - 2);
  let failed = false;
  async function worker() {
    while (!failed && tasks.length) {
      const task = tasks.shift();
      try {
        task.data = await get(task.at, task.end);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  // Settle started reads before falling back or releasing the source lease.
  const results = await Promise.allSettled(Array.from({ length: Math.min(4, tasks.length) }, worker));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  for (const header of headers.values()) {
    const cluster = ebmlElement(header.data, 0, size - header.at);
    check(cluster.id === 0x1f43b675 && !cluster.unknown);
    header.body = header.at + cluster.body;
    header.limit = header.at + cluster.end;
    for (const child of ebmlChildren(header.data, cluster.body, cluster.end)) {
      check(child.end <= header.data.length);
      if (child.id === 0xe7) {
        check(child.body < child.end);
        header.time = ebmlUint(header.data, child);
        header.first = header.at + child.end;
        break;
      }
      check(child.id === 0xbf || child.id === 0xec);
    }
    check(Number.isSafeInteger(header.time));
  }
}

function clock(ms) {
  const cs = Math.round(ms / 10);
  const two = n => String(n).padStart(2, '0');
  const minutes = two(Math.floor(cs / 6000) % 60);
  const seconds = two(Math.floor(cs / 100) % 60);
  return Math.floor(cs / 360000) + ':' + minutes + ':' + seconds + '.' + two(cs % 100);
}

// FFmpeg's framecrc muxer computes Adler-32 with an initial sum of zero.
// This detects payload damage after packet selection and timing are verified.
function frameChecksum(payload) {
  let a = 0,
    b = 0;
  for (const byte of payload) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return b * 65536 + a;
}

function render(header, selected, track) {
  const output = [header];
  const readOrders = new Set();
  let previousEnd = 0;
  for (const { range, header: cluster, offset, time, duration, packet } of selected) {
    const at = cluster.body + offset;
    const group = ebmlElement(range.data, at - range.at, range.data.length);
    check(group.id === 0xa0 && !group.unknown && at >= previousEnd && at >= cluster.first);
    previousEnd = range.at + group.end;
    check(previousEnd <= cluster.limit);
    const fields = children(range.data, group);
    check(fields.length === 2 && uint(range.data, fields, 0x9b) === duration);
    const block = field(fields, 0xa1);
    if (packet?.pos !== undefined) check(range.at + block.body === packet.pos);
    const body = range.data.subarray(block.body, block.end);
    check(body.length > 4 && body[0] === 128 + track && body[3] === 0);
    check(cluster.time + body.readInt16BE(1) === time);
    const payload = body.subarray(4);
    if (packet?.size !== undefined) check(payload.length === packet.size);
    if (packet?.checksum !== undefined) check(frameChecksum(payload) === Number(packet.checksum));
    check(isUtf8(payload));
    // Matroska stores ReadOrder, Layer, then the authored fields from Style
    // through Text. Only the timestamps in the ASS dialogue are synthesized.
    const line = /^(\d{1,10}),(-?\d{1,10}),([^\r\n\0]+)$/.exec(payload.toString());
    check(line && line[3].split(',', 7).length === 7 && !readOrders.has(Number(line[1])));
    readOrders.add(Number(line[1]));
    output.push(
      Buffer.from('Dialogue: ' + line[2] + ',' + clock(time) + ',' + clock(time + duration) + ',' + line[3] + '\n'),
    );
  }
  return Buffer.concat(output);
}

/**
 * @typedef {{read: (start: number, endExclusive: number) => Promise<Buffer | undefined>,
 * index: number, origin: number, start: number, duration: number, lookback: number,
 * size: number, signal: AbortSignal}} AssWindow
 * @typedef {Array<{pts_time: number|string,
 * duration_time?: number|string, size?: number|string, pos?: number|string,
 * stream_index?: number, checksum?: string}>} PacketInventory
 */

/**
 * The caller verifies source identity, access and inventory coverage. Times
 * are seconds; packet PTS includes origin. Undefined requests normal demux.
 * @param {AssWindow & {packets: PacketInventory}} options
 */
function indexedAss(options) {
  return extract(options, false);
}

/**
 * Unverified render input only. A valid index may omit a whole event or
 * layer, even at EOF. Never cache this result or publish it without demux.
 * @param {AssWindow} options
 */
function predictAss(options) {
  return extract(options, true);
}

/**
 * @param {AssWindow & {packets?: PacketInventory}} options
 * @param {boolean} prediction
 */
async function extract({ read, index, origin, start, duration, lookback, size, signal, packets }, prediction) {
  let requests = 0,
    total = 0,
    readError;
  async function get(at, end) {
    signal.throwIfAborted();
    check(Number.isSafeInteger(at) && Number.isSafeInteger(end) && at >= 0 && at < end && end <= size);
    total += end - at;
    check(++requests <= MAX_READS && total <= MAX_BYTES);
    let result;
    try {
      result = await read(at, end);
    } catch (error) {
      readError = error;
      throw error;
    }
    signal.throwIfAborted();
    check(Buffer.isBuffer(result) && result.length === end - at);
    return result;
  }
  try {
    signal.throwIfAborted();
    check(Number.isSafeInteger(size) && size > 0 && Number.isSafeInteger(index) && index >= 0);
    check([origin, start, duration, lookback].every(Number.isFinite));
    check(start >= 0 && duration > 0 && duration <= 120 && lookback >= 0 && lookback <= 60);
    const first = Math.round((origin + Math.max(0, start - lookback)) * 1e6) / 1000;
    const cut = Math.round((origin + start) * 1e6) / 1000;
    const end = Math.round((origin + start + duration) * 1e6) / 1000;
    check(first >= 0 && first < end && end < MAX_ASS_MS);
    const wanted = prediction ? undefined : inventory(packets, index, first, end);
    const head = await get(0, Math.min(16384, size));
    let tail;
    const readIndex = async (at, end) => {
      if (end <= head.length) return head.subarray(at, end);
      if (!tail && size - at <= 1024 * 1024) tail = { at, data: await get(at, size) };
      check(tail && at >= tail.at && end <= size);
      return tail.data.subarray(at - tail.at, end - tail.at);
    };
    const layout = await uploadIndexLayout('mkv', size, readIndex);
    signal.throwIfAborted();
    if (!layout || !('segment' in layout)) return;
    check(layout.segment.end === size && !layout.segment.unknown && layout.firstCluster <= head.length);
    const header = assHeader(head, layout, index);
    const data = await readIndex(layout.index.body, layout.index.end);
    signal.throwIfAborted();
    const selected = cues(data, layout, index + 1, first, cut, end, wanted);
    if (!selected.length) return Buffer.alloc(0);
    await ranges(get, size, selected);
    signal.throwIfAborted();
    return render(header, selected, index + 1);
  } catch {
    signal.throwIfAborted();
    if (readError) throw readError;
  }
}

module.exports = { indexedAss, predictAss };
