import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { isReadOnlyTask, runAgent } from '../backend/src/agent/loop';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';

const roots: string[] = [];
async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

/**
 * 只读任务硬拦截。背景：实测 qwen2.5:7b 在「把 README.md 第 4 条原文贴给我」
 * 这种纯展示任务上仍会调 edit 并改坏文件，提示词约束对弱模型不够可靠，
 * 因此在内核层做确定性拦截：命中只读信号时 write/edit 直接拒绝，磁盘零改动。
 */
describe('只读任务判定（纯函数）', () => {
  it('展示/查询类任务判为只读', () => {
    expect(isReadOnlyTask('把 README.md 第 4 条原文贴给我')).toBe(true);
    expect(isReadOnlyTask('告诉我 a.txt 里是什么')).toBe(true);
    expect(isReadOnlyTask('在哪一行提到七工具')).toBe(true);
    expect(isReadOnlyTask('列出所有 ts 文件')).toBe(true);
  });

  it('改写类任务不判只读（宁可放行，不误伤真实修改）', () => {
    expect(isReadOnlyTask('把 hello 改成 hi')).toBe(false);
    expect(isReadOnlyTask('修复这个 bug')).toBe(false);
    expect(isReadOnlyTask('新增一个文件')).toBe(false);
    expect(isReadOnlyTask('删除多余的空行')).toBe(false);
  });

  it('既含展示词又含改写词时按可写处理（改写优先）', () => {
    expect(isReadOnlyTask('把第 4 条原文贴给我并改成新版本')).toBe(false);
  });

  it('无关任务不判只读', () => {
    expect(isReadOnlyTask('随便做点什么')).toBe(false);
  });
});

describe('只读任务 · 内核硬拦截', () => {
  it('只读任务里调用 edit 被拒绝，文件内容零改动', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('edit', { path: 'a.txt', old_content: 'hello', new_content: 'hi' })] },
      { toolCalls: [], done: true, content: 'a.txt 里是 hello' },
    ]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '告诉我 a.txt 里是什么',
      maxSteps: 10,
    });

    const editStep = run.steps.find((s) => s.tool === 'edit');
    expect(editStep).toBeDefined();
    const editResult = editStep!.result;
    expect(editResult.ok).toBe(false);
    // ok=false 才收窄到失败分支；TS 需要显式判断后才能访问 error。
    if (!editResult.ok) expect(editResult.error.code).toBe('READONLY_TASK');
    // 关键：磁盘文件没被改。
    const fs = await import('node:fs/promises');
    expect(await fs.readFile(root + '/a.txt', 'utf8')).toBe('hello\n');
  });

  it('只读任务里调用 write 同样被拒绝', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('write', { path: 'new.txt', content: 'y' })] },
      { toolCalls: [], done: true, content: '没写' },
    ]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '列出有哪些文件',
      maxSteps: 10,
    });

    const writeStep = run.steps.find((s) => s.tool === 'write');
    const writeResult = writeStep!.result;
    expect(writeResult.ok).toBe(false);
    if (!writeResult.ok) expect(writeResult.error.code).toBe('READONLY_TASK');
    const fs = await import('node:fs/promises');
    await expect(fs.access(root + '/new.txt')).rejects.toThrow();
  });

  it('只读任务被拦截后，最终回答里带上已经读到的内容（用户能拿到答案）', async () => {
    const root = await ws({ 'a.txt': 'hello\nworld\n' });
    // 模拟实测行为：read 拿到内容 → 尝试 edit 被拒 → 再读同一处触发收敛。
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt', start_line: 1, end_line: 1 })] },
      { toolCalls: [callTool('edit', { path: 'a.txt', old_content: 'hello\n', new_content: 'hi\n' })] },
      { toolCalls: [callTool('read', { path: 'a.txt', start_line: 1, end_line: 1 })] },
      { toolCalls: [callTool('read', { path: 'a.txt', start_line: 1, end_line: 1 })] },
      { toolCalls: [callTool('read', { path: 'a.txt', start_line: 1, end_line: 1 })] },
    ]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: 'a.txt 里第一行是什么',
      maxSteps: 10,
    });

    // 关键：即使模型没给出 done 结论，最终回答也必须包含读到的实际内容。
    expect(run.finalMessage ?? '').toContain('hello');
    // 文件没被改。
    const fs = await import('node:fs/promises');
    expect(await fs.readFile(root + '/a.txt', 'utf8')).toBe('hello\nworld\n');
  });

  it('改写任务不受拦截，edit 正常生效', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('edit', { path: 'a.txt', old_content: 'hello', new_content: 'hi' })] },
      { toolCalls: [], done: true, content: '改好了' },
    ]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '把 a.txt 里的 hello 改成 hi',
      maxSteps: 10,
    });

    const editStep = run.steps.find((s) => s.tool === 'edit');
    expect(editStep!.result.ok).toBe(true);
    const fs = await import('node:fs/promises');
    expect(await fs.readFile(root + '/a.txt', 'utf8')).toBe('hi\n');
  });
});
