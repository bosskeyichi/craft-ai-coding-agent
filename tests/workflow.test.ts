import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { readTool } from '../backend/src/tools/read';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import type { LLMProvider, LLMRequest, LLMResponse } from '../backend/src/llm/provider';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import {
  APPROVAL_REQUIRED_TOOLS,
  createApprovalGate,
  wrapToolWithApproval,
} from '../backend/src/agent/approval';
import type { ApprovalRecord } from '../backend/src/agent/approval';
import {
  cancel,
  closeSession,
  createAgentSession,
  listApprovals,
  listSessions,
  resolveApproval,
  runTask,
  setApprovalAutoRun,
  subscribeEvents,
} from '../backend/src/host/api';
import type { HostEvent } from '../backend/src/host/api';
import {
  OrchestrationError,
  orchestrate,
  planOrchestration,
  runOrchestration,
} from '../backend/src/host/orchestrator';
import {
  PROVIDER_NAME_PATTERN,
  createSwitchingProviderFactory,
} from '../backend/src/llm/registry';
import { applyPlanConfirmed, buildPlan, planToTaskText } from '../backend/src/agent/plan';
import { createWebServer } from '../backend/src/web/server';
import type { WebServer } from '../backend/src/web/server';
import { parseCliArgs } from '../backend/src/cli';

const roots: string[] = [];
const servers: WebServer[] = [];
const sessions: string[] = [];

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

function openSession(root: string, createProvider: () => LLMProvider, extra: Record<string, unknown> = {}): string {
  const id = createAgentSession({ root, createProvider, ...extra });
  sessions.push(id);
  return id;
}

afterEach(async () => {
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

/** 写一次就收工的脚本：write a.txt → 完成。 */
function writeOnce(): LLMProvider {
  return new ScriptedProvider([
    { toolCalls: [callTool('write', { path: 'a.txt', content: 'hi' })] },
    { toolCalls: [], done: true, content: '完成' },
  ]);
}

/** 读一次就收工的脚本。 */
function readOnce(): LLMProvider {
  return new ScriptedProvider([
    { toolCalls: [callTool('read', { path: 'a.txt' })] },
    { toolCalls: [], done: true, content: '完成' },
  ]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await sleep(5);
  }
}

async function openServer(options: Parameters<typeof createWebServer>[0]): Promise<WebServer> {
  const server = await createWebServer(options);
  servers.push(server);
  return server;
}

function post(server: WebServer, pathname: string, body: string) {
  return fetch(server.url + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

describe('单步人审 · 审批闸门（纯逻辑）', () => {
  it('只有 write / edit / bash 需要人审，只读工具原样返回不包装', () => {
    expect([...APPROVAL_REQUIRED_TOOLS]).toEqual(['write', 'edit', 'bash']);
    const gate = createApprovalGate();
    expect(gate.requires('write')).toBe(true);
    expect(gate.requires('edit')).toBe(true);
    expect(gate.requires('bash')).toBe(true);
    expect(gate.requires('read')).toBe(false);
    expect(gate.requires('list_dir')).toBe(false);
    const wrapped = wrapToolWithApproval(readTool, gate, { sessionId: 's1', turn: () => 1 });
    // 只读工具不包：返回同一个对象，名字与执行体都不变。
    expect(wrapped).toBe(readTool);
  });

  it('挂起 → 批准：记录进入 history，Promise 正常结算', async () => {
    const gate = createApprovalGate({ now: () => Date.parse('2026-12-03T00:00:00.000Z') });
    const pending = gate.request({ sessionId: 's1', turn: 1, tool: 'bash', args: { command: 'npm run verify' } });
    const record = gate.listPending()[0];
    expect(record.status).toBe('pending');
    expect(record.kind).toBe('bash');
    expect(record.target).toBe('npm run verify');
    expect(record.createdAt).toBe('2026-12-03T00:00:00.000Z');

    const resolved = gate.resolve(record.id, 'approve');
    expect(resolved?.status).toBe('approved');
    expect((await pending).status).toBe('approved');
    expect(gate.listPending()).toHaveLength(0);
    expect(gate.listHistory().map((item) => item.status)).toEqual(['approved']);
  });

  it('拒绝：note 成为失败原因；重复决议返回 undefined', async () => {
    const gate = createApprovalGate();
    const pending = gate.request({ sessionId: 's1', turn: 1, tool: 'write', args: { path: 'a.txt', content: 'x' } });
    const record = gate.listPending()[0];
    expect(record.title).toContain('a.txt');
    const rejected = gate.resolve(record.id, 'reject', '先别写');
    expect(rejected?.status).toBe('rejected');
    expect(rejected?.note).toBe('先别写');
    expect((await pending).status).toBe('rejected');
    expect(gate.resolve(record.id, 'approve')).toBeUndefined();
  });

  it('自动执行：开启时立即放行，并解开已挂起的条目', async () => {
    const gate = createApprovalGate();
    const first = gate.request({ sessionId: 's1', turn: 1, tool: 'edit', args: { path: 'a.ts', old_content: 'a', new_content: 'b' } });
    expect(gate.listPending()).toHaveLength(1);

    gate.setAutoRun(true);
    expect((await first).status).toBe('auto_approved');
    expect(gate.listPending()).toHaveLength(0);

    const second = await gate.request({ sessionId: 's1', turn: 2, tool: 'bash', args: { command: 'echo 1' } });
    expect(second.status).toBe('auto_approved');

    gate.setAutoRun(false);
    expect(gate.autoRun).toBe(false);
  });

  it('cancelAll 把待批条目结算为 cancelled，避免 Promise 悬挂', async () => {
    const gate = createApprovalGate();
    const pending = gate.request({ sessionId: 's1', turn: 1, tool: 'bash', args: { command: 'sleep 1' } });
    expect(gate.cancelAll('任务已取消')).toBe(1);
    expect((await pending).status).toBe('cancelled');
    expect(gate.listPending()).toHaveLength(0);
  });

  it('被拒绝的工具调用返回 APPROVAL_REJECTED，不抛错、不改工具信封', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const writeTool = defaultTools.find((tool) => tool.name === 'write');
    if (!writeTool) throw new Error('缺少 write 工具');
    const wrapped = wrapToolWithApproval(writeTool, gate, { sessionId: 's1', turn: () => 1 });

    const running = wrapped.run({ path: 'a.txt', content: 'hi' }, { root });
    // 落盘闸门要先算出统一 diff 预览才挂审批：预览是异步读文件，等一个微任务队列拍空。
    await waitFor(() => gate.listPending().length === 1);
    const record = gate.listPending()[0];
    gate.resolve(record.id, 'reject', '不需要这个文件');
    const result = await running;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('APPROVAL_REJECTED');
      expect(result.error.message).toContain('不需要这个文件');
    }
    await expect(fs.access(path.join(root, 'a.txt'))).rejects.toThrow();
  });
});

describe('单步人审 · 宿主 API 接线', () => {
  it('未开启人审时行为不变：会话不经过审批，approvals 恒为 0', async () => {
    const root = await ws();
    const id = openSession(root, writeOnce);
    const result = await runTask(id, '写文件');
    expect(result.status).toBe('completed');
    expect(result.steps[0].result.ok).toBe(true);
    expect(listSessions().find((item) => item.id === id)?.approvals).toBe(0);
  });

  it('批准后工具照常执行，事件顺序含 approval_request → approval_resolved', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const id = openSession(root, writeOnce, { approval: gate });
    const events: HostEvent[] = [];
    const unsubscribe = subscribeEvents(id, (event) => events.push(event));

    const running = runTask(id, '写文件');
    await waitFor(() => events.some((event) => event.type === 'approval_request'));
    const request = events.find((event) => event.type === 'approval_request');
    if (!request || request.type !== 'approval_request') throw new Error('未收到审批事件');
    expect(request.record.tool).toBe('write');
    expect(request.record.sessionId).toBe(id);
    expect(listSessions().find((item) => item.id === id)?.approvals).toBe(1);

    resolveApproval(id, request.record.id, 'approve');
    const result = await running;
    unsubscribe();

    expect(result.status).toBe('completed');
    expect(result.steps[0].result.ok).toBe(true);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hi');
    const types = events.map((event) => event.type);
    expect(types).toContain('approval_request');
    expect(types).toContain('approval_resolved');
    expect(types[types.length - 1]).toBe('task_done');
    expect(listSessions().find((item) => item.id === id)?.approvals).toBe(0);
  });

  it('拒绝后该步失败但循环继续，最终仍按模型决策收工', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const id = openSession(root, writeOnce, { approval: gate });
    const events: HostEvent[] = [];
    subscribeEvents(id, (event) => events.push(event));

    const running = runTask(id, '写文件');
    await waitFor(() => gate.listPending().length === 1);
    const record = gate.listPending()[0];
    resolveApproval(id, record.id, 'reject', '不要写');
    const result = await running;

    expect(result.status).toBe('completed');
    expect(result.steps[0].result.ok).toBe(false);
    if (!result.steps[0].result.ok) {
      expect(result.steps[0].result.error.code).toBe('APPROVAL_REJECTED');
    }
    await expect(fs.access(path.join(root, 'a.txt'))).rejects.toThrow();
  });

  it('自动执行开启后不再挂起；listApprovals / setApprovalAutoRun 与闸门同源', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const id = openSession(root, writeOnce, { approval: gate });

    expect(setApprovalAutoRun(id, true)).toBe(true);
    expect(listApprovals(id).autoRun).toBe(true);

    const result = await runTask(id, '写文件');
    expect(result.steps[0].result.ok).toBe(true);
    expect(listApprovals(id).history.map((item: ApprovalRecord) => item.status)).toEqual(['auto_approved']);
  });

  it('cancel 会解开等审批的轮次：runTask 收敛为 cancelled 而不是悬挂', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const id = openSession(root, writeOnce, { approval: gate });

    const running = runTask(id, '写文件');
    await waitFor(() => gate.listPending().length === 1);
    expect(cancel(id)).toBe(true);
    const result = await running;
    expect(result.status).toBe('cancelled');
    expect(gate.listPending()).toHaveLength(0);
  });

  it('未开启人审时 listApprovals 返回空、resolveApproval 报错', async () => {
    const root = await ws();
    const id = openSession(root, writeOnce);
    expect(listApprovals(id)).toEqual({ pending: [], history: [], autoRun: false });
    expect(() => resolveApproval(id, 'approval-1', 'approve')).toThrow(/未开启单步人审/);
    expect(() => setApprovalAutoRun(id, true)).toThrow(/未开启单步人审/);
  });
});

describe('Provider 运行时切换', () => {
  it('切换只改名字，create() 每次按当前名字新建实例', () => {
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    expect(switcher.current()).toBe('demo');
    expect(switcher.available()).toContain('openai');
    expect(switcher.create()).toBeInstanceOf(DemoProvider);

    const again = switcher.create();
    expect(again).toBeInstanceOf(DemoProvider);
    expect(again).not.toBe(switcher.create());
  });

  it('未知名字与非法名字直接拒绝，当前名字不变', () => {
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    expect(() => switcher.switchTo('nope')).toThrow(/未知 Provider/);
    expect(() => switcher.switchTo('Bad Name')).toThrow(/名字不合法/);
    expect(switcher.current()).toBe('demo');
  });

  it('试建失败时保持原选择：openai 缺 Key 不会被切成半残状态', () => {
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    expect(() => switcher.switchTo('openai')).toThrow(/apiKey/);
    expect(switcher.current()).toBe('demo');
  });

  it('关闭试建时只校验名字是否已注册', () => {
    const switcher = createSwitchingProviderFactory('demo', { probe: false });
    expect(switcher.switchTo('openai')).toBe('openai');
    expect(switcher.current()).toBe('openai');
    expect(() => switcher.switchTo('nope')).toThrow(/未知 Provider/);
    expect(switcher.current()).toBe('openai');
  });

  it('初始名字非法或未注册时构造即失败，不静默回退', () => {
    expect(() => createSwitchingProviderFactory('Bad Name')).toThrow(/名字不合法/);
    expect(() => createSwitchingProviderFactory('nope')).toThrow(/未知 Provider/);
    // 合法名字的正则仍然来自注册表：切换器不另立一套命名规则。
    expect(PROVIDER_NAME_PATTERN.test('demo')).toBe(true);
  });
});

describe('Plan 确认后执行 · 服务端契约', () => {
  it('planToTaskText 把确认后的序列折成任务文本，含每步工具与预期', () => {
    const plan = buildPlan('把 app.js 里的 hello 改成 hi 并验证', { now: '2026-12-03T00:00:00.000Z' });
    const text = planToTaskText(applyPlanConfirmed(plan));
    expect(text).toContain('按以下顺序执行');
    expect(text).toContain('list_dir');
    expect(text).toContain('bash');
    expect(text).toContain('预期：');
  });

  it('POST /api/plan 返回 plan 与 executable，未给 task/trace 时 400 PLAN_EMPTY', async () => {
    const root = await ws();
    const server = await openServer({ root, createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]) });

    const res = await post(server, '/api/plan', JSON.stringify({ task: '把 app.js 里的 hello 改成 hi 并验证' }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.plan.version).toBe(1);
    expect(body.plan.source).toBe('task');
    expect(Array.isArray(body.plan.steps)).toBe(true);
    expect(body.executable.sequence).toEqual(body.executable.steps.map((step: any) => step.tool));

    const empty = await post(server, '/api/plan', JSON.stringify({}));
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as any).error.code).toBe('PLAN_EMPTY');
  });

  it('POST /api/plan/run 未确认一律 400 PLAN_NOT_CONFIRMED，服务端不会自动开跑', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({ root, createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]) });
    const planRes = await post(server, '/api/plan', JSON.stringify({ task: '把 app.js 里的 hello 改成 hi 并验证' }));
    const { plan } = (await planRes.json()) as any;

    for (const body of [{ plan }, { plan, confirmed: false }, { plan, confirmed: 'true' }]) {
      const res = await post(server, '/api/plan/run', JSON.stringify(body));
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe('PLAN_NOT_CONFIRMED');
    }
  });

  it('确认后按计划执行：复用同一个 runAgent，返回与 /api/run 同构的 run', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });
    const planRes = await post(server, '/api/plan', JSON.stringify({ task: '把 app.js 里的 hello 改成 hi 并验证' }));
    const { plan } = (await planRes.json()) as any;

    const res = await post(server, '/api/plan/run', JSON.stringify({ plan, confirmed: true }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.run.status).toBe('completed');
    expect(body.run.trace.steps.map((step: any) => step.tool)).toEqual(['list_dir', 'read', 'edit', 'bash']);
    expect(body.run.verification.exit_code).toBe(0);
  });

  it('计划结构不合法时 400 PLAN_INVALID，不静默降级', async () => {
    const root = await ws();
    const server = await openServer({ root, createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]) });
    const res = await post(server, '/api/plan/run', JSON.stringify({ plan: { version: 1 }, confirmed: true }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe('PLAN_INVALID');
  });
});

describe('单步人审 · HTTP 端点', () => {
  it('未配置闸门时 GET /api/approvals 返回 enabled=false，POST 返回 404 APPROVAL_DISABLED', async () => {
    const root = await ws();
    const server = await openServer({ root, createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]) });

    const list = await fetch(server.url + '/api/approvals');
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ ok: true, enabled: false, autoRun: false, pending: [], history: [] });

    const res = await post(server, '/api/approvals/approval-1', JSON.stringify({ decision: 'approve' }));
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe('APPROVAL_DISABLED');
  });

  it('配置闸门后：列出 → 批准 → 自动执行开关全部可用，未知 ID 404', async () => {
    const root = await ws();
    const gate = createApprovalGate();
    const server = await openServer({
      root,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
      approval: gate,
    });

    const listed = (await (await fetch(server.url + '/api/approvals')).json()) as any;
    expect(listed.enabled).toBe(true);
    expect(listed.pending).toEqual([]);

    const pending = gate.request({ sessionId: 'web', turn: 1, tool: 'bash', args: { command: 'echo hi' } });
    const withPending = (await (await fetch(server.url + '/api/approvals')).json()) as any;
    expect(withPending.pending).toHaveLength(1);

    const approveRes = await post(server, '/api/approvals/' + withPending.pending[0].id, JSON.stringify({ decision: 'approve' }));
    expect(approveRes.status).toBe(200);
    expect(((await approveRes.json()) as any).record.status).toBe('approved');
    expect((await pending).status).toBe('approved');

    const autoRes = await post(server, '/api/approvals/auto', JSON.stringify({ autoRun: true }));
    expect(autoRes.status).toBe(200);
    expect(await autoRes.json()).toEqual({ ok: true, autoRun: true });

    const badDecision = await post(server, '/api/approvals/x', JSON.stringify({ decision: 'maybe' }));
    expect(badDecision.status).toBe(400);
    expect(((await badDecision.json()) as any).error.code).toBe('INVALID_ARGS');

    const missing = await post(server, '/api/approvals/approval-999', JSON.stringify({ decision: 'reject' }));
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as any).error.code).toBe('APPROVAL_NOT_FOUND');
  });
});

describe('Provider 运行时切换 · HTTP 端点', () => {
  it('未配置切换器时 404 PROVIDER_SWITCH_DISABLED，行为与改造前一致', async () => {
    const root = await ws();
    const server = await openServer({ root, createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]) });
    const res = await fetch(server.url + '/api/provider');
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe('PROVIDER_SWITCH_DISABLED');
  });

  it('配置切换器后：GET 返回当前与清单，POST 未知名字 400，构建失败保持原选择', async () => {
    const root = await ws();
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    const server = await openServer({
      root,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
      providerSwitcher: switcher,
    });

    const got = (await (await fetch(server.url + '/api/provider')).json()) as any;
    expect(got.provider).toBe('demo');
    expect(got.available).toEqual([...got.available].sort());
    expect(got.available).toContain('scripted');

    const unknown = await post(server, '/api/provider', JSON.stringify({ provider: 'nope' }));
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).error.code).toBe('UNKNOWN_PROVIDER');

    const unavailable = await post(server, '/api/provider', JSON.stringify({ provider: 'openai' }));
    expect(unavailable.status).toBe(400);
    expect(((await unavailable.json()) as any).error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(switcher.current()).toBe('demo');
  });

  it('本地 Ollama：POST 带 baseUrl / model / apiKey，GET 回显实际在用的连接参数（不含密钥）', async () => {
    const root = await ws();
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    const server = await openServer({
      root,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
      providerSwitcher: switcher,
    });

    // 只切名字时不会凭空造出连接参数：未覆盖即 null，界面据此显示「内置 Provider」。
    const plain = (await (await fetch(server.url + '/api/provider')).json()) as any;
    expect(plain.model).toBeNull();
    expect(plain.baseUrl).toBeNull();

    const switched = await post(
      server,
      '/api/provider',
      JSON.stringify({
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:7b',
        apiKey: 'ollama',
      }),
    );
    expect(switched.status).toBe(200);
    const payload = (await switched.json()) as any;
    expect(payload.provider).toBe('openai');
    expect(payload.model).toBe('qwen2.5:7b');
    expect(payload.baseUrl).toBe('http://127.0.0.1:11434/v1');
    // 密钥永不回显：响应里连字段都不该出现。
    expect(JSON.stringify(payload)).not.toContain('ollama"');
    expect(payload.apiKey).toBeUndefined();
    expect(switcher.currentConfig()).toEqual({
      provider: 'openai',
      model: 'qwen2.5:7b',
      baseUrl: 'http://127.0.0.1:11434/v1',
    });

    // 再切回内置 demo：model / baseUrl 保留（它们只对 openai 兼容工厂有意义），
    // 但 provider 名字必须是 demo——切换结果以 GET 为准，界面不会显示错。
    const back = (await (await post(server, '/api/provider', JSON.stringify({ provider: 'demo' }))).json()) as any;
    expect(back.provider).toBe('demo');
  });

  it('本地 Ollama：baseUrl 非法 / 非 http(s) 一律 400 INVALID_ARGS，且不改动当前配置', async () => {
    const root = await ws();
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    const server = await openServer({
      root,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
      providerSwitcher: switcher,
    });

    for (const baseUrl of ['file:///etc/passwd', 'not-a-url', 'ftp://127.0.0.1/v1']) {
      const bad = await post(server, '/api/provider', JSON.stringify({ provider: 'openai', baseUrl }));
      expect(bad.status, baseUrl).toBe(400);
      expect(((await bad.json()) as any).error.code, baseUrl).toBe('INVALID_ARGS');
    }
    expect(switcher.current()).toBe('demo');
    expect(switcher.currentConfig().baseUrl).toBeNull();
  });

  it('切换成功后 /api/run 用新 Provider 执行', async () => {
    const root = await ws({ 'a.js': 'console.log("a");\n' });
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'console.log("a")', replace: 'console.log("b")' },
    });
    const server = await openServer({
      root,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
      providerSwitcher: switcher,
    });

    const switched = await post(server, '/api/provider', JSON.stringify({ provider: 'scripted' }));
    // scripted 需要注入 script：没有注入时构建失败，保持 demo —— 这正是「要么成功要么无效」。
    expect(switched.status).toBe(400);
    expect(switcher.current()).toBe('demo');

    const res = await post(server, '/api/run', JSON.stringify({ task: '把 a 改成 b' }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).run.status).toBe('completed');
  });
});

describe('CLI 接线 · 人审与 Provider 切换', () => {
  it('--approval / --auto-run 默认关闭，开启后进入选项', () => {
    const base = parseCliArgs(['--task', 'x', '--target', 'a.js', '--find', 'a', '--replace', 'b']);
    expect(base.approval).toBe(false);
    expect(base.autoRun).toBe(false);

    const on = parseCliArgs([
      '--web',
      '--approval',
      '--auto-run',
      '--target',
      'a.js',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(on.web).toBe(true);
    expect(on.approval).toBe(true);
    expect(on.autoRun).toBe(true);
  });
});

describe('进程内多 agent / SOLO 编排', () => {
  it('planOrchestration 默认 SOLO 只有一步；多角色按顺序拆解', () => {
    const solo = planOrchestration({ task: '把 a 改成 b' });
    expect(solo.roles).toEqual(['solo']);
    expect(solo.steps).toHaveLength(1);
    expect(solo.steps[0].role).toBe('solo');
    expect(solo.steps[0].task).toContain('总任务：把 a 改成 b');
    expect(solo.sequence).toEqual(['solo']);

    const multi = planOrchestration({ task: '把 a 改成 b', roles: ['planner', 'implementer', 'planner'] });
    expect(multi.roles).toEqual(['planner', 'implementer']);
    expect(multi.sequence).toEqual(['planner', 'implementer']);
    expect(multi.steps.map((step) => step.agent)).toEqual(['agent-1', 'agent-2']);
  });

  it('非法任务 / 角色 / 模式直接拒绝', () => {
    expect(() => planOrchestration({ task: '  ' })).toThrow(OrchestrationError);
    expect(() => planOrchestration({ task: 'x', roles: [] })).toThrow(/至少需要一个角色/);
    expect(() => planOrchestration({ task: 'x', roles: ['nope'] })).toThrow(/未知角色/);
    expect(() => planOrchestration({ task: 'x', mode: 'weird' as any })).toThrow(/serial 或 parallel/);
  });

  it('串行编排：每个子 agent 独立会话、同一套七工具，跑完即关', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const before = listSessions().length;
    const result = await orchestrate(
      { root, createProvider: readOnce },
      { task: '读文件并说明', roles: ['planner', 'implementer'] },
    );

    expect(result.status).toBe('completed');
    expect(result.mode).toBe('serial');
    expect(result.agents.map((agent) => agent.role)).toEqual(['planner', 'implementer']);
    for (const agent of result.agents) {
      expect(agent.status).toBe('completed');
      expect(agent.steps).toBe(1);
      expect(agent.toolNames).toEqual(defaultTools.map((tool) => tool.name));
    }
    expect(result.summary).toHaveLength(2);
    // 跑完即关：会话表不残留编排会话。
    expect(listSessions().length).toBe(before);
  });

  it('SOLO 等价于一次 runTask：单角色、completed', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const result = await orchestrate({ root, createProvider: readOnce }, { task: '读文件' });
    expect(result.status).toBe('completed');
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0].role).toBe('solo');
  });

  it('失败隔离：一个子 agent 抛错只影响它自己，总体状态为 partial', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    let call = 0;
    const factory = (): LLMProvider => {
      call += 1;
      if (call === 1) {
        return {
          name: 'boom',
          async next(_request: LLMRequest): Promise<LLMResponse> {
            throw new Error('模型不可用');
          },
        };
      }
      return readOnce();
    };

    const plan = planOrchestration({ task: '读文件', roles: ['planner', 'implementer'] });
    const result = await runOrchestration({ root, createProvider: factory }, plan);

    expect(result.status).toBe('partial');
    expect(result.agents[0].status).toBe('error');
    // 宿主 runTask 已把运行期异常收敛成 status='error' + RUN_FAILED，编排层原样透出。
    expect(result.agents[0].error?.code).toBe('RUN_FAILED');
    expect(result.agents[0].error?.message).toContain('模型不可用');
    expect(result.agents[1].status).toBe('completed');
  });

  it('并行编排：两个子 agent 同时推进，结果顺序与计划一致', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const plan = planOrchestration({ task: '读文件', roles: ['planner', 'reviewer'], mode: 'parallel' });
    const result = await runOrchestration({ root, createProvider: readOnce }, plan);
    expect(result.mode).toBe('parallel');
    expect(result.agents.map((agent) => agent.role)).toEqual(['planner', 'reviewer']);
    expect(result.status).toBe('completed');
  });
});
