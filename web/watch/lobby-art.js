/* The lobby's artwork: the stage's backdrop and the lounge lineup's posters; no playback ownership. */
import * as uburoomIcons from '../icons.js';

// The server names what to show (server/room/view.js, server/room-events.js): a library title,
// a night's own cover, or 'mystery' for the uburoom mark while a lineup is hidden.
const KEPT = 60;
const images = new Map();

function artUrl(art, kind) {
  if (!art || typeof art !== 'object') return undefined;
  const params = new URLSearchParams({ item: art.item, kind, type: art.type || 'movie' });
  if (art.server) params.set('server', art.server);
  // Asked within a room, which is what lets its uploads answer.
  if (art.room) params.set('room', art.room);
  return '/api/watch/library/art?' + params;
}
// One fetch per picture; a failed one is not kept, so it can be tried again.
function load(url, fetchArtwork) {
  if (!images.has(url)) {
    images.set(
      url,
      fetchArtwork(url, new AbortController().signal).then(blob => URL.createObjectURL(blob)),
    );
    images.get(url).catch(() => images.delete(url));
    while (images.size > KEPT) {
      const [oldest, image] = images.entries().next().value;
      images.delete(oldest);
      image.then(href => URL.revokeObjectURL(href)).catch(() => {});
    }
  }
  return images.get(url);
}

/**
 * A 2:3 poster box. `update` takes the title's art hint; an unchanged one keeps the loaded image.
 * @param {Document} doc
 * @param {{fetchArtwork: (path: string, signal: AbortSignal) => Promise<Blob>, icon: string}} options
 */
export function poster(doc, { fetchArtwork, icon }) {
  const box = doc.createElement('div');
  box.className = 'lobby-art';
  box.setAttribute('aria-hidden', 'true');
  let key;
  function update(art) {
    const url = artUrl(art, 'poster');
    if (url === key && box.firstChild) return;
    key = url;
    box.replaceChildren(uburoomIcons.icon(doc, icon));
    if (!url) return;
    load(url, fetchArtwork)
      .then(href => {
        if (key !== url) return;
        const img = doc.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.src = href;
        box.replaceChildren(img);
      })
      .catch(() => {});
  }
  return { element: box, update };
}

/**
 * The stage's backdrop: a night's own cover, else the title's wide art, else its poster blurred. A hidden
 * (Mystery) lineup and a title without pictures leave the stage black.
 * @param {HTMLElement} host
 * @param {{fetchArtwork: (path: string, signal: AbortSignal) => Promise<Blob>}} options
 */
export function backdrop(host, { fetchArtwork }) {
  let key;
  async function firstOf(urls) {
    for (const url of urls.filter(Boolean)) {
      try {
        return { url, href: await load(url, fetchArtwork) };
      } catch {
        /* The next picture down stands in. */
      }
    }
    return undefined;
  }
  return async function update({ art, coverUrl } = {}) {
    const posterUrl = artUrl(art, 'poster');
    const urls = art === 'mystery' ? [] : [coverUrl, artUrl(art, 'backdrop'), posterUrl];
    const next = urls.join(' ');
    if (next === key) return;
    key = next;
    const found = await firstOf(urls);
    if (key !== next) return;
    if (!found) return host.replaceChildren();
    const img = host.ownerDocument.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.src = found.href;
    img.classList.toggle('lobby-backdrop-poster', found.url === posterUrl);
    await img.decode().catch(() => {});
    if (key === next) host.replaceChildren(img);
  };
}
