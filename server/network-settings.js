'use strict';
// @ts-check
/**
 * Where people watch: this computer, the home network or the internet. First-run setup and
 * Server settings → Network turn the same choice into the same `server.*` settings here.
 *
 * A saved change applies at the next restart and is on trial then: unless an operator signs in at the
 * new address in time, the previous settings come back (`createNetworkTrial`), so a mistyped address
 * cannot lock the host out.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { certificateCovers, writeCertificate } = require('./local-tls');
const { isLikelyLanHost } = require('./origins');

const PUBLISHED_PROXIES = ['172.30.0.0/24'];
const LOOPBACK_PROXIES = ['127.0.0.1', '::1'];
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const PLACES = ['computer', 'home', 'internet'];
const ROUTES = ['cloudflare', 'tailscale', 'caddy', 'https'];
/** The settings a network choice owns, in config.yaml order. */
const NETWORK_KEYS = [
  'host',
  'port',
  'public_url',
  'lan_url',
  'trusted_proxies',
  'trusted_proxy_header',
  'listen',
  'tls_cert',
  'tls_key',
];
const TRIAL_MS = 15 * 60000;
const fail = message => Object.assign(new Error(message), { status: 400, expose: true });
const bare = hostname => hostname.replace(/^\[|\]$/g, '').toLowerCase();
const hostOf = origin => bare(new URL(origin).hostname);

/** Whether an IPv4 address is in a private (home network) range. */
const privateV4 = address =>
  /^10\./.test(address) || /^192\.168\./.test(address) || /^172\.(1[6-9]|2\d|3[01])\./.test(address);

/**
 * This machine's address on the home network: the address the owner's browser used, when that is one
 * (a container or NAS), otherwise this machine's private IPv4 address.
 * @param {string|undefined} requestHost - the hostname the page was opened at
 */
function homeAddress(requestHost, interfaces = os.networkInterfaces()) {
  const literal = requestHost?.replace(/^\[|\]$/g, '');
  if (literal && net.isIP(literal) && !LOOPBACK.has(literal) && literal !== '0.0.0.0') return literal;
  const found = Object.values(interfaces)
    .flat()
    .filter(entry => entry && entry.family === 'IPv4' && !entry.internal)
    .map(entry => entry.address);
  return found.find(privateV4) || found[0];
}

function localHostnames() {
  const raw = String(os.hostname() || '')
    .trim()
    .toLowerCase();
  if (!raw || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(raw)) return [];
  return raw.includes('.') ? [raw] : [raw, raw + '.local'];
}

function parseHttpsOrigin(raw) {
  let parsed;
  try {
    parsed = new URL(typeof raw === 'string' ? raw.trim() : '');
  } catch {
    throw fail('Enter an HTTPS address like https://watch.example.com (no path)');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/'
  )
    throw fail('Enter an HTTPS address like https://watch.example.com (no path)');
  return parsed.origin;
}

/**
 * The addresses this machine offers on `port`.
 * @param {{origin: string, port: number, published: boolean, wide?: boolean}} context - `origin` is
 *   where the page is open now; `published` means a container, reached only at that address and port;
 *   `wide` means a listener beyond loopback that is not a container
 */
function networkOptions({ origin, port, published, wide = published }) {
  const browser = new URL(origin);
  const browserHost = browser.hostname.replace(/^\[|\]$/g, '');
  const loopback = LOOPBACK.has(browserHost);
  // A container knows its home address only from a page opened there.
  const local = !loopback && (net.isIP(browserHost) || isLikelyLanHost(browserHost));
  const home = published ? (local ? browserHost : undefined) : homeAddress(browserHost);
  const computer = wide || loopback ? browserHost : 'localhost';
  const visiblePort = published ? browser.port : String(port);
  const where = (/** @type {string} */ address) =>
    new URL('https://' + (net.isIPv6(address) ? '[' + address + ']' : address) + (visiblePort ? ':' + visiblePort : ''))
      .origin;
  return {
    computer: where(computer),
    home: home ? where(home) : undefined,
    computerAddress: computer,
    homeAddress: home,
  };
}

/**
 * The settings for one choice. `names` are the certificate names people open uburoom at.
 * @param {{where?: any, route?: any, publicUrl?: any, trustedProxies?: any, allowLan?: any}} choice
 * @param {{port: number, options: ReturnType<typeof networkOptions>, published: boolean, bindHost?: string, loopbackHost?: string}} context -
 *   `bindHost` is a listen address that must stay (a container's)
 */
function resolveNetwork(choice, { port, options, published, bindHost, loopbackHost = '127.0.0.1' }) {
  if (!PLACES.includes(choice.where)) throw fail('Choose where people watch');
  const direct = { listen: 'https', trustedProxies: [], trustedProxyHeader: 'x-forwarded-for' };
  if (choice.where === 'internet') {
    const publicUrl = parseHttpsOrigin(choice.publicUrl);
    const route = choice.route || 'tailscale';
    if (!ROUTES.includes(route)) throw fail('Choose how people connect');
    if (route === 'https') {
      const allowLan = choice.allowLan !== false;
      const lan = allowLan && !published;
      const lanNames = lan ? [options.homeAddress, ...localHostnames()].filter(Boolean) : [];
      return {
        ...direct,
        where: 'internet',
        route,
        port,
        host: bindHost || '0.0.0.0',
        publicUrl,
        lanUrl: lan ? 'auto' : '',
        allowLan,
        names: [...new Set(['localhost', hostOf(publicUrl), ...lanNames])],
      };
    }
    // Bare-metal Tailscale Funnel/Serve always proxies from the local tailscaled daemon over loopback;
    // ignore any hidden stale proxy draft carried over from another route.
    const trustedProxies =
      route === 'tailscale' && !published
        ? LOOPBACK_PROXIES.slice()
        : (Array.isArray(choice.trustedProxies)
            ? choice.trustedProxies
            : String(choice.trustedProxies ?? (published ? PUBLISHED_PROXIES : LOOPBACK_PROXIES).join(',')).split(',')
          )
            .map(entry => String(entry).trim())
            .filter(Boolean);
    if (!trustedProxies.length) throw fail('Enter at least one trusted proxy address or CIDR');
    // A proxy on another machine cannot reach a loopback listener.
    const local = trustedProxies.every(entry => /^(?:127\.|::1(?:\/|$))/.test(entry));
    return {
      where: 'internet',
      route,
      port,
      listen: 'http-proxy',
      host: bindHost || (local ? '127.0.0.1' : '0.0.0.0'),
      publicUrl,
      lanUrl: '',
      allowLan: false,
      trustedProxies,
      trustedProxyHeader: route === 'cloudflare' ? 'cf-connecting-ip' : 'x-forwarded-for',
      names: [],
    };
  }
  const home = choice.where === 'home';
  if (home && !options.home)
    throw fail(
      published
        ? 'Open uburoom using the Docker host’s LAN address and published port, then choose My home network'
        : 'uburoom couldn’t find this computer’s address on the network; choose This computer',
    );
  return {
    ...direct,
    where: choice.where,
    port,
    // A container or NAS is reached through its published port either way.
    host: bindHost || (home ? '0.0.0.0' : loopbackHost),
    publicUrl: home ? options.home : options.computer,
    lanUrl: home && !published ? 'auto' : '',
    names: [
      ...new Set(
        home
          ? ['localhost', options.homeAddress, ...(published ? [] : localHostnames())].filter(Boolean)
          : ['localhost', options.computerAddress].filter(Boolean),
      ),
    ],
  };
}

/** The choice a configuration amounts to, as Server settings → Network shows it. */
function networkChoice(config) {
  const host = hostOf(config.publicUrl);
  const proxied = config.listen === 'http-proxy';
  const where = proxied ? 'internet' : LOOPBACK.has(host) ? 'computer' : isLikelyLanHost(host) ? 'home' : 'internet';
  const route = !proxied
    ? where === 'internet'
      ? 'https'
      : 'tailscale'
    : config.trustedProxyHeader === 'cf-connecting-ip'
      ? 'cloudflare'
      : host.endsWith('.ts.net')
        ? 'tailscale'
        : 'caddy';
  return {
    where,
    route,
    port: config.port,
    publicUrl: config.publicUrl,
    trustedProxies: (config.trustedProxies || []).slice(),
    allowLan: !!config.lanUrl,
  };
}

/** Whether people's browsers warn about the certificate uburoom serves: nobody they trust signed it. */
function selfSigned(config) {
  if (config.listen === 'http-proxy') return false;
  try {
    const { subject, issuer } = new crypto.X509Certificate(fs.readFileSync(config.tlsCert));
    return subject === issuer;
  } catch {
    return false;
  }
}

/** What the Network panel needs besides the saved choice. */
function networkContext(config, { origin, published, runningUrl = config.publicUrl }) {
  const { computer, home } = networkOptions({ origin, port: config.port, published });
  return {
    published,
    computer,
    home,
    // Where uburoom answers now: a saved change waits for the restart.
    current: runningUrl,
    trialMinutes: TRIAL_MS / 60000,
    // For the saved settings, which a restart moves to.
    certificateWarning: selfSigned(config),
    discordRedirect: !!(config.clientId && config.clientSecret),
  };
}

/**
 * The `server.*` settings that change for `choice`, and the names its certificate needs. A hand-written
 * detail the panel does not show (a bind address, an explicit LAN address, a proxy header) stays while
 * the place and route do.
 * @param {any} config - the saved configuration, normalized
 * @param {any} choice
 * @param {{origin: string, published: boolean}} context
 */
function networkChanges(config, choice, { origin, published }) {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) throw fail('Choose where people watch');
  const port = choice.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('Use a port from 1 to 65535');
  if (published && port !== config.port) throw fail('Keep the container port used by the Docker port mapping');
  const current = networkChoice(config);
  const next = resolveNetwork(choice, {
    port,
    options: networkOptions({ origin, port, published }),
    published,
    bindHost: published ? config.host : undefined,
  });
  const kept =
    next.where === current.where && (next.where !== 'internet' || /** @type {any} */ (next).route === current.route);
  if (kept) {
    if (next.where !== 'internet') {
      const address = new URL(config.publicUrl);
      if (port !== config.port && (address.port || '443') === String(config.port)) address.port = String(port);
      next.publicUrl = address.origin;
      next.names = [...new Set([...next.names, bare(address.hostname)])];
    }
    if (next.where !== 'internet' || !!choice.allowLan === current.allowLan) next.lanUrl = config.lanUrl || '';
    if (next.listen === 'https' || next.trustedProxies.join() === current.trustedProxies.join())
      next.host = config.host;
    if (next.listen === 'http-proxy') next.trustedProxyHeader = config.trustedProxyHeader;
    else next.trustedProxies = current.trustedProxies;
  }
  const before = {
    host: config.host,
    port: config.port,
    public_url: config.publicUrl,
    lan_url: config.lanUrl || '',
    trusted_proxies: config.trustedProxies || [],
    trusted_proxy_header: config.trustedProxyHeader,
    listen: config.listen,
  };
  const after = {
    host: next.host,
    port: next.port,
    public_url: next.publicUrl,
    lan_url: next.lanUrl,
    trusted_proxies: next.trustedProxies,
    trusted_proxy_header: next.trustedProxyHeader,
    listen: next.listen,
  };
  return {
    changes: Object.fromEntries(
      Object.entries(after).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])),
    ),
    listen: next.listen,
    names: next.names,
    publicHost: hostOf(next.publicUrl),
  };
}

/** Whether uburoom made this certificate, so it may be replaced. */
function ownCertificate(pem) {
  try {
    const { subject, issuer } = new crypto.X509Certificate(pem);
    return subject === issuer && /(?:^|\n)CN=uburoom$/.test(subject);
  } catch {
    return false;
  }
}

/**
 * Makes sure an HTTPS address has a certificate for it. The configured one stays when it covers what
 * people open; otherwise uburoom makes its own in the data folder and never touches someone else's.
 * Returns the `server.*` settings to change.
 * @param {any} config
 * @param {{listen: string, names: string[], publicHost: string}} next
 */
function ensureNetworkCertificate(config, { listen, names, publicHost }) {
  if (listen !== 'https') return {};
  const read = file => {
    try {
      return fs.readFileSync(file);
    } catch {
      return undefined;
    }
  };
  const existing = read(config.tlsKey) && read(config.tlsCert);
  const own = !!existing && ownCertificate(existing);
  if (existing && certificateCovers(existing, own ? names : [publicHost])) return {};
  const directory = path.join(config.dataDirectory, 'certs');
  const certFile = path.join(directory, 'server-cert.pem'),
    keyFile = path.join(directory, 'server-key.pem');
  const target = read(certFile);
  if (target && !ownCertificate(target))
    throw fail('The certificate in the data folder doesn’t cover this address. Replace it, then save again');
  if (!target || !certificateCovers(target, names)) {
    // Names already covered stay: the running server may still be opened at them.
    const covered = target
      ? (new crypto.X509Certificate(target).subjectAltName || '')
          .split(', ')
          .map(entry => entry.replace(/^(?:DNS|IP Address):/, ''))
          .filter(Boolean)
      : [];
    const all = [...new Set([...names, ...covered])];
    writeCertificate({
      directory,
      replace: true,
      dnsNames: all.filter(name => !net.isIP(name)),
      ipAddresses: all.filter(name => net.isIP(name)),
    });
  }
  if (path.resolve(config.tlsCert) === certFile && path.resolve(config.tlsKey) === keyFile) return {};
  const setting = file => {
    const relative = path.relative(path.dirname(config.configFile), file);
    return relative.startsWith('..') || path.isAbsolute(relative) ? file : relative.split(path.sep).join('/');
  };
  return { tls_cert: setting(certFile), tls_key: setting(keyFile) };
}

/** Refuses a port that something else already uses, before a restart would fail on it. */
function assertPortFree(host, port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(fail(`Port ${port} can’t be used on this computer. Choose another port`)));
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve(undefined)));
  });
}

const trialFile = config => path.join(config.dataDirectory, 'network-trial.json');
function readTrial(config) {
  try {
    const value = JSON.parse(fs.readFileSync(trialFile(config), 'utf8'));
    return value && typeof value.previous === 'object' && typeof value.expected === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}
const clearTrial = config => fs.rmSync(trialFile(config), { force: true });
/** Records what to return to. Several saves before one restart still return to the settings that worked. */
function beginTrial(config, previous, expected) {
  const earlier = readTrial(config);
  const file = trialFile(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify({ previous: earlier?.previous || previous, expected }), {
    mode: 0o600,
  });
  fs.renameSync(file + '.tmp', file);
  return () => {
    if (earlier) fs.writeFileSync(file, JSON.stringify(earlier), { mode: 0o600 });
    else clearTrial(config);
  };
}

/**
 * The saved network change this process started with, until an operator reaches it.
 * @param {any} config
 * @param {{restore: (previous: any) => Promise<any>, restart: () => void, logger: any, delay?: number}} services
 */
function createNetworkTrial(config, { restore, restart, logger, delay = TRIAL_MS }) {
  let trial = readTrial(config);
  // Edited by hand since: that is a decision of its own.
  if (trial && JSON.stringify(networkChoice(config)) !== JSON.stringify(trial.expected)) {
    clearTrial(config);
    trial = undefined;
  }
  let timer;
  const stop = () => clearTimeout(timer);
  async function revert(reason) {
    if (!trial) return false;
    const { previous } = trial;
    trial = undefined;
    stop();
    logger.warn('Network', `${reason} Going back to ${previous.public_url || 'the previous address'}.`);
    await restore(previous);
    clearTrial(config);
    return true;
  }
  return {
    get active() {
      return !!trial;
    },
    start() {
      if (!trial) return;
      logger.info(
        'Network',
        `New address on trial: sign in at ${config.publicUrl} within ${Math.round(delay / 60000)} minutes to keep it.`,
      );
      timer = setTimeout(() => {
        revert('Nobody signed in at the new address.').then(
          done => done && restart(),
          error => logger.error('Network', 'Could not restore the previous address: ' + error.message),
        );
      }, delay);
      timer.unref();
    },
    /** An operator reached the server, so the change stays. */
    confirm() {
      if (!trial) return;
      trial = undefined;
      stop();
      clearTrial(config);
      logger.info('Network', 'New address kept.');
    },
    revert,
    stop,
  };
}

module.exports = {
  LOOPBACK,
  NETWORK_KEYS,
  PUBLISHED_PROXIES,
  LOOPBACK_PROXIES,
  assertPortFree,
  beginTrial,
  createNetworkTrial,
  ensureNetworkCertificate,
  homeAddress,
  networkChanges,
  networkChoice,
  networkContext,
  networkOptions,
  resolveNetwork,
};
