import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSummary, recordEvent, resetTelemetryForTests } from './telemetry-store.ts';

beforeEach(() => {
  resetTelemetryForTests();
  process.env.TELEMETRY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-telemetry-'));
});

test('rejects a malformed event and keeps the buffer clean', () => {
  assert.equal(recordEvent({ event: 'Bad Name', sessionId: 'abc' }), false);
  assert.equal(recordEvent({ event: 'ok_event', sessionId: '' }), false);
  assert.equal(recordEvent({ event: 'ok_event', sessionId: 'abc' }), true);
  assert.equal(getSummary().totalEvents, 1);
});

test('drops out-of-range steps and oversized meta instead of failing the whole event', () => {
  recordEvent({ event: 'step_reached', sessionId: 's1', step: 99 });
  recordEvent({ event: 'ocr_scan', sessionId: 's1', meta: { ok: true, extra: 'x'.repeat(500) } });
  const summary = getSummary();
  assert.equal(summary.recent[1].step, undefined); // step 99 was out of range, so it was dropped
  assert.equal((summary.recent[0].meta?.extra as string).length, 200); // meta strings are capped at 200 chars
});

test('the funnel counts sessions reaching at least each step, not a step histogram', () => {
  recordEvent({ event: 'step_reached', sessionId: 's1', step: 1 });
  recordEvent({ event: 'step_reached', sessionId: 's1', step: 3 });
  recordEvent({ event: 'step_reached', sessionId: 's2', step: 1 });
  const { funnel } = getSummary();
  assert.equal(funnel[1], 2); // both sessions reached at least step 1
  assert.equal(funnel[2], 1); // only s1 went past it
  assert.equal(funnel[3], 1);
  assert.equal(funnel[4], 0);
});

test('ocr, guardian, payment and esign counters tally the named events', () => {
  recordEvent({ event: 'ocr_scan', sessionId: 's1', meta: { ok: true } });
  recordEvent({ event: 'ocr_scan', sessionId: 's1', meta: { ok: false } });
  recordEvent({ event: 'guardian_opened', sessionId: 's1' });
  recordEvent({ event: 'payment_submitted', sessionId: 's1' });
  recordEvent({ event: 'payment_succeeded', sessionId: 's1' });
  recordEvent({ event: 'esign_otp_sent', sessionId: 's1' });
  recordEvent({ event: 'esign_signed', sessionId: 's1' });
  const s = getSummary();
  assert.deepEqual(s.ocr, { attempts: 2, ok: 1, failed: 1 });
  assert.equal(s.guardianOpens, 1);
  assert.deepEqual(s.payment, { submitted: 1, succeeded: 1 });
  assert.deepEqual(s.esign, { otpSent: 1, signed: 1 });
});
