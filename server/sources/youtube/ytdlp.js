'use strict';

const fs = require('node:fs');
const { createJobDirectory, leftoverJobs, videoJob, generationJob } = require('../../staging');
const fsp = fs.promises;
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { findOnPath, classifyHdr } = require('../../media-tools');
const { VIDEO_ID, parseYouTubeUrl, isAllowedThumbnailUrl } = require('./urls');
const { DASH_FORMAT, googleMediaHost, dashFormats, DashGeneration, withActivity } = require('./dash');
const { createJobProxy } = require('../uploads/web-containment');
const { PlaybackError } = require('../../errors');

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_TRACK = /^[A-Za-z0-9_.-]{1,64}$/;
const CONTAINER_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
};
const MEDIA_EXTS = new Set(Object.keys(CONTAINER_MIME));
const DEFAULT_MAX_CACHE_BYTES = 20 * 1024 * 1024 * 1024;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_TOOL_TIMEOUT_MS = 180000;
const MIN_EJS_VERSION = '2025.10.22';

function versionAtLeast(version, minimum) {
  const parts = String(version || '')
    .trim()
    .match(/^\d+(?:\.\d+){1,2}/)?.[0]
    ?.split('.')
    .map(Number);
  const minParts = String(minimum || '')
    .trim()
    .split('.')
    .map(Number);
  if (!parts || parts.some(n => !Number.isInteger(n))) return false;
  for (let i = 0; i < Math.max(parts.length, minParts.length); i++) {
    const a = parts[i] || 0;
    const b = minParts[i] || 0;
    if (a !== b) return a > b;
  }
  return true;
}

function safeBaseName(name) {
  if (typeof name !== 'string' || !name) return '';
  if (name.includes('/') || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') return '';
  return name;
}

async function safeCacheFile(cacheDir, filename) {
  if (!cacheDir) return null;
  const safe = safeBaseName(filename);
  if (!safe) return null;
  const dir = path.resolve(cacheDir);
  const file = path.resolve(dir, safe);
  if (path.dirname(file) !== dir) return null;
  try {
    const dirStat = await fsp.lstat(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
    const fileStat = await fsp.lstat(file);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return null;
    return { file, stat: fileStat };
  } catch {
    return null;
  }
}

/** Resolves a configured path or searches PATH for an executable binary. */
function resolveBinary(configured, defaultName, platform = process.platform, environment = process.env) {
  const value = typeof configured === 'string' ? configured.trim() : '';
  if (value) {
    if (!value.includes('/') && !value.includes('\\') && !value.startsWith('.')) {
      return findOnPath(value, environment, platform) || '';
    }
    try {
      if (!fs.statSync(value).isFile()) return '';
      if (platform !== 'win32') fs.accessSync(value, fs.constants.X_OK);
      return value;
    } catch {
      return '';
    }
  }
  return findOnPath(defaultName, environment, platform) || '';
}

function killChild(child) {
  if (!child || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } catch {
      /* Child already exited. */
    }
  }, 1500);
  timer.unref?.();
}

function defaultSpawnRunner(children) {
  return (bin, args, { cwd, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS, signal, maxStdoutBytes = MAX_STDOUT_BYTES } = {}) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      let child;
      try {
        child = spawn(bin, args, {
          cwd: cwd || undefined,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(Object.assign(new Error(`Could not start ${path.basename(bin)}: ${error.message}`), { status: 500 }));
        return;
      }
      children.add(child);

      const stdoutChunks = [];
      let stdoutLen = 0;
      const stderrChunks = [];
      let stderrLen = 0;
      let failure;
      let timer;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        children.delete(child);
      };
      const finishError = err => {
        if (failure) return;
        failure = err;
        killChild(child);
      };
      const onAbort = () => {
        finishError(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finishError(Object.assign(new Error(`${path.basename(bin)} timed out`), { status: 504 }));
        }, timeoutMs);
        timer.unref?.();
      }

      child.stdout?.on('data', chunk => {
        stdoutLen += chunk.length;
        if (stdoutLen > maxStdoutBytes) {
          finishError(Object.assign(new Error(`${path.basename(bin)} output exceeded limit`), { status: 502 }));
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr?.on('data', chunk => {
        if (stderrLen >= MAX_STDERR_BYTES) return;
        const room = MAX_STDERR_BYTES - stderrLen;
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
        stderrChunks.push(slice);
        stderrLen += slice.length;
      });
      child.on('error', error => {
        finishError(
          Object.assign(new Error(`${path.basename(bin)} failed to start: ${error.message}`), { status: 500 }),
        );
      });
      child.on('close', code => {
        cleanup();
        if (failure) return reject(failure);
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });
    });
}

function cleanYtDlpError(stderr) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('ERROR:')) return lines[i].slice(6).trim().slice(0, 240);
  }
  return lines.length ? lines[lines.length - 1].slice(0, 240) : '';
}

function mediaDownloadError({ code, stderr }) {
  // --ignore-errors lets yt-dlp finish the video when subtitles fail. A later
  // subtitle diagnostic must never mask an earlier download or merge error.
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map(line => line.trim());
  const subtitle = /^(?:WARNING|ERROR):\s+(?:Unable|Failed) to (?:download|write) (?:video )?subtitles?\b/i;
  const failure = lines.find(line => line.startsWith('ERROR:') && !subtitle.test(line));
  if (!failure && (code === 0 || (code === 1 && lines.some(line => subtitle.test(line))))) return '';
  return cleanYtDlpError(failure || stderr) || 'yt-dlp failed to download this video';
}

function yearFromUploadDate(raw) {
  if (typeof raw === 'string' && raw.length >= 4 && /^\d{4}/.test(raw)) return Number(raw.slice(0, 4));
  return undefined;
}

function normalizeSubTag(name, videoId) {
  const prefix = `${videoId}.`;
  const stem = name.slice(0, -4);
  const raw = stem.startsWith(prefix) ? stem.slice(prefix.length) : stem;
  const trackId = raw.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64) || 'und';
  const language = trackId.split('.')[0].slice(0, 16) || 'und';
  return { trackId, language };
}

function entryToVideoMeta(raw, fallbackId = '') {
  const id = String(raw?.id || fallbackId || '');
  const duration = Number(raw?.duration || 0);
  const isLive =
    !!raw?.is_live || !!raw?.is_upcoming || raw?.live_status === 'is_live' || raw?.live_status === 'is_upcoming';
  const thumb = typeof raw?.thumbnail === 'string' && isAllowedThumbnailUrl(raw.thumbnail) ? raw.thumbnail : undefined;
  return {
    id,
    status: 'ready',
    title: typeof raw?.title === 'string' && raw.title ? raw.title : 'YouTube video',
    channelTitle: typeof (raw?.channel || raw?.uploader) === 'string' ? raw.channel || raw.uploader : '',
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    thumbnailUrl: thumb,
    description: typeof raw?.description === 'string' ? raw.description.slice(0, 500) : '',
    year: yearFromUploadDate(raw?.upload_date),
    isLive,
  };
}

/**
 * Built-in rolling-cache `yt-dlp` runner with bounded concurrency, coalesced downloads,
 * WebVTT subtitles, and automatic LRU eviction under `cacheDirectory`.
 */
class YouTubeCache {
  constructor({
    cacheDirectory,
    maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
    maxConcurrent = 2,
    ytDlpPath = '',
    ffmpegPath = '',
    ffprobePath = '',
    cookiesFile = '',
    poTokenUrl = '',
    platform = process.platform,
    environment = process.env,
    ytdlpManager,
    processGate,
    runCommand,
    logger,
  } = {}) {
    if (!cacheDirectory) throw new Error('YouTube cacheDirectory is required');
    this.cacheDirectory = path.resolve(cacheDirectory);
    this.tmpDirectory = path.join(this.cacheDirectory, '_tmp');
    this.generationDirectory = path.join(this.cacheDirectory, '_generations');
    this.generations = new Map();
    this.cleanups = new Set();
    this.abort = new AbortController();
    this.maxCacheBytes = Math.max(0, Number(maxCacheBytes) || 0);
    this.maxConcurrent = Math.max(1, Math.min(Number(maxConcurrent) || 2, 4));
    this.ytDlpPathConfig = ytDlpPath || '';
    this.ffmpegPathConfig = ffmpegPath || '';
    this.ffprobePathConfig = ffprobePath || '';
    this.cookiesFile = cookiesFile || '';
    this.poTokenUrl = poTokenUrl || '';
    this.platform = platform;
    this.environment = environment;
    this.ytdlpManager = ytdlpManager || null;
    this.processGate = processGate;
    this.logger = logger;

    this.children = new Set();
    this.hasCustomRunner = typeof runCommand === 'function';
    this.runCommand = runCommand || defaultSpawnRunner(this.children);

    this.ready = new Map();
    this.jobs = new Map();
    this.active = new Map();
    this.leases = new Map();
    this.evictions = new Map();
    this.metaTimers = new Map();
    this.queue = [];
    this.initPromise = null;
    this.runtimePromise = null;
    this.ytdlpVersion = '';
    this.supportsJsRuntimes = false;
    this.closed = false;
    this.tick = Date.now();
  }

  nextTick() {
    this.tick = Math.max(this.tick + 1, Date.now());
    return this.tick;
  }

  resolveYtDlpInfo() {
    if (this.ytdlpManager) return this.ytdlpManager.resolve(this.ytDlpPathConfig);
    const resolved = resolveBinary(this.ytDlpPathConfig, 'yt-dlp', this.platform, this.environment);
    return {
      source: this.ytDlpPathConfig ? 'override' : resolved ? 'path' : 'none',
      path: resolved,
      ok: Boolean(resolved),
      overrideConfigured: Boolean(this.ytDlpPathConfig),
    };
  }

  resolveYtDlp() {
    return this.resolveYtDlpInfo().path;
  }

  resolveFfmpeg() {
    return resolveBinary(this.ffmpegPathConfig, 'ffmpeg', this.platform, this.environment);
  }

  resolveFfprobe() {
    const direct = resolveBinary(this.ffprobePathConfig, 'ffprobe', this.platform, this.environment);
    if (direct) return direct;
    const ffmpeg = this.resolveFfmpeg();
    if (!ffmpeg) return '';
    const sibling = path.join(path.dirname(ffmpeg), this.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    return resolveBinary(sibling, 'ffprobe', this.platform, this.environment);
  }

  baseYtDlpArgs({ includeJsRuntime = false } = {}) {
    const args = ['--no-config', '--no-call-home', '--no-update'];
    if (includeJsRuntime && this.supportsJsRuntimes && process.execPath) {
      args.push('--js-runtimes', `node:${process.execPath}`);
    }
    if (this.cookiesFile) args.push('--cookies', this.cookiesFile);
    if (this.poTokenUrl) args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${this.poTokenUrl}`);
    return args;
  }

  async detectRuntime(ytDlp, signal) {
    if (this.ytdlpVersion) return this.ytdlpVersion;
    if (!this.runtimePromise) {
      this.runtimePromise = (async () => {
        try {
          const res = await this.runCommand(ytDlp, ['--version'], { timeoutMs: 5000, signal });
          if (res.code === 0) {
            const ver = (res.stdout || '').trim().split(/\r?\n/)[0]?.slice(0, 40) || '';
            if (ver) {
              this.ytdlpVersion = ver;
              this.supportsJsRuntimes = versionAtLeast(ver, MIN_EJS_VERSION);
              return ver;
            }
          }
        } catch {
          /* Probe failures are surfaced by command execution or checkTools(). */
        } finally {
          this.runtimePromise = null;
        }
        return '';
      })();
    }
    return this.runtimePromise;
  }

  metaPath(videoId) {
    return path.join(this.cacheDirectory, `${videoId}.meta.json`);
  }

  async writeMeta(record) {
    const target = this.metaPath(record.id);
    const tmp = path.join(this.cacheDirectory, `.${record.id}.${randomUUID().slice(0, 8)}.meta.tmp`);
    const data = JSON.stringify(record);
    const handle = await fsp.open(tmp, 'wx');
    try {
      await handle.writeFile(data).finally(() => handle.close());
      await fsp.rename(tmp, target);
    } catch (error) {
      await this.rollbackFile(tmp);
      throw error;
    }
  }

  async rollbackFile(file) {
    try {
      await fsp.unlink(file);
    } catch (error) {
      if (error.code !== 'ENOENT')
        this.logger?.warn?.('YouTube', `Could not remove incomplete cache file ${path.basename(file)} (${error.code})`);
    }
  }

  acquire(videoId) {
    if (!videoId) return () => {};
    this.leases.set(videoId, (this.leases.get(videoId) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.leases.get(videoId) || 0) - 1;
      if (next > 0) this.leases.set(videoId, next);
      else this.leases.delete(videoId);
    };
  }

  touchRecord(record) {
    record.lastUsedMs = this.nextTick();
    if (this.closed || this.metaTimers.has(record.id)) return;
    const timer = setTimeout(() => {
      this.metaTimers.delete(record.id);
      if (this.closed || this.evictions.has(record.id) || this.ready.get(record.id) !== record) return;
      void this.writeMeta(record).catch(() => {});
    }, 5000);
    timer.unref?.();
    this.metaTimers.set(record.id, timer);
  }

  async ensureReady() {
    if (this.closed) throw Object.assign(new Error('YouTube cache is closed'), { status: 503 });
    if (!this.initPromise) {
      this.initPromise = this.loadExisting().catch(error => {
        this.initPromise = null;
        throw error;
      });
    }
    return this.initPromise;
  }

  async loadExisting() {
    await fsp.mkdir(this.cacheDirectory, { recursive: true });
    for (const job of leftoverJobs(this.tmpDirectory, videoJob)) await fsp.rm(job, { recursive: true, force: true });
    for (const job of leftoverJobs(this.generationDirectory, generationJob))
      await fsp.rm(job, { recursive: true, force: true });

    await this.readCatalog(this.ready, true);
  }

  // Settings can inspect a cold cache without running startup cleanup.
  async readCatalog(records, clean = false) {
    let entries;
    try {
      entries = await fsp.readdir(this.cacheDirectory, { withFileTypes: true });
    } catch (error) {
      if (!clean && error.code !== 'ENOENT') throw error;
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;
      const metaFile = path.join(this.cacheDirectory, entry.name);
      try {
        const data = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
        const vid = String(data?.id || '');
        if (!VIDEO_ID.test(vid) || entry.name !== vid + '.meta.json' || typeof data.filename !== 'string') continue;
        const ext = path.extname(data.filename);
        if (!MEDIA_EXTS.has(ext) || data.filename !== vid + ext) continue;
        data.subtitles = (Array.isArray(data.subtitles) ? data.subtitles : []).filter(
          sub => typeof sub?.id === 'string' && SAFE_TRACK.test(sub.id) && sub.file === vid + '.' + sub.id + '.vtt',
        );
        const safe = await safeCacheFile(this.cacheDirectory, data.filename);
        if (!safe) {
          if (clean) await fsp.unlink(metaFile).catch(() => {});
          continue;
        }
        data.size = safe.stat.size;
        data.status = 'ready';
        if (!Number.isFinite(data.lastUsedMs)) data.lastUsedMs = data.mtimeMs || safe.stat.mtimeMs || Date.now();
        records.set(vid, data);
      } catch {
        /* Ignore corrupt metadata files on startup. */
      }
    }
  }

  async storageReport() {
    const records = new Map();
    if (!this.initPromise) await this.readCatalog(records);
    if (this.initPromise) await this.initPromise;
    const cached = this.initPromise ? this.ready : records;
    const items = [];
    let bytes = 0;
    for (const rec of [...cached.values()].sort((a, b) => a.lastUsedMs - b.lastUsedMs)) {
      const size = await this.entryBytes(rec);
      if (cached.get(rec.id) !== rec) continue;
      bytes += size;
      if (!this.evictions.has(rec.id) && !this.active.has(rec.id) && !this.jobs.has(rec.id) && !this.leases.has(rec.id))
        items.push({ name: rec.filename, bytes: size, reason: 'Unused cache entry' });
    }
    return {
      name: 'YouTube cache',
      count: cached.size,
      bytes,
      items,
      active: this.jobs.size,
      readers: [...this.leases.values()].reduce((a, b) => a + b, 0),
    };
  }

  async entryBytes(record) {
    let total = Number(record.size || 0);
    for (const sub of record.subtitles || []) {
      const safe = await safeCacheFile(this.cacheDirectory, sub.file);
      if (safe) total += safe.stat.size;
    }
    return total;
  }

  async cacheStats() {
    await this.ensureReady();
    let bytes = this.generationBytes();
    for (const rec of this.ready.values()) bytes += await this.entryBytes(rec);
    return { files: this.ready.size, bytes, maxBytes: this.maxCacheBytes };
  }

  async evictIfNeeded(protect = new Set()) {
    if (this.maxCacheBytes <= 0) return;
    let total = this.generationBytes();
    const sizes = new Map();
    for (const rec of this.ready.values()) {
      const bytes = await this.entryBytes(rec);
      sizes.set(rec.id, bytes);
      total += bytes;
    }
    if (total <= this.maxCacheBytes) return;

    const candidates = [...this.ready.values()]
      .filter(rec => sizes.has(rec.id) && !protect.has(rec.id))
      .sort((a, b) => Number(a.lastUsedMs || a.mtimeMs || 0) - Number(b.lastUsedMs || b.mtimeMs || 0));

    for (const rec of candidates) {
      if (total <= this.maxCacheBytes) break;
      if (this.ready.get(rec.id) !== rec || this.evictions.has(rec.id)) continue;
      // Earlier unlinks yield. Playback may have acquired this candidate since the pass began.
      if (this.active.has(rec.id) || this.jobs.has(rec.id) || this.leases.has(rec.id)) continue;
      const primary = safeBaseName(rec.filename) ? path.join(this.cacheDirectory, rec.filename) : '';
      const removing = this.removeEntry(rec, primary);
      this.evictions.set(rec.id, removing);
      try {
        if (await removing) total -= sizes.get(rec.id) || 0;
      } finally {
        this.evictions.delete(rec.id);
      }
    }
  }

  generationBytes(reserved = false) {
    return [...this.generations.values()].reduce(
      (total, generation) => total + generation.bytes * (reserved && !generation.done ? 2 : 1),
      0,
    );
  }

  pinGeneration(generation) {
    if (this.generations.get(generation.id) !== generation || generation.ingest?.error)
      throw generation.ingest?.error || new PlaybackError('This YouTube playback is no longer available.');
    generation.users++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      generation.users--;
      this.collectGeneration(generation);
    };
  }

  collectGeneration(generation) {
    if (!generation.done || generation.users || generation.readers || !this.generations.delete(generation.id)) return;
    if (!generation.staged) return;
    const cleanup = fsp
      .rm(generation.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      .catch(() => {})
      .finally(() => this.cleanups.delete(cleanup));
    this.cleanups.add(cleanup);
  }

  async removeEntry(record, primary) {
    if (primary) {
      try {
        await fsp.unlink(primary);
      } catch (error) {
        if (error?.code !== 'ENOENT') return false;
      }
    }
    clearTimeout(this.metaTimers.get(record.id));
    this.metaTimers.delete(record.id);
    this.ready.delete(record.id);
    for (const sub of record.subtitles || [])
      if (safeBaseName(sub.file)) await fsp.unlink(path.join(this.cacheDirectory, sub.file)).catch(() => {});
    await fsp.unlink(this.metaPath(record.id)).catch(() => {});
    return true;
  }

  async checkTools({ signal } = {}) {
    const info = this.resolveYtDlpInfo();
    const ytDlpPath = info.path;
    const ffmpegPath = this.resolveFfmpeg();
    const ffprobePath = this.resolveFfprobe();
    if (!ytDlpPath) {
      return {
        ok: false,
        ytdlp: null,
        ytdlpSource: info.source || 'none',
        ytDlpPath: '',
        ffmpeg: !!ffmpegPath,
        ffprobe: !!ffprobePath,
        ffmpegPath,
        ffprobePath,
        cacheDirectory: this.cacheDirectory,
        error:
          info.error ||
          (this.ytDlpPathConfig
            ? `Configured yt-dlp executable was not found at ${this.ytDlpPathConfig}`
            : 'yt-dlp was not found on PATH; install yt-dlp or set yt_dlp in Advanced options'),
      };
    }
    try {
      const res = await this.runCommand(ytDlpPath, ['--version'], { timeoutMs: 5000, signal });
      if (res.code !== 0) {
        return {
          ok: false,
          ytdlp: null,
          ytdlpSource: info.source || 'none',
          ytDlpPath,
          ffmpeg: !!ffmpegPath,
          ffprobe: !!ffprobePath,
          ffmpegPath,
          ffprobePath,
          cacheDirectory: this.cacheDirectory,
          error: cleanYtDlpError(res.stderr) || 'yt-dlp exited with an error',
        };
      }
      const ytdlp = (res.stdout || '').trim().split(/\r?\n/)[0]?.slice(0, 40) || 'unknown';
      this.ytdlpVersion = ytdlp;
      this.supportsJsRuntimes = versionAtLeast(ytdlp, MIN_EJS_VERSION);
      return {
        ok: true,
        ytdlp,
        ytdlpSource: info.source || 'path',
        outdated: !this.supportsJsRuntimes,
        ytDlpPath,
        ffmpeg: !!ffmpegPath,
        ffprobe: !!ffprobePath,
        ffmpegPath,
        ffprobePath,
        cacheDirectory: this.cacheDirectory,
      };
    } catch (error) {
      return {
        ok: false,
        ytdlp: null,
        ytdlpSource: info.source || 'none',
        ytDlpPath,
        ffmpeg: !!ffmpegPath,
        ffprobe: !!ffprobePath,
        ffmpegPath,
        ffprobePath,
        cacheDirectory: this.cacheDirectory,
        error: error.message || 'Could not run yt-dlp',
      };
    }
  }

  async recent(limit = 30) {
    await this.ensureReady();
    const capped = Math.max(1, Math.min(Number(limit) || 30, 100));
    return [...this.ready.values()]
      .sort((a, b) => Number(b.lastUsedMs || b.mtimeMs || 0) - Number(a.lastUsedMs || a.mtimeMs || 0))
      .slice(0, capped);
  }

  async metadata(rawUrl, { limit = 50, signal } = {}) {
    const parsed = parseYouTubeUrl(rawUrl);
    const ytDlp = this.resolveYtDlp();
    if (!ytDlp) throw Object.assign(new Error('yt-dlp was not found on this server'), { status: 500 });
    await this.detectRuntime(ytDlp, signal);
    const capped = Math.max(1, Math.min(Number(limit) || 50, 200));

    if (parsed.kind === 'video') {
      const args = [
        ...this.baseYtDlpArgs({ includeJsRuntime: true }),
        '--dump-single-json',
        '--skip-download',
        '--no-playlist',
        '--',
        parsed.canonicalUrl,
      ];
      const releaseJob = this.ytdlpManager?.acquireJob?.();
      const res = await this.runCommand(ytDlp, args, { timeoutMs: 30000, signal }).finally(() => releaseJob?.());
      if (res.code !== 0) {
        const msg = cleanYtDlpError(res.stderr) || 'Could not read YouTube video info';
        this.logger?.warn?.(
          'YouTube',
          `Metadata failed for ${parsed.canonicalUrl} (exit ${res.code}, yt-dlp ${this.ytdlpVersion || 'unknown'}): ${msg}`,
        );
        throw Object.assign(new Error(msg), { status: 502 });
      }
      const raw = JSON.parse(res.stdout);
      return { kind: 'video', video: entryToVideoMeta(raw, parsed.videoId) };
    }

    const args = [
      ...this.baseYtDlpArgs({ includeJsRuntime: true }),
      '--dump-single-json',
      '--flat-playlist',
      '--playlist-end',
      String(capped),
      '--',
      parsed.canonicalUrl,
    ];
    const releaseJob = this.ytdlpManager?.acquireJob?.();
    const res = await this.runCommand(ytDlp, args, { timeoutMs: 45000, signal }).finally(() => releaseJob?.());
    if (res.code !== 0) {
      const msg = cleanYtDlpError(res.stderr) || 'Could not read YouTube playlist';
      this.logger?.warn?.(
        'YouTube',
        `Playlist metadata failed for ${parsed.canonicalUrl} (exit ${res.code}, yt-dlp ${this.ytdlpVersion || 'unknown'}): ${msg}`,
      );
      throw Object.assign(new Error(msg), { status: 502 });
    }
    const raw = JSON.parse(res.stdout);
    const items = [];
    for (const entry of raw?.entries || []) {
      if (!entry || typeof entry !== 'object') continue;
      const vid = String(entry.id || '');
      if (!VIDEO_ID.test(vid)) continue;
      const item = entryToVideoMeta(entry, vid);
      if (item.isLive || !(item.duration > 0)) continue;
      items.push(item);
    }
    const thumbs = Array.isArray(raw?.thumbnails) ? raw.thumbnails : [];
    const lastThumb = thumbs.length ? thumbs[thumbs.length - 1]?.url : undefined;
    return {
      kind: 'playlist',
      id: String(raw?.id || parsed.playlistId),
      title: raw?.title || 'YouTube playlist',
      channelTitle: raw?.channel || raw?.uploader || '',
      itemCount: Number(raw?.playlist_count) || items.length,
      thumbnailUrl: isAllowedThumbnailUrl(lastThumb) ? lastThumb : undefined,
      items,
    };
  }

  async prepare(videoId, { signal, progressive = false } = {}) {
    if (!VIDEO_ID.test(videoId || '')) throw Object.assign(new Error('Invalid video ID'), { status: 400 });
    await this.ensureReady();
    const removing = this.evictions.get(videoId);
    if (removing) await removing;
    signal?.throwIfAborted();

    const cached = this.ready.get(videoId);
    if (cached) {
      const safe = await safeCacheFile(this.cacheDirectory, cached.filename);
      if (safe) {
        if (!Array.isArray(cached.streams)) {
          const probed = await this.probeMedia(safe.file);
          Object.assign(cached, probed, ...(Array.isArray(probed.streams) ? [] : [{ streams: [] }]));
          await this.writeMeta(cached).catch(() => {});
        }
        this.touchRecord(cached);
        return cached;
      }
      this.ready.delete(videoId);
      await fsp.unlink(this.metaPath(videoId)).catch(() => {});
    }

    const job = this.enqueueJob(videoId, 1);
    const jobPromise = progressive ? Promise.race([this.jobs.get(videoId).preview, job]) : job;
    if (!signal) return jobPromise;

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      const onAbort = () => reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      signal.addEventListener('abort', onAbort, { once: true });
      jobPromise.then(
        val => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        err => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  async warm(items) {
    if (this.closed) return;
    await this.ensureReady();
    for (const entry of (items || []).slice(0, 3)) {
      const id = entry?.id;
      if (!VIDEO_ID.test(id || '')) continue;
      if (this.ready.has(id) || this.jobs.has(id)) continue;
      void this.enqueueJob(id, 0).catch(error => {
        if (!this.closed) this.logger?.warn?.('YouTubeWarm', error?.message || String(error));
      });
    }
  }

  enqueueJob(videoId, priority) {
    const existing = this.jobs.get(videoId);
    if (existing) {
      if (priority > existing.priority) {
        existing.priority = priority;
        const queued = this.queue.find(item => item.videoId === videoId);
        if (queued) queued.priority = priority;
      }
      return existing.promise;
    }

    let resolveJob, rejectJob, publish;
    const promise = new Promise((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    const preview = new Promise(resolve => {
      publish = resolve;
    });
    const entry = {
      videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      priority,
      resolve: resolveJob,
      reject: rejectJob,
      publish,
    };
    this.jobs.set(videoId, { promise, preview, priority });
    this.queue.push(entry);
    this.pumpQueue();
    return promise;
  }

  pumpQueue() {
    if (this.closed) return;
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      let bestIndex = 0;
      for (let i = 1; i < this.queue.length; i++) {
        if (this.queue[i].priority > this.queue[bestIndex].priority) bestIndex = i;
      }
      const [item] = this.queue.splice(bestIndex, 1);
      const task = this.downloadVideo(item.videoId, item.canonicalUrl, item.publish)
        .then(
          record => item.resolve(record),
          error => item.reject(error),
        )
        .finally(() => {
          this.active.delete(item.videoId);
          this.jobs.delete(item.videoId);
          this.pumpQueue();
        });
      this.active.set(item.videoId, task);
    }
  }

  async probeMedia(mediaFile, ffprobe = this.resolveFfprobe()) {
    if (!ffprobe) return {};
    try {
      const probe = () =>
        this.runCommand(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', mediaFile], {
          timeoutMs: 15000,
          signal: this.abort.signal,
        });
      const res = await (this.processGate ? this.processGate.run(this.abort.signal, probe) : probe());
      if (res.code !== 0) return {};
      const data = JSON.parse(res.stdout);
      const rawStreams = Array.isArray(data?.streams) ? data.streams : [];
      const video = rawStreams.find(s => s.codec_type === 'video');
      const audio = rawStreams.find(s => s.codec_type === 'audio');
      const duration = Number(data?.format?.duration || 0);
      const bitrateRaw = Number(data?.format?.bit_rate || 0);
      const hdr = classifyHdr(video);
      const bitDepth = Number(video?.bits_per_raw_sample) || (hdr.hdr ? 10 : 8);
      const streams = [];
      for (const s of rawStreams) {
        if ((s.codec_type !== 'audio' && s.codec_type !== 'subtitle') || !Number.isSafeInteger(s.index)) continue;
        const lang = typeof s.tags?.language === 'string' ? s.tags.language.trim() : undefined;
        const title = typeof s.tags?.title === 'string' ? s.tags.title.trim() : undefined;
        streams.push({
          index: s.index,
          codec_type: s.codec_type,
          codec_name: s.codec_name ? String(s.codec_name) : undefined,
          channels: Number.isFinite(Number(s.channels)) ? Number(s.channels) : undefined,
          ...(lang ? { language: lang } : {}),
          ...(title ? { title } : {}),
          default: s.disposition?.default === 1,
          forced: s.disposition?.forced === 1,
          sdh: s.disposition?.hearing_impaired === 1,
          commentary: s.disposition?.comment === 1,
          description: s.disposition?.visual_impaired === 1,
        });
      }
      return {
        ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
        ...(Number.isFinite(bitrateRaw) && bitrateRaw > 0 ? { bitrate: Math.round(bitrateRaw / 1000) } : {}),
        ...(video?.codec_name ? { videoCodec: String(video.codec_name) } : {}),
        ...(audio?.codec_name ? { audioCodec: String(audio.codec_name) } : {}),
        ...(video?.width ? { width: Number(video.width) } : {}),
        ...(video?.height ? { height: Number(video.height) } : {}),
        hdr: {
          hdr: hdr.hdr,
          kind: hdr.kind,
          label: hdr.label,
          doviProfile: hdr.doviProfile ?? null,
        },
        bitDepth,
        streams,
      };
    } catch {
      return {};
    }
  }

  async downloadVideo(videoId, canonicalUrl, publish) {
    if (this.closed) throw Object.assign(new Error('YouTube cache is closing'), { status: 503 });
    const ytDlp = this.resolveYtDlp();
    if (!ytDlp) {
      throw Object.assign(new Error('yt-dlp was not found on this server; install yt-dlp or set yt_dlp'), {
        status: 500,
      });
    }
    await this.detectRuntime(ytDlp);
    this.logger?.info?.('YouTube', `Downloading ${videoId} (yt-dlp ${this.ytdlpVersion || 'unknown'})`);
    const ffmpeg = this.resolveFfmpeg();
    const releaseJob = this.ytdlpManager?.acquireJob?.();
    let staged = false;
    const stage = path.join(this.tmpDirectory, `${videoId}-${randomUUID().slice(0, 8)}`);
    try {
      if (ffmpeg && this.maxCacheBytes > 0) {
        const result = await this.downloadDash({ videoId, canonicalUrl, ytDlp, ffmpeg, publish });
        if (result) return result;
      }
      await createJobDirectory(stage);
      staged = true;
      const outTemplate = path.join(stage, `${videoId}.%(ext)s`);
      const formatArgs = ffmpeg
        ? [
            '--ffmpeg-location',
            path.dirname(ffmpeg),
            '--merge-output-format',
            'mp4',
            '--format',
            'bv*[vcodec^=avc1]+ba[acodec^=mp4a]/b[ext=mp4]/bv*+ba/b',
          ]
        : ['--format', 'b[ext=mp4]/b'];
      const args = [
        ...this.baseYtDlpArgs({ includeJsRuntime: true }),
        '--ignore-errors',
        '--no-playlist',
        '--write-info-json',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        'en.*,en',
        '--sub-format',
        'vtt',
        ...formatArgs,
        '-o',
        outTemplate,
        '--',
        canonicalUrl,
      ];
      const res = await withActivity(
        signal => this.runCommand(ytDlp, args, { cwd: stage, timeoutMs: 0, signal }),
        async () => {
          const names = await fsp.readdir(stage, { withFileTypes: true });
          const sizes = await Promise.all(
            names
              .filter(entry => entry.isFile())
              .map(entry =>
                fsp.stat(path.join(stage, entry.name)).then(
                  stat => stat.size,
                  error => {
                    if (error.code === 'ENOENT') return 0;
                    throw error;
                  },
                ),
              ),
          );
          return sizes.reduce((total, size) => total + size, 0);
        },
        this.abort.signal,
      );
      if (this.closed) throw Object.assign(new Error('YouTube cache closed during download'), { status: 503 });

      const msg = mediaDownloadError(res);
      if (msg) {
        this.logger?.warn?.(
          'YouTube',
          `Download failed for ${videoId} (exit ${res.code}, yt-dlp ${this.ytdlpVersion || 'unknown'}): ${msg}`,
        );
        throw Object.assign(new Error(msg), { status: 502 });
      }

      // Match the -o template exactly. Files like ID.f137.mp4 are merge inputs.
      const outputs = (await fsp.readdir(stage)).filter(name => {
        const ext = path.extname(name);
        return name === videoId + ext && MEDIA_EXTS.has(ext.toLowerCase());
      });
      const output = outputs.length === 1 && (await safeCacheFile(stage, outputs[0]));
      if (!output || !output.stat.size)
        throw Object.assign(new Error('yt-dlp did not produce a complete video file'), { status: 502 });

      const infoFile = path.join(stage, `${videoId}.info.json`);
      let rawInfo = {};
      try {
        rawInfo = JSON.parse(await fsp.readFile(infoFile, 'utf8'));
      } catch {
        /* Metadata fallback stays minimal if info.json was omitted. */
      }
      const meta = entryToVideoMeta(rawInfo, videoId);
      if (meta.isLive)
        throw Object.assign(new Error('Live streams and upcoming premieres are not supported'), { status: 400 });

      const ffprobe = this.resolveFfprobe();
      const probed = await this.probeMedia(output.file, ffprobe);
      if (ffprobe || res.code !== 0) {
        // A selected picture+audio pair must contain both tracks. On a subtitle
        // error, accept a silent video only when the source identifies it as such.
        const pair = rawInfo?.requested_formats?.length > 1;
        const needsAudio = pair || (rawInfo?.acodec ? rawInfo.acodec !== 'none' : res.code !== 0);
        if (!probed.videoCodec || (needsAudio && !probed.audioCodec))
          throw Object.assign(new Error('Could not verify the required streams in the YouTube download.'), {
            status: 502,
          });
      }
      if (res.code !== 0)
        this.logger?.warn?.('YouTube', `Subtitle warning for ${videoId}: ${cleanYtDlpError(res.stderr)}`);
      const captions = await this.stageSubtitles(stage, videoId);
      return await this.publishMedia(videoId, meta, stage, outputs[0], captions, { probed });
    } finally {
      releaseJob?.();
      if (staged) await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }

  async stageSubtitles(stage, stem) {
    const files = await fsp.readdir(stage, { withFileTypes: true });
    return files
      .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.vtt'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(entry => {
        const { trackId, language } = normalizeSubTag(entry.name, stem);
        return { id: trackId, language, label: language.toUpperCase(), file: entry.name };
      });
  }

  async downloadDash({ videoId, canonicalUrl, ytDlp, ffmpeg, publish }) {
    let raw;
    try {
      const extracted = await this.runCommand(
        ytDlp,
        [
          ...this.baseYtDlpArgs({ includeJsRuntime: true }),
          '--no-playlist',
          '--skip-download',
          '-J',
          '--format',
          `${DASH_FORMAT}/b`,
          '--',
          canonicalUrl,
        ],
        { timeoutMs: 30000, signal: this.abort.signal },
      );
      if (extracted.code !== 0) return;
      raw = JSON.parse(extracted.stdout);
    } catch (error) {
      this.abort.signal.throwIfAborted();
      return;
    }
    const meta = entryToVideoMeta(raw, videoId);
    if (meta.isLive)
      throw Object.assign(new Error('Live streams and upcoming premieres are not supported'), { status: 400 });
    const formats = raw.id === videoId && dashFormats(raw);
    if (!formats) return;
    const id = randomUUID();
    const generation = new DashGeneration(id, path.join(this.generationDirectory, `${videoId}-${id}`), formats);
    generation.videoId = videoId;
    // The raw pair and its merged cache copy can coexist while a room holds a lease.
    if (generation.bytes * 2 + this.generationBytes(true) > this.maxCacheBytes) return;
    this.generations.set(id, generation);
    let proxy;
    const signal = AbortSignal.any([this.abort.signal, generation.abort.signal]);
    try {
      await this.evictIfNeeded();
      await createJobDirectory(generation.directory);
      generation.staged = true;
      const info = path.join(generation.directory, 'download.json');
      // Reload only the selected transfers. If either URL fails, the cache owns retry and fallback.
      const selected = { ...raw, formats: raw.requested_formats };
      delete selected.webpage_url;
      await fsp.writeFile(info, JSON.stringify(selected), { mode: 0o600 });
      proxy = await createJobProxy({
        maxBytes: Math.ceil(generation.bytes * 1.15) + 8 * 1024 * 1024,
        isBlockedTarget: ({ hostname }) => !googleMediaHost(hostname) && hostname !== 'www.youtube.com',
        onLimitExceeded: () =>
          generation.abort.abort(new PlaybackError('The YouTube download exceeded its byte limit.')),
      });
      const { video, audio } = generation.tracks;
      const observe = async () => {
        const bytes = await generation.measure();
        const ingest = generation.prepare();
        if (!generation.published && ingest?.canPlayFrom(0) && bytes < generation.bytes) {
          generation.subtitles = await this.stageSubtitles(generation.directory, 'video');
          generation.published = true;
          generation.record = {
            ...meta,
            dash: generation,
            duration: ingest.duration,
            container: 'mp4',
            size: generation.bytes,
            bitrate: Math.round((generation.bytes * 8) / ingest.duration / 1000),
            width: formats.video.width,
            height: formats.video.height,
            videoCodec: 'h264',
            audioCodec: 'aac',
            streams: [{ codec_type: 'audio', codec_name: 'aac', index: 0, default: true }],
            subtitles: generation.subtitles,
          };
          publish?.(generation.record);
        }
        return bytes;
      };
      await withActivity(
        async activity => {
          const stop = new AbortController();
          const downloadSignal = AbortSignal.any([activity, stop.signal]);
          const jobs = Object.entries(generation.tracks).map(async ([kind, track]) => {
            const result = await this.runCommand(
              ytDlp,
              [
                ...this.baseYtDlpArgs({ includeJsRuntime: true }),
                '--load-info-json',
                info,
                '--no-playlist',
                '--downloader',
                'native',
                '--proxy',
                proxy.proxyUrl,
                '--fixup',
                'never',
                '--no-part',
                '--retries',
                '0',
                '--no-continue',
                '--max-filesize',
                String(track.file.size),
                ...(kind === 'video'
                  ? [
                      '--ignore-errors',
                      '--write-subs',
                      '--write-auto-subs',
                      '--sub-langs',
                      'en.*,en',
                      '--sub-format',
                      'vtt',
                    ]
                  : []),
                '--format',
                formats[kind].format_id,
                '-o',
                track.file.path,
              ],
              { cwd: generation.directory, timeoutMs: 0, signal: downloadSignal },
            );
            const stat = await fsp.lstat(track.file.path).catch(() => null);
            if (!stat?.isFile() || stat.size !== track.file.size || (kind === 'audio' && result.code !== 0))
              throw new PlaybackError(`The YouTube ${kind} download ended before its declared length.`);
          });
          try {
            await Promise.all(jobs);
          } catch (error) {
            stop.abort(error);
            await Promise.allSettled(jobs);
            throw error;
          }
        },
        observe,
        signal,
      );
      await fsp.unlink(info);
      await generation.measure();
      if (!generation.prepare()) throw new PlaybackError('The YouTube download had no usable DASH indexes.');
      await generation.finish();
      const merged = 'merged.mp4';
      const merge = () =>
        this.runCommand(
          ffmpeg,
          [
            '-v',
            'error',
            '-nostdin',
            '-i',
            video.file.path,
            '-i',
            audio.file.path,
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            path.join(generation.directory, merged),
          ],
          { signal, timeoutMs: 180000 },
        );
      const result = await (this.processGate
        ? this.processGate.run(signal, merge, { priority: 'background' })
        : merge());
      if (result.code !== 0) throw new PlaybackError('The YouTube download could not be merged for the cache.');
      const captions = generation.subtitles || (await this.stageSubtitles(generation.directory, 'video'));
      return await this.publishMedia(videoId, meta, generation.directory, merged, captions, { copyCaptions: true });
    } catch (error) {
      const failed = signal.aborted ? signal.reason : error;
      generation.fail(
        failed instanceof PlaybackError ? failed : new PlaybackError('The YouTube download stopped before finishing.'),
      );
      this.abort.signal.throwIfAborted();
      if (generation.published) throw failed;
      this.logger?.info?.('YouTube', `No playable DASH stream for ${videoId}; using the complete-file download.`);
    } finally {
      await proxy?.close().catch(() => {});
      if (generation.staged)
        await fsp.rm(path.join(generation.directory, 'download.json'), { force: true }).catch(() => {});
      generation.done = true;
      this.collectGeneration(generation);
    }
  }

  async publishMedia(videoId, meta, stage, filename, captions, { copyCaptions = false, probed } = {}) {
    if (meta.id !== videoId) throw new PlaybackError('The YouTube download did not match the requested video.');
    const ext = path.extname(filename).toLowerCase();
    const destFilename = `${videoId}${ext}`;
    const destMedia = path.join(this.cacheDirectory, destFilename);
    // Both rename and copyFile can replace existing files. Claim each name
    // exclusively before writing so even a partial copy belongs to this job.
    const owned = [];
    const reserve = async file => {
      const handle = await fsp.open(file, 'wx');
      owned.push(file);
      await handle.close();
    };
    let record;
    try {
      await reserve(destMedia);
      await fsp.rename(path.join(stage, filename), destMedia);
      const subtitles = [];
      for (const sub of captions) {
        const subFilename = `${videoId}.${sub.id}.vtt`;
        const dest = path.join(this.cacheDirectory, subFilename);
        await reserve(dest);
        await (copyCaptions ? fsp.copyFile : fsp.rename)(path.join(stage, sub.file), dest);
        subtitles.push({ ...sub, file: subFilename });
      }

      probed ??= await this.probeMedia(destMedia);
      const stat = await fsp.stat(destMedia);
      const ts = this.nextTick();
      record = {
        ...meta,
        ...probed,
        status: 'ready',
        filename: destFilename,
        container: ext.slice(1),
        size: stat.size,
        mtimeMs: stat.mtimeMs || ts,
        lastUsedMs: ts,
        subtitles,
      };
      await reserve(this.metaPath(videoId));
      await this.writeMeta(record);
    } catch (error) {
      for (const file of owned) await this.rollbackFile(file);
      throw error;
    }
    this.ready.set(videoId, record);
    this.logger?.info?.(
      'YouTube',
      `Cached ${videoId} (${destFilename}, ${Math.round(record.size / 1024)} KB, ${Math.round(record.duration || 0)}s)`,
    );
    await this.evictIfNeeded(new Set([videoId]));
    return record;
  }

  async resolveMediaFile(videoId) {
    if (!VIDEO_ID.test(videoId || '')) return null;
    await this.ensureReady();
    if (this.evictions.has(videoId)) return null;
    const rec = this.ready.get(videoId);
    if (!rec) return null;
    const safe = await safeCacheFile(this.cacheDirectory, rec.filename);
    if (!safe) {
      this.ready.delete(videoId);
      await fsp.unlink(this.metaPath(videoId)).catch(() => {});
      return null;
    }
    this.touchRecord(rec);
    const ext = path.extname(safe.file).toLowerCase();
    return {
      file: safe.file,
      stat: safe.stat,
      contentType: CONTAINER_MIME[ext] || 'video/mp4',
      record: rec,
    };
  }

  async resolveSubtitleFile(videoId, trackId) {
    if (!VIDEO_ID.test(videoId || '') || !SAFE_TRACK.test(trackId || '')) return null;
    await this.ensureReady();
    if (this.evictions.has(videoId)) return null;
    const rec = this.ready.get(videoId);
    if (!rec) return null;
    const sub = (rec.subtitles || []).find(s => s.id === trackId);
    if (!sub) return null;
    const safe = await safeCacheFile(this.cacheDirectory, sub.file);
    return safe ? safe.file : null;
  }

  async close() {
    this.closed = true;
    this.abort.abort(new PlaybackError('YouTube source shutting down.'));
    for (const timer of this.metaTimers.values()) clearTimeout(timer);
    this.metaTimers.clear();
    const cancelled = Object.assign(new Error('YouTube source shutting down'), { status: 503 });
    while (this.queue.length) {
      const queued = this.queue.shift();
      queued.reject(cancelled);
    }
    for (const child of [...this.children]) killChild(child);
    await Promise.allSettled([...this.active.values()]);
    await Promise.allSettled([...this.cleanups]);
  }
}

module.exports = {
  YouTubeCache,
  resolveBinary,
  versionAtLeast,
  safeBaseName,
  safeCacheFile,
  SAFE_ID,
  SAFE_TRACK,
  CONTAINER_MIME,
  DEFAULT_MAX_CACHE_BYTES,
  MIN_EJS_VERSION,
};
