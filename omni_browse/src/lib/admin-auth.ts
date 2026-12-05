// The one place that decides whether a request may use the admin endpoints (leads, telemetry, transcripts).
//
// Audit SEC-4. Before this, five routes each compared `?key=` or `X-Admin-Key` with `!==`, checked the key before the
// rate limiter, and the admin pages put the key in the URL of every API call, so it landed in the proxy's access log.
// Now:
//   - the key is read from the `X-Admin-Key` header (or `Authorization: Bearer`) only; a `?key=` on an API URL is
//     ignored, so a copied or logged URL never carries it,
//   - the per-IP rate limit runs BEFORE the key is looked at, so guessing is bounded,
//   - wrong guesses spend from a second, much smaller bucket (adminFail),
//   - the comparison is constant time.

import { createHash, timingSafeEqual } from 'node:crypto';
import { guard, LIMITS, type GuardDeps, type GuardOptions } from './rate-limit.ts';

/** Constant-time string equality: both sides are hashed first so length differences do not short-circuit. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/** The key the caller sent: `X-Admin-Key`, else `Authorization: Bearer <key>`. Never the query string. */
export function suppliedAdminKey(req: Request): string {
  const header = req.headers.get('x-admin-key');
  if (header) return header.trim();
  const auth = req.headers.get('authorization') ?? '';
  return /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
}

const json = (status: number, error: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });

type AdminDeps = GuardDeps & { adminKey?: string | undefined };

/**
 * The key check alone, for a route that has already run its own guard() (a handler that serves both public and
 * admin requests, like POST /api/leads). null = key accepted. Only a wrong key spends from the stricter adminFail bucket.
 */
export function checkAdminKey(req: Request, deps: AdminDeps = {}): Response | null {
  const adminKey = 'adminKey' in deps ? deps.adminKey : (deps.env ?? process.env).ADMIN_KEY;
  if (!adminKey) return json(404, 'Admin view is disabled');
  if (safeEqual(suppliedAdminKey(req), adminKey)) return null;
  const tooMany = guard(req, LIMITS.adminFail, deps);
  if (tooMany) return tooMany;
  return json(401, 'Unauthorized');
}

/**
 * null when the request may go ahead, otherwise the Response to return. The route's rate limit runs first, before the
 * key is looked at, so guessing is bounded by it and by the adminFail bucket.
 */
export function adminGate(req: Request, route: GuardOptions, deps: AdminDeps = {}): Response | null {
  const limited = guard(req, route, deps);
  if (limited) return limited;
  return checkAdminKey(req, deps);
}
