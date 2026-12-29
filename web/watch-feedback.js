/* Feedback labels for watch-room commands. */
import * as uburoomIcons from './icons.js';

const icons = uburoomIcons;
function badgeDetails(command, state = {}) {
  const { action, args = {} } = command;
  let symbol,
    value = '',
    label;
  switch (action) {
    case 'media.play':
    case 'media.pause':
    case 'media.toggle':
      symbol = action === 'media.toggle' ? (state.paused ? 'pause' : 'play') : action.slice(6);
      label = symbol === 'play' ? 'Play' : 'Pause';
      break;
    case 'media.mute':
    case 'media.unmute':
    case 'media.volume.set':
      symbol = icons.volumeName(
        state.volume ?? args.percent,
        action === 'media.mute' || (action !== 'media.unmute' && !!state.muted),
      );
      label = action === 'media.volume.set' ? 'Volume' : action === 'media.mute' ? 'Mute' : 'Unmute';
      if (action === 'media.volume.set') value = (state.volume ?? args.percent) + '%';
      break;
    case 'media.seek.relative': {
      const amount = Math.abs(Number(args.seconds));
      symbol =
        Math.round(amount) === 15
          ? args.seconds < 0
            ? 'back'
            : 'forward'
          : args.seconds < 0
            ? 'player-track-prev'
            : 'player-track-next';
      label = args.seconds < 0 ? 'Seek back' : 'Seek forward';
      if (Math.round(amount) !== 15) value = amount + 's';
      break;
    }
    case 'media.seek.absolute': {
      const seconds = Math.floor(state.position ?? args.seconds ?? 0);
      symbol = 'end';
      value = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      label = 'Seek';
      break;
    }
    case 'media.load':
      symbol = 'play';
      label = 'Video selected';
      break;
    case 'media.previous':
      symbol = 'start';
      label = 'Previous / restart';
      break;
    case 'media.next':
      symbol = 'end';
      label = 'Next video';
      break;
    case 'media.quality.set':
    case 'check.ask':
    case 'check.reply':
    case 'check.clear':
      return;
    case 'media.seek.start':
      symbol = 'start';
      label = 'Back to start';
      break;
    case 'media.seek.end':
      symbol = 'end';
      label = 'Go to end / live';
      break;
    case 'room.visibility':
      symbol = args.visibility === 'private' ? 'lock' : 'users';
      value = args.visibility === 'private' ? 'Private' : 'Public';
      label = value;
      break;
    default:
      return;
  }
  return {
    symbol,
    value,
    label,
    color: 'var(--text)',
    ...(action === 'media.seek.relative' ? { seekSeconds: Math.abs(args.seconds) } : {}),
  };
}

function formatClock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}

/**
 * Formats a live room journal entry for a participant toast, or returns undefined
 * when the entry does not produce a participant toast.
 * @param {any} entry
 */
function journalToastDetails(entry) {
  if (!entry || typeof entry.kind !== 'string') return;
  const actorName = entry.actor?.name;
  const data = entry.data || {};
  switch (entry.kind) {
    case 'playback.play':
      if (!actorName) return;
      return { symbol: 'play', title: 'Play', hint: actorName, duration: 2500 };
    case 'playback.pause':
      if (!actorName) return;
      return { symbol: 'pause', title: 'Pause', hint: actorName, duration: 2500 };
    case 'playback.seek': {
      if (!actorName) return;
      const to = Number.isFinite(data.to) ? formatClock(data.to) : '';
      const delta = Number.isFinite(data.from) && Number.isFinite(data.to) ? data.to - data.from : 0;
      const is15 = Math.round(Math.abs(delta)) === 15;
      const symbol =
        delta < 0
          ? is15
            ? 'back'
            : 'player-track-prev'
          : delta > 0
            ? is15
              ? 'forward'
              : 'player-track-next'
            : 'end';
      return {
        symbol,
        title: to ? `Seek ${to}` : 'Seek',
        hint: actorName,
        duration: 2500,
      };
    }
    case 'media.start': {
      // Selection precedes the readiness gate and can leave the film paused.
      const title = data.media?.title ? `Selected · ${data.media.title}` : 'Video selected';
      return { symbol: 'queue', title, hint: actorName || '', duration: 2500 };
    }
    case 'room.visibility': {
      const priv = data.visibility === 'private';
      return {
        symbol: priv ? 'lock' : 'users',
        title: priv ? 'Private room' : 'Public room',
        hint: actorName || '',
        duration: 2500,
      };
    }
    default:
      return;
  }
}

export { badgeDetails, journalToastDetails };
