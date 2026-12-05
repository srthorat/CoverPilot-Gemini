// Reconnect policy for a voice session that ended without the customer asking for it (the bot left the room, the
// transport dropped). Pure, so the schedule and the busy/rate-limit handling are unit-tested.
//
// Before this, every 'closed' event scheduled one more start after 1 s with no limit and no backoff, and a 429 from the
// session route would have been retried straight away (docs/audit/RELIABILITY_REVIEW.md, REL-2, REL-3).

import { VOICE_BUSY_MESSAGE } from './voice-busy.ts';

export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000] as const;

export const VOICE_SLOWDOWN_MESSAGE =
  'Too many voice sessions were started from this connection. Please wait a moment and try again.';

export const VOICE_GAVE_UP_MESSAGE =
  'The voice assistant could not be reconnected. Your answers so far are kept on the form. Press "Accept and start co-browsing" to try again.';

/** Delay before reconnect attempt number `attempt` (0-based), or null once the schedule is used up. */
export function nextReconnectDelay(attempt: number): number | null {
  return Number.isInteger(attempt) && attempt >= 0 && attempt < RECONNECT_BACKOFF_MS.length ? RECONNECT_BACKOFF_MS[attempt] : null;
}

export type StartFailure = 'busy' | 'rate_limited' | 'mic_denied' | 'other';

/** What kind of failure a start attempt's message describes. Works on the text the client already builds. */
export function classifyStartFailure(message: string): StartFailure {
  const text = String(message ?? '');
  if (/\b503\b|voice assistant is busy/i.test(text)) return 'busy';
  if (/\b429\b|too many voice sessions/i.test(text)) return 'rate_limited';
  if (/permission was denied|NotAllowedError|PermissionDeniedError/i.test(text)) return 'mic_denied';
  return 'other';
}

/** True for an error thrown by the session request that means "slow down" (HTTP 429). */
export function isRateLimitedError(err: unknown): boolean {
  const text = `${(err as { message?: string })?.message ?? ''} ${(err as { name?: string })?.name ?? ''} ${String(err)}`;
  return classifyStartFailure(text) === 'rate_limited';
}

export type ReconnectDecision =
  | { action: 'retry'; delayMs: number; attempt: number }
  | { action: 'stop'; message: string; reason: StartFailure | 'exhausted' };

/**
 * What to do after a session ended (failure = null) or an attempt to restart it failed (failure = its message).
 * Busy, rate-limited and denied-microphone failures stop at once with their own message: retrying cannot help and
 * a 429 must not be hammered. Anything else retries on the schedule until it is used up.
 */
export function decideReconnect(attempt: number, failure: string | null): ReconnectDecision {
  if (failure) {
    const kind = classifyStartFailure(failure);
    if (kind === 'busy') return { action: 'stop', message: VOICE_BUSY_MESSAGE, reason: kind };
    if (kind === 'rate_limited') return { action: 'stop', message: VOICE_SLOWDOWN_MESSAGE, reason: kind };
    if (kind === 'mic_denied') return { action: 'stop', message: failure, reason: kind };
  }
  const delayMs = nextReconnectDelay(attempt);
  if (delayMs === null) return { action: 'stop', message: VOICE_GAVE_UP_MESSAGE, reason: 'exhausted' };
  return { action: 'retry', delayMs, attempt };
}
