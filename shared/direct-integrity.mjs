// Cryptographic piece integrity, progressive sender-authoritative hash pages,
// and compact availability bitfields for room-scoped private P2P swarming.
// Uses native Web Crypto APIs (SHA-256 + ephemeral per-share ECDSA P-256) with
// zero external dependencies and zero persistent global file fingerprints.

import { DIRECT_BLOCK_BYTES } from './direct-cache.mjs';

export const SWARM_PIECE_BYTES = DIRECT_BLOCK_BYTES; // 256 KiB (1:1 with cache blocks)
export const SWARM_HASH_BYTES = 32; // SHA-256
export const SWARM_HASH_PAGE_PIECES = 32; // 8 MiB per signed hash page (~1 KiB hashes + 64 B sig)

const TEXT_ENCODER = new TextEncoder();

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64, maxBytes = 256 * 1024) {
  if (typeof b64 !== 'string' || !b64) return null;
  if (b64.length > Math.ceil((maxBytes * 4) / 3) + 4) return null;
  try {
    const binary = atob(b64);
    if (binary.length > maxBytes) return null;
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(str, maxBytes = 256) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return base64ToBytes(str.replace(/-/g, '+').replace(/_/g, '/') + pad, maxBytes);
}

export function validOriginPublicKey(originKey) {
  const raw = base64UrlToBytes(originKey, 128);
  // Uncompressed P-256 raw public key is 65 bytes starting with 0x04.
  return Boolean(raw && raw.byteLength === 65 && raw[0] === 0x04);
}

export function totalPieceCount(fileSize, pieceSize = SWARM_PIECE_BYTES) {
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0 || !Number.isSafeInteger(pieceSize) || pieceSize <= 0) return 0;
  return Math.ceil(fileSize / pieceSize);
}

export function totalHashPageCount(fileSize, pieceSize = SWARM_PIECE_BYTES, pagePieces = SWARM_HASH_PAGE_PIECES) {
  const pieces = totalPieceCount(fileSize, pieceSize);
  return pieces > 0 ? Math.ceil(pieces / pagePieces) : 0;
}

export function pageIndexForPiece(pieceIndex, pagePieces = SWARM_HASH_PAGE_PIECES) {
  return Math.floor(pieceIndex / pagePieces);
}

export function expectedPagePieceRange(
  fileSize,
  pageIndex,
  pieceSize = SWARM_PIECE_BYTES,
  pagePieces = SWARM_HASH_PAGE_PIECES,
) {
  const totalPieces = totalPieceCount(fileSize, pieceSize);
  if (!Number.isInteger(pageIndex) || pageIndex < 0) return null;
  const startPiece = pageIndex * pagePieces;
  if (startPiece >= totalPieces) return null;
  const count = Math.min(pagePieces, totalPieces - startPiece);
  return { startPiece, count, totalPieces };
}

/**
 * Compute a room-scoped SHA-256 digest for a single piece.
 * Scoped to `shareId` and `pieceIndex` so identical movies in different rooms
 * never share global identifiers and pieces cannot be replayed at wrong offsets.
 */
export async function computePieceHash(shareId, pieceIndex, bytes) {
  const prefix = TEXT_ENCODER.encode(`uburoom-piece-v1:${shareId}:${pieceIndex}:`);
  const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const combined = new Uint8Array(prefix.byteLength + payload.byteLength);
  combined.set(prefix, 0);
  combined.set(payload, prefix.byteLength);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', combined);
  return new Uint8Array(digest);
}

function buildHashPageSigningBytes({ shareId, fileSize, pieceSize, pageIndex, startPiece, count, hashesBytes }) {
  const prefix = TEXT_ENCODER.encode(
    `uburoom-hpage-v1:${shareId}:${fileSize}:${pieceSize}:${pageIndex}:${startPiece}:${count}:`,
  );
  const combined = new Uint8Array(prefix.byteLength + hashesBytes.byteLength);
  combined.set(prefix, 0);
  combined.set(hashesBytes, prefix.byteLength);
  return combined;
}

function equalBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Generate an ephemeral ECDSA P-256 signing authority for a single original share.
 * The private key stays non-extractable in memory; only the 65-byte public key
 * (`originKey`) is published in the room's authorized share descriptor.
 */
export async function createOriginSigner() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto subtle API is required for piece integrity.');
  const keyPair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const rawPub = new Uint8Array(await subtle.exportKey('raw', keyPair.publicKey));
  const originKey = bytesToBase64Url(rawPub);

  return {
    originKey,
    async signHashPage({
      shareId,
      fileSize,
      pieceSize = SWARM_PIECE_BYTES,
      pageIndex,
      startPiece,
      count,
      hashesBytes,
    }) {
      const msg = buildHashPageSigningBytes({
        shareId,
        fileSize,
        pieceSize,
        pageIndex,
        startPiece,
        count,
        hashesBytes,
      });
      const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, msg));
      return {
        p: pageIndex,
        sp: startPiece,
        n: count,
        h: bytesToBase64(hashesBytes),
        sig: bytesToBase64(sig),
      };
    },
  };
}

/**
 * Progressive, on-demand + bounded-background SHA-256 piece hasher owned by the
 * original sender. Avoids multi-minute upfront hashing on multi-gigabyte movies
 * while authenticating every piece before any peer redistributes it.
 */
export function createProgressiveOriginHasher({
  file,
  shareId,
  signer,
  pieceSize = SWARM_PIECE_BYTES,
  pagePieces = SWARM_HASH_PAGE_PIECES,
}) {
  const fileSize = Number(file?.size) || 0;
  const pageCount = totalHashPageCount(fileSize, pieceSize, pagePieces);
  /** @type {Map<number, { p: number, sp: number, n: number, h: string, sig: string }>} */
  const signedPages = new Map();
  /** @type {Map<number, Promise<any>>} */
  const inflightPages = new Map();
  let stopped = false;
  let bgRunning = false;
  let bgCursor = 0;

  async function computePage(pageIndex) {
    const existing = signedPages.get(pageIndex);
    if (existing) return existing;
    const inflight = inflightPages.get(pageIndex);
    if (inflight) return inflight;

    const range = expectedPagePieceRange(fileSize, pageIndex, pieceSize, pagePieces);
    if (!range) return null;

    const promise = (async () => {
      const hashesBytes = new Uint8Array(range.count * SWARM_HASH_BYTES);
      for (let i = 0; i < range.count; i++) {
        if (stopped) return null;
        const pieceIdx = range.startPiece + i;
        const start = pieceIdx * pieceSize;
        const end = Math.min(fileSize, start + pieceSize);
        const buf = await file.slice(start, end).arrayBuffer();
        if (stopped) return null;
        const digest = await computePieceHash(shareId, pieceIdx, new Uint8Array(buf));
        hashesBytes.set(digest, i * SWARM_HASH_BYTES);
      }
      if (stopped) return null;
      const page = await signer.signHashPage({
        shareId,
        fileSize,
        pieceSize,
        pageIndex,
        startPiece: range.startPiece,
        count: range.count,
        hashesBytes,
      });
      if (!stopped) signedPages.set(pageIndex, page);
      return page;
    })().finally(() => {
      inflightPages.delete(pageIndex);
    });

    inflightPages.set(pageIndex, promise);
    return promise;
  }

  function startBackground({ delayMs = 12 } = {}) {
    if (bgRunning || stopped || pageCount === 0) return;
    bgRunning = true;
    const step = async () => {
      while (!stopped && bgCursor < pageCount) {
        const idx = bgCursor++;
        if (!signedPages.has(idx)) {
          try {
            await computePage(idx);
          } catch {
            break;
          }
          if (delayMs > 0 && !stopped) {
            await new Promise(r => setTimeout(r, delayMs));
          }
        }
      }
      bgRunning = false;
    };
    void step();
  }

  let prefetchQueue = [];
  let prefetchRunning = false;

  function prefetchAhead(pageIndex, aheadPages = 3) {
    if (stopped || pageCount === 0) return;
    const start = Math.max(0, Math.floor(pageIndex) + 1);
    const end = Math.min(pageCount - 1, start + Math.max(0, aheadPages - 1));
    for (let p = start; p <= end; p++) {
      if (!signedPages.has(p) && !inflightPages.has(p) && !prefetchQueue.includes(p)) {
        prefetchQueue.push(p);
      }
    }
    if (prefetchRunning || prefetchQueue.length === 0) return;
    prefetchRunning = true;
    void (async () => {
      try {
        while (!stopped && prefetchQueue.length > 0) {
          const next = prefetchQueue.shift();
          if (!signedPages.has(next)) {
            await computePage(next).catch(() => null);
          }
          if (!stopped && prefetchQueue.length > 0) {
            await new Promise(r => setTimeout(r, 8));
          }
        }
      } finally {
        prefetchRunning = false;
      }
    })();
  }

  function stop() {
    stopped = true;
    prefetchQueue = [];
    signedPages.clear();
    inflightPages.clear();
  }

  return {
    shareId,
    fileSize,
    pieceSize,
    pagePieces,
    pageCount,
    originKey: signer.originKey,
    getHashPage: async pageIndex => {
      const page = await computePage(pageIndex);
      if (page && !stopped) prefetchAhead(pageIndex, 3);
      return page;
    },
    hasHashPage: pageIndex => signedPages.has(pageIndex),
    get hashedPageCount() {
      return signedPages.size;
    },
    prefetchAhead,
    startBackground,
    stop,
  };
}

/**
 * Receiver-side verifier anchored strictly to the server-authoritative `originKey`.
 * Never trusts unsigned or mismatched hash pages forwarded by contributing peers.
 * Validated signed pages are cached so they can be forwarded to other room peers
 * even if the original sender disconnects.
 */
export function createOriginVerifier({
  shareId,
  fileSize,
  originKey,
  pieceSize = SWARM_PIECE_BYTES,
  pagePieces = SWARM_HASH_PAGE_PIECES,
}) {
  const subtle = globalThis.crypto?.subtle;
  const pageCount = totalHashPageCount(fileSize, pieceSize, pagePieces);
  let cryptoKeyPromise = null;
  /** @type {Map<number, { p: number, sp: number, n: number, h: string, sig: string }>} */
  const verifiedPages = new Map();
  /** @type {Map<number, Uint8Array>} */
  const pieceHashes = new Map();

  function getPublicKey() {
    if (!cryptoKeyPromise) {
      const raw = base64UrlToBytes(originKey, 128);
      if (!subtle || !raw || raw.byteLength !== 65 || raw[0] !== 0x04) {
        cryptoKeyPromise = Promise.reject(new Error('Invalid origin verification key.'));
      } else {
        cryptoKeyPromise = subtle.importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      }
    }
    return cryptoKeyPromise;
  }

  async function ingestHashPage(page) {
    if (!page || typeof page !== 'object') return { ok: false, reason: 'invalid-page' };
    const pageIndex = page.p;
    const range = expectedPagePieceRange(fileSize, pageIndex, pieceSize, pagePieces);
    if (!range || page.sp !== range.startPiece || page.n !== range.count) {
      return { ok: false, reason: 'page-range-mismatch' };
    }
    if (verifiedPages.has(pageIndex)) return { ok: true, cached: true };

    const hashesBytes = base64ToBytes(page.h, range.count * SWARM_HASH_BYTES + 16);
    const sigBytes = base64ToBytes(page.sig, 128);
    if (
      !hashesBytes ||
      hashesBytes.byteLength !== range.count * SWARM_HASH_BYTES ||
      !sigBytes ||
      sigBytes.byteLength < 64
    ) {
      return { ok: false, reason: 'malformed-page-encoding' };
    }

    let pubKey;
    try {
      pubKey = await getPublicKey();
    } catch {
      return { ok: false, reason: 'invalid-origin-key' };
    }
    const msg = buildHashPageSigningBytes({
      shareId,
      fileSize,
      pieceSize,
      pageIndex,
      startPiece: range.startPiece,
      count: range.count,
      hashesBytes,
    });
    let valid = false;
    try {
      valid = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, sigBytes, msg);
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, reason: 'invalid-signature' };

    verifiedPages.set(pageIndex, {
      p: pageIndex,
      sp: range.startPiece,
      n: range.count,
      h: page.h,
      sig: page.sig,
    });
    for (let i = 0; i < range.count; i++) {
      pieceHashes.set(range.startPiece + i, hashesBytes.slice(i * SWARM_HASH_BYTES, (i + 1) * SWARM_HASH_BYTES));
    }
    return { ok: true, cached: false };
  }

  async function verifyPiece(pieceIndex, bytes) {
    const expected = pieceHashes.get(pieceIndex);
    if (!expected) return { ok: false, reason: 'missing-hash' };
    const actual = await computePieceHash(shareId, pieceIndex, bytes);
    if (!equalBytes(actual, expected)) return { ok: false, reason: 'hash-mismatch' };
    return { ok: true };
  }

  return {
    shareId,
    fileSize,
    pieceSize,
    pagePieces,
    pageCount,
    originKey,
    hasHashForPiece: pieceIndex => pieceHashes.has(pieceIndex),
    hasHashPage: pageIndex => verifiedPages.has(pageIndex),
    getHashPage: pageIndex => verifiedPages.get(pageIndex) || null,
    get verifiedPageCount() {
      return verifiedPages.size;
    },
    ingestHashPage,
    verifyPiece,
  };
}

/**
 * Pack a byte-per-piece presence array (0/1) into a compact base64 bitfield (1 bit per piece).
 * @param {Uint8Array} present
 */
export function encodeBitfield(present) {
  const count = present?.length || 0;
  const packed = new Uint8Array(Math.ceil(count / 8));
  for (let i = 0; i < count; i++) {
    if (present[i] === 1) {
      packed[i >>> 3] |= 1 << (7 - (i & 7));
    }
  }
  return bytesToBase64(packed);
}

/**
 * Decode a compact base64 bitfield into a byte-per-piece Uint8Array(pieceCount).
 * Rejects malformed or oversized inputs cleanly.
 */
export function decodeBitfield(b64, pieceCount) {
  if (!Number.isInteger(pieceCount) || pieceCount < 0 || pieceCount > 512 * 1024) return null;
  if (pieceCount === 0) return new Uint8Array(0);
  const expectedBytes = Math.ceil(pieceCount / 8);
  const packed = base64ToBytes(b64, expectedBytes + 4);
  if (!packed || packed.byteLength !== expectedBytes) return null;
  const out = new Uint8Array(pieceCount);
  for (let i = 0; i < pieceCount; i++) {
    if ((packed[i >>> 3] & (1 << (7 - (i & 7)))) !== 0) {
      out[i] = 1;
    }
  }
  return out;
}

/**
 * Compact per-peer piece availability tracker with O(1) count updates.
 */
export function createPieceBitfield(pieceCount = 0) {
  let count = Math.max(0, Math.floor(Number(pieceCount) || 0));
  let bits = new Uint8Array(count);
  let haveCount = 0;

  function resize(nextCount) {
    const n = Math.max(0, Math.floor(Number(nextCount) || 0));
    if (n === count) return;
    const next = new Uint8Array(n);
    const keep = Math.min(count, n);
    next.set(bits.subarray(0, keep));
    bits = next;
    count = n;
    let total = 0;
    for (let i = 0; i < count; i++) if (bits[i] === 1) total++;
    haveCount = total;
  }

  return {
    get length() {
      return count;
    },
    get haveCount() {
      return haveCount;
    },
    get complete() {
      return count > 0 && haveCount === count;
    },
    resize,
    has(idx) {
      return idx >= 0 && idx < count && bits[idx] === 1;
    },
    set(idx) {
      if (idx < 0 || idx >= count || bits[idx] === 1) return false;
      bits[idx] = 1;
      haveCount++;
      return true;
    },
    clear(idx) {
      if (idx < 0 || idx >= count || bits[idx] === 0) return false;
      bits[idx] = 0;
      haveCount--;
      return true;
    },
    fillAll() {
      bits.fill(1);
      haveCount = count;
    },
    clearAll() {
      bits.fill(0);
      haveCount = 0;
    },
    applyEncoded(b64, nextCount = count) {
      if (nextCount !== count) resize(nextCount);
      const decoded = decodeBitfield(b64, count);
      if (!decoded) return false;
      bits = decoded;
      let total = 0;
      for (let i = 0; i < count; i++) if (bits[i] === 1) total++;
      haveCount = total;
      return true;
    },
    applyArray(arr) {
      if (!(arr instanceof Uint8Array)) return false;
      if (arr.length !== count) resize(arr.length);
      bits.set(arr);
      let total = 0;
      for (let i = 0; i < count; i++) if (bits[i] === 1) total++;
      haveCount = total;
      return true;
    },
    encode() {
      return encodeBitfield(bits);
    },
    raw() {
      return bits;
    },
    snapshot() {
      return bits;
    },
  };
}
