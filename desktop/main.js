/**
 * Electron 主进程：一个窗口 + 一个本机后端子进程。
 *
 * 职责边界（很重要）：
 * - 这里不实现任何 Agent 能力，后端仍是 backend/src/cli.ts --web 那套七工具循环；
 *   桌面壳只负责「拉起它、等它就绪、把窗口指过去、退出时收干净」。
 * - 前端产物 frontend/dist 由后端静态托管（/ 与 /assets/*）。所以生产模式加载的是
 *   http://127.0.0.1:<port>/ ，它背后就是 frontend/dist/index.html。这样前端 fetch('/api/...')
 *   天然同源，不需要在打包产物里做协议桥接。后端起不来时才回退 loadFile 直读产物，
 *   回退态下 API 不可用，窗口显示前端自己的错误态，不假装成功。
 */
const { app, BrowserWindow, shell, Menu, dialog, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');

const IS_DEV = process.env.CODING_AGENT_DEV === '1';

/**
 * 仓库根：开发态是 desktop/ 的上一级；打包态由 extraResources 铺到 resources/runtime。
 *
 * 目录名必须是 runtime，**不能是 app**：resources/app 是 Electron 保留的应用目录名，
 * 它一旦存在就会被当成应用根去那里找 main.js；而那里没有 main.js，
 * 主进程会启动即静默退出（无窗口、无日志）。真实事故，已改名规避。
 */
const REPO_ROOT = app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.resolve(__dirname, '..');

const FRONTEND_DIST = path.join(REPO_ROOT, 'frontend', 'dist');
/* 打包态后端：esbuild bundle 成的单文件（backend/dist/cli.mjs），不再依赖 tsx 与 node_modules。
   开发态仍回退跑 TS 源码（本地 node_modules/tsx 存在）。 */
const BACKEND_BUNDLE = path.join(REPO_ROOT, 'backend', 'dist', 'cli.mjs');
const BACKEND_CLI = path.join(REPO_ROOT, 'backend', 'src', 'cli.ts');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

/** 用户工作区：打包态放 userData（可写），开发态用仓库根，便于直接改本仓库代码。 */
function defaultWorkspace() {
  if (!app.isPackaged) return REPO_ROOT;
  const dir = path.join(app.getPath('userData'), 'workspace');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 取一个空闲端口：listen(0) 由系统分配，拿到后立刻关闭，再交给后端。 */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** 轮询 /api/health 直到就绪；超时即判定后端没起来，由调用方回退。 */
function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const retry = () => {
      if (Date.now() > deadline) { resolve(false); return; }
      setTimeout(attempt, 250);
    };
    const attempt = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1000 }, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve(true);
        else retry();
      });
      req.on('error', retry);
      req.on('timeout', () => { req.destroy(); retry(); });
    };
    attempt();
  });
}

/** @type {import('node:child_process').ChildProcess | null} */
let backend = null;
let backendPort = 0;
let quitting = false;
/** 当前工作区绝对路径：切换工作区后这里随之更新，并用于重启后端。 */
let currentWorkspace = '';
/** 最近一次探测到的 Provider 运行时（切换工作区重启后端时要沿用，否则模型设置会丢）。 */
let currentRuntime = null;
/** 主窗口引用：切换工作区后需要让它重新加载新后端地址。 */
let mainWindow = null;

/**
 * 选择工作区文件夹：调用系统原生目录选择框。
 *
 * 为什么必须由主进程做：页面的 preload 刻意不暴露文件系统能力（见 preload.js 注释），
 * 而「像 VS Code/Trae 那样打开电脑上任意文件夹」必须有原生对话框。
 * 这里只返回用户选中的路径，读写仍由后端在该目录边界内处理。
 */
async function chooseWorkspaceDir() {
  const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
    title: '选择工作区文件夹',
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: '打开此文件夹',
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
}

/**
 * 切换工作区：重启后端子进程指向新目录，然后让窗口重新加载。
 *
 * 后端的 root 是启动参数（process.cwd() 或 --root），运行中不可变，
 * 所以切换工作区只能换一个进程——这和 VS Code「打开文件夹」换窗口根语义一致。
 * 旧进程先停再起，避免两个后端同时占端口或同时写同一个 .checkpoints。
 */
async function switchWorkspaceTo(dir) {
  if (!dir || typeof dir !== 'string') return { ok: false, error: '需要目录路径' };
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    return { ok: false, error: '目录不存在：' + dir };
  }
  if (!stat.isDirectory()) return { ok: false, error: '不是文件夹：' + dir };

  stopBackend();
  backendPort = await findFreePort();
  currentWorkspace = dir;
  backend = startBackend(backendPort, dir, currentRuntime);

  const ready = await waitForHealth(backendPort, 20000);
  if (!ready) {
    return { ok: false, error: '后端未能在 20 秒内就绪（目录可能不可写）' };
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.loadURL('http://127.0.0.1:' + backendPort + '/');
  }
  return { ok: true, root: dir };
}

/** 注册工作区相关 IPC。只在这一个地方暴露能力，边界清晰。 */
function registerWorkspaceIpc() {
  ipcMain.handle('workspace:choose', async () => chooseWorkspaceDir());
  ipcMain.handle('workspace:switch', async (_event, dir) => switchWorkspaceTo(dir));
}

/**
 * Provider：CLI 默认是 demo，但 demo 要求 --target/--find/--replace 且会真改文件，
 * 不适合做桌面壳的默认值。这里显式用 openai（OpenAI 兼容），Web 模式下用户仍可在界面里
 * 运行时切到本地 Ollama；需要固定其它 Provider 时用 CODING_AGENT_PROVIDER 覆盖。
 */
const PROVIDER = process.env.CODING_AGENT_PROVIDER || 'openai';

/**
 * 启动前探测本机 Ollama：桌面用户没有命令行，默认 openai 又缺 apiKey，
 * 一对话就报「需要 apiKey」。所以启动时探一次本地 Ollama，探到就用它当默认，
 * 让「装完就能用」成立；探不到再退回 openai 并如实提示需要配置密钥。
 */
async function detectOllamaModel() {
  try {
    const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const data = await res.json();
    const names = (data?.models ?? []).map((m) => String(m?.name ?? '')).filter(Boolean);
    if (names.length === 0) return null;
    // 优先选代码能力更强的：qwen2.5-coder > qwen2.5 > 其它；避免选到 embedding 模型。
    const usable = names.filter((n) => !/embed/i.test(n));
    if (usable.length === 0) return null;
    const ranked = usable.sort((a, b) => {
      const score = (n) => (/coder/i.test(n) ? 3 : 0) + (/qwen2\.5/i.test(n) ? 2 : 0) + (/7b|14b|32b/i.test(n) ? 1 : 0);
      return score(b) - score(a);
    });
    return ranked[0];
  } catch {
    return null;
  }
}

function startBackend(port, workspace, runtime) {
  // 打包态：Electron 自带 Node（ELECTRON_RUN_AS_NODE）直接跑 esbuild bundle 的 cli.mjs，
  // 不再经过 tsx 与 node_modules（修复安装包 node_modules 零项导致的黑屏）。
  // 开发态：bundle 不存在时回退 tsx 跑 TS 源码，保持 dev 体验不变。
  const useBundle = fs.existsSync(BACKEND_BUNDLE);
  // 桌面版默认开启文件快照：用户看不到命令行，不能指望他手动加 --checkpoints，
  // 而「撤销本次改动」是改文件之后最需要的兜底。快照落在工作区的 .checkpoints/ 下。
  // 前端产物与工作区不在同一棵树：工作区是用户数据目录，产物在安装包 resources/app 下。
  // 不显式指定产物路径时，后端会按 root/frontend/dist 找，必然 404 FRONTEND_NOT_BUILT（黑屏根因）。
  const extra = ['--checkpoints', '.checkpoints', '--frontend-dir', FRONTEND_DIST];
  const provider = runtime?.provider ?? PROVIDER;
  const ollama = runtime?.ollama;
  // 探到本地 Ollama 时，把连接参数一起传给后端：openai 兼容工厂读 baseUrl/model/apiKey，
  // 这样用户装完就能直接对话，不需要在界面里手动填。
  const ollamaArgs = ollama
    ? ['--base-url', 'http://127.0.0.1:11434/v1', '--model', ollama, '--api-key', 'ollama']
    : [];
  const base = ['--web', '--port', String(port), '--root', workspace, '--provider', provider, ...extra, ...ollamaArgs];
  const args = useBundle ? [BACKEND_BUNDLE, ...base] : [TSX_CLI, BACKEND_CLI, ...base];
  const child = spawn(
    process.execPath,
    args,
    {
      cwd: REPO_ROOT,
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  child.stdout.on('data', (chunk) => process.stdout.write('[backend] ' + chunk));
  child.stderr.on('data', (chunk) => process.stderr.write('[backend] ' + chunk));
  child.on('exit', (code) => {
    if (quitting) return;
    console.error('[backend] 后端子进程已退出，code=' + String(code));
    backend = null;
  });
  return child;
}

function stopBackend() {
  if (!backend) return;
  const child = backend;
  backend = null;
  try {
    child.kill();
  } catch {
    // 已退出时忽略
  }
}

/** 统一的窗口安全配置：contextIsolation 开、nodeIntegration 关、sandbox 开。 */
function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0b0d10',
    show: false,
    title: 'Craft · 匠造',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  // 外链交给系统浏览器：应用内不新开窗口，避免把外部页面塞进受信上下文。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  return win;
}

/** 生产态：等后端就绪后加载它托管的产物；失败则回退直读 index.html。 */
async function loadProduction(win) {
  if (!fs.existsSync(path.join(FRONTEND_DIST, 'index.html'))) {
    const message = '<meta charset="utf-8"><body style="font:14px system-ui;padding:32px;background:#0b0d10;color:#e6e8ec">前端产物缺失：先执行 npm --prefix frontend run build（或 npm run build:frontend）。</body>';
    await win.loadURL('data:text/html,' + encodeURIComponent(message));
    return;
  }

  backendPort = await findFreePort();
  // 启动前探一次本地 Ollama：探到就让它当默认模型，用户装完即可对话。
  const ollamaModel = await detectOllamaModel();
  const runtime = ollamaModel
    ? { provider: 'openai', ollama: ollamaModel }
    : { provider: PROVIDER };
  // 记下来：用户切换工作区时要沿用同一套 Provider，否则模型设置会丢回默认。
  currentRuntime = runtime;
  if (ollamaModel) {
    console.log('[main] 检测到本地 Ollama：' + ollamaModel + '，将作为默认模型');
  } else {
    console.log('[main] 未检测到本地 Ollama，使用 ' + PROVIDER + '（需要配置 API Key 才能对话）');
  }
  currentWorkspace = process.env.CODING_AGENT_WORKSPACE || defaultWorkspace();
  backend = startBackend(backendPort, currentWorkspace, runtime);
  const ready = await waitForHealth(backendPort, 20000);

  if (ready) {
    await win.loadURL('http://127.0.0.1:' + backendPort + '/');
    return;
  }

  // 回退：直读产物。页面能开，但 /api 不可用，前端的错误态会如实呈现。
  console.error('[main] 后端未在 20s 内就绪，回退为直读 frontend/dist/index.html');
  await win.loadFile(path.join(FRONTEND_DIST, 'index.html'));
}

async function boot() {
  const win = createWindow();
  // 记录主窗口：切换工作区后要让它加载新后端地址；原生对话框也需要父窗口。
  mainWindow = win;

  if (IS_DEV) {
    // 开发态连 Vite dev server（热更新）：vite 已把 /api 代理到 127.0.0.1:8787，
    // 所以先 npm --prefix frontend run dev 与 npm run cli -- --web 各自跑着即可。
    backendPort = 8787;
    await win.loadURL('http://127.0.0.1:5173/');
    return;
  }

  await loadProduction(win);
}

// 单实例：第二次启动只聚焦已有窗口，不再起第二个后端。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  /**
 * 更新检查：读远端 latest.json（{ version, url, notes }）与当前 app.getVersion() 比较。
 *
 * 为什么不用 electron-updater：那个库要求签名与 publish 配置齐全，未签名包会静默失败；
 * 这里只需要「有新版本就告诉用户去哪下载」，几十行足够，且失败不影响启动。
 * 更新源通过环境变量 CODING_AGENT_UPDATE_URL 指定，缺省不检查（不联网、不外发请求）。
 */
async function checkForUpdates(win) {
  const feed = process.env.CODING_AGENT_UPDATE_URL;
  if (!feed || !app.isPackaged) return;
  try {
    const res = await fetch(feed, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const info = await res.json();
    const latest = typeof info?.version === 'string' ? info.version : '';
    const current = app.getVersion();
    if (!latest || compareVersions(latest, current) <= 0) return;
    const notes = typeof info?.notes === 'string' ? info.notes : '';
    const url = typeof info?.url === 'string' ? info.url : '';
    const { dialog } = require('electron');
    const detail = [`当前版本 ${current}，最新版本 ${latest}`, notes].filter(Boolean).join('\n\n');
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: '发现新版本',
      message: `Craft ${latest} 可用`,
      detail: detail + (url ? '\n\n点「下载」打开下载页面。' : ''),
      buttons: url ? ['下载', '稍后'] : ['知道了'],
      defaultId: 0,
      cancelId: url ? 1 : 0,
    });
    if (url && response === 0) void shell.openExternal(url);
  } catch (error) {
    // 更新检查是增值能力：任何失败都只记录，绝不阻塞或干扰正常使用。
    console.warn('[update] 检查失败（不影响使用）：' + (error instanceof Error ? error.message : String(error)));
  }
}

/** 语义化版本比较：仅比较数字段，预发布后缀忽略（1.2.3-beta < 1.2.3 之外不做精细处理）。 */
function compareVersions(a, b) {
  const parse = (v) => String(v).split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

app.whenReady().then(() => {
    // 去掉默认菜单栏：这是一个 IDE 式工具，菜单项在应用内已经有了。
    Menu.setApplicationMenu(null);
    // 工作区 IPC 必须在任何窗口加载前注册：页面一加载就会询问/切换工作区。
    registerWorkspaceIpc();
    void boot();
    // 启动完成后异步检查更新：不等待、不阻塞窗口。
    const [win] = BrowserWindow.getAllWindows();
    if (win) void checkForUpdates(win);
  });
}

app.on('window-all-closed', () => {
  quitting = true;
  stopBackend();
  app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  stopBackend();
});

// 异常退出也要收子进程，避免端口被占住。
process.on('exit', stopBackend);
process.on('SIGINT', () => { quitting = true; stopBackend(); app.quit(); });
