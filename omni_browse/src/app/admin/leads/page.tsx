'use client';

// Internal ops view: the sessions that entered a name or mobile number and have not yet paid — the
// business's follow-up list. Separate from /admin (the anonymous funnel view) because this one
// deliberately carries personal data; see leads-store.ts for how a row is created and kept in sync as a
// session pauses, resumes or converts. Gated by ADMIN_KEY, same as /admin. Styled to match the main
// app's own brand (light background, ink text, brand red, the Velox CoverPilot mark) rather than a
// separate admin-only theme, same as /admin.

import { useEffect, useRef, useState } from 'react';

interface Lead {
  sessionId: string;
  draftId?: string;
  name: string;
  mobile: string;
  industry: 'insurance' | 'lending';
  lang: string;
  step: number;
  reason: 'pause_button' | 'tab_closed';
  status: 'paused' | 'resumed' | 'converted';
  capturedAt: number;
  resumedAt?: number;
  convertedAt?: number;
}

const STEP_NAMES = ['Applicant profile', 'Cover and riders', 'Nomination', 'Medical disclosures', 'Binding and receipt'];

const REASON_LABEL: Record<Lead['reason'], string> = {
  pause_button: 'Clicked Pause',
  tab_closed: 'Left without pausing',
};

const STATUS_STYLE: Record<Lead['status'], string> = {
  paused: 'bg-amber-50 text-amber-700 border-amber-200',
  resumed: 'bg-sky-50 text-sky-700 border-sky-200',
  converted: 'bg-emerald-50 text-emerald-700 border-emerald-200',
};

function lastActivity(l: Lead): number {
  return Math.max(l.capturedAt, l.resumedAt ?? 0, l.convertedAt ?? 0);
}

export default function AdminLeadsPage() {
  const [key, setKey] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    try {
      const stored = localStorage.getItem('cp_admin_key');
      if (stored) {
        setKey(stored);
        setKeyInput(stored);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(`/api/leads?key=${encodeURIComponent(key)}`, { cache: 'no-store' });
        const body = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setError(body.error || `HTTP ${res.status}`);
          return;
        }
        setLeads(body.leads);
        setError(null);
        setUpdatedAt(Date.now());
      } catch (e: any) {
        if (!cancelled) setError(e?.message || String(e));
      }
    };
    load();
    timerRef.current = setInterval(load, 10_000);
    return () => {
      cancelled = true;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [key]);

  const unlock = () => {
    const trimmed = keyInput.trim();
    if (!trimmed) return;
    try {
      localStorage.setItem('cp_admin_key', trimmed);
    } catch {
      // ignore
    }
    setKey(trimmed);
  };

  if (!key || (error === 'Unauthorized' && leads === null)) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-[#f8fafc] text-[#0f172a] px-4">
        <div className="max-w-sm w-full space-y-4 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/velox-coverpilot-mark.png" alt="CoverPilot by Velox AI" className="w-16 h-16 mx-auto rounded-2xl shadow-lg" />
          <div className="flex items-center justify-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
            <span className="size-1.5 rounded-full bg-[#DA291C]" />
            <span>CoverPilot admin</span>
          </div>
          <div className="text-left space-y-3">
            <p className="text-xs text-slate-500">Enter the admin key (ADMIN_KEY on the server) to see captured leads.</p>
            <input
              type="password"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && unlock()}
              aria-label="Admin key"
              data-testid="admin-key-input"
              className="w-full px-3 py-2 rounded-lg bg-white border border-slate-300 text-sm text-[#0f172a]"
              placeholder="Admin key"
            />
            <button type="button" onClick={unlock} data-testid="admin-unlock" className="w-full px-3 py-2 rounded-lg bg-[#DA291C] hover:bg-[#B91C1C] text-white font-semibold text-sm transition-colors">
              Unlock
            </button>
            {error && error !== 'Unauthorized' && <p className="text-xs text-red-600">{error}</p>}
            {error === 'Unauthorized' && <p className="text-xs text-red-600">Wrong key.</p>}
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#f8fafc] text-[#0f172a] px-4 sm:px-8 py-6 space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-200">
        <div className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/velox-coverpilot-mark.png" alt="CoverPilot by Velox AI" width={36} height={36} className="h-9 w-auto rounded-lg shadow-sm" />
          <div>
            <div className="flex items-center gap-2">
              <span className="text-base font-bold tracking-tight text-[#111827]">CoverPilot admin</span>
              <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-50 text-[#DA291C] border border-red-200">Leads</span>
            </div>
            <p className="text-[11px] text-slate-500">Sessions to follow up on — not yet paid.</p>
          </div>
        </div>
        <div className="flex items-center gap-4">
          <a href="/admin" className="text-xs font-semibold text-[#DA291C] hover:text-[#B91C1C] underline">Funnel →</a>
          <div className="text-xs text-slate-500">
            {error && <span className="text-red-600 mr-2">{error}</span>}
            {updatedAt && <span>Updated {new Date(updatedAt).toLocaleTimeString()} · refreshes every 10s</span>}
          </div>
        </div>
      </header>

      {!leads ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <section className="p-4 rounded-xl bg-white border border-slate-200 shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="leads-table">
              <thead className="text-slate-500">
                <tr>
                  <th className="pr-3 pb-1">Name</th>
                  <th className="pr-3 pb-1">Mobile</th>
                  <th className="pr-3 pb-1">Product</th>
                  <th className="pr-3 pb-1">Step reached</th>
                  <th className="pr-3 pb-1">Why they left</th>
                  <th className="pr-3 pb-1">Language</th>
                  <th className="pr-3 pb-1">Status</th>
                  <th className="pb-1">Last activity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {leads.map((l) => (
                  <tr key={l.sessionId} data-testid="lead-row" data-draft-id={l.draftId || ''}>
                    <td className="pr-3 py-1 text-[#0f172a]">{l.name || '—'}</td>
                    <td className="pr-3 py-1 font-mono text-[#0f172a]">{l.mobile || '—'}</td>
                    <td className="pr-3 py-1 capitalize text-[#0f172a]">{l.industry}</td>
                    <td className="pr-3 py-1 text-[#0f172a]">{STEP_NAMES[l.step - 1] ?? l.step}</td>
                    <td className="pr-3 py-1 text-slate-600">{REASON_LABEL[l.reason] ?? l.reason}</td>
                    <td className="pr-3 py-1 text-[#0f172a]">{l.lang}</td>
                    <td className="pr-3 py-1">
                      <span className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${STATUS_STYLE[l.status]}`}>{l.status}</span>
                    </td>
                    <td className="py-1 text-slate-500">{new Date(lastActivity(l)).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {leads.length === 0 && <p className="text-xs text-slate-500 mt-2">No leads yet.</p>}
          </div>
        </section>
      )}
    </main>
  );
}
