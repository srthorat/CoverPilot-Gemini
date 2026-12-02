"""Process-level runtime settings for the voice agent: allowed origins, log level, and the health report.

Plain logic with no server imports (like capacity.py and livekit_guard.py), so each piece is unit-testable.

Why these exist (audit 2 Dec 2026):
- SEC-3: pipecat's runner adds CORSMiddleware(allow_origins=args.allowed_origins or ["*"], allow_credentials=True).
  Starlette answers a credentialed wildcard by reflecting whatever Origin the caller sent, so any site could read
  the agent's responses with the visitor's credentials. An explicit origin list closes that. The browser never needs
  CORS in production: it reaches the agent through the Next.js /voice-agent proxy, same origin.
- PERF-3: pipecat's main() does logger.remove() then logger.add(sys.stderr, level="DEBUG"), so production logged
  every frame at DEBUG (unbounded). The level is now an environment setting, INFO by default.
- REL-5: the container healthcheck probed /api/offer, which says nothing about the LiveKit path.
"""

from __future__ import annotations

import os
import sys
from collections.abc import Callable, Mapping

# The Next.js dev/prod server's usual local addresses. Anything else (a deployed hostname) is added through
# PIPECAT_ALLOWED_ORIGINS or --allowed-origins; both take precedence over this default.
DEFAULT_LOCAL_ORIGINS = (
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:3004",
    "http://127.0.0.1:3004",
)

LOG_LEVELS = ("TRACE", "DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL")
DEFAULT_LOG_LEVEL = "INFO"


def default_allowed_origins_value() -> str:
    return ",".join(DEFAULT_LOCAL_ORIGINS)


def ensure_allowed_origins(env: dict | None = None) -> str:
    """Set PIPECAT_ALLOWED_ORIGINS to the local default unless the operator already set it. Returns the value in
    force. pipecat reads this variable as the default of --allowed-origins, which an explicit flag still overrides."""
    target = env if env is not None else os.environ
    if not target.get("PIPECAT_ALLOWED_ORIGINS", "").strip():
        target["PIPECAT_ALLOWED_ORIGINS"] = default_allowed_origins_value()
    return target["PIPECAT_ALLOWED_ORIGINS"]


def resolve_log_level(env: Mapping[str, str] | None = None) -> str:
    raw = (env if env is not None else os.environ).get("COVERPILOT_LOG_LEVEL", "").strip().upper()
    return raw if raw in LOG_LEVELS else DEFAULT_LOG_LEVEL


def install_log_level_override(logger, env: Mapping[str, str] | None = None, stream=None) -> str:
    """Make the stderr handler pipecat's main() adds use COVERPILOT_LOG_LEVEL instead of its hard-coded DEBUG.

    Pipecat replaces the handlers after bot.py's own setup runs, so setting a level beforehand is lost. This wraps
    logger.add: a stderr handler requested at DEBUG or TRACE is added at the configured level. DEBUG (or TRACE) in
    the environment leaves pipecat's choice alone, which is the opt-in for full verbosity. Returns the level."""
    level = resolve_log_level(env)
    stderr = stream if stream is not None else sys.stderr
    original_add = logger.add

    def add(sink, *args, **kwargs):
        if sink is stderr and str(kwargs.get("level", "")).upper() in ("DEBUG", "TRACE") and level not in ("DEBUG", "TRACE"):
            kwargs["level"] = level
        return original_add(sink, *args, **kwargs)

    logger.add = add
    return level


def livekit_status(env: Mapping[str, str] | None = None, mint: Callable[[str, str, str, str], tuple[str, str]] | None = None) -> tuple[bool, str]:
    """Is the LiveKit path usable, proven offline: all three settings present and a token can be signed. Spends
    nothing and makes no network call.

    ("not_configured") with ok=True when none are set: a deploy that only uses the legacy transport is healthy."""
    source = env if env is not None else os.environ
    url, key, secret = (source.get(k, "").strip() for k in ("LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"))
    if not (url or key or secret):
        return True, "not_configured"
    if not (url and key and secret):
        return False, "incomplete"
    if not url.startswith(("wss://", "ws://")):
        return False, "bad_url"
    try:
        if mint is None:
            from pipecat.runner.livekit import generate_session_tokens as mint  # noqa: PLC0415
        mint("health-check", "health-check", key, secret)
    except Exception:
        return False, "token_mint_failed"
    return True, "ok"


def health_report(cap_status: dict, env: Mapping[str, str] | None = None, mint=None) -> tuple[int, dict]:
    """(HTTP status, JSON body) for GET /api/health. Small and cheap: no secrets, no network."""
    ok, livekit = livekit_status(env, mint)
    return (200 if ok else 503), {
        "ok": ok,
        "livekit": livekit,
        "active": cap_status.get("active"),
        "limit": cap_status.get("limit"),
    }
