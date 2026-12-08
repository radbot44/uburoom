'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { GrowingFile } = require('../../growing-file');
const { parseSidx } = require('../../container-index');
const { IngestTracker } = require('../../ingest');
const { PlaybackError } = require('../../errors');
const { parseRange } = require('../../downloads/serve');

const DASH_FORMAT = 'bv[ext=mp4][vcodec^=avc1][protocol=https]+ba[ext=m4a][acodec^=mp4a][protocol=https]';
const HEADER_LIMIT = 256 * 1024;
const IDLE_MS = 30_000;

function googleMediaHost(hostname) {
  return hostname === 'googlevideo.com' || hostname.endsWith('.googlevideo.com');
}

function dashFormats(info) {
  const formats = info?.requested_formats;
  if (!Array.isArray(formats) || formats.length !== 2) return;
  const [video, audio] = formats;
  const tracks = [];
  for (const format of formats) {
    if (!/^\d{1,8}$/.test(format?.format_id) || format.protocol !== 'https') return;
    let url;
    try {
      url = new URL(format.url);
    } catch {
      return;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !googleMediaHost(url.hostname)) return;
    const filesize = Number(format.filesize ?? url.searchParams.get('clen'));
    if (!Number.isSafeInteger(filesize) || filesize <= 0) return;
    const { format_id, width, height, vcodec, acodec } = format;
    tracks.push({ format_id, filesize, width, height, vcodec, acodec });
  }
  if (
    video.ext !== 'mp4' ||
    video.acodec !== 'none' ||
    !/^avc1\.[\da-f]{6}$/i.test(video.vcodec) ||
    audio.ext !== 'm4a' ||
    audio.vcodec !== 'none' ||
    !/^mp4a\.40\.\d{1,2}$/.test(audio.acodec) ||
    video.has_drm ||
    audio.has_drm
  )
    return;
  return { video: tracks[0], audio: tracks[1] };
}

/** Bound idle time using committed disk progress, including a legacy downloader's .part writes. */
async function withActivity(work, measure, signal, idleMs = IDLE_MS) {
  const abort = new AbortController();
  const active = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
  let last = 0,
    changedAt = performance.now(),
    timer,
    measuring,
    stopped = false;
  const check = async () => {
    try {
      const bytes = await measure();
      if (bytes > last) changedAt = performance.now();
      last = bytes;
      if (performance.now() - changedAt >= idleMs)
        throw Object.assign(new PlaybackError('The YouTube download stopped receiving data.'), { status: 504 });
    } catch (error) {
      abort.abort(error);
    } finally {
      if (!stopped && !active.aborted) schedule();
    }
  };
  const schedule = () => {
    timer = setTimeout(
      () => {
        measuring = check();
      },
      Math.min(200, idleMs),
    );
    timer.unref?.();
  };
  schedule();
  try {
    const result = await work(active);
    active.throwIfAborted();
    return result;
  } finally {
    stopped = true;
    clearTimeout(timer);
    await measuring;
  }
}

function playlist({ initEnd, segments }, name) {
  const max = segments.reduce((peak, segment) => Math.max(peak, segment.durationSec), 0);
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${Math.ceil(max)}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="${name}",BYTERANGE="${initEnd}@0"`,
    ...segments.flatMap(segment => [
      `#EXTINF:${segment.durationSec.toFixed(6)},`,
      `#EXT-X-BYTERANGE:${segment.size}@${segment.offset}`,
      name,
    ]),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');
}

function pairedIngest(video, audio, duration) {
  return {
    duration,
    get live() {
      return !this.error && (video.live || audio.live);
    },
    get error() {
      return video.file.error || audio.file.error;
    },
    playableDuration: () => Math.min(duration, video.playableDuration(), audio.playableDuration()),
    playableUntil: seconds => Math.min(duration, video.playableUntil(seconds), audio.playableUntil(seconds)),
    canPlayFrom: seconds => video.canPlayFrom(seconds) && audio.canPlayFrom(seconds),
    // Both tracks download in order, so what can play is one stretch from the start.
    horizon() {
      const end = this.playableDuration();
      return { ranges: end > 0 ? [[0, end]] : [], growing: end > 0 && end < duration && this.live ? 0 : -1 };
    },
    snapshot() {
      const rate = Math.min(...[video, audio].filter(track => track.live).map(track => track.snapshot().rate));
      return { at: Date.now(), ...this.horizon(), rate: Number.isFinite(rate) ? rate : 0 };
    },
    subscribe(listener) {
      const stops = [video.subscribe(listener), audio.subscribe(listener)];
      return () => stops.forEach(stop => stop());
    },
    onProgress(listener) {
      const stops = [video.onProgress(listener), audio.onProgress(listener)];
      return () => stops.forEach(stop => stop());
    },
  };
}

class DashGeneration {
  constructor(id, directory, formats) {
    this.id = id;
    this.directory = directory;
    this.formats = formats;
    this.readers = 0;
    this.users = 0;
    this.done = false;
    this.published = false;
    this.abort = new AbortController();
    this.tracks = Object.fromEntries(
      Object.entries(formats).map(([kind, format]) => {
        const name = kind === 'video' ? 'video.mp4' : 'audio.m4a';
        const file = new GrowingFile({ path: path.join(directory, name), size: format.filesize });
        return [kind, { name, file }];
      }),
    );
    this.bytes = formats.video.filesize + formats.audio.filesize;
    this.manifests = new Map();
  }

  async measure() {
    for (const track of Object.values(this.tracks)) {
      const { file } = track;
      let stat;
      try {
        stat = await fsp.lstat(file.path);
      } catch (error) {
        if (error.code !== 'ENOENT' || file.contiguousBytes) throw error;
        continue;
      }
      if (!stat.isFile() || stat.size > file.size || stat.size < file.contiguousBytes)
        throw new PlaybackError('The YouTube stream changed size during download.');
      file.noteWrite(file.contiguousBytes, stat.size);
      const read = Math.min(stat.size, HEADER_LIMIT);
      if (track.sidx || !read || (track.scanned && read < Math.min(file.size, track.scanned + 4096, HEADER_LIMIT)))
        continue;
      track.scanned = read;
      const handle = await file.open();
      try {
        const head = Buffer.alloc(read);
        const { bytesRead } = await handle.read(head, 0, read, 0);
        track.sidx = parseSidx(head.subarray(0, bytesRead), file.size);
      } finally {
        await handle.close();
      }
      if (!track.sidx) {
        if (read === Math.min(file.size, HEADER_LIMIT))
          throw new PlaybackError('The YouTube stream has no usable DASH index.');
        continue;
      }
      track.tracker = new IngestTracker({ file, index: track.sidx.index });
    }
    return Object.values(this.tracks).reduce((total, track) => total + track.file.contiguousBytes, 0);
  }

  prepare() {
    const { video, audio } = this.tracks;
    if (this.ingest) return this.ingest;
    if (!video.sidx || !audio.sidx) return;
    if (
      Math.abs(video.sidx.duration - audio.sidx.duration) > 1 ||
      Math.abs(video.sidx.firstTime - audio.sidx.firstTime) > 0.25
    )
      throw new PlaybackError('The YouTube picture and sound indexes disagree.');
    const { width, height, vcodec } = this.formats.video;
    const resolution = width > 0 && height > 0 ? `,RESOLUTION=${Number(width)}x${Number(height)}` : '';
    const bitrate = Math.ceil((this.bytes * 8) / Math.min(video.sidx.duration, audio.sidx.duration));
    const bandwidth = [video, audio].reduce(
      (sum, track) =>
        sum + track.sidx.segments.reduce((max, segment) => Math.max(max, (8 * segment.size) / segment.durationSec), 0),
      0,
    );
    this.manifests.set(
      'master.m3u8',
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
        `#EXT-X-STREAM-INF:BANDWIDTH=${Math.ceil(bandwidth)},AVERAGE-BANDWIDTH=${bitrate},CODECS="${vcodec},${this.formats.audio.acodec}",AUDIO="audio"${resolution}`,
        'video.m3u8',
        '',
      ].join('\n'),
    );
    this.manifests.set('video.m3u8', playlist(video.sidx, video.name));
    this.manifests.set('audio.m3u8', playlist(audio.sidx, audio.name));
    this.ingest = pairedIngest(video.tracker, audio.tracker, video.sidx.duration);
    return this.ingest;
  }

  finish() {
    // A complete DASH file stays under the same name and size until the last viewer leaves.
    return Promise.all(Object.values(this.tracks).map(({ file }) => file.finalize(file.path, async () => {})));
  }

  fail(error) {
    for (const { file, tracker } of Object.values(this.tracks)) {
      file.fail(error);
      tracker?.close();
    }
  }

  response(name, options, onClose) {
    const manifest = this.manifests.get(name);
    if (manifest)
      return new Response(options.method === 'HEAD' ? null : manifest, {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      });
    const track = Object.values(this.tracks).find(candidate => candidate.name === name);
    if (!track) return new Response(null, { status: 404 });
    const { file } = track;
    // Serve through the last indexed fragment. An optional trailing random-access box
    // belongs to the archive and could otherwise make a demuxer seek to the unfinished tail.
    const size = track.sidx.mediaEnd;
    const header = Object.entries(options.headers || {}).find(([key]) => key.toLowerCase() === 'range')?.[1];
    const range = parseRange(header, size);
    if (typeof range === 'string')
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    const { start, end } = range || { start: 0, end: size - 1 };
    const headers = {
      'Content-Type': name === 'video.mp4' ? 'video/mp4' : 'audio/mp4',
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    };
    let body;
    if (options.method !== 'HEAD') {
      this.readers++;
      body = file.stream({
        start,
        end,
        signal: options.signal,
        onWaitChange: options.onWaitChange,
        onClose: () => {
          this.readers--;
          onClose();
        },
      });
    }
    return new Response(body, { status: range ? 206 : 200, headers });
  }
}

module.exports = { DASH_FORMAT, googleMediaHost, dashFormats, DashGeneration, withActivity };
