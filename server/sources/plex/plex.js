'use strict';
const { createHash } = require('node:crypto');
const { MediaPipeline } = require('../../media-pipeline');
const { PlexClient } = require('./client');
const { PlexAccess } = require('./access');
const { PlexCatalog } = require('./catalog');
const { PlexTranscode } = require('./transcode');
const { PlexSessions } = require('./sessions');
const { PlexChecks } = require('./checks');

// One Plex server, seen through one token. The work is split by concern:
// client (HTTP to the configured server), access (what this token may see),
// catalog (browsing and availability), transcode (quality and track decisions)
// and sessions (preparing, confirming and stopping streams). Parts reach each
// other through this object, so a scope or a test can replace any method here.
//
// No arbitrary upstream URLs: callers select Plex IDs, and only Plex-produced
// media paths on the configured server are eligible for proxying.
class Plex {
  /**
   * @param {{url?: string, token?: string}} source - The source entry: its server address and token.
   * @param {typeof fetch} [fetcher]
   * @param {{logger?: any, pipeline?: any, config?: any}} [services] - Without a pipeline, the Plex owns one set up from
   *   `config` (by default the `source` object itself, as tests build it).
   */
  constructor(source, fetcher = fetch, { logger, pipeline, config = source || {} } = {}, scoped) {
    if (scoped) {
      this.shared = scoped.shared;
      this.client = new PlexClient(this, scoped.client);
    } else {
      let base;
      if (source?.url) {
        base = new URL(source.url);
        if (
          !['http:', 'https:'].includes(base.protocol) ||
          base.username ||
          base.password ||
          base.search ||
          base.hash ||
          base.pathname !== '/'
        )
          throw new Error('PLEX_URL must be an HTTP(S) origin');
      }
      this.client = new PlexClient(this, { fetcher, token: source?.token, base, principal: 'discord-shared' });
      // State every scope shares: the pipeline streams play through, Plex sessions and
      // their part locks. A Plex built without a pipeline owns one and closes it.
      this.shared = {
        root: this,
        pipeline: pipeline || new MediaPipeline(config, { logger }),
        ownsPipeline: !pipeline,
        /** The sections this source offers, for every scope; null offers all (see ./client.js). */
        libraries: Array.isArray(source?.libraries) ? new Set(source.libraries.map(String)) : null,
        partQueues: new Map(),
        /** @type {Map<string,{context:any,at:number,stoppedAt?:number}>} Plex transcode sessions uburoom started */
        sessions: new Map(),
      };
    }
    this.scopes = new Map();
    this.access = new PlexAccess(this);
    this.catalogs = new PlexCatalog(this, this.shared.pipeline.cacheBudget);
    this.transcode = new PlexTranscode(this);
    this.lifecycle = new PlexSessions(this, this.shared);
    /** What only Plex can say for the host's video check. */
    this.checks = new PlexChecks(this);
  }
  get kind() {
    return 'plex';
  }
  get configured() {
    return this.client.configured;
  }
  get rawFetch() {
    return this.client.rawFetch;
  }
  get fetch() {
    return this.client.fetch;
  }
  get token() {
    return this.client.token;
  }
  get base() {
    return this.client.base;
  }
  get principal() {
    return this.client.principal;
  }
  get clientId() {
    return this.client.clientId;
  }
  get pipeline() {
    return this.shared.pipeline;
  }
  /** The scope holding the configured server token. */
  get root() {
    return this.shared.root;
  }
  get sessions() {
    return this.shared.sessions;
  }
  get partQueues() {
    return this.shared.partQueues;
  }
  get allowedItems() {
    return this.access.allowedItems;
  }
  get fileCache() {
    return this.catalogs.fileCache;
  }
  get catalogCache() {
    return this.catalogs.catalogCache;
  }
  get artSources() {
    return this.catalogs.artSources;
  }
  get imageCache() {
    return this.catalogs.imageCache;
  }
  get randomCache() {
    return this.catalogs.randomCache;
  }
  get itemChecks() {
    return this.access.itemChecks;
  }
  scope(token, principal) {
    const key = principal + ':' + createHash('sha256').update(token).digest('hex');
    let scoped = this.scopes.get(key);
    if (!scoped) {
      scoped = new Plex(undefined, undefined, undefined, {
        shared: this.shared,
        client: { fetcher: this.rawFetch, token, base: this.base, clientId: principal, principal: key },
      });
      this.scopes.set(key, scoped);
      if (this.scopes.size > 64) this.scopes.delete(this.scopes.keys().next().value);
    }
    return scoped;
  }
  // Client
  url(resource) {
    return this.client.url(resource);
  }
  request(resource, options) {
    return this.client.request(resource, options);
  }
  json(resource, options) {
    return this.client.json(resource, options);
  }
  id(value) {
    return this.client.id(value);
  }
  // Access
  allows(id) {
    return this.access.allows(id);
  }
  visible(id, type) {
    return this.access.visible(id, type);
  }
  invalidateAccess() {
    return this.access.invalidateAccess();
  }
  checkItem(key, resource, accepts) {
    return this.access.checkItem(key, resource, accepts);
  }
  // Catalog
  cached(...args) {
    return this.catalogs.cached(...args);
  }
  catalog(resource) {
    return this.catalogs.catalog(resource);
  }
  availability(...args) {
    return this.catalogs.availability(...args);
  }
  cachedAvailability(items) {
    return this.catalogs.cachedAvailability(items);
  }
  checkedItems(...args) {
    return this.catalogs.checkedItems(...args);
  }
  playableItem(id) {
    return this.catalogs.playableItem(id);
  }
  allItems(...args) {
    return this.catalogs.allItems(...args);
  }
  queueItems(...args) {
    return this.catalogs.queueItems(...args);
  }
  shuffle(items, seed) {
    return this.catalogs.shuffle(items, seed);
  }
  browse(options) {
    return this.catalogs.browse(options);
  }
  filters(section) {
    return this.catalogs.filters(section);
  }
  details(id, type) {
    return this.catalogs.details(id, type);
  }
  artwork(...args) {
    return this.catalogs.artwork(...args);
  }
  items(items, defaultSection) {
    return this.catalogs.items(items, defaultSection);
  }
  subtitle(item) {
    return this.catalogs.subtitle(item);
  }
  neighbors(item) {
    return this.catalogs.neighbors(item);
  }
  continueWatching() {
    return this.catalogs.continueWatching();
  }
  recentlyAdded() {
    return this.catalogs.recentlyAdded();
  }
  nextEpisodeOffer(episodeMediaId) {
    return this.catalogs.nextEpisodeOffer(episodeMediaId);
  }
  // Transcode decision
  maxTranscodeQuality() {
    return this.transcode.maxTranscodeQuality();
  }
  transcodeParams(options) {
    return this.transcode.transcodeParams(options);
  }
  startDecision(media, quality) {
    return this.transcode.startDecision(media, quality);
  }
  selectAudioForTranscode(media, choices) {
    return this.transcode.selectAudioForTranscode(media, choices);
  }
  videoConversionDisabled() {
    return this.transcode.videoConversionDisabled();
  }
  selectSubtitleForBurn(media, choices) {
    return this.transcode.selectSubtitleForBurn(media, choices);
  }
  // Session lifecycle
  prepare(...args) {
    return this.lifecycle.prepare(...args);
  }
  source(...args) {
    return this.lifecycle.source(...args);
  }
  download(id) {
    return this.lifecycle.download(id);
  }
  startTranscode(...args) {
    return this.lifecycle.startTranscode(...args);
  }
  sessionHeaders(media, options) {
    return this.lifecycle.sessionHeaders(media, options);
  }
  confirmStarted(media, manifest) {
    return this.lifecycle.confirmStarted(media, manifest);
  }
  withPartLock(id, action) {
    return this.lifecycle.withPartLock(id, action);
  }
  stop(media) {
    return this.lifecycle.stop(media);
  }
  stopOwned(media) {
    return this.lifecycle.stopOwned(media);
  }
  async reconcileSessions(...args) {
    const report = await this.lifecycle.reconcileSessions(...args);
    this.shared.sessionReport = { ...report, checkedAt: Date.now() };
    return report;
  }
  ping(media) {
    return this.lifecycle.ping(media);
  }
  close() {
    for (const scope of [this, ...this.scopes.values()]) {
      for (const task of scope.access.itemChecks?.values() || []) task.abort();
      const { fileCache, catalogCache, imageCache, randomCache, artSources } = scope.catalogs;
      for (const cache of [fileCache, catalogCache, imageCache, randomCache]) {
        for (const entry of cache.values()) entry.task?.abort();
        cache.clear();
      }
      artSources.clear();
    }
    return this.shared.ownsPipeline ? this.pipeline.close() : Promise.resolve();
  }
}

module.exports = { Plex };
