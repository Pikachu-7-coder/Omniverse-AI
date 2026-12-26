import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = typeof __dirname !== 'undefined'
  ? __dirname
  : path.dirname(fileURLToPath(import.meta.url));

export function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Opening the browser is best-effort; the server keeps running.
  }
}

export function launchElectron(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let electronPath: string;
    try {
      const require = createRequire(import.meta.url);
      electronPath = require('electron') as unknown as string;
      if (typeof electronPath !== 'string') throw new Error('Electron binary path unavailable');
    } catch {
      reject(new Error('Electron is not installed. Run: npm install-scripts approve electron && npm install'));
      return;
    }
    const mainScript = path.join(currentDir, 'electron-main.cjs');
    const child = spawn(electronPath, [mainScript], {
      env: { ...process.env, OMNIVERSE_URL: url },
      stdio: 'inherit',
      windowsHide: false,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Electron exited with code ${code}`));
    });
  });
}
