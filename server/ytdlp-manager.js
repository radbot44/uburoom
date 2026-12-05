// @ts-check
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { findOnPath } = require('./media-tools');
const { resolveBinary } = require('./sources/youtube/ytdlp');

// Official yt-dlp release signing key (Simon Sawicki <contact@grub4k.xyz>).
// Fingerprint: AC0C BBE6 848D 6A87 3464 AF4E 57CF 6593 3B5A 7581
const YT_DLP_SIGNING_FINGERPRINT = 'AC0CBBE6848D6A873464AF4E57CF65933B5A7581';
const YT_DLP_PUBLIC_KEY_ARMOR = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mQINBGP78C4BEAD0rF9zjGPAt0thlt5C1ebzccAVX7Nb1v+eqQjk+WEZdTETVCg3
WAM5ngArlHdm/fZqzUgO+pAYrB60GKeg7ffUDf+S0XFKEZdeRLYeAaqqKhSibVal
DjvOBOztu3W607HLETQAqA7wTPuIt2WqmpL60NIcyr27LxqmgdN3mNvZ2iLO+bP0
nKR/C+PgE9H4ytywDa12zMx6PmZCnVOOOu6XZEFmdUxxdQ9fFDqd9LcBKY2LDOcS
Yo1saY0YWiZWHtzVoZu1kOzjnS5Fjq/yBHJLImDH7pNxHm7s/PnaurpmQFtDFruk
t+2lhDnpKUmGr/I/3IHqH/X+9nPoS4uiqQ5HpblB8BK+4WfpaiEg75LnvuOPfZIP
KYyXa/0A7QojMwgOrD88ozT+VCkKkkJ+ijXZ7gHNjmcBaUdKK7fDIEOYI63Lyc6Q
WkGQTigFffSUXWHDCO9aXNhP3ejqFWgGMtCUsrbkcJkWuWY7q5ARy/05HbSM3K4D
U9eqtnxmiV1WQ8nXuI9JgJQRvh5PTkny5LtxqzcmqvWO9TjHBbrs14BPEO9fcXxK
L/CFBbzXDSvvAgArdqqlMoncQ/yicTlfL6qzJ8EKFiqW14QMTdAn6SuuZTodXCTi
InwoT7WjjuFPKKdvfH1GP4bnqdzTnzLxCSDIEtfyfPsIX+9GI7Jkk/zZjQARAQAB
tDdTaW1vbiBTYXdpY2tpICh5dC1kbHAgc2lnbmluZyBrZXkpIDxjb250YWN0QGdy
dWI0ay54eXo+iQJOBBMBCgA4FiEErAy75oSNaoc0ZK9OV89lkztadYEFAmP78C4C
GwMFCwkIBwIGFQoJCAsCBBYCAwECHgECF4AACgkQV89lkztadYEVqQ//cW7TxhXg
7Xbh2EZQzXml0egn6j8QaV9KzGragMiShrlvTO2zXfLXqyizrFP4AspgjSn/4NrI
8mluom+Yi+qr7DXT4BjQqIM9y3AjwZPdywe912Lxcw52NNoPZCm24I9T7ySc8lmR
FQvZC0w4H/VTNj/2lgJ1dwMflpwvNRiWa5YzcFGlCUeDIPskLx9++AJE+xwU3LYm
jQQsPBqpHHiTBEJzMLl+rfd9Fg4N+QNzpFkTDW3EPerLuvJniSBBwZthqxeAtw4M
UiAXh6JvCc2hJkKCoygRfM281MeolvmsGNyQm+axlB0vyldiPP6BnaRgZlx+l6MU
cPqgHblb7RW5j9lfr6OYL7SceBIHNv0CFrt1OnkGo/tVMwcs8LH3Ae4a7UJlIceL
V54aRxSsZU7w4iX+PB79BWkEsQzwKrUuJVOeL4UDwWajp75OFaUqbS/slDDVXvK5
OIeuth3mA/adjdvgjPxhRQjA3l69rRWIJDrqBSHldmRsnX6cvXTDy8wSXZgy51lP
m4IVLHnCy9m4SaGGoAsfTZS0cC9FgjUIyTyrq9M67wOMpUxnuB0aRZgJE1DsI23E
qdvcSNVlO+39xM/KPWUEh6b83wMn88QeW+DCVGWACQq5N3YdPnAJa50617fGbY6I
gXIoRHXkDqe23PZ/jURYCv0sjVtjPoVC+bg=
=bJkn
-----END PGP PUBLIC KEY BLOCK-----`;

const RELEASE_API_URL = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const MAX_META_BYTES = 1024 * 1024;
const MAX_SIG_BYTES = 64 * 1024;
const MAX_BIN_BYTES = 128 * 1024 * 1024;
const SAFE_TAG = /^[A-Za-z0-9._-]{1,64}$/;

function parseYtDlpTag(tag) {
  const match = /^(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d+))?$/.exec(String(tag || '').trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? Number(match[4]) : 0];
}

function compareYtDlpTags(a, b) {
  const pa = parseYtDlpTag(a);
  const pb = parseYtDlpTag(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 4; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

const DIGEST_INFO_PREFIX = {
  8: {
    alg: 'sha256',
    prefix: Buffer.from('3031300d060960864801650304020105000420', 'hex'),
  },
  10: {
    alg: 'sha512',
    prefix: Buffer.from('3051300d060960864801650304020305000440', 'hex'),
  },
};

function assetForPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    if (arch === 'x64') return 'yt-dlp.exe';
    if (arch === 'arm64') return 'yt-dlp_arm64.exe';
    return null;
  }
  if (platform === 'linux') {
    if (arch === 'x64') return 'yt-dlp_linux';
    if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
    return null;
  }
  if (platform === 'darwin') {
    if (arch === 'x64' || arch === 'arm64') return 'yt-dlp_macos';
    return null;
  }
  return null;
}

function crc24(buf) {
  let crc = 0xb704ce;
  for (const byte of buf) {
    crc ^= byte << 16;
    for (let i = 0; i < 8; i++) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864cfb;
    }
  }
  return crc & 0xffffff;
}

function dearmorPgp(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  const normalized = text.replace(/\r\n?/g, '\n');
  const startMatch = /^-----BEGIN PGP [A-Z0-9 ]+-----\n/m.exec(normalized);
  if (!startMatch) return Buffer.isBuffer(input) ? input : Buffer.from(text, 'utf8');
  const afterStart = normalized.slice(startMatch.index + startMatch[0].length);
  const blankIdx = afterStart.startsWith('\n') ? 0 : afterStart.indexOf('\n\n');
  const endIdx = afterStart.indexOf('\n-----END PGP ');
  if (blankIdx < 0 || endIdx < 0 || blankIdx > endIdx) throw new Error('Invalid OpenPGP ASCII armor');
  const bodyLines = afterStart
    .slice(blankIdx === 0 ? 1 : blankIdx + 2, endIdx)
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  let expectedCrc = null;
  if (bodyLines.length && bodyLines[bodyLines.length - 1].startsWith('=')) {
    const crcB64 = bodyLines.pop().slice(1);
    const crcBuf = Buffer.from(crcB64, 'base64');
    if (crcBuf.length === 3) expectedCrc = (crcBuf[0] << 16) | (crcBuf[1] << 8) | crcBuf[2];
  }
  const decoded = Buffer.from(bodyLines.join(''), 'base64');
  if (expectedCrc !== null && crc24(decoded) !== expectedCrc) {
    throw new Error('OpenPGP ASCII armor checksum mismatch');
  }
  return decoded;
}

function readPgpPacket(buf, offset) {
  if (offset >= buf.length) return null;
  const tagByte = buf[offset++];
  if ((tagByte & 0x80) === 0) throw new Error('Invalid OpenPGP packet header');
  const isNew = (tagByte & 0x40) !== 0;
  let tag, len;
  if (isNew) {
    tag = tagByte & 0x3f;
    const first = buf[offset++];
    if (first < 192) len = first;
    else if (first < 224) len = ((first - 192) << 8) + buf[offset++] + 192;
    else if (first === 255) {
      len = buf.readUInt32BE(offset);
      offset += 4;
    } else throw new Error('Unsupported partial OpenPGP packet length');
  } else {
    tag = (tagByte >> 2) & 0x0f;
    const lt = tagByte & 0x03;
    if (lt === 0) len = buf[offset++];
    else if (lt === 1) {
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (lt === 2) {
      len = buf.readUInt32BE(offset);
      offset += 4;
    } else len = buf.length - offset;
  }
  if (offset + len > buf.length) throw new Error('Truncated OpenPGP packet');
  return { tag, body: buf.subarray(offset, offset + len), nextOffset: offset + len };
}

function readMpi(buf, offset) {
  if (offset + 2 > buf.length) throw new Error('Truncated OpenPGP MPI');
  const bits = buf.readUInt16BE(offset);
  const byteLen = Math.ceil(bits / 8);
  const start = offset + 2;
  if (start + byteLen > buf.length) throw new Error('Truncated OpenPGP MPI payload');
  return { bytes: buf.subarray(start, start + byteLen), nextOffset: start + byteLen };
}

function parseOpenPgpPublicKey(armorOrDer, expectedFingerprint) {
  const raw = dearmorPgp(armorOrDer);
  let offset = 0;
  while (offset < raw.length) {
    const pkt = readPgpPacket(raw, offset);
    if (!pkt) break;
    offset = pkt.nextOffset;
    if (pkt.tag !== 6) continue;
    const body = pkt.body;
    if (body[0] !== 4 || body.length < 8) throw new Error('Unsupported OpenPGP key version');
    const pubAlg = body[5];
    if (pubAlg !== 1) throw new Error('Unsupported OpenPGP public key algorithm');
    const fingerprint = crypto
      .createHash('sha1')
      .update(Buffer.concat([Buffer.from([0x99, (body.length >> 8) & 0xff, body.length & 0xff]), body]))
      .digest('hex')
      .toUpperCase();
    if (expectedFingerprint && fingerprint !== expectedFingerprint.toUpperCase()) {
      throw new Error('OpenPGP public key fingerprint mismatch');
    }
    const mod = readMpi(body, 6);
    const exp = readMpi(body, mod.nextOffset);
    const keyObject = crypto.createPublicKey({
      key: {
        kty: 'RSA',
        n: mod.bytes.toString('base64url'),
        e: exp.bytes.toString('base64url'),
      },
      format: 'jwk',
    });
    return { kind: 'openpgp-rsa', fingerprint, keyId: fingerprint.slice(-16), keyObject };
  }
  throw new Error('No OpenPGP public key packet found');
}

function parseSubpackets(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    let len = buf[off++];
    if (len >= 192 && len < 255) len = ((len - 192) << 8) + buf[off++] + 192;
    else if (len === 255) {
      len = buf.readUInt32BE(off);
      off += 4;
    }
    if (len < 1 || off + len > buf.length) break;
    const type = buf[off] & 0x7f;
    out.push({ type, data: buf.subarray(off + 1, off + len) });
    off += len;
  }
  return out;
}

function verifyOpenPgpSignature(dataBytes, sigBytes, parsedKey) {
  const raw = dearmorPgp(sigBytes);
  let offset = 0;
  let verified = false;
  while (offset < raw.length) {
    const pkt = readPgpPacket(raw, offset);
    if (!pkt) break;
    offset = pkt.nextOffset;
    if (pkt.tag !== 2) continue;
    const body = pkt.body;
    if (body.length < 8 || body[0] !== 4) continue;
    const sigType = body[1];
    const pubAlg = body[2];
    const hashAlg = body[3];
    if ((sigType !== 0x00 && sigType !== 0x01) || pubAlg !== 1) continue;
    const digestSpec = DIGEST_INFO_PREFIX[hashAlg];
    if (!digestSpec) continue;

    const hashedLen = body.readUInt16BE(4);
    if (6 + hashedLen + 2 > body.length) continue;
    const hashedSubs = body.subarray(6, 6 + hashedLen);
    const unhashedLen = body.readUInt16BE(6 + hashedLen);
    const unhashedStart = 6 + hashedLen + 2;
    if (unhashedStart + unhashedLen + 2 > body.length) continue;
    const unhashedSubs = body.subarray(unhashedStart, unhashedStart + unhashedLen);
    const allSubs = [...parseSubpackets(hashedSubs), ...parseSubpackets(unhashedSubs)];
    const issuerFp = allSubs.find(s => s.type === 33)?.data;
    if (
      issuerFp &&
      issuerFp.length >= 21 &&
      issuerFp.subarray(1).toString('hex').toUpperCase() !== parsedKey.fingerprint
    ) {
      continue;
    }
    const issuerKeyId = allSubs.find(s => s.type === 16)?.data;
    if (issuerKeyId && issuerKeyId.length === 8 && issuerKeyId.toString('hex').toUpperCase() !== parsedKey.keyId) {
      continue;
    }

    const left16Pos = unhashedStart + unhashedLen;
    const left16 = body.readUInt16BE(left16Pos);
    const mpi = readMpi(body, left16Pos + 2);

    const payload =
      sigType === 0x01 ? Buffer.from(dataBytes.toString('utf8').replace(/\r\n|\r|\n/g, '\r\n'), 'utf8') : dataBytes;
    const header = Buffer.alloc(6);
    header[0] = 4;
    header[1] = sigType;
    header[2] = pubAlg;
    header[3] = hashAlg;
    header.writeUInt16BE(hashedLen, 4);
    const trailer = Buffer.alloc(6);
    trailer[0] = 4;
    trailer[1] = 0xff;
    trailer.writeUInt32BE(6 + hashedLen, 2);

    const digest = crypto
      .createHash(digestSpec.alg)
      .update(payload)
      .update(header)
      .update(hashedSubs)
      .update(trailer)
      .digest();
    if (digest.readUInt16BE(0) !== left16) continue;

    // Pad signature MPI to key modulus length if leading zeros were stripped.
    const keyBits = parsedKey.keyObject.asymmetricKeyDetails?.modulusLength || 4096;
    const modLen = Math.ceil(keyBits / 8);
    let sigPadded = mpi.bytes;
    if (sigPadded.length < modLen) {
      sigPadded = Buffer.concat([Buffer.alloc(modLen - sigPadded.length), sigPadded]);
    } else if (sigPadded.length > modLen) {
      continue;
    }
    try {
      const decrypted = crypto.publicDecrypt(
        { key: parsedKey.keyObject, padding: crypto.constants.RSA_PKCS1_PADDING },
        sigPadded,
      );
      const expected = Buffer.concat([digestSpec.prefix, digest]);
      if (decrypted.length === expected.length && crypto.timingSafeEqual(decrypted, expected)) {
        verified = true;
        break;
      }
    } catch {
      /* Signature packet did not match this key. */
    }
  }
  return verified;
}

function verifyReleaseSignature(sumsBytes, sigBytes, signingKey) {
  if (typeof signingKey === 'string' && signingKey.includes('-----BEGIN PUBLIC KEY-----')) {
    const keyObj = crypto.createPublicKey(signingKey);
    const alg = keyObj.asymmetricKeyType === 'ed25519' ? null : 'sha256';
    return crypto.verify(alg, sumsBytes, keyObj, sigBytes);
  }
  const parsed = parseOpenPgpPublicKey(
    signingKey?.armor || YT_DLP_PUBLIC_KEY_ARMOR,
    signingKey?.fingerprint ?? (signingKey?.armor ? undefined : YT_DLP_SIGNING_FINGERPRINT),
  );
  return verifyOpenPgpSignature(sumsBytes, sigBytes, parsed);
}

function parseSha256Sums(text, assetName) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (!match) continue;
    const name = match[2].replace(/^\.\//, '');
    if (name === assetName) return match[1].toLowerCase();
  }
  return null;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function smokeTestBinary(binPath, timeoutMs = 5000) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(binPath, ['--version'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH || '',
          SYSTEMROOT: process.env.SYSTEMROOT || '',
          WINDIR: process.env.WINDIR || '',
          TEMP: process.env.TEMP || '',
          TMP: process.env.TMP || '',
        },
      });
    } catch (error) {
      resolve({ ok: false, error: error.message });
      return;
    }
    const chunks = [];
    let settled = false;
    const done = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      done({ ok: false, error: 'yt-dlp version check timed out' });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', chunk => {
      if (Buffer.concat(chunks).length < 1024) chunks.push(chunk);
    });
    child.on('error', error => done({ ok: false, error: error.message }));
    child.on('close', code => {
      const version = Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/)[0]?.slice(0, 64) || '';
      if (code === 0 && version) done({ ok: true, version });
      else done({ ok: false, error: `yt-dlp exited with code ${code ?? 1}` });
    });
  });
}

async function readResponseBounded(response, maxBytes, hashOut) {
  if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}`);
  const lenHeader = Number(response.headers?.get?.('content-length') || 0);
  if (lenHeader > maxBytes) throw new Error('Downloaded artifact exceeds size limit');
  const chunks = [];
  let total = 0;
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('Downloaded artifact exceeds size limit');
    if (hashOut) hashOut.update(buf);
    return buf;
  }
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Downloaded artifact exceeds size limit');
    if (hashOut) hashOut.update(chunk);
    else chunks.push(Buffer.from(chunk));
  }
  return hashOut ? null : Buffer.concat(chunks);
}

/**
 * @typedef {{
 *   source: 'override' | 'managed' | 'path' | 'none',
 *   path: string,
 *   ok: boolean,
 *   overrideConfigured: boolean,
 *   overridePath?: string,
 *   version?: string,
 *   sha256?: string,
 *   rollbackAvailable: boolean,
 *   managedError?: string,
 *   error?: string,
 * }} YtDlpResolveResult
 */

class YtDlpManager {
  /**
   * @param {{
   *   dataDirectory?: string,
   *   overridePath?: string,
   *   platform?: NodeJS.Platform,
   *   arch?: NodeJS.Architecture,
   *   environment?: NodeJS.ProcessEnv,
   *   fetch?: typeof globalThis.fetch,
   *   releaseUrl?: string,
   *   signingKey?: any,
   *   smokeTest?: (binPath: string, timeoutMs?: number) => Promise<{ok: boolean, version?: string, error?: string}>,
   *   logger?: any,
   * }} [options]
   */
  constructor({
    dataDirectory = '',
    overridePath = '',
    platform = process.platform,
    arch = process.arch,
    environment = process.env,
    fetch = globalThis.fetch,
    releaseUrl = RELEASE_API_URL,
    signingKey = undefined,
    smokeTest = undefined,
    logger = undefined,
  } = {}) {
    this.dataDirectory = dataDirectory ? path.resolve(dataDirectory) : '';
    this.rootDir = this.dataDirectory ? path.join(this.dataDirectory, 'tools', 'yt-dlp') : '';
    this.versionsDir = this.rootDir ? path.join(this.rootDir, 'versions') : '';
    this.stagingDir = this.rootDir ? path.join(this.rootDir, 'staging') : '';
    this.statePath = this.rootDir ? path.join(this.rootDir, 'state.json') : '';
    this.overridePath = typeof overridePath === 'string' ? overridePath.trim() : '';
    this.platform = platform;
    this.arch = arch;
    this.environment = environment;
    this.fetch = fetch || globalThis.fetch;
    this.releaseUrl = releaseUrl;
    this.signingKey = signingKey;
    this.smokeTest = smokeTest || smokeTestBinary;
    this.logger = logger;
    this.activeJobs = 0;
    this.updating = false;
    this.verifiedCache = new Map();
    this.versionCache = new Map();
  }

  acquireJob() {
    this.activeJobs++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.activeJobs = Math.max(0, this.activeJobs - 1);
    };
  }

  readStateSync() {
    if (!this.statePath) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return raw && raw.schema === 1 ? raw : null;
    } catch {
      return null;
    }
  }

  verifyManagedEntrySync(entry) {
    if (!entry || !this.versionsDir) return { ok: false, error: 'Managed yt-dlp metadata is incomplete' };
    if (
      typeof entry.relPath !== 'string' ||
      !/^[a-z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(entry.relPath) ||
      !/^[a-f0-9]{64}$/.test(entry.sha256 || '')
    ) {
      return { ok: false, error: 'Managed yt-dlp record is invalid' };
    }
    const target = path.resolve(this.versionsDir, entry.relPath);
    const rel = path.relative(this.versionsDir, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, error: 'Managed yt-dlp path escaped versions directory' };
    }
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      return { ok: false, error: 'Managed yt-dlp binary is missing' };
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, error: 'Managed yt-dlp path is not a regular file' };
    }
    if (this.platform !== 'win32') {
      try {
        fs.accessSync(target, fs.constants.X_OK);
      } catch {
        return { ok: false, error: 'Managed yt-dlp binary is not executable' };
      }
    }
    const cached = this.verifiedCache.get(target);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.sha256 === entry.sha256) {
      return { ok: true, path: target, entry };
    }
    const actual = sha256FileSync(target);
    if (actual !== entry.sha256) {
      this.verifiedCache.delete(target);
      return { ok: false, error: 'Managed yt-dlp checksum verification failed' };
    }
    this.verifiedCache.set(target, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: actual });
    return { ok: true, path: target, entry };
  }

  /** @returns {YtDlpResolveResult} */
  resolve(perSourceOverride = '') {
    const override =
      typeof perSourceOverride === 'string' && perSourceOverride.trim() ? perSourceOverride.trim() : this.overridePath;
    const state = this.readStateSync();
    const rollbackAvailable = Boolean(state?.previous);

    if (override) {
      const resolved = resolveBinary(override, 'yt-dlp', this.platform, this.environment);
      return {
        source: 'override',
        path: resolved,
        overrideConfigured: true,
        overridePath: override,
        rollbackAvailable,
        ok: Boolean(resolved),
        ...(resolved ? {} : { error: `Configured yt-dlp executable was not found at ${override}` }),
      };
    }

    let managedError = '';
    if (state?.current) {
      const check = this.verifyManagedEntrySync(state.current);
      if (check.ok) {
        return {
          source: 'managed',
          path: check.path,
          version: state.current.version || '',
          sha256: state.current.sha256,
          overrideConfigured: false,
          rollbackAvailable,
          ok: true,
        };
      }
      managedError = check.error;
    }

    const fromPath = findOnPath('yt-dlp', this.environment, this.platform) || '';
    if (fromPath) {
      return {
        source: 'path',
        path: fromPath,
        overrideConfigured: false,
        rollbackAvailable,
        ...(managedError ? { managedError } : {}),
        ok: true,
      };
    }

    return {
      source: 'none',
      path: '',
      overrideConfigured: false,
      rollbackAvailable,
      ...(managedError ? { managedError } : {}),
      ok: false,
      error: managedError || 'yt-dlp was not found on PATH; install managed yt-dlp or set tools.yt_dlp',
    };
  }

  async writableManagedDirectory() {
    if (!this.rootDir) return { writable: false, reason: 'No data directory is configured' };
    try {
      await fsp.mkdir(this.versionsDir, { recursive: true });
      await fsp.mkdir(this.stagingDir, { recursive: true });
      await fsp.access(this.rootDir, fs.constants.R_OK | fs.constants.W_OK);
      const probeFile = path.join(this.stagingDir, `.write-test-${crypto.randomUUID().slice(0, 8)}`);
      await fsp.writeFile(probeFile, '');
      await fsp.unlink(probeFile);
      return { writable: true };
    } catch (error) {
      return {
        writable: false,
        reason: error?.code === 'EROFS' ? 'Read-only filesystem' : error?.message || 'Directory not writable',
      };
    }
  }

  async probeVersion(binPath) {
    if (!binPath) return { ok: false, version: '' };
    let stat;
    try {
      stat = await fsp.stat(binPath);
    } catch {
      return { ok: false, version: '', error: 'yt-dlp binary not found' };
    }
    const cached = this.versionCache.get(binPath);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return { ok: true, version: cached.version };
    }
    const tested = await this.smokeTest(binPath);
    if (tested.ok) {
      this.versionCache.set(binPath, { size: stat.size, mtimeMs: stat.mtimeMs, version: tested.version });
    }
    return tested;
  }

  async status({ perSourceOverride = '', probeVersion = true } = {}) {
    const resolved = this.resolve(perSourceOverride);
    const assetName = assetForPlatform(this.platform, this.arch);
    const state = this.readStateSync();
    let version = resolved.version || '';
    let error = resolved.error || '';
    if (probeVersion && resolved.ok && resolved.path) {
      const tested = await this.probeVersion(resolved.path);
      if (tested.ok) version = tested.version || version;
      else if (!error) error = tested.error || 'yt-dlp failed to execute';
    }
    let writable = false;
    let writableReason = '';
    if (this.rootDir) {
      try {
        let checkDir = this.rootDir;
        while (!fs.existsSync(checkDir)) {
          const parent = path.dirname(checkDir);
          if (parent === checkDir) break;
          checkDir = parent;
        }
        await fsp.access(checkDir, fs.constants.R_OK | fs.constants.W_OK);
        writable = true;
      } catch (err) {
        writableReason = err?.code === 'EROFS' ? 'Read-only filesystem' : 'Managed directory is not writable';
      }
    }
    return {
      source: resolved.source,
      path: resolved.path,
      version,
      ok: resolved.ok && !error,
      overrideConfigured: resolved.overrideConfigured,
      overridePath: resolved.overridePath || '',
      managedWritable: writable,
      ...(writableReason ? { writableReason } : {}),
      platformSupported: Boolean(assetName),
      assetName: assetName || '',
      activeJobs: this.activeJobs,
      current: state?.current || null,
      previous: state?.previous || null,
      rollbackAvailable: Boolean(state?.previous),
      ...(resolved.managedError ? { managedError: resolved.managedError } : {}),
      ...(error ? { error } : {}),
    };
  }

  async writeStateAtomic(nextState) {
    const tmp = this.statePath + '.' + crypto.randomUUID().slice(0, 8) + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
    await fsp.rename(tmp, this.statePath);
  }

  async pruneVersions(state) {
    if (!this.versionsDir) return;
    const keep = new Set(
      [state?.current?.relPath, state?.previous?.relPath].filter(Boolean).map(rel => rel.split('/')[0]),
    );
    let entries = [];
    try {
      entries = await fsp.readdir(this.versionsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || keep.has(entry.name)) continue;
      await fsp.rm(path.join(this.versionsDir, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }

  async update() {
    if (this.updating) {
      throw Object.assign(new Error('A yt-dlp update is already in progress.'), { status: 409, expose: true });
    }
    if (this.overridePath) {
      throw Object.assign(
        new Error('tools.yt_dlp is explicitly configured; managed updates will not modify or bypass an override.'),
        { status: 409, expose: true },
      );
    }
    const assetName = assetForPlatform(this.platform, this.arch);
    if (!assetName) {
      throw Object.assign(new Error(`Managed yt-dlp updates are not supported on ${this.platform}/${this.arch}.`), {
        status: 400,
        expose: true,
      });
    }
    this.updating = true;
    let jobStage = '';
    try {
      const dirCheck = await this.writableManagedDirectory();
      if (!dirCheck.writable) {
        throw Object.assign(
          new Error(`Cannot install managed yt-dlp (${dirCheck.reason}). Configure tools.yt_dlp or install on PATH.`),
          { status: 503, expose: true },
        );
      }
      jobStage = path.join(this.stagingDir, crypto.randomUUID());
      await fsp.mkdir(jobStage, { recursive: true });
      const releaseRes = await this.fetch(this.releaseUrl, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'uburoom' },
        signal: AbortSignal.timeout(20000),
      });
      const releaseBytes = await readResponseBounded(releaseRes, MAX_META_BYTES);
      const release = JSON.parse(releaseBytes.toString('utf8'));
      const tag = String(release?.tag_name || '').trim();
      if (!SAFE_TAG.test(tag)) {
        throw Object.assign(new Error('Invalid release version tag from upstream'), { status: 502, expose: true });
      }
      const currentTag = this.readStateSync()?.current?.tag;
      if (currentTag && compareYtDlpTags(tag, currentTag) === -1) {
        throw Object.assign(
          new Error(`Refusing to downgrade yt-dlp from ${currentTag} to older release ${tag}; use rollback instead.`),
          { status: 409, expose: true },
        );
      }
      const assets = Array.isArray(release?.assets) ? release.assets : [];
      const sumsAsset = assets.find(a => a?.name === 'SHA2-256SUMS');
      const sigAsset = assets.find(a => a?.name === 'SHA2-256SUMS.sig');
      const binAsset = assets.find(a => a?.name === assetName);
      if (!sumsAsset?.browser_download_url || !sigAsset?.browser_download_url || !binAsset?.browser_download_url) {
        throw Object.assign(new Error(`Release ${tag} is missing required assets or signatures for ${assetName}`), {
          status: 502,
          expose: true,
        });
      }
      for (const u of [sumsAsset.browser_download_url, sigAsset.browser_download_url, binAsset.browser_download_url]) {
        const parsed = new URL(String(u));
        if (parsed.protocol !== 'https:') {
          throw Object.assign(new Error('Release assets must use HTTPS'), { status: 502, expose: true });
        }
      }

      const [sumsRes, sigRes] = await Promise.all([
        this.fetch(sumsAsset.browser_download_url, {
          headers: { 'User-Agent': 'uburoom' },
          signal: AbortSignal.timeout(20000),
        }),
        this.fetch(sigAsset.browser_download_url, {
          headers: { 'User-Agent': 'uburoom' },
          signal: AbortSignal.timeout(20000),
        }),
      ]);
      const sumsBytes = await readResponseBounded(sumsRes, MAX_META_BYTES);
      const sigBytes = await readResponseBounded(sigRes, MAX_SIG_BYTES);
      if (!verifyReleaseSignature(sumsBytes, sigBytes, this.signingKey)) {
        throw Object.assign(new Error('yt-dlp release signature verification failed'), { status: 502, expose: true });
      }
      const expectedSha = parseSha256Sums(sumsBytes.toString('utf8'), assetName);
      if (!expectedSha) {
        throw Object.assign(new Error(`SHA2-256SUMS does not list ${assetName}`), { status: 502, expose: true });
      }

      const stagedBin = path.join(jobStage, assetName);
      const binRes = await this.fetch(binAsset.browser_download_url, {
        headers: { 'User-Agent': 'uburoom' },
        signal: AbortSignal.timeout(120000),
      });
      if (!binRes.ok)
        throw Object.assign(new Error(`Binary download failed with HTTP ${binRes.status}`), {
          status: 502,
          expose: true,
        });
      const hash = crypto.createHash('sha256');
      const ws = fs.createWriteStream(stagedBin, { flags: 'wx' });
      try {
        let total = 0;
        if (!binRes.body) {
          const buf = Buffer.from(await binRes.arrayBuffer());
          if (buf.length > MAX_BIN_BYTES) throw new Error('Binary exceeds size limit');
          hash.update(buf);
          ws.write(buf);
        } else {
          for await (const chunk of binRes.body) {
            total += chunk.length;
            if (total > MAX_BIN_BYTES) throw new Error('Binary exceeds size limit');
            hash.update(chunk);
            if (!ws.write(chunk)) await new Promise(resolve => ws.once('drain', () => resolve(undefined)));
          }
        }
        await new Promise((resolve, reject) => {
          ws.on('error', reject);
          ws.end(resolve);
        });
      } catch (err) {
        ws.destroy();
        throw err;
      }

      const actualSha = hash.digest('hex');
      if (actualSha !== expectedSha) {
        throw Object.assign(new Error('Downloaded yt-dlp binary failed SHA-256 verification'), {
          status: 502,
          expose: true,
        });
      }
      if (this.platform !== 'win32') await fsp.chmod(stagedBin, 0o755);

      const smoke = await this.smokeTest(stagedBin);
      if (!smoke.ok) {
        throw Object.assign(new Error(`Downloaded yt-dlp failed smoke test: ${smoke.error || 'invalid binary'}`), {
          status: 502,
          expose: true,
        });
      }

      const slotName = `${tag}-${actualSha.slice(0, 8)}`;
      const slotDir = path.join(this.versionsDir, slotName);
      await fsp.mkdir(slotDir, { recursive: true });
      const finalBin = path.join(slotDir, assetName);
      await fsp.rename(stagedBin, finalBin);

      const prior = this.readStateSync();
      const nextCurrent = {
        version: smoke.version || tag,
        tag,
        sha256: actualSha,
        assetName,
        relPath: `${slotName}/${assetName}`,
        installedAt: Date.now(),
      };
      const previous =
        prior?.current && prior.current.relPath !== nextCurrent.relPath ? prior.current : prior?.previous || null;
      const nextState = { schema: 1, current: nextCurrent, previous };
      await this.writeStateAtomic(nextState);
      await this.pruneVersions(nextState);
      this.logger?.info?.('Tools', `Installed managed yt-dlp ${nextCurrent.version} (${assetName})`);
      return {
        updated: true,
        source: 'managed',
        path: finalBin,
        version: nextCurrent.version,
        sha256: actualSha,
        activeJobs: this.activeJobs,
        rollbackAvailable: Boolean(previous),
      };
    } finally {
      this.updating = false;
      if (jobStage) await fsp.rm(jobStage, { recursive: true, force: true }).catch(() => {});
    }
  }

  async rollback() {
    if (this.updating) {
      throw Object.assign(new Error('A yt-dlp operation is already in progress.'), { status: 409, expose: true });
    }
    if (this.overridePath) {
      throw Object.assign(new Error('tools.yt_dlp override is configured; rollback only applies to managed yt-dlp.'), {
        status: 409,
        expose: true,
      });
    }
    this.updating = true;
    try {
      const state = this.readStateSync();
      if (!state?.previous) {
        throw Object.assign(new Error('No previous managed yt-dlp version is available for rollback.'), {
          status: 404,
          expose: true,
        });
      }
      const check = this.verifyManagedEntrySync(state.previous);
      if (!check.ok) {
        throw Object.assign(new Error(`Previous managed yt-dlp is unusable: ${check.error}`), {
          status: 409,
          expose: true,
        });
      }
      const smoke = await this.smokeTest(check.path);
      if (!smoke.ok) {
        throw Object.assign(new Error(`Previous managed yt-dlp failed verification: ${smoke.error || 'error'}`), {
          status: 409,
          expose: true,
        });
      }
      const nextState = { schema: 1, current: state.previous, previous: state.current || null };
      await this.writeStateAtomic(nextState);
      this.logger?.info?.('Tools', `Rolled back managed yt-dlp to ${nextState.current.version}`);
      return {
        rolledBack: true,
        source: 'managed',
        path: check.path,
        version: nextState.current.version,
        sha256: nextState.current.sha256,
        activeJobs: this.activeJobs,
        rollbackAvailable: Boolean(nextState.previous),
      };
    } finally {
      this.updating = false;
    }
  }
}

module.exports = {
  YtDlpManager,
  YT_DLP_SIGNING_FINGERPRINT,
  YT_DLP_PUBLIC_KEY_ARMOR,
  assetForPlatform,
  parseOpenPgpPublicKey,
  verifyOpenPgpSignature,
  verifyReleaseSignature,
  parseSha256Sums,
  sha256File,
  smokeTestBinary,
};
