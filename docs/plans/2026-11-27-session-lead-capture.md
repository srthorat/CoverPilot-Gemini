# Session Lead Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** every browser session in `omni_browse` that enters a name or mobile number and has not completed payment becomes a lead the business can follow up on, kept in sync as that session pauses, resumes, or converts, visible on a new `/admin/leads` page separate from the existing anonymous `/admin` funnel view.

**Architecture:** a new `leads-store.ts` module (mirroring the existing `telemetry-store.ts` pattern: in-memory map + append-only JSONL on disk) keyed by the telemetry session id, written to via a new `/api/leads` route and a new `leads-client.ts` fire-and-forget helper. Three existing call sites in `InsuranceApp.tsx` (the Pause button, every resume path, and the payment-succeeded event) plus one new `pagehide`/hidden-`visibilitychange` listener drive the three states (`paused` → `resumed` → `converted`, with `converted` terminal). A new `admin/leads/page.tsx` displays the list, reusing the existing `/admin` page's key-gated, polling pattern.

**Tech Stack:** Next.js 16 app router (TypeScript), Node's built-in `node:test` for unit tests (`node --test --experimental-strip-types`), Playwright for e2e.

## Global Constraints

- No Aadhaar or PAN number anywhere in this feature, ever — only name, mobile, step, industry, language.
- A lead needs a name or a valid mobile (`/^[6-9]\d{9}$/`) to exist at all; a session with neither never becomes a lead.
- `converted` is terminal: once set, nothing (a later pause capture, a later resume) can move a lead's status backward.
- No consent/opt-in UI, no CRM/webhook integration, no "mark as contacted" workflow, no inactivity-heartbeat capture beyond pause + end-of-session — see `docs/specs/2026-11-27-paused-session-leads-design.md` "Explicitly out of scope".
- `/api/leads` GET is gated by `ADMIN_KEY` exactly like `/api/telemetry` (404 if unset on the server, 401 if the supplied key is wrong); POST is public, rate-limited.
- Every new store/route file carries a one-paragraph header comment explaining its purpose and how it differs from `telemetry-store.ts`'s no-personal-data rule, same documentation style already used in that file and `vault-store.ts`.

---

### Task 1: `leads-store.ts` — the data layer

**Files:**
- Create: `omni_browse/src/lib/leads-store.ts`
- Test: `omni_browse/src/lib/leads-store.test.ts`

**Interfaces:**
- Produces: `export interface LeadRecord { sessionId: string; draftId?: string; name: string; mobile: string; industry: 'insurance' | 'lending'; lang: string; step: number; status: 'paused' | 'resumed' | 'converted'; capturedAt: number; resumedAt?: number; convertedAt?: number; }`
- Produces: `export function recordLead(input: { sessionId?: unknown; draftId?: unknown; name?: unknown; mobile?: unknown; step?: unknown; industry?: unknown; lang?: unknown }): boolean`
- Produces: `export function markLeadStatus(input: { draftId?: unknown; status?: unknown }): boolean`
- Produces: `export function getLeads(): LeadRecord[]` (sorted by most recent activity, descending)
- Produces: `export function resetLeadsForTests(): void`

- [ ] **Step 1: Write the failing tests**

Create `omni_browse/src/lib/leads-store.test.ts`:

```ts
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLeads, markLeadStatus, recordLead, resetLeadsForTests } from './leads-store.ts';

beforeEach(() => {
  resetLeadsForTests();
  process.env.LEADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-leads-'));
});

test('refuses a capture with neither a name nor a valid mobile', () => {
  assert.equal(recordLead({ sessionId: 's1', name: '', mobile: '', step: 1, industry: 'insurance', lang: 'en' }), false);
  assert.equal(getLeads().length, 0);
});

test('refuses a malformed session id', () => {
  assert.equal(recordLead({ sessionId: '', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' }), false);
});

test('an invalid mobile is dropped (treated as absent) but a name alone is still enough to capture', () => {
  assert.equal(recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '12345', step: 1, industry: 'insurance', lang: 'en' }), true);
  assert.equal(getLeads()[0].mobile, '');
});

test('upserts by sessionId: a second capture for the same session overwrites, not appends', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '9876543210', step: 2, industry: 'insurance', lang: 'en' });
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '9876543210', step: 4, industry: 'insurance', lang: 'hi' });
  const leads = getLeads();
  assert.equal(leads.length, 1);
  assert.equal(leads[0].step, 4);
  assert.equal(leads[0].lang, 'hi');
  assert.equal(leads[0].status, 'paused');
});

test('markLeadStatus finds the row by draftId and transitions it', () => {
  recordLead({ sessionId: 's1', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 2, industry: 'insurance', lang: 'en' });
  assert.equal(markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'resumed' }), true);
  const after = getLeads()[0];
  assert.equal(after.status, 'resumed');
  assert.ok(after.resumedAt);
});

test('markLeadStatus is a no-op for a draftId with no matching lead', () => {
  assert.equal(markLeadStatus({ draftId: 'NXP-ZZZZZZZZ', status: 'resumed' }), true);
  assert.equal(getLeads().length, 0);
});

test('converted is terminal: further recordLead and markLeadStatus calls cannot move it backward', () => {
  recordLead({ sessionId: 's1', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 2, industry: 'insurance', lang: 'en' });
  markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'converted' });
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '9876543210', step: 5, industry: 'insurance', lang: 'en' });
  markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'resumed' });
  const after = getLeads()[0];
  assert.equal(after.status, 'converted');
  assert.equal(after.step, 2); // the post-conversion recordLead call was ignored entirely
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd omni_browse && node --test --experimental-strip-types src/lib/leads-store.test.ts`
Expected: FAIL — `src/lib/leads-store.ts` does not exist yet.

- [ ] **Step 3: Write the implementation**

Create `omni_browse/src/lib/leads-store.ts`:

```ts
// Server side of lead capture: one row per browser session, so later events (resume, payment) can find and
// update the same row instead of appending a fresh anonymous line. Unlike telemetry-store.ts (deliberately
// no personal data, ever), this store exists specifically to hold a name and mobile number for sessions
// that haven't completed payment, so the business has a way to follow up — it never holds Aadhaar or PAN.
// Rows live in a capped in-memory map and are best-effort appended to disk (same data-directory convention
// as telemetry-store.ts/vault-store.ts) so a redeploy mid-demo does not lose them.

import fs from 'node:fs';
import path from 'node:path';

export interface LeadRecord {
  sessionId: string;
  draftId?: string;
  name: string;
  mobile: string;
  industry: 'insurance' | 'lending';
  lang: string;
  step: number;
  status: 'paused' | 'resumed' | 'converted';
  capturedAt: number;
  resumedAt?: number;
  convertedAt?: number;
}

const MAX_LEADS = 2000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DRAFT_ID = /^NXP-[A-HJKMNP-Z2-9]{8}$/;
const MOBILE = /^[6-9]\d{9}$/;

let leads = new Map<string, LeadRecord>();
let loaded = false;

function dataDir(): string {
  if (process.env.LEADS_DIR) return process.env.LEADS_DIR;
  return fs.existsSync('/app/voice-agent-py/data') ? '/app/voice-agent-py/data/leads' : path.resolve('./data/leads');
}

function filePath(): string {
  return path.join(dataDir(), 'leads.jsonl');
}

function lastActivity(r: LeadRecord): number {
  return Math.max(r.capturedAt, r.resumedAt ?? 0, r.convertedAt ?? 0);
}

function evictOldest(): void {
  const rows = [...leads.values()].sort((a, b) => lastActivity(a) - lastActivity(b));
  for (const r of rows) {
    if (leads.size <= MAX_LEADS) break;
    leads.delete(r.sessionId);
  }
}

function loadFromDisk(): void {
  if (loaded) return;
  loaded = true;
  try {
    const text = fs.readFileSync(filePath(), 'utf8');
    for (const line of text.split('\n').filter(Boolean)) {
      try {
        const r = JSON.parse(line) as LeadRecord;
        if (r && typeof r.sessionId === 'string') leads.set(r.sessionId, r);
      } catch {
        // skip a corrupt line
      }
    }
    if (leads.size > MAX_LEADS) evictOldest();
  } catch {
    // no file yet
  }
}

function appendToDisk(r: LeadRecord): void {
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    const p = filePath();
    const stat = fs.existsSync(p) ? fs.statSync(p) : null;
    if (stat && stat.size > MAX_FILE_BYTES) fs.writeFileSync(p, ''); // simplest rotation: a demo needs recent history, not forever
    fs.appendFileSync(p, `${JSON.stringify(r)}\n`);
  } catch (err) {
    console.error('[leads] disk write failed:', (err as Error)?.message || err);
  }
}

/** Full create/update of a lead by sessionId. Returns false (writes nothing) if there's no name or valid
 * mobile to report, or if the shape is wrong. A no-op (still returns true) once the row is already
 * converted — that status never moves backward. */
export function recordLead(input: {
  sessionId?: unknown;
  draftId?: unknown;
  name?: unknown;
  mobile?: unknown;
  step?: unknown;
  industry?: unknown;
  lang?: unknown;
}): boolean {
  loadFromDisk();
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
  if (!SESSION_ID.test(sessionId)) return false;
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : '';
  const mobile = typeof input.mobile === 'string' && MOBILE.test(input.mobile) ? input.mobile : '';
  if (!name && !mobile) return false;

  const existing = leads.get(sessionId);
  if (existing?.status === 'converted') return true; // terminal: ignore further captures for this session

  const industry = input.industry === 'lending' ? 'lending' : 'insurance';
  const lang = typeof input.lang === 'string' ? input.lang.slice(0, 8) : 'en';
  const step = typeof input.step === 'number' && Number.isInteger(input.step) && input.step >= 1 && input.step <= 5 ? input.step : 1;
  const draftId = typeof input.draftId === 'string' && DRAFT_ID.test(input.draftId) ? input.draftId : existing?.draftId;

  const record: LeadRecord = {
    sessionId,
    draftId,
    name,
    mobile,
    industry,
    lang,
    step,
    status: 'paused',
    capturedAt: Date.now(),
    resumedAt: existing?.resumedAt,
    convertedAt: existing?.convertedAt,
  };
  leads.set(sessionId, record);
  if (leads.size > MAX_LEADS) evictOldest();
  appendToDisk(record);
  return true;
}

/** Status-only update, found by draftId (the one identifier the resume/payment call sites actually have).
 * A no-op if no row has that draftId yet, or if that row is already converted. */
export function markLeadStatus(input: { draftId?: unknown; status?: unknown }): boolean {
  loadFromDisk();
  const draftId = typeof input.draftId === 'string' ? input.draftId : '';
  if (!DRAFT_ID.test(draftId)) return false;
  if (input.status !== 'resumed' && input.status !== 'converted') return false;
  const existing = [...leads.values()].find((r) => r.draftId === draftId);
  if (!existing || existing.status === 'converted') return true;
  const now = Date.now();
  const record: LeadRecord = {
    ...existing,
    status: input.status,
    resumedAt: input.status === 'resumed' ? now : existing.resumedAt,
    convertedAt: input.status === 'converted' ? now : existing.convertedAt,
  };
  leads.set(record.sessionId, record);
  appendToDisk(record);
  return true;
}

export function getLeads(): LeadRecord[] {
  loadFromDisk();
  return [...leads.values()].sort((a, b) => lastActivity(b) - lastActivity(a));
}

/** Test-only: clears the in-memory map so each test starts clean (disk is untouched). */
export function resetLeadsForTests(): void {
  leads = new Map();
  loaded = true;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd omni_browse && node --test --experimental-strip-types src/lib/leads-store.test.ts`
Expected: PASS — 7 tests, 0 failures.

- [ ] **Step 5: Commit**

```bash
cd omni_browse
git add src/lib/leads-store.ts src/lib/leads-store.test.ts
git commit -m "feat: add leads-store, keyed by session id with converted as terminal"
```

---

### Task 2: `/api/leads` route and rate limit

**Files:**
- Create: `omni_browse/src/app/api/leads/route.ts`
- Modify: `omni_browse/src/lib/rate-limit.ts` (add a `leads` entry to `LIMITS`)

**Interfaces:**
- Consumes: `recordLead`, `markLeadStatus`, `getLeads` from Task 1's `leads-store.ts`; `guard`, `LIMITS`, `readJsonLimited` from `rate-limit.ts`.
- Produces: `POST /api/leads` and `GET /api/leads` (same shape/auth as `/api/telemetry`).

- [ ] **Step 1: Add the rate limit entry**

In `omni_browse/src/lib/rate-limit.ts`, inside the `LIMITS` object (it currently ends with the `telemetry` entry), add one line immediately after `telemetry`:

```ts
  telemetry: { name: 'telemetry', perMinute: 120, maxBodyBytes: 4_000 }, // one small event per funnel step/action
  leads: { name: 'leads', perMinute: 60, maxBodyBytes: 2_000 }, // one capture/status call per pause, resume or payment
} as const;
```

- [ ] **Step 2: Write the route**

Create `omni_browse/src/app/api/leads/route.ts`:

```ts
import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getLeads, markLeadStatus, recordLead } from '@/lib/leads-store';

/**
 * Lead capture: a session that enters a name or mobile number and has not completed payment becomes a lead
 * the business can follow up on, kept in sync as the same session pauses, resumes, or converts (see
 * leads-store.ts). Unlike telemetry, this deliberately carries personal data (never Aadhaar/PAN) — that is
 * the point of this endpoint, so the admin leads page has someone to call.
 *
 *   POST  { sessionId, draftId?, name, mobile, step, industry, lang }  -> recordLead (create/update by sessionId)
 *   POST  { draftId, status: 'resumed' | 'converted' }                -> markLeadStatus (found by draftId)
 *   GET   the admin list; refuses with 404 unless ADMIN_KEY is set in the environment, and with 401
 *         unless the caller supplies it via ?key= or X-Admin-Key, same as /api/telemetry.
 */

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.leads);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.leads.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const body = read.body ?? {};
  const ok = typeof body.status === 'string' ? markLeadStatus(body) : recordLead(body);
  return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(req: NextRequest) {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return Response.json({ error: 'Admin view is disabled' }, { status: 404 });
  const supplied = req.nextUrl.searchParams.get('key') || req.headers.get('x-admin-key') || '';
  if (supplied !== adminKey) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const limited = guard(req, LIMITS.leads);
  if (limited) return limited;
  return Response.json({ leads: getLeads() }, { headers: { 'Cache-Control': 'no-store' } });
}
```

- [ ] **Step 3: Verify by hand against the dev server**

Run: `cd omni_browse && pnpm dev` (in one terminal), then in another:

```bash
curl -s -X POST http://localhost:3000/api/leads -H 'Content-Type: application/json' \
  -d '{"sessionId":"smoke1","name":"Priya Sharma","mobile":"9876543210","step":2,"industry":"insurance","lang":"en"}'
# expect: {"ok":true}
ADMIN_KEY=test123 curl -s "http://localhost:3000/api/leads?key=test123"
# only works if the dev server itself was started with ADMIN_KEY=test123 in its environment; otherwise
# expect {"error":"Admin view is disabled"} (404) — that's the existing, intentional behavior, same as /api/telemetry
```

Expected: the POST returns `{"ok":true}`; the GET either lists the one captured lead (if `ADMIN_KEY` was set on the server) or correctly refuses with 404.

- [ ] **Step 4: Commit**

```bash
git add src/app/api/leads/route.ts src/lib/rate-limit.ts
git commit -m "feat: add /api/leads route"
```

---

### Task 3: `leads-client.ts` and the shared session id

**Files:**
- Modify: `omni_browse/src/lib/telemetry-client.ts` (export the existing `getSessionId`)
- Create: `omni_browse/src/lib/leads-client.ts`

**Interfaces:**
- Consumes: `getSessionId` (now exported) from `telemetry-client.ts`.
- Produces: `export function reportLead(opts: { draftId?: string; name: string; mobile: string; step: number; industry: 'insurance' | 'lending'; lang: string }): void` and `export function markLeadStatus(draftId: string, status: 'resumed' | 'converted'): void`, both used by Task 4.

- [ ] **Step 1: Export `getSessionId`**

In `omni_browse/src/lib/telemetry-client.ts`, change:

```ts
function getSessionId(): string {
```

to:

```ts
export function getSessionId(): string {
```

- [ ] **Step 2: Write `leads-client.ts`**

Create `omni_browse/src/lib/leads-client.ts`:

```ts
import { getSessionId } from '@/lib/telemetry-client';

// Client side of lead capture: fire-and-forget, never blocks or throws into the caller, same style as
// telemetry-client.ts's track(). Shares its session id so a lead row and that session's telemetry events
// describe the same visitor.

function send(body: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  try {
    const text = JSON.stringify(body);
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/leads', new Blob([text], { type: 'application/json' }));
    } else {
      fetch('/api/leads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text, keepalive: true }).catch(() => {});
    }
  } catch {
    // lead capture never breaks the app
  }
}

export function reportLead(opts: {
  draftId?: string;
  name: string;
  mobile: string;
  step: number;
  industry: 'insurance' | 'lending';
  lang: string;
}): void {
  send({ sessionId: getSessionId(), ...opts });
}

export function markLeadStatus(draftId: string, status: 'resumed' | 'converted'): void {
  if (!draftId) return;
  send({ draftId, status });
}
```

- [ ] **Step 3: Type-check**

Run: `cd omni_browse && npx tsc --noEmit`
Expected: no new errors from `leads-client.ts` or `telemetry-client.ts`.

- [ ] **Step 4: Commit**

```bash
git add src/lib/telemetry-client.ts src/lib/leads-client.ts
git commit -m "feat: add leads-client, sharing telemetry's session id"
```

---

### Task 4: wire the three capture points into `InsuranceApp.tsx`

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx`

**Interfaces:**
- Consumes: `reportLead`, `markLeadStatus` from Task 3's `leads-client.ts`.

- [ ] **Step 1: Import the new helpers**

In `omni_browse/src/app/InsuranceApp.tsx`, change line 4 from:

```ts
import { track } from '@/lib/telemetry-client';
```

to:

```ts
import { track } from '@/lib/telemetry-client';
import { markLeadStatus, reportLead } from '@/lib/leads-client';
```

- [ ] **Step 2: Add the live snapshot ref**

Find this existing block (around line 649-650):

```ts
  const profileRef = useRef(profile);
  profileRef.current = profile;
```

Change it to:

```ts
  const profileRef = useRef(profile);
  profileRef.current = profile;
  // Read by the pagehide/visibilitychange listener below: assigning a plain object during render (not in an
  // effect) means the listener's closure always sees the latest values without re-registering every render.
  const leadSnapshotRef = useRef({ draftId: '', name: '', mobile: '', step: 1, industry: 'insurance' as 'insurance' | 'lending', lang: 'en', paid: false });
  leadSnapshotRef.current = {
    draftId,
    name: profile.fullName,
    mobile: profile.mobileNumber,
    step: activeStep,
    industry,
    lang: selectedLanguage,
    paid: payment.status === 'paid',
  };
```

- [ ] **Step 3: Add the end-of-session listener**

Immediately after the block from Step 2, add:

```ts
  // Every session that enters a name or mobile and has not paid should become a lead, not only ones where
  // the customer clicks Pause: this covers a tab closed, a navigation away, or a refresh. pagehide is the
  // reliable "the page is actually going away" signal; the hidden-visibilitychange fallback catches mobile
  // Safari, which does not fire pagehide on every exit.
  useEffect(() => {
    const captureIfOpen = () => {
      const snap = leadSnapshotRef.current;
      if (snap.paid) return;
      if (!snap.name && !/^[6-9]\d{9}$/.test(snap.mobile)) return;
      reportLead({ draftId: snap.draftId || undefined, name: snap.name, mobile: snap.mobile, step: snap.step, industry: snap.industry, lang: snap.lang });
      track('proposal_paused', { step: snap.step, lang: snap.lang, meta: { industry: snap.industry } });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') captureIfOpen();
    };
    window.addEventListener('pagehide', captureIfOpen);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', captureIfOpen);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
```

- [ ] **Step 4: Capture on explicit Pause**

Find `pauseProposal` (around line 3060):

```ts
  const pauseProposal = async () => {
    if (!draftId) return;
    const saved = draftHasContent ? saveDraft(draftId, { ...draftSnapshot(), idsSealed: await sealIds(idNumbers()) }, activeStep) : true;
```

Change it to:

```ts
  const pauseProposal = async () => {
    if (!draftId) return;
    if (payment.status !== 'paid' && (profile.fullName || /^[6-9]\d{9}$/.test(profile.mobileNumber))) {
      reportLead({ draftId, name: profile.fullName, mobile: profile.mobileNumber, step: activeStep, industry, lang: selectedLanguage });
      track('proposal_paused', { step: activeStep, lang: selectedLanguage, meta: { industry } });
    }
    const saved = draftHasContent ? saveDraft(draftId, { ...draftSnapshot(), idsSealed: await sealIds(idNumbers()) }, activeStep) : true;
```

- [ ] **Step 5: Mark resumed on every resume path**

Find the end of `applyDraft` (around line 3048-3050):

```ts
    setMode('cobrowse');
    setEntry('done');
    return true;
  };
```

Change it to:

```ts
    setMode('cobrowse');
    setEntry('done');
    markLeadStatus(id, 'resumed');
    return true;
  };
```

- [ ] **Step 6: Mark converted when payment succeeds**

Find the `payFirstPremium` `setTimeout` callback (around line 3561-3566):

```ts
    setTimeout(() => {
      const txnId = `NEXA-TXN-${Math.floor(100000000 + Math.random() * 900000000)}`;
      setPayment((p) => ({ ...p, status: 'paid', txnId, paidAt: new Date().toISOString(), amount }));
      setChatMessages((prev) => [...prev, { sender: 'agent', text: `First ${industry === 'lending' ? 'EMI' : 'premium'} of ₹${amount} received (demo checkout: no real money moved). Transaction ${txnId}. You can ${industry === 'lending' ? 'disburse your loan' : 'issue your policy'} now.`, time: stampNow() }]);
      track('payment_succeeded', { step: activeStep, lang: selectedLanguage, meta: { mode: payment.mode } });
    }, 1500);
```

Change it to:

```ts
    setTimeout(() => {
      const txnId = `NEXA-TXN-${Math.floor(100000000 + Math.random() * 900000000)}`;
      setPayment((p) => ({ ...p, status: 'paid', txnId, paidAt: new Date().toISOString(), amount }));
      setChatMessages((prev) => [...prev, { sender: 'agent', text: `First ${industry === 'lending' ? 'EMI' : 'premium'} of ₹${amount} received (demo checkout: no real money moved). Transaction ${txnId}. You can ${industry === 'lending' ? 'disburse your loan' : 'issue your policy'} now.`, time: stampNow() }]);
      track('payment_succeeded', { step: activeStep, lang: selectedLanguage, meta: { mode: payment.mode } });
      markLeadStatus(draftId, 'converted');
    }, 1500);
```

- [ ] **Step 7: Type-check and smoke test by hand**

Run: `cd omni_browse && npx tsc --noEmit`
Expected: no new errors.

Then: `pnpm dev`, open the app, start a policy, fill Step 1, click Pause, and confirm (via `curl "http://localhost:3000/api/leads?key=<ADMIN_KEY>"` with the dev server started as `ADMIN_KEY=test123 pnpm dev`) that a lead with `status: "paused"` now exists.

- [ ] **Step 8: Commit**

```bash
git add src/app/InsuranceApp.tsx
git commit -m "feat: capture a lead on pause, end-of-session, resume and payment"
```

---

### Task 5: `/admin/leads` page

**Files:**
- Create: `omni_browse/src/app/admin/leads/page.tsx`

**Interfaces:**
- Consumes: `GET /api/leads` from Task 2.

- [ ] **Step 1: Write the page**

Create `omni_browse/src/app/admin/leads/page.tsx`:

```tsx
'use client';

// Internal ops view: the sessions that entered a name or mobile number and have not yet paid — the
// business's follow-up list. Separate from /admin (the anonymous funnel view) because this one
// deliberately carries personal data; see leads-store.ts for how a row is created and kept in sync as a
// session pauses, resumes or converts. Gated by ADMIN_KEY, same as /admin.

import { useEffect, useRef, useState } from 'react';

interface Lead {
  sessionId: string;
  draftId?: string;
  name: string;
  mobile: string;
  industry: 'insurance' | 'lending';
  lang: string;
  step: number;
  status: 'paused' | 'resumed' | 'converted';
  capturedAt: number;
  resumedAt?: number;
  convertedAt?: number;
}

const STEP_NAMES = ['Applicant profile', 'Cover and riders', 'Nomination', 'Medical disclosures', 'Binding and receipt'];

const STATUS_STYLE: Record<Lead['status'], string> = {
  paused: 'bg-amber-900/40 text-amber-300 border-amber-700',
  resumed: 'bg-sky-900/40 text-sky-300 border-sky-700',
  converted: 'bg-emerald-900/40 text-emerald-300 border-emerald-700',
};

function lastActivity(l: Lead): number {
  return Math.max(l.capturedAt, l.resumedAt ?? 0, l.convertedAt ?? 0);
}

export default function AdminLeadsPage() {
  const [key, setKey] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    try {
      const stored = localStorage.getItem('cp_admin_key');
      if (stored) {
        setKey(stored);
        setKeyInput(stored);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(`/api/leads?key=${encodeURIComponent(key)}`, { cache: 'no-store' });
        const body = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setError(body.error || `HTTP ${res.status}`);
          return;
        }
        setLeads(body.leads);
        setError(null);
        setUpdatedAt(Date.now());
      } catch (e: any) {
        if (!cancelled) setError(e?.message || String(e));
      }
    };
    load();
    timerRef.current = setInterval(load, 10_000);
    return () => {
      cancelled = true;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [key]);

  const unlock = () => {
    const trimmed = keyInput.trim();
    if (!trimmed) return;
    try {
      localStorage.setItem('cp_admin_key', trimmed);
    } catch {
      // ignore
    }
    setKey(trimmed);
  };

  if (!key || (error === 'Unauthorized' && leads === null)) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-slate-950 text-white px-4">
        <div className="max-w-sm w-full space-y-3">
          <h1 className="text-lg font-bold">CoverPilot admin</h1>
          <p className="text-xs text-slate-400">Enter the admin key (ADMIN_KEY on the server) to see captured leads.</p>
          <input
            type="password"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && unlock()}
            aria-label="Admin key"
            className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm"
            placeholder="Admin key"
          />
          <button type="button" onClick={unlock} className="w-full px-3 py-2 rounded-lg bg-[#582be8] hover:bg-[#481dd4] font-semibold text-sm">
            Unlock
          </button>
          {error && error !== 'Unauthorized' && <p className="text-xs text-red-400">{error}</p>}
          {error === 'Unauthorized' && <p className="text-xs text-red-400">Wrong key.</p>}
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-slate-950 text-white px-4 sm:px-8 py-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-bold">CoverPilot admin · leads</h1>
        <div className="text-xs text-slate-400">
          {error && <span className="text-red-400 mr-2">{error}</span>}
          {updatedAt && <span>Updated {new Date(updatedAt).toLocaleTimeString()} · refreshes every 10s</span>}
        </div>
      </div>

      {!leads ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : (
        <section className="p-4 rounded-xl bg-slate-900 border border-slate-800">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400">
                <tr>
                  <th className="pr-3 pb-1">Name</th>
                  <th className="pr-3 pb-1">Mobile</th>
                  <th className="pr-3 pb-1">Product</th>
                  <th className="pr-3 pb-1">Step reached</th>
                  <th className="pr-3 pb-1">Language</th>
                  <th className="pr-3 pb-1">Status</th>
                  <th className="pb-1">Last activity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {leads.map((l) => (
                  <tr key={l.sessionId}>
                    <td className="pr-3 py-1">{l.name || '—'}</td>
                    <td className="pr-3 py-1 font-mono">{l.mobile || '—'}</td>
                    <td className="pr-3 py-1 capitalize">{l.industry}</td>
                    <td className="pr-3 py-1">{STEP_NAMES[l.step - 1] ?? l.step}</td>
                    <td className="pr-3 py-1">{l.lang}</td>
                    <td className="pr-3 py-1">
                      <span className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${STATUS_STYLE[l.status]}`}>{l.status}</span>
                    </td>
                    <td className="py-1 text-slate-400">{new Date(lastActivity(l)).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {leads.length === 0 && <p className="text-xs text-slate-500 mt-2">No leads yet.</p>}
          </div>
        </section>
      )}
    </main>
  );
}
```

- [ ] **Step 2: Type-check and verify by hand**

Run: `cd omni_browse && npx tsc --noEmit`
Expected: no new errors.

Then with the dev server running as `ADMIN_KEY=test123 pnpm dev`, open `http://localhost:3000/admin/leads`, unlock with `test123`, and confirm the table renders (empty, or showing leads captured in earlier manual tests).

- [ ] **Step 3: Commit**

```bash
git add src/app/admin/leads/page.tsx
git commit -m "feat: add /admin/leads page"
```

---

### Task 6: end-to-end coverage

**Files:**
- Create: `omni_browse/e2e/leads.spec.ts`

**Interfaces:**
- Consumes: `fillStep1`, `startNewPolicy` from `./helpers` (existing); the running app's `/api/leads` GET.

- [ ] **Step 1: Write the spec**

Create `omni_browse/e2e/leads.spec.ts`:

```ts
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
  const res = await page.request.get(`/api/leads?key=${encodeURIComponent(ADMIN_KEY!)}`);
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
  const afterPause = await page.request.get(`/api/leads?key=${encodeURIComponent(ADMIN_KEY!)}`).then((r) => r.json());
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
```

- [ ] **Step 2: Run it**

Run (with a build or dev server already up on `BASE_URL`, e.g. `http://localhost:3000`, started with `ADMIN_KEY=test123`):

```bash
cd omni_browse
BASE_URL=http://localhost:3000 ADMIN_KEY=test123 npx playwright test e2e/leads.spec.ts
```

Expected: PASS — `LEAD-01` green.

- [ ] **Step 3: Commit**

```bash
git add e2e/leads.spec.ts
git commit -m "test: cover session lead capture end to end"
```
