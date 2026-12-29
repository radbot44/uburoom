'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const { hash } = require('../core');

const VARIANTS = path.resolve(__dirname, '../../static-variants');
const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);
const compressible = (type, size) =>
  size >= 256 && /^(text\/|image\/svg\+xml|application\/(javascript|wasm))/.test(type);
const encode = (raw, encoding) =>
  encoding === 'br' ? brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } }) : gzip(raw, { level: 6 });

// Packages carry a content-addressed index outside the served directories. A
// source checkout, changed file or missing variant takes the same async path.
async function readIndex(directory) {
  try {
    return JSON.parse(await fs.readFile(path.join(directory, 'index.json'), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * One store per server. Only canonical files and fixed public responses enter
 * it. Retain small validators for the build even if the byte cache evicts a
 * large buffer. Both reads and encodes are shared across concurrent installs.
 */
function createAssetStore({ directory = VARIANTS, budget = 32 * 1024 * 1024 } = {}) {
  const metadata = new Map();
  const cache = new Map();
  const pending = new Map();
  const queue = [];
  let index,
    bytes = 0,
    active = 0,
    closed = false;

  function cached(key, load) {
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    if (pending.has(key)) return pending.get(key);
    const job = load()
      .then(buffer => {
        if (!closed && buffer.length <= budget) {
          while (bytes + buffer.length > budget) {
            const oldest = cache.keys().next().value;
            bytes -= cache.get(oldest).length;
            cache.delete(oldest);
          }
          cache.set(key, buffer);
          bytes += buffer.length;
        }
        return buffer;
      })
      .finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  }

  function read(file) {
    return cached(file, async () => {
      const raw = await fs.readFile(file);
      const digest = hash(raw);
      if (metadata.has(file) && metadata.get(file) !== digest)
        throw new Error('Static file changed. Restart the server.');
      if (!closed) metadata.set(file, digest);
      return raw;
    });
  }

  async function digest(file) {
    if (!metadata.has(file)) await read(file);
    return metadata.get(file);
  }

  // Leave libuv capacity for reads and other users of the thread pool. Only
  // one job per distinct build digest and encoding can be active or waiting.
  async function variant(id, encoding, raw) {
    index ??= readIndex(directory);
    const expected = (await index)?.[id]?.[encoding];
    if (expected) {
      try {
        const file = await fs.readFile(path.join(directory, id + '.' + encoding));
        if (hash(file) === expected) return file;
      } catch {
        // A missing package optimization must not prevent offline installation.
      }
    }
    if (active >= 2) await new Promise(resolve => queue.push(resolve));
    else active++;
    try {
      return await encode(raw, encoding);
    } finally {
      if (queue.length) queue.shift()();
      else active--;
    }
  }

  return {
    read,
    digest,
    encoded: (id, encoding, raw) => cached(id + '.' + encoding, () => variant(id, encoding, raw)),
    close() {
      closed = true;
      cache.clear();
      metadata.clear();
      bytes = 0;
    },
  };
}
module.exports = { createAssetStore, compressible, encode, VARIANTS };
