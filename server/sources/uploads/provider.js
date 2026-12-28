'use strict';

const fs = require('node:fs');
const { leftoverJobs, webJob } = require('../../staging');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Policy = require('../../room-policy');
const {
  RoomUploads,
  RoomUploadScope,
  roomUploadServer,
  TYPES,
  SAFE_SUBTITLE_FILE,
  subtitleBytes,
} = require('../../room-uploads');
const { uploadFailure: failure } = require('../../upload-session');
const { createWebIngest } = require('./web-ingest');
const { LocalArt } = require('../../local-art');

const LIBRARY = 'saved';
const KIND = 'uploads';
const GENERATED = /^[a-f0-9]{24}\.(?:part|mp4|m4v|mov|webm|mkv|avi|ts|m2ts|mpg|mpeg|wmv|[a-z0-9_-]{1,24}\.vtt)$/;
const empty = { items: [], total: 0, offset: 0, nextOffset: null };

function storageFor(db, sourceId, directory, logger, isPlaying) {
  const rows = db.prepare('SELECT * FROM uploads_items WHERE sourceId=?');
  const insert = db.prepare("INSERT INTO uploads_items VALUES (?,?,?,?,?,'ready',?,?,?)");
  const promote = db.prepare(`UPDATE uploads_items SET scope='saved', roomId=NULL, expiresAt=NULL,
    metadata=json_set(metadata,'$.promotedFrom',?) WHERE sourceId=? AND id=? AND roomId=? AND status='ready'`);
  const mark = db.prepare("UPDATE uploads_items SET status='deleting' WHERE sourceId=? AND id=?");
  const remove = db.prepare("DELETE FROM uploads_items WHERE sourceId=? AND id=? AND status='deleting'");
  const deleting = new Map();
  const activeCleanup = new Map();
  let unavailableBytes = 0;

  function load() {
    const entries = [];
    const known = new Set();
    if (fs.existsSync(directory) && !fs.lstatSync(directory).isDirectory())
      throw new Error('Managed Uploads storage must be a regular directory');
    for (const row of rows.iterate(sourceId)) {
      const entry = JSON.parse(row.metadata);
      if (!/^[a-f0-9]{24}$/.test(row.id) || !Object.hasOwn(TYPES, entry.ext) || row.relativePath !== row.id + entry.ext)
        throw new Error('Invalid managed Uploads storage record');
      known.add(row.relativePath);
      const validSubs = [];
      for (const sub of Array.isArray(entry.subtitles) ? entry.subtitles : []) {
        if (!SAFE_SUBTITLE_FILE.test(String(sub?.file || ''))) continue;
        known.add(sub.file);
        validSubs.push(sub);
      }
      const item = {
        ...entry,
        ...(validSubs.length ? { subtitles: validSubs } : {}),
        id: row.id,
        roomId: row.roomId || LIBRARY,
        sizeBytes: row.sizeBytes,
        expiresAt: row.expiresAt ?? Infinity,
      };
      if (row.status === 'deleting') deleting.set(row.id, item);
      else {
        const stat = fs.lstatSync(path.join(directory, row.relativePath), { throwIfNoEntry: false });
        if (stat?.isFile() && stat.size === row.sizeBytes) entries.push(item);
        else {
          unavailableBytes += row.sizeBytes + subtitleBytes(item);
          logger?.warn?.('Uploads', 'A saved upload file is missing or changed');
        }
      }
    }
    if (fs.existsSync(directory)) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const name = entry.name;
        if (name === '_staging') {
          try {
            for (const job of leftoverJobs(path.join(directory, name), webJob))
              fs.rmSync(job, { recursive: true, force: true });
          } catch {
            logger?.warn?.('Uploads', 'Could not clean up leftover upload staging directory');
          }
          continue;
        }
        if (entry.isFile() && !known.has(name) && GENERATED.test(name)) {
          try {
            fs.unlinkSync(path.join(directory, name));
          } catch {
            logger?.warn?.('Uploads', 'Could not remove a leftover managed upload file');
          }
        }
      }
    }
    return entries;
  }

  function publish({
    id,
    roomId,
    expiresAt,
    title,
    fileName,
    ext,
    uploadedAt,
    uploadedBy,
    uploadedByName,
    sizeBytes,
    duration,
    width,
    height,
    videoCodec,
    audioCodec,
    originType,
    extractor,
    displayDomain,
    subtitles,
    mediaFacts,
    errorCode,
    fingerprint,
  }) {
    insert.run(
      sourceId,
      id,
      roomId === LIBRARY ? 'saved' : 'room',
      roomId === LIBRARY ? null : roomId,
      Number.isFinite(expiresAt) ? expiresAt : null,
      id + ext,
      sizeBytes,
      JSON.stringify({
        title,
        fileName,
        ext,
        uploadedAt,
        uploadedBy,
        uploadedByName,
        duration,
        width,
        height,
        videoCodec,
        audioCodec,
        ...(originType ? { originType } : {}),
        ...(extractor ? { extractor } : {}),
        ...(displayDomain ? { displayDomain } : {}),
        ...(Array.isArray(subtitles) && subtitles.length ? { subtitles } : {}),
        ...(mediaFacts ? { mediaFacts } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      }),
    );
  }

  function reclaim(entry) {
    if (entry.openReaders || isPlaying(entry)) return Promise.resolve(false);
    if (!activeCleanup.has(entry.id)) {
      const filesToDelete = [entry.id + entry.ext];
      for (const sub of entry.subtitles || []) {
        if (SAFE_SUBTITLE_FILE.test(String(sub?.file || ''))) filesToDelete.push(sub.file);
      }
      const job = Promise.all(
        filesToDelete.map(file =>
          fs.promises.unlink(path.join(directory, file)).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          }),
        ),
      )
        .then(() => {
          remove.run(sourceId, entry.id);
          deleting.delete(entry.id);
          return true;
        })
        .catch(() => false)
        .finally(() => activeCleanup.delete(entry.id));
      activeCleanup.set(entry.id, job);
    }
    return activeCleanup.get(entry.id);
  }

  return {
    load,
    publish,
    retire(entry) {
      mark.run(sourceId, entry.id);
      deleting.set(entry.id, entry);
      return reclaim(entry);
    },
    promote(entry) {
      if (!promote.run(entry.roomId, sourceId, entry.id, entry.roomId).changes)
        throw failure('This room upload is unavailable.', 404);
    },
    reclaim,
    sweep: () => Promise.all([...deleting.values()].map(reclaim)),
    bytes: () =>
      [...deleting.values()].reduce((total, entry) => total + entry.sizeBytes + subtitleBytes(entry), unavailableBytes),
  };
}

class SavedScope extends RoomUploadScope {
  constructor(store, serverId, title, enabled, { roomId, root, offersRoom, playingInRoom } = {}) {
    super(store, LIBRARY, {
      serverId,
      kind: KIND,
      subtitle: 'File',
      unavailable: 'This saved upload is unavailable.',
    });
    this.title = title;
    this.libraryEnabled = enabled;
    this.offersRoom = offersRoom || !!roomId;
    this.contextRoomId = roomId;
    this.playingInRoom = playingInRoom;
    if (roomId) {
      this.roomFiles = new RoomUploadScope(store, roomId, { serverId, kind: KIND, subtitle: 'Room' });
      Object.defineProperty(this.roomFiles, 'root', { value: root });
      Object.defineProperty(this, 'root', { value: root });
      if (root?.uploads)
        Object.defineProperty(this, 'uploads', { value: root.uploads, writable: true, configurable: true });
    }
  }

  get configured() {
    return this.libraryEnabled || this.offersRoom;
  }

  roomEntry(id) {
    if (!this.roomFiles) return undefined;
    const entry = this.store.playableEntry(this.contextRoomId, id, { allowInUseExpired: true });
    return entry?.roomId === this.contextRoomId ? entry : undefined;
  }

  async playableItem(id) {
    const entry = this.roomEntry(id);
    if (entry && (entry.deleting || entry.expiresAt <= this.store.now())) throw failure(this.unavailable, 404);
    if (!entry && !this.libraryEnabled) throw failure(this.unavailable, 404);
    return entry ? this.item(entry) : super.playableItem(id);
  }

  async details(id) {
    const entry = this.roomEntry(id);
    if (this.store.entries.get(id)?.deleting) throw failure(this.unavailable, 404);
    if (!entry && !this.libraryEnabled) throw failure(this.unavailable, 404);
    return entry ? this.item(entry) : super.details(id);
  }

  async allows(id) {
    if (this.store.entries.get(id)?.deleting) return !!this.contextRoomId && !!this.playingInRoom?.(id);
    return !!this.roomEntry(id) || (this.libraryEnabled && (await super.allows(id)));
  }

  async source(id, previous, choices) {
    if (this.roomEntry(id)) return this.roomFiles.source(id, previous, choices);
    if (!this.libraryEnabled) throw failure(this.unavailable, 404);
    return super.source(id, previous, choices);
  }

  async locate(resource) {
    const parts = this.url(resource).pathname.split('/').slice(1);
    if (
      this.roomFiles &&
      (parts[0] === 'file' || parts[0] === 'sub' || parts[0] === 'live') &&
      parts[1] === this.contextRoomId
    ) {
      return this.roomFiles.locate(resource);
    }
    if (!this.libraryEnabled) throw failure(this.unavailable, 404);
    return super.locate(resource);
  }

  item(entry) {
    const isRoom = entry.roomId !== LIBRARY;
    const originLabel = entry.displayDomain || 'File';
    return {
      ...super.item(entry),
      subtitle: isRoom ? (entry.displayDomain ? `Room · ${entry.displayDomain}` : 'Room') : originLabel,
      ...(isRoom ? { uploadScope: 'room' } : {}),
      originType: entry.originType || 'file',
      ...(entry.displayDomain ? { displayDomain: entry.displayDomain } : {}),
      section: LIBRARY,
      uploadedAt: entry.uploadedAt,
      ...(entry.uploadedAt ? { addedAt: Math.floor(entry.uploadedAt / 1000) } : {}),
      uploadedByName: entry.uploadedByName,
      mediaInfo: [entry.height && entry.height + 'p', entry.videoCodec, entry.audioCodec].filter(Boolean),
    };
  }

  async browse({
    section,
    parent,
    collection,
    tab,
    q = '',
    sort,
    seed = '',
    order = 'asc',
    offset = 0,
    limit = 60,
  } = {}) {
    if ((!this.libraryEnabled && !this.roomFiles) || parent || collection || tab === 'collections') return empty;
    if (!section) {
      return {
        ...empty,
        items: [
          {
            id: LIBRARY,
            title: this.title,
            type: 'library',
            mediaType: 'movie',
            source: KIND,
            collections: false,
            filters: false,
          },
        ],
        total: 1,
      };
    }
    if (section !== LIBRARY) throw failure('Uploads library is unavailable.', 404);
    const start = Number(offset);
    if (!Number.isSafeInteger(start) || start < 0 || typeof q !== 'string' || q.length > 200)
      throw failure('Invalid Uploads library query.');
    const needle = q.trim().toLowerCase();
    const direction = order === 'desc' ? -1 : 1;
    const entries = [...this.store.entries.values()].filter(
      entry =>
        !entry.deleting &&
        (entry.roomId === LIBRARY
          ? this.libraryEnabled
          : entry.roomId === this.contextRoomId && entry.expiresAt > this.store.now() && !entry.expiredPendingDelete) &&
        entry.title.toLowerCase().includes(needle),
    );
    if (sort === 'random') {
      const orderKeys = new Map(
        entries.map(entry => [entry.id, createHash('sha256').update(String(seed)).update(entry.id).digest('hex')]),
      );
      entries.sort((a, b) => orderKeys.get(a.id).localeCompare(orderKeys.get(b.id)));
    } else {
      const compare =
        sort === 'added' ? (a, b) => a.uploadedAt - b.uploadedAt : (a, b) => a.title.localeCompare(b.title);
      entries.sort((a, b) => direction * compare(a, b) || a.id.localeCompare(b.id));
    }
    const end = start + Math.min(100, Math.max(1, Number(limit) || 60));
    return {
      items: entries.slice(start, end).map(entry => this.item(entry)),
      total: entries.length,
      offset: start,
      nextOffset: end < entries.length ? end : null,
    };
  }

  async filters() {
    return { genres: [], years: [] };
  }

  async recentlyAdded() {
    return (await this.browse({ section: LIBRARY, sort: 'added', order: 'desc', limit: 20 })).items;
  }

  async queueItems({ type, id }) {
    if (type !== 'library' || id !== LIBRARY || !this.configured) return [];
    return [...this.store.entries.values()]
      .filter(
        entry =>
          !entry.deleting &&
          (entry.roomId === LIBRARY
            ? this.libraryEnabled
            : entry.roomId === this.contextRoomId && entry.expiresAt > this.store.now() && !entry.expiredPendingDelete),
      )
      .map(entry => this.item(entry));
  }

  async artwork(id, kind) {
    if (this.roomEntry(id)) return this.roomFiles.artwork(id, kind);
    if (!this.libraryEnabled) throw failure(this.unavailable, 404);
    return super.artwork(id, kind);
  }

  async download(id) {
    if (!this.libraryEnabled) throw failure(this.unavailable, 404);
    const entry = this.entry(id);
    const resource = `/file/${LIBRARY}/${entry.id}`;
    const { file, type } = await this.locate(resource);
    const stat = await fs.promises.lstat(file).catch(() => undefined);
    if (!stat?.isFile() || stat.size !== entry.sizeBytes) throw failure(this.unavailable, 404);
    return {
      mediaId: id,
      library: LIBRARY,
      type: 'movie',
      title: entry.title,
      name: entry.fileName,
      contentType: type,
      size: stat.size,
      version: JSON.stringify([id, stat.size, stat.mtimeMs]),
      fetch: false,
      read: options => this.request(resource, { ...options, rejectRetired: true }),
    };
  }
}

function managedUploads(
  source,
  {
    registry,
    pipeline,
    logger,
    isPlaying = () => false,
    isQueued = () => false,
    withdrawMedia,
    uploadsNow,
    ytdlpManager,
    webFetchRuntime,
  },
) {
  const serverId = 'uploads:' + source.id;
  const title = source.name || 'Uploads';
  // This subtree belongs to uburoom. Files elsewhere in the configured directory are never catalogued.
  const directory = path.join(source.directory, 'source-' + source.id);
  const roomIdentity = entry => {
    const roomId = entry.roomId === LIBRARY ? entry.promotedFrom : entry.roomId;
    return roomId ? roomUploadServer(roomId) : undefined;
  };
  const matches = (check, entry) =>
    check(serverId, entry.id) || (roomIdentity(entry) && check(roomIdentity(entry), entry.id));
  // A saved upload is queued under this source; one still in its room may be under the room's.
  const identitiesFor = entry => [
    { serverId, mediaId: entry.id },
    ...(roomIdentity(entry) ? [{ serverId: roomIdentity(entry), mediaId: entry.id }] : []),
  ];
  const playing = entry => matches(isPlaying, entry);
  const persistence = storageFor(registry.db, source.id, directory, logger, playing);
  let webIngest = null;
  const store = new RoomUploads({
    config: {
      enabled: source.library.enabled || source.room.enabled,
      directory,
      maxTotalBytes: source.maxTotalBytes,
      maxFileBytes: source.files.maxFileBytes,
      expireHours: source.room.expireHours,
    },
    pipeline,
    logger,
    now: uploadsNow,
    persistence,
    isPlaying: playing,
    isQueued: entry => matches(isQueued, entry),
    expiryFor: (roomId, now) => (roomId === LIBRARY ? Infinity : now + source.room.expireHours * 3600_000),
    serverFor: () => serverId,
    identitiesFor,
    withdraw: withdrawMedia,
    sharedScope: LIBRARY,
    art: source.artDirectory
      ? new LocalArt({ directory: source.artDirectory, tools: () => pipeline.av1, logger })
      : undefined,
    extraReservedBytes: () => webIngest?.reservedBytes() || 0,
    extraPlayableEntry: (roomId, id, options) => webIngest?.playableEntry(roomId, id, options),
    liveSession: (roomId, id, sessionId) => webIngest?.liveSession(roomId, id, sessionId),
  });
  webIngest = createWebIngest({
    source,
    store,
    persistence,
    directory,
    serverId,
    libraryId: LIBRARY,
    pipeline,
    registry,
    ytdlpManager,
    webFetchRuntime,
    logger,
    now: uploadsNow,
  });
  const root = new SavedScope(store, serverId, title, source.library.enabled, { offersRoom: source.room.enabled });
  const limit = [source.files.allow, source.library.allow].sort(
    (a, b) => Policy.TIERS.indexOf(b) - Policy.TIERS.indexOf(a),
  )[0];
  const enabled = source.library.enabled;
  const canUpload = tier => enabled && source.files.enabled && Policy.tierAtLeast(tier, limit);
  const limits = () => ({
    sourceId: source.id,
    serverId,
    libraryId: LIBRARY,
    name: title,
    allow: limit,
    deletePolicy: source.library.deletePolicy,
    maxFileBytes: store.maxFileBytes,
    maxFolderBytes: store.maxTotalBytes,
    usedBytes: store.usedBytes(),
    chunkBytes: store.chunkBytes,
    managed: true,
  });
  const canDelete = (id, actor, tier) => {
    const entry = store.readyEntry(LIBRARY, id);
    return !!(
      entry &&
      actor?.userId &&
      !actor.guestRoomId &&
      !registry.isGuest?.(actor.userId) &&
      (Policy.tierAtLeast(tier, 'admins') ||
        (source.library.deletePolicy === 'uploader_or_admin' && entry.uploadedBy === actor.userId))
    );
  };
  const canPromoteItem = (id, roomId, actor, tier, isHost) => {
    const entry = store.readyEntry(roomId, id, { allowInUseExpired: true });
    return !!(
      entry &&
      entry.roomId === roomId &&
      !entry.deleting &&
      enabled &&
      Policy.tierAtLeast(tier, source.library.allow) &&
      actor?.userId &&
      !actor.guestRoomId &&
      !registry.isGuest?.(actor.userId) &&
      (isHost || entry.uploadedBy === actor.userId)
    );
  };
  root.uploads = {
    enabled,
    managed: true,
    inProgress: store.inProgress,
    hasPartial: id => store.inProgress.has(id),
    writableLibrary: id => (id === LIBRARY && source.files.enabled ? { upload: { allow: limit } } : undefined),
    targetsForActor: async tier => (canUpload(tier) && pipeline?.av1?.ffprobe ? [limits()] : []),
    canUpload,
    canUploadAny: tier => canUpload(tier) && !!pipeline?.av1?.ffprobe,
    canDelete,
    identities: id => {
      const entry = store.readyEntry(LIBRARY, id);
      return entry ? identitiesFor(entry) : [{ serverId, mediaId: id }];
    },
    canPromote: canPromoteItem,
    async start(libraryId, actor, tier, options) {
      if (libraryId !== LIBRARY || !canUpload(tier))
        throw failure('You do not have permission to save to Uploads.', 403);
      if (actor.guestRoomId || registry.isGuest?.(actor.userId)) throw failure('Guests cannot save uploads.', 403);
      if (webIngest.activeCountForUser(actor.userId) >= 2)
        throw failure('Finish or cancel one of your uploads before starting another.', 429);
      if (
        Number.isSafeInteger(options.sizeBytes) &&
        options.sizeBytes <= store.maxFileBytes &&
        limits().usedBytes + options.sizeBytes > store.maxTotalBytes
      )
        throw failure('Uploads storage quota is full.', 507);
      const result = await store.start(LIBRARY, actor, options);
      const job = store.inProgress.get(result.uploadId);
      if (job) job.libraryId = LIBRARY;
      return result;
    },
    writeChunk: (id, actor, offset, stream) => store.writeChunk(LIBRARY, id, actor, offset, stream),
    duplicateOf: (libraryId, sizeBytes, fingerprint) =>
      libraryId === LIBRARY ? store.duplicateOf(LIBRARY, sizeBytes, fingerprint) : Promise.resolve(undefined),
    async complete(id, actor, options) {
      await store.complete(LIBRARY, id, actor, options);
      return { item: await root.details(id), limits: limits() };
    },
    async cancel(id, actor) {
      const job = store.inProgress.get(id);
      if (!job) throw failure('Upload session not found.', 404);
      if (job.userId !== actor.userId) throw failure('Only the uploader can cancel this upload.', 403);
      await store.abortPartial(job);
      return { canceled: true, limits: limits() };
    },
    async deleteItem(id, actor, tier) {
      if (!canDelete(id, actor, tier)) throw failure('You do not have permission to delete this upload.', 403);
      const removed = await store.remove(store.readyEntry(LIBRARY, id), { actor });
      return { removed: true, cleanupPending: !removed, limits: limits() };
    },
  };
  const sweep = setInterval(() => {
    void store.sweep(true);
    void persistence.sweep();
  }, 30_000);
  sweep.unref();
  root.close = async () => {
    clearInterval(sweep);
    await Promise.all([webIngest.close(), store.close(), persistence.sweep()]);
  };
  const roomUploads = {
    enabled: source.room.enabled,
    managed: true,
    serverId,
    canUpload: tier =>
      source.room.enabled &&
      source.files.enabled &&
      !!pipeline?.av1?.ffprobe &&
      Policy.tierAtLeast(tier, source.files.allow),
    list: id => store.list(id),
    readyEntry: store.readyEntry.bind(store),
    serverFor: store.serverFor,
    start: (id, actor, options) => {
      if (webIngest.activeCountForUser(actor.userId) >= 2)
        throw failure('Finish or cancel one of your uploads before starting another.', 429);
      return store.start(id, actor, options);
    },
    writeChunk: store.writeChunk.bind(store),
    complete: store.complete.bind(store),
    cancelOrRemove: store.cancelOrRemove.bind(store),
    duplicateOf: store.duplicateOf.bind(store),
    onRoomClosed: roomId => {
      webIngest.onRoomClosed(roomId);
      return store.onRoomClosed(roomId);
    },
    providerForRoom: store.providerForRoom.bind(store),
    inProgress: store.inProgress,
    entries: store.entries,
    close: async () => {},
    sweep: store.sweep.bind(store),
    usedBytes: store.usedBytes.bind(store),
    canPromote: tier => enabled && Policy.tierAtLeast(tier, source.library.allow),
    promote(roomId, id) {
      const entry = store.readyEntry(roomId, id, { allowInUseExpired: true });
      if (!entry || entry.roomId !== roomId || entry.deleting) throw failure('This room upload is unavailable.', 404);
      persistence.promote(entry);
      Object.assign(entry, { roomId: LIBRARY, promotedFrom: roomId, expiresAt: Infinity, expiredPendingDelete: false });
      return root.item(entry);
    },
  };
  return {
    kind: KIND,
    root,
    uploads: root.uploads,
    roomUploads,
    storageUploads: store,
    webIngest,
    sourceConfig: source,
    identity: async () => serverId,
    scopeFor: async (_actor, { roomId } = {}) =>
      source.room.enabled && roomId
        ? new SavedScope(store, serverId, title, source.library.enabled, {
            roomId,
            root,
            playingInRoom: id => isPlaying(serverId, id, roomId),
          })
        : root,
  };
}

module.exports = { LIBRARY, managedUploads };
