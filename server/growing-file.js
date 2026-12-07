// @ts-check
'use strict';
const fsp = require('node:fs/promises');

const PIECE = 256 * 1024;

/**
 * One file on disk that is still being written from its start, read by any number of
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
    /** Bytes [0, contiguousBytes) are written. */
    this.contiguousBytes = 0;
    this.live = true;
    /** @type {Error | null} */
    this.error = null;
    /** @type {Set<() => void>} */
    this.waiters = new Set();
    /** @type {Set<() => void>} */
    this.listeners = new Set();
    this.openReaders = 0;
  }

  /** Records that every byte before `bytes` is on disk. */
  noteWrite(bytes) {
    if (!this.live || !(bytes > this.contiguousBytes)) return;
    this.contiguousBytes = Math.min(this.size, bytes);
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
    if (!this.live) throw this.error || new Error('This file is already final');
    if (this.contiguousBytes !== this.size) throw new Error('The file is incomplete');
    await rename(this.path, to);
    this.path = to;
    this.live = false;
    this.wake();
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
    if (offset < this.contiguousBytes || !this.live || signal?.aborted) return Promise.resolve();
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
    for (let attempt = 0; ; attempt++) {
      const at = this.path;
      try {
        return await fsp.open(at, 'r');
      } catch (error) {
        // finalize() renamed the file between reading the path and opening it.
        if (/** @type {any} */ (error)?.code !== 'ENOENT' || at === this.path || attempt > 2) throw error;
      }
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
          while (at >= this.contiguousBytes && this.live) {
            setWaiting(true);
            await this.waitFor(at, signal);
            if (done) return;
          }
          setWaiting(false);
          if (at >= this.contiguousBytes) {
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
          if (done) return;
          const length = Math.min(PIECE, end + 1 - at, this.contiguousBytes - at);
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
