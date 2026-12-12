'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

const repository = 'radbot44/uburoom';
const releases = `https://github.com/${repository}/releases`;
const stable = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const compare = (a, b) =>
  Number(a.split('.')[0]) - Number(b.split('.')[0]) ||
  Number(a.split('.')[1]) - Number(b.split('.')[1]) ||
  Number(a.split('.')[2]) - Number(b.split('.')[2]);

function installKind(root = path.resolve(__dirname, '..')) {
  if (fs.existsSync(path.join(root, '.git'))) return 'git';
  if (process.platform === 'linux' && fs.existsSync('/.dockerenv')) return 'compose';
  if (process.platform === 'win32' && path.basename(root) === 'app') {
    const installation = path.resolve(root, '../../..');
    if (
      path.basename(path.dirname(path.dirname(root))) === 'versions' &&
      fs.existsSync(path.join(installation, 'current.txt'))
    )
      return fs.existsSync(path.join(installation, 'unins000.exe')) ? 'installer' : 'portable';
  }
  return 'unknown';
}

async function requestJson(url, request) {
  const response = await request(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': 'uburoom-updater' },
  });
  if (!response.ok) throw new Error(`Release server returned HTTP ${response.status}`);
  return response.json();
}

async function findUpdate({ request = fetch, installed = version, kind = installKind() } = {}) {
  const release = await requestJson(`https://api.github.com/repos/${repository}/releases/latest`, request);
  const target = String(release.tag_name || '').slice(1);
  if (release.draft || release.prerelease || release.tag_name !== `v${target}` || !stable.test(target))
    throw new Error('Invalid stable release');
  const available = stable.test(installed) && compare(target, installed) > 0;
  const notes = `${releases}/tag/v${target}`;
  const result = { installed, target, available, kind, notes, managed: false };
  if (!available) return result;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const downloadRoot = `${releases}/download/v${target}`;
  function asset(name) {
    const found = assets.find(entry => entry.name === name && entry.browser_download_url === `${downloadRoot}/${name}`);
    return found && /^sha256:[a-f0-9]{64}$/.test(found.digest) && Number.isSafeInteger(found.size) && found.size > 0
      ? { url: found.browser_download_url, digest: found.digest.slice(7), size: found.size }
      : null;
  }
  const manifest = asset('uburoom-update.json');
  if (!manifest || manifest.size > 8192) return result;
  const data = await verifiedDownload(manifest, request, null);
  const metadata = JSON.parse(data.toString('utf8'));
  if (
    metadata.format !== 1 ||
    metadata.version !== target ||
    !/^[a-f0-9]{40}$/.test(metadata.commit) ||
    typeof metadata.minimumVersion !== 'string' ||
    !stable.test(metadata.minimumVersion) ||
    compare(metadata.minimumVersion, installed) > 0
  )
    return result;
  const slot = `${target}-g${metadata.commit.slice(0, 7)}`;
  return {
    ...result,
    managed: true,
    commit: metadata.commit,
    slot,
    installer: asset(`uburoom-${slot}-setup.exe`),
    portable: asset(`uburoom-${slot}-win-x64.zip`),
    image: `ghcr.io/${repository}:${target}`,
  };
}

async function verifiedDownload(asset, request, destination) {
  const { createHash } = require('node:crypto');
  const response = await request(asset.url, { signal: AbortSignal.timeout(destination ? 600_000 : 8_000) });
  if (!response.ok || !response.body) throw new Error('Release download failed');
  const handle = destination && fs.openSync(destination, 'wx', 0o600);
  const hash = createHash('sha256');
  let total = 0;
  const chunks = [];
  try {
    for await (const part of response.body) {
      total += part.length;
      if (total > asset.size) throw new Error('Release download exceeds the published size');
      hash.update(part);
      if (handle) {
        for (let offset = 0; offset < part.length;) offset += fs.writeSync(handle, part, offset, part.length - offset);
      } else chunks.push(part);
    }
    if (total !== asset.size || hash.digest('hex') !== asset.digest)
      throw new Error('Release download verification failed');
    if (handle) fs.fsyncSync(handle);
    return destination || Buffer.concat(chunks);
  } finally {
    if (handle) fs.closeSync(handle);
  }
}

module.exports = { findUpdate, verifiedDownload, installKind };
