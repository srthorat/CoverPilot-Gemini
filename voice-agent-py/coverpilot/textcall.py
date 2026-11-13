"""One small text call to a model, independent of the provider.

Memory extraction and the underwriter case note each need a single system-plus-user request that returns text.
Both used to speak to the Meta chat-completions API directly; they now take an ``ask`` callable so the Vertex
path can supply the same thing on its flash model (see ``coverpilot.vertex.vertex_text_call``).

    async def ask(system: str, user: str, *, json: bool = False) -> str

The callable returns the model's raw text and raises on any failure (HTTP status, network, timeout); the caller
decides how to report it. Nothing here masks or logs the text: callers mask before asking.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Protocol

import aiohttp


class TextCall(Protocol):
    def __call__(self, system: str, user: str, *, json: bool = False) -> Awaitable[str]: ...


def meta_text_call(*, api_key: str, base_url: str, model: str, reasoning_effort: str = "low", timeout_s: float = 40.0) -> TextCall:
    """The Meta Model API chat completion as a text call (unchanged request shape from before the refactor)."""

    async def ask(system: str, user: str, *, json: bool = False) -> str:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout_s)) as http:
            async with http.post(
                f"{base_url}/chat/completions",
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={
                    "model": model,
                    "temperature": 0,
                    "reasoning_effort": reasoning_effort,
                    "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
                },
            ) as res:
                if res.status != 200:
                    raise RuntimeError(f"Meta API request failed (HTTP {res.status})")
                data = await res.json()
        return ((data.get("choices") or [{}])[0].get("message", {}).get("content", "") or "").strip()

    return ask


TextCallFactory = Callable[[], TextCall]
