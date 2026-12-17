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
  constructor({ sourceId, serverId, libraries, index, registry, withdrawMedia }) {
    this.sourceId = sourceId;
    this.serverId = serverId;
    this.libraries = libraries;
    this.index = index;
    this.registry = registry;
    this.withdrawMedia = withdrawMedia;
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

  /** The identities rooms queue this upload under. @param {string} id */
  identities(id) {
    return [{ serverId: this.serverId, mediaId: id }];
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
    // Stop offering it, let every room go of it (a room playing it ends it as interrupted),
    // then delete it. The right to delete the file outranks each room's playback permissions.
    this.records.delete(id);
    this.index.removeEntry(id);
    await this.withdrawMedia?.([{ serverId: this.serverId, mediaId: id }], {
      reason: (actor?.name ? actor.name : 'Someone') + ' deleted this video.',
      actor,
      title: row.title,
    });
    try {
      await fs.rm(file, { force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      // Still on disk (Windows refuses while anything has it open): list it again, so it can be retried.
      this.records.set(id, row);
      await this.index.refresh(true).catch(() => {});
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      throw failure('This file is in use, so it was not deleted. Try again in a moment.', 409);
    }
    this.repo.deleteByPath(this.sourceId, row.libraryId, row.relativePath);
    await this.registry?.flush?.();
    return { removed: true };
  }
}

module.exports = { FolderUploads };
