// @ts-check
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { SharedTask, currentSignal } = require('../../operation');
const { localFileRevision } = require('../../media-provider');
const { PlaybackError } = require('../../errors');
const { Worker } = require('node:worker_threads');
const { ProcessGate } = require('../../transcoding-policy');

const VIDEO = new Set(['.mkv', '.mp4', '.m4v', '.webm', '.mov', '.avi', '.ts', '.m2ts', '.mpg', '.mpeg', '.wmv']);
/** Sidecar subtitle extensions and the codec each holds. */
const SIDECAR = { '.srt': 'subrip', '.vtt': 'webvtt', '.ass': 'ass', '.ssa': 'ssa', '.sup': 'pgs', '.sub': 'vobsub' };
const RESCAN_MS = 60000,
  PROBES = 500;
// Shared across folder sources, independent of playback and conversion slots.
const scans = new ProcessGate(2);
const byTitle = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

/**
 * What a viewer names instead of a path: a bounded token of the library and the
 * path inside it. A token is only ever looked up in the index, never turned back
 * into a path, so nothing a client sends can reach outside a configured folder.
 */
function token(libraryId, relative, prefix = 'f') {
  return (
    prefix +
    createHash('sha256')
      .update(libraryId + '\n' + relative)
      .digest('base64url')
      .slice(0, 21)
  );
}

// A fresh worker per scan releases its parsing and sorting memory on exit. The next
// batch waits for our acknowledgement to keep deserialization off the critical path.
/** @param {LocalIndex} index @param {AbortSignal} signal */
function readSnapshot(index, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const entries = new Map(),
      byLibrary = new Map(),
      showsByLibrary = new Map(),
      groups = new Map();
    const worker = new Worker(require.resolve('./scan-worker'), {
      workerData: { libraries: index.libraries, rescan: index.entries.size > 0 },
    });
    let list, shows, show, season, done, failure;
    const stop = error => {
      failure ??= error;
      void worker.terminate();
    };
    const cancel = () => stop(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    worker.once('error', stop);
    worker.once('messageerror', stop);
    worker.on('message', message => {
      if (failure) return;
      try {
        if (message.done) {
          done = true;
          return;
        }
        if (message.files) {
          // Reuse discovery dates for unprobed files at the same path. Stream opening and
          // probing always stat the file again, independently of this catalog metadata.
          const known = message.files.map(({ token, path }) => {
            const entry = index.entries.get(token);
            if (
              !entry ||
              entry.path !== path ||
              !entry.addedMs ||
              !Number.isFinite(entry.sizeBytes) ||
              index.probes.has(token)
            )
              return undefined;
            return { addedMs: entry.addedMs, sizeBytes: entry.sizeBytes, revision: entry.revision };
          });
          worker.postMessage(known);
          return;
        }
        if (message.library) {
          for (const warning of message.warnings) index.logger?.warn('Local', warning);
          list = [];
          shows = [];
          byLibrary.set(message.library, list);
          if (message.shows) showsByLibrary.set(message.library, shows);
        } else {
          for (const record of message.batch) {
            if (record.entry) entries.set(record.entry.token, record.entry);
            else if (record.title) list.push(entries.get(record.title));
            else if (record.show) {
              show = { ...record.show, seasons: [], episodes: [] };
              shows.push(show);
              groups.set(show.token, show);
            } else if (record.season) {
              season = { ...record.season, episodes: [] };
              show.seasons.push(season);
              groups.set(season.token, season);
            } else {
              const entry = entries.get(record.episode);
              season.episodes.push(entry);
              show.episodes.push(entry);
            }
          }
        }
        worker.postMessage(true);
      } catch (error) {
        stop(error);
      }
    });
    worker.once('exit', code => {
      signal?.removeEventListener('abort', cancel);
      if (failure || code || !done) reject(failure || new Error('Folder scan stopped before completion'));
      else resolve({ entries, byLibrary, showsByLibrary, groups });
    });
  });
}

// Only movie libraries allow uploads. Preserve stable ordering among equal titles.
function insert(index, entry) {
  const list = (index.byLibrary.get(entry.library) || []).slice();
  if (index.entries.has(entry.token)) {
    const previous = list.findIndex(item => item.token === entry.token);
    if (previous !== -1) list.splice(previous, 1);
  }
  let low = 0,
    high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const order = byTitle(list[mid].sortTitle, entry.sortTitle) || list[mid].year - entry.year;
    if (order > 0) high = mid;
    else low = mid + 1;
  }
  list.splice(low, 0, entry);
  index.entries.set(entry.token, entry);
  index.byLibrary.set(entry.library, list);
}

/**
 * The videos under the configured library folders, held in memory and rebuilt from
 * the disk; nothing about them is stored. Symbolic links are not followed. A library
 * may list several folders: a file is known by its place inside its folder, so a
 * folder can move to another drive and keep its queues and resume positions, and
 * when two folders hold a file at the same place the first listed is used.
 * In a `shows` library each video is an episode: `episode` says which show and season it is in.
 * @typedef {{token: string, library: string, relative: string, path: string, title: string, sortTitle: string,
 *   year: number, edition: string, folder: string, art: {[kind: string]: string}, addedMs?: number, sizeBytes?: number, revision?: string,
 *   episode?: {show: string, season: string, seasonIndex: number, index?: number, showTitle: string,
 *   showYear: number, folder: string}}} LocalEntry
 * @typedef {{token: string, index: number, title: string, show: string, episodes: LocalEntry[]}} LocalSeason
 * @typedef {{token: string, library: string, title: string, sortTitle: string, year: number,
 *   art: {[kind: string]: string}, seasons: LocalSeason[], episodes: LocalEntry[], addedMs: number}} LocalShow
 */
class LocalIndex {
  /**
   * @param {{id: string, name: string, paths: string[], parseNames?: boolean, type?: 'movies'|'shows'}[]} libraries
   * @param {{logger?: any, now?: () => number}} [options]
   */
  constructor(libraries, { logger, now = Date.now } = {}) {
    this.libraries = libraries;
    this.logger = logger;
    this.now = now;
    /** @type {(() => void) | undefined} Told after each scan, so pictures can be made for new files. */
    this.onScanned = undefined;
    /** @type {Map<string, LocalEntry>} */
    this.entries = new Map();
    /** @type {Map<string, LocalEntry[]>} */
    this.byLibrary = new Map();
    /** @type {Map<string, LocalShow[]>} The shows of each `shows` library, in title order. */
    this.showsByLibrary = new Map();
    /** @type {Map<string, LocalShow | LocalSeason>} Every show and season by token. */
    this.groups = new Map();
    this.scannedAt = -Infinity;
    /** @type {Map<string, {path: string, revision: string, info: any}>} */
    this.probes = new Map();
    /** @type {Map<string, InstanceType<typeof SharedTask>>} Separate lifetime from every individual request. */
    this.probing = new Map();
    this.closing = new AbortController();
  }
  /** Bring the index up to date with the disk, at most once a minute; concurrent callers share one scan. */
  async refresh(force = false) {
    if (!force && this.now() - this.scannedAt < RESCAN_MS) return;
    if (!this.scanning) {
      // One person leaving the library must not cancel the scan everyone else is waiting for.
      this.inserted = new Map();
      this.scanning = new SharedTask(signal => this.scan(AbortSignal.any([signal, this.closing.signal])), {
        timeoutMs: 120000,
        idleMs: 60000,
      });
      const task = this.scanning;
      task.promise
        .catch(() => {})
        .finally(() => {
          if (this.scanning === task) {
            this.scanning = undefined;
            this.inserted = undefined;
          }
        });
    }
    await this.scanning.join();
  }
  async scan(signal) {
    const snapshot = await scans.run(signal, () => readSnapshot(this, signal));
    signal?.throwIfAborted();
    // An upload may have become visible after the worker passed its directory.
    for (const entry of this.inserted?.values() || []) insert(snapshot, entry);
    for (const [key, probe] of this.probes) {
      const entry = snapshot.entries.get(key);
      if (!entry || entry.path !== probe.path || entry.revision !== probe.revision) this.probes.delete(key);
    }
    Object.assign(this, snapshot);
    this.scannedAt = this.now();
    this.onScanned?.();
  }
  /** Every video in every library, newest first. @returns {LocalEntry[]} */
  newest() {
    return [...this.entries.values()].sort((a, b) => (b.addedMs || 0) - (a.addedMs || 0));
  }
  /** A show or season by token. @returns {LocalShow | LocalSeason | undefined} */
  group(id) {
    return typeof id === 'string' ? this.groups.get(id) : undefined;
  }
  /** @returns {LocalShow[]} */
  shows(libraryId) {
    return this.showsByLibrary.get(libraryId) || [];
  }
  /** @returns {LocalEntry | undefined} */
  get(id) {
    return typeof id === 'string' ? this.entries.get(id) : undefined;
  }
  /** @returns {LocalEntry[]} */
  list(libraryId) {
    return this.byLibrary.get(libraryId) || [];
  }
  /** Total known bytes of indexed videos in one library. */
  libraryBytes(libraryId) {
    let total = 0;
    for (const entry of this.byLibrary.get(libraryId) || []) total += Number(entry.sizeBytes) || 0;
    return total;
  }
  /** Inserts a newly uploaded file immediately without waiting for the periodic rescan, seeding its probe cache. */
  insertEntry(entry, probeInfo, stat) {
    if (stat) {
      entry.sizeBytes = stat.size;
      entry.revision = localFileRevision(stat);
    }
    insert(this, entry);
    this.inserted?.set(entry.token, entry);
    if (probeInfo && stat) this.remember(entry, entry.revision, probeInfo);
    else this.probes.delete(entry.token);
    this.onScanned?.();
  }
  remember(entry, revision, info) {
    this.probes.delete(entry.token);
    this.probes.set(entry.token, { path: entry.path, revision, info });
    while (this.probes.size > PROBES) this.probes.delete(this.probes.keys().next().value);
  }
  /** What FFprobe already said about an entry, if anything, without reading the disk. */
  known(entry) {
    const saved = this.probes.get(entry.token);
    return saved && saved.path === entry.path ? saved.info : undefined;
  }
  /**
   * The file's streams, duration and chapters, remembered until the file changes.
   * @param {LocalEntry} entry @param {import('node:fs').Stats} stat
   * @param {(file: string) => Promise<any>} probe
   */
  async probe(entry, stat, probe) {
    this.closing.signal.throwIfAborted();
    currentSignal()?.throwIfAborted();
    const revision = localFileRevision(stat);
    const saved = this.probes.get(entry.token);
    if (saved && saved.path === entry.path && saved.revision === revision) return saved.info;
    if (saved) this.probes.delete(entry.token);
    const key = JSON.stringify([entry.token, entry.path, revision]);
    let task = this.probing.get(key);
    if (!task || task.signal.aborted) {
      task = new SharedTask(
        async signal => {
          const info = await probe(entry.path);
          signal.throwIfAborted();
          const after = await fs.lstat(entry.path).catch(() => undefined);
          signal.throwIfAborted();
          if (!after?.isFile() || localFileRevision(after) !== revision || this.get(entry.token)?.path !== entry.path)
            throw new PlaybackError('This file changed while it was being read. Try again.');
          this.remember(entry, revision, info);
          return info;
        },
        { timeoutMs: 30000 },
      );
      this.probing.set(key, task);
      const clear = () => {
        if (this.probing.get(key) === task) this.probing.delete(key);
      };
      task.promise.then(clear, clear);
    }
    return task.join();
  }
  /**
   * Subtitle files beside a video that share its name: `Film.srt`, `Film.en.srt`,
   * `Film.en.forced.ass`. A VobSub `.sub` counts only with its `.idx`.
   * @param {LocalEntry} entry
   */
  async sidecars(entry) {
    const directory = path.dirname(entry.path),
      stem = path.basename(entry.path).replace(/\.[^.]+$/, '');
    let names;
    try {
      names = (await fs.readdir(directory, { withFileTypes: true }))
        .filter(row => row.isFile() && !row.isSymbolicLink())
        .map(row => row.name);
    } catch {
      return [];
    }
    const present = new Set(names.map(name => name.toLowerCase()));
    const found = [];
    for (const name of names.sort()) {
      const extension = path.extname(name).toLowerCase(),
        codec = SIDECAR[extension];
      if (!codec || !name.toLowerCase().startsWith(stem.toLowerCase() + '.')) continue;
      const bare = name.slice(0, -extension.length);
      const index =
        codec === 'vobsub' ? names.find(other => other.toLowerCase() === bare.toLowerCase() + '.idx') : undefined;
      if (codec === 'vobsub' && !present.has(bare.toLowerCase() + '.idx')) continue;
      const tags = bare
        .slice(stem.length)
        .split('.')
        .filter(Boolean)
        .map(tag => tag.toLowerCase());
      const flags = new Set(tags.filter(tag => ['forced', 'sdh', 'cc', 'hi', 'default'].includes(tag)));
      const language = tags.find(tag => !flags.has(tag) && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(tag));
      found.push({
        // Bind the choice to this video's exact file names, including the VobSub pair, across rescans.
        id: token(entry.token, JSON.stringify([name, index]), 'x'),
        codec,
        language,
        forced: flags.has('forced'),
        sdh: flags.has('sdh') || flags.has('cc') || flags.has('hi'),
        file: path.join(directory, name),
        index: index && path.join(directory, index),
      });
      if (found.length >= 32) break;
    }
    return found;
  }
  close() {
    this.closing.abort();
    const probes = [...this.probing.values()];
    for (const task of probes) task.abort();
    return Promise.allSettled([this.scanning?.promise, ...probes.map(task => task.promise)]);
  }
}

module.exports = { LocalIndex, token, VIDEO, SIDECAR, byTitle };
