// MODEL_PROVIDER picks the implementation: "meta" (the Meta Model API, the hackathon build) or "vertex" (Google
// Vertex AI). There is no fallback between them: a provider's error is reported as that provider's error.

import { metaProvider } from './meta.ts';
import { vertexProvider } from './vertex.ts';
import { ProviderConfigError, type ModelProvider } from './types.ts';

export type ProviderName = 'meta' | 'vertex';

export function providerName(env: Record<string, string | undefined> = process.env): ProviderName {
  const v = (env.MODEL_PROVIDER || 'meta').trim().toLowerCase();
  if (v !== 'meta' && v !== 'vertex') throw new ProviderConfigError('MODEL_PROVIDER must be "meta" or "vertex"');
  return v;
}

export function getProvider(): ModelProvider {
  return providerName() === 'vertex' ? vertexProvider : metaProvider;
}

export { ProviderError, ProviderConfigError, extractJsonObject } from './types.ts';
export type { ChatContentPart, ChatMessage, ChatOptions, LocateResult, LocatedItem, ModelProvider, ReasoningEffort, Usage } from './types.ts';
