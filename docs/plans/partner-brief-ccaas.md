# CoverPilot for contact centres

A transaction agent for your platform: it completes the regulated application with the customer and reads the policy back before they sign. Your platform keeps the conversation, the routing, the recording and the human agents. CoverPilot adds the part no conversational AI agent does.

## The gap in every contact-centre AI agent today

Conversational agents answer questions, qualify leads, take renewals and route calls. When the customer wants to buy a term-life policy, a loan or a SIM, the transaction still happens on a form, by hand, with the agent reading fields aloud and typing. Errors on that form surface at claim time; the policy the customer signs is rarely read. CoverPilot is the agent for that transaction.

## What it does inside your platform

**Agent-assist mode (first deployment).** Your human agent is on the call. CoverPilot listens on the same session, fills the insurer's application from the conversation, and shows every action on the agent's desktop with a Confirm or Undo on anything material (income, health declarations, nominees). Identity numbers are never taken from speech; the customer enters them on a secure link or the agent types them. Documents the customer sends fill fields without overwriting what was typed; a mismatch becomes a card, never a silent change. The handle time and error rate are measurable from the first week.

**Self-service mode (second deployment).** Your routing sends new-policy and policy-review intents to CoverPilot on the phone line or in a web widget, in English, Hindi or Marathi. The customer talks; the form fills; the customer confirms what matters; a warm transfer to a human carries the full context when the customer asks or when a rule stops the agent.

**Independent review (both modes).** Integrity Guardian reads the proposed policy, compares it with the application and with the regulator's rules, and tells the customer what it found with the page for every finding: a premium that differs from the quote, a missing nominee, an exclusion worth asking about. It never changes the application and never predicts a claim.

## Why it is safe to put in front of a regulated customer

- Every action is typed and allow-listed. A second model checks each one; a rejected action is reverted; the browser confirms the value actually changed.
- Material answers wait for a human Confirm. A spoken "yes" does not count.
- No step can be skipped while something required is missing.
- Identity documents are blurred in the browser; only redacted copies reach any model; the sharp image never leaves the device.
- The reviewer is a separate model with a separate prompt and knowledge base; its comparisons run in code and every finding cites a page.
- Nothing is submitted, signed or paid by the agent.
- An audit certificate per session lists every action, every verdict and every confirmation.

These are enforced on our server, not in the prompt and not in the widget, so neither your integration nor the customer's browser can turn them off.

## How it plugs in

- **Telephony:** your SIP or WebRTC leg into our voice transport; no second carrier, no new numbers.
- **Agent desktop:** a widget in your agent workspace; one script tag plus three attributes on the form fields; a CI test your engineers run to confirm the integration.
- **Routing and transfer:** intent in, warm transfer out with context (transcript, form state, open findings) through your transfer API; our session can be resumed from a code on any device.
- **Recording and QA:** your recorder keeps the audio as it does today; our records are the typed actions, verdicts and confirmations, hash-chained, with the hash on the customer's certificate.
- **Identity and tenancy:** a short-lived session token per call minted from your backend with your tenant key; one tenant per insurer; configuration packs per product; data separated per tenant; processing in India.
- **Models:** Google Vertex AI in Mumbai under one service account; no consumer-tier endpoints; no training on customer data.

## What your customers get

- Fewer application errors at the point of sale, measured against your current channel.
- Shorter handle time on sales calls, measured in the agent-assist pilot.
- A customer who heard what the policy says before signing, with a readiness report they can keep.
- A record that stands up when a claim is contested.

## Commercial shape

Priced per completed application and per policy review, through your paper, with margin shared. No per-minute charge on top of your telephony. A marketplace listing or a bot connector, whichever your platform uses.

## Pilot

One insurer, one product, agent-assist mode, thirty days. We bring the integration, the packs and the measurement; you bring the queue and the agents. Success criteria agreed before day one: handle time, typed fields per application, mismatches against documents, agent satisfaction.

## What we need from you

A sandbox tenant on your platform, a SIP or WebRTC test leg, access to the agent-desktop extension framework, and a product owner for the thirty days.
