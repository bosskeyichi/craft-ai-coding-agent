/**
 * MCP 客户端（stdio 传输，零依赖手写）。
 *
 * 为什么不用 @modelcontextprotocol/sdk：
 * 1) 本项目运行时依赖只有 5 个，SDK 会带来 zod/hono/express/jose 等一长串传递依赖；
 * 2) 桌面端要把它打进安装包，体积与供应链面都会变大；
 * 3) 协议本身极简（JSON-RPC 2.0 三件事），自己实现反而更可控、更可测。
 *
 * 协议依据（modelcontextprotocol.io/specification/2025-06-18）：
 * - 生命周期：initialize → initialized 通知 → 正常调用 → close
 * - stdio：每条消息一行 JSON，不得内嵌换行；stdout 只能放协议消息，日志走 stderr
 * - 工具：tools/list 拿清单，tools/call 调用，结果 content[] + isError
 */
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

/** 与服务端约定的协议版本；对方回自己的版本时以它为准。 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  /** 服务端给的 JSON Schema；本项目按需转成自己的 ToolParameterSchema。 */
  inputSchema?: Record<string, unknown>;
}

export interface McpCallResult {
  /** 协议层的 isError；false/缺省表示调用成功。 */
  isError: boolean;
  /** content[] 里所有 text 段拼接（图片等非文本类型只记录类型名）。 */
  text: string;
  /** 原始 content 数组，便于上层按需取结构化数据。 */
  content: unknown[];
}

export interface McpClientOptions {
  /** 启动命令，例如 node 或 npx。 */
  command: string;
  /** 命令参数。 */
  args?: string[];
  /** 工作目录（相对工作区解析由调用方负责）。 */
  cwd?: string;
  /** 环境变量增量。 */
  env?: Record<string, string>;
  /** 单次请求超时；默认 15s。握手与调用都用它。 */
  timeoutMs?: number;
  /** 启动失败/退出时的回调（不抛，交给上层决定是否告警）。 */
  onExit?: (reason: string) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * 一个 MCP 服务端连接。
 *
 * 生命周期严格按协议走：connect() 完成 initialize + initialized 通知，
 * 之后才能 listTools/callTool；close() 关闭 stdin 并终止子进程。
 */
export class McpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private connected = false;
  private closed = false;
  private buffer = '';
  private stderrTail = '';
  private readonly timeoutMs: number;

  constructor(private readonly options: McpClientOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 已完成握手才为 true。 */
  get isConnected(): boolean {
    return this.connected && !this.closed;
  }

  /** 子进程 stderr 的尾部（用于把服务端崩溃原因报给用户）。 */
  get lastStderr(): string {
    return this.stderrTail.trim();
  }

  async connect(): Promise<{ protocolVersion: string; serverName: string; serverVersion: string }> {
    if (this.connected) throw new McpError('MCP_ALREADY_CONNECTED', '该连接已握手，不能重复 initialize');
    this.spawnChild();

    const result = (await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'craft', version: '0.1.0' },
    })) as { protocolVersion?: string; serverInfo?: { name?: string; version?: string } };

    // 协议要求：握手成功后必须发 initialized 通知，服务端才能进入正常阶段。
    this.notify('notifications/initialized', {});
    this.connected = true;

    return {
      protocolVersion: typeof result?.protocolVersion === 'string' ? result.protocolVersion : MCP_PROTOCOL_VERSION,
      serverName: result?.serverInfo?.name ?? 'unknown',
      serverVersion: result?.serverInfo?.version ?? '',
    };
  }

  async listTools(): Promise<McpToolInfo[]> {
    this.assertConnected();
    const result = (await this.request('tools/list', {})) as { tools?: unknown };
    const raw = Array.isArray(result?.tools) ? result.tools : [];
    const out: McpToolInfo[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const tool = item as Record<string, unknown>;
      if (typeof tool.name !== 'string' || !tool.name) continue;
      out.push({
        name: tool.name,
        ...(typeof tool.title === 'string' ? { title: tool.title } : {}),
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        ...(tool.inputSchema && typeof tool.inputSchema === 'object'
          ? { inputSchema: tool.inputSchema as Record<string, unknown> }
          : {}),
      });
    }
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    this.assertConnected();
    const result = (await this.request('tools/call', { name, arguments: args })) as {
      content?: unknown;
      isError?: unknown;
    };
    const content = Array.isArray(result?.content) ? result.content : [];
    const texts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
      else if (typeof p.type === 'string') texts.push('[' + p.type + ']');
    }
    return {
      isError: result?.isError === true,
      text: texts.join('\n'),
      content,
    };
  }

  /** 关闭：先关 stdin 让服务端自行退出，超时再强杀。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new McpError('MCP_CLOSED', '连接已关闭'));
    }
    this.pending.clear();
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // stdin 可能已关闭，忽略。
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程可能已退出。
        }
        resolve();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private assertConnected(): void {
    if (!this.isConnected) throw new McpError('MCP_NOT_CONNECTED', 'MCP 连接尚未就绪，请先 connect');
  }

  private spawnChild(): void {
    const { command, args, cwd, env } = this.options;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args ?? [], {
        cwd,
        env: { ...process.env, ...(env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        // Windows 上 .cmd/.bat 需要 shell 才能启动；用 false 以免 shell 注入命令。
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      throw new McpError('MCP_SPAWN_FAILED', '无法启动 MCP 服务端：' + (error instanceof Error ? error.message : String(error)));
    }
    this.child = child;

    child.on('error', (error) => {
      this.failAll('MCP_SPAWN_FAILED', 'MCP 子进程出错：' + error.message);
      this.options.onExit?.('spawn error: ' + error.message);
    });

    child.on('exit', (code, signal) => {
      const reason = signal ? 'signal ' + signal : 'code ' + String(code);
      this.failAll('MCP_EXITED', 'MCP 子进程已退出（' + reason + '）');
      if (!this.closed) this.options.onExit?.(reason);
      this.connected = false;
    });

    // stdout 按行切分：协议规定每条消息一行，不得内嵌换行。
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this.onLine(line));

    // stderr 只留尾部若干字符用于诊断，不参与协议。
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
  }

  private onLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      // 服务端可能往 stdout 打了非协议内容；忽略但不影响后续消息。
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const obj = msg as Record<string, unknown>;
    if (obj.jsonrpc !== '2.0') return;

    // 响应：有 id 且有 result 或 error。
    if (typeof obj.id === 'number' && (('result' in obj) || ('error' in obj))) {
      const pending = this.pending.get(obj.id);
      if (!pending) return;
      this.pending.delete(obj.id);
      clearTimeout(pending.timer);
      if (obj.error) {
        const err = obj.error as Record<string, unknown>;
        pending.reject(
          new McpError(
            'MCP_RPC_ERROR',
            '服务端返回错误 ' + String(err.code ?? '') + '：' + String(err.message ?? '未知错误'),
          ),
        );
        return;
      }
      pending.resolve(obj.result);
      return;
    }
    // 通知（无 id）当前不消费：tools/list_changed 由上层显式重新 listTools。
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const child = this.child;
    if (!child || this.closed) {
      return Promise.reject(new McpError('MCP_NOT_CONNECTED', 'MCP 连接不可用'));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError('MCP_TIMEOUT', 'MCP 请求超时（' + method + '，' + this.timeoutMs + 'ms）'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          new McpError(
            'MCP_WRITE_FAILED',
            '写入 MCP 服务端失败：' + (error instanceof Error ? error.message : String(error)),
          ),
        );
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    const child = this.child;
    if (!child || this.closed) return;
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      // 通知失败不影响主流程。
    }
  }

  private failAll(code: string, message: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new McpError(code, message));
    }
    this.pending.clear();
  }
}
