// @ts-check
'use strict';

// Media that may play before its whole file has arrived: how far it is playable now,
// how fast that grows, and whether playback from a position can run without catching up.

/** Seconds that must be on disk before an arriving video is offered. */
const READY_SECONDS = 8;
/** Bytes for media time t must arrive this many seconds before the playhead reaches t. */
const LEAD_SECONDS = 3;
/** A published horizon is corrected once the real one differs from its projection by this much. */
const DRIFT_SECONDS = 3;
const REPUBLISH_MS = 5000;
const RATE_SAMPLE_MS = 1000;
const RATE_WEIGHT = 0.3;
const RATE_SAFETY = 0.8;

/**
 * @typedef {{at: number, playableSeconds: number, rate: number}} IngestSnapshot
 * `rate` is media seconds gained per wall second; clients project
 * `min(duration, playableSeconds + max(0, now - at) / 1000 * rate)`.
 */

/**
 * The source-neutral progressive-ingest descriptor a provider attaches to PreparedMedia as `media.ingest`.
 * It watches one GrowingFile through an index mapping media time to the bytes it needs.
 */
class IngestTracker {
  /**
   * @param {{
   *   file: InstanceType<typeof import('./growing-file')['GrowingFile']>,
   *   index: {duration: number, bytesFor: (t: number) => number, secondsFor: (bytes: number) => number, stepsAfter: (bytes: number) => Iterable<[number, number]>},
   *   now?: () => number,
   * }} options
   */
  constructor({ file, index, now = () => Date.now() }) {
    this.file = file;
    this.index = index;
    this.duration = index.duration;
    this.now = now;
    this.byteRate = 0;
    this.samples = 0;
    this.sampleAt = now();
    this.sampleBytes = file.writtenBytes;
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

  /** Media seconds whose bytes are all on disk. */
  playableDuration() {
    if (!this.file.live && !this.file.error) return this.duration;
    return Math.min(this.duration, this.index.secondsFor(this.file.contiguousBytes));
  }

  /** Conservative bytes per second still arriving (0 while stalled or before two samples). */
  effectiveByteRate() {
    return this.samples >= 2 ? this.byteRate * RATE_SAFETY : 0;
  }

  /** Media seconds gained per wall second at the current byte rate, near the frontier. */
  mediaRate() {
    const rate = this.effectiveByteRate();
    if (!rate) return 0;
    const here = this.file.contiguousBytes;
    const at = this.index.secondsFor(here);
    const ahead = Math.min(this.duration, at + 30);
    const bytes = this.file.missingBytesBefore(this.index.bytesFor(ahead));
    return bytes > 0 ? ((ahead - at) * rate) / bytes : 0;
  }

  /**
   * Seconds to wait before playback from `position` would not catch up with the bytes,
   * counting only media time whose bytes have not arrived. Infinity while the rate is unknown.
   */
  waitSeconds(position = 0) {
    if (!this.live) return 0;
    const here = this.file.contiguousBytes;
    const rate = this.effectiveByteRate();
    let wait = 0,
      any = false;
    for (const [t, bytes] of this.index.stepsAfter(here)) {
      if (t < position) continue;
      any = true;
      if (!rate) return Infinity;
      wait = Math.max(wait, this.file.missingBytesBefore(bytes) / rate - Math.max(0, t - position - LEAD_SECONDS));
    }
    return any ? wait : 0;
  }

  /** Whether playback from `position` can start now and keep ahead of the arriving bytes. */
  canPlayFrom(position = 0) {
    if (!this.live) return !this.file.error;
    const need = Math.min(this.duration, position + READY_SECONDS);
    return this.playableDuration() >= need && this.waitSeconds(position) === 0;
  }

  /**
   * Seconds until playback from `position` should pass the readiness gate at the current rate:
   * enough media on disk and no wait. Infinity while the rate is unknown.
   */
  readySeconds(position = 0) {
    if (this.canPlayFrom(position)) return 0;
    const rate = this.effectiveByteRate();
    if (!rate) return Infinity;
    const need = Math.min(this.duration, position + READY_SECONDS);
    const bytes = this.file.missingBytesBefore(this.index.bytesFor(need));
    return Math.max(this.waitSeconds(position), bytes / rate);
  }

  /** @returns {IngestSnapshot} */
  measure() {
    return { at: this.now(), playableSeconds: this.playableDuration(), rate: this.live ? this.mediaRate() : 0 };
  }

  /** The horizon anchor clients project from: changes only on material drift, never on a timer. */
  snapshot() {
    return { ...this.published };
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
    const now = this.now();
    const bytes = this.file.writtenBytes;
    if (now - this.sampleAt >= RATE_SAMPLE_MS && bytes >= this.sampleBytes) {
      const rate = ((bytes - this.sampleBytes) * 1000) / (now - this.sampleAt);
      this.byteRate = this.samples ? this.byteRate * (1 - RATE_WEIGHT) + rate * RATE_WEIGHT : rate;
      this.samples++;
      this.sampleAt = now;
      this.sampleBytes = bytes;
    }
    for (const listener of [...this.progressListeners]) listener();
    this.check();
  }

  /** Republishes when the transfer ends, or once the projection drifts from the truth. */
  check() {
    const now = this.now();
    if (!this.live) {
      clearInterval(this.timer);
      this.unsubscribe();
      this.published = this.measure();
      this.emit();
      return;
    }
    // A stall shows as no bytes for a while: the rate decays toward zero.
    if (now - this.sampleAt >= 5 * RATE_SAMPLE_MS && this.samples) {
      this.byteRate *= 0.5;
      this.sampleAt = now;
      this.sampleBytes = this.file.writtenBytes;
    }
    const { at, playableSeconds, rate } = this.published;
    const projected = Math.min(this.duration, playableSeconds + (Math.max(0, now - at) / 1000) * rate);
    const actual = this.playableDuration();
    const first = this.publishedAt === -Infinity;
    if (first || (Math.abs(projected - actual) >= DRIFT_SECONDS && now - this.publishedAt >= REPUBLISH_MS)) {
      this.published = this.measure();
      this.publishedAt = now;
      if (!first) this.emit();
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
  }
}

module.exports = { IngestTracker, READY_SECONDS, LEAD_SECONDS };
