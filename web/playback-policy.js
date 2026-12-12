// @ts-check
export * from '../shared/playback-policy.mjs';
import { localFormat } from '../shared/playback-policy.mjs';

export function streamChange(stream, previous, next, grantRebuild) {
  const mediaChanged = stream.mediaVersion !== next.mediaVersion || !next.mediaUrl;

  // A new quality of the same converted stream keeps the player and buffer.
  const burned = value => (value?.tracks?.subtitleDelivery === 'burn' ? value.tracks.subtitleId : undefined);
  const seamless =
    !mediaChanged &&
    !!stream.av1 &&
    !stream.av1.abort.signal.aborted &&
    stream.mediaSource !== next.mediaUrl &&
    localFormat(next.format) &&
    previous?.format === next.format &&
    !!previous?.fallbackActive === !!next.fallbackActive &&
    previous.tracks?.audioId === next.tracks?.audioId &&
    burned(previous) === burned(next);
  const changed = !seamless && (mediaChanged || stream.mediaSource !== next.mediaUrl || grantRebuild);
  return { mediaChanged, seamless, changed };
}
