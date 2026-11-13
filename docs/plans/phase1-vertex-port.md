# Phase 1: the Vertex AI port (engineering brief)

Written 12 Nov 2026. Hosted Google models on Vertex AI, one project, one service account. The Meta path stays in the code as a provider so the hackathon build still runs; the default flips to Vertex once credentials exist.

## Decisions

- **Provider switch:** `MODEL_PROVIDER=meta|vertex` (default `meta` until credentials exist; then `vertex`). One switch for the web app and the agent. No silent fallback between providers: a Vertex error is a Vertex error.
- **Credentials:** `GOOGLE_APPLICATION_CREDENTIALS=/path/to/sa.json` (Application Default Credentials), `GOOGLE_CLOUD_PROJECT=<project-id>`, `GOOGLE_CLOUD_LOCATION=<location>` for the text, judge and image models, and `VERTEX_LIVE_LOCATION=<location>` for the Live model, because they are not served from the same place (see below). Never an API key in production. The JSON file lives outside the repo; on the host it goes in `secrets/` next to `.env.local` and is mounted read-only.
- **Location:** Pipecat 1.14's Vertex service documents `global` as the only location serving the Gemini 3 series, with regional endpoints serving the 2.5 series. Decision (12 Nov 2026): `GOOGLE_CLOUD_LOCATION=global` for `gemini-3.8-flash`, `gemini-3.6-flash` and `gemini-3.1-flash-image` (verified with a service account on 12 Nov: JSON replies in 1.3 to 1.7 s, a PNG in 8 s). **The Live model is the exception:** `gemini-3.8-live` is not published on the `global` endpoint (the Live API websocket returns "model not found" there) and is served from `us-central1` and the `us` and `eu` multi-regions per its Vertex model page; `VERTEX_LIVE_LOCATION=us-central1`. Only the latest 3.x series models; the 2.5 series is never used, at any location. The plan's earlier Mumbai-residency claim is withdrawn; residency waits for regional 3.x availability.
- **Model IDs (pinned in env, never a family name):**
  - `VERTEX_MODEL_LIVE=gemini-3.8-live` (both agents' voice; transcripts; tools)
  - `VERTEX_MODEL_FLASH=gemini-3.5-flash-lite` (documents, boxes, extraction; chosen for speed on 12 Nov: 1.3 s on the sample PAN card with correct fields, against 2.9 s for gemini-3.8-flash; switch to `gemini-3.8-flash` if the identity-shield rerun or the long-document extraction shows a quality gap)
  - `VERTEX_MODEL_JUDGE=gemini-3.6-flash` (the independent side: review, judge, second vote)
  - `VERTEX_MODEL_IMAGE=gemini-3.1-flash-image` (policy card)
  - `VERTEX_LIVE_VOICE=Charon` (default voice id; per-persona map later)
  - `VERTEX_LIVE_LOCATION=us-central1` (the Live model's region; the others use `GOOGLE_CLOUD_LOCATION`)
  - `VERTEX_THINKING_BUDGET=0` (every request-response call sends `generationConfig.thinkingConfig.thinkingBudget` with this value; 0 is the fastest and gave clean JSON. Not sent on the Live model: this project is not allowlisted to customise Live thinking, and `gemini-3.8-live-extended-thinking` is not published on Vertex here)

**Latency measured 12 Nov with the service account:** Live setup 0.4 s and first audio 0.78 s on `gemini-3.8-live` (us-central1); JSON replies 1.3 to 1.8 s on `gemini-3.5-flash-lite`, 1.5 to 2.5 s on `gemini-3.6-flash` and `gemini-3.8-flash` with thinking off; PAN-card read 1.3 s on 3.5-flash-lite; image 8 s. The user's rule: choose the fastest model that does the job for each role.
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

## Web app status (12 Nov 2026)

Done, on branch `coverpilot-gemini`, committed locally:

- Provider boundary at `omni_browse/src/lib/provider/` (`types.ts` interface and errors, `meta.ts` the Meta Model API moved verbatim, `vertex.ts` the Vertex AI adapter on `@google/genai` 2.31.0 with `vertexai: true`, `index.ts` the `MODEL_PROVIDER` switch). `src/lib/meta.ts` is a re-export shim. The routes `ocr`, `locate-ids`, `sam`, `policy-card`, `audit`, `guardian` and `guardian-review.ts` call the boundary only; `MODEL_PROVIDER=meta` keeps the same requests, timeouts and error messages.
- Labels: `src/lib/model-labels.ts` (`modelLabel(id)`, `roleLabel(role)`, `runtimeStrip()`) driven by telemetry ids and the build-time `NEXT_PUBLIC_MODEL_PROVIDER`; PresenterPanel and InsuranceApp no longer hard-code model names (comments excepted); the models table on the landing page has a Vertex variant.
- `.env.example` documents `MODEL_PROVIDER`, `NEXT_PUBLIC_MODEL_PROVIDER`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION=global`, `VERTEX_MODEL_{LIVE,FLASH,JUDGE,IMAGE}`, `VERTEX_LIVE_VOICE`, `VERTEX_LIVE_LOCATION=us-central1`, `VERTEX_LIVE_MAX_TOKENS=1500`, `VERTEX_THINKING_BUDGET=0`.
- Decision 12 Nov ("choose fastest"): `VERTEX_MODEL_FLASH` defaults to `gemini-3.5-flash-lite` (1.3 s on the sample PAN with correct fields against 2.9 s for 3.8-flash); the judge stays `gemini-3.6-flash`. `VERTEX_THINKING_BUDGET` (default 0, thinking off) is sent as `thinkingConfig.thinkingBudget` on every text call and never on image generation; the lenient JSON parser stays.
- Tests: 128 web unit tests green (16 new: adapter with a mocked client incl. the thinking budget, provider switch, labels); the unit script now includes `src/lib/provider/*.test.ts`; `tsc` clean; eslint clean on every created file.
- `scripts/vertex-smoke.mjs` run for real (`MODEL_PROVIDER=vertex node --experimental-strip-types scripts/vertex-smoke.mjs`) with the final settings: jsonFromText gemini-3.5-flash-lite 1.7 s; locateRegions (photo on the sample PAN) 1.3 s, one box at 0.95; reviewDocument gemini-3.6-flash 1.5 s; narrate gemini-3.6-flash 3.8 s; generateImage gemini-3.1-flash-image 7.6 s, about 1 MB PNG. (Earlier run on gemini-3.8-flash: 2.3 s and 3.5 s for the first two.)

Differences from the Meta path to know about:

- `locateRegions` on Vertex returns boxes only (no pixel masks): Gemini's masks are PNG probability maps that would need image decoding on the server; the browser's pixelation and the two-of-three agreement use boxes, so the shield works, but the dev-panel "pixel masks" overlay is empty on Vertex.
- Confidence on Vertex is the model's self-estimate asked for in the prompt (SAM returned a measured confidence); the 0.4 filter is kept. The blur thresholds must be re-measured on the 14 cards with Gemini as the reader before own-file uploads are trusted on Vertex.
- The `/api/audit` route's "did not return JSON" message no longer names Wonder; route error messages that named SAM or Muse Spark now say "the locator model" or "region location".
- A `GOOGLE_APPLICATION_CREDENTIALS` exported in the shell shadows the one in `.env.local` (Next.js and the smoke script both let the shell win); the smoke script now prefers `.env.local` for `GOOGLE_*`/`VERTEX_*` and says when it overrides. The first smoke run failed with 403 for exactly this reason (another project's service account was exported in the shell).
- Model ids in telemetry come from `modelVersion` on Vertex and `model` on Meta.

## Voice agent status (12 Nov 2026)

Done, on branch coverpilot-gemini, Meta path unchanged (271 existing tests still pass; 293 with the new ones):

- `MODEL_PROVIDER=vertex` builds one `GeminiLiveVertexLLMService` (`VERTEX_MODEL_LIVE`, served from `VERTEX_LIVE_LOCATION=us-central1`) with no STT, TTS or acknowledgement processor; Silero VAD and Smart Turn stay on the aggregator. The Live session is opened with the model's default generation config: no thinking settings (the project is not allowlisted to customise them) and never the extended-thinking or 2.5 variants.
- Typed actions are function declarations (`apply_actions`, `navigate`, `ui`, `escalate`) plus read-only tools (`get_screen_state`, `search_knowledge`, `search_policy`); the handlers run the same allow-list, step gate, RTVI frames and judge hand-off as the Meta text path (`coverpilot/vertex.py`). A test pins the declarations to the allow-list the prompt documents.
- The judge (`WonderVerifier`) calls `VERTEX_MODEL_JUDGE` on `GOOGLE_CLOUD_LOCATION=global` through google-genai with `thinking_budget=VERTEX_THINKING_BUDGET` (default 0), same prompt and verdict contract; corrections are spoken by the Live model through a note.
- Role switch applies the other agent's prompt, tools and voice to the same Live service and reconnects with the session-resumption handle; language switch stores the new language and prompt for the next connection and tells the model now; the language guard is a monitor on Vertex.
- `tests/vertex_smoke.py` opens a Live session, measures setup and first audio, and runs one judge call.

The 403 seen on the first day was the shell's own `GOOGLE_APPLICATION_CREDENTIALS` (another project's key, exported in `~/.zshrc`) shadowing `.env.local`; with the CoverPilot key exported explicitly every endpoint answers.

## Acceptance suite on Vertex (12 Nov 2026, evening)

Run with `MODEL_PROVIDER=vertex` on the local stack (`PORT=3004 AGENT_PORT=7860 ./run-local.sh`, the service-account key exported) and `BASE_URL=http://localhost:3004 npx playwright test e2e/acceptance.spec.ts`. Best full run: 19 passed, 2 skipped (the two bad-key checks, skipped on Meta too), 1 failed; the fixes below came out of the runs, each verified with the targeted check.

What was wrong and what changed (all on the Vertex path; the Meta path is untouched and its tests still pass):

- Turn detection and barge-in are Gemini Live's server-side VAD now; the local Silero analyzer is gone from the Vertex aggregator (`about` reports `gemini-live-server` for both). Audio streams to the model continuously, the server ends the turn and raises the interruption.
- Typed text and application notes go in as `LLMMessagesAppendFrame` injected at the turn tracker (the user aggregator swallows the frame; `InputTextRawFrame` is realtime input that never completes a turn). The agent waits for the Live session to accept input before appending, and the session is seeded at client-ready with a system-only context (`LLMRunFrame`), so a question typed in the first second after connect is not folded into the connect-time seed and lost.
- The seed also carries memory and the turns before a pause as one application note (`seed_messages`), so Resume session keeps the conversation (AC-21).
- Integrity Guardian typed questions carry the matching pages of the uploaded policy as a note (`typed_text_messages`), and the `user_turn` event lists them, so answers cite the page and the web shows "Looking in your policy: page 4" (AC-05). On voice the model has `search_policy`.
- The screenshot rides inside the Live turn as an inline image (`CoverPilotLiveService._handle_messages_append`; pipecat's append is text-only, and realtime video input was ignored by the model for a typed question) (AC-06).
- Every co-browse typed turn carries the Meta prompt's "CONFIRMATIONS RIGHT NOW" line as a note, so the agent neither re-asks for a pressed Confirm nor forgets an open one (AC-07).
- The Live model gets a tools variant of both prompts (`build_system_prompt(..., tools=True)`: no text action protocol, tools named, "never claim to have changed anything" for the reviewer). It still writes `<<ACTION>>` text actions at times, so those now pass through the same role and step gate as the tools (`VertexToolHandlers.gate_text_action`) and then the judge: the Guardian can only move through the review or navigate, never fill. Before this the reviewer's text action "fill city" was applied unchecked (AC-14).
- A welcome line that arrives after the customer already asked something is dropped (`late_greeting`; the web flags its welcome with `greeting: true`), so the greeting no longer plays over an answer.

Resolved 13 Nov 2026 (morning). The "mic stall" was a misreading of the symptom. Instrumenting the browser (packet counts, track and peer-connection events), the agent's event loop (a watchdog thread, a heartbeat file and the macOS `sample` tool) and every Gemini Live server message showed what actually happens:

- **The root cause: a Live reply that never ends.** In every failing run the model kept streaming reply audio (6 to 7 chunks a second, Hindi answers) for 90 s or more without `turn_complete`. Pipecat ends the bot's turn only on that message, so the output transport kept the bot "speaking", the assistant aggregator deferred every later context push ("Bot is speaking — deferring context frame push"), and the next typed question was never sent to the model. The test timed out, the harness reloaded the page, and the agent saw the peer vanish (thirty seconds of failed ICE consent checks, then the DTLS layer ended the track and closed the connection). Fix: `VERTEX_LIVE_MAX_TOKENS=1500` caps one reply at the model (`max_output_tokens`, about 45 s of audio), and `LiveTurnGuard` (after the Live service) asks the model to stop a reply still streaming after 40 s (an empty client turn with `turn_complete`, the barge-in path) and ends a turn locally when reply audio has stopped for 5 s without `turn_complete`.
- **Two synchronous calls on the event loop**, confirmed by the watchdog's stack dumps: pipecat's Vertex Live service refreshes the OAuth token synchronously in `__init__` (about 0.8 s per new session; every other live session's audio froze for that long when a customer joined), and the judge built a new `genai.Client` per verdict, which loads the CA bundle and a TLS context (0.3 s) each time. Fix: `prepare_live_credentials` loads and refreshes the service-account credentials once per process in a thread and the Live subclass hands them to pipecat; `judge_client` is built once in a thread. The first session also paid about 2 s importing google.genai; the modules are imported at start-up now.
- **Every peer disconnect froze the whole process for about 2 s** (seen on every run as a "2.1 s event loop stall" at "Client disconnected"). A native sample taken during the stall put the loop thread inside the kernel `close(2)` of an ICE UDP socket (716 of 2165 samples under `uv__udp_close`), one second per socket, two sockets. This Mac runs seven endpoint-security network extensions (Defender, GlobalProtect, Netskope, CrowdStrike, BeyondTrust, Workspace ONE), and the content filter settles each flow on close; a fresh socket with no flow closes instantly, so it does not reproduce in isolation. uvloop closes the socket inside a Cython callback with the GIL held, so nothing can run meanwhile. Fix: `coverpilot/netclose.py`; the agent runs uvicorn on asyncio's selector loop on macOS (`AGENT_EVENT_LOOP=asyncio|uvloop|auto`, auto keeps uvloop on Linux) and the datagram transport's socket is closed on a worker thread. Reproduced by killing the browser mid-reply: before, a 2.17 s stall at the disconnect; after, "[net] closing a UDP socket took 1.00s (off the loop)" twice and no stall. The SCTP send path seen in an earlier stack was only the `ConnectionError` being raised for queued transcript deltas, not the block. `tests/test_netclose.py` covers the patch with a 0.4 s synthetic close.
- Diagnostics kept in the repo: `coverpilot/loopwatch.py` (on with `DEBUG_LOOP_WATCHDOG=1`; `DEBUG_LOOP_HEARTBEAT=<file>` for an external sampler, `DEBUG_LOOP_SAMPLE_DIR` for native samples) and `DEBUG_LIVE_MESSAGES=1` (one log line per Gemini Live server message).

Measured on this stack: first audio for a typed question 1.2 to 1.7 s after the turn completes (TTFB in the logs); a judge verdict 1.3 to 2.5 s; a role switch reconnects in about 1.5 s with the resumption handle.



Two more event-loop blockers found by the watchdog on the combined run (13 Nov, afternoon) and fixed:

- The post-session `gc.collect()` (`coverpilot/diag.py`, `schedule_release`) once held the loop for 30 s: the collection finalises the dead session's sockets, and on this Mac each UDP close waits about a second in the kernel's content filter (see the socket-close note above). It now runs on a worker thread; the finalisers release the GIL around their system calls, so the loop keeps ticking.
- Pipecat's default user-turn strategies load a Smart Turn ONNX model for every session (0.3 s on the loop, two inference sessions kept alive) that the Vertex path never uses because Gemini Live detects turns. The Vertex aggregator now passes `ExternalUserTurnStrategies()`.
- A reply that ends without `turn_complete` also left pipecat's Live service marked "responding", so the next reply got no `LLMFullResponseStartFrame`; the action filter then kept the dead reply's state, and when that reply had carried an `<<ACTION>>` marker every later reply's text went into the action buffer and never reached the page (seen as EX-03: the Guardian's grace-period answer was spoken but not shown). `LiveTurnGuard` now resets the service (`reset_live_response`) and pushes `TTSStoppedFrame` then `LLMFullResponseEndFrame`, the pair pipecat sends on a real turn end.
- Reply language on Vertex: the first draft cannot be dropped (the Live model has already spoken it), so a wrong-language answer is shown as it is and the model is asked once to say it again in the customer's language (`say_again_in_language`, one retry per turn, as the Meta path re-runs a wrong draft).
- `e2e/speech-hi-mr.spec.ts`: the "what was heard is mostly Devanagari" gate applies to the Meta path only; Gemini Live's input transcription often romanises Hindi, so on Vertex the check requires that something was heard and that the reply is in the right language, and reports the script share.

## Phase 1 measurements on Vertex (13 Nov 2026, afternoon)

Local stack, `MODEL_PROVIDER=vertex`, service account; Chrome with the fake microphone unless stated.

| Measurement | Vertex result | Meta line (README) |
|---|---|---|
| Guardian planted problems, "sample with issues", application present (3 runs) | **7 of 7** every run, each with a page reference, 8.9 to 10.0 s click to result on gemini-3.6-flash | 7 of 7, about 8.5 s |
| Guardian on the correct sample policy (3 runs) | **0 false findings** every run, 8.5 to 10.5 s | 0 |
| Guardian with no application in the session | 4 of 4 rule-only problems (grace days, suicide exclusion period, refund share, Section 45 period); the other three are comparisons with the application, so they cannot fire | same design |
| Spoken Hindi and Marathi (Google TTS as the microphone, 5 questions each, one run) | 8 of 10 answered in the right language; the 2 Hindi misses are rows where no transcript of the question reached the page (the reply was not judged), see below | 10 of 10, two runs |
| Speech recognition (Gemini Live input transcription) | Hindi word error 13% on the two rows with a transcript; Marathi 0 to 60% (median 33%), one question misheard as a medical topic and refused | Hindi about 1%, Marathi about 34% |
| Typed question to first reply audio (acceptance run, 17 turns) | median 1.7 s, p90 6.1 s (the slow tail is turns with a tool call first) | median first text about 3.1 s |
| Applied action to judge verdict (13 verdicts) | median 1.8 s, p90 3.0 s | Wonder 2 to 4 s |
| Live session setup / first audio (smoke, 12 Nov) | 0.4 s / 0.78 s | n/a |
| Acceptance suite, Chromium | 20 passed, 2 skipped (bad-key instances), 6.7 min | 22 of 22 |
| Identity shield on the 14 generated card layouts, Gemini reader (gemini-3.5-flash-lite as locator and as the independent reader; `support/tools/id-cards/results/gemini.json`) | **No number left readable: 11 clean, 0 leaks**; the 3 generated payslips are refused at the locate step with a retake message (the three answers point at different table rows, so the two-of-three rule declines; nothing is sent). Positive control: the reader reads every number on the unredacted cards. 23 spec checks in 4.9 min | 11 clean, 1 PDF refused, 2 payslips readable but caught by the leak probe |

Shield note: the first Gemini run failed every Aadhaar at "the answers disagreed" because Gemini returns box edges on its native 0 to 1000 scale even when asked for fractions, often for two of the four edges; the Vertex provider now rescales locate boxes (`normaliseLocateBoxes`, `purpose: 'locate'`), no threshold changed. `VERTEX_MODEL_LOCATE` exists for the locator (default flash-lite; 3.8-flash aborted one call in three at 60 s, 3.6-flash also mixes scales).

Memory extraction and case summaries now run on Vertex too (`coverpilot/textcall.py`: one `ask(system, user, json=)` adapter per provider; `vertex_text_call` on the flash model; the Meta adapter keeps the old request).

Spoken-question notes: on the Vertex path the customer's words come from Gemini Live's input transcription, which arrives after the reply has started; in two of five Hindi runs the page showed no transcript at all, so the check could not judge the reply. One spoken Hindi reply was the welcome greeting played after the question (the late-greeting drop keys on typed turns; a spoken turn is only known once its transcription arrives). Both are follow-ups on the transcription path, not on reply language.
