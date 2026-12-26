/* Exercise the mounted watch-page Activity hub with journal pushes and a real resync. */
'use strict';
/* global document, requestAnimationFrame, MutationObserver, refreshState */

async function exerciseHistory(compact) {
  const { roomJournal: journal } = await import('/watch/journal.js');
  const { store } = await import('/watch/store.js');
  const panel = document.querySelector('#activity-panel');
  const viewport = panel.querySelector('#activity-scroll');
  const list = panel.querySelector('#activity-list');
  const pill = panel.querySelector('.activity-new-pill');
  const filter = id => panel.querySelector(`[data-filter="${id}"]`);
  const assert = (value, message) => {
    if (!value) throw new Error(message);
  };
  const checkFilterRows = expected => {
    const rows = new Map();
    for (const button of panel.querySelectorAll('.activity-filters button:not([hidden])')) {
      const top = button.getBoundingClientRect().top;
      rows.set(top, (rows.get(top) || 0) + 1);
    }
    assert([...rows.values()].join() === expected.join(), 'Activity filters should form rows of ' + expected.join('/'));
  };
  const original = {
    roomId: journal.roomId,
    journalId: journal.journalId,
    head: journal.head,
    entries: journal.entries,
  };
  const entry = (seq, kind = 'media.start') => ({
    seq,
    kind,
    at: 1793511000000 + seq * 60000,
    data: { media: { title: seq % 3 ? `Title ${seq}` : 'A longer title with several words '.repeat(5) } },
  });
  const entries = Array.from({ length: 500 }, (_, i) => entry(i + 1));
  const full = (rows, head = rows.at(-1)?.seq) => journal.apply({ ...original, full: true, head, entries: rows });
  const append = (rows, removed = []) => journal.apply({ ...original, entries: rows, head: rows.at(-1).seq, removed });
  const row = seq => list.querySelector(`[data-seq="${seq}"]`);
  const offset = el => el.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  const readFrom = seq => {
    const el = row(seq);
    viewport.scrollTop += offset(el) + 4;
    assert(Math.abs(offset(el) + 4) <= 1, `Could not scroll to entry ${seq}`);
    return el;
  };
  const stays = (el, previous) => {
    assert(row(el.dataset.seq) === el, `Entry ${el.dataset.seq} lost its node`);
    assert(Math.abs(offset(el) - previous) <= 1, `Entry ${el.dataset.seq} moved by ${offset(el) - previous}px`);
    assert(document.activeElement === filter('playback'), 'Playback filter lost focus');
  };

  try {
    full(entries);
    document.querySelector('#room-activity-btn').click();
    filter('playback').click();
    filter('playback').focus({ preventScroll: true });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    checkFilterRows(compact ? [3, 3] : [6]);
    const middle = readFrom(200);
    const middleOffset = offset(middle);
    const observer = new MutationObserver(() => {});
    observer.observe(list, { childList: true, subtree: true });
    full(entries);
    assert(observer.takeRecords().length === 0, 'Unchanged full snapshot mutated the list');
    observer.disconnect();
    stays(middle, middleOffset);
    assert(
      middle.firstElementChild.textContent ===
        new Date(entries[199].at).toLocaleTimeString([], {
          hour: 'numeric',
          minute: '2-digit',
        }),
      'Timestamp differs from local time formatting',
    );

    const newer = Array.from({ length: 10 }, (_, i) => entry(501 + i));
    const shifted = [...entries.slice(10), ...newer];
    shifted[shifted.findIndex(e => e.seq === 201)] = {
      ...entry(201),
      data: { media: { title: 'This title wraps across several lines. '.repeat(8) } },
    };
    full(shifted);
    stays(middle, middleOffset);
    assert(pill.hidden && !row(10) && row(510), 'Full snapshot did not reconcile without a new-entry count');

    const nearEnd = readFrom(30);
    const endOffset = offset(nearEnd);
    const beforeUpdate = viewport.getBoundingClientRect().top;
    append([entry(511)]);
    stays(nearEnd, endOffset);
    assert(
      pill.getBoundingClientRect().bottom <= beforeUpdate &&
        Math.abs(viewport.getBoundingClientRect().top - beforeUpdate) < 1,
      'New activity must not cover or displace the history viewport',
    );
    assert(
      pill.textContent === '1 new' && !pill.hidden && !row(11),
      'Append did not count one new row and evict the tail',
    );

    const survivor = row(29);
    const survivorOffset = offset(survivor);
    append([{ ...entry(512), replaces: 30 }]);
    stays(survivor, survivorOffset);
    assert(!row(30) && pill.textContent === '2 new', 'Replacement did not remove the anchor and count the new row');
    full(journal.entries);
    stays(survivor, survivorOffset);
    assert(!pill.hidden && pill.textContent === '2 new', 'Full snapshot changed the existing new-entry count');
    pill.focus({ preventScroll: true });
    pill.click();
    assert(
      viewport.scrollTop === 0 && document.activeElement === viewport && pill.hidden,
      'New button did not restore top and focus',
    );

    full([...journal.entries.slice(1), entry(513)]);
    assert(
      viewport.scrollTop === 0 && list.firstElementChild === row(513) && pill.hidden,
      'Snapshot at top hid the latest row',
    );

    filter('playback').focus({ preventScroll: true });
    const removedAnchor = readFrom(200);
    const nextVisible = row(199);
    const nextOffset = offset(nextVisible);
    full(journal.entries.filter(e => e.seq !== 200));
    stays(nextVisible, nextOffset);
    assert(!removedAnchor.isConnected && pill.hidden, 'Full snapshot kept a removed anchor or counted it as new');

    readFrom(50);
    full(journal.entries.filter(e => e.seq >= 500));
    assert(
      Math.abs(viewport.scrollTop - Math.max(0, viewport.scrollHeight - viewport.clientHeight)) <= 1,
      'No-survivor snapshot did not clamp',
    );

    const state = store.room.state;
    try {
      store.room.state = { ...state, capabilities: {} };
      const restricted = Array.from({ length: 50 }, (_, i) => entry(501 + i, 'room.settings'));
      full([...entries.slice(50), ...restricted]);
      filter('room').click();
      readFrom(530);
      full(entries, 550);
      assert(
        filter('room').hidden && filter('all').getAttribute('aria-pressed') === 'true',
        'Room filter did not reset after same-head redaction',
      );
      checkFilterRows(compact ? [3, 2] : [5]);
      assert(
        viewport.scrollTop === 0 && !list.querySelector('[data-kind="room.settings"]'),
        'Restricted rows survived a same-head snapshot',
      );
    } finally {
      store.room.state = state;
    }

    const overlapping = readFrom(200);
    journal.apply({ ...original, roomId: 'other-room', full: true, head: 500, entries });
    assert(
      viewport.scrollTop === 0 && row(200) !== overlapping,
      'Room switch reused history with overlapping sequences',
    );
    const next = readFrom(200);
    journal.apply({ ...original, roomId: 'other-room', journalId: 'other-journal', full: true, head: 500, entries });
    assert(viewport.scrollTop === 0 && row(200) !== next, 'Journal reset reused history with overlapping sequences');
  } finally {
    journal.apply({ ...original, full: true });
  }

  const close = panel.querySelector('#activity-dismiss');
  close.focus({ preventScroll: true });
  let received = false;
  const unsubscribe = journal.subscribe(change => {
    if (change.full && change.journalId === original.journalId && change.roomId === original.roomId) received = true;
  });
  try {
    const result = await refreshState();
    assert(
      result.ok && received && document.activeElement === close,
      'Explicit resync did not deliver a same-journal full snapshot with focus intact',
    );
  } finally {
    unsubscribe();
    close.click();
  }
  return true;
}

async function checkActivityHistory(browser, page) {
  try {
    for (const width of [390, 1050]) {
      await browser.viewport(page, width, 900);
      await browser.evaluate(page, `(${exerciseHistory})(${width === 390})`);
    }
  } finally {
    await browser.viewport(page, 1360, 1000);
  }
}

module.exports = { checkActivityHistory };
