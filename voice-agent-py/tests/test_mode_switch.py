"""set_mode: the Guardian answers with Muse Spark Open only, the switch is refused without it, and no ack is spoken in the Guardian's turns."""

import asyncio
import os
from types import SimpleNamespace

import pytest
from pipecat.pipeline.llm_switcher import LLMSwitcher
from pipecat.pipeline.service_switcher import ManuallySwitchServiceFrame
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.openai.llm import OpenAILLMService

from coverpilot import processors
from coverpilot.modes import GUARDIAN_NEEDS_OPEN, plan_mode_switch
from coverpilot.processors import AckProcessor
from coverpilot.session import LANGS, SessionState, normalise_lang

SPARK, OPEN = "muse-spark-1.3", "meta-models/muse-spark-open-1026"


def make_llms(with_open: bool = True):
    spark = OpenAILLMService(api_key="test", base_url="https://example.invalid/v1", settings=OpenAILLMService.Settings(model=SPARK))
    open_ = OpenAILLMService(api_key="test", base_url="https://example.invalid/v1", settings=OpenAILLMService.Settings(model=OPEN)) if with_open else None
    switcher = LLMSwitcher(llms=[spark] + ([open_] if open_ else []))
    switcher.spark_service, switcher.open_service = spark, open_
    return switcher


def test_guardian_without_spark_open_is_refused_and_the_session_is_untouched():
    llm = make_llms(with_open=False)
    session = SessionState()
    session.llm_model = SPARK
    with pytest.raises(RuntimeError) as e:
        plan_mode_switch("guardian", spark_service=llm.spark_service, open_service=llm.open_service, spark_model=SPARK, guardian_model=OPEN)
    assert str(e.value) == GUARDIAN_NEEDS_OPEN and "GUARDIAN_OPEN_BASE_URL" in str(e.value)
    assert session.role == "cobrowse" and session.llm_model == SPARK  # bot.py changes the session only after the plan succeeds
    # The co-browse agent still works on the same session.
    assert plan_mode_switch("cobrowse", spark_service=llm.spark_service, open_service=None, spark_model=SPARK, guardian_model=OPEN) == (SPARK, llm.spark_service)


def test_guardian_switches_to_spark_open_and_cobrowse_switches_back():
    llm = make_llms()
    assert llm.active_llm is llm.spark_service

    async def main():
        for mode, model, service in (("guardian", OPEN, llm.open_service), ("cobrowse", SPARK, llm.spark_service), ("guardian", OPEN, llm.open_service)):
            planned_model, planned = plan_mode_switch(mode, spark_service=llm.spark_service, open_service=llm.open_service, spark_model=SPARK, guardian_model=OPEN)
            assert (planned_model, planned) == (model, service)
            # The frame bot.py queues is accepted by the real switcher and makes that service the active one.
            switched = await llm.strategy.handle_frame(ManuallySwitchServiceFrame(service=planned), FrameDirection.DOWNSTREAM)
            assert switched is service and llm.active_llm is service

    asyncio.run(main())


def test_the_switcher_only_accepts_its_own_services():
    llm = make_llms()
    stranger = OpenAILLMService(api_key="test", base_url="https://example.invalid/v1", settings=OpenAILLMService.Settings(model="other"))

    async def main():
        assert await llm.strategy.handle_frame(ManuallySwitchServiceFrame(service=stranger), FrameDirection.DOWNSTREAM) is None
        assert llm.active_llm is llm.spark_service

    asyncio.run(main())


def _run_ack(session: SessionState) -> int:
    """Push one context frame through the AckProcessor and count the ack calls it started (the call itself is replaced)."""
    started = []

    async def noop(self, frame, direction):
        return None

    async def fake_ack(self, text):
        started.append(text)

    original, original_ack = processors.FrameProcessor.process_frame, AckProcessor._ack
    processors.FrameProcessor.process_frame, AckProcessor._ack = noop, fake_ack
    try:
        async def main():
            ack = AckProcessor(session, SimpleNamespace(spark_model=SPARK, meta_base_url="", meta_api_key=""))

            async def record(frame, direction=FrameDirection.DOWNSTREAM):
                return None

            ack.push_frame = record
            await ack.process_frame(LLMContextFrame(LLMContext([])), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0)
            ack._cancel()

        asyncio.run(main())
    finally:
        processors.FrameProcessor.process_frame, AckProcessor._ack = original, original_ack
    return len(started)


def test_no_ack_in_the_guardians_turns_or_on_a_language_reask():
    session = SessionState()
    session.last_user_text = "what does clause four say"
    assert _run_ack(session) == 1  # the co-browse agent acknowledges
    session.role = "guardian"
    assert _run_ack(session) == 0  # the Guardian speaks with Muse Spark Open only
    session.role = "cobrowse"
    session.retry_turn = True
    assert _run_ack(session) == 0  # the same turn run again in the right language is not acknowledged twice
    session.retry_turn = False
    session.last_user_text = "   "
    assert _run_ack(session) == 0


def test_offer_language_falls_back_to_english():
    assert normalise_lang("hi") == "hi" and normalise_lang("mr", "en") == "mr"
    assert normalise_lang(None, "hi") == "hi"
    assert normalise_lang("fr") == "en" and normalise_lang(["hi"], "xx") == "en" and normalise_lang(None, None) == "en"
    assert set(LANGS) == {"en", "hi", "mr"}


def test_bot_turns_loguru_diagnose_off_before_importing_it(monkeypatch):
    import bot

    assert os.environ.get("LOGURU_DIAGNOSE") == "False"


def test_guardian_provider_spark_runs_the_guardian_on_spark_without_spark_open():
    # The same explicit switch the web review uses: no Modal endpoint, both agents on Muse Spark.
    spark = object()
    assert plan_mode_switch("guardian", spark_service=spark, open_service=None, spark_model=SPARK, guardian_model=OPEN, provider="spark") == (SPARK, spark)
    assert plan_mode_switch("cobrowse", spark_service=spark, open_service=None, spark_model=SPARK, guardian_model=OPEN, provider="spark") == (SPARK, spark)
    # With the default provider the same call is still refused.
    with pytest.raises(RuntimeError, match="Muse Spark Open"):
        plan_mode_switch("guardian", spark_service=spark, open_service=None, spark_model=SPARK, guardian_model=OPEN)


def test_vertex_mode_switch_keeps_the_one_live_service_and_records_the_live_model():
    # On Vertex both agents run on the same Gemini Live service; the caller applies the role to it (apply_role).
    live = object()
    for mode in ("guardian", "cobrowse", "guardian"):
        assert plan_mode_switch(mode, spark_service=live, open_service=None, spark_model="gemini-3.8-live", guardian_model="gemini-3.8-live", provider="vertex") == ("gemini-3.8-live", live)


def test_vertex_apply_role_sets_prompt_tools_and_voice_and_reconnects():
    from coverpilot.vertex import apply_role, guardian_tools

    calls = []

    class FakeLive:
        def __init__(self):
            self._settings = SimpleNamespace(system_instruction="", voice="Aoede", language="en-IN")
            self._system_instruction_from_init = ""
            self._tools_from_init = []

        async def _reconnect(self):
            calls.append("reconnect")

    live = FakeLive()
    tools = guardian_tools()
    asyncio.run(apply_role(live, role="guardian", system_instruction="GUARDIAN PROMPT", tools=tools, voice="Charon", language="hi-IN"))
    assert live._system_instruction_from_init == "GUARDIAN PROMPT" and live._settings.system_instruction == "GUARDIAN PROMPT"
    assert list(live._tools_from_init.standard_tools) == list(tools) and live._settings.voice == "Charon" and live._settings.language == "hi-IN"
    assert calls == ["reconnect"]


def test_vertex_language_monitor_shows_the_answer_and_asks_once_for_it_in_the_right_language():
    # strict_language=False: an English answer to a Hindi turn is spoken and shown, not dropped.
    from pipecat.frames.frames import LLMFullResponseEndFrame, LLMFullResponseStartFrame, LLMTextFrame

    from coverpilot.processors import ActionMarkerFilter

    session = SessionState()
    session.reply_lang = "hi"
    retried = []

    async def on_retry():
        retried.append(1)

    async def noop(self, frame, direction):
        return None

    original = processors.FrameProcessor.process_frame
    processors.FrameProcessor.process_frame = noop
    try:
        f = ActionMarkerFilter(session, on_language_retry=on_retry, strict_language=False, append_text_to_context=False)
        out = []

        async def record(frame, direction=FrameDirection.DOWNSTREAM):
            out.append(frame)

        f.push_frame = record

        async def main():
            await f.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await f.process_frame(LLMTextFrame(text="This is an English answer to a Hindi question."), FrameDirection.DOWNSTREAM)
            await f.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)

        asyncio.run(main())
    finally:
        processors.FrameProcessor.process_frame = original
    # The answer was already spoken, so it is shown as it is, and the model is asked once to say it again in Hindi.
    assert retried == [1] and session.retries_done == 1
    texts = [fr for fr in out if isinstance(fr, LLMTextFrame)]
    assert texts and texts[0].append_to_context is False  # the Live service owns the context
    assert session.main_started is True

class _FakeSharedContext:
    """Stands in for pipecat's real LLMContext: a plain list the Live service and the upstream aggregators hold
    the SAME reference to (push_context_frame() sends that reference, not a copy), mutated in place by
    set_messages(), exactly like the real one (`self._messages[:] = messages`)."""

    def __init__(self, messages):
        self._messages = list(messages)

    def get_messages(self):
        return list(self._messages)

    def set_messages(self, messages):
        self._messages[:] = messages


def test_a_real_role_switch_drops_resumption_and_starts_a_fresh_context():
    """The two agents must never see each other's live conversation: Gemini's own session resumption and
    pipecat's accumulated context would both otherwise carry the other role's full turn history straight across
    the switch (see apply_role's docstring)."""
    from coverpilot.session import SessionState
    from coverpilot.vertex import apply_role, cobrowse_tools, guardian_tools

    class FakeLive:
        def __init__(self, context):
            self._settings = SimpleNamespace(system_instruction="COBROWSE PROMPT", voice="Aoede", language="en-IN")
            self._system_instruction_from_init = "COBROWSE PROMPT"
            self._tools_from_init = []
            self._coverpilot_role = "cobrowse"
            self._session_resumption_handle = "resume-handle-from-the-cobrowse-conversation"
            self._context = context

        async def _reconnect(self):
            pass

    # The upstream aggregator's own reference to the SAME object (what push_context_frame() would resend).
    shared_context = _FakeSharedContext(["system prompt", "customer: my income is 12 lakh", "agent: filled it"])
    live = FakeLive(shared_context)
    session = SessionState()
    session.memory_text = "Customer previously said they prefer Hindi."
    asyncio.run(
        apply_role(live, role="guardian", system_instruction="GUARDIAN PROMPT", tools=guardian_tools(), voice="Charon", language="en-IN", session=session)
    )
    assert live._session_resumption_handle is None  # no server-side resume: the server can't restore the old history either
    assert live._context is shared_context  # mutated in place, not swapped for a new object the aggregator never sees
    messages = live._context.get_messages()
    assert messages[0] == {"role": "system", "content": "GUARDIAN PROMPT"}
    joined = " ".join(str(m) for m in messages)
    assert "12 lakh" not in joined and "filled it" not in joined  # nothing from the co-browsing conversation leaked in
    assert "Hindi" in joined  # the same customer's remembered facts are legitimate carry-over, not live conversation

    # The aggregator pushing its context frame again afterwards (e.g. a late-finishing tool result from the role just
    # left, see apply_role's docstring) must see the SAME wiped messages, not resurrect the old conversation.
    assert shared_context.get_messages() == live._context.get_messages()


def test_a_same_role_settings_update_keeps_the_conversation_and_resumption():
    """Switching voice or language without changing role (or the client's redundant re-send of the role already
    playing) must not wipe context: that is normal continuity, not a Guardian/co-browse boundary crossing."""
    from coverpilot.session import SessionState
    from coverpilot.vertex import apply_role, cobrowse_tools

    class FakeLive:
        def __init__(self):
            self._settings = SimpleNamespace(system_instruction="COBROWSE PROMPT", voice="Aoede", language="en-IN")
            self._system_instruction_from_init = "COBROWSE PROMPT"
            self._tools_from_init = []
            self._coverpilot_role = "cobrowse"
            self._session_resumption_handle = "keep-me"
            self._context = _FakeSharedContext(["unchanged"])

        async def _reconnect(self):
            pass

    live = FakeLive()
    session = SessionState()
    asyncio.run(
        apply_role(live, role="cobrowse", system_instruction="COBROWSE PROMPT (hi)", tools=cobrowse_tools(), voice="Aoede", language="hi-IN", session=session)
    )
    assert live._session_resumption_handle == "keep-me"
    assert live._context.get_messages() == ["unchanged"]

