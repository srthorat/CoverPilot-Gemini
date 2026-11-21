# Banking/Lending Use Case Design

**Goal:** Prove the OmniCB co-browse + Integrity Guardian pattern transfers beyond insurance, per the README's "Other uses and future work" table, by adding a second industry (banking/lending) selectable from the home screen — a UI/content demo, not a fully wired second voice-agent domain.

**Why this scope, not deeper:** the single most convincing, concrete proof that "the pattern transfers to any document" is Integrity Guardian successfully reviewing a genuinely new document type (a loan agreement, not a policy) through its *existing, unmodified* AI review pipeline and finding real mismatches. That's demonstrable evidence of portability. A fully relabeled, field-by-field loan wizard would mostly repeat an interaction pattern already demonstrated for insurance, for a much larger build (new copy for every field across 5 steps, threaded through a 6800-line file) with lower marginal value. The voice agent's system prompts and tool-calling logic stay untouched — this is a decision to keep scope "easy and simple," made explicitly by the user over a fully-wired alternative.

## Architecture

A new `industry: 'insurance' | 'lending'` state, parallel to the existing `mode` state, is chosen once at the home screen via a small switcher near the top (reusing the existing pill-segmented-control visual pattern already used for the language switcher) — not changeable mid-wizard, avoiding the need to handle resetting in-progress form state.

Selecting `lending` changes:
1. **Home-screen path cards** — the same light/dark two-card components from the Velox redesign (Task 3), with lending-specific copy/labels ("Apply for a loan" / "Review my loan agreement") instead of insurance copy. Reuses the exact same JSX/className structure; only the text content swaps, via a small content-lookup object consulted the same way the file already branches copy on `mode` today.
2. **Wizard step 1 heading and a handful of field labels** — just enough that it reads as a loan application rather than an insurance proposal (e.g. "Applicant profile & eligibility" stays close to as-is since income/employment/city apply to both domains; a few step-2-equivalent headings like "Cover & riders" become "Loan amount & tenure"). This is a *light* relabel, not a full per-field redesign — most of steps 3-5 stay visually/textually close to their insurance wording, framed generically enough ("your application," "your declaration") that it doesn't read as obviously insurance-specific, rather than being exhaustively rewritten field-by-field.
3. **Sidebar summary label** — "Premium Summary" becomes "EMI Summary" (cosmetic relabel of the existing mock-number display; no real interest/EMI calculation logic, same as the existing premium figure is already a mock number).
4. **Integrity Guardian's document picker** gains one new sample document option: a loan agreement with deliberately planted mismatches (see below), reviewed through Guardian's existing, completely unmodified AI pipeline and findings-rendering UI.

Everything else — the step breadcrumb, form-field shell, segmented toggles, sample-document panel, identity-chip masking (Aadhaar/PAN), the CTA button, the sidebar layout, and Guardian's document/findings UI — renders exactly as it does today, just fed different content depending on `industry`.

## New content needed

- **Industry switcher**: a small pill-segmented control (reusing the language-switcher's visual pattern) near the top of the home screen, "Insurance | Lending".
- **Home-card copy** for the lending industry (both the light co-browse card and the dark Guardian card).
- **A handful of step-heading/field-label strings** for the wizard, stored in a small content-lookup object parallel to the existing `mode`-based copy branching already present in the file.
- **Sample loan-agreement PDF** (the centerpiece new asset) — matching the existing sample-policy-document's format (a structured, table-based proposal document with a "SAMPLE — FOR DEMONSTRATION" watermark and fictional-lender disclaimers, ~4 pages: lender/loan details, applicant/KYC table, loan schedule, repayment terms) but for a fictional lender, with 2-3 deliberately planted mismatches analogous to the existing sample-policy-with-issues.pdf's pattern (e.g. the document states one interest rate while the application shows another; a prepayment penalty appears in the document but wasn't disclosed during the application; a processing-fee figure differs between the two). This reuses the exact same "mismatch vs application" review mechanism Guardian already has.
- **No new sample ID documents needed** — the existing Aadhaar/PAN/salary-slip sample images are already generic (not insurance-specific) and work as-is for loan KYC.

**Known pre-existing gap, out of scope for this feature:** the existing sample-policy PDFs themselves still carry the old purple branding (`#582be8`) baked into their header bars — PDFs are static assets outside the React app's CSS system, so the just-finished Velox redesign plan never touched them. The new loan-agreement PDF should be authored in the new ink/red Velox palette from the start (not purple), but bringing the *existing* insurance PDFs' branding up to date is a separate, lower-priority asset-refresh task, not part of this feature.

## What's reused vs net-new

**Reused as-is:** identity-shield masking component, step breadcrumb, wizard form-shell (fields, toggles, sample-document panel, identity chips, CTA button), sidebar layout, Guardian's entire document-review pipeline and findings-rendering UI (including its AI prompts — untouched), the mode-tab pattern, Velox design tokens/colors, existing sample Aadhaar/PAN/salary-slip images, the language-switcher's visual pattern (reused for the industry switcher).

**Net-new:** the `industry` state and its switcher component; a lending-copy content-lookup object (home cards + a handful of wizard headings/labels); one new sample loan-agreement PDF with planted mismatches.

**Explicitly out of scope:** new voice-agent system prompts or tool-calling logic (Python side untouched); full per-field loan terminology across all 5 wizard steps; any new backend/API routes; real interest/EMI calculation logic (cosmetic mock number only, same as the existing premium figure); refreshing the existing insurance PDFs' branding; a second Guardian "mode" or review workflow — Guardian's existing review logic is domain-generic enough to just point at a different document.

## Risk to flag, not resolved here

Guardian's AI system prompt currently frames its job in terms that may be insurance-specific ("reviews a proposed policy," "checks it against the application and the rules"). Whether it produces sensible, well-labeled findings when pointed at a loan agreement without any prompt adjustment is an open question — plausible given the prompt's actual mismatch-detection logic looks domain-generic (compare document facts against application facts), but not yet verified. The implementation plan should include an early manual check of this (load the new sample document into Guardian, see what it produces) before investing further in the feature, since this is the one place the "no backend changes" scope decision could turn out to need a small exception (e.g. a one-line prompt tweak making the domain explicit) rather than remaining purely frontend/content.

## Testing & verification

- `tsc --noEmit` clean, no changes to existing unit test behavior (no backend/logic touched).
- A quick manual/Playwright check that the industry switcher toggles correctly and the home cards' content updates.
- The loan-agreement document, loaded into Guardian, should produce findings referencing the planted mismatches — this is the feature's actual value proof, verified manually (and per the Risk section above, checked early, before the rest of the content work).
- No new acceptance-suite spec file is required by this design; if the implementation plan wants one, that's an implementation-time decision, not dictated here.
