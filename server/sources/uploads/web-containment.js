// @ts-check
'use strict';

const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const dns = require('node:dns');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { watchMemory } = require('../../media-tools');
const { processMemory } = require('../../process-memory');
const { isPublicAddress, isLocalOrReservedHostname } = require('./web-policy');

const DEFAULT_ALLOWED_PORTS = new Set([80, 443]);

/**
 * Resolves a host with `{ all: true }` and picks the first address only if EVERY returned address
 * is globally public (or allowed by test lookup).
 */
async function resolveValidatedHost(hostname, { lookup = dns.promises.lookup, allowPrivateInTest = false } = {}) {
  const host = String(hostname || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!host) throw Object.assign(new Error('Missing destination host'), { code: 'NETWORK_BLOCKED' });

  const ipKind = net.isIP(host);
  if (ipKind) {
    if (!allowPrivateInTest && !isPublicAddress(host)) {
      throw Object.assign(new Error('Destination address is blocked by network policy'), { code: 'NETWORK_BLOCKED' });
    }
    return { address: host, family: ipKind };
  }

  if (!allowPrivateInTest && isLocalOrReservedHostname(host)) {
    throw Object.assign(new Error('Destination hostname is blocked by network policy'), { code: 'NETWORK_BLOCKED' });
  }

  const records = await lookup(host, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (!list.length) {
    throw Object.assign(new Error('Could not resolve destination host'), { code: 'NETWORK_BLOCKED' });
  }
  for (const rec of list) {
    if (!allowPrivateInTest && !isPublicAddress(rec.address)) {
      throw Object.assign(new Error('Destination resolved to a blocked address'), { code: 'NETWORK_BLOCKED' });
    }
  }
  return list[0];
}

/**
 * Ephemeral local validating HTTP/CONNECT proxy for one web-fetch job.
 * Enforces proxy secret, operator URL blocklist, approved ports, public-only IP validation
 * on every request/hop, direct IP dialing (anti-DNS-rebinding), request count cap, and live byte ceiling.
 * @param {{
 *   maxBytes?: number,
 *   maxRequests?: number,
 *   lookup?: typeof dns.promises.lookup,
 *   allowPrivateInTest?: boolean,
 *   allowedPorts?: Set<number>,
 *   isBlockedTarget?: (target: { protocol: string, hostname: string, url?: string }) => boolean,
 *   onLimitExceeded?: (reason: string) => void,
 *   onBlocked?: (reason: string) => void,
 * }} [options]
 */
async function createJobProxy({
  maxBytes = 1024 * 1024 * 1024,
  maxRequests = 400,
  lookup = dns.promises.lookup,
  allowPrivateInTest = false,
  allowedPorts = DEFAULT_ALLOWED_PORTS,
  isBlockedTarget = undefined,
  onLimitExceeded = undefined,
  onBlocked = undefined,
} = {}) {
  const secret = crypto.randomBytes(24).toString('hex');
  const expectedAuth = 'Basic ' + Buffer.from(`uburoom:${secret}`).toString('base64');
  const activeSockets = new Set();
  let totalBytes = 0;
  let requestCount = 0;
  let requestLimit = maxRequests;
  let blockedReason = '';
  let limitReason = '';
  let closed = false;

  const trackSocket = socket => {
    if (activeSockets.has(socket)) return;
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
  };

  const destroyAll = () => {
    for (const s of [...activeSockets]) {
      try {
        s.destroy();
      } catch {}
    }
  };

  const countBytes = len => {
    if (!len || closed) return;
    totalBytes += len;
    if (totalBytes > maxBytes && !limitReason) {
      limitReason = 'Download exceeded byte limit';
      onLimitExceeded?.(limitReason);
      destroyAll();
    }
  };

  const checkAuth = headers => {
    const raw = String(headers['proxy-authorization'] || '');
    const a = Buffer.from(raw);
    const b = Buffer.from(expectedAuth);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const server = http.createServer(async (req, res) => {
    trackSocket(req.socket);
    if (closed || limitReason) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (!checkAuth(req.headers)) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="uburoom"' });
      res.end();
      return;
    }
    if (++requestCount > requestLimit) {
      limitReason = 'Too many network requests';
      onLimitExceeded?.(limitReason);
      res.writeHead(429);
      res.end();
      destroyAll();
      return;
    }
    let parsed;
    try {
      parsed = new URL(req.url || '');
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password) {
      blockedReason = 'Unsupported proxy URL scheme';
      onBlocked?.(blockedReason);
      res.writeHead(403);
      res.end();
      return;
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!allowedPorts.has(port)) {
      blockedReason = 'Blocked destination port';
      onBlocked?.(blockedReason);
      res.writeHead(403);
      res.end();
      return;
    }
    if (isBlockedTarget?.({ protocol: parsed.protocol, hostname: parsed.hostname, url: parsed.toString() })) {
      blockedReason = 'Blocked by server URL policy';
      onBlocked?.(blockedReason);
      res.writeHead(403);
      res.end();
      return;
    }
    let target;
    try {
      target = await resolveValidatedHost(parsed.hostname, { lookup, allowPrivateInTest });
    } catch (err) {
      blockedReason = err.message;
      onBlocked?.(blockedReason);
      res.writeHead(403);
      res.end();
      return;
    }

    const cleanHeaders = { ...req.headers };
    delete cleanHeaders['proxy-authorization'];
    delete cleanHeaders['proxy-connection'];
    cleanHeaders.host = parsed.host;

    const upstream = http.request(
      {
        host: target.address,
        port,
        family: target.family,
        method: req.method,
        path: parsed.pathname + parsed.search,
        headers: cleanHeaders,
      },
      upRes => {
        // Also inspect 3xx Location headers to reject private or policy-blocked redirect targets early.
        const loc = upRes.headers.location;
        if (loc && upRes.statusCode && upRes.statusCode >= 300 && upRes.statusCode < 400) {
          try {
            const nextUrl = new URL(loc, parsed);
            const nextPort = nextUrl.port ? Number(nextUrl.port) : nextUrl.protocol === 'https:' ? 443 : 80;
            if (!['http:', 'https:'].includes(nextUrl.protocol) || !allowedPorts.has(nextPort)) {
              blockedReason = 'Blocked redirect target';
              onBlocked?.(blockedReason);
              upstream.destroy();
              res.writeHead(403);
              res.end();
              return;
            }
            if (
              isBlockedTarget?.({ protocol: nextUrl.protocol, hostname: nextUrl.hostname, url: nextUrl.toString() })
            ) {
              blockedReason = 'Blocked by server URL policy';
              onBlocked?.(blockedReason);
              upstream.destroy();
              res.writeHead(403);
              res.end();
              return;
            }
          } catch {}
        }
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.on('data', chunk => countBytes(chunk.length));
        upRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on('data', chunk => countBytes(chunk.length));
    req.pipe(upstream);
  });

  server.on('connect', async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    if (closed || limitReason) {
      clientSocket.destroy();
      return;
    }
    if (!checkAuth(req.headers)) {
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="uburoom"\r\n\r\n',
      );
      clientSocket.destroy();
      return;
    }
    if (++requestCount > requestLimit) {
      limitReason = 'Too many network requests';
      onLimitExceeded?.(limitReason);
      clientSocket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      clientSocket.destroy();
      destroyAll();
      return;
    }
    const rawTarget = String(req.url || '');
    const lastColon = rawTarget.lastIndexOf(':');
    if (lastColon <= 0) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const hostname = rawTarget.slice(0, lastColon);
    const port = Number(rawTarget.slice(lastColon + 1));
    if (!Number.isInteger(port) || !allowedPorts.has(port)) {
      blockedReason = 'Blocked destination port';
      onBlocked?.(blockedReason);
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const protocol = port === 80 ? 'http:' : 'https:';
    if (isBlockedTarget?.({ protocol, hostname })) {
      blockedReason = 'Blocked by server URL policy';
      onBlocked?.(blockedReason);
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    let target;
    try {
      target = await resolveValidatedHost(hostname, { lookup, allowPrivateInTest });
    } catch (err) {
      blockedReason = err.message;
      onBlocked?.(blockedReason);
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect({ host: target.address, port, family: target.family }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) {
        countBytes(head.length);
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    trackSocket(upstream);
    upstream.on('data', chunk => countBytes(chunk.length));
    clientSocket.on('data', chunk => countBytes(chunk.length));
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(undefined);
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const proxyUrl = `http://uburoom:${secret}@127.0.0.1:${port}`;

  /**
   * Fetches a bounded UTF-8 text document strictly through this validating job proxy.
   * Every hop (including redirects) is subject to the proxy's auth, request count, byte limit,
   * port allowlist, URL blocklist, and public-IP resolution.
   * @param {string} targetUrl
   * @param {{ headers?: Record<string, string>, maxBytes?: number, signal?: AbortSignal, maxRedirects?: number, timeoutMs?: number }} [options]
   */
  async function fetchText(
    targetUrl,
    { headers = {}, maxBytes: bodyLimit = 2 * 1024 * 1024, signal, maxRedirects = 5, timeoutMs = 10_000 } = {},
  ) {
    let current = String(targetUrl || '');
    for (let hop = 0; hop <= maxRedirects; hop++) {
      signal?.throwIfAborted();
      const parsed = new URL(current);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw Object.assign(new Error('Unsupported URL scheme'), { code: 'NETWORK_BLOCKED' });
      }
      const reqHeaders = {};
      for (const [k, v] of Object.entries(headers || {})) {
        const lower = k.toLowerCase();
        if (
          lower === 'host' ||
          lower === 'proxy-authorization' ||
          lower === 'proxy-connection' ||
          lower === 'connection'
        )
          continue;
        if (typeof v === 'string') reqHeaders[k] = v;
      }
      const res = await new Promise((resolve, reject) => {
        let settled = false;
        let req;
        let tunnelSocket;
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                req?.destroy();
                tunnelSocket?.destroy();
                done(Object.assign(new Error('Proxy fetch timed out'), { code: 'ETIMEDOUT' }));
              }, timeoutMs)
            : null;
        timer?.unref?.();
        const done = (err, value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve(value);
        };
        const onAbort = () => {
          req?.destroy();
          tunnelSocket?.destroy();
          done(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        const handleResponse = response => {
          const status = response.statusCode || 0;
          const location = response.headers.location;
          if (status >= 300 && status < 400 && location) {
            response.resume();
            done(null, { redirect: new URL(location, parsed).toString() });
            return;
          }
          if (status < 200 || status >= 300) {
            response.resume();
            done(new Error(`Upstream returned HTTP ${status}`));
            return;
          }
          const chunks = [];
          let total = 0;
          response.on('data', chunk => {
            total += chunk.length;
            if (total > bodyLimit) {
              response.destroy();
              done(new Error('Document exceeded size limit'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => done(null, { text: Buffer.concat(chunks).toString('utf8') }));
          response.on('error', err => done(err));
        };

        if (parsed.protocol === 'http:') {
          req = http.request(
            {
              host: '127.0.0.1',
              port,
              agent: false,
              method: 'GET',
              path: parsed.toString(),
              headers: {
                ...reqHeaders,
                Host: parsed.host,
                'Proxy-Authorization': expectedAuth,
                'Accept-Encoding': 'identity',
              },
            },
            handleResponse,
          );
          req.on('error', err => done(err));
          req.end();
        } else {
          const destPort = parsed.port ? Number(parsed.port) : 443;
          const connectReq = http.request({
            host: '127.0.0.1',
            port,
            agent: false,
            method: 'CONNECT',
            path: `${parsed.hostname}:${destPort}`,
            headers: {
              Host: `${parsed.hostname}:${destPort}`,
              'Proxy-Authorization': expectedAuth,
            },
          });
          req = connectReq;
          connectReq.on('connect', (connectRes, socket) => {
            tunnelSocket = socket;
            if (connectRes.statusCode !== 200) {
              socket.destroy();
              done(new Error(`Proxy CONNECT failed (${connectRes.statusCode})`));
              return;
            }
            const tlsSocket = tls.connect({
              socket,
              servername: net.isIP(parsed.hostname) ? undefined : parsed.hostname,
            });
            tunnelSocket = tlsSocket;
            const innerReq = https.request(
              {
                hostname: parsed.hostname,
                port: destPort,
                path: parsed.pathname + parsed.search,
                method: 'GET',
                headers: {
                  ...reqHeaders,
                  Host: parsed.host,
                  'Accept-Encoding': 'identity',
                },
                createConnection: () => tlsSocket,
                agent: false,
              },
              handleResponse,
            );
            req = innerReq;
            innerReq.on('error', err => done(err));
            innerReq.end();
          });
          connectReq.on('error', err => done(err));
          connectReq.end();
        }
      });
      if (res.redirect) {
        current = res.redirect;
        continue;
      }
      return res.text;
    }
    throw new Error('Too many redirects');
  }

  return {
    port,
    secret,
    proxyUrl,
    fetchText,
    getBytes: () => totalBytes,
    getRequests: () => requestCount,
    increaseRequestLimit(limit) {
      if (!closed && !limitReason && Number.isSafeInteger(limit) && limit > requestLimit) requestLimit = limit;
    },
    getBlockedReason: () => blockedReason,
    getLimitReason: () => limitReason,
    async close() {
      if (closed) return;
      closed = true;
      destroyAll();
      await new Promise(resolve => server.close(() => resolve(undefined)));
    },
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, timeout: 3000 });
    } catch {}
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }
  try {
    child.kill('SIGKILL');
  } catch {}
}

/**
 * Executes a child process with a scrubbed per-job staging environment and proxy isolation
 * across Windows, macOS, Linux, and unprivileged containers.
 */
async function runContainedProcess(
  binPath,
  args,
  {
    stagingDir,
    proxy,
    timeoutMs = 120000,
    memoryLimit = 1024 * 1024 * 1024,
    maxStdoutBytes = 8 * 1024 * 1024,
    maxStderrBytes = 64 * 1024,
    signal,
    onStdoutLine,
    onStderrLine,
  },
) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
  }

  const cleanPath = process.env.PATH || (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin');
  /** @type {Record<string, string>} */
  const childEnv = {
    PATH: cleanPath,
    TEMP: stagingDir,
    TMP: stagingDir,
    TMPDIR: stagingDir,
    HOME: stagingDir,
    XDG_CONFIG_HOME: stagingDir,
    XDG_CACHE_HOME: stagingDir,
    NO_PROXY: '',
    no_proxy: '',
    ...(process.platform === 'win32'
      ? {
          SYSTEMROOT: process.env.SYSTEMROOT || 'C:\\Windows',
          WINDIR: process.env.WINDIR || 'C:\\Windows',
          SYSTEMDRIVE: process.env.SYSTEMDRIVE || 'C:',
          PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
          USERPROFILE: stagingDir,
          APPDATA: stagingDir,
          LOCALAPPDATA: stagingDir,
        }
      : {}),
  };

  if (proxy) {
    childEnv.HTTP_PROXY = proxy.proxyUrl;
    childEnv.HTTPS_PROXY = proxy.proxyUrl;
    childEnv.ALL_PROXY = proxy.proxyUrl;
    childEnv.http_proxy = proxy.proxyUrl;
    childEnv.https_proxy = proxy.proxyUrl;
    childEnv.all_proxy = proxy.proxyUrl;
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      cwd: stagingDir,
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    let stdoutLen = 0;
    let stdoutLineBuf = '';
    const stderrChunks = [];
    let stderrLen = 0;
    let stderrLineBuf = '';
    let settled = false;
    let exited = false;
    let failure = null;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(memTimer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result);
    };

    const stop = err => {
      failure ||= err;
      killProcessTree(child);
    };
    const onAbort = () => stop(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      stop(Object.assign(new Error('Web fetch timed out'), { status: 504, errorCode: 'timeout' }));
    }, timeoutMs);
    timer.unref?.();

    const memTimer = watchMemory(child, memoryLimit, processMemory, 1000, () => settled || exited || !!failure, stop);

    child.stdout?.on('data', chunk => {
      stdoutLen += chunk.length;
      if (stdoutLen > maxStdoutBytes) {
        stop(Object.assign(new Error('Process output exceeded limit'), { status: 502 }));
        return;
      }
      stdoutChunks.push(chunk);
      if (onStdoutLine) {
        stdoutLineBuf += chunk.toString('utf8');
        const lines = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = lines.pop() || '';
        for (const line of lines) onStdoutLine(line);
      }
    });

    child.stderr?.on('data', chunk => {
      if (stderrLen < maxStderrBytes) {
        const room = maxStderrBytes - stderrLen;
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
        stderrChunks.push(slice);
        stderrLen += slice.length;
      }
      if (onStderrLine) {
        stderrLineBuf += chunk.toString('utf8');
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() || '';
        for (const line of lines) onStderrLine(line);
      }
    });

    child.on('error', err => {
      finish(Object.assign(new Error(`Could not start helper: ${err.message}`), { status: 500 }));
    });
    child.on('exit', () => {
      exited = true;
      clearInterval(memTimer);
    });
    child.on('close', code => {
      if (onStdoutLine && stdoutLineBuf) onStdoutLine(stdoutLineBuf);
      if (onStderrLine && stderrLineBuf) onStderrLine(stderrLineBuf);
      if (failure) {
        finish(failure);
        return;
      }
      finish(null, {
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

module.exports = {
  DEFAULT_ALLOWED_PORTS,
  resolveValidatedHost,
  createJobProxy,
  runContainedProcess,
  killProcessTree,
};
