/* What scheduling and editing a watch night share: its titles, its length and where it is posted. No DOM. */
import { MAX_EVENT_MINUTES } from '../../shared/event-time.mjs';
import { NIGHT_ENDS, nightOf } from './night-time.js';

// What a night lasts when its lineup cannot say, and the shortest one worth announcing.
export const USUAL_MINUTES = 120,
  SHORTEST_MINUTES = 15;
// The neutral title a Mystery night suggests in place of the title it was scheduled from.
export const MYSTERY_TITLE = 'Mystery night';
const QUARTER = 15 * 60 * 1000;

export const mediaKey = item => item.serverId + ':' + (item.mediaId || item.id);
export const isWhole = item => item.type === 'show' || item.type === 'season';

/** A library item as a night keeps it. */
export function lineupItem(item) {
  return {
    serverId: item.serverId || 'local-demo',
    mediaId: String(item.mediaId || item.id),
    title: item.title,
    type: item.type,
    duration: item.duration,
    thumb: item.thumb,
    grandparentTitle: item.showTitle || item.grandparentTitle,
    parentTitle: item.parentTitle,
  };
}
/** The name a night takes from its first title. */
export function suggestedName(item) {
  if (!item) return '';
  const name =
    item.type === 'episode' && item.grandparentTitle
      ? item.grandparentTitle + ': ' + item.title
      : item.type === 'season' && item.parentTitle
        ? item.parentTitle + ': ' + item.title
        : item.title;
  return String(name || '').slice(0, 100);
}
/** How long the titles run in minutes, or undefined when they cannot say: a show is read when the night is saved. */
export function lineupMinutes(items, runtimeMinutes = 0) {
  if (items.some(isWhole)) return undefined;
  const seconds = items.reduce((sum, item) => sum + (Number(item.duration) || 0), runtimeMinutes * 60);
  return seconds > 0 ? Math.min(MAX_EVENT_MINUTES, Math.max(SHORTEST_MINUTES, Math.ceil(seconds / 60))) : undefined;
}
/** The quarter-hour about an hour from now, when most nights start. */
export const suggestedStart = (now = Date.now()) => new Date(Math.ceil((now + 60 * 60 * 1000) / QUARTER) * QUARTER);
/** When a night starting now is said to start: the next whole minute with time to reach Discord, which takes no past one. */
export const nowStart = (now = Date.now()) => new Date(Math.ceil((now + 60 * 1000) / 60000) * 60000);
/** The first quarter-hour still ahead. */
export const nextQuarter = (now = Date.now()) => new Date((Math.floor(now / QUARTER) + 1) * QUARTER);
/** The same clock time on the night `ahead` of tonight; past midnight that is the next date. */
export function onDay(start, ahead, now = Date.now()) {
  const night = nightOf(now),
    late = start.getHours() < NIGHT_ENDS ? 1 : 0;
  night.setDate(night.getDate() + ahead + late);
  night.setHours(start.getHours(), start.getMinutes());
  return night;
}
/** How many nights after tonight a start falls. */
export function daysAhead(start, now = Date.now()) {
  return Math.round((nightOf(start).getTime() - nightOf(now).getTime()) / 86400000);
}

/* Discord. */
// Only the owner and admins are offered servers they are not in; the note says so.
const outsideNote = item => (item.outside ? ' (you’re not in this server)' : '');
/** The Discord events and post channels a night can use, each with the one to start from. */
export function discordChoices(targets) {
  const external = targets?.external || [],
    voice = targets?.voice || [],
    text = targets?.text || [];
  const events = [
    ...external.map(item => ({
      value: 'external:' + item.guildId,
      label: item.guildName + ', no voice channel' + outsideNote(item),
      short: item.guildName,
      isDefault: item.isDefault,
    })),
    ...voice.map(item => ({
      value: 'voice:' + item.guildId + ':' + item.channelId,
      label: item.channelName + ' in ' + item.guildName + outsideNote(item),
      short: item.channelName,
      isDefault: item.isDefault,
    })),
  ];
  // Voice is the usual home for a night: its Activity link opens uburoom in that channel.
  const event = events.find(item => item.isDefault) || (voice.length === 1 ? events.at(-1) : undefined);
  const posts = text.map(item => ({
    value: item.guildId + ':' + item.channelId,
    label: '#' + item.channelName + ' in ' + item.guildName + outsideNote(item),
    short: '#' + item.channelName,
    guildId: item.guildId,
    isDefault: item.isDefault,
  }));
  return { events, posts, defaultEvent: event?.value || '' };
}
/** The post channel that goes with an event: one in its server where there is one. */
export function postFor(posts, eventValue) {
  const inServer = posts.filter(item => item.guildId === String(eventValue).split(':')[1]);
  return (inServer.find(item => item.isDefault) || inServer[0] || posts.find(item => item.isDefault) || posts[0])
    ?.value;
}
export function discordArg(value) {
  const [kind, guildId, channelId] = String(value || '').split(':');
  if (kind === 'voice' && guildId && channelId) return { kind, guildId, channelId };
  if (kind === 'external' && guildId) return { kind, guildId };
  return false;
}
export function cardArg(value, { announce, showtime }) {
  const [guildId, channelId] = String(value || '').split(':');
  return guildId && channelId && (announce || showtime)
    ? { guildId, channelId, autoPublish: showtime, announce }
    : null;
}
/** Why someone cannot post a night to Discord, when they can do something about it. */
export function discordReason(targets, { canOpenAccount, canOpenServerSettings, openAccount, openServerSettings }) {
  if (!targets || targets.external?.length || targets.voice?.length) return undefined;
  if (targets.reason === 'unlinked')
    return {
      text: 'Connect your Discord account to post this night to Discord.',
      ...(canOpenAccount?.() ? { action: 'Account settings', run: openAccount } : {}),
    };
  if (targets.reason === 'not-member') return { text: 'Your Discord account isn’t in a server this uburoom posts to.' };
  if (!targets.privileged) return undefined;
  if (targets.reason === 'unconfigured')
    return canOpenServerSettings?.()
      ? {
          text: 'No Discord channels are set up for watch nights yet.',
          action: 'Set up',
          run: openServerSettings,
        }
      : {
          text: 'No Discord channels are set up for watch nights yet. The server owner can add them in Server settings.',
        };
  if (targets.reason === 'unavailable')
    return {
      text: 'The bot can’t use any of the Discord channels set up for watch nights. Check its permissions in Discord.',
    };
  return undefined;
}
