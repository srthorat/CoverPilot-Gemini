"""Integrity Guardian has no tool that changes the application. If it still claims to have done so, a backstop
catches the spoken text and asks for an immediate correction, since the claim is already spoken and shown."""

import asyncio

from pipecat.frames.frames import LLMFullResponseEndFrame, LLMFullResponseStartFrame, LLMTextFrame
from pipecat.processors.frame_processor import FrameDirection

from coverpilot import processors
from coverpilot.processors import ActionMarkerFilter, claims_unapplied_change
from coverpilot.session import SessionState


def test_claims_unapplied_change_only_fires_for_the_guardian():
    assert claims_unapplied_change("guardian", "I have updated your city to Mumbai.")
    assert claims_unapplied_change("guardian", "I've set the nominee for you.")
    assert claims_unapplied_change("guardian", "We have filled in the income field.")
    # The co-browsing agent's own tools really do change the form, so the same wording is not a false claim there.
    assert not claims_unapplied_change("cobrowse", "I have updated your city to Mumbai.")
    # A plain review answer, or a correct refusal, must not trip the check.
    assert not claims_unapplied_change("guardian", "I cannot change that. Only you can, in the co-browsing step.")
    assert not claims_unapplied_change("guardian", "The free-look period is thirty days.")


def test_a_guardian_false_claim_triggers_one_correction(monkeypatch):
    async def noop(self, frame, direction):
        return None

    monkeypatch.setattr(processors.FrameProcessor, "process_frame", noop)

    async def main():
        session = SessionState()
        session.role = "guardian"
        corrections = []

        async def on_false_claim():
            corrections.append(1)

        f = ActionMarkerFilter(session, strict_language=False, on_false_claim=on_false_claim)

        async def record(frame, direction=FrameDirection.DOWNSTREAM):
            pass

        f.push_frame = record
        await f.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
        await f.process_frame(LLMTextFrame(text="I have updated your city to Mumbai."), FrameDirection.DOWNSTREAM)
        await f.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
        return corrections, session.retries_done

    corrections, retries_done = asyncio.run(main())
    assert corrections == [1] and retries_done == 1


def test_the_correction_itself_does_not_trigger_another_one(monkeypatch):
    """The backstop is capped by session.retries_done, which is reset only per customer turn (see
    VertexTurnTracker._record), not per assistant response, so the corrective reply cannot re-trigger itself."""

    async def noop(self, frame, direction):
        return None

    monkeypatch.setattr(processors.FrameProcessor, "process_frame", noop)

    async def main():
        session = SessionState()
        session.role = "guardian"
        corrections = []

        async def on_false_claim():
            corrections.append(1)

        f = ActionMarkerFilter(session, strict_language=False, on_false_claim=on_false_claim)

        async def record(frame, direction=FrameDirection.DOWNSTREAM):
            pass

        f.push_frame = record
        # First (wrong) reply.
        await f.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
        await f.process_frame(LLMTextFrame(text="I have changed your nominee."), FrameDirection.DOWNSTREAM)
        await f.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
        # A second assistant response in the same customer turn that ALSO matches the pattern (the worst case: the
        # model gets the correction wrong too). Still only one correction per customer turn.
        await f.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
        await f.process_frame(LLMTextFrame(text="I have updated it again."), FrameDirection.DOWNSTREAM)
        await f.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
        return corrections

    corrections = asyncio.run(main())
    assert corrections == [1]
