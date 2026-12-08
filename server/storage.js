'use strict';
const { repositories } = require('./repositories');
// First-release baseline. Future published schemas add explicit forward migrations.
// Never repair or upgrade an unpublished layout implicitly: earlier pre-release
// layouts move forward only through reviewed, explicitly run transfer scripts.
const SCHEMA_VERSION = 23;
const AUDIT_INDEX_SQL = 'CREATE INDEX audit_at_id ON audit(at DESC,id DESC)';
const COLUMNS = Object.freeze({
  users: ['id', 'name', 'revision', 'retiredInto', 'signedInAt', 'guest'],
  identities: ['provider', 'subject', 'userId', 'name', 'verified', 'assigned'],
  credentials: ['provider', 'subject', 'value'],
  local_accounts: [
    'subject',
    'username',
    'passwordHash',
    'passwordSalt',
    'passwordParams',
    'linkHash',
    'linkExpires',
    'linkPurpose',
    'disabled',
    'createdAt',
    'updatedAt',
  ],
  meta: ['key', 'value'],
  audit: ['id', 'at', 'actor', 'action', 'detail'],
  browser_logins: ['id', 'record'],
  playback_history: ['id', 'userId', 'at', 'record'],
  watch_rooms: [
    'id',
    'creatorId',
    'name',
    'visibility',
    'revision',
    'checkpointRevision',
    'queueRevision',
    'createdAt',
    'updatedAt',
    'permissions',
    'bookmark',
    'autoplay',
    'lastAccessedAt',
    'keepEmpty',
    'maxMembers',
    'liveState',
    'slug',
    'ubumfaWord',
    'inviteCode',
    'allowGuests',
    'pauseOnBuffering',
    'mystery',
  ],
  watch_room_hosts: ['roomId', 'userId'],
  watch_room_host_grants: ['roomId', 'provider', 'subject', 'name', 'issuerId', 'createdAt'],
  watch_room_progress: ['roomId', 'serverId', 'mediaId'],
  watch_queue_entries: [
    'id',
    'roomId',
    'state',
    'rank',
    'serverId',
    'mediaId',
    'type',
    'title',
    'parentTitle',
    'grandparentTitle',
    'thumb',
    'duration',
    'position',
    'outcome',
    'provenance',
    'createdAt',
    'startedAt',
    'endedAt',
    'updatedAt',
    'revealedAt',
    'uploadState',
    'uploadProgress',
  ],
  watch_room_invites: ['roomId', 'userId', 'createdAt'],
  watch_room_invite_blocks: ['roomId', 'subject', 'createdAt'],
  watch_room_events: [
    'id',
    'roomId',
    'creatorId',
    'title',
    'description',
    'start',
    'end',
    'timeZone',
    'state',
    'createdAt',
    'updatedAt',
    'discord',
    'mystery',
    'cardTarget',
    'autoPublishActorId',
  ],
  watch_discord_publications: [
    'id',
    'kind',
    'roomId',
    'eventId',
    'actorId',
    'state',
    'remoteGuildId',
    'remoteId',
    'intended',
    'confirmed',
    'previous',
    'lastVersion',
    'coverKey',
    'pendingOp',
    'attempts',
    'nextRetryAt',
    'lastError',
    'updatedAt',
  ],
  watch_room_journal: ['roomId', 'seq', 'at', 'entry'],
  watch_room_suggestions: ['id', 'roomId', 'serverId', 'mediaId', 'item', 'createdAt'],
  watch_suggestion_supporters: ['suggestionId', 'accountId', 'name', 'agreedAt'],
  watch_request_receipts: ['actorId', 'requestId', 'operation', 'fingerprint', 'result', 'createdAt', 'expiresAt'],
  folder_uploads: [
    'sourceId',
    'libraryId',
    'relativePath',
    'token',
    'title',
    'originalName',
    'sizeBytes',
    'uploadedBy',
    'uploadedAt',
  ],
  uploads_items: ['sourceId', 'id', 'scope', 'roomId', 'expiresAt', 'status', 'relativePath', 'sizeBytes', 'metadata'],
});
// Each room has one invite code. Signed-in people who join a private room by
// invite are remembered until someone revokes them; revoked people and guest
// browsers are blocked from the invite until the code is rerolled.
const INVITE_SQL = `CREATE UNIQUE INDEX watch_rooms_invite ON watch_rooms(inviteCode);
    CREATE TABLE watch_room_invites(roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,userId TEXT NOT NULL REFERENCES users(id),createdAt INTEGER NOT NULL,PRIMARY KEY(roomId,userId));
    CREATE TABLE watch_room_invite_blocks(roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,subject TEXT NOT NULL,createdAt INTEGER NOT NULL,PRIMARY KEY(roomId,subject));`;
// A scheduled watch night belongs to one saved room and leaves with it. Times are
// ISO UTC strings, so text order is time order. discord holds the optional
// Discord scheduled-event projection (JSON) or NULL.
const EVENTS_SQL = `CREATE TABLE watch_room_events(id TEXT PRIMARY KEY,roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,creatorId TEXT NOT NULL REFERENCES users(id),title TEXT NOT NULL,description TEXT NOT NULL,start TEXT NOT NULL,end TEXT NOT NULL,timeZone TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('scheduled','active','completed','canceling','canceled')),createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,discord TEXT,mystery INTEGER NOT NULL DEFAULT 0 CHECK(mystery IN (0,1)),cardTarget TEXT,autoPublishActorId TEXT);
    CREATE INDEX watch_room_events_room ON watch_room_events(roomId,start);
    CREATE INDEX watch_room_events_end ON watch_room_events(end);`;
// Durable Discord publication intents and remote ownership for scheduled events and room cards.
// Retained independently of room/event deletion until remote cleanup reaches a terminal outcome.
const PUBLICATIONS_SQL = `CREATE TABLE watch_discord_publications(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('event','card')),roomId TEXT,eventId TEXT,actorId TEXT,state TEXT NOT NULL,remoteGuildId TEXT,remoteId TEXT,intended TEXT,confirmed TEXT,previous TEXT,lastVersion TEXT,coverKey TEXT,pendingOp TEXT,attempts INTEGER NOT NULL DEFAULT 0,nextRetryAt INTEGER NOT NULL DEFAULT 0,lastError TEXT,updatedAt INTEGER NOT NULL);
    CREATE INDEX watch_discord_pub_room ON watch_discord_publications(roomId,kind);
    CREATE INDEX watch_discord_pub_event ON watch_discord_publications(eventId);
    CREATE INDEX watch_discord_pub_remote ON watch_discord_publications(remoteGuildId,remoteId);
    CREATE INDEX watch_discord_pub_pending ON watch_discord_publications(pendingOp,nextRetryAt);`;
// What a retried request already did. A browser keeps one request ID across a timeout
// or reconnect; the receipt returns the original result for the same payload and
// refuses a different one. Receipts outlive the rows they name (a deleted room still
// answers with its terminal outcome) and are pruned once expiresAt passes.
const RECEIPTS_SQL = `CREATE TABLE watch_request_receipts(actorId TEXT NOT NULL,requestId TEXT NOT NULL,operation TEXT NOT NULL,fingerprint TEXT NOT NULL,result TEXT NOT NULL,createdAt INTEGER NOT NULL,expiresAt INTEGER NOT NULL,PRIMARY KEY(actorId,requestId));
    CREATE INDEX watch_request_receipts_expiry ON watch_request_receipts(expiresAt);`;
// A room's suggestions survive close and restart. One row per room and video; each account
// agrees once (supporters). item is the server-described display metadata (JSON, no secrets).
// The first supporter by agreedAt is the one who suggested it.
const SUGGESTIONS_SQL = `CREATE TABLE watch_room_suggestions(id TEXT PRIMARY KEY,roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,serverId TEXT NOT NULL,mediaId TEXT NOT NULL,item TEXT NOT NULL,createdAt INTEGER NOT NULL,UNIQUE(roomId,serverId,mediaId));
    CREATE TABLE watch_suggestion_supporters(suggestionId TEXT NOT NULL REFERENCES watch_room_suggestions(id) ON DELETE CASCADE,accountId TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,agreedAt INTEGER NOT NULL,PRIMARY KEY(suggestionId,accountId));
    CREATE INDEX watch_suggestion_supporters_account ON watch_suggestion_supporters(accountId);`;
// A local account's password and its one-time link. The account's identity is
// identities('local', subject); the subject is a stable id, never the username.
// Usernames are stored lowercased (ASCII only), so uniqueness ignores case. The
// password is a scrypt hash with its own salt and parameters; the link is stored
// only as a SHA-256 hash and lasts until linkExpires or its first use.
const LOCAL_ACCOUNTS_SQL = `CREATE TABLE local_accounts(subject TEXT PRIMARY KEY,username TEXT NOT NULL COLLATE NOCASE UNIQUE,passwordHash TEXT,passwordSalt TEXT,passwordParams TEXT,linkHash TEXT UNIQUE,linkExpires INTEGER,linkPurpose TEXT CHECK(linkPurpose IN ('set','reset')),disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1)),createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);`;
const JOURNAL_SQL = `CREATE TABLE watch_room_journal(roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,seq INTEGER NOT NULL,at INTEGER NOT NULL,entry TEXT NOT NULL,PRIMARY KEY(roomId,seq));`;
// Tracks files uploaded through uburoom into writable folders libraries. This table is the sole
// authority for upload attribution and deletion eligibility; files placed on disk outside uburoom
// have no row here and remain strictly read-only.
const FOLDER_UPLOADS_SQL = `CREATE TABLE folder_uploads(sourceId TEXT NOT NULL,libraryId TEXT NOT NULL,relativePath TEXT NOT NULL,token TEXT NOT NULL,title TEXT NOT NULL,originalName TEXT NOT NULL,sizeBytes INTEGER NOT NULL,uploadedBy TEXT NOT NULL,uploadedAt INTEGER NOT NULL,PRIMARY KEY(sourceId,libraryId,relativePath));
    CREATE INDEX folder_uploads_token ON folder_uploads(sourceId,token);`;
const UPLOADS_ITEMS_SQL = `CREATE TABLE uploads_items(
    sourceId TEXT NOT NULL,
    id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('room','saved')),
    roomId TEXT,
    expiresAt INTEGER,
    status TEXT NOT NULL CHECK(status IN ('ready','deleting')),
    relativePath TEXT NOT NULL,
    sizeBytes INTEGER NOT NULL CHECK(sizeBytes > 0),
    metadata TEXT NOT NULL CHECK(json_valid(metadata)),
    PRIMARY KEY(sourceId,id),
    UNIQUE(sourceId,relativePath),
    CHECK((scope='room' AND roomId IS NOT NULL AND expiresAt IS NOT NULL) OR
      (scope='saved' AND roomId IS NULL AND expiresAt IS NULL))
  );
  CREATE INDEX uploads_items_expiry ON uploads_items(sourceId,roomId,expiresAt) WHERE scope='room';`;
// Queue entries that are uploads: blocked while 'uploading', 'fetching' or 'probing'; playable while
// 'arriving' (the file is still coming in); 'failed'/'interrupted' in history; NULL once complete.
const UPLOAD_STATES = Object.freeze(['uploading', 'fetching', 'probing', 'arriving', 'failed', 'interrupted']);
/** The watch_queue_entries table and its indexes, accepting `states` as upload states. */
function queueEntriesSql(states = UPLOAD_STATES) {
  return `CREATE TABLE watch_queue_entries(id TEXT PRIMARY KEY,roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,state TEXT NOT NULL,rank INTEGER,serverId TEXT NOT NULL,mediaId TEXT NOT NULL,type TEXT NOT NULL,title TEXT NOT NULL,parentTitle TEXT,grandparentTitle TEXT,thumb TEXT,duration REAL NOT NULL,position REAL NOT NULL DEFAULT 0,outcome TEXT,provenance TEXT,createdAt INTEGER NOT NULL,startedAt INTEGER,endedAt INTEGER,updatedAt INTEGER NOT NULL,revealedAt INTEGER,
      uploadState TEXT CHECK(uploadState IN (${states.map(state => `'${state}'`).join(',')})),uploadProgress INTEGER CHECK(uploadProgress BETWEEN 0 AND 100));
    CREATE INDEX watch_queue_room_state_rank ON watch_queue_entries(roomId, state, rank);
    CREATE INDEX watch_queue_room_history ON watch_queue_entries(roomId, state, endedAt DESC);
    CREATE UNIQUE INDEX watch_queue_current ON watch_queue_entries(roomId) WHERE state='current';`;
}
/**
 * Rebuilds watch_queue_entries in place with a new upload-state check (SQLite cannot alter a CHECK).
 * Runs inside the caller's transaction; rows, ids and indexes are kept.
 */
function rebuildQueueEntries(db, states = UPLOAD_STATES) {
  const columns = COLUMNS.watch_queue_entries.join(',');
  db.exec(`ALTER TABLE watch_queue_entries RENAME TO watch_queue_entries_previous;
    DROP INDEX watch_queue_room_state_rank;
    DROP INDEX watch_queue_room_history;
    DROP INDEX watch_queue_current;
    ${queueEntriesSql(states)}
    INSERT INTO watch_queue_entries(${columns}) SELECT ${columns} FROM watch_queue_entries_previous;
    DROP TABLE watch_queue_entries_previous;`);
}
function initializeSchema(db, { checkOnly = false } = {}) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > SCHEMA_VERSION) throw new Error('Account database requires a newer uburoom version');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  if (version === SCHEMA_VERSION) {
    if (tables.length !== Object.keys(COLUMNS).length)
      throw new Error('Unsupported pre-release database; review a manual state transfer before starting');
    for (const [table, expected] of Object.entries(COLUMNS)) {
      const actual = db
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(table)
        .map(row => row.name);
      if (actual.length !== expected.length || actual.some((name, i) => name !== expected[i]))
        throw new Error(
          'Unsupported pre-release database; restore a matched backup or review a manual state transfer before starting',
        );
    }
    return;
  }
  if (version !== 0 || tables.length)
    throw new Error(
      'Unsupported pre-release database; restore a matched backup or review a manual state transfer before starting',
    );
  if (checkOnly) throw new Error('Account database has not been created yet');
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,retiredInto TEXT,signedInAt INTEGER,guest INTEGER NOT NULL DEFAULT 0 CHECK(guest IN (0,1)));
    CREATE TABLE identities(provider TEXT NOT NULL,subject TEXT NOT NULL,userId TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,verified INTEGER NOT NULL DEFAULT 0,assigned INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(provider,subject),UNIQUE(provider,userId));
    CREATE TABLE credentials(provider TEXT NOT NULL,subject TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(provider,subject));
    ${LOCAL_ACCOUNTS_SQL}
    CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,at INTEGER NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL);
    ${AUDIT_INDEX_SQL};
    CREATE TABLE browser_logins(id TEXT PRIMARY KEY,record TEXT NOT NULL);
    CREATE TABLE playback_history(id TEXT PRIMARY KEY,userId TEXT NOT NULL,at INTEGER NOT NULL,record TEXT NOT NULL);
    CREATE INDEX playback_history_user ON playback_history(userId,at);
    CREATE TABLE watch_rooms(id TEXT PRIMARY KEY,creatorId TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,visibility TEXT NOT NULL,revision INTEGER NOT NULL,checkpointRevision INTEGER NOT NULL,queueRevision INTEGER NOT NULL DEFAULT 0,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,permissions TEXT NOT NULL,bookmark TEXT,autoplay INTEGER NOT NULL DEFAULT 1 CHECK(autoplay IN (0,1)),lastAccessedAt INTEGER NOT NULL,keepEmpty INTEGER NOT NULL DEFAULT 0 CHECK(keepEmpty IN (0,1)),maxMembers INTEGER,liveState TEXT,slug TEXT,ubumfaWord TEXT,inviteCode TEXT,allowGuests INTEGER NOT NULL DEFAULT 0 CHECK(allowGuests IN (0,1)),pauseOnBuffering INTEGER CHECK(pauseOnBuffering IN (0,1)),mystery INTEGER NOT NULL DEFAULT 0 CHECK(mystery IN (0,1)));
    CREATE INDEX watch_rooms_accessed ON watch_rooms(lastAccessedAt,id);
    CREATE UNIQUE INDEX watch_rooms_slug ON watch_rooms(slug);
    CREATE TABLE watch_room_progress(roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,serverId TEXT NOT NULL,mediaId TEXT NOT NULL,PRIMARY KEY(roomId,serverId,mediaId));
    CREATE TABLE watch_room_hosts(roomId TEXT NOT NULL REFERENCES watch_rooms(id),userId TEXT NOT NULL REFERENCES users(id),PRIMARY KEY(roomId,userId));
    CREATE INDEX watch_room_hosts_user ON watch_room_hosts(userId,roomId);
    CREATE TABLE watch_room_host_grants(roomId TEXT NOT NULL REFERENCES watch_rooms(id) ON DELETE CASCADE,provider TEXT NOT NULL,subject TEXT NOT NULL,name TEXT NOT NULL,issuerId TEXT NOT NULL REFERENCES users(id),createdAt INTEGER NOT NULL,PRIMARY KEY(roomId,provider,subject));
    CREATE INDEX watch_room_host_grants_subject ON watch_room_host_grants(provider,subject,roomId);
    ${queueEntriesSql()}
    ${INVITE_SQL}
    ${EVENTS_SQL}
    ${PUBLICATIONS_SQL}
    ${JOURNAL_SQL}
    ${RECEIPTS_SQL}
    ${SUGGESTIONS_SQL}
    ${FOLDER_UPLOADS_SQL}
    ${UPLOADS_ITEMS_SQL}
    PRAGMA user_version=${SCHEMA_VERSION};
    COMMIT;`);
}
function loginStore(context, vault, registry) {
  const db = registry.db;
  const matching = registry.meta('loginContext') === context;
  const entries = matching
    ? repositories(db)
        .accounts.listBrowserLogins()
        .map(row => [row.id, JSON.parse(row.record)])
    : [];
  const now = Date.now();
  const logins = new Map(
    entries
      .filter(([, value]) => value.expires === null || value.expires > now)
      .map(([id, value]) => [id, { ...value, ...(value.oauth ? { oauth: vault.open(value.oauth) } : {}) }]),
  );
  // Cache encrypted records so pruning expired logins never re-encrypts every
  // other user's OAuth credentials on the one-second lifecycle sweep.
  const encoded = new Map(
    entries.map(([id, value]) => [id, { plain: JSON.stringify(logins.get(id)), value: JSON.stringify(value) }]),
  );
  const store = {
    logins,
    ownerName: matching ? registry.meta('ownerName') || '' : '',
    save() {
      const nextEncoded = new Map(encoded);
      registry.transaction(() => {
        for (const id of encoded.keys())
          if (!logins.has(id)) {
            repositories(db).accounts.deleteBrowserLoginsById(id);
            nextEncoded.delete(id);
          }
        for (const [id, value] of logins) {
          const plain = JSON.stringify(value);
          if (encoded.get(id)?.plain === plain) continue;
          const record = JSON.stringify({ ...value, ...(value.oauth ? { oauth: vault.seal(value.oauth) } : {}) });
          repositories(db).accounts.insertBrowserLogins(id, record);
          nextEncoded.set(id, { plain, value: record });
        }
        registry.meta('loginContext', context);
        registry.meta('ownerName', store.ownerName);
      });
      encoded.clear();
      for (const [id, value] of nextEncoded) encoded.set(id, value);
      return registry.flush();
    },
  };
  if (!matching) {
    registry.transaction(() => {
      repositories(db).accounts.clearBrowserLogins();
      registry.meta('loginContext', context);
    });
  }
  return store;
}
module.exports = {
  loginStore,
  initializeSchema,
  SCHEMA_VERSION,
  UPLOAD_STATES,
  queueEntriesSql,
  rebuildQueueEntries,
  AUDIT_INDEX_SQL,
  COLUMNS,
  INVITE_SQL,
  EVENTS_SQL,
  PUBLICATIONS_SQL,
  RECEIPTS_SQL,
  SUGGESTIONS_SQL,
  LOCAL_ACCOUNTS_SQL,
  JOURNAL_SQL,
  FOLDER_UPLOADS_SQL,
  UPLOADS_ITEMS_SQL,
};
