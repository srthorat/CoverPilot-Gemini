# Making CoverPilot market-ready

Written 6 Nov 2026. What stands between the hackathon build and a product an Indian insurer or distributor could put in front of real customers. Ordered by what blocks a pilot first. Regulatory points are what we understand today and must be confirmed with counsel before any real customer.

## 0. What is already market-grade

Typed, allow-listed actions with Wonder verification and revert; Confirm or Undo on material answers; step gate on the server; blur-first identity shield with a leak probe; proposals encrypted in the browser, server stores ciphertext; rate limits, origin checks and size caps on every route; 22 of 22 acceptance checks across three browsers; 112 plus 283 unit tests in CI; a one-image Docker deploy with a deploy script; a traffic and spend monitor. These do not need rework, they need the evidence and the surrounding controls below.

## 1. Evidence a buyer will ask for (4 to 6 weeks, no insurer needed)

- **Real documents.** The identity shield has been tuned on three layouts and 14 generated cards. Run it on real PAN, Aadhaar and salary slips from volunteers under a written consent and a privacy review, publish the leak-probe results, fix what fails. Until this is done the own-files path stays labelled untested.
- **Guardian scorecard.** Trap policies with planted errors, scored as errors caught and false "verified"; a verified-citation ratio where every citation is checked verbatim in the document. Run nightly by an evaluation agent, published in the README.
- **Baseline comparison.** The same sample flow with a single prompted Spark and no verifier, published with its misses, so the architecture's cost is justified by a number.
- **Human baseline.** Ten people filling the same application by hand versus with the agent: time, typed fields, errors against documents. The README's "manual column not measured" line becomes a table.
- **Language quality.** Marathi ASR word error rate is 34% against 1% for Hindi. Keyword biasing with domain terms and Indian names, a buffered re-transcribe on empty turns, and a measured retest. Decide whether Marathi ships at launch or after.
- **Longer policies.** The Guardian has read a 4-page sample. Test on real 30 to 60 page policy wordings from public insurer sites (they are public documents), with chunking and page citations checked.

## 2. Privacy and data protection (must be in place before the first real customer)

- **DPDP Act 2023.** Consent notice naming purpose, data categories, retention and the processors (Meta, Google, Modal, Cloudflare); a withdrawal path; a grievance officer; children's data excluded; breach process. Map every field the app sends anywhere (the README's "what leaves the browser" table is the start) into a data-flow record.
- **Processor terms.** Meta's retention of API inputs is unverified in our README. Get the written terms for the Meta Model API, Google Cloud TTS and Modal; if any cannot commit to no-training and bounded retention, that model path needs a self-hosted alternative (Muse Spark Open already runs for the Guardian; it can run for OmniCB too).
- **Data residency.** Modal runs the Guardian in us-west; Meta's API edge is Singapore for the host. An insurer may require India-resident processing. Options: Modal region selection or a self-hosted Spark Open on Indian GPU capacity; keep the Mumbai EC2 host.
- **No contributor variants, stated and tested.** A CI check that fails if any model name ends in `-contributor`.
- **Client-side masking** of Aadhaar, PAN and phone patterns before upload as a second layer in front of the server-side blur.
- **Retention.** Define it: proposals expire from the vault after N days unless resumed; audit records kept as required by the insurer; logs never contain transcripts (already enforced).

## 3. Regulatory position (confirm with counsel; this determines who the customer is)

- **Who we are.** The cleanest path is a technology vendor to a licensed insurer or to a licensed intermediary (corporate agent, broker, or a POSP network). CoverPilot does not solicit or sell on its own; the insurer's or intermediary's licence covers the sale, and our role is the assisted application and the independent review. Selling direct to consumers would need an intermediary licence or a partnership that holds one.
- **Proposal form and e-proposal rules.** The insurer's proposal form governs; our Step 1 to 5 must map to it field for field, with the insurer's product rules and premium tables replacing our illustrative ones.
- **KYC.** We never take Aadhaar or PAN numbers by voice and the customer types them. A real flow needs the insurer's KYC path: CKYC lookup or Aadhaar-based e-KYC through the insurer's licensed arrangement; our identity shield becomes a pre-check that reduces re-work, not the KYC itself.
- **E-signature and payment.** Aadhaar eSign or a digital signature through the insurer's provider; payment through the insurer's gateway. Both stay with the customer, as now; we integrate, we do not process.
- **Disclosures and advice.** The Guardian explains wording and flags possible issues; it must not be positioned as advice. Legal review of every spoken and written disclaimer, in all three languages, against IRDAI advertisement and disclosure norms.
- **Grievance.** A customer-facing grievance channel and the insurer's GRO details in the app.
- **AI-specific guidance.** Track IRDAI's and the sector regulator's positions on AI in customer interactions and on recorded consent for voice sessions; keep the audit certificate as the record of what the agent did.

## 4. Integration with an insurer (the pilot)

- **Product.** One term-life product from one insurer: their proposal form, rate table, rider rules, underwriting questions, policy wording. Our fictional NexaSure product becomes a configuration, not code.
- **APIs.** Quote and premium calculation, proposal submission, status, policy document retrieval. Our server-side step gate and typed actions map onto their validation rules; discrepancies in rules become findings for the customer, not silent overrides.
- **Policy documents.** The Guardian reads the insurer's real wordings; the deterministic checks (grace, free-look, suicide clause, Section 45, nomination) are verified against the insurer's product by their compliance team.
- **Underwriter hand-off.** Cases already produced on the presenter panel flow into the insurer's underwriting queue; the Underwriter Copilot agent (see spec) is the natural follow-on.
- **Success criteria for the pilot.** Completion rate against the insurer's current form; typed fields per application; errors against documents at claim time (long-run); time to proposal; customer satisfaction on the voice experience; Guardian findings per policy and what customers did with them.

## 5. Reliability and scale

- **Voice capacity.** One container holds 8 conversations on 4 cores and stalls at 12; the root cause of the stall is unknown. Find it, then run N containers behind a sticky load balancer with health-based routing; the busy message stays as the last resort.
- **Latency budget.** Spark at low effort gives 4 to 6 s to first token on a small prompt and 9 to 30 s on the full agent prompt at medium; at low the full prompt needs measuring and the prompt itself needs trimming (knowledge chunks on demand, shorter tool specs). Target: first words in under 3 s (the acknowledgement does this), full answer in under 8 s at the 90th percentile.
- **Upstream failure.** Meta API timeouts and 5xx are shown as Meta errors today (by design, no silent fallback). For production: retries with budgets, a status banner, and a decision on whether Spark Open can serve OmniCB when the API is degraded.
- **Modal.** Keep the Guardian endpoint warm during business hours, cold otherwise; measure cost per review; set the spending cap.
- **TTS.** Google is the one non-Meta dependency and a per-character cost; replace with a Meta voice when one exists, or self-host an open TTS for Hindi and Marathi.
- **Observability.** The monitor script becomes alerts: session failures, latency percentiles per model, 429s, spend per day, with a dashboard the insurer can see.

## 6. Security

- **Authentication.** Customer accounts with OTP for anything beyond a single anonymous session; rate limits per account rather than per IP; the resume code stays as the device-switch path.
- **Keys and secrets.** Managed secrets (AWS Secrets Manager or the insurer's vault) instead of an env file on the host; key rotation; the TURN credentials already short-lived.
- **Testing.** An external penetration test on the web app and the voice signalling path; prompt-injection suite expanded beyond the 9 live cases and run in CI against recorded responses.
- **Audit.** Hash-chained records of every agent action and every Guardian review, hash on the audit certificate, so a customer or regulator can verify the record was not changed.
- **Compliance posture.** ISO 27001 or SOC 2 is what procurement will ask for; start the gap assessment early because it is a calendar problem, not an engineering one.

## 7. Cost model

- The presenter panel already counts tokens per model per session. A full application in the demo is on the order of 30 thousand Spark input tokens and 7 thousand output tokens across 11 calls, 3 Wonder calls, 2 SAM calls, about 50 TTS calls, and one Guardian review of about 5 to 7 GPU-seconds on Modal. Put the published Meta prices against those counts to get a cost per application; the whole hackathon, including every recording and load test, spent $90.94 on Meta and $0.46 on Modal, so the per-application cost is cents, not rupees of concern.
- Price to the insurer per completed application or per month per seat for distributors; the Guardian as a per-policy fee or bundled.

## 8. Product gaps a customer notices

- Phone-first layout (the demo is desktop Chrome).
- A real resume-later experience by SMS or WhatsApp link.
- Hand-off to a human advisor mid-call with full context.
- The Companion and the Claims Guardian (see the spec), which turn a form-filler into a lifetime relationship.
- More Indian languages after Marathi is fixed: Tamil, Telugu, Bengali, Kannada, Gujarati, in order of insurance market size.

## 9. Sequence

1. Weeks 1 to 6: evidence (section 1) and privacy groundwork (section 2), in parallel. No insurer needed.
2. Weeks 4 to 10: counsel review (section 3) and conversations with two or three insurers or a broker; pick one for a sandbox pilot.
3. Weeks 10 to 20: integration (section 4) and scale work (section 5) against the pilot's product.
4. Weeks 16 to 24: security review and compliance gap assessment (section 6); pilot with real customers under the insurer's licence.
5. After the pilot: the new agents, starting with the Disclosure Companion.
