# instagram_scout 調査メモ

Instagram アカウントのリール一覧から、フォロワー数に対して大きく伸びているリールを自動で見つけ、未分析のリールだけを `movie_bundle/run_bundle.py` に渡して分析するためのスカウト用スクリプトです。

## 目的

特定の Instagram アカウントを対象に、以下を自動化する想定です。

1. アカウントのフォロワー数を取得する
2. リールタブから直近または表示可能なリールを収集する
3. 各リールの視聴回数を取得する
4. `視聴回数 >= フォロワー数 * viralRatio` のリールを「バイラル」と判定する
5. まだ分析していないバイラルリールだけを `movie_bundle/run_bundle.py` で分析する
6. 分析済み URL を `instagram_scout/analyzed.json` に保存し、次回以降は重複分析を避ける

## 現在のファイル構成

```text
instagram_scout/
  scout.js              # メインスクリプト
  test/scout.test.js    # 引数・数値パース・analyzed.json I/O のテスト
```

`analyzed.json` は実行時に必要に応じて作成される想定です。現時点のディレクトリには存在していません。

## 実行イメージ

```powershell
node instagram_scout/scout.js <instagram_username> --max-reels 30 --viral-ratio 10
```

例:

```powershell
node instagram_scout/scout.js sample_account --max-reels 50 --viral-ratio 5
```

オプション:

| オプション | 既定値 | 内容 |
|---|---:|---|
| `<instagram_username>` | 必須 | 調査対象の Instagram ユーザー名 |
| `--max-reels` | `30` | 収集するリール数の上限 |
| `--viral-ratio` | `10` | バイラル判定に使う倍率。`フォロワー数 * 倍率` 以上の視聴回数を対象にする |
| `--dry-run` | オフ | スクレイピング・バイラル判定・未分析フィルタまでを実行してログ表示のみ行う。`run_bundle.py` の実行と `analyzed.json` への書き込みは行わない |

`--dry-run` を指定した場合、未分析のバイラルリールは `[dry-run] 分析対象: <url>` の形式で表示されるだけで、実際の分析（`run_bundle.py` 実行）や `analyzed.json` への追記は行われません。動作確認や閾値の調整に使えます。

```powershell
node instagram_scout/scout.js sample_account --max-reels 20 --dry-run
```

## 処理フロー

### 1. CLI 引数を読む

`parseArgs()` でユーザー名、最大リール数、バイラル判定倍率を読みます。

不正な値はエラーにします。

- `--max-reels`: 正の整数のみ
- `--viral-ratio`: 正の数値のみ
- ユーザー名なし、不明オプション、余分な位置引数はエラー

### 2. Chrome プロファイルを準備する

`movie2screen_shots/src/utils.js` の関数を再利用しています。

- `movie2screen_shots/.env` を読み込む
- `getDefaultAutomationProfileDir()` で自動化用 Chrome プロファイルディレクトリを決める
- `resolveChromeProfile()` で実際に使う Chrome profile 名を解決する
- `getChromeExecutablePath()` で Chrome 実行ファイルを決める

Instagram はログイン状態が必要になる可能性が高いため、`movie2screen_shots` と同じ自動化用 Chrome プロファイルを使い回す設計です。

### 3. Playwright で Instagram プロフィールを開く

`chromium.launchPersistentContext()` で Chrome を headful 起動します。

主な設定:

- `headless: false`
- viewport: `1440x900`
- `--disable-blink-features=AutomationControlled`
- `--start-maximized`
- `--profile-directory=<profileName>`

その後、以下の URL を開きます。

```text
https://www.instagram.com/<username>/
```

`header` の描画を待ってからフォロワー数取得に進みます。

### 4. フォロワー数を取得する

`extractFollowerCount(page)` で複数の方法を順番に試します。

1. `a[href*="/followers/"]` または `a[href$="/followers/"]` からテキストを読む
2. `span` の中から `フォロワー` または `followers` を含む要素を探し、親要素のテキストから数値を読む
3. 最終フォールバックとして `header ul li` の 2 番目をフォロワー数として読む

数値表記は `parseJapaneseNumber()` で正規化します。

対応済みの表記:

- `1.2万` -> `12000`
- `1.5億` -> `150000000`
- `1,234` -> `1234`
- `2.5K` -> `2500`
- `1.2M` -> `1200000`

フォロワー数が `0` の場合は、ログイン状態やアカウント名の問題とみなして処理を中断します。

### 5. リールタブを開いてリールを収集する

次に以下の URL を開きます。

```text
https://www.instagram.com/<username>/reels/
```

`scrapeReels(page, maxReels)` が `a[href*="/reel/"]` を集め、リール URL と視聴回数を抽出します。

リール URL は以下の形式に正規化します。

```text
https://www.instagram.com/reel/<reel_id>/
```

視聴回数は、リールサムネイル上のアンカー内にある `span` から数値らしい短いテキストを探して取得します。取得できない場合は `0` として扱います。

ページ下部へスクロールしながら追加読み込みします。新しいリールが増えない状態が 5 回続くか、`maxReels` に達したら収集終了です。

### 6. バイラル判定をする

閾値は以下です。

```text
viralThreshold = followers * viralRatio
```

各リールについて、以下の条件を満たすものをバイラルリールとして扱います。

```text
reel.views >= viralThreshold
```

全リールと判定結果は標準出力に表示されます。

### 7. 分析済みリールを除外する

`instagram_scout/analyzed.json` を読み、過去に分析済みの URL を除外します。

想定される JSON 形式:

```json
{
  "analyzed": [
    {
      "url": "https://www.instagram.com/reel/abc123/",
      "username": "sample_account",
      "analyzedAt": "2026-04-12T11:22:33.000Z"
    }
  ]
}
```

ファイルが存在しない場合や JSON が壊れている場合は、空の分析済みリストとして扱います。

### 7.5 ブラウザを閉じる

`run_bundle.py`（内部の `movie2screen_shots/src/capture.js`）も同じ自動化用 Chrome プロファイルを `launchPersistentContext` で開くため、スクレイピング用に開いたブラウザをそのままにしておくとプロファイルロックが競合し、後続の分析が失敗します。そのため、スクレイピングが終わった時点（成功・失敗にかかわらず）でこのブラウザは必ず閉じてから、次のステップ（`run_bundle.py` の起動）に進みます。

### 8. 未分析バイラルリールを分析する

未分析のバイラルリールに対して、順番に以下を実行します。

```powershell
python movie_bundle/run_bundle.py <reel_url>
```

実際には `resolvePython()` で Python を探します。

優先順:

1. `movie2text/.venv/Scripts/python.exe`
2. `movie2text/venv/Scripts/python.exe`
3. `python` コマンド

`run_bundle.py` は、対象 URL についてスクリーンショット取得、録音、文字起こし、ZIP 作成を行う既存の一括分析スクリプトです。

分析が成功したリールだけ `analyzed.json` に追記します。失敗したリールは追記せず、次回以降も再試行対象になります。

## 実装済みのテスト

`instagram_scout/test/scout.test.js` には、ブラウザを使わない純粋関数まわりのテストがあります。

テスト対象:

- 日本語・英語省略表記の数値パース
- CLI 引数パース
- `analyzed.json` の読み込み
- 分析済み URL の追記

実行例:

```powershell
node instagram_scout/test/scout.test.js
```

## 現時点での注意点

- Instagram の DOM 依存です。UI 変更によりフォロワー数や視聴回数の抽出が壊れる可能性があります。
- Playwright のブラウザ処理、Instagram 実ページのスクレイピング、`run_bundle.py` 連携部分はテストされていません。
- `analyzed.json` は重複チェックに URL だけを使っています。別アカウントから同じリール URL が見つかった場合も分析済み扱いになります。
- `addAnalyzed()` は重複防止を関数内では行いません。現状は呼び出し前の `unanalyzed` フィルタで重複を避ける設計です。
- リールの視聴回数が取得できない場合は `0` になり、バイラル判定から外れます。
- 非公開アカウント、ログイン切れ、年齢確認、Bot 検知、地域差のある表示には弱い可能性があります。
- `movie2screen_shots/.env` と自動化用 Chrome プロファイルの準備が前提です。
- `playwright` は `movie2screen_shots` 側の `npm install` で導入される前提です。`instagram_scout` 自体は node_modules を持たず、通常の解決に失敗した場合は `movie2screen_shots/node_modules` からフォールバックでロードします。

## 次に確認するとよさそうなこと

1. 自動化用 Chrome プロファイルで Instagram にログインできているか確認する
2. 実アカウントでフォロワー数とリール視聴回数が正しく取れるか確認する
3. `run_bundle.py` が Instagram リール URL で最後まで成功するか確認する
4. `analyzed.json` を `.gitignore` 対象にするか、運用データとして残すか決める
5. Instagram 側の DOM 変更に備えて、抽出失敗時のログや HTML スナップショット保存を追加するか検討する
