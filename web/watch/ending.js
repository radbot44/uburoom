import * as uburoomIcons from '../icons.js';
import { $ } from './page.js';
import { store } from './store.js';

/* The ending interstitial that takes over the stage when a video ends: artwork, what plays next, the countdown ring and its actions. */
export function mount(host, deps) {
  let endingTicker = null;
  let tickerWindow;
  let endingArtController = null;
  const endingArtUrls = new Map();

  function initEndingStage() {
    const container = $('ending-stage');
    if (!container) return;

    const backdrop = document.createElement('div');
    backdrop.id = 'ending-backdrop';
    backdrop.className = 'ending-backdrop';
    backdrop.setAttribute('aria-hidden', 'true');

    const header = document.createElement('div');
    header.className = 'ending-header';
    header.id = 'ending-header';

    const playWrap = document.createElement('div');
    playWrap.className = 'ending-play-wrap';
    const playBtn = document.createElement('button');
    playBtn.id = 'ending-play';
    playBtn.className = 'ending-center-play';
    playBtn.type = 'button';
    playBtn.setAttribute('aria-label', 'Play');

    const svgNS = 'http://www.w3.org/2000/svg';
    const ring = document.createElementNS(svgNS, 'svg');
    ring.setAttribute('class', 'ending-ring');
    ring.setAttribute('viewBox', '0 0 72 72');
    ring.setAttribute('aria-hidden', 'true');
    const track = document.createElementNS(svgNS, 'circle');
    track.setAttribute('class', 'ending-ring-track');
    track.setAttribute('cx', '36');
    track.setAttribute('cy', '36');
    track.setAttribute('r', '34.25');
    const progress = document.createElementNS(svgNS, 'circle');
    progress.setAttribute('id', 'ending-ring-progress');
    progress.setAttribute('class', 'ending-ring-progress');
    progress.setAttribute('cx', '36');
    progress.setAttribute('cy', '36');
    progress.setAttribute('r', '34.25');
    ring.append(track, progress);

    const playIcon = uburoomIcons.icon(document, 'play');
    playIcon.setAttribute('class', 'ending-play-icon');
    playBtn.append(ring, playIcon);
    playWrap.append(playBtn);

    const status = document.createElement('p');
    status.className = 'ending-status';
    status.id = 'ending-status';
    status.setAttribute('role', 'status');

    const body = document.createElement('div');
    body.className = 'ending-body';

    const kicker = document.createElement('div');
    kicker.id = 'ending-kicker';
    kicker.className = 'ending-kicker';

    const title = document.createElement('h1');
    title.id = 'ending-title';
    title.className = 'ending-title';

    const subtitle = document.createElement('p');
    subtitle.id = 'ending-subtitle';
    subtitle.className = 'ending-subtitle';

    const summary = document.createElement('p');
    summary.id = 'ending-summary';
    summary.className = 'ending-summary';

    const actions = document.createElement('div');
    actions.className = 'ending-actions';

    const startNowBtn = document.createElement('button');
    startNowBtn.id = 'ending-start-now';
    startNowBtn.className = 'primary ending-secondary-primary';
    startNowBtn.type = 'button';
    startNowBtn.append(uburoomIcons.icon(document, 'play'), document.createTextNode('Start now'));

    const skipUploadBtn = document.createElement('button');
    skipUploadBtn.id = 'ending-skip';
    skipUploadBtn.className = 'quiet';
    skipUploadBtn.type = 'button';
    skipUploadBtn.hidden = true;
    skipUploadBtn.append(uburoomIcons.icon(document, 'player-track-next'), document.createTextNode('Skip to next'));

    const cancelBtn = document.createElement('button');
    cancelBtn.id = 'ending-cancel';
    cancelBtn.className = 'quiet';
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';

    const watchAgainBtn = document.createElement('button');
    watchAgainBtn.id = 'ending-watch-again';
    watchAgainBtn.className = 'quiet';
    watchAgainBtn.type = 'button';
    watchAgainBtn.append(uburoomIcons.icon(document, 'refresh'), document.createTextNode('Watch again'));

    const browseBtn = document.createElement('button');
    browseBtn.id = 'ending-browse';
    browseBtn.className = 'quiet';
    browseBtn.type = 'button';
    browseBtn.append(uburoomIcons.icon(document, 'media'), document.createTextNode('Browse media'));
    // The lobby supplies browseMedia after the ending stage mounts.
    browseBtn.addEventListener('click', () => deps.browseMedia());

    actions.append(startNowBtn, skipUploadBtn, cancelBtn, watchAgainBtn, browseBtn);
    body.append(kicker, title, subtitle, summary, actions);

    container.replaceChildren(backdrop, header, playWrap, status, body);

    playBtn.onclick = () => {
      if (!store.room.state?.ending) return;
      const ending = store.room.state.ending;
      const p =
        ending.state === 'countdown' || ending.state === 'upNext'
          ? deps.execute({ action: 'media.next' })
          : ending.state === 'offer' && ending.next
            ? deps.execute({
                action: 'queue.offer.start',
                args: {
                  mediaId: ending.next.mediaId,
                  showId: ending.next.showId,
                  ...(ending.next.serverId ? { serverId: ending.next.serverId } : {}),
                },
              })
            : ending.state === 'finished' && canRestart(ending)
              ? deps.execute({
                  action: 'queue.history.replay',
                  args: { entryId: ending.completed.entryId, resume: false },
                })
              : Promise.resolve();
      p.catch(error => deps.fail(error.message));
    };

    startNowBtn.onclick = () => {
      if (!store.room.state?.ending?.next) return;
      const nextItem = store.room.state.ending.next;
      deps
        .execute({
          action: 'queue.offer.start',
          args: {
            mediaId: nextItem.mediaId,
            showId: nextItem.showId,
            ...(nextItem.serverId ? { serverId: nextItem.serverId } : {}),
          },
        })
        .catch(error => deps.fail(error.message));
    };

    cancelBtn.onclick = () => {
      deps.execute({ action: 'media.autoplay.cancel' }).catch(error => deps.fail(error.message));
    };

    skipUploadBtn.onclick = () => {
      deps.execute({ action: 'media.next' }).catch(error => deps.fail(error.message));
    };

    watchAgainBtn.onclick = () => {
      if (!canRestart(store.room.state?.ending)) return;
      deps
        .execute({
          action: 'queue.history.replay',
          args: { entryId: store.room.state.ending.completed.entryId, resume: false },
        })
        .catch(error => deps.fail(error.message));
    };
  }

  function canRestart(ending) {
    return !!ending?.completed?.entryId && !ending.completed.uploadState;
  }
  function renderEnding(next) {
    const view = store.player.pipWindow || window;
    if (tickerWindow !== view) {
      if (endingTicker) tickerWindow.cancelAnimationFrame(endingTicker);
      endingTicker = null;
      tickerWindow = view;
    }
    const ending = next.ending;
    if (!ending || next.mediaUrl) {
      if (endingTicker) {
        view.cancelAnimationFrame(endingTicker);
        endingTicker = null;
      }
      return;
    }

    const artItem = ending.next || ending.completed;
    const artMediaId = artItem?.mediaId;
    const artType = artItem?.type || 'movie';
    const artKey =
      artMediaId &&
      artItem.thumb !== 'none' &&
      /^[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_-]{1,64})?$/.test(String(artMediaId))
        ? (artItem.serverId || '') + ':' + artMediaId + ':' + artType
        : '';
    const backdrop = $('ending-backdrop');
    if (backdrop && backdrop.dataset.artKey !== artKey) {
      backdrop.dataset.artKey = artKey;
      if (!artKey) {
        backdrop.style.backgroundImage = '';
      } else if (endingArtUrls.has(artKey)) {
        backdrop.style.backgroundImage = 'url(' + endingArtUrls.get(artKey) + ')';
      } else {
        backdrop.style.backgroundImage = '';
        endingArtController?.abort();
        const controller = new AbortController();
        endingArtController = controller;
        const params = new URLSearchParams({
          item: String(artMediaId),
          kind: 'poster',
          type: artType,
          ...(artItem.serverId ? { server: artItem.serverId } : {}),
        });
        deps
          .fetchArtwork('/api/watch/library/art?' + params, controller.signal)
          .then(blob => {
            if (controller.signal.aborted) return;
            const url = URL.createObjectURL(blob);
            endingArtUrls.set(artKey, url);
            while (endingArtUrls.size > 24) {
              const first = endingArtUrls.keys().next().value;
              URL.revokeObjectURL(endingArtUrls.get(first));
              endingArtUrls.delete(first);
            }
            if (backdrop.dataset.artKey === artKey) {
              backdrop.style.backgroundImage = 'url(' + url + ')';
            }
          })
          .catch(() => {});
      }
    }

    const header = $('ending-header');
    if (header) {
      if (ending.completed && ending.next) {
        header.hidden = false;
        const subtitleStr = ending.completed.subtitle ? ' (' + ending.completed.subtitle + ')' : '';
        header.textContent = 'Last played: ' + ending.completed.title + subtitleStr;
      } else {
        header.hidden = true;
        header.textContent = '';
      }
    }

    const isSecondary = ending.next?.source === 'offer';
    const playBtn = $('ending-play');
    if (playBtn) {
      playBtn.hidden = ending.state === 'finished' && !canRestart(ending);
      playBtn.classList.toggle('is-secondary', isSecondary);
      const hasCaps = !!next.capabilities;
      const canPlay =
        !hasCaps ||
        (ending.state === 'offer'
          ? !!next.capabilities.addQueue && !!next.capabilities.playPause
          : !!next.capabilities.playPause || !!next.capabilities.chooseMedia);
      const nextBlocked = !!ending.next?.uploadState && ending.next.uploadState !== 'arriving';
      playBtn.disabled = !canPlay || store.room.pending || nextBlocked;
      const status = $('ending-status');
      if (status) {
        if (ending.waitingOnUpload) {
          status.textContent = 'Waiting for the next upload to be ready.';
        } else if (nextBlocked) {
          status.textContent = 'The next upload is still preparing.';
        } else if (playBtn.hidden && ending.error) {
          status.textContent = ending.error;
        } else if (ending.state === 'countdown') {
          status.textContent = '';
        } else if (ending.cancelledBy && !ending.error) {
          status.textContent = ending.cancelledBy + ' canceled Auto-play. Waiting for someone to press Play.';
        } else if (!canPlay) {
          status.textContent =
            ending.state === 'offer'
              ? 'Starting continuation requires permission to add to queue and play.'
              : 'Playing next requires playback permission.';
        } else if (ending.error) {
          status.textContent = ending.error;
        } else {
          status.textContent = '';
        }
      }
      const skipBtn = $('ending-skip');
      if (skipBtn) {
        skipBtn.hidden = !(nextBlocked && ending.hasReadyNext && canPlay);
        skipBtn.disabled = store.room.pending;
      }
    }

    const displayItem = ending.next || ending.completed;
    const title = $('ending-title');
    if (title) title.textContent = displayItem?.title || '';
    const subtitle = $('ending-subtitle');
    if (subtitle) subtitle.textContent = displayItem?.subtitle || '';
    const summary = $('ending-summary');
    if (summary) {
      summary.textContent = ending.next?.summary || '';
      summary.hidden = !ending.next?.summary;
    }

    const kicker = $('ending-kicker');
    if (kicker) {
      kicker.classList.toggle('is-secondary', isSecondary);
      if (ending.state === 'upNext') {
        kicker.textContent = 'Up next';
      } else if (ending.state === 'offer') {
        kicker.textContent = 'Next episode';
      } else if (ending.state === 'finished') {
        kicker.textContent = 'Just ended';
      }
    }

    const ring = $('ending-stage')?.querySelector('.ending-ring');
    if (ring) ring.toggleAttribute('hidden', ending.state !== 'countdown');

    const startNowBtn = $('ending-start-now');
    if (startNowBtn) {
      const canOffer = !!next.capabilities?.addQueue && !!next.capabilities?.playPause;
      startNowBtn.hidden = ending.state !== 'offer' || !canOffer;
    }
    const cancelBtn = $('ending-cancel');
    if (cancelBtn) {
      cancelBtn.hidden = (ending.state !== 'countdown' && !ending.waitingOnUpload) || !next.capabilities?.autoplay;
    }
    const watchAgainBtn = $('ending-watch-again');
    if (watchAgainBtn) {
      const canReplay = !!next.capabilities?.playPause || !!next.capabilities?.chooseMedia;
      watchAgainBtn.hidden = !canRestart(ending) || !canReplay;
    }
    const browseBtn = $('ending-browse');
    if (browseBtn) {
      browseBtn.hidden = !next.canBrowse;
    }

    if (ending.state === 'countdown' && ending.countdown) {
      const updateCountdown = () => {
        if (
          !store.room.state?.ending ||
          store.room.state.ending.state !== 'countdown' ||
          !store.room.state.ending.countdown
        ) {
          endingTicker = null;
          return;
        }
        const now = deps.time.serverNow();
        if (now === undefined) {
          // No usable room clock: keep the last countdown on screen until there is one.
          endingTicker = view.requestAnimationFrame(updateCountdown);
          return;
        }
        const remaining = Math.max(0, store.room.state.ending.countdown.endsAt - now);
        const fraction = Math.max(0, Math.min(1, remaining / (store.room.state.ending.countdown.durationMs || 10000)));
        const seconds = Math.max(0, Math.ceil(remaining / 1000));
        const kickerEl = $('ending-kicker');
        const message = seconds ? 'Up next in ' + seconds + 's' : 'Starting next video…';
        if (kickerEl && kickerEl.textContent !== message) kickerEl.textContent = message;
        deps.queueUI.updateCountdown(message);
        const progressEl = $('ending-ring-progress');
        if (progressEl) {
          const circumference = 215.199;
          progressEl.style.strokeDashoffset = String(circumference * (1 - fraction));
        }
        endingTicker = view.requestAnimationFrame(updateCountdown);
      };
      if (!endingTicker) {
        endingTicker = view.requestAnimationFrame(updateCountdown);
      }
    } else {
      if (endingTicker) {
        view.cancelAnimationFrame(endingTicker);
        endingTicker = null;
      }
    }
  }
  initEndingStage();
  return { renderEnding };
}
