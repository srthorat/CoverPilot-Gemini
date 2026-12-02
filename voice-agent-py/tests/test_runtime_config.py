import sys

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pipecat.utils.security.allowed_origins import default_allowed_origins, is_origin_allowed
from starlette.middleware.cors import CORSMiddleware

from coverpilot.runtime_config import (
    DEFAULT_LOCAL_ORIGINS,
    ensure_allowed_origins,
    health_report,
    install_log_level_override,
    livekit_status,
    resolve_log_level,
)

EVIL = "https://evil.example"


# --- SEC-3: CORS -------------------------------------------------------------------------------------------


def test_default_origins_are_local_only_and_set_only_when_unset(monkeypatch):
    env: dict = {}
    value = ensure_allowed_origins(env)
    assert value.split(",") == list(DEFAULT_LOCAL_ORIGINS)
    assert all(o.startswith(("http://localhost", "http://127.0.0.1")) for o in DEFAULT_LOCAL_ORIGINS)
    env2 = {"PIPECAT_ALLOWED_ORIGINS": "https://app.example"}
    assert ensure_allowed_origins(env2) == "https://app.example"  # an operator's value wins
    assert ensure_allowed_origins({"PIPECAT_ALLOWED_ORIGINS": "  "}).split(",") == list(DEFAULT_LOCAL_ORIGINS)


def test_pipecat_reads_our_default_as_its_allowed_origins(monkeypatch):
    monkeypatch.delenv("PIPECAT_ALLOWED_ORIGINS", raising=False)
    assert default_allowed_origins() == []  # pipecat's own default would be "allow every origin"
    import os

    ensure_allowed_origins(os.environ)
    origins = default_allowed_origins()
    assert origins == list(DEFAULT_LOCAL_ORIGINS)
    assert is_origin_allowed("http://localhost:3000", origins)
    assert not is_origin_allowed(EVIL, origins)


def _app(allow_origins):
    app = FastAPI()
    # The same middleware arguments pipecat's runner uses (pipecat/runner/run.py _configure_server_app).
    app.add_middleware(CORSMiddleware, allow_origins=allow_origins, allow_credentials=True, allow_methods=["*"], allow_headers=["*"])

    @app.get("/api/capacity")
    def capacity():
        return {"ok": True}

    return TestClient(app)


def test_wildcard_with_credentials_reflects_any_origin_which_is_the_finding():
    r = _app(["*"]).get("/api/capacity", headers={"Origin": EVIL})
    assert r.headers.get("access-control-allow-origin") == EVIL
    assert r.headers.get("access-control-allow-credentials") == "true"


def test_explicit_origin_list_does_not_grant_a_foreign_origin():
    client = _app(list(DEFAULT_LOCAL_ORIGINS))
    foreign = client.get("/api/capacity", headers={"Origin": EVIL})
    assert "access-control-allow-origin" not in foreign.headers
    ok = client.get("/api/capacity", headers={"Origin": "http://localhost:3000"})
    assert ok.headers.get("access-control-allow-origin") == "http://localhost:3000"
    pre = client.options(
        "/api/capacity", headers={"Origin": EVIL, "Access-Control-Request-Method": "POST"}
    )
    assert pre.status_code == 400  # a foreign preflight is refused outright


# --- PERF-3: log level -------------------------------------------------------------------------------------


def test_log_level_defaults_to_info_and_ignores_junk():
    assert resolve_log_level({}) == "INFO"
    assert resolve_log_level({"COVERPILOT_LOG_LEVEL": "debug"}) == "DEBUG"
    assert resolve_log_level({"COVERPILOT_LOG_LEVEL": "warning"}) == "WARNING"
    assert resolve_log_level({"COVERPILOT_LOG_LEVEL": "loud"}) == "INFO"


class FakeLogger:
    def __init__(self):
        self.added = []

    def add(self, sink, *args, **kwargs):
        self.added.append((sink, kwargs))
        return len(self.added)


def test_pipecat_style_debug_handler_is_lowered_to_info():
    fake = FakeLogger()
    level = install_log_level_override(fake, {}, stream=sys.stderr)
    assert level == "INFO"
    fake.add(sys.stderr, level="DEBUG")  # what pipecat's main() does
    assert fake.added[-1][1]["level"] == "INFO"
    fake.add(sys.stderr, level="TRACE")  # and with --verbose
    assert fake.added[-1][1]["level"] == "INFO"


def test_debug_is_an_explicit_opt_in_and_other_sinks_are_untouched():
    fake = FakeLogger()
    install_log_level_override(fake, {"COVERPILOT_LOG_LEVEL": "DEBUG"}, stream=sys.stderr)
    fake.add(sys.stderr, level="DEBUG")
    assert fake.added[-1][1]["level"] == "DEBUG"

    other = FakeLogger()
    install_log_level_override(other, {}, stream=sys.stderr)
    other.add("file.log", level="DEBUG")  # not stderr: left alone
    assert other.added[-1][1]["level"] == "DEBUG"
    other.add(sys.stderr, level="WARNING")  # an explicitly higher level is never lowered
    assert other.added[-1][1]["level"] == "WARNING"


# --- REL-5: health -----------------------------------------------------------------------------------------

GOOD = {"LIVEKIT_URL": "wss://example.livekit.cloud", "LIVEKIT_API_KEY": "APIexample", "LIVEKIT_API_SECRET": "x" * 40}


def test_not_configured_is_healthy_for_a_legacy_only_deploy():
    assert livekit_status({}) == (True, "not_configured")


def test_real_token_signing_proves_the_configuration_offline():
    assert livekit_status(GOOD) == (True, "ok")  # uses pipecat's real generate_session_tokens, no network


def test_partial_or_bad_configuration_is_unhealthy():
    assert livekit_status({**GOOD, "LIVEKIT_API_SECRET": ""}) == (False, "incomplete")
    assert livekit_status({"LIVEKIT_URL": "https://not-a-websocket", "LIVEKIT_API_KEY": "k", "LIVEKIT_API_SECRET": "s"}) == (False, "bad_url")

    def boom(*_a):
        raise ValueError("cannot sign")

    assert livekit_status(GOOD, mint=boom) == (False, "token_mint_failed")


def test_health_report_status_codes_and_no_secrets_in_the_body():
    status, body = health_report({"active": 2, "limit": 8}, GOOD)
    assert status == 200 and body == {"ok": True, "livekit": "ok", "active": 2, "limit": 8}
    status, body = health_report({"active": 0, "limit": 8}, {**GOOD, "LIVEKIT_URL": ""})
    assert status == 503 and body["ok"] is False and body["livekit"] == "incomplete"
    text = str(body)
    assert "APIexample" not in text and "x" * 40 not in text
