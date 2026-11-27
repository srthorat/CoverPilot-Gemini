import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect, test, type Page } from '@playwright/test';

// Dress rehearsal of the lending segment, beat by beat, against the live app and the live model: the lending
// counterpart of rehearsal.spec.ts (there is no separate DEMO_SCRIPT.md for lending, so the beats are written
// directly here, mirroring the insurance script's shape). Customer speech is typed into the same pipeline voice
// uses (voice-lending.spec.ts covers the microphone path). The whole run is video recorded, and
// support/docs/rehearsal-lending-report.md gets one row per beat with planned and actual time.
// Run on its own: `npx playwright test e2e/rehearsal-lending.spec.ts` (Chromium only).

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const ROOT = path.resolve(__dirname, '../..');
const VIDEO_DIR = path.resolve(__dirname, '../test-results/rehearsal-lending-video');

type Row = { beat: string; planned: string; at: number; seconds: number; ok: boolean; note: string };
const rows: Row[] = [];
let t0 = 0;
let currentPage: Page | null = null;

async function beat(name: string, planned: string, fn: () => Promise<void>) {
  const start = Date.now();
  let ok = true;
  let note = '';
  try {
    await fn();
  } catch (e) {
    ok = false;
    note = String((e as Error).message || e).split('\n')[0].slice(0, 120);
    const seen = await currentPage?.evaluate(() => `${[...document.querySelectorAll('h2')].map((h) => h.textContent).find((t) => /^Step \d/.test(t || '')) || 'no step'} | ${[...document.querySelectorAll('[role=alert]')].map((a) => (a as HTMLElement).innerText.replace(/\s+/g, ' ')).join(' / ').slice(0, 200)}`).catch(() => '');
    if (seen) note += ` [screen: ${seen}]`;
    await currentPage?.screenshot({ path: path.join(VIDEO_DIR, `..`, `rehearsal-lending-fail-${rows.length + 1}.png`) }).catch(() => {});
  }
  rows.push({ beat: name, planned, at: (start - t0) / 1000, seconds: (Date.now() - start) / 1000, ok, note });
}

test('REHEARSAL-LND The lending flow, start to finish', async () => {
  test.setTimeout(420_000);
  fs.rmSync(VIDEO_DIR, { recursive: true, force: true });
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    permissions: ['microphone'],
    acceptDownloads: true,
    recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 720 } },
  });
  const page: Page = await ctx.newPage();
  currentPage = page;
  page.setDefaultTimeout(25_000);

  const agentLines = async () => [...(await page.evaluate(() => document.body.innerText)).matchAll(/^(?:OmniCB|Integrity Guardian): (.+)$/gm)].map((m) => m[1]);
  const closeDrawer = async () => {
    const close = page.getByRole('button', { name: 'Close Drawer' });
    for (let i = 0; i < 3 && (await close.isVisible().catch(() => false)); i++) {
      await close.click().catch(() => {});
      await page.waitForTimeout(500);
    }
  };
  const ask = async (text: string, ok: (reply: string) => boolean = () => true, timeout = 90_000): Promise<string> => {
    await closeDrawer();
    const before = (await agentLines()).length;
    await page.getByTestId('ask-input').fill(text);
    await page.getByTestId('ask-button').click();
    let reply = '';
    await expect.poll(async () => { const l = await agentLines(); reply = l.length > before ? l[l.length - 1] : ''; return reply; }, { timeout, intervals: [1000] }).toBeTruthy();
    let stable = 0;
    for (let i = 0; i < 60 && !(stable >= 3 && ok(reply)); i++) {
      await page.waitForTimeout(1000);
      const l = await agentLines();
      const now = l.length > before ? l[l.length - 1] : reply;
      if (now === reply) stable++; else { reply = now; stable = 0; }
    }
    await page.waitForTimeout(1500);
    return reply;
  };
  const input = (id: string) => page.locator(`#${id} input, input#${id}`).first();

  try {
    await page.goto(BASE);
    await page.evaluate(() => localStorage.clear());
    await page.goto(BASE);
    t0 = Date.now();

    await beat('Opening choice, then accept the co-browsing session', '0:00-0:12', async () => {
      await page.click('#industry-tile-lending');
      await expect(page.getByRole('button', { name: /Apply for a loan/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /Review my loan agreement/ })).toBeVisible();
      await page.getByRole('button', { name: /Apply for a loan/ }).click();
      await page.getByRole('button', { name: /Accept and start co-browsing/ }).click();
      await expect(page.getByText(/^(OmniCB|Integrity Guardian): /)).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(3000);
    });

    await beat('Agent fills the profile, Confirm or Undo for income', '0:12-0:50', async () => {
      // A compound 4-fact sentence (name, DOB, gender, income) sometimes takes the agent longer than a short
      // timeout to parse and fill in full (confirmed live: the same sentence filled every field correctly in
      // under 50s end to end) — a generous budget here, matching the 60-90s waits used elsewhere in this file for
      // similar live-model round trips, avoids a false failure rather than a real one.
      await ask('My name is Rahul Mehta, I was born on twelfth July nineteen ninety, I am male, and I earn about eighteen lakhs a year.');
      await expect(input('field-full-name')).toHaveValue(/Rahul/i, { timeout: 60_000 });
      await expect(page.locator('#field-approvals')).toBeVisible({ timeout: 20_000 });
      const confirm = page.locator('#field-approvals').getByRole('button', { name: 'Confirm' });
      for (let i = 0; i < 4 && (await confirm.count()) > 0; i++) await confirm.first().click();
      await expect(page.locator('#field-approvals')).toBeHidden();
      if (!(await input('field-dob').inputValue())) await input('field-dob').fill('12/07/1990');
      // exact: true matters here: "Male" without it also matches the "Female" button ("male" is a substring of
      // "Female"), unlike insurance's "Female" target which has no such collision.
      if (!(await page.locator('#field-gender button.border-emerald-500, #field-gender [aria-pressed=true]').count())) await page.getByRole('button', { name: 'Male', exact: true }).click();
      if (!(await page.locator('#select-annual-income').inputValue())) await page.locator('#select-annual-income').selectOption('15L-20L');
      if (!(await input('input-employer-name').inputValue())) await input('input-employer-name').fill('Nimbus Technologies Pvt. Ltd.');
      if (!(await input('input-address').inputValue())) await input('input-address').fill('14 MG Road, Pune');
    });

    await beat('Scan the sample Aadhaar: privacy panel and the discrepancy card', '0:50-1:05', async () => {
      await page.getByRole('button', { name: /Masked Aadhaar/ }).click();
      await expect(page.getByText(/Done/).first()).toBeVisible({ timeout: 90_000 });
      await expect(page.locator('#field-discrepancies')).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('#field-discrepancies')).toContainText(/Name/i);
      for (let i = 0; i < 6 && (await page.locator('#field-discrepancies').count()) > 0; i++) {
        await page.locator('#field-discrepancies').getByRole('button', { name: 'Keep mine' }).first().click();
        await page.waitForTimeout(400);
      }
      await expect(page.locator('#field-discrepancies')).toHaveCount(0);
    });

    await beat('Hindi question opens the foreclosure clause; the step gate refuses to skip ahead', '1:05-1:20', async () => {
      await page.getByRole('button', { name: 'हिंदी' }).click();
      await page.waitForTimeout(4000);
      const reply = await ask('फोरक्लोज़र चार्ज कितना लगता है?');
      expect(reply).toMatch(/[ऀ-ॿ]{3}/);
      // Unlike insurance, loan clauses are not wired into the Terms & Conditions drawer's clause-highlight
      // mechanism (see acceptance-lending.spec.ts's LND-04), so there is no "Being explained" badge to check here.
      await closeDrawer();
      await page.getByRole('button', { name: 'English' }).click();
      await page.waitForTimeout(1500);
      await page.getByRole('button', { name: /Continue to Step 2/i }).click();
      await expect(page.getByRole('alert').filter({ hasText: /Finish this step/ })).toBeVisible();
    });

    await beat('Finish the application: step 1 to step 5', '1:05-1:20', async () => {
      const confirm = page.locator('#field-approvals').getByRole('button', { name: 'Confirm' });
      for (let i = 0; i < 4 && (await confirm.count()) > 0; i++) await confirm.first().click();
      await input('input-city').fill('Pune');
      await input('input-pincode').fill('411038');
      const ids = page.locator('#field-identity input');
      if (!(await ids.nth(1).inputValue())) await ids.nth(1).fill('ABCPS1234K');
      if (!(await ids.nth(2).inputValue())) await ids.nth(2).fill('9876543210');
      await page.getByRole('button', { name: /Continue to Step 2/i }).click();
      await page.locator('#card-no-riders input').check();
      await page.getByRole('button', { name: /Continue to Step 3/i }).click();
      // The co-applicant/nominee is optional for a loan: nothing to fill before Step 4.
      await page.getByRole('button', { name: /Continue to Step 4/i }).click();
      await page.locator('#field-section-45 input[type=checkbox]').check();
      await page.getByRole('button', { name: /Review & Confirm Loan/i }).click();
      await expect(page.getByText('Application check')).toBeVisible({ timeout: 15_000 });
    });

    await beat('Step 5: hand the review to Integrity Guardian', '1:20-1:35', async () => {
      // Unlike insurance's Step 5 (a "Download proposed policy" button that reveals a "Review it with Integrity
      // Guardian" follow-up), lending's Step 5 is its own e-sign-and-pay-EMI flow with no download or hand-off
      // button at all: Guardian is reached the same way acceptance-lending.spec.ts's LND-05 reaches it, by
      // switching to its tab directly.
      await page.getByRole('tab', { name: /Integrity Guardian: review/ }).click();
      await expect(page.getByText(/Integrity Guardian, the independent reviewer/).first()).toBeVisible({ timeout: 30_000 });
    });

    await beat('Guardian reviews the sample loan agreement and finds the planted problems', '1:35-2:25', async () => {
      await page.getByRole('button', { name: 'Sample proposed loan agreement (with issues)' }).click();
      await expect(page.getByText(/4 pages, read in your browser/)).toBeVisible({ timeout: 30_000 });
      // The review now starts on its own the moment the document is ready; no separate click.
      const checks = page.getByText('Checks against your application and the rules').locator('xpath=..');
      try {
        await expect(checks).toContainText(/interest rate of/, { timeout: 120_000 });
      } catch (e) {
        const ui = (await page.evaluate(() => document.body.innerText)).split('Document to review:')[1]?.slice(0, 700) ?? '';
        console.log('PANEL>>', ui.replace(/\s+/g, ' '));
        throw new Error(`Review panel said: ${ui.replace(/\s+/g, ' ')}`);
      }
      await expect(checks).toContainText(/2% prepayment penalty, which was not disclosed/);
      const reply = await ask('What happens if I prepay this loan early?', (r) => /prepay|foreclos|penalty|2%|page/i.test(r));
      expect(reply, `Guardian reply was: ${reply}`).toMatch(/prepay|foreclos|penalty/i);
    });

    // There is deliberately no "Fix in the application, then Review again" beat here (unlike insurance): both
    // findings the with-issues loan document plants (interest rate, prepayment penalty) are lender-fixed terms
    // with no fixStep (see guardian-checks-lending.ts and acceptance-lending.spec.ts's LNDX-04 comment), so
    // "Fix in the application" never renders a button to click for this document.

    await beat('Readiness report', '2:25-2:45', async () => {
      await expect(page.getByText('Readiness report')).toBeVisible();
      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), page.getByRole('button', { name: 'Download the report' }).click()]);
      expect(download.suggestedFilename()).toMatch(/^guardian-report-NXP-.*\.md$/);
    });
  } finally {
    const video = page.video();
    await ctx.close();
    const webm = video ? await video.path().catch(() => null) : null;
    await browser.close();

    let videoNote = 'not recorded';
    if (webm && fs.existsSync(webm)) {
      const mb = fs.statSync(webm).size / 1024 / 1024;
      if (mb < 25) {
        fs.mkdirSync(path.join(ROOT, 'support/docs/rehearsal'), { recursive: true });
        const dest = path.join(ROOT, 'support/docs/rehearsal/rehearsal-lending.webm');
        fs.copyFileSync(webm, dest);
        videoNote = `support/docs/rehearsal/rehearsal-lending.webm (${mb.toFixed(1)} MB)`;
      } else {
        videoNote = `${path.relative(ROOT, webm)} (${mb.toFixed(1)} MB, left in test-results because it is over 25 MB)`;
      }
    }
    const total = rows.length ? rows[rows.length - 1].at + rows[rows.length - 1].seconds : 0;
    const lines = [
      `# Lending dress rehearsal report (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
      '',
      `The lending segment, start to finish, against ${BASE} with the live model. Customer speech is typed into the same pipeline voice uses (voice-lending.spec.ts covers the microphone path). Total ${total.toFixed(0)} s of automation.`,
      '',
      `Video: ${videoNote}`,
      '',
      '| Beat | Planned | Started at (s) | Took (s) | Result | Note |',
      '|---|---|---|---|---|---|',
      ...rows.map((r) => `| ${r.beat} | ${r.planned} | ${r.at.toFixed(0)} | ${r.seconds.toFixed(0)} | ${r.ok ? 'pass' : 'FAIL'} | ${r.note.replace(/\|/g, '/')} |`),
      '',
      `${rows.filter((r) => r.ok).length} of ${rows.length} beats passed.`,
      '',
    ];
    fs.writeFileSync(path.join(ROOT, 'support/docs/rehearsal-lending-report.md'), lines.join('\n'));
  }
  const failed = rows.filter((r) => !r.ok);
  expect(failed.map((r) => `${r.beat}: ${r.note}`)).toEqual([]);
});
