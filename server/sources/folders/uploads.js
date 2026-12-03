// @ts-check
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const Policy = require('../../room-policy');
const { repositories } = require('../../repositories');
const { uploadFailure: failure } = require('../../upload-session');
const { token } = require('./library-index');

/** Attribution and deletion for files previously uploaded to a folder library. */
class FolderUploads {
  constructor({ sourceId, serverId, libraries, index, registry, isPlaying = (_server, _id) => false }) {
    this.sourceId = sourceId;
    this.serverId = serverId;
    this.libraries = libraries;
    this.index = index;
    this.registry = registry;
    this.isPlaying = isPlaying;
    this.repo = registry?.db ? repositories(registry.db).folderUploads : undefined;
    this.records = new Map(
      (this.repo?.listForSource(sourceId) || [])
        .filter(row => row.token === token(row.libraryId, row.relativePath))
        .map(row => [row.token, row]),
    );
    index.titleOverride = (libraryId, relative) => this.recordByToken(token(libraryId, relative))?.title;
  }

  recordByToken(id) {
    return this.records.get(id);
  }

  uploaderName(row) {
    return row?.uploadedBy ? this.registry?.canonical?.(row.uploadedBy)?.name : undefined;
  }

  libraryFor(row) {
    return this.libraries.find(library => library.id === row?.libraryId && library.upload?.enabled);
  }

  canDelete(id, actor, tier) {
    if (!actor?.userId || actor.guestRoomId || this.registry?.isGuest?.(actor.userId)) return false;
    const row = this.recordByToken(id);
    const library = this.libraryFor(row);
    return (
      !!library &&
      (Policy.tierAtLeast(tier, 'admins') ||
        (library.upload.deletePolicy === 'uploader_or_admin' && row.uploadedBy === actor.userId))
    );
  }

  async deleteItem(id, actor, tier) {
    if (!this.canDelete(id, actor, tier)) throw failure('You do not have permission to delete this upload.', 403);
    const row = this.recordByToken(id);
    const directory = this.libraryFor(row).paths[0];
    const file = path.resolve(directory, row.relativePath);
    if (path.dirname(file) !== directory || /[\\/:]/.test(row.relativePath))
      throw failure('Invalid upload file path.', 400);
    let stat;
    try {
      stat = await fs.lstat(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (stat && (!stat.isFile() || stat.size !== row.sizeBytes))
      throw failure('The file no longer matches this upload.', 409);
    if (this.isPlaying(this.serverId, id)) throw failure('Stop playing this file before deleting it.', 409);
    await fs.rm(file, { force: true, maxRetries: 5, retryDelay: 50 });
    this.repo.deleteByPath(this.sourceId, row.libraryId, row.relativePath);
    this.records.delete(id);
    this.index.removeEntry(id);
    await this.registry?.flush?.();
    return { removed: true };
  }
}

module.exports = { FolderUploads };
