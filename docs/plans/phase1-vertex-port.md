# Phase 1: the Vertex AI port (engineering brief)

Written 12 Nov 2026. Hosted Google models on Vertex AI, one project, one service account. The Meta path stays in the code as a provider so the hackathon build still runs; the default flips to Vertex once credentials exist.

## Decisions

- **Provider switch:** `MODEL_PROVIDER=meta|vertex` (default `meta` until credentials exist; then `vertex`). One switch for the web app and the agent. No silent fallback between providers: a Vertex error is a Vertex error.
- **Credentials:** `GOOGLE_APPLICATION_CREDENTIALS=/path/to/sa.json` (Application Default Credentials), `GOOGLE_CLOUD_PROJECT=<project-id>`, `GOOGLE_CLOUD_LOCATION=<location>` for the text, judge and image models, and `VERTEX_LIVE_LOCATION=<location>` for the Live model, because they are not served from the same place (see below). Never an API key in production. The JSON file lives outside the repo; on the host it goes in `secrets/` next to `.env.local` and is mounted read-only.
- **Location:** Pipecat 1.14's Vertex service documents `global` as the only location serving the Gemini 3 series, with regional endpoints serving the 2.5 series. Decision (12 Nov 2026): `GOOGLE_CLOUD_LOCATION=global` for `gemini-3.8-flash`, `gemini-3.6-flash` and `gemini-3.1-flash-image` (verified with a service account on 12 Nov: JSON replies in 1.3 to 1.7 s, a PNG in 8 s). **The Live model is the exception:** `gemini-3.8-live` is not published on the `global` endpoint (the Live API websocket returns "model not found" there) and is served from `us-central1` and the `us` and `eu` multi-regions per its Vertex model page; `VERTEX_LIVE_LOCATION=us-central1`. Only the latest 3.x series models; the 2.5 series is never used, at any location. The plan's earlier Mumbai-residency claim is withdrawn; residency waits for regional 3.x availability.
- **Model IDs (pinned in env, never a family name):**
  - `VERTEX_MODEL_LIVE=gemini-3.8-live` (both agents' voice; transcripts; tools)
  - `VERTEX_MODEL_FLASH=gemini-3.8-flash` (documents, boxes, extraction)
  - `VERTEX_MODEL_JUDGE=gemini-3.6-flash` (the independent side: review, judge, second vote)
  - `VERTEX_MODEL_IMAGE=gemini-3.1-flash-image` (policy card)
  - `VERTEX_LIVE_VOICE=Charon` (default voice id; per-persona map later)
  - `VERTEX_LIVE_LOCATION=us-central1` (the Live model's region; the others use `GOOGLE_CLOUD_LOCATION`)
- **Clients:** web app `@google/genai` constructed with `{ vertexai: true, project, location }` (reads ADC); agent `google-genai` (the `google` extra of pipecat-ai) and Pipecat's `GeminiLiveVertexLLMService` and `GoogleVertexLLMService`.

## Web app (omni_browse)

A provider boundary at `src/lib/provider/`:

- `index.ts`: `getProvider()` reads `MODEL_PROVIDER` and returns an object implementing the interface below; a `ProviderError` with `status` and a client-safe message (the existing `MetaApiError` becomes a subclass or alias so routes keep their error handling).
- Interface (one method per role the routes use today):
  - `jsonFromText(messages, { effort, temperature, timeoutMs, maxTokens })`: non-streaming, returns `{ data, raw, usage, model }` (today's `sparkJson`).
  - `streamText(messages, opts)`: async iterator of `{ delta }` and `{ usage }` (today's `streamSparkText`).
  - `locateRegions(imageDataUrl, concept)`: returns boxes and optional mask paths with confidence in the shape `sam/route.ts` produces today; on Vertex this is `gemini-3.8-flash` asked for bounding boxes and segmentation masks for the concept, parsed into the same records.
  - `reviewDocument(messages, { timeoutMs })`: the Guardian call, returns `{ data, model, usage }`; on Vertex it runs on the judge model (`VERTEX_MODEL_JUDGE`), never on the same model as `jsonFromText`.
  - `narrate(messages)`: the audit narrative (today `muse-wonder-1.0`); on Vertex the judge model.
  - `generateImage(prompt)`: returns `{ dataUrl }`; on Vertex `gemini-3.1-flash-image`.
- `meta.ts`: the existing code moved behind the interface unchanged.
- `vertex.ts`: the new adapter. JSON replies requested with `responseMimeType: 'application/json'` and the same lenient parse the routes use today; images passed as inline data; timeouts via AbortSignal; usage mapped to `{ promptTokens, completionTokens }`.
- Routes (`ocr`, `locate-ids`, `sam`, `policy-card`, `audit`, `guardian`) and `guardian-review.ts` import from the boundary only. `guardian-review.ts` keeps `GUARDIAN_PROVIDER` for the Meta path (`spark` or `spark-open`) and ignores it on Vertex.
- Telemetry labels: routes return the model id that actually answered; the UI already prints `voiceTelemetry.sparkModel` and friends, so labels follow the ids. Hard-coded strings ("Muse Spark 1.3", "SAM 3.1", "Muse Wonder", "Muse Image") in the presenter panel and InsuranceApp become a small `modelLabel(id)` map so both providers read correctly.
- Tests: unit tests for `vertex.ts` with a mocked client (JSON parse, box parse, image data URL, error mapping), the existing suites unchanged and green, `tsc` and lint on the new files clean. A `scripts/vertex-smoke.mjs` that calls each role once against the real project and prints model id and latency; it is the first thing run when credentials arrive.

## Voice agent (voice-agent-py)

- `pyproject.toml`: add the `google` extra to the pipecat dependency; `uv sync`.
- `config.py`: `Settings` gains `model_provider`, `google_project`, `google_location`, `google_credentials_path`, `vertex_model_live`, `vertex_model_flash`, `vertex_model_judge`, `vertex_live_voice`. On `vertex`, the Meta key is not required.
- `build_processors`: on `vertex`, the pipeline is transport in, `GeminiLiveVertexLLMService` (model `VERTEX_MODEL_LIVE`, voice, system instruction, tools as function declarations, input and output transcription on), transport out. No separate STT or TTS services; the existing Silero VAD and Smart Turn stay on the transport unless measurement shows the model's own detection is better. On `meta`, the current stack is unchanged.
- Typed actions: the action JSON the agent emits today becomes a single function declaration `apply_actions(actions: list)` plus `navigate(step)`, `ui(...)`, `escalate(...)` matching the allow-list in `processors.py`; the function handler runs the same allow-list filter, pushes the same RTVI frames, and returns the browser's result. The screen-state injector sends state as a tool result or a context update instead of a decorated user message. The language guard becomes a monitor (log) on Vertex; the acknowledgement path is skipped on Vertex (the Live model's first audio is fast enough; measure and confirm).
- Mode switch (`modes.py`): on Vertex both agents run on the same Live service; `set_mode` swaps the system instruction, tools and voice, and records the model id for the presenter. The "Guardian needs Spark Open" refusal applies to the Meta path only.
- Wonder judge (`processors.py`): the HTTP call to Meta becomes a provider-aware call; on Vertex it uses `google-genai` with `vertexai=True` against `VERTEX_MODEL_JUDGE`, same system prompt, same refuse-only verdict schema, same timeout.
- Transcripts: the Live service's input and output transcription frames feed the same transcript path the UI reads.
- Tests: `test_mode_switch.py` extended for the Vertex plan; a new `test_provider_config.py` (settings parse, missing credentials refused with a clear message, Meta path unchanged); the existing suites green; `tests/vertex_smoke.py` runnable with credentials.

## What stays provider-independent and must not move

Allow-list and action filter, Wonder's refuse-only semantics, revert, Confirm cards, step gate, identity shield (blur, two-of-three box agreement, leak probe), vault, audit certificate, rate limits, origin checks, logging rules (no transcripts in logs).

## Acceptance for Phase 1

1. `MODEL_PROVIDER=meta`: every existing test passes; the live Meta demo is unaffected.
2. `MODEL_PROVIDER=vertex` with credentials: the smoke scripts return a model id and latency per role; the identity-shield measurement script is rerun on the 14 cards and the thresholds table updated; the Guardian 7-of-7 planted-issue check passes on the judge model; the acceptance suite passes against a local stack on Vertex; first-audio latency and Hindi and Marathi reply quality are measured and written down.
3. No credential or project id in any commit.
