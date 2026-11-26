// Client side of funnel telemetry: fire-and-forget, never blocks or throws into the caller, and never
// carries form data — just an event name, a few scalar fields, and a random per-tab id so the admin view
// can tell sessions apart without any personal identifier.

let cachedSessionId: string | null = null;

export function getSessionId(): string {
  if (cachedSessionId) return cachedSessionId;
  try {
    const stored = sessionStorage.getItem('cp_telemetry_session');
    if (stored) {
      cachedSessionId = stored;
      return stored;
    }
  } catch {
    // sessionStorage unavailable (private mode) — fall through to an in-memory-only id
  }
  const id = (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(
    /[^A-Za-z0-9_-]/g,
    ''
  );
  cachedSessionId = id;
  try {
    sessionStorage.setItem('cp_telemetry_session', id);
  } catch {
    // ignore
  }
  return id;
}

export function track(event: string, opts: { step?: number; lang?: string; meta?: Record<string, string | number | boolean> } = {}): void {
  if (typeof window === 'undefined') return;
  try {
    const body = JSON.stringify({ event, sessionId: getSessionId(), ...opts });
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/telemetry', new Blob([body], { type: 'application/json' }));
    } else {
      fetch('/api/telemetry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    }
  } catch {
    // telemetry never breaks the app
  }
}
