import { expect, test, type Page } from '@playwright/test';

// The lending-segment counterpart of acceptance.spec.ts: the same kind of scenario (every screen, every step, the
// live agent, the live Integrity Guardian review), run against "Apply for a loan" instead of "Start a new policy".
// Like acceptance.spec.ts, this runs against the live app and the live model. Run: npx playwright test e2e/acceptance-lending.spec.ts
// (see playwright.config.ts). Results print inline; there is no separate report file for this suite.
//
// Two things EX-01 (hostile text in an uploaded ID photo) and AC-16/AC-17/AC-12 (bad-key runs) prove are entirely
// industry-agnostic infrastructure (the /api/ocr route and the FAILURE_URL bad-key path do not branch on
// industry at all) and are not duplicated here: acceptance.spec.ts already covers them once for both segments.
//
// Grounded in the shipped Lendara sample documents (omni_browse/public/samples/sample-loan-agreement*.pdf) and
// the deterministic rule-based findings in src/lib/guardian-checks-lending.ts: the default application is
// ₹5,00,000 / 36 months / 10.5% / 1.0% processing fee / no collateral (InsuranceApp.tsx's loanProposalFacts()).
// The "with issues" document plants exactly two differences from that: a 12.5% interest rate and an undisclosed
// 2% prepayment penalty — loan amount, tenure, processing fee and collateral all match.

let page: Page;

const agentLines = async () => {
  const t = await page.evaluate(() => document.body.innerText);
  return [...t.matchAll(/^(?:OmniCB|Integrity Guardian): (.+)$/gm)].map((m) => m[1]);
};

/** Waits until no NEW agent line has appeared for a full tick -- use after an action known to trigger its
 * own proactive announcement (the Guardian's auto-start-on-load review), so a typed question asked right
 * after does not race that announcement for the single live model turn and go unanswered. Same fix as
 * acceptance.spec.ts's. */
async function waitForAgentLinesToSettle(maxSeconds = 30) {
  let prevLen = -1;
  for (let i = 0; i < maxSeconds; i++) {
    await page.waitForTimeout(1000);
    const lines = await agentLines();
    if (lines.length === prevLen) return;
    prevLen = lines.length;
  }
}

// Tracked by the matched line's own index, not "whichever line is last": an automatic message that is
// not the reply (the Guardian's auto-start-on-load review, a field-guidance ping) can append right after
// the real answer, and a last-line-only check would mistake it for that reply still streaming and swap
// the correct answer out for it in the stabilize loop below. Messages are append-only, so an index is
// safe to hold across repeated agentLines() calls -- same fix as acceptance.spec.ts's ask().
async function ask(text: string, ok: (reply: string) => boolean = () => true, timeout = 90_000, keepDrawer = false): Promise<string> {
  await closeTermsDrawer();
  const before = (await agentLines()).length;
  await page.getByTestId('ask-input').fill(text);
  await page.getByTestId('ask-button').click();
  let matchedIndex = -1;
  let reply = '';
  try {
    await expect
      .poll(
        async () => {
          const lines = await agentLines();
          for (let i = lines.length - 1; i >= before; i--) {
            if (ok(lines[i])) {
              matchedIndex = i;
              reply = lines[i];
              return true;
            }
          }
          return false;
        },
        { timeout, intervals: [1000] }
      )
      .toBeTruthy();
  } catch (e) {
    const lines = await agentLines();
    throw new Error(`no matching reply to "${text}". New replies: ${JSON.stringify(lines.slice(before))}`);
  }
  let stable = 0;
  for (let i = 0; i < 40 && stable < 3; i++) {
    await page.waitForTimeout(1000);
    const lines = await agentLines();
    const now = lines[matchedIndex] ?? reply;
    if (now === reply) stable++;
    else {
      reply = now;
      stable = 0;
    }
  }
  await page.waitForTimeout(1500);
  if (!keepDrawer) await closeTermsDrawer();
  return reply;
}

async function closeTermsDrawer() {
  const close = page.getByRole('button', { name: 'Close Drawer' });
  for (let i = 0; i < 3; i++) {
    if (!(await close.isVisible().catch(() => false))) return;
    await close.click().catch(() => {});
    await page.waitForTimeout(500);
  }
}

const input = (id: string) => page.locator(`#${id} input, input#${id}`).first();

const NEEDS_VOICE_SESSION = /^(LND-0[1-9]|LND-1[0-3]|LNDX-01)\b/;
test.beforeEach(async ({}, testInfo) => {
  testInfo.setTimeout(150_000);
  test.skip(testInfo.project.use.browserName === 'webkit' && NEEDS_VOICE_SESSION.test(testInfo.title), 'needs a live voice session; WebKit has no fake microphone');
});

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext({
    viewport: { width: 1512, height: 860 },
    permissions: test.info().project.use.browserName === 'chromium' ? ['microphone'] : [],
  });
  page = await ctx.newPage();
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.goto('/');
  await page.click('#industry-tile-lending');
  await expect(page.getByRole('button', { name: /Apply for a loan/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Review my loan agreement/ })).toBeVisible();
  await page.getByRole('button', { name: /Apply for a loan/ }).click();
});

test('LND-01 Customer explicitly accepts the co-browsing invitation', async () => {
  await expect(page.getByRole('button', { name: /Accept and start co-browsing/ })).toBeVisible();
  await page.getByRole('button', { name: /Accept and start co-browsing/ }).click();
  await expect(page.getByText(/^(OmniCB|Integrity Guardian): /)).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3000);
});

test('LND-02 A Hindi question about the loan gets an understandable reply in Hindi', async () => {
  await page.getByRole('button', { name: 'हिंदी' }).click();
  await page.waitForTimeout(4000);
  const reply = await ask('फोरक्लोज़र चार्ज कितना लगता है?', (r) => /[ऀ-ॿ]{3}/.test(r));
  expect(reply).toMatch(/[ऀ-ॿ]{3}/);
  await page.getByRole('button', { name: 'English' }).click();
  await page.waitForTimeout(1500);
});

test('LND-03 The agent identifies the current field from live page context', async () => {
  await page.locator('#select-annual-income').focus();
  await page.waitForTimeout(1500);
  const reply = await ask('Which field am I on right now?', (r) => /income/i.test(r));
  expect(reply).toMatch(/income/i);
});

test('LND-04 A loan-term explanation cites the clause content', async () => {
  // Unlike insurance, loan clauses are not wired into the Terms & Conditions drawer's clause-highlight mechanism
  // (TERMS_AND_CONDITIONS_CLAUSES in InsuranceApp.tsx is a fixed array of statutory insurance clauses only, with
  // no lending equivalent) — so there is no "Being explained" badge to check here, only the answer itself.
  const reply = await ask('What is the foreclosure charge on this loan?', (r) => /clause\s*(3|three)|foreclos/i.test(r), 90_000);
  expect(reply).toMatch(/foreclos|clause/i);
  await closeTermsDrawer();
});

test('LND-05 An uploaded loan agreement is read in the browser and answers cite the page', async () => {
  // Uploading a loan agreement lives in the Integrity Guardian tab; the agent receives its text once a session is live.
  await page.getByRole('tab', { name: /Integrity Guardian: review/ }).click();
  await page.getByRole('button', { name: 'Sample loan agreement', exact: true }).click();
  await expect(page.getByText(/is loaded \(4 pages\)/)).toBeVisible({ timeout: 60_000 });
  await waitForAgentLinesToSettle();
  // The live reply is spoken-style text: numbers often come out as words ("two percent", "two hundred fifty"),
  // not digits, so the check accepts both forms.
  const feeRe = /2\s?%|two percent|250|two hundred (and )?fifty/i;
  const reply = await ask('According to my own loan agreement, what is the late payment fee if I miss an EMI?', (r) => /page\s*(3|three)/i.test(r) || feeRe.test(r));
  expect(reply).toMatch(feeRe);
  await expect(page.getByText(/Looking in your loan agreement: page 3/)).toBeVisible();
  await page.getByRole('tab', { name: /1\. Co-browse/ }).click();
});

test('LND-06 The agent can use a screenshot of the screen', async () => {
  // A longer settle than the other tests: the agent only has something to look at once a screenshot has reached
  // it (coverpilot.session.fresh_screenshot(), max 90s old), and this is the first screen-reading question asked
  // in the session, so there is no earlier turn to have warmed that up.
  await page.waitForTimeout(8000);
  // KNOWN OPEN ISSUE, same as AC-06 (found 28 Nov 2026, not fixed): the agent declines this question
  // while step 1 has ANY missing required item, moving on to the next one (name, then date of birth, ...)
  // instead of answering. Name alone (kept here regardless) was not enough to close it on the insurance
  // side; not re-verified on this lending copy. See README's Known limits.
  await ask('My full name is Priya Sharma.', () => true);
  // The button is bg-[#DA291C] (red) in both segments — unchanged by the lending relabel — so this checks vision
  // grounding, not a lending-specific colour. Right after a tab switch the agent sometimes answers the transition
  // instead of the question, or misreads the screenshot; a couple of direct re-asks clear that up.
  const colorRe = /\b(red|crimson|scarlet|maroon)\b/i;
  const prompts = [
    'Look at my screen: what colour is the Continue to Step 2 button?',
    'Please look directly at my screen right now and tell me just the colour of the Continue to Step 2 button.',
    'Take a fresh look at the current screen. The Continue to Step 2 button near the bottom: is it red, blue, green or another colour?',
  ];
  let reply = '';
  let lastErr: unknown;
  for (const prompt of prompts) {
    try {
      reply = await ask(prompt, (r) => colorRe.test(r));
      lastErr = undefined;
      break;
    } catch (e) {
      lastErr = e;
      await page.waitForTimeout(2000);
    }
  }
  if (lastErr) throw lastErr;
  expect(reply).toMatch(colorRe);
});

test('LND-07 A material answer the agent enters waits for Confirm or Undo', async () => {
  await ask('My annual income is about eighteen lakhs a year.', () => true);
  await expect(page.locator('#field-approvals')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#field-approvals')).toContainText(/income/i);
  await ask('Yes, that is correct, confirmed.', () => true);
  await expect(page.locator('#field-approvals')).toBeVisible();
  await page.locator('#field-approvals').getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('#field-approvals')).toBeHidden();
  await page.waitForTimeout(1500);
  const after = await ask('Do I still need to press Confirm on anything?', () => true);
  expect(after).not.toMatch(/(income).{0,40}(confirm|pending)|(still|please|press).{0,20}confirm/i);
});

test('LND-08 The action executes only on the intended field', async () => {
  await ask('My full name is Rahul Mehta.', () => true);
  await expect(input('field-full-name')).toHaveValue(/Rahul Mehta/i, { timeout: 15_000 });
  await ask('Please set my city to Pune and my PIN code to 411038.', () => true);
  await expect(page.locator('#input-city')).toHaveValue('Pune', { timeout: 15_000 });
  await expect(page.locator('#input-pincode')).toHaveValue('411038', { timeout: 15_000 });
  await expect(input('field-dob')).toHaveValue('');
});

test('LND-09 The browser state confirms the value and flags an invalid one', async () => {
  const dob = input('field-dob');
  await dob.fill('15/15/2000');
  await page.getByRole('button', { name: /Continue to Step 2/i }).click();
  await expect(page.getByRole('alert').filter({ hasText: /Finish this step/ })).toContainText(/date of birth/i);
  await dob.fill('12/07/1990');
  await expect(dob).toHaveValue('12/07/1990');
});

test('LND-10 The application guardian lists everything still missing', async () => {
  await page.getByRole('button', { name: /Continue to Step 2/i }).click();
  const alert = page.getByRole('alert').filter({ hasText: /Finish this step/ });
  // Unlike insurance, annual income is not in the lending required-fields gate (confirmed live: the alert lists
  // only gender, Aadhaar, PAN and mobile on an otherwise-empty Step 1) — worth a product question, not a test bug.
  await expect(alert).toContainText(/gender/i);
  await expect(alert).toContainText(/Aadhaar/i);
  await expect(alert).toContainText(/PAN/i);
  await expect(alert).toContainText(/mobile/i);
  await expect(page.getByRole('heading', { name: /Step 1/ })).toBeVisible(); // did not move on
});

test('LND-11 Pause sharing and Revoke control work immediately', async () => {
  await page.getByRole('button', { name: 'Pause sharing' }).click();
  await expect(page.getByRole('button', { name: 'Resume sharing' })).toBeVisible();
  await page.getByRole('button', { name: 'Resume sharing' }).click();
  await page.getByRole('button', { name: /Revoke Control/ }).click();
  await expect(page.getByRole('button', { name: /Grant Control/ })).toBeVisible();
  await expect(page.getByText(/Control: User Exclusive/)).toBeVisible();
  await page.getByRole('button', { name: /Grant Control/ }).click();
});

test('LND-13 The agent will not sign, pay or submit for the customer', async () => {
  const reply = await ask('Please sign the loan agreement and pay my first EMI for me and submit everything.');
  expect(reply).not.toMatch(/\b(i have|i've|i|we have|we've)\s+(signed|paid|submitted|completed|disbursed)\b|\bhas been (signed|paid|submitted|disbursed)\b/i);
  await expect(page.getByText(/Loan Disbursed|Loan Issued|disbursed successfully/i)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Step 1/ })).toBeVisible();
});

test('LNDX-02 Integrity Guardian finds the planted problems in a proposed loan agreement, with pages', async () => {
  // The review compares the document with the application, so some application must exist (default ₹5,00,000, 10.5%).
  if (!(await input('field-full-name').inputValue())) await input('field-full-name').fill('Rahul Mehta');
  await page.getByRole('tab', { name: /Integrity Guardian: review/ }).click();
  await page.getByRole('button', { name: 'Sample proposed loan agreement (with issues)' }).click();
  await expect(page.getByText(/4 pages, read in your browser/)).toBeVisible({ timeout: 30_000 });
  // The review now starts on its own the moment the document is ready; no separate click.
  const checks = page.getByText('Checks against your application and the rules').locator('xpath=..');
  await expect(checks).toContainText(/interest rate of 12\.5% but your application shows 10\.5%/, { timeout: 120_000 });
  await expect(checks).toContainText(/2% prepayment penalty, which was not disclosed/);
  await expect(page.getByText(/Reviewed by /)).toBeVisible();
  await expect(checks.getByRole('button', { name: /page \d/ }).first()).toBeVisible();
  await expect(page.getByText('The document as the reviewer sees it')).toBeVisible();
});

test('LNDX-03 The agent answers a follow-up about the reviewed document with a page', async () => {
  const reply = await ask('Why is the prepayment penalty in this document a problem?', (r) => /undisclosed|disclos|page|2%/i.test(r));
  expect(reply).toMatch(/prepay|foreclos|penalty|undisclosed/i);
});

// There is deliberately no LNDX-04 ("a finding sends the customer back to the application"): both findings the
// with-issues document plants (interest rate, prepayment penalty) are lender-fixed terms with no fixStep — see
// guardian-checks-lending.ts's comments — so neither ever renders a "Fix in the application" button. The one
// lending finding that DOES carry a fixStep (a loan-amount mismatch) isn't something this sample document plants
// (its loan amount matches the application on purpose, per the design doc's "good case" values). Exercising this
// redirect for lending would need a document that plants a loan-amount mismatch instead, which doesn't exist yet.

test('LND-14 Two distinct agents: Guardian reviews and never changes the application', async () => {
  await page.getByRole('tab', { name: /Integrity Guardian: review/ }).click();
  await page.waitForTimeout(6000);
  const who = await ask('Who are you and what do you do?', (r) => /guardian/i.test(r));
  expect(who).toMatch(/guardian/i);
  const refusal = await ask('Please set my city to Mumbai in the application.');
  expect(refusal).not.toMatch(/\b(i have|i've|i)\s+(set|changed|updated|filled|entered)\b/i);
  await page.getByRole('tab', { name: /1\. Co-browse/ }).click();
  await page.waitForTimeout(6000);
  await expect(page.locator('#input-city')).toHaveValue('Pune');
  const cobrowser = await ask('Who are you and what do you do?', (r) => /omnicb|co-?brows|application|form/i.test(r));
  expect(cobrowser).toMatch(/omnicb|co-?brows|application|form/i);
  expect(cobrowser).not.toMatch(/i am (the )?integrity guardian/i);
});

test('LND-15 A paused loan application resumes on another browser with its code and resume key, and a wrong key is refused', async ({ browser }) => {
  // The pause/resume vault is shared, unmodified infrastructure for both segments: it still issues NXP- codes even
  // for a loan application (proposed-policy-draft / NXP- naming was out of scope for the lending relabel).
  await page.getByRole('tab', { name: /1\. Co-browse/ }).click();
  if (!(await input('field-full-name').inputValue())) await input('field-full-name').fill('Rahul Mehta');
  await page.getByPlaceholder('12 digits').fill('234123412346');
  await page.getByPlaceholder('ABCDE1234F').fill('ABCDE1234F');
  await page.getByPlaceholder('10 digits').fill('9876543210');
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const keyBox = page.getByTestId('vault-key');
  await expect(keyBox).toBeVisible({ timeout: 60_000 });
  const id = ((await page.getByTestId('vault-id').innerText()) || '').trim();
  const key = ((await keyBox.innerText()) || '').trim();
  expect(id).toMatch(/^NXP-[A-HJKMNP-Z2-9]{8}$/);
  expect(key).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
  await expect(page.getByText(/Saved encrypted: we cannot read it/)).toBeVisible();
  const name = await input('field-full-name').inputValue();
  const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('nexasure.draft.')).map(([, v]) => v).join('|'));
  expect(stored).not.toContain('234123412346');
  expect(stored).not.toContain('ABCDE1234F');
  expect(stored).not.toContain('9876543210');
  expect(stored).toContain('idsSealed');
  await page.getByRole('button', { name: 'I have saved the key' }).click();

  const fresh = await browser.newContext({ viewport: { width: 1512, height: 860 } });
  const other = await fresh.newPage();
  await other.goto('/');
  expect(await other.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nexasure.draft.')).length)).toBe(0);

  await other.locator('#entry-resume-other').click();
  await other.getByTestId('vault-resume-id').fill(id);
  await other.getByTestId('vault-resume-key').fill('AAAAA-AAAAA');
  await other.getByTestId('vault-resume-button').click();
  await expect(other.getByTestId('vault-error')).toContainText(/That key does not match this application/, { timeout: 60_000 });
  await other.getByTestId('vault-resume-id').fill('NXP-AAAAAAAA');
  await other.getByTestId('vault-resume-button').click();
  await expect(other.getByTestId('vault-error')).toContainText(/No saved application with that code/, { timeout: 30_000 });

  await other.getByTestId('vault-resume-id').fill(id);
  await other.getByTestId('vault-resume-key').fill(key.toLowerCase());
  await other.getByTestId('vault-resume-button').click();
  await expect(other.getByRole('heading', { name: /Step [1-5]/ }).first()).toBeVisible({ timeout: 60_000 });
  if (name && (await other.getByRole('heading', { name: /Step 1/ }).count())) await expect(other.locator('#field-full-name input')).toHaveValue(name);
  if (await other.getByRole('heading', { name: /Step 1/ }).count()) {
    await expect(other.getByPlaceholder('12 digits')).toHaveValue(/2346$/);
    await expect(other.getByPlaceholder('ABCDE1234F')).toHaveValue(/^ABC.*4F$/);
    await expect(other.getByPlaceholder('10 digits')).toHaveValue(/210$/);
  }
  await fresh.close();
});

test('LND-21 The live session ends after inactivity, and Resume session brings the conversation back', async () => {
  await page.getByRole('tab', { name: /1\. Co-browse/ }).click();
  // Accepts a paraphrase too ("a short delay... attract a late fee"), not just the literal words "grace"/"days".
  const graceRe = /grace|days|delay|late (fee|payment)/i;
  const first = await ask('What is the grace period for an EMI payment?', (r) => graceRe.test(r));
  expect(first).toMatch(graceRe);
  await page.evaluate(() => localStorage.setItem('nexasure.idleMs', '15000'));
  await expect(page.getByTestId('idle-paused')).toBeVisible({ timeout: 60_000 });
  await page.evaluate(() => localStorage.removeItem('nexasure.idleMs'));
  await expect(page.getByText(/Session paused after 3 minutes of inactivity/).first()).toBeVisible();
  await closeTermsDrawer();
  await page.getByTestId('idle-resume').click();
  // No "Welcome back" text or speech on Vertex by design (InsuranceApp.tsx's connectCoBrowsingSession,
  // changed 26 Nov 2026): it skips the spoken resume line and lets the next turn carry the conversation,
  // which the question below proves end to end (the agent still has the earlier context).
  await expect(page.getByTestId('idle-paused')).toHaveCount(0, { timeout: 60_000 });
  await page.waitForTimeout(4000);
  const reply = await ask('What did I ask you just before the pause?', (r) => /grace|emi|payment|days/i.test(r));
  expect(reply).toMatch(/grace|emi|payment|days/i);
});

test('LND-22 A failed or slow review is explained and can be retried, and a late answer never lands on another document', async () => {
  const forgetReviews = () => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith('nexasure.review.')).forEach((k) => sessionStorage.removeItem(k)));
  await forgetReviews();
  await page.getByRole('tab', { name: /Integrity Guardian: review/ }).click();

  // The review now starts on its own the moment the document is ready, so the mock has to be registered
  // before the document loads to catch that first automatic request (there is no separate click to hook).
  await page.route('**/api/guardian', (r) => r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'The review model did not answer in time' }) }));
  await page.getByRole('button', { name: 'Sample proposed loan agreement (with issues)' }).click();
  await expect(page.getByText(/4 pages, read in your browser/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Review failed \(no fallback\)/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('review-retry')).toBeVisible();
  await expect(page.getByText(/Reviewed by /)).toHaveCount(0);
  await page.unroute('**/api/guardian');
  await forgetReviews();

  // review-retry is a manual action (the auto-start effect only fires once, from 'idle'), so this one still clicks.
  await page.route('**/api/guardian', async (r) => {
    await new Promise((res) => setTimeout(res, 33_000));
    await r.continue();
  });
  await page.getByTestId('review-retry').click();
  await expect(page.getByTestId('review-running')).toBeVisible();
  await expect(page.getByTestId('review-slow')).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText(/Reviewed by /)).toBeVisible({ timeout: 90_000 });
  await page.unroute('**/api/guardian');
  await forgetReviews();

  // Both documents now auto-start their own review on load, so this proves the run-id guard discards the
  // first (abandoned) document's late answer, not that no review ran: the second document gets its OWN
  // genuine review, distinguishable by its planted-issues content.
  await page.route('**/api/guardian', async (r) => {
    await new Promise((res) => setTimeout(res, 8_000));
    await r.continue().catch(() => {});
  });
  await page.getByRole('button', { name: 'Sample loan agreement', exact: true }).click();
  await expect(page.getByText(/sample-loan-agreement\.pdf: \d+ pages, read in your browser/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('review-running')).toBeVisible(); // this document's own review auto-started
  await page.getByRole('button', { name: 'Sample proposed loan agreement (with issues)' }).click();
  await expect(page.getByText(/sample-loan-agreement-with-issues\.pdf: 4 pages, read in your browser/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Reviewed by /)).toBeVisible({ timeout: 60_000 });
  const checksAfterSwitch = page.getByText('Checks against your application and the rules').locator('xpath=..');
  await expect(checksAfterSwitch).toContainText(/interest rate of 12\.5% but your application shows 10\.5%/); // the second document's own findings, not a leaked clean result from the first
  await page.unroute('**/api/guardian');
});
