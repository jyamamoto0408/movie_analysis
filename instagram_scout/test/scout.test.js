'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseArgs, parseJapaneseNumber, loadAnalyzed, addAnalyzed } = require('../scout');

// ---------------------------------------------------------------------------
// parseJapaneseNumber
// ---------------------------------------------------------------------------

function testParseJapaneseNumber_man() {
  assert.strictEqual(parseJapaneseNumber('1.2万'), 12000);
  assert.strictEqual(parseJapaneseNumber('12.3万'), 123000);
  assert.strictEqual(parseJapaneseNumber('10万'), 100000);
}

function testParseJapaneseNumber_oku() {
  assert.strictEqual(parseJapaneseNumber('1億'), 100000000);
  assert.strictEqual(parseJapaneseNumber('1.5億'), 150000000);
}

function testParseJapaneseNumber_comma() {
  assert.strictEqual(parseJapaneseNumber('1,234'), 1234);
  assert.strictEqual(parseJapaneseNumber('12,345,678'), 12345678);
}

function testParseJapaneseNumber_plain() {
  assert.strictEqual(parseJapaneseNumber('156'), 156);
  assert.strictEqual(parseJapaneseNumber('0'), 0);
}

function testParseJapaneseNumber_K() {
  assert.strictEqual(parseJapaneseNumber('2.5K'), 2500);
  assert.strictEqual(parseJapaneseNumber('10k'), 10000);
}

function testParseJapaneseNumber_M() {
  assert.strictEqual(parseJapaneseNumber('1.2M'), 1200000);
  assert.strictEqual(parseJapaneseNumber('3m'), 3000000);
}

function testParseJapaneseNumber_empty() {
  assert.strictEqual(parseJapaneseNumber(''), 0);
  assert.strictEqual(parseJapaneseNumber(null), 0);
  assert.strictEqual(parseJapaneseNumber(undefined), 0);
}

function testParseJapaneseNumber_invalid() {
  assert.strictEqual(parseJapaneseNumber('abc'), 0);
  assert.strictEqual(parseJapaneseNumber('---'), 0);
}

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

function testParseArgs_usernameOnly() {
  const result = parseArgs(['testuser']);
  assert.strictEqual(result.username, 'testuser');
  assert.strictEqual(result.maxReels, 30);
  assert.strictEqual(result.viralRatio, 10);
}

function testParseArgs_withOptions() {
  const result = parseArgs(['myaccount', '--max-reels', '15', '--viral-ratio', '5']);
  assert.strictEqual(result.username, 'myaccount');
  assert.strictEqual(result.maxReels, 15);
  assert.strictEqual(result.viralRatio, 5);
}

function testParseArgs_noUsernameThrows() {
  assert.throws(() => parseArgs([]), /ユーザー名/);
}

function testParseArgs_unknownOptionThrows() {
  assert.throws(() => parseArgs(['user', '--foo', 'bar']), /不明なオプション/);
}

function testParseArgs_invalidMaxReelsThrows() {
  assert.throws(() => parseArgs(['user', '--max-reels', '0']), /正の整数/);
  assert.throws(() => parseArgs(['user', '--max-reels', 'abc']), /正の整数/);
}

function testParseArgs_invalidViralRatioThrows() {
  assert.throws(() => parseArgs(['user', '--viral-ratio', '-1']), /正の数値/);
}

// ---------------------------------------------------------------------------
// loadAnalyzed / addAnalyzed (一時ファイルで実際のI/Oをテスト)
// ---------------------------------------------------------------------------

function testLoadAnalyzed_noFile() {
  const tmpPath = path.join(os.tmpdir(), `scout_test_${Date.now()}_nofile.json`);
  // ファイルが存在しない状態でロード
  const data = loadAnalyzed(tmpPath);
  assert.deepStrictEqual(data, { analyzed: [] });
}

function testLoadAnalyzed_corruptFile() {
  const tmpPath = path.join(os.tmpdir(), `scout_test_${Date.now()}_corrupt.json`);
  fs.writeFileSync(tmpPath, 'invalid json', 'utf8');
  try {
    const data = loadAnalyzed(tmpPath);
    assert.deepStrictEqual(data, { analyzed: [] });
  } finally {
    fs.unlinkSync(tmpPath);
  }
}

function testAddAnalyzed_appendsEntry() {
  const tmpPath = path.join(os.tmpdir(), `scout_test_${Date.now()}_add.json`);
  try {
    const data = loadAnalyzed(tmpPath);
    addAnalyzed(data, 'https://www.instagram.com/reel/abc123/', 'testuser', tmpPath);

    const loaded = loadAnalyzed(tmpPath);
    assert.strictEqual(loaded.analyzed.length, 1);
    assert.strictEqual(loaded.analyzed[0].url, 'https://www.instagram.com/reel/abc123/');
    assert.strictEqual(loaded.analyzed[0].username, 'testuser');
    assert.ok(typeof loaded.analyzed[0].analyzedAt === 'string');
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
  }
}

function testAddAnalyzed_multipleEntries() {
  const tmpPath = path.join(os.tmpdir(), `scout_test_${Date.now()}_multi.json`);
  try {
    const data = loadAnalyzed(tmpPath);
    addAnalyzed(data, 'https://www.instagram.com/reel/aaa/', 'user1', tmpPath);
    addAnalyzed(data, 'https://www.instagram.com/reel/bbb/', 'user1', tmpPath);

    const loaded = loadAnalyzed(tmpPath);
    assert.strictEqual(loaded.analyzed.length, 2);
    assert.strictEqual(loaded.analyzed[1].url, 'https://www.instagram.com/reel/bbb/');
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
  }
}

// ---------------------------------------------------------------------------
// テスト実行
// ---------------------------------------------------------------------------

const tests = [
  testParseJapaneseNumber_man,
  testParseJapaneseNumber_oku,
  testParseJapaneseNumber_comma,
  testParseJapaneseNumber_plain,
  testParseJapaneseNumber_K,
  testParseJapaneseNumber_M,
  testParseJapaneseNumber_empty,
  testParseJapaneseNumber_invalid,
  testParseArgs_usernameOnly,
  testParseArgs_withOptions,
  testParseArgs_noUsernameThrows,
  testParseArgs_unknownOptionThrows,
  testParseArgs_invalidMaxReelsThrows,
  testParseArgs_invalidViralRatioThrows,
  testLoadAnalyzed_noFile,
  testLoadAnalyzed_corruptFile,
  testAddAnalyzed_appendsEntry,
  testAddAnalyzed_multipleEntries
];

let passed = 0;
let failed = 0;

for (const test of tests) {
  try {
    test();
    console.log(`  OK  ${test.name}`);
    passed++;
  } catch (err) {
    console.error(`  NG  ${test.name}`);
    console.error(`      ${err.message}`);
    failed++;
  }
}

console.log(`\n${passed} passed, ${failed} failed`);

if (failed > 0) {
  process.exitCode = 1;
}
