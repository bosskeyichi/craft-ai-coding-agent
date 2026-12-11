import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import {
  CHARS_PER_TOKEN,
  DEFAULT_KEEP_RECENT_TURNS,
  DEFAULT_MAX_SUMMARY_CHARS,
  OMITTED_MARKER_PREFIX,
  buildOmittedMarker,
  compressMessages,
  estimateMessagesTokens,
  estimateTokens,
} from '../backend/src/index';
import {
  cancel,
  closeSession,
  createAgentSession,
  listSessions,
  runTask,
} from '../backend/src/index';
import type { LLMMessage, LLMRequest, LLMResponse } from '../backend/src/llm/provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import { succeed, fail } from '../backend/src/tools/types';
import type { ToolResult } from '../backend/src/tools/types';

const roots: string[] = [];
const created: string[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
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

function user(content: string): LLMMessage {
  return { role: 'user', content };
}

function assistant(content: string): LLMMessage {
  return { role: 'assistant', content };
}

function toolMessage(tool: string, result: ToolResult, id = 'call_1'): LLMMessage {
  return { role: 'tool', content: result.text, name: tool, tool_call_id: id, result };
}

function readOk(content: string): ToolResult {
  return succeed('understand', 'read', { path: 'a.txt', content, total_lines: 1 }, `read:${content}`);
}

function editFail(): ToolResult {
  return fail('modify', 'edit', { code: 'EDIT_NO_MATCH', message: '未命中' });
}

/** 构造 n 轮，每轮 user + 一条 read 成功 + assistant 收尾。 */
function turnsOf(n: number, suffix = ''): LLMMessage[] {
  const messages: LLMMessage[] = [];
  for (let i = 1; i <= n; i += 1) {
    messages.push(user(`任务 ${i}${suffix}`));
    messages.push(toolMessage('read', readOk(`内容 ${i}`), `call_${i}`));
    messages.push(assistant(`结论 ${i}`));
  }
  return messages;
}

describe('上下文压缩 · token 估算', () => {
  it('按 4 字符 ≈ 1 token 向上取整', () => {
    expect(CHARS_PER_TOKEN).toBe(4);
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('中文四字')).toBe(1);
  });

  it('estimateMessagesTokens 累加正文、名字与结构化 result', () => {
    const plain: LLMMessage[] = [user('abcd'), assistant('abcd')];
    expect(estimateMessagesTokens(plain)).toBe(2);
    expect(estimateMessagesTokens([])).toBe(0);

    const withResult = [toolMessage('read', readOk('abcd'))];
    // result 的 JSON 明显比正文长，必须计入，否则预算会失真
    expect(estimateMessagesTokens(withResult)).toBeGreaterThan(2);
  });
});

describe('上下文压缩 · 折叠早期轮次', () => {
  it('最近 N 轮原样保留，早期轮折成「任务 + 状态 + 结论」摘要', () => {
    const messages = turnsOf(4);
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 2 });

    expect(result.compressed).toBe(true);
    expect(result.droppedTurns).toBe(2);
    expect(result.keptTurns).toBe(2);
    expect(result.summaryLines).toHaveLength(2);
    expect(result.summaryLines[0]).toContain('任务 1');
    expect(result.summaryLines[0]).toContain('completed');
    expect(result.summaryLines[0]).toContain('结论 1');
    expect(result.summaryLines[1]).toContain('任务 2');

    expect(result.messages[0].role).toBe('assistant');
    expect(result.messages[0].content).toContain('[历史摘要]');
    expect(result.messages[0].content).toContain('任务 1');

    // 最近两轮（轮 3、轮 4）原文完整：user → tool → assistant
    const tail = result.messages.slice(1);
    expect(tail).toHaveLength(6);
    expect(tail[0]).toMatchObject({ role: 'user', content: '任务 3' });
    expect(tail[1].role).toBe('tool');
    expect(tail[1].result).toEqual(readOk('内容 3'));
    expect(tail[5]).toMatchObject({ role: 'assistant', content: '结论 4' });
  });

  it('失败步进入摘要，带工具名与错误码', () => {
    const messages: LLMMessage[] = [
      user('改文件'),
      toolMessage('edit', editFail()),
      assistant('失败，停止'),
      ...turnsOf(2),
    ];
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 1 });

    expect(result.summaryLines[0]).toContain('失败步 edit(EDIT_NO_MATCH)');
    // 三轮：失败的那一轮 + turnsOf(2) 的两轮；保留最近 1 轮，折叠前 2 轮
    expect(result.droppedTurns).toBe(2);
  });

  it('早期轮未收尾时摘要标 max_steps 并说明原因', () => {
    const messages: LLMMessage[] = [
      user('跑不完的任务'),
      toolMessage('read', readOk('x')),
      ...turnsOf(1),
    ];
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 1 });
    expect(result.summaryLines[0]).toContain('max_steps');
    expect(result.summaryLines[0]).toContain('步数上限');
  });

  it('轮次不足时不压缩，messages 逐条相等', () => {
    const messages = turnsOf(2);
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 2 });

    expect(result.compressed).toBe(false);
    expect(result.droppedTurns).toBe(0);
    expect(result.summaryLines).toEqual([]);
    expect(result.messages).toEqual(messages);
    expect(result.keptTurns).toBe(2);
  });

  it('空消息数组与无 user 的消息都不炸', () => {
    const empty = compressMessages([], { budget: 100 });
    expect(empty.messages).toEqual([]);
    expect(empty.compressed).toBe(false);
    expect(empty.keptTurns).toBe(0);

    const noUser: LLMMessage[] = [assistant('孤立的助手消息')];
    const result = compressMessages(noUser, { budget: 1 });
    expect(result.messages).toEqual(noUser);
    expect(result.compressed).toBe(false);
  });

  it('user 之前的消息作为前导原样保留（例如上一版摘要）', () => {
    const lead = assistant('[历史摘要]\n#1 任务「旧」 → completed：旧结论');
    const messages: LLMMessage[] = [lead, ...turnsOf(3)];
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 1 });

    expect(result.messages[0]).toEqual(lead);
    expect(result.messages[1].content).toContain('[历史摘要]');
    expect(result.droppedTurns).toBe(2);
  });

  it('原文不被修改：保留消息与原对象深度相等', () => {
    const messages = turnsOf(3);
    const snapshot = JSON.parse(JSON.stringify(messages));
    compressMessages(messages, { budget: 100000, keepRecentTurns: 1 });
    expect(messages).toEqual(snapshot);
  });
});

describe('上下文压缩 · 预算行为', () => {
  it('超预算时把保留轮降到 1，仍保留原文而非裁切', () => {
    const messages = turnsOf(6);
    const result = compressMessages(messages, { budget: 20, keepRecentTurns: 3 });

    expect(result.keptTurns).toBe(1);
    expect(result.droppedTurns).toBe(5);
    // 保留的那一轮仍是完整三步，没有被裁剪
    const tail = result.messages.slice(1);
    expect(tail).toHaveLength(3);
    expect(tail[0]).toMatchObject({ role: 'user', content: '任务 6' });
    expect(tail[2]).toMatchObject({ role: 'assistant', content: '结论 6' });
  });

  it('降到 1 轮仍超预算时置 overBudget，不继续裁切', () => {
    const messages = turnsOf(3);
    const result = compressMessages(messages, { budget: 1, keepRecentTurns: 2 });

    expect(result.overBudget).toBe(true);
    expect(result.keptTurns).toBe(1);
    expect(result.messages.slice(1)).toHaveLength(3);
    expect(result.tokensAfter).toBeGreaterThan(1);
  });

  it('预算充足且轮次超过保留数时仍压缩（压缩由轮次决定）', () => {
    const messages = turnsOf(5);
    const result = compressMessages(messages, { budget: 999999, keepRecentTurns: 2 });
    expect(result.compressed).toBe(true);
    expect(result.overBudget).toBe(false);
    expect(result.droppedTurns).toBe(3);
  });

  it('tokensBefore 与 tokensAfter 与实际消息一致', () => {
    const messages = turnsOf(4);
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 1 });
    expect(result.tokensBefore).toBe(estimateMessagesTokens(messages));
    expect(result.tokensAfter).toBe(estimateMessagesTokens(result.messages));
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
  });

  it('默认 keepRecentTurns 与 maxSummaryChars 为 2 / 160', () => {
    expect(DEFAULT_KEEP_RECENT_TURNS).toBe(2);
    expect(DEFAULT_MAX_SUMMARY_CHARS).toBe(160);

    const messages = turnsOf(3, '长'.repeat(400));
    const result = compressMessages(messages, { budget: 1 });
    expect(result.keptTurns).toBe(1);
    // 摘要被截断且加省略号
    expect(result.summaryLines[0]).toContain('…');
    expect(result.summaryLines[0].length).toBeLessThan(400);
  });

  it('非法参数直接抛错，不做静默降级', () => {
    expect(() => compressMessages([], { budget: 0 })).toThrow(/budget 必须是正数/);
    expect(() => compressMessages([], { budget: 100, keepRecentTurns: 0 })).toThrow(
      /keepRecentTurns 必须是 >=1 的整数/,
    );
    expect(() => compressMessages([], { budget: 100, maxSummaryChars: 2 })).toThrow(
      /maxSummaryChars 必须是 >=8 的整数/,
    );
    expect(() => compressMessages(undefined as unknown as LLMMessage[], { budget: 1 })).toThrow(
      /messages 必须是数组/,
    );
  });
});

describe('上下文压缩 · 压缩后仍可消费', () => {
  it('保留轮里的 read 原文与 edit.old_content 仍逐字一致', () => {
    const readResult = readOk('const a = 1;');
    const editResult = succeed(
      'modify',
      'edit',
      { path: 'a.ts', replacements: 1 },
      '编辑成功',
    );
    const messages: LLMMessage[] = [
      user('老任务'),
      toolMessage('read', readOk('老内容'), 'call_old'),
      assistant('老结论'),
      user('让 a 变成 2'),
      toolMessage('read', readResult, 'call_1'),
      toolMessage('edit', editResult, 'call_2'),
      assistant('改完了'),
    ];

    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 1 });
    const keptRead = result.messages.find((message) => message.result?.tool === 'read' && message.result.ok);
    expect(keptRead?.result).toEqual(readResult);
    const readContent = (keptRead?.result as { data: { content: string } }).data.content;
    expect(readContent).toBe('const a = 1;');
  });
});

describe('上下文压缩 · 会话级开关', () => {
  it('默认关闭：历史不跨轮累积，结果里没有 compression 字段', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const seen: LLMRequest[] = [];
    const id = createAgentSession({
      root,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [callTool('read', { path: 'a.txt' })] },
          { toolCalls: [], done: true, content: '完成' },
        ]),
    });
    created.push(id);

    await runTask(id, '第一轮');
    const second = await runTask(id, '第二轮');

    expect(second.compression).toBeUndefined();
    expect(listSessions().find((item) => item.id === id)?.historyMessages).toBe(0);
    expect(seen).toHaveLength(0);
  });

  it('开启后跨轮累积历史：第二轮能看到第一轮的消息', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const requests: LLMRequest[] = [];
    const id = createAgentSession({
      root,
      createProvider: () => ({
        name: 'capture',
        async next(request: LLMRequest): Promise<LLMResponse> {
          requests.push(request);
          if (request.messages.length === 1) {
            return { toolCalls: [callTool('read', { path: 'a.txt' })] };
          }
          return { toolCalls: [], done: true, content: '完成' };
        },
      }),
      compression: { enabled: true, budget: 100000 },
    });
    created.push(id);

    const first = await runTask(id, '第一轮任务');
    const second = await runTask(id, '第二轮任务');

    expect(first.compression?.compressed).toBe(false);
    expect(second.compression?.compressed).toBe(false);

    // 第二轮的第一条请求带上了第一轮的 user 任务
    const secondRoundRequests = requests.filter((request) =>
      request.messages.some((message) => message.content === '第二轮任务'),
    );
    expect(secondRoundRequests.length).toBeGreaterThan(0);
    expect(secondRoundRequests[0].messages[0]).toMatchObject({
      role: 'user',
      content: '第一轮任务',
    });
    expect(listSessions().find((item) => item.id === id)?.historyMessages).toBeGreaterThan(1);
  });

  it('多轮超过保留数后，本轮请求以历史摘要开头', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const requests: LLMRequest[] = [];
    const id = createAgentSession({
      root,
      createProvider: () => ({
        name: 'capture',
        async next(request: LLMRequest): Promise<LLMResponse> {
          requests.push(request);
          const hasTool = request.messages.some((message) => message.role === 'tool');
          if (!hasTool) return { toolCalls: [callTool('read', { path: 'a.txt' })] };
          return { toolCalls: [], done: true, content: '完成' };
        },
      }),
      compression: { enabled: true, budget: 100000, keepRecentTurns: 1 },
    });
    created.push(id);

    await runTask(id, '第一轮任务');
    await runTask(id, '第二轮任务');
    const third = await runTask(id, '第三轮任务');

    expect(third.compression?.compressed).toBe(true);
    expect(third.compression?.droppedTurns).toBe(1);
    expect(third.compression?.summaryLines[0]).toContain('第一轮任务');

    const thirdRequests = requests.filter((request) =>
      request.messages.some((message) => message.content === '第三轮任务'),
    );
    expect(thirdRequests[0].messages[0].role).toBe('assistant');
    expect(thirdRequests[0].messages[0].content).toContain('[历史摘要]');
  });

  it('compression.enabled=false 与不传等价；非法配置直接拒绝', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const off = createAgentSession({
      root,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true, content: '完成' }]),
      compression: { enabled: false, budget: 100 },
    });
    created.push(off);
    await runTask(off, '任务');
    expect(listSessions().find((item) => item.id === off)?.historyMessages).toBe(0);

    expect(() =>
      createAgentSession({ root, createProvider: () => new ScriptedProvider([]), compression: { enabled: true, budget: 0 } }),
    ).toThrow(/compression.budget 必须是正数/);
    expect(() =>
      createAgentSession({
        root,
        createProvider: () => new ScriptedProvider([]),
        compression: { enabled: true, keepRecentTurns: 0 },
      }),
    ).toThrow(/compression.keepRecentTurns 必须是 >=1 的整数/);
    expect(() =>
      createAgentSession({
        root,
        createProvider: () => new ScriptedProvider([]),
        compression: { enabled: true, maxSummaryChars: 1 },
      }),
    ).toThrow(/compression.maxSummaryChars 必须是 >=8 的整数/);
  });

  it('开启压缩时取消仍生效，并能继续下一轮', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    let calls = 0;
    let stopped = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const id = createAgentSession({
      root,
      createProvider: () => ({
        name: 'gated',
        async next(): Promise<LLMResponse> {
          calls += 1;
          if (stopped) return { toolCalls: [], done: true, content: '完成' };
          if (calls === 1) return { toolCalls: [callTool('read', { path: 'a.txt' })] };
          await gate;
          return { toolCalls: [callTool('read', { path: 'a.txt' })] };
        },
      }),
      compression: { enabled: true, budget: 100000 },
    });
    created.push(id);

    const running = runTask(id, '会被取消');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancel(id)).toBe(true);
    stopped = true;
    release();
    const result = await running;
    expect(result.status).toBe('cancelled');

    const next = await runTask(id, '取消后继续');
    expect(next.turn).toBe(2);
    expect(next.status).toBe('completed');
  });
});

describe('上下文压缩 · 显式省略标记', () => {
  it('发生折叠时 omittedMarker 与 omittedTurns 明确说明省略了几轮、哪几轮', () => {
    const messages = turnsOf(4);
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 2 });

    expect(result.omittedTurns).toEqual([1, 2]);
    expect(result.omittedMarker).toContain(OMITTED_MARKER_PREFIX);
    expect(result.omittedMarker).toContain('已省略 2 轮');
    expect(result.omittedMarker).toContain('#1–#2');
  });

  it('标记写进摘要正文最前面，模型读到摘要前先知道「有内容被省略」', () => {
    const messages = turnsOf(4);
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 2 });

    const summary = result.messages[0].content ?? '';
    const markerAt = summary.indexOf(OMITTED_MARKER_PREFIX);
    const summaryAt = summary.indexOf('#1 任务');
    expect(markerAt).toBeGreaterThanOrEqual(0);
    // 标记在摘要行之前：先说明省略，再逐轮摘要。
    expect(markerAt).toBeLessThan(summaryAt);
    expect(summary).toContain('[历史摘要]');
  });

  it('只折叠一轮时用单个序号，不写区间', () => {
    const messages = turnsOf(3);
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 2 });

    expect(result.omittedTurns).toEqual([1]);
    expect(result.omittedMarker).toContain('已省略 1 轮');
    expect(result.omittedMarker).toContain('#1）');
    expect(result.omittedMarker).not.toContain('–');
  });

  it('没有发生折叠时 omittedMarker 为 null、omittedTurns 为空数组', () => {
    const messages = turnsOf(2);
    const result = compressMessages(messages, { budget: 100000, keepRecentTurns: 2 });

    expect(result.compressed).toBe(false);
    expect(result.omittedMarker).toBeNull();
    expect(result.omittedTurns).toEqual([]);
    // 摘要消息本就不存在，正文里不会出现标记。
    expect(result.messages.some((message) => (message.content ?? '').includes(OMITTED_MARKER_PREFIX))).toBe(false);
  });

  it('buildOmittedMarker 空数组返回 null，连续序号折叠成区间', () => {
    expect(buildOmittedMarker([])).toBeNull();
    expect(buildOmittedMarker([3])).toContain('#3');
    expect(buildOmittedMarker([1, 2, 3])).toContain('#1–#3');
  });

  it('会话级压缩报告里也带省略标记，宿主不必自己拼文案', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const id = createAgentSession({
      root,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [callTool('read', { path: 'a.txt' })] },
          { toolCalls: [], done: true, content: '完成' },
        ]),
      compression: { enabled: true, budget: 100000, keepRecentTurns: 1 },
    });
    created.push(id);

    await runTask(id, '第一轮任务');
    await runTask(id, '第二轮任务');
    // 保留 1 轮：第三轮才把前两轮折成摘要，前两轮时 compressed 仍为 false。
    const third = await runTask(id, '第三轮任务');

    expect(third.compression?.compressed).toBe(true);
    expect(third.compression?.omittedTurns).toEqual([1]);
    expect(third.compression?.omittedMarker).toContain(OMITTED_MARKER_PREFIX);
  });
});
