import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { runAgent } from '../backend/src/agent/loop';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import {
  AGENT_EVENT_TYPES,
  EventStoreError,
  MAX_EVENT_PAYLOAD_BYTES,
  assertEventType,
  normalizeLimit,
  parsePayload,
  serializePayload,
  toEventTimestamp,
} from '../backend/src/events/types';
import { createMemoryEventStore } from '../backend/src/events/memory-store';
import { createSqliteEventStore, summarizeSessions } from '../backend/src/events/sqlite-store';
import { createEventRecorder, toStepRecord, toStreamEventRecord } from '../backend/src/events/recorder';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import {
  EventRequestError,
  groupReplayTurns,
  parseEventQuery,
  parseForkBody,
  toEventRequestError,
} from '../backend/src/web/events';

/**
 * SQLite append-only 事件日志验收（docs/历史未完成项总清单.md U2）。
 *
 * 覆盖五件事：
 * 1. events 表只插不更（数据库层触发器）；
 * 2. EventStore 的 append / list / fork 语义，两种实现（内存 / SQLite）结果一致；
 * 3. runAgent 的事件「先 await append 再 onEvent」顺序；
 * 4. 会话恢复 / 分叉 / 回放的读取接口（GET /api/events、/sessions、POST /fork）；
 * 5. 未注入事件日志时行为逐字不变（404 EVENT_LOG_DISABLED）。
 */

const roots: string[] = [];
const servers: WebServer[] = [];
const stores: { close(): Promise<void> }[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (stores.length > 0) {
    const store = stores.pop();
    if (store) await store.close();
  }
  await Promise.all(roots.splice(0).map((root) => cleanup(root)));
});

async function makeEventStore(): Promise<ReturnType<typeof createSqliteEventStore>> {
  const store = createSqliteEventStore({ file: ':memory:' });
  stores.push(store);
  return store;
}

async function makeFileStore(): Promise<{ store: ReturnType<typeof createSqliteEventStore>; file: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-events-'));
  roots.push(dir);
  const file = path.join(dir, 'events.db');
  const store = createSqliteEventStore({ file });
  stores.push(store);
  return { store, file };
}

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

const BLOCKED_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87]);

async function openServer(options: Parameters<typeof createWebServer>[0]): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer(options);
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('连续 8 次分配到不可用端口');
}

describe('事件日志 · 事件类型与校验纯函数', () => {
  it('事件类型集合稳定：十个模型/工具事件 + session.fork', () => {
    expect([...AGENT_EVENT_TYPES]).toEqual([
      'run.start',
      'run.end',
      'llm.delta',
      'llm.done',
      'tool.call',
      'tool.result',
      'file.change',
      'approval.request',
      'approval.decision',
      'error',
      'session.fork',
    ]);
  });

  it('未知事件类型被拒，不静默写成 error', () => {
    expect(() => assertEventType('nope')).toThrow(EventStoreError);
    expect(assertEventType('run.start')).toBe('run.start');
  });

  it('载荷序列化：正常对象可写、循环引用与超限被拒', () => {
    expect(parsePayload(serializePayload({ a: 1 }))).toEqual({ a: 1 });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => serializePayload(cyclic)).toThrow(/无法序列化/);
    expect(() => serializePayload({ big: 'x'.repeat(MAX_EVENT_PAYLOAD_BYTES + 1) })).toThrow(/上限/);
  });

  it('坏 JSON 反序列化降级成原字符串，不让整段回放失败', () => {
    expect(parsePayload('not json')).toBe('not json');
  });

  it('时间戳与列表上限归一化不静默放过非法值', () => {
    expect(toEventTimestamp(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(() => toEventTimestamp('nope')).toThrow(/不合法/);
    expect(normalizeLimit(undefined)).toBe(1000);
    expect(normalizeLimit(0)).toBe(1000);
    expect(normalizeLimit(99999)).toBe(5000);
  });
});

describe('事件日志 · SQLite append-only', () => {
  it('append 返回自增 id 与 ISO 时间，list 按 id 升序', async () => {
    const store = await makeEventStore();
    const first = await store.append({ sessionId: 's1', runId: 'r1', type: 'run.start', payload: { task: 't' }, at: 0 });
    const second = await store.append({ sessionId: 's1', runId: 'r1', type: 'run.end', payload: { status: 'completed' } });
    expect(first.id).toBe(1);
    expect(second.id).toBe(2);
    expect(first.at).toBe('1970-01-01T00:00:00.000Z');
    const rows = await store.list({ sessionId: 's1' });
    expect(rows.map((row) => row.id)).toEqual([1, 2]);
    expect(rows[0].payload).toEqual({ task: 't' });
  });

  it('数据库层拒绝 UPDATE 与 DELETE：append-only 不是口头约定', async () => {
    const { store, file } = await makeFileStore();
    await store.append({ sessionId: 's1', runId: 'r1', type: 'run.start', payload: {} });
    // 绕过 store 直接走原生驱动改表，仍必须被触发器拦下。
    const { default: Database } = await import('better-sqlite3');
    const raw = new Database(file);
    try {
      expect(() => raw.prepare("update events set type = 'error' where id = 1").run()).toThrow(/append-only/);
      expect(() => raw.prepare('delete from events where id = 1').run()).toThrow(/append-only/);
      expect(raw.prepare('select count(*) as c from events').get()).toEqual({ c: 1 });
    } finally {
      raw.close();
    }
  });

  it('查询支持 sessionId / runId / afterId / upToId / limit 组合', async () => {
    const store = await makeEventStore();
    await store.append({ sessionId: 's1', runId: 'r1', type: 'run.start', payload: {} });
    await store.append({ sessionId: 's1', runId: 'r2', type: 'run.start', payload: {} });
    await store.append({ sessionId: 's2', runId: 'r3', type: 'run.start', payload: {} });
    expect((await store.list({ sessionId: 's1' })).map((row) => row.id)).toEqual([1, 2]);
    expect((await store.list({ runId: 'r2' })).map((row) => row.id)).toEqual([2]);
    expect((await store.list({ afterId: 1 })).map((row) => row.id)).toEqual([2, 3]);
    expect((await store.list({ upToId: 2 })).map((row) => row.id)).toEqual([1, 2]);
    expect((await store.list({ limit: 2 })).length).toBe(2);
    expect(await store.latestId()).toBe(3);
  });

  it('空库 latestId 为 0，关闭后再写直接报错', async () => {
    const store = createSqliteEventStore({ file: ':memory:' });
    expect(await store.latestId()).toBe(0);
    await store.close();
    await expect(store.append({ sessionId: 's', runId: 'r', type: 'run.start', payload: {} })).rejects.toThrow(/已关闭/);
  });

  it('非法 sessionId / runId 被拒', async () => {
    const store = await makeEventStore();
    await expect(store.append({ sessionId: '  ', runId: 'r', type: 'run.start', payload: {} })).rejects.toThrow(/sessionId/);
    await expect(store.append({ sessionId: 's', runId: '', type: 'run.start', payload: {} })).rejects.toThrow(/runId/);
  });
});

describe('事件日志 · fork（会话分叉）', () => {
  it('复制到分叉点并在新会话追加 session.fork 标记', async () => {
    const store = await makeEventStore();
    await store.append({ sessionId: 's1', runId: 'r1', type: 'run.start', payload: { task: 'a' }, at: 0 });
    await store.append({ sessionId: 's1', runId: 'r1', type: 'tool.result', payload: { tool: 'read' }, at: 1000 });
    await store.append({ sessionId: 's1', runId: 'r2', type: 'run.start', payload: { task: 'b' }, at: 2000 });

    const result = await store.fork({ fromSessionId: 's1', toSessionId: 's2', upToId: 2, at: 3000 });
    expect(result.copied).toBe(2);
    expect(result.upToId).toBe(2);
    expect(result.marker.type).toBe('session.fork');
    expect(result.marker.sessionId).toBe('s2');

    const forked = await store.list({ sessionId: 's2' });
    expect(forked.length).toBe(3);
    expect(forked.slice(0, 2).map((row) => row.type)).toEqual(['run.start', 'tool.result']);
    // 复制出来的事件获得新的自增 id，源会话时间线不受影响。
    expect(forked.slice(0, 2).every((row) => row.id > 3)).toBe(true);
    expect((await store.list({ sessionId: 's1' })).length).toBe(3);
  });

  it('目标会话已有事件时拒绝分叉（FORK_TARGET_EXISTS），源为空时只写标记', async () => {
    const store = await makeEventStore();
    await store.append({ sessionId: 's1', runId: 'r1', type: 'run.start', payload: {} });
    await store.append({ sessionId: 's2', runId: 'rx', type: 'run.start', payload: {} });
    await expect(store.fork({ fromSessionId: 's1', toSessionId: 's2' })).rejects.toMatchObject({
      code: 'FORK_TARGET_EXISTS',
    });

    const empty = await store.fork({ fromSessionId: 'ghost', toSessionId: 'copy', runId: 'r9' });
    expect(empty.copied).toBe(0);
    expect(empty.marker.runId).toBe('r9');
  });

  it('不能分叉到自己', async () => {
    const store = await makeEventStore();
    await expect(store.fork({ fromSessionId: 's1', toSessionId: 's1' })).rejects.toThrow(/不能与源会话相同/);
  });

  it('内存实现与 SQLite 实现的 sessions() 结果一致', async () => {
    const sqlite = await makeEventStore();
    const memory = createMemoryEventStore();
    stores.push(memory);
    for (const store of [sqlite, memory]) {
      await store.append({ sessionId: 's1', runId: 'r1', type: 'run.start', payload: {}, at: 0 });
      await store.append({ sessionId: 's1', runId: 'r2', type: 'run.end', payload: {}, at: 1000 });
      await store.append({ sessionId: 's2', runId: 'r3', type: 'error', payload: {}, at: 2000 });
    }
    expect(await memory.sessions()).toEqual(await sqlite.sessions());
    const sessions = await sqlite.sessions();
    expect(sessions.map((item) => item.sessionId)).toEqual(['s2', 's1']);
    expect(sessions[1]).toMatchObject({ eventCount: 2, runCount: 2, types: ['run.start', 'run.end'] });
  });

  it('summarizeSessions 是纯函数：不修改入参', () => {
    const rows = [
      { id: 1, sessionId: 'a', runId: 'r', type: 'run.start' as const, payload: {}, at: '2026-01-01T00:00:00.000Z' },
    ];
    const snapshot = JSON.stringify(rows);
    expect(summarizeSessions(rows).length).toBe(1);
    expect(JSON.stringify(rows)).toBe(snapshot);
  });
});

describe('事件日志 · 先落库再渲染', () => {
  it('runAgent({ events })：每条 onEvent 触发时对应事件已经入库', async () => {
    const store = await makeEventStore();
    const root = await ws({ 'app.js': "console.log('hello')\n" });
    const recorder = createEventRecorder({ store, sessionId: 's1', runId: 'r1' });
    const observed: number[] = [];

    await runAgent({
      provider: new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
      tools: defaultTools,
      root,
      task: '把 hello 改成 hi',
      maxSteps: 6,
      events: recorder,
      onEvent: async () => {
        // 回调触发时，库里至少要包含 run.start + 刚刚这条事件。
        observed.push((await store.list({ sessionId: 's1' })).length);
      },
    });

    const rows = await store.list({ sessionId: 's1' });
    expect(rows.length).toBeGreaterThan(1);
    expect(rows[0].type).toBe('run.start');
    expect(rows[rows.length - 1].type).toBe('run.end');
    expect(observed.length).toBeGreaterThan(0);
    // 单调不减：没有任何一次回调看到「尚未落库」的状态。
    for (let i = 1; i < observed.length; i += 1) expect(observed[i]).toBeGreaterThanOrEqual(observed[i - 1]);
    expect(observed[0]).toBeGreaterThanOrEqual(2);
  });

  it('工具步落库为 tool.result，载荷含 ok / tool / text', async () => {
    const store = await makeEventStore();
    const root = await ws({ 'a.txt': 'x\n' });
    const recorder = createEventRecorder({ store, sessionId: 's1', runId: 'r1' });
    await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('read', { path: 'a.txt' })], done: false },
        { toolCalls: [callTool('list_dir', { path: '.' })], done: false },
      ]),
      tools: defaultTools,
      root,
      task: '读文件',
      maxSteps: 5,
      events: recorder,
    });
    const rows = await store.list({ sessionId: 's1', runId: 'r1' });
    const results = rows.filter((row) => row.type === 'tool.result');
    expect(results.length).toBeGreaterThanOrEqual(2);
    const payload = results[0].payload as { tool: string; ok: boolean; text: string };
    expect(payload.tool).toBe('read');
    expect(payload.ok).toBe(true);
    expect(typeof payload.text).toBe('string');
  });

  it('不传 events 时行为逐字不变：库内零事件，轨迹照旧', async () => {
    const store = await makeEventStore();
    const root = await ws({ 'app.js': "console.log('hello')\n" });
    const run = await runAgent({
      provider: new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
      tools: defaultTools,
      root,
      task: '把 hello 改成 hi',
    });
    expect(run.status).toBe('completed');
    expect(run.steps.length).toBeGreaterThan(0);
    expect(await store.latestId()).toBe(0);
  });

  it('流事件与工具步的映射是纯函数', () => {
    expect(toStreamEventRecord({ type: 'text', delta: 'hi' })).toEqual({ type: 'llm.delta', payload: { delta: 'hi' } });
    expect(toStreamEventRecord({ type: 'text', delta: '' })).toBeUndefined();
    expect(toStreamEventRecord({ type: 'done', response: { toolCalls: [], done: true } })).toBeUndefined();
    expect(
      toStreamEventRecord({ type: 'tool_call', call: { id: 'c1', name: 'read', arguments: { path: 'a' } } }),
    ).toEqual({ type: 'tool.call', payload: { id: 'c1', name: 'read', arguments: { path: 'a' } } });
    expect(toStreamEventRecord({ type: 'error', message: 'boom' })).toEqual({
      type: 'error',
      payload: { message: 'boom' },
    });

    const mapped = toStepRecord({
      index: 0,
      stage: 'understand',
      tool: 'read',
      args: { path: 'a' },
      result: { ok: true, stage: 'understand', tool: 'read', data: {}, text: 'ok' },
    });
    expect(mapped.type).toBe('tool.result');
    expect(mapped.payload).toMatchObject({ tool: 'read', ok: true, text: 'ok' });
  });
});

describe('事件日志 · Web 端点（回放 / 会话清单 / 分叉）', () => {
  it('未注入 eventLog 时三个端点 404 EVENT_LOG_DISABLED', async () => {
    const root = await ws({ 'a.txt': 'x' });
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'a.txt', find: 'x', replace: 'y' }),
    });
    const calls: [string, RequestInit | undefined][] = [
      ['/api/events', undefined],
      ['/api/events/sessions', undefined],
      ['/api/events/fork', { method: 'POST', body: '{}' }],
    ];
    for (const [url, init] of calls) {
      const res = await fetch(server.url + url, init);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('EVENT_LOG_DISABLED');
    }
  });

  it('一次 /api/run 后可回放整段时间线，并按 runId 聚成回合', async () => {
    const root = await ws({ 'app.js': "console.log('hello')\n" });
    const store = await makeEventStore();
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
      eventLog: store,
      eventSessionId: 'web-test',
    });

    const runRes = await fetch(server.url + '/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '把 hello 改成 hi' }),
    });
    expect(runRes.status).toBe(200);

    const listRes = await fetch(server.url + '/api/events?sessionId=web-test');
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as {
      ok: boolean;
      events: { id: number; type: string; runId: string; at: string; payload: unknown }[];
      latestId: number;
    };
    expect(body.ok).toBe(true);
    expect(body.events.length).toBeGreaterThan(0);
    expect(body.events[0].type).toBe('run.start');
    expect(body.events[body.events.length - 1].type).toBe('run.end');
    expect(body.latestId).toBe(body.events[body.events.length - 1].id);

    const turns = groupReplayTurns(body.events);
    expect(turns.length).toBe(1);
    expect(turns[0].task).toBe('把 hello 改成 hi');
    expect(turns[0].status).toBe('completed');
    expect(turns[0].events.length).toBe(body.events.length);
  });

  it('GET /api/events/sessions 返回摘要；POST /api/events/fork 复制分叉点之前的事件', async () => {
    const root = await ws({ 'app.js': "console.log('hello')\n" });
    const store = await makeEventStore();
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
      eventLog: store,
      eventSessionId: 'origin',
    });
    await fetch(server.url + '/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '把 hello 改成 hi' }),
    });

    const sessionsBody = (await (await fetch(server.url + '/api/events/sessions')).json()) as {
      sessions: { sessionId: string; eventCount: number }[];
    };
    expect(sessionsBody.sessions.map((item) => item.sessionId)).toEqual(['origin']);
    expect(sessionsBody.sessions[0].eventCount).toBeGreaterThan(0);

    const forkRes = await fetch(server.url + '/api/events/fork', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromSessionId: 'origin', toSessionId: 'branch', upToId: 2 }),
    });
    expect(forkRes.status).toBe(200);
    const forkBody = (await forkRes.json()) as { fork: { copied: number; marker: { type: string } } };
    expect(forkBody.fork.copied).toBe(2);
    expect(forkBody.fork.marker.type).toBe('session.fork');

    const branch = (await (await fetch(server.url + '/api/events?sessionId=branch')).json()) as {
      events: { type: string }[];
    };
    expect(branch.events.length).toBe(3);
    const origin = (await (await fetch(server.url + '/api/events?sessionId=origin')).json()) as {
      events: unknown[];
    };
    expect(origin.events.length).toBeGreaterThan(3);
  });

  it('非法查询 400、非法分叉体 400、目标冲突 409、方法不对 405', async () => {
    const root = await ws({ 'a.txt': 'x' });
    const store = await makeEventStore();
    await store.append({ sessionId: 's1', runId: 'r1', type: 'run.start', payload: {} });
    await store.append({ sessionId: 'taken', runId: 'r2', type: 'run.start', payload: {} });
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'a.txt', find: 'x', replace: 'y' }),
      eventLog: store,
    });

    const badQuery = await fetch(server.url + '/api/events?afterId=-1');
    expect(badQuery.status).toBe(400);
    expect(((await badQuery.json()) as { error: { code: string } }).error.code).toBe('INVALID_QUERY');

    const badBody = await fetch(server.url + '/api/events/fork', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromSessionId: 's1' }),
    });
    expect(badBody.status).toBe(400);

    const conflict = await fetch(server.url + '/api/events/fork', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromSessionId: 's1', toSessionId: 'taken' }),
    });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe('FORK_TARGET_EXISTS');

    expect((await fetch(server.url + '/api/events', { method: 'POST' })).status).toBe(405);
    expect((await fetch(server.url + '/api/events/fork')).status).toBe(405);
  });
});

describe('事件日志 · Web 层解析纯函数', () => {
  it('parseEventQuery 只认白名单字段，非法值直接 400', () => {
    expect(parseEventQuery(new URLSearchParams('sessionId=s1&afterId=3&limit=10'))).toEqual({
      sessionId: 's1',
      afterId: 3,
      limit: 10,
    });
    expect(parseEventQuery(new URLSearchParams(''))).toEqual({});
    expect(() => parseEventQuery(new URLSearchParams('limit=abc'))).toThrow(EventRequestError);
    expect(() => parseEventQuery(new URLSearchParams('limit=0'))).toThrow(/正整数/);
  });

  it('parseForkBody 校验必填字段与 upToId', () => {
    expect(parseForkBody('{"fromSessionId":"a","toSessionId":"b"}')).toEqual({
      fromSessionId: 'a',
      toSessionId: 'b',
    });
    expect(parseForkBody('{"fromSessionId":"a","toSessionId":"b","upToId":2}')).toEqual({
      fromSessionId: 'a',
      toSessionId: 'b',
      upToId: 2,
    });
    expect(() => parseForkBody('not json')).toThrow(/合法 JSON/);
    expect(() => parseForkBody('{"fromSessionId":"a"}')).toThrow(/toSessionId/);
    expect(() => parseForkBody('{"fromSessionId":"a","toSessionId":"b","upToId":0}')).toThrow(/正整数/);
  });

  it('toEventRequestError 把存储错误映射成稳定的 HTTP 状态', () => {
    expect((toEventRequestError(new EventStoreError('PAYLOAD_TOO_LARGE', 'x')) as EventRequestError).status).toBe(413);
    expect((toEventRequestError(new EventStoreError('FORK_TARGET_EXISTS', 'x')) as EventRequestError).status).toBe(409);
    expect((toEventRequestError(new EventStoreError('INVALID_EVENT', 'x')) as EventRequestError).status).toBe(400);
  });

  it('groupReplayTurns 按 runId 聚合且保持事件顺序', () => {
    const turns = groupReplayTurns([
      { id: 1, runId: 'r1', type: 'run.start', at: 't1', payload: { task: 'a', maxSteps: 5 } },
      { id: 2, runId: 'r1', type: 'tool.result', at: 't2', payload: {} },
      { id: 3, runId: 'r2', type: 'run.start', at: 't3', payload: { task: 'b' } },
    ]);
    expect(turns.map((turn) => turn.runId)).toEqual(['r1', 'r2']);
    expect(turns[0].task).toBe('a');
    expect(turns[0].maxSteps).toBe(5);
    expect(turns[0].events.map((event) => event.id)).toEqual([1, 2]);
  });
});