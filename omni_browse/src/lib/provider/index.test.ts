import assert from 'node:assert/strict';
import test from 'node:test';
import { getProvider, providerName, ProviderConfigError } from './index.ts';

test('MODEL_PROVIDER defaults to meta and rejects unknown values', () => {
  assert.equal(providerName({}), 'meta');
  assert.equal(providerName({ MODEL_PROVIDER: 'Vertex ' }), 'vertex');
  assert.throws(() => providerName({ MODEL_PROVIDER: 'openai' }), ProviderConfigError);
});

test('getProvider follows MODEL_PROVIDER', () => {
  const saved = process.env.MODEL_PROVIDER;
  try {
    delete process.env.MODEL_PROVIDER;
    assert.equal(getProvider().name, 'meta');
    process.env.MODEL_PROVIDER = 'vertex';
    assert.equal(getProvider().name, 'vertex');
  } finally {
    if (saved === undefined) delete process.env.MODEL_PROVIDER;
    else process.env.MODEL_PROVIDER = saved;
  }
});
