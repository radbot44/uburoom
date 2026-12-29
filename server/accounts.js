'use strict';
const { repositories } = require('./repositories');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const { openDatabase } = require('./database');
const { initializeSchema } = require('./storage');
const { privateFile, writePrivateFileSync, ensurePrivateDirectorySync } = require('./local-tls');

function credentialVault(fileOrKey) {
  let key;
  if (Buffer.isBuffer(fileOrKey)) {
    key = fileOrKey;
  } else if (fileOrKey) {
    ensurePrivateDirectorySync(path.dirname(fileOrKey));
    if (!fs.existsSync(fileOrKey)) writePrivateFileSync(fileOrKey, randomBytes(32));
    else privateFile(fileOrKey);
    key = fs.readFileSync(fileOrKey);
  } else key = randomBytes(32);
  if (key.length !== 32) throw new Error('Invalid uburoom credential encryption key');
  return {
    seal(value) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return {
        encrypted: 1,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: bytes.toString('base64'),
      };
    },
    open(value) {
      if (!value?.encrypted) return value;
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
      return JSON.parse(
        Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString(),
      );
    },
  };
}

const credentialKey = (provider, subject) => JSON.stringify([provider, subject]);

function displayName(value) {
  if (typeof value !== 'string') throw new Error('Invalid display name');
  const name = value.trim().normalize('NFC');
  if (!name || [...name].length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name))
    throw new Error('Use a display name of 1–80 characters without control or invisible formatting characters');
  return name;
}

/**
 * Read-only authentication of the key canary and every stored credential and OAuth envelope.
 * Throws if any encrypted record cannot be authenticated with `vault`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {ReturnType<typeof credentialVault>} vault
 * @returns {{hasCanary: boolean}}
 */
function authenticateDatabaseEnvelopes(db, vault) {
  const open = value => {
    const envelope = JSON.parse(value);
    if (envelope?.encrypted !== 1) throw new Error('Invalid encrypted record');
    return vault.open(envelope);
  };
  const held = db.prepare("SELECT value FROM meta WHERE key='credentialKeyCanary'").get();
  if (held && open(held.value) !== 'uburoom-credential-key-v1') throw new Error('Invalid key canary');
  for (const row of db.prepare('SELECT value FROM credentials').all()) open(row.value);
  for (const row of db.prepare('SELECT record FROM browser_logins').all()) {
    const record = JSON.parse(row.record);
    if (record.oauth) {
      if (record.oauth.encrypted !== 1) throw new Error('Invalid encrypted OAuth record');
      vault.open(record.oauth);
    }
  }
  return { hasCanary: !!held };
}

class Accounts {
  #viewReads;

  // Scope raw account rows to one synchronous, read-only projection. Never cache
  // a permission decision, or carry the rows into an await or another tab's view.
  withViewReads(project) {
    const previous = this.#viewReads;
    this.#viewReads = { accounts: new Map(), identities: new Map() };
    try {
      return project();
    } finally {
      this.#viewReads = previous;
    }
  }

  constructor(file, vault) {
    if (file && file !== ':memory:') ensurePrivateDirectorySync(path.dirname(file));
    let canary;
    this.persistence = openDatabase(file, initializeSchema, db => {
      // Authenticate all durable envelopes before startup sweeps, context changes
      // or retention can discard the only remaining proof of the original key.
      try {
        const { hasCanary } = authenticateDatabaseEnvelopes(db, vault);
        if (!hasCanary) canary = JSON.stringify(vault.seal('uburoom-credential-key-v1'));
      } catch {
        throw new Error(
          'Cannot authenticate stored credentials; restore the original credential key and a matched database before starting',
        );
      }
    });
    this.db = this.persistence.db;
    try {
      if (canary) this.meta('credentialKeyCanary', canary);
      repositories(this.db).accounts.pruneAudit(Date.now());
      this.auditPrunedAt = Date.now();
    } catch (error) {
      this.persistence.abort();
      throw error;
    }
    this.vault = vault;
    this.credentialCache = new Map();
    if (file)
      try {
        privateFile(file);
      } catch (error) {
        Promise.resolve(this.persistence.abort()).catch(() => {});
        throw error;
      }
  }
  transaction(action) {
    const isBusy = error =>
      Boolean(error && (error.errcode === 5 || /SQLITE_BUSY|database is locked/i.test(error.message || '')));
    for (let attempt = 0; ; attempt++) {
      let begun = false;
      try {
        this.db.exec('BEGIN IMMEDIATE');
        begun = true;
        const result = action();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        if (begun) {
          try {
            this.db.exec('ROLLBACK');
          } catch {}
        }
        if (isBusy(error) && attempt < 4) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (attempt + 1));
          continue;
        }
        throw error;
      }
    }
  }
  /**
   * @param {string} id
   * @returns {{id:string,name:string,revision:number,retiredInto:string|null,signedInAt:number|null,guest:number}|undefined}
   */
  canonical(id) {
    const accounts = this.#viewReads?.accounts;
    if (accounts?.has(id)) return accounts.get(id);
    let row = repositories(this.db).accounts.findUsersById(id);
    for (let n = 0; row?.retiredInto && n < 20; n++)
      row = repositories(this.db).accounts.findUsersById(row.retiredInto);
    const account = row && !row.retiredInto ? row : undefined;
    accounts?.set(id, account);
    return account;
  }
  identity(provider, subject) {
    return repositories(this.db).accounts.findIdentitiesByProviderSubject(provider, String(subject));
  }
  identities(userId) {
    const identities = this.#viewReads?.identities;
    if (identities?.has(userId)) return identities.get(userId);
    const rows = repositories(this.db).accounts.listIdentitiesByUserId(userId);
    identities?.set(userId, rows);
    return rows;
  }
  create(name) {
    const id = randomUUID();
    repositories(this.db).accounts.insertUsers(id, name);
    return id;
  }
  // Guests have a typed, unverified name and no provider identity. They are never
  // listed in host search, never linked to a provider and are removed once unused.
  createGuest(name) {
    const id = randomUUID();
    repositories(this.db).accounts.insertGuest(id, displayName(name), Date.now());
    return id;
  }
  isGuest(id) {
    return this.canonical(id)?.guest === 1;
  }
  // Deletes guest accounts that no session, room or pass still uses.
  removeUnusedGuests(inUse) {
    const unused = repositories(this.db)
      .accounts.listUnusedGuests()
      .map(row => row.id)
      .filter(id => !inUse.has(id));
    if (unused.length)
      this.transaction(() => {
        for (const id of unused) {
          repositories(this.db).history.deleteForUser(id);
          repositories(this.db).rooms.deleteRoomInvitesByUserId(id);
          // A removed guest's agreement goes; a suggestion nobody else agrees with goes with it.
          repositories(this.db).suggestions.removeAccount(id);
          repositories(this.db).accounts.deleteUsersById(id);
        }
      });
    return unused;
  }
  rename(userId, value) {
    const user = this.canonical(userId);
    if (!user || typeof value !== 'string') throw new Error('Invalid display name');
    const name = displayName(value);
    repositories(this.db).accounts.updateUsersSetNameById(name, user.id);
    return this.canonical(user.id);
  }
  seen(userId) {
    repositories(this.db).accounts.updateUsersSetSignedInAtById(Date.now(), userId);
  }
  directory() {
    return repositories(this.db)
      .accounts.listDirectory()
      .map(user => ({
        ...user,
        identities: this.identities(user.id)
          .filter(identity => identity.verified)
          .map(({ provider, subject, name }) => ({ provider, subject, name })),
      }));
  }
  resolve(provider, subject, name, verified = true) {
    subject = String(subject);
    const old = this.identity(provider, subject);
    if (old) {
      if (verified)
        this.transaction(() => {
          repositories(this.db).accounts.updateIdentitiesSetVerifiedNameByProviderSubject(name, provider, subject);
          repositories(this.db).accounts.updateUsersSetNameByIdSignedInAt(name, old.userId);
        });
      return this.canonical(old.userId);
    }
    return this.transaction(() => {
      const id = this.create(name);
      repositories(this.db).accounts.insertIdentities(provider, subject, id, name, Number(verified));
      return this.canonical(id);
    });
  }
  link(userId, provider, subject, name) {
    const user = this.canonical(userId),
      old = this.identity(provider, subject),
      current = this.identities(user.id).find(i => i.provider === provider);
    if (user.guest === 1) throw new Error('Guest accounts cannot connect Discord or Plex; sign in instead');
    if (current && current.subject !== String(subject))
      throw new Error('This account already has a different ' + provider + ' identity');
    if (old && old.userId !== user.id) return { conflict: this.canonical(old.userId) };
    this.transaction(() => {
      if (old)
        repositories(this.db).accounts.updateIdentitiesSetVerifiedNameByProviderSubject(
          name,
          provider,
          String(subject),
        );
      else repositories(this.db).accounts.insertVerifiedIdentity(provider, String(subject), user.id, name);
      repositories(this.db).accounts.updateUsersSetRevisionById(user.id);
    });
    return { user: this.canonical(user.id) };
  }
  unlink(userId, provider, subject) {
    const user = this.canonical(userId),
      identities = this.identities(user.id);
    if (!identities.some(i => i.provider === provider && i.subject === String(subject)))
      throw new Error('Account connection changed; open Account again');
    const remaining = identities.find(
      i =>
        !(i.provider === provider && i.subject === String(subject)) &&
        i.verified &&
        ((i.provider !== 'plex' && !i.provider.startsWith('jellyfin:')) || this.hasCredential(i.provider, i.subject)),
    );
    if (!remaining) throw new Error('Connect another sign-in method before removing this account');
    this.transaction(() => {
      repositories(this.db).accounts.deleteIdentitiesByUserIdProviderSubject(user.id, provider, String(subject));
      repositories(this.db).accounts.deleteCredential(provider, String(subject));
      repositories(this.db).accounts.updateUsersSetRevisionById(user.id);
      this.audit(user.id, 'self-unlink', { provider, subject });
    });
    this.credentialCache.delete(credentialKey(provider, String(subject)));
    return this.canonical(user.id);
  }
  merge(survivor, retired, actor, action = 'self-merge', verifiedIdentity) {
    survivor = this.canonical(survivor).id;
    retired = this.canonical(retired).id;
    if (survivor === retired) return survivor;
    const all = [...this.identities(survivor), ...this.identities(retired)];
    if (new Set(all.map(i => i.provider)).size !== all.length)
      throw new Error('Accounts have conflicting login identities');
    return this.transaction(() => {
      const repos = repositories(this.db);
      repos.accounts.updateIdentitiesSetUserIdByUserId(survivor, retired);
      if (verifiedIdentity?.provider && verifiedIdentity?.subject)
        repos.accounts.updateIdentitiesSetVerifiedNameByUserIdProviderSubject(
          verifiedIdentity.name || null,
          survivor,
          verifiedIdentity.provider,
          String(verifiedIdentity.subject),
        );
      const rooms = repos.rooms;
      rooms.updateRoomsCreatorIdOnMerge(survivor, retired);
      rooms.copyRoomInvitesOnMerge(survivor, retired);
      rooms.deleteRoomInvitesByUserId(retired);
      rooms.copyRoomHostsOnMerge(survivor, retired, survivor);
      rooms.deleteRoomHostsByUserId(retired);
      rooms.deleteDuplicateCreatorHosts(survivor);
      rooms.updateRoomEventsCreatorIdOnMerge(survivor, retired);
      rooms.updateRoomEventsAutoPublishActorOnMerge(survivor, retired);
      rooms.updatePublicationsActorOnMerge(survivor, retired);
      rooms.updateRoomHostGrantsIssuerIdOnMerge(survivor, retired);
      // A retry from either browser still finds what it already did.
      rooms.moveReceiptsOnMerge(survivor, retired);
      rooms.deleteReceiptsByActorId(retired);
      // One agreement per suggestion survives; nobody votes twice.
      repos.suggestions.mergeSupporters(survivor, retired);
      repos.history.updateUserIdOnMerge(survivor, retired);
      rooms.copyRoomInviteBlocksOnMerge('user:' + survivor, 'user:' + retired);
      rooms.deleteRoomInviteBlocksBySubject('user:' + retired);
      repos.accounts.updateUsersRetiredIntoPathCompression(survivor, retired);
      repos.accounts.updateUsersSetRetiredIntoRevisionById(survivor, retired);
      repos.accounts.updateUsersSetRevisionSignedInAtById(retired, survivor);
      this.audit(actor, action, { survivor, retired, identities: all });
      return survivor;
    });
  }
  preview(discordId, plexId) {
    const a = this.identity('discord', discordId),
      b = this.identity('plex', plexId),
      ids = [...new Set([a?.userId, b?.userId].filter(Boolean))];
    const users = ids.map(id => this.summary(id));
    const identities = users.flatMap(u => u.identities);
    if (
      identities.some(
        i => (i.provider === 'discord' && i.subject !== discordId) || (i.provider === 'plex' && i.subject !== plexId),
      )
    )
      throw new Error('One account already has a different linked identity');
    return { discordId, plexId, users, version: JSON.stringify(users.map(u => [u.id, u.revision, u.identities])) };
  }
  assign(preview, actor) {
    const current = this.preview(preview.discordId, preview.plexId);
    if (current.version !== preview.version) throw new Error('Accounts changed; preview again');
    let id = current.users[0]?.id;
    if (current.users.length === 2) id = this.merge(id, current.users[1].id, actor, 'owner-merge');
    this.transaction(() => {
      id ||= this.create('Assigned account');
      let changed = false;
      for (const [provider, subject] of [
        ['discord', preview.discordId],
        ['plex', preview.plexId],
      ])
        if (!this.identity(provider, subject)) {
          repositories(this.db).accounts.insertAssignedIdentity(
            provider,
            subject,
            id,
            provider === 'discord' ? preview.discordName || subject : subject,
          );
          changed = true;
        }
      if (changed) repositories(this.db).accounts.updateUsersSetRevisionById(id);
      this.audit(actor, 'owner-match', { userId: id, discordId: preview.discordId, plexId: preview.plexId });
    });
    return id;
  }
  summary(id) {
    const user = this.canonical(id);
    return (
      user && {
        ...user,
        identities: this.identities(user.id).map(i => ({
          ...i,
          authenticated: !!i.verified,
          credentialStored:
            (i.provider === 'plex' || i.provider.startsWith('jellyfin:')) && this.hasCredential(i.provider, i.subject),
        })),
      }
    );
  }
  list() {
    return repositories(this.db)
      .accounts.listUsersByRetiredInto()
      .map(u => this.summary(u.id));
  }
  /**
   * Whether a provider credential is stored for this verified subject.
   * @param {string} provider
   * @param {string} subject
   */
  hasCredential(provider, subject) {
    return !!repositories(this.db).accounts.hasCredential(provider, String(subject));
  }
  /**
   * Reads, or with `value` stores, the encrypted credential of one provider subject.
   * Credentials are keyed by provider and subject: the same subject string under two
   * providers is two different people.
   * @param {string} provider
   * @param {string} subject
   * @param {any} [value]
   */
  credential(provider, subject, value) {
    subject = String(subject);
    const key = credentialKey(provider, subject);
    if (value !== undefined && JSON.stringify(this.credentialCache.get(key)) !== JSON.stringify(value)) {
      repositories(this.db).accounts.insertCredentials(provider, subject, JSON.stringify(this.vault.seal(value)));
      this.credentialCache.set(key, structuredClone(value));
    }
    if (this.credentialCache.has(key)) return structuredClone(this.credentialCache.get(key));
    const row = repositories(this.db).accounts.findCredential(provider, subject);
    if (!row) return;
    const envelope = JSON.parse(row.value);
    if (envelope.encrypted !== 1) throw new Error('Invalid encrypted credential record');
    const decoded = this.vault.open(envelope);
    this.credentialCache.set(key, decoded);
    return structuredClone(decoded);
  }
  meta(key, value) {
    if (value !== undefined) repositories(this.db).accounts.insertMeta(key, value);
    return repositories(this.db).accounts.findMetaByKey(key)?.value;
  }
  audit(actor, action, detail) {
    const now = Date.now();
    repositories(this.db).accounts.insertAudit(now, actor, action, JSON.stringify(detail));
    // Retention runs at most hourly, outside the playback observation/tick path.
    if (!this.auditPrunedAt || now - this.auditPrunedAt >= 3600000) {
      repositories(this.db).accounts.pruneAudit(now);
      this.auditPrunedAt = now;
    }
  }
  flush() {
    // Kept as an async service settlement point for existing callers. There is
    // no pending storage: every statement/transaction has already committed.
    return Promise.resolve();
  }
  close() {
    this.credentialCache.clear();
    return this.persistence.close();
  }
}
module.exports = { Accounts, credentialVault, authenticateDatabaseEnvelopes, privateFile, displayName };
