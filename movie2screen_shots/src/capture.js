'use strict';

const fs = require('fs/promises');
const path = require('path');
const { chromium } = require('playwright');
const { computeBlockDiffScore, isSceneChange, BLOCK_DIFF_THRESHOLD } = require('./scene-detect');

const VIDEO_READY_TIMEOUT_MS = 45000;
const PROGRESS_STALL_TIMEOUT_MS = 8000;
const PROGRESS_EPSILON_SEC = 0.2;

/** Per-channel RGB histogram bins (8 each) computed per block; normalized so each channel sums to 1. */
const HIST_BINS = 8;
const HIST_BIN_WIDTH = 256 / HIST_BINS;

/** Frame is split into GRID_COLS x GRID_ROWS blocks for spatially-localized histogram comparison. */
const GRID_COLS = 3;
const GRID_ROWS = 4;
const BLOCK_COUNT = GRID_COLS * GRID_ROWS;

/** Adaptive threshold: scene-change score must reach max(absoluteFloor, ADAPTIVE_K * recent median). */
const ADAPTIVE_K = 3;

/** Sliding window of recent frame scores used to estimate the handheld-motion baseline (~2s at 400ms poll). */
const SCORE_WINDOW_SEC = 2;

/** Minimum time after a scene-change capture before another one can fire, to avoid multi-firing on transitions. */
const COOLDOWN_SEC = 1;

async function runCapture({ url, site, options, profile, runDir, chromePath }) {
  const context = await chromium.launchPersistentContext(profile.userDataDir, {
    executablePath: chromePath,
    headless: false,
    viewport: { width: 1440, height: 900 },
    args: [
      '--disable-blink-features=AutomationControlled',
      '--start-maximized',
      `--profile-directory=${profile.profileName}`
    ]
  });

  // Reuse an existing tab when possible so the visible foreground tab is the one we drive.
  let page = context.pages()[0];
  if (!page) {
    page = await context.newPage();
  }
  await page.bringToFront();

  const screenshots = [];
  const startedAt = new Date().toISOString();
  let stopRequested = false;
  let stoppedReason = 'unknown';
  let indexWritten = false;

  const writeIndex = async () => {
    if (indexWritten) {
      return;
    }

    indexWritten = true;
    const payload = {
      url,
      site,
      startedAt,
      stoppedReason,
      captureConfig: {
        intervalSec: options.interval,
        diffThreshold: options.diffThreshold,
        sceneChangeMetric: 'block_rgb_histogram_l1_adaptive',
        pollMs: options.pollMs,
        profileDir: options.profileDir,
        profileName: profile.profileName,
        maxDurationSec: options.maxDuration
      },
      screenshots
    };

    await fs.writeFile(path.join(runDir, 'index.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  };

  const shutdown = async (reason) => {
    stopRequested = true;
    stoppedReason = reason;

    try {
      await writeIndex();
    } finally {
      await context.close();
    }
  };

  const sigintHandler = async () => {
    process.off('SIGINT', sigintHandler);
    await shutdown('interrupted');
    process.exit(130);
  };

  process.on('SIGINT', sigintHandler);

  try {
    console.log(`Navigating to target page: ${url}`);
    await navigateToTargetPage(page, url);
    await closeOtherTabs(context, page);
    await waitForTargetVideo(page, site);
    await ensurePlaying(page, site);
    await waitForPlaybackStart(page, site);

    const captureLoopResult = await monitorAndCapture({
      page,
      site,
      options,
      runDir,
      screenshots
    });

    stoppedReason = captureLoopResult.stoppedReason;
    await writeIndex();
  } catch (error) {
    stoppedReason = 'error';
    await writeIndex();
    throw error;
  } finally {
    process.off('SIGINT', sigintHandler);
    if (!stopRequested) {
      await context.close();
    }
  }

  return {
    runDir,
    screenshots,
    stoppedReason
  };
}

async function navigateToTargetPage(page, targetUrl) {
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (error) {
    console.warn(`Primary navigation failed: ${error.message}`);
  }

  let currentUrl = page.url();
  if (isBlankUrl(currentUrl)) {
    console.warn('Current page is still blank. Retrying with location.href fallback.');
    await page.evaluate((url) => {
      window.location.href = url;
    }, targetUrl);

    await page.waitForTimeout(1500);
    currentUrl = page.url();
  }

  if (isBlankUrl(currentUrl)) {
    throw new Error(`Could not navigate away from blank page. Current URL: ${currentUrl}`);
  }

  console.log(`Current page after navigation: ${currentUrl}`);
}

function isBlankUrl(url) {
  return !url || url === 'about:blank' || url.startsWith('chrome://newtab');
}

async function closeOtherTabs(context, keepPage) {
  const pages = context.pages();
  await Promise.all(pages.map(async (candidate) => {
    if (candidate === keepPage) {
      return;
    }

    try {
      await candidate.close({ runBeforeUnload: false });
    } catch (error) {
      // Ignore tabs that are already closing.
    }
  }));
}

async function waitForTargetVideo(page, site) {
  const selector = site === 'youtube' ? 'video.html5-main-video, video' : 'main video, article video, video';

  await page.waitForFunction(
    ({ cssSelector }) => {
      const candidate = document.querySelector(cssSelector);
      if (!candidate) {
        return false;
      }

      const rect = candidate.getBoundingClientRect();
      return rect.width > 40 && rect.height > 40;
    },
    { cssSelector: selector },
    { timeout: VIDEO_READY_TIMEOUT_MS }
  );
}

async function ensurePlaying(page, site) {
  await page.evaluate(async ({ currentSite }) => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const pickVideo = () => {
      const selectors = currentSite === 'youtube'
        ? ['video.html5-main-video', 'video']
        : ['main video', 'article video', 'video'];

      for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (element instanceof HTMLVideoElement) {
          return element;
        }
      }

      return null;
    };

    const video = pickVideo();
    if (!video) {
      throw new Error('Video element was not found.');
    }

    video.muted = true;
    video.playsInline = true;

    const attempts = [];

    attempts.push(async () => {
      await video.play();
    });

    attempts.push(async () => {
      video.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await video.play();
    });

    attempts.push(async () => {
      const playButtonSelectors = currentSite === 'youtube'
        ? ['.ytp-play-button']
        : [
            'button[aria-label="Play"]',
            'button[aria-label="再生"]',
            'button',
            'svg[aria-label="Play"]'
          ];

      let playButton = null;
      for (const selector of playButtonSelectors) {
        const candidate = document.querySelector(selector);
        if (candidate) {
          playButton = candidate;
          break;
        }
      }

      if (playButton instanceof HTMLElement) {
        playButton.click();
        await wait(250);
      } else if (playButton instanceof SVGElement && playButton.parentElement instanceof HTMLElement) {
        playButton.parentElement.click();
        await wait(250);
      }

      await video.play();
    });

    for (const attempt of attempts) {
      try {
        await attempt();
        if (!video.paused) {
          return;
        }
      } catch (error) {
        // Try the next fallback.
      }
    }
  }, { currentSite: site });
}

async function waitForPlaybackStart(page, site) {
  await page.waitForFunction(
    ({ currentSite }) => {
      const selectors = currentSite === 'youtube'
        ? ['video.html5-main-video', 'video']
        : ['main video', 'article video', 'video'];

      for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (!(element instanceof HTMLVideoElement)) {
          continue;
        }

        return !element.paused && element.currentTime > 0;
      }

      return false;
    },
    { currentSite: site },
    { timeout: VIDEO_READY_TIMEOUT_MS }
  );
}

async function monitorAndCapture({ page, site, options, runDir, screenshots }) {
  let captureCount = 0;
  let lastSavedAtMs = 0;
  let lastSceneChangeAtMs = -Infinity;
  let lastProgressAtMs = Date.now();
  let lastVideoTimeSec = 0;
  const startedAtMs = Date.now();
  let previousBlockHistograms = null;

  // Sliding window of recent frame scores, used to estimate the handheld-motion baseline for the adaptive threshold.
  const scoreWindow = [];
  const scoreWindowMaxLength = Math.max(1, Math.ceil((SCORE_WINDOW_SEC * 1000) / options.pollMs));

  while (true) {
    const snapshot = await sampleVideoFrame(page, site, previousBlockHistograms);

    if (!snapshot.found) {
      throw new Error('Video element disappeared before capture completed.');
    }

    const nowMs = Date.now();
    const shouldStopForDuration = options.maxDuration > 0 && ((nowMs - startedAtMs) / 1000) >= options.maxDuration;

    if (snapshot.videoTimeSec > lastVideoTimeSec + PROGRESS_EPSILON_SEC) {
      lastProgressAtMs = nowMs;
      lastVideoTimeSec = snapshot.videoTimeSec;
    }

    let reason = null;
    if (captureCount === 0) {
      reason = 'initial';
    } else {
      const sceneChangeDetected = isSceneChange({
        score: snapshot.diffScore,
        recentScores: scoreWindow,
        absoluteFloor: options.diffThreshold,
        k: ADAPTIVE_K,
        msSinceLastSceneChange: nowMs - lastSceneChangeAtMs,
        cooldownMs: COOLDOWN_SEC * 1000
      });

      const elapsedSinceSaveSec = (nowMs - lastSavedAtMs) / 1000;
      if (sceneChangeDetected) {
        reason = 'scene_change';
      } else if (elapsedSinceSaveSec >= options.interval) {
        reason = 'interval';
      }
    }

    // The score window reflects the running baseline, so it is updated before the reason is decided
    // for the *next* iteration but after this frame's own decision (comparisons must not include themselves).
    scoreWindow.push(snapshot.diffScore);
    if (scoreWindow.length > scoreWindowMaxLength) {
      scoreWindow.shift();
    }

    if (reason) {
      captureCount += 1;
      const fileName = `${String(captureCount).padStart(4, '0')}.png`;
      await captureVideoScreenshot(page, snapshot.boundingBox, path.join(runDir, fileName));
      screenshots.push({
        file: fileName,
        elapsedSec: round((nowMs - startedAtMs) / 1000),
        videoTimeSec: round(snapshot.videoTimeSec),
        reason,
        diffScore: round(snapshot.diffScore),
        capturedAt: new Date(nowMs).toISOString()
      });
      lastSavedAtMs = nowMs;

      if (reason === 'scene_change') {
        lastSceneChangeAtMs = nowMs;
      }
    }

    previousBlockHistograms = snapshot.blockHistograms;

    if (snapshot.ended) {
      return { stoppedReason: 'video_ended' };
    }

    if (shouldStopForDuration) {
      return { stoppedReason: 'max_duration_reached' };
    }

    if (nowMs - lastProgressAtMs >= PROGRESS_STALL_TIMEOUT_MS) {
      return { stoppedReason: 'playback_stalled' };
    }

    await page.waitForTimeout(options.pollMs);
  }
}

async function sampleVideoFrame(page, site, previousBlockHistograms) {
  const snapshot = await page.evaluate(
    ({ siteName, binCount, binWidth, gridCols, gridRows }) => {
      const selectors = siteName === 'youtube'
        ? ['video.html5-main-video', 'video']
        : ['main video', 'article video', 'video'];

      let video = null;
      for (const selector of selectors) {
        const candidate = document.querySelector(selector);
        if (candidate instanceof HTMLVideoElement) {
          video = candidate;
          break;
        }
      }

      if (!video) {
        return { found: false };
      }

      const rect = video.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));

      // Sample at a fixed grid-friendly resolution (64x64) regardless of the video's aspect ratio,
      // so block boundaries land on whole-pixel columns/rows for both landscape and vertical (Reels) video.
      const sampleWidth = 64;
      const sampleHeight = 64;

      let canvas = window.__movie2screenCanvas;
      if (!(canvas instanceof HTMLCanvasElement)) {
        canvas = document.createElement('canvas');
        window.__movie2screenCanvas = canvas;
      }

      canvas.width = sampleWidth;
      canvas.height = sampleHeight;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(video, 0, 0, sampleWidth, sampleHeight);
      const imageData = context.getImageData(0, 0, sampleWidth, sampleHeight).data;

      const blockWidth = sampleWidth / gridCols;
      const blockHeight = sampleHeight / gridRows;
      const blockCount = gridCols * gridRows;
      const histSize = binCount * 3;
      const blockHistograms = new Array(blockCount * histSize).fill(0);
      const blockPixelCounts = new Array(blockCount).fill(0);

      for (let y = 0; y < sampleHeight; y += 1) {
        const blockRow = Math.min(gridRows - 1, Math.floor(y / blockHeight));
        for (let x = 0; x < sampleWidth; x += 1) {
          const blockCol = Math.min(gridCols - 1, Math.floor(x / blockWidth));
          const blockIndex = blockRow * gridCols + blockCol;
          const pixelIndex = (y * sampleWidth + x) * 4;

          const r = imageData[pixelIndex];
          const g = imageData[pixelIndex + 1];
          const b = imageData[pixelIndex + 2];
          const rBin = Math.min(binCount - 1, Math.floor(r / binWidth));
          const gBin = Math.min(binCount - 1, Math.floor(g / binWidth));
          const bBin = Math.min(binCount - 1, Math.floor(b / binWidth));

          const blockOffset = blockIndex * histSize;
          blockHistograms[blockOffset + rBin] += 1;
          blockHistograms[blockOffset + binCount + gBin] += 1;
          blockHistograms[blockOffset + binCount * 2 + bBin] += 1;
          blockPixelCounts[blockIndex] += 1;
        }
      }

      for (let blockIndex = 0; blockIndex < blockCount; blockIndex += 1) {
        const blockOffset = blockIndex * histSize;
        const pixelCount = blockPixelCounts[blockIndex] || 1;
        for (let bin = 0; bin < histSize; bin += 1) {
          blockHistograms[blockOffset + bin] /= pixelCount;
        }
      }

      return {
        found: true,
        ended: video.ended,
        paused: video.paused,
        videoTimeSec: video.currentTime || 0,
        blockHistograms: Array.from(blockHistograms),
        boundingBox: {
          x: Math.max(0, rect.x),
          y: Math.max(0, rect.y),
          width,
          height
        }
      };
    },
    {
      siteName: site,
      binCount: HIST_BINS,
      binWidth: HIST_BIN_WIDTH,
      gridCols: GRID_COLS,
      gridRows: GRID_ROWS
    }
  );

  if (!snapshot.found) {
    return snapshot;
  }

  snapshot.diffScore = computeBlockDiffScore(snapshot.blockHistograms, previousBlockHistograms, {
    blockCount: BLOCK_COUNT,
    histBins: HIST_BINS,
    blockDiffThreshold: BLOCK_DIFF_THRESHOLD
  });

  return snapshot;
}

async function captureVideoScreenshot(page, boundingBox, destinationPath) {
  const clip = {
    x: Math.max(0, boundingBox.x),
    y: Math.max(0, boundingBox.y),
    width: Math.max(1, boundingBox.width),
    height: Math.max(1, boundingBox.height)
  };

  await page.screenshot({
    path: destinationPath,
    clip
  });
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

module.exports = {
  runCapture
};
