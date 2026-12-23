'use strict';
const { senderName } = require('../../../shared/engine.mjs');

// Discord SDK authorization proves the subject once. The server's viewing
// credential has its own short lease, renewed with the original Discord proof
// and a fresh check of the exact Activity instance and voice channel.
function activitySessions({ config, hub, identity, oauthFetch, discordIdentity, webActor }) {
  const proofs = new WeakMap();
  const unavailable = stage => ({ status: 503, error: 'Discord could not verify the Activity; retry shortly', stage });
  const denied = (stage, status = 403) => ({
    status,
    error:
      status === 401
        ? 'Discord sign-in expired; reopen the Activity'
        : 'Join the original Activity in an eligible Discord voice channel',
    stage,
  });
  async function readDiscord(url, options, stage, rejectionStatus) {
    let response;
    const signal = AbortSignal.timeout(5000);
    try {
      response = await oauthFetch(url, { ...options, redirect: 'error', signal });
    } catch (error) {
      // resilientFetch converts 429/5xx responses into errors with retryAfterMs.
      // A circuit-open 503 is local, so don't mislabel it as a Discord response.
      const providerStatus =
        Number.isInteger(error?.status) && Number.isFinite(error?.retryAfterMs) ? error.status : undefined;
      return {
        ...unavailable(stage),
        providerStatus,
        failure: providerStatus
          ? 'http'
          : signal.aborted || error?.name === 'TimeoutError'
            ? 'timeout'
            : error?.name === 'AbortError'
              ? 'abort'
              : error?.status
                ? 'other'
                : 'network',
      };
    }
    if (!response.ok) {
      const result =
        [401, 403].includes(response.status) && rejectionStatus
          ? denied(stage, rejectionStatus)
          : response.status === 400 && stage === 'activity-oauth'
            ? { status: 400, error: 'Discord rejected the login', stage }
            : response.status === 404 && stage === 'activity-instance'
              ? denied(stage)
              : unavailable(stage);
      return { ...result, providerStatus: response.status, failure: 'http' };
    }
    try {
      return { status: 200, value: await response.json() };
    } catch {
      return { ...unavailable(stage), failure: 'decode' };
    }
  }
  function profile(accessToken) {
    return readDiscord(
      'https://discord.com/api/users/@me',
      { headers: { Authorization: 'Bearer ' + accessToken } },
      'activity-profile',
      401,
    );
  }
  async function location(subject, instanceId, previous) {
    if (config.accessPolicy?.discord === false) return denied('activity-voice');
    const response = await readDiscord(
      `https://discord.com/api/v10/applications/${config.clientId}/activity-instances/${instanceId}`,
      { headers: { Authorization: 'Bot ' + config.botToken } },
      'activity-instance',
    );
    if (response.status !== 200) return response;
    const details = response.value,
      place = details?.location;
    if (
      typeof details?.application_id !== 'string' ||
      typeof details?.instance_id !== 'string' ||
      !Array.isArray(details?.users) ||
      typeof place?.kind !== 'string' ||
      typeof place?.channel_id !== 'string'
    )
      return unavailable('activity-instance');
    if (place.kind === 'gc' && typeof place.guild_id !== 'string') return unavailable('activity-instance');
    if (
      details.application_id !== config.clientId ||
      details.instance_id !== instanceId ||
      !details.users.includes(subject) ||
      place.kind !== 'gc' ||
      !place.guild_id ||
      !place.channel_id ||
      (previous && (previous.guildId !== place.guild_id || previous.channelId !== place.channel_id))
    )
      return denied('activity-instance');
    let member;
    try {
      member = await hub.access.raw()?.activityVoice?.(subject, place.guild_id, place.channel_id);
    } catch {
      return unavailable('activity-voice');
    }
    if (member === undefined) return unavailable('activity-voice');
    if (member !== true || config.accessPolicy?.discord === false) return denied('activity-voice');
    return {
      status: 200,
      location: { subject, instanceId, guildId: place.guild_id, channelId: place.channel_id },
    };
  }
  async function begin(req, body) {
    if (!identity.activityOrigin || req.headers.origin !== identity.activityOrigin || !config.clientSecret)
      return { status: 403, error: 'Activity authentication unavailable', stage: 'activity-session' };
    const data = await body(req);
    if (typeof data?.code !== 'string' || !data.code || data.code.length > 512)
      return { status: 400, error: 'Invalid login code', stage: 'activity-session' };
    if (typeof data.instanceId !== 'string' || !/^[\w-]{1,200}$/.test(data.instanceId))
      return { status: 403, error: 'Discord Activity instance unavailable', stage: 'activity-instance' };
    const exchanged = await readDiscord(
      'https://discord.com/api/oauth2/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: 'authorization_code',
          code: data.code,
        }),
      },
      'activity-oauth',
      401,
    );
    if (exchanged.status !== 200) return exchanged;
    const accessToken = exchanged.value?.access_token;
    if (typeof accessToken !== 'string' || !accessToken) return unavailable('activity-oauth');
    const verified = await profile(accessToken);
    if (verified.status !== 200) return verified;
    const discord = verified.value;
    if (typeof discord?.id !== 'string' || !discord.id) return unavailable('activity-profile');
    const checked = await location(discord.id, data.instanceId);
    if (checked.status !== 200) return checked;
    const login = discordIdentity({
      userId: discord.id,
      name: senderName(discord.global_name || discord.username),
      activity: true,
      activityLocation: checked.location,
    });
    // This access token is already used by the SDK. Retain only an in-memory
    // server copy, scoped to the lease record; never persist a refresh token.
    proofs.set(login, accessToken);
    return {
      status: 200,
      ...identity.issue(login),
      accessToken,
      name: login.name,
      owner: hub.isOwner(webActor(login)),
    };
  }
  async function renew(req) {
    return identity.renewActivity(req, async login => {
      const accessToken = proofs.get(login);
      if (!accessToken) return denied('activity-session', 401);
      const verified = await profile(accessToken);
      if (verified.status !== 200) return verified;
      const previous = login.activityLocation;
      if (typeof verified.value?.id !== 'string' || !verified.value.id) return unavailable('activity-profile');
      if (verified.value.id !== previous.subject) return denied('activity-profile', 401);
      return location(previous.subject, previous.instanceId, previous);
    });
  }
  return { begin, renew };
}

module.exports = { activitySessions };
