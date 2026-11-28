// Server side of lead capture: one row per browser session, so later events (resume, payment) can find and
// update the same row instead of appending a fresh anonymous line. Unlike telemetry-store.ts (deliberately
// no personal data, ever), this store exists specifically to hold a name and mobile number for sessions
// that haven't completed payment, so the business has a way to follow up — it never holds Aadhaar or PAN.
// Rows live in a capped in-memory map and are best-effort appended to disk (same data-directory convention
// as telemetry-store.ts/vault-store.ts) so a redeploy mid-demo does not lose them.

import fs from 'node:fs';
import path from 'node:path';

// 'converted' is deliberately not a CallStatus value: a lead that actually paid shows as "Converted" by
// reading `status` instead (the one source of truth for a real conversion), so the two can't disagree.
export type CallStatus = 'pending' | 'contacted' | 'callback' | 'not_interested' | 'unreachable';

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
  // Outbound-calling workflow, set by the admin leads page (updateLeadWorkflow), never by the customer-facing app.
  callStatus: CallStatus;
  assignedTo: string;
  notes: string;
  /** How many times an outcome has been recorded for this lead (any callStatus change away from 'pending') --
   * a call that reached voicemail and one that got a "call me later" both count, same as a real CRM would. */
  callAttempts: number;
  /** When callAttempts last increased. */
  lastCallAt?: number;
  /** A scheduled callback time the rep set, or undefined if none is scheduled. */
  callbackAt?: number;
}

const MAX_LEADS = 2000; // POST has no auth (only rate limiting), so a flood of fake leads could in principle
// evict real ones at this cap — accepted at demo scale; a production deployment would want POST auth too.
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DRAFT_ID = /^NXP-[A-HJKMNP-Z2-9]{8}$/;
const MOBILE = /^[6-9]\d{9}$/;
const CALL_STATUSES: CallStatus[] = ['pending', 'contacted', 'callback', 'not_interested', 'unreachable'];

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
        if (r && typeof r.sessionId === 'string') {
          // Rows written before the outbound-calling workflow fields existed are missing them — default
          // rather than leave undefined, so old leads don't crash the admin page's workflow controls.
          leads.set(r.sessionId, {
            ...r,
            callStatus: CALL_STATUSES.includes(r.callStatus) ? r.callStatus : 'pending',
            assignedTo: typeof r.assignedTo === 'string' ? r.assignedTo : '',
            notes: typeof r.notes === 'string' ? r.notes : '',
            callAttempts: typeof r.callAttempts === 'number' && Number.isFinite(r.callAttempts) ? r.callAttempts : 0,
          });
        }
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
    callStatus: existing?.callStatus ?? 'pending',
    assignedTo: existing?.assignedTo ?? '',
    notes: existing?.notes ?? '',
    callAttempts: existing?.callAttempts ?? 0,
    lastCallAt: existing?.lastCallAt,
    callbackAt: existing?.callbackAt,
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

/** Admin-only outbound-calling workflow update, found by sessionId (the id an admin page row carries) — not
 * called by the customer-facing app, so the API route gates it behind ADMIN_KEY unlike recordLead/
 * markLeadStatus. Propagates to every row sharing the target's draftId, same reasoning as markLeadStatus:
 * a resume-in-another-browser split shouldn't leave a second row's call status stuck out of sync. A no-op
 * (false) if sessionId doesn't match any row; fields left out of input are left unchanged. Setting
 * callbackAt to null clears a scheduled callback; leaving it out of input leaves it untouched. Any actual
 * change to callStatus away from 'pending' counts as one more call attempt and bumps lastCallAt. */
export function updateLeadWorkflow(input: {
  sessionId?: unknown;
  callStatus?: unknown;
  assignedTo?: unknown;
  notes?: unknown;
  callbackAt?: unknown;
}): boolean {
  loadFromDisk();
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
  if (!SESSION_ID.test(sessionId)) return false;
  const target = leads.get(sessionId);
  if (!target) return false;

  const callStatus = CALL_STATUSES.includes(input.callStatus as CallStatus) ? (input.callStatus as CallStatus) : undefined;
  const assignedTo = typeof input.assignedTo === 'string' ? input.assignedTo.trim().slice(0, 60) : undefined;
  const notes = typeof input.notes === 'string' ? input.notes.slice(0, 500) : undefined;
  const callbackAtGiven = 'callbackAt' in input;
  const callbackAt = input.callbackAt === null ? undefined : typeof input.callbackAt === 'number' && Number.isFinite(input.callbackAt) ? input.callbackAt : undefined;

  const now = Date.now();
  const rows = target.draftId ? [...leads.values()].filter((r) => r.draftId === target.draftId) : [target];
  for (const existing of rows) {
    const callStatusChanged = callStatus !== undefined && callStatus !== existing.callStatus;
    const countsAsAttempt = callStatusChanged && callStatus !== 'pending';
    const record: LeadRecord = {
      ...existing,
      callStatus: callStatus ?? existing.callStatus,
      assignedTo: assignedTo ?? existing.assignedTo,
      notes: notes ?? existing.notes,
      callAttempts: countsAsAttempt ? existing.callAttempts + 1 : existing.callAttempts,
      lastCallAt: countsAsAttempt ? now : existing.lastCallAt,
      callbackAt: callbackAtGiven ? callbackAt : existing.callbackAt,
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

export interface ExportLogEntry {
  ts: number;
  count: number;
  /** Who exported, as far as this demo can tell: there is one shared ADMIN_KEY, not per-admin accounts, so
   * this is the requester's IP/stamped client id (rate-limit.ts's clientKey), not a name. */
  client: string;
}

const MAX_EXPORT_LOG = 200;
let exportLog: ExportLogEntry[] = [];
let exportLogLoaded = false;

function exportLogPath(): string {
  return path.join(dataDir(), 'export-log.jsonl');
}

function loadExportLogFromDisk(): void {
  if (exportLogLoaded) return;
  exportLogLoaded = true;
  try {
    const text = fs.readFileSync(exportLogPath(), 'utf8');
    for (const line of text.split('\n').filter(Boolean).slice(-MAX_EXPORT_LOG)) {
      try {
        exportLog.push(JSON.parse(line));
      } catch {
        // skip a corrupt line
      }
    }
  } catch {
    // no file yet
  }
}

/** Records one CSV export for the audit trail the outbound workflow's own safeguards call for ("restrict
 * exports to authorized staff and maintain an export audit log"). Called from the API route, which already
 * checked ADMIN_KEY before this -- this function itself trusts its caller. */
export function recordExport(count: number, client: string): void {
  loadExportLogFromDisk();
  const entry: ExportLogEntry = { ts: Date.now(), count: Math.max(0, Math.trunc(count)), client: client.slice(0, 80) };
  exportLog.push(entry);
  if (exportLog.length > MAX_EXPORT_LOG) exportLog = exportLog.slice(-MAX_EXPORT_LOG);
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(exportLogPath(), `${JSON.stringify(entry)}\n`);
  } catch (err) {
    console.error('[leads] export-log disk write failed:', (err as Error)?.message || err);
  }
}

/** Most recent exports first. */
export function getExportLog(limit = 20): ExportLogEntry[] {
  loadExportLogFromDisk();
  return [...exportLog].reverse().slice(0, limit);
}

/** Test-only: clears the in-memory map so each test starts clean (disk is untouched). */
export function resetLeadsForTests(): void {
  leads = new Map();
  loaded = true;
  exportLog = [];
  exportLogLoaded = true;
}
