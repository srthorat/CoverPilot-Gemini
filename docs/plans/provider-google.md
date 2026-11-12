# Moving the model layer to Google

Written 6 Nov 2026. Meta's models were the hackathon's constraint, not the product's. The production provider will be Google, hosted only, under one project and one credential: a Gemini Live model for the voice loop and Gemini, Imagen and Google's vision and speech services for the rest. No self-hosted models. Model names below use the identifiers the user gave ("Gemini 3.8 Live"); the exact IDs are confirmed against Google's model list at build time, since names and versions change.

## 0. Decision: what ships when

| Phase | Models | Why |
|---|---|---|
| **Launch** | `gemini-3.8-live`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.1-flash-image` | Voice is the product (Live). Documents need a request-response vision model with strict JSON and page numbers (Flash). The independent side must be a different model (3.6 Flash). The policy card is one cheap call per application and already built, so it ports for free. |
| **With the Companion, Policy Vault and Claims Guardian** | add `gemini-embedding-2` | BM25 is enough for 230 passages per role. It stops being enough when the index holds an insurer's product documents, 60-page policies and claim letters per customer; that is when hybrid retrieval earns its place. |
| **Only if the explainer-clip feature is built** | add `gemini-omni-1.2-flash` | Nothing in the application or review loop needs generated video. Demo and marketing films are made by hand. A personalised 15-second policy explainer is a feature to validate with customers first. |
| **Never by default** | `gemini-4-argon` | Escalation for a low-confidence review only, enabled after measurement. |

Four models at launch is the optimised set; three would mean dropping the policy card, which saves almost nothing.

## 1. Model by model: the minimum set (IDs verified against the Gemini API model list and the Vertex AI model page on 6 Nov 2026)

Rule: one primary model family for everything the acting agent does, one different and cheaper-tier model for everything that checks the acting agent, one image model and one video-generation model because the Live model cannot draw or film, and one embedding model for the knowledge-base service. Nothing else unless it earns its place.

| Model ID | Role | Replaces |
|---|---|---|
| **`gemini-3.8-live`** (primary, voice) | Both agents' spoken turns, in both directions: hears the customer, speaks the reply, handles barge-in, emits input and output transcripts for the on-screen text, calls the typed actions as tools. The Guardian's spoken walkthrough and questions run on the same session with the Guardian's prompt. | `muse-voice-transcribe-1.0`, the spoken part of `muse-spark-1.3`, Google Cloud TTS, the acknowledgement trick, the language guard |
| **`gemini-3.8-flash`** (primary, text and vision) | Server-side work with no voice session: reading redacted ID copies and salary slips, locating photo, signature, QR and ID-number boxes on blurred copies (boxes and masks are native), extracting a policy or a letter into typed facts with page numbers, the Companion's item extraction. | `sam-3.1`, the document side of `muse-spark-1.3` |
| **`gemini-3.6-flash`** (secondary, independent) | Everything that checks the primary: the Integrity Guardian and Claims Guardian review, the judge of every applied action (refuse-only schema, sees only the screen state and the action), and the second vote in the two-of-three box agreement on ID documents. GA, previous generation, Flash pricing. | `muse-spark-open-1026` on Modal, `muse-wonder-1.0` |
| **`gemini-3.1-flash-image`** (image) | The policy summary card. The Live model does not generate images. | `muse-image-1.0` |
| **`gemini-omni-1.2-flash`** (video generation) | Video generation up to 15 s with native audio: a personalised policy explainer clip built from the Guardian's findings, the Companion's "what you declared" recap, and demo and marketing films (made by hand with ffmpeg this week). Video *understanding* (a walk-around for the Condition Seal, a filmed document) needs no extra model: `gemini-3.8-flash` and the Live session accept video input. `gemini-omni-1.1-flash` is the previous version. | nothing today (no Meta video model was used) |
| **`gemini-embedding-2`** (embeddings) | The knowledge-base service: embeds the sourced regulatory passages, each pack's product documents and, per customer, their own policy and letter pages into one multimodal index (text, images, PDFs). Retrieval is hybrid: BM25 for exact clause numbers and section names plus embedding similarity for meaning; every retrieved chunk keeps its source and page so the agents cite as they do today. `gemini-embedding-001` is the text-only alternative. | BM25 only |
| `gemini-4-argon` (escalation only) | Not in the default path. Reserved for a review the secondary flags as low-confidence or for documents past the secondary's context, if that ever happens; measured before it is enabled. | |

Not used: transcription models (`gemini-3.5-transcribe*`), TTS models (`gemini-3.8-*-tts`, Cloud TTS Chirp 3 HD) except for recording demo narration outside the product, `gemini-3.5-flash-lite` (a cheaper judge is a later cost decision), the deprecated `gemini-2.5-*` (rerouted on 1 Dec 2026) and the shut-down `gemini-3-pro-preview` and `imagen-4.0-generate`. Pin exact IDs in config; never a bare family name.

Why the primary and the secondary must differ: the judge and the reviewer exist to catch the actor's mistakes, and a model does not reliably catch its own. The secondary does not need to be the stronger model; it needs to be a different one with the document in front of it and code doing the comparisons, which is how the Guardian works today.

Where the phone line fits later: `gemini-3.8-live` on a telephony bridge, same session type, no transcription or TTS model added.

**One credential.** Vertex AI in one Google Cloud project with one service account (Application Default Credentials) covers all six models. Development can use a Gemini API key for the same six.

## 2. What the architecture keeps

- The action layer: typed, allow-listed, verified by a second model, reverted on rejection, browser-confirmed, Confirm/Undo for material answers, server-side step gate. Function calling makes this cleaner, not weaker: the function set is the allow-list.
- The identity shield: blur in the browser, send only blurred copies, locate and pixelate, read only the redacted image, leak probe. Provider-independent by design; only the readers change.
- The reviewer engine: one typed extraction with page citations, deterministic comparison, versioned reviews, citations verified to exist in the text.
- The vault, audit certificate, presenter panel, rate limits, monitor.

## 3. What a speech-to-speech model changes in the voice agent

- **Pipeline.** Pipecat 1.14 (already in use) has a Gemini Live service; the ASR, LLM and TTS stages become one service with the transport unchanged (WebRTC, Silero VAD and Smart Turn stay for end-of-turn control, or are replaced by the model's own detection where it is better).
- **Latency.** First audio from a Live model is typically well under 2 s, against the 3 s acknowledgement plus 6 to 10 s answer we have with Spark at low effort. The acknowledgement path, the parallel-ack prompt and most of the latency work become unnecessary. Re-measure and publish.
- **Language.** The language guard (hold the first sentence, check script, re-ask) was built because Spark drifted into English. A Live model configured for the language usually does not drift; keep the check as a monitor, not a gate, until measured.
- **Barge-in.** Native in Live sessions; our barge-in handling becomes a transport concern only.
- **Typed actions.** Declared as functions with strict schemas; the model emits a call, the client applies it after the allow-list and Wonder-equivalent judge, exactly as today. The screen-state injection per turn becomes a tool result or a system-context update rather than a decorated user message.
- **Transcripts.** Live sessions emit input and output transcription; the presenter panel and the transcript labels use those.
- **Session length and cost.** Live sessions are billed by audio minutes and tokens; the 30-minute idle timeout and the 8-session cap remain, with per-session minute caps added.

## 4. Privacy, residency and terms

- **Location decision (12 Nov 2026): `global`.** Pipecat's Vertex docs state the `global` endpoint is the only one serving the Gemini 3 series, with regional endpoints serving the deprecated 2.5 series, so Gemini 3.8 and in-region processing do not coexist today. Production uses the global endpoint. Data residency for an insurer that requires it is an open item: either Google adds Gemini 3.x to asia-south1, or that customer gets a regional 2.5-series deployment with the trade-off stated, or on-premises is declined. The plan no longer claims Mumbai residency.
- Paid Vertex AI usage comes with Google Cloud's data-processing terms (no training on customer data by default); get the written terms into the DPDP record. The consumer Gemini API key tier has different terms; production uses Vertex.
- The "no contributor variants" line becomes "no consumer-tier endpoints; Vertex AI under enterprise terms only", enforced by a CI check on endpoint hosts.
- **One project, one credential.** Every model and service (Gemini Live, Gemini text and vision, Imagen, Cloud Text-to-Speech, Document AI if used) sits in one Google Cloud project under one service account or one restricted API key with those APIs enabled. No second vendor, no self-hosted endpoint to keep warm. The trade-off accepted: no open-weights reviewer and no on-premises path; if an insurer insists on either, Gemma on Vertex is the later option, not the default.

## 5. Cost

Gemini Live is billed per audio minute in and out plus text tokens; Gemini Flash for extraction and judging is cheap per call; the review and the judge on `gemini-3.6-flash` are per token at Flash prices with no warm endpoint to pay for, which removes the Modal fixed cost entirely. Compute the per-application figure from the same counts the presenter panel records now (about 11 reasoning calls, 3 judge calls, 2 vision calls, one review, 4 to 6 minutes of audio each way) against the current price sheet.

## 6. Provider boundary in the code

Alongside the domain pack (platform-generalisation.md), a **provider pack**: one adapter per role (live voice, text reasoning, vision, judge, reviewer, image, TTS, transcription) behind the interfaces the runtime already uses. The OpenAI-compatible client that reaches Meta today is one implementation; Google is the second. Rules that stay provider-independent are enforced above the adapters: allow-list, judge, Confirm, masking, citation checks.

## 7. Order of work, with what comes next for CoverPilot

**Phase 1, the port (6 to 8 weeks).** Provider adapters for the Next.js routes on `gemini-3.8-flash` with the identity-shield measurements re-run and published; reviewer and judge on `gemini-3.6-flash` with the planted-issue scorecard on 4-page and 60-page policies; the voice agent on `gemini-3.8-live` in Pipecat with typed actions as function calls and screen state as context updates; acceptance suite green; latency and Hindi and Marathi quality re-measured and published; Meta kept as a provider pack for the record. In parallel: processor terms, DPDP record, counsel review (market-readiness.md).

**Phase 2, the relationship (6 to 8 weeks).** Disclosure Companion in Step 4; Policy Vault with hash-chained records; the knowledge-base service on `gemini-embedding-2` with hybrid retrieval; the evaluation agent that runs the scorecards nightly; the human baseline and the plain-prompt comparison published.

**Phase 3, the claim (6 to 8 weeks).** Claims Guardian with the rules module reviewed by counsel; the phone line on `gemini-3.8-live` over a telephony bridge; WhatsApp voice notes and photos as the asynchronous channel.

**Phase 4, the platform (8 to 12 weeks).** The domain-pack boundary extracted under the insurance product; the loan-and-KYC pack as the second domain; the adapter SDK proven on one external form; the Mis-selling Guard as the reviewer pointed at the sales transcript; the Condition Seal on video input for motor and home; the MCP server over the typed actions.

Throughout: the pilot with one insurer starts as soon as Phase 1 and the counsel review are done; Phases 2 to 4 are reordered by what the pilot asks for.
