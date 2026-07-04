@echo off
setlocal

REM Move to this script's directory (meeting2text)
cd /d "%~dp0"

set "VENV_PYTHON=C:\Users\j-yam\cursor_src\movie_analysis\movie2text\.venv\Scripts\python.exe"

if not exist "%VENV_PYTHON%" (
  echo [ERROR] 指定の .venv が見つかりません。
  echo 先に以下を実行してください:
  echo   cd C:\Users\j-yam\cursor_src\movie_analysis\movie2text
  echo   python -m venv .venv
  echo   .\.venv\Scripts\activate
  echo   pip install -r requirements.txt
  exit /b 1
)

"%VENV_PYTHON%" "record_meeting.py" --transcribe
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] 実行に失敗しました。終了コード: %EXIT_CODE%
)

exit /b %EXIT_CODE%
