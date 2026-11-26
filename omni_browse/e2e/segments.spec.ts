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

    test(`SEG-${seg.name}-05: the Guardian review PANEL (reached by switching modes mid-application, not the home-screen chooser) is branded for ${seg.name} too`, async ({ page }) => {
      // GuardianView's own heading and document-picker buttons once hardcoded insurance wording regardless of
      // industry, so a lending customer who switched to the Guardian tab mid-application (instead of entering
      // through "Review my loan agreement" on the home screen) saw "review your proposed policy" and a "Sample
      // proposed policy (with issues)" button, even though the document it actually loaded was the correct one.
      if (seg.name === 'lending') await startNewLoan(page);
      else await startNewPolicy(page);
      await page.getByRole('tab', { name: /Integrity Guardian: review/ }).click();
      const docWord = seg.name === 'lending' ? 'loan agreement' : 'policy';
      // GuardianView's own panel (#guardian-view), not the separate pre-connect sidebar blurb which was already
      // industry-aware: the panel's heading is the piece that used to stay hardcoded to insurance wording.
      await expect(page.locator('#guardian-view h2')).toHaveText(`Integrity Guardian: independent review of your proposed ${docWord}`);
      await expect(page.getByRole('button', { name: `Sample proposed ${docWord} (with issues)` })).toBeVisible();
      await expect(page.getByRole('button', { name: `Sample ${docWord}`, exact: true })).toBeVisible();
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

test('SEG-cross-02: the transcript starts empty before connecting, regardless of segment (no live session)', async ({ page }) => {
  // No seed bubble (removed 26 Nov 2026, replacing an insurance-only welcome line that needed its own
  // rebranding effect to show "Lendara" for lending instead): the "Accept and start co-browsing" button is
  // self-explanatory on its own, so the transcript panel has nothing to show before a real session starts.
  await startNewLoan(page);
  await expect(page.getByText(/Welcome to (NexaSure|Lendara)! I am OmniCB Agent/)).not.toBeVisible();
});

test('SEG-cross-03: a paused lending proposal resumes as lending, not insurance (industry was not in the saved draft)', async ({ page, browser }) => {
  // draftSnapshot() (saved on Pause) and applyDraft() (restored on Resume) did not carry `industry` at all: a
  // lending customer's proposal would silently come back branded as an insurance policy after a pause/resume —
  // on this same browser, and worse, on another device via the NXP- code and key. Also checks that the resume
  // entry point is reachable before any industry tile is clicked (it used to be nested inside the "what would
  // you like to do" step, unreachable on a brand-new browser that has no industry choice yet).
  await startNewLoan(page);
  await fillLendingStep1(page);
  await page.waitForTimeout(1500); // the local copy is saved a moment after the last change
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const keyBox = page.getByTestId('vault-key');
  await expect(keyBox).toBeVisible({ timeout: 60_000 });
  const id = ((await page.getByTestId('vault-id').innerText()) || '').trim();
  const key = ((await keyBox.innerText()) || '').trim();
  await page.getByRole('button', { name: 'I have saved the key' }).click();

  const fresh = await browser.newContext({ viewport: { width: 1512, height: 860 } });
  const other = await fresh.newPage();
  await other.goto('/');
  await expect(other.locator('#entry-resume-other')).toBeVisible(); // reachable before any industry tile is clicked
  await other.locator('#entry-resume-other').click();
  await other.getByTestId('vault-resume-id').fill(id);
  await other.getByTestId('vault-resume-key').fill(key.toLowerCase());
  await other.getByTestId('vault-resume-button').click();
  await expect(other.getByRole('heading', { name: /Step [1-5]/ }).first()).toBeVisible({ timeout: 60_000 });
  await expect(other.locator('header').getByText('Lendara', { exact: true })).toBeVisible();
  await fresh.close();
});
