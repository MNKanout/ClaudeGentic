"""ElectronBridge and its control channel."""

import asyncio
import json

from aiohttp.test_utils import TestClient, TestServer
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    TranscriptionFrame,
    TTSSpeakFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.tests.utils import SleepFrame, run_test
from pipecat.turns.user_start import VADUserTurnStartStrategy
from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies

from electron_bridge import MAX_SAY_CHARS, Control, ElectronBridge
from server import create_app

SECRET = "s" * 64
AUTH = {"Authorization": f"Bearer {SECRET}"}


class RecordingControl(Control):
    def __init__(self):
        super().__init__()
        self.sent: list[dict] = []

    async def send(self, message: dict) -> bool:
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
        VADUserStoppedSpeakingFrame(),
        SleepFrame(sleep=0.4),
    ]
    asyncio.run(run_test(bridge(control), frames_to_send=frames))
    assert control.sent == [
        {"type": "user-speaking", "epoch": 1, "interrupted": False},
        {"type": "transcript", "text": "start an agent in vo sandbox", "epoch": 1},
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

    async def on_say(text, epoch):
        heard.append((text, epoch))

    control.on_say = on_say

    async def test(client):
        ws = await client.ws_connect("/ws", headers=AUTH)
        assert json.loads((await ws.receive()).data) == {"type": "hello", "epoch": 5}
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
