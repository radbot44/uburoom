'use strict';
// A room's durable suggestions and who agrees with each (server/room-suggestions.js).
class SuggestionsRepo {
  constructor(db) {
    this.db = db;
    const supporters = `(SELECT json_group_array(json_object('accountId',accountId,'name',name,'agreedAt',agreedAt))
      FROM (SELECT accountId,name,agreedAt FROM watch_suggestion_supporters WHERE suggestionId=s.id ORDER BY agreedAt,rowid))`;
    this.statements = {
      list: db.prepare(
        `SELECT s.*,${supporters} AS supporters FROM watch_room_suggestions s WHERE roomId=? ORDER BY createdAt,rowid`,
      ),
      get: db.prepare(`SELECT s.*,${supporters} AS supporters FROM watch_room_suggestions s WHERE roomId=? AND id=?`),
      findByMedia: db.prepare('SELECT id FROM watch_room_suggestions WHERE roomId=? AND serverId=? AND mediaId=?'),
      count: db.prepare('SELECT count(*) AS n FROM watch_room_suggestions WHERE roomId=?'),
      // Suggestions an account leads: it was their first supporter.
      countLed: db.prepare(`SELECT count(*) AS n FROM watch_room_suggestions s WHERE roomId=? AND
        (SELECT accountId FROM watch_suggestion_supporters WHERE suggestionId=s.id ORDER BY agreedAt,rowid LIMIT 1)=?`),
      insert: db.prepare(
        'INSERT INTO watch_room_suggestions(id,roomId,serverId,mediaId,item,createdAt) VALUES(?,?,?,?,?,?)',
      ),
      insertSupporter: db.prepare(
        'INSERT INTO watch_suggestion_supporters(suggestionId,accountId,name,agreedAt) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
      ),
      deleteSupporter: db.prepare('DELETE FROM watch_suggestion_supporters WHERE suggestionId=? AND accountId=?'),
      countSupporters: db.prepare('SELECT count(*) AS n FROM watch_suggestion_supporters WHERE suggestionId=?'),
      delete: db.prepare('DELETE FROM watch_room_suggestions WHERE roomId=? AND id=?'),
      deleteByRoom: db.prepare('DELETE FROM watch_room_suggestions WHERE roomId=?'),
      // An account merge keeps one agreement per suggestion: the survivor's own, else the retired one's.
      copySupportersOnMerge:
        db.prepare(`INSERT OR IGNORE INTO watch_suggestion_supporters(suggestionId,accountId,name,agreedAt)
        SELECT suggestionId,?,name,agreedAt FROM watch_suggestion_supporters WHERE accountId=?`),
      deleteSupportersByAccount: db.prepare('DELETE FROM watch_suggestion_supporters WHERE accountId=?'),
      deleteUnsupported: db.prepare(`DELETE FROM watch_room_suggestions
        WHERE NOT EXISTS(SELECT 1 FROM watch_suggestion_supporters WHERE suggestionId=watch_room_suggestions.id)`),
    };
  }
  list(roomId) {
    return this.statements.list.all(roomId);
  }
  get(roomId, id) {
    return this.statements.get.get(roomId, id);
  }
  findByMedia(roomId, serverId, mediaId) {
    return this.statements.findByMedia.get(roomId, serverId, mediaId);
  }
  count(roomId) {
    return this.statements.count.get(roomId).n;
  }
  countLed(roomId, accountId) {
    return this.statements.countLed.get(roomId, accountId).n;
  }
  insert(...values) {
    return this.statements.insert.run(...values);
  }
  insertSupporter(...values) {
    return this.statements.insertSupporter.run(...values);
  }
  deleteSupporter(...values) {
    return this.statements.deleteSupporter.run(...values);
  }
  countSupporters(suggestionId) {
    return this.statements.countSupporters.get(suggestionId).n;
  }
  delete(roomId, id) {
    return this.statements.delete.run(roomId, id);
  }
  deleteByRoom(roomId) {
    return this.statements.deleteByRoom.run(roomId);
  }
  mergeSupporters(survivor, retired) {
    this.statements.copySupportersOnMerge.run(survivor, retired);
    this.statements.deleteSupportersByAccount.run(retired);
  }
  removeAccount(accountId) {
    this.statements.deleteSupportersByAccount.run(accountId);
    this.statements.deleteUnsupported.run();
  }
}
module.exports = { SuggestionsRepo };
