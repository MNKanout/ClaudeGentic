"""Shared by the bench scripts: load the clips, time a model on each one,
write the results. Needs only numpy and soundfile, so it runs in either venv.
"""

import json
import platform
import statistics
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import soundfile as sf

BENCH = Path(__file__).resolve().parent
RESULTS = BENCH / "results"
RUNS = 5  # timed runs per clip; the median is the latency


def load_clips() -> list[dict]:
    """The manifest entries, each with its audio as int16 PCM (`pcm`)."""
    manifest = json.loads((BENCH / "clips" / "manifest.json").read_text())
    for clip in manifest:
        pcm, sr = sf.read(BENCH / clip["file"], dtype="int16")
        assert sr == 16000 and pcm.ndim == 1, clip["file"]
        clip["pcm"] = pcm
    return manifest


def app_running() -> bool:
    """Whether the voice app (its Python bridge, which holds Whisper) is
    running now and so sharing the GPU with the bench."""
    out = subprocess.run(["ps", "-axo", "command"], capture_output=True, text=True).stdout
    return any("electron_bridge" in line or "ClaudeGentic" in line for line in out.splitlines())


def machine() -> dict:
    def sysctl(key):
        return subprocess.run(["sysctl", "-n", key], capture_output=True, text=True).stdout.strip()

    return {
        "chip": sysctl("machdep.cpu.brand_string"),
        "memory_gb": round(int(sysctl("hw.memsize") or 0) / 2**30),
        "macos": platform.mac_ver()[0],
        "python": platform.python_version(),
    }


def run_bench(name: str, meta: dict, transcribe, mx) -> None:
    """Time `transcribe(pcm) -> str` on every clip and write results/<name>.json.

    `mx` is mlx.core, for peak memory. One warm-up call first loads and
    compiles everything; then each clip runs RUNS times.
    """
    clips = load_clips()
    RESULTS.mkdir(exist_ok=True)
    out = RESULTS / f"{name}.json"
    running_at_start = app_running()

    mx.reset_peak_memory()
    t0 = time.perf_counter()
    transcribe(clips[0]["pcm"])  # load + warm up
    warmup_secs = time.perf_counter() - t0
    peak_after_load = mx.get_peak_memory()

    rows = []
    report = {
        "model": name,
        **meta,
        "machine": machine(),
        "date": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "runs_per_clip": RUNS,
        "warmup_secs": round(warmup_secs, 3),
        "peak_memory_mb_after_warmup": round(peak_after_load / 2**20),
        "app_running_at_start": running_at_start,
        "note": (
            "The ClaudeGentic app holds its own Whisper on the same GPU while it runs. "
            "app_running_at_start / app_running_at_end say whether it was running."
        ),
        "clips": rows,
    }
    for i, clip in enumerate(clips):
        times, texts = [], []
        for _ in range(RUNS):
            t = time.perf_counter()
            texts.append(transcribe(clip["pcm"]))
            times.append(time.perf_counter() - t)
        rows.append(
            {
                "file": clip["file"],
                "category": clip["category"],
                "secs": clip["secs"],
                "text": texts[0],
                "texts_differ": len(set(texts)) > 1,
                "median_secs": round(statistics.median(times), 4),
                "min_secs": round(min(times), 4),
                "max_secs": round(max(times), 4),
            }
        )
        if i % 20 == 0 or i == len(clips) - 1:
            report["peak_memory_mb"] = round(mx.get_peak_memory() / 2**20)
            out.write_text(json.dumps(report, indent=1) + "\n")
            print(f"{name}: {i + 1}/{len(clips)}", flush=True)
    report["app_running_at_end"] = app_running()
    report["peak_memory_mb"] = round(mx.get_peak_memory() / 2**20)
    out.write_text(json.dumps(report, indent=1) + "\n")
    print(f"wrote {out}")


def to_float(pcm: np.ndarray) -> np.ndarray:
    """int16 PCM to float32, exactly as pipecat's WhisperSTTServiceMLX does."""
    return pcm.astype(np.float32) / 32768.0
