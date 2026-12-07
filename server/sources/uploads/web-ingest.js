// @ts-check
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const Policy = require('../../room-policy');
const { findOnPath } = require('../../media-tools');
const { SAFE_SUBTITLE_FILE } = require('../../room-uploads');
const {
  VIDEO_TYPES: TYPES,
  uploadFailure: failure,
  probeUploadedVideo,
  renameWithRetry,
} = require('../../upload-session');
const { classifyUploadUrl, checkWebUrlPolicy, compileWebUrlRules, isProxyTargetBlocked } = require('./web-policy');
const { createJobProxy, runContainedProcess } = require('./web-containment');

const MAX_CONCURRENT = 2;
const MAX_BACKLOG = 4;
const MAX_ACTIVE_PER_USER = 2;
const MAX_SUBTITLE_FILES = 10;
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
const RECENT_TTL_MS = 30 * 60 * 1000;
const MAX_RECENT = 50;
const JOB_TIMEOUT_MS = 10 * 60 * 1000;

function sanitizeExtractor(raw) {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return clean || 'web';
}

function sanitizeJobTitle(raw, fallback) {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
  return cleaned || fallback;
}

function parseProgressLine(line) {
  if (!line || !line.includes('[download]')) return null;
  const pctMatch = /\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+([~]?\s*[\d.]+\s*[KMGTP]?i?B)/i.exec(line);
  if (pctMatch) {
    const pct = Math.min(99, Math.max(0, Math.round(Number(pctMatch[1]))));
    return { percent: Number.isFinite(pct) ? pct : null, bytes: null };
  }
  const bytesMatch = /\[download\]\s+([\d.]+)\s*([KMGTP]?i?B)\s+at/i.exec(line);
  if (bytesMatch) {
    const val = Number(bytesMatch[1]);
    const unit = bytesMatch[2].toLowerCase();
    const mult = unit.startsWith('k') ? 1024 : unit.startsWith('m') ? 1024 ** 2 : unit.startsWith('g') ? 1024 ** 3 : 1;
    if (Number.isFinite(val)) return { percent: null, bytes: Math.round(val * mult) };
  }
  return null;
}

function classifyFetchError(err, output, proxy, { maxDurationMinutes = 60, meta = null } = {}) {
  if (err?.name === 'AbortError' || err?.errorCode === 'cancelled') {
    return { errorCode: 'cancelled', errorMessage: 'Fetch cancelled.' };
  }
  if (err?.errorCode && err?.safeMessage) {
    return { errorCode: err.errorCode, errorMessage: err.safeMessage };
  }
  const blockedReason = proxy?.getBlockedReason?.() || '';
  if (blockedReason === 'Blocked by server URL policy' || err?.errorCode === 'url_blocked') {
    return {
      errorCode: 'url_blocked',
      errorMessage: 'Links from this address are blocked on this server.',
    };
  }
  if (blockedReason || err?.errorCode === 'network_blocked') {
    return {
      errorCode: 'network_blocked',
      errorMessage: 'Destination address is not allowed by server network policy.',
    };
  }
  if (proxy?.getLimitReason?.() || err?.errorCode === 'quota_exceeded') {
    return { errorCode: 'quota_exceeded', errorMessage: 'Transfer exceeded the configured size or quota limit.' };
  }
  if (err?.errorCode === 'timeout') {
    return { errorCode: 'timeout', errorMessage: 'Timed out while fetching this link.' };
  }
  if (meta?.is_live || meta?.live_status === 'is_live' || meta?.live_status === 'is_upcoming') {
    return { errorCode: 'live_unsupported', errorMessage: 'Live streams and upcoming premieres are not supported.' };
  }
  const metaDuration = Number(meta?.duration || 0);
  if (Number.isFinite(metaDuration) && metaDuration > maxDurationMinutes * 60) {
    return {
      errorCode: 'duration_exceeded',
      errorMessage: `Video exceeds the ${maxDurationMinutes}-minute maximum duration.`,
    };
  }
  const text = String(output || '');
  if (/does not pass filter.*(?:!is_live|live_status)|live event|is live|premiere|will begin/i.test(text)) {
    return { errorCode: 'live_unsupported', errorMessage: 'Live streams and upcoming premieres are not supported.' };
  }
  if (/does not pass filter.*duration/i.test(text)) {
    return {
      errorCode: 'duration_exceeded',
      errorMessage: `Video exceeds the ${maxDurationMinutes}-minute maximum duration.`,
    };
  }
  if (/does not pass filter.*vcodec/i.test(text)) {
    return { errorCode: 'unsupported_url', errorMessage: 'No playable video stream was found at that link.' };
  }
  if (/unsupported url|no suitable|unable to extract/i.test(text)) {
    return { errorCode: 'unsupported_url', errorMessage: 'No supported video was found at that link.' };
  }
  if (/sign in|login|private video|cookies|authentication|http error 401/i.test(text)) {
    return { errorCode: 'auth_required', errorMessage: 'Only public, unauthenticated videos can be fetched.' };
  }
  if (/http error 403/i.test(text)) {
    return { errorCode: 'access_denied', errorMessage: 'That site refused the server’s download request.' };
  }
  if (/file is larger than max-filesize|max-filesize/i.test(text)) {
    return { errorCode: 'file_too_large', errorMessage: 'Video exceeds the maximum web link file size.' };
  }
  return { errorCode: 'fetch_failed', errorMessage: 'Could not fetch video from that link.' };
}

async function directoryByteSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile()) {
      try {
        const st = await fsp.lstat(full);
        if (st.isFile() && !st.isSymbolicLink()) total += st.size;
      } catch {}
    }
  }
  return total;
}

/**
 * Builds the hardened single-pass `yt-dlp` CLI arguments for a web link fetch.
 */
function buildYtDlpArgs({ proxyUrl, maxItemBytes, maxDurationSeconds, metaFile, outTemplate, ffmpeg, url }) {
  const proto = "[protocol~='^(?:https?|http_dash_segments|m3u8(?:_native)?)$']";
  const formatArgs = ffmpeg
    ? [
        '--ffmpeg-location',
        path.dirname(ffmpeg),
        '--merge-output-format',
        'mp4',
        '--downloader-args',
        'ffmpeg:-protocol_whitelist file,http,https,tcp,tls,crypto',
        '--format',
        `bv*${proto}[vcodec^=avc1]+ba${proto}[acodec^=mp4a]/b${proto}[ext=mp4]/bv*${proto}+ba${proto}/b${proto}`,
      ]
    : ['--format', `b${proto}[ext=mp4]/b${proto}`];
  return [
    '--no-config',
    '--no-update',
    '--no-playlist',
    '--no-cookies',
    '--no-cookies-from-browser',
    '--no-exec',
    '--proxy',
    proxyUrl,
    '--downloader',
    'native',
    '--downloader',
    'm3u8:native',
    '--hls-prefer-native',
    '--retries',
    '2',
    '--fragment-retries',
    '2',
    '--socket-timeout',
    '15',
    '--break-on-reject',
    '--max-downloads',
    '1',
    '--max-filesize',
    String(maxItemBytes),
    '--match-filter',
    `!is_live & live_status !=? is_upcoming & vcodec !=? none & duration <=? ${maxDurationSeconds}`,
    '--print-to-file',
    'before_dl:%(.{id,title,extractor,extractor_key,duration,filesize,filesize_approx,is_live,live_status,_type})j',
    metaFile,
    '--write-subs',
    '--sub-format',
    'vtt',
    '--newline',
    ...formatArgs,
    '-o',
    outTemplate,
    '--',
    url,
  ];
}

function createWebIngest({
  source,
  store,
  persistence,
  directory,
  serverId,
  libraryId = 'saved',
  pipeline,
  registry,
  ytdlpManager,
  webFetchRuntime,
  logger,
  now = () => Date.now(),
}) {
  /** @type {Map<string, any>} */
  const inProgress = new Map();
  /** @type {Map<string, any>} */
  const recent = new Map();
  const queue = [];
  let runningCount = 0;
  let closed = false;

  const runtimeInfo = () =>
    webFetchRuntime
      ? {
          available: webFetchRuntime.available !== false,
          reason: webFetchRuntime.reason || '',
          ytDlpPath: webFetchRuntime.ytDlpPath || '',
          lookup: webFetchRuntime.lookup,
          allowPrivateInTest: webFetchRuntime.allowPrivateInTest === true,
          allowedPorts: webFetchRuntime.allowedPorts,
          runner: webFetchRuntime.runner,
        }
      : {
          available: true,
          reason: '',
          ytDlpPath: '',
          lookup: undefined,
          allowPrivateInTest: false,
          allowedPorts: undefined,
          runner: undefined,
        };

  const resolveYtDlp = () => {
    const rt = runtimeInfo();
    if (rt.ytDlpPath) return { ok: true, path: rt.ytDlpPath };
    if (ytdlpManager) return ytdlpManager.resolve();
    const onPath = findOnPath('yt-dlp') || '';
    return { ok: Boolean(onPath), path: onPath };
  };

  const resolveFfmpeg = () => pipeline?.av1?.ffmpeg || findOnPath('ffmpeg') || '';

  const isGuest = actor => !actor?.userId || Boolean(actor.guestRoomId || registry?.isGuest?.(actor.userId));

  function canFetch(tier, scope, actor) {
    if (!source.webLinks?.enabled || isGuest(actor)) return false;
    if (!Policy.tierAtLeast(tier, source.webLinks.allow)) return false;
    if (scope === 'room') return Boolean(source.room?.enabled);
    if (scope === 'saved') return Boolean(source.library?.enabled && Policy.tierAtLeast(tier, source.library.allow));
    return Boolean(source.room?.enabled || (source.library?.enabled && Policy.tierAtLeast(tier, source.library.allow)));
  }

  function availability(actor, tier, roomId) {
    const rt = runtimeInfo();
    const yt = resolveYtDlp();
    const enabled = Boolean(source.webLinks?.enabled);
    const hasProbe = Boolean(pipeline?.av1?.ffprobe);
    const available = enabled && rt.available && yt.ok && hasProbe;
    const canRoom = Boolean(roomId && canFetch(tier, 'room', actor));
    const canSaved = canFetch(tier, 'saved', actor);
    let unavailableReason = '';
    if (!enabled) unavailableReason = 'Web link fetching is disabled on this server.';
    else if (!rt.available) unavailableReason = rt.reason || 'Web link fetching is unavailable on this host.';
    else if (!yt.ok) unavailableReason = 'yt-dlp is not installed on this server.';
    else if (!hasProbe) unavailableReason = 'FFprobe is required to verify fetched videos.';
    else if (!canRoom && !canSaved) unavailableReason = 'Your account is not permitted to fetch web links here.';
    return {
      enabled,
      available,
      canFetch: available && (canRoom || canSaved),
      canFetchRoom: available && canRoom,
      canFetchSaved: available && canSaved,
      maxItemBytes: source.webLinks.maxItemBytes,
      maxDurationMinutes: source.webLinks.maxDurationMinutes,
      unavailableReason,
    };
  }

  function reservedBytes() {
    let total = 0;
    for (const job of inProgress.values()) total += job.reservedBytes || 0;
    return total;
  }

  function activeCountForUser(userId) {
    let count = 0;
    for (const job of store.inProgress.values()) if (job.userId === userId) count++;
    for (const job of inProgress.values()) if (job.userId === userId) count++;
    return count;
  }

  function sanitizeJob(job) {
    return {
      jobId: job.id,
      scope: job.scope,
      roomId: job.roomId || null,
      title: job.title,
      displayDomain: job.displayDomain,
      status: job.status,
      phase: job.phase,
      progress: Number.isInteger(job.progress) ? job.progress : null,
      bytesDownloaded: job.bytesDownloaded || 0,
      ...(job.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job.errorMessage ? { errorMessage: job.errorMessage } : {}),
      ...(job.itemId ? { itemId: job.itemId } : {}),
      ...(job.queueEntryId ? { queueEntryId: job.queueEntryId } : {}),
      createdAt: job.createdAt,
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    };
  }

  function pruneRecent() {
    const cutoff = now() - RECENT_TTL_MS;
    for (const [id, rec] of recent) {
      if ((rec.finishedAt || 0) < cutoff) recent.delete(id);
    }
    while (recent.size > MAX_RECENT) {
      const oldest = recent.keys().next().value;
      if (!oldest) break;
      recent.delete(oldest);
    }
  }

  function recordRecent(job) {
    pruneRecent();
    recent.set(job.id, { ...sanitizeJob(job), userId: job.userId });
  }

  function pump() {
    if (closed) return;
    while (runningCount < MAX_CONCURRENT && queue.length > 0) {
      const job = queue.shift();
      if (!job || job.canceled || inProgress.get(job.id) !== job) continue;
      runningCount++;
      void executeJob(job).finally(() => {
        runningCount--;
        pump();
      });
    }
  }

  async function runTool(ct, binPath, args, opts) {
    if (typeof ct.runner === 'function') return ct.runner(binPath, args, opts);
    return runContainedProcess(binPath, args, opts);
  }

  async function executeJob(job) {
    const rt = runtimeInfo();
    const yt = resolveYtDlp();
    const ffmpeg = resolveFfmpeg();
    const maxItemBytes = source.webLinks.maxItemBytes;
    const maxDurationMinutes = source.webLinks.maxDurationMinutes;
    const maxDurationSeconds = maxDurationMinutes * 60;
    const compiledBlockedRules = compileWebUrlRules(source.webLinks?.blockedUrls);
    const releaseJobLease = ytdlpManager?.acquireJob?.();
    let proxy = null;
    let diskTimer = null;
    let movedMedia = '';
    const movedSubs = [];
    let jobMeta = null;
    let metaRead = false;

    const failJob = (errorCode, errorMessage) => {
      job.status = 'failed';
      job.phase = 'Failed';
      job.errorCode = errorCode;
      job.errorMessage = errorMessage;
      job.finishedAt = now();
      if (!job.abortReason) job.abortReason = { errorCode, safeMessage: errorMessage };
    };

    try {
      if (job.canceled || closed) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      if (!rt.available) {
        throw Object.assign(new Error(rt.reason || 'Web link fetching unavailable'), {
          errorCode: 'fetch_unavailable',
          safeMessage: rt.reason || 'Web link fetching is unavailable on this host.',
        });
      }
      if (!yt.ok || !yt.path) {
        throw Object.assign(new Error('yt-dlp unavailable'), {
          errorCode: 'fetch_failed',
          safeMessage: 'yt-dlp is not available on this server.',
        });
      }

      proxy = await createJobProxy({
        maxBytes: Math.floor(maxItemBytes * 1.35) + 8 * 1024 * 1024,
        lookup: rt.lookup,
        allowPrivateInTest: rt.allowPrivateInTest,
        allowedPorts: rt.allowedPorts,
        isBlockedTarget: target => isProxyTargetBlocked(target, compiledBlockedRules),
        onLimitExceeded: () => {
          job.abortReason ||= {
            errorCode: 'file_too_large',
            safeMessage: 'Transfer exceeded the configured size limit.',
          };
          job.controller.abort();
        },
        onBlocked: reason => {
          if (reason === 'Blocked by server URL policy') {
            job.abortReason ||= {
              errorCode: 'url_blocked',
              safeMessage: 'Links from this address are blocked on this server.',
            };
          } else {
            job.abortReason ||= {
              errorCode: 'network_blocked',
              safeMessage: 'Destination address is not allowed by server network policy.',
            };
          }
          job.controller.abort();
        },
      });

      // 1. Single-pass hardened yt-dlp download into per-job staging directory
      job.status = 'fetching';
      job.phase = 'Fetching…';
      void job.publishQueue?.('fetching', { progress: null })?.catch(() => {});

      const stagingCeiling = Math.floor(maxItemBytes * 1.25) + 8 * 1024 * 1024;
      diskTimer = setInterval(async () => {
        if (job.canceled || closed) return;
        const staged = await directoryByteSize(job.stagingDir);
        const otherUsed = Math.max(0, store.usedBytes() - job.reservedBytes);
        if (staged > stagingCeiling) {
          job.abortReason ||= {
            errorCode: 'file_too_large',
            safeMessage: 'Video exceeds the maximum web link file size.',
          };
          job.controller.abort();
        } else if (otherUsed + staged > source.maxTotalBytes) {
          job.abortReason ||= { errorCode: 'quota_exceeded', safeMessage: 'Uploads storage quota is full.' };
          job.controller.abort();
        }
      }, 500);
      diskTimer.unref?.();

      const metaFile = path.join(job.stagingDir, `${job.id}.meta.json`);
      const tryLoadMeta = () => {
        if (metaRead) return jobMeta;
        try {
          const raw = fs.readFileSync(metaFile, 'utf8');
          const firstLine = raw.split(/\r?\n/).find(l => l.trim().startsWith('{'));
          if (!firstLine) return null;
          const parsed = JSON.parse(firstLine);
          metaRead = true;
          jobMeta = parsed;
          if (!job.customTitle && parsed?.title) {
            job.title = sanitizeJobTitle(parsed.title, job.title);
          }
          if (parsed?.extractor_key || parsed?.extractor) {
            job.extractor = sanitizeExtractor(parsed.extractor_key || parsed.extractor);
          }
          return parsed;
        } catch {
          return null;
        }
      };

      const outTemplate = path.join(job.stagingDir, `${job.id}.%(ext)s`);
      const downloadArgs = buildYtDlpArgs({
        proxyUrl: proxy.proxyUrl,
        maxItemBytes,
        maxDurationSeconds,
        metaFile,
        outTemplate,
        ffmpeg,
        url: job._runUrl,
      });

      const dl = await runTool(rt, yt.path, downloadArgs, {
        stagingDir: job.stagingDir,
        proxy,
        timeoutMs: JOB_TIMEOUT_MS,
        signal: job.controller.signal,
        onStdoutLine: line => {
          const parsed = parseProgressLine(line);
          if (!parsed || job.status !== 'fetching' || job.canceled) return;
          if (!metaRead) tryLoadMeta();
          if (parsed.percent !== null) job.progress = parsed.percent;
          if (parsed.bytes !== null) job.bytesDownloaded = parsed.bytes;
          void job.publishQueue?.('fetching', { progress: job.progress })?.catch(() => {});
        },
      });
      clearInterval(diskTimer);
      diskTimer = null;

      if (job.canceled || closed) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      tryLoadMeta();

      const stagedEntries = await fsp.readdir(job.stagingDir, { withFileTypes: true });
      const mediaEntry = stagedEntries.find(e => {
        if (!e.isFile() || e.isSymbolicLink()) return false;
        const entryExt = path.extname(e.name).toLowerCase();
        return Object.hasOwn(TYPES, entryExt) && path.basename(e.name, path.extname(e.name)) === job.id;
      });
      if (dl.code !== 0 && dl.code !== 101) {
        const mapped = classifyFetchError(job.abortReason || null, `${dl.stderr || ''}\n${dl.stdout || ''}`, proxy, {
          maxDurationMinutes,
          meta: jobMeta,
        });
        throw Object.assign(new Error(mapped.errorMessage), {
          errorCode: mapped.errorCode,
          safeMessage: mapped.errorMessage,
        });
      }
      if (!mediaEntry) {
        const mapped = classifyFetchError(job.abortReason || null, `${dl.stderr || ''}\n${dl.stdout || ''}`, proxy, {
          maxDurationMinutes,
          meta: jobMeta,
        });
        if (mapped.errorCode !== 'fetch_failed') {
          throw Object.assign(new Error(mapped.errorMessage), {
            errorCode: mapped.errorCode,
            safeMessage: mapped.errorMessage,
          });
        }
        throw Object.assign(new Error('No supported video file produced'), {
          errorCode: 'unsupported_url',
          safeMessage: 'The fetched link did not produce a supported video file.',
        });
      }

      const ext = path.extname(mediaEntry.name).toLowerCase();
      const stagedMedia = path.join(job.stagingDir, mediaEntry.name);
      const mediaStat = await fsp.lstat(stagedMedia);
      if (!mediaStat.isFile() || mediaStat.isSymbolicLink() || mediaStat.size <= 0) {
        throw Object.assign(new Error('Invalid output file'), {
          errorCode: 'probe_failed',
          safeMessage: 'Fetched file failed verification.',
        });
      }
      if (mediaStat.size > maxItemBytes) {
        throw Object.assign(new Error('File size limit exceeded'), {
          errorCode: 'file_too_large',
          safeMessage: 'Video exceeds the maximum web link file size.',
        });
      }

      // 3. Probe media & validate WebVTT sidecars
      job.status = 'probing';
      job.phase = 'Checking video…';
      job.progress = null;
      await job.publishQueue?.('probing')?.catch(() => {});

      let info;
      try {
        info = await probeUploadedVideo(pipeline, stagedMedia);
      } catch (probeErr) {
        throw Object.assign(new Error(probeErr?.message || 'Probe failed'), {
          errorCode: 'probe_failed',
          safeMessage: probeErr?.status === 422 ? probeErr.message : 'Fetched file is not a valid playable video.',
        });
      }
      if (job.canceled || closed) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      if (info.duration > maxDurationSeconds) {
        throw Object.assign(new Error('Duration limit exceeded'), {
          errorCode: 'duration_exceeded',
          safeMessage: `Video exceeds the ${source.webLinks.maxDurationMinutes}-minute maximum duration.`,
        });
      }

      const validatedSubs = [];
      let subsBytes = 0;
      const vttEntries = stagedEntries
        .filter(e => e.isFile() && !e.isSymbolicLink() && e.name.toLowerCase().endsWith('.vtt'))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, MAX_SUBTITLE_FILES);
      for (let idx = 0; idx < vttEntries.length; idx++) {
        const subSrc = path.join(job.stagingDir, vttEntries[idx].name);
        const subStat = await fsp.lstat(subSrc);
        if (!subStat.isFile() || subStat.isSymbolicLink() || subStat.size <= 0 || subStat.size > MAX_SUBTITLE_BYTES)
          continue;
        const headBuf = Buffer.alloc(16);
        const fh = await fsp.open(subSrc, 'r');
        try {
          await fh.read(headBuf, 0, 16, 0);
        } finally {
          await fh.close();
        }
        const headText = headBuf.toString('utf8').replace(/^\uFEFF/, '');
        if (!headText.startsWith('WEBVTT')) continue;
        const prefix = job.id + '.';
        const stem = vttEntries[idx].name.slice(0, -4);
        const rawTag = stem.startsWith(prefix) ? stem.slice(prefix.length) : stem;
        const lang =
          rawTag
            .split('.')[0]
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '')
            .slice(0, 12) || 'und';
        const subId = `s${idx}_${lang}`;
        const subFile = `${job.id}.${lang}_${idx}.vtt`;
        if (!SAFE_SUBTITLE_FILE.test(subFile)) continue;
        validatedSubs.push({
          id: subId,
          file: subFile,
          srcPath: subSrc,
          language: lang,
          title: lang.toUpperCase(),
          sizeBytes: subStat.size,
        });
        subsBytes += subStat.size;
      }

      const otherUsed = Math.max(0, store.usedBytes() - job.reservedBytes);
      if (otherUsed + mediaStat.size + subsBytes > source.maxTotalBytes) {
        throw Object.assign(new Error('Storage quota full'), {
          errorCode: 'quota_exceeded',
          safeMessage: 'Uploads storage quota is full.',
        });
      }

      // 4. Recheck authorization & room scope after probing
      const authorized = !job.verifyAuth || (await job.verifyAuth());
      if (job.canceled || closed) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      if (!authorized) {
        throw Object.assign(new Error('Upload authorization changed'), {
          errorCode: 'cancelled',
          safeMessage: 'Upload access changed while verifying this link.',
        });
      }

      // 5. Commit files and database record
      await fsp.mkdir(directory, { recursive: true });
      const finalMedia = path.join(directory, job.id + ext);
      await renameWithRetry(stagedMedia, finalMedia);
      movedMedia = finalMedia;
      const persistedSubs = [];
      for (const sub of validatedSubs) {
        const destSub = path.join(directory, sub.file);
        await renameWithRetry(sub.srcPath, destSub);
        movedSubs.push(destSub);
        persistedSubs.push({
          id: sub.id,
          file: sub.file,
          language: sub.language,
          title: sub.title,
          sizeBytes: sub.sizeBytes,
        });
      }

      const audio = info.streams.find(stream => stream.codec_type === 'audio');
      const timestamp = now();
      const targetRoomId = job.scope === 'saved' ? libraryId : job.roomId;
      const entry = {
        id: job.id,
        roomId: targetRoomId,
        serverId,
        mediaId: job.id,
        title: job.title,
        fileName: `${job.id}${ext}`,
        ext,
        sizeBytes: mediaStat.size,
        uploadedAt: timestamp,
        expiresAt: job.scope === 'saved' ? Infinity : store.expiryFor(targetRoomId, timestamp),
        duration: info.duration,
        width: Number(info.video.width) || undefined,
        height: Number(info.video.height) || undefined,
        videoCodec: info.video.codec_name || undefined,
        audioCodec: audio?.codec_name || undefined,
        uploadedBy: job.userId,
        uploadedByName: job.userName,
        originType: 'web',
        extractor: job.extractor || 'web',
        displayDomain: job.displayDomain,
        ...(persistedSubs.length ? { subtitles: persistedSubs } : {}),
        mediaFacts: {
          container: info.container || ext.slice(1),
          bitrate: info.bitrate || undefined,
          width: Number(info.video.width) || undefined,
          height: Number(info.video.height) || undefined,
          videoCodec: info.video.codec_name || undefined,
          audioCodec: audio?.codec_name || undefined,
        },
      };

      const stillOk = !job.verifyAuth || (await job.verifyAuth());
      if (job.canceled || closed || !stillOk) {
        throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      }

      store.entries.set(entry.id, entry);
      persistence.publish(entry);
      movedMedia = '';
      movedSubs.length = 0;

      inProgress.delete(job.id);
      job.status = 'ready';
      job.phase = 'Ready';
      job.itemId = entry.id;
      job.finishedAt = now();
      recordRecent(job);

      logger?.info?.(
        'Uploads',
        `Verified web upload ${entry.id} (${entry.displayDomain}, ${entry.sizeBytes} bytes, ${entry.duration.toFixed(1)}s)`,
      );

      const item = store.publicItem(entry);
      await job
        .publishQueue?.('ready', { item: { ...item, serverId: job.queueServerId || serverId } })
        ?.catch(() => {});
    } catch (error) {
      if (movedMedia) {
        store.entries.delete(job.id);
        await fsp.rm(movedMedia, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      }
      for (const subPath of movedSubs) {
        await fsp.rm(subPath, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      }
      const mapped = classifyFetchError(job.abortReason || error, '', proxy, {
        maxDurationMinutes,
        meta: jobMeta,
      });
      failJob(mapped.errorCode, mapped.errorMessage);
      inProgress.delete(job.id);
      recordRecent(job);
      logger?.warn?.('Uploads', `Web upload ${job.id} failed (${mapped.errorCode})`);
      await job.publishQueue?.('failed')?.catch(() => {});
    } finally {
      if (diskTimer) clearInterval(diskTimer);
      if (proxy) await proxy.close().catch(() => {});
      releaseJobLease?.();
      job._runUrl = '';
      await fsp.rm(job.stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function startJob({ actor, tier, url, scope, roomId, title, verifyAuth }) {
    if (closed) throw failure('Server is shutting down.', 503);
    const chosenScope = scope === 'room' ? 'room' : 'saved';
    const rt = runtimeInfo();
    if (!rt.available) throw failure(rt.reason || 'Web link fetching is unavailable on this host.', 503);
    if (!source.webLinks?.enabled) throw failure('Web link fetching is disabled on this server.', 404);
    if (!canFetch(tier, chosenScope, actor)) {
      throw failure('You do not have permission to fetch web links into this destination.', 403);
    }
    if (chosenScope === 'room' && !roomId) throw failure('Select a room for temporary web links.', 400);
    const classified = classifyUploadUrl(url);
    if (classified.kind !== 'web' || !classified.valid) {
      throw failure(classified.error || 'Paste a valid public video link.', 400);
    }
    const policy = checkWebUrlPolicy(classified.url, {
      allowedUrls: source.webLinks.allowedUrls,
      blockedUrls: source.webLinks.blockedUrls,
    });
    if (!policy.allowed) {
      throw failure(policy.error, 403);
    }
    const yt = resolveYtDlp();
    if (!yt.ok || !yt.path) throw failure('yt-dlp is not available on this server.', 503);
    if (!pipeline?.av1?.ffprobe) throw failure('FFprobe is required to verify fetched videos.', 503);
    if (activeCountForUser(actor.userId) >= MAX_ACTIVE_PER_USER) {
      throw failure('Finish or cancel one of your uploads before starting another.', 429);
    }
    if (inProgress.size >= MAX_CONCURRENT + MAX_BACKLOG) {
      throw failure('Too many web fetches are already queued. Try again shortly.', 429);
    }
    const reserve = source.webLinks.maxItemBytes;
    if (store.usedBytes() + reserve > source.maxTotalBytes) {
      throw failure('Uploads storage quota is full.', 507);
    }

    const id = randomBytes(12).toString('hex');
    const stagingDir = path.join(directory, '_staging', id);
    await fsp.mkdir(stagingDir, { recursive: true, mode: 0o700 });

    const customTitle = typeof title === 'string' && title.trim() ? sanitizeJobTitle(title, '') : '';
    const job = {
      id,
      userId: actor.userId,
      userName: actor.name,
      scope: chosenScope,
      roomId: chosenScope === 'room' ? roomId : null,
      displayDomain: classified.displayDomain,
      title: customTitle || `Video from ${classified.displayDomain}`,
      customTitle: Boolean(customTitle),
      stagingDir,
      reservedBytes: reserve,
      status: 'fetching',
      phase: 'Queued',
      progress: null,
      bytesDownloaded: 0,
      canceled: false,
      controller: new AbortController(),
      verifyAuth,
      createdAt: now(),
      _runUrl: classified.url,
    };

    inProgress.set(id, job);
    queue.push(job);
    pump();

    return {
      uploadId: id,
      jobId: id,
      title: job.title,
      displayDomain: job.displayDomain,
      scope: job.scope,
      status: job.status,
      initialUploadState: 'fetching',
    };
  }

  async function cancelOrDismiss(jobId, actor, isRoomHost) {
    const active = inProgress.get(jobId);
    if (active) {
      const allowed = active.userId === actor.userId || (active.roomId && isRoomHost?.(active.roomId, actor));
      if (!allowed) throw failure('Only the uploader or room host can cancel this fetch.', 403);
      active.canceled = true;
      active.abortReason = { errorCode: 'cancelled', safeMessage: 'Fetch cancelled.' };
      active.controller.abort();
      if (active.status === 'fetching' && queue.includes(active)) {
        const idx = queue.indexOf(active);
        if (idx >= 0) queue.splice(idx, 1);
        inProgress.delete(jobId);
        active.status = 'failed';
        active.phase = 'Cancelled';
        active.errorCode = 'cancelled';
        active.errorMessage = 'Fetch cancelled.';
        active.finishedAt = now();
        recordRecent(active);
        await active.publishQueue?.('failed')?.catch(() => {});
        await fsp.rm(active.stagingDir, { recursive: true, force: true }).catch(() => {});
      }
      return { canceled: true, job: sanitizeJob(active) };
    }
    const rec = recent.get(jobId);
    if (rec && rec.userId === actor.userId) {
      recent.delete(jobId);
      return { dismissed: true };
    }
    throw failure('Web upload job not found.', 404);
  }

  function onRoomClosed(roomId) {
    for (const job of [...inProgress.values()]) {
      if (job.scope === 'room' && job.roomId === roomId) {
        job.canceled = true;
        job.abortReason = { errorCode: 'cancelled', safeMessage: 'The room closed.' };
        job.controller.abort();
        if (queue.includes(job)) {
          const idx = queue.indexOf(job);
          if (idx >= 0) queue.splice(idx, 1);
          inProgress.delete(job.id);
          void job.publishQueue?.('failed')?.catch(() => {});
          void fsp.rm(job.stagingDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  function jobsForUser(userId) {
    pruneRecent();
    const list = [];
    for (const job of inProgress.values()) {
      if (job.userId === userId) list.push(sanitizeJob(job));
    }
    for (const rec of recent.values()) {
      if (rec.userId === userId && !inProgress.has(rec.jobId)) {
        const { userId: _u, ...clean } = rec;
        list.push(clean);
      }
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    return list;
  }

  async function close() {
    closed = true;
    for (const job of [...inProgress.values()]) {
      job.canceled = true;
      job.controller.abort();
    }
  }

  return {
    inProgress,
    canFetch,
    availability,
    reservedBytes,
    activeCountForUser,
    startJob,
    cancelOrDismiss,
    onRoomClosed,
    jobsForUser,
    close,
  };
}

module.exports = {
  createWebIngest,
  buildYtDlpArgs,
  parseProgressLine,
  classifyFetchError,
  sanitizeJobTitle,
};
