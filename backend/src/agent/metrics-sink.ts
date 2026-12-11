/**
 * 内核侧指标观察点：只读回调，不改 AgentRun / AgentStep / 七工具契约。
 *
 * 边界：
 * - 纯观察：回调抛错一律由内核吞掉，绝不影响循环结果；
 * - 零依赖：不 import 任何 Web / 存储模块，宿主与 CLI 都能复用；
 * - 不落盘、不联网：这里只把「发生了什么、花了多久」交给调用方，怎么聚合由调用方决定。
 */

import type { Stage } from '../tools/types';
import type { TokenUsage } from '../llm/provider';

/** 一次 LLM 决策的观察结果。 */
export interface LlmRequestMetric {
  /** Provider 名字（LLMProvider.name），用于按模型来源分组。 */
  provider: string;
  /** 具体模型名（LLMProvider.model）；价目表按 provider+model 查单价，缺省时只按 provider 查。 */
  model?: string;
  /** 所属会话标识（Web 层注入）；用于成本按会话分解，缺省时归入 'unknown'。 */
  sessionId?: string;
  /** 循环内步序号（0 基）。 */
  step: number;
  /** 本次决策耗时（毫秒），含流式收集与容错重试。 */
  durationMs: number;
  /** token 用量；Provider 未返回 usage 时由内核估算并标 estimated=true。 */
  usage: TokenUsage;
  /** 本次是否触发了「严格 JSON 提示重试一次」。 */
  retried?: boolean;
}

/** 一次工具执行的观察结果。 */
export interface ToolRunMetric {
  tool: string;
  stage: Stage | null;
  durationMs: number;
  ok: boolean;
  /** 失败时的稳定错误码（UNKNOWN_TOOL / TOOL_CRASH / PATH_OUTSIDE_WORKSPACE 等）。 */
  errorCode?: string;
}

/**
 * 指标汇：全部方法可选，内核按存在与否决定是否记录。
 * 调用方（Web 层 metrics 注册表、宿主自定义实现）只需实现关心的几个。
 */
export interface RunMetricsSink {
  onLlmRequest?(metric: LlmRequestMetric): void;
  onToolRun?(metric: ToolRunMetric): void;
}

/** 安全调用：观察者抛错不得影响内核（与 onStep 的既有约定一致）。 */
export function safeNotify<T>(notify: ((value: T) => void) | undefined, value: T): void {
  if (!notify) return;
  try {
    notify(value);
  } catch {
    // 观察失败不影响运行结果。
  }
}
