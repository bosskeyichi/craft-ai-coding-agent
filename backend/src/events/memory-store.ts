import { summarizeSessions } from './sqlite-store';
import {
  type AppendEventInput,
  type EventRecord,
  type EventSessionSummary,
  EventStoreError,
  type EventStore,
  type ForkEventsInput,
  type ForkEventsResult,
  type ListEventsQuery,
  assertEventType,
  assertIdentifier,
  normalizeLimit,
  serializePayload,
  toEventTimestamp,
} from './types';

/**
 * M0 内存版 EventStore：与 SQLite 版同一契约，进程内数组保存。
 *
 * 用途：
 * - 单测与不需要落盘的调用方（例如只跑一次的回放验证）；
 * - 在引入 SQLite 之前的 M0 阶段保持同一套 append / list / fork 语义，
 *   两个实现的 sessions() 共用 summarizeSessions，结果可逐字对比。
 */
export function createMemoryEventStore(options: { now?: () => Date } = {}): EventStore {
  const rows: EventRecord[] = [];
  let nextId = 1;
  let closed = false;
  const clock = options.now ?? (() => new Date());

  const assertOpen = (): void => {
    if (closed) throw new EventStoreError('INVALID_QUERY', '事件存储已关闭');
  };

  const matches = (record: EventRecord, query: ListEventsQuery): boolean => {
    if (query.sessionId !== undefined && record.sessionId !== query.sessionId) return false;
    if (query.runId !== undefined && record.runId !== query.runId) return false;
    if (query.afterId !== undefined && record.id <= query.afterId) return false;
    if (query.upToId !== undefined && record.id > query.upToId) return false;
    return true;
  };

  return {
    async append(input: AppendEventInput): Promise<EventRecord> {
      assertOpen();
      const sessionId = assertIdentifier(input.sessionId, 'sessionId');
      const runId = assertIdentifier(input.runId, 'runId');
      const type = assertEventType(input.type);
      // 与 SQLite 版一致：先在写入前校验载荷可序列化且不超限。
      serializePayload(input.payload);
      const record: EventRecord = {
        id: nextId,
        sessionId,
        runId,
        type,
        payload: input.payload,
        at: toEventTimestamp(input.at ?? clock()),
      };
      nextId += 1;
      rows.push(record);
      return { ...record };
    },

    async list(query: ListEventsQuery = {}): Promise<EventRecord[]> {
      assertOpen();
      const limit = normalizeLimit(query.limit);
      const out: EventRecord[] = [];
      for (const record of rows) {
        if (!matches(record, query)) continue;
        out.push({ ...record });
        if (out.length >= limit) break;
      }
      return out;
    },

    async fork(input: ForkEventsInput): Promise<ForkEventsResult> {
      assertOpen();
      const fromSessionId = assertIdentifier(input.fromSessionId, 'fromSessionId');
      const toSessionId = assertIdentifier(input.toSessionId, 'toSessionId');
      if (fromSessionId === toSessionId) {
        throw new EventStoreError('INVALID_EVENT', '分叉目标会话不能与源会话相同');
      }
      if (rows.some((record) => record.sessionId === toSessionId)) {
        throw new EventStoreError('FORK_TARGET_EXISTS', `目标会话已有事件，不能作为分叉目标：${toSessionId}`);
      }

      const source = rows.filter((record) => record.sessionId === fromSessionId);
      const cut = input.upToId;
      const copied = source.filter((record) => cut === undefined || record.id <= cut);
      const upToId = copied.length > 0 ? copied[copied.length - 1].id : 0;
      const markerRunId =
        input.runId ??
        (copied.length > 0
          ? copied[copied.length - 1].runId
          : source.length > 0
            ? source[source.length - 1].runId
            : `fork-${toSessionId}`);
      const at = toEventTimestamp(input.at ?? clock());

      for (const record of copied) {
        rows.push({ ...record, id: nextId, sessionId: toSessionId });
        nextId += 1;
      }
      const marker: EventRecord = {
        id: nextId,
        sessionId: toSessionId,
        runId: markerRunId,
        type: 'session.fork',
        payload: { fromSessionId, upToId, copied: copied.length },
        at,
      };
      nextId += 1;
      rows.push(marker);
      return { fromSessionId, toSessionId, copied: copied.length, upToId, marker: { ...marker } };
    },

    async latestId(): Promise<number> {
      assertOpen();
      return rows.length === 0 ? 0 : rows[rows.length - 1].id;
    },

    async sessions(): Promise<EventSessionSummary[]> {
      assertOpen();
      return summarizeSessions(rows.map((record) => ({ ...record })));
    },

    async close(): Promise<void> {
      closed = true;
    },
  };
}
