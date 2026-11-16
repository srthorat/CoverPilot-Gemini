// Human-readable names for model ids, so the UI reads right whichever provider answered.
// Ids arrive in telemetry from the server; static captions use roleLabel() with the build-time provider flag.

import { MODEL_PROVIDER_PUBLIC } from './flags.ts';

const LABELS: Array<[RegExp, string]> = [
  [/muse-spark-open|spark-open/i, 'Muse Spark Open'],
  [/muse-spark-1\.3/i, 'Muse Spark 1.3'],
  [/muse-spark/i, 'Muse Spark'],
  [/muse-wonder/i, 'Muse Wonder 1.0'],
  [/muse-voice-transcribe/i, 'Muse Voice Transcribe'],
  [/muse-image/i, 'Muse Image'],
  [/^sam-3\.1|sam-3/i, 'SAM 3.1'],
  [/gemini-3\.8-live/i, 'Gemini 3.8 Live'],
  [/gemini-3\.8-flash/i, 'Gemini 3.8 Flash'],
  [/gemini-3\.6-flash/i, 'Gemini 3.6 Flash'],
  [/gemini-3\.5-flash-lite/i, 'Gemini 3.5 Flash-Lite'],
  [/gemini-3\.1-flash-image/i, 'Gemini 3.1 Flash Image'],
  [/gemini-4-argon/i, 'Gemini 4 Argon'],
  [/^gemini-/i, 'Gemini'],
];

/** The display name for a model id; unknown ids are shown as they are. */
export function modelLabel(id: string | null | undefined): string {
  if (!id) return '';
  for (const [re, label] of LABELS) if (re.test(id)) return label;
  return id;
}

export type ModelRole = 'agent' | 'guardian' | 'judge' | 'vision' | 'reader' | 'image' | 'asr' | 'tts';

const ROLE_LABELS: Record<'meta' | 'vertex', Record<ModelRole, string>> = {
  meta: {
    agent: 'Muse Spark',
    guardian: 'Muse Spark Open',
    judge: 'Muse Wonder',
    vision: 'SAM 3.1',
    reader: 'Muse Spark',
    image: 'Muse Image',
    asr: 'Muse Voice Transcribe',
    tts: 'Google Cloud TTS',
  },
  vertex: {
    agent: 'Gemini 3.8 Live',
    guardian: 'Gemini 3.6 Flash',
    judge: 'Gemini 3.6 Flash',
    vision: 'Gemini 3.5 Flash-Lite',
    reader: 'Gemini 3.5 Flash-Lite',
    image: 'Gemini 3.1 Flash Image',
    asr: 'Gemini 3.8 Live',
    tts: 'Gemini 3.8 Live',
  },
};

/** The name of the model that fills a role in this build (static captions where no id is in hand). */
export function roleLabel(role: ModelRole): string {
  return ROLE_LABELS[MODEL_PROVIDER_PUBLIC][role];
}

/** The one-line runtime strip shown on the landing page and the presenter footer. */
export function runtimeStrip(): string {
  return MODEL_PROVIDER_PUBLIC === 'vertex' ? 'Gemini 3.8 Live · Gemini 3.5 Flash-Lite · Gemini 3.6 Flash · Gemini 3.1 Flash Image' : 'Muse Spark · Muse Spark Open · Muse Voice Transcribe · Muse Wonder · SAM 3.1 · Muse Image';
}

export type Provider = 'meta' | 'vertex';

/** Fixed wording that names the provider. Each entry has the Meta build's text and the Vertex build's text. */
const WORDING = {
  providerName: { meta: 'Meta Model API', vertex: 'Vertex AI' },
  errorNote: { meta: 'Meta API, no fallback', vertex: 'Vertex AI, no fallback' },
  errorPrefix: { meta: 'Meta API error (no fallback configured)', vertex: 'Vertex AI error (no fallback configured)' },
  buildTag: {
    meta: 'Built during the Meta Global AI Developer Hackathon · sample documents · fictional insurer',
    vertex: 'Google Vertex AI line (Gemini 3.x) · sample documents · fictional insurer',
  },
  runtimeTitle: { meta: 'Shared Meta-powered agent runtime', vertex: 'Shared Gemini agent runtime on Vertex AI' },
  architectureTitle: { meta: 'Meta AI Multimodal Co-Browsing Architecture', vertex: 'Gemini Multimodal Co-Browsing Architecture' },
  liveVoiceButton: { meta: 'Start Live Voice (Meta ASR)', vertex: 'Start Live Voice (Gemini Live)' },
  shieldTitle: {
    meta: 'Meta SAM 3 Real-time Video Privacy Filter (Blinds Aadhaar/PAN)',
    vertex: 'Real-time video privacy filter, Gemini 3.5 Flash-Lite locator (blinds Aadhaar/PAN)',
  },
  locatorModels: { meta: "Meta's locator models", vertex: 'the Gemini locator model' },
  readerModel: { meta: 'Meta', vertex: 'Gemini' },
  siteDescriptionTail: { meta: 'built on the Meta Model API.', vertex: 'built on Gemini models on Google Vertex AI.' },
} as const;

export type WordingKey = keyof typeof WORDING;

/** The text for a provider-specific phrase, for the given provider (tests) or this build's provider. */
export function wording(key: WordingKey, provider: Provider = MODEL_PROVIDER_PUBLIC): string {
  return WORDING[key][provider];
}

/** Matches an agent error line from either provider, for filters that hide system lines from transcripts. */
export const PROVIDER_ERROR_LINE = /^(Meta API|Vertex AI) error/;
