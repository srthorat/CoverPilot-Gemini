// Server side of funnel telemetry: no personal data, just which step each browser session reached and a
// few named events (OCR scans, language switches, payment, e-sign, Guardian opens), kept so the admin view
// can show where customers actually drop off in this demo. Events live in a capped in-memory ring buffer
// and are best-effort appended to disk (same data-directory convention as vault-store.ts) so a redeploy
// mid-demo does not lose the history; a flood or a crash can never grow this past MAX_EVENTS in memory or
// MAX_FILE_BYTES on disk.

import fs from 'node:fs';
import path from 'node:path';

export interface TelemetryEvent {
  ts: number;
  sessionId: string;
  event: string;
  step?: number;
  lang?: string;
  meta?: Record<string, string | number | boolean>;
}

const MAX_EVENTS = 5000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const EVENT_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

let events: TelemetryEvent[] = [];
let loaded = false;

function dataDir(): string {
  if (process.env.TELEMETRY_DIR) return process.env.TELEMETRY_DIR;
  return fs.existsSync('/app/voice-agent-py/data') ? '/app/voice-agent-py/data/telemetry' : path.resolve('./data/telemetry');
}

function filePath(): string {
  return path.join(dataDir(), 'events.jsonl');
}

function loadFromDisk(): void {
  if (loaded) return;
  loaded = true;
  try {
    const text = fs.readFileSync(filePath(), 'utf8');
    for (const line of text.split('\n').filter(Boolean).slice(-MAX_EVENTS)) {
      try {
        events.push(JSON.parse(line));
      } catch {
        // skip a corrupt line
      }
    }
  } catch {
    // no file yet
  }
}

function appendToDisk(e: TelemetryEvent): void {
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    const p = filePath();
    const stat = fs.existsSync(p) ? fs.statSync(p) : null;
    if (stat && stat.size > MAX_FILE_BYTES) fs.writeFileSync(p, ''); // simplest rotation: a demo needs recent history, not forever
    fs.appendFileSync(p, `${JSON.stringify(e)}\n`);
  } catch (err) {
    console.error('[telemetry] disk write failed:', (err as Error)?.message || err);
  }
}

/** Validates and records one event. Returns false (and records nothing) if the shape is wrong. */
export function recordEvent(input: { event?: unknown; sessionId?: unknown; step?: unknown; lang?: unknown; meta?: unknown }): boolean {
  loadFromDisk();
  const event = typeof input.event === 'string' ? input.event : '';
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
  if (!EVENT_NAME.test(event) || !SESSION_ID.test(sessionId)) return false;
  const e: TelemetryEvent = { ts: Date.now(), sessionId, event };
  if (typeof input.step === 'number' && Number.isInteger(input.step) && input.step >= 1 && input.step <= 5) e.step = input.step;
  if (typeof input.lang === 'string' && input.lang.length <= 8) e.lang = input.lang;
  if (input.meta && typeof input.meta === 'object') {
    const clean: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(input.meta as Record<string, unknown>).slice(0, 10)) {
      if (typeof v === 'string') clean[k.slice(0, 40)] = v.slice(0, 200);
      else if (typeof v === 'number' || typeof v === 'boolean') clean[k.slice(0, 40)] = v;
    }
    if (Object.keys(clean).length) e.meta = clean;
  }
  events.push(e);
  if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
  appendToDisk(e);
  return true;
}

export interface TelemetrySummary {
  totalEvents: number;
  sessions: number;
  activeSessionsLast5Min: number;
  /** Sessions that reached AT LEAST step N, for N 1..5 — the funnel; the gap between steps is the drop-off. */
  funnel: Record<number, number>;
  eventCounts: Record<string, number>;
  ocr: { attempts: number; ok: number; failed: number };
  guardianOpens: number;
  voiceTriggeredScans: number;
  languageSwitches: Record<string, number>;
  payment: { submitted: number; succeeded: number };
  esign: { otpSent: number; signed: number };
  recent: TelemetryEvent[];
}

export function getSummary(recentLimit = 200): TelemetrySummary {
  loadFromDisk();
  const now = Date.now();
  const bySession = new Map<string, TelemetryEvent[]>();
  for (const e of events) {
    const arr = bySession.get(e.sessionId);
    if (arr) arr.push(e);
    else bySession.set(e.sessionId, [e]);
  }

  let activeSessionsLast5Min = 0;
  const furthestStep: number[] = [];
  for (const evs of bySession.values()) {
    const lastTs = Math.max(...evs.map((e) => e.ts));
    if (now - lastTs < 5 * 60 * 1000) activeSessionsLast5Min++;
    const furthest = evs.reduce((m, e) => (e.step && e.step > m ? e.step : m), 0);
    if (furthest > 0) furthestStep.push(furthest);
  }
  const funnel: Record<number, number> = {};
  for (let n = 1; n <= 5; n++) funnel[n] = furthestStep.filter((f) => f >= n).length;

  const eventCounts: Record<string, number> = {};
  const languageSwitches: Record<string, number> = {};
  let ocrAttempts = 0;
  let ocrOk = 0;
  let guardianOpens = 0;
  let voiceTriggeredScans = 0;
  let paymentSubmitted = 0;
  let paymentSucceeded = 0;
  let otpSent = 0;
  let signed = 0;
  for (const e of events) {
    eventCounts[e.event] = (eventCounts[e.event] || 0) + 1;
    if (e.event === 'ocr_scan') {
      ocrAttempts++;
      if (e.meta?.ok) ocrOk++;
    }
    if (e.event === 'scan_sample_document_voice') voiceTriggeredScans++;
    if (e.event === 'guardian_opened') guardianOpens++;
    if (e.event === 'language_switched' && e.lang) languageSwitches[e.lang] = (languageSwitches[e.lang] || 0) + 1;
    if (e.event === 'payment_submitted') paymentSubmitted++;
    if (e.event === 'payment_succeeded') paymentSucceeded++;
    if (e.event === 'esign_otp_sent') otpSent++;
    if (e.event === 'esign_signed') signed++;
  }

  return {
    totalEvents: events.length,
    sessions: bySession.size,
    activeSessionsLast5Min,
    funnel,
    eventCounts,
    ocr: { attempts: ocrAttempts, ok: ocrOk, failed: ocrAttempts - ocrOk },
    guardianOpens,
    voiceTriggeredScans,
    languageSwitches,
    payment: { submitted: paymentSubmitted, succeeded: paymentSucceeded },
    esign: { otpSent, signed },
    recent: events.slice(-recentLimit).reverse(),
  };
}

export interface SessionSignals {
  sessionId: string;
  firstTs: number;
  lastTs: number;
  durationMs: number;
  furthestStep: number;
  guardianOpens: number;
  voiceSessions: number;
  languageSwitches: number;
  ocr: { attempts: number; ok: number };
  esign: { otpSent: boolean; signed: boolean };
  payment: { submitted: boolean; succeeded: boolean };
  /** Every event this session fired, oldest first — the raw "what exactly happened" record for one row
   * on the admin leads page. */
  timeline: TelemetryEvent[];
}

/** All anonymous engagement signals for one session, joined by sessionId — the same id a lead row
 * carries, so the admin leads page can show what a lead actually did without this store ever holding
 * their name. Returns null if telemetry has no events for that session (e.g. it predates telemetry, or
 * the session never fired one). */
export function getSessionSignals(sessionId: string): SessionSignals | null {
  loadFromDisk();
  const evs = events.filter((e) => e.sessionId === sessionId).sort((a, b) => a.ts - b.ts);
  if (evs.length === 0) return null;
  let furthestStep = 0;
  let guardianOpens = 0;
  let voiceSessions = 0;
  let languageSwitches = 0;
  let ocrAttempts = 0;
  let ocrOk = 0;
  let otpSent = false;
  let signed = false;
  let paymentSubmitted = false;
  let paymentSucceeded = false;
  for (const e of evs) {
    if (e.step && e.step > furthestStep) furthestStep = e.step;
    if (e.event === 'guardian_opened') guardianOpens++;
    if (e.event === 'voice_session_started') voiceSessions++;
    if (e.event === 'language_switched') languageSwitches++;
    if (e.event === 'ocr_scan') {
      ocrAttempts++;
      if (e.meta?.ok) ocrOk++;
    }
    if (e.event === 'esign_otp_sent') otpSent = true;
    if (e.event === 'esign_signed') signed = true;
    if (e.event === 'payment_submitted') paymentSubmitted = true;
    if (e.event === 'payment_succeeded') paymentSucceeded = true;
  }
  return {
    sessionId,
    firstTs: evs[0].ts,
    lastTs: evs[evs.length - 1].ts,
    durationMs: evs[evs.length - 1].ts - evs[0].ts,
    furthestStep,
    guardianOpens,
    voiceSessions,
    languageSwitches,
    ocr: { attempts: ocrAttempts, ok: ocrOk },
    esign: { otpSent, signed },
    payment: { submitted: paymentSubmitted, succeeded: paymentSucceeded },
    timeline: evs,
  };
}

/** Test-only: clears the in-memory buffer so each test starts clean (disk is untouched). */
export function resetTelemetryForTests(): void {
  events = [];
  loaded = true;
}
