// @ts-check
'use strict';

// Media that may play before its whole file has arrived: which stretches of it can play now,
// how fast the one being written grows, whether playback from a position can run without
// catching up, and, for a writer that can send any part, which bytes it should send next.

/** Seconds that must be on disk before an arriving video is offered. */
const READY_SECONDS = 8;
/** Bytes for media time t must arrive this many seconds before the playhead reaches t. */
const LEAD_SECONDS = 3;
/** A published horizon is corrected once the real one differs from its projection by this much. */
const DRIFT_SECONDS = 3;
const REPUBLISH_MS = 5000;
/** A new or joined stretch is published at most this often. */
const RESHAPE_MS = 1000;
const RATE_SAMPLE_MS = 1000;
const STALL_MS = 15000;
const RATE_WEIGHT = 0.3;
const RATE_SAFETY = 0.8;
/** Stretch bounds within this many seconds of each other are the same. */
const SAME_SECONDS = 0.05;

/** Observe genuine writes while a worker parses the index. The first readiness
 * decision must not lose a rate sample merely because indexing was asynchronous. */
function sampleRate(rate, now, bytes) {
  if (now - rate.sampleAt < RATE_SAMPLE_MS || bytes < rate.sampleBytes) return;
  const measured = ((bytes - rate.sampleBytes) * 1000) / (now - rate.sampleAt);
  rate.byteRate = rate.samples ? rate.byteRate * (1 - RATE_WEIGHT) + measured * RATE_WEIGHT : measured;
  rate.samples++;
  rate.sampleAt = now;
  rate.sampleBytes = bytes;
}

/**
 * @template T
 * @param {IngestFile} file @param {() => number} now @param {() => Promise<T>} read
 */
async function observeIndex(file, now, read) {
  const start = now();
  const rate = { sampleAt: start, progressAt: start, sampleBytes: file.writtenBytes, samples: 0, byteRate: 0 };
  const stop = file.subscribe(() => {
    const at = now();
    if (at - rate.progressAt >= STALL_MS) {
      rate.samples = 0;
      rate.sampleAt = at;
      rate.sampleBytes = file.writtenBytes;
    }
    rate.progressAt = at;
    sampleRate(rate, at, file.writtenBytes);
  });
  try {
    return { index: await read(), rate };
  } finally {
    stop();
  }
}

/**
 * @typedef {{at: number, ranges: [number, number][], growing: number, rate: number}} IngestSnapshot
 * `ranges` are the playable stretches in media seconds. `rate` is media seconds gained per wall
 * second by `ranges[growing]` (none when -1); clients project its end as
 * `min(duration, end + max(0, now - at) / 1000 * rate)`, never past the next stretch's start.
 */

/**
 * The bytes an IngestTracker watches: a GrowingFile, or any file that keeps the same accounts.
 * @typedef {{
 *   live: boolean, error: Error | null, size: number, writtenBytes: number, writeEnd: number, readBlock?: number,
 *   ranges: [number, number][], coveredEnd: (offset: number) => number,
 *   missingBytesBetween: (from: number, end: number) => number,
 *   gapAt?: (offset: number) => [number, number] | undefined, nextGap?: () => [number, number] | undefined,
 *   subscribe: (listener: () => void) => () => void,
 * }} IngestFile
 */

/**
 * The source-neutral progressive-ingest descriptor a provider attaches to PreparedMedia as `media.ingest`.
 * It watches one file through an index mapping media time to the bytes it needs. A `steerable`
 * writer can send any part of the file: consumers say where they play with want(), and the
 * writer asks nextSpan() what to send.
 */
class IngestTracker {
  /**
   * @param {{
   *   file: IngestFile,
   *   index: {
   *     duration: number, headerEnd: number, bytesFor: (t: number) => number, secondsFor: (bytes: number) => number,
   *     startFor: (t: number) => number, timeFrom: (byte: number) => number | undefined,
   *     waitAfter: (bytes: number, position: number, lead: number, arrival: (demand: number) => number) => number,
   *   },
   *   now?: () => number,
   *   steerable?: boolean,
   *   rate?: { sampleAt: number, progressAt: number, sampleBytes: number, samples: number, byteRate: number },
   * }} options
   */
  constructor({ file, index, now = () => Date.now(), steerable = false, rate }) {
    this.file = file;
    this.index = index;
    this.duration = index.duration;
    this.now = now;
    this.steerable = steerable;
    /** @type {Map<string, number>} Where each consumer plays or waits. */
    this.wants = new Map();
    this.byteRate = rate?.byteRate ?? 0;
    this.samples = rate?.samples ?? 0;
    this.sampleAt = rate?.sampleAt ?? now();
    this.sampleBytes = rate?.sampleBytes ?? file.writtenBytes;
    this.progressBytes = file.writtenBytes;
    this.progressAt = rate?.progressAt ?? this.sampleAt;
    this.stalled = !!rate && now() - this.progressAt >= STALL_MS;
    /** @type {IngestSnapshot} */
    this.published = this.measure();
    this.publishedAt = -Infinity;
    /** @type {Set<() => void>} */
    this.listeners = new Set();
    /** @type {Set<() => void>} */
    this.progressListeners = new Set();
    this.unsubscribe = file.subscribe(() => this.changed());
    this.timer = setInterval(() => this.check(), 1000);
    this.timer.unref?.();
  }

  get live() {
    return this.file.live && !this.file.error;
  }

  get complete() {
    return !this.file.live && !this.file.error;
  }

  // A stopped writer can mean completion or failure. The room must interrupt
  // playback on failure even when Play now had no pending upload queue entry.
  get error() {
    return this.file.error;
  }

  /**
   * The first byte readers need to play from `position`: its seek point's, rounded down to the
   * whole read block that holds it.
   */
  stretchStart(position) {
    const start = this.index.startFor(position),
      block = this.file.readBlock || 1;
    return start - (start % block);
  }

  /** The end of the on-disk stretch playback from `position` begins with. */
  stretchEnd(position) {
    return this.file.coveredEnd(this.stretchStart(position));
  }

  /** Media time playable without a gap from `position` on: `position` itself when it is not here. */
  playableUntil(position = 0) {
    if (this.complete) return this.duration;
    const from = this.stretchStart(position);
    const end = this.file.coveredEnd(from);
    if (end === from || this.file.coveredEnd(0) < this.index.headerEnd) return position;
    return Math.max(position, Math.min(this.duration, this.index.secondsFor(end)));
  }

  /** Media seconds playable from the start. */
  playableDuration() {
    return this.playableUntil(0);
  }

  /** @returns {[number, number][]} the playable stretches of media time, in order */
  playableRanges() {
    if (this.complete) return [[0, this.duration]];
    if (this.file.coveredEnd(0) < this.index.headerEnd) return [];
    /** @type {[number, number][]} */
    const out = [];
    const block = this.file.readBlock || 1;
    for (const [start, end] of this.file.ranges) {
      // The earliest seek point whose whole first block lies inside this range.
      const from = start ? this.index.timeFrom(Math.ceil(start / block) * block) : 0;
      if (from === undefined) continue;
      const until = Math.min(this.duration, this.index.secondsFor(end));
      if (!(until > from)) continue;
      const last = out.at(-1);
      if (last && from <= last[1] + SAME_SECONDS) last[1] = Math.max(last[1], until);
      else out.push([from, until]);
    }
    return out;
  }

  /** The playable stretches, and which of them the writer is extending (-1 for none). */
  horizon() {
    const ranges = this.playableRanges();
    let growing = -1;
    const here = this.file.writeEnd;
    if (this.live && this.file.coveredEnd(here) === here) {
      const end = Math.min(this.duration, this.index.secondsFor(here));
      growing = ranges.findIndex(range => range[1] === end);
    }
    return { ranges, growing };
  }

  /** Conservative bytes per second still arriving (0 while stalled or before two samples). */
  effectiveByteRate() {
    return !this.stalled && this.samples >= 2 ? this.byteRate * RATE_SAFETY : 0;
  }

  /** Whether the writer is extending the stretch that ends at byte `end`, or is about to. */
  feeding(end) {
    return this.file.writeEnd === end || (this.steerable && this.nextSpan()?.[0] === end);
  }

  /** Media seconds gained per wall second by the stretch being written, at the current byte rate. */
  mediaRate() {
    const rate = this.effectiveByteRate();
    const here = this.file.writeEnd;
    if (!rate || this.file.coveredEnd(here) !== here) return 0;
    const at = this.index.secondsFor(here);
    const ahead = Math.min(this.duration, at + 30);
    const bytes = this.file.missingBytesBetween(here, this.index.bytesFor(ahead));
    return bytes > 0 ? ((ahead - at) * rate) / bytes : 0;
  }

  /**
   * Seconds to wait before playback from `position` would not catch up with the bytes,
   * counting only media time whose bytes have not arrived. Infinity while the rate is unknown
   * or the writer is sending another part of the file.
   */
  waitSeconds(position = 0) {
    if (!this.live) return 0;
    const end = this.stretchEnd(position);
    const rate = this.feeding(end) ? this.effectiveByteRate() : 0;
    // The gate and ETA often inspect the same coverage. Keep a single result,
    // scoped to this immutable index and the current writer's direction and rate.
    const cached = this.lastWait,
      written = this.file.writtenBytes;
    if (
      cached &&
      cached.written === written &&
      cached.position === position &&
      cached.end === end &&
      cached.rate === rate
    )
      return cached.seconds;
    const seconds = this.index.waitAfter(end, position, LEAD_SECONDS, bytes =>
      rate ? this.file.missingBytesBetween(end, bytes) / rate : Infinity,
    );
    this.lastWait = { position, end, written, rate, seconds };
    return seconds;
  }

  // A redirected upload already has a measured rate. For a stretch beyond a gap,
  // require the playback lead on disk and let waitSeconds check the entire remainder.
  // Keep the larger startup buffer for the prefix and for sequential senders.
  readyThrough(position) {
    const redirected = this.steerable && this.stretchStart(position) > this.file.coveredEnd(0);
    return Math.min(this.duration, position + (redirected ? LEAD_SECONDS : READY_SECONDS));
  }

  /** Whether playback from `position` can start now and keep ahead of the arriving bytes. */
  canPlayFrom(position = 0) {
    if (!this.live) return !this.file.error;
    return this.playableUntil(position) >= this.readyThrough(position) && this.waitSeconds(position) === 0;
  }

  /**
   * Seconds until playback from `position` should pass the readiness gate at the current rate:
   * enough media on disk and no wait. Infinity while the rate is unknown.
   */
  readySeconds(position = 0) {
    if (this.canPlayFrom(position)) return 0;
    const end = this.stretchEnd(position);
    const rate = this.feeding(end) ? this.effectiveByteRate() : 0;
    if (!rate) return Infinity;
    const need = this.readyThrough(position);
    const bytes = this.file.missingBytesBetween(end, this.index.bytesFor(need));
    return Math.max(this.waitSeconds(position), bytes / rate);
  }

  /**
   * Says where a consumer plays or waits, so a steerable writer is sent there first.
   * @param {string} key one per consumer @param {number} [position] undefined forgets it
   */
  want(key, position) {
    if (position === undefined || !Number.isFinite(position)) this.wants.delete(key);
    else this.wants.set(key, Math.max(0, Math.min(this.duration, position)));
  }

  /**
   * The bytes a steerable writer should send next: the gap ending the playable stretch of the
   * wanted position that runs out soonest, else on from its last write, then the earliest gap.
   * @returns {[number, number] | undefined}
   */
  nextSpan() {
    let best,
      slack = Infinity;
    for (const position of this.wants.values()) {
      const end = this.stretchEnd(position);
      if (end >= this.file.size) continue;
      const left = this.playableUntil(position) - position;
      if (left < slack) {
        slack = left;
        best = end;
      }
    }
    return best === undefined ? this.file.nextGap?.() : this.file.gapAt?.(best);
  }

  /** @returns {IngestSnapshot} */
  measure() {
    return { at: this.now(), ...this.horizon(), rate: this.live ? this.mediaRate() : 0 };
  }

  /** The horizon anchor clients project from: changes only on material change, never on a timer. */
  snapshot() {
    return { ...this.published, ranges: this.published.ranges.map(range => [...range]) };
  }

  /** @param {() => void} listener called when the published anchor changes or the transfer ends */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** @param {() => void} listener called on every byte progress, for server-side timing only */
  onProgress(listener) {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  changed() {
    this.lastWait = undefined; // A sparse write may leave the covered end and rate unchanged.
    const now = this.now();
    const bytes = this.file.writtenBytes;
    if (bytes > this.progressBytes) {
      if (this.stalled) {
        // Start a fresh rate estimate instead of averaging in the entire outage.
        this.samples = 0;
        this.sampleAt = now;
        this.sampleBytes = bytes;
      }
      this.progressAt = now;
      this.progressBytes = bytes;
    }
    sampleRate(this, now, bytes);
    for (const listener of [...this.progressListeners]) listener();
    this.check();
  }

  /**
   * How clients projecting the published anchor would now be wrong: 'shape' when a stretch
   * appeared, joined another or changed outside its projection, 'drift' when the growing one
   * is off by DRIFT_SECONDS, or false.
   * @param {{ranges: [number, number][], growing: number}} actual @param {number} now
   */
  drift({ ranges, growing }, now) {
    const published = this.published;
    if (ranges.length !== published.ranges.length || growing !== published.growing) return 'shape';
    for (let i = 0; i < ranges.length; i++) {
      if (Math.abs(ranges[i][0] - published.ranges[i][0]) > SAME_SECONDS) return 'shape';
      if (i !== growing && Math.abs(ranges[i][1] - published.ranges[i][1]) > SAME_SECONDS) return 'shape';
    }
    if (growing < 0) return false;
    const projected = Math.min(
      this.duration,
      published.ranges[growing][1] + (Math.max(0, now - published.at) / 1000) * published.rate,
    );
    return Math.abs(projected - ranges[growing][1]) >= DRIFT_SECONDS ? 'drift' : false;
  }

  /** Republishes when the transfer ends, or once the projection is wrong. */
  check() {
    const now = this.now();
    if (!this.live) {
      clearInterval(this.timer);
      this.unsubscribe();
      this.published = this.measure();
      this.emit();
      return;
    }
    // Publish silence once, even if the writer disconnected and no progress
    // callbacks will arrive. A decaying rate is not a useful ETA after a stall.
    const stalled = now - this.progressAt >= STALL_MS;
    const stallChanged = this.stalled !== stalled;
    this.stalled = stalled;
    if (now - this.sampleAt >= 5 * RATE_SAMPLE_MS && this.samples) {
      this.byteRate *= 0.5;
      this.sampleAt = now;
      this.sampleBytes = this.file.writtenBytes;
    }
    const first = this.publishedAt === -Infinity;
    const drift = first ? false : this.drift(this.horizon(), now);
    const since = now - this.publishedAt;
    if (
      first ||
      stallChanged ||
      (drift === 'shape' && since >= RESHAPE_MS) ||
      (drift === 'drift' && since >= REPUBLISH_MS)
    ) {
      this.published = this.measure();
      this.publishedAt = now;
      if (!first || stallChanged) this.emit();
    }
  }

  emit() {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        /* A listener's failure is its own. */
      }
    }
  }

  close() {
    clearInterval(this.timer);
    this.unsubscribe();
    this.listeners.clear();
    this.progressListeners.clear();
    this.wants.clear();
  }
}

module.exports = { IngestTracker, observeIndex, READY_SECONDS, LEAD_SECONDS };
