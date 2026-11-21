import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { getProvider, ProviderError } from '@/lib/provider';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';

/**
 * Personalised policy summary card rendered by Meta Muse Image 1.0.
 *
 * The browser requests it in the background as soon as the customer reaches the
 * final step (session-worker prefetch), so the image is ready at issuance.
 * Generation takes 10–20 s; results are cached by the policy details.
 */

// Small LRU: each entry is a generated image of hundreds of KB, and the key comes from user-supplied text.
const CACHE_MAX = 20;
const cache = new Map<string, { dataUrl: string; ms: number }>();
function cacheGet(key: string) {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit); // most recently used goes last
  }
  return hit;
}
function cacheSet(key: string, value: { dataUrl: string; ms: number }) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

interface PolicyInput {
  policyholder: string;
  sumAssured: string;
  term: string;
  riders: string[];
  monthlyPremium: string;
  nominee?: string | null;
  policyId?: string | null;
}

function buildPrompt(p: PolicyInput): string {
  const riders = p.riders.length ? p.riders.join(', ') : 'none';
  return (
    `A clean, premium insurance policy summary card for "NexaSure Flexi Shield", pure term life insurance, India. ` +
    `Flat modern design, ink navy (#0f172a) and white with a red (#DA291C) accent, subtle rounded card on a soft gradient background, a small shield icon, no people, no photos. ` +
    `The card must show this exact text, clearly legible, in this order:\n` +
    `Title: NexaSure Flexi Shield\n` +
    `Policyholder: ${p.policyholder}\n` +
    `Sum Assured: ${p.sumAssured}\n` +
    `Policy Term: ${p.term}\n` +
    `Riders: ${riders}\n` +
    `Premium: ${p.monthlyPremium} per month\n` +
    (p.nominee ? `Nominee: ${p.nominee}\n` : '') +
    (p.policyId ? `Policy No: ${p.policyId}\n` : '') +
    `Footer small text: Demo product · 30-day free look · Section 45 protection after 3 years.\n` +
    `No other text. No spelling changes. Landscape composition centred in the frame.`
  );
}

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.policyCard);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.policyCard.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const body = read.body ?? {};
  const p = body.policy as PolicyInput | undefined;
  if (!p || typeof p.policyholder !== 'string' || typeof p.sumAssured !== 'string') {
    return Response.json({ error: 'policy {policyholder, sumAssured, term, riders[], monthlyPremium} is required' }, { status: 400 });
  }
  const input: PolicyInput = {
    policyholder: p.policyholder.slice(0, 60),
    sumAssured: p.sumAssured.slice(0, 30),
    term: String(p.term || '30 years').slice(0, 30),
    riders: Array.isArray(p.riders) ? p.riders.map((r) => String(r).slice(0, 40)).slice(0, 5) : [],
    monthlyPremium: String(p.monthlyPremium || '').slice(0, 30),
    nominee: p.nominee ? String(p.nominee).slice(0, 60) : null,
    policyId: p.policyId ? String(p.policyId).slice(0, 40) : null,
  };
  const prompt = buildPrompt(input);
  const key = createHash('sha1').update(prompt).digest('hex');
  const provider = getProvider();
  const MODEL = provider.models.image;
  const hit = cacheGet(key);
  if (hit) return Response.json({ ...hit, cached: true, model: MODEL });

  const t0 = Date.now();
  try {
    const { dataUrl } = await provider.generateImage(prompt, { timeoutMs: 90000 });
    const out = { dataUrl, ms: Date.now() - t0 };
    cacheSet(key, out);
    return Response.json({ ...out, cached: false, model: MODEL });
  } catch (err: any) {
    const message = err instanceof ProviderError ? err.message : `Policy card generation failed: ${err?.message || err}`;
    console.error('[policy-card]', message);
    return Response.json({ error: message }, { status: err instanceof ProviderError ? 502 : 500 });
  }
}
