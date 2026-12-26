/* Apply the saved page layout before any watch content is parsed. */
'use strict';
(() => {
  // Same query as web/watch/breakpoints.js.
  const mobile = matchMedia('(max-width: 700px), (pointer: coarse) and (max-height: 700px)').matches;
  const activity = new URLSearchParams(location.search).has('frame_id');
  const supportsPiP =
    typeof window.documentPictureInPicture?.requestWindow === 'function' ||
    (document.pictureInPictureEnabled &&
      typeof HTMLVideoElement !== 'undefined' &&
      typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function');
  document.body.dataset.layout = mobile ? 'phone' : 'wide';
  document.body.dataset.tabs = mobile || matchMedia('(max-width: 1100px)').matches ? 'on' : 'off';
  document.body.classList.toggle('activity', activity);
  document.body.classList.toggle('no-pip', activity || !supportsPiP);
  try {
    const [width, height] = JSON.parse(sessionStorage.getItem('uburoom.homeSize') || '[]');
    if (width === innerWidth && height > 0 && height < 5000)
      document.body.style.setProperty('--home-height', height + 'px');
  } catch {}
  try {
    if (!mobile && !activity && localStorage.getItem('uburoom.watchMode') === 'theater')
      document.body.classList.add('theater');
  } catch {}
})();
