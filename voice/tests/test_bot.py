"""bot.main()'s startup paths and the process lifecycle Electron relies on.

The speech models are never loaded here: ensure_models and warm_up are
replaced, so these tests run offline and fast.
"""

import asyncio
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

import bot
from models import ModelError

VOICE_DIR = Path(__file__).resolve().parent.parent
SECRET = "s" * 64
ORIGIN = "http://localhost:5173"


def events(out: str) -> list[dict]:
    return [json.loads(line[3:]) for line in out.splitlines() if line.startswith("VO ")]


@pytest.fixture
def quiet_logger(monkeypatch):
    # main() points the global loguru logger at stderr; keep pytest's alone.
    monkeypatch.setattr(bot.logger, "remove", lambda *a, **k: None)
    monkeypatch.setattr(bot.logger, "add", lambda *a, **k: 0)


@pytest.mark.parametrize(
    "env",
    [
        {},
        {"VO_SECRET": SECRET},
        {"VO_ALLOWED_ORIGIN": ORIGIN},
        {"VO_SECRET": "short", "VO_ALLOWED_ORIGIN": ORIGIN},
    ],
)
def test_refuses_to_start_without_the_launch_settings(monkeypatch, capsys, env):
    for name in ("VO_SECRET", "VO_ALLOWED_ORIGIN"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)

    def no_models(_download):
        raise AssertionError("must not touch the models")

    monkeypatch.setattr(bot, "ensure_models", no_models)
    assert asyncio.run(bot.main()) == 2
    assert [e["event"] for e in events(capsys.readouterr().out)] == ["error"]


def test_reports_missing_models_and_exits(monkeypatch, capsys, quiet_logger):
    monkeypatch.setenv("VO_SECRET", SECRET)
    monkeypatch.setenv("VO_ALLOWED_ORIGIN", ORIGIN)
    calls = []

    def missing(download):
        calls.append(download)
        raise ModelError("Speech models are not available: offline")

    def no_warm_up(_paths):
        raise AssertionError("must not warm up without models")

    monkeypatch.setattr(bot, "ensure_models", missing)
    monkeypatch.setattr(bot, "warm_up", no_warm_up)
    assert asyncio.run(bot.main()) == 1
    sent = events(capsys.readouterr().out)
    assert [e["event"] for e in sent] == ["status", "error"]
    assert sent[-1]["text"].startswith("The speech models are missing or damaged")
    assert "uv run python models.py" in sent[-1]["text"]
    assert calls == [True]


# --- The real process, as Electron starts it (models stubbed) ----------------

DRIVER = """
import asyncio, sys
from pathlib import Path
import bot
from models import ModelPaths
fake = ModelPaths(Path("/nonexistent"), Path("/nonexistent"), Path("/nonexistent"))
bot.ensure_models = lambda download: fake
bot.warm_up = lambda paths: None
sys.exit(asyncio.run(bot.main()))
"""


class Bot:
    """bot.main() in a child process, with stdout read line by line.

    With a log level, the process's log (stderr) is kept in self.log too.
    """

    def __init__(self, driver=DRIVER, log_level=None):
        env = {
            **os.environ,
            "VO_SECRET": SECRET,
            "VO_ALLOWED_ORIGIN": ORIGIN,
            "VO_PORT": "0",
            "VO_LOG_LEVEL": log_level or "WARNING",
        }
        self.proc = subprocess.Popen(
            [sys.executable, "-c", driver],
            cwd=VOICE_DIR,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE if log_level else subprocess.DEVNULL,
            text=True,
        )
        self.lines: queue.Queue[str] = queue.Queue()
        self.log: list[str] = []
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()
        if log_level:
            threading.Thread(target=self._read_log, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            self.lines.put(line.rstrip("\n"))

    def _read_log(self):
        for line in self.proc.stderr:
            self.log.append(line.rstrip("\n"))

    def wait_for_status(self, timeout=60) -> None:
        """Wait for the first status event: preparing the models has begun."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                line = self.lines.get(timeout=0.5)
            except queue.Empty:
                assert self.proc.poll() is None, "bot.py exited before preparing"
                continue
            if line.startswith("VO "):
                event = json.loads(line[3:])
                assert event["event"] == "status", event
                return
        raise AssertionError("bot.py never started preparing")

    def events_left(self) -> list[str]:
        """The events still unread (call once the process has exited)."""
        self._reader.join(timeout=5)
        names = []
        while not self.lines.empty():
            line = self.lines.get()
            if line.startswith("VO "):
                names.append(json.loads(line[3:])["event"])
        return names

    def wait_ready(self, timeout=60) -> int:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                line = self.lines.get(timeout=0.5)
            except queue.Empty:
                assert self.proc.poll() is None, "bot.py exited before it was ready"
                continue
            if line.startswith("VO "):
                event = json.loads(line[3:])
                assert event["event"] != "error", event
                if event["event"] == "ready":
                    return event["port"]
        raise AssertionError("bot.py never reported ready")

    def kill(self):
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait()


@pytest.fixture
def started_bot():
    instance = Bot()
    try:
        yield instance
    finally:
        instance.kill()


def post_offer(port: int, headers: dict) -> int:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/offer", data=b"{}", headers=headers, method="POST"
    )
    # No proxy: the request must go straight to 127.0.0.1.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=5) as response:
            return response.status
    except urllib.error.HTTPError as e:
        return e.code


def test_serves_on_localhost_with_the_secret_and_exits_when_stdin_closes(started_bot):
    port = started_bot.wait_ready()
    assert post_offer(port, {}) == 401
    # The secret arrived through the environment: with it, the request gets
    # past the guard (and fails only because "{}" is not an SDP offer).
    assert post_offer(port, {"Authorization": f"Bearer {SECRET}"}) == 400

    started_bot.proc.stdin.close()  # what happens when Electron quits or dies
    assert started_bot.proc.wait(timeout=15) == 0


def test_exits_on_sigterm_even_while_stdin_stays_open(started_bot):
    started_bot.wait_ready()
    started_bot.proc.send_signal(signal.SIGTERM)
    # The stdin reader thread must not keep the process alive.
    assert started_bot.proc.wait(timeout=15) == 0


# --- Round 2: telemetry off before import, the early stdin watcher, ----------
# --- the __main__ wiring and a bounded shutdown ------------------------------

TELEMETRY = ("ORT_DISABLE_TELEMETRY", "HF_HUB_DISABLE_TELEMETRY", "DO_NOT_TRACK")

# Records the telemetry switches at the moment onnxruntime and huggingface_hub
# are first imported, then imports the module under test.
IMPORT_SPY = """
import importlib.abc, json, os, sys
KEYS = {keys!r}
seen = {{}}
class Spy(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name in ("onnxruntime", "huggingface_hub") and name not in seen:
            seen[name] = {{key: os.environ.get(key) for key in KEYS}}
        return None
sys.meta_path.insert(0, Spy())
import {module}
import huggingface_hub.constants
print(json.dumps({{"seen": seen, "hf_off": huggingface_hub.constants.HF_HUB_DISABLE_TELEMETRY}}))
"""


def import_with_spy(module: str) -> dict:
    # Start without the switches (pytest itself has them, from importing bot),
    # or the test would prove nothing.
    env = {k: v for k, v in os.environ.items() if k not in TELEMETRY + ("DISABLE_TELEMETRY",)}
    result = subprocess.run(
        [sys.executable, "-c", IMPORT_SPY.format(keys=TELEMETRY, module=module)],
        cwd=VOICE_DIR,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert result.returncode == 0, result.stderr[-2000:]
    return json.loads(result.stdout.strip().splitlines()[-1])


def test_bot_turns_telemetry_off_before_onnxruntime_and_hugging_face_load():
    report = import_with_spy("bot")
    # bot really pulls both in at import (Silero VAD and Kokoro use onnxruntime).
    assert set(report["seen"]) == {"onnxruntime", "huggingface_hub"}
    for library, env in report["seen"].items():
        assert env == {key: "1" for key in TELEMETRY}, library
    assert report["hf_off"] is True


def test_models_alone_turns_hugging_face_telemetry_off_first():
    # `uv run python models.py` (the documented download) never imports bot.
    report = import_with_spy("models")
    assert report["seen"]["huggingface_hub"]["HF_HUB_DISABLE_TELEMETRY"] == "1"
    assert report["hf_off"] is True


def test_importing_bot_never_exits_hard():
    # The hard exit is only for the real voice process. Imported (as here, in
    # pytest), a closed stdin must only ask main() to stop, never os._exit.
    assert bot._exit_hard_while_preparing is False


# bot.py run as __main__ (as `uv run python bot.py` does), with the models
# step replaced: "download" never finishes on its own; "ready" is instant.
MAIN_DRIVER = """
import runpy, sys, time
from pathlib import Path
import models

def ensure_models(download):
    if {mode!r} == "download":
        time.sleep(60)  # a first-run download that the app quitting must stop
        print("download finished", flush=True)
    return models.ModelPaths(Path("/nonexistent"), Path("/nonexistent"), Path("/nonexistent"))

models.ensure_models = ensure_models  # bot imports it from here
import mlx_whisper
mlx_whisper.transcribe = lambda *args, **kwargs: None  # warm_up without a model
sys.argv = ["bot.py"]
runpy.run_path("bot.py", run_name="__main__")
"""


@pytest.fixture
def bot_factory():
    made = []

    def make(driver, log_level=None):
        made.append(Bot(driver, log_level))
        return made[-1]

    yield make
    for instance in made:
        instance.kill()


def test_as_main_closing_stdin_stops_a_download_at_once(bot_factory):
    process = bot_factory(MAIN_DRIVER.format(mode="download"))
    process.wait_for_status()
    time.sleep(0.5)  # well inside the "download"
    assert process.proc.poll() is None
    started = time.monotonic()
    process.proc.stdin.close()  # Electron quit or crashed
    assert process.proc.wait(timeout=10) == 0
    assert time.monotonic() - started < 5
    left = process.events_left()
    assert "ready" not in left and "error" not in left


def test_as_main_closing_stdin_once_serving_shuts_down_cleanly(bot_factory):
    # Once the server is up, a closed stdin must go through the normal
    # shutdown (which closes the WebRTC connection), not the hard exit.
    process = bot_factory(MAIN_DRIVER.format(mode="ready"), log_level="INFO")
    process.wait_ready()
    process.proc.stdin.close()
    assert process.proc.wait(timeout=15) == 0
    time.sleep(0.2)  # let the log reader catch up
    assert any("Shutting down" in line for line in process.log), process.log[-20:]


def test_as_main_flushes_its_error_and_exit_code_before_exiting():
    # bot.py ends with os._exit, which skips Python's own flushing.
    env = {k: v for k, v in os.environ.items() if k not in ("VO_SECRET", "VO_ALLOWED_ORIGIN")}
    result = subprocess.run(
        [sys.executable, "bot.py"],
        cwd=VOICE_DIR,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert result.returncode == 2
    assert [e["event"] for e in events(result.stdout)] == ["error"]


# The live connection's close never finishes (a wedged WebRTC teardown).
STUCK_SHUTDOWN_DRIVER = DRIVER.replace(
    "sys.exit(asyncio.run(bot.main()))",
    """import server
async def never_closes(self):
    await asyncio.sleep(3600)
server.Signalling.close = never_closes
sys.exit(asyncio.run(bot.main()))""",
)


def test_shutdown_is_bounded_when_closing_the_connection_hangs(bot_factory):
    process = bot_factory(STUCK_SHUTDOWN_DRIVER, log_level="WARNING")
    process.wait_ready()
    started = time.monotonic()
    process.proc.send_signal(signal.SIGTERM)
    assert process.proc.wait(timeout=15) == 0
    # 2 s for the cleanup, plus a margin; well before Electron's SIGKILL at 3 s
    # would matter only if this were unbounded.
    assert time.monotonic() - started < 5
    time.sleep(0.2)
    assert any("Shutdown timed out" in line for line in process.log), process.log[-20:]
