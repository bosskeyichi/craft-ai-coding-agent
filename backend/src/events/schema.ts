import type { Database as SqliteDatabase } from 'better-sqlite3';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * events 表：M0/M1 方案的 (id, session_id, run_id, type, payload_json, at)。
 *
 * 契约：
 * - id 自增主键，是时间线游标；同一 session 内严格递增。
 * - 只插入不更新：DDL 里额外挂 UPDATE / DELETE 触发器，任何改写都在数据库层被拒。
 * - payload_json 存事件原文对象，读取时反序列化回 payload。
 */
export const eventsTable = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: text('session_id').notNull(),
    runId: text('run_id').notNull(),
    type: text('type').notNull(),
    payloadJson: text('payload_json').notNull(),
    at: text('at').notNull(),
  },
  (table) => [
    index('idx_events_session_id').on(table.sessionId, table.id),
    index('idx_events_run_id').on(table.runId, table.id),
  ],
);

/**
 * 建表 DDL（含索引与 append-only 触发器）。
 * 与 drizzle schema 同源：改字段时两处一起改，applyEventsSchema 在打开库后立即执行。
 */
export const EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session_id ON events (session_id, id);
CREATE INDEX IF NOT EXISTS idx_events_run_id ON events (run_id, id);
CREATE TRIGGER IF NOT EXISTS events_append_only_update
BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events 是 append-only：禁止 UPDATE');
END;
CREATE TRIGGER IF NOT EXISTS events_append_only_delete
BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events 是 append-only：禁止 DELETE');
END;
`;

/** 幂等建表：每次打开库都执行一次，已存在则零副作用。 */
export function applyEventsSchema(sqlite: SqliteDatabase): void {
  sqlite.exec(EVENTS_DDL);
}
