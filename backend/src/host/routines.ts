import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../workspace/atomic-write';
import { resolveInside } from '../workspace/safe-path';

/**
 * 会话定时编排（对标 Cline Desktop 的 routines）：**只做进程内 Node 定时器 + 持久化配置**。
 *
 * 边界（与 docs/技术方案.md 6.8 一致）：
 * - 不引入 OS 级 cron / systemd timer / 任务队列：进程退出即停止调度；
 * - 不新增工具：每条 routine 执行时仍走同一个 runAgent + 七工具；
 * - 配置落盘是唯一持久化：JSON 文件（工作区相对路径），原子写入，路径越界直接拒绝；
 * - 调度器可注入时钟与计时器，测试不依赖真实等待。
 */

/** 定时规则：只支持两种，够用且可解释。 */
export type RoutineSchedule =
  | { kind: 'interval'; every_minutes: number }
  | { kind: 'daily'; at: string; weekdays?: number[] };

/** 一次执行的结局：与 AgentRun 的状态同源，另加调度层自己的 failed / skipped。 */
export type RoutineRunStatus = 'completed' | 'max_steps' | 'limit_reached' | 'failed' | 'skipped';

/** 一条 routine 的持久化记录。 */
export interface RoutineRecord {
  id: string;
  name: string;
  task: string;
  schedule: RoutineSchedule;
  enabled: boolean;
  /** 单次执行步数上限；缺省沿用 Web 服务的 maxSteps。 */
  maxSteps?: number;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  lastStatus?: RoutineRunStatus;
  lastError?: string;
  /** 下一次计划触发时刻；由调度器刷新，便于界面直接展示。 */
  nextRunAt?: string;
}

/** 请求体错误：携带 HTTP 状态与稳定错误码，文案不回显真实路径。 */
export class RoutineRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RoutineRequestError';
  }
}

export const ROUTINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 每天/每周的 HH:MM 规范。 */
export const ROUTINE_AT_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 间隔下限 1 分钟：避免配置成秒级把内核打满。 */
export const MIN_INTERVAL_MINUTES = 1;
/** 间隔上限 7 天：超过这个量级应该用 daily。 */
export const MAX_INTERVAL_MINUTES = 7 * 24 * 60;

function toIso(date: Date): string {
  return date.toISOString();
}

/** 解析 HH:MM 为当日分钟数；非法返回 null。 */
export function parseAt(at: string): number | null {
  const match = ROUTINE_AT_PATTERN.exec(at);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 校验并归一化定时规则；不合法直接抛 RoutineRequestError（400）。 */
export function normalizeSchedule(raw: unknown): RoutineSchedule {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RoutineRequestError(400, 'INVALID_SCHEDULE', 'schedule 必须是对象');
  }
  const candidate = raw as Record<string, unknown>;
  const kind = candidate.kind;
  if (kind === 'interval') {
    const minutes = candidate.every_minutes;
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || !Number.isInteger(minutes)) {
      throw new RoutineRequestError(400, 'INVALID_SCHEDULE', 'interval 需要整数 every_minutes');
    }
    if (minutes < MIN_INTERVAL_MINUTES || minutes > MAX_INTERVAL_MINUTES) {
      throw new RoutineRequestError(
        400,
        'INVALID_SCHEDULE',
        `every_minutes 需在 ${MIN_INTERVAL_MINUTES}–${MAX_INTERVAL_MINUTES} 之间`,
      );
    }
    return { kind: 'interval', every_minutes: minutes };
  }
  if (kind === 'daily') {
    const at = candidate.at;
    if (typeof at !== 'string' || parseAt(at) === null) {
      throw new RoutineRequestError(400, 'INVALID_SCHEDULE', 'daily 需要 HH:MM 格式的 at');
    }
    const weekdays = candidate.weekdays;
    if (weekdays === undefined) return { kind: 'daily', at };
    if (!Array.isArray(weekdays) || weekdays.length === 0) {
      throw new RoutineRequestError(400, 'INVALID_SCHEDULE', 'weekdays 必须是非空数组（1=周一 … 7=周日）');
    }
    const normalized: number[] = [];
    for (const day of weekdays) {
      if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7) {
        throw new RoutineRequestError(400, 'INVALID_SCHEDULE', 'weekdays 取值必须是 1–7 的整数');
      }
      if (!normalized.includes(day)) normalized.push(day);
    }
    normalized.sort((a, b) => a - b);
    return { kind: 'daily', at, weekdays: normalized };
  }
  throw new RoutineRequestError(400, 'INVALID_SCHEDULE', "schedule.kind 只能是 'interval' 或 'daily'");
}

/**
 * 计算严格晚于 from 的下一次触发时刻（本地时区）。
 * - interval：from + every_minutes；
 * - daily：从 from 的下一分钟起逐日搜索匹配的 HH:MM 与星期，最多 8 天。
 */
export function computeNextRun(schedule: RoutineSchedule, from: Date): Date {
  if (schedule.kind === 'interval') {
    return new Date(from.getTime() + schedule.every_minutes * 60_000);
  }
  const target = parseAt(schedule.at) ?? 0;
  const allowed = schedule.weekdays && schedule.weekdays.length > 0 ? schedule.weekdays : [1, 2, 3, 4, 5, 6, 7];
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
    const day = new Date(start.getTime());
    day.setDate(day.getDate() + dayOffset);
    const isoDay = day.getDay() === 0 ? 7 : day.getDay();
    if (!allowed.includes(isoDay)) continue;
    const candidate = new Date(day.getTime());
    candidate.setHours(Math.floor(target / 60), target % 60, 0, 0);
    if (candidate.getTime() > from.getTime()) return candidate;
  }
  // 理论上到不了这里（8 天覆盖全部星期）；保底返回一天后，避免返回过去时刻。
  return new Date(from.getTime() + 24 * 60 * 60_000);
}

/** 持久化文件形状：带版本号，便于将来迁移。 */
interface RoutineFileShape {
  version: 1;
  routines: RoutineRecord[];
}

export interface RoutineStoreOptions {
  /** 配置文件（绝对路径，必须位于 root 内）。 */
  file: string;
  /** 工作区根目录，用于越界校验。 */
  root: string;
  /** 注入时钟；默认 new Date()。 */
  now?: () => Date;
}

export interface RoutineStore {
  readonly file: string;
  list(): RoutineRecord[];
  get(id: string): RoutineRecord | undefined;
  /** 新建或整体替换一条记录；返回落盘后的记录。 */
  upsert(record: RoutineRecord): Promise<RoutineRecord>;
  /** 局部更新（id 不可改）；不存在返回 undefined。 */
  patch(id: string, changes: Partial<Omit<RoutineRecord, 'id' | 'createdAt'>>): Promise<RoutineRecord | undefined>;
  remove(id: string): Promise<boolean>;
  /** 重新从磁盘读取（多进程/手工改文件后可用）。 */
  reload(): Promise<void>;
}

/**
 * 创建 routine 存储：内存一份 + 每次变更原子落盘。
 * 文件不存在视为空清单；内容损坏直接抛错，不静默清空用户配置。
 */
export async function createRoutineStore(options: RoutineStoreOptions): Promise<RoutineStore> {
  const clock = options.now ?? (() => new Date());
  const root = path.resolve(options.root);
  const file = resolveInside(root, options.file);
  let rows: RoutineRecord[] = [];

  const load = async (): Promise<void> => {
    const raw = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (raw === null) {
      rows = [];
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`routines 配置不是合法 JSON：${path.basename(file)}`);
    }
    const shape = parsed as Partial<RoutineFileShape>;
    if (!shape || !Array.isArray(shape.routines)) {
      throw new Error(`routines 配置缺少 routines 数组：${path.basename(file)}`);
    }
    rows = shape.routines.filter((row): row is RoutineRecord =>
      Boolean(row) && typeof row === 'object' && typeof (row as RoutineRecord).id === 'string',
    );
  };

  const persist = async (): Promise<void> => {
    const shape: RoutineFileShape = { version: 1, routines: rows };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, `${JSON.stringify(shape, null, 2)}\n`, root);
  };

  await load();

  return {
    file,
    list() {
      return rows.map((row) => ({ ...row }));
    },
    get(id) {
      const hit = rows.find((row) => row.id === id);
      return hit ? { ...hit } : undefined;
    },
    async upsert(record) {
      const index = rows.findIndex((row) => row.id === record.id);
      const next: RoutineRecord = { ...record, updatedAt: toIso(clock()) };
      if (index === -1) rows.push(next);
      else rows[index] = next;
      await persist();
      return { ...next };
    },
    async patch(id, changes) {
      const index = rows.findIndex((row) => row.id === id);
      if (index === -1) return undefined;
      const next: RoutineRecord = { ...rows[index], ...changes, id, updatedAt: toIso(clock()) };
      rows[index] = next;
      await persist();
      return { ...next };
    },
    async remove(id) {
      const index = rows.findIndex((row) => row.id === id);
      if (index === -1) return false;
      rows.splice(index, 1);
      await persist();
      return true;
    },
    reload: load,
  };
}

/** 执行器：由调用方注入（Web 层用 runAgent，测试用假实现）。 */
export type RoutineRunner = (routine: RoutineRecord) => Promise<{ status: RoutineRunStatus; error?: string }>;

export interface RoutineSchedulerOptions {
  store: RoutineStore;
  runner: RoutineRunner;
  /** 注入时钟；默认 new Date()。 */
  now?: () => Date;
  /** 轮询间隔毫秒；默认 30_000。 */
  tickMs?: number;
  /** 注入定时器（测试用）；默认 setTimeout / clearTimeout。 */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** 每次执行结束的回调（日志/指标用）；抛错被吞掉。 */
  onRun?: (routine: RoutineRecord, status: RoutineRunStatus) => void;
}

export interface RoutineScheduler {
  /** 启动轮询；重复调用是幂等的。 */
  start(): void;
  /** 停止轮询；正在执行的那一次会跑完。 */
  stop(): void;
  /** 立即检查一次到期项（测试与手动「立即执行」都走这里）。 */
  tick(): Promise<void>;
  /** 手动触发一条 routine（忽略计划时间，仍记录结局）。 */
  trigger(id: string): Promise<RoutineRunStatus | undefined>;
  /** 是否正在轮询。 */
  readonly running: boolean;
}

/**
 * 创建调度器：Node 定时器 + 到期检查，**不做追赶风暴**——
 * 停机期间错过多次时，恢复后每条 routine 只补跑一次。
 */
export function createRoutineScheduler(options: RoutineSchedulerOptions): RoutineScheduler {
  const clock = options.now ?? (() => new Date());
  const tickMs = Math.max(1000, options.tickMs ?? 30_000);
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));

  let handle: unknown;
  let started = false;
  let ticking = false;
  const inFlight = new Set<string>();

  const refreshNext = async (routine: RoutineRecord): Promise<void> => {
    const base = routine.lastRunAt ? new Date(routine.lastRunAt) : new Date(routine.createdAt);
    const next = computeNextRun(routine.schedule, Number.isNaN(base.getTime()) ? clock() : base);
    await options.store.patch(routine.id, { nextRunAt: toIso(next) });
  };

  const execute = async (routine: RoutineRecord): Promise<RoutineRunStatus | undefined> => {
    if (inFlight.has(routine.id)) return 'skipped';
    inFlight.add(routine.id);
    try {
      let status: RoutineRunStatus;
      let error: string | undefined;
      try {
        const result = await options.runner(routine);
        status = result.status;
        error = result.error;
      } catch (thrown) {
        status = 'failed';
        error = thrown instanceof Error ? thrown.message : String(thrown);
      }
      const at = clock();
      await options.store.patch(routine.id, {
        lastRunAt: toIso(at),
        lastStatus: status,
        // 成功时显式清空上一次的错误，避免界面显示过期的失败原因。
        lastError: error,
      });
      const updated = options.store.get(routine.id);
      if (updated) await refreshNext(updated);
      try {
        options.onRun?.(options.store.get(routine.id) ?? routine, status);
      } catch {
        // 观察者失败不影响调度。
      }
      return status;
    } finally {
      inFlight.delete(routine.id);
    }
  };

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const now = clock();
      for (const routine of options.store.list()) {
        if (!routine.enabled) continue;
        const base = routine.lastRunAt ? new Date(routine.lastRunAt) : new Date(routine.createdAt);
        const due = computeNextRun(routine.schedule, Number.isNaN(base.getTime()) ? now : base);
        if (due.getTime() > now.getTime()) {
          if (routine.nextRunAt !== toIso(due)) {
            await options.store.patch(routine.id, { nextRunAt: toIso(due) });
          }
          continue;
        }
        await execute(routine);
      }
    } finally {
      ticking = false;
    }
  };

  const loop = (): void => {
    if (!started) return;
    handle = setTimer(() => {
      void tick().finally(() => {
        if (started) loop();
      });
    }, tickMs);
  };

  return {
    get running() {
      return started;
    },
    start() {
      if (started) return;
      started = true;
      loop();
    },
    stop() {
      started = false;
      if (handle !== undefined) {
        clearTimer(handle);
        handle = undefined;
      }
    },
    tick,
    async trigger(id) {
      const routine = options.store.get(id);
      if (!routine) return undefined;
      return execute(routine);
    },
  };
}
