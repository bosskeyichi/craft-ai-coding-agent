/**
 * Agent 事件日志：M0/M1 事件模型与 EventStore 契约。
 *
 * 边界（与 docs/技术方案.md 3.15 一致）：
 * - events 表只插入不更新（append-only），时间线回放与会话分叉都建立在这一点上；
 * - 不新增工具：事件日志是内核周边能力，五阶段七工具集合不变；
 * - 不改变 AgentRun / WebRunPayload 既有字段：事件是派生视图。
 */

/** 事件类型全量（M0 定义，M1 开始真正发出）。 */
export const AGENT_EVENT_TYPES = [
  'run.start',
  'run.end',
  'llm.delta',
  'llm.done',
  'tool.call',
  'tool.result',
  'file.change',
  'approval.request',
  'approval.decision',
  'error',
  'session.fork',
] as const;

export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number];

/** 单条事件：id 由存储自增分配，是同一 session 内严格递增的时间线游标。 */
export interface EventRecord {
  /** 自增主键；跨 session 唯一，用作回放游标。 */
  id: number;
  /** 会话 ID：同一会话的所有事件共享它，分叉会产生新会话。 */
  sessionId: string;
  /** 运行 ID：一次 runAgent 一个；恢复后新运行用新 runId。 */
  runId: string;
  type: AgentEventType;
  /** 事件载荷原文对象；落库时序列化为 payload_json。 */
  payload: unknown;
  /** 事件写入时刻（ISO 8601）。 */
  at: string;
}

/** 追加一条事件的入参；at 缺省取当前时间。 */
export interface AppendEventInput {
  sessionId: string;
  runId: string;
  type: AgentEventType;
  payload: unknown;
  at?: Date | string | number;
}

/** 列表查询条件：全部可选，缺省即「全表按 id 升序」。 */
export interface ListEventsQuery {
  sessionId?: string;
  runId?: string;
  /** 只返回 id 严格大于该值的事件（时间线分页与增量拉取）。 */
  afterId?: number;
  /** 只返回 id 小于等于该值的事件（分叉点 / 复盘某个历史时刻）。 */
  upToId?: number;
  /** 上限；缺省 1000，非法值按缺省处理。 */
  limit?: number;
}

/** 分叉入参：把源会话在某一时刻之前的事件复制到新会话。 */
export interface ForkEventsInput {
  /** 源会话 ID。 */
  fromSessionId: string;
  /** 新会话 ID；必须与源不同。 */
  toSessionId: string;
  /** 分叉点：只复制 id <= upToId 的事件；缺省复制源会话全部事件。 */
  upToId?: number;
  /** 分叉后第一条新事件发生在哪个 run；缺省沿用源会话最后一条事件的 runId。 */
  runId?: string;
  /** 分叉时刻；缺省当前时间。 */
  at?: Date | string | number;
}

/** 分叉结果：复制条数 + 新会话上写入的分叉标记事件。 */
export interface ForkEventsResult {
  fromSessionId: string;
  toSessionId: string;
  /** 被复制的事件条数。 */
  copied: number;
  /** 分叉点（源会话里被复制的最大 id）；源会话为空时为 0。 */
  upToId: number;
  /** 写在新会话上的 session.fork 标记事件。 */
  marker: EventRecord;
}

/** 会话摘要（回放 / 分叉选择器用）：只含计数与时间范围，不含载荷内容。 */
export interface EventSessionSummary {
  sessionId: string;
  eventCount: number;
  runCount: number;
  firstAt: string;
  lastAt: string;
  /** 该会话出现过的事件类型（去重后按首次出现顺序）。 */
  types: AgentEventType[];
}

/**
 * 事件存储契约：写入侧 append / fork，读取侧 list / latestId / sessions，M0 内存实现与 M1 SQLite 实现共用。
 *
 * 三个写读核心方法（append / list / fork）是方案要求的基线；latestId 与 sessions 是两个只读聚合，
 * 让恢复与回放面板不必把整张表读进内存。所有方法都是异步的：调用方必须先 await append 再 onEvent
 * （「已持久化」是「已渲染」的前置条件）。
 */
export interface EventStore {
  /** 追加一条事件；返回落库后的完整记录（含自增 id 与 at）。 */
  append(input: AppendEventInput): Promise<EventRecord>;
  /** 按条件列出事件，始终按 id 升序。 */
  list(query?: ListEventsQuery): Promise<EventRecord[]>;
  /** 会话分叉：复制源会话事件到新会话，并在新会话追加 session.fork 标记。 */
  fork(input: ForkEventsInput): Promise<ForkEventsResult>;
  /** 当前库内最大事件 id；空库返回 0。恢复与增量拉取的起点。 */
  latestId(): Promise<number>;
  /** 会话摘要清单：按最后事件时间倒序。 */
  sessions(): Promise<EventSessionSummary[]>;
  /** 释放底层资源（内存实现为空操作）；可重复调用。 */
  close(): Promise<void>;
}

/** 单条事件载荷上限：超过即拒绝，避免把整篇仓库内容塞进一行。 */
export const MAX_EVENT_PAYLOAD_BYTES = 256 * 1024;

/** 列表默认与最大条数。 */
export const DEFAULT_EVENT_LIMIT = 1000;
export const MAX_EVENT_LIMIT = 5000;

/** 事件日志错误码：HTTP 层映射与测试断言都依赖它。 */
export type EventStoreErrorCode =
  | 'INVALID_EVENT'
  | 'INVALID_QUERY'
  | 'PAYLOAD_TOO_LARGE'
  | 'FORK_TARGET_EXISTS'
  | 'APPEND_ONLY_VIOLATION'
  // better-sqlite3 是可选依赖：装不上时用这个码明确告知，而不是抛一个看不懂的 require 错误。
  | 'SQLITE_UNAVAILABLE';

/** 事件日志错误：携带稳定错误码。 */
export class EventStoreError extends Error {
  constructor(
    readonly code: EventStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EventStoreError';
  }
}

/** 类型校验：未知事件类型直接拒绝，不静默写成 error。 */
export function assertEventType(value: unknown): AgentEventType {
  if (typeof value !== 'string' || !(AGENT_EVENT_TYPES as readonly string[]).includes(value)) {
    throw new EventStoreError('INVALID_EVENT', `未知事件类型：${String(value)}`);
  }
  return value as AgentEventType;
}

/** 非空字符串校验：sessionId / runId 必填。 */
export function assertIdentifier(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) {
    throw new EventStoreError('INVALID_EVENT', `${field} 必须是非空字符串`);
  }
  return text;
}

/** 时间入参 → ISO 字符串；非法时间直接抛错，不静默降级。 */
export function toEventTimestamp(value: Date | string | number = new Date()): string {
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) {
    throw new EventStoreError('INVALID_EVENT', `事件时间戳不合法：${String(value)}`);
  }
  return date.toISOString();
}

/** 载荷序列化：JSON.stringify 失败（循环引用 / BigInt）与超限都拒绝。 */
export function serializePayload(payload: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(payload === undefined ? null : payload);
  } catch (error) {
    throw new EventStoreError(
      'INVALID_EVENT',
      `事件载荷无法序列化：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof json !== 'string') {
    throw new EventStoreError('INVALID_EVENT', '事件载荷无法序列化');
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_EVENT_PAYLOAD_BYTES) {
    throw new EventStoreError('PAYLOAD_TOO_LARGE', `事件载荷超过 ${MAX_EVENT_PAYLOAD_BYTES} 字节上限`);
  }
  return json;
}

/** 载荷反序列化：解析失败不抛错，原样返回字符串，避免坏行让整段回放失败。 */
export function parsePayload(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

/** 归一化列表上限：非整数 / 非正数退回默认值，超上限截断。 */
export function normalizeLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) return DEFAULT_EVENT_LIMIT;
  return Math.min(limit, MAX_EVENT_LIMIT);
}
