import hashlib
import json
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


def make_cache(tmp_path: Path, stt: str, snapshot_bytes: dict[str, int], partial: dict[str, int]):
    """A fake Hugging Face cache: finished files linked into the pinned
    snapshots, and partial downloads as *.incomplete blobs."""
    repo, revision, _ = models.STT_MODELS[stt]
    for repo_name, rev in ((repo, revision), (models.KOKORO_REPO, models.KOKORO_REVISION)):
        repo_dir = tmp_path / ("models--" + repo_name.replace("/", "--"))
        (repo_dir / "blobs").mkdir(parents=True)
        (repo_dir / "snapshots" / rev).mkdir(parents=True)
    for rel, size in snapshot_bytes.items():
        repo_name, name = rel.split(":")
        rev = revision if repo_name == repo else models.KOKORO_REVISION
        repo_dir = tmp_path / ("models--" + repo_name.replace("/", "--"))
        blob = repo_dir / "blobs" / name.replace("/", "_")
        blob.write_bytes(b"x" * size)
        link = repo_dir / "snapshots" / rev / name
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(blob)
    for repo_name, size in partial.items():
        repo_dir = tmp_path / ("models--" + repo_name.replace("/", "--"))
        (repo_dir / "blobs" / "abc.incomplete").write_bytes(b"x" * size)
    return repo, revision


def test_downloaded_bytes_counts_finished_files_and_partial_downloads(tmp_path: Path):
    repo, _ = make_cache(
        tmp_path,
        "parakeet",
        {f"{models.KOKORO_REPO}:config.json": 100, f"{models.PARAKEET_REPO}:vocab.txt": 40},
        {models.PARAKEET_REPO: 1000},
    )
    assert models.downloaded_bytes(tmp_path, "parakeet") == 100 + 40 + 1000
    assert models.downloaded_bytes(tmp_path / "missing", "parakeet") == 0


def test_downloaded_bytes_ignores_other_revisions_and_engines(tmp_path: Path):
    make_cache(tmp_path, "parakeet", {}, {})
    old = tmp_path / ("models--" + models.PARAKEET_REPO.replace("/", "--")) / "snapshots" / "old"
    old.mkdir()
    (old / "model.safetensors").write_bytes(b"x" * 500)
    whisper = tmp_path / ("models--" + models.WHISPER_REPO.replace("/", "--"))
    (whisper / "blobs").mkdir(parents=True)
    (whisper / "blobs" / "w.incomplete").write_bytes(b"x" * 700)
    assert models.downloaded_bytes(tmp_path, "parakeet") == 0


def test_progress_reporter_starts_where_the_cache_is_and_follows_received_bytes(tmp_path: Path):
    make_cache(tmp_path, "parakeet", {}, {models.PARAKEET_REPO: 10})
    sent = []
    reporter = models.ProgressReporter(
        "parakeet", cache=tmp_path, send=lambda event, **data: sent.append((event, data))
    )
    total = reporter.total
    assert total == models.DOWNLOAD_BYTES["parakeet"] + models.DOWNLOAD_BYTES["kokoro"]
    reporter.poll()
    reporter.poll()  # unchanged: nothing printed
    reporter.add(15)
    reporter.poll()
    reporter.add(-5)  # a download rewound after a retry never shows as going back
    reporter.add(total * 2)  # more than the whole: stops at the total
    reporter.poll()
    assert sent == [
        ("progress", {"bytes": 10, "total": total}),
        ("progress", {"bytes": 25, "total": total}),
        ("progress", {"bytes": total, "total": total}),
    ]


def test_progress_reporter_counts_network_bytes_only(tmp_path: Path):
    """The downloader's bars: the network-bytes ones count, the ones counting
    the same bytes again as they are written don't, nor does the file count."""
    reporter = models.ProgressReporter("whisper", cache=tmp_path, send=lambda *a, **k: None)
    bar = lambda **kw: reporter.tqdm_class(total=1000, **kw)  # noqa: E731
    bars = {
        "snapshot network": bar(desc="Downloading bytes", unit="B"),
        "file network": bar(desc="kokoro.safetensors: downloading bytes", unit="B"),
        "plain download": bar(desc="config.json", unit="B"),
        "snapshot written": bar(desc="Reconstructing (incomplete total...)", unit="B"),
        "file written": bar(desc="kokoro.safetensors: reconstructing file", unit="B"),
        "file count": bar(desc="Fetching 4 files", unit="it"),
    }
    for b in bars.values():
        b.update(100)
    assert reporter._received == 300
    reporter.add(0)
    assert reporter._received == 300


def test_ensure_models_hands_the_progress_class_to_both_downloaders(monkeypatch, tmp_path: Path):
    contents = {name: name.encode() for name in models.KOKORO_FILES}
    monkeypatch.setattr(
        models,
        "KOKORO_FILES",
        {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()},
    )
    seen = []
    snapshot_dir = tmp_path / "snapshot"
    snapshot_dir.mkdir()
    (snapshot_dir / "model.safetensors").write_bytes(b"p")

    def snapshot_download(repo, revision, local_files_only, **kw):
        seen.append(("snapshot", kw))
        return str(snapshot_dir)

    def hf_hub_download(repo, name, revision, local_files_only, **kw):
        seen.append(("file", kw))
        path = tmp_path / "kokoro" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents[name])
        return str(path)

    monkeypatch.setattr(models, "snapshot_download", snapshot_download)
    monkeypatch.setattr(models, "hf_hub_download", hf_hub_download)
    marker = object
    ensure_models(download=True, tqdm_class=marker)
    assert seen and all(kw == {"tqdm_class": marker} for _, kw in seen)
    seen.clear()
    ensure_models(download=True)  # without one, the hub's own bars stay
    assert seen and all(kw == {} for _, kw in seen)


def test_cli_progress_prints_progress_then_done(monkeypatch, tmp_path: Path, capsys):
    make_cache(tmp_path, "whisper", {}, {})
    monkeypatch.setattr(models.constants, "HF_HUB_CACHE", str(tmp_path))
    asked = []
    monkeypatch.setattr(
        models,
        "ensure_models",
        lambda download, stt, tqdm_class=None, repair=False: asked.append(
            (download, stt, repair)
        ),
    )
    assert models.main(["--progress", "whisper"]) == 0
    lines = [json.loads(l[3:]) for l in capsys.readouterr().out.splitlines() if l.startswith("VO ")]
    total = models.DOWNLOAD_BYTES["whisper"] + models.DOWNLOAD_BYTES["kokoro"]
    assert asked == [(True, "whisper", True)]
    assert lines[-2:] == [{"event": "progress", "bytes": total, "total": total}, {"event": "done"}]


def test_cli_progress_reports_a_model_error_as_an_event(monkeypatch, tmp_path: Path, capsys):
    monkeypatch.setattr(models.constants, "HF_HUB_CACHE", str(tmp_path))

    def offline(download, stt, tqdm_class=None, repair=False):
        raise ModelError("Speech models are not available: offline")

    monkeypatch.setattr(models, "ensure_models", offline)
    assert models.main(["--progress"]) == 1
    last = capsys.readouterr().out.splitlines()[-1]
    assert json.loads(last[3:]) == {
        "event": "error",
        "text": "Speech models are not available: offline",
    }


def test_cli_without_progress_still_prints_paths(monkeypatch, tmp_path: Path, capsys):
    paths = models.ModelPaths(kokoro_dir=tmp_path / "k", parakeet_dir=tmp_path / "p")
    monkeypatch.setattr(
        models, "ensure_models", lambda download, stt, repair=False: paths
    )
    assert models.main([]) == 0
    out = capsys.readouterr().out
    assert f"Parakeet: {tmp_path / 'p'}" in out and "VO " not in out


def test_repair_refetches_a_damaged_kokoro_file_once(monkeypatch, tmp_path: Path):
    contents = {name: name.encode() for name in models.KOKORO_FILES}
    monkeypatch.setattr(
        models,
        "KOKORO_FILES",
        {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()},
    )
    snapshot_dir = tmp_path / "snapshot"
    snapshot_dir.mkdir()
    (snapshot_dir / "model.safetensors").write_bytes(b"p")
    bad = "kokoro-v1_0.safetensors"
    calls = []

    def hf_hub_download(repo, name, revision, local_files_only=False, force_download=False, **kw):
        calls.append((name, force_download))
        path = tmp_path / "kokoro" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        # damaged until it is fetched again by force
        path.write_bytes(b"damaged" if name == bad and not force_download else contents[name])
        return str(path)

    monkeypatch.setattr(models, "snapshot_download", lambda *a, **k: str(snapshot_dir))
    monkeypatch.setattr(models, "hf_hub_download", hf_hub_download)
    with pytest.raises(ModelError, match="checksum"):  # the voice process never heals
        ensure_models(download=True)
    calls.clear()
    ensure_models(download=True, repair=True)
    assert [c for c in calls if c[1]] == [(bad, True)]


def test_repair_gives_up_when_the_second_copy_is_damaged_too(monkeypatch, tmp_path: Path):
    snapshot_dir = tmp_path / "snapshot"
    snapshot_dir.mkdir()
    (snapshot_dir / "model.safetensors").write_bytes(b"p")

    def hf_hub_download(repo, name, **kw):
        path = tmp_path / "kokoro" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"damaged")
        return str(path)

    monkeypatch.setattr(models, "snapshot_download", lambda *a, **k: str(snapshot_dir))
    monkeypatch.setattr(models, "hf_hub_download", hf_hub_download)
    with pytest.raises(ModelError, match="checksum"):
        ensure_models(download=True, repair=True)
