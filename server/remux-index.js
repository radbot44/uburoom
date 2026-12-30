// @ts-check
'use strict';
const fs = require('node:fs/promises');
const { boxes } = require('./container-index');
const { readCopyPoints } = require('./index-reader');
const { localFileRevision } = require('./media-provider');
const { PlaybackError } = require('./errors');

const WINDOW = 512 * 1024;
const MAX_MOVIE = 16 * 1024 * 1024;
let inspecting = 0; // Limit live range buffers before reaching the worker queue.

function verifyFile(source, stat, opened = false) {
  // Older Windows Node builds report dev=0 for stat(path) but the actual
  // volume for fstat(handle). Only accept that specific missing path field.
  const expected = source.copyRevision.local;
  const same =
    localFileRevision(stat) === expected ||
    (opened && process.platform === 'win32' && localFileRevision(stat, 0) === expected);
  if (!stat.isFile() || stat.size !== source.fileSize || !same)
    throw Object.assign(new PlaybackError('The copied video changed. Reload it to continue.'), { status: 412 });
}

// Once a remote index is used, the bridge must read that same revision.
async function requestRevision(source, options) {
  const etag = source.copyRevision.etag;
  const response = await source.provider.request(source.sourceStart, {
    ...options,
    headers: { ...options.headers, 'If-Match': etag },
  });
  if (response.status === 412 || response.headers.get('etag') !== etag) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new PlaybackError('Could not confirm the copied video revision.'), {
      status: response.status === 412 ? 412 : 409,
    });
  }
  return response;
}

async function range(source, start, end, signal) {
  const response = await requestRevision(source, {
    signal,
    headers: { Range: 'bytes=' + start + '-' + (end - 1), Accept: '*/*' },
  });
  const reader = response.body?.getReader();
  try {
    if (
      !reader ||
      response.status !== 206 ||
      response.headers.get('content-range') !== 'bytes ' + start + '-' + (end - 1) + '/' + source.fileSize ||
      Number(response.headers.get('content-length')) !== end - start
    )
      throw new Error('Unverified MP4 range');
    const data = Buffer.allocUnsafe(end - start);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > data.length - offset) throw new Error('Excess MP4 range');
      data.set(value, offset);
      offset += value.length;
    }
    if (offset !== data.length) throw new Error('Incomplete MP4 range');
    return data;
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

// Inspect only bounded header windows, skipping the media body even when
// the index is at the tail. Multiple media extents and fragments need FFprobe.
async function movieLayout(size, read) {
  let at = 0,
    reads = 0,
    start = 0,
    window = Buffer.alloc(0),
    movie,
    extent;
  for (let count = 0; at < size && count < 32; count++) {
    if (at + 16 > start + window.length) {
      if (++reads > 4) return;
      start = at;
      window = await read(start, Math.min(size, start + WINDOW));
    }
    const box = boxes(window, at - start, size - start).next().value;
    if (!box || (!at && box.type !== 'ftyp')) return;
    const body = start + box.body,
      end = start + box.end;
    if (!Number.isSafeInteger(end) || end > size || end <= at) return;
    if (box.type === 'moov') {
      if (movie || end - body > MAX_MOVIE) return;
      movie = end <= start + window.length ? window.subarray(box.body, box.end) : await read(body, end);
    } else if (box.type === 'mdat') {
      if (extent) return;
      extent = { firstByte: body, lastByte: end };
    } else if (!['ftyp', 'free', 'wide', 'skip'].includes(box.type)) return;
    at = end;
  }
  if (at === size && movie && extent) return { movie, extent };
}

/** No revision, unsupported tables, excessive cost or uncertain bytes all
 * leave boundary discovery to the existing decoder probe. */
async function copyIndex(source, file, step, signal) {
  const { fileSize: size, copyRevision, duration, videoCodec: codec } = source;
  if (
    inspecting >= 2 ||
    !copyRevision ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    !/^(mp4|m4v|mov)$/i.test(source.container) ||
    !(file ? copyRevision.local : /^"[a-zA-Z0-9._-]{1,128}"$/.test(copyRevision.etag))
  )
    return;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  let handle,
    confirmed = false;
  inspecting++;
  try {
    if (file) {
      handle = await fs.open(file, 'r');
      verifyFile(source, await handle.stat(), true);
    }
    const layout = await movieLayout(size, async (start, end) => {
      stop.throwIfAborted();
      if (!handle) {
        const data = await range(source, start, end, stop);
        confirmed = true;
        return data;
      }
      const data = Buffer.allocUnsafe(end - start);
      if ((await handle.read(data, 0, data.length, start)).bytesRead !== data.length)
        throw new Error('Short local index read');
      return data;
    });
    if (!layout) return;
    const points = await readCopyPoints(layout.movie, { ...layout.extent, duration, codec, step }, stop);
    if (file) verifyFile(source, await fs.stat(file));
    stop.throwIfAborted();
    if (points.length) return points;
  } catch (error) {
    signal.throwIfAborted();
    if (error?.status === 412 || (confirmed && error?.status === 409)) throw error;
    return;
  } finally {
    inspecting--;
    await handle?.close();
  }
}

module.exports = { copyIndex, requestRevision, verifyFile };
