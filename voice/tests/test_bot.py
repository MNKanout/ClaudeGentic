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
from types import SimpleNamespace

import aiohttp
import numpy as np
import pytest
from aiohttp import web
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from pipecat.frames.frames import StartFrame
from pipecat.processors.frame_processor import FrameProcessor

import bot
from models import ModelError, ModelPaths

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

    def no_models(_download, _stt=None):
        raise AssertionError("must not touch the models")

    monkeypatch.setattr(bot, "ensure_models", no_models)
    assert asyncio.run(bot.main()) == 2
    assert [e["event"] for e in events(capsys.readouterr().out)] == ["error"]


def test_reports_missing_models_and_exits(monkeypatch, capsys, quiet_logger):
    monkeypatch.setenv("VO_SECRET", SECRET)
    monkeypatch.setenv("VO_ALLOWED_ORIGIN", ORIGIN)
    monkeypatch.delenv("VO_STT", raising=False)
    calls = []

    def missing(download, stt):
        calls.append((download, stt))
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
    assert calls == [(True, "parakeet")]


@pytest.mark.parametrize("stt", ["parakeet", "whisper"])
def test_packaged_app_points_to_settings_not_the_terminal(
    monkeypatch, capsys, quiet_logger, stt
):
    monkeypatch.setenv("VO_SECRET", SECRET)
    monkeypatch.setenv("VO_ALLOWED_ORIGIN", ORIGIN)
    monkeypatch.setenv("VO_STT", stt)
    monkeypatch.setenv("VO_PACKAGED", "1")

    def missing(_download, _stt):
        raise ModelError("Speech models are not available: offline")

    monkeypatch.setattr(bot, "ensure_models", missing)
    assert asyncio.run(bot.main()) == 1
    error = events(capsys.readouterr().out)[-1]
    assert error["text"].endswith("In Settings, under Voice setup, choose Repair.")
    assert "uv run" not in error["text"]


@pytest.mark.parametrize(
    "stt, asked, size, advice",
    [
        (None, "parakeet", "about 3 GB", "Or switch Speech recognition to Whisper in Settings."),
        ("whisper", "whisper", "about 2 GB", "cd voice && uv run python models.py whisper"),
    ],
    ids=["unset", "whisper"],
)
def test_prepares_the_speech_model_vo_stt_names(
    monkeypatch, capsys, quiet_logger, stt, asked, size, advice
):
    monkeypatch.setenv("VO_SECRET", SECRET)
    monkeypatch.setenv("VO_ALLOWED_ORIGIN", ORIGIN)
    if stt is None:
        monkeypatch.delenv("VO_STT", raising=False)
    else:
        monkeypatch.setenv("VO_STT", stt)
    calls = []

    def missing(download, stt):
        calls.append((download, stt))
        raise ModelError("Speech models are not available: offline")

    monkeypatch.setattr(bot, "ensure_models", missing)
    assert asyncio.run(bot.main()) == 1
    status, error = events(capsys.readouterr().out)
    assert calls == [(True, asked)]
    assert size in status["text"]
    assert error["text"].endswith(advice)


def test_refuses_an_unknown_speech_to_text_engine(monkeypatch, capsys, quiet_logger):
    monkeypatch.setenv("VO_SECRET", SECRET)
    monkeypatch.setenv("VO_ALLOWED_ORIGIN", ORIGIN)
    monkeypatch.setenv("VO_STT", "nonsense")

    def no_models(_download, _stt=None):
        raise AssertionError("must not touch the models")

    monkeypatch.setattr(bot, "ensure_models", no_models)
    assert asyncio.run(bot.main()) == 2
    sent = events(capsys.readouterr().out)
    assert [e["event"] for e in sent] == ["error"]
    assert "'nonsense'" in sent[0]["text"]


# --- The real process, as Electron starts it (models stubbed) ----------------

DRIVER = """
import asyncio, sys
from pathlib import Path
import bot
from models import ModelPaths
fake = ModelPaths(kokoro_dir=Path("/nonexistent"), whisper_dir=Path("/nonexistent"))
bot.ensure_models = lambda download, stt: fake
bot.warm_up = lambda paths, voice: None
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
    # bot really pulls both in at import (Silero VAD uses onnxruntime).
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

def ensure_models(download, stt):
    if {mode!r} == "download":
        time.sleep(60)  # a first-run download that the app quitting must stop
        print("download finished", flush=True)
    return models.ModelPaths(kokoro_dir=Path("/nonexistent"), whisper_dir=Path("/nonexistent"))

models.ensure_models = ensure_models  # bot imports it from here
import mlx_whisper
mlx_whisper.transcribe = lambda *args, **kwargs: None  # warm_up without a model

class FakeKokoro:
    def parameters(self):
        return []
    def generate(self, *args, **kwargs):
        return iter(())

import mlx_audio.tts.utils
mlx_audio.tts.utils.load_model = lambda *args, **kwargs: FakeKokoro()  # bot loads it from here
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


# --- Round 3: every session closes its connection, however it ends ----------

NO_MODELS = ModelPaths(kokoro_dir=Path("/nonexistent"), whisper_dir=Path("/nonexistent"))


@pytest.fixture
def in_process(monkeypatch, quiet_logger):
    """bot.main() in this process, with the models, the HTTP routes and the
    exit signal replaced. Hands out main()'s on_connection and its stop event.
    No real signal handlers are installed."""
    monkeypatch.setenv("VO_SECRET", SECRET)
    monkeypatch.setenv("VO_ALLOWED_ORIGIN", ORIGIN)
    monkeypatch.setenv("VO_PORT", "0")
    monkeypatch.setattr(bot, "ensure_models", lambda download, stt: NO_MODELS)
    monkeypatch.setattr(bot, "warm_up", lambda paths, voice: None)
    # main() sets this; keep the module's own one untouched for other tests.
    monkeypatch.setattr(bot, "_serving", threading.Event())
    handles = SimpleNamespace(on_connection=None, stop=None)

    def create_app(_secret, _origin, on_connection, _control=None):
        handles.on_connection = on_connection
        return web.Application()

    def watch_for_exit():
        handles.stop = asyncio.Event()
        return handles.stop

    monkeypatch.setattr(bot, "create_app", create_app)
    monkeypatch.setattr(bot, "watch_for_exit", watch_for_exit)
    return handles


def run_main(handles, scenario) -> int:
    """Run bot.main() until it serves, then the scenario, then ask it to exit."""

    async def run():
        main = asyncio.create_task(bot.main())
        while handles.on_connection is None or not bot._serving.is_set():
            assert not main.done(), f"main() ended early: {main.result()}"
            await asyncio.sleep(0.01)
        await scenario(handles.on_connection)
        handles.stop.set()
        return await asyncio.wait_for(main, timeout=10)

    return asyncio.run(run())


class Connection:
    """Stands in for SmallWebRTCConnection: counts disconnect() calls."""

    def __init__(self):
        self.disconnects = 0
        self.closed = asyncio.Event()

    async def disconnect(self):
        self.disconnects += 1
        self.closed.set()


def fake_runner(monkeypatch, run, add_workers=None):
    """Replace bot's WorkerRunner; `run` is what its run() does."""

    class Runner:
        def __init__(self, handle_sigint):
            assert handle_sigint is False  # main() owns the signals

        async def add_workers(self, worker):
            if add_workers:
                await add_workers(worker)

        async def run(self):
            await run()

    monkeypatch.setattr(bot, "WorkerRunner", Runner)


async def ends_at_once():
    pass  # what run() does once the worker is cancelled (CANCEL policy)


async def breaks():
    raise RuntimeError("the pipeline broke")


async def runs_forever():
    await asyncio.sleep(3600)


@pytest.mark.parametrize("run", [ends_at_once, breaks], ids=["ends", "raises"])
def test_a_session_that_ends_closes_its_connection(monkeypatch, in_process, run):
    monkeypatch.setattr(bot, "build_worker", lambda connection, paths, voice, control: object())
    fake_runner(monkeypatch, run)
    connection = Connection()

    async def scenario(on_connection):
        await on_connection(connection)
        # Closing it is what makes the window notice and connect again.
        await asyncio.wait_for(connection.closed.wait(), timeout=5)

    assert run_main(in_process, scenario) == 0
    assert connection.disconnects == 1


def test_a_session_still_running_at_shutdown_closes_its_connection(monkeypatch, in_process):
    monkeypatch.setattr(bot, "build_worker", lambda connection, paths, voice, control: object())
    fake_runner(monkeypatch, runs_forever)
    connection = Connection()

    async def scenario(on_connection):
        await on_connection(connection)
        await asyncio.sleep(0.05)
        assert connection.disconnects == 0  # the session is running

    assert run_main(in_process, scenario) == 0
    assert connection.disconnects >= 1


def test_a_session_that_cannot_start_closes_its_connection(monkeypatch, in_process):
    # For example Kokoro's model failing to load for this session: without
    # closing, the window would stay connected to a pipeline that never runs.
    def build_worker(connection, paths, voice, control):
        raise RuntimeError("could not load the TTS model")

    monkeypatch.setattr(bot, "build_worker", build_worker)
    fake_runner(monkeypatch, runs_forever)
    connection = Connection()

    async def scenario(on_connection):
        await on_connection(connection)
        await asyncio.wait_for(connection.closed.wait(), timeout=5)

    assert run_main(in_process, scenario) == 0
    assert connection.disconnects == 1


class Passthrough(FrameProcessor):
    def __init__(self, *args, **kwargs):
        super().__init__()

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        await self.push_frame(frame, direction)


class Service(Passthrough):
    """A speech service's shape: Service.Settings(...) and Service(settings=...)."""

    class Settings:
        def __init__(self, **kwargs):
            self.kwargs = kwargs


class BrokenStt(Service):
    """Becomes unusable as soon as the pipeline starts (like a processor whose
    work can no longer succeed)."""

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, StartFrame):
            await self.push_error("speech recognition broke", force_treat_as_permanent=True)


class FakeTransport:
    made = []

    def __init__(self, webrtc_connection, params):
        self.connection = webrtc_connection
        self._input, self._output = Passthrough(), Passthrough()
        self.handlers = {}
        FakeTransport.made.append(self)

    def input(self):
        return self._input

    def output(self):
        return self._output

    def event_handler(self, name):
        def register(handler):
            self.handlers[name] = handler
            return handler

        return register


async def session_closes(connection, timeout=10):
    """Wait for the session to close its connection. If it doesn't, end the
    session through its transport before failing: a pipecat session left
    running would hang asyncio.run() at exit instead of failing the test."""
    try:
        await asyncio.wait_for(connection.closed.wait(), timeout)
    except TimeoutError:
        for transport in FakeTransport.made:
            await transport.handlers["on_client_disconnected"](transport, None)
        await asyncio.sleep(0.5)
        raise AssertionError("the session did not close its connection") from None


@pytest.fixture
def light_pipeline(monkeypatch):
    """bot.build_worker with the transport, VAD, Whisper and Kokoro replaced by
    light stand-ins; the pipeline, its worker and its policies are real."""
    FakeTransport.made = []
    monkeypatch.setattr(bot, "SmallWebRTCTransport", FakeTransport)
    monkeypatch.setattr(bot, "SileroVADAnalyzer", lambda **kwargs: None)
    monkeypatch.setattr(bot, "VADProcessor", Passthrough)
    monkeypatch.setattr(bot, "WhisperSTTServiceMLX", BrokenStt)
    monkeypatch.setattr(bot, "MlxKokoroTTSService", Service)


def test_a_part_that_breaks_cancels_the_session_and_closes_the_connection(
    in_process, light_pipeline
):
    connection = Connection()

    async def scenario(on_connection):
        await on_connection(connection)
        await session_closes(connection)

    assert run_main(in_process, scenario) == 0
    assert connection.disconnects == 1
    assert FakeTransport.made[0].connection is connection


def test_the_window_leaving_cancels_the_session(monkeypatch, in_process, light_pipeline):
    monkeypatch.setattr(bot, "WhisperSTTServiceMLX", Service)  # nothing breaks
    connection = Connection()

    async def scenario(on_connection):
        await on_connection(connection)
        await asyncio.sleep(0.2)
        assert connection.disconnects == 0  # the session runs while connected
        transport = FakeTransport.made[0]
        await transport.handlers["on_client_disconnected"](transport, None)
        await session_closes(connection)

    assert run_main(in_process, scenario) == 0
    assert connection.disconnects == 1


# --- Round 3: SIGTERM/SIGINT while preparing exit at once ---------------------


def captured_signal_handler(monkeypatch):
    """watch_for_exit()'s SIGTERM handler, captured instead of installed.

    os._exit must never run inside pytest: the stdin watcher thread is not
    started (under `pytest -s` it would see stdin close), and os._exit is
    recorded instead of run. The hard exit itself is tested in subprocesses.
    """
    exits = []
    monkeypatch.setattr(bot.os, "_exit", lambda code: exits.append(code))
    monkeypatch.setattr(
        bot, "threading", SimpleNamespace(Thread=lambda **kwargs: SimpleNamespace(start=lambda: None))
    )
    result = {}

    async def capture():
        loop = asyncio.get_running_loop()
        handlers = {}
        monkeypatch.setattr(loop, "add_signal_handler", lambda sig, cb: handlers.setdefault(sig, cb))
        done = bot.watch_for_exit()
        assert set(handlers) == {signal.SIGTERM, signal.SIGINT}
        result["handler"], result["done"] = handlers[signal.SIGTERM], done

    asyncio.run(capture())
    return result["handler"], result["done"], exits


@pytest.mark.parametrize(
    "hard, serving", [(False, False), (True, True)], ids=["imported", "serving"]
)
def test_signal_asks_for_the_normal_shutdown_unless_preparing(monkeypatch, hard, serving):
    # Imported (as by pytest), or once serving: a signal only sets the exit
    # event, so main() closes the WebRTC connection. (While the real voice
    # process prepares it exits at once: see the __main__ tests below.)
    monkeypatch.setattr(bot, "_exit_hard_while_preparing", hard)
    monkeypatch.setattr(bot, "_serving", threading.Event())
    if serving:
        bot._serving.set()
    handler, done, exits = captured_signal_handler(monkeypatch)
    handler()
    assert exits == []
    assert done.is_set()


# bot.py as __main__ with the models step replaced; "warm-up" never finishes.
SLOW_WARM_UP_DRIVER = MAIN_DRIVER.replace(
    "mlx_whisper.transcribe = lambda *args, **kwargs: None",
    "mlx_whisper.transcribe = lambda *args, **kwargs: time.sleep(60)",
)


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGINT], ids=["SIGTERM", "SIGINT"])
@pytest.mark.parametrize("stage", ["download", "warm-up"])
def test_as_main_a_signal_while_preparing_exits_at_once(bot_factory, sig, stage):
    driver = (
        MAIN_DRIVER.format(mode="download")
        if stage == "download"
        else SLOW_WARM_UP_DRIVER.format(mode="ready")
    )
    process = bot_factory(driver)
    process.wait_for_status()
    time.sleep(1)  # well inside the slow step
    assert process.proc.poll() is None
    started = time.monotonic()
    process.proc.send_signal(sig)
    assert process.proc.wait(timeout=10) == 0
    assert time.monotonic() - started < 5
    left = process.events_left()
    assert "ready" not in left and "error" not in left


def test_as_main_sigterm_once_serving_shuts_down_cleanly(bot_factory):
    process = bot_factory(MAIN_DRIVER.format(mode="ready"), log_level="INFO")
    process.wait_ready()
    process.proc.send_signal(signal.SIGTERM)
    assert process.proc.wait(timeout=15) == 0
    time.sleep(0.2)  # let the log reader catch up
    assert any("Shutting down" in line for line in process.log), process.log[-20:]


# --- Round 3: the app quits (or crashes) during a live call -------------------

# bot.py as __main__ with the real server, WebRTC connection and transport, and
# light stand-ins for the VAD, Whisper and Kokoro's model.
LIVE_DRIVER = MAIN_DRIVER.format(mode="ready").replace(
    'sys.argv = ["bot.py"]',
    """from pipecat.processors.frame_processor import FrameProcessor

class Passthrough(FrameProcessor):
    def __init__(self, *args, **kwargs):
        super().__init__()

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        await self.push_frame(frame, direction)

class Service(Passthrough):
    class Settings:
        def __init__(self, **kwargs):
            pass

import pipecat.audio.vad.silero, pipecat.processors.audio.vad_processor
import pipecat.services.whisper.stt
pipecat.audio.vad.silero.SileroVADAnalyzer = lambda **kwargs: None
pipecat.processors.audio.vad_processor.VADProcessor = Passthrough
pipecat.services.whisper.stt.WhisperSTTServiceMLX = Service
sys.argv = ["bot.py"]""",
)


@pytest.mark.parametrize("how", ["stdin closes", "SIGTERM"])
def test_as_main_exits_promptly_during_a_live_call(bot_factory, how):
    process = bot_factory(LIVE_DRIVER, log_level="INFO")
    port = process.wait_ready()

    async def call():
        peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))  # no STUN
        peer.addTransceiver("audio", direction="sendrecv")
        await peer.setLocalDescription(await peer.createOffer())
        async with aiohttp.ClientSession() as http:
            async with http.post(
                f"http://127.0.0.1:{port}/api/offer",
                json={"sdp": peer.localDescription.sdp, "type": "offer"},
                headers={"Authorization": f"Bearer {SECRET}"},
            ) as response:
                assert response.status == 200
                answer = await response.json()
        await peer.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
        for _ in range(500):
            if peer.connectionState == "connected":
                break
            await asyncio.sleep(0.02)
        assert peer.connectionState == "connected"
        await asyncio.sleep(0.5)  # the session is running

        started = time.monotonic()
        if how == "stdin closes":
            process.proc.stdin.close()  # Electron crashed: nobody will SIGKILL us
        else:
            process.proc.send_signal(signal.SIGTERM)
        code = await asyncio.to_thread(process.proc.wait, 15)
        elapsed = time.monotonic() - started
        await peer.close()
        return code, elapsed

    code, elapsed = asyncio.run(call())
    assert code == 0
    assert elapsed < 3  # inside Electron's grace period, before its SIGKILL
    time.sleep(0.2)
    log = process.log
    assert any("Shutting down" in line for line in log), log[-20:]
    # The live session ended through its transport, not by being cut off.
    assert any("Client disconnected; ending the session" in line for line in log), log[-20:]


# --- Kokoro on MLX: one model, the chosen voice, trimmed audio -----------------


def padded_speech(seconds: float) -> np.ndarray:
    """Speech-like audio wrapped in Kokoro's silences: 0.3 s before, 0.4 s after."""
    audio = np.zeros(int(0.7 * 24000) + int(seconds * 24000), dtype=np.float32)
    audio[7200 : 7200 + int(seconds * 24000)] = 0.3
    return audio


class FakeKokoro:
    """Stands in for mlx-audio's Kokoro model: generate() is recorded and
    yields `parts` pieces of padded speech, as the real one yields one per
    chunk of a long sentence."""

    def __init__(self, parts=1):
        self.parts = parts
        self.spoken = []

    def generate(self, text, voice, lang_code):
        self.spoken.append((text, voice, lang_code))
        for _ in range(self.parts):
            yield SimpleNamespace(audio=padded_speech(1.0))


@pytest.fixture
def fake_models(monkeypatch, tmp_path):
    import mlx_whisper

    transcribed = []
    monkeypatch.setattr(
        mlx_whisper, "transcribe", lambda audio, **kwargs: transcribed.append(kwargs)
    )
    kokoro, loaded = FakeKokoro(), []
    monkeypatch.setattr(bot, "_kokoro", None)
    monkeypatch.setattr(bot, "load_kokoro", lambda model_dir: loaded.append(model_dir) or kokoro)
    paths = ModelPaths(kokoro_dir=tmp_path / "kokoro", whisper_dir=tmp_path / "whisper")
    return SimpleNamespace(paths=paths, transcribed=transcribed, kokoro=kokoro, loaded=loaded)


@pytest.mark.parametrize("voice, accent", [("af_heart", "a"), ("bf_emma", "b"), ("bm_lewis", "b")])
def test_warm_up_speaks_in_the_chosen_voice(fake_models, voice, accent):
    """In the chosen voice, so a British one's pronunciation rules load now,
    not on the first reply."""
    bot.warm_up(fake_models.paths, voice)
    assert fake_models.loaded == [str(fake_models.paths.kokoro_dir)]
    assert fake_models.kokoro.spoken == [("Ready.", voice, accent)]
    assert fake_models.transcribed == [
        {"path_or_hf_repo": str(fake_models.paths.whisper_dir), "language": "en"}
    ]


def speak(service, text="Sure, I can do that."):
    async def frames():
        return [frame async for frame in service.run_tts(text, "ctx-1")]

    return asyncio.run(frames())


def test_every_session_speaks_with_the_model_warm_up_loaded(fake_models):
    bot.warm_up(fake_models.paths, "af_heart")
    for _ in range(2):  # the window connects, drops, connects again
        service = bot.MlxKokoroTTSService(
            model_dir=str(fake_models.paths.kokoro_dir), voice="af_heart"
        )
        speak(service)
    assert fake_models.loaded == [str(fake_models.paths.kokoro_dir)]
    assert len(fake_models.kokoro.spoken) == 3


def test_kokoro_service_sends_trimmed_24_khz_16_bit_audio(fake_models):
    from pipecat.frames.frames import TTSAudioRawFrame

    service = bot.MlxKokoroTTSService(model_dir="/k", voice="bf_emma")
    [frame] = speak(service, "Cheerio.")
    assert fake_models.kokoro.spoken == [("Cheerio.", "bf_emma", "b")]
    assert isinstance(frame, TTSAudioRawFrame)
    assert (frame.sample_rate, frame.num_channels, frame.context_id) == (24000, 1, "ctx-1")
    samples = np.frombuffer(frame.audio, dtype=np.int16)
    assert np.count_nonzero(samples) == 24000  # all of the speech
    assert samples.max() == round(0.3 * 32767)
    # Kokoro's padding (7200 samples before, 9600 after) is gone. What is
    # left is at most half a trim frame plus a step, as with kokoro-onnx.
    margin = bot.TRIM_FRAME // 2 + bot.TRIM_HOP
    assert np.argmax(samples != 0) <= margin
    assert np.argmax(samples[::-1] != 0) <= margin


def test_a_long_sentence_is_trimmed_as_a_whole(fake_models):
    """Kokoro speaks a long sentence in parts. Only the ends are trimmed: the
    silences between parts are pauses."""
    fake_models.kokoro.parts = 2
    audio = bot.kokoro_audio("/k", "A very long sentence.", "af_heart")
    sound = np.flatnonzero(audio)
    assert len(sound) == 2 * 24000
    # The first part's 0.4 s after it and the second's 0.3 s before it.
    assert np.diff(sound).max() - 1 == int(0.7 * 24000)
    margin = bot.TRIM_FRAME // 2 + bot.TRIM_HOP
    assert sound[0] <= margin and len(audio) - 1 - sound[-1] <= margin


def test_kokoro_service_reports_a_failure_as_an_error_frame(monkeypatch):
    from pipecat.frames.frames import ErrorFrame

    def broken(model_dir, text, voice):
        raise RuntimeError("out of memory")

    monkeypatch.setattr(bot, "kokoro_audio", broken)
    [frame] = speak(bot.MlxKokoroTTSService(model_dir="/k", voice="af_heart"))
    assert isinstance(frame, ErrorFrame)
    assert "out of memory" in frame.error


def test_trim_silence_cuts_where_kokoro_onnx_cut():
    """The numbers are what kokoro-onnx's own trim (librosa's) returned for
    this audio, recorded before kokoro-onnx was removed."""
    audio = np.zeros(48000, np.float32)
    audio[10000:30000] = 0.3 * np.sin(np.arange(20000) * 2 * np.pi * 220 / 24000)
    audio[30000:40000] = 1e-4  # quieter than 60 dB below the tone: silence
    audio[40000:40100] = 0.05  # a short, quiet sound: kept
    trimmed = bot.trim_silence(audio)
    assert np.array_equal(trimmed, audio[9216:41472])


def test_hearing_and_speaking_take_turns_on_the_gpu(monkeypatch):
    """Parakeet, Kokoro and Whisper all hold the same lock while they run."""
    import mlx_whisper

    ran = []

    def runs_locked(name, result):
        def run(*args, **kwargs):
            assert bot._mlx_lock.locked(), f"{name} ran without the MLX lock"
            ran.append(name)
            return result

        return run

    monkeypatch.setattr(bot, "_parakeet", "parakeet model")
    monkeypatch.setattr(bot, "_kokoro", "kokoro model")
    monkeypatch.setattr(bot, "run_parakeet", runs_locked("parakeet", "text"))
    monkeypatch.setattr(bot, "run_kokoro", runs_locked("kokoro", np.zeros(1, np.float32)))
    monkeypatch.setattr(mlx_whisper, "transcribe", runs_locked("whisper", {}))
    bot.hold_mlx_lock_in_whisper()
    bot.hold_mlx_lock_in_whisper()  # a second call must not wrap it again

    bot.parakeet_text("/p", np.zeros(4, np.float32))
    bot.kokoro_audio("/k", "Hi.", "af_heart")
    mlx_whisper.transcribe(np.zeros(4, np.float32))
    assert ran == ["parakeet", "kokoro", "whisper"]
    assert not bot._mlx_lock.locked()


def test_refuses_a_voice_it_has_not_downloaded(monkeypatch, capsys, quiet_logger):
    # mlx-audio would go looking for it on Hugging Face.
    monkeypatch.setenv("VO_SECRET", SECRET)
    monkeypatch.setenv("VO_ALLOWED_ORIGIN", ORIGIN)
    monkeypatch.setenv("VO_KOKORO_VOICE", "zf_xiaobei")  # Chinese, not downloaded

    def no_models(_download, _stt=None):
        raise AssertionError("must not touch the models")

    monkeypatch.setattr(bot, "ensure_models", no_models)
    assert asyncio.run(bot.main()) == 2
    [sent] = events(capsys.readouterr().out)
    assert sent["event"] == "error" and "'zf_xiaobei'" in sent["text"]


def test_pytorch_is_not_installed():
    # spaCy (under misaki) would load it at every start, and nothing needs it.
    import importlib.util

    assert importlib.util.find_spec("torch") is None
    assert importlib.util.find_spec("spacy_curated_transformers") is None


# The real Kokoro speaks, with every network connection refused.
REAL_KOKORO = """
import json, socket, sys
def refuse(self, address, *args, **kwargs):
    raise OSError(f"tried to connect to {address}")
socket.socket.connect = refuse
socket.socket.connect_ex = refuse

import models
from huggingface_hub import hf_hub_download
try:
    for name in models.KOKORO_FILES:
        path = hf_hub_download(models.KOKORO_REPO, name, revision=models.KOKORO_REVISION, local_files_only=True)
except Exception:
    sys.exit(3)  # not downloaded on this machine
import bot
from pathlib import Path
kokoro_dir = str(Path(path).parents[1])
seconds = {voice: len(bot.kokoro_audio(kokoro_dir, text, voice)) / 24000
           for voice, text in [("af_heart", "Sure, I can do that."), ("bf_emma", "Cheerio.")]}
print(json.dumps({"seconds": seconds, "loaded": sorted(m for m in ("torch", "transformers") if m in sys.modules)}))
"""


def test_the_real_kokoro_speaks_offline_without_pytorch():
    result = subprocess.run(
        [sys.executable, "-c", REAL_KOKORO],
        cwd=VOICE_DIR,
        capture_output=True,
        text=True,
        timeout=300,
    )
    if result.returncode == 3:
        pytest.skip("Kokoro is not downloaded: cd voice && uv run python models.py")
    assert result.returncode == 0, result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    assert report["seconds"]["af_heart"] > 0.8 and report["seconds"]["bf_emma"] > 0.4
    assert report["loaded"] == []


def test_epochs_start_from_the_clock_and_survive_reconnects(monkeypatch, in_process):
    controls = []

    def build_worker(connection, paths, voice, control):
        controls.append(control)
        return object()

    monkeypatch.setattr(bot, "build_worker", build_worker)
    fake_runner(monkeypatch, ends_at_once)
    before = int(time.time() * 1000)

    async def scenario(on_connection):
        for _ in range(2):  # the window connects, drops, connects again
            connection = Connection()
            await on_connection(connection)
            await asyncio.wait_for(connection.closed.wait(), timeout=5)

    assert run_main(in_process, scenario) == 0
    after = int(time.time() * 1000)
    assert len(controls) == 2
    assert controls[0] is controls[1]
    assert before <= controls[0].epoch <= after


# --- Turn ends: Smart Turn, and waiting for the last words ---------------------


def test_turns_end_with_smart_turn_and_wait_for_the_last_words(monkeypatch, light_pipeline):
    """A turn ends when Smart Turn judges the speech finished, not after a fixed
    silence, and it may wait for Whisper's last piece of text: with Pipecat's
    1 s default, a busy Mac ended turns before their last words were in."""
    from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy

    made = {}

    class RecordingStt(Service):
        def __init__(self, *args, **kwargs):
            made["stt"] = kwargs
            super().__init__()

    class RecordingBridge(Passthrough):
        def __init__(self, control, **kwargs):
            made["bridge"] = kwargs
            super().__init__()

    monkeypatch.setattr(bot, "WhisperSTTServiceMLX", RecordingStt)
    monkeypatch.setattr(bot, "ElectronBridge", RecordingBridge)
    paths = SimpleNamespace(whisper_dir=Path("/w"), kokoro_dir=Path("/k"), parakeet_dir=None)
    bot.build_worker(object(), paths, "af_heart", SimpleNamespace())

    assert made["stt"]["ttfs_p99_latency"] == bot.STT_WAIT_SECS >= 3.0
    stop = made["bridge"]["user_turn_strategies"].stop
    assert len(stop) == 1 and isinstance(stop[0], TurnAnalyzerUserTurnStopStrategy)
    assert bot.MAX_PAUSE_SECS >= 2.0


# --- Parakeet: the default speech-to-text model -------------------------------


def test_build_worker_uses_parakeet_when_its_folder_is_set(monkeypatch, light_pipeline):
    made = {}

    class RecordingParakeet(Passthrough):
        def __init__(self, **kwargs):
            made["stt"] = kwargs
            super().__init__()

    class NoWhisper:
        def __init__(self, *args, **kwargs):
            raise AssertionError("Whisper must not be built")

        class Settings:
            def __init__(self, **kwargs):
                raise AssertionError("Whisper must not be built")

    monkeypatch.setattr(bot, "ParakeetSTTService", RecordingParakeet)
    monkeypatch.setattr(bot, "WhisperSTTServiceMLX", NoWhisper)
    monkeypatch.setattr(bot, "ElectronBridge", lambda control, **kwargs: Passthrough())
    paths = SimpleNamespace(whisper_dir=None, parakeet_dir=Path("/p"), kokoro_dir=Path("/k"))
    bot.build_worker(object(), paths, "af_heart", SimpleNamespace())

    assert made["stt"] == {"model_dir": "/p", "ttfs_p99_latency": bot.STT_WAIT_SECS}


def test_warm_up_loads_parakeet_when_its_folder_is_set(monkeypatch, fake_models):
    heard = []
    monkeypatch.setattr(
        bot, "parakeet_text", lambda model_dir, audio: heard.append((model_dir, audio))
    )
    paths = ModelPaths(kokoro_dir=fake_models.paths.kokoro_dir, parakeet_dir=Path("/p"))
    bot.warm_up(paths, "af_heart")

    [(model_dir, audio)] = heard
    assert model_dir == "/p"
    assert audio.dtype == np.float32 and audio.shape == (16000,) and not audio.any()
    assert fake_models.transcribed == []  # mlx_whisper.transcribe was never called
    assert fake_models.kokoro.spoken == [("Ready.", "af_heart", "a")]


def test_parakeet_text_loads_the_model_once(monkeypatch):
    loaded = []
    monkeypatch.setattr(bot, "_parakeet", None)
    monkeypatch.setattr(bot, "load_parakeet", lambda model_dir: loaded.append(model_dir) or "model")
    monkeypatch.setattr(bot, "run_parakeet", lambda model, audio: f"text from {model}")
    audio = np.zeros(4, dtype=np.float32)

    assert bot.parakeet_text("/p", audio) == "text from model"
    assert bot.parakeet_text("/p", audio) == "text from model"
    assert loaded == ["/p"]


def test_load_parakeet_evaluates_the_weights_where_it_loads_them(monkeypatch):
    """MLX ties unevaluated weights to the thread that loaded them; a turn on
    another thread then fails with "There is no Stream(cpu, N) in current
    thread". Evaluating them right after loading avoids that."""
    steps = []
    model = SimpleNamespace(parameters=lambda: "weights")

    def from_pretrained(model_dir):
        steps.append("from_pretrained")
        assert model_dir == "/p"
        return model

    def evaluate(params):
        steps.append("eval")
        assert params == "weights"

    fake_core = SimpleNamespace(eval=evaluate)
    fake_mlx = SimpleNamespace(core=fake_core)
    monkeypatch.setitem(sys.modules, "mlx", fake_mlx)
    monkeypatch.setitem(sys.modules, "mlx.core", fake_core)
    monkeypatch.setitem(
        sys.modules, "parakeet_mlx", SimpleNamespace(from_pretrained=from_pretrained)
    )

    assert bot.load_parakeet("/p") is model
    assert steps == ["from_pretrained", "eval"]


def test_parakeet_service_hands_parakeet_its_float_audio(monkeypatch):
    from pipecat.frames.frames import TranscriptionFrame

    heard = []
    reply = {"text": "  Start an agent in billing. "}

    def parakeet_text(model_dir, audio):
        heard.append((model_dir, audio))
        return reply["text"]

    monkeypatch.setattr(bot, "parakeet_text", parakeet_text)
    service = bot.ParakeetSTTService(model_dir="/p")
    assert service.wants_wav_segments is False
    assert service.segment_sample_rate == 16000

    async def frames(pcm: bytes):
        return [frame async for frame in service.run_stt(pcm)]

    pcm = np.array([16384, -32768], dtype=np.int16).tobytes()
    [frame] = asyncio.run(frames(pcm))
    [(model_dir, audio)] = heard
    assert model_dir == "/p"
    assert audio.dtype == np.float32 and audio.tolist() == [0.5, -1.0]
    assert isinstance(frame, TranscriptionFrame)
    assert frame.text == "Start an agent in billing."
    assert frame.language is None

    for silent in ("", "  "):
        reply["text"] = silent
        assert asyncio.run(frames(pcm)) == []
