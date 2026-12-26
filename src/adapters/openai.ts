import { PRESET_BY_ID } from '../config.js';
import { RouterError, type ToolCall } from '../types.js';
import type { AdapterCallOptions, AdapterResult, ProviderAdapter, StreamDelta } from './base.js';
import { classifyHttpResponse, combineSignals, computeUsage, fetchJson, isTimeout, readSseStream } from './base.js';

function endpoint(options: AdapterCallOptions): string {
  const base = (options.baseUrl || PRESET_BY_ID.get(options.model.provider)?.defaultBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function buildBody(options: AdapterCallOptions, stream: boolean): Record<string, unknown> {
  const { model, request } = options;
  const body: Record<string, unknown> = {
    model: model.model,
    messages: request.messages,
    stream,
  };
  if (request.tools?.length) body.tools = request.tools;
  if (request.tool_choice !== undefined) body.tool_choice = request.tool_choice;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  const maxTokens = request.maxTokens ?? model.maxOutputTokens;
  if (maxTokens) {
    const useCompletionTokens =
      model.provider === 'openai' && /^(gpt-5|o1|o3|o4)/.test(model.model);
    body[useCompletionTokens ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  }
  if (stream && model.provider === 'openai') body.stream_options = { include_usage: true };
  return body;
}

function buildHeaders(options: AdapterCallOptions): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.model.customHeaders ?? {}),
  };
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
  if (options.model.provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://omniverse-ai.local';
    headers['X-Title'] = 'Omniverse AI';
  }
  return headers;
}

function normalizeToolCalls(raw: any[] | undefined): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((tc, i) => ({
    id: tc.id || `call_${i}`,
    type: 'function' as const,
    function: {
      name: tc.function?.name ?? '',
      arguments: typeof tc.function?.arguments === 'string'
        ? tc.function.arguments
        : JSON.stringify(tc.function?.arguments ?? {}),
    },
  }));
}

export const openAiAdapter: ProviderAdapter = {
  id: 'openai',

  async complete(options: AdapterCallOptions): Promise<AdapterResult> {
    const { request, model, signal, timeoutMs, onDelta } = options;
    const url = endpoint(options);
    const headers = buildHeaders(options);
    const { signal: timedSignal, cleanup } = combineSignals(timeoutMs, signal);

    try {
      if (request.stream && onDelta) {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildBody(options, true)),
          signal: timedSignal,
        });
        if (!response.ok) {
          const text = await response.text();
          throw classifyHttpResponse(response.status, text, response.headers.get('retry-after'), model.provider, model.model);
        }
        let content = '';
        let finishReason = 'stop';
        let providerUsage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | undefined;
        const toolMap = new Map<number, ToolCall>();

        await readSseStream(response, (payload) => {
          let chunk: any;
          try {
            chunk = JSON.parse(payload);
          } catch {
            return;
          }
          if (chunk.error) {
            throw classifyHttpResponse(400, JSON.stringify(chunk.error), null, model.provider, model.model);
          }
          if (chunk.usage) {
            providerUsage = {
              promptTokens: chunk.usage.prompt_tokens,
              completionTokens: chunk.usage.completion_tokens,
              totalTokens: chunk.usage.total_tokens,
            };
            onDelta({ usage: computeUsage(request, content, providerUsage, model) });
          }
          const choice = chunk.choices?.[0];
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta ?? {};
          if (typeof delta.content === 'string' && delta.content) {
            content += delta.content;
            onDelta({ content: delta.content });
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = toolMap.get(idx) ?? {
                id: tc.id || `call_${idx}`,
                type: 'function' as const,
                function: { name: '', arguments: '' },
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.function.name += tc.function.name;
              if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
              toolMap.set(idx, existing);
            }
          }
        }, timedSignal);

        const toolCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
        if (!content && !toolCalls.length) {
          throw new RouterError({ errorClass: 'empty_response', message: 'Provider returned an empty stream', provider: model.provider, model: model.model });
        }
        return {
          content,
          toolCalls,
          finishReason,
          usage: computeUsage(request, content, providerUsage, model),
          rawModel: model.model,
        };
      }

      const { data } = await fetchJson(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildBody(options, false)),
      }, timeoutMs, signal, model.provider, model.model);

      const choice = data.choices?.[0];
      if (!choice) {
        throw new RouterError({
          errorClass: 'empty_response',
          message: `Provider returned no choices: ${JSON.stringify(data).slice(0, 200)}`,
          provider: model.provider,
          model: model.model,
        });
      }
      const message = choice.message ?? {};
      const content = typeof message.content === 'string' ? message.content : '';
      const toolCalls = normalizeToolCalls(message.tool_calls);
      if (!content && !toolCalls.length) {
        throw new RouterError({ errorClass: 'empty_response', message: 'Provider returned an empty message', provider: model.provider, model: model.model });
      }
      if (onDelta && content) onDelta({ content });
      if (onDelta && toolCalls.length) onDelta({ toolCalls });
      const usage = computeUsage(request, content, {
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
        totalTokens: data.usage?.total_tokens,
      }, model);
      if (onDelta && usage) onDelta({ usage });
      return {
        content,
        toolCalls,
        finishReason: choice.finish_reason ?? 'stop',
        usage,
        rawModel: data.model,
      };
    } catch (err) {
      if (err instanceof RouterError) throw err;
      if (isTimeout(err)) throw new RouterError({ errorClass: 'timeout', message: `Request timed out after ${timeoutMs}ms`, provider: model.provider, model: model.model });
      throw new RouterError({ errorClass: 'network', message: (err as Error).message || String(err), provider: model.provider, model: model.model });
    } finally {
      cleanup();
    }
  },

  async fetchModels(apiKey: string, baseUrl?: string): Promise<string[]> {
    const base = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const { data } = await fetchJson(`${base}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    }, 20_000);
    return (data.data ?? []).map((m: any) => String(m.id)).filter(Boolean).sort();
  },
};
