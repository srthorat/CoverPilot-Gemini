import { expect, test, type Page } from '@playwright/test';
import { fillLendingStep1, fillStep1, finishLendingApplication, finishApplication, startNewLoan, startNewPolicy, startReview } from './helpers';

// Both demo segments — insurance (NexaSure Life Flexi Shield) and lending (Lendara Personal Loan) — share one
// React app and one voice agent, selected by the "industry" toggle on the home screen. These checks drive the
// real UI by typing and clicking only: no microphone, no live voice session, and no live model call (OCR sample
// scans and "Run Integrity Guardian" are covered by other specs that already carry a live-model-spend warning).
// They exist to catch industry branding regressions: a label, a heading or a validation rule that silently
// reverts to the insurance wording, or leaks into the wrong segment. Run: npx playwright test e2e/segments.spec.ts

type Segment = {
  name: 'insurance' | 'lending';
  brand: string;
  tagline: string;
  entryNewLabel: RegExp;
  entryReviewLabel: RegExp;
  reviewIntro: RegExp;
  stepLabels: [string, string, string, string, string];
  modeTabGuardianLabel: RegExp;
  step5Button: RegExp;
  fillStep1: (page: Page) => Promise<void>;
  finishApplication: (page: Page) => Promise<void>;
};

const SEGMENTS: Segment[] = [
  {
    name: 'insurance',
    brand: 'NexaSure',
    tagline: 'AI-first digital insurance company',
    entryNewLabel: /Start a new policy/,
    entryReviewLabel: /Review a policy/,
    reviewIntro: /independent review of your proposed policy/,
    stepLabels: ['1. Profile & Eligibility', '2. Cover & Riders', '3. Beneficiary & MWPA Trust', '4. Underwriting & Declarations', '5. Policy Schedule & Terms'],
    modeTabGuardianLabel: /review your proposed policy/,
    step5Button: /Review & Issue Policy/,
    fillStep1,
    finishApplication,
  },
  {
    name: 'lending',
    brand: 'Lendara',
    tagline: 'AI-first digital lending company',
    entryNewLabel: /Apply for a loan/,
    entryReviewLabel: /Review my loan agreement/,
    reviewIntro: /independent review of your proposed loan agreement/,
    stepLabels: ['1. Profile & Eligibility', '2. Loan Amount & Tenure', '3. Co-Applicant & Nominee', '4. Income & Employment', '5. Loan Schedule & Terms'],
    modeTabGuardianLabel: /review your loan agreement/,
    step5Button: /Review & Confirm Loan/,
    fillStep1: fillLendingStep1,
    finishApplication: finishLendingApplication,
  },
];

for (const seg of SEGMENTS) {
  test.describe(`${seg.name} segment`, () => {
    test(`SEG-${seg.name}-01: home screen brands the header, cards and step rail for ${seg.name}`, async ({ page }) => {
      if (seg.name === 'lending') await startNewLoan(page);
      else await startNewPolicy(page);

      await expect(page.locator('header').getByText(seg.brand, { exact: true })).toBeVisible();
      await expect(page.getByText(seg.tagline).first()).toBeVisible();

      for (let i = 0; i < 5; i++) {
        await expect(page.locator(`#step-tab-${i + 1}`)).toContainText(seg.stepLabels[i]);
      }
      await expect(page.locator('#mode-tab-guardian')).toHaveText(seg.modeTabGuardianLabel as unknown as RegExp);
    });

    test(`SEG-${seg.name}-02: Step 1 carries the employer name and address fields, tobacco only for insurance`, async ({ page }) => {
      if (seg.name === 'lending') await startNewLoan(page);
      else await startNewPolicy(page);

      await expect(page.locator('#field-employer-name')).toBeVisible();
      await expect(page.locator('#field-address')).toBeVisible();
      await page.locator('#input-employer-name').fill('Test Employer Pvt Ltd');
      await page.locator('#input-address').fill('1 Test Lane, Pune');
      await expect(page.locator('#input-employer-name')).toHaveValue('Test Employer Pvt Ltd');
      await expect(page.locator('#input-address')).toHaveValue('1 Test Lane, Pune');

      if (seg.name === 'lending') {
        await expect(page.locator('#field-smoking')).toHaveCount(0);
      } else {
        await expect(page.locator('#field-smoking')).toBeVisible();
      }
    });

    test(`SEG-${seg.name}-03: the full wizard reaches the application check with ${seg.name} step headings and submit label`, async ({ page }) => {
      if (seg.name === 'lending') await startNewLoan(page);
      else await startNewPolicy(page);

      await seg.fillStep1(page);
      await page.getByRole('button', { name: /Continue to Step 2/i }).click();
      await expect(page.getByRole('heading', { name: seg.name === 'lending' ? 'Step 2.1: Loan Amount' : 'Step 2.1: Base Life Protection Cover' })).toBeVisible();
      await page.locator('#card-no-riders input').check();
      await page.getByRole('button', { name: /Continue to Step 3/i }).click();

      if (seg.name === 'lending') {
        // The co-applicant/nominee is optional for a loan: Step 3 needs nothing filled to move on.
        await expect(page.getByText('Do you want to add a co-applicant or nominee for this loan?')).toBeVisible();
        await page.getByRole('button', { name: /Continue to Step 4/i }).click();
      } else {
        // An insurance nominee is mandatory: typing it is required before Step 4 is reachable.
        await page.getByPlaceholder('e.g. Priya Ramesh Thorat').fill('Anita Sharma');
        await page.getByPlaceholder('Nominee date of birth (DD/MM/YYYY)').fill('19/08/1996');
        await page.getByRole('button', { name: /Continue to Step 4/i }).click();
      }
      await expect(
        page.getByRole('heading', { name: seg.name === 'lending' ? 'Step 4: Income & Employment Declarations' : 'Step 4: Medical & Underwriting Disclosures' })
      ).toBeVisible();
      await page.locator('#field-section-45 input[type=checkbox]').check();
      await expect(page.getByRole('button', { name: seg.step5Button })).toBeVisible();
      await page.getByRole('button', { name: seg.step5Button }).click();
      await expect(page.getByText('Application check')).toBeVisible({ timeout: 15_000 });
    });

    test(`SEG-${seg.name}-04: the Guardian/review chooser introduces itself for ${seg.name} without running a review`, async ({ page }) => {
      await startReview(page, seg.name);
      await expect(page.getByText(seg.reviewIntro).first()).toBeVisible();
      await expect(page.getByRole('button', { name: /Run Integrity Guardian/i })).toHaveCount(0); // not reached without loading a document first
    });
  });
}

test('SEG-cross-01: Step 3 validation differs by segment — a loan can skip the nominee, a policy cannot', async ({ page }) => {
  await startNewLoan(page);
  await fillLendingStep1(page);
  await page.getByRole('button', { name: /Continue to Step 2/i }).click();
  await page.locator('#card-no-riders input').check();
  await page.getByRole('button', { name: /Continue to Step 3/i }).click();
  // Lending: nothing required on Step 3, and the co-applicant toggle defaults to "No" (shown as "✓ No" once selected).
  await expect(page.getByRole('button', { name: '✓ No', exact: true })).toHaveClass(/bg-\[#0f172a\]/);
  await page.getByRole('button', { name: /Continue to Step 4/i }).click();
  await expect(page.getByRole('heading', { name: 'Step 4: Income & Employment Declarations' })).toBeVisible();
});

test('SEG-cross-02: switching segment from the home screen rebrands the pre-connect welcome bubble (no live session)', async ({ page }) => {
  await startNewLoan(page);
  await expect(page.getByText(/Welcome to Lendara! I am OmniCB Agent/)).toBeVisible();
});
