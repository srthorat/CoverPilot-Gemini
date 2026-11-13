import assert from 'node:assert/strict';
import test from 'node:test';
import { boxesToItems, createVertexProvider, normaliseLocateBoxes, imageSize, toContents, toProviderError, type GenerateResult, type VertexClient } from './vertex.ts';
import { ProviderConfigError, ProviderError } from './types.ts';

const ENV = { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'global' };
async function withEnv<T>(vars: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A 2x3 PNG (8-bit RGB) as a data URL: enough header for imageSize. */
const PNG_2x3 = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0]), Buffer.alloc(4)]).toString('base64');
/** A minimal JPEG: SOI, then a SOF0 marker declaring 7 x 5 pixels. */
const JPEG_7x5 = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x05, 0x00, 0x07, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]).toString('base64');

function fakeClient(reply: GenerateResult | (() => GenerateResult), seen: GenerateResult[] = [], calls: unknown[] = []): () => VertexClient {
  return () => ({
    models: {
      async generateContent(params) {
        calls.push(params);
        const r = typeof reply === 'function' ? reply() : reply;
        seen.push(r);
        return r;
      },
      async generateContentStream(params) {
        calls.push(params);
        const r = typeof reply === 'function' ? reply() : reply;
        return (async function* () {
          yield { text: (r.text ?? '').slice(0, 3) };
          yield { text: (r.text ?? '').slice(3), usageMetadata: r.usageMetadata };
        })();
      },
    },
  });
}

test('vertexEnv refuses to run without a project', async () => {
  await withEnv({ GOOGLE_CLOUD_PROJECT: '' }, () => {
    const p = createVertexProvider(fakeClient({ text: '{}' }));
    assert.throws(() => p.models, ProviderConfigError);
  });
});

test('toContents maps system to an instruction, assistant to model, and data URLs to inline data', () => {
  const { systemInstruction, contents } = toContents([
    { role: 'system', content: 'be brief' },
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
    { role: 'assistant', content: 'hello' },
  ]);
  assert.equal(systemInstruction, 'be brief');
  assert.deepEqual(contents, [
    { role: 'user', parts: [{ text: 'hi' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }] },
    { role: 'model', parts: [{ text: 'hello' }] },
  ]);
});

test('jsonFromText parses JSON, tolerates code fences, uses the flash model and the json mime type', async () => {
  await withEnv(ENV, async () => {
    const calls: Array<{ model: string; config?: Record<string, unknown> }> = [];
    const p = createVertexProvider(fakeClient({ text: '```json\n{"a":1}\n```', modelVersion: 'gemini-3.8-flash-001', usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } }, [], calls));
    const out = await p.jsonFromText<{ a: number }>([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], { reasoningEffort: 'low', temperature: 0 });
    assert.deepEqual(out.data, { a: 1 });
    assert.equal(out.model, 'gemini-3.8-flash-001');
    assert.equal(calls[0].model, 'gemini-3.5-flash-lite');
    assert.equal(calls[0].config?.responseMimeType, 'application/json');
    assert.deepEqual(calls[0].config?.thinkingConfig, { thinkingBudget: 0 });
    assert.equal(calls[0].config?.temperature, 0);
    assert.equal(calls[0].config?.systemInstruction, 's');
  });
});

test('VERTEX_THINKING_BUDGET sets the budget on text calls and never on image generation', async () => {
  await withEnv({ ...ENV, VERTEX_THINKING_BUDGET: '512' }, async () => {
    const calls: Array<{ model: string; config?: Record<string, unknown> }> = [];
    const p = createVertexProvider(fakeClient({ text: '{"a":1}', candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA' } }] } }] }, [], calls));
    await p.jsonFromText([{ role: 'user', content: 'u' }]);
    await p.narrate([{ role: 'user', content: 'u' }]);
    await p.generateImage('x');
    assert.deepEqual(calls[0].config?.thinkingConfig, { thinkingBudget: 512 });
    assert.deepEqual(calls[1].config?.thinkingConfig, { thinkingBudget: 512 });
    assert.equal(calls[2].config?.thinkingConfig, undefined);
  });
});

test('jsonFromText rejects a reply with no JSON object as a 502', async () => {
  await withEnv(ENV, async () => {
    const p = createVertexProvider(fakeClient({ text: 'no json here' }));
    await assert.rejects(p.jsonFromText([{ role: 'user', content: 'u' }]), (e: unknown) => e instanceof ProviderError && e.status === 502);
  });
});

test('streamText yields deltas then usage', async () => {
  await withEnv(ENV, async () => {
    const p = createVertexProvider(fakeClient({ text: 'hello world', usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 } }));
    const parts: string[] = [];
    let usage: unknown;
    for await (const ev of p.streamText([{ role: 'user', content: 'u' }])) {
      if (ev.delta) parts.push(ev.delta);
      if (ev.usage) usage = ev.usage;
    }
    assert.equal(parts.join(''), 'hello world');
    assert.deepEqual(usage, { promptTokenCount: 1, candidatesTokenCount: 2 });
  });
});

test('imageSize reads PNG and JPEG headers', () => {
  assert.deepEqual(imageSize(PNG_2x3), { width: 2, height: 3 });
  assert.deepEqual(imageSize(JPEG_7x5), { width: 7, height: 5 });
  assert.equal(imageSize('data:image/gif;base64,R0lGODlh'), null);
  assert.equal(imageSize('https://example.test/x.png'), null);
});

test('boxesToItems converts 0-1000 box_2d to pixels, filters low confidence and reports found/best', () => {
  const { items, found, best } = boxesToItems(
    [
      { box_2d: [100, 200, 300, 400], label: 'photo', confidence: 0.9 },
      { box_2d: [0, 0, 1000, 1000], label: 'photo', confidence: 0.2 },
      { box_2d: [500, 500, 400, 600] }, // inverted: dropped
      { box_2d: 'nope' },
    ],
    200,
    100
  );
  assert.equal(found, 2);
  assert.equal(best, 0.9);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].box, { left: 40, top: 10, right: 80, bottom: 30 });
  assert.equal(items[0].confidence, 0.9);
  assert.equal(items[0].mask, null);
  // an object wrapping the array is accepted too
  assert.equal(boxesToItems({ boxes: [{ box_2d: [0, 0, 500, 500] }] }, 10, 10).items.length, 1);
  // a missing confidence counts as 1 (kept)
  assert.equal(boxesToItems([{ box_2d: [0, 0, 500, 500] }], 10, 10).items[0].confidence, null);
});

test('locateRegions returns the sam-route item shape in pixels of the sent image', async () => {
  await withEnv(ENV, async () => {
    const calls: Array<{ contents: Array<{ parts: Array<Record<string, unknown>> }> }> = [];
    const p = createVertexProvider(fakeClient({ text: '[{"box_2d":[0,0,500,1000],"label":"photo","confidence":0.8}]' }, [], calls));
    const r = await p.locateRegions(PNG_2x3, 'photo');
    assert.equal(r.concept, 'photo');
    assert.equal(r.found, 1);
    assert.equal(r.best, 0.8);
    assert.deepEqual(r.items[0].box, { left: 0, top: 0, right: 2, bottom: 1.5 });
    assert.ok(calls[0].contents[0].parts.some((pt) => pt.inlineData), 'image goes inline');
    assert.ok(typeof r.ms === 'number');
  });
});

test('reviewDocument and narrate run on the judge model, not the flash model', async () => {
  await withEnv({ ...ENV, VERTEX_MODEL_JUDGE: 'gemini-3.6-flash' }, async () => {
    const calls: Array<{ model: string; config?: Record<string, unknown> }> = [];
    const p = createVertexProvider(fakeClient({ text: '{"ok":true}', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } }, [], calls));
    const rv = await p.reviewDocument([{ role: 'user', content: 'doc' }], { timeoutMs: 5000 });
    assert.equal(rv.raw, '{"ok":true}');
    assert.deepEqual(rv.usage, { promptTokens: 10, completionTokens: 3 });
    const nr = await p.narrate([{ role: 'user', content: 'cert' }]);
    assert.equal(nr.model, 'gemini-3.6-flash');
    assert.ok(calls.every((c) => c.model === 'gemini-3.6-flash'));
    assert.equal(calls[0].config?.maxOutputTokens, 8000);
  });
});

test('generateImage returns the first inline image as a data URL and fails cleanly without one', async () => {
  await withEnv(ENV, async () => {
    const p = createVertexProvider(fakeClient({ candidates: [{ content: { parts: [{ text: 'here' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] } }] }));
    assert.deepEqual(await p.generateImage('card'), { dataUrl: 'data:image/png;base64,AAAA' });
    const none = createVertexProvider(fakeClient({ candidates: [{ content: { parts: [{ text: 'sorry' }] } }] }));
    await assert.rejects(none.generateImage('card'), (e: unknown) => e instanceof ProviderError && e.status === 502);
  });
});

test('SDK errors map to ProviderError with the HTTP status; timeouts pass through', async () => {
  const api = Object.assign(new Error('quota'), { name: 'ApiError', status: 429 });
  const mapped = toProviderError(api) as ProviderError;
  assert.ok(mapped instanceof ProviderError);
  assert.equal(mapped.status, 429);
  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  assert.equal(toProviderError(timeout), timeout);
  const plain = toProviderError(new Error('boom')) as ProviderError;
  assert.equal(plain.status, 502);
  await withEnv(ENV, async () => {
    const p = createVertexProvider(fakeClient(() => { throw api; }));
    await assert.rejects(p.jsonFromText([{ role: 'user', content: 'u' }]), (e: unknown) => e instanceof ProviderError && e.status === 429);
  });
});

test('VERTEX_MODEL_LOCATE is used for locate calls only; other text calls keep the flash model', async () => {
  await withEnv({ ...ENV, VERTEX_MODEL_FLASH: 'gemini-3.5-flash-lite', VERTEX_MODEL_LOCATE: 'gemini-3.8-flash' }, async () => {
    const calls: Array<{ model: string }> = [];
    const p = createVertexProvider(fakeClient({ text: '{"ok":1}' }, [], calls));
    await p.jsonFromText([{ role: 'user', content: 'u' }], { temperature: 0, purpose: 'locate' });
    await p.jsonFromText([{ role: 'user', content: 'u' }], { temperature: 0 });
    assert.deepEqual(calls.map((c) => c.model), ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  });
  await withEnv({ ...ENV, VERTEX_MODEL_FLASH: 'gemini-3.5-flash-lite', VERTEX_MODEL_LOCATE: '' }, async () => {
    const calls: Array<{ model: string }> = [];
    const p = createVertexProvider(fakeClient({ text: '{"ok":1}' }, [], calls));
    await p.jsonFromText([{ role: 'user', content: 'u' }], { purpose: 'locate' });
    assert.equal(calls[0].model, 'gemini-3.5-flash-lite'); // unset: the flash model locates too
  });
});

test('locate answers on the 0-1000 scale, even for only some edges, come back as fractions', async () => {
  assert.deepEqual(normaliseLocateBoxes({ aadhaarNumber: { left: 230, top: 673, right: 710, bottom: 767 } }), { aadhaarNumber: { left: 0.23, top: 0.673, right: 0.71, bottom: 0.767 } });
  assert.deepEqual(normaliseLocateBoxes({ panNumber: { left: 0.47, top: 686, right: 0.94, bottom: 764 }, other: 'x' }), { panNumber: { left: 0.47, top: 0.686, right: 0.94, bottom: 0.764 }, other: 'x' });
  assert.deepEqual(normaliseLocateBoxes({ panNumber: { left: 0.2, top: 0.3, right: 0.6, bottom: 0.4 } }), { panNumber: { left: 0.2, top: 0.3, right: 0.6, bottom: 0.4 } });
  await withEnv(ENV, async () => {
    const p = createVertexProvider(fakeClient({ text: '{"aadhaarNumber":{"left":230,"top":673,"right":710,"bottom":767}}' }));
    const located = await p.jsonFromText<{ aadhaarNumber: { top: number } }>([{ role: 'user', content: 'u' }], { purpose: 'locate' });
    assert.equal(located.data.aadhaarNumber.top, 0.673);
    const plain = await p.jsonFromText<{ aadhaarNumber: { top: number } }>([{ role: 'user', content: 'u' }]);
    assert.equal(plain.data.aadhaarNumber.top, 673); // only locate answers are rescaled
  });
});
