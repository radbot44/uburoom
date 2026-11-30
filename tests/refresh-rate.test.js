'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

describe('UbuPlayer high-refresh frame pacing', () => {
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
