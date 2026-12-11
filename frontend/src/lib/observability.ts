/**
 * 可观测性面板的纯逻辑：把 /api/health 快照与浏览器本地缓存摊平成
 * 运行时长、运行计数、采样趋势与错误码分布。
 *
 * 边界：
 * - 只读：不发请求、不碰 DOM 与时钟 —— health 与本地缓存文本由组件传入，本文件只做纯函数；
 * - 不另立状态模型：运行结局沿用内核 AgentRun['status']（completed / max_steps）；
 * - 采样键名独立，不挤占 lib/localCache 的界面快照空间。
 */
import type { HealthResponse, HealthRunCounters } from './protocol';
import type { AgentTrace } from './trace';

/** 采样落盘键：与本地优先的界面快照分开，互不影响。 */
export const OBSERVABILITY_SAMPLES_KEY = 'coding-agent-observability-samples-v1';

/** 默认保留最近 60 条采样。 */
export const DEFAULT_MAX_SAMPLES = 60;

/** 计数没有变化时，空采样至少间隔这么久才入库，避免趋势图被同一状态刷满。 */
const IDLE_SAMPLE_MS = 60_000;

/** 计数与运行时长都几乎没动：视为同一个快照的重复采样，不重复入库。 */
const SAME_SNAPSHOT_MS = 5_000;

/** 失败步缺错误码时的兜底，与 backend/src/web/observability.ts 的 FALLBACK_ERROR_CODE 同值。 */
export const FALLBACK_ERROR_CODE = 'INTERNAL_ERROR';

/** 一条采样：某一时刻 /api/health 暴露的可观测字段。 */
export interface RunSample {
  /** 采样时刻（ISO 字符串）。 */
  at: string;
  /** 服务实例启动至今的毫秒数；进程重启会回退。 */
  uptimeMs: number;
  total: number;
  completed: number;
  maxSteps: number;
  failed: number;
  running: number;
}

/** 相邻两次采样的差值：趋势图按这个画柱。 */
export interface SampleDelta {
  at: string;
  addedTotal: number;
  addedFailed: number;
  /** 本区间跨越服务重启（uptime 回退），计数不能相减，按新实例的累计值展示。 */
  restarted: boolean;
}

/** 一个错误码的分布：次数、占失败步比例、涉及多少条运行。 */
export interface ErrorCodeBucket {
  code: string;
  count: number;
  ratio: number;
  runs: number;
}

/** 只认有限正数，其余（缺失、负数、NaN、字符串）一律按 0，面板不显示 NaN。 */
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 运行时长：按天/时/分/秒降到两级精度，避免面板里出现一长串数字。 */
export function formatUptime(ms: number): string {
  const value = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const seconds = Math.floor(value / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (days > 0) return `${days} 天 ${hours} 小时 ${minutes} 分`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分 ${String(secs).padStart(2, '0')} 秒`;
  if (minutes > 0) return `${minutes} 分 ${String(secs).padStart(2, '0')} 秒`;
  return `${secs} 秒`;
}

/** 采样时刻显示成本机时分秒；时间串坏掉时给占位符而不是 Invalid Date。 */
export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

/** 比例显示：整数不带小数，其余保留一位；null 表示还没有样本。 */
export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—';
  const percent = Math.round(ratio * 1000) / 10;
  return `${Number.isInteger(percent) ? percent.toFixed(0) : percent.toFixed(1)}%`;
}

/** 已收工次数：completed + max_steps + failed，用于核对 running。 */
export function settledRuns(runs: HealthRunCounters): number {
  return countOf(runs.completed) + countOf(runs.max_steps) + countOf(runs.failed);
}

/** 完成率 = completed / 已收工总数；一次都没收工过时返回 null，面板显示「—」。 */
export function completionRate(runs: HealthRunCounters): number | null {
  const settled = settledRuns(runs);
  if (settled === 0) return null;
  return countOf(runs.completed) / settled;
}

/** 把一次 /api/health 响应转成一条采样；字段缺失按 0，不影响已有采样。 */
export function sampleFromHealth(health: HealthResponse, at: string): RunSample {
  const runs = health.runs as Partial<HealthRunCounters> | undefined;
  return {
    at,
    uptimeMs: countOf(health.uptime_ms),
    total: countOf(runs?.total),
    completed: countOf(runs?.completed),
    maxSteps: countOf(runs?.max_steps),
    failed: countOf(runs?.failed),
    running: countOf(runs?.running),
  };
}

/** 读回本地缓存里的采样：坏 JSON 与坏条目就地丢弃，不抛错、不污染趋势。 */
export function parseSamples(raw: string | null, max: number = DEFAULT_MAX_SAMPLES): RunSample[] {
  if (typeof raw !== 'string' || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const samples: RunSample[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.at !== 'string' || row.at === '') continue;
    samples.push({
      at: row.at,
      uptimeMs: countOf(row.uptimeMs),
      total: countOf(row.total),
      completed: countOf(row.completed),
      maxSteps: countOf(row.maxSteps),
      failed: countOf(row.failed),
      running: countOf(row.running),
    });
  }
  const keep = Math.max(1, Math.floor(max));
  return samples.length > keep ? samples.slice(samples.length - keep) : samples;
}

/** 相邻采样的间隔：优先用 uptime 差（同一实例才可比），否则退回采样时刻差。 */
function gapMs(prev: RunSample, next: RunSample): number {
  if (prev.uptimeMs > 0 && next.uptimeMs > 0) return Math.abs(next.uptimeMs - prev.uptimeMs);
  const before = Date.parse(prev.at);
  const after = Date.parse(next.at);
  if (Number.isFinite(before) && Number.isFinite(after)) return Math.abs(after - before);
  return Number.POSITIVE_INFINITY;
}

function sameCounters(left: RunSample, right: RunSample): boolean {
  return (
    left.total === right.total &&
    left.completed === right.completed &&
    left.maxSteps === right.maxSteps &&
    left.failed === right.failed &&
    left.running === right.running
  );
}

/**
 * 追加一条采样并保留最近 max 条。
 * 没有变化时返回原数组（调用方据此跳过写盘），只在计数变化或距上一条够久时入库。
 */
export function appendSample(
  samples: RunSample[],
  next: RunSample,
  max: number = DEFAULT_MAX_SAMPLES,
): RunSample[] {
  const last = samples.length > 0 ? samples[samples.length - 1] : null;
  if (last) {
    const gap = gapMs(last, next);
    if (gap < SAME_SNAPSHOT_MS) return samples;
    if (sameCounters(last, next) && gap < IDLE_SAMPLE_MS) return samples;
  }
  const merged = samples.concat([next]);
  const keep = Math.max(1, Math.floor(max));
  return merged.length > keep ? merged.slice(merged.length - keep) : merged;
}

/** 采样写盘文本：与 parseSamples 一一对应。 */
export function serializeSamples(samples: RunSample[]): string {
  return JSON.stringify(samples);
}

/**
 * 相邻采样差值：趋势图每根柱代表一个区间新增的运行次数。
 * uptime 回退说明服务重启过，该区间按新实例的累计值展示并打上标记。
 */
export function sampleDeltas(samples: RunSample[]): SampleDelta[] {
  const deltas: SampleDelta[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    const current = samples[index];
    const previous = index > 0 ? samples[index - 1] : null;
    if (!previous) {
      deltas.push({ at: current.at, addedTotal: current.total, addedFailed: current.failed, restarted: false });
      continue;
    }
    const restarted = current.uptimeMs > 0 && previous.uptimeMs > 0 && current.uptimeMs < previous.uptimeMs;
    deltas.push({
      at: current.at,
      addedTotal: restarted ? current.total : Math.max(0, current.total - previous.total),
      addedFailed: restarted ? current.failed : Math.max(0, current.failed - previous.failed),
      restarted,
    });
  }
  return deltas;
}

/** 本地缓存里全部 trace 的失败步总数：错误码分布的基数。 */
export function failedStepCount(traces: AgentTrace[]): number {
  let failed = 0;
  for (const trace of traces) {
    for (const step of trace.steps) {
      if (!step.result.ok) failed += 1;
    }
  }
  return failed;
}

/**
 * 错误码分布：按失败步统计，count 降序、code 升序。
 * 失败步缺 code 时归到 INTERNAL_ERROR，与后端错误信封的兜底一致，避免出现空码行。
 */
export function errorCodeDistribution(traces: AgentTrace[]): ErrorCodeBucket[] {
  const counts = new Map<string, number>();
  const runs = new Map<string, Set<AgentTrace>>();
  let failed = 0;
  for (const trace of traces) {
    for (const step of trace.steps) {
      if (step.result.ok) continue;
      failed += 1;
      const raw = step.result.error?.code;
      const code = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : FALLBACK_ERROR_CODE;
      counts.set(code, (counts.get(code) ?? 0) + 1);
      const hit = runs.get(code);
      if (hit) hit.add(trace);
      else runs.set(code, new Set([trace]));
    }
  }
  const buckets: ErrorCodeBucket[] = [];
  for (const [code, count] of counts) {
    buckets.push({
      code,
      count,
      ratio: failed === 0 ? 0 : count / failed,
      runs: runs.get(code)?.size ?? 0,
    });
  }
  buckets.sort((left, right) => right.count - left.count || left.code.localeCompare(right.code));
  return buckets;
}
