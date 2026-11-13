<p align="center"><img src="omni_browse/public/brand/nexasure-logo.png" alt="NexaSure logo" width="360"></p>

# CoverPilot on Google Vertex AI

CoverPilot helps a customer fill in a term-life insurance application by voice and check the policy before they sign. This repository is the Google line: the same two agents as the Meta build, running on Gemini models on Google Vertex AI.

- **Filling agent (OmniCB):** a voice agent that reads the form, fills fields on the customer's request, and answers questions about the policy. Every action is typed and allow-listed, and a separate judge model checks each applied action; a rejected action is reverted.
- **Integrity Guardian:** a second agent that reads an uploaded policy document, checks it against the application and fixed rules, and flags possible issues with page references. It never changes the application.

The insurer (NexaSure), its policy documents and all people are fictional. Sample documents are marked as such.

## Models

| Role | Model | Where it runs |
|---|---|---|
| Live voice agents (both agents, speech in and out) | `gemini-3.8-live` | `us-central1` (the only region that serves it) |
| Documents, identity-card reading, policy cards, memory, case notes | `gemini-3.5-flash-lite` | `global` |
| Judge (checks each applied action) | `gemini-3.6-flash` | `global` |
| Policy card image | `gemini-3.1-flash-image` | `global` |

Only 3.x models are used. Thinking is off on the request-response calls (`VERTEX_THINKING_BUDGET=0`) and cannot be configured on the Live model for this project.

## Measured on Gemini

These were taken on the local stack with `MODEL_PROVIDER=vertex` (Chrome, fake microphone unless noted). The full write-up is in [docs/plans/phase1-vertex-port.md](docs/plans/phase1-vertex-port.md).

| Measurement | Result |
|---|---|
| Acceptance suite (22 checks, live models, Chromium) | 20 passed, 2 skipped (the two bad-key checks, which need a second instance with an invalid key) |
| Integrity Guardian, sample with seven planted problems (3 runs) | 7 of 7 found every run, each with a page reference, 9 to 10 s from click to result |
| Integrity Guardian, correct sample policy (3 runs) | 0 false findings |
| Identity shield, 14 generated card layouts | 11 clean, 0 leaks; 3 generated payslips refused with a retake message, nothing sent |
| Spoken Hindi and Marathi (synthetic speech played as the microphone) | 9 of 10 answered in the right language in the last run |
| Typed question to first reply audio | median 1.7 s |
| Applied action to judge verdict | median 1.8 s |

The Meta build's measurements are kept in the Meta repository and are not repeated here.

## Architecture

- `omni_browse/`: the Next.js web app (form, co-browsing, Guardian review, presenter view) and a small Node server (`server.mjs`) that proxies the voice-agent offer.
- `voice-agent-py/`: the Python voice agent on Pipecat with a SmallWebRTC transport.
  - `bot.py`: the pipeline, one per live session.
  - `coverpilot/vertex.py`: the Gemini Live service subclass, tool declarations, the judge, the text-call adapter.
  - `coverpilot/processors.py`: action filter, judge hand-off, and the turn guard that ends a reply Gemini Live never completes.
  - `coverpilot/memory.py`, `cases.py`, `textcall.py`: memory extraction and underwriter case notes, provider-neutral.
  - `coverpilot/loopwatch.py`, `netclose.py`, `diag.py`: event-loop diagnostics and the off-loop socket close (see the plan document).

On the Vertex path, Gemini Live does the hearing, turn detection, speech and tool calls. There is no separate speech-to-text, text-to-speech or Smart Turn model on this path.

## Run it locally

You need Python 3.12 with `uv`, Node with `pnpm`, and a Google Cloud service account with the Vertex AI User role.

```bash
cd voice-agent-py && uv sync && cd ..
cd omni_browse && pnpm install && cd ..
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json MODEL_PROVIDER=vertex PORT=3004 ./run-local.sh
```

Open http://localhost:3004. The voice agent listens on port 7860 (`AGENT_PORT`).

Keep the service-account key outside the repository. `omni_browse/.env.local` is git-ignored and is where the settings below go.

## Configuration

Copy `omni_browse/.env.example` to `omni_browse/.env.local` and fill in:

- `MODEL_PROVIDER=vertex` and `NEXT_PUBLIC_MODEL_PROVIDER=vertex` (the second labels the web app; the first selects the server path).
- `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION=global`, `VERTEX_LIVE_LOCATION=us-central1`.
- `VERTEX_MODEL_LIVE`, `VERTEX_MODEL_FLASH`, `VERTEX_MODEL_JUDGE`, `VERTEX_MODEL_IMAGE`, `VERTEX_LIVE_VOICE` (default `Charon`).
- `VERTEX_LIVE_MAX_TOKENS` (default 1500): hard cap on one Live reply, about 45 s of speech.
- `VERTEX_THINKING_BUDGET=0`.
- `AGENT_EVENT_LOOP=auto` (asyncio on macOS, uvloop elsewhere).

`DEBUG_LOOP_WATCHDOG=1` logs any stall of the agent's event loop with the stack that caused it. `DEBUG_LIVE_MESSAGES=1` logs one line per Gemini Live server message. Both are off by default.

## Tests

```bash
cd voice-agent-py && uv run --with pytest python -m pytest -q tests/ --ignore=tests/harness_offline.py --ignore=tests/integration
cd omni_browse && pnpm -s test:unit && npx tsc --noEmit -p .
cd omni_browse && BASE_URL=http://localhost:3004 npx playwright test e2e/acceptance.spec.ts
```

The spoken Hindi and Marathi check is `e2e/speech-hi-mr.spec.ts`. Run it with `MODEL_PROVIDER=vertex` in the environment. The identity-shield check is `e2e/shield.spec.ts`; its card generator is in `support/tools/id-cards/`.

## Known limits

- Gemini Live's input transcription often writes Hindi in Latin script. Replies are in the right language; the transcript shown on the page may not be. The speech check counts the script share and does not gate on it for this provider.
- The Vertex locator for ID-card boxes is `gemini-3.5-flash-lite`. The 3.8 and 3.6 flash models were tried and did worse on this task (one call in three timed out at 60 s on 3.8; 3.6 mixed coordinate scales).
- The Dockerfile and `deploy/` are inherited from the Meta line and have not been rebuilt or deployed for this line.
- The identity shield is tuned on fictional cards only. It has not been tested on real documents.
- Nothing here is a regulated insurance product or advice.

## Repository layout

- `omni_browse/`: web app, server, Playwright tests.
- `voice-agent-py/`: voice agent, Pipecat pipeline, tests.
- `docs/plans/`: the Vertex port plan with decisions and measurements.
- `support/`: card generator and tools.
- `deploy/`, `docker/`, `Dockerfile`: inherited deployment files (see limits).

## License

See [LICENSE](LICENSE).
