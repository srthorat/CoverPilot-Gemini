'use client';

// Internal ops view: the sessions that entered a name or mobile number and have not yet paid — the
// business's follow-up list. Separate from /admin (the anonymous funnel view) because this one
// deliberately carries personal data; see leads-store.ts for how a row is created and kept in sync as a
// session pauses, resumes or converts. Gated by ADMIN_KEY, same as /admin. Styled to match the main
// app's own brand (light background, ink text, brand red, the Velox CoverPilot mark) rather than a
// separate admin-only theme, same as /admin.

import { Fragment, useEffect, useRef, useState } from 'react';

interface TimelineEvent {
  ts: number;
  event: string;
  step?: number;
  lang?: string;
  meta?: Record<string, unknown>;
}

type LeadCategory = 'high_intent' | 'interested' | 'needs_assistance' | 'abandoned';

interface LeadInsight {
  score: number;
  likelihood: 'low' | 'medium' | 'high';
  reasons: string[];
  timeline: TimelineEvent[];
  category: LeadCategory;
}

const CATEGORY_LABEL: Record<LeadCategory, string> = {
  high_intent: 'High intent',
  interested: 'Interested',
  needs_assistance: 'Needs assistance',
  abandoned: 'Abandoned',
};

const CATEGORY_STYLE: Record<LeadCategory, string> = {
  high_intent: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  interested: 'bg-sky-50 text-sky-700 border-sky-200',
  needs_assistance: 'bg-amber-50 text-amber-700 border-amber-200',
  abandoned: 'bg-slate-100 text-slate-600 border-slate-300',
};

interface TranscriptLine {
  ts: number;
  sender: 'user' | 'agent';
  role?: 'cobrowse' | 'guardian';
  text: string;
}

function speakerLabel(l: TranscriptLine): string {
  if (l.sender === 'user') return 'Customer';
  return l.role === 'guardian' ? 'Integrity Guardian' : 'OmniCB Agent';
}

type CallStatus = 'pending' | 'contacted' | 'callback' | 'not_interested' | 'unreachable';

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
  callStatus: CallStatus;
  assignedTo: string;
  notes: string;
  callAttempts: number;
  lastCallAt?: number;
  callbackAt?: number;
  insight: LeadInsight;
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

const LIKELIHOOD_STYLE: Record<LeadInsight['likelihood'], string> = {
  low: 'bg-slate-100 text-slate-600 border-slate-300',
  medium: 'bg-amber-50 text-amber-700 border-amber-200',
  high: 'bg-emerald-50 text-emerald-700 border-emerald-200',
};

const LIKELIHOOD_LABEL: Record<LeadInsight['likelihood'], string> = { low: 'Low', medium: 'Medium', high: 'High' };

// The Kanban board's columns: the same callStatus values the table view's own dropdown already offers,
// plus 'converted' (read-only, from `status`, never draggable into) -- one pipeline, not a second concept
// that could drift out of sync with the table view.
type PipelineColumn = CallStatus | 'converted';
const PIPELINE_COLUMNS: PipelineColumn[] = ['pending', 'callback', 'contacted', 'unreachable', 'not_interested', 'converted'];
const COLUMN_LABEL: Record<PipelineColumn, string> = {
  pending: 'Pending',
  callback: 'Callback',
  contacted: 'Contacted',
  unreachable: 'Unreachable',
  not_interested: 'Not interested',
  converted: 'Converted',
};
const COLUMN_HEADER_STYLE: Record<PipelineColumn, string> = {
  pending: 'bg-slate-100 text-slate-600',
  callback: 'bg-amber-50 text-amber-700',
  contacted: 'bg-sky-50 text-sky-700',
  unreachable: 'bg-red-50 text-[#B91C1C]',
  not_interested: 'bg-slate-200 text-slate-600',
  converted: 'bg-emerald-50 text-emerald-700',
};
function columnOf(l: Lead): PipelineColumn {
  return l.status === 'converted' ? 'converted' : l.callStatus;
}

const CALL_STATUS_LABEL: Record<CallStatus, string> = {
  pending: 'Pending',
  contacted: 'Contacted',
  callback: 'Call back',
  not_interested: 'Not interested',
  unreachable: 'Unreachable',
};

const PRODUCT_LABEL: Record<Lead['industry'], string> = { insurance: 'Term-life insurance', lending: 'Personal loan' };

const LANGUAGE_LABEL: Record<string, string> = { en: 'English', hi: 'Hindi', mr: 'Marathi' };

/** The call status an outbound team actually sees: a lead that paid reads as "Converted" from `status`
 * (the one source of truth for a real conversion) rather than from the admin-settable callStatus field, so
 * the two can never silently disagree. */
function effectiveCallStatus(l: Lead): string {
  return l.status === 'converted' ? 'Converted' : CALL_STATUS_LABEL[l.callStatus];
}

function lastActivity(l: Lead): number {
  return Math.max(l.capturedAt, l.resumedAt ?? 0, l.convertedAt ?? 0);
}

/** A ms timestamp as the local-time string a `<input type="datetime-local">` expects (YYYY-MM-DDTHH:mm) --
 * built from the Date object's own local getters, not toISOString, which is UTC and would shift the
 * displayed time for anyone not in UTC. */
function toLocalDatetimeInputValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function leadsToCsv(leads: Lead[]): string {
  const headers = [
    'Lead ID',
    'Customer name',
    'Mobile number',
    'Product',
    'Application step',
    'Drop-off reason',
    'Preferred language',
    'Created date',
    'Category',
    'Call status',
    'Call attempts',
    'Scheduled callback',
    'Assigned to',
    'Follow-up notes',
    'Likelihood to convert',
  ];
  const rows = leads.map((l) => [
    l.draftId || l.sessionId,
    l.name,
    l.mobile,
    PRODUCT_LABEL[l.industry],
    `Step ${l.step} of 5: ${STEP_NAMES[l.step - 1] ?? ''}`,
    REASON_LABEL[l.reason] ?? l.reason,
    LANGUAGE_LABEL[l.lang] ?? l.lang,
    new Date(l.capturedAt).toISOString().slice(0, 10),
    CATEGORY_LABEL[l.insight.category],
    effectiveCallStatus(l),
    String(l.callAttempts),
    l.callbackAt ? new Date(l.callbackAt).toLocaleString() : '',
    l.assignedTo,
    l.notes,
    `${LIKELIHOOD_LABEL[l.insight.likelihood]} (${l.insight.score})`,
  ]);
  return [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\n');
}

function downloadLeadsCsv(leads: Lead[]): void {
  const blob = new Blob([leadsToCsv(leads)], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `coverpilot-leads-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

type Filter = 'all' | 'pending' | 'contacted' | 'converted';

const FILTER_LABEL: Record<Filter, string> = {
  all: 'All leads',
  pending: 'Pending calls',
  contacted: 'Contacted',
  converted: 'Converted',
};

function matchesFilter(l: Lead, filter: Filter): boolean {
  if (filter === 'all') return true;
  if (filter === 'converted') return l.status === 'converted';
  if (l.status === 'converted') return false;
  return filter === 'pending' ? l.callStatus === 'pending' : l.callStatus !== 'pending';
}

interface ExportLogEntry {
  ts: number;
  count: number;
  client: string;
}

interface CallingBrief {
  whereStopped: string;
  whatTheyWanted: string;
  assistanceNeeded: string;
  suggestedOpening: string;
  recommendedAction: string;
}

export default function AdminLeadsPage() {
  const [key, setKey] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [transcripts, setTranscripts] = useState<Record<string, TranscriptLine[]>>({});
  const [transcriptLoading, setTranscriptLoading] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState<Filter>('all');
  const [exportLog, setExportLog] = useState<ExportLogEntry[]>([]);
  const [copiedDraftId, setCopiedDraftId] = useState<string | null>(null);
  const [briefs, setBriefs] = useState<Record<string, CallingBrief | null>>({});
  const [briefLoading, setBriefLoading] = useState<Record<string, boolean>>({});
  const [view, setView] = useState<'table' | 'kanban'>('table');
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<PipelineColumn | null>(null);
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
        setExportLog(body.exportLog ?? []);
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

  // Fetched lazily, one session at a time, only once a row is actually expanded -- the 10s poll already
  // re-fetches every lead's funnel/score data, and there's no reason to also pull every session's full
  // conversation on every tick when the admin is looking at none of them.
  const loadTranscript = (sessionId: string) => {
    if (transcripts[sessionId] || transcriptLoading[sessionId]) return;
    setTranscriptLoading((prev) => ({ ...prev, [sessionId]: true }));
    fetch(`/api/transcript?sessionId=${encodeURIComponent(sessionId)}&key=${encodeURIComponent(key)}`, { cache: 'no-store' })
      .then((res) => res.json())
      .then((body: { lines?: TranscriptLine[] }) => setTranscripts((prev) => ({ ...prev, [sessionId]: body.lines ?? [] })))
      .catch(() => setTranscripts((prev) => ({ ...prev, [sessionId]: [] })))
      .finally(() => setTranscriptLoading((prev) => ({ ...prev, [sessionId]: false })));
  };

  const updateWorkflow = (
    sessionId: string,
    patch: Partial<Pick<Lead, 'callStatus' | 'assignedTo' | 'notes'>> & { callbackAt?: number | null }
  ) => {
    setLeads(
      (prev) =>
        prev?.map((l) =>
          l.sessionId === sessionId
            ? { ...l, ...patch, callbackAt: patch.callbackAt === null ? undefined : patch.callbackAt ?? l.callbackAt }
            : l
        ) ?? prev
    );
    fetch(`/api/leads?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, ...patch }),
    }).catch(() => {
      // best-effort; the next 10s poll reconciles from the server if this write was lost
    });
  };

  // Copies a link that pre-fills the proposal code on the customer's own "Resume on another device" panel
  // -- the resume KEY is never put in it (only the customer has that; see InsuranceApp.tsx's ?resume effect
  // and vault.ts's header comment on why), so sending this link never hands a rep anything that could
  // decrypt the draft on its own.
  const copyResumeLink = (draftId: string) => {
    const link = `${window.location.origin}/?resume=${encodeURIComponent(draftId)}`;
    navigator.clipboard
      .writeText(link)
      .then(() => {
        setCopiedDraftId(draftId);
        setTimeout(() => setCopiedDraftId((prev) => (prev === draftId ? null : prev)), 2000);
      })
      .catch(() => {
        // clipboard access can be blocked by the browser; the admin can still read the link from devtools/share sheet
      });
  };

  // Fire-and-forget audit entry for one CSV export (the outbound workflow's own safeguards call for this:
  // "restrict exports to authorized staff and maintain an export audit log"). Logged optimistically in the
  // visible list too, so the admin sees their own export immediately rather than waiting for the next poll.
  const logExport = (count: number) => {
    const entry: ExportLogEntry = { ts: Date.now(), count, client: 'you' };
    setExportLog((prev) => [entry, ...prev].slice(0, 20));
    fetch(`/api/leads?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exportCount: count }),
    }).catch(() => {
      // best-effort; the next poll's server-side log still has the real entry even if this call was lost
    });
  };

  // Explicit opt-in (a button the admin clicks), not automatic on expand: this is the one action on this
  // page that spends a live model call, same reasoning as the funnel page's "Rate sentiment".
  const generateBrief = (sessionId: string) => {
    if (briefLoading[sessionId]) return;
    setBriefLoading((prev) => ({ ...prev, [sessionId]: true }));
    fetch(`/api/leads/calling-brief?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
      .then((res) => res.json())
      .then((body: CallingBrief & { error?: string }) => setBriefs((prev) => ({ ...prev, [sessionId]: body.error ? null : body })))
      .catch(() => setBriefs((prev) => ({ ...prev, [sessionId]: null })))
      .finally(() => setBriefLoading((prev) => ({ ...prev, [sessionId]: false })));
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
          {/* Password managers (Keeper, 1Password, ...) inject their own lock-icon element as a sibling
              next to type="password" inputs after the server HTML is sent but before React hydrates, which
              React reports as a hydration mismatch on this wrapper even though nothing is broken -- known,
              benign, extension-caused. suppressHydrationWarning only checks one level deep, so it has to
              sit on the element React actually flags (this div), not the input itself. */}
          <div className="text-left space-y-3" suppressHydrationWarning>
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
              <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-50 text-[#B91C1C] border border-red-200">Leads</span>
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
        (() => {
          const filteredLeads = leads.filter((l) => matchesFilter(l, filter));
          return (
        <>
          <section className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              ['Captured leads', leads.length],
              ['Pending calls', leads.filter((l) => l.status !== 'converted' && l.callStatus === 'pending').length],
              ['Contacted', leads.filter((l) => l.status !== 'converted' && l.callStatus !== 'pending').length],
              ['Converted', leads.filter((l) => l.status === 'converted').length],
            ].map(([label, value]) => (
              <div key={label as string} className="p-3 rounded-xl bg-white border border-slate-200 shadow-sm">
                <div className="text-[11px] text-slate-500">{label}</div>
                <div className="text-base font-bold tabular-nums text-[#0f172a]">{value}</div>
              </div>
            ))}
          </section>

          <section className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[11px] text-slate-500">A lightweight outbound-calling workflow — not a CRM: call status, who's handling it, and a note, per lead.</p>
            <div className="flex items-center gap-2 shrink-0">
              <div className="flex rounded-lg border border-slate-300 bg-white p-0.5" role="tablist" aria-label="View">
                {(['table', 'kanban'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="tab"
                    aria-selected={view === v}
                    data-testid={`view-${v}`}
                    onClick={() => setView(v)}
                    className={`px-3 py-1 rounded-md text-xs font-semibold capitalize transition-colors ${
                      view === v ? 'bg-[#DA291C] text-white' : 'text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {v}
                  </button>
                ))}
              </div>
              <select
                data-testid="leads-filter"
                value={filter}
                onChange={(e) => setFilter(e.target.value as Filter)}
                className="text-xs rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-[#0f172a]"
              >
                {(Object.keys(FILTER_LABEL) as Filter[]).map((f) => (
                  <option key={f} value={f}>
                    {FILTER_LABEL[f]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                data-testid="export-csv-button"
                onClick={() => {
                  const filteredLeads = leads.filter((l) => matchesFilter(l, filter));
                  downloadLeadsCsv(filteredLeads);
                  logExport(filteredLeads.length);
                }}
                disabled={leads.filter((l) => matchesFilter(l, filter)).length === 0}
                className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-[#0f172a] hover:bg-slate-50 disabled:opacity-50 transition-colors"
              >
                Export CSV
              </button>
            </div>
          </section>

          {exportLog.length > 0 && (
            <section className="p-4 rounded-xl bg-white border border-slate-200 shadow-sm">
              <h2 className="text-sm font-bold mb-2 text-[#111827]">Recent exports (audit log)</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-slate-500">
                    <tr>
                      <th className="pr-3 pb-1">When</th>
                      <th className="pr-3 pb-1">Rows</th>
                      <th className="pb-1">Requested by</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {exportLog.slice(0, 5).map((e, i) => (
                      <tr key={i}>
                        <td className="pr-3 py-1.5 text-slate-600 whitespace-nowrap">{new Date(e.ts).toLocaleString()}</td>
                        <td className="pr-3 py-1.5 tabular-nums font-semibold text-[#0f172a]">{e.count}</td>
                        <td className="py-1.5 font-mono text-slate-500">{e.client}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

        {view === 'table' && (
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
                  <th className="pr-3 pb-1">Category</th>
                  <th className="pr-3 pb-1">Likelihood to convert</th>
                  <th className="pr-3 pb-1">Call status</th>
                  <th className="pr-3 pb-1">Assigned to</th>
                  <th className="pb-1">Last activity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredLeads.map((l) => {
                  const isOpen = expanded === l.sessionId;
                  return (
                    <Fragment key={l.sessionId}>
                      <tr
                        data-testid="lead-row"
                        data-draft-id={l.draftId || ''}
                        onClick={() => {
                          const next = isOpen ? null : l.sessionId;
                          setExpanded(next);
                          if (next) loadTranscript(next);
                        }}
                        className="cursor-pointer hover:bg-slate-50"
                      >
                        <td className="pr-3 py-1 text-[#0f172a]">{l.name || '—'}</td>
                        <td className="pr-3 py-1 font-mono text-[#0f172a]">{l.mobile || '—'}</td>
                        <td className="pr-3 py-1 capitalize text-[#0f172a]">{l.industry}</td>
                        <td className="pr-3 py-1 text-[#0f172a]">{STEP_NAMES[l.step - 1] ?? l.step}</td>
                        <td className="pr-3 py-1 text-slate-600">{REASON_LABEL[l.reason] ?? l.reason}</td>
                        <td className="pr-3 py-1 text-[#0f172a]">{l.lang}</td>
                        <td className="pr-3 py-1">
                          <span className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${STATUS_STYLE[l.status]}`}>{l.status}</span>
                        </td>
                        <td className="pr-3 py-1">
                          <span
                            data-testid="lead-category"
                            className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${CATEGORY_STYLE[l.insight.category]}`}
                          >
                            {CATEGORY_LABEL[l.insight.category]}
                          </span>
                        </td>
                        <td className="pr-3 py-1">
                          <span
                            data-testid="lead-likelihood"
                            className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${LIKELIHOOD_STYLE[l.insight.likelihood]}`}
                          >
                            {LIKELIHOOD_LABEL[l.insight.likelihood]} · {l.insight.score}
                          </span>
                        </td>
                        <td className="pr-3 py-1" onClick={(e) => e.stopPropagation()}>
                          {l.status === 'converted' ? (
                            <span className="text-slate-500">Converted</span>
                          ) : (
                            <select
                              data-testid="lead-call-status"
                              value={l.callStatus}
                              onChange={(e) => updateWorkflow(l.sessionId, { callStatus: e.target.value as CallStatus })}
                              className="text-xs rounded-md border border-slate-300 bg-white px-1.5 py-0.5 text-[#0f172a]"
                            >
                              {(Object.keys(CALL_STATUS_LABEL) as CallStatus[]).map((cs) => (
                                <option key={cs} value={cs}>
                                  {CALL_STATUS_LABEL[cs]}
                                </option>
                              ))}
                            </select>
                          )}
                        </td>
                        <td className="pr-3 py-1" onClick={(e) => e.stopPropagation()}>
                          <input
                            data-testid="lead-assigned-to"
                            value={l.assignedTo}
                            onChange={(e) => updateWorkflow(l.sessionId, { assignedTo: e.target.value })}
                            placeholder="Unassigned"
                            className="w-28 text-xs rounded-md border border-slate-300 bg-white px-1.5 py-0.5 text-[#0f172a] placeholder:text-slate-400"
                          />
                        </td>
                        <td className="py-1 text-slate-500">{new Date(lastActivity(l)).toLocaleString()}</td>
                      </tr>
                      {isOpen && (
                        <tr data-testid="lead-detail">
                          <td colSpan={12} className="bg-slate-50 px-3 py-3">
                            <div className="grid sm:grid-cols-4 gap-4">
                              <div>
                                <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">Why this score</h3>
                                <ul className="text-xs text-slate-700 space-y-0.5 list-disc pl-4">
                                  {l.insight.reasons.map((r, i) => (
                                    <li key={i}>{r}</li>
                                  ))}
                                </ul>
                              </div>
                              <div>
                                <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">What exactly happened</h3>
                                {l.insight.timeline.length === 0 ? (
                                  <p className="text-xs text-slate-500">No telemetry recorded for this session.</p>
                                ) : (
                                  <ul className="text-xs text-slate-700 space-y-0.5 max-h-40 overflow-y-auto">
                                    {l.insight.timeline.map((e, i) => (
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
                              <div onClick={(e) => e.stopPropagation()}>
                                <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">Follow-up notes</h3>
                                <textarea
                                  data-testid="lead-notes"
                                  defaultValue={l.notes}
                                  onBlur={(e) => updateWorkflow(l.sessionId, { notes: e.target.value })}
                                  placeholder="What happened on the call, next steps…"
                                  rows={4}
                                  className="w-full text-xs rounded-md border border-slate-300 bg-white px-2 py-1 text-[#0f172a] placeholder:text-slate-400 resize-none"
                                />
                                {l.draftId && l.status !== 'converted' && (
                                  <button
                                    type="button"
                                    data-testid="copy-resume-link"
                                    onClick={() => copyResumeLink(l.draftId!)}
                                    className="mt-2 text-xs font-semibold px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-[#0f172a] hover:bg-slate-50 transition-colors"
                                  >
                                    {copiedDraftId === l.draftId ? 'Copied!' : 'Copy resume link'}
                                  </button>
                                )}
                              </div>
                              <div onClick={(e) => e.stopPropagation()}>
                                <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">Callback &amp; attempts</h3>
                                <p className="text-xs text-slate-700 mb-2">
                                  {l.callAttempts} attempt{l.callAttempts === 1 ? '' : 's'}
                                  {l.lastCallAt ? ` · last ${new Date(l.lastCallAt).toLocaleString()}` : ''}
                                </p>
                                <label className="block text-[11px] text-slate-500 mb-1">Schedule a callback</label>
                                <div className="flex items-center gap-1.5">
                                  <input
                                    data-testid="lead-callback-at"
                                    type="datetime-local"
                                    defaultValue={l.callbackAt ? toLocalDatetimeInputValue(l.callbackAt) : ''}
                                    onChange={(e) => {
                                      const ms = e.target.value ? new Date(e.target.value).getTime() : null;
                                      if (ms === null || Number.isFinite(ms)) updateWorkflow(l.sessionId, { callbackAt: ms });
                                    }}
                                    className="flex-1 text-xs rounded-md border border-slate-300 bg-white px-1.5 py-1 text-[#0f172a]"
                                  />
                                  {l.callbackAt && (
                                    <button
                                      type="button"
                                      onClick={() => updateWorkflow(l.sessionId, { callbackAt: null })}
                                      className="text-xs font-semibold px-2 py-1 rounded-md border border-slate-300 text-slate-600 hover:bg-white"
                                    >
                                      Clear
                                    </button>
                                  )}
                                </div>
                                {l.callbackAt && (
                                  <p className="mt-1 text-[11px] text-slate-500">
                                    Scheduled for {new Date(l.callbackAt).toLocaleString()}
                                    {l.callbackAt < Date.now() && <span className="text-[#B91C1C] font-semibold"> · overdue</span>}
                                  </p>
                                )}
                              </div>
                            </div>
                            <div className="mt-4">
                              <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">
                                Conversation (identity numbers masked)
                              </h3>
                              {transcriptLoading[l.sessionId] ? (
                                <p className="text-xs text-slate-500">Loading…</p>
                              ) : !transcripts[l.sessionId] || transcripts[l.sessionId].length === 0 ? (
                                <p className="text-xs text-slate-500">No transcript recorded for this session.</p>
                              ) : (
                                <ul data-testid="lead-transcript" className="text-xs text-slate-700 space-y-1 max-h-56 overflow-y-auto">
                                  {transcripts[l.sessionId].map((t, i) => (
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
                            <div className="mt-4" onClick={(e) => e.stopPropagation()}>
                              <div className="flex items-center justify-between mb-1">
                                <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Calling brief</h3>
                                {!briefs[l.sessionId] && (
                                  <button
                                    type="button"
                                    data-testid="generate-brief"
                                    onClick={() => generateBrief(l.sessionId)}
                                    disabled={briefLoading[l.sessionId]}
                                    className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-[#0f172a] hover:bg-slate-50 disabled:opacity-50 transition-colors"
                                  >
                                    {briefLoading[l.sessionId] ? 'Writing…' : 'Generate calling brief'}
                                  </button>
                                )}
                              </div>
                              {briefs[l.sessionId] ? (
                                <dl data-testid="lead-brief" className="text-xs text-slate-700 space-y-1.5">
                                  <div>
                                    <dt className="font-semibold text-[#0f172a]">Where they stopped</dt>
                                    <dd>{briefs[l.sessionId]!.whereStopped}</dd>
                                  </div>
                                  <div>
                                    <dt className="font-semibold text-[#0f172a]">What they wanted</dt>
                                    <dd>{briefs[l.sessionId]!.whatTheyWanted}</dd>
                                  </div>
                                  <div>
                                    <dt className="font-semibold text-[#0f172a]">Assistance needed</dt>
                                    <dd>{briefs[l.sessionId]!.assistanceNeeded}</dd>
                                  </div>
                                  <div>
                                    <dt className="font-semibold text-[#0f172a]">Suggested opening</dt>
                                    <dd className="italic">"{briefs[l.sessionId]!.suggestedOpening}"</dd>
                                  </div>
                                  <div>
                                    <dt className="font-semibold text-[#0f172a]">Recommended action</dt>
                                    <dd>{briefs[l.sessionId]!.recommendedAction}</dd>
                                  </div>
                                </dl>
                              ) : (
                                <p className="text-xs text-slate-500">
                                  {briefLoading[l.sessionId] ? 'Writing a brief from this session’s own data…' : 'Not generated yet.'}
                                </p>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            {filteredLeads.length === 0 && <p className="text-xs text-slate-500 mt-2">No leads match this filter.</p>}
          </div>
        </section>
        )}

        {view === 'kanban' && (
          // A responsive grid, not a horizontally-scrolling row: the first version used a fixed-width flex
          // row (overflow-x-auto), which left the last column permanently needing a scroll to reach and,
          // reported live, looking cut off at the viewport edge. This reflows instead -- one column per row
          // on a phone, up to all six side by side once there's room -- so nothing is ever off-screen.
          <section className="w-full min-w-0">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
              {PIPELINE_COLUMNS.map((col) => {
                const colLeads = filteredLeads.filter((l) => columnOf(l) === col);
                return (
                  <div
                    key={col}
                    data-testid={`kanban-column-${col}`}
                    onDragOver={(e) => {
                      if (col === 'converted') return; // converted is read from real payment status, never a drop target
                      e.preventDefault();
                      setDragOverColumn(col);
                    }}
                    onDragLeave={() => setDragOverColumn((prev) => (prev === col ? null : prev))}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOverColumn(null);
                      const sessionId = e.dataTransfer.getData('text/plain');
                      if (col !== 'converted' && sessionId) updateWorkflow(sessionId, { callStatus: col });
                    }}
                    className={`min-w-0 rounded-xl border bg-slate-50 p-2 transition-colors ${
                      dragOverColumn === col ? 'border-[#DA291C] bg-red-50/40' : 'border-slate-200'
                    }`}
                  >
                    <div className={`flex items-center justify-between rounded-lg px-2 py-1.5 mb-2 ${COLUMN_HEADER_STYLE[col]}`}>
                      <span className="text-xs font-bold">{COLUMN_LABEL[col]}</span>
                      <span className="text-xs font-bold tabular-nums">{colLeads.length}</span>
                    </div>
                    <div className="space-y-2 min-h-[2rem]">
                      {colLeads.map((l) => (
                        <div
                          key={l.sessionId}
                          data-testid="kanban-card"
                          data-draft-id={l.draftId || ''}
                          draggable={col !== 'converted'}
                          onDragStart={(e) => {
                            setDraggingId(l.sessionId);
                            e.dataTransfer.setData('text/plain', l.sessionId);
                            e.dataTransfer.effectAllowed = 'move';
                          }}
                          onDragEnd={() => setDraggingId(null)}
                          onClick={() => {
                            setView('table');
                            setExpanded(l.sessionId);
                            loadTranscript(l.sessionId);
                          }}
                          className={`rounded-lg border border-slate-200 bg-white p-2.5 shadow-sm cursor-pointer hover:border-slate-300 transition-opacity ${
                            draggingId === l.sessionId ? 'opacity-40' : ''
                          } ${col !== 'converted' ? 'cursor-grab active:cursor-grabbing' : ''}`}
                        >
                          <div className="flex items-start justify-between gap-1">
                            <span className="text-xs font-bold text-[#0f172a] truncate">{l.name || l.mobile || 'Unnamed lead'}</span>
                            <span
                              className={`shrink-0 px-1.5 py-0.5 rounded border text-[10px] font-semibold ${LIKELIHOOD_STYLE[l.insight.likelihood]}`}
                            >
                              {LIKELIHOOD_LABEL[l.insight.likelihood]}
                            </span>
                          </div>
                          <div className="mt-1 text-[11px] text-slate-500">
                            {PRODUCT_LABEL[l.industry]} · Step {l.step} of 5
                          </div>
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            <span className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${CATEGORY_STYLE[l.insight.category]}`}>
                              {CATEGORY_LABEL[l.insight.category]}
                            </span>
                            {l.assignedTo && (
                              <span className="px-1.5 py-0.5 rounded border border-slate-200 bg-slate-50 text-[10px] font-semibold text-slate-600">
                                {l.assignedTo}
                              </span>
                            )}
                          </div>
                          {l.callbackAt && (
                            <div className={`mt-1.5 text-[10px] font-semibold ${l.callbackAt < Date.now() ? 'text-[#B91C1C]' : 'text-slate-500'}`}>
                              Callback {new Date(l.callbackAt).toLocaleString()}
                            </div>
                          )}
                        </div>
                      ))}
                      {colLeads.length === 0 && <p className="text-[11px] text-slate-400 px-1 py-2">No leads here.</p>}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
        </>
          );
        })()
      )}
    </main>
  );
}
