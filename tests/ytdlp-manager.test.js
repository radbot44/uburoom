// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  YtDlpManager,
  YT_DLP_SIGNING_FINGERPRINT,
  YT_DLP_PUBLIC_KEY_ARMOR,
  assetForPlatform,
  parseOpenPgpPublicKey,
  verifyReleaseSignature,
} = require('../server/ytdlp-manager');

function encodePgpMpi(buf) {
  let i = 0;
  while (i < buf.length && buf[i] === 0) i++;
  const trimmed = i === buf.length ? Buffer.from([0]) : buf.subarray(i);
  const top = trimmed[0];
  let topBits = 0;
  for (let b = top; b > 0; b >>= 1) topBits++;
  const bits = (trimmed.length - 1) * 8 + topBits;
  const hdr = Buffer.alloc(2);
  hdr.writeUInt16BE(bits, 0);
  return Buffer.concat([hdr, trimmed]);
}

function armorCrc24(buf) {
  let crc = 0xb704ce;
  for (const byte of buf) {
    crc ^= byte << 16;
    for (let i = 0; i < 8; i++) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864cfb;
    }
  }
  const c = crc & 0xffffff;
  return Buffer.from([(c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff]).toString('base64');
}

function makeSyntheticOpenPgpKeyAndSig(dataBuf) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const nBuf = Buffer.from(jwk.n, 'base64url');
  const eBuf = Buffer.from(jwk.e, 'base64url');
  const body = Buffer.concat([
    Buffer.from([4, 0, 0, 0, 1, 1]), // v4, timestamp 0, RSA (1)
    encodePgpMpi(nBuf),
    encodePgpMpi(eBuf),
  ]);
  const fpHex = crypto
    .createHash('sha1')
    .update(Buffer.concat([Buffer.from([0x99, (body.length >> 8) & 0xff, body.length & 0xff]), body]))
    .digest('hex')
    .toUpperCase();
  // Old-format packet header tag 6 (0x80 | (6<<2) | 1 = 0x99 -> 2-octet length)
  const pubPacket = Buffer.concat([Buffer.from([0x99, (body.length >> 8) & 0xff, body.length & 0xff]), body]);
  const b64 = pubPacket
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n');
  const armor = `-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n${b64}\n=${armorCrc24(pubPacket)}\n-----END PGP PUBLIC KEY BLOCK-----`;

  // Signature packet v4: type 0x00, pkAlg 1 (RSA), hashAlg 8 (SHA-256)
  const hashedSubpackets = Buffer.alloc(0);
  const sigHeader = Buffer.from([4, 0x00, 1, 8, 0, 0]);
  const unhashedLen = Buffer.from([0, 0]);
  const suffix = Buffer.from([4, 0xff, 0, 0, 0, sigHeader.length]);
  const digest = crypto
    .createHash('sha256')
    .update(Buffer.concat([dataBuf, sigHeader, suffix]))
    .digest();
  const left16 = digest.subarray(0, 2);

  // RSASSA-PKCS1-v1_5 sign over DigestInfo + digest using Node crypto.sign on exact buffer:
  const signedBytes = Buffer.concat([dataBuf, sigHeader, suffix]);
  const rawSig = crypto.sign('sha256', signedBytes, privateKey);
  const sigBody = Buffer.concat([sigHeader, hashedSubpackets, unhashedLen, left16, encodePgpMpi(rawSig)]);
  const sigPacket = Buffer.concat([Buffer.from([0x89, (sigBody.length >> 8) & 0xff, sigBody.length & 0xff]), sigBody]);
  return { armor, fingerprint: fpHex, sigPacket };
}

test('bundled OpenPGP yt-dlp key parses with exact signing fingerprint and rejects tampered bytes', () => {
  const parsed = parseOpenPgpPublicKey(YT_DLP_PUBLIC_KEY_ARMOR, YT_DLP_SIGNING_FINGERPRINT);
  assert.equal(parsed.fingerprint, YT_DLP_SIGNING_FINGERPRINT);
  assert.equal(parsed.kind, 'openpgp-rsa');
  assert.ok((parsed.keyObject.asymmetricKeyDetails?.modulusLength || 0) >= 2048);

  const msg = Buffer.from('deadbeef'.repeat(8) + '  yt-dlp_linux\n');
  const { armor, fingerprint, sigPacket } = makeSyntheticOpenPgpKeyAndSig(msg);
  assert.equal(verifyReleaseSignature(msg, sigPacket, { armor, fingerprint }), true);
  assert.equal(verifyReleaseSignature(Buffer.from(msg.toString() + 'x'), sigPacket, { armor, fingerprint }), false);
  const badSig = Buffer.from(sigPacket);
  badSig[badSig.length - 1] ^= 0xff;
  assert.equal(verifyReleaseSignature(msg, badSig, { armor, fingerprint }), false);
  assert.throws(() => parseOpenPgpPublicKey(armor, '0'.repeat(40)), /fingerprint mismatch/i);
});

test('bundled yt-dlp key verifies real 2026.11.23 SHA2-256SUMS.sig fixture and rejects single-byte tampering', () => {
  const fixtureDir = path.join(__dirname, 'fixtures', 'ytdlp');
  const sums = fs.readFileSync(path.join(fixtureDir, 'SHA2-256SUMS'));
  const sig = fs.readFileSync(path.join(fixtureDir, 'SHA2-256SUMS.sig'));
  assert.equal(verifyReleaseSignature(sums, sig), true);

  const flippedSums = Buffer.from(sums);
  flippedSums[0] ^= 0x01;
  assert.equal(verifyReleaseSignature(flippedSums, sig), false);

  const flippedSig = Buffer.from(sig);
  flippedSig[flippedSig.length - 1] ^= 0x01;
  assert.equal(verifyReleaseSignature(sums, flippedSig), false);
});

test('YtDlpManager resolution precedence, signature/hash verification, atomic swap, rollback, and busy tracking', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-ytdlp-mgr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeOverride = path.join(dir, 'custom-ytdlp.exe');
  fs.writeFileSync(fakeOverride, 'override');

  // Empty PATH & no override -> 'none'
  const emptyMgr = new YtDlpManager({
    dataDirectory: dir,
    environment: { PATH: '' },
    platform: 'linux',
    arch: 'x64',
  });
  assert.equal(emptyMgr.resolve().source, 'none');
  assert.equal(emptyMgr.resolve().ok, false);

  // Override takes precedence and refuses managed update
  const overrideMgr = new YtDlpManager({
    dataDirectory: dir,
    overridePath: fakeOverride,
    environment: { PATH: '' },
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(overrideMgr.resolve().source, 'override');
  await assert.rejects(() => overrideMgr.update(), /explicitly configured/i);
  await assert.rejects(() => overrideMgr.rollback(), /override is configured/i);

  // Unsupported platform/arch fails cleanly
  const unsupported = new YtDlpManager({
    dataDirectory: dir,
    platform: 'freebsd',
    arch: 'ppc64',
    environment: { PATH: '' },
  });
  await assert.rejects(() => unsupported.update(), /Managed yt-dlp updates are not supported/i);

  // Prepare signed releases v1 and v2 with Ed25519 PEM key + mock fetch
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const assetName = assetForPlatform(process.platform, process.arch);
  assert.ok(assetName);

  const makeRelease = (tag, contentStr, opts = {}) => {
    const binBuf = Buffer.from(contentStr, 'utf8');
    const sha = opts.badSha ? '0'.repeat(64) : crypto.createHash('sha256').update(binBuf).digest('hex');
    const sums = Buffer.from(`${sha}  ${assetName}\n`, 'utf8');
    const sig = opts.badSig ? Buffer.from('bad-sig') : crypto.sign(null, sums, privateKey);
    return {
      tag,
      binBuf,
      sha,
      sums,
      sig,
    };
  };

  let currentRelease = makeRelease('2026.01.01', 'ytdlp-binary-v1');
  let failSmoke = false;
  const mgr = new YtDlpManager({
    dataDirectory: dir,
    environment: { PATH: '' },
    signingKey: pem,
    releaseUrl: 'https://releases.invalid/latest',
    smokeTest: async binPath => {
      if (failSmoke) return { ok: false, error: 'crash on --version' };
      const txt = fs.readFileSync(binPath, 'utf8');
      const ver = txt.includes('v2') ? '2026.02.01' : '2026.01.01';
      return { ok: true, version: ver };
    },
    fetch: async url => {
      if (url === 'https://releases.invalid/latest') {
        return Response.json({
          tag_name: currentRelease.tag,
          assets: [
            { name: 'SHA2-256SUMS', browser_download_url: `https://dl.invalid/${currentRelease.tag}/SHA2-256SUMS` },
            {
              name: 'SHA2-256SUMS.sig',
              browser_download_url: `https://dl.invalid/${currentRelease.tag}/SHA2-256SUMS.sig`,
            },
            { name: assetName, browser_download_url: `https://dl.invalid/${currentRelease.tag}/${assetName}` },
          ],
        });
      }
      if (url.endsWith('/SHA2-256SUMS')) return new Response(currentRelease.sums);
      if (url.endsWith('/SHA2-256SUMS.sig')) return new Response(currentRelease.sig);
      if (url.endsWith('/' + assetName)) return new Response(currentRelease.binBuf);
      return new Response('', { status: 404 });
    },
  });

  // Install v1
  const u1 = await mgr.update();
  assert.equal(u1.updated, true);
  assert.equal(u1.version, '2026.01.01');
  assert.equal(u1.rollbackAvailable, false);
  const resolved1 = mgr.resolve();
  assert.equal(resolved1.source, 'managed');
  assert.equal(resolved1.ok, true);

  currentRelease = makeRelease('2026.01.02', 'new-binary');
  const realWriter = fs.createWriteStream;
  const broken = t.mock.method(fs, 'createWriteStream', file => realWriter(path.join(file, 'missing')));
  await assert.rejects(mgr.update(), /ENOENT|ENOTDIR/);
  broken.mock.restore();
  assert.equal(mgr.resolve().path, resolved1.path);

  // Bad signature leaves v1 intact
  currentRelease = makeRelease('2026.01.02', 'tampered', { badSig: true });
  await assert.rejects(() => mgr.update(), /signature verification failed/i);
  assert.equal(mgr.resolve().path, resolved1.path);

  // Bad SHA-256 leaves v1 intact
  currentRelease = makeRelease('2026.01.03', 'tampered', { badSha: true });
  await assert.rejects(() => mgr.update(), /SHA-256 verification/i);
  assert.equal(mgr.resolve().path, resolved1.path);

  // Smoke failure cleans staging and leaves v1 intact
  failSmoke = true;
  currentRelease = makeRelease('2026.01.04', 'broken-v1.4');
  await assert.rejects(() => mgr.update(), /smoke test/i);
  assert.equal(mgr.resolve().path, resolved1.path);
  failSmoke = false;

  // In-flight job tracking
  const relJob = mgr.acquireJob();
  assert.equal(mgr.activeJobs, 1);
  relJob();
  relJob();
  assert.equal(mgr.activeJobs, 0);

  // Install v2 -> rollbackAvailable becomes true
  currentRelease = makeRelease('2026.02.01', 'ytdlp-binary-v2');
  const u2 = await mgr.update();
  assert.equal(u2.version, '2026.02.01');
  assert.equal(u2.rollbackAvailable, true);
  assert.equal(mgr.resolve().path, u2.path);

  // Older release tag is refused with 409 (rollback stays the only way back)
  currentRelease = makeRelease('2026.01.01', 'ytdlp-binary-v1');
  await assert.rejects(
    () => mgr.update(),
    err => err.status === 409 && /downgrade/i.test(err.message),
  );
  assert.equal(mgr.resolve().path, u2.path);

  // Concurrent update and rollback: one 409, consistent state.json
  currentRelease = makeRelease('2026.02.01.1', 'ytdlp-binary-v2.1');
  const [upRes, rbRes] = await Promise.allSettled([mgr.update(), mgr.rollback()]);
  assert.equal(upRes.status, 'fulfilled');
  assert.equal(rbRes.status, 'rejected');
  assert.equal(rbRes.reason.status, 409);
  assert.equal(mgr.updating, false);
  const afterConcurrentUpdate = mgr.readStateSync();
  assert.equal(afterConcurrentUpdate.current.tag, '2026.02.01.1');
  assert.equal(afterConcurrentUpdate.previous.tag, '2026.02.01');
  assert.equal(mgr.resolve().ok, true);

  // Rollback back to v2
  const rb = await mgr.rollback();
  assert.equal(rb.rolledBack, true);
  assert.equal(rb.version, '2026.02.01');
  assert.equal(mgr.resolve().path, u2.path);

  // Concurrent rollback and update (rollback starts first): update gets 409, consistent state.json
  currentRelease = makeRelease('2026.03.01', 'ytdlp-binary-v3');
  const [rbFirst, upSecond] = await Promise.allSettled([mgr.rollback(), mgr.update()]);
  assert.equal(rbFirst.status, 'fulfilled');
  assert.equal(upSecond.status, 'rejected');
  assert.equal(upSecond.reason.status, 409);
  assert.equal(mgr.updating, false);
  const afterConcurrentRb = mgr.readStateSync();
  assert.equal(afterConcurrentRb.current.tag, '2026.02.01.1');
  assert.equal(mgr.resolve().ok, true);

  // Rollback back to v2 for route check below
  await mgr.rollback();
  assert.equal(mgr.resolve().path, u2.path);

  // Operator HTTP routes /api/operator/tools/ytdlp*
  const { fixture } = require('./helpers/account-app');
  const tlsAvailable = fs.existsSync(path.join(__dirname, '../certs/server-cert.pem'));
  if (tlsAvailable) {
    const fx = await fixture(t, undefined, {
      dataDirectory: dir,
      serverOperator: { identities: [{ provider: 'discord', subject: '100000000000000002' }] },
    });
    const op = fx.browser();
    await op.discord('guest');
    const st = await op.request('/api/operator/tools/ytdlp');
    assert.equal(st.status, 200);
    assert.equal(st.body.source, 'managed');
    assert.equal(st.body.version, '2026.02.01');
  }
});
