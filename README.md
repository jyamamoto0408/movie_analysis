# movie_analysis

YouTube / Instagram の動画 URL に対し、**スクリーンショット取得**（[movie2screen_shots](movie2screen_shots/)）と**スピーカーループバック録音＋ローカル文字起こし**（[movie2text](movie2text/)）を組み合わせ、**Web 版 ChatGPT などに渡しやすい ZIP** まで一括で行うためのワークスペースです。

## 構成

| ディレクトリ | 役割 |
|-------------|------|
| [movie2screen_shots/](movie2screen_shots/) | Playwright + Chrome で動画を開き、シーン変化・間隔に応じて PNG と `index.json` を保存 |
| [movie2text/](movie2text/) | WASAPI ループバックで録音し WAV 保存（`--mp3` で MP3 変換も可）。任意で faster-whisper による txt / srt 出力 |
| [movie_bundle/](movie_bundle/) | 上記を並列実行し、終了後に文字起こしと ZIP（`manifest.json` 同梱）を生成 |

詳細なオプション・トラブルシュートは各サブディレクトリの README を参照してください。

- [movie2screen_shots/README.md](movie2screen_shots/README.md)
- [movie2text/README.md](movie2text/README.md)

## 前提（Windows 想定）

- **Python 3.10+**（movie2text は **venv** を使用）
- **FFmpeg**（`--mp3` オプション使用時のみ必要。PATH に `ffmpeg` が通っていること）
- **Node.js**（movie2screen_shots は 24 系推奨。nvm 利用可）
- **Google Chrome**（既定パス `C:\Program Files\Google\Chrome\Application\chrome.exe`）

### PowerShell で `npm` が動かない場合

実行ポリシーにより `npm.ps1` がブロックされることがあります。その場合は **`npm.cmd`** を使ってください（例: `npm.cmd install`、`npm.cmd test`）。

## 初回セットアップ

### 1. movie2text

```powershell
cd movie2text
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

既に `venv` 名で作っている場合もそのまま使えます。一括実行 `run_bundle.py` は **`movie2text\.venv` を優先**し、無ければ **`movie2text\venv`**、どちらも無ければ **実行中の `python` と同じインタープリタ**を使います。

### 2. movie2screen_shots

```powershell
cd movie2screen_shots
npm.cmd install
```

`movie2screen_shots` 直下に [`.env.example`](movie2screen_shots/.env.example) を参考に **`.env`** を作成し、`MOVIE2SCREEN_PROFILE_DIR` などを設定します。初回は README のとおり `npm.cmd run profile:open` で専用プロフィールにログインしてください。

### 3. テスト（任意）

```powershell
cd movie2screen_shots
npm.cmd test
```

## 一括実行（スクショ + 録音 + 文字起こし + ZIP）

**実行前に Chrome をすべて閉じる**こと（movie2screen_shots の README と同じ）。

**`.\movie_bundle\run_bundle.py` 単体では実行できません。** `.py` が Visual Studio Code に関連付けられているとエディタだけが開きます。必ず **`python` を付けて**実行してください。

`movie2text\.venv` がある場合は省略時に自動で使われます。

```powershell
cd c:\Users\j-yam\cursor_src\movie_analysis
python .\movie_bundle\run_bundle.py "https://www.youtube.com/watch?v=VIDEO_ID"
# 明示する場合（優先は .venv）
# .\movie2text\.venv\Scripts\python.exe .\movie_bundle\run_bundle.py "https://..."
# .\movie2text\venv\Scripts\python.exe .\movie_bundle\run_bundle.py "https://..."
```

主なオプション:

- `--max-duration 0` … 既定。動画終了・再生停滞検知でスクショ側が止まるまで（安全策で秒数を指定も可）
- `--include-audio` … ZIP に録音 WAV も同梱（既定はテキスト＋画像中心）
- `--node` … `node` が PATH にない場合は `C:\nvm4w\nodejs\node.exe` などを指定

成果物の目安:

- 作業用: `movie_bundle/sessions/<日時>/`（ログ・中間ファイル）
- 提出用 ZIP: `movie_bundle/out/bundle-<日時>.zip`（`--zip-out` で変更可）

ZIP 内には `manifest.json`、`screenshots/`（PNG + `index.json`）、`transcript/`（txt / srt）が含まれます。

## Git でこのワークスペース全体を管理する場合

`movie2screen_shots` フォルダ内に **別の `.git`（ネストしたリポジトリ）** が残っていると、親フォルダで `git init` しても **サブフォルダだけ別履歴**のままになることがあります。**1 本のリポジトリにまとめたい場合**は、バックアップを取ったうえで `movie2screen_shots\.git` を削除し、**ワークスペースのルート**（本 README がある階層）で `git init` してください。

```powershell
cd c:\Users\j-yam\cursor_src\movie_analysis
git init
git add .
git status
```

`.gitignore` により **venv、node_modules、`.env`、録音出力、captures、セッション作業ディレクトリ、ZIP 出力**などはコミット対象外です。秘密情報は `.env` にのみ置き、リポジトリに含めないでください。

## 注意

- DRM 付きコンテンツではループバックが無音になることがあります（movie2text README の注意と同じ）。
- 取得した動画・音声の利用は、各サービスの利用規約および著作権に従ってください。
