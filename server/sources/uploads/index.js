'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { TIERS } = require('../../room-policy');
const { findOnPath } = require('../../media-tools');
const { LIBRARY, managedUploads } = require('./provider');
const { validateWebUrlRules } = require('./web-policy');

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

function validate(settings, { id, base, dataDirectory }) {
  const error = message => Object.assign(new Error(`sources ${id}: ${message}`), { status: 400, expose: true });
  function mapping(value, keys, label) {
    if (value === undefined) return {};
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))
    )
      throw error(`invalid ${label} settings`);
    return value;
  }
  function choice(value, fallback, options, label) {
    if (value === undefined) return fallback;
    if (!options.includes(value)) throw error(`${label} must be one of ${options.join(', ')}`);
    return value;
  }
  mapping(settings, ['directory', 'max_total_gb', 'files', 'room', 'library', 'web_links'], 'Uploads source');
  const files = mapping(settings.files, ['enabled', 'allow', 'max_file_mb'], 'files');
  const library = mapping(settings.library, ['enabled', 'allow', 'delete_policy'], 'library');
  const room = mapping(settings.room, ['enabled', 'expire_hours'], 'room');
  const webLinks = mapping(
    settings.web_links,
    ['enabled', 'allow', 'max_item_mb', 'max_duration_minutes', 'allowed_urls', 'blocked_urls'],
    'web_links',
  );
  const expireHours = room.expire_hours === undefined ? 24 : room.expire_hours;
  if (!Number.isInteger(expireHours) || expireHours < 1 || expireHours > 720)
    throw error('room.expire_hours must be a whole number from 1 to 720');
  const configuredPath = settings.directory === undefined ? '' : settings.directory;
  if (typeof configuredPath !== 'string' || /[\u0000-\u001f\u007f]/.test(configuredPath))
    throw error('directory must be a quoted path');
  const maxFileMb = files.max_file_mb === undefined ? 4096 : files.max_file_mb;
  const maxItemMb = webLinks.max_item_mb === undefined ? 1024 : webLinks.max_item_mb;
  const maxDurationMinutes = webLinks.max_duration_minutes === undefined ? 60 : webLinks.max_duration_minutes;
  const maxTotalGb = settings.max_total_gb === undefined ? 20 : settings.max_total_gb;
  if (!Number.isInteger(maxFileMb) || maxFileMb < 1 || maxFileMb > 65536)
    throw error('files.max_file_mb must be a whole number from 1 to 65536');
  if (!Number.isInteger(maxItemMb) || maxItemMb < 1 || maxItemMb > 65536)
    throw error('web_links.max_item_mb must be a whole number from 1 to 65536');
  if (!Number.isInteger(maxDurationMinutes) || maxDurationMinutes < 1 || maxDurationMinutes > 1440)
    throw error('web_links.max_duration_minutes must be a whole number from 1 to 1440');
  const filesEnabled = choice(files.enabled, true, [true, false], 'files.enabled');
  const webLinksEnabled = choice(webLinks.enabled, false, [true, false], 'web_links.enabled');
  if (!Number.isFinite(maxTotalGb) || maxTotalGb <= 0 || maxTotalGb > 10000 || maxTotalGb * GIB < maxFileMb * MIB)
    throw error('max_total_gb must cover the file limit and be at most 10000 GiB');
  if (webLinksEnabled && maxTotalGb * GIB < maxItemMb * MIB)
    throw error('max_total_gb must cover web_links.max_item_mb');
  let allowedUrls;
  let blockedUrls;
  try {
    allowedUrls = validateWebUrlRules(webLinks.allowed_urls, 'web_links.allowed_urls');
    blockedUrls = validateWebUrlRules(webLinks.blocked_urls, 'web_links.blocked_urls');
  } catch (err) {
    throw error(err.message);
  }
  return {
    // Pictures made from uploads live with the folder libraries' in the data folder.
    artDirectory: path.join(dataDirectory, 'local-art'),
    directorySetting: configuredPath.trim(),
    directory: configuredPath.trim() ? path.resolve(base, configuredPath.trim()) : path.join(dataDirectory, 'uploads'),
    maxTotalBytes: Math.floor(maxTotalGb * GIB),
    files: {
      enabled: filesEnabled,
      allow: choice(files.allow, 'admins', TIERS, 'files.allow'),
      maxFileBytes: maxFileMb * MIB,
    },
    room: { enabled: choice(room.enabled, true, [true, false], 'room.enabled'), expireHours },
    library: {
      enabled: choice(library.enabled, true, [true, false], 'library.enabled'),
      allow: choice(library.allow, 'admins', TIERS, 'library.allow'),
      deletePolicy: choice(
        library.delete_policy,
        'uploader_or_admin',
        ['uploader_or_admin', 'admins_only'],
        'library.delete_policy',
      ),
    },
    webLinks: {
      enabled: webLinksEnabled,
      allow: choice(webLinks.allow, 'admins', TIERS, 'web_links.allow'),
      maxItemBytes: maxItemMb * MIB,
      maxDurationMinutes,
      allowedUrls,
      blockedUrls,
    },
  };
}

function validateAll(entries) {
  if (entries.length > 1) throw new Error('Only one Uploads source may be configured');
}

function checkLibraryDirectories(entry, directories, { platform }) {
  const absolute = file => (platform === 'win32' ? file.toLowerCase() : file);
  const within = (parent, candidate) => {
    const relative = path.relative(absolute(parent), absolute(candidate));
    return (
      relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
    );
  };
  if (directories.some(directory => within(directory, entry.directory) || within(entry.directory, directory)))
    throw new Error('Managed Uploads storage must be separate from folder libraries');
}

function create(entry, services) {
  return managedUploads(entry, services);
}

async function libraries(entry) {
  return entry.library.enabled ? [{ id: LIBRARY, name: entry.name || 'Uploads', type: 'movies' }] : [];
}

async function check(entry, { ffprobe, ytdlpManager, connectionOnly } = {}) {
  const checks = [];
  let directory = entry.directory;
  try {
    // A new managed directory is created on intake. Check its first existing parent without writing.
    for (;;) {
      const stat = await fs.stat(directory).catch(err => {
        if (err.code !== 'ENOENT') throw err;
      });
      if (stat) {
        if (!stat.isDirectory()) throw new Error('Storage path is not a directory');
        break;
      }
      const parent = path.dirname(directory);
      if (parent === directory) throw new Error('Storage parent is unavailable');
      directory = parent;
    }
    await fs.access(directory, constants.R_OK | constants.W_OK);
    checks.push({
      category: 'Sources',
      name: 'Uploads storage',
      status: 'pass',
      message: 'Managed storage is accessible',
    });
  } catch {
    checks.push({
      category: 'Sources',
      name: 'Uploads storage',
      status: 'fail',
      message: 'Managed storage is not accessible',
    });
  }
  const anyScope = entry.library.enabled || entry.room.enabled;
  const anyIntake = entry.files.enabled || entry.webLinks.enabled;
  if (!anyScope || !anyIntake) {
    checks.push({
      category: 'Sources',
      name: 'Uploads intake',
      status: 'warn',
      message: !anyScope
        ? 'Both room and library upload scopes are disabled; no new uploads are accepted.'
        : 'Both file uploads and web links are disabled; no new uploads are accepted.',
    });
  }
  if (!connectionOnly && anyIntake && anyScope) {
    checks.push({
      category: 'Sources',
      name: 'Uploads FFprobe',
      status: ffprobe ? 'pass' : 'fail',
      message: ffprobe ? 'FFprobe is available' : 'Set tools.ffprobe or install FFprobe on PATH',
    });
  }
  if (!connectionOnly && entry.webLinks.enabled && anyScope) {
    const ytInfo = ytdlpManager
      ? await ytdlpManager.status()
      : { ok: Boolean(findOnPath('yt-dlp')), source: 'path', path: findOnPath('yt-dlp') || '', version: '' };
    checks.push({
      category: 'Sources',
      name: 'Uploads web link yt-dlp',
      status: ytInfo.ok ? 'pass' : 'fail',
      message: ytInfo.ok
        ? `yt-dlp ${ytInfo.version || 'ready'} (${ytInfo.source})`
        : ytInfo.error || 'yt-dlp is required when Uploads web_links is enabled',
      ...(!ytInfo.ok ? { remediation: 'Install managed yt-dlp in Server Settings or set tools.yt_dlp.' } : {}),
    });
  }
  return checks;
}

const setup = {
  steps: {
    configure(flow, settings, { base }) {
      validate(settings, { base, id: 'uploads', dataDirectory: path.join(base, 'data') });
      flow.draft = { settings, name: 'Uploads' };
    },
  },
  entry(draft) {
    return draft.settings;
  },
  update(settings, { base, current }) {
    validate(settings, { base, id: current.id, dataDirectory: path.join(base, 'data') });
    return raw => ({
      ...raw,
      ...settings,
      ...(settings.files ? { files: { ...raw.files, ...settings.files } } : {}),
      ...(settings.room ? { room: { ...raw.room, ...settings.room } } : {}),
      ...(settings.library ? { library: { ...raw.library, ...settings.library } } : {}),
      ...(settings.web_links ? { web_links: { ...raw.web_links, ...settings.web_links } } : {}),
    });
  },
  summary: entry => ({
    address: entry.directory,
    offered: null,
    settings: {
      directory: entry.directorySetting,
      max_total_gb: entry.maxTotalBytes / GIB,
      files: { enabled: entry.files.enabled, allow: entry.files.allow, max_file_mb: entry.files.maxFileBytes / MIB },
      room: { enabled: entry.room.enabled, expire_hours: entry.room.expireHours },
      library: {
        enabled: entry.library.enabled,
        allow: entry.library.allow,
        delete_policy: entry.library.deletePolicy,
      },
      web_links: {
        enabled: entry.webLinks.enabled,
        allow: entry.webLinks.allow,
        max_item_mb: entry.webLinks.maxItemBytes / MIB,
        max_duration_minutes: entry.webLinks.maxDurationMinutes,
        allowed_urls: entry.webLinks.allowedUrls,
        blocked_urls: entry.webLinks.blockedUrls,
      },
    },
  }),
};

module.exports = {
  savedDirectory: entry => path.join(entry.directory, 'source-' + entry.id),
  storageDirectories: entry => [{ directory: entry.directory, label: 'Managed Uploads', roomUploads: true }],
  validate,
  validateAll,
  checkLibraryDirectories,
  create,
  check,
  libraries,
  setup,
};
