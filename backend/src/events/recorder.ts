import type { AgentStep } from '../agent/loop';
import type { StreamEvent } from '../llm/provider';
import type { AgentEventType, EventRecord, EventStore } from './types';

/** 一次运行的绑定信息：sessionId 标识会话，runId 标识这一次运行。 */
export interface EventLogBinding {
  store: EventStore;
  sessionId: string;
  runId: string;
  /** 注入时钟（测试用）；默认 new Date()。 */
  now?: () => Date;
}

/** 事件记录器：写入 + 顺序保证。 */
export interface EventRecorder {
  readonly sessionId: string;
  readonly runId: string;
  /** 写一条事件；返回落库后的记录。 */
  append(type: AgentEventType, payload: unknown): Promise<EventRecord>;
  /** 流事件 → 事件类型与载荷；done 事件不落库（收工由 run.end 表达，避免双份结果）。 */
  recordStreamEvent(event: StreamEvent): Promise<EventRecord | undefined>;
  /** 工具步 → tool.result 事件。 */
  recordStep(step: AgentStep): Promise<EventRecord>;
  /** 本轮开始。 */
  recordStart(task: string, maxSteps: number): Promise<EventRecord>;
  /** 本轮收工（completed / max_steps / error）。 */
  recordEnd(status: string, extra?: Record<string, unknown>): Promise<EventRecord>;
}

/** 流事件到 (type, payload) 的唯一映射点：text/tool_call/error 各自成行，done 由 run.end 表达。 */
export function toStreamEventRecord(event: StreamEvent): { type: AgentEventType; payload: unknown } | undefined {
  switch (event.type) {
    case 'text':
      return event.delta ? { type: 'llm.delta', payload: { delta: event.delta } } : undefined;
    case 'tool_call':
      return {
        type: 'tool.call',
        payload: { id: event.call.id, name: event.call.name, arguments: event.call.arguments },
      };
    case 'error':
      return { type: 'error', payload: { message: event.message } };
    case 'done':
      return undefined;
  }
}

/** 工具步 → tool.result 载荷：只存可回放所需字段，不存整个 AgentStep 对象。 */
export function toStepRecord(step: AgentStep): { type: AgentEventType; payload: unknown } {
  return {
    type: 'tool.result',
    payload: {
      index: step.index,
      stage: step.stage,
      tool: step.tool,
      args: step.args,
      ok: step.result.ok,
      ...(step.result.ok
        ? { data: step.result.data }
        : { error: step.result.error }),
      text: step.result.text,
    },
  };
}

/**
 * 创建事件记录器。
 *
 * 契约（与方案 M0/M1 一致）：调用方必须先 await append 再 onEvent；
 * 这里的每个方法都返回 Promise，就是为了让「落库」成为「推送前端」的前置条件。
 */
export function createEventRecorder(binding: EventLogBinding): EventRecorder {
  const { store, sessionId, runId } = binding;
  const clock = binding.now ?? (() => new Date());

  const append = (type: AgentEventType, payload: unknown): Promise<EventRecord> =>
    store.append({ sessionId, runId, type, payload, at: clock() });

  return {
    sessionId,
    runId,
    append,
    async recordStreamEvent(event: StreamEvent): Promise<EventRecord | undefined> {
      const mapped = toStreamEventRecord(event);
      if (!mapped) return undefined;
      return append(mapped.type, mapped.payload);
    },
    async recordStep(step: AgentStep): Promise<EventRecord> {
      const mapped = toStepRecord(step);
      return append(mapped.type, mapped.payload);
    },
    async recordStart(task: string, maxSteps: number): Promise<EventRecord> {
      return append('run.start', { task, maxSteps });
    },
    async recordEnd(status: string, extra: Record<string, unknown> = {}): Promise<EventRecord> {
      return append('run.end', { status, ...extra });
    },
  };
}
