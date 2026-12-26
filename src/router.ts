import crypto from 'node:crypto';
import {
  APP_VERSION,
  COOLDOWN_MS,
  PRESET_BY_ID,
  PROJECT_ROOT,
  defaultModels,
  ensureDataDirs,
  estimateTokens,
  loadConfig,
  maskKey,
  modelId as makeModelId,
  saveConfig,
} from './config.js';
import { getAdapter, fetchProviderModels } from './adapters/index.js';
import type { StreamDelta } from './adapters/base.js';
import { Store } from './store.js';
import { redactSecrets, KeyVault } from './vault.js';
import {
  RouterError,
  type ChatMessage,
  type ErrorClass,
  type ModelConfig,
  type ModelHealth,
  type ProviderId,
  type RouterConfig,
  type RouterEvent,
  type RoutingStrategy,
  type Session,
  type SwitchInfo,
  type TokenUsage,
  type UnifiedRequest,
  type UnifiedResponse,
} from './types.js';

export interface StreamCallbacks {
  onAttempt?: (info: { modelId: string; provider: ProviderId; model: string; attempt: number }) => void;
  onDelta?: (delta: { content?: string; toolCalls?: any[] }) => void;
  onSwitch?: (info: SwitchInfo & { interrupted: boolean }) => void;
  onDone?: (response: UnifiedResponse) => void;
  onError?: (error: { errorClass: ErrorClass; message: string; details: FailureDetail[] }) => void;
}

export interface FailureDetail {
  modelId: string;
  provider: ProviderId;
  model: string;
  errorClass: ErrorClass;
  message: string;
}

export interface HealthSnapshotEntry extends ModelHealth {
  avgLatencyMs?: number;
  successRate?: number;
  dailyCostUsd: number;
  dailyBudgetUsd?: number;
}

/** Errors where backing off and retrying the same model is worthwhile. Rate limits/quota go straight to the next model. */
const RETRYABLE_CLASSES: ErrorClass[] = ['timeout', 'server_error', 'network', 'empty_response'];

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function toRouterError(err: unknown, provider?: ProviderId, model?: string): RouterError {
  if (err instanceof RouterError) return err;
  return new RouterError({
    errorClass: 'unknown',
    message: errorMessage(err),
    provider,
    model,
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new RouterError({ errorClass: 'unknown', message: 'Request cancelled' }));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RouterError({ errorClass: 'unknown', message: 'Request cancelled' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class ModelRouter {
  readonly store: Store;
  readonly vault: KeyVault;
  private config: RouterConfig;
  private healthCache: Map<string, ModelHealth>;
  private roundRobinIndex = 0;
  private oneShotFailures = new Map<string, ErrorClass>();
  private simulatedSkipRetry = new Set<string>();
  private readonly listeners = new Set<(event: RouterEvent) => void>();

  constructor(store = new Store(), vault = new KeyVault(), config = loadConfig()) {
    ensureDataDirs();
    this.store = store;
    this.vault = vault;
    this.config = config;
    this.healthCache = store.getAllHealth();
    if (store.getModels().length === 0) {
      store.saveModels(defaultModels());
      this.log('system', 'Initialized default model priority list');
    }
    this.store.pruneEvents(config.logRetentionDays);
  }

  onEvent(listener: (event: RouterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Append a redacted event to the log and notify live listeners. */
  log(
    type: RouterEvent['type'],
    message: string,
    extra: Partial<Omit<RouterEvent, 'id' | 'ts' | 'type' | 'message'>> = {},
  ): RouterEvent {
    const safeMessage = redactSecrets(message, this.vault);
    const event = this.store.logEvent({ ts: Date.now(), type, message: safeMessage, ...extra });
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let a listener break routing.
      }
    }
    return event;
  }

  getConfig(): RouterConfig {
    return { ...this.config, simulationFailures: { ...this.config.simulationFailures } };
  }

  updateConfig(patch: Partial<RouterConfig>): RouterConfig {
    const strategies: RoutingStrategy[] = ['priority', 'cost', 'latency', 'round_robin'];
    if (patch.strategy && !strategies.includes(patch.strategy)) {
      throw new Error(`Invalid strategy: ${patch.strategy}`);
    }
    for (const [key, min, max] of [
      ['serverPort', 1, 65535],
      ['defaultTimeoutMs', 1000, 600_000],
      ['maxRetriesPerModel', 0, 5],
      ['retryBackoffMs', 50, 60_000],
      ['dailySpendCapUsd', 0, 1_000_000],
      ['logRetentionDays', 0, 3650],
    ] as const) {
      const value = (patch as any)[key];
      if (value !== undefined && (!Number.isFinite(value) || value < min || value > max)) {
        throw new Error(`${key} must be between ${min} and ${max}`);
      }
    }
    this.config = { ...this.config, ...patch };
    saveConfig(this.config);
    this.log('config', `Updated settings (${Object.keys(patch).join(', ')})`);
    return this.getConfig();
  }

  getModels(): ModelConfig[] {
    return this.store.getModels();
  }

  getModel(id: string): ModelConfig | undefined {
    return this.getModels().find((m) => m.id === id);
  }

  addOrUpdateModel(model: ModelConfig): ModelConfig {
    if (!model.provider || !model.model) throw new Error('provider and model are required');
    if (!PRESET_BY_ID.has(model.provider)) throw new Error(`Unknown provider: ${model.provider}`);
    const normalized: ModelConfig = {
      ...model,
      id: model.id || makeModelId(model.provider, model.model),
      label: model.label || model.model,
      tier: model.tier || 'fallback',
      enabled: model.enabled ?? true,
      priority: model.priority || (this.getModels().length + 1),
    };
    this.store.saveModel(normalized);
    this.log('config', `${this.getModels().some((m) => m.id === normalized.id) ? 'Updated' : 'Added'} model ${normalized.label}`, { modelId: normalized.id, provider: normalized.provider });
    return normalized;
  }

  deleteModel(id: string): boolean {
    if (!this.getModel(id)) return false;
    this.store.deleteModel(id);
    this.healthCache.delete(id);
    this.log('config', `Removed model ${id}`, { modelId: id });
    return true;
  }

  /** Replaces the entire priority list (used when applying a guide fallback chain). */
  saveModels(models: ModelConfig[]): ModelConfig[] {
    this.store.saveModels(models);
    this.log('config', `Updated model priority list (${models.length} models)`);
    return this.getModels();
  }

  reorderModels(ids: string[]): ModelConfig[] {
    const models = this.getModels();
    const order = new Map(ids.map((id, i) => [id, i + 1]));
    for (const m of models) {
      m.priority = order.get(m.id) ?? 999;
      this.store.saveModel(m);
    }
    this.log('config', 'Reordered model priority list');
    return this.getModels();
  }

  async addKey(provider: ProviderId, apiKey: string, baseUrl?: string, testConnection = false): Promise<{
    provider: ProviderId;
    masked: string;
    source: 'vault';
    addedModels: string[];
    test?: { ok: boolean; latencyMs: number; message?: string };
  }> {
    const preset = PRESET_BY_ID.get(provider);
    if (!preset) throw new Error(`Unknown provider: ${provider}`);
    const hadRealKey = this.listKeys().some((k) => k.provider !== 'mock');
    this.vault.setKey(provider, apiKey, baseUrl);
    if (!hadRealKey && provider !== 'mock') {
      // Turn off offline demo models once the user connects a real provider.
      for (const m of this.getModels().filter((m) => m.provider === 'mock')) {
        this.store.saveModel({ ...m, enabled: false });
      }
    }
    this.log('key', `Stored encrypted API key for ${preset.name}`, { provider });

    const addedModels: string[] = [];
    const existing = this.getModels();
    const defaults = preset.models.map((m) => ({ ...m, provider, id: makeModelId(provider, m.model) }));
    const toAdd = defaults.filter((m) => !existing.some((e) => e.id === m.id));
    if (toAdd.length) {
      for (const m of toAdd) {
        const created = this.addOrUpdateModel({ ...m, priority: existing.length + addedModels.length + 1 });
        addedModels.push(created.id);
      }
    }
    if (provider === 'custom' && baseUrl && !existing.some((m) => m.provider === 'custom')) {
      const created = this.addOrUpdateModel({
        id: `custom:custom-model`,
        provider: 'custom',
        model: 'custom-model',
        label: 'Custom endpoint',
        tier: 'fallback',
        priority: this.getModels().length + 1,
        enabled: true,
        baseUrl,
      });
      addedModels.push(created.id);
    }

    let test: Awaited<ReturnType<ModelRouter['testModel']>> | undefined;
    if (testConnection) {
      const target = addedModels[0] || this.getModels().find((m) => m.provider === provider)?.id;
      if (target) test = await this.testModel(target);
    }
    return { provider, masked: maskKey(apiKey), source: 'vault', addedModels, test };
  }

  removeKey(provider: ProviderId): boolean {
    const removed = this.vault.removeKey(provider);
    if (removed) this.log('key', `Removed API key for ${PRESET_BY_ID.get(provider)?.name || provider}`, { provider });
    return removed;
  }

  listKeys() {
    return this.vault.listKeys();
  }

  async discoverProviderModels(provider: ProviderId): Promise<string[]> {
    const key = this.vault.getKey(provider);
    if (!key && PRESET_BY_ID.get(provider)?.requiresKey) {
      throw new Error(`Add an API key for ${PRESET_BY_ID.get(provider)?.name || provider} first`);
    }
    return fetchProviderModels(provider, key?.apiKey ?? '', this.vault.getBaseUrl(provider));
  }

  private getHealth(modelId: string): ModelHealth {
    let h = this.healthCache.get(modelId);
    if (!h) {
      h = {
        modelId,
        cooldownUntil: 0,
        consecutiveFailures: 0,
        successCount: 0,
        failureCount: 0,
        totalLatencyMs: 0,
        status: 'ready',
      };
      this.healthCache.set(modelId, h);
    }
    return h;
  }

  private saveHealth(h: ModelHealth): void {
    this.healthCache.set(h.modelId, h);
    this.store.saveHealth(h);
  }

  /** Enriched health snapshot for the dashboard. */
  getHealthSnapshot(): HealthSnapshotEntry[] {
    const models = this.getModels();
    const daily = new Map(this.store.getDailyUsage().map((u) => [u.modelId, u.costUsd]));
    return models.map((m) => {
      const raw = this.getHealth(m.id);
      const key = this.vault.getKey(m.provider);
      const now = Date.now();
      let status: ModelHealth['status'] = 'ready';
      if (!m.enabled) status = 'disabled';
      else if (raw.cooldownUntil > now) status = 'cooldown';
      else if (m.dailyBudgetUsd && m.dailyBudgetUsd > 0 && (daily.get(m.id) ?? 0) >= m.dailyBudgetUsd) status = 'budget';
      else if (PRESET_BY_ID.get(m.provider)?.requiresKey && !key) status = 'no_key';
      else if (raw.consecutiveFailures > 0 && raw.cooldownUntil <= now) status = 'half_open';
      return {
        ...raw,
        status,
        cooldownUntil: raw.cooldownUntil > now ? raw.cooldownUntil : 0,
        avgLatencyMs: raw.successCount ? Math.round(raw.totalLatencyMs / raw.successCount) : undefined,
        successRate: raw.successCount + raw.failureCount
          ? Math.round((raw.successCount / (raw.successCount + raw.failureCount)) * 100)
          : undefined,
        dailyCostUsd: daily.get(m.id) ?? 0,
        dailyBudgetUsd: m.dailyBudgetUsd,
      };
    });
  }

  getStats() {
    const today = this.store.getTodayRequests();
    const events = this.store.listEvents(500);
    const switches = events.filter((e) => e.type === 'switch').length;
    const health = this.getHealthSnapshot();
    const lastSuccess = [...events].reverse().find((e) => e.type === 'success');
    const active = health.find((h) => h.modelId === lastSuccess?.modelId && h.status === 'ready')
      ?? health.find((h) => h.status === 'ready' || h.status === 'half_open');
    const avgLatencyMs = health.length
      ? Math.round(health.reduce((sum, h) => sum + h.totalLatencyMs, 0) / Math.max(1, health.reduce((sum, h) => sum + h.successCount, 0)))
      : 0;
    return {
      ...today,
      switches,
      avgLatencyMs: Number.isFinite(avgLatencyMs) ? avgLatencyMs : 0,
      activeModelId: active?.modelId,
      readyModels: health.filter((h) => h.status === 'ready' || h.status === 'half_open').length,
      totalModels: health.length,
      configuredProviders: this.listKeys().length,
      vaultProtection: this.vault.protection,
      appVersion: APP_VERSION,
    };
  }

  /** Queue a one-shot simulated failure for zero-cost failover testing. */
  simulateOnce(modelId: string, errorClass: ErrorClass = 'rate_limit'): void {
    this.oneShotFailures.set(modelId, errorClass);
    this.log('test', `Queued simulated ${errorClass} for ${modelId}`, { modelId, errorClass });
  }

  clearSimulations(): void {
    this.oneShotFailures.clear();
    this.updateConfig({ simulationMode: false, simulationFailures: {} });
  }

  /** Toggle the zero-cost offline demo models (always placed last in priority). */
  setDemoMode(enabled: boolean): ModelConfig[] {
    const models = this.getModels();
    const real = models.filter((m) => m.provider !== 'mock').sort((a, b) => a.priority - b.priority);
    const demos = models.filter((m) => m.provider === 'mock').sort((a, b) => a.priority - b.priority);
    real.forEach((m, i) => this.store.saveModel({ ...m, priority: i + 1 }));
    demos.forEach((m, i) => this.store.saveModel({ ...m, enabled, priority: real.length + i + 1 }));
    if (enabled) this.resetCooldowns('mock:demo-primary');
    this.log('config', enabled ? 'Enabled zero-cost Demo Mode' : 'Disabled Demo Mode');
    return this.getModels();
  }

  resetCooldowns(modelId?: string): number {
    const before = this.getHealthSnapshot().filter((h) => h.status === 'cooldown').length;
    this.store.resetCooldowns(modelId);
    this.healthCache = this.store.getAllHealth();
    this.log('system', modelId ? `Reset cooldown for ${modelId}` : 'Reset all model cooldowns', { modelId });
    return before;
  }

  async testModel(modelId: string): Promise<{ ok: boolean; modelId: string; latencyMs: number; content?: string; errorClass?: ErrorClass; message?: string }> {
    const model = this.getModel(modelId);
    if (!model) throw new Error(`Unknown model: ${modelId}`);
    const key = this.vault.getKey(model.provider);
    if (!key && PRESET_BY_ID.get(model.provider)?.requiresKey) {
      return { ok: false, modelId, latencyMs: 0, errorClass: 'auth', message: `No API key configured for ${model.provider}` };
    }
    const start = Date.now();
    const request: UnifiedRequest = {
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      maxTokens: 16,
      temperature: 0,
      ephemeral: true,
    };
    try {
      this.checkSimulation(model);
      const result = await getAdapter(model.provider).complete({
        model,
        apiKey: key?.apiKey,
        baseUrl: model.baseUrl || this.vault.getBaseUrl(model.provider),
        request,
        signal: new AbortController().signal,
        timeoutMs: Math.min(this.config.defaultTimeoutMs, 25_000),
      });
      const latencyMs = Date.now() - start;
      const h = this.getHealth(modelId);
      h.lastUsedAt = Date.now();
      h.lastLatencyMs = latencyMs;
      h.successCount += 1;
      h.totalLatencyMs += latencyMs;
      h.consecutiveFailures = 0;
      h.cooldownUntil = 0;
      this.saveHealth(h);
      this.log('test', `Connection test passed for ${model.label} (${latencyMs}ms)`, { modelId, provider: model.provider, durationMs: latencyMs });
      return { ok: true, modelId, latencyMs, content: redactSecrets(result.content.slice(0, 80), this.vault) };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const e = toRouterError(err, model.provider, model.model);
      const safeMessage = redactSecrets(`${e.errorClass}: ${e.message}`, this.vault);
      this.log('test', `Connection test failed for ${model.label}: ${safeMessage}`, {
        modelId, provider: model.provider, errorClass: e.errorClass, durationMs: latencyMs,
      });
      return { ok: false, modelId, latencyMs, errorClass: e.errorClass, message: safeMessage };
    }
  }

  private checkSimulation(model: ModelConfig): void {
    const oneShot = this.oneShotFailures.get(model.id);
    if (oneShot) {
      this.oneShotFailures.delete(model.id);
      this.simulatedSkipRetry.add(model.id);
      throw new RouterError({
        errorClass: oneShot,
        message: `Simulated ${oneShot} failure on ${model.label}`,
        provider: model.provider,
        model: model.model,
      });
    }
    if (this.config.simulationMode) {
      const configured = this.config.simulationFailures[model.id];
      if (configured) {
        this.simulatedSkipRetry.add(model.id);
        throw new RouterError({
          errorClass: configured,
          message: `Simulated ${configured} failure on ${model.label}`,
          provider: model.provider,
          model: model.model,
        });
      }
    }
  }

  private estimateInputTokens(messages: ChatMessage[]): number {
    return estimateTokens(messages.map((m) =>
      (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')) +
      JSON.stringify(m.tool_calls ?? []),
    ).join('\n'));
  }

  private selectCandidates(request: UnifiedRequest, messages: ChatMessage[]): ModelConfig[] {
    const now = Date.now();
    const models = this.getModels().filter((m) => {
      if (!m.enabled) return false;
      const key = this.vault.getKey(m.provider);
      if (PRESET_BY_ID.get(m.provider)?.requiresKey && !key) return false;
      const h = this.getHealth(m.id);
      if (h.cooldownUntil > now) return false;
      if (m.dailyBudgetUsd && m.dailyBudgetUsd > 0 && this.store.getTodaySpend(m.id) >= m.dailyBudgetUsd) return false;
      return true;
    });

    const inputTokens = this.estimateInputTokens(messages);
    const withinContext = models.filter((m) => !m.contextWindow || inputTokens < m.contextWindow * 0.95);
    const list = withinContext.length ? withinContext : models;

    if (this.config.strategy === 'cost') {
      list.sort((a, b) => {
        const aCost = (inputTokens * (a.costPer1MIn ?? 0)) / 1_000_000;
        const bCost = (inputTokens * (b.costPer1MIn ?? 0)) / 1_000_000;
        return aCost - bCost || a.priority - b.priority;
      });
    } else if (this.config.strategy === 'latency') {
      list.sort((a, b) => {
        const aLat = this.getHealth(a.id).lastLatencyMs ?? Number.MAX_SAFE_INTEGER;
        const bLat = this.getHealth(b.id).lastLatencyMs ?? Number.MAX_SAFE_INTEGER;
        return aLat - bLat || a.priority - b.priority;
      });
    } else if (this.config.strategy === 'round_robin') {
      const ordered = [...list].sort((a, b) => a.priority - b.priority);
      const offset = this.roundRobinIndex++ % Math.max(1, ordered.length);
      list.splice(0, list.length, ...ordered.slice(offset), ...ordered.slice(0, offset));
    } else {
      list.sort((a, b) => a.priority - b.priority);
    }

    if (request.clientContext?.chainModelIds?.length) {
      const chainOrder = request.clientContext.chainModelIds;
      const prioritized = chainOrder
        .map((id) => list.find((m) => m.id === id))
        .filter((m): m is ModelConfig => !!m);
      const rest = list.filter((m) => !chainOrder.includes(m.id));
      list.splice(0, list.length, ...prioritized, ...rest);
    }
    if (request.preferModelId) {
      const idx = list.findIndex((m) => m.id === request.preferModelId);
      if (idx > 0) list.unshift(...list.splice(idx, 1));
    }
    return list;
  }

  private recordFailure(model: ModelConfig, err: RouterError): void {
    const h = this.getHealth(model.id);
    h.failureCount += 1;
    h.consecutiveFailures += 1;
    h.lastError = redactSecrets(err.message, this.vault).slice(0, 300);
    h.lastErrorClass = err.errorClass;
    h.lastUsedAt = Date.now();
    const base = err.retryAfterMs ?? COOLDOWN_MS[err.errorClass] ?? 30_000;
    const backoff = RETRYABLE_CLASSES.includes(err.errorClass)
      ? Math.min(base * Math.pow(2, Math.min(3, h.consecutiveFailures - 1)), 15 * 60_000)
      : base;
    h.cooldownUntil = Date.now() + backoff;
    h.cooldownReason = err.errorClass;
    this.saveHealth(h);
    this.store.recordUsage(model.id, { failed: true });
    this.log('cooldown', `${model.label} on cooldown for ${Math.round(backoff / 1000)}s (${err.errorClass}: ${err.message})`, {
      modelId: model.id, provider: model.provider, errorClass: err.errorClass,
    });
  }

  private recordSuccess(model: ModelConfig, latencyMs: number, usage?: TokenUsage): void {
    const h = this.getHealth(model.id);
    h.successCount += 1;
    h.consecutiveFailures = 0;
    h.cooldownUntil = 0;
    h.cooldownReason = undefined;
    h.lastError = undefined;
    h.lastErrorClass = undefined;
    h.lastUsedAt = Date.now();
    h.lastLatencyMs = latencyMs;
    h.totalLatencyMs += latencyMs;
    this.saveHealth(h);
    this.store.recordUsage(model.id, {
      promptTokens: usage?.promptTokens,
      completionTokens: usage?.completionTokens,
      costUsd: usage?.costUsd,
    });
  }

  private loadOrCreateSession(sessionId: string, firstUserMessage: string): Session {
    const existing = this.store.getSession(sessionId);
    if (existing) return existing;
    const now = Date.now();
    const session: Session = {
      id: sessionId,
      title: firstUserMessage.slice(0, 60) || 'New conversation',
      messages: [],
      createdAt: now,
      updatedAt: now,
      switches: [],
    };
    this.store.saveSession(session);
    return session;
  }

  private sessionTitle(messages: ChatMessage[]): string {
    const first = messages.find((m) => m.role === 'user');
    const text = typeof first?.content === 'string'
      ? first.content
      : Array.isArray(first?.content)
        ? first.content.map((p) => p.text ?? '').join('')
        : '';
    return text.trim().slice(0, 60) || 'New conversation';
  }

  /**
   * Unified entry point. Preserves conversation history, tool-call context and
   * user state across every provider switch so the task never restarts.
   */
  async chat(request: UnifiedRequest, callbacks: StreamCallbacks = {}, externalSignal?: AbortSignal): Promise<UnifiedResponse> {
    const start = Date.now();
    this.simulatedSkipRetry.clear();
    const sessionId = request.sessionId || (request.ephemeral ? undefined : `sess_${crypto.randomBytes(6).toString('hex')}`);
    const session = sessionId ? this.loadOrCreateSession(sessionId, this.sessionTitle(request.messages)) : undefined;
    // Accept both incremental turns and clients that re-send full conversation history.
    let newMessages = request.messages;
    if (session && session.messages.length && request.messages.length > session.messages.length) {
      const prefixMatches = session.messages.every(
        (m, i) => m.role === request.messages[i]?.role && m.content === request.messages[i]?.content,
      );
      if (prefixMatches) newMessages = request.messages.slice(session.messages.length);
    }
    const messages: ChatMessage[] = [
      ...(session?.messages ?? []),
      ...newMessages,
    ];
    const effectiveRequest: UnifiedRequest = { ...request, messages, sessionId };
    const switches: SwitchInfo[] = [];
    const failures: FailureDetail[] = [];
    const keyName = request.clientContext?.keyName;
    const logEvent = (
      type: RouterEvent['type'],
      message: string,
      extra: Partial<Omit<RouterEvent, 'id' | 'ts' | 'type' | 'message'>> = {},
    ) => this.log(type, message, { keyName, ...extra });
    if (this.config.dailySpendCapUsd > 0 && this.store.getTodaySpend() >= this.config.dailySpendCapUsd) {
      const message = `Global daily spend cap reached ($${this.config.dailySpendCapUsd}). Increase it in Integrations → Settings.`;
      logEvent('error', message);
      callbacks.onError?.({ errorClass: 'quota', message, details: failures });
      throw new RouterError({ errorClass: 'quota', message });
    }
    const candidates = this.selectCandidates(effectiveRequest, messages);

    if (!candidates.length) {
      const noKey = this.getModels().some((m) => m.enabled && PRESET_BY_ID.get(m.provider)?.requiresKey && !this.vault.getKey(m.provider));
      const message = noKey
        ? 'No ready model: add at least one API key in Setup, or reset cooldowns.'
        : 'No ready model available: all models are disabled, on cooldown, or over their daily budget. Try "Reset cooldowns".';
      logEvent('error', message);
      const err = new RouterError({ errorClass: 'unknown', message });
      callbacks.onError?.({ errorClass: 'unknown', message, details: failures });
      throw err;
    }

    let emittedAnyDelta = false;
    let attemptNumber = 0;

    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const key = this.vault.getKey(model.provider);
      const baseUrl = model.baseUrl || this.vault.getBaseUrl(model.provider);
      const adapter = getAdapter(model.provider);

      const maxAttempts = 1 + this.config.maxRetriesPerModel;
      for (let retry = 0; retry < maxAttempts; retry++) {
        if (externalSignal?.aborted) {
          throw new RouterError({ errorClass: 'unknown', message: 'Request cancelled' });
        }
        attemptNumber++;
        const attemptStart = Date.now();
        let firstTokenSeen = false;
        callbacks.onAttempt?.({ modelId: model.id, provider: model.provider, model: model.model, attempt: attemptNumber });
        logEvent('attempt', `Trying ${model.label}${retry ? ` (retry ${retry})` : ''}`, { modelId: model.id, provider: model.provider });

        try {
          this.checkSimulation(model);
          const result = await adapter.complete({
            model,
            apiKey: key?.apiKey,
            baseUrl,
            request: effectiveRequest,
            signal: externalSignal ?? new AbortController().signal,
            timeoutMs: this.config.defaultTimeoutMs,
            onDelta: (delta: StreamDelta) => {
              if (delta.content || delta.toolCalls) {
                firstTokenSeen = true;
                emittedAnyDelta = true;
              }
              callbacks.onDelta?.(delta);
            },
          });
          const latencyMs = Date.now() - attemptStart;
          this.recordSuccess(model, latencyMs, result.usage);

          if (session) {
            // Re-read and write in one synchronous block so concurrent requests
            // sharing a session never overwrite each other's turns.
            const latest = this.store.getSession(session.id) ?? session;
            latest.messages.push(...newMessages, {
              role: 'assistant',
              content: result.content || null,
              tool_calls: result.toolCalls.length ? result.toolCalls : undefined,
            });
            latest.lastModelId = model.id;
            latest.switches.push(...switches);
            latest.updatedAt = Date.now();
            if (latest.messages.length <= 2) latest.title = this.sessionTitle(newMessages);
            this.store.saveSession(latest);
            session.messages = latest.messages;
            session.switches = latest.switches;
          }

          const response: UnifiedResponse = {
            id: `resp_${crypto.randomBytes(8).toString('hex')}`,
            provider: model.provider,
            model: result.rawModel || model.model,
            routeModelId: model.id,
            content: result.content,
            toolCalls: result.toolCalls,
            finishReason: result.finishReason,
            usage: result.usage,
            latencyMs: Date.now() - start,
            switches,
            sessionId,
          };
          logEvent('success', `Answered with ${model.label} in ${latencyMs}ms${switches.length ? ` after ${switches.length} switch(es)` : ''}`, {
            modelId: model.id,
            provider: model.provider,
            durationMs: latencyMs,
            usage: result.usage,
            switches: switches.length ? switches : undefined,
          });
          callbacks.onDone?.(response);
          return response;
        } catch (err) {
          if (externalSignal?.aborted) {
            callbacks.onError?.({ errorClass: 'unknown', message: 'Request cancelled', details: failures });
            throw new RouterError({ errorClass: 'unknown', message: 'Request cancelled' });
          }
          const routerErr = toRouterError(err, model.provider, model.model);
          failures.push({
            modelId: model.id,
            provider: model.provider,
            model: model.model,
            errorClass: routerErr.errorClass,
            message: redactSecrets(routerErr.message, this.vault),
          });
          logEvent('attempt', `${model.label} failed (${routerErr.errorClass}): ${routerErr.message}`, {
            modelId: model.id, provider: model.provider, errorClass: routerErr.errorClass,
            durationMs: Date.now() - attemptStart,
          });
          this.recordFailure(model, routerErr);

          const nextModel = candidates[i + 1];
          const canRetrySame = retry + 1 < maxAttempts &&
            RETRYABLE_CLASSES.includes(routerErr.errorClass) &&
            !this.simulatedSkipRetry.has(model.id) &&
            (!routerErr.retryAfterMs || routerErr.retryAfterMs <= this.config.retryBackoffMs * 2);

          if (!canRetrySame && !nextModel) {
            const message = `All ${candidates.length} model(s) failed. Last error: ${routerErr.errorClass} — ${routerErr.message}`;
            logEvent('error', message, { modelId: model.id, provider: model.provider, errorClass: routerErr.errorClass, switches });
            const aggregated = new RouterError({ errorClass: routerErr.errorClass, message });
            callbacks.onError?.({ errorClass: routerErr.errorClass, message, details: failures });
            throw aggregated;
          }

          if (canRetrySame) {
            const backoff = this.config.retryBackoffMs * (retry + 1);
            logEvent('switch', `Retrying ${model.label} after ${backoff}ms (${routerErr.errorClass})`, {
              modelId: model.id, provider: model.provider, errorClass: routerErr.errorClass,
            });
            await sleep(backoff, externalSignal);
            continue;
          }

          if (nextModel) {
            const info: SwitchInfo = {
              from: model.id,
              to: nextModel.id,
              reason: routerErr.errorClass,
              message: `${routerErr.errorClass}: ${routerErr.message}`.slice(0, 300),
              at: new Date().toISOString(),
            };
            switches.push(info);
            logEvent('switch', `Switched ${model.label} → ${nextModel.label} (${routerErr.errorClass})`, {
              modelId: nextModel.id, provider: nextModel.provider, errorClass: routerErr.errorClass, switches: [info],
            });
            // If tokens were already streamed from a failed model, tell the UI to
            // discard the partial answer and render the new model's response cleanly.
            callbacks.onSwitch?.({ ...info, interrupted: firstTokenSeen || emittedAnyDelta });
            emittedAnyDelta = false;
            break;
          }
        }
      }
    }

    throw new RouterError({ errorClass: 'unknown', message: 'Routing ended without a response' });
  }

  getSessions() {
    return this.store.listSessions();
  }

  getSession(id: string) {
    return this.store.getSession(id);
  }

  deleteSession(id: string) {
    this.store.deleteSession(id);
    this.log('session', `Deleted conversation ${id}`);
  }

  getEvents(limit = 100) {
    return this.store.listEvents(limit);
  }

  clearEvents() {
    this.store.clearEvents();
    this.log('system', 'Cleared event log');
  }

  bootstrap() {
    return {
      version: APP_VERSION,
      config: this.getConfig(),
      models: this.getModels(),
      health: this.getHealthSnapshot(),
      keys: this.listKeys(),
      stats: this.getStats(),
      events: this.getEvents(80),
      sessions: this.getSessions(),
      presets: Array.from(PRESET_BY_ID.values()).map((p) => ({
        id: p.id,
        name: p.name,
        keyUrl: p.keyUrl,
        defaultBaseUrl: p.defaultBaseUrl,
        keyPrefix: p.keyPrefix,
        baseUrlHint: p.baseUrlHint,
        envVars: p.envVars,
        description: p.description,
        requiresKey: p.requiresKey,
        adapter: p.adapter,
        models: p.models.map((m) => m.model),
      })),
      vaultProtection: this.vault.protection,
      projectRoot: PROJECT_ROOT,
    };
  }
}
