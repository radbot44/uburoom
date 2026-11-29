// @ts-check
'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const Policy = require('../../room-policy');
const { repositories } = require('../../repositories');
const { token: mediaToken } = require('./library-index');
const { sortTitle } = require('./names');
const {
  CHUNK_BYTES,
  IDLE_PARTIAL_MS,
  uploadFailure: failure,
  sanitizeUploadFileName,
  cleanUploadTitle,
  sanitizeDiskStem,
  probeUploadedVideo,
  renameWithRetry,
  abortUploadPartial,
  writeUploadChunk,
} = require('../../upload-session');

const STAGING_DIR = '.uburoom-staging';
const MAX_PARTIALS_PER_LIBRARY = 4;

/**
 * Persistent chunked HTTP uploads for opt-in writable `folders` libraries.
 * - Stages partials in `<paths[0]>/.uburoom-staging/` for same-volume atomic rename.
 * - Verifies every file with FFprobe before exposing it in `LocalIndex`.
 * - Persists attribution in SQLite `folder_uploads` (never sidecar JSON in media folders).
 * - Treats all non-uburoom files on disk as strictly read-only.
 */
class FolderUploads {
  /**
   * @param {{
   *   sourceId: string,
   *   serverId: string,
   *   libraries: any[],
   *   index: any,
   *   localMedia: any,
   *   pipeline: any,
   *   registry?: any,
   *   logger?: any,
   *   isPlaying?: (serverId: string, mediaId: string) => boolean,
   *   now?: () => number,
   *   chunkBytes?: number,
   *   idlePartialMs?: number,
   * }} options
   */
  constructor({
    sourceId,
    serverId,
    libraries,
    index,
    localMedia,
    pipeline,
    registry,
    logger,
    isPlaying = () => false,
    now = () => Date.now(),
    chunkBytes = CHUNK_BYTES,
    idlePartialMs = IDLE_PARTIAL_MS,
  }) {
    this.sourceId = sourceId;
    this.serverId = serverId;
    this.libraries = libraries;
    this.index = index;
    this.localMedia = localMedia;
    this.pipeline = pipeline;
    this.registry = registry;
    this.logger = logger;
    this.isPlaying = isPlaying;
    this.now = now;
    this.chunkBytes = chunkBytes;
    this.idlePartialMs = idlePartialMs;
    /** @type {Map<string, any>} Active partial uploads keyed by uploadId */
    this.inProgress = new Map();
    /** @type {Set<string>} Lowercased filenames currently being finalized per library to prevent races */
    this.reservingNames = new Set();
    /** @type {Map<string, any>} In-memory cache of `folder_uploads` rows keyed by `${libraryId}\n${relativePath}` */
    this.recordsByPath = new Map();
    /** @type {Map<string, any>} In-memory cache of `folder_uploads` rows keyed by token */
    this.recordsByToken = new Map();
    this.lastSweepAt = 0;
    this.closed = false;

    this.loadRecords();
    this.sweepOrphanedPartialsSync();

    this.index.titleOverride = (libraryId, relative) => this.recordsByPath.get(libraryId + '\n' + relative)?.title;
    this.index.onReconcile = (entries, readableLibraries) => this.reconcile(entries, readableLibraries);
  }

  get repo() {
    return this.registry?.db ? repositories(this.registry.db).folderUploads : undefined;
  }

  get enabled() {
    return this.libraries.some(library => library.upload?.enabled);
  }

  /** Whether an actor of `actorTier` can upload to at least one library in this source. */
  canUploadAny(actorTier) {
    return this.libraries.some(
      library => library.upload?.enabled && Policy.tierAtLeast(actorTier, library.upload.allow),
    );
  }

  writableLibrary(libraryId) {
    return this.libraries.find(library => library.id === libraryId && library.upload?.enabled);
  }

  stagingDirectory(library) {
    return path.join(library.paths[0], STAGING_DIR);
  }

  loadRecords() {
    if (!this.repo) return;
    try {
      for (const row of this.repo.listForSource(this.sourceId)) {
        this.recordsByPath.set(row.libraryId + '\n' + row.relativePath, row);
        this.recordsByToken.set(row.token, row);
      }
    } catch (error) {
      this.logger?.warn?.('Local', `Could not load folder_uploads for ${this.sourceId}: ${error?.message || error}`);
    }
  }

  sweepOrphanedPartialsSync() {
    for (const library of this.libraries) {
      if (!library.upload?.enabled || !library.paths?.[0]) continue;
      const dir = this.stagingDirectory(library);
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.part')) continue;
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch {}
      }
    }
  }

  /** Removes stale DB rows for files removed/renamed outside uburoom when their library root was readable. */
  reconcile(entries, readableLibraries) {
    if (!readableLibraries?.size || !this.recordsByPath.size) return;
    let removed = 0;
    for (const [key, row] of [...this.recordsByPath.entries()]) {
      if (!readableLibraries.has(row.libraryId)) continue;
      const entry = entries.get(row.token);
      if (entry && entry.library === row.libraryId && entry.relative === row.relativePath) continue;
      this.recordsByPath.delete(key);
      if (this.recordsByToken.get(row.token) === row) this.recordsByToken.delete(row.token);
      try {
        this.repo?.deleteByPath(this.sourceId, row.libraryId, row.relativePath);
      } catch {}
      removed++;
    }
    if (removed) void this.registry?.flush?.().catch?.(() => {});
  }

  recordByToken(id) {
    return typeof id === 'string' ? this.recordsByToken.get(id) : undefined;
  }

  uploaderName(row) {
    if (!row?.uploadedBy) return undefined;
    return this.registry?.canonical?.(row.uploadedBy)?.name || undefined;
  }

  /** Total disk bytes in a library plus bytes reserved by active in-progress uploads for that library. */
  usedBytes(libraryId) {
    let total = this.index.libraryBytes(libraryId);
    for (const upload of this.inProgress.values()) {
      if (upload.libraryId === libraryId) total += upload.declaredSize;
    }
    return total;
  }

  limitsForLibrary(library) {
    return {
      sourceId: this.sourceId,
      serverId: this.serverId,
      libraryId: library.id,
      name: library.name,
      allow: library.upload.allow,
      deletePolicy: library.upload.deletePolicy,
      maxFileBytes: library.upload.maxFileBytes,
      maxFolderBytes: library.upload.maxFolderBytes,
      usedBytes: this.usedBytes(library.id),
      chunkBytes: this.chunkBytes,
    };
  }

  /** Returns writable libraries in this source that an actor of `actorTier` may upload to. */
  async targetsForActor(actorTier) {
    if (!this.enabled) return [];
    void this.sweep(true);
    if (this.index.scannedAt === -Infinity) await this.index.refresh();
    const list = [];
    for (const library of this.libraries) {
      if (!library.upload?.enabled) continue;
      if (!Policy.tierAtLeast(actorTier, library.upload.allow)) continue;
      list.push(this.limitsForLibrary(library));
    }
    return list;
  }

  /** Whether the actor may delete this item. Non-uburoom files are strictly read-only. */
  canDelete(id, actor, actorTier) {
    if (!actor?.userId || actor.guestRoomId || this.registry?.isGuest?.(actor.userId)) return false;
    const row = this.recordByToken(id);
    if (!row) return false;
    const library = this.writableLibrary(row.libraryId);
    if (!library) return false;
    if (Policy.tierAtLeast(actorTier, 'admins')) return true;
    return library.upload.deletePolicy === 'uploader_or_admin' && row.uploadedBy === actor.userId;
  }

  /** @param {string} libraryId @param {any} actor @param {string} actorTier @param {{fileName?: string, sizeBytes?: number, title?: string}} [options] */
  async start(libraryId, actor, actorTier, { fileName, sizeBytes, title } = {}) {
    if (this.closed) throw failure('Server is shutting down.', 503);
    const library = this.writableLibrary(libraryId);
    if (!library) throw failure('Uploads are not enabled for this library.', 404);
    if (!actor?.userId || actor.guestRoomId || this.registry?.isGuest?.(actor.userId)) {
      throw failure('Guests cannot upload files to a library.', 403);
    }
    if (!Policy.tierAtLeast(actorTier, library.upload.allow)) {
      throw failure('You do not have permission to upload to this library.', 403);
    }
    if (!this.pipeline?.av1?.ffprobe) {
      throw failure('FFprobe is required to verify uploaded videos; set tools.ffprobe or add it to PATH.', 503);
    }
    void this.sweep(true);
    if (this.index.scannedAt === -Infinity) await this.index.refresh();

    const parsed = sanitizeUploadFileName(fileName);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw failure('File size must be a positive number of bytes.', 400);
    }
    if (sizeBytes > library.upload.maxFileBytes) {
      const limitMiB = Math.round(library.upload.maxFileBytes / (1024 * 1024));
      throw failure(`File exceeds the ${limitMiB} MB maximum upload size for this library.`, 413);
    }
    let activeForLibrary = 0;
    for (const active of this.inProgress.values()) {
      if (active.libraryId === libraryId) activeForLibrary++;
    }
    if (activeForLibrary >= MAX_PARTIALS_PER_LIBRARY) {
      throw failure('Too many uploads are already in progress in this library.', 429);
    }
    if (this.usedBytes(libraryId) + sizeBytes > library.upload.maxFolderBytes) {
      const limitGiB = library.upload.maxFolderGb;
      throw failure(`This library’s ${limitGiB} GB storage limit is full. Delete an older upload to make room.`, 507);
    }

    const cleanTitle = cleanUploadTitle(title, parsed.fileName, parsed.ext);
    const stagingDir = this.stagingDirectory(library);
    await fsp.mkdir(stagingDir, { recursive: true });
    const id = randomBytes(12).toString('hex');
    const partFile = path.join(stagingDir, id + '.part');
    const handle = await fsp.open(partFile, 'wx');
    const now = this.now();
    const upload = {
      id,
      sourceId: this.sourceId,
      libraryId: library.id,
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
      sourceId: this.sourceId,
      serverId: this.serverId,
      libraryId: library.id,
      chunkBytes: this.chunkBytes,
      sizeBytes,
      title: cleanTitle,
      maxFileBytes: library.upload.maxFileBytes,
    };
  }

  hasPartial(uploadId) {
    return this.inProgress.has(uploadId);
  }

  /** @param {string} uploadId @param {any} actor @param {number} offset @param {import('node:http').IncomingMessage | Buffer} streamOrBuffer */
  writeChunk(uploadId, actor, offset, streamOrBuffer) {
    const upload = this.inProgress.get(uploadId);
    if (!upload) return Promise.reject(failure('Upload session not found.', 404));
    if (upload.userId !== actor.userId) {
      return Promise.reject(failure('Only the uploader can continue this upload.', 403));
    }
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

  /** Picks a unique, safe filename inside `library.paths[0]`, adding a short suffix only on collision. */
  async pickFileName(library, title, ext) {
    const targetDir = library.paths[0];
    const stem = sanitizeDiskStem(title, 'video');
    let existing = new Set();
    try {
      const names = await fsp.readdir(targetDir);
      existing = new Set(names.map(name => (process.platform === 'win32' ? name.toLowerCase() : name)));
    } catch {}
    const taken = candidate => {
      const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
      return existing.has(key) || this.reservingNames.has(library.id + '\n' + key);
    };
    let chosen = stem + ext;
    if (taken(chosen)) {
      for (let attempt = 0; attempt < 16; attempt++) {
        const suffix = randomBytes(attempt < 12 ? 2 : 4).toString('hex');
        const candidate = `${stem} [${suffix}]${ext}`;
        if (!taken(candidate)) {
          chosen = candidate;
          break;
        }
      }
      if (taken(chosen)) {
        chosen = `${stem} [${randomBytes(6).toString('hex')}]${ext}`;
      }
    }
    const reserveKey = library.id + '\n' + (process.platform === 'win32' ? chosen.toLowerCase() : chosen);
    this.reservingNames.add(reserveKey);
    return { name: chosen, dest: path.join(targetDir, chosen), reserveKey };
  }

  /**
   * Finalizes a staged library upload: verifies size & FFprobe, re-checks auth via `verifyAuth`,
   * atomically moves the file into `paths[0]`, persists attribution in SQLite, and inserts live into `LocalIndex`.
   * @param {string} uploadId
   * @param {any} actor
   * @param {{verifyAuth?: () => Promise<boolean> | boolean}} [options]
   */
  async complete(uploadId, actor, { verifyAuth } = {}) {
    const upload = this.inProgress.get(uploadId);
    if (!upload) throw failure('Upload session not found.', 404);
    if (upload.userId !== actor.userId) throw failure('Only the uploader can finalize this upload.', 403);
    if (upload.canceled) throw failure('Upload was cancelled.', 409);
    if (upload.completing) throw failure('Upload is already verifying.', 409);
    const library = this.writableLibrary(upload.libraryId);
    if (!library) {
      await this.abortPartial(upload);
      throw failure('Uploads are not enabled for this library.', 404);
    }
    upload.completing = true;

    await upload.chain;
    if (upload.canceled || this.inProgress.get(uploadId) !== upload) {
      throw failure('Upload was cancelled.', 409);
    }
    if (upload.receivedBytes !== upload.declaredSize) {
      await this.abortPartial(upload);
      throw failure('Upload is incomplete; retry from the beginning.', 400);
    }

    let reserveKey;
    let movedDest;
    try {
      await upload.handle.close();
      upload.handle = null;
      const stat = await fsp.stat(upload.partFile);
      if (!stat.isFile() || stat.size !== upload.declaredSize || stat.size > library.upload.maxFileBytes) {
        throw failure('Uploaded file size verification failed.', 400);
      }
      const info = await probeUploadedVideo(this.pipeline, upload.partFile);
      if (upload.canceled || this.inProgress.get(uploadId) !== upload || this.closed) {
        throw failure('Upload was cancelled.', 409);
      }
      if (verifyAuth && !(await verifyAuth())) {
        throw failure('Upload permission changed while verifying the file.', 403);
      }

      const picked = await this.pickFileName(library, upload.title, upload.ext);
      reserveKey = picked.reserveKey;
      const dest = picked.dest;
      if (path.dirname(dest) !== library.paths[0]) {
        throw failure('Invalid upload destination.', 400);
      }

      await renameWithRetry(upload.partFile, dest);
      movedDest = dest;
      const finalStat = await fsp.stat(dest);
      const relative = picked.name;
      const id = mediaToken(library.id, relative);
      const now = this.now();
      const row = {
        sourceId: this.sourceId,
        libraryId: library.id,
        relativePath: relative,
        token: id,
        title: upload.title,
        originalName: upload.fileName,
        sizeBytes: finalStat.size,
        uploadedBy: upload.userId,
        uploadedAt: now,
      };
      this.repo?.upsert(row);
      await this.registry?.flush?.();

      this.inProgress.delete(uploadId);
      this.recordsByPath.set(library.id + '\n' + relative, row);
      this.recordsByToken.set(id, row);

      const entry = {
        token: id,
        library: library.id,
        relative,
        path: dest,
        title: upload.title,
        sortTitle: sortTitle(upload.title),
        year: 0,
        edition: '',
        art: {},
        folder: '',
        addedMs: now,
        sizeBytes: finalStat.size,
      };
      this.index.insertEntry(entry, info, finalStat);

      this.logger?.info?.(
        'Local',
        `Verified library upload ${relative} into ${this.sourceId}/${library.id} (${finalStat.size} bytes, ${info.duration.toFixed(1)}s)`,
      );

      const item = {
        ...this.localMedia.item(entry),
        serverId: this.serverId,
        sourceId: this.sourceId,
        uploadedByName: this.uploaderName(row) || upload.userName,
        uploadedAt: now,
        canDelete: true,
      };
      return { item, limits: this.limitsForLibrary(library) };
    } catch (error) {
      if (movedDest) {
        await fsp.rm(movedDest, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      }
      await this.abortPartial(upload);
      throw error;
    } finally {
      if (reserveKey) this.reservingNames.delete(reserveKey);
    }
  }

  async cancel(uploadId, actor) {
    const partial = this.inProgress.get(uploadId);
    if (!partial) throw failure('Upload session not found.', 404);
    if (partial.userId !== actor.userId) {
      throw failure('Only the uploader can cancel this upload.', 403);
    }
    await this.abortPartial(partial);
    const library = this.writableLibrary(partial.libraryId);
    return { canceled: true, ...(library ? { limits: this.limitsForLibrary(library) } : {}) };
  }

  /**
   * Deletes an uburoom-uploaded file from a writable folder library.
   * Refuses non-uburoom files (no `folder_uploads` row), unauthorized actors, symlinks, and files currently playing.
   */
  async deleteItem(id, actor, actorTier) {
    if (!actor?.userId || actor.guestRoomId || this.registry?.isGuest?.(actor.userId)) {
      throw failure('Guests cannot delete library files.', 403);
    }
    const row = this.recordByToken(id);
    if (!row) {
      throw failure('Only files uploaded through uburoom can be deleted here.', 403);
    }
    const library = this.writableLibrary(row.libraryId);
    if (!library) {
      throw failure('Uploads are not enabled for this library.', 403);
    }
    if (!this.canDelete(id, actor, actorTier)) {
      throw failure('You do not have permission to delete this upload.', 403);
    }
    if (this.isPlaying(this.serverId, id)) {
      throw failure('Stop playing this file before deleting it.', 409);
    }
    const targetDir = library.paths[0];
    const resolved = path.resolve(targetDir, row.relativePath);
    const relCheck = path.relative(targetDir, resolved);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck) || relCheck.includes(path.sep)) {
      throw failure('Invalid upload file path.', 400);
    }
    let stat;
    try {
      stat = await fsp.lstat(resolved);
    } catch {
      // File already gone on disk: clean up stale tracking record and index entry.
      this.recordsByPath.delete(row.libraryId + '\n' + row.relativePath);
      this.recordsByToken.delete(id);
      this.repo?.deleteByPath(this.sourceId, row.libraryId, row.relativePath);
      await this.registry?.flush?.();
      this.index.removeEntry(id);
      return { removed: true, limits: this.limitsForLibrary(library) };
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw failure('Only regular uploaded files can be deleted.', 403);
    }
    await fsp.rm(resolved, { force: true, maxRetries: 5, retryDelay: 50 });
    this.recordsByPath.delete(row.libraryId + '\n' + row.relativePath);
    this.recordsByToken.delete(id);
    this.repo?.deleteByPath(this.sourceId, row.libraryId, row.relativePath);
    await this.registry?.flush?.();
    this.index.removeEntry(id);
    this.logger?.info?.('Local', `Deleted library upload ${row.relativePath} from ${this.sourceId}/${row.libraryId}`);
    return { removed: true, limits: this.limitsForLibrary(library) };
  }

  abortPartial(upload) {
    return abortUploadPartial(this.inProgress, upload);
  }

  sweep(force = false) {
    const now = this.now();
    const interval = Math.min(10000, Math.max(200, Math.floor(this.idlePartialMs / 4)));
    if (!force && now - this.lastSweepAt < interval) return Promise.resolve();
    this.lastSweepAt = now;
    const tasks = [];
    for (const upload of [...this.inProgress.values()]) {
      if (!upload.completing && now - upload.lastActivityAt > this.idlePartialMs) {
        this.logger?.info?.(
          'Local',
          `Cleaning up abandoned library upload ${upload.id} in ${this.sourceId}/${upload.libraryId}`,
        );
        tasks.push(this.abortPartial(upload));
      }
    }
    return Promise.allSettled(tasks);
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.inProgress.values()].map(upload => this.abortPartial(upload)));
  }
}

module.exports = { FolderUploads, STAGING_DIR };
