import { estimateTokens } from '../config.js';
import { RouterError, type ChatMessage, type ErrorClass, type ModelConfig, type ProviderId, type TokenUsage, type ToolCall, type UnifiedRequest } from '../types.js';

export interface StreamDelta {
  content?: string;
  toolCalls?: ToolCall[];
  usage?: TokenUsage;
}

export interface AdapterResult {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage?: TokenUsage;
  rawModel?: string;
}

export interface AdapterCallOptions {
  model: ModelConfig;
  apiKey?: string;
  baseUrl?: string;
  request: UnifiedRequest;
  signal: AbortSignal;
  timeoutMs: number;
  onDelta?: (delta: StreamDelta) => void;
}

export interface ProviderAdapter {
  readonly id: 'openai' | 'anthropic' | 'gemini' | 'mock';
  complete(options: AdapterCallOptions): Promise<AdapterResult>;
  fetchModels(apiKey: string, baseUrl?: string): Promise<string[]>;
}

export function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

export async function fetchJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  provider?: ProviderId,
  model?: string,
): Promise<{ data: any; response: Response }> {
  const { signal, cleanup } = combineSignals(timeoutMs, externalSignal);
  try {
    const response = await fetch(url, { ...init, signal });
    const text = await response.text();
    if (!response.ok) {
      throw classifyHttpResponse(response.status, text, response.headers.get('retry-after'), provider, model);
    }
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new RouterError({
        errorClass: 'empty_response',
        message: `Provider returned non-JSON response (${text.slice(0, 160)})`,
        provider,
        model,
      });
    }
    return { data, response };
  } catch (err) {
    if (err instanceof RouterError) throw err;
    if (isTimeout(err)) {
      throw new RouterError({ errorClass: 'timeout', message: `Request timed out after ${timeoutMs}ms`, provider, model });
    }
    throw new RouterError({
      errorClass: 'network',
      message: `Network error: ${(err as Error).message || String(err)}`,
      provider,
      model,
    });
  } finally {
    cleanup();
  }
}

export function isTimeout(err: unknown): boolean {
  return (
    (err instanceof Error && (err.name === 'AbortError' || err.message === 'timeout')) ||
    (typeof err === 'object' && err !== null && 'cause' in err && isTimeout((err as { cause?: unknown }).cause))
  );
}

export function classifyHttpResponse(
  status: number,
  body: string,
  retryAfterHeader?: string | null,
  provider?: ProviderId,
  model?: string,
): RouterError {
  let parsed: any = {};
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = { error: { message: body } };
  }
  const errObj = parsed.error ?? parsed;
  const code = String(errObj?.type ?? errObj?.code ?? errObj?.status ?? '').toLowerCase();
  const message = String(errObj?.message ?? body.slice(0, 300) ?? `HTTP ${status}`);
  const lower = `${code} ${message}`.toLowerCase();

  let errorClass: ErrorClass = 'unknown';
  let retryAfterMs: number | undefined;

  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds)) retryAfterMs = Math.max(1000, seconds * 1000);
    else {
      const date = Date.parse(retryAfterHeader);
      if (Number.isFinite(date)) retryAfterMs = Math.max(1000, date - Date.now());
    }
  }

  if (
    status === 429 ||
    lower.includes('rate_limit') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('requests per minute') ||
    lower.includes('tokens per minute') ||
    lower.includes('throttl')
  ) {
    errorClass = 'rate_limit';
    if (!retryAfterMs) {
      const match = lower.match(/retry in\s+(\d+(?:\.\d+)?)\s*s/);
      if (match) retryAfterMs = Math.max(1000, Number(match[1]) * 1000);
    }
  } else if (
    status === 402 ||
    lower.includes('insufficient_quota') ||
    lower.includes('quota') ||
    lower.includes('billing') ||
    lower.includes('credit balance') ||
    lower.includes('exhausted') ||
    lower.includes('resource_exhausted') ||
    lower.includes('payment')
  ) {
    errorClass = 'quota';
  } else if (status === 401 || status === 403 || lower.includes('invalid_api_key') || lower.includes('authentication') || lower.includes('permission_denied')) {
    errorClass = 'auth';
  } else if (lower.includes('context_length') || lower.includes('maximum context') || lower.includes('too many tokens') || lower.includes('context window')) {
    errorClass = 'context_length';
  } else if (status === 400 || status === 422 || lower.includes('invalid_request')) {
    errorClass = 'invalid_request';
  } else if (status >= 500 || lower.includes('overloaded') || lower.includes('unavailable')) {
    errorClass = 'server_error';
  }

  return new RouterError({ errorClass, message: `HTTP ${status}: ${message}`.slice(0, 500), status, retryAfterMs, provider, model });
}

export async function readSseStream(
  response: Response,
  onEvent: (data: string) => void,
  signal: AbortSignal,
): Promise<void> {
  if (!response.body) throw new RouterError({ errorClass: 'empty_response', message: 'Stream response has no body' });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      if (signal.aborted) throw isTimeout(signal.reason) || signal.reason?.message === 'timeout'
        ? new RouterError({ errorClass: 'timeout', message: 'Stream timed out' })
        : new RouterError({ errorClass: 'network', message: 'Stream cancelled' });
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of block.split('\n')) {
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (payload && payload !== '[DONE]') onEvent(payload);
          }
        }
      }
    }
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload && payload !== '[DONE]') onEvent(payload);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function computeUsage(
  request: UnifiedRequest,
  content: string,
  providerUsage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number },
  model?: ModelConfig,
): TokenUsage {
  const inputText = request.messages.map((m) =>
    typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
  ).join('\n');
  const promptTokens = providerUsage?.promptTokens ?? estimateTokens(inputText);
  const completionTokens = providerUsage?.completionTokens ?? estimateTokens(content);
  const estimated = providerUsage?.promptTokens == null || providerUsage?.completionTokens == null;
  const inRate = model?.costPer1MIn ?? 0;
  const outRate = model?.costPer1MOut ?? 0;
  const costUsd = inRate || outRate ? (promptTokens * inRate + completionTokens * outRate) / 1_000_000 : 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: providerUsage?.totalTokens ?? promptTokens + completionTokens,
    estimated,
    costUsd,
  };
}

export function normalizeMessageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) return message.content.map((p) => p.text ?? '').join('');
  return '';
}
