'use strict';
const http = require('node:http');
const https = require('node:https');
const { runOperation } = require('../operation');
const { trustedPeer, loopbackPeer } = require('../client-address');

const STATIC_LOG = /\.(?:js|css|svg|wasm|woff2)$/;

/** Whether a request comes from Discord Activity, and the query to carry into the page it lands on. */
function activityOf(config, req, url) {
  const origin = /^\d{17,20}$/.test(config.clientId || '') ? `https://${config.clientId}.discordsays.com` : undefined;
  let context = url.searchParams.has('frame_id');
  let query = url.search;
  if (origin) {
    try {
      const referrer = new URL(req.headers.referer);
      if (referrer.origin === origin) {
        context = true;
        query ||= referrer.search;
      }
    } catch {
      /* No usable referrer. */
    }
    context ||= req.headers.origin === origin || req.headers.host === new URL(origin).host;
  }
  return { context, query };
}

const isHealth = req => req.method === 'GET' && (req.url || '').split('?')[0] === '/health';
/** The scheme the browser used, as the proxy in front reports it. */
const forwardedProto = req =>
  String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
const PROTO_ERROR =
  'uburoom is behind a proxy (server.listen: http-proxy) and needs X-Forwarded-Proto: https from it; check the proxy publishes HTTPS and sends that header';

/**
 * Plain HTTP behind a trusted proxy (server.listen: 'http-proxy'; docs/tls-and-remote-access.md T2, T3):
 * a connection from a peer outside server.trusted_proxies is destroyed before any request is read, except
 * that this machine may ask GET /health (the container health check). Every other request, WebSocket
 * upgrades included, must say the browser used HTTPS. Returns whether a request may go on.
 * @param {import('node:http').Server} server
 * @param {any} config
 */
function guardProxy(server, config) {
  const peer = socket => socket.remoteAddress;
  server.on('connection', socket => {
    if (trustedPeer(peer(socket), config.trustedProxies)) socket.uburoomTrusted = true;
    else if (!loopbackPeer(peer(socket))) socket.destroy();
  });
  // Runs before the room socket's own upgrade handler, which ignores an already destroyed socket.
  server.prependListener('upgrade', (req, socket) => {
    if (!socket.uburoomTrusted) return socket.destroy();
    if (forwardedProto(req) !== 'https') {
      // Answer, then close once the answer is written.
      socket.end('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  return (req, res, json) => {
    if (isHealth(req)) return true;
    if (!req.socket.uburoomTrusted) {
      req.socket.destroy();
      return false;
    }
    if (forwardedProto(req) === 'https') return true;
    json(res, 421, { error: PROTO_ERROR });
    return false;
  };
}

/**
 * Browsers open spare connections ahead of time. Node does not count one that never carried a request as
 * idle, so `closeIdleConnections()` leaves it and shutdown waits for it to time out.
 * Returns a function that closes them.
 * @param {import('node:http').Server | import('node:https').Server} server
 */
function trackUnusedConnections(server) {
  // The request's socket is the TLS one; both ends of the address name the same connection.
  const name = socket => socket.remoteAddress + ' ' + socket.remotePort;
  const unused = new Map();
  server.on('connection', socket => {
    const key = name(socket);
    unused.set(key, socket);
    socket.once('close', () => unused.get(key) === socket && unused.delete(key));
  });
  for (const event of ['request', 'upgrade']) server.prependListener(event, req => unused.delete(name(req.socket)));
  return () => {
    for (const socket of unused.values()) socket.destroy();
  };
}

/**
 * The HTTPS server (or, behind a trusted proxy, plain HTTP): every request gets its security headers, a lifetime that ends with its connection, an
 * access-log line, and the route table's answer (or a 404).
 * @param {{config: any, logger: any, tls: {cert: any, key: any}, json: Function,
 *   route: (ctx: import('./router').RouteContext) => Promise<boolean>}} services
 */
/** Time a client has to send a whole request, unless its route lifts the deadline. */
const BODY_DEADLINE_MS = 15000;

/**
 * Closes the connection if `req` is not fully received within `ms`: the slow-client guard
 * Node's server.requestTimeout gives, per request. Returns a function that lifts it, for routes
 * whose large bodies are bounded by an idle timeout instead (an upload chunk on a slow uplink).
 * @param {import('node:http').IncomingMessage} req
 */
function bodyDeadline(req, ms = BODY_DEADLINE_MS) {
  if (req.complete) return () => {};
  const timer = setTimeout(() => {
    if (!req.complete) req.socket?.destroy();
  }, ms);
  timer.unref?.();
  const lift = () => clearTimeout(timer);
  req.once('close', lift);
  return lift;
}

function createHttpServer({ config, logger, tls, json, route: dispatch }) {
  let admit = (_req, _res, _json) => true;
  const handle = (req, res) => {
    if (!admit(req, res, json)) return;
    /** @type {any} */ (req).liftBodyDeadline = bodyDeadline(req);
    const lifetime = new AbortController();
    req.once('aborted', () => lifetime.abort());
    // Completed responses also close; only a lost client cancels remaining work.
    res.once('close', () => {
      if (!res.writableFinished) lifetime.abort();
    });
    return runOperation(lifetime.signal, () => {
      const start = Date.now();
      if (config.logging?.requests) {
        res.on('finish', () => {
          const path = req.url ? req.url.split('?')[0] : '';
          const isStatic = path.startsWith('/vendor/') || STATIC_LOG.test(path) || path === '/favicon.ico';
          if (isStatic && res.statusCode < 400 && !logger.isLevelEnabled('debug')) return;
          const message = `${req.method} ${path} ${res.statusCode} ${Date.now() - start}ms`;
          if (res.statusCode >= 500) logger.error('HTTP', message);
          else if (res.statusCode >= 400) logger.warn('HTTP', message);
          else logger.info('HTTP', message);
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
      if (isHealth(req)) res.setHeader('Access-Control-Allow-Origin', '*');
      // Enforce HTTPS via Strict-Transport-Security to defend against SSL/TLS stripping attacks.
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      );
      return (async () => {
        const url = new URL(req.url, config.publicUrl);
        const ctx = {
          req,
          res,
          url,
          route: url.pathname,
          activity: activityOf(config, req, url),
          json,
          flushed: (status, value) => json(res, status, value),
        };
        if (!(await dispatch(ctx))) json(res, 404, { error: 'Not found' });
      })().catch(error => {
        const status =
          error?.code === 'DISCORD_RENEWAL_UNAVAILABLE'
            ? 503
            : Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
              ? error.status
              : error instanceof SyntaxError
                ? 400
                : 500;
        if (status >= 500) logger?.error?.('http', error);
        const message =
          error?.code === 'DISCORD_RENEWAL_UNAVAILABLE'
            ? 'Discord login renewal temporarily unavailable; try again shortly'
            : error?.expose && error.message
              ? error.message
              : error instanceof SyntaxError
                ? 'Invalid JSON request body'
                : status >= 500
                  ? 'Internal server error'
                  : 'Request failed; check configuration or try again';
        if (!res.headersSent) json(res, status, { error: message });
        else res.end();
      });
    });
  };
  const server =
    config.listen === 'http-proxy'
      ? http.createServer(handle)
      : https.createServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, handle);
  if (config.listen === 'http-proxy') admit = guardProxy(server, config);
  // Each request's body deadline is its own (bodyDeadline); headers still have 10 s.
  server.requestTimeout = 0;
  server.headersTimeout = 10000;
  return server;
}
module.exports = { trackUnusedConnections, createHttpServer, bodyDeadline, BODY_DEADLINE_MS };
