// @ts-check
'use strict';
const fsp = require('node:fs/promises');

const PIECE = 256 * 1024;
/**
 * Browsers fetch media in 32 KiB-aligned blocks (Chrome's multibuffer, Firefox's media cache),
 * so a read for a byte waits for the whole block around it. Bytes sent for playback from
 * some point start at a boundary of this size.
 */
const READ_BLOCK = 64 * 1024;

/**
 * One file on disk that is still being written, read by any number of
 * ranged readers at once. It knows bytes only: nothing about rooms, queues or grants.
 *
 * Readers block on bytes that have not arrived yet instead of ending early, and fail with
 * the writer's own error if the transfer stops. Node opens files with delete sharing on
 * Windows, so an open reader handle survives `finalize()` renaming the file; a reader that
 * opens during the rename retries at the new path.
 */
class GrowingFile {
  /** @param {{path: string, size: number}} options */
  constructor({ path, size }) {
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('A growing file needs its final size');
    /** Where the bytes are now: the staging path, then the final path once finalized. */
    this.path = path;
    this.size = size;
    /** @type {[number, number][]} Sorted, coalesced half-open ranges written to disk. */
    this.ranges = [];
    this.writtenBytes = 0;
    /** Where the latest write ended: the writer continues from here unless sent elsewhere. */
    this.writeEnd = 0;
    /** Readers need whole blocks of this size. */
    this.readBlock = READ_BLOCK;
    this.live = true;
    /** @type {Error | null} */
    this.error = null;
    /** @type {Promise<void> | undefined} */
    this.renaming = undefined;
    /** @type {Set<() => void>} */
    this.waiters = new Set();
    /** @type {Set<() => void>} */
    this.listeners = new Set();
    this.openReaders = 0;
  }

  get contiguousBytes() {
    return this.coveredEnd(0);
  }

  firstRangeAfter(offset) {
    let left = 0,
      right = this.ranges.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (this.ranges[mid][1] <= offset) left = mid + 1;
      else right = mid;
    }
    return left;
  }

  coveredEnd(offset) {
    const range = this.ranges[this.firstRangeAfter(offset)];
    return range && range[0] <= offset ? range[1] : offset;
  }

  nextWrittenByte(offset) {
    const range = this.ranges[this.firstRangeAfter(offset)];
    return range ? Math.max(range[0], offset) : this.size;
  }

  missingBytesBefore(end) {
    return this.missingBytesBetween(0, end);
  }

  /** Bytes in [from, end) not on disk yet. */
  missingBytesBetween(from, end) {
    let missing = Math.max(0, end - from);
    for (let i = this.firstRangeAfter(from); i < this.ranges.length; i++) {
      const [start, stop] = this.ranges[i];
      if (start >= end) break;
      missing -= Math.max(0, Math.min(stop, end) - Math.max(start, from));
    }
    return missing;
  }

  /**
   * The first gap at or after `offset`, as a half-open byte range, or undefined when none is left.
   * @param {number} offset @returns {[number, number] | undefined}
   */
  gapAt(offset) {
    const start = this.coveredEnd(offset);
    return start < this.size ? [start, this.nextWrittenByte(start)] : undefined;
  }

  /**
   * Where a writer with no other instruction goes next: on from its last write, then back to
   * the earliest gap. A file sent from its start, or from its tail then its start, stays in order.
   * @returns {[number, number] | undefined}
   */
  nextGap() {
    return this.gapAt(this.writeEnd) || this.gapAt(0);
  }

  /** Records a newly written range; the writer must exclude overlap. */
  noteWrite(start, end) {
    if (!this.live || end <= start) return;
    const index = this.firstRangeAfter(start);
    const left = this.ranges[index - 1]?.[1] === start;
    const right = this.ranges[index]?.[0] === end;
    this.ranges.splice(index - Number(left), Number(left) + Number(right), [
      left ? this.ranges[index - 1][0] : start,
      right ? this.ranges[index][1] : end,
    ]);
    this.writtenBytes += end - start;
    this.writeEnd = end;
    this.wake();
  }

  /** Ends the transfer with `error`; waiting and later reads fail with it. */
  fail(error) {
    if (!this.live) return;
    this.live = false;
    this.error = error;
    this.wake();
  }

  /**
   * Moves the complete file to `to` and ends the transfer.
   * @param {string} to
   * @param {(from: string, to: string) => Promise<void>} rename
   */
  async finalize(to, rename) {
    if (!this.live || this.renaming) throw this.error || new Error('This file is already finalizing or final');
    if (this.contiguousBytes !== this.size) throw new Error('The file is incomplete');
    this.renaming = (async () => {
      await rename(this.path, to);
      this.path = to;
      this.live = false;
      this.wake();
    })();
    try {
      await this.renaming;
    } finally {
      this.renaming = undefined;
    }
  }

  /** @param {() => void} listener called after each change; returns an unsubscribe function */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  wake() {
    const waiting = [...this.waiters];
    this.waiters.clear();
    for (const resume of waiting) resume();
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        /* A listener's failure is its own. */
      }
    }
  }

  /**
   * Resolves once byte `offset` is on disk, the transfer ends, or `signal` aborts.
   * @param {number} offset
   * @param {AbortSignal} [signal]
   */
  waitFor(offset, signal) {
    if (this.coveredEnd(offset) > offset || !this.live || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        this.waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve(undefined);
      };
      this.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /** @returns {Promise<import('node:fs/promises').FileHandle>} */
  async open() {
    if (this.renaming) await this.renaming;
    const at = this.path;
    try {
      return await fsp.open(at, 'r');
    } catch (error) {
      // An open already submitted to the OS can lose the rename race.
      if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error;
      if (this.renaming) await this.renaming;
      if (at === this.path) throw error;
      return fsp.open(this.path, 'r');
    }
  }

  /**
   * A pull-only web stream of bytes [start, end] (inclusive) that waits for bytes still
   * arriving. Like file-stream.js it reads only when asked, so cancelling leaves nothing in flight.
   * @param {{start?: number, end?: number, signal?: AbortSignal, onWaitChange?: (waiting: boolean) => void, onClose?: () => void}} [options]
   * @returns {ReadableStream<Uint8Array>}
   */
  stream({ start = 0, end = this.size - 1, signal, onWaitChange, onClose } = {}) {
    /** @type {import('node:fs/promises').FileHandle | undefined} */
    let handle;
    /** @type {ReadableStreamDefaultController<Uint8Array> | undefined} */
    let controller;
    let at = start,
      done = false,
      waiting = false;
    const closed = new AbortController();
    this.openReaders++;
    const setWaiting = value => {
      if (waiting === value) return;
      waiting = value;
      try {
        onWaitChange?.(value);
      } catch {
        /* The observer's failure is its own. */
      }
    };
    const close = async () => {
      if (done) return;
      done = true;
      closed.abort();
      this.openReaders--;
      setWaiting(false);
      signal?.removeEventListener('abort', aborted);
      try {
        await handle?.close().catch(() => {});
      } finally {
        onClose?.();
      }
    };
    const aborted = () => {
      try {
        controller?.error(signal?.reason);
      } catch {
        /* Already closed or errored. */
      }
      void close();
    };
    return new ReadableStream(
      {
        start: async c => {
          controller = c;
          if (signal?.aborted) {
            await close();
            throw signal.reason;
          }
          signal?.addEventListener('abort', aborted, { once: true });
        },
        pull: async c => {
          if (done) return;
          if (at > end) {
            await close();
            c.close();
            return;
          }
          while (this.coveredEnd(at) === at && this.live) {
            setWaiting(true);
            await this.waitFor(at, closed.signal);
            if (done) return;
          }
          setWaiting(false);
          if (this.error || this.coveredEnd(at) === at) {
            // The transfer ended before this byte arrived: an error, never a short clean end.
            await close();
            throw this.error || new Error('The file ended early');
          }
          try {
            handle ||= await this.open();
          } catch (error) {
            await close();
            throw error;
          }
          if (done) {
            await handle.close().catch(() => {});
            return;
          }
          const length = Math.min(PIECE, end + 1 - at, this.coveredEnd(at) - at);
          const buffer = Buffer.allocUnsafe(length);
          let bytesRead;
          try {
            ({ bytesRead } = await handle.read(buffer, 0, length, at));
          } catch (error) {
            if (done) return;
            await close();
            throw error;
          }
          if (done) return;
          if (!bytesRead) {
            await close();
            throw new Error('The file ended early');
          }
          at += bytesRead;
          c.enqueue(new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead));
        },
        cancel: close,
      },
      { highWaterMark: 0 },
    );
  }
}

module.exports = { GrowingFile };
