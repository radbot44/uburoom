// @ts-check
/* How rooms read in lists: the lobby's stage, the rooms menu and Saved queues. The server paints the lobby from
   the same words, so nothing changes when the page takes over. */

/** @param {number} count */
export const viewersLabel = count => count + (count === 1 ? ' viewer' : ' viewers');

/** "1 minute", "24 minutes", "1h 24m". @param {number} minutes whole minutes, at least 1 */
export function minutesLabel(minutes) {
  if (minutes < 60) return minutes + (minutes === 1 ? ' minute' : ' minutes');
  const rest = minutes % 60;
  return Math.floor(minutes / 60) + 'h' + (rest ? ' ' + rest + 'm' : '');
}

/** "24 minutes in", or "Just started". @param {number} seconds */
export function progressLabel(seconds) {
  const minutes = Math.floor(seconds / 60);
  return minutes < 1 ? 'Just started' : minutesLabel(minutes) + ' in';
}

/** "6 minutes left". @param {number} seconds */
export function remainingLabel(seconds) {
  return seconds < 60 ? 'Less than a minute left' : minutesLabel(Math.ceil(seconds / 60)) + ' left';
}

/**
 * An open room as the lobby features it: the film first, then the room, how far in it is and who is there.
 * @param {{name?: string, hostName?: string, title?: string, viewers?: number, recovering?: boolean,
 *   startedAt?: number, position?: number}} room `startedAt` while it plays, `position` in seconds while paused
 * @param {number} [now]
 */
export function roomFeature(room, now = Date.now()) {
  const name = room.name || room.hostName || 'Room',
    count = room.viewers || 0,
    seconds = room.startedAt !== undefined ? Math.max(0, now - room.startedAt) / 1000 : room.position;
  return {
    title: room.title || name,
    detail: [
      room.recovering ? 'Recovering' : '',
      room.title ? name : '',
      room.title && seconds !== undefined ? progressLabel(seconds) : '',
      count ? viewersLabel(count) : 'Nobody’s here right now',
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

/** The default room mid-sentence: "the main room", or the name its owner gave it. @param {string} [name] */
export const inSentence = name => (!name || name === 'Main room' ? 'the main room' : name);
