import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildTrace, toTraceStep } from '../agent/trace';
import type { AgentTrace, TraceStep } from '../agent/trace';
import { runAgent } from '../agent/loop';
import type { AgentRun, AgentStep } from '../agent/loop';
import { SYSTEM_PROMPT } from '../agent/policy';
import { HOST_SESSION_ID_PATTERN, isRecentlyDeleted, recordTurn } from '../host/api';
import {
  appendTurn,
  createSession,
  makeTurnRecord,
  readSessionFile,
  writeSessionFile,
} from '../session-store';
import type { LLMMessage, LLMProvider, StreamEvent } from '../llm/provider';
import { defaultTools } from '../tools/registry';
import type { ToolDefinition } from '../tools/types';
import {
  SessionRequestError,
  deleteSession,
  listSessions,
  readSession,
} from './sessions';
import type { WebSessionSummary } from './sessions';
import { createStaticServer } from './static';
import {
  CheckpointRequestError,
  listCheckpoints,
  parseCheckpointQuery,
  parseRootParam,
  parseUndoBody,
  toCheckpointError,
  undoCheckpoints,
} from './checkpoints';
import type { CheckpointStore } from '../workspace/checkpoints';
import { TerminalRequestError, parseTerminalBody, runWorkspaceCommand } from './terminal';
import { PtyManager } from './pty';
import { attachPtyWebSocket } from './pty-ws';
import {
  WorkbenchRequestError,
  closeWorkbenchSession,
  renameWorkbenchSession,
  createWorkbenchSession,
  listWorkbenchSessions,
  parseCreateSessionBody,
  toWorkbenchError,
} from '../host/workbench';
import { createObservability, normalizeErrorPayload } from './observability';
import type { Observability, ObservabilityOptions, RunOutcome } from './observability';
import { createMetricsRegistry } from './metrics';
import type { MetricsRegistry, MetricsRegistryOptions } from './metrics';
import {
  FileRequestError,
  editWorkspaceFile,
  listWorkspaceFiles,
  parseEditBody,
  parseJsonBody,
  parseLineNumber,
  parseWriteBody,
  readRootField,
  readWorkspaceFile,
  relativeRootLabel,
  resolveWorkspaceRoot,
  writeWorkspaceFile,
} from './files';
import {
  ApprovalRequestError,
  WorkflowRequestError,
  approvalListPayload,
  buildPlanPayload,
  parseApprovalBody,
  parseAutoRunBody,
  parsePlanBody,
  parsePlanRunBody,
  parseProviderBody,
  planToRunTask,
  providerPayload,
  resolveApprovalPayload,
  setAutoRunPayload,
  switchProviderPayload,
} from './workflow';
import type { ApprovalGate } from '../agent/approval';
import type { ProviderSwitcher } from '../llm/registry';
// 需要 new（界面上的开关能动态创建管理器），所以是值导入而不是 import type。
import { McpManager, readConfigFile } from '../mcp/manager';
import { writeMcpEnabled } from '../mcp/enable-store';
import { bindRunEvents } from './events';
import {
  EventRequestError,
  handleForkEvents,
  handleListEventSessions,
  handleListEvents,
} from './events';
import type { EventStore } from '../events/types';
import { computeNextRun, createRoutineScheduler, createRoutineStore } from '../host/routines';
import type { RoutineRecord, RoutineRunStatus, RoutineScheduler, RoutineStore } from '../host/routines';
import {
  RoutineRequestError,
  assertRoutineId,
  defaultRoutineId,
  parseCreateBody,
  parsePatchBody,
  parseRoutineRoute,
  routinesDisabled,
  sendRoutineError,
  toRoutineView,
} from './routines';

/** 请求体上限：Web UI 只提交任务描述，256 KB 足够且能防止内存滥用。 */
export const MAX_BODY_BYTES = 256 * 1024;

/** 多轮历史入口上限：最多带最近 40 条消息、每条最多 8000 字符，防止把整段会话无限制灌进来。 */
const MAX_HISTORY_MESSAGES = 40;
const MAX_HISTORY_MESSAGE_CHARS = 8000;

/**
 * 合并磁盘历史与请求历史。
 *
 * 请求历史来自本页面（可能已包含磁盘上还没有的最近几轮），磁盘历史跨进程存在。
 * 直接相加会重复，所以从「磁盘长度」开始取请求历史的后半段：
 * 请求历史通常比磁盘新且更长，取它的尾部才是新增部分。
 * 两者都为空时返回 undefined，让调用方保持「完全不带 history」的原行为。
 */
function mergeHistory(
  disk: LLMMessage[],
  request: LLMMessage[] | undefined,
): LLMMessage[] | undefined {
  const fromRequest = request ?? [];
  if (disk.length === 0 && fromRequest.length === 0) return undefined;
  if (disk.length === 0) return fromRequest.slice(-MAX_HISTORY_MESSAGES);
  if (fromRequest.length === 0) return disk.slice(-MAX_HISTORY_MESSAGES);
  // 请求历史覆盖了磁盘历史的场景：以请求为准，避免同一段对话出现两遍。
  if (fromRequest.length >= disk.length) return fromRequest.slice(-MAX_HISTORY_MESSAGES);
  return [...disk.slice(0, disk.length - fromRequest.length), ...fromRequest].slice(-MAX_HISTORY_MESSAGES);
}

/**
 * 确保该 sessionId 在宿主会话表里存在（幂等）。
 *
 * 真实不一致：/api/run 带 sessionId 时会把记录写进 <sessionsDir>/host/<id>.json，
 * 却不注册宿主会话，于是「磁盘有文件、/api/host/sessions 列表为空」——
 * 用户在历史面板看得到这轮对话，却在会话列表里找不到，既不能切回也不能删除。
 * 这里按需注册一次：已存在就跳过（重复调用无副作用），新建时沿用同一个 id，
 * 这样磁盘文件与内存会话指向同一份记录。
 */
function ensureHostSession(options: WebServerOptions, sessionId: string | undefined): void {
  if (!sessionId) return;
  /*
   * 刚被用户删除的会话不重建。
   * 删除与运行并发时（实测：del=200 run=200），run 会发现会话不存在又建回来，
   * 用户看到「删了又回来」。删除是明确意图，这里直接跳过。
   */
  if (isRecentlyDeleted(sessionId)) return;
  try {
    const existing = listWorkbenchSessions(options.root).some((item) => item.id === sessionId);
    if (existing) return;
    createWorkbenchSession(
      {
        root: options.root,
        createProvider: effectiveProviderFactory(options),
        ...(options.tools === undefined ? {} : { tools: options.tools }),
        ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
        ...(options.approval === undefined ? {} : { approval: options.approval }),
        persistDir: path.join(options.root, options.sessionsDir ?? '.sessions', 'host'),
      },
      { id: sessionId },
    );
  } catch {
    // 注册失败不该挡住这一轮对话：会话列表少一条，比对话跑不起来轻得多。
  }
}

/** 会话文件保留上限：超过就按最后修改时间淘汰最旧的。 */
const MAX_HOST_SESSION_FILES = 200;

/**
 * 清理过多的会话文件，保留最近 MAX_HOST_SESSION_FILES 个。
 *
 * 为什么需要：每轮对话都会写/更新一个 <sessionId>.json，但只有显式「删除会话」才会删文件。
 * 长期使用下目录会无限增长（几百上千个小文件），拖慢列表与磁盘占用。
 * 按 mtime 淘汰最旧的，且**只删文件不删内存会话**：正在用的会话仍可访问，
 * 只是它的磁盘记录可能已被淘汰（下次写入会重新建立）。
 * 任何失败都只警告：清理是维护动作，不能影响正常对话。
 */
async function pruneHostSessionFiles(options: WebServerOptions): Promise<void> {
  const dir = hostSessionDir(options);
  try {
    const names = (await fs.readdir(dir)).filter((name) => name.endsWith('.json'));
    if (names.length <= MAX_HOST_SESSION_FILES) return;
    const stats = await Promise.all(
      names.map(async (name) => {
        const full = path.join(dir, name);
        const info = await fs.stat(full).catch(() => null);
        return { full, mtime: info?.mtimeMs ?? 0 };
      }),
    );
    // 旧的在前：只删超出上限的那部分。
    stats.sort((a, b) => a.mtime - b.mtime);
    const drop = stats.slice(0, stats.length - MAX_HOST_SESSION_FILES);
    for (const item of drop) {
      await fs.unlink(item.full).catch(() => undefined);
    }
  } catch {
    // 目录不存在或不可读：跳过。
  }
}

/** 会话持久化目录（工作区相对）：<sessionsDir>/host/<sessionId>.json。 */
function hostSessionDir(options: WebServerOptions): string {
  return path.join(options.root, options.sessionsDir ?? '.sessions', 'host');
}

/**
 * 从会话文件恢复多轮历史。
 *
 * 为什么需要它：Web 对话走 /api/run，而 /api/host/sessions 只是个「会话壳」（可建/可删/可列）。
 * 之前两者不通，所以「刷新或重启后历史没了」——历史只活在前端内存里。
 * 这里按 sessionId 读回该会话已记录的对话原文，和请求带来的 history 合并：
 * 磁盘是长历史（跨进程），请求里的 history 是本次页面看到的（可能更新），两者按顺序拼。
 */
async function restoreHistoryFrom(
  options: WebServerOptions,
  sessionId: string | undefined,
): Promise<LLMMessage[]> {
  if (!sessionId) return [];
  try {
    const file = path.join(hostSessionDir(options), sessionId + '.json');
    const record = await readSessionFile(file);
    if (!record) return [];
    const out: LLMMessage[] = [];
    for (const turn of record.turns) {
      for (const message of turn.messages ?? []) {
        out.push({ role: message.role, content: message.content });
      }
    }
    return out;
  } catch {
    // 读不出来就按「没有磁盘历史」处理：不能让磁盘问题挡住这一轮对话。
    return [];
  }
}

/**
 * 把这一轮写进会话文件（问 + 答）。
 *
 * 只记对话原文，不记工具细节；工具执行明细在 trace / steps 里，磁盘记录面向「对话恢复」。
 * 写失败只吞掉：持久化是增强，不能让本轮结果因为磁盘问题而失败。
 */
async function persistTurnTo(
  options: WebServerOptions,
  sessionId: string | undefined,
  task: string,
  answer: string,
  status: string,
  steps: number,
): Promise<void> {
  if (!sessionId) return;
  /*
   * 已删除的会话不再落盘。
   * 墓碑期内即使有并发的 run 跑完，也不该把文件重新写出来——
   * 否则「删除会话」只删了内存与列表，磁盘上又冒出一份，用户下次还能按 id 找回历史。
   * 删除必须是彻底的：文件不重建。
   */
  if (isRecentlyDeleted(sessionId)) return;
  try {
    const dir = hostSessionDir(options);
    const file = path.join(dir, sessionId + '.json');
    const existing = (await readSessionFile(file)) ?? createSession();
    const row = makeTurnRecord(
      existing.turns.length + 1,
      task,
      status === 'completed' ? 'completed' : status === 'max_steps' ? 'max_steps' : 'error',
      steps,
      answer,
      new Date(),
      [
        { role: 'user', content: task },
        ...(answer.trim() ? [{ role: 'assistant' as const, content: answer }] : []),
      ],
    );
    await writeSessionFile(file, appendTurn(existing, row));
    /*
     * 磁盘写成功后同步内存状态：/api/host/sessions 的 turns/historyMessages
     * 和下一轮的历史上下文都读内存，不补这一步会出现
     * 「磁盘有记录、列表显示 0 轮、多轮对话丢上文」的割裂。
     */
    recordTurn(sessionId, task, answer);
    // 写完后顺手清理超额文件：不阻塞本轮返回，失败也只警告。
    void pruneHostSessionFiles(options);
  } catch (error) {
    // 写盘失败不能让本轮失败，但也不能静默：把原因打到 stderr 便于排查（不泄露密钥）。
    console.warn('[persist] 写入会话失败：', error instanceof Error ? error.message : String(error));
  }
}

export interface WebServerOptions {
  /** 工作区根目录；工具路径约束仍由内核负责。 */
  root: string;
  /** 与 CLI 同源的 Provider 工厂，每次运行新建实例。 */
  createProvider: () => LLMProvider;
  /** 默认 defaultTools（仍是五阶段七工具）。 */
  tools?: ToolDefinition<any>[];
  /**
   * 追加到系统提示末尾的运行时说明（纯增量，默认空串）。
   * 用于把「当前工具基准目录」告诉模型；默认路径下不传，systemPrompt 契约不变。
   */
  systemPromptSuffix?: string;
  /**
   * 本轮之前的对话历史（纯增量，默认空数组）。
   * 多轮对话靠它把上文带给模型；不传时 messages 只含本轮任务，行为不变。
   */
  history?: LLMMessage[];
  /** 默认 20。 */
  maxSteps?: number;
  /** 三重熔断上限（成本/墙钟/连续格式错误）；不传用内核默认。 */
  limits?: Partial<import('../agent/limits').LimitConfig>;
  /** 默认 127.0.0.1，只监听本机。 */
  host?: string;
  /** 默认 0：由系统分配空闲端口（便于测试）。CLI 传 8787。 */
  port?: number;
  /** 会话目录（工作区相对路径），默认 '.sessions'；越界直接拒绝。 */
  sessionsDir?: string;
  /** 前端产物目录（工作区相对路径），默认 'frontend/dist'；越界直接拒绝。 */
  frontendDir?: string;
  /** 可观测性：注入时钟便于测试 uptime；不传用 Date.now。 */
  observability?: ObservabilityOptions;
  /**
   * 结构化指标：注入时钟 / service.name / 序列基数上限。
   * 不传也能用：默认一份进程内注册表，GET /api/metrics 直接可读。
   */
  metrics?: MetricsRegistryOptions;
  /**
   * 单步人审闸门：传了就启用 /api/approvals，并让 /api/host/sessions 新建的会话经过审批；
   * 不传时这些端点返回 404 APPROVAL_DISABLED，行为与改造前一致。
   */
  approval?: ApprovalGate;
  /**
   * Provider 运行时切换器：传了就启用 /api/provider，并用它作为每次运行的 Provider 来源；
   * 不传时端点返回 404 PROVIDER_SWITCH_DISABLED，运行仍用 options.createProvider。
   */
  providerSwitcher?: ProviderSwitcher;
  /**
   * MCP 服务管理器的**初始**状态：传了表示启动时就已启用。
   * 之后用户可以经 POST /api/mcp/enable 动态开关，所以这里只决定启动初值。
   * GET /api/mcp 无论是否启用都返回 { enabled, servers, tools }——
   * 界面要靠它区分「没开」和「开了但连不上」。
   */
  mcp?: McpManager;
  /**
   * 事件日志：传了就启用 GET /api/events、GET /api/events/sessions、POST /api/events/fork，
   * 并让每次运行的每个事件「先 await append 落库、再推送前端」。
   * 不传时三个端点返回 404 EVENT_LOG_DISABLED，运行路径与改造前逐字一致。
   */
  eventLog?: EventStore;
  /** 事件日志的会话 ID；默认 'web'（每个 Web 服务实例一条时间线）。 */
  eventSessionId?: string;
  /**
   * 会话定时编排：给出配置文件（工作区相对路径）即启用 /api/routines 五个端点，
   * 并用 Node 定时器在进程内调度（不引入 OS 级 cron、不进任务队列）。
   * 不传时五个端点返回 404 ROUTINES_DISABLED，其余路径行为逐字不变。
   */
  routines?: RoutineServerOptions;
  /**
   * 文件快照（撤销回滚）：传了就启用 GET /api/checkpoints 与 POST /api/checkpoints/undo，
   * 并让每次运行的 edit / write 在落盘前先存一份改动前原文。
   * 不传时两个端点返回 404 CHECKPOINT_DISABLED，工具行为与改造前逐字一致。
   */
  checkpoints?: CheckpointStore;
  /**
   * 交互式终端（PTY）：传了就启用 WebSocket /api/pty，提供真 PowerShell 会话。
   *
   * 与 /api/terminal 的分工：那个是一次性命令执行器（给 Agent 的 bash 验证语义用，
   * 有超时与结构化 exit_code），这个是给人用的真终端（提示符、cd 保持、Ctrl+C）。
   * 不传时不挂 WebSocket，升级请求直接 404，其余路径行为逐字不变。
   */
  pty?: PtyManager;
}

/** 定时编排的服务端选项：配置文件是唯一持久化，路径越界直接拒绝。 */
export interface RoutineServerOptions {
  /** 配置文件（工作区相对路径），默认 '.routines.json'。 */
  file?: string;
  /** 到期检查间隔毫秒，默认 30_000。 */
  tickMs?: number;
  /** 注入时钟（测试用）。 */
  now?: () => Date;
  /** 是否在服务启动时开始调度，默认 true；测试可传 false 只调 tick()。 */
  autoStart?: boolean;
}

/** 前端的验证结果视图：从最后一个 bash 步提取，便于高亮 exit code。 */
export interface WebVerification {
  command: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
}

export interface WebRunPayload {
  status: AgentRun['status'];
  finalMessage?: string;
  trace: AgentTrace;
  verification?: WebVerification;
}

/** SSE 事件名：与前端 sse 切帧后的 switch 分支一一对应。 */
export const SSE_EVENTS = ['start', 'text', 'tool_call', 'step', 'done', 'error'] as const;
export type SseEventName = (typeof SSE_EVENTS)[number];

/** 流式载荷：start/text/tool_call 与内核 StreamEvent 字段对齐；step 复用 TraceStep；done 复用 WebRunPayload。 */
export type SsePayload =
  | { type: 'start'; task: string; maxSteps: number; tools: string[] }
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: { id: string; name: string; arguments: Record<string, unknown> } }
  | { type: 'step'; step: TraceStep }
  | { type: 'done'; run: WebRunPayload }
  | { type: 'error'; message: string };

/** 单帧编码：`event: <name>\ndata: <json>\n\n`；data 单行（JSON 不含裸换行），前端按空行切帧。 */
export function sseFrame(event: SseEventName, payload: SsePayload): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * 把内核 StreamEvent 映射为 SSE 载荷：
 * - text / tool_call 原样转发；
 * - error 转成 error 帧文案；
 * - done 的 response 不下发（收工载荷由整轮 WebRunPayload 取代，避免前端拿到两套结果）。
 */
export function toSsePayload(event: StreamEvent): SsePayload | undefined {
  switch (event.type) {
    case 'text':
      return event.delta ? { type: 'text', delta: event.delta } : undefined;
    case 'tool_call':
      return {
        type: 'tool_call',
        call: { id: event.call.id, name: event.call.name, arguments: event.call.arguments },
      };
    case 'error':
      return { type: 'error', message: event.message };
    case 'done':
      return undefined;
  }
}

export interface WebServer {
  /** 实际监听的地址与端口（port=0 时由系统分配，测试据此发请求）。 */
  readonly address: { host: string; port: number };
  readonly url: string;
  /** 底层 http.Server，便于测试直接断言或注入。 */
  readonly server: http.Server;
  /** 只读计数：/api/health 的 runs / uptime_ms 与它同源。 */
  readonly observability: Observability;
  /** 结构化指标注册表：GET /api/metrics 返回它的快照。 */
  readonly metrics: MetricsRegistry;
  /** 定时编排（未启用时为 undefined）：/api/routines 五个端点与它同源。 */
  readonly routines: { store: RoutineStore; scheduler: RoutineScheduler } | undefined;
  close(): Promise<void>;
}

interface JsonError {
  ok: false;
  error: { code: string; message: string };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  // 错误信封统一带 code：缺 code 或空 code 由 normalizeErrorPayload 兜底成 INTERNAL_ERROR。
  const body = JSON.stringify(normalizeErrorPayload(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * 静态资源响应：只由 createStaticServer 产出，统一带 no-store。
 * 未命中走 404 JSON，与 /api/* 的错误形状一致，不回显绝对路径。
 */
function sendStatic(res: http.ServerResponse, result: Awaited<ReturnType<ReturnType<typeof createStaticServer>['serveStatic']>>): void {
  if (result.status === 200) {
    res.writeHead(200, {
      'content-type': result.contentType,
      'content-length': result.body.length,
      'cache-control': 'no-store',
    });
    res.end(result.body);
    return;
  }
  sendJson(res, 404, {
    ok: false,
    error: { code: result.code, message: result.message },
  } satisfies JsonError);
}

/** 读取请求体；超过上限或连接异常时抛出带 code 的错误。 */
async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error(`请求体超过 ${MAX_BODY_BYTES} 字节上限`) as Error & { code: string };
      error.code = 'BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 请求体校验失败：携带 HTTP 状态与稳定错误码，供两个端点复用同一套错误文案。 */
export class RunRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RunRequestError';
  }
}

/** 解析并校验 POST /api/run 与 /api/run/stream 共用的请求体。 */
export async function parseRunRequest(
  req: http.IncomingMessage,
): Promise<{ task: string; maxSteps?: number; sessionId?: string; root?: string; history?: LLMMessage[] }> {
  let raw: string;
  try {
    raw = await readBody(req);
  } catch (error) {
    const typed = error as Error & { code?: string };
    const tooLarge = typed.code === 'BODY_TOO_LARGE';
    throw new RunRequestError(tooLarge ? 413 : 400, tooLarge ? 'BODY_TOO_LARGE' : 'INVALID_BODY', typed.message);
  }

  let parsed: {
    task?: unknown;
    maxSteps?: unknown;
    sessionId?: unknown;
    root?: unknown;
    history?: unknown;
  };
  try {
    parsed = JSON.parse(raw || '{}') as typeof parsed;
  } catch {
    throw new RunRequestError(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }

  const task = typeof parsed.task === 'string' ? parsed.task.trim() : '';
  if (!task) {
    throw new RunRequestError(400, 'MISSING_TASK', 'task 必须是非空字符串');
  }

  /*
   * maxSteps 非法时必须明确拒绝，而不是静默退回默认值。
   *
   * 真实缺陷（实测）：传 maxSteps=-1 返回 200 并按默认 20 步执行——
   * 用户以为自己设了 1 步上限，实际跑了很多步；这与 sessionId 的校验口径也不一致。
   * 用户输入应当被尊重或明确驳回，不该被悄悄改写。
   */
  if (parsed.maxSteps !== undefined) {
    if (
      typeof parsed.maxSteps !== 'number' ||
      !Number.isInteger(parsed.maxSteps) ||
      parsed.maxSteps <= 0
    ) {
      throw new RunRequestError(
        400,
        'INVALID_MAX_STEPS',
        'maxSteps 必须是正整数（收到 ' + String(parsed.maxSteps) + '）',
      );
    }
  }
  const override = typeof parsed.maxSteps === 'number' ? parsed.maxSteps : undefined;
  /*
   * sessionId：既用于成本按会话分解，也用于拼会话文件路径（<sessionsDir>/host/<sessionId>.json）。
   *
   * 既然要拼路径，就必须当作用户输入来校验。此前只截断长度，于是
   * sessionId "../etc/passwd" 会写出 .sessions/etc/passwd.json——路径被 .. 穿透一层，
   * 会话文件跑到预期目录之外（实测可复现）。这里改用宿主既有的会话 ID 规则做白名单：
   * 只允许字母数字开头、后续字母数字与 . _ -，从根上排除分隔符与 ..。
   * 非法值直接 400 而不是「忽略后用别的值」——调用方应当知道自己的 id 没被接受。
   */
  const rawSessionId =
    typeof parsed.sessionId === 'string' && parsed.sessionId.trim() ? parsed.sessionId.trim().slice(0, 64) : undefined;
  if (rawSessionId !== undefined && !HOST_SESSION_ID_PATTERN.test(rawSessionId)) {
    throw new RunRequestError(400, 'INVALID_SESSION_ID', 'sessionId 只能包含字母、数字、点、下划线与连字符，且必须以字母或数字开头');
  }
  const sessionId = rawSessionId;
  /*
   * root 与文件/终端端点同义：相对工作区的目录，'.' 表示工作区根。
   * 之前运行端点不接收 root，用户把侧栏 root 切到 src 后，Agent 仍以工作区根为
   * ctx.root 执行，模型按「src 下的 hello.txt」去找却得到 src/src/hello.txt，
   * 表现为「文件明明在树里可见，agent 却说找不到」。这里补齐，由调用方再做
   * resolveWorkspaceRoot 校验，越界仍是 400，不会放开沙箱边界。
   */
  const rawRoot = typeof parsed.root === 'string' && parsed.root.trim() ? parsed.root.trim() : undefined;
  /*
   * history：本轮之前的对话消息（多轮上下文）。
   *
   * 之前运行端点完全没有这个字段，每轮都是「从零开始」——模型不知道上一句说了什么，
   * 用户改口、补充、追问全都接不上，这就是「对话」功能没真正实现的原因。
   * 内核对 history 早已支持（AgentOptions.history 拼在 messages 最前），这里只是把
   * 通道打开。为守住边界：
   *   - 只接受 user / assistant 两种角色（工具消息由内核自己维护，外部注入会破坏配对）；
   *   - 单条与总长都截断，避免把整段会话无限制灌进来撑爆窗口（真正的压缩交给内核
   *     的 contextBudget，这里只做入口防呆）；
   *   - 非法形态整条丢弃而不是报错，旧客户端不带该字段时行为完全不变。
   */
  const rawHistory = Array.isArray(parsed.history) ? parsed.history : [];
  const history = rawHistory
    .filter(
      (item): item is { role: 'user' | 'assistant'; content: string } =>
        typeof item === 'object' &&
        item !== null &&
        ((item as { role?: unknown }).role === 'user' || (item as { role?: unknown }).role === 'assistant') &&
        typeof (item as { content?: unknown }).content === 'string' &&
        (item as { content: string }).content.trim() !== '',
    )
    .slice(-MAX_HISTORY_MESSAGES)
    .map((item) => ({
      role: item.role,
      content: item.content.slice(0, MAX_HISTORY_MESSAGE_CHARS),
    }));
  return {
    task,
    ...(override === undefined ? {} : { maxSteps: override }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(rawRoot === undefined ? {} : { root: rawRoot }),
    ...(history.length === 0 ? {} : { history }),
  };
}

/** 从运行结果中挑出最后一个 bash 的验证数据（不存在则 undefined）。 */
export function extractVerification(run: AgentRun): WebVerification | undefined {
  for (let i = run.steps.length - 1; i >= 0; i -= 1) {
    const step = run.steps[i];
    if (step.tool !== 'bash') continue;
    if (!step.result.ok) {
      return {
        command: typeof step.args.command === 'string' ? step.args.command : '',
        exit_code: -1,
        stdout: '',
        stderr: step.result.error.message,
        timed_out: false,
      };
    }
    const data = step.result.data as {
      command?: string;
      exit_code?: number;
      stdout?: string;
      stderr?: string;
      timed_out?: boolean;
    };
    return {
      command: data.command ?? (typeof step.args.command === 'string' ? step.args.command : ''),
      exit_code: typeof data.exit_code === 'number' ? data.exit_code : -1,
      stdout: data.stdout ?? '',
      stderr: data.stderr ?? '',
      timed_out: data.timed_out === true,
    };
  }
  return undefined;
}

/** 运行入口的额外依赖：直接调用 runWebTask / runWebTaskStream 时可不传，不传就不计数。 */
export interface WebRunDeps {
  /** 计数实例由 createWebServer 注入；字段名与 WebServerOptions.observability（时钟注入）区分开。 */
  counters?: Observability;
  /** 结构化指标注册表；不传时运行照常，只是不上报指标。 */
  metrics?: MetricsRegistry;
  /** 本轮归属的会话标识（成本按会话分解）；缺省时指标里记为 'unknown'。 */
  sessionId?: string;
}

/** 运行一次任务并组装前端载荷：trace 复用 buildTrace，不含 messages 历史。 */
export async function runWebTask(
  task: string,
  options: WebServerOptions & { maxStepsOverride?: number } & WebRunDeps,
): Promise<WebRunPayload> {
  return countRun(
    options.counters,
    async () => {
      const binding = options.eventLog
        ? bindRunEvents({
            store: options.eventLog,
            ...(options.eventSessionId === undefined ? {} : { sessionId: options.eventSessionId }),
          })
        : undefined;
      const run = await runAgent({
        provider: options.createProvider(),
        tools: options.tools ?? defaultTools,
        root: options.root,
        task,
        maxSteps: options.maxStepsOverride ?? options.maxSteps ?? 20,
        trace: {},
        ...(options.systemPromptSuffix ? { systemPrompt: SYSTEM_PROMPT + options.systemPromptSuffix } : {}),
        ...(options.history === undefined ? {} : { history: options.history }),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        ...(binding === undefined ? {} : { events: binding.recorder }),
        ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        ...checkpointContextOf(options, binding),
      });
      return toPayload(run, task);
    },
    options.metrics,
  );
}

/** 收工载荷的唯一组装点：一次性端点与流式端点共用，保证两条路径的 run 完全一致。 */
function toPayload(run: AgentRun, task: string): WebRunPayload {
  const trace = run.trace ?? buildTrace(run, { task });
  const verification = extractVerification(run);
  return {
    status: run.status,
    ...(run.finalMessage === undefined ? {} : { finalMessage: run.finalMessage }),
    trace,
    ...(verification ? { verification } : {}),
  };
}

/**
 * 把一次运行包进计数：进入即 total +1，正常返回按 status 记结局，抛错记 failed。
 * 计数失败与否都不影响运行结果：这里不 try/catch 吞错，只是先记后抛。
 */
async function countRun(
  observability: Observability | undefined,
  work: () => Promise<WebRunPayload>,
  metrics?: MetricsRegistry,
): Promise<WebRunPayload> {
  observability?.beginRun();
  try {
    const payload = await work();
    observability?.endRun(payload.status as RunOutcome);
    // 指标与计数同源：结局只在这里记一次，避免两条口径对不上。
    metrics?.recordRun(payload.status as RunOutcome);
    return payload;
  } catch (error) {
    observability?.failRun();
    metrics?.recordRun('failed');
    throw error;
  }
}

/**
 * 快照归属：优先用本轮 eventLog 生成的 runId（同一批改动按它回滚），
 * 其次退回指标用的 sessionId；都没有时交给工具侧兜底 'default'。
 * 一次性端点与流式端点共用这一处，保证「撤销本次改动」对两条路径都成立。
 */
function checkpointContextOf(
  options: WebServerOptions & WebRunDeps,
  binding: ReturnType<typeof bindRunEvents> | undefined,
): { checkpoints?: CheckpointStore; runId?: string; sessionId?: string } {
  return {
    ...(options.checkpoints === undefined ? {} : { checkpoints: options.checkpoints }),
    ...(binding === undefined ? {} : { runId: binding.recorder.runId }),
    ...(binding !== undefined
      ? { sessionId: binding.recorder.sessionId }
      : options.sessionId === undefined
        ? {}
        : { sessionId: options.sessionId }),
  };
}

/** 流式运行回调：由 SSE 端点注入，逐条把载荷写给浏览器。 */
export interface WebStreamSink {
  /** 传给 runAgent 的流式观察者：捕获文本增量与工具调用决策。 */
  onEvent: (event: StreamEvent) => void;
  /** 传给 runAgent 的步观察者：每完成一步工具就推送（含失败步）。 */
  onStep: (step: AgentStep) => void;
}

/**
 * 运行一次任务并把过程实时推给 sink，返回与 runWebTask 等价的载荷。
 * 复用同一个 runAgent 与 defaultTools：一次性端点与流式端点的最终结果同源。
 */
export async function runWebTaskStream(
  task: string,
  options: WebServerOptions & { maxStepsOverride?: number } & WebRunDeps,
  sink: WebStreamSink,
): Promise<WebRunPayload> {
  return countRun(
    options.counters,
    async () => {
      // 传了事件日志时把记录器交给内核：内核保证先 await 落库再调用 onEvent / onStep。
      const binding = options.eventLog
        ? bindRunEvents({
            store: options.eventLog,
            ...(options.eventSessionId === undefined ? {} : { sessionId: options.eventSessionId }),
          })
        : undefined;
      const run = await runAgent({
        provider: options.createProvider(),
        tools: options.tools ?? defaultTools,
        root: options.root,
        task,
        maxSteps: options.maxStepsOverride ?? options.maxSteps ?? 20,
        trace: {},
        ...(options.systemPromptSuffix ? { systemPrompt: SYSTEM_PROMPT + options.systemPromptSuffix } : {}),
        ...(options.history === undefined ? {} : { history: options.history }),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        onEvent: sink.onEvent,
        onStep: sink.onStep,
        ...(binding === undefined ? {} : { events: binding.recorder }),
        ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        ...checkpointContextOf(options, binding),
      });
      return toPayload(run, task);
    },
    options.metrics,
  );
}

/**
 * 以 SSE 方式运行任务：先写流式响应头，再逐帧推送 start → text/tool_call/step → done（或 error）。
 * 请求体校验失败必须在调用本函数之前以 JSON 返回，否则浏览器拿不到可读错误码。
 */
export async function streamRun(
  res: http.ServerResponse,
  task: string,
  options: WebServerOptions & {
    maxStepsOverride?: number;
    /** 完成后回调终态载荷（纯观察者）：用于把这一轮落盘，不改变推送内容。 */
    onDoneForPersist?: (run: WebRunPayload) => Promise<void> | void;
  } & WebRunDeps,
): Promise<void> {
  const tools = options.tools ?? defaultTools;
  const maxSteps = options.maxStepsOverride ?? options.maxSteps ?? 20;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    // 关闭中间层缓冲，保证每个事件尽快到达浏览器（本机直连时无实际影响）。
    'x-accel-buffering': 'no',
  });

  let closed = false;
  const write = (payload: SsePayload): void => {
    if (closed || res.writableEnded) return;
    res.write(sseFrame(payload.type, payload));
  };
  // 浏览器关闭标签页 / 断开连接后停止推送，避免继续往已销毁的响应写数据。
  res.on('close', () => {
    closed = true;
  });

  /** 本次是否已经推过正文文本：用于在收工时补齐结论，避免气泡空白。 */
  let sawText = false;
  const sink: WebStreamSink = {
    onEvent: (event) => {
      const payload = toSsePayload(event);
      if (payload) {
        if (payload.type === 'text') sawText = true;
        write(payload);
      }
    },
    onStep: (step) => write({ type: 'step', step: toTraceStep(step) }),
  };

  write({ type: 'start', task, maxSteps, tools: tools.map((tool) => tool.name) });
  try {
    const payload = await runWebTaskStream(task, { ...options, tools }, sink);
    /*
     * 内核自行收工时（收敛/超步数），模型可能没有流式输出过正文，
     * 但 finalMessage 里是有结论的。此时前端拼出来的气泡是空的——
     * 用户看到「已完成」却一个字都没有，会以为功能坏了。
     * 这里在 done 之前补一条 text 帧，保证「气泡里的文字」与 finalMessage 一致。
     */
    if (!sawText && payload.finalMessage && payload.finalMessage.trim()) {
      write({ type: 'text', delta: payload.finalMessage });
    }
    write({ type: 'done', run: payload });
    // done 帧已经推给前端，这里再落盘：顺序保证用户看到的内容不受磁盘影响。
    if (options.onDoneForPersist) {
      try {
        await options.onDoneForPersist(payload);
      } catch {
        // 落盘失败只吞掉：这一轮对用户已经完成。
      }
    }
  } catch (error) {
    write({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  } finally {
    closed = true;
    if (!res.writableEnded) res.end();
  }
}

/** 会话端点的统一错误出口：只回状态码与稳定错误码，不回显真实路径。 */
function sendSessionError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof SessionRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } } satisfies JsonError);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { ok: false, error: { code: 'SESSION_ERROR', message } } satisfies JsonError);
}

/**
 * 把 readBody 抛出的错误映射成 FileRequestError：
 * 请求体超限 413 BODY_TOO_LARGE（与 /api/run 同一上限），其余读取失败 400 INVALID_BODY。
 */
function mapBodyError(error: unknown): unknown {
  if (error instanceof FileRequestError) return error;
  const typed = error as Error & { code?: string };
  if (typed && typed.code === 'BODY_TOO_LARGE') {
    return new FileRequestError(413, 'BODY_TOO_LARGE', typed.message);
  }
  if (typed instanceof Error && typed.message) {
    return new FileRequestError(400, 'INVALID_BODY', typed.message);
  }
  return error;
}

/** 终端请求体错误映射：复用 MAX_BODY_BYTES 的 413 与读取失败的 400。 */
function mapTerminalBodyError(error: unknown): unknown {
  if (error instanceof TerminalRequestError) return error;
  const typed = error as Error & { code?: string };
  if (typed && typed.code === 'BODY_TOO_LARGE') {
    return new TerminalRequestError(413, 'BODY_TOO_LARGE', typed.message);
  }
  if (typed instanceof Error && typed.message) {
    return new TerminalRequestError(400, 'INVALID_BODY', typed.message);
  }
  return error;
}

/** 终端端点的统一错误出口：稳定错误码，不回显绝对路径。 */
function sendTerminalError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof TerminalRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } } satisfies JsonError);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { ok: false, error: { code: 'TERMINAL_ERROR', message } } satisfies JsonError);
}

/**
 * 多会话端点错误出口：工作台错误原样透出状态码；
 * 请求体超限按 413 BODY_TOO_LARGE 返回（与 /api/run 同一上限），其余读取失败 400。
 */
function sendWorkbenchError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof WorkbenchRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } } satisfies JsonError);
    return;
  }
  const typed = error as Error & { code?: string };
  if (typed && typed.code === 'BODY_TOO_LARGE') {
    sendJson(res, 413, {
      ok: false,
      error: { code: 'BODY_TOO_LARGE', message: typed.message },
    } satisfies JsonError);
    return;
  }
  const mapped = toWorkbenchError(error);
  sendJson(res, mapped.status, { ok: false, error: { code: mapped.code, message: mapped.message } } satisfies JsonError);
}

/**
 * 多工作区：把端点上的 root 参数解析成有效工作区根（已过 resolveInside 校验）。
 * 终端端点复用同一套解析，只是把文件错误码换成终端错误码，保证两端的错误形状一致。
 */
function resolveTerminalRoot(workspaceRoot: string, requested: string | null | undefined): string {
  try {
    return resolveWorkspaceRoot(workspaceRoot, requested);
  } catch (error) {
    if (error instanceof FileRequestError) {
      throw new TerminalRequestError(error.status, error.code, error.message);
    }
    throw error;
  }
}

/**
 * 运行端点（/api/run、/api/run/stream）的 root 解析：与文件/终端端点共用 resolveWorkspaceRoot，
 * 越界统一转成 400 的 RunRequestError，避免把内部路径泄露到 Agent 的错误信息里。
 */
function resolveAgentRoot(workspaceRoot: string, requested: string | null | undefined): string {
  if (requested === undefined || requested === null || requested === '') return workspaceRoot;
  try {
    return resolveWorkspaceRoot(workspaceRoot, requested);
  } catch (error) {
    if (error instanceof FileRequestError) {
      throw new RunRequestError(error.status, error.code, error.message);
    }
    throw error;
  }
}

/**
 * 请求把 root 定在子目录时，追加一段「工具路径以哪为基准」的说明。
 *
 * 为什么不放在内核 loop 里：loop 只拿到绝对路径的 root，判断不出「用户是不是特意
 * 把侧栏切到了子目录」，无条件追加会改坏默认路径下的 systemPrompt 契约。
 * 这里由运行端点决定，只在请求确实带了非 '.' 的 root 时才加，默认行为完全不变。
 *
 * 不加这段说明的真实后果 ：文件树里显示 "src/hello.txt"，模型照抄该
 * 路径，而工具基准已经是 src，于是变成 src/src/hello.txt，报「没有找到这个文件」。
 */
export function workdirSystemSuffix(requestedRoot: string | undefined): string {
  if (requestedRoot === undefined) return '';
  const label = requestedRoot.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (label === '' || label === '.') return '';
  return (
    '\n\n[当前工作目录]\n' +
    '本会话的工具（list_dir/glob/grep/read/write/edit/bash）都以工作区里的「' +
    label +
    '」目录为基准。\n' +
    '- 该目录里的文件直接写相对路径：hello.txt 就写 "hello.txt"，不要再写成 "' +
    label +
    '/hello.txt"（那会变成 ' +
    label +
    '/' +
    label +
    '/hello.txt 而找不到）。\n' +
    '- 该目录之外的兄弟目录仍按相对工作区根书写，例如 "../docs/a.md"。\n' +
    '- 工具结果里的路径同样已相对该目录。'
  );
}

/** 工作流端点（Plan / 人审 / Provider 切换）的统一错误出口：稳定错误码，不回显内部路径。 */
function sendWorkflowError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof WorkflowRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } } satisfies JsonError);
    return;
  }
  if (error instanceof ApprovalRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } } satisfies JsonError);
    return;
  }
  const typed = error as Error & { code?: string };
  if (typed && typed.code === 'BODY_TOO_LARGE') {
    sendJson(res, 413, {
      ok: false,
      error: { code: 'BODY_TOO_LARGE', message: typed.message },
    } satisfies JsonError);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { ok: false, error: { code: 'WORKFLOW_ERROR', message } } satisfies JsonError);
}

/** 事件端点的统一错误出口：只回状态码与稳定错误码，不回显路径与载荷。 */
function sendEventError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof EventRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } } satisfies JsonError);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { ok: false, error: { code: 'EVENT_LOG_ERROR', message } } satisfies JsonError);
}

/** 撤销端点的统一错误出口：只回状态码与稳定错误码，不回显绝对路径。 */
function sendCheckpointError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof CheckpointRequestError) {
    sendJson(res, error.status, {
      ok: false,
      error: { code: error.code, message: error.message },
    } satisfies JsonError);
    return;
  }
  if (error instanceof FileRequestError) {
    sendJson(res, error.status, {
      ok: false,
      error: { code: error.code, message: error.message },
    } satisfies JsonError);
    return;
  }
  const typed =
    error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? toCheckpointError((error as { code: string }).code, error.message)
      : null;
  if (typed) {
    sendJson(res, typed.status, {
      ok: false,
      error: { code: typed.code, message: typed.message },
    } satisfies JsonError);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { ok: false, error: { code: 'CHECKPOINT_ERROR', message } } satisfies JsonError);
}

/** 文件树端点的统一错误出口：只回状态码与稳定错误码，不回显绝对路径。 */
function sendFileError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof FileRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } } satisfies JsonError);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { ok: false, error: { code: 'FILE_ERROR', message } } satisfies JsonError);
}

/**
 * 创建 Web UI 服务：GET / 静态托管 frontend/dist（不再返回内联 HTML）、GET /api/health、POST /api/run、POST /api/run/stream、
 * GET /api/sessions、GET|DELETE /api/sessions/:name、
 * GET /api/files、GET /api/files/read（工作区文件树，只读）、POST /api/files/edit、POST /api/files/write、
 * POST /api/terminal（复用 bash）；文件与终端端点都接受 root 参数（相对工作区的目录，缺省即工作区根，
 * 越界由 resolveInside 拦成 400 PATH_OUTSIDE_WORKSPACE，工具内再做 realpath 复核）、
 * GET|POST /api/host/sessions 与 DELETE /api/host/sessions/:id（多会话工作台，复用宿主 API）。
 * 无鉴权、只监听本机、零运行时依赖；不注册任何新工具。
 */
/**
 * 每次运行新建 Provider 的工厂：优先用运行时切换器（/api/provider 能改它），
 * 没配切换器时退回 options.createProvider，行为与改造前一致。
 */
function effectiveProviderFactory(options: WebServerOptions): () => LLMProvider {
  if (options.providerSwitcher) return () => options.providerSwitcher!.create();
  return options.createProvider;
}

export async function createWebServer(options: WebServerOptions): Promise<WebServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const tools = options.tools ?? defaultTools;
  /*
   * 运行时工具集 = 本地七工具 + 已连接的 MCP 外部工具。
   *
   * 每次运行现取（而不是启动时快照一次）：MCP 服务可能在中途重连，
   * 用户点「重新连接」后下一轮就应当用上新工具，不需要重启整个服务。
   * MCP 未配置时 mcpTools() 恒为空数组，行为与改造前逐字一致。
   */
  /*
   * MCP 管理器可动态启停（界面上有开关，见 POST /api/mcp/enable）。
   * options.mcp 只是启动时的初始状态；用户开关后由这个变量承接。
   * 每次现取而不是快照：开关之后下一轮运行就该用上新工具集。
   */
  let mcpManager: McpManager | undefined = options.mcp;
  const mcpTools = (): ToolDefinition<any>[] => (mcpManager ? mcpManager.tools() : []);
  const runtimeTools = (): ToolDefinition<any>[] => [...tools, ...mcpTools()];
  // 每个服务实例一套只读计数：进程重启清零，测试之间互不串味。
  const counters = createObservability(options.observability);
  // 每个服务实例一套指标：与计数同源，重启清零；形状对齐 OTLP 的 counter / histogram / gauge。
  const metrics = createMetricsRegistry(options.metrics);

  // 会话定时编排：只做进程内 Node 定时器 + 一份 JSON 配置；不注入时端点统一 404。
  const routineDeps =
    options.routines === undefined
      ? undefined
      : await createRoutineRuntime({
          root: options.root,
          ...(options.routines.file === undefined ? {} : { file: options.routines.file }),
          ...(options.routines.tickMs === undefined ? {} : { tickMs: options.routines.tickMs }),
          ...(options.routines.now === undefined ? {} : { now: options.routines.now }),
          autoStart: options.routines.autoStart !== false,
          // 每条 routine 走同一个 runWebTask：与手工运行同一条路径、同一套七工具与计数。
          run: (task) => runWebTask(task, { ...options, tools: runtimeTools(), counters, metrics }),
        });
  // 事件端点依赖：store 缺省时三个端点统一 404，其余路径不受影响。
  const eventDeps = {
    ...(options.eventLog === undefined ? {} : { store: options.eventLog }),
    sendJson,
    readBody,
  };

  // 静态托管：GET / 与 /assets/* 直接读 frontend/dist；产物缺失时 404 FRONTEND_NOT_BUILT。
  const staticServer = createStaticServer({
    root: options.root,
    ...(options.frontendDir === undefined ? {} : { distDir: options.frontendDir }),
  });

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', `http://${host}`);

        // 非 /api 路径一律交给静态托管：后端不再返回任何内联 HTML。
        if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
          sendStatic(res, await staticServer.serveStatic(url.pathname));
          return;
        }

        /*
         * MCP 状态与重连。
         *
         * 为什么值得单独两个端点：MCP 服务端是外部进程，最常见的故障是
         * 「代码更新了但进程还是旧的」「崩了没人知道」。状态端点让界面能显示
         * 每个服务的连接情况与失败原因；重连端点让用户不必重启整个应用。
         * 未注入 mcp 时统一 404，与该文件其它可选能力同一口径。
         */
        /*
         * MCP 状态 / 重连 / 开关。
         *
         * 为什么状态端点不再在「未启用」时返回 404：
         * 界面上要给出「MCP 未启用，怎么开」的引导，就必须先能问出状态。
         * 404 对前端只是一个错误，没法区分「没开」和「开坏了」。
         * 现在统一返回 { enabled, servers, tools }，未启用时 enabled=false、servers=[]。
         */
        if (
          url.pathname === '/api/mcp'
          || url.pathname === '/api/mcp/reload'
          || url.pathname === '/api/mcp/enable'
        ) {
          if (url.pathname === '/api/mcp' && req.method === 'GET') {
            sendJson(res, 200, {
              ok: true,
              enabled: mcpManager !== undefined,
              servers: mcpManager ? mcpManager.statuses() : [],
              tools: mcpTools().map((t) => t.name),
            });
            return;
          }
          if (url.pathname === '/api/mcp/enable' && req.method === 'POST') {
            // readBody 返回的是**原始 JSON 文本**，不是对象，必须自己解析。
            const rawBody = await readBody(req);
            let enabled = false;
            try {
              const parsed = JSON.parse(rawBody) as { enabled?: unknown } | null;
              enabled = parsed?.enabled === true;
            } catch {
              // 非法 JSON 如实报 400，不能静默当成 false —— 那会让人以为「关掉了」。
              sendJson(res, 400, {
                ok: false,
                error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON，期望 {"enabled": true|false}' },
              } satisfies JsonError);
              return;
            }
            // 先落盘再改运行状态：写不进去就别假装开关生效了。
            await writeMcpEnabled(options.root, enabled);
            if (enabled) {
              if (!mcpManager) mcpManager = new McpManager(options.root);
              const config = await readConfigFile(options.root);
              const statuses = await mcpManager.reload(config.servers);
              sendJson(res, 200, {
                ok: true,
                enabled: true,
                servers: statuses,
                tools: mcpTools().map((t) => t.name),
                configFound: config.found,
                configErrors: config.errors,
              });
              return;
            }
            if (mcpManager) {
              await mcpManager.stopAll();
              mcpManager = undefined;
            }
            sendJson(res, 200, { ok: true, enabled: false, servers: [], tools: [] });
            return;
          }
          if (url.pathname === '/api/mcp/reload' && req.method === 'POST') {
            if (!mcpManager) {
              sendJson(res, 409, {
                ok: false,
                error: { code: 'MCP_DISABLED', message: 'MCP 当前未启用，请先在设置里打开开关' },
              } satisfies JsonError);
              return;
            }
            // 重新读配置文件并重启全部连接；配置解析失败也要如实回报，不能假装成功。
            const config = await readConfigFile(options.root);
            const statuses = await mcpManager.reload(config.servers);
            sendJson(res, 200, {
              ok: true,
              servers: statuses,
              tools: mcpTools().map((t) => t.name),
              configFound: config.found,
              configErrors: config.errors,
            });
            return;
          }
          sendJson(res, 405, {
            ok: false,
            error: {
              code: 'METHOD_NOT_ALLOWED',
              message: 'GET /api/mcp、POST /api/mcp/reload 或 POST /api/mcp/enable',
            },
          } satisfies JsonError);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/health') {
          /*
           * workspaceRoot 是本次新增的只读字段：用户在界面上必须能看到「工作区在电脑哪个文件夹」。
           * 之前界面只显示 "工作区根" 这四个字，等于不告诉用户任何信息——他无法判断
           * agent 到底在哪个目录里干活，也不知道该去哪找产物。
           * 只回绝对路径本身，不回环境变量、密钥或会话内容（其余字段口径不变）。
           */
          sendJson(res, 200, {
            ok: true,
            version: 1,
            workspaceRoot: options.root,
            // 工具清单如实包含已接入的 MCP 外部工具，界面据此显示「用了哪些工具」。
            tools: runtimeTools().map((tool) => tool.name),
            ...counters.snapshot(),
          });
          return;
        }

        /*
         * GET /api/workspace：工作区只读信息（绝对路径 + 是否存在）。
         * 单独开端点而不是塞进 health，是因为 health 被桌面壳用来做就绪探活，
         * 每 250ms 轮询一次；把路径放在那里会让探活承担不相干的职责。
         */
        if (req.method === 'GET' && url.pathname === '/api/workspace') {
          const exists = await fs
            .stat(options.root)
            .then((s: import('node:fs').Stats) => s.isDirectory())
            .catch(() => false);
          sendJson(res, 200, { ok: true, root: options.root, exists });
          return;
        }

        // 结构化指标（OTel 数据模型兼容）：只读快照，不返回路径、密钥或会话内容。
        if (req.method === 'GET' && url.pathname === '/api/metrics') {
          sendJson(res, 200, { ok: true, metrics: metrics.snapshot() });
          return;
        }

        // 成本与用量：只读，按模型 / 按会话分解；未配置单价的模型如实标 unknown。
        if (req.method === 'GET' && url.pathname === '/api/metrics/cost') {
          sendJson(res, 200, { ok: true, cost: metrics.costSnapshot(), pricing: metrics.pricing.entries() });
          return;
        }

        // 工作流端点：Plan 确认后执行、单步人审、Provider 运行时切换。
        if (url.pathname === '/api/plan') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/plan' },
            } satisfies JsonError);
            return;
          }
          try {
            const input = parsePlanBody(await readBody(req));
            const payload = buildPlanPayload(input);
            sendJson(res, 200, { ok: true, plan: payload.plan, executable: payload.executable });
          } catch (error) {
            sendWorkflowError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/plan/run') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/plan/run' },
            } satisfies JsonError);
            return;
          }
          let task: string;
          try {
            task = planToRunTask(parsePlanRunBody(await readBody(req)));
          } catch (error) {
            sendWorkflowError(res, error);
            return;
          }
          try {
            const payload = await runWebTask(task, {
              ...options,
              createProvider: effectiveProviderFactory(options),
              tools: runtimeTools(),
              counters,
              metrics,
            });
            sendJson(res, 200, { ok: true, run: payload });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            sendJson(res, 500, { ok: false, error: { code: 'RUN_FAILED', message } } satisfies JsonError);
          }
          return;
        }

        if (url.pathname === '/api/approvals') {
          if (req.method !== 'GET') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET /api/approvals' },
            } satisfies JsonError);
            return;
          }
          sendJson(res, 200, { ok: true, ...approvalListPayload(options.approval) });
          return;
        }

        if (url.pathname === '/api/approvals/auto') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/approvals/auto' },
            } satisfies JsonError);
            return;
          }
          try {
            const body = parseAutoRunBody(await readBody(req));
            sendJson(res, 200, { ok: true, ...setAutoRunPayload(options.approval, body.autoRun) });
          } catch (error) {
            sendWorkflowError(res, error);
          }
          return;
        }

        if (url.pathname.startsWith('/api/approvals/')) {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/approvals/:id' },
            } satisfies JsonError);
            return;
          }
          let approvalId: string;
          try {
            approvalId = decodeURIComponent(url.pathname.slice('/api/approvals/'.length));
          } catch {
            sendJson(res, 400, {
              ok: false,
              error: { code: 'INVALID_ARGS', message: '审批 ID 不是合法的 URL 编码' },
            } satisfies JsonError);
            return;
          }
          try {
            const body = parseApprovalBody(await readBody(req));
            const record = resolveApprovalPayload(options.approval, approvalId, body);
            sendJson(res, 200, { ok: true, record });
          } catch (error) {
            sendWorkflowError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/provider') {
          if (req.method === 'GET') {
            if (!options.providerSwitcher) {
              sendJson(res, 404, {
                ok: false,
                error: { code: 'PROVIDER_SWITCH_DISABLED', message: '当前服务未启用运行时 Provider 切换' },
              } satisfies JsonError);
              return;
            }
            sendJson(res, 200, { ok: true, ...providerPayload(options.providerSwitcher) });
            return;
          }
          if (req.method === 'POST') {
            if (!options.providerSwitcher) {
              sendJson(res, 404, {
                ok: false,
                error: { code: 'PROVIDER_SWITCH_DISABLED', message: '当前服务未启用运行时 Provider 切换' },
              } satisfies JsonError);
              return;
            }
            try {
              // 整包透传：provider 之外还可带 model / baseUrl / apiKey（本地 Ollama 用）。
              const body = parseProviderBody(await readBody(req));
              sendJson(res, 200, { ok: true, ...switchProviderPayload(options.providerSwitcher, body) });
            } catch (error) {
              sendWorkflowError(res, error);
            }
            return;
          }
          sendJson(res, 405, {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET / POST /api/provider' },
          } satisfies JsonError);
          return;
        }

        if (url.pathname === '/api/run') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/run' },
            } satisfies JsonError);
            return;
          }

          let request: { task: string; maxSteps?: number; sessionId?: string; root?: string; history?: LLMMessage[] };
          try {
            request = await parseRunRequest(req);
          } catch (error) {
            const typed = error instanceof RunRequestError ? error : new RunRequestError(400, 'INVALID_BODY', String(error));
            sendJson(res, typed.status, {
              ok: false,
              error: { code: typed.code, message: typed.message },
            } satisfies JsonError);
            return;
          }

          try {
            /*
             * 历史 = 磁盘历史（跨进程）+ 本次请求历史（本页面看到的）。
             * 只用请求历史：重启或换设备就断片；只用磁盘历史：本页面刚发生、尚未落盘的
             * 那几轮会缺。两者拼起来才是完整上文。
             */
            // 先把会话登记进列表，避免「磁盘有、列表没有」的不一致。
            ensureHostSession(options, request.sessionId);
            const mergedHistory = mergeHistory(
              await restoreHistoryFrom(options, request.sessionId),
              request.history,
            );
            // 运行端点也按请求里的 root 定位工作区：与 /api/files、/api/terminal 同一套校验。
            const payload = await runWebTask(request.task, {
              ...options,
              root: resolveAgentRoot(options.root, request.root),
              // 子目录 root 时才追加工作目录说明；默认路径下 systemPrompt 契约不变。
              ...(workdirSystemSuffix(request.root) === '' ? {} : { systemPromptSuffix: workdirSystemSuffix(request.root) }),
              ...(mergedHistory === undefined ? {} : { history: mergedHistory }),
              createProvider: effectiveProviderFactory(options),
              tools: runtimeTools(),
              counters,
              metrics,
              ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
              ...(request.maxSteps === undefined ? {} : { maxStepsOverride: request.maxSteps }),
            });
            // 落盘放在返回之前：前端收到响应时这一轮已写进会话文件，重启后可读回。
            await persistTurnTo(
              options,
              request.sessionId,
              request.task,
              payload.finalMessage ?? '',
              payload.status,
              payload.trace.stepCount,
            );
            sendJson(res, 200, { ok: true, run: payload });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            sendJson(res, 500, {
              ok: false,
              error: { code: 'RUN_FAILED', message },
            } satisfies JsonError);
          }
          return;
        }

        if (url.pathname === '/api/run/stream') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/run/stream' },
            } satisfies JsonError);
            return;
          }

          // 校验失败必须在写 SSE 头之前以 JSON 返回，浏览器才能读到具体错误码。
          let request: { task: string; maxSteps?: number; sessionId?: string; root?: string; history?: LLMMessage[] };
          try {
            request = await parseRunRequest(req);
          } catch (error) {
            const typed = error instanceof RunRequestError ? error : new RunRequestError(400, 'INVALID_BODY', String(error));
            sendJson(res, typed.status, {
              ok: false,
              error: { code: typed.code, message: typed.message },
            } satisfies JsonError);
            return;
          }

          ensureHostSession(options, request.sessionId);
          const streamHistory = mergeHistory(
            await restoreHistoryFrom(options, request.sessionId),
            request.history,
          );
          await streamRun(res, request.task, {
            ...options,
            root: resolveAgentRoot(options.root, request.root),
            ...(workdirSystemSuffix(request.root) === '' ? {} : { systemPromptSuffix: workdirSystemSuffix(request.root) }),
            ...(streamHistory === undefined ? {} : { history: streamHistory }),
            createProvider: effectiveProviderFactory(options),
            tools: runtimeTools(),
            counters,
            metrics,
            ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
            ...(request.maxSteps === undefined ? {} : { maxStepsOverride: request.maxSteps }),
            /*
             * 流式路径也要落盘，否则只有非流式对话能跨进程恢复，两种模式行为不一致。
             * streamRun 把结果写进 SSE 的 done 帧后返回 void，这里用 onStep 之外的
             * 方式拿不到终态，因此让它跑完后再落盘：runWebTaskStream 的返回值被
             * streamRun 内部消费，改用「先记录本轮任务、结束时读会话文件」不可靠。
             * 折中做法：包一层 sink，捕获 done 帧里的 run 载荷。
             */
            onDoneForPersist: async (run) => {
              await persistTurnTo(
                options,
                request.sessionId,
                request.task,
                run.finalMessage ?? '',
                run.status,
                run.trace.stepCount,
              );
            },
          });
          return;
        }

        if (url.pathname === '/api/files') {
          if (req.method !== 'GET') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET /api/files' },
            } satisfies JsonError);
            return;
          }
          try {
            // 多工作区：root 先经 resolveInside 校验，越界 400；回显只用相对路径标签。
            const root = resolveWorkspaceRoot(options.root, url.searchParams.get('root'));
            const listed = await listWorkspaceFiles(root, url.searchParams.get('path'));
            sendJson(res, 200, { ok: true, root: relativeRootLabel(options.root, root), ...listed });
          } catch (error) {
            sendFileError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/files/read') {
          if (req.method !== 'GET') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET /api/files/read' },
            } satisfies JsonError);
            return;
          }
          try {
            const startLine = parseLineNumber(url.searchParams.get('start_line'), 'start_line');
            const endLine = parseLineNumber(url.searchParams.get('end_line'), 'end_line');
            const root = resolveWorkspaceRoot(options.root, url.searchParams.get('root'));
            const file = await readWorkspaceFile(root, url.searchParams.get('path'), {
              ...(startLine === undefined ? {} : { startLine }),
              ...(endLine === undefined ? {} : { endLine }),
            });
            sendJson(res, 200, { ok: true, root: relativeRootLabel(options.root, root), ...file });
          } catch (error) {
            sendFileError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/files/edit') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/files/edit' },
            } satisfies JsonError);
            return;
          }
          try {
            const body = parseJsonBody(await readBody(req));
            const root = resolveWorkspaceRoot(options.root, readRootField(body));
            const updated = await editWorkspaceFile(root, parseEditBody(body));
            sendJson(res, 200, { ok: true, root: relativeRootLabel(options.root, root), ...updated });
          } catch (error) {
            sendFileError(res, mapBodyError(error));
          }
          return;
        }

        if (url.pathname === '/api/files/write') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/files/write' },
            } satisfies JsonError);
            return;
          }
          try {
            const body = parseJsonBody(await readBody(req));
            const root = resolveWorkspaceRoot(options.root, readRootField(body));
            const created = await writeWorkspaceFile(root, parseWriteBody(body));
            sendJson(res, 200, { ok: true, root: relativeRootLabel(options.root, root), ...created });
          } catch (error) {
            sendFileError(res, mapBodyError(error));
          }
          return;
        }

        if (url.pathname === '/api/terminal') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/terminal' },
            } satisfies JsonError);
            return;
          }
          try {
            const input = parseTerminalBody(await readBody(req));
            const root = resolveTerminalRoot(options.root, input.root);
            const result = await runWorkspaceCommand(root, input);
            sendJson(res, 200, { ok: true, root: relativeRootLabel(options.root, root), ...result });
          } catch (error) {
            sendTerminalError(res, mapTerminalBodyError(error));
          }
          return;
        }

        if (url.pathname === '/api/sessions') {
          if (req.method !== 'GET') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET /api/sessions' },
            } satisfies JsonError);
            return;
          }
          try {
            const sessions: WebSessionSummary[] = await listSessions(options.root, options.sessionsDir);
            sendJson(res, 200, { ok: true, sessions });
          } catch (error) {
            sendSessionError(res, error);
          }
          return;
        }

        if (url.pathname.startsWith('/api/sessions/')) {
          let name: string;
          try {
            name = decodeURIComponent(url.pathname.slice('/api/sessions/'.length));
          } catch {
            sendJson(res, 400, {
              ok: false,
              error: { code: 'INVALID_SESSION_NAME', message: '会话名不是合法的 URL 编码' },
            } satisfies JsonError);
            return;
          }
          if (req.method === 'GET') {
            try {
              const session = await readSession(options.root, name, options.sessionsDir);
              sendJson(res, 200, { ok: true, session });
            } catch (error) {
              sendSessionError(res, error);
            }
            return;
          }
          if (req.method === 'DELETE') {
            try {
              const deleted = await deleteSession(options.root, name, options.sessionsDir);
              sendJson(res, 200, { ok: true, deleted });
            } catch (error) {
              sendSessionError(res, error);
            }
            return;
          }
          sendJson(res, 405, {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET / DELETE /api/sessions/:name' },
          } satisfies JsonError);
          return;
        }

        // 事件日志：回放（GET /api/events）、会话清单（GET /api/events/sessions）、
        // 分叉（POST /api/events/fork）。未注入 eventLog 时三者统一 404 EVENT_LOG_DISABLED。
        // 撤销回滚：GET 列出待撤销快照，POST /api/checkpoints/undo 按 runId 或最近 N 批回滚。
        if (url.pathname === '/api/checkpoints') {
          if (req.method !== 'GET') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET /api/checkpoints' },
            } satisfies JsonError);
            return;
          }
          if (options.checkpoints === undefined) {
            sendJson(res, 404, {
              ok: false,
              error: { code: 'CHECKPOINT_DISABLED', message: '未启用文件快照，撤销回滚不可用' },
            } satisfies JsonError);
            return;
          }
          try {
            const listed = await listCheckpoints(
              options.checkpoints,
              options.root,
              parseRootParam(url.searchParams),
              parseCheckpointQuery(url.searchParams),
            );
            sendJson(res, 200, listed);
          } catch (error) {
            sendCheckpointError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/checkpoints/undo') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/checkpoints/undo' },
            } satisfies JsonError);
            return;
          }
          if (options.checkpoints === undefined) {
            sendJson(res, 404, {
              ok: false,
              error: { code: 'CHECKPOINT_DISABLED', message: '未启用文件快照，撤销回滚不可用' },
            } satisfies JsonError);
            return;
          }
          try {
            const body = await readBody(req);
            const { root, input } = parseUndoBody(body);
            const undone = await undoCheckpoints(options.checkpoints, options.root, root, input);
            sendJson(res, 200, undone);
          } catch (error) {
            sendCheckpointError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/events') {
          if (req.method !== 'GET') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET /api/events' },
            } satisfies JsonError);
            return;
          }
          try {
            await handleListEvents(res, url, eventDeps);
          } catch (error) {
            sendEventError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/events/sessions') {
          if (req.method !== 'GET') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET /api/events/sessions' },
            } satisfies JsonError);
            return;
          }
          try {
            await handleListEventSessions(res, eventDeps);
          } catch (error) {
            sendEventError(res, error);
          }
          return;
        }

        if (url.pathname === '/api/events/fork') {
          if (req.method !== 'POST') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/events/fork' },
            } satisfies JsonError);
            return;
          }
          try {
            await handleForkEvents(req, res, eventDeps);
          } catch (error) {
            sendEventError(res, error);
          }
          return;
        }

        // 会话定时编排：/api/routines 五个端点；未注入 routines 时统一 404。
        const routineRoute = parseRoutineRoute(url.pathname);
        if (routineRoute) {
          if (routineDeps === undefined) {
            routinesDisabled(res, sendJson);
            return;
          }
          try {
            await handleRoutineRoute(req, res, routineRoute, routineDeps, sendJson);
          } catch (error) {
            sendRoutineError(res, error, sendJson);
          }
          return;
        }

        if (url.pathname === '/api/host/sessions') {
          if (req.method === 'GET') {
            // 按当前工作区过滤：一个工作区一份对话历史。
            sendJson(res, 200, { ok: true, root: options.root, sessions: listWorkbenchSessions(options.root) });
            return;
          }
          if (req.method === 'POST') {
            try {
              const input = parseCreateSessionBody(await readBody(req));
              const session = createWorkbenchSession(
                {
                  root: options.root,
                  createProvider: effectiveProviderFactory(options),
                  ...(options.tools === undefined ? {} : { tools }),
                  ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
                  ...(options.approval === undefined ? {} : { approval: options.approval }),
                  /*
                   * 多轮对话持久化目录：<root>/<sessionsDir>/host/。
                   * 与磁盘会话文件（.sessions/*.json）分开放：web/sessions 的列表按扩展名扫目录，
                   * 混在一起会让「磁盘会话」里冒出宿主会话，语义就乱了。
                   * 目录不存在时由 writeSessionFile 自动创建。
                   */
                  persistDir: path.join(options.root, options.sessionsDir ?? '.sessions', 'host'),
                },
                input,
              );
              sendJson(res, 201, { ok: true, session });
            } catch (error) {
              sendWorkbenchError(res, error);
            }
            return;
          }
          sendJson(res, 405, {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET / POST /api/host/sessions' },
          } satisfies JsonError);
          return;
        }

        if (url.pathname.startsWith('/api/host/sessions/')) {
          /*
           * PATCH：重命名会话（只改展示名）。
           * 用 PATCH 而不是 POST：这是对既有资源的局部修改，语义与 HTTP 规范一致。
           */
          if (req.method === 'PATCH') {
            let patchId: string;
            try {
              patchId = decodeURIComponent(url.pathname.slice('/api/host/sessions/'.length));
            } catch {
              sendJson(res, 400, {
                ok: false,
                error: { code: 'INVALID_SESSION_ID', message: '会话 ID 不是合法的 URL 编码' },
              } satisfies JsonError);
              return;
            }
            try {
              const body = JSON.parse((await readBody(req)) || '{}') as { title?: unknown };
              const session = renameWorkbenchSession(patchId, body.title);
              sendJson(res, 200, { ok: true, session });
            } catch (error) {
              sendWorkbenchError(res, error);
            }
            return;
          }
          if (req.method !== 'DELETE') {
            sendJson(res, 405, {
              ok: false,
              error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 PATCH / DELETE /api/host/sessions/:id' },
            } satisfies JsonError);
            return;
          }
          let sessionId: string;
          try {
            sessionId = decodeURIComponent(url.pathname.slice('/api/host/sessions/'.length));
          } catch {
            sendJson(res, 400, {
              ok: false,
              error: { code: 'INVALID_SESSION_ID', message: '会话 ID 不是合法的 URL 编码' },
            } satisfies JsonError);
            return;
          }
          try {
            const closed = closeWorkbenchSession(sessionId);
            sendJson(res, 200, { ok: true, ...closed });
          } catch (error) {
            sendWorkbenchError(res, error);
          }
          return;
        }

        sendJson(res, 404, {
          ok: false,
          error: { code: 'NOT_FOUND', message: `未知路径：${url.pathname}` },
        } satisfies JsonError);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message } });
        } else {
          res.end();
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    routineDeps?.scheduler.stop();
    throw new Error('Web 服务未能获得有效端口');
  }

  // PTY 通道：只接管 /api/pty 的 upgrade，其余路径原样 404。
  const ptySocket = options.pty ? attachPtyWebSocket(server, { manager: options.pty, root: options.root }) : null;

  return {
    address: { host, port: address.port },
    url: `http://${host}:${address.port}`,
    server,
    observability: counters,
    metrics,
    routines: routineDeps,
    close: () =>
      new Promise<void>((resolve, reject) => {
        // 先停调度再关端口：避免关闭过程中又触发一次运行。
        routineDeps?.scheduler.stop();
        // 再收终端：WebSocket 与 PTY 子进程都必须先关，否则会留下孤儿 powershell.exe。
        void ptySocket?.close();
        options.pty?.closeAll();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** 定时运行时：存储 + 调度器，生命周期与 Web 服务实例一致。 */
export interface RoutineRuntime {
  store: RoutineStore;
  scheduler: RoutineScheduler;
}

export interface CreateRoutineRuntimeOptions {
  root: string;
  /** 配置文件（工作区相对路径），默认 '.routines.json'。 */
  file?: string;
  tickMs?: number;
  now?: () => Date;
  autoStart: boolean;
  /** 执行一条 routine 的任务文本；由调用方注入（Web 层用 runWebTask）。 */
  run: (task: string) => Promise<{ status: string }>;
}

/**
 * 创建定时运行时：配置文件是唯一持久化，执行器由调用方注入。
 * 执行失败不影响调度器本身（结局只写回 routine 记录）。
 */
export async function createRoutineRuntime(options: CreateRoutineRuntimeOptions): Promise<RoutineRuntime> {
  const store = await createRoutineStore({
    file: options.file ?? '.routines.json',
    root: options.root,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const scheduler = createRoutineScheduler({
    store,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.tickMs === undefined ? {} : { tickMs: options.tickMs }),
    runner: async (routine: RoutineRecord) => {
      try {
        const payload = await options.run(routine.task);
        const status = payload.status === 'completed' || payload.status === 'max_steps' ? payload.status : 'failed';
        return { status: status as RoutineRunStatus };
      } catch (error) {
        return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    },
  });
  if (options.autoStart) scheduler.start();
  return { store, scheduler };
}

/** 路由分发：五个 routine 端点在这里唯一实现，主 if 链只负责调用。 */
export async function handleRoutineRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: Exclude<ReturnType<typeof parseRoutineRoute>, null>,
  runtime: RoutineRuntime,
  sendJson: (res: http.ServerResponse, status: number, payload: unknown) => void,
): Promise<void> {
  const { store, scheduler } = runtime;

  if (route.kind === 'list') {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, routines: store.list().map(toRoutineView) });
      return;
    }
    if (req.method === 'POST') {
      const body = parseCreateBody(await readBody(req));
      const now = new Date();
      const id = body.id ?? defaultRoutineId(now);
      if (store.get(id)) {
        throw new RoutineRequestError(409, 'ROUTINE_EXISTS', `routine 已存在：${id}`);
      }
      const record: RoutineRecord = {
        id,
        name: body.name,
        task: body.task,
        schedule: body.schedule,
        enabled: body.enabled ?? true,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        nextRunAt: computeNextRunIso(body.schedule, now),
      };
      const saved = await store.upsert(record);
      sendJson(res, 201, { ok: true, routine: toRoutineView(saved) });
      return;
    }
    sendJson(res, 405, {
      ok: false,
      error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET / POST /api/routines' },
    });
    return;
  }

  const id = assertRoutineId(route.id);

  if (route.kind === 'run') {
    if (req.method !== 'POST') {
      sendJson(res, 405, {
        ok: false,
        error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST /api/routines/:id/run' },
      });
      return;
    }
    const status = await scheduler.trigger(id);
    if (status === undefined) {
      throw new RoutineRequestError(404, 'ROUTINE_NOT_FOUND', `routine 不存在：${id}`);
    }
    const updated = store.get(id);
    sendJson(res, 200, { ok: true, status, routine: updated ? toRoutineView(updated) : undefined });
    return;
  }

  if (req.method === 'PATCH') {
    const patch = parsePatchBody(await readBody(req));
    const before = store.get(id);
    if (!before) {
      throw new RoutineRequestError(404, 'ROUTINE_NOT_FOUND', `routine 不存在：${id}`);
    }
    const changes: Partial<Omit<RoutineRecord, 'id' | 'createdAt'>> = { ...patch };
    if (patch.schedule !== undefined) {
      changes.nextRunAt = computeNextRunIso(patch.schedule, new Date());
    }
    const saved = await store.patch(id, changes);
    sendJson(res, 200, { ok: true, routine: saved ? toRoutineView(saved) : undefined });
    return;
  }

  if (req.method === 'DELETE') {
    const removed = await store.remove(id);
    if (!removed) {
      throw new RoutineRequestError(404, 'ROUTINE_NOT_FOUND', `routine 不存在：${id}`);
    }
    sendJson(res, 200, { ok: true, deleted: id });
    return;
  }

  if (req.method === 'GET') {
    const record = store.get(id);
    if (!record) {
      throw new RoutineRequestError(404, 'ROUTINE_NOT_FOUND', `routine 不存在：${id}`);
    }
    sendJson(res, 200, { ok: true, routine: toRoutineView(record) });
    return;
  }

  sendJson(res, 405, {
    ok: false,
    error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET / PATCH / DELETE /api/routines/:id' },
  });
}

/** 下一次触发时刻的 ISO 字符串；配置刚建时用它给界面一个可读的 nextRunAt。 */
function computeNextRunIso(schedule: RoutineRecord['schedule'], from: Date): string {
  return computeNextRun(schedule, from).toISOString();
}
