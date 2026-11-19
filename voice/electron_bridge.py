"""ElectronBridge: the one custom Pipecat processor.

It sits where an LLM would normally be. It decides when the user's turn has
ended (it is the pipeline's user-turn processor), sends the finished
transcript to Electron main over the control WebSocket, and speaks the reply
text Electron sends back, one sentence at a time.

Every time the user starts speaking, the bridge starts a new "epoch" and tells
Electron, which interrupts the orchestrator's reply. Reply text is tagged with
the epoch it answers; text from an older epoch is dropped, so nothing the app
was about to say before the user spoke can still be spoken afterwards.

Control messages (JSON over the WebSocket at /ws):
  to Electron:   {"type": "hello", "epoch": n}             when it connects
                 {"type": "user-speaking", "epoch": n, "interrupted": bool}
                     the user started talking (interrupted: over the app's speech)
                 {"type": "transcript", "text": ..., "epoch": n, "overlap": bool}
                     their turn ended (overlap: some of it began while the app
                     was speaking, or within OVERLAP_AFTER_SECS after; it may
                     be the app's own voice, so Electron won't let it approve
                     anything)
  from Electron: {"type": "say", "text": ..., "epoch": n, "prompt": bool}
                     one sentence to speak (prompt: an approval prompt)
"""

import json
import time
from collections.abc import Awaitable, Callable

from aiohttp import WSMsgType, web
from loguru import logger
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    Frame,
    StartFrame,
    TranscriptionFrame,
    TTSSpeakFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection
from pipecat.turns.user_turn_processor import UserTurnProcessor

MAX_SAY_CHARS = 2000
# Speech that starts this soon after the app stopped speaking may be the tail
# of its own voice (echo), so the turn is flagged as overlapping. The stop is
# reported when the last audio is sent; the window still hears it about 0.1 s
# later, and the VAD reports speech 0.1 s after it starts, so echo shows up
# well inside 0.4 s. Longer refuses natural answers: QA measured a prompt
# "yes" starting 0.25-0.85 s after the stop.
OVERLAP_AFTER_SECS = 0.4


class Control:
    """The control WebSocket to Electron main. One connection at a time.

    It also keeps the epoch (the count of the user's turns) for the whole
    process, so it survives WebRTC reconnects.
    """

    def __init__(self, start_epoch: int = 0):
        self._ws: web.WebSocketResponse | None = None
        # bot.py starts it from the clock, so a restarted voice process never
        # reuses an epoch that a reply still in flight might carry.
        self.epoch = start_epoch
        self.on_say: Callable[[str, int, bool], Awaitable[None]] | None = None
        # A voice session is attached, so what Electron sends can be spoken.
        self.session_up = False

    async def set_session(self, up: bool) -> None:
        self.session_up = up
        await self.send({"type": "session", "up": up, "epoch": self.epoch})

    async def send(self, message: dict) -> bool:
        ws = self._ws
        if ws is None or ws.closed:
            logger.warning(f"Control channel closed; dropped {message.get('type')}")
            return False
        await ws.send_str(json.dumps(message))
        return True

    async def handle(self, request: web.Request) -> web.StreamResponse:
        # Only Electron main connects here, and Node sends no Origin header.
        # Browsers always do, so this refuses every web page (the renderer
        # included) even if it had the secret; the server checked the secret.
        if "Origin" in request.headers:
            return web.Response(status=403)
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=64 * 1024)
        await ws.prepare(request)
        if self._ws is not None and not self._ws.closed:
            await self._ws.close()
        self._ws = ws
        logger.info("Control channel connected")
        await self.send({"type": "hello", "epoch": self.epoch, "session": self.session_up})
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            await self._dispatch(msg.data)
        if self._ws is ws:
            self._ws = None
        logger.info("Control channel closed")
        return ws

    async def _dispatch(self, data: str) -> None:
        try:
            message = json.loads(data)
        except ValueError:
            return
        if not isinstance(message, dict):
            return
        if message.get("type") == "say":
            text, epoch = message.get("text"), message.get("epoch")
            if (
                isinstance(text, str)
                and text.strip()
                and isinstance(epoch, int)
                and not isinstance(epoch, bool)
                and self.on_say is not None
            ):
                await self.on_say(
                    text.strip()[:MAX_SAY_CHARS], epoch, message.get("prompt") is True
                )


class ElectronBridge(UserTurnProcessor):
    def __init__(self, control: Control, **kwargs):
        super().__init__(**kwargs)
        self._control = control
        self._parts: list[str] = []
        self._bot_speaking = False
        # Reply speech handed to Kokoro that hasn't finished playing yet.
        self._speech_queued = False
        self._speaking_at_turn_start = False
        # When the app last stopped speaking (monotonic seconds).
        self._bot_stopped_at: float | None = None
        # Some speech in the current turn began over or just after the app.
        self._turn_overlap = False
        self._user_speaking = False
        # Between the start and the end of the user's turn.
        self._in_turn = False
        self.overlap_after_secs = OVERLAP_AFTER_SECS
        control.on_say = self.say
        self.add_event_handler("on_user_turn_started", self._on_turn_started)
        self.add_event_handler("on_user_turn_stopped", self._on_turn_stopped)

    async def cleanup(self):
        await super().cleanup()
        # Not if a newer session has taken over already.
        if self._control.on_say == self.say:
            self._control.on_say = None
            await self._control.set_session(False)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        # Capture the transcript before the turn controller sees it, so the
        # turn can never end before its text is here.
        if isinstance(frame, TranscriptionFrame) and frame.text.strip():
            self._parts.append(frame.text.strip())
        # The output transport reports speech upstream. Note whether the app
        # was speaking when the user's speech began, before the turn starts
        # (and the interruption it causes stops the speech).
        elif isinstance(frame, BotStartedSpeakingFrame):
            self._bot_speaking = True
            # The app began speaking while the user already was (an
            # announcement on its own schedule, say): that counts too.
            if self._user_speaking:
                self._turn_overlap = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._bot_speaking = False
            self._speech_queued = False
            self._bot_stopped_at = time.monotonic()
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self._user_speaking = False
        elif isinstance(frame, VADUserStartedSpeakingFrame):
            self._user_speaking = True
            # Talking over the app also counts when its reply is queued but
            # not audible yet: the interruption drops it all the same.
            self._speaking_at_turn_start = self._bot_speaking or self._speech_queued
            just_stopped = (
                self._bot_stopped_at is not None
                and time.monotonic() - self._bot_stopped_at < self.overlap_after_secs
            )
            # Every speech segment of a turn counts, not just the first.
            if self._speaking_at_turn_start or just_stopped:
                self._turn_overlap = True
        await super().process_frame(frame, direction)
        if isinstance(frame, StartFrame) and self._control.on_say == self.say:
            await self._control.set_session(True)

    async def say(self, text: str, epoch: int, prompt: bool = False) -> None:
        if epoch != self._control.epoch:
            logger.debug(f"Dropped stale reply text (epoch {epoch}, now {self._control.epoch})")
            # An approval prompt Electron sent just as the user started
            # talking: their turn can't answer something they never heard.
            # (Dropped reply text is routine and flags nothing.)
            if prompt and self._in_turn:
                self._turn_overlap = True
            return
        self._speech_queued = True
        await self.push_frame(TTSSpeakFrame(text))

    async def _on_user_turn_started(self, controller, strategy, params) -> None:
        # Count the new turn before the interruption goes out. The
        # on_user_turn_started event runs later, as its own task, and a reply
        # sentence handled in between would otherwise still pass as current
        # and be queued behind the interruption, spoken over the user.
        self._control.epoch += 1
        self._speech_queued = False  # the interruption drops it
        self._in_turn = True
        await super()._on_user_turn_started(controller, strategy, params)

    async def _on_turn_started(self, _processor, _strategy) -> None:
        self._parts = []
        await self._control.send(
            {
                "type": "user-speaking",
                "epoch": self._control.epoch,
                "interrupted": self._speaking_at_turn_start,
            }
        )

    async def _on_turn_stopped(self, _processor, _strategy) -> None:
        text = " ".join(self._parts).strip()
        overlap = self._turn_overlap
        self._parts = []
        self._turn_overlap = False
        self._in_turn = False
        if text:
            await self._control.send(
                {
                    "type": "transcript",
                    "text": text,
                    "epoch": self._control.epoch,
                    "overlap": overlap,
                }
            )
