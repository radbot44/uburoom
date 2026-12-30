// @ts-check
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fileStream } = require('../../file-stream');
const { GrowingFile } = require('../../growing-file');
const { readIndex } = require('../../index-reader');
const { findMoov, parseHlsMediaPlaylist } = require('../../container-index');
const { IngestTracker, observeIndex } = require('../../ingest');
const { PlaybackError } = require('../../errors');
const { parseRange } = require('../../downloads/serve');
const { DashGeneration } = require('../youtube/dash');
const { uploadContainer } = require('../../../shared/upload-index.mjs');
const { VIDEO_TYPES: TYPES, probeUploadedVideo } = require('../../upload-session');

const MOOV_HEAD_LIMIT = 32 * 1024 * 1024;
const SAFE_FORMAT_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Classifies validated preflight formats into a progressive download mode, if supported.
 * Returns `null` when the link should fall back to complete-file download.
 * @param {any[]} formats
 * @param {{ ffmpeg?: string, maxItemBytes: number }} options
 */
function selectProgressiveMode(formats, { ffmpeg, maxItemBytes }) {
  if (!Array.isArray(formats) || !formats.length) return null;
  if (formats.length === 2) {
    if (!ffmpeg) return null;
    const [video, audio] = formats;
    if (!video || !audio || video.has_drm || audio.has_drm) return null;
    if (!['http', 'https'].includes(video.protocol) || !['http', 'https'].includes(audio.protocol)) return null;
    if (!SAFE_FORMAT_ID.test(String(video.format_id || '')) || !SAFE_FORMAT_ID.test(String(audio.format_id || '')))
      return null;
    const vSize = Number(video.filesize);
    const aSize = Number(audio.filesize);
    if (!Number.isSafeInteger(vSize) || vSize <= 0 || !Number.isSafeInteger(aSize) || aSize <= 0) return null;
    if (vSize + aSize > maxItemBytes) return null;
    if (
      video.ext !== 'mp4' ||
      video.acodec !== 'none' ||
      !/^avc1\./i.test(String(video.vcodec || '')) ||
      (audio.ext !== 'm4a' && audio.ext !== 'mp4') ||
      audio.vcodec !== 'none' ||
      !/^mp4a\./i.test(String(audio.acodec || ''))
    )
      return null;
    return {
      mode: 'dash',
      video: {
        format_id: String(video.format_id),
        filesize: vSize,
        width: Number(video.width) || undefined,
        height: Number(video.height) || undefined,
        vcodec: String(video.vcodec),
      },
      audio: {
        format_id: String(audio.format_id),
        filesize: aSize,
        acodec: String(audio.acodec),
      },
    };
  }
  const format = formats[0];
  if (!format || format.has_drm) return null;
  if (/^m3u8(?:_native)?$/.test(String(format.protocol || ''))) {
    if (!ffmpeg) return null;
    return { mode: 'hls', format };
  }
  if (format.protocol === 'http' || format.protocol === 'https') {
    const ext = '.' + String(format.ext || '').toLowerCase();
    const filesize = Number(format.filesize);
    if (uploadContainer(ext) === 'mp4' && Number.isSafeInteger(filesize) && filesize > 0 && filesize <= maxItemBytes) {
      return { mode: 'mp4', format, ext, filesize };
    }
  }
  return null;
}

function rangedResponse(size, type, options, makeStream) {
  const header = Object.entries(options.headers || {}).find(([key]) => key.toLowerCase() === 'range')?.[1];
  const range = parseRange(header, size);
  if (typeof range === 'string') {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  const { start, end } = range || { start: 0, end: size - 1 };
  const headers = {
    'Content-Type': type,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  };
  const body = options.method === 'HEAD' || !size ? null : makeStream(start, end);
  return new Response(body, { status: range ? 206 : 200, headers });
}

/**
 * Monitors a single direct MP4 file growing sequentially on disk while yt-dlp downloads it.
 * Promotes to playable once its fast-start moov index passes early probe and IngestTracker.canPlayFrom(0).
 */
function createMp4Monitor({
  filePath,
  ext,
  size,
  pipeline,
  maxDurationSeconds,
  now = () => Date.now(),
  onPlayable,
  onReadyIn,
  onDurationExceeded,
  logger,
  jobId,
}) {
  const growing = new GrowingFile({ path: filePath, size });
  const arrivalAbort = new AbortController();
  let state = 'header'; // 'header' | 'probing' | 'tracking' | 'off'
  let needBytes = Math.min(256 * 1024, size);
  let running = /** @type {Promise<void> | undefined} */ (undefined);
  let ingest = /** @type {InstanceType<typeof IngestTracker> | undefined} */ (undefined);
  let info = /** @type {any} */ (undefined);
  let keyframes = /** @type {any} */ (undefined);
  let promoted = false;
  let lastCheckedAt = -Infinity;
  let stopped = false;

  const checkReady = async () => {
    if (promoted || stopped || !ingest || !info) return;
    const at = now();
    if (at - lastCheckedAt < 250) return;
    lastCheckedAt = at;
    if (ingest.canPlayFrom(0)) {
      promoted = true;
      await onPlayable({ growing, ingest, info, keyframes, ext, sizeBytes: size });
      return;
    }
    const readyIn = ingest.readySeconds(0);
    onReadyIn?.(Number.isFinite(readyIn) ? Math.ceil(readyIn) : null);
  };

  const advance = async () => {
    try {
      const readLen = Math.min(growing.contiguousBytes, Math.max(needBytes, 256 * 1024), MOOV_HEAD_LIMIT);
      if (readLen <= 0) return;
      const handle = await growing.open();
      let head;
      try {
        head = Buffer.allocUnsafe(readLen);
        const { bytesRead } = await handle.read(head, 0, readLen, 0);
        head = head.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
      if (stopped) return;
      const found = findMoov(head);
      if (!found || 'notFastStart' in found) {
        state = 'off';
        return;
      }
      if ('needBytes' in found) {
        if (found.needBytes > Math.min(size, MOOV_HEAD_LIMIT)) {
          state = 'off';
          return;
        }
        needBytes = found.needBytes;
        return;
      }
      const { index, rate } = await observeIndex(growing, now, () =>
        readIndex([head], { ...found.moov, headerEnd: found.moov.end, size }, arrivalAbort.signal),
      );
      if (stopped || arrivalAbort.signal.aborted) return;
      if (index.duration > maxDurationSeconds) {
        state = 'off';
        onDurationExceeded?.();
        return;
      }
      ingest = new IngestTracker({ file: growing, index, rate, now });
      state = 'probing';
      const av1 = pipeline.av1;
      const signal = AbortSignal.any([arrivalAbort.signal, AbortSignal.timeout(30000)]);
      const provider = {
        request: (_res, options) =>
          rangedResponse(growing.size, TYPES[ext] || 'video/mp4', options, (start, end) =>
            growing.stream({ start, end, signal: options.signal, onWaitChange: options.onWaitChange }),
          ),
      };
      info = await av1.input({ provider, start: '' }, signal, url =>
        probeUploadedVideo(pipeline, url, { early: true, signal }),
      );
      if (stopped || arrivalAbort.signal.aborted) return;
      if (info.duration > maxDurationSeconds) {
        state = 'off';
        onDurationExceeded?.();
        return;
      }
      if (Math.abs(index.duration - info.duration) > 0.5) {
        throw new Error('Container index duration disagrees with verification');
      }
      const origin = info.startTime || 0;
      keyframes = index.keyframes.map(({ pts, dts }) => ({ pts: pts - origin, dts: dts ?? pts }));
      state = 'tracking';
      await checkReady();
    } catch (error) {
      if (stopped) return;
      ingest?.close();
      ingest = undefined;
      state = 'off';
      logger?.info?.('Uploads', `Web upload ${jobId} will play once complete: ${error?.message || error}`);
    }
  };

  const consider = () => {
    if (stopped || state === 'off' || running) return;
    if (state === 'tracking') {
      void checkReady();
      return;
    }
    if (growing.contiguousBytes < needBytes) return;
    const written = growing.writtenBytes;
    running = advance().finally(() => {
      running = undefined;
      if (!stopped && written !== growing.writtenBytes) consider();
    });
  };

  async function poll() {
    if (stopped) return;
    let stat;
    try {
      stat = await fsp.lstat(filePath);
    } catch (error) {
      if (error.code === 'ENOENT' && !growing.contiguousBytes) return;
      return;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    if (stat.size > size || stat.size < growing.contiguousBytes) {
      if (promoted) {
        throw Object.assign(new Error('Downloaded file size diverged from declared size'), {
          errorCode: 'fetch_failed',
          safeMessage: 'The remote video changed size during download.',
        });
      }
      state = 'off';
      arrivalAbort.abort();
      return;
    }
    if (stat.size > growing.contiguousBytes) {
      growing.noteWrite(growing.contiguousBytes, stat.size);
      consider();
    } else if (state === 'tracking') {
      await checkReady();
    }
  }

  async function stopEarlyProbe() {
    arrivalAbort.abort();
    await running;
  }

  function fail(message) {
    stopped = true;
    arrivalAbort.abort();
    growing.fail(new PlaybackError(message || 'The download stopped before finishing.'));
    ingest?.close();
  }

  function close() {
    stopped = true;
    arrivalAbort.abort();
    ingest?.close();
  }

  return {
    growing,
    get ingest() {
      return ingest;
    },
    get promoted() {
      return promoted;
    },
    poll,
    stopEarlyProbe,
    fail,
    close,
  };
}

/**
 * Wraps a DashGeneration with pinned-session lifecycle methods for RoomUploadScope.
 */
function createPinnedDashSession({ roomId, jobId, dir, formats, onCollect }) {
  const id = randomUUID();
  const generation = new DashGeneration(id, dir, formats);
  let users = 0;
  let done = false;
  let cleaned = false;

  const closeTrackers = () => {
    for (const track of Object.values(/** @type {Record<string, any>} */ (generation.tracks))) {
      track.tracker?.close();
    }
  };

  const maybeCollect = () => {
    if (cleaned || !done || users > 0 || generation.readers > 0) return;
    cleaned = true;
    closeTrackers();
    onCollect?.(id);
  };

  return {
    id,
    roomId,
    jobId,
    dir,
    generation,
    videoName: 'video.mp4',
    audioName: 'audio.m4a',
    manifestName: 'master.m3u8',
    get bytes() {
      return generation.bytes;
    },
    get ingest() {
      return generation.ingest;
    },
    acquireUser() {
      users++;
      generation.users = users;
    },
    releaseUser() {
      users = Math.max(0, users - 1);
      generation.users = users;
      maybeCollect();
    },
    markDone() {
      done = true;
      generation.done = true;
      maybeCollect();
    },
    get pinned() {
      return !cleaned && (users > 0 || generation.readers > 0);
    },
    response(name, options) {
      if (generation.ingest?.error) throw generation.ingest.error;
      return generation.response(name, options, () => maybeCollect());
    },
    finish() {
      return generation.finish();
    },
    fail(error) {
      generation.fail(error instanceof PlaybackError ? error : new PlaybackError(String(error?.message || error)));
    },
    forceClose() {
      users = 0;
      generation.users = 0;
      done = true;
      generation.done = true;
      cleaned = true;
      closeTrackers();
      onCollect?.(id);
    },
  };
}

/**
 * Coordinates a VOD HLS media playlist whose MPEG-TS fragments are written sequentially
 * by `yt-dlp --downloader m3u8:native --fixup never --keep-fragments --no-part`.
 */
function createPinnedHlsSession({ roomId, jobId, dir, stem, parsed, now = () => Date.now(), onCollect }) {
  const id = randomUUID();
  const segments = parsed.segments;
  const totalSegments = segments.length;
  const listeners = new Set();
  const waiters = new Set();

  let live = true;
  let error = /** @type {InstanceType<typeof PlaybackError> | null} */ (null);
  let completedCount = 0;
  let reportedCompleted = 0;
  let contiguousUnits = 0;
  let users = 0;
  let readers = 0;
  let done = false;
  let cleaned = false;

  const fragPath = idx => path.join(dir, `${stem}-Frag${idx + 1}`);

  const mediaPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${parsed.targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    ...segments.flatMap(seg => [`#EXTINF:${seg.durationSec.toFixed(6)},`, `seg-${seg.index}.ts`]),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');

  const notify = () => {
    for (const fn of [...listeners]) fn();
  };

  const progressFile = {
    get live() {
      return live;
    },
    get error() {
      return error;
    },
    get writtenBytes() {
      return contiguousUnits;
    },
    get contiguousBytes() {
      return contiguousUnits;
    },
    // Segments complete in order, so the units on hand are one stretch from the start.
    get size() {
      return parsed.index.demand[parsed.index.demand.length - 1];
    },
    get writeEnd() {
      return contiguousUnits;
    },
    get ranges() {
      return contiguousUnits ? [[0, contiguousUnits]] : [];
    },
    coveredEnd(offset) {
      return offset < contiguousUnits ? contiguousUnits : offset;
    },
    missingBytesBefore(target) {
      return Math.max(0, target - contiguousUnits);
    },
    missingBytesBetween(from, target) {
      return Math.max(0, target - Math.max(from, contiguousUnits));
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const ingest = new IngestTracker({ file: /** @type {any} */ (progressFile), index: parsed.index, now });

  const wakeWaiters = () => {
    for (const waiter of [...waiters]) {
      if (error) {
        waiters.delete(waiter);
        waiter.reject(error);
      } else if (waiter.index < completedCount || !live) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  };

  const maybeCollect = () => {
    if (cleaned || !done || users > 0 || readers > 0) return;
    cleaned = true;
    ingest.close();
    onCollect?.(id);
  };

  function noteStdoutLine(line) {
    // yt-dlp prints "(frag K/N)" while downloading fragment K (meaning K-1 is complete), and "(frag N/N)" at end.
    const match = /\(frag\s+(\d+)\/(\d+)\)/.exec(String(line || ''));
    if (!match) return;
    const fragNum = Number(match[1]);
    if (Number.isSafeInteger(fragNum) && fragNum > 1) {
      reportedCompleted = Math.max(reportedCompleted, fragNum - 1);
    }
  }

  async function measure(allFinished = false) {
    let advanced = false;
    while (completedCount < totalSegments) {
      const idx = completedCount;
      let ready = allFinished || reportedCompleted > idx;
      if (!ready && idx + 1 < totalSegments) {
        const nextStat = await fsp.lstat(fragPath(idx + 1)).catch(() => null);
        if (nextStat?.isFile()) ready = true;
      }
      if (!ready) break;
      const curStat = await fsp.lstat(fragPath(idx)).catch(() => null);
      if (!curStat?.isFile() || curStat.size <= 0) break;
      completedCount++;
      contiguousUnits = parsed.index.demand[completedCount - 1];
      advanced = true;
    }
    if (advanced) {
      wakeWaiters();
      notify();
    }
    return completedCount;
  }

  async function waitForSegment(idx, signal, onWaitChange) {
    if (error) throw error;
    if (idx < completedCount || !live) return;
    signal?.throwIfAborted();
    onWaitChange?.(true);
    try {
      await new Promise((resolve, reject) => {
        const waiter = { index: idx, resolve: () => cleanup(resolve), reject: err => cleanup(() => reject(err)) };
        const onAbort = () => waiter.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        const cleanup = fn => {
          waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          fn();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiters.add(waiter);
      });
    } finally {
      onWaitChange?.(false);
    }
  }

  return {
    id,
    roomId,
    jobId,
    dir,
    videoName: null,
    audioName: null,
    manifestName: 'media.m3u8',
    duration: parsed.duration,
    get completedCount() {
      return completedCount;
    },
    get totalSegments() {
      return totalSegments;
    },
    fragPath,
    ingest,
    noteStdoutLine,
    measure,
    acquireUser() {
      users++;
    },
    releaseUser() {
      users = Math.max(0, users - 1);
      maybeCollect();
    },
    markDone() {
      done = true;
      maybeCollect();
    },
    get pinned() {
      return !cleaned && (users > 0 || readers > 0);
    },
    async finish() {
      await measure(true);
      live = false;
      contiguousUnits = parsed.index.demand[totalSegments - 1];
      wakeWaiters();
      notify();
    },
    fail(err) {
      error = err instanceof PlaybackError ? err : new PlaybackError(String(err?.message || err));
      live = false;
      wakeWaiters();
      notify();
      ingest.close();
    },
    async response(name, options = {}) {
      if (error) throw error;
      if (name === 'media.m3u8') {
        return new Response(options.method === 'HEAD' ? null : mediaPlaylist, {
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        });
      }
      const match = /^seg-(\d+)\.ts$/.exec(name);
      if (!match) return new Response(null, { status: 404 });
      const idx = Number(match[1]);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= totalSegments) return new Response(null, { status: 404 });
      await waitForSegment(idx, options.signal, options.onWaitChange);
      if (error) throw error;
      const file = fragPath(idx);
      const stat = await fsp.lstat(file).catch(() => null);
      if (!stat?.isFile()) return new Response(null, { status: 404 });
      return rangedResponse(stat.size, 'video/mp2t', options, (start, end) => {
        readers++;
        return fileStream(file, {
          start,
          end,
          signal: options.signal,
          onClose: () => {
            readers = Math.max(0, readers - 1);
            maybeCollect();
          },
        });
      });
    },
    forceClose() {
      users = 0;
      readers = 0;
      done = true;
      cleaned = true;
      live = false;
      wakeWaiters();
      ingest.close();
      onCollect?.(id);
    },
  };
}

module.exports = {
  selectProgressiveMode,
  createMp4Monitor,
  createPinnedDashSession,
  createPinnedHlsSession,
  parseHlsMediaPlaylist,
};
