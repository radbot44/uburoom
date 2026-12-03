// @ts-check
'use strict';

const net = require('node:net');
const { parseYouTubeUrl } = require('../youtube/urls');

const MAX_URL_LENGTH = 2048;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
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

module.exports = {
  MAX_URL_LENGTH,
  isPublicAddress,
  isLocalOrReservedHostname,
  classifyUploadUrl,
};
