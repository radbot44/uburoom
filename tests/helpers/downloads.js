'use strict';
// A full app with one folders source and downloads enabled, signed-in browsers, and a byte-exact
// download client (the fixture's own requests read bodies as text).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { createHash } = require('node:crypto');
const { normalizeConfig } = require('../../server/config');
const { fixture } = require('./account-app');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * @param {any} t
 * @param {{downloads?: any, transcoding?: any, files?: Record<string, Buffer>, server?: any, folder?: string,
 *   now?: () => number}} [options] - `now` is the downloads clock (grants, item reuse, expiry).
 */
async function downloadApp(t, { downloads = {}, transcoding, files, server, folder, now } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-downloads-'));
  const films = folder || path.join(dir, 'films');
  fs.mkdirSync(films, { recursive: true });
  for (const [name, bytes] of Object.entries(files || { 'Fixture Film (2020).mkv': Buffer.alloc(0) }))
    fs.writeFileSync(path.join(films, name), bytes);
  const config = normalizeConfig(
    {
      storage: { data_directory: path.join(dir, 'data') },
      sources: [{ id: 'local', type: 'folders', libraries: [{ id: 'films', name: 'Films', paths: [films] }] }],
      downloads: { enabled: true, ...downloads },
      ...(transcoding ? { transcoding } : {}),
      ...(server ? { server } : {}),
    },
    { base: dir, discoverTools: true },
  );
  const f = await fixture(
    t,
    undefined,
    {
      sources: config.sources,
      downloads: config.downloads,
      transcoding: config.transcoding,
      ubuplayer: config.ubuplayer,
      ffmpegPath: config.ffmpegPath,
      ffprobePath: config.ffprobePath,
      dataDirectory: config.dataDirectory,
      maxConnections: config.maxConnections,
    },
    now ? { downloadsNow: now } : {},
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  await f.app.downloads.ready;
  const provider = await f.app.watch.providers.select('folders:local');
  const scope = await provider.scopeFor({});
  /** The media id of a file in the library, by its name. */
  async function mediaId(name) {
    await scope.index.refresh();
    const entry = scope.index.list('films').find(item => path.basename(item.path) === name);
    if (!entry) throw new Error('No library entry for ' + name);
    return entry.token;
  }
  /** A signed-in browser with a byte-exact `bytes(route, headers)` for download files. */
  async function person(persona = 'host') {
    const browser = f.browser();
    await browser.discord(persona);
    const cookie = () => [...browser.jar].map(([k, v]) => k + '=' + v).join('; ');
    const bytes = (route, headers = {}, { method = 'GET', onResponse } = {}) =>
      new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: 'localhost',
            port: f.app.server.address().port,
            path: route,
            method,
            ca: f.config.cert,
            headers: { Origin: f.config.publicUrl, Cookie: cookie(), ...headers },
          },
          res => {
            onResponse?.(res, req);
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            res.on('error', reject);
            res.on('aborted', () =>
              resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), aborted: true }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
    const remove = async route => {
      const csrf = await browser.csrf();
      return new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: 'localhost',
            port: f.app.server.address().port,
            path: route,
            method: 'DELETE',
            ca: f.config.cert,
            headers: { Origin: f.config.publicUrl, Cookie: cookie(), 'X-CSRF-Token': csrf || '' },
          },
          res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () =>
              resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
    };
    const me = (await browser.request('/api/watch/me')).body;
    return { browser, bytes, post: browser.post, remove, me, get: route => browser.request(route) };
  }
  return { f, dir, films, mediaId, person, scope, serverId: 'folders:local' };
}

module.exports = { downloadApp, sha256 };
