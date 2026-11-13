"""Customer memory across sessions (SQLite).

What the customer has told the agent before (name, family, decisions, worries) is
kept per customer id and placed in the prompt when they return. Facts are
extracted by a text model in the background after each completed turn (Muse Spark
on the Meta path, Gemini Flash on Vertex), so the spoken path never waits on it. Nothing is stored unless a customer id is given.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sqlite3
import time
from pathlib import Path
from typing import Any

from loguru import logger

from .textcall import TextCall, meta_text_call

# A customer id is the only thing that proves whose memory a session may read or delete, so it has to
# be an unguessable secret: a UUID or at least 32 hex characters (128 bits). Anything shorter, such as
# 'X' or a short random string, is refused instead of loading someone else's memory.
_CUSTOMER_ID = re.compile(r"^(?:[0-9a-fA-F]{32,64}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$")


def valid_customer_id(customer_id: object) -> bool:
    return isinstance(customer_id, str) and bool(_CUSTOMER_ID.match(customer_id))


def customer_ref(customer_id: str | None) -> str:
    """A short hash for logs; the id itself is a secret and is never logged."""
    return hashlib.sha256((customer_id or "").encode()).hexdigest()[:8]


_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "memory.sqlite"

_EXTRACT_PROMPT = """You maintain a short memory for an insurance advisor about one customer. From the latest exchange, extract durable facts worth remembering next time: name, date of birth, income band, family members and nominees, health disclosures the customer volunteered (never infer), riders or cover they chose or declined, preferences (language, pace), and open questions. Reply ONLY with JSON: {"facts": ["<one short factual sentence>", ...], "summary": "<one sentence on where the customer is in the proposal>"}. Return an empty facts list if nothing new and durable was said. Never store card numbers, Aadhaar, PAN, bank or phone numbers."""


class MemoryStore:
    def __init__(self, path: Path = _DB_PATH):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(path), check_same_thread=False)
        self._conn.execute("CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, summary TEXT, updated_at REAL)")
        self._conn.execute("CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id TEXT, fact TEXT, created_at REAL, UNIQUE(customer_id, fact))")
        self._conn.commit()

    def load(self, customer_id: str, limit: int = 25) -> dict[str, Any]:
        row = self._conn.execute("SELECT summary, updated_at FROM customers WHERE id=?", (customer_id,)).fetchone()
        facts = [r[0] for r in self._conn.execute("SELECT fact FROM facts WHERE customer_id=? ORDER BY created_at DESC LIMIT ?", (customer_id, limit))]
        return {"summary": row[0] if row else "", "updated_at": row[1] if row else None, "facts": list(reversed(facts))}

    def save(self, customer_id: str, facts: list[str], summary: str | None) -> int:
        added = 0
        now = time.time()
        for f in facts:
            f = f.strip()
            if not f or len(f) > 240:
                continue
            try:
                self._conn.execute("INSERT INTO facts (customer_id, fact, created_at) VALUES (?,?,?)", (customer_id, f, now))
                added += 1
            except sqlite3.IntegrityError:
                pass
        if summary:
            self._conn.execute("INSERT INTO customers (id, summary, updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET summary=excluded.summary, updated_at=excluded.updated_at", (customer_id, summary.strip()[:400], now))
        self._conn.commit()
        return added

    def forget(self, customer_id: str) -> None:
        self._conn.execute("DELETE FROM facts WHERE customer_id=?", (customer_id,))
        self._conn.execute("DELETE FROM customers WHERE id=?", (customer_id,))
        self._conn.commit()

    @staticmethod
    def render(memory: dict[str, Any]) -> str:
        if not memory.get("facts") and not memory.get("summary"):
            return ""
        lines = ["CUSTOMER MEMORY (from earlier sessions; use naturally, do not recite):"]
        if memory.get("summary"):
            lines.append(f"- Last time: {memory['summary']}")
        lines += [f"- {f}" for f in memory.get("facts", [])]
        return "\n".join(lines)


class MemoryWriter:
    """Background fact extraction after each completed turn, on whatever text model ``ask`` reaches."""

    def __init__(self, store: MemoryStore, *, ask: TextCall | None = None, api_key: str | None = None, base_url: str | None = None, model: str | None = None):
        self._store = store
        if ask is None:
            if not (api_key and base_url and model):
                raise ValueError("MemoryWriter needs an ask callable or the Meta api_key, base_url and model")
            ask = meta_text_call(api_key=api_key, base_url=base_url, model=model, reasoning_effort="low")
        self._ask = ask
        self._tasks: dict[str, set[asyncio.Task]] = {}
        # Bumped by forget(): an extraction that started before a delete must not save after it.
        self._generation: dict[str, int] = {}

    def schedule(self, customer_id: str | None, user_text: str, assistant_text: str, on_saved=None) -> None:
        if not customer_id or not user_text.strip():
            return
        generation = self._generation.get(customer_id, 0)
        task = asyncio.create_task(self._extract(customer_id, user_text, assistant_text, on_saved, generation))
        bucket = self._tasks.setdefault(customer_id, set())
        bucket.add(task)
        task.add_done_callback(lambda t, b=bucket: b.discard(t))

    def forget(self, customer_id: str) -> None:
        """Delete the customer's memory and make sure nothing in flight can bring it back."""
        self._generation[customer_id] = self._generation.get(customer_id, 0) + 1
        for task in list(self._tasks.get(customer_id, ())):
            task.cancel()
        self._store.forget(customer_id)

    async def _extract(self, customer_id: str, user_text: str, assistant_text: str, on_saved, generation: int = 0) -> None:
        try:
            parsed = await self._call_model(user_text, assistant_text)
            if parsed is None:
                return
            if self._generation.get(customer_id, 0) != generation:
                return  # the customer pressed Forget me while this was running
            facts = [str(f) for f in parsed.get("facts") or [] if isinstance(f, str)]
            added = self._store.save(customer_id, facts, parsed.get("summary") if isinstance(parsed.get("summary"), str) else None)
            if on_saved:
                await on_saved(added, facts, parsed.get("summary"))
        except Exception as e:
            logger.warning(f"[memory] extraction failed: {e}")

    async def _call_model(self, user_text: str, assistant_text: str) -> dict | None:
        """One model call; the parsed {"facts", "summary"} object, or None when the call failed."""
        try:
            raw = await self._ask(_EXTRACT_PROMPT, f"CUSTOMER SAID: {user_text}\nADVISOR REPLIED: {assistant_text}", json=True)
        except Exception as e:
            logger.warning(f"[memory] model call failed: {type(e).__name__}: {str(e)[:200]}")
            return None
        cleaned = re.sub(r"```(?:json)?", "", raw, flags=re.I).replace("```", "").strip()
        s, e = cleaned.find("{"), cleaned.rfind("}")
        return json.loads(cleaned[s : e + 1]) if s >= 0 and e > s else {}
