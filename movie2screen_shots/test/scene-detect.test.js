'use strict';

const assert = require('assert');
const {
  computeBlockDiffScore,
  computeAdaptiveThreshold,
  isSceneChange,
  median
} = require('../src/scene-detect');

const HIST_BINS = 8;
const BLOCK_COUNT = 12;
const HIST_SIZE = HIST_BINS * 3;

/** Builds a flat block-histogram array where every block's R channel is concentrated in a single bin. */
function makeUniformBlockHistograms(rBinIndex) {
  const histograms = new Array(BLOCK_COUNT * HIST_SIZE).fill(0);
  for (let block = 0; block < BLOCK_COUNT; block += 1) {
    const offset = block * HIST_SIZE;
    histograms[offset + rBinIndex] = 1; // whole R channel mass in one bin
    histograms[offset + HIST_BINS] = 1; // whole G channel mass in bin 0
    histograms[offset + HIST_BINS * 2] = 1; // whole B channel mass in bin 0
  }
  return histograms;
}

/** Nudges a fraction of blocks' R histograms by shifting mass to an adjacent bin (simulates a big local change). */
function shiftBlocks(baseHistograms, blockIndices, shiftAmount) {
  const histograms = [...baseHistograms];
  for (const block of blockIndices) {
    const offset = block * HIST_SIZE;
    // Move `shiftAmount` of R-channel mass from bin 0 to bin 1.
    histograms[offset + 0] -= shiftAmount;
    histograms[offset + 1] += shiftAmount;
  }
  return histograms;
}

function testMinorChangeAcrossAllBlocksIsNotDetected() {
  // Handheld-shake scenario: every block shifts a tiny amount, well below the per-block threshold.
  const previous = makeUniformBlockHistograms(0);
  const current = shiftBlocks(previous, Array.from({ length: BLOCK_COUNT }, (_, i) => i), 0.02);

  const score = computeBlockDiffScore(current, previous, { blockCount: BLOCK_COUNT, histBins: HIST_BINS });
  assert.strictEqual(score, 0, 'no block should cross the per-block threshold on a tiny uniform shift');
}

function testMajorityBlockChangeIsDetectedAsCut() {
  // Cut scenario: 8 of 12 blocks change drastically (shift almost all R mass to the next bin).
  const previous = makeUniformBlockHistograms(0);
  const changedBlocks = [0, 1, 2, 3, 4, 5, 6, 7];
  const current = shiftBlocks(previous, changedBlocks, 0.9);

  const score = computeBlockDiffScore(current, previous, { blockCount: BLOCK_COUNT, histBins: HIST_BINS });
  assert.ok(score >= (changedBlocks.length / BLOCK_COUNT) * 100 - 1e-6, `expected high score, got ${score}`);

  // With a reasonably quiet recent baseline, this score should clear the adaptive threshold.
  const recentScores = [2, 3, 2, 4, 3];
  const detected = isSceneChange({
    score,
    recentScores,
    absoluteFloor: 18,
    k: 3,
    msSinceLastSceneChange: Infinity,
    cooldownMs: 1000
  });
  assert.strictEqual(detected, true, 'majority-block change should be detected as a scene change');
}

function testSpikeOnHighBaselineIsDetectedButBaselineIsNot() {
  // Handheld walking-shot scenario: baseline scores are elevated (~15) from constant motion,
  // but a single spike (a real cut) should still be detected while the steady baseline itself is not.
  const recentScores = [14, 16, 15, 15, 14, 16];
  const baselineScore = 15;
  const spikeScore = 70;

  const baselineDetected = isSceneChange({
    score: baselineScore,
    recentScores,
    absoluteFloor: 18,
    k: 3,
    msSinceLastSceneChange: Infinity,
    cooldownMs: 1000
  });
  assert.strictEqual(baselineDetected, false, 'steady handheld baseline should not itself be flagged');

  const spikeDetected = isSceneChange({
    score: spikeScore,
    recentScores,
    absoluteFloor: 18,
    k: 3,
    msSinceLastSceneChange: Infinity,
    cooldownMs: 1000
  });
  assert.strictEqual(spikeDetected, true, 'a spike well above k*median should be detected');
}

function testCooldownSuppressesReDetectionRightAfterACut() {
  const recentScores = [2, 2, 2];
  const highScore = 80;

  const detectedDuringCooldown = isSceneChange({
    score: highScore,
    recentScores,
    absoluteFloor: 18,
    k: 3,
    msSinceLastSceneChange: 400, // less than cooldownMs
    cooldownMs: 1000
  });
  assert.strictEqual(detectedDuringCooldown, false, 'a second cut-level score within the cooldown window must be suppressed');

  const detectedAfterCooldown = isSceneChange({
    score: highScore,
    recentScores,
    absoluteFloor: 18,
    k: 3,
    msSinceLastSceneChange: 1500, // past cooldownMs
    cooldownMs: 1000
  });
  assert.strictEqual(detectedAfterCooldown, true, 'once the cooldown elapses, a real cut-level score should be detected again');
}

function testAdaptiveThresholdUsesAbsoluteFloor() {
  // When the recent baseline is very quiet, the absolute floor should still apply.
  const threshold = computeAdaptiveThreshold([0, 0, 1], { absoluteFloor: 18, k: 3 });
  assert.strictEqual(threshold, 18);
}

function testMedianHelper() {
  assert.strictEqual(median([1, 2, 3]), 2);
  assert.strictEqual(median([1, 2, 3, 4]), 2.5);
  assert.strictEqual(median([]), 0);
}

const tests = [
  testMinorChangeAcrossAllBlocksIsNotDetected,
  testMajorityBlockChangeIsDetectedAsCut,
  testSpikeOnHighBaselineIsDetectedButBaselineIsNot,
  testCooldownSuppressesReDetectionRightAfterACut,
  testAdaptiveThresholdUsesAbsoluteFloor,
  testMedianHelper
];

for (const t of tests) {
  t();
}
console.log(`OK: ${tests.length} scene-detect test(s)`);
