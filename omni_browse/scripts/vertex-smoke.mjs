// One call per provider role against the real Vertex AI project, printing the model id and latency. Run once
// credentials exist:
//   MODEL_PROVIDER=vertex node --experimental-strip-types scripts/vertex-smoke.mjs
// Reads omni_browse/.env.local for GOOGLE_* and VERTEX_* values. Fails with a clear message when they are absent.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, '..', '.env.local');
// .env.local is the source of truth for the Google settings: a GOOGLE_APPLICATION_CREDENTIALS exported in the shell
// (often another project's service account) would otherwise shadow it silently and every call would fail with 403.
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    v = v.startsWith('"') ? v.slice(1, v.indexOf('"', 1)) : v.split(/\s+#/)[0].trim();
    const google = /^(GOOGLE_|VERTEX_)/.test(m[1]);
    if (process.env[m[1]] !== undefined && !google) continue;
    if (google && process.env[m[1]] !== undefined && process.env[m[1]] !== v) console.log(`vertex-smoke: ${m[1]} from .env.local overrides the shell value`);
    process.env[m[1]] = v;
  }
}
const missing = ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_APPLICATION_CREDENTIALS'].filter((k) => !process.env[k] || process.env[k].includes('<'));
if (missing.length) {
  console.error(`vertex-smoke: not configured, set ${missing.join(' and ')} in omni_browse/.env.local (see .env.example)`);
  process.exit(2);
}
if (!fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
  console.error(`vertex-smoke: credentials file not found: ${process.env.GOOGLE_APPLICATION_CREDENTIALS}`);
  process.exit(2);
}

const { createVertexProvider, vertexEnv } = await import('../src/lib/provider/vertex.ts');
const env = vertexEnv();
console.log(`project=${env.project} location=${env.location} flash=${env.flashModel} judge=${env.judgeModel} image=${env.imageModel}`);
const p = createVertexProvider();

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const out = await fn();
    console.log(`${name.padEnd(16)} ok   ${String(Date.now() - t0).padStart(6)} ms  ${out}`);
  } catch (e) {
    console.log(`${name.padEnd(16)} FAIL ${String(Date.now() - t0).padStart(6)} ms  ${e?.status ? `HTTP ${e.status} ` : ''}${e?.message || e}`);
    process.exitCode = 1;
  }
}

const sample = path.join(here, '..', 'public', 'samples', 'sample-pan.png');
const sampleUrl = fs.existsSync(sample) ? `data:image/png;base64,${fs.readFileSync(sample).toString('base64')}` : null;

await step('jsonFromText', async () => {
  const r = await p.jsonFromText([{ role: 'user', content: 'Return JSON {"ok":true,"city":"Mumbai"}' }], { temperature: 0 });
  return `${r.model} ${JSON.stringify(r.data)}`;
});
await step('locateRegions', async () => {
  if (!sampleUrl) return 'skipped (public/samples/sample-pan.png not found)';
  const r = await p.locateRegions(sampleUrl, 'photo');
  return `found=${r.found} kept=${r.items.length} best=${r.best} first=${r.items[0] ? JSON.stringify(r.items[0].box) : '-'}`;
});
await step('reviewDocument', async () => {
  const r = await p.reviewDocument(
    [
      { role: 'system', content: 'Return ONLY JSON {"documentKind":"...","pages":[n]}' },
      { role: 'user', content: '[page 1]\nNexaSure Flexi Shield proposed policy. Sum assured one crore. Grace period thirty days.' },
    ],
    { timeoutMs: 60000 }
  );
  return `${r.model} ${r.raw.slice(0, 80).replace(/\s+/g, ' ')}`;
});
await step('narrate', async () => {
  const r = await p.narrate([{ role: 'system', content: 'Reply ONLY with JSON {"summary":"..."}' }, { role: 'user', content: 'CERTIFICATE PAYLOAD: {"actions":1}' }]);
  return `${r.model} ${r.raw.slice(0, 60).replace(/\s+/g, ' ')}`;
});
await step('generateImage', async () => {
  const r = await p.generateImage('A plain flat purple rectangle with the word TEST in white, nothing else.');
  return `${r.dataUrl.slice(0, 30)}… (${r.dataUrl.length} chars)`;
});
