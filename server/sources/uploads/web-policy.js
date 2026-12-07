// @ts-check
'use strict';

const net = require('node:net');
const { parseYouTubeUrl } = require('../youtube/urls');

const MAX_URL_LENGTH = 2048;
const MAX_URL_RULES = 256;
const MAX_RULE_LENGTH = 512;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WHITESPACE = /\s/;
const YOUTUBE_HOST = /(?:^|\.)(?:youtube(?:-nocookie)?\.com|youtu\.be)$/i;

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8) | n;
  }
  return value >>> 0;
}

function inCidr4(ipInt, baseInt, prefix) {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

const BLOCKED_V4 = [
  [0x00000000, 8], // 0.0.0.0/8 (this network / unspecified)
  [0x0a000000, 8], // 10.0.0.0/8 (RFC1918)
  [0x64400000, 10], // 100.64.0.0/10 (CGNAT)
  [0x7f000000, 8], // 127.0.0.0/8 (loopback)
  [0xa9fe0000, 16], // 169.254.0.0/16 (link-local / metadata)
  [0xac100000, 12], // 172.16.0.0/12 (RFC1918)
  [0xc0000000, 24], // 192.0.0.0/24 (IETF protocol)
  [0xc0000200, 24], // 192.0.2.0/24 (TEST-NET-1)
  [0xc0586300, 24], // 192.88.99.0/24 (6to4 anycast)
  [0xc0a80000, 16], // 192.168.0.0/16 (RFC1918)
  [0xc6120000, 15], // 198.18.0.0/15 (benchmarking)
  [0xc6336400, 24], // 198.51.100.0/24 (TEST-NET-2)
  [0xcb007100, 24], // 203.0.113.0/24 (TEST-NET-3)
  [0xe0000000, 4], // 224.0.0.0/4 (multicast)
  [0xf0000000, 4], // 240.0.0.0/4 (reserved & 255.255.255.255 broadcast)
];

function ipv6ToBigInt(rawIp) {
  if (rawIp.includes('%')) return null;
  let ip = rawIp.toLowerCase();
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToInt(ip.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    ip = ip.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

function inCidr6(ipBig, baseBig, prefix) {
  const shift = BigInt(128 - prefix);
  return ipBig >> shift === baseBig >> shift;
}

const BLOCKED_V6 = [
  [0x0000_0000_0000_0000_0000_0000_0000_0000n, 96], // ::/96 (unspecified, ::1 loopback, IPv4-compatible)
  [0x0000_0000_0000_0000_0000_ffff_0000_0000n, 96], // ::ffff:0:0/96 (IPv4-mapped IPv6)
  [0x0064_ff9b_0000_0000_0000_0000_0000_0000n, 96], // 64:ff9b::/96 (NAT64)
  [0x0064_ff9b_0001_0000_0000_0000_0000_0000n, 48], // 64:ff9b:1::/48 (local NAT64)
  [0x0100_0000_0000_0000_0000_0000_0000_0000n, 64], // 100::/64 (discard-only)
  [0x2001_0000_0000_0000_0000_0000_0000_0000n, 32], // 2001::/32 (Teredo)
  [0x2001_0002_0000_0000_0000_0000_0000_0000n, 48], // 2001:2::/48 (benchmarking)
  [0x2001_0db8_0000_0000_0000_0000_0000_0000n, 32], // 2001:db8::/32 (documentation)
  [0x2002_0000_0000_0000_0000_0000_0000_0000n, 16], // 2002::/16 (6to4)
  [0xfc00_0000_0000_0000_0000_0000_0000_0000n, 7], // fc00::/7 (ULA)
  [0xfe80_0000_0000_0000_0000_0000_0000_0000n, 10], // fe80::/10 (link-local)
  [0xfec0_0000_0000_0000_0000_0000_0000_0000n, 10], // fec0::/10 (site-local)
  [0xff00_0000_0000_0000_0000_0000_0000_0000n, 8], // ff00::/8 (multicast)
];

/** Returns true only when `rawIp` is a globally routable public IPv4 or IPv6 address. */
function isPublicAddress(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp || rawIp.includes('%')) return false;
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const kind = net.isIP(ip);
  if (kind === 4) {
    const num = ipv4ToInt(ip);
    if (num === null) return false;
    return !BLOCKED_V4.some(([base, prefix]) => inCidr4(num, base, prefix));
  }
  if (kind === 6) {
    const big = ipv6ToBigInt(ip);
    if (big === null) return false;
    return !BLOCKED_V6.some(([base, prefix]) => inCidr6(big, base, prefix));
  }
  return false;
}

function isLocalOrReservedHostname(host) {
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.arpa')) return true;
  if (!host.includes('.')) return true;
  return false;
}

/**
 * Classifies a pasted link without making any network requests.
 * Returns either `{ kind: 'youtube', valid, ... }`, `{ kind: 'web', valid: true, ... }`,
 * or `{ kind: 'invalid', valid: false, error }`.
 * @param {unknown} rawUrl
 */
function classifyUploadUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return { kind: 'invalid', valid: false, error: 'Paste a video or YouTube link.' };
  if (trimmed.length > MAX_URL_LENGTH || CONTROL_CHARS.test(trimmed)) {
    return { kind: 'invalid', valid: false, error: 'That link is invalid or too long.' };
  }

  // Handle bare YouTube links cleanly without falling through to generic extraction.
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    if (/^(?:www\.|m\.|music\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)\//i.test(trimmed)) {
      try {
        const parsed = parseYouTubeUrl(trimmed);
        return { kind: 'youtube', valid: true, parsed, displayDomain: 'youtube.com' };
      } catch (error) {
        return {
          kind: 'youtube',
          valid: false,
          error: error?.message || 'Paste a valid YouTube link.',
          displayDomain: 'youtube.com',
        };
      }
    }
    return { kind: 'invalid', valid: false, error: 'Paste an http:// or https:// video link.' };
  }

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { kind: 'invalid', valid: false, error: 'Paste a valid http:// or https:// video link.' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { kind: 'invalid', valid: false, error: 'Only http:// and https:// links are supported.' };
  }
  if (url.username || url.password) {
    return { kind: 'invalid', valid: false, error: 'Links with embedded usernames or passwords are not allowed.' };
  }

  const host = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (YOUTUBE_HOST.test(host)) {
    try {
      const parsed = parseYouTubeUrl(trimmed);
      return { kind: 'youtube', valid: true, parsed, displayDomain: 'youtube.com' };
    } catch (error) {
      return {
        kind: 'youtube',
        valid: false,
        error: error?.message || 'Paste a valid YouTube video or playlist link.',
        displayDomain: 'youtube.com',
      };
    }
  }

  if (url.port) {
    const expectedPort = url.protocol === 'https:' ? '443' : '80';
    if (url.port !== expectedPort) {
      return { kind: 'invalid', valid: false, error: 'Custom network ports are not allowed.' };
    }
  }

  const ipKind = net.isIP(host);
  if (ipKind) {
    if (!isPublicAddress(host)) {
      return { kind: 'invalid', valid: false, error: 'Local or private network addresses are not allowed.' };
    }
  } else if (isLocalOrReservedHostname(host)) {
    return { kind: 'invalid', valid: false, error: 'Local or internal hostnames are not allowed.' };
  }

  const displayDomain = host.startsWith('www.') && host.length > 4 ? host.slice(4) : host;
  return {
    kind: 'web',
    valid: true,
    url: url.toString(),
    displayDomain,
    hostname: host,
    port: url.protocol === 'https:' ? 443 : 80,
  };
}

/**
 * Linear-time glob matcher supporting `*` (zero or more characters) with zero regex backtracking.
 * @param {string} pattern
 * @param {string} text
 */
function matchLinearGlob(pattern, text) {
  let pi = 0;
  let ti = 0;
  let starPi = -1;
  let starTi = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === '*') {
      starPi = pi++;
      starTi = ti;
    } else if (pi < pattern.length && pattern[pi] === text[ti]) {
      pi++;
      ti++;
    } else if (starPi >= 0) {
      pi = starPi + 1;
      ti = ++starTi;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

/**
 * @typedef {{
 *   raw: string,
 *   scheme: 'http:' | 'https:' | null,
 *   host: string,
 *   subdomainsOnly: boolean,
 *   pathPattern: string | null,
 *   queryPrefix: string,
 * }} CompiledWebUrlRule
 */

/**
 * Parses and validates a single operator URL allow/block rule.
 * Returns `{ ok: true, rule }` or `{ ok: false, error }`.
 * @param {unknown} rawRule
 * @returns {{ ok: boolean, rule?: CompiledWebUrlRule, error?: string }}
 */
function parseWebUrlRule(rawRule) {
  if (typeof rawRule !== 'string') {
    return { ok: false, error: 'URL rules must be strings.' };
  }
  const raw = rawRule.trim();
  if (!raw || raw.length > MAX_RULE_LENGTH) {
    return { ok: false, error: `Each URL rule must be 1 to ${MAX_RULE_LENGTH} characters.` };
  }
  if (CONTROL_CHARS.test(raw) || WHITESPACE.test(raw)) {
    return { ok: false, error: 'URL rules cannot contain spaces or control characters.' };
  }
  if (raw.includes('#')) {
    return { ok: false, error: 'URL rules cannot include # fragments.' };
  }

  /** @type {'http:' | 'https:' | null} */
  let scheme = null;
  let rest = raw;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(raw);
  if (schemeMatch) {
    const lowered = schemeMatch[1].toLowerCase();
    if (lowered !== 'http' && lowered !== 'https') {
      return { ok: false, error: 'URL rules may only use http:// or https://.' };
    }
    scheme = lowered === 'https' ? 'https:' : 'http:';
    rest = raw.slice(schemeMatch[0].length);
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|\?|$))/.test(raw)) {
    return { ok: false, error: 'URL rules may only use http:// or https://.' };
  }

  if (!rest || rest.startsWith('/') || rest.startsWith('?')) {
    return { ok: false, error: 'URL rules must include a domain or host.' };
  }

  const slashIdx = rest.indexOf('/');
  const queryIdx = rest.indexOf('?');
  const authorityEnd =
    slashIdx >= 0 && queryIdx >= 0
      ? Math.min(slashIdx, queryIdx)
      : slashIdx >= 0
        ? slashIdx
        : queryIdx >= 0
          ? queryIdx
          : rest.length;
  let authority = rest.slice(0, authorityEnd);
  const pathAndQuery = rest.slice(authorityEnd);

  if (authority.includes('@')) {
    return { ok: false, error: 'URL rules cannot include embedded usernames or passwords.' };
  }

  let subdomainsOnly = false;
  if (authority.startsWith('*.')) {
    subdomainsOnly = true;
    authority = authority.slice(2);
  }
  if (!authority || authority.includes('*')) {
    return { ok: false, error: 'Wildcards in hosts are only supported as a leading "*." subdomain prefix.' };
  }

  let parsed;
  try {
    parsed = new URL(`${scheme || 'https:'}//${authority}${pathAndQuery}`);
  } catch {
    return { ok: false, error: `Invalid URL rule: "${raw}".` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URL rules cannot include embedded usernames or passwords.' };
  }
  if (parsed.port) {
    const validPort =
      scheme === 'https:'
        ? parsed.port === '443'
        : scheme === 'http:'
          ? parsed.port === '80'
          : parsed.port === '80' || parsed.port === '443';
    if (!validPort) {
      return { ok: false, error: 'URL rules cannot specify custom network ports.' };
    }
  }

  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!host || host.includes('*')) {
    return { ok: false, error: `Invalid host in URL rule: "${raw}".` };
  }
  const ipKind = net.isIP(host);
  if (ipKind) {
    if (subdomainsOnly) {
      return { ok: false, error: 'Subdomain wildcards cannot be used with IP addresses.' };
    }
    if (!isPublicAddress(host)) {
      return { ok: false, error: 'Local or private network addresses are not allowed in URL rules.' };
    }
  } else if (isLocalOrReservedHostname(host)) {
    return { ok: false, error: 'Local or reserved hostnames are not allowed in URL rules.' };
  }

  const queryPrefix = parsed.search || '';
  const hasExplicitPath = pathAndQuery.startsWith('/') && parsed.pathname !== '/';
  /** @type {string | null} */
  let pathPattern = null;
  if (hasExplicitPath || queryPrefix) {
    const normalizedPath = normalizePathnameForPolicy(parsed.pathname);
    if (normalizedPath === null) {
      return { ok: false, error: `Invalid percent-encoding in URL rule: "${raw}".` };
    }
    pathPattern = normalizedPath.replace(/\*+/g, '*');
  }

  return {
    ok: true,
    rule: {
      raw,
      scheme,
      host,
      subdomainsOnly,
      pathPattern,
      queryPrefix,
    },
  };
}

/**
 * Validates and deduplicates an operator URL rule list.
 * @param {unknown} rawList
 * @param {string} [label]
 * @returns {string[]}
 */
function validateWebUrlRules(rawList, label = 'URL rules') {
  if (rawList === undefined) return [];
  if (!Array.isArray(rawList)) {
    throw new Error(`${label} must be a list of URLs or domains`);
  }
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const item of rawList) {
    const parsed = parseWebUrlRule(item);
    if (!parsed.ok) throw new Error(`${label}: ${parsed.error}`);
    if (seen.has(parsed.rule.raw)) continue;
    seen.add(parsed.rule.raw);
    out.push(parsed.rule.raw);
    if (out.length > MAX_URL_RULES) {
      throw new Error(`${label} may contain at most ${MAX_URL_RULES} entries`);
    }
  }
  return out;
}

/**
 * Compiles a list of rule strings into structured rules (silently ignoring invalid entries if any).
 * @param {readonly string[] | undefined} list
 * @returns {CompiledWebUrlRule[]}
 */
function compileWebUrlRules(list) {
  if (!Array.isArray(list) || !list.length) return [];
  /** @type {CompiledWebUrlRule[]} */
  const compiled = [];
  for (const raw of list) {
    const res = parseWebUrlRule(raw);
    if (res.ok) compiled.push(res.rule);
  }
  return compiled;
}

/**
 * @param {string} host
 * @param {CompiledWebUrlRule} rule
 */
function hostMatchesRule(host, rule) {
  if (rule.subdomainsOnly) {
    return host.endsWith('.' + rule.host);
  }
  return host === rule.host || host.endsWith('.' + rule.host);
}

/**
 * @param {string} targetPath
 * @param {string} pathPattern
 */
function pathMatchesRule(targetPath, pathPattern) {
  if (pathPattern.endsWith('*')) {
    return matchLinearGlob(pathPattern, targetPath);
  }
  if (pathPattern.endsWith('/')) {
    return matchLinearGlob(pathPattern, targetPath) || matchLinearGlob(pathPattern + '*', targetPath);
  }
  return matchLinearGlob(pathPattern, targetPath) || matchLinearGlob(pathPattern + '/*', targetPath);
}

/**
 * Normalizes a URL pathname for policy matching: rejects malformed `%` escapes,
 * decodes RFC 3986 unreserved percent-encoded ASCII bytes, and collapses consecutive `/`.
 * Returns `null` if the pathname contains an invalid percent-escape.
 * @param {string} rawPath
 * @returns {string | null}
 */
function normalizePathnameForPolicy(rawPath) {
  let out = '';
  for (let i = 0; i < rawPath.length; i++) {
    const ch = rawPath[i];
    if (ch === '%') {
      if (i + 2 >= rawPath.length) return null;
      const hex = rawPath.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      const code = parseInt(hex, 16);
      const isUnreserved =
        (code >= 0x41 && code <= 0x5a) || // A-Z
        (code >= 0x61 && code <= 0x7a) || // a-z
        (code >= 0x30 && code <= 0x39) || // 0-9
        code === 0x2d || // -
        code === 0x2e || // .
        code === 0x5f || // _
        code === 0x7e; // ~
      out += isUnreserved ? String.fromCharCode(code) : '%' + hex.toUpperCase();
      i += 2;
    } else {
      out += ch;
    }
  }
  return out.replace(/\/+/g, '/');
}

/**
 * @param {string} targetSearch
 * @param {string} queryPrefix
 */
function queryMatchesRule(targetSearch, queryPrefix) {
  if (queryPrefix.endsWith('*')) {
    return matchLinearGlob(queryPrefix, targetSearch);
  }
  if (queryPrefix.endsWith('=') || queryPrefix.endsWith('&')) {
    return targetSearch.startsWith(queryPrefix);
  }
  return targetSearch === queryPrefix || targetSearch.startsWith(queryPrefix + '&');
}

/**
 * Evaluates a single compiled rule against a parsed URL.
 * @param {URL} parsedUrl
 * @param {string} normalizedHost
 * @param {string} normalizedPath
 * @param {CompiledWebUrlRule} rule
 */
function matchesWebUrlRule(parsedUrl, normalizedHost, normalizedPath, rule) {
  if (rule.scheme && parsedUrl.protocol !== rule.scheme) return false;
  if (!hostMatchesRule(normalizedHost, rule)) return false;
  if (rule.pathPattern !== null && !pathMatchesRule(normalizedPath, rule.pathPattern)) {
    return false;
  }
  if (rule.queryPrefix && !queryMatchesRule(parsedUrl.search, rule.queryPrefix)) {
    return false;
  }
  return true;
}

/**
 * Evaluates operator `blocked_urls` (first) and `allowed_urls` (second) against a classified web URL.
 * @param {string} rawUrl
 * @param {{ allowedUrls?: readonly string[], blockedUrls?: readonly string[] }} [policy]
 * @returns {{ allowed: boolean, code?: 'url_blocked' | 'url_not_allowed', error?: string }}
 */
function checkWebUrlPolicy(rawUrl, { allowedUrls = [], blockedUrls = [] } = {}) {
  const blocked = compileWebUrlRules(blockedUrls);
  const allowed = compileWebUrlRules(allowedUrls);
  if (!blocked.length && !allowed.length) return { allowed: true };

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { allowed: false, code: 'url_not_allowed', error: 'This server only allows web links from approved sites.' };
  }
  const normalizedHost = parsedUrl.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  const normalizedPath = normalizePathnameForPolicy(parsedUrl.pathname);
  if (normalizedPath === null) {
    return {
      allowed: false,
      code: blocked.length ? 'url_blocked' : 'url_not_allowed',
      error: blocked.length
        ? 'Links from this address are blocked on this server.'
        : 'This server only allows web links from approved sites.',
    };
  }

  for (const rule of blocked) {
    if (matchesWebUrlRule(parsedUrl, normalizedHost, normalizedPath, rule)) {
      return {
        allowed: false,
        code: 'url_blocked',
        error: 'Links from this address are blocked on this server.',
      };
    }
  }

  if (allowed.length) {
    const matched = allowed.some(rule => matchesWebUrlRule(parsedUrl, normalizedHost, normalizedPath, rule));
    if (!matched) {
      return {
        allowed: false,
        code: 'url_not_allowed',
        error: 'This server only allows web links from approved sites.',
      };
    }
  }

  return { allowed: true };
}

/**
 * Proxy-level check against compiled `blocked_urls` rules.
 * - For `CONNECT` tunnels (`url` omitted), checks host-only rules (`pathPattern === null && !queryPrefix`).
 * - For plain HTTP requests and 3xx redirects (`url` provided), checks all rules against the full URL.
 * @param {{ protocol?: string, hostname?: string, url?: string }} target
 * @param {readonly CompiledWebUrlRule[]} compiledBlockedRules
 */
function isProxyTargetBlocked(target, compiledBlockedRules) {
  if (!compiledBlockedRules?.length) return false;
  if (target.url) {
    let parsedUrl;
    try {
      parsedUrl = new URL(target.url);
    } catch {
      return false;
    }
    const normalizedHost = parsedUrl.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '')
      .toLowerCase();
    const normalizedPath = normalizePathnameForPolicy(parsedUrl.pathname);
    if (normalizedPath === null) return true;
    return compiledBlockedRules.some(rule => matchesWebUrlRule(parsedUrl, normalizedHost, normalizedPath, rule));
  }
  const normalizedHost = String(target.hostname || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!normalizedHost) return false;
  const protocol = target.protocol || '';
  return compiledBlockedRules.some(
    rule =>
      rule.pathPattern === null &&
      !rule.queryPrefix &&
      (!rule.scheme || !protocol || rule.scheme === protocol) &&
      hostMatchesRule(normalizedHost, rule),
  );
}

module.exports = {
  MAX_URL_LENGTH,
  MAX_URL_RULES,
  MAX_RULE_LENGTH,
  isPublicAddress,
  isLocalOrReservedHostname,
  classifyUploadUrl,
  parseWebUrlRule,
  validateWebUrlRules,
  compileWebUrlRules,
  checkWebUrlPolicy,
  isProxyTargetBlocked,
};
