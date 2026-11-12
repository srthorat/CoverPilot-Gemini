"""MODEL_PROVIDER: the Meta path needs its key, the Vertex path needs a project and a credential file, and the
defaults are the pinned Google model ids."""

import pytest

from coverpilot.config import PROVIDERS, VERTEX_DEFAULTS, Settings

_META_VARS = ("META_MODEL_API_KEY", "META_API_KEY", "MODEL_PROVIDER", "GOOGLE_CLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION", "VERTEX_LIVE_LOCATION", "VERTEX_MODEL_LIVE", "VERTEX_MODEL_FLASH", "VERTEX_MODEL_JUDGE", "VERTEX_LIVE_VOICE", "VERTEX_THINKING_BUDGET")


@pytest.fixture
def clean_env(monkeypatch):
    for v in _META_VARS:
        monkeypatch.delenv(v, raising=False)
    return monkeypatch


def test_providers_are_meta_and_vertex():
    assert PROVIDERS == ("meta", "vertex")


def test_meta_is_the_default_and_needs_its_key(clean_env):
    with pytest.raises(RuntimeError, match="META_MODEL_API_KEY"):
        Settings.load()
    clean_env.setenv("META_MODEL_API_KEY", "abcdefghijk")
    s = Settings.load()
    assert s.model_provider == "meta" and not s.is_vertex
    assert s.vertex_model_live == VERTEX_DEFAULTS["live"]


def test_unknown_provider_is_refused(clean_env):
    clean_env.setenv("MODEL_PROVIDER", "openai")
    with pytest.raises(RuntimeError, match="MODEL_PROVIDER must be one of meta, vertex"):
        Settings.load()


def test_vertex_needs_project_and_credentials_but_not_the_meta_key(clean_env, tmp_path):
    clean_env.setenv("MODEL_PROVIDER", "vertex")
    with pytest.raises(RuntimeError, match="GOOGLE_CLOUD_PROJECT"):
        Settings.load()
    clean_env.setenv("GOOGLE_CLOUD_PROJECT", "example-project")
    with pytest.raises(RuntimeError, match="GOOGLE_APPLICATION_CREDENTIALS"):
        Settings.load()
    clean_env.setenv("GOOGLE_APPLICATION_CREDENTIALS", str(tmp_path / "missing.json"))
    with pytest.raises(RuntimeError, match="readable file"):
        Settings.load()
    sa = tmp_path / "sa.json"
    sa.write_text("{}")
    clean_env.setenv("GOOGLE_APPLICATION_CREDENTIALS", str(sa))
    s = Settings.load()  # no Meta key set at all
    assert s.is_vertex and s.meta_api_key == ""
    assert s.google_project == "example-project" and s.google_credentials_path == str(sa)


def test_vertex_defaults_and_overrides(clean_env, tmp_path):
    sa = tmp_path / "sa.json"
    sa.write_text("{}")
    clean_env.setenv("MODEL_PROVIDER", "vertex")
    clean_env.setenv("GOOGLE_CLOUD_PROJECT", "example-project")
    clean_env.setenv("GOOGLE_APPLICATION_CREDENTIALS", str(sa))
    s = Settings.load()
    # The judge answers from the global location; the Live model is served from us-central1, not from global.
    assert s.google_location == "global" and s.vertex_live_location == "us-central1"
    assert (s.vertex_model_live, s.vertex_model_flash, s.vertex_model_judge, s.vertex_live_voice) == (
        "gemini-3.8-live", "gemini-3.8-flash", "gemini-3.6-flash", "Charon",
    )
    assert s.vertex_model_live != s.vertex_model_judge  # the judge is never the actor
    assert s.vertex_thinking_budget == 0  # the judge answers without a thinking pass unless VERTEX_THINKING_BUDGET says otherwise
    clean_env.setenv("VERTEX_THINKING_BUDGET", "512")
    assert Settings.load().vertex_thinking_budget == 512
    clean_env.setenv("VERTEX_THINKING_BUDGET", "-5")
    assert Settings.load().vertex_thinking_budget == 0
    clean_env.setenv("VERTEX_LIVE_LOCATION", "us-east4")
    clean_env.setenv("VERTEX_MODEL_JUDGE", "gemini-3.5-flash-lite")
    clean_env.setenv("VERTEX_LIVE_VOICE", "Aoede")
    s = Settings.load()
    assert (s.vertex_live_location, s.vertex_model_judge, s.vertex_live_voice) == ("us-east4", "gemini-3.5-flash-lite", "Aoede")


def test_no_2_5_series_model_anywhere_in_the_defaults():
    for v in VERTEX_DEFAULTS.values():
        assert "2.5" not in v
