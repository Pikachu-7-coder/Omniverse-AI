import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ModelRouter } from './router.js';
import { redactSecrets } from './vault.js';
import type { ErrorClass } from './types.js';

const ERROR_CLASSES = [
  'rate_limit', 'quota', 'timeout', 'empty_response', 'auth', 'invalid_request',
  'context_length', 'server_error', 'network', 'simulated', 'unknown',
] as const;

export function createMcpServer(router: ModelRouter): McpServer {
  const server = new McpServer({
    name: 'omniverse-ai',
    version: '1.0.0',
  }, { capabilities: { tools: {}, resources: {} } });

  server.tool(
    'chat',
    'Send a chat request through Omniverse AI. Automatically fails over to the next healthy model on limits, timeouts or errors while preserving conversation context.',
    {
      messages: z.array(z.object({
        role: z.enum(['system', 'user', 'assistant', 'tool']),
        content: z.string(),
      })).describe('Conversation messages in chronological order'),
      sessionId: z.string().optional().describe('Optional session ID to preserve multi-turn history'),
      temperature: z.number().optional(),
      maxTokens: z.number().optional(),
      preferModelId: z.string().optional().describe('Optional model ID to try first (e.g. openai:gpt-5)'),
    },
    async ({ messages, sessionId, temperature, maxTokens, preferModelId }) => {
      try {
        const response = await router.chat({
          messages, sessionId, temperature, maxTokens, preferModelId,
        });
        const meta = {
          model: response.routeModelId,
          provider: response.provider,
          latencyMs: response.latencyMs,
          switches: response.switches,
          usage: response.usage,
          sessionId: response.sessionId,
        };
        return {
          content: [
            { type: 'text', text: response.content || '[tool calls returned]' },
            { type: 'text', text: `\n\n---\nRouter: ${meta.model} · ${meta.latencyMs}ms · ${meta.switches.length} switch(es)` },
          ],
          structuredContent: { ...meta, response },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: redactSecrets((err as Error).message, router.vault) }],
        };
      }
    },
  );

  server.tool(
    'list_models',
    'List configured models in priority order with their health, cooldown and key status.',
    {},
    async () => {
      const health = new Map(router.getHealthSnapshot().map((h) => [h.modelId, h]));
      const list = router.getModels().map((m) => ({
        id: m.id,
        label: m.label,
        provider: m.provider,
        model: m.model,
        tier: m.tier,
        priority: m.priority,
        enabled: m.enabled,
        status: health.get(m.id)?.status ?? 'ready',
        cooldownUntil: health.get(m.id)?.cooldownUntil ?? 0,
        avgLatencyMs: health.get(m.id)?.avgLatencyMs,
        successRate: health.get(m.id)?.successRate,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(list, null, 2) }],
        structuredContent: { models: list },
      };
    },
  );

  server.tool(
    'router_status',
    'Get current router status: active model, today’s usage, costs, success rate and recent failover events.',
    { eventLimit: z.number().min(1).max(100).optional() },
    async ({ eventLimit }) => {
      const status = {
        stats: router.getStats(),
        config: router.getConfig(),
        recentEvents: router.getEvents(eventLimit ?? 15),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
        structuredContent: status,
      };
    },
  );

  server.tool(
    'test_failover',
    'Queue a zero-cost simulated failure on one model so you can verify automatic failover without spending API credits.',
    {
      modelId: z.string().describe('Model ID to simulate a failure on, e.g. openai:gpt-5'),
      errorClass: z.enum(ERROR_CLASSES).optional().describe('Failure type (default: rate_limit)'),
    },
    async ({ modelId, errorClass }) => {
      if (!router.getModel(modelId)) {
        return { isError: true, content: [{ type: 'text', text: `Unknown model: ${modelId}` }] };
      }
      router.simulateOnce(modelId, (errorClass || 'rate_limit') as ErrorClass);
      return {
        content: [{
          type: 'text',
          text: `Queued simulated ${errorClass || 'rate_limit'} failure for ${modelId}. The next chat request will skip it and fail over to the next healthy model.`,
        }],
      };
    },
  );

  server.tool(
    'test_model',
    'Run a tiny live connection test against a specific model.',
    { modelId: z.string() },
    async ({ modelId }) => {
      try {
        const result = await router.testModel(modelId);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: (err as Error).message }] };
      }
    },
  );

  server.tool(
    'reset_cooldowns',
    'Clear cooldowns for all models or one specific model.',
    { modelId: z.string().optional() },
    async ({ modelId }) => {
      const reset = router.resetCooldowns(modelId);
      return { content: [{ type: 'text', text: `Cleared ${reset} cooldown(s).` }] };
    },
  );

  server.resource('router-status', 'router://status', async () => ({
    contents: [{ uri: 'router://status', mimeType: 'application/json', text: JSON.stringify(router.getStats(), null, 2) }],
  }));

  server.resource('router-models', 'router://models', async () => ({
    contents: [{ uri: 'router://models', mimeType: 'application/json', text: JSON.stringify(router.getModels(), null, 2) }],
  }));

  return server;
}

export async function startMcpServer(router: ModelRouter): Promise<McpServer> {
  const server = createMcpServer(router);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

// Allow running directly: `npm run mcp` or `tsx src/mcp.ts`
const isDirect = process.argv[1] && /[\\/]mcp\.ts$|[\\/]mcp\.js$/.test(process.argv[1]);
if (isDirect) {
  const router = new ModelRouter();
  startMcpServer(router).catch((err) => {
    console.error('[mcp] Failed to start:', err);
    process.exit(1);
  });
}
