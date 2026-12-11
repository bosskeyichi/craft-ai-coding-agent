import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { createApprovalGate } from '../backend/src/agent/approval';
import { closeSession, createAgentSession, runTask } from '../backend/src/host/api';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import { createWebServer } from '../backend/src/web/server';
import type { WebServer } from '../backend/src/web/server';
import {
  ApiError,
  listApprovals,
  resolveApproval,
  setApprovalAutoRun,
} from '../frontend/src/api/client';
import fsSync from 'node:fs';

/**
 * 审批前端真接线的端到端证据：
 *
 * 1. 前端 api/client 的 listApprovals / resolveApproval / setApprovalAutoRun 直接打到真实
 *    /api/approvals 端点（把 fetch 的相对路径补上服务地址，不改任何请求语义）；
 * 2. 批准 → 后端闸门放行 → 工具真的写盘；拒绝 → 工具返回 APPROVAL_REJECTED 且文件不存在；
 * 3. App.tsx 不再持有本地演示队列：队列来自 GET 快照，经 toApprovalQueue 映射成审批卡。
 */

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1'));
const FRONTEND_SRC = path.resolve(HERE, '..', 'frontend', 'src');

const roots: string[] = [];
const sessions: string[] = [];
const servers: WebServer[] = [];
const realFetch = globalThis.fetch;

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await sleep(5);
  }
}

/** 写一次就收工的脚本：write a.txt → 完成。 */
function writeOnce() {
  return new ScriptedProvider([
    { toolCalls: [callTool('write', { path: 'a.txt', content: 'hi' })] },
    { toolCalls: [], done: true, content: '完成' },
  ]);
}

/** 前端 client 用相对路径 fetch：测试里只补服务地址，请求体与路径原样不动。 */
function routeFetchTo(server: WebServer): void {
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const target = typeof input === 'string' && input.startsWith('/') ? server.url + input : input;
    return realFetch(target, init);
  }) as typeof fetch;
}

function readSource(relative: string): string {
  return fsSync.readFileSync(path.join(FRONTEND_SRC, relative), 'utf8');
}

afterEach(async () => {
  globalThis.fetch = realFetch;
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (sessions.length > 0) {
    const id = sessions.pop();
    if (id) closeSession(id);
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

describe('审批真接线 · 前端 client 打到真实 /api/approvals', () => {
  it('GET 拉队列 → 批准 → 工具真的写盘（批准后文件内容落盘）', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const server = await createWebServer({ root, createProvider: writeOnce, approval: gate });
    servers.push(server);
    routeFetchTo(server);

    const id = createAgentSession({ root, approval: gate, createProvider: writeOnce });
    sessions.push(id);

    const running = runTask(id, '写文件');
    await waitFor(() => gate.listPending().length === 1);

    // 前端 client 的 GET：真源是后端闸门快照。
    const listed = await listApprovals();
    expect(listed.ok).toBe(true);
    expect(listed.enabled).toBe(true);
    expect(listed.autoRun).toBe(false);
    expect(listed.pending).toHaveLength(1);
    const pending = listed.pending[0];
    expect(pending.tool).toBe('write');
    expect(pending.kind).toBe('write');
    expect(pending.status).toBe('pending');
    expect(pending.sessionId).toBe(id);
    // write 的补丁预览随记录一起下发，审批卡据此展开 DiffPanel。
    expect(pending.preview?.path).toBe('a.txt');
    expect(pending.preview?.additions).toBeGreaterThan(0);

    // 批准：POST /api/approvals/:id 真落盘到后端闸门。
    const approved = await resolveApproval(pending.id, 'approve');
    expect(approved.ok).toBe(true);
    expect(approved.record.status).toBe('approved');

    const result = await running;
    expect(result.status).toBe('completed');
    expect(result.steps[0].result.ok).toBe(true);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hi');

    // 队列清空，历史里留下这次决议。
    const after = await listApprovals();
    expect(after.pending).toHaveLength(0);
    expect(after.history.map((item) => item.status)).toContain('approved');
  });

  it('拒绝 → 工具返回 APPROVAL_REJECTED 且文件不落盘', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const server = await createWebServer({ root, createProvider: writeOnce, approval: gate });
    servers.push(server);
    routeFetchTo(server);

    const id = createAgentSession({ root, approval: gate, createProvider: writeOnce });
    sessions.push(id);

    const running = runTask(id, '写文件');
    await waitFor(() => gate.listPending().length === 1);
    const listed = await listApprovals();
    const rejected = await resolveApproval(listed.pending[0].id, 'reject', '不要写');
    expect(rejected.record.status).toBe('rejected');
    expect(rejected.record.note).toBe('不要写');

    const result = await running;
    expect(result.steps[0].result.ok).toBe(false);
    if (!result.steps[0].result.ok) {
      expect(result.steps[0].result.error.code).toBe('APPROVAL_REJECTED');
    }
    await expect(fs.access(path.join(root, 'a.txt'))).rejects.toThrow();
  });

  it('自动执行开关与后端闸门同源：POST /api/approvals/auto 后 GET 读到同一个值', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const server = await createWebServer({ root, createProvider: writeOnce, approval: gate });
    servers.push(server);
    routeFetchTo(server);

    const switched = await setApprovalAutoRun(true);
    expect(switched).toEqual({ ok: true, autoRun: true });
    expect(gate.autoRun).toBe(true);
    expect((await listApprovals()).autoRun).toBe(true);
    await setApprovalAutoRun(false);
    expect(gate.autoRun).toBe(false);
  });

  it('错误如实透出：未知 ID 404 APPROVAL_NOT_FOUND，未启用 404 APPROVAL_DISABLED', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const server = await createWebServer({ root, createProvider: writeOnce, approval: gate });
    servers.push(server);
    routeFetchTo(server);

    await expect(resolveApproval('approval-999', 'approve')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'APPROVAL_NOT_FOUND',
    });

    // 未配置闸门的服务：GET 给 enabled=false，POST 给 APPROVAL_DISABLED。
    const bare = await createWebServer({ root, createProvider: writeOnce });
    servers.push(bare);
    routeFetchTo(bare);
    const listed = await listApprovals();
    expect(listed).toMatchObject({ enabled: false, autoRun: false, pending: [], history: [] });
    await expect(resolveApproval('approval-1', 'approve')).rejects.toMatchObject({
      code: 'APPROVAL_DISABLED',
    });
    await expect(setApprovalAutoRun(true)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('审批真接线 · App.tsx 不再持有本地演示队列', () => {
  it('App 从 api/client 取真实端点，用 toApprovalQueue 映射后传给 StepApproval', () => {
    const app = readSource('App.tsx');
    // 三个真实端点入口都在 import 里（不是组件内部直接拼 URL）。
    expect(app).toContain('listApprovals,');
    expect(app).toContain('resolveApproval,');
    expect(app).toContain('setApprovalAutoRun,');
    // 队列来自后端快照，经唯一转换点映射成审批卡。
    expect(app).toContain('const approvalQueue = useMemo(() => toApprovalQueue(approvalRecords)');
    expect(app).toContain('queue={approvalQueue}');
    expect(app).toContain('autoRun={approvalAutoRun}');
    expect(app).toContain("onApprove={(id) => void decideApproval(id, 'approve')}");
    expect(app).toContain("onReject={(id) => void decideApproval(id, 'reject')}");
    // 轮询刷新：事件驱动之外的兜底，2s 一次 GET。
    expect(app).toContain('window.setInterval(tick, APPROVAL_POLL_MS)');
    // 旧的本地演示队列已删除：写死的 next-step 卡片与假 toast 不再存在。
    expect(app).not.toContain("id: 'next-step'");
    expect(app).not.toContain('已批准当前步，继续执行');
    expect(app).not.toContain('已拒绝当前步，agent 会改为说明原因');
  });

  it('处理中锁输入仍然保留：有待批或运行中时输入区被 LockedComposer 锁住', () => {
    const app = readSource('App.tsx');
    expect(app).toContain('<LockedComposer');
    expect(app).toContain('locked={running || approvalQueue.length > 0}');
    expect(app).toContain('条操作等人审');
  });

  it('client 的端点字面量与请求体形状与后端契约一致', () => {
    const client = readSource('api/client.ts');
    expect(client).toContain("getJson<ApprovalListResponse>('/api/approvals')");
    expect(client).toContain("'/api/approvals/' + encodeURIComponent(id)");
    expect(client).toContain("postJson<{ ok: true; autoRun: boolean }>('/api/approvals/auto', { autoRun })");
    // 决议只有 approve / reject 两个值，与后端 parseApprovalBody 同源。
    expect(client).toContain("export type ApprovalDecision = 'approve' | 'reject';");
  });
});
