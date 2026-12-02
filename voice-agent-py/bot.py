"""CoverPilot voice agent (Pipecat).

Pipeline, MODEL_PROVIDER=meta (the hackathon build):
  transport.input -> RTVI -> Meta Muse Voice Transcribe (STT)
    -> user aggregator (Silero VAD + Smart Turn v3 end-of-turn)
    -> ScreenStateInjector -> Muse Spark (OpenAI-compatible, streamed)
    -> ActionMarkerFilter -> WonderVerifier -> Google TTS -> transport.output
    -> assistant aggregator

Pipeline, MODEL_PROVIDER=vertex (Google Vertex AI):
  transport.input -> RTVI -> user aggregator (Silero VAD + Smart Turn v3)
    -> VertexTurnTracker -> Gemini Live (hears, speaks, transcribes, calls the typed actions as tools)
    -> ActionMarkerFilter (transcript, language monitor) -> WonderVerifier (judge on a second Gemini model)
    -> transport.output -> assistant aggregator

Run locally (serves the WebRTC offer endpoint and a prebuilt test UI on :7860):
  uv run bot.py -t webrtc
"""

from __future__ import annotations

import os

# Before loguru is imported anywhere: with "diagnose" on, a traceback from inside Pipecat prints the local
# variables of every frame, and those hold what the customer said. The scrubber in coverpilot/logsafe.py
# cannot reach that output, so it is switched off at the source (an explicit LOGURU_DIAGNOSE still wins).
os.environ.setdefault("LOGURU_DIAGNOSE", "False")

import asyncio
import json
import re
import uuid
from pathlib import Path

from loguru import logger
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    Frame,
    InterruptionWorkerFrame,
    LLMMessagesAppendFrame,
    LLMRunFrame,
    TTSSpeakFrame,
)
from pipecat.pipeline.llm_switcher import LLMSwitcher
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.service_switcher import ManuallySwitchServiceFrame
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.frame_processor import FrameDirection
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.turns.user_start.vad_user_turn_start_strategy import VADUserTurnStartStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies, default_user_turn_stop_strategies
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.processors.frameworks.rtvi.frames import RTVIServerMessageFrame
from pipecat.processors.frameworks.rtvi.observer import RTVIObserver, RTVIObserverParams
from pipecat.processors.frameworks.rtvi.processor import RTVIProcessor
from fastapi import Request
from pipecat.runner.types import RunnerArguments
from pipecat.runner.utils import create_transport
from pipecat.services.openai.llm import OpenAILLMService
from pipecat.transports.base_transport import BaseTransport, TransportParams

from coverpilot import cases
from coverpilot.capacity import BUSY_MESSAGE, CapMiddleware, SessionCap, max_sessions_from_env
from coverpilot.runtime_config import ensure_allowed_origins, health_report, install_log_level_override
from coverpilot.livekit_guard import ClientLimiter, RateLimited, SessionBusy, client_key, join_deadline_from_env, run_until_done_or_unjoined
from coverpilot.config import Settings
from coverpilot.diag import install_diag_signal, schedule_release, start_memory_trim
from coverpilot.google_tts import GoogleRestTTSService
from coverpilot.knowledge import Chunk, KnowledgeBase
from coverpilot.logsafe import debug_transcripts, install_log_patcher, safe_keys
from coverpilot.memory import MemoryStore, MemoryWriter, customer_ref, valid_customer_id
from coverpilot.textcall import meta_text_call
from coverpilot.meta_stt import MetaRealtimeSTTService
from coverpilot.mms_tts import MetaMmsTTSService
from coverpilot.modes import plan_mode_switch
from coverpilot.processors import (
    AckProcessor,
    ActionMarkerFilter,
    ScreenStateInjector,
    WonderVerifier,
    LiveTurnGuard,
)
from coverpilot.prompt import build_system_prompt
from coverpilot.session import (
    ACCENTS,
    AGENT_NAMES,
    LANGS,
    LANGUAGE_BIAS,
    PERSONAS,
    SessionState,
    late_greeting,
    normalise_lang,
    render_prior_turns,
    voice_for,
)
from coverpilot.vertex import (
    reset_live_response,
    vertex_text_call,
    prepare_live_credentials,
    VertexToolHandlers,
    VertexTurnTracker,
    apply_role,
    convey_note,
    gemini_language_for,
    gemini_voice_for,
    guardian_review_ready_note,
    language_note,
    retry_in_language_note,
    say_note,
    seed_messages,
    as_tools_schema,
    live_service_class,
    tools_for_role,
    typed_text_messages,
)

AUDIO_IN_RATE = 16000  # Silero + Smart Turn need 16 kHz
AUDIO_OUT_RATE = 24000

install_log_patcher()  # mask numbers and cut Pipecat's payload-printing debug lines (see coverpilot/logsafe.py)
KNOWLEDGE = KnowledgeBase(exclude_prefix=("guardian-",))  # the co-browsing agent's: every shared file and its own cobrowse-* files, loaded once per process
# Integrity Guardian's own knowledge base: the rules and terms needed to read a policy document, without
# the files about using the application (faq, process-and-payment).
KNOWLEDGE_GUARDIAN = KnowledgeBase(
    include={
        "policy-terms",
        "claims-and-grievance",
        "nomination-and-trust",
        "benefit-ladders-tax-underwriting",
        "disclosure-consequences",
        "choosing-cover-and-riders",
    },
    include_prefix=("guardian-",),  # plus the guardian-* files written only for the reviewer
)
# The lending vertical's own retrieval knowledge base, in a separate directory (knowledge-lending/), so a
# lending session's per-turn retrieval (ScreenStateInjector) and its search_knowledge tool never pull in
# insurance-only chunks (riders, nomination, Section 45) the way the single insurance KB above would.
_LENDING_KB_DIR = Path(__file__).resolve().parent / "knowledge-lending"
KNOWLEDGE_LENDING = KnowledgeBase(_LENDING_KB_DIR, exclude_prefix=("guardian-",))
KNOWLEDGE_GUARDIAN_LENDING = KnowledgeBase(
    _LENDING_KB_DIR,
    include={"loan-terms", "eligibility-kyc"},
    include_prefix=("guardian-",),
)


def kb_for_session(session: SessionState) -> tuple[KnowledgeBase, KnowledgeBase]:
    """The (cobrowse, guardian) knowledge bases for this session's industry."""
    if session.industry == "lending":
        return KNOWLEDGE_LENDING, KNOWLEDGE_GUARDIAN_LENDING
    return KNOWLEDGE, KNOWLEDGE_GUARDIAN


MEMORY = MemoryStore()

WELCOME = {
    "insurance": {
        "en": "Welcome! Your secure live session is connected. I can see your proposal form. Start with your full legal name, or ask me anything.",
        "hi": "नमस्ते! सुरक्षित लाइव सत्र जुड़ गया है। मैं आपका फॉर्म देख रहा हूँ। कृपया अपना पूरा नाम बताएं, या कोई भी प्रश्न पूछें।",
        "mr": "नमस्कार! सुरक्षित लाइव्ह सत्र सुरू झाले आहे. मी तुमचा अर्ज पाहत आहे. कृपया तुमचे पूर्ण नाव सांगा किंवा कोणताही प्रश्न विचारा.",
    },
    "lending": {
        "en": "Welcome! Your secure live session is connected. I can see your loan application form. Start with your full legal name, or ask me anything.",
        "hi": "नमस्ते! सुरक्षित लाइव सत्र जुड़ गया है। मैं आपका लोन आवेदन फॉर्म देख रहा हूँ। कृपया अपना पूरा नाम बताएं, या कोई भी प्रश्न पूछें।",
        "mr": "नमस्कार! सुरक्षित लाइव्ह सत्र सुरू झाले आहे. मी तुमचा कर्ज अर्ज पाहत आहे. कृपया तुमचे पूर्ण नाव सांगा किंवा कोणताही प्रश्न विचारा.",
    },
}


def welcome_text(industry: str, lang: str) -> str:
    table = WELCOME.get(industry, WELCOME["insurance"])
    return table.get(lang, table["en"])


def build_vertex_processors(settings: Settings, session: SessionState, *, sample_rate_out: int = AUDIO_OUT_RATE):
    """MODEL_PROVIDER=vertex: one Gemini Live service does the hearing, the speaking and the typed actions (as
    function calls). Returns the same tuple shape as the Meta path with stt, tts, injector and ack set to None."""
    from pipecat.services.google.gemini_live.llm import GeminiVADParams
    from pipecat.services.google.gemini_live.vertex.llm import GeminiLiveVertexLLMService

    LiveService = live_service_class()  # pipecat's service, plus appended messages that carry the screenshot

    role = session.role
    system = build_system_prompt(session.lang, session.accent, settings.vertex_model_live, role, tools=True, industry=session.industry)
    tools = tools_for_role(role)
    llm = LiveService(
        credentials_path=settings.google_credentials_path,
        project_id=settings.google_project,
        location=settings.vertex_live_location,
        tools=as_tools_schema(tools),
        settings=GeminiLiveVertexLLMService.Settings(
            model=settings.vertex_model_live,
            system_instruction=system,
            voice=gemini_voice_for(session.active_persona()),
            language=gemini_language_for(session.lang, session.accent),
            temperature=0.2,
            # A reply that never ends (seen in Hindi: audio streamed for 90 s with no turn_complete) blocks every later
            # question, because the pipeline keeps the bot 'speaking' until the turn completes. The cap ends it at the model.
            max_tokens=settings.vertex_live_max_tokens,
            # Server-side VAD is OFF. Reported live (16 Nov, and again as late as 25 Nov): with Gemini's own
            # VAD deciding interruptions from raw audio it receives, the bot's own voice from the speakers,
            # picked back up by the mic, got misread as the customer and cut replies off mid-word -- an
            # ECHO_GUARD_GRACE_S cross-check against local VAD (see vertex.py's git history) never once fired
            # in 72h of production logs, because outside its narrow grace window Gemini's signal was trusted
            # unconditionally, and within it the two VADs hear the same uncancelled echo and agree rather than
            # disagree on a speaker setup. Disabling server VAD and driving turns from local VAD instead (see
            # `aggregators` below) matches the Meta/Silero path, which has never shown this failure: local VAD
            # requires sustained, confident speech before it will ever call something an interruption.
            vad=GeminiVADParams(disabled=True),
        ),
        # The welcome line is sent by bot.py (auto_welcome) or by the web app; the model must not greet on its own.
        inference_on_context_initialization=False,
    )
    llm._coverpilot_role = role  # the role it was built for; apply_role skips a switch to the same role
    # The context carries the conversation for the aggregators and the presenter; the Live service keeps its own.
    context = LLMContext(seed_messages(session, system))  # system prompt, plus memory and the turns before a pause
    # Turn detection and barge-in are locally-driven turns (pipecat's own documented mode for Gemini Live,
    # GeminiVADParams(disabled=True) above): local Silero VAD + Smart Turn below are now the sole arbiter,
    # the same two-gate mechanism as the Meta/Silero path (bot.py's Meta pipeline leaves UserTurnStrategies
    # unset, which defaults to exactly this VAD + TurnAnalyzerUserTurnStopStrategy(LocalSmartTurnAnalyzerV3)
    # pair -- using a plain silence timeout here instead, as an earlier version of this code did to dodge
    # Smart Turn's ~0.3s one-time model load, meant mirroring only half of the mechanism that makes Meta's
    # line reliable). The aggregator turns VAD speech into real UserStartedSpeakingFrame/UserStoppedSpeaking-
    # Frame frames, which GeminiLiveVertexLLMService.process_frame automatically translates into
    # activity_start/activity_end realtime-input signals -- Gemini only "hears" audio, and can only raise an
    # interruption, inside the window local VAD opened. start is still VAD-only, not the library's own
    # default pair (VAD + TranscriptionUserTurnStartStrategy): this path has no local transcription stream
    # for that second signal to key off, since Gemini Live transcribes server-side, not through a local STT
    # service in this pipeline.
    aggregators = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            empty_user_turn=None,
            user_turn_strategies=UserTurnStrategies(
                start=[VADUserTurnStartStrategy()],
                stop=default_user_turn_stop_strategies(),
            ),
            vad_analyzer=SileroVADAnalyzer(params=VADParams(confidence=0.8, start_secs=0.4, stop_secs=0.2, min_volume=0.6)),
        ),
    )
    verifier = WonderVerifier(session, settings)
    session.llm_model = settings.vertex_model_live
    # Memory extraction and the underwriter case note run on the flash model, as the Meta path runs them on Spark.
    ask = vertex_text_call(settings)
    memory_writer = MemoryWriter(MEMORY, ask=ask)
    session.memory_writer = memory_writer

    async def on_turn_complete(spoken: str):
        async def on_saved(added, facts, summary):
            session.memory_text = MemoryStore.render(MEMORY.load(_memory_key(session.customer_id, session.industry))) if session.customer_id else ""
            await actions.push_frame(RTVIServerMessageFrame(data={"type": "memory_updated", "added": added, "facts": facts, "summary": summary}))

        memory_writer.schedule(_memory_key(session.customer_id, session.industry) if session.customer_id else None, session.last_user_text, spoken, on_saved)

    case_tasks: set[asyncio.Task] = set()

    async def open_case(reason: str, spoken: str):
        question, screen, kb_chunks, lang = session.last_user_text, dict(session.screen_state or {}), list(session.last_kb_chunks), session.lang
        summary, summary_error = await cases.summarize(question, spoken, ask=ask)
        case = cases.build_case(reason=reason, language=lang, question=question, reply=spoken, screen=screen, kb_chunks=kb_chunks, summary=summary, summary_error=summary_error)
        cases.store_case(case)
        await actions.push_frame(RTVIServerMessageFrame(data={"type": "case_created", "case": case}))

    async def on_escalate(reason: str, spoken: str):
        task = asyncio.create_task(open_case(reason, spoken))
        case_tasks.add(task)
        task.add_done_callback(case_tasks.discard)

    # Transcript, usage and language monitor. The tools are the intended way to act, but the Live model sometimes writes
    # the text protocol anyway; such an action goes through the same role and step gate as the tools, then the judge.
    _kb, _guardian_kb = kb_for_session(session)
    handlers = VertexToolHandlers(session, kbs={"cobrowse": _kb, "guardian": _guardian_kb}, on_action=verifier.verify, on_escalate=on_escalate)
    actions = ActionMarkerFilter(
        session, strict_language=False, append_text_to_context=False, gate=handlers.gate_text_action, on_action=verifier.verify, on_turn_complete=on_turn_complete, on_escalate=on_escalate
    )
    handlers.register(llm)
    tracker = VertexTurnTracker(session, script_ask=vertex_text_call(settings))
    llm.cp_handlers = handlers  # kept on the service so a role switch can re-register after a reconnect
    return None, llm, None, context, aggregators, tracker, None, actions, verifier


def build_processors(settings: Settings, session: SessionState, *, sample_rate_in: int = AUDIO_IN_RATE, sample_rate_out: int = AUDIO_OUT_RATE, tts_provider: str = "google"):
    """Create the services and processors shared by the runner bot and the offline harness.
    On MODEL_PROVIDER=vertex the tuple has stt, tts and ack set to None (see build_vertex_processors)."""
    if settings.is_vertex:
        return build_vertex_processors(settings, session, sample_rate_out=sample_rate_out)
    stt = MetaRealtimeSTTService(
        api_key=settings.meta_api_key,
        model=settings.transcribe_model,
        url=settings.meta_asr_url,
        language_bias=LANGUAGE_BIAS[session.lang],
        sample_rate=sample_rate_in,
    )
    llm = OpenAILLMService(
        api_key=settings.meta_api_key,
        base_url=settings.meta_base_url,
        settings=OpenAILLMService.Settings(
            model=settings.spark_model,
            temperature=0.2,
            extra={"reasoning_effort": settings.reasoning_effort},
        ),
    )
    # The Integrity Guardian answers with Muse Spark Open (open weights, on Modal) and nothing else; the co-browse
    # agent keeps Muse Spark. Only the active one is called. If Spark Open is not configured the switch is refused.
    llm_open = None
    if settings.guardian_base_url and settings.guardian_api_key:
        llm_open = OpenAILLMService(
            api_key=settings.guardian_api_key,
            base_url=settings.guardian_base_url,
            settings=OpenAILLMService.Settings(
                model=settings.guardian_model,
                temperature=0.2,
                extra={"reasoning_effort": settings.reasoning_effort},
            ),
        )
    llm_spark = llm
    llm = LLMSwitcher(llms=[llm_spark] + ([llm_open] if llm_open else []))
    llm.spark_service, llm.open_service = llm_spark, llm_open
    session.llm_model = settings.spark_model
    lang_code, voice = voice_for(session.active_persona(), session.lang, session.accent)
    if tts_provider == "meta-mms":  # experimental, chosen by the customer in the app; Google is the default
        tts = MetaMmsTTSService(language_code=lang_code, sample_rate=sample_rate_out)
    else:
        tts = GoogleRestTTSService(api_key=settings.google_tts_api_key, voice=voice, language_code=lang_code, sample_rate=sample_rate_out)

    context = LLMContext([{"role": "system", "content": build_system_prompt(session.lang, session.accent, settings.spark_model, industry=session.industry)}])
    aggregators = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            # Silero VAD on 16 kHz input; end-of-turn is decided by Pipecat's default
            # Smart Turn v3 strategy (UserTurnStrategies default), not by a fixed silence.
            # start_secs 0.4: an interruption needs ~400 ms of confident speech, so short
            # echo blips of the bot's own voice from the speakers do not barge in.
            vad_analyzer=SileroVADAnalyzer(params=VADParams(confidence=0.8, start_secs=0.4, stop_secs=0.2, min_volume=0.6)),
            # If Smart Turn keeps judging the turn incomplete, hand it over after this much silence.
            user_turn_stop_timeout=2.0,
            # A turn with no transcript (echo, cough, click) is dropped instead of asking Spark to
            # answer nothing, which produced "Sorry, I missed that" loops.
            empty_user_turn=None,
        ),
    )
    verifier = WonderVerifier(session, settings)
    memory_writer = MemoryWriter(MEMORY, ask=meta_text_call(api_key=settings.meta_api_key, base_url=settings.meta_base_url, model=settings.spark_model, reasoning_effort="low"))
    session.memory_writer = memory_writer

    async def on_turn_complete(spoken: str):
        async def on_saved(added, facts, summary):
            session.memory_text = MemoryStore.render(MEMORY.load(_memory_key(session.customer_id, session.industry))) if session.customer_id else ""
            await actions.push_frame(RTVIServerMessageFrame(data={"type": "memory_updated", "added": added, "facts": facts, "summary": summary}))

        memory_writer.schedule(_memory_key(session.customer_id, session.industry) if session.customer_id else None, session.last_user_text, spoken, on_saved)

    case_tasks: set[asyncio.Task] = set()

    async def open_case(reason: str, spoken: str):
        question, screen, kb_chunks, lang = session.last_user_text, dict(session.screen_state or {}), list(session.last_kb_chunks), session.lang
        summary, summary_error = await cases.summarize(question, spoken, ask=meta_text_call(api_key=settings.meta_api_key, base_url=settings.meta_base_url, model=settings.spark_model, reasoning_effort="minimal", timeout_s=20.0))
        case = cases.build_case(
            reason=reason, language=lang, question=question, reply=spoken, screen=screen,
            kb_chunks=kb_chunks, summary=summary, summary_error=summary_error,
        )
        cases.store_case(case)
        await actions.push_frame(RTVIServerMessageFrame(data={"type": "case_created", "case": case}))

    async def on_escalate(reason: str, spoken: str):
        task = asyncio.create_task(open_case(reason, spoken))
        case_tasks.add(task)
        task.add_done_callback(case_tasks.discard)

    actions = ActionMarkerFilter(session, on_action=verifier.verify, on_turn_complete=on_turn_complete, on_escalate=on_escalate)
    _kb, _guardian_kb = kb_for_session(session)
    injector = ScreenStateInjector(session, settings, kb=_kb, guardian_kb=_guardian_kb)
    ack = AckProcessor(session, settings, downstream=actions)
    return stt, llm, tts, context, aggregators, injector, ack, actions, verifier


def load_policy_document(session: SessionState, raw: str) -> dict:
    """Index an uploaded policy (JSON {name, pages: [{page, text}]}) for this session only."""
    try:
        doc = json.loads(raw)
        pages = [p for p in doc.get("pages", []) if isinstance(p, dict) and isinstance(p.get("text"), str)][:150]
        name = str(doc.get("name") or "policy.pdf")[:80]
    except Exception:
        return {"ok": False, "error": "could not read the document"}
    chunks: list[Chunk] = []
    for p in pages:
        page = int(p.get("page") or 0)
        text = re.sub(r"[ \t]+", " ", p["text"]).strip()
        # About 900 characters per passage, cut at sentence ends, so a retrieved passage stays short.
        buf = ""
        for sentence in re.split(r"(?<=[.;:])\s+", text):
            if buf and len(buf) + len(sentence) > 900:
                chunks.append(Chunk(source=f"Your policy ({name})", heading=f"page {page}", text=buf.strip()))
                buf = ""
            buf += sentence + " "
        if buf.strip():
            chunks.append(Chunk(source=f"Your policy ({name})", heading=f"page {page}", text=buf.strip()))
    if not chunks:
        return {"ok": False, "error": "the document had no readable text"}
    session.policy_doc = KnowledgeBase.from_chunks(chunks)
    session.policy_name = name
    logger.info(f"[policy] loaded a document: {len(pages)} pages, {len(chunks)} passages (kept in memory only)")
    return {"ok": True, "name": name, "pages": len(pages), "passages": len(chunks)}


def _memory_key(customer_id: str, industry: str) -> str:
    """Scope stored memory by industry as well as customer id: Lendara and NexaSure are independent
    demo products sharing one browser-persisted customer id, and must never recall each other's
    "returning customer" facts (e.g. a language preference set in one industry leaking into the other)."""
    return f"{industry}:{customer_id}"


def load_customer_memory(session: SessionState, customer_id: str | None) -> dict:
    """Load a returning customer's memory. The id is the only proof of ownership, so it must be an
    unguessable secret (a UUID or 32 or more hex characters); anything else loads nothing and is refused."""
    if customer_id and not valid_customer_id(customer_id):
        logger.warning(f"[memory] refused a customer id that is not a 128-bit secret (ref {customer_ref(customer_id)})")
        session.customer_id = None
        session.memory_text = ""
        return {"facts": [], "summary": "", "rejected": True}
    session.customer_id = customer_id or None
    memory = MEMORY.load(_memory_key(customer_id, session.industry)) if customer_id else {"facts": [], "summary": ""}
    session.memory_text = MemoryStore.render(memory)
    return memory


async def run_bot(transport: BaseTransport, runner_args: RunnerArguments | None = None, *, lang: str = "en", persona: str = "veena", accent: str = "in", customer_id: str | None = None, auto_welcome: bool = True, tts_provider: str = "google", prior_turns=None, industry: str = "insurance"):
    settings = Settings.load()
    if os.getenv("DEBUG_LOOP_WATCHDOG") == "1":
        from coverpilot.loopwatch import start_loop_watchdog

        start_loop_watchdog()
    session = SessionState(lang=lang, persona=persona, accent=accent, industry=industry)
    session.prior_turns_text = render_prior_turns(prior_turns)
    memory = load_customer_memory(session, customer_id)
    if settings.is_vertex:
        await prepare_live_credentials(settings)  # token refresh in a thread, not on the loop (see coverpilot.vertex)
    stt, llm, tts, context, aggregators, injector, ack, actions, verifier = build_processors(settings, session, tts_provider=tts_provider)
    rtvi = RTVIProcessor()
    vertex = settings.is_vertex

    # None entries (stt, tts and ack on Vertex) are simply left out of the pipeline.
    # Ends a Live reply whose audio stopped without turn_complete, and cuts one that runs past the time limit.
    guard = LiveTurnGuard(on_release=lambda: reset_live_response(llm)) if vertex else None
    stages = [transport.input(), rtvi, stt, aggregators.user(), injector, ack, llm, guard, actions, verifier, tts, transport.output(), aggregators.assistant()]
    pipeline = Pipeline([p for p in stages if p is not None])
    task = PipelineTask(
        pipeline,
        params=PipelineParams(
            allow_interruptions=True,
            enable_metrics=True,
            enable_usage_metrics=True,
            audio_in_sample_rate=AUDIO_IN_RATE,
            audio_out_sample_rate=AUDIO_OUT_RATE,
        ),
        # A quiet minute during a demo must not end the session or stop the runner.
        idle_timeout_secs=1800,
        cancel_runner_on_idle_timeout=False,
        # Raw LLM text is not sent: ActionMarkerFilter sends the cleaned text (no <<ACTION>> tail)
        # as agent_start/agent_text/agent_done server messages instead.
        observers=[RTVIObserver(rtvi, params=RTVIObserverParams(bot_llm_enabled=False))],
    )

    async def ask_again_in_language():
        # The first draft was in the wrong language: run the same customer turn once more (see ScreenStateInjector).
        await task.queue_frames([LLMMessagesAppendFrame(messages=[], run_llm=True)])

    async def say_again_in_language():
        # Vertex: the answer was already spoken in the wrong language; ask the Live model to answer again, in
        # the right one. retry_in_language_note, not say_note: say_note's "word for word" mandate had the model
        # literally recite the correction instruction to the customer instead of answering again (AC-02, 16 Nov).
        await send_to_model(retry_in_language_note(session.reply_lang or session.lang))

    actions._on_language_retry = say_again_in_language if vertex else ask_again_in_language

    async def correct_guardian_claim() -> None:
        # Integrity Guardian just claimed to have changed the application; it has no tool that can. The claim was
        # already spoken and shown, so it cannot be unsaid: say, right now and plainly, that nothing changed.
        note = (
            "You just told the customer you changed, set, filled, updated or entered something. That was wrong: "
            "you have no tool to do that and nothing changed. Say plainly, right now, that you did not change "
            "anything, you only review the application, and offer to take them to the step so they can change it "
            "themselves."
        )
        if vertex:
            await send_to_model(say_note(note))
        else:
            await speak(note)

    actions._on_false_claim = correct_guardian_claim

    async def send_to_model(frame) -> None:
        """Hand an appended user message (typed text, an application note) to the model. Meta: through the pipeline.
        Vertex: injected at the turn tracker, just before the Live service, because the user aggregator swallows
        LLMMessagesAppendFrame and the Live service would never see it after the first turn (measured 12 Nov 2026)."""
        if vertex:
            # A message that arrives while the Live session is (re)connecting would be folded into the connect-time
            # seed, which is sent without inference, and never answered (AC-05 and AC-07 failed exactly so). Wait for
            # the session to be ready, then append: the service sends it and the turn is completed through the
            # assistant aggregator's context push.
            for _ in range(100):
                if getattr(llm, "_session", None) is not None and getattr(llm, "_ready_for_realtime_input", True):
                    break
                await asyncio.sleep(0.1)
            else:
                logger.warning("[vertex] Live session not ready after 10 s; appending anyway")
            await injector.queue_frame(frame, FrameDirection.DOWNSTREAM)
        else:
            await task.queue_frames([frame])

    async def speak(text: str, *, greeting: bool = False, natural: bool = False) -> None:
        """Say something the application decided (welcome line, a correction, the web app's 'speak'). Meta: the TTS
        service reads it. Vertex: there is no TTS service, so the Live model is asked to say it.

        greeting and natural both use convey_note, not say_note: live 16 Nov 2026, the plain connect-time welcome
        (no prior context, nothing unusual about the turn) still cut off mid-word under say_note's verbatim
        mandate. convey_note asks for the same information as an open request instead, the way every other reply
        in this conversation already works, rather than fighting the model's own turn-taking with "recite this
        exactly"."""
        if vertex:
            await send_to_model((convey_note if greeting or natural else say_note)(text[:1200]))
        else:
            await task.queue_frames([TTSSpeakFrame(text=text[:1200])])

    if vertex:
        verifier.speak = speak

    async def switch_role(mode: str) -> None:
        """Vertex: the one Live service plays the other agent (prompt, tools, voice). A real switch between Guardian
        and co-browsing reconnects with no shared history (see apply_role); same-role settings updates keep it."""
        await apply_role(
            llm,
            role=mode,
            system_instruction=build_system_prompt(session.lang, session.accent, settings.vertex_model_live, mode, tools=True, industry=session.industry),
            tools=tools_for_role(mode),
            voice=gemini_voice_for(session.active_persona()),
            language=gemini_language_for(session.lang, session.accent),
            session=session,
        )

    @rtvi.event_handler("on_client_ready")
    async def on_client_ready(rtvi_proc):
        _kb, _guardian_kb = kb_for_session(session)
        if vertex:
            about = {
                "provider": "vertex",
                "sttModel": settings.vertex_model_live,  # the Live model transcribes both sides itself
                "llmModel": settings.vertex_model_live,
                "guardianModel": settings.vertex_model_live,
                "judgeModel": settings.vertex_model_judge,
                "reasoningEffort": None,
                "ttsVoice": gemini_voice_for(session.active_persona()),
                "turnDetection": "gemini-live-server",
                "vad": "gemini-live-server",
                "knowledgeChunks": len(_kb.chunks),
                "guardianKnowledgeChunks": len(_guardian_kb.chunks),
                "memoryFacts": len(memory.get("facts", [])),
            }
        else:
            about = {
                "provider": "meta",
                "sttModel": settings.transcribe_model,
                "llmModel": settings.spark_model,
                "guardianModel": settings.spark_model if settings.guardian_provider == "spark" else (settings.guardian_model if llm.open_service else None),
                "reasoningEffort": settings.reasoning_effort,
                "ttsVoice": tts.voice,
                "turnDetection": "pipecat-smart-turn-v3",
                "vad": "silero",
                "knowledgeChunks": len(_kb.chunks),
                "guardianKnowledgeChunks": len(_guardian_kb.chunks),
                "memoryFacts": len(memory.get("facts", [])),
            }
        await rtvi_proc.set_bot_ready(about=about)
        if vertex:
            # Seed the Live session now with the (system-only) context: the service then accepts realtime input and
            # appended turns at once. Without this the first typed question is folded into the connect-time seed.
            await task.queue_frames([LLMRunFrame()])
        if memory.get("facts") or memory.get("summary"):
            await rtvi_proc.send_server_message({"type": "memory", **memory})
        await rtvi_proc.send_server_message({"type": "agent_role", "role": session.role, "name": AGENT_NAMES[session.role]})
        if auto_welcome:  # the web app may sequence its own greeting first and then ask via "speak"
            await speak(welcome_text(session.industry, session.lang), greeting=True)

    @rtvi.event_handler("on_client_message")
    async def on_client_message(rtvi_proc, msg):
        kind = msg.type
        data = msg.data if isinstance(msg.data, dict) else {}
        if kind not in ("screen_state", "screenshot_chunk"):
            logger.debug(f"[client] {kind}: {safe_keys(data)}")
        try:
            if kind == "screen_state":
                state = data.get("state")
                if isinstance(state, dict) and len(json.dumps(state)) <= 20000:
                    session.screen_state = state
            elif kind == "screenshot":
                url = data.get("dataUrl")
                if isinstance(url, str) and url.startswith("data:image/") and len(url) < 2_000_000:
                    session.set_screenshot(url)
            elif kind == "screenshot_chunk":
                # The WebRTC data channel caps a message at 64 KB, so the browser sends the JPEG
                # data URL in pieces: {id, index, total, data}.
                sid, idx, total, part = str(data.get("id") or ""), int(data.get("index", -1)), int(data.get("total", 0)), data.get("data")
                if sid and 0 <= idx < total <= 400 and isinstance(part, str) and len(part) <= 65536:
                    entry = session.screenshot_chunks.setdefault(sid, {"total": total, "parts": {}})
                    entry["parts"][idx] = part
                    if len(entry["parts"]) == total:
                        url = "".join(entry["parts"][i] for i in range(total))
                        session.screenshot_chunks.clear()
                        if url.startswith("data:image/") and len(url) < 2_000_000:
                            session.set_screenshot(url)
                    elif len(session.screenshot_chunks) > 3:
                        session.screenshot_chunks.pop(next(iter(session.screenshot_chunks)))
            elif kind == "policy_doc_chunk":
                # The customer's uploaded policy arrives as text already extracted in the browser, with
                # identity-number patterns masked there, in 64 KB pieces: {id, index, total, data}.
                sid, idx, total, part = str(data.get("id") or ""), int(data.get("index", -1)), int(data.get("total", 0)), data.get("data")
                if sid and 0 <= idx < total <= 40 and isinstance(part, str) and len(part) <= 65536:
                    entry = session.policy_chunks.setdefault(sid, {"total": total, "parts": {}})
                    entry["parts"][idx] = part
                    if len(entry["parts"]) == total:
                        raw = "".join(entry["parts"][i] for i in range(total))
                        session.policy_chunks.clear()
                        info = load_policy_document(session, raw)
                        await rtvi_proc.send_server_message({"type": "policy_doc_ready", **info})
                    elif len(session.policy_chunks) > 2:
                        session.policy_chunks.pop(next(iter(session.policy_chunks)))
            elif kind == "policy_doc_clear":
                session.policy_doc, session.policy_name = None, ""
            elif kind == "guardian_review_ready":
                # The client's own async /api/guardian call just finished (see loadGuardianDoc/runGuardian in
                # InsuranceApp.tsx); only relevant while this session is actually playing Guardian.
                if vertex and session.role == "guardian":
                    n_issues = int(data.get("issues") or 0)
                    n_sections = int(data.get("sections") or 0)
                    await send_to_model(guardian_review_ready_note(n_issues, n_sections))
            elif kind == "interrupt":
                await task.queue_frames([InterruptionWorkerFrame()])
            elif kind == "text":
                text = str(data.get("text") or "").strip()
                if text:
                    session.turn_source = "text"
                    # Both providers: an appended user message that runs the model. On Vertex a raw text frame would be
                    # realtime input waiting for a turn signal that never comes; the tracker records the turn from this frame.
                    if vertex:
                        # The co-browsing agent gets the fresh screenshot with the question (an inline image in the Live
                        # turn); the reviewer gets the matching policy pages as a note. See typed_text_messages.
                        messages = typed_text_messages(session, text)
                        logger.info(f"[vertex] typed question as {len(messages)} message(s); screenshot={'yes' if len(messages) > 1 and isinstance(messages[0].get('content'), list) else 'no'}")
                        await send_to_model(LLMMessagesAppendFrame(messages=messages, run_llm=True))
                    else:
                        await send_to_model(LLMMessagesAppendFrame(messages=[{"role": "user", "content": text}], run_llm=True))
            elif kind == "speak":
                text = str(data.get("text") or "").strip()
                if text and data.get("greeting") and vertex and not late_greeting(data, session):
                    # A spoken question can be in flight when the welcome arrives (its transcript lands a few tens of
                    # milliseconds later); a short wait lets that show before deciding whether the welcome is late.
                    await asyncio.sleep(0.75)
                responding = vertex and bool(getattr(llm, "_bot_is_responding", False))
                if text and (late_greeting(data, session) or (data.get("greeting") and ((guard is not None and guard.speaking) or responding))):
                    # Late by the turn list, or the bot is already answering a spoken question whose transcript has
                    # not arrived yet: a welcome on top of an answer is never wanted.
                    logger.info("[speak] greeting dropped: the customer already asked something in this session")
                elif text:
                    # natural: a scripted announcement (e.g. a role-switch introduction) phrased in the model's own
                    # words, same as a greeting, but never dropped for "the customer already asked something" (that
                    # is expected the moment a role switch happens mid-session) and never given the tight runaway
                    # limit (it can land batched with an already-pending customer question; see speak()).
                    await speak(text, greeting=bool(data.get("greeting")), natural=bool(data.get("natural")))
            elif kind == "set_voice":
                if data.get("persona") in PERSONAS:
                    session.persona = data["persona"]
                if data.get("accent") in ACCENTS:
                    session.accent = data["accent"]
                if vertex:
                    # The voice is part of the Live connection; it changes at the next role switch or language change.
                    llm._settings.voice = gemini_voice_for(session.active_persona())
                    logger.info("[voice] vertex: persona voice stored; applies at the next reconnect")
                else:
                    tts.set_voice(*voice_for(session.active_persona(), session.lang, session.accent))
            elif kind == "set_mode":
                # Two different agents share the session: switch the role (prompt, knowledge base, voice).
                mode = data.get("mode")
                if mode in AGENT_NAMES:
                    # Refused (RuntimeError, reported to the client below) before anything about the session changes.
                    if vertex:
                        model, service = plan_mode_switch(mode, spark_service=llm, open_service=None, spark_model=settings.vertex_model_live, guardian_model=settings.vertex_model_live, provider="vertex")
                    else:
                        model, service = plan_mode_switch(mode, spark_service=llm.spark_service, open_service=llm.open_service, spark_model=settings.spark_model, guardian_model=settings.guardian_model, provider=settings.guardian_provider)
                    session.role = mode
                    session.llm_model = model
                    session.last_kb_chunks = []
                    new_system = build_system_prompt(session.lang, session.accent, session.llm_model or settings.spark_model, session.role, industry=session.industry)
                    if context.messages and context.messages[0].get("role") == "system":
                        context.messages[0]["content"] = new_system
                    else:
                        context.messages.insert(0, {"role": "system", "content": new_system})
                    if vertex:
                        await switch_role(mode)
                    else:
                        await task.queue_frames([ManuallySwitchServiceFrame(service=service)])
                        tts.set_voice(*voice_for(session.active_persona(), session.lang, session.accent))
                    await rtvi_proc.send_server_message({"type": "agent_role", "role": mode, "name": AGENT_NAMES[mode]})
            elif kind == "set_customer":
                mem = load_customer_memory(session, str(data.get("customerId") or "").strip()[:64] or None)
                payload = {"type": "memory", **mem}
                if mem.get("rejected"):
                    payload["error"] = "Memory needs a long random customer id (a UUID); this one was not accepted, so nothing was loaded."
                await rtvi_proc.send_server_message(payload)
            elif kind == "forget_me":
                # Only the session's own validated id can be forgotten; in-flight extraction is cancelled first.
                if session.customer_id:
                    key = _memory_key(session.customer_id, session.industry)
                    if session.memory_writer is not None:
                        session.memory_writer.forget(key)
                    else:
                        MEMORY.forget(key)
                    session.memory_text = ""
                await rtvi_proc.send_server_message({"type": "memory", "facts": [], "summary": ""})
            elif kind == "set_language":
                if data.get("lang") in LANGS:
                    session.lang = data["lang"]
                    if not vertex:
                        tts.set_voice(*voice_for(session.active_persona(), session.lang, session.accent))
                        await stt.set_language_bias(LANGUAGE_BIAS[session.lang])
                    # Refresh the system prompt immediately so Spark replies in the new language
                    # on this very turn rather than the next one.
                    new_system = build_system_prompt(session.lang, session.accent, session.llm_model or settings.spark_model, session.role, industry=session.industry)
                    if context.messages and context.messages[0].get("role") == "system":
                        context.messages[0]["content"] = new_system
                    else:
                        context.messages.insert(0, {"role": "system", "content": new_system})
                    if vertex:
                        # The Live connection's language and prompt are set at connect time: store them for the next
                        # reconnect and tell the model now, so this very turn is answered in the new language.
                        llm._settings.language = gemini_language_for(session.lang, session.accent)
                        llm._settings.system_instruction = new_system
                        llm._system_instruction_from_init = new_system
                        await send_to_model(language_note(session.lang))
            await rtvi_proc.send_server_response(msg, {"ok": True})
        except Exception as e:  # keep the session alive on bad client messages
            if debug_transcripts():
                logger.exception("client message failed")
            else:  # a full traceback prints local variables, which can hold what the customer said
                logger.error(f"client message failed: {type(e).__name__}")
            await rtvi_proc.send_error_response(msg, str(e))

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _client):
        logger.info("Client disconnected")
        await task.cancel()

    runner = PipelineRunner(handle_sigint=runner_args.handle_sigint if runner_args else False)
    await runner.run(task)


SESSION_CAP = SessionCap(max_sessions_from_env())  # new offers past MAX_SESSIONS get a 503 (coverpilot/capacity.py)


async def bot(runner_args: RunnerArguments):
    """Entry point for Pipecat's development runner (`uv run bot.py -t webrtc`)."""
    SESSION_CAP.started()
    install_diag_signal()  # kill -USR2 <pid> dumps pending tasks and thread stacks to the log (no data), see coverpilot/diag.py
    try:
        await _bot(runner_args)
    finally:
        SESSION_CAP.finished()
        schedule_release()  # collect the finished session's cyclic garbage and trim, so memory does not climb with sessions served


async def _bot(runner_args: RunnerArguments):
    from pipecat.audio.filters.rnnoise_filter import RNNoiseFilter

    transport_params = {
        "webrtc": lambda: TransportParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            audio_in_sample_rate=AUDIO_IN_RATE,
            audio_out_sample_rate=AUDIO_OUT_RATE,
            # Free, local, no API key (Mozilla/Xiph RNNoise via pyrnnoise) -- background noise
            # suppression on the customer's mic input before it reaches VAD/Gemini. Does not
            # address the separate bot-voice-echo false-interruption issue (see pipecat#1771);
            # it only reduces false VAD triggers from steady background noise.
            audio_in_filter=RNNoiseFilter(),
        ),
    }
    transport = await create_transport(runner_args, transport_params)
    body = getattr(runner_args, "body", None) or {}
    logger.info(f"[session] body {safe_keys({k: v for k, v in body.items() if k != 'customerId'})} customer ref: {customer_ref(body.get('customerId')) if body.get('customerId') else None}")
    await run_bot(
        transport,
        runner_args,
        lang=normalise_lang(body.get("lang"), os.getenv("COVERPILOT_LANG")),
        persona=body.get("persona", "veena"),
        accent=body.get("accent", "in"),
        customer_id=body.get("customerId"),
        auto_welcome=body.get("autoWelcome", True) is not False,
        prior_turns=body.get("priorTurns"),
        # Google only unless the experimental MMS engine is switched on in the server environment (ENABLE_MMS_TTS=1).
        tts_provider="meta-mms" if body.get("ttsProvider") == "meta-mms" and os.getenv("ENABLE_MMS_TTS") == "1" else "google",
        industry="lending" if body.get("industry") == "lending" else "insurance",
    )


# LiveKit Cloud transport (Stage 1 migration, docs/plans/2026-12-01-livekit-transport-migration.md).
# Runs alongside the existing SmallWebRTC /api/offer path during the transition -- not a replacement
# yet. Each session gets its own LiveKit room; the bot joins it as a participant from this same
# process (self-managed per-room task, not LiveKit's hosted Agents dispatcher), same pattern already
# proven in production by the livekit-realtime-voice-agent reference repo.
#
# The route is anonymous and each call starts a paid model session, so (audit SEC-1, REL-1, REL-2):
#   - a per-client rate and concurrency limit (coverpilot/livekit_guard.py ClientLimiter),
#   - a join deadline: a bot whose browser never joins is cancelled, freeing its slot, instead of holding it for
#     the 30 minute pipeline idle timeout,
#   - the bot's own LiveKit disconnect and any crash inside run_bot end the session cleanly instead of leaving a
#     silent dead session.
_livekit_room_tasks: dict[str, asyncio.Task] = {}
_LIVEKIT_LIMITER = ClientLimiter.from_env()


def _body_str(body: dict, key: str, default: str | None = None) -> str | None:
    value = body.get(key)
    return value if isinstance(value, str) and 0 < len(value) <= 128 else default


async def _run_livekit_session(transport: BaseTransport, room_name: str, client: str, **run_bot_kwargs) -> None:
    """Runs one LiveKit-backed session to completion, with the same SessionCap bookkeeping the
    SmallWebRTC path's `bot()` wrapper does, plus cleanup of the room's task-tracking entry."""
    SESSION_CAP.started()
    install_diag_signal()
    joined = asyncio.Event()
    bot_dropped = False
    work = asyncio.ensure_future(run_bot(transport, None, **run_bot_kwargs))

    @transport.event_handler("on_participant_connected")
    async def _on_participant_connected(_transport, _participant_id):
        joined.set()

    @transport.event_handler("on_disconnected")
    async def _on_bot_disconnected(_transport):
        # The bot's own connection to the room ended. Nothing more can be said or heard, so end the session
        # instead of leaving the pipeline running against a dead transport.
        nonlocal bot_dropped
        if not work.done():
            bot_dropped = True
            work.cancel()

    try:
        outcome = await run_until_done_or_unjoined(work, joined, join_deadline_from_env())
        if outcome == "no_join":
            logger.warning(f"[livekit] no participant joined {room_name} within {join_deadline_from_env():.0f}s; session cancelled")
    except asyncio.CancelledError:
        if not bot_dropped:
            raise
        logger.warning(f"[livekit] the bot's connection to {room_name} dropped; session ended")
    except Exception:
        logger.exception(f"[livekit] session {room_name} crashed")
    finally:
        SESSION_CAP.finished()
        schedule_release()
        _LIVEKIT_LIMITER.release(client, room_name)
        _livekit_room_tasks.pop(room_name, None)


async def _create_livekit_session(body: dict, client: str = "unknown") -> dict:
    """Mints a fresh LiveKit room + agent/user tokens for one session, starts the bot joining that
    room as a background task, and returns what the browser needs to join it with LiveKit's client SDK.

    Raises RateLimited when this client is over its limit and SessionBusy when the agent is at MAX_SESSIONS
    (CapMiddleware only covers POST /api/offer, so this path checks SessionCap itself). Any other exception is a
    real fault and must not be reported as 'busy'.
    """
    from pipecat.audio.filters.rnnoise_filter import RNNoiseFilter
    from pipecat.runner.livekit import generate_session_tokens, livekit_credentials
    from pipecat.transports.livekit.transport import LiveKitParams, LiveKitTransport

    room_name = f"coverpilot-{uuid.uuid4().hex[:12]}"
    _LIVEKIT_LIMITER.admit(client, room_name)  # raises RateLimited
    if not SESSION_CAP.try_admit():
        _LIVEKIT_LIMITER.release(client, room_name)
        raise SessionBusy(BUSY_MESSAGE)
    try:
        url, api_key, api_secret = livekit_credentials()
        # A random id for the tokens: the customer id must not become part of the participant identity (audit SEC-13).
        agent_token, user_token = generate_session_tokens(room_name, uuid.uuid4().hex, api_key, api_secret)

        transport = LiveKitTransport(
            url=url,
            token=agent_token,
            room_name=room_name,
            params=LiveKitParams(
                audio_in_enabled=True,
                audio_out_enabled=True,
                audio_in_sample_rate=AUDIO_IN_RATE,
                audio_out_sample_rate=AUDIO_OUT_RATE,
                audio_in_filter=RNNoiseFilter(),
            ),
        )
        prior_turns = body.get("priorTurns")
        run_kwargs = dict(
            lang=normalise_lang(_body_str(body, "lang"), os.getenv("COVERPILOT_LANG")),
            persona=_body_str(body, "persona", "veena"),
            accent=_body_str(body, "accent", "in"),
            customer_id=_body_str(body, "customerId"),
            auto_welcome=body.get("autoWelcome", True) is not False,
            prior_turns=prior_turns if isinstance(prior_turns, list) else None,
            tts_provider="meta-mms" if body.get("ttsProvider") == "meta-mms" and os.getenv("ENABLE_MMS_TTS") == "1" else "google",
            industry="lending" if body.get("industry") == "lending" else "insurance",
        )
        logger.info(f"[livekit session] room={room_name} body={safe_keys({k: v for k, v in body.items() if k != 'customerId'})}")
        task = asyncio.create_task(_run_livekit_session(transport, room_name, client, **run_kwargs))
        _livekit_room_tasks[room_name] = task
    except Exception:
        SESSION_CAP.release_pending()
        _LIVEKIT_LIMITER.release(client, room_name)
        raise
    return {"url": url, "token": user_token, "room_name": room_name}


ICE_SERVERS_TTL_SECONDS = 86400  # Cloudflare credential lifetime we request each mint
ICE_SERVERS_REFRESH_SECONDS = 6 * 3600  # re-mint well inside the TTL so a slow refresh cycle never lets one expire

# The one SmallWebRTCRequestHandler pipecat's runner builds at start-up (captured by
# _patch_webrtc_request_handler), so _start_ice_servers_refresh can push freshly minted
# ICE servers into it later. Pipecat does not expose that instance any other way.
_webrtc_handler_box: list = [None]


def _mint_ice_servers() -> list[dict]:
    """Fresh ICE servers: public STUN plus Cloudflare Realtime TURN (minted now) or static
    TURN_* env values. Call again before ICE_SERVERS_TTL_SECONDS is up -- a minted Cloudflare
    credential that is never refreshed expires silently, and every TURN channel-bind after that
    fails with STUN 401, which was live production behaviour (confirmed 30 Nov 2026): the bot's
    media path kept dying mid-session, and each reconnect replayed the welcome greeting."""
    servers: list[dict] = [{"urls": "stun:stun.l.google.com:19302"}]
    key_id, token = os.getenv("CLOUDFLARE_TURN_KEY_ID"), os.getenv("CLOUDFLARE_TURN_API_TOKEN")
    if key_id and token:
        try:
            import urllib.request

            req = urllib.request.Request(
                f"https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers",
                data=json.dumps({"ttl": ICE_SERVERS_TTL_SECONDS}).encode(),
                headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "coverpilot-agent/1.0"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=8) as res:
                minted = json.load(res).get("iceServers") or []
            if minted:
                return servers + minted
        except Exception as e:
            logger.warning(f"[ice] Cloudflare TURN credentials failed ({type(e).__name__} {getattr(e, 'code', '')}); using STUN and any static TURN values")
    urls = [u.strip() for u in (os.getenv("TURN_URLS") or "").split(",") if u.strip()]
    if urls:
        entry: dict = {"urls": urls[0] if len(urls) == 1 else urls}
        if os.getenv("TURN_USERNAME"):
            entry["username"] = os.getenv("TURN_USERNAME")
        if os.getenv("TURN_CREDENTIAL"):
            entry["credential"] = os.getenv("TURN_CREDENTIAL")
        servers.append(entry)
    return servers


def _default_ice_servers() -> str:
    """ICE servers for the bot's own peer connection at process start-up, from the shared env
    (TURN_URLS / TURN_USERNAME / TURN_CREDENTIAL, same values /api/ice-servers gives the
    browser). Without them the bot only offers host candidates. _start_ice_servers_refresh keeps
    a minted Cloudflare credential current for the rest of the process's life."""
    return json.dumps(_mint_ice_servers())


def _patch_webrtc_request_handler() -> None:
    """Wrap pipecat's SmallWebRTCRequestHandler so the single instance its runner constructs at
    start-up registers itself in _webrtc_handler_box, giving _start_ice_servers_refresh something
    to call update_ice_servers() on later. Same monkeypatch style as _patch_offer_request_model."""
    import pipecat.transports.smallwebrtc.request_handler as rh

    _Base = rh.SmallWebRTCRequestHandler

    class _CapturingSmallWebRTCRequestHandler(_Base):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            _webrtc_handler_box[0] = self

    rh.SmallWebRTCRequestHandler = _CapturingSmallWebRTCRequestHandler


def _refresh_ice_servers_once(handler, mint=None) -> int:
    """Mint fresh ICE servers and hand them to pipecat's SmallWebRTCRequestHandler. Returns how many were set.

    SmallWebRTCConnection.__init__ accepts only List[str] or List[RTCIceServer]: a bare dict fails its isinstance
    check and raises TypeError on the next /api/offer, taking down every new connection and reconnect until a
    restart (hit live, 1 Dec 2026, from this refresher). So each entry is wrapped, as pipecat's own start-up path
    does, and the result is checked against that same contract before it replaces the working list: a bad mint
    raises here, the caller logs it, and the previous servers stay in place. (The check is the isinstance contract
    itself, not a trial SmallWebRTCConnection, which would open a peer connection that nothing closes.)"""
    from aiortc.rtcconfiguration import RTCIceServer

    fresh = [RTCIceServer(**server) for server in (mint or _mint_ice_servers)()]
    if not all(isinstance(s, RTCIceServer) for s in fresh):
        raise TypeError("refreshed ICE servers are not all RTCIceServer instances")
    handler.update_ice_servers(fresh or None)
    return len(fresh)


def _start_ice_servers_refresh(interval_seconds: float = ICE_SERVERS_REFRESH_SECONDS) -> "threading.Thread":
    """Re-mint ICE servers on a daemon thread every interval_seconds and push them into the
    running SmallWebRTCRequestHandler, so every new session (and every reconnect) always gets a
    currently-valid TURN credential instead of whatever was minted once at container start-up."""
    import threading

    stop = threading.Event()

    def loop():
        while not stop.wait(interval_seconds):
            handler = _webrtc_handler_box[0]
            if handler is None:
                continue
            try:
                count = _refresh_ice_servers_once(handler)
                logger.info(f"[ice] refreshed TURN credentials ({count} servers)")
            except Exception as e:
                logger.warning(f"[ice] periodic TURN refresh failed, keeping existing ICE servers: {type(e).__name__}: {e}")

    t = threading.Thread(target=loop, name="ice-servers-refresh", daemon=True)
    t.stop_event = stop  # type: ignore[attr-defined]
    t.start()
    return t


def _patch_offer_request_model() -> None:
    """Pipecat 1.14's /api/offer body model is a plain dataclass, so FastAPI drops the
    camelCase ``requestData`` key that @pipecat-ai/small-webrtc-transport sends before
    the runner's snake_case shim can rename it, and the bot sees an empty body. Swap in
    a pydantic model that accepts both spellings; the handler only reads attributes."""
    from typing import Any as _Any

    import pipecat.transports.smallwebrtc.request_handler as rh
    from pydantic import BaseModel, ConfigDict, Field

    class SmallWebRTCRequest(BaseModel):
        model_config = ConfigDict(populate_by_name=True, extra="ignore")
        sdp: str
        type: str
        pc_id: str | None = None
        restart_pc: bool | None = None
        request_data: _Any | None = Field(default=None, alias="requestData")

        @classmethod
        def from_dict(cls, data: dict):
            return cls.model_validate(data)

    rh.SmallWebRTCRequest = SmallWebRTCRequest


if __name__ == "__main__":
    _patch_offer_request_model()
    _patch_webrtc_request_handler()
    if os.getenv("MODEL_PROVIDER", "").lower() == "vertex":
        # Importing google.genai and pipecat's Vertex service takes about two seconds; done here, not inside the
        # first customer's session on the event loop.
        import google.genai  # noqa: F401
        import pipecat.services.google.gemini_live.vertex.llm  # noqa: F401
    from pipecat.runner.run import app as _runner_app
    from pipecat.runner.run import main

    # Explicit CORS origins instead of pipecat's credentialed wildcard (audit SEC-3), and an INFO log level instead
    # of its hard-coded DEBUG (audit PERF-3). Both are settings: PIPECAT_ALLOWED_ORIGINS / --allowed-origins and
    # COVERPILOT_LOG_LEVEL=DEBUG. See coverpilot/runtime_config.py.
    ensure_allowed_origins()
    logger.info(f"[config] log level {install_log_level_override(logger)}; CORS origins from PIPECAT_ALLOWED_ORIGINS")

    _runner_app.add_middleware(CapMiddleware, cap=SESSION_CAP)

    @_runner_app.get("/api/capacity")
    async def capacity():
        """Lets the web app say "busy" before it opens a connection (the voice library hides the 503's status)."""
        from fastapi.responses import JSONResponse

        return JSONResponse(SESSION_CAP.status(), headers={"Cache-Control": "no-store"})

    @_runner_app.get("/api/health")
    async def health():
        """Container healthcheck. Proves the LiveKit path is configured (credentials present, a token signs) without
        spending anything or touching the network. Not proxied to browsers (see omni_browse/next.config.ts)."""
        from fastapi.responses import JSONResponse

        status, body = health_report(SESSION_CAP.status())
        return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})

    @_runner_app.post("/api/livekit/connect")
    async def livekit_connect(request: Request):
        """Stage-1 LiveKit path, alongside /api/offer during the migration: mints a room + tokens,
        starts the bot joining it, and returns what the browser's LiveKit client SDK needs to join."""
        from fastapi.responses import JSONResponse

        try:
            body = await request.json()
        except Exception:
            body = {}
        client = client_key(request.headers, request.client.host if request.client else None)
        try:
            result = await _create_livekit_session(body if isinstance(body, dict) else {}, client)
        except RateLimited as e:
            return JSONResponse(
                {"error": "Too many voice sessions started from this connection. Please wait a moment and try again."},
                status_code=429,
                headers={"Cache-Control": "no-store", "Retry-After": str(e.retry_after)},
            )
        except SessionBusy as e:
            return JSONResponse(
                {"error": str(e), "busy": True, **SESSION_CAP.snapshot()},
                status_code=503,
                headers={"Cache-Control": "no-store", "Retry-After": "15"},
            )
        except Exception:
            # A real fault (bad LiveKit credentials, transport construction): say so, without the detail, and do
            # not call it 'busy' (audit REL-7, SEC-11).
            logger.exception("[livekit] could not start a session")
            return JSONResponse({"error": "The voice session could not be started."}, status_code=500, headers={"Cache-Control": "no-store"})
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    start_memory_trim()
    logger.info(f"[capacity] at most {SESSION_CAP.limit} concurrent voice sessions (MAX_SESSIONS)")

    # coverpilot.config has already loaded .env and ../omni_browse/.env.local.
    os.environ.setdefault("PIPECAT_ICE_SERVERS", _default_ice_servers())
    _start_ice_servers_refresh()

    # A dead peer's UDP sockets can take a second each to close in the kernel (content filters on macOS); on the asyncio
    # loop that close is handed to a thread so no other session stalls. See coverpilot/netclose.py.
    import uvicorn

    from coverpilot.netclose import event_loop_name, install_offloop_socket_close

    _loop_name = event_loop_name()
    if _loop_name == "asyncio":
        install_offloop_socket_close()
    _uvicorn_run = uvicorn.run
    uvicorn.run = lambda *a, **kw: _uvicorn_run(*a, **{**kw, "loop": _loop_name})
    logger.info(f"[net] event loop: {_loop_name}; socket close off the loop: {_loop_name == 'asyncio'}")
    main()
