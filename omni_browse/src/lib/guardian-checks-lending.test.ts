import assert from 'node:assert/strict';
import test from 'node:test';
import { countLoanIssues, runLoanChecks } from './guardian-checks-lending.ts';
import type { LoanApplicationFacts, LoanDocumentFacts } from './guardian-types.ts';

const application: LoanApplicationFacts = { loanAmount: 500_000, tenureMonths: 36, interestRatePercent: 10.5, processingFeePercent: 1.0, collateralDeclared: 'none' };
const good: LoanDocumentFacts = {
  loanAmountRupees: 500_000, tenureMonths: 36, interestRatePercent: 10.5, processingFeePercent: 1.0,
  prepaymentPenaltyPercent: null, collateralDescribed: 'none', pageOf: { loanAmount: 1, interestRate: 1 },
};

test('a consistent loan document has no issues', () => {
  assert.equal(countLoanIssues(runLoanChecks(good, application)), 0);
});

test('a mismatched interest rate or loan amount is an inconsistency with a page', () => {
  const f = runLoanChecks({ ...good, interestRatePercent: 12.5, loanAmountRupees: 450_000 }, application);
  const bad = f.filter((x) => x.kind === 'inconsistent');
  assert.equal(bad.length, 2);
  assert.ok(bad.every((x) => x.source === 'check' && x.page === 1));
  // Only the loan-amount tier is editable on step 2; the interest rate is fixed by the lender, so
  // only the loan-amount finding carries a fixStep (same precedent as insurance's term mismatch).
  const amount = bad.find((x) => /loan amount/i.test(x.text));
  const rate = bad.find((x) => /interest rate/i.test(x.text));
  assert.equal(amount!.fixStep, 2);
  assert.equal(rate!.fixStep, undefined);
});

test('an undisclosed prepayment penalty is flagged', () => {
  const f = runLoanChecks({ ...good, prepaymentPenaltyPercent: 2.0 }, application);
  const penalty = f.find((x) => x.kind === 'inconsistent' && /prepayment/i.test(x.text));
  assert.ok(penalty);
  // Fixed rule, not an application comparison: no step on the application genuinely lets the
  // customer change this, so it carries no fixStep (same pattern as insurance's term mismatch).
  assert.equal(penalty!.fixStep, undefined);
});

test('a document stating no prepayment penalty (0%) is not a false finding', () => {
  // The clean sample PDF says "No prepayment penalty or foreclosure charge applies", which a real
  // model may extract as prepaymentPenaltyPercent: 0 (a stated value, not an unstated one), so this
  // must not be flagged the way a genuinely positive, undisclosed penalty is.
  const f = runLoanChecks({ ...good, prepaymentPenaltyPercent: 0 }, application);
  assert.equal(f.filter((x) => x.kind === 'inconsistent' && /prepayment/i.test(x.text)).length, 0);
});

test('a processing fee mismatch is flagged', () => {
  const f = runLoanChecks({ ...good, processingFeePercent: 2.5 }, application);
  assert.ok(f.some((x) => x.kind === 'inconsistent' && /processing fee/i.test(x.text)));
});

test('an undeclared collateral requirement is flagged when the application said none', () => {
  const f = runLoanChecks({ ...good, collateralDescribed: 'property deed' }, application);
  assert.ok(f.some((x) => x.kind === 'inconsistent' && /collateral/i.test(x.text)));
});

test('a model describing "no collateral" in its own words is not a false mismatch', () => {
  // The model extracts collateralDescribed in natural language, not a fixed literal, so phrasings
  // like this (seen from a real model on the unsecured sample loan) must not trip the check.
  for (const phrasing of ['None — unsecured personal loan', 'No collateral required', 'Unsecured, no security needed', 'Not applicable (unsecured loan)']) {
    const f = runLoanChecks({ ...good, collateralDescribed: phrasing }, application);
    assert.equal(f.filter((x) => x.kind === 'inconsistent' && /collateral/i.test(x.text)).length, 0, `should not flag: "${phrasing}"`);
  }
});

test('facts the document does not state become missing, never guessed', () => {
  const f = runLoanChecks({ ...good, interestRatePercent: null, loanAmountRupees: null }, application);
  assert.equal(f.filter((x) => x.kind === 'missing').length, 2);
});

test('with no application started, application-comparison facts are skipped but fixed rules still fire', () => {
  // An interest-rate mismatch is an application comparison, so it is skipped when compareApplication
  // is false. The prepayment penalty is a fixed rule (like insurance's IRDAI rules), so it still
  // fires even then — mirroring insurance's equivalent test for its own fixed rules.
  const f = runLoanChecks({ ...good, interestRatePercent: 12.5, prepaymentPenaltyPercent: 2.0 }, application, { compareApplication: false });
  const inconsistent = f.filter((x) => x.kind === 'inconsistent');
  assert.equal(inconsistent.length, 1);
  assert.ok(/prepayment/i.test(inconsistent[0].text));
});
