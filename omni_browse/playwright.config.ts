import { defineConfig } from '@playwright/test';

// End-to-end checks against a running build (the Docker image on :3000 by default):
//   BASE_URL=http://localhost:3000 pnpm e2e            Chromium
//   BROWSER=firefox pnpm e2e                           Firefox
//   BROWSER=webkit pnpm e2e                            WebKit (the Safari engine; no fake microphone, see below)
// They talk to the real Meta models, so they need the app's API key and take a few minutes.
const browser = (process.env.BROWSER || 'chromium') as 'chromium' | 'firefox' | 'webkit';

// `pnpm e2e` runs the acceptance suite only. The voice-in smoke test and the dress rehearsal run when they are
// named: `npx playwright test e2e/voice.spec.ts` or `e2e/rehearsal.spec.ts` (they launch their own Chromium).
// The engine, phone and accessibility checks run the same way: `e2e/crossbrowser.spec.ts` (any BROWSER), `e2e/mobile.spec.ts`
// (launches its own WebKit and Chromium with phone descriptors) and `e2e/a11y.spec.ts` (axe, Chromium).
// `e2e/shield.spec.ts` measures the ID privacy shield on the synthetic cards (needs the own-file image; see the spec).
// `e2e/segments.spec.ts` covers both demo segments (insurance and lending) by typing and clicking only — no
// live voice session, no live model call — so it runs in this same no-spend group.
// `e2e/leads.spec.ts` covers session lead capture (pause/resume/payment) the same way: typing and clicking
// only, no live voice session, no live model call.
// `e2e/admin.spec.ts` covers the /admin and /admin/leads pages (key-gate, cross-navigation, per-session
// step and drop-off reason) the same way: typing, clicking and direct API reads, no live voice or model call.
// The `-lending` siblings (e2e/acceptance-lending.spec.ts, voice-lending.spec.ts, rehearsal-lending.spec.ts,
// language-lending.spec.ts, speech-hi-mr-lending.spec.ts, shield-lending.spec.ts) are the lending-segment
// equivalents of the live-spend suites above: same grouping, named the same way.
const named = process.argv.join(' ');
const testMatch = /voice(-lending)?\.spec|rehearsal(-lending)?\.spec|capacity\.spec|language(-lending)?\.spec|language-switch\.spec|speech-hi-mr(-lending)?\.spec/.test(named)
  ? /(voice(-lending)?|rehearsal(-lending)?|capacity|language(-lending)?|language-switch|speech-hi-mr(-lending)?)\.spec\.ts/
  : /crossbrowser\.spec|mobile\.spec|a11y\.spec|shield(-lending)?\.spec|segments\.spec|leads\.spec|admin\.spec/.test(named)
  ? /(crossbrowser|mobile|a11y|shield(-lending)?|segments|leads|admin)\.spec\.ts/
  : /acceptance(-lending)?\.spec\.ts/;

export default defineConfig({
  testDir: './e2e',
  testMatch,
  timeout: 100_000,
  // Hard caps so a stalled run cannot keep spending live model calls: stop after 3 failures, and after 15 minutes overall
  // (a full acceptance run takes about 5; the dress rehearsal and voice runs are shorter). Named measuring specs raise it.
  maxFailures: 3,
  globalTimeout: /language\.spec|speech-hi-mr\.spec|shield\.spec|guardian-rehearsal/.test(named) ? 0 : 15 * 60_000,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['./e2e/report.ts']],
  use: {
    baseURL: process.env.BASE_URL || 'http://localhost:3000',
    browserName: browser,
    viewport: { width: 1512, height: 860 },
    permissions: browser === 'chromium' ? ['microphone'] : [],
    // WebKit has no fake-microphone switch, so a live voice session cannot start there; checks that need one skip.
    launchOptions:
      browser === 'chromium'
        ? { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }
        : browser === 'firefox'
        ? { firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true } }
        : {},
  },
});
