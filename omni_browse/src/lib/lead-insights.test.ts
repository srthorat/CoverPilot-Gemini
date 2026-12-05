import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { markLeadStatus, recordLead, resetLeadsForTests, getLeads } from './leads-store.ts';
import { recordEvent, resetTelemetryForTests } from './telemetry-store.ts';
import { recordTurn, resetTranscriptForTests } from './transcript-store.ts';
import { scoreLead, categorizeLead } from './lead-insights.ts';

beforeEach(() => {
  resetLeadsForTests();
  process.env.LEADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-leads-'));
  resetTelemetryForTests();
  process.env.TELEMETRY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-telemetry-'));
  resetTranscriptForTests();
  process.env.TRANSCRIPT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-transcript-'));
});

test('a session with no telemetry still scores from the lead row alone', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  const insight = scoreLead(getLeads()[0]);
  assert.equal(insight.timeline.length, 0);
  assert.ok(insight.score > 0);
  assert.equal(insight.likelihood, 'low');
});

test('reaching a later step, resuming, and engaging with Guardian and OCR raises the score to high', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 4, industry: 'insurance', lang: 'en', reason: 'pause_button' });
  recordEvent({ event: 'guardian_opened', sessionId: 's1', step: 4 });
  recordEvent({ event: 'ocr_scan', sessionId: 's1', step: 3, meta: { ok: true } });
  recordEvent({ event: 'voice_session_started', sessionId: 's1', step: 1 });
  recordEvent({ event: 'voice_session_started', sessionId: 's1', step: 3 });
  const insight = scoreLead(getLeads()[0]);
  assert.equal(insight.likelihood, 'high');
  assert.ok(insight.reasons.some((r) => r.includes('Guardian')));
  assert.ok(insight.reasons.some((r) => r.includes('Scanned a document')));
  assert.equal(insight.timeline.length, 4);
});

test('a converted lead always scores high regardless of step', () => {
  recordLead({ sessionId: 's1', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 2, industry: 'insurance', lang: 'en' });
  markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'converted' });
  const insight = scoreLead(getLeads()[0]);
  assert.equal(insight.likelihood, 'high');
  assert.equal(insight.category, 'high_intent');
});

test('categorizeLead: converted, resumed or step 4+ is always high_intent', () => {
  recordLead({ sessionId: 's1', name: 'A', mobile: '', step: 4, industry: 'insurance', lang: 'en' });
  assert.equal(categorizeLead(getLeads()[0]), 'high_intent');

  recordLead({ sessionId: 's2', draftId: 'NXP-7KQ2M9XD', name: 'B', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'resumed' });
  assert.equal(categorizeLead(getLeads().find((l) => l.sessionId === 's2')!), 'high_intent');
});

test('categorizeLead: every scan failed is needs_assistance, even at step 1', () => {
  recordLead({ sessionId: 's1', name: 'A', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  recordEvent({ event: 'ocr_scan', sessionId: 's1', step: 1, meta: { ok: false } });
  recordEvent({ event: 'ocr_scan', sessionId: 's1', step: 1, meta: { ok: false } });
  assert.equal(categorizeLead(getLeads()[0]), 'needs_assistance');
});

test('categorizeLead: a step-1 lead who asked about the product is interested, not abandoned', () => {
  recordLead({ sessionId: 's1', name: 'A', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  recordTurn({ sessionId: 's1', sender: 'user', text: 'What is the premium for two crore cover?' });
  assert.equal(categorizeLead(getLeads()[0]), 'interested');
});

test('categorizeLead: step 2+ with no other signal is interested; step 1 with nothing is abandoned', () => {
  recordLead({ sessionId: 's1', name: 'A', mobile: '', step: 2, industry: 'insurance', lang: 'en' });
  assert.equal(categorizeLead(getLeads()[0]), 'interested');

  recordLead({ sessionId: 's2', name: 'B', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  assert.equal(categorizeLead(getLeads().find((l) => l.sessionId === 's2')!), 'abandoned');
});
