'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { SCHEMA_VERSION } = require('./storage');
const { ensurePrivateDirectorySync } = require('./local-tls');

const { minimumVersion, minimumSchema } = require('./update-baseline.json');
const MIGRATIONS = Object.freeze([
  // The single room becomes the default room, keeping its queue, history and invite.
  {
    version: 23,
    up: db => {
      db.exec("UPDATE meta SET key='defaultRoomId' WHERE key='singleRoomId'");
      db.exec("UPDATE meta SET key='defaultRoomHosts' WHERE key='singleRoomDefaultHosts'");
    },
  },
  // Rooms are temporary unless kept. Rooms made before that rule stay until their creator
  // chooses which to keep, and the default room takes its new name unless it was renamed.
  {
    version: 24,
    up: db => {
      db.exec(
        'ALTER TABLE watch_rooms ADD COLUMN untidied INTEGER NOT NULL DEFAULT 0 CHECK(untidied IN (0,1));' +
          "UPDATE watch_rooms SET untidied=1 WHERE id NOT IN (SELECT value FROM meta WHERE key='defaultRoomId');" +
          "UPDATE watch_rooms SET name='Main room',revision=revision+1 WHERE name='Room' AND id IN (SELECT value FROM meta WHERE key='defaultRoomId');",
      );
    },
  },
  // A watch night has its own lineup. Before, it was whatever its room had queued, so a room made for
  // a night hands its queue to the next one. The default room's queue stays: it is not one night's.
  {
    version: 25,
    up: db => {
      const next =
        "SELECT id FROM watch_room_events WHERE roomId=watch_queue_entries.roomId AND state='scheduled' AND end>strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY start,id LIMIT 1";
      db.exec(
        'ALTER TABLE watch_queue_entries ADD COLUMN eventId TEXT REFERENCES watch_room_events(id) ON DELETE CASCADE;' +
          'CREATE INDEX watch_queue_event_rank ON watch_queue_entries(eventId, rank) WHERE eventId IS NOT NULL;' +
          `UPDATE watch_queue_entries SET state='planned',eventId=(${next}) WHERE state='pending' AND EXISTS(${next})
            AND roomId NOT IN (SELECT value FROM meta WHERE key='defaultRoomId')
            AND roomId NOT IN (SELECT roomId FROM watch_room_events WHERE state='active')
            AND roomId NOT IN (SELECT roomId FROM watch_queue_entries WHERE state='pending' AND uploadState IS NOT NULL);`,
      );
    },
  },
]);

// Publish complete ownership records atomically. Holding the descriptor also
// prevents accidental reuse of its inode while this process owns the lock.
function lockFile(file) {
  const canonical = fs.existsSync(file)
    ? fs.realpathSync(file)
    : path.join(fs.realpathSync(path.dirname(path.resolve(file))), path.basename(file));
  const lock = canonical + '.lock';
  const recovering = lock + '.recovery';
  const busy = () => new Error('Account database is already open or lock recovery is in progress');
  const publish = name => {
    const token = randomUUID();
    const temporary = name + '.' + process.pid + '.' + token;
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), token }));
      fs.linkSync(temporary, name);
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      throw error;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return () => {
      try {
        if (JSON.parse(fs.readFileSync(name, 'utf8')).token === token) fs.unlinkSync(name);
      } finally {
        fs.closeSync(fd);
      }
    };
  };
  // Serialize every claim, including a first open. Otherwise a new contender can
  // publish in the gap between stale removal and replacement, then give up when
  // it sees the recovery guard. The guard owner would also have lost its claim.
  let releaseRecovery;
  try {
    releaseRecovery = publish(recovering);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new Error(
        'Account database lock recovery is in progress or was interrupted; verify its owner has stopped before removing the .lock.recovery file',
      );
    throw error;
  }
  try {
    let owner;
    try {
      owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
      if (!owner) throw new Error('Invalid lock record');
    } catch (error) {
      if (error.code !== 'ENOENT')
        throw new Error(
          'Account database lock is unreadable; verify its owner has stopped before removing the .lock file',
        );
    }
    if (owner) {
      if (owner.host !== os.hostname())
        throw new Error(
          'Account database lock belongs to another host or container; verify the prior instance has stopped before removing the .lock file',
        );
      if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || typeof owner.token !== 'string')
        throw new Error(
          'Account database lock is invalid; verify its owner has stopped before removing the .lock file',
        );
      try {
        process.kill(owner.pid, 0);
        throw busy();
      } catch (error) {
        if (error.code !== 'ESRCH') throw error.code === 'EPERM' ? busy() : error;
      }
      fs.unlinkSync(lock);
    }
    try {
      return publish(lock);
    } catch (error) {
      if (error.code === 'EEXIST') throw busy();
      throw error;
    }
  } finally {
    releaseRecovery();
  }
}
function migrationPlan(version) {
  if (version > SCHEMA_VERSION) throw new Error('Account database requires a newer uburoom version');
  if (version < 20) throw new Error('Unsupported pre-release database; review a manual state transfer before starting');
  if (version < minimumSchema) throw new Error('Upgrade to uburoom ' + minimumVersion + ' first, then run this update');
  const pending = MIGRATIONS.filter(step => step.version > version);
  if (
    pending.length !== SCHEMA_VERSION - version ||
    pending.some((step, index) => step.version !== version + index + 1)
  )
    throw new Error('Incomplete storage migration sequence');
  return pending;
}

function runMigrations(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const pending = migrationPlan(version);
  if (!pending.length) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { version: next, up } of pending) {
      up(db);
      db.exec('PRAGMA user_version=' + next);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// One direct connection; statements and short transactions commit before return.
// WAL/NORMAL survives process crashes; sudden power loss can lose recent commits.
function openDatabase(file, initializeSchema, authenticate = () => {}) {
  if (file && file !== ':memory:') ensurePrivateDirectorySync(path.dirname(file));
  const release = file && file !== ':memory:' ? lockFile(file) : () => {};
  let db;
  try {
    db = new DatabaseSync(file || ':memory:');
    // Normal startup validates state. Upgrades are performed by the update runner.
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version !== 0 && migrationPlan(version).length)
      throw new Error(
        'Account database needs an update. Stop uburoom and run the update for this installation: ' +
          'node scripts/update-host.js migrate for code you updated yourself (see docs/upgrading.md)',
      );
    initializeSchema(db);
    authenticate(db);
    // Lock contention fails quickly instead of stalling room ticks for seconds.
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=100;');
  } catch (error) {
    try {
      db?.close();
    } finally {
      release();
    }
    throw error;
  }
  let closed = false;
  const finish = checkpoint => {
    if (closed) return;
    try {
      if (checkpoint) {
        const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (result.busy) throw new Error('Account database checkpoint is busy; preserve the WAL file');
      }
    } finally {
      db.close();
      closed = true;
      release();
    }
  };
  return { db, close: () => finish(true), abort: () => finish(false) };
}
module.exports = { openDatabase, runMigrations, migrationPlan, lockFile };
