// @ts-check
'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { currentSignal } = require('./operation');

const CHUNK_BYTES = 8 * 1024 * 1024;
const IDLE_PARTIAL_MS = 5 * 60 * 1000;

const VIDEO_TYPES = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.wmv': 'video/x-ms-wmv',
});

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const uploadFailure = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });

const seconds = value => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0);
const streamTag = (stream, name) => {
  const tags = stream?.tags || {};
  const key = Object.keys(tags).find(candidate => candidate.toLowerCase() === name);
  return key ? String(tags[key]) : undefined;
};

/** Validates an uploaded file name and returns its cleaned basename and lowercased video extension. */
function sanitizeUploadFileName(raw) {
  if (typeof raw !== 'string') throw uploadFailure('Choose a video file to upload.', 400);
  const base = path
    .basename(raw.replaceAll('\\', '/'))
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .trim();
  if (!base || base === '.' || base === '..') throw uploadFailure('Invalid file name.', 400);
  const ext = path.extname(base).toLowerCase();
  if (!Object.hasOwn(VIDEO_TYPES, ext)) {
    throw uploadFailure(
      'Unsupported file type. Upload a video file (.mp4, .mkv, .webm, .mov, .m4v, .ts, .m2ts, .avi, .mpg, .mpeg, .wmv).',
      415,
    );
  }
  return { fileName: base.slice(0, 200), ext };
}

/** Derives a human-readable default title from a validated upload file name. */
function defaultTitleFromFileName(fileName, ext) {
  const stem = fileName
    .slice(0, fileName.length - ext.length)
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (stem || fileName).slice(0, 140);
}

/** Cleans a user-supplied display title, or falls back to the file name. */
function cleanUploadTitle(title, fileName, ext) {
  if (typeof title === 'string' && title.trim()) {
    const cleaned = title
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
    if (cleaned) return cleaned;
  }
  return defaultTitleFromFileName(fileName, ext);
}

/**
 * Turns a display title into a safe single-segment filename stem for Windows, macOS and Linux.
 * Strips path separators, forbidden characters, control bytes, trailing dots/spaces, and
 * guards Windows reserved device names (CON, NUL, COM1, etc.).
 */
function sanitizeDiskStem(raw, fallback = 'video') {
  let stem = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (stem.length > 120) stem = stem.slice(0, 120).replace(/[.\s]+$/g, '');
  if (!stem || stem === '.' || stem === '..') stem = fallback;
  if (WINDOWS_RESERVED.test(stem)) stem = '_' + stem;
  return stem;
}

/** Verifies a staged file with FFprobe and returns stream, duration and chapter metadata. */
async function probeUploadedVideo(
  pipeline,
  file,
  { early = false, localVideoOnly = false, signal = currentSignal() } = {},
) {
  const av1 = pipeline?.av1;
  if (!av1?.ffprobe) {
    throw uploadFailure('FFprobe is required to verify uploaded videos; set tools.ffprobe or add it to PATH.', 503);
  }
  let data;
  try {
    data = JSON.parse(
      (
        await av1.run(
          av1.ffprobe,
          [
            '-v',
            'error',
            ...(localVideoOnly
              ? [
                  '-protocol_whitelist',
                  'file',
                  '-format_whitelist',
                  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,asf',
                ]
              : []),
            ...(early
              ? [
                  '-multiple_requests',
                  '1',
                  '-probesize',
                  '4194304',
                  '-analyzeduration',
                  '2000000',
                  '-read_intervals',
                  '%+0.5',
                ]
              : []),
            '-show_format',
            '-show_streams',
            '-show_chapters',
            '-of',
            'json',
            file,
          ],
          signal || AbortSignal.timeout(30000),
          30000,
          8 * 1024 * 1024,
        )
      ).toString(),
    );
  } catch {
    throw uploadFailure('This file could not be verified as a playable video.', 422);
  }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const duration = seconds(data.format?.duration) || seconds(video?.duration);
  if (!video || !(duration > 0)) {
    throw uploadFailure('This file does not contain a playable video stream.', 422);
  }
  return {
    duration,
    bitrate: Math.round(seconds(data.format?.bit_rate) / 1000) || undefined,
    video,
    streams,
    container: String(data.format?.format_name || '').split(',')[0],
    startTime: Number(data.format?.start_time) || 0,
    knownStartTime: data.format?.start_time != null && Number.isFinite(Number(data.format.start_time)),
    chapters: (Array.isArray(data.chapters) ? data.chapters : [])
      .map((chapter, index) => {
        const start = seconds(chapter.start_time),
          end = seconds(chapter.end_time);
        return {
          id: String(index + 1),
          index: index + 1,
          title: String(streamTag(chapter, 'title') || 'Chapter ' + (index + 1)).slice(0, 100),
          startTime: Math.round(start * 1000) / 1000,
          endTime: Math.round((end > start ? end : duration) * 1000) / 1000,
        };
      })
      .sort((a, b) => a.startTime - b.startTime),
  };
}

/** Renames a file with brief retries for transient Windows AV/handle-release locks (EPERM/EBUSY/EACCES). */
async function renameWithRetry(from, to, { retries = 6, delayMs = 60 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      const transient = error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES';
      if (!transient || attempt >= retries) throw error;
      await new Promise(resolve => setTimeout(resolve, delayMs * (attempt + 1)));
    }
  }
}

/** Idempotently aborts an active partial upload, closes its file handle, and deletes the `.part` file. */
function abortUploadPartial(inProgress, upload) {
  if (!upload) return Promise.resolve();
  if (upload.abortPromise) return upload.abortPromise;
  upload.canceled = true;
  inProgress.delete(upload.id);
  upload.arrival?.abort.abort();
  // Readers of an arriving file fail with the real cause rather than a short, clean end.
  upload.growing?.fail(uploadFailure('The upload stopped before finishing.', 409));
  upload.ingest?.close();
  upload.abortPromise = (async () => {
    if (upload.activeWrite) await upload.activeWrite.catch(() => {});
    const handle = upload.handle;
    upload.handle = null;
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (upload.partFile) {
      await fsp.rm(upload.partFile, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  })();
  return upload.abortPromise;
}

/**
 * Serializes positional chunks. Published ranges are immutable, including during partial HTTP writes.
 */
function writeUploadChunk({ inProgress, upload, offset, streamOrBuffer, chunkBytes, now, abort }) {
  if (upload.canceled) return Promise.reject(uploadFailure('Upload was cancelled.', 409));
  if (upload.completing) return Promise.reject(uploadFailure('Upload is already verifying.', 409));
  if (!Number.isSafeInteger(offset) || offset < 0) return Promise.reject(uploadFailure('Invalid chunk offset.', 400));

  const run = async () => {
    if (upload.canceled || inProgress.get(upload.id) !== upload) {
      throw uploadFailure('Upload was cancelled.', 409);
    }
    const file = upload.growing;
    const buffer = Buffer.isBuffer(streamOrBuffer);
    const length = buffer ? streamOrBuffer.length : Number(streamOrBuffer.headers['content-length']);
    const maxAllowed = Math.min(chunkBytes, upload.declaredSize - offset);
    if (offset >= upload.declaredSize || length > maxAllowed)
      throw uploadFailure('Upload chunk exceeds file size or chunk limit.', 413);
    if (length === 0) throw uploadFailure('Empty upload chunk.', 400);
    const gap = file.nextWrittenByte(offset) - offset;
    const overlap = () => uploadFailure('Upload chunk overlaps bytes already received.', 409);
    if (gap <= 0 || length > gap) throw overlap();

    let written = 0;
    try {
      for await (const raw of buffer ? [streamOrBuffer] : streamOrBuffer) {
        if (upload.canceled || inProgress.get(upload.id) !== upload) {
          throw uploadFailure('Upload was cancelled.', 409);
        }
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (written + chunk.length > gap && gap < maxAllowed) throw overlap();
        if (written + chunk.length > maxAllowed || written + chunk.length > length)
          throw uploadFailure('Upload exceeded its declared file size or chunk limit.', 413);
        for (let at = 0; at < chunk.length;) {
          let bytesWritten;
          try {
            upload.activeWrite = upload.handle.write(chunk, at, chunk.length - at, offset + written);
            ({ bytesWritten } = await upload.activeWrite);
          } finally {
            upload.activeWrite = null;
          }
          if (!bytesWritten) throw new Error('The upload could not write to disk.');
          at += bytesWritten;
          const start = offset + written;
          written += bytesWritten;
          upload.lastActivityAt = now();
          file.noteWrite(start, start + bytesWritten);
          if (upload.canceled) throw uploadFailure('Upload was cancelled.', 409);
        }
      }
      if (written === 0) throw uploadFailure('Empty upload chunk.', 400);
      if (Number.isFinite(length) && written !== length) throw uploadFailure('Upload chunk ended early.', 400);
    } catch (error) {
      // A failed partial write may already have been read. Never accept a retry over it.
      if (!upload.canceled && (written || !error?.status)) await abort(upload);
      throw error;
    }
    return {
      uploadId: upload.id,
      receivedBytes: upload.receivedBytes,
      sizeBytes: upload.declaredSize,
    };
  };

  const next = upload.chain.then(run, run);
  upload.chain = next.catch(() => {});
  return next;
}

module.exports = {
  CHUNK_BYTES,
  IDLE_PARTIAL_MS,
  VIDEO_TYPES,
  uploadFailure,
  streamTag,
  sanitizeUploadFileName,
  defaultTitleFromFileName,
  cleanUploadTitle,
  sanitizeDiskStem,
  probeUploadedVideo,
  renameWithRetry,
  abortUploadPartial,
  writeUploadChunk,
};
