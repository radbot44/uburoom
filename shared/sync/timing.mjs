// @ts-check
/* Playback timing, clock estimation, drift control and buffer range helpers.
 * Pure synchronization math only; never supplies watch-time credit or media delivery.
 */

export function createTimingApi() {
  // A gap this long between clock reads (frozen tab, sleep) resets the clock; it proves nothing about the offset.
  const DISCONTINUITY = 5000;
  // Samples older than this leave the min-RTT filter and the uncertainty bound.
  const WINDOW = 30000;
  // Validity is "estimated uncertainty below a bound", not "a sample was accepted recently". Every exchange bounds
  // the true offset to its offset +- (RTT/2 + SAMPLE_SLACK) at the time it arrived; that interval widens afterwards by
  // the assumed client/server clock rate difference. The clock is usable while the tightest bound on the current
  // mapping stays under MAX_UNCERTAINTY: wide enough for any accepted RTT (1500 ms), so a stable high-latency path is
  // usable with a wide drift band rather than unusable.
  const DRIFT_RATE = 0.0001; // 100 ppm
  const SAMPLE_SLACK = 2; // ms: server timestamp rounding
  const MAX_UNCERTAINTY = 1000;
  // While acquiring (fewer accepted samples than this since the mapping was set), the mapping is still coarse and is
  // usually not yet driving playback, so it steps into each better sample's range instead of slewing there.
  const ACQUIRE_SAMPLES = 8;

  function clock({ monotonic = () => performance.now(), wall = Date.now } = {}) {
    let samples = [],
      delays = [],
      delayed = [];
    let mapping, desired, adjustedAt, lastGood, lastTick, lastWall, lastSent, epoch;
    let uncertain = false,
      revision = 0,
      rejected = 0,
      accepted = 0,
      acquired = 0,
      reason = 'startup';

    function reset(why = 'disconnect') {
      samples = [];
      delays = [];
      delayed = [];
      uncertain = false;
      mapping = desired = adjustedAt = lastGood = lastTick = lastWall = lastSent = epoch = undefined;
      revision++;
      reason = why;
    }

    function tick() {
      const now = monotonic(),
        date = wall();
      if (
        lastTick !== undefined &&
        (now < lastTick || now - lastTick > DISCONTINUITY || Math.abs(date - lastWall - (now - lastTick)) > 250)
      ) {
        reset('discontinuity');
      }
      lastTick = now;
      lastWall = date;
      if (mapping !== undefined) {
        // Refine at <=2 ms/s. Reading a future frame timestamp cannot slew the clock.
        const limit = Math.max(0, now - adjustedAt) * 0.002;
        mapping += Math.max(-limit, Math.min(limit, desired - mapping));
        adjustedAt = now;
      }
      return now;
    }

    function begin() {
      return { sent: tick(), revision };
    }

    function add(request, timing) {
      const received = tick(),
        duration = received - request.sent;
      const { serverReceivedAt: t2, serverSentAt: t3, serverProcessingMs: processing, clockEpoch } = timing || {};
      const reject = why => {
        rejected++;
        reason = why;
        return false;
      };
      if (request.revision !== revision) return reject('discontinuity');
      if (lastSent !== undefined && request.sent <= lastSent) return reject('invalid');
      lastSent = request.sent;
      if (
        ![t2, t3, processing, duration].every(Number.isFinite) ||
        duration < 0 ||
        processing < 0 ||
        t3 < t2 ||
        Math.abs(t3 - t2 - processing) > 5 ||
        processing > duration + 5 ||
        typeof clockEpoch !== 'string' ||
        !clockEpoch
      ) {
        return reject('invalid');
      }
      const rtt = Math.max(0, duration - processing);
      if (epoch !== undefined && clockEpoch !== epoch) {
        reset('server-change');
        lastTick = received;
        lastWall = wall();
        lastSent = request.sent;
      }
      epoch = clockEpoch;
      const offset = (t2 + t3 - request.sent - received) / 2;
      // Every exchange, accepted or not, is evidence for the uncertainty bound in read().
      const evidence = { at: received, rtt, offset, suspect: false };
      delays.push(evidence);
      delays = delays.filter(s => received - s.at <= WINDOW).slice(-32);
      // A slow exchange whose possible range still contains the current mapping confirms it.
      const confirm = () => {
        if (mapping !== undefined && Math.abs(offset - mapping) <= rtt / 2 + SAMPLE_SLACK) lastGood = received;
      };
      if (rtt > 1500) {
        confirm();
        return reject('delay');
      }
      samples = samples.filter(s => received - s.at <= WINDOW);
      // A low-delay sample gives the narrowest possible offset interval. Do
      // not assume path symmetry: uncertainty retains half the network RTT.
      const best = samples.filter(s => !s.suspect).reduce((a, b) => (!a || b.rtt < a.rtt ? b : a), undefined);
      if (best && rtt > best.rtt + Math.max(20, best.rtt * 0.5)) {
        delayed.push({ rtt, offset });
        delayed = delayed.slice(-3);
        // Reacquire a persistently slower route without waiting for the old
        // minimum to age out. Isolated queueing spikes cannot replace it.
        if (
          delayed.length < 3 ||
          !delayed.every(s => Math.abs(s.rtt - rtt) <= Math.max(20, rtt * 0.2) && Math.abs(s.offset - offset) <= 20)
        ) {
          confirm();
          return reject('jitter');
        }
        samples = [];
        // Be conservative after a route change: the old route's exchanges no longer bound the offset.
        for (const s of delays) s.suspect = s !== evidence;
      }
      delayed = [];
      if (mapping !== undefined && Math.abs(offset - mapping) > Math.max(250, rtt / 2 + (best?.rtt || 0) / 2 + 10)) {
        // Tolerate one isolated outlier without invalidating the clock; mark uncertain on a
        // second consecutive suspect sample and require three agreeing samples to rebase.
        evidence.suspect = true;
        samples.push({ at: received, rtt, offset, suspect: true });
        samples = samples.slice(-32);
        const recent = samples.slice(-3);
        if (recent.length >= 2 && recent.at(-2)?.suspect && recent.at(-1)?.suspect) uncertain = true;
        if (recent.length < 3 || !recent.every(s => s.suspect && Math.abs(s.offset - offset) < 10))
          return reject('outlier');
        samples = [];
        mapping = undefined;
        revision++;
        // Evidence from before the step describes the old timeline.
        for (const s of delays) s.suspect = s !== evidence;
      }
      samples.push({ at: received, rtt, offset });
      samples = samples.slice(-32);
      const reliable = samples.filter(s => !s.suspect).sort((a, b) => a.rtt - b.rtt || b.at - a.at);
      desired = reliable[0].offset;
      if (mapping === undefined) {
        mapping = desired;
        acquired = 0;
      } else if (acquired < ACQUIRE_SAMPLES) {
        // The first samples often have a long, asymmetric delay. A mapping outside the best sample's possible range
        // is provably wrong; step it to the edge of that range. Later refinements only slew.
        const range = reliable[0].rtt / 2 + SAMPLE_SLACK;
        mapping = Math.max(desired - range, Math.min(desired + range, mapping));
      }
      acquired++;
      adjustedAt = received;
      lastGood = received;
      uncertain = false;
      accepted++;
      reason = 'accepted';
      return true;
    }

    function read(at) {
      const now = tick();
      at ??= now;
      let best;
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        if (!s.suspect && now - s.at <= WINDOW) {
          if (!best || s.rtt < best.rtt) best = s;
        }
      }
      let rttCount = 0,
        lastRtt,
        minRtt = Infinity,
        maxRtt = -Infinity;
      // Uncertainty: the tightest bound any recent exchange puts on |true offset - mapping| (upper), unless some
      // exchange's range excludes the mapping by more (lower), which means the drift assumption or the server clock
      // is off and the bound must widen. With consistent evidence lower <= upper.
      let upper = Infinity,
        lower = 0;
      const bound = s => {
        const width = s.rtt / 2 + SAMPLE_SLACK + (now - s.at) * DRIFT_RATE,
          distance = Math.abs(s.offset - mapping);
        if (distance + width < upper) upper = distance + width;
        if (distance - width > lower) lower = distance - width;
      };
      if (best && mapping !== undefined) bound(best);
      for (let i = 0; i < delays.length; i++) {
        const s = delays[i];
        if (now - s.at <= WINDOW) {
          rttCount++;
          lastRtt = s.rtt;
          if (s.rtt < minRtt) minRtt = s.rtt;
          if (s.rtt > maxRtt) maxRtt = s.rtt;
          if (mapping !== undefined && !s.suspect) bound(s);
        }
      }
      const uncertainty = Math.max(upper, lower);
      const valid = mapping !== undefined && best !== undefined && !uncertain && uncertainty <= MAX_UNCERTAINTY;
      const jitter = rttCount ? maxRtt - minRtt : undefined;
      const excessRtt = valid && rttCount ? Math.max(0, lastRtt - best.rtt) : 0;
      return {
        valid: !!valid,
        serverTime: valid ? at + mapping : undefined,
        clockRevision: revision,
        clockAccepted: accepted,
        clockRejected: rejected,
        clockReason: reason,
        clockOffsetMs: valid ? now + mapping - wall() : undefined,
        clockAgeMs: lastGood === undefined ? undefined : now - lastGood,
        clockUncertaintyMs: valid ? uncertainty : undefined,
        // Uncertainty with the half-RTT floor capped and the latest excess delay added: how much the estimate could
        // move, rather than how far it could be off. The drift controllers reject an unstable clock outright.
        clockStabilityMs: valid
          ? Math.min(25, best.rtt / 2) +
            SAMPLE_SLACK +
            excessRtt / 2 +
            Math.abs(desired - mapping) +
            (now - best.at) * DRIFT_RATE +
            Math.max(0, lower - upper)
          : undefined,
        networkRttMs: lastRtt,
        networkMinRttMs: best?.rtt,
        networkJitterMs: jitter,
        networkRttSampleCount: rttCount,
      };
    }

    return { begin, add, read, reset };
  }

  // Where a timeline is at `serverTime`. A paused timeline does not move, so it needs no time; a moving one
  // without a usable `serverTime` has no target (callers hold rather than estimate one).
  function target(state, serverTime) {
    const timeline = state?.state || state;
    if (
      !state ||
      !timeline ||
      (state.state === undefined && !Number.isFinite(timeline.position)) ||
      !Number.isFinite(state.serverNow)
    )
      return undefined;
    const clamp = position => Math.max(0, Math.min(timeline.duration || 0, position));
    if (timeline.paused) return clamp(timeline.position);
    if (!Number.isFinite(serverTime)) return undefined;
    if (Number.isFinite(state.pauseAt)) serverTime = Math.min(serverTime, state.pauseAt);
    const elapsed = Number.isFinite(state.startAt)
      ? Math.max(0, serverTime - Math.max(state.serverNow, state.startAt))
      : serverTime - state.serverNow;
    return clamp(timeline.position + elapsed / 1000);
  }

  function alarm({ now, set = setTimeout, clear = clearTimeout }) {
    let timer,
      key,
      generation = 0;
    const cancel = () => {
      generation++;
      if (timer !== undefined) clear(timer);
      timer = key = undefined;
    };
    function arm(nextKey, at, fire) {
      if (key === nextKey && timer !== undefined) return;
      cancel();
      key = nextKey;
      const current = generation;
      const check = () => {
        if (current !== generation) return;
        const time = now();
        if (!Number.isFinite(time)) {
          cancel();
          return;
        }
        if (time < at) {
          timer = set(check, Math.min(2500, at - time));
          return;
        }
        timer = key = undefined;
        generation++;
        fire();
      };
      check();
    }
    return { arm, cancel };
  }

  // Presentation-error smoothing time constant, independent of the frame rate (0.35 per frame at 24 fps before).
  // Longer smoothing lags a correction in progress; the controller's own estimate (correction()) absorbs the
  // remaining noise across its 500 ms reads.
  const PRESENTATION_SMOOTHING_MS = 100;

  function presentation() {
    let previous,
      intervals = [],
      sample,
      lastInterruptReason;

    function reset() {
      previous = undefined;
      intervals = [];
      sample = undefined;
      lastInterruptReason = undefined;
    }

    function interrupt(reason = 'interrupted') {
      previous = undefined;
      if (sample) {
        sample.interrupted = true;
        sample.smoothedErrorMs = undefined;
        sample.samples = 0;
        if (reason === 'stream') sample = undefined;
      }
      lastInterruptReason = reason;
    }

    function cadence() {
      return intervals.length >= 8 ? [...intervals].sort((a, b) => a - b)[Math.floor(intervals.length / 2)] : 0;
    }

    function frame(now, metadata, options) {
      const { mediaTime, expectedDisplayTime, presentationTime, presentedFrames, processingDuration } = metadata || {};
      if (![mediaTime, expectedDisplayTime, presentedFrames].every(Number.isFinite)) return undefined;
      const current = { mediaTime, expectedDisplayTime, presentedFrames };
      const advancing =
        previous &&
        mediaTime > previous.mediaTime &&
        expectedDisplayTime > previous.expectedDisplayTime &&
        presentedFrames > previous.presentedFrames;
      if (advancing && presentedFrames === previous.presentedFrames + 1) {
        const interval = mediaTime - previous.mediaTime;
        if (interval >= 1 / 120 && interval <= 0.1) {
          intervals.push(interval);
          intervals = intervals.slice(-24);
        }
      }
      const result = {
        frameMediaTime: mediaTime,
        frameDisplayMonoMs: expectedDisplayTime,
        framePresentationMonoMs: presentationTime,
        frameCallbackLatenessMs: now - expectedDisplayTime,
        frameProcessingMs: Number.isFinite(processingDuration) ? processingDuration * 1000 : undefined,
        presentedFrames,
        frameIntervalMs: advancing ? expectedDisplayTime - previous.expectedDisplayTime : undefined,
        frameMediaIntervalMs: advancing ? (mediaTime - previous.mediaTime) * 1000 : undefined,
        // Gaps mean callbacks were missed; they do not prove repeated/dropped pixels.
        frameCallbackGap: advancing ? Math.max(0, presentedFrames - previous.presentedFrames - 1) : undefined,
        frameRepeated: !!previous && mediaTime === previous.mediaTime,
      };

      const { target: expectedTarget, context, clockRevision } = options || {};
      if (Number.isFinite(expectedTarget)) {
        const currentErrorMs = (mediaTime - expectedTarget) * 1000;
        let reinit = false;
        const currentCadenceSeconds =
          intervals.length >= 8 ? [...intervals].sort((a, b) => a - b)[Math.floor(intervals.length / 2)] : 0;
        const cadenceMs = currentCadenceSeconds * 1000;

        if (!sample || sample.interrupted || !Number.isFinite(sample.smoothedErrorMs)) {
          reinit = true;
        } else if (!Number.isFinite(sample.at) || now < sample.at || now - sample.at > 1000) {
          reinit = true;
        } else if (context !== undefined && sample.context !== undefined && context !== sample.context) {
          reinit = true;
        } else if (
          clockRevision !== undefined &&
          sample.clockRevision !== undefined &&
          clockRevision !== sample.clockRevision
        ) {
          reinit = true;
        } else if (previous) {
          if (
            expectedDisplayTime < previous.expectedDisplayTime ||
            expectedDisplayTime - previous.expectedDisplayTime > 250
          ) {
            reinit = true;
          } else if (mediaTime < previous.mediaTime || presentedFrames < previous.presentedFrames) {
            reinit = true;
          } else {
            const dMediaMs = (mediaTime - previous.mediaTime) * 1000;
            const dDisplayMs = expectedDisplayTime - previous.expectedDisplayTime;
            if (Math.abs(dMediaMs - dDisplayMs) > Math.max(100, 3 * cadenceMs)) reinit = true;
          }
        }

        let smoothedErrorMs, sampleCount;
        if (reinit) {
          smoothedErrorMs = currentErrorMs;
          sampleCount = 1;
        } else {
          // Time-based, so the smoothing spans the same time at any frame rate and matches the controller's loop.
          const weight = 1 - Math.exp(-(now - sample.at) / PRESENTATION_SMOOTHING_MS);
          smoothedErrorMs = sample.smoothedErrorMs + weight * (currentErrorMs - sample.smoothedErrorMs);
          sampleCount = (sample.samples || 0) + 1;
        }
        sample = {
          at: now,
          // Only advancing frames close to the room target can corroborate a completed seek.
          alignedSince:
            Math.abs(currentErrorMs) + Math.abs(now - expectedDisplayTime) <= 180
              ? ((!reinit && advancing ? sample?.alignedSince : undefined) ?? now)
              : undefined,
          errorMs: currentErrorMs,
          smoothedErrorMs,
          samples: sampleCount,
          context,
          clockRevision,
          interrupted: false,
        };
        lastInterruptReason = undefined;
        result.presentationErrorMs = currentErrorMs;
        result.smoothedPresentationErrorMs = smoothedErrorMs;
        result.presentationReset = reinit;
      }
      previous = current;
      return result;
    }

    function read(now, options) {
      const at = Number.isFinite(now)
        ? now
        : typeof performance === 'object' && performance.now
          ? performance.now()
          : 0;
      const reqContext = typeof options === 'string' ? options : options?.context;
      const reqClockRevision = typeof options === 'object' ? options?.clockRevision : undefined;
      const currentCadence = cadence();
      if (!sample)
        return {
          alignedFrameSpanMs: 0,
          valid: false,
          interrupted: false,
          errorMs: undefined,
          smoothedErrorMs: undefined,
          ageMs: undefined,
          cadenceSeconds: currentCadence,
          samples: 0,
          reason: lastInterruptReason || 'none',
        };
      const ageMs = at - sample.at;
      const base = {
        alignedFrameSpanMs: sample.alignedSince === undefined ? 0 : sample.at - sample.alignedSince,
        errorMs: sample.errorMs,
        smoothedErrorMs: sample.smoothedErrorMs,
        ageMs: ageMs >= 0 ? ageMs : undefined,
        cadenceSeconds: currentCadence,
        samples: sample.samples || 0,
        interrupted: Boolean(sample.interrupted),
      };
      if (sample.interrupted)
        return {
          ...base,
          valid: false,
          smoothedErrorMs: undefined,
          interrupted: true,
          reason: lastInterruptReason || 'interrupted',
        };
      if (ageMs < 0) return { ...base, valid: false, reason: 'discontinuity' };
      if (reqContext !== undefined && sample.context !== undefined && reqContext !== sample.context)
        return { ...base, valid: false, reason: 'context' };
      if (
        reqClockRevision !== undefined &&
        sample.clockRevision !== undefined &&
        reqClockRevision !== sample.clockRevision
      )
        return { ...base, valid: false, reason: 'clock' };
      if (ageMs > 1000) return { ...base, valid: false, reason: 'stale' };
      return { ...base, valid: true, reason: 'fresh' };
    }

    return { reset, interrupt, cadence, frame, read };
  }

  /**
   * @param {{target?: number, currentTime?: number, presentation?: any, clockValid?: boolean, visible?: boolean,
   *   eligible?: boolean, maxAgeMs?: number}} [input]
   */
  function controlSignal({
    target: expectedTarget,
    currentTime,
    presentation: pres,
    clockValid = true,
    visible = true,
    eligible = true,
    maxAgeMs = 1000,
  } = {}) {
    const positionError =
      Number.isFinite(expectedTarget) && Number.isFinite(currentTime) ? expectedTarget - currentTime : 0;
    const usable = !!(
      pres &&
      (pres.valid || pres.reason === 'stale') &&
      !pres.interrupted &&
      Number.isFinite(pres.smoothedErrorMs) &&
      Number.isFinite(pres.ageMs) &&
      pres.ageMs <= maxAgeMs &&
      pres.ageMs >= 0 &&
      clockValid &&
      visible &&
      eligible
    );
    if (!usable) {
      let reason = 'none';
      if (!pres || pres.reason === 'none') reason = 'none';
      else if (
        pres.interrupted ||
        ['interrupted', 'pause', 'waiting', 'seek', 'visibilitychange', 'stream'].includes(pres.reason)
      )
        reason = 'interrupted';
      else if (pres.reason === 'context') reason = 'context';
      else if (pres.reason === 'clock') reason = 'clock';
      else if (pres.reason === 'discontinuity') reason = 'discontinuity';
      else if (pres.reason === 'stale' || (pres.ageMs !== undefined && pres.ageMs > maxAgeMs)) reason = 'stale';
      else if (!clockValid) reason = 'clock-invalid';
      else if (!visible) reason = 'hidden';
      else if (!eligible) reason = 'ineligible';
      else reason = pres.reason || 'fallback';
      const divergenceMs =
        pres && Number.isFinite(pres.smoothedErrorMs)
          ? Math.round(Math.abs(-pres.smoothedErrorMs / 1000 - positionError) * 1000)
          : undefined;
      return { error: positionError, source: 'position', divergenceMs, reason };
    }
    const presentationError = -pres.smoothedErrorMs / 1000;
    const divergenceMs = Math.round(Math.abs(presentationError - positionError) * 1000);
    if (divergenceMs <= 90) return { error: presentationError, source: 'presentation', divergenceMs, reason: 'fresh' };
    if (divergenceMs <= 180)
      return { error: 0.5 * presentationError + 0.5 * positionError, source: 'blend', divergenceMs, reason: 'blend' };
    return { error: positionError, source: 'position', divergenceMs, reason: 'divergent' };
  }

  // Local drift correction only: converge, then rest. Frame intervals widen tolerance; they never
  // authorize a shared action or imply that physical display cadence is known.
  //
  // The controller keeps its own estimate of the error. Between observations it predicts the estimate from
  // the rate it commanded, then moves it part of the way to the new observation. The input may be a single
  // noisy or frame-quantised sample, or a smoothed value that lags; the estimate is what entry, exit and the
  // progress check read, so one stale sample can neither start a correction nor carry it past zero.
  const DRIFT = Object.freeze({
    // Rest until the estimate leaves this band. The band is the largest of entrySeconds, half a frame plus
    // frameGuardSeconds (so a position known only to the nearest frame cannot restart a finished correction)
    // and uncertaintyFactor x clock uncertainty. The estimate must stay outside it for persistMs.
    entrySeconds: 0.03,
    uncertaintyFactor: 0.75,
    frameFactor: 0.5,
    maxFrameMarginSeconds: 0.025,
    frameGuardSeconds: 0.01,
    persistMs: 1000,
    // Settling: after a reset (start, seek, stream change, stall, tab return) the first correction uses a
    // tighter band and a shorter wait. Settling ends when that correction stops or after settleMs.
    settleEntrySeconds: 0.02,
    settleUncertaintyFactor: 0.5,
    settlePersistMs: 500,
    settleMs: 8000,
    // Stop when the estimate is this close to zero, or has changed sign.
    exitSeconds: 0.008,
    // Speed offset = estimate / timeConstantSeconds, in steps of stepQuantum between minStep and maxStep.
    timeConstantSeconds: 6,
    minStep: 0.01,
    maxStep: 0.04,
    stepQuantum: 0.005,
    // Estimate smoothing time constant; an observation this far from the prediction restarts the estimate.
    smoothingMs: 1500,
    restartSeconds: 0.12,
    // Back off when the estimate shrank by less than progressSeconds over progressWindowMs. The rest doubles
    // after each consecutive failure, from backoffMs up to maxBackoffMs.
    progressWindowMs: 5000,
    progressSeconds: 0.01,
    backoffMs: 5000,
    maxBackoffMs: 60000,
    // Larger errors are left to a seek (client-sync.mjs).
    seekSeconds: 0.65,
  });

  function correction() {
    let since,
      direction = 0,
      quietUntil = 0,
      failures = 0,
      last,
      key,
      estimate,
      rate = 1,
      settleUntil,
      checkpoint;
    const rest = () => {
      since = checkpoint = undefined;
      direction = 0;
      rate = 1;
    };
    function reset() {
      rest();
      last = key = estimate = settleUntil = undefined;
      quietUntil = failures = 0;
    }
    /**
     * @param {{now:number, error:number, eligible:boolean, context?:string, uncertaintyMs?:number,
     *   stabilityMs?:number, frameSeconds?:number}} input `error` is target minus position, in seconds.
     * @returns {number} playback rate to apply, 1 when resting
     */
    function update({
      now,
      error,
      eligible,
      context,
      uncertaintyMs = 0,
      stabilityMs = uncertaintyMs,
      frameSeconds = 0,
    }) {
      if (key !== context) reset();
      if (!Number.isFinite(now)) {
        reset();
        return 1;
      }
      const gap = last === undefined ? 0 : now - last;
      if (gap < 0 || gap > 1500) {
        rest();
        estimate = undefined;
      }
      key = context;
      last = now;
      if (
        !eligible ||
        !Number.isFinite(error) ||
        !Number.isFinite(uncertaintyMs) ||
        uncertaintyMs < 0 ||
        uncertaintyMs > 250 ||
        !Number.isFinite(stabilityMs) ||
        stabilityMs < 0 ||
        stabilityMs > 100 ||
        Math.abs(error) > DRIFT.seekSeconds ||
        error === 0
      ) {
        rest();
        estimate = undefined;
        return 1;
      }
      if (estimate === undefined) estimate = error;
      else {
        // A positive error means behind; playing faster shrinks it at (rate - 1) seconds per second.
        const predicted = estimate - (rate - 1) * (gap / 1000);
        estimate =
          Math.abs(error - predicted) > DRIFT.restartSeconds
            ? error
            : predicted + (1 - Math.exp(-gap / DRIFT.smoothingMs)) * (error - predicted);
      }
      settleUntil ??= now + DRIFT.settleMs;
      const settling = now < settleUntil;
      const magnitude = Math.abs(estimate),
        sign = Math.sign(estimate);
      const command = () => {
        const steps = Math.round(magnitude / DRIFT.timeConstantSeconds / DRIFT.stepQuantum) * DRIFT.stepQuantum;
        rate = Number((1 + direction * Math.min(DRIFT.maxStep, Math.max(DRIFT.minStep, steps))).toFixed(3));
        return rate;
      };
      if (direction !== 0) {
        if (sign !== direction || magnitude <= DRIFT.exitSeconds) {
          rest();
          failures = 0;
          settleUntil = now;
          return 1;
        }
        if (now - checkpoint.at >= DRIFT.progressWindowMs) {
          if (checkpoint.magnitude - magnitude < DRIFT.progressSeconds) {
            rest();
            quietUntil = now + Math.min(DRIFT.maxBackoffMs, DRIFT.backoffMs * 2 ** failures++);
            settleUntil = now;
            return 1;
          }
          checkpoint = { at: now, magnitude };
        }
        return command();
      }
      const frameMargin = Math.min(
        DRIFT.maxFrameMarginSeconds,
        Math.max(0, Number.isFinite(frameSeconds) ? frameSeconds : 0) * DRIFT.frameFactor,
      );
      const tolerance = settling
        ? Math.max(DRIFT.settleEntrySeconds, (uncertaintyMs / 1000) * DRIFT.settleUncertaintyFactor)
        : Math.max(
            DRIFT.entrySeconds,
            frameMargin + DRIFT.frameGuardSeconds,
            (uncertaintyMs / 1000) * DRIFT.uncertaintyFactor,
          );
      if (magnitude <= tolerance || now < quietUntil) {
        since = undefined;
        return 1;
      }
      if (since === undefined || since.sign !== sign) since = { at: now, sign };
      if (now - since.at < (settling ? DRIFT.settlePersistMs : DRIFT.persistMs)) return 1;
      direction = sign;
      since = undefined;
      checkpoint = { at: now, magnitude };
      return command();
    }
    return { update, reset };
  }

  // Opt-in local seeks. Interruptions discard drift evidence, but never erase
  // an outstanding seek or its cooldown. Only a new source/context resets those.
  function jumpCorrection({ minErrorSeconds = 0.25, maxErrorSeconds = 0.65, settleToleranceSeconds = 0.2 } = {}) {
    let key,
      last,
      since,
      direction = 0,
      pending,
      quietUntil = 0,
      retries = 0,
      suspended = false;
    function interrupt() {
      since = undefined;
      direction = 0;
    }
    function reset() {
      interrupt();
      key = last = pending = undefined;
      quietUntil = 0;
      retries = 0;
      suspended = false;
    }
    /** @param {{now:number,error:number,eligible:boolean,context:string,uncertaintyMs?:number,stabilityMs?:number,buffered:boolean,settled:boolean,frames?:number,position:number}} input */
    function update({
      now,
      error,
      eligible,
      context,
      uncertaintyMs,
      stabilityMs = uncertaintyMs,
      buffered,
      settled,
      frames,
      position,
    }) {
      if (key !== context) reset();
      if (!Number.isFinite(now)) {
        interrupt();
        return false;
      }
      // Missing observations cannot count as sustained drift. Preserve cooldown
      // through backgrounding/refill; performance.now is monotonic in the player.
      if (last !== undefined && (now < last || now - last > 1500)) interrupt();
      key = context;
      last = now;
      if (pending) {
        pending.at ??= now;
        const elapsed = Math.max(0, (now - pending.at) / 1000);
        if (settled && Number.isFinite(frames) && frames >= pending.frames + 2) {
          if (
            position >= pending.target - 0.1 &&
            position <= pending.target + elapsed + 0.1 &&
            (!Number.isFinite(error) || Math.abs(error) < settleToleranceSeconds)
          ) {
            pending = undefined;
            quietUntil = now + 8000;
            retries = 0;
            suspended = false;
          } else if (elapsed >= 3) {
            if (retries < 1) {
              pending = undefined;
              quietUntil = now + 30000;
              retries++;
            } else suspended = true;
          }
        }
        interrupt();
        return false;
      }
      const magnitude = Math.abs(error),
        sign = Math.sign(error);
      if (
        !eligible ||
        !buffered ||
        !Number.isFinite(frames) ||
        frames <= 0 ||
        now < quietUntil ||
        !Number.isFinite(error) ||
        magnitude < minErrorSeconds ||
        magnitude > maxErrorSeconds ||
        !Number.isFinite(uncertaintyMs) ||
        uncertaintyMs < 0 ||
        uncertaintyMs > 125 ||
        uncertaintyMs / 1000 >= magnitude / 2 ||
        !Number.isFinite(stabilityMs) ||
        stabilityMs < 0 ||
        stabilityMs > 50
      ) {
        interrupt();
        return false;
      }
      if (sign !== direction) {
        interrupt();
        direction = sign;
      }
      since ??= now;
      return now - since >= 1000;
    }
    /** @param {{now?:number,frames?:number,target:number,context:string}} input */
    function committed({ now, frames, target: jumpTarget, context }) {
      // Without decoded-frame evidence, remain blocked until source replacement
      // or a deliberate mode change. Large-error recovery remains independent.
      if (key !== context) reset();
      key = context;
      pending = {
        at: Number.isFinite(now) ? now : undefined,
        frames: Number.isFinite(frames) ? frames : Infinity,
        target: jumpTarget,
      };
      interrupt();
    }
    return { update, committed, interrupt, reset, suspended: () => suspended };
  }

  function bufferedAhead(buffered, position) {
    if (!buffered || !Number.isFinite(buffered.length)) return 0;
    for (let i = 0; i < buffered.length; i++) {
      if (position >= buffered.start(i) - 0.05 && position < buffered.end(i)) return buffered.end(i) - position;
    }
    return 0;
  }

  function nearEndBounds(catalogDuration, playerDuration) {
    const validCatalog = Number.isFinite(catalogDuration) && catalogDuration > 0 ? catalogDuration : 0;
    const validPlayer = Number.isFinite(playerDuration) && playerDuration > 0;
    // Tolerate bounded container-vs-catalog shortfalls (up to 2 s) without treating a truncated file as EOF.
    const duration =
      validPlayer && (!validCatalog || playerDuration >= validCatalog - 2)
        ? validCatalog
          ? Math.min(validCatalog, playerDuration)
          : playerDuration
        : validCatalog;
    const ceiling =
      validPlayer || validCatalog ? Math.max(0, (validPlayer ? playerDuration : validCatalog) - 0.05) : Infinity;
    return { duration, ceiling };
  }

  function readinessBuffered(buffered, position, duration) {
    // Muxed audio/video may start a few frames after zero. Only tolerate this
    // bounded leading gap at the source origin, never holes elsewhere.
    const start =
      position === 0 && buffered && buffered.length && buffered.start(0) <= 0.25
        ? Math.max(0, buffered.start(0))
        : position;
    if (bufferedAhead(buffered, start) >= Math.min(2, Math.max(0, duration - start))) return true;
    if (duration > 0 && start >= duration - 0.15 && buffered && Number.isFinite(buffered.length)) {
      for (let i = 0; i < buffered.length; i++) {
        if (start >= buffered.start(i) - 0.05 && buffered.end(i) >= Math.max(0, duration - 0.15)) return true;
      }
    }
    return false;
  }

  // Start delay: how long a player takes from play() to its first advancing frame, per stream kind. A scheduled
  // start arms its alarm that much earlier while keeping an aligned paused player at target. The estimate is the
  // median of the last few samples, so a single slow start (cold cache, busy tab) does not move it. Kept in memory
  // only; with fewer than minSamples for a kind there is no estimate and the drift controller's settling handles it.
  const START_DELAY = Object.freeze({ maxSampleMs: 1500, window: 9, minSamples: 2, maxCompensationMs: 250 });

  function startDelay() {
    const samples = new Map();
    return {
      /** @param {string} kind @param {number} ms play() to first advancing frame */
      record(kind, ms) {
        if (!Number.isFinite(ms) || ms < 0 || ms > START_DELAY.maxSampleMs) return false;
        const list = samples.get(kind) || [];
        list.push(ms);
        if (list.length > START_DELAY.window) list.shift();
        samples.set(kind, list);
        return true;
      },
      /** Median delay in ms for the kind, or undefined while there are too few samples. */
      estimate(kind) {
        const list = samples.get(kind);
        if (!list || list.length < START_DELAY.minSamples) return undefined;
        const sorted = [...list].sort((a, b) => a - b),
          mid = sorted.length >> 1;
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      },
      /** Milliseconds to seek ahead before a scheduled start; 0 with no estimate. Bounded. */
      compensationMs(kind) {
        const value = this.estimate(kind);
        return value === undefined ? 0 : Math.min(START_DELAY.maxCompensationMs, value);
      },
      reset() {
        samples.clear();
      },
    };
  }

  // Observation duration follows the monotonic clock, not Date.now() or a
  // freshly jittering poll offset. A server clock step starts a new boundary.
  // Slow polls cannot establish/rebase this clock or extend its freshness.
  function observationClock() {
    let epoch,
      anchor,
      lastPoll,
      revision = 0;
    return {
      update(nextEpoch, serverNow, sent, received) {
        if (epoch !== nextEpoch) {
          epoch = nextEpoch;
          anchor = undefined;
          lastPoll = undefined;
          revision++;
        }
        const rtt = received - sent;
        if (!Number.isFinite(serverNow) || !Number.isFinite(rtt) || rtt < 0 || rtt > 1000) return revision;
        const predicted = anchor && anchor.wall + received - anchor.mono;
        if (!anchor || predicted < serverNow - 250 || predicted > serverNow + rtt + 250) {
          anchor = { wall: serverNow + rtt / 2, mono: received };
          revision++;
        }
        lastPoll = received;
        return revision;
      },
      sample(mono) {
        return anchor && mono >= lastPoll && mono - lastPoll <= 3000 ? anchor.wall + mono - anchor.mono : undefined;
      },
    };
  }

  return {
    CLOCK_DISCONTINUITY_MS: DISCONTINUITY,
    CLOCK_WINDOW_MS: WINDOW,
    CLOCK_MAX_UNCERTAINTY_MS: MAX_UNCERTAINTY,
    clock,
    target,
    presentation,
    controlSignal,
    alarm,
    correction,
    jumpCorrection,
    bufferedAhead,
    nearEndBounds,
    readinessBuffered,
    observationClock,
    startDelay,
    START_DELAY,
  };
}

export const {
  CLOCK_DISCONTINUITY_MS,
  CLOCK_WINDOW_MS,
  CLOCK_MAX_UNCERTAINTY_MS,
  clock,
  target,
  presentation,
  controlSignal,
  alarm,
  correction,
  jumpCorrection,
  bufferedAhead,
  nearEndBounds,
  readinessBuffered,
  observationClock,
  startDelay,
  START_DELAY,
} = createTimingApi();
