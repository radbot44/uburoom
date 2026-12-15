/* Shared browser chunked HTTP upload client for room uploads and writable folder libraries. */
import { uploadTailStart } from '../shared/upload-index.mjs';

const STEERED_FIRST_CHUNK = 1024 * 1024;
const STEERED_MIN_CHUNK = 256 * 1024;

export const ACCEPT = '.mp4,.m4v,.mov,.webm,.mkv,.ts,.m2ts,.avi,.mpg,.mpeg,.wmv,video/*';

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1073741824) return (n / 1073741824).toFixed(n >= 10 * 1073741824 ? 0 : 1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(n >= 100 * 1048576 ? 0 : 1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return h + ':' + String(m % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  return m + ':' + String(s % 60).padStart(2, '0');
}

/**
 * The confirmation for deleting an uploaded video, saying what it stops: deleting outranks
 * room permissions, so a room playing it ends it and every queue lets it go.
 * @param {string} title
 * @param {{playingHere?: boolean, queuedHere?: boolean, playingElsewhere?: number, queuedElsewhere?: number}} [usage]
 */
export function deleteUploadMessage(title, usage = {}) {
  const { playingHere, queuedHere, playingElsewhere = 0, queuedElsewhere = 0 } = usage;
  const rooms = count => (count === 1 ? '1 other room' : count + ' other rooms');
  const parts = ['Delete “' + title + '”?'];
  if (playingHere && playingElsewhere)
    parts.push('It’s playing here and in ' + rooms(playingElsewhere) + '. Playback will stop for everyone.');
  else if (playingHere) parts.push('It’s playing now. Playback will stop for everyone in this room.');
  else if (playingElsewhere) parts.push('It’s playing in ' + rooms(playingElsewhere) + '. Playback will stop there.');
  if (queuedElsewhere) parts.push('It will be removed from every queue it’s in.');
  else if (queuedHere) parts.push('It will be removed from the queue.');
  parts.push('This can’t be undone.');
  return parts.join(' ');
}

export function createUploadClient({ getToken, getCsrf }) {
  function authHeaders(write = false) {
    const headers = {};
    const token = getToken?.();
    if (token) headers.Authorization = 'Bearer ' + token;
    if (write) {
      const csrf = getCsrf?.();
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    return headers;
  }

  async function requestJson(path, { method = 'GET', body, signal, timeoutMs = 15000 } = {}) {
    const write = method !== 'GET' && method !== 'HEAD';
    const headers = authHeaders(write);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: combinedSignal,
    });
    let value = {};
    try {
      value = await response.json();
    } catch {}
    if (!response.ok) {
      throw Object.assign(new Error(value.error || 'Request failed'), { status: response.status, response: value });
    }
    return value;
  }

  function sendChunk(path, chunk, { onProgress, signal }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => {
        try {
          xhr.abort();
        } catch {}
        done(reject, Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' }));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });

      xhr.open('PUT', path, true);
      xhr.timeout = 120000;
      const headers = authHeaders(true);
      headers['Content-Type'] = 'application/octet-stream';
      for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
      xhr.upload.onprogress = event => {
        if (event.lengthComputable && onProgress) onProgress(event.loaded);
      };
      xhr.onload = () => {
        let value = {};
        try {
          value = JSON.parse(xhr.responseText || '{}');
        } catch {}
        if (xhr.status >= 200 && xhr.status < 300) {
          done(resolve, value);
        } else {
          done(
            reject,
            Object.assign(new Error(value.error || 'Upload failed'), { status: xhr.status, response: value }),
          );
        }
      };
      xhr.onerror = () => done(reject, new Error('Network error while uploading chunk.'));
      xhr.ontimeout = () => done(reject, new Error('Chunk upload timed out.'));
      xhr.onabort = () => done(reject, Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' }));
      xhr.send(chunk);
    });
  }

  async function uploadChunked({
    startUrl,
    startBody,
    chunkUrl,
    completeUrl,
    file,
    signal,
    onStart,
    onProgress,
    onChunk,
    onVerifying,
  }) {
    const started = await requestJson(startUrl, {
      method: 'POST',
      body: startBody,
      signal,
    });
    const uploadId = started.uploadId;
    onStart?.(started);
    const chunkBytes = Math.max(65536, Number(started.chunkBytes) || 8 * 1024 * 1024);

    // A sparse upload starts with a trailing index, then goes wherever each reply sends it: a
    // room seeking into a part not sent yet gets that part next. Its chunks last about two
    // seconds, so the next instruction is never far off.
    const steered = !!started.sparse;
    const tail = steered ? await uploadTailStart(file, signal) : 0;
    let span = { start: tail, end: file.size };
    let size = steered ? Math.min(chunkBytes, STEERED_FIRST_CHUNK) : chunkBytes;
    let sent = 0;
    while (span && span.start < span.end) {
      const offset = span.start;
      const end = Math.min(span.end, offset + size);
      const chunk = file.readChunk ? await file.readChunk(offset, end) : file.slice(offset, end);
      const began = performance.now();
      const chunkResult = await sendChunk(chunkUrl(uploadId, offset), chunk, {
        signal,
        onProgress: loaded => onProgress?.(sent + loaded, file.size),
      });
      sent += chunk.size;
      onProgress?.(sent, file.size);
      onChunk?.(chunkResult);
      if (steered) {
        const perSecond = (chunk.size * 1000) / Math.max(1, performance.now() - began);
        size = Math.min(chunkBytes, Math.max(STEERED_MIN_CHUNK, Math.floor((perSecond * 2) / 65536) * 65536));
      }
      if (chunkResult && 'next' in chunkResult) span = chunkResult.next;
      else if (end < span.end) span = { start: end, end: span.end };
      else span = tail && offset >= tail ? { start: 0, end: tail } : null;
    }

    if (signal?.aborted) throw Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' });
    onVerifying?.();
    return requestJson(completeUrl(uploadId), {
      method: 'POST',
      body: {},
      signal,
      timeoutMs: 60000,
    });
  }

  return { requestJson, sendChunk, uploadChunked };
}
