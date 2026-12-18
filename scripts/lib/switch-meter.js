/* What a viewer sees and hears through a playback switch, measured from coded fixture media.
 * The picture carries its frame number. Audio carries its language as the left tone and its
 * source time (modulo ten seconds) as the pitch of the right one. */
'use strict';

const FPS = 24;
const CELLS = 16;
const BITS = 12;
const CLICK_BEND = 0.005;
const MIN_CODES = 10;
const SWEEP = { from: 600, perSecond: 40, seconds: 10 };
// The owner-approved bar for desktop Chrome and Firefox (2026-12-16).
const BAR = Object.freeze({
  freezeMs: 100,
  silenceMs: 20,
  blackMs: 20,
  clicks: 0,
  backFrames: 2,
  skipS: 0.5,
  wrongPlaceMs: 250,
  avShiftMs: 150,
});

// Runs on the audio thread. It reports every 128-sample block, so silence is measured to 3 ms.
function workletSource() {
  return `registerProcessor('switch-meter', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blocks = [];
    this.tones = [];
    this.previous = [0, 0];
    this.channels = [this.channel(), this.channel()];
    this.filled = 0;
  }
  channel() { return { last: 0, first: -1, end: -1, count: 0 }; }
  process(inputs, outputs) {
    const left = inputs[0][0], right = inputs[0][1] || left, size = outputs[0][0].length;
    let energy = 0, bend = 0;
    let [a, b] = this.previous;
    for (let i = 0; i < size; i++) {
      const l = left ? left[i] : 0, r = right ? right[i] : 0;
      energy += Math.max(l * l, r * r);
      bend = Math.max(bend, Math.abs(l - 2 * b + a));
      a = b; b = l;
      for (let c = 0; c < 2; c++) {
        const state = this.channels[c], value = c ? r : l, at = this.filled + i;
        if (state.last < 0 && value >= 0) {
          const crossing = at - value / (value - state.last);
          if (state.first < 0) state.first = crossing;
          state.end = crossing;
          state.count++;
        }
        state.last = value;
      }
    }
    this.previous = [a, b];
    this.blocks.push([currentTime, Math.sqrt(energy / size), bend]);
    this.filled += size;
    if (this.filled >= 2048) {
      const pitch = state => state.count > 2 ? (state.count - 1) * sampleRate / (state.end - state.first) : 0;
      this.tones.push([currentTime + (size - this.filled / 2) / sampleRate, ...this.channels.map(pitch)]);
      for (const state of this.channels) Object.assign(state, { first: -1, end: -1, count: 0 });
      this.filled = 0;
    }
    if (this.blocks.length >= 8) {
      this.port.postMessage({ blocks: this.blocks, tones: this.tones, seconds: size / sampleRate });
      this.blocks = [];
      this.tones = [];
    }
    return true;
  }
});`;
}

// Runs in the page, once, before the first video is loaded.
function installSwitchMeter({ workletUrl, fps, cells, bits }) {
  const WIDTH = 160;
  const HEIGHT = 90;
  const contexts = [];
  const taps = new WeakMap();
  const connect = AudioNode.prototype.connect;
  let run;

  function tap(context) {
    if (taps.has(context)) return taps.get(context);
    const input = context.createGain();
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    taps.set(context, input);
    const id = contexts.push(context) - 1;
    void context.audioWorklet.addModule(workletUrl).then(() => {
      const node = new AudioWorkletNode(context, 'switch-meter', {
        channelCount: 2,
        channelCountMode: 'explicit',
        outputChannelCount: [2],
      });
      node.port.onmessage = ({ data }) => run?.audio.push({ id, at: performance.now(), ...data });
      connect.call(input, node);
      // Its output is silent; the connection only keeps the processor running.
      connect.call(node, context.destination);
    });
    return input;
  }
  const routed = new WeakSet();
  const fallbacks = new WeakMap();
  AudioNode.prototype.connect = function (to, ...rest) {
    const result = connect.call(this, to, ...rest);
    const element = this.mediaElement;
    if (element) {
      routed.add(element);
      // Firefox can attach the player after the meter has already captured
      // this element. Retire only the meter's own duplicate output.
      const fallback = fallbacks.get(element);
      if (fallback && fallback !== this) {
        fallbacks.delete(element);
        fallback.disconnect();
        void fallback.context.close();
      }
    }
    if (to === this.context.destination) connect.call(this, tap(this.context));
    return result;
  };
  // Readiness can briefly play a probe before the player's audio graph
  // exists. Wait for setup to settle and capture only the active native video.
  function captureNative() {
    const video = document.getElementById('video');
    if (
      !video?.isConnected ||
      video.hidden ||
      video.paused ||
      video.ended ||
      !video.getClientRects().length ||
      routed.has(video) ||
      fallbacks.has(video)
    )
      return;
    const audio = new AudioContext();
    const source = audio.createMediaElementSource(video);
    source.connect(audio.destination);
    fallbacks.set(video, source);
  }

  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const g = canvas.getContext('2d', { willReadFrequently: true });

  // Everything visible in the stage, stacked as the page stacks it: any number of players.
  function composite() {
    g.globalAlpha = 1;
    g.fillStyle = '#000';
    g.fillRect(0, 0, WIDTH, HEIGHT);
    const layers = [];
    for (const element of document.querySelectorAll('#stage video, #stage canvas.video, #stage canvas.frame-hold')) {
      if (element.hidden || !element.getClientRects().length) continue;
      const style = getComputedStyle(element);
      if (style.visibility === 'hidden' || !(Number(style.opacity) > 0)) continue;
      layers.push({ element, alpha: Number(style.opacity), z: Number(style.zIndex) || 0 });
    }
    layers.sort((a, b) => a.z - b.z);
    let held = false;
    for (const { element, alpha } of layers) {
      const width = element.videoWidth ?? element.width;
      const height = element.videoHeight ?? element.height;
      if (!width || !height) continue;
      const scale = Math.min(WIDTH / width, HEIGHT / height);
      const w = width * scale;
      const h = height * scale;
      g.globalAlpha = alpha;
      try {
        g.drawImage(element, (WIDTH - w) / 2, (HEIGHT - h) / 2, w, h);
        held ||= element.id === 'frame-hold';
      } catch {}
    }
    return held;
  }
  function read() {
    const { data } = g.getImageData(0, 0, WIDTH, HEIGHT);
    let total = 0;
    for (let i = 0; i < data.length; i += 16) total += data[i] + data[i + 1] + data[i + 2];
    const black = total / ((data.length / 16) * 3) < 6;
    const size = WIDTH / cells;
    const on = [];
    for (let cell = 0; cell < cells; cell++) {
      const p = (Math.floor(size / 2) * WIDTH + Math.floor((cell + 0.5) * size)) * 4;
      on.push((data[p] + data[p + 1] + data[p + 2]) / 3 > 128);
    }
    if (!on[0] || on[1] || !on[cells - 1]) return { black, frame: -1 };
    let frame = 0;
    let parity = false;
    for (let bit = 0; bit < bits; bit++)
      if (on[bit + 2]) {
        frame += 2 ** bit;
        parity = !parity;
      }
    return { black, frame: on[bits + 2] === parity ? frame : -1 };
  }
  function sample() {
    if (run) {
      const started = performance.now();
      const held = composite();
      const t = performance.now();
      const decoded = read();
      run.picture.push({
        started,
        t,
        readMs: performance.now() - t,
        ...decoded,
        held,
        target: state ? expected() : null,
        paused: !!(state?.state?.paused || state?.waitingForReady),
        stream: state?.streamVersion,
        format: state?.format,
        quality: state?.quality,
        rate: surface.playbackRate(),
      });
    }
    requestAnimationFrame(sample);
  }
  requestAnimationFrame(sample);

  globalThis.switchMeter = {
    fps,
    begin() {
      captureNative();
      run = { picture: [], audio: [], mark: null };
      for (const context of contexts) if (context.state === 'suspended') void context.resume();
      return true;
    },
    mark() {
      run.mark = performance.now();
      return true;
    },
    plantSilence() {
      // Sync reapplies the viewer's mute preference. Cut the decoded signal
      // at the meter inputs instead, with both edges on the audio clock.
      const active = contexts.filter(context => context.state === 'running');
      if (!active.length) throw new Error('No active audio input for silence calibration');
      for (const context of active) {
        const gain = taps.get(context).gain;
        const start = context.currentTime + 0.05;
        gain.setValueAtTime(0, start);
        gain.setValueAtTime(1, start + 0.12);
      }
    },
    end() {
      const result = run;
      run = undefined;
      result.end = performance.now();
      return JSON.stringify(result);
    },
  };
  return true;
}

function median(values) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
}
const wrap = seconds =>
  ((((seconds + SWEEP.seconds / 2) % SWEEP.seconds) + SWEEP.seconds) % SWEEP.seconds) - SWEEP.seconds / 2;

/** The longest stretch of samples that all satisfy `bad`, in milliseconds. */
function longest(rows, bad, end) {
  let best = 0;
  let start;
  for (const row of rows) {
    if (bad(row)) start ??= row.t;
    else if (start !== undefined) {
      best = Math.max(best, row.t - start);
      start = undefined;
    }
  }
  return start === undefined ? best : Math.max(best, end - start);
}

/** Puts every AudioContext's blocks on the page clock. A suspended context starts a new mapping. */
function audioTimeline(batches) {
  const blocks = [];
  const tones = [];
  for (const id of new Set(batches.map(batch => batch.id))) {
    const segments = [];
    let segment;
    for (const batch of batches) {
      if (batch.id !== id) continue;
      const offset = batch.at - batch.blocks.at(-1)[0] * 1000;
      if (!segment || offset > segment.offset + 500) segments.push((segment = { offset, batches: [] }));
      segment.offset = Math.min(segment.offset, offset);
      segment.batches.push(batch);
    }
    for (const { offset, batches: own } of segments)
      for (const batch of own) {
        for (const [time, level, bend] of batch.blocks)
          blocks.push({ t: time * 1000 + offset, ms: batch.seconds * 1000, level, bend });
        for (const [time, language, sweep] of batch.tones) tones.push({ t: time * 1000 + offset, language, sweep });
      }
  }
  blocks.sort((a, b) => a.t - b.t);
  tones.sort((a, b) => a.t - b.t);
  return { blocks, tones };
}

// Each picture is dated after drawing and before reading the canvas. Attribute
// sampling costs within the longest gap without subtracting them from the score.
function gapTiming(rows, first, last, from) {
  if (!Number.isFinite(rows[first]?.started)) return;
  let callbackGap = 0;
  let composite = 0;
  let read = 0;
  for (let i = first + 1; i <= last; i++) {
    const row = rows[i];
    callbackGap = Math.max(callbackGap, row.started - rows[i - 1].started);
    composite = Math.max(composite, row.t - row.started);
    read = Math.max(read, rows[i - 1].readMs);
  }
  return {
    startMs: Math.round(rows[first].t - from),
    samples: last - first,
    maxCallbackGapMs: Math.round(callbackGap),
    maxCompositeMs: Math.round(composite),
    maxReadMs: Math.round(read),
  };
}

function measurePicture(rows, from, to) {
  const picture = rows.filter(row => row.t >= from && row.t < to);
  // Carry the same frame history across the window edge. A repeated or unreadable
  // sample cannot tell us when the last new frame first appeared.
  let shown;
  let changed;
  let first, last;
  const moving = [];
  let freezeMs = 0;
  let backFrames = 0;
  let skipS = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.t >= to) break;
    if (row.paused) {
      // Paused time is counted on its own, never as a freeze.
      changed = i;
      if (row.frame >= 0) shown = row;
      continue;
    }
    const elapsed = row.t - (rows[changed]?.t ?? from);
    if (row.t >= from && (shown || row.frame < 0) && elapsed > freezeMs) {
      freezeMs = elapsed;
      first = changed;
      last = i;
    }
    if (row.frame < 0 || row.frame === shown?.frame) continue;
    if (row.t >= from && shown) {
      backFrames = Math.max(backFrames, shown.frame - row.frame);
      skipS = Math.max(skipS, (row.frame - shown.frame) / FPS - elapsed / 1000);
    }
    shown = row;
    changed = i;
    if (row.t >= from) moving.push(row);
  }
  return {
    moving,
    freezeMs,
    gapTiming: gapTiming(rows, first, last, from),
    backFrames,
    skipS,
    blackMs: longest(picture, row => row.black && !row.paused, to),
    heldMs: longest(picture, row => row.held, to),
    unreadableMs: longest(picture, row => row.frame < 0 && !row.black, to),
    pausedMs: longest(picture, row => row.paused, to),
    wrongPlaceMs: longest(
      moving,
      row => Number.isFinite(row.target) && Math.abs(row.frame / FPS - row.target) > 0.5,
      to,
    ),
  };
}

function measureAudio({ blocks, tones }, picture, from, to, recordingEnd) {
  const paused = picture.filter(row => row.paused).map(row => row.t);
  const isPaused = t => paused.some(at => Math.abs(at - t) < 25);
  let audibleUntil = from;
  let coveredUntil = from;
  const audio = { silenceMs: 0, audioGapMs: 0 };
  let missingAudio = false;
  // Any audible context covers a simultaneous quiet block. A gap in all
  // contexts ends a measured silence and cannot prove what the viewer heard.
  function measureUntil(next) {
    const end = Math.min(coveredUntil, next);
    const quiet = Math.round(end - audibleUntil);
    if (quiet > audio.silenceMs && !isPaused((audibleUntil + end) / 2)) {
      audio.silenceMs = quiet;
      audio.silenceStartMs = Math.round(audibleUntil - from);
    }
    const gap = next - end;
    if (gap < 0.001 || isPaused((next + end) / 2)) return;
    if (Math.round(gap) > audio.audioGapMs) {
      audio.audioGapMs = Math.round(gap);
      audio.audioGapStartMs = Math.round(end - from);
    }
    // One final worklet batch may still be in flight. If that batch could
    // account for a previously failing quiet tail, leave the run inconclusive.
    if (next < recordingEnd || gap > 25 || (next - audibleUntil > 25 && quiet <= BAR.silenceMs)) missingAudio = true;
  }
  let clicks = 0;
  let rateClicks = 0;
  let lastClick = -Infinity;
  // Browsers splice a <video>'s audio when drift correction changes its rate. That is counted
  // apart from a switch's own clicks.
  const rateChanges = picture.filter((row, i) => i && row.rate !== picture[i - 1].rate).map(row => row.t);
  for (const block of blocks) {
    if (block.t + block.ms <= from || block.t >= to) continue;
    // Clean fixture tones bend by at most 0.003 a sample; a hard cut by far more.
    if (block.bend > CLICK_BEND) {
      if (block.t - lastClick > 50) {
        if (rateChanges.some(at => Math.abs(at - block.t) < 120)) rateClicks++;
        else clicks++;
      }
      lastClick = block.t;
    }
    const audible = block.level >= 0.01;
    if (audible || block.t - coveredUntil >= 0.001) {
      if (block.t > audibleUntil) measureUntil(block.t);
      audibleUntil = Math.max(audibleUntil, audible ? block.t + block.ms : block.t);
    }
    coveredUntil = Math.max(coveredUntil, block.t + block.ms);
  }
  measureUntil(to);

  const frames = picture.filter(row => row.t >= from && row.t < to && row.frame >= 0 && !row.held && !row.paused);
  const offsets = [];
  const languages = [];
  let index = 0;
  for (const tone of tones) {
    if (tone.t < from || tone.t >= to) continue;
    if (Math.abs(tone.language - 440) < 12 || Math.abs(tone.language - 880) < 20)
      languages.push({ t: tone.t, hz: tone.language > 660 ? 880 : 440 });
    if (
      !Number.isFinite(tone.sweep) ||
      tone.sweep < SWEEP.from + 5 ||
      tone.sweep > SWEEP.from + SWEEP.perSecond * SWEEP.seconds - 5
    )
      continue;
    while (index + 1 < frames.length && frames[index + 1].t <= tone.t) index++;
    const frame = frames[index];
    if (!frame || Math.abs(frame.t - tone.t) > 50) continue;
    const audible = (tone.sweep - SWEEP.from) / SWEEP.perSecond;
    offsets.push({ t: tone.t, value: wrap(audible - frame.frame / FPS) * 1000 });
  }
  return { audio, missingAudio, clicks, rateClicks, offsets, languages };
}

/**
 * Pure: turns one recorded run into the numbers and the failed parts of the bar.
 * @param {{picture: any[], audio: any[], mark: number, end: number}} run
 * @param {{language?: number, pauses?: boolean, seeks?: boolean, avShift?: boolean}} [expected]
 */
function analyseSwitch(run, expected = {}) {
  const { picture, mark, end } = run;
  const timeline = audioTimeline(run.audio);
  const measure = (from, to) => {
    const seen = measurePicture(picture, from, to);
    const heard = measureAudio(timeline, picture, from, to, end);
    return { ...seen, ...heard };
  };
  // Leave out the first moments of a recording, while the worklet's clock mapping settles.
  const before = measure((picture[0]?.t ?? mark) + 500, mark);
  const after = measure(mark, end);
  const tail = measure(Math.max(mark, end - 1500), end);
  const finalOffsets = after.offsets.filter(o => o.t > end - 2500);
  const avOffset = offsets => (offsets.length < MIN_CODES ? null : median(offsets.map(o => o.value)));
  const avBefore = avOffset(before.offsets);
  const avAfter = avOffset(finalOffsets);
  const language = median(after.languages.filter(l => l.t > end - 1500).map(l => l.hz));
  const initial = picture.findLast(row => row.t < mark);
  const changed = picture.find(row => row.t >= mark && row.stream !== initial?.stream);
  // Check callback coverage, not motion. Repeated frames, black and held
  // pictures are observations and must still count against the usual limits.
  const last = picture.at(-1);
  const endObserved = last?.t >= mark && end - last.t <= BAR.freezeMs;
  const endPaused = endObserved && !!last.paused;
  const metrics = {
    freezeMs: Math.round(after.freezeMs),
    gapTiming: after.gapTiming,
    ...after.audio,
    blackMs: Math.round(after.blackMs),
    heldMs: Math.round(after.heldMs),
    unreadableMs: Math.round(after.unreadableMs),
    pausedMs: Math.round(after.pausedMs),
    clicks: after.clicks,
    rateClicks: after.rateClicks,
    backFrames: after.backFrames,
    skipS: Number(after.skipS.toFixed(2)),
    wrongPlaceMs: Math.round(after.wrongPlaceMs),
    tailFrames: tail.moving.length,
    avPairs: finalOffsets.length,
    avShiftMs: avBefore === null || avAfter === null ? null : Math.round(avAfter - avBefore),
    language,
    streamChangedMs: changed ? Math.round(changed.t - mark) : null,
    endPaused,
    endPlaying:
      endObserved &&
      !endPaused &&
      !tail.missingAudio &&
      tail.moving.length >= MIN_CODES &&
      tail.freezeMs < 1000 &&
      tail.audio.silenceMs < 1000,
  };
  const control = {
    freezeMs: Math.round(before.freezeMs),
    gapTiming: before.gapTiming,
    ...before.audio,
    blackMs: Math.round(before.blackMs),
    clicks: before.clicks,
    rateClicks: before.rateClicks,
    frames: before.moving.length,
    avPairs: before.offsets.length,
  };
  const invalid = [];
  if (!initial || mark - initial.t > BAR.freezeMs) invalid.push('missing picture samples before the switch');
  if (!endObserved) invalid.push('missing picture samples at the end');
  if (before.missingAudio) invalid.push('missing audio samples before the switch');
  if (after.missingAudio) invalid.push('missing audio samples after the switch');
  if (control.frames < MIN_CODES) invalid.push('picture code unreadable before the switch');
  if (!expected.pauses && metrics.tailFrames < MIN_CODES) invalid.push('too few moving frames at the end');
  if (expected.avShift !== false) {
    if (avBefore === null) invalid.push('too few paired A/V codes before the switch');
    if (!expected.pauses && avAfter === null) invalid.push('too few paired A/V codes after the switch');
  }
  if (control.freezeMs > BAR.freezeMs) invalid.push('picture unsteady before the switch');
  if (control.silenceMs > BAR.silenceMs) invalid.push('audio unsteady before the switch');
  if (control.blackMs > BAR.blackMs) invalid.push('black before the switch');
  // Native playback clicks by itself when drift correction changes its rate, sometimes between samples,
  // so clicks before the switch are reported in `control` but do not void the run.

  const failed = [];
  for (const name of ['freezeMs', 'silenceMs', 'blackMs', 'clicks']) if (metrics[name] > BAR[name]) failed.push(name);
  if (!expected.seeks)
    for (const name of ['backFrames', 'skipS', 'wrongPlaceMs']) if (metrics[name] > BAR[name]) failed.push(name);
  if (expected.avShift !== false && metrics.avShiftMs !== null && Math.abs(metrics.avShiftMs) > BAR.avShiftMs)
    failed.push('avShiftMs');
  if (expected.language && metrics.language !== expected.language) failed.push('language');
  if (!expected.pauses && metrics.pausedMs > BAR.freezeMs) failed.push('roomPaused');
  if (endObserved && (expected.pauses ? !metrics.endPaused : !tail.missingAudio && !metrics.endPlaying))
    failed.push(expected.pauses ? 'pause' : 'stranded');
  return { metrics, control, invalid, failed };
}

module.exports = { BAR, BITS, CELLS, FPS, SWEEP, analyseSwitch, audioTimeline, installSwitchMeter, workletSource };
