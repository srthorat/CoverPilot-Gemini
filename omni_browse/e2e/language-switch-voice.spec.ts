import { chromium, expect, test } from '@playwright/test';

// Demo-risk check (temporary, not part of the permanent suite): does the language-switch collision fix
// (and the separate WebRTC disconnect) behave differently under CONTINUOUS real audio (like a real demo)
// instead of language-switch.spec.ts's no-continuous-audio typed/clicked flow? Reuses voice.spec.ts's
// fake-microphone-from-WAV-file setup so a real audio track is live the whole session, the same way
// Chromium would deliver it from an actual microphone -- but with SILENCE, not a looping spoken sentence
// (an earlier attempt with voice.spec.ts's priya-sharma.wav caused a real, correct VAD barge-in every loop,
// which is expected behaviour, not a bug, but it meant the language-switch reply never got a clean run).
const WAV = '/private/tmp/claude-503/-Users-sthorat-Documents-AI-meta-hack/26a23a43-f29b-444a-bdc8-49e416380309/scratchpad/silence16.wav';
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const agentLines = async (page: any) =>
  [...(await page.evaluate(() => (document.querySelector('[role="log"]') as HTMLElement | null)?.innerText ?? '')).matchAll(/^(?:OmniCB|Integrity Guardian) ?:? ?(.+)$/gm)].map((m: any) => m[1]);

test('PROBE: language switch under continuous real-audio conditions (silent)', async () => {
  test.setTimeout(120_000);
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${WAV}`],
  });
  const ctx = await browser.newContext({ viewport: { width: 1512, height: 860 }, permissions: ['microphone'] });
  const page = await ctx.newPage();
  try {
    await page.goto(BASE);
    await page.evaluate(() => localStorage.clear());
    await page.goto(BASE);
    await page.getByRole('button', { name: /Explore insurance/ }).click();
    await page.getByRole('button', { name: /Start a new policy/ }).click();
    await page.getByRole('button', { name: /Accept and start co-browsing/ }).click();
    await expect(page.getByText(/^(OmniCB|Integrity Guardian): /)).toBeVisible({ timeout: 60_000 });
    // Let the connect-time greeting + welcome fully resolve under continuous audio before switching language.
    await page.waitForTimeout(8000);
    const before = (await agentLines(page)).length;
    await page.getByRole('button', { name: 'हिंदी' }).first().click();
    await expect
      .poll(async () => (await agentLines(page)).slice(before).join('\n'), { timeout: 45_000 })
      .toMatch(/चरण (1|एक)/);
    console.log('LANGUAGE SWITCH REPLY:', (await agentLines(page)).slice(before).join(' | '));
  } finally {
    await browser.close();
  }
});
