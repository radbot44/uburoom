// @ts-check
// Native pitch preservation can join two unrelated waveform phases when
// entering or leaving a speed correction. Keep a little PCM on both sides
// so a single sharp join can be rounded without muting or retiming a track.
const MASK = 511;

function curvature(samples, i) {
  return Math.abs(samples[(i - 1) & MASK] - 2 * samples[i & MASK] + samples[(i + 1) & MASK]);
}

function isolatedJoin(samples, i) {
  const peak = curvature(samples, i);
  if (peak < 0.0001) return false;
  // A join stands out on *both* sides. Leave sustained treble and the onset
  // of a louder sound alone, even during a correction.
  for (let d = 4; d <= 16; d++) {
    if (4 * Math.max(curvature(samples, i - d), curvature(samples, i + d)) >= peak) return false;
  }
  return true;
}

export class NativeRateJoin {
  constructor(sampleRate) {
    this.rate = sampleRate;
    // A 1 ms Hann kernel. Blend back to the original samples on each side.
    this.radius = Math.max(16, Math.min(48, Math.round(sampleRate / 2000)));
    this.delay = 6 * this.radius;
    this.window = Float32Array.from(
      { length: 2 * this.radius + 1 },
      (_, i) => 0.5 - 0.5 * Math.cos((Math.PI * i) / this.radius),
    );
    this.lanes = [];
    this.cursor = 0;
    this.remaining = 0;
    this.tail = 0;
  }

  rateChange() {
    // Allow for queued audio between the rate write and the decoder splice.
    this.remaining = Math.ceil(this.rate * 0.075);
  }

  smooth(lane, at) {
    const { radius, window } = this;
    const samples = lane.samples;
    for (let i = at - 2 * radius; i <= at + 2 * radius; i++) {
      let sum = 0;
      for (let j = -radius; j <= radius; j++) sum += samples[(i + j) & MASK] * window[j + radius];
      const blend = window[Math.max(0, Math.abs(i - at) - radius) + radius];
      lane.output[i & MASK] += blend * (sum / radius - samples[i & MASK]);
    }
  }

  process(input, output) {
    if (!output.length || (!input.length && !this.tail)) return;
    const frames = output[0].length;
    this.tail = input.length ? this.delay : Math.max(0, this.tail - frames);
    this.lanes.length = output.length;
    for (let c = 0; c < output.length; c++) {
      const lane = (this.lanes[c] ??= {
        samples: new Float32Array(MASK + 1),
        output: new Float32Array(MASK + 1),
        next: 0,
      });
      const source = input[c];
      const target = output[c];
      for (let i = 0; i < frames; i++) {
        const now = this.cursor + i;
        lane.output[now & MASK] = lane.samples[now & MASK] = source ? source[i] : 0;
        if (i < this.remaining && now >= lane.next) {
          const center = now - this.delay / 2;
          if (isolatedJoin(lane.samples, center)) {
            this.smooth(lane, center);
            lane.next = now + 4 * this.radius + 1;
          }
        }
        target[i] = lane.output[(now - this.delay) & MASK];
      }
    }
    this.cursor += frames;
    this.remaining = this.tail ? Math.max(0, this.remaining - frames) : 0;
  }
}

if (typeof globalThis.registerProcessor === 'function') {
  class NativeRateProcessor extends globalThis.AudioWorkletProcessor {
    constructor() {
      super();
      this.join = new NativeRateJoin(globalThis.sampleRate);
      this.port.onmessage = ({ data }) => {
        if (data === 'rate') this.join.rateChange();
      };
    }
    process(inputs, outputs) {
      this.join.process(inputs[0], outputs[0]);
      return true;
    }
  }
  globalThis.registerProcessor('native-rate-join', NativeRateProcessor);
}
