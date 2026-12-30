// @ts-check
/**
 * A title as it reads outside the room. Sources put a movie's year first in its subtitle ("1926 · Restored"),
 * so the year moves beside the title and the rest stays as the subtitle.
 * @param {string} title @param {string} [subtitle] @param {number} [year]
 * @returns {{title: string, subtitle: string}}
 */
export function publicTitle(title, subtitle = '', year = undefined) {
  const [first, ...rest] = String(subtitle || '').split(' · ');
  const leading = /^(?:18|19|20|21)\d{2}$/.test(first);
  const shown = leading ? first : year;
  return {
    title: shown && !title.endsWith('(' + shown + ')') ? `${title} (${shown})` : title,
    subtitle: leading ? rest.join(' · ') : String(subtitle || ''),
  };
}
