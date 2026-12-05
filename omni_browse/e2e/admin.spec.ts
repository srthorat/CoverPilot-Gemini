import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import { fillStep1, startNewPolicy } from './helpers';

// Covers the two admin pages (/admin, the anonymous funnel view, and /admin/leads, the follow-up list):
// the key-gate (locked, wrong key, right key), the cross-navigation link between them, and — the thing
// leads.spec.ts does not check — that the leads table actually surfaces per-session detail: which step a
// session reached and why it stopped (Pause button vs. tab closed/navigated away without pausing).
// Needs the running server's own ADMIN_KEY, same as leads.spec.ts:
//   ADMIN_KEY=<value from the running server's env> npx playwright test e2e/admin.spec.ts
// No live voice session and no live model call: everything here is typing, clicking and direct API reads.

const ADMIN_KEY = process.env.ADMIN_KEY;

async function unlock(page: Page, key: string) {
  await page.getByTestId('admin-key-input').fill(key);
  await page.getByTestId('admin-unlock').click();
}

async function leadsFor(page: Page, match: (l: Record<string, any>) => boolean): Promise<Record<string, any> | undefined> {
  const res = await page.request.get('/api/leads', { headers: { 'x-admin-key': ADMIN_KEY! } });
  expect(res.ok()).toBeTruthy();
  const body = (await res.json()) as { leads: Array<Record<string, any>> };
  return body.leads.find(match);
}

test.describe('admin pages', () => {
  test.beforeEach(() => {
    test.skip(!ADMIN_KEY, "Needs ADMIN_KEY set to the running server's admin key");
  });

  test('ADMIN-01: wrong key is rejected, right key unlocks, and the two admin pages cross-link', async ({ page }) => {
    await page.goto('/admin');
    await expect(page.getByTestId('admin-key-input')).toBeVisible();
    await unlock(page, 'not-the-right-key');
    await expect(page.getByText('Wrong key.')).toBeVisible();

    await unlock(page, ADMIN_KEY!);
    await expect(page.getByRole('heading', { name: 'CoverPilot admin' }).or(page.getByText('CoverPilot admin'))).toBeVisible();
    await expect(page.getByText('Funnel: sessions reaching each step')).toBeVisible();

    const toLeads = page.getByRole('link', { name: /Leads/ });
    await expect(toLeads).toBeVisible();
    await toLeads.click();
    await expect(page).toHaveURL(/\/admin\/leads$/);
    // The stored key carries over (same localStorage key), so /admin/leads should already be unlocked.
    await expect(page.getByTestId('leads-table')).toBeVisible({ timeout: 10_000 });

    const toFunnel = page.getByRole('link', { name: /Funnel/ });
    await expect(toFunnel).toBeVisible();
    await toFunnel.click();
    await expect(page).toHaveURL(/\/admin$/);
  });

  test('ADMIN-02: a paused session shows its step and "Clicked Pause" as the reason it left', async ({ page, context }) => {
    await startNewPolicy(page);
    await fillStep1(page);
    await page.waitForTimeout(1500);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    const draftId = ((await page.getByTestId('vault-id').innerText()) || '').trim();
    await expect(page.getByTestId('vault-id')).not.toBeEmpty();

    await expect.poll(async () => (await leadsFor(page, (l) => l.draftId === draftId))?.reason, { timeout: 15_000 }).toBe('pause_button');

    // Check the admin view from a separate tab: navigating the customer's own tab away would itself trigger
    // its pagehide listener and re-report this same session as reason tab_closed, masking what we're testing.
    const admin = await context.newPage();
    await admin.goto('/admin/leads');
    await unlock(admin, ADMIN_KEY!);
    const row = admin.locator(`[data-testid="lead-row"][data-draft-id="${draftId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText('Applicant profile'); // step 1
    await expect(row).toContainText('Clicked Pause');
  });

  test('ADMIN-03: a session that is left without pausing (tab closed/navigated away) shows "Left without pausing"', async ({ page }) => {
    await startNewPolicy(page);
    await fillStep1(page);
    await page.waitForTimeout(1500);
    const before = Date.now();
    // Navigating away fires the same pagehide signal a real tab close sends (see InsuranceApp.tsx's
    // pagehide/visibilitychange listener) — more reliable to trigger from an automated browser than an
    // actual CDP page close, which does not always run page-lifecycle listeners.
    await page.goto('about:blank');

    await expect
      .poll(
        async () => {
          const lead = await leadsFor(page, (l) => l.name === 'Priya Sharma' && l.reason === 'tab_closed' && l.capturedAt >= before - 1000);
          return lead?.reason;
        },
        { timeout: 15_000 },
      )
      .toBe('tab_closed');

    await page.goto('/admin/leads');
    await unlock(page, ADMIN_KEY!);
    await expect(page.getByText('Left without pausing').first()).toBeVisible({ timeout: 15_000 });
  });

  test('ADMIN-04: a lead row carries a likelihood-to-convert score and expands to show what the session actually did', async ({
    page,
    context,
  }) => {
    await startNewPolicy(page);
    await fillStep1(page);
    await page.waitForTimeout(1500);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    const draftId = ((await page.getByTestId('vault-id').innerText()) || '').trim();
    await expect(page.getByTestId('vault-id')).not.toBeEmpty();

    const lead = await (async () => {
      let found: Record<string, any> | undefined;
      await expect
        .poll(
          async () => {
            found = await leadsFor(page, (l) => l.draftId === draftId);
            return Boolean(found);
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      return found!;
    })();
    expect(lead.insight).toBeTruthy();
    expect(['low', 'medium', 'high']).toContain(lead.insight.likelihood);
    expect(typeof lead.insight.score).toBe('number');
    expect(lead.insight.reasons.length).toBeGreaterThan(0);

    const admin = await context.newPage();
    await admin.goto('/admin/leads');
    await unlock(admin, ADMIN_KEY!);
    const row = admin.locator(`[data-testid="lead-row"][data-draft-id="${draftId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row.getByTestId('lead-likelihood')).toHaveText(/Low|Medium|High/);

    await row.click();
    const detail = admin.locator('[data-testid="lead-detail"]');
    await expect(detail).toBeVisible();
    await expect(detail.getByText('Why this score')).toBeVisible();
    await expect(detail.getByText('What exactly happened')).toBeVisible();
  });

  test('ADMIN-05: the outbound-calling workflow (call status, assignee, notes) can be set and exports to CSV, and is itself admin-gated', async ({
    page,
    context,
  }) => {
    await startNewPolicy(page);
    await fillStep1(page);
    await page.waitForTimeout(1500);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    const draftId = ((await page.getByTestId('vault-id').innerText()) || '').trim();
    await expect(page.getByTestId('vault-id')).not.toBeEmpty();
    await expect.poll(async () => (await leadsFor(page, (l) => l.draftId === draftId))?.sessionId, { timeout: 15_000 }).toBeTruthy();

    // Setting the workflow fields without the admin key is refused — this mutation is admin-only, unlike
    // a lead's own self-reported pause/resume capture, which has to stay open to the public app.
    const unauthed = await page.request.post('/api/leads', { data: { sessionId: draftId, callStatus: 'contacted' } });
    expect(unauthed.status()).toBe(401);

    const admin = await context.newPage();
    await admin.goto('/admin/leads');
    await unlock(admin, ADMIN_KEY!);
    const row = admin.locator(`[data-testid="lead-row"][data-draft-id="${draftId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });

    await row.getByTestId('lead-call-status').selectOption('contacted');
    await row.getByTestId('lead-assigned-to').fill('Riya');
    await row.click();
    const detail = admin.locator('[data-testid="lead-detail"]');
    await detail.getByTestId('lead-notes').fill('Spoke briefly, will call back tomorrow.');
    await detail.getByTestId('lead-notes').blur();

    await expect
      .poll(async () => (await leadsFor(admin, (l) => l.draftId === draftId))?.callStatus, { timeout: 15_000 })
      .toBe('contacted');
    const updated = await leadsFor(admin, (l) => l.draftId === draftId);
    expect(updated?.assignedTo).toBe('Riya');
    expect(updated?.notes).toBe('Spoke briefly, will call back tomorrow.');

    const [download] = await Promise.all([admin.waitForEvent('download'), admin.getByTestId('export-csv-button').click()]);
    const csvPath = await download.path();
    expect(csvPath).toBeTruthy();
    const csv = fs.readFileSync(csvPath!, 'utf8');
    expect(csv).toContain('Lead ID');
    expect(csv).toContain('Call status');
    expect(csv).toContain('Contacted');
    expect(csv).toContain('Riya');
  });

  test('ADMIN-06: the leads page shows a session\'s masked conversation, and reading it needs the admin key', async ({ page, context }) => {
    const sessionId = `admin06-${Date.now()}`;
    // A fresh, well-formed draft id each run (not a fixed one) -- repeated runs would otherwise leave
    // several rows sharing the same draft id in the persisted leads store, making the row locator below
    // ambiguous. No live session needed for any of this.
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const draftId = `NXP-${Array.from({ length: 8 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')}`;

    // Seed a lead and its transcript directly through the public (unauthenticated) endpoints -- this is
    // exactly what the real app sends, just without paying for a live voice session to produce it.
    const leadRes = await page.request.post('/api/leads', {
      data: { sessionId, draftId, name: 'Priya Sharma', mobile: '9876543210', step: 2, industry: 'insurance', lang: 'en' },
    });
    expect(leadRes.ok()).toBeTruthy();
    const line1 = await page.request.post('/api/transcript', {
      data: { sessionId, sender: 'user', text: 'My mobile is 9876543210, what is covered?' },
    });
    expect(line1.ok()).toBeTruthy();
    const line2 = await page.request.post('/api/transcript', {
      data: { sessionId, sender: 'agent', role: 'cobrowse', text: 'Accidental death is covered up to the sum assured.' },
    });
    expect(line2.ok()).toBeTruthy();

    // Reading it back needs the admin key, same as leads/telemetry -- this is an admin-only surface.
    const unauthed = await page.request.get(`/api/transcript?sessionId=${sessionId}`);
    expect(unauthed.status()).toBe(401);

    const admin = await context.newPage();
    await admin.goto('/admin/leads');
    await unlock(admin, ADMIN_KEY!);
    const row = admin.locator(`[data-testid="lead-row"][data-draft-id="${draftId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();

    const transcript = admin.locator('[data-testid="lead-transcript"]');
    await expect(transcript).toBeVisible();
    await expect(transcript).toContainText('Customer:');
    await expect(transcript).toContainText('OmniCB Agent:');
    await expect(transcript).toContainText('[mobile masked]'); // the identity number never shows up raw
    await expect(transcript).not.toContainText('9876543210');
    await expect(transcript).toContainText('Accidental death is covered');
  });

  test('ADMIN-07: the leads filter narrows the table and export, and export leaves an audit log entry', async ({ page, context }) => {
    const sessionId = `admin07-${Date.now()}`;
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const draftId = `NXP-${Array.from({ length: 8 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')}`;
    const leadRes = await page.request.post('/api/leads', {
      data: { sessionId, draftId, name: 'Priya Sharma', mobile: '9876543210', step: 2, industry: 'insurance', lang: 'en' },
    });
    expect(leadRes.ok()).toBeTruthy();

    const admin = await context.newPage();
    await admin.goto('/admin/leads');
    await unlock(admin, ADMIN_KEY!);
    const row = admin.locator(`[data-testid="lead-row"][data-draft-id="${draftId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });

    // "Pending calls" keeps a fresh, un-contacted lead; "Converted" does not.
    await admin.getByTestId('leads-filter').selectOption('pending');
    await expect(row).toBeVisible();
    await admin.getByTestId('leads-filter').selectOption('converted');
    await expect(row).toHaveCount(0);
    await admin.getByTestId('leads-filter').selectOption('all');
    await expect(row).toBeVisible();

    const before = (await (await page.request.get('/api/leads', { headers: { 'x-admin-key': ADMIN_KEY! } })).json()).exportLog.length;
    const [download] = await Promise.all([admin.waitForEvent('download'), admin.getByTestId('export-csv-button').click()]);
    expect(await download.path()).toBeTruthy();
    await expect
      .poll(async () => (await (await page.request.get('/api/leads', { headers: { 'x-admin-key': ADMIN_KEY! } })).json()).exportLog.length, {
        timeout: 10_000,
      })
      .toBeGreaterThan(before);
  });

  test('ADMIN-08: the funnel page shows every step reached and the masked transcript for a session, no live model call', async ({
    page,
    context,
  }) => {
    const sessionId = `admin08-${Date.now()}`;
    await page.request.post('/api/telemetry', { data: { sessionId, event: 'step_reached', step: 1 } });
    await page.request.post('/api/telemetry', { data: { sessionId, event: 'step_reached', step: 2 } });
    await page.request.post('/api/telemetry', { data: { sessionId, event: 'guardian_opened', step: 2 } });
    await page.request.post('/api/transcript', { data: { sessionId, sender: 'user', text: 'What riders are available?' } });
    await page.request.post('/api/transcript', { data: { sessionId, sender: 'agent', role: 'cobrowse', text: 'Critical illness, accidental death and waiver of premium.' } });

    const admin = await context.newPage();
    await admin.goto('/admin');
    await unlock(admin, ADMIN_KEY!);
    const row = admin.locator('tbody tr', { hasText: sessionId.slice(0, 8) });
    await expect(row.first()).toBeVisible({ timeout: 15_000 });
    await row.first().click();

    await expect(admin.getByText('All steps')).toBeVisible();
    await expect(admin.getByText(/step_reached \(step 2\)/)).toBeVisible();
    await expect(admin.getByText(/guardian_opened/).first()).toBeVisible();
    await expect(admin.getByText(/Critical illness, accidental death/)).toBeVisible({ timeout: 15_000 });
    // The sentiment button is present but deliberately not clicked here -- rating is a live model call,
    // and this file's whole suite is meant to stay free of those; see api/transcript/sentiment/route.ts.
    await expect(admin.getByRole('button', { name: 'Rate sentiment' })).toBeVisible();
  });

  test('ADMIN-09: ?resume=<code> pre-fills the proposal code and opens the resume panel, with no key included', async ({ page }) => {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const code = `NXP-${Array.from({ length: 8 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')}`;
    await page.goto(`/?resume=${code}`);
    const panelInput = page.getByTestId('vault-resume-id');
    await expect(panelInput).toBeVisible({ timeout: 15_000 });
    await expect(panelInput).toHaveValue(code);
    await expect(page.getByTestId('vault-resume-key')).toHaveValue(''); // the key is never in the link
    // The code is consumed from the URL once read, so it does not linger in the address bar.
    expect(page.url()).not.toContain('resume=');
  });

  test('ADMIN-10: leads page offers a resume link, a category badge, and callback scheduling', async ({ page, context }) => {
    const sessionId = `admin10-${Date.now()}`;
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const draftId = `NXP-${Array.from({ length: 8 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')}`;
    const leadRes = await page.request.post('/api/leads', {
      data: { sessionId, draftId, name: 'Priya Sharma', mobile: '9876543210', step: 4, industry: 'insurance', lang: 'en' },
    });
    expect(leadRes.ok()).toBeTruthy();

    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const admin = await context.newPage();
    await admin.goto('/admin/leads');
    await unlock(admin, ADMIN_KEY!);
    const row = admin.locator(`[data-testid="lead-row"][data-draft-id="${draftId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    // Step 4 is a structural high_intent signal on its own, with no live model call involved.
    await expect(row.getByTestId('lead-category')).toHaveText('High intent');

    await row.click();
    const detail = admin.locator('[data-testid="lead-detail"]');
    await expect(detail).toBeVisible();

    await detail.getByTestId('copy-resume-link').click();
    await expect(detail.getByTestId('copy-resume-link')).toHaveText('Copied!');
    const clipboard = await admin.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toBe(`${new URL(admin.url()).origin}/?resume=${draftId}`);
    expect(clipboard).not.toContain('key'); // never the resume key, only the code

    await detail.getByTestId('lead-callback-at').fill('2027-01-15T10:30');
    await expect(detail.getByText(/Scheduled for/)).toBeVisible();
    await expect
      .poll(async () => (await leadsFor(admin, (l) => l.sessionId === sessionId))?.callbackAt, { timeout: 10_000 })
      .toBeTruthy();
  });

  test('ADMIN-11: the Kanban board sorts leads into columns by call status, and dragging a card changes it', async ({ page, context }) => {
    const sessionId = `admin11-${Date.now()}`;
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const draftId = `NXP-${Array.from({ length: 8 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')}`;
    const leadRes = await page.request.post('/api/leads', {
      data: { sessionId, draftId, name: 'Priya Sharma', mobile: '9876543210', step: 2, industry: 'insurance', lang: 'en' },
    });
    expect(leadRes.ok()).toBeTruthy();

    const admin = await context.newPage();
    await admin.goto('/admin/leads');
    await unlock(admin, ADMIN_KEY!);
    await expect(admin.getByTestId('leads-table')).toBeVisible({ timeout: 15_000 });

    await admin.getByTestId('view-kanban').click();
    const cardSelector = `[data-testid="kanban-card"][data-draft-id="${draftId}"]`;
    const pendingColumn = admin.getByTestId('kanban-column-pending');
    const contactedColumn = admin.getByTestId('kanban-column-contacted');
    const card = admin.locator(cardSelector);
    await expect(pendingColumn.locator(cardSelector)).toBeVisible({ timeout: 10_000 });

    // Playwright's dragTo() drives mouse events, which this board's native HTML5 drag-and-drop (draggable +
    // DragEvent/DataTransfer) does not reliably respond to -- dispatch the real DragEvent sequence instead,
    // which exercises the actual onDragStart/onDrop handlers the same way a real drag does.
    await admin.evaluate(
      ({ cardSel, columnSel }) => {
        const card = document.querySelector(cardSel) as HTMLElement;
        const column = document.querySelector(columnSel) as HTMLElement;
        const dataTransfer = new DataTransfer();
        card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
        column.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
        column.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
        card.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer }));
      },
      { cardSel: cardSelector, columnSel: '[data-testid="kanban-column-contacted"]' }
    );
    await expect(contactedColumn.locator(cardSelector)).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => (await leadsFor(admin, (l) => l.sessionId === sessionId))?.callStatus, { timeout: 10_000 })
      .toBe('contacted');

    // Clicking a card switches back to the table view with that row expanded, instead of duplicating the
    // whole detail panel (notes, brief, transcript) into the board itself.
    await card.click();
    await expect(admin.getByTestId('leads-table')).toBeVisible();
    await expect(admin.locator('[data-testid="lead-detail"]')).toBeVisible();

    // Found live (twice): the board used to be a fixed-width horizontally-scrolling row, which left the
    // last column (Converted) needing a scroll to reach and looking cut off at the edge. It's a responsive
    // grid now -- assert the last column's right edge is actually within the viewport at the project's
    // standard desktop size (playwright.config.ts), not just "scrollable to eventually".
    await admin.getByTestId('view-kanban').click();
    const viewportWidth = admin.viewportSize()!.width;
    const convertedBox = await admin.getByTestId('kanban-column-converted').boundingBox();
    expect(convertedBox).toBeTruthy();
    expect(convertedBox!.x + convertedBox!.width).toBeLessThanOrEqual(viewportWidth);
  });
});
