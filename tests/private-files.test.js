'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createCertificate, writeCertificate } = require('../server/local-tls');
const { credentialVault } = require('../server/accounts');
const { openDatabase } = require('../server/database');
const { initializeSchema } = require('../server/storage');
const { Logger } = require('../server/logger');

function temporary(t, prefix = 'uburoom-priv-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertPrivateAcls(entries) {
  if (process.platform === 'win32') {
    const script = `$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$items = $env:UBU_ACL_PATHS | ConvertFrom-Json
$out = foreach ($item in $items) {
  $acl = if ($item.isDir) { [System.IO.Directory]::GetAccessControl($item.path) } else { [System.IO.File]::GetAccessControl($item.path) }
  $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value + ':' + $_.AccessControlType })
  [PSCustomObject]@{ path = $item.path; protected = $acl.AreAccessRulesProtected; owner = $owner; rules = $rules }
}
ConvertTo-Json -InputObject @($out) -Compress`;
    const payload = JSON.stringify(entries.map(({ path: p, isDir = false }) => ({ path: path.resolve(p), isDir })));
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env: { ...process.env, UBU_ACL_PATHS: payload }, encoding: 'utf8', windowsHide: true },
    );
    for (const info of JSON.parse(out)) {
      assert.equal(info.protected, true, `${info.path} must disable ACL inheritance`);
      const allowed = new Set([`${info.owner}:Allow`, 'S-1-5-18:Allow']);
      assert.ok(info.rules.length >= 2, `${info.path} must grant owner and SYSTEM`);
      for (const rule of info.rules) {
        assert.ok(allowed.has(rule), `Unexpected ACL rule on ${info.path}: ${rule}`);
      }
    }
  } else {
    for (const { path: targetPath, isDir = false } of entries) {
      const mode = fs.statSync(targetPath).mode & 0o777;
      assert.equal(mode, isDir ? 0o700 : 0o600, `${targetPath} mode should be private`);
    }
  }
}

test('writeCertificate, credentialVault, and openDatabase enforce private ACLs and directory modes', t => {
  const root = temporary(t);

  const certsDir = path.join(root, 'certs');
  const { keyFile } = writeCertificate({ directory: certsDir });

  const keyPath = path.join(root, 'secrets', 'credentials.key');
  const vault = credentialVault(keyPath);
  assert.ok(vault.seal('probe').encrypted === 1);

  const dbPath = path.join(root, 'data', 'accounts.sqlite');
  const persistence = openDatabase(dbPath, initializeSchema);
  try {
    assertPrivateAcls([
      { path: certsDir, isDir: true },
      { path: keyFile },
      { path: path.dirname(keyPath), isDir: true },
      { path: keyPath },
      { path: path.dirname(dbPath), isDir: true },
    ]);
  } finally {
    persistence.close();
  }
});

test('Logger protects logging.file and rotates cleanly at maxFileBytes with a single .1 backup', async t => {
  const root = temporary(t, 'uburoom-log-');
  const logFile = path.join(root, 'logs', 'uburoom.log');
  const logger = new Logger({ level: 'info', file: logFile, isTTY: false, maxFileBytes: 120 });
  logger.info('Boot', 'first message padding to exceed threshold 1234567890');
  logger.info('Boot', 'second message triggers rotation 1234567890abcdef');
  await logger.close();

  assertPrivateAcls([{ path: path.dirname(logFile), isDir: true }, { path: logFile }, { path: logFile + '.1' }]);
  assert.ok(fs.existsSync(logFile + '.1'), 'rotated .1 log backup must exist');
  const currentText = fs.readFileSync(logFile, 'utf8');
  const backupText = fs.readFileSync(logFile + '.1', 'utf8');
  assert.match(currentText, /second message triggers rotation/);
  assert.match(backupText, /first message padding/);
});

test('a self-signed certificate parses when the random serial bytes start with zero', t => {
  t.mock.method(crypto, 'randomBytes', () => Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'));

  const { certPem, keyPem } = createCertificate();
  const certificate = new crypto.X509Certificate(certPem);

  assert.ok(BigInt('0x' + certificate.serialNumber) > 0n);
  assert.ok(certificate.checkPrivateKey(crypto.createPrivateKey(keyPem)));
});

test('a self-signed certificate accepts IPv4-mapped IPv6 SAN addresses', () => {
  const { certPem } = createCertificate({ ipAddresses: ['127.0.0.1', '::ffff:192.168.1.5'] });
  const certificate = new crypto.X509Certificate(certPem);
  assert.ok(certificate.checkIP('127.0.0.1'));
  assert.equal(certificate.checkIP('::ffff:192.168.1.5'), '::ffff:192.168.1.5');
});
