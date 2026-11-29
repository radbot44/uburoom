'use strict';
// @ts-check
// Attribution and deletion authority for files uploaded through uburoom into writable folders libraries.
// Files placed on disk outside uburoom have no row here and remain strictly read-only.

class FolderUploadsRepo {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db) {
    this.statements = {
      upsert: db.prepare(`INSERT OR REPLACE INTO folder_uploads(
        sourceId,libraryId,relativePath,token,title,originalName,sizeBytes,uploadedBy,uploadedAt
      ) VALUES(?,?,?,?,?,?,?,?,?)`),
      byToken: db.prepare('SELECT * FROM folder_uploads WHERE sourceId=? AND token=?'),
      byPath: db.prepare('SELECT * FROM folder_uploads WHERE sourceId=? AND libraryId=? AND relativePath=?'),
      listForSource: db.prepare('SELECT * FROM folder_uploads WHERE sourceId=?'),
      listForLibrary: db.prepare('SELECT * FROM folder_uploads WHERE sourceId=? AND libraryId=?'),
      deleteByPath: db.prepare('DELETE FROM folder_uploads WHERE sourceId=? AND libraryId=? AND relativePath=?'),
      deleteByToken: db.prepare('DELETE FROM folder_uploads WHERE sourceId=? AND token=?'),
    };
  }

  /**
   * @param {{sourceId: string, libraryId: string, relativePath: string, token: string, title: string,
   *   originalName: string, sizeBytes: number, uploadedBy: string, uploadedAt: number}} row
   */
  upsert(row) {
    return this.statements.upsert.run(
      row.sourceId,
      row.libraryId,
      row.relativePath,
      row.token,
      row.title,
      row.originalName,
      row.sizeBytes,
      row.uploadedBy,
      row.uploadedAt,
    );
  }

  /** @param {string} sourceId @param {string} token */
  byToken(sourceId, token) {
    return this.statements.byToken.get(sourceId, token);
  }

  /** @param {string} sourceId @param {string} libraryId @param {string} relativePath */
  byPath(sourceId, libraryId, relativePath) {
    return this.statements.byPath.get(sourceId, libraryId, relativePath);
  }

  /** @param {string} sourceId */
  listForSource(sourceId) {
    return this.statements.listForSource.all(sourceId);
  }

  /** @param {string} sourceId @param {string} libraryId */
  listForLibrary(sourceId, libraryId) {
    return this.statements.listForLibrary.all(sourceId, libraryId);
  }

  /** @param {string} sourceId @param {string} libraryId @param {string} relativePath */
  deleteByPath(sourceId, libraryId, relativePath) {
    return this.statements.deleteByPath.run(sourceId, libraryId, relativePath).changes;
  }

  /** @param {string} sourceId @param {string} token */
  deleteByToken(sourceId, token) {
    return this.statements.deleteByToken.run(sourceId, token).changes;
  }
}

module.exports = { FolderUploadsRepo };
