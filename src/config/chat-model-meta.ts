import type { ProviderConfig } from '../web/types.js';
import { providerCompactionCapForProvider } from '../harness/context-window-tier.js';
import { getModelMaxContext, getModelMaxOutputTokens } from './model-capabilities.js';
import { resolveActiveModelName } from './parse-model-names.js';

/** Safe for both the WebSocket handshake and a pinned provider generation. */
export function chatModelMeta(provider: ProviderConfig) {
  const modelName = resolveActiveModelName(provider);
  const cap = providerCompactionCapForProvider({ ...provider, modelName });
  return {
    modelName,
    ...(cap ? { compactionCap: cap } : {}),
    maxContextTokens: provider.maxContextTokens ?? getModelMaxContext(modelName),
    maxOutputTokens: provider.parameters?.maxTokens ?? getModelMaxOutputTokens(modelName),
  };
}

export type TurnModel = Readonly<ReturnType<typeof chatModelMeta> & { supportsVision: boolean }>;
