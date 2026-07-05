# movie2screen-shots

YouTube / Instagram Reels の動画を Chrome で開き、スクリーンショットを保存する CLI ツールです。

## 動作要件

- Node.js 24 以上（推奨）
- Google Chrome
  - `C:\Program Files\Google\Chrome\Application\chrome.exe`

## 必要な npm モジュール

このプロジェクトで必要な npm 依存は次の 1 つです。

- `playwright`（`npm.cmd install` でインストール）

`package.json` に定義済みなので、個別インストールは不要です。

## インストール

```powershell
npm.cmd install
```

## 環境設定 (.env)

`.env.example` を参考に `.env` を作成し、環境に合わせて設定してください。

```env
MOVIE2SCREEN_PROFILE_DIR=C:\Users\<YourUsername>\AppData\Local\movie2screen-shots\chrome-profile
MOVIE2SCREEN_PROFILE_NAME=Default
MOVIE2SCREEN_OUT=.\captures
MOVIE2SCREEN_INTERVAL=5
MOVIE2SCREEN_DIFF_THRESHOLD=18
MOVIE2SCREEN_POLL_MS=400
MOVIE2SCREEN_MAX_DURATION=0
```

注意:

- `MOVIE2SCREEN_PROFILE_DIR` は自動化専用のディレクトリを使ってください。
- Google Chromeで使用しているプロフィールは使いません。専用のプロフィールを新たに作成します。
- 次のような既定の Chrome User Data は指定しないでください。
  - `C:\Users\<user>\AppData\Local\Google\Chrome\User Data`

## 初回ログイン（1回だけ）
自動化専用プロフィールで Chrome を開く必要があります。新たにアカウントを作成・用意してください。
作成したプロフィールで Chrome を開いた後、YouTube / Instagram にログインします。

```powershell
npm.cmd run profile:open
```

ログイン後は Chrome を閉じてください。

## 実行

```powershell
node .\src\cli.js "https://www.youtube.com/watch?v=VIDEO_ID"
node .\src\cli.js "https://www.instagram.com/reel/REEL_ID"
```

## 主なオプション

- `--out`: 保存先ルート（既定: `.\captures`）
- `--interval`: 定期保存の最小間隔（秒、既定: `5`）
- `--diff-threshold`: シーン変化判定の適応閾値の下限（絶対フロア。既定: `18`）。サンプリングしたフレームを 3×4=12 ブロックに分割し、ブロックごとに RGB 各8ビンの正規化ヒストグラムを計算、直前フレームとのチャンネル毎 L1 距離を合計して 0〜100 に正規化したブロックスコアを算出する。フレームスコアは「ブロックスコアが閾値を超えたブロックの割合（0〜100）」。実際のカット判定は、直近 ~2秒のフレームスコアの中央値の `3倍` とこのフロア値の大きい方をしきい値として使う適応閾値方式（`score >= max(diffThreshold, 3 × 直近中央値)`）。手持ちブレで全ブロックが微小変化してもフレームスコアは上がらず、カメラの向きだけ変える等で多数ブロックが変化した場合や、手ブレの続く動画中の突発的なカットのみ検出する。カット検出後 1 秒はクールダウンとして再検出を抑止する。大きいほど鈍感。
- `--poll-ms`: 監視間隔（ミリ秒、既定: `400`）
- `--profile-dir`: 自動化用 Chrome user data dir
- `--profile-name`: 使用するプロフィール名
- `--max-duration`: 最大実行時間（秒、`0` は無制限）

## 出力

1 回の実行ごとに次の形式で保存されます。

- `captures\YYYYMMDD-HHMMSS-site\`
  - `0001.png`, `0002.png`, ...
  - `index.json`

`index.json` の `screenshots[]` には各スクショの `reason`（`"initial"` = 最初の1枚 / `"scene_change"` = 適応閾値によるカット検出 / `"interval"` = `--interval` 経過による定期保存）と `videoTimeSec`（動画内の再生位置）を記録します。`reason` の内訳から、カット割りの多い編集（`scene_change` が多い）か長回し（`interval` が多い）かを分析できます。

## トラブルシューティング

- 実行前に Chrome をすべて閉じてください。
- `blank` タブだけ開く場合は次を確認してください。
  - `.env` の `MOVIE2SCREEN_PROFILE_DIR` が自動化専用ディレクトリになっている
  - `npm.cmd run profile:open` で事前ログイン済み
