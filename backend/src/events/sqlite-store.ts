import fs from 'node:fs';
import path from 'node:path';
// better-sqlite3 是**可选依赖**：改用运行期 require，装不上时只影响事件日志，
// 不在模块顶层把整个后端拖垮（顶层 import 会让 CLI 启动即崩）。
import { createRequire } from 'node:module';

const requireNative = createRequire(import.meta.url);
import { and, asc, desc, eq, gt, lte } from 'drizzle-orm';
// drizzle 的 better-sqlite3 子路径同样会 import 原生模块 —— 必须也是运行期加载，
// 否则 better-sqlite3 缺失时这行就在顶层把整个后端拖垮（问题记录：干净环境起不来）。
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { applyEventsSchema, eventsTable } from './schema';
import {
  type AgentEventType,
  type AppendEventInput,
  type EventRecord,
  type EventSessionSummary,
  type EventStore,
  EventStoreError,
  type ForkEventsInput,
  type ForkEventsResult,
  type ListEventsQuery,
  assertEventType,
  assertIdentifier,
  normalizeLimit,
  parsePayload,
  serializePayload,
  toEventTimestamp,
} from './types';

/** SQLite 事件存储选项。 */
export interface SqliteEventStoreOptions {
  /** 数据库文件路径；':memory:' 表示纯内存库（测试与一次性回放可用）。 */
  file: string;
  /** 注入时钟（测试用）；默认 new Date()。 */
  now?: () => Date;
}

/** 建库目录（父目录不存在则递归建）；:memory: 跳过。 */
function ensureDir(file: string): void {
  if (file === ':memory:') return;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
}

type EventRow = typeof eventsTable.$inferSelect;

function toRecord(row: EventRow): EventRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    runId: row.runId,
    type: row.type as AgentEventType,
    payload: parsePayload(row.payloadJson),
    at: row.at,
  };
}

/**
 * M1 SQLite 版 EventStore：better-sqlite3 + drizzle-orm。
 *
 * 关键约束：
 * - append-only：DDL 挂了 BEFORE UPDATE / BEFORE DELETE 触发器，任何改写都在数据库层被拒；
 * - 同步驱动 + 异步接口：better-sqlite3 是同步 API，这里统一包成 Promise，
 *   调用方仍然「先 await append 再 onEvent」，「已持久化」是「已渲染」的前置条件；
 * - 不改变既有契约：只新增可注入的存储，未注入时内核与 Web 层行为逐字不变。
 */
export function createSqliteEventStore(options: SqliteEventStoreOptions): EventStore {
  ensureDir(options.file);
  let DatabaseCtor: typeof import('better-sqlite3');
  try {
    DatabaseCtor = requireNative('better-sqlite3') as typeof import('better-sqlite3');
  } catch {
    throw new EventStoreError(
      'SQLITE_UNAVAILABLE',
      '事件日志需要 better-sqlite3（可选依赖，当前未安装）；其余功能不受影响，去掉 --events 即可',
    );
  }
  const sqlite = new DatabaseCtor(options.file);
  // WAL 让并发读不阻塞写；:memory: 不支持 WAL，失败即保持默认日志模式。
  try {
    sqlite.pragma('journal_mode = WAL');
  } catch {
    // 内存库或只读介质：忽略。
  }
  applyEventsSchema(sqlite);
  let drizzleFactory: typeof import('drizzle-orm/better-sqlite3').drizzle;
  try {
    drizzleFactory = requireNative('drizzle-orm/better-sqlite3').drizzle;
  } catch {
    throw new EventStoreError(
      'SQLITE_UNAVAILABLE',
      '事件日志需要 better-sqlite3（可选依赖，当前未安装）；其余功能不受影响，去掉 --events 即可',
    );
  }
  const db: BetterSQLite3Database = drizzleFactory(sqlite);
  const clock = options.now ?? (() => new Date());
  let closed = false;

  const assertOpen = (): void => {
    if (closed) throw new EventStoreError('INVALID_QUERY', '事件存储已关闭');
  };

  /** 同步插入（fork 复用同一路径，避免重复序列化）。 */
  const insertRow = (row: {
    sessionId: string;
    runId: string;
    type: AgentEventType;
    payloadJson: string;
    at: string;
  }): EventRecord => {
    const saved = db.insert(eventsTable).values(row).returning().all()[0];
    if (!saved) throw new EventStoreError('INVALID_EVENT', '事件写入后未能读回');
    return toRecord(saved);
  };

  const store: EventStore = {
    async append(input: AppendEventInput): Promise<EventRecord> {
      assertOpen();
      const sessionId = assertIdentifier(input.sessionId, 'sessionId');
      const runId = assertIdentifier(input.runId, 'runId');
      const type = assertEventType(input.type);
      const payloadJson = serializePayload(input.payload);
      const at = toEventTimestamp(input.at ?? clock());
      try {
        return insertRow({ sessionId, runId, type, payloadJson, at });
      } catch (error) {
        if (error instanceof EventStoreError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new EventStoreError('INVALID_EVENT', `事件写入失败：${message}`);
      }
    },

    async list(query: ListEventsQuery = {}): Promise<EventRecord[]> {
      assertOpen();
      const limit = normalizeLimit(query.limit);
      const filters = [];
      if (query.sessionId !== undefined) filters.push(eq(eventsTable.sessionId, query.sessionId));
      if (query.runId !== undefined) filters.push(eq(eventsTable.runId, query.runId));
      if (query.afterId !== undefined) filters.push(gt(eventsTable.id, query.afterId));
      if (query.upToId !== undefined) filters.push(lte(eventsTable.id, query.upToId));
      const base = db.select().from(eventsTable);
      const rows = (filters.length > 0 ? base.where(and(...filters)) : base)
        .orderBy(asc(eventsTable.id))
        .limit(limit)
        .all();
      return rows.map(toRecord);
    },

    async fork(input: ForkEventsInput): Promise<ForkEventsResult> {
      assertOpen();
      const fromSessionId = assertIdentifier(input.fromSessionId, 'fromSessionId');
      const toSessionId = assertIdentifier(input.toSessionId, 'toSessionId');
      if (fromSessionId === toSessionId) {
        throw new EventStoreError('INVALID_EVENT', '分叉目标会话不能与源会话相同');
      }
      const existing = db
        .select({ id: eventsTable.id })
        .from(eventsTable)
        .where(eq(eventsTable.sessionId, toSessionId))
        .limit(1)
        .all();
      if (existing.length > 0) {
        throw new EventStoreError('FORK_TARGET_EXISTS', `目标会话已有事件，不能作为分叉目标：${toSessionId}`);
      }

      const source = db
        .select()
        .from(eventsTable)
        .where(eq(eventsTable.sessionId, fromSessionId))
        .orderBy(asc(eventsTable.id))
        .all();
      const cut = input.upToId;
      const copied = source.filter((row) => cut === undefined || row.id <= cut);
      const upToId = copied.length > 0 ? copied[copied.length - 1].id : 0;
      const markerRunId =
        input.runId ??
        (copied.length > 0
          ? copied[copied.length - 1].runId
          : source.length > 0
            ? source[source.length - 1].runId
            : `fork-${toSessionId}`);
      const at = toEventTimestamp(input.at ?? clock());

      // 复制 + 标记同一事务：要么整段分叉落库，要么一条都不落。
      const runFork = sqlite.transaction((): EventRecord => {
        for (const row of copied) {
          insertRow({
            sessionId: toSessionId,
            runId: row.runId,
            type: row.type as AgentEventType,
            payloadJson: row.payloadJson,
            at: row.at,
          });
        }
        return insertRow({
          sessionId: toSessionId,
          runId: markerRunId,
          type: 'session.fork',
          payloadJson: serializePayload({ fromSessionId, upToId, copied: copied.length }),
          at,
        });
      });

      try {
        const marker = runFork();
        return { fromSessionId, toSessionId, copied: copied.length, upToId, marker };
      } catch (error) {
        if (error instanceof EventStoreError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new EventStoreError('INVALID_EVENT', `会话分叉失败：${message}`);
      }
    },

    async latestId(): Promise<number> {
      assertOpen();
      const row = db
        .select({ id: eventsTable.id })
        .from(eventsTable)
        .orderBy(desc(eventsTable.id))
        .limit(1)
        .all()[0];
      return row?.id ?? 0;
    },

    async sessions(): Promise<EventSessionSummary[]> {
      assertOpen();
      const rows = db
        .select()
        .from(eventsTable)
        .orderBy(asc(eventsTable.id))
        .all();
      return summarizeSessions(rows.map(toRecord));
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      sqlite.close();
    },
  };

  return store;
}

/**
 * 会话摘要的纯函数实现：内存版与 SQLite 版共用同一套分组规则，
 * 因此两种实现的 sessions() 结果可以逐字对比。
 */
export function summarizeSessions(records: EventRecord[]): EventSessionSummary[] {
  const bySession = new Map<string, EventSessionSummary & { runs: Set<string> }>();
  for (const record of records) {
    const current = bySession.get(record.sessionId);
    if (current) {
      current.eventCount += 1;
      current.lastAt = record.at;
      current.runs.add(record.runId);
      if (!current.types.includes(record.type)) current.types.push(record.type);
      continue;
    }
    bySession.set(record.sessionId, {
      sessionId: record.sessionId,
      eventCount: 1,
      runCount: 0,
      firstAt: record.at,
      lastAt: record.at,
      types: [record.type],
      runs: new Set([record.runId]),
    });
  }
  return [...bySession.values()]
    .map(({ runs, ...rest }) => ({ ...rest, runCount: runs.size }))
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : b.sessionId.localeCompare(a.sessionId)));
}

/**
 * 只读打开一个已有事件库（回放 / 分叉预览用）：文件不存在直接报错，不静默创建空库。
 * 注意：这里仍会执行幂等建表，保证旧库缺索引时能补齐；不存在文件的情况已被前置拦截。
 */
export function openEventLogForRead(file: string): EventStore {
  if (file !== ':memory:' && !fs.existsSync(path.resolve(file))) {
    throw new EventStoreError('INVALID_QUERY', `事件库不存在：${file}`);
  }
  return createSqliteEventStore({ file });
}
