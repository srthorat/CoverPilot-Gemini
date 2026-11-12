import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getProvider, ProviderError, extractJsonObject } from '@/lib/provider';

/**
 * Audit narrative for the Application Guardian certificate, written by
 * Meta Muse Wonder from the certificate payload. Called when the customer
 * downloads the certificate, so its 5–10 s latency is off the voice path.
 */

const SYSTEM = `You are Muse Wonder acting as the independent compliance auditor for an Indian term-life proposal completed through a voice co-browsing agent. You receive the audit certificate payload (applicant, coverage, statutory acknowledgements, tax summary, conversation summary). Write the auditor's narrative. Reply ONLY with JSON:
{"summary":"<3 sentences, plain English, for the policyholder>",
 "complianceFindings":[{"item":"<what was checked>","status":"compliant"|"attention"|"non-compliant","note":"<one sentence>"}],
 "riskNotes":["<one sentence each, max 3>"],
 "recommendation":"<one sentence>",
 "clausesCited":["<e.g. Insurance Act 1938 s.45>"]}
Base every statement on the payload; do not invent facts or amounts. Do not give medical advice.`;

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.audit);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.audit.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const body = read.body ?? {};
  const certificate = body.certificate;
  if (!certificate || typeof certificate !== 'object') {
    return Response.json({ error: 'certificate payload is required' }, { status: 400 });
  }
  const t0 = Date.now();
  let model = '';
  try {
    const { raw, model: used } = await getProvider().narrate(
      [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `CERTIFICATE PAYLOAD:\n${JSON.stringify(certificate, null, 2)}` },
      ],
      { timeoutMs: 40000 }
    );
    model = used;
    const body = extractJsonObject(raw);
    if (body === null) throw new ProviderError(502, `The narrator did not return JSON: ${raw.slice(0, 200)}`);
    const narrative = JSON.parse(body);
    return Response.json({
      narrative,
      telemetry: { model, totalMs: Date.now() - t0 },
    });
  } catch (err: any) {
    const message = err instanceof ProviderError ? err.message : `Audit narrative failed: ${err?.message || err}`;
    console.error('[audit]', message);
    return Response.json({ error: message }, { status: err instanceof ProviderError ? 502 : 500 });
  }
}
