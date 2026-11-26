# Session lead capture — design

**Goal:** every browser session that enters identifying information (name or mobile) and does **not** complete payment should surface to the business as a lead they can follow up on — kept in sync automatically as that same session pauses, resumes, or eventually converts — on its own admin page, separate from the existing anonymous funnel view.

Scope was set directly over three rounds: (1) start from the existing explicit Pause action; (2) broadened to **every session, not just an explicit pause** — the only thing that exempts a session from becoming a lead is the customer completing payment; (3) every lead carries the **session id** telemetry already assigns, not just the proposal's `draftId`, since a session can go quiet (tab closed, navigated away) before a `draftId` even exists in some edge cases, and `draftId` alone can't be the primary key for that reason.

## Why this doesn't need a consent prompt, and doesn't contradict the existing privacy copy

The product shows two privacy claims today, and both are specifically scoped to **the AI model/agent**, not to the app's own backend: "Not sent: Aadhaar, PAN and mobile numbers (masked placeholders only)" and "Aadhaar, PAN and mobile numbers you type are never sent" are both under "what the model receives" / "form details sent *[to the agent]*". A lead capture call goes to this app's own `/api/leads` endpoint, never to Gemini/Vertex — so it does not touch either claim. Aadhaar and PAN are still never part of a lead record, regardless.

The one place that *does* need updating is a code comment, not user-facing copy: `telemetry-store.ts`'s header says telemetry carries "no personal data... never form values." That remains true of telemetry itself (unchanged); the new `leads-store.ts` is a deliberately separate store with a different, narrower purpose, documented with its own header comment explaining why it's allowed to hold a name and mobile number.

## What makes a session a lead

A session becomes (or stays) a lead the moment it has **some identifying info** (`profile.fullName` non-empty, or `profile.mobileNumber` matching `/^[6-9]\d{9}$/`) **and has not yet paid** (`payment.status !== 'succeeded'`). A session that never enters a name or mobile never becomes a lead — there's nothing to call. Once payment succeeds, that session's lead (if any) is marked `converted` and that status is terminal: nothing can move it back to `paused`/`resumed` afterward, even a stray late beacon.

**Lead record** (one row per `sessionId`):
```
{
  sessionId: string,      // primary key — same per-tab id telemetry-client.ts already assigns
  draftId?: string,       // the NXP-XXXXXXXX proposal code, once a proposal exists; used to find this
                           // row again from the resume/payment hooks, which know draftId, not sessionId
  name: string,
  mobile: string,          // '' if never given; 10 digits when present, /^[6-9]\d{9}$/
  industry: 'insurance' | 'lending',
  lang: string,
  step: number,            // furthest step reached at last capture
  status: 'paused' | 'resumed' | 'converted',
  capturedAt: number,      // last time this row was (re)written while still open (not converted)
  resumedAt?: number,
  convertedAt?: number,
}
```

## Capture points

| Trigger | Site | Behavior |
|---|---|---|
| Explicit Pause | `pauseProposal()` | Upserts by `sessionId`: name/mobile/step/industry/lang from current state, `status: 'paused'`, fresh `capturedAt`. Gated on the name-or-mobile / not-yet-paid rule above. |
| Tab closed / navigated away / refreshed (new) | New `pagehide` listener (plus a `visibilitychange`-on-hidden fallback for mobile Safari, which doesn't reliably fire `pagehide`), registered once in a `useEffect` | Same upsert as above, via `navigator.sendBeacon` so it survives the page actually unloading — this is what makes capture cover *every* session, not just ones where the customer clicks Pause. |
| Resume | `applyDraft(id)` — the one function behind every resume path (`resumeByCode`, `resumeRemote`, the "Resume it" / "Resume" buttons) | Looks up the row by `draftId`, sets `status: 'resumed'`, `resumedAt: now`. No-op if no row exists for that `draftId` (most resumes won't have one). |
| Payment succeeds | The existing `track('payment_succeeded', ...)` call site | Looks up the row by `draftId`, sets `status: 'converted'`, `convertedAt: now`. Terminal — see above. |

A session can go pause → resume → pause again → convert; the row is upserted in place each time, so the admin page always reflects the current truth rather than a stale "paused" row for someone who finished minutes later.

## Backend

Mirrors `telemetry-store.ts`'s pattern: in-memory cap + durable append-only JSONL under the same `dataDir()` convention as `telemetry-store.ts`/`vault-store.ts`, replayed on load into a `Map<sessionId, LeadRecord>` (each line is a full upsert or a status-only patch; later lines win; a patch for an unknown `sessionId`/`draftId` is simply dropped on replay). A redeploy mid-demo loses nothing, same as telemetry.

- `omni_browse/src/lib/leads-store.ts`:
  - `recordLead(input)` — full upsert, requires `sessionId`, `name`, `mobile`, `step`, `industry`, `lang`, optional `draftId`. Refuses (returns `false`, writes nothing) if neither `name` nor a valid `mobile` is present, or if the existing row for that `sessionId` is already `status: 'converted'` (still accepts an update to `draftId` on that row if it was missing, but never flips status backward). Validates `draftId` against the existing resume-code shape `/^NXP-[A-HJKMNP-Z2-9]{8}$/` when present, mobile against the existing 10-digit regex, caps name length and buffer/file size the same way `telemetry-store.ts` does.
  - `markLeadStatus(input)` — requires `draftId` and `status` of `'resumed'` or `'converted'`. Scans the (capped, demo-scale) in-memory rows for a matching `draftId` — no secondary index needed at this scale. No-op if none found, or if the matched row is already `converted`.
  - `getLeads()` — for the admin page; returns rows sorted by most recent activity (`max(capturedAt, resumedAt, convertedAt)`) descending.
- `omni_browse/src/app/api/leads/route.ts`:
  - `POST` — rate-limited via the existing `guard()`/`LIMITS` pattern, public (no admin key — nothing it writes is readable without the admin key, and only a session's own data goes in). Body shape discriminates the same way the frontend calls it: `{ sessionId, draftId?, name, mobile, step, industry, lang }` → `recordLead`; `{ draftId, status: 'resumed' | 'converted' }` → `markLeadStatus`.
  - `GET` — gated by the same `ADMIN_KEY` as `/api/telemetry` (identical 404-if-unset / 401-if-wrong-key behavior), returns `getLeads()`.

## Frontend

- `telemetry-client.ts`: export the existing local `getSessionId()` (currently private) so leads use the exact same per-tab id telemetry does — one consistent identifier across both stores.
- New `omni_browse/src/lib/leads-client.ts`, mirroring `telemetry-client.ts`'s fire-and-forget, `sendBeacon`-first style: `reportLead({ draftId?, name, mobile, step, industry, lang })` (fills in `sessionId` itself) and `markLeadStatus(draftId, status)`. Never throws into the caller.
- `InsuranceApp.tsx`:
  - `pauseProposal()` calls `reportLead(...)` with current state, under the name-or-mobile / not-yet-paid gate.
  - New `useEffect` adding the `pagehide` + hidden-`visibilitychange` listeners described above, reading current values through refs (matching the codebase's existing `*Ref` pattern, e.g. `isCoBrowsingConnectedRef`) so the listener always sees live state without re-registering on every render.
  - `applyDraft(id)` calls `markLeadStatus(id, 'resumed')`.
  - The `payment_succeeded` call site also calls `markLeadStatus(draftId, 'converted')`.
  - Also keep firing the existing-pattern anonymous `track('proposal_paused', ...)` telemetry event at the same two capture points (pause + unload) — zero backend cost, since `eventCounts` already buckets any event name generically, and gives a quick count on the existing `/admin` page without needing to open the new one.

## New page

`omni_browse/src/app/admin/leads/page.tsx` — same key-unlock UX as `/admin` (reuses the `cp_admin_key` already in `localStorage`), same dark visual theme. A table: name, mobile, product (insurance/lending), step reached (by name, like the funnel page's `STEP_NAMES`), language, status (paused/resumed/converted, color-coded), and the relevant timestamp depending on status. Sorted by most recent activity first. Polls on the same 10s interval as `/admin`.

## Explicitly out of scope

- No consent/opt-in UI — superseded by the "every session unless paid" directive; capture is automatic.
- No CRM/webhook/email integration — the admin page is the only consumer.
- No "mark as contacted" workflow state — not requested, and would need its own auth-write path; YAGNI.
- No Aadhaar/PAN anywhere in this feature, ever.
- No periodic/idle heartbeat capture while a session is actively interacting — only at pause and at the natural end-of-session (`pagehide`/hidden) moments. A session that's still open and active doesn't need re-capturing.
- No merge across two different sessions/`draftId`s for the same person (e.g. they come back in a new tab without using the resume code) — each `sessionId` is its own row, same as the rest of the app treating drafts independently.

## Testing

- Unit tests for `leads-store.ts` mirroring `telemetry-store.test.ts`'s shape: the name-or-mobile gate refuses an empty capture, `recordLead` upserts by `sessionId`, `markLeadStatus` is a no-op for an unknown `draftId`, `converted` is terminal against both further `recordLead` and `markLeadStatus` calls, disk replay reconstructs the same map.
- A Playwright e2e spec: start a proposal, enter name + mobile, pause → lead appears in `/admin/leads` as `paused`; resume → status becomes `resumed`; complete payment → status becomes `converted` and stays `converted` even if the tab is then closed.
