import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelConfig, ProviderId, ProviderPreset, RouterConfig } from './types.js';

const currentDir = typeof __dirname !== 'undefined'
  ? __dirname
  : path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(currentDir, '..');
export const IS_PACKAGED = !!process.env.OMNIVERSE_PACKAGED;
export const DATA_DIR =
  process.env.OMNIVERSE_DATA_DIR ||
  process.env.MMR_DATA_DIR ||
  path.join(os.homedir(), 'AppData', 'Roaming', 'OmniverseAI');
export const VAULT_DIR = path.join(DATA_DIR, 'vault');
export const DB_PATH = path.join(DATA_DIR, 'router.sqlite');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const DASHBOARD_DIR = path.join(PROJECT_ROOT, 'src', 'dashboard');
export const DATA_FILES_DIR = IS_PACKAGED ? path.join(DATA_DIR, 'data') : path.join(PROJECT_ROOT, 'data');
export const GUIDE_SOURCE_PATH = process.env.OMNIVERSE_GUIDE_SOURCE || 'D:\\free_ai_models_api_productivity_guide.md';
export const GUIDE_COPY_PATH = path.join(DATA_FILES_DIR, 'free-ai-guide.md');

export const APP_VERSION = '1.0.0';

export const DEFAULT_CONFIG: RouterConfig = {
  serverPort: 4310,
  serverHost: '127.0.0.1',
  autoOpenDashboard: true,
  defaultTimeoutMs: 60_000,
  maxRetriesPerModel: 1,
  retryBackoffMs: 800,
  strategy: 'priority',
  simulationMode: false,
  simulationFailures: {},
  dailySpendCapUsd: 0,
  logRetentionDays: 30,
  healthProbeOnIdleMs: 0,
};

export const COOLDOWN_MS: Record<string, number> = {
  rate_limit: 60_000,
  quota: 15 * 60_000,
  auth: 30 * 60_000,
  invalid_request: 0,
  context_length: 0,
  empty_response: 30_000,
  timeout: 15_000,
  server_error: 20_000,
  network: 20_000,
  simulated: 10_000,
  unknown: 30_000,
};

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    defaultBaseUrl: 'https://api.openai.com/v1',
    keyPrefix: 'sk-',
    envVars: ['OPENAI_API_KEY'],
    description: 'GPT models via the official OpenAI API.',
    requiresKey: true,
    adapter: 'openai',
    models: [
      { provider: 'openai', model: 'gpt-5', label: 'GPT-5', tier: 'primary', enabled: true, contextWindow: 400_000, maxOutputTokens: 128_000, costPer1MIn: 1.25, costPer1MOut: 10 },
      { provider: 'openai', model: 'gpt-5-mini', label: 'GPT-5 Mini', tier: 'fallback', enabled: true, contextWindow: 400_000, maxOutputTokens: 128_000, costPer1MIn: 0.25, costPer1MOut: 2 },
      { provider: 'openai', model: 'gpt-4o-mini', label: 'GPT-4o Mini', tier: 'budget', enabled: true, contextWindow: 128_000, maxOutputTokens: 16_384, costPer1MIn: 0.15, costPer1MOut: 0.6 },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    keyPrefix: 'sk-ant-',
    envVars: ['ANTHROPIC_API_KEY'],
    description: 'Claude models with strong coding and long-context performance.',
    requiresKey: true,
    adapter: 'anthropic',
    models: [
      { provider: 'anthropic', model: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', tier: 'primary', enabled: true, contextWindow: 200_000, maxOutputTokens: 64_000, costPer1MIn: 3, costPer1MOut: 15 },
      { provider: 'anthropic', model: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', tier: 'fallback', enabled: true, contextWindow: 200_000, maxOutputTokens: 64_000, costPer1MIn: 0.8, costPer1MOut: 4 },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    keyUrl: 'https://aistudio.google.com/app/apikey',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyPrefix: 'AIza',
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
    description: 'Gemini models with generous free tier and large context.',
    requiresKey: true,
    adapter: 'gemini',
    models: [
      { provider: 'gemini', model: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', tier: 'primary', enabled: true, contextWindow: 1_048_576, maxOutputTokens: 65_536, costPer1MIn: 1.25, costPer1MOut: 10 },
      { provider: 'gemini', model: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', tier: 'fallback', enabled: true, contextWindow: 1_048_576, maxOutputTokens: 65_536, costPer1MIn: 0.3, costPer1MOut: 2.5 },
      { provider: 'gemini', model: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', tier: 'budget', enabled: true, contextWindow: 1_048_576, maxOutputTokens: 65_536, costPer1MIn: 0.1, costPer1MOut: 0.4 },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    keyPrefix: 'sk-',
    envVars: ['DEEPSEEK_API_KEY'],
    description: 'Low-cost general and reasoning models (OpenAI-compatible).',
    requiresKey: true,
    adapter: 'openai',
    models: [
      { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat', tier: 'fallback', enabled: true, contextWindow: 64_000, maxOutputTokens: 8_192, costPer1MIn: 0.28, costPer1MOut: 0.42 },
      { provider: 'deepseek', model: 'deepseek-reasoner', label: 'DeepSeek Reasoner', tier: 'fallback', enabled: true, contextWindow: 64_000, maxOutputTokens: 8_192, costPer1MIn: 0.55, costPer1MOut: 2.19 },
    ],
  },
  {
    id: 'groq',
    name: 'Groq',
    keyUrl: 'https://console.groq.com/keys',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    keyPrefix: 'gsk_',
    envVars: ['GROQ_API_KEY'],
    description: 'Ultra-fast inference with strict rate limits (OpenAI-compatible).',
    requiresKey: true,
    adapter: 'openai',
    models: [
      { provider: 'groq', model: 'openai/gpt-oss-120b', label: 'Groq · gpt-oss-120b (free tier)', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 32_768, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'groq', model: 'openai/gpt-oss-20b', label: 'Groq · gpt-oss-20b (free tier)', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 32_768, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'groq', model: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 32_768, costPer1MIn: 0.59, costPer1MOut: 0.99 },
      { provider: 'groq', model: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', tier: 'budget', enabled: true, contextWindow: 128_000, maxOutputTokens: 8_192, costPer1MIn: 0.05, costPer1MOut: 0.08 },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    keyUrl: 'https://openrouter.ai/keys',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    keyPrefix: 'sk-or-',
    envVars: ['OPENROUTER_API_KEY'],
    description: 'One key for hundreds of models across many providers.',
    requiresKey: true,
    adapter: 'openai',
    models: [
      { provider: 'openrouter', model: 'openrouter/free', label: 'OpenRouter Free (auto)', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 16_384, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'openrouter', model: 'openai/gpt-5-mini', label: 'OpenRouter · GPT-5 Mini', tier: 'fallback', enabled: true, contextWindow: 400_000, maxOutputTokens: 128_000 },
      { provider: 'openrouter', model: 'google/gemini-2.5-flash', label: 'OpenRouter · Gemini 2.5 Flash', tier: 'budget', enabled: true, contextWindow: 1_048_576, maxOutputTokens: 65_536 },
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    keyUrl: 'https://console.mistral.ai/api-keys',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    envVars: ['MISTRAL_API_KEY'],
    description: 'European-hosted Mistral models (OpenAI-compatible).',
    requiresKey: true,
    adapter: 'openai',
    models: [
      { provider: 'mistral', model: 'mistral-large-latest', label: 'Mistral Large', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 32_768, costPer1MIn: 2, costPer1MOut: 6 },
      { provider: 'mistral', model: 'mistral-small-latest', label: 'Mistral Small', tier: 'budget', enabled: true, contextWindow: 128_000, maxOutputTokens: 32_768, costPer1MIn: 0.2, costPer1MOut: 0.6 },
    ],
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    keyUrl: 'https://console.x.ai',
    defaultBaseUrl: 'https://api.x.ai/v1',
    envVars: ['XAI_API_KEY'],
    description: 'Grok models (OpenAI-compatible).',
    requiresKey: true,
    adapter: 'openai',
    models: [
      { provider: 'xai', model: 'grok-4', label: 'Grok 4', tier: 'fallback', enabled: true, contextWindow: 256_000, maxOutputTokens: 64_000 },
      { provider: 'xai', model: 'grok-3-mini', label: 'Grok 3 Mini', tier: 'budget', enabled: true, contextWindow: 131_072, maxOutputTokens: 32_768 },
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    keyUrl: 'https://ollama.com/download',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    envVars: ['OLLAMA_HOST'],
    description: 'Run models locally for free — no API key needed.',
    requiresKey: false,
    adapter: 'openai',
    models: [
      { provider: 'ollama', model: 'qwen3.5:9b', label: 'Ollama · Qwen 3.5 9B (local)', tier: 'budget', enabled: false, contextWindow: 128_000, maxOutputTokens: 8_192, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'ollama', model: 'gpt-oss:20b', label: 'Ollama · gpt-oss 20B (local)', tier: 'budget', enabled: false, contextWindow: 128_000, maxOutputTokens: 8_192, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'ollama', model: 'llama3.2', label: 'Ollama · Llama 3.2', tier: 'budget', enabled: false, contextWindow: 128_000, maxOutputTokens: 8_192, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
  // --- Free-tier providers from free_ai_models_api_productivity_guide.md ---
  {
    id: 'lmstudio',
    name: 'LM Studio (Local)',
    keyUrl: 'https://lmstudio.ai/download',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    envVars: [],
    description: 'Run local open-weight models offline with zero API keys and full privacy.',
    requiresKey: false,
    adapter: 'openai',
    hiddenByDefault: true,
    models: [
      { provider: 'lmstudio', model: 'local-model', label: 'LM Studio · Local model', tier: 'budget', enabled: true, contextWindow: 128_000, maxOutputTokens: 8_192, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare Workers AI',
    keyUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    defaultBaseUrl: 'https://api.cloudflare.com/client/v4/accounts/YOUR_ACCOUNT_ID/ai/v1',
    baseUrlHint: 'Replace YOUR_ACCOUNT_ID with your Cloudflare account ID in the Base URL field.',
    envVars: ['CLOUDFLARE_API_TOKEN'],
    description: '10,000 Neurons/day free edge inference for lightweight bots and summarization.',
    requiresKey: true,
    adapter: 'openai',
    hiddenByDefault: true,
    models: [
      { provider: 'cloudflare', model: '@cf/meta/llama-3.1-8b-instruct-fast', label: 'Workers AI · Llama 3.1 8B', tier: 'budget', enabled: true, contextWindow: 32_000, maxOutputTokens: 4_096, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    keyUrl: 'https://cloud.cerebras.ai',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    envVars: ['CEREBRAS_API_KEY'],
    description: 'Up to 1M tokens/day on gpt-oss-120b + $5 trial credit; very high throughput coding.',
    requiresKey: true,
    adapter: 'openai',
    hiddenByDefault: true,
    models: [
      { provider: 'cerebras', model: 'gpt-oss-120b', label: 'Cerebras · gpt-oss-120b', tier: 'primary', enabled: true, contextWindow: 128_000, maxOutputTokens: 32_768, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'cerebras', model: 'qwen-3.8-27b', label: 'Cerebras · Qwen 3.8 27B', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 16_384, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
  {
    id: 'cohere',
    name: 'Cohere',
    keyUrl: 'https://dashboard.cohere.com/api-keys',
    defaultBaseUrl: 'https://api.cohere.com/compatibility/v1',
    envVars: ['COHERE_API_KEY'],
    description: '1,000 free API calls/month; Command models for RAG, search and reranking.',
    requiresKey: true,
    adapter: 'openai',
    hiddenByDefault: true,
    models: [
      { provider: 'cohere', model: 'command-a-03-2025', label: 'Cohere · Command A', tier: 'fallback', enabled: true, contextWindow: 256_000, maxOutputTokens: 8_192, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'cohere', model: 'command-r7b-12-2024', label: 'Cohere · Command R7B', tier: 'budget', enabled: true, contextWindow: 128_000, maxOutputTokens: 4_096, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
  {
    id: 'sambanova',
    name: 'SambaNova Cloud',
    keyUrl: 'https://cloud.sambanova.ai/apis',
    defaultBaseUrl: 'https://api.sambanova.ai/v1',
    envVars: ['SAMBANOVA_API_KEY'],
    description: '20 req/day per model (200k tokens/day) for benchmarking huge open models.',
    requiresKey: true,
    adapter: 'openai',
    hiddenByDefault: true,
    models: [
      { provider: 'sambanova', model: 'gpt-oss-120b', label: 'SambaNova · gpt-oss-120b', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 16_384, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'sambanova', model: 'Meta-Llama-3.3-70B-Instruct', label: 'SambaNova · Llama 3.3 70B', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 8_192, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    keyUrl: 'https://build.nvidia.com',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    envVars: ['NVIDIA_API_KEY'],
    description: 'Free Developer Program prototyping tier for enterprise open-weight models.',
    requiresKey: true,
    adapter: 'openai',
    hiddenByDefault: true,
    models: [
      { provider: 'nvidia', model: 'meta/llama-3.3-70b-instruct', label: 'NVIDIA NIM · Llama 3.3 70B', tier: 'fallback', enabled: true, contextWindow: 128_000, maxOutputTokens: 8_192, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
  {
    id: 'custom',
    name: 'Custom OpenAI-compatible',
    keyUrl: '',
    envVars: ['CUSTOM_AI_API_KEY'],
    description: 'Any endpoint that speaks the OpenAI Chat Completions API (LM Studio, vLLM, Azure proxy, etc.).',
    requiresKey: false,
    adapter: 'openai',
    models: [],
  },
  {
    id: 'mock',
    name: 'Demo Mode (Offline)',
    keyUrl: '',
    envVars: [],
    description: 'Two free offline demo models to explore failover, cooldowns and streaming with zero API cost.',
    requiresKey: false,
    adapter: 'mock',
    models: [
      { provider: 'mock', model: 'demo-primary', label: 'Demo Primary', tier: 'primary', enabled: false, contextWindow: 128_000, maxOutputTokens: 4_096, costPer1MIn: 0, costPer1MOut: 0 },
      { provider: 'mock', model: 'demo-fallback', label: 'Demo Fallback', tier: 'fallback', enabled: false, contextWindow: 128_000, maxOutputTokens: 4_096, costPer1MIn: 0, costPer1MOut: 0 },
    ],
  },
];

export const PRESET_BY_ID = new Map<ProviderId, ProviderPreset>(
  PROVIDER_PRESETS.map((p) => [p.id, p]),
);

export function ensureDataDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(VAULT_DIR, { recursive: true });
  fs.mkdirSync(DATA_FILES_DIR, { recursive: true });
}

export function loadConfig(): RouterConfig {
  ensureDataDirs();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Partial<RouterConfig>;
    return { ...DEFAULT_CONFIG, ...raw };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: RouterConfig): void {
  ensureDataDirs();
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

export function modelId(provider: ProviderId, model: string): string {
  return `${provider}:${model}`;
}

/** Default priority list: enabled preset models ordered by tier, then provider order. */
export function defaultModels(): ModelConfig[] {
  const models: ModelConfig[] = [];
  let priority = 1;
  for (const preset of PROVIDER_PRESETS) {
    if (preset.hiddenByDefault) continue;
    for (const m of preset.models) {
      models.push({ ...m, id: modelId(preset.id, m.model), priority: priority++ });
    }
  }
  return models;
}

export function maskKey(key: string): string {
  if (!key) return '';
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/** Estimate tokens conservatively when provider doesn't report usage. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}
