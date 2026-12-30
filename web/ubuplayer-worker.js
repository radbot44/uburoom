import LibAV from './vendor/libav/libav-uburoom.mjs';
import LibAVFactory from './vendor/libav/libav-6.11.9.0.2-uburoom.wasm.mjs';
import {
  computeTonemapUniforms,
  createDoviRpuContext,
  createOffscreenRenderer,
  inspectHevcPacket,
  parseDolbyVisionConfigRecord,
  parseDolbyVisionRpu,
  parseHevcColorMetadata,
  patchHevcSpsVuiToSdrFullRange,
  patchHvccForRawHdrDecode,
  wrapFramePreventingSdrClamp,
} from './ubuplayer-gpu.js';
import { nearestVsyncShouldPresent } from './refresh-rate.js';

export {
  computeTonemapUniforms,
  createDoviRpuContext,
  createOffscreenRenderer,
  inspectHevcPacket,
  parseDolbyVisionConfigRecord,
  parseDolbyVisionRpu,
  parseHevcColorMetadata,
  patchHevcSpsVuiToSdrFullRange,
  patchHvccForRawHdrDecode,
  wrapFramePreventingSdrClamp,
};

/* UbuPlayer Web Worker media engine:
 * - Packet-only container demuxing (MKV, MP4/MOV, WebM, MPEG-TS, AVI) via isolated AVFormatContexts
 *   for picture with captions, audio, and caption recovery sharing one block cache (zero fMP4 muxing, zero
 *   synthetic B-frame DTS, zero WASM FLAC/AAC re-encoding).
 * - Direct 48 kHz planar Float32 PCM audio decode, discrete 5.1/7.1 on surround output devices or a
 *   stereo downmix (with centre-weighted Dialogue Boost) otherwise, streamed straight to
 *   UbuPlayer's AudioWorkletNode over a dedicated MessagePort.
 * - Hardware WebCodecs VideoDecoder + audio-paced OffscreenCanvas renderer (WebGPU with WebGL2
 *   fallback) implementing libplacebo-equivalent static-peak ITU-R BT.2390 tonemapping and
 *   Dolby Vision Profile 5/7/8 support.
 */

const DEFAULT_BLOCK_SIZE = 1024 * 1024;
// Yield to audio and queued seeks between short demux batches on peers and small HTTP ranges.
const SMALL_STEP_BYTES = 64 * 1024;
// A subtitle seek also needs cues and bitmap compositions already in progress.
// Allow longer overlaps on smaller files within roughly one ordinary HTTP chunk.
const MIN_SUBTITLE_PREROLL_SECONDS = 15;
const MAX_SUBTITLE_PREROLL_SECONDS = 60;
const DEFAULT_MAX_CACHED_BLOCKS = 32;
const DEFAULT_HTTP_CHUNK_BYTES = 4 * 1024 * 1024;
const OUT_SAMPLE_RATE = 48000;
const STEREO_LAYOUT = 0x3; // AV_CH_LAYOUT_STEREO
// Discrete output layouts the player may ask for, in WAVE/Web Audio channel order.
const SURROUND_LAYOUTS = new Map([
  [0x60f, { name: '5.1(side)', channels: 6 }], // FL FR FC LFE SL SR (FFmpeg's plain '5.1' is the back layout)
  [0x63f, { name: '7.1', channels: 8 }], // FL FR FC LFE BL BR SL SR
]);
const DEFAULT_MAX_VIDEO_PACKET_BYTES = 160 * 1024 * 1024;
const MAX_DECODER_INFLIGHT = 18;
const MAX_AUDIO_AHEAD_SECONDS = 18;
// Media time one audio read step covers. Audio sits between the video in the file, so a step that
// collects N seconds of audio downloads N seconds of the whole file: a fixed 256 KiB of low-bitrate
// audio was about 30 s, roughly 28 MB of a 1080p file, before video could read again.
const AUDIO_STEP_SECONDS = 0.5;
const MIN_AUDIO_STEP_BYTES = 16 * 1024;
const MAX_AUDIO_STEP_BYTES = 256 * 1024;

const DISPOSITION_DEFAULT = 0x0001;
const DISPOSITION_COMMENT = 0x0008;
const DISPOSITION_FORCED = 0x0040;
const DISPOSITION_HEARING_IMPAIRED = 0x0080;
const DISPOSITION_VISUAL_IMPAIRED = 0x0100;

let sharedLibAVPromise;
let nextEngineSeq = 1;
const blockReadHandlers = new Map();

function getSharedLibAV() {
  if (!sharedLibAVPromise) {
    const isNode = typeof globalThis.process === 'object' && Boolean(globalThis.process?.versions?.node);
    const wasmurl = isNode
      ? undefined
      : new URL('./vendor/libav/libav-6.11.9.0.2-uburoom.wasm.wasm', import.meta.url).href;
    sharedLibAVPromise = LibAV.LibAV({ noworker: true, factory: LibAVFactory, ...(wasmurl ? { wasmurl } : {}) }).then(
      la => {
        la.onblockread = async (name, pos, len) => {
          const handler = blockReadHandlers.get(name);
          if (handler) return handler(name, pos, len);
          await la.ff_block_reader_dev_send(name, pos, new Uint8Array(0));
        };
        return la;
      },
    );
  }
  return sharedLibAVPromise;
}

/**
 * Filter graph for discrete surround output. Every speaker keeps its own channel; Dialogue lifts the
 * centre and eases the surrounds, Night softens the LFE, and both compress all channels together
 * (linked, so the image never shifts). The worklet's true-peak limiter catches what remains.
 * @param {{name: string, channels: number}} layout
 * @param {string} mode
 * @param {number} sampleRate
 */
export function discreteFilterDescription(layout, mode, sampleRate) {
  const base = `aresample=${sampleRate},aformat=channel_layouts=${layout.name}`;
  if (mode !== 'dialogue' && mode !== 'night') return base;
  const gains = Array.from({ length: layout.channels }, (_, c) => {
    if (mode === 'dialogue') return c === 2 ? 1.414214 : c >= 4 ? 0.707107 : 1;
    return c === 3 ? 0.5 : 1;
  });
  const pan = `pan=${layout.name}|` + gains.map((g, c) => `c${c}=${g === 1 ? '' : g + '*'}c${c}`).join('|');
  const compressor =
    mode === 'dialogue'
      ? 'acompressor=threshold=0.1:ratio=3:knee=4:attack=5:release=200:makeup=2:link=maximum'
      : 'acompressor=threshold=0.0398:ratio=12:knee=8:attack=3:release=250:makeup=3:link=maximum';
  return `${base},${pan},${compressor}`;
}

/**
 * Filter graph for a stereo track played on a surround worklet node. That node feeds the speakers
 * directly, past the page's stereo Dialogue/Night chain, so its compression happens here with the
 * chain's settings (-20 dB 4:1 or -28 dB 12:1). The vendored libav has no equalizer filter, so
 * Dialogue here lacks the chain's 2.5 kHz speech lift.
 * @param {string} mode
 * @param {number} sampleRate
 */
export function stereoBypassFilterDescription(mode, sampleRate) {
  const base = `aresample=${sampleRate}`;
  if (mode === 'dialogue') {
    return `${base},acompressor=threshold=0.1:ratio=4:knee=4:attack=5:release=200:makeup=1.1:link=maximum`;
  }
  if (mode === 'night') {
    return `${base},acompressor=threshold=0.0398:ratio=12:knee=8:attack=3:release=250:makeup=1.35:link=maximum`;
  }
  return base;
}

function defaultMaskForChannels(channels) {
  if (channels <= 1) return 0x4;
  if (channels === 2) return 0x3;
  if (channels === 3) return 0x7;
  if (channels === 4) return 0x33;
  if (channels === 5) return 0x37;
  if (channels === 6) return 0x3f;
  if (channels === 7) return 0x13f;
  if (channels === 8) return 0x63f;
  return (1 << Math.min(channels, 16)) - 1;
}

function hex2(n) {
  return (n & 0xff).toString(16).padStart(2, '0');
}

function reverseBits32(v) {
  let x = v >>> 0;
  x = ((x & 0x55555555) << 1) | ((x >>> 1) & 0x55555555);
  x = ((x & 0x33333333) << 2) | ((x >>> 2) & 0x33333333);
  x = ((x & 0x0f0f0f0f) << 4) | ((x >>> 4) & 0x0f0f0f0f);
  x = ((x & 0x00ff00ff) << 8) | ((x >>> 8) & 0x00ff00ff);
  return ((x << 16) | (x >>> 16)) >>> 0;
}

function inferBitDepthFromExtradata(codecName, extradata) {
  if (!extradata || !extradata.length) return 0;
  const name = String(codecName || '').toLowerCase();
  if ((name === 'hevc' || name === 'h265' || name === 'hvc1' || name === 'hev1') && extradata[0] === 1) {
    if (extradata.length >= 18) {
      const depth = 8 + (extradata[17] & 0x07);
      if (depth >= 8 && depth <= 16) return depth;
    }
    const profileIdc = extradata.length >= 2 ? extradata[1] & 0x1f : 0;
    if (profileIdc === 2) return 10;
  }
  if ((name === 'h264' || name === 'avc1') && extradata.length >= 4 && extradata[0] === 1) {
    if (extradata[1] === 110) return 10;
  }
  if ((name === 'av1' || name === 'av01') && extradata.length >= 4 && (extradata[0] & 0x80) !== 0) {
    const highBitdepth = (extradata[2] >> 6) & 1;
    const twelveBit = (extradata[2] >> 5) & 1;
    return highBitdepth ? (twelveBit ? 12 : 10) : 8;
  }
  if (name === 'vp9' && extradata.length >= 4 && extradata[0] === 1) {
    const depth = (extradata[2] >> 4) & 0x0f;
    if (depth === 8 || depth === 10 || depth === 12) return depth;
  }
  return 0;
}

export function buildWebCodecsVideoCodec(codecName, extradata, bitDepth = 8, isAnnexB = false) {
  const name = String(codecName || '').toLowerCase();
  if (name === 'h264' || name === 'avc1') {
    if (extradata && extradata.length >= 4 && extradata[0] === 1) {
      return `avc1.${hex2(extradata[1])}${hex2(extradata[2])}${hex2(extradata[3])}`;
    }
    if (extradata && extradata.length >= 7) {
      for (let i = 0; i + 6 < extradata.length; i++) {
        const sc3 = extradata[i] === 0 && extradata[i + 1] === 0 && extradata[i + 2] === 1;
        const sc4 = sc3 && i > 0 && extradata[i - 1] === 0;
        if (sc3 && !sc4 && (extradata[i + 3] & 0x1f) === 7 && i + 6 < extradata.length) {
          return `avc1.${hex2(extradata[i + 4])}${hex2(extradata[i + 5])}${hex2(extradata[i + 6])}`;
        }
        if (
          extradata[i] === 0 &&
          extradata[i + 1] === 0 &&
          extradata[i + 2] === 0 &&
          extradata[i + 3] === 1 &&
          i + 7 < extradata.length &&
          (extradata[i + 4] & 0x1f) === 7
        ) {
          return `avc1.${hex2(extradata[i + 5])}${hex2(extradata[i + 6])}${hex2(extradata[i + 7])}`;
        }
      }
    }
    return bitDepth > 8 ? 'avc1.6e0028' : 'avc1.640028';
  }
  if (name === 'hevc' || name === 'h265' || name === 'hvc1' || name === 'hev1') {
    const prefix = isAnnexB ? 'hev1' : 'hvc1';
    if (extradata && extradata.length >= 13 && extradata[0] === 1) {
      const space = ['', 'A', 'B', 'C'][(extradata[1] >> 6) & 3];
      const tier = (extradata[1] >> 5) & 1 ? 'H' : 'L';
      const profileIdc = extradata[1] & 0x1f;
      const compat = ((extradata[2] << 24) | (extradata[3] << 16) | (extradata[4] << 8) | extradata[5]) >>> 0;
      const compatRev = reverseBits32(compat).toString(16);
      const constraints = [];
      for (let i = 6; i < 12; i++) constraints.push(extradata[i]);
      while (constraints.length > 1 && constraints[constraints.length - 1] === 0) constraints.pop();
      const constraintStr = constraints.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('.');
      const levelIdc = extradata[12];
      return `${prefix}.${space}${profileIdc}.${compatRev}.${tier}${levelIdc}.${constraintStr}`;
    }
    return bitDepth >= 10 ? `${prefix}.2.4.L153.B0` : `${prefix}.1.6.L93.B0`;
  }
  if (name === 'av1' || name === 'av01') {
    if (extradata && extradata.length >= 4 && (extradata[0] & 0x80) !== 0) {
      const seqProfile = (extradata[1] >> 5) & 0x7;
      const seqLevelIdx0 = String(extradata[1] & 0x1f).padStart(2, '0');
      const seqTier0 = (extradata[2] >> 7) & 1 ? 'H' : 'M';
      const highBitdepth = (extradata[2] >> 6) & 1;
      const twelveBit = (extradata[2] >> 5) & 1;
      const depth = highBitdepth ? (twelveBit ? '12' : '10') : '08';
      return `av01.${seqProfile}.${seqLevelIdx0}${seqTier0}.${depth}`;
    }
    return bitDepth >= 10 ? 'av01.0.12M.10' : 'av01.0.08M.08';
  }
  if (name === 'vp9') {
    return bitDepth >= 10 ? 'vp09.02.41.10' : 'vp09.00.41.08';
  }
  if (name === 'vp8') {
    return 'vp8';
  }
  if (name === 'mpeg4') {
    return 'mp4v.20.9';
  }
  return '';
}

function formatAssTimestamp(seconds) {
  const clamped = Math.max(0, seconds);
  const totalCs = Math.round(clamped * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function matroskaAssToDialogue(rawText, startSec, endSec) {
  const trimmed = rawText.replace(/[\r\n]+$/g, '');
  if (!trimmed) return '';
  if (/^Dialogue:/i.test(trimmed)) return trimmed + '\r\n';
  const firstComma = trimmed.indexOf(',');
  if (firstComma < 0) return '';
  const afterReadOrder = trimmed.slice(firstComma + 1);
  const secondComma = afterReadOrder.indexOf(',');
  if (secondComma < 0) return '';
  const layer = afterReadOrder.slice(0, secondComma).trim() || '0';
  const rest = afterReadOrder.slice(secondComma + 1);
  return `Dialogue: ${layer},${formatAssTimestamp(startSec)},${formatAssTimestamp(endSec)},${rest}\r\n`;
}

function wrapPgsPacketToSup(data, ptsSeconds) {
  if (!data || data.length < 3) return null;
  if (data.length >= 13 && data[0] === 0x50 && data[1] === 0x47) return data;
  const pts90k = Math.max(0, Math.round(ptsSeconds * 90000)) >>> 0;
  const segments = [];
  let total = 0;
  let offset = 0;
  while (offset + 3 <= data.length) {
    const segLen = (data[offset + 1] << 8) | data[offset + 2];
    if (offset + 3 + segLen > data.length) break;
    const out = new Uint8Array(10 + 3 + segLen);
    out[0] = 0x50;
    out[1] = 0x47;
    out[2] = (pts90k >>> 24) & 0xff;
    out[3] = (pts90k >>> 16) & 0xff;
    out[4] = (pts90k >>> 8) & 0xff;
    out[5] = pts90k & 0xff;
    out.set(data.subarray(offset, offset + 3 + segLen), 10);
    segments.push(out);
    total += out.length;
    offset += 3 + segLen;
  }
  if (!total) return null;
  const joined = new Uint8Array(total);
  let at = 0;
  for (const s of segments) {
    joined.set(s, at);
    at += s.length;
  }
  return joined;
}

function cleanSubripText(raw) {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\{\\[^}]*\}/g, '')
    .trim();
}

function joinChunks(list) {
  if (!list.length) return new Uint8Array(0);
  if (list.length === 1) return list[0];
  const total = list.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of list) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function packetPtsSeconds(libav, pkt, tbNum, tbDen, originSec = 0) {
  if (pkt.pts !== undefined && pkt.ptshi !== -0x80000000) {
    return (libav.i64tof64(pkt.pts, pkt.ptshi || 0) * tbNum) / tbDen - originSec;
  }
  if (pkt.dts !== undefined && pkt.dtshi !== -0x80000000) {
    return (libav.i64tof64(pkt.dts, pkt.dtshi || 0) * tbNum) / tbDen - originSec;
  }
  return undefined;
}

export function createWorkerEngine(send, runtimeOptions = {}) {
  // opChain owns one open source at a time. Keep its identity until the old
  // operations have unwound, even if the page is already probing another file.
  let sourceGen = 0;
  const postMessageFn = (message, transfer) => send({ sourceGen, ...message }, transfer);
  const engineId = nextEngineSeq++;
  const vDevName = `ubu_v_${engineId}.media`;
  const aDevName = `ubu_a_${engineId}.media`;
  const sDevName = `ubu_s_${engineId}.media`;

  let libav;
  let closed = false;
  let held = false;
  let fileSize = 0;
  let blockSize = DEFAULT_BLOCK_SIZE;
  let peer = false;
  let blocksPerMiB = 1;
  let duration = 0;
  let formatOriginSec = 0;
  let nextReadId = 1;
  const pendingReads = new Map();
  // The serial demuxer can abandon a position during a pump or seek. Opening
  // the container and identifying a track still need their reads after a seek.
  let readSeekGen;
  let readSubGen;
  let interruptedDevice;
  const blockCache = new Map();
  const inflightBlocks = new Map();

  let vFmtCtx = 0;
  let aFmtCtx = 0;
  let sFmtCtx = 0;
  let vReadPkt = 0;
  let aReadPkt = 0;
  let sReadPkt = 0;

  let totalStreamCount = 0;
  let vStream = null;
  let audioStreams = [];
  let subtitleStreams = [];
  let fontAttachments = [];
  let fontsTruncated = false;
  let chapters = [];

  let activeAudioStream = null;
  let activeSubStream = null;
  const seenAssEvents = new Set();
  let audioMode = 'normal';
  let deviceLayout = STEREO_LAYOUT;
  let targetHdr = false;
  let peakDetect = true;
  let debandMode = 'auto';
  let scalingMode = 'high';
  let viewportWidth = 0;
  let viewportHeight = 0;
  let packetInspectMode = false;

  // Audio decode & resample state (direct 48 kHz Float32 PCM)
  let decCtx = 0;
  let decPkt = 0;
  let decFrame = 0;
  let filterGraph = 0;
  let bufSrc = 0;
  let bufSink = 0;
  let filterSig = '';
  let audioNextSample = null;
  let audioTrimBeforeSample = null;
  let waitingForAudioSync = false;
  let pendingAudioDiscontinuitySec = null;
  let audioPort = null;
  let workletBufferedSeconds = 0;
  let outSampleRate = OUT_SAMPLE_RATE;

  // From the start of a file the video pass also owns caption delivery. A
  // late selection or a seek needs a cursor that can recover earlier cues.
  let subScan = null;

  // Video decode & OffscreenCanvas GPU presentation state
  let offscreenCanvas = null;
  let renderer = null;
  let rendererLost = false;
  /** @type {Promise<any> | null} A renderer still being created (beginRenderer). */
  let rendererPending = null;
  let videoDecoder = null;
  let videoDecoderConfig = null;
  let doviRpuCtx = createDoviRpuContext();
  let latestRpu = null;
  const rpuByPtsUs = new Map();
  const videoPacketQueue = [];
  let videoPacketBytes = 0;
  const frameQueue = [];
  let waitingForKeyFrame = true;
  let totalVideoFrames = 0;
  let droppedVideoFrames = 0;
  let firstFramePresented = false;

  // Timeline & generation tracking
  let seekGen = 0;
  let audioGen = 0;
  let subGen = 0;
  let videoEof = false;
  // Demux EOF can precede the last submission, reordered decoder output and final draw.
  let videoDrain = 'feeding';
  let audioEof = false;
  let videoDemuxUntil = 0;
  let audioDemuxUntil = 0;
  /** Audio packet bytes per second of media, measured as it is read; sizes audio read steps. */
  let audioBytesPerSec = 0;
  let bufferedStart = 0;
  let targetUntil = 30;
  let aheadBudgetSeconds = 30;
  let maxCachedBlocks = DEFAULT_MAX_CACHED_BLOCKS;
  let maxVideoPacketBytes = DEFAULT_MAX_VIDEO_PACKET_BYTES;
  let httpChunkBytes = DEFAULT_HTTP_CHUNK_BYTES;
  let vLastChunk = -1;
  let vStepMinChunk = Infinity;
  let vStepMaxChunk = -1;
  let pendingChunkSpans = [];

  // Clock sync from AudioWorklet/UbuPlayer
  let clockAnchorMedia = 0;
  let clockAnchorWallMs = 0;
  let clockPaused = true;
  let clockRate = 1.0;

  let pumping = false;
  let pumpRequested = false;
  let probedReady = false;
  let renderTimer = null;
  let renderingFrame = false;
  let lastRafTs = 0;
  const rafDeltas = [];
  let displayFrameSec = 1 / 60;
  let opChain = Promise.resolve();
  // Source changes received but not yet started: each waits in opChain behind work on the old source.
  let pendingSwitches = 0;
  const textDecoder = new TextDecoder('utf-8', { fatal: false });

  const VideoDecoderCtor = runtimeOptions.VideoDecoder ?? globalThis.VideoDecoder;
  const EncodedVideoChunkCtor = runtimeOptions.EncodedVideoChunk ?? globalThis.EncodedVideoChunk;
  const createRendererFn = runtimeOptions.createOffscreenRenderer ?? createOffscreenRenderer;

  function nowMs() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  function currentMediaTime() {
    if (clockPaused) return clockAnchorMedia;
    const elapsedSec = Math.max(0, (nowMs() - clockAnchorWallMs) / 1000);
    return Math.max(0, clockAnchorMedia + elapsedSec * clockRate);
  }

  // Operations queued behind the one running; the read-ahead loop gives way to them (see pumpLoop).
  let waitingOps = 0;
  /** Work on the old source is abandoned: its reads fail at once and its errors are not the player's. */
  const abandoned = () => closed || rendererLost || pendingSwitches > 0;

  function loseRenderer(message) {
    // The canvas outlives a source or seek. A pending replacement cannot
    // safely inherit a failed surface, even if it hasn't opened its file yet.
    if (closed || rendererLost) return;
    rendererLost = true;
    cancelRenderTick();
    clearVideoPackets();
    clearDecodedFrames();
    rejectPendingReads(message);
    postMessageFn({ type: 'rendererLost', message });
  }

  function rejectPendingReads(message) {
    for (const pending of pendingReads.values()) pending.reject(new Error(message));
    pendingReads.clear();
  }

  function enqueue(fn) {
    waitingOps++;
    const run = () => {
      waitingOps--;
      return closed ? undefined : fn();
    };
    opChain = opChain.then(run, run);
    return opChain;
  }

  function computeAheadBudget(requestedSeconds) {
    let next = Math.max(10, Math.min(120, Number(requestedSeconds) || 30));
    if (fileSize > 0 && duration > 0) {
      const bytesPerSec = fileSize / duration;
      if (bytesPerSec > 0) {
        next = Math.max(10, Math.min(next, Math.floor(maxVideoPacketBytes / bytesPerSec)));
      }
    }
    return next;
  }

  function cacheBlock(blockIndex, bytes) {
    if (blockCache.has(blockIndex)) blockCache.delete(blockIndex);
    blockCache.set(blockIndex, bytes);
    trimBlockCache();
  }

  function trimBlockCache() {
    while (blockCache.size > maxCachedBlocks * blocksPerMiB) {
      const oldest = blockCache.keys().next().value;
      blockCache.delete(oldest);
    }
  }

  function requestBlock(blockIndex) {
    if (closed || rendererLost) return Promise.reject(new Error('Worker closed'));
    if (pendingSwitches > 0) return Promise.reject(new Error('Source changed'));
    if (readSeekGen !== undefined && readSeekGen !== seekGen) return Promise.reject(new Error('Seek changed'));
    if (readSubGen !== undefined && readSubGen !== subGen) return Promise.reject(new Error('Caption track changed'));
    if (inflightBlocks.has(blockIndex)) return inflightBlocks.get(blockIndex);
    const start = blockIndex * blockSize;
    const end = Math.min(fileSize, start + blockSize);
    if (start >= fileSize) return Promise.resolve(new Uint8Array(0));
    const id = nextReadId++;
    const req = new Promise((resolve, reject) => {
      pendingReads.set(id, {
        resolve: bytes => {
          cacheBlock(blockIndex, bytes);
          resolve(bytes);
        },
        reject,
      });
      postMessageFn({ type: 'read', id, start, end, seekGen: readSeekGen, subGen: readSubGen });
    }).finally(() => {
      inflightBlocks.delete(blockIndex);
    });
    inflightBlocks.set(blockIndex, req);
    return req;
  }

  async function readBytes(pos, len) {
    if (pos >= fileSize) return new Uint8Array(0);
    const wantEnd = Math.min(fileSize, pos + Math.max(len, 65536));
    const firstBlock = Math.floor(pos / blockSize);
    const blockOffset = pos - firstBlock * blockSize;
    let block = blockCache.get(firstBlock);
    if (block) {
      blockCache.delete(firstBlock);
      blockCache.set(firstBlock, block);
    } else {
      block = await requestBlock(firstBlock);
    }
    const availableInBlock = block.subarray(blockOffset);
    if (availableInBlock.length >= wantEnd - pos || firstBlock * blockSize + block.length >= fileSize) {
      return availableInBlock;
    }
    const secondBlock = blockCache.get(firstBlock + 1) || (await requestBlock(firstBlock + 1));
    const joined = new Uint8Array(availableInBlock.length + secondBlock.length);
    joined.set(availableInBlock, 0);
    joined.set(secondBlock, availableInBlock.length);
    return joined;
  }

  function registerDeviceReader(devName) {
    blockReadHandlers.set(devName, async (name, pos, len) => {
      try {
        const bytes = await readBytes(pos, len);
        if (devName === vDevName && bytes.length > 0 && httpChunkBytes > 0) {
          const cStart = Math.floor(pos / httpChunkBytes);
          const cEnd = Math.floor((pos + bytes.length - 1) / httpChunkBytes);
          if (cStart < vStepMinChunk) vStepMinChunk = cStart;
          if (cEnd > vStepMaxChunk) vStepMaxChunk = cEnd;
          vLastChunk = cEnd;
        }
        await libav.ff_block_reader_dev_send(name, pos, bytes);
      } catch (err) {
        if (
          (readSeekGen !== undefined && readSeekGen !== seekGen) ||
          (readSubGen !== undefined && readSubGen !== subGen)
        ) {
          // End this abandoned cursor's read only. A thrown I/O error can
          // survive a successful seek and be reported at the next real EOF.
          interruptedDevice = name;
          await libav.ff_block_reader_dev_send(name, pos, null, { errorCode: -libav.AVERROR_EOF });
        } else {
          await libav.ff_block_reader_dev_send(name, pos, null, { error: err });
        }
      }
    });
  }

  async function finishPositionRead() {
    readSeekGen = undefined;
    if (!interruptedDevice) return;
    // A block device retains the last error until its next delivery. Once the
    // interrupted operation has unwound, leave it empty for the new position.
    const name = interruptedDevice;
    interruptedDevice = undefined;
    await libav.ff_block_reader_dev_send(name, 0, new Uint8Array(0));
  }

  async function closeDemuxDevice(ctx, devName) {
    blockReadHandlers.delete(devName);
    if (ctx && libav) {
      await libav.avformat_close_input_js(ctx).catch(() => {});
    }
    if (libav && devName) {
      if (interruptedDevice === devName) interruptedDevice = undefined;
      await libav.unlink(devName).catch(() => {});
      if (libav.blockReadBuffers) delete libav.blockReadBuffers[devName];
    }
  }

  async function configureStreamDiscards(fmtCtx, activeIndices) {
    const keep = new Set(activeIndices);
    for (let i = 0; i < totalStreamCount; i++) {
      const stPtr = await libav.AVFormatContext_streams_a(fmtCtx, i);
      if (!stPtr) continue;
      await libav.AVStream_discard_s(stPtr, keep.has(i) ? libav.AVDISCARD_DEFAULT : libav.AVDISCARD_ALL);
    }
  }

  async function readMetadataDict(dictPtr) {
    if (!dictPtr) return {};
    try {
      return (await libav.ff_copyout_dict(dictPtr)) || {};
    } catch {
      return {};
    }
  }

  async function copyExtradata(codecpar) {
    const ptr = await libav.AVCodecParameters_extradata(codecpar);
    const size = await libav.AVCodecParameters_extradata_size(codecpar);
    if (!ptr || size <= 0) return new Uint8Array(0);
    return new Uint8Array(await libav.copyout_u8(ptr, size));
  }

  async function inspectCodedSideData(codecpar) {
    const out = { doviConfig: null };
    try {
      const count = await libav.AVCodecParameters_nb_coded_side_data(codecpar);
      const ptr = count > 0 ? await libav.AVCodecParameters_coded_side_data(codecpar) : 0;
      if (ptr && count > 0 && typeof libav.ff_copyout_side_data === 'function') {
        const entries = (await libav.ff_copyout_side_data(ptr, count)) || [];
        for (const entry of entries) {
          if (!entry?.data?.length) continue;
          const dv = parseDolbyVisionConfigRecord(entry.data);
          if (dv) out.doviConfig = dv;
        }
      }
    } catch {}
    return out;
  }

  /** Layout sent to the worklet: the device's discrete layout for surround tracks, else stereo. */
  function activeOutputLayout() {
    return activeAudioStream && activeAudioStream.channels > 2 && SURROUND_LAYOUTS.has(deviceLayout)
      ? deviceLayout
      : STEREO_LAYOUT;
  }

  function surroundDialogueActive() {
    return Boolean(
      activeAudioStream &&
      activeAudioStream.channels > 2 &&
      audioMode === 'dialogue' &&
      activeOutputLayout() === STEREO_LAYOUT,
    );
  }

  function readDeviceLayout(msg) {
    const layout = Number(msg?.outputLayout);
    return SURROUND_LAYOUTS.has(layout) ? layout : STEREO_LAYOUT;
  }

  async function freeAudioDecoder() {
    if (filterGraph) {
      await libav.avfilter_graph_free_js(filterGraph);
      filterGraph = bufSrc = bufSink = 0;
      filterSig = '';
    }
    if (decCtx) {
      await libav.ff_free_decoder(decCtx, decPkt, decFrame);
      decCtx = decPkt = decFrame = 0;
    }
    audioNextSample = null;
    audioTrimBeforeSample = null;
    waitingForAudioSync = false;
    pendingAudioDiscontinuitySec = null;
  }

  async function initAudioDecoder(streamInfo) {
    await freeAudioDecoder();
    activeAudioStream = streamInfo;
    // Another track has its own bitrate: measure it again.
    audioBytesPerSec = 0;
    if (!streamInfo) {
      if (aReadPkt) {
        await libav.av_packet_free_js(aReadPkt);
        aReadPkt = 0;
      }
      if (aFmtCtx) {
        await closeDemuxDevice(aFmtCtx, aDevName);
        aFmtCtx = 0;
      }
      return;
    }
    if (!aFmtCtx) {
      registerDeviceReader(aDevName);
      await libav.mkblockreaderdev(aDevName, fileSize);
      const [ctx] = await libav.ff_init_demuxer_file(aDevName);
      aFmtCtx = ctx;
      aReadPkt = await libav.av_packet_alloc();
    }
    await configureStreamDiscards(aFmtCtx, [streamInfo.index]);
    const dec = await libav.ff_init_decoder(streamInfo.codecId, {
      codecpar: streamInfo.codecpar,
      time_base: [streamInfo.tbNum, streamInfo.tbDen],
    });
    decCtx = dec[1];
    decPkt = dec[2];
    decFrame = dec[3];
  }

  async function ensureAudioFilter(f0) {
    const fRate = (await libav.AVFrame_sample_rate(f0)) || 48000;
    const fFmt = await libav.AVFrame_format(f0);
    const fCh = (await libav.AVFrame_ch_layout_nb_channels(f0)) || 2;
    const fMask = (await libav.AVFrame_channel_layoutmask(f0)) || defaultMaskForChannels(fCh);
    const srcTbNum = activeAudioStream?.tbNum > 0 ? activeAudioStream.tbNum : 1;
    const srcTbDen = activeAudioStream?.tbDen > 0 ? activeAudioStream.tbDen : fRate;
    const outLayout = fCh > 2 ? activeOutputLayout() : STEREO_LAYOUT;
    const sig = `${fRate}:${fFmt}:${fMask}:${srcTbNum}/${srcTbDen}:${audioMode}:${outSampleRate}:${outLayout}:${deviceLayout}`;
    if (filterGraph && filterSig === sig) return;
    if (filterGraph) {
      await libav.avfilter_graph_free_js(filterGraph);
      filterGraph = bufSrc = bufSink = 0;
    }
    const surround = SURROUND_LAYOUTS.get(outLayout);
    const filterDesc = surround
      ? discreteFilterDescription(surround, audioMode, outSampleRate)
      : fCh > 2
        ? audioMode === 'dialogue'
          ? `aresample=${outSampleRate}:clev=1.414214:slev=0.5:lfe_mix_level=0.5`
          : audioMode === 'night'
            ? `aresample=${outSampleRate}:clev=1.0:slev=0.707107:lfe_mix_level=0.5`
            : `aresample=${outSampleRate}:clev=0.707107:slev=0.707107`
        : SURROUND_LAYOUTS.has(deviceLayout)
          ? stereoBypassFilterDescription(audioMode, outSampleRate)
          : `aresample=${outSampleRate}`;
    const graph = await libav.ff_init_filter_graph(
      filterDesc,
      {
        sample_rate: fRate,
        sample_fmt: fFmt,
        channel_layout: fMask,
        time_base: [srcTbNum, srcTbDen],
      },
      {
        sample_rate: outSampleRate,
        sample_fmt: libav.AV_SAMPLE_FMT_FLTP,
        channel_layout: outLayout,
      },
    );
    filterGraph = graph[0];
    bufSrc = graph[1];
    bufSink = graph[2];
    filterSig = sig;
  }

  async function seekFormatContext(ctx, streamInfo, seconds) {
    if (!ctx) return;
    // Matroska Cues typically index only the video track. Seeking an audio or subtitle
    // AVFormatContext by its own stream index causes FFmpeg to binary-search/scan gigabytes
    // of the file over HTTP Range requests. Always seek via the indexed video stream when present.
    const seekStream = vStream || streamInfo;
    if (!seekStream) return;
    const clamped = Math.max(0, seconds) + formatOriginSec;
    const ts = Math.round((clamped * seekStream.tbDen) / seekStream.tbNum);
    const [tsLo, tsHi] = libav.f64toi64(ts);
    const ret = await libav.avformat_seek_file_max(ctx, seekStream.index, tsLo, tsHi);
    if (ret < 0) {
      await libav.avformat_seek_file_approx(ctx, seekStream.index, tsLo, tsHi);
    }
  }

  function isTrueHdCodec(streamInfo) {
    return streamInfo?.codec === 'truehd' || streamInfo?.codec === 'mlp';
  }

  function hasAudioSyncHeader(streamInfo, pkt) {
    if (!pkt?.data?.length) return false;
    if (isTrueHdCodec(streamInfo)) {
      const d = pkt.data;
      return (
        (pkt.flags & libav.AV_PKT_FLAG_KEY) !== 0 &&
        d.length >= 8 &&
        d[4] === 0xf8 &&
        d[5] === 0x72 &&
        d[6] === 0x6f &&
        (d[7] === 0xba || d[7] === 0xbb)
      );
    }
    return (pkt.flags & libav.AV_PKT_FLAG_KEY) !== 0;
  }

  async function seekAudioContext(streamInfo, targetSeconds) {
    if (!aFmtCtx || !streamInfo) return;
    const clamped = Math.max(0, targetSeconds);
    const preroll = clamped > 0 ? (isTrueHdCodec(streamInfo) ? 1.5 : 0.15) : 0;
    await seekFormatContext(aFmtCtx, streamInfo, Math.max(0, clamped - preroll));
    audioNextSample = null;
    audioTrimBeforeSample = clamped > 0 ? Math.round(clamped * outSampleRate) : null;
    waitingForAudioSync = clamped > 0 && isTrueHdCodec(streamInfo);
    pendingAudioDiscontinuitySec = null;
  }

  function clearDecodedFrames() {
    while (frameQueue.length) {
      const item = frameQueue.shift();
      try {
        item.frame.close();
      } catch {}
    }
  }

  function clearVideoPackets() {
    videoPacketQueue.length = 0;
    videoPacketBytes = 0;
    rpuByPtsUs.clear();
  }

  function insertDecodedFrame(frame) {
    if (closed || waitingForKeyFrame) {
      try {
        frame.close();
      } catch {}
      return;
    }
    const ptsUs = Number(frame.timestamp) || 0;
    const rpu = rpuByPtsUs.get(ptsUs) || latestRpu;
    if (rpuByPtsUs.size > 256) {
      const firstKey = rpuByPtsUs.keys().next().value;
      rpuByPtsUs.delete(firstKey);
    } else {
      rpuByPtsUs.delete(ptsUs);
    }
    const entry = { frame, ptsSec: ptsUs / 1e6, rpu };
    let idx = frameQueue.length;
    while (idx > 0 && frameQueue[idx - 1].ptsSec > entry.ptsSec) idx--;
    frameQueue.splice(idx, 0, entry);
    scheduleRenderTick(0);
  }

  async function initVideoDecoder() {
    if (typeof VideoDecoderCtor !== 'function' || !vStream) return;
    const isLengthPrefixed =
      (vStream.codecName === 'h264' || vStream.codecName === 'hevc') &&
      vStream.extradata?.length >= 7 &&
      vStream.extradata[0] === 1;
    const isAnnexB = (vStream.codecName === 'h264' || vStream.codecName === 'hevc') && !isLengthPrefixed;
    const codecString = buildWebCodecsVideoCodec(vStream.codecName, vStream.extradata, vStream.bitDepth, isAnnexB);
    if (!codecString) {
      const err = Object.assign(new Error(`Unsupported video codec: ${vStream.codecName}`), {
        kind: 'codec-unsupported',
      });
      throw err;
    }
    let description = vStream.extradata?.length && !isAnnexB ? vStream.extradata : undefined;
    const wantRawHdrDecode = Boolean(vStream.hdr || (vStream.hdrKind && vStream.hdrKind !== 'sdr'));
    const rawHdrFullRange = Boolean(vStream.fullRange || vStream.hdrKind === 'dovi-p5');
    if (wantRawHdrDecode && vStream.codecName === 'hevc' && description) {
      const patched = patchHvccForRawHdrDecode(description, { fullRange: rawHdrFullRange });
      if (patched.patched) description = patched.extradata;
    }
    const baseCfg = {
      codec: codecString,
      codedWidth: vStream.width,
      codedHeight: vStream.height,
      ...(description ? { description } : {}),
      ...(wantRawHdrDecode
        ? {
            colorSpace: {
              primaries: 'bt709',
              transfer: 'iec61966-2-1',
              matrix: 'bt709',
              fullRange: rawHdrFullRange,
            },
          }
        : {}),
    };
    let chosenCfg = null;
    if (typeof VideoDecoderCtor.isConfigSupported === 'function') {
      for (const hw of ['prefer-hardware', 'no-preference']) {
        try {
          const res = await VideoDecoderCtor.isConfigSupported({ ...baseCfg, hardwareAcceleration: hw });
          if (res?.supported) {
            chosenCfg = res.config || { ...baseCfg, hardwareAcceleration: hw };
            break;
          }
        } catch {}
      }
      if (!chosenCfg) {
        throw Object.assign(new Error(`Browser WebCodecs cannot decode ${codecString}.`), {
          kind: 'codec-unsupported',
        });
      }
    } else {
      chosenCfg = baseCfg;
    }
    videoDecoderConfig = chosenCfg;
    const decoder = new VideoDecoderCtor({
      output: frame => {
        if (decoder === videoDecoder && !abandoned()) insertDecodedFrame(frame);
        else frame.close();
      },
      error: err => {
        if (decoder === videoDecoder && !abandoned()) {
          postMessageFn({
            type: 'error',
            kind: 'codec-unsupported',
            message: err?.message || 'Hardware video decoder failed.',
          });
        }
      },
    });
    videoDecoder = decoder;
    videoDecoder.configure(videoDecoderConfig);
    waitingForKeyFrame = true;
  }

  function feedVideoDecoder() {
    if (abandoned() || videoDrain === 'seeking') return;
    if (!videoDecoder || videoDecoder.state !== 'configured' || typeof EncodedVideoChunkCtor !== 'function') return;
    while (
      videoPacketQueue.length > 0 &&
      (videoDecoder.decodeQueueSize || 0) + frameQueue.length < MAX_DECODER_INFLIGHT
    ) {
      const pkt = videoPacketQueue.shift();
      videoPacketBytes = Math.max(0, videoPacketBytes - pkt.data.byteLength);
      if (waitingForKeyFrame) {
        if (!pkt.isKey) continue;
        waitingForKeyFrame = false;
      }
      const timestampUs = Math.round(pkt.ptsSec * 1e6);
      if (pkt.rpu) rpuByPtsUs.set(timestampUs, pkt.rpu);
      try {
        const chunk = new EncodedVideoChunkCtor({
          type: pkt.isKey ? 'key' : 'delta',
          timestamp: timestampUs,
          duration: Math.max(1, Math.round(pkt.durSec * 1e6)),
          data: pkt.data,
        });
        videoDecoder.decode(chunk);
      } catch (err) {
        postMessageFn({
          type: 'error',
          kind: 'codec-unsupported',
          message: err?.message || 'Video packet decode failed.',
        });
        return;
      }
    }
    if (videoEof && !videoPacketQueue.length && videoDrain === 'feeding') {
      const decoder = videoDecoder;
      const gen = seekGen;
      const current = () => !abandoned() && videoDecoder === decoder && gen === seekGen;
      videoDrain = 'flushing';
      void decoder.flush().then(
        () => {
          if (!current()) return;
          videoDrain = 'flushed';
          finishVideoDrain();
          scheduleRenderTick(0);
        },
        err => {
          if (current()) postMessageFn({ type: 'error', seekGen: gen, message: err?.message || 'Video drain failed.' });
        },
      );
    }
    if (!videoEof && videoDemuxUntil < targetUntil && videoPacketBytes < maxVideoPacketBytes * 0.5) {
      pumpLoop();
    }
  }

  function finishVideoDrain() {
    if (videoDrain !== 'flushed' || renderingFrame || frameQueue.length || abandoned()) return;
    videoDrain = 'presented';
    if (!firstFramePresented) {
      postMessageFn({ type: 'error', seekGen, message: 'No video frame could be decoded at this position.' });
      return;
    }
    emitBufferProgress();
  }

  function effectiveBufferedEnd() {
    const end = Math.max(duration, videoDemuxUntil, activeAudioStream ? audioDemuxUntil : 0);
    const vEnd = videoEof ? end : videoDemuxUntil;
    if (!activeAudioStream) return vEnd;
    const aEnd = audioEof ? end : audioDemuxUntil;
    return Math.min(vEnd, Math.max(aEnd, currentMediaTime() + workletBufferedSeconds));
  }

  function emitBufferProgress() {
    if (abandoned()) return;
    const chunkSpans = pendingChunkSpans.length > 0 ? pendingChunkSpans : undefined;
    if (chunkSpans) pendingChunkSpans = [];
    postMessageFn({
      type: 'progress',
      seekGen,
      bufferedStart,
      bufferedEnd: Math.max(bufferedStart, effectiveBufferedEnd()),
      videoEof,
      videoDrained: videoDrain === 'presented',
      audioEof: !activeAudioStream || audioEof,
      mediaEnd: Math.max(videoDemuxUntil, activeAudioStream ? audioDemuxUntil : 0),
      ...(chunkSpans ? { chunkSpans } : {}),
    });
  }

  function recordRafTimestamp(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return;
    if (lastRafTs > 0) {
      const dt = ts - lastRafTs;
      if (dt >= 2 && dt <= 100) {
        rafDeltas.push(dt);
        if (rafDeltas.length > 32) rafDeltas.shift();
        if (rafDeltas.length >= 8) {
          const sorted = rafDeltas.slice().sort((a, b) => a - b);
          const medianMs = sorted[Math.floor(sorted.length * 0.5)];
          if (medianMs >= 2.5 && medianMs <= 50) displayFrameSec = medianMs / 1000;
        }
      }
    }
    lastRafTs = ts;
  }

  function scheduleRenderTick(delayMs = 4) {
    if (abandoned() || renderTimer !== null) return;
    // The first picture gates readiness, even in a hidden tab where Firefox suspends
    // animation frames. Use a worker timer until the target has actually been drawn.
    if (firstFramePresented && delayMs === 0 && typeof globalThis.requestAnimationFrame === 'function') {
      const id = globalThis.requestAnimationFrame(ts => {
        renderTimer = null;
        recordRafTimestamp(ts);
        void renderStep();
      });
      renderTimer = { kind: 'raf', id };
      return;
    }
    const id = setTimeout(() => {
      renderTimer = null;
      void renderStep();
    }, delayMs);
    renderTimer = { kind: 'timeout', id };
  }

  function cancelRenderTick() {
    if (!renderTimer) return;
    if (renderTimer.kind === 'raf' && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(renderTimer.id);
    } else {
      clearTimeout(renderTimer.id);
    }
    renderTimer = null;
  }

  async function renderStep() {
    if (abandoned() || renderingFrame) return;
    if (renderer?.lost) return loseRenderer('Video rendering context lost.');
    feedVideoDecoder();
    if (!frameQueue.length) {
      if (!clockPaused && (!videoEof || (videoDecoder?.decodeQueueSize || 0) > 0 || videoPacketQueue.length > 0)) {
        scheduleRenderTick(8);
      }
      return;
    }

    const mediaNow = currentMediaTime();
    // Discard GOP seek pre-roll frames prior to mediaNow before marking firstFramePresented,
    // preventing MAX_DECODER_INFLIGHT stalls and presenting the exact seek target frame while paused.
    while (frameQueue.length > 0 && !firstFramePresented) {
      const candidate = frameQueue[0];
      const durSec = Math.max(1 / 120, (Number(candidate.frame.duration) || 41666) / 1e6);
      const moreIncoming =
        frameQueue.length > 1 || !videoEof || videoPacketQueue.length > 0 || (videoDecoder?.decodeQueueSize || 0) > 0;
      // A flush may still deliver a later B-frame for a paused preview. Retain the
      // last candidate until the decoder confirms whether another picture exists.
      if (!moreIncoming && videoDrain === 'flushing' && candidate.ptsSec + durSec < mediaNow - 0.015) return;
      if (candidate.ptsSec + durSec < mediaNow - 0.015 && moreIncoming) {
        frameQueue.shift();
        try {
          candidate.frame.close();
        } catch {}
        feedVideoDecoder();
        continue;
      }
      break;
    }
    if (!frameQueue.length) {
      if (!videoEof || (videoDecoder?.decodeQueueSize || 0) > 0 || videoPacketQueue.length > 0) {
        scheduleRenderTick(4);
      }
      return;
    }
    // Present the target seek/load frame immediately even while paused so previews appear
    if (clockPaused && firstFramePresented) return;

    // Drop late frames if another frame is already due at or before mediaNow
    while (frameQueue.length > 1 && frameQueue[1].ptsSec <= mediaNow && mediaNow - frameQueue[0].ptsSec > 0.045) {
      const dropped = frameQueue.shift();
      totalVideoFrames++;
      droppedVideoFrames++;
      try {
        dropped.frame.close();
      } catch {}
    }

    const head = frameQueue[0];
    const leadSec = head.ptsSec - mediaNow;
    if (firstFramePresented && !clockPaused && !nearestVsyncShouldPresent({ leadSec, displayFrameSec, clockRate })) {
      if (typeof globalThis.requestAnimationFrame === 'function' && leadSec <= 0.1) {
        scheduleRenderTick(0);
      } else {
        const waitMs = Math.min(16, Math.max(1, Math.floor((leadSec * 1000) / Math.max(0.5, clockRate))));
        scheduleRenderTick(waitMs);
      }
      return;
    }

    frameQueue.shift();
    if (!renderer) {
      try {
        head.frame.close();
      } catch {}
      if (!closed) {
        postMessageFn({
          type: 'error',
          kind: 'codec-unsupported',
          seekGen,
          message: 'No GPU video renderer is available for UbuPlayer.',
        });
      }
      return;
    }
    renderingFrame = true;
    const drawSeekGen = seekGen;
    const drawSource = sourceGen;
    const stale = () => abandoned() || drawSeekGen !== seekGen || drawSource !== sourceGen;
    const frame = head.frame;
    const width = frame.displayWidth || frame.codedWidth || vStream?.width || 0;
    const height = frame.displayHeight || frame.codedHeight || vStream?.height || 0;
    try {
      await renderer.renderFrame(frame, vStream, head.rpu || latestRpu, targetHdr, stale);
      if (renderer?.lost) return loseRenderer('Video rendering context lost.');
      if (stale()) return;
      // The worker and window have different monotonic time origins. This
      // records submission, never a guessed compositor or display deadline.
      const submissionTime = performance.timeOrigin + performance.now();
      totalVideoFrames++;
      const firstOfSeek = !firstFramePresented;
      firstFramePresented = true;
      if (firstOfSeek) pumpLoop();
      postMessageFn({
        type: 'framePresented',
        submissionTime,
        seekGen: drawSeekGen,
        mediaTime: head.ptsSec,
        width,
        height,
        totalVideoFrames,
        droppedVideoFrames,
        bufferedStart,
        bufferedEnd: Math.max(bufferedStart, effectiveBufferedEnd()),
      });
    } catch (err) {
      if (!stale()) {
        postMessageFn({
          type: 'error',
          kind: 'render-failed',
          seekGen: drawSeekGen,
          message: err?.message || 'GPU frame rendering failed.',
        });
      }
    } finally {
      renderingFrame = false;
      try {
        frame.close();
      } catch {}
      if (!abandoned()) {
        feedVideoDecoder();
        if (!stale()) finishVideoDrain();
        if (!clockPaused || !firstFramePresented) {
          scheduleRenderTick(0);
        }
      }
    }
  }

  /**
   * Start creating the renderer for the canvas, without waiting: WebGPU setup takes tens to hundreds
   * of milliseconds, and opening the file and the decoders do not need it. startPlayback awaits it.
   * Reads the options from msg itself, since startPlayback has not applied them yet.
   * @param {any} msg
   */
  function beginRenderer(msg) {
    if (msg.canvas) offscreenCanvas = msg.canvas;
    if (renderer || rendererPending || !offscreenCanvas) return;
    rendererPending = Promise.resolve(
      createRendererFn(offscreenCanvas, {
        onLost: loseRenderer,
        preferWebGpu: msg.preferWebGpu !== false,
        targetHdr: Boolean(msg.targetHdr),
        peakDetect: typeof msg.peakDetect === 'boolean' ? msg.peakDetect : peakDetect,
        debandMode: ['on', 'off', 'auto'].includes(msg.debandMode) ? msg.debandMode : debandMode,
        scalingMode: ['high', 'standard'].includes(msg.scalingMode) ? msg.scalingMode : scalingMode,
      }),
    );
    // Its failure is reported where startPlayback awaits it.
    rendererPending.catch(() => {});
  }

  async function startPlayback(msg) {
    if (Number(msg.sampleRate) > 0) outSampleRate = Math.round(Number(msg.sampleRate));
    if (Number(msg.maxCachedBlocks) > 0) maxCachedBlocks = Math.max(8, Math.floor(Number(msg.maxCachedBlocks)));
    if (Number(msg.maxVideoPacketBytes) > 0) {
      maxVideoPacketBytes = Math.max(16 * 1024 * 1024, Math.floor(Number(msg.maxVideoPacketBytes)));
    }
    if (Number(msg.httpChunkBytes) > 0) httpChunkBytes = Math.max(65536, Math.floor(Number(msg.httpChunkBytes)));
    vLastChunk = -1;
    vStepMinChunk = Infinity;
    vStepMaxChunk = -1;
    pendingChunkSpans = [];
    audioMode = ['normal', 'dialogue', 'night'].includes(msg.audioMode) ? msg.audioMode : 'normal';
    deviceLayout = readDeviceLayout(msg);
    targetHdr = Boolean(msg.targetHdr);
    if (typeof msg.peakDetect === 'boolean') peakDetect = msg.peakDetect;
    if (msg.debandMode === 'on' || msg.debandMode === 'off' || msg.debandMode === 'auto') {
      debandMode = msg.debandMode;
    }
    if (msg.scalingMode === 'high' || msg.scalingMode === 'standard') {
      scalingMode = msg.scalingMode;
    }
    if (Number(msg.viewportWidth) > 0 && Number(msg.viewportHeight) > 0) {
      viewportWidth = Math.round(Number(msg.viewportWidth));
      viewportHeight = Math.round(Number(msg.viewportHeight));
    }
    packetInspectMode = Boolean(msg.packetInspectMode);
    if (msg.canvas) offscreenCanvas = msg.canvas;
    if (duration <= 0 && Number(msg.duration) > 0) duration = Number(msg.duration);
    if (Array.isArray(msg.serverAudioIds) && audioStreams.length > 0) {
      for (const stream of audioStreams) {
        if (msg.serverAudioIds[stream.ordinal]) stream.id = msg.serverAudioIds[stream.ordinal];
      }
    }

    vReadPkt = await libav.av_packet_alloc();
    await configureStreamDiscards(vFmtCtx, [vStream.index]);

    if (!offscreenCanvas && !renderer && typeof VideoDecoderCtor === 'function' && !packetInspectMode) {
      throw Object.assign(new Error('No OffscreenCanvas surface is available for UbuPlayer.'), {
        kind: 'codec-unsupported',
      });
    }
    // Usually already under way since init began (beginRenderer); the decoders set up meanwhile.
    beginRenderer(msg);
    await initVideoDecoder();

    const chosenAudio =
      audioStreams.find(a => a.id === msg.audioId) || audioStreams.find(a => a.default) || audioStreams[0] || null;
    if (chosenAudio) {
      await initAudioDecoder(chosenAudio);
    }

    if (rendererPending) {
      const pending = rendererPending;
      rendererPending = null;
      renderer = await pending;
      if (!renderer) {
        throw Object.assign(new Error('No WebGPU or WebGL2 renderer could be initialized for UbuPlayer.'), {
          kind: 'codec-unsupported',
        });
      }
      if (viewportWidth > 0 && viewportHeight > 0) {
        renderer.setViewportSize?.(viewportWidth, viewportHeight);
      }
    } else if (renderer) {
      renderer.resetPeakState?.();
      renderer.setTargetHdr?.(targetHdr);
      renderer.setVideoOptions?.({ peakDetect, debandMode, scalingMode });
      if (viewportWidth > 0 && viewportHeight > 0) {
        renderer.setViewportSize?.(viewportWidth, viewportHeight);
      }
    }

    if (abandoned()) return;
    if (renderer?.lost) return loseRenderer('Video rendering context lost.');
    aheadBudgetSeconds = computeAheadBudget(msg.aheadSeconds);

    const startTime = Math.max(0, Number(msg.startTime) || 0);
    clockAnchorMedia = startTime;
    clockAnchorWallMs = nowMs();
    bufferedStart = startTime;
    videoDemuxUntil = startTime;
    audioDemuxUntil = startTime;

    if (startTime > 0.25) {
      await performSeek(startTime, seekGen);
    } else if (chosenAudio) {
      // Anchor the ring at the requested video time, even when sound starts later.
      audioPort?.postMessage({ type: 'reset', seekGen, audioGen, startSample: Math.round(startTime * outSampleRate) });
    }
    targetUntil = startTime + aheadBudgetSeconds;

    postMessageFn({
      type: 'ready',
      audioGen: msg.audioGen,
      subGen: msg.subGen,
      subtitleId: msg.subtitleId,
      duration,
      rendererBackend: renderer?.backend || 'none',
      hdrOutputActive: Boolean(renderer?.hdrOutputActive),
      video: {
        codec: vStream.codecName,
        webCodecsCodec: vStream.webCodecsCodec,
        mime: vStream.videoMime,
        width: vStream.width,
        height: vStream.height,
        bitDepth: vStream.bitDepth,
        hdr: vStream.hdr,
        hdrKind: vStream.hdrKind,
        doviProfile: vStream.doviProfile,
        maxLuminance: vStream.maxLuminance,
        minLuminance: vStream.minLuminance,
        maxCll: vStream.maxCll,
        maxFall: vStream.maxFall,
      },
      surroundDialogueActive: surroundDialogueActive(),
      outputLayout: activeOutputLayout(),
      selectedAudioId: chosenAudio?.id || null,
      audioTracks: audioStreams.map(({ codecpar, ...pub }) => pub),
      subtitleTracks: subtitleStreams.map(({ codecpar, extradata, ...pub }) => pub),
      chapters,
    });

    if (msg.subtitleId && msg.subGen === subGen) {
      await selectSubtitle(msg.subtitleId, startTime, msg.subGen);
    }
    pumpLoop();
  }

  async function activate(msg) {
    if (!probedReady || !vFmtCtx || !vStream) {
      throw new Error('UbuPlayer worker is not prepared for playback activation.');
    }
    probedReady = false;
    await startPlayback(msg);
  }

  async function init(msg) {
    probedReady = false;
    beginRenderer(msg);
    libav = await getSharedLibAV();
    if (typeof libav.av_log_set_level === 'function') {
      await libav.av_log_set_level(libav.AV_LOG_FATAL ?? libav.AV_LOG_QUIET ?? 8);
    }
    fileSize = Number(msg.fileSize) || 0;
    if (Number(msg.sampleRate) > 0) outSampleRate = Math.round(Number(msg.sampleRate));
    audioMode = ['normal', 'dialogue', 'night'].includes(msg.audioMode) ? msg.audioMode : 'normal';
    deviceLayout = readDeviceLayout(msg);
    targetHdr = Boolean(msg.targetHdr);
    packetInspectMode = Boolean(msg.packetInspectMode);
    if (msg.canvas) offscreenCanvas = msg.canvas;

    // A peer verifies pieces independently. Waiting for a whole MiB before
    // returning to libav held up seeks even when their target was cached.
    blockSize =
      Number.isInteger(msg.peerPieceBytes) && msg.peerPieceBytes >= SMALL_STEP_BYTES
        ? Math.min(msg.peerPieceBytes, DEFAULT_BLOCK_SIZE)
        : DEFAULT_BLOCK_SIZE;
    peer = blockSize < DEFAULT_BLOCK_SIZE;
    // Short HTTP ranges arrive progressively. Return to libav every 128 KiB so a
    // seek and its audio preroll need not wait on a whole MiB of interleaved video.
    blocksPerMiB = !peer && msg.httpRangeBytes > 0 && msg.httpRangeBytes < DEFAULT_HTTP_CHUNK_BYTES ? 8 : 1;
    if (blocksPerMiB > 1) blockSize = DEFAULT_BLOCK_SIZE / blocksPerMiB;
    blockCache.clear();
    if (msg.initialBytes) {
      const initView = msg.initialBytes instanceof Uint8Array ? msg.initialBytes : new Uint8Array(msg.initialBytes);
      for (let start = 0; start < Math.min(fileSize, DEFAULT_BLOCK_SIZE); start += blockSize) {
        const end = Math.min(start + blockSize, fileSize);
        if (end > initView.byteLength) break;
        cacheBlock(start / blockSize, initView.subarray(start, end));
      }
    }

    registerDeviceReader(vDevName);
    await libav.mkblockreaderdev(vDevName, fileSize);
    const [ctx, streams] = await libav.ff_init_demuxer_file(vDevName);
    vFmtCtx = ctx;
    totalStreamCount = streams.length;

    formatOriginSec = 0;
    if (typeof libav.AVFormatContext_start_time === 'function') {
      const stLo = await libav.AVFormatContext_start_time(vFmtCtx);
      const stHi =
        typeof libav.AVFormatContext_start_timehi === 'function'
          ? await libav.AVFormatContext_start_timehi(vFmtCtx)
          : 0;
      if (stHi !== -0x80000000 || stLo !== 0) {
        const rawStart = libav.i64tof64(stLo, stHi);
        if (Number.isFinite(rawStart) && rawStart > 0) {
          formatOriginSec = rawStart / (libav.AV_TIME_BASE || 1e6);
        }
      }
    }

    const fmtDurLo = await libav.AVFormatContext_duration(vFmtCtx);
    const fmtDurHi = await libav.AVFormatContext_durationhi(vFmtCtx);
    const rawFmtDur = libav.i64tof64(fmtDurLo, fmtDurHi);
    duration = rawFmtDur > 0 ? rawFmtDur / libav.AV_TIME_BASE : Number(msg.duration) || 0;

    try {
      const rawChapters = await libav.ff_get_demuxer_chapters(vFmtCtx);
      if (Array.isArray(rawChapters)) {
        chapters = await Promise.all(
          rawChapters.map(async (ch, idx) => {
            const meta = ch.metadata ? await readMetadataDict(ch.metadata) : {};
            const tb = (ch.time_base_num || 1) / (ch.time_base_den || 1000);
            const start = libav.i64tof64(ch.start, ch.starthi || 0) * tb;
            const end = libav.i64tof64(ch.end, ch.endhi || 0) * tb;
            return {
              id: String(idx + 1),
              index: idx + 1,
              title: meta.title || meta.TITLE || `Chapter ${idx + 1}`,
              startTime: Math.max(0, Math.round(start * 1000) / 1000),
              endTime: Math.max(0, Math.round(end * 1000) / 1000),
            };
          }),
        );
      }
    } catch {
      chapters = [];
    }

    audioStreams = [];
    subtitleStreams = [];
    fontAttachments = [];
    fontsTruncated = false;
    let totalFontBytes = 0;
    const MAX_TOTAL_FONT_BYTES = 16 * 1024 * 1024;
    vStream = null;

    for (let i = 0; i < streams.length; i++) {
      const s = streams[i];
      const stPtr = (await libav.AVFormatContext_streams_a(vFmtCtx, i)) || 0;
      const metaPtr = stPtr ? await libav.AVStream_metadata(stPtr) : 0;
      const meta = await readMetadataDict(metaPtr);
      const disp = stPtr && libav.AVStream_disposition ? await libav.AVStream_disposition(stPtr) : 0;
      const codecName = String((await libav.avcodec_get_name(s.codec_id)) || '').toLowerCase();
      const lang = (meta.language || meta.LANGUAGE || 'und').toLowerCase();
      const title = meta.title || meta.TITLE || '';

      if (s.codec_type === libav.AVMEDIA_TYPE_VIDEO && !vStream && !(disp & 0x0400)) {
        const width = await libav.AVCodecParameters_width(s.codecpar);
        const height = await libav.AVCodecParameters_height(s.codecpar);
        const pixFmt = await libav.AVCodecParameters_format(s.codecpar);
        const pixDesc = pixFmt >= 0 ? await libav.av_pix_fmt_desc_get(pixFmt) : 0;
        const rawSampleBits =
          typeof libav.AVCodecParameters_bits_per_raw_sample === 'function'
            ? await libav.AVCodecParameters_bits_per_raw_sample(s.codecpar)
            : 0;
        const pixDepth = pixDesc ? await libav.AVPixFmtDescriptor_comp_depth(pixDesc) : 0;
        const colorTrc = await libav.AVCodecParameters_color_trc(s.codecpar);
        const colorPrimaries = await libav.AVCodecParameters_color_primaries(s.codecpar);
        const colorRange = await libav.AVCodecParameters_color_range(s.codecpar);
        const extradata = await copyExtradata(s.codecpar);
        const bitDepth = pixDepth || rawSampleBits || inferBitDepthFromExtradata(codecName, extradata) || 8;
        const sideInfo = await inspectCodedSideData(s.codecpar);
        const hevcMeta = codecName === 'hevc' ? parseHevcColorMetadata(extradata) : null;
        const doviCfg = sideInfo.doviConfig || hevcMeta?.doviConfig || null;

        let hdrKind = colorTrc === 16 ? 'hdr10' : colorTrc === 18 ? 'hlg' : 'sdr';
        let hdr = hdrKind !== 'sdr' || Boolean(hevcMeta?.masteringDisplay || hevcMeta?.contentLight);
        if (hdr && hdrKind === 'sdr') hdrKind = 'hdr10';
        let doviProfile = doviCfg?.dvProfile ?? null;
        if (doviCfg) {
          if (doviProfile === 5 || (doviCfg.blCompatId === 0 && colorTrc !== 16 && colorTrc !== 18)) {
            hdr = true;
            hdrKind = 'dovi-p5';
            doviProfile = doviProfile || 5;
          } else if (doviCfg.blCompatId === 4 || colorTrc === 18) {
            hdr = true;
            hdrKind = 'dovi-hlg';
          } else if (doviCfg.blCompatId === 2 && colorTrc !== 16) {
            hdr = false;
            hdrKind = 'sdr';
          } else {
            hdr = true;
            hdrKind = 'dovi-hdr10';
          }
        }
        doviRpuCtx = createDoviRpuContext(doviProfile || 0);

        const isAnnexB =
          (codecName === 'h264' || codecName === 'hevc') && !(extradata.length >= 7 && extradata[0] === 1);
        const webCodecsCodec = buildWebCodecsVideoCodec(codecName, extradata, bitDepth, isAnnexB);
        vStream = {
          index: s.index,
          codecId: s.codec_id,
          codecName,
          codecpar: s.codecpar,
          tbNum: s.time_base_num,
          tbDen: s.time_base_den,
          width,
          height,
          bitDepth,
          colorTrc,
          colorPrimaries,
          fullRange: colorRange === 2 || hdrKind === 'dovi-p5',
          hdr,
          hdrKind,
          doviProfile,
          isAnnexB,
          nalLengthSize: hevcMeta?.nalLengthSize || 4,
          maxLuminance: hevcMeta?.masteringDisplay?.maxLuminance,
          minLuminance: hevcMeta?.masteringDisplay?.minLuminance,
          maxCll: hevcMeta?.contentLight?.maxCll,
          maxFall: hevcMeta?.contentLight?.maxFall,
          extradata,
          webCodecsCodec,
          videoMime: webCodecsCodec ? `video/mp4; codecs="${webCodecsCodec}"` : '',
        };
        if (!duration && s.duration > 0) duration = (s.duration * s.time_base_num) / s.time_base_den;
      } else if (s.codec_type === libav.AVMEDIA_TYPE_AUDIO) {
        const channels = (await libav.AVCodecParameters_ch_layout_nb_channels(s.codecpar)) || 2;
        const sampleRate = (await libav.AVCodecParameters_sample_rate(s.codecpar)) || 48000;
        const ordinal = audioStreams.length;
        audioStreams.push({
          id: msg.serverAudioIds?.[ordinal] || `local-a-${s.index}`,
          index: s.index,
          ordinal,
          codecId: s.codec_id,
          codec: codecName === 'dca' ? 'dts' : codecName,
          codecpar: s.codecpar,
          tbNum: s.time_base_num,
          tbDen: s.time_base_den,
          channels,
          sampleRate,
          language: lang,
          title,
          default: Boolean(disp & DISPOSITION_DEFAULT) || ordinal === 0,
          forced: Boolean(disp & DISPOSITION_FORCED),
          commentary: Boolean(disp & DISPOSITION_COMMENT) || /commentary/i.test(title),
          description: Boolean(disp & DISPOSITION_VISUAL_IMPAIRED),
          available: true,
        });
      } else if (s.codec_type === libav.AVMEDIA_TYPE_SUBTITLE) {
        const isAss = codecName === 'ass' || codecName === 'ssa';
        const isPgs = codecName === 'hdmv_pgs_subtitle' || codecName === 'pgssub';
        const isText = ['subrip', 'srt', 'mov_text', 'text', 'webvtt'].includes(codecName);
        if (isAss || isPgs || isText) {
          const extradata = await copyExtradata(s.codecpar);
          const ordinal = subtitleStreams.length;
          subtitleStreams.push({
            id: `local-s-${s.index}`,
            index: s.index,
            ordinal,
            codecId: s.codec_id,
            codec: isPgs ? 'pgs' : isAss ? 'ass' : 'srt',
            delivery: isPgs ? 'pgs' : isAss ? 'ass' : 'cues',
            codecpar: s.codecpar,
            tbNum: s.time_base_num,
            tbDen: s.time_base_den,
            extradata,
            language: lang,
            title,
            default: Boolean(disp & DISPOSITION_DEFAULT),
            forced: Boolean(disp & DISPOSITION_FORCED),
            sdh: Boolean(disp & DISPOSITION_HEARING_IMPAIRED) || /\bsdh\b/i.test(title),
            commentary: Boolean(disp & DISPOSITION_COMMENT),
            available: true,
          });
        }
      } else if (s.codec_type === libav.AVMEDIA_TYPE_ATTACHMENT) {
        const filename = String(meta.filename || meta.FILENAME || '').toLowerCase();
        const mimetype = String(meta.mimetype || meta.MIMETYPE || '').toLowerCase();
        if (/\.(ttf|otf|ttc|woff2?)$/i.test(filename) || /font|truetype|opentype/.test(mimetype)) {
          const bytes = await copyExtradata(s.codecpar);
          if (bytes.length > 0) {
            if (totalFontBytes + bytes.length <= MAX_TOTAL_FONT_BYTES) {
              fontAttachments.push(bytes);
              totalFontBytes += bytes.length;
            } else {
              fontsTruncated = true;
            }
          }
        }
      }
    }

    if (!vStream) throw new Error('No playable video stream was found in this file.');
    if (!vStream.webCodecsCodec) {
      throw Object.assign(new Error(`Unsupported video codec: ${vStream.codecName}.`), {
        kind: 'codec-unsupported',
      });
    }

    if (msg.probeOnly) {
      probedReady = true;
      postMessageFn({
        type: 'probed',
        duration,
        video: {
          codec: vStream.codecName,
          webCodecsCodec: vStream.webCodecsCodec,
          mime: vStream.videoMime,
          width: vStream.width,
          height: vStream.height,
          bitDepth: vStream.bitDepth,
          hdr: vStream.hdr,
          hdrKind: vStream.hdrKind,
          doviProfile: vStream.doviProfile,
          maxLuminance: vStream.maxLuminance,
          minLuminance: vStream.minLuminance,
          maxCll: vStream.maxCll,
          maxFall: vStream.maxFall,
        },
        audioTracks: audioStreams.map(({ codecpar, ...pub }) => pub),
        subtitleTracks: subtitleStreams.map(({ codecpar, extradata, ...pub }) => pub),
        chapters,
      });
      return;
    }

    await startPlayback(msg);
  }

  async function performSeek(seconds, gen) {
    // A suspended callback from the old position must not own the new seek's render slot.
    cancelRenderTick();
    seekGen = gen;
    const audioAtSeek = audioGen;
    const subAtSeek = subGen;
    const clamped = Math.max(0, seconds);
    clockAnchorMedia = clamped;
    clockAnchorWallMs = nowMs();
    bufferedStart = clamped;
    videoDemuxUntil = clamped;
    audioDemuxUntil = clamped;
    videoEof = false;
    videoDrain = 'feeding';
    audioEof = false;
    firstFramePresented = false;
    vLastChunk = -1;
    vStepMinChunk = Infinity;
    vStepMaxChunk = -1;
    pendingChunkSpans = [];

    clearVideoPackets();
    clearDecodedFrames();
    if (videoDecoder && videoDecoder.state === 'configured') {
      try {
        videoDecoder.reset();
        videoDecoder.configure(videoDecoderConfig);
      } catch {}
    }
    waitingForKeyFrame = true;

    await seekFormatContext(vFmtCtx, vStream, clamped);
    if (abandoned() || gen !== seekGen) return;
    if (aFmtCtx && activeAudioStream) {
      if (decCtx) await libav.avcodec_flush_buffers(decCtx);
      if (filterGraph) {
        await libav.avfilter_graph_free_js(filterGraph);
        filterGraph = bufSrc = bufSink = 0;
        filterSig = '';
      }
      await seekAudioContext(activeAudioStream, clamped);
      if (abandoned() || gen !== seekGen) return;
      workletBufferedSeconds = 0;
      if (audioAtSeek === audioGen)
        audioPort?.postMessage({
          type: 'reset',
          seekGen: gen,
          audioGen: audioAtSeek,
          startSample: Math.round(clamped * outSampleRate),
        });
    }
    if (activeSubStream) {
      seenAssEvents.clear();
      await configureSubtitleCursor(clamped);
      postMessageFn({ type: 'subtitleReset', subGen: subAtSeek, seekGen: gen });
    }
  }

  async function pumpVideoStep() {
    if (closed || !vFmtCtx || videoEof) return false;
    if (videoDemuxUntil >= targetUntil || videoPacketBytes >= maxVideoPacketBytes) return false;
    const curSeekGen = seekGen;
    const curSubGen = subGen;
    vStepMinChunk = Infinity;
    vStepMaxChunk = -1;
    const limit = blockSize < DEFAULT_BLOCK_SIZE ? SMALL_STEP_BYTES : 524288;
    const [readRes, packetsByStream] = await libav.ff_read_frame_multi(vFmtCtx, vReadPkt, { limit });
    if (closed || curSeekGen !== seekGen) return false;
    const isEof = readRes === libav.AVERROR_EOF;
    if (activeSubStream && !subScan && curSubGen === subGen) {
      deliverSubtitles(packetsByStream[activeSubStream.index] || [], curSeekGen, curSubGen);
    }
    const pkts = packetsByStream[vStream.index] || [];
    const inspectedBatch = [];
    let batchMinPts = Infinity;
    let batchMaxPts = -Infinity;

    for (const p of pkts) {
      if (!p.data?.length) continue;
      let packetData = p.data;
      let packetRpu = null;
      if (vStream.codecName === 'hevc' && !vStream.isAnnexB) {
        const inspected = inspectHevcPacket(packetData, vStream.nalLengthSize, doviRpuCtx, {
          patchSpsVui: Boolean(vStream.hdr || (vStream.hdrKind && vStream.hdrKind !== 'sdr')),
          fullRange: Boolean(vStream.fullRange || vStream.hdrKind === 'dovi-p5'),
        });
        packetData = inspected.packetData;
        if (inspected.masteringDisplay) {
          vStream.maxLuminance = inspected.masteringDisplay.maxLuminance;
          vStream.minLuminance = inspected.masteringDisplay.minLuminance;
          vStream.hdr = true;
          if (vStream.hdrKind === 'sdr') vStream.hdrKind = 'hdr10';
        }
        if (inspected.contentLight) {
          vStream.maxCll = inspected.contentLight.maxCll;
          vStream.maxFall = inspected.contentLight.maxFall;
          vStream.hdr = true;
          if (vStream.hdrKind === 'sdr') vStream.hdrKind = 'hdr10';
        }
        if (inspected.rpu) {
          packetRpu = inspected.rpu;
          latestRpu = inspected.rpu;
          if (!vStream.doviProfile && inspected.rpu.profile) {
            vStream.doviProfile = inspected.rpu.profile;
            if (inspected.rpu.profile === 5) {
              vStream.hdr = true;
              vStream.hdrKind = 'dovi-p5';
            }
          }
        }
      }
      const ptsSec = packetPtsSeconds(libav, p, vStream.tbNum, vStream.tbDen, formatOriginSec) ?? videoDemuxUntil;
      const durSec = p.duration > 0 ? (p.duration * vStream.tbNum) / vStream.tbDen : 1 / 24;
      const isKey = (p.flags & libav.AV_PKT_FLAG_KEY) !== 0;
      if (ptsSec < batchMinPts) batchMinPts = ptsSec;
      if (ptsSec + durSec > batchMaxPts) batchMaxPts = ptsSec + durSec;
      if (ptsSec + durSec > videoDemuxUntil) videoDemuxUntil = ptsSec + durSec;
      const entry = { ptsSec, durSec, isKey, data: packetData, rpu: packetRpu };
      if (videoDecoder) {
        videoPacketQueue.push(entry);
        videoPacketBytes += packetData.byteLength;
      }
      if (packetInspectMode) {
        inspectedBatch.push({
          ptsSec,
          durSec,
          isKey,
          byteLength: packetData.byteLength,
          hasRpu: Boolean(packetRpu),
          doviProfile: packetRpu?.profile ?? vStream.doviProfile,
        });
      }
    }

    if (batchMaxPts > batchMinPts) {
      const minChunk = vStepMaxChunk >= vStepMinChunk ? vStepMinChunk : vLastChunk;
      const maxChunk = vStepMaxChunk >= vStepMinChunk ? vStepMaxChunk : vLastChunk;
      if (minChunk >= 0 && maxChunk >= minChunk) {
        const start = Math.max(0, batchMinPts);
        const end = duration > 0 ? Math.min(duration, batchMaxPts) : batchMaxPts;
        if (end > start) {
          const prev = pendingChunkSpans[pendingChunkSpans.length - 1];
          if (
            prev &&
            prev.minChunk === minChunk &&
            prev.maxChunk === maxChunk &&
            start <= prev.end + 0.5 &&
            end >= prev.start - 0.5
          ) {
            prev.start = Math.min(prev.start, start);
            prev.end = Math.max(prev.end, end);
          } else {
            pendingChunkSpans.push({ start, end, minChunk, maxChunk });
          }
        }
      }
    }

    if (packetInspectMode && (inspectedBatch.length || isEof)) {
      postMessageFn({
        type: 'videoPackets',
        seekGen: curSeekGen,
        packets: inspectedBatch,
        bufferedUntil: videoDemuxUntil,
        eof: isEof,
      });
    }

    if (isEof) videoEof = true;
    feedVideoDecoder();
    return !videoEof && videoDemuxUntil < targetUntil && videoPacketBytes < maxVideoPacketBytes;
  }

  function joinFloatParts(parts, totalSamples) {
    if (parts.length === 1) return parts[0];
    const out = new Float32Array(totalSamples);
    let off = 0;
    for (let i = 0; i < parts.length; i++) {
      out.set(parts[i], off);
      off += parts[i].length;
    }
    return out;
  }

  async function pumpAudioStep(moreVideo) {
    if (closed || !aFmtCtx || !activeAudioStream || !decCtx || audioEof) return false;
    const mediaNow = currentMediaTime();
    // Prime sound while video works through seek preroll. Once primed, let video catch up
    // before starting another interleaved audio read. A rolling lead plus the read itself
    // can otherwise leave a whole second of pictures waiting behind sound.
    const primeUntil = bufferedStart + AUDIO_STEP_SECONDS;
    // After the first picture, let sound continue if the video queue fills (e.g. a hidden tab).
    const holdForVideo = moreVideo || (!firstFramePresented && Boolean(vFmtCtx) && !videoEof);
    const audioWindowTarget = Math.min(
      targetUntil,
      mediaNow + MAX_AUDIO_AHEAD_SECONDS,
      holdForVideo ? Math.max(primeUntil, videoDemuxUntil) : Infinity,
    );
    if (
      audioDemuxUntil >= audioWindowTarget &&
      (holdForVideo || workletBufferedSeconds >= MAX_AUDIO_AHEAD_SECONDS * 0.75)
    ) {
      return false;
    }

    const curSeekGen = seekGen;
    const curAudioGen = audioGen;
    // The limit counts only selected audio packets. A few KiB of low bitrate
    // audio may already span a whole peer piece of interleaved video.
    // When video is only a few frames ahead, read just the catch-up interval, with a
    // 150 ms minimum to keep the worklet fed. A full queue or EOF still permits audio alone.
    const videoLead = videoDemuxUntil - audioDemuxUntil;
    const stepSecondsTarget = Math.min(
      AUDIO_STEP_SECONDS,
      peer && duration > 0 ? (blockSize * duration) / fileSize : Infinity,
      audioDemuxUntil >= primeUntil && videoLead > 0 ? Math.max(0.15, videoLead) : Infinity,
    );
    // A fresh decoder has no bitrate estimate. A full-size probe can decode
    // 30 seconds of AAC in one task and block the running picture.
    const probeBytes = firstFramePresented && !clockPaused ? MIN_AUDIO_STEP_BYTES : MAX_AUDIO_STEP_BYTES;
    const stepBytes = audioBytesPerSec
      ? Math.round(
          Math.min(
            MAX_AUDIO_STEP_BYTES,
            Math.max(peer ? 1024 : MIN_AUDIO_STEP_BYTES, audioBytesPerSec * stepSecondsTarget),
          ),
        )
      : peer
        ? 4096
        : probeBytes;
    const demuxedBefore = audioDemuxUntil;
    const trimming = audioTrimBeforeSample !== null;
    const [readRes, packetsByStream] = await libav.ff_read_frame_multi(aFmtCtx, aReadPkt, { limit: stepBytes });
    if (closed || curSeekGen !== seekGen || curAudioGen !== audioGen) return false;
    const isEof = readRes === libav.AVERROR_EOF;
    let aPkts = packetsByStream[activeAudioStream.index] || [];
    let stepPacketBytes = 0;
    for (const p of aPkts) stepPacketBytes += p.data?.length || 0;

    if (waitingForAudioSync && aPkts.length) {
      const syncIdx = aPkts.findIndex(p => hasAudioSyncHeader(activeAudioStream, p));
      if (syncIdx >= 0) {
        waitingForAudioSync = false;
        aPkts = syncIdx > 0 ? aPkts.slice(syncIdx) : aPkts;
      } else {
        aPkts = [];
      }
    }

    let emittedAudioBatch = false;
    if (aPkts.length || isEof) {
      const decodedFrames = await libav.ff_decode_multi(decCtx, decPkt, decFrame, aPkts, {
        fin: isEof,
        ignoreErrors: true,
        copyoutFrame: 'ptr',
      });
      if (decodedFrames.length) await ensureAudioFilter(decodedFrames[0]);
      if (filterGraph && (decodedFrames.length || isEof)) {
        const filtered = await libav.ff_filter_multi(bufSrc, bufSink, decFrame, decodedFrames, {
          fin: isEof,
          copyoutFrame: 'ptr',
        });

        const framesData = [];
        for (const fPtr of filtered) {
          const nbSamples = await libav.AVFrame_nb_samples(fPtr);
          if (nbSamples > 0) {
            let ptsSec;
            const ptsLo = await libav.AVFrame_pts(fPtr);
            const ptsHi = await libav.AVFrame_ptshi(fPtr);
            if (ptsHi !== -0x80000000 || ptsLo !== 0) {
              const tbNum = (await libav.AVFrame_time_base_num(fPtr)) || 1;
              const tbDen = (await libav.AVFrame_time_base_den(fPtr)) || outSampleRate;
              ptsSec = (libav.i64tof64(ptsLo, ptsHi) * tbNum) / tbDen - formatOriginSec;
            }
            const planeCount = (await libav.AVFrame_ch_layout_nb_channels(fPtr)) || 2;
            const planes = [];
            for (let c = 0; c < planeCount; c++) {
              const ptr = await libav.AVFrame_data_a(fPtr, c);
              planes.push(
                ptr ? new Float32Array(await libav.copyout_f32(ptr, nbSamples)) : new Float32Array(planes[0]),
              );
            }
            framesData.push({ planes, nbSamples, ptsSec });
          }
          await libav.av_frame_free_js(fPtr);
        }

        if (framesData.length > 0) {
          if (audioNextSample === null) {
            const f0 = framesData[0];
            if (f0.ptsSec !== undefined) {
              if (bufferedStart === 0 && f0.ptsSec < 0 && f0.ptsSec >= -0.25) {
                const f1 = framesData[1];
                if (f1 && f1.ptsSec !== undefined && Math.abs(f1.ptsSec - f0.nbSamples / outSampleRate) <= 0.0025) {
                  audioNextSample = 0;
                } else {
                  audioNextSample = Math.round(f0.ptsSec * outSampleRate);
                  if (audioTrimBeforeSample === null) audioTrimBeforeSample = 0;
                }
              } else {
                audioNextSample =
                  audioTrimBeforeSample !== null
                    ? Math.round(f0.ptsSec * outSampleRate)
                    : Math.max(0, Math.round(f0.ptsSec * outSampleRate));
              }
            } else {
              audioNextSample = Math.round(bufferedStart * outSampleRate);
            }
          }

          const chunks = [];
          let curChunk = { startSample: audioNextSample, parts: [], totalSamples: 0 };
          for (let i = 0; i < framesData.length; i++) {
            let { planes, nbSamples, ptsSec } = framesData[i];
            if (i === 0 && audioNextSample === 0 && ptsSec !== undefined && ptsSec < 0 && ptsSec >= -0.25) {
              ptsSec = 0;
            }
            if (ptsSec !== undefined) {
              const expectedSec = audioNextSample / outSampleRate;
              const diffSec = ptsSec - expectedSec;
              if (Math.abs(diffSec) > 5.0) {
                if (pendingAudioDiscontinuitySec !== null && Math.abs(ptsSec - pendingAudioDiscontinuitySec) <= 0.25) {
                  if (curChunk.totalSamples > 0) chunks.push(curChunk);
                  audioNextSample = Math.round(ptsSec * outSampleRate);
                  curChunk = { startSample: audioNextSample, parts: [], totalSamples: 0 };
                  pendingAudioDiscontinuitySec = null;
                } else {
                  pendingAudioDiscontinuitySec = ptsSec;
                }
              } else {
                pendingAudioDiscontinuitySec = null;
                if (diffSec > 0.0025) {
                  if (curChunk.totalSamples > 0) chunks.push(curChunk);
                  audioNextSample = Math.round(ptsSec * outSampleRate);
                  curChunk = { startSample: audioNextSample, parts: [], totalSamples: 0 };
                } else if (diffSec < -0.0025) {
                  const overlap = Math.min(nbSamples, Math.round(-diffSec * outSampleRate));
                  if (overlap >= nbSamples) continue;
                  planes = planes.map(plane => plane.subarray(overlap));
                  nbSamples = planes[0].length;
                }
              }
            }
            curChunk.parts.push(planes);
            curChunk.totalSamples += nbSamples;
            audioNextSample += nbSamples;
          }
          if (curChunk.totalSamples > 0) chunks.push(curChunk);

          for (let ci = 0; ci < chunks.length; ci++) {
            const chunk = chunks[ci];
            const planeCount = chunk.parts[0].length;
            let channelsOut = [];
            for (let c = 0; c < planeCount; c++) {
              channelsOut.push(
                joinFloatParts(
                  chunk.parts.map(planes => planes[c]),
                  chunk.totalSamples,
                ),
              );
            }
            let outStartSample = chunk.startSample;
            let outSamples = chunk.totalSamples;

            if (audioTrimBeforeSample !== null) {
              if (chunk.startSample < audioTrimBeforeSample) {
                const trim = Math.min(chunk.totalSamples, audioTrimBeforeSample - chunk.startSample);
                outStartSample = chunk.startSample + trim;
                outSamples = chunk.totalSamples - trim;
                if (outSamples > 0 && trim > 0) {
                  channelsOut = channelsOut.map(plane => plane.slice(trim));
                }
              }
              if (chunk.startSample + chunk.totalSamples >= audioTrimBeforeSample) {
                audioTrimBeforeSample = null;
              }
            }

            if (outSamples > 0) {
              emittedAudioBatch = true;
              const chunkEof = isEof && ci === chunks.length - 1;
              audioDemuxUntil = Math.max(audioDemuxUntil, (outStartSample + outSamples) / outSampleRate);
              if (audioPort) {
                audioPort.postMessage(
                  {
                    type: 'pcm',
                    seekGen: curSeekGen,
                    audioGen: curAudioGen,
                    startSample: outStartSample,
                    channels: channelsOut,
                    eof: chunkEof,
                  },
                  channelsOut.map(plane => plane.buffer),
                );
              } else {
                postMessageFn(
                  {
                    type: 'audioPcm',
                    seekGen: curSeekGen,
                    audioGen: curAudioGen,
                    startSample: outStartSample,
                    sampleRate: outSampleRate,
                    samples: outSamples,
                    channels: channelsOut,
                    bufferedUntil: audioDemuxUntil,
                    eof: chunkEof,
                  },
                  channelsOut.map(plane => plane.buffer),
                );
              }
            }
          }
        }
      } else {
        for (const fPtr of decodedFrames) await libav.av_frame_free_js(fPtr);
      }
    }

    const stepSeconds = audioDemuxUntil - demuxedBefore;
    // Preroll packets would inflate the estimate: their bytes are counted but
    // only the suffix after the seek contributes to the buffered duration.
    if (!trimming && stepSeconds > 0.05 && stepPacketBytes > 0) {
      const rate = stepPacketBytes / stepSeconds;
      audioBytesPerSec = audioBytesPerSec ? audioBytesPerSec * 0.7 + rate * 0.3 : rate;
    }

    if (isEof) {
      audioEof = true;
      audioTrimBeforeSample = null;
      waitingForAudioSync = false;
      if (!emittedAudioBatch) {
        audioPort?.postMessage({ type: 'eof', seekGen: curSeekGen, audioGen: curAudioGen });
        if (!audioPort) {
          postMessageFn({
            type: 'audioPcm',
            seekGen: curSeekGen,
            audioGen: curAudioGen,
            startSample: audioNextSample ?? Math.round(bufferedStart * outSampleRate),
            sampleRate: outSampleRate,
            samples: 0,
            channels: [],
            bufferedUntil: audioDemuxUntil,
            eof: true,
          });
        }
      }
    }
    return !audioEof && (audioTrimBeforeSample !== null || audioDemuxUntil < audioWindowTarget);
  }

  async function configureSubtitleCursor(time) {
    // Use exactly one source of packets per track and seek, including quiet
    // periods. Cue durations can overlap and cannot indicate scan coverage.
    const inline = activeSubStream && time === 0 && videoDemuxUntil === 0 && !videoEof;
    const secondsPerChunk = duration > 0 && fileSize > 0 ? (duration * DEFAULT_HTTP_CHUNK_BYTES) / fileSize : 0;
    const preroll = Math.min(MAX_SUBTITLE_PREROLL_SECONDS, Math.max(MIN_SUBTITLE_PREROLL_SECONDS, secondsPerChunk));
    subScan =
      activeSubStream && !inline
        ? {
            start: Math.max(0, time - preroll),
            until: -Infinity,
            positioned: false,
            eof: false,
            audio: activeAudioStream,
          }
        : null;
    await configureStreamDiscards(vFmtCtx, inline ? [vStream.index, activeSubStream.index] : [vStream.index]);
    if (!subScan && sFmtCtx) {
      await libav.av_packet_free_js(sReadPkt);
      sReadPkt = 0;
      await closeDemuxDevice(sFmtCtx, sDevName);
      sFmtCtx = 0;
    }
  }

  async function selectSubtitle(id, time, gen) {
    seenAssEvents.clear();
    activeSubStream = subtitleStreams.find(s => s.id === id) || null;
    await configureSubtitleCursor(time);
    if (abandoned() || subGen !== gen) return;
    if (!activeSubStream) {
      if (id) postMessageFn({ type: 'subtitleRejected', subGen: gen, subtitleId: id });
      return;
    }
    const fonts = activeSubStream.delivery === 'ass' ? fontAttachments.map(f => f.slice()) : [];
    const header = activeSubStream.extradata?.length ? activeSubStream.extradata.slice() : undefined;
    const transfers = fonts.map(f => f.buffer);
    if (header) transfers.push(header.buffer);
    postMessageFn(
      {
        type: 'subtitleInit',
        subGen: gen,
        subtitleId: id,
        format: activeSubStream.delivery,
        header,
        fonts,
        fontsTruncated,
      },
      transfers,
    );
  }

  async function pumpSubtitleStep() {
    const scan = subScan;
    if (!scan || scan.eof || (!videoEof && scan.until >= videoDemuxUntil)) return false;
    const curSeekGen = seekGen;
    const curSubGen = subGen;
    const stale = () => abandoned() || curSeekGen !== seekGen || curSubGen !== subGen;
    readSubGen = curSubGen;
    try {
      if (!sFmtCtx) {
        registerDeviceReader(sDevName);
        await libav.mkblockreaderdev(sDevName, fileSize);
        try {
          [sFmtCtx] = await libav.ff_init_demuxer_file(sDevName);
          sReadPkt = await libav.av_packet_alloc();
        } catch (err) {
          await closeDemuxDevice(sFmtCtx, sDevName);
          sFmtCtx = 0;
          throw err;
        }
      }
      if (stale()) return false;
      if (!scan.positioned) {
        // Keep the interleaved media packets in libav's byte budget. Filtering
        // down to captions alone can turn one read into a full-file scan.
        const keep = [vStream.index, activeSubStream.index];
        if (scan.audio) keep.push(scan.audio.index);
        await configureStreamDiscards(sFmtCtx, keep);
        await seekFormatContext(sFmtCtx, activeSubStream, scan.start);
        if (stale()) return false;
        scan.positioned = true;
      }
      const limit = blockSize < DEFAULT_BLOCK_SIZE ? SMALL_STEP_BYTES : 524288;
      const [result, packets] = await libav.ff_read_frame_multi(sFmtCtx, sReadPkt, { limit });
      if (stale()) return false;
      scan.eof = result === libav.AVERROR_EOF;
      if (!scan.eof && !Object.keys(packets).length) throw new Error('Unable to read embedded caption packets.');
      for (const stream of [vStream, scan.audio]) {
        if (!stream) continue;
        for (const pkt of packets[stream.index] || []) {
          const pts = packetPtsSeconds(libav, pkt, stream.tbNum, stream.tbDen, formatOriginSec);
          if (pts !== undefined) scan.until = Math.max(scan.until, pts);
        }
      }
      deliverSubtitles(packets[activeSubStream.index] || [], curSeekGen, curSubGen);
      return !scan.eof && (videoEof || scan.until < videoDemuxUntil);
    } catch (err) {
      if (!stale()) throw err;
      return false;
    } finally {
      readSubGen = undefined;
    }
  }

  function deliverSubtitles(sPkts, curSeekGen, curSubGen) {
    if (sPkts.length) {
      if (activeSubStream.delivery === 'cues') {
        const cues = [];
        for (const sp of sPkts) {
          const start = packetPtsSeconds(libav, sp, activeSubStream.tbNum, activeSubStream.tbDen, formatOriginSec);
          if (start === undefined || !sp.data?.length) continue;
          const dur = sp.duration > 0 ? (sp.duration * activeSubStream.tbNum) / activeSubStream.tbDen : 3.5;
          let raw = sp.data;
          if (activeSubStream.codec === 'srt' && raw.length >= 2 && (raw[0] << 8) + raw[1] <= raw.length - 2) {
            const movLen = (raw[0] << 8) + raw[1];
            if (movLen > 0 && raw[2] >= 0x20) raw = raw.subarray(2, 2 + movLen);
          }
          const text = cleanSubripText(textDecoder.decode(raw));
          if (text) cues.push({ start, end: start + Math.max(0.25, dur), text });
        }
        if (cues.length) postMessageFn({ type: 'subtitleCues', seekGen: curSeekGen, subGen: curSubGen, cues });
      } else if (activeSubStream.delivery === 'ass') {
        let lines = '';
        for (const sp of sPkts) {
          const start = packetPtsSeconds(libav, sp, activeSubStream.tbNum, activeSubStream.tbDen, formatOriginSec);
          if (start === undefined || !sp.data?.length) continue;
          const dur = sp.duration > 0 ? (sp.duration * activeSubStream.tbNum) / activeSubStream.tbDen : 3.5;
          const line = matroskaAssToDialogue(textDecoder.decode(sp.data), start, start + Math.max(0.05, dur));
          if (line && !seenAssEvents.has(line)) {
            if (seenAssEvents.size >= 20000) seenAssEvents.delete(seenAssEvents.keys().next().value);
            seenAssEvents.add(line);
            lines += line;
          }
        }
        if (lines) {
          const chunk = new TextEncoder().encode(lines);
          postMessageFn({ type: 'subtitleData', seekGen: curSeekGen, subGen: curSubGen, format: 'ass', data: chunk }, [
            chunk.buffer,
          ]);
        }
      } else if (activeSubStream.delivery === 'pgs') {
        const parts = [];
        for (const sp of sPkts) {
          const start = packetPtsSeconds(libav, sp, activeSubStream.tbNum, activeSubStream.tbDen, formatOriginSec) ?? 0;
          const sup = wrapPgsPacketToSup(sp.data, start);
          if (sup?.length) parts.push(sup);
        }
        const chunk = joinChunks(parts);
        if (chunk.length) {
          postMessageFn({ type: 'subtitleData', seekGen: curSeekGen, subGen: curSubGen, format: 'pgs', data: chunk }, [
            chunk.buffer,
          ]);
        }
      }
    }
  }

  function pumpLoop() {
    if (abandoned() || held) return;
    if (pumping) {
      pumpRequested = true;
      return;
    }
    pumping = true;
    pumpRequested = false;
    void enqueue(async () => {
      readSeekGen = seekGen;
      try {
        while (!abandoned() && !held && readSeekGen === seekGen) {
          if (waitingOps > 0) {
            pumpRequested = true;
            break;
          }
          // After a seek or track change, decode sound from the buffered interval first.
          // A full-size range can take several seconds on slower links. Keep the shorter
          // refill for peers, which read smaller pieces and must yield to video sooner.
          const refillSeconds = peer ? 2 : 4;
          const refillAudio =
            firstFramePresented &&
            activeAudioStream &&
            !audioEof &&
            audioDemuxUntil < Math.min(targetUntil, videoDemuxUntil, currentMediaTime() + refillSeconds);
          // Once both media streams are primed, let a caption recovery pass
          // reach the playhead before distant prefetch evicts its blocks.
          const playhead = currentMediaTime();
          const catchUp =
            subScan &&
            !subScan.eof &&
            subScan.until < playhead &&
            (firstFramePresented || !videoDecoder) &&
            (videoEof || videoDemuxUntil >= playhead + refillSeconds) &&
            (!activeAudioStream || audioEof || audioDemuxUntil >= playhead + refillSeconds);
          const moreVideo = !catchUp && !refillAudio && (await pumpVideoStep());
          // A seek or audio switch can arrive during that read. Never decode
          // the old track with the newly requested generation.
          const moreAudio = !catchUp && !waitingOps && (await pumpAudioStep(moreVideo));
          // The separate preroll scan may need uncached bytes. Prime the
          // picture and sound before giving it a slice of the demux loop.
          const primeVideo = videoDecoder && !firstFramePresented && !videoEof;
          const moreSub = !primeVideo && !refillAudio && !waitingOps && (await pumpSubtitleStep());
          if (abandoned() || readSeekGen !== seekGen) break;
          emitBufferProgress();
          if (!moreAudio && !moreVideo && !moreSub && !catchUp) break;
          // A seek, track switch or source change is waiting: let it run, then resume reading. Without
          // this a seek waits until read-ahead fills, which on a link near the file's bitrate is never.
          if (waitingOps > 0) {
            pumpRequested = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      } catch (err) {
        if (!abandoned() && readSeekGen === seekGen) {
          postMessageFn({
            type: 'error',
            seekGen: readSeekGen,
            kind: err?.kind || 'demux-failed',
            ...(globalThis.process?.versions?.node ? { stack: err?.stack } : {}),
            message: err?.message || 'Media demuxer failed.',
          });
        }
      } finally {
        await finishPositionRead();
        pumping = false;
        if (pumpRequested && !closed && !held) {
          pumpLoop();
        }
      }
    });
  }

  async function resetMediaSource() {
    probedReady = false;
    workletBufferedSeconds = 0;
    cancelRenderTick();
    blockReadHandlers.delete(vDevName);
    blockReadHandlers.delete(aDevName);
    blockReadHandlers.delete(sDevName);
    rejectPendingReads('Source changed');
    inflightBlocks.clear();
    blockCache.clear();
    seenAssEvents.clear();
    clearVideoPackets();
    clearDecodedFrames();
    if (videoDecoder) {
      try {
        if (videoDecoder.state !== 'closed') videoDecoder.close();
      } catch {}
      videoDecoder = null;
    }
    renderer?.resetPeakState?.();
    // The new source has not shown a frame yet: while paused, its first frame must still be drawn.
    firstFramePresented = false;
    videoEof = false;
    videoDrain = 'feeding';
    audioEof = false;
    subScan = null;
    vStream = null;
    // Dolby Vision metadata carries over between frames, never between sources.
    latestRpu = null;
    doviRpuCtx = createDoviRpuContext();
    activeAudioStream = null;
    activeSubStream = null;
    audioStreams = [];
    subtitleStreams = [];
    chapters = [];
    audioNextSample = null;
    audioTrimBeforeSample = null;
    waitingForAudioSync = false;
    pendingAudioDiscontinuitySec = null;
    if (!libav) return;
    try {
      await freeAudioDecoder();
      if (vReadPkt) (await libav.av_packet_free_js(vReadPkt), (vReadPkt = 0));
      if (aReadPkt) (await libav.av_packet_free_js(aReadPkt), (aReadPkt = 0));
      if (sReadPkt) (await libav.av_packet_free_js(sReadPkt), (sReadPkt = 0));
      for (const [ctx, dev] of [
        [vFmtCtx, vDevName],
        [aFmtCtx, aDevName],
        [sFmtCtx, sDevName],
      ]) {
        await closeDemuxDevice(ctx, dev);
      }
      vFmtCtx = aFmtCtx = sFmtCtx = 0;
    } catch {}
  }

  let closing;
  function cleanup() {
    return (closing ??= closeEngine());
  }
  async function closeEngine() {
    closed = true;
    // Wake Asyncify before waiting for the owner of the native contexts to unwind.
    rejectPendingReads('Worker closed');
    await opChain.catch(() => {});
    await resetMediaSource();
    renderer?.destroy?.();
    renderer = null;
    // One still being created is destroyed once it exists.
    rendererPending?.then(
      r => r?.destroy?.(),
      () => {},
    );
    rendererPending = null;
    if (audioPort) {
      try {
        audioPort.onmessage = null;
        audioPort.close?.();
      } catch {}
      audioPort = null;
    }
  }

  function attachAudioPort(port) {
    if (audioPort && audioPort !== port) {
      try {
        audioPort.onmessage = null;
        audioPort.close?.();
      } catch {}
    }
    audioPort = port;
    audioPort.onmessage = ev => {
      const data = ev.data;
      if (data?.type === 'audioState') {
        if (data.seekGen !== seekGen || data.audioGen !== audioGen) return;
        workletBufferedSeconds = Number(data.bufferedSeconds) || 0;
        if (!audioEof && workletBufferedSeconds < MAX_AUDIO_AHEAD_SECONDS * 0.6) {
          pumpLoop();
        }
      }
    };
  }

  /** A source starts at the main thread's current generations: seeks or track changes made before it count. */
  function adoptGenerations(msg) {
    if (Number.isFinite(msg.seekGen)) seekGen = msg.seekGen;
    if (Number.isFinite(msg.audioGen)) audioGen = msg.audioGen;
    if (Number.isFinite(msg.subGen)) subGen = msg.subGen;
  }

  function onMessage(msg, ports) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'attachAudioPort' && (ports?.[0] || msg.port)) {
      attachAudioPort(ports?.[0] || msg.port);
      return;
    }
    if (msg.type === 'readResult') {
      if (msg.sourceGen !== undefined && msg.sourceGen !== sourceGen) return;
      const pending = pendingReads.get(msg.id);
      if (!pending) return;
      pendingReads.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error));
      else pending.resolve(new Uint8Array(msg.bytes || 0));
      return;
    }
    if (msg.type === 'close') {
      void cleanup();
      return;
    }
    if (msg.type === 'hold') {
      held = Boolean(msg.held);
      if (!held) pumpLoop();
      return;
    }
    if (msg.type === 'clockSync') {
      if (Number.isFinite(msg.mediaTime)) {
        clockAnchorMedia = Math.max(0, msg.mediaTime);
        clockAnchorWallMs = nowMs();
      }
      if (typeof msg.paused === 'boolean') clockPaused = msg.paused;
      if (Number.isFinite(msg.playbackRate) && msg.playbackRate > 0) clockRate = msg.playbackRate;
      if (!clockPaused) {
        if (clockAnchorMedia + aheadBudgetSeconds * 0.65 > targetUntil - aheadBudgetSeconds * 0.35) {
          targetUntil = Math.max(targetUntil, clockAnchorMedia + aheadBudgetSeconds);
          pumpLoop();
        }
        scheduleRenderTick(0);
      }
      return;
    }
    if (msg.type === 'setHdrTarget') {
      targetHdr = Boolean(msg.targetHdr);
      renderer?.setTargetHdr?.(targetHdr);
      return;
    }
    if (msg.type === 'setVideoOptions') {
      if (typeof msg.peakDetect === 'boolean') peakDetect = msg.peakDetect;
      if (msg.debandMode === 'on' || msg.debandMode === 'off' || msg.debandMode === 'auto') {
        debandMode = msg.debandMode;
      }
      if (msg.scalingMode === 'high' || msg.scalingMode === 'standard') {
        scalingMode = msg.scalingMode;
      }
      renderer?.setVideoOptions?.({ peakDetect, debandMode, scalingMode });
      return;
    }
    if (msg.type === 'setViewportSize') {
      viewportWidth = Math.max(0, Math.round(Number(msg.width) || 0));
      viewportHeight = Math.max(0, Math.round(Number(msg.height) || 0));
      renderer?.setViewportSize?.(viewportWidth, viewportHeight);
      return;
    }
    if (msg.type === 'init') {
      sourceGen = msg.sourceGen ?? 0;
      adoptGenerations(msg);
      if (ports?.[0] || msg.audioPort) attachAudioPort(ports?.[0] || msg.audioPort);
      void enqueue(async () => {
        try {
          await init(msg);
        } catch (err) {
          if (!abandoned()) {
            postMessageFn({
              type: 'error',
              kind: err?.kind || 'init-failed',
              ...(globalThis.process?.versions?.node ? { stack: err?.stack } : {}),
              message: err?.message || 'Could not open media container.',
            });
          }
        }
      });
      return;
    }
    if (msg.type === 'setSource') {
      adoptGenerations(msg);
      audioPort?.postMessage({ type: 'reset', seekGen, audioGen });
      // Frame counts are per source: stale counts would hide a new source that decodes no video.
      totalVideoFrames = 0;
      droppedVideoFrames = 0;
      // The page no longer answers reads for the old source, so whatever waits on one must fail now
      // or the change would wait behind it forever.
      pendingSwitches++;
      rejectPendingReads('Source changed');
      void enqueue(async () => {
        try {
          try {
            await resetMediaSource();
          } finally {
            pendingSwitches--;
          }
          // A newer change already waiting opens its own source instead.
          if (abandoned()) return;
          sourceGen = msg.sourceGen ?? sourceGen + 1;
          await init(msg);
        } catch (err) {
          if (!abandoned()) {
            postMessageFn({
              type: 'error',
              kind: err?.kind || 'init-failed',
              message: err?.message || 'Could not switch media source.',
            });
          }
        }
      });
      return;
    }
    if (msg.type === 'activate') {
      sourceGen = msg.sourceGen ?? 0;
      adoptGenerations(msg);
      if (ports?.[0] || msg.audioPort) attachAudioPort(ports?.[0] || msg.audioPort);
      void enqueue(async () => {
        try {
          await activate(msg);
        } catch (err) {
          if (!abandoned()) {
            postMessageFn({
              type: 'error',
              kind: err?.kind || 'init-failed',
              message: err?.message || 'Could not start prepared media playback.',
            });
          }
        }
      });
      return;
    }
    if (msg.type === 'pump') {
      if (Number.isFinite(msg.targetUntil) && msg.targetUntil > targetUntil) {
        targetUntil = msg.targetUntil;
        pumpLoop();
      }
      return;
    }
    if (msg.type === 'seek') {
      seekGen = msg.seekGen;
      // A render tick can run while performSeek waits for the previous read.
      // Never start a flush for the previous packets under the new generation.
      videoDrain = 'seeking';
      // Release libav's old consumer. The reader can still reuse the same
      // underlying HTTP request if the new target needs those bytes.
      if (readSeekGen !== undefined && readSeekGen !== seekGen) rejectPendingReads('Seek changed');
      // performSeek may wait behind an operation in flight. Until it runs, packets and frames from
      // the old position must not be presented under the new generation: the page would take one
      // as the seek's first frame and start the clock before the target frame exists.
      clearVideoPackets();
      clearDecodedFrames();
      waitingForKeyFrame = true;
      renderer?.resetPeakState?.();
      targetUntil = Math.max(0, Number(msg.time) || 0) + (msg.aheadSeconds || aheadBudgetSeconds);
      void enqueue(async () => {
        if (abandoned() || msg.seekGen !== seekGen) return;
        readSeekGen = msg.seekGen;
        try {
          await performSeek(msg.time, msg.seekGen);
          if (!abandoned() && msg.seekGen === seekGen)
            postMessageFn({ type: 'seeked', seekGen: msg.seekGen, time: Math.max(0, Number(msg.time) || 0) });
        } catch (err) {
          if (!abandoned() && msg.seekGen === seekGen)
            postMessageFn({ type: 'error', seekGen: msg.seekGen, message: err?.message || 'Media seek failed.' });
        } finally {
          await finishPositionRead();
        }
      }).then(() => pumpLoop());
      return;
    }
    if (msg.type === 'selectAudio') {
      // Glitch-free audio switch: ONLY seeks/rebuilds aFmtCtx + audio decoder, NEVER touches vFmtCtx or VideoDecoder!
      audioGen = msg.audioGen;
      const atSeek = seekGen;
      void enqueue(async () => {
        try {
          const nextAudio =
            audioStreams.find(a => a.id === msg.audioId) ||
            audioStreams.find(a => a.default) ||
            audioStreams[0] ||
            null;
          const switchTime = Math.max(0, Number(msg.time) || currentMediaTime() || 0);
          await initAudioDecoder(nextAudio);
          if (abandoned() || msg.audioGen !== audioGen) return;
          if (aFmtCtx && nextAudio) {
            await seekAudioContext(nextAudio, switchTime);
          }
          if (abandoned() || msg.audioGen !== audioGen) return;
          audioDemuxUntil = switchTime;
          audioEof = false;
          workletBufferedSeconds = 0;
          audioPort?.postMessage({
            type: msg.splice ? 'switchTrack' : 'reset',
            seekGen: atSeek,
            audioGen: msg.audioGen,
            startSample: Math.round(switchTime * outSampleRate),
          });
          targetUntil = Math.max(targetUntil, switchTime + aheadBudgetSeconds);
          postMessageFn({
            type: 'audioSwitched',
            audioGen: msg.audioGen,
            selectedAudioId: nextAudio?.id || null,
            surroundDialogueActive: surroundDialogueActive(),
            outputLayout: activeOutputLayout(),
          });
        } catch (err) {
          if (!abandoned() && msg.audioGen === audioGen)
            postMessageFn({
              type: 'error',
              audioGen: msg.audioGen,
              message: err?.message || 'Audio track switch failed.',
            });
        }
      }).then(() => pumpLoop());
      return;
    }
    if (msg.type === 'setBufferBudget') {
      if (Number(msg.maxCachedBlocks) > 0) {
        maxCachedBlocks = Math.max(8, Math.floor(Number(msg.maxCachedBlocks)));
        trimBlockCache();
      }
      if (Number(msg.maxVideoPacketBytes) > 0) {
        maxVideoPacketBytes = Math.max(16 * 1024 * 1024, Math.floor(Number(msg.maxVideoPacketBytes)));
      }
      if (Number(msg.aheadSeconds) > 0) {
        aheadBudgetSeconds = computeAheadBudget(msg.aheadSeconds);
        const nowMedia = currentMediaTime();
        targetUntil = Math.max(targetUntil, nowMedia + aheadBudgetSeconds);
      }
      pumpLoop();
      return;
    }
    if (msg.type === 'setAudioProcessing') {
      // Glitch-free audio mode or output layout update: rebuilds only the audio filter graph (and,
      // with a new worklet, its port) and seeks aFmtCtx to playhead, never video!
      const nextMode = ['normal', 'dialogue', 'night'].includes(msg.mode) ? msg.mode : 'normal';
      const nextLayout = readDeviceLayout(msg);
      const nextPort = ports?.[0] || msg.audioPort || null;
      audioMode = nextMode;
      deviceLayout = nextLayout;
      if (nextPort) attachAudioPort(nextPort);
      audioGen = msg.audioGen ?? audioGen;
      const atSeek = seekGen;
      const atAudio = audioGen;
      void enqueue(async () => {
        try {
          const switchTime = Math.max(0, Number(msg.time) || currentMediaTime() || 0);
          if (filterGraph) {
            await libav.avfilter_graph_free_js(filterGraph);
            filterGraph = bufSrc = bufSink = 0;
            filterSig = '';
          }
          if (aFmtCtx && activeAudioStream) {
            if (decCtx) await libav.avcodec_flush_buffers(decCtx);
            await seekAudioContext(activeAudioStream, switchTime);
            audioDemuxUntil = switchTime;
            audioEof = false;
            workletBufferedSeconds = 0;
            audioPort?.postMessage({
              type: 'reset',
              seekGen: atSeek,
              audioGen: atAudio,
              startSample: Math.round(switchTime * outSampleRate),
            });
            targetUntil = Math.max(targetUntil, switchTime + aheadBudgetSeconds);
          }
          postMessageFn({
            type: 'audioModeApplied',
            audioGen: msg.audioGen,
            audioMode,
            surroundDialogueActive: surroundDialogueActive(),
            outputLayout: activeOutputLayout(),
          });
        } catch (err) {
          if (!abandoned() && msg.audioGen === audioGen)
            postMessageFn({
              type: 'error',
              audioGen: msg.audioGen,
              message: err?.message || 'Audio mode update failed.',
            });
        }
      }).then(() => pumpLoop());
      return;
    }
    if (msg.type === 'selectSubtitle') {
      subGen = msg.subGen;
      // Never interrupt the A/V cursor just because the viewer changed captions.
      if (readSubGen !== undefined && readSubGen !== subGen) rejectPendingReads('Caption track changed');
      void enqueue(async () => {
        if (abandoned() || subGen !== msg.subGen) return;
        const time = Number.isFinite(msg.time) ? Math.max(0, msg.time) : 0;
        await selectSubtitle(msg.subtitleId, time, msg.subGen);
      }).then(
        () => pumpLoop(),
        err => {
          if (!abandoned() && msg.subGen === subGen)
            postMessageFn({
              type: 'error',
              subGen: msg.subGen,
              kind: 'subtitle-switch',
              message: err?.message || 'Subtitle switch failed.',
              ...(globalThis.process?.versions?.node ? { stack: err?.stack } : {}),
            });
        },
      );
    }
  }

  return {
    onMessage,
    cleanup,
    async _idle() {
      let current;
      do {
        current = opChain;
        await current;
      } while (current !== opChain);
    },
    _videoStream: () => vStream,
    _latestRpu: () => latestRpu,
  };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  const engine = createWorkerEngine((msg, transfer) => self.postMessage(msg, transfer || []));
  self.onmessage = event => engine.onMessage(event.data, event.ports);
}
