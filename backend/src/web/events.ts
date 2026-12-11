import type http from 'node:http';
import { createEventRecorder, type EventRecorder } from '../events/recorder';
import {
  EventStoreError,
  type EventSessionSummary,
  type EventStore,
  normalizeLimit,
} from '../events/types';

/**
 * Web 层事件日志：运行绑定 + 三个只读/分叉端点。
 *
 * 端点（全部在既有 /api 前缀下，不新增工具、不改 /api/run 的载荷）：
 * - GET  /api/events?sessionId=&runId=&afterId=&upToId=&limit=  时间线回放（按 id 升序）
 * - GET  /api/events/sessions                                   会话摘要清单
 * - POST /api/events/fork                                       { fromSessionId, toSessionId, upToId? }
 *
 * 未注入 eventLog 时三个端点统一返回 404 EVENT_LOG_DISABLED，其余端点行为逐字不变。
 */

/** 事件端点错误：携带 HTTP 状态与稳定错误码，文案不回显真实路径。 */
export class EventRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EventRequestError';
  }
}

/** 运行绑定：把一次 runAgent 与事件日志连起来。 */
export interface EventLogOptions {
  store: EventStore;
  /** 会话 ID；默认 'web'。恢复会话时传目标会话名。 */
  sessionId?: string;
  /** 运行 ID 生成器；默认 run-<毫秒>-<序号>，测试可注入固定值。 */
  newRunId?: () => string;
  /** 注入时钟；默认 new Date()。 */
  now?: () => Date;
}

/** 一次运行的绑定结果：记录器 + 收工入口。 */
export interface RunEventBinding {
  recorder: EventRecorder;
  /** 本轮收工（异常路径由调用方在 catch 里补写 run.end）。 */
  end: (status: string, extra?: Record<string, unknown>) => Promise<void>;
}

let runCounter = 0;

/** 默认默认运行 ID：时间戳 + 进程内自增，保证同一会话内不重号。 */
export function defaultRunId(now: Date = new Date()): string {
  runCounter += 1;
  return `run-${now.getTime().toString(36)}-${runCounter.toString(36)}`;
}

/**
 * 把一次运行绑到事件日志。
 *
 * 顺序保证在内核里：runAgent({ events }) 会先 await 落库再回调 onEvent / onStep
 * （见 loop.ts 的 tapEventsLogged 与 recordStep），因此这里只交出记录器，
 * 渲染侧（SSE 推送）不需要、也不允许自己再写一遍事件。
 */
export function bindRunEvents(options: EventLogOptions): RunEventBinding {
  const sessionId = options.sessionId?.trim() || 'web';
  const runId = options.newRunId?.() ?? defaultRunId(options.now?.() ?? new Date());
  const recorder = createEventRecorder({
    store: options.store,
    sessionId,
    runId,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return {
    recorder,
    end: async (status, extra = {}) => {
      await recorder.recordEnd(status, extra);
    },
  };
}

/** 把事件存储错误映射成 HTTP 错误，其余异常原样上抛由 500 兜底。 */
export function toEventRequestError(error: unknown): unknown {
  if (error instanceof EventRequestError) return error;
  if (error instanceof EventStoreError) {
    const status = error.code === 'PAYLOAD_TOO_LARGE' ? 413 : error.code === 'FORK_TARGET_EXISTS' ? 409 : 400;
    return new EventRequestError(status, error.code, error.message);
  }
  return error;
}

/** 解析查询串里的非负整数；缺失返回 undefined，非法直接 400（不静默忽略）。 */
function parseNumberParam(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new EventRequestError(400, 'INVALID_QUERY', `${name} 必须是非负整数`);
  }
  return value;
}

/** 列表查询：GET /api/events 的查询解析（只认白名单字段）。 */
export function parseEventQuery(params: URLSearchParams): {
  sessionId?: string;
  runId?: string;
  afterId?: number;
  upToId?: number;
  limit?: number;
} {
  const sessionId = params.get('sessionId')?.trim();
  const runId = params.get('runId')?.trim();
  const afterId = parseNumberParam(params, 'afterId');
  const upToId = parseNumberParam(params, 'upToId');
  const parsedLimit = parseNumberParam(params, 'limit');
  // limit 允许缺失，但给了就必须是正整数；0 会退化成默认值，等于静默放过非法入参。
  if (parsedLimit === 0) {
    throw new EventRequestError(400, 'INVALID_QUERY', 'limit 必须是正整数');
  }
  const limit = parsedLimit === undefined ? undefined : normalizeLimit(parsedLimit);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(runId ? { runId } : {}),
    ...(afterId === undefined ? {} : { afterId }),
    ...(upToId === undefined ? {} : { upToId }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/** 分叉请求体校验：两个会话 ID 必填，upToId 只能是正整数。 */
export function parseForkBody(raw: string): { fromSessionId: string; toSessionId: string; upToId?: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    throw new EventRequestError(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new EventRequestError(400, 'INVALID_BODY', '请求体必须是对象');
  }
  const body = parsed as { fromSessionId?: unknown; toSessionId?: unknown; upToId?: unknown };
  const fromSessionId = typeof body.fromSessionId === 'string' ? body.fromSessionId.trim() : '';
  const toSessionId = typeof body.toSessionId === 'string' ? body.toSessionId.trim() : '';
  if (!fromSessionId) throw new EventRequestError(400, 'INVALID_BODY', 'fromSessionId 必须是非空字符串');
  if (!toSessionId) throw new EventRequestError(400, 'INVALID_BODY', 'toSessionId 必须是非空字符串');
  if (body.upToId !== undefined) {
    const upToId = body.upToId;
    if (typeof upToId !== 'number' || !Number.isInteger(upToId) || upToId <= 0) {
      throw new EventRequestError(400, 'INVALID_BODY', 'upToId 必须是正整数');
    }
    return { fromSessionId, toSessionId, upToId };
  }
  return { fromSessionId, toSessionId };
}

/**
 * 回放视图：把一段时间线折成「回合视图」，前端不再自己判读事件类型。
 * 只做纯函数转换，不读库、不抛错（坏行已在 parsePayload 处降级成字符串）。
 */
export interface ReplayTurn {
  runId: string;
  /** run.start 的载荷（任务与步数上限）；没有 start 事件时为空对象。 */
  task?: string;
  maxSteps?: number;
  status?: string;
  events: { id: number; type: string; at: string; payload: unknown }[];
}

/** 按 runId 聚合时间线：每个 run 一个回合，事件保持 id 升序。 */
export function groupReplayTurns(rows: { id: number; runId: string; type: string; at: string; payload: unknown }[]): ReplayTurn[] {
  const byRun = new Map<string, ReplayTurn>();
  for (const row of rows) {
    let turn = byRun.get(row.runId);
    if (!turn) {
      turn = { runId: row.runId, events: [] };
      byRun.set(row.runId, turn);
    }
    turn.events.push({ id: row.id, type: row.type, at: row.at, payload: row.payload });
    if (row.type === 'run.start' && row.payload !== null && typeof row.payload === 'object') {
      const payload = row.payload as { task?: unknown; maxSteps?: unknown };
      if (typeof payload.task === 'string') turn.task = payload.task;
      if (typeof payload.maxSteps === 'number') turn.maxSteps = payload.maxSteps;
    }
    if (row.type === 'run.end' && row.payload !== null && typeof row.payload === 'object') {
      const payload = row.payload as { status?: unknown };
      if (typeof payload.status === 'string') turn.status = payload.status;
    }
  }
  return [...byRun.values()];
}

/** 会话摘要 → 端点载荷：去掉内部字段，保持稳定形状。 */
export function toSessionsPayload(sessions: EventSessionSummary[]): EventSessionSummary[] {
  return sessions.map((session) => ({ ...session, types: [...session.types] }));
}

/** 事件端点需要的 http 辅助（与 server.ts 的 sendJson 同形状，避免循环依赖）。 */
export interface EventEndpointDeps {
  /** 事件存储；未注入时三个端点都 404 EVENT_LOG_DISABLED。 */
  store?: EventStore;
  sendJson: (res: http.ServerResponse, status: number, payload: unknown) => void;
  readBody: (req: http.IncomingMessage) => Promise<string>;
}

/** GET /api/events：时间线回放（按 id 升序）。 */
export async function handleListEvents(
  res: http.ServerResponse,
  url: URL,
  deps: EventEndpointDeps,
): Promise<void> {
  if (!deps.store) {
    deps.sendJson(res, 404, { ok: false, error: { code: 'EVENT_LOG_DISABLED', message: '事件日志未启用' } });
    return;
  }
  try {
    const query = parseEventQuery(url.searchParams);
    const events = await deps.store.list(query);
    deps.sendJson(res, 200, { ok: true, events, latestId: await deps.store.latestId() });
  } catch (error) {
    const typed = toEventRequestError(error);
    if (typed instanceof EventRequestError) {
      deps.sendJson(res, typed.status, { ok: false, error: { code: typed.code, message: typed.message } });
      return;
    }
    throw typed;
  }
}

/** GET /api/events/sessions：会话摘要清单。 */
export async function handleListEventSessions(
  res: http.ServerResponse,
  deps: EventEndpointDeps,
): Promise<void> {
  if (!deps.store) {
    deps.sendJson(res, 404, { ok: false, error: { code: 'EVENT_LOG_DISABLED', message: '事件日志未启用' } });
    return;
  }
  const sessions = toSessionsPayload(await deps.store.sessions());
  deps.sendJson(res, 200, { ok: true, sessions });
}

/** POST /api/events/fork：会话分叉。 */
export async function handleForkEvents(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: EventEndpointDeps,
): Promise<void> {
  if (!deps.store) {
    deps.sendJson(res, 404, { ok: false, error: { code: 'EVENT_LOG_DISABLED', message: '事件日志未启用' } });
    return;
  }
  try {
    const body = parseForkBody(await deps.readBody(req));
    const result = await deps.store.fork(body);
    deps.sendJson(res, 200, { ok: true, fork: result });
  } catch (error) {
    const typed = toEventRequestError(error);
    if (typed instanceof EventRequestError) {
      deps.sendJson(res, typed.status, { ok: false, error: { code: typed.code, message: typed.message } });
      return;
    }
    throw typed;
  }
}
