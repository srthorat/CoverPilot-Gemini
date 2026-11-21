# Velox UI Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Re-skin every screen of the CoverPilot web app (`omni_browse/src/app/InsuranceApp.tsx`, `globals.css`, `layout.tsx`) in the "Velox AI" design language shown in `/Users/sthorat/Documents/AI/meta-hack/CoverPilot Mockups (standalone).html`, without changing any behavior, state, test id, or element id.

**Architecture:** The mockup is a single visual language applied consistently to the app's existing structure (header, live-session status bar, mode tabs, step breadcrumb, wizard steps 1-5, the two home-screen paths, and the Integrity Guardian review screen). This is a pure visual re-skin: swap color tokens, swap/add fonts, change border-radius and layout chrome on specific components — no new routes, no new state, no new components beyond what's needed to express the new look. Work proceeds component-by-component (shared chrome first, so every step screen inherits it for free), verified visually against saved mockup screenshots after each task.

**Tech Stack:** Next.js 16 (App Router), Tailwind CSS v4 (CSS-first, `@import "tailwindcss"` in `globals.css`, no `tailwind.config.*`), `next/font/google` for font loading, Playwright for visual verification (already installed as `@playwright/test`).

## Reference material

- Mockup source: `/Users/sthorat/Documents/AI/meta-hack/CoverPilot Mockups (standalone).html` (a self-unpacking "bundler" HTML — do not read it as plain text; render it with Playwright and screenshot it, or use the saved crops below).
- Saved reference screenshots (already captured this session, re-usable for every task's visual-verify step — kept inside this repo, not in meta-hack, which stays untouched):
  - `docs/plans/velox-reference/.mockup-1a-small.png` — Home (choose a path)
  - `docs/plans/velox-reference/.mockup-1c-small.png` — Step 1, live co-browse session (full app chrome: header, status bar, tabs, breadcrumb, form, sidebar)
  - `docs/plans/velox-reference/.mockup-1d-small.png` — Step 2, cover & riders (tier cards, rider grid)
  - `docs/plans/velox-reference/.mockup-1g-small.png` — Step 5, schedule & issuance
  - `docs/plans/velox-reference/.mockup-1j-small.png` — Integrity Guardian, review results
  - These are top-viewport crops only (artboards run taller than 1000px); if a task needs a screen's lower portion, re-render the mockup and scroll/clip — see "Re-capturing a mockup screenshot" below.
- If these files are gone when you start a task, re-generate with Playwright (`chromium.launch()`, `page.goto('file://' + path)`, `page.waitForTimeout(2500)` to let the canvas runtime finish streaming in content, then `page.screenshot()`). The 10 artboards are labelled `1a` through `1j` inside the page; locate a label's container by finding the leaf text node matching the label, then walking up parents until `getBoundingClientRect().width > 900`.

## Global Constraints

- **Scope:** `coverpilot-gemini` repo only (`/Users/sthorat/Documents/AI/coverpilot-gemini`). Never touch `/Users/sthorat/Documents/AI/meta-hack` — it is a frozen hackathon submission.
- **No remote exists for this repo.** Commit locally after every task; never push (there is nothing to push to).
- **No Claude attribution** in any commit message (user's standing preference — no `Co-Authored-By` lines, no mentions of Claude/AI authorship).
- **Never change behavior.** Every `data-testid`, every `id="field-…"` / `id="card-…"` / `id="step-tab-…"` element id, every ARIA `role`, and every piece of visible copy text stays exactly as it is. These are read by `e2e/*.spec.ts` and by `glideAgentCursorToElement`'s `document.getElementById` lookups in the same file — renaming or removing one silently breaks the cursor-sync feature and the acceptance suite. Only `className` (and, where noted, wrapping markup purely for visual grouping) changes.
- **Verify after every task:** `cd omni_browse && npx tsc --noEmit` must be clean, and `npm run test:unit` must still be 135/135 (this suite doesn't touch rendering, so it mainly guards against accidental logic edits while re-skinning).
- **Visual-verify after every task:** run the local dev stack (`PORT=3004 AGENT_PORT=7860 ./run-local.sh` from the repo root, or just restart the already-running one — check `lsof -i :3004` first) and screenshot the affected screen with Playwright, comparing by eye against the matching mockup crop above. Don't just trust that classes compiled — look at the pixels.
- **Full regression pass only at the very end** (Task 11): the Playwright acceptance suite is slow and model-call-driven; don't run it after every task.

### Design tokens (from the mockup — exact values)

| Token | Old value | New value | Notes |
|---|---|---|---|
| `--primary-nx` (brand/CTA accent) | `#582be8` | `#DA291C` | Velox red. Replaces every bare `#582be8` and every `bg-purple-*`/`text-purple-*`/`border-purple-*` class used as a **brand accent or primary action** (buttons, active tab underline, active pill, links, price highlights). |
| `--primary-nx-hover` | `#481dd4` | `#B91C1C` | Darker red, same role as before (hover/active state of the above). |
| `--primary-nx-dark` | `#1e104f` | *(retired — see "ink" below)* | The old dark-purple was used for both deep-accent and dark-panel purposes; the mockup only uses ink for dark panels, so this token's dark-panel role is replaced by `#0f172a` and it has no accent role anymore. |
| `--ink` (new token) | — | `#0f172a` | Already the existing `--text-main` value — add as an explicit alias `--ink: var(--text-main)` so dark-panel code reads clearly. Used for: dark cards/panels (Guardian home card, live-session status bar, agent chat/voice sidebar panel, language-switcher pill container), and the logo tile. |
| `--accent-green` | `#059669` | `#059669` (unchanged) | Still used for savings figures, "non-smoker" hints, success/active states. Matches the mockup (green "Listening" pill, green tax-saving text). |
| `--bg-slate`, `--border-subtle`, `--text-main` | unchanged | unchanged | The mockup's light-mode surfaces (white cards, slate borders, ink body text) already match the current values — no change needed. |

**Semantic re-mapping for existing `purple-*` Tailwind utility classes** (315 occurrences across `InsuranceApp.tsx` — do **not** blind-replace; classify each by what it represents, using this rule):

1. **Brand accent / primary action** (buttons like "Grant Control", active language pill, active tab underline, price text, link text) → the red tokens above. In Tailwind arbitrary-value form: `bg-[#582be8]` → `bg-[#DA291C]`, `hover:bg-[#481dd4]` → `hover:bg-[#B91C1C]`.
2. **Dark panel surface** (status bar gradient `from-[#180d40] via-[#24135e] to-[#180d40]`, `bg-purple-950`/`900`/`800` used as a background on a dark panel, `text-purple-200`/`300`/`400` used as *text on that dark background*) → flatten to solid ink: background → `bg-[#0f172a]` (no gradient — the mockup's dark panels are flat, not gradients), text → `text-white` (headline-weight text on dark) or `text-slate-300`/`text-slate-400` (secondary text on dark, matching the mockup's muted labels).
3. **Neutral dark-chrome pill with no particular semantic color** (e.g. "Control: OmniCB Agent", "Pause sharing" — currently purple only because purple was the only accent color available) → neutral: `bg-white/10 hover:bg-white/20 text-white border-white/20` (a translucent white pill reads correctly on the new solid-ink status bar, matching the mockup's "Control: OmniCB Agent" / "Pause sharing" pills).
4. **Anything already semantically red, green, or amber** (Listening = red, privacy shield active = green, mismatch = red, worth-querying = amber) is **already correct** — leave those `red-*`/`emerald-*`/`amber-*` classes alone. Don't touch non-purple colors anywhere in this file unless a task below explicitly says to.

If a given occurrence doesn't obviously fit one of 1-3, default to bucket 3 (neutral ink/white-on-dark) rather than inventing a new color — the mockup has exactly three chrome colors (ink, white/slate, red) plus the pre-existing semantic red/green/amber.

### Fonts

- Inter is already wired (`omni_browse/src/app/layout.tsx:2,6`, CSS var `--font-inter`, applied via `body { font-family: var(--font-inter), ... }` in `globals.css:17`). No change needed for body/heading text.
- Add **JetBrains Mono** the same way, for: proposal IDs (`NXP-4XHJGZPD`), timestamps in chat, uppercase micro-labels like "STEP 1 OF 5" / "CO-BROWSING AGENT" / "PREMIUM SUMMARY", and masked-identity chip text (`Aadhaar •••• •••• 4821`). These already mostly use `font-mono` in a few places (e.g. the proposal-id span at `InsuranceApp.tsx:3464` has `font-mono`) which currently falls back to the browser's generic monospace — swapping in an explicit JetBrains Mono var makes that consistent and matches the mockup's stated typography ("Inter + JetBrains Mono").

---

### Task 1: Design tokens — fonts and CSS variables

**Files:**
- Modify: `omni_browse/src/app/layout.tsx:1-25`
- Modify: `omni_browse/src/app/globals.css:1-20`

**Interfaces:**
- Produces: CSS var `--font-jetbrains-mono` (consumed by every later task that needs a mono label), updated `--primary-nx`/`--primary-nx-hover` values and new `--ink` alias (consumed by every later task's color choices).

- [ ] **Step 1: Add the JetBrains Mono font loader**

In `omni_browse/src/app/layout.tsx`, change:

```ts
import { Inter } from 'next/font/google';
```
to
```ts
import { Inter, JetBrains_Mono } from 'next/font/google';
```

and after the existing `const inter = ...` line, add:

```ts
const jetbrainsMono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-jetbrains-mono', display: 'swap' });
```

Then change the `<html>` tag's className from:
```tsx
<html lang="en" className={`h-full ${inter.variable}`}>
```
to:
```tsx
<html lang="en" className={`h-full ${inter.variable} ${jetbrainsMono.variable}`}>
```

- [ ] **Step 2: Update the CSS tokens in `globals.css`**

Replace the existing `:root` block (currently lines 3-10):

```css
:root {
  --primary-nx: #582be8;
  --primary-nx-hover: #481dd4;
  --primary-nx-dark: #1e104f;
  --accent-green: #059669;
  --bg-slate: #f8fafc;
  --border-subtle: #e2e8f0;
  --text-main: #0f172a;
}
```

with:

```css
:root {
  --primary-nx: #DA291C;
  --primary-nx-hover: #B91C1C;
  --ink: #0f172a;
  --accent-green: #059669;
  --bg-slate: #f8fafc;
  --border-subtle: #e2e8f0;
  --text-main: #0f172a;
  --font-mono-labels: var(--font-jetbrains-mono), ui-monospace, "SFMono-Regular", Menlo, monospace;
}
```

(The `--primary-nx-dark` token is deliberately dropped — grep for it after this step to make sure nothing still reads it: `grep -rn "primary-nx-dark" omni_browse/src` should return nothing once Task 2 onward replace its few call sites. If it still has references at this point, that's expected — later tasks remove them. Don't let that grep block this step.)

- [ ] **Step 3: Verify fonts load and nothing broke**

Run: `cd omni_browse && npx tsc --noEmit` — expect clean (no output, exit 0).

Start (or confirm already running) the dev stack: `PORT=3004 AGENT_PORT=7860 ./run-local.sh` from the repo root (background it; check `lsof -i :3004` first — if something's already listening, leave it, Next.js dev HMR will pick up the change).

Verify the font actually loads, using a throwaway Playwright script (pattern used earlier this session — write it inside `omni_browse/`, e.g. `.tmp-font-check.mjs`, so `@playwright/test` resolves, then delete it immediately after):

```js
import { chromium } from '@playwright/test';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('http://localhost:3004', { waitUntil: 'load' });
const fontVar = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--font-jetbrains-mono'));
console.log({ fontVar });
await browser.close();
```

Expected: `fontVar` is non-empty (something like `'__JetBrains_Mono_xxxxxx', '__JetBrains_Mono_Fallback_xxxxxx'`).

- [ ] **Step 4: Commit**

```bash
cd /Users/sthorat/Documents/AI/coverpilot-gemini
git add omni_browse/src/app/layout.tsx omni_browse/src/app/globals.css
git commit -m "web: Velox design tokens - red/ink palette vars, JetBrains Mono font"
```

---

### Task 2: App header — logo, brand pill, language switcher, utility buttons

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx:3403-3530` (exact end line may drift slightly; the block runs from the `{/* 2. Main NexaSure Header */}` comment to the closing `</header>` — grep `Main NexaSure Header` and `</header>` to confirm current bounds before editing)

**Interfaces:**
- Consumes: `--primary-nx`/`--primary-nx-hover`/`--ink` from Task 1.
- Produces: nothing new consumed by later tasks — this is a leaf visual change.

- [ ] **Step 1: Brand pill next to "NexaSure"**

At `InsuranceApp.tsx:3412`, change:
```tsx
<span className="text-xs font-bold px-2 py-0.5 rounded-lg bg-purple-50 text-[#582be8] border border-purple-200">
```
to:
```tsx
<span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-50 text-[#DA291C] border border-red-200">
```
(mockup shows this as a small red pill, not a square-ish badge — hence `rounded-lg` → `rounded-full`).

- [ ] **Step 2: Language switcher becomes a dark pill cluster**

At `InsuranceApp.tsx:3421`, the container:
```tsx
<div className="flex items-center gap-0.5 bg-slate-100 p-0.5 rounded-lg border border-slate-200">
```
becomes:
```tsx
<div className="flex items-center gap-0.5 bg-[#0f172a] p-0.5 rounded-full">
```
And the button inside (line ~3426-3428):
```tsx
className={`px-2 py-1 rounded text-[11px] font-bold transition-all ${
  selectedLanguage === l ? 'bg-[#582be8] text-white' : 'text-slate-600 hover:text-slate-900'
}`}
```
becomes:
```tsx
className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition-all ${
  selectedLanguage === l ? 'bg-white text-[#0f172a]' : 'text-white/70 hover:text-white'
}`}
```

- [ ] **Step 3: Utility pill buttons (Test audio / Policy Evidence / Terms & Conditions / Pause / Resume / Audit Certificate)**

These (around lines 3435-3500) currently share the pattern:
```tsx
className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors border border-slate-200"
```
Change `rounded-lg` → `rounded-full` on every one of these (the mockup renders all of them as pills, not rounded rectangles). Leave the colors as-is — the mockup keeps these neutral white/slate, only the shape changes. There are 5-6 of these in the header; use a find-and-replace across just this header block (don't touch identical-looking strings elsewhere in the file that belong to other tasks).

- [ ] **Step 4: Proposal-id mono badge**

At `InsuranceApp.tsx:3464`:
```tsx
className="hidden xl:inline-flex items-center px-2 py-1 rounded-lg bg-slate-100 text-slate-600 text-[11px] font-mono border border-slate-200"
```
becomes:
```tsx
className="hidden xl:inline-flex items-center px-2 py-1 rounded-full bg-slate-100 text-slate-600 text-[11px] border border-slate-200"
style={{ fontFamily: 'var(--font-mono-labels)' }}
```
(explicit `style` rather than a Tailwind class here since there's no `font-mono-labels` Tailwind utility registered — inline `style` referencing the CSS var from Task 1 is simplest and matches how this codebase already uses CSS vars directly in a couple of places.)

- [ ] **Step 5: Visual verify**

Screenshot the header region at `http://localhost:3004` with Playwright (viewport 1440x200, clip to the header's bounding box) and compare by eye against `docs/plans/velox-reference/.mockup-1c-small.png`'s top strip (same screen, has the full header).

- [ ] **Step 6: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox header - red brand pill, dark pill language switcher, pill utility buttons"
```

---

### Task 3: Home screen — two path cards

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx:3340-3400` (grep `Start a new policy` and `Independent reviewer · Integrity Guardian` to confirm current bounds — this region holds both path cards)

**Interfaces:**
- Consumes: red/ink tokens from Task 1.

- [ ] **Step 1: Read the current block**

`grep -n "Start a new policy\|Review a policy\|Independent reviewer" omni_browse/src/app/InsuranceApp.tsx` and read ~40 lines around each hit to see the two cards' full current markup (left card: light, "Start a new policy" / "Co-browse my application →"; right card: likely already has some dark styling since it's the Guardian path — check whether it's already `bg-[#1e104f]`-ish dark or still light).

- [ ] **Step 2: Apply the split treatment**

Per the mockup (`.mockup-1a-small.png`): left card stays **light** (`bg-white`, border `border-slate-200`, small red diamond/dot icon, uppercase gray-500 mono-ish label "CO-BROWSING AGENT", bold ink heading, red link text for the CTA e.g. `text-[#DA291C]` replacing the current `text-[#582be8]` at line 3367). Right card becomes **dark ink** (`bg-[#0f172a]`, no border, white diamond/dot icon, white uppercase label, white bold heading, `text-slate-300` description, white/red CTA link).

Apply using the same `#582be8` → `#DA291C` substitution for any brand-accent text/icon color in this block, and change the right card's background/text classes to the dark-ink treatment described above (exact current classes depend on what Step 1 finds — there is no gradient to flatten here if it's not already dark; if it's currently a light card like the left one, change its `bg-white`/`border-slate-*`/text-color classes to `bg-[#0f172a]`/no-border/`text-white`+`text-slate-300` equivalents).

- [ ] **Step 3: Visual verify** against `.mockup-1a-small.png`.

- [ ] **Step 4: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox home screen - light co-browse card, dark Guardian card"
```

---

### Task 4: Live-session status bar

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx:3643-3757` (the `{/* Co-Browsing Status Bar */}` block)

**Interfaces:**
- Consumes: the semantic re-mapping rule from Task 1's token table.

- [ ] **Step 1: Flatten the gradient to solid ink**

Line 3645:
```tsx
<div className={`shrink-0 bg-gradient-to-r from-[#180d40] via-[#24135e] to-[#180d40] text-white px-4 lg:px-6 py-1.5 border-b border-purple-800/40 transition-all ${
```
becomes:
```tsx
<div className={`shrink-0 bg-[#0f172a] text-white px-4 lg:px-6 py-1.5 border-b border-white/10 transition-all ${
```

- [ ] **Step 2: Remap each pill/badge per the Task 1 bucket rule**

- Line 3663-3664 (`text-purple-400` separator, `text-purple-200` telemetry text) → `text-white/30` and `text-slate-300` respectively (bucket 2: text on dark panel).
- Line 3676-3691 (voice listen/speak toggle): the `isSpeaking` branch currently `bg-purple-950 text-purple-200 border-purple-400 ring-2 ring-purple-400/50` → this is bucket 3 (neutral state with no real semantic color in the new 3-color system); change to `bg-white/10 text-slate-200 border-white/20 ring-2 ring-white/20`. Leave the `isListeningVoice` (red) and else (emerald) branches untouched — they're already correct per bucket 4. Same for the dot span at line 3685: `bg-purple-400 animate-ping` → `bg-slate-300 animate-ping`.
- Line 3708-3715 (Screen Control Status Pill): `bg-purple-900/80 text-purple-200 border-purple-400/50` → bucket 3 neutral: `bg-white/10 text-white border-white/20`.
- Line 3718-3723 (Pause/Resume Button): `bg-purple-900/60 hover:bg-purple-800 text-purple-200 border-purple-500/30` → bucket 3 neutral: `bg-white/10 hover:bg-white/20 text-white border-white/20`.
- Line 3736-3743 (Grant Control button, the `else` branch of the grant/revoke toggle): `bg-[#582be8] hover:bg-[#481dd4] ... border-purple-400/40` → bucket 1 brand accent: `bg-[#DA291C] hover:bg-[#B91C1C] ... border-red-400/40`.
- Leave the Revoke Control button (line 3727-3734, already `bg-red-600/90`) and Disconnect button (line 3746-3752, already `bg-red-700`) untouched.

- [ ] **Step 3: Visual verify** against `.mockup-1c-small.png`'s status bar strip (the dark bar just under the header).

- [ ] **Step 4: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox live-session status bar - solid ink panel, neutral/red pill remap"
```

---

### Task 5: Mode tabs and step breadcrumb

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx` around line 3760 (`role="tablist"` block) and the step-breadcrumb block immediately after it (grep `step-tab-` to find the breadcrumb's numbered-circle markup — do **not** rename these ids, `goToStep`/`glideAgentCursorToElement` depend on `step-tab-{n}` existing exactly as-is).

**Interfaces:**
- Consumes: red/ink tokens.

- [ ] **Step 1: Read the current tabs + breadcrumb markup**

`grep -n 'role="tablist"' -A 60 omni_browse/src/app/InsuranceApp.tsx | head -90` to see both the tab buttons and the breadcrumb that follows, with current classes.

- [ ] **Step 2: Tabs**

Active tab (the one matching current `mode`) should get a red bottom-border/underline and red text (replacing whatever purple/slate active-state classes are currently there); inactive tab stays `text-slate-500` or similar neutral. Keep `role="tab"`, `aria-selected`, and every `id`/`data-testid` exactly as found — only touch the `className` string's color classes.

- [ ] **Step 3: Breadcrumb**

Per `.mockup-1c-small.png` / `.mockup-1d-small.png`: the current step's numbered circle is solid red (`bg-[#DA291C] text-white`), completed steps show a green checkmark circle (`bg-emerald-600 text-white` or similar — check what's already there for the "done" state, it may already be emerald/green and just need the purple **current**-step color swapped to red), and upcoming steps are a plain outlined circle (`bg-white border-slate-300 text-slate-500`). Swap only the "current step" color from purple to red; leave any already-green "done" state and already-neutral "upcoming" state alone.

- [ ] **Step 4: Visual verify** against `.mockup-1c-small.png` (tabs) and `.mockup-1d-small.png` (breadcrumb showing one completed + one current step, for contrast).

- [ ] **Step 5: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox mode tabs and step breadcrumb - red active state"
```

---

### Task 6: Sidebar — Premium Summary card and agent chat/voice panel

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx` around line 5724 (Premium Summary) and line 5860+ (agent chat panel header, through to wherever that panel's closing tag is — grep `Premium Summary` and `OmniCB Co-Browse` / `data-agent-role` to find exact bounds)

**Interfaces:**
- Consumes: red/ink tokens, `--font-mono-labels` from Task 1.
- This sidebar renders on every wizard step and on the Guardian screen (same component, conditionally labeled) — doing it once here covers Tasks 7-10's screens for free.

- [ ] **Step 1: Premium Summary card**

Stays a **light** card (white bg, per the mockup) — just update: the price text color (likely currently purple/brand-colored) to `text-[#DA291C]` or keep `text-[#0f172a]` if the mockup shows it in ink rather than red (check `.mockup-1c-small.png`: "₹1,050 /month" renders in **dark ink, bold**, not red — so if the current code colors this purple, change it to `text-[#0f172a]`, not red). The "Breakdown ▸" link and "est. tax saving" green text: leave the green as-is (already correct), change only the "Breakdown" link color if it's currently purple (`text-[#582be8]` → `text-[#0f172a]` or `text-slate-600`, matching the mockup's muted-ink link style, not red — red is reserved for primary CTAs, not every link).

- [ ] **Step 2: Agent chat/voice panel becomes a dark ink panel**

Per `.mockup-1c-small.png`'s right-side "OmniCB Co-Browse" panel: this whole panel is **solid ink** (`bg-[#0f172a]`), not the light card it may currently be (or if it's already dark purple, flatten to `bg-[#0f172a]` same as Task 4's status bar). Within it:
- The big "Listening hands-free · click to stop" button is a solid **red** pill (`bg-[#DA291C] hover:bg-[#B91C1C] text-white rounded-full`).
- "Disconnect" stays red (already correct if it matches Task 4's Disconnect styling — reuse the same classes for consistency).
- Chat bubbles: the agent's own messages render as light/white text on the dark panel (no bubble background, or a very subtle `bg-white/5` bubble); the "YOU" (customer) message renders in a distinct bubble — per the mockup it's a darker/bordered bubble, e.g. `bg-white/10 border border-white/10 rounded-xl`, right-aligned. If the current code uses purple for either role's bubble, remap: agent role → transparent/white-on-ink (bucket 2), "you" role → neutral `bg-white/10` (bucket 3), not red (red is not used for chat bubbles anywhere in the mockup).
- "Session controls" row and "MIC" level bar: these are small mono-uppercase labels — apply `style={{ fontFamily: 'var(--font-mono-labels)' }}` to the label text (e.g. "OMNICB AGENT", "YOU", timestamps), matching Task 2 Step 4's pattern.
- Avatar badge (the small square showing "08" or "IG" or similar): red bg for Guardian avatar (`bg-[#DA291C]`), keep OmniCB's avatar whatever neutral/red treatment matches `.mockup-1j-small.png`'s "IG" badge (red square, white bold text) vs `.mockup-1c-small.png`'s "08" badge (also appears dark/red-accented — use red for both, they're the same component with different `mode`).

- [ ] **Step 3: Visual verify** against `.mockup-1c-small.png`'s right sidebar, and `.mockup-1j-small.png`'s right sidebar (same component, `mode === 'guardian'`, confirms the avatar/label text swap works without a style regression).

- [ ] **Step 4: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox sidebar - ink agent panel, red listening CTA, mono labels"
```

---

### Task 7: Wizard step shell — form fields, segmented toggles, sample-document panel, identity chips

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx` — this styling is shared by steps 1, 3, and 4 (Profile & eligibility / Nominee & MWPA / Medical declarations), which all use the same field/toggle/panel components. Locate via `grep -n "Hear guidance\|Read a sample document\|Identity records" omni_browse/src/app/InsuranceApp.tsx`.

**Interfaces:**
- Consumes: red/ink tokens, `--font-mono-labels`.

- [ ] **Step 1: "STEP N OF 5" label and step heading**

Find the small uppercase "STEP 1 OF 5"-style label (grep `STEP.*OF 5` or similar — it's likely built from a template string, not literal text, so grep for the surrounding className instead, e.g. search for `uppercase` near the step heading). Per the mockup this label is **red**, bold, uppercase, small. If it's currently purple or slate, change its color class to `text-[#DA291C]`.

- [ ] **Step 2: "Hear guidance" links**

These small links next to field labels (grep `Hear guidance`) are red in the mockup. If currently purple (`text-[#582be8]` or `text-purple-*`), change to `text-[#DA291C]`.

- [ ] **Step 3: Segmented toggle pairs (Gender, Tobacco/smoking, etc.)**

These are two-button pill groups where the selected option is solid-dark and the other is outlined-white. Per the mockup (`.mockup-1c-small.png`'s Gender/Tobacco rows): selected = `bg-[#0f172a] text-white`, unselected = `bg-white border border-slate-300 text-slate-700`. If currently using purple for the selected state, change to ink (`#0f172a`), **not** red — these are simple binary choices, not primary CTAs, and the mockup renders them in ink, not red.

- [ ] **Step 4: "Read a sample document" panel**

The "Original stays in your browser" pill badge and the three document-chip buttons ("Sample PAN card" etc.): per the mockup these are plain white pill buttons with slate borders (`rounded-full bg-white border border-slate-300 text-slate-700`) — if currently `rounded-lg`/`rounded-xl`, change to `rounded-full`. No color change needed if these are already neutral.

- [ ] **Step 5: Identity records chip row**

The masked-value chips (`Aadhaar •••• •••• 4821` etc.) and the green "Masked by OmniCB Agent" pill: make the chips `rounded-full` (pill, not rounded-rect) with mono font (`style={{ fontFamily: 'var(--font-mono-labels)' }}`) for the masked-value text specifically (not the "Aadhaar"/"PAN"/"Mobile" labels, which stay in Inter). Leave the green "Masked by..." pill's color as-is (already correct green).

- [ ] **Step 6: Primary CTA button ("Continue to step N")**

Find this button's current classes (likely already `bg-[#582be8] hover:bg-[#481dd4]` given it's the main CTA) and change to `bg-[#DA291C] hover:bg-[#B91C1C] rounded-full` (mockup shows it as a full pill, confirm current `rounded-*` value and widen to `rounded-full` if it's `rounded-lg`/`rounded-xl`).

- [ ] **Step 7: Visual verify** against `.mockup-1c-small.png` (covers step 1's version of this shared shell).

- [ ] **Step 8: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox wizard step shell - red labels/CTA, ink toggles, pill chips"
```

---

### Task 8: Step 2 — tier-selection cards and rider grid

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx` around lines 4548-4820 (tier cards and rider checkboxes — these line numbers are from this session's earlier `cursor-pointer` grep; re-grep `cover-tier-\|card-critical-illness\|card-accidental-death` to confirm current bounds before editing, since Tasks 2-7 may have shifted line numbers).

**Interfaces:**
- Consumes: red/ink tokens.

- [ ] **Step 1: Tier cards**

Three cards (₹1.00 crore / ₹1.50 crore / ₹2.00 crore in the mockup, actual tiers come from app state). The non-recommended cards are plain white with a slate border. The **recommended** card gets a red-tinted background and red border, plus a small red "RECOMMENDED" badge pill above it. If the current code has a "recommended" visual state at all, remap its accent color to red (`border-red-300 bg-red-50`, badge `bg-[#DA291C] text-white rounded-full`); if there's no recommended-tier concept in the current code, skip this sub-step (don't invent new state — this plan only re-skins existing UI).

- [ ] **Step 2: Rider checkbox cards**

2-column grid of checkbox + label + price (`+₹149/mo` etc.) + description. Per the mockup, selected riders get a subtle highlight (light red/ink border or background — check `.mockup-1d-small.png` for the exact selected-state look; since no rider is selected in that screenshot, use judgment consistent with the rest of the palette: selected = `border-[#0f172a] bg-slate-50`, matching the ink-for-selection pattern from Task 7's segmented toggles, not red — red stays reserved for the price text itself, e.g. `text-[#DA291C]` for `+₹149/mo` if not already that color).

- [ ] **Step 3: "OPTIONAL RIDERS · CLICK TO ADD" label and "Hear rider advice" link**

Same treatment as Task 7 Step 1/2 — red for the "Hear..." link, and this section's uppercase label can stay neutral slate (check the mockup: it renders in gray, not red, for this particular label — only the bigger "STEP N OF 5" label is red).

- [ ] **Step 4: Visual verify** against `.mockup-1d-small.png`.

- [ ] **Step 5: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox step 2 - tier cards and rider grid"
```

---

### Task 9: Step 5 — schedule and payment card

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx` around lines 5300-5700 (grep `card-esign\|card-payment\|payment.mode` to confirm current bounds).

**Interfaces:**
- Consumes: red/ink tokens.

- [ ] **Step 1: Payment mode selector buttons**

Grep `payment.mode === m` (around line 5629 from this session's earlier exploration). Selected mode is currently likely `bg-[#582be8] border-[#582be8] text-white` — change to `bg-[#DA291C] border-[#DA291C] text-white`.

- [ ] **Step 2: Primary action buttons (pay/sign CTAs)**

Grep `rounded-xl bg-emerald-700` (the pay button, around line 5641) and the e-sign CTA (around line 5680, `bg-[#582be8] hover:bg-[#481dd4]`). Leave the emerald "pay" button as-is (already a distinct semantic color, matches the mockup's green "issued" state). Change the e-sign/primary CTA from purple to red per the brand-accent rule.

- [ ] **Step 3: "NexaSure Policy Issued Successfully!" success state**

Grep `NexaSure Policy Issued Successfully` (around line 5518) — this is already emerald/green (`text-emerald-950`), leave it alone; it's semantically correct and matches the mockup's green success treatment.

- [ ] **Step 4: Visual verify** against `.mockup-1g-small.png` (unsigned state).

- [ ] **Step 5: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox step 5 - red payment/e-sign CTAs"
```

---

### Task 10: Integrity Guardian — document and findings panel

**Files:**
- Modify: `omni_browse/src/app/InsuranceApp.tsx` — locate via `grep -n "Choose a PDF\|My proposed policy (draft)\|Review again\|Walk me through it by voice"` for the document-selection toolbar, and search near there for the findings-list rendering (severity-colored cards with "Fix in application" links — the exact variable/function names weren't located during planning; read ~150 lines around the document-toolbar match to find them).

**Interfaces:**
- Consumes: red/ink tokens.

- [ ] **Step 1: Document toolbar pills**

"Choose a PDF", "My proposed policy (draft)", "Sample issues", "Sample policy" — per `.mockup-1j-small.png` these are white/slate pills with the active one filled dark ink (`bg-[#0f172a] text-white`), matching the segmented-toggle pattern from Task 7. If currently purple for the active state, remap to ink, not red (this is a selection control, not a primary CTA).

- [ ] **Step 2: "Review again" / "Walk me through it by voice" buttons**

Per the mockup, "Review again" is a solid red pill (primary action) and "Walk me through it by voice" is an outlined white pill (secondary). Apply the same red/neutral split used everywhere else in this plan.

- [ ] **Step 3: Findings cards**

Each finding is a small card with a colored left-border/label: "POSSIBLE MISMATCH" in red, "WORTH QUERYING" in amber. If these severities already render in red/amber in the current code, leave them — this is already-correct semantic color (bucket 4 from Task 1). Only change anything here if it's currently using purple for a severity that should be red/amber per the mockup.

- [ ] **Step 4: "Fix in application →" links**

Per the mockup these render in red. If currently purple, change to `text-[#DA291C]`.

- [ ] **Step 5: Visual verify** against `.mockup-1j-small.png`.

- [ ] **Step 6: Commit**

```bash
git add omni_browse/src/app/InsuranceApp.tsx
git commit -m "web: Velox Integrity Guardian - document toolbar and findings panel"
```

---

### Task 11: Final verification sweep

**Files:** none (verification only)

- [ ] **Step 1: Confirm no stray old-brand references remain**

```bash
cd omni_browse
grep -rn "#582be8\|#481dd4\|#1e104f\|purple-[0-9]" src/app/InsuranceApp.tsx
```
Expected: no output. If anything remains, go back and classify/replace it per the Task 1 rule (it was missed by one of Tasks 2-10's region scope).

- [ ] **Step 2: Full type-check and unit tests**

```bash
npx tsc --noEmit
npm run test:unit
```
Expected: clean / 135+ passing.

- [ ] **Step 3: Full local acceptance suite**

From the repo root, with the local stack running (`./run-local.sh`):
```bash
cd omni_browse
BASE_URL=http://localhost:3004 npx playwright test e2e/acceptance.spec.ts --max-failures=0
```
Expected: all tests pass — this is the first point where behavioral regressions from an accidentally-changed `id`/`data-testid`/role during the re-skin would surface. If anything fails, diff it against Task-by-task commits to find which one touched that element, and fix the regression there (don't patch around it in the test).

- [ ] **Step 4: Side-by-side screenshot comparison**

Screenshot all 10 real app states (Home, each wizard step 1-5, Guardian loaded/results) at `http://localhost:3004` and eyeball each one next to its mockup artboard (re-render the mockup HTML per "Re-capturing a mockup screenshot" in the Reference material section above if the earlier saved crops were deleted). This is a final whole-app gut-check, not a pixel-diff tool — look for anything that reads as obviously wrong (wrong font, leftover purple, a non-pill button that should be a pill, dark text on a dark panel).

- [ ] **Step 5: Final commit (if Step 4 found fixes)**

```bash
git add omni_browse/src/app/InsuranceApp.tsx omni_browse/src/app/globals.css
git commit -m "web: Velox redesign - final visual-sweep fixes"
```

If Step 4 found nothing to fix, there's nothing to commit here — the plan is complete as of Task 10's commit.

---

## Self-Review

**Spec coverage:** all 10 mockup artboards map to a task: Home → Task 3; Step 1 before/live session → Tasks 2, 4, 5, 7 (shared shell + chrome, used by both artboards); Step 2 → Task 8; Step 3 (nominee) and Step 4 (medical) → Task 7 (shared shell, same components as step 1); Step 5 unsigned/signed → Task 9; Guardian loaded/results → Task 10. Fonts and color tokens → Task 1. Sidebar (present on every screen) → Task 6. Full regression → Task 11.

**Placeholder scan:** every task gives exact file regions (with a grep command to re-confirm exact lines, since earlier tasks shift later line numbers), exact current class strings where they were directly read during planning, and exact new class strings / hex values. Where an exact current class string wasn't read during planning (Tasks 3, 5, 8, 9, 10's less-central sub-steps), the step says exactly what to grep for and what rule to apply — not "handle appropriately."

**Type consistency:** the only new identifier introduced across all tasks is the CSS var `--font-mono-labels` (defined in Task 1 Step 2, consumed identically in Task 2 Step 4, Task 6 Step 2, and Task 7 Step 5) and the font-loader var `--font-jetbrains-mono` (defined in Task 1 Step 1, consumed only by Task 1 Step 2's `--font-mono-labels` definition). No function signatures change anywhere in this plan — it is CSS/JSX class and font changes only.
