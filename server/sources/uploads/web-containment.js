// @ts-check
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const net = require('node:net');
const http = require('node:http');
const dns = require('node:dns');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { watchMemory } = require('../../media-tools');
const { isPublicAddress, isLocalOrReservedHostname } = require('./web-policy');

const DEFAULT_ALLOWED_PORTS = new Set([80, 443]);
let cachedContainment = null;

function detectContainmentSupport({ platform = process.platform, forceRefresh = false } = {}) {
  if (!forceRefresh && cachedContainment && cachedContainment.platform === platform) {
    return cachedContainment.result;
  }
  let result;
  if (platform !== 'linux') {
    result = {
      available: false,
      mode: 'none',
      reason: 'Server-side web link fetching requires Linux OS network/filesystem containment (bwrap).',
    };
  } else {
    try {
      const check = spawnSync(
        'bwrap',
        ['--unshare-net', '--unshare-pid', '--die-with-parent', '--ro-bind', '/', '/', 'true'],
        { windowsHide: true, timeout: 4000, stdio: 'ignore' },
      );
      if (check.status === 0) {
        result = { available: true, mode: 'bwrap-netns', reason: '' };
      } else {
        result = {
          available: false,
          mode: 'none',
          reason: 'bubblewrap (bwrap) cannot create network namespaces on this host.',
        };
      }
    } catch {
      result = {
        available: false,
        mode: 'none',
        reason: 'bubblewrap (bwrap) is not installed on this host.',
      };
    }
  }
  cachedContainment = { platform, result };
  return result;
}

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
 * Ephemeral local validating HTTP/CONNECT proxy for one contained web-fetch job.
 * Enforces proxy secret, approved ports, public-only IP validation on every request/hop,
 * direct IP dialing (anti-DNS-rebinding), request count cap, and live byte ceiling.
 * @param {{
 *   maxBytes?: number,
 *   maxRequests?: number,
 *   lookup?: typeof dns.promises.lookup,
 *   allowPrivateInTest?: boolean,
 *   allowedPorts?: Set<number>,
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
  onLimitExceeded = undefined,
  onBlocked = undefined,
} = {}) {
  const secret = crypto.randomBytes(24).toString('hex');
  const expectedAuth = 'Basic ' + Buffer.from(`uburoom:${secret}`).toString('base64');
  const activeSockets = new Set();
  let totalBytes = 0;
  let requestCount = 0;
  let blockedReason = '';
  let limitReason = '';
  let closed = false;

  const trackSocket = socket => {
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
    if (++requestCount > maxRequests) {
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
        // Also inspect 3xx Location headers to reject immediate private redirect targets early.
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
    if (++requestCount > maxRequests) {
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

  return {
    port,
    secret,
    proxyUrl,
    getBytes: () => totalBytes,
    getRequests: () => requestCount,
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
 * Executes a child process inside the configured containment boundary (Linux `bwrap-netns` with
 * a Unix-socket relay to the host-side validating proxy, or an explicit JS-only test runtime).
 */
async function runContainedProcess(
  binPath,
  args,
  {
    stagingDir,
    mode = 'bwrap-netns',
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
  if (mode !== 'bwrap-netns' && mode !== 'test-local') {
    throw Object.assign(new Error('Containment runtime is unavailable'), {
      status: 503,
      errorCode: 'containment_unavailable',
    });
  }

  let relayServer = null;
  let relaySockPath = '';
  let spawnBin = binPath;
  let spawnArgs = args;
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
      ? { SYSTEMROOT: process.env.SYSTEMROOT || 'C:\\Windows', WINDIR: process.env.WINDIR || 'C:\\Windows' }
      : {}),
  };

  if (proxy && mode === 'test-local') {
    childEnv.HTTP_PROXY = proxy.proxyUrl;
    childEnv.HTTPS_PROXY = proxy.proxyUrl;
    childEnv.ALL_PROXY = proxy.proxyUrl;
    childEnv.http_proxy = proxy.proxyUrl;
    childEnv.https_proxy = proxy.proxyUrl;
    childEnv.all_proxy = proxy.proxyUrl;
  }

  if (mode === 'bwrap-netns') {
    if (!proxy) {
      throw Object.assign(new Error('Validating proxy is required for contained execution'), { status: 500 });
    }
    relaySockPath = path.join(stagingDir, '.proxy.sock');
    relayServer = net.createServer(unixSocket => {
      const upstream = net.connect(proxy.port, '127.0.0.1');
      unixSocket.pipe(upstream);
      upstream.pipe(unixSocket);
      unixSocket.on('error', () => upstream.destroy());
      upstream.on('error', () => unixSocket.destroy());
    });
    await new Promise((resolve, reject) => {
      relayServer.once('error', reject);
      relayServer.listen(relaySockPath, () => {
        relayServer.off('error', reject);
        resolve(undefined);
      });
    });

    // Inside the unshared network namespace, run a minimal Node TCP-to-Unix relay so the
    // contained tool connects via 127.0.0.1 inside the netns without any host network route.
    const relayScript = `
      const net = require('node:net');
      const { spawn } = require('node:child_process');
      const [sockPath, authSecret, bin, ...rest] = process.argv.slice(1);
      const srv = net.createServer(client => {
        const up = net.connect(sockPath);
        client.pipe(up);
        up.pipe(client);
        client.on('error', () => up.destroy());
        up.on('error', () => client.destroy());
      });
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        const pUrl = 'http://uburoom:' + authSecret + '@127.0.0.1:' + port;
        const child = spawn(bin, rest, {
          stdio: 'inherit',
          env: {
            ...process.env,
            HTTP_PROXY: pUrl,
            HTTPS_PROXY: pUrl,
            ALL_PROXY: pUrl,
            http_proxy: pUrl,
            https_proxy: pUrl,
            all_proxy: pUrl,
            NO_PROXY: '',
            no_proxy: '',
          },
        });
        const fwd = sig => { try { child.kill(sig); } catch {} };
        process.on('SIGTERM', () => fwd('SIGTERM'));
        process.on('SIGINT', () => fwd('SIGINT'));
        child.on('close', code => {
          srv.close();
          process.exit(code ?? 1);
        });
      });
    `;

    const roBinds = [];
    for (const sysDir of ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc/ssl', '/etc/ca-certificates']) {
      if (fs.existsSync(sysDir)) roBinds.push('--ro-bind', sysDir, sysDir);
    }
    const extraDirs = new Set([path.dirname(binPath), path.dirname(process.execPath)]);
    for (const dir of extraDirs) {
      if (dir && !['/usr/bin', '/bin', '/usr/local/bin'].includes(dir) && fs.existsSync(dir)) {
        roBinds.push('--ro-bind', dir, dir);
      }
    }

    spawnBin = 'bwrap';
    spawnArgs = [
      '--unshare-net',
      '--unshare-pid',
      '--die-with-parent',
      '--new-session',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      ...roBinds,
      '--bind',
      stagingDir,
      stagingDir,
      '--chdir',
      stagingDir,
      process.execPath,
      '-e',
      relayScript,
      relaySockPath,
      proxy.secret,
      binPath,
      ...args,
    ];
  }

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(spawnBin, spawnArgs, {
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

      const memTimer = watchMemory(child, memoryLimit, undefined, 1000, () => settled || exited || !!failure, stop);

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
  } finally {
    if (relayServer) await new Promise(resolve => relayServer.close(() => resolve(undefined)));
    if (relaySockPath) await fsp.rm(relaySockPath, { force: true }).catch(() => {});
  }
}

module.exports = {
  DEFAULT_ALLOWED_PORTS,
  detectContainmentSupport,
  resolveValidatedHost,
  createJobProxy,
  runContainedProcess,
  killProcessTree,
};
