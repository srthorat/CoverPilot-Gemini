# From CoverPilot to a generic co-browse and review platform

Written 6 Nov 2026. How the two agents become a platform that serves the industries in the README table (banking, insurance, legal, government, healthcare, real estate and telecom) and the roles voice-agent vendors sell (receptionist, appointment booking, sales qualification, servicing), without losing the thing that makes ours different: every action is typed, verified and reversible, and a human confirms what matters.

## 1. What is generic today and what is insurance

| Layer | Generic already | Insurance-specific today |
|---|---|---|
| Voice | Meta ASR with language bias, Silero VAD, Smart Turn, barge-in, acknowledgement, Google TTS, language guard, memory | Persona names, welcome lines |
| Co-browse | WebRTC session, second cursor, screen snapshot, pause and revoke control, presenter panel | None |
| Action layer | Typed actions, allow-list filter, Wonder verifier, revert, browser confirmation of the change, Confirm/Undo cards, step gate | The action vocabulary (`ladder`, `cover`, `nominate`), the list of material fields, the 5 steps and 14 fields hand-built in one React component |
| Documents | Blur-first identity shield, SAM and Spark box agreement, leak probe, redacted read, "documents never overwrite typed answers" | Which documents fill which fields (PAN, Aadhaar, salary slip), Indian ID patterns |
| Reviewer | One-call typed extraction with page citations, deterministic comparison engine, versioned reviews, spoken walkthrough, readiness report | The extraction schema for a term-life policy, the rule set (grace, free-look, suicide clause, Section 45, nomination), the knowledge base |
| Platform | Vault with resume code, encryption, rate limits, origin checks, audit certificate, Docker deploy, monitor | NexaSure branding, premium tables |

The runtime is already most of the product. What is missing is a boundary: a **domain pack** that holds everything in the right-hand column as data and small code, loaded by an unchanged runtime.

## 2. The domain pack

One directory per use case, validated by a schema and a test harness:

- **Form definition.** Steps, fields, types, validations, which fields are material (need Confirm), which are identity (never taken by voice), which documents can fill which fields. The step gate and the Confirm cards read this; nothing is hard-coded.
- **Action vocabulary.** The generic set (`fill`, `select`, `navigate`, `ui`, `escalate`) plus pack-declared composite actions with their own validators (insurance adds `ladder`, `cover`, `nominate`; a loan pack adds `tenure`, `coapplicant`; a clinic pack adds `symptom`, `consent`). Wonder verifies composites the same way: the browser reports what changed.
- **Persona and policy prompt.** Who the agent is, what it may and may not say, the refusal lines, the hand-off rules, in the pack's languages.
- **Knowledge base.** Sourced passages with a sources list and an unverified list, as today.
- **Document readers.** For each accepted document: masking patterns, extraction schema, which fields it fills, the leak-probe thresholds.
- **Reviewer rules.** The extraction schema for the document under review, the deterministic checks against the application and against written rules, the clause drawer content, the readiness report template.
- **Tests.** Planted-issue documents with expected findings, acceptance scenarios, language questions. A pack does not ship until its scorecard passes.

Insurance becomes `packs/term-life-in`; the second pack proves the boundary.

## 3. Two ways to put the agent on a form

**A. Render the form from the pack.** The runtime draws steps and fields from the form definition. Right for new products and for partners who want the whole flow from us. This replaces the hand-built insurance component with a renderer plus a pack.

**B. Drive an existing form through an adapter.** Banks and governments will not rebuild their forms. A small browser SDK marks their existing page with attributes (`data-cp-field`, `data-cp-step`, `data-cp-material`, `data-cp-identity`); the adapter builds the screen snapshot from those marks and executes typed actions on the real inputs, so the second cursor, the Confirm cards and the browser-confirmed change work on a page we did not write. The step gate runs on our server from the snapshot. This is the "generic co-browser": the agent reads a form it has never seen because the marks tell it what each field is.

Both share the action layer and the verifier. A is faster to demo; B is what sells into an institution.

## 4. Roles beyond fill and review

Each role is a pack persona plus a tool set under the same rules (typed, verified, Confirm for material effects, nothing submitted by the agent):

- **Receptionist and appointment booking.** Tools: calendar read and hold; the booking itself is a material action with a Confirm card. The pack is small: persona, opening hours, services, the booking schema.
- **Sales qualification.** Tools: product catalogue read, quote calculation (deterministic, from the partner's tables), lead record write with Confirm. The Mis-selling Guard reviewer reads the agent's own transcript against the product wording before anything is sent, so the platform polices its own sales talk.
- **Servicing.** Address change, nominee change, document re-upload: the same form engine on a shorter form, with identity checks from the pack.
- **Claims advocate.** The Claims Guardian spec; reviewer engine pointed at a letter.
- **Field evidence.** Walk-around video to a hash-chained condition record (motor, home, logistics), the Plomba pattern.

The swarm is one runtime, several packs, and a router that picks the persona from the entry point (which button, which phone line, which partner page).

## 5. Channels and surfaces

- **Web co-browse** (today).
- **Phone line** (Exotel or Twilio): the same voice pipeline without a screen; the agent reads back and confirms by voice; material actions wait for a keypad or spoken confirmation that is recorded. For forms this is intake only; completion happens on a link sent by SMS or WhatsApp that resumes the vault.
- **WhatsApp voice notes and photos**: asynchronous version of the same loop (Trucker Copilot, AIBOSSPRO pattern).
- **MCP server over the typed actions**: lets a partner's assistant, or ChatGPT and Claude, drive a form under our checks (Styld, Chabuka pattern). The verifier and the Confirm gate sit server-side, so a third-party agent gets no more power than ours.

## 6. What stays non-negotiable in every pack

Typed actions only; a second model verifies each applied action and a rejected one is reverted; the browser or the adapter confirms the change; material actions wait for a human Confirm; identity values are never taken by voice and are masked before any model call; the reviewer never changes the application and never predicts an outcome; every finding cites its source; no contributor model variants; the pack's scorecard and acceptance tests pass before it ships.

## 7. Order of work

1. Extract the pack boundary from the current code without changing behaviour: form definition, action vocabulary, document readers and reviewer rules move into `packs/term-life-in`; the acceptance suite stays green. Three to four weeks.
2. Build the second pack where the business is: **loan and KYC onboarding** is the closest in shape (identity documents, income proof, material answers, a loan agreement to review) and banks are the buyers with budgets. Three weeks, including its planted-issue scorecard.
3. Generic renderer (A) for the two packs, then the adapter SDK (B) proven on one external form. Four weeks.
4. Receptionist and booking role pack as the small demonstration that roles are packs. One week.
5. MCP server and phone-line channel. Two weeks each.

The insurance product keeps shipping throughout; the pack boundary is extracted underneath it, not in place of it.
