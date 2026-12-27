'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const https = require('node:https');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../server/app');
const { CircuitBreaker, resilientFetch } = require('../server/resilience');
const { Plex } = require('../server/sources/plex/plex');
const { run } = require('../server/media-tools');
const { processMemory, windowsMemory } = require('../server/process-memory');
const { runOperation, currentSignal, SharedTask } = require('../server/operation');

test('work armed by a finished operation outlives that operation and its cancellation', async () => {
  const lifetime = new AbortController();
  let timer;
  const fired = new Promise(resolve => {
    timer = resolve;
  });
  await runOperation(lifetime.signal, async () => {
    setTimeout(() => timer(currentSignal()), 20);
    assert.ok(currentSignal());
  });
  lifetime.abort();
  assert.equal(await fired, undefined, 'a later autoplay timer must not inherit an expired request');
  const cancelled = new AbortController();
  const running = runOperation(cancelled.signal, async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    return currentSignal().aborted;
  });
  cancelled.abort();
  assert.equal(await running, true, 'running work still observes cancellation');
});

test('shared work survives a gap between consumers but not their lasting absence', async t => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const gone = () => new AbortController();
  let finish;
  const task = new SharedTask(
    signal =>
      new Promise((resolve, reject) => {
        finish = resolve;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    { idleMs: 40 },
  );
  const first = gone(),
    waiting = assert.rejects(task.join(first.signal));
  await new Promise(resolve => setTimeout(resolve, 5));
  first.abort();
  await waiting;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(task.signal.aborted, false, 'a timed-out poller does not restart slow preparation');
  const second = task.join();
  finish('ready');
  assert.equal(await second, 'ready');
  const idle = new SharedTask(
    signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    { idleMs: 10 },
  );
  const leaving = gone(),
    left = assert.rejects(idle.join(leaving.signal));
  await new Promise(resolve => setTimeout(resolve, 5));
  leaving.abort();
  await left;
  await assert.rejects(idle.promise);
  assert.equal(idle.signal.aborted, true);
});

test('circuit breaker bounds failures, respects rate limits and allows exactly one recovery probe', async () => {
  let now = 0,
    calls = 0;
  const circuit = new CircuitBreaker({ threshold: 2, cooldown: 100, now: () => now });
  const failed = () =>
    circuit.run(async () => {
      calls++;
      throw Object.assign(new Error('Unavailable'), { status: 503 });
    });
  await assert.rejects(failed());
  await assert.rejects(failed());
  await assert.rejects(failed());
  assert.equal(calls, 2);
  now = 101;
  let finish;
  const probe = circuit.run(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  await assert.rejects(
    circuit.run(() => {
      throw new Error('Must not run');
    }),
  );
  finish('ok');
  assert.equal(await probe, 'ok');
  assert.equal(await circuit.run(async () => 42), 42);
  for (let i = 0; i < 6; i++)
    await assert.rejects(
      circuit.run(() => {
        throw Object.assign(new Error('Denied'), { status: 403 });
      }),
    );
  assert.equal(await circuit.run(async () => true), true, 'user access denials do not trip an integration breaker');
});

test('Plex circuits isolate principals and bound 429 retries without exposing upstream bodies', async () => {
  let calls = 0;
  const plex = new Plex({ url: 'https://plex.invalid', token: 'owner' }, async (url, options) => {
    calls++;
    return options.headers['X-Plex-Token'] === 'bad'
      ? new Response('secret', { status: 429, headers: { 'Retry-After': '60' } })
      : new Response('{}');
  });
  try {
    const bad = plex.scope('bad', 'bad'),
      good = plex.scope('good', 'good');
    await assert.rejects(bad.request('/'), error => error.status === 429 && !error.message.includes('secret'));
    await assert.rejects(bad.request('/'), error => error.status === 503);
    assert.equal(calls, 1);
    assert.equal((await good.request('/')).status, 200);
    assert.equal(calls, 2);
  } finally {
    await plex.close();
  }
});

test('integration requests retain a hard deadline with a caller signal', async () => {
  const request = resilientFetch(
    async (url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    { timeoutMs: 15 },
  );
  const timer = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(request('https://fixture.invalid', { signal: new AbortController().signal }), {
      name: 'TimeoutError',
    });
  } finally {
    clearTimeout(timer);
  }
});

test('streaming responses manage continuous bodies, idle stalls, backpressure, caller abort, and resource cleanup', async () => {
  // 1. Continuous slow body past header deadline
  const slowFetcher = async (url, { signal }) => {
    const stream = new ReadableStream({
      async start(controller) {
        for (let i = 0; i < 4; i++) {
          await new Promise(r => setTimeout(r, 15));
          if (signal.aborted) return;
          controller.enqueue(new Uint8Array([i]));
        }
        controller.close();
      },
    });
    return new Response(stream);
  };
  const streamingRequest = resilientFetch(slowFetcher, { timeoutMs: 25, idleTimeoutMs: 30 });
  const res = await streamingRequest('https://stream.invalid', { streaming: true });
  const reader = res.body.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(...value);
  }
  assert.deepEqual(chunks, [0, 1, 2, 3], 'continuous slow body completes past the header deadline');

  // 2. Idle stalls trigger timeout
  const stalledFetcher = async (url, { signal }) => {
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new Uint8Array([1]));
        await new Promise(r => {
          signal.addEventListener('abort', r, { once: true });
        });
      },
    });
    return new Response(stream);
  };
  const stalledRequest = resilientFetch(stalledFetcher, { timeoutMs: 30, idleTimeoutMs: 25 });
  const stalledRes = await stalledRequest('https://stalled.invalid', { streaming: true });
  const stalledReader = stalledRes.body.getReader();
  const first = await stalledReader.read();
  assert.equal(first.value[0], 1);
  await assert.rejects(stalledReader.read(), error => error.name === 'TimeoutError' || error.message.includes('idle'));

  // 3. Consumer backpressure pause does not trip idle timeout
  const backpressureFetcher = async () => {
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new Uint8Array([10]));
        controller.enqueue(new Uint8Array([20]));
        controller.close();
      },
    });
    return new Response(stream);
  };
  const backpressureRequest = resilientFetch(backpressureFetcher, { timeoutMs: 30, idleTimeoutMs: 25 });
  const backpressureRes = await backpressureRequest('https://backpressure.invalid', { streaming: true });
  const bpReader = backpressureRes.body.getReader();
  const bpFirst = await bpReader.read();
  assert.equal(bpFirst.value[0], 10);
  await new Promise(r => setTimeout(r, 50));
  const bpSecond = await bpReader.read();
  assert.equal(bpSecond.value[0], 20);
  const bpThird = await bpReader.read();
  assert.equal(bpThird.done, true);

  // 4. Caller abort promptly cancels upstream body without tripping circuit breaker
  let upstreamCancelled = false;
  const abortCtrl = new AbortController();
  const cancelFetcher = async (url, { signal }) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([42]));
      },
      cancel() {
        upstreamCancelled = true;
      },
    });
    signal.addEventListener(
      'abort',
      () => {
        upstreamCancelled = true;
      },
      { once: true },
    );
    return new Response(stream);
  };
  const cancelReq = resilientFetch(cancelFetcher, { timeoutMs: 50, idleTimeoutMs: 50 });
  const cancelRes = await cancelReq('https://stream.invalid', { streaming: true, signal: abortCtrl.signal });
  const cancelReader = cancelRes.body.getReader();
  await cancelReader.read();
  abortCtrl.abort();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(upstreamCancelled, true, 'caller abort promptly cancels streaming body');

  const callerAbort = new AbortController();
  const callerAbortedFetcher = async (url, { signal }) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Underlying abort'));
      signal.addEventListener('abort', () => reject(new Error('Underlying abort')), { once: true });
    });
  const abortReq = resilientFetch(callerAbortedFetcher, { timeoutMs: 1000 });
  callerAbort.abort();
  await assert.rejects(
    abortReq('https://stream.invalid', { streaming: true, signal: callerAbort.signal }),
    err => err.callerAborted === true,
  );
  const okReq = resilientFetch(async () => new Response('ok'));
  assert.equal(await okReq('https://ok.invalid').then(r => r.text()), 'ok');

  // 5. Caller abort listeners cleaned up, reader lock released, and HEAD method handled
  const cleanupAbort = new AbortController();
  let listenerRemoved = false;
  const origRemove = cleanupAbort.signal.removeEventListener.bind(cleanupAbort.signal);
  cleanupAbort.signal.removeEventListener = (type, ...args) => {
    if (type === 'abort') listenerRemoved = true;
    return origRemove(type, ...args);
  };
  const upstreamStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    },
  });
  const cleanFetcher = async () => new Response(upstreamStream);
  const cleanReq = resilientFetch(cleanFetcher);
  const cleanRes = await cleanReq('https://stream.invalid', { streaming: true, signal: cleanupAbort.signal });
  const cleanReader = cleanRes.body.getReader();
  const cleanFirst = await cleanReader.read();
  assert.equal(cleanFirst.value[0], 1);
  const cleanDone = await cleanReader.read();
  assert.equal(cleanDone.done, true);
  assert.equal(listenerRemoved, true, 'abort listener removed after stream finishes');
  assert.equal(upstreamStream.locked, false, 'upstream reader lock released');

  const headReq = resilientFetch(async () => new Response(null));
  const headRes = await headReq('https://stream.invalid', {
    streaming: true,
    method: 'HEAD',
    signal: cleanupAbort.signal,
  });
  assert.equal(headRes.status, 200);
});

test('discarding a streaming range cancels its upstream body and releases the reader', async () => {
  for (const buffered of [false, true]) {
    const cancelled = [];
    const upstream = new ReadableStream({
      start(controller) {
        if (buffered) controller.enqueue(new Uint8Array([1]));
      },
      cancel(reason) {
        cancelled.push(reason);
      },
    });
    let signal;
    const request = resilientFetch(async (url, options) => {
      signal = options.signal;
      return new Response(upstream, { status: 206 });
    });
    const response = await request('https://stream.invalid', { streaming: true });
    const reason = new Error('Range no longer needed');
    await response.body.cancel(reason);
    assert.deepEqual(cancelled, [reason]);
    assert.equal(upstream.locked, false);
    assert.equal(signal.reason, reason);
  }
});

test('tool runner drains stderr, bounds output and kills timed-out or over-budget processes', async () => {
  const binary = process.execPath;
  assert.equal(
    (
      await run(binary, ['-e', 'process.stderr.write("x".repeat(200000));process.stdout.write("ok")'], undefined, 2000)
    ).toString(),
    'ok',
  );
  await assert.rejects(
    run(binary, ['-e', 'process.stdout.write("x".repeat(200000))'], undefined, 2000, 1024),
    /output exceeded/,
  );
  await assert.rejects(
    run(binary, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], undefined, 100),
    /timed out/,
  );
  await assert.rejects(
    run(binary, ['-e', 'setInterval(()=>{},1000)'], undefined, 2000, 1024, undefined, {
      memory: async () => 2048,
      memoryLimit: 1024,
      memoryInterval: 10,
    }),
    /memory limit/,
  );
  await assert.rejects(
    run(binary, ['-e', 'setInterval(()=>{},1000)'], undefined, 2000, 1024, undefined, {
      memory: async () => {
        throw new Error('Unavailable');
      },
      memoryInterval: 10,
    }),
    /monitoring unavailable/,
  );
  const completed = await run(
    binary,
    ['-e', 'process.stdout.write("complete");setInterval(()=>{},1000)'],
    undefined,
    2000,
    1024,
    undefined,
    { outputComplete: bytes => bytes.toString() === 'complete' },
  );
  assert.equal(
    completed.toString(),
    'complete',
    'validated output completion waits for child close without waiting for a future sparse packet',
  );
  await assert.rejects(
    run(binary, ['-e', 'process.stdout.write("invalid");setInterval(()=>{},1000)'], undefined, 2000, 1024, undefined, {
      outputComplete: () => {
        throw new Error('Invalid subtitle packets');
      },
    }),
    /Invalid subtitle packets/,
  );
  assert.ok((await processMemory(process.pid)) > 0, 'native process inspection reports actual memory');
});

function memoryWorker() {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    unref() {},
    kill() {
      this.killed = true;
    },
  });
}

test('Windows memory checks reuse a worker, isolate missing PIDs and retire the idle worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workers = [];
  const memory = windowsMemory(
    () => {
      const child = memoryWorker();
      workers.push(child);
      return child;
    },
    () => assert.fail('unexpected fallback'),
  );
  await assert.rejects(memory(-1), /Invalid process id/);
  assert.equal(workers.length, 0);
  const first = memory(42),
    second = memory(43);
  assert.equal(workers.length, 1);
  const [child] = workers;
  assert.equal(child.stdin.read().toString(), '1 42\n2 43\n');
  child.stdout.write('2 8000');
  child.stdout.write('000000\r\n1 0\r\n');
  await assert.rejects(first, /memory unavailable/);
  assert.equal(await second, 8000000000);
  t.mock.timers.tick(9000);
  const fresh = memory(43);
  t.mock.timers.tick(1000);
  assert.ok(!child.killed, 'the idle deadline cannot kill an active check');
  child.stdout.write('3 1200\n');
  assert.equal(await fresh, 1200);
  t.mock.timers.tick(10000);
  assert.equal(child.killed, true);
  const next = memory(44);
  assert.equal(workers.length, 2);
  child.emit('close');
  workers[1].stdout.write('4 2400\n');
  assert.equal(await next, 2400);
});

test('a stuck memory worker gives all its checks a bounded fallback and backs off before restarting', async t => {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const workers = [],
    attempts = [];
  const memory = windowsMemory(
    () => {
      const child = memoryWorker();
      workers.push(child);
      return child;
    },
    async (pid, timeout) => {
      attempts.push({ pid, timeout });
      if (pid === 8) throw new Error('Unavailable');
      return 32768;
    },
  );
  const first = memory(7),
    second = memory(8);
  now = 3000;
  t.mock.timers.tick(3000);
  await assert.rejects(second, /Unavailable/);
  assert.equal(await first, 32768);
  assert.equal(workers[0].killed, true);
  assert.deepEqual(attempts, [
    { pid: 7, timeout: 2000 },
    { pid: 8, timeout: 2000 },
  ]);
  assert.equal(await memory(9), 32768);
  assert.equal(workers.length, 1);
  now += 30000;
  const restarted = memory(10);
  workers[0].emit('close');
  workers[1].emit('error', new Error('broken pipe'));
  assert.equal(await restarted, 32768);
  assert.equal(workers[1].killed, true);
});

test('malformed worker output cannot be treated as a memory sample', async () => {
  const child = memoryWorker();
  const memory = windowsMemory(
    () => child,
    async () => {
      throw new Error('Unavailable');
    },
  );
  const check = memory(123);
  child.stdout.write('1 unavailable\n');
  await assert.rejects(check, /Unavailable/);
  assert.equal(child.killed, true);
});

test('app.close closes idle HTTPS keep-alive sockets promptly and checkpoints SQLite WAL', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-shutdown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'credentials.key');
  const dbFile = path.join(dir, 'accounts.sqlite');
  fs.writeFileSync(keyFile, crypto.randomBytes(32));
  const cert = fs.readFileSync(path.join(__dirname, '../certs/server-cert.pem'));
  const key = fs.readFileSync(path.join(__dirname, '../certs/server-key.pem'));
  const app = createApp({
    cert,
    key,
    publicUrl: 'https://localhost:0',
    accountFile: dbFile,
    credentialKeyFile: keyFile,
    ownerId: 'owner-1',
    clientId: '100000000000000010',
    clientSecret: 'fixture-secret',
    guildId: 'guild',
    channels: ['commands'],
    unifiedAccounts: true,
  });
  const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 60000, ca: cert });
  t.after(async () => {
    agent.destroy();
    await app.close().catch(() => {});
  });
  app.registry.meta('shutdownDrain', 'ok');
  await app.registry.flush();
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  await new Promise((resolve, reject) => {
    const req = https.request({ hostname: 'localhost', port, path: '/health', method: 'GET', agent, ca: cert }, res => {
      res.resume();
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    Object.values(agent.freeSockets).flat().length,
    1,
    'keep-alive client socket should remain open and idle before shutdown',
  );
  const started = performance.now();
  await app.close();
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 2000, `expected prompt close with idle keep-alive socket, took ${elapsedMs.toFixed(1)} ms`);
  await app.close();
  const walFile = dbFile + '-wal';
  assert.ok(!fs.existsSync(walFile) || fs.statSync(walFile).size === 0, 'WAL should be checkpointed and truncated');
  const ro = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const row = ro.prepare('SELECT value FROM meta WHERE key = ?').get('shutdownDrain');
    assert.equal(row?.value, 'ok');
  } finally {
    ro.close();
  }
});
