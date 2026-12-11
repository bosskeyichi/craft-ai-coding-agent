import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import {
  DEFAULT_CHECKPOINT_DIR,
  CheckpointError,
  createFileCheckpointStore,
} from '../backend/src/workspace/checkpoints';
import { editTool } from '../backend/src/tools/edit';
import { writeTool } from '../backend/src/tools/write';
import { runAgent } from '../backend/src/agent/loop';
import { defaultTools } from '../backend/src/tools/registry';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import { parseUndoBody, parseCheckpointQuery } from '../backend/src/web/checkpoints';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { DemoProvider } from '../backend/src/llm/demo-provider';

const servers: WebServer[] = [];
/** undici 拒绝一批「不安全端口」；port=0 随机分配时可能命中，需重试。 */
const BLOCKED_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 2049, 4045, 6000, 6665, 6666, 6667, 6668, 6697]);

async function startServer(root: string): Promise<WebServer> {
  const store = createFileCheckpointStore({ root });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer({
      root,
      checkpoints: store,
      createProvider: () => new DemoProvider({ target: 'hello.txt', find: 'hello', replace: 'hi' }),
    });
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('未能分配可访问端口');
}

const roots: string[] = [];
async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

/** 工具上下文：把快照口接上，模拟 Web 层注入。 */
function ctxOf(root: string, store: ReturnType<typeof createFileCheckpointStore>, runId = 'run-1') {
  return { root, checkpoints: store, sessionId: 'sess-1', runId };
}

describe('快照① 创建：edit / write 落盘前存改动前原文', () => {
  it('edit 成功后在快照目录留下一条 update 记录，且磁盘已改动', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const store = createFileCheckpointStore({ root });
    const res = await editTool.run(
      { path: 'a.txt', old_content: 'hello', new_content: 'hi' },
      ctxOf(root, store),
    );
    expect(res.ok).toBe(true);

    const rows = await store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tool: 'edit',
      path: 'a.txt',
      kind: 'update',
      sessionId: 'sess-1',
      runId: 'run-1',
      linesBefore: 1,
      linesAfter: 1,
      undone: false,
    });

    // 快照体存的是「改动前原文」。
    const snapshot = await fs.readFile(
      path.join(root, DEFAULT_CHECKPOINT_DIR, 'snapshots', rows[0].snapshot),
      'utf8',
    );
    expect(snapshot).toBe('hello\n');
    // 磁盘已改成新内容。
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hi\n');
  });

  it('write 新建文件留 create 记录；未注入快照口时零副作用（既有行为不变）', async () => {
    const root = await ws();
    const store = createFileCheckpointStore({ root });
    const created = await writeTool.run({ path: 'new.txt', content: 'x\n' }, ctxOf(root, store));
    expect(created.ok).toBe(true);
    const rows = await store.list();
    expect(rows[0]).toMatchObject({ tool: 'write', path: 'new.txt', kind: 'create', linesBefore: 0 });

    // 不传 checkpoints：既有调用方式照旧可写，且不产生快照目录。
    const bare = await writeTool.run({ path: 'plain.txt', content: 'p\n' }, { root });
    expect(bare.ok).toBe(true);
    expect(await fs.readFile(path.join(root, 'plain.txt'), 'utf8')).toBe('p\n');
    expect(await store.list()).toHaveLength(1);
  });

  it('edit 失败（无命中）不产生快照：快照只在落盘前采集', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const store = createFileCheckpointStore({ root });
    const res = await editTool.run(
      { path: 'a.txt', old_content: 'nope', new_content: 'x' },
      ctxOf(root, store),
    );
    expect(res.ok).toBe(false);
    expect(await store.list()).toHaveLength(0);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hello\n');
  });
});

describe('快照② 回滚正确性：文件逐字一致', () => {
  it('回滚后文件内容与改动前逐字一致（含 CRLF 与末尾换行）', async () => {
    const before = 'line1\r\nline2\r\nline3\r\n';
    const root = await ws({ 'a.txt': before });
    const store = createFileCheckpointStore({ root });
    await editTool.run({ path: 'a.txt', old_content: 'line2', new_content: 'LINE2' }, ctxOf(root, store));
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toContain('LINE2');

    const undone = await store.undo({ sessionId: 'sess-1' });
    expect(undone.files).toHaveLength(1);
    expect(undone.files[0]).toMatchObject({ path: 'a.txt', kind: 'update', restored: true });
    // 逐字一致：CRLF 与末尾换行都不漂移。
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe(before);
  });

  it('回滚 create 记录即删除新建文件', async () => {
    const root = await ws();
    const store = createFileCheckpointStore({ root });
    await writeTool.run({ path: 'made.txt', content: 'a\nb\n' }, ctxOf(root, store));
    expect(await fs.stat(path.join(root, 'made.txt')).then(() => true)).toBe(true);

    const undone = await store.undo();
    expect(undone.files[0]).toMatchObject({ path: 'made.txt', kind: 'create', linesNow: 0, delta: -2 });
    const exists = await fs.stat(path.join(root, 'made.txt')).catch(() => null);
    expect(exists).toBeNull();
  });

  it('返回行数变化：update 回滚后行数回到改动前', async () => {
    const root = await ws({ 'a.txt': 'one\ntwo\n' });
    const store = createFileCheckpointStore({ root });
    await editTool.run({ path: 'a.txt', old_content: 'two', new_content: 'two\nthree' }, ctxOf(root, store));
    const after = await fs.readFile(path.join(root, 'a.txt'), 'utf8');
    expect(after.split('\n').filter(Boolean)).toHaveLength(3);

    const undone = await store.undo();
    expect(undone.files[0].linesAfter).toBe(3);
    expect(undone.files[0].linesNow).toBe(2);
    expect(undone.files[0].delta).toBe(-1);
  });
});

describe('快照③ 多级回滚：多次改动可逐步撤销', () => {
  it('两次不同 run 的改动可按 runs=1 逐批回退', async () => {
    const root = await ws({ 'a.txt': 'v0\n' });
    const store = createFileCheckpointStore({ root });

    await editTool.run({ path: 'a.txt', old_content: 'v0', new_content: 'v1' }, ctxOf(root, store, 'run-1'));
    await editTool.run({ path: 'a.txt', old_content: 'v1', new_content: 'v2' }, ctxOf(root, store, 'run-2'));
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('v2\n');

    // 第一级：撤销 run-2 → 回到 v1。
    const first = await store.undo({ runs: 1 });
    expect(first.files[0].path).toBe('a.txt');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(first.remainingBatches).toBe(1);

    // 第二级：撤销 run-1 → 回到 v0。
    const second = await store.undo({ runs: 1 });
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('v0\n');
    expect(second.remainingBatches).toBe(0);
  });

  it('可一次回退多批，也能按 runId 精确回退', async () => {
    const root = await ws({ 'a.txt': 'v0\n', 'b.txt': 'b0\n' });
    const store = createFileCheckpointStore({ root });
    await editTool.run({ path: 'a.txt', old_content: 'v0', new_content: 'v1' }, ctxOf(root, store, 'run-A'));
    await editTool.run({ path: 'b.txt', old_content: 'b0', new_content: 'b1' }, ctxOf(root, store, 'run-B'));

    const both = await store.undo({ runs: 2 });
    expect(both.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt']);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('v0\n');
    expect(await fs.readFile(path.join(root, 'b.txt'), 'utf8')).toBe('b0\n');

    // 已全部撤销，再撤必须报明确错误码。
    await expect(store.undo({})).rejects.toThrowError(/没有可撤销的改动/);
  });

  it('按 runId 只撤销指定那一批，另一批保留', async () => {
    const root = await ws({ 'a.txt': 'v0\n', 'b.txt': 'b0\n' });
    const store = createFileCheckpointStore({ root });
    await editTool.run({ path: 'a.txt', old_content: 'v0', new_content: 'v1' }, ctxOf(root, store, 'run-A'));
    await editTool.run({ path: 'b.txt', old_content: 'b0', new_content: 'b1' }, ctxOf(root, store, 'run-B'));

    const onlyA = await store.undo({ runId: 'run-A' });
    expect(onlyA.files).toHaveLength(1);
    expect(onlyA.files[0].path).toBe('a.txt');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('v0\n');
    // 另一批仍然生效。
    expect(await fs.readFile(path.join(root, 'b.txt'), 'utf8')).toBe('b1\n');
  });
});

describe('快照④ 不存在快照：明确错误码', () => {
  it('无任何快照时撤销抛 CHECKPOINT_NOT_FOUND', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const store = createFileCheckpointStore({ root });
    await expect(store.undo()).rejects.toMatchObject({ code: 'CHECKPOINT_NOT_FOUND' });
  });

  it('指定不存在的 runId 抛 CHECKPOINT_NOT_FOUND', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const store = createFileCheckpointStore({ root });
    await editTool.run({ path: 'a.txt', old_content: 'x', new_content: 'y' }, ctxOf(root, store, 'run-1'));
    await expect(store.undo({ runId: 'run-missing' })).rejects.toMatchObject({
      code: 'CHECKPOINT_NOT_FOUND',
    });
    // 失败的撤销不得改动已记录状态：那一批仍可撤销。
    expect(await store.pending()).toBe(1);
  });

  it('快照索引损坏时报 CHECKPOINT_CORRUPT，不静默当成空库', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const store = createFileCheckpointStore({ root });
    await fs.mkdir(path.join(root, DEFAULT_CHECKPOINT_DIR), { recursive: true });
    await fs.writeFile(path.join(root, DEFAULT_CHECKPOINT_DIR, 'index.json'), '{not json', 'utf8');
    await expect(store.list()).rejects.toBeInstanceOf(CheckpointError);
    await expect(store.undo()).rejects.toMatchObject({ code: 'CHECKPOINT_CORRUPT' });
  });
});

describe('快照⑤ 与 Agent 循环、HTTP 解析的接线', () => {
  it('runAgent 传 checkpoints 时 edit 步被快照，可按 runId 回滚整轮改动', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const store = createFileCheckpointStore({ root });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('edit', { path: 'a.txt', old_content: 'hello', new_content: 'hi' })] },
      { toolCalls: [], done: true, content: '改完了' },
    ]);
    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '把 hello 改成 hi',
      checkpoints: store,
      sessionId: 'sess-x',
      runId: 'run-x',
    });
    expect(run.status).toBe('completed');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hi\n');

    const rows = await store.list({ runId: 'run-x' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'edit', sessionId: 'sess-x' });

    const undone = await store.undo({ runId: 'run-x' });
    expect(undone.files[0].path).toBe('a.txt');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hello\n');
  });

  it('不传 checkpoints 时 runAgent 行为与改造前一致（不产生快照目录）', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('edit', { path: 'a.txt', old_content: 'hello', new_content: 'hi' })] },
      { toolCalls: [], done: true, content: 'ok' },
    ]);
    await runAgent({ provider, tools: defaultTools, root, task: 't' });
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hi\n');
    const dir = await fs.stat(path.join(root, DEFAULT_CHECKPOINT_DIR)).catch(() => null);
    expect(dir).toBeNull();
  });

  it('HTTP 端到端：跑一轮 → GET 列出快照 → POST 撤销 → 文件恢复', async () => {
    const root = await ws({ 'hello.txt': 'hello\n' });
    const server = await startServer(root);

    // 真实跑一轮：demo provider 会 read → edit → bash。
    const runRes = await fetch(`${server.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '把 hello 改成 hi' }),
    });
    expect(runRes.status).toBe(200);
    expect(await fs.readFile(path.join(root, 'hello.txt'), 'utf8')).toBe('hi\n');

    const listRes = await fetch(`${server.url}/api/checkpoints`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      ok: true;
      root: string;
      pending: number;
      checkpoints: { path: string; tool: string; kind: string }[];
    };
    expect(listed.ok).toBe(true);
    expect(listed.root).toBe('.');
    expect(listed.pending).toBe(1);
    expect(listed.checkpoints[0]).toMatchObject({ path: 'hello.txt', tool: 'edit', kind: 'update' });
    // 不回显绝对路径。
    expect(JSON.stringify(listed)).not.toContain(root.replace(/\\/g, '/'));

    const undoRes = await fetch(`${server.url}/api/checkpoints/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(undoRes.status).toBe(200);
    const undone = (await undoRes.json()) as {
      ok: true;
      files: { path: string; linesAfter: number; linesNow: number }[];
      remainingBatches: number;
    };
    expect(undone.files[0].path).toBe('hello.txt');
    expect(undone.remainingBatches).toBe(0);
    expect(await fs.readFile(path.join(root, 'hello.txt'), 'utf8')).toBe('hello\n');

    // 再撤一次：没有可撤销批次，404 CHECKPOINT_NOT_FOUND。
    const again = await fetch(`${server.url}/api/checkpoints/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(again.status).toBe(404);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('CHECKPOINT_NOT_FOUND');
  });

  it('HTTP：方法限制 405、非法 root 400、未启用快照 404 CHECKPOINT_DISABLED', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const server = await startServer(root);

    expect((await fetch(`${server.url}/api/checkpoints`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${server.url}/api/checkpoints/undo`, { method: 'GET' })).status).toBe(405);

    const badRoot = await fetch(`${server.url}/api/checkpoints?root=${encodeURIComponent('../escape')}`);
    expect(badRoot.status).toBe(400);
    expect(((await badRoot.json()) as { error: { code: string } }).error.code).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );

    const badBody = await fetch(`${server.url}/api/checkpoints/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    });
    expect(badBody.status).toBe(400);
    expect(((await badBody.json()) as { error: { code: string } }).error.code).toBe('INVALID_JSON');

    // 未注入 checkpoints 的服务：两个端点统一 404。
    const plain = await createWebServer({
      root,
      createProvider: () => new DemoProvider({ target: 'a.txt', find: 'x', replace: 'y' }),
    });
    servers.push(plain);
    const disabled = await fetch(`${plain.url}/api/checkpoints`);
    expect(disabled.status).toBe(404);
    expect(((await disabled.json()) as { error: { code: string } }).error.code).toBe(
      'CHECKPOINT_DISABLED',
    );
  });

  it('HTTP 解析层：非法 JSON / 非法 runs / 非法 limit 都有稳定错误码', () => {
    expect(() => parseUndoBody('{oops')).toThrowError(/INVALID_JSON|合法 JSON/);
    expect(() => parseUndoBody('{"runs":0}')).toThrowError(/runs/);
    expect(() => parseUndoBody('{"runs":99}')).toThrowError(/runs/);
    expect(parseUndoBody('')).toEqual({ root: null, input: {} });
    expect(parseUndoBody('{"sessionId":"s1","runs":2}')).toEqual({
      root: null,
      input: { sessionId: 's1', runs: 2 },
    });
    expect(() => parseCheckpointQuery(new URLSearchParams('limit=0'))).toThrowError(/limit/);
    expect(parseCheckpointQuery(new URLSearchParams('limit=5&sessionId=s1'))).toEqual({
      sessionId: 's1',
      limit: 5,
    });
  });
});
