import { RouterError } from '../types.js';
import type { AdapterCallOptions, AdapterResult, ProviderAdapter } from './base.js';
import { combineSignals, computeUsage } from './base.js';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new RouterError({ errorClass: 'network', message: 'Cancelled' }));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new RouterError({ errorClass: 'network', message: 'Cancelled' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Zero-cost local demo adapter. Lets new users explore streaming, health,
 * cooldowns and seamless failover before adding any real API keys.
 */
export const mockAdapter: ProviderAdapter = {
  id: 'mock',

  async complete(options: AdapterCallOptions): Promise<AdapterResult> {
    const { model, request, signal, timeoutMs, onDelta } = options;
    const { signal: timedSignal, cleanup } = combineSignals(Math.min(timeoutMs, 10_000), signal);
    try {
      const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
      const prompt = typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((p) => p.text ?? '').join('')
          : '';
      const reply = `[${model.label}] I received: "${prompt.slice(0, 180)}". ` +
        `This is a zero-cost demo response. Add API keys in Setup to route to real models with automatic failover.`;

      await sleep(220, timedSignal);
      if (request.stream && onDelta) {
        const words = reply.split(/(\s+)/);
        for (const word of words) {
          onDelta({ content: word });
          await sleep(18, timedSignal);
        }
      } else if (onDelta) {
        onDelta({ content: reply });
      }
      const usage = computeUsage(request, reply, undefined, model);
      if (onDelta) onDelta({ usage });
      return { content: reply, toolCalls: [], finishReason: 'stop', usage, rawModel: model.model };
    } finally {
      cleanup();
    }
  },

  async fetchModels(): Promise<string[]> {
    return ['demo-primary', 'demo-fallback'];
  },
};
