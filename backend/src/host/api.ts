import path from 'node:path';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { runAgent } from '../agent/loop';
import type { AgentStep } from '../agent/loop';
import { compressMessages } from '../agent/context-compress';
import type { CompressResult } from '../agent/context-compress';
import type { AgentTrace } from '../agent/trace';
import type { LLMMessage, LLMProvider, StreamEvent } from '../llm/provider';
import { defaultTools } from '../tools/registry';
import type { ToolDefinition } from '../tools/types';
import {
  appendTurn,
  createSession,
  makeTurnRecord,
  parseSession,
  readSessionFile,
  writeSessionFile,
} from '../session-store';
import type { SessionChatMessage, SessionRecord } from '../session-store';
import { createApprovalGate, wrapToolWithApproval } from '../agent/approval';
import type { ApprovalDecision, ApprovalGate, ApprovalRecord } from '../agent/approval';

/**
 * 宿主调用 API：把内核循环包装成会话级接口，供 DSH / Trae / WorkBuddy 这类宿主进程嵌入。
 *
 * 边界：
 * - 不新增工具：默认就是 defaultTools（五阶段七工具），宿主也可传入自己的 ToolDefinition 集合；
 * - 不读密钥、不联网：网络只发生在宿主注入的 Provider 内部；
 * - 不改 `runAgent` 签名，事件直接复用 StreamEvent / onStep / trace。
 */

/** 会话 ID 规范：非空、字母数字开头，只含字母数字与 . _ -。 */
export const HOST_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type HostApiErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'DUPLICATE_SESSION_ID'
  | 'INVALID_SESSION_ID'
  | 'INVALID_OPTIONS'
  | 'DUPLICATE_TOOL'
  | 'EMPTY_TASK';

/** 参数/状态错误：只描述调用方做错了什么，不泄露内部路径或密钥。 */
export class HostApiError extends Error {
  constructor(
    readonly code: HostApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HostApiError';
  }
}

/** 会话级上下文压缩配置：不传则完全保持 A1 行为（历史不跨轮累积）。 */
export interface SessionCompressionOptions {
  /** 默认 false。开启后会话跨轮累积历史，并在每轮开始前按预算压缩。 */
  enabled?: boolean;
  /** token 预算（4 字符 ≈ 1 token），默认 4000。 */
  budget?: number;
  /** 保留最近几轮原文，默认 2。 */
  keepRecentTurns?: number;
  /** 单轮摘要字符上限，默认 160。 */
  maxSummaryChars?: number;
}

/** 归一化后的压缩配置：所有字段都有值，便于内部直接使用。 */
interface NormalizedCompression {
  budget: number;
  keepRecentTurns: number;
  maxSummaryChars: number;
}

/**
 * 把累积历史折成可落盘的对话消息。
 *
 * 只保留 user 提问与 assistant 最终答复的文本；工具消息不进磁盘：
 * 它们与 assistant 的 tool_calls 必须成对出现，从磁盘回灌极易配对错乱，
 * 而工具执行细节本来就记在 turns 的 steps 摘要里。
 * 连续同角色或空内容会被合并/跳过，保证回灌时是干净的对话序列。
 */
function toChatMessages(history: LLMMessage[]): SessionChatMessage[] {
  const out: SessionChatMessage[] = [];
  for (const message of history) {
    if (message.role === 'tool') continue;
    const role = message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : null;
    if (role === null) continue;
    const content = typeof message.content === 'string' ? message.content.trim() : '';
    if (!content) continue;
    const last = out[out.length - 1];
    // 同一角色连续出现时合并，避免上下文里出现「assistant 连着 assistant」这种断裂。
    if (last && last.role === role) {
      last.content = last.content + '\n' + content;
      continue;
    }
    out.push({ role, content });
  }
  return out;
}

/** 把会话快照写到磁盘；失败只吞掉（持久化不能拖垮正在返回的结果）。 */
async function persistSessionSnapshot(state: HostSessionState, task: string, result: HostTaskResult): Promise<void> {
  if (!state.storePath) return;
  try {
    /*
     * 读回已有记录；文件损坏时备份并重建，而不是每轮静默失败。
     *
     * 真实缺陷（实测）：把 .sessions/host/<id>.json 写成非法 JSON 后，
     * parseSession 每轮都抛错、catch 吞掉，文件永远是坏的那份——
     * 这一轮的对话永远存不进去，用户完全不知情。
     * 处理方式：把坏文件改名保留（.corrupt-<时间戳>，便于事后排查），
     * 然后从空记录重建。宁可丢掉一份已损坏的历史，也不能让后续所有轮次都存不上。
     */
    let existing: SessionRecord;
    try {
      existing = (await readSessionFile(state.storePath)) ?? createSession();
    } catch (error) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = state.storePath + '.corrupt-' + stamp;
      try {
        renameSync(state.storePath, backup);
        console.warn('[persist] 会话文件损坏，已备份到 ' + backup + ' 并重建：' + (error instanceof Error ? error.message : String(error)));
      } catch {
        // 备份失败也继续重建：不因为留不下证据就放弃恢复。
      }
      existing = createSession();
    }
    // 每轮落盘都带上当前标题，避免被后续写入覆盖丢失。
    if (state.title) existing.title = state.title;
    // 会话开了持久化时，history 每轮都会累积（见 executeTurn），与压缩开关无关。
    const messages = toChatMessages(state.history);
    const turn = makeTurnRecord(
      state.currentTurn,
      task,
      result.status === 'completed' ? 'completed' : result.status === 'max_steps' ? 'max_steps' : 'error',
      result.steps.length,
      result.finalMessage ?? '',
      new Date(),
      messages,
    );
    await writeSessionFile(state.storePath, appendTurn(existing, turn));
  } catch {
    // 磁盘不可写或文件被占用：本轮结果照常返回，持久化下次再试。
  }
}

export interface CreateAgentSessionOptions {
  /** 工作区根目录；工具路径约束仍由内核负责（越界返回 PATH_OUTSIDE_WORKSPACE）。 */
  root: string;
  /** 每轮新建 Provider，避免有状态 Provider 串味。 */
  createProvider: () => LLMProvider;
  /** 工具集合，默认 defaultTools（仍是五阶段七工具）。 */
  tools?: ToolDefinition<any>[];
  /** 默认单轮步数上限，默认 20。 */
  maxSteps?: number;
  /** 默认系统提示（不传则用内核 SYSTEM_PROMPT）。 */
  systemPrompt?: string;
  /** 可选：指定会话 ID，默认 host-session-<n>。 */
  id?: string;
  /** 可选：上下文压缩开关，默认关闭（历史不跨轮累积）。 */
  compression?: SessionCompressionOptions;
  /**
   * 可选：单步人审闸门，默认不传 = 关闭（行为与改造前逐字一致）。
   * 传实例即可共享同一份审批队列（Web 服务就是这么接的）；write / edit / bash 执行前会先等审批。
   */
  approval?: ApprovalGate;
  /**
   * 可选：会话持久化目录（绝对路径）。传了就把每轮对话写进 <persistDir>/<sessionId>.json，
   * 并在建会话时读回历史。用目录而不是完整路径，是因为 sessionId 可能在创建时才自动生成。
   * 不传保持纯内存（行为与改造前逐字一致，既有调用方不受影响）。
   */
  persistDir?: string;
}

export interface RunTaskOptions {
  /** 本轮步数上限，优先于会话默认值。 */
  maxSteps?: number;
  /** 本轮系统提示，优先于会话默认值。 */
  systemPrompt?: string;
  /** 本轮导出 trace（与 3.6 同一实现）。 */
  trace?: { filePath?: string };
  /** 是否在结果里带回 messages 全量；默认 false。 */
  includeMessages?: boolean;
}

export type HostTaskStatus = 'completed' | 'max_steps' | 'limit_reached' | 'cancelled' | 'error';

export interface HostTaskResult {
  sessionId: string;
  /** 会话内轮次号，从 1 开始；同会话内唯一且递增。 */
  turn: number;
  status: HostTaskStatus;
  /** 已完成的工具步；取消或出错时保留已完成部分。 */
  steps: AgentStep[];
  finalMessage?: string;
  /** 仅 includeMessages=true 时存在。 */
  messages?: LLMMessage[];
  /** 仅传了 options.trace 时存在。 */
  trace?: AgentTrace;
  /** 仅 status='error' 时存在。 */
  error?: { code: string; message: string };
  /** 仅开启 compression 时存在：本轮压缩前后的估算值（不含 messages 本体）。 */
  compression?: Omit<CompressResult, 'messages' | 'summaryLines'> & { summaryLines: string[] };
}

export interface HostSessionInfo {
  id: string;
  /** 用户可改的显示名；未设置时不存在。 */
  title?: string;
  root: string;
  /** 已开始的轮次（含进行中）。 */
  turns: number;
  running: boolean;
  toolNames: string[];
  createdAt: string;
  /** 会话累积的历史消息条数；关闭压缩时恒为 0。 */
  historyMessages: number;
  /** 待审批条数；未开启人审时恒为 0。 */
  approvals: number;
}

export type HostEvent =
  | {
      type: 'task_start';
      sessionId: string;
      turn: number;
      task: string;
      maxSteps: number;
      tools: string[];
    }
  /** 模型侧增量，复用 3.4 的 StreamEvent。 */
  | { type: 'stream'; sessionId: string; turn: number; event: StreamEvent }
  /** 一次工具执行完成，复用循环的 onStep。 */
  | { type: 'step'; sessionId: string; turn: number; step: AgentStep }
  /** 单步人审：write / edit / bash 挂起等批准（status='pending'）。 */
  | { type: 'approval_request'; sessionId: string; turn: number; record: ApprovalRecord }
  /** 单步人审：已批准 / 已拒绝 / 已自动放行 / 已取消。 */
  | { type: 'approval_resolved'; sessionId: string; turn: number; record: ApprovalRecord }
  | { type: 'task_done'; sessionId: string; turn: number; result: HostTaskResult };

export type HostEventListener = (event: HostEvent) => void;

interface HostSessionState {
  readonly id: string;
  readonly root: string;
  readonly createProvider: () => LLMProvider;
  readonly tools: ToolDefinition<any>[];
  readonly maxSteps: number;
  readonly systemPrompt?: string;
  readonly createdAt: string;
  readonly compression?: NormalizedCompression;
  /** 会话累积的完整历史（未压缩的原始消息）；关闭压缩时恒为空。 */
  history: LLMMessage[];
  turns: number;
  /** 当前轮次号：审批记录要用它标注「这是第几轮的操作」。 */
  currentTurn: number;
  running: boolean;
  cancelRequested: boolean;
  /** 人审闸门；不传 approval 时为 undefined（完全不经过审批）。 */
  readonly approval?: ApprovalGate;
  readonly listeners: Set<HostEventListener>;
  /** 同会话串行队列：上一轮结束（含失败）后才跑下一轮。 */
  queue: Promise<void>;
  /**
   * 会话文件的绝对路径；不传 persistPath 时为 undefined（纯内存，行为与改造前一致）。
   * 有它时每轮结束把对话原文写盘，建会话时读回来——进程重启后多轮上下文不丢。
   */
  readonly storePath?: string;
  /**
   * 会话显示名（用户可改）。对齐 VS Code 的会话标题能力：
   * 一堆 host-session-1/2/3 无法辨认，用户需要一个能改的名字来区分任务。
   * 只影响展示，不参与任何路径或 ID 计算。
   */
  title?: string;
}

const sessions = new Map<string, HostSessionState>();

/**
 * 已删除会话的墓碑：记录被用户明确删除的 id 与删除时间。
 *
 * 为什么需要：删除与「运行」并发时，run 的 ensureHostSession 发现会话不存在，
 * 会把它重新创建出来 —— 用户看到「删掉了又回来了」（实测复现：del=200 run=200，
 * 之后列表里仍有 race-1）。
 * 删除是用户的明确意图，不该被后续请求静默撤销。这里保留墓碑一段时间：
 * 期间任何重建请求都跳过，过期后自动清理（避免无限增长）。
 */
const deletedSessions = new Map<string, number>();
/** 墓碑保留时长：10 分钟足够覆盖「删除后误触重跑」的窗口。 */
const TOMBSTONE_TTL_MS = 10 * 60 * 1000;

function markDeleted(sessionId: string): void {
  deletedSessions.set(sessionId, Date.now());
  // 顺手清掉过期墓碑，避免长期运行后无限增长。
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  for (const [id, at] of deletedSessions) {
    if (at < cutoff) deletedSessions.delete(id);
  }
}

/** 该 id 是否在墓碑有效期内（即刚被用户删除）。 */
export function isRecentlyDeleted(sessionId: string): boolean {
  const at = deletedSessions.get(sessionId);
  if (at === undefined) return false;
  if (Date.now() - at > TOMBSTONE_TTL_MS) {
    deletedSessions.delete(sessionId);
    return false;
  }
  return true;
}
let sessionSeq = 0;

/** 仅供内部使用：取消信号，走异常通道打断 runAgent，不进宿主类型。 */
class HostCancelError extends Error {
  constructor() {
    super('任务已取消');
    this.name = 'HostCancelError';
  }
}

function emit(state: HostSessionState, event: HostEvent): void {
  // 监听器是观察者：单个监听器抛错不得影响本轮运行，也不影响其他监听器。
  for (const listener of [...state.listeners]) {
    try {
      listener(event);
    } catch {
      // 忽略观察者异常
    }
  }
}

function requireSession(sessionId: string): HostSessionState {
  const state = sessions.get(sessionId);
  if (!state) {
    throw new HostApiError('SESSION_NOT_FOUND', `会话不存在或已关闭：${sessionId}`);
  }
  return state;
}

function validateSessionId(id: string): string {
  if (typeof id !== 'string' || !HOST_SESSION_ID_PATTERN.test(id)) {
    throw new HostApiError(
      'INVALID_SESSION_ID',
      '会话 ID 只能包含字母、数字、点、下划线与连字符，且必须以字母或数字开头',
    );
  }
  return id;
}

function nextSessionId(): string {
  for (;;) {
    sessionSeq += 1;
    const candidate = `host-session-${sessionSeq}`;
    if (!sessions.has(candidate)) return candidate;
  }
}

/** 建会话并返回 sessionId。工具默认 defaultTools，仍是五阶段七工具。 */
export function createAgentSession(options: CreateAgentSessionOptions): string {
  if (!options || typeof options !== 'object') {
    throw new HostApiError('INVALID_OPTIONS', 'createAgentSession 需要 options 对象');
  }
  const root = typeof options.root === 'string' ? options.root.trim() : '';
  if (!root) {
    throw new HostApiError('INVALID_OPTIONS', 'root 必须是非空字符串（工作区根目录）');
  }
  if (typeof options.createProvider !== 'function') {
    throw new HostApiError('INVALID_OPTIONS', 'createProvider 必须是返回 LLMProvider 的函数');
  }

  const tools = options.tools ?? defaultTools;
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new HostApiError('INVALID_OPTIONS', 'tools 必须是非空数组（默认 defaultTools）');
  }
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) {
      throw new HostApiError('INVALID_OPTIONS', 'tools 里每个工具都要有非空 name');
    }
    if (seen.has(tool.name)) {
      throw new HostApiError('DUPLICATE_TOOL', `重复的工具名：${tool.name}`);
    }
    seen.add(tool.name);
  }

  const maxSteps = options.maxSteps ?? 20;
  if (!Number.isInteger(maxSteps) || maxSteps <= 0) {
    throw new HostApiError('INVALID_OPTIONS', `maxSteps 必须是正整数（收到 ${String(options.maxSteps)}）`);
  }

  const compression = normalizeCompression(options.compression);

  const id = options.id === undefined ? nextSessionId() : validateSessionId(options.id);
  if (sessions.has(id)) {
    throw new HostApiError('DUPLICATE_SESSION_ID', `会话 ID 已存在：${id}`);
  }

  const approval = options.approval;
  // 会话状态在包装工具时还不可用：用一层延迟引用让审批记录能读到「当前轮次」。
  let stateRef: HostSessionState | undefined;
  const sessionTools = approval
    ? tools.map((tool) =>
        wrapToolWithApproval(tool, approval, {
          sessionId: id,
          turn: () => stateRef?.currentTurn ?? 0,
        }),
      )
    : [...tools];

  const state: HostSessionState = {
    id,
    root,
    createProvider: options.createProvider,
    tools: sessionTools,
    maxSteps,
    systemPrompt: options.systemPrompt,
    createdAt: new Date().toISOString(),
    compression,
    history: [],
    turns: 0,
    currentTurn: 0,
    ...(options.persistDir === undefined
      ? {}
      : { storePath: path.join(options.persistDir, id + '.json') }),
    running: false,
    cancelRequested: false,
    ...(approval === undefined ? {} : { approval }),
    listeners: new Set(),
    queue: Promise.resolve(),
  };
  stateRef = state;
  sessions.set(id, state);
  /*
   * 有持久化路径时，把磁盘上的历史读回内存。
   *
   * createAgentSession 是同步 API（既有调用方都在同步上下文里用它），所以这里用
   * 不阻塞的方式补：读盘完成后把消息填进 state.history，并推进轮次计数。
   * 读的时候只取 turns 里记录的对话原文（v2 字段），v1 文件读出来是空的，
   * 表现为「历史会话可继续，但之前的轮次没有上下文」，不会报错。
   */
  if (state.storePath) {
    /*
     * 同步读一次标题：createAgentSession 是同步 API，调用方紧接着就要 listSessions()，
     * 若标题靠异步补，新建响应里会缺 title（实测就是这样：列表有、创建响应没有）。
     * 这里用同步读把标题在返回前就补上；完整历史仍走下面的异步读（可能很大，不该阻塞）。
     */
    try {
      const text = readFileSync(state.storePath, 'utf8');
      const parsed = parseSession(text);
      if (parsed.title) state.title = parsed.title;
    } catch {
      // 文件不存在（新会话）或格式坏：忽略，按无标题处理。
    }
    void readSessionFile(state.storePath)
      .then((record) => {
        if (!record) return;
        const restored: LLMMessage[] = [];
        for (const turn of record.turns) {
          for (const message of turn.messages ?? []) {
            restored.push({ role: message.role, content: message.content });
          }
        }
        state.turns = record.turns.length;
        state.currentTurn = record.turns.length;
        // 标题一并恢复：用户重命名过就不该重启后变回 host-session-N。
        if (record.title) state.title = record.title;
        if (restored.length > 0) state.history = restored;
      })
      .catch((error: unknown) => {
        /*
         * 读不出来就当新会话：不能让磁盘问题挡住建会话。
         * 但如果是「文件损坏」，必须把坏文件挪走——否则它会一直留在原地，
         * 之后每一轮落盘都会在写入前的读取阶段再次失败（实测：日志刷
         * 「会话文件不是合法 JSON」，文件内容永远不变，对话永远存不进去）。
         */
        if (state.storePath) {
          const message = error instanceof Error ? error.message : String(error);
          if (/不是合法 JSON|不是对象|version/.test(message)) {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            try {
              renameSync(state.storePath, state.storePath + '.corrupt-' + stamp);
              console.warn('[session] 会话文件损坏，已备份并重建：' + message);
            } catch {
              // 备份失败也继续：下面会按新会话写入覆盖它。
            }
          }
        }
      });
  }

  // 人审记录直接转成宿主事件：订阅方不用轮询就能看到队列变化。
  if (approval) {
    approval.subscribe((record) => {
      // 闸门可以被多个会话共享：只转发属于本会话的记录，避免事件串味。
      if (!stateRef || record.sessionId !== id) return;
      emit(stateRef, {
        type: record.status === 'pending' ? 'approval_request' : 'approval_resolved',
        sessionId: id,
        turn: record.turn,
        record,
      });
    });
  }
  return id;
}

/**
 * 归一化压缩配置：不传或 enabled=false 返回 undefined（会话完全不累积历史）。
 * 开启时 budget/keepRecentTurns/maxSummaryChars 各有默认值并做范围校验。
 */
function normalizeCompression(value: SessionCompressionOptions | undefined): NormalizedCompression | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') {
    throw new HostApiError('INVALID_OPTIONS', 'compression 必须是对象');
  }
  if (value.enabled !== true) return undefined;

  const budget = value.budget ?? 4000;
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
    throw new HostApiError('INVALID_OPTIONS', `compression.budget 必须是正数（收到 ${String(value.budget)}）`);
  }
  const keepRecentTurns = value.keepRecentTurns ?? 2;
  if (!Number.isInteger(keepRecentTurns) || keepRecentTurns < 1) {
    throw new HostApiError(
      'INVALID_OPTIONS',
      `compression.keepRecentTurns 必须是 >=1 的整数（收到 ${String(value.keepRecentTurns)}）`,
    );
  }
  const maxSummaryChars = value.maxSummaryChars ?? 160;
  if (!Number.isInteger(maxSummaryChars) || maxSummaryChars < 8) {
    throw new HostApiError(
      'INVALID_OPTIONS',
      `compression.maxSummaryChars 必须是 >=8 的整数（收到 ${String(value.maxSummaryChars)}）`,
    );
  }
  return { budget, keepRecentTurns, maxSummaryChars };
}

/**
 * 打开中的会话摘要，按创建顺序。
 *
 * root 给了就只返回该工作区的会话。
 *
 * 为什么要过滤（用户反馈）：一个工作区累计了 12 个会话，换个文件夹打开，
 * 这 12 个还在列表里——对话与工作区没有绑定关系。
 * VS Code / Trae / WorkBuddy 的语义都是「工作区即作用域」：
 * 切文件夹 = 换一套对话历史。会话状态本来就带 root 字段，过滤即可，不必改结构。
 */
export function listSessions(root?: string): HostSessionInfo[] {
  const all = [...sessions.values()];
  const scoped = root === undefined ? all : all.filter((state) => state.root === root);
  return scoped.map((state) => ({
    id: state.id,
    root: state.root,
    turns: state.turns,
    running: state.running,
    toolNames: state.tools.map((tool) => tool.name),
    createdAt: state.createdAt,
    ...(state.title === undefined ? {} : { title: state.title }),
    historyMessages: state.history.length,
    approvals: state.approval ? state.approval.listPending().filter((item) => item.sessionId === state.id).length : 0,
  }));
}

/**
 * 把已经落盘的一轮同步到内存状态。
 *
 * 真实缺陷（实测）：/api/run 这条路径只调 persistTurnTo 写磁盘，
 * 从不更新内存里的 turns 与 history —— 于是磁盘上有 1 轮完整记录，
 * /api/host/sessions 却返回 turns:0、historyMessages:0，前端据此以为没有历史。
 * 更严重的是 state.history 一直为空，走 /api/run 的多轮对话拿不到上轮上下文。
 * 这里只补内存计数与历史，不重复写盘（磁盘已由调用方写完）。
 */
export function recordTurn(sessionId: string, task: string, answer: string): void {
  const state = sessions.get(sessionId);
  // 会话可能已被关闭或删除：静默跳过，不因为补记失败影响本轮结果。
  if (!state) return;
  state.turns += 1;
  if (isRecentlyDeleted(sessionId)) return;
  const trimmedTask = task.trim();
  const trimmedAnswer = answer.trim();
  if (trimmedTask) state.history.push({ role: 'user', content: trimmedTask });
  if (trimmedAnswer) state.history.push({ role: 'assistant', content: trimmedAnswer });
  /*
   * 历史不能无限增长：与 web 层 MAX_HISTORY_MESSAGES 对齐，只留最近若干条。
   * 保留到最后 N 条而不是从头截断，是因为越近的上文对下一轮越有用。
   */
  const MAX_HISTORY = 40;
  if (state.history.length > MAX_HISTORY) {
    state.history = state.history.slice(-MAX_HISTORY);
  }
}

/**
 * 重命名会话（只改展示名）。
 *
 * 校验刻意宽松但有限：去空白、限长 80、空串视为清除自定义名。
 * 不校验特殊字符——它只用于展示，不参与路径或 ID 计算，过度限制反而碍事。
 */
export function renameSession(sessionId: string, title: unknown): HostSessionInfo {
  const state = requireSession(sessionId);
  if (typeof title !== 'string') {
    throw new HostApiError('INVALID_OPTIONS', 'title 必须是字符串');
  }
  const trimmed = title.trim().slice(0, 80);
  if (trimmed) state.title = trimmed;
  else delete state.title;
  /*
   * 立即落盘：重命名是用户的明确动作，不能等到下一轮对话才写。
   * 有 storePath 才写；纯内存会话（未开持久化）保持原样。
   */
  if (state.storePath) {
    void (async () => {
      try {
        const existing = (await readSessionFile(state.storePath!)) ?? createSession();
        const next = { ...existing, title: trimmed || undefined };
        // 空串表示清除自定义名：从记录里去掉该字段，而不是存一个空串。
        if (!trimmed) delete next.title;
        await writeSessionFile(state.storePath!, next);
      } catch (error) {
        console.warn('[session] 写入标题失败：' + (error instanceof Error ? error.message : String(error)));
      }
    })();
  }
  const info = listSessions().find((item) => item.id === sessionId);
  if (!info) throw new HostApiError('SESSION_NOT_FOUND', '会话不存在：' + sessionId);
  return info;
}

/** 会话的人审闸门；未开启人审返回 undefined。 */
export function getApprovalGate(sessionId: string): ApprovalGate | undefined {
  return requireSession(sessionId).approval;
}

/** 列出某会话的待批与已决议记录；未开启人审返回空数组（不抛错，便于宿主统一渲染）。 */
export function listApprovals(sessionId: string): { pending: ApprovalRecord[]; history: ApprovalRecord[]; autoRun: boolean } {
  const gate = requireSession(sessionId).approval;
  if (!gate) return { pending: [], history: [], autoRun: false };
  return {
    pending: gate.listPending().filter((item) => item.sessionId === sessionId),
    history: gate.listHistory().filter((item) => item.sessionId === sessionId),
    autoRun: gate.autoRun,
  };
}

/** 批准 / 拒绝一条待批记录；未知 ID 或已决议抛 HostApiError。 */
export function resolveApproval(
  sessionId: string,
  approvalId: string,
  decision: ApprovalDecision,
  note?: string,
): ApprovalRecord {
  const gate = requireSession(sessionId).approval;
  if (!gate) {
    throw new HostApiError('INVALID_OPTIONS', '该会话未开启单步人审');
  }
  const pending = gate.listPending().find((item) => item.id === approvalId && item.sessionId === sessionId);
  if (!pending) {
    throw new HostApiError('INVALID_OPTIONS', `审批记录不存在或已决议：${approvalId}`);
  }
  const record = gate.resolve(approvalId, decision, note);
  if (!record) {
    throw new HostApiError('INVALID_OPTIONS', `审批记录不存在或已决议：${approvalId}`);
  }
  return record;
}

/** 开 / 关自动执行；未开启人审抛 HostApiError。返回切换后的值。 */
export function setApprovalAutoRun(sessionId: string, autoRun: boolean): boolean {
  const gate = requireSession(sessionId).approval;
  if (!gate) {
    throw new HostApiError('INVALID_OPTIONS', '该会话未开启单步人审');
  }
  gate.setAutoRun(autoRun);
  return gate.autoRun;
}

/**
 * 订阅会话事件，返回退订函数（幂等）。
 * 事件顺序：task_start → stream / step … → task_done。
 */
export function subscribeEvents(sessionId: string, listener: HostEventListener): () => void {
  const state = requireSession(sessionId);
  if (typeof listener !== 'function') {
    throw new HostApiError('INVALID_OPTIONS', 'listener 必须是函数');
  }
  state.listeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    state.listeners.delete(listener);
  };
}

async function executeTurn(
  state: HostSessionState,
  turn: number,
  task: string,
  options: RunTaskOptions,
): Promise<HostTaskResult> {
  const maxSteps = options.maxSteps ?? state.maxSteps;
  const collected: AgentStep[] = [];
  state.currentTurn = turn;
  state.running = true;
  state.cancelRequested = false;

  emit(state, {
    type: 'task_start',
    sessionId: state.id,
    turn,
    task,
    maxSteps,
    tools: state.tools.map((tool) => tool.name),
  });

  let result: HostTaskResult;
  let compressionReport: HostTaskResult['compression'];
  let historyForRun: LLMMessage[] = [];
  try {
    // 开启压缩时：先按预算压缩累积历史，作为本轮的前置消息；压缩只影响本轮输入。
    if (state.compression) {
      const compressed = compressMessages(state.history, {
        budget: state.compression.budget,
        keepRecentTurns: state.compression.keepRecentTurns,
        maxSummaryChars: state.compression.maxSummaryChars,
      });
      historyForRun = compressed.messages;
      const { messages: _messages, ...rest } = compressed;
      compressionReport = rest;
    }

    const provider = state.createProvider();
    if (!provider || typeof provider.next !== 'function') {
      throw new Error('createProvider 未返回合法的 LLMProvider（缺 next()）');
    }
    const run = await runAgent({
      provider,
      tools: state.tools,
      root: state.root,
      task,
      maxSteps,
      systemPrompt: options.systemPrompt ?? state.systemPrompt,
      trace: options.trace,
      history: historyForRun,
      onEvent: (event: StreamEvent) => {
        // 取消在观察点生效：本轮在下一次模型事件前停下，正在执行的单个工具调用不被打断。
        if (state.cancelRequested) throw new HostCancelError();
        emit(state, { type: 'stream', sessionId: state.id, turn, event });
      },
      onStep: (step: AgentStep) => {
        collected.push(step);
        if (state.cancelRequested) return;
        emit(state, { type: 'step', sessionId: state.id, turn, step });
      },
    });

    // 累积完整历史（不压缩），下一轮开始前再按当时的预算重新压缩。
    if (state.compression) state.history = [...run.messages];
    // 持久化不依赖压缩开关：压缩管的是内存里存多少，磁盘永远记这一轮的问答原文。
    if (!state.compression && state.storePath) state.history = [...run.messages];

    result = {
      sessionId: state.id,
      turn,
      status: run.status,
      steps: run.steps,
      ...(run.finalMessage === undefined ? {} : { finalMessage: run.finalMessage }),
      ...(options.includeMessages ? { messages: run.messages } : {}),
      ...(run.trace ? { trace: run.trace } : {}),
      ...(compressionReport === undefined ? {} : { compression: compressionReport }),
    };
  } catch (error) {
    if (error instanceof HostCancelError) {
      result = {
        sessionId: state.id,
        turn,
        status: 'cancelled',
        steps: collected,
        ...(compressionReport === undefined ? {} : { compression: compressionReport }),
      };
    } else {
      const message = error instanceof Error ? error.message : String(error);
      result = {
        sessionId: state.id,
        turn,
        status: 'error',
        steps: collected,
        error: { code: 'RUN_FAILED', message },
        ...(compressionReport === undefined ? {} : { compression: compressionReport }),
      };
    }
  } finally {
    state.running = false;
    state.cancelRequested = false;
  }

  emit(state, { type: 'task_done', sessionId: state.id, turn, result });
  /*
   * 落盘放在 emit 之后、return 之前：调用方拿到结果时，这一轮已经写进磁盘。
   * 取消的轮次不写（用户没让它跑完，写进去会造成「历史里有半轮」的错觉）；
   * 其余状态一律写，包括 error —— 失败原因本身也是对话的一部分。
   */
  if (result.status !== 'cancelled') {
    await persistSessionSnapshot(state, task, result);
  }
  return result;
}

/**
 * 在会话内跑一轮任务。同一会话的调用排队串行执行，不同会话互不阻塞。
 * 参数错误以 HostApiError 拒绝；运行期异常收敛为 status='error' 的返回值。
 */
export async function runTask(
  sessionId: string,
  task: string,
  options: RunTaskOptions = {},
): Promise<HostTaskResult> {
  const state = requireSession(sessionId);
  const text = typeof task === 'string' ? task.trim() : '';
  if (!text) {
    throw new HostApiError('EMPTY_TASK', '任务描述不能为空');
  }
  if (options === null || typeof options !== 'object') {
    throw new HostApiError('INVALID_OPTIONS', 'runTask 的 options 必须是对象');
  }
  if (options.maxSteps !== undefined && (!Number.isInteger(options.maxSteps) || options.maxSteps <= 0)) {
    throw new HostApiError('INVALID_OPTIONS', `maxSteps 必须是正整数（收到 ${String(options.maxSteps)}）`);
  }

  const turn = state.turns + 1;
  state.turns = turn;

  // 队列不因上一轮失败而断链：then 的两个分支都继续跑本轮。
  const run = state.queue.then(
    () => executeTurn(state, turn, text, options),
    () => executeTurn(state, turn, text, options),
  );
  state.queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 请求取消当前运行；没有运行中的任务（或已请求过）返回 false。 */
export function cancel(sessionId: string): boolean {
  const state = sessions.get(sessionId);
  if (!state || !state.running || state.cancelRequested) return false;
  state.cancelRequested = true;
  // 等审批的轮次也必须在取消时解开，否则 runTask 会一直悬挂。
  state.approval?.cancelAll('任务已取消');
  return true;
}

/** 取消并关闭会话；不存在或已关闭返回 false。关闭后该会话的订阅不再收到事件。 */
/**
 * 关闭会话。
 *
 * purge 决定要不要连磁盘会话文件一起删：
 * - 默认 false = 只关内存会话，文件保留。这是「关闭」的语义（稍后可续），
 *   也是持久化测试依赖的行为（关闭后仍能读回历史）。
 * - true = 用户明确「删除会话」，内存与磁盘一起清，且不可恢复。
 * 把两者分开而不是一律删，是因为「关闭」和「删除」在用户心里是两件事，
 * 混在一起会造成「只想关掉却把历史删没了」。
 */
export function closeSession(sessionId: string, purge = false): boolean {
  const state = sessions.get(sessionId);
  if (!state) return false;
  state.cancelRequested = true;
  state.approval?.cancelAll('会话已关闭');
  state.listeners.clear();
  sessions.delete(sessionId);
  // 打墓碑：防止并发中的 run 立刻把刚删的会话重建回来。
  markDeleted(sessionId);
  /*
   * 连磁盘一起删。
   *
   * 真实缺陷：此前只删内存里的会话，<sessionsDir>/host/<id>.json 仍留在磁盘上。
   * 用户点了「删除会话」、重启后按 id 带 sessionId 请求，历史又被读回来——
   * 等于「删了但没删干净」。删除语义必须是不可逆的，否则用户不敢用它清理敏感内容。
   * 用同步删除：closeSession 是同步 API，必须在返回前完成，不能让调用方拿到
   * 「已删除」却还有文件残留。删不掉只警告（文件被占用不该让关闭失败）。
   */
  if (purge && state.storePath) {
    try {
      unlinkSync(state.storePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code !== 'ENOENT') {
        console.warn('[session] 删除会话文件失败：' + state.storePath + '：' + String(error));
      }
    }
  }
  return true;
}
