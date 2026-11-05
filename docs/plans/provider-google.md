# Moving the model layer to Google

Written 6 Nov 2026. Meta's models were the hackathon's constraint, not the product's. The production provider will be Google, hosted only, under one project and one credential: a Gemini Live model for the voice loop and Gemini, Imagen and Google's vision and speech services for the rest. No self-hosted models. Model names below use the identifiers the user gave ("Gemini 3.8 Live"); the exact IDs are confirmed against Google's model list at build time, since names and versions change.

## 1. Model by model (IDs verified against the Gemini API model list and the Vertex AI model page on 6 Nov 2026)

| Role | Meta model today | Google model ID | Notes |
|---|---|---|---|
| Live voice agent: OmniCB spoken turns, barge-in, typed actions as tool calls | `muse-voice-transcribe-1.0` + `muse-spark-1.3` + Google Cloud TTS | **`gemini-3.8-live`** (GA on Vertex AI; "new" on the Gemini API) | Speech to speech in one session. `gemini-3.8-live-extended-thinking` exists for turns that need more background reasoning; not the default, it costs latency. |
| On-screen transcript, typed-text path, phone line, WhatsApp voice notes | `muse-voice-transcribe-1.0` | **`gemini-3.5-transcribe-live`** (streaming) and **`gemini-3.5-transcribe`** (files) | Language detection, diarisation, word timestamps. |
| Actor-side reading: redacted ID copies, salary slips, policy text extraction, the Companion's item extraction | `muse-spark-1.3` | **`gemini-3.8-flash`** (GA) | Multimodal, long context. The same model family as the live agent, so the actor side is one family. |
| Locate photo, signature and QR, and the ID-number boxes, on blurred copies | `sam-3.1` + `muse-spark-1.3` | **`gemini-3.8-flash`** with bounding-box and segmentation-mask output, and **`gemini-3.6-flash`** as the second voter | No separate segmentation model is in the catalogue; Gemini returns boxes and masks natively. Keep the two-of-three agreement: two prompts on 3.8 Flash plus one on 3.6 Flash, a box kept only where two agree. Re-measure the blur thresholds with these readers. |
| Independent reviewer: Integrity Guardian now, Claims Guardian next | `muse-spark-open-1026` on Modal | **`gemini-4-argon`** (flagship, 1M-token context, GA) | A different model from the actor. A 60-page policy fits in one call with page citations. No endpoint to keep warm. |
| Judge of every action (the Wonder role) | `muse-wonder-1.0` | **`gemini-3.6-flash`** (GA, previous generation) | Different model and generation from the actor; refuse-only verdict schema; sees the screen state and the action, never the actor's reasoning. `gemini-3.5-flash-lite` if the judge cost matters at volume. |
| Policy summary card | `muse-image-1.0` | **`gemini-3.1-flash-image`** (Nano Banana 2, GA); `gemini-nano-banana-2.1` once it is past "new" | Imagen 4 (`imagen-4.0-generate`) is shut down. |
| Guardian read-back, narration, phone-line voice | Google Cloud Text-to-Speech, Chirp 3 HD voices (`en-IN-Chirp3-HD-Aoede`, `en-IN-Chirp3-HD-Charon`) | Keep **Cloud TTS Chirp 3 HD** now: 11 Indian locales (en-IN, hi-IN, mr-IN, bn-IN, gu-IN, kn-IN, ml-IN, ta-IN, te-IN, ur-IN, pa-IN preview), 30 voices. Evaluate **`gemini-3.8-flash-lite-tts`** for cost and **`gemini-3.8-flash-tts`** for quality | The live agent's own voice comes from `gemini-3.8-live`; TTS is for the non-live paths. |
| Knowledge retrieval, only if the corpus outgrows BM25 | BM25 over passages | **`gemini-embedding-2`** (multimodal) or `gemini-embedding-001` (text) | Not needed at today's 230 passages per role. |
| Do not use | | `gemini-2.5-pro` and `gemini-2.5-flash` (deprecated, rerouted on 1 Dec 2026), `gemini-3-pro-preview` and `imagen-4.0-generate` (shut down), `gemini-3.1-flash-live-preview` (legacy) | Pin exact IDs in config; never a bare family name. |

**One credential.** Production runs on Vertex AI in one Google Cloud project with one service account (Application Default Credentials), which covers Gemini, Gemini Live, the image and TTS models, Cloud Text-to-Speech and Document AI if used. The Cloud TTS page documents ADC, not API keys, so a service account is the single credential that covers everything; a Gemini API key alone would not. Development can use a Gemini API key for the Gemini models only.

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

- Vertex AI serves Gemini in **asia-south1 (Mumbai)**, which answers the data-residency question an Indian insurer will ask and which Meta's API could not.
- Paid Vertex AI usage comes with Google Cloud's data-processing terms (no training on customer data by default); get the written terms into the DPDP record. The consumer Gemini API key tier has different terms; production uses Vertex.
- The "no contributor variants" line becomes "no consumer-tier endpoints; Vertex AI under enterprise terms only", enforced by a CI check on endpoint hosts.
- **One project, one credential.** Every model and service (Gemini Live, Gemini text and vision, Imagen, Cloud Text-to-Speech, Document AI if used) sits in one Google Cloud project under one service account or one restricted API key with those APIs enabled. No second vendor, no self-hosted endpoint to keep warm. The trade-off accepted: no open-weights reviewer and no on-premises path; if an insurer insists on either, Gemma on Vertex is the later option, not the default.

## 5. Cost

Gemini Live is billed per audio minute in and out plus text tokens; Gemini Flash for extraction and judging is cheap per call; Gemini Pro for the review is per token with no warm endpoint to pay for, which removes the Modal fixed cost entirely. Compute the per-application figure from the same counts the presenter panel records now (about 11 reasoning calls, 3 judge calls, 2 vision calls, one review, 4 to 6 minutes of audio each way) against the current price sheet.

## 6. Provider boundary in the code

Alongside the domain pack (platform-generalisation.md), a **provider pack**: one adapter per role (live voice, text reasoning, vision, judge, reviewer, image, TTS, transcription) behind the interfaces the runtime already uses. The OpenAI-compatible client that reaches Meta today is one implementation; Google is the second. Rules that stay provider-independent are enforced above the adapters: allow-list, judge, Confirm, masking, citation checks.

## 7. Order of work

1. Provider adapters: Gemini text and vision for the Next.js routes (OCR, locate-ids, SAM-equivalent, policy card) behind the existing shape validators; re-run the identity-shield measurements with Gemini as the reader and publish. Two weeks.
2. Reviewer on Gemini Pro with the existing planted-issue set and the new scorecard, on 4-page and 60-page policies; README wording for the independence claim updated. One to two weeks.
3. Voice agent on Gemini Live in Pipecat: typed actions as function calls, judge on Flash, screen state as context updates; acceptance suite green; latency and language quality re-measured. Three to four weeks.
4. Remove the Meta adapter from the default build but keep it as a provider pack for the hackathon record and for any customer who prefers it.
