// @ts-check
'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { UUID } = require('./core');
const { fileStream } = require('./file-stream');
const { PlaybackError } = require('./errors');
const { classifyHdr } = require('./media-tools');
const Tracks = require('./media-tracks');
const { prepareStream } = require('./media-delivery');
const { runOperation } = require('./operation');
const {
  CHUNK_BYTES,
  IDLE_PARTIAL_MS,
  VIDEO_TYPES: TYPES,
  uploadFailure: failure,
  streamTag: tag,
  sanitizeUploadFileName: sanitizeFileName,
  cleanUploadTitle,
  probeUploadedVideo,
  renameWithRetry,
  abortUploadPartial,
  writeUploadChunk,
} = require('./upload-session');

const ROOM_UPLOAD_PREFIX = 'room-upload:';
const ORIGIN = 'uburoom-upload://media';
const MAX_PARTIALS_PER_ROOM = 4;
const DEFAULT_MAX_FILE_BYTES = 4096 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 20480 * 1024 * 1024;
const DEFAULT_EXPIRE_HOURS = 24;

/** @param {string} roomId */
function roomUploadServer(roomId) {
  return ROOM_UPLOAD_PREFIX + roomId;
}

/** @param {unknown} serverId */
function roomUploadRoomId(serverId) {
  if (typeof serverId !== 'string' || !serverId.startsWith(ROOM_UPLOAD_PREFIX)) return undefined;
  const id = serverId.slice(ROOM_UPLOAD_PREFIX.length);
  return UUID.test(id) ? id : undefined;
}

/**
 * Room-scoped media provider for one room's completed, verified HTTP uploads.
 * Never registered in global `providers.list` or global library catalogs.
 */
class RoomUploadScope {
  /**
   * @param {RoomUploads} store
   * @param {string} roomId
   */
  constructor(store, roomId) {
    this.store = store;
    this.roomId = roomId;
    this.serverId = roomUploadServer(roomId);
    this.pipeline = store.pipeline;
  }
  get kind() {
    return 'room-upload';
  }
  get configured() {
    return this.store.enabled;
  }
  get principal() {
    return this.serverId;
  }
  get root() {
    return this;
  }
  /** @param {string} id @param {{allowInUseExpired?: boolean, allowPlayingExpired?: boolean}} [options] */
  entry(id, options) {
    const entry = this.store.readyEntry(this.roomId, id, options);
    if (!entry) throw failure('This uploaded file is no longer available in this room.', 404);
    return entry;
  }
  /** @param {any} entry */
  item(entry) {
    return {
      id: entry.id,
      mediaId: entry.id,
      serverId: this.serverId,
      type: 'movie',
      title: entry.title,
      subtitle: 'Room upload',
      duration: entry.duration,
      available: true,
      hasPoster: false,
      hasLandscape: false,
      hasBackdrop: false,
      hasLogo: false,
      summary: '',
    };
  }
  async playableItem(id) {
    return this.item(this.entry(id));
  }
  async details(id) {
    return this.item(this.entry(id, { allowInUseExpired: true }));
  }
  async availability(ids) {
    const result = new Map();
    for (const id of ids || [])
      result.set(String(id), !!this.store.readyEntry(this.roomId, String(id), { allowInUseExpired: true }));
    return result;
  }
  async allows(id) {
    return !!this.store.readyEntry(this.roomId, id, { allowInUseExpired: true });
  }
  visible(id) {
    return this.allows(id);
  }
  url(resource) {
    const parsed = new URL(resource, ORIGIN + '/');
    if (
      parsed.origin !== 'null' ||
      parsed.protocol !== 'uburoom-upload:' ||
      parsed.host !== 'media' ||
      parsed.search ||
      parsed.hash
    )
      throw new Error('Invalid room upload resource');
    return parsed;
  }
  async locate(resource) {
    const parts = this.url(resource).pathname.split('/').slice(1);
    if (parts[0] !== 'file' || parts.length !== 3 || parts[1] !== this.roomId)
      throw failure('Room upload unavailable', 404);
    const entry = this.store.readyEntry(this.roomId, parts[2], { allowInUseExpired: true });
    if (!entry) throw failure('Room upload unavailable', 404);
    return { file: this.store.finalPath(entry), type: TYPES[entry.ext] || 'application/octet-stream' };
  }
  async filePath(media) {
    return (await this.locate(media.sourceStart)).file;
  }
  async request(resource, options = {}) {
    const { file, type } = await this.locate(resource);
    let stat;
    try {
      stat = await fsp.stat(file);
    } catch {
      throw failure('Room upload unavailable', 404);
    }
    if (!stat.isFile()) throw failure('Room upload unavailable', 404);
    const size = stat.size;
    const range = Object.entries(options.headers || {}).find(([name]) => name.toLowerCase() === 'range')?.[1];
    let start = 0,
      end = size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match && !match[1] && match[2]) start = Math.max(0, size - Number(match[2]));
      else if (match?.[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      }
      if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start > end || start >= size)
        throw failure('Requested range is outside this file', 416);
    }
    const headers = { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    if (options.method === 'HEAD' || !size) return new Response(null, { status: range ? 206 : 200, headers });
    return new Response(fileStream(file, { start, end, signal: options.signal }), {
      status: range ? 206 : 200,
      headers,
    });
  }
  prepare(id, quality, compatible = false, source, fallback, choices = {}) {
    return prepareStream(this, id, quality, compatible, source, fallback, choices);
  }
  async source(id, _previous, choices = {}) {
    const entry = this.store.readyEntry(this.roomId, id, { allowInUseExpired: true });
    if (!entry) throw new PlaybackError('This uploaded file is no longer available in this room.');
    const file = this.store.finalPath(entry);
    let stat;
    try {
      stat = await fsp.stat(file);
    } catch {
      throw new PlaybackError('This uploaded file is no longer available in this room.');
    }
    if (!stat.isFile()) throw new PlaybackError('This uploaded file is no longer available in this room.');
    const info = await this.store.probe(file);
    const hdr = classifyHdr(info.video);
    const audio = info.streams.filter(stream => stream.codec_type === 'audio');
    const language = stream => tag(stream, 'language');
    const flag = (stream, name) => stream.disposition?.[name] === 1;
    const sources = [];
    for (const stream of info.streams) {
      const kind = stream.codec_type === 'audio' ? 'audio' : stream.codec_type === 'subtitle' ? 'subtitles' : undefined;
      if (!kind || !Number.isSafeInteger(stream.index)) continue;
      const name = tag(stream, 'title');
      sources.push({
        kind,
        id: (kind === 'audio' ? 'a' : 's') + stream.index,
        index: stream.index,
        codec: stream.codec_name,
        language: language(stream),
        title: name,
        label: [name || language(stream)?.toUpperCase(), kind === 'audio' && stream.codec_name?.toUpperCase()]
          .filter(Boolean)
          .join(' · '),
        default: flag(stream, 'default'),
        forced: flag(stream, 'forced'),
        sdh: flag(stream, 'hearing_impaired'),
        commentary: flag(stream, 'comment'),
        description: flag(stream, 'visual_impaired'),
        channels: stream.channels,
      });
    }
    const media = {
      title: entry.title,
      subtitle: 'Room upload',
      duration: info.duration,
      kind: this.kind,
      type: 'movie',
      resources: new Map(),
      id: entry.id,
      principal: this.principal,
      provider: this,
      container: entry.ext.slice(1) || info.container?.toLowerCase() || undefined,
      videoCodec: info.video.codec_name,
      audioCodec: (audio.find(stream => flag(stream, 'default')) || audio[0])?.codec_name,
      hdr: hdr.hdr,
      hdrKind: hdr.kind,
      hdrLabel: hdr.label,
      doviProfile: hdr.doviProfile,
      bitDepth: Number(info.video.bits_per_raw_sample) || (hdr.hdr ? 10 : 8),
      sourceHdr: hdr.hdr,
      sourceHdrKind: hdr.kind,
      sourceHdrLabel: hdr.label,
      sourceBitrate: info.bitrate,
      sourceWidth: Number(info.video.width) || undefined,
      sourceHeight: Number(info.video.height) || undefined,
      fileSize: Number(stat.size) || undefined,
      chapters: info.chapters,
      markers: [],
    };
    media.tracks = Tracks.catalog(sources, {
      browserSubtitles: choices.browserSubtitles,
      extractSubtitles: !!this.pipeline.av1.ffmpeg,
    });
    media.selection = Tracks.select(media.tracks, choices);
    media.sourceStart = `${ORIGIN}/file/${this.roomId}/${entry.id}`;
    media.sourceKey = JSON.stringify([this.serverId, entry.id, stat.size, stat.mtimeMs]);
    media.captionVersion = randomUUID();
    media.subtitleAbort = new AbortController();
    return { media, detail: {} };
  }
  stop(media) {
    return runOperation(undefined, () => this.pipeline.release(media));
  }
}

/**
 * Server-side store for host-only, room-scoped HTTP file uploads.
 * Enforces file size, server disk quota, verification via FFprobe, expiry, room-close cleanup,
 * and strict room isolation. Persists verified metadata to `index.json` across restarts and
 * wipes orphaned partial files on startup.
 */
class RoomUploads {
  /**
   * @param {{
   *   config?: {enabled?: boolean, maxFileBytes?: number, maxTotalBytes?: number, expireHours?: number, directory?: string, chunkBytes?: number, idlePartialMs?: number},
   *   pipeline: any,
   *   logger?: any,
   *   isPlaying?: (entry: any) => boolean,
   *   isQueued?: (entry: any) => boolean,
   *   now?: () => number,
   * }} options
   */
  constructor({
    config = {},
    pipeline,
    logger,
    isPlaying = () => false,
    isQueued = () => false,
    now = () => Date.now(),
  }) {
    this.enabled = !!config.enabled;
    this.maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxTotalBytes = config.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.expireHours = config.expireHours ?? DEFAULT_EXPIRE_HOURS;
    this.expireMs = this.expireHours * 3600 * 1000;
    this.chunkBytes = config.chunkBytes ?? CHUNK_BYTES;
    this.idlePartialMs = config.idlePartialMs ?? IDLE_PARTIAL_MS;
    this.directory = config.directory || '';
    this.pipeline = pipeline;
    this.logger = logger;
    this.isPlaying = isPlaying;
    this.isQueued = isQueued;
    this.now = now;
    /** @type {Map<string, any>} Completed, verified entries keyed by id */
    this.entries = new Map();
    /** @type {Map<string, any>} Active partial uploads keyed by id */
    this.inProgress = new Map();
    /** @type {Map<string, any>} Cached room-scoped MediaProvider wrappers keyed by roomId */
    this.providers = new Map();
    this.lastSweepAt = 0;
    this.closed = false;
    if (this.enabled && this.directory) this.loadPersisted();
  }

  isInUse(entry) {
    return Boolean(entry && (this.isPlaying(entry) || this.isQueued(entry)));
  }

  get indexPath() {
    return path.join(this.directory, 'index.json');
  }

  finalPath(entry) {
    return path.join(this.directory, entry.id + entry.ext);
  }

  partPath(id) {
    return path.join(this.directory, id + '.part');
  }

  loadPersisted() {
    if (!fs.existsSync(this.directory)) return;
    let saved = [];
    if (fs.existsSync(this.indexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
        if (Array.isArray(parsed?.entries)) saved = parsed.entries;
      } catch {
        this.logger?.warn?.('Uploads', 'Could not parse persisted room-uploads index; rebuilding from empty state');
      }
    }
    const now = this.now();
    const keepFiles = new Set(['index.json']);
    let dirty = false;
    for (const raw of saved) {
      if (
        !raw ||
        typeof raw.id !== 'string' ||
        !/^[a-f0-9]{24}$/.test(raw.id) ||
        !UUID.test(raw.roomId || '') ||
        typeof raw.ext !== 'string' ||
        !Object.hasOwn(TYPES, raw.ext) ||
        !Number.isSafeInteger(raw.sizeBytes) ||
        raw.sizeBytes <= 0 ||
        !Number.isFinite(raw.duration) ||
        raw.duration <= 0 ||
        !Number.isFinite(raw.expiresAt)
      ) {
        dirty = true;
        continue;
      }
      const file = path.join(this.directory, raw.id + raw.ext);
      const candidate = { ...raw, serverId: roomUploadServer(raw.roomId), mediaId: raw.id };
      if (raw.expiresAt <= now && !this.isInUse(candidate)) {
        try {
          fs.unlinkSync(file);
        } catch {}
        dirty = true;
        continue;
      }
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        dirty = true;
        continue;
      }
      if (!stat.isFile() || stat.size !== raw.sizeBytes) {
        try {
          fs.unlinkSync(file);
        } catch {}
        dirty = true;
        continue;
      }
      if (raw.expiresAt <= now) candidate.expiredPendingDelete = true;
      this.entries.set(raw.id, candidate);
      keepFiles.add(raw.id + raw.ext);
    }
    // Remove orphaned .part files and unreferenced files from previous runs.
    try {
      for (const name of fs.readdirSync(this.directory)) {
        if (keepFiles.has(name)) continue;
        try {
          fs.unlinkSync(path.join(this.directory, name));
        } catch {}
      }
    } catch {}
    if (dirty) this.saveIndexSync();
  }

  saveIndexSync() {
    if (!this.directory) return;
    fs.mkdirSync(this.directory, { recursive: true });
    const payload = JSON.stringify({ schema: 1, entries: [...this.entries.values()] }, null, 2) + '\n';
    const tmp = this.indexPath + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.indexPath);
  }

  usedBytes() {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.sizeBytes;
    for (const upload of this.inProgress.values()) total += upload.declaredSize;
    return total;
  }

  publicItem(entry) {
    return {
      id: entry.id,
      roomId: entry.roomId,
      serverId: roomUploadServer(entry.roomId),
      mediaId: entry.id,
      title: entry.title,
      fileName: entry.fileName,
      sizeBytes: entry.sizeBytes,
      duration: entry.duration,
      width: entry.width || undefined,
      height: entry.height || undefined,
      videoCodec: entry.videoCodec || undefined,
      audioCodec: entry.audioCodec || undefined,
      uploadedAt: entry.uploadedAt,
      expiresAt: entry.expiresAt,
      uploadedByName: entry.uploadedByName || undefined,
      playing: !!this.isPlaying(entry),
      queued: !!this.isQueued(entry),
    };
  }

  limits() {
    return {
      enabled: this.enabled,
      maxFileBytes: this.maxFileBytes,
      maxTotalBytes: this.maxTotalBytes,
      usedBytes: this.usedBytes(),
      chunkBytes: this.chunkBytes,
      expireHours: this.expireHours,
    };
  }

  /** @param {string} roomId @param {string} id @param {{allowInUseExpired?: boolean, allowPlayingExpired?: boolean}} [options] */
  readyEntry(roomId, id, { allowInUseExpired = false, allowPlayingExpired = false } = {}) {
    if (!this.enabled) return undefined;
    const entry = this.entries.get(id);
    if (!entry || entry.roomId !== roomId) return undefined;
    const allowExpired = allowInUseExpired || allowPlayingExpired;
    if ((entry.expiresAt <= this.now() || entry.expiredPendingDelete) && !(allowExpired && this.isInUse(entry)))
      return undefined;
    return entry;
  }

  providerForRoom(roomId) {
    let cached = this.providers.get(roomId);
    if (!cached) {
      const scope = new RoomUploadScope(this, roomId);
      cached = {
        kind: 'room-upload',
        root: scope,
        identity: async () => scope.serverId,
        scopeFor: async () => scope,
      };
      this.providers.set(roomId, cached);
    }
    return cached;
  }

  list(roomId) {
    void this.sweep(true);
    const now = this.now();
    const items = [];
    for (const entry of this.entries.values()) {
      if (entry.roomId !== roomId) continue;
      if (entry.expiresAt <= now || entry.expiredPendingDelete) continue;
      items.push(this.publicItem(entry));
    }
    items.sort((a, b) => b.uploadedAt - a.uploadedAt);
    return { uploads: items, limits: this.limits() };
  }

  async probe(file) {
    return probeUploadedVideo(this.pipeline, file);
  }

  /** @param {string} roomId @param {any} actor @param {{fileName?: string, sizeBytes?: number, title?: string}} [options] */
  async start(roomId, actor, { fileName, sizeBytes, title } = {}) {
    if (!this.enabled) throw failure('Room file uploads are disabled on this server.', 404);
    if (this.closed) throw failure('Server is shutting down.', 503);
    if (!this.pipeline?.av1?.ffprobe)
      throw failure('FFprobe is required to verify uploaded videos; set tools.ffprobe or add it to PATH.', 503);
    this.sweep(true);
    const parsed = sanitizeFileName(fileName);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw failure('File size must be a positive number of bytes.', 400);
    }
    if (sizeBytes > this.maxFileBytes) {
      const limitMiB = Math.round(this.maxFileBytes / (1024 * 1024));
      throw failure(`File exceeds the ${limitMiB} MB maximum upload size.`, 413);
    }
    let activeForRoom = 0;
    for (const active of this.inProgress.values()) {
      if (active.roomId === roomId) activeForRoom++;
    }
    if (activeForRoom >= MAX_PARTIALS_PER_ROOM) {
      throw failure('Too many uploads are already in progress in this room.', 429);
    }
    if (this.usedBytes() + sizeBytes > this.maxTotalBytes) {
      const limitMiB = Math.round(this.maxTotalBytes / (1024 * 1024));
      throw failure(
        `Server upload storage quota (${limitMiB} MB) is full. Remove an older room upload or wait for expiry.`,
        507,
      );
    }
    const cleanTitle = cleanUploadTitle(title, parsed.fileName, parsed.ext);

    fs.mkdirSync(this.directory, { recursive: true });
    const id = randomBytes(12).toString('hex');
    const partFile = this.partPath(id);
    const handle = await fsp.open(partFile, 'wx');
    const now = this.now();
    const upload = {
      id,
      roomId,
      userId: actor.userId,
      userName: actor.name,
      fileName: parsed.fileName,
      ext: parsed.ext,
      title: cleanTitle,
      declaredSize: sizeBytes,
      receivedBytes: 0,
      partFile,
      handle,
      createdAt: now,
      lastActivityAt: now,
      completing: false,
      canceled: false,
      activeWrite: null,
      abortPromise: null,
      chain: Promise.resolve(),
    };
    this.inProgress.set(id, upload);
    return {
      uploadId: id,
      chunkBytes: this.chunkBytes,
      sizeBytes,
      title: cleanTitle,
      maxFileBytes: this.maxFileBytes,
    };
  }

  /** @param {string} roomId @param {string} uploadId @param {any} actor @param {number} offset @param {import('node:http').IncomingMessage | Buffer} streamOrBuffer */
  writeChunk(roomId, uploadId, actor, offset, streamOrBuffer) {
    if (!this.enabled) return Promise.reject(failure('Room file uploads are disabled on this server.', 404));
    const upload = this.inProgress.get(uploadId);
    if (!upload || upload.roomId !== roomId) return Promise.reject(failure('Upload session not found.', 404));
    if (upload.userId !== actor.userId)
      return Promise.reject(failure('Only the uploader can continue this upload.', 403));
    return writeUploadChunk({
      inProgress: this.inProgress,
      upload,
      offset,
      streamOrBuffer,
      chunkBytes: this.chunkBytes,
      now: this.now,
      abort: item => this.abortPartial(item),
    });
  }

  async complete(roomId, uploadId, actor) {
    if (!this.enabled) throw failure('Room file uploads are disabled on this server.', 404);
    const upload = this.inProgress.get(uploadId);
    if (!upload || upload.roomId !== roomId) throw failure('Upload session not found.', 404);
    if (upload.userId !== actor.userId) throw failure('Only the uploader can finalize this upload.', 403);
    if (upload.canceled) throw failure('Upload was cancelled.', 409);
    if (upload.completing) throw failure('Upload is already verifying.', 409);
    upload.completing = true;

    await upload.chain;
    if (upload.canceled || this.inProgress.get(uploadId) !== upload) {
      throw failure('Upload was cancelled.', 409);
    }
    if (upload.receivedBytes !== upload.declaredSize) {
      await this.abortPartial(upload);
      throw failure('Upload is incomplete; retry from the beginning.', 400);
    }

    try {
      await upload.handle.close();
      upload.handle = null;
      const stat = await fsp.stat(upload.partFile);
      if (!stat.isFile() || stat.size !== upload.declaredSize || stat.size > this.maxFileBytes) {
        throw failure('Uploaded file size verification failed.', 400);
      }
      const info = await this.probe(upload.partFile);
      if (upload.canceled || this.inProgress.get(uploadId) !== upload || this.closed) {
        throw failure('Upload was cancelled.', 409);
      }
      const now = this.now();
      const audio = info.streams.find(stream => stream.codec_type === 'audio');
      const entry = {
        id: upload.id,
        roomId: upload.roomId,
        serverId: roomUploadServer(upload.roomId),
        mediaId: upload.id,
        title: upload.title,
        fileName: upload.fileName,
        ext: upload.ext,
        sizeBytes: stat.size,
        uploadedAt: now,
        expiresAt: now + this.expireMs,
        duration: info.duration,
        width: Number(info.video.width) || undefined,
        height: Number(info.video.height) || undefined,
        videoCodec: info.video.codec_name || undefined,
        audioCodec: audio?.codec_name || undefined,
        uploadedBy: upload.userId,
        uploadedByName: upload.userName,
      };
      const dest = this.finalPath(entry);
      await renameWithRetry(upload.partFile, dest);
      this.inProgress.delete(uploadId);
      this.entries.set(entry.id, entry);
      this.saveIndexSync();
      this.logger?.info?.(
        'Uploads',
        `Verified room upload ${entry.id} for room=${entry.roomId} (${entry.sizeBytes} bytes, ${entry.duration.toFixed(1)}s)`,
      );
      return { item: this.publicItem(entry), limits: this.limits() };
    } catch (error) {
      await this.abortPartial(upload);
      throw error;
    }
  }

  async abortPartial(upload) {
    return abortUploadPartial(this.inProgress, upload);
  }

  /** @param {any} entry @param {{force?: boolean}} [options] */
  async deleteEntry(entry, { force = false } = {}) {
    if (!entry) return false;
    if (!force && this.isInUse(entry)) {
      entry.expiredPendingDelete = true;
      return false;
    }
    this.entries.delete(entry.id);
    await fsp.rm(this.finalPath(entry), { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    try {
      this.saveIndexSync();
    } catch {}
    return true;
  }

  async cancelOrRemove(roomId, uploadId) {
    const partial = this.inProgress.get(uploadId);
    if (partial) {
      if (partial.roomId !== roomId) throw failure('Upload not found in this room.', 404);
      await this.abortPartial(partial);
      return { canceled: true, removed: false, limits: this.limits() };
    }
    const entry = this.entries.get(uploadId);
    if (!entry || entry.roomId !== roomId) throw failure('Upload not found in this room.', 404);
    if (this.isPlaying(entry)) throw failure('Stop playing this file before removing it.', 409);
    if (this.isQueued(entry)) throw failure('Remove this file from the queue before deleting it.', 409);
    await this.deleteEntry(entry);
    return { canceled: false, removed: true, limits: this.limits() };
  }

  onRoomClosed(roomId) {
    const tasks = [];
    for (const upload of [...this.inProgress.values()]) {
      if (upload.roomId === roomId) tasks.push(this.abortPartial(upload));
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.roomId === roomId) tasks.push(this.deleteEntry(entry, { force: true }));
    }
    return Promise.allSettled(tasks);
  }

  sweep(force = false) {
    const now = this.now();
    const interval = Math.min(10000, Math.max(200, Math.floor(this.idlePartialMs / 4)));
    if (!force && now - this.lastSweepAt < interval) return Promise.resolve();
    this.lastSweepAt = now;
    const tasks = [];
    for (const upload of [...this.inProgress.values()]) {
      if (!upload.completing && now - upload.lastActivityAt > this.idlePartialMs) {
        this.logger?.info?.('Uploads', `Cleaning up abandoned partial upload ${upload.id} in room=${upload.roomId}`);
        tasks.push(this.abortPartial(upload));
      }
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.expiresAt <= now || entry.expiredPendingDelete) {
        tasks.push(this.deleteEntry(entry));
      }
    }
    return Promise.allSettled(tasks);
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.inProgress.values()].map(upload => this.abortPartial(upload)));
  }
}

module.exports = {
  RoomUploads,
  ROOM_UPLOAD_PREFIX,
  CHUNK_BYTES,
  TYPES,
  roomUploadServer,
  roomUploadRoomId,
};
