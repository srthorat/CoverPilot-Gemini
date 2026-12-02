import { NextRequest } from 'next/server';
import { adminGate, checkAdminKey } from '@/lib/admin-auth';
import { clientKey, guard, LIMITS, readJsonLimited } from '@/lib/rate-limit';
import { getExportLog, getLeads, markLeadStatus, recordExport, recordLead, updateLeadWorkflow } from '@/lib/leads-store';
import { scoreLead } from '@/lib/lead-insights';

/**
 * Lead capture: a session that enters a name or mobile number and has not completed payment becomes a lead
 * the business can follow up on, kept in sync as the same session pauses, resumes, or converts (see
 * leads-store.ts). Unlike telemetry, this deliberately carries personal data (never Aadhaar/PAN) — that is
 * the point of this endpoint, so the admin leads page has someone to call.
 *
 *   POST  { sessionId, draftId?, name, mobile, step, industry, lang }         -> recordLead (create/update by sessionId)
 *   POST  { draftId, status: 'resumed' | 'converted' }                       -> markLeadStatus (found by draftId)
 *   POST  { sessionId, callStatus?, assignedTo?, notes?, callbackAt? } + X-Admin-Key header -> updateLeadWorkflow,
 *         the outbound-calling fields the admin page's own rows edit (call status, assigned agent, follow-up
 *         notes, a scheduled callback time -- null clears it). Unlike the two calls above, this one is
 *         admin-only: the customer-facing app never sends it, so it's gated behind ADMIN_KEY the same way
 *         GET is, instead of being open like a lead's own self-reported capture has to be.
 *   POST  { exportCount } + X-Admin-Key header -> recordExport, the audit trail entry for one CSV download
 *         from the leads page (who, by IP/stamped client id, and how many rows). Admin-gated, same as above.
 *   GET   the admin list, each row enriched with an `insight` (score, likelihood to convert, what the
 *         session actually did — see lead-insights.ts), plus `exportLog` (the audit trail above, most
 *         recent first); refuses with 404 unless ADMIN_KEY is set in the environment, and with 401 unless
 *         the caller supplies it in the X-Admin-Key header, same as /api/telemetry.
 */

export async function POST(req: NextRequest) {
  const limited = guard(req, LIMITS.leads);
  if (limited) return limited;
  const read = await readJsonLimited(req, LIMITS.leads.maxBodyBytes, {});
  if (!read.ok) return read.response;
  const body = read.body ?? {};

  if (body.callStatus !== undefined || body.assignedTo !== undefined || body.notes !== undefined || body.callbackAt !== undefined) {
    const authError = checkAdminKey(req);
    if (authError) return authError;
    const ok = updateLeadWorkflow(body);
    return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
  }

  if (body.exportCount !== undefined) {
    const authError = checkAdminKey(req);
    if (authError) return authError;
    const count = typeof body.exportCount === 'number' && Number.isFinite(body.exportCount) ? body.exportCount : 0;
    recordExport(count, clientKey(req));
    return Response.json({ ok: true }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  }

  const ok = typeof body.status === 'string' ? markLeadStatus(body) : recordLead(body);
  return Response.json({ ok }, { status: ok ? 202 : 400, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(req: NextRequest) {
  const denied = adminGate(req, LIMITS.leads);
  if (denied) return denied;
  const leads = getLeads().map((lead) => ({ ...lead, insight: scoreLead(lead) }));
  return Response.json({ leads, exportLog: getExportLog() }, { headers: { 'Cache-Control': 'no-store' } });
}
