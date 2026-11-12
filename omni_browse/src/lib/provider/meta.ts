// Meta Model API (https://api.meta.ai/v1) behind the provider boundary. The request shapes, timeouts and error
// messages are the ones the routes used before the boundary existed; this file only moves them.
//
// Every model name comes from the environment so .env.local is the single source of truth. There are deliberately
// no offline fallbacks here: if the API is unreachable or returns an error, callers get a thrown MetaApiError and
// the route surfaces it to the user.

import { parseImageStream, recordsOfKind, decodeMaskToSVGPath } from '@meta-sam/parser';
import { ProviderConfigError, ProviderError, extractJsonObject, type ChatMessage, type ChatOptions, type LocateResult, type ModelProvider, type ReasoningEffort, type Usage } from './types.ts';

/** The parts of an OpenAI-style chat completion (streamed or not) this adapter reads. */
interface ChatCompletion {
  model?: string;
  choices?: Array<{ message?: { content?: string }; delta?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export class MetaApiError extends ProviderError {
  constructor(status: number, body: string) {
    super(status, body, 'Meta API');
  }
}

export interface MetaEnv {
  apiKey: string;
  baseUrl: string;
  sparkModel: string;
  transcribeModel: string;
  reasoningEffort: ReasoningEffort;
  timeoutMs: number;
}

export function metaEnv(): MetaEnv {
  const apiKey = process.env.META_MODEL_API_KEY || process.env.META_API_KEY || '';
  if (!apiKey || apiKey.length < 6) {
    throw new MetaApiError(500, 'META_MODEL_API_KEY is not configured');
  }
  const effort = (process.env.META_REASONING_EFFORT || 'low') as ReasoningEffort;
  return {
    apiKey,
    baseUrl: (process.env.META_MODEL_BASE_URL || 'https://api.meta.ai/v1').replace(/\/$/, ''),
    sparkModel: process.env.META_MODEL_SPARK || process.env.META_MODEL_NAME || 'muse-spark-1.3',
    transcribeModel: process.env.META_MODEL_VOICE_TRANSCRIBE || 'muse-voice-transcribe-1.0',
    reasoningEffort: effort,
    timeoutMs: parseInt(process.env.META_API_TIMEOUT_MS || '30000', 10),
  };
}

function chatRequest(env: MetaEnv, messages: ChatMessage[], stream: boolean, opts: ChatOptions) {
  return fetch(`${env.baseUrl}/chat/completions`, {
    method: 'POST',
    signal: opts.signal ?? AbortSignal.timeout(env.timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.apiKey}`,
    },
    body: JSON.stringify({
      model: env.sparkModel,
      stream,
      temperature: opts.temperature ?? 0.2,
      reasoning_effort: opts.reasoningEffort ?? env.reasoningEffort,
      ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      messages,
    }),
  });
}

/** Streams Muse Spark content deltas as they arrive. */
export async function* streamSparkText(
  messages: ChatMessage[],
  opts: ChatOptions = {}
): AsyncGenerator<{ delta?: string; usage?: unknown }, void, void> {
  const env = metaEnv();
  const res = await chatRequest(env, messages, true, opts);
  if (!res.ok || !res.body) {
    throw new MetaApiError(res.status, await res.text());
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      let json: ChatCompletion;
      try {
        json = JSON.parse(payload) as ChatCompletion;
      } catch {
        continue;
      }
      const delta = json.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta.length > 0) yield { delta };
      if (json.usage) yield { usage: json.usage };
    }
  }
}

/** Non-streaming Muse Spark call that expects a JSON object back. */
export async function sparkJson<T = unknown>(messages: ChatMessage[], opts: ChatOptions = {}): Promise<{
  data: T;
  raw: string;
  usage: unknown;
  model: string;
}> {
  const env = metaEnv();
  const res = await chatRequest(env, messages, false, opts);
  if (!res.ok) {
    throw new MetaApiError(res.status, await res.text());
  }
  const json = (await res.json()) as ChatCompletion;
  const raw: string = json.choices?.[0]?.message?.content ?? '';
  const body = extractJsonObject(raw);
  if (body === null) {
    throw new MetaApiError(502, `Model did not return JSON: ${raw}`);
  }
  const data = JSON.parse(body) as T;
  return { data, raw, usage: json.usage, model: json.model ?? env.sparkModel };
}

// ---- SAM 3.1: photo, signature, QR code on blurred ID copies (POST /v1/responses, streamed) ----------------------

const MIN_CONFIDENCE = 0.4;
const samModel = () => process.env.META_MODEL_SAM3 || 'sam-3.1';

async function* sseEvents(res: Response): AsyncGenerator<{ type: string } & Record<string, unknown>> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const line = frame.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      try {
        yield JSON.parse(payload);
      } catch {
        /* skip malformed frame */
      }
    }
  }
}

async function segmentConcept(dataUrl: string, concept: string): Promise<LocateResult> {
  const env = metaEnv();
  const t0 = Date.now();
  const res = await fetch(`${env.baseUrl}/responses`, {
    method: 'POST',
    signal: AbortSignal.timeout(env.timeoutMs),
    headers: { Authorization: `Bearer ${env.apiKey}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({
      model: samModel(),
      stream: true,
      metadata: { mask_encoding: 'one_bit', include_confidence: 'true' },
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: concept },
            { type: 'input_image', image_url: dataUrl },
          ],
        },
      ],
    }),
  });
  if (!res.ok || !res.body) throw new MetaApiError(res.status, await res.text());

  const result = await parseImageStream(sseEvents(res)).finalResult;
  const boxes = recordsOfKind(result.records, 'box');
  const masks = recordsOfKind(result.records, 'mask');
  const maskById = new Map<string, (typeof masks)[number]>();
  for (const m of masks) maskById.set(m.objectId, m);

  const lowest = boxes.length ? Math.max(...boxes.map((b) => b.confidence ?? 1)) : null;
  const items = boxes
    .filter((b) => (b.confidence ?? 1) >= MIN_CONFIDENCE)
    .map((b) => {
      const m = maskById.get(b.objectId);
      let mask: { path: string; left: number; top: number } | null = null;
      if (m) {
        try {
          const p = decodeMaskToSVGPath(m.mask);
          if (p) mask = { path: p, left: m.bounds.left, top: m.bounds.top };
        } catch {
          /* unreadable mask payload: box still works */
        }
      }
      return {
        box: { left: b.left, top: b.top, right: b.right, bottom: b.bottom },
        confidence: b.confidence ?? null,
        mask,
      };
    });
  return { concept, items, ms: Date.now() - t0, found: boxes.length, best: lowest };
}

// ---- Integrity Guardian review: Muse Spark Open (open weights) or Muse Spark, chosen by GUARDIAN_PROVIDER -------

export type GuardianMetaProvider = 'spark' | 'spark-open';

/** Which Meta model the Guardian review runs on. Throws ProviderConfigError on an unknown value. */
export function guardianMetaProvider(): GuardianMetaProvider {
  const v = (process.env.GUARDIAN_PROVIDER || 'spark-open').trim().toLowerCase();
  if (v !== 'spark' && v !== 'spark-open') throw new ProviderConfigError('GUARDIAN_PROVIDER must be "spark" or "spark-open"');
  return v;
}

function usageOf(json: ChatCompletion): Usage | undefined {
  const u = json?.usage;
  if (!u) return undefined;
  return { promptTokens: u.prompt_tokens ?? null, completionTokens: u.completion_tokens ?? null };
}

async function sparkReview(messages: ChatMessage[], timeoutMs: number): Promise<{ raw: string; model: string; usage?: Usage }> {
  const env = metaEnv();
  const res = await fetch(`${env.baseUrl}/chat/completions`, {
    method: 'POST',
    // A whole-document review is a long generation (30 s or more); the shared per-call timeout is for short answers.
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${env.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: env.sparkModel, temperature: 0, reasoning_effort: 'medium', messages }),
  });
  if (!res.ok) throw new MetaApiError(res.status, await res.text());
  const json = (await res.json()) as ChatCompletion;
  return { raw: json.choices?.[0]?.message?.content ?? '', model: json.model ?? env.sparkModel, usage: usageOf(json) };
}

async function sparkOpenReview(messages: ChatMessage[], timeoutMs: number): Promise<{ raw: string; model: string; usage?: Usage }> {
  // A value copied unchanged from .env.example ("<workspace>--<app>", "<modal-token-id>...") counts as unset.
  const real = (v: string | undefined) => (v && !v.includes('<') ? v.trim() : '');
  const base = real(process.env.GUARDIAN_OPEN_BASE_URL);
  const key = real(process.env.GUARDIAN_OPEN_API_KEY);
  const missing = [!base && 'GUARDIAN_OPEN_BASE_URL', !key && 'GUARDIAN_OPEN_API_KEY'].filter(Boolean);
  if (missing.length) throw new ProviderConfigError(`GUARDIAN_PROVIDER=spark-open needs ${missing.join(' and ')} to be set (replace the placeholders from .env.example)`);
  const model = process.env.GUARDIAN_OPEN_MODEL?.trim() || 'meta-models/muse-spark-open-1026';
  const res = await fetch(`${base!.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    // An 816B model on a serverless GPU can need a minute to wake up before it generates.
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, temperature: 0, max_tokens: 8000, reasoning_effort: process.env.GUARDIAN_REASONING_EFFORT?.trim() || 'low', response_format: { type: 'json_object' }, messages }),
  });
  if (!res.ok) throw new MetaApiError(res.status, await res.text()); // body stays in the server log
  const json = (await res.json()) as ChatCompletion;
  return { raw: json.choices?.[0]?.message?.content ?? '', model: json.model ?? model, usage: usageOf(json) };
}

// ---- Muse Wonder narrative and Muse Image card -------------------------------------------------------------------

const wonderModel = () => process.env.META_MODEL_WONDER || 'muse-wonder-1.0';
const imageModel = () => process.env.META_MODEL_IMAGE || 'muse-image-1.0';

async function narrate(messages: ChatMessage[], opts: { timeoutMs?: number } = {}): Promise<{ raw: string; model: string }> {
  const model = wonderModel();
  const env = metaEnv();
  const res = await fetch(`${env.baseUrl}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 40000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.apiKey}` },
    body: JSON.stringify({ model, temperature: 0.2, reasoning_effort: 'low', messages }),
  });
  if (!res.ok) throw new MetaApiError(res.status, await res.text());
  const json = (await res.json()) as ChatCompletion;
  return { raw: json.choices?.[0]?.message?.content || '', model };
}

async function generateImage(prompt: string, opts: { timeoutMs?: number } = {}): Promise<{ dataUrl: string }> {
  const env = metaEnv();
  const res = await fetch(`${env.baseUrl}/images/generations`, {
    method: 'POST',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 90000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.apiKey}` },
    body: JSON.stringify({ model: imageModel(), prompt, n: 1, size: '1024x1024', response_format: 'b64_json' }),
  });
  if (!res.ok) throw new MetaApiError(res.status, await res.text());
  const json = (await res.json()) as { data?: Array<{ b64_json?: string }>; output_format?: string };
  const item = json.data?.[0];
  if (!item?.b64_json) throw new MetaApiError(502, 'Muse Image returned no image data');
  const format = String(json.output_format || 'webp').toLowerCase();
  const mime = format === 'png' ? 'image/png' : format === 'jpeg' || format === 'jpg' ? 'image/jpeg' : 'image/webp';
  return { dataUrl: `data:${mime};base64,${item.b64_json}` };
}

export const metaProvider: ModelProvider = {
  name: 'meta',
  get models() {
    const open = process.env.GUARDIAN_OPEN_MODEL?.trim() || 'meta-models/muse-spark-open-1026';
    const text = process.env.META_MODEL_SPARK || process.env.META_MODEL_NAME || 'muse-spark-1.3';
    let judge = open;
    try {
      judge = guardianMetaProvider() === 'spark' ? text : open;
    } catch {
      /* an invalid GUARDIAN_PROVIDER is reported where the review runs */
    }
    return { text, vision: samModel(), judge, image: imageModel() };
  },
  jsonFromText: sparkJson,
  streamText: streamSparkText,
  locateRegions: segmentConcept,
  reviewDocument: (messages, { timeoutMs }) => (guardianMetaProvider() === 'spark' ? sparkReview(messages, timeoutMs) : sparkOpenReview(messages, timeoutMs)),
  narrate,
  generateImage,
};
