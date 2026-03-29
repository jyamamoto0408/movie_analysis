'use strict';

const fs = require('fs');
const {
  createRunDirectory,
  detectSite,
  getDefaultAutomationProfileDir,
  getChromeExecutablePath,
  getDefaultChromeUserDataDir,
  isDefaultChromeUserDataDir,
  loadEnvFile,
  normalizeTargetUrl,
  parseArgs,
  resolveChromeProfile
} = require('./utils');
const { runCapture } = require('./capture');

async function main() {
  try {
    loadEnvFile('.env');

    const { url: rawUrl, options } = parseArgs(process.argv.slice(2));
    const url = normalizeTargetUrl(rawUrl);
    const site = detectSite(url);

    options.profileDir = options.profileDir || getDefaultAutomationProfileDir();

    if (!fs.existsSync(options.profileDir)) {
      throw new Error(`Chrome profile directory does not exist: ${options.profileDir}`);
    }

    if (isDefaultChromeUserDataDir(options.profileDir)) {
      throw new Error(
        `The default Chrome User Data directory cannot be automated directly. Use a dedicated automation profile dir instead: ${getDefaultAutomationProfileDir()}`
      );
    }

    const profile = resolveChromeProfile(options.profileDir, options.profileName);

    const chromePath = getChromeExecutablePath();
    if (!fs.existsSync(chromePath)) {
      throw new Error(`Chrome executable was not found: ${chromePath}`);
    }

    let runDir = options.runDir;
    if (runDir) {
      fs.mkdirSync(runDir, { recursive: true });
    } else {
      fs.mkdirSync(options.out, { recursive: true });
      runDir = await createRunDirectory(options.out, site);
    }

    logBanner({ url, site, options, runDir, profile });

    const result = await runCapture({
      url,
      site,
      options,
      profile,
      runDir,
      chromePath
    });

    console.log(`Capture finished: ${result.stoppedReason}`);
    console.log(`Saved ${result.screenshots.length} screenshot(s) to ${runDir}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

function logBanner({ url, site, options, runDir, profile }) {
  const lines = [
    'movie2screen-shots',
    `site: ${site}`,
    `url: ${url}`,
    `output: ${runDir}`,
    `intervalSec: ${options.interval}`,
    `diffThreshold: ${options.diffThreshold}`,
    `pollMs: ${options.pollMs}`,
    `profileDir: ${options.profileDir}`,
    `profileName: ${profile.profileName}`
  ];

  if (options.maxDuration > 0) {
    lines.push(`maxDurationSec: ${options.maxDuration}`);
  }

  console.log(lines.join('\n'));
  console.log('Press Ctrl+C to stop if the page does not end cleanly.');
}

module.exports = {
  main
};

if (require.main === module) {
  main();
}
