/**
 * Web 层可观测性：进程内只读计数 + 错误响应归一化。
 *
 * 边界：
 * - 只读：计数只增不改业务状态，不影响 run.status / steps / trace / verification；
 * - 不改内核契约：AgentRun、WebRunPayload、SSE 六种帧的字段一律不变，计数只出现在 /api/health；
 * - 不落盘、不读环境变量、不新增工具：进程重启即清零，七工具仍来自 defaultTools。
 */

/** 运行结局：与内核 AgentRun['status'] 同源，不另立状态模型。 */
export type RunOutcome = 'completed' | 'max_steps' | 'limit_reached';

/** 健康检查里的运行计数：互斥，便于对账。 */
export interface RunCounters {
  /** 进入 runWebTask / runWebTaskStream 的次数（含进行中）。 */
  total: number;
  /** runAgent 返回 status='completed' 的次数。 */
  completed: number;
  /** runAgent 返回 status='max_steps' 的次数（内核正常返回，不算失败）。 */
  max_steps: number;
  /** 运行期抛错的次数（HTTP 层对应 500 RUN_FAILED 或 SSE error 帧）。 */
  failed: number;
  /** 当前在跑的次数。 */
  running: number;
}

/** /api/health 增加的可观测字段。 */
export interface ObservabilitySnapshot {
  /** 服务实例启动至今的毫秒数。 */
  uptime_ms: number;
  runs: RunCounters;
}

export interface ObservabilityOptions {
  /** 注入时钟（默认 Date.now），便于测试 uptime。 */
  now?: () => number;
}

export interface Observability {
  /** 一次运行开始：total +1。 */
  beginRun(): void;
  /** 一次运行正常收工：按内核状态累计 completed / max_steps。 */
  endRun(outcome: RunOutcome): void;
  /** 一次运行抛错：failed +1（不做结局分类，避免与正常收工重复计数）。 */
  failRun(): void;
  /** 只读快照：每次返回新对象，调用方改不动内部计数。 */
  snapshot(): ObservabilitySnapshot;
}

/** 默认错误码：错误响应缺 code 时兜底，客户端永远有稳定分支可依赖。 */
export const FALLBACK_ERROR_CODE = 'INTERNAL_ERROR';

/** 归一化后的错误信封：与 sendJson 的既有序号一致。 */
export interface NormalizedErrorEnvelope {
  ok: false;
  error: { code: string; message: string };
}

/** 按实例创建一套计数；每个 Web 服务实例一份，测试互不串味。 */
export function createObservability(options: ObservabilityOptions = {}): Observability {
  const now = options.now ?? Date.now;
  const startedAt = now();
  let total = 0;
  let completed = 0;
  let maxSteps = 0;
  let failed = 0;

  return {
    beginRun() {
      total += 1;
    },
    endRun(outcome) {
      if (outcome === 'completed') completed += 1;
      else maxSteps += 1;
    },
    failRun() {
      failed += 1;
    },
    snapshot() {
      const settled = completed + maxSteps + failed;
      return {
        uptime_ms: Math.max(0, now() - startedAt),
        runs: {
          total,
          completed,
          max_steps: maxSteps,
          failed,
          running: Math.max(0, total - settled),
        },
      };
    },
  };
}

/**
 * 错误响应归一化：只处理 `{ ok: false }` 的信封，其余载荷原样返回。
 * - 缺 error 对象 → 补 `{ code: INTERNAL_ERROR, message }`；
 * - code 非字符串或全空白 → INTERNAL_ERROR；
 * - message 非字符串或全空白 → 按 code 生成可操作文案。
 */
export function normalizeErrorPayload(payload: unknown): unknown {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const candidate = payload as { ok?: unknown; error?: unknown };
  if (candidate.ok !== false) return payload;

  const raw = candidate.error;
  const source: Record<string, unknown> =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawCode = source.code;
  const code =
    typeof rawCode === 'string' && rawCode.trim() ? rawCode : FALLBACK_ERROR_CODE;
  const rawMessage = source.message;
  const message =
    typeof rawMessage === 'string' && rawMessage.trim() ? rawMessage : `请求失败：${code}`;

  const envelope: NormalizedErrorEnvelope = { ok: false, error: { code, message } };
  return envelope;
}
