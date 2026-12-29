// @ts-check
/* AudioWorklet PCM ring buffer and multichannel phase-locked WSOLA pitch-preserving rate stretcher
 * for UbuPlayer. Serves as the single hardware audio output master clock for video & subtitles.
 * Channels are discrete and in the output layout's order (stereo, 5.1 or 7.1).
 */

const DEFAULT_SAMPLE_RATE = 48000;
const RING_CAPACITY_SECONDS = 24;
const MAX_CHANNELS = 8;
// Front left, front right and centre carry the phase reference for every channel's grain.
const WSOLA_MATCH_CHANNELS = 3;

function buildHannWindow(length) {
  const win = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / length));
  }
  return win;
}

function channelArrays(count, length) {
  return Array.from({ length: count }, () => new Float32Array(length));
}

/**
 * Pure N-channel PCM ring buffer + phase-locked WSOLA time-stretcher core.
 * Exported so Node unit tests can deterministically verify rate stretching,
 * bit-exact 1.0x passthrough, underrun accounting, and playhead sample tracking.
 */
export class UbuPlayerAudioCore {
  /**
   * @param {{sampleRate?: number, capacityFrames?: number, channels?: number}} [options]
   */
  constructor({ sampleRate = DEFAULT_SAMPLE_RATE, capacityFrames, channels = 2 } = {}) {
    this.sampleRate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
    this.channels = Math.max(1, Math.min(MAX_CHANNELS, Math.round(channels) || 2));
    this.capacity = capacityFrames || this.sampleRate * RING_CAPACITY_SECONDS;
    this.ring = channelArrays(this.channels, this.capacity);
    this.writeIndex = 0;
    this.readPos = 0; // Fractional frame offset from buffer start (monotonic)
    this.writtenTotal = 0; // End of the queued audio, in frames since the last reset
    this.baseMediaSample = 0; // Media timeline sample corresponding to writtenTotal === 0
    this.hasBaseSample = false;
    // PCM that arrived while the ring was full, in arrival order; written as the ring drains.
    /** @type {{sources: (Float32Array|null)[], startSample: number|undefined, frames: number}[]} */
    this.pending = [];
    this.pendingFrames = 0;
    this.playing = false;
    this.playbackRate = 1.0;
    this.volume = 1.0;
    this.muted = false;
    this.eof = false;
    this.eofNotified = false;
    this.underruns = 0;
    this.seekGen = 0;
    this.audioGen = 0;
    this.trackPending = false;

    // Scale WSOLA grain geometry to exact 20ms window / 10ms hop / 5ms search at any hardware sampleRate
    this.wsolaHop = Math.max(64, Math.round(this.sampleRate * 0.01));
    this.wsolaWindow = this.wsolaHop * 2;
    this.wsolaSearch = Math.max(32, Math.round(this.sampleRate * 0.005));
    this.hannWindow = buildHannWindow(this.wsolaWindow);
    this.matchChannels = Math.min(this.channels, WSOLA_MATCH_CHANNELS);

    // WSOLA synthesis FIFO & natural continuation template
    this.outFifo = channelArrays(this.channels, this.wsolaWindow * 4);
    this.outFifoRead = 0;
    this.outFifoWrite = 0;
    this.olaTail = channelArrays(this.channels, this.wsolaHop);
    this.prevCont = channelArrays(this.matchChannels, this.wsolaHop);
    this.lastGrainContPos = 0;
    this.wsolaPrimed = false;

    // D1: Channel-linked 1.5 ms lookahead true-peak limiter (-0.20 dBTP ceiling, 50 ms release)
    this.limiterLookahead = Math.max(32, Math.round(this.sampleRate * 0.0015));
    this.limiterCap = this.limiterLookahead + 4;
    this.limiterBuf = channelArrays(this.channels, this.limiterCap);
    this.limiterReqGain = new Float32Array(this.limiterCap);
    this.limiterReqGain.fill(1.0);
    this.limiterWriteIdx = 0;
    this.limiterReadIdx = 0;
    this.limiterDelayFrames = 0;
    this.limiterGain = 1.0;
    this.limiterCeiling = 0.9772;
    this.limiterReleaseCoeff = Math.exp(-1 / (0.05 * this.sampleRate));
    this.limiterRampLen = Math.max(1, this.limiterLookahead - 4);
    this.limiterRamp = new Float32Array(this.limiterRampLen);
    for (let i = 0; i < this.limiterRampLen; i++) {
      const frac = (i + 1) / this.limiterRampLen;
      this.limiterRamp[i] = 0.5 * (1 - Math.cos(Math.PI * frac));
    }
  }

  reset(mediaSample = 0, { seekGen = this.seekGen, audioGen = this.audioGen } = {}) {
    this.writeIndex = 0;
    this.readPos = 0;
    this.writtenTotal = 0;
    this.baseMediaSample = Math.max(0, Math.round(mediaSample));
    this.hasBaseSample = Number.isFinite(mediaSample) && mediaSample >= 0;
    this.pending = [];
    this.pendingFrames = 0;
    this.eof = false;
    this.eofNotified = false;
    this.seekGen = seekGen;
    this.audioGen = audioGen;
    this.trackPending = false;
    this.resetWsola();
    this.resetLimiter();
  }

  resetLimiter() {
    for (const buf of this.limiterBuf) buf.fill(0);
    this.limiterReqGain.fill(1.0);
    this.limiterWriteIdx = 0;
    this.limiterReadIdx = 0;
    this.limiterDelayFrames = 0;
    this.limiterGain = 1.0;
  }

  resetWsola() {
    this.outFifoRead = 0;
    this.outFifoWrite = 0;
    for (const tail of this.olaTail) tail.fill(0);
    for (const cont of this.prevCont) cont.fill(0);
    this.lastGrainContPos = 0;
    this.wsolaPrimed = false;
  }

  get availableFrames() {
    return Math.max(0, this.writtenTotal - Math.floor(this.readPos));
  }

  get freeFrames() {
    return Math.max(0, this.capacity - this.availableFrames - this.wsolaSearch * 2);
  }

  get fifoFrames() {
    return Math.max(0, this.outFifoWrite - this.outFifoRead);
  }

  /** Exact media sample currently at the output head. */
  get currentMediaSample() {
    const inFifoMediaSamples = this.fifoFrames * this.playbackRate;
    const inLimiterMediaSamples = this.limiterDelayFrames * this.playbackRate;
    const minBase = this.hasBaseSample ? this.baseMediaSample : 0;
    return Math.max(minBase, this.baseMediaSample + this.readPos - inFifoMediaSamples - inLimiterMediaSamples);
  }

  get bufferedSeconds() {
    return (
      (this.availableFrames + this.pendingFrames + (this.fifoFrames + this.limiterDelayFrames) * this.playbackRate) /
      this.sampleRate
    );
  }

  get drained() {
    return this.eof && !this.availableFrames && !this.pendingFrames && !this.fifoFrames && !this.limiterDelayFrames;
  }

  setRate(rate) {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const clamped = Math.max(0.5, Math.min(2.0, rate));
    const wasUnit = Math.abs(this.playbackRate - 1.0) < 0.0002;
    const isUnit = Math.abs(clamped - 1.0) < 0.0002;
    this.playbackRate = clamped;
    if (wasUnit !== isUnit && isUnit) {
      if (this.wsolaPrimed) {
        this.compactFifo();
        const directStart = Math.max(0, Math.min(this.writtenTotal, this.lastGrainContPos));
        const needed = this.outFifoWrite + this.wsolaHop;
        if (needed > this.outFifo[0].length) {
          this.outFifo = this.outFifo.map(fifo => {
            const grown = new Float32Array(needed);
            grown.set(fifo.subarray(0, this.outFifoWrite));
            return grown;
          });
        }
        for (let c = 0; c < this.channels; c++) {
          const fifo = this.outFifo[c];
          const tail = this.olaTail[c];
          for (let i = 0; i < this.wsolaHop; i++) {
            fifo[this.outFifoWrite + i] = tail[i] + this.sampleRing(c, directStart + i) * this.hannWindow[i];
          }
          tail.fill(0);
        }
        this.outFifoWrite += this.wsolaHop;
        this.readPos = Math.min(this.writtenTotal, directStart + this.wsolaHop);
        for (const cont of this.prevCont) cont.fill(0);
        this.lastGrainContPos = 0;
        this.wsolaPrimed = false;
      } else {
        this.readPos = Math.max(0, Math.min(this.writtenTotal, this.readPos - this.fifoFrames));
        this.resetWsola();
      }
    }
  }

  writeZeroFrames(count) {
    if (count <= 0) return;
    const firstPart = Math.min(count, this.capacity - this.writeIndex);
    for (const ch of this.ring) {
      ch.fill(0, this.writeIndex, this.writeIndex + firstPart);
      if (count > firstPart) ch.fill(0, 0, count - firstPart);
    }
    this.writeIndex = (this.writeIndex + count) % this.capacity;
    this.writtenTotal += count;
  }

  // A new language has the same media clock. Keep the buffered track audible until
  // its replacement reaches the running playhead, even if decoding starts late.
  switchTrack(seekGen, audioGen) {
    if (seekGen !== this.seekGen || audioGen <= this.audioGen) return;
    this.audioGen = audioGen;
    this.trackPending = true;
    this.eof = false;
    this.eofNotified = false;
  }

  /**
   * Append planar Float32 PCM frames to the ring buffer. Channels missing from `chunks` are silent.
   * @param {Float32Array[]} chunks one array per channel, in output layout order
   * @param {number} [startSample]
   * @param {boolean} [last] final batch of the incoming track
   */
  push(chunks, startSample, last = false) {
    const frames = chunks?.[0]?.length || 0;
    if (!frames) return 0;
    if (this.trackPending) {
      const head = Math.ceil(this.readPos);
      const start = Number.isFinite(startSample) ? Math.round(startSample) - this.baseMediaSample : head;
      if (start + frames <= head) return 0;
      // A late packet may reach only a few samples past the output head. Keep
      // up to 20 ms of runway for the next decode while the old track covers it.
      const handoff = Math.min(this.writtenTotal, head + Math.ceil(this.sampleRate * 0.02));
      if (this.playing && !last && Number.isFinite(startSample) && start + frames < handoff) return 0;
      // Leave WSOLA and the limiter running. Blend a short overlap in the ring
      // to avoid a click, then let writeChunk trim the already mixed prefix.
      const cut = Math.max(head, start);
      const blend = Math.min(64, Math.max(0, this.writtenTotal - cut), start + frames - cut);
      for (let i = 0; i < blend; i++) {
        const index = (cut + i) % this.capacity;
        const gain = (i + 1) / blend;
        for (let c = 0; c < this.channels; c++) {
          const incoming = chunks[c]?.[cut + i - start] ?? 0;
          this.ring[c][index] += gain * (incoming - this.ring[c][index]);
        }
      }
      this.writtenTotal = Math.min(this.writtenTotal, cut + blend);
      this.writeIndex = this.writtenTotal % this.capacity;
      this.pending.length = 0;
      this.pendingFrames = 0;
      this.trackPending = false;
    }
    const sources = [];
    for (let c = 0; c < this.channels; c++) {
      const src = chunks[c];
      sources.push(src?.length === frames ? src : null);
    }
    this.eof = false;
    this.eofNotified = false;
    this.pending.push({ sources, startSample: Number.isFinite(startSample) ? startSample : undefined, frames });
    this.pendingFrames += frames;
    return this.drainPending();
  }

  /**
   * Move queued PCM into the ring while it has room, in arrival order. PCM never overwrites
   * unread frames or the WSOLA search margin behind the read head; it waits here instead.
   * @returns {number} frames written to the ring
   */
  drainPending() {
    let written = 0;
    while (this.pending.length) {
      const item = this.pending[0];
      const { count, used } = this.writeChunk(item.sources, item.frames, item.startSample);
      written += count;
      if (used >= item.frames) {
        this.pending.shift();
        this.pendingFrames -= item.frames;
        continue;
      }
      if (used > 0) {
        item.sources = item.sources.map(src => (src ? src.subarray(used) : null));
        item.frames -= used;
        if (item.startSample !== undefined) item.startSample += used;
        this.pendingFrames -= used;
      }
      break;
    }
    return written;
  }

  /**
   * Write as much of one chunk as fits.
   * @param {(Float32Array|null)[]} sources
   * @param {number} frames
   * @param {number|undefined} startSample
   * @returns {{count: number, used: number}} frames written, and source frames consumed (written or dropped as overlap)
   */
  writeChunk(sources, frames, startSample) {
    let offset = 0;
    let fadeIncoming = false;
    if (!this.hasBaseSample && Number.isFinite(startSample)) {
      this.baseMediaSample = Math.max(0, Math.round(startSample));
      this.hasBaseSample = true;
    } else if (Number.isFinite(startSample)) {
      // A reset establishes the timeline origin. The first packet may follow a
      // silent interval, just like a gap between two later packets.
      const expectedWriteSample = this.baseMediaSample + this.writtenTotal;
      const delta = Math.round(startSample) - expectedWriteSample;
      if (delta > 2) {
        const gapFrames = Math.min(delta, this.freeFrames);
        if (gapFrames > 0) {
          // Taper trailing samples before silence to avoid step clicks
          const fadeOut = Math.min(64, this.availableFrames);
          for (let i = 0; i < fadeOut; i++) {
            const absIdx = this.writtenTotal - fadeOut + i;
            const ringIdx = absIdx % this.capacity;
            const g = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeOut));
            for (const ch of this.ring) ch[ringIdx] *= g;
          }
          this.writeZeroFrames(gapFrames);
          fadeIncoming = true;
        }
        // The rest of the gap (if the ring filled) is written on a later drain.
        if (gapFrames < delta) return { count: 0, used: 0 };
      } else if (delta < -2) {
        offset = Math.min(frames, -delta);
        if (offset >= frames) return { count: 0, used: frames };
        sources = sources.map(src => (src ? src.subarray(offset) : null));
      }
    }
    const count = Math.min(frames - offset, this.freeFrames);
    if (count <= 0) return { count: 0, used: offset };
    const writeStartTotal = this.writtenTotal;
    const firstPart = Math.min(count, this.capacity - this.writeIndex);
    const rem = count - firstPart;
    for (let c = 0; c < this.channels; c++) {
      const ch = this.ring[c];
      const src = sources[c];
      if (src) {
        ch.set(src.subarray(0, firstPart), this.writeIndex);
        if (rem > 0) ch.set(src.subarray(firstPart, firstPart + rem), 0);
      } else {
        ch.fill(0, this.writeIndex, this.writeIndex + firstPart);
        if (rem > 0) ch.fill(0, 0, rem);
      }
    }
    if (fadeIncoming) {
      const fadeIn = Math.min(64, count);
      for (let i = 0; i < fadeIn; i++) {
        const ringIdx = (writeStartTotal + i) % this.capacity;
        const g = 0.5 * (1 - Math.cos((Math.PI * (i + 1)) / fadeIn));
        for (const ch of this.ring) ch[ringIdx] *= g;
      }
    }
    this.writeIndex = (this.writeIndex + count) % this.capacity;
    this.writtenTotal += count;
    return { count, used: offset + count };
  }

  sampleRing(channel, absIndex) {
    if (absIndex < 0 || absIndex >= this.writtenTotal) return 0;
    return this.ring[channel][absIndex % this.capacity];
  }

  compactFifo() {
    if (this.outFifoRead === 0) return;
    const remaining = this.outFifoWrite - this.outFifoRead;
    if (remaining > 0) {
      for (const fifo of this.outFifo) fifo.copyWithin(0, this.outFifoRead, this.outFifoWrite);
    }
    this.outFifoRead = 0;
    this.outFifoWrite = Math.max(0, remaining);
  }

  /** Normalized cross-correlation of a candidate grain start against the continuation template. */
  matchScore(candStart) {
    let dot = 0;
    let normCand = 1e-7;
    for (let k = 0; k < this.wsolaHop; k += 2) {
      const idx = (candStart + k) % this.capacity;
      for (let c = 0; c < this.matchChannels; c++) {
        const s = this.ring[c][idx];
        dot += s * this.prevCont[c][k];
        normCand += s * s;
      }
    }
    return dot / Math.sqrt(normCand);
  }

  synthesizeWsolaGrain() {
    const minNeeded = this.wsolaWindow + this.wsolaSearch + 2;
    if (this.writtenTotal - Math.floor(this.readPos) < minNeeded && !this.eof) return false;
    const avail = this.writtenTotal - Math.floor(this.readPos);
    if (avail <= 0) return false;

    const center = Math.round(this.readPos);
    let bestOffset = 0;
    if (this.wsolaPrimed && avail >= this.wsolaWindow + this.wsolaSearch) {
      // Search both sides of the nominal position. Frames behind the read head stay intact
      // because writes keep a 2x search margin free (freeFrames); never reach past the oldest kept frame.
      const minDelta = Math.max(-this.wsolaSearch, Math.max(0, this.writtenTotal - this.capacity) - center);
      const maxDelta = Math.min(this.wsolaSearch, this.writtenTotal - this.wsolaWindow - center);
      let bestScore = -Infinity;
      // Step by 2 samples for fast coarse match, then refine +/-1 around winner
      for (let delta = minDelta; delta <= maxDelta; delta += 2) {
        const candStart = center + delta;
        if (candStart < 0 || candStart + this.wsolaHop >= this.writtenTotal) continue;
        const score = this.matchScore(candStart);
        if (score > bestScore) {
          bestScore = score;
          bestOffset = delta;
        }
      }
      for (const refine of [bestOffset - 1, bestOffset + 1]) {
        if (refine < minDelta || refine > maxDelta) continue;
        const candStart = center + refine;
        if (candStart < 0 || candStart + this.wsolaHop >= this.writtenTotal) continue;
        const score = this.matchScore(candStart);
        if (score > bestScore) {
          bestScore = score;
          bestOffset = refine;
        }
      }
    }

    const grainStart = Math.max(0, Math.min(Math.max(0, this.writtenTotal - 1), center + bestOffset));
    if (this.outFifoWrite + this.wsolaHop > this.outFifo[0].length) {
      this.compactFifo();
    }

    for (let c = 0; c < this.channels; c++) {
      const fifo = this.outFifo[c];
      const tail = this.olaTail[c];
      // Overlap-add first half (0..wsolaHop-1) with previous tail, emit to FIFO
      for (let i = 0; i < this.wsolaHop; i++) {
        const w = this.hannWindow[i];
        const s = this.sampleRing(c, grainStart + i);
        fifo[this.outFifoWrite + i] = (this.wsolaPrimed ? tail[i] : s * (1 - w)) + s * w;
      }
      // Store second half (wsolaHop..wsolaWindow-1) as next overlap tail
      for (let i = 0; i < this.wsolaHop; i++) {
        tail[i] = this.sampleRing(c, grainStart + this.wsolaHop + i) * this.hannWindow[this.wsolaHop + i];
      }
    }
    // Natural continuation template begins at grainStart + wsolaHop
    for (let c = 0; c < this.matchChannels; c++) {
      const cont = this.prevCont[c];
      for (let i = 0; i < this.wsolaHop; i++) cont[i] = this.sampleRing(c, grainStart + this.wsolaHop + i);
    }
    this.outFifoWrite += this.wsolaHop;

    this.lastGrainContPos = grainStart + this.wsolaHop;
    this.wsolaPrimed = true;
    this.readPos = Math.min(this.writtenTotal, this.readPos + this.wsolaHop * this.playbackRate);
    return true;
  }

  evaluateTruePeakAtWriteOffset(cap) {
    const d = this.limiterDelayFrames;
    const m3 = (this.limiterWriteIdx - 1 + cap) % cap;
    const m2 = d >= 2 ? (m3 - 1 + cap) % cap : m3;
    const m1 = d >= 3 ? (m2 - 1 + cap) % cap : m2;
    const m0 = d >= 4 ? (m1 - 1 + cap) % cap : m1;

    let maxAbs = 0;
    for (const buf of this.limiterBuf) {
      const s0 = d >= 4 ? Math.abs(buf[m0]) : 0;
      const s1 = d >= 3 ? Math.abs(buf[m1]) : 0;
      const s2 = d >= 2 ? Math.abs(buf[m2]) : 0;
      const s3 = Math.abs(buf[m3]);
      maxAbs = Math.max(maxAbs, s0, s1, s2, s3);
    }
    if (maxAbs <= 0.75) return;

    let tp = maxAbs;
    if (d >= 4) {
      // 4x Catmull-Rom inter-sample true peak across [0.25, 0.50, 0.75]
      for (const buf of this.limiterBuf) {
        const s0 = buf[m0],
          s1 = buf[m1],
          s2 = buf[m2],
          s3 = buf[m3];
        const a0 = -0.5 * s0 + 1.5 * s1 - 1.5 * s2 + 0.5 * s3;
        const a1 = s0 - 2.5 * s1 + 2.0 * s2 - 0.5 * s3;
        const a2 = -0.5 * s0 + 0.5 * s2;
        for (let phase = 1; phase <= 3; phase++) {
          const t = phase * 0.25;
          const v = Math.abs(((a0 * t + a1) * t + a2) * t + s1);
          if (v > tp) tp = v;
        }
      }
    }

    if (tp > this.limiterCeiling) {
      const gReq = this.limiterCeiling / tp;
      if (gReq < this.limiterReqGain[m3]) this.limiterReqGain[m3] = gReq;
      if (d >= 2 && gReq < this.limiterReqGain[m2]) this.limiterReqGain[m2] = gReq;
      if (d >= 3 && gReq < this.limiterReqGain[m1]) this.limiterReqGain[m1] = gReq;
      if (d >= 4 && gReq < this.limiterReqGain[m0]) this.limiterReqGain[m0] = gReq;
      const rampBase = d >= 4 ? m0 : m1;
      const rampMax = Math.min(this.limiterRampLen, Math.max(0, d - 4));
      for (let j = 1; j <= rampMax; j++) {
        const idx = (rampBase - j + cap) % cap;
        const w = this.limiterRamp[j - 1];
        const r = gReq + (1.0 - gReq) * w;
        if (r < this.limiterReqGain[idx]) this.limiterReqGain[idx] = r;
      }
    }
  }

  /** Emit the oldest limiter frame into `outs[*][outIdx]`, scaled by `gain`. */
  popLimiterFrame(cap, outs, outIdx, gain) {
    const targetGain = this.limiterReqGain[this.limiterReadIdx];
    this.limiterReqGain[this.limiterReadIdx] = 1.0;
    if (targetGain < this.limiterGain) {
      this.limiterGain = targetGain;
    } else if (this.limiterGain < targetGain) {
      this.limiterGain = targetGain - (targetGain - this.limiterGain) * this.limiterReleaseCoeff;
      if (targetGain - this.limiterGain < 1e-6) this.limiterGain = targetGain;
    }
    for (let c = 0; c < this.channels; c++) {
      outs[c][outIdx] = this.limiterBuf[c][this.limiterReadIdx] * this.limiterGain * gain;
    }
    this.limiterReadIdx = (this.limiterReadIdx + 1) % cap;
    this.limiterDelayFrames--;
  }

  /** Feed frame `srcIdx` of `sources` through the limiter; the delayed output lands in `outs[*][outIdx]`. */
  stepLimiter(sources, srcIdx, outs, outIdx, gain) {
    const cap = this.limiterCap;
    for (let c = 0; c < this.channels; c++) this.limiterBuf[c][this.limiterWriteIdx] = sources[c][srcIdx];
    this.limiterReqGain[this.limiterWriteIdx] = 1.0;
    this.limiterWriteIdx = (this.limiterWriteIdx + 1) % cap;
    this.limiterDelayFrames++;
    this.evaluateTruePeakAtWriteOffset(cap);
    if (this.limiterDelayFrames <= this.limiterLookahead) return;
    this.popLimiterFrame(cap, outs, outIdx, gain);
  }

  drainLimiterTailFrame(outs, outIdx, gain) {
    const cap = this.limiterCap;
    for (const buf of this.limiterBuf) buf[this.limiterWriteIdx] = 0;
    this.limiterReqGain[this.limiterWriteIdx] = 1.0;
    this.limiterWriteIdx = (this.limiterWriteIdx + 1) % cap;
    this.limiterDelayFrames++;
    this.evaluateTruePeakAtWriteOffset(cap);
    this.popLimiterFrame(cap, outs, outIdx, gain);
    this.limiterDelayFrames--;
  }

  /**
   * Render `outs[0].length` frames into one output array per channel.
   * @param {Float32Array[]} outs
   * @returns {{rendered: number, underrun: boolean, ended: boolean}}
   */
  render(outs) {
    const frames = outs[0].length;
    for (const out of outs) out.fill(0);
    if (this.pending.length) this.drainPending();
    if (!this.playing) return { rendered: 0, underrun: false, ended: false };

    const gain = this.muted ? 0 : this.volume;
    const isUnitRate = Math.abs(this.playbackRate - 1.0) < 0.0002;
    let take = 0;

    if (isUnitRate) {
      const fifoTake = Math.min(frames, this.fifoFrames);
      for (let i = 0; i < fifoTake; i++) {
        this.stepLimiter(this.outFifo, this.outFifoRead + i, outs, i, gain);
      }
      this.outFifoRead += fifoTake;
      if (this.outFifoRead === this.outFifoWrite) {
        this.outFifoRead = 0;
        this.outFifoWrite = 0;
      }
      const startInt = Math.floor(this.readPos);
      const avail = Math.max(0, this.writtenTotal - startInt);
      const ringTake = Math.min(frames - fifoTake, avail);
      for (let i = 0; i < ringTake; i++) {
        this.stepLimiter(this.ring, (startInt + i) % this.capacity, outs, fifoTake + i, gain);
      }
      this.readPos = startInt + ringTake;
      take = fifoTake + ringTake;
    } else {
      while (this.fifoFrames < frames) {
        if (!this.synthesizeWsolaGrain()) break;
      }
      take = Math.min(frames, this.fifoFrames);
      for (let i = 0; i < take; i++) {
        this.stepLimiter(this.outFifo, this.outFifoRead + i, outs, i, gain);
      }
      this.outFifoRead += take;
      if (this.outFifoRead === this.outFifoWrite) {
        this.outFifoRead = 0;
        this.outFifoWrite = 0;
      }
    }

    let drain = 0;
    if (
      this.eof &&
      take < frames &&
      this.availableFrames === 0 &&
      this.pendingFrames === 0 &&
      this.fifoFrames === 0 &&
      this.limiterDelayFrames > 0
    ) {
      drain = Math.min(frames - take, this.limiterDelayFrames);
      for (let i = 0; i < drain; i++) {
        this.drainLimiterTailFrame(outs, take + i, gain);
      }
    }

    const totalOut = take + drain;
    const underrun = take < frames && !this.eof;
    if (underrun) this.underruns++;
    const ended = this.drained && totalOut < frames;
    return { rendered: totalOut, underrun, ended };
  }
}

if (typeof globalThis.AudioWorkletProcessor === 'function' && typeof globalThis.registerProcessor === 'function') {
  class UbuPlayerProcessor extends globalThis.AudioWorkletProcessor {
    constructor(options) {
      super();
      const rate = options?.processorOptions?.sampleRate || globalThis.sampleRate || DEFAULT_SAMPLE_RATE;
      const channels = options?.outputChannelCount?.[0] || 2;
      this.core = new UbuPlayerAudioCore({ sampleRate: rate, channels });
      this.workerPort = null;
      this.quantaCount = 0;
      this.clockDirty = false;
      this.scratch = null;
      this.port.onmessage = event => this.handleMessage(event.data, event.ports);
    }

    handleMessage(msg, ports) {
      if (!this.core || !msg || typeof msg !== 'object') return;
      if (msg.type === 'retire') {
        this.core = null;
        this.scratch = null;
        if (this.workerPort) {
          this.workerPort.onmessage = null;
          this.workerPort.close();
          this.workerPort = null;
        }
        this.port.onmessage = null;
        this.port.close();
        return;
      }
      if (msg.type === 'attachWorkerPort' && ports?.[0]) {
        if (this.workerPort) {
          this.workerPort.onmessage = null;
          this.workerPort.close();
        }
        this.workerPort = ports[0];
        this.workerPort.onmessage = ev => this.handleWorkerMessage(ev.data);
        return;
      }
      if (msg.type === 'play') {
        this.core.playing = true;
        this.emitClock(true);
        return;
      }
      if (msg.type === 'pause') {
        this.core.playing = false;
        this.emitClock(true);
        return;
      }
      if (msg.type === 'rate') {
        this.core.setRate(msg.rate);
        this.emitClock(true);
        return;
      }
      if (msg.type === 'volume') {
        if (Number.isFinite(msg.volume)) this.core.volume = Math.max(0, Math.min(1, msg.volume));
        if (typeof msg.muted === 'boolean') this.core.muted = msg.muted;
        return;
      }
      if (msg.type === 'reset' || msg.type === 'pcm') {
        this.handleWorkerMessage(msg);
      }
    }

    handleWorkerMessage(msg) {
      if (!this.core || !msg || typeof msg !== 'object') return;
      // Page and decoder use different ports. An old reset can arrive after a
      // newer seek or track selection and must not roll the ring back.
      if (msg.seekGen < this.core.seekGen || msg.audioGen < this.core.audioGen) return;
      if (msg.type === 'switchTrack') {
        this.core.switchTrack(msg.seekGen, msg.audioGen);
        this.clockDirty = true;
        return;
      }
      if (msg.type === 'reset') {
        this.core.reset(msg.startSample ?? 0, { seekGen: msg.seekGen, audioGen: msg.audioGen });
        this.emitClock(true);
        return;
      }
      if (msg.type === 'pcm') {
        if (Number.isInteger(msg.seekGen)) this.core.seekGen = msg.seekGen;
        if (Number.isInteger(msg.audioGen)) this.core.audioGen = msg.audioGen;
        this.core.push(Array.isArray(msg.channels) ? msg.channels : [], msg.startSample, msg.eof);
        if (msg.eof) this.core.eof = true;
        this.clockDirty = true;
        this.emitWorkerCapacity();
        return;
      }
      if (msg.type === 'eof') {
        if (msg.seekGen === this.core.seekGen && msg.audioGen === this.core.audioGen) {
          this.core.eof = true;
          this.clockDirty = true;
        }
      }
    }

    emitWorkerCapacity() {
      if (!this.workerPort) return;
      this.workerPort.postMessage({
        type: 'audioState',
        freeFrames: this.core.freeFrames,
        bufferedSeconds: this.core.bufferedSeconds,
        mediaSample: this.core.currentMediaSample,
        seekGen: this.core.seekGen,
        audioGen: this.core.audioGen,
      });
    }

    emitClock(force = false) {
      // Paused prefill and a final short batch still need to reach the page.
      // Once stable, neither a paused nor a drained ring needs a heartbeat.
      if (!force) {
        if (this.quantaCount % 12 !== 0) return;
        if (!this.clockDirty && (!this.core.playing || this.core.eofNotified)) return;
      }
      this.clockDirty = false;
      this.port.postMessage({
        type: 'clock',
        contextTime: globalThis.currentTime,
        contextFrame: globalThis.currentFrame,
        mediaSample: this.core.currentMediaSample,
        bufferedSeconds: this.core.bufferedSeconds,
        underruns: this.core.underruns,
        playing: this.core.playing,
        playbackRate: this.core.playbackRate,
        inputEnded: this.core.eof,
        eofDrained: this.core.drained,
        seekGen: this.core.seekGen,
        audioGen: this.core.audioGen,
      });
      this.emitWorkerCapacity();
    }

    process(_inputs, outputs) {
      if (!this.core) return false;
      const out = outputs[0];
      if (!out || out.length === 0) return true;
      let ended;
      if (out.length >= this.core.channels) {
        ({ ended } = this.core.render(out.length === this.core.channels ? out : out.slice(0, this.core.channels)));
      } else {
        // The browser gave fewer channels than the node asked for: render all, then fold the
        // front pair into a mono first output and keep whichever discrete channels remain.
        const frames = out[0].length;
        if (!this.scratch || this.scratch[0].length !== frames) {
          this.scratch = channelArrays(this.core.channels, frames);
        }
        ({ ended } = this.core.render(this.scratch));
        if (out.length === 1) {
          const left = this.scratch[0];
          const right = this.scratch[1] || left;
          for (let i = 0; i < frames; i++) out[0][i] = 0.5 * (left[i] + right[i]);
        } else {
          for (let c = 0; c < out.length; c++) out[c].set(this.scratch[c]);
        }
      }
      this.quantaCount++;
      this.emitClock(ended && !this.core.eofNotified);
      // The page owns pause/play. An incoming track can still be preparing
      // when the outgoing PCM ends, and a splice inherits the play state.
      if (ended) this.core.eofNotified = true;
      return true;
    }
  }

  globalThis.registerProcessor('ubuplayer-worklet', UbuPlayerProcessor);
}
