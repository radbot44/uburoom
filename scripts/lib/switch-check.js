/* The opt-in switching check behind `npm run test:playback -- --switching=on`.
 * A representative case per boundary; it is not a deploy gate and not an exhaustive matrix. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { BAR, audioTimeline } = require('./switch-meter');
const { runCase } = require('./switch-lab');

const QUALITY = '360p2';
const LOWER = '360p1';
const UBUROOM = { outputs: ['av1'] };

async function original({ viewer }, id = '201') {
  await viewer.load(id);
  await viewer.playing();
}
async function plex(context, id = '201') {
  await original(context, id);
  await context.viewer.pickQuality(QUALITY);
  await context.viewer.playing({ format: 'hls', quality: QUALITY });
}
async function local(context) {
  await original(context);
  await context.viewer.readyLocalFile('switch-native.mp4');
  await context.viewer.chooseLocalFile();
  await context.viewer.playing({ format: 'local' });
}

// Reopen the real menu after the server has accepted French, while the buffered English track plays.
async function chooseFrench({ viewer, pause, row }) {
  await viewer.press('tracks-open');
  await viewer.press('settings-audio-track');
  const requested = await viewer.run(`(() => {
    const choice = [...document.querySelectorAll('#player-settings-choices [data-value]')]
      .find(button => button.innerText.includes('French'));
    if (!choice?.getClientRects().length || choice.disabled) throw new Error('Cannot choose French');
    choice.click();
    return choice.dataset.value;
  })()`);
  await pause(550);
  await viewer.press('tracks-open');
  const snapshot = focus =>
    viewer.json(`(() => {
      const button = document.getElementById('settings-audio-track');
      if (${focus}) button.focus();
      return { at: performance.now(), label: button.innerText, pending: button.dataset.pending === 'true',
        focused: document.activeElement === button, selected: state.tracks.audioId };
    })()`);
  row.menu = { requested, open: await snapshot(true) };
  await viewer.until(
    '!document.querySelector("#settings-audio-track[data-pending=true]")',
    'audio choice settling',
    5000,
  );
  row.menu.settled = await snapshot(false);
}

function checkAudioMenu({ row }, run) {
  const { requested, open, settled } = row.menu;
  const { tones } = audioTimeline(run.audio);
  const english = tones.filter(tone => tone.t >= open.at && Math.abs(tone.language - 440) < 12);
  const failed = [];
  // At least three readings of the outgoing tone must remain when the menu reopens.
  if (english.length < 3) row.invalid.push('no sustained English audio after reopening the menu');
  if (!open.pending || open.selected !== requested || !open.label.includes('English') || !open.label.includes('French'))
    failed.push('missing-pending-language');
  if (!open.focused || !settled.focused) failed.push('audio-menu-focus');
  if (
    settled.pending ||
    settled.selected !== requested ||
    !settled.label.includes('French') ||
    settled.label.includes('English')
  )
    failed.push('unsettled-language');
  if (english.filter(tone => tone.t > settled.at).length >= 3) failed.push('language-cleared-early');
  return failed;
}

/** Mutes the picture or sound on purpose, so a run proves that the meter can see a fault. */
function fault(code) {
  return ({ viewer }) => viewer.run(`(()=>{${code};return true})()`);
}

const PLANTED = [
  {
    id: 'meter-sees-freeze-and-black',
    setup: original,
    act: fault(
      `const c=document.createElement('canvas');c.className='frame-hold';c.id='planted';c.width=640;c.height=360;` +
        `c.style.zIndex='1';c.getContext('2d').fillRect(0,0,640,360);video.after(c);setTimeout(()=>c.remove(),400)`,
    ),
    expect: { format: 'file' },
    plants: ['freezeMs', 'blackMs'],
  },
  {
    id: 'meter-sees-silence',
    setup: original,
    act: fault('video.muted=true;setTimeout(()=>{video.muted=false},120)'),
    expect: { format: 'file' },
    plants: ['silenceMs'],
  },
  {
    id: 'meter-sees-a-wrong-position',
    setup: original,
    // Room sync can correct a seek on the active player before the next sample.
    // Show a second, independently decoded copy three seconds ahead instead.
    async act({ viewer }) {
      await viewer.run(`(() => {
        const jump = document.createElement('video');
        jump.id = 'planted';
        jump.className = 'frame-hold';
        jump.style.zIndex = '1';
        jump.muted = true;
        jump.hidden = true;
        jump.src = video.currentSrc;
        jump.currentTime = video.currentTime + 3;
        video.after(jump);
        void jump.play().catch(() => {});
        return true;
      })()`);
      await viewer.until(
        '((v) => !v.paused && !v.seeking && v.readyState >= 3 && v.currentTime > video.currentTime + 2)(document.getElementById("planted"))',
        'independently decoded jump',
        3000,
      );
      await viewer.run(`(() => {
        const jump = document.getElementById('planted');
        jump.hidden = false;
        setTimeout(() => { jump.pause(); jump.remove(); }, 400);
        return true;
      })()`);
    },
    expect: { format: 'file' },
    plants: ['skipS'],
  },
];

const CASES = [
  { id: 'steady', setup: original, act: async () => {}, expect: { format: 'file' } },
  {
    id: 'original-to-plex',
    setup: original,
    act: ({ viewer }) => viewer.pickQuality(QUALITY),
    expect: { format: 'hls', quality: QUALITY },
  },
  {
    id: 'plex-to-plex',
    setup: plex,
    act: ({ viewer }) => viewer.pickQuality(LOWER),
    expect: { format: 'hls', quality: LOWER },
  },
  {
    id: 'original-to-plex-two-viewers',
    viewers: 2,
    setup: original,
    act: ({ viewer }) => viewer.pickQuality(QUALITY),
    watchMs: 10000,
    expect: { format: 'hls', quality: QUALITY, language: 440, pairFrom: 'direct' },
  },
  {
    id: 'plex-to-plex-two-viewers',
    viewers: 2,
    setup: async context => {
      await plex(context);
      const { viewer, other } = context;
      await other.playing({ format: 'file', quality: 'direct' });
      // Start both viewers together again, clear of the preceding Original → HLS transition.
      const result = await viewer.run('execute({action:"media.seek.absolute",args:{seconds:12}}).then(r=>r.status)');
      if (result !== 'applied') throw new Error('Shared setup seek was not applied');
      await Promise.all(
        [viewer, other].map(person =>
          person.until(
            'surface.currentTime()>=12 && !surface.paused() && !surface.seeking() && surface.readyState()>=3' +
              ' && Math.abs(surface.currentTime()-expected())<0.05',
            'steady playback after the shared setup seek',
          ),
        ),
      );
    },
    act: ({ viewer }) => viewer.pickQuality(LOWER),
    watchMs: 10000,
    expect: { format: 'hls', quality: LOWER, language: 440, pairFrom: QUALITY },
  },
  {
    id: 'plex-to-original',
    setup: plex,
    act: ({ viewer }) => viewer.pickQuality('direct'),
    expect: { format: 'file', quality: 'direct' },
  },
  {
    id: 'uburoom-to-uburoom',
    options: UBUROOM,
    setup: async context => {
      await original(context);
      await context.viewer.pickQuality(QUALITY);
      await context.viewer.playing({ format: 'av1', quality: QUALITY });
    },
    act: ({ viewer }) => viewer.pickQuality(LOWER),
    expect: { format: 'av1', quality: LOWER },
  },
  {
    id: 'original-to-uburoom',
    options: UBUROOM,
    setup: original,
    act: ({ viewer }) => viewer.pickQuality(QUALITY),
    expect: { format: 'av1', quality: QUALITY },
  },
  {
    id: 'original-to-local',
    setup: async context => {
      await original(context);
      await context.viewer.readyLocalFile('switch-native.mp4');
    },
    act: ({ viewer }) => viewer.chooseLocalFile(),
    expect: { format: 'local' },
  },
  {
    id: 'local-to-original',
    setup: local,
    act: ({ viewer }) => viewer.useRoomStream(),
    expect: { format: 'file' },
  },
  {
    id: 'plex-audio-track',
    setup: context => plex(context, '203'),
    act: ({ viewer }) => viewer.pickAudio('fr'),
    expect: { format: 'hls', language: 880, applied: true },
  },
  {
    id: 'plex-audio-menu',
    async setup(context) {
      await plex(context, '203');
      // This case measures an in-buffer audio change, after the initial HLS startup.
      await context.viewer.until(
        'video.currentTime >= 4 && !video.paused && !video.seeking && video.readyState >= 3 && ' +
          'uburoomPlayback.bufferedAhead(video.buffered, video.currentTime) >= 5',
        'buffered English playback',
      );
    },
    act: chooseFrench,
    expect: { format: 'hls', quality: QUALITY, language: 880, check: checkAudioMenu },
  },
  {
    id: 'plex-volume-step',
    setup: plex,
    watchMs: 2300,
    async act({ viewer }) {
      await viewer.run(`(() => {
        const slider = document.getElementById('player-volume');
        if (state.state.volume !== 30 || video.muted || slider.disabled) throw Error('Expected unmuted 30% volume');
        slider.value = 67;
        slider.dispatchEvent(new Event('input'));
        return true;
      })()`);
      await viewer.until(
        'state.state.volume === 67 && !video.muted && Math.abs(video.volume - 0.67) < 0.001',
        'volume step',
      );
    },
    expect: {
      format: 'hls',
      quality: QUALITY,
      language: 440,
      check({ row }, run) {
        const { blocks } = audioTimeline(run.audio);
        const level = end => {
          const samples = blocks.filter(b => b.t > end - 500 && b.t < end);
          return samples.reduce((sum, b) => sum + b.level, 0) / samples.length;
        };
        // An unchanged, click-free signal must not pass by ignoring the slider.
        const ratio = level(run.end) / level(run.mark);
        row.volumeRatio = ratio;
        const failed = ratio > 2 && ratio < 2.5 ? [] : ['volume-level'];
        if (row.metrics.rateClicks > BAR.clicks) failed.push('rateClicks');
        return failed;
      },
    },
  },
  {
    id: 'plex-command-feedback',
    async setup(context) {
      await plex(context);
      await context.viewer.run("document.getElementById('player-volume').focus()");
    },
    async act({ viewer, faults, row }) {
      // Two real command paths publish several updates before a paint. Count
      // repeated layout reads independently of how fast the test machine is.
      const initial = await viewer.run(`(() => {
        const slider = document.getElementById('player-volume');
        const play = document.getElementById('player-play');
        const icon = play.firstElementChild;
        const layout = captions.layout;
        let reads = 0, peak = 0, frame;
        captions.layout = function (...args) {
          if (!reads) frame = requestAnimationFrame(() => { reads = 0; });
          peak = Math.max(peak, ++reads);
          return layout.apply(this, args);
        };
        window.endFeedback = () => {
          delete window.endFeedback;
          captions.layout = layout;
          cancelAnimationFrame(frame);
          return { peak, stable: !!icon && icon === play.firstElementChild,
            focused: document.activeElement === slider, volume: Number(slider.value),
            error: document.getElementById('error').textContent, quality: document.getElementById('quality').value };
        };
        return Number(slider.value);
      })()`);
      // One keyboard step exercises the real slider and its input/change events.
      const volume = initial < 100 ? initial + 1 : initial - 1;
      await viewer.browser.key(viewer.page, volume > initial ? 'ArrowRight' : 'ArrowLeft');
      await viewer.until(
        `state.state.volume === ${volume} && !video.muted && Math.abs(video.volume * 100 - ${volume}) < 0.1`,
        'personal volume applied',
      );
      faults.failReplacement('201', LOWER);
      faults.prepareDelayMs = 500;
      await viewer.pickQuality(LOWER);
      await viewer.until(
        "document.getElementById('error').textContent && !document.getElementById('quality').disabled",
        'quality refusal feedback',
      );
      // A routine update used to erase the refusal before the next paint.
      const message = await viewer.run("document.getElementById('error').textContent");
      if (!(await viewer.run('refreshState().then(r => r.ok)'))) row.invalid.push('room resync failed');
      row.feedback = { requested: volume, message, ...(await viewer.json('endFeedback()')) };
    },
    expect: {
      rollback: LOWER,
      language: 440,
      check({ row, faults }) {
        const { peak, stable, focused, volume, requested } = row.feedback;
        if (!peak || faults.prepareDelayMs) row.invalid.push('command refresh not observed');
        const failed = [];
        if (!stable || !focused || volume !== requested) failed.push('transport-refresh');
        if (!row.feedback.message || row.feedback.message !== row.feedback.error || row.feedback.quality !== QUALITY)
          failed.push('refusal-feedback');
        if (peak > 1) failed.push('repeated-caption-layout');
        return failed;
      },
    },
  },
  {
    id: 'plex-rate-correction',
    async setup(context) {
      await plex(context);
      const { viewer } = context;
      // Move just this playhead ahead before recording. Let real room sync set
      // the rate, then measure the transition back to normal speed.
      await viewer.until('video.currentTime > 4', 'HLS startup');
      await viewer.run('video.currentTime += expected() + 0.16 - surface.currentTime()');
      await viewer.until(
        '!video.seeking && !video.paused && video.readyState >= 3 && video.playbackRate < 1',
        'slow correction',
      );
    },
    act: async () => {},
    watchMs: 14500,
    expect: {
      format: 'hls',
      quality: QUALITY,
      language: 440,
      check({ row }, { picture, mark, end }) {
        const back = picture.find(
          (p, i) => i && picture[i - 1].rate < 1 && p.rate === 1 && p.t > mark + 120 && p.t < end - 120,
        );
        if (!back) row.invalid.push('no observed return to normal speed');
        else row.returnToNormalMs = Math.round(back.t - mark);
        const failures = [];
        if (row.metrics.rateClicks > BAR.clicks) failures.push('rateClicks');
        const drift = Math.abs(row.final.position - row.final.target);
        if (!Number.isFinite(drift) || drift > 0.05) failures.push('residual-drift');
        return failures;
      },
    },
  },
  {
    id: 'new-stream-dies',
    setup: plex,
    watchMs: 26000,
    act: async ({ viewer, faults }) => {
      faults.failReplacement('201', LOWER);
      await viewer.pickQuality(LOWER);
    },
    // The owner's rule: a failed switch stays on the old stream.
    expect: { rollback: LOWER, language: 440 },
  },
];

function reportText(rows) {
  const value = (row, key) => row.metrics?.[key] ?? '-';
  const lines = rows.map(
    row =>
      `| ${row.browser} | ${row.id} | ${row.status} | ${value(row, 'freezeMs')} | ${value(row, 'silenceMs')} | ` +
      `${value(row, 'blackMs')} | ${[...row.failed, ...(row.invalid || [])].join(', ') || row.error?.split('\n')[0] || ''} |`,
  );
  return (
    '# Playback switching\n\n' +
    'Real server and watch page, coded media, fake Plex, loopback network, headless browsers. Decoded output, not speakers or screens.\n' +
    `The bar: freeze ${BAR.freezeMs} ms, silence ${BAR.silenceMs} ms, never black, never the wrong place or track.\n\n` +
    '| Browser | Case | Result | Freeze ms | Silence ms | Black ms | Why |\n| --- | --- | --- | --- | --- | --- | --- |\n' +
    lines.join('\n') +
    '\n'
  );
}

async function checkSwitching({ output, media, browsers, selected, plexFetch }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(media, 'manifest.json'), 'utf8'));
  if (manifest.kind !== 'uburoom-switching') throw new Error('Use generated switching media');
  const all = [...PLANTED, ...CASES];
  if (selected.some(id => !all.some(test => test.id === id))) throw new Error('Unknown switching case');
  const rows = [];
  for (const browser of browsers)
    for (const test of all.filter(item => !selected.length || selected.includes(item.id))) {
      const row = await runCase(test, { browser, media, manifest, plexFetch: () => plexFetch(media, manifest) });
      if (test.plants && row.status !== 'error') {
        const missed = test.plants.filter(name => !row.failed.includes(name));
        row.status = row.invalid.length ? 'invalid' : missed.length ? 'failed' : 'passed';
        row.failed = missed.map(name => 'missed ' + name);
      }
      rows.push(row);
      console.log('[Switching]', browser, test.id, row.status, row.failed.join(', '), row.error?.split('\n')[0] || '');
      fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(rows, null, 2) + '\n');
      fs.writeFileSync(path.join(output, 'report.md'), reportText(rows));
    }
  return rows;
}

module.exports = { checkSwitching };
