'use strict';
const { DashGeneration } = require('../../server/sources/youtube/dash');
const { setTimeout: delay } = require('node:timers/promises');

// The rate estimator needs two samples after index discovery. Only advance
// the two ingest clocks when the actual disk observer has seen both writes.
// All request deadlines and the test timeout continue to use real time.
function dashProgress(t, ends) {
  const steps = ends.map(end => ({ end, observed: Promise.withResolvers() }));
  let phase = 0;
  const measure = DashGeneration.prototype.measure;
  t.mock.method(DashGeneration.prototype, 'measure', async function () {
    const total = await measure.call(this);
    const step = steps[phase];
    if (
      step &&
      Object.entries(this.tracks).every(
        ([kind, track]) => track.tracker && track.file.contiguousBytes >= step.end[kind],
      )
    ) {
      phase++;
      for (const { tracker } of Object.values(this.tracks)) {
        const next = tracker.sampleAt + 1100;
        tracker.now = () => next;
      }
      step.observed.resolve();
    }
    return total;
  });
  return async (kind, file, data, signal) => {
    const timeout = delay(10000, undefined, { signal, ref: false }).then(() => {
      throw new Error('DASH fixture progress was not observed');
    });
    let offset = 0;
    for (const step of steps) {
      await require('node:fs/promises').appendFile(file, data.subarray(offset, step.end[kind]));
      offset = step.end[kind];
      await Promise.race([step.observed.promise, timeout]);
    }
    return offset;
  };
}
module.exports = { dashProgress };
