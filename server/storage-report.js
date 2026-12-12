'use strict';

const fs = require('node:fs').promises;
const path = require('node:path');
const { marker, webJob, videoJob, generationJob } = require('./staging');
const { subtitleBytes } = require('./room-uploads');

function group(name) {
  return { name, count: 0, bytes: 0, active: 0, items: [] };
}

async function entries(dir) {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return null;
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Only inspect the flat files in marked jobs. Never descend into unknown folders.
async function staging(row, dir, pattern, active) {
  const jobs = await entries(dir);
  if (!jobs) {
    row.unknown++;
    return;
  }
  for (const job of jobs) {
    if (!job.isDirectory() || !pattern.test(job.name)) {
      row.unknown++;
      continue;
    }
    const root = path.join(dir, job.name);
    const files = await entries(root);
    if (!files?.some(f => f.isFile() && f.name === marker)) {
      row.unknown++;
      continue;
    }
    let bytes = 0;
    for (const file of files) {
      if (!file.isFile()) continue;
      try {
        const stat = await fs.lstat(path.join(root, file.name));
        if (stat.isFile()) bytes += stat.size;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    row.bytes += bytes;
    row.count++;
    if (active(job.name)) row.active++;
    else row.items.push({ name: job.name, bytes, reason: 'Marked job without an active owner. Checked on startup.' });
  }
}

async function report({ providers, roomUploads, downloads, db }) {
  const rows = [];
  const managed = providers.list.find(p => p.storageUploads);
  const store = managed?.storageUploads || roomUploads;
  const saved = group('Saved uploads'),
    room = group('Room uploads'),
    temp = { ...group('Temporary jobs'), unknown: 0 };
  if (store.enabled || managed) {
    const now = store.now();
    for (const entry of store.entries.values()) {
      if (entry.deleting) continue;
      const row = managed && entry.roomId === 'saved' ? saved : room;
      const bytes = entry.sizeBytes + subtitleBytes(entry);
      row.count++;
      row.bytes += bytes;
      if (row === saved) continue;
      if ((entry.expiresAt <= now || entry.expiredPendingDelete) && !store.isInUse(entry))
        row.items.push({ name: entry.id + entry.ext, bytes, reason: 'Expired and no longer playing or queued' });
      else if (entry.expiresAt > now && Number.isFinite(entry.expiresAt))
        room.nextExpiry = Math.min(room.nextExpiry || Infinity, entry.expiresAt);
    }
    for (const upload of store.inProgress.values()) {
      const row = managed && upload.roomId === 'saved' ? saved : room;
      row.active++;
      row.bytes += upload.receivedBytes || 0;
    }
    rows.push(room);
  }
  const recorded = db
    .prepare("SELECT count(*) AS count FROM uploads_items WHERE scope='saved' AND status='ready'")
    .get().count;
  if (managed || recorded) {
    saved.unavailable = Math.max(0, recorded - saved.count);
    rows.unshift(saved);
    if (managed)
      await staging(temp, path.join(store.directory, '_staging'), webJob, name =>
        managed.webIngest.inProgress.has(name),
      );
  }
  if (downloads.settings.enabled) {
    await downloads.ready;
    const copies = downloads.store;
    const row = group('Prepared downloads');
    row.readers = [...copies.readers.values()].reduce((a, b) => a + b, 0);
    for (const copy of copies.copies.values()) {
      if (copy.status !== 'ready') {
        if (copy.status !== 'failed') {
          row.active++;
          row.bytes += copies.progress.get(copy.id) || 0;
        }
        continue;
      }
      row.count++;
      row.bytes += copy.size;
      if (copies.readers.get(copy.id)) continue;
      const expired = copies.now() - copy.lastUsed >= copies.keepMs;
      if (expired || !copy.holders.length)
        row.items.push({
          name: path.basename(copies.file(copy)),
          bytes: copy.size,
          reason: expired ? 'Retention period ended' : 'No remaining holders',
        });
    }
    rows.push(row);
  }
  for (const provider of providers.list) {
    const cache = provider.storageCache;
    if (!cache) continue;
    rows.push(await cache.storageReport());
    await staging(temp, cache.tmpDirectory, videoJob, name => cache.jobs.has(name.slice(0, 11)));
    await staging(temp, cache.generationDirectory, generationJob, name => cache.generations.has(name.slice(12)));
  }
  if (managed || providers.list.some(p => p.storageCache)) rows.push(temp);
  for (const row of rows) row.reclaimable = row.items.reduce((sum, item) => sum + item.bytes, 0);
  return { rows };
}

function storageReporter(services) {
  let pending;
  return () =>
    (pending ??= report(services).finally(() => {
      pending = undefined;
    }));
}
module.exports = { storageReporter };
