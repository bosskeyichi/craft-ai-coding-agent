import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runWebTask, workdirSystemSuffix } from '../backend/src/web/server';
import type { LLMProvider, LLMResponse } from '../backend/src/llm/provider';

/**
 * root 作用域回归测试。
 *
 * 故障 ：侧栏 root 切到 src 后，运行端点仍用工作区根当 ctx.root，
 * 模型按文件树里看到的 "src/hello.txt" 去找，得到 src/src/hello.txt，
 * 报「没有找到名为 hello.txt 的文件夹或文件」——文件其实就在树里。
 * 这里锁三件事：root 传到工具、工具真的能看见子目录文件、路径不带重复前缀。
 */

const cleanupRoots: string[] = [];

/**
 * 取出成功结果的数据并序列化。
 * 失败时先抛出结果本身，这样断言失败时看到的是真实错误码，而不是 "undefined"。
 */
function resultJson(result: { ok: boolean; data?: unknown }): string {
  if (!result.ok) throw new Error('工具调用失败：' + JSON.stringify(result));
  return JSON.stringify(result.data);
}

async function workspaceWith(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  cleanupRoots.push(root);
  return root;
}

/** 依次调用给定工具，然后 done；用来观察工具在指定 root 下到底看到了什么。 */
function toolProbeProvider(calls: { tool: string; args: Record<string, unknown> }[]): LLMProvider {
  let i = 0;
  return {
    name: 'tool-probe',
    async next(): Promise<LLMResponse> {
      if (i < calls.length) {
        const call = calls[i];
        i += 1;
        return { toolCalls: [{ id: 'call-' + i, name: call.tool, arguments: call.args }] };
      }
      return { toolCalls: [], done: true, content: '完成' };
    },
  };
}

afterEach(async () => {
  while (cleanupRoots.length > 0) await cleanup(cleanupRoots.pop()!);
});

describe('root 作用域 · 运行端点与工具共用同一个基准目录', () => {
  it('root 指向子目录时，grep 能在该子目录里搜到文件（而不是报找不到）', async () => {
    const workspace = await workspaceWith({
      'src/hello.txt': 'hello\n',
      'docs/note.md': 'hello from docs\n',
    });

    const payload = await runWebTask('在 src 里搜 hello', {
      root: path.join(workspace, 'src'),
      createProvider: () =>
        toolProbeProvider([{ tool: 'grep', args: { pattern: 'hello', path: '.' } }]),
    });

    const grepStep = payload.trace.steps.find((step) => step.tool === 'grep');
    expect(grepStep, '应当真的调用了 grep').toBeDefined();
    expect(grepStep!.result.ok, JSON.stringify(grepStep!.result)).toBe(true);

    const serialized = resultJson(grepStep!.result);
    // root=src 时只应看见 hello.txt；docs/note.md 在子目录之外，不该被搜到。
    expect(serialized).toContain('hello.txt');
    expect(serialized).not.toContain('note.md');
  });

  it('root 指向子目录时，用裸文件名就能读到（说明基准确实落在 src）', async () => {
    const workspace = await workspaceWith({ 'src/hello.txt': 'hello\n' });

    const payload = await runWebTask('读 hello.txt', {
      root: path.join(workspace, 'src'),
      createProvider: () => toolProbeProvider([{ tool: 'read', args: { path: 'hello.txt' } }]),
    });

    const readStep = payload.trace.steps.find((step) => step.tool === 'read');
    expect(readStep, '应当真的调用了 read').toBeDefined();
    expect(readStep!.result.ok, JSON.stringify(readStep!.result)).toBe(true);
    expect(resultJson(readStep!.result)).toContain('hello');
  });

  it('root 默认（工作区根）行为不变：src/hello.txt 仍按相对路径访问', async () => {
    const workspace = await workspaceWith({ 'src/hello.txt': 'hello\n' });

    const payload = await runWebTask('读 src/hello.txt', {
      root: workspace,
      createProvider: () => toolProbeProvider([{ tool: 'read', args: { path: 'src/hello.txt' } }]),
    });

    const readStep = payload.trace.steps.find((step) => step.tool === 'read');
    expect(readStep!.result.ok, JSON.stringify(readStep!.result)).toBe(true);
  });

  it('请求带子目录 root 时，系统提示会说明基准目录；默认 root 时不追加', async () => {
    const workspace = await workspaceWith({ 'src/hello.txt': 'hello\n' });

    const systems: string[] = [];
    const capture = (): LLMProvider => ({
      name: 'capture',
      async next(request) {
        systems.push(request.system);
        return { toolCalls: [], done: true, content: '完成' };
      },
    });

    // 子目录：应带上说明，且明确指出不要在路径前重复目录名。
    await runWebTask('在 src 里工作', {
      root: path.join(workspace, 'src'),
      createProvider: capture,
      systemPromptSuffix: workdirSystemSuffix('src'),
    });
    expect(systems[0]).toContain('[当前工作目录]');
    expect(systems[0]).toContain('src');

    systems.length = 0;
    // 默认：suffix 为空，提示保持原样，不出现该段落。
    await runWebTask('在工作区根工作', {
      root: workspace,
      createProvider: capture,
      systemPromptSuffix: workdirSystemSuffix(undefined),
    });
    expect(systems[0]).not.toContain('[当前工作目录]');
  });

  it('workdirSystemSuffix 只对真实子目录返回内容', () => {
    expect(workdirSystemSuffix(undefined)).toBe('');
    expect(workdirSystemSuffix('.')).toBe('');
    expect(workdirSystemSuffix('./')).toBe('');
    expect(workdirSystemSuffix('src')).toContain('[当前工作目录]');
    // 反斜杠与首尾斜杠都归一成 src，不出现 src/ 这种带尾斜杠的写法。
    expect(workdirSystemSuffix('\\src\\')).toContain('「src」');
  });

  it('grep 工具直接以子目录为 root 时同样可用', async () => {
    const workspace = await workspaceWith({ 'src/hello.txt': 'hello\n', 'src/b.txt': 'bye\n' });
    const grep = defaultTools.find((tool) => tool.name === 'grep');
    expect(grep).toBeDefined();

    const result = await grep!.run({ pattern: 'hello' }, { root: path.join(workspace, 'src') } as never);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(resultJson(result as { ok: boolean; data?: unknown })).toContain('hello.txt');
  });
});
