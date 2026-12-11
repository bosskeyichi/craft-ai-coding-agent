import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import {
  HOST_SESSION_ID_PATTERN,
  HostApiError,
  cancel,
  closeSession,
  createAgentSession,
  listSessions,
  runTask,
  subscribeEvents,
} from '../backend/src/index';
import type { HostEvent } from '../backend/src/index';
import { defaultTools } from '../backend/src/tools/registry';
import type { ToolDefinition } from '../backend/src/tools/types';
import { succeed } from '../backend/src/tools/types';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import type { LLMProvider, LLMRequest, LLMResponse } from '../backend/src/llm/provider';

const roots: string[] = [];
const created: string[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

/** 建会话并登记，保证用例失败也能关掉，避免内存会话串到下一个用例。 */
function openSession(root: string, createProvider: () => LLMProvider, extra: Record<string, unknown> = {}): string {
  const id = createAgentSession({ root, createProvider, ...extra });
  created.push(id);
  return id;
}

afterEach(async () => {
  while (created.length > 0) {
    const id = created.pop();
    if (id) closeSession(id);
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

/** 只读一步就收工的脚本：read a.txt → 完成。 */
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

/** 记录并发进出，用来断言「同会话串行 / 跨会话并行」。 */
function makeTracker() {
  const state = { active: 0, max: 0, overlaps: 0 };
  return {
    state,
    enter() {
      state.active += 1;
      if (state.active > 1) state.overlaps += 1;
      state.max = Math.max(state.max, state.active);
    },
    leave() {
      state.active -= 1;
    },
  };
}

/** 每次 next() 都先占位等待一会儿再收工，便于观察并发关系。 */
class DelayProvider implements LLMProvider {
  readonly name = 'delay';
  constructor(
    private readonly delayMs: number,
    private readonly tracker: ReturnType<typeof makeTracker>,
  ) {}
  async next(_request: LLMRequest): Promise<LLMResponse> {
    this.tracker.enter();
    await sleep(this.delayMs);
    this.tracker.leave();
    return { toolCalls: [], done: true, content: '完成' };
  }
}

describe('Host API · 会话生命周期', () => {
  it('createAgentSession 返回 sessionId，listSessions 给出根目录与七工具名', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);

    expect(typeof id).toBe('string');
    expect(HOST_SESSION_ID_PATTERN.test(id)).toBe(true);

    const info = listSessions().find((item) => item.id === id);
    expect(info).toBeDefined();
    expect(info?.root).toBe(root);
    expect(info?.turns).toBe(0);
    expect(info?.running).toBe(false);
    expect([...(info?.toolNames ?? [])].sort()).toEqual([
      'bash',
      'edit',
      'glob',
      'grep',
      'list_dir',
      'read',
      'write',
    ]);
    expect(info?.toolNames).toHaveLength(defaultTools.length);
    expect(typeof info?.createdAt).toBe('string');
  });

  it('closeSession 关闭后会话消失，再次操作返回稳定错误码', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);

    expect(closeSession(id)).toBe(true);
    expect(closeSession(id)).toBe(false);
    expect(listSessions().some((item) => item.id === id)).toBe(false);

    await expect(runTask(id, '读文件')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    expect(() => subscribeEvents(id, () => {})).toThrow(HostApiError);
  });

  it('会话 ID 可指定；非法与重复 ID 直接拒绝', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce, { id: 'trae-session_1' });
    expect(id).toBe('trae-session_1');

    expect(() => createAgentSession({ root, createProvider: readOnce, id: 'trae-session_1' })).toThrow(
      /会话 ID 已存在/,
    );
    expect(() => createAgentSession({ root, createProvider: readOnce, id: '../escape' })).toThrow(
      /会话 ID 只能包含/,
    );
  });

  it('缺少 root / createProvider / 非法 maxSteps 都报 INVALID_OPTIONS', () => {
    expect(() =>
      createAgentSession({ root: '  ', createProvider: readOnce }),
    ).toThrow(/root 必须是非空字符串/);
    expect(() =>
      createAgentSession({ root: '.', createProvider: undefined as unknown as () => LLMProvider }),
    ).toThrow(/createProvider/);
    expect(() =>
      createAgentSession({ root: '.', createProvider: readOnce, maxSteps: 0 }),
    ).toThrow(/maxSteps 必须是正整数/);
  });
});

describe('Host API · 工具集', () => {
  it('宿主可传入自己的工具集，执行时只用这些工具', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const echoTool: ToolDefinition<{ text: string }> = {
      name: 'echo',
      stage: 'survey',
      description: '把输入原样返回',
      parameters: { type: 'object', properties: { text: { type: 'string', description: '文本' } } },
      async run(args) {
        return succeed('survey', 'echo', { text: args.text }, `echo: ${args.text}`);
      },
    };

    const id = openSession(
      root,
      () =>
        new ScriptedProvider([
          { toolCalls: [callTool('echo', { text: 'hi' })] },
          { toolCalls: [], done: true, content: '完成' },
        ]),
      { tools: [echoTool] },
    );

    const result = await runTask(id, '调用自定义工具');
    expect(result.status).toBe('completed');
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].tool).toBe('echo');
    expect(result.steps[0].result.ok).toBe(true);
    expect(listSessions().find((item) => item.id === id)?.toolNames).toEqual(['echo']);
  });

  it('重复工具名在建会话时就拒绝，不会到运行期才炸', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    expect(() =>
      createAgentSession({ root, createProvider: readOnce, tools: [defaultTools[3], defaultTools[3]] }),
    ).toThrow(/重复的工具名：read/);
  });
});

describe('Host API · 连续 runTask 与并发', () => {
  it('同一会话连续 runTask，turn 从 1 递增，步骤数与结果稳定', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    let round = 0;
    const id = openSession(root, () => {
      round += 1;
      return readOnce();
    });

    const first = await runTask(id, '第一轮');
    const second = await runTask(id, '第二轮');

    expect(first.turn).toBe(1);
    expect(second.turn).toBe(2);
    expect(first.status).toBe('completed');
    expect(second.status).toBe('completed');
    expect(first.steps.map((step) => step.tool)).toEqual(['read']);
    expect(second.steps.map((step) => step.tool)).toEqual(['read']);
    expect(round).toBe(2); // 每轮新建 Provider
    expect(listSessions().find((item) => item.id === id)?.turns).toBe(2);
  });

  it('同一会话并发调用串行执行，不重叠', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const tracker = makeTracker();
    const id = openSession(root, () => new DelayProvider(20, tracker));

    const [a, b] = await Promise.all([runTask(id, '任务 A'), runTask(id, '任务 B')]);

    expect(tracker.state.max).toBe(1);
    expect(tracker.state.overlaps).toBe(0);
    // 轮次号按调用顺序分配，完成顺序与之一致
    expect([a.turn, b.turn]).toEqual([1, 2]);
  });

  it('不同会话可并行执行', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const tracker = makeTracker();
    const first = openSession(root, () => new DelayProvider(40, tracker));
    const second = openSession(root, () => new DelayProvider(40, tracker));

    const started = Date.now();
    await Promise.all([runTask(first, '并行 A'), runTask(second, '并行 B')]);
    const elapsed = Date.now() - started;

    expect(tracker.state.max).toBeGreaterThanOrEqual(2);
    // 串行跑两轮至少 80ms；并行应明显更短（留足 Windows 计时抖动余量）
    expect(elapsed).toBeLessThan(80);
  });

  it('上一轮失败不会卡住队列，后续 runTask 仍能执行', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    let call = 0;
    const id = openSession(root, () => {
      call += 1;
      if (call === 1) {
        return {
          name: 'broken',
          async next() {
            throw new Error('模型不可用');
          },
        } as LLMProvider;
      }
      return readOnce();
    });

    const failed = await runTask(id, '会失败的一轮');
    const recovered = await runTask(id, '恢复的一轮');

    expect(failed.status).toBe('error');
    expect(recovered.status).toBe('completed');
    expect(recovered.turn).toBe(2);
  });
});

describe('Host API · 事件订阅', () => {
  it('事件顺序为 task_start → stream → step → task_done，退订后不再收到', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);
    const events: HostEvent[] = [];
    const off = subscribeEvents(id, (event) => events.push(event));

    await runTask(id, '读文件');

    expect(events[0].type).toBe('task_start');
    expect(events[events.length - 1].type).toBe('task_done');
    const types = events.map((event) => event.type);
    expect(types).toContain('stream');
    expect(types).toContain('step');
    expect(types.indexOf('task_start')).toBeLessThan(types.indexOf('step'));
    expect(types.lastIndexOf('step')).toBeLessThan(types.indexOf('task_done'));

    const start = events[0];
    expect(start.type === 'task_start' && start.task).toBe('读文件');
    expect(start.type === 'task_start' && start.turn).toBe(1);
    expect(start.type === 'task_start' && start.tools).toHaveLength(7);

    const stepEvent = events.find((event) => event.type === 'step');
    expect(stepEvent && stepEvent.type === 'step' && stepEvent.step.tool).toBe('read');
    expect(stepEvent && stepEvent.type === 'step' && stepEvent.step.index).toBe(0);

    const doneEvent = events.find((event) => event.type === 'task_done');
    expect(doneEvent && doneEvent.type === 'task_done' && doneEvent.result.status).toBe('completed');

    off();
    off(); // 退订幂等
    const before = events.length;
    await runTask(id, '再读一次');
    expect(events.length).toBe(before);
  });

  it('监听器抛错不影响本轮运行，也不影响其他监听器', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);
    let good = 0;
    subscribeEvents(id, () => {
      throw new Error('监听器自己炸了');
    });
    subscribeEvents(id, () => {
      good += 1;
    });

    const result = await runTask(id, '读文件');
    expect(result.status).toBe('completed');
    expect(good).toBeGreaterThan(0);
  });

  it('事件里的 stream 载荷就是内核 StreamEvent（text / tool_call / done）', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(
      root,
      () =>
        new ScriptedProvider([
          { toolCalls: [callTool('read', { path: 'a.txt' })], content: '准备读取' },
          { toolCalls: [], done: true, content: '完成' },
        ]),
    );
    const streamTypes: string[] = [];
    subscribeEvents(id, (event) => {
      if (event.type === 'stream') streamTypes.push(event.event.type);
    });

    await runTask(id, '读文件');
    expect(streamTypes).toContain('text');
    expect(streamTypes).toContain('tool_call');
    expect(streamTypes).toContain('done');
  });
});

describe('Host API · 取消', () => {
  it('没有运行中的任务时 cancel 返回 false', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);
    expect(cancel(id)).toBe(false);
    expect(cancel('not-exist')).toBe(false);
  });

  it('cancel 中断正在执行的循环，保留已完成的步，并可继续跑下一轮', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    let stopped = false;
    const id = openSession(root, () => ({
      name: 'gated',
      async next(): Promise<LLMResponse> {
        calls += 1;
        // 取消后新建的 Provider 直接收工，证明会话还能继续用。
        if (stopped) return { toolCalls: [], done: true, content: '完成' };
        // 第一步正常出工具；之后卡在 gate 上，等用例取消后再放行。
        if (calls === 1) return { toolCalls: [callTool('read', { path: 'a.txt' })] };
        await gate;
        return { toolCalls: [callTool('read', { path: 'a.txt' })] };
      },
    }));

    const events: HostEvent[] = [];
    subscribeEvents(id, (event) => events.push(event));
    const running = runTask(id, '会被取消的一轮');
    await waitFor(() => events.some((event) => event.type === 'step'));
    expect(cancel(id)).toBe(true);
    stopped = true;
    release();
    const result = await running;

    expect(result.status).toBe('cancelled');
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].tool).toBe('read');
    expect(result.error).toBeUndefined();
    expect(events[events.length - 1].type).toBe('task_done');
    const done = events[events.length - 1];
    expect(done.type === 'task_done' && done.result.status).toBe('cancelled');

    // 取消后可继续：下一轮是新 Provider，正常收工
    const next = await runTask(id, '取消后再来一轮');
    expect(next.turn).toBe(2);
    expect(next.status).toBe('completed');
  });

  it('closeSession 会取消运行中的任务，之后调用报 SESSION_NOT_FOUND', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const id = openSession(root, () => ({
      name: 'gated',
      async next(): Promise<LLMResponse> {
        await gate;
        return { toolCalls: [], done: true, content: '完成' };
      },
    }));

    const running = runTask(id, '关闭时还在跑');
    await sleep(10);
    expect(closeSession(id)).toBe(true);
    release();
    const result = await running;
    expect(result.status).toBe('cancelled');

    await expect(runTask(id, '再跑')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  });
});

describe('Host API · 参数校验与结果载荷', () => {
  it('空任务与非法 maxSteps 直接拒绝', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);

    await expect(runTask(id, '   ')).rejects.toMatchObject({ code: 'EMPTY_TASK' });
    await expect(runTask(id, '任务', { maxSteps: 0 })).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
    });
    expect(listSessions().find((item) => item.id === id)?.turns).toBe(0);
  });

  it('默认只回 finalMessage；includeMessages=true 才带回 messages', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);

    const slim = await runTask(id, '第一轮');
    expect(slim.finalMessage).toBe('完成');
    expect(slim.messages).toBeUndefined();

    const full = await runTask(id, '第二轮', { includeMessages: true });
    expect(Array.isArray(full.messages)).toBe(true);
    expect(full.messages?.length).toBeGreaterThan(1);
    expect(full.messages?.[0]).toMatchObject({ role: 'user', content: '第二轮' });
  });

  it('trace 选项复用 3.6 的实现，不传时结果里没有 trace', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, readOnce);

    const plain = await runTask(id, '无 trace');
    expect(plain.trace).toBeUndefined();

    const traced = await runTask(id, '带 trace', { trace: {} });
    expect(traced.trace?.version).toBe(1);
    expect(traced.trace?.task).toBe('带 trace');
    expect(traced.trace?.stepCount).toBe(1);
    expect(traced.trace?.steps[0].tool).toBe('read');
  });

  it('Provider 抛错收敛为 status=error，不 reject', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = openSession(root, () => ({
      name: 'broken',
      async next(): Promise<LLMResponse> {
        throw new Error('网关 502');
      },
    }));

    const result = await runTask(id, '会失败的一轮');
    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('RUN_FAILED');
    expect(result.error?.message).toContain('网关 502');
    expect(result.steps).toEqual([]);
  });

  it('本轮 maxSteps 与 systemPrompt 覆盖会话默认值', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const prompts: (string | undefined)[] = [];
    const id = openSession(
      root,
      () => ({
        name: 'capture',
        async next(request: LLMRequest): Promise<LLMResponse> {
          prompts.push(request.system);
          return { toolCalls: [], done: true, content: '完成' };
        },
      }),
      { maxSteps: 3, systemPrompt: '会话默认提示' },
    );

    await runTask(id, '用默认提示');
    await runTask(id, '用本轮提示', { systemPrompt: '本轮专用提示' });

    expect(prompts).toEqual(['会话默认提示', '本轮专用提示']);
  });
});

describe('Host API · 边界', () => {
  it('源码不读环境变量、不发网络请求，也不新增工具', async () => {
    const source = await fs.readFile(
      path.resolve(import.meta.dirname, '../backend/src/host/api.ts'),
      'utf8',
    );
    expect(source).not.toContain('process.env');
    expect(source).not.toContain('node:http');
    expect(source).not.toContain('node:https');
    expect(source).not.toContain('fetch(');
    expect(source).toContain("from '../tools/registry'");
    // 工具集合来自注册表默认值，不在宿主层另立工具
    expect(source).toContain('defaultTools');
    expect(defaultTools.map((tool) => tool.name).sort()).toEqual([
      'bash',
      'edit',
      'glob',
      'grep',
      'list_dir',
      'read',
      'write',
    ]);
  });

  it('index.ts 对外导出六个宿主 API 函数', async () => {
    const source = await fs.readFile(path.resolve(import.meta.dirname, '../backend/src/index.ts'), 'utf8');
    for (const name of [
      'createAgentSession',
      'runTask',
      'cancel',
      'subscribeEvents',
      'listSessions',
      'closeSession',
    ]) {
      expect(source).toContain(name);
    }
    expect(typeof createAgentSession).toBe('function');
    expect(typeof runTask).toBe('function');
    expect(typeof cancel).toBe('function');
    expect(typeof subscribeEvents).toBe('function');
    expect(typeof listSessions).toBe('function');
    expect(typeof closeSession).toBe('function');
  });
});
