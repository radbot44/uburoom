'use strict';
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { watchPage } = require('../watch-page');
const { WEB } = require('./static');
const { SHELL } = require('./app-shell');
const { safeReturn } = require('./auth');

const ROOM_PAGE = /^\/room\/([a-z0-9-]+)$/i;
const JOIN_PAGE = /^\/join\/[^/]{1,60}$/;
/** The page that hosts the player: the lobby, a room, an invite, Discord's Activity entry and the offline shell. */
const isWatchDocument = route =>
  route === '/' || route === '/activity' || route === SHELL || ROOM_PAGE.test(route) || JOIN_PAGE.test(route);

/** The browser's content security policy for the page that hosts the player. */
function playerPolicy({ nonce, mediaOrigins = '', scriptOrigins = '', frameOrigins = '' }) {
  return `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'${scriptOrigins}; style-src 'self'${nonce ? ` 'nonce-${nonce}'` : ''}; font-src 'self'; connect-src 'self'${mediaOrigins}; media-src 'self' blob:${mediaOrigins}; worker-src 'self' blob:; img-src 'self' blob: data:; frame-src 'self'${frameOrigins}; manifest-src 'self'; base-uri 'none'; frame-ancestors 'self' https://discord.com https://*.discord.com https://*.discordsays.com; form-action 'self'`;
}

/**
 * The watch page: redirects to canonical addresses, the document itself, and the player's security policy.
 * @param {{config: any, rooms: () => any, watchRoutes: () => any, sessions: any, files: any,
 *   appShell?: {buildKey: () => Promise<string>}}} services
 * @returns {{redirects: import('./router').Route[], documents: import('./router').Route[]}}
 */
function pageRoutes({ config, rooms, watchRoutes, sessions, files, appShell }) {
  const { user, renewCookie } = sessions;
  const redirect = (res, location) => {
    res.writeHead(302, { Location: location });
    res.end();
  };
  const withQuery = (base, query) => base + (query ? '?' + query : '');
  const redirects = [
    {
      name: 'short invite redirect',
      methods: ['GET'],
      path: /^\/j\/([a-z]{6}-[a-z]{6})$/i,
      handle: ({ res, url }, match) =>
        redirect(res, withQuery('/join/' + match[1].toLowerCase(), url.searchParams.toString())),
    },
    {
      name: 'Activity entry',
      methods: ['GET'],
      match: ({ route, activity }) =>
        route === '/activity' || (activity.context && ['/auth/discord', '/auth/callback'].includes(route)),
      handle: ({ res, activity }) => redirect(res, '/' + activity.query),
    },
    {
      name: 'room without an address',
      methods: ['GET'],
      path: '/room',
      handle: ({ res, url }) => redirect(res, withQuery('/', url.searchParams.toString())),
    },
    {
      // A room's earlier addresses lead to its current one.
      name: 'renamed room',
      methods: ['GET'],
      path: ROOM_PAGE,
      async handle({ req, res, url }, match) {
        const requested = match[1].toLowerCase();
        const open = [...rooms().rooms.values()].find(room => room.previousSlugs?.has(requested));
        if (!open || !open.slug || open.slug === requested) return false;
        const auth = await watchRoutes().authorized(req);
        if (!auth || !rooms().hub.authorize(auth.actor, open, 'room.view').ok) return false;
        return redirect(res, withQuery('/room/' + encodeURIComponent(open.slug), url.searchParams.toString()));
      },
    },
    {
      name: 'legacy watch address',
      methods: ['GET'],
      path: '/watch',
      async handle({ req, res, url }) {
        const requested = url.searchParams.get('room');
        const auth = requested && (await watchRoutes().authorized(req));
        if (auth) {
          try {
            const record = rooms().roomState.store.get(requested);
            if (
              record?.slug &&
              rooms().hub.authorize(auth.actor, rooms().rooms.get(record.id) || record, 'room.view').ok
            ) {
              url.searchParams.delete('room');
              return redirect(res, withQuery('/room/' + encodeURIComponent(record.slug), url.searchParams.toString()));
            }
          } catch {
            /* No such room: the lobby. */
          }
        }
        return redirect(res, withQuery('/', url.searchParams.toString()));
      },
    },
  ];
  const documents = [
    {
      // The player's security policy, and a per-response nonce for OverlayScrollbars' own inline <style>.
      name: 'player security policy',
      async handle(ctx) {
        const { req, res, route, activity } = ctx;
        const document = isWatchDocument(route);
        if (!document && route !== '/__diagnostics/codec') return false;
        ctx.nonce = document ? randomBytes(16).toString('base64') : undefined;
        // A provider's own server is named only when it delivers to this page directly.
        const origins = document && !activity.context ? (await watchRoutes().deliveryOrigins?.(req)) || [] : [];
        const embed = document && !activity.context ? watchRoutes().embedPolicy?.() || {} : {};
        if (embed.referrerPolicy) res.setHeader('Referrer-Policy', embed.referrerPolicy);
        res.setHeader(
          'Content-Security-Policy',
          playerPolicy({
            nonce: ctx.nonce,
            mediaOrigins: origins.map(origin => ' ' + origin).join(''),
            scriptOrigins: (embed.scriptSrc || []).map(origin => ' ' + origin).join(''),
            frameOrigins: (embed.frameSrc || []).map(origin => ' ' + origin).join(''),
          }),
        );
        return false;
      },
    },
    {
      name: 'watch page',
      methods: ['GET', 'HEAD'],
      path: route => isWatchDocument(route) || route === '/watch',
      async handle(ctx) {
        const { req, res, route } = ctx;
        // The service worker compares this with its own build to tell a newer server's pages apart.
        if (appShell) res.setHeader('Uburoom-Build', await appShell.buildKey());
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end();
        }
        // The offline shell is kept by the service worker, so it carries no one's data and renews no sign-in.
        const shell = route === SHELL;
        const code = !ctx.activity.context && /^\/join\/([a-z]{6}-?[a-z]{6})$/i.exec(route)?.[1];
        const [initial, template, invite] = await Promise.all([
          shell ? { offlineShell: true } : watchRoutes().bootstrap(req),
          files.readAsset(path.join(WEB, 'watch.html'), 'utf8'),
          code ? watchRoutes().inviteCard(req, code.toLowerCase(), ctx.url.searchParams.get('n')) : undefined,
        ]);
        if (!shell) {
          const current = await user(req);
          if (current) renewCookie(req, res, current);
        }
        // A provider link can be followed before session.js runs. Return only to a
        // validated address supplied by this browser, without looking up the room.
        const query = ctx.url.searchParams;
        const room = ROOM_PAGE.exec(route)?.[1] || query.get('room');
        const returnTo = safeReturn(query.get('return')) || (room && safeReturn('/room/' + room));
        const html = watchPage(template, initial, ctx.nonce, returnTo, invite?.());
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      },
    },
  ];
  return { redirects, documents };
}
module.exports = { pageRoutes };
