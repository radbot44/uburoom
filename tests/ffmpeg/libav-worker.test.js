'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { pathToFileURL } = require('node:url');

let hasFfmpeg = false;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
  hasFfmpeg = true;
} catch {}

describeWasmSuite();

function createMockWebCodecs() {
  const stats = {
    configureCount: 0,
    resetCount: 0,
    closeCount: 0,
    configs: [],
    chunks: [],
  };
  class MockEncodedVideoChunk {
    constructor(init) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.duration = init.duration;
      this.byteLength = init.data.byteLength;
    }
  }
  class MockVideoDecoder {
    static async isConfigSupported(config) {
      return { supported: true, config };
    }
    constructor(init) {
      this._output = init.output;
      this._error = init.error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
    }
    configure(config) {
      stats.configureCount++;
      stats.configs.push(config);
      this.state = 'configured';
    }
    decode(chunk) {
      stats.chunks.push(chunk);
      const width = stats.configs.at(-1)?.codedWidth || 320;
      const height = stats.configs.at(-1)?.codedHeight || 180;
      const frame = {
        timestamp: chunk.timestamp,
        duration: chunk.duration,
        displayWidth: width,
        displayHeight: height,
        codedWidth: width,
        codedHeight: height,
        format: 'I420',
        colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
        close() {},
      };
      queueMicrotask(() => {
        if (this.state === 'configured') this._output(frame);
      });
    }
    async flush() {}
    reset() {
      stats.resetCount++;
    }
    close() {
      stats.closeCount++;
      this.state = 'closed';
    }
  }
  const createOffscreenRenderer = async () => ({
    backend: 'mock',
    hdrOutputActive: false,
    renderFrame: async () => {},
    setTargetHdr() {},
    destroy() {},
  });
  return { stats, VideoDecoder: MockVideoDecoder, EncodedVideoChunk: MockEncodedVideoChunk, createOffscreenRenderer };
}

function describeWasmSuite() {
  if (!hasFfmpeg) return;
  let tmpDir;
  let createWorkerEngine;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-ubuplayer-test-'));
    const workerMod = await import(pathToFileURL(path.join(__dirname, '../../web/ubuplayer-worker.js')).href);
    createWorkerEngine = workerMod.createWorkerEngine;

    const fontPath = path.join(tmpDir, 'DummyFont.ttf');
    fs.writeFileSync(fontPath, Buffer.alloc(256, 0x42));
    const assPath = path.join(tmpDir, 'subs.ass');
    fs.writeFileSync(
      assPath,
      [
        '[Script Info]',
        'ScriptType: v4.00+',
        'PlayResX: 320',
        'PlayResY: 180',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        'Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1',
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:00.20,0:00:02.50,Default,,0,0,0,,Hello from embedded MKV ASS!',
        '',
      ].join('\n'),
    );

    // 1. Dual-audio MKV: H.264 + DTS 5.1 + AC-3 Stereo + ASS + TTF attachment
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x90:rate=24:duration=3',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=3',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000:duration=3',
      '-i',
      assPath,
      '-attach',
      fontPath,
      '-metadata:s:t:0',
      'mimetype=application/x-truetype-font',
      '-metadata:s:t:0',
      'filename=DummyFont.ttf',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-map',
      '2:a:0',
      '-map',
      '3:s:0',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '24',
      '-c:a:0',
      'dca',
      '-strict',
      '-2',
      '-ac:a:0',
      '6',
      '-b:a:0',
      '768k',
      '-c:a:1',
      'ac3',
      '-ac:a:1',
      '2',
      '-b:a:1',
      '192k',
      '-metadata:s:a:1',
      'language=jpn',
      '-c:s:0',
      'ass',
      path.join(tmpDir, 'dts_dual.mkv'),
    ]);

    // 2. HEVC 10-bit HDR10 (SMPTE ST 2084 + MasteringDisplay/ContentLight SEI) + TrueHD + E-AC-3 5.1 MKV
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x90:rate=24:duration=4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=523:sample_rate=48000:duration=4',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-map',
      '1:a:0',
      '-c:v',
      'libx265',
      '-threads',
      '1',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p10le',
      '-x265-params',
      'keyint=24:min-keyint=24:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400:log-level=error',
      '-c:a:0',
      'truehd',
      '-strict',
      '-2',
      '-ac:a:0',
      '2',
      '-c:a:1',
      'eac3',
      '-ac:a:1',
      '6',
      '-b:a:1',
      '384k',
      path.join(tmpDir, 'hevc_hdr10_truehd.mkv'),
    ]);
  });

  after(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test(
    'ubuplayer-worker demuxes MKV compressed packets + direct Float32 PCM and switches audio/subtitles without resetting VideoDecoder',
    { timeout: 20000 },
    async () => {
      const fileBuf = fs.readFileSync(path.join(tmpDir, 'dts_dual.mkv'));
      const mockWC = createMockWebCodecs();
      const pcmBatches = [];
      const subEvents = [];
      let readyMsg = null;
      let switchedMsg = null;

      await new Promise((resolve, reject) => {
        const engine = createWorkerEngine(msg => {
          if (msg.type === 'read') {
            const copy = new Uint8Array(fileBuf.subarray(msg.start, Math.min(fileBuf.length, msg.end)));
            setImmediate(() => engine.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
          } else if (msg.type === 'error') {
            void engine.cleanup().then(() => reject(new Error(msg.message)));
          } else if (msg.type === 'ready') {
            readyMsg = msg;
            engine.onMessage({ type: 'selectSubtitle', subGen: 1, subtitleId: msg.subtitleTracks[0].id, time: 0 });
          } else if (msg.type === 'subtitleInit' || msg.type === 'subtitleData') {
            subEvents.push(msg);
          } else if (msg.type === 'audioPcm') {
            pcmBatches.push(msg);
            if (msg.audioGen === 0 && msg.eof && !switchedMsg) {
              // Switch live to Track 2 (Japanese AC-3) mid-session without seeking video!
              engine.onMessage({
                type: 'selectAudio',
                audioGen: 2,
                audioId: readyMsg.audioTracks[1].id,
                time: 1.0,
                aheadSeconds: 10,
              });
            } else if (msg.audioGen === 2 && msg.samples > 0) {
              void engine.cleanup().then(resolve);
            }
          } else if (msg.type === 'audioSwitched') {
            switchedMsg = msg;
          }
        }, mockWC);

        const initial = new Uint8Array(fileBuf.subarray(0, Math.min(fileBuf.length, 65536)));
        engine.onMessage({
          type: 'init',
          fileSize: fileBuf.length,
          aheadSeconds: 30,
          initialBytes: initial.buffer,
          canvas: {},
        });
      });

      assert.ok(readyMsg, 'Worker emitted ready metadata');
      assert.match(readyMsg.video.webCodecsCodec, /^avc1\./);
      assert.equal(readyMsg.audioTracks.length, 2, 'Detected both DTS 5.1 and AC-3 2.0 audio tracks');
      assert.equal(readyMsg.audioTracks[0].codec, 'dts');
      assert.equal(readyMsg.audioTracks[1].codec, 'ac3');
      assert.equal(readyMsg.subtitleTracks.length, 1);

      // Verify VideoDecoder was configured ONCE and NEVER reset during selectSubtitle or selectAudio!
      assert.equal(mockWC.stats.configureCount, 1, 'VideoDecoder configured once');
      assert.equal(mockWC.stats.resetCount, 0, 'selectAudio and selectSubtitle never reset VideoDecoder');
      assert.equal(mockWC.stats.chunks.length, 72, 'All 72 compressed H.264 packets fed directly to VideoDecoder');

      // Verify direct Float32 stereo PCM output for DTS 5.1 and switched AC-3
      const gen0Samples = pcmBatches.filter(b => b.audioGen === 0).reduce((acc, b) => acc + b.samples, 0);
      assert.ok(gen0Samples > 48000 * 2.5, 'Decoded >2.5s of 48 kHz Float32 PCM from DTS 5.1');
      assert.equal(switchedMsg?.selectedAudioId, readyMsg.audioTracks[1].id);
      assert.ok(
        pcmBatches.some(b => b.audioGen === 2 && b.samples > 0),
        'Decoded switched AC-3 audio to Float32 PCM',
      );

      // Verify embedded ASS subtitle header, MKV TTF font attachment, and Dialogue packet extraction
      const subInit = subEvents.find(e => e.type === 'subtitleInit');
      assert.ok(subInit, 'Emitted ASS subtitleInit');
      assert.equal(subInit.fonts.length, 1, 'Extracted MKV TTF font attachment');
      assert.equal(subInit.fonts[0].byteLength, 256);
      assert.ok(
        subEvents.some(e => e.type === 'subtitleData'),
        'Streamed ASS Dialogue packet data',
      );
    },
  );

  test(
    'ubuplayer-worker detects 10-bit HEVC HDR10 metadata, decodes TrueHD 5.1 to Float32 PCM, and aligns mid-stream seek',
    { timeout: 20000 },
    async () => {
      const fileBuf = fs.readFileSync(path.join(tmpDir, 'hevc_hdr10_truehd.mkv'));
      const mockWC = createMockWebCodecs();
      let readyMsg = null;
      const pcmBatches = [];
      const presentedFrames = [];
      let audioDone = false;

      await new Promise((resolve, reject) => {
        const maybeDone = engine => {
          if (audioDone && presentedFrames.length > 0) {
            void engine.cleanup().then(resolve);
          }
        };
        const engine = createWorkerEngine(msg => {
          if (msg.type === 'read') {
            const copy = new Uint8Array(fileBuf.subarray(msg.start, Math.min(fileBuf.length, msg.end)));
            setImmediate(() => engine.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
          } else if (msg.type === 'ready') {
            readyMsg = msg;
          } else if (msg.type === 'framePresented') {
            presentedFrames.push(msg);
            maybeDone(engine);
          } else if (msg.type === 'audioPcm') {
            pcmBatches.push(msg);
            if (msg.eof) {
              audioDone = true;
              maybeDone(engine);
            }
          } else if (msg.type === 'error') {
            void engine.cleanup().then(() => reject(new Error(msg.message)));
          }
        }, mockWC);

        engine.onMessage({
          type: 'init',
          fileSize: fileBuf.length,
          startTime: 2.0,
          aheadSeconds: 10,
          canvas: {},
        });
      });

      assert.match(readyMsg.video.webCodecsCodec, /^hev1\.|^hvc1\./, 'Built WebCodecs HEVC codec string');
      assert.equal(readyMsg.video.bitDepth, 10);
      assert.equal(readyMsg.video.hdr, true);
      assert.equal(readyMsg.video.hdrKind, 'hdr10');
      assert.equal(readyMsg.video.maxCll, 1000);
      assert.equal(readyMsg.video.maxFall, 400);
      assert.equal(readyMsg.audioTracks.length, 2, 'Detected both TrueHD and E-AC-3 5.1 audio tracks');
      assert.equal(readyMsg.audioTracks[0].codec, 'truehd');
      assert.equal(readyMsg.audioTracks[1].codec, 'eac3');

      assert.ok(mockWC.stats.chunks.length > 0, 'Fed seeked HEVC chunks to VideoDecoder');
      assert.equal(mockWC.stats.chunks[0].type, 'key', 'First fed HEVC chunk after seek is a keyframe');
      const firstVideoSec = mockWC.stats.chunks[0].timestamp / 1_000_000;
      assert.ok(firstVideoSec <= 2.05, `VideoDecoder starts at preceding GOP keyframe <= 2.0s (got ${firstVideoSec}s)`);
      assert.ok(presentedFrames.length > 0, 'Presented target video frame after discarding GOP pre-roll');
      assert.ok(
        Math.abs(presentedFrames[0].mediaTime - 2.0) < 0.1,
        `First presented frame after paused seek is at ~2.0s (got ${presentedFrames[0].mediaTime}s)`,
      );

      const firstAudio = pcmBatches.find(b => b.samples > 0);
      assert.ok(firstAudio, 'Decoded TrueHD audio to Float32 PCM');
      const firstAudioSec = firstAudio.startSample / firstAudio.sampleRate;
      assert.ok(
        Math.abs(firstAudioSec - 2.0) < 0.05,
        `Seeked TrueHD PCM starts sample-accurately at 2.0s (got ${firstAudioSec}s)`,
      );
    },
  );

  test(
    'ubuplayer-worker preserves B-frame pyramid presentation timestamps without synthetic DTS clamping and boosts discrete 5.1 center channel in dialogue mode',
    { timeout: 20000 },
    async () => {
      const bframeMkv = path.join(tmpDir, 'bframes_51.mkv');
      execFileSync('ffmpeg', [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x90:rate=24:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=500:sample_rate=48000:duration=2',
        '-filter_complex',
        '[1:a]pan=5.1|FC=c0[aout]',
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
        '-c:v',
        'libx264',
        '-threads',
        '1',
        '-preset',
        'fast',
        '-pix_fmt',
        'yuv420p',
        '-bf',
        '4',
        '-b_strategy',
        '0',
        '-x264-params',
        'b-pyramid=normal:keyint=24:min-keyint=24:log-level=error',
        '-c:a',
        'dca',
        '-strict',
        '-2',
        '-b:a',
        '768k',
        bframeMkv,
      ]);

      const fileBuf = fs.readFileSync(bframeMkv);
      const runMode = async mode => {
        const mockWC = createMockWebCodecs();
        const leftChunks = [];
        let readyMsg = null;
        await new Promise((resolve, reject) => {
          const engine = createWorkerEngine(msg => {
            if (msg.type === 'read') {
              const copy = new Uint8Array(fileBuf.subarray(msg.start, Math.min(fileBuf.length, msg.end)));
              setImmediate(() => engine.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
            } else if (msg.type === 'ready') {
              readyMsg = msg;
            } else if (msg.type === 'audioPcm') {
              if (msg.channels?.[0]?.length) leftChunks.push(new Float32Array(msg.channels[0]));
              if (msg.eof) void engine.cleanup().then(resolve);
            } else if (msg.type === 'error') {
              void engine.cleanup().then(() => reject(new Error(msg.message)));
            }
          }, mockWC);
          engine.onMessage({
            type: 'init',
            fileSize: fileBuf.length,
            audioMode: mode,
            aheadSeconds: 10,
            canvas: {},
          });
        });
        let sumSq = 0;
        let count = 0;
        for (const arr of leftChunks) {
          for (let i = 0; i < arr.length; i++) {
            sumSq += arr[i] * arr[i];
            count++;
          }
        }
        return {
          readyMsg,
          chunks: mockWC.stats.chunks,
          rms: Math.sqrt(sumSq / Math.max(1, count)),
        };
      };

      // Run both concurrently to ALSO prove blockReadHandlers device-name isolation across concurrent sessions!
      const [normal, dialogue] = await Promise.all([runMode('normal'), runMode('dialogue')]);
      assert.equal(normal.readyMsg.surroundDialogueActive, false);
      assert.equal(dialogue.readyMsg.surroundDialogueActive, true);

      assert.equal(normal.chunks.length, 48, 'All 48 B-frame pyramid packets fed to VideoDecoder');
      const uniquePtsMs = new Set(normal.chunks.map(c => Math.round(c.timestamp / 1000)));
      assert.equal(uniquePtsMs.size, 48, 'Every B-frame pyramid packet kept its distinct presentation timestamp');

      assert.ok(
        dialogue.rms > normal.rms * 1.4,
        `Expected dialogue mode (${dialogue.rms.toFixed(4)}) to boost discrete 5.1 Center channel over normal (${normal.rms.toFixed(4)})`,
      );
    },
  );

  test(
    'ubuplayer-worker promotes a probeOnly engine via activate without re-reading block 0 and enforces one-shot activation',
    { timeout: 20000 },
    async () => {
      const fileBuf = fs.readFileSync(path.join(tmpDir, 'dts_dual.mkv'));
      const mockWC = createMockWebCodecs();
      const readsAfterProbe = [];
      const pcmBatches = [];
      let probedMsg = null;
      let readyMsg = null;
      let subInitMsg = null;
      let duplicateError = null;
      let activated = false;

      await new Promise((resolve, reject) => {
        const engine = createWorkerEngine(msg => {
          if (msg.type === 'read') {
            if (probedMsg) readsAfterProbe.push([msg.start, msg.end]);
            const copy = new Uint8Array(fileBuf.subarray(msg.start, Math.min(fileBuf.length, msg.end)));
            setImmediate(() => engine.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
          } else if (msg.type === 'probed') {
            probedMsg = msg;
            activated = true;
            engine.onMessage({
              type: 'activate',
              duration: msg.duration,
              audioMode: 'normal',
              audioId: msg.audioTracks[0]?.id,
              startTime: 1.0,
              aheadSeconds: 10,
              canvas: {},
            });
          } else if (msg.type === 'ready') {
            readyMsg = msg;
            if (msg.subtitleTracks[0]) {
              engine.onMessage({
                type: 'selectSubtitle',
                subGen: 1,
                subtitleId: msg.subtitleTracks[0].id,
                time: 1.0,
                aheadSeconds: 10,
              });
            }
          } else if (msg.type === 'subtitleInit') {
            subInitMsg = msg;
          } else if (msg.type === 'audioPcm') {
            pcmBatches.push(msg);
            if (subInitMsg && mockWC.stats.chunks.length > 0 && !duplicateError) {
              // Second activate must be rejected (one-shot activation guard)
              engine.onMessage({ type: 'activate', canvas: {} });
            }
          } else if (msg.type === 'error') {
            if (activated && readyMsg && !duplicateError) {
              duplicateError = msg;
              void engine.cleanup().then(resolve);
            } else {
              void engine.cleanup().then(() => reject(new Error(msg.message)));
            }
          }
        }, mockWC);

        const initial = new Uint8Array(fileBuf.subarray(0, Math.min(fileBuf.length, 1024 * 1024)));
        engine.onMessage({
          type: 'init',
          probeOnly: true,
          fileSize: fileBuf.length,
          initialBytes: initial.buffer,
        });
      });

      assert.ok(probedMsg, 'probeOnly emitted probed metadata');
      assert.ok(readyMsg, 'activate emitted ready metadata');
      assert.equal(readyMsg.audioTracks.length, 2, 'preserved both audio tracks across activate');
      assert.equal(readyMsg.subtitleTracks.length, 1, 'preserved embedded ASS subtitle track across activate');
      assert.equal(readsAfterProbe.length, 0, 'zero duplicate block reads after probeOnly for <1 MiB MKV');
      assert.ok(mockWC.stats.chunks.length > 0, 'decoded video packets after mid-file activate');
      assert.ok(pcmBatches.length > 0, 'decoded Float32 PCM audio after mid-file activate');
      assert.ok(subInitMsg?.fonts?.length === 1, 'preserved cached MKV TTF font attachment across activate');
      assert.match(duplicateError?.message || '', /not prepared/i, 'rejected duplicate activate on live worker');
    },
  );

  // One tone per source channel, so every output plane can be traced back to its speaker.
  const SURROUND_TONES = {
    '5.1(side)': [300, 400, 500, 60, 700, 800], // FL FR FC LFE SL SR
    7.1: [300, 400, 500, 60, 600, 650, 700, 800], // FL FR FC LFE BL BR SL SR
  };

  function buildToneMkv(name, layout, codecArgs) {
    const tones = SURROUND_TONES[layout];
    const file = path.join(tmpDir, name);
    const sources = tones.map((f, i) => `sine=frequency=${f}:sample_rate=48000:duration=2[t${i}]`).join(';');
    const inputs = tones.map((_, i) => `[t${i}]`).join('');
    // Mono sine inputs are centre channels, so map each one to its speaker explicitly.
    const names =
      layout === '7.1' ? ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'] : ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'];
    const map = names.map((n, i) => `${i}.0-${n}`).join('|');
    execFileSync('ffmpeg', [
      ...['-y', '-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=2'],
      ...[
        '-filter_complex',
        `${sources};${inputs}join=inputs=${tones.length}:channel_layout=${layout}:map=${map}[aout]`,
      ],
      ...['-map', '0:v:0', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'],
      ...codecArgs,
      file,
    ]);
    return fs.readFileSync(file);
  }

  async function decodeAudio(fileBuf, init, after) {
    const planes = [];
    let readyMsg = null;
    let appliedMsg = null;
    await new Promise((resolve, reject) => {
      const engine = createWorkerEngine(msg => {
        if (msg.type === 'read') {
          const copy = new Uint8Array(fileBuf.subarray(msg.start, Math.min(fileBuf.length, msg.end)));
          setImmediate(() => engine.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
        } else if (msg.type === 'ready') {
          readyMsg = msg;
          if (after) engine.onMessage(after);
        } else if (msg.type === 'audioModeApplied') {
          appliedMsg = msg;
        } else if (msg.type === 'audioPcm') {
          if (msg.audioGen === (after?.audioGen ?? 0) && msg.samples > 0) planes.push(msg.channels);
          if (msg.eof) void engine.cleanup().then(resolve);
        } else if (msg.type === 'error') {
          void engine.cleanup().then(() => reject(new Error(msg.message)));
        }
      }, createMockWebCodecs());
      engine.onMessage({ type: 'init', fileSize: fileBuf.length, aheadSeconds: 10, canvas: {}, ...init });
    });
    const channelCount = planes[0]?.length || 0;
    const joined = Array.from({ length: channelCount }, (_, c) => {
      const total = planes.reduce((n, p) => n + p[c].length, 0);
      const out = new Float32Array(total);
      let offset = 0;
      for (const p of planes) {
        out.set(p[c], offset);
        offset += p[c].length;
      }
      return out;
    });
    return { readyMsg, appliedMsg, channels: joined };
  }

  // Goertzel power of one frequency over the steady middle of a plane.
  function tonePower(plane, freq) {
    const start = 24000;
    const end = Math.min(plane.length, 72000);
    const coeff = 2 * Math.cos((2 * Math.PI * freq) / 48000);
    let s1 = 0;
    let s2 = 0;
    for (let i = start; i < end; i++) {
      const s = plane[i] + coeff * s1 - s2;
      s2 = s1;
      s1 = s;
    }
    return (s1 * s1 + s2 * s2 - coeff * s1 * s2) / Math.max(1, end - start);
  }

  function dominantTone(plane, tones) {
    let best = null;
    let bestPower = -1;
    for (const f of tones) {
      const p = tonePower(plane, f);
      if (p > bestPower) {
        bestPower = p;
        best = f;
      }
    }
    return best;
  }

  function rms(plane) {
    let sum = 0;
    for (let i = 24000; i < Math.min(plane.length, 72000); i++) sum += plane[i] * plane[i];
    return Math.sqrt(sum / 48000);
  }

  test(
    'ubuplayer-worker keeps E-AC3, DTS and TrueHD surround channels discrete on surround devices and downmixes on stereo',
    { timeout: 60000 },
    async () => {
      const eac3 = buildToneMkv('eac3_51.mkv', '5.1(side)', ['-c:a', 'eac3', '-b:a', '640k']);
      const dts = buildToneMkv('dts_51.mkv', '5.1(side)', ['-c:a', 'dca', '-strict', '-2', '-b:a', '1509k']);
      // FFmpeg's TrueHD encoder stops at 5.1, so an 8-channel FLAC track exercises the 7.1 layout.
      const truehd = buildToneMkv('truehd_51.mkv', '5.1(side)', ['-c:a', 'truehd', '-strict', '-2']);
      const flac71 = buildToneMkv('flac_71.mkv', '7.1', ['-c:a', 'flac']);

      for (const [label, buf, layout, outputLayout] of [
        ['E-AC3 5.1 on 5.1', eac3, '5.1(side)', 0x60f],
        ['DTS 5.1 on 5.1', dts, '5.1(side)', 0x60f],
        ['TrueHD 5.1 on 5.1', truehd, '5.1(side)', 0x60f],
        ['7.1 on 7.1', flac71, '7.1', 0x63f],
      ]) {
        const tones = SURROUND_TONES[layout];
        const { readyMsg, channels } = await decodeAudio(buf, { audioMode: 'normal', outputLayout });
        assert.equal(readyMsg.outputLayout, outputLayout, `${label}: ready reports the discrete layout`);
        assert.equal(channels.length, tones.length, `${label}: one plane per speaker`);
        channels.forEach((plane, c) => {
          assert.equal(dominantTone(plane, tones), tones[c], `${label}: channel ${c} carries only its own speaker`);
        });
      }

      // 5.1 on a 7.1 device keeps its sides on the side speakers; the back pair stays silent.
      const widened = await decodeAudio(eac3, { audioMode: 'normal', outputLayout: 0x63f });
      assert.equal(widened.channels.length, 8);
      const sideTones = SURROUND_TONES['5.1(side)'];
      for (const [c, tone] of [
        [0, 300],
        [1, 400],
        [2, 500],
        [3, 60],
        [6, 700],
        [7, 800],
      ]) {
        assert.equal(dominantTone(widened.channels[c], sideTones), tone, `5.1 on 7.1: channel ${c}`);
      }
      assert.ok(rms(widened.channels[4]) < 1e-3 && rms(widened.channels[5]) < 1e-3, '5.1 on 7.1: back pair silent');

      // 7.1 on a 5.1 device folds the back pair into the sides; the fronts stay put.
      const folded = await decodeAudio(flac71, { audioMode: 'normal', outputLayout: 0x60f });
      assert.equal(folded.channels.length, 6);
      for (let c = 0; c < 4; c++)
        assert.equal(dominantTone(folded.channels[c], SURROUND_TONES['7.1']), [300, 400, 500, 60][c]);
      assert.ok(
        tonePower(folded.channels[4], 600) > 1e-4 && tonePower(folded.channels[4], 700) > 1e-4,
        'left back folds into left side',
      );

      // Stereo devices keep today's downmix.
      const stereo = await decodeAudio(eac3, { audioMode: 'normal', outputLayout: 0x3 });
      assert.equal(stereo.readyMsg.outputLayout, 0x3);
      assert.equal(stereo.channels.length, 2);
      assert.ok(tonePower(stereo.channels[0], 500) > 1e-4, 'centre is mixed into the stereo pair');

      // Dialogue lifts the discrete centre relative to the fronts, without a stereo downmix.
      const normal = await decodeAudio(eac3, { audioMode: 'normal', outputLayout: 0x60f });
      const dialogue = await decodeAudio(eac3, { audioMode: 'dialogue', outputLayout: 0x60f });
      assert.equal(dialogue.readyMsg.surroundDialogueActive, false, 'no stereo dialogue downmix on discrete output');
      assert.equal(dialogue.channels.length, 6);
      const ratio = c => rms(dialogue.channels[c]) / rms(normal.channels[c]);
      assert.ok(ratio(2) > ratio(0) * 1.3, `centre gained ${ratio(2).toFixed(2)}x vs front ${ratio(0).toFixed(2)}x`);
      assert.equal(dominantTone(dialogue.channels[2], SURROUND_TONES['5.1(side)']), 500);

      // Switching to Stereo mid-play re-decodes from the playhead as a two-channel downmix.
      const switched = await decodeAudio(
        eac3,
        { audioMode: 'normal', outputLayout: 0x60f },
        { type: 'setAudioProcessing', mode: 'normal', outputLayout: 0x3, audioGen: 1, time: 0 },
      );
      assert.equal(switched.appliedMsg?.outputLayout, 0x3);
      assert.equal(switched.channels.length, 2);
    },
  );
}
