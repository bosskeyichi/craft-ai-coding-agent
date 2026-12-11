/**
 * trace 校验：与内核 `src/agent/trace.ts` 保持同一套 schema 与错误文案。
 * 根仓 tests/frontend.test.ts 断言两侧常量一致、接受与拒绝结果一致，避免两套规则漂移。
 */

export const TRACE_VERSION = 1;

export interface TraceStepResult {
  ok: boolean;
  data?: unknown;
  text?: string;
  error?: { code: string; message: string; hint?: string };
}

export interface TraceStep {
  index: number;
  /** 事件序号（一次运行内递增）；旧 trace 没有该字段时按 index 兜底。 */
  seq?: number;
  /** 该步完成时刻（ISO 8601）；旧 trace 没有该字段时不显示时间。 */
  at?: string;
  stage: string | null;
  tool: string;
  args: Record<string, unknown>;
  result: TraceStepResult;
}

export interface AgentTrace {
  version: number;
  createdAt: string;
  task?: string;
  status: 'completed' | 'max_steps';
  finalMessage?: string;
  stepCount: number;
  summary: { byStage: Record<string, number>; byTool: Record<string, number>; failed: number };
  steps: TraceStep[];
}

/** 校验一个未知值是否像 trace；错误信息直接说明缺什么。 */
export function assertTrace(value: unknown): AgentTrace {
  if (value === null || typeof value !== 'object') {
    throw new Error('trace 不是对象');
  }
  const trace = value as Partial<AgentTrace>;
  if (trace.version !== TRACE_VERSION) {
    throw new Error(`trace.version 不受支持：${String(trace.version)}（期望 ${TRACE_VERSION}）`);
  }
  if (!Array.isArray(trace.steps)) {
    throw new Error('trace.steps 必须是数组');
  }
  if (typeof trace.status !== 'string') {
    throw new Error('trace.status 缺失');
  }
  if (trace.stepCount !== trace.steps.length) {
    throw new Error(`trace.stepCount(${String(trace.stepCount)}) 与 steps 长度(${trace.steps.length}) 不一致`);
  }
  return trace as AgentTrace;
}

/** 单步的有效序号：优先 seq，缺失时回落 index，两者都缺按 0。纯函数，便于单测。 */
export function stepOrder(step: TraceStep): number {
  if (typeof step.seq === 'number' && Number.isFinite(step.seq)) return step.seq;
  if (typeof step.index === 'number' && Number.isFinite(step.index)) return step.index;
  return 0;
}

/**
 * 按事件序号稳定排序：SSE 乱序到达或本地缓存拼接时，渲染前统一按 seq 排一次。
 * 返回新数组，不改入参；seq 相同时保持原相对顺序（稳定排序）。
 */
export function sortStepsBySeq(steps: readonly TraceStep[]): TraceStep[] {
  return steps
    .map((step, position) => ({ step, position, order: stepOrder(step) }))
    .sort((a, b) => (a.order === b.order ? a.position - b.position : a.order - b.order))
    .map((item) => item.step);
}

/** 从 JSON 文本读回 trace；结构不合法时抛错，不静默降级。 */
export function parseReplayTrace(json: string): AgentTrace {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`trace 不是合法 JSON：${message}`);
  }
  return assertTrace(parsed);
}
