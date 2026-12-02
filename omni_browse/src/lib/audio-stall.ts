// Pure classification of a bot-audio playback stall, from per-second samples of the <audio> element and the
// RTP receiver's inbound-rtp audio stats. No DOM access here, so it is unit-testable with a fake timeline.
//
// Why classify at all: the old watcher saw only HTMLMediaElement.currentTime and "recovered" by re-wrapping the same
// track, which cannot restart a stopped receiver. Two different failures look identical from currentTime alone:
//   TRANSPORT  bytes stopped arriving: nothing the page can render, the session path has to decide.
//   RENDER     bytes keep arriving but the element is not advancing or is paused: replacing the element can help.
// Backend TTS completion proves neither (docs/audit/RELIABILITY_REVIEW.md, VOICE-1).

export interface InboundAudioStats {
  bytesReceived: number;
  packetsReceived: number;
  packetsLost: number;
  jitter: number;
  jitterBufferDelay: number;
  concealedSamples: number;
  totalSamplesReceived: number;
  audioLevel: number | null;
}

export interface PlaybackSample {
  atMs: number;
  currentTime: number;
  paused: boolean;
  ended: boolean;
  trackLive: boolean;
  /** null when getStats is unavailable or no inbound audio report exists (Safari/Firefox differences, no peer yet). */
  stats: InboundAudioStats | null;
}

export type StallVerdict = 'healthy' | 'transport' | 'render' | 'unknown';

/** Samples are taken once a second; three of them span two seconds, the same patience the old watcher had. */
export const STALL_WINDOW_SAMPLES = 3;
/** Fresh-element recoveries allowed per bot utterance before the stall is only reported. */
export const RENDER_RECOVERY_MAX = 2;

/** Playback counts as progressing when currentTime covered at least half the elapsed wall time and the element is playing. */
export function classifyStall(window: PlaybackSample[]): StallVerdict {
  if (window.length < 2) return 'healthy'; // not enough evidence to call anything a stall
  const first = window[0];
  const last = window[window.length - 1];
  const elapsedS = (last.atMs - first.atMs) / 1000;
  if (elapsedS <= 0) return 'healthy';

  const advanced = last.currentTime - first.currentTime;
  if (advanced >= 0.5 * elapsedS && !last.paused && !last.ended) return 'healthy';

  if (!last.trackLive) return 'transport'; // the track itself ended; nothing to render
  if (!first.stats || !last.stats) return 'unknown'; // cannot see the receiver, so cannot say where it broke
  return last.stats.bytesReceived - first.stats.bytesReceived > 0 ? 'render' : 'transport';
}

/** Whether to replace the audio element for this verdict. TRANSPORT is never "recovered" here. */
export function shouldRecoverPlayback(verdict: StallVerdict, attemptsThisUtterance: number): boolean {
  if (attemptsThisUtterance >= RENDER_RECOVERY_MAX) return false;
  // UNKNOWN (no stats) gets the same cheap, bounded element replacement the old watcher attempted: on browsers
  // where the receiver cannot be read, doing nothing would be a regression.
  return verdict === 'render' || verdict === 'unknown';
}

/** The numbers worth putting in the single structured console.warn when a stall is classified. */
export function describeStall(verdict: StallVerdict, window: PlaybackSample[]) {
  const first = window[0];
  const last = window[window.length - 1];
  const delta = (pick: (s: InboundAudioStats) => number) =>
    first?.stats && last?.stats ? pick(last.stats) - pick(first.stats) : null;
  return {
    verdict,
    windowMs: last && first ? last.atMs - first.atMs : 0,
    currentTimeDelta: last && first ? Number((last.currentTime - first.currentTime).toFixed(3)) : 0,
    paused: last?.paused ?? null,
    ended: last?.ended ?? null,
    trackLive: last?.trackLive ?? null,
    bytesDelta: delta((s) => s.bytesReceived),
    packetsDelta: delta((s) => s.packetsReceived),
    packetsLostDelta: delta((s) => s.packetsLost),
    concealedSamplesDelta: delta((s) => s.concealedSamples),
    totalSamplesDelta: delta((s) => s.totalSamplesReceived),
    jitter: last?.stats?.jitter ?? null,
    jitterBufferDelay: last?.stats?.jitterBufferDelay ?? null,
    audioLevel: last?.stats?.audioLevel ?? null,
  };
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Picks the inbound audio RTP report out of a getStats() result and normalises it; null when there is none. */
export function pickInboundAudioStats(reports: Iterable<Record<string, unknown>>): InboundAudioStats | null {
  let best: InboundAudioStats | null = null;
  for (const r of reports) {
    if (r.type !== 'inbound-rtp') continue;
    if ((r.kind ?? r.mediaType) !== 'audio') continue;
    const candidate: InboundAudioStats = {
      bytesReceived: num(r.bytesReceived),
      packetsReceived: num(r.packetsReceived),
      packetsLost: num(r.packetsLost),
      jitter: num(r.jitter),
      jitterBufferDelay: num(r.jitterBufferDelay),
      concealedSamples: num(r.concealedSamples),
      totalSamplesReceived: num(r.totalSamplesReceived),
      audioLevel: typeof r.audioLevel === 'number' ? r.audioLevel : null,
    };
    // More than one inbound audio stream is unexpected; the one carrying the most data is the bot's voice.
    if (!best || candidate.bytesReceived > best.bytesReceived) best = candidate;
  }
  return best;
}
