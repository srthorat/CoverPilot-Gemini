<p align="center"><img src="omni_browse/public/brand/nexasure-logo.png" alt="NexaSure logo" width="360"></p>

# CoverPilot on Google Vertex AI

CoverPilot helps a customer fill in an application by voice and check the document before they sign. This repository is the Google line: the same two agents as the Meta build, running on Gemini models on Google Vertex AI.

- **Filling agent (OmniCB):** a voice agent that reads the form, fills fields on the customer's request, and answers questions about the product. Every action is typed and allow-listed, and a separate judge model checks each applied action; a rejected action is reverted.
- **Integrity Guardian:** a second agent that reads an uploaded document (the customer's own upload, or a bundled sample), checks it against the application and fixed rules, and flags possible issues with page references. It never changes the application. It can load a sample document for the customer on request, and tells them proactively the moment a review finishes instead of leaving them to ask.

Two demo products share this one app and voice pipeline: term life insurance (NexaSure) and a personal loan (Lendara). The lending tile is currently feature-flagged off on the home screen (`LENDING_DEMO_ENABLED` in `InsuranceApp.tsx`) so the live demo shows insurance only; the lending flow, agent prompts and its own e2e suite (the `*-lending.spec.ts` files) are still in the repo and still run.

The insurer (NexaSure), the lender (Lendara), their documents and all people are fictional. Sample documents are marked as such.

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

- `omni_browse/`: the Next.js web app (form, co-browsing, Guardian review, presenter view, admin pages) and a small Node server (`server.mjs`) that proxies the voice-agent offer.
  - `src/app/InsuranceApp.tsx`: the whole customer-facing app — home screen, the 5-step form for both products, the docked transcript/co-browse panel, Guardian, the pause/resume flow.
  - `src/app/api/`: `guardian` (the document review call), `ocr`/`locate-ids`/`sam` (identity-shield pipeline: OCR, box location, segmentation mask), `policy-card` (generated policy-card image), `tts`, `ice-servers` (WebRTC), `vault` (encrypted pause/resume storage), `leads` (session lead capture), `telemetry` (anonymous funnel events), `audit`.
  - `src/lib/vault-store.ts`: zero-knowledge pause/resume — a customer can pause, get a proposal code and a resume key shown only on their screen, and resume on any device with both; the server only ever holds ciphertext (`VAULT_DIR`, default `./data/vault`).
  - `src/lib/leads-store.ts` + `src/lib/telemetry-store.ts`: two separate server-side stores by design. Telemetry is anonymous funnel/event data, no personal data, ever (`TELEMETRY_DIR`). Leads deliberately carries a name/mobile number for any session that pauses, is left mid-application, or otherwise hasn't completed payment, so the business has someone to call (`LEADS_DIR`) — never Aadhaar, PAN or payment details.
  - `src/app/admin/` (funnel view) and `src/app/admin/leads/` (the follow-up list, with each lead's step reached and why it stopped — explicit Pause vs. tab closed/navigated away): both key-gated by `ADMIN_KEY`, 404 if unset.
  - `src/lib/rate-limit.ts`: per-route rate limiting and body-size caps for every API route above.
- `voice-agent-py/`: the Python voice agent on Pipecat with a SmallWebRTC transport.
  - `bot.py`: the pipeline, one per live session.
  - `coverpilot/vertex.py`: the Gemini Live service subclass, tool declarations, the judge, the text-call adapter.
  - `coverpilot/prompt.py`: the system prompts for both agents and both products (step/clause names differ by industry).
  - `coverpilot/langcheck.py`: checks a reply is in the screen's language (Hindi/Marathi/English), with one retry if it drifts.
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
- `ADMIN_KEY`: unset disables both admin pages (404). Set it and pass the same value as `?key=`/`X-Admin-Key` to reach `/admin` and `/admin/leads`.
- `VAULT_DIR`, `TELEMETRY_DIR`, `LEADS_DIR`: where the pause/resume vault, anonymous telemetry, and lead-capture stores persist to disk (each defaults to `./data/<name>`, or `/app/voice-agent-py/data/<name>` when that directory already exists, e.g. in the Docker image).
- `NEXT_PUBLIC_ALLOW_OWN_FILES=true`: lets a customer upload their own document (identity card, policy/loan document) instead of only the bundled samples. A `NEXT_PUBLIC_*` value is read at build time, so pass it as a Docker `--build-arg`, not just in `.env.local`.

`DEBUG_LOOP_WATCHDOG=1` logs any stall of the agent's event loop with the stack that caused it. `DEBUG_LIVE_MESSAGES=1` logs one line per Gemini Live server message. Both are off by default.

## Tests

```bash
cd voice-agent-py && uv run --with pytest python -m pytest -q tests/ --ignore=tests/harness_offline.py --ignore=tests/integration
cd omni_browse && pnpm -s test:unit && npx tsc --noEmit -p .
cd omni_browse && BASE_URL=http://localhost:3004 npx playwright test e2e/acceptance.spec.ts
```

`npx playwright test` picks the right e2e group from the file name passed on the command line (see `playwright.config.ts`); the `-lending` siblings (`acceptance-lending.spec.ts`, `voice-lending.spec.ts`, etc.) are the lending-product equivalents of the file they're named after.

- **Live model, real spend:** `acceptance(-lending).spec.ts` (the main regression suite), `voice(-lending).spec.ts`, `rehearsal(-lending).spec.ts` (the dress-rehearsal script), `language(-lending).spec.ts`, `language-switch.spec.ts`, `speech-hi-mr(-lending).spec.ts` (needs `MODEL_PROVIDER=vertex`), `guardian-rehearsal.spec.ts` (loops the Guardian flow looking for stalls), `capacity.spec.ts`.
- **No live voice session, no live model call** (typing and clicking only, or a direct Vertex call from the test itself for `shield.spec.ts`'s control reader): `segments.spec.ts` (both products' branding), `shield(-lending).spec.ts` (the identity-shield measurement; card generator in `support/tools/id-cards/`), `leads.spec.ts` (session lead capture end to end), `admin.spec.ts` (`/admin` and `/admin/leads`), `a11y.spec.ts` (axe + keyboard-only pass, writes `support/docs/accessibility-report.md`), `crossbrowser.spec.ts`, `mobile.spec.ts` (writes `support/docs/mobile-layout-findings.txt`).

`leads.spec.ts` and `admin.spec.ts` need `ADMIN_KEY` set to the running server's own value, so they can read `/api/leads` directly.

## Deploy

`deploy/deploy.sh <ssh-target> <public-ip-or-hostname> [path/to/.env.local]` ships this repo's working tree (not just what's committed) as a Docker image to a host over SSH — no registry needed. For `MODEL_PROVIDER=vertex`, pass `GCP_SA_KEY=/path/to/service-account.json` and `PLATFORM=linux/arm64` for a Graviton host; `NEXT_PUBLIC_*` values need to be repeated as `BUILD_ARGS="--build-arg NEXT_PUBLIC_...=..."` since `.env.local` is excluded from the build context. See the script's own header for the full option list.

## Known limits

- Gemini Live's input transcription often writes Hindi in Latin script. Replies are in the right language; the transcript shown on the page may not be. The speech check counts the script share and does not gate on it for this provider.
- The Vertex locator for ID-card boxes is `gemini-3.5-flash-lite`. The 3.8 and 3.6 flash models were tried and did worse on this task (one call in three timed out at 60 s on 3.8; 3.6 mixed coordinate scales).
- A periodic WebRTC no-audio disconnect (third-party transport behavior, not this repo's code) usually self-heals via an automatic reconnect, but the backend does not queue or cancel `speak()` instructions sent close together, so one landing on top of that reconnect's replay can merge into one long reply. Open, not fixed — found 26 Nov 2026, documented in project memory, not in a code comment (the specific truncation symptom described there no longer applies after `LiveTurnGuard`'s 40s runaway cap was removed the same week, but the underlying instruction-collision risk is unchanged).
- The identity shield is tuned on fictional cards only. It has not been tested on real documents.
- Nothing here is a regulated insurance or lending product, or advice.

## Repository layout

- `omni_browse/`: web app, server, Playwright tests.
- `voice-agent-py/`: voice agent, Pipecat pipeline, tests.
- `docs/plans/`: the Vertex port plan with decisions and measurements ([phase1-vertex-port.md](docs/plans/phase1-vertex-port.md)), plus design/strategy docs for features at various stages from shipped (lending, session lead capture) to exploratory (platform generalisation, market sizing) — see [docs/plans/README.md](docs/plans/README.md) for which is which.
- `docs/specs/`: approved design specs for recently-built features.
- `support/`: card generator and tools.
- `deploy/`, `docker/`, `Dockerfile`: deployment files, inherited from the Meta line but actively used for this one too (see Deploy above).

## License

See [LICENSE](LICENSE).
