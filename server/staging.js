'use strict';

const fs = require('node:fs');
const path = require('node:path');
const fsp = fs.promises;

// Containers may predate uburoom. Only an exclusively created, marked job
// directory belongs to us, even when a neighbor happens to match its name.
const webJob = /^[a-f0-9]{24}$/;
const videoJob = /^[A-Za-z0-9_-]{11}-[a-f0-9]{8}$/;
const generationJob = /^[A-Za-z0-9_-]{11}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const marker = '.uburoom-job';

async function createJobDirectory(directory) {
  const root = path.dirname(directory);
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await fsp.lstat(root)).isDirectory()) throw new Error('Staging requires a plain directory');
  await fsp.mkdir(directory, { mode: 0o700 });
  try {
    await fsp.writeFile(path.join(directory, marker), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await fsp.rmdir(directory).catch(() => {});
    throw error;
  }
}

function* leftoverJobs(root, pattern) {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error('Staging requires a plain directory');
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !pattern.test(entry.name)) continue;
    const job = path.join(root, entry.name);
    if (fs.lstatSync(path.join(job, marker), { throwIfNoEntry: false })?.isFile()) yield job;
  }
}

module.exports = { marker, webJob, videoJob, generationJob, createJobDirectory, leftoverJobs };
