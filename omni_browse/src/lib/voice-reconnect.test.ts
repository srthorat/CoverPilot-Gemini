import assert from 'node:assert/strict';
import test from 'node:test';
import { VOICE_BUSY_MESSAGE } from './voice-busy.ts';
import {
  classifyStartFailure,
  decideReconnect,
  isRateLimitedError,
  nextReconnectDelay,
  RECONNECT_BACKOFF_MS,
  VOICE_GAVE_UP_MESSAGE,
  VOICE_SLOWDOWN_MESSAGE,
} from './voice-reconnect.ts';

test('the backoff schedule is 1s, 2s, 4s and then stops', () => {
  assert.deepEqual([...RECONNECT_BACKOFF_MS], [1000, 2000, 4000]);
  assert.equal(nextReconnectDelay(0), 1000);
  assert.equal(nextReconnectDelay(1), 2000);
  assert.equal(nextReconnectDelay(2), 4000);
  assert.equal(nextReconnectDelay(3), null);
  assert.equal(nextReconnectDelay(-1), null);
  assert.equal(nextReconnectDelay(1.5), null);
});

test('a session that ended is retried on the schedule, then gives up with a readable message', () => {
  assert.deepEqual(decideReconnect(0, null), { action: 'retry', delayMs: 1000, attempt: 0 });
  assert.deepEqual(decideReconnect(2, 'Could not start the voice agent: connection timed out.'), { action: 'retry', delayMs: 4000, attempt: 2 });
  assert.deepEqual(decideReconnect(3, null), { action: 'stop', message: VOICE_GAVE_UP_MESSAGE, reason: 'exhausted' });
});

test('503 / busy is shown as busy and is not retried', () => {
  for (const text of ['LiveKit session request failed: HTTP 503', `Could not start the voice agent: ${VOICE_BUSY_MESSAGE}.`]) {
    assert.equal(classifyStartFailure(text), 'busy');
    assert.deepEqual(decideReconnect(0, text), { action: 'stop', message: VOICE_BUSY_MESSAGE, reason: 'busy' });
  }
});

test('429 is shown as slow-down and is not retried', () => {
  const text = 'LiveKit session request failed: HTTP 429';
  assert.equal(classifyStartFailure(text), 'rate_limited');
  assert.deepEqual(decideReconnect(0, text), { action: 'stop', message: VOICE_SLOWDOWN_MESSAGE, reason: 'rate_limited' });
  assert.equal(isRateLimitedError(new Error(text)), true);
  assert.equal(isRateLimitedError(new Error(VOICE_SLOWDOWN_MESSAGE)), true);
  assert.equal(isRateLimitedError(new Error('HTTP 500')), false);
});

test('a denied microphone stops with its own message', () => {
  const text = 'Microphone permission was denied. Please allow microphone access in your browser URL bar.';
  assert.equal(classifyStartFailure(text), 'mic_denied');
  assert.deepEqual(decideReconnect(0, text), { action: 'stop', message: text, reason: 'mic_denied' });
});

test('an ordinary start failure keeps retrying on the schedule', () => {
  assert.equal(classifyStartFailure('The voice connection timed out'), 'other');
  assert.equal(decideReconnect(1, 'The voice connection timed out').action, 'retry');
});
