"""Guards for POST /api/livekit/connect: who may start a session, and how long an unjoined one may live.

Plain logic with no pipecat or LiveKit imports, so it is testable without a server (like capacity.py).

- ClientLimiter: per-client rate and concurrency limit. The route is anonymous and each call starts a paid Gemini
  Live session and a LiveKit room, so one caller must not be able to fill MAX_SESSIONS (audit SEC-1, REL-1).
- run_until_done_or_unjoined: the bot starts when the POST arrives, before any browser has joined. If nobody joins
  within the deadline the bot is cancelled so its capacity slot, room and model session are released (audit REL-1).
"""

from __future__ import annotations

import asyncio
import os
import time
from collections import deque
from collections.abc import Awaitable, Callable, Mapping

DEFAULT_JOIN_DEADLINE_S = 30.0
DEFAULT_PER_MINUTE = 6
DEFAULT_MAX_CONCURRENT = 3
WINDOW_S = 60.0


class SessionBusy(Exception):
    """The agent is at MAX_SESSIONS. Distinct from other failures so a real fault is never reported as 'busy'."""


class RateLimited(Exception):
    def __init__(self, retry_after: int) -> None:
        super().__init__(f"too many sessions from this client; retry in {retry_after}s")
        self.retry_after = retry_after


def _int_env(name: str, default: int, env: Mapping[str, str] | None = None) -> int:
    raw = (env if env is not None else os.environ).get(name, "")
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def join_deadline_from_env(env: Mapping[str, str] | None = None) -> float:
    return float(_int_env("LIVEKIT_JOIN_DEADLINE_S", int(DEFAULT_JOIN_DEADLINE_S), env))


def client_key(headers: Mapping[str, str], peer: str | None) -> str:
    """The caller's address. The first X-Forwarded-For entry is the one Caddy stamped (it overwrites a client-sent
    header); the socket peer is the fallback for a direct connection."""
    forwarded = headers.get("x-forwarded-for", "")
    first = forwarded.split(",")[0].strip()
    return first or peer or "unknown"


class ClientLimiter:
    """At most `per_minute` new sessions per client per minute, and `max_concurrent` live at once."""

    def __init__(
        self,
        per_minute: int = DEFAULT_PER_MINUTE,
        max_concurrent: int = DEFAULT_MAX_CONCURRENT,
        *,
        now: Callable[[], float] = time.monotonic,
    ) -> None:
        self.per_minute = per_minute
        self.max_concurrent = max_concurrent
        self._now = now
        self._starts: dict[str, deque[float]] = {}
        self._live: dict[str, set[str]] = {}

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "ClientLimiter":
        return cls(
            _int_env("LIVEKIT_CONNECT_PER_MIN", DEFAULT_PER_MINUTE, env),
            _int_env("LIVEKIT_CONNECT_MAX_PER_CLIENT", DEFAULT_MAX_CONCURRENT, env),
        )

    def admit(self, client: str, session: str) -> None:
        """Reserve a session for `client` or raise RateLimited. Call release(client, session) when it ends."""
        now = self._now()
        starts = self._starts.setdefault(client, deque())
        while starts and now - starts[0] >= WINDOW_S:
            starts.popleft()
        live = self._live.setdefault(client, set())
        if len(live) >= self.max_concurrent:
            raise RateLimited(retry_after=15)
        if len(starts) >= self.per_minute:
            raise RateLimited(retry_after=max(1, int(WINDOW_S - (now - starts[0])) + 1))
        starts.append(now)
        live.add(session)

    def release(self, client: str, session: str) -> None:
        live = self._live.get(client)
        if live is not None:
            live.discard(session)
            if not live and not self._starts.get(client):
                self._live.pop(client, None)
                self._starts.pop(client, None)


async def run_until_done_or_unjoined(work: Awaitable, joined: asyncio.Event, deadline_s: float) -> str:
    """Await `work`; cancel it if `joined` is not set within `deadline_s`.

    Returns "done" when the work finished by itself (or a normal exception propagates), and "no_join" when the
    deadline cancelled it. A cancellation of the caller itself still propagates."""
    task = asyncio.ensure_future(work)
    expired = False

    async def watch() -> None:
        nonlocal expired
        try:
            await asyncio.wait_for(joined.wait(), deadline_s)
        except asyncio.TimeoutError:
            expired = True
            task.cancel()

    watcher = asyncio.get_running_loop().create_task(watch())
    try:
        await task
        return "done"
    except asyncio.CancelledError:
        if expired:
            return "no_join"
        raise
    finally:
        watcher.cancel()
