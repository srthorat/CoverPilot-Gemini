// Deterministic comparison of what a loan agreement document says against what the customer entered
// in the application. No model is involved here, so every finding can say exactly which two things
// disagree. Wording stays hedged: these are possible issues to confirm with the lender, never a
// verdict on whether the loan terms are enforceable.

import type { GuardianFinding, LoanApplicationFacts, LoanDocumentFacts } from './guardian-types.ts';

const money = (n: number) => `₹${n.toLocaleString('en-IN')}`;

// The model describes collateral in its own words, not a fixed literal, so "none" on the document side
// has to be recognised from natural phrasing ("None — unsecured personal loan", "No collateral required",
// "Unsecured, no security needed", "Not applicable") rather than matched against the exact string "none".
const NO_COLLATERAL = /^(none|no collateral|unsecured|not applicable|n\/a)\b/i;
const describesNoCollateral = (s: string): boolean => NO_COLLATERAL.test(s.trim());

export function runLoanChecks(doc: LoanDocumentFacts, p: LoanApplicationFacts, opts: { compareApplication?: boolean } = {}): GuardianFinding[] {
  const compare = opts.compareApplication !== false;
  const out: GuardianFinding[] = [];
  const add = (kind: GuardianFinding['kind'], text: string, page?: number, fixStep?: GuardianFinding['fixStep']) =>
    out.push({ kind, text, page, fixStep, source: 'check' });

  if (compare) {
    if (doc.loanAmountRupees === null) add('missing', 'The document does not state one clear loan amount, so it cannot be compared with what you applied for.', doc.pageOf.loanAmount, 2);
    else if (doc.loanAmountRupees !== p.loanAmount)
      add('inconsistent', `Possible mismatch: the document shows a loan amount of ${money(doc.loanAmountRupees)} but your application has ${money(p.loanAmount)}.`, doc.pageOf.loanAmount, 2);
    else add('ok', `Loan amount matches your application (${money(p.loanAmount)}).`, doc.pageOf.loanAmount);

    // Interest rate, tenure, and processing fee are fixed by the lender, not editable on step 2
    // (only the loan-amount tier is), so these findings carry no fixStep — same pattern as
    // insurance's term-mismatch finding in guardian-checks.ts ("the term is set by the insurer").
    if (doc.interestRatePercent === null) add('missing', 'The document does not state an interest rate to compare with the one in your application.', doc.pageOf.interestRate);
    else if (doc.interestRatePercent !== p.interestRatePercent)
      add('inconsistent', `Possible mismatch: the document shows an interest rate of ${doc.interestRatePercent}% but your application shows ${p.interestRatePercent}%.`, doc.pageOf.interestRate);
    else add('ok', `Interest rate matches your application (${p.interestRatePercent}%).`, doc.pageOf.interestRate);

    if (doc.tenureMonths !== null && doc.tenureMonths !== p.tenureMonths)
      add('inconsistent', `Possible mismatch: the document shows a ${doc.tenureMonths}-month tenure but your application is for ${p.tenureMonths} months.`, doc.pageOf.tenure);

    if (doc.processingFeePercent !== null && doc.processingFeePercent !== p.processingFeePercent)
      add('inconsistent', `Possible mismatch: the document's processing fee is ${doc.processingFeePercent}% but your application showed ${p.processingFeePercent}%.`, doc.pageOf.processingFee);

    // Collateral is also a fixed demo value in loanApplicationFacts(), not something step 2 lets
    // the customer change, so this finding carries no fixStep either.
    if (p.collateralDeclared === 'none' && doc.collateralDescribed && !describesNoCollateral(doc.collateralDescribed))
      add('inconsistent', `Possible mismatch: you declared no collateral, but the document describes collateral (${doc.collateralDescribed}). Ask the lender which applies.`, doc.pageOf.collateral);
  }

  // Fixed rule, stated as a possible issue: an undisclosed prepayment penalty matters regardless of
  // whether an application comparison is running, so (like insurance's IRDAI rules in
  // guardian-checks.ts) it runs unconditionally. A penalty of exactly 0% means the document stated
  // there is no penalty, so only a genuinely positive value is worth flagging.
  if (doc.prepaymentPenaltyPercent !== null && doc.prepaymentPenaltyPercent > 0)
    add('inconsistent', `Possible omission: the document charges a ${doc.prepaymentPenaltyPercent}% prepayment penalty, which was not disclosed during the application. Ask the lender to confirm.`, doc.pageOf.prepaymentPenalty);

  return out;
}

export function countLoanIssues(findings: GuardianFinding[]): number {
  return findings.filter((f) => f.kind === 'inconsistent' || f.kind === 'risk' || f.kind === 'missing').length;
}
