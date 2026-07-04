# meeting2text

Discord / Teams / Zoom などの通話で、**自分のマイク**と**相手の声（PC スピーカー出力のループバック）**を同時録音し、**WAV** で保存します（`--mp3` オプションで MP3 変換も可）。任意でローカル文字起こし（**faster-whisper**、既定モデル **large-v3**、言語 **ja**）も実行できます。

## 前提

- Python 3.10 以上
- 仮想環境（venv）を使うこと
- `--mp3` オプションを使う場合のみ FFmpeg が必要（PATH に `ffmpeg.exe` が通っていること）
- **ヘッドホン/イヤホン必須**：スピーカーで通話すると、ループバックにマイクが拾った音が混入し、ハウリングや音質劣化が起きます

## セットアップ

```powershell
cd c:\Users\j-yam\cursor_src\movie_analysis\meeting2text
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

## 使い方

### 1. デバイスを確認する

```powershell
python record_meeting.py --list-devices
```

マイク（`Available microphone devices`）とループバック（`Available loopback devices`）の両方が表示されます。
Discord が出力しているスピーカー名と、ループバックデバイス名が一致しているか確認してください。

### 2. Discord 通話しながら録音する

```powershell
# Ctrl+C で停止（ファイル名はタイムスタンプ）
python record_meeting.py

# 60 分録音
python record_meeting.py -d 3600

# 録音後すぐ文字起こし
python record_meeting.py --transcribe

# マイクとスピーカーを名前で指定
python record_meeting.py --mic "Realtek" --speaker "スピーカー" --transcribe

# 自分の声が小さい場合はゲインを上げる（デフォルト 1.0）
python record_meeting.py --mic-gain 1.5 --transcribe

# ファイル名を指定
python record_meeting.py -d 3600 -o meeting.wav

# 出力フォルダを指定
python record_meeting.py -d 3600 -O C:\meetings

# MP3 で保存（ffmpeg が必要）
python record_meeting.py --mp3 --transcribe
```

`-o` に絶対パスを書いた場合はそのパスに保存し、`-O` は無視されます。
`-o` も `-O` も省略した場合は `./output` に保存します。

### 3. 既存の音声ファイルを文字起こし

録音済みの WAV / MP3 を渡して文字起こしのみ実行できます。

```powershell
python transcribe_audio.py path\to\audio.wav
python transcribe_audio.py path\to\audio.mp3
python transcribe_audio.py path\to\audio.wav -o C:\meetings\out
```

## オプション一覧（record_meeting.py）

| オプション | 既定値 | 説明 |
|-----------|-------|------|
| `-d / --duration` | Ctrl+C まで | 録音秒数 |
| `-o / --output` | タイムスタンプ.wav | 出力ファイル名（相対 or 絶対パス）|
| `-O / --output-dir` | `./output` | 出力先フォルダ |
| `--mic` | デフォルト入力 | マイクデバイス名（部分一致）|
| `--speaker` | デフォルト出力 | ループバックデバイス名（部分一致）|
| `--mic-gain` | 1.0 | マイク音量倍率（ミックス前に乗算）|
| `--list-devices` | — | デバイス一覧を表示して終了 |
| `--transcribe` | off | 録音後に文字起こしを実行 |
| `--mp3` | off | WAV→MP3 変換（ffmpeg 必要）|
| `--model` | `large-v3` | Whisper モデルサイズ |
| `--language` | `ja` | 言語コード |
| `--stop-marker PATH` | — | 指定ファイルが作成されたら停止（外部連携用）|

## トラブルシューティング

| 症状 | 対処 |
|------|------|
| 自分の声が録音されていない | `--list-devices` でマイク名を確認し `--mic "デバイス名"` を指定 |
| 相手の声が録音されていない | `--list-devices` でループバック名を確認し `--speaker "名前"` を指定。Discord の出力先と一致しているか確認 |
| 自分の声が小さい | `--mic-gain 1.5` や `--mic-gain 2.0` で音量を上げる |
| ハウリング・エコーが入る | ヘッドホン/イヤホンを使うこと |
| DRM コンテンツが無音 | 仕様上録音不可 |
| 文字起こしが遅い | 初回はモデルダウンロード（数GB）があります。2 回目以降は CPU 推論が主な待ち時間です。GPU（CUDA 12 系）があれば大幅に速くなります |

## 文字起こしの出力について

`--transcribe` 実行後、録音ファイルと同じ場所に `.txt` と `.srt` が生成されます。

- **txt**：テキストのみ（NotebookLM 等への貼り付けに便利）
- **srt**：タイムコード付き（動画字幕やタイムスタンプ確認に便利）

実行直後に `HF_TOKEN` やシンボリックリンクに関する警告が出ることがありますが、そのまま処理は続きます。

## テスト（任意）

```powershell
pip install -r requirements-dev.txt
pytest tests\test_smoke.py -v
```
