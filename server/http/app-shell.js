'use strict';
const fsp = require('node:fs').promises;
const path = require('node:path');
const { hash } = require('../core');
const { readBuildIdentity } = require('../build-identity');
const { WEB, SHARED, SUBTITLE_VENDOR_FILES } = require('./static');

/**
 * The installable app: its manifest, and the service worker that keeps the app shell and player files for
 * offline use. The worker caches only the files listed here (never an API, socket or media response) under one
 * name per build, so an update replaces the whole set at once. See docs/development.md (installable app).
 */

/** The offline shell: the watch page with no one's data in it, which the worker shows when the server can't be reached. */
const SHELL = '/offline';
const WORKER = '/service-worker.js';
const MANIFEST = '/manifest.webmanifest';

/** web/ files the watch page never loads: other pages, demo and development files, and the Discord Activity's SDK. */
const NOT_SHELL =
  /^(?:setup\/|dev-gallery\.|demo-|account-password\.|auth-error\.|handoff\.|lan-handoff\.|native-handoff\.|policy\.css$|service-worker\.js$|vendor\/discord-sdk\.js$)/;
/** Addresses the page loads that are generated or not files at their own path. */
const FIXED = [
  SHELL,
  MANIFEST,
  '/theme.js',
  '/favicon.svg',
  '/favicon.ico',
  '/assets/branding/uburoom-wordmark-brand.svg',
  '/assets/branding/uburoom-oomark-brand.svg',
];

/**
 * The manifest. Each server is its own installed app (the browser keys it by origin), so its name says which
 * server: `server.name`, or the public address's host when that is blank.
 * @param {{serverName?: string, publicUrl?: string}} config
 */
const manifestBody = config => {
  const label = config.serverName || new URL(config.publicUrl || 'https://localhost').host;
  return JSON.stringify({
    name: 'uburoom · ' + label,
    short_name: label,
    description: 'Watch together',
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#101217',
    theme_color: '#101217',
    icons: [
      { src: '/assets/app-icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/assets/app-icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/assets/app-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
};

/** Every file under `root`, as paths relative to it with forward slashes. */
async function walk(root, dir = root) {
  const out = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(root, full)));
    else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out;
}

/**
 * @param {{config: {serverName?: string, publicUrl?: string}, files: {lookup: (route: string) => Promise<{file: string}|undefined>,
 *   readAsset: (file: string, encoding?: BufferEncoding) => Promise<any>, send: Function},
 *   build?: {version: string, commit?: string}}} services
 */
function createAppShell({ config, files, build = readBuildIdentity() }) {
  // Read once: the name, like every setting, applies after a restart.
  const MANIFEST_BODY = manifestBody(config);
  /** @type {Promise<{cache: string, files: string[]}>|undefined} */
  let precache;
  /**
   * The files the worker keeps, and the cache name that pins them: the app version, then a hash of the commit and
   * every source the page is built from. The commit itself stays private; a change to any file renews the cache.
   */
  function manifest() {
    precache ??= (async () => {
      const sources = [
        ...(await walk(WEB))
          .filter(rel => !NOT_SHELL.test(rel))
          .map(rel => ({ route: '/' + rel, file: path.join(WEB, rel) })),
        ...(await walk(SHARED)).map(rel => ({ route: '/shared/' + rel, file: path.join(SHARED, rel) })),
      ].sort((a, b) => (a.route < b.route ? -1 : 1));
      // Sources served under another route (theme.js, the subtitle vendor files, watch.html) count too.
      const parts = [Buffer.from(build.version + '\n' + (build.commit || '') + '\n' + MANIFEST_BODY)];
      for (const { route, file } of sources) parts.push(Buffer.from('\n' + route + '\n'), await fsp.readFile(file));
      const served = [];
      for (const { route } of sources) if (await files.lookup(route)) served.push(route);
      for (const name of SUBTITLE_VENDOR_FILES) served.push('/vendor/subtitles/' + name);
      const digest = hash(Buffer.concat(parts)).slice(0, 16);
      return { cache: 'uburoom-' + build.version + '-' + digest, files: [...FIXED, ...served] };
    })().catch(error => {
      precache = undefined;
      throw error;
    });
    return precache;
  }
  /** The worker script: its build, then web/service-worker.js. */
  async function workerScript() {
    const [pinned, source] = await Promise.all([
      manifest(),
      files.readAsset(path.join(WEB, 'service-worker.js'), 'utf8'),
    ]);
    return 'self.uburoomBuild = ' + JSON.stringify(pinned) + ';\n' + source;
  }
  function routes() {
    return [
      {
        name: 'app manifest',
        methods: ['GET', 'HEAD'],
        path: MANIFEST,
        handle: ({ req, res, route }) =>
          files.send(req, res, MANIFEST_BODY, 'application/manifest+json; charset=utf-8', route),
      },
      {
        name: 'service worker',
        methods: ['GET', 'HEAD'],
        path: WORKER,
        async handle({ req, res, route }) {
          const pinned = await manifest();
          files.send(req, res, await workerScript(), 'text/javascript; charset=utf-8', route + ':' + pinned.cache);
        },
      },
    ];
  }
  /** This build's cache name, which watch documents carry so the worker can tell a newer server's pages apart. */
  const buildKey = async () => (await manifest()).cache;
  return { routes, manifest, buildKey };
}

module.exports = { createAppShell, SHELL, MANIFEST, WORKER };
