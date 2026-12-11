import type http from 'node:http';
import {
  ROUTINE_ID_PATTERN,
  RoutineRequestError,
  normalizeSchedule,
  type RoutineRecord,
  type RoutineRunStatus,
  type RoutineScheduler,
  type RoutineStore,
} from '../host/routines';

/**
 * 会话定时编排的 Web 端点（对标 Cline Desktop routines 的最小可用面）。
 *
 * 端点（全部在既有 /api 前缀下，不新增工具、不改 /api/run 载荷）：
 * - GET    /api/routines             列出全部 routine（含 nextRunAt / lastStatus）
 * - POST   /api/routines             新建（id 缺省时服务端生成）
 * - PATCH  /api/routines/:id         局部更新（enabled / schedule / task / name）
 * - DELETE /api/routines/:id         删除
 * - POST   /api/routines/:id/run     立即执行一次（忽略计划时间）
 *
 * 未注入调度器时五个端点统一返回 404 ROUTINES_DISABLED，其余端点行为逐字不变。
 */

/** 路由匹配结果：由 parseRoutineRoute 唯一决定，避免路径解析散落在 if 链里。 */
export type RoutineRoute = { kind: 'list' } | { kind: 'item'; id: string } | { kind: 'run'; id: string };

/** 把路径解析成 routine 路由；不匹配返回 null（交回主路由链）。 */
export function parseRoutineRoute(pathname: string): RoutineRoute | null {
  if (pathname === '/api/routines') return { kind: 'list' };
  const prefix = '/api/routines/';
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (rest.endsWith('/run')) {
    const id = rest.slice(0, -'/run'.length);
    return id && ROUTINE_ID_PATTERN.test(id) ? { kind: 'run', id } : null;
  }
  return rest && ROUTINE_ID_PATTERN.test(rest) ? { kind: 'item', id: rest } : null;
}

/** 请求体 → JSON 对象；空体、非法 JSON、非对象一律 400。 */
function parseObjectBody(raw: string): Record<string, unknown> {
  const text = raw.trim();
  if (!text) {
    throw new RoutineRequestError(400, 'INVALID_JSON', '请求体为空，需要 JSON 对象');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RoutineRequestError(
      400,
      'INVALID_JSON',
      '请求体不是合法 JSON：' + (error instanceof Error ? error.message : String(error)),
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RoutineRequestError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new RoutineRequestError(400, 'INVALID_ARGS', key + ' 必须是非空字符串');
  }
  return value.trim();
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new RoutineRequestError(400, 'INVALID_ARGS', key + ' 必须是字符串');
  }
  return value;
}

function optionalBool(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new RoutineRequestError(400, 'INVALID_ARGS', key + ' 必须是布尔值');
  }
  return value;
}

/** 校验 routine ID：非法直接 400，避免用未校验字符串去查存储。 */
export function assertRoutineId(id: string): string {
  if (!ROUTINE_ID_PATTERN.test(id)) {
    throw new RoutineRequestError(400, 'INVALID_ROUTINE_ID', 'routine id 只能由字母数字与 . _ - 组成');
  }
  return id;
}

/** 新建请求体 → RoutineRecord（id / 时间戳由调用方补）。 */
export interface RoutineCreateBody {
  id?: string;
  name: string;
  task: string;
  schedule: ReturnType<typeof normalizeSchedule>;
  enabled?: boolean;
}

export function parseCreateBody(raw: string): RoutineCreateBody {
  const body = parseObjectBody(raw);
  const id = optionalString(body, 'id');
  if (id !== undefined) assertRoutineId(id);
  return {
    ...(id === undefined ? {} : { id }),
    name: requireString(body, 'name'),
    task: requireString(body, 'task'),
    schedule: normalizeSchedule(body.schedule),
    ...(optionalBool(body, 'enabled') === undefined ? {} : { enabled: optionalBool(body, 'enabled')! }),
  };
}

/** 局部更新请求体：只接受白名单字段，未给出的保持原值。 */
export interface RoutinePatchBody {
  name?: string;
  task?: string;
  schedule?: ReturnType<typeof normalizeSchedule>;
  enabled?: boolean;
}

export function parsePatchBody(raw: string): RoutinePatchBody {
  const body = parseObjectBody(raw);
  const patch: RoutinePatchBody = {};
  if (body.name !== undefined) patch.name = requireString(body, 'name');
  if (body.task !== undefined) patch.task = requireString(body, 'task');
  if (body.schedule !== undefined) patch.schedule = normalizeSchedule(body.schedule);
  const enabled = optionalBool(body, 'enabled');
  if (enabled !== undefined) patch.enabled = enabled;
  if (Object.keys(patch).length === 0) {
    throw new RoutineRequestError(400, 'INVALID_ARGS', '至少需要 name / task / schedule / enabled 之一');
  }
  return patch;
}

/** 对外视图：只暴露调度所需的字段，不含文件路径。 */
export interface RoutineView {
  id: string;
  name: string;
  task: string;
  schedule: RoutineRecord['schedule'];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: RoutineRunStatus;
  lastError?: string;
}

export function toRoutineView(record: RoutineRecord): RoutineView {
  return {
    id: record.id,
    name: record.name,
    task: record.task,
    schedule: record.schedule,
    enabled: record.enabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.nextRunAt === undefined ? {} : { nextRunAt: record.nextRunAt }),
    ...(record.lastRunAt === undefined ? {} : { lastRunAt: record.lastRunAt }),
    ...(record.lastStatus === undefined ? {} : { lastStatus: record.lastStatus }),
    ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
  };
}

/** 生成 routine ID：时间戳 + 序号，保证同一进程内不重号且可读。 */
let routineSeq = 0;
export function defaultRoutineId(now: Date = new Date()): string {
  routineSeq += 1;
  return `routine-${now.getTime().toString(36)}-${routineSeq.toString(36)}`;
}

export { RoutineRequestError };

export interface RoutineDeps {
  store?: RoutineStore;
  scheduler?: RoutineScheduler;
  sendJson: (res: http.ServerResponse, status: number, payload: unknown) => void;
  readBody: (req: http.IncomingMessage) => Promise<string>;
}

/** 端点统一错误出口：稳定错误码 + 不回显绝对路径。 */
export function sendRoutineError(res: http.ServerResponse, error: unknown, sendJson: RoutineDeps['sendJson']): void {
  if (error instanceof RoutineRequestError) {
    sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { ok: false, error: { code: 'ROUTINE_ERROR', message } });
}

/** 未注入依赖时的统一 404（与 /api/events 的 EVENT_LOG_DISABLED 同一套约定）。 */
export function routinesDisabled(res: http.ServerResponse, sendJson: RoutineDeps['sendJson']): void {
  sendJson(res, 404, {
    ok: false,
    error: { code: 'ROUTINES_DISABLED', message: '未启用会话定时：createWebServer 需要注入 routines' },
  });
}
