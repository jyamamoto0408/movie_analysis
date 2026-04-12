'use strict';

const fs = require('fs/promises');
const path = require('path');
const { chromium } = require('playwright');

const VIDEO_READY_TIMEOUT_MS = 45000;
const PROGRESS_STALL_TIMEOUT_MS = 8000;
const PROGRESS_EPSILON_SEC = 0.2;

/** Per-channel RGB histogram bins (16 each); normalized so each channel sums to 1. */
const HIST_BINS = 16;
const HIST_BIN_WIDTH = 256 / HIST_BINS;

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
        sceneChangeMetric: 'rgb_histogram_l1',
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
  let lastProgressAtMs = Date.now();
  let lastVideoTimeSec = 0;
  const startedAtMs = Date.now();
  let previousHistogram = null;

  while (true) {
    const snapshot = await sampleVideoFrame(page, site, previousHistogram);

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
      const elapsedSinceSaveSec = (nowMs - lastSavedAtMs) / 1000;
      if (snapshot.diffScore >= options.diffThreshold) {
        reason = 'scene_change';
      } else if (elapsedSinceSaveSec >= options.interval) {
        reason = 'interval';
      }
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
    }

    previousHistogram = snapshot.histogram;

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

async function sampleVideoFrame(page, site, previousHistogram) {
  return page.evaluate(
    ({ siteName, lastHistogram, binCount, binWidth }) => {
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

      const sampleWidth = Math.min(48, Math.max(8, Math.floor(width / 12)));
      const sampleHeight = Math.min(27, Math.max(8, Math.floor(height / 12)));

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
      const pixelCount = sampleWidth * sampleHeight;
      const histSize = binCount * 3;
      const histogram = new Array(histSize).fill(0);

      for (let index = 0; index < imageData.length; index += 4) {
        const r = imageData[index];
        const g = imageData[index + 1];
        const b = imageData[index + 2];
        const rBin = Math.min(binCount - 1, Math.floor(r / binWidth));
        const gBin = Math.min(binCount - 1, Math.floor(g / binWidth));
        const bBin = Math.min(binCount - 1, Math.floor(b / binWidth));
        histogram[rBin] += 1;
        histogram[binCount + gBin] += 1;
        histogram[binCount * 2 + bBin] += 1;
      }

      for (let channel = 0; channel < 3; channel += 1) {
        const offset = channel * binCount;
        for (let b = 0; b < binCount; b += 1) {
          histogram[offset + b] /= pixelCount;
        }
      }

      let diffScore = 0;
      if (Array.isArray(lastHistogram) && lastHistogram.length === histSize) {
        let l1R = 0;
        let l1G = 0;
        let l1B = 0;
        for (let b = 0; b < binCount; b += 1) {
          l1R += Math.abs(histogram[b] - lastHistogram[b]);
          l1G += Math.abs(histogram[binCount + b] - lastHistogram[binCount + b]);
          l1B += Math.abs(histogram[binCount * 2 + b] - lastHistogram[binCount * 2 + b]);
        }

        diffScore = ((l1R + l1G + l1B) / 6) * 100;
      }

      return {
        found: true,
        ended: video.ended,
        paused: video.paused,
        videoTimeSec: video.currentTime || 0,
        diffScore,
        histogram: Array.from(histogram),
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
      lastHistogram: previousHistogram,
      binCount: HIST_BINS,
      binWidth: HIST_BIN_WIDTH
    }
  );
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
