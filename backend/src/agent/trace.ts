import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolResult } from '../tools/types';
import type { AgentRun, AgentStep } from './loop';

/** trace 协议版本：结构变更时递增，parseTrace 据此拒绝不认识的版本。 */
export const TRACE_VERSION = 1;

export type TraceStageCount = Record<string, number>;

/** 单步结果：成功保留 data，失败保留 error；text 一律原样保留。 */
export type TraceStepResult =
  | { ok: true; data: unknown; text: string }
  | { ok: false; error: { code: string; message: string; hint?: string }; text: string };

export interface TraceStep {
  /** 数组下标（0 基），来自 AgentStep.index；保留它是为了回放与对比的既有契约。 */
  index: number;
  /**
   * 事件序号：一次运行内从 0 单调递增。
   * 与 index 同值时表示顺序一致；前端按 seq 排序渲染，SSE 乱序到达也不会把步骤排反。
   */
  seq: number;
  /** 该步完成的时刻（ISO 8601）；同一运行内随 seq 严格递增，用于时间线与耗时展示。 */
  at: string;
  stage: string | null;
  tool: string;
  args: Record<string, unknown>;
  result: TraceStepResult;
}

export interface ToTraceStepOptions {
  /** 事件序号；默认取 step.index。 */
  seq?: number;
  /** 该步完成时刻；默认当前时间。可注入固定时间以复现。 */
  at?: Date | string | number;
}

/** 统一把时间入参转成 ISO 字符串；非法时间直接抛错，不静默降级。 */
export function toIsoTimestamp(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) {
    throw new Error(`trace 步时间戳不合法：${String(value)}`);
  }
  return date.toISOString();
}

export interface AgentTraceSummary {
  byStage: TraceStageCount;
  byTool: TraceStageCount;
  failed: number;
}

export interface AgentTrace {
  version: number;
  createdAt: string;
  task?: string;
  status: 'completed' | 'max_steps' | 'limit_reached';
  finalMessage?: string;
  stepCount: number;
  summary: AgentTraceSummary;
  steps: TraceStep[];
}

export interface BuildTraceOptions {
  /** 固定时间戳（测试用）；默认 new Date()。 */
  now?: Date | string | number;
  /** 任务描述，便于回放时知道这次跑的是什么。 */
  task?: string;
}

/** 把一条 ToolResult 转成 trace 里的可序列化形状。只读，不改原对象。 */
export function toTraceResult(result: ToolResult): TraceStepResult {
  if (result.ok) {
    return { ok: true, data: result.data, text: result.text };
  }
  return {
    ok: false,
    error: {
      code: result.error.code,
      message: result.error.message,
      ...(result.error.hint === undefined ? {} : { hint: result.error.hint }),
    },
    text: result.text,
  };
}

/**
 * 把一步 AgentStep 转成 trace 步。
 *
 * index/stage/tool/args/result 与 AgentStep 一一对应；额外的 seq/at 是派生字段
 * （序号与完成时刻），不改变 AgentStep 契约本身。seq 缺省回落 index，保证与其他入口一致。
 */
export function toTraceStep(step: AgentStep, options: ToTraceStepOptions = {}): TraceStep {
  return {
    index: step.index,
    seq: options.seq ?? step.index,
    at: toIsoTimestamp(options.at ?? new Date()),
    stage: step.stage,
    tool: step.tool,
    args: step.args,
    result: toTraceResult(step.result),
  };
}

function summarize(steps: TraceStep[]): AgentTraceSummary {
  const byStage: TraceStageCount = {};
  const byTool: TraceStageCount = {};
  let failed = 0;
  for (const step of steps) {
    const stageKey = step.stage ?? 'unknown';
    byStage[stageKey] = (byStage[stageKey] ?? 0) + 1;
    byTool[step.tool] = (byTool[step.tool] ?? 0) + 1;
    if (!step.result.ok) failed += 1;
  }
  return { byStage, byTool, failed };
}

/**
 * 运行结果 → trace（纯函数，可注入时钟；不修改 run）。
 *
 * 每步的 seq 等于数组下标，at 在 createdAt 之上按 1ms 步进，
 * 这样同一毫秒内的多步也不会出现「时间相同、顺序不可判定」的歧义。
 */
export function buildTrace(run: AgentRun, options: BuildTraceOptions = {}): AgentTrace {
  const createdAt = (options.now === undefined ? new Date() : new Date(options.now)).toISOString();
  const baseMs = Date.parse(createdAt);
  const steps = run.steps.map((step, position) =>
    toTraceStep(step, { seq: position, at: baseMs + position }),
  );
  const task = options.task ?? run.task;
  return {
    version: TRACE_VERSION,
    createdAt,
    ...(task === undefined ? {} : { task }),
    status: run.status,
    ...(run.finalMessage === undefined ? {} : { finalMessage: run.finalMessage }),
    stepCount: steps.length,
    summary: summarize(steps),
    steps,
  };
}

/** 序列化为便于人工阅读的 JSON 文本（2 空格缩进 + 结尾换行）。 */
export function serializeTrace(trace: AgentTrace): string {
  return `${JSON.stringify(trace, null, 2)}\n`;
}

/** 校验一个未知值是否像 trace；错误信息直接说明缺什么，便于评审定位。 */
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

/** 从 JSON 文本读回 trace；结构不合法时抛错，不静默降级。 */
export function parseTrace(json: string): AgentTrace {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`trace 不是合法 JSON：${message}`);
  }
  return assertTrace(parsed);
}

/** 写入 trace 文件；自动创建父目录。 */
export async function writeTraceFile(filePath: string, trace: AgentTrace): Promise<string> {
  const absolute = path.resolve(filePath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, serializeTrace(trace), 'utf8');
  return absolute;
}
