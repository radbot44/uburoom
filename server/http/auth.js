'use strict';
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { hash } = require('../core');
const { isAllowedBrowserOrigin, isLanRequest, unconfiguredOriginMessage } = require('../origins');
const { WEB } = require('./static');

/** Where a sign-in may send the browser afterwards: only this server's own pages. */
const RETURN_TARGETS = [
  /^\/auth\/native#[a-f0-9]{64}$/,
  /^\/watch\?room=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
  // An invite or room link can name one of the room's nights (?n=).
  /^\/room\/[a-z0-9-]+(?:\?n=[\w-]{8})?$/,
  /^\/(?:join\/[a-z]{6}-[a-z]{6}(?:\?n=[\w-]{8})?)?$/,
];
const safeReturn = target => (target && RETURN_TARGETS.some(pattern => pattern.test(target)) ? target : undefined);

/**
 * The sign-in routes: who the browser is, Admin mode, Discord sign-in and sign-out, and the native hand-off pages.
 * `accountRoutes` and `watchRoutes` are read when a request arrives, after everything is built.
 * @param {{config: any, registry: any, accounts: any, sessions: any, access: any, hub: any, rooms: () => any,
 *   signIn: ReturnType<typeof import('../identity/discord').createDiscordSignIn>, accountRoutes: () => any, watchRoutes: () => any,
 *   setOwnerName: (name: string) => void, files: any}} services
 * @returns {import('./router').Route[]}
 */
function authRoutes({
  config,
  registry,
  accounts,
  sessions,
  access,
  hub,
  rooms,
  signIn,
  accountRoutes,
  watchRoutes,
  lanHandoff,
  setOwnerName,
  files,
}) {
  const {
    COOKIES,
    logins,
    oauthReady,
    loginSeconds,
    cookieRenewedAt,
    cookie,
    cookies,
    replaceBrowserSession,
    json,
    renewCookie,
    user,
    protectedPost,
    webActor,
    body,
    discordFetch,
    discordIdentity,
  } = sessions;
  return [
    {
      name: 'browser hand-off page',
      methods: ['GET'],
      path: '/auth/handoff',
      async handle({ res }) {
        const content = await files.readAsset(path.join(WEB, 'handoff.html'));
        res.setHeader('Set-Cookie', cookie(COOKIES.handoff, randomBytes(32).toString('hex'), 60));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
      },
    },
    {
      name: 'native hand-off page',
      methods: ['GET'],
      path: '/auth/native',
      async handle({ res }) {
        const content = await files.readAsset(path.join(WEB, 'native-handoff.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
      },
    },
    {
      name: 'who am I',
      methods: ['GET'],
      path: '/api/me',
      async handle({ req, res }) {
        const login = await user(req);
        renewCookie(req, res, login, true);
        json(res, 200, {
          oauthReady,
          loggedIn: !!login,
          csrf: login?.csrf,
          owner: !!login && hub.isOwner(webActor(login)),
          name: login?.name,
          adminMode: !!login && hub.isAdmin(webActor(login)),
        });
      },
    },
    {
      name: 'admin mode',
      methods: ['POST'],
      path: '/api/admin-mode',
      async handle({ req, res }) {
        const login = await protectedPost(req),
          data = await body(req);
        if (login) await hub.refreshAdmin(webActor(login));
        if (!login || !hub.canAdmin(webActor(login)) || typeof data.enabled !== 'boolean')
          return json(res, 403, { error: 'Only an authorized administrator can change Admin mode' });
        hub.setAdminMode(webActor(login), data.enabled);
        rooms().identityChanged();
        json(res, 200, { adminMode: hub.isAdmin(webActor(login)) });
      },
    },
    {
      name: 'start Discord sign-in',
      methods: ['GET'],
      path: route => ['/auth/discord', '/auth/owner'].includes(route),
      async handle({ req, res, route, url }) {
        if (!oauthReady) return json(res, 503, { error: 'Configure Discord OAuth on the server first' });
        const returnTo = safeReturn(url.searchParams.get('return'));
        if (isLanRequest(config, req)) {
          if (config.accessPolicy && !config.accessPolicy.discord && route !== '/auth/owner') {
            return accountRoutes().failAuth(res, 'Discord authorization is disabled');
          }
          try {
            const destination = lanHandoff().begin(req, res, {
              provider: 'discord',
              ownerOnly: route === '/auth/owner',
              returnTo,
            });
            res.writeHead(302, { Location: destination });
            return res.end();
          } catch (error) {
            return accountRoutes().failAuth(res, error.message || 'Sign-in unavailable');
          }
        }
        const unconfigured = unconfiguredOriginMessage(config, req);
        if (unconfigured) return accountRoutes().failAuth(res, unconfigured);
        return signIn.start(req, res, undefined, route === '/auth/owner', returnTo);
      },
    },
    {
      name: 'finish Discord sign-in',
      methods: ['GET'],
      path: '/auth/callback',
      async handle({ req, res, url }) {
        const state = url.searchParams.get('state'),
          code = url.searchParams.get('code');
        const attempt = signIn.take(state);
        if (
          !oauthReady ||
          !state ||
          cookies(req)[COOKIES.oauth] !== state ||
          !attempt ||
          attempt.expires <= Date.now() ||
          !code ||
          code.length > 512
        )
          return json(res, 403, { error: 'Invalid or expired login; start again' });
        const linking = attempt.linkUserId ? await user(req) : undefined;
        if (
          attempt.linkUserId &&
          (!linking ||
            linking.userId !== attempt.linkUserId ||
            hash(cookies(req)[COOKIES.session] || '') !== attempt.sourceHash ||
            linking.accountRevision !== attempt.revision)
        )
          return json(res, 403, { error: 'Account changed during linking; start again' });
        const { name, oauth, ...identity } = await signIn.exchange(code, discordFetch);
        if (attempt.ownerOnly && identity.id !== config.ownerId)
          return json(res, 403, { error: 'This sign-in is reserved for the configured installation owner' });
        if (attempt.lan) {
          const location = lanHandoff().issueTicket({
            lanOrigin: attempt.lan.lanOrigin,
            lanNonceHash: attempt.lan.lanNonceHash,
            returnTo: attempt.returnTo,
            payload: attempt.lan.link
              ? { kind: 'link', provider: 'discord', subject: identity.id, name, oauth, link: attempt.lan.link }
              : { kind: 'discord-signin', id: identity.id, name, oauth },
          });
          res.writeHead(302, {
            Location: location,
            'Set-Cookie': cookie(COOKIES.oauth, '', 0),
          });
          return res.end();
        }
        if (linking) {
          if ((await user(req)) !== linking) return json(res, 403, { error: 'Account sign-in expired during linking' });
          await accountRoutes().verifiedLink(req, res, linking, 'discord', identity.id, name, undefined, oauth);
          const existing = res.getHeader('Set-Cookie');
          const previousCookies = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
          res.writeHead(302, {
            Location: '/?account=1',
            'Set-Cookie': [...previousCookies, cookie(COOKIES.oauth, '', 0)],
          });
          return res.end();
        }
        if (identity.id === config.ownerId) setOwnerName(name);
        await replaceBrowserSession(
          req,
          res,
          {
            ...discordIdentity({ userId: identity.id, name }),
            csrf: randomBytes(32).toString('hex'),
            expires: null,
            ...(oauth ? { oauth } : {}),
          },
          {
            maxAge: loginSeconds,
            extraCookies: [cookie(COOKIES.oauth, '', 0)],
          },
        );
        res.writeHead(302, { Location: safeReturn(attempt.returnTo) || '/' });
        return res.end();
      },
    },
    {
      name: 'sign out',
      methods: ['POST'],
      path: '/api/logout',
      async handle({ req, res }) {
        // Sign-out needs the existing cookie and CSRF proof, not current provider
        // eligibility: revocation or an upstream outage must not trap a login.
        const token = cookies(req)[COOKIES.session],
          id = token && hash(token),
          login = id && logins.get(id);
        if (
          !login ||
          !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
          req.headers['x-csrf-token'] !== login.csrf
        )
          return json(res, 403, { error: 'Not authorized' });
        hub.clearAdmin(webActor(login));
        logins.delete(id);
        cookieRenewedAt.delete(id);
        accounts.save();
        await watchRoutes().logout(id);
        res.setHeader('Set-Cookie', cookie(COOKIES.session, '', 0));
        json(res, 200, { ok: true });
      },
    },
  ];
}
module.exports = { authRoutes, safeReturn };
