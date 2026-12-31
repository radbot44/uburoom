'use strict';
// @ts-check
/**
 * Bounded Tailscale CLI probe and Funnel helper for first-run setup and Server settings → Network (docs/remote-access.md).
 * Invokes `tailscale` directly with an argument array (never through a shell) and short timeouts
 * so missing, logged-out, or unresponsive daemons degrade cleanly.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PROBE_TIMEOUT_MS = 2000;
const ENABLE_TIMEOUT_MS = 8000;
const URL_SETTLE_DEBOUNCE_MS = 60;
const KILL_GRACE_MS = 200;
const MAX_OUTPUT_BYTES = 256 * 1024;
const FUNNEL_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/;

/**
 * @typedef {{
 *   code: number|null,
 *   stdout: string,
 *   stderr: string,
 *   errorCode?: string,
 *   timedOut?: boolean,
 *   earlyEnableUrl?: string,
 * }} TailscaleRunResult
 * @typedef {{
 *   timeoutMs?: number,
 *   stopOnEnableUrl?: boolean,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   fileExists?: (candidate: string) => boolean,
 *   spawnImpl?: typeof spawn,
 * }} TailscaleRunOptions
 * @typedef {(args: string[], options?: TailscaleRunOptions) => Promise<TailscaleRunResult>} TailscaleRunner
 * @typedef {{
 *   installed: boolean,
 *   loggedIn: boolean,
 *   dnsName: string,
 *   funnelEnabled: boolean,
 *   funnelActive: boolean,
 *   funnelPort: number|null,
 * }} TailscaleStatus
 */

/**
 * Candidate Windows `tailscale.exe` paths checked when `tailscale` is not yet in the running process's `PATH`
 * (for example, when Tailscale is installed while first-run setup is already running).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
function windowsTailscaleCandidates(env = process.env) {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA];
  /** @type {string[]} */
  const out = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const candidate = path.win32.join(root.trim(), 'Tailscale', 'tailscale.exe');
    if (!out.includes(candidate)) out.push(candidate);
  }
  return out;
}

/**
 * Extracts a safe `https://login.tailscale.com/...` URL from Tailscale CLI output, if present.
 * @param {string} output
 * @returns {string}
 */
function extractEnableUrl(output) {
  const match = String(output || '').match(FUNNEL_URL_PATTERN);
  if (!match) return '';
  const candidate = match[0].replace(/[).,;]+$/, '');
  try {
    const parsed = new URL(candidate);
    return parsed.origin === 'https://login.tailscale.com' ? parsed.href : '';
  } catch {
    return '';
  }
}

/**
 * Spawns one Tailscale binary directly without shell interpolation, optionally resolving immediately
 * once a complete `https://login.tailscale.com/...` approval URL is printed so interactive consent prompts
 * do not hang for the full CLI timeout.
 * @param {string} binary
 * @param {string[]} args
 * @param {{ timeoutMs: number, stopOnEnableUrl: boolean, spawnImpl: typeof spawn }} options
 * @returns {Promise<TailscaleRunResult>}
 */
function spawnTailscaleOnce(binary, args, { timeoutMs, stopOnEnableUrl, spawnImpl }) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let timedOut = false;
    let earlyEnableUrl = '';
    let settled = false;
    /** @type {NodeJS.Timeout|null} */
    let timeoutTimer = null;
    /** @type {NodeJS.Timeout|null} */
    let urlTimer = null;
    /** @type {NodeJS.Timeout|null} */
    let killGraceTimer = null;

    /** @type {import('node:child_process').ChildProcess|null} */
    let child = null;

    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (urlTimer) clearTimeout(urlTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      timeoutTimer = urlTimer = killGraceTimer = null;
    };

    /**
     * @param {TailscaleRunResult} result
     */
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    const stopChild = () => {
      if (!child) return;
      try {
        child.kill();
      } catch {
        /* Child already exited. */
      }
    };

    const checkForEnableUrl = () => {
      if (!stopOnEnableUrl || settled || earlyEnableUrl) return;
      const combined = `${stdout}\n${stderr}`;
      const rawMatch = combined.match(FUNNEL_URL_PATTERN);
      if (!rawMatch || rawMatch.index === undefined) return;
      const after = combined.slice(rawMatch.index + rawMatch[0].length);
      const settleWithUrl = () => {
        if (settled) return;
        const url = extractEnableUrl(`${stdout}\n${stderr}`);
        if (!url) return;
        earlyEnableUrl = url;
        stopChild();
        finish({ code: 1, stdout, stderr, earlyEnableUrl });
      };
      if (/\s/.test(after)) {
        settleWithUrl();
        return;
      }
      if (urlTimer) clearTimeout(urlTimer);
      urlTimer = setTimeout(settleWithUrl, URL_SETTLE_DEBOUNCE_MS);
    };

    try {
      child = spawnImpl(binary, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const err = /** @type {any} */ (error);
      finish({
        code: null,
        stdout: '',
        stderr: '',
        ...(typeof err?.code === 'string' ? { errorCode: err.code } : {}),
      });
      return;
    }

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      stopChild();
      killGraceTimer = setTimeout(() => {
        finish({ code: null, stdout, stderr, timedOut: true });
      }, KILL_GRACE_MS);
    }, timeoutMs);

    /**
     * @param {Buffer|string} chunk
     * @param {'stdout'|'stderr'} target
     */
    const onChunk = (chunk, target) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = MAX_OUTPUT_BYTES - totalBytes;
      if (remaining > 0) {
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        totalBytes += slice.length;
        const text = slice.toString('utf8');
        if (target === 'stdout') stdout += text;
        else stderr += text;
      }
      checkForEnableUrl();
    };

    if (child.stdout) child.stdout.on('data', chunk => onChunk(chunk, 'stdout'));
    if (child.stderr) child.stderr.on('data', chunk => onChunk(chunk, 'stderr'));

    child.on('error', error => {
      const err = /** @type {any} */ (error);
      finish({
        code: null,
        stdout,
        stderr,
        ...(typeof err?.code === 'string' ? { errorCode: err.code } : {}),
        ...(timedOut ? { timedOut: true } : {}),
      });
    });

    child.on('close', code => {
      finish({
        code: typeof code === 'number' ? code : null,
        stdout,
        stderr,
        ...(timedOut ? { timedOut: true } : {}),
      });
    });
  });
}

/**
 * Runs the `tailscale` binary directly without shell interpolation, falling back on Windows
 * to standard installation paths if `PATH` has not refreshed since Tailscale was installed.
 * @type {TailscaleRunner}
 */
async function runTailscale(
  args,
  {
    timeoutMs = PROBE_TIMEOUT_MS,
    stopOnEnableUrl = false,
    platform = process.platform,
    env = process.env,
    fileExists = fs.existsSync,
    spawnImpl = spawn,
  } = {},
) {
  const first = await spawnTailscaleOnce('tailscale', args, { timeoutMs, stopOnEnableUrl, spawnImpl });
  if (first.errorCode === 'ENOENT' && platform === 'win32') {
    for (const candidate of windowsTailscaleCandidates(env)) {
      let exists = false;
      try {
        exists = Boolean(fileExists(candidate));
      } catch {
        exists = false;
      }
      if (exists) {
        return spawnTailscaleOnce(candidate, args, { timeoutMs, stopOnEnableUrl, spawnImpl });
      }
    }
  }
  return first;
}

/**
 * Converts a Tailscale `Self.DNSName` (often ending in `.`) into an HTTPS origin, or `''` if invalid.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeDnsOrigin(raw) {
  if (typeof raw !== 'string') return '';
  const host = raw.trim().replace(/\.+$/, '').toLowerCase();
  if (!host || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || !host.includes('.')) return '';
  try {
    const parsed = new URL('https://' + host);
    if (parsed.protocol !== 'https:' || parsed.hostname !== host || parsed.pathname !== '/') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

/**
 * Whether `Self` capabilities from `tailscale status --json` indicate Funnel permission.
 * @param {any} self
 * @returns {boolean}
 */
function hasFunnelCapability(self) {
  if (!self || typeof self !== 'object') return false;
  const isFunnelCap = key =>
    typeof key === 'string' &&
    (key === 'funnel' ||
      key === 'https://tailscale.com/cap/funnel' ||
      key.startsWith('https://tailscale.com/cap/funnel'));
  if (Array.isArray(self.Capabilities) && self.Capabilities.some(isFunnelCap)) return true;
  if (self.CapMap && typeof self.CapMap === 'object' && Object.keys(self.CapMap).some(isFunnelCap)) return true;
  return false;
}

/**
 * Parses `tailscale funnel status --json` to detect whether Funnel is actively forwarding and to which local port.
 * @param {unknown} text
 * @returns {{ active: boolean, port: number|null }}
 */
function parseFunnelStatus(text) {
  if (typeof text !== 'string' || !text.trim()) return { active: false, port: null };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { active: false, port: null };
  }
  if (!data || typeof data !== 'object') return { active: false, port: null };
  const allowFunnel = data.AllowFunnel && typeof data.AllowFunnel === 'object' ? data.AllowFunnel : {};
  const activeKeys = Object.entries(allowFunnel)
    .filter(([, enabled]) => enabled === true)
    .map(([key]) => key);
  const active = activeKeys.length > 0;
  /** @type {number|null} */
  let port = null;
  if (active && data.Web && typeof data.Web === 'object') {
    for (const key of activeKeys) {
      const handlers = data.Web[key]?.Handlers;
      if (!handlers || typeof handlers !== 'object') continue;
      for (const handler of Object.values(handlers)) {
        const proxy = typeof handler?.Proxy === 'string' ? handler.Proxy : '';
        const match = proxy.match(/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})(?:\/|$)/i);
        if (match) {
          const parsedPort = Number(match[1]);
          if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
            port = parsedPort;
            break;
          }
        }
      }
      if (port !== null) break;
    }
  }
  return { active, port };
}

/**
 * Extracts a concise, sanitized error summary from Tailscale CLI output.
 * @param {string} stderr
 * @param {string} stdout
 * @returns {string}
 */
function summarizeError(stderr, stdout) {
  const lines = `${stderr || ''}\n${stdout || ''}`
    .split(/\r?\n/)
    .map(line => line.replace(/[\x00-\x1f\x7f]/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const informative = lines.find(line => !/^to enable,\s*visit:/i.test(line)) || lines[0];
  return informative.slice(0, 200);
}

/**
 * Probes local Tailscale state via `tailscale status --json` (and `tailscale funnel status --json` when logged in).
 * Never throws; returns a clean status summary when Tailscale is missing, logged out, or timed out.
 * @param {{ runner?: TailscaleRunner, timeoutMs?: number }} [options]
 * @returns {Promise<TailscaleStatus>}
 */
async function probeTailscale({ runner = runTailscale, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  /** @type {TailscaleStatus} */
  const missing = {
    installed: false,
    loggedIn: false,
    dnsName: '',
    funnelEnabled: false,
    funnelActive: false,
    funnelPort: null,
  };
  let statusRes;
  try {
    statusRes = await runner(['status', '--json'], { timeoutMs });
  } catch {
    return missing;
  }
  if (!statusRes || statusRes.errorCode === 'ENOENT') return missing;

  /** @type {TailscaleStatus} */
  const base = {
    installed: true,
    loggedIn: false,
    dnsName: '',
    funnelEnabled: false,
    funnelActive: false,
    funnelPort: null,
  };
  if (statusRes.timedOut || !statusRes.stdout || !statusRes.stdout.trim()) return base;

  let parsed;
  try {
    parsed = JSON.parse(statusRes.stdout);
  } catch {
    return base;
  }
  if (!parsed || typeof parsed !== 'object') return base;

  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState : '';
  const loggedIn = backendState === 'Running';
  if (!loggedIn) return base;

  const dnsName = normalizeDnsOrigin(parsed.Self?.DNSName);
  let funnelEnabled = hasFunnelCapability(parsed.Self);
  let funnelActive = false;
  /** @type {number|null} */
  let funnelPort = null;

  try {
    const funnelRes = await runner(['funnel', 'status', '--json'], { timeoutMs });
    if (funnelRes && funnelRes.code === 0 && !funnelRes.timedOut) {
      const funnel = parseFunnelStatus(funnelRes.stdout);
      funnelActive = funnel.active;
      funnelPort = funnel.port;
      if (funnelActive) funnelEnabled = true;
    }
  } catch {
    /* Funnel status is best-effort; status --json results still stand. */
  }

  return {
    installed: true,
    loggedIn: true,
    dnsName,
    funnelEnabled,
    funnelActive,
    funnelPort,
  };
}

/**
 * Runs `tailscale funnel --bg <port>` with a bounded timeout, surfacing Tailscale's one-click
 * browser approval link immediately when Funnel is not yet enabled on the tailnet, or falling back
 * cleanly with the exact one-line command if permissions or OS state block automatic setup.
 * @param {number} port
 * @param {{ runner?: TailscaleRunner, timeoutMs?: number }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   verified?: boolean,
 *   needsApproval?: boolean,
 *   command: string,
 *   error?: string,
 *   enableUrl?: string,
 *   status?: TailscaleStatus,
 * }>}
 */
async function enableTailscaleFunnel(port, { runner = runTailscale, timeoutMs = ENABLE_TIMEOUT_MS } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('Use a port from 1 to 65535'), { status: 400, expose: true });
  }
  const command = `tailscale funnel --bg ${port}`;
  let res;
  try {
    res = await runner(['funnel', '--bg', String(port)], { timeoutMs, stopOnEnableUrl: true });
  } catch {
    return {
      ok: false,
      command,
      error: 'Could not run Tailscale automatically. Run the command below in a terminal instead.',
    };
  }
  if (!res || res.errorCode === 'ENOENT') {
    return {
      ok: false,
      command,
      error: 'Tailscale was not found on this machine. Install Tailscale, then run the command below.',
    };
  }
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const enableUrl = res.earlyEnableUrl || extractEnableUrl(combined);
  if (enableUrl && (res.earlyEnableUrl || res.timedOut || res.code !== 0)) {
    return {
      ok: false,
      needsApproval: true,
      command,
      enableUrl,
      error:
        'Tailscale Funnel is not enabled on your tailnet yet. Open the approval link below, allow Funnel, then click Enable Tailscale Funnel again.',
    };
  }
  if (res.timedOut) {
    return {
      ok: false,
      command,
      error: 'Tailscale Funnel did not finish in time. Run the command below in a terminal instead.',
    };
  }
  if (res.code !== 0) {
    const detail = summarizeError(res.stderr, res.stdout);
    return {
      ok: false,
      command,
      error: detail || 'Could not enable Tailscale Funnel automatically. Run the command below in a terminal instead.',
    };
  }
  const probed = await probeTailscale({ runner, timeoutMs: PROBE_TIMEOUT_MS });
  const verified = Boolean(probed.funnelActive && (probed.funnelPort === null || probed.funnelPort === port));
  return {
    ok: true,
    verified,
    command,
    status: {
      ...probed,
      installed: true,
      loggedIn: probed.loggedIn,
      funnelEnabled: probed.funnelEnabled,
      funnelActive: probed.funnelActive,
      funnelPort: probed.funnelPort,
    },
  };
}

module.exports = {
  PROBE_TIMEOUT_MS,
  ENABLE_TIMEOUT_MS,
  windowsTailscaleCandidates,
  extractEnableUrl,
  runTailscale,
  normalizeDnsOrigin,
  parseFunnelStatus,
  probeTailscale,
  enableTailscaleFunnel,
};
