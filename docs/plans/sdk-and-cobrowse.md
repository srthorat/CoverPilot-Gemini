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

## 7. If a full video of the co-browse session is needed

Three different needs, three different mechanisms; pick by purpose, because the privacy cost differs by an order of magnitude.

| Need | Mechanism | Privacy | Cost |
|---|---|---|---|
| **Audit and dispute replay** (what did the agent do, what did the customer confirm) | rrweb event stream of the marked region, with identity values masked at capture, plus the audio and the typed action log; replayed as a real DOM in a sandboxed player; exportable to MP4 by rendering the replay headlessly when a regulator wants a file | Smallest: only the marked DOM, no pixels, masking applied before anything leaves the page, a few hundred KB per session | Near zero at capture; rendering to video is offline and on demand |
| **Compliance recording of the customer's own screen** (some insurers require a pixel record of the sales interaction) | `getDisplayMedia` on the customer's side with explicit consent, captured in-browser with MediaRecorder and uploaded in chunks, or recorded server-side by a headless browser that joins the session as a silent viewer and records what the SDK renders | Largest: a pixel recording captures everything on the tab including unmarked fields; needs consent text, retention policy and masking by blanking marked identity elements before capture | Storage of video per session; consent flow |
| **Live supervision** (a human agent or supervisor watches in real time) | Classic co-browse: the rrweb live stream shown to the supervisor, or a WebRTC screen share from the customer, with the supervisor able to take the second cursor under the same Confirm rules | Medium: a human sees the screen; the same masking applies; the customer sees a "being observed" indicator and can stop it | A viewer seat per supervisor |

Recommendation: audit replay on rrweb for every session by default, pixel recording only where a partner's compliance rule demands it and only with consent, and live supervision as a pack option for the underwriter hand-off. The rrweb replay also produces the MP4 if one is asked for, so pixel capture is never the default.

## 8. Chrome DevTools Protocol: where it helps and where it does not

The DevTools Protocol (CDP) is what Puppeteer and Playwright drive. It gives a full DOM, the accessibility tree, screenshots, a frame stream (`Page.startScreencast`, and the newer `Page.startScreenRecording` for a real video stream), and trusted input (`Input.dispatchMouseEvent`, `dispatchKeyEvent`, `insertText`) that works even inside cross-origin iframes and on canvas. Three ways it could reach a customer's page, and only one is viable for us.

| Route | How | Verdict |
|---|---|---|
| **A script tag on the host page** (our SDK) | No CDP at all: a page script cannot attach a debugger to its own tab | CDP does not apply here; the SDK stays on DOM APIs, rrweb-snapshot and the shadow-root overlay |
| **A browser extension** with the `debugger` permission | `chrome.debugger.attach({tabId}, "1.3")` then CDP commands; allowed domains include DOM, DOMSnapshot, Accessibility, Input, Page, Overlay, Network | Works, and gives the strongest action layer (trusted input, accessibility tree, screencast). But a customer must install an extension, Chrome shows a "being debugged" banner for the whole session, only one debugger can attach at a time, Chrome only, and an extension that can read every tab is a procurement non-starter for a bank or insurer. Not for customers |
| **A server-side browser** (headless Chromium under Playwright, which is CDP) | The customer's session is proxied through a browser we run; the agent acts via CDP; the customer sees a screencast | This is a remote-browser product (the Browserbase pattern). Every keystroke and ID crosses our server as pixels and input events, latency on every click, and the customer's own browser is no longer the system of record. The opposite of our privacy design. No |

What CDP is good for in our product:

- **Internal use, already in place.** Playwright (CDP under the hood) runs the acceptance suite, the demo recorder, the dress rehearsal, the capacity test and the shield measurements. The recorder's screen video is a CDP screencast.
- **Compliance pixel recording, when demanded** (section 7): a headless browser that joins the session as a silent viewer and records with `Page.startScreenRecording` is cleaner than asking the customer for `getDisplayMedia`.
- **Live supervision with a true second cursor** (section 7): a supervisor's browser under our control can take trusted input via CDP on a replica of the page, under the same Confirm rules.
- **The adapter conformance test**: an integrator's fixture page is exercised through CDP in CI, where trusted input is exactly what a test wants.
- **Phase 4 option, agent-side browsing**: for a host that will not add the three data attributes, a server-side browser can read the page through `DOMSnapshot` and the accessibility tree and propose the marks, so the integration cost falls to zero for the host; the customer still runs the form in their own browser. A build tool, not a runtime path.

Decision: CDP stays on our side of the line (testing, recording, supervision, integration tooling) and never on the customer's side. The customer-facing SDK is a page script, because that is the only form a bank will accept and the only one that keeps the customer's browser as the system of record.
