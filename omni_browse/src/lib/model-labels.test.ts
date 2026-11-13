import assert from 'node:assert/strict';
import test from 'node:test';
import { PROVIDER_ERROR_LINE, modelLabel, roleLabel, runtimeStrip, wording } from './model-labels.ts';

test('modelLabel names both providers\' ids and passes unknown ids through', () => {
  assert.equal(modelLabel('muse-spark-1.3'), 'Muse Spark 1.3');
  assert.equal(modelLabel('meta-models/muse-spark-open-1026'), 'Muse Spark Open');
  assert.equal(modelLabel('muse-wonder-1.0'), 'Muse Wonder 1.0');
  assert.equal(modelLabel('sam-3.1'), 'SAM 3.1');
  assert.equal(modelLabel('gemini-3.8-flash-001'), 'Gemini 3.8 Flash');
  assert.equal(modelLabel('gemini-3.6-flash'), 'Gemini 3.6 Flash');
  assert.equal(modelLabel('gemini-3.1-flash-image'), 'Gemini 3.1 Flash Image');
  assert.equal(modelLabel('something-else'), 'something-else');
  assert.equal(modelLabel(null), '');
});

test('role labels and the runtime strip follow the build-time provider (meta in tests)', () => {
  assert.equal(roleLabel('judge'), 'Muse Wonder');
  assert.equal(roleLabel('vision'), 'SAM 3.1');
  assert.match(runtimeStrip(), /Muse Spark/);
});

test('provider wording has a Meta and a Vertex text for every phrase, and the Vertex text never names Meta', () => {
  for (const key of ['providerName', 'errorNote', 'errorPrefix', 'buildTag', 'runtimeTitle', 'architectureTitle', 'liveVoiceButton', 'shieldTitle', 'locatorModels', 'siteDescriptionTail'] as const) {
    assert.match(wording(key, 'meta'), /Meta/);
    assert.doesNotMatch(wording(key, 'vertex'), /Meta|Muse|Spark|SAM|Wonder/);
    assert.match(wording(key, 'vertex'), /Gemini|Vertex/);
  }
  assert.match(roleLabel('reader'), /^(Muse Spark|Gemini 3.5 Flash-Lite)$/);
  assert.ok(PROVIDER_ERROR_LINE.test('Meta API error (no fallback configured): x') && PROVIDER_ERROR_LINE.test('Vertex AI error (no fallback configured): x'));
  assert.equal(PROVIDER_ERROR_LINE.test('Welcome to NexaSure'), false);
});
