'use strict';
// @ts-check
/**
 * The first-run wizard's draft: what each step chose, validated by the server as it is chosen, and
 * the config it adds up to (docs/first-run-setup.md, "Wizard steps"). One draft per setup server,
 * whoever holds the current setup session; nothing is written until Finish.
 *
 * Secrets (the Plex sign-in, source tokens and keys, Discord credentials, the server password and
 * the account's password hash) stay here and in the written file; `view()` and every step's answer
 * leave them out.
 */
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validateSources, sourceType } = require('../sources');
const flowsCore = require('../source-flows');
const { normalizeUsername, hashPassword, PROVIDER: LOCAL } = require('../identity/accounts');
const discord = require('./discord');
const { probeTailscale, enableTailscaleFunnel } = require('./tailscale');
const {
  LOOPBACK,
  LOOPBACK_PROXIES,
  PUBLISHED_PROXIES,
  networkOptions,
  resolveNetwork,
} = require('../network-settings');

const OWNER = 'setup';
const DEFAULT_PORT = 5756;
const fail = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });

/**
 * @param {{configFile: string, setupHost: string, setupPort: () => number, published: boolean, plexTv: any, plexFetch?: typeof fetch,
 *   jellyfinFetch?: typeof fetch, youtubeFetch?: typeof fetch, youtubeRunner?: any, tailscaleRunner?: import('./tailscale').TailscaleRunner,
 *   jellyfinDiscover?: () => Promise<any[]>, discordFetch?: typeof fetch,
 *   platform?: string, origin: () => string}} services - `origin` is where the setup page is open now
 */
function createWizard({
  configFile,
  setupHost,
  setupPort,
  published,
  plexTv,
  plexFetch = fetch,
  jellyfinFetch = fetch,
  youtubeFetch = fetch,
  youtubeRunner,
  tailscaleRunner,
  jellyfinDiscover,
  discordFetch = fetch,
  platform = process.platform,
  origin,
}) {
  const base = path.dirname(configFile);
  const tools = { plexFetch, jellyfinFetch, youtubeFetch, ...(youtubeRunner ? { youtubeRunner } : {}) };
  const context = { base, platform, dataDirectory: path.resolve(base, 'data') };
  // Setup bound beyond loopback (a container, a NAS) is reached from elsewhere; so is uburoom after it.
  const wide = !LOOPBACK.has(setupHost);

  /** @type {{account?: any, plexAttempt?: any, sources: any[], access?: any, discord?: any, network?: any, networkRoutes: Record<string, any>}} */
  const draft = { sources: [], networkRoutes: {} };

  const flows = flowsCore.createSourceFlows({
    stepServices: {
      ...tools,
      base,
      plexTv,
      platform,
      ...(jellyfinDiscover ? { discover: jellyfinDiscover } : {}),
      get publicUrl() {
        return origin();
      },
      get signInReturn() {
        return origin() + '/setup/signed-in';
      },
      // A Plex source is added with the Plex sign-in of step 2, when the account is one.
      signedIn: kind => (draft.account?.provider === kind ? draft.account.identity : undefined),
    },
  });

  // ----- Step 2: your account -----

  const accountView = () =>
    draft.account ? { provider: draft.account.provider, name: draft.account.name } : undefined;
  const account = {
    /** Starts a plex.tv PIN sign-in; the page opens the returned address. */
    async plexStart() {
      draft.plexAttempt = { ...(await plexTv.start(origin() + '/setup/signed-in')), expires: Date.now() + 600000 };
      return { url: draft.plexAttempt.url };
    },
    /** The Plex account once the PIN is approved (`waiting` until then). */
    async plexPoll() {
      const attempt = draft.plexAttempt;
      if (!attempt || attempt.expires <= Date.now()) throw fail('Start the Plex sign-in again', 410);
      let identity;
      try {
        identity = await plexTv.identify(attempt);
      } catch (error) {
        if (/not completed/.test(String(error.message)) || error.revoked) return { waiting: true };
        throw fail('Plex sign-in failed; start again', 502);
      }
      if (draft.plexAttempt !== attempt) throw fail('Start the Plex sign-in again', 410);
      draft.plexAttempt = undefined;
      draft.account = { provider: 'plex', subject: identity.subject, name: identity.name, identity };
      return { account: accountView() };
    },
    /** A local account: its password is hashed now and kept only as the hash. */
    async create(data) {
      let username;
      try {
        username = normalizeUsername(data.username);
      } catch (error) {
        throw fail(error.message);
      }
      let hashed;
      try {
        hashed = await hashPassword(data.password);
      } catch (error) {
        throw fail(error.message, error.code === 'ACCOUNT_BUSY' ? 429 : 400);
      }
      draft.plexAttempt = undefined;
      draft.account = { provider: LOCAL, subject: randomUUID(), username, name: username, hashed };
      return { account: accountView() };
    },
    clear() {
      draft.plexAttempt = undefined;
      draft.account = undefined;
      return {};
    },
  };

  // ----- Step 3: media sources -----

  /** The draft's sources, normalized, or the reason they are not valid together. */
  function normalized(list = draft.sources) {
    try {
      return validateSources(list, context);
    } catch (error) {
      throw fail('Not added: ' + String(error.message).slice(0, 300));
    }
  }
  const sourcesView = () => normalized().map(flowsCore.describe);
  function index(id) {
    const at = draft.sources.findIndex(entry => entry.id === id);
    if (at < 0) throw fail('That source is no longer in the list', 404);
    return at;
  }
  const sources = {
    list: () => ({ sources: sourcesView(), types: flowsCore.addableTypes() }),
    open: type => flows.open(OWNER, type),
    step: data => flows.step(OWNER, data),
    add(data) {
      const entry = flows.entry(OWNER, data, normalized());
      normalized([...draft.sources, entry]);
      draft.sources.push(entry);
      flows.close(data.flow);
      return sources.list();
    },
    async update(data) {
      const at = index(data.id);
      const current = normalized()[at];
      const { name, libraries } = flowsCore.updateRequest(current, data);
      let next = { ...draft.sources[at] };
      if (name !== undefined) {
        if (name) next.name = name;
        else delete next.name;
      }
      if (libraries !== undefined) next.libraries = libraries;
      // A type's own settings (folders: what its library holds), applied by its module.
      if (data.settings !== undefined) {
        const update = sourceType(current.type).setup.update;
        if (!update) throw fail('This source has no other settings to change');
        const transform = await update(data.settings, {
          ...tools,
          base,
          platform,
          current,
          existing: normalized().filter((source, i) => source.type === current.type && i !== at),
        });
        next = transform(next);
      }
      const list = draft.sources.map((entry, i) => (i === at ? next : entry));
      normalized(list);
      draft.sources = list;
      return sources.list();
    },
    remove(data) {
      const at = index(data.id);
      draft.sources.splice(at, 1);
      if (draft.access) draft.access.sourceMembers = draft.access.sourceMembers.filter(id => id !== data.id);
      return sources.list();
    },
    reorder(data) {
      const ids = Array.isArray(data.ids) ? data.ids : null;
      const byId = new Map(draft.sources.map(entry => [entry.id, entry]));
      if (
        !ids ||
        ids.length !== draft.sources.length ||
        new Set(ids).size !== ids.length ||
        ids.some(id => typeof id !== 'string' || !byId.has(id))
      )
        throw fail('Provide the full list of source ids to reorder');
      draft.sources = ids.map(id => byId.get(id));
      return sources.list();
    },
    details: id => flowsCore.details(normalized()[index(id)], tools),
  };

  // ----- Step 4: who can get in -----

  /** The sources whose members can be let in, and whether each is how the operator gets in. */
  function memberSources() {
    return normalized()
      .filter(entry => sourceType(entry.type).memberIdentity)
      .map(entry => ({
        id: entry.id,
        name: entry.name || entry.id,
        type: entry.type,
        identity: sourceType(entry.type).memberIdentity,
      }));
  }
  /** The rules that are how the operator's own account gets in (one of them must stay on). */
  function operatorWays() {
    const provider = draft.account?.provider;
    if (!provider) return { accounts: false, sources: [] };
    return {
      accounts: provider === LOCAL,
      sources: memberSources()
        .filter(source => source.identity === provider)
        .map(source => source.id),
    };
  }
  const defaults = () => ({
    sourceMembers: memberSources().map(source => source.id),
    password: false,
    accounts: true,
    guests: true,
    directSharing: true,
    discord: false,
    excludedGuildIds: [],
  });
  const rules = () => {
    const chosen = draft.access || defaults();
    const ids = new Set(memberSources().map(source => source.id));
    return { ...chosen, sourceMembers: chosen.sourceMembers.filter(id => ids.has(id)) };
  };
  /** Where uburoom will be opened, as chosen in step 5 (or the default until then). */
  const publicUrl = () => draft.network?.publicUrl || optionsAt(setupPort()).computer;
  const accessView = () => {
    const { password: _password, ...chosen } = rules();
    return {
      ...chosen,
      password: !!draft.access?.password,
      sources: memberSources().map(({ id, name, type }) => ({ id, name, type })),
      operator: operatorWays(),
      discordSetup: draft.discord ? discord.summary(draft.discord, publicUrl()) : undefined,
      redirectUrl: publicUrl() + '/auth/callback',
    };
  };
  const access = {
    view: accessView,
    /** Checks the Discord application and finds the servers its bot has joined. */
    async discord(data) {
      draft.discord = await discord.verify(data, { fetch: discordFetch });
      return { discordSetup: discord.summary(draft.discord, publicUrl()) };
    },
    set(data) {
      if (data.directSharing !== undefined && typeof data.directSharing !== 'boolean')
        throw fail('Choose whether to allow direct file sharing');
      const ids = new Set(memberSources().map(source => source.id));
      if (!Array.isArray(data.sourceMembers) || data.sourceMembers.some(id => typeof id !== 'string' || !ids.has(id)))
        throw fail('Choose sources from the list');
      const chosen = {
        sourceMembers: [...new Set(data.sourceMembers)],
        password: undefined,
        accounts: data.accounts === true,
        guests: data.guests === true,
        directSharing: data.directSharing ?? rules().directSharing,
        discord: data.discord === true,
        excludedGuildIds: [],
      };
      if (data.password !== null && data.password !== undefined) {
        if (typeof data.password !== 'string' || [...data.password].length < 8 || data.password.length > 1024)
          throw fail('Use a server password of at least 8 characters');
        chosen.password = data.password;
      } else if (data.keepPassword === true) {
        if (!draft.access?.password) throw fail('Enter a server password of at least 8 characters');
        chosen.password = draft.access.password;
      }
      if (chosen.discord) {
        if (!draft.discord) throw fail('Paste the Discord application’s details first');
        const ids = new Set([
          ...draft.discord.servers.map(server => server.id),
          ...(draft.access?.excludedGuildIds || []),
        ]);
        const excluded = data.excludedGuildIds ?? [];
        if (!Array.isArray(excluded) || excluded.some(id => !ids.has(id)))
          throw fail('Choose Discord servers from the list');
        chosen.excludedGuildIds = [...new Set(excluded)];
        discord.settings(draft.discord, chosen.excludedGuildIds);
      }
      if (!chosen.sourceMembers.length && !chosen.password && !chosen.accounts && !chosen.discord)
        throw fail('Turn on at least one way in besides room invites');
      const ways = operatorWays();
      if (ways.accounts && !chosen.accounts) throw fail('Keep local accounts on: your own account signs in that way');
      if (!ways.accounts && !ways.sources.some(id => chosen.sourceMembers.includes(id)))
        throw fail(
          ways.sources.length
            ? 'Keep at least one of your own Plex sources on: your account gets in as its member'
            : 'Your Plex account gets in only as a member of a Plex source: add one in Media sources, or use a local account',
        );
      draft.access = chosen;
      return accessView();
    },
  };

  // ----- Step 5: where people watch -----

  const optionsAt = port => networkOptions({ origin: origin(), port, published, wide });
  const parsePort = raw => {
    const port = typeof raw === 'string' && /^\d{1,5}$/.test(raw.trim()) ? Number(raw) : raw;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('Use a port from 1 to 65535');
    if (published && port !== setupPort()) throw fail('Keep the container port used by the Docker port mapping');
    return port;
  };
  const network = {
    view() {
      const port = draft.network?.port ?? setupPort();
      const options = optionsAt(port);
      const defaultProxies = published ? PUBLISHED_PROXIES : LOOPBACK_PROXIES;
      return {
        where: draft.network?.where || (options.home ? 'home' : 'computer'),
        port,
        published,
        route: draft.network?.route || 'tailscale',
        publicUrl: draft.network?.where === 'internet' ? draft.network.publicUrl : '',
        trustedProxies: draft.network?.trustedProxies?.length ? draft.network.trustedProxies : defaultProxies,
        allowLan: draft.network?.allowLan ?? true,
        routes: draft.networkRoutes,
        ...options,
      };
    },
    tailscale() {
      return probeTailscale(tailscaleRunner ? { runner: tailscaleRunner } : undefined);
    },
    enableTailscaleFunnel(data) {
      const port = parsePort(data?.port ?? draft.network?.port ?? setupPort());
      return enableTailscaleFunnel(port, tailscaleRunner ? { runner: tailscaleRunner } : undefined);
    },
    set(data) {
      const port = parsePort(data.port);
      draft.network = resolveNetwork(data, {
        port,
        options: optionsAt(port),
        published,
        bindHost: wide ? setupHost : undefined,
        loopbackHost: setupHost,
      });
      const { route, publicUrl, allowLan, trustedProxies } = draft.network;
      if (route)
        draft.networkRoutes[route] = route === 'https' ? { publicUrl, allowLan } : { publicUrl, trustedProxies };
      return network.view();
    },
  };

  // ----- The whole draft -----

  /** Which step still needs an answer, for a page opened part way through. */
  function view() {
    return {
      account: accountView(),
      sources: sourcesView(),
      access: draft.access ? accessView() : undefined,
      network: draft.network ? network.view() : undefined,
    };
  }

  /** Everything the config is written from, checked as a whole. */
  function complete() {
    if (!draft.account) throw fail('Choose your account first (step 2)');
    const list = normalized();
    if (!list.length) throw fail('Add at least one media source (step 3)');
    if (!draft.access) throw fail('Choose who can get in (step 4)');
    // Checked again: sources may have changed since.
    access.set({ ...rules(), password: draft.access.password ?? null });
    if (!draft.network) throw fail('Choose where people watch (step 5)');
    const discordSettings = draft.access.discord
      ? discord.settings(draft.discord, draft.access.excludedGuildIds)
      : undefined;
    // A copy: a step still waiting on a provider may yet answer into the draft.
    return { draft: structuredClone(draft), list, rules: rules(), discordSettings };
  }

  return {
    view,
    account,
    sources,
    access,
    network,
    complete,
    setupPort,
    close: flows.closeAll,
    sweep: flows.sweep,
  };
}

module.exports = { createWizard, DEFAULT_PORT };
