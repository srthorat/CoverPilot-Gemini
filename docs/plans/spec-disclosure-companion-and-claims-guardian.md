# Spec: Disclosure Companion and Claims Guardian

Two new agents for the CoverPilot swarm, written 6 Nov 2026 after reading the hackathon field (see meta-discord-ideas.md). They bracket the product we have: the Companion runs before the health declaration in Step 4, the Claims Guardian runs years later when a claim is contested. Both are built on the Guardian's engine (document reading with page citations, deterministic rule checks in code, versioned reviews, the same voice path in English, Hindi and Marathi) and both obey the platform rules: typed allow-listed actions, Wonder verification, Confirm for anything material, nothing stored that is not needed, no contributor model variants.

## 1. Disclosure Companion

**Problem.** Section 45 disputes are non-disclosure disputes. A customer ticks "no prior hospitalisation" because the box is small and the question is vague, and the family loses the claim for it. The current Step 4 asks three questions and a declaration; it does not help the customer remember or phrase.

**What it does.** Before the Step 4 checkboxes, the Companion walks the customer through their health and lifestyle history in their own words and turns it into a complete, specific declaration the customer approves line by line.

**Flow.**
1. The customer opens Step 4. The Companion speaks: it will ask a few questions so the declaration is complete; nothing is diagnosed or judged; the customer can stop at any time.
2. Questions come from a fixed, reviewed bank (the SomaMap rule): the model chooses the next question by ID from the bank given what has been said; it cannot write or reword a question. Bank topics: hospital stays and surgeries (with year), ongoing medicines, diagnosed conditions (named, not inferred), family history of heart disease, cancer, diabetes, stroke (parents and siblings), tobacco and alcohol in the last 12 months, hazardous work or sports, existing policies and any declined or rated proposals.
3. The customer answers by voice or text. The model extracts a typed `disclosure_item` (topic, value, year if any, the customer's exact words as the quote). A quote is kept only if it appears verbatim in the transcript (Unbluffable rule); otherwise the item is held for confirmation without a quote.
4. Each item appears as a card with the customer's words; the customer presses Confirm, Edit or Remove. Nothing enters the form without a click.
5. Code, not the model, maps confirmed items to the Step 4 fields and to the "additional disclosures" text, and marks the declaration as "prepared with the Companion on <date>, N items".
6. The Section 45 drawer opens as now; the customer ticks the declaration themselves.

**Output.** The Step 4 fields plus a disclosure record: items, quotes, timestamps, the question IDs asked, stored with the proposal (encrypted at rest as the proposal is today). This record is what the Claims Guardian cites later.

**Rules the model must not break (enforced in code).** No question outside the bank. No field changed without Confirm. No medical interpretation: the schema has no field for diagnosis, risk or advice, and an extra field rejects the whole reply (SomaMap's strict schema). No disclosure item without a topic from the bank. Wonder verifies each applied item against the quote.

**Capabilities needed.**
- Question bank with IDs in three languages, reviewed by an underwriter and a lawyer; bank versioned, version stamped on the record.
- Extraction schema `disclosure_item` and the verbatim-quote check.
- Year and duration parsing in Hindi and Marathi ("do saal pehle", "2019 madhe").
- A "what I have so far" read-back on request, in the customer's language.
- Pause and resume mid-interview (the proposal vault already does this).
- Keyword biasing for Muse Voice Transcribe: condition names, drug names, hospital terms (Visual Vocal Builder pattern).
- Audit: the question sequence and the confirmed items go into the audit certificate.
- Metrics to publish: items captured per customer, share with verbatim quotes, time added to Step 4, share of customers who edit an item (a proxy for extraction errors).

**Not in scope.** Medical underwriting decisions, risk scoring, tele-medical examination, anything that tells the customer whether they will be covered.

## 2. Claims Guardian

**Problem.** When a claim is delayed or denied, the family has a letter, a policy and no idea whether the reason is legitimate. India's own figure on our slide: about ₹976 crore of death claims denied in one year.

**What it does.** Reads the denial or pending-claim letter and the policy, checks the stated reason against the policy's clauses, the application record (including the Companion's disclosure record if it exists) and written rules, and drafts the grievance the family sends, every sentence cited. It never says the claim will be paid.

**Flow.**
1. The customer uploads the letter and the policy (or picks the policy the Guardian already reviewed). Both are read and masked in the browser as today.
2. One model call returns the letter's typed facts: claim number, date of intimation, date of the letter, the stated reason, the clause or section cited, amounts, any documents requested, each with a page.
3. Code runs the checks:
   - Section 45: was the policy more than three years old at the date of claim? If so, a non-disclosure ground is not available to the insurer (statute, cited); if not, was the alleged non-disclosure a material fact and is it contradicted by the application or disclosure record?
   - Timeline: days from intimation to decision against the regulatory settlement window; interest due if exceeded.
   - Clause existence: does the clause the letter cites exist in this policy, and does its text say what the letter says it says? Both pages shown side by side.
   - Exclusion match: does the stated cause fall under a listed exclusion, and was the exclusion in force (waiting periods, suicide clause timing, grace period at the date of death)?
   - Document requests: are the documents asked for ones the policy or rules allow the insurer to ask for?
4. Findings appear as cards: "The letter cites clause 7.2 for a 2-year waiting period; this policy's clause 7.2 is a 1-year period (page 4)". Each finding names the two things that disagree and the pages.
5. The customer asks questions by voice; answers are grounded on the documents and the knowledge base, with "unknown" labelled as unknown (NeedTrail rule) and anything the model could not prove marked [PENDING] for the customer to supply (Postor rule).
6. The agent drafts, in the customer's language: first the grievance to the insurer's Grievance Redressal Officer, then, if that fails, the Bima Bharosa or Insurance Ombudsman complaint. Every factual sentence in the draft carries a citation to a page or to a record field. The customer edits and sends it themselves; the agent never submits.

**Rules the model must not break.** No prediction of outcome: the schema has no field for it. No fact in the draft without a citation that code has verified exists. No change to the application or policy records. Wonder re-reads each finding against the two cited pages and may only refuse.

**Capabilities needed.**
- Letter reader: scanned PDFs and phone photos of letters, often with the policyholder's details; masking of policy number, claim number and IDs before any model sees them (extend the existing patterns).
- Rules module: Section 45 timing, settlement timelines and interest, grace period and revival rules, suicide and waiting-period clauses, nomination and assignment rules, with the IRDAI and statute sources listed and an "unverified" list as the knowledge base has today. Reviewed by counsel before any customer use.
- A dated record of the application and the Companion's disclosures, retrievable years later: this is the reason the Policy Vault matters (see below).
- Grievance drafting templates per channel (GRO, Bima Bharosa, Ombudsman) with the required fields, in three languages; the model fills typed slots, code assembles the letter.
- Citation verifier: every citation in the draft is checked to exist verbatim in the source (Unbluffable rule); a draft with an unverifiable citation is held.
- Timeline tracker: dates of intimation, letters, grievance, reply deadlines; reminders when a deadline is near.
- Metrics to publish: findings per letter with the trap-letter scorecard (planted errors caught, false findings), verified-citation ratio, time to a drafted grievance.

**Not in scope.** Legal representation, filing on the customer's behalf, any promise about outcome, claims under lines we have not built (motor, health) until their rules modules exist.

## 3. What both need from the platform

- **Policy Vault.** A per-family store of policies, application records and disclosure records, encrypted as the proposal vault is, with a resume code. Without it the Claims Guardian has nothing to compare against years later.
- **Hash-chained records.** Application, disclosure record and each Guardian review hashed and chained, hash shown on the audit certificate (Plomba, PocketOga). Lets a family prove what was declared and when.
- **Evaluation agent.** Writes trap declarations and trap denial letters, runs both agents nightly, publishes the scorecard (item 1 of the build-next list).
- **Phone-line channel.** The Claims Guardian is the agent most needed by people without a browser; BadaBhai's pattern over Exotel or a WhatsApp voice note.

## 4. Order of work

1. Companion question bank and schema, English only, with unit tests on the extraction rules and the strict schema. Two weeks.
2. Companion in Step 4 behind a flag, Hindi and Marathi, voice. Two weeks.
3. Claims Guardian rules module with counsel review and the trap-letter scorecard. Three weeks.
4. Claims Guardian letter reader, findings, grievance draft, English. Three weeks.
5. Policy Vault and hash-chained records. Two weeks.
6. Hindi and Marathi for the Claims Guardian, phone-line channel. Two weeks.
