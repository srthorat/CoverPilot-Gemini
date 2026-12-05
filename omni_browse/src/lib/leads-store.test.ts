import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getExportLog, getLeads, markLeadStatus, recordExport, recordLead, resetLeadsForTests, updateLeadWorkflow } from './leads-store.ts';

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

test('reason defaults to tab_closed when absent or not the recognized pause_button value, and is captured when valid', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  assert.equal(getLeads()[0].reason, 'tab_closed');
  recordLead({ sessionId: 's2', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en', reason: 'something-else' });
  assert.equal(getLeads().find((l) => l.sessionId === 's2')!.reason, 'tab_closed');
  recordLead({ sessionId: 's3', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en', reason: 'pause_button' });
  assert.equal(getLeads().find((l) => l.sessionId === 's3')!.reason, 'pause_button');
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

test('a new lead defaults to pending call status, unassigned, no notes', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  const l = getLeads()[0];
  assert.equal(l.callStatus, 'pending');
  assert.equal(l.assignedTo, '');
  assert.equal(l.notes, '');
});

test('updateLeadWorkflow sets call status, assignee and notes, leaving fields not sent untouched', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  assert.equal(updateLeadWorkflow({ sessionId: 's1', callStatus: 'contacted', assignedTo: 'Riya' }), true);
  let l = getLeads()[0];
  assert.equal(l.callStatus, 'contacted');
  assert.equal(l.assignedTo, 'Riya');
  assert.equal(l.notes, '');

  assert.equal(updateLeadWorkflow({ sessionId: 's1', notes: 'Will call back tomorrow' }), true);
  l = getLeads()[0];
  assert.equal(l.callStatus, 'contacted'); // untouched by the second call
  assert.equal(l.assignedTo, 'Riya'); // untouched
  assert.equal(l.notes, 'Will call back tomorrow');
});

test('updateLeadWorkflow rejects an unrecognized call status and ignores non-string assignee/notes', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  updateLeadWorkflow({ sessionId: 's1', callStatus: 'not-a-real-status', assignedTo: 42 });
  const l = getLeads()[0];
  assert.equal(l.callStatus, 'pending');
  assert.equal(l.assignedTo, '');
});

test('updateLeadWorkflow is a no-op for a sessionId with no matching lead', () => {
  assert.equal(updateLeadWorkflow({ sessionId: 'does-not-exist', callStatus: 'contacted' }), false);
});

test('updateLeadWorkflow propagates to every row sharing the same draftId', () => {
  recordLead({ sessionId: 's1', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 1, industry: 'insurance', lang: 'en' });
  recordLead({ sessionId: 's2', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 3, industry: 'insurance', lang: 'en' });
  updateLeadWorkflow({ sessionId: 's1', callStatus: 'callback', assignedTo: 'Amit' });
  const rows = getLeads().filter((r) => r.draftId === 'NXP-7KQ2M9XD');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.callStatus === 'callback' && r.assignedTo === 'Amit'));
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

test('a draftId that ends up on two session rows (resumed in a different browser) all convert together', () => {
  recordLead({ sessionId: 's1', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 1, industry: 'insurance', lang: 'en' });
  markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'resumed' }); // row s1 -> resumed
  recordLead({ sessionId: 's2', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 3, industry: 'insurance', lang: 'en' }); // a hide-before-paying in the new session creates row s2
  markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'converted' });
  const rows = getLeads().filter((r) => r.draftId === 'NXP-7KQ2M9XD');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === 'converted'));
});

test('once any row for a draftId is converted, a later recordLead for that draftId under a new sessionId is refused', () => {
  recordLead({ sessionId: 's1', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 1, industry: 'insurance', lang: 'en' });
  markLeadStatus({ draftId: 'NXP-7KQ2M9XD', status: 'converted' });
  recordLead({ sessionId: 's2', draftId: 'NXP-7KQ2M9XD', name: 'Priya Sharma', mobile: '9876543210', step: 3, industry: 'insurance', lang: 'en' });
  const rows = getLeads().filter((r) => r.draftId === 'NXP-7KQ2M9XD');
  assert.equal(rows.length, 1); // the second recordLead call never created a row for s2
  assert.equal(rows[0].status, 'converted');
});

test('recordExport appends to the audit log, most recent first', () => {
  recordExport(3, '203.0.113.1');
  recordExport(7, '203.0.113.2');
  const log = getExportLog();
  assert.equal(log.length, 2);
  assert.deepEqual([log[0].count, log[1].count], [7, 3]); // most recent first
  assert.equal(log[0].client, '203.0.113.2');
});

test('getExportLog respects its limit', () => {
  for (let i = 0; i < 5; i++) recordExport(i, 'client');
  assert.equal(getExportLog(2).length, 2);
});

test('a new lead starts with zero call attempts and no scheduled callback', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  const l = getLeads()[0];
  assert.equal(l.callAttempts, 0);
  assert.equal(l.lastCallAt, undefined);
  assert.equal(l.callbackAt, undefined);
});

test('updateLeadWorkflow counts an attempt (and bumps lastCallAt) only when callStatus actually changes away from pending', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  updateLeadWorkflow({ sessionId: 's1', callStatus: 'unreachable' });
  let l = getLeads()[0];
  assert.equal(l.callAttempts, 1);
  assert.ok(l.lastCallAt);

  // Setting it to the SAME value again is not a new attempt.
  updateLeadWorkflow({ sessionId: 's1', callStatus: 'unreachable' });
  assert.equal(getLeads()[0].callAttempts, 1);

  updateLeadWorkflow({ sessionId: 's1', callStatus: 'callback' });
  assert.equal(getLeads()[0].callAttempts, 2);

  // An update that only touches notes, with no callStatus change, never counts as an attempt.
  updateLeadWorkflow({ sessionId: 's1', notes: 'left a voicemail' });
  assert.equal(getLeads()[0].callAttempts, 2);
});

test('updateLeadWorkflow schedules and clears a callback', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  const at = Date.now() + 86_400_000;
  updateLeadWorkflow({ sessionId: 's1', callbackAt: at });
  assert.equal(getLeads()[0].callbackAt, at);

  updateLeadWorkflow({ sessionId: 's1', callbackAt: null });
  assert.equal(getLeads()[0].callbackAt, undefined);
});

test('updateLeadWorkflow accepts the two new outcome values', () => {
  recordLead({ sessionId: 's1', name: 'Priya Sharma', mobile: '', step: 1, industry: 'insurance', lang: 'en' });
  assert.equal(updateLeadWorkflow({ sessionId: 's1', callStatus: 'not_interested' }), true);
  assert.equal(getLeads()[0].callStatus, 'not_interested');
});
