"""Time NVIDIA Parakeet TDT 0.6B v3 (parakeet-mlx) on the trial clips.

parakeet-mlx casts the weights to bfloat16 when it loads them unless told
otherwise, so two rows: bf16 (its default) and fp32 (the weights as stored).

Run with the bench venv (see README.md), outside any sandbox:

    voice/bench/.venv/bin/python voice/bench/bench_parakeet.py bf16
    voice/bench/.venv/bin/python voice/bench/bench_parakeet.py fp32
"""

import importlib.metadata as md
import os
import sys
from pathlib import Path

os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

import mlx.core as mx  # noqa: E402
from huggingface_hub import snapshot_download  # noqa: E402
from parakeet_mlx import from_pretrained  # noqa: E402
from parakeet_mlx.audio import get_logmel  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from bench.common import run_bench, to_float  # noqa: E402

REPO = "mlx-community/parakeet-tdt-0.6b-v3"
REVISION = "ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15"
FILES = ["config.json", "model.safetensors", "tokenizer.*", "vocab.txt"]
DTYPES = {"bf16": mx.bfloat16, "fp32": mx.float32}


def main():
    name = sys.argv[1] if len(sys.argv) > 1 else "bf16"
    dtype = DTYPES[name]
    # The pinned revision from the cache; from_pretrained gets the folder so
    # it never asks the Hub for the newest one.
    path = snapshot_download(REPO, revision=REVISION, allow_patterns=FILES, local_files_only=True)
    state = {}

    def transcribe(pcm):
        if "model" not in state:  # the warm-up call loads it
            state["model"] = from_pretrained(path, dtype=dtype)
        model = state["model"]
        mel = get_logmel(mx.array(to_float(pcm)), model.preprocessor_config)
        return model.generate(mel)[0].text.strip()

    run_bench(
        f"parakeet_{name}",
        {
            "repo": REPO,
            "revision": REVISION,
            "dtype": str(dtype),
            "versions": {p: md.version(p) for p in ("mlx", "parakeet-mlx", "numpy")},
            "settings": {"decoding": "parakeet-mlx default (greedy TDT)"},
        },
        transcribe,
        mx,
    )


if __name__ == "__main__":
    main()
