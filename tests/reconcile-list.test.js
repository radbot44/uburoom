// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { stubDocument, element } = require('./helpers/watch-module');

let reconcileList;

test.before(async () => {
  const mod = await import(pathToFileURL(path.resolve(__dirname, '../web/watch-controls.js')).href);
  reconcileList = mod.reconcileList;
});

test('reconcileList handles initial mount, empty transitions, and leftover unkeyed cleanup', () => {
  const doc = stubDocument();
  const parent = doc.createElement('div');
  let emptyCalls = 0;
  let replaceCalls = 0;
  const origReplace = parent.replaceChildren.bind(parent);
  parent.replaceChildren = (...args) => {
    replaceCalls++;
    return origReplace(...args);
  };
  const removed = [];
  const opts = {
    key: item => item.id,
    empty: () => {
      emptyCalls++;
      const p = doc.createElement('p');
      p.textContent = 'Empty';
      return p;
    },
    create(entry) {
      const row = doc.createElement('div');
      row.dataset.id = entry.item.id;
      return { el: row, refs: { row } };
    },
    patch(entry) {
      entry.el.textContent = entry.item.label;
    },
    remove(entry) {
      removed.push(entry.key);
    },
  };

  reconcileList(parent, [], opts);
  assert.equal(emptyCalls, 1);
  assert.equal(replaceCalls, 1);
  assert.equal(parent.children.length, 1);
  assert.equal(parent.children[0].textContent, 'Empty');

  // Repeated empty render does not recreate placeholder or call replaceChildren again.
  reconcileList(parent, [], opts);
  assert.equal(emptyCalls, 1);
  assert.equal(replaceCalls, 1);

  // Transition empty -> populated removes empty placeholder and any stray unkeyed node.
  const stray = doc.createElement('span');
  parent.append(stray);
  reconcileList(
    parent,
    [
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
    ],
    opts,
  );
  assert.deepEqual(
    parent.children.map(c => c.dataset.id),
    ['a', 'b'],
  );
  assert.equal(stray.parentNode, null);

  // Transition populated -> empty invokes remove() for each tracked row and mounts empty().
  reconcileList(parent, [], opts);
  assert.deepEqual(removed, ['a', 'b']);
  assert.equal(emptyCalls, 2);
  assert.equal(parent.children.length, 1);
  assert.equal(parent.children[0].textContent, 'Empty');
});

test('reconcileList performs zero DOM moves on steady-state updates and preserves node identity', () => {
  const doc = stubDocument();
  const parent = doc.createElement('div');
  let createCount = 0;
  let insertCount = 0;
  const origInsertBefore = parent.insertBefore.bind(parent);
  parent.insertBefore = (node, ref) => {
    insertCount++;
    return origInsertBefore(node, ref);
  };

  const opts = {
    key: item => item.id,
    create() {
      createCount++;
      const el = doc.createElement('article');
      return { el };
    },
    patch(entry) {
      entry.el.textContent = entry.item.text;
    },
  };

  reconcileList(
    parent,
    [
      { id: '1', text: 'One' },
      { id: '2', text: 'Two' },
      { id: '3', text: 'Three' },
    ],
    opts,
  );
  assert.equal(createCount, 3);
  assert.equal(insertCount, 3);
  const initialNodes = [...parent.children];

  insertCount = 0;
  reconcileList(
    parent,
    [
      { id: '1', text: 'One updated' },
      { id: '2', text: 'Two updated' },
      { id: '3', text: 'Three updated' },
    ],
    opts,
  );
  assert.equal(createCount, 3, 'steady-state update must not recreate rows');
  assert.equal(insertCount, 0, 'steady-state update must perform zero DOM moves');
  assert.equal(parent.children[0], initialNodes[0]);
  assert.equal(parent.children[1], initialNodes[1]);
  assert.equal(parent.children[2], initialNodes[2]);
  assert.deepEqual(
    parent.children.map(c => c.textContent),
    ['One updated', 'Two updated', 'Three updated'],
  );
});

test('reconcileList handles insertions, deletions, reorders, and live entry.item closure freshness', () => {
  const doc = stubDocument();
  const parent = doc.createElement('div');
  const clicks = [];
  const removed = [];
  let created = 0;

  const opts = {
    key: item => item.id,
    create(entry) {
      created++;
      const row = doc.createElement('article');
      const btn = doc.createElement('button');
      btn.addEventListener('click', () => {
        clicks.push({
          id: entry.item.id,
          rank: entry.item.rank,
          revision: entry.item.revision,
          index: entry.index,
        });
      });
      row.append(btn);
      return { el: row, refs: { btn } };
    },
    patch(entry) {
      entry.el.dataset.rank = String(entry.item.rank);
    },
    remove(entry) {
      removed.push(entry.key);
    },
  };

  reconcileList(
    parent,
    [
      { id: 'a', rank: 0, revision: 1 },
      { id: 'b', rank: 1, revision: 1 },
      { id: 'c', rank: 2, revision: 1 },
    ],
    opts,
  );
  const [rowA, rowB, rowC] = parent.children;
  assert.equal(created, 3);

  // Reorder + insert + delete + bump rank & revision.
  reconcileList(
    parent,
    [
      { id: 'c', rank: 0, revision: 2 },
      { id: 'd', rank: 1, revision: 2 },
      { id: 'a', rank: 2, revision: 2 },
    ],
    opts,
  );
  assert.deepEqual(removed, ['b']);
  assert.equal(created, 4);
  assert.equal(parent.children.length, 3);
  assert.equal(parent.children[0], rowC);
  assert.equal(parent.children[2], rowA);
  assert.equal(rowB.parentNode, null);

  // Click listeners wired during create() read the updated entry.item and entry.index.
  rowC.children[0].listeners.click();
  rowA.children[0].listeners.click();
  assert.deepEqual(clicks, [
    { id: 'c', rank: 0, revision: 2, index: 0 },
    { id: 'a', rank: 2, revision: 2, index: 2 },
  ]);
});

test('reconcileList restores focus across insertBefore reorders and ignores Proxy moveBefore', () => {
  const doc = stubDocument();
  const parent = doc.createElement('div');
  const origInsertBefore = parent.insertBefore.bind(parent);
  let focusCalls = [];

  // Simulate browser insertBefore blurring activeElement when a focused subtree is moved.
  parent.insertBefore = (node, ref) => {
    if (doc.activeElement && (doc.activeElement === node || node.contains(doc.activeElement))) {
      doc.activeElement = doc.body;
    }
    return origInsertBefore(node, ref);
  };

  const opts = {
    key: item => item.id,
    create() {
      const row = doc.createElement('div');
      const btn = doc.createElement('button');
      const origFocus = btn.focus.bind(btn);
      btn.focus = focusOpts => {
        focusCalls.push(focusOpts);
        return origFocus(focusOpts);
      };
      row.append(btn);
      return { el: row, refs: { btn } };
    },
    patch() {},
  };

  reconcileList(parent, [{ id: 'first' }, { id: 'second' }], opts);
  const [firstRow, secondRow] = parent.children;
  const focusedBtn = secondRow.children[0];
  focusedBtn.focus();
  focusCalls = [];
  assert.equal(doc.activeElement, focusedBtn);

  // Reorder so secondRow is moved before firstRow via insertBefore.
  reconcileList(parent, [{ id: 'second' }, { id: 'first' }], opts);
  assert.equal(parent.children[0], secondRow);
  assert.equal(parent.children[1], firstRow);
  assert.equal(doc.activeElement, focusedBtn);
  assert.deepEqual(focusCalls, [{ preventScroll: true }]);

  // Verify standalone Proxy element stand-ins never trip instanceof Element moveBefore.
  const standalone = element('div');
  reconcileList(standalone, [{ id: 'x' }], {
    key: item => item.id,
    create: () => ({ el: element('span') }),
    patch: () => {},
  });
  assert.equal(standalone.children.length, 1);
});
