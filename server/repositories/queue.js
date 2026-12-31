'use strict';

class QueueRepo {
  constructor(db) {
    this.statements = {};
    this.statements.deleteRoomProgressByRoomId = db.prepare('DELETE FROM watch_room_progress WHERE roomId=?');
    this.statements.deleteQueueEntriesByRoomId = db.prepare('DELETE FROM watch_queue_entries WHERE roomId=?');
    this.statements.findEntry = db.prepare('SELECT * FROM watch_queue_entries WHERE id = ?');
    this.statements.findActiveByMedia = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE serverId = ? AND mediaId = ? AND state IN ('pending', 'current', 'planned') ORDER BY roomId, rank DESC",
    );
    this.statements.findCurrent = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE roomId = ? AND state = 'current'",
    );
    this.statements.findNextPending = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE roomId = ? AND state = 'pending' ORDER BY rank ASC LIMIT 1",
    );
    this.statements.findLatestHistory = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE roomId = ? AND state = 'history' ORDER BY endedAt DESC, rowid DESC LIMIT 1",
    );
    this.statements.countPending = db.prepare(
      "SELECT COUNT(*) AS count FROM watch_queue_entries WHERE roomId = ? AND state = 'pending'",
    );
    this.statements.insertQueueEntries = db.prepare(`
        INSERT INTO watch_queue_entries(id,roomId,state,rank,serverId,mediaId,type,title,parentTitle,grandparentTitle,thumb,duration,position,outcome,provenance,createdAt,startedAt,endedAt,updatedAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `);
    this.statements.listPending = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE roomId = ? AND state = 'pending' ORDER BY rank ASC",
    );
    this.insertStatement = this.statements.insertQueueEntries;
    // A watch night's own lineup (server/night-lineups.js): 'planned' entries, ranked within their night.
    this.statements.listPlanned = db.prepare('SELECT * FROM watch_queue_entries WHERE eventId = ? ORDER BY rank ASC');
    this.statements.listPlannedByRoom = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE roomId = ? AND state = 'planned' ORDER BY rank ASC",
    );
    this.statements.summarizePlanned = db.prepare(
      'SELECT COUNT(*) AS count, COALESCE(SUM(duration), 0) AS seconds FROM watch_queue_entries WHERE eventId = ?',
    );
    this.statements.plan = db.prepare("UPDATE watch_queue_entries SET state = 'planned', eventId = ? WHERE id = ?");
    this.statements.shiftPlanned = db.prepare(
      'UPDATE watch_queue_entries SET rank = rank + ?, updatedAt = ? WHERE eventId = ? AND rank >= ?',
    );
    this.statements.releasePlanned = db.prepare(
      "UPDATE watch_queue_entries SET state = 'pending', eventId = NULL, rank = rank + ?, provenance = ?, updatedAt = ? WHERE eventId = ?",
    );
    this.statements.requeueCurrent = db.prepare(`
        UPDATE watch_queue_entries
        SET state = 'pending', rank = ?, position = ?, updatedAt = ?
        WHERE id = ? AND state = 'current'
      `);
    this.statements.revealQueue = db.prepare(
      "UPDATE watch_queue_entries SET revealedAt = ? WHERE roomId = ? AND state IN ('current', 'pending') AND revealedAt IS NULL AND COALESCE(provenance, '') NOT LIKE 'mystery-night%'",
    );
    this.statements.relabelReleased = db.prepare(
      "UPDATE watch_queue_entries SET provenance = ? WHERE roomId = ? AND state IN ('current', 'pending') AND revealedAt IS NULL AND provenance = ?",
    );
    this.statements.hasUnstarted = db.prepare(
      "SELECT 1 FROM watch_queue_entries WHERE roomId = ? AND state IN ('current', 'pending') AND revealedAt IS NULL AND provenance LIKE 'mystery-night%' LIMIT 1",
    );
    this.statements.pendingSeconds = db.prepare(
      "SELECT COALESCE(SUM(duration), 0) AS seconds FROM watch_queue_entries WHERE roomId = ? AND state = 'pending'",
    );
    this.statements.listRoomProgressByRoomId = db.prepare(
      'SELECT serverId,mediaId FROM watch_room_progress WHERE roomId=?',
    );
    this.rankStatement = db.prepare('UPDATE watch_queue_entries SET rank = ?, updatedAt = ? WHERE id = ?');
    this.statements.interruptCurrent = db.prepare(`
          UPDATE watch_queue_entries
          SET state = 'history', rank = NULL, position = ?, outcome = 'interrupted', endedAt = ?, updatedAt = ?,
              uploadState = CASE WHEN ? AND uploadState IS NULL THEN 'interrupted' ELSE uploadState END
          WHERE id = ?
        `);
    this.statements.skipPending = db.prepare(`
          UPDATE watch_queue_entries
          SET state = 'history', rank = NULL, outcome = 'skipped', endedAt = ?, updatedAt = ?
          WHERE roomId = ? AND state = 'pending'
        `);
    this.statements.listPendingIds = db.prepare(
      "SELECT id FROM watch_queue_entries WHERE roomId = ? AND state = 'pending' ORDER BY rank ASC",
    );
    this.statements.pendingRanks = db.prepare(
      "SELECT rank FROM watch_queue_entries WHERE roomId=? AND serverId=? AND mediaId=? AND state='pending' ORDER BY rank LIMIT 101",
    );
    this.statements.deleteQueueEntriesById = db.prepare('DELETE FROM watch_queue_entries WHERE id = ?');
    this.statements.closeRankGap = db.prepare(
      "UPDATE watch_queue_entries SET rank = rank - 1, updatedAt = ? WHERE roomId = ? AND state = 'pending' AND rank > ?",
    );
    this.statements.clearPending = db.prepare("DELETE FROM watch_queue_entries WHERE roomId = ? AND state = 'pending'");
    this.statements.skipBefore = db.prepare(`
          UPDATE watch_queue_entries
          SET state = 'history', rank = NULL, outcome = 'skipped', endedAt = ?, updatedAt = ?
          WHERE roomId = ? AND state = 'pending' AND rank < ?
        `);
    this.statements.shiftRanksAfter = db.prepare(`
          UPDATE watch_queue_entries
          SET rank = rank - ?, updatedAt = ?
          WHERE roomId = ? AND state = 'pending' AND rank > ?
        `);
    this.statements.closeSuccessorGap = db.prepare(`
          UPDATE watch_queue_entries
          SET rank = rank - 1, updatedAt = ?
          WHERE roomId = ? AND state = 'pending' AND rank > ?
        `);
    // An occurrence's accepted start reveals it once (server/room-mystery.js).
    this.statements.reveal = db.prepare(
      'UPDATE watch_queue_entries SET revealedAt=? WHERE id=? AND (revealedAt IS NULL OR revealedAt=1)',
    );
    this.statements.startEntry = db.prepare(`
        UPDATE watch_queue_entries
        SET state = 'current', rank = NULL, startedAt = ?, updatedAt = ?
        WHERE id = ?
      `);
    this.statements.completeCurrent = db.prepare(`
        UPDATE watch_queue_entries
        SET state = 'history', rank = NULL, position = duration, outcome = 'completed', endedAt = ?, updatedAt = ?
        WHERE id = ?
      `);
    this.statements.insertRoomProgress = db.prepare('INSERT OR IGNORE INTO watch_room_progress VALUES(?,?,?)');
    this.statements.endCurrent = db.prepare(`
          UPDATE watch_queue_entries
          SET state = 'history', rank = NULL, position = ?, outcome = ?, endedAt = ?, updatedAt = ?
          WHERE id = ?
        `);
    this.statements.startSuccessor = db.prepare(`
          UPDATE watch_queue_entries
          SET state = 'current', rank = NULL, startedAt = ?, updatedAt = ?
          WHERE id = ?
        `);
    this.statements.updateQueueEntriesSetRankUpdatedAtByRoomIdState = db.prepare(`
          UPDATE watch_queue_entries
          SET rank = rank - 1, updatedAt = ?
          WHERE roomId = ? AND state = 'pending'
        `);
    this.statements.updateQueueEntriesSetPositionUpdatedAtById = db.prepare(
      'UPDATE watch_queue_entries SET position = 0, updatedAt = ? WHERE id = ?',
    );
    this.statements.listHistory = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE roomId = ? AND state = 'history' ORDER BY endedAt DESC, rowid DESC",
    );
    this.statements.shiftPendingRanks = db.prepare(
      "UPDATE watch_queue_entries SET rank = rank + ?, updatedAt = ? WHERE roomId = ? AND state = 'pending'",
    );
    this.deleteStatement = this.statements.deleteQueueEntriesById;
    this.statements.clearHistory = db.prepare("DELETE FROM watch_queue_entries WHERE roomId = ? AND state = 'history'");
    this.statements.updateQueueEntriesSetPositionUpdatedAtByRoomIdState = db.prepare(
      "UPDATE watch_queue_entries SET position = ?, updatedAt = ? WHERE roomId = ? AND state = 'current'",
    );
    this.statements.updateCurrentDuration = db.prepare(
      "UPDATE watch_queue_entries SET duration = ?, updatedAt = ? WHERE roomId = ? AND state = 'current' AND mediaId = ?",
    );
    this.statements.pagePending = db.prepare(
      "SELECT * FROM watch_queue_entries WHERE roomId = ? AND state = 'pending' ORDER BY rank ASC LIMIT ? OFFSET ?",
    );
    this.statements.lineupSeconds = db.prepare(
      "SELECT COALESCE(SUM(duration), 0) AS seconds FROM watch_queue_entries WHERE roomId = ? AND state IN ('current', 'pending')",
    );
    // What someone may read of a room's past, by how much is hidden from them (RoomMystery.hiding): at 1, all
    // but a Mystery night's titles that never started; at 2, only what has started or was public before.
    const readable =
      "? < CASE WHEN revealedAt IS NOT NULL THEN 3 WHEN provenance LIKE 'mystery-night%' THEN 1 ELSE 2 END";
    // Apply the same visibility rule before both counting and paging. Keep the curators'
    // count index-only for room snapshots that do not need to inspect revealedAt.
    const history = "FROM watch_queue_entries WHERE roomId = ? AND state = 'history'";
    const revealed = history + ' AND ' + readable;
    const page = 'ORDER BY endedAt DESC, rowid DESC LIMIT ? OFFSET ?';
    this.statements.pageHistory = db.prepare(`SELECT * ${history} ${page}`);
    this.statements.pageRevealedHistory = db.prepare(`SELECT * ${revealed} ${page}`);
    this.statements.countHistory = db.prepare(`SELECT COUNT(*) AS count ${history}`);
    this.statements.countRevealedHistory = db.prepare(`SELECT COUNT(*) AS count ${revealed}`);
    this.statements.countPendingSummary = db.prepare(
      "SELECT COUNT(*) AS c FROM watch_queue_entries WHERE roomId = ? AND state = 'pending'",
    );
    this.statements.trimHistory = db.prepare(`
      DELETE FROM watch_queue_entries
      WHERE roomId = ? AND state = 'history' AND id NOT IN (
        SELECT id FROM watch_queue_entries WHERE roomId = ? AND state = 'history' ORDER BY endedAt DESC, rowid DESC LIMIT ?
      )
    `);
    this.statements.listOverHistoryLimit = db.prepare(
      "SELECT roomId FROM watch_queue_entries WHERE state='history' GROUP BY roomId HAVING COUNT(*)>?",
    );
    this.statements.listProgress = db.prepare(
      `SELECT serverId, mediaId, position, duration, outcome FROM watch_queue_entries WHERE roomId = ? AND ${readable} AND state IN ('current', 'history') ORDER BY updatedAt ASC`,
    );
    this.statements.libraryProgress = db.prepare(`
      SELECT serverId, mediaId, position, duration, outcome FROM (
        SELECT serverId, mediaId, position, duration, outcome,
               row_number() OVER (PARTITION BY serverId, mediaId ORDER BY updatedAt DESC, rowid DESC) AS latest
        FROM watch_queue_entries
        WHERE roomId = ? AND ${readable} AND state IN ('current', 'history') AND (serverId, mediaId) IN
          (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
      ) WHERE latest = 1
    `);
    this.statements.libraryContinue = db.prepare(`
      SELECT serverId, mediaId, position, duration, outcome FROM (
        SELECT serverId, mediaId, position, duration, outcome, endedAt, rowid AS occurrence,
               row_number() OVER (PARTITION BY serverId, mediaId ORDER BY endedAt DESC, rowid DESC) AS latest
        FROM watch_queue_entries WHERE roomId = ? AND ${readable} AND state = 'history'
      ) WHERE latest = 1 AND outcome IS NOT 'completed' AND position >= 10
        AND (duration = 0 OR position <= duration * 0.92)
      ORDER BY endedAt DESC, occurrence DESC LIMIT 10
    `);
  }
  deleteRoomProgressByRoomId(...values) {
    return this.statements.deleteRoomProgressByRoomId.run(...values);
  }
  deleteQueueEntriesByRoomId(...values) {
    return this.statements.deleteQueueEntriesByRoomId.run(...values);
  }
  findEntry(...values) {
    return this.statements.findEntry.get(...values);
  }
  reveal(id, at) {
    return this.statements.reveal.run(at, id);
  }
  findCurrent(...values) {
    return this.statements.findCurrent.get(...values);
  }
  findNextPending(...values) {
    return this.statements.findNextPending.get(...values);
  }
  findLatestHistory(...values) {
    return this.statements.findLatestHistory.get(...values);
  }
  countPending(...values) {
    return this.statements.countPending.get(...values);
  }
  insertQueueEntries(...values) {
    return this.statements.insertQueueEntries.run(...values);
  }
  listPending(...values) {
    return this.statements.listPending.all(...values);
  }
  listPlanned(eventId) {
    return this.statements.listPlanned.all(eventId);
  }
  listPlannedByRoom(roomId) {
    return this.statements.listPlannedByRoom.all(roomId);
  }
  /** @returns {{count: number, seconds: number}} */
  summarizePlanned(eventId) {
    return this.statements.summarizePlanned.get(eventId);
  }
  plan(id, eventId) {
    return this.statements.plan.run(eventId, id);
  }
  shiftPlanned(eventId, from, by, at) {
    return this.statements.shiftPlanned.run(by, at, eventId, from);
  }
  releasePlanned(eventId, startRank, provenance, at) {
    return this.statements.releasePlanned.run(startRank, provenance, at, eventId);
  }
  /** Marks the videos one night released as a Mystery's, or no longer a Mystery's. */
  relabelReleased(roomId, from, to) {
    return this.statements.relabelReleased.run(to, roomId, from);
  }
  /** Whether a room's queue still holds a title from a Mystery night that has not started. */
  hasUnstarted(roomId) {
    return !!this.statements.hasUnstarted.get(roomId);
  }
  requeueCurrent(id, { rank, position, at }) {
    return this.statements.requeueCurrent.run(rank, position, at, id);
  }
  /** Makes a queue public as it stands, except for a Mystery night's titles. */
  revealQueue(roomId, mark) {
    return this.statements.revealQueue.run(mark, roomId);
  }
  pendingSeconds(roomId) {
    return this.statements.pendingSeconds.get(roomId).seconds;
  }
  listRoomProgressByRoomId(...values) {
    return this.statements.listRoomProgressByRoomId.all(...values);
  }
  findActiveByMedia(...values) {
    return this.statements.findActiveByMedia.all(...values);
  }
  interruptCurrent(position, endedAt, updatedAt, id, { lostUpload = false } = {}) {
    return this.statements.interruptCurrent.run(position, endedAt, updatedAt, Number(lostUpload), id);
  }
  skipPending(...values) {
    return this.statements.skipPending.run(...values);
  }
  listPendingIds(...values) {
    return this.statements.listPendingIds.all(...values);
  }
  pendingRanks(...values) {
    return this.statements.pendingRanks.all(...values).map(row => row.rank);
  }
  deleteQueueEntriesById(...values) {
    return this.statements.deleteQueueEntriesById.run(...values);
  }
  closeRankGap(...values) {
    return this.statements.closeRankGap.run(...values);
  }
  clearPending(...values) {
    return this.statements.clearPending.run(...values);
  }
  skipBefore(...values) {
    return this.statements.skipBefore.run(...values);
  }
  shiftRanksAfter(...values) {
    return this.statements.shiftRanksAfter.run(...values);
  }
  closeSuccessorGap(...values) {
    return this.statements.closeSuccessorGap.run(...values);
  }
  startEntry(...values) {
    return this.statements.startEntry.run(...values);
  }
  completeCurrent(...values) {
    return this.statements.completeCurrent.run(...values);
  }
  insertRoomProgress(...values) {
    return this.statements.insertRoomProgress.run(...values);
  }
  endCurrent(...values) {
    return this.statements.endCurrent.run(...values);
  }
  startSuccessor(...values) {
    return this.statements.startSuccessor.run(...values);
  }
  updateQueueEntriesSetRankUpdatedAtByRoomIdState(...values) {
    return this.statements.updateQueueEntriesSetRankUpdatedAtByRoomIdState.run(...values);
  }
  updateQueueEntriesSetPositionUpdatedAtById(...values) {
    return this.statements.updateQueueEntriesSetPositionUpdatedAtById.run(...values);
  }
  listHistory(...values) {
    return this.statements.listHistory.all(...values);
  }
  shiftPendingRanks(...values) {
    return this.statements.shiftPendingRanks.run(...values);
  }
  clearHistory(...values) {
    return this.statements.clearHistory.run(...values);
  }
  updateQueueEntriesSetPositionUpdatedAtByRoomIdState(...values) {
    return this.statements.updateQueueEntriesSetPositionUpdatedAtByRoomIdState.run(...values);
  }
  updateCurrentDuration(...values) {
    return this.statements.updateCurrentDuration.run(...values);
  }
  pagePending(...values) {
    return this.statements.pagePending.all(...values);
  }
  lineupSeconds(roomId) {
    return this.statements.lineupSeconds.get(roomId).seconds;
  }
  pageHistory(roomId, limit, offset, hiding = 0) {
    return hiding
      ? this.statements.pageRevealedHistory.all(roomId, hiding, limit, offset)
      : this.statements.pageHistory.all(roomId, limit, offset);
  }
  countHistory(roomId, hiding = 0) {
    return hiding ? this.statements.countRevealedHistory.get(roomId, hiding) : this.statements.countHistory.get(roomId);
  }
  countPendingSummary(...values) {
    return this.statements.countPendingSummary.get(...values);
  }
  trimHistory(...values) {
    return this.statements.trimHistory.run(...values);
  }
  listOverHistoryLimit(...values) {
    return this.statements.listOverHistoryLimit.all(...values);
  }
  // `hiding` leaves out occurrences a Mystery still hides from the asker.
  listProgress(roomId, hiding = 0) {
    return this.statements.listProgress.all(roomId, hiding);
  }
  libraryProgress(roomId, items, hiding = 0) {
    return this.statements.libraryProgress.all(roomId, hiding, JSON.stringify(items));
  }
  libraryContinue(roomId, hiding = 0) {
    return this.statements.libraryContinue.all(roomId, hiding);
  }
}
module.exports = { QueueRepo };
