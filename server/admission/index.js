'use strict';
const { silentLogger } = require('../logger');
const { runOperation } = require('../operation');
const { ServerPassword } = require('./password');
const noGuests = Object.freeze({ admits: () => false });

// Live connections recheck in the background. Only a positive answer moves the hard expiry.
const RECHECK_MS = 30 * 60000,
  UNANSWERED_RECHECK_MS = 30000,
  CONFIRMED_MS = 12 * 3600000;

/**
 * Admission: the only code that decides who gets in. The owner picks entry rules in `access:`
 * and **any one** matching rule admits (docs/media-sources.md):
 * - `discordServer`: a verified Discord identity that belongs to an eligible server the bot joined;
 * - `sourceMembers`: a verified identity the named source says is its member (that source
 *   module's `members`, e.g. a Plex account that can reach a Plex source's server);
 * - `password`: a server-wide guest who entered `secrets.server_password` (its current revision);
 * - `accounts`: a verified local account;
 * - room invites: a guest session for its own room, as before.
 * Sign-in methods (server/identity/) only prove who someone is. Admitted means every source's
 * media; no rule changes what a source serves.
 */
class Admission {
  /**
   * @param {any} config
   * @param {any} registry
   * @param {{list?: any[]}} [sources] - The media providers; those named in `sourceMembers` that have
   *   `members` vouch for their members.
   * @param {() => any} [discordAccess] - The live Discord membership view.
   * @param {{logger?: any, guests?: {admits(roomId: string, userId: string): boolean},
   *   browsers?: any, accounts?: {admits(userId: string): boolean}}} [services] - `accounts` is local accounts
   *   (server/identity/accounts.js); without it, a verified local identity is the answer.
   */
  constructor(
    config,
    registry,
    sources,
    discordAccess = () => undefined,
    { logger = silentLogger, guests = noGuests, accounts, browsers } = {},
  ) {
    this.logger = logger;
    this.guests = guests;
    this.config = config;
    this.settings = config.accessPolicy;
    this.registry = registry;
    this.sources = sources;
    this.discordAccess = discordAccess;
    this.accounts = accounts;
    this.password = new ServerPassword(this.settings?.password ? config.serverPassword : '', registry);
    this.confirmed = new Map();
    this.inflight = new Map();
    this.browsers = browsers;
    if (browsers) this.restoreBrowsers();
  }
  confirmation(proof, outcome, at, logins = new WeakSet()) {
    return {
      proof,
      via: outcome.via,
      member: outcome.member,
      cachedMember: false,
      logins,
      unanswered: false,
      recheck: at + RECHECK_MS,
      expires: at + CONFIRMED_MS,
    };
  }
  // Restore once, before handling requests. A denial cannot reload an older answer.
  restoreBrowsers() {
    const now = Date.now();
    for (const [login, saved] of this.browsers.read()) {
      if (!Number.isSafeInteger(saved.at) || saved.at > now || saved.at + CONFIRMED_MS <= now) continue;
      const account = this.registry.canonical(login.userId);
      if (!account || account.id !== login.userId || account.revision !== login.accountRevision) continue;
      const proof = this.proof(account, this.verified(account.id), login);
      if (proof !== saved.proof) continue;
      let held = this.confirmed.get(account.id);
      if (!held || held.expires < saved.at + CONFIRMED_MS) {
        held = this.confirmation(proof, saved, saved.at, held?.logins);
        this.confirmed.set(account.id, held);
      }
      held.logins.add(login);
    }
  }
  forget(key) {
    this.confirmed.delete(key);
    this.inflight.delete(key);
    this.browsers?.update(key);
  }
  // A guest session carries its room (login records hold guestRoom; actors hold
  // guestRoomId). For that room it stands in for the usual entry rules.
  guestRoom(context) {
    return context?.guestRoomId ?? context?.guestRoom;
  }
  viaGuest(id, context) {
    const room = this.guestRoom(context);
    return !!room && (context.guestUntil ?? Infinity) > Date.now() && this.guests.admits(room, id);
  }
  /** The sources a `sourceMembers` rule names that can vouch for members. */
  memberSources() {
    const named = this.settings?.sourceMembers || [];
    return (this.sources?.list || []).filter(provider => named.includes(provider.id) && provider.members);
  }
  memberSignIns(kind) {
    return this.memberSources().filter(source => source.memberIdentity === kind && source.signIn);
  }
  admissionKey(id, context) {
    return context?.activity === true ? 'activity:' + id : id;
  }
  discordDropped(identities, held) {
    if (!['discord', 'owner'].includes(held.via)) return false;
    const discord = identities.find(identity => identity.provider === 'discord');
    const access = discord && this.discordAccess();
    if (!access || access.options?.()?.available === false) return false;
    // The Discord bot's short-lived role cache can go cold without a removal.
    if (access.membershipDenied) return access.membershipDenied(discord.subject);
    return held.cachedMember && access.isMember(discord.subject) === false;
  }
  proof(account, identities, context) {
    return JSON.stringify([
      account.revision,
      identities.map(identity => [identity.provider, identity.subject]).sort(),
      context?.serverPassword,
    ]);
  }
  verified(id) {
    return this.registry.identities(id).filter(identity => identity.verified);
  }
  current(key, proof, identities) {
    const held = this.confirmed.get(key);
    if (!held) return;
    if (held.proof !== proof || this.discordDropped(identities, held)) {
      this.forget(key);
      return;
    }
    if (held.expires > Date.now()) return held;
    this.confirmed.delete(key);
  }
  // The check belongs to this account and proof, never to the first socket, grant or
  // request to notice the deadline. Invalidating or replacing it fences off late answers.
  check(account, identities, context, key, proof, held, login = undefined) {
    const pending = this.inflight.get(key);
    if (pending?.proof === proof) {
      if (login) pending.joining.add(login);
      return pending.promise;
    }
    const job = { proof, joining: new Set(login ? [login] : []) };
    this.inflight.set(key, job);
    job.promise = runOperation(undefined, async () => {
      try {
        const outcome = await this.answerWithRule(account, identities, context, held);
        if (this.inflight.get(key) !== job) return;
        const current = this.registry.canonical(account.id);
        if (current?.id !== account.id || this.proof(current, this.verified(account.id), context) !== proof) {
          this.forget(key);
          return;
        }
        const now = Date.now();
        if (outcome.allowed === true) {
          const discord = identities.find(identity => identity.provider === 'discord');
          const result = this.confirmation(proof, outcome, now, held?.logins);
          result.cachedMember = !!(discord && this.discordAccess()?.isMember?.(discord.subject) === true);
          for (const record of job.joining) result.logins.add(record);
          this.confirmed.set(key, result);
          this.browsers?.update(key, result, now);
          return result;
        }
        if (outcome.allowed === undefined && held?.expires > now && !this.discordDropped(identities, held)) {
          held.unanswered = true;
          held.recheck = now + UNANSWERED_RECHECK_MS;
          this.logger.warn('Access', `Keeping ${account.name || account.id} admitted: no provider answer`);
        } else this.forget(key);
      } catch (error) {
        // Provider outages are handled by the rules. An unexpected policy failure
        // must neither leave an unhandled background rejection nor confer access.
        if (this.inflight.get(key) === job) this.forget(key);
        this.logger.warn('Access', 'Admission check failed: ' + (error?.message || error));
      } finally {
        if (this.inflight.get(key) === job) this.inflight.delete(key);
      }
    });
    return job.promise;
  }
  async cachedAdmission(account, identities, context, key, login) {
    const proof = this.proof(account, identities, context);
    const held = this.current(key, proof, identities);
    const now = Date.now();
    // A known login can reconnect even when the next check is already due.
    if (held && (!login || held.logins.has(login))) {
      if (held.recheck <= now) void this.check(account, identities, context, key, proof, held);
      return true;
    }
    // A different browser or bearer must not inherit another login's outage grace.
    if (held?.unanswered && held.recheck > now) return false;
    const result = await this.check(account, identities, context, key, proof, held, login);
    return !!result && result === this.confirmed.get(key) && result.expires > Date.now();
  }
  // Only a login record has a stable identity across requests. Room actors are
  // projections of already authorized logins and are recreated for each operation.
  async admit(id, context, { fromLogin = false } = {}) {
    if (!this.settings) return false;
    const account = this.registry.canonical(id);
    if (!account) return false;
    const guestRoom = this.guestRoom(context);
    if (guestRoom && this.registry.isGuest?.(account.id)) return this.viaGuest(account.id, context);
    const key = this.admissionKey(account.id, context);
    const allowed = await this.cachedAdmission(account, this.verified(account.id), context, key, fromLogin && context);
    if (allowed && account.signedInAt === null) this.registry.seen(account.id);
    return allowed || (!!guestRoom && this.viaGuest(account.id, context));
  }
  invalidate(ids) {
    for (const id of ids) {
      for (const key of [id, 'activity:' + id]) this.forget(key);
    }
  }
  // Replacing a credential retires checks using the old one. A second sign-in
  // still needs its own answer, but other logins keep their original deadline.
  credentialsChanged(id) {
    for (const key of [id, 'activity:' + id]) {
      this.inflight.delete(key);
      const held = this.confirmed.get(key);
      if (held) held.recheck = 0;
    }
  }
  clear() {
    this.browsers?.update();
    this.close();
  }
  close() {
    this.confirmed.clear();
    this.inflight.clear();
  }
  sourceMatchesIdentity(source, identity) {
    const kind = source.memberIdentity;
    if (!kind) return false;
    if (kind === 'plex') return identity.provider === 'plex';
    if (kind === 'jellyfin') return !!source.serverId && identity.provider === 'jellyfin:' + source.serverId;
    return identity.provider === kind || identity.provider.startsWith(kind + ':');
  }
  /**
   * Checks whether `userId` would still be admitted if `(provider, subject)` were unlinked.
   * Synchronous/rule-level when `live` is false (for UI state); live-verifies remaining providers when `live` is true.
   */
  async wouldAdmitWithout(userId, provider, subject, { live = false } = {}) {
    const account = this.registry.canonical(userId);
    if (!account || !this.settings) return false;
    const oauthReady = !!(this.config.clientId && this.config.clientSecret && this.config.ownerId);
    const identities = this.registry
      .identities(account.id)
      .filter(i => i.verified && !(i.provider === provider && i.subject === String(subject)));
    const usable = identities.filter(
      i =>
        (i.provider !== 'plex' && !i.provider.startsWith('jellyfin:')) ||
        this.registry.hasCredential(i.provider, i.subject),
    );
    if (usable.some(i => i.provider.startsWith('jellyfin:'))) {
      for (const source of this.memberSources()) {
        if (source.memberIdentity === 'jellyfin' && !source.serverId && typeof source.identity === 'function') {
          try {
            await source.identity();
          } catch {}
        }
      }
    }
    const providerEnabled = identity => {
      if (!identity) return false;
      if (identity.provider === 'discord') {
        if (!oauthReady) return false;
        return this.settings.discord !== false || identity.subject === this.config.ownerId;
      }
      if (identity.provider === 'local') return !!this.settings.accounts;
      return this.memberSources().some(source => this.sourceMatchesIdentity(source, identity));
    };
    const configuredEligible = usable.some(
      i => providerEnabled(i) && (i.provider !== 'local' || !this.accounts || this.accounts.admits(account.id)),
    );
    if (!live) return configuredEligible;
    const enabled = usable.filter(providerEnabled);
    if (!usable.length) throw new Error('Connect another sign-in method before removing this account');
    if (!enabled.length) {
      const remaining = usable[0];
      const label =
        remaining.provider === 'plex'
          ? 'Plex'
          : remaining.provider === 'discord'
            ? 'Discord'
            : remaining.provider === 'local'
              ? 'Local account'
              : 'Jellyfin';
      throw new Error(label + ' sign-in is disabled on this server; keep your connected account');
    }
    let lastError;
    for (const remaining of enabled) {
      if (remaining.provider === 'local') {
        if (!this.accounts || this.accounts.admits(account.id)) return true;
        lastError = new Error('Set a password for your local account before removing this sign-in');
        continue;
      }
      if (remaining.provider === 'discord') {
        const access = this.discordAccess();
        if (access?.isMember(remaining.subject) || (await access?.refresh(remaining.subject))) return true;
        lastError = new Error('Discord access is unavailable; keep your connected account');
        continue;
      }
      let denied = false;
      let answered = false;
      for (const source of this.memberSources()) {
        if (!this.sourceMatchesIdentity(source, remaining)) continue;
        try {
          if ((await source.members({ ...remaining, userId: account.id })) === true) return true;
          denied = true;
        } catch (error) {
          if (error?.noServerAccess || error?.revoked) denied = true;
          else answered = true;
        }
      }
      const name = remaining.provider === 'plex' ? 'Plex' : 'Jellyfin';
      lastError =
        !denied && answered
          ? new Error('Could not verify your remaining account access right now; try again')
          : new Error(`Sign in to ${name} before removing your other sign-in`);
    }
    throw lastError;
  }
  /**
   * Whether any rule lets this account in, and which rule matched.
   */
  async answerWithRule(account, identities, context, held) {
    const discord = identities.find(identity => identity.provider === 'discord');
    // The installation owner (discord.owner_id), never a blank match.
    const owner = this.config.ownerId && discord?.subject === this.config.ownerId;
    const access = discord && this.discordAccess();
    if (owner && (!access || access.options?.()?.available === false)) return { allowed: true, via: 'owner' };
    // The server password: a server-wide guest who entered the current one.
    if (
      this.settings.password &&
      !!this.password.revision &&
      context?.serverPassword === this.password.revision &&
      this.registry.isGuest(account.id)
    )
      return { allowed: true, via: 'password' };
    // Local accounts: enabled, with a password, signed in as that account.
    if (
      this.settings.accounts &&
      (this.accounts ? this.accounts.admits(account.id) : identities.some(identity => identity.provider === 'local'))
    )
      return { allowed: true, via: 'accounts' };
    let unanswered = false;
    // The Activity login also checks the account's voice channel through the bot.
    if ((owner || this.settings.discordServer || context?.activity === true) && discord) {
      let member;
      try {
        member = access?.isMember(discord.subject) || (await access?.refresh(discord.subject));
      } catch {
        member = undefined;
      }
      if (member) return { allowed: true, via: 'discord' };
      if (member === undefined && (!held || ['discord', 'owner'].includes(held.via))) unanswered = true;
    }
    // Members of a source the owner named: only that source can say, and only about identities of
    // its own sign-in kind ('plex', or 'jellyfin:<server id>' for Jellyfin), so one source's outage
    // never keeps someone in whom every rule that applies to them has refused.
    for (const source of this.memberSources())
      for (const identity of identities) {
        const kind = source.memberIdentity;
        if (kind && identity.provider !== kind && !identity.provider.startsWith(kind + ':')) continue;
        const member = JSON.stringify([source.id, identity.provider, identity.subject]);
        try {
          if ((await source.members({ ...identity, userId: account.id })) === true)
            return { allowed: true, via: 'source', member };
        } catch (error) {
          if (error?.noServerAccess || error?.revoked) continue;
          this.logger.warn('Access', `Source ${source.id} gave no membership answer: ${error?.message || error}`);
          // A different rule's outage cannot override a denial from the one that vouched for them.
          if (!held || held.member === member) unanswered = true;
        }
      }
    return { allowed: unanswered ? undefined : false };
  }
  async answer(account, identities, context) {
    return (await this.answerWithRule(account, identities, context)).allowed;
  }
  fresh(id, context) {
    const account = this.registry.canonical(id);
    if (!account || !this.settings) return false;
    if (this.guestRoom(context)) {
      if (this.viaGuest(account.id, context)) return true;
      if (this.registry.isGuest?.(account.id)) return false;
    }
    const key = this.admissionKey(account.id, context);
    const identities = this.verified(account.id);
    const proof = this.proof(account, identities, context);
    const held = this.current(key, proof, identities);
    if (!held) return false;
    if (held.recheck <= Date.now()) void this.check(account, identities, context, key, proof, held);
    return true;
  }
  /** The rules and sign-in methods the entry page may show; never a password or a source's details. */
  public() {
    const jellyfinSources = this.settings?.publicWeb ? this.memberSignIns('jellyfin') : [];
    return this.settings
      ? {
          discord: !!this.settings.discord,
          plex: !!this.settings.plex,
          password: !!this.settings.password,
          accounts: !!this.settings.accounts,
          ...(jellyfinSources.length && {
            jellyfin: jellyfinSources.map(source => ({ id: source.id, name: source.label || source.id })),
          }),
          publicWeb: this.settings.publicWeb,
        }
      : undefined;
  }
  sweep(online = []) {
    const now = Date.now();
    for (const [key, held] of this.confirmed) if (held.expires <= now) this.confirmed.delete(key);
    // Idle cookies need no traffic. A quiet connected browser still gets checked.
    for (const id of online) {
      const held = this.confirmed.get(id);
      if (held?.recheck <= now && !this.inflight.has(id) && ['source', 'discord', 'owner'].includes(held.via))
        this.fresh(id);
    }
  }
}

module.exports = { Admission };
