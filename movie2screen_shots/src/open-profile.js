'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
  getChromeExecutablePath,
  getDefaultAutomationProfileDir,
  loadEnvFile
} = require('./utils');

function main() {
  loadEnvFile('.env');

  const { options } = parseArgsForProfileOpen(process.argv.slice(2));
  const chromePath = getChromeExecutablePath();

  if (!fs.existsSync(chromePath)) {
    throw new Error(`Chrome executable was not found: ${chromePath}`);
  }

  const profileDir = options.profileDir || getDefaultAutomationProfileDir();
  fs.mkdirSync(profileDir, { recursive: true });

  const child = spawn(chromePath, [
    `--user-data-dir=${profileDir}`,
    'https://www.instagram.com/'
  ], {
    detached: true,
    stdio: 'ignore'
  });

  child.unref();

  console.log(`Opened Chrome with automation profile dir: ${profileDir}`);
  console.log('Log into Instagram and YouTube in that Chrome window, then close it.');
}

function parseArgsForProfileOpen(argv) {
  const options = {
    profileDir: process.env.MOVIE2SCREEN_PROFILE_DIR
      ? path.resolve(process.cwd(), process.env.MOVIE2SCREEN_PROFILE_DIR)
      : null
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token !== '--profile-dir') {
      continue;
    }

    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error('Missing value for --profile-dir');
    }

    options.profileDir = path.resolve(process.cwd(), value);
    index += 1;
  }

  return { options };
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
