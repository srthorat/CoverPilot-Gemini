import { getSessionId } from './telemetry-client.ts';
import { maskIdentityNumbers } from './mask-text.ts';

// Client side of session transcripts: fire-and-forget, same style as telemetry-client.ts's track(). Masks
// identity numbers in the browser before sending, same as the OCR path (mask-text.ts) — so the one thing
// this project has always kept off the server (ID/mobile/PAN/account numbers) stays off the server here
// too, even though the surrounding sentence now does leave the browser. The server masks again in case a
// future caller forgets to (transcript-store.ts), but this call site should never rely on that.

const MAX_TEXT_CHARS = 500;

// Chat bubble text already carries its own speaker cue baked in ("OmniCB: ...", "Integrity Guardian: ...",
// a dev-only "[You]: ..." / "[You • label]: ...", or a quoted ' You: "..."' for a typed/spoken question,
// leading space and all per userBubbleText's production-branch template) -- the admin page adds its own
// speaker label, so strip these first or every line would read with the speaker named twice.
const SPEAKER_PREFIX = /^\s*(?:\[[^\]]*\]|You|OmniCB|Integrity Guardian):\s*/;
const QUOTED = /^"([\s\S]*)"$/;

export function stripSpeakerPrefix(text: string): string {
  const withoutPrefix = text.replace(SPEAKER_PREFIX, '');
  const quoted = withoutPrefix.match(QUOTED);
  return quoted ? quoted[1] : withoutPrefix;
}

export function sendTranscriptLine(input: { sender: 'user' | 'agent'; role?: 'cobrowse' | 'guardian'; text: string }): void {
  if (typeof window === 'undefined') return;
  try {
    const text = maskIdentityNumbers(stripSpeakerPrefix(input.text)).text.trim().slice(0, MAX_TEXT_CHARS);
    if (!text) return;
    const body = JSON.stringify({ sessionId: getSessionId(), sender: input.sender, role: input.role, text });
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/transcript', new Blob([body], { type: 'application/json' }));
    } else {
      fetch('/api/transcript', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    }
  } catch {
    // transcript capture never breaks the app
  }
}
