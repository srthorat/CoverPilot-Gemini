'use client';

// Internal ops view: the sessions that entered a name or mobile number and have not yet paid — the
// business's follow-up list. Separate from /admin (the anonymous funnel view) because this one
// deliberately carries personal data; see leads-store.ts for how a row is created and kept in sync as a
// session pauses, resumes or converts. Gated by ADMIN_KEY, same as /admin.

import { useEffect, useRef, useState } from 'react';

interface Lead {
  sessionId: string;
  draftId?: string;
  name: string;
  mobile: string;
  industry: 'insurance' | 'lending';
  lang: string;
  step: number;
  status: 'paused' | 'resumed' | 'converted';
  capturedAt: number;
  resumedAt?: number;
  convertedAt?: number;
}

const STEP_NAMES = ['Applicant profile', 'Cover and riders', 'Nomination', 'Medical disclosures', 'Binding and receipt'];

const STATUS_STYLE: Record<Lead['status'], string> = {
  paused: 'bg-amber-900/40 text-amber-300 border-amber-700',
  resumed: 'bg-sky-900/40 text-sky-300 border-sky-700',
  converted: 'bg-emerald-900/40 text-emerald-300 border-emerald-700',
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
      <main className="min-h-screen flex items-center justify-center bg-slate-950 text-white px-4">
        <div className="max-w-sm w-full space-y-3">
          <h1 className="text-lg font-bold">CoverPilot admin</h1>
          <p className="text-xs text-slate-400">Enter the admin key (ADMIN_KEY on the server) to see captured leads.</p>
          <input
            type="password"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && unlock()}
            aria-label="Admin key"
            className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm"
            placeholder="Admin key"
          />
          <button type="button" onClick={unlock} className="w-full px-3 py-2 rounded-lg bg-[#582be8] hover:bg-[#481dd4] font-semibold text-sm">
            Unlock
          </button>
          {error && error !== 'Unauthorized' && <p className="text-xs text-red-400">{error}</p>}
          {error === 'Unauthorized' && <p className="text-xs text-red-400">Wrong key.</p>}
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-slate-950 text-white px-4 sm:px-8 py-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-bold">CoverPilot admin · leads</h1>
        <div className="text-xs text-slate-400">
          {error && <span className="text-red-400 mr-2">{error}</span>}
          {updatedAt && <span>Updated {new Date(updatedAt).toLocaleTimeString()} · refreshes every 10s</span>}
        </div>
      </div>

      {!leads ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : (
        <section className="p-4 rounded-xl bg-slate-900 border border-slate-800">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400">
                <tr>
                  <th className="pr-3 pb-1">Name</th>
                  <th className="pr-3 pb-1">Mobile</th>
                  <th className="pr-3 pb-1">Product</th>
                  <th className="pr-3 pb-1">Step reached</th>
                  <th className="pr-3 pb-1">Language</th>
                  <th className="pr-3 pb-1">Status</th>
                  <th className="pb-1">Last activity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {leads.map((l) => (
                  <tr key={l.sessionId}>
                    <td className="pr-3 py-1">{l.name || '—'}</td>
                    <td className="pr-3 py-1 font-mono">{l.mobile || '—'}</td>
                    <td className="pr-3 py-1 capitalize">{l.industry}</td>
                    <td className="pr-3 py-1">{STEP_NAMES[l.step - 1] ?? l.step}</td>
                    <td className="pr-3 py-1">{l.lang}</td>
                    <td className="pr-3 py-1">
                      <span className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${STATUS_STYLE[l.status]}`}>{l.status}</span>
                    </td>
                    <td className="py-1 text-slate-400">{new Date(lastActivity(l)).toLocaleString()}</td>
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
