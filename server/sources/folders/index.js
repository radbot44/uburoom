'use strict';
// Folders of videos on this machine as a media source. See server/sources/index.js for the contract.
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const cp = require('node:child_process');
const execFile = promisify(cp.execFile);
const { localProvider } = require('./provider');
const Policy = require('../../room-policy');

const LIBRARY_KEYS = ['id', 'name', 'paths', 'parse_names', 'type', 'upload'];
const UPLOAD_KEYS = ['enabled', 'allow', 'max_file_mb', 'max_folder_gb', 'delete_policy'];
const DELETE_POLICIES = Object.freeze(['uploader_or_admin', 'admins_only']);
const UPLOAD_DEFAULTS = Object.freeze({
  enabled: true,
  allow: 'trusted',
  maxFileMb: 2048,
  maxFolderGb: 50,
  deletePolicy: 'uploader_or_admin',
});

/**
 * Normalizes a folders library's optional `upload` setting (`boolean` shorthand or object).
 * Returns `undefined` when omitted or `false`.
 * @param {unknown} raw
 * @param {string} where
 * @param {string} libraryType
 */
function normalizeUpload(raw, where, libraryType) {
  if (raw === undefined || raw === false) return undefined;
  let obj;
  if (raw === true) {
    obj = { enabled: true };
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) {
      if (!UPLOAD_KEYS.includes(key))
        throw new Error(where + 'unknown upload setting "' + key + '"; check config.example.yaml');
    }
    obj = raw;
  } else {
    throw new Error(where + 'upload must be true, false, or a mapping; check config.example.yaml');
  }
  const enabled = obj.enabled === undefined ? true : obj.enabled;
  if (typeof enabled !== 'boolean') throw new Error(where + 'upload.enabled must be true or false');
  const allow = obj.allow === undefined ? UPLOAD_DEFAULTS.allow : obj.allow;
  if (typeof allow !== 'string' || !Policy.TIERS.includes(allow)) {
    throw new Error(where + 'upload.allow must be one of ' + Policy.TIERS.join(', '));
  }
  const maxFileMb = obj.max_file_mb === undefined ? UPLOAD_DEFAULTS.maxFileMb : obj.max_file_mb;
  if (!Number.isSafeInteger(maxFileMb) || maxFileMb < 1 || maxFileMb > 65536) {
    throw new Error(where + 'upload.max_file_mb must be a whole number from 1 to 65536');
  }
  const maxFolderGb = obj.max_folder_gb === undefined ? UPLOAD_DEFAULTS.maxFolderGb : obj.max_folder_gb;
  if (typeof maxFolderGb !== 'number' || !Number.isFinite(maxFolderGb) || maxFolderGb < 0.1 || maxFolderGb > 10000) {
    throw new Error(where + 'upload.max_folder_gb must be a number from 0.1 to 10000');
  }
  if (maxFolderGb * 1024 < maxFileMb) {
    throw new Error(where + 'upload.max_folder_gb must be at least upload.max_file_mb');
  }
  const deletePolicy = obj.delete_policy === undefined ? UPLOAD_DEFAULTS.deletePolicy : obj.delete_policy;
  if (typeof deletePolicy !== 'string' || !DELETE_POLICIES.includes(deletePolicy)) {
    throw new Error(where + 'upload.delete_policy must be one of ' + DELETE_POLICIES.join(', '));
  }
  if (enabled && libraryType === 'shows') {
    throw new Error(where + 'shows libraries do not support uploads');
  }
  return {
    enabled,
    allow,
    maxFileMb,
    maxFolderGb,
    maxFileBytes: maxFileMb * 1024 * 1024,
    maxFolderBytes: Math.round(maxFolderGb * 1024 * 1024 * 1024),
    deletePolicy,
  };
}

/**
 * One `type: 'folders'` entry: `libraries`, each as `local_media.libraries` took them. Each library keeps
 * its id for as long as its queue entries and resume positions should survive, wherever its folder moves.
 * Returns `{libraries: [{id, name, paths, parseNames, type}], artDirectory}`.
 */
function validate(raw, { id, base, platform, dataDirectory }) {
  const where = 'sources ' + id + ': ';
  for (const key of Object.keys(raw))
    if (key !== 'libraries') throw new Error(where + 'unknown folders setting; check config.example.yaml');
  const libraries = raw.libraries;
  if (
    !Array.isArray(libraries) ||
    !libraries.length ||
    libraries.length > 32 ||
    libraries.some(
      library =>
        !library ||
        typeof library !== 'object' ||
        Array.isArray(library) ||
        Object.keys(library).some(key => !LIBRARY_KEYS.includes(key)) ||
        typeof library.id !== 'string' ||
        !/^[a-z][a-z0-9-]{0,31}$/.test(library.id) ||
        typeof library.name !== 'string' ||
        !library.name.trim() ||
        library.name.length > 100 ||
        /[\u0000-\u001f\u007f]/.test(library.name) ||
        !Array.isArray(library.paths) ||
        !library.paths.length ||
        library.paths.length > 16 ||
        library.paths.some(folder => typeof folder !== 'string' || !folder) ||
        (library.parse_names !== undefined && typeof library.parse_names !== 'boolean') ||
        (library.type !== undefined && !['movies', 'shows'].includes(library.type)),
    )
  )
    throw new Error(
      where +
        'libraries requires 1-32 entries with a quoted id (lowercase letters, digits and hyphens, starting with a letter), name and paths (a list of 1-16 folders), and optionally type (movies or shows) and parse_names (true or false)',
    );
  return {
    // Pictures made for local videos live in the data folder, never beside the media.
    artDirectory: path.join(dataDirectory, 'local-art'),
    libraries: libraries.map(library => {
      const type = library.type || 'movies';
      const upload = normalizeUpload(library.upload, where + 'library ' + library.id + ': ', type);
      return {
        id: library.id,
        name: library.name.trim(),
        paths: library.paths.map(folder => path.resolve(base, folder)),
        parseNames: library.parse_names ?? true,
        type,
        ...(upload ? { upload } : {}),
      };
    }),
    platform,
  };
}

/**
 * Library ids name pictures in the one picture folder, so they are unique across every folders source;
 * and a folder belongs to one library only. Windows paths ignore case.
 */
function validateAll(entries) {
  const libraries = entries.flatMap(entry => entry.libraries);
  if (new Set(libraries.map(library => library.id)).size !== libraries.length)
    throw new Error('Folders sources must not repeat a library id');
  const folders = entries.flatMap(entry =>
    entry.libraries.flatMap(library =>
      library.paths.map(folder => (entry.platform === 'win32' ? folder.toLowerCase() : folder)),
    ),
  );
  if (new Set(folders).size !== folders.length) throw new Error('Folders sources must not repeat a folder');
  for (const entry of entries) delete entry.platform;
}

function create(entry, { pipeline, logger, registry, isPlaying, uploadsNow }) {
  return localProvider({ source: entry, pipeline, logger, registry, isPlaying, now: uploadsNow });
}

/** Each folder is readable, FFprobe/FFmpeg are present, and pictures can be made. */
async function check(entry, { ffmpeg, ffprobe, connectionOnly = false } = {}) {
  const checks = [];
  for (const library of entry.libraries) {
    for (const folder of library.paths) {
      let status = 'pass',
        message = `"${library.name}" (${library.id}) reads ${folder}`,
        remediation;
      try {
        if (!fs.statSync(folder).isDirectory()) throw new Error('not a folder');
        fs.accessSync(folder, fs.constants.R_OK);
      } catch {
        status = 'fail';
        message = `"${library.name}" (${library.id}) cannot read ${folder}`;
        remediation = 'Point each library path at a folder the uburoom account can read.';
      }
      checks.push({ category: 'Sources', name: 'Library folder', status, message, remediation });
    }
    if (library.upload?.enabled && library.paths[0]) {
      const target = library.paths[0];
      let status = 'pass',
        message = `"${library.name}" (${library.id}) writes uploads to ${target}`,
        remediation;
      try {
        if (!fs.statSync(target).isDirectory()) throw new Error('not a folder');
        fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
      } catch {
        status = 'fail';
        message = `"${library.name}" (${library.id}) cannot write uploads to ${target}`;
        remediation = 'Grant write permission on the first folder path (or mount it read-write) to allow uploads.';
      }
      checks.push({ category: 'Sources', name: 'Library upload folder', status, message, remediation });
    }
  }
  if (connectionOnly) return checks;
  checks.push({
    category: 'Sources',
    name: 'Folder media tools',
    status: !ffprobe ? 'fail' : ffmpeg ? 'pass' : 'warn',
    message: !ffprobe
      ? 'Local media cannot be read without FFprobe.'
      : ffmpeg
        ? 'FFprobe reads local files and FFmpeg converts those a browser cannot play.'
        : 'Without FFmpeg, only files a browser plays as they are can be watched.',
    remediation:
      !ffprobe || !ffmpeg ? 'Install FFmpeg (with FFprobe) on PATH or set tools.ffmpeg and tools.ffprobe.' : undefined,
  });
  // Pictures for local videos: the filters their frames need (zscale and tonemap only for HDR), and the folder.
  if (ffmpeg) {
    let missing;
    try {
      const { stdout: filters } = await execFile(ffmpeg, ['-hide_banner', '-filters'], {
        timeout: 4000,
        encoding: 'utf8',
        windowsHide: true,
      });
      missing = ['thumbnail', 'boxblur', 'overlay', 'zscale', 'tonemap'].filter(
        name => !new RegExp('^\\s*\\S+\\s+' + name + '\\s', 'm').test(filters),
      );
    } catch {
      missing = undefined;
    }
    const hdrOnly = !!missing?.length && missing.every(name => ['zscale', 'tonemap'].includes(name));
    checks.push({
      category: 'Sources',
      name: 'Pictures',
      status: missing?.length === 0 ? 'pass' : 'warn',
      message: !missing
        ? 'Could not list FFmpeg filters; local videos may get no pictures.'
        : missing.length
          ? `FFmpeg lacks ${missing.join(', ')}: ${hdrOnly ? 'HDR videos' : 'local videos'} get no picture of their own.`
          : 'FFmpeg can make pictures for local videos, HDR included.',
      remediation: missing?.length
        ? 'Use an FFmpeg build with zimg (for zscale), such as the gyan.dev or BtbN full builds.'
        : undefined,
    });
  }
  let bytes = 0,
    files = 0;
  try {
    for (const name of fs.readdirSync(entry.artDirectory)) {
      const stat = fs.statSync(path.join(entry.artDirectory, name));
      if (stat.isFile()) {
        bytes += stat.size;
        files++;
      }
    }
  } catch {
    /* Not made yet: pictures are saved there once local videos are browsed. */
  }
  checks.push({
    category: 'Sources',
    name: 'Picture folder',
    status: 'pass',
    message: `${files} pictures, ${(bytes / 1024 / 1024).toFixed(1)} MB of 256 MB in ${entry.artDirectory}`,
  });
  return checks;
}

/** The source's libraries, for Server settings: a folders source defines them itself, so all are offered. */
async function libraries(entry) {
  return entry.libraries.map(library => ({ id: library.id, name: library.name, type: library.type }));
}

module.exports = {
  validate,
  validateAll,
  create,
  check,
  libraries,
  setup: require('./setup'),
  UPLOAD_DEFAULTS,
  DELETE_POLICIES,
  normalizeUpload,
};
