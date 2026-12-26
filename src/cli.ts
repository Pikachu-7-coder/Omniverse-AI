import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { APP_VERSION, DATA_DIR, PRESET_BY_ID, maskKey } from './config.js';
import { ModelRouter } from './router.js';
import { startServer } from './server.js';
import type { ErrorClass, ProviderId, UnifiedRequest } from './types.js';

const COLOR = process.stdout.isTTY && process.env.NO_COLOR !== '1';
const c = {
  reset: COLOR ? '\x1b[0m' : '',
  bold: COLOR ? '\x1b[1m' : '',
  dim: COLOR ? '\x1b[2m' : '',
  green: COLOR ? '\x1b[32m' : '',
  yellow: COLOR ? '\x1b[33m' : '',
  red: COLOR ? '\x1b[31m' : '',
  cyan: COLOR ? '\x1b[36m' : '',
};

const fmtUsd = (n: number) => '$' + Number(n || 0).toFixed(4);

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function detectProvider(key: string): ProviderId | undefined {
  if (/^sk-ant-/.test(key)) return 'anthropic';
  if (/^AIza/.test(key)) return 'gemini';
  if (/^sk-or-/.test(key)) return 'openrouter';
  if (/^gsk_/.test(key)) return 'groq';
  if (/^sk-/.test(key)) return 'openai';
  return undefined;
}

function printHelp(): void {
  console.log(`${c.bold}Omniverse AI${c.reset} v${APP_VERSION}
${c.dim}One API endpoint. Automatic failover. No interrupted tasks.${c.reset}

${c.bold}Usage:${c.reset}
  mmr <command> [options]

${c.bold}Commands:${c.reset}
  start, serve          Start local server + web dashboard (opens browser)
  desktop               Start as a native Electron desktop window
  status                Show active model, health and today's usage
  setup                 Guided wizard to paste and test API keys
  chat <message>        Send a prompt through the router
  chat -i               Interactive chat (persistent conversation state)
  models                List models in priority order with health
  models test <id>      Test a model's live connection
  keys                  List stored keys (always masked)
  keys add <provider>   Store an API key in the encrypted vault
  keys remove <provider>
  keygen                    Generate a brand-new unique Omniverse AI API key
  vkeys                     List generated Omniverse AI keys & usage
  vkeys revoke <id>         Revoke a generated key
  vkeys rotate <id>         Revoke and generate a fresh unique replacement
  simulate <id> [type]  Queue a zero-cost failure to verify failover
  reset-cooldowns       Clear all cooldowns (or pass a model ID)
  events [limit]        Show recent routing and failover events
  guide                 Show the Free AI Models guide & one-click chains
  free-setup [chain]    Apply a free fallback chain (free-starter | high-throughput | local-private)
  doctor                Check setup health and configuration
  export                Export settings/usage (never exports keys)
  mcp                   Start MCP stdio server for editors/tools
  help                  Show this help

${c.bold}Options:${c.reset}
  --port <number>       Override server port
  --no-open             Don't open the browser
  --session <id>        Continue a named conversation
  --model <id>          Try a specific model first (still falls back)
  --stream              Stream the response

${c.bold}Local endpoints once running:${c.reset}
  Dashboard:            http://127.0.0.1:4310
  OpenAI-compatible:    http://127.0.0.1:4310/v1/chat/completions
  MCP config:           ${DATA_DIR} (see dashboard Integrations tab)
`);
}

function printStatus(router: ModelRouter): void {
  const stats = router.getStats();
  const health = router.getHealthSnapshot();
  const models = router.getModels();
  const hMap = new Map(health.map((h) => [h.modelId, h]));

  console.log(`\n${c.bold}Omniverse AI${c.reset}  ${c.dim}v${APP_VERSION}${c.reset}`);
  console.log(`${c.dim}Key vault: ${stats.vaultProtection} · Data: ${DATA_DIR}${c.reset}\n`);
  console.log(`${c.bold}Today${c.reset}: ${stats.requests} requests · ${stats.switches} switches · ${stats.failures} failures · ${stats.promptTokens + stats.completionTokens} tokens · $${stats.costUsd.toFixed(4)}`);
  console.log(`${c.bold}Active model${c.reset}: ${c.cyan}${stats.activeModelId || 'none'}${c.reset}  (${stats.readyModels}/${stats.totalModels} ready, ${stats.configuredProviders} providers with keys)`);

  console.log(`\n${c.bold}Priority list${c.reset}`);
  for (const m of [...models].sort((a, b) => a.priority - b.priority)) {
    const h = hMap.get(m.id);
    let badge = `${c.green}READY${c.reset}`;
    if (h?.status === 'cooldown') badge = `${c.yellow}COOLDOWN ${Math.ceil((h.cooldownUntil - Date.now()) / 1000)}s${c.reset}`;
    else if (h?.status === 'no_key') badge = `${c.yellow}NO KEY${c.reset}`;
    else if (h?.status === 'disabled') badge = `${c.dim}DISABLED${c.reset}`;
    else if (h?.status === 'half_open') badge = `${c.cyan}PROBE${c.reset}`;
    const rate = h?.successRate !== undefined ? `${h.successRate}% ok` : 'untested';
    const lat = h?.lastLatencyMs ? `${h.lastLatencyMs}ms` : '–';
    console.log(`  ${String(m.priority).padStart(2)}. ${m.label.padEnd(30)} ${badge.padEnd(28)} ${c.dim}${rate} · ${lat}${c.reset}`);
    if (h?.lastError && h.status === 'cooldown') console.log(`      ${c.dim}↳ ${h.lastErrorClass}: ${h.lastError.slice(0, 100)}${c.reset}`);
  }

  const events = router.getEvents(8).filter((e) => e.type === 'switch');
  if (events.length) {
    console.log(`\n${c.bold}Recent switches${c.reset}`);
    for (const e of events) console.log(`  ${c.dim}${new Date(e.ts).toLocaleTimeString()}${c.reset}  ${e.message}`);
  }
  console.log('');
}

async function interactiveSetup(router: ModelRouter): Promise<void> {
  const rl = readline.createInterface({ input, output });
  console.log(`\n${c.bold}Guided API key setup${c.reset}`);
  console.log(`${c.dim}Keys are encrypted locally (${router.vault.protection}) and never shown in full.${c.reset}`);
  console.log(`${c.dim}Press Enter at any prompt to skip. Type 'done' to finish.\n${c.reset}`);
  try {
    while (true) {
      const keyInput = (await rl.question('Paste an API key (or "done"): ')).trim();
      if (!keyInput || keyInput.toLowerCase() === 'done') break;
      const detected = detectProvider(keyInput);
      let provider = detected;
      if (!provider) {
        console.log(`  ${c.dim}Could not auto-detect provider from key prefix.${c.reset}`);
        console.log(`  Available: ${Array.from(PRESET_BY_ID.keys()).join(', ')}`);
        const answer = (await rl.question('  Provider ID: ')).trim().toLowerCase() as ProviderId;
        if (!PRESET_BY_ID.has(answer)) {
          console.log(`  ${c.red}Unknown provider, skipped.${c.reset}`);
          continue;
        }
        provider = answer;
      }
      const preset = PRESET_BY_ID.get(provider)!;
      console.log(`  Detected: ${c.cyan}${preset.name}${c.reset} (${maskKey(keyInput)})`);
      const test = (await rl.question('  Test connection now? [Y/n]: ')).trim().toLowerCase() !== 'n';
      const result = await router.addKey(provider, keyInput, undefined, test);
      if (result.test) {
        console.log(result.test.ok
          ? `  ${c.green}✓ Connected in ${result.test.latencyMs}ms${c.reset}`
          : `  ${c.yellow}! Key saved but test failed: ${result.test.message}${c.reset}`);
      } else {
        console.log(`  ${c.green}✓ Saved ${result.addedModels.length} model(s)${c.reset}`);
      }
      console.log('');
    }
  } finally {
    rl.close();
  }
  printStatus(router);
}

async function runChat(router: ModelRouter): Promise<void> {
  const optionValues = new Set(['--session', '--model', '--port'].map((f) => argValue(f)).filter(Boolean) as string[]);
  const messageIdx = process.argv.findIndex((a, i) => i > 1 && !a.startsWith('-') && !optionValues.has(a) && a !== 'chat');
  const explicit = messageIdx !== -1 ? process.argv.slice(messageIdx).join(' ') : '';
  const sessionId = argValue('--session') || `cli_${Date.now()}`;
  const preferModelId = argValue('--model');
  const stream = hasFlag('--stream');
  const interactive = hasFlag('-i') || hasFlag('--interactive');

  const call = async (text: string) => {
    const request: UnifiedRequest = {
      messages: [{ role: 'user', content: text }],
      sessionId,
      preferModelId,
      stream,
    };
    const callbacks = stream ? {
      onAttempt: (info: { modelId: string }) => process.stderr.write(`\n${c.dim}[${info.modelId}]${c.reset} `),
      onDelta: (delta: { content?: string }) => process.stdout.write(delta.content ?? ''),
      onSwitch: (info: { from: string; to: string; reason: string }) =>
        process.stderr.write(`\n${c.yellow}[failover ${info.reason}: ${info.from} → ${info.to}]${c.reset} `),
    } : undefined;
    const response = await router.chat(request, callbacks);
    if (!stream) process.stdout.write(response.content + '\n');
    else process.stdout.write('\n');
    process.stderr.write(`${c.dim}  ↳ ${response.routeModelId} · ${response.latencyMs}ms · ${response.switches.length} switch(es) · session ${sessionId}${c.reset}\n`);
  };

  if (interactive) {
    const rl = readline.createInterface({ input, output });
    console.log(`${c.dim}Interactive chat · session ${sessionId} · type 'exit' to quit${c.reset}`);
    try {
      while (true) {
        const text = (await rl.question(`${c.cyan}you>${c.reset} `)).trim();
        if (!text || text.toLowerCase() === 'exit') break;
        await call(text);
      }
    } finally {
      rl.close();
    }
    return;
  }
  if (!explicit) {
    console.error('Usage: mmr chat "<message>"  or  mmr chat -i');
    process.exit(1);
  }
  await call(explicit);
}

async function main(): Promise<void> {
  const cmd = (process.argv[2] || 'status').toLowerCase();
  const router = new ModelRouter();
  if (['help', '--help', '-h'].includes(cmd)) return printHelp();

  switch (cmd) {
    case 'status':
      return printStatus(router);
    case 'setup':
      return interactiveSetup(router);
    case 'chat':
      return runChat(router);
    case 'models': {
      const sub = process.argv[3]?.toLowerCase();
      if (sub === 'test') {
        const result = await router.testModel(process.argv[4]);
        console.log(result.ok
          ? `${c.green}✓ ${result.modelId} OK in ${result.latencyMs}ms${c.reset} ${result.content ? `(${result.content})` : ''}`
          : `${c.red}✗ ${result.modelId} failed: ${result.message}${c.reset}`);
        return;
      }
      if (sub === 'add') {
        const provider = argValue('--provider') as ProviderId;
        const model = argValue('--model');
        if (!provider || !model) throw new Error('Usage: mmr models add --provider openai --model gpt-5 [--label "GPT-5"]');
        const added = router.addOrUpdateModel({
          id: `${provider}:${model}`,
          provider,
          model,
          label: argValue('--label') || model,
          tier: (argValue('--tier') as any) || 'fallback',
          priority: router.getModels().length + 1,
          enabled: true,
        });
        console.log(`${c.green}✓ Added ${added.id}${c.reset}`);
        return;
      }
      if (sub === 'enable' || sub === 'disable') {
        const id = process.argv[4];
        const model = router.getModel(id);
        if (!model) throw new Error(`Unknown model: ${id}`);
        router.addOrUpdateModel({ ...model, enabled: sub === 'enable' });
        console.log(`${c.green}✓ ${id} ${sub}d${c.reset}`);
        return;
      }
      console.log(`${c.bold}Models (priority order)${c.reset}`);
      const hMap = new Map(router.getHealthSnapshot().map((h) => [h.modelId, h]));
      for (const m of [...router.getModels()].sort((a, b) => a.priority - b.priority)) {
        const h = hMap.get(m.id);
        console.log(`  ${String(m.priority).padStart(2)}. [${m.enabled ? 'on ' : 'off'}] ${m.id.padEnd(45)} ${(h?.status || 'ready').padEnd(10)} ${c.dim}${m.tier}${c.reset}`);
      }
      return;
    }
    case 'keys': {
      const sub = process.argv[3]?.toLowerCase();
      if (sub === 'add') {
        const provider = (process.argv[4] || '').toLowerCase() as ProviderId;
        const key = argValue('--key');
        if (!PRESET_BY_ID.has(provider)) throw new Error(`Unknown provider: ${provider}. Available: ${Array.from(PRESET_BY_ID.keys()).join(', ')}`);
        const apiKey = key || (await (async () => {
          const rl = readline.createInterface({ input, output });
          try { return (await rl.question(`API key for ${PRESET_BY_ID.get(provider)!.name}: `)).trim(); }
          finally { rl.close(); }
        })());
        const result = await router.addKey(provider, apiKey, argValue('--base-url'), !hasFlag('--no-test'));
        console.log(`${c.green}✓ Stored ${result.provider} key ${result.masked} (${result.addedModels.length} models added)${c.reset}`);
        if (result.test) console.log(result.test.ok ? `  ${c.green}Connection OK (${result.test.latencyMs}ms)${c.reset}` : `  ${c.yellow}Test failed: ${result.test.message}${c.reset}`);
        return;
      }
      if (sub === 'remove') {
        const provider = process.argv[4] as ProviderId;
        console.log(router.removeKey(provider) ? `${c.green}✓ Removed key for ${provider}${c.reset}` : `${c.yellow}No key found for ${provider}${c.reset}`);
        return;
      }
      console.log(`${c.bold}Stored keys${c.reset} ${c.dim}(${router.vault.protection})${c.reset}`);
      for (const k of router.listKeys()) console.log(`  ${k.provider.padEnd(14)} ${k.masked.padEnd(18)} ${c.dim}${k.source}${c.reset}`);
      if (!router.listKeys().length) console.log(`  ${c.dim}No keys yet. Run: mmr setup${c.reset}`);
      return;
    }
    case 'keygen': {
      const { VirtualKeyGateway } = await import('./gateway.js');
      const gw = new VirtualKeyGateway(router.store, router);
      const created = gw.generateKey({
        name: argValue('--name'),
        chainId: argValue('--chain') || 'free-starter',
        dailyLimitUsd: argValue('--cap') ? Number(argValue('--cap')) : 0,
        rateLimitRpm: argValue('--rpm') ? Number(argValue('--rpm')) : 0,
        expiresInDays: argValue('--days') ? Number(argValue('--days')) : 0,
      });
      console.log(`\n${c.green}✓ Generated a brand-new unique Omniverse AI API key${c.reset}`);
      console.log(`  Name:   ${created.info.name}`);
      console.log(`  Chain:  ${created.info.chainId}`);
      console.log(`  Key:    ${c.cyan}${created.key}${c.reset}`);
      console.log(`  ${c.dim}Shown only once. Paste it as the API key in OpenCode, Codex, Cursor, etc.`);
      console.log(`  Base URL: http://127.0.0.1:${router.getConfig().serverPort}/v1  ·  Model: auto\n`);
      return;
    }
    case 'vkeys': {
      const { VirtualKeyGateway } = await import('./gateway.js');
      const gw = new VirtualKeyGateway(router.store, router);
      const sub = process.argv[3]?.toLowerCase();
      if (sub === 'revoke' || sub === 'rotate') {
        const id = process.argv[4];
        if (!id) throw new Error(`Usage: mmr vkeys ${sub} <key-id>`);
        if (sub === 'revoke') {
          console.log(gw.revoke(id) ? `${c.green}✓ Revoked ${id}${c.reset}` : `${c.yellow}Key not found${c.reset}`);
        } else {
          const created = gw.rotate(id);
          console.log(`${c.green}✓ Rotated — new unique key:${c.reset}\n  ${c.cyan}${created.key}${c.reset}`);
        }
        return;
      }
      const keys = gw.list(true);
      console.log(`\n${c.bold}Omniverse AI virtual API keys${c.reset} ${c.dim}(${keys.length})${c.reset}`);
      for (const k of keys) {
        console.log(`  ${k.name.padEnd(20)} ${(k.keyPrefix + '••••' + k.keySuffix).padEnd(24)} ${k.status.padEnd(14)} ${k.chainId.padEnd(15)} ${c.dim}${k.requests} req · ${k.switches} switches · ${fmtUsd(k.costUsd)}${c.reset}`);
      }
      console.log(`\n  Generate a new one: ${c.cyan}npm run cli -- keygen --name OpenCode${c.reset}\n`);
      return;
    }
    case 'simulate': {
      const id = process.argv[3];
      const errorClass = (process.argv[4] || 'rate_limit') as ErrorClass;
      if (!id) throw new Error('Usage: mmr simulate <modelId> [errorClass]');
      if (!router.getModel(id)) throw new Error(`Unknown model: ${id}`);
      router.simulateOnce(id, errorClass);
      console.log(`${c.yellow}✓ Queued simulated ${errorClass} for ${id}. Next chat request will fail over.${c.reset}`);
      return;
    }
    case 'reset-cooldowns': {
      const reset = router.resetCooldowns(process.argv[3]);
      console.log(`${c.green}✓ Cleared ${reset} cooldown(s)${c.reset}`);
      return;
    }
    case 'events': {
      const limit = Number(process.argv[3]) || 30;
      for (const e of router.getEvents(limit)) {
        console.log(`${c.dim}${new Date(e.ts).toLocaleTimeString()}${c.reset} ${(e.type + ':').padEnd(10)} ${e.message}`);
      }
      return;
    }
    case 'guide': {
      const { loadGuide } = await import('./guide.js');
      const g = loadGuide();
      console.log(`\n${c.bold}Free AI Models & Productivity Guide${c.reset}`);
      console.log(`${c.dim}Editable copy: ${g.editablePath}${c.reset}`);
      console.log(`${c.dim}Original: ${g.sourcePath} ${g.sourceAvailable ? '(available)' : '(using embedded copy)'}${c.reset}\n`);
      for (const p of g.providers) {
        console.log(`  ${c.cyan}${p.provider.padEnd(34)}${c.reset} ${p.creditCard.padEnd(16)} ${p.freeRateLimits.slice(0, 70)}`);
      }
      console.log(`\n${c.bold}One-click fallback chains${c.reset}`);
      for (const ch of g.chains) {
        console.log(`  ${ch.id.padEnd(18)} ${ch.name} — ${ch.steps.map((s) => s.label).join(' → ')}`);
      }
      console.log(`\n  Apply one: ${c.cyan}npm run cli -- free-setup free-starter${c.reset}`);
      console.log(`  Edit in the dashboard: ${c.cyan}Free Models Guide${c.reset} tab`);
      return;
    }
    case 'free-setup': {
      const { loadGuide, applyChain } = await import('./guide.js');
      const chainId = process.argv[3] || 'free-starter';
      const result = applyChain(router, chainId);
      console.log(`\n${c.green}✓ Applied "${result.name}"${c.reset}`);
      console.log(`  Priority: ${result.orderedModelIds.slice(0, result.orderedModelIds.length).join(' → ')}`);
      if (result.missingKeys.length) {
        console.log(`\n${c.yellow}Add these free keys to activate the chain:${c.reset}`);
        for (const k of result.missingKeys) {
          console.log(`  ${k.provider.padEnd(14)} ${c.cyan}${k.keyUrl || ''}${c.reset}`);
        }
        console.log(`\n  Run: ${c.cyan}npm run cli -- setup${c.reset} or open the Setup tab.`);
      } else {
        console.log(`\n${c.green}All required keys are configured — your free chain is live!${c.reset}`);
      }
      console.log('');
      return;
    }
    case 'doctor': {
      console.log(`${c.bold}System check${c.reset}\n`);
      const ok = (label: string, good: boolean, detail: string) =>
        console.log(`  ${good ? c.green + '✓' : c.yellow + '!'} ${label.padEnd(30)} ${c.dim}${detail}${c.reset}${c.reset}`);
      ok('Node.js', Number(process.versions.node.split('.')[0]) >= 22, process.version);
      ok('Data directory', true, DATA_DIR);
      ok('Key vault', true, router.vault.protection);
      const keys = router.listKeys();
      ok('API keys', keys.length > 0, keys.length ? keys.map((k) => k.provider).join(', ') : 'none — run "mmr setup"');
      const enabled = router.getModels().filter((m) => m.enabled);
      const ready = router.getHealthSnapshot().filter((h) => h.status === 'ready' || h.status === 'half_open');
      ok('Ready models', ready.length > 0, `${ready.length}/${enabled.length} enabled models ready`);
      if (ready.length < 2) console.log(`  ${c.dim}Tip: add a second provider key for true automatic failover.${c.reset}`);
      console.log(`\n${c.bold}Integrations${c.reset}`);
      console.log(`  Start server:  ${c.cyan}npm start${c.reset}`);
      console.log(`  MCP server:    ${c.cyan}npm run mcp${c.reset}`);
      console.log(`  API endpoint:  ${c.cyan}http://127.0.0.1:${router.getConfig().serverPort}/v1/chat/completions${c.reset}`);
      return;
    }
    case 'export':
      console.log(JSON.stringify({
        config: router.getConfig(),
        models: router.getModels(),
        stats: router.getStats(),
        health: router.getHealthSnapshot(),
        keys: router.listKeys().map((k) => ({ provider: k.provider, masked: k.masked, source: k.source })),
      }, null, 2));
      return;
    case 'start':
    case 'serve': {
      const handle = await startServer(router, { port: argValue('--port') ? Number(argValue('--port')) : undefined });
      console.log(`\n${c.green}✓ Omniverse AI is running${c.reset}`);
      console.log(`  Dashboard:  ${c.cyan}${handle.url}${c.reset}`);
      console.log(`  OpenAI API: ${c.cyan}${handle.url}/v1/chat/completions${c.reset}`);
      console.log(`  Press Ctrl+C to stop.\n`);
      if (!hasFlag('--no-open') && router.getConfig().autoOpenDashboard) {
        const { openBrowser } = await import('./open.js');
        openBrowser(handle.url);
      }
      const shutdown = async () => {
        await handle.close();
        router.store.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }
    case 'desktop': {
      const handle = await startServer(router, { port: argValue('--port') ? Number(argValue('--port')) : undefined });
      const { launchElectron } = await import('./open.js');
      await launchElectron(handle.url);
      await handle.close();
      router.store.close();
      return;
    }
    case 'mcp': {
      const { startMcpServer } = await import('./mcp.js');
      await startMcpServer(router);
      return;
    }
    default:
      printHelp();
  }
}

main().catch((err) => {
  console.error(`${c.red}Error:${c.reset} ${(err as Error).message}`);
  process.exit(1);
});
