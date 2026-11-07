# Does the market already have this? (checked 7 Nov 2026)

Short answer: the pieces exist, the combination does not. Three groups of products touch what CoverPilot does; none puts a verified voice agent on a regulated form with an independent reviewer of the document the customer signs.

## 1. Voice agents that act on web pages (the closest)

| Product | What it is | Overlap | What it lacks |
|---|---|---|---|
| **AnveVoice** | One-line JavaScript embed, site-wide voice agent, "agentic DOM actions" (forms, navigation, checkout), 50+ languages, tiers from free to $129/month | The install shape and the "voice fills the form" promise | No verification of actions, no Confirm gate, no identity handling, no document review, no regulated-domain rules; general-purpose DOM actions on any site |
| **AgentFillAI, TypelessForm, Say2Form, vForm, nextux.ai** | Form-filling voice widgets: the visitor speaks, the widget fills the form on the page | Voice to fields | Same gaps; single-form tools, no agent that reasons about documents or checks a contract |
| **Form2Agent** (Freeport Metrics) | A voice-assisted layer over an existing web app, text, voice and file input, iOS via WebView | Closest in shape to our adapter idea | A developer library, not a product with rules; no reviewer |
| **Google's Gemini Live co-browsing reference** (Cloud Run proxy, embedded `agent-widget.js`, DOM routines like `enterFormData`) | An open-source reference architecture published by Google Cloud for exactly our pattern on the Gemini Live API | Validates the Gemini line technically and gives a starting point for the Live transport | A demo, not a product: no allow-list, judge, Confirm, masking, step gate, packs, or review |
| **Agora Voice Agent SDK** (GabAI example) | Side-panel voice assistant filling forms, confirming before submit, MCP tools for actions | The "confirm before anything is submitted" instinct | A tutorial on a vendor SDK; no verification layer |
| **Vapi, ElevenLabs, Deepgram, Voiceflow, Vocadesk** | Voice-agent platforms with website embeds | The widget install experience | Conversation only; form actions need custom tooling; no document review; per-minute vendor pricing |

What they prove: the one-line voice widget that fills forms is now a category, so the install experience is table stakes. What none of them has: a second model that verifies every action and reverts a bad one, a human Confirm on material answers, identity documents that never leave the browser unmasked, a step gate, and a separate reviewer that reads the policy with citations. That stack is the product, and it is why a bank or insurer could run one of these and still not have what we have.

## 2. Human co-browsing (support tooling)

Cobrowse.io, Glance, Surfly (and its Webfuse spin-out), Fullview, Upscope. A support person sees and sometimes controls the customer's screen. Mature, with native mobile SDKs and enterprise self-hosting. None has an AI agent acting on the page; the agent in their vocabulary is a human. Webfuse's own 2026 roundup predicts voice agents that "highlight elements, navigate pages and fill out forms", which is us. These products are the hand-off channel when a customer asks for a human, not competitors.

## 3. Indian insurance voice AI (telephony, not application)

Caller Digital, Bolna, Skit.ai, Gnani, Verloop, Tata Tele AIX, Yellow.ai, SquadStack, Edesy, Rootle, CallMissed. All phone-based: renewals, premium reminders, claims first-notice, lead qualification and warm transfer, in up to 22 Indian languages, with TRAI, IRDAI outsourcing and DPDP compliance claimed. Pricing around ₹4 to ₹6 a minute. The best-practice pattern they describe for 2026 is "AI handles status, warm-transfers sensitive cases to humans with context preloaded", and the safest design for sales is "a narrow scripted agent that qualifies and hands off rather than sells or advises".

None of them fills the proposal form with the customer, none reads the policy back before signing, none handles identity documents in the browser. They are the renewal and claims-status layer; we are the application and understanding layer. They are also the proof that Indian-language voice AI in insurance is a funded, regulated, growing market: 41.84 crore policies issued in FY25 and IRDAI's Vision 2047 "insurance for all" explicitly needing voice for rural and semi-literate customers.

## 4. Autonomous browser agents (not co-browsing)

Browser Use, Stagehand, Firecrawl Interact, Perplexity Comet, ChatGPT Atlas agent mode (OpenAI's Operator and ChatGPT agent were withdrawn in 2026), Gemini in Chrome auto-browse (US-only), and the emerging WebMCP standard for sites exposing tools to agents. These act on the web for the user, not with the user on the user's own form, and they are the opposite of our trust model (the agent drives; nobody confirms). WebMCP is worth tracking: a site exposing typed tools to agents is close to our data-attribute marks, and our adapter could emit a WebMCP manifest.

## 5. Where that leaves us

- **Category exists, product does not.** "Voice widget that fills forms" is a 2026 category with free tiers; "verified voice agent for regulated applications with an independent document reviewer" has no shipping example found.
- **Our moat is the rules, not the voice.** Voice-to-form is commodity; verification, Confirm, identity shield, step gate and the reviewer are not, and they are what a regulated buyer needs.
- **The Gemini reference architecture is a gift**: Google has published the Live-API co-browse pattern, so the technical risk of the port is low and the story "built on Google's own pattern, with the safety layer they do not ship" writes itself.
- **Pricing pressure is real**: AnveVoice at $39 to $129 a month and Indian telephony agents at ₹4 to ₹6 a minute set expectations. We price on outcomes per application and per review, not per minute, and the per-application model cost is cents.
- **Two things to add to the roadmap from this scan:** a WebMCP manifest from the adapter (Phase 4), and a warm-transfer hand-off to a human support agent with context preloaded, which is the pattern the Indian market already expects (Phase 3, with the live-supervision channel).
