'use strict';
const { randomBytes, randomUUID } = require('node:crypto');
const { isAllowedBrowserOrigin } = require('../../origins');

const ACTIVITY_LEASE_MS = 3600000;
const bearerToken = req => /^Bearer\s+([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1];

/**
 * Whether a login is still the one this actor was read from. A guest pass is good for one room,
 * so a login that now holds another room's pass (or none) is not.
 * @param {any} login @param {any} actor
 */
const sameLogin = (login, actor) =>
  !!login && login.userId === actor.userId && (login.guestRoom || undefined) === (actor.guestRoomId || undefined);

/** Browser and bearer identities of the watch API: who a request is and whether the server admits them. */
function watchIdentity({ config, hub, user, webActor, entryPolicy, validIdentity }) {
  const identities = new Map(),
    activityRenewals = new WeakMap();
  const activityOrigin = /^\d{17,20}$/.test(config.clientId || '')
    ? `https://${config.clientId}.discordsays.com`
    : undefined;
  const allowedOrigin = req =>
    isAllowedBrowserOrigin(config, req.headers.origin, req) ||
    (activityOrigin && req.headers.origin === activityOrigin);
  if (config.demo && (!['localhost', '127.0.0.1'].includes(new URL(config.publicUrl).hostname) || config.botToken))
    throw new Error('Demo identities are restricted to an isolated localhost server without a bot token');
  function issue(login, customLifetime) {
    const token = randomBytes(32).toString('hex');
    const lifetime =
      customLifetime ||
      (config.demo && Number.isSafeInteger(config.demoIdentityMs) && config.demoIdentityMs >= 10000
        ? config.demoIdentityMs
        : ACTIVITY_LEASE_MS);
    login.maxExpires = Date.now() + lifetime;
    login.expires = login.maxExpires;
    login.viewerId = randomUUID();
    identities.set(token, login);
    return { token, expiresAt: login.expires };
  }
  async function rawLogin(req) {
    const auth = req.headers.authorization || '';
    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    const token = bearerToken(req);
    const identity = bearer ? token && identities.get(token) : await user(req);
    if (!identity || !validIdentity(identity) || (identity.expires != null && identity.expires <= Date.now())) return;
    const location = identity.activityLocation;
    if (
      location &&
      hub.access.raw()?.activityLocation?.(location.subject, location.guildId, location.channelId) === false
    )
      return;
    if (token && identity.expires != null && identity.maxExpires != null && !identity.native)
      identity.expires = Math.min(identity.maxExpires, Math.max(identity.expires, Date.now() + ACTIVITY_LEASE_MS));
    return identity;
  }
  async function login(req) {
    const identity = await rawLogin(req);
    if (!identity) return;
    if (!config.accessPolicy?.publicWeb && config.accessPolicy && !identity.activity) return;
    const admitted = entryPolicy
      ? await entryPolicy.admit(identity.userId, identity, { fromLogin: true })
      : await hub.admit(identity.userId, identity);
    if (!admitted) return;
    const current = await rawLogin(req);
    return current?.userId === identity.userId && current?.accountRevision === identity.accountRevision
      ? current
      : undefined;
  }
  // Renewal is not another SDK handshake. Only the same, unexpired, still-admitted
  // Activity identity may extend its lease after a fresh server-side Discord proof.
  // Keep the bearer and record stable so media grants, pending browser handoffs and
  // the connected control socket do not race a token replacement mid-movie.
  async function renewActivity(req, verify) {
    const refused = { status: 401, error: 'Activity sign-in expired; reopen the Activity', stage: 'activity-session' };
    if (!activityOrigin || req.headers.origin !== activityOrigin)
      return { status: 403, error: 'Activity authentication unavailable', stage: 'activity-session' };
    const token = bearerToken(req),
      record = token && identities.get(token);
    const current = () =>
      !!record && identities.get(token) === record && validIdentity(record) && record.expires > Date.now();
    if (!current() || !record.activity || !record.activityLocation?.instanceId || record.native) return refused;
    if (activityRenewals.has(record)) return activityRenewals.get(record);
    const renewal = (async () => {
      if (config.accessPolicy?.discord === false) return refused;
      if ((await login(req)) !== record || !current()) return refused;
      const result = await verify(record);
      if (!current()) return refused;
      if (result.status !== 200) {
        // Negative provider answers revoke; an outage does not. The existing
        // lease remains unchanged on unavailable responses, never extended.
        if (result.status === 401 || result.status === 403) identities.delete(token);
        return result;
      }
      if ((await login(req)) !== record || !current() || config.accessPolicy?.discord === false) return refused;
      const { subject, guildId, channelId } = record.activityLocation;
      const location = hub.access.raw()?.activityLocation?.(subject, guildId, channelId);
      if (location === false) {
        identities.delete(token);
        return { status: 403, error: 'Join the original Activity voice channel again', stage: 'activity-voice' };
      }
      if (location !== true)
        return { status: 503, error: 'Discord voice membership unavailable; retry shortly', stage: 'activity-voice' };
      record.expires = record.maxExpires = Date.now() + ACTIVITY_LEASE_MS;
      return { status: 200, token, expiresAt: record.expires };
    })().finally(() => activityRenewals.delete(record));
    activityRenewals.set(record, renewal);
    return renewal;
  }
  async function authorized(req, write = false) {
    const identity = typeof req.cachedLogin === 'function' ? await req.cachedLogin() : await login(req);
    if (
      !identity ||
      (req.controlSocket && req.controlSocket.readyState !== 1) ||
      (write && (!allowedOrigin(req) || (!req.headers.authorization && req.headers['x-csrf-token'] !== identity.csrf)))
    )
      return;
    return { identity, actor: webActor(identity) };
  }
  return { identities, issue, rawLogin, login, authorized, allowedOrigin, activityOrigin, renewActivity };
}
module.exports = { watchIdentity, sameLogin };
