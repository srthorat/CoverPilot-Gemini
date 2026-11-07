# Embedding CoverPilot in a customer's website: co-browse libraries and the SDK plan

Written 7 Nov 2026. Two questions: is there an open-source co-browse library we should build on, and what does the SDK look like when the agents run inside a customer's own site rather than ours.

## 1. What "co-browse" means for us

Classic co-browsing (TogetherJS, Zoom Cobrowse, rrweb live mode) mirrors one person's screen to another person. Ours is different: there is no second human. The agent needs to **see** the form as structured state, **act** on it through typed, verified actions, and **show** the customer what it is doing (the second cursor, the highlight, the Confirm card). That is a page-automation and presence problem, not a screen-mirroring problem. Nothing in the open-source co-browse space does the middle part, and it is the part that carries our rules.

## 2. Open-source libraries, assessed

| Library | What it does | Licence, state | Use for us |
|---|---|---|---|
| **Pipecat client SDKs** (`@pipecat-ai/client-js`, `@pipecat-ai/client-react`) | Browser client for a Pipecat voice agent: connect, mic, audio out, transcripts, server messages, and a UI layer with opt-in DOM handlers (scroll-to, highlight, select text, set input value, click, focus) that let the agent drive the host page | BSD-2, maintained by Daily, we already run Pipecat server-side | **Yes, the base.** Its DOM handlers are the generic version of our action layer; our allow-list, judge and Confirm sit in front of them. Vendor-neutral: works with our SmallWebRTC transport, no Daily account needed |
| **rrweb** (`rrweb`, `rrweb-snapshot`) | Serialises the DOM and streams mutations; replays as a real DOM, not pixels; node-id mirror on both sides | MIT, mature, powers PostHog and Sentry replay | **Yes, for two narrow jobs:** the agent's screen snapshot (today a screenshot plus hand-built state; rrweb-snapshot gives a structured, maskable DOM for the model) and record-and-replay of sessions for audit. Not for mirroring to a human. Known gaps: canvas, shadow DOM, nested iframes |
| **Copresence** | Cursor and scroll presence only, 10 KB, zero dependencies, closed shadow DOM, built to be injected into pages it does not control | Open source, small | Pattern to copy for the **cursor and highlight overlay** inside a third-party page (shadow DOM, one global, passive listeners). Too small to depend on |
| **TogetherJS** (Mozilla) | Full human-to-human co-browse with cursors, form sync, chat, WebRTC audio over a relay | MPL-2.0, effectively unmaintained since the 2010s, breaks on modern frameworks | No |
| **Zoom Cobrowse SDK**, Cobrowse.io, Surfly | Commercial screen co-browse with masking and annotation | Proprietary | No |
| **LiveKit Agents** | Alternative voice-agent framework and WebRTC stack | Apache-2.0, tied to LiveKit's media server | No; we are on Pipecat and SmallWebRTC |
| **Vapi web widget** | Drop-in `<vapi-widget>` script tag | Widget open, backend closed, per-minute pricing | No, but its one-line embed is the bar for our own install experience |

Decision: build the SDK on the Pipecat client SDK, use rrweb-snapshot for structured screen state and session recording, write our own overlay in a shadow root following Copresence's constraints, and keep every rule server-side.

## 3. The SDK, in layers

**`@coverpilot/core`** (browser, framework-free, one script tag or an npm package)
- Connects to our agent (SmallWebRTC through the Pipecat client), with a short-lived session token the customer's server fetches from ours; no secret in the page.
- Builds the screen state from the host page: fields marked with `data-cp-field`, steps with `data-cp-step`, material answers with `data-cp-material`, identity values with `data-cp-identity` (never spoken, masked before any model), plus an rrweb-snapshot of the marked region for the model's view.
- Executes typed actions on the real inputs after the server-side allow-list and judge have passed them, in a way the host framework notices (native setters plus input and change events, so React, Angular and Vue state update; TogetherJS's old failure was exactly this).
- Renders the overlay in a closed shadow root: second cursor, highlight ring, Confirm and Undo cards, the transcript strip, the "what was sent" panel, the language switch. One namespaced global, passive listeners, no CSS leakage either way.
- Emits events the host can listen to: `session`, `action`, `confirm`, `step`, `language`, `error`.

**`@coverpilot/react`**, `@coverpilot/vue`, `@coverpilot/angular`
- Thin wrappers: a provider, a hook, and components for the overlay slots; nothing that bypasses the core.

**Server side (ours, multi-tenant)**
- Session token endpoint with per-tenant keys and origin allow-lists; the voice agent; the judge; the step gate computed from the host's marks; rate limits per tenant; the pack loaded per tenant (insurance, lending, clinic intake).
- rrweb event ingestion for record-and-replay, encrypted at rest, retention per tenant.

**Review surface**
- The Guardian family needs no page integration: the host passes a document URL or the customer uploads; the result is rendered by the SDK overlay or by the host from the typed findings.

## 4. What the host integrator does

```html
<script src="https://cdn.coverpilot.example/sdk/v1/coverpilot.js"></script>
<form data-cp-form="term-life">
  <section data-cp-step="1" data-cp-step-name="Applicant profile">
    <input name="fullName" data-cp-field="full_name" />
    <input name="aadhaar" data-cp-field="aadhaar" data-cp-identity />
    <select name="income" data-cp-field="income_range" data-cp-material></select>
  </section>
</form>
<script>
  CoverPilot.init({ tokenUrl: '/api/coverpilot/session', pack: 'term-life-in', lang: 'hi' });
</script>
```

Three attributes and one init call. The pack's form definition maps `data-cp-field` names to its own fields; anything unmarked is invisible to the agent, which is the privacy default.

## 5. The non-negotiables, enforced where the host cannot reach them

The allow-list, the judge, Confirm for material fields, identity masking, the step gate and rate limits all run on our server from the state the SDK reports. A host page that lies about its marks can only make the agent see less, never more. The SDK is signed and versioned; a compatibility test the integrator runs in CI exercises mark discovery, one action per type, Confirm, and a language switch against a fixture page.

## 6. Order of work (sits in Phase 4 of provider-google.md, pulled earlier if a partner asks)

1. Extract the overlay and the action executor from `InsuranceApp.tsx` into `@coverpilot/core` and run our own form through it. The acceptance suite is the regression.
2. Mark discovery and the rrweb-snapshot screen state; the step gate reads marks.
3. Session-token service and tenant keys; origin allow-lists.
4. The script-tag build, the fixture page, the compatibility test, the integrator guide.
5. React, Vue and Angular wrappers.
6. Record-and-replay on rrweb events for audit.
