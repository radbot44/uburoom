// @ts-check
/* The page's phone and single-column breakpoints. web/watch-layout.js repeats PHONE_LAYOUT for the first
 * paint (it runs before any module); keep the two the same. Stylesheets read body[data-layout='phone'] and
 * body[data-tabs='on']. */
export const PHONE_LAYOUT = '(max-width: 700px), (pointer: coarse) and (max-height: 700px)';
export const SINGLE_COLUMN_LAYOUT = '(max-width: 1100px)';
