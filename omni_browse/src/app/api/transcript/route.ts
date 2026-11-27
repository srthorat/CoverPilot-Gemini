import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getTranscript, recordTurn } from '@/lib/transcript-store';

/**
 * Session transcripts: masked conversation lines, kept so the admin leads page can show what actually
 * happened in a session (see transcript-store.ts for the masking and the privacy tradeoff this makes).
 *
 *   POST  { sessionId, sender: 'user' | 'agent', role?, text }  -> recordTurn, same open/rate-limited shape
 *         as /api/telemetry; the customer-facing app sends one line per turn.
 *   GET   ?sessionId=...  -> that session's lines, oldest first; refuses with 404 unless ADMIN_KEY is set,
 *         and 401 unless the caller supplies it via ?key= or X-Admin-Key, same as /api/leads.
 */

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.transcript);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.transcript.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const ok = recordTurn(read.body ?? {});
  return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(req: NextRequest) {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return Response.json({ error: 'Admin view is disabled' }, { status: 404 });
  const supplied = req.nextUrl.searchParams.get('key') || req.headers.get('x-admin-key') || '';
  if (supplied !== adminKey) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const limited = guard(req, LIMITS.transcript);
  if (limited) return limited;
  const sessionId = req.nextUrl.searchParams.get('sessionId') || '';
  return Response.json({ lines: getTranscript(sessionId) }, { headers: { 'Cache-Control': 'no-store' } });
}
