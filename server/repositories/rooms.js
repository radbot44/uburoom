'use strict';

class RoomsRepo {
  deleteRoomEventsByRoomId(...values) {
    return this.statements.deleteRoomEventsByRoomId.run(...values);
  }
  constructor(db) {
    this.statements = {};
    this.statements.deleteRoomEventsByRoomId = db.prepare('DELETE FROM watch_room_events WHERE roomId=?');
    this.statements.exists = db.prepare('SELECT 1 FROM watch_rooms WHERE id=?');
    this.slugStatement = db.prepare('SELECT id FROM watch_rooms WHERE slug=?');
    this.statements.inviteCodeExists = db.prepare('SELECT 1 FROM watch_rooms WHERE inviteCode=?');
    this.statements.findRoom = db.prepare('SELECT * FROM watch_rooms WHERE id=?');
    this.statements.listRoomHostsByRoomId = db.prepare(
      'SELECT userId FROM watch_room_hosts WHERE roomId=? ORDER BY userId',
    );
    this.statements.listRoomInvitesByRoomId = db.prepare(
      'SELECT userId FROM watch_room_invites WHERE roomId=? ORDER BY createdAt',
    );
    this.statements.findRoomsBySlugId = db.prepare('SELECT id FROM watch_rooms WHERE slug=? OR id=?');
    this.statements.count = db.prepare('SELECT COUNT(*) AS n FROM watch_rooms');
    this.statements.insertRooms = db.prepare(
      'INSERT INTO watch_rooms(id,creatorId,name,slug,ubumfaWord,visibility,revision,checkpointRevision,queueRevision,createdAt,updatedAt,permissions,bookmark,autoplay,lastAccessedAt,keepEmpty,maxMembers,inviteCode,allowGuests) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    this.statements.listRooms = db.prepare('SELECT id FROM watch_rooms ORDER BY lastAccessedAt DESC,id');
    this.statements.findByInviteCode = db.prepare(
      'SELECT id,name,allowGuests,mystery FROM watch_rooms WHERE inviteCode=?',
    );
    this.statements.insertRoomInvites = db.prepare('INSERT OR IGNORE INTO watch_room_invites VALUES(?,?,?)');
    this.statements.findRoomInviteBlocksByRoomIdSubject = db.prepare(
      'SELECT 1 FROM watch_room_invite_blocks WHERE roomId=? AND subject=?',
    );
    this.statements.insertRoomInviteBlocks = db.prepare('INSERT OR IGNORE INTO watch_room_invite_blocks VALUES(?,?,?)');
    this.statements.deleteRoomInvitesByRoomIdUserId = db.prepare(
      'DELETE FROM watch_room_invites WHERE roomId=? AND userId=?',
    );
    this.statements.deleteRoomHostGrantsByRoomIdProviderSubject = db.prepare(
      'DELETE FROM watch_room_host_grants WHERE roomId=? AND provider=? AND subject=?',
    );
    this.statements.insertRoomHosts = db.prepare('INSERT OR IGNORE INTO watch_room_hosts VALUES(?,?)');
    this.statements.insertRoomHostGrants = db.prepare(
      'INSERT OR IGNORE INTO watch_room_host_grants VALUES(?,?,?,?,?,?)',
    );
    this.statements.updateRoomsSetKeepEmptyById = db.prepare(
      'UPDATE watch_rooms SET keepEmpty=?,untidied=0,lastAccessedAt=MAX(lastAccessedAt,?) WHERE id=?',
    );
    this.statements.updateRoomsSetMaxMembersById = db.prepare('UPDATE watch_rooms SET maxMembers=? WHERE id=?');
    this.statements.setPauseOnBuffering = db.prepare('UPDATE watch_rooms SET pauseOnBuffering=? WHERE id=?');
    this.statements.setMystery = db.prepare('UPDATE watch_rooms SET mystery=? WHERE id=?');
    this.statements.updateRoomsSetAutoplayById = db.prepare('UPDATE watch_rooms SET autoplay=? WHERE id=?');
    this.statements.listHosts = db.prepare('SELECT userId FROM watch_room_hosts WHERE roomId=?');
    this.statements.deleteRoomHostsByRoomIdUserId = db.prepare(
      'DELETE FROM watch_room_hosts WHERE roomId=? AND userId=?',
    );
    this.statements.updateRoomsSetInviteCodeById = db.prepare('UPDATE watch_rooms SET inviteCode=? WHERE id=?');
    this.statements.deleteRoomInviteBlocksByRoomId = db.prepare('DELETE FROM watch_room_invite_blocks WHERE roomId=?');
    this.statements.updateRoomsSetAllowGuestsById = db.prepare('UPDATE watch_rooms SET allowGuests=? WHERE id=?');
    this.statements.updateRoomsSetBookmarkCheckpointRevisionById = db.prepare(
      'UPDATE watch_rooms SET bookmark=NULL,checkpointRevision=checkpointRevision+1 WHERE id=?',
    );
    this.statements.deleteRoomHostGrantsByRoomId = db.prepare('DELETE FROM watch_room_host_grants WHERE roomId=?');
    this.statements.deleteRoomInvitesByRoomId = db.prepare('DELETE FROM watch_room_invites WHERE roomId=?');
    this.statements.deleteRoomHostsByRoomId = db.prepare('DELETE FROM watch_room_hosts WHERE roomId=?');
    this.statements.deleteRoomsById = db.prepare('DELETE FROM watch_rooms WHERE id=?');
    this.statements.updateRoomsSetCreatorIdNameSlugVisibilityPermissionsRevisionUpdatedAtLastAccessedAtById =
      db.prepare(
        'UPDATE watch_rooms SET creatorId=?,name=?,slug=?,visibility=?,permissions=?,revision=revision+1,updatedAt=?,lastAccessedAt=? WHERE id=?',
      );
    this.statements.listRoomHostGrantsByRoomId = db.prepare(
      'SELECT provider,subject,name FROM watch_room_host_grants WHERE roomId=? ORDER BY name,provider,subject',
    );
    this.statements.listRoomHostGrantsByUserIdVerified = db.prepare(
      'SELECT g.* FROM watch_room_host_grants g JOIN identities i ON i.provider=g.provider AND i.subject=g.subject WHERE i.userId=? AND i.verified=1',
    );
    this.statements.updateRoomsSetRevisionById = db.prepare('UPDATE watch_rooms SET revision=revision+1 WHERE id=?');
    this.statements.updateRoomsSetLastAccessedAtById = db.prepare(
      'UPDATE watch_rooms SET lastAccessedAt=MAX(lastAccessedAt,?) WHERE id=?',
    );
    this.statements.updateRoomsSetBookmarkCheckpointRevisionUpdatedAtById = db.prepare(
      'UPDATE watch_rooms SET bookmark=?,checkpointRevision=checkpointRevision+1,updatedAt=? WHERE id=?',
    );
    this.statements.updateRoomsSetQueueRevisionUpdatedAtLastAccessedAtById = db.prepare(
      'UPDATE watch_rooms SET queueRevision = queueRevision + 1, updatedAt = ?, lastAccessedAt = ? WHERE id = ?',
    );
    this.statements.updateRoomsSetAutoplayRevisionUpdatedAtLastAccessedAtById = db.prepare(
      'UPDATE watch_rooms SET autoplay = ?, revision = revision + 1, updatedAt = ?, lastAccessedAt = ? WHERE id = ?',
    );
    this.statements.clearBookmark = db.prepare(
      'UPDATE watch_rooms SET bookmark = NULL, checkpointRevision = checkpointRevision + 1 WHERE id = ?',
    );
    this.statements.clearQueueBookmark = db.prepare(`
        UPDATE watch_rooms
        SET bookmark = NULL, checkpointRevision = checkpointRevision + 1, queueRevision = queueRevision + 1, updatedAt = ?
        WHERE id = ?
      `);
    this.statements.saveQueueBookmark = db.prepare(`
          UPDATE watch_rooms
          SET bookmark = ?, checkpointRevision = checkpointRevision + 1, queueRevision = queueRevision + 1, updatedAt = ?
          WHERE id = ?
        `);
    this.statements.savePositionBookmark = db.prepare(
      'UPDATE watch_rooms SET bookmark = ?, checkpointRevision = checkpointRevision + 1, updatedAt = ? WHERE id = ?',
    );
    this.statements.findQueueSettings = db.prepare('SELECT queueRevision,autoplay FROM watch_rooms WHERE id = ?');
    this.statements.updateRoomsSetQueueRevisionById = db.prepare(
      'UPDATE watch_rooms SET queueRevision=queueRevision+1 WHERE id=?',
    );
    this.statements.listRoomsByLiveState = db.prepare('SELECT id FROM watch_rooms WHERE liveState IS NOT NULL');
    this.statements.clearLiveState = db.prepare('UPDATE watch_rooms SET liveState=NULL WHERE id=?');
    this.statements.listRoomsByLastAccessedAt = db.prepare(
      'SELECT id FROM watch_rooms WHERE lastAccessedAt<=? ORDER BY lastAccessedAt,id',
    );
    this.statements.listTemporaryRooms = db.prepare(
      'SELECT id FROM watch_rooms WHERE keepEmpty=0 AND untidied=0 AND lastAccessedAt<=?',
    );
    this.statements.findRoomByName = db.prepare('SELECT 1 FROM watch_rooms WHERE name=? COLLATE NOCASE AND id<>?');
    this.statements.updateRoomsSetCreatorIdById = db.prepare('UPDATE watch_rooms SET creatorId=? WHERE id=?');
    this.statements.updateRoomsApplyDefaultRoomRules = db.prepare(
      "UPDATE watch_rooms SET visibility='public',keepEmpty=1 WHERE id=? AND (visibility<>'public' OR keepEmpty<>1)",
    );
    this.statements.resetRoom = db.prepare(
      "UPDATE watch_rooms SET bookmark=NULL,checkpointRevision=checkpointRevision+1,queueRevision=queueRevision+1,revision=revision+1,autoplay=1,liveState=NULL,maxMembers=NULL,pauseOnBuffering=NULL,mystery=0,permissions=?,name=?,slug=?,visibility='public',inviteCode=?,allowGuests=0 WHERE id=?",
    );
    this.statements.saveLiveState = db.prepare('UPDATE watch_rooms SET liveState=? WHERE id=?');
    this.statements.findRoomEventsById = db.prepare('SELECT * FROM watch_room_events WHERE id=?');
    // A night that never started keeps its room, and its place there, while it still has videos to play.
    const planned =
      "(state='scheduled' AND EXISTS(SELECT 1 FROM watch_queue_entries WHERE eventId=watch_room_events.id))";
    const standing = `(end>? OR ${planned}) AND state IN ('scheduled','active','canceling')`;
    this.statements.listRoomEventsByRoomIdEnd = db.prepare(
      `SELECT * FROM watch_room_events WHERE roomId=? AND ${standing} ORDER BY start,id`,
    );
    this.statements.findRoomEventsByRoomIdEnd = db.prepare(
      `SELECT 1 FROM watch_room_events WHERE roomId=? AND ${standing} LIMIT 1`,
    );
    this.statements.insertRoomEvents =
      db.prepare(`INSERT INTO watch_room_events(id,roomId,creatorId,title,description,start,end,timeZone,state,createdAt,updatedAt,discord,mystery,cardTarget,autoPublishActorId) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description,start=excluded.start,end=excluded.end,timeZone=excluded.timeZone,
      state=excluded.state,updatedAt=excluded.updatedAt,discord=excluded.discord,mystery=excluded.mystery,cardTarget=excluded.cardTarget,autoPublishActorId=excluded.autoPublishActorId`);
    this.statements.deleteRoomEventsById = db.prepare('DELETE FROM watch_room_events WHERE id=?');
    this.statements.listRoomEventsByEndState = db.prepare(
      "SELECT * FROM watch_room_events WHERE end>? AND state IN ('scheduled','active') ORDER BY start,id",
    );
    this.statements.listRoomEventsByEnd = db.prepare(
      `SELECT id,roomId FROM watch_room_events WHERE end<=? AND (discord IS NOT NULL OR NOT ${planned})`,
    );
    this.statements.listRoomEventsByDiscordEnd = db.prepare(
      "SELECT DISTINCT roomId FROM watch_room_events WHERE discord IS NOT NULL AND end>? AND state IN ('scheduled','active','canceling')",
    );
    this.statements.findPublicationById = db.prepare('SELECT * FROM watch_discord_publications WHERE id=?');
    this.statements.findPublicationByEventId = db.prepare(
      "SELECT * FROM watch_discord_publications WHERE kind='event' AND eventId=?",
    );
    this.statements.findCardPublicationByRoomId = db.prepare(
      "SELECT * FROM watch_discord_publications WHERE kind='card' AND roomId=?",
    );
    this.statements.listPublicationsByRoomId = db.prepare('SELECT * FROM watch_discord_publications WHERE roomId=?');
    this.statements.listPublicationsByRemote = db.prepare(
      'SELECT * FROM watch_discord_publications WHERE remoteGuildId=? AND remoteId=?',
    );
    this.statements.listPendingPublications = db.prepare(
      'SELECT * FROM watch_discord_publications WHERE pendingOp IS NOT NULL AND nextRetryAt<=? ORDER BY nextRetryAt ASC',
    );
    this.statements.listAllPublications = db.prepare('SELECT * FROM watch_discord_publications');
    this.statements.upsertPublication = db.prepare(
      `INSERT INTO watch_discord_publications(id,kind,roomId,eventId,actorId,state,remoteGuildId,remoteId,intended,confirmed,previous,lastVersion,coverKey,pendingOp,attempts,nextRetryAt,lastError,updatedAt)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET roomId=excluded.roomId,eventId=excluded.eventId,actorId=excluded.actorId,state=excluded.state,
       remoteGuildId=excluded.remoteGuildId,remoteId=excluded.remoteId,intended=excluded.intended,confirmed=excluded.confirmed,
       previous=excluded.previous,lastVersion=excluded.lastVersion,coverKey=excluded.coverKey,pendingOp=excluded.pendingOp,
       attempts=excluded.attempts,nextRetryAt=excluded.nextRetryAt,lastError=excluded.lastError,updatedAt=excluded.updatedAt`,
    );
    this.statements.deletePublicationById = db.prepare('DELETE FROM watch_discord_publications WHERE id=?');
    this.statements.updateRoomEventsAutoPublishActorOnMerge = db.prepare(
      'UPDATE watch_room_events SET autoPublishActorId=? WHERE autoPublishActorId=?',
    );
    this.statements.updatePublicationsActorOnMerge = db.prepare(
      'UPDATE watch_discord_publications SET actorId=? WHERE actorId=?',
    );
    this.statements.findReceipt = db.prepare(
      'SELECT * FROM watch_request_receipts WHERE actorId=? AND requestId=? AND expiresAt>?',
    );
    this.statements.insertReceipt = db.prepare(
      'INSERT INTO watch_request_receipts(actorId,requestId,operation,fingerprint,result,createdAt,expiresAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(actorId,requestId) DO UPDATE SET operation=excluded.operation,fingerprint=excluded.fingerprint,result=excluded.result,createdAt=excluded.createdAt,expiresAt=excluded.expiresAt WHERE watch_request_receipts.expiresAt<=excluded.createdAt',
    );
    this.statements.pruneReceipts = db.prepare('DELETE FROM watch_request_receipts WHERE expiresAt<=?');
    this.statements.moveReceiptsOnMerge = db.prepare(
      'UPDATE OR IGNORE watch_request_receipts SET actorId=? WHERE actorId=?',
    );
    this.statements.deleteReceiptsByActorId = db.prepare('DELETE FROM watch_request_receipts WHERE actorId=?');
    this.statements.copyRoomInvitesOnMerge = db.prepare(
      'INSERT OR IGNORE INTO watch_room_invites(roomId,userId,createdAt) SELECT roomId,?,createdAt FROM watch_room_invites WHERE userId=?',
    );
    this.statements.deleteRoomInvitesByUserId = db.prepare('DELETE FROM watch_room_invites WHERE userId=?');
    this.statements.copyRoomHostsOnMerge = db.prepare(
      'INSERT OR IGNORE INTO watch_room_hosts(roomId,userId) SELECT roomId,? FROM watch_room_hosts WHERE userId=? AND roomId NOT IN (SELECT id FROM watch_rooms WHERE creatorId=?)',
    );
    this.statements.deleteRoomHostsByUserId = db.prepare('DELETE FROM watch_room_hosts WHERE userId=?');
    this.statements.copyRoomInviteBlocksOnMerge = db.prepare(
      'INSERT OR IGNORE INTO watch_room_invite_blocks(roomId,subject,createdAt) SELECT roomId,?,createdAt FROM watch_room_invite_blocks WHERE subject=?',
    );
    this.statements.deleteRoomInviteBlocksBySubject = db.prepare(
      'DELETE FROM watch_room_invite_blocks WHERE subject=?',
    );
    this.statements.updateRoomsCreatorIdOnMerge = db.prepare('UPDATE watch_rooms SET creatorId=? WHERE creatorId=?');
    this.statements.deleteDuplicateCreatorHosts = db.prepare(
      'DELETE FROM watch_room_hosts WHERE userId=? AND roomId IN (SELECT id FROM watch_rooms WHERE creatorId=?)',
    );
    this.statements.updateRoomEventsCreatorIdOnMerge = db.prepare(
      'UPDATE watch_room_events SET creatorId=? WHERE creatorId=?',
    );
    this.statements.updateRoomHostGrantsIssuerIdOnMerge = db.prepare(
      'UPDATE watch_room_host_grants SET issuerId=? WHERE issuerId=?',
    );
    this.statements.listRoomJournal = db.prepare(
      'SELECT seq, at, entry FROM (SELECT seq, at, entry FROM watch_room_journal WHERE roomId=? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC',
    );
    this.statements.insertRoomJournalEntry = db.prepare(
      'INSERT OR REPLACE INTO watch_room_journal(roomId,seq,at,entry) VALUES(?,?,?,?)',
    );
    this.statements.deleteRoomJournalEntry = db.prepare('DELETE FROM watch_room_journal WHERE roomId=? AND seq=?');
    this.statements.trimRoomJournal = db.prepare('DELETE FROM watch_room_journal WHERE roomId=? AND seq<=?');
    this.statements.deleteRoomJournalByRoomId = db.prepare('DELETE FROM watch_room_journal WHERE roomId=?');
  }
  exists(...values) {
    return this.statements.exists.get(...values);
  }
  inviteCodeExists(...values) {
    return this.statements.inviteCodeExists.get(...values);
  }
  findRoom(...values) {
    return this.statements.findRoom.get(...values);
  }
  listRoomHostsByRoomId(...values) {
    return this.statements.listRoomHostsByRoomId.all(...values);
  }
  listRoomInvitesByRoomId(...values) {
    return this.statements.listRoomInvitesByRoomId.all(...values);
  }
  findRoomsBySlugId(...values) {
    return this.statements.findRoomsBySlugId.get(...values);
  }
  count(...values) {
    return this.statements.count.get(...values);
  }
  insertRooms(...values) {
    return this.statements.insertRooms.run(...values);
  }
  listRooms(...values) {
    return this.statements.listRooms.all(...values);
  }
  findByInviteCode(...values) {
    return this.statements.findByInviteCode.get(...values);
  }
  insertRoomInvites(...values) {
    return this.statements.insertRoomInvites.run(...values);
  }
  findRoomInviteBlocksByRoomIdSubject(...values) {
    return this.statements.findRoomInviteBlocksByRoomIdSubject.get(...values);
  }
  insertRoomInviteBlocks(...values) {
    return this.statements.insertRoomInviteBlocks.run(...values);
  }
  deleteRoomInvitesByRoomIdUserId(...values) {
    return this.statements.deleteRoomInvitesByRoomIdUserId.run(...values);
  }
  deleteRoomHostGrantsByRoomIdProviderSubject(...values) {
    return this.statements.deleteRoomHostGrantsByRoomIdProviderSubject.run(...values);
  }
  insertRoomHosts(...values) {
    return this.statements.insertRoomHosts.run(...values);
  }
  insertRoomHostGrants(...values) {
    return this.statements.insertRoomHostGrants.run(...values);
  }
  updateRoomsSetKeepEmptyById(...values) {
    return this.statements.updateRoomsSetKeepEmptyById.run(...values);
  }
  updateRoomsSetMaxMembersById(...values) {
    return this.statements.updateRoomsSetMaxMembersById.run(...values);
  }
  updateRoomsSetAutoplayById(...values) {
    return this.statements.updateRoomsSetAutoplayById.run(...values);
  }
  listHosts(...values) {
    return this.statements.listHosts.all(...values);
  }
  deleteRoomHostsByRoomIdUserId(...values) {
    return this.statements.deleteRoomHostsByRoomIdUserId.run(...values);
  }
  updateRoomsSetInviteCodeById(...values) {
    return this.statements.updateRoomsSetInviteCodeById.run(...values);
  }
  deleteRoomInviteBlocksByRoomId(...values) {
    return this.statements.deleteRoomInviteBlocksByRoomId.run(...values);
  }
  updateRoomsSetAllowGuestsById(...values) {
    return this.statements.updateRoomsSetAllowGuestsById.run(...values);
  }
  updateRoomsSetBookmarkCheckpointRevisionById(...values) {
    return this.statements.updateRoomsSetBookmarkCheckpointRevisionById.run(...values);
  }
  deleteRoomHostGrantsByRoomId(...values) {
    return this.statements.deleteRoomHostGrantsByRoomId.run(...values);
  }
  deleteRoomInvitesByRoomId(...values) {
    return this.statements.deleteRoomInvitesByRoomId.run(...values);
  }
  deleteRoomHostsByRoomId(...values) {
    return this.statements.deleteRoomHostsByRoomId.run(...values);
  }
  deleteRoomsById(...values) {
    return this.statements.deleteRoomsById.run(...values);
  }
  updateRoomsSetCreatorIdNameSlugVisibilityPermissionsRevisionUpdatedAtLastAccessedAtById(...values) {
    return this.statements.updateRoomsSetCreatorIdNameSlugVisibilityPermissionsRevisionUpdatedAtLastAccessedAtById.run(
      ...values,
    );
  }
  listRoomHostGrantsByRoomId(...values) {
    return this.statements.listRoomHostGrantsByRoomId.all(...values);
  }
  listRoomHostGrantsByUserIdVerified(...values) {
    return this.statements.listRoomHostGrantsByUserIdVerified.all(...values);
  }
  updateRoomsSetRevisionById(...values) {
    return this.statements.updateRoomsSetRevisionById.run(...values);
  }
  updateRoomsSetLastAccessedAtById(...values) {
    return this.statements.updateRoomsSetLastAccessedAtById.run(...values);
  }
  updateRoomsSetBookmarkCheckpointRevisionUpdatedAtById(...values) {
    return this.statements.updateRoomsSetBookmarkCheckpointRevisionUpdatedAtById.run(...values);
  }
  updateRoomsSetQueueRevisionUpdatedAtLastAccessedAtById(...values) {
    return this.statements.updateRoomsSetQueueRevisionUpdatedAtLastAccessedAtById.run(...values);
  }
  updateRoomsSetAutoplayRevisionUpdatedAtLastAccessedAtById(...values) {
    return this.statements.updateRoomsSetAutoplayRevisionUpdatedAtLastAccessedAtById.run(...values);
  }
  clearBookmark(...values) {
    return this.statements.clearBookmark.run(...values);
  }
  clearQueueBookmark(...values) {
    return this.statements.clearQueueBookmark.run(...values);
  }
  saveQueueBookmark(...values) {
    return this.statements.saveQueueBookmark.run(...values);
  }
  savePositionBookmark(...values) {
    return this.statements.savePositionBookmark.run(...values);
  }
  findQueueSettings(...values) {
    return this.statements.findQueueSettings.get(...values);
  }
  updateRoomsSetQueueRevisionById(...values) {
    return this.statements.updateRoomsSetQueueRevisionById.run(...values);
  }
  listRoomsByLiveState(...values) {
    return this.statements.listRoomsByLiveState.all(...values);
  }
  clearLiveState(...values) {
    return this.statements.clearLiveState.run(...values);
  }
  /** Closed-room cleanup: rooms nobody kept, last used at or before a moment. */
  listTemporaryRooms(...values) {
    return this.statements.listTemporaryRooms.all(...values);
  }
  findRoomByName(...values) {
    return this.statements.findRoomByName.get(...values);
  }
  listRoomsByLastAccessedAt(...values) {
    return this.statements.listRoomsByLastAccessedAt.all(...values);
  }
  updateRoomsSetCreatorIdById(...values) {
    return this.statements.updateRoomsSetCreatorIdById.run(...values);
  }
  updateRoomsApplyDefaultRoomRules(...values) {
    return this.statements.updateRoomsApplyDefaultRoomRules.run(...values);
  }
  resetRoom(...values) {
    return this.statements.resetRoom.run(...values);
  }
  setPauseOnBuffering(value, roomId) {
    this.statements.setPauseOnBuffering.run(value, roomId);
  }
  setMystery(value, roomId) {
    this.statements.setMystery.run(value, roomId);
  }
  saveLiveState(...values) {
    return this.statements.saveLiveState.run(...values);
  }
  findRoomEventsById(...values) {
    return this.statements.findRoomEventsById.get(...values);
  }
  listRoomEventsByRoomIdEnd(...values) {
    return this.statements.listRoomEventsByRoomIdEnd.all(...values);
  }
  findRoomEventsByRoomIdEnd(...values) {
    return this.statements.findRoomEventsByRoomIdEnd.get(...values);
  }
  insertRoomEvents(...values) {
    return this.statements.insertRoomEvents.run(...values);
  }
  deleteRoomEventsById(...values) {
    return this.statements.deleteRoomEventsById.run(...values);
  }
  listRoomEventsByEndState(...values) {
    return this.statements.listRoomEventsByEndState.all(...values);
  }
  listRoomEventsByEnd(...values) {
    return this.statements.listRoomEventsByEnd.all(...values);
  }
  listRoomEventsByDiscordEnd(...values) {
    return this.statements.listRoomEventsByDiscordEnd.all(...values);
  }
  findPublicationById(...values) {
    return this.statements.findPublicationById.get(...values);
  }
  findPublicationByEventId(...values) {
    return this.statements.findPublicationByEventId.get(...values);
  }
  findCardPublicationByRoomId(...values) {
    return this.statements.findCardPublicationByRoomId.get(...values);
  }
  listPublicationsByRoomId(...values) {
    return this.statements.listPublicationsByRoomId.all(...values);
  }
  listPublicationsByRemote(...values) {
    return this.statements.listPublicationsByRemote.all(...values);
  }
  listPendingPublications(...values) {
    return this.statements.listPendingPublications.all(...values);
  }
  listAllPublications(...values) {
    return this.statements.listAllPublications.all(...values);
  }
  upsertPublication(...values) {
    return this.statements.upsertPublication.run(...values);
  }
  deletePublicationById(...values) {
    return this.statements.deletePublicationById.run(...values);
  }
  updateRoomEventsAutoPublishActorOnMerge(...values) {
    return this.statements.updateRoomEventsAutoPublishActorOnMerge.run(...values);
  }
  updatePublicationsActorOnMerge(...values) {
    return this.statements.updatePublicationsActorOnMerge.run(...values);
  }
  copyRoomInvitesOnMerge(...values) {
    return this.statements.copyRoomInvitesOnMerge.run(...values);
  }
  deleteRoomInvitesByUserId(...values) {
    return this.statements.deleteRoomInvitesByUserId.run(...values);
  }
  copyRoomHostsOnMerge(...values) {
    return this.statements.copyRoomHostsOnMerge.run(...values);
  }
  deleteRoomHostsByUserId(...values) {
    return this.statements.deleteRoomHostsByUserId.run(...values);
  }
  copyRoomInviteBlocksOnMerge(...values) {
    return this.statements.copyRoomInviteBlocksOnMerge.run(...values);
  }
  deleteRoomInviteBlocksBySubject(...values) {
    return this.statements.deleteRoomInviteBlocksBySubject.run(...values);
  }
  updateRoomsCreatorIdOnMerge(...values) {
    return this.statements.updateRoomsCreatorIdOnMerge.run(...values);
  }
  deleteDuplicateCreatorHosts(...values) {
    return this.statements.deleteDuplicateCreatorHosts.run(...values);
  }
  updateRoomEventsCreatorIdOnMerge(...values) {
    return this.statements.updateRoomEventsCreatorIdOnMerge.run(...values);
  }
  updateRoomHostGrantsIssuerIdOnMerge(...values) {
    return this.statements.updateRoomHostGrantsIssuerIdOnMerge.run(...values);
  }
  listRoomJournal(...values) {
    return this.statements.listRoomJournal.all(...values);
  }
  insertRoomJournalEntry(...values) {
    return this.statements.insertRoomJournalEntry.run(...values);
  }
  deleteRoomJournalEntry(...values) {
    return this.statements.deleteRoomJournalEntry.run(...values);
  }
  trimRoomJournal(...values) {
    return this.statements.trimRoomJournal.run(...values);
  }
  findReceipt(...values) {
    return this.statements.findReceipt.get(...values);
  }
  insertReceipt(...values) {
    return this.statements.insertReceipt.run(...values);
  }
  pruneReceipts(...values) {
    return this.statements.pruneReceipts.run(...values);
  }
  moveReceiptsOnMerge(...values) {
    return this.statements.moveReceiptsOnMerge.run(...values);
  }
  deleteReceiptsByActorId(...values) {
    return this.statements.deleteReceiptsByActorId.run(...values);
  }
  deleteRoomJournalByRoomId(...values) {
    return this.statements.deleteRoomJournalByRoomId.run(...values);
  }
}
module.exports = { RoomsRepo };
