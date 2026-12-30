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
  let UbuPlayerAudioCore;
  let fixtures;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-ubuplayer-test-'));
    const workerMod = await import(pathToFileURL(path.join(__dirname, '../../web/ubuplayer-worker.js')).href);
    createWorkerEngine = workerMod.createWorkerEngine;
    UbuPlayerAudioCore = (await import(pathToFileURL(path.join(__dirname, '../../web/ubuplayer-worklet.js')).href))
      .UbuPlayerAudioCore;
    fixtures = await import(pathToFileURL(path.join(__dirname, '../helpers/ubuplayer-fixtures.mjs')).href);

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
            void engine
              .cleanup()
              .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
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
            void engine
              .cleanup()
              .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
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
              void engine
                .cleanup()
                .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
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
              void engine
                .cleanup()
                .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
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
          void engine
            .cleanup()
            .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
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

  test('stereo-linked true-peak limiter prevents 5.1 clipping while preserving solo Center dialogue loudness', async () => {
    const boomBuf = fs.readFileSync(fixtures.buildCoherent51Mkv(tmpDir));
    const speechBuf = fs.readFileSync(fixtures.buildSoloCenterSpeechMkv(tmpDir));

    async function decodeAndRenderThroughCore(buf, mode) {
      const chunksL = [];
      const chunksR = [];
      await new Promise((resolve, reject) => {
        const eng = createWorkerEngine(msg => {
          if (msg.type === 'read') {
            const copy = new Uint8Array(buf.subarray(msg.start, Math.min(buf.length, msg.end)));
            setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
          } else if (msg.type === 'audioPcm') {
            if (msg.channels[0]?.length) {
              chunksL.push(msg.channels[0]);
              chunksR.push(msg.channels[1]);
            }
            if (msg.eof) void eng.cleanup().then(resolve);
          } else if (msg.type === 'error') {
            void eng
              .cleanup()
              .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
          }
        }, createMockWebCodecs());
        eng.onMessage({ type: 'init', fileSize: buf.length, audioMode: mode, aheadSeconds: 5, canvas: {} });
      });

      const core = new UbuPlayerAudioCore({ sampleRate: 48000 });
      core.reset(0, { seekGen: 1, audioGen: 1 });
      for (let i = 0; i < chunksL.length; i++) core.push([chunksL[i], chunksR[i]]);
      core.eof = true;
      core.playing = true;

      const outL = [];
      const outR = [];
      const qL = new Float32Array(128);
      const qR = new Float32Array(128);
      while (true) {
        const r = core.render([qL, qR]);
        if (r.rendered > 0) {
          outL.push(...qL.subarray(0, r.rendered));
          outR.push(...qR.subarray(0, r.rendered));
        }
        if (r.ended || outL.length >= 48000) break;
      }
      let maxSamplePeak = 0;
      let maxTruePeak = 0;
      for (let i = 1; i < outL.length - 2; i++) {
        for (const arr of [outL, outR]) {
          const y0 = arr[i - 1],
            y1 = arr[i],
            y2 = arr[i + 1],
            y3 = arr[i + 2];
          maxSamplePeak = Math.max(maxSamplePeak, Math.abs(y1));
          for (const tFrac of [0.0, 0.25, 0.5, 0.75]) {
            const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
            const a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
            const a2 = -0.5 * y0 + 0.5 * y2;
            const tp = Math.abs(((a0 * tFrac + a1) * tFrac + a2) * tFrac + y1);
            if (tp > maxTruePeak) maxTruePeak = tp;
          }
        }
      }
      return { maxSamplePeak, maxTruePeakDbtp: 20 * Math.log10(Math.max(1e-9, maxTruePeak)) };
    }

    for (const mode of ['normal', 'dialogue', 'night']) {
      const boom = await decodeAndRenderThroughCore(boomBuf, mode);
      assert.ok(boom.maxSamplePeak <= 1.0, `${mode} sample peak ${boom.maxSamplePeak} clipped > 1.0`);
      assert.ok(
        boom.maxTruePeakDbtp <= -0.1,
        `${mode} true peak ${boom.maxTruePeakDbtp.toFixed(2)} dBTP exceeded -0.1 dBTP`,
      );
    }

    const speechNormal = await decodeAndRenderThroughCore(speechBuf, 'normal');
    const speechDialogue = await decodeAndRenderThroughCore(speechBuf, 'dialogue');
    assert.ok(Math.abs(20 * Math.log10(speechNormal.maxSamplePeak) - -21.07) < 0.1, 'Normal Center speech attenuated!');
    assert.ok(Math.abs(20 * Math.log10(speechDialogue.maxSamplePeak) - -15.05) < 0.1, 'Dialogue Center boost lost!');
  });

  test('audio PTS gap resynchronizes within +-2ms, and Opus pre-skip and MPEG-TS start_time normalize cleanly', async () => {
    const gapBuf = fs.readFileSync(fixtures.buildPtsGapMkv(tmpDir));
    const core = new UbuPlayerAudioCore({ sampleRate: 48000 });
    core.reset(0, { seekGen: 0, audioGen: 0 });
    await new Promise((resolve, reject) => {
      const eng = createWorkerEngine(msg => {
        if (msg.type === 'read') {
          const c = new Uint8Array(gapBuf.subarray(msg.start, Math.min(gapBuf.length, msg.end)));
          setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: c.buffer }));
        } else if (msg.type === 'audioPcm') {
          if (msg.channels[0]?.length) core.push(msg.channels, msg.startSample);
          if (msg.eof) void eng.cleanup().then(resolve);
        } else if (msg.type === 'error') {
          void eng
            .cleanup()
            .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
        }
      }, createMockWebCodecs());
      eng.onMessage({ type: 'init', fileSize: gapBuf.length, audioMode: 'normal', aheadSeconds: 5, canvas: {} });
    });
    let impulseIdx = -1;
    for (let i = 0; i < core.writtenTotal; i++) {
      if (Math.abs(core.sampleRing(0, i)) > 0.05) {
        impulseIdx = i;
        break;
      }
    }
    const impulseSec = impulseIdx / 48000;
    assert.ok(
      Math.abs(impulseSec - 1.515) <= 0.002,
      `PTS-gap impulse landed at ${impulseSec.toFixed(4)}s instead of 1.5150s`,
    );

    const opusBuf = fs.readFileSync(fixtures.buildOpusPreSkipMkv(tmpDir));
    const opusCore = new UbuPlayerAudioCore({ sampleRate: 48000 });
    opusCore.reset(0, { seekGen: 0, audioGen: 0 });
    let firstStartSample = null;
    await new Promise((resolve, reject) => {
      const eng = createWorkerEngine(msg => {
        if (msg.type === 'read') {
          const c = new Uint8Array(opusBuf.subarray(msg.start, Math.min(opusBuf.length, msg.end)));
          setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: c.buffer }));
        } else if (msg.type === 'audioPcm') {
          if (msg.channels[0]?.length) {
            if (firstStartSample === null) firstStartSample = msg.startSample;
            opusCore.push(msg.channels, msg.startSample);
          }
          if (msg.eof) void eng.cleanup().then(resolve);
        } else if (msg.type === 'error') {
          void eng
            .cleanup()
            .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
        }
      }, createMockWebCodecs());
      eng.onMessage({ type: 'init', fileSize: opusBuf.length, audioMode: 'normal', aheadSeconds: 5, canvas: {} });
    });
    assert.equal(firstStartSample, 0, 'Opus negative pre-skip should trim so first emitted sample starts at 0');
    let opusImpulseIdx = -1;
    for (let i = 0; i < opusCore.writtenTotal; i++) {
      if (Math.abs(opusCore.sampleRing(0, i)) > 0.05) {
        opusImpulseIdx = i;
        break;
      }
    }
    const opusImpulseSec = opusImpulseIdx / 48000;
    assert.ok(
      Math.abs(opusImpulseSec - 1.0) <= 0.004,
      `Opus pre-skip impulse landed at ${opusImpulseSec.toFixed(4)}s instead of 1.0000s`,
    );

    const tsBuf = fs.readFileSync(fixtures.buildOffsetStartTimeTs(tmpDir, 12.345));
    const tsCore = new UbuPlayerAudioCore({ sampleRate: 48000 });
    tsCore.reset(0, { seekGen: 0, audioGen: 0 });
    let tsFirstSample = null;
    await new Promise((resolve, reject) => {
      const eng = createWorkerEngine(msg => {
        if (msg.type === 'read') {
          const c = new Uint8Array(tsBuf.subarray(msg.start, Math.min(tsBuf.length, msg.end)));
          setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: c.buffer }));
        } else if (msg.type === 'audioPcm') {
          if (msg.channels[0]?.length) {
            if (tsFirstSample === null) tsFirstSample = msg.startSample;
            tsCore.push(msg.channels, msg.startSample);
          }
          if (msg.eof) void eng.cleanup().then(resolve);
        } else if (msg.type === 'error') {
          void eng
            .cleanup()
            .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
        }
      }, createMockWebCodecs());
      eng.onMessage({ type: 'init', fileSize: tsBuf.length, audioMode: 'normal', aheadSeconds: 5, canvas: {} });
    });
    assert.ok(
      tsFirstSample !== null && tsFirstSample < 4800,
      `Expected TS start_time normalized near 0, got first sample ${tsFirstSample}`,
    );
  });

  test('closing during a suspended LibAV read drains the engine before reuse', { timeout: 10000 }, async () => {
    const requested = Promise.withResolvers();
    const engine = createWorkerEngine(msg => {
      if (msg.type === 'read') requested.resolve();
    }, createMockWebCodecs());
    engine.onMessage({ type: 'init', fileSize: 1024 * 1024, aheadSeconds: 5, canvas: {} });
    await requested.promise;
    await engine.cleanup();
  });

  test('worker caps MKV embedded fonts at 16 MiB', async () => {
    const fontBuf = fs.readFileSync(fixtures.buildOversizeFontsMkv(tmpDir, 5, 4));
    let subInitFontsBytes = 0;
    let fontsTruncated = false;
    await new Promise((resolve, reject) => {
      const eng = createWorkerEngine(msg => {
        if (msg.type === 'read') {
          const c = new Uint8Array(fontBuf.subarray(msg.start, Math.min(fontBuf.length, msg.end)));
          setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: c.buffer }));
        } else if (msg.type === 'ready') {
          eng.onMessage({ type: 'selectSubtitle', subGen: 1, subtitleId: msg.subtitleTracks[0].id, time: 0 });
        } else if (msg.type === 'subtitleInit') {
          subInitFontsBytes = (msg.fonts || []).reduce((s, f) => s + f.byteLength, 0);
          fontsTruncated = Boolean(msg.fontsTruncated);
          void eng.cleanup().then(resolve);
        } else if (msg.type === 'error') {
          void eng
            .cleanup()
            .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
        }
      }, createMockWebCodecs());
      eng.onMessage({ type: 'init', fileSize: fontBuf.length, aheadSeconds: 5, canvas: {} });
    });
    assert.ok(subInitFontsBytes <= 16 * 1024 * 1024, `Aggregate font bytes ${subInitFontsBytes} exceeded 16 MiB cap`);
    assert.equal(fontsTruncated, true, 'subtitleInit must report fontsTruncated: true when aggregate exceeds 16 MiB');
  });

  test('a sparse subtitle shares the video read window, survives a seek and yields its recovery cursor', async () => {
    const file = fs.readFileSync(fixtures.buildSparseForcedSubMkv(tmpDir));
    const cues = [];
    const errors = [];
    let track;
    let bytesRead = 0;
    let supersede = false;
    const eng = createWorkerEngine(msg => {
      if (msg.type === 'read') {
        if (supersede && msg.subGen === 1) {
          // The reader never answers this obsolete caption demand.
          supersede = false;
          eng.onMessage({ type: 'selectSubtitle', subGen: 2, subtitleId: null });
          return;
        }
        const bytes = new Uint8Array(file.subarray(msg.start, msg.end));
        bytesRead += bytes.length;
        setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: bytes.buffer }));
      } else if (msg.type === 'ready') {
        track = msg.subtitleTracks[0].id;
        eng.onMessage({ type: 'selectSubtitle', subGen: 1, subtitleId: track, time: 0 });
      } else if (msg.type === 'subtitleCues') cues.push(...msg.cues);
      else if (msg.type === 'error') errors.push(msg);
    });
    try {
      eng.onMessage({
        type: 'init',
        fileSize: file.length,
        packetInspectMode: true,
        aheadSeconds: 10,
        peerPieceBytes: 262144,
      });
      await eng._idle();
      assert.ok(bytesRead < file.length / 2, `10 s of a 60 s file requested ${bytesRead} of ${file.length} bytes`);
      assert.deepEqual(cues, [], 'the lone cue at 55 s is outside the read window');
      supersede = true;
      eng.onMessage({ type: 'seek', seekGen: 1, time: 53, aheadSeconds: 10 });
      await eng._idle();
      assert.equal(supersede, false);
      assert.deepEqual(cues, [], 'no late cues after turning captions off');
      eng.onMessage({ type: 'selectSubtitle', subGen: 3, subtitleId: track, time: 56 });
      await eng._idle();
      assert.deepEqual(errors, []);
      assert.equal(cues.length, 1);
      assert.equal(cues[0].text, 'Forced sign at 55s.');
      assert.ok(cues[0].start < 56 && cues[0].end > 56);
    } finally {
      await eng.cleanup();
    }
  });

  test('a late ASS selection recovers a long dialogue that crosses the requested picture', async () => {
    const script = path.join(tmpDir, 'long.ass');
    const movie = path.join(tmpDir, 'overlap.mkv');
    fs.writeFileSync(
      script,
      fs.readFileSync(path.join(tmpDir, 'subs.ass'), 'utf8').replace('0:00:00.20,0:00:02.50', '0:00:00.00,0:00:29.50'),
    );
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=size=160x90:rate=4:duration=32',
      '-i',
      script,
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-g',
      '4',
      '-c:s',
      'copy',
      movie,
    ]);
    const file = fs.readFileSync(movie);
    const data = [];
    const errors = [];
    let id;
    const engine = createWorkerEngine(msg => {
      if (msg.type === 'read') {
        const bytes = new Uint8Array(file.subarray(msg.start, msg.end));
        setImmediate(() => engine.onMessage({ type: 'readResult', id: msg.id, bytes: bytes.buffer }));
      } else if (msg.type === 'ready') id = msg.subtitleTracks[0].id;
      else if (msg.type === 'subtitleData') data.push(new TextDecoder().decode(msg.data));
      else if (msg.type === 'error') errors.push(msg);
    });
    try {
      engine.onMessage({ type: 'init', fileSize: file.length, packetInspectMode: true, startTime: 25 });
      await engine._idle();
      engine.onMessage({ type: 'selectSubtitle', subGen: 1, subtitleId: id, time: 25 });
      await engine._idle();
      assert.deepEqual(errors, []);
      assert.equal(data.length, 1);
      assert.match(data[0], /0:00:00\.00,0:00:29\.50,.+Hello from embedded MKV ASS!/);
    } finally {
      await engine.cleanup();
    }
  });

  test('stereo tracks on a surround worklet node get Dialogue and Night in the worker', async () => {
    const buf = fs.readFileSync(fixtures.buildOpusPreSkipMkv(tmpDir));

    async function decode(mode, outputLayout) {
      const left = [];
      await new Promise((resolve, reject) => {
        const eng = createWorkerEngine(msg => {
          if (msg.type === 'read') {
            const copy = new Uint8Array(buf.subarray(msg.start, Math.min(buf.length, msg.end)));
            setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
          } else if (msg.type === 'audioPcm') {
            if (msg.channels[0]?.length) left.push(msg.channels[0]);
            if (msg.eof) void eng.cleanup().then(resolve);
          } else if (msg.type === 'error') {
            void eng
              .cleanup()
              .then(() => reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n'))));
          }
        }, createMockWebCodecs());
        eng.onMessage({
          type: 'init',
          fileSize: buf.length,
          audioMode: mode,
          outputLayout,
          aheadSeconds: 5,
          canvas: {},
        });
      });
      let sum = 0;
      let n = 0;
      for (const chunk of left) for (const v of chunk) ((sum += v * v), n++);
      return { rms: Math.sqrt(sum / Math.max(1, n)), frames: n };
    }

    const surround51 = 0x60f;
    const plain = await decode('normal', surround51);
    const night = await decode('night', surround51);
    const dialogue = await decode('dialogue', surround51);
    assert.ok(plain.frames > 0 && night.frames > 0 && dialogue.frames > 0, 'every mode decodes');
    assert.ok(
      Math.abs(night.rms - plain.rms) / plain.rms > 0.02,
      `Night changes the stereo track (${plain.rms} vs ${night.rms})`,
    );
    assert.ok(Math.abs(dialogue.rms - plain.rms) / plain.rms > 0.02, 'Dialogue changes the stereo track');
    const stereoNight = await decode('night', 0x3);
    assert.ok(Math.abs(stereoNight.rms - plain.rms) / plain.rms < 1e-3, 'no double processing through the chain');
  });

  test(
    'a seek presents its target even when the previous animation frame is suspended',
    { timeout: 15000 },
    async t => {
      const buf = fs.readFileSync(path.join(tmpDir, 'dts_dual.mkv'));
      let frame = Promise.withResolvers();
      const suspended = Promise.withResolvers();
      const engine = createWorkerEngine(msg => {
        if (msg.type === 'read') {
          const bytes = Uint8Array.from(buf.subarray(msg.start, msg.end)).buffer;
          setImmediate(() => engine.onMessage({ type: 'readResult', id: msg.id, bytes }));
        } else if (msg.type === 'framePresented') {
          frame.resolve(msg);
        } else if (msg.type === 'error') {
          frame.reject(new Error(msg.message));
        }
      }, createMockWebCodecs());
      t.after(() => engine.cleanup());
      engine.onMessage({ type: 'init', fileSize: buf.length, canvas: {}, seekGen: 1 });
      await frame.promise;

      // Firefox stops delivering animation callbacks when this tab goes into the background.
      const { requestAnimationFrame, cancelAnimationFrame } = globalThis;
      let cancelled;
      globalThis.requestAnimationFrame = () => {
        suspended.resolve();
        return 1;
      };
      globalThis.cancelAnimationFrame = id => {
        cancelled = id;
      };
      t.after(() => {
        if (requestAnimationFrame) globalThis.requestAnimationFrame = requestAnimationFrame;
        else delete globalThis.requestAnimationFrame;
        if (cancelAnimationFrame) globalThis.cancelAnimationFrame = cancelAnimationFrame;
        else delete globalThis.cancelAnimationFrame;
      });
      engine.onMessage({ type: 'clockSync', paused: false, mediaTime: 0 });
      await suspended.promise;
      frame = Promise.withResolvers();
      engine.onMessage({ type: 'clockSync', paused: true, mediaTime: 1.625 });
      engine.onMessage({ type: 'seek', seekGen: 2, time: 1.625 });
      const timer = setTimeout(() => frame.reject(new Error('Paused seek waited for a display refresh')), 2000);
      t.after(() => clearTimeout(timer));
      const target = await frame.promise;
      assert.equal(cancelled, 1);
      assert.equal(target.seekGen, 2);
      assert.ok(Math.abs(target.mediaTime - 1.625) < 0.06, 'the preview is the target, not a pre-roll frame');
    },
  );

  test('a paused in-place source swap presents the new source first frame', { timeout: 30000 }, async t => {
    const buf = fs.readFileSync(fixtures.buildOpusPreSkipMkv(tmpDir));
    const presented = [];
    let eng;
    await new Promise((resolve, reject) => {
      eng = createWorkerEngine(msg => {
        if (msg.type === 'read') {
          const copy = new Uint8Array(buf.subarray(msg.start, Math.min(buf.length, msg.end)));
          setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
        } else if (msg.type === 'framePresented') {
          presented.push(msg.seekGen);
          if (msg.seekGen === 1 && presented.length === 1)
            setImmediate(() =>
              eng.onMessage({
                type: 'setSource',
                fileSize: buf.length,
                aheadSeconds: 5,
                seekGen: 2,
                audioGen: 2,
                subGen: 2,
              }),
            );
          if (msg.seekGen === 2) resolve();
        } else if (msg.type === 'error')
          reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n')));
      }, createMockWebCodecs());
      t.after(() => eng.cleanup());
      eng.onMessage({ type: 'init', fileSize: buf.length, aheadSeconds: 5, canvas: {}, seekGen: 1 });
    });
    assert.ok(presented.includes(2), 'the new source shows its first frame while paused');
  });

  test(
    'a source swap never waits on a read of the old source, and only the newest source opens',
    { timeout: 30000 },
    async t => {
      const buf = fs.readFileSync(fixtures.buildOpusPreSkipMkv(tmpDir));
      const presented = [];
      const opened = [];
      let eng,
        swapped = false;
      await new Promise((resolve, reject) => {
        eng = createWorkerEngine(msg => {
          if (msg.type === 'read') {
            if (!swapped) {
              // The page drops replies for a source it has left: this read is never answered.
              swapped = true;
              setImmediate(() => {
                for (const gen of [2, 3])
                  eng.onMessage({
                    type: 'setSource',
                    sourceGen: gen + 10,
                    fileSize: buf.length,
                    aheadSeconds: 5,
                    seekGen: gen,
                    audioGen: gen,
                    subGen: gen,
                  });
              });
              return;
            }
            const copy = new Uint8Array(buf.subarray(msg.start, Math.min(buf.length, msg.end)));
            setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
          } else if (msg.type === 'ready') {
            opened.push(msg.sourceGen);
          } else if (msg.type === 'framePresented') {
            presented.push([msg.sourceGen, msg.seekGen]);
            resolve();
          } else if (msg.type === 'error')
            reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n')));
        }, createMockWebCodecs());
        t.after(() => eng.cleanup());
        eng.onMessage({ type: 'init', sourceGen: 11, fileSize: buf.length, aheadSeconds: 5, canvas: {}, seekGen: 1 });
      });
      assert.deepEqual(opened, [13]);
      assert.deepEqual(presented, [[13, 3]]);
    },
  );

  test(
    'a seek during slow read-ahead runs promptly instead of waiting for the buffer to fill',
    { timeout: 60000 },
    async t => {
      const file = path.join(tmpDir, 'seekahead.mkv');
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=24:duration=120',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=120',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-b:v',
        '2500k',
        '-g',
        '48',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        file,
      ]);
      const buf = fs.readFileSync(file);
      let reads = 0;
      let readsAtSeeked = -1;
      /** @type {number[]} */
      const seekFrames = [];
      let readsAtSeekFrame = -1;
      let tailDemuxed = false;
      let eng;
      let playing = false;
      let readsAtSeek = -1;
      await new Promise((resolve, reject) => {
        eng = createWorkerEngine(msg => {
          if (msg.type === 'read') {
            reads++;
            // A stalled read from the old position never delivers a result.
            if (playing && readsAtSeek < 0) {
              readsAtSeek = reads;
              assert.equal(msg.seekGen, 1);
              queueMicrotask(() => eng.onMessage({ type: 'seek', seekGen: 2, time: 100, aheadSeconds: 600 }));
              return;
            }
            const copy = new Uint8Array(buf.subarray(msg.start, Math.min(buf.length, msg.end)));
            setImmediate(() => eng.onMessage({ type: 'readResult', id: msg.id, bytes: copy.buffer }));
          } else if (msg.type === 'seeked' && msg.seekGen === 2) readsAtSeeked = reads;
          else if (msg.type === 'framePresented' && msg.seekGen === 2) {
            if (!seekFrames.length) readsAtSeekFrame = reads;
            seekFrames.push(msg.mediaTime);
          } else if (msg.type === 'framePresented' && !playing) {
            playing = true;
            eng.onMessage({ type: 'clockSync', mediaTime: 0, paused: false, playbackRate: 1 });
          } else if (msg.type === 'error')
            reject(new Error([msg.kind, msg.message, msg.stack].filter(Boolean).join('\n')));
          // A cancelled cursor's error can resurface at the next real EOF,
          // well after the target picture. Require the new tail to demux.
          if (msg.type === 'progress' && msg.seekGen === 2 && msg.videoEof) tailDemuxed = true;
          if (readsAtSeeked >= 0 && seekFrames.length && tailDemuxed) resolve();
        }, createMockWebCodecs());
        t.after(() => eng.cleanup());
        eng.onMessage({ type: 'init', fileSize: buf.length, aheadSeconds: 600, canvas: {}, seekGen: 1 });
      });
      assert.ok(readsAtSeeked >= 0, 'the seek completed');
      assert.ok(
        readsAtSeeked - readsAtSeek <= 20,
        `seek waited behind ${readsAtSeeked - readsAtSeek} read-ahead reads`,
      );
      assert.ok(seekFrames.length > 0, 'a frame was presented for the seek');
      assert.ok(seekFrames[0] >= 98, 'the seek first presents a frame near 100 s, not ' + seekFrames[0]);
      assert.ok(
        readsAtSeekFrame - readsAtSeek <= 7,
        `${readsAtSeekFrame - readsAtSeek} reads before the seek's first frame`,
      );
      await eng.cleanup();

      await t.test('audio stays near video until the video packet queue fills', async t => {
        // Small video batches model a remux where one audio step spans several video reads.
        let videoEnd = 0;
        let firstFrame = false;
        let fillingQueue = false;
        let maxLead = 0;
        await new Promise((resolve, reject) => {
          const worker = createWorkerEngine(msg => {
            if (msg.type === 'read') {
              const part = new Uint8Array(buf.subarray(msg.start, msg.end));
              setImmediate(() => worker.onMessage({ type: 'readResult', id: msg.id, bytes: part.buffer }));
            } else if (msg.type === 'framePresented' && !firstFrame) {
              firstFrame = true;
              worker.onMessage({ type: 'clockSync', mediaTime: 0, paused: false });
            } else if (msg.type === 'videoPackets') {
              videoEnd = msg.bufferedUntil;
            } else if (msg.type === 'audioPcm' && firstFrame) {
              if (!fillingQueue) {
                // A batch can overshoot the target. Check where the next read started.
                maxLead = Math.max(maxLead, msg.startSample / msg.sampleRate - videoEnd);
                if (msg.bufferedUntil < 8) return;
                // Stop draining video and move the clock past the ~54 s that fit in 16 MiB.
                fillingQueue = true;
                worker.onMessage({ type: 'setBufferBudget', maxVideoPacketBytes: 16 * 1024 * 1024 });
                worker.onMessage({ type: 'clockSync', mediaTime: 60, paused: true });
              } else if (msg.bufferedUntil >= 65) resolve();
            } else if (msg.type === 'error') reject(new Error(msg.message));
          }, createMockWebCodecs());
          t.after(() => worker.cleanup());
          worker.onMessage({
            type: 'init',
            fileSize: buf.length,
            peerPieceBytes: 256 * 1024,
            aheadSeconds: 120,
            packetInspectMode: true,
            canvas: {},
          });
        });
        assert.ok(maxLead <= 0.51, `audio started another read ${maxLead}s ahead of the video`);
        assert.ok(videoEnd < 64, 'audio must keep advancing beyond the full video queue');
      });

      const movie = path.join(tmpDir, 'peer-tracks.mp4');
      // A long GOP forces several demux batches of preroll. The two AAC
      // streams share content, but their PCM generations differ.
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-i',
        file,
        '-map',
        '0:v',
        '-map',
        '0:a',
        '-map',
        '0:a',
        '-t',
        '40',
        '-c:v',
        'libx264',
        '-g',
        '240',
        '-preset',
        'ultrafast',
        '-b:v',
        '1500k',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        movie,
      ]);
      const bytes = fs.readFileSync(movie);

      async function checkAudioRefill(t, piece) {
        const time = 5;
        let newTrack;
        let started = false;
        let requested = false;
        let switched = false;
        let videoBatches = 0;
        let extraReads = 0;
        const { port1, port2 } = new MessageChannel();
        t.after(() => port1.close());
        await new Promise((resolve, reject) => {
          port1.onmessage = ({ data }) => {
            if (data.type !== 'pcm') return;
            const end = (data.startSample + data.channels[0].length) / 48000;
            port1.postMessage({ type: 'audioState', bufferedSeconds: Math.max(0, end - time) });
            if (data.audioGen === 1 && end >= time + (piece ? 0.5 : 3.5)) resolve();
          };
          const worker = createWorkerEngine(msg => {
            // Switch during a peer read, or with enough video cached to outlast a slow HTTP read.
            const switchNow = piece
              ? msg.type === 'read' && msg.start >= bytes.length * 0.75
              : msg.type === 'videoPackets' && msg.bufferedUntil >= time + 5;
            if (started && !requested && switchNow) {
              requested = true;
              queueMicrotask(() =>
                worker.onMessage({ type: 'selectAudio', audioGen: 1, audioId: newTrack, time, splice: true }),
              );
            } else if (requested && msg.type === 'read') extraReads++;
            if (msg.type === 'read') {
              const part = new Uint8Array(bytes.subarray(msg.start, msg.end));
              setImmediate(() => worker.onMessage({ type: 'readResult', id: msg.id, bytes: part.buffer }));
            } else if (msg.type === 'ready') newTrack = msg.audioTracks[1].id;
            else if (msg.type === 'audioSwitched') switched = true;
            else if (msg.type === 'videoPackets' && switched) videoBatches++;
            else if (msg.type === 'framePresented' && !started) {
              started = true;
              worker.onMessage({ type: 'clockSync', mediaTime: time, paused: false });
            } else if (msg.type === 'error') reject(new Error(msg.message));
          }, createMockWebCodecs());
          t.after(() => worker.cleanup());
          worker.onMessage({
            type: 'init',
            fileSize: bytes.length,
            peerPieceBytes: piece,
            packetInspectMode: true,
            canvas: {},
            aheadSeconds: 60,
            audioPort: port2,
          });
        });
        assert.equal(extraReads, 0, 'cached replacement audio must not wait for more reads');
        assert.equal(videoBatches, 0, 'refill sound at the playhead before fetching more video');
      }

      await t.test('a peer audio change decodes cached sound first', t => checkAudioRefill(t, 256 * 1024));
      await t.test('an HTTP audio change decodes cached sound first', t => checkAudioRefill(t));

      await t.test('a local track change yields between short batches while refilling sound', async t => {
        const batches = [];
        let newTrack;
        await new Promise((resolve, reject) => {
          const worker = createWorkerEngine(msg => {
            if (msg.type === 'read') {
              const part = new Uint8Array(bytes.subarray(msg.start, msg.end));
              setImmediate(() => worker.onMessage({ type: 'readResult', id: msg.id, bytes: part.buffer }));
            } else if (msg.type === 'ready') newTrack = msg.audioTracks[1].id;
            else if (msg.type === 'framePresented' && newTrack) {
              worker.onMessage({ type: 'clockSync', mediaTime: 5, paused: false });
              worker.onMessage({ type: 'selectAudio', audioGen: 1, audioId: newTrack, time: 5, splice: true });
              newTrack = null;
            } else if (msg.type === 'audioPcm' && msg.audioGen === 1) {
              batches.push(msg.samples / msg.sampleRate);
              if (msg.bufferedUntil >= 10) resolve();
            } else if (msg.type === 'error') reject(new Error(msg.message));
          }, createMockWebCodecs());
          t.after(() => worker.cleanup());
          worker.onMessage({ type: 'init', fileSize: bytes.length, canvas: {}, aheadSeconds: 60 });
        });
        assert.ok(Math.max(...batches) < 3, `AAC refill occupied a single batch for ${Math.max(...batches)}s`);
      });

      await t.test('a short HTTP range seek reuses the probe and reads the target in small blocks', async t => {
        const range = 1024 * 1024;
        const target = 100;
        const reads = [];
        let playing = false;
        let audioStarted = false;
        let seekAt, picture, audioStart;
        let audioEnd = 0;
        await new Promise((resolve, reject) => {
          const worker = createWorkerEngine(msg => {
            if (msg.type === 'read') {
              reads.push({ start: msg.start, size: msg.end - msg.start });
              if (playing && audioStarted && seekAt === undefined) {
                // Seek with a read outstanding. Freeze the clock at the requested
                // position so machine speed cannot change which picture is due.
                seekAt = reads.length;
                queueMicrotask(() => {
                  worker.onMessage({ type: 'seek', seekGen: 2, time: target, aheadSeconds: 30 });
                  worker.onMessage({ type: 'clockSync', mediaTime: target, paused: true });
                });
              }
              const part = new Uint8Array(buf.subarray(msg.start, msg.end));
              setImmediate(() => worker.onMessage({ type: 'readResult', id: msg.id, bytes: part.buffer }));
            } else if (msg.type === 'framePresented' && msg.seekGen === 1 && !playing) {
              playing = true;
              worker.onMessage({ type: 'clockSync', mediaTime: msg.mediaTime, paused: false });
            } else if (msg.type === 'framePresented' && msg.seekGen === 2) {
              picture ??= msg.mediaTime;
            } else if (msg.type === 'audioPcm' && msg.samples) {
              if (msg.seekGen === 1) audioStarted = true;
              if (msg.seekGen === 2) {
                audioStart ??= msg.startSample / msg.sampleRate;
                audioEnd = msg.bufferedUntil;
              }
            } else if (msg.type === 'error') reject(new Error(msg.message));
            if (picture !== undefined && audioEnd >= target + 0.15) resolve();
          }, createMockWebCodecs());
          t.after(() => worker.cleanup());
          worker.onMessage({
            type: 'init',
            fileSize: buf.length,
            aheadSeconds: 60,
            canvas: {},
            seekGen: 1,
            httpRangeBytes: range,
            initialBytes: new Uint8Array(buf.subarray(0, range)),
          });
        });
        assert.ok(
          reads.every(r => r.start >= range),
          'reuse the entire 1 MiB probe',
        );
        assert.ok(
          reads.every(r => r.size <= 128 * 1024),
          'no read waits for more than 128 KiB',
        );
        assert.ok(Math.abs(picture - target) < 0.06, 'the first picture belongs to the seek target');
        assert.ok(Math.abs(audioStart - target) < 0.025, 'sound starts at the seek target');
        const bytesRead = reads.slice(seekAt).reduce((sum, r) => sum + r.size, 0);
        assert.ok(bytesRead <= 2 * range, `read ${bytesRead} bytes for the picture and 150 ms of sound`);
      });

      await t.test('a peer seek reads in verified pieces and brings audio along with the first picture', async t => {
        const piece = 256 * 1024;
        const reads = [];
        let playing = false;
        let firstFrame, firstAudio, seekAt;
        let videoEnd = 100;
        let audioLead = 0;
        await new Promise((resolve, reject) => {
          const worker = createWorkerEngine(msg => {
            if (msg.type === 'read') {
              if (playing && seekAt === undefined) {
                seekAt = reads.length;
                queueMicrotask(() => worker.onMessage({ type: 'seek', seekGen: 2, time: 100, aheadSeconds: 600 }));
              }
              reads.push({ start: msg.start, size: msg.end - msg.start });
              const bytes = new Uint8Array(buf.subarray(msg.start, msg.end));
              setImmediate(() => worker.onMessage({ type: 'readResult', id: msg.id, bytes: bytes.buffer }));
            } else if (msg.type === 'videoPackets' && msg.seekGen === 2) {
              videoEnd = msg.bufferedUntil;
            } else if (msg.type === 'framePresented') {
              if (msg.seekGen === 1) playing = true;
              if (msg.seekGen === 2 && msg.mediaTime >= 99.9) firstFrame ??= reads.length;
            } else if (msg.type === 'audioPcm' && msg.seekGen === 2 && msg.samples && msg.bufferedUntil >= 100.15) {
              firstAudio ??= reads.length;
              // A fresh probe may overshoot. Once running, a read must not leave the next
              // few pictures waiting for sound from half a second further into the file.
              if (msg.startSample / msg.sampleRate >= 100.5)
                audioLead = Math.max(audioLead, msg.bufferedUntil - videoEnd);
              if (firstFrame && msg.bufferedUntil >= 103) resolve();
            } else if (msg.type === 'error') reject(new Error(msg.message));
          }, createMockWebCodecs());
          t.after(() => worker.cleanup());
          worker.onMessage({
            type: 'init',
            fileSize: buf.length,
            aheadSeconds: 600,
            canvas: {},
            seekGen: 1,
            peerPieceBytes: piece,
            packetInspectMode: true,
            initialBytes: new Uint8Array(buf.subarray(0, 4 * piece)),
          });
        });
        assert.ok(
          reads.every(r => r.start >= 4 * piece && r.size <= piece),
          'reuse probe and bound in-flight work',
        );
        assert.ok(reads[seekAt + 1].start > buf.length / 2, 'the queued seek takes precedence over old read-ahead');
        assert.ok(Math.max(firstFrame, firstAudio) - seekAt <= 8, 'picture and 150ms of sound within 2 MiB');
        assert.ok(videoEnd >= 102.8, 'the next pictures must arrive alongside the first three seconds of sound');
        assert.ok(audioLead <= 0.2, `audio advanced ${audioLead}s past the video after the seek`);
      });
    },
  );
}
