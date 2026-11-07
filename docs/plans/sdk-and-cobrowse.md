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

## 9. The one-line widget: lightweight and secure by construction

Target: the Vapi install experience with none of its trust model. One tag, under 40 KB gzipped on first paint, no secret on the page, nothing the host page or a third-party script can turn against the customer.

### The install

```html
<script src="https://cdn.coverpilot.example/v1/widget.js" async
        data-tenant="nexasure" data-pack="term-life-in" data-lang="hi"></script>
```

Or the custom element, for hosts that prefer markup:

```html
<script type="module" src="https://cdn.coverpilot.example/v1/widget.js"></script>
<coverpilot-widget tenant="nexasure" pack="term-life-in" lang="hi"></coverpilot-widget>
```

That is the whole install. The three `data-cp-*` attributes on form fields (section 4) are optional: without them the widget runs the Guardian (document review, questions by voice) and the receptionist roles; with them the co-browse agent can fill the host's form.

### Lightweight

- **A loader, not the app.** The tag is a 4 KB loader that paints the launcher button at once and fetches the rest only when the customer taps it. Nothing runs until there is consent to a session.
- **Budget enforced in CI:** loader under 5 KB, core bundle under 40 KB gzipped, Pipecat client and WebRTC transport loaded lazily on session start, rrweb-snapshot loaded only for a form session, no framework in the bundle. A size check fails the build.
- **Zero dependencies at runtime** in the loader; the core pins a handful and vendors them.
- **Closed shadow root** for the overlay: no CSS in or out, one namespaced global, passive listeners; the host page keeps its performance and the widget keeps its look.
- **Subresource Integrity:** the snippet we hand the host carries an `integrity` hash and `crossorigin="anonymous"`; the CDN serves immutable versioned files; `v1` is a stable alias with a changelog, and a host can pin an exact version.

### Secure

The tenant id on the page is public by design; it identifies, it does not authorise. Everything that authorises happens between the host's server and ours, or inside our server.

- **Session minting without a page secret.** On launch the widget asks the host's own backend for a session token (`tokenUrl`, one endpoint the host adds, which calls our API with the tenant's secret key). We issue a short-lived JWT bound to the tenant, the origin, the pack and the allowed roles. The widget then connects with that token. If the host does not want a backend endpoint, the fallback is a public tenant key restricted by origin allow-list and per-origin rate limits, like Vapi's public key, with a clearly weaker guarantee and a lower quota.
- **Origin allow-list** per tenant checked at token issue and at WebRTC signalling. A copied snippet on another domain gets nothing.
- **Nothing in the page can escalate.** The allow-list of actions, the judge, the Confirm gate for material fields, the step gate, identity masking and rate limits all run on our server from the state the widget reports. A tampered widget can under-report the page; it cannot make the agent do more.
- **Privacy defaults.** Unmarked fields are invisible to the agent. Identity-marked values never leave the browser except blurred or masked, as today. The screen state sent is the marked region's rrweb-snapshot with identity values masked at capture; no screenshots unless the pack enables them and the customer sees the panel of what was sent.
- **Consent first.** The launcher explains the session, names the provider, and lists what will be sent before the microphone is requested. Microphone permission is requested on tap, never on load. A visible session indicator, Pause sharing, Revoke control and End session are always one tap away, and the customer can download the audit certificate.
- **Content Security Policy friendly.** One script host, one connect host, one media host, documented; no inline scripts, no `eval`, nonce support for hosts with strict CSP.
- **Isolation from the host and from other scripts.** The widget never reads cookies, storage or forms outside the marked region, never injects into the host's frames, and runs its own state in a module scope. A compromised third-party script on the host page can see the widget's DOM but cannot reach its token (held in a closure, used once to open the transport, never stored).
- **Signed and versioned.** Every build is signed, carries a software bill of materials, and the changelog states what changed in the security surface. A `v1` alias never changes behaviour across a major version.
- **Compliance recording and supervision are tenant options, off by default,** and when on, the customer sees them (section 7).

### What the host's backend endpoint looks like

```
POST /api/coverpilot/session        (host's server, any language)
  -> POST https://api.coverpilot.example/v1/sessions
       Authorization: Bearer <tenant secret key>
       { "origin": "https://insurer.example", "pack": "term-life-in", "lang": "hi", "customerRef": "opaque-id" }
  <- { "token": "<short-lived JWT>", "expiresIn": 300 }
```

Ten lines in Node, Python or Java; we ship the three as examples.

### Why this is both lighter and safer than the extension or remote-browser routes

The widget runs in the customer's own browser, on the customer's own page, with a token that opens one session and nothing else; every rule lives on our server; and the only thing the page needs to know is who the tenant is. There is no debugger banner, no installed software, no proxied pixels, no secret to leak.

## 10. Cross-browser and mobile

Today's evidence: the acceptance suite passes 22 of 22 in Chromium and Firefox; WebKit runs the non-voice checks only because Playwright's WebKit has no fake microphone; phone layouts are emulated (iPhone 13, Pixel 7) for layout and touch, not for real audio. The widget has to close that gap, because most Indian customers will open an insurer's site on a phone, usually Chrome on Android or Safari on iOS, often on a slow connection.

### Support matrix the widget commits to

| Browser | Target | Notes |
|---|---|---|
| Chrome, Edge (desktop and Android) | Full | Reference platform |
| Safari (macOS, iOS, iPadOS) | Full | The hard one: see the Safari list below. Every other browser on iOS is WebKit underneath, so iOS Chrome and iOS Firefox inherit the same rules |
| Firefox (desktop and Android) | Full | Already green on the acceptance suite |
| Samsung Internet, Mi Browser, other Chromium-based Android browsers | Full, tested on the two with the largest share in India | Chromium underneath; the differences are permission prompts and autoplay |
| In-app browsers (WhatsApp, Instagram, Facebook, LinkedIn webviews) | Text and review paths; voice where the webview allows the microphone, otherwise a one-tap "open in your browser" link | Many webviews block `getUserMedia`; detect and degrade, never fail silently |
| Browsers without WebRTC or with the microphone blocked | Typed path plus the Guardian | The same pipeline already accepts typed text |

### Safari and iOS specifics, all handled in the widget

- **Microphone and audio unlock only on a user gesture.** `getUserMedia` and `AudioContext.resume()` run inside the tap handler of the launcher, never on load or after an await that leaves the gesture. One tap grants both.
- **Autoplay.** Agent audio plays through a single `<audio>` element created and primed (played silent) during the same tap, then reused for the session; otherwise iOS mutes the agent's first words.
- **Silent switch and route changes.** Playback uses the media category that respects the ring/silent switch where the browser exposes it; AirPods and speaker switches are survived by re-binding the output on `devicechange`.
- **Background and screen lock.** iOS suspends WebRTC when the tab is backgrounded or the screen locks. The widget pauses the session visibly, keeps the vault state, and resumes with one tap; the agent's server side treats it as a pause, not a drop, for up to the idle timeout.
- **Sample rates and codecs.** Opus over WebRTC everywhere (already); no `MediaRecorder` dependency in the customer path (Safari's support is partial), so recording is server-side when it is on.
- **Permissions UX.** Safari asks each time by default; the launcher explains before asking, and the widget detects a denial and shows the typed path with a "turn the microphone on in Settings" hint instead of an error.
- **Viewport and keyboard.** `100dvh` layouts, `visualViewport` listeners so the Confirm card and the transcript strip stay above the on-screen keyboard, no fixed-position element that the keyboard pushes off screen, `viewport-fit=cover` with safe-area insets.

### Mobile design rules

- **The overlay is a bottom sheet on phones**, a side panel on tablets and desktop; the host page stays usable behind it; the second cursor becomes a highlight ring plus a short scroll-to, since a cursor on a touch screen means nothing.
- **Touch targets** 44 px minimum for Confirm, Undo, Pause, Revoke, End, and the language switch.
- **Low bandwidth.** Opus at 16 to 24 kbps for the voice, the rrweb-snapshot of the marked region only, no screenshots by default; the loader and core budgets from section 9; the core served from an India edge. Works on 3G; the typed path works on 2G.
- **Battery.** No polling loops; VAD and turn detection run server-side; the overlay sleeps when the sheet is collapsed.
- **Accessibility on mobile:** VoiceOver and TalkBack paths for every control, captions for every spoken line, reduced-motion respected.
- **Phone cameras for documents.** The identity shield runs on a camera capture through `<input type="file" accept="image/*" capture="environment">`, resized and blurred in the browser before anything is sent; HEIC from iPhones converted client-side.

### How it is proven

- **Real devices, not only emulation.** A device lab run on every release: iPhone (Safari), one Samsung and one Xiaomi on Android (Chrome, Samsung Internet, Mi Browser), one iPad, desktop Chrome, Safari, Firefox and Edge. Cloud device farms (BrowserStack or AWS Device Farm) for the long tail.
- **Voice on real hardware.** A test harness plays recorded Hindi, Marathi and English utterances through the device's audio path and checks the reply language and latency, replacing the fake microphone that WebKit lacks.
- **Playwright stays the regression gate** across Chromium, Firefox and WebKit for everything that does not need a real microphone; the mobile layout spec grows to cover the bottom sheet, the keyboard and the permission-denied path.
- **Published matrix** in the docs with the last-passed date per browser and device, and a "known limitations" line per row, like BROWSER_SUPPORT.md does today.

## 11. Cobrowse.io, assessed against what we are building

Cobrowse.io is a commercial human-to-human co-browse product: a web SDK, native iOS and Android SDKs, React Native, Flutter, Xamarin and Windows packages, an agent console where a support person connects to a user's device, redaction and full-device modes, and an enterprise self-hosted edition (a Helm chart) for banks that cannot use the cloud. The SDK repositories are public on GitHub, but the mobile ones ship compiled binaries, the server is a hosted service or a licensed self-hosted edition, and the docs do not state an open-source licence for the SDKs; treat it as proprietary with public client code.

| Question | Cobrowse.io | CoverPilot widget |
|---|---|---|
| Who is on the other end | A human support agent in a console | An AI agent under typed, verified actions |
| What is shared | The user's screen (DOM or full device) to the human | Structured state of marked fields to the model; no pixels by default |
| Who acts on the page | The human, with remote control | The agent, through an allow-list, a judge and Confirm cards |
| Mobile apps | Native SDKs for iOS, Android, Flutter, React Native | Web only today; see below |
| Self-host | Enterprise edition | Our server is ours; single-tenant deployment for a bank is a packaging task |
| Licence | Proprietary, licence key, per-seat or per-session pricing | Ours |

**What to learn from it**
- The install shape (one script with a licence key, `start()`), the free licence key to try, and the "test on a public domain, not localhost" advice are the right developer experience; we match them.
- Redaction by CSS selector and a consent prompt before any session are table stakes; ours are stronger (masking before anything leaves the page) and must be as easy to configure.
- Full-device share exists because support agents sometimes need to see outside the tab. We do not: the agent only ever needs the marked form, which is the privacy argument in our favour.
- The native SDKs are the real gap. A bank's customers live in the bank's app, not its website.

**Where Cobrowse.io could sit next to us, not instead of us**
- As the **live supervision** channel of section 7: when a customer asks for a human, a Cobrowse.io (or similar) session hands the screen to a support person while our agent pauses. We do not need to build human co-browse; we need an integration point for it, and their SDK is one of two or three to support behind one interface.
- As the **compliance pixel recording** option, where an insurer already licenses it.

**Why not build on it**
- It cannot be the runtime for an AI agent: there is no API for a program to act on the page through it, only a human console. Our action layer would sit beside it, not on it.
- It mirrors the screen to a server by design; our design sends the least possible. Building on a screen-mirroring core would reverse the privacy story that distinguishes us.
- Proprietary licence and per-seat pricing on the path every session takes.

### Mobile apps: the native SDK plan

The widget is web-first, and most Indian insurance and lending journeys start in a webview or a browser, so the widget covers the first year. For partners whose customers are inside a native app, the plan is a thin native wrapper around the same contract, not a second product:

- **Webview-first.** The widget runs inside the app's webview (WKWebView, Android WebView) with the host app granting microphone permission and passing the session token through a bridge. This is how most banking apps embed partner journeys today and needs no native SDK from us beyond a documented bridge.
- **Native SDK, when a partner needs native screens.** iOS (Swift), Android (Kotlin), and one cross-platform package (Flutter or React Native, chosen by the first partner) that: opens the WebRTC session with the same short-lived token, exposes the typed-action contract against the app's own views through a small adapter the app registers (field id, type, material, identity), renders the overlay natively (bottom sheet, Confirm cards, highlight), and reports screen state as the same structured snapshot. The server, the rules and the packs stay identical, which is the point of putting every rule server-side.
- **Not before Phase 4** (platform-generalisation.md); the webview bridge is a Phase 3 item alongside the phone line.

## 12. Cobrowse.io, read in depth: agent SDK, JWTs, redaction, and their new AI offering

Read from docs.cobrowse.io on 7 Nov 2026 (custom integrations, agent SDK and its API reference, sample snippets, JWT authentication, web redaction, the AI pages, and the documentation index).

**Agent-side SDK (`cobrowse-agent-sdk`, npm).** A `CobrowseAPI` object with `devices.list/get`, `sessions.create/get/list`, `recordings`, `users`, and `attachContext(iframe)` returning a `RemoteContext` with `setTool` (laser, drawing, control), `setRemoteControl('requested')`, `setFullDevice`, `endSession`, `clearAnnotations`, `androidBack`, `androidHome`, and events `session.updated`, `screen.updated`, `error`. Sessions have `state`, `code`, `full_device`, `remote_control`. Recordings expose `events()` and `video`. There is **no method that injects input, text, clicks or DOM changes into the end user's page**; control happens through the Cobrowse-rendered iframe, and remote control is requested, then approved by the user.

**Authentication.** RS256 JWTs signed with a key pair from the dashboard: `iat`, `exp` (at most a day), `aud` = `https://cobrowse.io`, `iss` = licence key, `sub` = the support agent's email, optional `displayName`, `role` (`agent` or `administrator`), and a `policy` claim that restricts which devices a token may list and connect to. SAML 2.0 and SCIM for enterprise users. Self-hosted instances can set an instance policy that limits what any token can do.

**Redaction.** `CobrowseIO.redactedViews` takes CSS selectors (optionally scoped to URL globs); `unredactedViews` lists exceptions; "private by default" is `body` redacted with exceptions; a dashboard override fixes missed fields in production; a Redaction Playground to test. The docs do not state where redaction happens or what the agent sees in place of redacted content; that must be verified before relying on it for identity data.

**AI, added in 2026.** Two things we had not seen:
- **Cobrowse virtual agents**: AI agents for chat and voice that appear as a widget when Cobrowse starts, configured in the dashboard and set in code via `CobrowseIO.virtualAgent`. Production agents require an ElevenLabs account and key; telephony, personality, voice, branding and extra MCP integrations are configured in ElevenLabs. Trial agents are free with unstated limits and do web search; production agents need a knowledge base. Billed separately. The docs do not say whether a virtual agent can see or control the user's page.
- **Cobrowse MCP**: an MCP server at `https://cobrowse.io/virtual-agent/1/mcp` (Streamable HTTP, Cobrowse JWT bearer) so that "AI agents cobrowse with users". The tool list is not published on the page.

**What this changes.** Cobrowse.io has started down our road: an AI voice agent inside a co-browse session, via ElevenLabs and MCP. From the public docs it is a conversational agent beside the screen-share, not an agent that acts on the form under verification, and the page-control path is still the human remote-control iframe. It confirms three things: the category is real and vendors with distribution are entering it; a JWT-with-policy model and selector-based redaction are what enterprise buyers already accept, so ours must be at least that easy; and the gap we fill is unchanged: verified actions, Confirm on material answers, identity never leaving the device, and a document reviewer. It also strengthens the hand-off story: their MCP and agent SDK are the interface through which a CoverPilot session can hand a customer to a human support agent in a Cobrowse-equipped contact centre.

## 13. Google's reference architecture, read from the code

Repository: `github.com/AmirMK/live-agent-web-interaction` (an individual Google Cloud author; published on the Google Cloud Medium channel in September 2026; no licence file, 40 commits, last push 4 Sep 2026). A FastAPI WebSocket proxy (`backend/proxy_server.py`) bridges a browser widget to the Gemini Live API; a mock phone store (`mock_phone_store/`) hosts the widget (`public/agent-widget.js`, a React bundle), an AudioWorklet (`pcm-processor.js`) for 16 kHz PCM capture, and a `dom-controller.js` that exposes `window.PhoneAgentController` with `getScreenContent`, `enterFormData`, `highlightElements`.

**What is worth taking**
- The **tool shape**: three tools, `get_screen_content` (page state as text), `enter_form_data(field_name, value)` and `highlight_elements(element_texts)`, declared to the Live session as function declarations; the model emits `toolCall.functionCalls`, the proxy forwards them to the browser as `{type: "tool_call"}`, the browser answers `{type: "tool_response"}`, the proxy returns `toolResponse.functionResponses`. This is the Live-API equivalent of our typed actions and screen-state injection, and it is the loop our port needs. Our adapters replace their hard-coded selectors with the `data-cp-*` marks, our screen state replaces their text scrape with the rrweb-snapshot, and our allow-list and judge sit on the proxy before any `tool_call` is forwarded.
- The **system-prompt rules** worth keeping: call `get_screen_content` first, ask for confirmation before a search, never reveal internal IDs. Their confirmation is a prompt rule; ours is a Confirm card enforced in code.
- The **audio path**: 16 kHz PCM in through an AudioWorklet, 24 kHz PCM out, `interrupted` forwarded for barge-in, input and output transcriptions forwarded for the on-screen text. These are the Live API's native formats (confirmed on the Vertex overview: 16-bit PCM 16 kHz in, 24 kHz out; function calling, barge-in and transcription supported on `gemini-3.8-live`, which is GA).
- The **Cloud Run deploy** with least-privilege service accounts (proxy: Vertex AI User and Log Writer; store: Storage Object Viewer) as the shape of a production deployment.

**What must not be taken**
- Model: it hard-codes `models/gemini-2.5-flash-native-audio-preview-12-2025` on the consumer `generativelanguage` WebSocket with the API key as a query parameter. We use `gemini-3.8-live` on Vertex with a service account.
- Security, every item of which is disqualifying for a bank: the `/ws` endpoint has no authentication; the API key travels in the URL and can also be typed into the widget by the end user; CORS is `*` with credentials; TLS verification to Gemini is disabled; user speech, full page content and tool responses are written to a log file on disk; no rate limiting, no session resumption, no tool-call timeout.
- The DOM controller: hard-coded selectors for one store, direct `.value` assignment (breaks React-controlled inputs; the native setter is needed), no confirmation, no verification that a change took effect, no overlay (a CSS class on the card), no timeout on highlights.
- No consent flow, no redaction, no privacy statement, no licence.

**Verdict.** It is the right loop on the right API and it was published by Google Cloud, which is the line we wanted; it is also a demo whose security and DOM layers are the opposite of ours. The port takes the tool loop and the audio path, and keeps everything else from our stack: the WebRTC transport through Pipecat's Gemini Live service (Pipecat already wraps the Live API over WebRTC, so the proxy's raw WebSocket is unnecessary), the short-lived session token, the allow-list and judge, the Confirm cards, the identity shield, the step gate, and the rrweb-snapshot screen state.

**Two facts to pin before the port.** The Live API overview lists 24 languages without naming them; Hindi and Marathi support on `gemini-3.8-live` must be confirmed on the languages page or by a test call before the language plan is committed. And the Vertex docs route the browser through a backend; whether an ephemeral token allows a direct browser connection is not stated, so the plan keeps the server-side transport either way.
