'use strict';
// Run in a staged application, after installing hls.js. Neither URLs nor
// instance-specific documents belong in the package's variant directory.
const fs = require('node:fs/promises');
const path = require('node:path');
const { hash } = require('../core');
const { VARIANTS, compressible, encode } = require('./asset-store');
const { createStaticFiles, ALIASES, subtitleAsset, SUBTITLE_VENDOR_FILES } = require('./static');

async function prepareStatic(directory = VARIANTS) {
  const files = createStaticFiles({ config: {} });
  const sources = [...(await files.catalog()).values()].filter(asset => asset.type);
  for (const route of Object.keys(ALIASES)) sources.push(await files.lookup(route));
  sources.push(...SUBTITLE_VENDOR_FILES.map(subtitleAsset));
  const index = {};
  await fs.mkdir(directory, { recursive: true });
  for (const { file, type } of sources) {
    const raw = await fs.readFile(file);
    if (!compressible(type, raw.length)) continue;
    const id = hash(raw);
    if (index[id]) continue;
    index[id] = {};
    for (const encoding of ['br', 'gzip']) {
      const buffer = await encode(raw, encoding);
      await fs.writeFile(path.join(directory, id + '.' + encoding), buffer);
      index[id][encoding] = hash(buffer);
    }
  }
  await fs.writeFile(path.join(directory, 'index.json'), JSON.stringify(index) + '\n');
  return index;
}

if (require.main === module) {
  prepareStatic().then(index => console.log('Prepared static encodings for %d files', Object.keys(index).length));
}
module.exports = { prepareStatic };
