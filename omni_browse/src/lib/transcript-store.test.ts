import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getTranscript, recordTurn, resetTranscriptForTests } from './transcript-store.ts';

beforeEach(() => {
  resetTranscriptForTests();
  process.env.TRANSCRIPT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-transcript-'));
});

test('refuses a malformed sender or an empty session id', () => {
  assert.equal(recordTurn({ sessionId: 's1', sender: 'narrator', text: 'hello' }), false);
  assert.equal(recordTurn({ sessionId: '', sender: 'user', text: 'hello' }), false);
  assert.equal(getTranscript('s1').length, 0);
});

test('refuses a turn with no text once trimmed', () => {
  assert.equal(recordTurn({ sessionId: 's1', sender: 'user', text: '   ' }), false);
});

test('records a valid turn and getTranscript returns it oldest first', () => {
  recordTurn({ sessionId: 's1', sender: 'user', text: 'What is covered?' });
  recordTurn({ sessionId: 's1', sender: 'agent', role: 'cobrowse', text: 'Accidental death is covered.' });
  const lines = getTranscript('s1');
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'What is covered?');
  assert.equal(lines[1].role, 'cobrowse');
});

test('getTranscript only returns the named session, not every session', () => {
  recordTurn({ sessionId: 's1', sender: 'user', text: 'hello from s1' });
  recordTurn({ sessionId: 's2', sender: 'user', text: 'hello from s2' });
  assert.equal(getTranscript('s1').length, 1);
  assert.equal(getTranscript('s1')[0].text, 'hello from s1');
});

test('masks identity numbers in the stored text even though the client is expected to have masked already', () => {
  recordTurn({ sessionId: 's1', sender: 'user', text: 'My mobile is 9876543210 and PAN is ABCDE1234F.' });
  const line = getTranscript('s1')[0];
  assert.ok(line.text.includes('[mobile masked]'));
  assert.ok(line.text.includes('[PAN masked]'));
  assert.ok(!line.text.includes('9876543210'));
});

test('text is capped at 500 characters', () => {
  recordTurn({ sessionId: 's1', sender: 'agent', text: 'x'.repeat(600) });
  assert.equal(getTranscript('s1')[0].text.length, 500);
});
