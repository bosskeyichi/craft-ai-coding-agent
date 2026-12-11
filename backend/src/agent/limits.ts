/**
 * 三重熔断：成本上限、墙钟超时、连续格式错误。
 *
 * 借鉴 SWE-agent/mini-swe-agent 的 AgentConfig（step_limit / cost_limit /
 * wall_time_limit_seconds / max_consecutive_format_errors）——它的 query() 在每次
 * 调用模型前检查这三项并抛 LimitsExceeded/TimeExceeded 中断。
 *
 * 本项目用「返回值 + status」表达中断（不用异常族），因此这里只提供纯判定函数：
 * 调用方拿到 hit 后自己决定收工方式与文案，内核行为完全可控、可测。
 *
 * 为什么需要它（实测暴露的缺口）：
 * - 只有 maxSteps 时，长任务可能持续烧云端 API 费用而无感知（本机 Ollama 为 0 价，不受影响）；
 * - 进程卡在某个慢工具上时没有墙钟兜底；
 * - 小模型可能反复输出非法 JSON，单次重试无法收敛，需要「连续 N 次」熔断。
 */

/** 熔断原因：与 trace/最终说明里的文案一一对应。 */
export type LimitReason = 'cost' | 'wall_time' | 'format_errors';

export interface LimitConfig {
  /** 成本上限（美元）。<=0 表示不限制。默认 3.0，与 mini-swe-agent 一致。 */
  costLimit: number;
  /** 墙钟上限（毫秒）。<=0 表示不限制。默认 600000（10 分钟）。 */
  wallTimeLimitMs: number;
  /** 连续格式错误上限。<=0 表示不限制。默认 3。 */
  maxConsecutiveFormatErrors: number;
}

/** 默认值：成本 3 美元、墙钟 10 分钟、连续 3 次格式错误。需求方 2026-12-06 决策。 */
export const DEFAULT_LIMITS: LimitConfig = {
  costLimit: 3.0,
  wallTimeLimitMs: 10 * 60 * 1000,
  maxConsecutiveFormatErrors: 3,
};

export interface LimitState {
  /** 已累计成本（美元）；未定价时为 0。 */
  costUsd: number;
  /** 已耗时（毫秒）。 */
  elapsedMs: number;
  /** 当前连续格式错误次数（成功一次即清零）。 */
  consecutiveFormatErrors: number;
}

export interface LimitHit {
  hit: boolean;
  reason?: LimitReason;
  /** 给用户看的中文说明，含实际值与阈值。 */
  message?: string;
}

/** 金额展示统一保留 4 位小数，避免 0.30000000000000004 这类噪声。 */
function usd(value: number): string {
  return value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

/** 毫秒转「x 分 y 秒」；不足 1 秒按秒显示。 */
function duration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? minutes + ' 分 ' + seconds + ' 秒' : seconds + ' 秒';
}

/**
 * 判定是否应熔断。顺序为「成本 → 墙钟 → 格式错误」：
 * 钱和时间的超限更紧急，先报；格式错误只在真正连续失败时才报。
 */
export function checkLimits(config: LimitConfig, state: LimitState): LimitHit {
  if (config.costLimit > 0 && state.costUsd > config.costLimit) {
    return {
      hit: true,
      reason: 'cost',
      message:
        '本轮累计花费 ' + usd(state.costUsd) + ' 美元，已超过上限 ' + usd(config.costLimit) +
        ' 美元，已停止以避免继续产生费用。可用 --cost-limit 调整上限。',
    };
  }
  if (config.wallTimeLimitMs > 0 && state.elapsedMs > config.wallTimeLimitMs) {
    return {
      hit: true,
      reason: 'wall_time',
      message:
        '本轮已运行 ' + duration(state.elapsedMs) + '，超过墙钟上限 ' + duration(config.wallTimeLimitMs) +
        '，已停止。可用 --time-limit 调整上限。',
    };
  }
  if (
    config.maxConsecutiveFormatErrors > 0 &&
    state.consecutiveFormatErrors >= config.maxConsecutiveFormatErrors
  ) {
    return {
      hit: true,
      reason: 'format_errors',
      message:
        '模型已连续 ' + state.consecutiveFormatErrors + ' 次输出无法解析的决策，判定为无法收敛，已停止。' +
        '建议换用能力更强的模型，或检查系统提示与工具 Schema 是否匹配。',
    };
  }
  return { hit: false };
}

/**
 * 把 CLI/API 传入的可选上限与默认值合并。
 * 传 0 或负数表示「显式关闭该项」，与「未传」区分开——这是有意的：
 * 有人就是想要无限步数，不能因为没传就替他兜底。
 */
export function resolveLimits(input?: Partial<LimitConfig>): LimitConfig {
  return {
    costLimit: input?.costLimit ?? DEFAULT_LIMITS.costLimit,
    wallTimeLimitMs: input?.wallTimeLimitMs ?? DEFAULT_LIMITS.wallTimeLimitMs,
    maxConsecutiveFormatErrors:
      input?.maxConsecutiveFormatErrors ?? DEFAULT_LIMITS.maxConsecutiveFormatErrors,
  };
}
