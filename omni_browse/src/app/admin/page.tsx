'use client';

// Internal ops view: where customers actually are in the funnel right now, not just whether the app
// builds and the tests pass. Reads the same summary the telemetry store computes from events the app
// sends via src/lib/telemetry-client.ts. Gated by ADMIN_KEY (see src/app/api/telemetry/route.ts) since
// this route is reachable by anyone who can open the demo host. Styled to match the main app's own
// brand (light background, ink text, brand red, the Velox CoverPilot mark) rather than a separate
// admin-only theme, same as /admin/leads.

import { Fragment, useEffect, useRef, useState } from 'react';
import type { SessionSignals } from '@/lib/telemetry-store';

interface TranscriptLine {
  ts: number;
  sender: 'user' | 'agent';
  role?: 'cobrowse' | 'guardian';
  text: string;
}

interface SentimentRating {
  rating: 'frustrated' | 'neutral' | 'satisfied' | 'positive';
  score: number;
  reason: string;
}

function speakerLabel(l: TranscriptLine): string {
  if (l.sender === 'user') return 'Customer';
  return l.role === 'guardian' ? 'Integrity Guardian' : 'OmniCB Agent';
}

const SENTIMENT_STYLE: Record<SentimentRating['rating'], string> = {
  frustrated: 'bg-red-50 text-[#B91C1C] border-red-200',
  neutral: 'bg-slate-100 text-slate-600 border-slate-300',
  satisfied: 'bg-sky-50 text-sky-700 border-sky-200',
  positive: 'bg-emerald-50 text-emerald-700 border-emerald-200',
};

interface DropOff {
  fromStep: number;
  toStep: number;
  fromCount: number;
  toCount: number;
  dropPct: number;
}

interface TelemetrySummary {
  totalEvents: number;
  sessions: number;
  activeSessionsLast5Min: number;
  funnel: Record<string, number>;
  biggestDropOff: DropOff | null;
  eventCounts: Record<string, number>;
  ocr: { attempts: number; ok: number; failed: number };
  guardianOpens: number;
  voiceTriggeredScans: number;
  languageSwitches: Record<string, number>;
  payment: { submitted: number; succeeded: number };
  esign: { otpSent: number; signed: number };
  recent: { ts: number; sessionId: string; event: string; step?: number; lang?: string; meta?: Record<string, unknown> }[];
  recentSessions: SessionSignals[];
}

/** One plain-English line per session for the "Recent sessions" view — the same engagement signals
 * lead-insights.ts turns into a score, worded as a sentence instead of a number. */
function describeSession(s: SessionSignals): string {
  const parts: string[] = [`Reached ${STEP_NAMES[s.furthestStep - 1] ?? `step ${s.furthestStep}`}`];
  if (s.ocr.attempts > 0) parts.push(`scanned ${s.ocr.attempts} doc${s.ocr.attempts > 1 ? 's' : ''} (${s.ocr.ok} ok)`);
  if (s.guardianOpens > 0) parts.push('reviewed Guardian');
  if (s.languageSwitches > 0) parts.push(`switched language ×${s.languageSwitches}`);
  if (s.voiceSessions > 1) parts.push(`reconnected ×${s.voiceSessions - 1}`);
  if (s.payment.succeeded) parts.push('paid');
  else if (s.esign.signed) parts.push('e-signed, not yet paid');
  return parts.join(', ');
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.round(m / 60)}h`;
}

interface LeadsOverview {
  total: number;
  paused: number;
  resumed: number;
  converted: number;
  pauseButton: number;
  tabClosed: number;
  highLikelihood: number;
}

const STEP_NAMES = ['Applicant profile', 'Cover and riders', 'Nomination', 'Medical disclosures', 'Binding and receipt'];

export default function AdminPage() {
  const [key, setKey] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [data, setData] = useState<TelemetrySummary | null>(null);
  const [leadsOverview, setLeadsOverview] = useState<LeadsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [expandedSession, setExpandedSession] = useState<string | null>(null);
  const [transcripts, setTranscripts] = useState<Record<string, TranscriptLine[]>>({});
  const [transcriptLoading, setTranscriptLoading] = useState<Record<string, boolean>>({});
  const [sentiments, setSentiments] = useState<Record<string, SentimentRating | null>>({});
  const [sentimentLoading, setSentimentLoading] = useState<Record<string, boolean>>({});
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
      // Best-effort: the leads overview is a nice-to-have on this page (its own page has the detail), so a
      // failure here never blocks or overwrites the funnel error above.
      try {
        const res = await fetch(`/api/leads?key=${encodeURIComponent(key)}`, { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const body = (await res.json()) as { leads: Array<{ status: string; reason: string; insight?: { likelihood: string } }> };
        const leads = body.leads;
        setLeadsOverview({
          total: leads.length,
          paused: leads.filter((l) => l.status === 'paused').length,
          resumed: leads.filter((l) => l.status === 'resumed').length,
          converted: leads.filter((l) => l.status === 'converted').length,
          pauseButton: leads.filter((l) => l.reason === 'pause_button').length,
          tabClosed: leads.filter((l) => l.reason === 'tab_closed').length,
          highLikelihood: leads.filter((l) => l.insight?.likelihood === 'high').length,
        });
      } catch {
        // leads overview is best-effort on this page
      }
    };
    load();
    timerRef.current = setInterval(load, 10_000);
    return () => {
      cancelled = true;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [key]);

  // Lazy, one session at a time, only once a row is actually expanded -- same reasoning as the leads
  // page's own loadTranscript: no reason to pull every session's conversation on every 10s poll.
  const loadTranscript = (sessionId: string) => {
    if (transcripts[sessionId] || transcriptLoading[sessionId]) return;
    setTranscriptLoading((prev) => ({ ...prev, [sessionId]: true }));
    fetch(`/api/transcript?sessionId=${encodeURIComponent(sessionId)}&key=${encodeURIComponent(key)}`, { cache: 'no-store' })
      .then((res) => res.json())
      .then((body: { lines?: TranscriptLine[] }) => setTranscripts((prev) => ({ ...prev, [sessionId]: body.lines ?? [] })))
      .catch(() => setTranscripts((prev) => ({ ...prev, [sessionId]: [] })))
      .finally(() => setTranscriptLoading((prev) => ({ ...prev, [sessionId]: false })));
  };

  // Explicit opt-in (a button the admin clicks), not automatic on expand: this is the one action on this
  // page that spends a live model call, so it only runs when actually asked for.
  const rateSentiment = (sessionId: string) => {
    if (sentimentLoading[sessionId]) return;
    setSentimentLoading((prev) => ({ ...prev, [sessionId]: true }));
    fetch(`/api/transcript/sentiment?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
      .then((res) => res.json())
      .then((body: SentimentRating & { error?: string }) =>
        setSentiments((prev) => ({ ...prev, [sessionId]: body.error ? null : body }))
      )
      .catch(() => setSentiments((prev) => ({ ...prev, [sessionId]: null })))
      .finally(() => setSentimentLoading((prev) => ({ ...prev, [sessionId]: false })));
  };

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
      <main className="min-h-screen flex items-center justify-center bg-[#f8fafc] text-[#0f172a] px-4">
        <div className="max-w-sm w-full space-y-4 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/velox-coverpilot-mark.png" alt="CoverPilot by Velox AI" className="w-16 h-16 mx-auto rounded-2xl shadow-lg" />
          <div className="flex items-center justify-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
            <span className="size-1.5 rounded-full bg-[#DA291C]" />
            <span>CoverPilot admin</span>
          </div>
          {/* Password managers (Keeper, 1Password, ...) inject their own lock-icon element as a sibling
              next to type="password" inputs after the server HTML is sent but before React hydrates, which
              React reports as a hydration mismatch on this wrapper even though nothing is broken -- known,
              benign, extension-caused. suppressHydrationWarning only checks one level deep, so it has to
              sit on the element React actually flags (this div), not the input itself. */}
          <div className="text-left space-y-3" suppressHydrationWarning>
            <p className="text-xs text-slate-500">Enter the admin key (ADMIN_KEY on the server) to see the funnel view.</p>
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

  const maxFunnel = data ? Math.max(1, ...Object.values(data.funnel)) : 1;
  const ocrRate = data && data.ocr.attempts ? Math.round((data.ocr.ok / data.ocr.attempts) * 100) : null;
  const esignRate = data && data.esign.otpSent ? Math.round((data.esign.signed / data.esign.otpSent) * 100) : null;
  const paymentRate = data && data.payment.submitted ? Math.round((data.payment.succeeded / data.payment.submitted) * 100) : null;

  return (
    <main className="min-h-screen bg-[#f8fafc] text-[#0f172a] px-4 sm:px-8 py-6 space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-200">
        <div className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/velox-coverpilot-mark.png" alt="CoverPilot by Velox AI" width={36} height={36} className="h-9 w-auto rounded-lg shadow-sm" />
          <div>
            <div className="flex items-center gap-2">
              <span className="text-base font-bold tracking-tight text-[#111827]">CoverPilot admin</span>
              <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-50 text-[#B91C1C] border border-red-200">Funnel</span>
            </div>
            <p className="text-[11px] text-slate-500">Where customers are right now — no personal data.</p>
          </div>
        </div>
        <div className="flex items-center gap-4">
          <a href="/admin/leads" className="text-xs font-semibold text-[#DA291C] hover:text-[#B91C1C] underline">Leads →</a>
          <div className="text-xs text-slate-500">
            {error && <span className="text-red-600 mr-2">{error}</span>}
            {updatedAt && <span>Updated {new Date(updatedAt).toLocaleTimeString()} · refreshes every 10s</span>}
          </div>
        </div>
      </header>

      {!data ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <>
          {data.biggestDropOff && (
            <section className="p-4 rounded-xl bg-red-50 border border-red-200">
              <h2 className="text-[11px] font-bold uppercase tracking-wide text-[#B91C1C] mb-1">Key insight</h2>
              <p className="text-sm text-[#0f172a]">
                The biggest drop-off is between <strong>Step {data.biggestDropOff.fromStep}: {STEP_NAMES[data.biggestDropOff.fromStep - 1]}</strong> and{' '}
                <strong>Step {data.biggestDropOff.toStep}: {STEP_NAMES[data.biggestDropOff.toStep - 1]}</strong> — {data.biggestDropOff.dropPct}% of
                sessions that reached step {data.biggestDropOff.fromStep} ({data.biggestDropOff.fromCount}) never reached step{' '}
                {data.biggestDropOff.toStep} ({data.biggestDropOff.toCount} did).
              </p>
            </section>
          )}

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
              <div key={label as string} className="p-3 rounded-xl bg-white border border-slate-200 shadow-sm">
                <div className="text-[11px] text-slate-500">{label}</div>
                <div className="text-base font-bold tabular-nums text-[#0f172a]">{value}</div>
              </div>
            ))}
          </section>

          {leadsOverview && leadsOverview.total > 0 && (
            <section className="p-4 rounded-xl bg-white border border-slate-200 shadow-sm space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#111827]">Leads: who to follow up on and why they left</h2>
                <a href="/admin/leads" className="text-xs font-semibold text-[#DA291C] hover:text-[#B91C1C] underline">
                  Full list →
                </a>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {[
                  ['Leads captured', leadsOverview.total],
                  ['Converted', leadsOverview.converted],
                  ['High likelihood to convert', leadsOverview.highLikelihood],
                  ['Clicked Pause vs. left tab', `${leadsOverview.pauseButton} / ${leadsOverview.tabClosed}`],
                ].map(([label, value]) => (
                  <div key={label as string} className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <div className="text-[11px] text-slate-500">{label}</div>
                    <div className="text-base font-bold tabular-nums text-[#0f172a]">{value}</div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="p-4 rounded-xl bg-white border border-slate-200 shadow-sm space-y-2">
            <h2 className="text-sm font-bold text-[#111827]">Funnel: sessions reaching each step</h2>
            {[1, 2, 3, 4, 5].map((n) => {
              const count = data.funnel[String(n)] ?? data.funnel[n] ?? 0;
              const pct = Math.round((count / maxFunnel) * 100);
              return (
                <div key={n} className="flex items-center gap-2 text-xs">
                  <span className="w-44 shrink-0 text-slate-600">
                    Step {n}: {STEP_NAMES[n - 1]}
                  </span>
                  <div className="flex-1 h-4 rounded bg-slate-100 overflow-hidden">
                    <div className="h-full bg-[#DA291C]" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="w-10 text-right tabular-nums text-[#0f172a]">{count}</span>
                </div>
              );
            })}
          </section>

          <section className="grid sm:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-white border border-slate-200 shadow-sm space-y-1">
              <h2 className="text-sm font-bold mb-1 text-[#111827]">Event counts</h2>
              {Object.entries(data.eventCounts)
                .sort((a, b) => b[1] - a[1])
                .map(([name, count]) => (
                  <div key={name} className="flex justify-between text-xs text-slate-600">
                    <span>{name}</span>
                    <span className="tabular-nums">{count}</span>
                  </div>
                ))}
              {Object.keys(data.eventCounts).length === 0 && <p className="text-xs text-slate-500">No events yet.</p>}
            </div>
            <div className="p-4 rounded-xl bg-white border border-slate-200 shadow-sm space-y-1">
              <h2 className="text-sm font-bold mb-1 text-[#111827]">Language switches</h2>
              {Object.entries(data.languageSwitches)
                .sort((a, b) => b[1] - a[1])
                .map(([lang, count]) => (
                  <div key={lang} className="flex justify-between text-xs text-slate-600">
                    <span>{lang}</span>
                    <span className="tabular-nums">{count}</span>
                  </div>
                ))}
              {Object.keys(data.languageSwitches).length === 0 && <p className="text-xs text-slate-500">No language switches yet.</p>}
            </div>
          </section>

          <section className="p-4 rounded-xl bg-white border border-slate-200 shadow-sm">
            <h2 className="text-sm font-bold mb-1 text-[#111827]">Recent sessions</h2>
            <p className="text-[11px] text-slate-500 mb-2">
              One line per visitor, most recent first — what they actually did, not a raw event feed. Click a row for every
              step reached, the session's own conversation, and an on-demand sentiment rating.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-slate-500">
                  <tr>
                    <th className="pr-3 pb-1">Session</th>
                    <th className="pr-3 pb-1">Active for</th>
                    <th className="pr-3 pb-1">What happened</th>
                    <th className="pb-1">Last seen</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {data.recentSessions.map((s) => {
                    const isOpen = expandedSession === s.sessionId;
                    const sentiment = sentiments[s.sessionId];
                    return (
                      <Fragment key={s.sessionId}>
                        <tr
                          onClick={() => {
                            const next = isOpen ? null : s.sessionId;
                            setExpandedSession(next);
                            if (next) loadTranscript(next);
                          }}
                          className="cursor-pointer hover:bg-slate-50"
                        >
                          <td className="pr-3 py-1.5 font-mono text-slate-500 align-top">{s.sessionId.slice(0, 8)}</td>
                          <td className="pr-3 py-1.5 tabular-nums text-slate-500 align-top whitespace-nowrap">{formatDuration(s.durationMs)}</td>
                          <td className="pr-3 py-1.5 text-[#0f172a] align-top">{describeSession(s)}</td>
                          <td className="py-1.5 text-slate-500 align-top whitespace-nowrap">{new Date(s.lastTs).toLocaleTimeString()}</td>
                        </tr>
                        {isOpen && (
                          <tr>
                            <td colSpan={4} className="bg-slate-50 px-3 py-3">
                              <div className="grid sm:grid-cols-3 gap-4">
                                <div>
                                  <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">All steps</h3>
                                  {s.timeline.length === 0 ? (
                                    <p className="text-xs text-slate-500">No telemetry recorded.</p>
                                  ) : (
                                    <ul className="text-xs text-slate-700 space-y-0.5 max-h-56 overflow-y-auto">
                                      {s.timeline.map((e, i) => (
                                        <li key={i} className="flex gap-2">
                                          <span className="text-slate-400 tabular-nums shrink-0">{new Date(e.ts).toLocaleTimeString()}</span>
                                          <span>
                                            {e.event}
                                            {e.step ? ` (step ${e.step})` : ''}
                                            {e.lang ? ` · ${e.lang}` : ''}
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                </div>
                                <div>
                                  <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">
                                    Conversation (identity numbers masked)
                                  </h3>
                                  {transcriptLoading[s.sessionId] ? (
                                    <p className="text-xs text-slate-500">Loading…</p>
                                  ) : !transcripts[s.sessionId] || transcripts[s.sessionId].length === 0 ? (
                                    <p className="text-xs text-slate-500">No transcript recorded for this session.</p>
                                  ) : (
                                    <ul className="text-xs text-slate-700 space-y-1 max-h-56 overflow-y-auto">
                                      {transcripts[s.sessionId].map((t, i) => (
                                        <li key={i} className="flex gap-2">
                                          <span className="text-slate-400 tabular-nums shrink-0 w-16">{new Date(t.ts).toLocaleTimeString()}</span>
                                          <span>
                                            <strong className="text-[#0f172a]">{speakerLabel(t)}:</strong> {t.text}
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                </div>
                                <div onClick={(e) => e.stopPropagation()}>
                                  <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">Conversation sentiment</h3>
                                  {sentiment ? (
                                    <div className="space-y-1">
                                      <span className={`inline-block px-2 py-0.5 rounded-md border text-[11px] font-semibold capitalize ${SENTIMENT_STYLE[sentiment.rating]}`}>
                                        {sentiment.rating} · {sentiment.score}/5
                                      </span>
                                      <p className="text-xs text-slate-600">{sentiment.reason}</p>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => rateSentiment(s.sessionId)}
                                      disabled={sentimentLoading[s.sessionId] || !transcripts[s.sessionId]?.length}
                                      className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-[#0f172a] hover:bg-slate-50 disabled:opacity-50 transition-colors"
                                    >
                                      {sentimentLoading[s.sessionId] ? 'Rating…' : 'Rate sentiment'}
                                    </button>
                                  )}
                                  {!transcriptLoading[s.sessionId] && !transcripts[s.sessionId]?.length && (
                                    <p className="text-[11px] text-slate-500 mt-1">No conversation to rate yet.</p>
                                  )}
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
              {data.recentSessions.length === 0 && <p className="text-xs text-slate-500 mt-2">No sessions yet.</p>}
            </div>
          </section>
        </>
      )}
    </main>
  );
}
