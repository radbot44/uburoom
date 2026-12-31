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
/** 8 PM tonight, when most nights start, or the quarter-hour about an hour from now once that is later. */
export function suggestedStart(now = Date.now()) {
  const evening = nightOf(now);
  evening.setHours(20);
  return new Date(Math.max(evening.getTime(), Math.ceil((now + 60 * 60 * 1000) / QUARTER) * QUARTER));
}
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
/**
 * When a night `ahead` of tonight starts at a clock time ("02:30"). Where the clocks skip that time there is
 * no such start: `at` is the moment after, and `skipped` says so.
 */
export function startAt(clock, ahead, now = Date.now()) {
  const [hours, minutes] = clock.split(':').map(Number);
  const at = onDay(new Date(2000, 0, 1, hours, minutes), ahead, now);
  return { at, skipped: at.getHours() !== hours || at.getMinutes() !== minutes };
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
    ...voice.map(item => ({
      value: 'voice:' + item.guildId + ':' + item.channelId,
      label: item.channelName,
      short: item.channelName,
      guildId: item.guildId,
      guildName: item.guildName,
      outside: item.outside,
      isDefault: item.isDefault,
    })),
    ...external.map(item => ({
      value: 'external:' + item.guildId,
      label: 'No channel, just a link',
      short: item.guildName,
      guildId: item.guildId,
      guildName: item.guildName,
      outside: item.outside,
      isDefault: item.isDefault,
    })),
  ];
  // Voice is the usual home for a night: its Activity link opens uburoom in that channel.
  const event =
    events.find(item => item.isDefault) ||
    (voice.length === 1 ? events[0] : events.length === 1 ? events[0] : undefined);
  const posts = text.map(item => ({
    value: item.guildId + ':' + item.channelId,
    label: '#' + item.channelName,
    short: '#' + item.channelName,
    guildId: item.guildId,
    guildName: item.guildName,
    outside: item.outside,
    isDefault: item.isDefault,
  }));
  return { events, posts, defaultEvent: event?.value || '' };
}
/** Fills a list with a heading for each server and its channels under it, then `rest`. */
export function fillByServer(select, items, rest) {
  const groups = new Map();
  for (const item of items) {
    let group = groups.get(item.guildId);
    if (!group) {
      group = select.ownerDocument.createElement('optgroup');
      group.label = item.guildName + outsideNote(item);
      groups.set(item.guildId, group);
    }
    group.append(new Option(item.label, item.value));
  }
  select.replaceChildren(...groups.values(), ...rest);
}
/** "Event in zoounit": a closed list shows only the channel, so what is above it names the server. */
export function serverLabel(before, items, value, after = '') {
  const server = items.find(item => item.value === value)?.guildName;
  return before + (server ? ' in ' + server : '') + after;
}
/**
 * The post channel that goes with an event: one in its server, or none where that server has none. Without
 * an event it is the usual one.
 */
export function postFor(posts, eventValue) {
  const guildId = String(eventValue || '').split(':')[1],
    offered = guildId ? posts.filter(item => item.guildId === guildId) : posts;
  return (offered.find(item => item.isDefault) || offered[0])?.value || '';
}
/** Where a night is told of in Discord. The servers are named whenever there is more than one to mix up. */
export function discordSummary({ events, posts }, event, post) {
  if (!event && !post) return 'Choose a channel';
  const several = new Set([...events, ...posts].map(item => item.guildId)).size > 1,
    split = !!event && !!post && event.guildId !== post.guildId;
  const named = (item, server) =>
    item.short + (server && item.short !== item.guildName ? ' (' + item.guildName + ')' : '');
  return [
    event && 'Event in ' + named(event, several && (split || !post)),
    post && (event ? 'posts in ' : 'Posts in ') + named(post, several),
  ]
    .filter(Boolean)
    .join(', ');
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
