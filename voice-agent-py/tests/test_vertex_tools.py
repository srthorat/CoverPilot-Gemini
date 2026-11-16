"""The Vertex function declarations are the allow-list: nothing missing, nothing extra, and the handlers run the
same step gate, frames and judge hand-off as the Meta text path."""

import asyncio
import re
from types import SimpleNamespace

from pipecat.frames.frames import LLMMessagesAppendFrame, InputTextRawFrame, TranscriptionFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.processors.frameworks.rtvi.frames import RTVIServerMessageFrame

from coverpilot import prompt as prompt_module
from coverpilot.session import SessionState
from coverpilot.vertex import (
    ACTION_TYPES,
    COBROWSE_UI_ACTIONS,
    FORM_ACTION_TYPES,
    GUARDIAN_UI_ACTIONS,
    NOTE_PREFIX,
    VertexToolHandlers,
    VertexTurnTracker,
    cobrowse_tools,
    convey_note,
    declared_action_types,
    gemini_language_for,
    gemini_voice_for,
    guardian_tools,
    language_note,
    live_service_class,
    normalise_form_action,
    retry_in_language_note,
    say_note,
    should_suppress_echo_interruption,
)


def _prompt_action_types(role: str) -> set[str]:
    """The action types the prompt documents, read from the prompt text itself."""
    text = prompt_module.build_system_prompt("en", "in", "x", role)
    return set(re.findall(r'\{"type":"([a-z]+)"', text))


def test_cobrowse_declarations_cover_the_allow_list_exactly():
    declared = declared_action_types(cobrowse_tools())
    assert declared == set(ACTION_TYPES)
    assert declared == _prompt_action_types("cobrowse")  # the prompt and the tools agree


def test_guardian_declarations_are_the_read_only_subset():
    declared = declared_action_types(guardian_tools())
    assert declared == {"navigate", "ui", "escalate"}
    assert declared == _prompt_action_types("guardian")
    assert "apply_actions" not in {t.name for t in guardian_tools()}  # the reviewer cannot fill or edit


def test_ui_enums_match_the_prompts():
    cob = {t.name: t for t in cobrowse_tools()}
    gua = {t.name: t for t in guardian_tools()}
    assert tuple(cob["ui"].properties["action"]["enum"]) == COBROWSE_UI_ACTIONS
    assert tuple(gua["ui"].properties["action"]["enum"]) == GUARDIAN_UI_ACTIONS
    cob_text = prompt_module.build_system_prompt("en", "in", "x", "cobrowse")
    gua_text = prompt_module.build_system_prompt("en", "in", "x", "guardian")
    for a in COBROWSE_UI_ACTIONS:
        assert a in cob_text
    for a in GUARDIAN_UI_ACTIONS:
        assert a in gua_text


def test_every_declaration_has_a_valid_schema():
    for tool in cobrowse_tools() + guardian_tools():
        d = tool.to_default_dict()
        assert d["name"] and d["description"]
        for req in d["parameters"]["required"]:
            assert req in d["parameters"]["properties"]


def test_normalise_form_action_enforces_the_allow_list_and_coerces_booleans():
    assert normalise_form_action({"type": "navigate", "step": 2}) is None  # not a form action
    assert normalise_form_action({"type": "delete", "field": "x"}) is None
    assert normalise_form_action({"type": "select", "field": "isSmoker", "value": "false"}) == {"type": "select", "field": "isSmoker", "value": False}
    assert normalise_form_action({"type": "ladder", "field": "lifeStageEscalator", "value": "true"}) == {"type": "ladder", "field": "lifeStageEscalator", "value": True}
    assert normalise_form_action({"type": "ladder", "field": "ciTier", "value": "tier2"}) == {"type": "ladder", "field": "ciTier", "value": "tier2"}
    assert normalise_form_action({"type": "cover", "value": "1.5cr"}) == {"type": "cover", "value": "1.5cr"}
    assert normalise_form_action({"type": "fill", "value": "x"}) is None  # a fill needs a field
    nom = normalise_form_action({"type": "nominate", "primaryName": "Anita", "primaryRelation": "Spouse", "primaryShare": 100, "bogus": 1})
    assert nom == {"type": "nominate", "primaryName": "Anita", "primaryRelation": "Spouse", "primaryShare": 100}
    assert FORM_ACTION_TYPES == ("fill", "select", "ladder", "cover", "nominate")


class _Params:
    """What pipecat hands a function handler: arguments, the service (for push_frame) and the result callback."""

    def __init__(self, arguments, pushed):
        self.arguments = arguments
        self.results = []
        self.llm = SimpleNamespace(push_frame=self._push)
        self._pushed = pushed

    async def _push(self, frame, direction=FrameDirection.DOWNSTREAM):
        self._pushed.append(frame)

    async def result_callback(self, result):
        self.results.append(result)


def _handlers(session, on_action=None, on_escalate=None):
    return VertexToolHandlers(session, kbs={}, on_action=on_action, on_escalate=on_escalate)


def test_apply_actions_pushes_the_action_frame_and_hands_it_to_the_judge():
    session = SessionState()
    session.screen_state = {"activeStep": 1, "stepGate": {"furthestStepAllowed": 1, "missingOnThisStep": ["mobile"]}}
    seen = []

    async def on_action(action, before):
        seen.append((action, before))

    pushed = []
    h = _handlers(session, on_action=on_action)
    p = _Params({"actions": [{"type": "fill", "field": "fullName", "value": "Rahul Sharma"}, {"type": "delete", "field": "x"}], "targetElementId": "field-full-name"}, pushed)
    asyncio.run(h.apply_actions(p))
    assert p.results[0]["ok"] is True and p.results[0]["dropped"] == 1
    assert [f.data["type"] for f in pushed if isinstance(f, RTVIServerMessageFrame)] == ["action"]
    action = pushed[0].data
    assert action["fieldActions"] == [{"type": "fill", "field": "fullName", "value": "Rahul Sharma"}] and action["targetElementId"] == "field-full-name"
    assert seen and seen[0][0]["fieldAction"]["field"] == "fullName" and seen[0][1]["activeStep"] == 1


def test_navigation_past_a_blocked_step_is_refused_by_the_same_gate():
    session = SessionState()
    session.screen_state = {"activeStep": 1, "stepGate": {"furthestStepAllowed": 1, "missingOnThisStep": ["mobile"]}}
    pushed = []
    h = _handlers(session)
    p = _Params({"step": 3}, pushed)
    asyncio.run(h.navigate(p))
    assert p.results[0]["ok"] is False and "step" in p.results[0]["error"]
    assert pushed == []  # nothing reached the browser
    session.screen_state = {"activeStep": 1, "stepGate": {"furthestStepAllowed": 2, "missingOnThisStep": []}}
    p = _Params({"step": 2}, pushed)
    asyncio.run(h.navigate(p))
    assert p.results[0]["ok"] is True and pushed[0].data["fieldAction"] == {"type": "navigate", "step": 2}


def test_the_guardian_cannot_apply_form_actions_and_has_its_own_ui_set():
    session = SessionState()
    session.role = "guardian"
    pushed = []
    h = _handlers(session)
    p = _Params({"actions": [{"type": "fill", "field": "fullName", "value": "x"}]}, pushed)
    asyncio.run(h.apply_actions(p))
    assert p.results[0]["ok"] is False and pushed == []
    p = _Params({"action": "open_terms"}, pushed)
    asyncio.run(h.ui(p))
    assert p.results[0]["ok"] is False
    p = _Params({"action": "guardian_section", "section": 3}, pushed)
    asyncio.run(h.ui(p))
    assert p.results[0]["ok"] is True and pushed[-1].data["fieldAction"] == {"type": "ui", "action": "guardian_section", "section": 3}


def test_scan_sample_document_carries_the_doc_type_and_defaults_to_pan():
    session = SessionState()
    pushed = []
    h = _handlers(session)
    p = _Params({"action": "scan_sample_document", "docType": "aadhaar"}, pushed)
    asyncio.run(h.ui(p))
    assert p.results[0]["ok"] is True
    assert pushed[-1].data["fieldAction"] == {"type": "ui", "action": "scan_sample_document", "docType": "aadhaar"}
    pushed = []
    p = _Params({"action": "scan_sample_document", "docType": "not-a-real-type"}, pushed)
    asyncio.run(h.ui(p))
    assert pushed[-1].data["fieldAction"]["docType"] == "pan"  # an invalid docType falls back to pan, never dropped
    # the Guardian has its own, read-only ui set and never gets this action
    session.role = "guardian"
    h = _handlers(session)
    p = _Params({"action": "scan_sample_document", "docType": "pan"}, [])
    asyncio.run(h.ui(p))
    assert p.results[0]["ok"] is False


def test_escalate_opens_a_case_and_changes_nothing():
    session = SessionState()
    opened = []

    async def on_escalate(reason, spoken):
        opened.append(reason)

    pushed = []
    h = _handlers(session, on_escalate=on_escalate)
    p = _Params({"reason": "medical"}, pushed)
    asyncio.run(h.escalate(p))
    assert opened == ["medical"] and pushed == [] and p.results[0]["ok"] is True
    p = _Params({"reason": "nonsense"}, pushed)
    asyncio.run(h.escalate(p))
    assert opened[-1] == "other"


def test_get_screen_state_reports_confirmations_waiting_and_the_gate():
    session = SessionState()
    session.last_user_text = "move to step two"
    session.screen_state = {"activeStep": 1, "pendingApprovals": [{"item": "annual income"}], "stepGate": {"furthestStepAllowed": 1, "missingOnThisStep": ["mobile"]}}
    h = _handlers(session)
    p = _Params({}, [])
    asyncio.run(h.get_screen_state(p))
    out = p.results[0]
    assert out["confirmationsWaiting"] == ["annual income"] and out["screenState"]["activeStep"] == 1
    assert "stepGateNote" in out


def _run_tracker(session, frames):
    tracker = VertexTurnTracker(session)
    pushed = []

    async def record(frame, direction=FrameDirection.DOWNSTREAM):
        pushed.append((frame, direction))

    tracker.push_frame = record

    async def main():
        for frame, direction in frames:
            await tracker.process_frame(frame, direction)

    asyncio.run(main())
    return pushed


def test_tracker_records_voice_and_typed_turns_but_not_application_notes():
    session = SessionState()
    session.lang = "hi"
    pushed = _run_tracker(session, [
        (TranscriptionFrame(text="mera naam Rahul hai", user_id="", timestamp=""), FrameDirection.UPSTREAM),
        (say_note("नमस्ते"), FrameDirection.DOWNSTREAM),
        (language_note("mr"), FrameDirection.DOWNSTREAM),
        (LLMMessagesAppendFrame(messages=[{"role": "user", "content": "what is the grace period"}], run_llm=True), FrameDirection.DOWNSTREAM),
    ])
    turns = [f.data for f, _ in pushed if isinstance(f, RTVIServerMessageFrame) and f.data.get("type") == "user_turn"]
    assert [t["source"] for t in turns] == ["voice", "text"]
    assert session.user_turns == ["mera naam Rahul hai", "what is the grace period"]
    assert session.last_user_text == "what is the grace period"
    # every frame, including the notes, still travels on in its own direction
    assert len([f for f, _ in pushed if not isinstance(f, RTVIServerMessageFrame)]) == 4
    # notes are appended user messages that run the model (realtime text input never completes a Live turn)
    for note in (say_note("x"), language_note("hi"), convey_note("x")):
        assert isinstance(note, LLMMessagesAppendFrame) and note.run_llm and note.messages[0]["content"].startswith(NOTE_PREFIX)


def test_convey_note_asks_for_the_gist_not_a_verbatim_script():
    # say_note mandates an exact recital; convey_note is for the greeting specifically, where that mandate
    # itself was implicated in a live cutoff (16 Nov 2026) with no prior context or anything else unusual
    # about the turn. It should ask the model to use its own words, not repeat the line exactly.
    text = convey_note("Welcome! I can see your form.").messages[0]["content"]
    assert "Welcome! I can see your form." in text
    assert "own words" in text and "say this to the customer now, word for word" not in text.lower()
    assert "two short sentences" in text  # keeps the same brevity budget as every other reply


def test_retry_in_language_note_asks_for_a_new_answer_not_a_recital():
    # AC-02 caught this live (16 Nov 2026): routed through say_note, the model recited the correction
    # instruction itself ("Your last answer was not in Hindi...") instead of actually answering in Hindi.
    text = retry_in_language_note("hi").messages[0]["content"]
    assert "answer" in text.lower() and "again" in text.lower()
    assert "say this to the customer now, word for word" not in text.lower()
    assert "Hindi" in text
    assert retry_in_language_note("mr").messages[0]["content"].count("Marathi") == 2
    assert "English" in retry_in_language_note("en").messages[0]["content"]  # unknown/default falls back to English


def test_voices_and_languages_map_to_gemini_names():
    assert gemini_voice_for("veena") == "Aoede" and gemini_voice_for("rishi") == "Charon" and gemini_voice_for("unknown") == "Aoede"
    assert gemini_language_for("hi") == "hi-IN" and gemini_language_for("mr") == "mr-IN"
    assert gemini_language_for("en") == "en-IN" and gemini_language_for("en", "us") == "en-US"


def test_live_service_settings_carry_no_thinking_config(monkeypatch, tmp_path):
    """The Live session is opened with the model's default generation config: no thinking settings (the server
    refuses them for this project) and the plain 3.8 Live model, never the extended-thinking or 2.5 variants."""
    import dataclasses

    from coverpilot.config import Settings

    sa = tmp_path / "sa.json"
    sa.write_text('{"type": "service_account", "project_id": "x", "private_key_id": "k", "private_key": "", "client_email": "a@b", "token_uri": "https://oauth2.googleapis.com/token"}')
    monkeypatch.setenv("MODEL_PROVIDER", "vertex")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "example-project")
    monkeypatch.setenv("GOOGLE_APPLICATION_CREDENTIALS", str(sa))
    monkeypatch.delenv("VERTEX_MODEL_LIVE", raising=False)
    s = Settings.load()
    assert s.vertex_model_live == "gemini-3.8-live" and "extended" not in s.vertex_model_live and "2.5" not in s.vertex_model_live
    import bot

    captured = {}

    class FakeLive:
        Settings = __import__("pipecat.services.google.gemini_live.vertex.llm", fromlist=["GeminiLiveVertexLLMService"]).GeminiLiveVertexLLMService.Settings

        def __init__(self, **kw):
            captured.update(kw)

        def register_function(self, *a, **k):
            pass

    monkeypatch.setattr("pipecat.services.google.gemini_live.vertex.llm.GeminiLiveVertexLLMService", FakeLive)
    bot.build_vertex_processors(s, SessionState(lang="en"))
    st = captured["settings"]
    fields = {f.name: getattr(st, f.name) for f in dataclasses.fields(st)}
    assert captured["location"] == "us-central1" and fields["model"] == "gemini-3.8-live"
    assert captured["inference_on_context_initialization"] is False
    # thinking left at NOT_GIVEN: nothing about thinking is sent on the Live session
    assert type(fields["thinking"]).__name__ == "NotGiven"


def test_typed_text_for_the_reviewer_carries_the_matching_policy_pages_as_a_note():
    from coverpilot.knowledge import KnowledgeBase  # noqa: F401  (import check only)
    from coverpilot.vertex import policy_chunks, policy_hits, typed_text_messages

    class Chunk:
        def __init__(self, heading, text):
            self.heading, self.text = heading, text

    class Doc:
        def search(self, query, k=3, min_score=0.3):
            return [(0.9, Chunk("page 4", "Death by suicide within 12 months: at least 80% of premiums paid."))] if "suicide" in query else []

        def matched_terms(self, query, chunk):
            return ["suicide"]

    s = SessionState()
    s.role, s.policy_doc, s.policy_name = "guardian", Doc(), "sample-policy.pdf"
    msgs = typed_text_messages(s, "what is refunded on suicide in the first year?")
    assert msgs[0] == {"role": "user", "content": "what is refunded on suicide in the first year?"}
    assert len(msgs) == 2 and msgs[1]["content"].startswith(NOTE_PREFIX) and "[page 4]" in msgs[1]["content"] and "80%" in msgs[1]["content"]
    chunks = policy_chunks(s, "suicide", policy_hits(s, "suicide"))
    assert chunks and chunks[0]["doc"] is True and chunks[0]["label"] == "Your policy › page 4"
    # No match, or the co-browsing agent (which never reads the document): the question alone.
    assert typed_text_messages(s, "what is a rider?") == [{"role": "user", "content": "what is a rider?"}]
    s.role = "cobrowse"
    assert typed_text_messages(s, "suicide clause?")[0] == {"role": "user", "content": "suicide clause?"}
    assert not any("uploaded policy" in m["content"] for m in typed_text_messages(s, "suicide clause?"))


def test_a_fresh_screenshot_rides_with_the_typed_question_as_an_inline_image():
    import base64
    import io

    from PIL import Image

    from coverpilot.vertex import message_image, message_text, typed_text_messages

    buf = io.BytesIO()
    Image.new("RGB", (6, 4), (120, 80, 200)).save(buf, format="PNG")
    url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    s = SessionState()
    s.set_screenshot(url)
    msgs = typed_text_messages(s, "what colour is the button?")
    assert len(msgs) == 3 and msgs[1] == {"role": "user", "content": "what colour is the button?"}
    assert msgs[2]["content"].startswith(NOTE_PREFIX + "CONFIRMATIONS RIGHT NOW: none waiting")
    note = msgs[0]
    assert message_text(note).startswith(NOTE_PREFIX)
    mime, data = message_image(note)
    assert mime == "image/png" and data == buf.getvalue()
    # The reviewer never gets the screen; a stale screenshot is not attached either.
    s.role = "guardian"
    assert typed_text_messages(s, "what colour is the button?") == [{"role": "user", "content": "what colour is the button?"}]
    s.role, s.screenshot_at = "cobrowse", 0.0
    msgs = typed_text_messages(s, "what colour is the button?")
    assert msgs[0] == {"role": "user", "content": "what colour is the button?"} and len(msgs) == 2
    s.screen_state = {"pendingApprovals": [{"item": "Smoking status"}]}
    assert "1 still waiting" in typed_text_messages(s, "anything to confirm?")[1]["content"] and "Smoking status" in typed_text_messages(s, "x")[1]["content"]
    assert message_image({"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,not-base64!!"}}]}) is None


def test_the_tracker_records_the_question_but_not_the_screenshot_note():
    import base64

    from coverpilot.vertex import typed_text_messages

    s = SessionState()
    s.set_screenshot("data:image/png;base64," + base64.b64encode(b"x").decode())
    tracker = VertexTurnTracker(s)
    pushed = []

    async def push(frame, direction=FrameDirection.DOWNSTREAM):
        pushed.append(frame)

    tracker.push_frame = push
    asyncio.run(tracker.process_frame(LLMMessagesAppendFrame(messages=typed_text_messages(s, "What colour is it?"), run_llm=True), FrameDirection.DOWNSTREAM))
    assert s.last_user_text == "What colour is it?"
    turns = [f for f in pushed if isinstance(f, RTVIServerMessageFrame) and f.data.get("type") == "user_turn"]
    assert len(turns) == 1 and turns[0].data["text"] == "What colour is it?"


def test_a_greeting_is_dropped_once_the_customer_has_spoken_but_other_lines_are_not():
    from coverpilot.session import late_greeting

    s = SessionState()
    welcome = {"text": "Welcome! Your secure live session is connected.", "lang": "en", "greeting": True}
    assert late_greeting(welcome, s) is False  # nothing asked yet: the welcome is spoken
    s.user_turns = ["What is the grace period?"]
    assert late_greeting(welcome, s) is True
    assert late_greeting({"text": "Okay, switching to English. We are on step 1.", "lang": "en"}, s) is False  # not a greeting


def test_the_live_seed_carries_memory_and_the_turns_before_a_pause_as_one_note():
    from coverpilot.session import render_prior_turns
    from coverpilot.vertex import seed_messages

    s = SessionState()
    assert seed_messages(s, "SYSTEM") == [{"role": "system", "content": "SYSTEM"}]
    s.prior_turns_text = render_prior_turns([{"role": "user", "text": "What is the grace period?"}, {"role": "agent", "text": "15 days for monthly mode."}])
    s.memory_text = "KNOWN ABOUT THIS CUSTOMER: prefers Hindi."
    msgs = seed_messages(s, "SYSTEM")
    assert len(msgs) == 2 and msgs[1]["role"] == "user" and msgs[1]["content"].startswith(NOTE_PREFIX)
    assert "prefers Hindi" in msgs[1]["content"] and "Customer: What is the grace period?" in msgs[1]["content"]
    assert "do not greet the customer again" in msgs[1]["content"]


def test_the_live_prompt_teaches_tools_not_the_text_action_protocol():
    from coverpilot.prompt import ACTION_MARKER, build_system_prompt

    for role in ("cobrowse", "guardian"):
        meta = build_system_prompt("en", "in", "m", role)
        live = build_system_prompt("en", "in", "m", role, tools=True)
        assert "OUTPUT FORMAT (strict)" in meta and "OUTPUT FORMAT (strict)" not in live
        assert f"never write {ACTION_MARKER}" in live and "get_screen_state" in live
    live_cb = build_system_prompt("en", "in", "m", "cobrowse", tools=True)
    assert "apply_actions(" in live_cb and '"type":"fill"' in live_cb and "field-city" in live_cb  # the shapes and target ids survive
    live_g = build_system_prompt("en", "in", "m", "guardian", tools=True)
    assert "apply_actions" not in live_g and "never claim to have changed" in live_g and "search_policy(" in live_g


def test_a_guardian_text_action_cannot_change_the_application_but_a_cobrowse_one_passes():
    from pipecat.frames.frames import LLMFullResponseEndFrame, LLMFullResponseStartFrame, LLMTextFrame

    from coverpilot.processors import ActionMarkerFilter
    from coverpilot.prompt import ACTION_MARKER

    async def drive(role: str, payload: str):
        s = SessionState()
        s.role = role
        s.screen_state = {"activeStep": 1, "pendingApprovals": []}
        handlers = VertexToolHandlers(s, kbs={})
        applied, pushed = [], []

        async def on_action(action, before):
            applied.append(action)

        async def push(frame, direction=FrameDirection.DOWNSTREAM):
            pushed.append(frame)

        f = ActionMarkerFilter(s, strict_language=False, append_text_to_context=False, gate=handlers.gate_text_action, on_action=on_action)
        f.push_frame = push
        for frame in (LLMFullResponseStartFrame(), LLMTextFrame("Okay. " + ACTION_MARKER + " " + payload), LLMFullResponseEndFrame()):
            await f.process_frame(frame, FrameDirection.DOWNSTREAM)
        acts = [fr.data for fr in pushed if isinstance(fr, RTVIServerMessageFrame) and fr.data.get("type") == "action"]
        return applied, acts

    fill = '{"targetElementId":"field-city","actionTitle":"Fill city","fieldAction":{"type":"fill","field":"city","value":"Mumbai"}}'
    applied, acts = asyncio.run(drive("guardian", fill))
    assert applied == [] and all(not a.get("fieldActions") for a in acts)  # the reviewer never fills anything
    applied, acts = asyncio.run(drive("cobrowse", fill))
    assert len(applied) == 1 and applied[0]["fieldActions"][0]["value"] == "Mumbai" and acts  # the co-browsing agent may, then the judge checks
    move = '{"targetElementId":null,"actionTitle":"Back to step 1","fieldAction":{"type":"navigate","step":1}}'
    applied, acts = asyncio.run(drive("guardian", move))
    assert len(applied) == 1 and applied[0]["fieldActions"] == [{"type": "navigate", "step": 1}]  # a review move is allowed


def test_judge_client_is_built_once_per_process(monkeypatch):
    import coverpilot.vertex as vertex

    monkeypatch.setattr(vertex, "_judge_client", None)
    made = []

    class FakeClient:
        def __init__(self, **kw):
            made.append(kw)

    import google.genai as genai

    monkeypatch.setattr(genai, "Client", FakeClient)
    settings = SimpleNamespace(google_project="p", google_location="global")
    a = asyncio.run(vertex.judge_client(settings))
    b = asyncio.run(vertex.judge_client(settings))
    assert a is b and len(made) == 1 and made[0] == {"vertexai": True, "project": "p", "location": "global"}


def test_live_credentials_are_refreshed_once_and_reused(monkeypatch):
    import coverpilot.vertex as vertex

    monkeypatch.setattr(vertex, "_live_credentials", None)

    class FakeCreds:
        refreshed = 0
        valid = False
        expiry = None

        def refresh(self, request):
            self.refreshed += 1
            self.valid = True

    fake = FakeCreds()
    from google.oauth2 import service_account

    monkeypatch.setattr(service_account.Credentials, "from_service_account_file", staticmethod(lambda path, scopes: fake))
    settings = SimpleNamespace(google_credentials_path="/tmp/sa.json")
    assert asyncio.run(vertex.prepare_live_credentials(settings)) is fake
    assert asyncio.run(vertex.prepare_live_credentials(settings)) is fake
    assert fake.refreshed == 1  # valid again: no second round trip
    assert vertex.live_credentials() is fake
    # The Live service subclass hands pipecat the prepared credentials instead of refreshing on the loop.
    cls = vertex.live_service_class()
    assert cls._get_credentials(None, "/tmp/sa.json") is fake


def test_live_turn_guard_ends_a_reply_whose_audio_stopped_without_turn_complete():
    from pipecat.frames.frames import TTSAudioRawFrame, TTSStoppedFrame

    from coverpilot.processors import LiveTurnGuard

    async def run(stop_arrives: bool):
        guard = LiveTurnGuard(silence_s=0.2)
        out = []

        async def push(frame, direction=FrameDirection.DOWNSTREAM):
            out.append(type(frame).__name__)

        guard.push_frame = push
        audio = TTSAudioRawFrame(audio=b"\x01\x00" * 160, sample_rate=24000, num_channels=1)
        await guard.process_frame(audio, FrameDirection.DOWNSTREAM)
        await asyncio.sleep(0.1)
        await guard.process_frame(audio, FrameDirection.DOWNSTREAM)
        if stop_arrives:
            await guard.process_frame(TTSStoppedFrame(), FrameDirection.DOWNSTREAM)
        await asyncio.sleep(0.45)
        await guard.cleanup()
        return guard, out

    guard, names = asyncio.run(run(stop_arrives=False))
    assert names.count("TTSStoppedFrame") == 1 and guard.released == 1
    assert names.index("TTSStoppedFrame") < names.index("LLMFullResponseEndFrame")  # the pair pipecat sends on turn_complete
    guard, names = asyncio.run(run(stop_arrives=True))
    assert names.count("TTSStoppedFrame") == 1 and guard.released == 0


def test_live_turn_guard_cuts_a_reply_that_runs_past_the_time_limit():
    from pipecat.frames.frames import TTSAudioRawFrame, TTSStoppedFrame

    from coverpilot.processors import LiveTurnGuard

    async def run():
        cuts = []

        async def on_runaway():
            cuts.append(1)

        guard = LiveTurnGuard(silence_s=5.0, max_reply_s=0.3, on_runaway=on_runaway)
        out = []

        async def push(frame, direction=FrameDirection.DOWNSTREAM):
            out.append(type(frame).__name__)

        guard.push_frame = push
        audio = TTSAudioRawFrame(audio=b"\x01\x00" * 160, sample_rate=24000, num_channels=1)
        for _ in range(6):  # audio keeps streaming past the limit
            await guard.process_frame(audio, FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.1)
        assert cuts == [1] and guard.cut == 1  # asked once, not every tick
        await guard.process_frame(TTSStoppedFrame(), FrameDirection.DOWNSTREAM)  # the server's turn_complete
        await guard.process_frame(audio, FrameDirection.DOWNSTREAM)  # next reply starts a new clock
        await asyncio.sleep(0.1)
        await guard.cleanup()
        return cuts, out

    cuts, out = asyncio.run(run())
    assert cuts == [1] and out.count("TTSStoppedFrame") == 1


def test_expect_short_reply_tightens_only_the_next_reply_not_the_one_after():
    from pipecat.frames.frames import TTSAudioRawFrame, TTSStoppedFrame

    from coverpilot.processors import LiveTurnGuard

    async def run():
        cuts = []

        async def on_runaway():
            cuts.append(1)

        guard = LiveTurnGuard(silence_s=5.0, max_reply_s=5.0, on_runaway=on_runaway)  # the ordinary reply limit
        guard.push_frame = lambda frame, direction=FrameDirection.DOWNSTREAM: asyncio.sleep(0)
        audio = TTSAudioRawFrame(audio=b"\x01\x00" * 160, sample_rate=24000, num_channels=1)

        guard.expect_short_reply(0.3)  # a scripted line: cut much sooner than the 5 s default
        for _ in range(4):
            await guard.process_frame(audio, FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.1)
        assert cuts == [1]  # the tightened limit fired

        await guard.process_frame(TTSStoppedFrame(), FrameDirection.DOWNSTREAM)
        for _ in range(4):  # a second, ordinary reply: well under the 5 s default, well over the one-shot 0.3 s
            await guard.process_frame(audio, FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.1)
        assert cuts == [1]  # the override was one-shot: this reply was not cut
        await guard.cleanup()
        return cuts

    cuts = asyncio.run(run())
    assert cuts == [1]


def test_vertex_text_call_asks_the_flash_model_with_the_judge_client(monkeypatch):
    import coverpilot.vertex as vertex

    calls = []

    class FakeModels:
        async def generate_content(self, *, model, contents, config):
            calls.append((model, contents, config))
            return SimpleNamespace(text='{"facts": [], "summary": "s"}')

    fake_client = SimpleNamespace(aio=SimpleNamespace(models=FakeModels()))
    monkeypatch.setattr(vertex, "_judge_client", fake_client)
    settings = SimpleNamespace(google_project="p", google_location="global", vertex_model_flash="gemini-3.5-flash-lite", vertex_thinking_budget=0)
    ask = vertex.vertex_text_call(settings)
    out = asyncio.run(ask("SYSTEM", "USER", json=True))
    assert out == '{"facts": [], "summary": "s"}'
    model, contents, config = calls[0]
    assert model == "gemini-3.5-flash-lite" and contents == "USER"
    assert config.system_instruction == "SYSTEM" and config.response_mime_type == "application/json" and config.temperature == 0
    asyncio.run(ask("S", "U"))
    assert calls[1][2].response_mime_type == "text/plain"


def test_devanagari_share_counts_letters_only():
    from coverpilot.vertex import devanagari_share

    assert devanagari_share("मासिक प्रीमियम") == 1.0
    assert devanagari_share("masik premium") == 0.0
    assert devanagari_share("") == 0.0
    assert 0.3 < devanagari_share("free look पीरियड") < 0.5


def test_romanised_hindi_voice_turn_is_corrected_on_the_page_and_in_the_tracker():
    from coverpilot.vertex import VertexTurnTracker

    session = SessionState(lang="hi")
    sent = []
    asked = []

    async def fake_ask(system, user, *, json=False):
        asked.append(user)
        return "मासिक प्रीमियम के लिए ग्रेस पीरियड कितना होता है?"

    async def push(frame, direction=FrameDirection.DOWNSTREAM):
        sent.append(frame)

    async def main():
        tracker = VertexTurnTracker(session, script_ask=fake_ask)
        tracker.push_frame = push
        await tracker.process_frame(
            TranscriptionFrame(text="masik premium ke liye grace period kitna hota hai", user_id="u", timestamp="0"),
            FrameDirection.UPSTREAM,
        )
        await asyncio.sleep(0.05)  # the correction runs in the background

    asyncio.run(main())
    data = [f.data for f in sent if isinstance(f, RTVIServerMessageFrame)]
    turn = next(d for d in data if d["type"] == "user_turn")
    fix = next(d for d in data if d["type"] == "user_turn_script")
    assert turn["seq"] == fix["seq"] == 1
    assert fix["text"].startswith("मासिक")
    assert session.user_turns[-1] == fix["text"]  # judge and memory read the corrected text
    assert asked and "masik premium" in asked[0]


def test_english_and_already_devanagari_turns_are_not_sent_to_the_transliterator():
    from coverpilot.vertex import VertexTurnTracker

    session = SessionState(lang="hi")
    asked = []

    async def fake_ask(system, user, *, json=False):
        asked.append(user)
        return "x"

    async def push(frame, direction=FrameDirection.DOWNSTREAM):
        pass

    async def main():
        tracker = VertexTurnTracker(session, script_ask=fake_ask)
        tracker.push_frame = push
        await tracker.process_frame(TranscriptionFrame(text="मासिक प्रीमियम क्या है", user_id="u", timestamp="0"), FrameDirection.UPSTREAM)
        await tracker.process_frame(TranscriptionFrame(text="what is the free look period", user_id="u", timestamp="0"), FrameDirection.UPSTREAM)
        await asyncio.sleep(0.05)

    asyncio.run(main())
    assert asked == []


def test_echo_guard_decision_only_suppresses_within_the_grace_window_and_local_disagreement():
    # Within the grace window and local VAD disagrees (does not think anyone is speaking): suppress.
    assert should_suppress_echo_interruption(local_vad_speaking=False, reply_started_at=100.0, now=100.3) is True
    # Local VAD agrees someone is speaking: never suppress, however early -- trust the stronger of two
    # signals that happen to agree, and never override a customer who the local VAD also hears.
    assert should_suppress_echo_interruption(local_vad_speaking=True, reply_started_at=100.0, now=100.3) is False
    # Well outside the grace window: a reply running this long is the customer's problem to interrupt
    # normally, not an echo of the bot's own opening words.
    assert should_suppress_echo_interruption(local_vad_speaking=False, reply_started_at=100.0, now=103.0) is False
    # No reply in flight (nothing to protect): never suppress.
    assert should_suppress_echo_interruption(local_vad_speaking=False, reply_started_at=None, now=100.3) is False
    # Right at the boundary: grace_s is exclusive.
    assert should_suppress_echo_interruption(local_vad_speaking=False, reply_started_at=100.0, now=101.5) is False
    assert should_suppress_echo_interruption(local_vad_speaking=False, reply_started_at=100.0, now=101.49) is True


def test_echo_guard_wiring_suppresses_an_early_interruption_local_vad_disagrees_with(monkeypatch):
    """CoverPilotLiveService itself: VAD frames update local state, and an "interrupted" message arriving
    within the grace window of the reply's first audio chunk is suppressed only while local VAD disagrees."""
    from pipecat.frames.frames import VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame

    class FakeBase:
        def __init__(self, *a, **k):
            pass

        async def process_frame(self, frame, direction):
            pass

        async def _handle_server_message(self, message):
            pass

    monkeypatch.setattr("pipecat.services.google.gemini_live.vertex.llm.GeminiLiveVertexLLMService", FakeBase)
    Service = live_service_class()
    svc = Service()

    def message(*, interrupted=False, has_audio=False, turn_complete=False):
        parts = [SimpleNamespace(inline_data=object())] if has_audio else []
        model_turn = SimpleNamespace(parts=parts) if has_audio else None
        sc = SimpleNamespace(model_turn=model_turn, interrupted=interrupted, turn_complete=turn_complete)
        return SimpleNamespace(server_content=sc)

    async def main():
        # The reply starts (first audio chunk); an interruption arriving right after, with local VAD
        # silent, is the suppressed case.
        await svc._handle_server_message(message(has_audio=True))
        m1 = message(interrupted=True)
        await svc._handle_server_message(m1)
        assert m1.server_content.interrupted is False  # the gate cleared it before it could reach the base class
        assert svc.echo_guard_suppressed == 1

        # A fresh reply, but this time local VAD agrees someone is speaking: never suppressed.
        await svc.process_frame(VADUserStartedSpeakingFrame(), FrameDirection.UPSTREAM)
        await svc._handle_server_message(message(has_audio=True))
        m2 = message(interrupted=True)
        await svc._handle_server_message(m2)
        assert m2.server_content.interrupted is True
        assert svc.echo_guard_suppressed == 1  # unchanged

        await svc.process_frame(VADUserStoppedSpeakingFrame(), FrameDirection.UPSTREAM)

    asyncio.run(main())
