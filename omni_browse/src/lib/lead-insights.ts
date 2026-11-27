// Joins a lead row (leads-store.ts, has a name) with its anonymous telemetry timeline (telemetry-store.ts,
// never has a name) by sessionId — only here, only in memory, for the admin leads view, never persisted
// together. Answers two things the leads table alone can't: what exactly this session did, and how likely
// it is to convert. The score is a transparent heuristic over product-engagement signals, not sentiment
// analysis: the zero-knowledge vault (vault-store.ts) means no conversation text ever reaches the server,
// so there is nothing to run sentiment on without breaking that guarantee.

import type { LeadRecord } from './leads-store.ts';
import { getSessionSignals, type TelemetryEvent } from './telemetry-store.ts';

export type Likelihood = 'low' | 'medium' | 'high';

export interface LeadInsight {
  score: number; // 0-100, see scoreLead for the weights
  likelihood: Likelihood;
  /** Short, human-readable factors behind the score, most significant first — for the admin to scan
   * without doing the arithmetic themselves. */
  reasons: string[];
  /** The session's full event timeline, oldest first; empty if telemetry has nothing for this session. */
  timeline: TelemetryEvent[];
}

const HIGH_THRESHOLD = 65;
const MEDIUM_THRESHOLD = 35;

export function scoreLead(lead: LeadRecord): LeadInsight {
  const signals = getSessionSignals(lead.sessionId);

  // A converted lead already paid — that's a certainty, not an estimate, so it always reads as high
  // rather than being diluted by how early they were when they left.
  if (lead.status === 'converted') {
    return { score: 100, likelihood: 'high', reasons: ['Already converted'], timeline: signals?.timeline ?? [] };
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
  return { score, likelihood, reasons, timeline: signals?.timeline ?? [] };
}
