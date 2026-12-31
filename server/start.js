'use strict';
/**
 * Starting uburoom: setup mode when the config file does not exist (server/setup/), otherwise the
 * normal app. Setup hands over to the normal app in this same process once it has written the
 * config (docs/first-run-setup.md D1, D6), so nothing depends on a supervisor restarting it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { readBuildIdentity } = require('./build-identity');
const { createApp } = require('./app');
const { startBot } = require('./discord');
const { Logger } = require('./logger');
const { configPath, loadConfig } = require('./config');
const { createConfigEditor } = require('./config-editor');
const { createNetworkTrial } = require('./network-settings');
const { startSetup, setupOptions, needsSetup } = require('./setup');
const { publishOperator } = require('./setup/provision');
const { pendingUpdate, clearPending, updateBuild } = require('./update-state');

/** Listens, retrying briefly while the port is still being released (setup's listener just closed). */
async function listen(server, port, host, retries) {
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = error => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve(undefined);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      return;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt >= retries) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/**
 * The normal app, listening, with the Discord bot connecting in the background.
 * @param {any} config - validated
 * @param {{logger: any, setupHandoff?: any, botStarter?: typeof startBot, signals?: boolean, appOptions?: any}} options -
 *   `appOptions` passes services to the app (tests)
 */
async function startServer(
  config,
  {
    logger,
    setupHandoff,
    botStarter = startBot,
    signals = true,
    appOptions = {},
    configFile,
    args = [],
    retryListen = false,
    onRestarted,
  },
) {
  // Behind a trusted proxy (server.listen: 'http-proxy') uburoom speaks plain HTTP and needs no certificate.
  const readTls = (file, kind) => {
    try {
      return fs.readFileSync(file);
    } catch (error) {
      throw Object.assign(
        new Error(
          `Missing or unreadable TLS ${kind} file (${file}): ${error.code || error.message}. Generate a local certificate or update server.tls_cert and server.tls_key.`,
        ),
        { cause: error },
      );
    }
  };
  const tls =
    config.listen === 'http-proxy'
      ? undefined
      : { cert: readTls(config.tlsCert, 'certificate'), key: readTls(config.tlsKey, 'private key') };
  const inProcessRestart = !process.send && Boolean(configFile);
  const validateRestart = inProcessRestart
    ? () => {
        const next = loadConfig(configFile, args);
        if (next.listen !== 'http-proxy') {
          readTls(next.tlsCert, 'certificate');
          readTls(next.tlsKey, 'private key');
        }
      }
    : undefined;
  let requestRestart;
  const networkTrial = configFile
    ? createNetworkTrial(config, {
        restore: previous => createConfigEditor(configFile, { logger }).restoreNetwork(previous),
        restart: () => requestRestart?.(),
        logger,
        delay: appOptions.networkTrialMs,
      })
    : undefined;
  publishOperator(config);
  const app = createApp(config, {
    ...appOptions,
    logger,
    tls,
    setupHandoff,
    networkTrial,
    published: args.includes('--setup-published'),
    validateRestart: appOptions.validateRestart || validateRestart,
    onRestart: appOptions.onRestart || (() => requestRestart?.()),
    canRestart: appOptions.canRestart ?? (Boolean(process.send) || inProcessRestart),
    canUpdate: Boolean(process.send && args.includes('--managed-windows-updates')),
  });
  try {
    // The database lock is held now. Recheck in case an update started between config loading and open.
    const update = configFile && pendingUpdate(configFile);
    const activating = args.includes('--activate-update');
    if (update && !activating && !update.record.armed)
      throw new Error('An uburoom update is pending; resume it or restore the pre-update backup');
    if (update) {
      if (!update.record.prepared || update.record.restoring)
        throw new Error('The update was interrupted while writing state; restore the pre-update backup');
      const build = updateBuild();
      if (update.record.build.version !== build.version || update.record.build.commit !== build.commit)
        throw new Error('The running build does not match the pending update');
    }
    await app.completeSetup();
    await listen(app.server, config.port, config.host, setupHandoff || retryListen ? 30 : 0);
    // Synchronous after listen and before callbacks can serve a request or start a provider.
    if (update) clearPending(configFile);
  } catch (error) {
    try {
      await app.close();
    } catch (cleanupError) {
      logger.error('Server', 'Cleanup failed after listen error: ' + cleanupError.message);
    }
    // A new address or port this computer cannot listen on must not leave uburoom down.
    if (error.syscall === 'listen' && (await networkTrial?.revert(`Could not start there (${error.code}).`)))
      return startServer(loadConfig(configFile, args), {
        ...{ logger, botStarter, signals, appOptions, configFile, args, onRestarted },
        retryListen: true,
      });
    throw error;
  }
  logger.info('Server', `uburoom ${readBuildIdentity().buildLabel} listening`);
  logger.info('Server', `Server address: ${config.publicUrl}`);
  networkTrial?.start();
  if (typeof process.send === 'function') {
    try {
      process.send({
        type: 'uburoom:server-ready',
        url: config.publicUrl,
        ...(setupHandoff ? { fromSetup: true } : {}),
      });
    } catch {}
  }
  if (config.lanUrl === 'auto') {
    const { detectLanOrigins } = require('./origins');
    const detected = [...detectLanOrigins(config)].filter(
      origin => !/^https:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):/.test(origin),
    );
    if (detected.length) logger.info('Server', `LAN addresses (auto): ${detected.join(', ')}`);
  } else if (config.lanUrl) {
    logger.info('Server', `LAN address: ${config.lanUrl}`);
  }
  // Two sources reporting one server is a configuration mistake; their media stays unavailable until fixed.
  void app.watch.providers.verify().catch(error => logger.error('Sources', error.message));
  logger.info(
    'Server',
    `Private credential key: ${path.resolve(config.credentialKeyFile)} (preserve and back up separately)`,
  );
  logger.info('Server', 'Watch rooms are available in the browser. Ctrl+C stops the server.');
  let bot,
    retry,
    stopped = false;
  let onIpcMessage = null;
  const onSigInt = () => void stop();
  const onSigTerm = () => void stop();
  async function stop({ exitCode: requestedExitCode = 0, exitProcess = signals } = {}) {
    if (stopped) return;
    stopped = true;
    if (signals) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      if (onIpcMessage) process.off('message', onIpcMessage);
    }
    clearTimeout(retry);
    networkTrial?.stop();
    // Hard-exit beyond Watch.close()'s 35s mediaDrainMs so a stuck dependency cannot wedge shutdown forever.
    const forceExit = setTimeout(() => {
      process.exit(1);
    }, 40000);
    forceExit.unref();
    let exitCode = Number.isInteger(requestedExitCode) ? requestedExitCode : 0;
    try {
      try {
        await bot?.destroy();
      } catch (error) {
        exitCode = 1;
        logger.error('Discord', 'Bot shutdown failed: ' + (error?.message || error));
      }
      await app.close();
    } catch (error) {
      exitCode = 1;
      logger.error('Server', 'Shutdown failed: ' + (error?.message || error));
    } finally {
      clearTimeout(forceExit);
      if (exitProcess) {
        try {
          await logger.close();
        } catch {
          exitCode = 1;
        }
        process.exit(exitCode);
      } else {
        await logger.close?.().catch(() => {});
      }
    }
  }
  requestRestart = () => {
    logger.info('Server', 'Restart requested by server operator.');
    if (!inProcessRestart) {
      void stop({ exitCode: 75 });
      return;
    }
    void (async () => {
      try {
        await stop({ exitCode: 75, exitProcess: false });
        const nextConfig = loadConfig(configFile, args);
        const next = await startServer(nextConfig, {
          logger: new Logger(nextConfig.logging),
          botStarter,
          signals,
          appOptions,
          configFile,
          args,
          retryListen: true,
          onRestarted,
        });
        onRestarted?.(next);
      } catch (error) {
        process.stderr.write(`[uburoom] Restart failed: ${error?.message || error}\n`);
        if (signals) process.exit(1);
      }
    })();
  };
  onIpcMessage = message => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'uburoom:shutdown') {
      logger.info('Server', 'Shutdown requested by supervisor.');
      void stop({ exitCode: 0 });
    } else if (message.type === 'uburoom:restart') {
      logger.info('Server', 'Restart requested by supervisor.');
      void stop({ exitCode: 75 });
    }
  };
  if (signals) {
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    process.on('message', onIpcMessage);
  }
  async function connect() {
    try {
      const connected = await botStarter(config, {
        access: app.access,
        discord: app.hub.discord,
        setOwnerName: app.setOwnerName,
        logger,
      });
      if (stopped) await connected?.destroy();
      else bot = connected;
    } catch (error) {
      logger.error('Discord', error.message + ' Web playback remains available; retrying in 30 seconds.');
      if (!stopped) {
        retry = setTimeout(() => {
          void connect();
        }, 30000);
        retry.unref();
      }
    }
  }
  void connect();
  return { app, stop };
}

/**
 * Setup mode until the config is written, then the normal app.
 * @param {{configFile: string, args?: string[], logger?: any, setup?: any, signals?: boolean,
 *   botStarter?: typeof startBot, appOptions?: any}} options - `setup` passes services (fetchers) to
 *   setup mode, for tests
 * @returns {Promise<{setup: any, started: Promise<any>}>} `started` resolves with the normal app
 */
async function startWithSetup({ configFile, args = [], logger, setup = {}, signals = true, botStarter, appOptions }) {
  const setupLogger = logger || new Logger({ level: 'info', requests: false, file: '' });
  let resolveStarted, rejectStarted;
  const started = new Promise((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  started.catch(() => {});
  let setupStopping = false;
  const stopSetup = async (exitCode = 0) => {
    if (setupStopping) return;
    setupStopping = true;
    process.off('message', onSetupIpcMessage);
    await running?.close();
    process.exit(exitCode);
  };
  const onSetupSignal = () => void stopSetup(0);
  const onSetupIpcMessage = message => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'uburoom:shutdown') void stopSetup(0);
    else if (message.type === 'uburoom:restart') void stopSetup(75);
  };
  let running;
  running = await startSetup({
    configFile,
    ...setupOptions(args),
    ...setup,
    logger: setupLogger,
    async handOff(handoff) {
      if (signals) {
        process.off('SIGINT', onSetupSignal);
        process.off('SIGTERM', onSetupSignal);
        process.off('message', onSetupIpcMessage);
      }
      try {
        running = undefined;
        const config = loadConfig(configFile, args);
        const normal = await startServer(config, {
          logger: logger || new Logger(config.logging),
          setupHandoff: handoff,
          signals,
          botStarter,
          appOptions,
          configFile,
          args,
        });
        resolveStarted(normal);
        return normal;
      } catch (error) {
        rejectStarted(error);
        throw error;
      }
    },
  });
  if (signals) {
    process.once('SIGINT', onSetupSignal);
    process.once('SIGTERM', onSetupSignal);
    process.on('message', onSetupIpcMessage);
  }
  return { setup: running, started };
}

async function run(args = process.argv.slice(2)) {
  const configFile = configPath(args);
  const update = pendingUpdate(configFile);
  if (update) {
    if (!update.record.prepared || update.record.restoring)
      throw new Error('The update was interrupted while writing state; restore the pre-update backup');
    if (!update.record.armed && !args.includes('--activate-update'))
      throw new Error('An uburoom update is pending; resume it or restore the pre-update backup');
    const build = updateBuild();
    if (update.record.build.version !== build.version || update.record.build.commit !== build.commit)
      throw new Error('The running build does not match the pending update');
  }
  // D1: setup only when the file is missing. A config that exists but is invalid fails as before.
  if (needsSetup(configFile)) {
    const { started } = await startWithSetup({ configFile, args });
    // A failed hand-off leaves nothing running: say why and stop.
    started.catch(error => {
      process.stderr.write(`[uburoom] ${error.message}\n`);
      // After the setup page has been told.
      setTimeout(() => process.exit(1), 1000);
    });
    return;
  }
  const config = loadConfig(configFile, args);
  await startServer(config, { logger: new Logger(config.logging), configFile, args });
}

module.exports = { run, startServer, startWithSetup };
