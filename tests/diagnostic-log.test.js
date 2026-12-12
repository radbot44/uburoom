'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DiagnosticLog } = require('../server/diagnostic-log');

const KiB = 1024;
const cap = 32 * KiB;
const now = new Date(2026, 10, 29, 12).getTime();
const today = '2026-11-29.jsonl';
const yesterday = '2026-11-28.jsonl';
const oldest = '2026-11-27.jsonl';

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uburoom-diagnostics-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function seed(dir, day, bytes) {
  const row = '{"source":"server","message":"archive"}';
  const line = size => row.padEnd(size - 1) + '\n';
  const fullLines = Math.floor((bytes - row.length - 1) / 1024);
  return fs.writeFile(path.join(dir, day), line(1024).repeat(fullLines) + line(bytes - fullLines * 1024));
}

async function sizes(dir) {
  const names = (await fs.readdir(dir)).sort();
  return Object.fromEntries(
    await Promise.all(names.map(async name => [name, (await fs.stat(path.join(dir, name))).size])),
  );
}

async function viewerRows(dir, day = today) {
  return (await fs.readFile(path.join(dir, day), 'utf8'))
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line))
    .filter(row => row.source === 'viewer');
}

function rows(at, first, length) {
  return Array.from({ length }, (_, i) => ({ at, ms: i, sequence: first + i, event: 'control-connected' }));
}

function recorder(dir, options = {}) {
  const warnings = [];
  const log = new DiagnosticLog({
    directory: dir,
    keepDays: 7,
    maxBytes: cap,
    now: () => now,
    logger: { warn: (...args) => warnings.push(args) },
    ...options,
  });
  return { log, warnings };
}

function upload(log, entries, title = 'Test video') {
  return log.viewer({
    viewerId: 'viewer',
    stream: 'stream',
    name: 'Test viewer',
    room: { roomId: 'room', name: 'Test room' },
    title,
    rows: entries,
  });
}

test('three flushes keep fresh viewer rows exactly once at the capacity limit', async t => {
  const dir = await directory(t);
  const title = '視聴 🌌';
  await Promise.all([seed(dir, oldest, 8 * KiB), seed(dir, yesterday, 8 * KiB), seed(dir, today, 16 * KiB - 1024)]);
  const { log, warnings } = recorder(dir);
  try {
    for (const first of [1, 11, 21]) {
      assert.equal(upload(log, rows(now, first, 10), title), 10);
      await log.flush();
      const onDisk = await sizes(dir);
      assert.deepEqual(Object.keys(onDisk), [yesterday, today]);
      assert.equal(onDisk[yesterday], 8 * KiB);
      assert.ok(onDisk[today] + onDisk[yesterday] <= cap);
    }
    assert.equal(upload(log, rows(now, 1, 10), title), 0);
    await log.flush();
    const saved = await viewerRows(dir);
    assert.deepEqual(
      saved.map(row => row.sequence),
      rows(now, 1, 30).map(row => row.sequence),
    );
    assert.ok(saved.every(row => row.title === title));
    assert.deepEqual(warnings, []);
  } finally {
    await log.close();
  }
});

test('an in-retention archive stays until a multibyte batch needs its space', async t => {
  const dir = await directory(t);
  const maxBytes = 4096;
  await Promise.all([seed(dir, yesterday, 1024), seed(dir, today, 2048)]);
  const { log } = recorder(dir, { maxBytes });
  try {
    upload(log, rows(now, 1, 1));
    await log.flush();
    const before = await sizes(dir);
    assert.equal(before[yesterday], 1024);
    const title = '界'.repeat(200);
    upload(log, rows(now, 2, 1), title);
    await log.flush();
    const after = await sizes(dir);
    assert.deepEqual(Object.keys(after), [today]);
    assert.ok(after[today] <= maxBytes);
    const growth = after[today] - before[today];
    const free = maxBytes - before[today] - before[yesterday];
    assert.ok(growth > free && growth - (Buffer.byteLength(title) - title.length) <= free);
    assert.equal((await viewerRows(dir)).at(-1).title, title);
  } finally {
    await log.close();
  }
});

test('impossible batches preserve today and do not waste archived days', async t => {
  const dir = await directory(t);
  await Promise.all([seed(dir, yesterday, 64), seed(dir, today, 4032)]);
  const { log, warnings } = recorder(dir, { maxBytes: 4096 });
  try {
    for (const sequence of [1, 2]) {
      assert.equal(upload(log, rows(now, sequence, 1)), 1);
      await log.flush();
    }
    assert.deepEqual(await sizes(dir), { [yesterday]: 64, [today]: 4032 });
    assert.equal(warnings.length, 1);
  } finally {
    await log.close();
  }
});

test('startup expiration, periodic pruning and shutdown writes share the same queue', async t => {
  const dir = await directory(t);
  await Promise.all([seed(dir, oldest, 1024), seed(dir, yesterday, 1024)]);
  let clock = now;
  const { log } = recorder(dir, { keepDays: 2, now: () => clock });
  try {
    upload(log, rows(now, 1, 1));
    const first = log.flush();
    assert.deepEqual(Object.keys(await first.then(() => sizes(dir))), [yesterday, today]);
    clock = new Date(2026, 10, 30, 12).getTime();
    const next = '2026-11-30.jsonl';
    upload(log, rows(clock, 2, 1));
    const writing = log.flush();
    const pruning = log.prune();
    upload(log, rows(clock, 3, 1));
    await log.close();
    await Promise.all([writing, pruning]);
    const saved = await sizes(dir);
    assert.deepEqual(Object.keys(saved), [today, next]);
    assert.equal(log.total(), saved[today] + saved[next]);
    assert.deepEqual(
      (await viewerRows(dir, next)).map(row => row.sequence),
      [2, 3],
    );
  } finally {
    await log.close();
  }
});

test('authenticated HTTPS uploads still acknowledge acceptance and persist at capacity', async t => {
  const dir = await directory(t);
  const { fixture } = require('./helpers/account-app');
  await Promise.all([seed(dir, yesterday, 8 * KiB), seed(dir, today, 24 * KiB - 1024)]);
  const f = await fixture(t, undefined, {
    diagnostics: { enabled: true, directory: dir, keepDays: 7, maxBytes: cap, now: () => now },
  });
  const route = '/api/watch/diagnostics';
  const release = Promise.withResolvers();
  try {
    const host = f.browser();
    const viewerId = randomUUID();
    assert.equal((await host.discord('host')).status, 302);
    const created = await host.post('/api/watch/rooms', { name: 'Diagnostics room' });
    const roomId = created.body.id;
    assert.ok(roomId);
    assert.equal((await host.request(`/api/watch/rooms/${roomId}?viewer=${viewerId}`)).status, 200);
    const data = { roomId, viewerId, stream: randomUUID(), rows: rows(now, 1, 10) };
    assert.equal((await f.browser().request(route, data)).status, 401);
    const response = await host.post(route, data);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { kept: 10 });
    assert.deepEqual((await host.post(route, data)).body, { kept: 0 });

    const checked = Promise.withResolvers();
    const { watch } = f.app;
    const canView = watch.canView.bind(watch);
    t.mock.method(watch, 'canView', async (room, actor) => {
      const allowed = await canView(room, actor);
      checked.resolve();
      await release.promise;
      return allowed;
    });
    const lastUpload = host.post(route, { ...data, rows: rows(now, 11, 1) });
    await Promise.race([checked.promise, lastUpload.then(() => assert.fail('Upload did not reach the access check'))]);
    const closing = f.app.close();
    release.resolve();
    assert.deepEqual((await lastUpload).body, { kept: 1 });
    await closing;
  } finally {
    release.resolve();
    await f.app.close();
  }
  const saved = await sizes(dir);
  assert.deepEqual(Object.keys(saved), [today]);
  assert.ok(saved[today] <= cap);
  assert.deepEqual(
    (await viewerRows(dir)).map(row => row.sequence),
    rows(now, 1, 11).map(row => row.sequence),
  );
});

test('event-loop diagnostics report excess delay once and ignore wall clock jumps', async t => {
  const dir = await directory(t);
  let wall = now;
  const { log } = recorder(dir, { now: () => wall });
  const start = log.lastTick;
  log.sampleLoop(start + 50);
  wall += 3600000;
  log.sampleLoop(start + 100);
  log.sampleLoop(start + 400);
  log.sampleLoop(start + 450);
  await log.close();
  const line = JSON.parse(await fs.readFile(path.join(dir, today), 'utf8'));
  assert.equal(line.tag, 'EventLoop');
  assert.equal(line.delayMs, 250);
  assert.equal(line.source, 'server');
});
