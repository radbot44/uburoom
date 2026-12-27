'use strict';
const { spawn } = require('node:child_process');
const { ebmlElement, ebmlChildren, ebmlUint } = require('../shared/upload-index.mjs');
const { watchMemory } = require('./media-tools');
const { processMemory } = require('./process-memory');

const RATE = 48000,
  FRAME = 960,
  DELAY = 312,
  STEREO_FLOAT = 8;
const FLUSH_FRAMES = 12,
  MAX_FRAMES = 320;
const CLUSTER = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);

// Browsers start a fresh WebM stream for every audio chunk.
function opusOutput(persistent = false) {
  return [
    '-c:a',
    'libopus',
    '-b:a',
    '128k',
    '-ac',
    '2',
    '-ar',
    String(RATE),
    '-f',
    'webm',
    '-live',
    '1',
    '-cluster_time_limit',
    persistent ? '0' : '1000',
    ...(persistent
      ? ['-cluster_size_limit', '0', '-write_crc32', '0', '-flush_packets', '1', '-frame_duration', '20']
      : []),
    'pipe:1',
  ];
}
function encodeCommand(persistent = false) {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-f',
    'f32le',
    '-ar',
    String(RATE),
    '-ac',
    '2',
    '-i',
    'pipe:0',
    '-map_metadata',
    '-1',
    ...opusOutput(persistent),
  ];
}

// The encoder emits one SimpleBlock per cluster. Keep its WebM initialization
// and rebase blocks within a fresh cluster per player chunk. Millisecond
// rounding of the first packet varies across FFmpeg versions. Retain it.
function element(id, data) {
  const head = Buffer.alloc(id.length + 4);
  head.set(id);
  head.writeUInt32BE(0x10000000 + data.length, id.length);
  return Buffer.concat([head, data]);
}

function chunk(header, blocks, discard) {
  if (discard) {
    // Matroska's final BlockGroup removes the padded samples after the tail.
    const last = blocks.pop();
    last[0] = 0xa1;
    last[ebmlElement(last, 0, last.length).body + 3] = 0; // Block has no keyframe flag.
    const trim = Buffer.from([0x9b, 0x81, Math.round((FRAME - discard) / 48), 0x75, 0xa2, 0x84, 0, 0, 0, 0]);
    trim.writeInt32BE(Math.round((discard * 1e9) / RATE), 6);
    blocks.push(element([0xa0], Buffer.concat([last, trim])));
  }
  const cluster = element(CLUSTER, Buffer.concat([Buffer.from([0xe7, 0x81, 0]), ...blocks]));
  return Buffer.concat([header, cluster]);
}

// One process per copied audio choice in a conversion attempt. Feed complete
// overlapping PCM windows, including each one's normal decoder warm-up. A
// short, unserved silent gap flushes live output without requiring any of the
// next chunk, whose picture may be held indefinitely. Never join compressed
// packets from different choices or depend on a previous chunk for playback.
class OpusEncoder {
  constructor(binary, signal, gate, jobs) {
    this.binary = binary;
    this.signal = signal;
    this.gate = gate;
    this.jobs = jobs;
    this.frames = 0;
    this.remaining = Buffer.alloc(0);
    this.tail = Promise.resolve();
  }
  async open() {
    // A long-lived worker must leave a slot for a first-chunk source read.
    if (this.gate.waiters.length || this.gate.active + 1 >= this.gate.limit) return false;
    const release = await this.gate.acquire(this.signal);
    if (this.stopped || this.signal.aborted) {
      release();
      return false;
    }
    let child;
    try {
      child = spawn(this.binary, encodeCommand(true), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      release();
      return false;
    }
    this.child = child;
    const stop = () => this.close();
    this.signal.addEventListener('abort', stop, { once: true });
    const monitor = watchMemory(child, 256 * 1024 * 1024, processMemory, 1000, () => this.stopped, stop);
    this.closed = new Promise(resolve =>
      child.once('close', () => {
        clearInterval(monitor);
        this.signal.removeEventListener('abort', stop);
        this.child = undefined;
        this.close();
        release();
        this.jobs?.delete(this.closed);
        resolve();
      }),
    );
    this.jobs?.add(this.closed);
    child.on('error', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    child.stdout.on('data', bytes => {
      if (this.stopped) return;
      try {
        this.consume(bytes);
      } catch {
        this.close();
      }
    });
    return true;
  }
  consume(bytes) {
    const data = this.remaining.length ? Buffer.concat([this.remaining, bytes]) : bytes;
    let at = 0;
    if (!this.header) {
      at = data.indexOf(CLUSTER);
      if (at < 0) {
        if (data.length > 65536) throw Error();
        this.remaining = data;
        return;
      }
      const head = data.indexOf('OpusHead');
      if (head < 0 || data[head + 9] !== 2 || data.readUInt16LE(head + 10) !== DELAY) throw Error();
      this.header = Buffer.from(data.subarray(0, at));
    }
    while (data.length - at >= 12) {
      if (this.frames >= this.next) throw Error();
      const group = ebmlElement(data, at, at + 4096);
      if (group.id !== 0x1f43b675 || group.unknown) throw Error();
      if (group.end > data.length) break;
      const [timestamp, packet, extra] = ebmlChildren(data, group.body, group.end);
      if (
        timestamp.id !== 0xe7 ||
        packet.id !== 0xa3 ||
        extra ||
        packet.end <= packet.body + 4 ||
        data.readUInt32BE(packet.body) !== 0x81000080
      )
        throw Error();
      const time = ebmlUint(data, timestamp);
      if (this.frames === 1) this.skew = time - 20;
      if (
        (this.frames && this.skew !== 0 && this.skew !== 1) ||
        time !== (this.frames ? this.frames * 20 + this.skew : 0)
      )
        throw Error();
      const job = this.job;
      if (job && this.frames >= job.first) {
        const block = Buffer.from(data.subarray(timestamp.end, packet.end));
        const n = job.blocks.length;
        block.writeInt16BE(n ? n * 20 + this.skew : 0, packet.body - timestamp.end + 1);
        job.blocks.push(block);
        if (job.blocks.length === job.count) {
          const result = chunk(this.header, job.blocks, job.discard);
          this.job = undefined;
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.close(), 10000).unref();
          job.resolve(result);
        }
      }
      this.frames++;
      at = group.end;
    }
    this.remaining = data.subarray(at);
  }
  encode(samples) {
    const job = this.tail
      .then(async () => {
        if (this.stopped || this.signal.aborted) return;
        const length = samples.length / STEREO_FLOAT;
        const count = Math.ceil((length + DELAY) / FRAME);
        if (!Number.isInteger(length) || count > MAX_FRAMES || count < 2) return;
        if (!this.child && !(await this.open())) return;
        const first = this.next || 0;
        this.next = first + count + FLUSH_FRAMES;
        const pad = Buffer.alloc(((count + FLUSH_FRAMES) * FRAME - length) * STEREO_FLOAT);
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.close(), 5000);
        return new Promise(resolve => {
          this.job = { first, count, discard: count * FRAME - length - DELAY, blocks: [], resolve };
          this.child.stdin.write(samples);
          this.child.stdin.write(pad);
        });
      })
      .catch(() => {
        this.close();
      });
    this.tail = job.then(() => {});
    return job;
  }
  close() {
    if (!this.stopped) {
      this.stopped = true;
      clearTimeout(this.timer);
      // A failed spawn can have a child object but no process to signal.
      if (this.child?.pid) this.child.kill('SIGKILL');
      this.job?.resolve();
      this.job = undefined;
    }
    return this.closed;
  }
}
module.exports = { OpusEncoder, opusOutput, encodeCommand };
