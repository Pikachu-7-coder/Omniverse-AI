import { PRESET_BY_ID } from '../config.js';
import { RouterError, type ChatMessage, type ToolCall } from '../types.js';
import type { AdapterCallOptions, AdapterResult, ProviderAdapter, StreamDelta } from './base.js';
import { classifyHttpResponse, combineSignals, computeUsage, fetchJson, isTimeout, readSseStream } from './base.js';

function baseUrl(options: AdapterCallOptions): string {
  return (options.baseUrl || PRESET_BY_ID.get('gemini')?.defaultBaseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
}

function headers(options: AdapterCallOptions): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(options.apiKey ? { 'x-goog-api-key': options.apiKey } : {}),
    ...(options.model.customHeaders ?? {}),
  };
}

function sanitizeSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === 'additionalProperties' || key === 'definitions' || key === '$defs') continue;
    out[key] = sanitizeSchema(value);
  }
  return out;
}

function toGeminiContents(messages: ChatMessage[]): any[] {
  const toolNames = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const tc of m.tool_calls ?? []) toolNames.set(tc.id, tc.function.name);
    }
  }
  const contents: any[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    const parts: any[] = [];
    if (msg.role === 'tool') {
      parts.push({
        functionResponse: {
          name: toolNames.get(msg.tool_call_id ?? '') || msg.name || 'tool',
          response: { result: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') },
        },
      });
      contents.push({ role: 'user', parts });
      continue;
    }
    if (typeof msg.content === 'string') {
      if (msg.content) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text' && part.text) parts.push({ text: part.text });
        else if (part.type === 'image_url' && part.image_url?.url) {
          const url = part.image_url.url;
          if (url.startsWith('data:')) {
            const [meta, data] = url.split(',');
            parts.push({ inlineData: { mimeType: meta?.match(/data:([^;]+)/)?.[1] ?? 'image/png', data: data ?? '' } });
          } else {
            parts.push({ fileData: { mimeType: 'image/*', fileUri: url } });
          }
        }
      }
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      for (const tc of msg.tool_calls) {
        parts.push({ functionCall: { name: tc.function.name, args: safeParse(tc.function.arguments) } });
      }
    }
    if (parts.length) contents.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts });
  }
  const merged: any[] = [];
  for (const c of contents) {
    const last = merged[merged.length - 1];
    if (last && last.role === c.role) last.parts.push(...c.parts);
    else merged.push({ ...c, parts: [...c.parts] });
  }
  return merged;
}

function safeParse(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

function buildBody(options: AdapterCallOptions, stream: boolean): Record<string, unknown> {
  const { request, model } = options;
  const system = request.messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
    .filter(Boolean)
    .join('\n\n');
  const body: Record<string, unknown> = {
    contents: toGeminiContents(request.messages),
    generationConfig: {},
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const gen = body.generationConfig as Record<string, unknown>;
  if (request.temperature !== undefined) gen.temperature = request.temperature;
  if (request.maxTokens ?? model.maxOutputTokens) gen.maxOutputTokens = request.maxTokens ?? model.maxOutputTokens;
  if (request.tools?.length) {
    body.tools = [{
      functionDeclarations: request.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        parameters: sanitizeSchema(t.function.parameters),
      })),
    }];
  }
  if (request.tool_choice !== undefined) {
    const config: Record<string, unknown> = {};
    if (request.tool_choice === 'none') config.mode = 'NONE';
    else if (request.tool_choice === 'auto' || request.tool_choice === 'required') config.mode = 'AUTO';
    else if (typeof request.tool_choice === 'object') config.allowedFunctionNames = [(request.tool_choice as any).function?.name];
    body.toolConfig = { functionCallingConfig: config };
  }
  void stream;
  return body;
}

function extractParts(parts: any[] | undefined): { content: string; toolCalls: ToolCall[] } {
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const p of parts ?? []) {
    if (typeof p.text === 'string') text.push(p.text);
    if (p.functionCall) {
      toolCalls.push({
        id: `gemini_${toolCalls.length}_${Date.now()}`,
        type: 'function',
        function: {
          name: p.functionCall.name ?? '',
          arguments: JSON.stringify(p.functionCall.args ?? {}),
        },
      });
    }
  }
  return { content: text.join(''), toolCalls };
}

function geminiUsage(data: any): { promptTokens?: number; completionTokens?: number; totalTokens?: number } {
  const u = data?.usageMetadata;
  if (!u) return {};
  return {
    promptTokens: u.promptTokenCount,
    completionTokens: u.candidatesTokenCount,
    totalTokens: u.totalTokenCount,
  };
}

export const geminiAdapter: ProviderAdapter = {
  id: 'gemini',

  async complete(options: AdapterCallOptions): Promise<AdapterResult> {
    const { model, request, signal, timeoutMs, onDelta } = options;
    const hdrs = headers(options);
    const { signal: timedSignal, cleanup } = combineSignals(timeoutMs, signal);
    const url = request.stream && onDelta
      ? `${baseUrl(options)}/models/${encodeURIComponent(model.model)}:streamGenerateContent?alt=sse`
      : `${baseUrl(options)}/models/${encodeURIComponent(model.model)}:generateContent`;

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
        let providerUsage: ReturnType<typeof geminiUsage> = {};
        let finishReason = 'stop';
        const toolCalls: ToolCall[] = [];
        await readSseStream(response, (payload) => {
          let ev: any;
          try {
            ev = JSON.parse(payload);
          } catch {
            return;
          }
          if (ev.error) throw classifyHttpResponse(400, JSON.stringify(ev.error), null, model.provider, model.model);
          if (ev.usageMetadata) {
            providerUsage = geminiUsage(ev);
            onDelta({ usage: computeUsage(request, content, providerUsage, model) });
          }
          const candidate = ev.candidates?.[0];
          if (!candidate) return;
          if (candidate.finishReason) finishReason = String(candidate.finishReason);
          const { content: chunk, toolCalls: calls } = extractParts(candidate.content?.parts);
          if (chunk) {
            content += chunk;
            onDelta({ content: chunk });
          }
          if (calls.length) {
            toolCalls.push(...calls);
            onDelta({ toolCalls: calls });
          }
        }, timedSignal);
        if (!content && !toolCalls.length) {
          throw new RouterError({ errorClass: 'empty_response', message: 'Gemini returned an empty stream', provider: model.provider, model: model.model });
        }
        return { content, toolCalls, finishReason, usage: computeUsage(request, content, providerUsage, model), rawModel: model.model };
      }

      const { data } = await fetchJson(url, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify(buildBody(options, false)),
      }, timeoutMs, signal, model.provider, model.model);

      const candidate = data.candidates?.[0];
      if (!candidate) {
        const reason = data.promptFeedback?.blockReason;
        throw new RouterError({
          errorClass: reason ? 'invalid_request' : 'empty_response',
          message: reason ? `Gemini blocked the prompt (${reason})` : 'Gemini returned no candidates',
          provider: model.provider,
          model: model.model,
        });
      }
      const { content, toolCalls } = extractParts(candidate.content?.parts);
      if (!content && !toolCalls.length) {
        throw new RouterError({ errorClass: 'empty_response', message: 'Gemini returned an empty response', provider: model.provider, model: model.model });
      }
      const usage = computeUsage(request, content, geminiUsage(data), model);
      if (onDelta) {
        if (content) onDelta({ content });
        if (toolCalls.length) onDelta({ toolCalls });
        onDelta({ usage });
      }
      return {
        content,
        toolCalls,
        finishReason: String(candidate.finishReason ?? 'stop'),
        usage,
        rawModel: model.model,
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
    const base = (baseUrl || PRESET_BY_ID.get('gemini')?.defaultBaseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const { data } = await fetchJson(`${base}/models`, {
      headers: apiKey ? { 'x-goog-api-key': apiKey } : {},
    }, 20_000);
    return (data.models ?? []).map((m: any) => String(m.name || '').replace(/^models\//, '')).filter(Boolean).sort();
  },
};
