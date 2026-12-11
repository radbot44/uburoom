/** A library's icon, or Downloads': a folder for local folders, YouTube for YouTube, upload for Uploads. */
export function sectionIcon(section) {
  if (section.source === 'downloads') return 'download';
  if (section.source === 'folder') return 'folder';
  if (section.source === 'uploads') return 'upload';
  if (section.source === 'link') return 'youtube';
  return section.mediaType === 'show' ? 'tv' : 'film';
}

export const libraryKey = ({ id, serverId }) => JSON.stringify([serverId ?? null, id]);

/** Each media server's own mark, shown beside its name on its libraries' cards. */
const SERVER_MARKS = {
  plex: { label: 'Plex', logo: '/assets/plex-icon.png' },
  jellyfin: { label: 'Jellyfin', logo: '/assets/jellyfin-icon.svg' },
  youtube: { label: 'YouTube', logo: '/assets/youtube-icon.svg' },
};
/**
 * Combines Uploads and YouTube (`source: 'link'`) into one unified library tab when both are enabled,
 * preserving the slot of whichever appears first in `sources:` while keeping both backing sections accessible.
 */
export function combineSections(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const upIdx = list.findIndex(s => s?.source === 'uploads');
  const ytIdx = list.findIndex(s => s?.source === 'link');
  if (upIdx < 0 || ytIdx < 0) return list;
  const merged = {
    ...list[upIdx],
    hasYouTube: true,
    linkedYouTube: list[ytIdx],
  };
  const out = [];
  const targetIdx = Math.min(upIdx, ytIdx);
  for (let i = 0; i < list.length; i++) {
    if (i === targetIdx) out.push(merged);
    if (i === upIdx || i === ytIdx) continue;
    out.push(list[i]);
  }
  return out;
}

/**
 * One card per library on Libraries home, described once for the server's first paint and the page's own
 * render: its icon, its name, the source it is on (its mark and name, or the folders source's name), and
 * whether it has a Collections page, which opens from a button on the card.
 * @returns {{id: string, title: string, icon: string, collections: boolean,
 *   source?: {text: string, logo?: string, label?: string}}[]}
 */
function homeCards(items = []) {
  return combineSections(items).map(section => {
    const mark = SERVER_MARKS[section.serverKind];
    const source =
      section.source === 'folder'
        ? { text: section.serverName || 'Local folders' }
        : section.source === 'uploads'
          ? { text: section.hasYouTube ? 'Saved videos & YouTube' : 'Saved videos' }
          : section.source === 'link'
            ? { text: section.serverName || 'YouTube' }
            : mark
              ? { text: section.serverName || mark.label, logo: mark.logo, label: mark.label }
              : undefined;
    return {
      id: section.id,
      title: section.title,
      icon: sectionIcon(section),
      collections: section.collections !== false,
      ...(source ? { source } : {}),
    };
  });
}
/** The synchronization test video's card, shown on Libraries home only in Admin mode. */
const SYNC_CARD = { title: 'Sync test video', icon: 'play', source: { text: 'Admin mode' } };

/** What this browser has downloaded, listed with the libraries: a card on Home and a button beside theirs. */
const DOWNLOADS_CARD = { title: 'Downloads', icon: 'download', source: { text: 'On this device' } };

export { homeCards, SYNC_CARD, DOWNLOADS_CARD };
