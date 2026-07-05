'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  parseArgs,
  parseJapaneseNumber,
  extractViewCountText,
  selectViewCountText,
  extractFollowerCountFromText,
  loadAnalyzed,
  addAnalyzed
} = require('../scout');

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

function testParseJapaneseNumber_labelPrefixNaN() {
  // 数値の前に非数値の日本語ラベルが付いていても NaN にならず 0 を返す
  assert.strictEqual(parseJapaneseNumber('フォロワー1.2万'), 0);
  assert.strictEqual(parseJapaneseNumber('フォロワー'), 0);
}

// ---------------------------------------------------------------------------
// extractViewCountText
// ---------------------------------------------------------------------------

function testExtractViewCountText_manSuffix() {
  assert.strictEqual(extractViewCountText('1.2万回'), '1.2万');
  assert.strictEqual(extractViewCountText('10万回視聴'), '10万');
}

function testExtractViewCountText_commaViews() {
  assert.strictEqual(extractViewCountText('1,234回視聴'), '1,234');
  assert.strictEqual(extractViewCountText('1,234 views'), '1,234');
}

function testExtractViewCountText_plainNumber() {
  assert.strictEqual(extractViewCountText('156'), '156');
}

function testExtractViewCountText_noMatch() {
  assert.strictEqual(extractViewCountText('フォローする'), null);
  assert.strictEqual(extractViewCountText(''), null);
  assert.strictEqual(extractViewCountText(null), null);
  assert.strictEqual(extractViewCountText('いいね!他'), null);
}

// ---------------------------------------------------------------------------
// selectViewCountText
// ---------------------------------------------------------------------------

function testSelectViewCountText_lastNumericIsView() {
  // 実DOM順: いいね(先頭) → コメント → 再生(末尾)。hasViewIcon 無しでも末尾を採用。
  const spans = [
    { text: '3万', hasViewIcon: false },   // いいね数
    { text: '144', hasViewIcon: false },   // コメント数
    { text: '309.2万', hasViewIcon: false } // 再生数(末尾)
  ];
  assert.strictEqual(selectViewCountText(spans), '309.2万');
}

function testSelectViewCountText_prefersViewIcon() {
  // hasViewIcon が付いた span を、末尾でなくても優先する。
  const spans = [
    { text: '309.2万', hasViewIcon: true }, // 再生数(アイコン付き)
    { text: '3万', hasViewIcon: false },    // いいね数
    { text: '144', hasViewIcon: false }     // コメント数
  ];
  assert.strictEqual(selectViewCountText(spans), '309.2万');
}

function testSelectViewCountText_noViewSpan() {
  // 数値 span が無ければ null。
  assert.strictEqual(selectViewCountText([{ text: 'フォロー', hasViewIcon: false }]), null);
  assert.strictEqual(selectViewCountText([]), null);
  assert.strictEqual(selectViewCountText(null), null);
}

function testSelectViewCountText_viewIconNonNumericFallsBack() {
  // hasViewIcon:true でもテキストが非数値（空文字・ラベル）の場合は第1段が
  // 有効候補を得られず、第2段（末尾の有効数値span）が採用される。
  const spans = [
    { text: '', hasViewIcon: true },          // アイコン付きだが空文字 → 第1段で無効
    { text: 'フォロー中', hasViewIcon: true }, // アイコン付きだが非数値 → 第1段で無効
    { text: '3万', hasViewIcon: false },       // いいね数
    { text: '101.1万', hasViewIcon: false }    // 再生数(末尾) → 第2段で採用
  ];
  assert.strictEqual(selectViewCountText(spans), '101.1万');
}

function testSelectViewCountText_ignoresNonNumericSpans() {
  // 数値でない span (空文字・ラベル) は無視し、有効な末尾の数値を選ぶ。
  const spans = [
    { text: '', hasViewIcon: false },
    { text: '7776', hasViewIcon: false },      // いいね数
    { text: 'いいね!', hasViewIcon: false },
    { text: '101.1万', hasViewIcon: false }     // 再生数(末尾)
  ];
  assert.strictEqual(selectViewCountText(spans), '101.1万');
}

// ---------------------------------------------------------------------------
// extractFollowerCountFromText
// ---------------------------------------------------------------------------

function testExtractFollowerCountFromText_jaConcatenated() {
  // 日本語UI: ラベル・数値・「人」が空白なしで連結される
  assert.strictEqual(extractFollowerCountFromText('フォロワー1,979人'), 1979);
}

function testExtractFollowerCountFromText_jaMan() {
  assert.strictEqual(extractFollowerCountFromText('フォロワー1.2万人'), 12000);
  assert.strictEqual(extractFollowerCountFromText('フォロワー 1.2万人'), 12000);
}

function testExtractFollowerCountFromText_enNumberFirst() {
  assert.strictEqual(extractFollowerCountFromText('1,979 followers'), 1979);
}

function testExtractFollowerCountFromText_enLabelFirst() {
  assert.strictEqual(extractFollowerCountFromText('Followers 1,979'), 1979);
}

function testExtractFollowerCountFromText_numberOnly() {
  // title属性値のような数値のみのテキスト
  assert.strictEqual(extractFollowerCountFromText('12.3万'), 123000);
  assert.strictEqual(extractFollowerCountFromText('1,979'), 1979);
}

function testExtractFollowerCountFromText_noMatch() {
  assert.strictEqual(extractFollowerCountFromText('フォローする'), 0);
  assert.strictEqual(extractFollowerCountFromText(''), 0);
  assert.strictEqual(extractFollowerCountFromText(null), 0);
  assert.strictEqual(extractFollowerCountFromText('投稿はまだありません'), 0);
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

function testParseArgs_dryRunFlag() {
  const result = parseArgs(['testuser', '--dry-run']);
  assert.strictEqual(result.username, 'testuser');
  assert.strictEqual(result.dryRun, true);
}

function testParseArgs_dryRunDefaultFalse() {
  const result = parseArgs(['testuser']);
  assert.strictEqual(result.dryRun, false);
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
  testParseJapaneseNumber_labelPrefixNaN,
  testExtractViewCountText_manSuffix,
  testExtractViewCountText_commaViews,
  testExtractViewCountText_plainNumber,
  testExtractViewCountText_noMatch,
  testSelectViewCountText_lastNumericIsView,
  testSelectViewCountText_prefersViewIcon,
  testSelectViewCountText_noViewSpan,
  testSelectViewCountText_viewIconNonNumericFallsBack,
  testSelectViewCountText_ignoresNonNumericSpans,
  testExtractFollowerCountFromText_jaConcatenated,
  testExtractFollowerCountFromText_jaMan,
  testExtractFollowerCountFromText_enNumberFirst,
  testExtractFollowerCountFromText_enLabelFirst,
  testExtractFollowerCountFromText_numberOnly,
  testExtractFollowerCountFromText_noMatch,
  testParseArgs_usernameOnly,
  testParseArgs_withOptions,
  testParseArgs_noUsernameThrows,
  testParseArgs_unknownOptionThrows,
  testParseArgs_invalidMaxReelsThrows,
  testParseArgs_invalidViralRatioThrows,
  testParseArgs_dryRunFlag,
  testParseArgs_dryRunDefaultFalse,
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
