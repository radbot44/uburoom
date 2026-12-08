'use strict';
const { qualityDefinition, qualityId } = require('../shared/room-protocol.mjs');

// A fixed preference is a ceiling in both resolution and bitrate. Original
// qualifies by source bitrate alone, never as an unbounded fallback.
function candidates(choices, requested, source, { transcode = false } = {}) {
  requested = qualityId(requested);
  if (requested === 'direct') return choices.filter(q => q.id === 'direct');
  const target = qualityDefinition(requested);
  if (!target) return [];
  const directHeight = Math.max(source?.sourceHeight || 0, Math.round(((source?.sourceWidth || 0) * 9) / 16));
  const size = q => (q.id === 'direct' ? { height: directHeight, bitrate: source?.sourceBitrate } : q);
  return choices
    .filter(q => {
      if (transcode && q.id === 'direct') return false;
      const value = size(q);
      return (
        value.bitrate > 0 &&
        value.bitrate <= target.bitrate &&
        (q.id === 'direct' || (value.height > 0 && value.height <= target.height))
      );
    })
    .sort(
      (a, b) =>
        size(b).height - size(a).height ||
        size(b).bitrate - size(a).bitrate ||
        Number(b.id === 'direct') - Number(a.id === 'direct'),
    );
}
// What plays for a preference, in order: whatever fits its ceiling. The default preference
// is Original, so a server without Original plays its best instead, and a ceiling below
// every offer plays the closest one. A preference never refuses what the server offers;
// it is kept for when it can be met.
function playable(choices, requested, source) {
  const fitting = candidates(choices, requested, source);
  if (fitting.length) return fitting;
  const converted = choices.filter(q => q.id !== 'direct');
  if (!converted.length) return choices.slice(0, 1);
  if (qualityId(requested) === 'direct') return converted.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
  return converted.sort((a, b) => a.bitrate - b.bitrate || a.height - b.height).slice(0, 1);
}
function alternatives(choices, requested, source, options) {
  return candidates(choices, requested, source, options).filter(q => q.id !== qualityId(requested));
}
module.exports = { candidates, playable, alternatives };
