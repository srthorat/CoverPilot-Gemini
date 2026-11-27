import { getSessionId } from '@/lib/telemetry-client';

// Client side of lead capture: fire-and-forget, never blocks or throws into the caller, same style as
// telemetry-client.ts's track(). Shares its session id so a lead row and that session's telemetry events
// describe the same visitor.

function send(body: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  try {
    const text = JSON.stringify(body);
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/leads', new Blob([text], { type: 'application/json' }));
    } else {
      fetch('/api/leads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text, keepalive: true }).catch(() => {});
    }
  } catch {
    // lead capture never breaks the app
  }
}

export function reportLead(opts: {
  draftId?: string;
  name: string;
  mobile: string;
  step: number;
  industry: 'insurance' | 'lending';
  lang: string;
  reason: 'pause_button' | 'tab_closed';
}): void {
  send({ sessionId: getSessionId(), ...opts });
}

export function markLeadStatus(draftId: string, status: 'resumed' | 'converted'): void {
  if (!draftId) return;
  send({ draftId, status });
}
