"""
Record system/loopback audio and save as WAV (default) or MP3 (--mp3).
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
import wave
from datetime import datetime
from pathlib import Path
from typing import Any

import pyaudiowpatch as pyaudio

from transcription import DEFAULT_LANGUAGE, DEFAULT_MODEL, transcribe_file

FRAMES_PER_BUFFER = 1024


def resolve_output_path(output: Path | None, output_dir: Path | None, ext: str) -> Path:
    """Default path: ./output/YYMMDDHHmmSS<ext> when -o is omitted."""
    base = output_dir.resolve() if output_dir is not None else (Path.cwd() / "output").resolve()
    base.mkdir(parents=True, exist_ok=True)

    if output is None:
        stamp = datetime.now().strftime("%y%m%d%H%M%S")
        return (base / f"{stamp}{ext}").resolve()

    out = Path(output)
    if out.is_absolute():
        out.parent.mkdir(parents=True, exist_ok=True)
        return out.resolve()
    return (base / out).resolve()


def _require_ffmpeg() -> None:
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is not on PATH.")


def _get_wasapi_info(p: pyaudio.PyAudio) -> dict[str, Any]:
    return p.get_host_api_info_by_type(pyaudio.paWASAPI)


def _loopback_devices(p: pyaudio.PyAudio) -> list[dict[str, Any]]:
    devices: list[dict[str, Any]] = []
    for i in range(p.get_device_count()):
        d = p.get_device_info_by_index(i)
        if d.get("isLoopbackDevice", False):
            devices.append(d)
    return devices


def _default_loopback(p: pyaudio.PyAudio) -> dict[str, Any]:
    wasapi = _get_wasapi_info(p)
    default_out = p.get_device_info_by_index(wasapi["defaultOutputDevice"])
    default_name: str = default_out["name"]

    for lb in _loopback_devices(p):
        if lb["name"].startswith(default_name):
            return lb

    raise RuntimeError("No loopback device matched default output. Use --list-devices.")


def _resolve_loopback(p: pyaudio.PyAudio, name: str | None) -> dict[str, Any]:
    if not name:
        return _default_loopback(p)
    name_norm = name.strip().lower()
    matches = [d for d in _loopback_devices(p) if name_norm in d["name"].lower()]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        names = ", ".join(repr(d["name"]) for d in matches)
        raise ValueError(f"Multiple devices matched. Narrow --speaker: {names}")
    raise ValueError(f"Loopback device not found: {name!r}")


def _list_recording_targets() -> None:
    p = pyaudio.PyAudio()
    try:
        print("Available loopback devices:")
        for d in _loopback_devices(p):
            rate = int(d["defaultSampleRate"])
            ch = d["maxInputChannels"]
            print(f"  - {d['name']}  ({rate} Hz, {ch} ch)")
    finally:
        p.terminate()


def record_to_wav(
    wav_path: Path,
    duration_sec: float | None,
    speaker_name: str | None,
    *,
    stop_marker: Path | None = None,
) -> None:
    p = pyaudio.PyAudio()
    try:
        device = _resolve_loopback(p, speaker_name)
        rate = int(device["defaultSampleRate"])
        channels = device["maxInputChannels"]
        sample_width = p.get_sample_size(pyaudio.paInt16)

        print(f"Device: {device['name']}", file=sys.stderr)
        if duration_sec is not None:
            print(f"Recording... {duration_sec:.0f}s", file=sys.stderr, flush=True)
        else:
            if stop_marker is not None:
                print(
                    f"Recording... stop when marker file appears: {stop_marker}",
                    file=sys.stderr,
                    flush=True,
                )
            else:
                print("Recording... stop with Ctrl+C", file=sys.stderr, flush=True)

        recorded_blocks = 0
        stream = p.open(
            format=pyaudio.paInt16,
            channels=channels,
            rate=rate,
            input=True,
            input_device_index=device["index"],
            frames_per_buffer=FRAMES_PER_BUFFER,
        )
        try:
            with wave.open(str(wav_path), "wb") as wf:
                wf.setnchannels(channels)
                wf.setsampwidth(sample_width)
                wf.setframerate(rate)

                try:
                    if duration_sec is not None:
                        total_blocks = int(rate / FRAMES_PER_BUFFER * duration_sec)
                        for _ in range(total_blocks):
                            data = stream.read(FRAMES_PER_BUFFER, exception_on_overflow=False)
                            wf.writeframes(data)
                            recorded_blocks += 1
                            if stop_marker is not None and stop_marker.is_file():
                                print(
                                    "Stop marker detected. Stopping recording and finalizing WAV.",
                                    file=sys.stderr,
                                    flush=True,
                                )
                                break
                    else:
                        while True:
                            data = stream.read(FRAMES_PER_BUFFER, exception_on_overflow=False)
                            wf.writeframes(data)
                            recorded_blocks += 1
                            if stop_marker is not None and stop_marker.is_file():
                                print(
                                    "Stop marker detected. Stopping recording and finalizing WAV.",
                                    file=sys.stderr,
                                    flush=True,
                                )
                                break
                except KeyboardInterrupt:
                    print(
                        "\nCtrl+C received. Stopping recording and finalizing WAV.",
                        file=sys.stderr,
                        flush=True,
                    )
        finally:
            try:
                stream.stop_stream()
                stream.close()
            except OSError:
                pass  # stream already closed/broken after device error

        if recorded_blocks == 0:
            raise RuntimeError("No recorded audio frames.")

        print("WAV finalized.", file=sys.stderr, flush=True)
    finally:
        p.terminate()


def wav_to_mp3(wav_path: Path, mp3_path: Path) -> None:
    mp3_path.parent.mkdir(parents=True, exist_ok=True)
    print("MP3に変換中...", file=sys.stderr, flush=True)
    cmd = ["ffmpeg", "-y", "-i", str(wav_path), "-c:a", "libmp3lame", "-q:a", "2", str(mp3_path)]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as e:
        if e.stderr:
            print(e.stderr, file=sys.stderr)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Loopback recording to WAV (default) or MP3 (--mp3), with optional transcription"
    )
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help="Output filename/path (default: YYMMDDHHmmSS.wav in ./output)",
    )
    parser.add_argument(
        "-O",
        "--output-dir",
        type=Path,
        default=None,
        help="Base output dir for relative -o (default: ./output)",
    )
    parser.add_argument("-d", "--duration", type=float, default=None, help="Record seconds")
    parser.add_argument("--speaker", type=str, default=None, help="Loopback device name (partial match)")
    parser.add_argument("--list-devices", action="store_true", help="List loopback devices and exit")
    parser.add_argument("--transcribe", action="store_true", help="Transcribe after recording")
    parser.add_argument(
        "--mp3",
        action="store_true",
        help="Convert recording to MP3 instead of saving as WAV (requires ffmpeg)",
    )
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"Whisper model (default: {DEFAULT_MODEL})")
    parser.add_argument("--language", default=DEFAULT_LANGUAGE, help=f"Language code (default: {DEFAULT_LANGUAGE})")
    parser.add_argument(
        "--stop-marker",
        type=Path,
        default=None,
        metavar="PATH",
        help="While recording without -d, exit cleanly when this file is created (for orchestrators).",
    )
    args = parser.parse_args()

    if args.list_devices:
        _list_recording_targets()
        return

    if args.mp3:
        _require_ffmpeg()

    ext = ".mp3" if args.mp3 else ".wav"
    out_path = resolve_output_path(args.output, args.output_dir, ext)

    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        wav_path = Path(tmp.name)

    try:
        record_to_wav(
            wav_path,
            args.duration,
            args.speaker,
            stop_marker=args.stop_marker.resolve() if args.stop_marker else None,
        )

        if args.mp3:
            wav_to_mp3(wav_path, out_path)
        else:
            shutil.move(str(wav_path), str(out_path))

        size_kb = out_path.stat().st_size / 1024
        print(f"保存完了: {out_path} ({size_kb:.1f} KB)", file=sys.stderr)
    finally:
        wav_path.unlink(missing_ok=True)  # temp WAV cleanup (no-op if already moved)

    if args.transcribe:
        stem = out_path.with_suffix("")
        transcribe_file(
            out_path,
            txt_path=Path(f"{stem}.txt"),
            srt_path=Path(f"{stem}.srt"),
            model_size=args.model,
            language=args.language,
        )
        print(f"文字起こし完了: {stem}.txt / {stem}.srt", file=sys.stderr)


if __name__ == "__main__":
    main()
