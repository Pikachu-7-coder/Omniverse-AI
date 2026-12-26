/** Shared types for the Omniverse AI core, API, CLI and dashboard. */

export type ProviderId =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'deepseek'
  | 'groq'
  | 'openrouter'
  | 'mistral'
  | 'xai'
  | 'ollama'
  | 'lmstudio'
  | 'cloudflare'
  | 'cerebras'
  | 'cohere'
  | 'sambanova'
  | 'nvidia'
  | 'custom'
  | 'mock';

export type ErrorClass =
  | 'rate_limit'
  | 'quota'
  | 'timeout'
  | 'empty_response'
  | 'auth'
  | 'invalid_request'
  | 'context_length'
  | 'server_error'
  | 'network'
  | 'simulated'
  | 'unknown';

export type Tier = 'primary' | 'fallback' | 'budget';
export type RoutingStrategy = 'priority' | 'cost' | 'latency' | 'round_robin';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string; detail?: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface UnifiedRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  tool_choice?: unknown;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  /** Persistent conversation session; preserves history & tool context across failover. */
  sessionId?: string;
  /** Optional hint to start with a specific model, still falling back if it fails. */
  preferModelId?: string;
  /** Set to true to disable writing this request to a session. */
  ephemeral?: boolean;
  /** Populated when the request arrives through a generated Omniverse AI virtual key. */
  clientContext?: ClientContext;
  metadata?: Record<string, unknown>;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated?: boolean;
  costUsd?: number;
}

export interface SwitchInfo {
  from: string;
  to: string;
  reason: ErrorClass;
  message: string;
  at: string;
}

export interface UnifiedResponse {
  id: string;
  provider: ProviderId;
  model: string;
  routeModelId: string;
  content: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage?: TokenUsage;
  latencyMs: number;
  switches: SwitchInfo[];
  sessionId?: string;
}

export interface ModelConfig {
  id: string;
  provider: ProviderId;
  model: string;
  label: string;
  tier: Tier;
  priority: number;
  enabled: boolean;
  /** Optional override of provider default endpoint (OpenAI-compatible or custom). */
  baseUrl?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  costPer1MIn?: number;
  costPer1MOut?: number;
  /** Per-model daily spend cap in USD; 0 or undefined = unlimited. */
  dailyBudgetUsd?: number;
  customHeaders?: Record<string, string>;
}

export interface RouterConfig {
  serverPort: number;
  serverHost: string;
  autoOpenDashboard: boolean;
  defaultTimeoutMs: number;
  maxRetriesPerModel: number;
  retryBackoffMs: number;
  strategy: RoutingStrategy;
  /** Inject failures on chosen models for zero-cost failover testing. */
  simulationMode: boolean;
  simulationFailures: Record<string, ErrorClass>;
  dailySpendCapUsd: number;
  logRetentionDays: number;
  healthProbeOnIdleMs: number;
}

export interface ModelHealth {
  modelId: string;
  cooldownUntil: number;
  cooldownReason?: ErrorClass;
  consecutiveFailures: number;
  lastError?: string;
  lastErrorClass?: ErrorClass;
  lastUsedAt?: number;
  successCount: number;
  failureCount: number;
  totalLatencyMs: number;
  lastLatencyMs?: number;
  status: 'ready' | 'cooldown' | 'disabled' | 'no_key' | 'half_open' | 'budget';
}

export interface ClientContext {
  keyId: string;
  keyName: string;
  chainId?: string;
  chainModelIds?: string[];
  strategy?: RoutingStrategy;
}

export interface VirtualKeyInfo {
  id: string;
  name: string;
  keyPrefix: string;
  keySuffix: string;
  chainId: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt?: number;
  expiresAt?: number;
  dailyLimitUsd: number;
  rateLimitRpm: number;
  requests: number;
  failures: number;
  switches: number;
  totalTokens: number;
  costUsd: number;
  dailyDate?: string;
  dailyCostUsd: number;
  status: 'active' | 'disabled' | 'revoked' | 'expired' | 'limit_reached';
}

export interface VirtualKeyCreated {
  key: string;
  info: VirtualKeyInfo;
}

export interface RouterEvent {
  id: number;
  ts: number;
  type: 'attempt' | 'success' | 'switch' | 'cooldown' | 'error' | 'test' | 'config' | 'key' | 'session' | 'system';
  keyName?: string;
  modelId?: string;
  provider?: ProviderId;
  errorClass?: ErrorClass;
  message: string;
  durationMs?: number;
  usage?: TokenUsage;
  switches?: SwitchInfo[];
}

export interface Session {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
  lastModelId?: string;
  switches: SwitchInfo[];
}

export interface ProviderPreset {
  id: ProviderId;
  name: string;
  keyUrl: string;
  defaultBaseUrl?: string;
  keyPrefix?: string;
  envVars: string[];
  description: string;
  requiresKey: boolean;
  models: Array<Omit<ModelConfig, 'id' | 'priority'> & { id?: string }>;
  /** OpenAI-compatible providers share the same adapter. */
  adapter: 'openai' | 'anthropic' | 'gemini' | 'mock';
  /** True for guide-discovered providers: only added when the user opts in or pastes a key. */
  hiddenByDefault?: boolean;
  /** Hint shown in the setup wizard when the endpoint needs an account ID in the URL. */
  baseUrlHint?: string;
}

export interface VaultKeyRecord {
  provider: ProviderId;
  apiKey: string;
  baseUrl?: string;
  addedAt?: number;
  source: 'vault' | 'env';
}

export interface RouterErrorDetails {
  errorClass: ErrorClass;
  message: string;
  status?: number;
  retryAfterMs?: number;
  provider?: ProviderId;
  model?: string;
}

export class RouterError extends Error {
  readonly errorClass: ErrorClass;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly provider?: ProviderId;
  readonly model?: string;

  constructor(details: RouterErrorDetails) {
    super(details.message);
    this.name = 'RouterError';
    this.errorClass = details.errorClass;
    this.status = details.status;
    this.retryAfterMs = details.retryAfterMs;
    this.provider = details.provider;
    this.model = details.model;
  }
}
