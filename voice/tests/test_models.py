import hashlib
import re
from pathlib import Path

import pytest

import models
from models import ModelError, check_file, ensure_models


def test_check_file_missing(tmp_path: Path):
    with pytest.raises(ModelError, match="missing"):
        check_file(tmp_path / "nope.safetensors", "0" * 64)


def test_check_file_damaged(tmp_path: Path):
    path = tmp_path / "model.safetensors"
    path.write_bytes(b"not the model")
    with pytest.raises(ModelError, match="checksum"):
        check_file(path, "0" * 64)


def test_check_file_ok(tmp_path: Path):
    path = tmp_path / "model.safetensors"
    path.write_bytes(b"model")
    check_file(path, hashlib.sha256(b"model").hexdigest())


def fake_hub(monkeypatch, tmp_path: Path, contents: dict[str, bytes], weights=True):
    calls = []
    snapshot_dir = tmp_path / "snapshot"
    snapshot_dir.mkdir()
    if weights:  # Whisper's and Parakeet's, so either engine finds its own
        (snapshot_dir / "weights.safetensors").write_bytes(b"w")
        (snapshot_dir / "model.safetensors").write_bytes(b"p")

    def snapshot_download(repo, revision, local_files_only):
        calls.append(("snapshot", repo, revision, local_files_only))
        return str(snapshot_dir)

    def hf_hub_download(repo, name, revision, local_files_only):
        calls.append(("file", repo, name, revision, local_files_only))
        path = tmp_path / "kokoro" / name  # like a snapshot: voices/ inside
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents[name])
        return str(path)

    monkeypatch.setattr(models, "snapshot_download", snapshot_download)
    monkeypatch.setattr(models, "hf_hub_download", hf_hub_download)
    return calls


def test_ensure_models_uses_pinned_revisions_and_verifies(monkeypatch, tmp_path: Path):
    contents = {name: name.encode() for name in models.KOKORO_FILES}
    monkeypatch.setattr(
        models,
        "KOKORO_FILES",
        {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()},
    )
    calls = fake_hub(monkeypatch, tmp_path, contents)
    paths = ensure_models(download=False, stt="whisper")
    assert paths.kokoro_dir == tmp_path / "kokoro"
    assert paths.parakeet_dir is None
    assert paths.whisper_dir == tmp_path / "snapshot"
    assert ("snapshot", models.WHISPER_REPO, models.WHISPER_REVISION, True) in calls
    assert not any(models.PARAKEET_REPO in call for call in calls)
    assert all(call[-1] is True for call in calls)  # offline when download=False
    files = [call for call in calls if call[0] == "file"]
    assert sorted(call[2] for call in files) == sorted(models.KOKORO_FILES)
    assert all(call[1:4:2] == (models.KOKORO_REPO, models.KOKORO_REVISION) for call in files)


def test_ensure_models_gets_only_parakeet_by_default(monkeypatch, tmp_path: Path):
    contents = {name: name.encode() for name in models.KOKORO_FILES}
    monkeypatch.setattr(
        models,
        "KOKORO_FILES",
        {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()},
    )
    calls = fake_hub(monkeypatch, tmp_path, contents)
    paths = ensure_models(download=False)
    assert ("snapshot", models.PARAKEET_REPO, models.PARAKEET_REVISION, True) in calls
    assert not any(models.WHISPER_REPO in call for call in calls)
    assert paths.parakeet_dir == tmp_path / "snapshot"
    assert paths.whisper_dir is None


def test_ensure_models_rejects_a_tampered_kokoro_file(monkeypatch, tmp_path: Path):
    contents = {name: b"tampered" for name in models.KOKORO_FILES}
    fake_hub(monkeypatch, tmp_path, contents)
    with pytest.raises(ModelError, match="checksum"):
        ensure_models(download=False)


def test_ensure_models_reports_missing_cache(monkeypatch):
    def offline(*args, **kwargs):
        raise FileNotFoundError("not in cache")

    monkeypatch.setattr(models, "snapshot_download", offline)
    with pytest.raises(ModelError, match="not available"):
        ensure_models(download=False)


def test_ensure_models_requires_whisper_weights(monkeypatch, tmp_path: Path):
    contents = {name: name.encode() for name in models.KOKORO_FILES}
    monkeypatch.setattr(
        models,
        "KOKORO_FILES",
        {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()},
    )
    calls = fake_hub(monkeypatch, tmp_path, contents, weights=False)
    with pytest.raises(ModelError, match="Whisper"):
        ensure_models(download=False, stt="whisper")
    assert not any(models.PARAKEET_REPO in call for call in calls)
    # Parakeet's weights file does not count for Whisper.
    (tmp_path / "snapshot" / "model.safetensors").write_bytes(b"w")
    with pytest.raises(ModelError, match="Whisper"):
        ensure_models(download=False, stt="whisper")


def test_ensure_models_requires_parakeet_weights(monkeypatch, tmp_path: Path):
    contents = {name: name.encode() for name in models.KOKORO_FILES}
    monkeypatch.setattr(
        models,
        "KOKORO_FILES",
        {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()},
    )
    fake_hub(monkeypatch, tmp_path, contents, weights=False)
    # Whisper's weights file is no use to Parakeet.
    (tmp_path / "snapshot" / "weights.safetensors").write_bytes(b"w")
    with pytest.raises(ModelError, match="Parakeet"):
        ensure_models(download=False)


def test_ensure_models_refuses_an_unknown_engine(monkeypatch, tmp_path: Path):
    calls = fake_hub(monkeypatch, tmp_path, {})
    with pytest.raises(ModelError, match="Unknown"):
        ensure_models(download=False, stt="vosk")
    assert calls == []  # nothing looked up


def test_kokoro_downloads_exactly_the_voices_the_app_offers():
    """Settings offers these voices (src/main/config.ts). A voice missing from
    the download would make mlx-audio fetch it from Hugging Face mid-call."""
    config = (Path(__file__).resolve().parents[2] / "src/main/config.ts").read_text()
    offered = re.search(r"KOKORO_VOICES = \[(.*?)\]", config, re.S).group(1)
    assert models.KOKORO_VOICES == set(re.findall(r"'(\w+)'", offered))
    assert len(models.KOKORO_VOICES) == 28


def test_kokoro_files_are_pinned_by_full_checksums():
    assert {"config.json", "kokoro-v1_0.safetensors"} < set(models.KOKORO_FILES)
    assert all(re.fullmatch(r"[0-9a-f]{64}", sha) for sha in models.KOKORO_FILES.values())
    assert re.fullmatch(r"[0-9a-f]{40}", models.KOKORO_REVISION)


def test_model_paths_must_be_named():
    # Positional ModelPaths(a, b, c) once meant (whisper, kokoro model, voices).
    # Named fields keep an old call from silently meaning something else.
    with pytest.raises(TypeError):
        models.ModelPaths(Path("/k"), Path("/p"))
