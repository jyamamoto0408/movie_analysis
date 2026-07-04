from __future__ import annotations

import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


class _FakeProcess:
    def __init__(self, wait_results: list[object], returncode: int | None = None) -> None:
        self._wait_results = list(wait_results)
        self.returncode = returncode
        self.wait_calls: list[int] = []

    def poll(self) -> int | None:
        return self.returncode

    def wait(self, timeout: int) -> int:
        self.wait_calls.append(timeout)
        if not self._wait_results:
            raise AssertionError("No configured wait result")
        result = self._wait_results.pop(0)
        if isinstance(result, BaseException):
            raise result
        self.returncode = int(result)
        return self.returncode


def test_wait_for_recording_exit_uses_marker_and_waits(tmp_path: Path) -> None:
    import run_bundle

    marker = tmp_path / "recording_stop.marker"
    process = _FakeProcess(wait_results=[0], returncode=None)

    code, stop_method = run_bundle.wait_for_recording_exit(
        process,
        recording_stop_marker=marker,
        marker_stop_method="stop_marker",
    )

    assert marker.is_file()
    assert code == 0
    assert stop_method == "stop_marker"
    assert process.wait_calls == [300]


def test_wait_for_recording_exit_falls_back_to_signal_stop(tmp_path: Path, monkeypatch) -> None:
    import run_bundle

    marker = tmp_path / "recording_stop.marker"
    process = _FakeProcess(
        wait_results=[subprocess.TimeoutExpired(cmd="record", timeout=300), 0],
        returncode=None,
    )

    monkeypatch.setattr(run_bundle, "stop_recording_process", lambda _process: "terminate")

    code, stop_method = run_bundle.wait_for_recording_exit(
        process,
        recording_stop_marker=marker,
        marker_stop_method="stop_marker",
    )

    assert marker.is_file()
    assert code == 0
    assert stop_method == "terminate"
    assert process.wait_calls == [300, 30]
