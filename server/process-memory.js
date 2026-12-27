'use strict';
// @ts-check
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { Socket } = require('node:net');

const DEADLINE = 5000;
const POWERSHELL = ['-NoProfile', '-NonInteractive', '-Command'];

// Open a fresh process object for every check, even for consecutive samples of the
// same PID. Reading EOF ends the helper when Node exits, including abrupt shutdown.
const MONITOR = `
$ErrorActionPreference = 'Stop'
while ($null -ne ($line = [Console]::ReadLine())) {
  $fields = $line.Split(' ')
  $target = $null
  try {
    $target = [Diagnostics.Process]::GetProcessById([int]$fields[1])
    $bytes = [Math]::Max($target.WorkingSet64, $target.PrivateMemorySize64)
  } catch {
    $bytes = 0
  } finally {
    if ($null -ne $target) { $target.Dispose() }
  }
  [Console]::WriteLine($fields[0] + ' ' + $bytes)
}`;

/** @returns {Promise<number>} */
function sampleOnce(pid, timeout = DEADLINE) {
  const windows = process.platform === 'win32';
  const binary = windows ? 'powershell.exe' : 'ps';
  const args = windows
    ? [
        ...POWERSHELL,
        `$p=Get-Process -Id ${pid} -ErrorAction Stop; [Math]::Max($p.WorkingSet64,$p.PrivateMemorySize64)`,
      ]
    : ['-o', 'rss=', '-p', String(pid)];
  return new Promise((resolve, reject) =>
    execFile(binary, args, { windowsHide: true, timeout, maxBuffer: 1024 }, (error, stdout) => {
      if (error) return reject(error);
      const bytes = Number(stdout.trim()) * (windows ? 1 : 1024);
      Number.isSafeInteger(bytes) && bytes > 0 ? resolve(bytes) : reject(new Error('Process memory unavailable'));
    }),
  );
}

// One helper serves all active media processes. Each watcher already limits itself
// to one outstanding check. Never apply an old helper's replies to a new request.
function windowsMemory(launch = spawn, fallback = sampleOnce) {
  let worker,
    idle,
    sequence = 0,
    retryAt = 0;
  const waiting = new Map();
  function open() {
    const child = launch('powershell.exe', [...POWERSHELL, MONITOR], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    function stop(failed = true) {
      if (worker?.child !== child) return;
      worker = undefined;
      clearTimeout(idle);
      if (failed) retryAt = performance.now() + 30000;
      for (const { timer, resolve } of waiting.values()) {
        clearTimeout(timer);
        resolve(undefined);
      }
      waiting.clear();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.kill('SIGKILL');
    }
    const fail = () => stop();
    child.on('error', fail);
    child.on('close', fail);
    if (!child.stdin || !child.stdout) throw new Error('Process monitor unavailable');
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.on('end', fail);
    // Only outstanding query deadlines should keep a closing server alive.
    child.unref();
    for (const pipe of [child.stdin, child.stdout]) if (pipe instanceof Socket) pipe.unref();
    let pending = '';
    child.stdout.on('data', chunk => {
      if (worker?.child !== child) return;
      const lines = (pending + chunk.toString('utf8')).split('\n');
      pending = lines.pop();
      if (pending.length > 64) return fail();
      for (const line of lines) {
        const match = /^(\d+) (\d+)\r?$/.exec(line);
        const entry = match && waiting.get(Number(match[1]));
        if (!entry || !Number.isSafeInteger(Number(match[2]))) return fail();
        clearTimeout(entry.timer);
        waiting.delete(Number(match[1]));
        entry.resolve(Number(match[2]));
        if (!waiting.size) idle = setTimeout(() => stop(false), 10000).unref();
      }
    });
    return { child, fail };
  }
  return async pid => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) throw new Error('Invalid process id');
    const started = performance.now();
    if (started < retryAt) return fallback(pid);
    if (!worker) {
      try {
        worker = open();
      } catch {
        retryAt = started + 30000;
        return fallback(pid);
      }
    }
    clearTimeout(idle);
    const bytes = await new Promise(resolve => {
      const id = ++sequence;
      const timer = setTimeout(worker.fail, 3000);
      waiting.set(id, { resolve, timer });
      try {
        worker.child.stdin.write(id + ' ' + pid + '\n');
      } catch {
        worker.fail();
      }
    });
    if (bytes) return bytes;
    // A broken pipe or stalled helper gets an independent check inside the
    // original five-second budget. A missing process is a per-PID failure.
    const remaining = Math.floor(DEADLINE - (performance.now() - started));
    if (bytes === undefined && remaining > 0) return fallback(pid, remaining);
    throw new Error('Process memory unavailable');
  };
}

const windows = windowsMemory();
async function processMemory(pid) {
  if (process.platform === 'linux') {
    const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
    return Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] || 0) * 1024;
  }
  return process.platform === 'win32' ? windows(pid) : sampleOnce(pid);
}
module.exports = { processMemory, windowsMemory };
