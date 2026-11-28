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
  to Electron:   {"type": "hello", "epoch": n, "session": bool, "sessionId": n}
                     when it connects
                 {"type": "session", "up": bool, "epoch": n, "id": n}
                     a voice session started or ended (id: which one)
                 {"type": "user-speaking", "epoch": n, "interrupted": bool,
                  "playing": id?}
                     the user started talking (interrupted: over the app's
                     speech; playing: the id of the line they talked over,
                     if it had one)
                 {"type": "transcript", "text": ..., "epoch": n, "overlap": bool}
                     their turn ended (overlap: some of it began while the app
                     was speaking, or within OVERLAP_AFTER_SECS after; it may
                     be the app's own voice, so Electron won't let it approve
                     anything). Not for a turn dropped as echo or filler
                     (below).
                 {"type": "spoken", "id": ..., "epoch": n}
                     a line Electron sent with an id was handed to Kokoro
                     (an approval prompt: only now can the user hear it)
  from Electron: {"type": "say", "text": ..., "epoch": n, "prompt": bool,
                  "announce": bool, "id": str}
                     one sentence to speak. A reply is tagged with the epoch
                     it answers and dropped once the user has spoken since.
                     An approval prompt (prompt) or an announcement
                     (announce) answers no turn: it is never dropped for its
                     epoch, but it never starts while the user is talking,
                     nor behind other speech: it waits until the user's turn
                     has ended and the app has finished what it was saying,
                     so it plays right after it is reported "spoken".
                 {"type": "unsay", "ids": [str, ...]}
                     drop the held lines with exactly these ids: their
                     requests no longer wait (answered, refused, or the
                     agent stopped), so they must not be said late. A line
                     already handed to Kokoro still plays.

When the control channel goes away (or a new connection replaces it), held
prompts are dropped too: Electron forgets the prompts it sent then (a bare
yes can't answer them), and an "unsay" for one may have been lost with the
channel. Held announcements still play.

Some turns are not the user's words, and they end with no transcript, like
a turn with no words (they are logged in the voice log instead):
  - echo: the app's own voice coming back through the microphone (laptop
    speakers; Chromium's echo canceller doesn't remove all of it). It began
    while the app was audible and all its words are a run of the line
    playing (or the one before it), or it began just after the app went
    quiet and its words are how the last line ended.
  - filler: Whisper writes "Thank you." (or "you", "so") for audio with no
    words in it, and the VAD heard almost no voice in the turn.
  - no words: not one English word or digit (Parakeet may write Cyrillic).
The turn was still counted (its epoch and its user-speaking message went out
when it began), so the user's next turn is never the "very next" one after a
prompt played before it: a bare yes then can't answer that prompt.
"""

import asyncio
import json
import re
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
# Prompts and announcements waiting for the user to finish talking.
MAX_HELD = 20
MAX_ID_CHARS = 64
# The most ids one "unsay" message may name; any more are ignored.
MAX_UNSAY_IDS = 100
# Speech handed to Kokoro that never started playing (no audio came out)
# stops holding lines back after this long.
QUEUED_STALE_SECS = 10.0
# Speech that starts this soon after the app stopped speaking may be the tail
# of its own voice (echo), so the turn is flagged as overlapping. The stop is
# reported when the last audio is sent; the window still hears it about 0.1 s
# later, and the VAD reports speech 0.1 s after it starts, so echo shows up
# well inside 0.4 s. Longer refuses natural answers: QA measured a prompt
# "yes" starting 0.25-0.85 s after the stop.
OVERLAP_AFTER_SECS = 0.4
# What the app said, to tell its echo from the user. Only a line that has
# begun to play can come back as echo: a turn over the app is matched
# against the line playing and the one before it (its tail may still be in
# the room), and a turn just after the app went quiet only against how the
# last line ended. Lines queued behind the one playing aren't heard yet,
# and the interruption the turn causes throws them away. The line before
# counts only in the app's current stretch of speech, which ends once the
# app has been quiet this long (nothing playing or queued, the user not
# mid-turn): longer than the 0.4 s echo window above. The turn must also
# have begun while the app was audible or within that window.
SAID_GAP_SECS = 1.0
# Whisper large-v3-turbo writes one of these for audio with no words in it:
# room noise, a breath, a click and the app's own chimes all came out as
# "Thank you." (once "you"). Never an answer or a command: "yes", "no",
# "okay", "stop" and "wait" are not here.
FILLER = re.compile(
    r"(?:(?:thank you (?:very|so) much|thank you for (?:watching|listening)"
    r"|thanks for (?:watching|listening)|thank you|thanks|you|so|bye bye|bye)(?: |$))*"
)
# A turn of only those phrases is kept if the VAD heard at least this much
# voice in it. Measured offline with the app's VAD settings, Kokoro speaking
# at -20, -30 and -40 dBFS: "Thank you." gives 0.42, 0.38 and 0.32 s,
# "Thanks." 0.32, 0.28 and 0.18 s, "So." 0.26, 0.18 and 0.14 s, and "You."
# 0.22, 0.18 and 0.08 s. So a real "so" or "you" said 10 dB quieter than
# -20 dBFS is dropped too, which is harmless: they are never answers or
# commands. Pieces of speech short enough to come out as "Thank you." never
# start a turn at all, and the shortest that do give 0.12-0.16 s. Kept
# turns of only these phrases are logged with their voice time, to set
# this from real use.
MIN_VOICE_SECS = 0.2
# Whisper also writes whole made-up sentences for a short burst of sound the
# VAD let through: a cough, keys, a chair. Those pass the filler check (any
# words) and the no-speech check (there was sound). What gives them away is
# the rate: real speech never beats about 11 words a second, even in a
# burst, so a turn whose words outrun the voice the VAD heard was made up,
# not misheard. Turns under 3 words are left alone (the VAD undercounts
# right at the edges of short turns), and answers are never dropped, as
# everywhere else.
MIN_SECS_PER_WORD = 0.09
MIN_RATE_WORDS = 3
# The answers main takes as approvals (ALLOW and DENY in
# src/main/permissions.ts, "please" and "thanks" left out as there). They
# are never dropped as echo: main already stops one that overlapped the app
# from allowing anything, and a quick "no" right after "Answer yes or no for
# billing." must still deny.
ANSWER = re.compile(
    r"yes|allow|allow it|approve|go ahead|yes (?:allow it|allow|approve|go ahead)"
    r"|(?:no )?(?:no|nope|deny|deny it|dont|dont allow it)"
)
# How much of a dropped turn the log shows.
LOG_CHARS = 120


def words_of(text: str) -> list[str]:
    """The words of `text`: lower case, no punctuation. "Don't" is "dont",
    and "vo-sandbox" is two words, "vo" and "sandbox"."""
    text = re.sub(r"['’‘]", "", text.lower())
    return re.findall(r"[a-z0-9]+", text)


def is_run(said: list[list[str]], heard: list[str], at_end: bool = False) -> bool:
    """True if the words `heard` are consecutive words of `said` (lines in
    the order they were said, so a run may go from one line into the next).
    Spaces don't count: Whisper writes "vo sandbox" as "vosandbox". With
    at_end, the run must end where the last line ended."""
    target = "".join(heard)
    if not target:
        return False
    words = [word for line in said for word in line]
    for i, first in enumerate(words):
        if not target.startswith(first):
            continue
        joined = ""
        for j in range(i, len(words)):
            joined += words[j]
            if len(joined) >= len(target):
                if joined == target and (not at_end or j + 1 == len(words)):
                    return True
                break
    return False


def is_answer(heard: list[str]) -> bool:
    phrase = re.sub(r"\b(?:please|thanks|thank you)\b", " ", " ".join(heard))
    return ANSWER.fullmatch(" ".join(phrase.split())) is not None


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
        self.on_say: Callable[..., Awaitable[None]] | None = None
        # Drops held lines by id ("unsay").
        self.on_unsay: Callable[[set[str]], None] | None = None
        # Drops held prompts: the channel they came on is gone.
        self.on_channel_lost: Callable[[], None] | None = None
        # A voice session is attached, so what Electron sends can be spoken.
        self.session_up = False
        # Counts sessions: a new one taking over from another that is still
        # up gets a new id, so Electron knows the old one's lines are gone.
        self.session_id = 0

    async def set_session(self, up: bool) -> None:
        self.session_up = up
        if up:
            self.session_id += 1
        await self.send({"type": "session", "up": up, "epoch": self.epoch, "id": self.session_id})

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
        # Prompts held from a connection this one replaced: its own close
        # below may no longer see it as current. Nothing sent on this one has
        # been read yet, so none of its lines are dropped.
        self._channel_lost()
        logger.info("Control channel connected")
        hello = {"type": "hello", "epoch": self.epoch, "session": self.session_up}
        if self.session_up:
            hello["sessionId"] = self.session_id
        await self.send(hello)
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            await self._dispatch(msg.data)
        if self._ws is ws:
            self._ws = None
            # At once, not when Electron reconnects: the user's turn may end
            # in between, and a held prompt would play.
            self._channel_lost()
        logger.info("Control channel closed")
        return ws

    def _channel_lost(self) -> None:
        if self.on_channel_lost is not None:
            self.on_channel_lost()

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
                extra = {}
                if message.get("announce") is True:
                    extra["announce"] = True
                line_id = message.get("id")
                if isinstance(line_id, str) and 0 < len(line_id) <= MAX_ID_CHARS:
                    extra["line_id"] = line_id
                await self.on_say(
                    text.strip()[:MAX_SAY_CHARS], epoch, message.get("prompt") is True, **extra
                )
        elif message.get("type") == "unsay":
            ids = message.get("ids")
            if isinstance(ids, list) and self.on_unsay is not None:
                valid = {
                    line_id
                    for line_id in ids[:MAX_UNSAY_IDS]
                    if isinstance(line_id, str) and 0 < len(line_id) <= MAX_ID_CHARS
                }
                if valid:
                    self.on_unsay(valid)


class ElectronBridge(UserTurnProcessor):
    def __init__(self, control: Control, **kwargs):
        super().__init__(**kwargs)
        self._control = control
        self._parts: list[str] = []
        self._bot_speaking = False
        # Reply speech handed to Kokoro that hasn't finished playing yet, and
        # when the last of it was handed over (monotonic seconds).
        self._speech_queued = False
        self._queued_at = 0.0
        # A check for held lines, should queued speech never play.
        self._release_task: asyncio.Task | None = None
        self._speaking_at_turn_start = False
        # The ids of the lines handed to Kokoro that haven't started playing
        # (None for a line without one), oldest first, and the id of the
        # line playing now. Each line's start comes in the order they were
        # handed over. The count can slip as _line_started describes; each
        # turn the user starts clears what was queued (the interruption
        # drops it). Snapshotted when the user's speech begins: the line
        # they talked over.
        self._queued_ids: list[str | None] = []
        self._playing_id: str | None = None
        self._playing_at_turn_start: str | None = None
        # When the app last stopped speaking (monotonic seconds).
        self._bot_stopped_at: float | None = None
        # Some speech in the current turn began over or just after the app.
        self._turn_overlap = False
        # The lines handed to Kokoro, to tell the app's echo from the user's
        # words (see SAID_GAP_SECS). The first _said_started of them have
        # begun to play (at most two: the line playing and the one before
        # it); the rest are queued behind them.
        self._said: list[list[str]] = []
        self._said_started = 0
        # For echo, only audible speech counts (queued speech has no echo
        # yet). Over: some speech in the turn began while the app was
        # audible, or the app began while the user spoke, so a run of the
        # line playing or the one before may be echo. After: it began only
        # within the echo window after the app went quiet, so only how the
        # last line ended may be.
        self._turn_over_app = False
        self._turn_after_app = False
        # The VAD's speaking time in the turn so far (seconds), and when its
        # open segment was reported started, with that report's start_secs.
        self._turn_voice = 0.0
        self._segment_at: float | None = None
        self._segment_start_secs = 0.0
        self._user_speaking = False
        # Between the start and the end of the user's turn.
        self._in_turn = False
        # Prompts and announcements waiting for the user to finish:
        # (text, id, is a prompt).
        self._held: list[tuple[str, str | None, bool]] = []
        self.overlap_after_secs = OVERLAP_AFTER_SECS
        control.on_say = self.say
        control.on_unsay = self.unsay
        control.on_channel_lost = self.drop_prompts
        self.add_event_handler("on_user_turn_started", self._on_turn_started)
        # Also after a turn with no words: the stop timeout ends it this way.
        self.add_event_handler("on_user_turn_stopped", self._on_turn_stopped)

    async def cleanup(self):
        if self._release_task is not None:
            self._release_task.cancel()
        await super().cleanup()
        # Not if a newer session has taken over already.
        if self._control.on_say == self.say:
            self._control.on_say = None
            self._control.on_unsay = None
            self._control.on_channel_lost = None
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
            self._line_started()
            self._playing_id = self._queued_ids.pop(0) if self._queued_ids else None
            # The app began speaking while the user already was (an
            # announcement on its own schedule, say): that counts too.
            if self._user_speaking:
                self._turn_overlap = True
                self._turn_over_app = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._bot_speaking = False
            self._speech_queued = False
            self._bot_stopped_at = time.monotonic()
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self._user_speaking = False
            self._end_segment(frame.stop_secs)
        elif isinstance(frame, VADUserStartedSpeakingFrame):
            self._user_speaking = True
            self._end_segment(0.0)  # one never reported stopped
            self._segment_at = time.monotonic()
            self._segment_start_secs = frame.start_secs
            # Talking over the app also counts when its reply is queued but
            # not audible yet: the interruption drops it all the same.
            self._speaking_at_turn_start = self._bot_speaking or self._speech_queued
            self._playing_at_turn_start = self._playing_id if self._bot_speaking else None
            just_stopped = (
                self._bot_stopped_at is not None
                and time.monotonic() - self._bot_stopped_at < self.overlap_after_secs
            )
            # Every speech segment of a turn counts, not just the first.
            if self._speaking_at_turn_start or just_stopped:
                self._turn_overlap = True
            if self._bot_speaking:
                self._turn_over_app = True
            elif just_stopped:
                self._turn_after_app = True
        await super().process_frame(frame, direction)
        if isinstance(frame, StartFrame) and self._control.on_say == self.say:
            await self._control.set_session(True)
        # The app went quiet, or speech that never became a turn ended: a
        # held line may go now.
        elif isinstance(frame, BotStoppedSpeakingFrame) or (
            isinstance(frame, VADUserStoppedSpeakingFrame) and not self._in_turn
        ):
            await self._speak_held()

    async def say(
        self,
        text: str,
        epoch: int,
        prompt: bool = False,
        announce: bool = False,
        line_id: str | None = None,
    ) -> None:
        if prompt or announce:
            # Never start one while the user is talking, or behind other
            # speech: hold it until both are done. Electron counts a prompt
            # as heard only once it is handed to Kokoro ("spoken"), so the
            # turn it waited out can't answer it, and with nothing queued
            # ahead of it, it plays right away.
            if len(self._held) < MAX_HELD:
                self._held.append((text, line_id, prompt))
            await self._speak_held()
            return
        if epoch != self._control.epoch:
            logger.debug(f"Dropped stale reply text (epoch {epoch}, now {self._control.epoch})")
            return
        await self._speak(text, None)

    def unsay(self, ids: set[str]) -> None:
        # Their requests no longer wait: drop the held lines with exactly
        # these ids. A line without an id is never dropped this way.
        self._held = [line for line in self._held if line[1] is None or line[1] not in ids]

    def drop_prompts(self) -> None:
        # The control channel went away: Electron no longer counts the
        # prompts it sent (a bare yes can't answer them), and an "unsay" for
        # one may have been lost with it. Announcements still hold.
        self._held = [line for line in self._held if not line[2]]

    def _user_busy(self) -> bool:
        return self._in_turn or self._user_speaking

    def _app_busy(self) -> bool:
        if self._bot_speaking:
            return True
        return self._speech_queued and time.monotonic() - self._queued_at < QUEUED_STALE_SECS

    async def _speak(self, text: str, line_id: str | None) -> None:
        # The turn count now: a turn starting while this is handed over must
        # not count as the one it played in.
        epoch = self._control.epoch
        self._remember_said(text)
        self._queued_ids.append(line_id)
        self._speech_queued = True
        self._queued_at = time.monotonic()
        await self.push_frame(TTSSpeakFrame(text))
        if line_id is not None:
            await self._control.send({"type": "spoken", "id": line_id, "epoch": epoch})

    def _remember_said(self, text: str) -> None:
        # Only what reaches Kokoro: held lines haven't played yet, and stale
        # replies never will. A new stretch of speech starts afresh.
        now = time.monotonic()
        quiet = not self._app_busy() and not self._user_busy()
        if quiet and (self._bot_stopped_at is None or now - self._bot_stopped_at >= SAID_GAP_SECS):
            # Only what was heard: a line still queued in Kokoro will play.
            del self._said[: self._said_started]
            self._said_started = 0
        # No cap needed: lines are kept only while queued (Kokoro holds the
        # same text) and while they may still be heard.
        self._said.append(words_of(text))

    def _line_started(self) -> None:
        # Each line handed to Kokoro ends with its own stop, so the output
        # transport reports a start as each line begins to play: the next
        # line not started yet is the one now audible. Only it and the one
        # before it can still come back as echo. The count can slip: a line
        # Kokoro makes no audio for has no start (the count lags, so less is
        # matched), and audio missing for 3 s mid-line adds a stop and a
        # start (the next queued line counts as heard early). The next turn
        # sets it right, as it drops the lines that hadn't started.
        if self._said_started < len(self._said):
            self._said_started += 1
        if self._said_started > 2:
            del self._said[: self._said_started - 2]
            self._said_started = 2

    def _end_segment(self, stop_secs: float) -> None:
        # The VAD reports a start start_secs after the speech began, and a
        # stop stop_secs after it ended.
        if self._segment_at is not None:
            spoken = time.monotonic() - self._segment_at + self._segment_start_secs - stop_secs
            self._turn_voice += max(0.0, spoken)
            self._segment_at = None

    def _dropped(self, text: str) -> str | None:
        """Why the finished turn `text` is not the user's words, if it isn't:
        the line for the log."""
        heard = words_of(text)
        shown = text[:LOG_CHARS]
        if not heard:
            # No English word or digit at all: Parakeet can write another script
            # (Cyrillic) for garbled sound. The stock-phrase check below reads
            # that as zero stock phrases, so with enough voice it was sent.
            return f"Dropped turn with no words: {shown!r}"
        heard_lines = self._said[: self._said_started]
        if (
            (self._turn_over_app or self._turn_after_app)
            and not is_answer(heard)
            and is_run(heard_lines, heard, at_end=not self._turn_over_app)
        ):
            return f"Dropped echo turn: {shown!r}"
        voice = self._turn_voice
        if self._segment_at is not None:  # still open: it counts up to now
            voice += time.monotonic() - self._segment_at + self._segment_start_secs
        if (
            len(heard) >= MIN_RATE_WORDS
            and not is_answer(heard)
            and voice < len(heard) * MIN_SECS_PER_WORD
        ):
            return (
                f"Dropped made-up turn: {shown!r} "
                f"({len(heard)} words in {voice:.2f} s of voice)"
            )
        if FILLER.fullmatch(" ".join(heard)):
            if voice < MIN_VOICE_SECS:
                return f"Dropped filler turn: {shown!r} ({voice:.2f} s of voice)"
            logger.info(f"Kept stock-phrase turn: {shown!r} ({voice:.2f} s of voice)")
        return None

    async def _speak_held(self) -> None:
        # One at a time: each waits until the one before has played, and the
        # rest wait for the user whenever they start again.
        if self._held and not self._user_busy() and not self._app_busy():
            text, line_id, _ = self._held.pop(0)
            await self._speak(text, line_id)
        if self._held and not self._user_busy():
            self._release_later()

    def _release_later(self) -> None:
        # Should queued speech never play (Kokoro made no audio for it),
        # nothing would release the held lines: look again once it is stale.
        if self._release_task is not None and not self._release_task.done():
            return

        async def release() -> None:
            await asyncio.sleep(QUEUED_STALE_SECS + 0.1)
            await self._speak_held()

        self._release_task = asyncio.create_task(release())

    async def _on_user_turn_started(self, controller, strategy, params) -> None:
        # Count the new turn before the interruption goes out. The
        # on_user_turn_started event runs later, as its own task, and a reply
        # sentence handled in between would otherwise still pass as current
        # and be queued behind the interruption, spoken over the user.
        self._control.epoch += 1
        self._speech_queued = False  # the interruption drops it
        del self._said[self._said_started :]  # never heard: dropped too
        self._queued_ids.clear()
        self._playing_id = None
        self._in_turn = True
        await super()._on_user_turn_started(controller, strategy, params)

    async def _on_turn_started(self, _processor, _strategy) -> None:
        self._parts = []
        # Which line they talked over, so Electron can stop the rest of what
        # it belongs to (a report read out in several lines).
        playing = self._playing_at_turn_start
        await self._control.send(
            {
                "type": "user-speaking",
                "epoch": self._control.epoch,
                "interrupted": self._speaking_at_turn_start,
                **({"playing": playing} if playing else {}),
            }
        )

    async def _on_turn_stopped(self, _processor, _strategy) -> None:
        text = " ".join(self._parts).strip()
        overlap = self._turn_overlap
        dropped = self._dropped(text) if text else None
        self._parts = []
        self._turn_overlap = False
        self._turn_over_app = False
        self._turn_after_app = False
        self._turn_voice = 0.0
        self._in_turn = False
        if dropped:
            # Like a turn with no words: nothing reaches Electron.
            logger.info(dropped)
        elif text:
            await self._control.send(
                {
                    "type": "transcript",
                    "text": text,
                    "epoch": self._control.epoch,
                    "overlap": overlap,
                }
            )
        # After the transcript, so Electron handles the turn first.
        await self._speak_held()
