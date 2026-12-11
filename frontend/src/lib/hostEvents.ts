/**
 * 宿主事件调试的纯逻辑：字段与 4.1 的 HostEvent 同构，只做本地校验与摘要。
 * 这里不发请求、不触发运行。
 */

export const HOST_EVENT_TYPES = ['task_start', 'stream', 'step', 'task_done'] as const;

export type HostEventType = (typeof HOST_EVENT_TYPES)[number];

export interface HostEvent {
  type: HostEventType;
  sessionId: string;
  turn?: number;
  task?: string;
  maxSteps?: number;
  tools?: string[];
  event?: { type?: string; delta?: string; message?: string; call?: { name?: string } };
  step?: { index?: number; tool?: string; result?: { ok?: boolean; error?: { code?: string } } };
  result?: { status?: string; steps?: unknown[] };
}

/** 单条事件的摘要列：按类型取字段，缺字段直接说明而不是空白。 */
export function hostEventSummary(event: HostEvent): string {
  if (event.type === 'task_start') {
    return `任务：${event.task ?? '（空）'}；maxSteps=${event.maxSteps ?? '—'}；工具 ${(event.tools ?? []).length} 个`;
  }
  if (event.type === 'stream') {
    const inner = event.event ?? {};
    if (inner.type === 'text') return `text：${inner.delta ?? ''}`;
    if (inner.type === 'tool_call') return `tool_call：${inner.call?.name ?? '（缺 name）'}`;
    if (inner.type === 'done') return 'done：本轮模型输出结束';
    if (inner.type === 'error') return `error：${inner.message ?? ''}`;
    return `未知 stream 类型：${inner.type ?? '（缺 type）'}`;
  }
  if (event.type === 'step') {
    const step = event.step ?? {};
    const result = step.result ?? {};
    const verdict = result.ok ? 'ok' : (result.error?.code ?? '失败');
    return `#${String(step.index ?? '—')} ${step.tool ?? '—'} → ${verdict}`;
  }
  const done = event.result ?? {};
  return `status=${done.status ?? '—'}；步骤 ${(done.steps ?? []).length} 步`;
}

/** 失败事件的判定：stream 里包 error，或 task_done 的结果不是 completed。 */
export function hostEventBad(event: HostEvent): boolean {
  if (event.type === 'stream' && event.event?.type === 'error') return true;
  if (event.type === 'task_done' && event.result?.status !== undefined && event.result.status !== 'completed') {
    return true;
  }
  return false;
}

/** 解析并校验粘贴的事件：缺 type / sessionId 或未知 type 都定位到具体条目。 */
export function parseHostEvents(raw: string): HostEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`事件不是合法 JSON：${message}`);
  }
  if (!Array.isArray(parsed)) throw new Error('事件必须是数组（形如 [{"type":"task_start",...}]）');
  parsed.forEach((event, index) => {
    const at = `事件 ${index + 1}`;
    if (event === null || typeof event !== 'object' || Array.isArray(event)) throw new Error(`${at} 不是对象`);
    const item = event as Partial<HostEvent>;
    if (!item.type) throw new Error(`${at} 缺 type`);
    if (!HOST_EVENT_TYPES.includes(item.type)) {
      throw new Error(`${at} 的 type 不在 ${HOST_EVENT_TYPES.join(' / ')} 之内：${item.type}`);
    }
    if (!item.sessionId) throw new Error(`${at} 缺 sessionId`);
    if (item.type !== 'task_start' && item.turn === undefined) {
      throw new Error(`${at} 缺 turn（${item.type} 事件必须带轮次）`);
    }
  });
  return parsed as HostEvent[];
}
