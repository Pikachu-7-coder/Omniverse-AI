const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, shell, Menu, dialog } = require('electron');

let url = process.env.OMNIVERSE_URL || process.env.MMR_URL || '';
let serverProcess = null;

function waitForHealth(target, attempts = 60) {
  return new Promise((resolve, reject) => {
    const check = (n) => {
      const req = http.get(`${target}/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry(n);
      });
      req.on('error', () => retry(n));
      req.setTimeout(1000, () => { req.destroy(); retry(n); });
    };
    const retry = (n) => {
      if (n <= 0) return reject(new Error('Local router server did not start in time'));
      setTimeout(() => check(n - 1), 250);
    };
    check(attempts);
  });
}

async function startBundledServer() {
  const bundle = path.join(__dirname, '..', 'dist', 'omniverse-server.cjs');
  if (!fs.existsSync(bundle)) {
    throw new Error(`Server bundle missing at ${bundle}. Rebuild the app first.`);
  }
  serverProcess = spawn(process.execPath, [bundle, '--no-open'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', OMNIVERSE_PACKAGED: app.isPackaged ? '1' : '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverProcess.stdout.on('data', (d) => process.stdout.write(d));
  serverProcess.stderr.on('data', (d) => process.stderr.write(d));
  // Discover actual URL from the server banner (port may auto-increment).
  let banner = '';
  const targetPort = Number(process.env.OMNIVERSE_PORT) || 4310;
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      const m = banner.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) { url = m[0]; clearInterval(timer); resolve(); }
    }, 100);
    setTimeout(() => { clearInterval(timer); resolve(); }, 4000);
    serverProcess.stdout.on('data', (d) => { banner += d.toString(); });
  });
  if (!url) url = `http://127.0.0.1:${targetPort}`;
  await waitForHealth(url);
}

app.on('before-quit', () => {
  if (serverProcess && !serverProcess.killed) serverProcess.kill();
});
const iconPath = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const boundsFile = () => path.join(app.getPath('userData'), 'window-bounds.json');

app.setName('Omniverse AI');
app.setAppUserModelId('com.omniverse.ai.router');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

function loadBounds() {
  try {
    const data = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'));
    if (data && Number.isFinite(data.width) && Number.isFinite(data.height)) return data;
  } catch { /* first run */ }
  return { width: 1400, height: 900 };
}

function saveBounds(win) {
  try {
    if (win.isMinimized() || win.isMaximized()) return;
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(boundsFile(), JSON.stringify(win.getBounds()));
  } catch { /* best effort */ }
}

let win = null;

function createWindow() {
  const bounds = loadBounds();
  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 960,
    minHeight: 640,
    title: 'Omniverse AI',
    icon: iconPath,
    backgroundColor: '#0a0d13',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());
  win.loadURL(url);

  win.on('close', () => saveBounds(win));
  win.on('closed', () => { win = null; });

  // External links (Get API key, docs) open in the user's default browser.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith('http://127.0.0.1') || target.startsWith('http://localhost')) return { action: 'allow' };
    shell.openExternal(target);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith('http://127.0.0.1') && !target.startsWith('http://localhost')) {
      event.preventDefault();
      shell.openExternal(target);
    }
  });
}

function buildMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', role: 'reload' },
        { type: 'separator' },
        { label: 'Quit Omniverse AI', accelerator: 'CmdOrCtrl+Q', role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Open Data Folder',
          click: () => shell.openPath(path.join(process.env.APPDATA || app.getPath('roaming'), 'OmniverseAI')),
        },
        {
          label: 'Open Free Models Guide',
          click: () => {
            const local = path.join(process.env.APPDATA || app.getPath('roaming'), 'OmniverseAI', 'data', 'free-ai-guide.md');
            const dev = path.join(__dirname, '..', 'data', 'free-ai-guide.md');
            shell.openPath(app.isPackaged && fs.existsSync(local) ? local : dev);
          },
        },
        {
          label: 'Documentation (README)',
          click: () => shell.openPath(path.join(__dirname, '..', 'README.md')),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  try {
    if (app.isPackaged || !url) await startBundledServer();
    buildMenu();
    createWindow();
  } catch (err) {
    dialog.showErrorBox('Omniverse AI failed to start', String(err && err.message ? err.message : err));
    app.quit();
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
