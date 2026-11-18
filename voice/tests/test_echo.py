import asyncio

from pipecat.frames.frames import (
    TranscriptionFrame,
    TTSSpeakFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.tests.utils import run_test

from bot import Echo


def transcript(text: str) -> TranscriptionFrame:
    return TranscriptionFrame(text, "user", "2026-11-18T00:00:00Z")


def run(frames, expected):
    down, _ = asyncio.run(
        run_test(Echo(), frames_to_send=frames, expected_down_frames=expected)
    )
    return down


def test_speaks_each_transcript():
    down = run(
        [transcript(" hello there "), transcript("how are you")],
        [TTSSpeakFrame, TTSSpeakFrame],
    )
    assert [f.text for f in down] == ["hello there", "how are you"]


def test_transcripts_are_not_passed_on():
    # TranscriptionFrame is a TextFrame; passing it on could make TTS speak twice.
    down = run([transcript("hi")], [TTSSpeakFrame])
    assert not any(isinstance(f, TranscriptionFrame) for f in down)


def test_blank_transcript_says_nothing():
    run([transcript("   ")], [])


def test_other_frames_pass_through():
    run(
        [UserStartedSpeakingFrame(), UserStoppedSpeakingFrame()],
        [UserStartedSpeakingFrame, UserStoppedSpeakingFrame],
    )
