"""Time Whisper large-v3-turbo (MLX) on the trial clips, as the app runs it.

Same model files, settings and filter as the app's WhisperSTTServiceMLX
(pipecat 1.16): temperature 0, English, and only segments with a
compression ratio of at most 2.4 and a no-speech probability under 0.6.

Run with the app's venv, outside any sandbox (Metal needs the GPU):

    voice/.venv/bin/python voice/bench/bench_whisper.py
"""

import importlib.metadata as md
import os
import sys
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

import mlx.core as mx  # noqa: E402
import mlx_whisper  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from bench.common import run_bench, to_float  # noqa: E402
from models import WHISPER_REPO, WHISPER_REVISION, ensure_models  # noqa: E402

# pipecat/services/whisper/stt.py
COMPRESSION_RATIO_MAX = 2.4
NO_SPEECH_PROB = 0.6


def main():
    model_dir = str(ensure_models(download=False).whisper_dir)

    def transcribe(pcm):
        result = mlx_whisper.transcribe(
            to_float(pcm), path_or_hf_repo=model_dir, temperature=0.0, language="en"
        )
        text = ""
        for seg in result.get("segments", []):
            if seg.get("compression_ratio", 0.0) > COMPRESSION_RATIO_MAX:
                continue
            if seg.get("no_speech_prob", 0.0) < NO_SPEECH_PROB:
                text += f"{seg.get('text', '')} "
        return text.strip()

    run_bench(
        "whisper",
        {
            "repo": WHISPER_REPO,
            "revision": WHISPER_REVISION,
            "dtype": "float16 (mlx_whisper default)",
            "versions": {p: md.version(p) for p in ("mlx", "mlx-whisper", "pipecat-ai", "numpy")},
            "settings": {
                "temperature": 0.0,
                "language": "en",
                "keep_segment_if": f"compression_ratio <= {COMPRESSION_RATIO_MAX} and no_speech_prob < {NO_SPEECH_PROB}",
            },
        },
        transcribe,
        mx,
    )


if __name__ == "__main__":
    main()
