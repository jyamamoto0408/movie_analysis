'use strict';

const assert = require('assert');
const path = require('path');
const { detectSite, normalizeTargetUrl, parseArgs } = require('../src/utils');

function testParseArgsRunDir() {
  const runDir = path.join('C:', 'work', 'screens');
  const r = parseArgs([
    'https://www.youtube.com/watch?v=test',
    '--run-dir',
    runDir,
    '--max-duration',
    '0'
  ]);
  assert.strictEqual(r.url, 'https://www.youtube.com/watch?v=test');
  assert.ok(r.options.runDir.endsWith(path.join('work', 'screens')));
  assert.strictEqual(r.options.maxDuration, 0);
}

function testDetectSite() {
  assert.strictEqual(detectSite('https://www.youtube.com/watch?v=1'), 'youtube');
  assert.strictEqual(detectSite('https://youtu.be/abc'), 'youtube');
  assert.strictEqual(detectSite('https://www.instagram.com/reel/xyz/'), 'instagram');
}

function testNormalizeInstagramReelsPath() {
  const out = normalizeTargetUrl('https://www.instagram.com/reels/abc/');
  assert.ok(out.includes('/reel/'));
}

const tests = [testParseArgsRunDir, testDetectSite, testNormalizeInstagramReelsPath];
for (const t of tests) {
  t();
}
console.log(`OK: ${tests.length} utils test(s)`);
