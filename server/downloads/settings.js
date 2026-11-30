// @ts-check
'use strict';
const path = require('node:path');

/**
 * The `downloads:` section, normalized. Downloading is a feature of its own, not an encoder setting:
 * originals keep working when transcoding is disabled, and converted copies follow `transcoding:`
 * (its policy, outputs, encoder, qualities and shared `max_jobs`).
 *
 * `libraries` names sources by id only, so each source module keeps sole ownership of its settings:
 * undefined offers every library of every source; otherwise each listed source id maps to `true`
 * (every library), `false` (none) or a list of library ids as that source's `libraries()` names them,
 * and a source left out offers none.
 *
 * @typedef {Object} DownloadSettings
 * @property {boolean} enabled
 * @property {boolean} allowOriginal
 * @property {boolean} allowConverted - As configured.
 * @property {boolean} converted - Whether converted copies can be made now: allowed and transcoding can make them.
 * @property {string} [convertedOff] - Why converted copies are off although allowed, for the doctor.
 * @property {Record<string, true | false | string[]> | undefined} libraries
 * @property {number} maxCopiesPerPerson
 * @property {number} maxUploadMbps - 0 is no cap.
 * @property {number} keepHours
 * @property {number} maxTotalBytes
 * @property {string} directory
 * @property {string} directorySetting - As written in config.yaml; blank for the default.
 */

const DEFAULTS = Object.freeze({
  enabled: false,
  allowOriginal: true,
  allowConverted: true,
  maxCopiesPerPerson: 3,
  maxUploadMbps: 0,
  keepHours: 72,
  maxTotalGb: 100,
});

/**
 * @param {any} raw - The raw `downloads:` mapping, or undefined.
 * @param {{transcoding: any, sources: {id: string}[], dataDirectory: string, resolve: (value: string) => string}} context
 * @returns {DownloadSettings}
 */
function downloadSettings(raw = {}, { transcoding, sources = [], dataDirectory, resolve }) {
  const value = raw || {};
  const flag = (key, fallback) => {
    const selected = value[key] ?? fallback;
    if (typeof selected !== 'boolean') throw new Error('downloads.' + key + ' must be true or false');
    return selected;
  };
  const whole = (key, fallback, min, max) => {
    const selected = value[key] ?? fallback;
    if (!Number.isSafeInteger(selected) || selected < min || selected > max)
      throw new Error(`downloads.${key} must be a whole number from ${min} to ${max}`);
    return selected;
  };
  const enabled = flag('enabled', DEFAULTS.enabled),
    allowOriginal = flag('allow_original', DEFAULTS.allowOriginal),
    allowConverted = flag('allow_converted', DEFAULTS.allowConverted);
  let libraries;
  if (value.libraries !== undefined) {
    const list = value.libraries;
    if (!list || typeof list !== 'object' || Array.isArray(list))
      throw new Error('downloads.libraries must map source ids to true, false or a list of library ids');
    libraries = {};
    for (const [id, choice] of Object.entries(list)) {
      if (!sources.some(source => source.id === id))
        throw new Error('downloads.libraries names ' + id + ', which is not in sources');
      if (typeof choice === 'boolean') libraries[id] = choice;
      else if (
        Array.isArray(choice) &&
        choice.length <= 256 &&
        choice.every(library => typeof library === 'string' && library && library.length <= 128)
      )
        libraries[id] = [...new Set(choice)];
      else throw new Error('downloads.libraries.' + id + ' must be true, false or a list of quoted library ids');
    }
  }
  const directory = value.directory ?? '';
  if (typeof directory !== 'string') throw new Error('downloads.directory must be a quoted string');
  // Converted copies are Matroska files uburoom encodes itself; a provider's own transcoder cannot make them.
  const convertedOff = !allowConverted
    ? undefined
    : transcoding?.policy === 'disabled'
      ? 'transcoding.policy is disabled'
      : !transcoding?.formats?.length
        ? 'transcoding.outputs has no uburoom format (av1, vp9 or vp8)'
        : undefined;
  return {
    enabled,
    allowOriginal,
    allowConverted,
    converted: allowConverted && !convertedOff,
    ...(convertedOff ? { convertedOff } : {}),
    libraries,
    maxCopiesPerPerson: whole('max_copies_per_person', DEFAULTS.maxCopiesPerPerson, 1, 50),
    maxUploadMbps: whole('max_upload_mbps', DEFAULTS.maxUploadMbps, 0, 100000),
    keepHours: whole('keep_hours', DEFAULTS.keepHours, 1, 720),
    maxTotalBytes: whole('max_total_gb', DEFAULTS.maxTotalGb, 1, 100000) * 1024 ** 3,
    directory: directory ? resolve(directory) : path.join(dataDirectory, 'downloads'),
    directorySetting: directory,
  };
}

/** Whether the settings offer downloads from this library of this source. */
function libraryOffered(settings, sourceId, library) {
  if (!settings.libraries) return true;
  const choice = settings.libraries[sourceId];
  if (choice === true) return true;
  if (!Array.isArray(choice)) return false;
  return library !== undefined && library !== null && choice.includes(String(library));
}

module.exports = { downloadSettings, libraryOffered, DEFAULTS };
