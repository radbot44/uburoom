'use strict';
const { hash } = require('../core');

// Only an existing, long-lived browser login can resume its own confirmation.
// The login store already binds sessions to this installation and access policy.
// Include the eligible guilds and source configurations in case they changed in place.
function browserMemberships(config, store, vault) {
  const sources = (config.sources || []).filter(source => config.accessPolicy.sourceMembers?.includes(source.id));
  const scope = hash(JSON.stringify([config.accessPolicy, config.discordExcludedGuildIds, sources]));
  const eligible = login => login.expires === null && !login.guestRoom && !login.serverPassword && !login.activity;
  return {
    *read() {
      for (const [id, login] of store.logins) {
        if (!eligible(login) || login.membership?.encrypted !== 1) continue;
        let saved;
        try {
          saved = vault.open(login.membership);
        } catch {
          // An unreadable optional confirmation requires a fresh membership check.
          continue;
        }
        if (saved?.id === id && saved.userId === login.userId && saved.scope === scope) yield [login, saved];
      }
    },
    // Save only after a positive check or invalidation, never on a clock tick or a retry.
    update(userId, held = undefined, at = undefined) {
      if (userId?.startsWith('activity:')) return;
      let changed = false;
      for (const [id, login] of store.logins) {
        if (userId !== undefined && login.userId !== userId) continue;
        if (held && ['discord', 'source'].includes(held.via) && eligible(login) && held.logins.has(login)) {
          const { proof, via, member } = held;
          login.membership = vault.seal({ id, userId, scope, proof, via, member, at });
        } else if (login.membership) delete login.membership;
        else continue;
        changed = true;
      }
      if (changed) store.save();
    },
  };
}

module.exports = { browserMemberships };
