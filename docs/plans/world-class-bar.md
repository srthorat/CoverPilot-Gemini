# The world-class bar

Written 6 Nov 2026. Market-readiness.md gets CoverPilot to a pilot in India. This note is the bar above that: what has to be true for a customer anywhere to choose it and a regulator anywhere to trust it. Each item names the measure and where we stand today.

## 1. Outcomes, not features

| Measure | World-class | Today |
|---|---|---|
| Claims contested for non-disclosure, per 1,000 policies sold through the agent | Lower than the insurer's own channel, shown on a published dashboard after the first policy year | Not measurable yet; the Companion and the Policy Vault are what make it measurable |
| Application completion rate | Above 80% of started sessions, by language and device | Machine-paced lower bound only |
| Values differing from the documents at claim time | Zero, with the audit certificate as the proof | Zero in three demo runs |
| Customer-reported understanding of the policy before signing | A one-question survey after the Guardian, above 90% "I understood what I signed" | Not asked |
| Time to a drafted grievance after a denial | Under 20 minutes from upload | Claims Guardian not built |

World-class products publish these numbers whether or not they are flattering, with the method.

## 2. Evidence that survives an audit

- Scorecards for every agent (planted-error documents, errors caught, false findings, verified-citation ratio), run nightly by the evaluation agent, history kept, published.
- A pre-registered comparison against a plain prompted model and against a human, repeated on every provider or model change.
- Model non-determinism measured (same input, repeated runs) and shown as a number next to the verifier's results.
- An external audit of the identity shield on real documents, under consent, by a named third party, with the report public.
- Record-and-replay: every demo or disputed session can be rebuilt offline from its recorded model responses and hashes.

## 3. Trust by construction, stated in one page a regulator can read

- The eight rules every pack obeys (typed actions, second-model judge, revert, browser-confirmed change, human Confirm for material effects, identity never by voice and masked before any model, reviewer never changes the application or predicts outcomes, every finding cited) as a signed policy document, versioned, with a CI check per rule.
- A model card per agent: models, prompts' purpose, what the agent may and may not do, known failure modes, languages and their measured quality, data retention.
- Incident process: what happens when a model misreads a document or an action slips past the judge; disclosure to the customer; the fix and the regression test.
- Bias and fairness testing: ASR accuracy across Indian accents, ages and genders, and across the languages offered; document-reading accuracy across card layouts and print quality; published, with the gaps.

## 4. Privacy that a European or American reviewer would pass

- DPDP today; GDPR-grade controls as the design target: data minimisation by default, purpose limitation per model call, retention schedule enforced in code, a customer export and delete that actually works, a processor list the customer can see in the app.
- Residency per deployment: India on Vertex Mumbai; EU or US regions as configuration, not a rewrite.
- No consumer-tier endpoints, no training on customer data, enforced by a CI check on endpoint hosts and model IDs.
- Hash-chained records with the hash on the customer's certificate, so the customer, not only the insurer, can prove what was declared.

## 5. Reliability like a utility

- Service levels: first words under 2 s at the 90th percentile; full answer under 6 s; Guardian review under 15 s for a 60-page policy; 99.9% session availability monthly; published monthly with misses explained.
- Capacity: horizontal voice containers behind a sticky load balancer with health-based routing; a measured, not guessed, limit per container; load tests in CI.
- Graceful degradation: provider slowness is shown as a status line, never hidden behind a fallback the customer cannot see; a typed-text path when audio fails; resume from the vault after any interruption.
- Observability a partner can read: per-model latency and cost, verifier refusals, Confirm cancellations, session drop-offs by step, all on a dashboard with alerts.

## 6. Accessibility and reach

- WCAG 2.2 AA on the web app (the axe run exists; make it a release gate), screen-reader paths for every Confirm card, captions for every spoken line.
- Phone-first layout, low-bandwidth mode, and the phone-line channel for customers with no browser.
- Languages by insurance market size, each with measured ASR and reply quality before it is switched on, and a visible "this language is in preview" label until it passes the bar.
- Plain-language reading level for every spoken explanation, checked in CI against a target grade level per language.

## 7. Security that passes procurement

- ISO 27001 or SOC 2 Type II; annual external penetration test with the summary public; a vulnerability disclosure policy; signed releases and a software bill of materials.
- Managed secrets, key rotation, least-privilege service accounts per model role, short-lived TURN credentials (already), per-account rate limits.
- Prompt-injection and document-injection suites run in CI against recorded responses and quarterly against live models.

## 8. Platform quality

- Domain packs with a published schema, a validator and a conformance suite; a pack does not load unless its scorecard passes.
- The adapter SDK with a reference integration, versioned, with a compatibility test a partner can run.
- An MCP server over the typed actions with the same server-side judge and Confirm, so no third-party agent gets more power than ours.
- Public documentation: architecture, the eight rules, the measurements, the model cards, the pack schema, the adapter guide, written for an engineer who has never spoken to us.

## 9. The product feel

- The agent never talks over a customer, never repeats itself, names the step when the language changes, and says "I do not know" when it does not.
- Every number the agent speaks is read from the form state after the action is applied, never from its plan.
- The customer can always see what was sent, to which model, and why (the identity-shield panel and the presenter view, made customer-friendly).
- One session, any device: start on a phone call, continue on a phone, finish on a laptop, with the vault code.

## 10. Order

1. Measure what we claim (section 2) and write the one-page trust policy (section 3). Four weeks, no partner needed.
2. Reliability and observability (section 5) and the accessibility gate (section 6), during the Gemini port.
3. Privacy to GDPR grade and the security programme (sections 4 and 7) alongside the first pilot, because they are calendar-bound.
4. Outcomes (section 1) become measurable with the Companion and the Policy Vault; publish from the first policy year.
5. Platform quality (section 8) with the second pack.
