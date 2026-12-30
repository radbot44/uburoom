// @ts-check
'use strict';
const { Worker } = require('node:worker_threads');
const { ProcessGate } = require('./transcoding-policy');
const { MoovIndex } = require('./container-index');

// Index construction can allocate several arrays per sample. Only one movie
// may expand at a time, including during cancellation. Excess work uses the
// caller's existing full-file or probe fallback.
const jobs = new ProcessGate(1, 3);
let pendingBytes = 0;

/**
 * Takes ownership of metadata read from a single source revision. Each job owns
 * its worker, so aborting it cannot discard another upload's index.
 * @param {Buffer[]} buffers @param {any} layout @param {AbortSignal} signal
 * @returns {Promise<InstanceType<typeof MoovIndex>>}
 */
async function readIndex(buffers, layout, signal) {
  const size = buffers.reduce((n, bytes) => n + bytes.byteLength, 0);
  if (pendingBytes + size > 96 * 1024 * 1024) throw new Error('Too much index data pending');
  const stop = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  pendingBytes += size;
  try {
    return await jobs.run(
      stop,
      () =>
        new Promise((resolve, reject) => {
          stop.throwIfAborted();
          // Small reads may share a pooled slab. Transfer only dedicated buffers.
          const inputs = buffers.map(bytes =>
            bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
              ? bytes.buffer
              : Uint8Array.from(bytes).buffer,
          );
          const worker = new Worker(require.resolve('./index-worker'), {
            workerData: { inputs, layout },
            transferList: inputs,
          });
          const cancel = () => {
            void worker.terminate();
          };
          stop.addEventListener('abort', cancel, { once: true });
          let result, error;
          worker.once('message', value => {
            result = value;
          });
          worker.once('error', reason => {
            error = reason;
          });
          worker.once('exit', code => {
            stop.removeEventListener('abort', cancel);
            if (stop.aborted) return reject(stop.reason);
            if (error || code || !result) return reject(error || new Error('Media indexing failed'));
            const { duration, times, demand, headerEnd, keyframes, starts, seeks } = result;
            resolve(new MoovIndex(duration, times, demand, headerEnd, keyframes, starts, seeks));
          });
        }),
    );
  } finally {
    pendingBytes -= size;
  }
}

module.exports = { readIndex };
