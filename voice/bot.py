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

Phase 2 pipeline (repeats what you say):
  WebRTC in -> Silero VAD -> Whisper (MLX) -> user turns -> Echo -> Kokoro -> WebRTC out
When you start speaking, the user-turn processor broadcasts an interruption,
which makes Kokoro and the output transport drop whatever is still queued.
"""

import asyncio
import json
import os
import signal
import sys

import numpy as np
from aiohttp import web
from loguru import logger
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    Frame,
    TranscriptionFrame,
    TTSSpeakFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.kokoro.tts import KokoroTTSService
from pipecat.services.whisper.stt import WhisperSTTServiceMLX
from pipecat.transcriptions.language import Language
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.turns.user_start import VADUserTurnStartStrategy
from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_processor import UserTurnProcessor
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from models import ModelError, ModelPaths, ensure_models
from server import create_app

# Speech must last this long before it counts as the user talking (and
# interrupts the app). Lower reacts faster but lets short noises interrupt.
VAD_START_SECS = 0.15
# Silence after speech before the VAD reports the end of a segment.
VAD_STOP_SECS = 0.3
# Further silence before the user's turn counts as finished.
TURN_END_SECS = 0.5


def emit(event: str, **data) -> None:
    """Send one event line to Electron main on stdout."""
    print("VO " + json.dumps({"event": event, **data}), flush=True)


class Echo(FrameProcessor):
    """Phase 2 stand-in for the bridge: speaks back each transcript.

    Each transcript is spoken as it arrives rather than at the end of the
    user's turn: turn-end frames are system frames, which can overtake the
    data frame carrying the transcript.
    """

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, TranscriptionFrame):
            # Consumed: the TTS service must not see the transcript itself.
            if frame.text.strip():
                await self.push_frame(TTSSpeakFrame(frame.text.strip()))
            return
        await self.push_frame(frame, direction)


def build_worker(connection: SmallWebRTCConnection, paths: ModelPaths, voice: str) -> PipelineWorker:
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
        )
    )
    turns = UserTurnProcessor(
        user_turn_strategies=UserTurnStrategies(
            start=[VADUserTurnStartStrategy()],
            stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=TURN_END_SECS)],
        )
    )
    tts = KokoroTTSService(
        model_path=str(paths.kokoro_model),
        voices_path=str(paths.kokoro_voices),
        settings=KokoroTTSService.Settings(voice=voice, language=Language.EN),
    )
    pipeline = Pipeline([transport.input(), vad, stt, turns, Echo(), tts, transport.output()])
    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000),
        # Always listening: never end the session because the user is quiet.
        idle_timeout_secs=None,
    )

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _client):
        logger.info("Client disconnected; ending the session")
        await worker.cancel()

    return worker


def warm_up(paths: ModelPaths) -> None:
    """Load Whisper once so the first real utterance doesn't wait for it."""
    import mlx_whisper

    mlx_whisper.transcribe(
        np.zeros(16000, dtype=np.float32), path_or_hf_repo=str(paths.whisper_dir), language="en"
    )


async def wait_for_exit() -> None:
    """Return on SIGTERM/SIGINT, or when stdin closes (the parent app is gone)."""
    loop = asyncio.get_running_loop()
    done = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, done.set)

    async def watch_stdin():
        await asyncio.to_thread(sys.stdin.buffer.read)
        done.set()

    watcher = asyncio.create_task(watch_stdin())
    await done.wait()
    watcher.cancel()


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

    emit("status", text="Preparing speech models (the first run downloads about 2 GB)…")
    try:
        paths = await asyncio.to_thread(ensure_models, True)
    except ModelError as e:
        emit("error", text=str(e))
        return 1
    emit("status", text="Loading speech models…")
    await asyncio.to_thread(warm_up, paths)

    sessions: set[asyncio.Task] = set()

    async def on_connection(connection: SmallWebRTCConnection) -> None:
        runner = WorkerRunner(handle_sigint=False)
        await runner.add_workers(build_worker(connection, paths, voice))
        session = asyncio.create_task(runner.run())
        sessions.add(session)
        session.add_done_callback(sessions.discard)

    app = create_app(secret, allowed_origin, on_connection)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", port)
    await site.start()
    bound_port = runner.addresses[0][1]
    logger.info(f"Voice process listening on 127.0.0.1:{bound_port}")
    emit("ready", port=bound_port)

    await wait_for_exit()
    logger.info("Shutting down")
    await runner.cleanup()  # closes the WebRTC connection, which ends the session
    for session in list(sessions):
        session.cancel()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
