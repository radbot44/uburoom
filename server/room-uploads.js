// @ts-check
'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { UUID } = require('./core');
const { fileStream } = require('./file-stream');
const { PlaybackError } = require('./errors');
const { classifyHdr } = require('./media-tools');
const { localFileRevision } = require('./media-provider');
const Tracks = require('./media-tracks');
const { prepareStream } = require('./media-delivery');
const { runOperation } = require('./operation');
const { GrowingFile } = require('./growing-file');
const { readIndex } = require('./index-reader');
const {
  uploadContainer,
  uploadIndexLayout,
  uploadFingerprint,
  isUploadFingerprint,
} = require('../shared/upload-index.mjs');
const { IngestTracker, observeIndex } = require('./ingest');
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
const SAFE_SUBTITLE_FILE = /^[a-f0-9]{24}\.[a-z0-9_-]{1,24}\.vtt$/;
const SAFE_SUBTITLE_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Files that may play while they are still arriving: fast-start MP4 only, read through its index.
const UNWRITTEN = Symbol('unwritten upload range');

function uploadResponse(size, type, options, stream) {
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
  const body = options.method === 'HEAD' || !size ? null : stream(start, end);
  return new Response(body, { status: range ? 206 : 200, headers });
}

function arrivingResponse(growing, type, options) {
  return uploadResponse(growing.size, type, options, (start, end) =>
    growing.stream({ start, end, signal: options.signal, onWaitChange: options.onWaitChange }),
  );
}

/** The fingerprint of a stored file (shared/upload-index.mjs). @param {string} file @param {number} size */
async function fingerprintFile(file, size) {
  const handle = await fsp.open(file, 'r');
  try {
    return await uploadFingerprint(
      size,
      async (start, end) => {
        const buffer = Buffer.alloc(end - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        return buffer.subarray(0, bytesRead);
      },
      async bytes => createHash('sha256').update(bytes).digest('hex'),
    );
  } finally {
    await handle.close();
  }
}

function subtitleBytes(entry) {
  let total = 0;
  for (const sub of entry?.subtitles || []) {
    if (SAFE_SUBTITLE_FILE.test(String(sub?.file || '')) && Number.isSafeInteger(sub?.sizeBytes) && sub.sizeBytes > 0)
      total += sub.sizeBytes;
  }
  return total;
}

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
   * @param {{serverId?: string, kind?: string, subtitle?: string, unavailable?: string}} [options]
   */
  constructor(
    store,
    roomId,
    {
      serverId = roomUploadServer(roomId),
      kind = 'room-upload',
      subtitle = 'Room upload',
      unavailable = 'This uploaded file is no longer available in this room.',
    } = {},
  ) {
    this.store = store;
    this.roomId = roomId;
    this.serverId = serverId;
    this.mediaKind = kind;
    this.subtitle = subtitle;
    this.unavailable = unavailable;
    this.pipeline = store.pipeline;
  }
  get kind() {
    return this.mediaKind;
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
    const entry = this.configured && this.store.readyEntry(this.roomId, id, options);
    if (!entry) throw failure(this.unavailable, 404);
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
      subtitle: this.subtitle,
      duration: entry.duration,
      available: true,
      hasPoster: this.store.hasPictures(entry),
      hasLandscape: this.store.hasPictures(entry),
      hasBackdrop: this.store.hasPictures(entry),
      hasLogo: false,
      summary: '',
    };
  }
  /** A finished upload's picture, from a frame early in the video. @param {string} id @param {string} [kind] */
  async artwork(id, kind = 'poster') {
    return this.store.picture(this.entry(id, { allowInUseExpired: true }), kind);
  }
  /** A finished entry, or an upload still arriving that can already play. */
  playable(id, options) {
    const entry = this.configured && this.store.playableEntry(this.roomId, id, options);
    if (!entry) throw failure(this.unavailable, 404);
    return entry;
  }
  async playableItem(id) {
    return this.item(this.playable(id));
  }
  async details(id) {
    return this.item(this.playable(id, { allowInUseExpired: true }));
  }
  async availability(ids) {
    const result = new Map();
    for (const id of ids || []) result.set(String(id), await this.allows(String(id)));
    return result;
  }
  async allows(id) {
    return this.configured && !!this.store.playableEntry(this.roomId, id, { allowInUseExpired: true });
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
    if (parts[0] === 'live' && parts.length === 5 && parts[1] === this.roomId) {
      const liveSession = this.configured && this.store.liveSession?.(this.roomId, parts[2], parts[3]);
      if (!liveSession) throw failure(this.unavailable, 404);
      return { liveSession, name: parts[4] };
    }
    if (parts[0] === 'sub' && parts.length === 4 && parts[1] === this.roomId) {
      const entry = this.configured && this.store.readyEntry(this.roomId, parts[2], { allowInUseExpired: true });
      const sub = entry?.subtitles?.find(s => s?.id === parts[3]);
      if (!entry || !sub || !SAFE_SUBTITLE_FILE.test(String(sub.file || ''))) throw failure(this.unavailable, 404);
      return {
        file: path.join(this.store.directory, sub.file),
        type: 'text/vtt; charset=utf-8',
        size: sub.sizeBytes,
        entry,
      };
    }
    if (parts[0] !== 'file' || parts.length !== 3 || parts[1] !== this.roomId) throw failure(this.unavailable, 404);
    const entry = this.configured && this.store.playableEntry(this.roomId, parts[2], { allowInUseExpired: true });
    if (!entry) throw failure(this.unavailable, 404);
    if (entry.live)
      return {
        file: entry.live.growing.path,
        growing: entry.live.growing,
        type: TYPES[entry.ext] || 'application/octet-stream',
        size: entry.sizeBytes,
        entry,
      };
    return {
      file: this.store.finalPath(entry),
      type: TYPES[entry.ext] || 'application/octet-stream',
      size: entry.sizeBytes,
      entry,
    };
  }
  /** The file on disk for local readers; none while it is still arriving, so they read through request(). */
  async filePath(media) {
    if (media?.liveSession) return undefined;
    const located = await this.locate(media.sourceStart);
    if (located.growing) return located.growing.live ? undefined : located.growing.path;
    return located.file;
  }
  async request(resource, options = {}) {
    const located = await this.locate(resource);
    if (located.liveSession) return located.liveSession.response(located.name, options);
    const { file, type, size, entry, growing } = located;
    if (growing) {
      // The verified entry can replace the arriving one between locate() and this turn.
      const current = this.store.playableEntry(entry.roomId, entry.id, { allowInUseExpired: true });
      if (!current || (options.rejectRetired && current.deleting)) throw failure(this.unavailable, 404);
      return arrivingResponse(growing, type, options);
    }
    let stat;
    try {
      stat = await fsp.lstat(file);
    } catch {
      throw failure(this.unavailable, 404);
    }
    if (!stat.isFile() || stat.size !== size) throw failure(this.unavailable, 404);
    if (
      (options.rejectRetired && entry.deleting) ||
      this.store.playableEntry(entry.roomId, entry.id, { allowInUseExpired: true }) !== entry
    )
      throw failure(this.unavailable, 404);
    return uploadResponse(size, type, options, (start, end) => {
      entry.openReaders = (entry.openReaders || 0) + 1;
      return fileStream(file, {
        start,
        end,
        signal: options.signal,
        onClose: () => {
          entry.openReaders--;
        },
      });
    });
  }
  prepare(id, quality, compatible = false, source, fallback, choices = {}) {
    return prepareStream(this, id, quality, compatible, source, fallback, choices);
  }
  // Only a current, authorized source for this exact immutable upload can
  // use preparation that predates playback. Never follow a promotion or a
  // growing session to a different scope.
  preparedAssSource(media) {
    if (this.store.closed || media.provider !== this || media.ingest) return;
    const entry = this.store.readyEntry(this.roomId, media.id);
    if (!entry || entry.roomId !== this.roomId) return;
    const prepared = this.store.preparedCaptions.get(entry);
    if (prepared && prepared !== media && prepared.provider.serverId === this.serverId) return prepared;
  }
  async source(id, _previous, choices = {}) {
    const entry = this.configured && this.store.playableEntry(this.roomId, id, { allowInUseExpired: true });
    if (!entry || entry.deleting) throw new PlaybackError(this.unavailable);
    let info, originalVersion, copyRevision;
    if (entry.live) info = entry.live.info;
    else {
      const file = this.store.finalPath(entry);
      let stat;
      try {
        stat = await fsp.lstat(file);
      } catch {
        throw new PlaybackError(this.unavailable);
      }
      if (!stat.isFile() || stat.size !== entry.sizeBytes) throw new PlaybackError(this.unavailable);
      originalVersion = JSON.stringify([id, stat.size, stat.mtimeMs]);
      info = await this.store.probe(file);
      if (info.knownStartTime && info.startTime === 0 && Number(info.video.start_time) === 0)
        copyRevision = { local: localFileRevision(stat) };
    }
    if (this.store.playableEntry(this.roomId, id, { allowInUseExpired: true }) !== entry)
      throw new PlaybackError(this.unavailable);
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
    for (const sub of entry.subtitles || []) {
      if (!SAFE_SUBTITLE_FILE.test(String(sub?.file || '')) || !SAFE_SUBTITLE_ID.test(String(sub?.id || ''))) continue;
      if (!Number.isSafeInteger(sub.sizeBytes) || sub.sizeBytes <= 0) continue;
      sources.push({
        kind: 'subtitles',
        id: sub.id,
        codec: 'webvtt',
        language: sub.language || 'und',
        title: sub.title || '',
        label: sub.title || (sub.language ? String(sub.language).toUpperCase() : 'Subtitles'),
        resources: {
          data: `${ORIGIN}/sub/${this.roomId}/${entry.id}/${sub.id}`,
          text: `${ORIGIN}/sub/${this.roomId}/${entry.id}/${sub.id}`,
        },
      });
    }
    const media = {
      title: entry.title,
      subtitle: entry.displayDomain || this.subtitle,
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
      fileSize: entry.sizeBytes,
      originalVersion,
      copyRevision,
      chapters: info.chapters,
      markers: [],
    };
    media.tracks = Tracks.catalog(sources, {
      browserSubtitles: choices.browserSubtitles,
      extractSubtitles: !!this.pipeline.av1.ffmpeg,
    });
    media.selection = Tracks.select(media.tracks, choices);
    media.sourceStart = `${ORIGIN}/file/${this.roomId}/${entry.id}`;
    // An upload's id names immutable content, so the key holds across the file finishing arriving.
    media.sourceKey = JSON.stringify([this.serverId, entry.id]);
    if (entry.live?.session) {
      const session = entry.live.session;
      const liveBase = `${ORIGIN}/live/${this.roomId}/${entry.id}/${session.id}/`;
      if (session.videoName) media.sourceStart = liveBase + session.videoName;
      if (session.audioName) media.audioSourceStart = liveBase + session.audioName;
      if (session.manifestName) media.originalManifest = liveBase + session.manifestName;
      media.sourceKey = JSON.stringify([this.serverId, entry.id, session.id]);
      if (session.ingest) media.ingest = session.ingest;
      session.acquireUser();
      media.liveSession = session;
    } else if (entry.live?.ingest?.live) {
      media.ingest = entry.live.ingest;
      media.keyframes = entry.live.keyframes;
    }
    media.captionVersion = randomUUID();
    media.subtitleAbort = new AbortController();
    return { media, detail: {} };
  }
  stop(media) {
    return runOperation(undefined, async () => {
      try {
        await this.pipeline.release(media);
      } finally {
        if (media?.liveSession && !media._liveSessionReleased) {
          media._liveSessionReleased = true;
          media.liveSession.releaseUser();
        }
      }
    });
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
   *   persistence?: {load: () => any[], publish: (entry: any) => void, retire: (entry: any) => Promise<boolean>, bytes: () => number},
   *   expiryFor?: (roomId: string, now: number) => number,
   *   serverFor?: (roomId: string) => string,
   *   identitiesFor?: (entry: any) => {serverId: string, mediaId: string}[],
   *   sharedScope?: string,
   *   art?: InstanceType<typeof import('./local-art').LocalArt>,
   *   withdraw?: (identities: {serverId: string, mediaId: string}[], options: {reason: string, actor?: any, title?: string}) => Promise<boolean>,
   *   extraReservedBytes?: () => number,
   *   extraPlayableEntry?: (roomId: string, id: string, options?: any) => any,
   *   liveSession?: (roomId: string, id: string, sessionId: string) => any,
   * }} options
   */
  constructor({
    config = {},
    pipeline,
    logger,
    isPlaying = () => false,
    isQueued = () => false,
    now = () => Date.now(),
    persistence,
    expiryFor,
    serverFor = roomUploadServer,
    identitiesFor,
    withdraw,
    sharedScope,
    art,
    extraReservedBytes,
    extraPlayableEntry,
    liveSession,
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
    this.persistence = persistence;
    this.expiryFor = expiryFor || ((_roomId, at) => at + this.expireMs);
    this.serverFor = serverFor;
    this.identitiesFor = identitiesFor || (entry => [{ serverId: this.serverFor(entry.roomId), mediaId: entry.id }]);
    this.withdraw = withdraw;
    /** The scope every room also sees (a managed source's saved library), checked for repeats too. */
    this.sharedScope = sharedScope;
    /** Pictures of finished uploads, made from early frames (server/local-art.js). */
    this.art = art;
    /** Uploads whose picture could not be made, not tried again until the server restarts. */
    this.unpictured = new Set();
    this.extraReservedBytes = extraReservedBytes;
    this.extraPlayableEntry = extraPlayableEntry;
    this.liveSession = liveSession;
    /** @type {Map<string, any>} Completed, verified entries keyed by id */
    this.entries = new Map();
    /** @type {Map<string, any>} Active partial uploads keyed by id */
    this.inProgress = new Map();
    /** @type {Map<string, any>} Cached room-scoped MediaProvider wrappers keyed by roomId */
    this.providers = new Map();
    /** Only completed entries. Never persist temporary capabilities or subtitle data. @type {WeakMap<object, any>} */
    this.preparedCaptions = new WeakMap();
    this.lastSweepAt = 0;
    this.closed = false;
    if (persistence) {
      for (const entry of persistence.load()) this.entries.set(entry.id, entry);
    } else if (this.enabled && this.directory) this.loadPersisted();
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
    let saved;
    if (fs.existsSync(this.indexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
        if (Array.isArray(parsed?.entries)) saved = parsed.entries;
      } catch {
        this.logger?.warn?.('Uploads', 'Could not parse persisted room-uploads index, skipping cleanup');
      }
    }
    const now = this.now();
    if (!saved) return;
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
      let stat;
      try {
        stat = fs.lstatSync(file);
        if (!stat.isFile()) {
          dirty = true;
          continue;
        }
      } catch {
        dirty = true;
        continue;
      }
      if (raw.expiresAt <= now && !this.isInUse(candidate)) {
        try {
          fs.unlinkSync(file);
        } catch {}
        dirty = true;
        continue;
      }
      if (stat.size !== raw.sizeBytes) {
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
      for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
        const name = entry.name;
        if (!entry.isFile() || keepFiles.has(name) || !/^[a-f0-9]{24}\.[a-z0-9]+$/.test(name)) continue;
        if (!name.endsWith('.part') && !Object.hasOwn(TYPES, path.extname(name))) continue;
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
    let total = (this.persistence?.bytes() || 0) + (this.extraReservedBytes?.() || 0);
    for (const entry of this.entries.values()) {
      if (!entry.deleting) total += entry.sizeBytes + subtitleBytes(entry);
    }
    for (const upload of this.inProgress.values()) total += upload.declaredSize;
    return total;
  }

  /** What the picture cache knows a finished upload as. */
  pictureSubject(entry) {
    return { token: entry.id, path: this.finalPath(entry), art: {}, title: entry.title };
  }

  /** An upload's file never changes, so its size and upload time name its version. */
  pictureVersion(entry) {
    return { size: entry.sizeBytes, mtimeMs: entry.uploadedAt };
  }

  hasPictures(entry) {
    return Boolean(this.art?.available && !this.unpictured.has(entry.id));
  }

  /** @param {any} entry @param {string} kind */
  picture(entry, kind) {
    if (!this.hasPictures(entry)) throw failure('Artwork unavailable', 404);
    return this.art.picture(this.pictureSubject(entry), kind, async () => ({
      stat: this.pictureVersion(entry),
      info: await this.probe(this.finalPath(entry)),
    }));
  }

  publicItem(entry) {
    return {
      id: entry.id,
      roomId: entry.roomId,
      serverId: this.serverFor(entry.roomId),
      mediaId: entry.id,
      title: entry.title,
      fileName: entry.fileName,
      originType: entry.originType || 'file',
      ...(entry.displayDomain ? { displayDomain: entry.displayDomain } : {}),
      sizeBytes: entry.sizeBytes + subtitleBytes(entry),
      duration: entry.duration,
      width: entry.width || undefined,
      height: entry.height || undefined,
      videoCodec: entry.videoCodec || undefined,
      audioCodec: entry.audioCodec || undefined,
      uploadedAt: entry.uploadedAt,
      expiresAt: entry.expiresAt,
      uploadedByName: entry.uploadedByName || undefined,
      hasPoster: this.hasPictures(entry),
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
    if (!entry || (entry.roomId !== roomId && entry.promotedFrom !== roomId)) return undefined;
    const allowExpired = allowInUseExpired || allowPlayingExpired;
    if (entry.deleting) return allowExpired && this.isPlaying(entry) ? entry : undefined;
    if ((entry.expiresAt <= this.now() || entry.expiredPendingDelete) && !(allowExpired && this.isInUse(entry)))
      return undefined;
    return entry;
  }

  /**
   * readyEntry(), or an upload in `roomId` still arriving whose start can already play. Only
   * playback lookups use this: listings, Saved promotion, deletion and Downloads stay on readyEntry().
   * @param {string} roomId @param {string} id @param {{allowInUseExpired?: boolean, allowPlayingExpired?: boolean}} [options]
   */
  playableEntry(roomId, id, options) {
    const ready = this.readyEntry(roomId, id, options);
    if (ready || !this.enabled) return ready;
    const upload = this.inProgress.get(id);
    if (upload?.roomId === roomId && upload.playable && !upload.canceled) return upload.liveEntry;
    return this.extraPlayableEntry?.(roomId, id, options);
  }

  /**
   * An index can live at either end. Read only covered ranges, then verify the stream through
   * the same byte bridge playback uses so FFprobe can seek without reading holes as zeros.
   */
  considerArrival(upload) {
    const arrival = upload.arrival;
    if (!arrival || arrival.running || upload.canceled || upload.completing) return;
    if (arrival.state === 'tracking') return this.checkArrival(upload);
    if (arrival.state === 'off') return;
    const { growing } = upload;
    if (growing.contiguousBytes < Math.min(256 * 1024, growing.size)) return;
    if (arrival.need && growing.coveredEnd(arrival.need.start) < arrival.need.end) return;
    const written = growing.writtenBytes;
    arrival.running = this.advanceArrival(upload).finally(() => {
      arrival.running = undefined;
      if (written !== growing.writtenBytes) this.considerArrival(upload);
    });
  }

  async advanceArrival(upload) {
    const { arrival, growing } = upload;
    try {
      const handle = await growing.open();
      let observed;
      try {
        const read = async (start, end) => {
          if (growing.coveredEnd(start) < end) {
            arrival.need = { start, end };
            throw UNWRITTEN;
          }
          const bytes = Buffer.allocUnsafe(end - start);
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
          if (bytesRead !== bytes.length) throw new Error('Could not read the uploaded index');
          return bytes;
        };
        const layout = await uploadIndexLayout(arrival.container, growing.size, read);
        if (!layout) {
          arrival.state = 'off';
          return;
        }
        const movie = layout.index;
        const parse = (buffers, metadata) =>
          observeIndex(growing, this.now, () => readIndex(buffers, metadata, arrival.abort.signal));
        if (!('info' in layout)) {
          observed = await parse([await read(movie.start, movie.end)], {
            start: movie.body - movie.start,
            end: movie.end - movie.start,
            headerEnd: layout.tail ? 0 : movie.end,
            size: growing.size,
          });
        } else {
          const { info, tracks } = layout;
          if (info.end - info.body + tracks.end - tracks.body > 4 * 1024 * 1024)
            throw new Error('Matroska headers are too large for early playback');
          observed = await parse(
            [await read(info.body, info.end), await read(tracks.body, tracks.end), await read(movie.body, movie.end)],
            layout,
          );
        }
      } finally {
        await handle.close();
      }
      if (upload.canceled || upload.completing) return;
      // The uploader's browser has the whole file and sends whatever the chunk replies ask for.
      const { index, rate } = observed;
      upload.ingest = new IngestTracker({ file: growing, index, rate, now: this.now, steerable: true });
      arrival.state = 'probing';
      const av1 = this.pipeline.av1;
      const signal = AbortSignal.any([arrival.abort.signal, AbortSignal.timeout(30000)]);
      const provider = { request: (_, options) => arrivingResponse(growing, TYPES[upload.ext], options) };
      upload.info = await av1.input({ provider, start: '' }, signal, url =>
        probeUploadedVideo(this.pipeline, url, { early: true, signal }),
      );
      if (upload.canceled || upload.completing) return;
      if (Math.abs(index.duration - upload.info.duration) > 0.5)
        throw new Error('Container index duration disagrees with verification');
      const matroska = arrival.container === 'mkv';
      // Cues give PTS, so they can supply exact copy boundaries only without frame reordering.
      if (!matroska || Number(upload.info.video.has_b_frames) === 0) {
        const origin = upload.info.startTime;
        upload.keyframes = index.keyframes.map(({ pts, dts }) => ({ pts: pts - origin, dts: dts ?? pts }));
      }
      arrival.state = 'tracking';
      this.checkArrival(upload);
    } catch (error) {
      if (error === UNWRITTEN || upload.canceled || upload.completing) return;
      upload.ingest?.close();
      upload.ingest = undefined;
      arrival.state = 'off';
      this.logger?.info?.('Uploads', `Upload ${upload.id} will play once complete: ${error?.message || error}`);
    }
  }

  checkArrival(upload) {
    if (upload.playable || upload.canceled || upload.completing || !upload.ingest) return;
    // Bytes arrive in small pieces; the readiness check walks the index, so twice a second is enough.
    const now = this.now();
    if (now - (upload.arrivalCheckedAt ?? -Infinity) < 500) return;
    upload.arrivalCheckedAt = now;
    if (!upload.ingest.canPlayFrom(0)) return;
    upload.playable = true;
    upload.liveEntry = {
      id: upload.id,
      roomId: upload.roomId,
      serverId: this.serverFor(upload.roomId),
      mediaId: upload.id,
      title: upload.title,
      fileName: upload.fileName,
      ext: upload.ext,
      sizeBytes: upload.declaredSize,
      duration: upload.info.duration,
      uploadedAt: upload.createdAt,
      expiresAt: Infinity,
      uploadedBy: upload.userId,
      uploadedByName: upload.userName,
      live: upload,
    };
    this.logger?.info?.('Uploads', `Upload ${upload.id} can play while it arrives`);
    const item = this.publicItem(upload.liveEntry);
    void upload
      .publishQueue?.('arriving', { item: { ...item, serverId: upload.queueServerId || item.serverId } })
      ?.catch(() => {});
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

  /** A room's uploads, newest first: those still arriving (with how far) and the finished ones. */
  list(roomId) {
    void this.sweep(true);
    const now = this.now();
    const items = [];
    for (const upload of this.inProgress.values()) {
      if (upload.roomId !== roomId || upload.canceled) continue;
      items.push({
        id: upload.id,
        roomId,
        serverId: this.serverFor(roomId),
        mediaId: upload.id,
        title: upload.title,
        fileName: upload.fileName,
        state: upload.completing ? 'checking' : upload.playable ? 'arriving' : 'uploading',
        sizeBytes: upload.declaredSize,
        receivedBytes: upload.receivedBytes,
        ...(upload.playable && upload.liveEntry ? { duration: upload.liveEntry.duration } : {}),
        uploadedAt: upload.createdAt,
        uploadedByName: upload.userName || undefined,
        playing: !!(upload.liveEntry && this.isPlaying(upload.liveEntry)),
      });
    }
    for (const entry of this.entries.values()) {
      if (entry.roomId !== roomId) continue;
      if (entry.deleting || entry.expiresAt <= now || entry.expiredPendingDelete) continue;
      items.push({ ...this.publicItem(entry), state: 'ready' });
    }
    items.sort((a, b) => b.uploadedAt - a.uploadedAt);
    return { uploads: items, limits: this.limits() };
  }

  /**
   * The upload a new file would repeat, if any: a finished one, or one still uploading, with
   * the same fingerprint in the same room (or in the saved library every room sees).
   * @param {string} roomId @param {number} sizeBytes @param {string} fingerprint
   * @param {{finishedOnly?: boolean}} [options]
   */
  async duplicateOf(roomId, sizeBytes, fingerprint, { finishedOnly = false } = {}) {
    const missing = [];
    const known = this.knownDuplicate(roomId, sizeBytes, fingerprint, { finishedOnly, missing });
    if (known || !missing.length) return known;
    // A file stored before fingerprints, or fetched from a link, is read once when it could match.
    for (const entry of missing) {
      entry.fingerprint ||= await fingerprintFile(this.finalPath(entry), entry.sizeBytes).catch(() => undefined);
      if (entry.fingerprint === fingerprint) break;
    }
    return this.knownDuplicate(roomId, sizeBytes, fingerprint, { finishedOnly });
  }

  /**
   * Check current reservations and published files without yielding to another uploader.
   * @param {string} roomId @param {number} sizeBytes @param {string} fingerprint
   * @param {{finishedOnly?: boolean, missing?: any[]}} [options]
   */
  knownDuplicate(roomId, sizeBytes, fingerprint, { finishedOnly = false, missing } = {}) {
    const scopes = new Set([roomId, ...(this.sharedScope && roomId !== this.sharedScope ? [this.sharedScope] : [])]);
    if (!finishedOnly) {
      for (const upload of this.inProgress.values()) {
        if (!scopes.has(upload.roomId) || upload.canceled || upload.fingerprint !== fingerprint) continue;
        return {
          state: 'uploading',
          title: upload.title,
          ...(upload.playable && upload.liveEntry ? { item: this.publicItem(upload.liveEntry) } : {}),
        };
      }
    }
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (
        !scopes.has(entry.roomId) ||
        entry.deleting ||
        entry.sizeBytes !== sizeBytes ||
        entry.expiresAt <= now ||
        entry.expiredPendingDelete
      )
        continue;
      if (!entry.fingerprint) missing?.push(entry);
      if (entry.fingerprint === fingerprint)
        return { state: 'ready', scope: entry.roomId === roomId ? 'room' : 'saved', item: this.publicItem(entry) };
    }
  }

  async probe(file) {
    return probeUploadedVideo(this.pipeline, file);
  }

  /** @param {string} roomId @param {any} actor @param {{fileName?: string, sizeBytes?: number, title?: string, fingerprint?: string}} [options] */
  async start(roomId, actor, { fileName, sizeBytes, title, fingerprint } = {}) {
    if (!this.enabled) throw failure('Room file uploads are disabled on this server.', 404);
    if (this.closed) throw failure('Server is shutting down.', 503);
    if (!this.pipeline?.av1?.ffprobe)
      throw failure('FFprobe is required to verify uploaded videos; set tools.ffprobe or add it to PATH.', 503);
    this.sweep(true);
    const parsed = sanitizeFileName(fileName);
    const container = uploadContainer(parsed.ext);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw failure('File size must be a positive number of bytes.', 400);
    }
    if (sizeBytes > this.maxFileBytes) {
      const limitMiB = Math.round(this.maxFileBytes / (1024 * 1024));
      throw failure(`File exceeds the ${limitMiB} MB maximum upload size.`, 413);
    }
    if (fingerprint !== undefined && !isUploadFingerprint(fingerprint))
      throw failure('The file could not be identified.', 400);
    // A concurrent start may have reserved the same file during the lookup.
    const duplicate =
      fingerprint &&
      ((await this.duplicateOf(roomId, sizeBytes, fingerprint)) || this.knownDuplicate(roomId, sizeBytes, fingerprint));
    if (duplicate)
      throw failure(
        duplicate.state === 'uploading'
          ? 'This video is already uploading.'
          : duplicate.scope === 'saved'
            ? 'This video is already saved in Uploads.'
            : 'This video is already in this room.',
        409,
        { duplicate },
      );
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
    const opening = fsp.open(partFile, 'wx');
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
      fingerprint,
      get receivedBytes() {
        return this.growing?.writtenBytes ?? 0;
      },
      partFile: '',
      handle: /** @type {import('node:fs/promises').FileHandle | null} */ (null),
      createdAt: now,
      lastActivityAt: now,
      completing: false,
      canceled: false,
      activeWrite: /** @type {Promise<unknown> | null} */ (null),
      abortPromise: null,
      chain: Promise.resolve(),
      arrival: container && { container, state: 'header', abort: new AbortController() },
    };
    this.inProgress.set(id, upload);
    // Count the reservation immediately. Closing the room can wait for the same
    // operation to finish before it closes and unlinks the staging file.
    upload.activeWrite = opening.then(handle => {
      upload.handle = handle;
      upload.partFile = partFile;
      upload.growing = new GrowingFile({ path: partFile, size: sizeBytes });
      // Chunks can be many megabytes: follow the bytes as they land, not chunk by chunk.
      upload.growing.subscribe(() => this.considerArrival(upload));
    });
    try {
      await upload.activeWrite;
      if (upload.canceled) throw failure('Upload was cancelled.', 409);
    } catch (error) {
      await this.abortPartial(upload);
      throw error;
    } finally {
      upload.activeWrite = null;
    }
    return {
      uploadId: id,
      // The identity rooms will queue and play it under, so the uploader can play its own copy.
      serverId: this.serverFor(roomId),
      mediaId: id,
      chunkBytes: this.chunkBytes,
      sizeBytes,
      title: cleanTitle,
      maxFileBytes: this.maxFileBytes,
      sparse: true,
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
    }).then(result => {
      // An indexed file heading toward playing early also says roughly when it will.
      const readyIn = upload.ingest?.readySeconds(0);
      const roundedReadyIn = Number.isFinite(readyIn) ? Math.ceil(readyIn) : null;
      if (!upload.playable)
        void upload
          .publishQueue?.('uploading', {
            progress: Math.min(100, Math.floor((upload.receivedBytes / upload.declaredSize) * 100)),
            readyIn: roundedReadyIn,
          })
          ?.catch(() => {});
      return {
        ...result,
        next: this.nextChunk(upload),
        playable: Boolean(upload.playable),
        readyIn: roundedReadyIn,
        ...(upload.playable && upload.liveEntry ? { item: this.publicItem(upload.liveEntry) } : {}),
      };
    });
  }

  /**
   * The bytes the uploader sends next, at most one chunk: where a room plays or waits once the
   * index is known, else on in order. Null once every byte is here.
   * @returns {{start: number, end: number} | null}
   */
  nextChunk(upload) {
    if (upload.canceled || !upload.growing) return null;
    const span = upload.ingest?.live ? upload.ingest.nextSpan() : upload.growing.nextGap();
    return span ? { start: span[0], end: Math.min(span[1], span[0] + this.chunkBytes) } : null;
  }

  /** @param {string} roomId @param {string} uploadId @param {any} actor @param {{verifyAuth?: () => Promise<boolean>}} [options] */
  async complete(roomId, uploadId, actor, { verifyAuth } = {}) {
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
    if (upload.growing.contiguousBytes !== upload.declaredSize) {
      await this.abortPartial(upload);
      throw failure('Upload is incomplete; retry from the beginning.', 400);
    }
    // Release the early probe's readers and process lease before full verification.
    upload.arrival?.abort.abort();
    await upload.arrival?.running;

    let movedDest;
    try {
      await upload.handle.close();
      upload.handle = null;
      const stat = await fsp.stat(upload.partFile);
      if (!stat.isFile() || stat.size !== upload.declaredSize || stat.size > this.maxFileBytes) {
        throw failure('Uploaded file size verification failed.', 400);
      }
      // What was stored is the authority, not what the browser said it would send. The same
      // file finished by someone else meanwhile wins.
      const fingerprint = await fingerprintFile(upload.partFile, stat.size);
      const duplicate = await this.duplicateOf(upload.roomId, stat.size, fingerprint, { finishedOnly: true });
      if (duplicate) throw failure('This video was already added while it uploaded.', 409, { duplicate });
      await upload.publishQueue?.('probing');
      const info = await this.probe(upload.partFile);
      if (upload.canceled || this.inProgress.get(uploadId) !== upload || this.closed) {
        throw failure('Upload was cancelled.', 409);
      }
      const now = this.now();
      const audio = info.streams.find(stream => stream.codec_type === 'audio');
      const entry = {
        id: upload.id,
        roomId: upload.roomId,
        serverId: this.serverFor(upload.roomId),
        mediaId: upload.id,
        title: upload.title,
        fileName: upload.fileName,
        ext: upload.ext,
        sizeBytes: stat.size,
        uploadedAt: now,
        expiresAt: this.expiryFor(upload.roomId, now),
        duration: info.duration,
        width: Number(info.video.width) || undefined,
        height: Number(info.video.height) || undefined,
        videoCodec: info.video.codec_name || undefined,
        audioCodec: audio?.codec_name || undefined,
        uploadedBy: upload.userId,
        uploadedByName: upload.userName,
        fingerprint,
      };
      const dest = this.finalPath(entry);
      // Readers of the arriving file keep reading across the rename.
      if (upload.growing) await upload.growing.finalize(dest, renameWithRetry);
      else await renameWithRetry(upload.partFile, dest);
      movedDest = dest;
      const authorized = !verifyAuth || (await verifyAuth());
      if (upload.canceled || this.inProgress.get(uploadId) !== upload || this.closed) {
        throw failure('Upload was cancelled.', 409);
      }
      if (!authorized) throw failure('Room upload access changed while verifying the upload.', 403);
      // The probe, rename and access check may have let a second copy finish first.
      const winner = this.knownDuplicate(roomId, stat.size, fingerprint, { finishedOnly: true });
      if (winner) throw failure('This video was already added while it uploaded.', 409, { duplicate: winner });
      this.entries.set(entry.id, entry);
      if (this.persistence) this.persistence.publish(entry);
      else this.saveIndexSync();
      this.inProgress.delete(uploadId);
      movedDest = undefined;
      this.logger?.info?.(
        'Uploads',
        `Verified room upload ${entry.id} for room=${entry.roomId} (${entry.sizeBytes} bytes, ${entry.duration.toFixed(1)}s)`,
      );
      const item = this.publicItem(entry);
      // Its picture is made now, in the background, so lists show it without waiting on FFmpeg.
      if (this.hasPictures(entry))
        void this.picture(entry, 'poster').catch(() => {
          this.unpictured.add(entry.id);
        });
      try {
        await upload.publishQueue?.('ready', { item: { ...item, serverId: upload.queueServerId || item.serverId } });
      } catch {
        this.logger?.warn?.('Uploads', 'Could not update an upload queue entry after saving the file');
      }
      void this.prepareCaptions(entry, info, verifyAuth).catch(() => {});
      return { item, limits: this.limits() };
    } catch (error) {
      if (movedDest) {
        this.entries.delete(uploadId);
        await fsp.rm(movedDest, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      }
      await this.abortPartial(upload);
      throw error;
    }
  }

  async abortPartial(upload) {
    await abortUploadPartial(this.inProgress, upload);
    try {
      await upload?.publishQueue?.('failed');
    } catch {
      this.logger?.warn?.('Uploads', 'Could not mark a canceled upload in its queue');
    }
  }

  // There is no viewer choice at publication. A unique native ASS track
  // or an unambiguous default is worth preparing, without selecting it.
  async prepareCaptions(entry, info, verifyAuth) {
    const manager = this.pipeline?.subtitleResources;
    if (!manager?.prepareBurn || !info.knownStartTime || this.closed) return;
    const { roomId, id } = entry;
    const live = () => !this.closed && entry.roomId === roomId && this.readyEntry(roomId, id) === entry;
    if (!live()) return;
    const tracks = info.streams.filter(s => s.codec_type === 'subtitle' && s.codec_name === 'ass');
    const choices = tracks.length === 1 ? tracks : tracks.filter(s => s.disposition?.default === 1);
    if (choices.length !== 1 || !Number.isSafeInteger(choices[0].index)) return;
    const index = choices[0].index;
    const burn = { id: 's' + index, index, delivery: 'burn', codec: 'ass', available: true };
    const provider = new RoomUploadScope(this, roomId, { serverId: entry.serverId });
    const start = `${ORIGIN}/file/${roomId}/${id}`;
    const media = {
      id,
      provider,
      principal: provider.principal,
      start,
      sourceStart: start,
      sourceKey: JSON.stringify([provider.serverId, id]),
      fileSize: entry.sizeBytes,
      burn,
      selection: { subtitle: burn },
      tracks: { subtitles: [burn] },
      lifecycleAbort: new AbortController(),
      subtitleAbort: new AbortController(),
    };
    const facts = { streams: info.streams, format: { start_time: info.startTime, duration: info.duration } };
    const authorized = async () => live() && (!verifyAuth || (await verifyAuth())) && live();
    const job = manager.prepareBurn(this.pipeline.av1, media, index, facts, { authorized });
    if (job) {
      this.preparedCaptions.set(entry, media);
      await job;
    }
  }

  /** @param {any} entry @param {{force?: boolean}} [options] */
  async deleteEntry(entry, { force = false } = {}) {
    if (!entry) return false;
    this.preparedCaptions.get(entry)?.lifecycleAbort.abort();
    this.preparedCaptions.delete(entry);
    if (!force && this.isInUse(entry)) {
      entry.expiredPendingDelete = true;
      return false;
    }
    void this.art?.forget(this.pictureSubject(entry), this.pictureVersion(entry));
    this.unpictured.delete(entry.id);
    if (this.persistence) {
      const retiring = this.persistence.retire(entry);
      entry.deleting = true;
      const removed = await retiring;
      if (removed) this.entries.delete(entry.id);
      return removed;
    }
    this.entries.delete(entry.id);
    await fsp.rm(this.finalPath(entry), { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    for (const sub of entry.subtitles || []) {
      if (SAFE_SUBTITLE_FILE.test(String(sub?.file || '')))
        await fsp
          .rm(path.join(this.directory, sub.file), { force: true, maxRetries: 5, retryDelay: 50 })
          .catch(() => {});
    }
    try {
      this.saveIndexSync();
    } catch {}
    return true;
  }

  /**
   * Deletes a finished upload now, wherever it is queued or playing. It stops being offered,
   * every room lets go of it (a room playing it ends it as interrupted and shows why), and then
   * its file goes. The caller checked the right to delete it, which outranks room permissions.
   * @param {any} entry @param {{actor?: any}} [options]
   * @returns {Promise<boolean>} whether the file is gone now (otherwise the sweep finishes it)
   */
  async remove(entry, { actor } = {}) {
    if (!entry || entry.deleting) return false;
    // Only the rooms already playing it still read it (readyEntry) while they let go.
    entry.deleting = true;
    await this.withdraw?.(this.identitiesFor(entry), {
      reason: (actor?.name ? actor.name : 'Someone') + ' deleted this video.',
      actor,
      title: entry.title,
    });
    return this.deleteEntry(entry, { force: true });
  }

  /** @param {string} roomId @param {string} uploadId @param {{actor?: any, remove?:boolean}} [options] */
  async cancelOrRemove(roomId, uploadId, { actor, remove = false } = {}) {
    const partial = this.inProgress.get(uploadId);
    if (partial) {
      if (partial.roomId !== roomId) throw failure('Upload not found in this room.', 404);
      await this.abortPartial(partial);
      return { canceled: true, removed: false, limits: this.limits() };
    }
    const entry = this.entries.get(uploadId);
    if (!entry || entry.roomId !== roomId || entry.deleting) throw failure('Upload not found in this room.', 404);
    // Session cancellation can race publication. Only explicit removal may withdraw a finished video.
    if (!remove) return { canceled: false, removed: false, item: this.publicItem(entry), limits: this.limits() };
    await this.remove(entry, { actor });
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
      if (entry.deleting || entry.expiresAt <= now || entry.expiredPendingDelete) {
        tasks.push(this.deleteEntry(entry));
      }
    }
    return Promise.allSettled(tasks);
  }

  async close() {
    this.closed = true;
    for (const entry of this.entries.values()) this.preparedCaptions.get(entry)?.lifecycleAbort.abort();
    await Promise.allSettled([
      ...[...this.inProgress.values()].map(upload => this.abortPartial(upload)),
      this.art?.close(),
    ]);
  }
}

module.exports = {
  RoomUploads,
  RoomUploadScope,
  ROOM_UPLOAD_PREFIX,
  CHUNK_BYTES,
  TYPES,
  SAFE_SUBTITLE_FILE,
  SAFE_SUBTITLE_ID,
  subtitleBytes,
  roomUploadServer,
  roomUploadRoomId,
};
