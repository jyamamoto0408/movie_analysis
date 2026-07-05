'use strict';

/**
 * Pure judgement logic for scene-change detection, split out of the in-page
 * eval() in capture.js so it can be unit tested with `node --test`.
 *
 * Algorithm (classic block-based shot-boundary detection, Nagasaka & Tanaka
 * style, layered on top of the existing canvas-sampling implementation):
 *
 * 1. The sampled frame is divided into a fixed GRID_COLS x GRID_ROWS grid of
 *    blocks. Each block has its own per-channel RGB histogram. Comparing the
 *    previous frame's per-block histograms against the current frame's via
 *    L1 distance localizes changes spatially, so handheld camera shake
 *    (small, uniform shifts) stays low on every block while an actual cut or
 *    pan changes many blocks at once.
 * 2. The per-frame score is not a plain average of block distances; it is
 *    the fraction of blocks whose L1 distance exceeds BLOCK_DIFF_THRESHOLD,
 *    scaled to 0-100. This way a person waving a hand in one corner (few
 *    blocks affected) does not trigger a false cut.
 * 3. The final "is this a scene change" decision uses an adaptive threshold:
 *    score >= max(absoluteFloor, ADAPTIVE_K * median(recentScores)). The
 *    recent-score window is a short (~2s) sliding window, so a handheld
 *    video's constantly-elevated baseline gets absorbed and only spikes
 *    above it are treated as cuts.
 * 4. After a scene-change capture, a cooldown period suppresses further
 *    scene-change detections, to avoid firing repeatedly during a
 *    fade/transition that spans multiple polls.
 */

const BLOCK_DIFF_THRESHOLD = 22;

/**
 * Computes the L1 distance between two normalized per-channel histograms
 * (each of length histBins * 3, channel-major: [R bins][G bins][B bins]).
 */
function histogramL1Distance(histogramA, histogramB, histBins) {
  let total = 0;
  const length = histBins * 3;
  for (let i = 0; i < length; i += 1) {
    total += Math.abs(histogramA[i] - histogramB[i]);
  }
  return total;
}

/**
 * Aggregates per-block histogram distances into a single 0-100 frame score:
 * the percentage of blocks whose L1 distance exceeds blockDiffThreshold.
 *
 * `blockHistograms` / `previousBlockHistograms` are flat arrays of
 * `blockCount` concatenated per-block histograms (each histBins * 3 long).
 * Returns 0 when there is no previous frame to compare against.
 */
function computeBlockDiffScore(blockHistograms, previousBlockHistograms, { blockCount, histBins, blockDiffThreshold = BLOCK_DIFF_THRESHOLD }) {
  if (!Array.isArray(previousBlockHistograms) || previousBlockHistograms.length !== blockHistograms.length) {
    return 0;
  }

  const histSize = histBins * 3;
  let changedBlocks = 0;

  for (let block = 0; block < blockCount; block += 1) {
    const offset = block * histSize;
    const blockHistogramA = blockHistograms.slice(offset, offset + histSize);
    const blockHistogramB = previousBlockHistograms.slice(offset, offset + histSize);
    // L1 distance over 3 channels, each summing to 1, ranges 0-6; scale to 0-100.
    const blockDistance = (histogramL1Distance(blockHistogramA, blockHistogramB, histBins) / 6) * 100;

    if (blockDistance >= blockDiffThreshold) {
      changedBlocks += 1;
    }
  }

  return (changedBlocks / blockCount) * 100;
}

/**
 * Returns the median of a numeric array (does not mutate the input).
 */
function median(values) {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Computes the adaptive scene-change threshold from a sliding window of
 * recent frame scores: max(absoluteFloor, k * median(recentScores)).
 */
function computeAdaptiveThreshold(recentScores, { absoluteFloor, k }) {
  return Math.max(absoluteFloor, k * median(recentScores));
}

/**
 * Decides whether the current frame score should be treated as a scene
 * change, given the adaptive threshold and cooldown state.
 *
 * `msSinceLastSceneChange` is Infinity (or any value >= cooldownMs) when
 * there has been no scene-change capture yet.
 */
function isSceneChange({ score, recentScores, absoluteFloor, k, msSinceLastSceneChange, cooldownMs }) {
  if (msSinceLastSceneChange < cooldownMs) {
    return false;
  }

  const threshold = computeAdaptiveThreshold(recentScores, { absoluteFloor, k });
  return score >= threshold;
}

module.exports = {
  BLOCK_DIFF_THRESHOLD,
  computeBlockDiffScore,
  computeAdaptiveThreshold,
  isSceneChange,
  median
};
