import { NextRequest } from 'next/server';
import { guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getLeads, markLeadStatus, recordLead, updateLeadWorkflow } from '@/lib/leads-store';
import { scoreLead } from '@/lib/lead-insights';

/**
 * Lead capture: a session that enters a name or mobile number and has not completed payment becomes a lead
 * the business can follow up on, kept in sync as the same session pauses, resumes, or converts (see
 * leads-store.ts). Unlike telemetry, this deliberately carries personal data (never Aadhaar/PAN) — that is
 * the point of this endpoint, so the admin leads page has someone to call.
 *
 *   POST  { sessionId, draftId?, name, mobile, step, industry, lang }         -> recordLead (create/update by sessionId)
 *   POST  { draftId, status: 'resumed' | 'converted' }                       -> markLeadStatus (found by draftId)
 *   POST  { sessionId, callStatus?, assignedTo?, notes? } + ?key=/X-Admin-Key -> updateLeadWorkflow, the
 *         outbound-calling fields the admin page's own rows edit (call status, assigned agent, follow-up
 *         notes). Unlike the two calls above, this one is admin-only: the customer-facing app never sends
 *         it, so it's gated behind ADMIN_KEY the same way GET is, instead of being open like a lead's own
 *         self-reported capture has to be.
 *   GET   the admin list, each row enriched with an `insight` (score, likelihood to convert, what the
 *         session actually did — see lead-insights.ts); refuses with 404 unless ADMIN_KEY is set in the
 *         environment, and with 401 unless the caller supplies it via ?key= or X-Admin-Key, same as
 *         /api/telemetry.
 */

function adminKeyError(req: NextRequest): Response | null {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return Response.json({ error: 'Admin view is disabled' }, { status: 404 });
  const supplied = req.nextUrl.searchParams.get('key') || req.headers.get('x-admin-key') || '';
  if (supplied !== adminKey) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return null;
}

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.leads);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.leads.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const body = read.body ?? {};

  if (body.callStatus !== undefined || body.assignedTo !== undefined || body.notes !== undefined) {
    const authError = adminKeyError(req);
    if (authError) return authError;
    const ok = updateLeadWorkflow(body);
    return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
  }

  const ok = typeof body.status === 'string' ? markLeadStatus(body) : recordLead(body);
  return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(req: NextRequest) {
  const authError = adminKeyError(req);
  if (authError) return authError;
  const limited = guard(req, LIMITS.leads);
  if (limited) return limited;
  const leads = getLeads().map((lead) => ({ ...lead, insight: scoreLead(lead) }));
  return Response.json({ leads }, { headers: { 'Cache-Control': 'no-store' } });
}
