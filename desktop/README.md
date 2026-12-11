# Craft · 匠造 桌面壳（Electron）

把已有的 Web 工作台（`frontend/dist` + `backend/src/cli.ts --web`）装进一个桌面窗口，并打包成 Windows 安装包。

## 设计边界

- **不在桌面层重写任何能力。** Agent 循环、七工具、会话、定时、指标全部还是后端那一套；桌面壳只做三件事：起后端子进程、开窗口指向它、退出时收干净。
- **不做协议桥接。** 生产态窗口加载 `http://127.0.0.1:<动态端口>/`，这个地址背后就是后端静态托管的 `frontend/dist`。前端 `fetch('/api/...')` 因此天然同源，打包产物里不需要再拼一层 IPC 适配。
- **后端不预编译。** 主进程用 Electron 自带的 Node（`ELECTRON_RUN_AS_NODE=1`）跑 `node_modules/tsx`，再加载 TS 版 `cli.ts`。好处是打包产物不用额外带一份 `node.exe`，也不用维护一套后端构建链。
- **安全默认值。** `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；preload 只通过 `contextBridge` 暴露版本号与 `isDesktop`，没有任何文件系统或进程能力；外链一律交给系统浏览器。

## 目录

```
desktop/
  main.js                 主进程：窗口 + 后端子进程生命周期
  preload.js              最小 preload（contextBridge 只读版本信息）
  electron-builder.json   打包配置（win / nsis / x64）
  package.json            dev / start / build:frontend / package:win
```

## 开发

两个终端先起来：

```bash
# 终端 1：后端（vite 已把 /api 代理到 8787，所以这里必须用 8787）
npm run cli -- --web --port 8787

# 终端 2：前端热更新
npm --prefix frontend run dev
```

然后：

```bash
npm --prefix desktop install
npm --prefix desktop run dev     # 等价于 CODING_AGENT_DEV=1 electron .
```

## 生产预览（不打包）

```bash
npm --prefix frontend run build   # 产出 frontend/dist
npm --prefix desktop start        # 起后端 + 加载 http://127.0.0.1:<port>/
```

## 打包 Windows 安装包

```bash
npm --prefix desktop run package:win
```

它先 `build:frontend` 再 `electron-builder --win nsis --x64`，产物落在 `desktop/release/`：

- `Craft-0.1.0-setup.exe` —— NSIS 安装包（可选安装目录、建桌面与开始菜单快捷方式）
- `win-unpacked/` —— 免安装目录，可直接双击 `Craft.exe` 验证

## 已知取舍（均为实测结论）

- **图标是占位。** `win.icon` 指向 `build/icon.ico`；没有放图标文件时 electron-builder 用默认 Electron 图标并给出告警，不影响安装包产出。
- **`signAndEditExecutable: false`。** 本机账户没有创建符号链接的权限，electron-builder 解压 winCodeSign 时会卡在 macOS dylib 符号链接上（`Cannot create symbolic link`）并直接失败。关掉 exe 元数据编辑后打包成功；代价是 exe 不带版本信息/图标资源，签名本就没有配置（`no signing info identified, signing is skipped`）。
- **Provider 必须显式指定。** CLI 默认 `--provider demo`，而 demo 要求 `--target/--find/--replace` 且会真改文件。桌面壳固定传 `--provider openai`（OpenAI 兼容，界面里可再切本地 Ollama），可用 `CODING_AGENT_PROVIDER` 覆盖。
- **工作区目录。** 打包态默认工作区是 `%APPDATA%/Craft/workspace`（可写）；开发态直接用仓库根。可用 `CODING_AGENT_WORKSPACE` 覆盖。
- **后端未就绪时回退。** 20 秒内 `/api/health` 没通，窗口回退为直接 `loadFile(frontend/dist/index.html)`：界面打得开，但 API 不可用，前端会显示自己的错误态，不会假装成功。
- **只有 Windows 目标。** macOS / Linux 的打包配置没有加；需要时在 `electron-builder.json` 的 `mac`/`linux` 段补目标即可。
- **无交互桌面的机器上开不出窗口。** 在无 GUI 窗口站的会话里运行 `electron .` 会以 `0x80000003`（STATUS_ENTRYPOINT_NOT_FOUND 形态的窗口站初始化失败）退出，`app.whenReady()` 不会触发；这是运行环境限制，不是主进程逻辑缺陷。在有桌面的机器上双击 `release/win-unpacked/Craft.exe` 即可验证窗口。
