'use strict';
// @ts-check
// Adding a folders source in Server settings: a browser of the directories on this machine (in
// Docker, the container's mounted paths), then a name and Movies or Shows. Operator only, through
// server/source-settings.js; it lists directory names and nothing inside files.
const fs = require('node:fs/promises');
const path = require('node:path');

const { constants: fsConstants } = require('node:fs');
const Policy = require('../../room-policy');

const MAX_FOLDERS = 500,
  MAX_LIBRARIES = 32,
  MAX_PATHS = 16;
const DELETE_POLICIES = ['uploader_or_admin', 'admins_only'];
const UPLOAD_DEFAULTS = { allow: 'trusted', maxFileMb: 2048, maxFolderGb: 50, deletePolicy: 'uploader_or_admin' };
const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.m4v', '.webm', '.mov', '.avi', '.ts', '.m2ts', '.mpg', '.mpeg', '.wmv']);
const fail = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });

function parseUploadEdit(raw, name, type) {
  if (raw === undefined) return { mode: 'keep' };
  if (raw === false || raw === null) return { mode: 'disable' };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw fail('Invalid upload settings for ' + name);
  if (!raw.enabled) return { mode: 'disable' };
  if (type === 'shows') throw fail('Shows libraries do not support uploads (' + name + ')');
  const allow = raw.allow ?? UPLOAD_DEFAULTS.allow;
  if (typeof allow !== 'string' || !Policy.TIERS.includes(allow)) throw fail('Choose who can upload to ' + name);
  const maxFileMb = Number(raw.maxFileMb ?? raw.max_file_mb ?? UPLOAD_DEFAULTS.maxFileMb);
  if (!Number.isSafeInteger(maxFileMb) || maxFileMb < 1 || maxFileMb > 65536)
    throw fail('Max file size for ' + name + ' must be a whole number from 1 to 65536 MB');
  const maxFolderGb = Number(raw.maxFolderGb ?? raw.max_folder_gb ?? UPLOAD_DEFAULTS.maxFolderGb);
  if (!Number.isFinite(maxFolderGb) || maxFolderGb < 0.1 || maxFolderGb > 10000)
    throw fail('Folder limit for ' + name + ' must be from 0.1 to 10000 GB');
  if (maxFolderGb * 1024 < maxFileMb) throw fail('Folder limit for ' + name + ' must be at least its max file size');
  const deletePolicy = raw.deletePolicy ?? raw.delete_policy ?? UPLOAD_DEFAULTS.deletePolicy;
  if (typeof deletePolicy !== 'string' || !DELETE_POLICIES.includes(deletePolicy))
    throw fail('Choose who can delete uploads in ' + name);
  return {
    mode: 'enable',
    value: {
      enabled: true,
      allow,
      max_file_mb: maxFileMb,
      max_folder_gb: maxFolderGb,
      delete_policy: deletePolicy,
    },
  };
}

/** Windows drive roots that exist, for the top of the browser. */
async function drives() {
  const found = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZAB') {
    const root = letter + ':\\';
    try {
      await fs.access(root);
      found.push({ name: root, path: root });
    } catch {
      /* No such drive. */
    }
  }
  return found;
}

/** A folder the owner named: absolute, and a readable directory. */
async function folder(value, platform) {
  if (typeof value !== 'string' || !value || value.length > 1000 || /[\u0000-\u001f]/.test(value))
    throw fail('Choose a folder');
  const resolved = (platform === 'win32' ? path.win32 : path.posix).resolve(value);
  if (!(platform === 'win32' ? path.win32 : path.posix).isAbsolute(value)) throw fail('Choose a folder');
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw fail('That folder can’t be opened', 404);
  }
  if (!stat.isDirectory()) throw fail('Choose a folder', 400);
  try {
    await fs.access(resolved, fsConstants.R_OK);
  } catch {
    throw fail('uburoom can’t read that folder', 403);
  }
  return resolved;
}

/** A library id from a name: lowercase letters, digits and hyphens, starting with a letter, not in `taken`. */
function libraryId(name, taken) {
  const base =
    String(name)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^[^a-z]+/, '')
      .slice(0, 24)
      .replace(/-+$/, '') || 'folder';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = base + '-' + n;
  return id;
}

/**
 * Editing a saved folders source's libraries from Server settings. `input.libraries` is the whole list
 * wanted, in order: each `{id?, name, type, paths}`, where an `id` names a library already saved and
 * none adds one. Every folder that may be new is checked here (absolute, a readable directory); the
 * result is a function the config editor runs on the entry exactly as config.yaml holds it, so a
 * library's id, and each folder already written (relative or not), are kept as they are. A library's
 * type may change: videos are recorded under the library id and their place inside its folders,
 * whatever the type, so queues and resume positions are unaffected.
 * @param {any} input
 * @param {{base: string, platform?: string, existing?: any[]}} context - `existing`: the other folders
 *   sources, whose library ids a new one must not repeat
 */
async function update(input, { base, platform = process.platform, existing = [] }) {
  const wanted = input?.libraries;
  if (!Array.isArray(wanted) || !wanted.length) throw fail('Keep at least one library');
  if (wanted.length > MAX_LIBRARIES) throw fail(`Use up to ${MAX_LIBRARIES} libraries`);
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const key = value => {
    const resolved = paths.resolve(base, value);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const libraries = wanted.map(library => {
    if (!library || typeof library !== 'object' || Array.isArray(library)) throw fail('Choose a library');
    if (library.id !== undefined && typeof library.id !== 'string') throw fail('Choose a library');
    const name = typeof library.name === 'string' ? library.name.trim() : '';
    if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name))
      throw fail('Give each library a name of up to 100 characters');
    if (!['movies', 'shows'].includes(library.type)) throw fail('Choose Movies or Shows for ' + name);
    if (!Array.isArray(library.paths) || !library.paths.length) throw fail('Keep at least one folder in ' + name);
    if (library.paths.length > MAX_PATHS) throw fail(`Use up to ${MAX_PATHS} folders in ${name}`);
    const seen = new Set(),
      folders = [];
    for (const value of library.paths) {
      if (typeof value !== 'string' || !value || value.length > 1000) throw fail('Choose a folder');
      if (seen.has(key(value))) continue;
      seen.add(key(value));
      folders.push(value);
    }
    const upload = parseUploadEdit(library.upload, name, library.type);
    return { id: library.id, name, type: library.type, paths: folders, upload };
  });
  /** @type {Map<string, true | Error>} */
  const checked = new Map();
  await Promise.all(
    [...new Set(libraries.flatMap(library => library.paths))].map(async value => {
      try {
        await folder(value, platform);
        checked.set(key(value), true);
      } catch (error) {
        checked.set(key(value), error);
      }
    }),
  );
  // Check write permission on the first path of every upload-enabled library.
  await Promise.all(
    libraries
      .filter(library => library.upload.mode === 'enable')
      .map(async library => {
        const resolved = paths.resolve(base, library.paths[0]);
        try {
          const stat = await fs.stat(resolved);
          if (!stat.isDirectory()) throw fail('Choose a folder', 400);
          await fs.access(resolved, fsConstants.R_OK | fsConstants.W_OK);
        } catch (error) {
          if (error?.expose) throw error;
          throw fail(`uburoom can’t write uploads to ${resolved}`, 403);
        }
      }),
  );
  return raw => {
    const before = Array.isArray(raw.libraries) ? raw.libraries : [];
    // Ids stay unique across every folders source, and a removed library's id is never given to a new one.
    const taken = new Set([
      ...existing.flatMap(source => source.libraries.map(library => library.id)),
      ...before.map(library => library?.id),
    ]);
    return {
      ...raw,
      libraries: libraries.map(library => {
        const saved = library.id === undefined ? undefined : before.find(old => old?.id === library.id);
        if (library.id !== undefined && !saved) throw fail('That library is no longer saved; read the source again');
        const written = new Map((saved?.paths || []).map(value => [key(value), value]));
        const folders = library.paths.map(value => {
          if (written.has(key(value))) return written.get(key(value));
          const result = checked.get(key(value));
          if (result !== true) throw result || fail('Choose a folder');
          return paths.resolve(value);
        });
        if (saved) {
          const next = {
            ...saved,
            name: library.name,
            paths: folders,
            // A type left out means movies; it stays left out unless it changes.
            ...((saved.type ?? 'movies') === library.type ? {} : { type: library.type }),
          };
          if (library.upload.mode === 'enable') next.upload = library.upload.value;
          else if (library.upload.mode === 'disable' || library.type === 'shows') delete next.upload;
          return next;
        }
        const id = libraryId(library.name, taken);
        taken.add(id);
        return {
          id,
          name: library.name,
          paths: folders,
          type: library.type,
          ...(library.upload.mode === 'enable' ? { upload: library.upload.value } : {}),
        };
      }),
    };
  };
}

const steps = {
  /** The directories inside one, sorted by name; with none named, the drives (Windows) or `/`. */
  async browse(flow, data, { platform = process.platform } = {}) {
    if (data.path === undefined || data.path === '') {
      if (platform === 'win32') return { path: '', parent: null, folders: await drives() };
      data = { path: '/' };
    }
    const at = await folder(data.path, platform);
    let entries;
    try {
      entries = await fs.readdir(at, { withFileTypes: true });
    } catch {
      throw fail('That folder can’t be opened', 404);
    }
    const folders = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('$'))
      .map(entry => ({ name: entry.name, path: path.join(at, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
      .slice(0, MAX_FOLDERS);
    const videoCount = entries.filter(
      entry => entry.isFile() && !entry.name.startsWith('.') && VIDEO_EXTS.has(path.extname(entry.name).toLowerCase()),
    ).length;
    const up = path.dirname(at);
    return { path: at, parent: up !== at ? up : platform === 'win32' ? '' : null, folders, videoCount };
  },
  /** The folder to add and what it holds; the flow is then ready to be added. */
  async choose(flow, data, { platform = process.platform } = {}) {
    const at = await folder(data.path, platform);
    if (!['movies', 'shows'].includes(data.type)) throw fail('Choose Movies or Shows');
    const name = path.basename(at) || at;
    const upload = parseUploadEdit(data.upload, name, data.type);
    if (upload.mode === 'enable') {
      try {
        await fs.access(at, fsConstants.R_OK | fsConstants.W_OK);
      } catch {
        throw fail(`uburoom can’t write uploads to ${at}`, 403);
      }
    }
    flow.draft = {
      entry: { path: at, type: data.type, ...(upload.mode === 'enable' ? { upload: upload.value } : {}) },
      name,
      libraries: [],
    };
    return { name, path: at };
  },
};

/**
 * The entry's settings: one library holding the folder, its id unique among every folders source's
 * libraries (they share one picture folder) and kept with the source, so history returns with it.
 */
function entry(draft, { id, name, existing }) {
  const taken = new Set(existing.flatMap(source => source.libraries.map(library => library.id)));
  const library = libraryId(id, taken);
  return {
    libraries: [
      {
        id: library,
        name,
        paths: [draft.entry.path],
        type: draft.entry.type,
        ...(draft.entry.upload ? { upload: draft.entry.upload } : {}),
      },
    ],
  };
}

/**
 * What Server settings may show of a saved entry: its folders, and each library with its folders for
 * editing. Every library is offered.
 */
function summary(saved) {
  return {
    address: saved.libraries.flatMap(library => library.paths).join('; '),
    offered: null,
    folders: saved.libraries.map(library => ({
      id: library.id,
      name: library.name,
      type: library.type,
      paths: library.paths,
      ...(library.upload?.enabled
        ? {
            upload: {
              enabled: true,
              allow: library.upload.allow,
              maxFileMb: library.upload.maxFileMb,
              maxFolderGb: library.upload.maxFolderGb,
              deletePolicy: library.upload.deletePolicy,
            },
          }
        : {}),
    })),
  };
}

module.exports = { steps, entry, update, summary, selectLibraries: false };
