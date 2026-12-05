"""Healthy when the web app answers and the voice agent reports healthy on its own /api/health (200).

The agent endpoint proves the LiveKit path is configured (credentials present, a token signs) without spending anything;
it replaced a probe of /api/offer (GET -> 405), which only showed that the legacy route existed (audit REL-5)."""

import os
import sys
import urllib.error
import urllib.request


def status(url: str) -> int | None:
    try:
        return urllib.request.urlopen(url, timeout=3).status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return None


web = f"http://127.0.0.1:{os.environ.get('PORT', '3000')}/api/ice-servers"
agent = f"http://127.0.0.1:{os.environ.get('AGENT_PORT', '7860')}/api/health"
sys.exit(0 if status(web) == 200 and status(agent) == 200 else 1)
