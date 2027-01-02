'use strict';
// Generate the installer and ZIP from the same staged tree, then smoke the extracted ZIP.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { packageStandalone } = require('../package-standalone');
const { minimumVersion } = require('../../server/update-baseline.json');
const { version } = require('../../package.json');
const { git } = require('./plan');

async function main() {
  const commit = git('rev-parse', 'HEAD');
  const slot = version + '-g' + commit.slice(0, 7);
  assert.equal(git('status', '--porcelain'), '', 'Build from a clean checkout');
  const out = path.resolve('artifacts/windows');
  const portable = path.resolve('artifacts/unpacked');
  const evidence = path.resolve('artifacts/edge');
  for (const dir of [out, portable, evidence]) fs.mkdirSync(dir, { recursive: true });
  const built = await packageStandalone({ buildInstallerExe: true, requireVulkan: false });
  assert.equal(built.slot, slot);
  const zip = path.join(out, 'uburoom-' + slot + '-win-x64.zip');
  fs.renameSync(built.bundleZip, zip);
  fs.renameSync(built.installerExe, path.join(out, 'uburoom-' + slot + '-setup.exe'));
  fs.renameSync(built.correspondingSourceZip, path.join(out, 'uburoom-gpl-source-' + slot + '.zip'));
  fs.copyFileSync('scripts/update-host.js', path.join(out, 'uburoom-update.js'));
  fs.writeFileSync(
    path.join(out, 'uburoom-update.json'),
    JSON.stringify({ format: 1, commit, version, minimumVersion }) + '\n',
  );
  const run = (exe, ...args) => execFileSync(exe, args, { stdio: 'inherit', windowsHide: true });
  run('tar.exe', '-xf', zip, '-C', portable);
  for (const file of ['start-uburoom.bat', 'doctor.bat', 'docs/remote-access.md', 'uburoom-tray.exe'])
    assert.ok(fs.existsSync(path.join(portable, file)), file);
  run(process.execPath, 'scripts/check-docs.js', portable);
  const root = path.join(portable, 'versions', slot);
  const extra = process.env.TEST_SETUP === 'true' ? ['--setup-regression'] : [];
  execFileSync(
    path.join(root, 'runtime/node/node.exe'),
    ['scripts/windows-installer-smoke.js', root, evidence, ...extra],
    {
      windowsHide: true,
      stdio: 'inherit',
      timeout: 600000,
      env: { ...process.env, LOCALAPPDATA: path.join(evidence, 'profile') },
    },
  );
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
