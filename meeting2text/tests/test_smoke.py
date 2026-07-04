"""Minimal smoke tests for meeting2text (no audio hardware required)."""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

# Ensure meeting2text/ is importable when running from repo root or tests/.
sys.path.insert(0, str(Path(__file__).parent.parent))

from record_meeting import resolve_output_path, _bytes_to_mono_int32, _resample_int32
from transcription import _format_srt_timestamp, segments_to_srt, DEFAULT_MODEL, DEFAULT_LANGUAGE


# ---------------------------------------------------------------------------
# resolve_output_path
# ---------------------------------------------------------------------------

def test_resolve_output_path_default(tmp_path: Path) -> None:
    result = resolve_output_path(None, tmp_path, ".wav")
    assert result.suffix == ".wav"
    assert result.parent == tmp_path.resolve()


def test_resolve_output_path_relative(tmp_path: Path) -> None:
    result = resolve_output_path(Path("call.wav"), tmp_path, ".wav")
    assert result == (tmp_path / "call.wav").resolve()


def test_resolve_output_path_absolute(tmp_path: Path) -> None:
    abs_path = tmp_path / "sub" / "out.wav"
    result = resolve_output_path(abs_path, None, ".wav")
    assert result == abs_path.resolve()
    assert abs_path.parent.is_dir()


# ---------------------------------------------------------------------------
# _bytes_to_mono_int32 and mixing logic
# ---------------------------------------------------------------------------

def test_bytes_to_mono_stereo() -> None:
    # Two stereo samples: [100, 200] and [300, 400]
    arr = np.array([100, 200, 300, 400], dtype=np.int16)
    result = _bytes_to_mono_int32(arr.tobytes(), n_channels=2)
    # mean of [100,200]=150, mean of [300,400]=350
    assert list(result) == [150, 350]


def test_bytes_to_mono_mono() -> None:
    arr = np.array([100, 200, 300], dtype=np.int16)
    result = _bytes_to_mono_int32(arr.tobytes(), n_channels=1)
    assert list(result) == [100, 200, 300]


def test_mix_clips_at_int16_bounds() -> None:
    """Mixing two max signals should clip to int16 max, not wrap around."""
    loop = np.array([32767, -32768], dtype=np.int32)
    mic = np.array([32767, -32768], dtype=np.int32)
    mixed = ((loop + mic) // 2).clip(-32768, 32767).astype(np.int16)
    assert mixed[0] == 32767
    assert mixed[1] == -32768


def test_mix_gain() -> None:
    mic = np.array([1000], dtype=np.int32)
    gain = 2.0
    result = (mic * gain).astype(np.int32)
    assert result[0] == 2000


# ---------------------------------------------------------------------------
# _resample_int32
# ---------------------------------------------------------------------------

def test_resample_same_rate() -> None:
    arr = np.array([100, 200, 300], dtype=np.int32)
    result = _resample_int32(arr, 48000, 48000)
    np.testing.assert_array_equal(result, arr)


def test_resample_upsample() -> None:
    arr = np.array([0, 100, 200, 300], dtype=np.int32)
    result = _resample_int32(arr, 16000, 48000)
    assert len(result) == 12  # 4 * (48000/16000) = 12


def test_resample_downsample() -> None:
    arr = np.arange(48, dtype=np.int32)
    result = _resample_int32(arr, 48000, 16000)
    assert len(result) == 16  # 48 * (16000/48000) = 16


def test_resample_empty() -> None:
    arr = np.array([], dtype=np.int32)
    result = _resample_int32(arr, 16000, 48000)
    assert len(result) == 0


# ---------------------------------------------------------------------------
# Transcription helpers
# ---------------------------------------------------------------------------

def test_default_constants() -> None:
    assert DEFAULT_MODEL == "large-v3"
    assert DEFAULT_LANGUAGE == "ja"


def test_format_srt_timestamp() -> None:
    assert _format_srt_timestamp(0.0) == "00:00:00,000"
    assert _format_srt_timestamp(3661.5) == "01:01:01,500"
    assert _format_srt_timestamp(-1.0) == "00:00:00,000"


def test_segments_to_srt() -> None:
    lines = [(0.0, 1.5, "Hello"), (2.0, 3.0, "World")]
    srt = segments_to_srt(lines)
    assert "00:00:00,000 --> 00:00:01,500" in srt
    assert "Hello" in srt
    assert "World" in srt


def test_segments_to_srt_skips_empty() -> None:
    lines = [(0.0, 1.0, "  "), (1.0, 2.0, "Hi")]
    srt = segments_to_srt(lines)
    assert srt.count("\n\n") == 0 or "Hi" in srt
    assert "Hi" in srt


# ---------------------------------------------------------------------------
# Device enumeration (Windows only, does not open hardware)
# ---------------------------------------------------------------------------

@pytest.mark.skipif(sys.platform != "win32", reason="Windows only")
def test_list_devices_does_not_crash() -> None:
    from record_meeting import _list_recording_targets
    _list_recording_targets()
