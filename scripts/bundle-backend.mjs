import { build } from 'esbuild';
import fs from 'node:fs';

fs.mkdirSync('dist', { recursive: true });

// Bundles the local server + router core into a single CommonJS file that the
// packaged Electron app can run with ELECTRON_RUN_AS_NODE=1 (no tsx needed).
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: 'dist/omniverse-server.cjs',
  packages: 'external',
  logLevel: 'info',
});
