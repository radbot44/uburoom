// @ts-check
'use strict';
const { spawn } = require('node:child_process');
const { PlaybackError } = require('../errors');
const { encoderArgs, rateArgs, outputSpec } = require('../av1');

/** Opus for a converted copy's sound: enough for each channel count, up to 7.1. */
const opusRate = channels => (channels <= 1 ? 96 : channels <= 2 ? 160 : channels <= 6 ? 384 : 512);
/** Subtitles Matroska cannot carry as they are. */
const AS_SUBRIP = new Set(['mov_text', 'tx3g']);

/**
 * What one converted copy will be: picture size and rate from the room quality ladder, the chosen sound
 * and subtitle tracks, and the bytes it is expected to take.
 * @param {{info: any, media: any, quality: any, maxQuality: any, audio: any[], subtitles: any[], keepAudio: boolean}} options
 */
function copyPlan({ info, media, quality, maxQuality, audio, subtitles, keepAudio }) {
  const spec = outputSpec(info, quality.id, maxQuality);
  const audioKbps = keepAudio
    ? audio.reduce((sum, track) => sum + (track.channels > 2 ? 1500 : 640), 0)
    : audio.reduce((sum, track) => sum + opusRate(Math.min(8, track.channels || 2)), 0);
  const duration = Number(media.duration) || 0;
  return {
    spec,
    audio,
    subtitles,
    keepAudio,
    duration,
    // A little over the target rates: container, index and subtitles.
    estimate: Math.ceil(((spec.bitrate + audioKbps) * 1000 * duration * 1.03) / 8) + 1024 * 1024,
    // Room for the index at the front: a cue point is about a dozen bytes, one per keyframe of a few seconds.
    reserveIndex: Math.min(8 * 1024 * 1024, Math.ceil(duration * 16) + 64 * 1024),
  };
}

/** The FFmpeg arguments that write one copy to `file`. Input 0 is the file; inputs 1.. are external subtitles. */
function copyArgs(plan, { inputs, codec, encoder, threads, file, title }) {
  const { spec } = plan;
  // The whole file keeps its own timestamps, so its sound stays in step.
  const filters = spec.filter.split(',').filter(filter => !filter.startsWith('setpts='));
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
  for (const url of inputs) args.push('-i', url);
  args.push('-map', '0:v:0', '-vf', filters.join(','));
  args.push(...encoderArgs(encoder, codec, threads), ...rateArgs(encoder, codec, spec.bitrate));
  args.push('-g', '240', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
  plan.audio.forEach((track, i) => {
    args.push('-map', '0:' + track.index);
    if (plan.keepAudio) args.push(`-c:a:${i}`, 'copy');
    else {
      const channels = Math.min(8, track.channels || 2);
      args.push(`-c:a:${i}`, 'libopus', `-b:a:${i}`, opusRate(channels) + 'k', `-ac:a:${i}`, String(channels));
    }
    args.push(`-disposition:a:${i}`, i === 0 ? 'default' : '0');
  });
  let external = 0;
  plan.subtitles.forEach((track, i) => {
    args.push('-map', track.external ? ++external + ':0' : '0:' + track.index);
    args.push(`-c:s:${i}`, AS_SUBRIP.has(track.codec) ? 'srt' : 'copy');
    args.push(`-disposition:s:${i}`, track.forced ? 'forced' : '0');
  });
  // Fonts ride along with styled subtitles.
  if (plan.subtitles.some(track => !track.external && ['ass', 'ssa'].includes(track.codec))) args.push('-map', '0:t?');
  args.push('-map_chapters', '0', '-max_muxing_queue_size', '4096');
  if (title) args.push('-metadata', 'title=' + title);
  args.push('-reserve_index_space', String(plan.reserveIndex), '-f', 'matroska', file);
  args.push('-progress', 'pipe:1', '-nostats');
  return args;
}

/** An FFmpeg error line, with the loopback capability addresses taken out. */
const reasonFrom = text =>
  String(text || '')
    .replace(/https?:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+/g, 'input')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(-2)
    .join(' ')
    .slice(0, 300);

/**
 * Runs FFmpeg for one copy until it finishes, reporting progress; rejects with the reason it failed.
 * @param {{ffmpeg: string, args: string[], signal: AbortSignal,
 *   onProgress?: (progress: {seconds: number, bytes: number, speed: number}) => void}} options
 */
function runEncoder({ ffmpeg, args, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = '',
      pending = '',
      state = {};
    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', abort, { once: true });
    child.stderr.on('data', piece => (errors = (errors + piece).slice(-8192)));
    child.stdout.on('data', piece => {
      pending += piece;
      const lines = pending.split('\n');
      pending = lines.pop() || '';
      for (const line of lines) {
        const at = line.indexOf('=');
        if (at < 0) continue;
        state[line.slice(0, at).trim()] = line.slice(at + 1).trim();
        if (line.startsWith('progress=')) {
          const micro = Number(state.out_time_us ?? state.out_time_ms);
          onProgress?.({
            seconds: Number.isFinite(micro) && micro > 0 ? micro / 1e6 : 0,
            bytes: Number(state.total_size) || 0,
            speed: Number.parseFloat(state.speed) || 0,
          });
          state = {};
        }
      }
    });
    child.once('error', error => {
      signal.removeEventListener('abort', abort);
      reject(new PlaybackError('FFmpeg could not start: ' + (error.message || 'unknown error')));
    });
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) return reject(signal.reason);
      if (code === 0) return resolve(undefined);
      reject(new PlaybackError('Conversion failed: ' + (reasonFrom(errors) || 'FFmpeg exited with code ' + code)));
    });
  });
}

module.exports = { copyPlan, copyArgs, runEncoder, opusRate, reasonFrom };
