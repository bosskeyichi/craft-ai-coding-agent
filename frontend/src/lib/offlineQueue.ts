/**
 * 离线操作队列：断网或请求失败时把操作按顺序入队并落盘，
 * 恢复在线后由调用方按入队顺序逐条重放；任一条失败即停止，余下保留等待下次重试。
 * 只做纯数据与顺序控制，具体请求由调用方注入的处理器执行，本文件不拼任何 URL。
 */

const QUEUE_KEY = 'coding-agent-offline-queue-v1';
const MAX_OPS = 50;

/** 一条待重放的操作：payload 由调用方解释，队列只保证顺序与完整性。 */
export interface OfflineOp {
  id: string;
  /** 操作种类（如 run / terminal / edit），用于重放时选择处理器分支。 */
  kind: string;
  /** 给人看的短标签，重放提示里直接引用。 */
  label: string;
  payload: unknown;
  /** 入队时间（ISO），用于展示与排错。 */
  enqueuedAt: string;
  /** 已尝试重放次数；成功一次即出队，失败累加。 */
  attempts: number;
}

export interface ReplayResult {
  /** 成功重放的条数。 */
  done: number;
  /** 失败条数：最多 1，失败即停，余下全部留在队列里。 */
  failed: number;
  /** 剩余未重放的操作（保持原顺序）。 */
  remaining: OfflineOp[];
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isOp(value: unknown): value is OfflineOp {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<OfflineOp>;
  return typeof candidate.id === 'string'
    && typeof candidate.kind === 'string'
    && typeof candidate.enqueuedAt === 'string';
}

/** 读取队列：坏数据整体丢弃，返回空队列而不是抛错。 */
export function loadOfflineQueue(): OfflineOp[] {
  const storage = safeStorage();
  if (!storage) return [];
  const raw = storage.getItem(QUEUE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isOp).map((op) => ({
      id: op.id,
      kind: op.kind,
      label: typeof op.label === 'string' ? op.label : op.kind,
      payload: op.payload,
      enqueuedAt: op.enqueuedAt,
      attempts: typeof op.attempts === 'number' && op.attempts >= 0 ? Math.floor(op.attempts) : 0,
    }));
  } catch {
    try { storage.removeItem(QUEUE_KEY); } catch { /* 忽略 */ }
    return [];
  }
}

/** 写入队列：最多保留最近 MAX_OPS 条，写入失败静默（队列退化为内存态）。 */
export function saveOfflineQueue(ops: OfflineOp[]): void {
  const storage = safeStorage();
  if (!storage) return;
  const trimmed = ops.slice(-MAX_OPS);
  try {
    storage.setItem(QUEUE_KEY, JSON.stringify(trimmed));
  } catch {
    // 容量超限等写入失败：不阻塞界面。
  }
}

/** 入队一条操作：返回新的队尾项，交给调用方做提示。 */
export function enqueueOfflineOp(kind: string, label: string, payload: unknown, at: Date = new Date()): OfflineOp {
  const op: OfflineOp = {
    id: kind + '-' + at.getTime() + '-' + Math.random().toString(36).slice(2, 8),
    kind,
    label,
    payload,
    enqueuedAt: at.toISOString(),
    attempts: 0,
  };
  saveOfflineQueue([...loadOfflineQueue(), op]);
  return op;
}

/** 清空队列：由「清除本地缓存」与重放成功后的收尾调用。 */
export function clearOfflineQueue(): void {
  const storage = safeStorage();
  if (!storage) return;
  try { storage.removeItem(QUEUE_KEY); } catch { /* 忽略 */ }
}

/**
 * 按顺序重放：逐条 await 处理器，全部成功才出队。
 * 某条抛错即停止，该条与余下操作原样写回队列（attempts +1），保证下次重试不再丢序。
 */
export async function replayOfflineQueue(
  handler: (op: OfflineOp) => Promise<void>,
  ops: OfflineOp[] = loadOfflineQueue(),
): Promise<ReplayResult> {
  let done = 0;
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    try {
      await handler(op);
      done += 1;
    } catch {
      const rest = ops.slice(index).map((item, offset) => (
        offset === 0 ? { ...item, attempts: item.attempts + 1 } : item
      ));
      saveOfflineQueue(rest);
      return { done, failed: 1, remaining: rest };
    }
  }
  if (ops.length > 0) saveOfflineQueue([]);
  return { done, failed: 0, remaining: [] };
}

/** 重放提示文案：条数与下一步都写清楚，避免只说「失败」。 */
export function replaySummary(result: ReplayResult): string {
  if (result.failed === 0) {
    return result.done === 0 ? '离线队列为空，无需重放' : '离线队列已重放 ' + result.done + ' 条';
  }
  const head = result.done > 0 ? '重放 ' + result.done + ' 条后停止' : '重放未开始';
  return head + '：第 ' + (result.done + 1) + ' 条失败，余下 ' + result.remaining.length + ' 条留在队列；检查服务端后重试';
}
