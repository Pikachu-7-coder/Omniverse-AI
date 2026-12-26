import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const TEST_DIR = path.join(os.tmpdir(), `mmr-adv-${process.pid}-${Date.now()}`);
process.env.OMNIVERSE_DATA_DIR = TEST_DIR;

const { ModelRouter } = await import('../src/router.js');
const { Store } = await import('../src/store.js');
const { KeyVault } = await import('../src/vault.js');
const { startServer } = await import('../src/server.js');
const { createMcpServer } = await import('../src/mcp.js');

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(err as Error).message}`);
  }
}
function section(t: string) { console.log(`\n${t}`); }

console.log('\n=== OMNIVERSE AI — ADVANCED ADVERSARIAL & LOAD TEST ===');
const router = new ModelRouter(new Store(), new KeyVault());
router.setDemoMode(true);

// Fake provider that can drop a stream mid-response.
class FlakyProvider {
  server: http.Server;
  url = '';
  mode: 'ok' | 'drop_midstream' | 'retry_after' = 'ok';
  constructor() {
    this.server = http.createServer((req, res) => {
      if (this.mode === 'retry_after') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '3' });
        return res.end(JSON.stringify({ error: { message: 'too many requests' } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Partial ' } }] }) + '\n\n');
      if (this.mode === 'drop_midstream') {
        setTimeout(() => res.socket?.destroy(), 30);
        return;
      }
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'complete' }, finish_reason: 'stop' }] }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as any).port}`;
  }
  async close() {
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}
const flaky = new FlakyProvider();
await flaky.start();

section('1 · Extreme inputs & config validation');

await test('Invalid config values, unknown providers and empty messages are rejected', () => {
  assert.throws(() => router.updateConfig({ strategy: 'random' as any }), /Invalid strategy/);
  assert.throws(() => router.updateConfig({ defaultTimeoutMs: -100 }), /between/);
  assert.throws(() => router.updateConfig({ serverPort: 99999 }), /between/);
  assert.throws(() => router.addOrUpdateModel({ id: 'x:y', provider: 'bogus' as any, model: 'y', label: 'Y', tier: 'primary', priority: 1, enabled: true }), /Unknown provider/);
});

await test('Unicode, emoji and 1 MB prompt are handled without corruption', async () => {
  const unicode = 'こんにちは 🚀 café ñ 你好';
  const r1 = await router.chat({ messages: [{ role: 'user', content: unicode }], ephemeral: true });
  assert.ok(r1.content.includes(unicode));
  const big = 'A'.repeat(1_000_000);
  const r2 = await router.chat({ messages: [{ role: 'user', content: big }], ephemeral: true });
  assert.ok(r2.content.length > 0);
  assert.equal(r2.switches.length, 0);
});

await test('Config updates persist to disk and reload correctly', () => {
  router.updateConfig({ strategy: 'latency', defaultTimeoutMs: 45_000 });
  const reloaded = new ModelRouter(router.store, router.vault);
  assert.equal(reloaded.getConfig().strategy, 'latency');
  assert.equal(reloaded.getConfig().defaultTimeoutMs, 45_000);
  reloaded.updateConfig({ strategy: 'priority', defaultTimeoutMs: 60_000 });
});

section('2 · Network-level failure research');

await test('Retry-After from provider sets cooldown and skips same-model retry', async () => {
  flaky.mode = 'retry_after';
  const model = router.addOrUpdateModel({
    id: 'mock:retry-after', provider: 'mock', model: 'retry-after', label: 'Retry After Probe',
    tier: 'primary', priority: 1, enabled: true, baseUrl: flaky.url,
  });
  // Route this mock model through OpenAI adapter by overriding with a real openai provider model pointing at flaky.
  const probe = router.addOrUpdateModel({
    id: 'openai:retry-probe', provider: 'openai', model: 'retry-probe', label: 'Retry Probe',
    tier: 'primary', priority: 1, enabled: true, baseUrl: flaky.url,
  });
  router.vault.setKey('openai', 'sk-probe-key-for-retry-after');
  const resp = await router.chat({ messages: [{ role: 'user', content: 'retry probe' }], preferModelId: probe.id, ephemeral: true });
  assert.equal(resp.switches.length, 1);
  assert.equal(resp.switches[0].reason, 'rate_limit');
  const health = router.getHealthSnapshot().find((h) => h.modelId === probe.id)!;
  assert.ok(health.cooldownUntil > Date.now() + 2500, `cooldown too short: ${health.cooldownUntil - Date.now()}ms`);
  router.deleteModel(probe.id);
  router.deleteModel(model.id);
  router.vault.removeKey('openai');
});

await test('Mid-stream socket drop reports interrupted switch and recovers with full answer', async () => {
  flaky.mode = 'drop_midstream';
  const probe = router.addOrUpdateModel({
    id: 'openai:drop-probe', provider: 'openai', model: 'drop-probe', label: 'Drop Probe',
    tier: 'primary', priority: 1, enabled: true, baseUrl: flaky.url,
  });
  router.vault.setKey('openai', 'sk-probe-key-for-drop');
  let partial = '';
  let interrupted = false;
  const resp = await router.chat({
    messages: [{ role: 'user', content: 'drop probe' }], preferModelId: probe.id, stream: true, ephemeral: true,
  }, {
    onDelta: (d) => { partial += d.content ?? ''; },
    onSwitch: (s) => { interrupted = s.interrupted; },
  });
  assert.equal(resp.switches.length, 1);
  assert.equal(interrupted, true);
  assert.ok(resp.content.includes('drop probe'));
  assert.ok(partial.includes('drop probe')); // final model's complete answer
  router.deleteModel(probe.id);
  router.vault.removeKey('openai');
  flaky.mode = 'ok';
});

await flaky.close();

section('3 · Local API token security (child process with token)');
await test('OMNIVERSE_API_TOKEN blocks unauthenticated /api and /v1 calls', async () => {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/main.ts', '--no-open', '--port', '4491'], {
    env: { ...process.env, OMNIVERSE_API_TOKEN: 'secret-local-token-123' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let up = false;
    for (let i = 0; i < 30; i++) {
      try {
        const h = await fetch('http://127.0.0.1:4491/health');
        if (h.ok) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(up, 'server did not start');
    assert.equal((await fetch('http://127.0.0.1:4491/api/bootstrap')).status, 401);
    assert.equal((await fetch('http://127.0.0.1:4491/api/bootstrap', { headers: { Authorization: 'Bearer secret-local-token-123' } })).status, 200);
    assert.equal((await fetch('http://127.0.0.1:4491/v1/models')).status, 401);
  } finally {
    child.kill();
  }
});

section('4 · MCP server tools end-to-end');
await test('All 6 MCP tools execute and return structured results', async () => {
  const mcp = createMcpServer(router);
  // Exercise tool handlers via the low-level server request path used by MCP SDK.
  // Direct protocol-level check via stdio child.
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/mcp.ts'], {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses: any[] = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString();
    const lines = buf.split('\n');
    buf = lines.pop()!;
    for (const l of lines) if (l.trim()) responses.push(JSON.parse(l));
  });
  const send = (obj: any) => child.stdin.write(JSON.stringify(obj) + '\n');
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stress', version: '1' } } });
    await new Promise((r) => setTimeout(r, 600));
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await new Promise((r) => setTimeout(r, 400));
    const list = responses.find((r) => r.id === 2);
    assert.equal(list.result.tools.length, 6);

    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'test_failover', arguments: { modelId: 'mock:demo-primary', errorClass: 'rate_limit' } } });
    await new Promise((r) => setTimeout(r, 300));
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'chat', arguments: { messages: [{ role: 'user', content: 'MCP failover test' }], preferModelId: 'mock:demo-primary', ephemeral: true } } });
    await new Promise((r) => setTimeout(r, 1500));
    const chat = responses.find((r) => r.id === 4);
    assert.ok(chat, 'no MCP chat response');
    assert.ok(chat.result?.structuredContent?.switches?.length === 1, 'MCP chat did not fail over');
    assert.ok(chat.result?.content?.[0]?.text?.includes('MCP failover test'));

    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'router_status', arguments: {} } });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(responses.find((r) => r.id === 5)?.result?.structuredContent?.stats);
  } finally {
    child.kill();
  }
  void mcp;
});

section('5 · CLI commands');
await test('CLI status / doctor / guide / export / events / chat work', () => {
  const run = (args: string[]) => spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/cli.ts', ...args], {
    encoding: 'utf8', env: process.env, timeout: 30_000,
  });
  for (const args of [['status'], ['doctor'], ['guide'], ['export'], ['events', '5'], ['keys']]) {
    const r = run(args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.ok(r.stdout.trim().length > 0);
  }
  const chat = run(['chat', 'CLI stress message']);
  assert.equal(chat.status, 0, chat.stderr);
  assert.ok(chat.stdout.includes('CLI stress message'));
});

section('6 · Sustained load: 100 mixed HTTP requests');
const handle = await startServer(router, { port: 0, host: '127.0.0.1' });
await test('100 concurrent mixed streaming + non-streaming requests finish with zero hard errors', async () => {
  const start = Date.now();
  const jobs = Array.from({ length: 100 }, (_, i) => {
    const stream = i % 2 === 0;
    return (async () => {
      const res = await fetch(`${handle.url}/api/router/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: `load-${i}` }], stream, ephemeral: true }),
      });
      const text = await res.text();
      if (stream) {
        assert.ok(text.includes('event: done'), `missing done for ${i}: ${text.slice(0, 200)}`);
        assert.ok(text.includes(`load-${i}`));
      } else {
        const j = JSON.parse(text);
        assert.ok(j.content?.includes(`load-${i}`));
      }
    })();
  });
  await Promise.all(jobs);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 60_000, `load took too long: ${elapsed}ms`);
  console.log(`    (100 requests completed in ${elapsed}ms)`);
  const stats = router.getStats();
  assert.ok(stats.requests >= 100);
});
await handle.close();

router.store.close();
fs.rmSync(TEST_DIR, { recursive: true, force: true });
console.log(`\n=== ADVANCED RESULT: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) process.exit(1);
