// @ts-check
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { parentPort, workerData } = require('node:worker_threads');
const { filmName, sortTitle, episodeName } = require('./names');
const { token, VIDEO, byTitle } = require('./library-index');
const { localFileRevision } = require('../../media-provider');

const MAX_FILES = 20000,
  MAX_DEPTH = 12;

/** @typedef {import('./library-index').LocalEntry} LocalEntry */
/** @typedef {import('./library-index').LocalShow} LocalShow */
/** Pictures beside a video, as media servers name them, by the kind each one is. */
const IMAGE = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ART = {
  // `Film-poster.jpg` or `Film.jpg` beside it; in a film's own folder also `poster.jpg` and the rest.
  poster: { own: ['-poster', ''], shared: ['poster', 'folder', 'cover', 'movie'] },
  landscape: { own: ['-landscape', '-thumb'], shared: ['landscape', 'thumb'] },
  backdrop: { own: ['-fanart', '-backdrop', '-background'], shared: ['fanart', 'backdrop', 'background', 'art'] },
  logo: { own: ['-logo', '-clearlogo'], shared: ['logo', 'clearlogo'] },
};
/**
 * The picture files for one video, from the names already read in its folder.
 * @param {Map<string, string>} images Lowercased stem to file name.
 * @param {string} stem @param {boolean} alone @param {string} directory
 */
function artFiles(images, stem, alone, directory) {
  if (!images.size) return {};
  /** @type {{[kind: string]: string}} */
  const found = {};
  const lower = stem.toLowerCase();
  for (const [kind, names] of Object.entries(ART)) {
    const name = [...names.own.map(suffix => lower + suffix), ...(alone ? names.shared : [])].find(candidate =>
      images.has(candidate),
    );
    if (name) found[kind] = path.join(directory, images.get(name));
  }
  return found;
}
/**
 * An episode's names and place, from its file name and the folders above it inside the library (see names.js).
 * @param {string} libraryId @param {string} file @param {string} relative The folder, inside the library.
 */
function episodeEntry(libraryId, file, relative) {
  const folders = relative.split('/').filter(Boolean);
  const parsed = episodeName(file, folders, {});
  // One show per folder (or per name, for files at the top), whatever each file calls it.
  const key = (folders[0] || parsed.show + (parsed.year ? ' ' + parsed.year : '')).toLowerCase();
  const label = parsed.title || (parsed.episode !== undefined ? 'Episode ' + parsed.episode : title(file));
  return {
    title: label.slice(0, 200),
    sortTitle: label,
    year: 0,
    edition: '',
    episode: {
      show: showToken(libraryId, key),
      season: seasonToken(libraryId, key, parsed.season),
      seasonIndex: parsed.season,
      ...(parsed.episode !== undefined ? { index: parsed.episode } : {}),
      showTitle: parsed.show,
      showYear: parsed.year || 0,
      folder: folders[0] ? folders[0].toLowerCase() : '',
    },
  };
}
/**
 * A library's episodes as shows and seasons, each in playing order: seasons by number with Specials (season 0)
 * last, episodes by number and then name.
 * @param {string} libraryId @param {LocalEntry[]} episodes
 * @param {Map<string, {[kind: string]: string}>} folderArt
 * @returns {LocalShow[]}
 */
function groupShows(libraryId, episodes, folderArt) {
  /** @type {Map<string, any>} */
  const shows = new Map();
  for (const entry of episodes) {
    const place = /** @type {NonNullable<LocalEntry['episode']>} */ (entry.episode);
    let show = shows.get(place.show);
    if (!show) {
      show = {
        token: place.show,
        library: libraryId,
        title: place.showTitle,
        sortTitle: sortTitle(place.showTitle),
        year: place.showYear,
        art: (place.folder && folderArt.get(place.folder)) || {},
        seasons: new Map(),
        addedMs: 0,
      };
      shows.set(place.show, show);
    }
    show.year ||= place.showYear;
    let season = show.seasons.get(place.seasonIndex);
    if (!season) {
      season = {
        token: place.season,
        index: place.seasonIndex,
        title: place.seasonIndex ? 'Season ' + place.seasonIndex : 'Specials',
        show: show.token,
        episodes: [],
      };
      show.seasons.set(place.seasonIndex, season);
    }
    season.episodes.push(entry);
  }
  const byNumber = (a, b) => (a.episode.index ?? Infinity) - (b.episode.index ?? Infinity) || byTitle(a.title, b.title);
  const list = [...shows.values()].map(show => {
    const seasons = [...show.seasons.values()].sort((a, b) => (a.index || Infinity) - (b.index || Infinity));
    for (const season of seasons) season.episodes.sort(byNumber);
    return { ...show, seasons, episodes: seasons.flatMap(season => season.episodes) };
  });
  return list.sort((a, b) => byTitle(a.sortTitle, b.sortTitle));
}
/** A show's or a season's token: from its library and name, so it lasts as long as their files' do. */
const showToken = (libraryId, key) => token(libraryId, 'show\n' + key, 'h');
const seasonToken = (libraryId, key, season) => token(libraryId, 'season\n' + key + '\n' + season, 'n');
function title(name) {
  const bare = name.replace(/\.[^.]+$/, '');
  return (/\s/.test(bare) ? bare : bare.replace(/[._]+/g, ' ')).trim().slice(0, 200) || name.slice(0, 200);
}
/**
 * What a video is called. With `parse_names`, release names read as a film's title, year
 * and edition (see names.js); otherwise the file name is the title. A name that parses to
 * nothing keeps its plain title.
 * @param {string} file @param {string} folder @param {boolean} alone @param {boolean} parse
 */
function named(file, folder, alone, parse) {
  const parsed = parse ? filmName(file, folder, alone) : { title: '' };
  const shown = parsed.title || title(file);
  return { title: shown, sortTitle: sortTitle(shown), year: parsed.year || 0, edition: parsed.edition || '' };
}

// Scan one library at a time. The receiver publishes the new index only after every library completes.
async function scan(library) {
  const entries = new Map();
  const warnings = [];
  const found = [];
  const shows = library.type === 'shows';
  /** @type {Map<string, {[kind: string]: string}>} The pictures in each show's own folder. */
  const showFolderArt = new Map();
  let repeated = 0;
  // Folders are walked in the order listed, so the first one holding a place keeps it.
  const pending = library.paths.map(folder => ({ directory: folder, relative: '', depth: 0 })).reverse();
  while (pending.length && found.length < MAX_FILES) {
    const { directory, relative, depth } = pending.pop();
    let rows;
    try {
      rows = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!depth) warnings.push(`Library "${library.name}" could not read ${directory} (${error.code})`);
      continue;
    }
    const folders = [];
    const isVideo = row => row.isFile() && !row.isSymbolicLink() && VIDEO.has(path.extname(row.name).toLowerCase());
    // A folder holding one video may name it: `Heat (1995)/movie.mkv`.
    const alone = rows.filter(isVideo).length === 1,
      own = depth ? path.basename(directory) : '';
    const images = new Map(
      rows
        .filter(row => row.isFile() && !row.isSymbolicLink() && IMAGE.has(path.extname(row.name).toLowerCase()))
        .map(row => [row.name.slice(0, -path.extname(row.name).length).toLowerCase(), row.name]),
    );
    // A show's own folder is the first one inside the library: `Show/poster.jpg`, `Show/fanart.jpg`.
    if (shows && depth === 1) {
      const key = relative.toLowerCase();
      const prev = showFolderArt.get(key);
      const next = artFiles(images, '', true, directory);
      showFolderArt.set(key, prev ? { ...next, ...prev } : next);
    }
    for (const row of rows) {
      if (row.name.startsWith('.') || row.isSymbolicLink()) continue;
      const inside = relative ? relative + '/' + row.name : row.name;
      if (row.isDirectory()) {
        if (depth < MAX_DEPTH)
          folders.push({ directory: path.join(directory, row.name), relative: inside, depth: depth + 1 });
      } else if (isVideo(row) && found.length < MAX_FILES) {
        const id = token(library.id, inside);
        if (entries.has(id)) {
          repeated++;
          continue;
        }
        const label = shows
          ? episodeEntry(library.id, row.name, relative)
          : named(row.name, own, alone, library.parseNames !== false);
        const entry = {
          token: id,
          library: library.id,
          relative: inside,
          path: path.join(directory, row.name),
          ...label,
          // The folder's own picture names count only in a film's own folder, not at the top of a library.
          art: artFiles(
            images,
            row.name.slice(0, -path.extname(row.name).length),
            !shows && alone && depth > 0,
            directory,
          ),
          folder: relative.split('/').filter(Boolean).join(' / ').slice(0, 200),
        };
        entries.set(id, entry);
        found.push(entry);
      }
    }
    // Finish one folder before starting the next listed one.
    pending.push(...folders.reverse());
  }
  if (repeated)
    warnings.push(
      `Library "${library.name}" has ${repeated} files at the same place in two folders; the first folder listed is used`,
    );
  found.sort((a, b) => byTitle(a.sortTitle, b.sortTitle) || a.year - b.year);

  // Avoid thousands of extra file reads each minute, especially on network folders.
  const unknown = [];
  for (let i = 0; i < found.length; i += 128) {
    const batch = found.slice(i, i + 128);
    const previous =
      workerData.rescan && !library.upload?.enabled
        ? await send({ files: batch.map(({ token, path }) => ({ token, path })) })
        : [];
    batch.forEach((entry, at) => {
      if (previous[at]) Object.assign(entry, previous[at]);
      else unknown.push(entry);
    });
  }
  for (let i = 0; i < unknown.length; i += 16) {
    await Promise.all(
      unknown.slice(i, i + 16).map(async entry => {
        const stat = await fs.lstat(entry.path).catch(() => undefined);
        entry.addedMs = stat?.birthtimeMs || stat?.mtimeMs || 0;
        entry.sizeBytes = Number(stat?.size) || 0;
        if (stat) entry.revision = localFileRevision(stat);
      }),
    );
  }
  const grouped = shows ? groupShows(library.id, found, showFolderArt) : [];
  return { entries, found, grouped, warnings };
}

// Send file data only once, in discovery order (the tie-breaker for Recently added).
// Sorted titles and groups reference those same entries by token.
function* records({ entries, found, grouped }) {
  for (const entry of entries.values()) yield { entry };
  for (const entry of found) yield { title: entry.token };
  for (const { seasons, episodes, ...show } of grouped) {
    show.addedMs = Math.max(0, ...episodes.map(entry => entry.addedMs || 0));
    yield { show };
    for (const { episodes: members, ...season } of seasons) {
      yield { season };
      for (const member of members) yield { episode: member.token };
    }
  }
}

async function send(message) {
  parentPort.postMessage(message);
  const [reply] = await once(parentPort, 'message');
  return reply;
}

async function run() {
  for (const library of workerData.libraries) {
    const snapshot = await scan(library);
    await send({ library: library.id, warnings: snapshot.warnings, shows: library.type === 'shows' });
    let batch = [];
    for (const record of records(snapshot)) {
      batch.push(record);
      if (batch.length === 128) {
        await send({ batch });
        batch = [];
      }
    }
    if (batch.length) await send({ batch });
  }
  parentPort.postMessage({ done: true });
}

void run();
