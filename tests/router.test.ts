import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEST_DIR = path.join(os.tmpdir(), `mmr-test-${process.pid}-${Date.now()}`);
process.env.OMNIVERSE_DATA_DIR = TEST_DIR;

const { ModelRouter } = await import('../src/router.js');
const { Store } = await import('../src/store.js');
const { KeyVault, redactSecrets } = await import('../src/vault.js');
const { startServer } = await import('../src/server.js');
const { maskKey } = await import('../src/config.js');

function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ✓ ${name}`))
    .catch((err) => {
      console.error(`  ✗ ${name}\n    ${(err as Error).message}`);
      throw err;
    });
}

console.log('\nOmniverse AI — self tests\n');

const store = new Store();
const vault = new KeyVault();
const router = new ModelRouter(store, vault);

await test('Default priority list is created with demo models disabled', () => {
  const models = router.getModels();
  assert.ok(models.length > 10);
  assert.equal(models.find((m) => m.id === 'mock:demo-primary')?.enabled, false);
  assert.equal(models.filter((m) => m.provider === 'mock' && m.enabled).length, 0);
});

await test('Encrypted key vault never stores plaintext keys and masks them', () => {
  vault.setKey('openai', 'sk-test-super-secret-key-1234567890');
  const vaultFile = path.join(TEST_DIR, 'vault', 'vault.json.enc');
  assert.ok(fs.existsSync(vaultFile));
  const raw = fs.readFileSync(vaultFile, 'utf8');
  assert.ok(!raw.includes('sk-test-super-secret-key-1234567890'));
  assert.equal(vault.getKey('openai')?.apiKey, 'sk-test-super-secret-key-1234567890');
  assert.equal(vault.getKey('openai')?.source, 'vault');
  assert.ok(maskKey('sk-test-super-secret-key-1234567890').includes('••••'));
  assert.ok(!redactSecrets('error with sk-test-super-secret-key-1234567890 inside', vault).includes('1234567890'));
  vault.removeKey('openai');
  assert.equal(vault.getKey('openai'), null);
});

await test('Demo mode enables two zero-cost offline models at the bottom of priority', () => {
  router.setDemoMode(true);
  const demos = router.getModels().filter((m) => m.provider === 'mock');
  assert.equal(demos.length, 2);
  assert.ok(demos.every((m) => m.enabled));
  assert.ok(demos.every((m) => m.priority > 10));
});

await test('Failover on simulated 429 preserves conversation and switches model', async () => {
  router.simulateOnce('mock:demo-primary', 'rate_limit');
  const res = await router.chat({
    messages: [{ role: 'user', content: 'Hello failover' }],
    preferModelId: 'mock:demo-primary',
    ephemeral: true,
  });
  assert.equal(res.routeModelId, 'mock:demo-fallback');
  assert.ok(res.content.includes('Hello failover'));
  assert.equal(res.switches.length, 1);
  assert.equal(res.switches[0].reason, 'rate_limit');
  assert.equal(res.switches[0].from, 'mock:demo-primary');
  assert.equal(res.switches[0].to, 'mock:demo-fallback');
});

await test('Cooldown is applied to a failing model and reported in health', () => {
  const health = router.getHealthSnapshot().find((h) => h.modelId === 'mock:demo-primary');
  assert.ok(health);
  assert.equal(health.status, 'cooldown');
  assert.ok(health.cooldownUntil > Date.now());
  assert.equal(health.lastErrorClass, 'rate_limit');
  assert.equal(health.failureCount, 1);
});

await test('Session state persists messages and tool-call context across requests', async () => {
  const sessionId = 'sess_test_continuity';
  const tools = [{ type: 'function' as const, function: { name: 'get_weather', parameters: { type: 'object' } } }];
  await router.chat({
    messages: [
      { role: 'user', content: 'What is the weather?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"NYC"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'Sunny, 22C' },
    ],
    tools,
    sessionId,
  });
  const session = router.getSession(sessionId);
  assert.ok(session);
  assert.equal(session.messages.length, 4);
  assert.equal(session.messages[1].tool_calls?.[0].function.name, 'get_weather');
  assert.equal(session.messages[2].tool_call_id, 'call_1');
});

await test('Clients re-sending full conversation history do not duplicate session state', async () => {
  router.resetCooldowns();
  const sessionId = 'sess_test_dedup';
  await router.chat({ messages: [{ role: 'user', content: 'First message' }], sessionId });
  const afterFirst = router.getSession(sessionId)!;
  const history = [...afterFirst.messages, { role: 'user' as const, content: 'Second message' }];
  await router.chat({ messages: history, sessionId });
  const afterSecond = router.getSession(sessionId)!;
  assert.equal(afterSecond.messages.length, 4);
  assert.equal(afterSecond.messages[2].content, 'Second message');
});

await test('Streaming failover emits deltas and switch event', async () => {
  router.resetCooldowns();
  router.simulateOnce('mock:demo-primary', 'timeout');
  let text = '';
  const switches: any[] = [];
  const res = await router.chat({
    messages: [{ role: 'user', content: 'Stream this' }],
    preferModelId: 'mock:demo-primary',
    stream: true,
    ephemeral: true,
  }, {
    onDelta: (d) => { text += d.content ?? ''; },
    onSwitch: (s) => switches.push(s),
  });
  assert.equal(res.routeModelId, 'mock:demo-fallback');
  assert.equal(switches.length, 1);
  assert.equal(switches[0].reason, 'timeout');
  assert.ok(text.includes('Stream this'));
});

await test('All models exhausted returns a clear aggregated error', async () => {
  router.resetCooldowns();
  const simulation = router.getConfig().simulationFailures;
  router.updateConfig({
    simulationMode: true,
    simulationFailures: { ...simulation, 'mock:demo-primary': 'quota', 'mock:demo-fallback': 'quota' },
  });
  await assert.rejects(
    () => router.chat({ messages: [{ role: 'user', content: 'hi' }], ephemeral: true }),
    /All 2 model\(s\) failed/,
  );
  router.clearSimulations();
  router.resetCooldowns();
});

await test('HTTP server exposes dashboard, OpenAI-compatible API and management API', async () => {
  const server = await startServer(router, { port: 0, host: '127.0.0.1' });
  const base = server.url;
  try {
    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.ok(boot.models.length > 0);
    assert.ok(boot.presets.length >= 9);

    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.includes('Omniverse AI'));

    const models = await (await fetch(`${base}/v1/models`)).json();
    assert.equal(models.object, 'list');
    assert.ok(models.data.length >= 2);

    router.simulateOnce('mock:demo-primary', 'rate_limit');
    const completion = await (await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock:demo-primary', messages: [{ role: 'user', content: 'API test' }] }),
    })).json();
    assert.ok(completion.choices[0].message.content.includes('API test'));
    assert.equal(completion.router.routeModelId, 'mock:demo-fallback');
    assert.equal(completion.router.switches[0].reason, 'rate_limit');

    const streamRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'SSE test' }] }),
    });
    assert.equal(streamRes.headers.get('content-type')?.includes('text/event-stream'), true);
    const sse = await streamRes.text();
    assert.ok(sse.includes('[DONE]'));
    const streamedContent = sse.split('\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .map((line) => {
        try { return JSON.parse(line.slice(6))?.choices?.[0]?.delta?.content ?? ''; } catch { return ''; }
      })
      .join('');
    assert.ok(streamedContent.includes('SSE test'));
  } finally {
    await server.close();
  }
});

await test('Event log records switches, cooldowns and successes', () => {
  const events = router.getEvents(100);
  assert.ok(events.some((e) => e.type === 'switch'));
  assert.ok(events.some((e) => e.type === 'cooldown'));
  assert.ok(events.some((e) => e.type === 'success'));
  assert.ok(!events.some((e) => e.message.includes('sk-test-super-secret')));
});

await test('Free AI guide loads, parses providers, saves edits and applies fallback chain', async () => {
  const guideMod = await import('../src/guide.js');
  const g = guideMod.loadGuide();
  assert.ok(g.providers.length >= 8);
  assert.ok(g.providers.some((p) => p.presetId === 'gemini'));
  assert.ok(g.providers.some((p) => p.presetId === 'openrouter'));
  assert.ok(g.chains.length >= 3);
  assert.ok(fs.existsSync(g.editablePath));

  guideMod.saveGuide(g.content + '\n\n- Test note: custom free model added\n');
  const edited = guideMod.loadGuide();
  assert.ok(edited.content.includes('Test note: custom free model added'));
  guideMod.saveGuide(g.content); // restore

  const added = guideMod.addGuideProvider(router, 'cerebras');
  assert.ok(added.addedModels.includes('cerebras:gpt-oss-120b'));
  const chain = guideMod.applyChain(router, 'free-starter');
  assert.equal(chain.orderedModelIds[0], 'gemini:gemini-2.5-flash');
  assert.ok(chain.orderedModelIds.includes('groq:openai/gpt-oss-120b'));
  assert.ok(chain.orderedModelIds.includes('openrouter:openrouter/free'));
  assert.ok(chain.missingKeys.length > 0);
});

store.close();
fs.rmSync(TEST_DIR, { recursive: true, force: true });
console.log('\nAll tests passed.\n');
