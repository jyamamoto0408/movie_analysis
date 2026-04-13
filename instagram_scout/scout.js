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

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (token === '--max-reels') {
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
    throw new Error('Instagramユーザー名を指定してください。\n使い方: node instagram_scout/scout.js <username> [--max-reels 30] [--viral-ratio 10]');
  }

  return { username, maxReels, viralRatio };
}

// ---------------------------------------------------------------------------
// 日本語数値パース (例: "1.2万" → 12000, "12.3万" → 123000, "1,234" → 1234)
// ---------------------------------------------------------------------------
function parseJapaneseNumber(text) {
  if (!text) return 0;

  const cleaned = text.replace(/\s/g, '').replace(/,/g, '');

  if (cleaned.includes('億')) {
    const num = parseFloat(cleaned.replace('億', ''));
    return Math.round(num * 100_000_000);
  }

  if (cleaned.includes('万')) {
    const num = parseFloat(cleaned.replace('万', ''));
    return Math.round(num * 10_000);
  }

  if (cleaned.includes('K') || cleaned.includes('k')) {
    const num = parseFloat(cleaned.replace(/[Kk]/, ''));
    return Math.round(num * 1_000);
  }

  if (cleaned.includes('M') || cleaned.includes('m')) {
    const num = parseFloat(cleaned.replace(/[Mm]/, ''));
    return Math.round(num * 1_000_000);
  }

  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? Math.round(num) : 0;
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
        const text = await el.innerText().catch(() => '');
        const parsed = parseJapaneseNumber(text.trim().split(/\s/)[0]);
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
        // 直前の兄弟や親の数値を探す
        const parentText = await span.evaluate((el) => {
          const parent = el.closest('li') || el.parentElement;
          return parent ? parent.innerText : '';
        });
        const lines = parentText.split(/\s+/);
        for (const line of lines) {
          const parsed = parseJapaneseNumber(line);
          if (parsed > 0) {
            console.log(`フォロワー数: ${parsed.toLocaleString()} (テキスト: "${parentText.trim()}")`);
            return parsed;
          }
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
      const firstToken = text.trim().split(/\s/)[0];
      const parsed = parseJapaneseNumber(firstToken);
      if (parsed > 0) {
        console.log(`フォロワー数 (フォールバック): ${parsed.toLocaleString()} (テキスト: "${text.trim()}")`);
        return parsed;
      }
    }
  } catch (_) {
    // 無視
  }

  console.warn('フォロワー数の取得に失敗しました。0として続行します。');
  return 0;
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
        // アンカー内のテキストノードやspan要素から視聴回数を探す
        const viewText = await anchor.evaluate((el) => {
          // 数字を含むspan/divを探す (再生回数は通常アンカー内の最後のspan)
          const spans = el.querySelectorAll('span');
          for (const span of spans) {
            const t = span.innerText.trim();
            // 数字・万・K・M・億を含む短いテキスト
            if (/^[\d,.万億KkMm]+$/.test(t) && t.length > 0) {
              return t;
            }
          }
          // フォールバック: アンカー全体のテキスト
          return el.innerText.trim();
        });
        viewCount = parseJapaneseNumber(viewText);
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
// メイン処理
// ---------------------------------------------------------------------------
async function main() {
  const { username, maxReels, viralRatio } = parseArgs(process.argv.slice(2));

  console.log('=== instagram_scout ===');
  console.log(`ユーザー: @${username}`);
  console.log(`最大リール数: ${maxReels}`);
  console.log(`バイラル閾値: フォロワー数 × ${viralRatio}`);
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
  const { chromium } = require('playwright');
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
    const followers = await extractFollowerCount(page);
    if (followers === 0) {
      throw new Error(
        'フォロワー数を取得できませんでした。ログイン状態やアカウント名を確認してください。'
      );
    }
    const viralThreshold = followers * viralRatio;
    console.log(`バイラル閾値: ${viralThreshold.toLocaleString()} 回以上の視聴`);
    console.log('');

    // リールタブへ移動
    const reelsUrl = `https://www.instagram.com/${username}/reels/`;
    console.log(`リールタブを開いています: ${reelsUrl}`);
    await page.goto(reelsUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // リールグリッドが描画されるまで待機
    await page.waitForSelector('a[href*="/reel/"]', { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(2000);

    // リールのスクレイピング
    const reels = await scrapeReels(page, maxReels);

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
  } finally {
    await context.close();
    console.log('ブラウザを閉じました。');
  }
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
  loadAnalyzed,
  addAnalyzed,
  resolvePython
};
