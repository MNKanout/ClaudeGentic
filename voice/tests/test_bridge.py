"""ElectronBridge and its control channel."""

import asyncio
import json

import pytest
from aiohttp.test_utils import TestClient, TestServer
from loguru import logger
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    TranscriptionFrame,
    TTSSpeakFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.tests.utils import SleepFrame, run_test
from pipecat.turns.user_start import VADUserTurnStartStrategy
from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies

from electron_bridge import (
    FILLER,
    MAX_SAY_CHARS,
    MAX_UNSAY_IDS,
    Control,
    ElectronBridge,
    is_answer,
    is_run,
    words_of,
)
from server import create_app

SECRET = "s" * 64
AUTH = {"Authorization": f"Bearer {SECRET}"}


class RecordingControl(Control):
    def __init__(self):
        super().__init__()
        self.sent: list[dict] = []
        # Session up/down reports, kept apart from the turn messages.
        self.sessions: list[bool] = []

    async def send(self, message: dict) -> bool:
        if message.get("type") == "session":
            self.sessions.append(message["up"])
        else:
            self.sent.append(message)
        return True


def bridge(control: Control) -> ElectronBridge:
    return ElectronBridge(
        control,
        user_turn_strategies=UserTurnStrategies(
            start=[VADUserTurnStartStrategy()],
            stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.1)],
        ),
    )


def transcript(text: str) -> TranscriptionFrame:
    return TranscriptionFrame(text, "user", "2026-11-18T00:00:00Z")


def test_a_turn_reports_speaking_then_the_transcript():
    control = RecordingControl()
    frames = [
        VADUserStartedSpeakingFrame(),
        transcript(" start an agent "),
        transcript("in vo sandbox"),
        SleepFrame(sleep=0.7),  # said at a human pace
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.4),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": False},
        {"type": "transcript", "text": "start an agent in vo sandbox", "epoch": 1, "overlap": False},
    ]
    assert control.epoch == 1


def test_reports_talking_over_the_app():
    control = RecordingControl()
    frames = [
        BotStartedSpeakingFrame(),
        VADUserStartedSpeakingFrame(),
        SleepFrame(sleep=0.1),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert control.sent[0] == {"type": "user-speaking", "epoch": 1, "interrupted": True}


def test_a_silent_turn_sends_no_transcript():
    control = RecordingControl()
    frames = [VADUserStartedSpeakingFrame(), VADUserStoppedSpeakingFrame(), SleepFrame(sleep=0.4)]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert [m["type"] for m in control.sent] == ["user-speaking"]


def test_speaks_only_replies_to_the_current_turn():
    control = RecordingControl()
    control.epoch = 3
    processor = bridge(control)

    async def say_then_wait():
        await asyncio.sleep(0.1)
        await control.on_say("Old reply.", 2)  # the user has spoken since
        await control.on_say("On it, starting vo-sandbox.", 3)

    async def main():
        task = asyncio.create_task(say_then_wait())
        down, _ = await run_test(
            processor, frames_to_send=[SleepFrame(sleep=0.3)], expected_down_frames=None
        )
        await task
        return down

    down = asyncio.run(main())
    spoken = [f.text for f in down if isinstance(f, TTSSpeakFrame)]
    assert spoken == ["On it, starting vo-sandbox."]


def test_a_finished_session_stops_taking_replies():
    control = RecordingControl()
    asyncio.run(run_test(bridge(control), frames_to_send=[]))
    assert control.on_say is None


def run_ws(test, control: Control):
    async def no_connection(_connection):
        pass

    async def main():
        app = create_app(SECRET, "http://localhost:5173", no_connection, control.handle)
        async with TestClient(TestServer(app, host="127.0.0.1")) as client:
            await test(client)

    asyncio.run(main())


def test_control_channel_needs_the_secret_and_no_origin():
    async def test(client):
        response = await client.get("/ws")
        assert response.status == 401
        response = await client.get("/ws", headers={**AUTH, "Origin": "http://localhost:5173"})
        assert response.status == 403
        response = await client.get("/ws", headers={**AUTH, "Origin": "https://evil.example"})
        assert response.status == 403

    run_ws(test, Control())


def test_control_channel_says_hello_and_relays_say():
    control = Control()
    control.epoch = 5
    heard = []

    async def on_say(text, epoch, _prompt=False):
        heard.append((text, epoch))

    control.on_say = on_say

    async def test(client):
        ws = await client.ws_connect("/ws", headers=AUTH)
        assert json.loads((await ws.receive()).data) == {"type": "hello", "epoch": 5, "session": False}
        for message in (
            "not json",
            json.dumps(["say"]),
            json.dumps({"type": "say", "text": "  ", "epoch": 5}),
            json.dumps({"type": "say", "text": "Hi", "epoch": "5"}),
            json.dumps({"type": "other", "text": "Hi", "epoch": 5}),
            json.dumps({"type": "say", "text": " Hello there. ", "epoch": 5}),
            json.dumps({"type": "say", "text": "x" * (MAX_SAY_CHARS + 50), "epoch": 5}),
        ):
            await ws.send_str(message)
        await ws.close()
        await asyncio.sleep(0.05)
        assert await control.send({"type": "ping"}) is False  # closed: dropped

    run_ws(test, control)
    assert heard == [("Hello there.", 5), ("x" * MAX_SAY_CHARS, 5)]


def test_a_new_control_connection_replaces_the_old_one():
    control = Control()

    async def test(client):
        first = await client.ws_connect("/ws", headers=AUTH)
        await first.receive()  # hello
        second = await client.ws_connect("/ws", headers=AUTH)
        await second.receive()
        closed = await first.receive()
        assert closed.type.name in ("CLOSE", "CLOSING", "CLOSED")
        assert await control.send({"type": "user-speaking", "epoch": 1})
        assert json.loads((await second.receive()).data)["type"] == "user-speaking"
        await second.close()

    run_ws(test, control)


# --- Turns and epochs: more cases ---------------------------------------------


def test_a_resumed_turn_is_one_turn_with_all_its_words():
    # A pause shorter than the turn-end timeout: the user carries on in the
    # same turn, so there is one epoch and one transcript with both parts.
    control = RecordingControl()
    frames = [
        VADUserStartedSpeakingFrame(),
        transcript("start an agent"),
        SleepFrame(sleep=0.35),  # said at a human pace
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.03),
        VADUserStartedSpeakingFrame(),
        transcript("in vo sandbox"),
        SleepFrame(sleep=0.35),  # said at a human pace
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.4),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": False},
        {"type": "transcript", "text": "start an agent in vo sandbox", "epoch": 1, "overlap": False},
    ]


def test_waits_for_a_transcript_that_arrives_after_the_speech_ended():
    # Whisper transcribes after the speech ends, so the text comes late.
    control = RecordingControl()
    frames = [
        VADUserStartedSpeakingFrame(),
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.3),
        transcript("status please"),
        SleepFrame(sleep=0.4),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": False},
        {"type": "transcript", "text": "status please", "epoch": 1, "overlap": False},
    ]


def test_text_arriving_after_a_turn_ended_does_not_join_the_next_turn():
    control = RecordingControl()
    frames = [
        VADUserStartedSpeakingFrame(),
        transcript("first"),
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.3),  # the turn ends
        transcript("stray tail"),  # a segment transcribed too late for it
        SleepFrame(sleep=0.03),
        VADUserStartedSpeakingFrame(),
        transcript("second"),
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.4),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    second = [m for m in control.sent if m["type"] == "transcript" and m["epoch"] == 2]
    assert second == [{"type": "transcript", "text": "second", "epoch": 2, "overlap": False}]


def test_each_turn_has_its_own_epoch_and_interrupted_flag():
    control = RecordingControl()
    frames = [
        BotStartedSpeakingFrame(),
        VADUserStartedSpeakingFrame(),
        transcript("stop"),
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.3),
        BotStoppedSpeakingFrame(),
        VADUserStartedSpeakingFrame(),
        transcript("status"),
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.3),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": True},
        {"type": "transcript", "text": "stop", "epoch": 1, "overlap": True},
        {"type": "user-speaking", "epoch": 2, "interrupted": False},
        # Not talking over the app, but it began right after it stopped.
        {"type": "transcript", "text": "status", "epoch": 2, "overlap": True},
    ]
    assert control.epoch == 2


def test_drops_replies_tagged_with_a_turn_it_has_not_reached():
    # After the voice process restarts its epoch starts again at 0, while a
    # reply Electron was still streaming carries the old, higher epoch.
    control = RecordingControl()
    control.epoch = 0
    processor = bridge(control)

    async def say_then_wait():
        await asyncio.sleep(0.1)
        await control.on_say("From before the restart.", 5)

    async def main():
        task = asyncio.create_task(say_then_wait())
        down, _ = await run_test(processor, frames_to_send=[SleepFrame(sleep=0.3)])
        await task
        return down

    down = asyncio.run(main())
    assert not [f for f in down if isinstance(f, TTSSpeakFrame)]


def test_a_reply_arriving_as_the_user_starts_talking_is_not_spoken_after_it():
    # Electron's 'say' can be handled in the same event-loop turn as the start
    # of the user's speech: after the interruption went out, before the
    # turn-started handler ran. It must already count as stale then, or it is
    # queued behind the interruption and spoken over the user.
    control = RecordingControl()

    class SayAtSpeechStart(ElectronBridge):
        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            if isinstance(frame, VADUserStartedSpeakingFrame):
                await control.on_say("Rest of the old reply.", 0)

    processor = SayAtSpeechStart(
        control,
        user_turn_strategies=UserTurnStrategies(
            start=[VADUserTurnStartStrategy()],
            stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.1)],
        ),
    )
    down, _ = asyncio.run(
        run_test(
            processor,
            frames_to_send=[VADUserStartedSpeakingFrame(), SleepFrame(sleep=0.1)],
        )
    )
    assert not [f for f in down if isinstance(f, TTSSpeakFrame)]
    assert control.sent[0]["epoch"] == 1


def test_an_old_session_ending_late_leaves_the_new_session_speaking():
    # The window reconnected: a new session's bridge is built before the old
    # session has finished cleaning up.
    control = RecordingControl()
    control.epoch = 2
    old = bridge(control)
    new = bridge(control)
    asyncio.run(run_test(old, frames_to_send=[]))
    assert control.on_say == new.say

    async def say_then_wait():
        await asyncio.sleep(0.1)
        await control.on_say("Still here.", 2)

    async def main():
        task = asyncio.create_task(say_then_wait())
        down, _ = await run_test(new, frames_to_send=[SleepFrame(sleep=0.3)])
        await task
        return down

    down = asyncio.run(main())
    assert [f.text for f in down if isinstance(f, TTSSpeakFrame)] == ["Still here."]
    assert control.on_say is None


# --- The control channel: more cases ------------------------------------------


def test_control_channel_ignores_binary_and_keeps_working():
    control = Control()
    heard = []

    async def on_say(text, epoch, _prompt=False):
        heard.append((text, epoch))

    control.on_say = on_say

    async def test(client):
        ws = await client.ws_connect("/ws", headers=AUTH)
        await ws.receive()  # hello
        await ws.send_bytes(json.dumps({"type": "say", "text": "Bytes.", "epoch": 0}).encode())
        await ws.send_str(json.dumps({"type": "say", "text": "Text.", "epoch": 0}))
        await asyncio.sleep(0.05)
        assert not ws.closed
        await ws.close()

    run_ws(test, control)
    assert heard == [("Text.", 0)]


def test_an_oversized_message_closes_the_channel():
    control = Control()

    async def test(client):
        ws = await client.ws_connect("/ws", headers=AUTH)
        await ws.receive()  # hello
        await ws.send_str("x" * (64 * 1024 + 1))
        closed = await ws.receive()
        assert closed.type.name in ("CLOSE", "CLOSING", "CLOSED")
        await asyncio.sleep(0.05)
        assert await control.send({"type": "user-speaking", "epoch": 1}) is False

    run_ws(test, control)


def test_a_plain_request_to_ws_leaves_the_connection_alone():
    control = Control()

    async def test(client):
        ws = await client.ws_connect("/ws", headers=AUTH)
        await ws.receive()  # hello
        response = await client.get("/ws", headers=AUTH)  # no WebSocket upgrade
        assert response.status == 400
        assert await control.send({"type": "user-speaking", "epoch": 1})
        assert json.loads((await ws.receive()).data)["type"] == "user-speaking"
        await ws.close()

    run_ws(test, control)


def test_hello_carries_the_turns_counted_while_disconnected():
    control = Control()

    async def test(client):
        first = await client.ws_connect("/ws", headers=AUTH)
        assert json.loads((await first.receive()).data) == {"type": "hello", "epoch": 0, "session": False}
        await first.close()
        await asyncio.sleep(0.05)
        control.epoch = 3  # the user spoke while Electron was away
        assert await control.send({"type": "user-speaking", "epoch": 3}) is False
        second = await client.ws_connect("/ws", headers=AUTH)
        assert json.loads((await second.receive()).data) == {"type": "hello", "epoch": 3, "session": False}
        await second.close()

    run_ws(test, control)


def test_control_channel_rejects_a_wrong_secret():
    async def test(client):
        response = await client.get("/ws", headers={"Authorization": "Bearer " + "t" * 64})
        assert response.status == 401
        response = await client.get("/ws", headers={"Authorization": SECRET})
        assert response.status == 401

    run_ws(test, Control())


def test_no_control_route_without_a_handler():
    async def no_connection(_connection):
        pass

    async def main():
        app = create_app(SECRET, "http://localhost:5173", no_connection)
        async with TestClient(TestServer(app, host="127.0.0.1")) as client:
            assert (await client.get("/ws")).status == 401
            assert (await client.get("/ws", headers=AUTH)).status == 404

    asyncio.run(main())


# --- End to end: Electron main's side of the channel against a live bridge ----


def test_end_to_end_a_spoken_turn_and_its_reply():
    """A WebSocket client plays Electron main against the real server, control
    channel and bridge: it hears the turn, then answers with one stale and one
    current sentence. Only the current one reaches the TTS."""
    control = Control()
    processor = bridge(control)

    async def main():
        async def no_connection(_connection):
            pass

        app = create_app(SECRET, "http://localhost:5173", no_connection, control.handle)
        async with TestClient(TestServer(app, host="127.0.0.1")) as client:
            ws = await client.ws_connect("/ws", headers=AUTH)
            hello = json.loads((await ws.receive()).data)

            async def receive():
                # Session up/down reports aren't part of this exchange.
                while True:
                    message = json.loads((await ws.receive()).data)
                    if message["type"] != "session":
                        return message

            async def electron():
                speaking = await receive()
                said = await receive()
                await ws.send_str(json.dumps({"type": "say", "text": "Old.", "epoch": 0}))
                await ws.send_str(
                    json.dumps({"type": "say", "text": "On it.", "epoch": said["epoch"]})
                )
                return [speaking, said]

            task = asyncio.create_task(electron())
            frames = [
                VADUserStartedSpeakingFrame(),
                transcript("start an agent in vo sandbox"),
                SleepFrame(sleep=0.7),  # said at a human pace
                VADUserStoppedSpeakingFrame(),
                SleepFrame(sleep=0.5),
            ]
            down, _ = await run_test(processor, frames_to_send=frames)
            received = await asyncio.wait_for(task, timeout=2)
            await ws.close()
            return hello, received, down

    hello, received, down = asyncio.run(main())
    assert hello == {"type": "hello", "epoch": 0, "session": False}
    assert received == [
        {"type": "user-speaking", "epoch": 1, "interrupted": False},
        {"type": "transcript", "text": "start an agent in vo sandbox", "epoch": 1, "overlap": False},
    ]
    assert [f.text for f in down if isinstance(f, TTSSpeakFrame)] == ["On it."]


def test_talking_over_a_queued_reply_counts_as_interrupting():
    # The reply was handed to Kokoro but is not audible yet.
    control = RecordingControl()
    control.epoch = 2
    processor = bridge(control)

    async def say_then_talk():
        await asyncio.sleep(0.1)
        await control.on_say("A long story.", 2)

    async def main():
        task = asyncio.create_task(say_then_talk())
        await run_test(
            processor,
            frames_to_send=[SleepFrame(sleep=0.2), VADUserStartedSpeakingFrame(), SleepFrame(sleep=0.1)],
            expected_down_frames=None,
        )
        await task

    asyncio.run(main())
    assert control.sent[0] == {"type": "user-speaking", "epoch": 3, "interrupted": True}


def test_control_starts_from_the_given_epoch_and_rejects_bool_epochs():
    control = Control(start_epoch=1_700_000_000_000)
    assert control.epoch == 1_700_000_000_000
    heard = []

    async def on_say(text, epoch, _prompt=False):
        heard.append(epoch)

    control.on_say = on_say

    async def main():
        await control._dispatch(json.dumps({"type": "say", "text": "Hi", "epoch": True}))
        await control._dispatch(json.dumps({"type": "say", "text": "Hi", "epoch": 1}))

    asyncio.run(main())
    assert heard == [1]


# --- Phase 3 round 2: when a queued reply counts as talked over ---------------


def run_with_says(control, processor, says, frames):
    """Run the bridge on `frames` while Electron's 'say' messages arrive at
    the given times: says is a list of (delay in s, text, epoch)."""

    async def electron():
        for delay, text, epoch, *prompt in says:
            await asyncio.sleep(delay)
            await control.on_say(text, epoch, *prompt)

    async def main():
        task = asyncio.create_task(electron())
        down, _ = await run_test(processor, frames_to_send=frames, expected_down_frames=None)
        await task
        return down

    return asyncio.run(main())


def test_a_reply_that_finished_playing_is_not_talked_over():
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.05, "Done.", 0)],
        [
            SleepFrame(sleep=0.1),
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),  # the reply played to the end
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert control.sent[0] == {"type": "user-speaking", "epoch": 1, "interrupted": False}


def test_the_next_turn_starts_with_nothing_queued():
    # The interruption at the first turn dropped the queued reply; the turn
    # after it must not count as talking over that reply again.
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.05, "A long story.", 0)],
        [
            SleepFrame(sleep=0.1),
            VADUserStartedSpeakingFrame(),
            transcript("wait"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
            VADUserStartedSpeakingFrame(),
            transcript("go on"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert [m for m in control.sent if m["type"] == "user-speaking"] == [
        {"type": "user-speaking", "epoch": 1, "interrupted": True},
        {"type": "user-speaking", "epoch": 2, "interrupted": False},
    ]


def test_a_dropped_stale_reply_is_not_queued_speech():
    control = RecordingControl()
    control.epoch = 3
    processor = bridge(control)
    down = run_with_says(
        control,
        processor,
        [(0.05, "From an older turn.", 2)],
        [SleepFrame(sleep=0.1), VADUserStartedSpeakingFrame(), SleepFrame(sleep=0.1)],
    )
    assert not [f for f in down if isinstance(f, TTSSpeakFrame)]
    assert control.sent[0] == {"type": "user-speaking", "epoch": 4, "interrupted": False}


def test_the_failure_line_counts_as_queued_speech():
    # Electron says the failure line with the latest epoch, like any reply.
    control = RecordingControl()
    control.epoch = 5
    processor = bridge(control)
    down = run_with_says(
        control,
        processor,
        [(0.05, "Sorry, that didn't work. The details are on the screen.", 5)],
        [SleepFrame(sleep=0.1), VADUserStartedSpeakingFrame(), SleepFrame(sleep=0.1)],
    )
    assert [f.text for f in down if isinstance(f, TTSSpeakFrame)] == [
        "Sorry, that didn't work. The details are on the screen."
    ]
    assert control.sent[0] == {"type": "user-speaking", "epoch": 6, "interrupted": True}


@pytest.mark.xfail(
    strict=True,
    reason="Known gap: BotStoppedSpeaking between two sentences clears the flag "
    "while the next sentence is still being synthesized, so talking over it "
    "is not reported as an interruption.",
)
def test_a_sentence_still_being_made_between_two_sentences_counts_as_talked_over():
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.05, "First sentence.", 0), (0.1, "Second sentence.", 0)],
        [
            SleepFrame(sleep=0.1),
            BotStartedSpeakingFrame(),  # the first sentence plays
            SleepFrame(sleep=0.1),  # the second one is handed to Kokoro
            BotStoppedSpeakingFrame(),  # the first one ended; the second isn't audible yet
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert control.sent[0] == {"type": "user-speaking", "epoch": 1, "interrupted": True}


# --- Overlap: turns that may be the app's own voice ---------------------------


def overlap_of(frames, after_secs=None):
    control = RecordingControl()
    processor = bridge(control)
    if after_secs is not None:
        processor.overlap_after_secs = after_secs
    asyncio.run(run_test(processor, frames_to_send=frames))
    return [m["overlap"] for m in control.sent if m["type"] == "transcript"]


def test_a_turn_well_after_the_app_stopped_does_not_overlap():
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.15),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [False]


def test_a_turn_just_after_the_app_stopped_overlaps():
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.02),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.5,
    ) == [True]


def test_overlap_in_any_segment_flags_the_whole_turn():
    # The turn starts in the clear, pauses briefly, and its second segment
    # begins while the app is speaking: the whole turn is flagged.
    assert overlap_of(
        [
            VADUserStartedSpeakingFrame(),
            transcript("go"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.03),
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            transcript("ahead"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [True]


def test_overlap_does_not_carry_into_the_next_turn():
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            transcript("stop"),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [True, False]


# --- Test-engineer review (Phase 4) -------------------------------------------


def test_a_turn_that_starts_while_a_prompt_is_queued_overlaps():
    # The prompt was handed to Kokoro but isn't audible yet when the user
    # starts: the turn may still hear part of it, so it is flagged.
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.01
    run_with_says(
        control,
        processor,
        [(0.02, "billing wants to run npm. Answer yes or no for billing.", 0)],
        [
            SleepFrame(sleep=0.1),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    transcripts = [m for m in control.sent if m["type"] == "transcript"]
    assert transcripts == [{"type": "transcript", "text": "yes", "epoch": 1, "overlap": True}]


def test_noise_over_the_app_flags_words_that_follow_in_the_same_turn():
    # A turn with no words stays open (up to the stop timeout, 5 s by
    # default), so words soon after noise over the app share its flag: the
    # safe side.
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),  # noise over the app: no words
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [True]


def test_a_wordless_overlapping_turn_that_timed_out_does_not_flag_the_next():
    control = RecordingControl()
    processor = ElectronBridge(
        control,
        user_turn_strategies=UserTurnStrategies(
            start=[VADUserTurnStartStrategy()],
            stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.1)],
        ),
        user_turn_stop_timeout=0.2,
    )
    processor.overlap_after_secs = 0.1
    frames = [
        BotStartedSpeakingFrame(),
        VADUserStartedSpeakingFrame(),  # noise over the app: no words
        VADUserStoppedSpeakingFrame(),
        BotStoppedSpeakingFrame(),
        SleepFrame(sleep=0.6),  # the empty turn times out
        VADUserStartedSpeakingFrame(),
        transcript("yes"),
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.3),
    ]
    asyncio.run(run_test(processor, frames_to_send=frames))
    transcripts = [m for m in control.sent if m["type"] == "transcript"]
    assert transcripts == [{"type": "transcript", "text": "yes", "epoch": 2, "overlap": False}]


def test_a_turn_in_the_gap_between_two_sentences_overlaps():
    # Between two sentences the app may stop and start again; a turn that
    # starts in the gap, within the window, is flagged.
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            transcript("allow billing"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.5,
    ) == [True]


def test_the_app_starting_to_speak_mid_segment_flags_the_turn():
    # An announcement begins while the user is already talking: no new VAD
    # start fires, but the turn still overlaps the app.
    assert overlap_of(
        [
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            BotStartedSpeakingFrame(),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [True]


def test_the_app_speaking_between_turns_does_not_flag_the_next_one():
    assert overlap_of(
        [
            VADUserStartedSpeakingFrame(),
            transcript("status"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.2),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [False, False]


# --- Test engineer, round 2: the 0.4 s window and the app starting mid-turn ---


def test_the_default_window_is_0_4_seconds():
    from electron_bridge import OVERLAP_AFTER_SECS

    assert OVERLAP_AFTER_SECS == 0.4
    assert bridge(RecordingControl()).overlap_after_secs == 0.4


def test_with_the_default_window_a_turn_0_15_s_after_the_app_stopped_overlaps():
    # Echo of the app's last words shows up well inside the window.
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.15),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ]
    ) == [True]


def test_with_the_default_window_a_turn_0_7_s_after_the_app_stopped_does_not():
    # A natural answer to a prompt (QA measured 0.25-0.85 s) is not refused
    # once the window has passed.
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.7),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ]
    ) == [False]


def test_the_window_counts_from_the_last_stop_not_the_first():
    # Two sentences: the window restarts when the second one stops.
    assert overlap_of(
        [
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.6),
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.15),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ]
    ) == [True]


def test_the_app_starting_during_the_second_segment_flags_the_turn():
    # The turn starts in the clear; the user pauses (still one turn), and the
    # app starts speaking while their second segment is under way.
    assert overlap_of(
        [
            VADUserStartedSpeakingFrame(),
            transcript("go"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.03),
            VADUserStartedSpeakingFrame(),
            transcript("ahead"),
            BotStartedSpeakingFrame(),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [True]


def test_the_app_speaking_wholly_inside_a_segment_flags_the_turn():
    # A short announcement starts and ends while the user is talking.
    assert overlap_of(
        [
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            BotStartedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.2),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [True]


def test_the_app_starting_after_the_users_segment_ended_does_not_flag_it():
    # The user's words are done (VAD stopped) and the app then speaks before
    # the turn closes: the words were not spoken over it.
    assert overlap_of(
        [
            VADUserStartedSpeakingFrame(),
            transcript("status"),
            VADUserStoppedSpeakingFrame(),
            BotStartedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
        after_secs=0.1,
    ) == [False]


def test_a_stale_line_between_turns_flags_nothing():
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.05
    run_with_says(
        control,
        processor,
        [(0.6, "Old reply.", 0)],
        [
            VADUserStartedSpeakingFrame(),
            transcript("status"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.8),  # the turn ends; the stale line arrives
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert [m["overlap"] for m in control.sent if m["type"] == "transcript"] == [False, False]


def test_stale_reply_text_dropped_during_a_turn_flags_nothing():
    # Text from a reply the user cut off arrives late all the time.
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.05
    run_with_says(
        control,
        processor,
        [(0.15, "Here is the rest of the old reply.", 0)],
        [
            SleepFrame(sleep=0.1),
            VADUserStartedSpeakingFrame(),
            transcript("allow billing"),
            SleepFrame(sleep=0.1),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert [m["overlap"] for m in control.sent if m["type"] == "transcript"] == [False]


def test_control_passes_the_prompt_flag():
    control = Control()
    got = []

    async def on_say(text, epoch, prompt):
        got.append((text, epoch, prompt))

    control.on_say = on_say

    async def main():
        await control._dispatch(json.dumps({"type": "say", "text": "a", "epoch": 1, "prompt": True}))
        await control._dispatch(json.dumps({"type": "say", "text": "b", "epoch": 1}))
        await control._dispatch(json.dumps({"type": "say", "text": "c", "epoch": 1, "prompt": "yes"}))

    asyncio.run(main())
    assert got == [("a", 1, True), ("b", 1, False), ("c", 1, False)]


# --- Test engineer, round 3 ---------------------------------------------------


def test_a_current_line_during_a_turn_is_spoken_and_flags_nothing_by_itself():
    # Electron already knew of the turn (epoch 1): the line is current, so
    # it is queued, not dropped. Main counts it as spoken in turn 1, so
    # turn 1 itself can't answer it; that is main's job, not this flag's.
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.05
    down = run_with_says(
        control,
        processor,
        [(0.1, "billing wants to run npm. Answer yes or no for billing.", 1)],
        [
            VADUserStartedSpeakingFrame(),
            transcript("status"),
            SleepFrame(sleep=0.15),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert [f.text for f in down if isinstance(f, TTSSpeakFrame)] == [
        "billing wants to run npm. Answer yes or no for billing."
    ]
    sent = [m for m in control.sent if m["type"] == "transcript"]
    assert sent == [{"type": "transcript", "text": "status", "epoch": 1, "overlap": False}]


def test_electron_hears_when_a_voice_session_starts_and_ends():
    # Without a session nothing Electron sends is spoken, so Electron must
    # know: a prompt sent then would otherwise count as heard.
    control = RecordingControl()
    processor = bridge(control)
    asyncio.run(run_test(processor, frames_to_send=[]))  # start, then end
    assert control.sessions == [True, False]
    assert control.on_say is None
    assert control.session_up is False


# --- Phase 5: prompts and announcements never start while the user talks ---


PROMPT = "billing wants to run npm. Answer yes or no for billing."


def run_with_messages(control, processor, messages, frames):
    """Run the bridge on `frames` while Electron's messages arrive through
    the control channel at the given times: (delay in s, message dict)."""

    async def electron():
        for delay, message in messages:
            await asyncio.sleep(delay)
            await control._dispatch(json.dumps({"type": "say", **message}))

    async def main():
        task = asyncio.create_task(electron())
        down, _ = await run_test(processor, frames_to_send=frames, expected_down_frames=None)
        await task
        return down

    return asyncio.run(main())


def spoken_texts(down):
    return [f.text for f in down if isinstance(f, TTSSpeakFrame)]


def played():
    """What the output transport reports as one queued line plays."""
    return [BotStartedSpeakingFrame(), SleepFrame(sleep=0.05), BotStoppedSpeakingFrame(), SleepFrame(sleep=0.05)]


def test_a_prompt_while_the_user_is_quiet_is_spoken_at_once_and_acknowledged():
    control = RecordingControl()
    down = run_with_messages(
        control,
        bridge(control),
        [(0.05, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "req-1"})],
        [SleepFrame(sleep=0.2)],
    )
    assert spoken_texts(down) == [PROMPT]
    assert control.sent == [{"type": "spoken", "id": "req-1", "epoch": 0}]


def test_a_prompt_sent_during_a_turn_waits_until_the_turn_ends():
    # Electron sent it with the turn's own epoch (it knew the turn began):
    # it must not play over the user, and its acknowledgement comes after
    # the turn's transcript, so main counts it as heard only from then on.
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.05
    down = run_with_messages(
        control,
        processor,
        [(0.1, {"text": PROMPT, "epoch": 1, "prompt": True, "id": "req-1"})],
        [
            VADUserStartedSpeakingFrame(),
            transcript("what is billing doing"),
            SleepFrame(sleep=0.5),  # said at a human pace
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert spoken_texts(down) == [PROMPT]
    assert [m["type"] for m in control.sent] == ["user-speaking", "transcript", "spoken"]
    assert control.sent[1]["overlap"] is False
    assert control.sent[2] == {"type": "spoken", "id": "req-1", "epoch": 1}


def test_a_prompt_tagged_with_the_turn_before_is_held_not_dropped():
    # Electron sent it for epoch 0 just as the user began turn 1: it is no
    # reply to a turn, so it plays once turn 1 is over.
    control = RecordingControl()
    processor = bridge(control)
    down = run_with_messages(
        control,
        processor,
        [(0.15, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "req-1"})],
        [
            SleepFrame(sleep=0.1),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            SleepFrame(sleep=0.1),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert spoken_texts(down) == [PROMPT]
    transcripts = [m for m in control.sent if m["type"] == "transcript"]
    # Nothing was spoken over this turn, so it is not flagged; main refuses
    # an answer to a prompt it has no acknowledgement for.
    assert transcripts == [{"type": "transcript", "text": "yes", "epoch": 1, "overlap": False}]
    assert control.sent[-1] == {"type": "spoken", "id": "req-1", "epoch": 1}


def test_says_which_line_the_user_talked_over():
    # A report read out line by line: talking over its first line says so,
    # so Electron can stop the rest of it.
    control = RecordingControl()
    down = run_with_messages(
        control,
        bridge(control),
        [(0.05, {"text": "Billing found two bugs.", "epoch": 0, "announce": True, "id": "report-3-1"})],
        [
            SleepFrame(sleep=0.1),
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert spoken_texts(down) == ["Billing found two bugs."]
    assert control.sent[-1] == {
        "type": "user-speaking",
        "epoch": 1,
        "interrupted": True,
        "playing": "report-3-1",
    }


def test_names_no_line_when_the_app_was_quiet_or_the_line_had_no_id():
    control = RecordingControl()
    run_with_messages(
        control,
        bridge(control),
        [(0.05, {"text": "Billing found two bugs.", "epoch": 0, "announce": True, "id": "report-3-1"})],
        [
            SleepFrame(sleep=0.1),
            *played(),
            SleepFrame(sleep=0.6),
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert control.sent[-1] == {"type": "user-speaking", "epoch": 1, "interrupted": False}
    # Over a reply line (no id) playing after it: nothing is named.
    control = RecordingControl()
    run_with_messages(
        control,
        bridge(control),
        [
            (0.05, {"text": "Billing found two bugs.", "epoch": 0, "announce": True, "id": "report-3-1"}),
            (0.1, {"text": "Sure, starting it.", "epoch": 0}),
        ],
        [
            SleepFrame(sleep=0.2),
            *played(),  # the report line
            BotStartedSpeakingFrame(),  # the reply line
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert control.sent[-1] == {"type": "user-speaking", "epoch": 1, "interrupted": True}


def test_names_the_line_playing_not_one_queued_behind_it():
    # A reply handed over while a report line plays waits behind it: the
    # user talking over the report still names the report's line.
    control = RecordingControl()
    run_with_messages(
        control,
        bridge(control),
        [
            (0.05, {"text": "Billing found two bugs.", "epoch": 0, "announce": True, "id": "report-3-1"}),
            (0.1, {"text": "Sure, starting it.", "epoch": 0}),
        ],
        [
            SleepFrame(sleep=0.2),
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert control.sent[-1] == {
        "type": "user-speaking",
        "epoch": 1,
        "interrupted": True,
        "playing": "report-3-1",
    }


def test_an_announcement_waits_for_the_user_too():
    control = RecordingControl()
    processor = bridge(control)
    down = run_with_messages(
        control,
        processor,
        [(0.05, {"text": "vo-sandbox is done.", "epoch": 0, "announce": True})],
        [
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.4),  # said at a human pace
            transcript("start an agent"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert spoken_texts(down) == ["vo-sandbox is done."]
    # An announcement has no id, so nothing is acknowledged.
    assert [m["type"] for m in control.sent] == ["user-speaking", "transcript"]


def test_held_lines_never_start_while_the_user_is_speaking():
    # Record what was queued for speech while the user was mid-turn.
    control = RecordingControl()
    processor = bridge(control)
    queued_mid_turn = []
    original = processor._speak

    async def spy(text, line_id):
        queued_mid_turn.append(processor._user_busy() or processor._app_busy())
        await original(text, line_id)

    processor._speak = spy
    run_with_messages(
        control,
        processor,
        [
            (0.05, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "a"}),
            (0.05, {"text": "vo-sandbox is done.", "epoch": 0, "announce": True}),
        ],
        [
            VADUserStartedSpeakingFrame(),
            transcript("hello"),
            SleepFrame(sleep=0.2),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
            *played(),  # the prompt plays; then the announcement may go
            SleepFrame(sleep=0.1),
        ],
    )
    assert queued_mid_turn == [False, False]


def test_held_lines_play_in_order():
    control = RecordingControl()
    down = run_with_messages(
        control,
        bridge(control),
        [
            (0.05, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "a"}),
            (0.01, {"text": "vo-sandbox is done.", "epoch": 0, "announce": True}),
            (0.01, {"text": "web wants to run git. Answer yes or no for web.", "epoch": 0, "prompt": True, "id": "b"}),
        ],
        [
            VADUserStartedSpeakingFrame(),
            transcript("hello"),
            SleepFrame(sleep=0.2),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
            *played(),
            *played(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert spoken_texts(down) == [
        PROMPT,
        "vo-sandbox is done.",
        "web wants to run git. Answer yes or no for web.",
    ]
    assert [m["id"] for m in control.sent if m["type"] == "spoken"] == ["a", "b"]


def test_a_wordless_turn_releases_held_lines_at_the_stop_timeout():
    # A cough starts a turn that never gets words; the stop timeout ends it,
    # and what was held plays then instead of waiting for the next words.
    control = RecordingControl()
    processor = ElectronBridge(
        control,
        user_turn_strategies=UserTurnStrategies(
            start=[VADUserTurnStartStrategy()],
            stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.1)],
        ),
        user_turn_stop_timeout=0.2,
    )
    down = run_with_messages(
        control,
        processor,
        [(0.05, {"text": "vo-sandbox is done.", "epoch": 0, "announce": True})],
        [
            VADUserStartedSpeakingFrame(),  # a cough: no words
            SleepFrame(sleep=0.1),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.6),
        ],
    )
    assert spoken_texts(down) == ["vo-sandbox is done."]


def test_a_session_that_ends_drops_held_lines_unacknowledged():
    control = RecordingControl()
    processor = bridge(control)
    down = run_with_messages(
        control,
        processor,
        [(0.05, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "a"})],
        [VADUserStartedSpeakingFrame(), SleepFrame(sleep=0.15)],  # ends mid-turn
    )
    assert spoken_texts(down) == []
    assert not [m for m in control.sent if m["type"] == "spoken"]


def test_replies_are_still_dropped_when_stale_and_never_held():
    control = RecordingControl()
    down = run_with_messages(
        control,
        bridge(control),
        [(0.15, {"text": "Old reply.", "epoch": 0})],
        [
            SleepFrame(sleep=0.1),
            VADUserStartedSpeakingFrame(),
            transcript("stop"),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert spoken_texts(down) == []


def test_control_passes_announce_and_a_valid_id_only():
    control = Control()
    got = []

    async def on_say(text, epoch, prompt, **extra):
        got.append((text, prompt, extra))

    control.on_say = on_say

    async def main():
        send = control._dispatch
        await send(json.dumps({"type": "say", "text": "a", "epoch": 1, "announce": True}))
        await send(json.dumps({"type": "say", "text": "b", "epoch": 1, "prompt": True, "id": "req-1"}))
        await send(json.dumps({"type": "say", "text": "c", "epoch": 1, "prompt": True, "id": 5}))
        await send(json.dumps({"type": "say", "text": "d", "epoch": 1, "prompt": True, "id": "x" * 65}))
        await send(json.dumps({"type": "say", "text": "e", "epoch": 1, "announce": "yes", "id": ""}))

    asyncio.run(main())
    assert got == [
        ("a", False, {"announce": True}),
        ("b", True, {"line_id": "req-1"}),
        ("c", True, {}),
        ("d", True, {}),
        ("e", False, {}),
    ]


# --- Test engineer, Phase 5: more hold and flush orders -----------------------


def test_a_stray_vad_stop_releases_held_lines():
    # Speech that never becomes a turn (here the start strategy wants words
    # that never come) still holds lines while it lasts; its VAD stop is what
    # releases them, since no turn end will.
    from pipecat.turns.user_start import MinWordsUserTurnStartStrategy

    control = RecordingControl()
    processor = ElectronBridge(
        control,
        user_turn_strategies=UserTurnStrategies(
            start=[MinWordsUserTurnStartStrategy(min_words=5)],
            stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.1)],
        ),
    )
    busy_at_speak = []
    original = processor._speak

    async def spy(text, line_id):
        busy_at_speak.append(processor._user_busy())
        await original(text, line_id)

    processor._speak = spy
    down = run_with_messages(
        control,
        processor,
        [(0.05, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "a"})],
        [
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.15),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert spoken_texts(down) == [PROMPT]
    assert busy_at_speak == [False]
    # No turn: nothing but the acknowledgement went to Electron.
    assert control.sent == [{"type": "spoken", "id": "a", "epoch": 0}]


def test_the_user_starting_again_mid_flush_keeps_the_rest_held():
    control = RecordingControl()
    processor = bridge(control)
    spoken = []
    original = processor._speak

    async def speak_then_user_starts(text, line_id):
        await original(text, line_id)
        spoken.append(text)
        if len(spoken) == 1:
            processor._user_speaking = True  # the user starts again here

    processor._speak = speak_then_user_starts

    async def main():
        processor._in_turn = True
        for i in range(3):
            await processor.say(f"line {i}", 0, True, line_id=f"id-{i}")
        assert spoken == []
        processor._in_turn = False
        await processor._speak_held()  # the turn ended
        assert spoken == ["line 0"]
        assert [line[1] for line in processor._held] == ["id-1", "id-2"]
        processor._user_speaking = False
        for _ in range(2):  # that speech ended; each line plays in turn
            processor._speech_queued = False
            await processor._speak_held()

    asyncio.run(main())
    assert spoken == ["line 0", "line 1", "line 2"]
    assert [m["id"] for m in control.sent if m["type"] == "spoken"] == ["id-0", "id-1", "id-2"]


def test_at_most_max_held_lines_wait_and_the_rest_are_never_acknowledged():
    from electron_bridge import MAX_HELD

    control = RecordingControl()
    extra = 5
    messages = [
        (0.05 if i == 0 else 0, {"text": f"line {i}.", "epoch": 0, "prompt": True, "id": f"id-{i}"})
        for i in range(MAX_HELD + extra)
    ]
    down = run_with_messages(
        control,
        bridge(control),
        messages,
        [
            VADUserStartedSpeakingFrame(),
            transcript("hello"),
            SleepFrame(sleep=0.2),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
            *[frame for _ in range(MAX_HELD + extra) for frame in played()],
        ],
    )
    assert spoken_texts(down) == [f"line {i}." for i in range(MAX_HELD)]
    acked = [m["id"] for m in control.sent if m["type"] == "spoken"]
    assert acked == [f"id-{i}" for i in range(MAX_HELD)]


def test_a_reply_with_an_id_is_spoken_but_never_acknowledged():
    # Only prompts are reported: a reply's id (Electron never sends one) is
    # ignored, so it can never make main count something as a heard prompt.
    control = RecordingControl()
    down = run_with_messages(
        control,
        bridge(control),
        [(0.05, {"text": "On it.", "epoch": 0, "id": "req-1"})],
        [SleepFrame(sleep=0.2)],
    )
    assert spoken_texts(down) == ["On it."]
    assert control.sent == []


def test_a_held_prompt_is_acknowledged_with_the_epoch_of_the_turn_it_waited_out():
    # Two turns: a prompt held through the first is spoken (and acknowledged
    # with that turn's epoch) before the second begins; main binds a bare yes
    # to the turn after it.
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.05
    run_with_messages(
        control,
        processor,
        [(0.05, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "a"})],
        [
            VADUserStartedSpeakingFrame(),
            transcript("what is billing doing"),
            SleepFrame(sleep=0.5),  # said at a human pace
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            SleepFrame(sleep=0.1),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    kinds = [(m["type"], m.get("epoch")) for m in control.sent]
    assert kinds == [
        ("user-speaking", 1),
        ("transcript", 1),
        ("spoken", 1),
        ("user-speaking", 2),
        ("transcript", 2),
    ]


def test_a_prompt_queued_behind_a_reply_counts_as_talked_over_once_the_reply_ends():
    # The prompt waits for the reply to finish, then goes to Kokoro (and is
    # acknowledged): talking over it from then on counts as interrupting.
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.05
    run_with_messages(
        control,
        processor,
        [(0.15, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "a"})],
        [
            SleepFrame(sleep=0.1),
            BotStartedSpeakingFrame(),  # a reply plays
            SleepFrame(sleep=0.1),  # the prompt goes to Kokoro behind it
            BotStoppedSpeakingFrame(),  # the reply ends; the prompt isn't audible yet
            SleepFrame(sleep=0.1),  # past the overlap window
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert control.sent[0] == {"type": "spoken", "id": "a", "epoch": 0}
    # Not audible yet, so no line is named as talked over.
    assert control.sent[1] == {"type": "user-speaking", "epoch": 1, "interrupted": True}


# --- Phase 5 round 1: one held line at a time, after the app is quiet ------


def test_a_prompt_waits_for_the_reply_playing_and_is_acknowledged_when_it_ends():
    control = RecordingControl()
    down = run_with_messages(
        control,
        bridge(control),
        [(0.1, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "a"})],
        [
            BotStartedSpeakingFrame(),  # a reply is playing
            SleepFrame(sleep=0.3),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.1),
        ],
    )
    assert spoken_texts(down) == [PROMPT]
    assert control.sent == [{"type": "spoken", "id": "a", "epoch": 0}]


def test_a_prompt_waits_behind_a_reply_still_being_made():
    # A reply sentence went to Kokoro but isn't audible yet: the prompt
    # waits, so it is not acknowledged before that reply has played.
    control = RecordingControl()
    processor = bridge(control)

    async def main():
        await processor.say("Here is the status.", 0)
        await processor.say(PROMPT, 0, True, line_id="a")
        assert control.sent == []
        assert [line[0] for line in processor._held] == [PROMPT]

    asyncio.run(main())


def test_held_lines_go_once_queued_speech_is_stale():
    # Kokoro made no audio for a queued line, so no stop is ever reported:
    # after QUEUED_STALE_SECS the held line goes anyway.
    import electron_bridge

    control = RecordingControl()
    processor = bridge(control)
    old = electron_bridge.QUEUED_STALE_SECS
    electron_bridge.QUEUED_STALE_SECS = 0.2
    try:

        async def main():
            await processor.say("Hmm.", 0)
            await processor.say(PROMPT, 0, True, line_id="a")
            assert control.sent == []
            await asyncio.sleep(0.5)
            assert control.sent == [{"type": "spoken", "id": "a", "epoch": 0}]

        asyncio.run(main())
    finally:
        electron_bridge.QUEUED_STALE_SECS = old


def test_the_acknowledgement_carries_the_epoch_from_before_the_hand_off():
    control = RecordingControl()
    processor = bridge(control)
    original = processor.push_frame

    async def push_then_turn_starts(frame, *args, **kwargs):
        await original(frame, *args, **kwargs)
        control.epoch += 1  # a turn starts while the line is handed over

    processor.push_frame = push_then_turn_starts

    async def main():
        await processor.say(PROMPT, 0, True, line_id="a")

    asyncio.run(main())
    assert control.sent == [{"type": "spoken", "id": "a", "epoch": 0}]


# --- Final security review: a new session taking over is reported ----------


def test_each_new_session_gets_its_own_id_and_hello_names_it():
    sent = []

    class Capture(Control):
        async def send(self, message):
            sent.append(message)
            return True

    control = Capture()

    async def main():
        await control.set_session(True)
        await control.set_session(True)  # a new session took over
        await control.set_session(False)

    asyncio.run(main())
    assert [(m["up"], m["id"]) for m in sent] == [(True, 1), (True, 2), (False, 2)]


def test_hello_carries_the_session_id_only_while_one_is_up():
    control = Control()
    control.session_up = True
    control.session_id = 7

    async def test(client):
        ws = await client.ws_connect("/ws", headers=AUTH)
        hello = json.loads((await ws.receive()).data)
        assert hello == {"type": "hello", "epoch": 0, "session": True, "sessionId": 7}
        await ws.close()

    run_ws(test, control)


# --- Unsay: a held line whose request no longer waits is never said ---------


def test_control_passes_only_valid_unsay_ids():
    control = Control()
    got = []
    control.on_unsay = got.append

    async def main():
        send = control._dispatch
        await send(json.dumps({"type": "unsay", "ids": ["a", "", 5, None, "x" * 65, "x" * 64]}))
        await send(json.dumps({"type": "unsay", "ids": "a"}))
        await send(json.dumps({"type": "unsay"}))
        await send(json.dumps({"type": "unsay", "ids": [1, 2]}))
        await send(json.dumps({"type": "unsay", "ids": [f"id-{i}" for i in range(MAX_UNSAY_IDS + 5)]}))

    asyncio.run(main())
    assert got == [{"a", "x" * 64}, {f"id-{i}" for i in range(MAX_UNSAY_IDS)}]


def test_unsay_with_no_session_attached_is_ignored():
    control = RecordingControl()
    processor = bridge(control)

    async def main():
        processor._in_turn = True
        await processor.say("line a", 0, True, line_id="a")
        control.on_unsay = None  # the session ended, as cleanup leaves it
        await control._dispatch(json.dumps({"type": "unsay", "ids": ["a"]}))

    asyncio.run(main())
    assert processor._held == [("line a", "a", True)]
    assert control.sent == []


def test_unsay_drops_exactly_the_held_lines_named():
    control = RecordingControl()
    processor = bridge(control)

    async def main():
        processor._in_turn = True  # everything waits for the user
        await processor.say("line a", 0, True, line_id="a")
        await processor.say("done.", 0, announce=True)
        await processor.say("line b", 0, True, line_id="b")
        await processor.say("line c", 0, True, line_id="c")
        processor.unsay({"a", "c", "not-held"})

    asyncio.run(main())
    assert processor._held == [("done.", None, False), ("line b", "b", True)]


def test_a_prompt_taken_back_during_a_turn_is_never_spoken_or_acknowledged():
    control = RecordingControl()
    down = run_with_messages(
        control,
        bridge(control),
        [
            (0.05, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "req-1"}),
            (0.01, {"text": "web wants to run git. Answer yes or no for web.", "epoch": 0, "prompt": True, "id": "req-2"}),
            # Billing's request was answered on its card meanwhile.
            (0.05, {"type": "unsay", "ids": ["req-1"]}),
        ],
        [
            VADUserStartedSpeakingFrame(),
            transcript("hello"),
            SleepFrame(sleep=0.2),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),
        ],
    )
    assert spoken_texts(down) == ["web wants to run git. Answer yes or no for web."]
    assert [m["id"] for m in control.sent if m["type"] == "spoken"] == ["req-2"]


def test_a_finished_session_stops_taking_unsay():
    control = RecordingControl()
    processor = bridge(control)
    assert control.on_unsay == processor.unsay
    assert control.on_channel_lost == processor.drop_prompts
    asyncio.run(run_test(processor, frames_to_send=[]))
    assert control.on_unsay is None
    assert control.on_channel_lost is None


# --- The control channel goes: held prompts go with it ------------------------


def say_message(text: str, line_id: str, **flags) -> str:
    return json.dumps({"type": "say", "text": text, "epoch": 0, "id": line_id, **flags})


def test_held_prompts_are_dropped_when_the_control_channel_closes():
    # Electron forgets the prompts it sent when the channel drops (a bare yes
    # can't answer them), and an unsay sent meanwhile is lost: a prompt still
    # held must not play once the user's turn ends.
    control = Control()
    processor = bridge(control)
    processor._in_turn = True  # the user is talking: everything is held

    async def test(client):
        ws = await client.ws_connect("/ws", headers=AUTH)
        await ws.receive()  # hello
        await ws.send_str(say_message(PROMPT, "req-1", prompt=True))
        await ws.send_str(say_message("web is done.", "note-1", announce=True))
        await asyncio.sleep(0.05)
        assert [line[1] for line in processor._held] == ["req-1", "note-1"]
        await ws.close()
        await asyncio.sleep(0.05)
        # The announcement is still true, so it still plays.
        assert processor._held == [("web is done.", "note-1", False)]

    run_ws(test, control)


def test_a_new_control_connection_drops_only_the_prompts_held_before_it():
    control = Control()
    processor = bridge(control)
    processor._in_turn = True

    async def test(client):
        first = await client.ws_connect("/ws", headers=AUTH)
        await first.receive()
        await first.send_str(say_message(PROMPT, "req-1", prompt=True))
        await asyncio.sleep(0.05)
        second = await client.ws_connect("/ws", headers=AUTH)
        await second.receive()
        await second.send_str(say_message("web wants to run git. Answer yes or no for web.", "req-2", prompt=True))
        await asyncio.sleep(0.05)
        assert [line[1] for line in processor._held] == ["req-2"]
        await second.close()

    run_ws(test, control)


# --- Echo and filler: turns that are not the user's words --------------------

REPLY = "I'm doing well, thanks for asking. How can I help you today?"


@pytest.fixture
def logs():
    lines: list[str] = []
    sink = logger.add(lambda message: lines.append(message.record["message"]), level="INFO")
    yield lines
    logger.remove(sink)


def turn_texts(control):
    turns = [m for m in control.sent if m["type"] == "transcript"]
    return [(m["text"], m["epoch"], m["overlap"]) for m in turns]


def says_at_once(lines):
    """Electron's 'say' messages for `lines`, all at once, as a reply
    streamed sentence by sentence hands them over."""
    return [(0.02 if index == 0 else 0.0, line, 0) for index, line in enumerate(lines)]


def pace(words):
    """Seconds a person would plausibly take to say `words` (the rate gate
    drops turns whose voice was shorter than the words allow)."""
    return 0.12 * len(words_of(words))


def each_played(lines):
    """What the output transport reports as each of `lines` plays to the end."""
    frames = []
    for _ in lines:
        frames += [BotStartedSpeakingFrame(), SleepFrame(sleep=0.05), BotStoppedSpeakingFrame()]
    return frames


def heard_over(line, words, *, played=(), queued=()):
    """The app hands `line` to Kokoro (after the lines `played`, which play
    to the end first, and before the lines `queued` behind it) and is
    playing it when a turn with `words` begins."""
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        says_at_once([*played, line, *queued]),
        [
            SleepFrame(sleep=0.1),
            *each_played(played),
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            transcript(words),
            SleepFrame(sleep=pace(words)),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),  # the interruption stopped it
            SleepFrame(sleep=0.3),
        ],
    )
    return control


def heard_after(line, words, gap, *, played=()):
    """The app plays `line` to the end (after the lines `played`), and `gap`
    seconds later a turn with `words` begins (the echo window here is 0.2 s)."""
    control = RecordingControl()
    processor = bridge(control)
    processor.overlap_after_secs = 0.2
    run_with_says(
        control,
        processor,
        says_at_once([*played, line]),
        [
            SleepFrame(sleep=0.1),
            *each_played([*played, line]),
            SleepFrame(sleep=gap),
            VADUserStartedSpeakingFrame(),
            transcript(words),
            SleepFrame(sleep=pace(words)),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    return control


def test_words_are_compared_without_case_punctuation_or_apostrophes():
    assert words_of("Don't stop, VO-Sandbox!") == ["dont", "stop", "vo", "sandbox"]
    assert words_of("...") == []


def test_a_run_is_consecutive_whole_words_with_spaces_not_counting():
    said = [words_of("Starting an agent in vo-sandbox."), words_of("It will list the files.")]
    assert is_run(said, words_of("an agent in"))
    assert is_run(said, words_of("in vosandbox"))  # Whisper's spelling
    assert is_run([words_of("Start vosandbox.")], words_of("vo sandbox"))
    assert is_run(said, words_of("vo sandbox it will"))  # from one line into the next
    assert not is_run(said, words_of("agent the files"))  # not consecutive
    assert not is_run(said, words_of("an agent in billing"))  # a word the app didn't say
    assert not is_run(said, words_of("gent in"))  # part of a word
    assert not is_run(said, [])
    assert not is_run([], words_of("starting"))


def test_at_end_a_run_must_end_where_the_last_line_ended():
    said = [words_of("Answer yes or no for billing."), words_of("Done.")]
    assert is_run(said, words_of("done"), at_end=True)
    assert is_run(said, words_of("billing done"), at_end=True)
    assert not is_run(said, words_of("for billing"), at_end=True)  # an earlier line's end
    assert is_run(said, words_of("for billing"))
    assert not is_run(said, words_of("yes or no"), at_end=True)
    assert is_run(said, words_of("yes or no"))


def test_answers_are_the_ones_main_takes_as_approvals():
    answers = ("Yes.", "No!", "yes please", "Go ahead.", "Don't.", "no, deny it")
    for text in (*answers, "Thank you, yes."):
        assert is_answer(words_of(text)), text
    for text in ("yes billing", "stop", "okay", "thank you", "allow billing"):
        assert not is_answer(words_of(text)), text


def test_filler_is_only_whispers_stock_phrases_never_an_answer_or_a_command():
    fillers = ("Thank you.", "you", "So.", "Thanks.", "Bye.", "Thank you very much.")
    for text in (*fillers, "Thanks for watching!", "Thank you. Thank you.", ".", "..."):
        assert FILLER.fullmatch(" ".join(words_of(text))), text
    words = ("yes", "no", "okay", "stop", "wait", "so allow billing", "thank you billing")
    for text in (*words, "you there", "status"):
        assert not FILLER.fullmatch(" ".join(words_of(text))), text


def test_the_apps_own_words_heard_over_it_are_dropped(logs):
    control = heard_over(REPLY, "Help you today.")
    # The turn still counted (and interrupted the app), but sent no words.
    assert control.sent == [{"type": "user-speaking", "epoch": 1, "interrupted": True}]
    assert "Dropped echo turn: 'Help you today.'" in logs


def test_echo_across_two_lines_said_one_after_the_other_is_dropped():
    control = heard_over("How can I help?", "doing well how can", played=["I'm doing well."])
    assert turn_texts(control) == []


def test_words_only_in_a_line_queued_behind_the_one_playing_are_kept():
    # Handed over at once, but only the first is audible when the user cuts
    # in: the second has no echo yet, and the interruption throws it away.
    control = heard_over(
        "Billing is done.",
        "Start an agent in vo sandbox.",
        queued=["Should I start an agent in vo-sandbox?"],
    )
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": True},
        {"type": "transcript", "text": "Start an agent in vo sandbox.", "epoch": 1, "overlap": True},
    ]


def test_words_from_a_line_before_the_one_before_are_kept():
    played = ["Billing is done.", "It took a minute."]
    # The line before the one playing may still echo; the one before that
    # finished a whole line ago.
    assert turn_texts(heard_over("Anything else?", "a minute", played=played)) == []
    control = heard_over("Anything else?", "billing is done", played=played)
    assert turn_texts(control) == [("billing is done", 1, True)]


def test_after_a_barge_in_the_next_line_to_play_is_the_one_matched():
    # The line queued behind the one cut off never plays: the reply that
    # follows the user's turn is the next line that starts.
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [
            *says_at_once(["Billing is done.", "Should I start an agent?"]),
            (0.5, "Starting an agent in vo-sandbox.", 1),
        ],
        [
            SleepFrame(sleep=0.1),
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            transcript("wait"),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.55),  # the user's turn ends; the reply comes
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            transcript("an agent in vo sandbox"),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert turn_texts(control) == [("wait", 1, True)]
    assert [m["epoch"] for m in control.sent if m["type"] == "user-speaking"] == [1, 2]


def heard_over_a_line_begun_mid_turn(words):
    """The user is already speaking when a line tagged with their turn is
    handed over and begins to play."""
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.1, "Starting an agent in billing.", 1)],
        [
            VADUserStartedSpeakingFrame(),
            SleepFrame(sleep=max(0.2, pace(words))),
            BotStartedSpeakingFrame(),
            transcript(words),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    return control


def test_echo_of_a_line_that_began_while_the_user_spoke_is_dropped():
    control = heard_over_a_line_begun_mid_turn("an agent in billing")
    assert control.sent == [{"type": "user-speaking", "epoch": 1, "interrupted": False}]


def test_new_words_over_a_line_that_began_while_the_user_spoke_are_kept():
    control = heard_over_a_line_begun_mid_turn("an agent in billing please")
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": False},
        {"type": "transcript", "text": "an agent in billing please", "epoch": 1, "overlap": True},
    ]


def test_any_word_the_app_did_not_say_keeps_the_turn():
    control = heard_over(REPLY, "help you today with billing")
    assert turn_texts(control) == [("help you today with billing", 1, True)]


def test_the_apps_words_out_of_order_keep_the_turn():
    control = heard_over(REPLY, "today help")
    assert turn_texts(control) == [("today help", 1, True)]


def test_a_bare_answer_over_the_app_is_never_dropped_as_echo():
    # Main handles it: overlapping, it can say no but never allow.
    for words in ("No.", "yes"):
        assert turn_texts(heard_over(PROMPT, words)) == [(words, 1, True)]


def test_how_a_line_ended_heard_just_after_it_is_dropped(logs):
    assert turn_texts(heard_after(REPLY, "You today.", gap=0.02)) == []
    assert "Dropped echo turn: 'You today.'" in logs


def test_words_from_the_middle_of_a_line_heard_after_it_are_kept():
    # Echo after the app went quiet can only be how it ended: the user
    # picking "billing" from a question is their own answer.
    control = heard_after("Which one, billing or vo-sandbox?", "billing", gap=0.02)
    assert turn_texts(control) == [("billing", 1, True)]


def test_just_after_only_how_the_last_line_ended_counts():
    # The line before ended in "billing" too, but its echo would have come
    # while the question played.
    question, played = "Which one, billing or vo-sandbox?", ["I started an agent in billing."]
    control = heard_after(question, "billing", gap=0.02, played=played)
    assert turn_texts(control) == [("billing", 1, True)]
    assert turn_texts(heard_after(question, "vo sandbox", gap=0.02, played=played)) == []


def test_a_quick_no_after_a_prompt_still_reaches_main():
    assert turn_texts(heard_after(PROMPT, "no", gap=0.02)) == [("no", 1, True)]


def test_a_quick_answer_that_is_how_the_app_ended_still_reaches_main():
    # The orchestrator asked "Shall I go ahead?": "go ahead" right after is
    # how that line ended, but it is an answer, so main decides.
    control = heard_after("Shall I go ahead?", "Go ahead.", gap=0.02)
    assert turn_texts(control) == [("Go ahead.", 1, True)]


def test_the_apps_words_said_well_after_it_stopped_are_the_users():
    assert turn_texts(heard_after(REPLY, "You today.", gap=0.3)) == [("You today.", 1, False)]


def test_the_apps_words_said_before_its_line_is_audible_are_the_users():
    # Handed to Kokoro but not playing yet: there is no echo of it. The turn
    # still counts as talking over the app (the interruption drops the line).
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.02, "Hi! How are you?", 0)],
        [
            SleepFrame(sleep=0.1),
            VADUserStartedSpeakingFrame(),
            transcript("how are you"),
            SleepFrame(sleep=0.4),  # said at a human pace
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert turn_texts(control) == [("how are you", 1, True)]


def test_a_reply_still_playing_long_after_it_was_handed_over_counts(monkeypatch):
    monkeypatch.setattr("electron_bridge.SAID_GAP_SECS", 0.05)
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.02, REPLY, 0)],
        [
            SleepFrame(sleep=0.05),
            BotStartedSpeakingFrame(),
            SleepFrame(sleep=0.4),  # far longer than the gap, still playing
            VADUserStartedSpeakingFrame(),
            transcript("thanks for asking"),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert turn_texts(control) == []


def test_a_line_from_before_the_app_last_went_quiet_does_not_count(monkeypatch):
    monkeypatch.setattr("electron_bridge.SAID_GAP_SECS", 0.1)
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.02, "Billing is done.", 0), (0.4, "Anything else?", 0)],
        [
            SleepFrame(sleep=0.05),
            BotStartedSpeakingFrame(),
            SleepFrame(sleep=0.05),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.4),  # quiet for longer than the gap
            BotStartedSpeakingFrame(),  # the second line
            VADUserStartedSpeakingFrame(),
            transcript("billing is done"),
            SleepFrame(sleep=0.4),  # said at a human pace
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert turn_texts(control) == [("billing is done", 1, True)]
    assert processor._said == [words_of("Anything else?")]


def test_a_new_stretch_of_speech_keeps_the_lines_still_queued(monkeypatch):
    # The next line, already handed over, takes a while to start: a line
    # handed over in that quiet must not take its place.
    monkeypatch.setattr("electron_bridge.SAID_GAP_SECS", 0.1)
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [*says_at_once(["Billing is done.", "Anything else?"]), (0.3, "I'm here.", 0)],
        [
            SleepFrame(sleep=0.1),
            *each_played(["Billing is done."]),
            SleepFrame(sleep=0.3),  # quiet for longer than the gap
            BotStartedSpeakingFrame(),  # "Anything else?"
            VADUserStartedSpeakingFrame(),
            transcript("anything else"),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert turn_texts(control) == []
    assert processor._said == [words_of("Anything else?")]


def test_a_line_in_the_same_stretch_of_speech_still_counts(monkeypatch):
    monkeypatch.setattr("electron_bridge.SAID_GAP_SECS", 0.3)
    control = RecordingControl()
    processor = bridge(control)
    run_with_says(
        control,
        processor,
        [(0.02, "Billing is done.", 0), (0.15, "Anything else?", 0)],
        [
            SleepFrame(sleep=0.05),
            BotStartedSpeakingFrame(),
            SleepFrame(sleep=0.05),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.15),  # the next line follows soon after
            BotStartedSpeakingFrame(),
            VADUserStartedSpeakingFrame(),
            transcript("billing is done"),
            VADUserStoppedSpeakingFrame(),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert turn_texts(control) == []


def test_only_the_line_playing_the_one_before_and_the_queued_ones_are_kept():
    control = RecordingControl()
    processor = bridge(control)
    lines = ["One two.", "Three.", "Four five.", "Six.", "Seven."]
    run_with_says(
        control,
        processor,
        says_at_once(lines),
        [SleepFrame(sleep=0.1), *each_played(lines[:2]), BotStartedSpeakingFrame()],
    )
    assert processor._said == [["three"], ["four", "five"], ["six"], ["seven"]]
    assert processor._said_started == 2


def filler_turn(words, *segments):
    """One turn: each segment is (start_secs, seconds between the VAD's
    start and stop reports, stop_secs); the words come with the first."""
    frames = []
    for index, (start_secs, secs, stop_secs) in enumerate(segments):
        frames.append(VADUserStartedSpeakingFrame(start_secs=start_secs))
        if index == 0:
            frames.append(transcript(words))
        frames += [SleepFrame(sleep=secs), VADUserStoppedSpeakingFrame(stop_secs=stop_secs)]
        frames.append(SleepFrame(sleep=0.03))
    control = RecordingControl()
    asyncio.run(run_test(bridge(control), frames_to_send=[*frames, SleepFrame(sleep=0.3)]))
    return control


def test_whispers_filler_with_almost_no_voice_is_dropped(logs):
    control = filler_turn("Thank you.", (0.0, 0.05, 0.0))
    assert control.sent == [{"type": "user-speaking", "epoch": 1, "interrupted": False}]
    assert any(line.startswith("Dropped filler turn: 'Thank you.' (0.0") for line in logs)


def test_filler_said_with_real_voice_is_kept(logs):
    assert turn_texts(filler_turn("Thank you.", (0.0, 0.3, 0.0))) == [("Thank you.", 1, False)]
    # Logged with its voice time, to check the threshold against real use.
    assert any(line.startswith("Kept stock-phrase turn: 'Thank you.' (0.") for line in logs)


def test_voice_is_the_speaking_time_less_the_stop_delay_plus_the_start_delay():
    # 0.25 s between the reports, but the stop came 0.2 s after the speech
    # ended and the start 0.1 s after it began: 0.15 s of voice.
    assert turn_texts(filler_turn("So.", (0.1, 0.25, 0.2))) == []
    # 0.35 s between them: 0.25 s of voice, like Kokoro saying "So.".
    assert turn_texts(filler_turn("So.", (0.1, 0.35, 0.2))) == [("So.", 1, False)]


def test_voice_adds_up_over_the_segments_of_a_turn():
    control = filler_turn("Thank you.", (0.0, 0.12, 0.0), (0.0, 0.12, 0.0))
    assert turn_texts(control) == [("Thank you.", 1, False)]


def test_short_answers_and_commands_are_never_filler():
    for words in ("yes", "no", "okay", "stop", "wait", "status"):
        assert turn_texts(filler_turn(words, (0.0, 0.0, 0.0))) == [(words, 1, False)]


def test_a_turn_with_no_english_word_is_dropped_however_much_voice(logs):
    # Parakeet wrote this (Cyrillic) for garbled sound. The stock-phrase check
    # reads it as zero stock phrases, so with this much voice it was sent.
    assert turn_texts(filler_turn("Ниркс на разлешки.", (0.0, 0.5, 0.0))) == []
    assert any(line.startswith("Dropped turn with no words:") for line in logs)


def test_okay_and_yeah_with_real_voice_are_still_sent():
    for words in ("Okay.", "Yeah."):
        assert turn_texts(filler_turn(words, (0.0, 0.5, 0.0))) == [(words, 1, False)]


def test_a_sentence_whisper_made_up_from_a_short_noise_is_dropped(logs):
    # A cough or key burst: 0.2 s of voice can't hold an eight-word sentence.
    control = filler_turn("I'm going to go to the bathroom now.", (0.0, 0.2, 0.0))
    assert turn_texts(control) == []
    assert any(line.startswith("Dropped made-up turn:") for line in logs)


def test_a_real_sentence_said_at_speed_is_kept():
    # Five words in 0.8 s of voice: fast, but human.
    assert turn_texts(filler_turn("what is billing doing now", (0.0, 0.8, 0.0))) == [
        ("what is billing doing now", 1, False)
    ]


def test_short_turns_and_answers_are_never_dropped_by_the_rate_gate():
    # Two words, however little voice: left alone.
    assert turn_texts(filler_turn("go ahead", (0.0, 0.05, 0.0))) == [("go ahead", 1, False)]
    # An answer, even at three words with almost no voice.
    assert turn_texts(filler_turn("yes allow it", (0.0, 0.05, 0.0))) == [
        ("yes allow it", 1, False)
    ]


def test_filler_with_real_words_in_the_same_turn_is_kept():
    control = RecordingControl()
    frames = [
        VADUserStartedSpeakingFrame(),
        transcript("So."),
        SleepFrame(sleep=0.1),
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.03),
        VADUserStartedSpeakingFrame(),
        transcript("what is billing doing"),
        SleepFrame(sleep=0.5),  # said at a human pace
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.3),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert turn_texts(control) == [("So. what is billing doing", 1, False)]


def test_after_a_dropped_turn_the_next_one_is_not_the_very_next_after_a_prompt():
    # The prompt was acknowledged in turn 0. The dropped turn still took
    # epoch 1, so the "yes" after it is turn 2. Main binds a bare yes only
    # to the turn right after the prompt (epoch 1): it answers nothing.
    control = RecordingControl()
    processor = bridge(control)
    run_with_messages(
        control,
        processor,
        [(0.02, {"text": PROMPT, "epoch": 0, "prompt": True, "id": "req-1"})],
        [
            SleepFrame(sleep=0.1),
            BotStartedSpeakingFrame(),
            SleepFrame(sleep=0.05),
            BotStoppedSpeakingFrame(),
            SleepFrame(sleep=0.6),
            VADUserStartedSpeakingFrame(),
            transcript("Thank you."),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
            VADUserStartedSpeakingFrame(),
            transcript("yes"),
            SleepFrame(sleep=0.1),
            VADUserStoppedSpeakingFrame(),
            SleepFrame(sleep=0.3),
        ],
    )
    assert [(m["type"], m["epoch"]) for m in control.sent] == [
        ("spoken", 0),
        ("user-speaking", 1),
        ("user-speaking", 2),
        ("transcript", 2),
    ]


def test_a_prompt_held_through_a_dropped_turn_plays_after_it():
    # Acknowledged with the dropped turn's epoch: the user's next turn
    # really is the one right after it.
    control = RecordingControl()
    processor = bridge(control)
    down = run_with_messages(
        control,
        processor,
        [(0.05, {"text": PROMPT, "epoch": 1, "prompt": True, "id": "req-1"})],
        [
            VADUserStartedSpeakingFrame(),
            transcript("Thank you."),
            SleepFrame(sleep=0.1),
            VADUserStoppedSpeakingFrame(stop_secs=0.1),
            SleepFrame(sleep=0.3),
        ],
    )
    assert spoken_texts(down) == [PROMPT]
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": False},
        {"type": "spoken", "id": "req-1", "epoch": 1},
    ]
