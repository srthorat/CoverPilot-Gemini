import { expect, type Page } from '@playwright/test';

// Shared by the accessibility, mobile and segments specs. Nothing here needs a live voice session or a
// microphone: the application is filled by typing, the way a customer without a microphone would.

const input = (page: Page, id: string) => page.locator(`#${id} input, input#${id}`).first();

/** Open the app on a clean browser profile, pick an industry tile, and land on the entry chooser (homeStep 2). */
async function freshHomeScreen(page: Page, industry: 'insurance' | 'lending') {
  await page.goto('/');
  await page.evaluate(() => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      /* storage unavailable */
    }
  });
  await page.goto('/');
  await page.click(`#industry-tile-${industry}`);
}

/** Open the app on a clean browser profile and start a new policy (the choice screen is skipped). */
export async function startNewPolicy(page: Page) {
  await freshHomeScreen(page, 'insurance');
  await expect(page.getByRole('button', { name: /Start a new policy/ })).toBeVisible();
  await page.getByRole('button', { name: /Start a new policy/ }).click();
}

/** Open the app on a clean browser profile, pick lending, and start a new loan application. */
export async function startNewLoan(page: Page) {
  await freshHomeScreen(page, 'lending');
  await expect(page.getByRole('button', { name: /Apply for a loan/ })).toBeVisible();
  await page.getByRole('button', { name: /Apply for a loan/ }).click();
}

/** Open the app on a clean browser profile, pick an industry, and land on the Guardian (review) chooser screen —
 * without clicking "Run Integrity Guardian", which calls a live model to read the document. */
export async function startReview(page: Page, industry: 'insurance' | 'lending') {
  await freshHomeScreen(page, industry);
  const label = industry === 'lending' ? /Review my loan agreement/ : /Review a policy/;
  await expect(page.getByRole('button', { name: label })).toBeVisible();
  await page.getByRole('button', { name: label }).click();
}

/** Step 1 by typing: every required field. The ID numbers are typed, not scanned. */
export async function fillStep1(page: Page) {
  await input(page, 'input-full-name').fill('Priya Sharma');
  await input(page, 'input-dob').fill('05/03/1992');
  await page.getByRole('button', { name: 'Female', exact: true }).click();
  await page.locator('#select-annual-income').selectOption({ index: 3 });
  await page.locator('#option-smoker-no').click();
  await input(page, 'input-city').fill('Pune');
  await input(page, 'input-pincode').fill('411038');
  await page.getByPlaceholder('12 digits').fill('234123412346');
  await page.getByPlaceholder('ABCDE1234F').fill('ABCPS1234K');
  await page.getByPlaceholder('10 digits').fill('9876543210');
}

/** Step 1 by typing for a loan application: same shared fields, no tobacco question (insurance-only), plus
 * the employer name and complete address fields (shown for both segments, but exercised here explicitly). */
export async function fillLendingStep1(page: Page) {
  await input(page, 'input-full-name').fill('Rahul Mehta');
  await input(page, 'input-dob').fill('12/07/1990');
  await page.getByRole('button', { name: 'Male', exact: true }).click();
  await page.locator('#select-annual-income').selectOption({ index: 3 });
  await input(page, 'input-employer-name').fill('Nimbus Technologies Pvt. Ltd.');
  await input(page, 'input-address').fill('14 MG Road, Pune');
  await input(page, 'input-city').fill('Pune');
  await input(page, 'input-pincode').fill('411038');
  await page.getByPlaceholder('12 digits').fill('234123412346');
  await page.getByPlaceholder('ABCDE1234F').fill('ABCPS1234K');
  await page.getByPlaceholder('10 digits').fill('9876543210');
}

/** Steps 2 to 5 after Step 1 is filled; stops on Step 5 (the application check). */
export async function finishApplication(page: Page) {
  await page.getByRole('button', { name: /Continue to Step 2/i }).click();
  await page.locator('#card-no-riders input').check();
  await page.getByRole('button', { name: /Continue to Step 3/i }).click();
  await page.getByPlaceholder('e.g. Priya Ramesh Thorat').fill('Anita Sharma');
  await page.getByPlaceholder('Nominee date of birth (DD/MM/YYYY)').fill('19/08/1996');
  await page.getByRole('button', { name: /Continue to Step 4/i }).click();
  await page.locator('#field-section-45 input[type=checkbox]').check();
  await page.getByRole('button', { name: /Review & Issue Policy/i }).click();
  await expect(page.getByText('Application check')).toBeVisible({ timeout: 15_000 });
}

/** Steps 2 to 5 after fillLendingStep1; stops on Step 5 (the application check). The co-applicant/nominee is
 * genuinely optional for a loan (unlike an insurance nominee), so Step 3 needs nothing filled to proceed. */
export async function finishLendingApplication(page: Page) {
  await page.getByRole('button', { name: /Continue to Step 2/i }).click();
  await page.locator('#card-no-riders input').check();
  await page.getByRole('button', { name: /Continue to Step 3/i }).click();
  await page.getByRole('button', { name: /Continue to Step 4/i }).click();
  await page.locator('#field-section-45 input[type=checkbox]').check();
  await page.getByRole('button', { name: /Review & Confirm Loan/i }).click();
  await expect(page.getByText('Application check')).toBeVisible({ timeout: 15_000 });
}
