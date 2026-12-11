/* Self-hosted uburoom house-style silhouette icons + Tabler outline icons (MIT) + original monochrome oomark.
 * Add SVGs to this distributed pack according to AGENTS.md and docs/design-guide.md.
 * Upstream Tabler icons: https://github.com/tabler/tabler-icons/tree/main/icons/outline
 * No runtime CDN, fonts, build-time icon dependency, or externally fetched icon imagery.
 */
const aliases = Object.freeze({
  home: 'home',
  sun: 'sun',
  moon: 'moon',
  libraryCards: 'columns-2',
  libraryList: 'list-details',
  libraryPosters: 'border-all',
  media: 'video',
  film: 'movie',
  tv: 'device-tv',
  filter: 'filter-2',
  sort: 'sort-descending',
  queue: 'playlist-add',
  shuffle: 'arrows-shuffle',
  search: 'search',
  admin: 'shield-check',
  chevron: 'chevron-down',
  check: 'check',
  copy: 'copy',
  close: 'x',
  play: 'player-play',
  pause: 'player-pause',
  start: 'player-skip-back',
  end: 'player-skip-forward',
  back: 'rewind-backward-15',
  forward: 'rewind-forward-15',
  zoom: 'search',
  fullscreen: 'maximize',
  fullscreenExit: 'minimize',
  captions: 'subtitles',
  pip: 'picture-in-picture',
  theater: 'rectangle',
  drawer: 'layout-sidebar-right',
  plus: 'plus',
  up: 'arrow-up',
  down: 'arrow-down',
  left: 'arrow-left',
  right: 'arrow-right',
  open: 'external-link',
  lock: 'lock',
  users: 'users',
  reopen: 'history',
  refresh: 'refresh',
  login: 'login',
  logout: 'logout',
  website: 'world',
  creator: 'crown',
  host: 'chair-director',
  settings: 'settings',
  sparkle: 'sparkles',
  sparkles: 'sparkles',
  calendar: 'calendar-event',
  'calendar-event': 'calendar-event',
  clock: 'clock',
  upload: 'upload',
  youtube: 'brand-youtube',
});
const glyphs = Object.freeze({
  'brand-youtube': [
    ['path', { d: 'M2 8a4 4 0 0 1 4 -4h12a4 4 0 0 1 4 4v8a4 4 0 0 1 -4 4h-12a4 4 0 0 1 -4 -4v-8z' }],
    ['path', { d: 'M10 9l5 3l-5 3z' }],
  ],
  check: [['path', { d: 'M5 12l5 5l10 -10' }]],
  copy: [
    [
      'path',
      {
        d: 'M7 9.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667l0 -8.666',
      },
    ],
    ['path', { d: 'M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1' }],
  ],
  home: [
    ['path', { d: 'M5 12l-2 0l9 -9l9 9l-2 0' }],
    ['path', { d: 'M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-7' }],
    ['path', { d: 'M9 21v-6a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v6' }],
  ],
  lock: [
    ['path', { d: 'M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6' }],
    ['path', { d: 'M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0' }],
    ['path', { d: 'M8 11v-4a4 4 0 1 1 8 0v4' }],
  ],
  login: [
    ['path', { d: 'M15 8v-2a2 2 0 0 0 -2 -2h-7a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h7a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M21 12h-13l3 -3' }],
    ['path', { d: 'M11 15l-3 -3' }],
  ],
  logout: [
    ['path', { d: 'M14 8v-2a2 2 0 0 0 -2 -2h-7a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h7a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M9 12h12l-3 -3' }],
    ['path', { d: 'M18 15l3 -3' }],
  ],
  moon: [['path', { d: 'M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454l0 .008' }]],
  plus: [
    ['path', { d: 'M12 5l0 14' }],
    ['path', { d: 'M5 12l14 0' }],
  ],
  refresh: [
    ['path', { d: 'M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4' }],
    ['path', { d: 'M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4' }],
  ],
  search: [
    ['path', { d: 'M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0' }],
    ['path', { d: 'M21 21l-6 -6' }],
  ],
  settings: [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M14.43 4.85 A7.55 7.55 0 0 1 16.98 6.32 L18.87 5.54 A0.95 0.95 0 0 1 20.05 5.95 L21.27 8.05 A0.95 0.95 0 0 1 21.02 9.28 L19.4 10.53 A7.55 7.55 0 0 1 19.4 13.47 L21.02 14.72 A0.95 0.95 0 0 1 21.27 15.95 L20.05 18.05 A0.95 0.95 0 0 1 18.87 18.46 L16.98 17.68 A7.55 7.55 0 0 1 14.43 19.15 L14.16 21.17 A0.95 0.95 0 0 1 13.22 22 H10.78 A0.95 0.95 0 0 1 9.84 21.17 L9.57 19.15 A7.55 7.55 0 0 1 7.02 17.68 L5.13 18.46 A0.95 0.95 0 0 1 3.95 18.05 L2.73 15.95 A0.95 0.95 0 0 1 2.98 14.72 L4.6 13.47 A7.55 7.55 0 0 1 4.6 10.53 L2.98 9.28 A0.95 0.95 0 0 1 2.73 8.05 L3.95 5.95 A0.95 0.95 0 0 1 5.13 5.54 L7.02 6.32 A7.55 7.55 0 0 1 9.57 4.85 L9.84 2.83 A0.95 0.95 0 0 1 10.78 2 H13.22 A0.95 0.95 0 0 1 14.16 2.83 Z M12 15.85 A3.85 3.85 0 1 0 8.15 12 A3.85 3.85 0 0 0 12 15.85 Z',
      },
    ],
  ],
  sun: [
    ['path', { d: 'M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0' }],
    ['path', { d: 'M3 12h1m8 -9v1m8 8h1m-9 8v1m-6.4 -15.4l.7 .7m12.1 -.7l-.7 .7m0 11.4l.7 .7m-12.1 -.7l-.7 .7' }],
  ],
  users: [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M8.9 3.55 A4.15 4.15 0 1 1 4.75 7.7 A4.15 4.15 0 0 1 8.9 3.55 Z M5.78 13 H12.03 A3.78 3.78 0 0 1 15.8 16.77 V18.75 A1.8 1.8 0 0 1 14 20.55 H3.8 A1.8 1.8 0 0 1 2 18.75 V16.77 A3.78 3.78 0 0 1 5.77 13 Z M16.1 4.65 A3.5 3.5 0 1 1 13.41 10.39 A5.25 5.25 0 0 0 13.71 5.59 A3.5 3.5 0 0 1 16.1 4.65 Z M16.52 13 H18.68 A3.32 3.32 0 0 1 22 16.32 V18.05 A1.6 1.6 0 0 1 20.4 19.65 H16.89 A2.2 2.2 0 0 0 16.9 19.45 V16.78 A4.88 4.88 0 0 0 15.35 13.21 A3.32 3.32 0 0 1 16.52 13 Z',
      },
    ],
  ],
  oomark: [
    [
      'circle',
      {
        cx: '618.4600',
        cy: '634.4500',
        r: '48.3813',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '35.3374',
      },
    ],
    [
      'circle',
      {
        cx: '737.3500',
        cy: '634.4500',
        r: '48.3813',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '35.3374',
      },
    ],
    [
      'line',
      {
        x1: '601.9475',
        x2: '753.8625',
        y1: '743.0031',
        y2: '743.0031',
        stroke: 'currentColor',
        'stroke-width': '53.0061',
        'stroke-linecap': 'butt',
      },
    ],
  ],
  'adjustments-horizontal': [
    ['path', { d: 'M12 6a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
    ['path', { d: 'M4 6l8 0' }],
    ['path', { d: 'M16 6l4 0' }],
    ['path', { d: 'M6 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
    ['path', { d: 'M4 12l2 0' }],
    ['path', { d: 'M10 12l10 0' }],
    ['path', { d: 'M15 18a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
    ['path', { d: 'M4 18l11 0' }],
    ['path', { d: 'M19 18l1 0' }],
  ],
  'arrow-down': [
    ['path', { d: 'M12 5l0 14' }],
    ['path', { d: 'M18 13l-6 6' }],
    ['path', { d: 'M6 13l6 6' }],
  ],
  'arrow-left': [
    ['path', { d: 'M5 12l14 0' }],
    ['path', { d: 'M5 12l6 6' }],
    ['path', { d: 'M5 12l6 -6' }],
  ],
  'arrow-right': [
    ['path', { d: 'M5 12l14 0' }],
    ['path', { d: 'M13 18l6 -6' }],
    ['path', { d: 'M13 6l6 6' }],
  ],
  'arrow-up': [
    ['path', { d: 'M12 5l0 14' }],
    ['path', { d: 'M18 11l-6 -6' }],
    ['path', { d: 'M6 11l6 -6' }],
  ],
  'arrow-bar-to-up': [
    ['path', { d: 'M12 10l0 10' }],
    ['path', { d: 'M12 10l4 4' }],
    ['path', { d: 'M12 10l-4 4' }],
    ['path', { d: 'M4 4l16 0' }],
  ],
  'arrows-shuffle': [
    ['path', { d: 'M18 4l3 3l-3 3' }],
    ['path', { d: 'M18 20l3 -3l-3 -3' }],
    ['path', { d: 'M3 7h3a5 5 0 0 1 5 5a5 5 0 0 0 5 5h5' }],
    ['path', { d: 'M21 7h-5a4.978 4.978 0 0 0 -3 1m-4 8a4.984 4.984 0 0 1 -3 1h-3' }],
  ],
  'border-all': [
    ['path', { d: 'M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12' }],
    ['path', { d: 'M4 12l16 0' }],
    ['path', { d: 'M12 4l0 16' }],
  ],
  'chair-director': [
    ['path', { d: 'M6 21l12 -9' }],
    ['path', { d: 'M6 12l12 9' }],
    ['path', { d: 'M5 12h14' }],
    ['path', { d: 'M6 3v9' }],
    ['path', { d: 'M18 3v9' }],
    ['path', { d: 'M6 8h12' }],
    ['path', { d: 'M6 5h12' }],
  ],
  'chevron-down': [['path', { d: 'M6 9l6 6l6 -6' }]],
  'columns-2': [
    ['path', { d: 'M3 4a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v16a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1v-16' }],
    ['path', { d: 'M12 3v18' }],
  ],
  crown: [['path', { d: 'M12 6l4 6l5 -4l-2 10h-14l-2 -10l5 4l4 -6' }]],
  'device-tv': [
    ['path', { d: 'M3 9a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2l0 -9' }],
    ['path', { d: 'M16 3l-4 4l-4 -4' }],
  ],
  door: [
    ['path', { d: 'M14 12v.01' }],
    ['path', { d: 'M3 21h18' }],
    ['path', { d: 'M6 21v-16a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v16' }],
  ],
  'external-link': [
    ['path', { d: 'M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6' }],
    ['path', { d: 'M11 13l9 -9' }],
    ['path', { d: 'M15 4h5v5' }],
  ],
  'filter-2': [
    ['path', { d: 'M4 6h16' }],
    ['path', { d: 'M6 12h12' }],
    ['path', { d: 'M9 18h6' }],
  ],
  history: [
    ['path', { d: 'M12 8l0 4l2 2' }],
    ['path', { d: 'M3.05 11a9 9 0 1 1 .5 4m-.5 5v-5h5' }],
  ],
  karate: [
    ['path', { d: 'M3 9l4.5 1l3 2.5' }],
    ['path', { d: 'M13 21v-8l3 -5.5' }],
    ['path', { d: 'M8 4.5l4 2l4 1l4 3.5l-2 3.5' }],
    ['path', { d: 'M15.007 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
  ],
  'layout-sidebar-right': [
    ['path', { d: 'M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12' }],
    ['path', { d: 'M15 4l0 16' }],
  ],
  'list-details': [
    ['path', { d: 'M13 5h8' }],
    ['path', { d: 'M13 9h5' }],
    ['path', { d: 'M13 15h8' }],
    ['path', { d: 'M13 19h5' }],
    ['path', { d: 'M3 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M3 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
  ],
  maximize: [
    ['path', { d: 'M4 8v-2a2 2 0 0 1 2 -2h2' }],
    ['path', { d: 'M4 16v2a2 2 0 0 0 2 2h2' }],
    ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v2' }],
    ['path', { d: 'M16 20h2a2 2 0 0 0 2 -2v-2' }],
  ],
  minimize: [
    ['path', { d: 'M15 19v-2a2 2 0 0 1 2 -2h2' }],
    ['path', { d: 'M15 5v2a2 2 0 0 0 2 2h2' }],
    ['path', { d: 'M5 15h2a2 2 0 0 1 2 2v2' }],
    ['path', { d: 'M5 9h2a2 2 0 0 0 2 -2v-2' }],
  ],
  movie: [
    ['path', { d: 'M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12' }],
    ['path', { d: 'M8 4l0 16' }],
    ['path', { d: 'M16 4l0 16' }],
    ['path', { d: 'M4 8l4 0' }],
    ['path', { d: 'M4 16l4 0' }],
    ['path', { d: 'M4 12l16 0' }],
    ['path', { d: 'M16 8l4 0' }],
    ['path', { d: 'M16 16l4 0' }],
  ],
  'photo-video': [
    ['path', { d: 'M9 15h-3a3 3 0 0 1 -3 -3v-6a3 3 0 0 1 3 -3h6a3 3 0 0 1 3 3v3' }],
    ['path', { d: 'M9 12a3 3 0 0 1 3 -3h6a3 3 0 0 1 3 3v6a3 3 0 0 1 -3 3h-6a3 3 0 0 1 -3 -3l0 -6' }],
    ['path', { d: 'M3 12l2.296 -2.296a2.41 2.41 0 0 1 3.408 0l.296 .296' }],
    ['path', { d: 'M14 13.5v3l2.5 -1.5l-2.5 -1.5' }],
    ['path', { d: 'M7 6v.01' }],
  ],
  'picture-in-picture': [
    ['path', { d: 'M11 19h-6a2 2 0 0 1 -2 -2v-10a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v4' }],
    ['path', { d: 'M15 14a1 1 0 0 1 1 -1h5a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1z' }],
  ],
  'player-pause': [
    ['path', { d: 'M6 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12' }],
    ['path', { d: 'M14 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12' }],
  ],
  'player-play': [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M3.8 5.09 A1.75 1.75 0 0 1 6.41 3.57 L18.69 10.47 A1.75 1.75 0 0 1 18.69 13.53 L6.41 20.43 A1.75 1.75 0 0 1 3.8 18.91 Z',
      },
    ],
  ],
  'player-skip-back': [
    ['path', { d: 'M20 5v14l-12 -7l12 -7' }],
    ['path', { d: 'M4 5l0 14' }],
  ],
  'player-skip-forward': [
    ['path', { d: 'M4 5v14l12 -7l-12 -7' }],
    ['path', { d: 'M20 5l0 14' }],
  ],
  'playlist-add': [
    ['path', { d: 'M19 8h-14' }],
    ['path', { d: 'M5 12h9' }],
    ['path', { d: 'M11 16h-6' }],
    ['path', { d: 'M15 16h6' }],
    ['path', { d: 'M18 13v6' }],
  ],
  rectangle: [['path', { d: 'M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10' }]],
  'rewind-backward-15': [
    ['path', { d: 'M8 20h2a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2v-3h3' }],
    ['path', { d: 'M15 18a6 6 0 1 0 0 -12h-11' }],
    ['path', { d: 'M5 14v6' }],
    ['path', { d: 'M7 9l-3 -3l3 -3' }],
  ],
  'rewind-backward-30': [
    ['path', { d: 'M19.007 16.466a6 6 0 0 0 -4.007 -10.466h-11' }],
    ['path', { d: 'M12 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M6 14h1.5a1.5 1.5 0 0 1 0 3h-.5h.5a1.5 1.5 0 0 1 0 3h-1.5' }],
    ['path', { d: 'M7 9l-3 -3l3 -3' }],
  ],
  'rewind-backward-60': [
    ['path', { d: 'M19.007 16.466a6 6 0 0 0 -4.007 -10.466h-11' }],
    ['path', { d: 'M7 9l-3 -3l3 -3' }],
    ['path', { d: 'M12 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M9 14h-2a1 1 0 0 0 -1 1v4a1 1 0 0 0 1 1h1a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2' }],
  ],
  'rewind-forward-15': [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M18.69 6.86 A9.15 9.15 0 1 1 11.83 3.95 L10.93 3.13 A0.92 0.92 0 0 1 12.17 1.77 L14.97 4.32 A0.92 0.92 0 0 1 14.97 5.68 L12.17 8.23 A0.92 0.92 0 0 1 10.93 6.87 L11.83 6.05 A7.05 7.05 0 1 0 17.16 8.29 A1.05 1.05 0 0 1 18.69 6.86 Z M10.46 10.35 V15.85 A0.76 0.76 0 0 1 8.94 15.85 V11.79 L8.67 11.98 A0.72 0.72 0 0 1 7.83 10.82 L9.08 9.91 A0.76 0.76 0 0 1 10.46 10.35 Z M12.35 9.63 H15.15 A0.72 0.72 0 0 1 15.15 11.07 H13.07 V11.93 H13.8 A2.32 2.32 0 1 1 11.9 15.58 A0.72 0.72 0 0 1 13.08 14.75 A0.88 0.88 0 1 0 13.8 13.37 H12.35 A0.72 0.72 0 0 1 11.63 12.65 V10.35 A0.72 0.72 0 0 1 12.35 9.63 Z',
      },
    ],
  ],
  'rewind-forward-30': [
    ['path', { d: 'M5.007 16.478a6 6 0 0 1 3.993 -10.478h11' }],
    ['path', { d: 'M15 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M17 9l3 -3l-3 -3' }],
    ['path', { d: 'M9 14h1.5a1.5 1.5 0 0 1 0 3h-.5h.5a1.5 1.5 0 0 1 0 3h-1.5' }],
  ],
  'rewind-forward-60': [
    ['path', { d: 'M5.007 16.478a6 6 0 0 1 3.993 -10.478h11' }],
    ['path', { d: 'M15 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M17 9l3 -3l-3 -3' }],
    ['path', { d: 'M12 14h-2a1 1 0 0 0 -1 1v4a1 1 0 0 0 1 1h1a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2' }],
  ],
  'shield-check': [
    [
      'path',
      {
        d: 'M11.46 20.846a12 12 0 0 1 -7.96 -14.846a12 12 0 0 0 8.5 -3a12 12 0 0 0 8.5 3a12 12 0 0 1 -.09 7.06',
      },
    ],
    ['path', { d: 'M15 19l2 2l4 -4' }],
  ],
  'sort-descending': [
    ['path', { d: 'M4 6l9 0' }],
    ['path', { d: 'M4 12l7 0' }],
    ['path', { d: 'M4 18l7 0' }],
    ['path', { d: 'M15 15l3 3l3 -3' }],
    ['path', { d: 'M18 6l0 12' }],
  ],
  sparkles: [
    [
      'path',
      {
        d: 'M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6',
      },
    ],
  ],
  'thumb-up': [
    [
      'path',
      {
        d: 'M7 11v8a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-7a1 1 0 0 1 1 -1h3a4 4 0 0 0 4 -4v-1a2 2 0 0 1 4 0v5h3a2 2 0 0 1 2 2l-1 5a2 3 0 0 1 -2 2h-7a3 3 0 0 1 -3 -3',
      },
    ],
  ],
  'thumb-down': [
    [
      'path',
      {
        d: 'M7 13v-8a1 1 0 0 0 -1 -1h-2a1 1 0 0 0 -1 1v7a1 1 0 0 0 1 1h3a4 4 0 0 1 4 4v1a2 2 0 0 0 4 0v-5h3a2 2 0 0 0 2 -2l-1 -5a2 3 0 0 0 -2 -2h-7a3 3 0 0 0 -3 3',
      },
    ],
  ],
  user: [
    ['path', { d: 'M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0' }],
    ['path', { d: 'M6 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2' }],
  ],
  volume: [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M2 9.5 A1.4 1.4 0 0 1 3.4 8.1 H5.61 A0.7 0.7 0 0 0 6.04 7.95 L9.93 4.92 A1.25 1.25 0 0 1 11.95 5.91 V18.09 A1.25 1.25 0 0 1 9.93 19.08 L6.04 16.05 A0.7 0.7 0 0 0 5.61 15.9 H3.4 A1.4 1.4 0 0 1 2 14.5 Z M16.08 8.16 A5.97 5.97 0 0 1 16.08 15.84 A1.02 1.02 0 0 1 14.51 14.52 A3.93 3.93 0 0 0 14.51 9.48 A1.02 1.02 0 0 1 16.08 8.16 Z M18.23 4.78 A9.88 9.88 0 0 1 18.23 19.22 A1.02 1.02 0 0 1 16.84 17.72 A7.82 7.82 0 0 0 16.84 6.28 A1.02 1.02 0 0 1 18.23 4.78 Z',
      },
    ],
  ],
  'volume-2': [
    ['path', { d: 'M15 8a5 5 0 0 1 0 8' }],
    [
      'path',
      {
        d: 'M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5',
      },
    ],
  ],
  'volume-4': [
    [
      'path',
      {
        d: 'M9.5 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5',
      },
    ],
  ],
  'volume-off': [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M2 9.5 A1.4 1.4 0 0 1 3.4 8.1 H5.61 A0.7 0.7 0 0 0 6.04 7.95 L6.14 7.88 L2.33 4.07 A1.23 1.23 0 0 1 4.07 2.33 L21.67 19.93 A1.23 1.23 0 0 1 19.93 21.67 L17.74 19.48 A1.02 1.02 0 0 1 16.53 18.27 L11.95 13.69 V18.09 A1.25 1.25 0 0 1 9.93 19.08 L6.04 16.05 A0.7 0.7 0 0 0 5.61 15.9 H3.4 A1.4 1.4 0 0 1 2 14.5 Z M9.68 5.12 L9.93 4.92 A1.25 1.25 0 0 1 11.95 5.91 V7.38 Z M16.08 8.16 A5.97 5.97 0 0 1 17.41 12.85 L15.17 10.6 A3.93 3.93 0 0 0 14.51 9.48 A1.02 1.02 0 0 1 16.08 8.16 Z M18.23 4.78 A9.88 9.88 0 0 1 20.54 15.97 L18.95 14.38 A7.82 7.82 0 0 0 16.84 6.28 A1.02 1.02 0 0 1 18.23 4.78 Z',
      },
    ],
  ],
  world: [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0' }],
    ['path', { d: 'M3.6 9h16.8' }],
    ['path', { d: 'M3.6 15h16.8' }],
    ['path', { d: 'M11.5 3a17 17 0 0 0 0 18' }],
    ['path', { d: 'M12.5 3a17 17 0 0 1 0 18' }],
  ],
  x: [
    ['path', { d: 'M18 6l-12 12' }],
    ['path', { d: 'M6 6l12 12' }],
  ],
  bell: [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M12 2 A1.85 1.85 0 0 1 13.5 4.93 A5.98 5.98 0 0 1 18.5 10.82 V12.5 A3.6 3.6 0 0 0 20.4 15.67 V15.8 A1.17 1.17 0 0 1 19.82 18 H4.18 A1.17 1.17 0 0 1 3.6 15.8 V15.67 A3.6 3.6 0 0 0 5.5 12.5 V10.82 A5.98 5.98 0 0 1 10.5 4.93 A1.85 1.85 0 0 1 12 2 Z M12 4.7 A0.85 0.85 0 1 0 11.15 3.85 A0.85 0.85 0 0 0 12 4.7 Z M14.95 19 A2.95 2.95 0 0 1 9.05 19 Z',
      },
    ],
  ],
  'bell-off': [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M12 2 A1.85 1.85 0 0 1 13.5 4.93 A5.98 5.98 0 0 1 18.5 10.82 V12.5 A3.6 3.6 0 0 0 19.2 14.63 L9.69 5.12 A5.98 5.98 0 0 1 10.5 4.93 A1.85 1.85 0 0 1 12 2 Z M12 4.7 A0.85 0.85 0 1 0 11.15 3.85 A0.85 0.85 0 0 0 12 4.7 Z M5.5 12.5 V10.82 A5.98 5.98 0 0 1 6.23 7.97 L2.33 4.07 A1.23 1.23 0 0 1 4.07 2.33 L21.67 19.93 A1.23 1.23 0 0 1 19.93 21.67 L16.26 18 H4.18 A1.17 1.17 0 0 1 3.6 15.8 V15.67 A3.6 3.6 0 0 0 5.5 12.5 Z M14.95 19 A2.95 2.95 0 0 1 9.05 19 Z',
      },
    ],
  ],
  subtitles: [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M5.25 5.5 H18.75 A3 3 0 0 1 21.75 8.5 V15.5 A3 3 0 0 1 18.75 18.5 H5.25 A3 3 0 0 1 2.25 15.5 V8.5 A3 3 0 0 1 5.25 5.5 Z M12.4 8.75 H6.1 A1.1 1.1 0 0 0 6.1 10.95 H12.4 A1.1 1.1 0 0 0 12.4 8.75 Z M17.9 8.75 H16.1 A1.1 1.1 0 0 0 16.1 10.95 H17.9 A1.1 1.1 0 0 0 17.9 8.75 Z M7.9 13.05 H6.1 A1.1 1.1 0 0 0 6.1 15.25 H7.9 A1.1 1.1 0 0 0 7.9 13.05 Z M17.9 13.05 H11.6 A1.1 1.1 0 0 0 11.6 15.25 H17.9 A1.1 1.1 0 0 0 17.9 13.05 Z',
      },
    ],
  ],
  'subtitles-off': [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M10.07 5.5 H18.75 A3 3 0 0 1 21.75 8.5 V15.5 A3 3 0 0 1 21.43 16.86 L18.97 14.4 A1.1 1.1 0 0 0 17.9 13.05 H17.62 Z M16.76 18.5 H5.25 A3 3 0 0 1 2.25 15.5 V8.5 A3 3 0 0 1 4.02 5.76 L2.33 4.07 A1.23 1.23 0 0 1 4.07 2.33 L21.67 19.93 A1.23 1.23 0 0 1 19.93 21.67 Z M7.01 8.75 H6.1 A1.1 1.1 0 0 0 6.1 10.95 H9.21 Z M17.9 8.75 H16.1 A1.1 1.1 0 0 0 16.1 10.95 H17.9 A1.1 1.1 0 0 0 17.9 8.75 Z M7.9 13.05 H6.1 A1.1 1.1 0 0 0 6.1 15.25 H7.9 A1.1 1.1 0 0 0 7.9 13.05 Z M11.6 15.25 H13.51 L11.34 13.08 A1.1 1.1 0 0 0 11.6 15.25 Z',
      },
    ],
  ],
  'layout-grid': [
    ['path', { d: 'M4 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M14 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M4 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M14 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
  ],
  wifi: [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
    ['path', { d: 'M6.343 12.343a8 8 0 0 1 11.314 0' }],
    ['path', { d: 'M3.515 9.515c4.686 -4.687 12.284 -4.687 17 0' }],
  ],
  'wifi-off': [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
    ['path', { d: 'M6.343 12.343a7.963 7.963 0 0 1 3.864 -2.14m4.163 .155a7.965 7.965 0 0 1 3.287 2' }],
    ['path', { d: 'M3.515 9.515a12 12 0 0 1 3.544 -2.455m3.101 -.92a12 12 0 0 1 10.325 3.374' }],
    ['path', { d: 'M3 3l18 18' }],
  ],
  'wifi-0': [['path', { d: 'M12 18l.01 0' }]],
  'wifi-1': [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
  ],
  'wifi-2': [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
    ['path', { d: 'M6.343 12.343a8 8 0 0 1 11.314 0' }],
  ],
  'player-track-next': [
    ['path', { d: 'M3 5v14l8 -7l-8 -7' }],
    ['path', { d: 'M14 5v14l8 -7l-8 -7' }],
  ],
  'player-track-prev': [
    ['path', { d: 'M21 5v14l-8 -7l8 -7' }],
    ['path', { d: 'M10 5v14l-8 -7l8 -7' }],
  ],
  'rotate-clockwise': [['path', { d: 'M4.05 11a8 8 0 1 1 .5 4m-.5 5v-5h5' }]],
  'loader-2': [['path', { d: 'M12 3a9 9 0 1 0 9 9' }]],
  'loader-4': [
    [
      'path',
      {
        d: 'M12 21v-3m6.36 .36l-2.12 -2.12m4.76 -4.24h-3m.36 -6.36l-2.12 2.12m-4.24 -4.76v3m-6.36 -.36l2.12 2.12m-3.76 4.24h2m1 4.95l.71 -.71',
      },
    ],
  ],
  video: [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M4.4 6.25 H13.35 A2.4 2.4 0 0 1 15.75 8.65 V15.35 A2.4 2.4 0 0 1 13.35 17.75 H4.4 A2.4 2.4 0 0 1 2 15.35 V8.65 A2.4 2.4 0 0 1 4.4 6.25 Z M8.9 14.8 A2.8 2.8 0 1 0 6.1 12 A2.8 2.8 0 0 0 8.9 14.8 Z M16.85 9.36 A0.35 0.35 0 0 1 17.04 9.05 L20.62 7.21 A0.95 0.95 0 0 1 22 8.06 V15.94 A0.95 0.95 0 0 1 20.62 16.79 L17.04 14.95 A0.35 0.35 0 0 1 16.85 14.64 Z',
      },
    ],
  ],
  'armchair-2': [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M7.55 2.5 H16.45 A2.7 2.7 0 0 1 19.15 5.2 V7.37 A3.5 3.5 0 0 0 16.24 12 H7.76 A3.5 3.5 0 0 0 4.85 7.37 V5.2 A2.7 2.7 0 0 1 7.55 2.5 Z M7.55 13 H16.45 A1.2 1.2 0 0 1 17.65 14.2 V15.55 A1.2 1.2 0 0 1 16.45 16.75 H7.55 A1.2 1.2 0 0 1 6.35 15.55 V14.2 A1.2 1.2 0 0 1 7.55 13 Z M4.45 8.4 A2.45 2.45 0 0 1 6.61 12 A1.35 1.35 0 0 0 5.35 13.35 V16.4 A1.35 1.35 0 0 0 6.7 17.75 H17.3 A1.35 1.35 0 0 0 18.65 16.4 V13.35 A1.35 1.35 0 0 0 17.39 12 A2.45 2.45 0 1 1 20.6 13.06 V18.45 A1.2 1.2 0 0 1 19.4 19.65 H19.15 V20.65 A0.85 0.85 0 0 1 18.3 21.5 H18 A0.85 0.85 0 0 1 17.15 20.65 V19.65 H6.85 V20.65 A0.85 0.85 0 0 1 6 21.5 H5.7 A0.85 0.85 0 0 1 4.85 20.65 V19.65 H4.6 A1.2 1.2 0 0 1 3.4 18.45 V13.06 A2.45 2.45 0 0 1 4.45 8.4 Z',
      },
    ],
  ],
  'alert-triangle': [
    ['path', { d: 'M12 9v4' }],
    [
      'path',
      {
        d: 'M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0',
      },
    ],
    ['path', { d: 'M12 16h.01' }],
  ],
  edit: [
    ['path', { d: 'M7 7h-1a2 2 0 0 0 -2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2 -2v-1' }],
    ['path', { d: 'M20.385 6.585a2.1 2.1 0 0 0 -2.97 -2.97l-8.415 8.385v3h3l8.385 -8.415' }],
    ['path', { d: 'M16 5l3 3' }],
  ],
  trash: [
    ['path', { d: 'M4 7l16 0' }],
    ['path', { d: 'M10 11l0 6' }],
    ['path', { d: 'M14 11l0 6' }],
    ['path', { d: 'M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12' }],
    ['path', { d: 'M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3' }],
  ],
  download: [
    ['path', { d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M7 11l5 5l5 -5' }],
    ['path', { d: 'M12 4l0 12' }],
  ],
  upload: [
    ['path', { d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M7 9l5 -5l5 5' }],
    ['path', { d: 'M12 4l0 12' }],
  ],
  'arrow-back-up': [
    ['path', { d: 'M9 14l-4 -4l4 -4' }],
    ['path', { d: 'M5 10h11a4 4 0 1 1 0 8h-1' }],
  ],
  share: [
    ['path', { d: 'M3 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0' }],
    ['path', { d: 'M15 6a3 3 0 1 0 6 0a3 3 0 1 0 -6 0' }],
    ['path', { d: 'M15 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0' }],
    ['path', { d: 'M8.7 10.7l6.6 -3.4' }],
    ['path', { d: 'M8.7 13.3l6.6 3.4' }],
  ],
  'info-circle': [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0' }],
    ['path', { d: 'M12 9h.01' }],
    ['path', { d: 'M11 12h1v4h1' }],
  ],
  dots: [
    ['path', { d: 'M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
  ],
  'chevron-right': [['path', { d: 'M9 6l6 6l-6 6' }]],
  target: [
    ['path', { d: 'M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M7 12a5 5 0 1 0 10 0a5 5 0 1 0 -10 0' }],
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0' }],
  ],
  'chart-bar': [
    ['path', { d: 'M3 13a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -6' }],
    ['path', { d: 'M15 9a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v10a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -10' }],
    ['path', { d: 'M9 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v14a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -14' }],
    ['path', { d: 'M4 20h14' }],
  ],
  'user-question': [
    ['path', { d: 'M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0' }],
    ['path', { d: 'M6 21v-2a4 4 0 0 1 4 -4h3.5' }],
    ['path', { d: 'M19 22v.01' }],
    ['path', { d: 'M19 19a2.003 2.003 0 0 0 .914 -3.782a1.98 1.98 0 0 0 -2.414 .483' }],
  ],
  'calendar-event': [
    [
      'path',
      {
        fill: 'currentColor',
        stroke: 'none',
        'fill-rule': 'evenodd',
        d: 'M7.75 2.5 A0.95 0.95 0 0 1 8.7 3.45 V5.8 A0.95 0.95 0 0 1 6.8 5.8 V3.45 A0.95 0.95 0 0 1 7.75 2.5 Z M16.25 2.5 A0.95 0.95 0 0 1 17.2 3.45 V5.8 A0.95 0.95 0 0 1 15.3 5.8 V3.45 A0.95 0.95 0 0 1 16.25 2.5 Z M9.7 4.4 H14.3 V5.8 A1.95 1.95 0 0 0 18.2 5.8 V4.4 A2.35 2.35 0 0 1 20.55 6.75 V9.1 H3.45 V6.75 A2.35 2.35 0 0 1 5.8 4.4 V5.8 A1.95 1.95 0 0 0 9.7 5.8 Z M3.45 10.1 H20.55 V19.1 A2.4 2.4 0 0 1 18.15 21.5 H5.85 A2.4 2.4 0 0 1 3.45 19.1 Z M12.32 12.71 A0.32 0.32 0 0 0 11.68 12.71 A3.27 3.27 0 0 1 8.91 15.48 A0.32 0.32 0 0 0 8.91 16.12 A3.27 3.27 0 0 1 11.68 18.89 A0.32 0.32 0 0 0 12.32 18.89 A3.27 3.27 0 0 1 15.09 16.12 A0.32 0.32 0 0 0 15.09 15.48 A3.27 3.27 0 0 1 12.32 12.71 Z',
      },
    ],
  ],
  clock: [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0' }],
    ['path', { d: 'M12 7v5l3 3' }],
  ],
  bulb: [
    ['path', { d: 'M3 12h1m8 -9v1m8 8h1m-15.4 -6.4l.7 .7m12.1 -.7l-.7 .7' }],
    ['path', { d: 'M9 16a5 5 0 1 1 6 0a3.5 3.5 0 0 0 -1 3a2 2 0 0 1 -4 0a3.5 3.5 0 0 0 -1 -3' }],
    ['path', { d: 'M9.7 17l4.6 0' }],
  ],
  folder: [['path', { d: 'M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2' }]],
  graph: [
    ['path', { d: 'M4 18v-12a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2' }],
    ['path', { d: 'M7 14l3 -3l2 2l3 -3l2 2' }],
  ],
  tools: [
    ['path', { d: 'M3 21h4l13 -13a1.5 1.5 0 0 0 -4 -4l-13 13v4' }],
    ['path', { d: 'M14.5 5.5l4 4' }],
    ['path', { d: 'M12 8l-5 -5l-4 4l5 5' }],
    ['path', { d: 'M7 8l-1.5 1.5' }],
    ['path', { d: 'M16 12l5 5l-4 4l-5 -5' }],
    ['path', { d: 'M16 17l-1.5 1.5' }],
  ],
  'users-check': [
    ['path', { d: 'M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0' }],
    ['path', { d: 'M3 21v-2c0 -2.209 1.791 -4 4 -4h4c.73 0 1.415 .196 2.004 .538' }],
    ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }],
    ['path', { d: 'M15 19l2 2l4 -4' }],
  ],
  speakerphone: [
    ['path', { d: 'M18 8a3 3 0 0 1 0 6' }],
    ['path', { d: 'M10 8v11a1 1 0 0 1 -1 1h-1a1 1 0 0 1 -1 -1v-5' }],
    [
      'path',
      {
        d: 'M12 8l4.524 -3.77a.9 .9 0 0 1 1.476 .692v12.156a.9 .9 0 0 1 -1.476 .692l-4.524 -3.77h-8a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h8',
      },
    ],
  ],
  wood: [
    ['path', { d: 'M6 5.5a6 2.5 0 1 0 12 0a6 2.5 0 1 0 -12 0' }],
    [
      'path',
      {
        d: 'M18 5.5v4.626a1.415 1.415 0 0 1 1.683 2.18l-.097 .108l-1.586 1.586v4c0 1.61 -2.54 2.925 -5.725 3l-.275 0c-3.314 0 -6 -1.343 -6 -3v-2l-1.586 -1.586a1.414 1.414 0 0 1 1.586 -2.287v-6.627',
      },
    ],
    ['path', { d: 'M10 12.5v1.5' }],
    ['path', { d: 'M14 16v1' }],
  ],
  'grip-vertical': [
    ['path', { d: 'M8 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M8 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M8 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M14 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M14 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M14 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
  ],
});
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
function resolveName(name, seekSeconds = 15) {
  if (name === 'back' || name === 'forward') {
    const seconds = Number(seekSeconds),
      direction = name === 'back' ? 'backward' : 'forward';
    if ([15, 30, 60].includes(seconds)) return 'rewind-' + direction + '-' + seconds;
    return name === 'back' ? 'player-skip-back' : 'player-skip-forward';
  }
  return own(aliases, name) ? aliases[name] : own(glyphs, name) ? name : null;
}
function volumeName(volume, muted = false) {
  const value = Number(volume);
  if (muted || !Number.isFinite(value) || value <= 0) return 'volume-off';
  if (value < 10) return 'volume-4';
  if (value <= 50) return 'volume-2';
  return 'volume';
}
function svgMarkup(name, seekSeconds = 15) {
  const asset = resolveName(name, seekSeconds);
  if (!asset || !own(glyphs, asset)) throw new Error('Unknown uburoom icon: ' + name);
  const viewBox = asset === 'oomark' ? '528.41 544.4 298.99 249.1061' : '0 0 24 24';
  const linecap = asset === 'oomark' ? 'butt' : 'round';
  const cls = asset === 'oomark' ? ' class="oomark-icon"' : '';
  return (
    '<svg viewBox="' +
    viewBox +
    '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="' +
    linecap +
    '" stroke-linejoin="round" aria-hidden="true" data-tabler-icon="' +
    asset +
    '"' +
    cls +
    '><use href="#icon-' +
    asset +
    '"></use></svg>'
  );
}
let cachedSprite;
function spriteMarkup() {
  if (cachedSprite) return cachedSprite;
  const symbols = [];
  for (const [id, shapes] of Object.entries(glyphs)) {
    const viewBox = id === 'oomark' ? '528.41 544.4 298.99 249.1061' : '0 0 24 24';
    const inner = shapes
      .map(
        ([tag, attrs]) =>
          '<' +
          tag +
          Object.entries(attrs)
            .map(([k, v]) => ' ' + k + '="' + v + '"')
            .join('') +
          '/>',
      )
      .join('');
    symbols.push('<symbol id="icon-' + id + '" viewBox="' + viewBox + '">' + inner + '</symbol>');
  }
  cachedSprite =
    '<svg id="icon-sprite" class="icon-sprite" hidden aria-hidden="true" width="0" height="0"><defs>' +
    symbols.join('') +
    '</defs></svg>';
  return cachedSprite;
}
export { svgMarkup, spriteMarkup, resolveName, volumeName, aliases, glyphs };
