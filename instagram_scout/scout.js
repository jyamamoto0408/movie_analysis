'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');

const {
  loadEnvFile,
  getDefaultAutomationProfileDir,
  getChromeExecutablePath,
  resolveChromeProfile
} = require(path.join(projectRoot, 'movie2screen_shots', 'src', 'utils'));

// ---------------------------------------------------------------------------
// CLI引数パース
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  let username = null;
  let maxReels = 30;
  let viralRatio = 10;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (token === '--dry-run') {
      dryRun = true;
    } else if (token === '--max-reels') {
      const val = Number(argv[i + 1]);
      if (!Number.isInteger(val) || val <= 0) {
        throw new Error('--max-reels には正の整数を指定してください。');
      }
      maxReels = val;
      i++;
    } else if (token === '--viral-ratio') {
      const val = Number(argv[i + 1]);
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error('--viral-ratio には正の数値を指定してください。');
      }
      viralRatio = val;
      i++;
    } else if (!token.startsWith('--')) {
      if (username) {
        throw new Error(`予期しない引数: ${token}`);
      }
      username = token;
    } else {
      throw new Error(`不明なオプション: ${token}`);
    }
  }

  if (!username) {
    throw new Error('Instagramユーザー名を指定してください。\n使い方: node instagram_scout/scout.js <username> [--max-reels 30] [--viral-ratio 10] [--dry-run]');
  }

  return { username, maxReels, viralRatio, dryRun };
}

// ---------------------------------------------------------------------------
// 日本語数値パース (例: "1.2万" → 12000, "12.3万" → 123000, "1,234" → 1234)
// ---------------------------------------------------------------------------
function parseJapaneseNumber(text) {
  if (!text) return 0;

  const cleaned = text.replace(/\s/g, '').replace(/,/g, '');

  // parseFloat は文字列の先頭からしか数値を読まないため、「フォロワー1.2万」のように
  // 数値の前に非数値のラベル文字が付いていると NaN になる。全分岐で NaN の場合は
  // 0 を返すようにする（呼び出し側では事前に数値部分のみを渡す運用を想定）。
  const parseWithUnit = (stripped, unitMultiplier) => {
    const num = parseFloat(stripped);
    return Number.isFinite(num) ? Math.round(num * unitMultiplier) : 0;
  };

  if (cleaned.includes('億')) {
    return parseWithUnit(cleaned.replace('億', ''), 100_000_000);
  }

  if (cleaned.includes('万')) {
    return parseWithUnit(cleaned.replace('万', ''), 10_000);
  }

  if (cleaned.includes('K') || cleaned.includes('k')) {
    return parseWithUnit(cleaned.replace(/[Kk]/, ''), 1_000);
  }

  if (cleaned.includes('M') || cleaned.includes('m')) {
    return parseWithUnit(cleaned.replace(/[Mm]/, ''), 1_000_000);
  }

  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? Math.round(num) : 0;
}

// ---------------------------------------------------------------------------
// フォロワー数テキストの抽出 (純関数)
// ---------------------------------------------------------------------------
// 日本語UIでは「フォロワー1,979人」のようにラベル・数値・「人」が空白なしで
// 連結されるため、split ベースではなく正規表現で数値部分を抜き出す。
// 対応例: 「フォロワー1,979人」「フォロワー 1.2万人」「1,979 followers」「Followers 1,979」
function extractFollowerCountFromText(text) {
  if (!text) return 0;

  // ラベルが先: 「フォロワー1,979人」「Followers 1,979」
  const labelFirst = text.match(/(?:フォロワー|followers?)[^\d]*([\d,]+(?:\.\d+)?(?:万|億|[KkMm])?)/i);
  if (labelFirst) {
    const parsed = parseJapaneseNumber(labelFirst[1]);
    if (parsed > 0) return parsed;
  }

  // 数値が先: 「1,979 followers」「1.2万人フォロワー」
  const numberFirst = text.match(/([\d,]+(?:\.\d+)?(?:万|億|[KkMm])?)\s*(?:人)?\s*(?:フォロワー|followers?)/i);
  if (numberFirst) {
    const parsed = parseJapaneseNumber(numberFirst[1]);
    if (parsed > 0) return parsed;
  }

  // テキスト全体が数値のみの場合 (title属性値 "1,979" など)
  if (/^\s*[\d,]+(?:\.\d+)?(?:万|億|[KkMm])?\s*$/.test(text)) {
    return parseJapaneseNumber(text.trim());
  }

  return 0;
}

// ---------------------------------------------------------------------------
// フォロワー数の抽出
// ---------------------------------------------------------------------------
async function extractFollowerCount(page) {
  console.log('フォロワー数を取得中...');

  // フォロワーリンクを複数のセレクタで試みる
  const selectors = [
    'a[href*="/followers/"]',
    'a[href$="/followers/"]',
  ];

  for (const selector of selectors) {
    try {
      const elements = await page.$$(selector);
      for (const el of elements) {
        // 最優先: span[title] の title 属性 (Instagramは正確な数値 "1,979" を持つことが多い)
        try {
          const titleValue = await el.$eval('span[title]', (span) => span.getAttribute('title')).catch(() => null);
          if (titleValue) {
            const parsed = parseJapaneseNumber(titleValue);
            if (parsed > 0) {
              console.log(`フォロワー数: ${parsed.toLocaleString()} (title属性: "${titleValue}")`);
              return parsed;
            }
          }
        } catch (_) {
          // innerText での抽出へ
        }

        const text = await el.innerText().catch(() => '');
        const parsed = extractFollowerCountFromText(text);
        if (parsed > 0) {
          console.log(`フォロワー数: ${parsed.toLocaleString()} (テキスト: "${text.trim()}")`);
          return parsed;
        }
      }
    } catch (_) {
      // 次のセレクタへ
    }
  }

  // フォールバック: テキストから "フォロワー" または "followers" を含むspanを探す
  try {
    const spans = await page.$$('span');
    for (const span of spans) {
      const text = await span.innerText().catch(() => '');
      if (/フォロワー|followers/i.test(text)) {
        // 親要素のテキストも含めて抽出を試みる
        const parentText = await span.evaluate((el) => {
          const parent = el.closest('li') || el.parentElement;
          return parent ? parent.innerText : '';
        });
        const parsed = extractFollowerCountFromText(parentText) || extractFollowerCountFromText(text);
        if (parsed > 0) {
          console.log(`フォロワー数: ${parsed.toLocaleString()} (テキスト: "${(parentText || text).trim()}")`);
          return parsed;
        }
      }
    }
  } catch (_) {
    // 無視
  }

  // 最終フォールバック: header内の数値リスト (投稿数・フォロワー・フォロー中)
  try {
    const listItems = await page.$$('header ul li, header section ul li');
    if (listItems.length >= 2) {
      const secondItem = listItems[1];
      const text = await secondItem.innerText().catch(() => '');
      const parsed = extractFollowerCountFromText(text);
      if (parsed > 0) {
        console.log(`フォロワー数 (フォールバック): ${parsed.toLocaleString()} (テキスト: "${text.trim()}")`);
        return parsed;
      }
    }
  } catch (_) {
    // 無視
  }

  // デバッグ: header の innerText 先頭500文字を出力して次回の原因調査を容易にする
  try {
    const headerText = await page.$eval('header', (el) => el.innerText).catch(() => '');
    if (headerText) {
      console.warn(`[debug] header innerText (先頭500文字):\n${headerText.slice(0, 500)}`);
    } else {
      console.warn('[debug] header 要素が見つからないか、テキストが空です。');
    }
  } catch (_) {
    // 無視
  }

  console.warn('フォロワー数の取得に失敗しました。0として続行します。');
  return 0;
}

// ---------------------------------------------------------------------------
// 視聴回数テキストの抽出 (純関数)
// ---------------------------------------------------------------------------
// 数字・カンマ・小数点・万/億/K/M/kmに加えて、「回」「回視聴」「views」等の
// 後置語を許容する。マッチしない場合は null を返す（全文フォールバックはしない）。
const VIEW_COUNT_TEXT_PATTERN = /^([\d,]+(?:\.\d+)?\s*(?:万|億|[KkMm])?)\s*(?:回視聴|回再生|回|views?|再生回数|再生)?$/i;

function extractViewCountText(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const match = trimmed.match(VIEW_COUNT_TEXT_PATTERN);
  if (!match) return null;

  const numericPortion = match[1].trim();
  if (!numericPortion || !/\d/.test(numericPortion)) return null;

  return numericPortion;
}

// ---------------------------------------------------------------------------
// リールアンカー内 span 群から「再生数」テキストを選ぶ (純関数)
// ---------------------------------------------------------------------------
// Instagram のリールグリッドタイルは、アンカー内に
//   いいね数(先頭) → コメント数 → 再生数(末尾)
// の順で数値 span を持つ。さらに再生数 span だけが、▷再生アイコン
// (日本語UIでは aria-label="カウントアイコンを見る") の svg を近傍に持つ。
// そのため以下の2段構えで再生数を特定する:
//   第1: hasViewIcon(=▷再生アイコン近傍) が付いた span のうち、数値として
//        有効な最後のものを採用（言語UIに aria-label が依存するが最も確実）
//   第2フォールバック: hasViewIcon が取れない場合、数値として有効な span の
//        うち「最後」のものを採用（いいね=先頭・再生=末尾という DOM 順序を
//        利用。aria-label に依存せず言語非依存）
// spans は [{ text, hasViewIcon }] の配列（DOM 出現順）を想定。
// どれも数値にならなければ null を返す（呼び出し側で 0 扱い）。
//
// 【既知のリスク】第2フォールバックは第1段が失敗した時のみ発動する。
// 視聴回数オーバーレイを持たないタイル（ピン留めされた画像投稿など）では、
// 末尾の数値 span がコメント数等になり、それを再生数として誤って拾う可能性がある。
// 現状のリールタブ DOM（全タイルが再生数オーバーレイを持つ）では実害はないが、
// DOM 構造が変わった場合はこの誤検出リスクに留意すること。
function selectViewCountText(spans) {
  if (!Array.isArray(spans) || spans.length === 0) return null;

  // 第1: 再生アイコン近傍の span を優先（有効な最後のもの）
  let iconCandidate = null;
  for (const span of spans) {
    if (span && span.hasViewIcon) {
      const parsed = extractViewCountText(span.text);
      if (parsed) iconCandidate = parsed;
    }
  }
  if (iconCandidate) return iconCandidate;

  // 第2フォールバック: 数値として有効な span のうち末尾のもの
  let lastCandidate = null;
  for (const span of spans) {
    const parsed = span ? extractViewCountText(span.text) : null;
    if (parsed) lastCandidate = parsed;
  }
  return lastCandidate;
}

// ---------------------------------------------------------------------------
// リールのスクレイピング
// ---------------------------------------------------------------------------
async function scrapeReels(page, maxReels) {
  console.log(`リールタブをスクレイピング中 (最大 ${maxReels} 件)...`);

  const reels = new Map(); // URL → views

  let previousCount = 0;
  let noProgressCount = 0;
  const maxNoProgress = 5;

  while (reels.size < maxReels && noProgressCount < maxNoProgress) {
    // リールのアンカーを収集
    const anchors = await page.$$('a[href*="/reel/"]');

    for (const anchor of anchors) {
      if (reels.size >= maxReels) break;

      const href = await anchor.getAttribute('href').catch(() => null);
      if (!href) continue;

      // /reel/<id>/ の形式に正規化
      const match = href.match(/\/reel\/([^/]+)/);
      if (!match) continue;

      const reelId = match[1];
      const reelUrl = `https://www.instagram.com/reel/${reelId}/`;

      if (reels.has(reelUrl)) continue;

      // 視聴回数のテキストを取得 (サムネイル上のオーバーレイ)
      let viewCount = 0;
      try {
        // アンカー内のグリッドタイルは「いいね数(先頭)→コメント数→再生数(末尾)」の
        // 順に数値 span を持ち、再生数 span だけが ▷再生アイコン
        // (日本語UIでは svg[aria-label*="カウント"]) を近傍に持つ。
        // ここでは各 span について { text, hasViewIcon } を収集する。
        // page.evaluate 内は Node 側の関数を呼べないため、hasViewIcon の判定
        // (再生アイコン近傍かどうか) だけをブラウザ側で行い、テキストの
        // パース・span 選択は Node 側の selectViewCountText / extractViewCountText に委ねる。
        const spanInfos = await anchor.evaluate((el) => {
          // ▷再生アイコンの svg。日本語UI: aria-label="カウントアイコンを見る"。
          // 言語差に備え aria-label に "カウント" / "view" / "play" を含むものを対象にする。
          const isViewIcon = (svg) => {
            const label = (svg.getAttribute('aria-label') || '').toLowerCase();
            return label.includes('カウント') || label.includes('view') || label.includes('play') || label.includes('再生');
          };

          const spans = Array.from(el.querySelectorAll('span'));
          return spans.map((span) => {
            // span の親要素(html-div)に再生アイコン svg が同居しているか。
            const parent = span.parentElement;
            let hasViewIcon = false;
            if (parent) {
              const svgs = parent.querySelectorAll('svg');
              for (const svg of svgs) {
                if (isViewIcon(svg)) { hasViewIcon = true; break; }
              }
            }
            return { text: span.innerText, hasViewIcon };
          });
        });

        const viewText = selectViewCountText(spanInfos);
        viewCount = viewText ? parseJapaneseNumber(viewText) : 0;
      } catch (_) {
        viewCount = 0;
      }

      reels.set(reelUrl, viewCount);
    }

    if (reels.size >= maxReels) break;

    if (reels.size === previousCount) {
      noProgressCount++;
    } else {
      noProgressCount = 0;
    }
    previousCount = reels.size;

    // 下にスクロールしてもっと読み込む
    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 2));
    await page.waitForTimeout(1500);
  }

  const result = [];
  for (const [url, views] of reels) {
    result.push({ url, views });
  }

  console.log(`${result.length} 件のリールを取得しました。`);
  return result;
}

// ---------------------------------------------------------------------------
// analyzed.json の読み込み・書き込み
// ---------------------------------------------------------------------------
const analyzedJsonPath = path.join(__dirname, 'analyzed.json');

function loadAnalyzed(filePath = analyzedJsonPath) {
  if (!fs.existsSync(filePath)) {
    return { analyzed: [] };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return { analyzed: [] };
  }
}

function saveAnalyzed(data, filePath = analyzedJsonPath) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function addAnalyzed(data, url, username, filePath = analyzedJsonPath) {
  data.analyzed.push({
    url,
    username,
    analyzedAt: new Date().toISOString()
  });
  saveAnalyzed(data, filePath);
}

// ---------------------------------------------------------------------------
// Pythonインタープリターの解決
// ---------------------------------------------------------------------------
function resolvePython() {
  const candidates = [
    path.join(projectRoot, 'movie2text', '.venv', 'Scripts', 'python.exe'),
    path.join(projectRoot, 'movie2text', 'venv', 'Scripts', 'python.exe')
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      console.log(`Python: ${candidate}`);
      return candidate;
    }
  }

  console.log('Python: python (システムPATH)');
  return 'python';
}

// ---------------------------------------------------------------------------
// run_bundle.py の実行
// ---------------------------------------------------------------------------
function runBundle(pythonPath, reelUrl) {
  const scriptPath = path.join(projectRoot, 'movie_bundle', 'run_bundle.py');
  console.log(`\nrun_bundle.py 実行中: ${reelUrl}`);

  const result = spawnSync(pythonPath, [scriptPath, reelUrl], {
    stdio: 'inherit',
    cwd: projectRoot,
    encoding: 'utf8'
  });

  if (result.error) {
    console.error(`  プロセス起動エラー: ${result.error.message}`);
    return false;
  }

  if (result.status !== 0) {
    console.error(`  run_bundle.py が終了コード ${result.status} で失敗しました。`);
    return false;
  }

  console.log(`  run_bundle.py 完了: ${reelUrl}`);
  return true;
}

// ---------------------------------------------------------------------------
// playwright の解決
// ---------------------------------------------------------------------------
// instagram_scout 自体は node_modules を持たない。playwright は
// movie2screen_shots 側の npm install で導入されるため、通常の require で
// 見つからない場合は movie2screen_shots/node_modules からフォールバック解決する。
function requirePlaywright() {
  try {
    return require('playwright');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') {
      return require(path.join(projectRoot, 'movie2screen_shots', 'node_modules', 'playwright'));
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// メイン処理
// ---------------------------------------------------------------------------
async function main() {
  const { username, maxReels, viralRatio, dryRun } = parseArgs(process.argv.slice(2));

  console.log('=== instagram_scout ===');
  console.log(`ユーザー: @${username}`);
  console.log(`最大リール数: ${maxReels}`);
  console.log(`バイラル閾値: フォロワー数 × ${viralRatio}`);
  if (dryRun) {
    console.log('[dry-run] モード: run_bundle.py の実行と analyzed.json への書き込みはスキップします。');
  }
  console.log('');

  // .env の読み込み
  const envPath = path.join(projectRoot, 'movie2screen_shots', '.env');
  loadEnvFile(envPath);

  // Chromeプロファイルの解決
  const profileDir = getDefaultAutomationProfileDir();
  const profile = resolveChromeProfile(profileDir);
  const chromePath = getChromeExecutablePath();

  console.log(`Chromeプロファイル: ${profile.userDataDir} / ${profile.profileName}`);
  console.log(`Chrome実行ファイル: ${chromePath}`);
  console.log('');

  // ブラウザ起動（テスト時に playwright がロードされないよう遅延 require）
  const { chromium } = requirePlaywright();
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

  // run_bundle.py (経由の capture.js) も同じ自動化用Chromeプロファイルを
  // launchPersistentContext で開くため、スクレイピングが終わったら必ずこの
  // ブラウザを閉じてから run_bundle.py を起動する。二重 close を避けるため
  // フラグで管理する。
  let contextClosed = false;
  const closeContext = async () => {
    if (contextClosed) return;
    contextClosed = true;
    await context.close();
    console.log('ブラウザを閉じました。');
  };

  let reels;
  let followers;

  try {
    // 既存タブを再利用する（capture.js と同じ方式）
    let page = context.pages()[0];
    if (!page) {
      page = await context.newPage();
    }
    await page.bringToFront();

    // プロファイルページへ移動
    const profileUrl = `https://www.instagram.com/${username}/`;
    console.log(`プロファイルページを開いています: ${profileUrl}`);
    await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // header が描画されるまで待機
    await page.waitForSelector('header', { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(2000);

    // フォロワー数の抽出
    followers = await extractFollowerCount(page);
    if (followers === 0) {
      throw new Error(
        'フォロワー数を取得できませんでした。ログイン状態やアカウント名を確認してください。'
      );
    }

    // リールタブへ移動
    const reelsUrl = `https://www.instagram.com/${username}/reels/`;
    console.log(`リールタブを開いています: ${reelsUrl}`);
    await page.goto(reelsUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // リールグリッドが描画されるまで待機
    await page.waitForSelector('a[href*="/reel/"]', { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(2000);

    // リールのスクレイピング
    reels = await scrapeReels(page, maxReels);
  } finally {
    // スクレイピングが終わったら（成功・失敗にかかわらず）ブラウザを閉じる。
    // これにより run_bundle.py 側の launchPersistentContext とプロファイルが競合しない。
    await closeContext();
  }

  const viralThreshold = followers * viralRatio;
  console.log(`バイラル閾値: ${viralThreshold.toLocaleString()} 回以上の視聴`);
  console.log('');

  // バイラルリールのフィルタリング
  console.log('\n--- リール一覧 ---');
  const viralReels = [];

  for (const reel of reels) {
    const isViral = reel.views >= viralThreshold;
    const tag = isViral ? '[バイラル]' : '[通常]';
    console.log(`${tag} ${reel.url}  視聴回数: ${reel.views.toLocaleString()}`);
    if (isViral) {
      viralReels.push(reel);
    }
  }

  console.log(`\nバイラルリール: ${viralReels.length} 件 / 全 ${reels.length} 件`);

  // analyzed.json の読み込み
  const analyzedData = loadAnalyzed();
  const analyzedUrls = new Set(analyzedData.analyzed.map((r) => r.url));

  const unanalyzed = viralReels.filter((r) => !analyzedUrls.has(r.url));
  const skipped = viralReels.length - unanalyzed.length;

  if (skipped > 0) {
    console.log(`分析済みのためスキップ: ${skipped} 件`);
  }
  console.log(`未分析バイラルリール: ${unanalyzed.length} 件\n`);

  if (unanalyzed.length === 0) {
    console.log('分析対象のリールはありません。');
    return;
  }

  if (dryRun) {
    for (const reel of unanalyzed) {
      console.log(`[dry-run] 分析対象: ${reel.url}`);
    }
    console.log('\n=== dry-run 完了（run_bundle.py は実行していません） ===');
    return;
  }

  // run_bundle.py の実行
  const pythonPath = resolvePython();

  for (const reel of unanalyzed) {
    const success = runBundle(pythonPath, reel.url);
    if (success) {
      addAnalyzed(analyzedData, reel.url, username);
      console.log(`  analyzed.json に追加しました: ${reel.url}`);
    } else {
      console.warn(`  分析失敗のためスキップ: ${reel.url}`);
    }
  }

  console.log('\n=== すべての処理が完了しました ===');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('エラーが発生しました:', err.message || err);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  parseJapaneseNumber,
  extractViewCountText,
  selectViewCountText,
  extractFollowerCountFromText,
  loadAnalyzed,
  addAnalyzed,
  resolvePython
};
