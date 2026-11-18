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
    assert sent[-1]["text"].startswith("Speech models are not available: offline")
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
    """bot.main() in a child process, with stdout read line by line."""

    def __init__(self):
        env = {
            **os.environ,
            "VO_SECRET": SECRET,
            "VO_ALLOWED_ORIGIN": ORIGIN,
            "VO_PORT": "0",
            "VO_LOG_LEVEL": "WARNING",
        }
        self.proc = subprocess.Popen(
            [sys.executable, "-c", DRIVER],
            cwd=VOICE_DIR,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        self.lines: queue.Queue[str] = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            self.lines.put(line.rstrip("\n"))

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
