"""Live check of the Vertex path with real credentials. Prints the model id, the Live setup time, the time to the
first audio of a spoken turn, and one judge call's latency; nothing else (no transcripts, no ids).

  MODEL_PROVIDER=vertex uv run python tests/vertex_smoke.py
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from coverpilot.config import Settings  # noqa: E402  (loads .env and ../omni_browse/.env.local)


def _settings() -> Settings:
    if (os.getenv("MODEL_PROVIDER") or "").lower() != "vertex":
        print("MODEL_PROVIDER is not 'vertex': set MODEL_PROVIDER=vertex in your shell to run the Vertex smoke test")
        sys.exit(2)
    try:
        return Settings.load()
    except RuntimeError as e:
        print(f"not configured: {e}")
        sys.exit(2)


async def live_turn(settings: Settings) -> tuple[float, float]:
    """Open a Live session, send one text turn, measure setup and time to first audio."""
    from google import genai
    from google.genai import types

    client = genai.Client(vertexai=True, project=settings.google_project, location=settings.vertex_live_location)
    config = types.LiveConnectConfig(
        response_modalities=["AUDIO"],
        speech_config=types.SpeechConfig(voice_config=types.VoiceConfig(prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=settings.vertex_live_voice))),
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
        system_instruction="You are a voice assistant for an insurance application. Answer in one short sentence.",
    )
    t0 = time.time()
    async with client.aio.live.connect(model=settings.vertex_model_live, config=config) as session:
        setup_s = time.time() - t0
        t1 = time.time()
        await session.send_client_content(turns=[{"role": "user", "parts": [{"text": "Say hello in one short sentence."}]}], turn_complete=True)
        await session.send_realtime_input(text=" ")  # Gemini 3.x runs inference only after a realtime input
        first_audio = None
        async for msg in session.receive():
            sc = msg.server_content
            if sc and sc.model_turn:
                for part in sc.model_turn.parts or []:
                    if getattr(part, "inline_data", None) and first_audio is None:
                        first_audio = time.time() - t1
            if sc and sc.turn_complete:
                break
            if first_audio is not None and time.time() - t1 > 5:
                break
        return setup_s, first_audio if first_audio is not None else float("nan")


async def judge_once(settings: Settings) -> tuple[float, str]:
    from coverpilot.vertex import vertex_judge

    t0 = time.time()
    raw, _usage = await vertex_judge(
        settings,
        user_turns=["my annual income is twelve lakh"],
        screen_state={"activeStep": 1},
        actions=[{"type": "fill", "field": "annualIncome", "value": "1200000"}],
    )
    verdict = json.loads(raw).get("verdict", "?") if raw.strip().startswith("{") else "?"
    return time.time() - t0, verdict


async def main() -> None:
    settings = _settings()
    setup_s, first_audio = await live_turn(settings)
    judge_s, verdict = await judge_once(settings)
    print(f"live model: {settings.vertex_model_live} ({settings.vertex_live_location})  setup {setup_s:.2f} s  first audio {first_audio:.2f} s")
    print(f"judge model: {settings.vertex_model_judge} ({settings.google_location})  one verdict in {judge_s:.2f} s  verdict={verdict}")


if __name__ == "__main__":
    asyncio.run(main())
