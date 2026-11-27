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
  // Which capture point produced this row, i.e. why the session stopped: an explicit click on the Pause
  // button, or the tab closing/navigating away/going to background without one. Set once per capture; a
  // later capture for the same session overwrites it with whatever triggered that one.
  reason: 'pause_button' | 'tab_closed';
  status: 'paused' | 'resumed' | 'converted';
  capturedAt: number;
  resumedAt?: number;
  convertedAt?: number;
}

const MAX_LEADS = 2000; // POST has no auth (only rate limiting), so a flood of fake leads could in principle
// evict real ones at this cap — accepted at demo scale; a production deployment would want POST auth too.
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
    if (stat && stat.size > MAX_FILE_BYTES) {
      // Compact instead of truncating to empty: every current lead is already in the in-memory map, so
      // rewrite the file from that (unlike telemetry-store.ts's anonymous event log, this file is the
      // business's actual follow-up list — losing it all on rotation is a real loss, not an acceptable one).
      const compacted = [...leads.values()].map((row) => JSON.stringify(row)).join('\n');
      fs.writeFileSync(p, compacted ? `${compacted}\n` : '');
    }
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
  reason?: unknown;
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
  const reason = input.reason === 'pause_button' ? 'pause_button' : 'tab_closed';
  const draftId = typeof input.draftId === 'string' && DRAFT_ID.test(input.draftId) ? input.draftId : existing?.draftId;

  // The same draftId can end up on more than one row (e.g. a customer resumes in a new browser, which gets
  // its own sessionId, then that new session is captured before paying). Once any row for this draftId has
  // converted, the whole proposal is done — refuse a later capture under a different sessionId from quietly
  // reopening it as a fresh, un-converted lead.
  if (draftId && [...leads.values()].some((r) => r.draftId === draftId && r.status === 'converted')) return true;

  const record: LeadRecord = {
    sessionId,
    draftId,
    name,
    mobile,
    industry,
    lang,
    step,
    reason,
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
  // A draftId can span more than one row (see recordLead's comment above) — update every non-converted row
  // that carries it, not just the first found, so a resume-then-pay sequence across two sessions converts
  // every row for that proposal instead of leaving a second one stuck open.
  const matches = [...leads.values()].filter((r) => r.draftId === draftId);
  if (matches.length === 0 || matches.some((r) => r.status === 'converted')) return true;
  const now = Date.now();
  for (const existing of matches) {
    const record: LeadRecord = {
      ...existing,
      status: input.status,
      resumedAt: input.status === 'resumed' ? now : existing.resumedAt,
      convertedAt: input.status === 'converted' ? now : existing.convertedAt,
    };
    leads.set(record.sessionId, record);
    appendToDisk(record);
  }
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
