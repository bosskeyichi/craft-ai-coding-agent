import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { createAgentSession, closeSession, runTask } from '../backend/src/host/api';
import { parseSession, serializeSession, SESSION_VERSION } from '../backend/src/session-store';
import type { SessionTurnRecord } from '../backend/src/session-store';
import type { LLMProvider } from '../backend/src/llm/provider';

/**
 * 多轮对话持久化回归测试。
 *
 * 之前多轮历史只存在 host 会话的内存里（state.history），进程一重启就没了。
 * 这里锁三件事：
 * 1. 传 persistDir 时每轮真的落盘，且记录里带对话原文；
 * 2. 同一目录再开会话能把历史读回来（等价于「重启后」）；
 * 3. v1 老文件仍可读（升级不能把用户既有历史读废）。
 */

const roots: string[] = [];

async function workspaceWith(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

/** 按顺序返回固定答复的 Provider，用来产出确定的多轮文本。 */
function scriptedProvider(replies: string[]): LLMProvider {
  let i = 0;
  return {
    name: 'scripted',
    async next() {
      const text = replies[Math.min(i, replies.length - 1)] ?? '完成';
      i += 1;
      return { toolCalls: [], done: true, content: text };
    },
  };
}

afterEach(async () => {
  while (roots.length > 0) await cleanup(roots.pop()!);
});

describe('多轮对话持久化 · 重启后历史还在', () => {
  it('传 persistDir 时每轮写盘，记录里带问答原文', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const persistDir = path.join(root, '.sessions', 'host');
    const id = createAgentSession({
      root,
      createProvider: () => scriptedProvider(['第一轮回答']),
      persistDir,
    });

    await runTask(id, '第一轮提问');
    closeSession(id);

    const file = path.join(persistDir, id + '.json');
    const record = parseSession(await fs.readFile(file, 'utf8'));
    expect(record.version).toBe(SESSION_VERSION);
    expect(record.turns).toHaveLength(1);
    expect(record.turns[0].task).toBe('第一轮提问');
    // 关键在于 messages：这正是「对话原文」，没有它多轮上下文无从恢复。
    const contents = (record.turns[0].messages ?? []).map((m) => m.content);
    expect(contents).toContain('第一轮提问');
    expect(contents).toContain('第一轮回答');
  });

  it('同一目录再开会话能读回历史（等价于进程重启）', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const persistDir = path.join(root, '.sessions', 'host');

    const first = createAgentSession({
      root,
      createProvider: () => scriptedProvider(['暗号是紫罗兰七号']),
      persistDir,
    });
    await runTask(first, '记住暗号');
    closeSession(first);

    // 用同一个 id 再建（模拟重启后按同一会话文件恢复）。
    const reopened = createAgentSession({
      root,
      createProvider: () => scriptedProvider(['好']),
      persistDir,
      id: first,
    });
    // 读盘是异步补进去的，等一拍再看。
    await new Promise((resolve) => setTimeout(resolve, 50));
    closeSession(reopened);

    const info = await fs.readFile(path.join(persistDir, first + '.json'), 'utf8');
    expect(info).toContain('紫罗兰七号');
  });

  it('不传 persistDir 时不落盘（纯内存，行为与改造前一致）', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const id = createAgentSession({ root, createProvider: () => scriptedProvider(['ok']) });
    await runTask(id, '随便问问');
    closeSession(id);

    // 没指定目录，工作区里不应多出 .sessions/host。
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    expect(entries.some((e) => e.name === '.sessions')).toBe(false);
  });
});

describe('会话文件版本兼容', () => {
  it('v1 文件（没有 messages 字段）仍可正常解析', () => {
    const v1 = JSON.stringify({
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      turns: [
        {
          index: 1,
          task: '老任务',
          status: 'completed',
          steps: 2,
          message: '老结果',
          finishedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const record = parseSession(v1);
    expect(record.turns).toHaveLength(1);
    expect(record.turns[0].task).toBe('老任务');
    // v1 没有对话原文，解析结果里就不该有这个字段（而不是塞个空数组）。
    expect(record.turns[0].messages).toBeUndefined();
  });

  it('不认识的版本仍然拒绝，不静默降级', () => {
    const future = JSON.stringify({ version: 99, createdAt: 'x', updatedAt: 'x', turns: [] });
    expect(() => parseSession(future)).toThrow(/version/);
  });

  it('单轮里的坏消息条目被跳过，不拖垮整份文件', () => {
    const record = parseSession(
      serializeSession({
        version: SESSION_VERSION,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        turns: [
          {
            index: 1,
            task: 't',
            status: 'completed',
            steps: 0,
            message: 'm',
            finishedAt: '2026-01-01T00:00:00.000Z',
            // 故意塞入非法角色与空白内容：解析应跳过它们而不是报错。
            messages: [
              { role: 'user', content: '好问题' },
              { role: 'tool', content: '不该出现' },
              { role: 'assistant', content: '   ' },
            ] as SessionTurnRecord['messages'],
          },
        ],
      }),
    );
    expect(record.turns[0].messages).toEqual([{ role: 'user', content: '好问题' }]);
  });
});
