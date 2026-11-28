"""The three local speech models, pinned to exact Hugging Face revisions.

The chosen speech-to-text model and Kokoro are downloaded once into the
standard Hugging Face cache (~/.cache/huggingface/hub) and then load from
disk.

- Parakeet TDT 0.6b v3 converted for MLX (speech to text, the default).
- Whisper large-v3-turbo converted for MLX (speech to text).
- Kokoro-82M v1.0 as ONNX (text to speech). Pipecat's Kokoro service runs it
  through kokoro-onnx. These are the same Kokoro-82M weights as
  hexgrad/Kokoro-82M, exported to ONNX; hexgrad's repo only ships PyTorch
  files, which kokoro-onnx cannot load.
"""

import hashlib
import os
import sys
from dataclasses import dataclass
from pathlib import Path

# No usage telemetry from huggingface_hub (it only sends some on downloads).
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

from huggingface_hub import hf_hub_download, snapshot_download

PARAKEET_REPO = "mlx-community/parakeet-tdt-0.6b-v3"
PARAKEET_REVISION = "ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15"

WHISPER_REPO = "mlx-community/whisper-large-v3-turbo"
WHISPER_REVISION = "a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb"

DEFAULT_STT = "parakeet"
# engine -> (repo, pinned revision, weights file that must exist)
STT_MODELS = {
    "parakeet": (PARAKEET_REPO, PARAKEET_REVISION, "model.safetensors"),
    "whisper": (WHISPER_REPO, WHISPER_REVISION, "weights.safetensors"),
}

KOKORO_REPO = "fastrtc/kokoro-onnx"
KOKORO_REVISION = "8d07950c9b6c87ce6809e9bba7bd494336217c2a"
# sha256 of each file, from the repo's LFS metadata. Sizes match the
# kokoro-onnx project's own release files byte for byte.
KOKORO_FILES = {
    "kokoro-v1.0.onnx": "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}


class ModelError(RuntimeError):
    """A model is missing or damaged."""


@dataclass(frozen=True)
class ModelPaths:
    # Exactly one of the two speech model folders is set: the chosen one.
    # Parakeet's comes last, so ModelPaths(a, b, c) still means Whisper.
    whisper_dir: Path | None
    kokoro_model: Path
    kokoro_voices: Path
    parakeet_dir: Path | None = None


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def ensure_models(download: bool = True, stt: str = DEFAULT_STT) -> ModelPaths:
    """Return local paths to the chosen speech-to-text model and Kokoro,
    downloading them first if allowed.

    With download=False only the local cache is used, and a missing model
    raises ModelError instead of touching the network.
    """
    if stt not in STT_MODELS:
        raise ModelError(f"Unknown speech-to-text engine: {stt!r}")
    repo, revision, weights = STT_MODELS[stt]
    try:
        stt_dir = Path(snapshot_download(repo, revision=revision, local_files_only=not download))
        kokoro = {
            name: Path(
                hf_hub_download(
                    KOKORO_REPO,
                    name,
                    revision=KOKORO_REVISION,
                    local_files_only=not download,
                )
            )
            for name in KOKORO_FILES
        }
    except Exception as e:  # network errors, missing cache entries
        raise ModelError(f"Speech models are not available: {e}") from e

    for name, path in kokoro.items():
        check_file(path, KOKORO_FILES[name])
    if not (stt_dir / weights).is_file():
        raise ModelError(f"{stt.capitalize()} weights missing in {stt_dir}")

    return ModelPaths(
        whisper_dir=stt_dir if stt == "whisper" else None,
        kokoro_model=kokoro["kokoro-v1.0.onnx"],
        kokoro_voices=kokoro["voices-v1.0.bin"],
        parakeet_dir=stt_dir if stt == "parakeet" else None,
    )


def check_file(path: Path, expected_sha256: str) -> None:
    """Raise ModelError unless the file exists and has the expected hash.

    Pipecat's Kokoro service would quietly download a replacement from GitHub
    if a file were missing, so this check runs before the service is built.
    """
    if not path.is_file():
        raise ModelError(f"Model file missing: {path}")
    if sha256_of(path) != expected_sha256:
        raise ModelError(f"Model file is damaged (checksum mismatch): {path}")


if __name__ == "__main__":
    # Downloads the models ahead of the first run: `uv run python models.py`
    # downloads Parakeet + Kokoro; `uv run python models.py whisper`
    # downloads Whisper + Kokoro.
    stt = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_STT
    paths = ensure_models(download=True, stt=stt)
    print(f"{stt.capitalize()}: {paths.parakeet_dir or paths.whisper_dir}")
    print(f"Kokoro:  {paths.kokoro_model.parent}")
