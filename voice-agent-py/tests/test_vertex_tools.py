"""The Vertex function declarations are the allow-list: nothing missing, nothing extra, and the handlers run the
same step gate, frames and judge hand-off as the Meta text path."""

import asyncio
import re
from types import SimpleNamespace

from pipecat.frames.frames import InputTextRawFrame, TranscriptionFrame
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
    declared_action_types,
    gemini_language_for,
    gemini_voice_for,
    guardian_tools,
    language_note,
    normalise_form_action,
    say_note,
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
        (InputTextRawFrame(text="what is the grace period"), FrameDirection.DOWNSTREAM),
    ])
    turns = [f.data for f, _ in pushed if isinstance(f, RTVIServerMessageFrame) and f.data.get("type") == "user_turn"]
    assert [t["source"] for t in turns] == ["voice", "text"]
    assert session.user_turns == ["mera naam Rahul hai", "what is the grace period"]
    assert session.last_user_text == "what is the grace period"
    # every frame, including the notes, still travels on in its own direction
    assert len([f for f, _ in pushed if not isinstance(f, RTVIServerMessageFrame)]) == 4
    assert say_note("x").text.startswith(NOTE_PREFIX) and language_note("hi").text.startswith(NOTE_PREFIX)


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
