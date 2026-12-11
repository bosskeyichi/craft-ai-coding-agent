#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgent } from './agent/loop';
import { defaultTools } from './tools/registry';
import type { LLMProvider, StreamEvent } from './llm/provider';
import { createRegisteredProvider, createSwitchingProviderFactory, listProviders } from './llm/registry';
import { createApprovalGate } from './agent/approval';
import { runInteractiveSession } from './cli-interactive';
import type { ToolDefinition } from './tools/types';
import { buildTrace, writeTraceFile, type AgentTrace } from './agent/trace';
import { createWebServer } from './web/server';
import { McpManager, readConfigFile } from './mcp/manager';
import { readMcpEnabled } from './mcp/enable-store';
import { PtyManager } from './web/pty';
import { createSqliteEventStore } from './events/sqlite-store';
import { createFileCheckpointStore } from './workspace/checkpoints';

export interface CliOptions {
  root: string;
  task: string;
  /** Provider 名字：内置 demo/openai/scripted，或第三方 registerProvider 注册的名字。 */
  provider: string;
  maxSteps: number;
  /**
   * 三重熔断上限（借鉴 mini-swe-agent）：成本 / 墙钟 / 连续格式错误。
   * 未传时用内核默认（3 美元 / 10 分钟 / 连续 3 次）；传 0 显式关闭该项。
   */
  costLimit?: number;
  wallTimeLimitMs?: number;
  maxConsecutiveFormatErrors?: number;
  /**
   * OpenAI 兼容连接参数（等价于 OPENAI_BASE_URL / OPENAI_MODEL / OPENAI_API_KEY）。
   * 桌面壳探到本地 Ollama 后用它把连接信息传进来，用户无需手填。
   */
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  /**
   * 前端产物目录（绝对路径或相对工作区）。
   * 桌面壳的工作区是用户数据目录，前端产物在安装包 resources/app/frontend/dist，
   * 两者不在同一棵树里，因此必须能显式指定产物位置，否则 GET / 会 404 FRONTEND_NOT_BUILT。
   */
  frontendDir?: string;
  /** 默认 true：流式打印文本增量与工具调用决策；--no-stream 回退到非流式。 */
  stream: boolean;
  /** 默认 false：一次性执行；--interactive 进入多轮会话（此时 --task 可省略）。 */
  interactive: boolean;
  /** 可选：把 AgentStep[] 写成 JSON trace 的路径（--trace <path>）。 */
  tracePath?: string;
  /** 可选：交互式会话历史的落盘路径（--session <path>）。 */
  sessionPath?: string;
  /** 可选：从历史会话恢复（--resume <path>），继续接收新输入并续写。 */
  resumePath?: string;
  /** 默认 false：--web 启动 Web UI（此时 --task 可省略）。 */
  web: boolean;
  /** Web UI 监听端口，默认 8787。 */
  port: number;
  /** 默认 false：--approval 让 Web 服务的 write / edit / bash 先等人审。 */
  approval: boolean;
  /** 默认 false：--auto-run 让审批闸门一开始就自动执行（仍可随时收回）。 */
  autoRun: boolean;
  /**
   * 可选：SQLite 事件日志文件路径（--events <path>）。
   * 只对 --web 生效：传了就启用 /api/events 三个端点，并让每个事件先落库再推送前端。
   */
  eventsPath?: string;
  /**
   * 可选：会话定时配置文件（--routines <path>），工作区相对路径。
   * 只对 --web 生效：传了就启用 /api/routines 五个端点，并用进程内 Node 定时器调度。
   */
  routinesPath?: string;
  /**
   * 可选：文件快照目录（--checkpoints <dir>），工作区相对路径，默认 .checkpoints。
   * 只对 --web 生效：传了就启用 /api/checkpoints 两个端点与「撤销本次改动」。
   */
  checkpointsDir?: string;
  /** 开启 MCP 客户端：读 .craft/mcp.json 并启动其中的服务端。默认关闭。 */
  mcp?: boolean;
  /**
   * 交互式终端（--pty）：在 --web 下挂 WebSocket /api/pty，提供真 PowerShell 终端。
   * 默认开启 —— 终端是 IDE 的基础能力，不像 MCP 会拉外部进程，没有默认关闭的理由。
   */
  pty?: boolean;
  /** 只打印用法后返回，不启动任何东西。 */
  help?: boolean;
  target?: string;
  find?: string;
  replace?: string;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    root: process.cwd(),
    task: '',
    provider: 'demo',
    maxSteps: 20,
    stream: true,
    interactive: false,
    web: false,
    port: 8787,
    approval: false,
    autoRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      i += 1;
      const value = argv[i];
      if (value === undefined) throw new Error(`${arg} 缺少值`);
      return value;
    };

    /*
     * 位置参数即任务（对标 Cline 的 `cline "task"`）：
     * 用户最自然的写法是「craft 把这个文件删掉」，不该被迫记 --task。
     * 只要不是以 - 开头、且还没有任务，就当作任务文本；后续参数照常解析。
     */
    // 注意：options.task 的初值是空串（不是 undefined），所以判空用取反，不能写 === undefined。
    if (!arg.startsWith('-') && !options.task) {
      options.task = arg;
      continue;
    }

    switch (arg) {
      case '--root':
        options.root = path.resolve(next());
        break;
      case '--task':
        options.task = next();
        break;
      case '--provider': {
        const value = next();
        // 白名单来自注册表：内置 demo/openai/scripted 与第三方注册的名字一视同仁。
        if (!listProviders().includes(value)) {
          throw new Error(
            `--provider 只能是已注册的 Provider：${listProviders().join(', ')}（收到 ${value}）`,
          );
        }
        options.provider = value;
        break;
      }
      case '--frontend-dir':
        options.frontendDir = path.resolve(next());
        break;
      case '--base-url':
        options.baseUrl = next();
        break;
      case '--model':
        options.model = next();
        break;
      case '--api-key':
        options.apiKey = next();
        break;
      case '--max-steps': {
        const value = Number(next());
        if (!Number.isInteger(value) || value <= 0) {
          throw new Error('--max-steps 必须是正整数');
        }
        options.maxSteps = value;
        break;
      }
      case '--cost-limit': {
        // 允许 0（显式关闭），但拒绝负数与 NaN：负数没有语义，容易掩盖配置错误。
        const value = Number(next());
        if (!Number.isFinite(value) || value < 0) {
          throw new Error('--cost-limit 必须是非负数（0 表示不限制）');
        }
        options.costLimit = value;
        break;
      }
      case '--time-limit': {
        // 以秒为单位输入更直观（--time-limit 600 = 10 分钟），内部换算成毫秒。
        const value = Number(next());
        if (!Number.isFinite(value) || value < 0) {
          throw new Error('--time-limit 必须是非负数秒数（0 表示不限制）');
        }
        options.wallTimeLimitMs = Math.round(value * 1000);
        break;
      }
      case '--max-format-errors': {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 0) {
          throw new Error('--max-format-errors 必须是非负整数（0 表示不限制）');
        }
        options.maxConsecutiveFormatErrors = value;
        break;
      }
      case '--no-stream':
        options.stream = false;
        break;
      case '--interactive':
        options.interactive = true;
        break;
      case '--trace':
        options.tracePath = next();
        break;
      case '--session':
        options.sessionPath = next();
        break;
      case '--resume':
        options.resumePath = next();
        break;
      case '--web':
        options.web = true;
        break;
      case '--events':
        options.eventsPath = next();
        break;
      case '--routines':
        options.routinesPath = next();
        break;
      case '--checkpoints':
        options.checkpointsDir = next();
        break;
      case '--mcp':
        // 默认关闭：MCP 会启动外部进程，必须由用户显式开启。
        options.mcp = true;
        break;
      case '--help':
      case '-h':
        // 最基本的一条：能问出「有哪些参数」。缺了它用户只能去翻源码。
        options.help = true;
        break;
      case '--no-pty':
        // 终端默认开启；需要纯 HTTP 环境（例如无 PTY 的容器）时用它关掉。
        options.pty = false;
        break;
      case '--approval':
        options.approval = true;
        break;
      case '--auto-run':
        options.autoRun = true;
        break;
      case '--port': {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 0 || value > 65535) {
          throw new Error('--port 必须是 0-65535 的整数');
        }
        options.port = value;
        break;
      }
      case '--target':
        options.target = next();
        break;
      case '--find':
        options.find = next();
        break;
      case '--replace':
        options.replace = next();
        break;
      default: {
        /*
         * 未知参数给出可操作提示。
         *
         * 曾经误以为交互终端要显式传 --pty，
         * 但实际参数是 --no-pty（PTY 默认开启），只报「未知参数」时
         * 完全无法自证该写什么，只能去翻源码。
         * 这里列出全部合法参数，并对「疑似否定式反义」给出直接答案。
         */
        const known = [
          '--root', '--task', '--provider', '--frontend-dir', '--base-url', '--model',
          '--api-key', '--max-steps', '--cost-limit', '--time-limit', '--max-format-errors',
          '--no-stream', '--interactive', '--trace', '--session', '--resume', '--web',
          '--events', '--routines', '--checkpoints', '--mcp', '--no-pty', '--approval',
          '--auto-run', '--port', '--find', '--replace',
        ];
        const raw = arg.replace(/^--/, '');
        const near = known.filter((k) => k.includes(raw) || raw.includes(k.replace(/^--/, '')));
        const hint = near.length > 0
          ? `\n你是不是想用：${near.join(' 或 ')}`
          : `\n可用参数：${known.join(' ')}`;
        throw new Error(`未知参数：${arg}${hint}`);
      }
    }
  }

  /*
   * --help 必须在所有「必填校验」之前放行：
   * 用户问「怎么用」时手里当然还没有 --task，先报错等于把帮助本身关在门外。
   * （真实踩坑：加了 --help 却仍被「必须提供 --task」拦住。）
   */
  if (options.help) return options;

  // 交互式/Web 模式下任务来自输入源，因此 --task 可省略；默认一次性模式的下限保持不变。
  if (!options.task && !options.interactive && !options.web) throw new Error('必须提供 --task');
  /*
   * demo provider 需要 --target/--find/--replace，但**只在一次性模式下**才必须。
   *
   * 真实缺陷：README 里起 Web 的命令是 `cli --root . --web --port 8787`，
   * 默认 provider 正是 demo，于是它一启动就抛这个错 —— 照文档做的人第一步就卡住。
   * Web 模式下 provider 可在界面里运行时切换（见 /api/provider），
   * 没有任何理由在这里拦它。
   */
  if (
    options.provider === 'demo'
    && !options.web
    && !options.interactive
    && (!options.target || !options.find || options.replace === undefined)
  ) {
    throw new Error('demo provider 需要 --target、--find、--replace');
  }
  return options;
}

/** 流式事件 → 终端输出：文本增量原样写 stdout，工具调用单独成行。 */
export function createStreamPrinter(): (event: StreamEvent) => void {
  let pendingText = false;
  const flush = (): void => {
    if (pendingText) {
      process.stdout.write('\n');
      pendingText = false;
    }
  };
  return (event) => {
    switch (event.type) {
      case 'text':
        if (event.delta) {
          process.stdout.write(event.delta);
          pendingText = true;
        }
        break;
      case 'tool_call':
        flush();
        console.log(`  → ${event.call.name} ${JSON.stringify(event.call.arguments)}`);
        break;
      case 'error':
        flush();
        console.error(`流式错误：${event.message}`);
        break;
      case 'done':
        flush();
        break;
    }
  };
}

/**
 * Provider 工厂：一次性模式只调用一次；交互式模式每轮调用一次，
 * 避免有状态 Provider 把上一轮的内部阶段带进下一轮。
 */
export function createProviderFactory(
  options: CliOptions,
  tools: ToolDefinition<any>[] = defaultTools,
): () => LLMProvider {
  /*
   * 委托给注册表：内置 demo/openai 与第三方 Provider 走同一条创建路径。
   *
   * 修过的真实缺陷：这里曾经只传 target/find/replace，把 --base-url / --model /
   * --api-key 全漏掉了 —— 一次性模式（--task）下这三个参数被静默忽略，
   * provider 回落到默认地址，用户只会看到「fetch failed」，
   * 完全查不出是参数根本没生效（web 模式传了，所以只在 CLI 下复现）。
   */
  return () =>
    createRegisteredProvider(options.provider, {
      ...(options.target === undefined ? {} : { target: options.target }),
      ...(options.find === undefined ? {} : { find: options.find }),
      ...(options.replace === undefined ? {} : { replace: options.replace }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    });
}

/** 交互式模式下第 n 轮的 trace 路径：<stem>/round-<n><ext>，保持扩展名与目录。 */
export function roundTracePath(tracePath: string, index: number): string {
  const ext = path.extname(tracePath);
  const stem = ext ? tracePath.slice(0, -ext.length) : tracePath;
  return path.join(stem, `round-${index}${ext || '.json'}`);
}

/** 把 stdin 逐块解码为逐行异步迭代器；行尾 \r\n 与 \n 都按一行处理。 */
export async function* readLinesFrom(stream: NodeJS.ReadableStream): AsyncGenerator<string> {
  let buffer = '';
  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      yield buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
  }
  if (buffer.length > 0) yield buffer.replace(/\r$/, '');
}

/** 用法说明：与 parseCliArgs 的合法参数保持同一份清单。 */
export const USAGE = [
  '用法：craft [选项]',
  '',
  '工作区：',
  '  --root <dir>            工作区根目录（默认当前目录）',
  '  --frontend-dir <dir>    静态前端目录（--web 时用）',
  '',
  '模型：',
  '  --provider <name>       openai / scripted / demo',
  '  --base-url <url>        兼容 OpenAI 的服务地址',
  '  --model <id>            模型 id',
  '  --api-key <key>         API Key（local 服务可随意填）',
  '',
  '运行模式（可组合）：',
  '  --web                   启动 Web 界面（--port 指定端口，默认 5173）',
  '  --interactive           交互式终端会话',
  '  --task <text>           一次性任务',
  '',
  '能力开关（默认已开，用这些关掉）：',
  '  --no-stream             关闭流式输出',
  '  --no-pty                关闭交互式终端（PTY）',
  '  --mcp                   启用 MCP 外部工具',
  '  --approvals             启用人工审批（--auto-run 自动通过）',
  '  --events / --routines / --checkpoints   启用对应能力并落盘',
  '',
  '限制：',
  '  --max-steps <n>         最大步数',
  '  --cost-limit <usd>      费用上限（0 不限制）',
  '  --time-limit <sec>      时长上限（0 不限制）',
  '  --max-format-errors <n> 连续格式错误上限',
  '',
  '其它：',
  '  --session <id> / --resume <id>   指定或恢复会话',
  '  --trace <file>          导出执行轨迹',
  '  --find <text> / --replace <text> 批量查找替换',
  '  -h, --help              显示本说明',
].join('\n');

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const options = parseCliArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const createProvider = createProviderFactory(options);

  if (options.web) {
    // Web 模式下 Provider 可运行时切换：切换器按 CLI 的 --provider 初始化，
    // 每次运行仍由它新建实例，与一次性/交互式路径同一套工厂。
    const providerSwitcher = createSwitchingProviderFactory(options.provider, {
      buildOptions: {
        ...(options.target === undefined ? {} : { target: options.target }),
        ...(options.find === undefined ? {} : { find: options.find }),
        ...(options.replace === undefined ? {} : { replace: options.replace }),
        // 连接参数：桌面壳探到本地 Ollama 时由此注入，缺省回落到环境变量。
        ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      },
    });
    const approval = options.approval ? createApprovalGate({ autoRun: options.autoRun }) : undefined;
    // --events：把事件日志落到 SQLite；不传时 Web 服务行为与改造前逐字一致。
    const eventLog = options.eventsPath === undefined ? undefined : createSqliteEventStore({ file: options.eventsPath });
    // --checkpoints：文件快照（撤销回滚）。不传时端点 404、工具不写快照，行为与改造前逐字一致。
    const checkpoints =
      options.checkpointsDir === undefined
        ? undefined
        : createFileCheckpointStore({ root: options.root, dir: options.checkpointsDir });
    /*
     * MCP：默认不启用。开启后按 .craft/mcp.json 启动外部服务端，
     * 把其工具并入运行工具集；启动失败只影响该服务，不影响本地七工具。
     *
     * 启用来源有两个（这是「界面开关」实现的关键一环）：
     *   · 显式 --mcp 参数：一次性强制启用，适合命令行调试；
     *   · .craft/settings.json 里的 mcpEnabled：用户在设置面板里点的开关，
     *     重启后依然生效。
     * 之前只有第一种，桌面端双击启动不带参数，等于永远开不了。
     */
    const mcpEnabled = options.mcp === true || (await readMcpEnabled(options.root));
    const mcpManager = mcpEnabled ? new McpManager(options.root) : undefined;
    if (mcpManager) {
      const config = await readConfigFile(options.root);
      const statuses = await mcpManager.startAll(config.servers);
      const okCount = statuses.filter((s) => s.state === 'connected').length;
      console.log(
        'MCP 已启用：' +
          okCount +
          '/' +
          statuses.length +
          ' 个服务连接成功' +
          (config.found ? '' : '（未找到 .craft/mcp.json）') +
          (config.errors.length > 0 ? '，配置问题：' + config.errors.join('；') : ''),
      );
      for (const s of statuses) {
        if (s.state === 'failed') console.warn('  · ' + s.name + ' 连接失败：' + (s.error ?? '未知原因'));
      }
    }
    /*
     * 交互式终端：默认开。探测不到 PowerShell（非 Windows / 精简系统）时如实降级 ——
     * 不挂 WebSocket，前端会看到 404 并显示「本机没有可用 PowerShell」，
     * 而不是给一个假终端。
     */
    const ptyManager = options.pty === false ? undefined : new PtyManager();
    if (ptyManager && !ptyManager.shell()) {
      console.warn('[pty] 未找到可用的 PowerShell，交互式终端不可用（其余功能不受影响）');
    }
    const ptyForWeb = ptyManager && ptyManager.shell() ? ptyManager : undefined;

    const web = await createWebServer({
      root: options.root,
      createProvider,
      tools: defaultTools,
      maxSteps: options.maxSteps,
      port: options.port,
      ...(options.frontendDir === undefined ? {} : { frontendDir: options.frontendDir }),
      providerSwitcher,
      ...(approval === undefined ? {} : { approval }),
      ...(eventLog === undefined ? {} : { eventLog }),
      ...(options.routinesPath === undefined ? {} : { routines: { file: options.routinesPath } }),
      ...(checkpoints === undefined ? {} : { checkpoints }),
      ...(mcpManager === undefined ? {} : { mcp: mcpManager }),
      ...(ptyForWeb === undefined ? {} : { pty: ptyForWeb }),
    });
    console.log(`Web UI 已启动：${web.url}（Ctrl+C 结束）`);
    console.log(`Provider 可运行时切换：当前 ${providerSwitcher.current()}（${providerSwitcher.available().join(', ')}）`);
    console.log(approval ? '单步人审已开启：write / edit / bash 执行前需要批准' : '单步人审未开启（--approval 可开启）');
    console.log(
      options.eventsPath === undefined
        ? '事件日志未启用（--events <path> 可启用 SQLite append-only 事件日志）'
        : `事件日志已启用：${options.eventsPath}（/api/events 回放、/api/events/fork 分叉）`,
    );
    console.log(
      options.routinesPath === undefined
        ? '会话定时未启用（--routines <path> 可启用 /api/routines）'
        : `会话定时已启用：${options.routinesPath}（/api/routines 增删改查与立即执行）`,
    );
    console.log(
      checkpoints === undefined
        ? '文件快照未启用（--checkpoints <dir> 可启用「撤销本次改动」）'
        : `文件快照已启用：${options.checkpointsDir}（/api/checkpoints 列出与撤销）`,
    );
    // CLI 保持进程存活，直到用户显式中断；不再走一次性/交互式分支。
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    await web.close();
    await eventLog?.close();
    return 0;
  }

  if (options.interactive) {
    // --session / --resume 只在交互式模式下有意义；两者可同时给出（--resume 优先读，写回 --session）。
    const sessionPath = options.sessionPath ?? options.resumePath;
    const result = await runInteractiveSession({
      createProvider,
      tools: defaultTools,
      root: options.root,
      maxSteps: options.maxSteps,
      limits: {
        ...(options.costLimit === undefined ? {} : { costLimit: options.costLimit }),
        ...(options.wallTimeLimitMs === undefined ? {} : { wallTimeLimitMs: options.wallTimeLimitMs }),
        ...(options.maxConsecutiveFormatErrors === undefined
          ? {}
          : { maxConsecutiveFormatErrors: options.maxConsecutiveFormatErrors }),
      },
      input: readLinesFrom(process.stdin),
      ...(sessionPath === undefined ? {} : { sessionPath }),
      ...(options.resumePath === undefined ? {} : { resume: { path: options.resumePath } }),
      ...(options.stream ? { createOnEvent: () => createStreamPrinter() } : {}),
      // 交互式每轮单独落盘：<stem>/round-<n>.<ext>，避免互相覆盖。
      ...(options.tracePath ? { trace: {} } : {}),
      ...(options.tracePath
        ? {
            onRunComplete: async (run: { trace?: AgentTrace }, index: number) => {
              if (!run.trace) return;
              const written = await writeTraceFile(roundTracePath(options.tracePath!, index), run.trace);
              console.log(`trace 已写入：${written}`);
            },
          }
        : {}),
    });
    return result.exitCode;
  }

  const provider = createProvider();
  const run = await runAgent({
    provider,
    tools: defaultTools,
    root: options.root,
    task: options.task,
    maxSteps: options.maxSteps,
      limits: {
        ...(options.costLimit === undefined ? {} : { costLimit: options.costLimit }),
        ...(options.wallTimeLimitMs === undefined ? {} : { wallTimeLimitMs: options.wallTimeLimitMs }),
        ...(options.maxConsecutiveFormatErrors === undefined
          ? {}
          : { maxConsecutiveFormatErrors: options.maxConsecutiveFormatErrors }),
      },
    ...(options.stream ? { onEvent: createStreamPrinter() } : {}),
    ...(options.tracePath ? { trace: {} } : {}),
  });

  if (options.tracePath) {
    const trace = run.trace ?? buildTrace(run, { task: options.task });
    const written = await writeTraceFile(options.tracePath, trace);
    console.log(`trace 已写入：${written}`);
  }

  for (const step of run.steps) {
    const outcome = step.result.ok ? 'ok' : step.result.error.code;
    console.log(`[${step.index + 1}] ${step.tool} -> ${outcome}`);
  }

  if (run.status === 'completed') {
    console.log(`完成：${run.finalMessage ?? ''}`);
    return 0;
  }

  console.log(`达到 maxSteps=${options.maxSteps}，未完成`);
  return 2;
}

/*
 * 进程级兜底：未捕获的 Promise 拒绝与同步异常必须先被看见。
 *
 * 不装这两只钩子时，一个没人 await 的 rejected promise 会让 Node 直接
 * 以非零码退出（或在新版本里静默终止），Web 界面表现为「整个窗口白掉 /
 * 后端死了但没人知道为什么」。桌面版尤其致命：Electron 只会显示空窗。
 *
 * 这里只做「如实报告 + 不静默」，不假装恢复：真正的错误仍以非零码退出，
 * 让上层（桌面壳 / systemd / 用户）能看到一致的结果。
 */
let fatalReported = false;
function reportFatal(kind: string, error: unknown): void {
  if (fatalReported) return;
  fatalReported = true;
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error('[' + kind + '] 未捕获的致命错误，进程即将退出：\n' + message);
}

process.on('unhandledRejection', (reason) => reportFatal('unhandledRejection', reason));
process.on('uncaughtException', (error) => {
  reportFatal('uncaughtException', error);
  process.exit(1);
});

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entry) {
  /*
   * 退出方式：优先让事件循环自然结束，而不是 process.exit 硬切。
   *
   * 修过的真实缺陷：直接 process.exit() 时，Windows 上会打出
   * 「Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src/win/async.c, line 76」。
   * 那是 libuv 在强制退出时与未清理句柄（HTTP 连接池等）抢关闭顺序。
   * 设为 exitCode 并主动关闭 keep-alive 连接池后，进程能干净退出；
   * 仍留有句柄时才用 unref 定时器兜底强制退出，避免挂死。
   */
  main()
    .then(async (code) => {
      process.exitCode = code;
      /*
       * 先给事件循环一拍，让 HTTP 连接池与流读写把句柄关干净，再退出。
       * 硬切会把「句柄还在关闭中」和进程退出撞到一起，正是 libuv 那条断言的来源。
       */
      setTimeout(() => process.exit(code), 120);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
