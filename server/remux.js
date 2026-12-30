// @ts-check
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { fileStream } = require('./file-stream');
const { PlaybackError } = require('./errors');
const { run, watchMemory } = require('./media-tools');
const { processMemory } = require('./process-memory');
const { SharedTask } = require('./operation');
const { copyIndex, verifyFile, requestRevision } = require('./remux-index');

/**
 * Keeps a file's picture and converts only its sound: the video stream is copied
 * untouched into fragmented-MP4 HLS and one chosen audio track becomes stereo AAC.
 * It serves a video whose picture the browser can decode but whose sound it cannot,
 * or one with several audio tracks, for providers that have no transcoder of their own.
 *
 * A copied stream can only be cut at its own keyframes, so a session first finds
 * them in verified MP4 tables or by seeking with FFprobe. Those boundaries are
 * remembered per source revision. FFmpeg then runs as one continuous
 * process from the segment a viewer asks for; its output is split here at the same
 * boundaries. It keeps the source's timestamps, so every run lands on one timeline.
 * FFmpeg is held back by not reading its output once it is far enough ahead.
 */

const ORIGIN = 'http://remux.uburoom.invalid';
// Seconds between the seeks that find segment boundaries. Through the byte bridge every seek
// reads about a megabyte ahead, so it seeks half as often there and splits the work.
const STEP = { local: 6, bridged: 12 };
const SEARCHES = { local: 1, bridged: 6 };
const REMEMBERED = 20; // Files whose boundaries are kept.
const AHEAD = 8; // Segments produced beyond the newest one asked for.
const BEHIND = 6; // Segments kept behind the oldest recent request.
const MAX_SEGMENTS = 64;
const MAX_RUNS = 2;
const IDLE_MS = 45000;
const TIMESCALE = 90000;
const COPYABLE = /^(h264|avc1|hevc|h265|hvc1|hev1)$/i;
// Segments are written under one folder per server process. A server that is killed rather
// than shut down cannot remove its own, so each start removes those of processes that are gone.
const ROOT = path.join(os.tmpdir(), 'uburoom-remux');

/** Remove the segment folders of server processes that no longer run. */
function sweep() {
  let entries = [];
  try {
    entries = fs.readdirSync(ROOT);
  } catch {
    return;
  }
  for (const name of entries) {
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      continue; // Still running, possibly another uburoom on this machine.
    } catch (error) {
      if (error.code === 'EPERM') continue;
    }
    fs.rm(path.join(ROOT, name), { recursive: true, force: true }, () => {});
  }
}

const failure = message => new PlaybackError(message);

/** Verified keyframes need no further seeks. Sparse or reordered indexes fall back to probing after completion. */
function indexedBoundaries(source) {
  const frames = [];
  for (const { pts, dts } of source.keyframes || []) {
    if (pts < -0.1 || pts >= source.duration || !Number.isFinite(pts) || !Number.isFinite(dts)) continue;
    const previous = frames.at(-1);
    if (previous && pts - previous.pts < 1) continue;
    if (previous && dts <= previous.dts) return;
    frames.push({ pts: Math.max(0, pts), dts });
  }
  if (!frames.length || frames[0].pts > 0.1) return;
  if (source.ingest?.live && frames.some((frame, i) => (frames[i + 1]?.pts ?? source.duration) - frame.pts > 12))
    return;
  const starts = frames.map(frame => frame.pts);
  Object.defineProperty(starts, 'dts', { value: frames.map(frame => frame.dts) });
  return starts;
}

// FFmpeg writes finite boxes. Bound both a single GOP and an entire requested
// segment, including the case where its exact decode boundary never arrives.
const MAX_SEGMENT_BYTES = 256 * 1024 * 1024;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;

/** Retain incoming slices, copying only the header until the complete unit is needed. */
class Boxes {
  constructor() {
    this.header = Buffer.alloc(16);
    this.headerLength = 8;
    this.size = 0;
    this.received = 0;
    this.parts = [];
    this.type = '';
  }
  /** @param {Buffer} chunk */
  push(chunk) {
    const boxes = [];
    for (let offset = 0; offset < chunk.length;) {
      const take = Math.min((this.size || this.headerLength) - this.received, chunk.length - offset);
      if (!this.size) chunk.copy(this.header, this.received, offset, offset + take);
      this.parts.push(chunk.subarray(offset, offset + take));
      this.received += take;
      offset += take;
      if (!this.size && this.received === this.headerLength) {
        if (this.headerLength === 8 && this.header.readUInt32BE(0) === 1) {
          this.headerLength = 16;
          continue;
        }
        this.type = this.header.toString('latin1', 4, 8);
        this.size = this.headerLength === 16 ? Number(this.header.readBigUInt64BE(8)) : this.header.readUInt32BE(0);
        const limit = this.type === 'mdat' ? MAX_SEGMENT_BYTES : MAX_METADATA_BYTES;
        if (this.size < this.headerLength || this.size > limit) throw failure('Invalid copied stream box size.');
      }
      if (this.received === this.size) {
        boxes.push({ type: this.type, parts: this.parts, size: this.size });
        this.headerLength = 8;
        this.size = this.received = 0;
        this.parts = [];
      }
    }
    return boxes;
  }
  finish() {
    if (this.received) throw failure('The copied stream ended inside a box.');
  }
}

/** When the video track's fragment starts decoding, in seconds; undefined when it holds no video. */
function fragmentTime(moof) {
  const children = (bytes, from) => {
    const list = [];
    for (let at = from; at + 8 <= bytes.length;) {
      const size = bytes.readUInt32BE(at);
      if (size < 8 || at + size > bytes.length) break;
      list.push({ type: bytes.toString('latin1', at + 4, at + 8), bytes: bytes.subarray(at, at + size) });
      at += size;
    }
    return list;
  };
  for (const traf of children(moof, moof.readUInt32BE(0) === 1 ? 16 : 8).filter(box => box.type === 'traf')) {
    const parts = children(traf.bytes, 8),
      header = parts.find(box => box.type === 'tfhd'),
      time = parts.find(box => box.type === 'tfdt');
    // The video is mapped first, so it is track 1.
    if (!header || !time || header.bytes.readUInt32BE(12) !== 1) continue;
    return (time.bytes[8] === 1 ? Number(time.bytes.readBigUInt64BE(12)) : time.bytes.readUInt32BE(12)) / TIMESCALE;
  }
}

class RemuxSession {
  /** @param {Remux} owner @param {string} key @param {any} source @param {any} audio */
  constructor(owner, key, source, audio) {
    this.owner = owner;
    this.key = key;
    this.id = randomUUID();
    this.source = source;
    this.audio = audio;
    this.users = 0;
    this.closed = false;
    this.directory = path.join(ROOT, String(process.pid), this.id);
    /** @type {Map<number, {file: string, size: number}>} */
    this.segments = new Map();
    /** @type {Map<number, {resolve: Function, reject: Function}[]>} */
    this.waiters = new Map();
    this.cursors = new Map();
    this.opening = new Map();
    this.runs = new Set();
    this.requested = 0;
    this.requestedAt = Date.now();
    this.abort = new AbortController();
    this.initWaiters = [];
    /** @type {Buffer | undefined} The stream's initialization segment, the same for every run. */
    this.init = undefined;
    /** @type {number[]} Where each segment starts. */
    this.boundaries = [];
    /** @type {number[] | undefined} Exact keyframe decode timestamps when known. */
    this.boundaryDts = undefined;
    /** @type {Set<any>} Active FFmpeg runs. */
    this.activeRuns = new Set();
    /** @type {any} The most recent FFmpeg run in progress. */
    this.run = undefined;
    /** @type {any} */
    this.idle = undefined;
    this.ready = this.prepare();
    this.ready.catch(() => {});
  }
  get url() {
    return `${ORIGIN}/${this.id}/index.m3u8`;
  }
  async prepare() {
    await fs.promises.mkdir(this.directory, { recursive: true });
    const found = /** @type {any} */ (await this.owner.boundaries(this.source, this.abort.signal));
    this.boundaries = found;
    this.source.indexedCopy = found.indexedCopy;
    this.boundaryDts = Array.isArray(found?.dts) && found.dts.length === found.length ? found.dts : undefined;
  }
  playlist() {
    const starts = this.boundaries,
      lengths = starts.map((at, i) => (i + 1 < starts.length ? starts[i + 1] : this.source.duration) - at);
    return [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:' + Math.ceil(Math.max(...lengths)),
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-MAP:URI="init.mp4"',
      ...lengths.flatMap((length, i) => ['#EXTINF:' + Math.max(0.001, length).toFixed(3) + ',', `seg-${i}.m4s`]),
      '#EXT-X-ENDLIST',
      '',
    ].join('\n');
  }
  /** The segment a fragment belongs to: matched against exact keyframe decode times. */
  locate(time) {
    const list = this.boundaryDts || this.boundaries;
    let low = 0,
      high = list.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (list[middle] <= time + 1e-3) low = middle;
      else high = middle - 1;
    }
    return low;
  }
  /** Start FFmpeg at a segment, replacing any run for the same lease or oldest when at cap. */
  start(index, lease = this) {
    if (this.closed) return;
    for (const active of [...this.activeRuns]) {
      if (active.lease === lease) {
        active.controller.abort();
        this.activeRuns.delete(active);
      }
    }
    while (this.activeRuns.size >= MAX_RUNS) {
      const oldest = this.activeRuns.values().next().value;
      if (!oldest) break;
      oldest.controller.abort();
      this.activeRuns.delete(oldest);
    }
    const minFirst = Math.min(index, ...[...this.activeRuns].map(r => r.first));
    // Waiters behind all active runs cannot be reached; let their callers retry now.
    const skipped = Object.assign(failure('The copied stream moved; retry this segment.'), { status: 503 });
    for (const [pending, list] of this.waiters)
      if (pending < minFirst) {
        this.waiters.delete(pending);
        for (const waiter of list) waiter.reject(skipped);
      }
    const { av1 } = this.owner,
      controller = new AbortController(),
      run = (this.run = /** @type {any} */ ({
        id: randomUUID(),
        lease,
        first: index,
        head: index,
        controller,
        paused: false,
      }));
    this.activeRuns.add(run);
    const hevc = !/^(h264|avc1)$/i.test(this.source.videoCodec || '');
    const args = url => [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      ...(index ? ['-ss', String(this.boundaries[index])] : []),
      '-copyts',
      '-i',
      url,
      '-map',
      '0:v:0',
      ...(this.audio ? ['-map', '0:a:' + (this.audio.ordinal ?? 0)] : ['-an']),
      '-sn',
      '-dn',
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
      '-c:v',
      'copy',
      ...(hevc ? ['-tag:v', 'hvc1'] : []),
      ...(this.audio ? ['-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '192k'] : []),
      '-video_track_timescale',
      String(TIMESCALE),
      // Keep the film's own times in every fragment, so every run lands on one timeline.
      '-avoid_negative_ts',
      'disabled',
      '-f',
      'mp4',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof+frag_discont',
      'pipe:1',
    ];
    const startProduce = () => this.owner.open(this.source, controller.signal, url => this.produce(run, args(url)));
    run.done = (av1.processGate ? av1.processGate.run(controller.signal, startProduce) : startProduce())
      .catch(error => {
        if (controller.signal.aborted) return;
        av1.logger?.warn?.('Remux', `Copying "${this.source.title}" failed: ${String(error.message || error)}`);
        const reason = error instanceof PlaybackError ? error : failure('The video could not be copied.');
        for (const list of this.waiters.values()) for (const waiter of list) waiter.reject(reason);
        this.waiters.clear();
        for (const waiter of this.initWaiters.splice(0)) waiter.reject(reason);
      })
      .finally(() => {
        this.runs.delete(run.done);
        this.activeRuns.delete(run);
        if (this.run === run) this.run = [...this.activeRuns].at(-1);
      });
    this.runs.add(run.done);
  }
  async produce(run, args) {
    const child = (run.child = spawn(this.owner.av1.ffmpeg, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }));
    const signal = run.controller.signal;
    let stderr = '',
      failureReason,
      exited = false;
    const closed = new Promise(resolve => {
      child.once('error', error => {
        failureReason ||= error;
      });
      child.once('exit', () => {
        exited = true;
      });
      child.once('close', resolve);
    });
    const kill = error => {
      if (error instanceof Error) failureReason ||= error;
      run.wake?.();
      child.kill('SIGKILL');
    };
    const memoryCheck = watchMemory(
      child,
      1024 * 1024 * 1024,
      processMemory,
      1000,
      () => exited || !!failureReason || signal.aborted,
      kill,
    );
    signal.addEventListener('abort', kill, { once: true });
    child.stderr.on('data', data => {
      if (stderr.length < 2000) stderr += data;
    });

    const boxes = new Boxes();
    let ftyp,
      moof,
      collecting,
      parts = [],
      size = 0;
    const flush = async () => {
      if (!size) return;
      const bytes = Buffer.concat(parts, size);
      parts = [];
      size = 0;
      // At most one write per producer. Disk and read-ahead pressure both
      // stop us pulling the next chunk, without a second flowing-mode reader.
      await this.store(run, collecting, bytes);
      if (run.paused && !signal.aborted && !failureReason) {
        await new Promise(resolve => {
          run.wake = resolve;
        });
        run.wake = undefined;
      }
    };
    try {
      if (signal.aborted) kill();
      for await (const chunk of child.stdout) {
        if (signal.aborted || failureReason) break;
        for (const box of boxes.push(chunk)) {
          if (box.type === 'ftyp') ftyp = box.parts;
          else if (box.type === 'moov') {
            this.setInit(Buffer.concat((ftyp || []).concat(box.parts)));
            ftyp = undefined;
          } else if (box.type === 'moof') {
            if (moof) throw failure('Missing copied fragment data.');
            moof = Buffer.concat(box.parts, box.size);
            const time = fragmentTime(moof);
            if (time !== undefined) {
              const index = this.locate(time);
              if (index !== collecting) await flush();
              if (signal.aborted || failureReason) break;
              collecting = index;
            }
          } else if (box.type === 'mdat') {
            if (!moof) throw failure('Missing copied fragment header.');
            if (collecting !== undefined && collecting >= run.first - 1) {
              size += moof.length + box.size;
              if (size > MAX_SEGMENT_BYTES) throw failure('The copied segment is too large.');
              parts.push(moof);
              for (const part of box.parts) parts.push(part);
            }
            moof = undefined;
          }
        }
      }
      const code = await closed;
      if (signal.aborted) return;
      if (failureReason) throw failureReason;
      if (code !== 0) throw failure('FFmpeg could not copy this video: ' + stderr.trim().slice(0, 300));
      boxes.finish();
      if (moof) throw failure('The copied stream ended before fragment data.');
      await flush();
    } catch (error) {
      kill(error);
      await closed;
      throw failureReason;
    } finally {
      clearInterval(memoryCheck);
      signal.removeEventListener('abort', kill);
    }
  }
  setInit(bytes) {
    this.init ||= bytes;
    for (const waiter of this.initWaiters.splice(0)) waiter.resolve(this.init);
  }
  async store(run, index, bytes) {
    if (this.closed || run.controller.signal.aborted) return;
    if (this.segments.has(index)) {
      run.head = index + 1;
      this.pace();
      return;
    }
    const file = path.join(this.directory, `seg-${index}-${run.id}.m4s`);
    await fs.promises.writeFile(file, bytes);
    if (this.closed || run.controller.signal.aborted) return void fs.promises.rm(file, { force: true }).catch(() => {});
    this.segments.set(index, { file, size: bytes.length });
    run.head = index + 1;
    for (const waiter of this.waiters.get(index) || []) waiter.resolve();
    this.waiters.delete(index);
    this.pace();
  }
  /** Hold FFmpeg once it is far enough ahead of what viewers ask for, and drop what is far behind. */
  pace() {
    const now = Date.now();
    for (const [lease, cursor] of this.cursors) if (now - cursor.at > IDLE_MS) this.cursors.delete(lease);
    const cursors = [...this.cursors.values()].map(cursor => cursor.index);
    const requests = [...cursors, ...this.waiters.keys()];
    const newest = requests.length ? Math.max(...requests) : this.requested;
    const oldest = requests.length ? Math.min(...requests) : this.requested;
    const activeRuns = this.activeRuns.size ? [...this.activeRuns] : this.run ? [this.run] : [];
    for (const run of activeRuns) {
      if (!run?.child) continue;
      const far = run.head > newest + AHEAD;
      if (!far && run.paused) run.wake?.();
      run.paused = far;
    }
    const drop = index => {
      const segment = this.segments.get(index);
      if (segment) {
        this.segments.delete(index);
        void fs.promises.rm(segment.file, { force: true }).catch(() => {});
      }
    };
    for (const index of this.segments.keys())
      if (index !== 0 && !this.opening.has(index) && (index < oldest - BEHIND || index > newest + AHEAD * 2))
        drop(index);
    // Widely separated viewers cannot retain an entire film between them.
    const distance = index =>
      Math.min(...(cursors.length ? cursors : [this.requested]).map(at => Math.abs(index - at)));
    const expendable = [...this.segments.keys()]
      .filter(index => index !== 0 && !this.opening.has(index))
      .sort((a, b) => distance(b) - distance(a));
    while (this.segments.size > MAX_SEGMENTS && expendable.length) drop(expendable.shift());
  }
  stop() {
    for (const active of [...this.activeRuns]) active.controller.abort();
    this.activeRuns.clear();
    this.run?.controller.abort();
    this.run = undefined;
  }
  touch() {
    this.requestedAt = Date.now();
    clearTimeout(this.idle);
    // Nobody is fetching: stop converting, but keep what is on disk for their return.
    this.idle = setTimeout(() => {
      this.stop();
      const reason = failure('The copied stream is idle; retry the request.');
      for (const list of this.waiters.values()) for (const waiter of list) waiter.reject(reason);
      this.waiters.clear();
      for (const waiter of this.initWaiters.splice(0)) waiter.reject(reason);
    }, IDLE_MS);
    this.idle.unref?.();
  }
  async initSegment(signal) {
    await this.ready;
    if (this.init) return this.init;
    if (!this.run && !this.activeRuns.size) this.start(this.requested);
    return this.wait(this.initWaiters, signal);
  }
  wait(list, signal) {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const index = list.indexOf(waiter);
        if (index >= 0) list.splice(index, 1);
        reject(failure('The request was cancelled.'));
      };
      const waiter = {
        resolve: value => (signal?.removeEventListener('abort', cancel), resolve(value)),
        reject: error => (signal?.removeEventListener('abort', cancel), reject(error)),
      };
      if (signal?.aborted) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      list.push(waiter);
    });
  }
  async segment(index, signal, lease = this) {
    await this.ready;
    if (this.closed) throw failure('This stream was replaced.');
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.boundaries.length) throw failure('Invalid segment.');
    // Every HLS viewer first needs the timestamp anchor, even when joining mid-film.
    if (index !== 0 && !this.segments.has(0)) {
      const anchor = await this.segment(0, signal, lease);
      await anchor.handle.close();
    }
    if (signal?.aborted) throw failure('The request was cancelled.');
    if (index !== 0 || !this.cursors.has(lease)) this.cursors.set(lease, { index, at: Date.now() });
    this.requested = index;
    this.touch();
    if (index !== 0 && !this.opening.has(index) && this.opening.size >= MAX_SEGMENTS - 1)
      throw Object.assign(failure('Too many copied segments are pending; retry shortly.'), { status: 503 });
    this.opening.set(index, (this.opening.get(index) || 0) + 1);
    try {
      if (!this.segments.has(index)) {
        const activeRuns = this.activeRuns.size ? [...this.activeRuns] : this.run ? [this.run] : [];
        const covering = activeRuns.find(r => index >= r.head && index <= r.head + AHEAD);
        // A run reaches a segment only by producing every one before it.
        // One it already passed and has since dropped has to be produced again.
        if (!covering) this.start(index, lease);
        else this.pace();
        const list = this.waiters.get(index) || [];
        this.waiters.set(index, list);
        await this.wait(list, signal);
      }
      const segment = this.segments.get(index);
      if (!segment) throw failure('This segment is no longer available; retry.');
      const handle = await fs.promises.open(segment.file, 'r');
      if (signal?.aborted) {
        await handle.close();
        throw failure('The request was cancelled.');
      }
      return { ...segment, handle };
    } finally {
      const pending = this.opening.get(index) - 1;
      if (pending) this.opening.set(index, pending);
      else this.opening.delete(index);
      if (this.waiters.get(index)?.length === 0) this.waiters.delete(index);
      this.pace();
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.abort.abort();
    this.stop();
    const reason = failure('This stream was replaced.');
    for (const list of this.waiters.values()) for (const waiter of list) waiter.reject(reason);
    this.waiters.clear();
    for (const waiter of this.initWaiters.splice(0)) waiter.reject(reason);
    await Promise.all([...this.runs]);
    await fs.promises.rm(this.directory, { recursive: true, force: true }).catch(() => {});
  }
}

class Remux {
  /** @param {any} av1 - The pipeline's FFmpeg tools and source bridge. */
  constructor(av1) {
    this.av1 = av1;
    sweep();
    /** @type {Map<string, RemuxSession>} */
    this.sessions = new Map();
    /** @type {Map<string, RemuxSession>} */
    this.byId = new Map();
    /** @type {Map<string, InstanceType<typeof SharedTask>>} Segment boundaries by file. */
    this.known = new Map();
  }
  /**
   * Hand FFmpeg the source: the file itself when the provider says its bytes are a plain
   * local file, otherwise the pipeline's byte bridge, which keeps provider addresses and
   * credentials out of process arguments but reads well ahead on every seek.
   * @template T @param {any} source @param {AbortSignal} signal @param {(url: string, local: boolean) => Promise<T>} action
   */
  async open(source, signal, action) {
    const file = await source.provider?.filePath?.(source).catch(() => undefined);
    if (file) {
      if (source.indexedCopy) verifyFile(source, await fs.promises.stat(file));
      signal.throwIfAborted();
      return action(file, true);
    }
    if (source.indexedCopy && !source.copyRevision.etag) throw failure('The copied file is no longer available.');
    const provider = source.indexedCopy
      ? { request: (_resource, options) => requestRevision(source, options) }
      : source.provider;
    return this.av1.input({ ...source, provider, start: source.sourceStart }, signal, url => action(url, false));
  }
  /** Where a file's segments start: one seek per step, each reading the keyframe at or before it. */
  boundaries(source, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const indexed = indexedBoundaries(source);
    if (indexed) return Promise.resolve(indexed);
    const key = JSON.stringify([source.sourceKey, source.copyRevision, source.duration, source.principal]);
    let job = this.known.get(key);
    if (!job || (!job.settled && job.signal.aborted)) {
      const task = new SharedTask(stop => this.findBoundaries(source, stop), { timeoutMs: 180000 });
      task.promise.catch(() => this.known.get(key) === task && this.known.delete(key));
      job = task;
    }
    this.known.delete(key);
    this.known.set(key, job);
    while (this.known.size > REMEMBERED) this.known.delete(this.known.keys().next().value);
    return job.join(signal);
  }
  async findBoundaries(source, signal) {
    const file = await source.provider?.filePath?.(source).catch(() => undefined);
    const way = file ? 'local' : 'bridged',
      step = STEP[way];
    const frames = await copyIndex(source, file, step, signal);
    signal.throwIfAborted();
    if (frames) {
      const points = indexedBoundaries({ keyframes: frames, duration: source.duration });
      if (points) {
        Object.defineProperty(points, 'indexedCopy', { value: true });
        return points;
      }
    }
    const av1 = this.av1,
      duration = source.duration;
    const search = async (from, share, step) => {
      const intervals = [];
      for (let at = from; at < Math.min(duration, from + share); at += step) intervals.push(at + '%+#2');
      if (!intervals.length) return [];
      const runProbe = () =>
        this.open(source, signal, (url, local) =>
          run(
            av1.ffprobe,
            [
              '-v',
              'error',
              // Through the bridge, one connection for every seek; a new one each time is several times slower.
              ...(local ? [] : ['-multiple_requests', '1']),
              '-select_streams',
              'v:0',
              '-show_entries',
              'format=start_time:stream=start_time:packet=pts_time,dts_time,flags',
              '-of',
              'json',
              '-read_intervals',
              intervals.join(','),
              url,
            ],
            signal,
            120000,
            8 * 1024 * 1024,
          ),
        );
      const raw = await (av1.processGate ? av1.processGate.run(signal, runProbe) : runProbe());
      const text = raw.toString().trim();
      if (text.startsWith('{')) {
        const parsed = JSON.parse(text);
        const origin = Number(parsed.format?.start_time ?? parsed.streams?.[0]?.start_time) || 0;
        const packets = Array.isArray(parsed.packets) ? parsed.packets : [];
        return packets
          .filter(p => String(p.flags || '').startsWith('K'))
          .map(p => {
            const pts = Number(p.pts_time ?? p.dts_time) - origin;
            const dts = Number(p.dts_time ?? p.pts_time);
            return { pts, dts };
          })
          .filter(p => Number.isFinite(p.pts) && p.pts >= 0 && p.pts < duration);
      }
      return text
        .split(/\r?\n/)
        .map(line => line.split(','))
        .filter(([time, flags]) => flags?.startsWith('K') && Number(time) >= 0 && Number(time) < duration)
        .map(([time]) => ({ pts: Number(time), dts: Number(time) }));
    };
    const share = Math.ceil(duration / step / SEARCHES[way]) * step,
      searches = [];
    for (let from = 0; from < duration; from += share) searches.push(search(from, share, step));
    const allPackets = (await Promise.all(searches)).flat().sort((a, b) => a.pts - b.pts);
    const unique = [];
    for (const item of allPackets) {
      if (!unique.length || item.pts - unique[unique.length - 1].pts >= 1) {
        unique.push(item);
      }
    }
    if (!unique.length) throw failure('This video has no keyframes to copy from.');
    const ptsList = unique.map(item => item.pts);
    Object.defineProperty(ptsList, 'dts', { value: unique.map(item => item.dts) });
    return ptsList;
  }
  /** Whether this source's picture can be copied as it is. Dolby Vision profile 5 has no plain picture to copy. */
  available(media) {
    return (
      !!this.av1.ffmpeg &&
      !!this.av1.ffprobe &&
      COPYABLE.test(media?.videoCodec || '') &&
      media.sourceHdrKind !== 'dovi-p5' &&
      media.duration > 0 &&
      !!media.sourceStart &&
      (!media.ingest?.live || !!indexedBoundaries(media))
    );
  }
  /**
   * Join the copy of this source with this audio track, starting one if there is none.
   * The prepared media object becomes an HLS stream answered by this object.
   */
  async acquire(media, audio, shareKey, excludeLease) {
    const key = JSON.stringify([media.sourceKey, media.copyRevision, audio?.id ?? null, shareKey || null]);
    if (excludeLease?.session && this.sessions.get(key) === excludeLease.session) {
      this.sessions.delete(key);
    }
    let session = this.sessions.get(key);
    if (!session) {
      session = new RemuxSession(
        this,
        key,
        { ...media, resources: undefined, subtitleAbort: undefined, remuxLease: undefined },
        audio,
      );
      this.sessions.set(key, session);
      this.byId.set(session.id, session);
    }
    session.users++;
    let released = false;
    const lease = {
      session,
      release: () => {
        if (released) return;
        released = true;
        session.cursors.delete(lease);
        session.pace();
        if (--session.users > 0) return;
        if (this.sessions.get(key) === session) this.sessions.delete(key);
        this.byId.delete(session.id);
        return session.close();
      },
    };
    try {
      await session.ready;
    } catch (error) {
      await lease.release();
      throw error instanceof PlaybackError ? error : failure('This video could not be prepared for copying.');
    }
    media.format = 'hls';
    media.transcodeId = session.id;
    media.start = session.url;
    media.hlsProvider = {
      url: value => this.url(value),
      sessionHeaders: () => ({}),
      request: (value, options) => {
        if (released) throw failure('This stream was replaced.');
        return this.request(value, options, lease);
      },
    };
    media.audioCodec = audio ? 'aac' : undefined;
    media.remuxLease = lease;
    return lease;
  }
  /** Only this object's own addresses are ever resolved. */
  url(value) {
    const url = new URL(value, ORIGIN);
    if (url.origin !== ORIGIN) throw new Error('Invalid copied-stream address');
    return url;
  }
  sessionHeaders() {
    return {};
  }
  /** Answers a playlist, the initialization segment or one segment, as a provider would. */
  /** @param {string} value @param {{signal?: AbortSignal, method?: string, [key: string]: any}} [options] */
  async request(value, { signal, method } = {}, lease = undefined) {
    const url = this.url(value),
      match = /^\/([a-f0-9-]{36})\/(index\.m3u8|init\.mp4|seg-(\d{1,7})\.m4s)$/.exec(url.pathname),
      session = match && this.byId.get(match[1]);
    if (!session) throw Object.assign(new Error('Copied stream unavailable'), { status: 410 });
    if (lease && lease.session !== session) throw failure('Invalid copied-stream lease.');
    if (match[2] === 'index.m3u8') {
      await session.ready;
      return new Response(session.playlist(), { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    }
    if (match[2] === 'init.mp4') {
      const bytes = await session.initSegment(signal);
      return new Response(method === 'HEAD' ? null : bytes, {
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) },
      });
    }
    const segment = await session.segment(Number(match[3]), signal, lease);
    let body = null;
    if (method === 'HEAD') await segment.handle.close();
    else body = fileStream(segment.handle, { signal });
    return new Response(body, {
      headers: { 'Content-Type': 'video/iso.segment', 'Content-Length': String(segment.size) },
    });
  }
  async close() {
    for (const task of this.known.values()) task.abort();
    this.known.clear();
    await Promise.all([...this.byId.values()].map(session => session.close()));
    await fs.promises.rm(path.join(ROOT, String(process.pid)), { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { Remux, Boxes, fragmentTime };
