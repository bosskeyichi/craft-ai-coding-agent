# Craft · 匠造 — AI Coding Agent

> **A self-hosted AI coding agent.** A five-stage, seven-tool loop that reads code, edits files, runs commands and verifies results. TypeScript + React + Electron. Works with OpenAI-compatible APIs and local Ollama.
>
> **可嵌入的 AI 编程助手内核。** 工具按「浏览 → 定位 → 理解 → 修改 → 验证」五阶段组织，注册表恰好 7 个工具，按工作流阶段分类而不是按文件动词分类。支持 OpenAI 兼容接口与本地 Ollama，提供命令行、Web 界面、桌面端三种形态。

三种接入方式，能力完全同源：

| 接入方式 | 入口 | 适用场景 |
| --- | --- | --- |
| 进程内宿主 API | `createAgentSession` / `runTask` / `subscribeEvents` | DSH、Trae、WorkBuddy 这类宿主把内核嵌进自己的进程 |
| HTTP + SSE | `POST /api/run`、`POST /api/run/stream`、`/api/sessions` | 跨语言或跨进程调用；浏览器直连 |
| TypeScript SDK | `createHttpClient({ baseUrl })` | 上层应用不想自己写 HTTP 与切帧 |

CLI 与 Web UI 是内核的调试与演示入口，不是唯一形态；七工具、五阶段、路径安全、原子写入这些内核约束对三种方式一致。

## 特性

- **宿主 API**：`createAgentSession` / `runTask` / `cancel` / `subscribeEvents` / `listSessions` / `closeSession`，同会话串行、跨会话并行
- **TS SDK**：`createHttpClient` 提供 `health` / `run` / `stream` / `sessions`，错误统一为带 `status` / `code` 的 `HttpClientError`
- **五阶段七工具**：`list_dir` / `glob` / `grep` / `read` / `write` / `edit` / `bash`
- **数据流闭环**：`read` 输出带行号原文；`edit.old_content` 精确引用原文；`bash.exit_code` 决定收工或回到 `edit`
- **可插拔 Provider**：`DemoProvider`（离线演示）、`ScriptedProvider`（测试）、`OpenAICompatibleProvider`（OpenAI 兼容网关）
- **路径安全**：字符串级 + `realpath` 双重校验，符号链接越界统一返回 `PATH_OUTSIDE_WORKSPACE`
- **原子写入**：同目录临时文件 + `rename`，Windows 瞬态错误做 3 次短重试
- **进程树超时**：Windows `taskkill /T /F`；Unix 进程组整体 `SIGKILL`，超时统一返回 `exit_code 124`
- **CLI**：`demo` 与 `openai` 两种模式，默认流式逐行打印文本增量与工具调用
- **交互式会话**：`--interactive` 多轮任务输入，`/exit`、`/quit`、`:q` 或 EOF 结束
- **结构化 trace**：`--trace <path>` 导出 `AgentStep[]` JSON，可读回、可回放、可对比
- **Web UI**：`--web` / `--port` 启动本机页面，支持实时流式（SSE）、trace 回放、会话历史管理与多 trace 并排对比
- **会话持久化**：`--session` / `--resume` 把每轮任务与轨迹原子落盘，并可接着历史继续

## 宿主集成

宿主在自己的进程里引入内核，最少的代码如下（TypeScript）：

```ts
import { createAgentSession, runTask, subscribeEvents, closeSession } from 'stage-loop-coding-agent';
import { OpenAICompatibleProvider } from 'stage-loop-coding-agent';

const sessionId = createAgentSession({
  root: '/path/to/workspace',
  // 每轮新建 Provider，避免有状态实现串味
  createProvider: () => new OpenAICompatibleProvider({ apiKey: process.env.OPENAI_API_KEY! }),
  // tools 默认 defaultTools（七工具），也可以只传子集
  maxSteps: 20,
  // 可选：开启跨轮历史 + 按 token 预算压缩
  compression: { enabled: true, budget: 4000, keepRecentTurns: 2 },
});

// 订阅事件：task_start / stream（内核 StreamEvent）/ step（AgentStep）/ task_done
const off = subscribeEvents(sessionId, (event) => {
  if (event.type === 'stream' && event.event.type === 'text') process.stdout.write(event.event.delta);
  if (event.type === 'step') console.log(event.step.index, event.step.tool, event.step.result.ok);
});

const first = await runTask(sessionId, '把 hello 改成 hi 并运行验证');
console.log(first.turn, first.status, first.steps.length);  // 1 completed 4

const second = await runTask(sessionId, '再跑一遍确认');     // 同一会话排队，turn=2
cancel(sessionId);   // 没有运行中的任务时返回 false
off();
closeSession(sessionId);
```

同一套能力也能通过 HTTP 用（跨语言宿主）：

```ts
import { createHttpClient } from 'stage-loop-coding-agent';

const client = createHttpClient({ baseUrl: 'http://127.0.0.1:8787' });
const { run } = await client.stream('把 hello 改成 hi', {
  onEvent: (payload) => {
    if (payload.type === 'step') console.log(payload.step.index, payload.step.tool);
  },
});
console.log(run.status, run.verification?.exit_code);   // completed 0
client.close();
```

要挂到已有服务上，只需 `createWebServer({ root, createProvider })`，它自带 `/api/health`、`/api/run`、`/api/run/stream` 与会话端点；Web UI 页面是它的调试面板。

选择建议：

| 需求 | 用哪个 |
| --- | --- |
| 宿主与内核同进程、要拿到 `AgentStep` 原对象 | 宿主 API（`runTask` + `subscribeEvents`） |
| 多语言、跨机器、只要 JSON 结果 | HTTP `POST /api/run` |
| 要实时看到文本增量与每步进度 | `POST /api/run/stream`（SSE）或 SDK 的 `stream()` |
| 要备份 / 迁移 / 恢复会话 | `hostSessions.exportSession` / `importSession` |

## 能力一览

下表是当前全部能力的入口对照；实现细节见 `docs/技术方案.md` 对应小节。前四项是宿主接入的首选入口，其余为内核能力与调试入口。

| 能力 | 入口（宿主 API / HTTP / CLI） | 文档位置 |
| --- | --- | --- |
| 五阶段七工具内核 | `runAgent` → `AgentRun.steps` | 产品设计 §5、技术方案 §3.3 / §4 |
| 增量流式输出 | CLI 默认流式；`--no-stream` 关闭；`runAgent({ onEvent })` | 技术方案 §3.4 |
| 交互式会话 | `--interactive`（此时 `--task` 可省略） | 技术方案 §3.5 |
| JSON trace 导出与读回 | `--trace <path>`；`buildTrace` / `parseTrace` | 技术方案 §3.6 |
| Web UI | `--web`、`--port <n>`；`GET /`、`GET /api/health`、`POST /api/run` | 技术方案 §3.7 |
| trace 可视化回放 | 页面「Trace 回放」区（粘贴 / 上传），无新端点 | 技术方案 §3.8 |
| Provider 插件化 | `--provider <name>`；`registerProvider` / `listProviders` | 技术方案 §3.9 |
| 会话持久化与恢复 | `--session <path>`、`--resume <path>` | 技术方案 §3.10 |
| Web 实时流式（SSE） | `POST /api/run/stream`（`text/event-stream`，帧 `start`/`text`/`tool_call`/`step`/`done`/`error`） | 技术方案 §3.11 |
| 会话历史 Web 管理 | `GET /api/sessions`、`GET /api/sessions/:name`、`DELETE /api/sessions/:name` | 技术方案 §3.12 |
| 多 trace 并排对比 | 页面「Trace 对比」区（纯前端，无新端点） | 技术方案 §3.13 |
| 宿主调用 API | `createAgentSession` / `runTask` / `cancel` / `subscribeEvents` / `listSessions` / `closeSession` | 技术方案 §4.1 |
| 上下文压缩与记忆 | `compressMessages` / `estimateTokens`；会话 `compression` 开关（默认关闭） | 技术方案 §4.2 |
| 会话文件 API | `hostSessions.listSessions` / `readSession` / `deleteSession` / `exportSession` / `importSession` | 技术方案 §4.3 |
| SSE 契约与 TS SDK | `createHttpClient({ baseUrl })` → `health` / `run` / `stream` / `sessions` | 技术方案 §4.4 |
| 扩展点机制 | `registerExtension` / `unregisterExtension` / `listExtensions` / `runExtensionHooks`；七工具边界不可破 | 技术方案 §6.3 |
| DSH 适配（MCP） | `dsh-adapter/`：`createDshAdapter` + `handleMcpRequest` + `manifest.json`，四个工具 `coding_agent_run` / `_stream` / `_session` / `_extension` | `dsh-adapter/index.ts` |

## 快速开始

要求 Node.js **20 或 22（LTS，推荐）**。更高版本也能跑，但下面两个原生模块
在新版 Node 上可能没有预编译包，会退回源码编译。

```bash
npm install
npm run verify
```

Windows 上预期（实测 v25 + npm 11）：

```
Test Files  64 passed | 1 skipped (65)
     Tests  1137 passed | 1 skipped (1138)
```

跳过的是 Unix 进程组超时用例；在 Linux/macOS 上会实际执行。

## 三分钟上手：从零到跑起来

> 这一节是**完整流程**，从上到下照着做即可。每步都给出预期输出，对不上就说明那一步有问题。
> 更细的参数说明见后面各章节。

### 第 0 步：确认环境

需要 **Node.js 20 或 22（LTS）**。更高版本也能跑，但两个原生模块可能没有预编译包（见下一节）。

```bash
node -v      # 期望 v20.x 或 v22.x
npm -v
```

### 第 1 步：安装依赖

```bash
npm install
```

**预期**：最后一行输出 `added N packages`，且没有 `npm error`。

如果出现 `gyp ERR! find VS`，先看下一节 —— 可以忽略，核心功能不受影响。

### 第 2 步：确认装对了

```bash
npm run verify
```

**预期**：

```
 Test Files  64 passed | 1 skipped (65)
      Tests  1137 passed | 1 skipped (1138)
```

这一步通过，说明类型检查与全部测试都正常。

### 第 3 步：跑第一个任务（离线，不需要 API Key）

```bash
mkdir tmp-demo
echo console.log("hello"); > tmp-demo/hello.js
npm run cli -- --root ./tmp-demo --task "把 hello 改成 hi" --target hello.js --find hello --replace hi
```

**预期**：看到四个工具依次执行，最后给出结论：

```
  → list_dir {"path":"."}
  → read {"path":"hello.js"}
  → edit {"path":"hello.js","old_content":"hello","new_content":"hi"}
  → bash {"command":"node hello.js"}
[1] list_dir -> ok
[2] read -> ok
[3] edit -> ok
[4] bash -> ok
完成：已完成：hello.js 现在是「hi」
```

`tmp-demo/hello.js` 里的 `hello` 会被**真的**改成 `hi`，并运行一次验证。

### 第 4 步：起 Web 界面

```bash
npm --prefix frontend install     # 首次：装前端依赖
npm --prefix frontend run build   # 产出 frontend/dist
npm run cli -- --root . --web --port 8787
```

浏览器打开 **http://127.0.0.1:8787**。

**预期**：看到左侧活动栏 + 对话面板。命令行里出现：

```
Web UI 已启动：http://127.0.0.1:8787（Ctrl+C 结束）
```

也可用命令行自检：

```bash
curl http://127.0.0.1:8787/api/health
# 期望含 "ok":true 与 7 个工具名
```

### 第 5 步：接自己的模型（可选）

默认 provider 是 `demo`（离线演示，只支持「替换文本」这类固定流程）。接真实模型二选一：

**本地 Ollama**：

```bash
npm run cli -- --root . --task "你的任务" --provider openai \
  --base-url http://127.0.0.1:11434/v1 --model qwen2.5:7b --api-key ollama
```

**在线 OpenAI 兼容网关**：

```bash
npm run cli -- --root . --task "你的任务" --provider openai \
  --base-url https://你的网关/v1 --model gpt-4o-mini --api-key sk-xxx
```

Web 界面里也能直接在下拉框切换 provider / 模型，不需要重启。

### 卡住了怎么办

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `gyp ERR! find VS` | 缺 C++ 编译环境 | 见下一节，可忽略 |
| `必须提供 --task` | 一次性模式没给任务 | 加 `--task "..."`，或改用 `--web` / `--interactive` |
| 端口被占用 | 8787 已有人用 | 换 `--port 8790` |
| 页面 404 / `FRONTEND_NOT_BUILT` | 没构建前端 | 先跑 `npm --prefix frontend run build` |
| 模型报 `fetch failed` | API 地址或密钥不对 | 检查 `--base-url`、`--api-key` |
| `rm` 报「不是内部或外部命令」 | Windows 无此命令 | 程序会自动翻译成 `del`；仍失败就直接写 `del /f /q 文件` |
| `SQLITE_UNAVAILABLE` | 没装 better-sqlite3 | 只用 `--events` 才需要；去掉该参数即可 |
| `PTY_UNAVAILABLE` | 没装 node-pty | 交互式终端不可用；其余功能正常 |

## 原生模块装不上怎么办

`better-sqlite3` 与 `node-pty` 放在 `optionalDependencies` 里，这是刻意的：
**装不上不会中断安装**，也不会让程序起不来。它们只影响两个可选能力：

| 模块 | 缺了会怎样 |
| --- | --- |
| `better-sqlite3` | 不能加 `--events`（SQLite 事件日志）；其余功能正常 |
| `node-pty` | 交互式终端标记为不可用；其余功能正常 |

如果 `npm install` 出现 `gyp ERR! find VS`，说明缺 C++ 编译环境。三种处理：

1. **直接忽略**（先试这个）：安装会继续，核心功能可用，两个可选能力自动降级；
2. **换 Node 20/22 LTS**：这两个版本有官方预编译包，通常一条命令就装好；
3. **装编译工具**：Visual Studio Build Tools（勾选「使用 C++ 的桌面开发」）。

## 桌面端安装包

`desktop/release/` 下是打包好的 Windows 安装包（`npm run package:win` 的产物）：

| 文件 | 说明 |
| --- | --- |
| `Craft-0.1.0-setup.exe` | 安装版，装到 `%LOCALAPPDATA%\Programs\Craft`，控制面板可卸载 |

**安装前请把 exe 复制到纯英文路径**（如 `D:\Craft`）再双击。
NSIS 自解压模块对非 ASCII 路径处理有问题，直接从中文目录运行会**静默退出、没有任何提示**。

未签名的 exe 在 Windows 上会触发 SmartScreen 提示，点「更多信息 → 仍要运行」即可。

这个 exe 已被 `.gitignore` 排除，不会进版本库；发布时请作为 GitHub Release 附件上传。
## CLI 使用

### 离线 Demo（无需 API Key）

PowerShell：

```powershell
New-Item -ItemType Directory -Force tmp-demo | Out-Null
Set-Content -Path tmp-demo/hello.js -Value 'console.log("hello");'
npm run cli -- --root ./tmp-demo --task "把 hello 改成 hi" --target hello.js --find hello --replace hi
```

Bash：

```bash
mkdir -p tmp-demo
printf 'console.log("hello");\n' > tmp-demo/hello.js
npm run cli -- --root ./tmp-demo --task "把 hello 改成 hi" --target hello.js --find hello --replace hi
```

Demo 会依次执行 `list_dir → read → edit → bash`，验证通过后返回退出码 0。

### OpenAI 兼容网关

```bash
OPENAI_API_KEY=... OPENAI_MODEL=gpt-4o-mini \
  npm run cli -- --root . --task "修复测试" --provider openai --max-steps 12
```

PowerShell：

```powershell
$env:OPENAI_API_KEY="..."; $env:OPENAI_MODEL="gpt-4o-mini"
npm run cli -- --root . --task "修复测试" --provider openai --max-steps 12
```

可选环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OPENAI_API_KEY` | 无 | 必填 |
| `OPENAI_MODEL` | `gpt-4o-mini` | 模型名 |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | 可指向兼容网关 |

Provider 使用 Chat Completions + JSON 输出协议：模型只输出 `{"tool":"...","arguments":{...}}` 或 `{"done":true,"content":"..."}`；`stream: true` 时以 SSE 逐行读取 `delta.content` 文本增量，工具调用仍由累积文本按同一 JSON 协议解析，网关不支持 SSE 时回退为一次性 JSON。

Provider 通过注册表插件化：`--provider <name>` 取注册表里的名字（内置 `demo` / `openai` / `scripted`），第三方可用 `registerProvider(name, factory)` 注册自己的 Provider，工厂只产出 `LLMProvider`，碰不到工具注册表。

### 交互式会话（--interactive）

省略 `--task`，改由 stdin 逐行喂任务，一次会话连续多轮：

```bash
npm run cli -- --root ./tmp-demo --interactive --target hello.js --find hello --replace hi
```

- 空行 / 仅空白行被忽略；`/exit`、`/quit`、`:q`（大小写与空白不敏感）或 EOF 结束会话，退出码 0。
- 每轮新建 Provider 并单独跑一次 `runAgent`，轮次之间不共享消息历史；单轮失败只打印错误，不终止会话。
- 每轮打印 `[轮次 n] 任务：<输入>`、`[步骤] 工具 -> 状态`、`完成：<finalMessage>`。

### trace 导出与回放（--trace）

```bash
npm run cli -- --root ./tmp-demo --task "把 hello 改成 hi" --target hello.js --find hello --replace hi --trace ./trace.json
```

- 运行结束把 `AgentStep[]` 导出为版本化 JSON（`version` / `createdAt` / `task` / `status` / `stepCount` / `summary` / `steps`），并打印 `trace 已写入：<路径>`；相对路径按 `process.cwd()` 解析，父目录自动创建。
- trace 是派生视图：不改变 `AgentStep` / `ToolResult` 字段，失败步把 `data` 换成 `error`；`parseTrace` 读回校验版本与 `stepCount`，非法内容抛错不静默降级。
- 交互式模式下每轮写 `<path>-round<N>.<ext>`，互不覆盖。
- 导出的 trace 可直接在 Web UI 的「Trace 回放」区粘贴 / 上传，用与运行结果同一套五阶段时间线渲染；也可在「Trace 对比」区左右各放一份，看 status / stepCount / 阶段分布与逐步差异。

### Web UI（--web / --port）

```bash
npm --prefix frontend install     # 首次：装前端依赖
npm --prefix frontend run build   # 产出 frontend/dist
npm run cli -- --root . --web --port 8787
```

- 后端是纯 API 服务：`GET /` 直接从 `frontend/dist` 静态返回页面，不再返回内联 HTML。未构建产物时 `GET /` 返回 404 `FRONTEND_NOT_BUILT`，提示先跑上面的 build。
- 前端也可独立开发：`npm --prefix frontend run dev`（默认 5173，`/api` 代理到 8787）。
- 默认只监听 `127.0.0.1`，`--port` 默认 8787；`--web` 时 `--task` 可省略。浏览器打开 `http://127.0.0.1:8787/`。
- 页面默认勾选「实时流式（SSE）」：`POST /api/run/stream` 以 `text/event-stream` 推送 `start` / `text` / `tool_call` / `step` / `done`（异常为 `error`）帧，文本增量与步骤卡片逐步出现；取消勾选即回到 `POST /api/run` 一次性返回，最终渲染结果一致。
- 会话历史卡片调用 `GET /api/sessions`、`GET /api/sessions/:name`、`DELETE /api/sessions/:name`，列出 / 查看 / 删除 `sessionsDir`（默认 `.sessions/`）下由 CLI `--session` 落盘的会话；删除需二次确认，且「解析通过才删」。
- 只提供上述端点，没有任意文件读写或命令执行端点；无鉴权，仅供本机开发与教学演示；前端零外链、零 CDN。

### 会话持久化（--session / --resume）

```bash
# 新会话：每轮结束整体原子写入 .sessions/demo.json
npm run cli -- --root ./tmp-demo --interactive --session .sessions/demo.json --target hello.js --find hello --replace hi

# 恢复：先打印历史摘要，再继续接收新输入并续写同一文件
npm run cli -- --root ./tmp-demo --interactive --resume .sessions/demo.json --target hello.js --find hello --replace hi
```

- 文件格式版本化（`version` / `createdAt` / `updatedAt` / `turns[]`）；每轮只存 `index` / `task` / `status` / `steps` / `message` / `finishedAt`，不写对话全量历史、不写 Provider 内部状态、不碰任何密钥。
- 原子写入（同目录临时文件 + `rename`），父目录不存在时自动创建；`parseSession` 校验版本与形状，非法内容抛错说明原因。
- 恢复时轮次编号从历史长度 + 1 起算；`--resume` 只打印历史轮数与最近若干轮的摘要，避免刷屏。
- 不传这两个参数时不触碰文件系统，行为与改造前逐字一致。

## 工具契约

| 阶段 | 工具 | 关键输出 | 下游消费 |
| --- | --- | --- | --- |
| 浏览 | `list_dir` | `entries[{path,type,size}]`，区分 `file` / `dir` | 决定是否继续展开 |
| 定位 | `glob` / `grep` | 路径列表；`path:line:text` | 直接喂给 `read` |
| 理解 | `read` | `numbered` 带行号 + `content` 未编号原文 | `content` 作为 `edit.old_content` |
| 修改 | `write` / `edit` | 新建；唯一匹配替换 | `write` 拒绝覆盖，`edit` 未命中/歧义失败 |
| 验证 | `bash` | `stdout` / `stderr` / `exit_code`，文本含 `exit code:` | `exit_code` 为 0 收工，非 0 回到 `edit` |

所有工具返回统一信封：

```ts
interface ToolResult {
  ok: boolean;
  stage: Stage;
  tool: string;
  data: Record<string, unknown>;
  text: string;
  error?: { code: string; message: string };
}
```

## 目录结构

```
coding-agent/
├── README.md
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── docs/
│   ├── README.md             # 文档索引
│   ├── 产品设计.md
│   └── 技术方案.md
├── frontend/                 # 独立前端工程（Vite + React）
│   ├── package.json          # dev / build / preview
│   └── src/                  # 组件、样式、API 客户端
├── backend/                  # 后端工程（与 frontend 对称）
│   └── src/
│   ├── index.ts
│   ├── cli.ts
│   ├── cli-interactive.ts    # --interactive 多轮会话
│   ├── session-store.ts      # --session / --resume 会话落盘与读回
│   ├── agent/
│   │   ├── loop.ts           # runAgent（onEvent / onStep / trace）
│   │   ├── policy.ts
│   │   └── trace.ts          # buildTrace / parseTrace / assertTrace
│   ├── llm/
│   │   ├── provider.ts       # LLMProvider（next + 可选 stream）
│   │   ├── registry.ts       # Provider 注册表（插件化）
│   │   ├── streaming.ts      # StreamEvent 折返工具
│   │   ├── demo-provider.ts
│   │   ├── scripted-provider.ts
│   │   └── openai-provider.ts
│   ├── tools/
│   │   ├── types.ts
│   │   ├── registry.ts
│   │   ├── list-dir.ts
│   │   ├── glob.ts
│   │   ├── grep.ts
│   │   ├── read.ts
│   │   ├── write.ts
│   │   ├── edit.ts
│   │   └── bash.ts
│   ├── web/
│   │   ├── server.ts         # HTTP 服务（/ /api/health /api/run /api/run/stream /api/sessions）
│   │   ├── static.ts         # frontend/dist 静态托管（GET / 与 /assets/*）
│   │   └── sessions.ts       # 会话历史的只读列举与显式删除
│   └── workspace/
│       ├── safe-path.ts
│       ├── real-path.ts
│       └── atomic-write.ts
└── tests/
    ├── tools.test.ts
    ├── safety.test.ts
    ├── loop.test.ts
    ├── streaming.test.ts
    ├── interactive.test.ts
    ├── trace.test.ts
    ├── web-ui.test.ts
    ├── provider-registry.test.ts
    ├── session-persist.test.ts
    ├── openai-provider.test.ts
    ├── cli.test.ts
    ├── atomic-write.test.ts
    ├── bash-unix.test.ts
    └── helpers.ts
```

## 测试与验收

```bash
npm run typecheck   # tsc --noEmit
npm run test        # vitest run
npm run verify      # typecheck + test
```

覆盖范围：

- 工具输入输出与错误码：`WRITE_EXISTS` / `EDIT_NO_MATCH` / `EDIT_AMBIGUOUS` / `PATH_OUTSIDE_WORKSPACE`
- `read` 行号与原文、CRLF 兼容、`edit` 的 `$` 特殊序列按字面写入
- 符号链接越界：`read` / `list_dir` / `bash` / `write` / `glob` / `grep`
- 五阶段数据流与验证失败回改闭环
- 流式事件顺序（text → tool_call → done）、`collectStream` 与非流式等价、无 `stream()` 的 Provider 回退、OpenAI SSE 解析与回退
- 交互式会话多轮隔离、退出命令与 EOF、单轮异常不中断
- trace 结构完整、失败步导出 error、`parseTrace` 读回深度相等、可注入时钟
- Web UI：`/api/health`、`/api/run`、SSE 事件序列与错误前置 JSON、trace 回放静态断言、会话管理端点与越界/坏文件容错、trace 对比差异模型
- Provider 注册表：内置三类全部注册、名字规范与重复注册、`override`、插件不碰工具注册表
- 会话落盘结构、读回校验、轮次编号连续、不传参数时零文件副作用
- OpenAI Provider 请求体、工具 schema、done 响应、HTTP 错误
- CLI 参数解析与 demo 端到端
- Windows `rename` 瞬态重试策略
- Unix 进程组超时（非 Windows 运行）

## 已知限制

- `realpath` 校验与实际读写之间存在 TOCTOU 窗口；生产环境建议在 OS 层禁止工作区内符号链接创建。
- OpenAI Provider 不使用原生 function calling：即使走 SSE 流式，工具调用仍由累积文本按 JSON 协议解析。
- 交互式会话不跨轮保留对话历史；跨轮可追溯的部分靠 `--session` 落盘的 `turns[]`（只存任务摘要与轨迹计数，不存 messages 全量）。
- Web UI 无鉴权、无多用户、无后台队列，只监听 `127.0.0.1`，仅供本机开发与教学演示；SSE 不支持断线重连与断点续传。
- 会话 Web 管理只列 `.sessions/` 下的会话文件：无分页、无搜索、无跨目录遍历、无重命名；写入口仍只来自 CLI。
- trace 对比固定 2 份并按数组下标配对：不做 N 路对比、不深比较 `args` / `data`，只高亮 `tool` / `stage` / `result.ok`。
- 进程崩溃时可能残留 `.tmp` 临时文件；目标文件本身不会半写。
- `bash` 不是安全沙箱：只约束 `cwd`，不限制命令访问工作区外资源。

## 文档

- [产品设计](docs/产品设计.md)：做什么 / 不做什么 / 验收标准
- [技术方案](docs/技术方案.md)：架构、工具契约、错误码、路径安全、已知限制

---

## 作者

**bosskeyichi** · [github.com/bosskeyichi](https://github.com/bosskeyichi)

## 许可

[MIT](LICENSE) © 2026 bosskeyichi


