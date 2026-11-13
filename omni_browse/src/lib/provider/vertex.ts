// Google Vertex AI behind the provider boundary: Gemini models in one Google Cloud project, authenticated with a
// service account through Application Default Credentials (GOOGLE_APPLICATION_CREDENTIALS). No API key.
//
// Model ids are pinned in the environment (never a family name). The actor's roles run on VERTEX_MODEL_FLASH; the
// independent side (document review, the audit narrative) runs on VERTEX_MODEL_JUDGE, a different model, so the
// reviewer never shares a model with the agent whose work it checks.

import { GoogleGenAI } from '@google/genai';
import { ProviderConfigError, ProviderError, extractJsonObject, type ChatMessage, type LocateResult, type LocatedItem, type ModelProvider, type Usage } from './types.ts';

export class VertexApiError extends ProviderError {
  constructor(status: number, body: string) {
    super(status, body, 'Vertex AI');
  }
}

export interface VertexEnv {
  project: string;
  location: string;
  /** Thinking tokens per text call; 0 (the default) turns thinking off, which is fastest and gives cleaner JSON. */
  thinkingBudget: number;
  flashModel: string;
  /** The model that locates ID numbers on blurred cards (VERTEX_MODEL_LOCATE, the locate-ids route only; the photo,
   *  signature and QR finder stays on the flash model). Defaults to the flash model. */
  locateModel: string;
  judgeModel: string;
  imageModel: string;
  liveModel: string;
  timeoutMs: number;
}

export function vertexEnv(): VertexEnv {
  const project = (process.env.GOOGLE_CLOUD_PROJECT || '').trim();
  if (!project || project.includes('<')) throw new ProviderConfigError('GOOGLE_CLOUD_PROJECT is not configured (MODEL_PROVIDER=vertex)');
  return {
    project,
    location: (process.env.GOOGLE_CLOUD_LOCATION || 'global').trim(),
    thinkingBudget: Math.max(0, parseInt(process.env.VERTEX_THINKING_BUDGET || '0', 10) || 0),
    flashModel: (process.env.VERTEX_MODEL_FLASH || 'gemini-3.5-flash-lite').trim(),
    locateModel: (process.env.VERTEX_MODEL_LOCATE || process.env.VERTEX_MODEL_FLASH || 'gemini-3.5-flash-lite').trim(),
    judgeModel: (process.env.VERTEX_MODEL_JUDGE || 'gemini-3.6-flash').trim(),
    imageModel: (process.env.VERTEX_MODEL_IMAGE || 'gemini-3.1-flash-image').trim(),
    liveModel: (process.env.VERTEX_MODEL_LIVE || 'gemini-3.8-live').trim(),
    timeoutMs: parseInt(process.env.MODEL_API_TIMEOUT_MS || process.env.META_API_TIMEOUT_MS || '30000', 10),
  };
}

// ---- the client, injectable so the adapter can be tested without credentials -------------------------------------

type Part = { text?: string; inlineData?: { mimeType?: string; data?: string }; fileData?: { fileUri?: string; mimeType?: string } };
type Content = { role: 'user' | 'model'; parts: Part[] };
interface GenerateParams {
  model: string;
  contents: Content[];
  config?: Record<string, unknown>;
}
export interface GenerateResult {
  text?: string;
  candidates?: Array<{ content?: { parts?: Part[] } }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  modelVersion?: string;
}
/** The slice of the GoogleGenAI client this adapter uses. */
export interface VertexClient {
  models: {
    generateContent(params: GenerateParams): Promise<GenerateResult>;
    generateContentStream(params: GenerateParams): Promise<AsyncIterable<GenerateResult>>;
  };
}

let realClient: VertexClient | null = null;
function defaultClient(): VertexClient {
  if (!realClient) {
    const env = vertexEnv();
    realClient = new GoogleGenAI({ vertexai: true, project: env.project, location: env.location }) as unknown as VertexClient;
  }
  return realClient;
}

// ---- request shaping ---------------------------------------------------------------------------------------------

const DATA_URL = /^data:([a-z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/i;

function toPart(p: { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }): Part {
  if (p.type === 'text') return { text: p.text };
  const m = DATA_URL.exec(p.image_url.url);
  if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
  return { fileData: { fileUri: p.image_url.url } };
}

/** OpenAI-style messages become a system instruction plus Gemini contents. */
export function toContents(messages: ChatMessage[]): { systemInstruction?: string; contents: Content[] } {
  const system: string[] = [];
  const contents: Content[] = [];
  for (const m of messages) {
    const parts: Part[] = typeof m.content === 'string' ? [{ text: m.content }] : m.content.map(toPart);
    if (m.role === 'system') {
      system.push(parts.map((p) => p.text ?? '').join('\n'));
      continue;
    }
    contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }
  return { systemInstruction: system.length ? system.join('\n\n') : undefined, contents };
}

function usageOf(r: GenerateResult): Usage | undefined {
  const u = r.usageMetadata;
  if (!u) return undefined;
  return { promptTokens: u.promptTokenCount ?? null, completionTokens: u.candidatesTokenCount ?? null };
}

/** Errors from the SDK become ProviderError with the HTTP status; timeouts and aborts pass through unchanged. */
export function toProviderError(e: unknown): unknown {
  if (e instanceof ProviderError || e instanceof ProviderConfigError) return e;
  const err = e as { name?: string; status?: unknown; message?: string };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return e;
  if (typeof err?.status === 'number') return new VertexApiError(err.status, String(err.message || ''));
  return new VertexApiError(502, String(err?.message || e));
}

/** Width and height from a PNG or JPEG data URL, read from the header bytes (no image library on the server). */
export function imageSize(dataUrl: string): { width: number; height: number } | null {
  const m = DATA_URL.exec(dataUrl);
  if (!m) return null;
  const buf = Buffer.from(m[2].slice(0, 200_000), 'base64');
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      const sof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (sof) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return null;
}

const MIN_CONFIDENCE = 0.4;

/** Boxes from a locate call as fractions 0..1. Gemini's native box scale is 0..1000 and the model often answers on it
 *  even when asked for fractions, sometimes for only two of the four edges; any edge above 1 is taken as 0..1000. */
export function normaliseLocateBoxes<T>(data: T): T {
  if (!data || typeof data !== 'object') return data;
  const out: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  for (const [k, v] of Object.entries(out)) {
    if (!v || typeof v !== 'object') continue;
    const b = v as Record<string, unknown>;
    if (['left', 'top', 'right', 'bottom'].every((e) => typeof b[e] === 'number')) {
      out[k] = Object.fromEntries(['left', 'top', 'right', 'bottom'].map((e) => [e, (b[e] as number) > 1 ? (b[e] as number) / 1000 : (b[e] as number)]));
    }
  }
  return out as T;
}

/** Gemini's box_2d is [ymin, xmin, ymax, xmax] normalised to 0..1000; convert to pixel boxes of the sent image. */
export function boxesToItems(raw: unknown, width: number, height: number): { items: LocatedItem[]; found: number; best: number | null } {
  const list: unknown[] = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? (Object.values(raw as Record<string, unknown>).find(Array.isArray) as unknown[]) ?? [] : [];
  const all: LocatedItem[] = [];
  for (const it of list) {
    const o = it as { box_2d?: unknown; confidence?: unknown };
    const b = o?.box_2d;
    if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => typeof n === 'number' && Number.isFinite(n))) continue;
    const [ymin, xmin, ymax, xmax] = b as number[];
    const box = {
      left: Math.max(0, Math.min(width, (xmin / 1000) * width)),
      top: Math.max(0, Math.min(height, (ymin / 1000) * height)),
      right: Math.max(0, Math.min(width, (xmax / 1000) * width)),
      bottom: Math.max(0, Math.min(height, (ymax / 1000) * height)),
    };
    if (box.right <= box.left || box.bottom <= box.top) continue;
    const c = typeof o.confidence === 'number' && Number.isFinite(o.confidence) ? Math.max(0, Math.min(1, o.confidence)) : null;
    all.push({ box, confidence: c, mask: null });
  }
  const best = all.length ? Math.max(...all.map((i) => i.confidence ?? 1)) : null;
  return { items: all.filter((i) => (i.confidence ?? 1) >= MIN_CONFIDENCE), found: all.length, best };
}

// ---- the adapter -------------------------------------------------------------------------------------------------

export function createVertexProvider(client: () => VertexClient = defaultClient): ModelProvider {
  const generate = async (model: string, messages: ChatMessage[], config: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) => {
    const { systemInstruction, contents } = toContents(messages);
    try {
      return await client().models.generateContent({
        model,
        contents,
        config: { ...(systemInstruction ? { systemInstruction } : {}), abortSignal: signal ?? AbortSignal.timeout(timeoutMs), ...config },
      });
    } catch (e) {
      throw toProviderError(e);
    }
  };

  return {
    name: 'vertex',
    get models() {
      const env = vertexEnv();
      return { text: env.flashModel, vision: env.flashModel, judge: env.judgeModel, image: env.imageModel };
    },

    async jsonFromText(messages, opts = {}) {
      const env = vertexEnv();
      const model = opts.purpose === 'locate' ? env.locateModel : env.flashModel;
      const r = await generate(
        model,
        messages,
        {
          responseMimeType: 'application/json',
          temperature: opts.temperature ?? 0.2,
          thinkingConfig: { thinkingBudget: env.thinkingBudget },
          ...(opts.maxTokens ? { maxOutputTokens: opts.maxTokens } : {}),
        },
        env.timeoutMs,
        opts.signal
      );
      const raw = r.text ?? '';
      const body = extractJsonObject(raw);
      if (body === null) throw new VertexApiError(502, `Model did not return JSON: ${raw}`);
      const data = opts.purpose === 'locate' ? normaliseLocateBoxes(JSON.parse(body)) : JSON.parse(body);
      return { data, raw, usage: r.usageMetadata, model: r.modelVersion || model };
    },

    async *streamText(messages, opts = {}) {
      const env = vertexEnv();
      const { systemInstruction, contents } = toContents(messages);
      let stream: AsyncIterable<GenerateResult>;
      try {
        stream = await client().models.generateContentStream({
          model: env.flashModel,
          contents,
          config: {
            ...(systemInstruction ? { systemInstruction } : {}),
            abortSignal: opts.signal ?? AbortSignal.timeout(env.timeoutMs),
            temperature: opts.temperature ?? 0.2,
            thinkingConfig: { thinkingBudget: env.thinkingBudget },
            ...(opts.maxTokens ? { maxOutputTokens: opts.maxTokens } : {}),
          },
        });
      } catch (e) {
        throw toProviderError(e);
      }
      let usage: unknown;
      for await (const chunk of stream) {
        if (chunk.text) yield { delta: chunk.text };
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
      }
      if (usage) yield { usage };
    },

    async locateRegions(imageDataUrl, concept): Promise<LocateResult> {
      const env = vertexEnv();
      const size = imageSize(imageDataUrl);
      if (!size) throw new VertexApiError(400, 'image must be a PNG or JPEG data URL');
      const t0 = Date.now();
      const prompt =
        `Find every "${concept}" in this image. Return ONLY a JSON array; each item is {"box_2d":[ymin,xmin,ymax,xmax],"label":"${concept}","confidence":c} ` +
        `with box coordinates normalised to 0-1000 and confidence between 0 and 1. The image is deliberately blurred; locate the object by its shape and position. Return [] if there is none.`;
      const r = await generate(
        env.flashModel,
        [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: imageDataUrl } }] }],
        { responseMimeType: 'application/json', temperature: 0, thinkingConfig: { thinkingBudget: env.thinkingBudget } },
        env.timeoutMs
      );
      const raw = (r.text ?? '').replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
      let parsed: unknown = [];
      try {
        parsed = JSON.parse(raw);
      } catch {
        const s = raw.indexOf('[');
        const e = raw.lastIndexOf(']');
        if (s >= 0 && e > s) {
          try {
            parsed = JSON.parse(raw.slice(s, e + 1));
          } catch {
            parsed = [];
          }
        }
      }
      const { items, found, best } = boxesToItems(parsed, size.width, size.height);
      return { concept, items, ms: Date.now() - t0, found, best };
    },

    async reviewDocument(messages, { timeoutMs }) {
      const env = vertexEnv();
      const r = await generate(env.judgeModel, messages, { responseMimeType: 'application/json', temperature: 0, maxOutputTokens: 8000, thinkingConfig: { thinkingBudget: env.thinkingBudget } }, timeoutMs);
      return { raw: r.text ?? '', model: r.modelVersion || env.judgeModel, usage: usageOf(r) };
    },

    async narrate(messages, opts = {}) {
      const env = vertexEnv();
      const r = await generate(env.judgeModel, messages, { responseMimeType: 'application/json', temperature: 0.2, thinkingConfig: { thinkingBudget: env.thinkingBudget } }, opts.timeoutMs ?? 40000);
      return { raw: r.text ?? '', model: r.modelVersion || env.judgeModel };
    },

    async generateImage(prompt, opts = {}) {
      const env = vertexEnv();
      const r = await generate(env.imageModel, [{ role: 'user', content: prompt }], { responseModalities: ['IMAGE'] }, opts.timeoutMs ?? 90000);
      const part = r.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      if (!part?.inlineData?.data) throw new VertexApiError(502, 'The image model returned no image data');
      return { dataUrl: `data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data}` };
    },
  };
}

export const vertexProvider: ModelProvider = createVertexProvider();
