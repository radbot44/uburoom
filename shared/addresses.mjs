// @ts-check
/**
 * The addresses of the watch page. The default room is the server's own address, the lobby is /lobby and any
 * other room is /<its slug>. Room slugs share the root with uburoom's own pages, so those names are reserved.
 */

/** Where the lobby is when there is a default room. Without one, the lobby is the server's own address. */
export const LOBBY = '/lobby';
/**
 * First parts of an address no room can have: the pages and endpoints the server has, then names kept for
 * pages it may get. A new page at the root needs its name here (tests/addresses.test.js checks the routes).
 */
export const RESERVED = Object.freeze([
  ...['__dev', '__diagnostics', 'account', 'activity', 'api', 'assets', 'auth', 'demo-discord', 'demo-plex'],
  ...['health', 'j', 'join', 'library', 'lobby', 'offline', 'privacy', 'setup', 'setup-readiness', 'shared'],
  ...['styles', 'terms', 'vendor', 'watch'],
  ...['about', 'admin', 'app', 'apps', 'docs', 'download', 'downloads', 'help', 'home', 'login', 'logout'],
  ...['media', 'nights', 'profile', 'queue', 'rooms', 'search', 'server', 'settings', 'sign-in'],
  ...['sign-out', 'signin', 'signout', 'static', 'status', 'support', 'users'],
]);
const reserved = new Set(RESERVED);
const SEGMENT = /^\/([a-z0-9_-]+)$/i;

/** @param {string} slug whether a room can't have it, because a page does */
export const isReserved = slug => reserved.has(slug.toLowerCase());
/**
 * The room an address names: its slug, or its ID.
 * @param {string} pathname @returns {string | undefined}
 */
export function roomInPath(pathname) {
  const name = SEGMENT.exec(pathname)?.[1].toLowerCase();
  return name && !reserved.has(name) ? name : undefined;
}
/**
 * A room's address. A slug saved before its name was reserved gives way to the room's ID.
 * @param {{id?: string, slug?: string | null}} room @param {string} [defaultRoomId]
 */
export function roomPath({ id, slug }, defaultRoomId) {
  if (id && id === defaultRoomId) return '/';
  return '/' + encodeURIComponent((slug && !isReserved(slug) ? slug : id) || '');
}
/** @param {string} [defaultRoomId] */
export const lobbyPath = defaultRoomId => (defaultRoomId ? LOBBY : '/');

/** Where a sign-in may send the browser afterwards: only this server's own pages. */
const RETURN_TARGETS = [
  /^\/auth\/native#[a-f0-9]{64}$/,
  /^\/watch\?room=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
  // An invite or room link can name one of the room's nights (?n=).
  /^\/(?:join\/[a-z]{6}-[a-z]{6})?(?:\?n=[\w-]{8})?$/,
  /^\/lobby$/,
];
/** @param {string | null | undefined} target @returns {string | undefined} */
export function safeReturn(target) {
  if (!target) return undefined;
  if (RETURN_TARGETS.some(pattern => pattern.test(target))) return target;
  return roomInPath(target.replace(/\?n=[\w-]{8}$/, '')) ? target : undefined;
}
