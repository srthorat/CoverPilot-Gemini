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
