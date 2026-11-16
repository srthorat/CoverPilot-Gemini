'use client';

// Internal ops view: where customers actually are in the funnel right now, not just whether the app
// builds and the tests pass. Reads the same summary the telemetry store computes from events the app
// sends via src/lib/telemetry-client.ts. Gated by ADMIN_KEY (see src/app/api/telemetry/route.ts) since
// this route is reachable by anyone who can open the demo host.

import { useEffect, useRef, useState } from 'react';

interface TelemetrySummary {
  totalEvents: number;
  sessions: number;
  activeSessionsLast5Min: number;
  funnel: Record<string, number>;
  eventCounts: Record<string, number>;
  ocr: { attempts: number; ok: number; failed: number };
  guardianOpens: number;
  voiceTriggeredScans: number;
  languageSwitches: Record<string, number>;
  payment: { submitted: number; succeeded: number };
  esign: { otpSent: number; signed: number };
  recent: { ts: number; sessionId: string; event: string; step?: number; lang?: string; meta?: Record<string, unknown> }[];
}

const STEP_NAMES = ['Applicant profile', 'Cover and riders', 'Nomination', 'Medical disclosures', 'Binding and receipt'];

export default function AdminPage() {
  const [key, setKey] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [data, setData] = useState<TelemetrySummary | null>(null);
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
        const res = await fetch(`/api/telemetry?key=${encodeURIComponent(key)}`, { cache: 'no-store' });
        const body = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setError(body.error || `HTTP ${res.status}`);
          return;
        }
        setData(body);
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

  if (!key || (error === 'Unauthorized' && data === null)) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-slate-950 text-white px-4">
        <div className="max-w-sm w-full space-y-3">
          <h1 className="text-lg font-bold">CoverPilot admin</h1>
          <p className="text-xs text-slate-400">Enter the admin key (ADMIN_KEY on the server) to see the funnel view.</p>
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

  const maxFunnel = data ? Math.max(1, ...Object.values(data.funnel)) : 1;
  const ocrRate = data && data.ocr.attempts ? Math.round((data.ocr.ok / data.ocr.attempts) * 100) : null;
  const esignRate = data && data.esign.otpSent ? Math.round((data.esign.signed / data.esign.otpSent) * 100) : null;
  const paymentRate = data && data.payment.submitted ? Math.round((data.payment.succeeded / data.payment.submitted) * 100) : null;

  return (
    <main className="min-h-screen bg-slate-950 text-white px-4 sm:px-8 py-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-bold">CoverPilot admin · funnel view</h1>
        <div className="text-xs text-slate-400">
          {error && <span className="text-red-400 mr-2">{error}</span>}
          {updatedAt && <span>Updated {new Date(updatedAt).toLocaleTimeString()} · refreshes every 10s</span>}
        </div>
      </div>

      {!data ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : (
        <>
          <section className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
            {[
              ['Sessions', data.sessions],
              ['Active (5 min)', data.activeSessionsLast5Min],
              ['Events', data.totalEvents],
              ['Guardian opens', data.guardianOpens],
              ['Voice-triggered scans', data.voiceTriggeredScans],
              ['OCR success', ocrRate !== null ? `${ocrRate}% (${data.ocr.ok}/${data.ocr.attempts})` : '—'],
              ['E-sign OTP → signed', esignRate !== null ? `${esignRate}% (${data.esign.signed}/${data.esign.otpSent})` : '—'],
              ['Payment conversion', paymentRate !== null ? `${paymentRate}% (${data.payment.succeeded}/${data.payment.submitted})` : '—'],
            ].map(([label, value]) => (
              <div key={label as string} className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <div className="text-[11px] text-slate-400">{label}</div>
                <div className="text-base font-bold tabular-nums">{value}</div>
              </div>
            ))}
          </section>

          <section className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
            <h2 className="text-sm font-bold">Funnel: sessions reaching each step</h2>
            {[1, 2, 3, 4, 5].map((n) => {
              const count = data.funnel[String(n)] ?? data.funnel[n] ?? 0;
              const pct = Math.round((count / maxFunnel) * 100);
              return (
                <div key={n} className="flex items-center gap-2 text-xs">
                  <span className="w-44 shrink-0 text-slate-300">
                    Step {n}: {STEP_NAMES[n - 1]}
                  </span>
                  <div className="flex-1 h-4 rounded bg-slate-800 overflow-hidden">
                    <div className="h-full bg-[#582be8]" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="w-10 text-right tabular-nums">{count}</span>
                </div>
              );
            })}
          </section>

          <section className="grid sm:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-1">
              <h2 className="text-sm font-bold mb-1">Event counts</h2>
              {Object.entries(data.eventCounts)
                .sort((a, b) => b[1] - a[1])
                .map(([name, count]) => (
                  <div key={name} className="flex justify-between text-xs text-slate-300">
                    <span>{name}</span>
                    <span className="tabular-nums">{count}</span>
                  </div>
                ))}
              {Object.keys(data.eventCounts).length === 0 && <p className="text-xs text-slate-500">No events yet.</p>}
            </div>
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-1">
              <h2 className="text-sm font-bold mb-1">Language switches</h2>
              {Object.entries(data.languageSwitches)
                .sort((a, b) => b[1] - a[1])
                .map(([lang, count]) => (
                  <div key={lang} className="flex justify-between text-xs text-slate-300">
                    <span>{lang}</span>
                    <span className="tabular-nums">{count}</span>
                  </div>
                ))}
              {Object.keys(data.languageSwitches).length === 0 && <p className="text-xs text-slate-500">No language switches yet.</p>}
            </div>
          </section>

          <section className="p-4 rounded-xl bg-slate-900 border border-slate-800">
            <h2 className="text-sm font-bold mb-2">Recent events</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-slate-400">
                  <tr>
                    <th className="pr-3 pb-1">Time</th>
                    <th className="pr-3 pb-1">Session</th>
                    <th className="pr-3 pb-1">Event</th>
                    <th className="pr-3 pb-1">Step</th>
                    <th className="pr-3 pb-1">Lang</th>
                    <th className="pb-1">Meta</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {data.recent.slice(0, 50).map((e, i) => (
                    <tr key={`${e.ts}-${i}`}>
                      <td className="pr-3 py-1 whitespace-nowrap text-slate-400">{new Date(e.ts).toLocaleTimeString()}</td>
                      <td className="pr-3 py-1 font-mono text-slate-500">{e.sessionId.slice(0, 8)}</td>
                      <td className="pr-3 py-1">{e.event}</td>
                      <td className="pr-3 py-1">{e.step ?? ''}</td>
                      <td className="pr-3 py-1">{e.lang ?? ''}</td>
                      <td className="py-1 font-mono text-slate-500">{e.meta ? JSON.stringify(e.meta) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.recent.length === 0 && <p className="text-xs text-slate-500 mt-2">No events yet.</p>}
            </div>
          </section>
        </>
      )}
    </main>
  );
}
