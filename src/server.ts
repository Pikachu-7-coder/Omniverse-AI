import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { APP_VERSION, DASHBOARD_DIR, PRESET_BY_ID, maskKey } from './config.js';
import { ModelRouter, type StreamCallbacks } from './router.js';
import { addGuideProvider, applyChain, loadGuide, openGuideInEditor, reloadGuideFromSource, saveGuide, RECOMMENDED_CHAINS } from './guide.js';
import { VirtualKeyGateway } from './gateway.js';
import { redactSecrets } from './vault.js';
import type { ChatMessage, ErrorClass, RouterEvent, ToolDefinition, UnifiedRequest } from './types.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const MAX_BODY = 12 * 1024 * 1024;
const LOCAL_TOKEN = (process.env.OMNIVERSE_API_TOKEN || process.env.MMR_API_TOKEN)?.trim() || '';

export interface ServerHandle {
  server: http.Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendSse(res: http.ServerResponse): (event: string, data: unknown) => void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  return (event: string, data: unknown) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('Request body too large (max 12 MB)');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function corsHeaders(req: http.IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  // Local apps only; allow localhost/127.0.0.1 origins and file:// (null).
  const allowed = !origin || origin === 'null' || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
  return allowed && origin
    ? {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
        Vary: 'Origin',
      }
    : {};
}

function validateMessages(messages: unknown): ChatMessage[] {
  if (!Array.isArray(messages) || !messages.length) throw new Error('messages must be a non-empty array');
  return messages.map((m: any) => {
    if (!m || typeof m.role !== 'string') throw new Error('Each message must have a role');
    return {
      role: m.role,
      content: m.content ?? null,
      ...(m.name ? { name: String(m.name) } : {}),
      ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id) } : {}),
      ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls } : {}),
    } as ChatMessage;
  });
}

function toUnifiedRequest(body: any): UnifiedRequest {
  return {
    messages: validateMessages(body.messages),
    tools: Array.isArray(body.tools) ? (body.tools as ToolDefinition[]) : undefined,
    tool_choice: body.tool_choice,
    temperature: body.temperature !== undefined ? Number(body.temperature) : undefined,
    maxTokens: body.maxTokens ?? body.max_tokens ?? body.max_completion_tokens,
    stream: !!body.stream,
    sessionId: body.sessionId ?? body.session_id,
    preferModelId: body.preferModelId,
    ephemeral: body.ephemeral === true,
    metadata: body.metadata,
  };
}

export async function startServer(router: ModelRouter, options: { port?: number; host?: string } = {}): Promise<ServerHandle> {
  const host = options.host ?? router.getConfig().serverHost;
  const requestedPort = options.port ?? router.getConfig().serverPort;
  const gateway = new VirtualKeyGateway(router.store, router);

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const cors = corsHeaders(req);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }

    try {
      // --- Health & static dashboard ---
      if (pathname === '/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, version: APP_VERSION, time: Date.now() }, cors);
      }

      // --- Gateway authentication (virtual omni_ keys + optional local token) ---
      let virtualAuth: ReturnType<VirtualKeyGateway['validate']> | null = null;
      const authHeader = String(req.headers.authorization || '');
      const apiKeyHeader = String(req.headers['x-api-key'] || '');
      const presentedKey = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : apiKeyHeader.trim();

      if (pathname.startsWith('/v1/')) {
        if (presentedKey.startsWith('omni_')) {
          virtualAuth = gateway.validate(presentedKey);
          if (!virtualAuth.ok) {
            return sendJson(res, virtualAuth.status || 401, {
              error: { message: virtualAuth.reason || 'Invalid Omniverse AI API key', type: 'authentication_error' },
            }, cors);
          }
        } else if (LOCAL_TOKEN && presentedKey !== LOCAL_TOKEN) {
          return sendJson(res, 401, {
            error: { message: 'Invalid API key. Generate an Omniverse AI key in the Virtual Keys tab.', type: 'authentication_error' },
          }, cors);
        }
      } else if (LOCAL_TOKEN && pathname.startsWith('/api/') && presentedKey !== LOCAL_TOKEN && !presentedKey.startsWith('omni_')) {
        return sendJson(res, 401, { error: { message: 'Invalid local API token', type: 'authentication_error' } }, cors);
      }

      if (pathname === '/v1/models' && req.method === 'GET') {
        const models = router.getModels().filter((m) => m.enabled);
        const now = Math.floor(Date.now() / 1000);
        return sendJson(res, 200, {
          object: 'list',
          data: [
            { id: 'auto', object: 'model', created: now, owned_by: 'omniverse-ai', label: 'Omniverse Auto (free-model failover)' },
            { id: 'omni-auto', object: 'model', created: now, owned_by: 'omniverse-ai', label: 'Omniverse Auto (free-model failover)' },
            ...models.map((m) => ({
              id: m.id,
              object: 'model',
              created: now,
              owned_by: m.provider,
              label: m.label,
              tier: m.tier,
              priority: m.priority,
            })),
          ],
        }, cors);
      }

      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        const body = await readBody(req);
        const unified = toUnifiedRequest(body);
        if (virtualAuth?.ok && virtualAuth.context) {
          unified.clientContext = virtualAuth.context;
          if (virtualAuth.info?.chainId && virtualAuth.info.chainId !== 'priority' && !unified.preferModelId) {
            // Chain order is applied per-request by the router via clientContext.
            unified.preferModelId = undefined;
          }
        }
        unified.ephemeral = !unified.sessionId;
        if (body.model && body.model !== 'auto') {
          const match = router.getModels().find((m) => m.id === body.model || m.model === body.model);
          if (match) unified.preferModelId = match.id;
        }
        const id = `chatcmpl-${Date.now().toString(36)}`;
        const created = Math.floor(Date.now() / 1000);
        let chosenModel = 'auto';
        let switched = false;
        let emit: ((event: string, data: unknown) => void) | null = null;
        const getEmit = () => (emit ??= sendSse(res));
        const callbacks: StreamCallbacks = {
          onAttempt: (info) => {
            chosenModel = info.modelId;
            res.setHeader('X-Router-Model', info.modelId);
          },
          onSwitch: (info) => {
            switched = true;
            res.setHeader('X-Router-Switches', 'true');
            if (unified.stream) getEmit()('x-router-switch', { ...info, reset: true });
          },
        };
        if (unified.stream) {
          callbacks.onDelta = (delta) => {
            getEmit()('message', {
              id,
              object: 'chat.completion.chunk',
              created,
              model: chosenModel,
              choices: [{
                index: 0,
                delta: {
                  ...(delta.content ? { content: delta.content } : {}),
                  ...(delta.toolCalls ? { tool_calls: delta.toolCalls.map((tc, i) => ({ index: i, id: tc.id, type: 'function', function: tc.function })) } : {}),
                },
                finish_reason: null,
              }],
            });
          };
          callbacks.onDone = (response) => {
            getEmit()('message', {
              id,
              object: 'chat.completion.chunk',
              created,
              model: chosenModel,
              choices: [{ index: 0, delta: {}, finish_reason: response.finishReason === 'end_turn' ? 'stop' : (response.finishReason || 'stop') }],
              usage: response.usage ? {
                prompt_tokens: response.usage.promptTokens,
                completion_tokens: response.usage.completionTokens,
                total_tokens: response.usage.totalTokens,
              } : undefined,
              router: { routeModelId: response.routeModelId, provider: response.provider, switches: response.switches },
            });
            getEmit()('message', '[DONE]');
          };
          callbacks.onError = (error) => {
            getEmit()('error', { error: { message: error.message, type: error.errorClass, details: error.details } });
            getEmit()('message', '[DONE]');
          };
        }
        try {
          const response = await router.chat(unified, callbacks);
          if (virtualAuth?.ok && virtualAuth.info) {
            gateway.recordUsage(virtualAuth.info.id, {
              tokens: response.usage?.totalTokens,
              costUsd: response.usage?.costUsd,
              switches: response.switches.length,
            });
          }
          if (unified.stream) {
            res.end();
            return;
          }
          return sendJson(res, 200, {
            id,
            object: 'chat.completion',
            created,
            model: chosenModel,
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: response.content || null,
                ...(response.toolCalls.length ? { tool_calls: response.toolCalls } : {}),
                ...(response.switches.length ? { router_switches: response.switches } : {}),
              },
              finish_reason: response.finishReason === 'end_turn' ? 'stop' : (response.finishReason || 'stop'),
            }],
            usage: response.usage ? {
              prompt_tokens: response.usage.promptTokens,
              completion_tokens: response.usage.completionTokens,
              total_tokens: response.usage.totalTokens,
            } : undefined,
            router: {
              routeModelId: response.routeModelId,
              provider: response.provider,
              switches: response.switches,
              sessionId: response.sessionId,
            },
          }, { ...cors, 'X-Router-Model': response.routeModelId, 'X-Router-Switches': switched ? 'true' : 'false' });
        } catch (err) {
          if (virtualAuth?.ok && virtualAuth.info) {
            gateway.recordUsage(virtualAuth.info.id, { failed: true });
          }
          if (unified.stream) {
            res.end();
            return;
          }
          return sendJson(res, 502, {
            error: {
              message: redactSecrets((err as Error).message, router.vault),
              type: err instanceof Error && 'errorClass' in err ? String((err as any).errorClass) : 'router_error',
            },
          }, cors);
        }
      }

      // --- Dashboard / management API ---
      if (pathname.startsWith('/api/')) {
        if (pathname === '/api/bootstrap' && req.method === 'GET') {
          return sendJson(res, 200, {
            ...router.bootstrap(),
            virtualKeys: gateway.list(),
            chains: RECOMMENDED_CHAINS,
          }, cors);
        }
        if (pathname === '/api/vkeys' && req.method === 'GET') {
          return sendJson(res, 200, { keys: gateway.list(true), chains: RECOMMENDED_CHAINS }, cors);
        }
        if (pathname === '/api/vkeys' && req.method === 'POST') {
          const body = await readBody(req);
          const created = gateway.generateKey({
            name: body.name,
            chainId: body.chainId,
            dailyLimitUsd: body.dailyLimitUsd,
            rateLimitRpm: body.rateLimitRpm,
            expiresInDays: body.expiresInDays,
          });
          return sendJson(res, 201, created, cors);
        }
        const vkeyMatch = pathname.match(/^\/api\/vkeys\/([^/]+)$/);
        if (vkeyMatch) {
          const id = decodeURIComponent(vkeyMatch[1]);
          if (req.method === 'PATCH') {
            const updated = gateway.update(id, await readBody(req));
            return updated ? sendJson(res, 200, updated, cors) : sendJson(res, 404, { error: { message: 'Key not found' } }, cors);
          }
          if (req.method === 'DELETE') {
            return sendJson(res, 200, { revoked: gateway.revoke(id) }, cors);
          }
        }
        const rotateMatch = pathname.match(/^\/api\/vkeys\/([^/]+)\/rotate$/);
        if (rotateMatch && req.method === 'POST') {
          const created = gateway.rotate(decodeURIComponent(rotateMatch[1]), await readBody(req).catch(() => ({})));
          return sendJson(res, 201, created, cors);
        }
        if (pathname === '/api/config' && req.method === 'GET') {
          return sendJson(res, 200, router.getConfig(), cors);
        }
        if (pathname === '/api/config' && req.method === 'PUT') {
          const body = await readBody(req);
          const allowed = ['serverPort', 'autoOpenDashboard', 'defaultTimeoutMs', 'maxRetriesPerModel', 'retryBackoffMs', 'strategy', 'simulationMode', 'simulationFailures', 'dailySpendCapUsd', 'logRetentionDays'];
          const patch: Record<string, unknown> = {};
          for (const key of allowed) if (key in body) patch[key] = body[key];
          return sendJson(res, 200, router.updateConfig(patch), cors);
        }
        if (pathname === '/api/keys' && req.method === 'GET') {
          return sendJson(res, 200, { keys: router.listKeys(), vaultProtection: router.vault.protection }, cors);
        }
        if (pathname === '/api/keys' && req.method === 'POST') {
          const body = await readBody(req);
          const result = await router.addKey(body.provider, String(body.apiKey || ''), body.baseUrl, !!body.testConnection);
          return sendJson(res, 200, result, cors);
        }
        const keyMatch = pathname.match(/^\/api\/keys\/([^/]+)$/);
        if (keyMatch && req.method === 'DELETE') {
          return sendJson(res, 200, { removed: router.removeKey(keyMatch[1] as any) }, cors);
        }
        if (pathname.startsWith('/api/providers/') && pathname.endsWith('/models') && req.method === 'GET') {
          const provider = pathname.split('/')[3];
          const models = await router.discoverProviderModels(provider as any);
          return sendJson(res, 200, { provider, models }, cors);
        }
        if (pathname === '/api/models' && req.method === 'GET') {
          return sendJson(res, 200, { models: router.getModels(), health: router.getHealthSnapshot() }, cors);
        }
        if (pathname === '/api/models' && req.method === 'POST') {
          return sendJson(res, 200, router.addOrUpdateModel(await readBody(req)), cors);
        }
        if (pathname === '/api/models/reorder' && req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 200, { models: router.reorderModels(body.ids || []) }, cors);
        }
        const modelMatch = pathname.match(/^\/api\/models\/([^/]+)$/);
        if (modelMatch) {
          const id = decodeURIComponent(modelMatch[1]);
          if (req.method === 'PATCH') {
            const existing = router.getModel(id);
            if (!existing) return sendJson(res, 404, { error: { message: 'Model not found' } }, cors);
            return sendJson(res, 200, router.addOrUpdateModel({ ...existing, ...(await readBody(req)), id }), cors);
          }
          if (req.method === 'DELETE') {
            return sendJson(res, 200, { deleted: router.deleteModel(id) }, cors);
          }
        }
        const testMatch = pathname.match(/^\/api\/models\/([^/]+)\/test$/);
        if (testMatch && req.method === 'POST') {
          const id = decodeURIComponent(testMatch[1]);
          return sendJson(res, 200, await router.testModel(id), cors);
        }
        if (pathname === '/api/router/chat' && req.method === 'POST') {
          const body = await readBody(req);
          const unified = toUnifiedRequest(body);
          let emit: ((event: string, data: unknown) => void) | null = null;
          const getEmit = () => (emit ??= sendSse(res));
          const callbacks: StreamCallbacks = {
            onAttempt: (info) => unified.stream && getEmit()('attempt', info),
            onDelta: (delta) => unified.stream && getEmit()('delta', delta),
            onSwitch: (info) => unified.stream && getEmit()('switch', info),
            onDone: (response) => unified.stream && getEmit()('done', response),
            onError: (error) => unified.stream && getEmit()('error', error),
          };
          try {
            const response = await router.chat(unified, callbacks);
            if (unified.stream) {
              res.end();
              return;
            }
            return sendJson(res, 200, response, cors);
          } catch (err) {
            const error = {
              errorClass: (err instanceof Error && 'errorClass' in err ? (err as any).errorClass : 'unknown') as ErrorClass,
              message: redactSecrets((err as Error).message, router.vault),
              details: [],
            };
            if (unified.stream) {
              getEmit()('error', error);
              res.end();
            } else return sendJson(res, 502, { error }, cors);
            return;
          }
        }
        if (pathname === '/api/guide' && req.method === 'GET') {
          const guide = loadGuide();
          const keys = router.listKeys();
          return sendJson(res, 200, {
            ...guide,
            keyStatus: Object.fromEntries(guide.chains.flatMap((c) => c.steps.map((s) => [
              s.presetId, { hasKey: keys.some((k) => k.provider === s.presetId), name: PRESET_BY_ID.get(s.presetId)?.name || s.presetId },
            ]))),
          }, cors);
        }
        if (pathname === '/api/guide' && req.method === 'PUT') {
          const body = await readBody(req);
          saveGuide(String(body.content || ''));
          return sendJson(res, 200, { ok: true, guide: loadGuide() }, cors);
        }
        if (pathname === '/api/guide/reload' && req.method === 'POST') {
          return sendJson(res, 200, reloadGuideFromSource(), cors);
        }
        if (pathname === '/api/guide/open' && req.method === 'POST') {
          openGuideInEditor();
          return sendJson(res, 200, { ok: true }, cors);
        }
        if (pathname === '/api/guide/apply-chain' && req.method === 'POST') {
          const body = await readBody(req);
          const result = applyChain(router, String(body.chainId || 'free-starter'));
          return sendJson(res, 200, result, cors);
        }
        if (pathname === '/api/guide/add-provider' && req.method === 'POST') {
          const body = await readBody(req);
          const result = addGuideProvider(router, body.provider);
          return sendJson(res, 200, result, cors);
        }
        if (pathname === '/api/demo' && req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 200, { models: router.setDemoMode(!!body.enabled), enabled: !!body.enabled }, cors);
        }
        if (pathname === '/api/router/simulate' && req.method === 'POST') {
          const body = await readBody(req);
          if (body.clear) {
            router.clearSimulations();
            return sendJson(res, 200, { ok: true, config: router.getConfig() }, cors);
          }
          router.simulateOnce(String(body.modelId), (body.errorClass || 'rate_limit') as ErrorClass);
          return sendJson(res, 200, { ok: true, modelId: body.modelId, errorClass: body.errorClass || 'rate_limit' }, cors);
        }
        if (pathname === '/api/router/reset-cooldowns' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          return sendJson(res, 200, { reset: router.resetCooldowns(body?.modelId) }, cors);
        }
        if (pathname === '/api/events' && req.method === 'GET') {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
          return sendJson(res, 200, { events: router.getEvents(limit) }, cors);
        }
        if (pathname === '/api/events' && req.method === 'DELETE') {
          router.clearEvents();
          return sendJson(res, 200, { ok: true }, cors);
        }
        if (pathname === '/api/events/stream' && req.method === 'GET') {
          const emit = sendSse(res);
          emit('bootstrap', { stats: router.getStats(), health: router.getHealthSnapshot() });
          const unsubscribe = router.onEvent((event: RouterEvent) => emit('event', event));
          const keepalive = setInterval(() => {
            if (!res.writableEnded) res.write(': keepalive\n\n');
          }, 20_000);
          req.on('close', () => {
            clearInterval(keepalive);
            unsubscribe();
          });
          return;
        }
        if (pathname === '/api/sessions' && req.method === 'GET') {
          return sendJson(res, 200, { sessions: router.getSessions() }, cors);
        }
        const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
        if (sessionMatch) {
          const id = decodeURIComponent(sessionMatch[1]);
          if (req.method === 'GET') {
            const session = router.getSession(id);
            return session ? sendJson(res, 200, session, cors) : sendJson(res, 404, { error: { message: 'Session not found' } }, cors);
          }
          if (req.method === 'DELETE') {
            router.deleteSession(id);
            return sendJson(res, 200, { deleted: true }, cors);
          }
        }
        if (pathname === '/api/export' && req.method === 'GET') {
          return sendJson(res, 200, {
            exportedAt: new Date().toISOString(),
            version: APP_VERSION,
            config: router.getConfig(),
            models: router.getModels(),
            stats: router.getStats(),
            health: router.getHealthSnapshot(),
            events: router.getEvents(500),
            keys: router.listKeys().map((k) => ({ provider: k.provider, masked: k.masked, source: k.source })),
          }, { ...cors, 'Content-Disposition': 'attachment; filename="omniverse-ai-export.json"' });
        }
        return sendJson(res, 404, { error: { message: `Unknown endpoint: ${pathname}` } }, cors);
      }

      // --- Static dashboard ---
      let filePath = path.join(DASHBOARD_DIR, pathname === '/' ? 'index.html' : pathname);
      if (!filePath.startsWith(DASHBOARD_DIR)) {
        return sendJson(res, 403, { error: { message: 'Forbidden' } }, cors);
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) filePath = path.join(DASHBOARD_DIR, 'index.html');
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', ...cors });
      return res.end(fs.readFileSync(filePath));
    } catch (err) {
      const message = redactSecrets((err as Error).message || String(err), router.vault);
      const status = message.includes('too large') ? 413
        : message.includes('not found') ? 404
        : message.includes('required') || message.includes('Invalid JSON') || message.includes('messages must') ? 400
        : 500;
      return sendJson(res, status, { error: { message } }, cors);
    }
  };

  const server = http.createServer(handler);
  let port = requestedPort;
  let bound = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      bound = true;
      break;
    } catch (err: any) {
      if (err?.code !== 'EADDRINUSE') throw err;
      port++;
    }
  }
  if (!bound) throw new Error(`Could not bind a port starting at ${requestedPort}`);
  const address = server.address();
  if (address && typeof address === 'object') port = address.port;
  if (requestedPort !== 0 && port !== requestedPort) {
    router.updateConfig({ serverPort: port });
    console.log(`[router] Port ${requestedPort} was busy; using ${port} instead.`);
  }

  return {
    server,
    port,
    url: `http://${host}:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

export { maskKey };
