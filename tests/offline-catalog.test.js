'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOfflineCatalog, requestKey } = require('../web/watch/offline-catalog.js');

/** The catalog's store, in memory. */
function memoryBackend() {
  const entries = new Map();
  let owner;
  return {
    entries,
    get: async key => entries.get(key),
    put: async entry => void entries.set(entry.key, { ...entry }),
    remove: async keys => keys.forEach(key => entries.delete(key)),
    list: async () => [...entries.values()].map(({ key, size, used }) => ({ key, size, used })),
    clear: async () => entries.clear(),
    owner: async () => owner,
    setOwner: async value => {
      owner = value;
    },
  };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const unreachable = () => Promise.reject(new TypeError('Failed to fetch'));

test('a saved answer stands in only when the server cannot be reached', async () => {
  const backend = memoryBackend();
  let clock = 1000;
  const catalog = createOfflineCatalog({ backend, now: () => clock });
  await catalog.use('account-1', 'Ana');
  const states = [];
  catalog.subscribe(state => states.push(state.offline));
  const args = { section: '1', sort: 'title', seed: 'a' };
  assert.deepEqual(await catalog.request('library.browse', args, async () => ({ items: [1] })), { items: [1] });
  await settle();
  clock = 5000;
  // Arguments in another order and another shuffle seed read the same saved answer.
  const offline = await catalog.request('library.browse', { seed: 'b', sort: 'title', section: '1' }, unreachable);
  assert.deepEqual(offline, { items: [1] });
  assert.deepEqual(catalog.state, { offline: true, savedAt: 1000 });
  // An answer from the server is never replaced by a saved one, nor is a cancelled request.
  const refused = Object.assign(new Error('Forbidden'), { status: 403 });
  await assert.rejects(
    catalog.request('library.browse', args, () => Promise.reject(refused)),
    refused,
  );
  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
  await assert.rejects(
    catalog.request('library.browse', args, () => Promise.reject(aborted)),
    aborted,
  );
  // Nothing saved: the truthful answer is that it needs a connection.
  await assert.rejects(catalog.request('library.browse', { section: '2' }, unreachable), /Needs a connection/);
  // Reads that are not kept (availability, links) are never answered from the catalog.
  await assert.rejects(catalog.request('library.availability', {}, unreachable), TypeError);
  await catalog.request('library.browse', args, async () => ({ items: [2] }));
  assert.deepEqual(states, [true, false]);
});

test('a room connection still opening counts only once the server is known to be unreachable', async () => {
  const catalog = createOfflineCatalog({ backend: memoryBackend() });
  await catalog.use('account-1');
  await catalog.request('library.shelves', {}, async () => ({ rows: [] }));
  await settle();
  const connecting = () =>
    Promise.reject(Object.assign(new TypeError('Room connection unavailable'), { connecting: true }));
  await assert.rejects(catalog.request('library.shelves', {}, connecting), /Room connection unavailable/);
  assert.equal(catalog.state.offline, false);
  await assert.rejects(catalog.request('library.browse', {}, unreachable), /Needs a connection/);
  await catalog.request('library.browse', {}, unreachable).catch(() => {});
  catalog.seed('library.browse', {}, { items: [] });
  await settle();
  await catalog.request('library.browse', {}, unreachable);
  assert.deepEqual(await catalog.request('library.shelves', {}, connecting), { rows: [] });
  catalog.reachable();
  assert.equal(catalog.state.offline, false);
});

test('signing out, or another account signing in, clears the saved catalog', async () => {
  const backend = memoryBackend();
  const catalog = createOfflineCatalog({ backend });
  await catalog.use('account-1', 'Ana');
  catalog.seed('library.browse', {}, { items: ['ana'] });
  await settle();
  assert.equal(backend.entries.size, 1);
  // The same account again (another page load) keeps it.
  await createOfflineCatalog({ backend }).use('account-1', 'Ana');
  assert.equal(backend.entries.size, 1);
  await catalog.use('account-2', 'Ben');
  assert.equal(backend.entries.size, 0);
  await assert.rejects(catalog.request('library.browse', {}, unreachable), /Needs a connection/);
  catalog.seed('library.browse', {}, { items: ['ben'] });
  await settle();
  await catalog.forget();
  assert.equal(backend.entries.size, 0);
  assert.equal(await catalog.owner(), undefined);
  // With no one signed in nothing is kept.
  catalog.seed('library.browse', {}, { items: [] });
  await settle();
  assert.equal(backend.entries.size, 0);
});

test('past its cap the catalog lets the least recently used entries go', async () => {
  const backend = memoryBackend();
  let clock = 0;
  const catalog = createOfflineCatalog({ backend, now: () => ++clock, capBytes: 1000, capEntries: 100 });
  await catalog.use('account-1');
  for (let index = 0; index < 8; index++) {
    catalog.seed('library.item', { item: String(index) }, { text: 'x'.repeat(100) });
    await settle();
  }
  const kept = [...backend.entries.keys()].map(key => key.split('\n')[1]);
  assert.ok(kept.length < 8 && kept.length > 0);
  assert.ok(kept.includes(requestKey('library.item', { item: '7' })));
  assert.ok(!kept.includes(requestKey('library.item', { item: '0' })));
});
