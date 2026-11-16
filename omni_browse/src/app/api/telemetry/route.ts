import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getSummary, recordEvent } from '@/lib/telemetry-store';

/**
 * Funnel telemetry: a lightweight record of which step each browser session reached and a few named
 * events (OCR scans, language switches, payment, e-sign, Guardian opens, voice-triggered actions), kept
 * only to see where customers drop off in this demo. No personal data: the client sends an event name, a
 * random per-tab session id, and small scalar fields, never form values (see telemetry-client.ts).
 *
 *   POST  record one event
 *   GET   the admin summary; refuses with 404 unless ADMIN_KEY is set in the environment, and with 401
 *         unless the caller supplies it via ?key= or X-Admin-Key, so the endpoint is closed by default
 *         on a public demo host rather than open to anyone who finds the URL.
 */

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.telemetry);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.telemetry.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const ok = recordEvent(read.body ?? {});
  return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(req: NextRequest) {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return Response.json({ error: 'Admin view is disabled' }, { status: 404 });
  const supplied = req.nextUrl.searchParams.get('key') || req.headers.get('x-admin-key') || '';
  if (supplied !== adminKey) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const limited = guard(req, LIMITS.telemetry);
  if (limited) return limited;
  return Response.json(getSummary(), { headers: { 'Cache-Control': 'no-store' } });
}
