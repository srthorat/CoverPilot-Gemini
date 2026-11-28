// Joins a lead row (leads-store.ts, has a name) with its anonymous telemetry timeline (telemetry-store.ts,
// never has a name) by sessionId — only here, only in memory, for the admin leads view, never persisted
// together. Answers what the leads table alone can't: what exactly this session did, how likely it is to
// convert, and what kind of outbound call this is (categorizeLead). The score and category are a
// transparent heuristic over product-engagement signals (step reached, Guardian opened, a document
// scanned) plus simple keyword matching against the session's own masked transcript (transcript-store.ts)
// — not an LLM judgment: see api/leads/calling-brief/route.ts for the one place that does spend a model
// call, and only on request, same as api/transcript/sentiment/route.ts.

import type { LeadRecord } from './leads-store.ts';
import { getSessionSignals, type TelemetryEvent } from './telemetry-store.ts';
import { getTranscript } from './transcript-store.ts';

export type Likelihood = 'low' | 'medium' | 'high';

export type LeadCategory = 'high_intent' | 'interested' | 'needs_assistance' | 'abandoned';

export interface LeadInsight {
  score: number; // 0-100, see scoreLead for the weights
  likelihood: Likelihood;
  /** Short, human-readable factors behind the score, most significant first — for the admin to scan
   * without doing the arithmetic themselves. */
  reasons: string[];
  /** The session's full event timeline, oldest first; empty if telemetry has nothing for this session. */
  timeline: TelemetryEvent[];
  /** What kind of outbound call this is, for sorting/triage — see categorizeLead. */
  category: LeadCategory;
}

// Matched against the customer's own masked transcript lines (case-insensitive) to catch a lead who asked
// about the product itself, even if they never got far enough in the form for the structural signals below
// to say so on their own.
const PRODUCT_INTEREST_WORDS =
  /\b(premium|coverage|cover|rider|claim|policy|sum assured|loan|interest rate|emi|nominee|benefit|payout|maturity|tenure)\b/i;

function askedAboutTheProduct(sessionId: string): boolean {
  return getTranscript(sessionId).some((l) => l.sender === 'user' && PRODUCT_INTEREST_WORDS.test(l.text));
}

/** A triage label for the outbound team, not a replacement for the likelihood score above: two leads with
 * the same category can still have very different scores. Checked in order, most specific signal first. */
export function categorizeLead(lead: LeadRecord): LeadCategory {
  if (lead.status === 'converted' || lead.status === 'resumed' || lead.step >= 4) return 'high_intent';
  const signals = getSessionSignals(lead.sessionId);
  // Every scan that was tried failed: the most concrete "they got stuck on a document" signal available.
  if (signals && signals.ocr.attempts > 0 && signals.ocr.ok === 0) return 'needs_assistance';
  if ((signals && signals.guardianOpens > 0) || lead.step >= 2 || askedAboutTheProduct(lead.sessionId)) return 'interested';
  return 'abandoned';
}

const HIGH_THRESHOLD = 65;
const MEDIUM_THRESHOLD = 35;

export function scoreLead(lead: LeadRecord): LeadInsight {
  const signals = getSessionSignals(lead.sessionId);

  // A converted lead already paid — that's a certainty, not an estimate, so it always reads as high
  // rather than being diluted by how early they were when they left.
  if (lead.status === 'converted') {
    return { score: 100, likelihood: 'high', reasons: ['Already converted'], timeline: signals?.timeline ?? [], category: 'high_intent' };
  }

  const reasons: string[] = [];
  let score = Math.round((lead.step / 5) * 30);
  reasons.push(`Reached step ${lead.step} of 5`);

  if (lead.status === 'resumed') {
    score += 15;
    reasons.push('Came back and resumed after pausing');
  }
  if (lead.reason === 'pause_button') {
    score += 10;
    reasons.push('Paused deliberately, not an abandoned tab');
  }
  if (signals) {
    if (signals.guardianOpens > 0) {
      score += 15;
      reasons.push('Reviewed the Integrity Guardian check');
    }
    if (signals.ocr.ok > 0) {
      score += 15;
      reasons.push('Scanned a document successfully');
    }
    if (signals.voiceSessions > 1) {
      score += 10;
      reasons.push(`Returned for ${signals.voiceSessions} separate voice sessions`);
    }
    if (signals.durationMs > 60_000) {
      score += 5;
      reasons.push('Spent over a minute actively engaged');
    }
  }
  score = Math.max(0, Math.min(100, score));
  const likelihood: Likelihood = score >= HIGH_THRESHOLD ? 'high' : score >= MEDIUM_THRESHOLD ? 'medium' : 'low';
  return { score, likelihood, reasons, timeline: signals?.timeline ?? [], category: categorizeLead(lead) };
}
