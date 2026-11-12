// Compatibility shim: the Meta client now lives behind the provider boundary (src/lib/provider/). Routes should
// import getProvider() from '@/lib/provider'; this file keeps the old names importable.
export { MetaApiError, metaEnv, sparkJson, streamSparkText, type MetaEnv } from './provider/meta.ts';
export { ProviderError, ProviderConfigError, type ChatContentPart, type ChatMessage, type ReasoningEffort } from './provider/types.ts';
