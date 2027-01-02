'use strict';

// Preloaded only in the disposable guest's old portable updater. Supply the candidate as an
// offline GitHub feed. The installed updater still verifies the bytes, build, version and slot.
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const folder = path.resolve(__dirname, '../..');
const plan = JSON.parse(fs.readFileSync(path.join(folder, 'plan.json'), 'utf8'));
const tag = 'v' + plan.version;
const assets = ['uburoom-update.json', plan.portable].map(name => ({
  name,
  size: fs.statSync(path.join(folder, name)).size,
  digest: 'sha256:' + plan.hashes[name].toLowerCase(),
  browser_download_url: `https://github.com/radbot44/uburoom/releases/download/${tag}/${name}`,
}));
globalThis.fetch = async url => {
  if (url === 'https://api.github.com/repos/radbot44/uburoom/releases/latest')
    return Response.json({ tag_name: tag, draft: false, prerelease: false, assets });
  const asset = assets.find(item => item.browser_download_url === url);
  if (!asset) throw new Error('Unexpected network request in the offline Windows rehearsal.');
  return new Response(Readable.toWeb(fs.createReadStream(path.join(folder, asset.name))));
};
