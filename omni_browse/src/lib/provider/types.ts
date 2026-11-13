// The model-provider boundary. Routes and libraries call these roles; `index.ts` picks the implementation from
// MODEL_PROVIDER (meta | vertex). Everything that enforces a rule (allow-lists, masking, comparisons, validators)
// sits above this boundary and never changes with the provider.

export class ProviderError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, label = 'Model API') {
    // Client-safe message; the provider's response body is kept for server logs only.
    super(`${label} request failed (HTTP ${status})`);
    this.status = status;
    this.body = body;
    console.error(`[${label.toLowerCase().split(' ')[0]}] HTTP ${status}: ${body.slice(0, 400)}`);
  }
}

/** The provider is selected but not configured (a missing key, project or endpoint). Never retried. */
export class ProviderConfigError extends Error {}

export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface ChatOptions {
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  maxTokens?: number;
  /** What the call is for; a provider may pick a different model for it (Vertex: VERTEX_MODEL_LOCATE for 'locate'). */
  purpose?: 'locate';
}

export type Usage = { promptTokens: number | null; completionTokens: number | null };

/** One located object on an image, in pixels of the image that was sent. */
export interface LocatedItem {
  box: { left: number; top: number; right: number; bottom: number };
  confidence: number | null;
  mask: { path: string; left: number; top: number } | null;
}

export interface LocateResult {
  concept: string;
  items: LocatedItem[];
  ms: number;
  /** how many boxes the model returned before the confidence filter */
  found: number;
  /** the best confidence seen, or null when nothing came back */
  best: number | null;
}

export interface ModelProvider {
  readonly name: 'meta' | 'vertex';
  /** Model ids for telemetry and labels, per role. */
  readonly models: { text: string; vision: string; judge: string; image: string };
  /** Non-streaming call that expects a JSON object back (lenient: code fences and leading prose are tolerated). */
  jsonFromText<T = unknown>(messages: ChatMessage[], opts?: ChatOptions): Promise<{ data: T; raw: string; usage: unknown; model: string }>;
  /** Streams text deltas as they arrive. */
  streamText(messages: ChatMessage[], opts?: ChatOptions): AsyncGenerator<{ delta?: string; usage?: unknown }, void, void>;
  /** Finds every instance of a concept (photo, signature, QR code, card) on an image. */
  locateRegions(imageDataUrl: string, concept: string): Promise<LocateResult>;
  /** The independent reviewer's document read: raw model text, parsed by the caller. Runs on a model that is not the actor's. */
  reviewDocument(messages: ChatMessage[], opts: { timeoutMs: number }): Promise<{ raw: string; model: string; usage?: Usage }>;
  /** The audit narrative (raw model text, parsed by the caller). */
  narrate(messages: ChatMessage[], opts?: { timeoutMs?: number }): Promise<{ raw: string; model: string }>;
  /** One image from a prompt, as a data URL. */
  generateImage(prompt: string, opts?: { timeoutMs?: number }): Promise<{ dataUrl: string }>;
}

/** Pulls the first {...} object out of a model reply, tolerating code fences and prose around it. */
export function extractJsonObject(raw: string): string | null {
  const cleaned = raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  return cleaned.slice(start, end + 1);
}
