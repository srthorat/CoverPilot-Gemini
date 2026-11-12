import assert from 'node:assert/strict';
import test from 'node:test';
import { modelLabel, roleLabel, runtimeStrip } from './model-labels.ts';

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
