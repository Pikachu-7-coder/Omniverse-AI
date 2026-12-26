import { PRESET_BY_ID } from '../config.js';
import type { ProviderId } from '../types.js';
import type { ProviderAdapter } from './base.js';
import { anthropicAdapter } from './anthropic.js';
import { geminiAdapter } from './gemini.js';
import { openAiAdapter } from './openai.js';
import { mockAdapter } from './mock.js';

export * from './base.js';

const ADAPTERS: Record<'openai' | 'anthropic' | 'gemini' | 'mock', ProviderAdapter> = {
  openai: openAiAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
  mock: mockAdapter,
};

export function getAdapter(provider: ProviderId): ProviderAdapter {
  const kind = PRESET_BY_ID.get(provider)?.adapter ?? 'openai';
  return ADAPTERS[kind];
}

export async function fetchProviderModels(provider: ProviderId, apiKey: string, baseUrl?: string): Promise<string[]> {
  return getAdapter(provider).fetchModels(apiKey, baseUrl || PRESET_BY_ID.get(provider)?.defaultBaseUrl);
}
