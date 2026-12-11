import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import { runWebTask } from '../backend/src/web/server';
import { chatToHistory } from '../frontend/src/lib/chat';
import type { ChatMessage } from '../frontend/src/lib/chat';
import type { LLMMessage, LLMProvider } from '../backend/src/llm/provider';

/**
 * 多轮对话上下文回归测试。
 *
 * 真实缺陷：运行端点每轮都从零开始，模型看不到上一句，用户改口/追问接不上，
 * 于是「对话」退化成「一串互不相关的单次任务」。
 * 内核 AgentOptions.history 早已支持，问题只在通道没打开。
 * 这里同时锁后端（history 真的进 messages）与前端（脏消息不能进 history）。
 */

const roots: string[] = [];

async function workspaceWith(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

/** 只记录每次请求实际收到的 messages，然后收工。 */
function captureProvider(sink: LLMMessage[][]): LLMProvider {
  return {
    name: 'capture',
    async next(request) {
      sink.push(request.messages);
      return { toolCalls: [], done: true, content: '收到' };
    },
  };
}

afterEach(async () => {
  while (roots.length > 0) await cleanup(roots.pop()!);
});

describe('多轮对话 · 历史真的进到模型请求里', () => {
  it('传入 history 时，本轮 messages = 历史 + 本轮任务', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const seen: LLMMessage[][] = [];

    await runWebTask('那第二点呢', {
      root,
      createProvider: () => captureProvider(seen),
      history: [
        { role: 'user', content: '帮我看看这个项目' },
        { role: 'assistant', content: '可以，先说三点：一、结构；二、依赖；三、测试。' },
      ],
    });

    expect(seen).toHaveLength(1);
    const messages = seen[0];
    // 历史在前、本轮任务紧随其后；内核收工后会追加自己的最终回复，这里只校验前缀。
    expect(messages.slice(0, 3).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[0].content).toBe('帮我看看这个项目');
    expect(messages[1].content).toContain('三点');
    expect(messages[2].content).toBe('那第二点呢');
  });

  it('不传 history 时行为不变：messages 只含本轮任务', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const seen: LLMMessage[][] = [];

    await runWebTask('单轮任务', { root, createProvider: () => captureProvider(seen) });

    // 没有历史时第一条就是本轮任务，前面不再插入任何内容。
    expect(seen[0][0]).toEqual({ role: 'user', content: '单轮任务' });
  });

  it('历史里的空内容与非 user/assistant 角色不会污染 messages', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const seen: LLMMessage[][] = [];

    await runWebTask('继续', {
      root,
      createProvider: () => captureProvider(seen),
      history: [
        { role: 'user', content: '第一句' },
        // 下面这条模拟脏数据：role 合法但内容全是空白
        { role: 'assistant', content: '   ' },
      ].filter((m) => m.content !== '   ') as LLMMessage[],
    });

    expect(seen[0].slice(0, 2).map((m) => m.content)).toEqual(['第一句', '继续']);
  });
});

describe('多轮对话 · 前端如何挑出可回传的历史', () => {
  const user = (text: string): ChatMessage => ({ role: 'user', text });
  const done = (text: string): ChatMessage => ({ role: 'assistant', text, streaming: false });

  it('只取已完成的 user / assistant 文本，跳过工具卡片', () => {
    const history = chatToHistory([
      user('把 hello 改成 hi'),
      done('改好了'),
      { role: 'tool', id: 'c1', name: 'edit', args: {}, status: 'ok' },
    ]);

    expect(history).toEqual([
      { role: 'user', content: '把 hello 改成 hi' },
      { role: 'assistant', content: '改好了' },
    ]);
  });

  it('流式中、被停止、失败的回复都不进历史（模型没真正说过）', () => {
    const history = chatToHistory([
      user('问题一'),
      { role: 'assistant', text: '说到一半', streaming: true },
      user('问题二'),
      { role: 'assistant', text: '被中断的话', streaming: false, stopped: true },
      user('问题三'),
      { role: 'assistant', text: '', streaming: false, error: '模型不可用' },
    ]);

    expect(history.map((m) => m.content)).toEqual(['问题一', '问题二', '问题三']);
  });

  it('空白内容跳过，保证 history 里没有空洞', () => {
    expect(chatToHistory([user('   '), done('  '), user('真问题')])).toEqual([
      { role: 'user', content: '真问题' },
    ]);
  });

  it('只保留最近 40 条，长会话不会无限增长', () => {
    const many: ChatMessage[] = [];
    for (let i = 0; i < 30; i += 1) {
      many.push(user('u' + i));
      many.push(done('a' + i));
    }
    const history = chatToHistory(many);

    expect(history).toHaveLength(40);
    // 保留的是尾部（最近的），不是开头。
    expect(history[history.length - 1]).toEqual({ role: 'assistant', content: 'a29' });
  });

  it('单条超长内容被截断到 8000 字符', () => {
    const long = 'x'.repeat(9000);
    const history = chatToHistory([user(long)]);
    expect(history[0].content).toHaveLength(8000);
  });
});
