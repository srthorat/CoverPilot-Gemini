import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getLeads, markLeadStatus, recordLead } from '@/lib/leads-store';
import { scoreLead } from '@/lib/lead-insights';

/**
 * Lead capture: a session that enters a name or mobile number and has not completed payment becomes a lead
 * the business can follow up on, kept in sync as the same session pauses, resumes, or converts (see
 * leads-store.ts). Unlike telemetry, this deliberately carries personal data (never Aadhaar/PAN) — that is
 * the point of this endpoint, so the admin leads page has someone to call.
 *
 *   POST  { sessionId, draftId?, name, mobile, step, industry, lang }  -> recordLead (create/update by sessionId)
 *   POST  { draftId, status: 'resumed' | 'converted' }                -> markLeadStatus (found by draftId)
 *   GET   the admin list, each row enriched with an `insight` (score, likelihood to convert, what the
 *         session actually did — see lead-insights.ts); refuses with 404 unless ADMIN_KEY is set in the
 *         environment, and with 401 unless the caller supplies it via ?key= or X-Admin-Key, same as
 *         /api/telemetry.
 */

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.leads);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.leads.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const body = read.body ?? {};
  const ok = typeof body.status === 'string' ? markLeadStatus(body) : recordLead(body);
  return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(req: NextRequest) {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return Response.json({ error: 'Admin view is disabled' }, { status: 404 });
  const limited = guard(req, LIMITS.leads);
  if (limited) return limited;
  const supplied = req.nextUrl.searchParams.get('key') || req.headers.get('x-admin-key') || '';
  if (supplied !== adminKey) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const leads = getLeads().map((lead) => ({ ...lead, insight: scoreLead(lead) }));
  return Response.json({ leads }, { headers: { 'Cache-Control': 'no-store' } });
}
