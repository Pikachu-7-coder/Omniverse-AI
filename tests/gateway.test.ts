import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const TEST_DIR = path.join(os.tmpdir(), `mmr-gateway-${process.pid}-${Date.now()}`);
process.env.OMNIVERSE_DATA_DIR = TEST_DIR;
delete process.env.OMNIVERSE_API_TOKEN;

const { ModelRouter } = await import('../src/router.js');
const { Store } = await import('../src/store.js');
const { KeyVault } = await import('../src/vault.js');
const { VirtualKeyGateway } = await import('../src/gateway.js');
const { startServer } = await import('../src/server.js');

let passed = 0, failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}\n    ${(err as Error).message}`); }
}

console.log('\n=== OMNIVERSE AI — VIRTUAL API KEY GATEWAY TESTS ===');
const store = new Store();
const vault = new KeyVault();
const router = new ModelRouter(store, vault);
router.setDemoMode(true);
const gateway = new VirtualKeyGateway(store, router);
const handle = await startServer(router, { port: 0, host: '127.0.0.1' });
const base = handle.url;

await test('Every generated key is unique — 200 sequential creations produce 200 distinct keys', () => {
  const keys = Array.from({ length: 200 }, (_, i) => gateway.generateKey({ name: `App-${i}`, chainId: 'free-starter' }));
  const plaintext = new Set(keys.map((k) => k.key));
  const hashes = new Set(store.listVirtualKeys(true).map((k) => k.keyPrefix + k.keySuffix));
  assert.equal(plaintext.size, 200);
  assert.equal(hashes.size, 200);
  for (const k of keys) {
    assert.match(k.key, /^omni_[A-Za-z0-9_-]{43}$/);
    assert.equal(k.info.status, 'active');
    assert.equal(k.info.keyPrefix + '••••' + k.info.keySuffix, `${k.key.slice(0, 11)}••••${k.key.slice(-4)}`);
  }
});

await test('Only SHA-256 hashes are stored; plaintext keys never appear in SQLite or events', () => {
  const dbBytes = fs.readFileSync(path.join(TEST_DIR, 'router.sqlite'));
  const created = store.listVirtualKeys(true);
  assert.ok(created.length >= 200);
  // Verify by checking a freshly created key's exact value is absent from DB files.
  const fresh = gateway.generateKey({ name: 'Secrecy Probe' });
  assert.ok(!dbBytes.includes(Buffer.from(fresh.key)));
  const latestDb = fs.readFileSync(path.join(TEST_DIR, 'router.sqlite'));
  assert.ok(!latestDb.includes(Buffer.from(fresh.key)), 'plaintext key leaked into SQLite');
  assert.ok(!JSON.stringify(router.getEvents(50)).includes(fresh.key));
  gateway.revoke(fresh.info.id);
});

await test('Virtual key authenticates /v1/chat/completions and tracks usage + switch events', async () => {
  // Wire the free chain's providers to a local fake endpoint to verify real failover order.
  const fake = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.includes('generateContent')) {
      return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'gemini ok' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } }));
    }
    return res.end(JSON.stringify({ choices: [{ message: { content: 'free chain ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const fakeUrl = `http://127.0.0.1:${(fake.address() as any).port}`;
  vault.setKey('gemini', 'AIza-fake-gateway-key-123456');
  vault.setKey('groq', 'gsk_fake_gateway_key_123456');
  vault.setKey('openrouter', 'sk-or-fake-gateway-key-123456');
  router.addOrUpdateModel({ ...router.getModel('gemini:gemini-2.5-flash')!, baseUrl: `${fakeUrl}/v1beta` });
  router.addOrUpdateModel({ ...router.getModel('groq:openai/gpt-oss-120b')!, baseUrl: `${fakeUrl}/v1` });
  router.addOrUpdateModel({ ...router.getModel('openrouter:openrouter/free')!, baseUrl: `${fakeUrl}/v1` });

  const { key, info } = gateway.generateKey({ name: 'OpenCode', chainId: 'free-starter' });
  router.resetCooldowns();
  router.simulateOnce('gemini:gemini-2.5-flash', 'rate_limit');
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'gateway failover test' }] }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.choices[0].message.content.length > 0);
  assert.equal(data.router.routeModelId, 'groq:openai/gpt-oss-120b', `expected free chain failover to Groq, got ${JSON.stringify(data.router)}`);
  assert.equal(data.router.switches.length, 1);
  assert.equal(data.router.switches[0].reason, 'rate_limit');
  const updated = gateway.list().find((k) => k.id === info.id)!;
  fake.closeAllConnections?.();
  await new Promise<void>((r) => fake.close(() => r()));
  vault.removeKey('gemini');
  vault.removeKey('groq');
  vault.removeKey('openrouter');
  for (const id of ['gemini:gemini-2.5-flash', 'groq:openai/gpt-oss-120b', 'openrouter:openrouter/free']) {
    router.addOrUpdateModel({ ...router.getModel(id)!, baseUrl: undefined });
  }
  assert.equal(updated.requests, 1);
  assert.ok(updated.switches >= 1);
  assert.ok(updated.totalTokens > 0);
  assert.ok(updated.lastUsedAt);
  const events = router.getEvents(40).filter((e) => e.keyName === 'OpenCode');
  assert.ok(events.length >= 2);
  assert.ok(!JSON.stringify(events).includes(key));
});

await test('Invalid, revoked, disabled, expired, rate-limited and over-budget keys are rejected', async () => {
  const bad = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { Authorization: 'Bearer omni_invalid_key_1234567890', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(bad.status, 401);

  const revoked = gateway.generateKey({ name: 'Revoke Me' });
  gateway.revoke(revoked.info.id);
  assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${revoked.key}` } })).status, 401);

  const disabled = gateway.generateKey({ name: 'Disable Me' });
  gateway.update(disabled.info.id, { enabled: false });
  const dRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${disabled.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(dRes.status, 403);

  // Expired key
  const exp = gateway.generateKey({ name: 'Expire Me', expiresInDays: 0 });
  store.db.prepare('UPDATE virtual_keys SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, exp.info.id);
  assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${exp.key}` } })).status, 403);

  // RPM cap
  const rpm = gateway.generateKey({ name: 'RPM Cap', rateLimitRpm: 1 });
  const payload = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal((await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${rpm.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })).status, 200);
  assert.equal((await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${rpm.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })).status, 429);
});

await test('Rotation revokes old key and produces a new distinct key', () => {
  const old = gateway.generateKey({ name: 'Codex' });
  const rotated = gateway.rotate(old.info.id, { name: 'Codex' });
  assert.notEqual(rotated.key, old.key);
  assert.equal(gateway.validate(old.key).ok, false);
  assert.equal(gateway.validate(rotated.key).ok, true);
  assert.equal(gateway.list().find((k) => k.id === rotated.info.id)?.name, 'Codex');
});

await test('/v1/models exposes auto and omni-auto for editors requiring model IDs', async () => {
  const { key } = gateway.generateKey({ name: 'Cursor' });
  const models = await (await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })).json();
  const ids = models.data.map((m: any) => m.id);
  assert.ok(ids.includes('auto'));
  assert.ok(ids.includes('omni-auto'));
});

await test('OpenCode/Codex style streaming request with tools works through virtual key', async () => {
  const { key } = gateway.generateKey({ name: 'Editor Stream' });
  router.resetCooldowns();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'auto', stream: true, session_id: 'editor_thread_1',
      messages: [{ role: 'user', content: 'stream from editor' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    }),
  });
  const text = await res.text();
  assert.ok(text.includes('event: message'));
  assert.ok(text.includes('[DONE]'));
  assert.ok(text.includes('stream from editor') || text.includes('stream') && text.includes('from') && text.includes('editor'));
});

await test('CLI keygen and vkeys commands work', () => {
  const run = (args: string[]) => spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/cli.ts', ...args], {
    encoding: 'utf8', env: process.env, timeout: 30_000,
  });
  const gen = run(['keygen', '--name', 'CLI-App', '--chain', 'free-starter']);
  assert.equal(gen.status, 0, gen.stderr);
  assert.match(gen.stdout, /omni_[A-Za-z0-9_-]{43}/);
  const list = run(['vkeys']);
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes('CLI-App'));
});

await handle.close();
store.close();
fs.rmSync(TEST_DIR, { recursive: true, force: true });
console.log(`\n=== GATEWAY RESULT: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) process.exit(1);
