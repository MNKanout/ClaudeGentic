"""Voice Orchestrator's local voice process.

Electron main starts it with `uv run python bot.py` and these environment
variables:

- VO_SECRET: per-launch secret every request must carry (required).
- VO_ALLOWED_ORIGIN: the renderer's origin, for CORS (required).
- VO_PORT: port to listen on; 0 or unset picks a free one.
- VO_KOKORO_VOICE: Kokoro voice name (default af_heart).

It prints one JSON event per line on stdout, prefixed with "VO ":
  {"event": "status", "text": ...}   while preparing (model download, warm-up)
  {"event": "ready", "port": N}       once it accepts connections
  {"event": "error", "text": ...}     when it cannot start
It exits when stdin closes, so it never outlives the app that started it.

Pipeline:
  WebRTC in -> Silero VAD -> Whisper (MLX) -> ElectronBridge -> Kokoro -> WebRTC out
ElectronBridge (electron_bridge.py) decides when the user's turn ends, sends
the transcript to Electron main over the control WebSocket, and speaks the
reply sentences Electron sends back. When you start speaking it broadcasts an
interruption, which makes Kokoro and the output transport drop whatever is
still queued, and tells Electron to interrupt the orchestrator.
"""

import os

# Nothing may leave this machine. onnxruntime (used by Silero VAD and Kokoro)
# otherwise sends usage telemetry to Microsoft; Hugging Face sends some on
# downloads. Set before those libraries are imported.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["DO_NOT_TRACK"] = "1"

import asyncio
import json
import signal
import sys
import threading
import time

import numpy as np
import pipecat.services.kokoro.tts as pipecat_kokoro
from aiohttp import web
from kokoro_onnx import Kokoro
from loguru import logger
from pipecat.audio.turn.smart_turn.base_smart_turn import SmartTurnParams
from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker, ProcessorUnusablePolicy
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.services.kokoro.tts import KokoroTTSService
from pipecat.services.whisper.stt import WhisperSTTServiceMLX
from pipecat.transcriptions.language import Language
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.turns.user_start import VADUserTurnStartStrategy
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from electron_bridge import Control, ElectronBridge
from models import ModelError, ModelPaths, ensure_models
from server import create_app

# Speech must last this long before it counts as the user talking (and
# interrupts the app). Silero judges 32 ms windows, so 0.1 s is 3 of them.
# Lower reacts faster but lets short noises interrupt; 0.15 s (5 windows)
# measured about 60 ms slower to stop the app's speech.
VAD_START_SECS = 0.1
# Silence after speech before the VAD reports the end of a segment. At each
# one, Smart Turn (below) judges whether the user has finished.
VAD_STOP_SECS = 0.2
# The longest pause the app waits through when the user sounds mid-sentence.
# Smart Turn, a small model bundled with Pipecat that runs on this machine,
# listens to how the speech ends: a finished sentence ends the turn at once,
# a trailing-off one waits for more, up to this long. A fixed silence timer
# (0.65 s before) cut users off whenever they paused to think.
MAX_PAUSE_SECS = 3.0
# How long a turn may wait for Whisper to transcribe its last piece of speech.
# A turn ends as soon as that piece's text is in, so this costs nothing when
# Whisper is quick. Pipecat's default (1 s) was too short when the Mac is
# busy: the turn ended with an earlier piece's text, and the last words
# ("... Tell me what it found.") arrived after it and were lost.
STT_WAIT_SECS = 3.0


def emit(event: str, **data) -> None:
    """Send one event line to Electron main on stdout."""
    print("VO " + json.dumps({"event": event, **data}), flush=True)


def build_worker(
    connection: SmallWebRTCConnection, paths: ModelPaths, voice: str, control: Control
) -> PipelineWorker:
    transport = SmallWebRTCTransport(
        webrtc_connection=connection,
        params=TransportParams(audio_in_enabled=True, audio_out_enabled=True),
    )
    vad = VADProcessor(
        vad_analyzer=SileroVADAnalyzer(
            params=VADParams(start_secs=VAD_START_SECS, stop_secs=VAD_STOP_SECS)
        )
    )
    stt = WhisperSTTServiceMLX(
        settings=WhisperSTTServiceMLX.Settings(
            model=str(paths.whisper_dir), language=Language.EN, temperature=0.0
        ),
        ttfs_p99_latency=STT_WAIT_SECS,
    )
    bridge = ElectronBridge(
        control,
        user_turn_strategies=UserTurnStrategies(
            start=[VADUserTurnStartStrategy()],
            stop=[
                TurnAnalyzerUserTurnStopStrategy(
                    turn_analyzer=LocalSmartTurnAnalyzerV3(
                        params=SmartTurnParams(stop_secs=MAX_PAUSE_SECS)
                    )
                )
            ],
        )
    )
    tts = KokoroTTSService(
        model_path=str(paths.kokoro_model),
        voices_path=str(paths.kokoro_voices),
        settings=KokoroTTSService.Settings(voice=voice, language=Language.EN),
    )
    pipeline = Pipeline([transport.input(), vad, stt, bridge, tts, transport.output()])
    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000),
        # Always listening: never end the session because the user is quiet.
        idle_timeout_secs=None,
        # If a part breaks for good (for example the audio output timing out
        # after the window froze), end the session rather than run on silently.
        # The connection is then closed and the window reconnects.
        processor_unusable_policy=ProcessorUnusablePolicy.CANCEL,
    )

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _client):
        logger.info("Client disconnected; ending the session")
        await worker.cancel()

    return worker


_kokoro_models: dict[tuple[str, str], Kokoro] = {}


def shared_kokoro(model_path: str, voices_path: str) -> Kokoro:
    """One Kokoro model for the whole process.

    Pipecat's Kokoro service loads its own model for every WebRTC session, and
    a fresh model speaks its first sentence about twice as slowly. Sharing one
    that warm_up() has already used keeps the first reply quick and saves the
    memory of a second copy during reconnects.
    """
    key = (model_path, voices_path)
    if key not in _kokoro_models:
        _kokoro_models[key] = Kokoro(model_path, voices_path)
    return _kokoro_models[key]


pipecat_kokoro.Kokoro = shared_kokoro


def warm_up(paths: ModelPaths) -> None:
    """Load Whisper and Kokoro once, so the first turn doesn't wait for them."""
    import mlx_whisper

    mlx_whisper.transcribe(
        np.zeros(16000, dtype=np.float32), path_or_hf_repo=str(paths.whisper_dir), language="en"
    )
    kokoro = shared_kokoro(str(paths.kokoro_model), str(paths.kokoro_voices))
    voice = "af_heart" if "af_heart" in kokoro.voices else kokoro.voices.files[0]
    kokoro.create("Ready.", voice=voice, lang="en-us")


def watch_for_exit() -> asyncio.Event:
    """An event set on SIGTERM/SIGINT, or when stdin closes (the app is gone).

    Started first thing, so a first-run model download doesn't outlive the
    app either: until the server is up, a closed stdin exits at once.
    """
    loop = asyncio.get_running_loop()
    done = asyncio.Event()

    def on_signal():
        if _exit_hard_while_preparing and not _serving.is_set():
            os._exit(0)  # a download or model load can't be interrupted
        done.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, on_signal)

    def watch_stdin():
        try:
            fd = sys.stdin.fileno()
        except (OSError, ValueError):
            return  # no real stdin (for example under pytest)
        try:
            while os.read(fd, 65536):
                pass
        except OSError:
            pass
        if _exit_hard_while_preparing and not _serving.is_set():
            os._exit(0)  # still downloading or loading models: nothing to clean up
        try:
            loop.call_soon_threadsafe(done.set)
        except RuntimeError:  # the loop has already closed
            pass

    # A daemon thread rather than asyncio.to_thread: asyncio.run() waits for
    # its worker threads on exit, so a read still blocked on an open stdin
    # would keep the process alive after SIGTERM. It reads the raw file
    # descriptor because a daemon thread blocked inside sys.stdin.buffer
    # holds its lock and crashes the interpreter at shutdown.
    threading.Thread(target=watch_stdin, daemon=True).start()
    return done


# Set once the server accepts connections.
_serving = threading.Event()
# Only when run as the app's voice process (not when tests import main()).
_exit_hard_while_preparing = False


async def main() -> int:
    secret = os.environ.get("VO_SECRET", "")
    allowed_origin = os.environ.get("VO_ALLOWED_ORIGIN", "")
    if len(secret) < 32 or not allowed_origin:
        emit("error", text="VO_SECRET and VO_ALLOWED_ORIGIN must be set by the app.")
        return 2
    port = int(os.environ.get("VO_PORT") or 0)
    voice = os.environ.get("VO_KOKORO_VOICE") or "af_heart"

    logger.remove()
    logger.add(sys.stderr, level=os.environ.get("VO_LOG_LEVEL", "INFO"))
    exit_requested = watch_for_exit()

    emit("status", text="Preparing speech models (the first run downloads about 2 GB)…")
    try:
        paths = await asyncio.to_thread(ensure_models, True)
    except ModelError as e:
        logger.error(str(e))
        emit(
            "error",
            text="The speech models are missing or damaged. To download them: "
            "cd voice && uv run python models.py",
        )
        return 1
    emit("status", text="Loading speech models…")
    await asyncio.to_thread(warm_up, paths)

    sessions: set[asyncio.Task] = set()
    control = Control(start_epoch=int(time.time() * 1000))

    async def run_session(connection: SmallWebRTCConnection) -> None:
        try:
            runner = WorkerRunner(handle_sigint=False)
            await runner.add_workers(build_worker(connection, paths, voice, control))
            await runner.run()
        finally:
            # However the session ended (or failed to start), drop its
            # connection, so the window notices and connects again.
            await connection.disconnect()

    async def on_connection(connection: SmallWebRTCConnection) -> None:
        session = asyncio.create_task(run_session(connection))
        sessions.add(session)
        session.add_done_callback(sessions.discard)

    app = create_app(secret, allowed_origin, on_connection, control.handle)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", port)
    await site.start()
    bound_port = runner.addresses[0][1]
    logger.info(f"Voice process listening on 127.0.0.1:{bound_port}")
    _serving.set()
    emit("ready", port=bound_port)

    await exit_requested.wait()
    logger.info("Shutting down")
    if _exit_hard_while_preparing:
        # Never outlive the app because a session would not stop: give the
        # clean shutdown 5 s, then exit regardless.
        watchdog = threading.Timer(5, os._exit, args=(0,))
        watchdog.daemon = True
        watchdog.start()
    try:
        # Closes the WebRTC connection, which ends the session.
        await asyncio.wait_for(runner.cleanup(), timeout=2)
    except TimeoutError:
        logger.warning("Shutdown timed out")
    for session in list(sessions):
        session.cancel()
    return 0


if __name__ == "__main__":
    _exit_hard_while_preparing = True
    code = asyncio.run(main())
    sys.stdout.flush()
    sys.stderr.flush()
    # Exit now, even if a library left a non-daemon thread running.
    os._exit(code)
