"""Smoke tests for ffmpeg pipeline and path defaults."""

from __future__ import annotations

import io
import re
import shutil
import struct
import sys
import types
import wave
from contextlib import redirect_stderr
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def test_wav_to_mp3(tmp_path: Path) -> None:
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg 縺・PATH 縺ｫ縺ゅｊ縺ｾ縺帙ｓ")

    import record_loopback_to_mp3 as rec

    wav = tmp_path / "tone.wav"
    with wave.open(str(wav), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(struct.pack("<h", 100) * 800)

    mp3 = tmp_path / "tone.mp3"
    rec.wav_to_mp3(wav, mp3)
    assert mp3.is_file()
    assert mp3.stat().st_size > 0


@pytest.mark.skipif(sys.platform != "win32", reason="Windows only")
def test_list_devices_does_not_crash() -> None:
    import record_loopback_to_mp3 as rec

    buf = io.StringIO()
    with redirect_stderr(buf):
        rec._list_recording_targets()


def test_resolve_output_mp3_path(tmp_path: Path) -> None:
    import record_loopback_to_mp3 as rec

    p = rec.resolve_output_path(None, None, ".mp3")
    assert re.fullmatch(r"\d{12}\.mp3", p.name)
    assert p.parent.name == "output"

    q = rec.resolve_output_path(Path("clip.mp3"), tmp_path, ".mp3")
    assert q.name == "clip.mp3"
    assert q.parent.resolve() == tmp_path.resolve()


def test_transcription_helpers() -> None:
    from transcription import DEFAULT_LANGUAGE, DEFAULT_MODEL, segments_to_srt

    assert DEFAULT_MODEL == "large-v3"
    assert DEFAULT_LANGUAGE == "ja"
    srt = segments_to_srt([(0.0, 1.0, "hello")])
    assert "1" in srt
    assert "hello" in srt


def _patch_fake_pyaudio(monkeypatch: pytest.MonkeyPatch, rec: object, blocks: list[bytes], rate: int = 1024) -> None:
    class FakeStream:
        def __init__(self) -> None:
            self._blocks = list(blocks)
            self._cursor = 0

        def read(self, _frames_per_buffer: int, exception_on_overflow: bool = False) -> bytes:
            del exception_on_overflow
            if self._cursor >= len(self._blocks):
                raise RuntimeError("No more audio blocks")
            data = self._blocks[self._cursor]
            self._cursor += 1
            return data

        def stop_stream(self) -> None:
            return None

        def close(self) -> None:
            return None

    class FakePyAudio:
        def __init__(self) -> None:
            self.stream = FakeStream()

        def get_host_api_info_by_type(self, _host_type: int) -> dict[str, int]:
            return {"defaultOutputDevice": 0}

        def get_device_count(self) -> int:
            return 2

        def get_device_info_by_index(self, index: int) -> dict[str, object]:
            if index == 0:
                return {
                    "index": 0,
                    "name": "Speaker",
                    "isLoopbackDevice": False,
                    "defaultSampleRate": float(rate),
                    "maxInputChannels": 2,
                }
            if index == 1:
                return {
                    "index": 1,
                    "name": "Speaker (loopback)",
                    "isLoopbackDevice": True,
                    "defaultSampleRate": float(rate),
                    "maxInputChannels": 2,
                }
            raise IndexError(index)

        def get_sample_size(self, _format: int) -> int:
            return 2

        def open(self, **_kwargs: object) -> FakeStream:
            return self.stream

        def terminate(self) -> None:
            return None

    fake_module = types.SimpleNamespace(paWASAPI=1, paInt16=8, PyAudio=FakePyAudio)
    monkeypatch.setattr(rec, "pyaudio", fake_module)


def test_record_to_wav_streams_blocks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import record_loopback_to_mp3 as rec

    block = struct.pack("<hh", 200, -200) * rec.FRAMES_PER_BUFFER
    _patch_fake_pyaudio(monkeypatch, rec, blocks=[block], rate=rec.FRAMES_PER_BUFFER)

    wav = tmp_path / "streamed.wav"
    rec.record_to_wav(wav_path=wav, duration_sec=1.0, speaker_name=None)

    with wave.open(str(wav), "rb") as wf:
        assert wf.getnchannels() == 2
        assert wf.getframerate() == rec.FRAMES_PER_BUFFER
        assert wf.getnframes() == rec.FRAMES_PER_BUFFER
        assert wf.readframes(wf.getnframes()) == block


def test_record_to_wav_stop_marker_exits_cleanly(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import record_loopback_to_mp3 as rec

    stop_marker = tmp_path / "stop.marker"
    block = struct.pack("<hh", 123, -123) * rec.FRAMES_PER_BUFFER

    class MarkerStream:
        def __init__(self) -> None:
            self._called = False

        def read(self, _frames_per_buffer: int, exception_on_overflow: bool = False) -> bytes:
            del exception_on_overflow
            if not self._called:
                self._called = True
                stop_marker.touch()
                return block
            raise RuntimeError("Loop should stop before second read")

        def stop_stream(self) -> None:
            return None

        def close(self) -> None:
            return None

    class MarkerPyAudio:
        def __init__(self) -> None:
            self.stream = MarkerStream()

        def get_host_api_info_by_type(self, _host_type: int) -> dict[str, int]:
            return {"defaultOutputDevice": 0}

        def get_device_count(self) -> int:
            return 2

        def get_device_info_by_index(self, index: int) -> dict[str, object]:
            if index == 0:
                return {
                    "index": 0,
                    "name": "Speaker",
                    "isLoopbackDevice": False,
                    "defaultSampleRate": float(rec.FRAMES_PER_BUFFER),
                    "maxInputChannels": 2,
                }
            if index == 1:
                return {
                    "index": 1,
                    "name": "Speaker (loopback)",
                    "isLoopbackDevice": True,
                    "defaultSampleRate": float(rec.FRAMES_PER_BUFFER),
                    "maxInputChannels": 2,
                }
            raise IndexError(index)

        def get_sample_size(self, _format: int) -> int:
            return 2

        def open(self, **_kwargs: object) -> MarkerStream:
            return self.stream

        def terminate(self) -> None:
            return None

    fake_module = types.SimpleNamespace(paWASAPI=1, paInt16=8, PyAudio=MarkerPyAudio)
    monkeypatch.setattr(rec, "pyaudio", fake_module)

    wav = tmp_path / "stop.wav"
    rec.record_to_wav(wav_path=wav, duration_sec=3.0, speaker_name=None, stop_marker=stop_marker)

    with wave.open(str(wav), "rb") as wf:
        assert wf.getnframes() == rec.FRAMES_PER_BUFFER


def test_record_to_wav_raises_without_audio(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import record_loopback_to_mp3 as rec

    _patch_fake_pyaudio(monkeypatch, rec, blocks=[], rate=rec.FRAMES_PER_BUFFER)

    wav = tmp_path / "empty.wav"
    with pytest.raises(RuntimeError, match="No recorded audio frames"):
        rec.record_to_wav(wav_path=wav, duration_sec=0.5, speaker_name=None)

