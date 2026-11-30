'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

describe('refresh-rate detection, cadence advice, and high-refresh pacing', () => {
  it('estimates display Hz and content fps from noisy deltas while rejecting unstable input', async () => {
    const { estimateRateFromDeltas, STANDARD_DISPLAY_HZ, STANDARD_CONTENT_FPS } =
      await import('../web/refresh-rate.js');

    const deltas60 = Array.from({ length: 30 }, (_, i) => 16.667 + (i % 3 === 0 ? 0.15 : -0.1));
    deltas60.push(250, 0.5); // background pause & duplicate outlier
    assert.equal(estimateRateFromDeltas(deltas60, { standardRates: STANDARD_DISPLAY_HZ }), 60);

    const deltas144 = Array.from({ length: 30 }, () => 1000 / 144);
    assert.equal(estimateRateFromDeltas(deltas144, { standardRates: STANDARD_DISPLAY_HZ }), 144);

    const deltas23976 = Array.from({ length: 30 }, () => 1000 / 23.976);
    assert.equal(estimateRateFromDeltas(deltas23976, { standardRates: STANDARD_CONTENT_FPS }), 23.976);

    const unstable = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 8 : 30));
    assert.equal(estimateRateFromDeltas(unstable, { standardRates: STANDARD_DISPLAY_HZ }), undefined);
  });

  it('advises only when display refresh rate and content frame rate mismatch cadence', async () => {
    const { cadenceAssessment } = await import('../web/refresh-rate.js');

    // Clean integer multiples: no hint.
    for (const [hz, fps] of [
      [24, 23.976],
      [48, 24],
      [120, 23.976],
      [144, 24],
      [240, 23.976],
      [50, 25],
      [60, 29.97],
      [120, 60],
    ]) {
      assert.equal(cadenceAssessment(hz, fps).match, true, `expected ${fps}fps on ${hz}Hz to match`);
    }

    // 24p on 60 Hz: suggest 24 Hz or 120 Hz.
    const mismatch60 = cadenceAssessment(60, 23.976);
    assert.equal(mismatch60.match, false);
    assert.equal(mismatch60.key, '24@60');
    assert.deepEqual(mismatch60.suggestedHz, [24, 120]);
    assert.match(mismatch60.hint, /24 Hz or 120 Hz/);

    // 24p on 165 Hz: suggest 120 Hz or 144 Hz.
    const mismatch165 = cadenceAssessment(165, 24);
    assert.equal(mismatch165.match, false);
    assert.deepEqual(mismatch165.suggestedHz, [120, 144]);

    // 25p on 60 Hz: suggest 50 Hz or 100 Hz.
    const mismatchPal = cadenceAssessment(60, 25);
    assert.equal(mismatchPal.match, false);
    assert.deepEqual(mismatchPal.suggestedHz, [50, 100]);
  });

  it('nearestVsyncShouldPresent locks 24p to exact 5-vblank (120 Hz) and 6-vblank (144 Hz) cadences', async () => {
    const { nearestVsyncShouldPresent } = await import('../web/refresh-rate.js');

    for (const [displayHz, expectedVblanks] of [
      [120, 5],
      [144, 6],
    ]) {
      const displayFrameSec = 1 / displayHz;
      const contentFrameSec = 1 / 24;
      let nextFrameIdx = 0;
      const presentedAtVblank = [];
      for (let vblank = 0; vblank < displayHz; vblank++) {
        const mediaNow = vblank * displayFrameSec;
        const pts = nextFrameIdx * contentFrameSec;
        if (nearestVsyncShouldPresent({ leadSec: pts - mediaNow, displayFrameSec, clockRate: 1 })) {
          presentedAtVblank.push(vblank);
          nextFrameIdx++;
        }
      }
      for (let i = 1; i < presentedAtVblank.length; i++) {
        assert.equal(
          presentedAtVblank[i] - presentedAtVblank[i - 1],
          expectedVblanks,
          `expected ${expectedVblanks} vblanks between frames at ${displayHz} Hz`,
        );
      }
    }
  });
});
