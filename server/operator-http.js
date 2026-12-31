'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hash } = require('./core');
const { isServerOperator } = require('./operator-policy');
const { runningSettings } = require('./operator-settings');
const { isAllowedBrowserOrigin, requestHostOrigin } = require('./origins');
const { bootId: defaultBootId } = require('./http/health');
const { createBackupArchive } = require('./backup');
const { probeTailscale, enableTailscaleFunnel } = require('./setup/tailscale');
const { findUpdate } = require('./update-release');
const { version } = require('../package.json');

function operatorHttp({
  storage,
  config,
  registry,
  editor,
  discordServers,
  watch,
  ytdlp,
  bootId = defaultBootId,
  validateRestart,
  onRestart,
  canRestart = Boolean(process.send),
  canUpdate = false,
  published = false,
  tailscaleRunner,
  user,
  protectedPost,
  validIdentity,
  logins,
  COOKIES,
  cookies,
  body,
  json,
}) {
  let restartState;
  let offeredUpdate;
  let updateProcess;
  let preparingBackup = false;
  let enablingFunnel = false;
  const tailscale = tailscaleRunner ? { runner: tailscaleRunner } : undefined;
  // Where this page is open: a container knows its outside address only from here.
  const networkRequest = req => ({
    origin: requestHostOrigin(req) || config.publicUrl,
    published,
    runningPort: config.port,
    runningUrl: config.publicUrl,
  });
  function roomActivity() {
    let openRooms = 0;
    let activeViewers = 0;
    let anyPlaying = false;
    for (const room of watch?.rooms?.values?.() || []) {
      if (room.closed) continue;
      openRooms++;
      activeViewers += room.viewers?.size || 0;
      if (room.playing || (room.media && !room.state?.paused)) anyPlaying = true;
    }
    return { openRooms, activeViewers, anyPlaying };
  }
  /** Whether a restart would interrupt anyone but `userId`. */
  function othersActive(userId) {
    for (const room of watch?.rooms?.values?.() || []) {
      if (room.closed) continue;
      const connected = [...(room.viewers?.values() || [])];
      if (connected.some(viewer => viewer.userId !== userId)) return true;
      if (!room.playing && !(room.media && !room.state?.paused)) continue;
      // Playing: someone may be reconnecting.
      const away = [...(room.disconnectedViewers?.values() || [])];
      if (!connected.length || away.some(viewer => viewer.userId !== userId)) return true;
    }
    return false;
  }
  // The settings this process is running with. Flush before the final checks, rather than deferring
  // the response: logout, account changes or operator removal during persistence must win.
  async function running(req, res, reply, value) {
    const login = await user(req);
    const current = () =>
      !!login &&
      logins.get(hash(cookies(req)[COOKIES.session] || '')) === login &&
      validIdentity(login) &&
      (login.expires === null || login.expires > Date.now());
    if (!current()) return json(res, 401, { error: 'Sign in to read operator settings' });
    if (!isServerOperator(registry, config, login.userId)) return json(res, 403, { error: 'Server operator required' });
    await registry.flush();
    if (!current()) return reply(401, { error: 'Sign in to read operator settings' });
    if (!isServerOperator(registry, config, login.userId)) return reply(403, { error: 'Server operator required' });
    let result = value();
    if (result && typeof result.then === 'function') {
      result = await result;
      await registry.flush();
      if (!current()) return reply(401, { error: 'Sign in to read operator settings' });
      if (!isServerOperator(registry, config, login.userId)) return reply(403, { error: 'Server operator required' });
    }
    return reply(200, result);
  }
  async function route(req, res, url, reply) {
    if (req.method === 'GET' && url.pathname === '/api/operator/storage') {
      res.setHeader('Cache-Control', 'no-store');
      await running(req, res, reply, () =>
        storage().catch(() => ({ error: 'Could not inspect storage. Check directory access and try again.' })),
      );
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/operator/updates/status') {
      await running(req, res, reply, () => ({ version, bootId, inProgress: !!updateProcess }));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/operator/updates') {
      await running(req, res, reply, async () => {
        try {
          offeredUpdate = await findUpdate();
          const { kind, managed, installer, portable, commit, ...details } = offeredUpdate;
          const canInstall = canUpdate && !!portable && (kind === 'portable' || (kind === 'installer' && !!installer));
          return { ...details, kind, managed, canInstall, bootId, ...roomActivity() };
        } catch {
          return { installed: version, error: 'Could not check for updates. Try again later.' };
        }
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/operator/network/tailscale') {
      res.setHeader('Cache-Control', 'no-store');
      await running(req, res, reply, () => probeTailscale(tailscale));
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/operator/network/tailscale/funnel') {
      const login = await protectedPost(req);
      const current = () =>
        !!login &&
        logins.get(hash(cookies(req)[COOKIES.session] || '')) === login &&
        validIdentity(login) &&
        (login.expires === null || login.expires > Date.now()) &&
        isServerOperator(registry, config, login.userId);
      if (!current()) {
        reply(403, { error: 'Server operator and valid request proof required' });
        return true;
      }
      const port = (await body(req))?.port;
      await registry.flush();
      if (!current() || !isAllowedBrowserOrigin(config, req.headers.origin, req)) {
        reply(403, { error: 'Operator authorization changed' });
        return true;
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        reply(400, { error: 'Use a port from 1 to 65535' });
        return true;
      }
      if (published || enablingFunnel) {
        reply(409, {
          error: published ? 'Run Tailscale on the Docker host instead' : 'Tailscale Funnel is already being enabled',
        });
        return true;
      }
      enablingFunnel = true;
      try {
        registry.audit(login.userId, 'operator-tailscale-funnel', { port });
        reply(200, await enableTailscaleFunnel(port, tailscale));
      } finally {
        enablingFunnel = false;
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/operator/updates/install') {
      const login = await protectedPost(req);
      const current = () =>
        !!login &&
        logins.get(hash(cookies(req)[COOKIES.session] || '')) === login &&
        validIdentity(login) &&
        (login.expires === null || login.expires > Date.now()) &&
        isServerOperator(registry, config, login.userId);
      if (!current()) {
        reply(403, { error: 'Server operator and valid request proof required' });
        return true;
      }
      const selection = await body(req);
      await registry.flush();
      if (
        !current() ||
        !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
        req.headers['x-csrf-token'] !== login.csrf ||
        (login.oauth && login.oauth.expires <= Date.now())
      ) {
        reply(403, { error: 'Operator authorization changed' });
        return true;
      }
      const update = offeredUpdate;
      if (
        !canUpdate ||
        !config.configFile ||
        !update?.managed ||
        !update.portable ||
        !['portable', 'installer'].includes(update.kind) ||
        (update.kind === 'installer' && !update.installer) ||
        selection?.version !== update.target ||
        selection?.confirm !== true ||
        updateProcess ||
        restartState
      ) {
        reply(409, { error: 'This update is unavailable or another server operation is in progress' });
        return true;
      }
      const log = fs.openSync(path.join(config.dataDirectory, 'update.log'), 'a', 0o600);
      try {
        registry.audit(login.userId, 'operator-update-requested', {
          target: update.target,
          installKind: update.kind,
          ...roomActivity(),
        });
        const child = spawn(
          process.execPath,
          [path.resolve(__dirname, '../scripts/update-windows.js'), update.target, config.configFile],
          {
            detached: true,
            stdio: ['ignore', log, log],
            windowsHide: true,
          },
        );
        updateProcess = child;
        child.once('exit', () => {
          updateProcess = undefined;
        });
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        child.unref();
        reply(202, { ok: true });
      } catch {
        updateProcess = undefined;
        reply(500, { error: 'Could not start the Windows updater' });
      } finally {
        fs.closeSync(log);
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/operator/settings') {
      await running(req, res, reply, () => runningSettings(config, { canRestart }));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/operator/discord/servers') {
      await running(req, res, reply, async () => ({ servers: (await discordServers?.()) ?? null }));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/operator/tools/ytdlp') {
      await running(req, res, reply, async () =>
        ytdlp
          ? ytdlp.status()
          : { source: 'none', path: '', version: '', ok: false, error: 'yt-dlp manager unavailable' },
      );
      return true;
    }
    if (
      req.method === 'POST' &&
      (url.pathname === '/api/operator/tools/ytdlp/update' || url.pathname === '/api/operator/tools/ytdlp/rollback')
    ) {
      const action = url.pathname.endsWith('/rollback') ? 'rollback' : 'update';
      const login = await user(req);
      const current = () =>
        !!login &&
        logins.get(hash(cookies(req)[COOKIES.session] || '')) === login &&
        validIdentity(login) &&
        (login.expires === null || login.expires > Date.now());
      const operator = () => current() && isServerOperator(registry, config, login.userId);
      if (!current()) {
        json(res, 401, { error: 'Sign in to manage yt-dlp' });
        return true;
      }
      if (!operator()) {
        json(res, 403, { error: 'Server operator required' });
        return true;
      }
      if ((await protectedPost(req)) !== login) {
        json(res, 403, { error: 'Valid origin and CSRF proof required' });
        return true;
      }
      await registry.flush();
      if (
        !operator() ||
        !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
        req.headers['x-csrf-token'] !== login.csrf ||
        (login.oauth && login.oauth.expires <= Date.now())
      ) {
        reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
        return true;
      }
      if (!ytdlp) {
        reply(503, { error: 'yt-dlp management is unavailable in this server instance' });
        return true;
      }
      try {
        const result = action === 'rollback' ? await ytdlp.rollback() : await ytdlp.update();
        registry.audit(login.userId, action === 'rollback' ? 'operator-ytdlp-rollback' : 'operator-ytdlp-update', {
          version: result.version || '',
        });
        await registry.flush();
        reply(200, { ...result, status: await ytdlp.status() });
      } catch (error) {
        reply(error?.expose && error?.status ? error.status : 502, {
          error: error?.expose ? error.message : 'yt-dlp update failed',
        });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/operator/restart') {
      const login = await user(req);
      const current = () =>
        !!login &&
        logins.get(hash(cookies(req)[COOKIES.session] || '')) === login &&
        validIdentity(login) &&
        (login.expires === null || login.expires > Date.now());
      const operator = () => current() && isServerOperator(registry, config, login.userId);
      if (!current()) {
        json(res, 401, { error: 'Sign in to restart uburoom' });
        return true;
      }
      if (!operator()) {
        json(res, 403, { error: 'Server operator required' });
        return true;
      }
      if ((await protectedPost(req)) !== login) {
        json(res, 403, { error: 'Valid origin and CSRF proof required' });
        return true;
      }
      let data = {};
      if (req.headers['content-type'] || Number(req.headers['content-length']) > 0) {
        try {
          data = await body(req);
        } catch (error) {
          json(res, error?.status || 400, { error: error?.message || 'Invalid JSON request body' });
          return true;
        }
      }
      if (
        Object.keys(data).some(key => key !== 'confirmActive') ||
        (data.confirmActive !== undefined && typeof data.confirmActive !== 'boolean')
      ) {
        json(res, 400, { error: 'Use only confirmActive boolean' });
        return true;
      }
      await registry.flush();
      if (
        !operator() ||
        !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
        req.headers['x-csrf-token'] !== login.csrf ||
        (login.oauth && login.oauth.expires <= Date.now())
      ) {
        reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
        return true;
      }
      if (!onRestart) {
        reply(503, { error: 'Restart is unavailable in this server instance' });
        return true;
      }
      if (updateProcess) {
        reply(409, { error: 'An update is already in progress' });
        return true;
      }
      if (typeof validateRestart === 'function') {
        try {
          validateRestart();
        } catch (error) {
          reply(400, {
            error:
              'Cannot restart because the saved configuration is invalid: ' +
              String(error?.message || error).slice(0, 240),
          });
          return true;
        }
      }
      const confirmActive = data.confirmActive === true;
      const needsConfirmation = () => !confirmActive && othersActive(login.userId);
      const askToConfirm = ({ openRooms, activeViewers }) =>
        reply(409, {
          code: 'ACTIVE_ROOMS',
          openRooms,
          activeViewers,
          error: 'Viewers are currently active in a room; confirm restart to interrupt playback.',
        });
      const accepted = { ok: true, restarting: true, supervised: Boolean(process.send), bootId };
      if (restartState) {
        if (restartState === 'accepted') reply(202, accepted);
        else reply(409, { error: 'A restart request is already being checked. Try again shortly.' });
        return true;
      }
      const before = roomActivity();
      if (needsConfirmation()) {
        askToConfirm(before);
        return true;
      }
      restartState = 'checking';
      try {
        registry.audit(login.userId, 'operator-restart', {
          phase: 'requested',
          confirmActive,
          openRooms: before.openRooms,
          activeViewers: before.activeViewers,
        });
        await registry.flush();
      } catch (error) {
        restartState = undefined;
        reply(503, { error: 'Could not record restart audit event' });
        return true;
      }
      if (
        !operator() ||
        !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
        req.headers['x-csrf-token'] !== login.csrf ||
        (login.oauth && login.oauth.expires <= Date.now())
      ) {
        restartState = undefined;
        reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
        return true;
      }
      // A viewer may have joined while the request audit was being persisted. Check
      // again at the final decision boundary, without awaiting any more work.
      const after = roomActivity();
      if (needsConfirmation()) {
        restartState = undefined;
        askToConfirm(after);
        return true;
      }
      restartState = 'accepted';
      let triggered = false;
      const trigger = () => {
        if (triggered) return;
        triggered = true;
        onRestart();
      };
      res.once('finish', trigger);
      const fallback = setTimeout(trigger, 150);
      fallback.unref();
      reply(202, accepted);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/operator/backup') {
      const login = await user(req);
      const current = () =>
        !!login &&
        logins.get(hash(cookies(req)[COOKIES.session] || '')) === login &&
        validIdentity(login) &&
        (login.expires === null || login.expires > Date.now());
      const operator = () => current() && isServerOperator(registry, config, login.userId);
      if (!current()) {
        json(res, 401, { error: 'Sign in to download a server backup' });
        return true;
      }
      if (!operator()) {
        json(res, 403, { error: 'Server operator required' });
        return true;
      }
      if ((await protectedPost(req)) !== login) {
        json(res, 403, { error: 'Valid origin and CSRF proof required' });
        return true;
      }
      let data;
      try {
        data = await body(req);
      } catch (error) {
        json(res, error?.status || 400, { error: error?.message || 'Invalid JSON request body' });
        return true;
      }
      if (Object.keys(data).some(key => key !== 'confirm') || data.confirm !== true) {
        json(res, 400, { error: 'Explicit backup download confirmation is required' });
        return true;
      }
      await registry.flush();
      if (
        !operator() ||
        !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
        req.headers['x-csrf-token'] !== login.csrf ||
        (login.oauth && login.oauth.expires <= Date.now())
      ) {
        reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
        return true;
      }
      if (!config.configFile || !config.credentialKeyFile || !registry?.db) {
        reply(503, { error: 'Backup download is unavailable in this server instance' });
        return true;
      }
      try {
        registry.audit(login.userId, 'operator-backup-download', { action: 'download' });
        await registry.flush();
      } catch {
        reply(503, { error: 'Could not record backup download audit event' });
        return true;
      }
      if (
        !operator() ||
        !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
        req.headers['x-csrf-token'] !== login.csrf ||
        (login.oauth && login.oauth.expires <= Date.now())
      ) {
        reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
        return true;
      }
      if (preparingBackup) {
        reply(409, { error: 'A backup is already being prepared' });
        return true;
      }
      let backup;
      preparingBackup = true;
      try {
        backup = await createBackupArchive({ config, db: registry.db });
      } catch (error) {
        reply(error?.expose && error?.status ? error.status : 503, {
          error: error?.expose ? error.message : 'Could not create backup archive; check server configuration',
        });
        return true;
      } finally {
        preparingBackup = false;
      }
      if (res.destroyed) {
        backup.cleanup();
        return true;
      }
      if (
        !operator() ||
        !isAllowedBrowserOrigin(config, req.headers.origin, req) ||
        req.headers['x-csrf-token'] !== login.csrf ||
        (login.oauth && login.oauth.expires <= Date.now())
      ) {
        backup.cleanup();
        reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': String(backup.size),
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${backup.filename}"`,
      });
      const stream = fs.createReadStream(backup.archivePath);
      const cleanup = () => backup.cleanup();
      res.once('close', () => stream.destroy());
      stream.once('close', cleanup);
      stream.once('error', () => {
        if (!res.headersSent) json(res, 500, { error: 'Backup download failed' });
        else res.destroy();
      });
      stream.pipe(res);
      return true;
    }
    if (url.pathname !== '/api/operator/settings/saved' || !['GET', 'POST'].includes(req.method)) return false;
    let saved = false;
    let current = () => false;
    try {
      const login = await user(req);
      current = () =>
        !!login &&
        logins.get(hash(cookies(req)[COOKIES.session] || '')) === login &&
        validIdentity(login) &&
        (login.expires === null || login.expires > Date.now());
      const operator = () => current() && isServerOperator(registry, config, login.userId);
      if (!current()) {
        json(res, 401, { error: 'Sign in to manage operator settings' });
        return true;
      }
      if (!operator()) {
        json(res, 403, { error: 'Server operator required' });
        return true;
      }
      if (req.method === 'POST' && (await protectedPost(req)) !== login) {
        json(res, 403, { error: 'Valid origin and CSRF proof required' });
        return true;
      }
      if (!editor) {
        json(res, 503, { error: 'Saved settings are unavailable' });
        return true;
      }
      await registry.flush();
      if (!operator()) {
        reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
        return true;
      }
      if (req.method === 'GET') {
        const result = await editor.readEditable({
          runningConfig: config,
          verifiedIdentities: registry.identities(login.userId),
          network: networkRequest(req),
          pinnedSourceId: id => registry.meta?.('source:' + id + ':identity') || undefined,
        });
        await registry.flush();
        if (!operator()) {
          reply(current() ? 403 : 401, { error: 'Operator authorization changed' });
          return true;
        }
        if (result.access) result.access.runningAccounts = !!config.accessPolicy?.accounts;
        reply(200, result);
      } else {
        // A saved policy can contain channel IDs for up to 50 Discord servers.
        const data = await body(req, 2 * 1024 * 1024);
        if (Object.keys(data).some(key => !['revision', 'changes'].includes(key))) {
          reply(400, { error: 'Use only revision and changes' });
          return true;
        }
        const canSave = () =>
          operator() &&
          isAllowedBrowserOrigin(config, req.headers.origin, req) &&
          req.headers['x-csrf-token'] === login.csrf &&
          (!login.oauth || login.oauth.expires > Date.now());
        await editor.save(data, { beforeReplace: canSave, network: networkRequest(req) });
        saved = true;
        // YAML replacement and audit persistence are separate operations. A
        // later audit failure must never be reported as an unsaved YAML file.
        registry.audit(login.userId, 'operator-settings-save', { settings: Object.keys(data.changes).sort() });
        await registry.flush();
        reply(200, { ok: true, restartRequired: true });
      }
    } catch (error) {
      if (saved) {
        reply(503, {
          error: 'Settings saved, but audit persistence could not be confirmed',
          saved: true,
          restartRequired: true,
        });
      } else if (error.code === 'CONFIG_CONFLICT') {
        reply(409, { code: 'CONFIG_CONFLICT', error: 'Saved configuration changed; read it again before saving' });
      } else if (error.code === 'CONFIG_AUTHORIZATION') {
        reply(current() ? 403 : 401, { error: 'Operator authorization changed; no settings were saved' });
      } else if (error.code === 'CONFIG_NETWORK') {
        reply(400, { code: error.code, error: error.message + '. No settings were saved.' });
      } else if (['CONFIG_INVALID', 'CONFIG_FORBIDDEN'].includes(error.code)) {
        reply(400, { code: error.code, error: 'Invalid or noneditable settings; no settings were saved' });
      } else {
        reply(error instanceof SyntaxError ? 400 : 503, {
          error: 'Settings request failed; check configuration or storage',
        });
      }
    }
    return true;
  }
  return { route };
}

module.exports = { operatorHttp };
