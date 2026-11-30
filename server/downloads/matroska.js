// @ts-check
'use strict';

const EBML = 0x1a45dfa3,
  SEGMENT = 0x18538067,
  CLUSTER = 0x1f43b675,
  CUES = 0x1c53bb6b;

/** An EBML variable-length integer at `at`: its byte length and value (`keep` keeps the length marker, as IDs do). */
function vint(bytes, at, keep = false) {
  const first = bytes[at];
  if (first === undefined || first === 0) return undefined;
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || at + length > bytes.length) return undefined;
  let value = keep ? first : first & (0xff >> length);
  let unknown = value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[at + i];
    if (bytes[at + i] !== 0xff) unknown = false;
  }
  return { length, value, unknown: !keep && unknown };
}

/**
 * Where a Matroska file's first Cluster starts, and whether its Cues come before it, read from its
 * opening bytes. While FFmpeg writes a file, only what comes before the first Cluster (the header, the
 * space reserved for the index, the Cues written into it) is rewritten when the file is finished;
 * clusters are written once. Undefined fields: not within these bytes.
 * @param {Uint8Array} bytes
 * @returns {{firstCluster?: number, cuesAtFront: boolean}}
 */
function matroskaLayout(bytes) {
  const header = vint(bytes, 0, true);
  if (!header || header.value !== EBML) return { cuesAtFront: false };
  const headerSize = vint(bytes, header.length);
  if (!headerSize || headerSize.unknown) return { cuesAtFront: false };
  let at = header.length + headerSize.length + headerSize.value;
  const segment = vint(bytes, at, true);
  if (!segment || segment.value !== SEGMENT) return { cuesAtFront: false };
  const segmentSize = vint(bytes, at + segment.length);
  if (!segmentSize) return { cuesAtFront: false };
  at += segment.length + segmentSize.length;
  let cuesAtFront = false;
  while (at < bytes.length) {
    const id = vint(bytes, at, true);
    if (!id) break;
    if (id.value === CLUSTER) return { firstCluster: at, cuesAtFront };
    const size = vint(bytes, at + id.length);
    if (!size || size.unknown) break;
    if (id.value === CUES) cuesAtFront = true;
    at += id.length + size.length + size.value;
  }
  return { cuesAtFront };
}

module.exports = { matroskaLayout };
