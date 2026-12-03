'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

const { createUbuPlayerAdapter } = require('../shared/sync/player-adapter.mjs');
const { createMediaSurface } = require('../web/media-surface.js');
const { uburoomSubtitles } = require('../web/watch-subtitles.js');
const preferencesMod = require('../web/watch/preferences.js');
const roomMod = require('../web/watch/room.js');
const { mountModule, element, stubDocument } = require('./helpers/watch-module.js');

test('iPhone viewers can reverse local-file opt-out without resetting their native room stream', async () => {
  const commands = [];
  let saved = { useUbuPlayer: false };
  let returnsToRoom = 0;
  const mounted = mountModule(preferencesMod, {
    config: { ubuplayer: true },
    state: { mediaId: 'movie', mediaVersion: 'v1', format: 'mp4' },
    document: (() => {
      const doc = stubDocument();
      return { getElementById: id => (id.endsWith('-group') ? null : doc.getElementById(id)) };
    })(),
    navigator: { userAgent: 'iPhone' },
    localStorage: {
      getItem: key => (key === 'uburoom.player' ? JSON.stringify(saved) : null),
      setItem: (_, json) => {
        saved = JSON.parse(json);
      },
    },
    subtitleLayout() {},
    VideoDecoder: function FakeVD() {},
    AudioWorkletNode: function FakeAW() {},
    OffscreenCanvas: function FakeOC() {},
    Worker: function FakeW() {},
    execute: async command => commands.push(command),
    useRoomStream: async () => {
      returnsToRoom++;
    },
  });
  try {
    const toggle = mounted.view.document.getElementById('ubuplayer-enabled');
    assert.equal(toggle.checked, false);
    assert.equal(toggle.disabled, false);
    assert.equal(mounted.api.canUseUbuPlayer({ localFile: true }), false);
    toggle.checked = true;
    await toggle.listeners.change();
    assert.equal(saved.useUbuPlayer, true);
    assert.equal(mounted.api.canUseUbuPlayer({ localFile: true }), true);
    assert.equal(mounted.api.viewerPreferences().ubuplayer, false);
    assert.equal(returnsToRoom, 0);

    mounted.view.state.format = 'local';
    toggle.checked = false;
    await toggle.listeners.change();
    assert.equal(saved.useUbuPlayer, false);
    assert.equal(mounted.api.canUseUbuPlayer({ localFile: true }), false);
    assert.equal(returnsToRoom, 1);
    assert.deepEqual(commands, []);
  } finally {
    mounted.restore();
  }
});

// Bit-writer + Annex B emulation-prevention byte injector for building exact HEVC NAL 62 RPU payloads.
class BitBuilder {
  constructor() {
    this.bits = [];
  }
  u(val, n) {
    const unsigned = val >>> 0;
    for (let i = n - 1; i >= 0; i--) this.bits.push((unsigned >>> i) & 1);
  }
  s(val, n) {
    const unsigned = val < 0 ? 2 ** n + val : val;
    for (let i = n - 1; i >= 0; i--) {
      this.bits.push(Math.floor(unsigned / 2 ** i) & 1);
    }
  }
  ue(val) {
    const v = val + 1;
    const len = 31 - Math.clz32(v);
    for (let i = 0; i < len; i++) this.bits.push(0);
    this.u(v, len + 1);
  }
  se(val) {
    const codeNum = val <= 0 ? -2 * val : 2 * val - 1;
    this.ue(codeNum);
  }
  toBytesWithEpb() {
    // Append trailing RBSP stop bit + zero padding
    this.bits.push(1);
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    const rbsp = new Uint8Array(this.bits.length / 8);
    for (let i = 0; i < rbsp.length; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | this.bits[i * 8 + j];
      rbsp[i] = b;
    }
    // Keep 2-byte HEVC NAL header raw, apply EPB escaping to RBSP body
    const out = [rbsp[0], rbsp[1]];
    let zeros = 0;
    for (let i = 2; i < rbsp.length; i++) {
      const byte = rbsp[i];
      if (zeros === 2 && byte <= 3) {
        out.push(0x03);
        zeros = 0;
      }
      out.push(byte);
      zeros = byte === 0 ? zeros + 1 : 0;
    }
    return new Uint8Array(out);
  }
}

test('UbuPlayerAudioCore keeps 5.1 channels discrete through WSOLA stretching and limits them together', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const sr = 48000;
  // Front left, centre and right surround carry tones; front right, LFE and left surround are silent.
  const tones = [300, 0, 500, 0, 0, 800];
  const input = tones.map(f => {
    const plane = new Float32Array(sr * 2);
    for (let i = 0; f && i < plane.length; i++) plane[i] = 0.5 * Math.sin((2 * Math.PI * f * i) / sr);
    return plane;
  });
  const power = (plane, f) => {
    const coeff = 2 * Math.cos((2 * Math.PI * f) / sr);
    let s1 = 0;
    let s2 = 0;
    for (let i = 4800; i < plane.length; i++) {
      const v = plane[i] + coeff * s1 - s2;
      s2 = s1;
      s1 = v;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  };
  const renderSecond = core => {
    const out = tones.map(() => new Float32Array(sr));
    for (let off = 0; off < sr; off += 128) core.render(out.map(p => p.subarray(off, off + 128)));
    return out;
  };

  for (const rate of [1, 1.03, 0.97]) {
    const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 6 });
    core.reset(0, { seekGen: 1, audioGen: 1 });
    core.push(input, 0);
    core.setRate(rate);
    core.playing = true;
    const out = renderSecond(core);
    out.forEach((plane, c) => {
      if (!tones[c]) {
        assert.ok(
          plane.every(v => v === 0),
          `${rate}x: silent channel ${c} stays silent`,
        );
        return;
      }
      const own = power(plane, tones[c]);
      for (const f of tones) {
        if (f && f !== tones[c]) assert.ok(power(plane, f) < own * 0.05, `${rate}x: channel ${c} picked up ${f} Hz`);
      }
    });
    assert.ok(Math.abs(core.currentMediaSample - sr * rate) < 1200, `${rate}x media clock`);
  }

  // A centre peak pulls every channel down by the same gain, so the image does not shift.
  const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 6 });
  core.reset(0, { seekGen: 1, audioGen: 1 });
  const loud = tones.map((_, c) => new Float32Array(4800).fill(c === 2 ? 1.6 : 0.4));
  core.push(loud, 0);
  core.playing = true;
  const out = tones.map(() => new Float32Array(2048));
  core.render(out);
  const i = 2000;
  assert.ok(Math.abs(out[2][i]) <= core.limiterCeiling + 1e-6, 'centre held at the ceiling');
  assert.ok(Math.abs(out[0][i] / out[2][i] - 0.25) < 1e-6, 'front keeps its level relative to the centre');
  assert.ok(Math.abs(out[5][i] / out[2][i] - 0.25) < 1e-6, 'surround keeps its level relative to the centre');
});

test('UbuPlayerAudioCore queues PCM beyond ring capacity instead of replacing it with silence', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const sr = 8000;
  const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 1, capacityFrames: sr * 2 });
  core.reset(0, { seekGen: 1, audioGen: 1 });
  // One low-bitrate demux batch can decode to more audio than the ring holds: send 3 s, then 1 s more.
  const ramp = (start, frames) => Float32Array.from({ length: frames }, (_, i) => 0.1 + ((start + i) % 100) / 1000);
  core.push([ramp(0, sr * 3)], 0);
  core.push([ramp(sr * 3, sr)], sr * 3);
  assert.ok(Math.abs(core.bufferedSeconds - 4) < 0.01, 'queued PCM counts as buffered, so the worker stops reading');
  core.playing = true;
  const out = new Float32Array(sr * 4);
  for (let off = 0; off < out.length; off += 128) core.render([out.subarray(off, off + 128)]);
  const delay = core.limiterLookahead;
  for (let i = 0; i + delay < out.length; i += 97) {
    const want = 0.1 + (i % 100) / 1000;
    assert.ok(Math.abs(out[i + delay] - want) < 1e-6, `frame ${i} plays the pushed sample, not silence`);
  }
  assert.equal(core.pendingFrames, 0);
});

test('UbuPlayerAudioCore WSOLA searches behind the nominal read position as well as ahead', async () => {
  const { UbuPlayerAudioCore } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const sr = 48000;
  const core = new UbuPlayerAudioCore({ sampleRate: sr, channels: 1 });
  core.reset(0, { seekGen: 1, audioGen: 1 });
  core.push([Float32Array.from({ length: sr * 2 }, (_, i) => Math.sin((2 * Math.PI * 150 * i) / sr))], 0);
  core.setRate(1.04);
  core.playing = true;
  const offsets = [];
  const match = core.matchScore.bind(core);
  core.matchScore = cand => {
    offsets.push(cand - Math.round(core.readPos));
    return match(cand);
  };
  const out = new Float32Array(sr);
  for (let off = 0; off < out.length; off += 128) core.render([out.subarray(off, off + 128)]);
  assert.ok(Math.min(...offsets) <= -core.wsolaSearch + 2, 'candidates reach the full backward search window');
});

test('createUbuPlayerAdapter and UbuPlayerAudioCore provide pitch-preserved WSOLA sync and start-delay telemetry', async () => {
  const workletMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const { UbuPlayerAudioCore } = workletMod;

  // 1. Verify bit-exact 1.0x passthrough (below -0.2 dBTP limiter ceiling, delayed by limiterLookahead)
  const core1x = new UbuPlayerAudioCore({ sampleRate: 48000 });
  const totalIn = 4800; // 100 ms
  const inL = new Float32Array(totalIn);
  const inR = new Float32Array(totalIn);
  for (let i = 0; i < totalIn; i++) {
    inL[i] = 0.85 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    inR[i] = 0.85 * Math.cos((2 * Math.PI * 440 * i) / 48000);
  }
  core1x.reset(48000, { seekGen: 1, audioGen: 1 });
  core1x.push([inL, inR], 48000);
  core1x.playing = true;
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  core1x.render([outL, outR]);
  const d = core1x.limiterLookahead;
  for (let i = 0; i < d; i++) {
    assert.equal(outL[i], 0);
    assert.equal(outR[i], 0);
  }
  for (let i = d; i < 128; i++) {
    assert.ok(Math.abs(outL[i] - inL[i - d]) < 1e-6, '1.0x passthrough preserves exact Float32 samples');
    assert.ok(Math.abs(outR[i] - inR[i - d]) < 1e-6);
  }
  assert.equal(core1x.currentMediaSample, 48000 + 128 - d);

  // 2. Verify WSOLA micro-rate stretching at 1.03x and 0.97x preserves 440 Hz pitch while advancing media clock at target rate
  for (const rate of [1.03, 0.97]) {
    const core = new UbuPlayerAudioCore({ sampleRate: 48000 });
    const twoSec = 96000;
    const toneL = new Float32Array(twoSec);
    const toneR = new Float32Array(twoSec);
    for (let i = 0; i < twoSec; i++) {
      const v = 0.8 * Math.sin((2 * Math.PI * 440 * i) / 48000);
      toneL[i] = v;
      toneR[i] = v;
    }
    core.reset(0, { seekGen: 1, audioGen: 1 });
    core.push([toneL, toneR], 0);
    core.setRate(rate);
    core.playing = true;

    const renderedOut = new Float32Array(48000); // Render 1.000s of wall-clock audio output
    const bufL = new Float32Array(128);
    const bufR = new Float32Array(128);
    for (let off = 0; off < renderedOut.length; off += 128) {
      const len = Math.min(128, renderedOut.length - off);
      const subL = bufL.subarray(0, len);
      const subR = bufR.subarray(0, len);
      core.render([subL, subR]);
      renderedOut.set(subL, off);
    }

    const expectedMediaSamples = 48000 * rate;
    assert.ok(
      Math.abs(core.currentMediaSample - expectedMediaSamples) < 1200,
      `At ${rate}x, media playhead (${core.currentMediaSample}) tracks expected ${expectedMediaSamples}`,
    );

    // Measure zero-crossings over steady-state [0.1s..0.9s] to confirm 440 Hz pitch is preserved
    let positiveCrossings = 0;
    const startIdx = 4800;
    const endIdx = 43200; // 0.8s window -> expected ~352 cycles of 440 Hz
    for (let i = startIdx + 1; i < endIdx; i++) {
      if (renderedOut[i - 1] <= 0 && renderedOut[i] > 0) positiveCrossings++;
    }
    const measuredHz = positiveCrossings / 0.8;
    assert.ok(
      Math.abs(measuredHz - 440) < 6,
      `Expected pitch-preserved ~440 Hz at ${rate}x, measured ${measuredHz.toFixed(1)} Hz`,
    );
  }

  // 3. Verify createUbuPlayerAdapter contract + measureStart()
  const listeners = new Map();
  let frameCb = null;
  const fakeUbu = {
    readyState: 4,
    currentTime: 12.5,
    duration: 120,
    paused: true,
    ended: false,
    seeking: false,
    playbackRate: 1,
    volume: 1,
    muted: false,
    buffered: { length: 1, start: () => 10, end: () => 35 },
    seek(t) {
      this.currentTime = t;
    },
    setPlaybackRate(r) {
      this.playbackRate = r;
    },
    setAudio(v, m) {
      this.volume = v;
      this.muted = m;
    },
    play() {
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    requestVideoFrameCallback(cb) {
      frameCb = cb;
      return 7;
    },
    cancelVideoFrameCallback() {
      frameCb = null;
    },
  };

  const adapter = createUbuPlayerAdapter(fakeUbu);
  assert.equal(adapter.hasFrameEvidence, true);
  assert.equal(adapter.supportsRateSync, true);
  assert.equal(adapter.bufferModel, 'ranges');
  assert.equal(adapter.bufferedAhead(12.5), 22.5);
  assert.equal(adapter.isBufferedAt(12.5), true);
  adapter.setPlaybackRate(1.02);
  assert.equal(adapter.playbackRate(), 1.02);
  adapter.setAudio(0.45, true);
  assert.equal(fakeUbu.volume, 0.45);
  assert.equal(fakeUbu.muted, true);

  const startPromise = adapter.measureStart();
  await adapter.play();
  const now = performance.now();
  frameCb(now + 18, { expectedDisplayTime: now + 18, mediaTime: 12.54 });
  const delayMs = await startPromise;
  assert.ok(Number.isFinite(delayMs) && delayMs >= 0);
});

test('Dolby Vision RPU parser, NAL 62/63 inspector, BT.2390 tonemap uniforms, and zero-clamp VideoFrame wrapper match libplacebo', async () => {
  const gpuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-gpu.js')).href);
  const {
    createDoviRpuContext,
    parseDolbyVisionRpu,
    inspectHevcPacket,
    computeTonemapUniforms,
    wrapFramePreventingSdrClamp,
  } = gpuMod;

  // Build a bit-exact DV Profile 5 NAL 62 RPU with EPB escaping (0x00 0x00 0x00 -> 0x00 0x00 0x03 0x00)
  const r = new BitBuilder();
  r.u(62 << 1, 8);
  r.u(1, 8);
  r.u(25, 8); // nal_prefix = 25
  r.u(2, 6); // rpu_type = 2
  r.u(18, 11); // rpu_format = 18
  r.u(0, 4); // vdr_rpu_profile = 0
  r.u(0, 4); // vdr_rpu_level = 0
  r.u(1, 1); // vdr_seq_info_present_flag = 1
  r.u(0, 1); // chroma_resampling_explicit_filter_flag = 0
  r.u(0, 2); // coef_data_type = 0
  r.ue(23); // coef_log2_denom = 23
  r.u(0, 2); // vdr_rpu_normalized_idc = 0
  r.u(1, 1); // bl_video_full_range_flag = 1 -> Profile 5
  r.ue(2); // bl_bit_depth_minus8 = 2 (10-bit)
  r.ue(2); // el_bit_depth_minus8 = 2
  r.ue(4); // vdr_bit_depth_minus8 = 4 (12-bit)
  r.u(0, 1); // spatial_resampling_filter_flag = 0
  r.u(0, 3); // reserved_zero_3bits
  r.u(1, 1); // el_spatial_resampling_filter_flag = 1
  r.u(1, 1); // disable_residual_flag = 1
  r.u(1, 1); // vdr_dm_metadata_present_flag = 1
  r.u(0, 1); // use_prev_vdr_rpu_flag = 0
  r.ue(0); // vdr_rpu_id = 0
  r.ue(1); // mapping_color_space = 1 (IPTPQc2)
  r.ue(0); // mapping_chroma_format_idc = 0
  for (let c = 0; c < 3; c++) {
    r.ue(0); // num_pivots_minus2 = 0 (2 pivots)
    r.u(0, 10);
    r.u(1023, 10);
  }
  r.ue(0); // num_x_partitions_minus1 = 0
  r.ue(0); // num_y_partitions_minus1 = 0
  // Component 0 & 1: polynomial order 1 (y = 0 + 1.0 * x); Component 2: MMR order 1
  for (let c = 0; c < 2; c++) {
    r.ue(0); // mapping_idc = 0 (polynomial)
    r.ue(0); // poly_order_minus1 = 0 -> order 1
    r.u(0, 1); // linear_interp_flag = 0
    r.se(0); // coef_int[0] = 0
    r.u(0, 23); // coef_frac[0] = 0
    r.se(1); // coef_int[1] = 1
    r.u(0, 23); // coef_frac[1] = 0
  }
  // Component 2: MMR order 1
  r.ue(1); // mapping_idc = 1 (MMR)
  r.u(0, 2); // mmr_order_minus1 = 0 -> order 1
  r.se(0); // mmr_constant_int = 0
  r.u(0, 23); // mmr_constant_frac = 0
  for (let j = 0; j < 7; j++) {
    r.se(j === 2 ? 1 : 0);
    r.u(0, 23);
  }
  // DM metadata matching FFmpeg 6.1 vdr_dm_metadata_payload
  r.ue(0); // affected_dm_metadata_id = 0
  r.ue(0); // current_dm_metadata_id = 0
  r.ue(0); // scene_refresh_flag = 0
  const yccFixed = [8192, 0, 12900, 8192, -1600, -4600, 8192, 15200, 0];
  for (const v of yccFixed) r.s(v, 16);
  for (const off of [0, 1 << 27, 1 << 27]) r.u(off, 32);
  const lmsFixed = [16384, 0, 0, 0, 16384, 0, 0, 0, 16384];
  for (const v of lmsFixed) r.s(v, 16);
  r.u(65535, 16); // signal_eotf
  r.u(0, 16); // signal_eotf_param0
  r.u(0, 16); // signal_eotf_param1
  r.u(0, 32); // signal_eotf_param2
  r.u(12, 5); // signal_bit_depth
  r.u(1, 2); // signal_color_space
  r.u(0, 2); // signal_chroma_format
  r.u(1, 2); // signal_full_range_flag
  r.u(62, 12); // source_min_pq
  r.u(3079, 12); // source_max_pq (~1000 nits)
  r.u(42, 10); // source_diagonal
  const rpuNal = r.toBytesWithEpb();

  const ctx = createDoviRpuContext(5);
  const parsed = parseDolbyVisionRpu(rpuNal, ctx);
  assert.ok(parsed, 'Parsed HEVC NAL 62 RPU successfully');
  assert.equal(parsed.profile, 5);
  assert.equal(parsed.fullRange, true);
  assert.equal(parsed.mapping.curves[0].mappingIdc[0], 0);
  assert.equal(parsed.mapping.curves[2].mappingIdc[0], 1); // MMR
  assert.equal(parsed.color.sourceMinPq, 62);
  assert.equal(parsed.color.sourceMaxPq, 3079);
  assert.ok(Math.abs(parsed.color.yccToRgbMatrix[0] - 1.0) < 1e-4);

  // Wrap VCL slice (NAL 19 IDR) + NAL 63 (EL) + NAL 62 (RPU) into length-prefixed hvc1 packet
  const vclNal = new Uint8Array([19 << 1, 1, 0xaa, 0xbb, 0xcc]);
  const elNal = new Uint8Array([63 << 1, 1, 0x11, 0x22]);
  const buildLenPrefixed = nals => {
    const total = nals.reduce((acc, n) => acc + 4 + n.length, 0);
    const buf = new Uint8Array(total);
    const dv = new DataView(buf.buffer);
    let off = 0;
    for (const n of nals) {
      dv.setUint32(off, n.length, false);
      buf.set(n, off + 4);
      off += 4 + n.length;
    }
    return buf;
  };
  const combinedPkt = buildLenPrefixed([vclNal, elNal, rpuNal]);
  const inspected = inspectHevcPacket(combinedPkt, 4, createDoviRpuContext(7));
  assert.ok(inspected.rpu, 'Extracted RPU from NAL 62');
  assert.equal(inspected.packetData.byteLength, 4 + vclNal.length, 'Stripped both NAL 63 EL and NAL 62 RPU cleanly');

  // Verify BT.2390 tonemap uniform generation for DV-P5 -> SDR vs HDR10 -> HDR passthrough
  const uboSdr = computeTonemapUniforms({ hdr: true, hdrKind: 'dovi-p5', fullRange: true }, parsed, {
    targetHdr: false,
  });
  assert.equal(uboSdr.isDoviP5, true);
  assert.equal(uboSdr.applyBt2390, true);
  assert.equal(uboSdr.useDoviReshape, true);
  assert.equal(uboSdr.recompressStudioForDovi, false);
  assert.equal(uboSdr.debandEnabled, true);
  assert.ok(uboSdr.srcPeakNits > 900 && uboSdr.srcPeakNits < 1100);

  // Verify DoVi P7/P8.1 studio-range RPU + DM matrix sets recompressStudioForDovi when Chromium
  // already expanded studio [64..940] -> [0..1] during bt709-override upload, avoiding double expansion
  const studioDoviP7Rpu = {
    profile: 7,
    fullRange: false,
    mapping: {
      curves: [
        { numPieces: 1, pivots: new Float32Array(9), mappingIdc: new Uint8Array(8), polyCoeffs: [[0, 1, 0]] },
        { numPieces: 1, pivots: new Float32Array(9), mappingIdc: new Uint8Array(8), polyCoeffs: [[0, 1, 0]] },
        { numPieces: 1, pivots: new Float32Array(9), mappingIdc: new Uint8Array(8), polyCoeffs: [[0, 1, 0]] },
      ],
    },
    color: {
      signalColorSpace: 0,
      yccToRgbMatrix: [
        9574 / 8192,
        0,
        13802 / 8192,
        9574 / 8192,
        -1540 / 8192,
        -5348 / 8192,
        9574 / 8192,
        17610 / 8192,
        0,
      ],
      yccToRgbOffset: [16777216 / 268435456, 0.5, 0.5],
      sourceMinPq: 38,
      sourceMaxPq: 3079,
    },
  };
  const uboP7Expanded = computeTonemapUniforms(
    { hdr: true, hdrKind: 'dovi-hdr10', doviProfile: 7, fullRange: false, maxCll: 992 },
    studioDoviP7Rpu,
    { targetHdr: false, rangeAlreadyExpanded: true },
  );
  assert.equal(uboP7Expanded.useDoviReshape, true);
  assert.equal(uboP7Expanded.recompressStudioForDovi, true);
  assert.equal(uboP7Expanded.fullRange, true);

  const uboP7Planar = computeTonemapUniforms(
    { hdr: true, hdrKind: 'dovi-hdr10', doviProfile: 7, fullRange: false, maxCll: 992 },
    studioDoviP7Rpu,
    { targetHdr: false, inputMode: 'planar10', rangeAlreadyExpanded: false },
  );
  assert.equal(uboP7Planar.useDoviReshape, true);
  assert.equal(uboP7Planar.recompressStudioForDovi, false);
  assert.equal(uboP7Planar.fullRange, false);

  const uboHdrExpanded = computeTonemapUniforms({ hdr: true, hdrKind: 'hdr10', fullRange: false, maxCll: 1000 }, null, {
    targetHdr: false,
    rangeAlreadyExpanded: true,
  });
  assert.equal(uboHdrExpanded.useDoviReshape, false);
  assert.equal(uboHdrExpanded.recompressStudioForDovi, false);
  assert.equal(uboHdrExpanded.fullRange, true);

  // Verify DoVi P5 IPTPQc2 (signalColorSpace === 2) composes LMS_TO_BT2020 * rgbToLmsMatrix
  const p5C2Rpu = {
    ...parsed,
    color: {
      ...parsed.color,
      signalColorSpace: 2,
      rgbToLmsMatrix: [
        17081 / 16384,
        -349 / 16384,
        -349 / 16384,
        -349 / 16384,
        17081 / 16384,
        -349 / 16384,
        -349 / 16384,
        -349 / 16384,
        17081 / 16384,
      ],
    },
  };
  const uboP5C2 = computeTonemapUniforms({ hdr: true, hdrKind: 'dovi-p5', doviProfile: 5, fullRange: true }, p5C2Rpu, {
    targetHdr: false,
  });
  assert.ok(uboP5C2.lmsToRgbMatrix[0] > 3.1 && uboP5C2.lmsToRgbMatrix[1] < -2.2, 'DoVi P5 c2 applies LMS->BT.2020');

  // Verify UbuPlayer does not emit 'playing' on progress while a seek is still waiting for audio
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const player = new ubuMod.UbuPlayer(null, { url: 'https://fixture.invalid/test.mkv' });
  player.hasAudioTrack = true;
  player._paused = false;
  player._seeking = true;
  player._readyState = 2;
  player.seekGen = 3;
  player.anchorMediaTime = 80;
  const emitted = [];
  player.addEventListener('playing', () => emitted.push('playing'));
  player.addEventListener('canplay', () => emitted.push('canplay'));
  player.handleWorkerMessage({
    type: 'progress',
    seekGen: 3,
    bufferedStart: 80,
    bufferedEnd: 95,
    videoEof: false,
    audioEof: false,
  });
  assert.ok(emitted.includes('canplay'), 'canplay fires when video buffer is ahead');
  assert.equal(emitted.includes('playing'), false, 'playing must not fire while seek still awaits audio');
  player.destroy();

  const uboHdr = computeTonemapUniforms({ hdr: true, hdrKind: 'hdr10', maxCll: 1000 }, null, {
    targetHdr: true,
  });
  assert.equal(uboHdr.targetHdr, true);
  assert.equal(uboHdr.applyBt2390, false);
  assert.equal(uboHdr.debandEnabled, false);

  // Verify Chromium Issue 40944011 zero-clamp VideoFrame wrapper
  let constructedOpts = null;
  let closedWrapped = false;
  class FakeVideoFrame {
    constructor(src, opts) {
      constructedOpts = opts;
      this.colorSpace = opts?.colorSpace || src?.colorSpace;
    }
    close() {
      closedWrapped = true;
    }
  }
  const origVF = globalThis.VideoFrame;
  globalThis.VideoFrame = FakeVideoFrame;
  try {
    const gpuBackedHdrFrame = {
      timestamp: 1000,
      duration: 41666,
      format: 'NV12',
      colorSpace: { primaries: 'bt2020', transfer: 'pq', matrix: 'bt2020-ncl', fullRange: false },
    };
    const wrapped = wrapFramePreventingSdrClamp(gpuBackedHdrFrame, {
      hdr: true,
      hdrKind: 'hdr10',
      fullRange: false,
    });
    assert.equal(wrapped.owned, true);
    assert.equal(wrapped.inputMode, 'bt709-override');
    assert.deepEqual(constructedOpts.colorSpace, {
      primaries: 'bt709',
      transfer: 'iec61966-2-1',
      matrix: 'bt709',
      fullRange: true,
    });
    wrapped.frame.close();
    assert.equal(closedWrapped, true);

    const planar10Frame = { format: 'I420P10', colorSpace: { transfer: 'pq' } };
    const directPlanar = wrapFramePreventingSdrClamp(planar10Frame, { hdr: true, hdrKind: 'hdr10' });
    assert.equal(directPlanar.owned, false);
    assert.equal(directPlanar.inputMode, 'planar10');
    assert.equal(directPlanar.frame, planar10Frame);

    // If the browser ignores colorSpace on VideoFrame(frame, init), fall back to passthrough
    let ignoredClosed = false;
    globalThis.VideoFrame = class IgnoredColorSpaceVideoFrame {
      constructor(src) {
        this.colorSpace = src.colorSpace;
      }
      close() {
        ignoredClosed = true;
      }
    };
    const ignored = wrapFramePreventingSdrClamp(gpuBackedHdrFrame, { hdr: true, hdrKind: 'hdr10', fullRange: false });
    assert.equal(ignored.owned, false);
    assert.equal(ignored.inputMode, 'passthrough');
    assert.equal(ignored.frame, gpuBackedHdrFrame);
    assert.equal(ignoredClosed, true);

    // If SPS VUI patching + VideoDecoderConfig.colorSpace already stamped bt709/srgb/fullRange, reuse frame zero-copy
    const vuitaggedFrame = {
      timestamp: 2000,
      format: 'NV12',
      colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'bt709', fullRange: true },
    };
    const zeroCopy = wrapFramePreventingSdrClamp(vuitaggedFrame, { hdr: true, hdrKind: 'hdr10', fullRange: false });
    assert.equal(zeroCopy.owned, false);
    assert.equal(zeroCopy.inputMode, 'bt709-override');
    assert.equal(zeroCopy.frame, vuitaggedFrame);

    // Verify HEVC SPS VUI colour tag patcher rewrites PQ/BT.2020/limited -> sRGB/BT.709/full in hvcC
    const spsBuilder = new BitBuilder();
    spsBuilder.u(0x42, 8); // HEVC NAL 33 header byte 0 ((33 << 1) = 0x42)
    spsBuilder.u(0x01, 8); // HEVC NAL 33 header byte 1
    spsBuilder.u(0, 4); // vps_id
    spsBuilder.u(0, 3); // max_sub_layers_minus1
    spsBuilder.u(1, 1); // temporal_id_nesting_flag
    for (let i = 0; i < 12; i++) spsBuilder.u(0, 8); // general_profile_tier_level (96 bits)
    spsBuilder.ue(0); // sps_id
    spsBuilder.ue(1); // chroma_format_idc (4:2:0)
    spsBuilder.ue(3840); // width
    spsBuilder.ue(2160); // height
    spsBuilder.u(0, 1); // conformance_window_flag
    spsBuilder.ue(2); // bit_depth_luma_minus8 (10-bit)
    spsBuilder.ue(2); // bit_depth_chroma_minus8 (10-bit)
    spsBuilder.ue(4); // log2_max_pic_order_cnt_lsb_minus4
    spsBuilder.u(0, 1); // sps_sub_layer_ordering_info_present_flag
    spsBuilder.ue(4);
    spsBuilder.ue(2);
    spsBuilder.ue(0);
    for (let i = 0; i < 6; i++) spsBuilder.ue(0);
    spsBuilder.u(0, 1); // scaling_list_enabled_flag
    spsBuilder.u(1, 1); // amp
    spsBuilder.u(1, 1); // sao
    spsBuilder.u(0, 1); // pcm
    spsBuilder.ue(0); // num_short_term_ref_pic_sets
    spsBuilder.u(0, 1); // long_term_ref_pics_present_flag
    spsBuilder.u(1, 1); // temporal_mvp
    spsBuilder.u(1, 1); // strong_intra_smoothing
    spsBuilder.u(1, 1); // vui_parameters_present_flag
    spsBuilder.u(0, 1); // aspect_ratio_info_present_flag
    spsBuilder.u(0, 1); // overscan_info_present_flag
    spsBuilder.u(1, 1); // video_signal_type_present_flag
    spsBuilder.u(5, 3); // video_format (unspecified)
    spsBuilder.u(0, 1); // video_full_range_flag (limited)
    spsBuilder.u(1, 1); // colour_description_present_flag
    spsBuilder.u(9, 8); // colour_primaries = BT.2020 (9)
    spsBuilder.u(16, 8); // transfer_characteristics = PQ (16)
    spsBuilder.u(9, 8); // matrix_coeffs = BT.2020nc (9)
    const spsNal = spsBuilder.toBytesWithEpb();
    const hvcc = new Uint8Array(23 + 3 + 2 + spsNal.length);
    hvcc[0] = 1;
    hvcc[21] = 0xff;
    hvcc[22] = 1; // 1 array
    hvcc[23] = 33; // NAL 33 (SPS)
    hvcc[24] = 0;
    hvcc[25] = 1; // 1 NAL
    hvcc[26] = (spsNal.length >> 8) & 0xff;
    hvcc[27] = spsNal.length & 0xff;
    hvcc.set(spsNal, 28);
    const patchedHvcc = gpuMod.patchHvccForRawHdrDecode(hvcc);
    assert.equal(patchedHvcc.patched, true, 'Patched HEVC hvcC SPS VUI color tags');
    const patchedLen = (patchedHvcc.extradata[26] << 8) | patchedHvcc.extradata[27];
    const patchedSps = patchedHvcc.extradata.subarray(28, 28 + patchedLen);
    // Re-running on already-patched SPS succeeds cleanly
    const recheck = gpuMod.patchHevcSpsVuiToSdrFullRange(patchedSps);
    assert.equal(recheck.patched, true);
    assert.deepEqual(recheck.nal, patchedSps, 'SPS VUI patch is idempotent');
  } finally {
    globalThis.VideoFrame = origVF;
  }
});

test('Watch client enforces operator ubuplayer=false, viewer opt-out, local reload safety, and codec-unsupported fallback', async () => {
  // 1. MediaSurface hides #video (hidden=true) and swaps fresh #ubuplayer-canvas without opacity hacks
  const origDoc = globalThis.document;
  globalThis.document = stubDocument();
  try {
    const videoEl = element('video');
    const stageEl = element('div');
    const initialCanvas = element('canvas');
    let replacedCanvas = null;
    initialCanvas.parentNode = {
      replaceChild(next) {
        replacedCanvas = next;
        next.parentNode = this;
      },
    };
    const surface = createMediaSurface({ video: videoEl, stage: stageEl, canvas: initialCanvas });
    assert.equal(surface.isUbuPlayer(), false);
    const fakeInstance = {
      destroyed: false,
      videoWidth: 3840,
      videoHeight: 2160,
      currentTime: 42,
      readyState: 4,
      paused: false,
      ended: false,
      seeking: false,
      playbackRate: 1,
      buffered: { length: 1, start: () => 0, end: () => 60 },
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 120, droppedVideoFrames: 1 }),
      addEventListener() {},
      removeEventListener() {},
      destroy() {
        this.destroyed = true;
      },
    };
    surface.attachUbuPlayer(() => fakeInstance);
    assert.equal(videoEl.hidden, true, '#video is genuinely hidden=true when UbuPlayer owns presentation');
    assert.ok(
      replacedCanvas && replacedCanvas !== initialCanvas,
      'Replaced canvas prior to transferControlToOffscreen',
    );
    assert.equal(replacedCanvas.hidden, false, 'Fresh #ubuplayer-canvas is visible');
    assert.equal(surface.isUbuPlayer(), true);
    assert.equal(surface.width(), 3840);
    assert.equal(surface.height(), 2160);
    surface.detachUbuPlayer();
    assert.equal(videoEl.hidden, false, '#video unhidden when UbuPlayer detaches');
    assert.equal(surface.isUbuPlayer(), false);
  } finally {
    globalThis.document = origDoc;
  }

  // 2. Operator config.ubuplayer = false hides #ubuplayer-settings, forces viewerPreferences ubuplayer=false, and spawns zero Workers
  const makeDocOverrides = () => {
    const byId = new Map();
    return {
      getElementById: id => {
        if (id.endsWith('-group')) return null;
        if (!byId.has(id)) {
          const el = element();
          el.options = [];
          el.isConnected = false;
          byId.set(id, el);
        }
        return byId.get(id);
      },
    };
  };
  let workerConstructed = 0;
  const prefMount = mountModule(preferencesMod, {
    config: { ubuplayer: false },
    document: makeDocOverrides(),
    subtitleLayout: () => {},
    VideoDecoder: function FakeVD() {},
    AudioWorkletNode: function FakeAW() {},
    OffscreenCanvas: function FakeOC() {},
    Worker: function ForbiddenWorker() {
      workerConstructed++;
    },
  });
  try {
    const prefs = prefMount.api.viewerPreferences();
    assert.equal(prefs.ubuplayer, false);
    assert.equal(prefs.gpuTonemap, false);
    assert.equal(prefs.clientRemux, false);
    assert.equal(prefMount.api.canUseUbuPlayer(), false);
    assert.equal(prefMount.view.document.getElementById('ubuplayer-settings').hidden, true);
    assert.equal(workerConstructed, 0);
  } finally {
    prefMount.restore();
  }

  // Viewer opt-out ('Use UbuPlayer' unchecked) when operator enables UbuPlayer
  const viewerOptOutMount = mountModule(preferencesMod, {
    config: { ubuplayer: true },
    document: makeDocOverrides(),
    localStorage: {
      getItem: key => (key === 'uburoom.player' ? JSON.stringify({ useUbuPlayer: false }) : null),
      setItem() {},
    },
    subtitleLayout: () => {},
    VideoDecoder: function FakeVD() {},
    AudioWorkletNode: function FakeAW() {},
    OffscreenCanvas: function FakeOC() {},
    Worker: function FakeW() {},
  });
  try {
    assert.equal(viewerOptOutMount.view.document.getElementById('ubuplayer-settings').hidden, false);
    assert.equal(viewerOptOutMount.api.canUseUbuPlayer(), false);
    assert.equal(viewerOptOutMount.api.viewerPreferences().ubuplayer, false);
  } finally {
    viewerOptOutMount.restore();
  }

  // 3. Reload while view.format === 'local' never assigns video.src = 'local://selected' and requests mode='auto'
  const executedCommands = [];
  const videoForRoom = element('video');
  videoForRoom.canPlayType = () => 'probably';
  const roomMount = mountModule(roomMod, {
    selected: 'room-1',
    config: { ubuplayer: true, localFormats: ['av1'], outputs: ['av1', 'provider'] },
    video: videoForRoom,
    canUseUbuPlayer: () => false,
    canGpuTonemap: () => false,
    execute: cmd => {
      executedCommands.push(cmd);
      return Promise.resolve({ status: 'applied' });
    },
    fallbackPlayback: { receive: s => s, reset() {}, tick() {} },
    sync: { transition() {}, synchronize() {}, reset() {}, sharedSeek() {} },
    diagnostics: { state() {}, record() {} },
    roomUI: { render() {} },
    stageCards: { register() {}, sync() {} },
    bufferingViewers: new Map(),
    suppressedBuffering: new Set(),
    queueUI: { render() {}, restorePosition() {} },
    playerUI: { settingsOpen: () => false, reset() {} },
    captions: { update() {}, reset() {} },
    videoCheck: {},
    toasts: { show() {}, dismiss() {} },
    expected: () => 0,
    clock: () => '0:00',
  });
  try {
    const mediaVersion = randomUUID();
    roomMount.api.applyState({
      id: 'room-1',
      roomName: 'Cinema',
      title: 'Test Film',
      mediaId: '101',
      mediaVersion,
      streamVersion: 's1',
      format: 'local',
      mediaUrl: 'local://selected',
      viewers: 1,
      state: { paused: true, position: 15, duration: 120, volume: 80, muted: false },
      tracks: { audio: [], subtitles: [] },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(videoForRoom.src, 'local://selected', 'Never assigns local://selected to video.src');
    assert.ok(
      executedCommands.some(c => c.action === 'media.delivery.set' && c.args.mode === 'auto'),
      'Automatically resets stale local delivery back to room stream on reload',
    );
  } finally {
    roomMount.restore();
  }

  // 4. uburoomSubtitles paints active text cues from surface clock even when #video is hidden at currentTime=0
  const origVtt = global.VTTCue;
  global.VTTCue = class FakeCue {
    constructor(startTime, endTime, text) {
      this.startTime = startTime;
      this.endTime = endTime;
      this.text = text;
    }
  };
  try {
    const cueList = [];
    const hiddenVideo = {
      hidden: true,
      currentTime: 0,
      addTextTrack: () => ({
        mode: 'disabled',
        cues: cueList,
        activeCues: [], // Empty because hidden <video> is not playing!
        addCue: c => cueList.push(c),
        removeCue: c => {
          const i = cueList.indexOf(c);
          if (i >= 0) cueList.splice(i, 1);
        },
        addEventListener() {},
      }),
      textTracks: { addEventListener() {} },
    };
    let ubuTime = 6.0;
    const timeListeners = [];
    const fakeSurface = {
      isMediaSurface: true,
      videoElement: hiddenVideo,
      stageElement: () => null,
      isUbuPlayer: () => true,
      width: () => 1920,
      height: () => 1080,
      currentTime: () => ubuTime,
      addEventListener: (type, fn) => {
        if (type === 'timeupdate') timeListeners.push(fn);
      },
      removeEventListener() {},
    };
    const subs = new uburoomSubtitles(fakeSurface, () => {});
    const renderedBoxes = [[], []];
    subs.layer = {};
    subs.topCues = { replaceChildren: (...nodes) => (renderedBoxes[0] = nodes) };
    subs.bottomCues = { replaceChildren: (...nodes) => (renderedBoxes[1] = nodes) };
    const prevDoc = global.document;
    global.document = {
      createElement: () => ({ className: '', append() {}, childNodes: [], appendChild() {} }),
      createTextNode: t => ({ textContent: t }),
    };
    try {
      await subs.setLocalSubtitle({
        key: 'local-sub-1',
        format: 'cues',
        cues: [
          { start: 1, end: 3, text: 'First line' },
          { start: 5, end: 9, text: 'Active on UbuPlayer' },
        ],
      });
      assert.equal(
        renderedBoxes[1].length,
        1,
        'Rendered active cue at UbuPlayer clock t=6.0s despite empty video.activeCues',
      );
      ubuTime = 10.0;
      for (const fn of timeListeners) fn();
      assert.equal(renderedBoxes[1].length, 0, 'Cleared cue once UbuPlayer clock passed cue end');
    } finally {
      global.document = prevDoc;
    }
  } finally {
    global.VTTCue = origVtt;
  }
});

test('Server planDelivery and watch compatibleFallback honor ubuplayerAllowed=false and codec-unsupported preferHLS', async () => {
  const { planDelivery } = require('../server/delivery-plan.js');
  const deliveryMod = require('../web/watch/delivery.js');

  // 1. Server planDelivery ignores client ubuplayer/gpuTonemap claims when operator sets ubuplayerAllowed=false
  const allowedPlan = planDelivery({
    quality: 'direct',
    audioTracks: 2,
    ubuplayer: true,
    gpuTonemap: true,
    ubuplayerAllowed: true,
    hdr: true,
    hdrKind: 'dovi-p5',
    hdrDisplay: false,
    outputs: ['av1', 'provider'],
  });
  assert.deepEqual(allowedPlan, { route: 'file', reason: 'original' });

  const disabledPlan = planDelivery({
    quality: 'direct',
    audioTracks: 2,
    ubuplayer: true,
    gpuTonemap: true,
    ubuplayerAllowed: false,
    hdr: true,
    hdrKind: 'dovi-p5',
    hdrDisplay: false,
    outputs: ['av1', 'provider'],
  });
  assert.deepEqual(disabledPlan, { route: 'local', codec: 'av1', reason: 'compatible' });

  // 2. compatibleFallback skips 'audio' copy-video remux when error.kind === 'codec-unsupported' (preferHLS=false),
  //    and selects 'audio' copy-video remux when error.kind !== 'codec-unsupported' (preferHLS=true)
  const runFallback = async preferHLS => {
    const calls = [];
    const videoEl = element('video');
    videoEl.canPlayType = () => 'probably';
    const mount = mountModule(deliveryMod, {
      selected: 'room-1',
      config: { ubuplayer: true, copyVideo: true, localFormats: ['av1'], outputs: ['av1', 'provider'] },
      state: {
        id: 'room-1',
        mediaId: '42',
        mediaVersion: randomUUID(),
        streamVersion: 's1',
        format: 'file',
        container: 'mkv',
        videoCodec: 'h264',
        bitDepth: 8,
        quality: 'direct',
        mediaUrl: '/media/42',
      },
      video: videoEl,
      MediaSource: { isTypeSupported: () => true },
      surface: { detachUbuPlayer() {} },
      stopHls() {},
      diagnosticSample() {},
      diagnostics: { record() {} },
      toasts: { show() {} },
      fail() {},
      execute: cmd => {
        calls.push(cmd);
        return Promise.resolve({ status: 'applied' });
      },
    });
    try {
      await mount.api.compatibleFallback('UbuPlayer failed.', preferHLS);
      return calls[0];
    } finally {
      mount.restore();
    }
  };

  // Non-codec error (error?.kind !== 'codec-unsupported' -> preferHLS = true): uses lightweight 'audio' video-copy remux
  const nonCodecFallback = await runFallback(true);
  assert.equal(nonCodecFallback.args.fallback, 'audio');
  assert.equal(nonCodecFallback.args.ubuplayer, false);
  assert.equal(nonCodecFallback.args.gpuTonemap, false);

  // Codec-unsupported error (error?.kind === 'codec-unsupported' -> preferHLS = false): transcodes video ('av1') instead of copying video
  const codecUnsupportedFallback = await runFallback(false);
  assert.equal(codecUnsupportedFallback.args.fallback, 'av1');
  assert.equal(codecUnsupportedFallback.args.compatible, true);
  assert.equal(codecUnsupportedFallback.args.ubuplayer, false);
});

test('Second-pass regressions: 44.1/96 kHz WSOLA, 3rd-order MMR + WebGPU 2320B UBO + WebGL2 RGBA16F, and autoplay NotAllowedError', async () => {
  const workletMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-worklet.js')).href);
  const gpuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer-gpu.js')).href);
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);

  // 1. Verify WSOLA pitch preservation and media clock accuracy at 44100 Hz and 96000 Hz hardware AudioContexts
  for (const sr of [44100, 96000]) {
    const core = new workletMod.UbuPlayerAudioCore({ sampleRate: sr });
    assert.equal(core.wsolaHop, Math.round(sr * 0.01));
    assert.equal(core.wsolaWindow, core.wsolaHop * 2);
    const twoSec = sr * 2;
    const tone = new Float32Array(twoSec);
    for (let i = 0; i < twoSec; i++) tone[i] = 0.75 * Math.sin((2 * Math.PI * 440 * i) / sr);
    core.reset(0, { seekGen: 1, audioGen: 1 });
    core.push([tone, tone], 0);
    core.setRate(1.03);
    core.playing = true;

    const rendered = new Float32Array(sr);
    const qL = new Float32Array(128);
    const qR = new Float32Array(128);
    for (let off = 0; off < rendered.length; off += 128) {
      const n = Math.min(128, rendered.length - off);
      core.render([qL.subarray(0, n), qR.subarray(0, n)]);
      rendered.set(qL.subarray(0, n), off);
    }
    assert.ok(Math.abs(core.currentMediaSample - sr * 1.03) < sr * 0.03);
    let crossings = 0;
    for (let i = Math.floor(sr * 0.1) + 1; i < Math.floor(sr * 0.9); i++) {
      if (rendered[i - 1] <= 0 && rendered[i] > 0) crossings++;
    }
    const hz = crossings / 0.8;
    assert.ok(Math.abs(hz - 440) < 6, `Expected ~440 Hz at ${sr} Hz, got ${hz}`);
  }

  // 2. Verify RPU linear_interp_flag=1 + 3rd-order MMR (all 21 coeffs) + WebGPU 2320-byte UBO + WebGL2 RGBA16F upload
  const b = new BitBuilder();
  b.u(62 << 1, 8);
  b.u(1, 8);
  b.u(25, 8);
  b.u(2, 6);
  b.u(18, 11);
  b.u(0, 4);
  b.u(0, 4);
  b.u(1, 1);
  b.u(0, 1);
  b.u(0, 2);
  b.ue(23);
  b.u(0, 2);
  b.u(1, 1); // full range -> Profile 5
  b.ue(2);
  b.ue(2);
  b.ue(4);
  b.u(0, 1);
  b.u(0, 3);
  b.u(1, 1);
  b.u(1, 1);
  b.u(0, 1); // dm_metadata_present = 0
  b.u(0, 1); // use_prev_vdr_rpu_flag = 0
  b.ue(0);
  b.ue(1);
  b.ue(0);
  for (let c = 0; c < 3; c++) {
    b.ue(0);
    b.u(0, 10);
    b.u(1023, 10);
  }
  b.ue(0);
  b.ue(0);
  // Component 0: poly order 1 with linear_interp_flag = 1 (x0 = 0, x1 = 1)
  b.ue(0);
  b.ue(0);
  b.u(1, 1); // linear_interp_flag = 1
  b.se(0);
  b.u(0, 23); // x0 = 0.0
  b.se(1);
  b.u(0, 23); // x1 = 1.0
  // Component 1: poly order 1
  b.ue(0);
  b.ue(0);
  b.u(0, 1);
  b.se(0);
  b.u(0, 23);
  b.se(1);
  b.u(0, 23);
  // Component 2: MMR order 3 (21 coefficients, setting coeff[20] = 2.0)
  b.ue(1);
  b.u(2, 2); // mmr_order_minus1 = 2 -> order 3!
  b.se(0);
  b.u(0, 23);
  for (let k = 0; k < 21; k++) {
    b.se(k === 20 ? 2 : k === 13 ? 1 : 0);
    b.u(0, 23);
  }
  const rpuOrder3 = gpuMod.parseDolbyVisionRpu(b.toBytesWithEpb(), gpuMod.createDoviRpuContext(5));
  assert.ok(rpuOrder3);
  assert.ok(Math.abs(rpuOrder3.mapping.curves[0].polyCoeffs[0][1] - 1.0) < 1e-5, 'linear_interp slope = 1.0');
  assert.equal(rpuOrder3.mapping.curves[2].mmrOrder[0], 3);
  assert.equal(rpuOrder3.mapping.curves[2].mmrCoeffs[0][20], 2);

  const ubo3 = gpuMod.computeTonemapUniforms({ hdr: true, hdrKind: 'dovi-p5' }, rpuOrder3, { targetHdr: false });
  // Channel 2 -> chroma index 1, piece 0 -> base = (1 * 8 + 0) * 24 = 192; coeff[20] at 192 + 20 = 212
  assert.equal(ubo3.mmrFlat.length, 384, '96 vec4s = 384 floats');
  assert.equal(ubo3.mmrFlat[192 + 13], 1);
  assert.equal(ubo3.mmrFlat[192 + 20], 2);

  // Check WebGPU uniform buffer size == 2320 bytes (145 vec4s) & WebGL2 RGBA16F upload
  let allocatedUboSize = 0;
  let lastWrittenUbo = null;
  const origNav = globalThis.navigator;
  const origGpuBufUsage = globalThis.GPUBufferUsage;
  const origGpuTexUsage = globalThis.GPUTextureUsage;
  const origVF = globalThis.VideoFrame;
  const origOffscreen = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
    getContext() {
      return { fillRect() {} };
    }
  };
  globalThis.GPUBufferUsage = { UNIFORM: 0x40, COPY_DST: 0x08 };
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 0x04, COPY_DST: 0x02, RENDER_ATTACHMENT: 0x10 };
  globalThis.VideoFrame = class FakeVF {
    constructor(src, opts) {
      this.src = src;
      this.opts = opts;
      this.colorSpace = opts?.colorSpace || src?.colorSpace;
      this.displayWidth = src.displayWidth;
      this.displayHeight = src.displayHeight;
    }
    close() {}
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          requestDevice: async () => ({
            createShaderModule: ({ code }) => ({ code }),
            createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
            createBuffer: ({ size }) => {
              allocatedUboSize = size;
              return { destroy() {} };
            },
            createSampler: () => ({}),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
              finish: () => ({}),
            }),
            pushErrorScope() {},
            popErrorScope: async () => null,
            queue: {
              copyExternalImageToTexture() {},
              writeBuffer: (_buf, _off, data) => {
                lastWrittenUbo = new Float32Array(data.slice(0));
              },
              submit() {},
            },
            destroy() {},
          }),
        }),
      },
    },
  });
  try {
    const fakeWebGpuCanvas = {
      width: 1920,
      height: 1080,
      getContext: kind =>
        kind === 'webgpu'
          ? {
              configure() {},
              unconfigure() {},
              getCurrentTexture: () => ({ createView: () => ({}) }),
            }
          : null,
    };
    const gpuRenderer = await gpuMod.createOffscreenRenderer(fakeWebGpuCanvas, { preferWebGpu: true });
    assert.equal(gpuRenderer.backend, 'webgpu');
    assert.equal(allocatedUboSize, 145 * 16, 'WebGPU UBO matches exact 145 vec4s (2320 bytes)');
    await gpuRenderer.renderFrame(
      { displayWidth: 1920, displayHeight: 1080, format: 'NV12', timestamp: 0 },
      { hdr: true, hdrKind: 'dovi-p5' },
      rpuOrder3,
      false,
    );
    assert.equal(lastWrittenUbo[196 + 192 + 20], 2, '3rd-order MMR coeff[20] written to WebGPU UBO');
    gpuRenderer.destroy();

    // Verify WebGL2 RGBA16F upload and non-desynchronized context attributes
    let gl2Attrs = null;
    let uploadedInternalFormat = null;
    const fakeWebGl2Canvas = {
      width: 1920,
      height: 1080,
      getContext: (kind, attrs) => {
        if (kind !== 'webgl2') return null;
        gl2Attrs = attrs;
        return {
          NO_ERROR: 0,
          VERTEX_SHADER: 1,
          FRAGMENT_SHADER: 2,
          COMPILE_STATUS: 3,
          LINK_STATUS: 4,
          TEXTURE0: 10,
          TEXTURE_2D: 20,
          TEXTURE_WRAP_S: 21,
          TEXTURE_WRAP_T: 22,
          TEXTURE_MIN_FILTER: 23,
          TEXTURE_MAG_FILTER: 24,
          CLAMP_TO_EDGE: 25,
          NEAREST: 26,
          LINEAR: 27,
          R16UI: 28,
          RED_INTEGER: 29,
          UNSIGNED_SHORT: 30,
          RGBA: 31,
          RGBA16F: 32,
          HALF_FLOAT: 33,
          UNSIGNED_BYTE: 34,
          UNPACK_FLIP_Y_WEBGL: 35,
          TRIANGLES: 36,
          createShader: () => ({}),
          shaderSource() {},
          compileShader() {},
          getShaderParameter: () => true,
          deleteShader() {},
          createProgram: () => ({}),
          attachShader() {},
          linkProgram() {},
          getProgramParameter: () => true,
          createVertexArray: () => ({}),
          activeTexture() {},
          createTexture: () => ({}),
          bindTexture() {},
          texParameteri() {},
          texImage2D: (_target, _level, internalFmt) => {
            if (internalFmt === 32 || internalFmt === 31) uploadedInternalFormat = internalFmt;
          },
          getError: () => 0,
          useProgram() {},
          getUniformLocation: () => ({}),
          uniform1i() {},
          uniform2f() {},
          uniform4f() {},
          uniform3fv() {},
          uniform3iv() {},
          uniform1fv() {},
          uniform4fv() {},
          uniformMatrix3fv() {},
          pixelStorei() {},
          viewport() {},
          bindVertexArray() {},
          drawArrays() {},
          deleteTexture() {},
          deleteVertexArray() {},
          deleteProgram() {},
        };
      },
    };
    const gl2Renderer = await gpuMod.createOffscreenRenderer(fakeWebGl2Canvas, { preferWebGpu: false });
    assert.equal(gl2Renderer.backend, 'webgl2');
    assert.equal(
      gl2Attrs.desynchronized,
      undefined,
      'WebGL2 avoids desynchronized: true so DOM subtitles composite cleanly',
    );
    await gl2Renderer.renderFrame(
      { displayWidth: 1920, displayHeight: 1080, format: 'NV12', timestamp: 0 },
      { hdr: true, hdrKind: 'hdr10', fullRange: false },
      null,
      false,
    );
    assert.equal(uploadedInternalFormat, 32, 'Uploaded HDR bt709-override VideoFrame at RGBA16F precision');
    gl2Renderer.destroy();

    // Firefox's WebGPU rejects a VideoFrame as a copyExternalImageToTexture source. The renderer must
    // find that out before taking the canvas's WebGPU context, and fall back to WebGL2.
    const firefoxGpu = await globalThis.navigator.gpu.requestAdapter();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        gpu: {
          getPreferredCanvasFormat: () => 'bgra8unorm',
          requestAdapter: async () => ({
            requestDevice: async () => {
              const device = await firefoxGpu.requestDevice();
              return {
                ...device,
                queue: {
                  ...device.queue,
                  copyExternalImageToTexture() {
                    throw new TypeError("'source' member could not be converted");
                  },
                },
              };
            },
          }),
        },
      },
    });
    const contextKinds = [];
    const firefoxCanvas = {
      width: 1920,
      height: 1080,
      getContext: (kind, attrs) => {
        contextKinds.push(kind);
        return fakeWebGl2Canvas.getContext(kind, attrs);
      },
    };
    const firefoxRenderer = await gpuMod.createOffscreenRenderer(firefoxCanvas, { preferWebGpu: true });
    assert.equal(firefoxRenderer.backend, 'webgl2');
    assert.deepEqual(contextKinds, ['webgl2'], 'canvas never handed a WebGPU context it cannot render into');
    firefoxRenderer.destroy();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.GPUBufferUsage = origGpuBufUsage;
    globalThis.GPUTextureUsage = origGpuTexUsage;
    globalThis.VideoFrame = origVF;
    globalThis.OffscreenCanvas = origOffscreen;
  }

  // 3. Verify UbuPlayer.play() throws immediate NotAllowedError on suspended unmuted AudioContext,
  //    allows muted autoplay on wall-clock, and re-anchors audio on unmute!
  const prevNav = globalThis.navigator;
  const prevWorker = globalThis.Worker;
  const workerMsgs = [];
  globalThis.Worker = class StubWorker {
    postMessage(msg) {
      workerMsgs.push(msg);
    }
    terminate() {}
  };
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userActivation: { hasBeenActive: false } },
    });
    const suspendedCtx = {
      state: 'suspended',
      sampleRate: 48000,
      currentTime: 0,
      resume: () => new Promise(() => {}), // Simulates Chromium hanging resume() without gesture
    };
    const dummyBlob = new Blob([new Uint8Array(64)]);
    const player = new ubuMod.UbuPlayer(
      null,
      { file: dummyBlob },
      () => 5.0,
      () => {},
      { audioContext: suspendedCtx, muted: false, audioId: 'a1' },
    );
    await new Promise(r => setTimeout(r, 20));
    player.hasAudioTrack = true;
    await assert.rejects(
      () => player.play(),
      err => err?.name === 'NotAllowedError',
      'Unmuted play() without userActivation immediately rejects with NotAllowedError',
    );
    assert.equal(player.paused, true);

    // Muted autoplay succeeds immediately and advances currentTime via wall clock!
    player.setAudio(0.8, true);
    await player.play();
    assert.equal(player.paused, false);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(player.currentTime > 5.03, 'Muted autoplay advances currentTime while AudioContext is suspended');

    // User clicks Unmute: AudioContext transitions to running and resyncs audio to live playhead!
    suspendedCtx.resume = async () => {
      suspendedCtx.state = 'running';
    };
    workerMsgs.length = 0;
    player.setAudio(0.8, false);
    await new Promise(r => setTimeout(r, 20));
    const resyncMsg = workerMsgs.find(m => m.type === 'selectAudio');
    assert.ok(resyncMsg && resyncMsg.time > 5.03, 'Unmuting after muted autoplay re-anchors audio to live playhead');
    player.destroy();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    globalThis.Worker = prevWorker;
  }
});

test('HttpRangeReader handles 206, bounded small 200, and cancels oversized/chunked 200 responses', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { HttpRangeReader } = ubuMod;
  const prevFetch = globalThis.fetch;
  try {
    // 1. Ordinary 206 Partial Content
    globalThis.fetch = async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-3/1024' },
      });
    const r206 = new HttpRangeReader('https://example.test/video.mkv');
    const probed206 = await r206.probe();
    assert.equal(probed206.fileSize, 1024);
    assert.deepEqual([...probed206.initialBytes], [1, 2, 3, 4]);

    // 2. Small 200 response (<= 4 MiB) succeeds and sets size
    globalThis.fetch = async () =>
      new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { 'content-length': '3' },
      });
    const rSmall200 = new HttpRangeReader('https://example.test/small.mkv');
    const probedSmall = await rSmall200.probe();
    assert.equal(probedSmall.fileSize, 3);
    assert.deepEqual([...probedSmall.initialBytes], [9, 8, 7]);

    // 3. Oversized 200 with Content-Length cancels immediately without reading body
    let canceledHeader = false;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(12 * 1024 * 1024) }),
      body: {
        cancel: async () => {
          canceledHeader = true;
        },
      },
      arrayBuffer: async () => {
        throw new Error('must not materialize oversized 200 body');
      },
    });
    const rBigHeader = new HttpRangeReader('https://example.test/big.mkv', { direct: true });
    await assert.rejects(
      () => rBigHeader.probe(),
      err => err?.kind === 'direct-failed' && /byte-range/i.test(err.message),
    );
    assert.equal(canceledHeader, true);

    // 4. Chunked 200 without Content-Length cancels stream once chunk ceiling is exceeded
    let chunksDelivered = 0;
    let canceledChunked = false;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => {
            chunksDelivered++;
            return { done: false, value: new Uint8Array(1024 * 1024) };
          },
          cancel: async () => {
            canceledChunked = true;
          },
          releaseLock() {},
        }),
      },
    });
    const rChunked = new HttpRangeReader('https://example.test/chunked.mkv', { direct: true });
    await assert.rejects(
      () => rChunked.probe(),
      err => err?.kind === 'direct-failed' && /byte-range/i.test(err.message),
    );
    assert.equal(canceledChunked, true);
    assert.equal(chunksDelivered, 5, 'stops immediately after exceeding 4 MiB ceiling');
  } finally {
    globalThis.fetch = prevFetch;
  }
});
test('HttpRangeReader serves probes and reads from a chunk that is still downloading', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { HttpRangeReader, HTTP_CHUNK_BYTES } = ubuMod;
  const prevFetch = globalThis.fetch;
  const MiB = 1024 * 1024;
  const fileSize = 3 * HTTP_CHUNK_BYTES;
  const byteAt = i => (i * 7 + 3) & 0xff;
  const span = (start, end) => Uint8Array.from({ length: end - start }, (_, k) => byteAt(start + k));
  /** @type {Map<number, () => void>} */
  const releaseRest = new Map();
  /** @type {number[]} */
  const requested = [];
  try {
    // The first megabyte arrives at once; the rest of the 4 MiB chunk only when released (a slow link).
    globalThis.fetch = async (_url, init) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range);
      const start = Number(a);
      const end = Number(b) + 1;
      requested.push(start);
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(span(start, start + MiB));
          releaseRest.set(start, () => {
            controller.enqueue(span(start + MiB, end));
            controller.close();
          });
        },
      });
      return new Response(body, {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end - 1}/${fileSize}`, 'content-length': String(end - start) },
      });
    };
    const reader = new HttpRangeReader('https://example.test/remote.mkv');
    const timeout = ms =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('waited for the whole chunk')), ms));
    const probed = await Promise.race([reader.probe(), timeout(500)]);
    assert.equal(probed.fileSize, fileSize);
    assert.equal(probed.initialBytes.length, MiB);
    assert.deepEqual(probed.initialBytes.subarray(MiB - 4), span(MiB - 4, MiB));
    const early = await Promise.race([reader.read(4096, 600 * 1024), timeout(500)]);
    assert.deepEqual(early, span(4096, 600 * 1024), 'bytes already received are served before the chunk completes');
    assert.equal(reader.hasChunk(0), false, 'the chunk is not cached until it has fully arrived');

    // A read past what has arrived waits for it, then the whole chunk is cached, all from one request.
    const late = reader.read(3 * MiB, 3 * MiB + 16);
    releaseRest.get(0)();
    assert.deepEqual(await late, span(3 * MiB, 3 * MiB + 16));
    assert.equal((await reader.getChunk(0)).length, HTTP_CHUNK_BYTES);
    assert.equal(reader.hasChunk(0), true);
    assert.equal(requested.filter(start => start === 0).length, 1, 'chunk 0 was requested once');
    for (const [start, release] of releaseRest) if (start !== 0) release();
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('probeLocalFile keepPrepared enforces one-shot same-File promotion, TTL fallback, abort, and watch cleanup', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { probeLocalFile, UbuPlayer } = ubuMod;

  const prevWorker = globalThis.Worker;
  const prevVideoDecoder = globalThis.VideoDecoder;
  const prevAudioContext = globalThis.AudioContext;
  const workers = [];
  let webCodecsSupported = true;
  let holdProbe = false;

  class FakeWorker {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.messages = [];
      this.closed = false;
      this.terminated = false;
      this.termination = new EventTarget();
      this.onmessage = null;
      this.onerror = null;
      workers.push(this);
    }
    postMessage(msg) {
      this.messages.push(msg);
      if (msg.type === 'close') {
        this.closed = true;
        return;
      }
      if (msg.type === 'init' && msg.probeOnly) {
        if (holdProbe) return;
        queueMicrotask(() => {
          if (this.closed || this.terminated) return;
          this.onmessage?.({
            data: {
              type: 'probed',
              duration: 120,
              video: { codec: 'h264', webCodecsCodec: 'avc1.640028', width: 1920, height: 1080 },
              audioTracks: [{ id: 'local-a-1', default: true }],
              subtitleTracks: [],
              chapters: [],
            },
          });
        });
      }
    }
    terminate() {
      this.terminated = true;
      this.termination.dispatchEvent(new Event('terminated'));
    }
  }

  function makeFakeFile(size = 2048) {
    let sliceCount = 0;
    return {
      size,
      name: 'movie.mkv',
      get sliceCount() {
        return sliceCount;
      },
      slice(start = 0, end = size) {
        sliceCount++;
        const len = Math.max(0, Math.min(size, end) - Math.max(0, start));
        return { arrayBuffer: async () => new Uint8Array(len).buffer };
      },
    };
  }

  globalThis.Worker = FakeWorker;
  globalThis.VideoDecoder = class FakeVideoDecoder {
    static async isConfigSupported() {
      return { supported: webCodecsSupported };
    }
  };
  globalThis.AudioContext = undefined;

  try {
    // 1. Happy path: same-File one-shot promotion reuses probed worker with activate and zero extra file slices
    const fileA = makeFakeFile();
    const fileB = makeFakeFile();
    const probed = await probeLocalFile(fileA, { ubuplayerEnabled: true, keepPrepared: true, preparedTimeoutMs: 5000 });
    assert.equal(workers.length, 1);
    assert.equal(fileA.sliceCount, 1);
    assert.ok(probed.prepared?.isReady());
    // Wrong File reference cannot claim
    assert.equal(probed.prepared.claim(fileB), null);
    assert.ok(probed.prepared.isReady());

    const player1 = new UbuPlayer(
      null,
      { file: fileA, prepared: probed.prepared },
      () => 15,
      () => {},
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(workers.length, 1, 'promoted prepared worker without spawning a second Worker');
    assert.equal(fileA.sliceCount, 1, 'reused probed reader without re-slicing initial bytes');
    assert.equal(probed.prepared.isReady(), false, 'prepared handle is consumed once claimed');
    assert.ok(workers[0].messages.some(m => m.type === 'activate' && m.startTime === 15));
    // Calling dispose() on an already-claimed handle must not close the live player worker
    probed.prepared.dispose();
    assert.equal(workers[0].closed, false);
    player1.destroy();
    assert.equal(workers[0].closed, true);

    // 2. Second attach with the already-consumed handle falls back cleanly to a fresh Worker + init
    const player2 = new UbuPlayer(
      null,
      { file: fileA, prepared: probed.prepared },
      () => 0,
      () => {},
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(workers.length, 2, 'second attach spawns a fresh Worker');
    assert.equal(fileA.sliceCount, 2, 'fresh fallback reads initial bytes');
    assert.ok(workers[1].messages.some(m => m.type === 'init' && !m.probeOnly));
    player2.destroy();

    // 3. TTL expiry auto-disposes idle prepared worker, and post-expiry attach falls back cleanly
    const fileC = makeFakeFile();
    const expiring = await probeLocalFile(fileC, {
      ubuplayerEnabled: true,
      keepPrepared: true,
      preparedTimeoutMs: 15,
    });
    const expiringWorker = workers.at(-1);
    await once(expiringWorker.termination, 'terminated', { signal: AbortSignal.timeout(5000) });
    assert.equal(expiring.prepared.isReady(), false);
    assert.equal(expiringWorker.closed, true);
    assert.equal(expiringWorker.terminated, true);
    const beforeCount = workers.length;
    const player3 = new UbuPlayer(
      null,
      { file: fileC, prepared: expiring.prepared },
      () => 0,
      () => {},
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(workers.length, beforeCount + 1, 'expired prepared handle falls back to fresh attach');
    assert.ok(workers.at(-1).messages.some(m => m.type === 'init'));
    player3.destroy();

    // 4. Unsupported WebCodecs immediately disposes worker and returns prepared: null
    webCodecsSupported = false;
    const unsupported = await probeLocalFile(makeFakeFile(), { ubuplayerEnabled: true, keepPrepared: true });
    assert.equal(unsupported.webCodecsSupported, false);
    assert.equal(unsupported.prepared, null);
    assert.equal(workers.at(-1).closed, true);
    webCodecsSupported = true;

    // 5. Aborting an in-flight probe closes the worker and rejects with AbortError
    holdProbe = true;
    const ac = new AbortController();
    const pendingProbe = probeLocalFile(makeFakeFile(), {
      ubuplayerEnabled: true,
      keepPrepared: true,
      signal: ac.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    const abortedWorker = workers.at(-1);
    ac.abort();
    await assert.rejects(
      () => pendingProbe,
      err => err?.name === 'AbortError',
    );
    assert.equal(abortedWorker.closed, true);
    holdProbe = false;

    // 6. room.js enrichLocalView disposes stale localFile.prepared when mediaVersion advances
    let roomDisposed = 0;
    const videoEl = element('video');
    videoEl.canPlayType = () => 'probably';
    const roomMount = mountModule(roomMod, {
      selected: 'room-1',
      config: { ubuplayer: true },
      video: videoEl,
      canUseUbuPlayer: () => true,
      canGpuTonemap: () => false,
      execute: () => Promise.resolve({ status: 'applied' }),
      fallbackPlayback: { receive: s => s, reset() {}, tick() {} },
      sync: { transition() {}, synchronize() {}, reset() {}, sharedSeek() {} },
      diagnostics: { state() {}, record() {} },
      roomUI: { render() {} },
      stageCards: { register() {}, sync() {} },
      bufferingViewers: new Map(),
      suppressedBuffering: new Set(),
      queueUI: { render() {}, restorePosition() {} },
      playerUI: { settingsOpen: () => false, reset() {} },
      captions: { update() {}, reset() {} },
      videoCheck: {},
      toasts: { show() {}, dismiss() {} },
      expected: () => 0,
      clock: () => '0:00',
    });
    try {
      roomMount.view.localFile = {
        key: 'local-file:1',
        file: fileA,
        name: 'movie.mkv',
        probed: { duration: 120, video: {}, audioTracks: [], subtitleTracks: [], chapters: [] },
        prepared: {
          dispose() {
            roomDisposed++;
          },
        },
        mediaVersion: 'v-old',
      };
      roomMount.api.applyState({
        id: 'room-1',
        roomName: 'Cinema',
        title: 'Next Film',
        mediaId: '102',
        mediaVersion: 'v-new',
        streamVersion: 's2',
        format: 'mp4',
        mediaUrl: '/media/102',
        viewers: 1,
        state: { paused: true, position: 0, duration: 120, volume: 80, muted: false },
        tracks: { audio: [], subtitles: [] },
      });
      assert.equal(roomDisposed, 1, 'room mediaVersion advance disposes unclaimed localFile.prepared');
      assert.equal(roomMount.view.localFile, undefined);
    } finally {
      roomMount.restore();
    }

    // 7. tracks-menu.js disposes prepared workers on mismatch cancel, room mediaVersion advance, and repick
    const prevResizeObserver = globalThis.ResizeObserver;
    const prevMutationObserver = globalThis.MutationObserver;
    const prevMatchMedia = globalThis.matchMedia;
    const prevGetComputedStyle = globalThis.getComputedStyle;
    globalThis.ResizeObserver = class FakeResizeObserver {
      observe() {}
      disconnect() {}
    };
    globalThis.MutationObserver = class FakeMutationObserver {
      observe() {}
      disconnect() {}
    };
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
    const tracksMenuMod = require('../web/watch/tracks-menu.js');
    const tracksById = new Map();
    const tracksDoc = stubDocument({
      getElementById: id => {
        if (!tracksById.has(id)) {
          const el = element();
          el.options = [];
          el.isConnected = false;
          if (id === 'player-mute') el.closest = () => element('div');
          tracksById.set(id, el);
        }
        return tracksById.get(id);
      },
    });
    const tracksMount = mountModule(tracksMenuMod, {
      selected: 'room-1',
      config: { ubuplayer: true },
      document: tracksDoc,
      playerPreferences: { subtitlePosition: 'bottom', subtitleSize: 'medium', volume: 100, muted: false },
      state: {
        id: 'room-1',
        mediaId: '101',
        mediaVersion: 'mv-1',
        streamVersion: 's1',
        format: 'mp4',
        state: { duration: 300 },
        tracks: { audio: [], subtitles: [] },
      },
      canUseUbuPlayer: () => true,
      operatorAllowsUbuPlayer: () => true,
      execute: () => Promise.resolve({ status: 'applied' }),
      fail() {},
      expected: () => 0,
      clock: s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`,
      toasts: { show() {}, dismiss() {} },
      applyState() {},
      applySubtitleAppearance() {},
      savePlayerPreferences() {},
      rememberPlayerSubtitles() {},
      VideoDecoder: globalThis.VideoDecoder,
      Worker: globalThis.Worker,
    });
    try {
      const input = tracksMount.view.document.getElementById('local-file-input');
      const cancelBtn = tracksMount.view.document.getElementById('local-file-cancel');

      // Mismatch prompt (probed 120s vs room 300s) -> cancel disposes prepared worker
      const mismatchFile1 = makeFakeFile();
      input.listeners.change({ target: { files: [mismatchFile1], value: 'a' } });
      await new Promise(resolve => setTimeout(resolve, 20));
      const mismatchWorker1 = workers.at(-1);
      assert.equal(mismatchWorker1.closed, false, 'mismatch keeps prepared worker ready until user decides');
      cancelBtn.listeners.click();
      assert.equal(mismatchWorker1.closed, true, 'mismatch cancel disposes prepared worker');

      // Mismatch prompt -> rapid repick disposes first candidate worker
      const mismatchFile2 = makeFakeFile();
      const mismatchFile3 = makeFakeFile();
      input.listeners.change({ target: { files: [mismatchFile2], value: 'b' } });
      await new Promise(resolve => setTimeout(resolve, 20));
      const mismatchWorker2 = workers.at(-1);
      assert.equal(mismatchWorker2.closed, false);
      input.listeners.change({ target: { files: [mismatchFile3], value: 'c' } });
      await new Promise(resolve => setTimeout(resolve, 20));
      const mismatchWorker3 = workers.at(-1);
      assert.equal(mismatchWorker2.closed, true, 'repick disposes previous mismatch candidate prepared worker');
      assert.equal(mismatchWorker3.closed, false);

      // Room advances mediaVersion while mismatch prompt is open -> renderTracks disposes prepared worker
      tracksMount.view.state = { ...tracksMount.view.state, mediaVersion: 'mv-2' };
      tracksMount.api.renderTracks();
      assert.equal(
        mismatchWorker3.closed,
        true,
        'room mediaVersion advance disposes pending candidate prepared worker',
      );

      // useRoomStream() disposes any uncommitted or pending prepared worker
      const mismatchFile4 = makeFakeFile();
      input.listeners.change({ target: { files: [mismatchFile4], value: 'd' } });
      await new Promise(resolve => setTimeout(resolve, 20));
      const mismatchWorker4 = workers.at(-1);
      assert.equal(mismatchWorker4.closed, false);
      await tracksMount.api.useRoomStream();
      assert.equal(mismatchWorker4.closed, true, 'useRoomStream disposes pending prepared worker');
    } finally {
      tracksMount.restore();
      if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
      else globalThis.ResizeObserver = prevResizeObserver;
      if (prevMutationObserver === undefined) delete globalThis.MutationObserver;
      else globalThis.MutationObserver = prevMutationObserver;
      if (prevMatchMedia === undefined) delete globalThis.matchMedia;
      else globalThis.matchMedia = prevMatchMedia;
      if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
      else globalThis.getComputedStyle = prevGetComputedStyle;
    }
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.VideoDecoder = prevVideoDecoder;
    globalThis.AudioContext = prevAudioContext;
  }
});

test('persisted pagehide keeps committed local File while releasing warm workers, and probe deadline bounds hung codec checks', async t => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const { probeLocalFile } = ubuMod;
  const tracksMenuMod = require('../web/watch/tracks-menu.js');

  const prevWorker = globalThis.Worker;
  const prevVideoDecoder = globalThis.VideoDecoder;
  const prevAudioContext = globalThis.AudioContext;
  const prevResizeObserver = globalThis.ResizeObserver;
  const prevMutationObserver = globalThis.MutationObserver;
  const prevMatchMedia = globalThis.matchMedia;
  const prevGetComputedStyle = globalThis.getComputedStyle;

  const workers = [];
  let codecCheckImpl = async () => ({ supported: true });

  async function flush() {
    await new Promise(resolve => setImmediate(resolve));
  }

  async function waitForTermination(worker, maxMs = 5000) {
    let done = false;
    worker.terminated.then(() => {
      done = true;
    });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !done; elapsed += 50) {
      t.mock.timers.tick(50);
      await flush();
    }
    assert.ok(done, 'expected worker to terminate within virtual timer budget');
    await worker.terminated;
  }

  class CountingWorker {
    constructor() {
      this.closeCount = 0;
      this.terminateCount = 0;
      this.onmessage = null;
      this.onerror = null;
      this._resolveTerminated = null;
      this.terminated = new Promise(resolve => {
        this._resolveTerminated = resolve;
      });
      workers.push(this);
    }
    postMessage(msg) {
      if (msg.type === 'close') {
        this.closeCount++;
        return;
      }
      if (msg.type === 'init' && msg.probeOnly) {
        queueMicrotask(() => {
          if (this.closeCount > 0 || this.terminateCount > 0) return;
          this.onmessage?.({
            data: {
              type: 'probed',
              duration: 120,
              video: { codec: 'h264', webCodecsCodec: 'avc1.640028', width: 1920, height: 1080 },
              audioTracks: [
                { id: 'local-a-1', default: true },
                { id: 'local-a-2', default: false },
              ],
              subtitleTracks: [{ id: 'local-s-3', codec: 'ass', delivery: 'ass', available: true }],
              chapters: [],
            },
          });
        });
      }
    }
    terminate() {
      this.terminateCount++;
      this._resolveTerminated?.();
    }
  }

  function makeFakeFile(name = 'movie.mkv', size = 2048) {
    return {
      size,
      name,
      slice(start = 0, end = size) {
        const len = Math.max(0, Math.min(size, end) - Math.max(0, start));
        return { arrayBuffer: async () => new Uint8Array(len).buffer };
      },
    };
  }

  globalThis.Worker = CountingWorker;
  globalThis.VideoDecoder = class DeferredVideoDecoder {
    static isConfigSupported(cfg) {
      return codecCheckImpl(cfg);
    }
  };
  globalThis.AudioContext = undefined;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  try {
    // 1. Persisted pagehide releases warm workers & unconfirmed mismatch candidates, keeps committed File & tracks,
    //    and non-persisted pagehide clears the committed localFile.
    const pagehideListeners = [];
    const fakeWindow = {
      addEventListener(type, fn) {
        if (type === 'pagehide') pagehideListeners.push(fn);
      },
      removeEventListener() {},
    };
    const tracksById = new Map();
    const tracksDoc = stubDocument({
      getElementById: id => {
        if (!tracksById.has(id)) {
          const el = element();
          el.options = [];
          el.isConnected = false;
          if (id === 'player-mute') el.closest = () => element('div');
          tracksById.set(id, el);
        }
        return tracksById.get(id);
      },
    });
    const tracksMount = mountModule(tracksMenuMod, {
      selected: 'room-1',
      config: { ubuplayer: true },
      document: tracksDoc,
      window: fakeWindow,
      playerPreferences: { subtitlePosition: 'bottom', subtitleSize: 'medium', volume: 100, muted: false },
      state: {
        id: 'room-1',
        mediaId: '101',
        mediaVersion: 'mv-1',
        streamVersion: 's1',
        format: 'local',
        state: { duration: 300 },
        tracks: { audio: [], subtitles: [] },
      },
      canUseUbuPlayer: () => true,
      operatorAllowsUbuPlayer: () => true,
      execute: () => Promise.resolve({ status: 'applied' }),
      fail() {},
      expected: () => 0,
      clock: s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`,
      toasts: { show() {}, dismiss() {} },
      applyState() {},
      applySubtitleAppearance() {},
      savePlayerPreferences() {},
      rememberPlayerSubtitles() {},
      VideoDecoder: globalThis.VideoDecoder,
      Worker: globalThis.Worker,
    });
    try {
      const committedFile = makeFakeFile('committed.mkv');
      let preparedDisposes = 0;
      tracksMount.view.localFile = {
        key: 'local-file:committed',
        file: committedFile,
        name: committedFile.name,
        probed: {
          duration: 300,
          video: { codec: 'h264', width: 1920, height: 1080 },
          audioTracks: [
            { id: 'local-a-1', default: true },
            { id: 'local-a-2', default: false },
          ],
          subtitleTracks: [{ id: 'local-s-3', codec: 'ass', delivery: 'ass', available: true }],
          chapters: [],
        },
        prepared: {
          dispose() {
            preparedDisposes++;
          },
        },
        mediaVersion: 'mv-1',
        audioId: 'local-a-2',
        subtitleId: 'local-s-3',
      };

      // Also stage an unconfirmed mismatch candidate before persisted pagehide
      const input = tracksDoc.getElementById('local-file-input');
      input.listeners.change({ target: { files: [makeFakeFile('mismatch.mkv')], value: 'm' } });
      await flush();
      const mismatchWorker = workers.at(-1);
      assert.equal(tracksDoc.getElementById('local-file-mismatch').hidden, false);
      assert.equal(mismatchWorker.closeCount, 0);

      for (const fn of pagehideListeners) fn({ persisted: true });
      assert.equal(preparedDisposes, 1, 'persisted pagehide disposes unclaimed prepared worker exactly once');
      assert.equal(mismatchWorker.closeCount, 1, 'persisted pagehide disposes unconfirmed mismatch candidate worker');
      await waitForTermination(mismatchWorker);
      assert.equal(mismatchWorker.terminateCount, 1);
      assert.equal(tracksDoc.getElementById('local-file-mismatch').hidden, true);
      assert.equal(tracksMount.view.localFile?.file, committedFile, 'persisted pagehide preserves committed File');
      assert.equal(tracksMount.view.localFile?.prepared, null, 'persisted pagehide clears prepared reference');
      assert.equal(tracksMount.view.localFile?.audioId, 'local-a-2');
      assert.equal(tracksMount.view.localFile?.subtitleId, 'local-s-3');

      // Reconnecting on pageshow with matching mediaVersion must keep local playback without requesting auto
      const savedLocalFile = tracksMount.view.localFile;
      const roomCommands = [];
      let attachedInput = null;
      const videoForRoom = element('video');
      videoForRoom.canPlayType = () => 'probably';
      const roomMount = mountModule(roomMod, {
        selected: 'room-1',
        config: { ubuplayer: true },
        video: videoForRoom,
        localFile: savedLocalFile,
        canUseUbuPlayer: () => true,
        canGpuTonemap: () => false,
        surface: {
          attachUbuPlayer(factory) {
            // Capture the input passed to UbuPlayer without needing a full canvas
            const prevUbuStart = ubuMod.UbuPlayer.prototype.start;
            ubuMod.UbuPlayer.prototype.start = async function () {
              attachedInput = this.input;
            };
            try {
              const p = factory(null);
              p.destroy();
              return p;
            } finally {
              ubuMod.UbuPlayer.prototype.start = prevUbuStart;
            }
          },
          detachUbuPlayer() {},
          width: () => 0,
          height: () => 0,
          isUbuPlayer: () => true,
        },
        watchFrames() {},
        execute: cmd => {
          roomCommands.push(cmd);
          return Promise.resolve({ status: 'applied' });
        },
        fallbackPlayback: { receive: s => s, reset() {}, tick() {} },
        sync: { transition() {}, synchronize() {}, reset() {}, sharedSeek() {} },
        diagnostics: { state() {}, record() {} },
        roomUI: { render() {} },
        stageCards: { register() {}, sync() {} },
        bufferingViewers: new Map(),
        suppressedBuffering: new Set(),
        queueUI: { render() {}, restorePosition() {} },
        playerUI: { settingsOpen: () => false, reset() {} },
        captions: { update() {}, reset() {}, setLocalSubtitle() {}, resetLocalRenderer() {} },
        videoCheck: {},
        toasts: { show() {}, dismiss() {} },
        expected: () => 42,
        clock: () => '0:42',
      });
      try {
        roomMount.api.applyState({
          id: 'room-1',
          roomName: 'Cinema',
          title: 'Committed Film',
          mediaId: '101',
          mediaVersion: 'mv-1',
          streamVersion: 's1',
          format: 'local',
          mediaUrl: 'local://selected',
          viewers: 1,
          state: { paused: true, position: 42, duration: 300, volume: 80, muted: false },
          tracks: { audio: [], subtitles: [] },
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(roomCommands.length, 0, 'persisted return does not send media.delivery.set auto');
        assert.equal(attachedInput?.file, committedFile, 're-attaches preserved committed File via cold reopen');
        assert.equal(attachedInput?.prepared, null, 're-attach has no stale prepared worker');
        assert.equal(roomMount.view.state?.tracks?.audioId, 'local-a-2');
        assert.equal(roomMount.view.state?.tracks?.subtitleId, 'local-s-3');
      } finally {
        roomMount.restore();
      }

      // Non-persisted pagehide (ordinary unload/reload) forgets the committed localFile
      tracksMount.view.localFile = savedLocalFile;
      for (const fn of pagehideListeners) fn({ persisted: false });
      assert.equal(tracksMount.view.localFile, undefined, 'non-persisted pagehide clears localFile');
    } finally {
      tracksMount.restore();
    }

    // 2. Hung VideoDecoder.isConfigSupported() is bounded by probe deadline; late resolve/reject cannot leak a handle or touch UI
    let resolveHungCodec;
    let rejectHungCodec;
    let markHungCodec1;
    const hungCodec1Started = new Promise(resolve => {
      markHungCodec1 = resolve;
    });
    codecCheckImpl = () => {
      markHungCodec1();
      return new Promise((resolve, reject) => {
        resolveHungCodec = resolve;
        rejectHungCodec = reject;
      });
    };
    const hungWorkerStart = workers.length;
    const hungProbe1 = assert.rejects(
      () =>
        probeLocalFile(makeFakeFile('hung1.mkv'), { ubuplayerEnabled: true, keepPrepared: true, probeTimeoutMs: 25 }),
      /timed out/i,
    );
    await hungCodec1Started;
    const hungWorker1 = workers[hungWorkerStart];
    t.mock.timers.tick(25);
    await hungProbe1;
    await waitForTermination(hungWorker1);
    assert.equal(hungWorker1.closeCount, 1, 'hung codec check closes worker exactly once');
    assert.equal(hungWorker1.terminateCount, 1, 'hung codec check terminates worker exactly once');
    // Late success after timeout must be ignored cleanly
    resolveHungCodec({ supported: true });
    await flush();
    t.mock.timers.tick(100);
    await flush();
    assert.equal(hungWorker1.closeCount, 1);
    assert.equal(hungWorker1.terminateCount, 1);

    // Late rejection after timeout must also be ignored cleanly
    let markHungCodec2;
    const hungCodec2Started = new Promise(resolve => {
      markHungCodec2 = resolve;
    });
    codecCheckImpl = () => {
      markHungCodec2();
      return new Promise((_, reject) => {
        rejectHungCodec = reject;
      });
    };
    const hungWorkerStart2 = workers.length;
    const hungProbe2 = assert.rejects(
      () =>
        probeLocalFile(makeFakeFile('hung2.mkv'), { ubuplayerEnabled: true, keepPrepared: true, probeTimeoutMs: 25 }),
      /timed out/i,
    );
    await hungCodec2Started;
    const hungWorker2 = workers[hungWorkerStart2];
    t.mock.timers.tick(25);
    await hungProbe2;
    await waitForTermination(hungWorker2);
    assert.equal(hungWorker2.closeCount, 1);
    assert.equal(hungWorker2.terminateCount, 1);
    rejectHungCodec(new Error('late codec check failure'));
    await flush();
    t.mock.timers.tick(100);
    await flush();
    assert.equal(hungWorker2.closeCount, 1);
    assert.equal(hungWorker2.terminateCount, 1);

    // 3. Full tracks-menu.js flow: hung codec check re-enables chooser on timeout, and late resolution cannot overwrite a newer file
    let resolveMenuHungCodec;
    let markMenuHungCodec;
    const menuHungCodecStarted = new Promise(resolve => {
      markMenuHungCodec = resolve;
    });
    codecCheckImpl = () => {
      markMenuHungCodec();
      return new Promise(resolve => {
        resolveMenuHungCodec = resolve;
      });
    };
    const menuById = new Map();
    const menuDoc = stubDocument({
      getElementById: id => {
        if (!menuById.has(id)) {
          const el = element();
          el.options = [];
          el.isConnected = false;
          if (id === 'player-mute') el.closest = () => element('div');
          menuById.set(id, el);
        }
        return menuById.get(id);
      },
    });
    const menuMount = mountModule(tracksMenuMod, {
      selected: 'room-1',
      config: { ubuplayer: true },
      document: menuDoc,
      playerPreferences: { subtitlePosition: 'bottom', subtitleSize: 'medium', volume: 100, muted: false },
      state: {
        id: 'room-1',
        mediaId: '101',
        mediaVersion: 'mv-1',
        streamVersion: 's1',
        format: 'mp4',
        state: { duration: 120 },
        tracks: { audio: [], subtitles: [] },
      },
      canUseUbuPlayer: () => true,
      operatorAllowsUbuPlayer: () => true,
      execute: () => Promise.resolve({ status: 'applied' }),
      fail() {},
      expected: () => 0,
      clock: s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`,
      toasts: { show() {}, dismiss() {} },
      applyState() {},
      applySubtitleAppearance() {},
      savePlayerPreferences() {},
      rememberPlayerSubtitles() {},
      VideoDecoder: globalThis.VideoDecoder,
      AudioWorkletNode: function FakeAudioWorkletNode() {},
      OffscreenCanvas: function FakeOffscreenCanvas() {},
      Worker: globalThis.Worker,
    });
    try {
      const input = menuDoc.getElementById('local-file-input');
      const chooseBtn = menuDoc.getElementById('local-file-choose');
      const statusEl = menuDoc.getElementById('local-file-status');
      const beforeHung = workers.length;

      input.listeners.change({ target: { files: [makeFakeFile('stalled.mkv')], value: 's' } });
      assert.equal(chooseBtn.disabled, true, 'chooser disables while probing');
      await menuHungCodecStarted;
      const stalledWorker = workers[beforeHung];
      t.mock.timers.tick(15000);
      await waitForTermination(stalledWorker);
      assert.equal(chooseBtn.disabled, false, 'chooser re-enables after codec check timeout');
      assert.equal(stalledWorker.closeCount, 1);
      assert.equal(stalledWorker.terminateCount, 1);
      assert.match(statusEl.textContent, /timed out/i);

      // Now pick a second file whose codec check succeeds quickly
      codecCheckImpl = async () => ({ supported: true });
      const goodFile = makeFakeFile('good.mkv');
      menuMount.view.state = { ...menuMount.view.state, format: 'local' };
      input.listeners.change({ target: { files: [goodFile], value: 'g' } });
      await flush();
      assert.equal(menuMount.view.localFile?.file, goodFile, 'second file commits cleanly after earlier timeout');
      assert.ok(menuMount.view.localFile?.prepared?.isReady(), 'fast supported pick still prepares worker');
      assert.match(statusEl.textContent, /good\.mkv/);
      const statusAfterGood = statusEl.textContent;

      // Late resolution of the first file's hung codec check must not replace status or touch the new file
      resolveMenuHungCodec({ supported: true });
      await flush();
      t.mock.timers.tick(100);
      await flush();
      assert.equal(menuMount.view.localFile?.file, goodFile);
      assert.equal(statusEl.textContent, statusAfterGood);
      assert.equal(stalledWorker.closeCount, 1);
      assert.equal(stalledWorker.terminateCount, 1);
      const goodWorker = workers.at(-1);
      menuMount.view.localFile?.prepared?.dispose?.();
      await waitForTermination(goodWorker);
    } finally {
      menuMount.restore();
    }
  } finally {
    t.mock.timers.reset();
    globalThis.Worker = prevWorker;
    globalThis.VideoDecoder = prevVideoDecoder;
    globalThis.AudioContext = prevAudioContext;
    if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevResizeObserver;
    if (prevMutationObserver === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = prevMutationObserver;
    if (prevMatchMedia === undefined) delete globalThis.matchMedia;
    else globalThis.matchMedia = prevMatchMedia;
    if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = prevGetComputedStyle;
  }
});

test('Phase 6 GPU polish: dynamic peak detection, Oklab gamut mapping, deband modes, and GPU scaling', async () => {
  const gpuMod = await import(pathToFileURL(path.join(__dirname, '..', 'web', 'ubuplayer-gpu.js')).href);
  const {
    nitsToPq,
    updateDynamicPeakState,
    perceptualGamutMapBt709,
    computeCanvasTargetSize,
    computeTonemapUniforms,
    createOffscreenRenderer,
    SDR_WHITE_NITS,
  } = gpuMod;

  const dstMaxPq = nitsToPq(SDR_WHITE_NITS);
  const srcMinPq = nitsToPq(0.005);

  // 1. Dynamic peak detection: instant initial lock, smooth IIR filtering, scene-cut reset, and dark-scene 1:1 identity
  const s1 = updateDynamicPeakState(null, nitsToPq(1000), 0.35, dstMaxPq, srcMinPq);
  assert.equal(s1.sceneCut, true, 'first frame locks immediately');
  assert.ok(Math.abs(s1.effMaxPq - nitsToPq(1000)) < 1e-6);
  assert.ok(s1.kneeStart > 0 && s1.kneeStart < 1, '1000-nit scene engages BT.2390 shoulder');

  // Small gradual change within same scene -> smooth IIR (no scene cut)
  const s2 = updateDynamicPeakState(s1, nitsToPq(2000), 0.37, dstMaxPq, srcMinPq);
  assert.equal(s2.sceneCut, false, 'small luminance shift does not trigger scene cut');
  assert.ok(s2.effMaxPq > s1.effMaxPq && s2.effMaxPq < nitsToPq(1100), 'peak smooths gradually');

  // Abrupt cut to dark scene (80 nits, below 203-nit SDR white) -> instant reset + 1:1 identity (no brightening!)
  const s3 = updateDynamicPeakState(s2, nitsToPq(80), 0.15, dstMaxPq, srcMinPq);
  assert.equal(s3.sceneCut, true, 'abrupt avg PQ drop triggers scene cut');
  assert.ok(Math.abs(s3.effMaxPq - dstMaxPq) < 1e-6, 'dark scene clamps peak to SDR white');
  assert.equal(s3.maxLumNorm, 1.0, 'dark scene keeps maxLumNorm=1.0');
  assert.equal(s3.kneeStart, 1.0, 'dark scene keeps kneeStart=1.0 (exact 1:1 identity)');

  // 2. Perceptual Oklab gamut mapping: in-gamut passthrough, wide-gamut negative channels, >1.0 highlight compression
  const inGamut = perceptualGamutMapBt709([0.25, 0.5, 0.75]);
  assert.deepEqual(inGamut, [0.25, 0.5, 0.75], 'in-gamut BT.709 passes through untouched');

  // Pure BT.2020 red mapped to BT.709 linear: [1.6605, -0.1246, -0.0182] * 0.5
  const wideRed = perceptualGamutMapBt709([0.8302, -0.0623, -0.0091]);
  assert.ok(
    wideRed.every(c => c >= 0 && c <= 1),
    'wide-gamut red maps inside [0, 1]^3',
  );
  assert.ok(wideRed[0] > wideRed[1] && wideRed[0] > wideRed[2], 'wide-gamut red preserves dominant red hue');

  // Saturated bright highlight > 1.0 (e.g. orange [1.6, 0.7, 0.1]): must stay in [0, 1] without clipping to yellow
  const brightOrange = perceptualGamutMapBt709([1.6, 0.7, 0.1]);
  assert.ok(
    brightOrange.every(c => c >= 0 && c <= 1),
    'bright highlight compresses inside [0, 1]^3',
  );
  assert.ok(brightOrange[0] > brightOrange[1] && brightOrange[1] > brightOrange[2], 'preserves orange hue order');

  // 3. GPU canvas target size & scaling mode
  assert.deepEqual(
    computeCanvasTargetSize(1920, 1080, 3840, 2160, 'high'),
    { width: 3840, height: 2160, scaleMode: 'upscale' },
    '1080p on 4K display upscales to 4K',
  );
  assert.deepEqual(
    computeCanvasTargetSize(3840, 2160, 1920, 1080, 'high'),
    { width: 1920, height: 1080, scaleMode: 'downscale' },
    '4K on 1080p display downscales to 1080p',
  );
  assert.deepEqual(
    computeCanvasTargetSize(1920, 800, 1920, 1080, 'high'),
    { width: 1920, height: 800, scaleMode: 'native' },
    '2.40:1 1920x800 inside 1920x1080 stays native 1:1',
  );
  assert.deepEqual(
    computeCanvasTargetSize(1920, 1080, 3840, 2160, 'standard'),
    { width: 1920, height: 1080, scaleMode: 'native' },
    'standard scaling keeps video native resolution',
  );

  // 4. computeTonemapUniforms respects peakDetect, debandMode, and scalingMode
  const uAutoSdr = computeTonemapUniforms({ hdr: false }, null, { debandMode: 'auto' });
  assert.equal(uAutoSdr.debandEnabled, false, 'deband=auto is off for SDR');
  const uOnSdr = computeTonemapUniforms({ hdr: false }, null, { debandMode: 'on' });
  assert.equal(uOnSdr.debandEnabled, true, 'deband=on enables debanding on SDR');
  const uOffHdr = computeTonemapUniforms({ hdr: true, hdrKind: 'hdr10' }, null, {
    debandMode: 'off',
    peakDetect: false,
  });
  assert.equal(uOffHdr.debandEnabled, false, 'deband=off disables HDR debanding');
  assert.equal(uOffHdr.peakDetectEnabled, false, 'peakDetect=false selects static peak');

  // 5. WebGPU compute peak detection + live viewport scaling & resetPeakState
  let computeDispatches = 0;
  let lastWrittenU32 = null;
  let lastWrittenF32 = null;
  const origNav = globalThis.navigator;
  const origGpuBufUsage = globalThis.GPUBufferUsage;
  const origGpuTexUsage = globalThis.GPUTextureUsage;
  const origVF = globalThis.VideoFrame;
  const origOffscreen = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
    getContext() {
      return { fillRect() {} };
    }
  };
  globalThis.GPUBufferUsage = { UNIFORM: 0x40, COPY_DST: 0x08, STORAGE: 0x80 };
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 0x04, COPY_DST: 0x02, RENDER_ATTACHMENT: 0x10 };
  globalThis.VideoFrame = class FakeVF {
    constructor(src, opts) {
      this.colorSpace = opts?.colorSpace || src?.colorSpace;
      this.displayWidth = src.displayWidth;
      this.displayHeight = src.displayHeight;
    }
    close() {}
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          requestDevice: async () => ({
            createShaderModule: ({ code }) => ({ code }),
            createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
            createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
            createBuffer: () => ({ destroy() {} }),
            createSampler: () => ({}),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups() {
                  computeDispatches++;
                },
                end() {},
              }),
              beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
              finish: () => ({}),
            }),
            pushErrorScope() {},
            popErrorScope: async () => null,
            queue: {
              copyExternalImageToTexture() {},
              writeBuffer: (_buf, _off, data) => {
                const copy = data.slice(0);
                lastWrittenU32 = new Uint32Array(copy);
                lastWrittenF32 = new Float32Array(copy);
              },
              submit() {},
            },
            destroy() {},
          }),
        }),
      },
    },
  });
  try {
    const canvas = {
      width: 1920,
      height: 1080,
      getContext: kind =>
        kind === 'webgpu'
          ? {
              configure() {},
              unconfigure() {},
              getCurrentTexture: () => ({ createView: () => ({}) }),
            }
          : null,
    };
    const r = await createOffscreenRenderer(canvas, { preferWebGpu: true, peakDetect: true, scalingMode: 'high' });
    assert.equal(r.backend, 'webgpu');
    assert.equal(r.dynamicPeakActive, true, 'WebGPU compute peak detection is active');
    r.setViewportSize(3840, 2160);
    await r.renderFrame(
      { displayWidth: 1920, displayHeight: 1080, format: 'NV12', timestamp: 0 },
      { hdr: true, hdrKind: 'hdr10' },
      null,
      false,
    );
    assert.equal(canvas.width, 3840, 'canvas scales up to 4K viewport');
    assert.equal(canvas.height, 2160);
    assert.equal(computeDispatches, 1, 'peak compute pass dispatched on first HDR frame');
    assert.equal(lastWrittenU32[14], 1, 'peakDetect uniform flag = 1');
    assert.equal(lastWrittenU32[15], 1, 'scaleMode uniform flag = 1 (Catmull-Rom upscale)');
    assert.equal(lastWrittenF32[51], 1.0, 'first frame requests peak state reset');

    // Second frame should NOT request reset until resetPeakState() is called
    await r.renderFrame(
      { displayWidth: 1920, displayHeight: 1080, format: 'NV12', timestamp: 41666 },
      { hdr: true, hdrKind: 'hdr10' },
      null,
      false,
    );
    assert.equal(computeDispatches, 2);
    assert.equal(lastWrittenF32[51], 0.0, 'subsequent frame smooths peak state');

    r.resetPeakState();
    await r.renderFrame(
      { displayWidth: 1920, displayHeight: 1080, format: 'NV12', timestamp: 83333 },
      { hdr: true, hdrKind: 'hdr10' },
      null,
      false,
    );
    assert.equal(lastWrittenF32[51], 1.0, 'seek reset triggers immediate peak reset');

    // Switching to static peak + standard scaling takes effect live
    r.setVideoOptions({ peakDetect: false, scalingMode: 'standard' });
    assert.equal(r.dynamicPeakActive, false);
    await r.renderFrame(
      { displayWidth: 1920, displayHeight: 1080, format: 'NV12', timestamp: 125000 },
      { hdr: true, hdrKind: 'hdr10' },
      null,
      false,
    );
    assert.equal(computeDispatches, 3, 'no compute dispatch when static peak is selected');
    assert.equal(canvas.width, 1920, 'canvas returns to native video width in standard scaling');
    assert.equal(lastWrittenU32[14], 0);
    assert.equal(lastWrittenU32[15], 0);
    r.destroy();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.GPUBufferUsage = origGpuBufUsage;
    globalThis.GPUTextureUsage = origGpuTexUsage;
    globalThis.VideoFrame = origVF;
    globalThis.OffscreenCanvas = origOffscreen;
  }
});

test('UbuPlayer scales buffer budgets by device memory and tracks truthful multi-range historical buffers', async () => {
  const ubuMod = await import(pathToFileURL(path.join(__dirname, '..', 'web', 'ubuplayer.js')).href);
  const { UbuPlayer, HttpRangeReader, ubuPlayerBufferBudget, mergeBufferedRanges } = ubuMod;

  // 1. Device-memory budget tiers and explicit user presets
  assert.deepEqual(ubuPlayerBufferBudget(4), {
    maxVideoPacketBytes: 96 * 1024 * 1024,
    maxCachedBlocks: 24,
    maxHttpChunks: 16,
    aheadSeconds: 30,
  });
  assert.deepEqual(ubuPlayerBufferBudget(8), {
    maxVideoPacketBytes: 160 * 1024 * 1024,
    maxCachedBlocks: 32,
    maxHttpChunks: 48,
    aheadSeconds: 30,
  });
  assert.deepEqual(ubuPlayerBufferBudget(undefined), {
    maxVideoPacketBytes: 160 * 1024 * 1024,
    maxCachedBlocks: 32,
    maxHttpChunks: 48,
    aheadSeconds: 30,
  });
  assert.deepEqual(ubuPlayerBufferBudget(16), {
    maxVideoPacketBytes: 160 * 1024 * 1024,
    maxCachedBlocks: 32,
    maxHttpChunks: 64,
    aheadSeconds: 30,
  });
  assert.deepEqual(ubuPlayerBufferBudget(8, 'large'), {
    maxVideoPacketBytes: 256 * 1024 * 1024,
    maxCachedBlocks: 48,
    maxHttpChunks: 128,
    aheadSeconds: 60,
  });
  assert.deepEqual(ubuPlayerBufferBudget(8, 'max'), {
    maxVideoPacketBytes: 384 * 1024 * 1024,
    maxCachedBlocks: 64,
    maxHttpChunks: 256,
    aheadSeconds: 120,
  });

  // 2. Range merging, sorting, and clamping
  assert.deepEqual(
    mergeBufferedRanges(
      [
        { start: 200, end: 215 },
        { start: 10, end: 25 },
        { start: 25.2, end: 40 },
        { start: 700, end: 730 },
      ],
      450,
      462,
      716.5,
    ),
    [
      [10, 40],
      [200, 215],
      [450, 462],
      [700, 716.5],
    ],
  );

  // 3. HttpRangeReader LRU eviction + truthful UbuPlayer multi-range buffered tracking
  const evictedLog = [];
  const reader = new HttpRangeReader('https://example.test/4k-remux.mp4', {
    fileSize: 100 * 1024 * 1024,
    maxChunks: 2,
    onEvict: chunks => evictedLog.push(...chunks),
  });
  reader.storeChunk(1, new Uint8Array(8));
  reader.storeChunk(5, new Uint8Array(8));
  assert.equal(reader.hasChunk(1), true);
  assert.equal(reader.hasChunk(5), true);
  assert.deepEqual(evictedLog, []);

  // Construct a lightweight UbuPlayer instance without booting real Worker/AudioContext
  const player = Object.create(UbuPlayer.prototype);
  player.destroyed = false;
  player._duration = 720;
  player.seekGen = 1;
  player.bufferedStart = 0;
  player.bufferedEnd = 0;
  player.cachedTimeSpans = [];
  player.bufferedRanges = [];
  player.reader = reader;
  player.buffered = {
    length: 0,
    start: index => {
      if (!Number.isInteger(index) || index < 0 || index >= player.bufferedRanges.length) {
        throw new DOMException('Index out of bounds');
      }
      return player.bufferedRanges[index][0];
    },
    end: index => {
      if (!Number.isInteger(index) || index < 0 || index >= player.bufferedRanges.length) {
        throw new DOMException('Index out of bounds');
      }
      return player.bufferedRanges[index][1];
    },
  };
  reader.onEvict = chunks => {
    evictedLog.push(...chunks);
    player.updateBufferedObject();
  };

  // First playback window at 10-25s backed by chunk 1
  player.bufferedStart = 10;
  player.bufferedEnd = 25;
  player.recordChunkSpans([{ start: 10, end: 25, minChunk: 1, maxChunk: 1 }]);
  player.updateBufferedObject();
  assert.equal(player.buffered.length, 1);
  assert.equal(player.buffered.start(0), 10);
  assert.equal(player.buffered.end(0), 25);

  // Seek to 450-465s backed by chunk 5: both historical (10-25s) and active (450-465s) ranges appear
  player.bufferedStart = 450;
  player.bufferedEnd = 465;
  player.recordChunkSpans([{ start: 450, end: 465, minChunk: 5, maxChunk: 5 }]);
  player.updateBufferedObject();
  assert.equal(player.buffered.length, 2);
  assert.deepEqual(
    [
      [player.buffered.start(0), player.buffered.end(0)],
      [player.buffered.start(1), player.buffered.end(1)],
    ],
    [
      [10, 25],
      [450, 465],
    ],
  );
  assert.equal(player.isBufferedAt(15), true);
  assert.equal(player.isBufferedAt(455), true);
  assert.equal(player.isBufferedAt(200), false);
  assert.throws(() => player.buffered.start(2), DOMException);

  // Storing chunk 9 evicts oldest chunk (1) -> historical range 10-25s disappears immediately
  reader.storeChunk(9, new Uint8Array(8));
  assert.deepEqual(evictedLog, [1]);
  assert.equal(reader.hasChunk(1), false);
  assert.equal(player.buffered.length, 1);
  assert.equal(player.buffered.start(0), 450);
  assert.equal(player.buffered.end(0), 465);
  assert.equal(player.isBufferedAt(15), false);

  // Live preset updates resize reader maxChunks and notify worker
  const posted = [];
  player.options = { deviceMemory: 8 };
  player.worker = { postMessage: msg => posted.push(msg) };
  player.setBufferPreset('max');
  assert.equal(reader.maxChunks, 256);
  assert.deepEqual(posted[0], {
    type: 'setBufferBudget',
    maxVideoPacketBytes: 384 * 1024 * 1024,
    maxCachedBlocks: 64,
    aheadSeconds: 120,
  });
  reader.setMaxChunks(1);
  assert.equal(reader.hasChunk(5), false);
  assert.equal(reader.hasChunk(9), true);
});

test('offline playback applies transport-bar relative seeks and tracks-menu track changes', async t => {
  const offlineMod = require('../web/watch/offline-player.js');
  const calls = [];
  const ubu = {
    currentTime: 100,
    selectAudio: id => calls.push(['audio', id]),
    selectSubtitle: id => calls.push(['subtitle', id]),
  };
  const context = mountModule(offlineMod, {
    ubuplayer: ubu,
    state: {
      offlineLocal: true,
      state: { position: 100, duration: 600, paused: false },
      tracks: { audio: [{ id: 'local-a-0' }, { id: 'local-a-1', default: true }], subtitles: [] },
    },
    captions: { setLocalSubtitle: spec => calls.push(['captions', spec]) },
    time: { setInterval() {}, clearInterval() {} },
  });
  t.after(context.restore);
  const run = command => context.api.executeOffline(command);
  // The transport bar and arrow keys send `seconds`.
  await run({ action: 'media.seek.relative', args: { seconds: -15 } });
  assert.equal(ubu.currentTime, 85);
  await run({ action: 'media.tracks.set', args: { mediaVersion: 1, streamVersion: 1, subtitleId: 'local-s-2' } });
  await run({ action: 'media.tracks.set', args: { audioId: 'auto', subtitleId: 'off' } });
  assert.deepEqual(calls, [
    ['subtitle', 'local-s-2'],
    ['audio', 'local-a-1'],
    ['subtitle', null],
    ['captions', null],
  ]);
  assert.equal(context.view.state.tracks.subtitleChoice, 'off');
});

test('UbuPlayer seeks made before the worker has a source start there, on the generation the worker reports', async t => {
  const { UbuPlayer } = await import(pathToFileURL(path.join(__dirname, '../web/ubuplayer.js')).href);
  const posted = [];
  const prevWorker = globalThis.Worker;
  globalThis.Worker = class {
    postMessage(msg) {
      posted.push(msg);
    }
    terminate() {}
  };
  t.after(() => {
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  });
  let releaseProbe;
  const reader = () => ({
    probe: () =>
      new Promise(resolve => {
        releaseProbe = () => resolve({ fileSize: 1000, initialBytes: new Uint8Array(8) });
      }),
    abort() {},
  });
  const until = async cond => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise(r => setTimeout(r, 1));
    assert.ok(cond());
  };

  // First load: the room's sync seek lands while the engine boots and the file is probed.
  const player = new UbuPlayer(
    null,
    { reader: reader() },
    () => 0,
    () => {},
    {},
  );
  player.seek(42);
  await until(() => releaseProbe);
  releaseProbe();
  await until(() => posted.some(m => m.type === 'init'));
  const init = posted.find(m => m.type === 'init');
  assert.equal(posted.filter(m => m.type === 'seek').length, 0, 'no seek reaches a worker without a source');
  assert.equal(init.seekGen, player.seekGen, 'worker starts on the generation the player waits for');
  assert.equal(init.startTime, 42);

  // In-place swap: a seek during the new file's probe must not go to the old source.
  posted.length = 0;
  releaseProbe = undefined;
  const swap = player.setSource({ reader: reader() }, {});
  await until(() => releaseProbe);
  player.seek(7);
  releaseProbe();
  await swap;
  const next = posted.find(m => m.type === 'setSource');
  assert.equal(posted.filter(m => m.type === 'seek').length, 0, 'the old source is not seeked');
  assert.equal(next.seekGen, player.seekGen);
  assert.equal(next.startTime, 7);
  player.destroy();
});
