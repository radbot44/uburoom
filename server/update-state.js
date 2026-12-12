'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const YAML = require('yaml');
const { parseConfig, normalizeConfig } = require('./config');
const { initializeSchema } = require('./storage');
const { lockFile, migrationPlan, runMigrations } = require('./database');
const { credentialVault, authenticateDatabaseEnvelopes } = require('./accounts');
const { ensurePrivateDirectorySync, writePrivateFileSync } = require('./local-tls');
const { readBuildIdentity } = require('./build-identity');

const files = { config: 'config.yaml', database: 'accounts.sqlite', key: 'credentials.key' };
const marker = file => `${file}.update-pending`;
const recoveryRoot = file => `${file}.update-backups`;
const updateBuild = () => readBuildIdentity(undefined, { inspectDirty: false, timeout: 10_000 });
const configMigrations = [
  // Preserve the behavior of existing installations while making the default visible in YAML.
  doc => {
    if (doc.hasIn(['rooms', 'recovery_seconds'])) return false;
    doc.setIn(['rooms', 'recovery_seconds'], 60);
    return true;
  },
  // Only pre-23 schemas and explicit legacy keys need conversion. An omitted
  // modern default_room already means true, including with creators: nobody.
  (doc, notes, version) => {
    if (doc.hasIn(['rooms', 'default_room'])) return false;
    if (
      version >= 23 &&
      !['single_room', 'single_room_leader', 'single_room_leader_plex_id'].some(key => doc.hasIn(['rooms', key]))
    )
      return false;
    const single = doc.getIn(['rooms', 'single_room']) === true,
      leader = doc.getIn(['rooms', 'single_room_leader']),
      plexLeader = doc.getIn(['rooms', 'single_room_leader_plex_id']);
    doc.setIn(['rooms', 'default_room'], single);
    if (single) doc.setIn(['rooms', 'creators'], 'nobody');
    if (leader || plexLeader) doc.setIn(['rooms', 'default_room_leader'], leader || 'plex:' + plexLeader);
    doc.deleteIn(['rooms', 'single_room']);
    doc.deleteIn(['rooms', 'single_room_leader']);
    doc.deleteIn(['rooms', 'single_room_leader_plex_id']);
    return true;
  },
  // The trusted tier is gone. Settings that named it move up to admins, which is what they meant for anyone
  // not listed as trusted. People who were listed lose that standing, so the update says who they were.
  (doc, notes) => {
    let changed = false;
    const raise = path => {
      const node = doc.getIn(path, true);
      if (node?.value !== 'trusted') return;
      node.value = 'admins';
      changed = true;
    };
    for (const path of [
      ['guests', 'issuers'],
      ['events', 'schedulers'],
      ['rooms', 'creators'],
    ])
      raise(path);
    const sources = doc.get('sources');
    for (let index = 0; index < (sources?.items?.length || 0); index++)
      for (const area of ['files', 'library', 'web_links', 'upload']) raise(['sources', index, area, 'allow']);
    const listed = [];
    for (const key of ['trusted_identities', 'trusted_discord_ids', 'trusted_plex_ids', 'trusted_discord_role_ids']) {
      const value = doc.getIn(['rooms', key]);
      if (value === undefined) continue;
      const entries = YAML.isCollection(value) ? value.toJSON() : [value];
      if (entries.length) listed.push(key + ': ' + entries.join(', '));
      doc.deleteIn(['rooms', key]);
      changed = true;
    }
    if (listed.length) {
      const note =
        'The update removed the trusted tier. These people no longer have that standing: ' + listed.join('; ');
      notes.push(note + '. Add any who should keep it to the matching rooms.admin_ setting.');
      doc.commentBefore = [doc.commentBefore, ' ' + note].filter(Boolean).join('\n');
    }
    return changed;
  },
  // discord.share_channel_id is gone: destinations live in discord.guild_defaults. The update cannot tell
  // which Discord server a channel belongs to, so a channel not already listed there is named in a note.
  (doc, notes) => {
    if (!doc.hasIn(['discord', 'share_channel_id'])) return false;
    const channel = String(doc.getIn(['discord', 'share_channel_id']) ?? '').trim();
    doc.deleteIn(['discord', 'share_channel_id']);
    const defaults = doc.getIn(['discord', 'guild_defaults']);
    const listed = Object.values(YAML.isMap(defaults) ? defaults.toJSON() : {}).some(entry =>
      [entry?.text_channels].flat().map(String).includes(channel),
    );
    if (channel && !listed) {
      const note = `The update removed discord.share_channel_id (${channel}).`;
      notes.push(note + ' Add that channel under Server settings → Access → Discord publishing destinations.');
      doc.commentBefore = [doc.commentBefore, ' ' + note].filter(Boolean).join('\n');
    }
    return true;
  },
];

function syncDirectory(directory) {
  // Windows does not allow Node to open a directory. The files themselves are flushed on both platforms.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function flushFile(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function replace(file, content) {
  const temporary = `${file}.update-${randomUUID()}`;
  try {
    if (Buffer.isBuffer(content)) writePrivateFileSync(temporary, content);
    else {
      writePrivateFileSync(temporary);
      fs.copyFileSync(content, temporary);
    }
    flushFile(temporary);
    fs.renameSync(temporary, file);
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function digest(file) {
  const hash = createHash('sha256');
  const bytes = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (let count; (count = fs.readSync(fd, bytes)) > 0;) hash.update(bytes.subarray(0, count));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function inspect(file, callback, readOnly = true) {
  if (!fs.lstatSync(file).isFile()) throw new Error('The update requires a regular SQLite database file');
  const db = new DatabaseSync(file, { readOnly });
  try {
    return callback(db);
  } finally {
    db.close();
  }
}

function integrity(db) {
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get())
    throw new Error('Account database integrity check failed');
}

function planUpdate(configFile) {
  if (!fs.lstatSync(configFile).isFile()) throw new Error('The update requires a regular config file');
  const original = fs.readFileSync(configFile, 'utf8');
  // Only the migrated file is checked: this version doesn't know the settings it replaces.
  const doc = YAML.parseDocument(original);
  const notes = [];
  const accountFile = path.resolve(
    path.dirname(configFile),
    parseConfig(original).storage?.data_directory || 'data',
    'accounts.sqlite',
  );
  const version = inspect(accountFile, db => db.prepare('PRAGMA user_version').get().user_version);
  const changed = configMigrations.map(migrate => migrate(doc, notes, version)).includes(true);
  const updated = changed ? String(doc).replaceAll('\n', original.includes('\r\n') ? '\r\n' : '\n') : original;
  const storage = source => JSON.stringify(parseConfig(source).storage ?? null);
  if (storage(updated) !== storage(original))
    throw new Error('Update migrations cannot move account or credential storage');
  const config = normalizeConfig(parseConfig(updated), { base: path.dirname(configFile) });
  if (config.accountFile !== accountFile) throw new Error('Update changed database path');
  const pending = migrationPlan(version);
  const key = fs.readFileSync(config.credentialKeyFile);
  const vault = credentialVault(key);
  inspect(config.accountFile, db => authenticateDatabaseEnvelopes(db, vault));
  return { config, original, updated, key, pending, version, notes };
}

function pendingUpdate(configFile) {
  let id;
  try {
    id = fs.readFileSync(marker(configFile), 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid pending update record');
  const directory = path.join(recoveryRoot(configFile), id);
  const record = JSON.parse(fs.readFileSync(path.join(directory, 'recovery.json'), 'utf8'));
  if (record.configFile !== configFile || !path.isAbsolute(record.database) || !path.isAbsolute(record.key))
    throw new Error('Pending update record does not match this installation');
  return { directory, record };
}

function clearPending(configFile) {
  fs.unlinkSync(marker(configFile));
  syncDirectory(path.dirname(configFile));
}

function backupWasRestored(configFile, directory) {
  const backup = path.resolve(directory);
  if (path.dirname(backup) !== recoveryRoot(configFile) || !/^[0-9a-f-]{36}$/.test(path.basename(backup)))
    throw new Error('The recovery backup does not belong to this configuration');
  const record = JSON.parse(fs.readFileSync(path.join(backup, 'recovery.json'), 'utf8'));
  return record.configFile === configFile && record.restored === true;
}

function armUpdate(configFile, build) {
  const pending = pendingUpdate(configFile);
  if (
    !pending?.record.prepared ||
    pending.record.restoring ||
    pending.record.build.version !== build.version ||
    pending.record.build.commit !== build.commit
  )
    throw new Error('The selected build does not match a pending update');
  const release = lockFile(pending.record.database);
  try {
    if (pendingUpdate(configFile)?.directory !== pending.directory)
      throw new Error('Pending update changed before activation');
    const record = { ...pending.record, armed: true };
    replace(path.join(pending.directory, 'recovery.json'), Buffer.from(JSON.stringify(record)));
  } finally {
    release();
  }
}

function restorePending(configFile, { directory, record }) {
  for (const [name, file] of Object.entries(files)) {
    if (digest(path.join(directory, file)) !== record.hashes[name])
      throw new Error('Update recovery backup failed verification');
  }
  const receipt = path.join(directory, 'recovery.json');
  replace(receipt, Buffer.from(JSON.stringify({ ...record, restoring: true })));
  if (fs.existsSync(record.key)) {
    if (digest(record.key) !== record.hashes.key) throw new Error('Original credential key was replaced during update');
  } else replace(record.key, path.join(directory, files.key));
  for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(record.database + suffix, { force: true });
  replace(record.database, path.join(directory, files.database));
  replace(configFile, path.join(directory, files.config));
  replace(receipt, Buffer.from(JSON.stringify({ ...record, restoring: true, restored: true })));
  clearPending(configFile);
}

function rollbackUpdate(configFile) {
  const pending = pendingUpdate(configFile);
  if (!pending) return false;
  const release = lockFile(pending.record.database);
  try {
    const current = pendingUpdate(configFile);
    if (!current) return false;
    if (current.directory !== pending.directory)
      throw new Error('Pending update changed while acquiring recovery lock');
    restorePending(configFile, current);
    return true;
  } finally {
    release();
  }
}

function prepareUpdate(configFile, build) {
  if (pendingUpdate(configFile)) throw new Error('Recover the pending update before trying another one');
  const before = planUpdate(configFile);
  const database = before.config.accountFile;
  const release = lockFile(database);
  try {
    if (pendingUpdate(configFile)) throw new Error('Recover the pending update before trying another one');
    const plan = planUpdate(configFile);
    if (plan.config.accountFile !== database) throw new Error('Account storage changed during preflight');
    const id = randomUUID();
    const directory = path.join(recoveryRoot(configFile), id);
    ensurePrivateDirectorySync(directory);
    const savedDb = path.join(directory, files.database);
    writePrivateFileSync(path.join(directory, files.config), plan.original);
    writePrivateFileSync(path.join(directory, files.key), plan.key);
    inspect(database, db => db.prepare('VACUUM INTO ?').run(savedDb));
    inspect(savedDb, integrity);
    const hashes = Object.fromEntries(
      Object.entries(files).map(([name, file]) => {
        const saved = path.join(directory, file);
        flushFile(saved);
        return [name, digest(saved)];
      }),
    );
    const record = { configFile, database, key: plan.config.credentialKeyFile, hashes, build };
    replace(path.join(directory, 'recovery.json'), Buffer.from(JSON.stringify(record)));
    syncDirectory(recoveryRoot(configFile));
    const staged = path.join(directory, 'candidate.sqlite');
    try {
      if (plan.pending.length) {
        fs.copyFileSync(savedDb, staged, fs.constants.COPYFILE_EXCL);
        inspect(
          staged,
          db => {
            runMigrations(db);
            initializeSchema(db, { checkOnly: true });
            integrity(db);
            authenticateDatabaseEnvelopes(db, credentialVault(plan.key));
          },
          false,
        );
      }
      replace(marker(configFile), Buffer.from(`${id}\n`));
      if (plan.pending.length) {
        for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(database + suffix, { force: true });
        replace(database, staged);
      }
      if (plan.original !== plan.updated) replace(configFile, Buffer.from(plan.updated));
      replace(path.join(directory, 'recovery.json'), Buffer.from(JSON.stringify({ ...record, prepared: true })));
    } catch (error) {
      if (pendingUpdate(configFile)) restorePending(configFile, { directory, record });
      throw error;
    } finally {
      fs.rmSync(staged, { force: true });
    }
    return directory;
  } finally {
    release();
  }
}

module.exports = {
  planUpdate,
  pendingUpdate,
  prepareUpdate,
  rollbackUpdate,
  clearPending,
  armUpdate,
  updateBuild,
  backupWasRestored,
};
