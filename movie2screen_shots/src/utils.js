'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

function parseArgs(argv) {
  const options = {
    out: resolveEnvPath('MOVIE2SCREEN_OUT') || path.resolve(process.cwd(), 'captures'),
    runDir: null,
    interval: resolveEnvNumber('MOVIE2SCREEN_INTERVAL', 5),
    diffThreshold: resolveEnvNumber('MOVIE2SCREEN_DIFF_THRESHOLD', 18),
    pollMs: resolveEnvInteger('MOVIE2SCREEN_POLL_MS', 400),
    profileDir: resolveEnvPath('MOVIE2SCREEN_PROFILE_DIR'),
    profileName: resolveEnvString('MOVIE2SCREEN_PROFILE_NAME'),
    maxDuration: resolveEnvNumber('MOVIE2SCREEN_MAX_DURATION', 0, true)
  };

  let url = null;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      if (url) {
        throw new Error(`Unexpected positional argument: ${token}`);
      }

      url = token;
      continue;
    }

    const name = token.slice(2);
    const value = argv[index + 1];

    if (value == null || value.startsWith('--')) {
      throw new Error(`Missing value for --${name}`);
    }

    index += 1;

    switch (name) {
      case 'out':
        options.out = path.resolve(process.cwd(), value);
        break;
      case 'run-dir':
        options.runDir = path.resolve(process.cwd(), value);
        break;
      case 'interval':
        options.interval = parsePositiveNumber(value, '--interval');
        break;
      case 'diff-threshold':
        options.diffThreshold = parsePositiveNumber(value, '--diff-threshold');
        break;
      case 'poll-ms':
        options.pollMs = parsePositiveInteger(value, '--poll-ms');
        break;
      case 'profile-dir':
        options.profileDir = path.resolve(value);
        break;
      case 'profile-name':
        options.profileName = value;
        break;
      case 'max-duration':
        options.maxDuration = parsePositiveNumber(value, '--max-duration', true);
        break;
      default:
        throw new Error(`Unknown option: --${name}`);
    }
  }

  if (!url) {
    throw new Error('URL is required.');
  }

  return {
    url,
    options
  };
}

function parsePositiveNumber(rawValue, flagName, allowZero = false) {
  const parsed = Number(rawValue);

  if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed === 0)) {
    throw new Error(`${flagName} must be ${allowZero ? '0 or greater' : 'greater than 0'}.`);
  }

  return parsed;
}

function parsePositiveInteger(rawValue, flagName) {
  const parsed = Number(rawValue);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flagName} must be a positive integer.`);
  }

  return parsed;
}

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) {
    return;
  }

  const raw = fs.readFileSync(envPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    let value = trimmed.slice(separatorIndex + 1).trim();

    if (!key) {
      continue;
    }

    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function resolveEnvString(key) {
  const value = process.env[key];
  return value && value.length > 0 ? value : null;
}

function resolveEnvPath(key) {
  const value = resolveEnvString(key);
  return value ? path.resolve(process.cwd(), value) : null;
}

function resolveEnvNumber(key, fallback, allowZero = false) {
  const value = resolveEnvString(key);
  if (!value) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed === 0)) {
    return fallback;
  }

  return parsed;
}

function resolveEnvInteger(key, fallback) {
  const value = resolveEnvString(key);
  if (!value) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}

function detectSite(url) {
  const host = new URL(url).hostname.toLowerCase();

  if (host.includes('youtube.com') || host === 'youtu.be') {
    return 'youtube';
  }

  if (host.includes('instagram.com')) {
    return 'instagram';
  }

  throw new Error(`Unsupported URL host: ${host}. Supported sites are YouTube and Instagram.`);
}

function normalizeTargetUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();

  if (host.includes('instagram.com') && parsed.pathname.startsWith('/reels/')) {
    parsed.pathname = parsed.pathname.replace('/reels/', '/reel/');
  }

  return parsed.toString();
}

function getDefaultChromeUserDataDir() {
  const localAppData = process.env.LOCALAPPDATA;

  if (!localAppData) {
    throw new Error('LOCALAPPDATA is not set. Use --profile-dir to specify the Chrome user data directory.');
  }

  return path.join(localAppData, 'Google', 'Chrome', 'User Data');
}

function getDefaultAutomationProfileDir() {
  const localAppData = process.env.LOCALAPPDATA;

  if (!localAppData) {
    throw new Error('LOCALAPPDATA is not set. Set MOVIE2SCREEN_PROFILE_DIR in .env.');
  }

  return path.join(localAppData, 'movie2screen-shots', 'chrome-profile');
}

function getChromeExecutablePath() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];

  return candidates[0];
}

function isDefaultChromeUserDataDir(targetPath) {
  return normalizePath(targetPath) === normalizePath(getDefaultChromeUserDataDir());
}

function normalizePath(targetPath) {
  return path.resolve(targetPath).replace(/\//g, '\\').toLowerCase();
}

function resolveChromeProfile(profileDir, explicitProfileName = null) {
  const localStatePath = path.join(profileDir, 'Local State');
  const preferencesPath = path.join(profileDir, 'Preferences');

  if (fs.existsSync(localStatePath)) {
    const profileName = pickProfileDirectory(profileDir, explicitProfileName);
    return {
      userDataDir: profileDir,
      profileName
    };
  }

  if (fs.existsSync(preferencesPath)) {
    return {
      userDataDir: path.dirname(profileDir),
      profileName: path.basename(profileDir)
    };
  }

  throw new Error(`Could not resolve a Chrome profile from: ${profileDir}`);
}

function pickProfileDirectory(userDataDir, explicitProfileName = null) {
  if (explicitProfileName) {
    const explicitPath = path.join(userDataDir, explicitProfileName);
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Chrome profile was not found: ${explicitProfileName}`);
    }

    return explicitProfileName;
  }

  const localStateProfile = readLastUsedProfile(userDataDir);
  if (localStateProfile && fs.existsSync(path.join(userDataDir, localStateProfile))) {
    return localStateProfile;
  }

  const candidates = ['Default', 'Profile 1', 'Profile 2', 'Profile 3', 'Profile 4'];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(userDataDir, candidate))) {
      return candidate;
    }
  }

  const entries = fs.readdirSync(userDataDir, { withFileTypes: true });
  const dynamicCandidate = entries.find((entry) => entry.isDirectory() && /^Profile \d+$/.test(entry.name));

  if (dynamicCandidate) {
    return dynamicCandidate.name;
  }

  throw new Error(`No Chrome profile directory was found under: ${userDataDir}`);
}

function readLastUsedProfile(userDataDir) {
  try {
    const raw = fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8');
    const parsed = JSON.parse(raw);
    const lastUsed = parsed?.profile?.last_used;

    return typeof lastUsed === 'string' && lastUsed.length > 0 ? lastUsed : null;
  } catch (error) {
    return null;
  }
}

function formatTimestampForDir(date) {
  const pad = (value) => String(value).padStart(2, '0');

  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('') + '-' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('');
}

async function createRunDirectory(rootDir, site) {
  const stamp = formatTimestampForDir(new Date());
  const runDir = path.join(rootDir, `${stamp}-${site}`);
  await fsp.mkdir(runDir, { recursive: true });
  return runDir;
}

function buildIndexDocument({ url, site, startedAt, options, screenshots, stoppedReason }) {
  return {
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
      maxDurationSec: options.maxDuration
    },
    screenshots
  };
}

module.exports = {
  buildIndexDocument,
  createRunDirectory,
  detectSite,
  normalizeTargetUrl,
  getDefaultAutomationProfileDir,
  getChromeExecutablePath,
  getDefaultChromeUserDataDir,
  isDefaultChromeUserDataDir,
  loadEnvFile,
  parseArgs,
  resolveChromeProfile
};
