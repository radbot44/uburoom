'use strict';
const { clientAddress } = require('../client-address');
const { createRouter } = require('./router');
const { pageRoutes } = require('./pages');
const { createAppShell } = require('./app-shell');
const { mediaRoutes } = require('./media');
const { authRoutes } = require('./auth');
const { service, bootId: defaultBootId } = require('./health');
const version = require('../../package.json').version;

/**
 * The server's route table, in the order requests are tried: page redirects, the watch and account APIs,
 * the request budget, operator settings, uburoom accounts, the watch page, the app manifest and service worker, static files, media, health and
 * sign-in.
 * `rooms` finds the Watch when called; the route sets are passed built.
 * @param {{config: any, registry: any, accounts: any, sessions: any, access: any, hub: any, rooms: () => any,
 *   files: any, signIn: any, setOwnerName: (name: string) => void, watchRoutes: any, accountRoutes: any,
 *   operatorRoutes: any, uburoomAccountRoutes: import('./router').Route[],
 *   sourceSettingsRoutes?: import('./router').Route[], setupRoutes?: import('./router').Route[],
 *   lanHandoff?: () => any, lanHandoffRoutes?: import('./router').Route[], downloadRoutes?: import('./router').Route[]}} services
 */
function createRoutes({
  config,
  registry,
  accounts,
  sessions,
  access,
  hub,
  rooms,
  files,
  signIn,
  setOwnerName,
  watchRoutes,
  accountRoutes,
  operatorRoutes,
  uburoomAccountRoutes,
  sourceSettingsRoutes = [],
  setupRoutes = [],
  lanHandoff,
  lanHandoffRoutes = [],
  downloadRoutes = [],
  bootId = defaultBootId,
}) {
  const { json, throttle } = sessions;
  const appShell = createAppShell({ config, files });
  const pages = pageRoutes({ config, rooms, watchRoutes: () => watchRoutes, sessions, files, appShell });
  return createRouter(
    pages.redirects,
    [
      { name: 'watch API', handle: ({ req, res, url }) => watchRoutes.route(req, res, url) },
      { name: 'account API', handle: ({ req, res, url }) => accountRoutes.route(req, res, url) },
      // Downloads keep their own request budget: a resumed download is many range requests.
      ...downloadRoutes,
      {
        // Everything but static files shares one request budget per client.
        name: 'request budget',
        async handle(ctx) {
          const read = ['GET', 'HEAD'].includes(ctx.req.method);
          if (read) ctx.asset = await files.lookup(ctx.route);
          if (read && files.isStatic(ctx)) return false;
          if (!throttle(clientAddress(ctx.req, config) || 'local', 180))
            return json(ctx.res, 429, { error: 'Too many requests; try again shortly' });
          return false;
        },
      },
      {
        name: 'operator settings',
        handle: ({ req, res, url, flushed }) => operatorRoutes.route(req, res, url, flushed),
      },
    ],
    uburoomAccountRoutes,
    sourceSettingsRoutes,
    setupRoutes,
    lanHandoffRoutes,
    pages.documents,
    appShell.routes(),
    files.routes(),
    mediaRoutes({ config, hub, watchRoutes: () => watchRoutes }),
    [
      {
        name: 'health',
        methods: ['GET'],
        path: '/health',
        handle: ({ res }) => json(res, 200, { ok: true, service, version, bootId }),
      },
      {
        name: 'setup readiness',
        methods: ['GET'],
        path: '/setup-readiness',
        handle: ({ res }) => {
          res.setHeader('Access-Control-Allow-Origin', '*');
          return json(res, 200, { ok: true, service });
        },
      },
    ],
    authRoutes({
      config,
      registry,
      accounts,
      sessions,
      access,
      hub,
      rooms,
      signIn,
      accountRoutes: () => accountRoutes,
      watchRoutes: () => watchRoutes,
      lanHandoff,
      setOwnerName,
      files,
    }),
  );
}
module.exports = { createRoutes };
