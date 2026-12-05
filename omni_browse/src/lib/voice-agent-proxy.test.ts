import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import nextConfig from '../../next.config.ts';

// Audit SEC-2: /voice-agent/* used to proxy the whole Pipecat runner API (/docs, /openapi.json, /start, ...).

const sources = async () => {
  const rewrites = await nextConfig.rewrites!();
  const list = Array.isArray(rewrites) ? rewrites : [...(rewrites.beforeFiles ?? []), ...(rewrites.afterFiles ?? []), ...(rewrites.fallback ?? [])];
  return list as Array<{ source: string; destination: string }>;
};

test('the voice-agent proxy exposes exactly the three routes the browser uses', async () => {
  const list = await sources();
  assert.deepEqual(
    list.map((r) => r.source).sort(),
    ['/voice-agent/api/capacity', '/voice-agent/api/livekit/connect', '/voice-agent/api/offer'],
  );
});

test('each exposed route maps to the same path on the agent, nothing broader', async () => {
  const target = process.env.VOICE_AGENT_URL ? process.env.VOICE_AGENT_URL.replace(/\/$/, '') : 'http://127.0.0.1:7860';
  for (const r of await sources()) {
    assert.equal(r.destination, `${target}${r.source.replace('/voice-agent', '')}`);
    assert.ok(!/[:*(]/.test(r.source), `no wildcard or param in ${r.source}`);
  }
});

test('runner internals are not proxied', async () => {
  const exposed = new Set((await sources()).map((r) => r.source));
  for (const internal of ['/voice-agent/docs', '/voice-agent/openapi.json', '/voice-agent/start', '/voice-agent/api/health', '/voice-agent/redoc']) {
    assert.ok(!exposed.has(internal), `${internal} must not be proxied`);
  }
});

test('every /voice-agent/ route the client code references is on the allowlist', async () => {
  const exposed = new Set((await sources()).map((r) => r.source));
  const root = path.resolve(import.meta.dirname, '..');
  const used = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
        for (const m of fs.readFileSync(full, 'utf8').matchAll(/['"`](\/voice-agent\/api\/[A-Za-z0-9_/-]+)['"`]/g)) used.add(m[1]);
      }
    }
  };
  walk(root);
  assert.ok(used.size >= 2, 'expected to find the client voice-agent routes');
  for (const route of used) assert.ok(exposed.has(route), `client uses ${route} but the proxy does not expose it`);
});
