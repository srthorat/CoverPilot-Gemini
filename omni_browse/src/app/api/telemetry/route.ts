import { NextRequest } from 'next/server';
import { adminGate } from '@/lib/admin-auth';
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
 *         unless the caller supplies it in the X-Admin-Key header (never the URL, see lib/admin-auth.ts), so the endpoint is closed by default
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
  const denied = adminGate(req, LIMITS.telemetry);
  if (denied) return denied;
  return Response.json(getSummary(), { headers: { 'Cache-Control': 'no-store' } });
}
