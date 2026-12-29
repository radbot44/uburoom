// @ts-check
'use strict';

/**
 * @typedef {Object} EndObservation
 * @property {string} epoch
 * @property {string} mediaVersion
 * @property {string} streamVersion
 * @property {string} observationEpoch
 * @property {number} sequence
 * @property {number} discontinuity
 * @property {number} sampleAt
 * @property {number} observedAt
 * @property {number} position
 * @property {number} rate
 * @property {number} frames
 * @property {string} state
 * @property {boolean} [bufferedToEnd]
 */
/**
 * @typedef {Object} EndEvidence
 * @property {object} room
 * @property {string} epoch
 * @property {string} generation
 * @property {number} discontinuity
 * @property {number} sampleAt
 * @property {number} receivedAt
 * @property {number} position
 * @property {number} rate
 * @property {number} frames
 * @property {number} progress
 * @property {boolean} terminalBuffer
 * @property {boolean} [partial]
 */

/** @type {WeakMap<object, EndEvidence>} */
const evidence = new WeakMap();
const REQUIRED_PROGRESS = 2;
const MAX_END_DELAY_MS = 2000;

/**
 * Invalidate evidence when a command changes shared playback intent.
 * @param {import('./types').Room} room
 */
function clearPlaybackEnd(room) {
  for (const viewer of room.viewers.values()) evidence.delete(viewer);
}

/**
 * A returning host takes control without interrupting the other players.
 * Retain only their own evidence from the immediately preceding epoch. All
 * lease, discontinuity, progress and time checks still apply to the next sample.
 * @param {import('./types').Room} room
 * @param {string} previousEpoch
 */
function continuePlaybackEnd(room, previousEpoch) {
  for (const viewer of room.viewers.values()) {
    const prior = evidence.get(viewer);
    if (prior?.room === room && prior.epoch === previousEpoch) prior.epoch = room.epoch;
  }
}

/**
 * Consume only observations already accepted by PlaybackTracking. Its credited
 * deltas prove decoded, sequential playback without seeks, gaps or clock jumps.
 * An ended report adds no watch credit and cannot prove an ending by itself.
 * @param {import('./types').Room} room
 * @param {import('./types').Viewer & {observationEpoch?: string}} viewer
 * @param {EndObservation} data
 * @param {{accepted: boolean, playbackId: string, credit: {reason: string, positionDelta?: number}}} result
 * @param {number} [now]
 * @param {boolean} [atEnd] Server timeline has reached the end.
 * @returns {boolean}
 */
function observePlaybackEnd(room, viewer, data, result, now = Date.now(), atEnd = false) {
  // A report already in flight before a handoff cannot consume current evidence.
  if (data.epoch !== room.epoch) return false;
  const previous = evidence.get(viewer);
  evidence.delete(viewer);
  const duration = room.media?.duration;
  if (
    !result?.accepted ||
    room.media?.durationUnknown ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !room.viewers.size ||
    room.manualPaused ||
    room.initialGate ||
    room.pauseAt ||
    data.mediaVersion !== room.mediaVersion ||
    viewer.mediaVersion !== room.mediaVersion ||
    data.streamVersion !== viewer.streamVersion ||
    data.observationEpoch !== viewer.observationEpoch
  )
    return false;

  const generation = [data.mediaVersion, data.streamVersion, data.observationEpoch, result.playbackId].join('\0');
  const continuous =
    previous?.room === room &&
    previous.epoch === data.epoch &&
    previous.generation === generation &&
    previous.discontinuity === data.discontinuity;
  const required = Math.min(REQUIRED_PROGRESS, duration / 2);
  const terminalBuffer = data.bufferedToEnd === true && data.position >= duration - 0.5 && data.position <= duration;
  if (data.state === 'playing' && result.credit.reason === 'credited') {
    const advanced = result.credit.positionDelta;
    if (typeof advanced !== 'number' || !Number.isFinite(advanced) || advanced <= 0) return false;
    const adjoining = continuous && Math.abs(previous.position - (data.position - advanced)) < 0.001;
    evidence.set(viewer, {
      room,
      epoch: data.epoch,
      generation,
      discontinuity: data.discontinuity,
      sampleAt: data.sampleAt,
      receivedAt: now,
      position: data.position,
      rate: data.rate,
      frames: data.frames,
      progress: Math.min(required, advanced + (adjoining ? previous.progress : 0)),
      terminalBuffer,
    });
    return false;
  }
  if (!continuous || previous.progress < required) return false;
  const elapsed = data.sampleAt - previous.sampleAt,
    received = now - previous.receivedAt;
  const advanced = data.position - previous.position;
  // The final, uncredited sliver must follow the last verified playing sample.
  // In particular, an ended event after a jump to the end cannot use old credit.
  const followsTail =
    elapsed >= 0 &&
    elapsed <= MAX_END_DELAY_MS &&
    received >= 0 &&
    received <= MAX_END_DELAY_MS &&
    Math.abs(data.position - duration) <= 0.5 &&
    previous.position >= duration - 1.5 &&
    advanced >= -0.01 &&
    advanced <= ((elapsed / 1000) * (previous.rate + data.rate)) / 2 + 0.25 &&
    data.frames >= previous.frames &&
    (advanced <= 0.25 || data.frames > previous.frames);
  if (!followsTail) return false;
  if (data.state === 'ended') return true;
  if (data.state !== 'playing' || !terminalBuffer || !atEnd || room.state.paused) return false;

  // Firefox can stop decoding within the last half second of a fully
  // buffered stream without ever reporting ended. Require a second sample
  // at exactly the same position, after the shared timeline has run out.
  if (previous.terminalBuffer && advanced === 0 && data.frames === previous.frames)
    return elapsed >= 500 && received >= 500;

  // Playback may stop partway through the last sampling interval. Retain
  // that one partial interval for confirmation, without awarding credit.
  if (
    !previous.partial &&
    result.credit.reason === 'position-discontinuity' &&
    advanced > 0 &&
    data.frames > previous.frames
  ) {
    evidence.set(viewer, {
      ...previous,
      position: data.position,
      frames: data.frames,
      sampleAt: data.sampleAt,
      receivedAt: now,
      rate: data.rate,
      terminalBuffer,
      partial: true,
    });
  }
  return false;
}

module.exports = { observePlaybackEnd, clearPlaybackEnd, continuePlaybackEnd };
