"""The local speech models, pinned to exact Hugging Face revisions.

The chosen speech-to-text model and Kokoro are downloaded once into the
standard Hugging Face cache (~/.cache/huggingface/hub) and then load from
disk.

- Parakeet TDT 0.6b v3 converted for MLX (speech to text, the default).
- Whisper large-v3-turbo converted for MLX (speech to text).
- Kokoro-82M v1.0 converted for MLX (text to speech), run through mlx-audio
  on the Mac's GPU. The repo is named "bf16", but its weights are stored as
  full 32-bit numbers. Only its config, its weights and the 28 English
  voices the app offers are downloaded.
"""

import hashlib
import json
import os
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

# No usage telemetry from huggingface_hub (it only sends some on downloads).
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

from huggingface_hub import constants, hf_hub_download, snapshot_download
from huggingface_hub.utils import tqdm as hf_tqdm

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

KOKORO_REPO = "mlx-community/Kokoro-82M-bf16"
KOKORO_REVISION = "a71e4d38b236d968966a2002c4c895dbd12b1c3c"
# sha256 of each file. The weights' and voices' match the repo's LFS metadata.
KOKORO_FILES = {
    "config.json": "5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f",
    "kokoro-v1_0.safetensors": "4e9ecdf03b8b6cf906070390237feda473dc13327cb8d56a43deaa374c02acd8",
    "voices/af_alloy.safetensors": "5bb848d02ade7e37981809acad52a1761ef7a586ff9f30d02d65fd71c4af95f9",
    "voices/af_aoede.safetensors": "23809148777f2a2378983dd856bc14b9c261018279f916f98c23d86e844409a5",
    "voices/af_bella.safetensors": "112d310468cbb3cf23404d3d0b50ad3adf017b87bf38bf9edd15f4ad572df6a3",
    "voices/af_heart.safetensors": "2c1c733b0e6576c810e268d3e440c21dea4e0f0131a3ba4cfc98d7fe6136d094",
    "voices/af_jessica.safetensors": "c358448e4277b79e8b13b92033711660a1a2205c3940c2dfb16698b99fed58a8",
    "voices/af_kore.safetensors": "c491174280cb1ad25210a842f2f34b46a9ef904ec6f6a8e784839531795fa278",
    "voices/af_nicole.safetensors": "574656386022c81a029e9a72558191925f44c3de2dad2fa2e45751938557d062",
    "voices/af_nova.safetensors": "242b9a0a01eac1ac2865c69fc617a756b20d86df82d5fae3970533e2312ca50e",
    "voices/af_river.safetensors": "82c866b0b976d50e82cbd781ac7bc771471ce5bd21decf05ab92812a08fb1c04",
    "voices/af_sarah.safetensors": "4940072182542f54c1035d1daf4c1cf3136ca9baa9ac57c8e006b4befcc50be6",
    "voices/af_sky.safetensors": "957af332330db8e9bd7f9dc449475a946cb0d7d689afef64b91007bbbf20eaa0",
    "voices/am_adam.safetensors": "a4f60a3b9c20353c2604a17485ba53260502a758681a84d41e8af53cc559d929",
    "voices/am_echo.safetensors": "031fc608a900332c4e1a29bd0884f5d0e84bd0348261fa79981e5cbd138c950d",
    "voices/am_eric.safetensors": "1fb4a61dcee1f114f90886ecf29bc2feed05e29eed9caa6ddb109f1934d73274",
    "voices/am_fenrir.safetensors": "9abed964b906c4cae6f404d9849e76260689aea862bc6ca85fc3f5207ba96538",
    "voices/am_liam.safetensors": "66b65a96e16c3d91035a6e9019d9986ed524d27ce35b487270cdf61c99e3ebad",
    "voices/am_michael.safetensors": "3940147ded35deba0bb52e8132f89b719298e0520258c34584358aa5a24da2ea",
    "voices/am_onyx.safetensors": "b5d6132a5747648d98c82c9c4aaa9cf52d7230e63e403c1cb9c12858446ca5f5",
    "voices/am_puck.safetensors": "9a8c2e56413bd2063f814cb4c3885fc425876157369117c3f8258d03c8a9ad89",
    "voices/am_santa.safetensors": "d1f433b57ffccf105ea9e434ea19af6c2a8a7916ba6d1a73c34f0046bd226084",
    "voices/bf_alice.safetensors": "9c77e390d93d9db7c4a7526c3b1f393290a2be46f233b89a00b8188e850c20a8",
    "voices/bf_emma.safetensors": "8878a75a6661305849eeb1d6293a7177250193616e161b4c3100636434dfe69f",
    "voices/bf_isabella.safetensors": "f7b6076f025649699fcfed1a6debf13049a87afdc7aafc8c72b7d81246db6ead",
    "voices/bf_lily.safetensors": "ee77a419046a765420ac82cb46e8b8cf5754a0b9d20c340fece1d4b18be7ecdb",
    "voices/bm_daniel.safetensors": "b195dec592ee024f57ddc5bf481464596082ba60998a2a295eba90bfc1064f4b",
    "voices/bm_fable.safetensors": "9fa80184e96d016a744bc13b0b2e7695e55d6b855556fa003325cb1e5ebf2c2b",
    "voices/bm_george.safetensors": "a3d9b8995cbbe5536f954b6be2a0f1f312f077118ba0d4d2178fc41dc8306672",
    "voices/bm_lewis.safetensors": "e1e68013c21a141efe527aaec561e1174c2f5a6951b3bcecc8396adab315b247",
}
# Bytes of each pinned download, measured from the snapshots above: what the
# app's progress bar counts against. Kokoro is the listed files only.
DOWNLOAD_BYTES = {
    "parakeet": 2_509_044_141,
    "whisper": 1_613_979_758,
    "kokoro": 341_742_463,
}
# The voices downloaded, as named in the app's Settings (af_heart, bf_emma...).
KOKORO_VOICES = frozenset(
    Path(name).stem for name in KOKORO_FILES if name.startswith("voices/")
)


class ModelError(RuntimeError):
    """A model is missing or damaged."""


@dataclass(frozen=True, kw_only=True)
class ModelPaths:
    kokoro_dir: Path
    # Exactly one of the two speech-to-text folders is set: the chosen one.
    parakeet_dir: Path | None = None
    whisper_dir: Path | None = None


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def ensure_models(
    download: bool = True,
    stt: str = DEFAULT_STT,
    tqdm_class: type | None = None,
    repair: bool = False,
) -> ModelPaths:
    """Return local paths to the chosen speech-to-text model and Kokoro,
    downloading them first if allowed.

    With download=False only the local cache is used, and a missing model
    raises ModelError instead of touching the network. tqdm_class, if given,
    receives the downloads' progress (see ProgressReporter). repair re-fetches
    a Kokoro file that fails its checksum, once; only the model downloader
    asks for it (the voice process never heals by itself).
    """
    if stt not in STT_MODELS:
        raise ModelError(f"Unknown speech-to-text engine: {stt!r}")
    repo, revision, weights = STT_MODELS[stt]
    # Left out when not given: the hub's own bars stay as they were.
    extra = {"tqdm_class": tqdm_class} if tqdm_class else {}
    try:
        stt_dir = Path(
            snapshot_download(repo, revision=revision, local_files_only=not download, **extra)
        )
        kokoro = {
            name: Path(
                hf_hub_download(
                    KOKORO_REPO,
                    name,
                    revision=KOKORO_REVISION,
                    local_files_only=not download,
                    **extra,
                )
            )
            for name in KOKORO_FILES
        }
    except Exception as e:  # network errors, missing cache entries
        raise ModelError(f"Speech models are not available: {e}") from e

    # Only Kokoro's files have pinned hashes; the speech-to-text weights are
    # checked for existence only, so a damaged one can't be told apart.
    for name, path in kokoro.items():
        try:
            check_file(path, KOKORO_FILES[name])
        except ModelError:
            if not (repair and download):
                raise
            try:
                path = Path(
                    hf_hub_download(
                        KOKORO_REPO,
                        name,
                        revision=KOKORO_REVISION,
                        force_download=True,
                        **extra,
                    )
                )
            except Exception as e:
                raise ModelError(f"Speech models are not available: {e}") from e
            kokoro[name] = path
            check_file(path, KOKORO_FILES[name])
    if not (stt_dir / weights).is_file():
        raise ModelError(f"{stt.capitalize()} weights missing in {stt_dir}")

    return ModelPaths(
        kokoro_dir=kokoro["config.json"].parent,
        parakeet_dir=stt_dir if stt == "parakeet" else None,
        whisper_dir=stt_dir if stt == "whisper" else None,
    )


def check_file(path: Path, expected_sha256: str) -> None:
    """Raise ModelError unless the file exists and has the expected hash.

    mlx-audio would quietly fetch a missing voice from Hugging Face, so this
    check runs before Kokoro is loaded.
    """
    if not path.is_file():
        raise ModelError(f"Model file missing: {path}")
    if sha256_of(path) != expected_sha256:
        raise ModelError(f"Model file is damaged (checksum mismatch): {path}")


def emit(event: str, **data) -> None:
    """Send one event line on stdout, in the format the app reads."""
    print("VO " + json.dumps({"event": event, **data}), flush=True)


def _repo_dir(cache: Path, repo: str) -> Path:
    return cache / ("models--" + repo.replace("/", "--"))


def downloaded_bytes(cache: Path, stt: str) -> int:
    """Bytes of the chosen engine's and Kokoro's pinned files already on disk:
    finished files by their size in the pinned snapshot, and a download that
    was stopped by what it left behind (*.incomplete)."""
    repo, revision, _ = STT_MODELS[stt]
    total = 0
    for name, rev in ((repo, revision), (KOKORO_REPO, KOKORO_REVISION)):
        repo_dir = _repo_dir(cache, name)
        for root, _dirs, files in os.walk(repo_dir / "snapshots" / rev):
            for f in files:
                try:
                    total += (Path(root) / f).stat().st_size  # follows the link
                except OSError:  # not linked yet, or just replaced
                    pass
        for part in (repo_dir / "blobs").glob("*.incomplete"):
            try:
                total += part.stat().st_size
            except OSError:
                pass
    return total


class ProgressReporter:
    """While active, prints a progress line whenever the downloaded bytes
    change, at most 1/interval times a second.

    The bytes come from the downloader's own progress bars (tqdm_class): the
    cache folder can't show them, because hf_xet, which downloads the big
    files, leaves the .incomplete file empty until it is done (measured with
    huggingface_hub 2.4 and hf_xet 1.8, the locked versions). Only the
    network-bytes bars count, not the "reconstructing" ones that count the
    same bytes again as they are written. Bytes already on disk when the
    download starts are added, so a resumed download starts where it was.
    Never goes backwards or past the total.
    """

    def __init__(
        self,
        stt: str,
        cache: Path | None = None,
        interval: float = 0.25,
        send: Callable[..., None] = emit,
    ):
        self.stt, self.interval, self.send = stt, interval, send
        cache = cache if cache is not None else Path(constants.HF_HUB_CACHE)
        self.total = DOWNLOAD_BYTES[stt] + DOWNLOAD_BYTES["kokoro"]
        self._base = downloaded_bytes(cache, stt)
        self._received = 0
        self._last = -1
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self.tqdm_class = self._make_tqdm_class()

    def _make_tqdm_class(self) -> type:
        reporter = self
        quiet = open(os.devnull, "w")  # the bars draw nowhere

        class CountingTqdm(hf_tqdm):
            def __init__(self, *args, **kwargs):
                desc = str(kwargs.get("desc") or "").lower()
                self._counts = kwargs.get("unit") == "B" and "reconstruct" not in desc
                kwargs["file"] = quiet
                super().__init__(*args, **kwargs)

            def update(self, n=1):
                if self._counts and n:
                    reporter.add(n)
                return super().update(n)

        return CountingTqdm

    def add(self, received: int) -> None:
        with self._lock:
            self._received = max(0, self._received + int(received))

    def poll(self) -> None:
        with self._lock:
            done = min(self._base + self._received, self.total)
        if done > self._last:
            self._last = done
            self.send("progress", bytes=done, total=self.total)

    def _run(self) -> None:
        while not self._stop.wait(self.interval):
            self.poll()

    def __enter__(self) -> "ProgressReporter":
        self.poll()
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self._stop.set()
        self._thread.join()


def main(argv: list[str]) -> int:
    # `uv run python models.py` downloads Parakeet + Kokoro ahead of the first
    # run; `... models.py whisper` downloads Whisper + Kokoro. The app adds
    # --progress to get the progress and result as "VO {...}" lines.
    progress = "--progress" in argv
    args = [a for a in argv if a != "--progress"]
    stt = args[0] if args else DEFAULT_STT
    try:
        if stt not in STT_MODELS:
            raise ModelError(f"Unknown speech-to-text engine: {stt!r}")
        if progress:
            with ProgressReporter(stt) as reporter:
                ensure_models(
                    download=True, stt=stt, tqdm_class=reporter.tqdm_class, repair=True
                )
            reporter.send("progress", bytes=reporter.total, total=reporter.total)
            emit("done")
            return 0
        paths = ensure_models(download=True, stt=stt, repair=True)
    except ModelError as e:
        if not progress:
            raise
        emit("error", text=str(e))
        return 1
    print(f"{stt.capitalize()}: {paths.parakeet_dir or paths.whisper_dir}")
    print(f"Kokoro:  {paths.kokoro_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
