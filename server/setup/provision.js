'use strict';
// @ts-check
/**
 * Finish commits the installation by creating config.yaml. Until then the operator database
 * is private to this attempt. The generated local subject in the config identifies exactly
 * which closed, checkpointed database to publish, even if the process stopped after that write.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Accounts, authenticateDatabaseEnvelopes, credentialVault } = require('../accounts');
const { createConfigFile } = require('../config-editor');
const { lockFile } = require('../database');
const { createLocalAccounts } = require('../identity/accounts');
const { privateDirectory } = require('../local-tls');
const { repositories } = require('../repositories');

function entry(file) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function assertFresh(config) {
  if (
    ['', '-wal', '-shm', '-journal'].some(suffix => entry(config.accountFile + suffix)) ||
    entry(path.join(path.dirname(config.accountFile), 'logins.json'))
  )
    throw new Error('Existing account data found');
}

const staging = (config, subject) => path.join(path.dirname(config.accountFile), '.uburoom-setup-' + subject);

/** Called only after the proposed config and all setup checks passed. */
async function provision(config, account, text) {
  const release = lockFile(config.accountFile);
  let directory;
  try {
    if (entry(config.configFile)) throw new Error('A configuration already exists');
    const local = account.provider === 'local';
    if (local || !entry(config.accountFile)) {
      assertFresh(config);
      const vault = credentialVault(config.credentialKeyFile);
      if (local) {
        const target = staging(config, account.subject);
        fs.mkdirSync(target, { mode: 0o700 });
        directory = target;
        privateDirectory(directory);
        const registry = new Accounts(path.join(directory, 'accounts.sqlite'), vault);
        try {
          const accounts = createLocalAccounts({ registry });
          const created = await accounts.createFirst(account);
          if (!accounts.admits(created.userId)) throw new Error('The operator account is unavailable');
          await registry.flush();
          // Move only the main file. Normal open enables WAL again.
          registry.db.exec('PRAGMA journal_mode=DELETE');
        } finally {
          registry.close();
        }
        assertFresh(config);
      }
    }
    await createConfigFile(config.configFile, Buffer.from(text, 'utf8'));
  } catch (error) {
    // A directory sync can fail after the config was linked. Keep its database for startup.
    if (directory && !entry(config.configFile)) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    release();
  }
}

/** Never create a key, initialize a database or change an identity during recovery. */
function verifyOperator(file, keyFile, subject) {
  const vault = credentialVault(fs.readFileSync(keyFile));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const { hasCanary } = authenticateDatabaseEnvelopes(db, vault);
    const { localAccounts, accounts } = repositories(db);
    const local = localAccounts.publicBySubject(subject);
    const identity = accounts.findIdentitiesByProviderSubject('local', subject);
    if (!hasCanary || !local?.passwordSet || local.disabled || !identity?.verified)
      throw new Error('The staged operator account is unavailable');
  } finally {
    db.close();
  }
}

/** Complete an interrupted Finish before the normal app could create an empty database. */
function publishOperator(config) {
  const identities = config.serverOperator?.identities;
  if (!config.accountFile || identities?.length !== 1 || identities[0].provider !== 'local') return;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identities[0].subject)) return;
  const directory = staging(config, identities[0].subject);
  const staged = entry(directory);
  if (!staged) return;
  if (!staged.isDirectory()) throw new Error('Invalid first-run account directory');
  const file = path.join(directory, 'accounts.sqlite');
  const release = lockFile(config.accountFile);
  try {
    const current = entry(config.accountFile);
    const candidate = entry(file);
    if (current) {
      // A stop just after link or unlink may leave either the second name or its empty folder.
      if (!candidate) return;
      if (!current.isFile() || !candidate.isFile() || current.dev !== candidate.dev || current.ino !== candidate.ino)
        throw new Error('Existing account data found');
    } else {
      if (!candidate?.isFile()) throw new Error('Incomplete first-run account database');
      assertFresh(config);
      verifyOperator(file, config.credentialKeyFile, identities[0].subject);
      // The database lock already requires hard links on this volume. Never replace another file.
      fs.linkSync(file, config.accountFile);
    }
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  } finally {
    release();
  }
}

module.exports = { provision, publishOperator };
