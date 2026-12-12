'use strict';
// Offline only. The normal server ZIP stays compatible with setup and its size limits.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { loadConfig } = require('../server/config');
const { sourceType } = require('../server/sources');
const { lockFile } = require('../server/database');
const { pendingUpdate } = require('../server/update-state');
const { privateDirectory, ensurePrivateDirectorySync } = require('../server/local-tls');
const { TYPES, SAFE_SUBTITLE_FILE } = require('../server/room-uploads');
const { createBackupArchive, inspectAndRestoreBackup, MAX_ARCHIVE_BYTES } = require('../server/backup');

function catalog(db, config) {
  const files = [];
  const sources = new Map(config.sources.map(entry => [entry.id, sourceType(entry.type).savedDirectory?.(entry)]));
  for (const row of db
    .prepare("SELECT * FROM uploads_items WHERE scope='saved' AND status='ready' ORDER BY sourceId,id")
    .iterate()) {
    const directory = sources.get(row.sourceId);
    const meta = JSON.parse(row.metadata);
    if (!directory)
      throw new Error('A saved upload has no configured source. Restore its source settings before backup.');
    if (!/^[a-f0-9]{24}$/.test(row.id) || !Object.hasOwn(TYPES, meta.ext) || row.relativePath !== row.id + meta.ext)
      throw new Error('Invalid saved upload record');
    const add = (name, size) => {
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid saved file size');
      files.push({ directory, name, size });
    };
    add(row.relativePath, row.sizeBytes);
    for (const sub of meta.subtitles || []) {
      if (!SAFE_SUBTITLE_FILE.test(sub.file) || !sub.file.startsWith(row.id + '.'))
        throw new Error('Invalid saved subtitle record');
      add(sub.file, sub.sizeBytes);
    }
  }
  return files;
}
async function digest(file, size) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size !== size) throw new Error('Missing or changed file: ' + path.basename(file));
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function archive(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) throw new Error('Invalid state archive');
  return fs.readFileSync(file);
}
function fingerprint(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function savedBackup(action, folder, configFile) {
  folder = path.resolve(folder);
  configFile = path.resolve(configFile);
  const zip = path.join(folder, 'state.zip'),
    manifest = path.join(folder, 'saved.json');
  if (action === 'create') {
    const config = loadConfig(configFile, []);
    const release = lockFile(config.accountFile);
    let db, backup;
    try {
      if (pendingUpdate(configFile)) throw new Error('Finish the pending update first');
      db = new DatabaseSync(config.accountFile, { readOnly: true });
      const files = catalog(db, config);
      backup = await createBackupArchive({ config, db });
      const zipBuffer = archive(backup.archivePath);
      inspectAndRestoreBackup({ configFile, zipBuffer, inspectOnly: true });
      fs.mkdirSync(folder, { mode: 0o700 });
      privateDirectory(folder);
      fs.writeFileSync(zip, zipBuffer, { flag: 'wx', mode: 0o600 });
      const hashes = {};
      for (const { directory, name, size } of files) {
        if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid saved media directory');
        const src = path.join(directory, name),
          dest = path.join(folder, name);
        const hash = await digest(src, size);
        await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
        if ((await digest(dest, size)) !== hash) throw new Error('Copy verification failed for ' + name);
        hashes[name] = hash;
      }
      // A folder without this final receipt is incomplete and cannot be restored.
      fs.writeFileSync(manifest, JSON.stringify({ format: 1, state: fingerprint(zipBuffer), hashes }, null, 2), {
        flag: 'wx',
        mode: 0o600,
      });
      return files.length;
    } finally {
      backup?.cleanup();
      try {
        db?.close();
      } finally {
        release();
      }
    }
  }
  if (!['verify', 'restore'].includes(action)) throw new Error('Unknown backup command');
  const zipBuffer = archive(zip);
  const receipt = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (receipt.format !== 1 || receipt.state !== fingerprint(zipBuffer)) throw new Error('Mismatched state archive');
  let files;
  // Derive every destination and filename from the validated snapshot, never from the receipt.
  inspectAndRestoreBackup({
    configFile,
    zipBuffer,
    inspectOnly: true,
    inspectSnapshot: (db, config) => {
      files = catalog(db, config);
    },
  });
  if (Object.keys(receipt.hashes).length !== files.length) throw new Error('Incomplete saved media inventory');
  for (const { name, size } of files)
    if ((await digest(path.join(folder, name), size)) !== receipt.hashes[name])
      throw new Error('Checksum mismatch for ' + name);
  if (action === 'verify') return files.length;
  if (fs.existsSync(configFile)) throw new Error('Restore requires a clean installation');
  const created = [],
    dirs = new Set();
  try {
    for (const { directory, name, size } of files) {
      if (!dirs.has(directory)) {
        ensurePrivateDirectorySync(path.dirname(directory));
        fs.mkdirSync(directory, { mode: 0o700 });
        dirs.add(directory);
        privateDirectory(directory);
      }
      const target = path.join(directory, name);
      await fs.promises.copyFile(path.join(folder, name), target, fs.constants.COPYFILE_EXCL);
      created.push(target);
      if ((await digest(target, size)) !== receipt.hashes[name])
        throw new Error('Restore verification failed for ' + name);
    }
    // Publish config last, using the same no-overwrite rules as first-run setup.
    inspectAndRestoreBackup({ configFile, zipBuffer });
    return files.length;
  } catch (error) {
    for (const file of created) await fs.promises.unlink(file).catch(() => {});
    for (const directory of dirs) await fs.promises.rmdir(directory).catch(() => {});
    throw error;
  }
}
module.exports = { savedBackup };
if (require.main === module) {
  const [action, folder, flag, configFile, ...extra] = process.argv.slice(2);
  if (
    !['create', 'verify', 'restore'].includes(action) ||
    !folder ||
    flag !== '--config' ||
    !configFile ||
    extra.length
  ) {
    console.error('Usage: node scripts/backup-saved.js create|verify|restore FOLDER --config CONFIG');
    process.exitCode = 1;
  } else
    savedBackup(action, folder, configFile)
      .then(count => console.log(action + ' complete. Verified state and ' + count + ' saved media files.'))
      .catch(error => {
        console.error(error.message);
        process.exitCode = 1;
      });
}
