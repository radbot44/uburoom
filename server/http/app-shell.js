'use strict';
const path = require('node:path');
const { hash } = require('../core');
const { readBuildIdentity } = require('../build-identity');
const { WEB, SUBTITLE_VENDOR_FILES } = require('./static');
const { LOBBY, RESERVED } = require('../../shared/addresses.mjs');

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

/** @param {{config: {serverName?: string, publicUrl?: string}, files: ReturnType<typeof import('./static').createStaticFiles>,
 * build?: {version: string, commit?: string}}} services */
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
      const sources = await files.catalog();
      // Pin names and content digests, including non-routable sources such as
      // the watch template. Share the exact same bytes with the HTTP server.
      const parts = [build.version, build.commit || '', MANIFEST_BODY];
      const served = [];
      for (const route of [...sources.keys()].sort()) {
        if (NOT_SHELL.test(route.slice(1))) continue;
        const { file, type } = sources.get(route);
        parts.push(route, await files.digest(file));
        if (type) served.push(route);
      }
      for (const name of SUBTITLE_VENDOR_FILES) served.push('/vendor/subtitles/' + name);
      const digest = hash(JSON.stringify(parts)).slice(0, 16);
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
    const reserved = RESERVED.filter(name => '/' + name !== LOBBY);
    return 'self.uburoomBuild = ' + JSON.stringify({ ...pinned, reserved }) + ';\n' + source;
  }
  function routes() {
    return [
      {
        name: 'app manifest',
        methods: ['GET', 'HEAD'],
        path: MANIFEST,
        handle: ({ req, res }) => files.send(req, res, MANIFEST_BODY, 'application/manifest+json; charset=utf-8'),
      },
      {
        name: 'service worker',
        methods: ['GET', 'HEAD'],
        path: WORKER,
        async handle({ req, res }) {
          return files.send(req, res, await workerScript(), 'text/javascript; charset=utf-8');
        },
      },
    ];
  }
  /** This build's cache name, which watch documents carry so the worker can tell a newer server's pages apart. */
  const buildKey = async () => (await manifest()).cache;
  return { routes, manifest, buildKey };
}

module.exports = { createAppShell, SHELL, MANIFEST, WORKER };
