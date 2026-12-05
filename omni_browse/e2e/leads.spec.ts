import { expect, test, type Page } from '@playwright/test';
import { fillStep1, startNewPolicy } from './helpers';

// Covers session lead capture end to end: pausing captures a lead with the name/mobile already on the
// form, resuming (in a fresh browser, via the vault code — the same mechanism SEG-cross-03 in
// segments.spec.ts already proves) updates it, and completing payment marks it converted for good, even
// after the tab closes. Needs the running server's own ADMIN_KEY (the same value /admin and /admin/leads
// check) so this spec can read /api/leads directly:
//   ADMIN_KEY=<value from the running server's env> npx playwright test e2e/leads.spec.ts
// No live voice session and no live model call: the proposal is filled and driven by typing and clicking only.

const ADMIN_KEY = process.env.ADMIN_KEY;

async function statusOf(page: Page, draftId: string): Promise<string | undefined> {
  const res = await page.request.get('/api/leads', { headers: { 'x-admin-key': ADMIN_KEY! } });
  expect(res.ok()).toBeTruthy();
  const body = (await res.json()) as { leads: Array<{ draftId?: string; status: string; name: string; mobile: string }> };
  return body.leads.find((l) => l.draftId === draftId)?.status;
}

test('LEAD-01: pause captures a lead, resuming elsewhere updates it, paying converts it for good', async ({ page, browser }) => {
  test.skip(!ADMIN_KEY, "Needs ADMIN_KEY set to the running server's admin key to read /api/leads");

  await startNewPolicy(page);
  await fillStep1(page);
  await page.waitForTimeout(1500); // the local copy is saved a moment after the last change, same as SEG-cross-03
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const keyBox = page.getByTestId('vault-key');
  await expect(keyBox).toBeVisible({ timeout: 60_000 });
  const draftId = ((await page.getByTestId('vault-id').innerText()) || '').trim();
  const resumeKey = ((await keyBox.innerText()) || '').trim();
  await page.getByRole('button', { name: 'I have saved the key' }).click();

  await expect.poll(() => statusOf(page, draftId), { timeout: 15_000 }).toBe('paused');
  const afterPause = await page.request.get('/api/leads', { headers: { 'x-admin-key': ADMIN_KEY! } }).then((r) => r.json());
  const pausedLead = afterPause.leads.find((l: { draftId?: string }) => l.draftId === draftId);
  expect(pausedLead.name).toBe('Priya Sharma');
  expect(pausedLead.mobile).toBe('9876543210');

  const fresh = await browser.newContext({ viewport: { width: 1512, height: 860 } });
  const other = await fresh.newPage();
  await other.goto('/');
  await expect(other.locator('#entry-resume-other')).toBeVisible();
  await other.locator('#entry-resume-other').click();
  await other.getByTestId('vault-resume-id').fill(draftId);
  await other.getByTestId('vault-resume-key').fill(resumeKey.toLowerCase());
  await other.getByTestId('vault-resume-button').click();
  await expect(other.getByRole('heading', { name: /Step [1-5]/ }).first()).toBeVisible({ timeout: 60_000 });

  await expect.poll(() => statusOf(other, draftId), { timeout: 15_000 }).toBe('resumed');

  await other.getByRole('button', { name: /Continue to Step 2/i }).click();
  await other.locator('#card-no-riders input').check();
  await other.getByRole('button', { name: /Continue to Step 3/i }).click();
  await other.getByPlaceholder('e.g. Priya Ramesh Thorat').fill('Anita Sharma');
  await other.getByPlaceholder('Nominee date of birth (DD/MM/YYYY)').fill('19/08/1996');
  await other.getByRole('button', { name: /Continue to Step 4/i }).click();
  await other.locator('#field-section-45 input[type=checkbox]').check();
  await other.getByRole('button', { name: /Review & Issue Policy/i }).click();
  await expect(other.getByText('Application check')).toBeVisible({ timeout: 15_000 });

  await other.locator('#card-esign input[type="checkbox"]').check();
  await other.locator('#card-esign input[type="text"]').fill('Priya Sharma');
  await other.getByRole('button', { name: /Send code & sign \(demo\)/ }).click();
  const otpBubble = other.getByText(/shown on screen here: \d{6}/);
  await expect(otpBubble).toBeVisible({ timeout: 15_000 });
  const otpText = (await otpBubble.innerText()) || '';
  const otp = (otpText.match(/shown on screen here: (\d{6})/) || [])[1] || '';
  await other.locator('#field-esign-otp').fill(otp);
  await other.getByRole('button', { name: /Verify & sign/i }).click();
  await expect(other.getByText(/Signed by Priya Sharma/)).toBeVisible({ timeout: 10_000 });

  await other.getByRole('button', { name: /Pay ₹\d+ \(demo\)/ }).click();
  await expect(other.getByText(/received · transaction/)).toBeVisible({ timeout: 10_000 });

  await expect.poll(() => statusOf(other, draftId), { timeout: 15_000 }).toBe('converted');

  await other.close(); // simulates closing the tab right after paying
  const afterClose = await fresh.newPage();
  expect(await statusOf(afterClose, draftId)).toBe('converted');
  await fresh.close();
});
