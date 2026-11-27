import assert from 'node:assert/strict';
import test from 'node:test';
import { stripSpeakerPrefix } from './transcript-client.ts';

test('strips the production "You: " prefix, leading space and quotes included', () => {
  assert.equal(stripSpeakerPrefix(' You: "What is covered?"'), 'What is covered?');
});

test('strips an agent speaker label with no quoting', () => {
  assert.equal(stripSpeakerPrefix('OmniCB: The accidental death benefit covers...'), 'The accidental death benefit covers...');
  assert.equal(stripSpeakerPrefix('Integrity Guardian: Section 45 covers...'), 'Section 45 covers...');
});

test('strips a dev-mode bracketed speaker label', () => {
  assert.equal(stripSpeakerPrefix('[You]: "hello"'), 'hello');
  assert.equal(stripSpeakerPrefix('[You • STT]: "hello"'), 'hello');
});

test('leaves ordinary text with no speaker prefix untouched', () => {
  assert.equal(stripSpeakerPrefix('The policy covers accidental death.'), 'The policy covers accidental death.');
});
