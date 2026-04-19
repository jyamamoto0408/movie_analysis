# 問題点1
instagramの動画情報取得は問題ないが、youtubeを取得しようとすると先に広告が表示された場合に広告部分が取得されてしまい本来の動画の時に処理が次にすすんでしまう

## 解決案（ユーザー案
instagramとyoutubeで開始処理・終了処理を変更する

# 問題点2
youtubeを取得しようとして、スクショはとれるが音声がとれない場合がある（ファイル自体つくられていない）

python .\movie_bundle\run_bundle.py "https://www.youtube.com/watch?v=NaGAhDWFs60"
Session: C:\Users\j-yam\cursor_src\movie_analysis\movie_bundle\sessions\20260412-174218
URL: https://www.youtube.com/watch?v=NaGAhDWFs60
Screenshots: C:\Users\j-yam\cursor_src\movie_analysis\movie_bundle\sessions\20260412-174218\screenshots
Audio: C:\Users\j-yam\cursor_src\movie_analysis\movie_bundle\sessions\20260412-174218\audio\recording.mp3
ZIP: C:\Users\j-yam\cursor_src\movie_analysis\movie_bundle\out\bundle-20260412-174218.zip
le\run_bundle.py", line 520, in <module>
    raise SystemExit(main())
le\run_bundle.py", line 520, in <module>
    raise SystemExit(main())
  File "C:\Users\j-yam\cursor_src\movie_analysis\movie_bundle\run_bundle.py", line 222, in main
    raise FileNotFoundError(f"Recorded MP3 was not created or is empty: {audio_mp3}{hint}")
FileNotFoundError: Recorded MP3 was not created or is empty: C:\Users\j-yam\cursor_src\movie_analysis\movie_bundle\sessions\20260412-174218\audio\recording.mp3 (録音は Ctrl+C 相当で止めています。MP3 が無い場合はループバックデバイスや FFmpeg を確認してください。)      

## 推測
スクショと音声で終了条件が異なっていて、音声だけなんらかの原因で先に終了してしまっている？
