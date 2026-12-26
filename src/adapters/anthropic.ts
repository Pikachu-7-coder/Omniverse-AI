import { PRESET_BY_ID } from '../config.js';
import { RouterError, type ChatMessage, type ToolCall } from '../types.js';
import type { AdapterCallOptions, AdapterResult, ProviderAdapter, StreamDelta } from './base.js';
import { classifyHttpResponse, combineSignals, computeUsage, fetchJson, isTimeout, readSseStream } from './base.js';

function baseUrl(options: AdapterCallOptions): string {
  return (options.baseUrl || PRESET_BY_ID.get('anthropic')?.defaultBaseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
}

function headers(options: AdapterCallOptions): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(options.apiKey ? { 'x-api-key': options.apiKey } : {}),
    ...(options.model.customHeaders ?? {}),
  };
}

function safeParseJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

function toAnthropicMessages(messages: ChatMessage[]): Array<{ role: 'user' | 'assistant'; content: any[] }> {
  const out: Array<{ role: 'user' | 'assistant'; content: any[] }> = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: msg.tool_call_id ?? '',
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
      };
      const last = out[out.length - 1];
      if (last?.role === 'user' && last.content.every((b) => b.type === 'tool_result')) {
        last.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const blocks: any[] = [];
    if (typeof msg.content === 'string') {
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
        else if (part.type === 'image_url' && part.image_url?.url) {
          const url = part.image_url.url;
          if (url.startsWith('data:')) {
            const [meta, data] = url.split(',');
            const mime = meta?.match(/data:([^;]+)/)?.[1] ?? 'image/png';
            blocks.push({ type: 'image', source: { type: 'base64', media_type: mime, data: data ?? '' } });
          } else {
            blocks.push({ type: 'image', source: { type: 'url', url } });
          }
        }
      }
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      for (const tc of msg.tool_calls) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function.name,
          input: safeParseJson(tc.function.arguments),
        });
      }
    }
    if (blocks.length) out.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content: blocks });
  }
  // Anthropic requires alternating roles and starting with 'user'.
  const merged: Array<{ role: 'user' | 'assistant'; content: any[] }> = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content.push(...m.content);
    else merged.push({ ...m, content: [...m.content] });
  }
  while (merged.length && merged[0].role !== 'user') {
    merged.unshift({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });
  }
  return merged;
}

function buildBody(options: AdapterCallOptions, stream: boolean): Record<string, unknown> {
  const { request, model } = options;
  const system = request.messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
    .filter(Boolean)
    .join('\n\n');
  const body: Record<string, unknown> = {
    model: model.model,
    max_tokens: request.maxTokens ?? model.maxOutputTokens ?? 4096,
    messages: toAnthropicMessages(request.messages),
    stream,
  };
  if (system) body.system = system;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools?.length) {
    body.tools = request.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters ?? { type: 'object', properties: {} },
    }));
  }
  if (request.tool_choice !== undefined) {
    if (request.tool_choice === 'auto') body.tool_choice = { type: 'auto' };
    else if (request.tool_choice === 'none') body.tool_choice = { type: 'none' };
    else if (typeof request.tool_choice === 'object') body.tool_choice = request.tool_choice;
  }
  return body;
}

export const anthropicAdapter: ProviderAdapter = {
  id: 'anthropic',

  async complete(options: AdapterCallOptions): Promise<AdapterResult> {
    const { model, request, signal, timeoutMs, onDelta } = options;
    const url = `${baseUrl(options)}/messages`;
    const hdrs = headers(options);
    const { signal: timedSignal, cleanup } = combineSignals(timeoutMs, signal);

    try {
      if (request.stream && onDelta) {
        const response = await fetch(url, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify(buildBody(options, true)),
          signal: timedSignal,
        });
        if (!response.ok) {
          const text = await response.text();
          throw classifyHttpResponse(response.status, text, response.headers.get('retry-after'), model.provider, model.model);
        }
        let content = '';
        let finishReason = 'end_turn';
        let inputTokens: number | undefined;
        let outputTokens: number | undefined;
        const toolMap = new Map<number, ToolCall>();

        await readSseStream(response, (payload) => {
          let ev: any;
          try {
            ev = JSON.parse(payload);
          } catch {
            return;
          }
          if (ev.type === 'error') {
            throw classifyHttpResponse(400, JSON.stringify(ev.error ?? ev), null, model.provider, model.model);
          }
          if (ev.type === 'message_start') {
            inputTokens = ev.message?.usage?.input_tokens;
          } else if (ev.type === 'content_block_start') {
            const idx = ev.index ?? 0;
            const block = ev.content_block;
            if (block?.type === 'tool_use') {
              toolMap.set(idx, { id: block.id, type: 'function', function: { name: block.name ?? '', arguments: '' } });
            }
          } else if (ev.type === 'content_block_delta') {
            const delta = ev.delta ?? {};
            if (delta.type === 'text_delta' && delta.text) {
              content += delta.text;
              onDelta({ content: delta.text });
            } else if (delta.type === 'input_json_delta') {
              const tc = toolMap.get(ev.index ?? 0);
              if (tc) tc.function.arguments += delta.partial_json ?? '';
            }
          } else if (ev.type === 'message_delta') {
            if (ev.delta?.stop_reason) finishReason = ev.delta.stop_reason;
            if (ev.usage?.output_tokens != null) outputTokens = ev.usage.output_tokens;
          } else if (ev.type === 'message_stop') {
            const usage = computeUsage(request, content, { promptTokens: inputTokens, completionTokens: outputTokens }, model);
            onDelta({ usage });
          }
        }, timedSignal);

        const toolCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
        if (!content && !toolCalls.length) {
          throw new RouterError({ errorClass: 'empty_response', message: 'Anthropic returned an empty stream', provider: model.provider, model: model.model });
        }
        return {
          content,
          toolCalls,
          finishReason,
          usage: computeUsage(request, content, { promptTokens: inputTokens, completionTokens: outputTokens }, model),
          rawModel: model.model,
        };
      }

      const { data } = await fetchJson(url, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify(buildBody(options, false)),
      }, timeoutMs, signal, model.provider, model.model);

      const blocks: any[] = Array.isArray(data.content) ? data.content : [];
      const content = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
      const toolCalls: ToolCall[] = blocks.filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id,
        type: 'function' as const,
        function: { name: b.name ?? '', arguments: JSON.stringify(b.input ?? {}) },
      }));
      if (!content && !toolCalls.length) {
        throw new RouterError({ errorClass: 'empty_response', message: 'Anthropic returned an empty message', provider: model.provider, model: model.model });
      }
      const usage = computeUsage(request, content, {
        promptTokens: data.usage?.input_tokens,
        completionTokens: data.usage?.output_tokens,
      }, model);
      if (onDelta) {
        if (content) onDelta({ content });
        if (toolCalls.length) onDelta({ toolCalls });
        onDelta({ usage });
      }
      return {
        content,
        toolCalls,
        finishReason: data.stop_reason ?? 'end_turn',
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
    const base = (baseUrl || PRESET_BY_ID.get('anthropic')?.defaultBaseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    const { data } = await fetchJson(`${base}/models`, {
      headers: { 'anthropic-version': '2023-06-01', 'x-api-key': apiKey },
    }, 20_000);
    return (data.data ?? []).map((m: any) => String(m.id)).filter(Boolean).sort();
  },
};
