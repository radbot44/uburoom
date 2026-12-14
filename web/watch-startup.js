// One initial render per region. Owners publish their essential content with ready();
// the coordinator waits for any registered work, without blocking other regions.
// Replacing a region invalidates every completion from its previous lifetime.
export function createStartup({ changed = () => {}, clock = globalThis } = {}) {
  const active = new Map();
  const notify = () => changed([...active.keys()]);
  function begin(name) {
    active.get(name)?.cancel();
    const pending = new Map();
    let sealed = false,
      timer,
      prepareTimer,
      preparation,
      options,
      resolve;
    const finished = new Promise(done => {
      resolve = done;
    });
    const current = () => active.get(name) === stage;
    function finish(reason) {
      if (!current()) return;
      clock.clearTimeout(timer);
      clock.clearTimeout(prepareTimer);
      active.delete(name);
      pending.clear();
      resolve(reason);
      notify();
    }
    function advance() {
      if (!current() || !sealed || pending.size || preparation) return;
      if (!options.prepare) return finish('ready');
      const attempt = {};
      preparation = attempt;
      const complete = () => {
        if (preparation === attempt) finish('ready');
      };
      if (options.prepareMs != null) prepareTimer = clock.setTimeout(complete, options.prepareMs);
      Promise.resolve()
        .then(() => {
          if (current() && preparation === attempt) return options.prepare();
        })
        .then(complete, complete);
    }
    function hold(key) {
      if (!current()) return () => {};
      // A newer read of the same input supersedes the old one. An input
      // arriving during preparation invalidates that pass, not the deadline.
      clock.clearTimeout(prepareTimer);
      preparation = undefined;
      const release = () => {
        if (pending.get(key) !== release) return;
        pending.delete(key);
        advance();
      };
      pending.set(key, release);
      return release;
    }
    const stage = {
      finished,
      hold,
      wait(key, work) {
        const release = hold(key);
        // Owners handle errors and render their fallback before settling.
        Promise.resolve(work).then(release, release);
      },
      ready(config = {}) {
        if (!current() || sealed) return;
        sealed = true;
        options = config;
        if (config.waitMs != null)
          timer = clock.setTimeout(() => {
            if (!current()) return;
            try {
              if (pending.size) config.onLate?.([...pending.keys()]);
            } finally {
              finish('deadline');
            }
          }, config.waitMs);
        advance();
      },
      cancel: () => finish('cancelled'),
    };
    active.set(name, stage);
    notify();
    return stage;
  }
  async function whenReady() {
    // A running owner can start a dependent region, or be replaced while
    // a caller is awaiting it. Do not report the old snapshot as settled.
    while (active.size) await Promise.all([...active.values()].map(stage => stage.finished));
  }
  return { begin, current: name => active.get(name), cancel: name => active.get(name)?.cancel(), whenReady };
}

// Both pages use these contracts. Shell is interactive once the entry route
// has mounted. Room waits for its first authoritative state, Queue for the
// matching pages, and Media for its own catalog and the room's progress.
export function pageStartup(doc) {
  const body = doc.body;
  const regions = createStartup({
    changed(names) {
      if (names.length) body.dataset.startup = names.join(' ');
      else delete body.dataset.startup;
    },
  });
  const shell = regions.begin('shell');
  function beginRoom(restore) {
    regions.cancel('queue');
    const room = regions.begin('room');
    regions.current('media')?.wait('room', room.finished);
    body.dataset.enteringRoom = restore ? 'restore' : 'true';
    const snapshot = room.hold('snapshot');
    room.ready({ waitMs: 1800 });
    room.finished.then(() => {
      if (!regions.current('room')) delete body.dataset.enteringRoom;
    });
    return { rendered: snapshot, cancel: room.cancel };
  }
  // Adopt the route selected before the first paint. A successful join
  // claims this attempt once. Failed admission or a redirect discards it.
  let expected;
  function expectRoom() {
    expected ??= beginRoom(body.dataset.enteringRoom === 'restore');
  }
  if (body.dataset.enteringRoom) expectRoom();
  function cancelEntry() {
    expected?.cancel();
    expected = undefined;
  }
  function enterRoom() {
    const entry = expected ?? beginRoom(false);
    expected = undefined;
    return entry;
  }
  function beginMedia(host) {
    // WatchNight starts this region at discovery. Mounting its catalog
    // continues the same work. A changed account cancels the previous owner.
    const existing = regions.current('media');
    if (existing) return existing;
    const media = regions.begin('media');
    host.setAttribute('aria-busy', 'true');
    const room = regions.current('room');
    if (room) media.wait('room', room.finished);
    media.finished.then(() => {
      if (!regions.current('media')) host.removeAttribute('aria-busy');
    });
    return media;
  }
  function homeReady(media, prepare, onLate) {
    media.ready({ waitMs: 1200, prepareMs: 160, prepare, onLate });
  }
  function rememberHome(host) {
    const height = host.offsetHeight;
    if (height) {
      try {
        sessionStorage.setItem('uburoom.homeSize', JSON.stringify([window.innerWidth, height]));
      } catch {}
    }
  }
  function queueRead(host, read) {
    const queue = regions.begin('queue');
    host.setAttribute('aria-busy', 'true');
    queue.wait('pages', read);
    queue.ready({ waitMs: 1200 });
    queue.finished.then(() => {
      if (!regions.current('queue')) host.removeAttribute('aria-busy');
    });
  }
  return { ...regions, shell, expectRoom, cancelEntry, enterRoom, beginMedia, homeReady, rememberHome, queueRead };
}
