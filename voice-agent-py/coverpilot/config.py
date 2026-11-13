"""Environment configuration.

Reads voice-agent-py/.env first, then falls back to ../omni_browse/.env.local so the
Python service shares the same keys as the Next.js app.

MODEL_PROVIDER picks the model layer: "meta" (the hackathon build: Meta Model API plus
Google Cloud TTS) or "vertex" (Google Vertex AI: Gemini Live for the voice loop, a
second Gemini model as the judge). There is no fallback between the two.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

_HERE = Path(__file__).resolve().parent.parent
load_dotenv(_HERE / ".env", override=False)
load_dotenv(_HERE.parent / "omni_browse" / ".env.local", override=False)


def _real(value: str | None) -> str:
    """A value copied unchanged from .env.example ("<workspace>--<app>", "<modal-token-id>...") counts as unset."""
    v = (value or "").strip()
    return "" if "<" in v else v


PROVIDERS = ("meta", "vertex")

# Google model ids, pinned (never a bare family name). See docs/plans/phase1-vertex-port.md.
VERTEX_DEFAULTS = {
    "live": "gemini-3.8-live",  # both agents' voice: hears, speaks, transcribes, calls the typed actions as tools
    "flash": "gemini-3.8-flash",  # server-side document work (used by the web app; kept here for the smoke test)
    "judge": "gemini-3.6-flash",  # the independent side: verifies every action, a different model from the actor
    "voice": "Charon",
}


@dataclass(frozen=True)
class Settings:
    meta_api_key: str
    meta_base_url: str
    meta_asr_url: str
    spark_model: str
    transcribe_model: str
    wonder_model: str
    reasoning_effort: str
    google_tts_api_key: str
    guardian_base_url: str = ""  # Muse Spark Open (Modal): the model behind the Integrity Guardian
    guardian_api_key: str = ""
    guardian_model: str = "meta-models/muse-spark-open-1026"
    guardian_provider: str = "spark-open"  # GUARDIAN_PROVIDER: "spark-open" (default) or "spark"; same switch as the web review
    model_provider: str = "meta"  # MODEL_PROVIDER: "meta" or "vertex"
    google_project: str = ""  # GOOGLE_CLOUD_PROJECT
    google_location: str = "global"  # GOOGLE_CLOUD_LOCATION: the judge model (gemini-3.6-flash) answers from here
    vertex_live_location: str = "us-central1"  # VERTEX_LIVE_LOCATION: gemini-3.8-live is served from us-central1, not from global
    google_credentials_path: str = ""  # GOOGLE_APPLICATION_CREDENTIALS: a service-account JSON file outside the repo
    vertex_model_live: str = VERTEX_DEFAULTS["live"]
    vertex_model_flash: str = VERTEX_DEFAULTS["flash"]
    vertex_model_judge: str = VERTEX_DEFAULTS["judge"]
    vertex_live_voice: str = VERTEX_DEFAULTS["voice"]
    vertex_live_max_tokens: int = 1500  # VERTEX_LIVE_MAX_TOKENS: hard cap on one Live reply (about 45 s of audio); the prompt asks for 35 words
    vertex_thinking_budget: int = 0  # VERTEX_THINKING_BUDGET for the judge call; 0 = answer without a thinking pass (fastest). Never sent to the Live session.

    @property
    def is_vertex(self) -> bool:
        return self.model_provider == "vertex"

    @staticmethod
    def load() -> "Settings":
        provider = (os.getenv("MODEL_PROVIDER") or "meta").strip().lower()
        if provider not in PROVIDERS:
            raise RuntimeError(f"MODEL_PROVIDER must be one of {', '.join(PROVIDERS)} (got {provider!r})")
        key = os.getenv("META_MODEL_API_KEY") or os.getenv("META_API_KEY") or ""
        if provider == "meta" and len(key) < 6:
            raise RuntimeError("META_MODEL_API_KEY is not configured")
        project = (os.getenv("GOOGLE_CLOUD_PROJECT") or "").strip()
        credentials_path = (os.getenv("GOOGLE_APPLICATION_CREDENTIALS") or "").strip()
        if provider == "vertex":
            if not project:
                raise RuntimeError("MODEL_PROVIDER=vertex needs GOOGLE_CLOUD_PROJECT (the Google Cloud project id)")
            if not credentials_path:
                raise RuntimeError("MODEL_PROVIDER=vertex needs GOOGLE_APPLICATION_CREDENTIALS (path to the service-account JSON file)")
            if not Path(credentials_path).is_file():
                raise RuntimeError("GOOGLE_APPLICATION_CREDENTIALS does not point to a readable file")
        return Settings(
            meta_api_key=key,
            meta_base_url=(os.getenv("META_MODEL_BASE_URL") or "https://api.meta.ai/v1").rstrip("/"),
            meta_asr_url=os.getenv("META_ASR_REALTIME_URL") or "wss://api.meta.ai/v1/asr/realtime",
            spark_model=os.getenv("META_MODEL_SPARK") or os.getenv("META_MODEL_NAME") or "muse-spark-1.3",
            transcribe_model=os.getenv("META_MODEL_VOICE_TRANSCRIBE") or "muse-voice-transcribe-1.0",
            wonder_model=os.getenv("META_MODEL_WONDER") or "muse-wonder-1.0",
            reasoning_effort=os.getenv("META_REASONING_EFFORT") or "low",
            google_tts_api_key=os.getenv("GOOGLE_TTS_API_KEY") or "",
            guardian_base_url=_real(os.getenv("GUARDIAN_OPEN_BASE_URL")).rstrip("/"),
            guardian_api_key=_real(os.getenv("GUARDIAN_OPEN_API_KEY")),
            guardian_model=(os.getenv("GUARDIAN_OPEN_MODEL") or "meta-models/muse-spark-open-1026").strip(),
            guardian_provider=(os.getenv("GUARDIAN_PROVIDER") or "spark-open").strip().lower(),
            model_provider=provider,
            google_project=project,
            google_location=(os.getenv("GOOGLE_CLOUD_LOCATION") or "global").strip() or "global",
            vertex_live_location=(os.getenv("VERTEX_LIVE_LOCATION") or "us-central1").strip() or "us-central1",
            google_credentials_path=credentials_path,
            vertex_model_live=(os.getenv("VERTEX_MODEL_LIVE") or VERTEX_DEFAULTS["live"]).strip(),
            vertex_model_flash=(os.getenv("VERTEX_MODEL_FLASH") or VERTEX_DEFAULTS["flash"]).strip(),
            vertex_model_judge=(os.getenv("VERTEX_MODEL_JUDGE") or VERTEX_DEFAULTS["judge"]).strip(),
            vertex_live_voice=(os.getenv("VERTEX_LIVE_VOICE") or VERTEX_DEFAULTS["voice"]).strip(),
            vertex_live_max_tokens=max(200, int(os.getenv("VERTEX_LIVE_MAX_TOKENS") or 1500)),
            vertex_thinking_budget=max(0, int(os.getenv("VERTEX_THINKING_BUDGET") or 0)),
        )
