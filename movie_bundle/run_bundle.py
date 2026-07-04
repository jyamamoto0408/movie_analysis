from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import zipfile
from datetime import datetime
from pathlib import Path


ROOT_DIR = Path(__file__).resolve().parent.parent
MOVIE2TEXT_DIR = ROOT_DIR / "movie2text"
MOVIE2SCREEN_DIR = ROOT_DIR / "movie2screen_shots"
DEFAULT_NODE = "node"
DEFAULT_MODEL = "large-v3"
DEFAULT_LANGUAGE = "ja"

# Windows: NTSTATUS STATUS_CONTROL_C_EXIT — sending CTRL_C_EVENT to record_loopback_to_mp3.py
# often yields this code even after WAV save completed successfully.
_WINDOWS_STATUS_CONTROL_C_EXIT_U = 3221225786  # 0xC000013A
_WINDOWS_STATUS_CONTROL_C_EXIT_S = -1073741510  # same as unsigned, as signed int32


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run screenshot capture, loopback recording, transcription, and ZIP bundling."
    )
    parser.add_argument("url", help="Target YouTube or Instagram URL")
    parser.add_argument(
        "--max-duration",
        type=float,
        default=0,
        help="Safety timeout in seconds for screenshot capture. 0 means unlimited.",
    )
    parser.add_argument("--interval", type=float, default=None, help="Minimum screenshot interval in seconds.")
    parser.add_argument(
        "--diff-threshold",
        type=float,
        default=None,
        help="Scene-change threshold forwarded to movie2screen_shots.",
    )
    parser.add_argument("--poll-ms", type=int, default=None, help="Polling interval in milliseconds.")
    parser.add_argument("--speaker", default=None, help="Partial loopback device name for movie2text.")
    parser.add_argument("--whisper-model", default=DEFAULT_MODEL, help="Whisper model name.")
    parser.add_argument("--language", default=DEFAULT_LANGUAGE, help="Language code for transcription.")
    parser.add_argument(
        "--movie2text-python",
        default=None,
        metavar="PATH",
        help=(
            "Python for recording/transcription (default: movie2text/.venv, movie2text/venv, "
            "else the interpreter running this script)."
        ),
    )
    parser.add_argument("--node", default=DEFAULT_NODE, help="Node.js executable for movie2screen_shots.")
    parser.add_argument(
        "--session-root",
        default=str(Path(__file__).resolve().parent / "sessions"),
        help="Directory where per-run working folders are created.",
    )
    parser.add_argument(
        "--zip-out",
        default=None,
        help="Output ZIP file path. Default: movie_bundle/out/bundle-<timestamp>.zip",
    )
    parser.add_argument(
        "--include-audio",
        action="store_true",
        help="Include the recorded audio (WAV) in the generated ZIP.",
    )
    return parser.parse_args()


def resolve_movie2text_python(explicit: str | None) -> tuple[Path, bool]:
    """Returns (python_exe, used_sys_executable_fallback)."""
    if explicit:
        return Path(explicit).expanduser().resolve(), False
    for candidate in (
        MOVIE2TEXT_DIR / ".venv" / "Scripts" / "python.exe",
        MOVIE2TEXT_DIR / "venv" / "Scripts" / "python.exe",
    ):
        if candidate.is_file():
            return candidate.resolve(), False
    return Path(sys.executable).resolve(), True


def _is_windows_control_c_exit(code: int | None) -> bool:
    if code is None:
        return False
    return code in (_WINDOWS_STATUS_CONTROL_C_EXIT_U, _WINDOWS_STATUS_CONTROL_C_EXIT_S)


def main() -> int:
    args = parse_args()
    movie2text_python, movie2text_used_sys_fallback = resolve_movie2text_python(args.movie2text_python)
    if args.movie2text_python is None and movie2text_used_sys_fallback:
        print(
            "[run_bundle] movie2text/.venv も movie2text/venv も見つからないため、"
            f"このスクリプトと同じ Python を使います: {movie2text_python}",
            file=sys.stderr,
            flush=True,
        )
    session_root = Path(args.session_root).resolve()
    zip_out = resolve_zip_path(args.zip_out)

    ensure_prerequisites(args.node, movie2text_python)

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    session_dir = session_root / stamp
    screens_dir = session_dir / "screenshots"
    audio_dir = session_dir / "audio"
    transcript_dir = session_dir / "transcript"
    logs_dir = session_dir / "logs"

    for directory in (screens_dir, audio_dir, transcript_dir, logs_dir, zip_out.parent):
        directory.mkdir(parents=True, exist_ok=True)

    audio_wav = audio_dir / "recording.wav"
    transcript_txt = transcript_dir / "transcript.txt"
    transcript_srt = transcript_dir / "transcript.srt"
    recording_stop_marker = session_dir / "recording_stop.marker"

    node_stdout_path = logs_dir / "node.stdout.log"
    node_stderr_path = logs_dir / "node.stderr.log"
    record_stdout_path = logs_dir / "record.stdout.log"
    record_stderr_path = logs_dir / "record.stderr.log"
    transcribe_stdout_path = logs_dir / "transcribe.stdout.log"
    transcribe_stderr_path = logs_dir / "transcribe.stderr.log"

    started_at = datetime.now().astimezone()
    recording_stop_marker.unlink(missing_ok=True)
    node_command = build_node_command(args, screens_dir)
    record_command = build_record_command(movie2text_python, args, audio_wav, recording_stop_marker)

    print(f"Session: {session_dir}")
    print(f"URL: {args.url}")
    print(f"Screenshots: {screens_dir}")
    print(f"Audio: {audio_wav}")
    print(f"ZIP: {zip_out}")

    node_stdout = node_stdout_path.open("w", encoding="utf-8")
    node_stderr = node_stderr_path.open("w", encoding="utf-8")
    record_stdout = record_stdout_path.open("w", encoding="utf-8")
    record_stderr = record_stderr_path.open("w", encoding="utf-8")

    node_process: subprocess.Popen[str] | None = None
    record_process: subprocess.Popen[str] | None = None
    record_stop_method = "not_started"
    record_return_code: int | None = None

    try:
        node_process = subprocess.Popen(
            node_command,
            cwd=str(MOVIE2SCREEN_DIR),
            stdout=node_stdout,
            stderr=node_stderr,
            text=True,
        )

        record_process = subprocess.Popen(
            record_command,
            cwd=str(MOVIE2TEXT_DIR),
            stdout=record_stdout,
            stderr=record_stderr,
            text=True,
            creationflags=get_record_creationflags(),
        )

        node_return_code = node_process.wait()
        # マーカーファイルで録音プロセスを正常終了させる
        record_return_code, record_stop_method = wait_for_recording_exit(
            record_process,
            recording_stop_marker=recording_stop_marker,
            marker_stop_method="stop_marker",
        )

        if node_return_code != 0:
            raise RuntimeError(
                f"movie2screen_shots exited with code {node_return_code}. "
                f"See {node_stderr_path}."
            )

        recording_ok = record_return_code == 0 or _is_windows_control_c_exit(record_return_code)
        if not recording_ok:
            raise RuntimeError(
                f"movie2text recording exited with code {record_return_code}. "
                f"See {record_stderr_path}."
            )

    except KeyboardInterrupt:
        print("[run_bundle] Ctrl+C received. Stopping processes...", file=sys.stderr, flush=True)
        if node_process and node_process.poll() is None:
            node_process.terminate()
            try:
                node_process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                node_process.kill()
                node_process.wait(timeout=10)

        if record_process and record_process.poll() is None:
            record_return_code, record_stop_method = wait_for_recording_exit(
                record_process,
                recording_stop_marker=recording_stop_marker,
                marker_stop_method="keyboard_interrupt_stop_marker",
            )
            if record_return_code is None:
                force_stop_process(record_process)

        raise
    except Exception:
        if node_process and node_process.poll() is None:
            node_process.terminate()
            try:
                node_process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                node_process.kill()

        if record_process and record_process.poll() is None:
            force_stop_process(record_process)

        raise
    finally:
        node_stdout.close()
        node_stderr.close()
        record_stdout.close()
        record_stderr.close()

    if not audio_wav.is_file() or audio_wav.stat().st_size == 0:
        hint = ""
        if _is_windows_control_c_exit(record_return_code):
            hint = " (録音は Ctrl+C 相当で止めています。WAV が無い場合はループバックデバイスを確認してください。)"
        raise FileNotFoundError(f"Recorded WAV was not created or is empty: {audio_wav}{hint}")

    transcribe_command = build_transcribe_command(
        movie2text_python,
        audio_wav,
        transcript_txt,
        transcript_srt,
        args.whisper_model,
        args.language,
    )

    with transcribe_stdout_path.open("w", encoding="utf-8") as transcribe_stdout, transcribe_stderr_path.open(
        "w", encoding="utf-8"
    ) as transcribe_stderr:
        transcribe_result = subprocess.run(
            transcribe_command,
            cwd=str(ROOT_DIR),
            stdout=transcribe_stdout,
            stderr=transcribe_stderr,
            text=True,
        )

    if transcribe_result.returncode != 0:
        raise RuntimeError(
            f"Transcription exited with code {transcribe_result.returncode}. "
            f"See {transcribe_stderr_path}."
        )

    index_path = screens_dir / "index.json"
    if not index_path.is_file():
        raise FileNotFoundError(f"Screenshot index was not created: {index_path}")

    screenshot_index = json.loads(index_path.read_text(encoding="utf-8"))
    ended_at = datetime.now().astimezone()
    manifest = build_manifest(
        args=args,
        session_dir=session_dir,
        zip_out=zip_out,
        screenshot_index=screenshot_index,
        audio_wav=audio_wav,
        transcript_txt=transcript_txt,
        transcript_srt=transcript_srt,
        started_at=started_at,
        ended_at=ended_at,
        record_stop_method=record_stop_method,
    )

    create_zip(
        zip_path=zip_out,
        manifest=manifest,
        screens_dir=screens_dir,
        index_path=index_path,
        transcript_txt=transcript_txt,
        transcript_srt=transcript_srt,
        audio_wav=audio_wav,
        include_audio=args.include_audio,
    )

    print("Bundle complete.")
    print(f"ZIP created: {zip_out}")
    return 0


def resolve_zip_path(raw_zip_out: str | None) -> Path:
    if raw_zip_out:
        return Path(raw_zip_out).resolve()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return (Path(__file__).resolve().parent / "out" / f"bundle-{stamp}.zip").resolve()


def ensure_prerequisites(node_command: str, movie2text_python: Path) -> None:
    if shutil.which(node_command) is None:
        raise FileNotFoundError(f"Node.js executable was not found on PATH: {node_command}")
    if not movie2text_python.is_file():
        raise FileNotFoundError(f"movie2text Python executable was not found: {movie2text_python}")
    if not (MOVIE2SCREEN_DIR / "src" / "cli.js").is_file():
        raise FileNotFoundError(f"movie2screen_shots CLI was not found under: {MOVIE2SCREEN_DIR}")
    if not (MOVIE2TEXT_DIR / "record_loopback_to_mp3.py").is_file():
        raise FileNotFoundError(f"movie2text recorder was not found under: {MOVIE2TEXT_DIR}")


def build_node_command(args: argparse.Namespace, screens_dir: Path) -> list[str]:
    command = [
        args.node,
        str(MOVIE2SCREEN_DIR / "src" / "cli.js"),
        args.url,
        "--run-dir",
        str(screens_dir),
        "--max-duration",
        format_number(args.max_duration),
    ]

    if args.interval is not None:
        command.extend(["--interval", format_number(args.interval)])
    if args.diff_threshold is not None:
        command.extend(["--diff-threshold", format_number(args.diff_threshold)])
    if args.poll_ms is not None:
        command.extend(["--poll-ms", str(args.poll_ms)])

    return command


def build_record_command(
    movie2text_python: Path,
    args: argparse.Namespace,
    audio_wav: Path,
    stop_marker: Path,
) -> list[str]:
    command = [
        str(movie2text_python),
        str(MOVIE2TEXT_DIR / "record_loopback_to_mp3.py"),
        "-o",
        str(audio_wav),
        "--stop-marker",
        str(stop_marker.resolve()),
    ]
    if args.speaker:
        command.extend(["--speaker", args.speaker])
    return command


def build_transcribe_command(
    movie2text_python: Path,
    audio_wav: Path,
    transcript_txt: Path,
    transcript_srt: Path,
    model: str,
    language: str,
) -> list[str]:
    script = (
        "import sys; "
        "from pathlib import Path; "
        "sys.path.insert(0, sys.argv[1]); "
        "from transcription import transcribe_file; "
        "transcribe_file("
        "Path(sys.argv[2]), "
        "txt_path=Path(sys.argv[3]), "
        "srt_path=Path(sys.argv[4]), "
        "model_size=sys.argv[5], "
        "language=sys.argv[6]"
        ")"
    )
    return [
        str(movie2text_python),
        "-c",
        script,
        str(MOVIE2TEXT_DIR),
        str(audio_wav),
        str(transcript_txt),
        str(transcript_srt),
        model,
        language,
    ]


def get_record_creationflags() -> int:
    if os.name == "nt":
        return subprocess.CREATE_NEW_PROCESS_GROUP
    return 0


def stop_recording_process(process: subprocess.Popen[str]) -> str:
    if process.poll() is not None:
        return "already_exited"

    if os.name == "nt":
        for sig, name in (
            (signal.CTRL_C_EVENT, "CTRL_C_EVENT"),
            (signal.CTRL_BREAK_EVENT, "CTRL_BREAK_EVENT"),
        ):
            try:
                process.send_signal(sig)
                process.wait(timeout=20)
                return name
            except subprocess.TimeoutExpired:
                continue
        process.terminate()
        try:
            process.wait(timeout=10)
            return "terminate"
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=10)
            return "kill"

    process.send_signal(signal.SIGINT)
    try:
        process.wait(timeout=20)
        return "SIGINT"
    except subprocess.TimeoutExpired:
        process.terminate()
        try:
            process.wait(timeout=10)
            return "terminate"
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=10)
            return "kill"


def wait_for_recording_exit(
    process: subprocess.Popen[str],
    *,
    recording_stop_marker: Path,
    marker_stop_method: str,
) -> tuple[int | None, str]:
    if process.poll() is not None:
        return process.returncode, "already_exited"

    recording_stop_marker.touch()
    try:
        return process.wait(timeout=300), marker_stop_method
    except subprocess.TimeoutExpired:
        stop_method = stop_recording_process(process)
        try:
            return process.wait(timeout=30), stop_method
        except subprocess.TimeoutExpired:
            return process.poll(), stop_method


def force_stop_process(process: subprocess.Popen[str]) -> None:
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def build_manifest(
    *,
    args: argparse.Namespace,
    session_dir: Path,
    zip_out: Path,
    screenshot_index: dict,
    audio_wav: Path,
    transcript_txt: Path,
    transcript_srt: Path,
    started_at: datetime,
    ended_at: datetime,
    record_stop_method: str,
) -> dict:
    screenshots = screenshot_index.get("screenshots", [])
    stopped_reason = screenshot_index.get("stoppedReason", "unknown")
    capture_config = screenshot_index.get("captureConfig", {})
    transcript_text = transcript_txt.read_text(encoding="utf-8") if transcript_txt.is_file() else ""

    return {
        "url": args.url,
        "capturedAt": started_at.isoformat(),
        "completedAt": ended_at.isoformat(),
        "sessionDir": str(session_dir),
        "zipPath": str(zip_out),
        "stopReason": stopped_reason,
        "recordingStopMethod": record_stop_method,
        "screenshotCount": len(screenshots),
        "captureConfig": capture_config,
        "transcriptionConfig": {
            "model": args.whisper_model,
            "language": args.language,
        },
        "artifacts": {
            "screenshotsDir": "screenshots/",
            "indexJson": "screenshots/index.json",
            "transcriptTxt": "transcript/transcript.txt",
            "transcriptSrt": "transcript/transcript.srt",
            "audioWav": "audio/recording.wav" if args.include_audio else None,
        },
        "summary": {
            "firstScreenshot": screenshots[0]["file"] if screenshots else None,
            "lastScreenshot": screenshots[-1]["file"] if screenshots else None,
            "transcriptCharacters": len(transcript_text),
        },
        "chatgptPromptJa": (
            "この ZIP には動画のスクリーンショットと文字起こしが入っています。"
            "動画の内容、流れ、重要な発言、場面転換、テーマ、印象的なポイントを日本語で要約してください。"
            "必要ならスクリーンショットと発話内容を対応づけて説明してください。"
        ),
    }


def create_zip(
    *,
    zip_path: Path,
    manifest: dict,
    screens_dir: Path,
    index_path: Path,
    transcript_txt: Path,
    transcript_srt: Path,
    audio_wav: Path,
    include_audio: bool,
) -> None:
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
        archive.write(index_path, arcname="screenshots/index.json")

        for png_path in sorted(screens_dir.glob("*.png")):
            archive.write(png_path, arcname=f"screenshots/{png_path.name}")

        archive.write(transcript_txt, arcname="transcript/transcript.txt")
        archive.write(transcript_srt, arcname="transcript/transcript.srt")

        if include_audio:
            archive.write(audio_wav, arcname="audio/recording.wav")


def format_number(value: float | int) -> str:
    if isinstance(value, int):
        return str(value)
    if float(value).is_integer():
        return str(int(value))
    return str(value)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("Interrupted.", file=sys.stderr)
        raise SystemExit(130)
