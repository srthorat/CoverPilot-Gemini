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

test('a mismatched interest rate or loan amount is an inconsistency with a page and a step to fix', () => {
  const f = runLoanChecks({ ...good, interestRatePercent: 12.5, loanAmountRupees: 450_000 }, application);
  const bad = f.filter((x) => x.kind === 'inconsistent');
  assert.equal(bad.length, 2);
  assert.ok(bad.every((x) => x.source === 'check' && x.page === 1));
});

test('an undisclosed prepayment penalty is flagged', () => {
  const f = runLoanChecks({ ...good, prepaymentPenaltyPercent: 2.0 }, application);
  assert.ok(f.some((x) => x.kind === 'inconsistent' && /prepayment/i.test(x.text)));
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

test('with no application started only non-comparison facts pass through cleanly', () => {
  const f = runLoanChecks({ ...good, interestRatePercent: 12.5 }, application, { compareApplication: false });
  assert.equal(f.filter((x) => x.kind === 'inconsistent').length, 0);
});
