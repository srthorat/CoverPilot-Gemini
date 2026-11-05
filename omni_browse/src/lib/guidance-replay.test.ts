import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUIDANCE_STEP, STEP_NAMES, guidanceToReplay, languageSwitchLine } from './guidance-replay.ts';

const NOW = 1_000_000;

test('a step-1 guidance item is not replayed on step 2 (the reported bug)', () => {
  assert.equal(guidanceToReplay('field-full-name', 2, NOW - 5_000, NOW), null);
});

test('guidance for the current step is replayed when it was spoken recently', () => {
  assert.equal(guidanceToReplay('field-full-name', 1, NOW - 5_000, NOW), 'field-full-name');
  assert.equal(guidanceToReplay('card-waiver-premium', 2, NOW - 30_000, NOW), 'card-waiver-premium');
});

test('stale guidance is not replayed even on the right step', () => {
  assert.equal(guidanceToReplay('field-full-name', 1, NOW - 120_000, NOW), null);
  assert.equal(guidanceToReplay('field-full-name', 1, 0, NOW), null);
});

test('unknown keys are never replayed', () => {
  assert.equal(guidanceToReplay('', 1, NOW, NOW), null);
  assert.equal(guidanceToReplay('field-nonexistent', 1, NOW, NOW), null);
});

test('every guidance key maps to a step from 1 to 5', () => {
  for (const [key, step] of Object.entries(GUIDANCE_STEP)) assert.ok(step >= 1 && step <= 5, key);
});

test('the switch line names the current step in the new language', () => {
  assert.match(languageSwitchLine('en', 2), /step 2, cover and riders/);
  assert.match(languageSwitchLine('hi', 2), /चरण 2/);
  assert.match(languageSwitchLine('hi', 2), new RegExp(STEP_NAMES.hi[1]));
  assert.match(languageSwitchLine('mr', 4), /पायरी 4/);
  assert.match(languageSwitchLine('mr', 4), new RegExp(STEP_NAMES.mr[3]));
});

test('Hindi and Marathi switch lines are in Devanagari and never repeat the name-field guidance', () => {
  for (const lang of ['hi', 'mr'] as const) {
    for (let step = 1; step <= 5; step++) {
      const line = languageSwitchLine(lang, step);
      const dev = (line.match(/[ऀ-ॿ]/g) || []).length;
      assert.ok(dev > line.length * 0.4, `${lang} step ${step} should be mostly Devanagari`);
      assert.doesNotMatch(line, /आधार|पूरा कानूनी नाम|पूर्ण कायदेशीर नाव/);
    }
  }
});

test('an out-of-range step is clamped', () => {
  assert.match(languageSwitchLine('en', 0), /step 1,/);
  assert.match(languageSwitchLine('en', 9), /step 5,/);
  assert.match(languageSwitchLine('en', Number.NaN), /step 1,/);
});
