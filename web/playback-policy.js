// @ts-check
export * from '../shared/playback-policy.mjs';
import { localFormat } from '../shared/playback-policy.mjs';

export function streamChange(stream, previous, next, grantRebuild) {
  // A peer file has no URL until this tab attaches a reader. Clear once on
  // entry or source loss, then leave the waiting player alone across updates.
  const stillWaiting =
    next.peerRoom?.media &&
    previous?.peerRoom?.media?.fileId === next.peerRoom.media.fileId &&
    !stream.mediaSource &&
    !next.mediaUrl;
  const mediaChanged = stream.mediaVersion !== next.mediaVersion || (!next.mediaUrl && !stillWaiting);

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
