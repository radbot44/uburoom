'use strict';
// Mounts one web/watch module in Node for a test. The test gives one flat object of values; each name goes
// where the page keeps it: a store field (web/watch/store.js), a browser global (installed until `restore`),
// or a dependency passed to mount(). `view` reads and writes every name back from that place, so a test can
// set `view.hlsRecoveryCount = 2` and read `view.playbackError` after a call. Elements the module looks up
// are inert stand-ins; a module under test gets its real behaviour from the values the test supplies.
const { store } = require('../../web/watch/store.js');
const { createUbuPlayerAdapter, createVideoElementAdapter } = require('../../shared/sync/player-adapter.mjs');
const { createMediaSurface } = require('../../web/media-surface.js');
const { bufferedAhead } = require('../../web/playback-policy.js');

const defaults = structuredClone(
  Object.fromEntries(Object.entries(store).map(([area, fields]) => [area, { ...fields }])),
);
const AREA = Object.fromEntries(
  Object.entries(store).flatMap(([area, fields]) => Object.keys(fields).map(name => [name, area])),
);
const GLOBALS = new Set([
  'performance',
  'Date',
  'document',
  'navigator',
  'Hls',
  'location',
  'window',
  'fetch',
  'MediaSource',
  'VideoDecoder',
  'AudioWorkletNode',
  'OffscreenCanvas',
  'Worker',
  'localStorage',
  'sessionStorage',
  'innerWidth',
  'innerHeight',
  'requestAnimationFrame',
  'cancelAnimationFrame',
]);

/** An element stand-in: records listeners, accepts any property, answers queries with more stand-ins. */
function element(tag = 'div', ownerDoc = null) {
  const listeners = {};
  const multiListeners = new Map();
  let proxy;
  const detach = node => {
    const siblings = node?.parentNode?.children;
    if (Array.isArray(siblings)) {
      const index = siblings.indexOf(node);
      if (index >= 0) siblings.splice(index, 1);
    }
    if (node && typeof node === 'object') node.parentNode = null;
  };
  const own = {
    tagName: tag.toUpperCase(),
    listeners,
    children: [],
    parentNode: null,
    ownerDocument: ownerDoc,
    options: [],
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    get firstChild() {
      return own.children[0] ?? null;
    },
    get firstElementChild() {
      return own.children[0] ?? null;
    },
    get childElementCount() {
      return own.children.length;
    },
    get nextSibling() {
      const siblings = own.parentNode?.children;
      if (!Array.isArray(siblings)) return null;
      const index = siblings.indexOf(proxy);
      return index >= 0 && index + 1 < siblings.length ? siblings[index + 1] : null;
    },
    append(...nodes) {
      for (const node of nodes) {
        if (node == null) continue;
        detach(node);
        own.children.push(node);
        if (typeof node === 'object') node.parentNode = proxy;
      }
    },
    prepend(...nodes) {
      const inserted = [];
      for (const node of nodes) {
        if (node == null) continue;
        detach(node);
        if (typeof node === 'object') node.parentNode = proxy;
        inserted.push(node);
      }
      if (inserted.length) own.children.unshift(...inserted);
    },
    insertBefore(node, referenceNode = null) {
      if (node == null) return node;
      if (node === referenceNode) return node;
      detach(node);
      const index = referenceNode == null ? -1 : own.children.indexOf(referenceNode);
      if (index >= 0) own.children.splice(index, 0, node);
      else own.children.push(node);
      if (typeof node === 'object') node.parentNode = proxy;
      return node;
    },
    replaceChildren(...nodes) {
      for (const child of own.children) {
        if (child && typeof child === 'object' && child.parentNode === proxy) child.parentNode = null;
      }
      own.children.length = 0;
      own.append(...nodes);
    },
    remove() {
      detach(proxy);
    },
    removeChild(child) {
      const index = own.children.indexOf(child);
      if (index >= 0) {
        own.children.splice(index, 1);
        if (child && typeof child === 'object' && child.parentNode === proxy) child.parentNode = null;
      }
      return child;
    },
    contains(node) {
      let current = node;
      while (current) {
        if (current === proxy || current === own) return true;
        current = current.parentNode;
      }
      return false;
    },
    focus() {
      if (own.ownerDocument) own.ownerDocument.activeElement = proxy;
    },
    addEventListener: (type, run) => {
      if (!multiListeners.has(type)) multiListeners.set(type, new Set());
      multiListeners.get(type).add(run);
      listeners[type] = event => {
        let result;
        for (const fn of [...(multiListeners.get(type) || [])]) result = fn(event);
        return result;
      };
    },
    removeEventListener: (type, run) => {
      multiListeners.get(type)?.delete(run);
    },
    querySelector: () => element('div', own.ownerDocument),
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    getAttribute: () => null,
    getClientRects: () => [],
  };
  proxy = new Proxy(own, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === 'symbol') return undefined;
      return (...args) =>
        /^(append|prepend|replaceChildren|before|after|remove|focus|blur|set|toggle|scroll)/.test(key)
          ? undefined
          : element(String(args[0] || 'div'), own.ownerDocument);
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
  return proxy;
}

function stubDocument(overrides = {}) {
  const byId = new Map();
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    body: null,
    documentElement: null,
    getElementById: id => byId.get(id) || byId.set(id, element('div', doc)).get(id),
    createElement: tag => element(tag, doc),
    createElementNS: (ns, tag) => element(tag, doc),
    createTextNode: text => ({ textContent: text, parentNode: null }),
    querySelector: () => element('div', doc),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    ...overrides,
  };
  if (!doc.body) doc.body = element('body', doc);
  if (!doc.documentElement) doc.documentElement = element('html', doc);
  return doc;
}

/**
 * @param {{mount: (host: any, deps: any) => any}} module
 * @param {Record<string, any>} values
 * @returns {{view: Record<string, any>, api: Record<string, any>, deps: Record<string, any>, restore: () => void}}
 */
function mountModule(module, values = {}) {
  for (const [area, fields] of Object.entries(defaults)) {
    for (const key of Object.keys(store[area])) delete store[area][key];
    Object.assign(store[area], structuredClone(fields));
  }
  const saved = new Map();
  const install = (name, value) => {
    if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  install('document', stubDocument(values.document));
  if (!('window' in values))
    install('window', {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
    });
  const deps = {};
  for (const [name, value] of Object.entries(values)) {
    if (name === 'document') continue;
    if (AREA[name]) store[AREA[name]][name] = value;
    else if (GLOBALS.has(name)) install(name, value);
    else deps[name] = value;
  }
  // A test's time object only needs what the module under test reads; the rest is real time.
  deps.time = Object.setPrototypeOf(deps.time || {}, {
    mono: () => performance.now(),
    wall: () => Date.now(),
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: id => clearTimeout(id),
  });
  deps.video ??= element('video');
  deps.video.addEventListener ??= () => {};
  deps.video.removeEventListener ??= () => {};
  deps.surface ??= createMediaSurface({
    video: deps.video,
    stage: globalThis.document.getElementById('stage'),
    canvas: globalThis.document.getElementById('ubuplayer-canvas'),
  });
  deps.youtube ??= {
    isActive: () => false,
    isAdPlaying: () => false,
    errorCode: () => 0,
    frames: () => 0,
    bufferedRanges: () => ({ length: 0, start: () => 0, end: () => 0 }),
    attach() {},
    destroy() {},
    unlock: () => Promise.resolve(),
  };
  const currentAdapter = () =>
    deps.youtube?.isActive?.() && deps.youtube.adapter
      ? deps.youtube.adapter
      : deps.surface?.isUbuPlayer?.() || store.stream.ubuplayer
        ? createUbuPlayerAdapter(deps.surface?.ubuplayer?.() || store.stream.ubuplayer, { bufferedAhead })
        : createVideoElementAdapter(deps.video, { bufferedAhead });
  deps.activePlayer ??= {
    get hasFrameEvidence() {
      return currentAdapter().hasFrameEvidence !== false;
    },
    get bufferModel() {
      return currentAdapter().bufferModel || 'ranges';
    },
    get supportsRateSync() {
      return currentAdapter().supportsRateSync !== false;
    },
    isAdPlaying: () => Boolean(currentAdapter().isAdPlaying?.()),
    readyState: () => currentAdapter().readyState(),
    currentTime: () => currentAdapter().currentTime(),
    seek: seconds => currentAdapter().seek(seconds),
    duration: () => currentAdapter().duration(),
    paused: () => currentAdapter().paused(),
    ended: () => currentAdapter().ended(),
    seeking: () => currentAdapter().seeking(),
    playbackRate: () => currentAdapter().playbackRate(),
    setPlaybackRate: rate => currentAdapter().setPlaybackRate(rate),
    setAudio: (volumeUnit, muted) => currentAdapter().setAudio(volumeUnit, muted),
    play: () => currentAdapter().play(),
    pause: () => currentAdapter().pause(),
    measureStart: () => currentAdapter().measureStart?.(),
    bufferedAhead: position => currentAdapter().bufferedAhead(position),
    isBufferedAt: (position, tolerance) => currentAdapter().isBufferedAt(position, tolerance),
  };
  deps.every ??= () => () => {};
  deps.nightQueue ??= { render() {}, stage() {}, show: () => false };
  const depsView = new Proxy(deps, {
    get: (target, key) => (key in target ? target[key] : typeof key === 'string' ? () => undefined : undefined),
  });
  const api = module.mount(element(), depsView);
  Object.assign(deps, api);
  const view = new Proxy(
    {},
    {
      get: (_, key) =>
        AREA[key] ? store[AREA[key]][key] : GLOBALS.has(key) ? globalThis[key] : key === 'store' ? store : deps[key],
      set: (_, key, value) => {
        if (AREA[key]) store[AREA[key]][key] = value;
        else if (GLOBALS.has(key)) install(key, value);
        else deps[key] = value;
        return true;
      },
    },
  );
  const restore = () => {
    for (const [name, descriptor] of saved)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    saved.clear();
  };
  return { view, api, deps, restore };
}

module.exports = { mountModule, element, stubDocument, AREA };
