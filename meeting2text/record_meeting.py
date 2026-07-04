"""
Record microphone + loopback (speaker output) simultaneously, mix to mono WAV.
Optionally convert to MP3 and/or transcribe with faster-whisper.

Usage:
  python record_meeting.py --list-devices
  python record_meeting.py -d 600 --transcribe
  python record_meeting.py --mic "Realtek" --speaker "スピーカー" --transcribe
"""

from __future__ import annotations

import argparse
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import wave
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
import pyaudiowpatch as pyaudio

from transcription import DEFAULT_LANGUAGE, DEFAULT_MODEL, transcribe_file

FRAMES_PER_BUFFER = 1024


# ---------------------------------------------------------------------------
# Output path helpers
# ---------------------------------------------------------------------------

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


# ---------------------------------------------------------------------------
# FFmpeg helper
# ---------------------------------------------------------------------------

def _require_ffmpeg() -> None:
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is not on PATH.")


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


# ---------------------------------------------------------------------------
# WASAPI device helpers
# ---------------------------------------------------------------------------

def _get_wasapi_info(p: pyaudio.PyAudio) -> dict[str, Any]:
    return p.get_host_api_info_by_type(pyaudio.paWASAPI)


def _loopback_devices(p: pyaudio.PyAudio) -> list[dict[str, Any]]:
    devices: list[dict[str, Any]] = []
    for i in range(p.get_device_count()):
        d = p.get_device_info_by_index(i)
        if d.get("isLoopbackDevice", False):
            devices.append(d)
    return devices


def _input_devices(p: pyaudio.PyAudio) -> list[dict[str, Any]]:
    """Normal (non-loopback) input devices."""
    devices: list[dict[str, Any]] = []
    for i in range(p.get_device_count()):
        d = p.get_device_info_by_index(i)
        if not d.get("isLoopbackDevice", False) and d.get("maxInputChannels", 0) > 0:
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


def _default_microphone(p: pyaudio.PyAudio) -> dict[str, Any]:
    wasapi = _get_wasapi_info(p)
    default_in_idx = wasapi.get("defaultInputDevice", -1)
    if default_in_idx < 0:
        raise RuntimeError("No default input device found. Use --list-devices.")
    return p.get_device_info_by_index(default_in_idx)


def _resolve_loopback(p: pyaudio.PyAudio, name: str | None) -> dict[str, Any]:
    if not name:
        return _default_loopback(p)
    name_norm = name.strip().lower()
    matches = [d for d in _loopback_devices(p) if name_norm in d["name"].lower()]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        names = ", ".join(repr(d["name"]) for d in matches)
        raise ValueError(f"Multiple loopback devices matched. Narrow --speaker: {names}")
    raise ValueError(f"Loopback device not found: {name!r}")


def _resolve_microphone(p: pyaudio.PyAudio, name: str | None) -> dict[str, Any]:
    if not name:
        return _default_microphone(p)
    name_norm = name.strip().lower()
    matches = [d for d in _input_devices(p) if name_norm in d["name"].lower()]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        names = ", ".join(repr(d["name"]) for d in matches)
        raise ValueError(f"Multiple microphone devices matched. Narrow --mic: {names}")
    raise ValueError(f"Microphone device not found: {name!r}")


def _list_recording_targets() -> None:
    p = pyaudio.PyAudio()
    try:
        print("Available microphone (input) devices:")
        for d in _input_devices(p):
            rate = int(d["defaultSampleRate"])
            ch = d["maxInputChannels"]
            print(f"  - {d['name']}  ({rate} Hz, {ch} ch)")

        print("\nAvailable loopback (speaker output) devices:")
        for d in _loopback_devices(p):
            rate = int(d["defaultSampleRate"])
            ch = d["maxInputChannels"]
            print(f"  - {d['name']}  ({rate} Hz, {ch} ch)")
    finally:
        p.terminate()


# ---------------------------------------------------------------------------
# Core: simultaneous mic + loopback recording, mixed to mono WAV
# ---------------------------------------------------------------------------

def _reader_thread(
    stream: Any,
    out_queue: "queue.Queue[bytes | None]",
    n_frames: int | None,
    stop_event: threading.Event,
    stop_marker: Path | None,
) -> None:
    """Read from a PyAudio stream until stop_event is set or n_frames reached."""
    count = 0
    try:
        while not stop_event.is_set():
            if stop_marker is not None and stop_marker.is_file():
                print("Stopped (stop marker).", file=sys.stderr, flush=True)
                stop_event.set()
                break
            data = stream.read(FRAMES_PER_BUFFER, exception_on_overflow=False)
            out_queue.put(data)
            count += 1
            if n_frames is not None and count >= n_frames:
                stop_event.set()
                break
    except Exception as e:
        print(f"[reader thread error] {e}", file=sys.stderr)
        stop_event.set()
    finally:
        out_queue.put(None)  # sentinel


def _bytes_to_mono_int32(data: bytes, n_channels: int) -> np.ndarray:
    """Decode int16 PCM bytes → mono int32 numpy array."""
    arr = np.frombuffer(data, dtype=np.int16).astype(np.int32)
    if n_channels > 1:
        arr = arr.reshape(-1, n_channels).mean(axis=1).astype(np.int32)
    return arr


def _resample_int32(samples: np.ndarray, src_rate: int, dst_rate: int) -> np.ndarray:
    """Linear-interpolation resample from src_rate to dst_rate (no extra deps)."""
    if src_rate == dst_rate or len(samples) == 0:
        return samples
    dst_len = max(1, int(round(len(samples) * dst_rate / src_rate)))
    src_x = np.arange(len(samples), dtype=np.float64)
    dst_x = np.linspace(0, len(samples) - 1, dst_len, dtype=np.float64)
    return np.interp(dst_x, src_x, samples.astype(np.float64)).astype(np.int32)


def record_mixed_to_wav(
    wav_path: Path,
    duration_sec: float | None,
    mic_name: str | None,
    speaker_name: str | None,
    mic_gain: float = 1.0,
    *,
    stop_marker: Path | None = None,
) -> None:
    """Record mic + loopback simultaneously and write a mixed mono WAV."""
    p = pyaudio.PyAudio()
    try:
        loopback_dev = _resolve_loopback(p, speaker_name)
        mic_dev = _resolve_microphone(p, mic_name)

        rate = int(loopback_dev["defaultSampleRate"])
        loop_ch = loopback_dev["maxInputChannels"]
        mic_rate = int(mic_dev["defaultSampleRate"])
        mic_native_ch = mic_dev["maxInputChannels"]
        sample_width = p.get_sample_size(pyaudio.paInt16)

        print(f"Loopback : {loopback_dev['name']}  ({rate} Hz, {loop_ch} ch)", file=sys.stderr)
        print(f"Mic      : {mic_dev['name']}  ({mic_rate} Hz, {mic_native_ch} ch)  gain: {mic_gain:.2f}", file=sys.stderr)
        if mic_rate != rate:
            print(f"  → resampling mic {mic_rate} Hz → {rate} Hz", file=sys.stderr)

        if duration_sec is not None:
            print(f"Recording... {duration_sec:.0f}s", file=sys.stderr, flush=True)
            n_loop_frames = int(rate / FRAMES_PER_BUFFER * duration_sec)
            n_mic_frames = int(mic_rate / FRAMES_PER_BUFFER * duration_sec)
        else:
            if stop_marker is not None:
                print(
                    f"Recording... stop when marker file appears: {stop_marker}",
                    file=sys.stderr,
                    flush=True,
                )
            else:
                print("Recording... stop with Ctrl+C", file=sys.stderr, flush=True)
            n_loop_frames = None
            n_mic_frames = None

        loop_stream = p.open(
            format=pyaudio.paInt16,
            channels=loop_ch,
            rate=rate,
            input=True,
            input_device_index=loopback_dev["index"],
            frames_per_buffer=FRAMES_PER_BUFFER,
        )
        # Open mic at its native rate/channels; we resample in software.
        mic_stream = p.open(
            format=pyaudio.paInt16,
            channels=mic_native_ch,
            rate=mic_rate,
            input=True,
            input_device_index=mic_dev["index"],
            frames_per_buffer=FRAMES_PER_BUFFER,
        )

        loop_q: queue.Queue[bytes | None] = queue.Queue()
        mic_q: queue.Queue[bytes | None] = queue.Queue()
        stop_event = threading.Event()

        loop_thread = threading.Thread(
            target=_reader_thread,
            args=(loop_stream, loop_q, n_loop_frames, stop_event, stop_marker),
            daemon=True,
        )
        mic_thread = threading.Thread(
            target=_reader_thread,
            args=(mic_stream, mic_q, n_mic_frames, stop_event, stop_marker),
            daemon=True,
        )

        mixed_frames: list[bytes] = []

        try:
            loop_thread.start()
            mic_thread.start()

            loop_done = False
            mic_done = False

            while not (loop_done and mic_done):
                # Get one block from each source; None means stream ended.
                loop_block: bytes | None = None
                mic_block: bytes | None = None

                if not loop_done:
                    try:
                        loop_block = loop_q.get(timeout=5.0)
                        if loop_block is None:
                            loop_done = True
                    except queue.Empty:
                        loop_done = True

                if not mic_done:
                    try:
                        mic_block = mic_q.get(timeout=5.0)
                        if mic_block is None:
                            mic_done = True
                    except queue.Empty:
                        mic_done = True

                if loop_block is None and mic_block is None:
                    continue

                n_samples = FRAMES_PER_BUFFER

                if loop_block is not None:
                    loop_mono = _bytes_to_mono_int32(loop_block, loop_ch)
                    n_samples = len(loop_mono)
                else:
                    loop_mono = np.zeros(n_samples, dtype=np.int32)

                if mic_block is not None:
                    mic_mono = _bytes_to_mono_int32(mic_block, mic_native_ch)
                    if mic_gain != 1.0:
                        mic_mono = (mic_mono * mic_gain).astype(np.int32)
                    mic_mono = _resample_int32(mic_mono, mic_rate, rate)
                else:
                    mic_mono = np.zeros(n_samples, dtype=np.int32)

                # Align lengths (in case of minor drift).
                min_len = min(len(loop_mono), len(mic_mono))
                mixed = ((loop_mono[:min_len] + mic_mono[:min_len]) // 2).clip(-32768, 32767).astype(np.int16)
                mixed_frames.append(mixed.tobytes())

        except KeyboardInterrupt:
            print("\n停止しました。", file=sys.stderr, flush=True)
            stop_event.set()
        finally:
            stop_event.set()
            loop_thread.join(timeout=3.0)
            mic_thread.join(timeout=3.0)
            for s in (loop_stream, mic_stream):
                try:
                    s.stop_stream()
                    s.close()
                except OSError:
                    pass

        if not mixed_frames:
            raise RuntimeError("No recorded audio frames.")

        print("WAVファイルに保存中...", file=sys.stderr, flush=True)
        with wave.open(str(wav_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(sample_width)
            wf.setframerate(rate)
            wf.writeframes(b"".join(mixed_frames))
    finally:
        p.terminate()


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> None:
    parser = argparse.ArgumentParser(
        description=(
            "Record microphone + speaker loopback to WAV (default) or MP3 (--mp3), "
            "with optional transcription. Designed for Discord/Teams/Zoom calls."
        )
    )
    parser.add_argument(
        "-o", "--output", type=Path, default=None,
        help="Output filename/path (default: YYMMDDHHmmSS.wav in ./output)",
    )
    parser.add_argument(
        "-O", "--output-dir", type=Path, default=None,
        help="Base output dir for relative -o (default: ./output)",
    )
    parser.add_argument("-d", "--duration", type=float, default=None, help="Record seconds")
    parser.add_argument("--mic", type=str, default=None, help="Microphone device name (partial match)")
    parser.add_argument("--speaker", type=str, default=None, help="Loopback device name (partial match)")
    parser.add_argument(
        "--mic-gain", type=float, default=1.0,
        help="Microphone volume multiplier before mixing (default: 1.0)",
    )
    parser.add_argument("--list-devices", action="store_true", help="List mic + loopback devices and exit")
    parser.add_argument("--transcribe", action="store_true", help="Transcribe after recording")
    parser.add_argument(
        "--mp3", action="store_true",
        help="Convert recording to MP3 (requires ffmpeg)",
    )
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"Whisper model (default: {DEFAULT_MODEL})")
    parser.add_argument("--language", default=DEFAULT_LANGUAGE, help=f"Language code (default: {DEFAULT_LANGUAGE})")
    parser.add_argument(
        "--stop-marker", type=Path, default=None, metavar="PATH",
        help="Exit cleanly when this file is created (for orchestrators).",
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
        record_mixed_to_wav(
            wav_path,
            args.duration,
            args.mic,
            args.speaker,
            args.mic_gain,
            stop_marker=args.stop_marker.resolve() if args.stop_marker else None,
        )

        if args.mp3:
            wav_to_mp3(wav_path, out_path)
        else:
            shutil.move(str(wav_path), str(out_path))

        size_kb = out_path.stat().st_size / 1024
        print(f"保存完了: {out_path} ({size_kb:.1f} KB)", file=sys.stderr)
    finally:
        wav_path.unlink(missing_ok=True)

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
