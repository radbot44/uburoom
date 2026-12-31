'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { hash } = require('./core');
const { loginStore } = require('./storage');
const { MediaPipeline } = require('./media-pipeline');
const { MediaProviders } = require('./media-providers');
const { createSources } = require('./sources');
const { createRooms } = require('./watch');
const { RoomUploads, roomUploadServer } = require('./room-uploads');
const { LocalArt } = require('./local-art');
const { watchHttp } = require('./watch-http');
const { watchSockets } = require('./watch-socket');
const { Accounts, credentialVault } = require('./accounts');
const { accountHttp } = require('./account-http');
const { operatorHttp } = require('./operator-http');
const { createConfigEditor } = require('./config-editor');
const { resilientFetch } = require('./resilience');
const { Admission } = require('./admission');
const { browserMemberships } = require('./admission/browsers');
const { PlexTv, createDiscordSignIn } = require('./identity');
const { DiagnosticLog } = require('./diagnostic-log');
const { silentLogger } = require('./logger');
const { createAccess } = require('./access');
const { createGuests } = require('./guests');
const { createHubPorts } = require('./hub-ports');
const { createSessions } = require('./http/sessions');
const { createStaticFiles } = require('./http/static');
const { createHttpServer, trackUnusedConnections } = require('./http/server');
const { createLocalAccounts } = require('./identity/accounts');
const { localAccountRoutes } = require('./http/local-accounts');
const { sourceSettings } = require('./source-settings');
const { setupHandoff } = require('./http/setup-handoff');
const { createLanHandoff } = require('./http/lan-handoff');
const { createBootId } = require('./http/health');
const { createDownloads } = require('./downloads');
const { ConnectionCapacity } = require('./connection-capacity');
const { isServerOperator } = require('./operator-policy');
const { isAllowedBrowserOrigin, requestHostOrigin } = require('./origins');
const { clientAddress } = require('./client-address');
const { YtDlpManager } = require('./ytdlp-manager');

const DEMO_MEDIA = path.join(__dirname, '../assets/demo/sync-test.mp4');

/** Opens the account database and its credential vault, refusing to start from a state that could lose accounts. */
const DEFAULT_POLICY = Symbol('defaultAccessPolicy');

function openAccounts(config) {
  if (config.accountFile && !config.credentialKeyFile)
    throw new Error('Configure a private uburoom credential key file outside the project');
  if (
    config.accountFile &&
    !fs.existsSync(config.accountFile) &&
    fs.existsSync(path.join(path.dirname(config.accountFile), 'logins.json'))
  )
    throw new Error(
      'Legacy private state found without a baseline database; review a backup and manual transfer or reset before starting',
    );
  if (config.accountFile && fs.existsSync(config.accountFile) && !fs.existsSync(config.credentialKeyFile))
    throw new Error('The uburoom credential key is missing; restore the original key before starting');
  const vault = credentialVault(config.credentialKeyFile);
  const registry = new Accounts(config.accountFile, vault);
  // Persist policy identity without leaving an offline verifier of the shared password in SQLite.
  // Password grants are process-local and reset on restart.
  // The entry rules hold no secret; the server password's own revision ends its sessions (server/admission/).
  const policy =
    config.accessPolicy && !config.accessPolicy[DEFAULT_POLICY] ? [hash(JSON.stringify(config.accessPolicy))] : [];
  const identity = [config.publicUrl, config.ownerId, config.clientId, ...policy];
  try {
    return { registry, accounts: loginStore(JSON.stringify(identity), vault, registry) };
  } catch (error) {
    // The database is open but unusable (for example, a mismatched key): release it.
    Promise.resolve(registry.persistence.abort()).catch(() => {});
    throw error;
  }
}

const { createRoutes } = require('./http/routes');

/** The synchronization test video, when the installation includes it. */
const demoMedia = () =>
  fs.existsSync(DEMO_MEDIA)
    ? {
        kind: 'demo',
        title: 'uburoom synchronization test',
        duration: 60,
        format: 'file',
        quality: 'direct',
        file: DEMO_MEDIA,
      }
    : undefined;

/**
 * The composition root: builds every service, hands each the services it depends on, and starts none of them.
 * `config` is the validated configuration; the logger and TLS material arrive as options, never on `config`.
 * Services that need one another before either exists are given a function that finds it when called.
 */
function createApp(config, options = {}) {
  const {
    authorizeUrl = 'https://discord.com/oauth2/authorize',
    plexFetch = fetch,
    jellyfinFetch = fetch,
    youtubeFetch = fetch,
    youtubeRunner,
    // Tests and fixtures answer "who runs Jellyfin?" themselves rather than broadcasting on the network.
    jellyfinDiscover,
    plexDemo,
  } = options;
  if (!config.accessPolicy) {
    const sourceMembers = (config.sources || []).filter(s => s.type === 'plex' && s.id).map(s => s.id);
    config.accessPolicy = {
      discordServer: true,
      sourceMembers,
      password: false,
      accounts: false,
      publicWeb: true,
      discord: true,
      plex: sourceMembers.length > 0,
      jellyfin: false,
    };
    Object.defineProperty(config.accessPolicy, DEFAULT_POLICY, { value: true });
  }
  const logger = options.logger || silentLogger;
  const oauthFetch = resilientFetch(options.oauthFetch || fetch, { timeoutMs: 10000 });
  const tls = options.tls || { cert: config.cert, key: config.key };
  let registry;
  try {
    // Storage and providers.
    const opened = openAccounts(config);
    const { accounts } = opened;
    registry = opened.registry;
    const pipeline = new MediaPipeline(config, { logger });
    // Plex sign-in proves who someone is through plex.tv; Plex sources reach plex.tv through it too.
    const plexIdentity = new PlexTv(plexFetch);
    if (config.demo) plexIdentity.demo = plexDemo;
    // Every configured source, through its type's module; no source is named here.
    let hub, watch, watchRoutes, accountRoutes, sockets, downloads;
    // Room sockets and downloads share server.max_connections.
    const capacity = new ConnectionCapacity(config.maxConnections ?? 256);
    const isMediaPlaying = (serverId, mediaId, roomId) => {
      if (!watch?.rooms) return false;
      for (const room of watch.rooms.values()) {
        if (roomId && room.roomId !== roomId) continue;
        if (room.media?.id === mediaId && room.media?.roomServerId === serverId) return true;
        if (room.preload?.media?.id === mediaId && room.preload?.media?.roomServerId === serverId) return true;
        for (const viewer of [...room.viewers.values(), ...(room.disconnectedViewers?.values() || [])]) {
          if (viewer.media?.id === mediaId && viewer.media?.provider?.principal === serverId) return true;
        }
      }
      return false;
    };
    const isMediaQueued = (serverId, mediaId) => {
      const queue = watch?.roomState?.queue;
      if (!queue) return false;
      for (const room of watch.rooms.values()) {
        if (
          [queue.current(room.roomId), ...queue.pending(room.roomId), ...queue.planned(room.roomId)].some(
            item => item?.serverId === serverId && item.mediaId === mediaId,
          )
        )
          return true;
      }
      return false;
    };
    // Deleting a file first lets every room go of it; the rooms are built after the sources.
    const withdrawMedia = (identities, withdrawal) =>
      watch ? watch.withdrawMedia(identities, withdrawal) : Promise.resolve(true);
    const ytdlp =
      options.ytdlpManager ||
      new YtDlpManager({
        dataDirectory: config.dataDirectory || (config.accountFile ? path.dirname(config.accountFile) : undefined),
        overridePath: config.ytDlpPath,
        logger,
      });
    const sources = createSources(config.sources || [], {
      ...{
        config,
        registry,
        pipeline,
        logger,
        plexFetch,
        jellyfinFetch,
        youtubeFetch,
        youtubeRunner,
        ytdlpManager: ytdlp,
        webFetchRuntime: options.webFetchRuntime,
        plexTv: plexIdentity,
        isPlaying: isMediaPlaying,
        isQueued: isMediaQueued,
        withdrawMedia,
        uploadsNow: options.uploadsNow,
      },
    });
    const plexAuth = sources.signIn.plex;
    const providers = new MediaProviders(sources.providers, pipeline);
    // Local accounts: operator-made username/password identities (provider 'local').
    const localAccounts = createLocalAccounts({ registry });
    // Who may enter. The rooms and routes are built last, so earlier services find them when called.
    const rooms = () => watch;
    const guests = createGuests({
      config,
      logger,
      registry,
      accounts,
      logins: accounts.logins,
      rooms,
      endedHash: hashValue => watchRoutes.logout(hashValue),
      endedFor: ids => watchRoutes.invalidate(ids),
    });
    const entryPolicy = new Admission(config, registry, providers, () => access.raw(), {
      logger,
      guests,
      accounts: localAccounts,
      browsers: config.accountFile ? browserMemberships(config, accounts, registry.vault) : undefined,
    });
    const access = createAccess({ registry, config, plexAuth, entryPolicy });
    const sessions = createSessions({
      config,
      logger,
      registry,
      accounts,
      access,
      oauthFetch,
      onReplace: prevHash => watchRoutes?.logout(prevHash),
      // An operator signed in at an address that works keeps a network change (server/network-settings.js).
      onLogin(login, req) {
        const trial = options.networkTrial;
        if (!trial?.active || !isServerOperator(registry, config, login.userId)) return;
        if (isAllowedBrowserOrigin(config, req.headers.origin || requestHostOrigin(req), req)) trial.confirm();
      },
    });
    async function revokeAccountSessions(ids, { ownerChanged = false } = {}) {
      for (const id of ids) if (hub.adminUsers?.delete(id)) hub.adminEpoch++;
      if (ownerChanged || ids.includes(registry.identity('discord', config.ownerId)?.userId)) {
        hub.adminMode = false;
        hub.adminEpoch++;
      }
      for (const [token, login] of accounts.logins)
        if (ids.includes(login.userId)) {
          accounts.logins.delete(token);
          sessions.cookieRenewedAt.delete(token);
        }
      accounts.save();
      entryPolicy.invalidate(ids);
      plexAuth.clear();
      await downloads?.revokeUsers(ids);
      await watchRoutes.invalidate(ids);
      sockets?.disconnectUsers(ids);
    }
    let discordClient;
    const discordState = {
      get client() {
        return discordClient;
      },
      set client(next) {
        discordClient = next;
        if (next) {
          watch?.events?.attachClient?.(next);
          watch?.publications?.attachClient?.(next);
        }
      },
    };
    // Rooms, and the hub that authorizes work in them.
    const { ports, setOwnerName } = createHubPorts({
      ...{ config, logger, registry, accounts, access, plexAuth, providers, guests, sessions },
      ...{ discord: discordState, onlineUsers: () => sockets?.onlineUsers?.() || [], hub: () => hub, rooms },
    });
    ({ hub, watch } = createRooms({
      config,
      ports,
      pipeline,
      providers,
      demoMedia: demoMedia(),
      registry,
      plexAuth,
    }));
    const dataDirectory = config.dataDirectory || (config.accountFile ? path.dirname(config.accountFile) : undefined);
    const pictureDirectory = dataDirectory && path.join(dataDirectory, 'local-art');
    const roomUploads =
      providers.list.find(provider => provider.roomUploads)?.roomUploads ||
      new RoomUploads({
        config: config.uploads,
        pipeline,
        logger,
        now: options.uploadsNow,
        withdraw: withdrawMedia,
        art: pictureDirectory && new LocalArt({ directory: pictureDirectory, tools: () => pipeline.av1, logger }),
        isPlaying: entry => {
          const room = watch.rooms.get(entry.roomId);
          if (!room) return false;
          const serverId = roomUploadServer(entry.roomId);
          if (room.media?.id === entry.id && room.media?.roomServerId === serverId) return true;
          if (room.preload?.media?.id === entry.id && room.preload?.media?.roomServerId === serverId) return true;
          if (room.preload?.mediaId === entry.id) return true;
          for (const viewer of [...room.viewers.values(), ...(room.disconnectedViewers?.values() || [])]) {
            if (viewer.media?.id === entry.id && viewer.media?.provider?.principal === serverId) return true;
          }
          return false;
        },
        isQueued: entry => {
          const queue = watch.roomState?.queue;
          if (!queue) return false;
          const serverId = roomUploadServer(entry.roomId);
          try {
            const current = queue.current(entry.roomId);
            if (current && current.mediaId === entry.id && current.serverId === serverId) return true;
            return [...queue.pending(entry.roomId), ...queue.planned(entry.roomId)].some(
              item => item.mediaId === entry.id && item.serverId === serverId,
            );
          } catch {
            return false;
          }
        },
      });
    providers.attachRoomUploads(roomUploads);
    watch.onRoomClosed = roomId => roomUploads.onRoomClosed(roomId);
    // Kept diagnostics: server log lines and viewer uploads share one daily timeline.
    const diagnosticLog = config.diagnostics?.enabled
      ? new DiagnosticLog({ ...config.diagnostics, logger })
      : undefined;
    const untapLogger = diagnosticLog && logger.tap((level, tag, message) => diagnosticLog.server(level, tag, message));
    // HTTP and sockets.
    const web = { config, registry, plexAuth, plexIdentity, localAccounts, hub, watch, ...sessions };
    watchRoutes = watchHttp({ ...web, oauthFetch, entryPolicy, diagnosticLog, accounts, roomUploads });
    const signIn = createDiscordSignIn({ config, demo: () => plexIdentity.demo, sessions, authorizeUrl });
    let lanHandoff;
    accountRoutes = accountHttp({
      ...web,
      entryPolicy,
      providers,
      watchRoutes,
      loginStore: accounts,
      revokeAccountSessions,
      discordStart: signIn.start,
      lanHandoff: () => lanHandoff,
    });
    const editor = config.configFile ? createConfigEditor(config.configFile, { logger }) : undefined;
    const files = createStaticFiles({ config });
    lanHandoff = createLanHandoff({
      config,
      sessions,
      signIn,
      accountRoutes: () => accountRoutes,
      setOwnerName,
      files,
    });
    const localAccountsHttp = localAccountRoutes({
      ...{ config, registry, localAccounts, sessions, loginStore: accounts, hub, revokeAccountSessions, files },
    });
    // Server settings → Sources: saved to config.yaml, applied after a restart.
    const sourceSettingsHttp = sourceSettings({
      ...{
        config,
        registry,
        editor,
        sessions,
        plexFetch,
        jellyfinFetch,
        youtubeFetch,
        youtubeRunner,
        ytdlpManager: ytdlp,
        jellyfinDiscover,
        plexTv: plexIdentity,
        logger,
      },
    });
    // The operator arriving from first-run setup, already signed in (server/setup/).
    const setupHttp = setupHandoff({
      ...{ handoff: options.setupHandoff, config, registry, localAccounts, sessions, files },
      accountRoutes: () => accountRoutes,
    });
    downloads = createDownloads({
      config,
      providers,
      pipeline,
      admission: entryPolicy,
      capacity,
      logger,
      now: options.downloadsNow,
    });
    const instanceBootId = options.bootId || createBootId();
    const route = createRoutes({
      ...{ config, registry, accounts, sessions, access, hub, rooms, files, signIn, setOwnerName },
      ...{
        watchRoutes,
        accountRoutes,
        operatorRoutes: operatorHttp({
          config,
          storage: require('./storage-report').storageReporter({ providers, roomUploads, downloads, db: registry.db }),
          registry,
          editor,
          discordServers: () => access.raw()?.joinedServers?.(),
          watch,
          ytdlp,
          bootId: instanceBootId,
          validateRestart: options.validateRestart,
          onRestart: options.onRestart,
          canRestart: options.canRestart ?? (Boolean(process.send) && Boolean(options.onRestart)),
          canUpdate: options.canUpdate,
          published: options.published,
          tailscaleRunner: options.tailscaleRunner,
          ...sessions,
        }),
      },
      localAccountRoutes: localAccountsHttp.routes,
      sourceSettingsRoutes: sourceSettingsHttp.routes,
      setupRoutes: setupHttp.routes,
      lanHandoff: () => lanHandoff,
      lanHandoffRoutes: lanHandoff.routes,
      downloadRoutes: downloads.routes({
        authorized: (req, write) => watchRoutes.authorized(req, write),
        json: sessions.json,
        body: sessions.body,
        throttle: sessions.throttle,
        clientAddress: req => clientAddress(req, config),
      }),
      bootId: instanceBootId,
    });
    const server = createHttpServer({ config, logger, tls, json: sessions.json, route });
    const closeUnused = trackUnusedConnections(server);
    sockets = watchSockets({
      ...{ server, config, routes: watchRoutes, watch, hub, throttle: sessions.throttle, capacity },
      // Tests shorten the socket deadlines; production keeps the defaults.
      idleMs: options.socketTiming?.idleMs,
      livenessMs: options.socketTiming?.livenessMs,
    });
    const sweep = setInterval(() => {
      watch.maintainProviderSessions();
      entryPolicy.sweep(sockets.onlineUsers());
      for (const service of [
        watchRoutes,
        accountRoutes,
        signIn,
        sessions,
        localAccountsHttp,
        sourceSettingsHttp,
        lanHandoff,
        roomUploads,
        downloads,
      ])
        service.sweep();
      void guests.sweep();
    }, 1000);
    sweep.unref();
    let closing;
    function close() {
      if (closing) return closing;
      clearInterval(sweep);
      sockets.close();
      entryPolicy.close();
      const mediaClosed = watch.close();
      const uploadsClosed = roomUploads.close();
      const downloadsClosed = downloads.close();
      watchRoutes.close();
      accountRoutes.close();
      hub.close();
      sourceSettingsHttp.close();
      files.close();
      untapLogger?.();
      const serverClosed = server.listening
        ? new Promise(resolve => {
            const nudge = () => {
              server.closeIdleConnections?.();
              closeUnused();
            };
            // Re-nudge briefly while draining so keep-alive sockets finishing in-flight work cannot stall WAL checkpoint.
            const timer = setInterval(nudge, 100);
            timer.unref();
            server.close(() => {
              clearInterval(timer);
              resolve();
            });
            nudge();
          })
        : Promise.resolve();
      // In-flight requests can still enqueue diagnostics while the HTTP server drains.
      closing = Promise.allSettled([
        mediaClosed,
        uploadsClosed,
        downloadsClosed,
        serverClosed.then(() => diagnosticLog?.close()),
      ]).then(async results => {
        try {
          await registry.close();
        } catch (error) {
          results.push({ status: 'rejected', reason: error });
        }
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      });
      return closing;
    }
    return {
      ...{
        server,
        hub,
        watch,
        access,
        entryPolicy,
        close,
        registry,
        plexAuth,
        setOwnerName,
        localAccounts,
        roomUploads,
        downloads,
        ytdlp,
      },
      // Before listening: resolves the account first-run setup chose for the operator.
      completeSetup: setupHttp.prepare,
    };
  } catch (error) {
    // Construction may fail before the registry exists.
    Promise.resolve(registry?.persistence.abort()).catch(() => {});
    throw error;
  }
}
module.exports = { createApp };
