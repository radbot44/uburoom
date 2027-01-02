'use strict';

// Build a source index from the exact installed packages, including binNMUs and epoch prefixes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const snapshot = 'https://snapshot.debian.org';

function packagesFromInventory(inventory) {
  const sources = new Map();
  for (const line of inventory.trim().split(/\r?\n/)) {
    const [name, version, source, release] = line.split('\t');
    assert(name && version && source && release, 'Incomplete installed package metadata');
    const sourceIndex = `${snapshot}/mr/package/${encodeURIComponent(source)}/${encodeURIComponent(release)}/srcfiles`;
    if (!sources.has(sourceIndex)) sources.set(sourceIndex, { source, version: release, sourceIndex, binaries: [] });
    sources.get(sourceIndex).binaries.push({ name, version });
  }
  return [...sources.values()];
}

function sourceFiles(pkg, data) {
  assert.equal(data.package, pkg.source);
  assert.equal(data.version, pkg.version);
  assert(data.result?.length, 'No matching source files at ' + pkg.sourceIndex);
  return data.result.map(({ hash }) => {
    assert.match(hash, /^[a-f0-9]{40}$/);
    return { sha1: hash, url: `${snapshot}/file/${hash}` };
  });
}

async function resolveSource(pkg) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(pkg.sourceIndex, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status} at ${pkg.sourceIndex}`);
      return sourceFiles(pkg, await response.json());
    } catch (error) {
      if (attempt === 3 || error instanceof assert.AssertionError) throw error;
      await delay(1000 * 2 ** attempt);
    }
  }
}

async function sourceRecord(work, info, inventory) {
  const packages = packagesFromInventory(inventory);
  const pending = packages.values();
  async function lookup() {
    for (const item of pending) item.files = await resolveSource(item);
  }
  await Promise.all(Array.from({ length: 4 }, lookup));
  const index = `docker-debian-sources-${info.version}.json`;
  const record = { applicationCommit: info.commit, manifest: info.digest, platform: info.platform, packages };
  fs.writeFileSync(path.join(work, index), JSON.stringify(record, null, 2) + '\n');
  fs.writeFileSync(path.join(work, 'debian-packages.tsv'), inventory + '\n');
  fs.writeFileSync(
    path.join(work, 'DOCKER-SOURCES.md'),
    `# uburoom ${info.version} Docker sources

- Image \`${info.image}@${info.digest}\` for ${info.platform}
- Application revision \`${info.commit}\`
- Docker Hub base image \`${info.base}\`
- [Node.js ${info.node} source](https://nodejs.org/dist/${info.node}/node-${info.node}.tar.xz)
- Debian FFmpeg \`${info.ffmpeg}\`

The source directory includes the tracked application, Dockerfile, .dockerignore, package lock and license.
The build pins the Dockerfile's FROM line to the digest above and supplies UBUROOM_REVISION.
See debian-packages.tsv for installed versions and ${index} for the matching Debian Snapshot source files.
Debian package notices are in /usr/share/doc in the image.
`,
  );
  return ['DOCKER-SOURCES.md', 'debian-packages.tsv', index];
}

module.exports = { packagesFromInventory, sourceFiles, sourceRecord };
