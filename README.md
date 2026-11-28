<p align="center"><img src="omni_browse/public/brand/nexasure-logo.png" alt="NexaSure logo" width="360"></p>

# CoverPilot on Google Vertex AI

Buying term-life cover in India means a long form, identity documents that get photographed and forwarded, and a policy that most people sign without reading. CoverPilot is built for that customer: they talk and the form fills itself in English, Hindi or Marathi; their ID numbers never leave the browser; and a second, independent agent reads the proposed document back to them, page by page, before they sign.

This repository is the Google line: the same product as the Meta hackathon build, running on Gemini models on Google Vertex AI, with a second demo product (a personal loan) and session-level lead follow-up added on top.

**The gap it is built for:** 84% of insurance leads abandon a quote early (Earnix, 2026) · 91% of consumers accept terms without reading them (Deloitte) · households lack about 56% of the life cover they need (Swiss Re Institute, 2024) · in India, death claims worth about ₹976 crore were denied in one year (IRDAI Annual Report FY 2024-25).

**Two voice agents on one Gemini-powered runtime: one fills the form with the customer, the other checks the document before they sign.**
*A verifiable agent: every action is typed and allow-listed, a second Gemini model checks each one and a rejected one is reverted, deterministic code does the comparisons the model must not, and the browser confirms what actually changed.*

- **Live demo:** [coverpilot.veloxpro.in](https://coverpilot.veloxpro.in) (Chrome, microphone; bundled sample documents, or your own ID image and policy/loan document)
- **Presenter / debug view:** [coverpilot.veloxpro.in/presenter](https://coverpilot.veloxpro.in/presenter) (the same app plus a live panel of the agent's internals: model calls and latency, knowledge-base chunks, turn timeline, Guardian verdicts, customer memory)
- **Admin funnel:** [coverpilot.veloxpro.in/admin](https://coverpilot.veloxpro.in/admin) (key-gated by `ADMIN_KEY`, no personal data) — commercially, this is the instrument for the 84%-abandonment stat above: it shows which step customers actually leave at on *this* funnel, not an industry average, with a plain-English callout naming the single biggest step-to-step drop-off so a product team knows which screen to fix first.
- **Admin leads:** [coverpilot.veloxpro.in/admin/leads](https://coverpilot.veloxpro.in/admin/leads) (key-gated, same `ADMIN_KEY`) — every session that gave a name or mobile number and then paused or left unpaid, each scored low/medium/high likelihood to convert from engagement signals (step reached, Guardian reviewed, a document scanned, came back after pausing), with the reasons behind the score and what that session did. Commercially, this is the follow-up call list a sales or retention team would actually use: who to call first, and what already happened on their session.

> **Everything here is a demo.** The insurer (NexaSure), the lender (Lendara), their documents, policy/loan numbers and all people are fictional. Sample documents are marked as such, the e-signature is a typed name and the payment moves no money. Nothing in this project is an offer of insurance or credit, tax advice or medical advice. The lending product is feature-flagged off on the live demo's home screen (see [What it does](#what-it-does)).

## Contents

1. [The problem, and how CoverPilot solves it](#the-problem-and-how-coverpilot-solves-it)
2. [What it does](#what-it-does)
3. [Measured](#measured)
4. [Architecture](#architecture)
5. [Gemini models and what each one does](#gemini-models-and-what-each-one-does)
6. [A verifiable agent, not a chatbot with RAG](#a-verifiable-agent-not-a-chatbot-with-rag)
7. [Privacy: what leaves the browser](#privacy-what-leaves-the-browser)
8. [Tech stack](#tech-stack)
9. [Repository layout](#repository-layout)
10. [Run it](#run-it)
11. [Configuration](#configuration)
12. [Deploy to a public host](#deploy-to-a-public-host)
13. [Testing](#testing)
14. [Known limits](#known-limits)
15. [Other uses and future work](#other-uses-and-future-work)

## The problem, and how CoverPilot solves it

| The problem today | What CoverPilot does about it |
|---|---|
| Long insurance/loan forms make customers drop off; a term-life proposal is 5 steps and 14 fields before riders and nominees. | **OmniCB Agent fills it together with the customer, by voice**, in English, Hindi or Marathi. Documents fill the fields; the customer confirms. |
| Typing errors, and mismatches between the identity documents and the application, are found at claim time, when it is too late. | Every value from a document is compared with what was typed; a difference becomes a **Keep mine / Use the document's** card, and the application check at step 5 lists what is still open. |
| Customers sign documents they have not read: exclusions, waiting periods, a wrong nominee, a premium or rate that differs from the quote. | **Integrity Guardian reads the whole proposed document**, compares it with the application and with fixed rules, cites the page for every finding, answers questions by voice, and suggests what to ask the insurer or lender. It never changes the application and never says whether a claim would be paid. |
| A customer who pauses, or leaves mid-application without paying, is usually just gone. | **Session lead capture** records a name/mobile for any such session (never Aadhaar, PAN or payment details), with the step reached and why it stopped, so the business has someone to call back. |

The loop is: **build the application → get the proposed document → review it independently → fix what it finds → review again.**

## What it does

**OmniCB Agent (co-browsing).** The customer accepts a live session and speaks. A visible second cursor glides to each field, the agent fills it, and the browser confirms the value actually changed. Every material answer the agent enters (income, smoking status, nominees) waits for the customer's **Confirm or Undo** click; a spoken yes does not count. A step can only be left when it is valid, and the server drops any agent navigation that would skip an incomplete step. A second model (the judge) verifies each applied action and a rejected one is reverted. The agent never signs, pays or submits.

**Integrity Guardian (document review).** A separate agent with its own prompt, knowledge base and voice. The document is read and masked **in the browser** (Aadhaar, PAN, mobile, account and email patterns get black bars before the text is used anywhere). One model call returns the sections, coverage/terms, exclusions, the facts the document states and questions to put to the insurer or lender, each with a page. Plain code then compares those facts with the application and with fixed rules (grace period, suicide clause, free-look, Section 45, nomination for insurance; prepayment, penal charges, cooling-off for lending). It can load a bundled sample document for the customer on voice request, and tells them proactively the moment an asynchronous review finishes instead of leaving them to ask. The customer walks through the sections by voice, asks anything, and gets a downloadable readiness report.

| Capability | Detail |
|---|---|
| Live regional voice | Gemini Live does hearing, turn detection, speech and tool calls directly — no separate speech-to-text, text-to-speech or turn-detection model on this path. Replies in the customer's language; switching language mid-session keeps the step: the agent says, in the new language, which step the customer is on, and field guidance is replayed only for a field on that step. |
| Dual-cursor co-browsing | Typed, allow-listed actions (`fill`, `select`, `ladder`, `cover`, `nominate`, `navigate`, `ui`, `escalate`); the customer can pause sharing or revoke control at any time. |
| Documents never overwrite typed answers | A scanned card fills only empty fields; a difference becomes a discrepancy card. |
| Blur-first identity shield | The sharp card never leaves the page. Blurred copies are sent for box location and segmentation; the browser pixelates those regions and only the redacted image is read. Aadhaar and PAN numbers are never returned; the customer types them. |
| Two demo products, one pipeline | Term life insurance (NexaSure) and a personal loan (Lendara) share the app and voice agent; step names, clause lists and knowledge bases differ by industry. The lending tile is feature-flagged off on the live demo's home screen (`LENDING_DEMO_ENABLED` in `InsuranceApp.tsx`) — the flow, prompts and its own e2e suite (the `*-lending.spec.ts` files) are still in the repo and still run. |
| Benefit ladders, nominees, MWPA | Critical-illness tiers, accidental death options, waiver of premium, hospital cash; up to four nominees, minor appointee, Married Women's Property Act trust (insurance). |
| Statutory terms drawer | Insurance: 9 clauses (Section 45, grace, free-look, suicide, disclosure, critical-illness periods, digital claims, revival, nomination/MWPA). Lending: 8 (no prepayment charge, penal charges, cooling-off, Key Facts Statement, accurate disclosure, EMI protection, grievance redressal, default conduct) — the agent opens and highlights the right one for the industry while explaining. |
| Pause and resume, also on another device | A `NXP-` code plus a resume key shown once; the proposal is encrypted in the browser and the server stores ciphertext only. |
| Session lead capture | Any session that pauses, is left mid-application, or otherwise hasn't paid gets a follow-up row (name/mobile, step reached, why it stopped — explicit Pause vs. tab closed/navigated away), scored low/medium/high likelihood to convert purely from engagement signals — step reached, Guardian reviewed, document scanned, came back after pausing. The score itself never reads conversation text; the transcript panel below is a separate, explicit admin feature. |
| Outbound lead workflow | A lightweight calling workflow on each lead row, not a CRM: call status (pending/contacted/call back — "converted" is read from the real payment status, not settable), who it's assigned to, free-text follow-up notes, a status filter, and a CSV export of the filtered list for an outbound team — every export leaves an audit-log entry (timestamp, row count, requester). |
| Admin dashboards | `/admin`: an anonymous funnel view (sessions per step, event counts, language switches, a plain-English callout naming the biggest step-to-step drop-off, and a per-session summary expandable into every step reached, the session's own masked transcript, and an on-demand sentiment rating — no personal data, since a session here need not be a lead). `/admin/leads`: the follow-up list and workflow above, each row expandable into its likelihood score's reasons, session timeline, and the same masked conversation transcript (see [Privacy](#privacy-what-leaves-the-browser)). Both key-gated (`ADMIN_KEY`), 404 if unset. |
| Knowledge bases from sources | Passages per role written from regulatory circulars and statute, with a sources list and an explicit "unverified" list in `voice-agent-py/knowledge/`. |
| Underwriter hand-off | Medical or override questions get a boundary answer and become a case (identity numbers masked) on the presenter panel. |
| Presenter panel | Live transcript, per-turn latency, which model answered, calls and tokens per model, Guardian progress. |
| Tax estimate, audit certificate, policy/loan card | Illustrative old-regime estimate (not advice); an audit certificate narrated by the judge model; a generated summary card. |
| Safe for a public link | Rate limits, origin checks and size caps on every API route; model output rebuilt through shape validators; no key ever reaches the browser; the voice agent refuses a concurrent session past its configured cap with a clear "busy" message. |

## Measured

### The Vertex port (12 Nov 2026, local stack, service-account credentials)

Full write-up in [docs/plans/phase1-vertex-port.md](docs/plans/phase1-vertex-port.md).

| Measurement | Result |
|---|---|
| Acceptance suite (22 checks, live models, Chromium) | 20 passed, 2 skipped (the two bad-key checks, which need a second instance with an invalid key) |
| Integrity Guardian, sample with seven planted problems (3 runs) | 7 of 7 found every run, each with a page reference, 9 to 10 s from click to result |
| Integrity Guardian, correct sample policy (3 runs) | 0 false findings |
| Identity shield, 14 generated card layouts | 11 clean, 0 leaks; 3 generated payslips refused with a retake message, nothing sent |
| Spoken Hindi and Marathi (synthetic speech played as the microphone) | 9 of 10 answered in the right language in the last run |
| Typed question to first reply audio | median 1.7 s |
| Applied action to judge verdict | median 1.8 s |

### Verified again against the live deployment (27 Nov 2026)

After the lending/lead-capture/Guardian-proactive-review work below, re-run against [coverpilot.veloxpro.in](https://coverpilot.veloxpro.in):

| Check | Result |
|---|---|
| Identity shield, 23 checks (edge cases, bundled samples, generated bilingual/rotated/low- and high-resolution/phone/PDF cards) | 23 of 23 passed, 0 leaks |
| Session lead capture end to end (pause, cross-device resume, payment, tab-close) | passed |
| Admin pages (`/admin`, `/admin/leads`): key-gate, cross-navigation, step/why-left columns | passed |
| Accessibility (axe-core WCAG 2.0/2.1 A and AA across every scanned screen, plus a keyboard-only pass) | 0 serious or critical violations |

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (Next.js client)"]
    UI["Application form, Integrity Guardian view,<br/>presenter panel, admin pages"]
    LOCAL["On the device only:<br/>pdf.js text, ID masking, blur copies,<br/>pixelation, draft PDF, resume encryption"]
    RTC["WebRTC audio + data channel<br/>(Pipecat client)"]
  end

  subgraph Node["Next.js server (server.mjs, port 3000)"]
    API["API routes: /api/ocr /api/sam /api/locate-ids<br/>/api/guardian /api/audit /api/policy-card<br/>/api/tts /api/ice-servers<br/>/api/vault /api/leads /api/telemetry /api/transcript"]
    VAULT[("encrypted vault<br/>(ciphertext only)")]
    LEADS[("leads + telemetry + transcript<br/>(separate stores)")]
  end

  subgraph Py["Python voice agent (Pipecat, port 7860, same container)"]
    PIPE["SmallWebRTC transport"]
    LLM["Role-aware prompt, knowledge base,<br/>document passages, step gate,<br/>per-industry step/clause names"]
    ACT["Action filter, judge verdict + revert,<br/>acknowledgement lane, language check"]
    MEM[("memory.sqlite, cases.jsonl")]
  end

  subgraph Vertex["Google Vertex AI (Gemini 3.x)"]
    LIVE["gemini-3.8-live<br/>(both agents, speech in and out)"]
    FLASH["gemini-3.5-flash-lite<br/>(documents, ID boxes, memory, case notes)"]
    JUDGE["gemini-3.6-flash<br/>(judge, Guardian review, audit narrative)"]
    IMG["gemini-3.1-flash-image<br/>(policy/loan card)"]
  end

  GTTS["Google Cloud TTS<br/>(pre-session greeting clip only)"]
  TURN["TURN relay"]

  UI <--> LOCAL
  UI --> API
  RTC <--> PIPE
  RTC -.-> TURN
  API -->|"/voice-agent/* proxy"| PIPE
  API --> VAULT
  API --> LEADS
  API --> FLASH
  API --> JUDGE
  API --> IMG
  API --> GTTS
  PIPE --> LLM
  LLM -->|"OmniCB Agent"| LIVE
  LLM -->|"Integrity Guardian"| LIVE
  LLM --> ACT --> JUDGE
  ACT --> MEM
```

**One container, two processes.** The Next.js server owns every API key, validates and rate-limits each route, proxies `/voice-agent/*` to the Python agent and stores encrypted paused proposals, leads and telemetry. The Python agent runs one Pipecat pipeline per session on `gemini-3.8-live`, the same Live model for both agents — the browser tells the agent which role is active (`set_mode`), and it switches system prompt, knowledge base, tools and voice at once, never both roles together.

**A voice turn, end to end.**
1. SmallWebRTC delivers the microphone; Gemini Live's own turn detection decides when the customer has finished.
2. Gemini Live streams both the transcript and the reply; a processor has already built the turn for the active role: system prompt, role- and industry-specific knowledge passages, live screen state and, for the Guardian only, passages from the customer's document. Only OmniCB Agent gets form screenshots; the screenshot excludes every element marked sensitive (ID fields, the identity-shield panel).
3. The reply streams as speech and tool calls at once — one typed, allow-listed action per turn, never free-form JSON in the transcript.
4. The judge model (`gemini-3.6-flash`) verifies each applied OmniCB action asynchronously; a rejected action is reverted and the customer is told. The Guardian's actions change nothing on the form, so they are not verified the same way.
5. A turn guard ends a reply whose audio stopped without Gemini Live ever sending `turn_complete`, so the pipeline is never left waiting on a signal that will not arrive.

**Two agents, side by side.**

| | OmniCB Agent | Integrity Guardian |
|---|---|---|
| LLM | `gemini-3.8-live` | `gemini-3.8-live` (same model, different prompt/tools/voice) |
| Prompt | Fills the application; step gate; approvals | Reviews a document; loads a sample on request; never changes the application |
| Actions | fill, select, ladder, cover, nominate, navigate, ui, escalate | walk sections, load_sample_document, navigate (after the customer agrees), hand back, escalate |
| Knowledge base | shared files + per-industry co-browse pack | shared files + per-industry guardian pack |
| Document passages | no | yes, best few per question, with the page |
| Form screenshots | yes (sensitive elements excluded) | no |
| Voice | the customer's chosen voice | a different voice |

**Integrity Guardian, step by step.**
1. The customer picks the proposed document, loads a sample by voice, or uses the draft generated from their application (same layout and clause wording as the sample PDFs; only the numbers differ). The text is read and masked in the browser. The review starts automatically the moment the document is ready — loaded by voice or by click, there is no separate "run the review" step to forget.
2. One model call (`gemini-3.6-flash`) returns sections, summaries, coverage/terms, exclusions, questions and facts, each with a page. The result is rebuilt through a shape validator and kept in session storage, so an identical review makes no second call.
3. Plain code compares the facts with the application and with the fixed, per-industry rules. Findings are worded as *possible* issues, with a page and, where it applies, a button back to the right application step. **The model never makes these comparisons.**
4. The customer is told proactively the moment the review finishes (how many sections, how many possible issues) rather than having to ask; they can then ask by voice or text, and the Guardian answers from the passages, says when the document does not say, and never predicts a claim decision.
5. The readiness report lists sections reviewed, issues still open and questions not yet asked. The customer decides.

## Gemini models and what each one does

| Model | Where it runs | Where it is used |
|---|---|---|
| **`gemini-3.8-live`** | `us-central1` (the only region serving it; everything else below runs at `global`) | Both agents' voice, hearing, turn detection, transcripts and tool calls — [`voice-agent-py/bot.py`](voice-agent-py/bot.py), [`coverpilot/vertex.py`](voice-agent-py/coverpilot/vertex.py) |
| **`gemini-3.5-flash-lite`** (`VERTEX_MODEL_FLASH`, also the default for `VERTEX_MODEL_LOCATE`) | `global` | Reading identity documents after redaction, locating ID-number/photo/signature/QR boxes on blurred copies, memory extraction, underwriter case notes — [`omni_browse/src/app/api/ocr/route.ts`](omni_browse/src/app/api/ocr/route.ts), [`api/locate-ids/route.ts`](omni_browse/src/app/api/locate-ids/route.ts), [`api/sam/route.ts`](omni_browse/src/app/api/sam/route.ts), [`src/lib/provider/vertex.ts`](omni_browse/src/lib/provider/vertex.ts) |
| **`gemini-3.6-flash`** (`VERTEX_MODEL_JUDGE`) | `global` | The independent side, always a different model from the one above: Integrity Guardian's whole-document review and spoken answers, the OmniCB action judge, the audit-certificate narrative — [`coverpilot/processors.py`](voice-agent-py/coverpilot/processors.py), [`api/guardian/route.ts`](omni_browse/src/app/api/guardian/route.ts), [`api/audit/route.ts`](omni_browse/src/app/api/audit/route.ts) |
| **`gemini-3.1-flash-image`** (`VERTEX_MODEL_IMAGE`) | `global` | The generated policy/loan summary card — [`api/policy-card/route.ts`](omni_browse/src/app/api/policy-card/route.ts) |
| Google Cloud Text-to-Speech *(not Gemini)* | — | The pre-session host greeting clip / "test audio" button only; once the live session is open, speech travels over the agent's own WebSocket instead — [`api/tts/route.ts`](omni_browse/src/app/api/tts/route.ts) |

Only 3.x models are used. Thinking is off on every request-response call (`VERTEX_THINKING_BUDGET=0`) and cannot be configured on the Live model for this project. No simulated or keyword fallbacks anywhere: if a Vertex call fails, the screen says so.

## A verifiable agent, not a chatbot with RAG

- **It acts, and checks itself.** Typed, allow-listed actions; a second model verifies each one; a rejected action is reverted; the browser confirms the value changed.
- **A human approves what matters.** Confirm / Undo on material answers, steps that cannot be skipped, no signing, paying or submitting by the agent.
- **Deterministic checks sit next to the model.** The Guardian's model reads and explains; code does the comparisons, so every finding names the two things that disagree and the page.
- **Privacy by construction**, not by policy. See the next section.
- **Two agents, not one prompt with two modes.** Different prompts, knowledge bases, actions and voices, even though both happen to run on the same Live model here.
- **Documents and screens are untrusted input.** Model-read fields are validated one by one; screen state, documents and excerpts are framed as data in the prompts.

## Privacy: what leaves the browser

| Stays on the device | Goes to Google | Goes to our own server (admin-only) | Never saved or sent |
|---|---|---|---|
| The sharp identity-document image; policy/loan PDF text before masking; the generated draft PDF; the resume key; the plaintext of a paused proposal | Blurred copies of ID documents; the redacted document image (name, date of birth, address and PIN are readable on it, because the form is filled from them); masked policy/loan text; form state as JSON; screenshots of the form with sensitive elements removed | The session's conversation transcript, identity numbers already masked in the browser before it's sent (see below) | Aadhaar, PAN and mobile numbers typed or spoken by the customer; the e-signature; the payment |

How the identity shield works: the browser blurs the card with its own box filter (identical in every browser) and sends only blurred copies. One model call locates the regions to redact (photo, signature, QR, ID-number box) from layout alone; a box is kept only where the detections agree, and a missing one fails the request, so nothing is read. The browser pixelates those boxes on the sharp image and only that image is read. A leak probe reads the redacted image once more; if several characters of a number are still legible the scan is not used — measured on the 23-check identity-shield suite (bundled samples, edge cases, and 14 generated bilingual/rotated/low- and high-resolution/phone/PDF card layouts), 0 leaks.

**The one departure from "nothing personal is stored":** `/admin` and `/admin/leads` can both show a session's own conversation, so an outbound caller can see what was actually asked before they ring back (`transcript-store.ts`). Every line is masked for identity numbers in the browser (the same patterns as the OCR path, `mask-text.ts`) before it is sent, and masked again on the server in case a future call site forgets to; reading it needs `ADMIN_KEY`, same as the rest of `/admin`. An admin can also ask for a one-off sentiment rating of that same masked transcript, which sends it to the cheapest Vertex model (`gemini-3.5-flash-lite`, `jsonFromText`) — on demand only, never run automatically for every session. Neither the transcript nor the sentiment rating is end-to-end private the way the vault and the funnel are — see [Known limits](#known-limits). Spoken text otherwise does not appear in the agent's own process logs: Pipecat frame payloads are trimmed at every log level, and loguru's variable dump on exceptions is off (`DEBUG_LOG_TRANSCRIPTS=1` opts in locally).

## Tech stack

| Layer | Stack |
|---|---|
| Web app | Next.js 16, React 19, TypeScript, Tailwind 4; pdf.js reads documents in the browser; jsPDF makes the draft document; WebCrypto for the vault |
| Voice agent | Python 3.12, Pipecat 1.14, `google-genai`/Pipecat's `GeminiLiveVertexLLMService`; SQLite memory |
| Realtime audio | WebRTC (SmallWebRTC) with a TURN relay |
| Models | Google Vertex AI, Gemini 3.x only (`gemini-3.8-live`, `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemini-3.1-flash-image`); Google Cloud TTS for the pre-session clip |
| Ship and test | One Docker image, two processes; Caddy for HTTPS; Playwright e2e suite (acceptance, lending, language, capacity, shield, admin, leads, a11y, mobile); `node:test` and pytest unit tests |

## Repository layout

```
omni_browse/            Next.js app (client + API routes + server.mjs)
  src/app/               InsuranceApp.tsx (the application and Guardian UI, both industries),
                         admin/ and admin/leads/ pages, api/* routes, presenter page
  src/lib/               provider/ (Vertex adapter), guardian-checks, guardian-review, kyc-blur,
                         leak-probe, mask-text, vault-store, leads-store, lead-insights, telemetry-store,
                         transcript-store, rate-limit, … (+ unit tests)
  e2e/                   acceptance, *-lending, language, language-switch, capacity, shield,
                         segments, leads, admin, a11y, mobile, guardian-rehearsal, rehearsal specs
  public/samples/        the fictional sample documents (Aadhaar, PAN, salary slip, policy/loan PDFs)
voice-agent-py/          Pipecat voice agent
  bot.py                 pipeline, set_mode, WebRTC offer endpoint
  coverpilot/            vertex, processors, prompt, langcheck, memory, cases, textcall,
                         loopwatch, netclose, diag, …
  knowledge/             the two agents' knowledge bases, per industry, with sources lists
  tests/                 unit tests (no network)
docs/plans/              the Vertex port plan with decisions and measurements, plus design/
                         strategy docs from shipped (lending, leads) to exploratory (platform
                         generalisation) — see docs/plans/README.md for which is which
docs/specs/              approved design specs for recently-built features
deploy/                  docker-compose.yml, Caddyfile, deploy.sh (build locally, ship over SSH)
docker/                  entrypoint.sh, healthcheck.py
Dockerfile               multi-stage: web build, then Python runtime, non-root, keys never baked in
run-local.sh             both services without Docker
```

## Run it

### Docker (one image, both services)

```bash
cp omni_browse/.env.example omni_browse/.env.local   # fill in MODEL_PROVIDER=vertex and the Configuration values below

docker build -t coverpilot:local .
docker run -d --name coverpilot --restart unless-stopped -p 3000:3000 \
  -v "$PWD/omni_browse/.env.local:/app/omni_browse/.env.local:ro" \
  -v /path/to/service-account.json:/app/secrets/gcp-sa.json:ro \
  -v coverpilot-data:/app/voice-agent-py/data \
  coverpilot:local
# open http://localhost:3000     presenter view: http://localhost:3000/presenter
```

- Keys are never baked into the image: mount the env file and the service-account key as above, or pass `-e` variables. Avoid `--env-file` with quoted values (Docker keeps the quotes).
- Behind a reverse proxy or tunnel add `-e TRUST_PROXY=true`. Without it all visitors share one rate-limit bucket, and a proxy that rewrites `Host` (nginx's default) makes the origin check refuse every POST with 403.
- The data volume holds `memory.sqlite`, `cases.jsonl`, and the vault/leads/telemetry stores.
- The image builds for arm64 and amd64 (`docker build --platform linux/amd64 …`). See the Dockerfile's own header for the full `docker run` option list.

### Local development

```bash
cd voice-agent-py && uv sync && cd ..        # Python 3.12 environment for the agent
cd omni_browse && pnpm install && cd ..
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json MODEL_PROVIDER=vertex PORT=3004 ./run-local.sh
```

Open http://localhost:3004. The voice agent listens on port 7860 (`AGENT_PORT`). Keep the service-account key outside the repository.

### Try the demo

Open the app, pick **Start a new policy**, accept the session and speak. Use the sample buttons for the PAN card, Aadhaar card and salary slip. At step 5 download the draft document or press **Review it with Integrity Guardian**. Or pick **Review a policy** on the opening screen and load **Sample proposed policy (with issues)**; the Guardian should find seven problems with page references, without needing a separate "run" click. Try asking it *"what is the grace period?"* or *"how do I fix the nominee?"*.

### Demo build and own files

By default the image works on the bundled sample documents only; the controls for picking your own ID image or policy/loan PDF are compiled in only when the app is built with `--build-arg NEXT_PUBLIC_ALLOW_OWN_FILES=true` (or `BUILD_ARGS="--build-arg NEXT_PUBLIC_ALLOW_OWN_FILES=true" deploy/deploy.sh …`). The public demo at coverpilot.veloxpro.in is built with that flag on. The privacy design was tuned on the bundled layouts plus 14 generated test cards and has not been tried on real cards: a real ID goes through the same blur-first shield, but treat that as a design claim, not a tested one, and use a sample card if in doubt.

## Configuration

All values live in `omni_browse/.env.local` (git-ignored); both the web app and the agent read it. Full comments are in [`omni_browse/.env.example`](omni_browse/.env.example).

| Variable | Purpose |
|---|---|
| `MODEL_PROVIDER=vertex`, `NEXT_PUBLIC_MODEL_PROVIDER=vertex` | Selects the server path and labels the web app (the Meta path stays in the code as `MODEL_PROVIDER=meta` for the frozen hackathon build) |
| `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION=global`, `VERTEX_LIVE_LOCATION=us-central1` | Vertex AI credentials and region (the Live model is the one exception not served from `global`) |
| `VERTEX_MODEL_LIVE`, `VERTEX_MODEL_FLASH`, `VERTEX_MODEL_LOCATE` (defaults to `VERTEX_MODEL_FLASH`), `VERTEX_MODEL_JUDGE`, `VERTEX_MODEL_IMAGE`, `VERTEX_LIVE_VOICE` (default `Charon`) | Model ids, pinned exactly, never a family name |
| `VERTEX_LIVE_MAX_TOKENS` (default 1500) | Hard cap on one Live reply, about 45 s of speech |
| `VERTEX_THINKING_BUDGET=0` | Off for every request-response call |
| `AGENT_EVENT_LOOP=auto` | asyncio on macOS, uvloop elsewhere |
| `ADMIN_KEY` | Unset disables both admin pages (404). Set it and pass the same value as `?key=`/`X-Admin-Key` to reach `/admin` and `/admin/leads` |
| `VAULT_DIR`, `TELEMETRY_DIR`, `LEADS_DIR`, `TRANSCRIPT_DIR` | Where the pause/resume vault, anonymous telemetry, lead-capture, and conversation-transcript stores persist to disk (each defaults to `./data/<name>`, or `/app/voice-agent-py/data/<name>` when that directory already exists, e.g. in the Docker image) |
| `NEXT_PUBLIC_ALLOW_OWN_FILES=true` | Lets a customer upload their own document instead of only the bundled samples. Build-time only (Docker `--build-arg`, not just `.env.local`) |
| `TRUST_PROXY` | `true` behind Caddy/nginx/a tunnel |

`DEBUG_LOOP_WATCHDOG=1` logs any stall of the agent's event loop with the stack that caused it. `DEBUG_LIVE_MESSAGES=1` logs one line per Gemini Live server message. Both are off by default.

## Deploy to a public host

HTTPS is required (browsers allow the microphone only on secure pages). `deploy/` runs the container behind Caddy, which issues and renews the certificate.

```bash
deploy/deploy.sh <ssh-target> <public-ip-or-hostname> [path/to/.env.local]
# PLATFORM=linux/arm64 for Graviton · SSH_OPTS="-i key.pem" ·
# GCP_SA_KEY=/path/to/service-account.json (uploaded to secrets/gcp-sa.json on the host) ·
# BUILD_ARGS="--build-arg NEXT_PUBLIC_...=..." for any NEXT_PUBLIC_* value (not read from .env.local
# at build time, since it's excluded from the build context)
```

The script ships the working tree (not just what's committed), builds the image locally for the target platform, streams it over SSH (no registry), copies the compose file, the Caddyfile and your env file (mode 600, mounted read-only), and runs `docker compose up -d`. Open only TCP 22, 80 and 443 on the host; no inbound UDP is needed because audio relays through TURN. Ports 3000 and 7860 are not published. Rate limits are per container and in memory: they slow abuse of the keys, they are not authentication.

## Testing

```bash
cd voice-agent-py && uv run --with pytest python -m pytest -q tests/ --ignore=tests/harness_offline.py --ignore=tests/integration
cd omni_browse && pnpm -s test:unit && npx tsc --noEmit -p .
cd omni_browse && BASE_URL=http://localhost:3004 npx playwright test e2e/acceptance.spec.ts
```

`npx playwright test` picks the right e2e group from the file name passed on the command line (see `playwright.config.ts`); the `-lending` siblings (`acceptance-lending.spec.ts`, `voice-lending.spec.ts`, etc.) are the lending-product equivalents of the file they're named after.

- **Live model, real spend:** `acceptance(-lending).spec.ts` (the main regression suite), `voice(-lending).spec.ts`, `rehearsal(-lending).spec.ts` (the dress-rehearsal script), `language(-lending).spec.ts`, `language-switch.spec.ts`, `speech-hi-mr(-lending).spec.ts` (needs `MODEL_PROVIDER=vertex`), `guardian-rehearsal.spec.ts` (loops the Guardian flow looking for stalls), `capacity.spec.ts`.
- **No live voice session, no live model call** (typing and clicking only, or a direct Vertex call from the test itself for `shield.spec.ts`'s control reader): `segments.spec.ts` (both products' branding), `shield(-lending).spec.ts` (the identity-shield measurement; card generator in `support/tools/id-cards/`), `leads.spec.ts` (session lead capture end to end), `admin.spec.ts` (`/admin` and `/admin/leads`), `a11y.spec.ts` (axe + keyboard-only pass, writes `support/docs/accessibility-report.md`), `crossbrowser.spec.ts`, `mobile.spec.ts` (writes `support/docs/mobile-layout-findings.txt`).

`leads.spec.ts` and `admin.spec.ts` need `ADMIN_KEY` set to the running server's own value, so they can read `/api/leads` directly.

## Known limits

- Gemini Live's input transcription often writes Hindi in Latin script. Replies are in the right language; the transcript shown on the page may not be. The speech check counts the script share and does not gate on it for this provider.
- The Vertex locator for ID-card boxes is `gemini-3.5-flash-lite`. The 3.8 and 3.6 flash models were tried and did worse on this task (one call in three timed out at 60 s on 3.8; 3.6 mixed coordinate scales).
- A periodic WebRTC no-audio disconnect (third-party transport behavior, not this repo's code) usually self-heals via an automatic reconnect, but the backend does not queue or cancel `speak()` instructions sent close together, so one landing on top of that reconnect's replay can merge into one long reply. Open, not fixed — found 26 Nov 2026. The original symptom (a hard 40s-cap truncation) no longer applies after that cap was removed the same week; the underlying instruction-collision risk is unchanged.
- The agent declines a tangential question (e.g. "what colour is this button") while step 1 has any missing required field, redirecting to whichever one is next instead of answering — no explicit prompt rule causes this, it's the step-1-focus instruction generalizing further than intended. Open, not fixed — found 28 Nov 2026 (`AC-06`/`LND-06`, both still failing on this).
- The identity shield is tuned on fictional cards only. It has not been tested on real documents.
- The conversation transcript on `/admin` and `/admin/leads`, and the sentiment rating computed from it, are a real privacy-posture trade: it's a server-side record of what was actually said (masked for identity numbers, but not anonymous), and the sentiment call sends that same text to a Vertex model on request. CSV exports leave an audit-log entry (timestamp, row count, requester); *viewing* a transcript or rating one does not. A production deployment would want a defined retention window and a complete audit trail (reads included, not just exports) — this demo has the export half only.
- No comparison against a single plain-prompted model was run. The verifier, the Confirm gate and the deterministic Guardian checks are shown working; what they add over one prompt is not yet measured as a number.
- Nothing here is a regulated insurance or lending product, or advice.

## Other uses and future work

The pattern, a co-browsing agent that fills a regulated form with approvals plus an independent document checker, transfers to any long form and any document a customer must trust — the lending product in this repo is the first instance of that, not a one-off.

| Industry | OmniCB fills | Integrity Guardian reviews |
|---|---|---|
| Banking and lending | loan and KYC onboarding (built here) | loan agreements (built here) |
| Insurance | health and motor claims | policy exclusions |
| Legal | affidavits, court forms | contracts and NDAs |
| Government | benefit and tax forms | scheme terms |
| Healthcare | patient intake forms | treatment consent terms |
| Real estate and telecom | rental and SIM applications | lease and service terms |

Next steps:

- a manual baseline with real testers, and a comparison against a single plain-prompted model
- the identity shield on real cards, under a privacy review
- re-enable the lending tile on the live demo once it has its own round of acceptance testing
- more Indian languages beyond Hindi and Marathi
- integration with a real insurer/lender's e-sign and payment
- hand-off to a human advisor mid-call, with full context
- a phone-first layout, and a phone line or WhatsApp channel for "read my policy to me"

## License

See [LICENSE](LICENSE).
