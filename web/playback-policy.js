// @ts-check
export * from '../shared/playback-policy.mjs';
import { localFormat } from '../shared/playback-policy.mjs';

/**
 * At native EOF Firefox can extend both currentTime and duration by a second
 * beyond the last buffered frame. Only correct this terminal jump when the
 * buffer independently confirms the known room endpoint, in source time.
 * A periodic playing report can already be past the last frame just
 * before ended fires. Keep both observations on the same timeline.
 * @param {number} position
 * @param {number} playerDuration
 * @param {number} bufferedEnd
 * @param {number} roomDuration
 * @param {boolean} [ended]
 */
export function nativeEndPosition(position, playerDuration, bufferedEnd, roomDuration, ended = true) {
  const excess = position - roomDuration;
  return roomDuration > 0 &&
    bufferedEnd > 0 &&
    Math.abs(bufferedEnd - roomDuration) <= 0.1 &&
    (ended ? Math.abs(position - playerDuration) <= 0.01 : Math.abs(playerDuration - roomDuration) <= 1.25) &&
    excess > 0 &&
    excess <= 1.25
    ? roomDuration
    : position;
}

/** A readiness hold still has a pending Play that the viewer can pause. */
export function playbackPaused(room) {
  return !!room?.pauseAt || (room?.state?.paused !== false && !room?.waitingForReady);
}

/** The track in the language being heard, however each side spells its code (fra, fre, fr). */
export function audioInLanguage(tracks, language) {
  const key = value => {
    const code = String(value || '').toLowerCase();
    if (!code || code === 'und') return '';
    try {
      return new Intl.Locale(code).language;
    } catch {
      return code;
    }
  };
  const wanted = key(language);
  if (!wanted) return undefined;
  const same = (tracks || []).filter(track => key(track.language) === wanted);
  return same.find(track => track.default) || same[0];
}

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
