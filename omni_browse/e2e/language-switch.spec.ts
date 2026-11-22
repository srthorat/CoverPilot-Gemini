import { expect, test, type Page } from '@playwright/test';

// Switching language mid-session keeps the step. Reported: a session started in English, moved to step 2, then
// switched to Hindi, and the customer heard "enter your full name as per Aadhaar" again (step-1 guidance replayed in
// the new language). Now the first thing said after a switch names the step the customer is on.
//   BASE_URL=http://localhost:3004 npx playwright test e2e/language-switch.spec.ts

const BASE = process.env.BASE_URL || 'http://localhost:3000';

const agentLines = async (page: Page) => [...(await page.evaluate(() => document.body.innerText)).matchAll(/^(?:OmniCB|Integrity Guardian|\[(?:EN|HI|MR)\]) ?:? ?(.+)$/gm)].map((m) => m[1]);

async function reachStep2(page: Page) {
  await page.goto(BASE);
  await page.evaluate(() => localStorage.clear());
  await page.goto(BASE);
  await page.getByRole('button', { name: /Explore insurance/ }).click();
  await page.getByRole('button', { name: /Start a new policy/ }).click();
  await page.getByRole('button', { name: /Accept and start co-browsing/ }).click();
  await expect(page.getByText(/Live session connected/)).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3000);
  for (const name of ['Sample PAN Card', 'Masked Aadhaar', 'Salary Slip']) {
    await page.getByRole('button', { name }).click();
    await page.waitForTimeout(2500);
  }
  await expect(page.locator('#input-full-name')).not.toHaveValue('', { timeout: 60_000 });
  await expect(page.locator('#select-annual-income')).not.toHaveValue('', { timeout: 60_000 });
  await page.getByRole('button', { name: /Non-Smoker/i }).first().click();
  const confirm = page.locator('#field-approvals').getByRole('button', { name: 'Confirm' }).first();
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  if (!(await page.locator('#input-city').inputValue())) await page.locator('#input-city').fill('Mumbai');
  const mobile = page.locator('#field-identity input').nth(2);
  if (!(await mobile.inputValue())) await mobile.fill('9876543210');
  await page.getByText('Step 1: Applicant Profile & Eligibility').first().click();
  await page.getByRole('button', { name: /Continue to Step 2/i }).click();
  await expect(page.getByRole('heading', { name: /Step 2\.1/ })).toBeVisible({ timeout: 15_000 });
}

test('LS-01 Switching to Hindi on step 2 names step 2, not the step-1 name field', async ({ page }) => {
  test.setTimeout(240_000);
  await reachStep2(page);
  await page.waitForTimeout(2000);
  const before = (await agentLines(page)).length;
  await page.getByRole('button', { name: 'हिंदी' }).first().click();
  // The switch line is spoken and logged at once; give the transcript a moment.
  await expect.poll(async () => (await agentLines(page)).length, { timeout: 15_000 }).toBeGreaterThan(before);
  const fresh = (await agentLines(page)).slice(before);
  const joined = fresh.join('\n');
  expect(joined).toMatch(/चरण 2/);
  expect(joined).toMatch(/कवर और राइडर/);
  expect(joined).not.toMatch(/आधार या पैन कार्ड|पूरा कानूनी नाम/);
  await expect(page.getByRole('heading', { name: /Step 2\.1/ })).toBeVisible();
});

test('LS-02 Switching to Marathi on step 1 right after the name guidance replays it in Marathi and names step 1', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(BASE);
  await page.evaluate(() => localStorage.clear());
  await page.goto(BASE);
  await page.getByRole('button', { name: /Explore insurance/ }).click();
  await page.getByRole('button', { name: /Start a new policy/ }).click();
  await page.getByRole('button', { name: /Accept and start co-browsing/ }).click();
  await expect(page.getByText(/Live session connected/)).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3000);
  await page.locator('#input-full-name').click();
  await page.waitForTimeout(1500);
  const before = (await agentLines(page)).length;
  await page.getByRole('button', { name: 'मराठी' }).first().click();
  await expect.poll(async () => (await agentLines(page)).length, { timeout: 15_000 }).toBeGreaterThan(before);
  const joined = (await agentLines(page)).slice(before).join('\n');
  expect(joined).toMatch(/पायरी 1/);
  expect(joined).toMatch(/पूर्ण कायदेशीर नाव/); // the name guidance, now in Marathi, because it is this step's field and was just spoken
});
