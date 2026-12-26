import { APP_VERSION } from './config.js';
import { ModelRouter } from './router.js';
import { startServer } from './server.js';
import { launchElectron, openBrowser } from './open.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--mcp')) {
    const { startMcpServer } = await import('./mcp.js');
    await startMcpServer(new ModelRouter());
    return;
  }

  const router = new ModelRouter();
  const portArg = args.indexOf('--port');
  const port = portArg !== -1 ? Number(args[portArg + 1]) : undefined;
  const desktop = args.includes('--desktop') || args.includes('--electron');
  const noOpen = args.includes('--no-open');
  const handle = await startServer(router, { port });

  const keys = router.listKeys();
  console.log('');
  const banner = `Omniverse AI  ·  Multi-Model Router  v${APP_VERSION}`;
  const width = Math.max(62, banner.length + 4);
  console.log(`  ┌${'─'.repeat(width)}┐`);
  console.log(`  │  ${banner.padEnd(width - 2)}│`);
  console.log(`  └${'─'.repeat(width)}┘`);
  console.log(`  Dashboard      ${handle.url}`);
  console.log(`  OpenAI API     ${handle.url}/v1/chat/completions`);
  console.log(`  Models         ${router.getStats().readyModels} ready · ${router.getModels().length} configured · ${keys.length} provider key(s)`);
  console.log(`  Key vault      ${router.vault.protection}`);
  if (!keys.length) console.log(`  Next step      Open the dashboard and paste your first API key (Setup).`);
  console.log(`  Stop           Ctrl+C\n`);

  if (desktop) {
    try {
      await launchElectron(handle.url);
    } catch (err) {
      console.error(`[desktop] ${(err as Error).message} — falling back to browser.`);
      openBrowser(handle.url);
    }
  } else if (!noOpen && router.getConfig().autoOpenDashboard) {
    openBrowser(handle.url);
  }

  const shutdown = async () => {
    await handle.close();
    router.store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[router] Failed to start:', err);
  process.exit(1);
});
