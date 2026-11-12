import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { ProviderError } from '@/lib/provider';
import { GuardianConfigError, GuardianInputError, GuardianModelOutputError, failureKind, parseInput, reviewDocument } from '@/lib/guardian-review';

/**
 * Integrity Guardian: reads a proposed-policy document (text already extracted and masked in the
 * browser) and returns a structured plain-language review. The model only reads and explains; the
 * comparison with the customer's application is done in the browser (guardian-checks).
 * GUARDIAN_PROVIDER=spark-open (default) uses Muse Spark Open on an OpenAI-compatible host; GUARDIAN_PROVIDER=spark
 * uses Muse Spark on the Meta Model API. There is no silent fallback between them.
 */
export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.guardian);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.guardian.maxBodyBytes, null);
  if (!read.ok) return read.response;
  const body = read.body;
  try {
    return Response.json(await reviewDocument(parseInput(body)));
  } catch (err: any) {
    if (err instanceof GuardianInputError) return Response.json({ error: err.message }, { status: 400 });
    if (err instanceof GuardianConfigError) return Response.json({ error: err.message }, { status: 503 });
    const message = err instanceof ProviderError || err instanceof GuardianModelOutputError ? err.message : failureKind(err) === 'timeout' ? 'The review model did not answer in time' : `Guardian review failed (${failureKind(err)})`;
    console.error('[guardian] review failed after retry:', failureKind(err));
    return Response.json({ error: message }, { status: err instanceof ProviderError || err instanceof GuardianModelOutputError || failureKind(err) === 'timeout' ? 502 : 500 });
  }
}
