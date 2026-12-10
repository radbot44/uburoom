/* Lobby row posters for open rooms and upcoming nights; no playback ownership. */
import * as uburoomIcons from '../icons.js';

// The server names what to show (server/room/view.js, server/room-events.js): a library title,
// a night's own cover, or 'mystery' for the uburoom mark while a lineup is hidden.
const MYSTERY = '/assets/branding/uburoom-oomark-brand.svg';
const KEPT = 60;
const images = new Map();

function source({ art, coverUrl }) {
  if (coverUrl) return coverUrl;
  if (!art || typeof art !== 'object') return undefined;
  const params = new URLSearchParams({ item: art.item, kind: 'poster', type: art.type || 'movie' });
  if (art.server) params.set('server', art.server);
  return '/api/watch/library/art?' + params;
}

/**
 * A 2:3 poster box for a lobby row. `update` takes the row's art hint and its night's cover
 * URL; unchanged values keep the loaded image.
 * @param {Document} doc
 * @param {{fetchArtwork: (path: string, signal: AbortSignal) => Promise<Blob>, icon: string}} options
 */
export function lobbyArt(doc, { fetchArtwork, icon }) {
  const box = doc.createElement('div');
  box.className = 'lobby-art';
  box.setAttribute('aria-hidden', 'true');
  let key;
  function fallback() {
    box.classList.remove('lobby-art-mark');
    box.replaceChildren(uburoomIcons.icon(doc, icon));
  }
  function show(url, mark = false) {
    const img = doc.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.src = url;
    box.classList.toggle('lobby-art-mark', mark);
    box.replaceChildren(img);
  }
  function update(hint = {}) {
    const next = hint.art === 'mystery' ? 'mystery' : source(hint) || 'none';
    if (next === key) return;
    key = next;
    if (next === 'mystery') return show(MYSTERY, true);
    fallback();
    if (next === 'none') return;
    if (!images.has(next)) {
      images.set(
        next,
        fetchArtwork(next, new AbortController().signal).then(blob => URL.createObjectURL(blob)),
      );
      images.get(next).catch(() => images.delete(next));
      while (images.size > KEPT) {
        const first = images.keys().next().value;
        images
          .get(first)
          .then(url => URL.revokeObjectURL(url))
          .catch(() => {});
        images.delete(first);
      }
    }
    images
      .get(next)
      .then(url => {
        if (key === next) show(url);
      })
      .catch(() => {});
  }
  return { element: box, update };
}
