'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createAssetStore, compressible } = require('./asset-store');
const { hash } = require('../core');
const { isPolicyPage, policyPage } = require('./policy-pages');
const { spriteMarkup } = require('../../shared/icons-data.mjs');

const ROOT = path.join(__dirname, '../..');
const WEB = path.join(ROOT, 'web');
const SHARED = path.join(ROOT, 'shared');
const DIAGNOSTICS = path.join(ROOT, 'diagnostics');

/** What a static directory may serve, by extension. Anything else (HTML documents, notices, manifests) is never a file. */
const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/vnd.microsoft.icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};
/**
 * What each directory keeps back, by path inside it. `web/` serves everything its types allow except these:
 * files with a route of their own and the subtitle vendor directory, which has its own strict route.
 */
const DENIED = {
  web: rel =>
    rel === 'theme.js' ||
    rel === 'service-worker.js' ||
    /^dev-gallery\./.test(rel) ||
    rel.startsWith('vendor/subtitles/'),
  shared: rel => rel === 'sync/index.js' || rel === 'sync/server-clock.mjs',
};
/** Fixed addresses for files that live elsewhere or under another name. */
const ALIASES = {
  '/assets/branding/uburoom-wordmark-brand.svg': path.join(WEB, 'assets/uburoom-wordmark-brand.svg'),
  '/assets/branding/uburoom-oomark-brand.svg': path.join(WEB, 'assets/uburoom-oomark-brand.svg'),
  '/favicon.svg': path.join(WEB, 'assets/uburoom-favicon.svg'),
  '/favicon.ico': path.join(WEB, 'assets/uburoom-favicon.ico'),
  '/vendor/hls.js': path.join(ROOT, 'node_modules/hls.js/dist/hls.min.js'),
  '/__diagnostics/codec': path.join(DIAGNOSTICS, 'codec.html'),
  '/__diagnostics/codec.js': path.join(DIAGNOSTICS, 'codec.js'),
  '/__diagnostics/codec.css': path.join(DIAGNOSTICS, 'codec.css'),
};
const ALIAS_TYPES = { '.html': 'text/html; charset=utf-8' };
/** Pages that are a single HTML document (route to file inside web/). */
const DOCUMENTS = {
  '/auth/error': 'auth-error.html',
  '/demo-discord': 'demo-discord.html',
  '/demo-plex': 'demo-plex.html',
};
const SUBTITLE_VENDOR_FILES = [
  'jassub.js',
  'jassub-worker.js',
  'jassub-worker.wasm',
  'jassub-worker-modern.wasm',
  'libbitsub.js',
  'libbitsub-renderer.js',
  'libbitsub_bg.wasm',
  'default.woff2',
];
const SUBTITLE_VENDOR = new RegExp(
  '^/vendor/subtitles/(' + SUBTITLE_VENDOR_FILES.map(name => name.replace(/[.]/g, '\\.')).join('|') + ')$',
);
function subtitleAsset(name) {
  return { file: path.join(WEB, 'vendor/subtitles', name), type: TYPES[path.extname(name)] };
}
const WASM_WORKER_SCRIPT = /^(?:\/ubuplayer-worker\.js|\/vendor\/libav\/[^/]+\.mjs)$/;
const IMMUTABLE_LIBAV_ASSET = /^\/vendor\/libav\/libav-\d+(?:\.\d+)+-[^/]+\.(?:mjs|wasm)$/;

function etagMatches(clientEtag, serverEtag) {
  if (!clientEtag) return false;
  if (clientEtag === '*') return true;
  const target = serverEtag.replace(/^W\//, '');
  return clientEtag.split(',').some(tag => tag.trim().replace(/^W\//, '') === target);
}

// Use exact, canonical names from the build for both the HTTP allowlist and
// the offline manifest. Nonserved inputs such as watch.html still pin a build.
async function listSources() {
  const sources = new Map();
  for (const [root, prefix, denied] of [
    [WEB, '/', DENIED.web],
    [SHARED, '/shared/', DENIED.shared],
  ]) {
    for (const item of await fsp.readdir(root, { recursive: true, withFileTypes: true })) {
      if (!item.isFile()) continue;
      const file = path.join(item.parentPath, item.name);
      const rel = path.relative(root, file).split(path.sep).join('/');
      sources.set(prefix + rel, { file, type: denied(rel) ? undefined : TYPES[path.extname(rel)] });
    }
  }
  return sources;
}

function acceptedEncoding(header) {
  let br = 0,
    gzip = 0;
  for (const part of header.split(',')) {
    const match = /^\s*(br|gzip)\s*(?:;\s*q\s*=\s*(0(?:\.\d*)?|1(?:\.0*)?))?\s*$/i.exec(part);
    if (!match) continue;
    const q = Number(match[2] ?? 1);
    if (match[1].toLowerCase() === 'br') br = q;
    else gzip = q;
  }
  return br && br >= gzip ? 'br' : gzip ? 'gzip' : undefined;
}

function createStaticFiles({ config }) {
  const store = createAssetStore();
  const ubuplayerEnabled = () => config?.ubuplayer !== false && config?.transcoding?.ubuplayer !== false;
  let themeScript, sources;
  function catalog() {
    return (sources ??= listSources().catch(error => {
      sources = undefined;
      throw error;
    }));
  }
  async function readAsset(file, encoding) {
    const data = await store.read(file);
    return encoding ? data.toString(encoding) : data;
  }
  async function send(req, res, content, type, { cacheControl = 'public, no-cache', file } = {}) {
    // Generated content is local to this server. A file's validator survives
    // eviction, so a matching conditional request needs no body or encoding.
    const id = file ? await store.digest(file) : hash(content);
    const etag = 'W/"' + id.slice(0, 16) + '"';
    const common = { ETag: etag, 'Cache-Control': cacheControl, Vary: 'Accept-Encoding' };
    if (cacheControl !== 'no-store' && etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, common);
      return res.end();
    }
    const raw = file ? await store.read(file) : Buffer.isBuffer(content) ? content : Buffer.from(content);
    const encoding =
      cacheControl !== 'no-store' && compressible(type, raw.length)
        ? acceptedEncoding(req.headers['accept-encoding'] || '')
        : undefined;
    const body = encoding ? await store.encoded(id, encoding, raw) : raw;
    const headers = { ...common, 'Content-Type': type, 'Content-Length': body.length };
    if (encoding) headers['Content-Encoding'] = encoding;
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  async function lookup(route) {
    if (Object.hasOwn(ALIASES, route)) {
      const file = ALIASES[route];
      return { file, type: TYPES[path.extname(file)] || ALIAS_TYPES[path.extname(file)] };
    }
    if (!TYPES[path.extname(route)]) return;
    const asset = (await catalog()).get(route);
    return asset?.type ? asset : undefined;
  }
  /** Whether a route is a static file or document, which request throttling leaves alone. */
  const isStatic = ({ route, asset }) =>
    !!asset ||
    route === '/theme.js' ||
    SUBTITLE_VENDOR.test(route) ||
    Object.hasOwn(DOCUMENTS, route) ||
    isPolicyPage(route);
  /** The static files' entries for the route table. */
  function routes() {
    return [
      {
        name: 'service policies',
        methods: ['GET', 'HEAD'],
        path: isPolicyPage,
        async handle({ req, res, route }) {
          return send(req, res, await policyPage(route, config, readAsset), 'text/html; charset=utf-8');
        },
      },
      {
        name: 'subtitle vendor files',
        methods: ['GET', 'HEAD'],
        path: SUBTITLE_VENDOR,
        async handle({ req, res, route }, match) {
          const name = match[1];
          const { file, type } = subtitleAsset(name);
          if (name.endsWith('.js'))
            res.setHeader(
              'Content-Security-Policy',
              "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self' blob:",
            );
          return send(req, res, null, type, { file });
        },
      },
      {
        name: 'documents',
        methods: ['GET', 'HEAD'],
        path: route => Object.hasOwn(DOCUMENTS, route),
        async handle({ req, res, route, json }) {
          // The demo pages exist only on isolated demo servers.
          if (!config.demo && route !== '/auth/error') return json(res, 404, { error: 'Not found' });
          return send(req, res, null, 'text/html; charset=utf-8', { file: path.join(WEB, DOCUMENTS[route]) });
        },
      },
      {
        // Development-only control gallery: exists only on isolated demo servers (scripts set
        // `demo: true`; private YAML cannot), which are themselves restricted to localhost.
        name: 'development gallery',
        methods: ['GET', 'HEAD'],
        path: /^\/__dev\/gallery(\.js|\.css)?$/,
        async handle({ req, res, route, json }, match) {
          if (!config.demo) return json(res, 404, { error: 'Not found' });
          const [file, type] = {
            '': ['dev-gallery.html', 'text/html'],
            '.js': ['dev-gallery.js', 'text/javascript'],
            '.css': ['dev-gallery.css', 'text/css'],
          }[match[1] || ''];
          let content = await readAsset(path.join(WEB, file), 'utf8');
          if (route === '/__dev/gallery')
            content = content.replace(
              '<svg id="icon-sprite" hidden aria-hidden="true" width="0" height="0"></svg>',
              spriteMarkup(),
            );
          return send(req, res, content, type + '; charset=utf-8');
        },
      },
      {
        // The page's theme script carries the branding SVGs it draws, inlined.
        name: 'theme script',
        methods: ['GET', 'HEAD'],
        path: '/theme.js',
        async handle({ req, res, route }) {
          if (!themeScript) {
            const [wordmark, favicon, script] = await Promise.all([
              readAsset(ALIASES['/assets/branding/uburoom-wordmark-brand.svg'], 'utf8'),
              // Keep the transparent mark for clients that recolor it under the legacy favicon key.
              readAsset(ALIASES['/assets/branding/uburoom-oomark-brand.svg'], 'utf8'),
              readAsset(path.join(WEB, 'theme.js'), 'utf8'),
            ]);
            const sources = { '/assets/branding/uburoom-wordmark-brand.svg': wordmark, '/favicon.svg': favicon };
            themeScript = 'window.uburoomBrandAssets=' + JSON.stringify(sources) + ';\n' + script;
          }
          return send(req, res, themeScript, 'text/javascript; charset=utf-8');
        },
      },
      {
        name: 'static files',
        methods: ['GET', 'HEAD'],
        match: ctx => ctx.asset,
        async handle({ req, res, route }, asset) {
          if (ubuplayerEnabled() && WASM_WORKER_SCRIPT.test(route)) {
            res.setHeader(
              'Content-Security-Policy',
              "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self' blob:",
            );
          }
          const cacheControl = IMMUTABLE_LIBAV_ASSET.test(route)
            ? 'public, max-age=31536000, immutable'
            : 'public, no-cache';
          return send(req, res, null, asset.type, { file: asset.file, cacheControl });
        },
      },
    ];
  }
  return { readAsset, send, lookup, isStatic, routes, catalog, digest: store.digest, close: store.close };
}
module.exports = {
  createStaticFiles,
  ALIASES,
  subtitleAsset,
  DOCUMENTS,
  SUBTITLE_VENDOR,
  SUBTITLE_VENDOR_FILES,
  WEB,
  SHARED,
};
