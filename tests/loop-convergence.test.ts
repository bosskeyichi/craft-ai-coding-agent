import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { bashTool, MAX_COMMAND_LENGTH } from '../backend/src/tools/bash';
import { runAgent } from '../backend/src/agent/loop';
import { SYSTEM_PROMPT } from '../backend/src/agent/policy';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import type { ToolResult } from '../backend/src/tools/types';
import {
  buildConvergenceHint,
  callFingerprint,
  detectConvergence,
  detectRepeatedEdit,
  normalizeArgs,
  repeatThresholdOf,
  resultFingerprint,
} from '../backend/src/index';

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

describe('死循环收敛① 重复调用检测（纯函数）', () => {
  it('同工具同参数达到只读阈值 3 次即收敛，第 2 次不收敛', () => {
    const step = { tool: 'read', args: { path: 'a.txt' }, resultText: 'A' };
    const two = detectConvergence([step, { ...step, resultText: 'B' }]);
    expect(two.converged).toBe(false);

    const three = detectConvergence([step, { ...step, resultText: 'B' }, { ...step, resultText: 'C' }]);
    expect(three.converged).toBe(true);
    expect(three.reason).toBe('repeat_call');
    expect(three.count).toBe(3);
    expect(three.fingerprint).toContain('read|');
  });

  it('参数键序不同视为同一调用，规范化后指纹一致', () => {
    expect(normalizeArgs({ b: 1, a: 2 })).toBe(normalizeArgs({ a: 2, b: 1 }));
    expect(callFingerprint('read', { path: 'a', start_line: 1 })).toBe(
      callFingerprint('read', { start_line: 1, path: 'a' }),
    );
    expect(normalizeArgs({ a: 1, b: undefined })).toBe(normalizeArgs({ a: 1 }));
  });

  it('不误伤：同文件不同 start_line、不同文件、不同工具都不算重复', () => {
    const ranges = detectConvergence([
      { tool: 'read', args: { path: 'a.txt', start_line: 1 }, resultText: 'r1' },
      { tool: 'read', args: { path: 'a.txt', start_line: 50 }, resultText: 'r2' },
      { tool: 'read', args: { path: 'a.txt', start_line: 100 }, resultText: 'r3' },
    ]);
    expect(ranges.converged).toBe(false);

    const files = detectConvergence([
      { tool: 'read', args: { path: 'a.txt' }, resultText: 'x' },
      { tool: 'read', args: { path: 'b.txt' }, resultText: 'y' },
      { tool: 'read', args: { path: 'c.txt' }, resultText: 'z' },
    ]);
    expect(files.converged).toBe(false);

    const mixed = detectConvergence([
      { tool: 'read', args: { path: 'a.txt' }, resultText: 'x' },
      { tool: 'grep', args: { path: 'a.txt' }, resultText: 'y' },
      { tool: 'glob', args: { path: 'a.txt' }, resultText: 'z' },
    ]);
    expect(mixed.converged).toBe(false);
  });

  it('edit 仍是 2 次阈值，且既有 detectRepeatedEdit 语义不变', () => {
    expect(repeatThresholdOf('edit')).toBe(2);
    expect(repeatThresholdOf('read')).toBe(3);
    const args = { path: 'a.txt', old_content: 'x', new_content: 'y' };
    const once = detectConvergence([{ tool: 'edit', args, resultText: 'r1' }]);
    expect(once.converged).toBe(false);
    const twice = detectConvergence([
      { tool: 'edit', args, resultText: 'r1' },
      { tool: 'edit', args, resultText: 'r2' },
    ]);
    expect(twice.converged).toBe(true);
    expect(twice.reason).toBe('repeat_call');

    const legacy = detectRepeatedEdit([{ tool: 'edit', args }, { tool: 'edit', args }], 2);
    expect(legacy.repeated).toBe(true);
    expect(legacy.count).toBe(2);
  });
});

describe('死循环收敛② 无进展检测（纯函数）', () => {
  it('连续 3 步结果指纹相同即判定 stall，跨工具也成立', () => {
    const same = '空的，什么都没有';
    const two = detectConvergence([
      { tool: 'read', args: { path: 'a' }, resultText: same },
      { tool: 'list_dir', args: { path: '.' }, resultText: same },
    ]);
    expect(two.converged).toBe(false);

    const three = detectConvergence([
      { tool: 'read', args: { path: 'a' }, resultText: same },
      { tool: 'list_dir', args: { path: '.' }, resultText: same },
      { tool: 'glob', args: { pattern: '*.ts' }, resultText: same },
    ]);
    expect(three.converged).toBe(true);
    expect(three.reason).toBe('stall');
    expect(three.count).toBe(3);
    expect(buildConvergenceHint(three)).toContain('没有进展');
  });

  it('结果不同不判定 stall；空白归一化后相同才算相同', () => {
    expect(resultFingerprint('  a \n b ')).toBe(resultFingerprint('a b'));
    const varied = detectConvergence([
      { tool: 'read', args: { path: 'a' }, resultText: 'A' },
      { tool: 'read', args: { path: 'b' }, resultText: 'B' },
      { tool: 'read', args: { path: 'c' }, resultText: 'C' },
    ]);
    expect(varied.converged).toBe(false);
  });
});

describe('死循环收敛③ loop 级：立即收工，不跑满 maxSteps', () => {
  it('同一 read 连续 3 次 → 第 3 次后收工，状态 completed 且提示明确', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [], done: true, content: '不该到这里' },
    ]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '读同一个文件', maxSteps: 20 });

    expect(run.status).toBe('completed');
    expect(run.steps).toHaveLength(3);
    expect(run.steps.filter((step) => step.tool === 'read')).toHaveLength(3);
    expect(run.finalMessage ?? '').toContain('已停止');
  });

  it('同文件不同 start_line 的分段读取不触发收敛', async () => {
    const lines = Array.from({ length: 120 }, (_, i) => 'line-' + i).join('\n') + '\n';
    const root = await ws({ 'big.txt': lines });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'big.txt', start_line: 1, end_line: 40 })] },
      { toolCalls: [callTool('read', { path: 'big.txt', start_line: 41, end_line: 80 })] },
      { toolCalls: [callTool('read', { path: 'big.txt', start_line: 81, end_line: 120 })] },
      { toolCalls: [], done: true, content: '三段读完' },
    ]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '分段读', maxSteps: 20 });

    expect(run.status).toBe('completed');
    expect(run.steps).toHaveLength(3);
    expect(run.finalMessage).toBe('三段读完');
  });

  it('读不同文件不触发收敛', async () => {
    const root = await ws({ 'a.txt': 'A\n', 'b.txt': 'B\n', 'c.txt': 'C\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('read', { path: 'b.txt' })] },
      { toolCalls: [callTool('read', { path: 'c.txt' })] },
      { toolCalls: [], done: true, content: '三个文件都读了' },
    ]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '读三个文件', maxSteps: 20 });

    expect(run.steps).toHaveLength(3);
    expect(run.finalMessage).toBe('三个文件都读了');
  });

  it('edit 仍按 2 次阈值收工（既有语义未被削弱）', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const args = { path: 'a.txt', old_content: 'hello', new_content: 'hi' };
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('edit', args)] },
      { toolCalls: [callTool('edit', args)] },
      { toolCalls: [callTool('edit', args)] },
      { toolCalls: [], done: true, content: '不该到这里' },
    ]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '改文件', maxSteps: 20 });

    expect(run.status).toBe('completed');
    expect(run.steps.filter((step) => step.tool === 'edit')).toHaveLength(2);
    expect(run.finalMessage ?? '').toContain('重复修改');
  });
});

describe('命令长度护栏④ bash 超长命令直接拒绝', () => {
  it('超过上限的命令返回 COMMAND_TOO_LONG 且不执行', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const long = `echo 'hi' > b.txt`.repeat(200);
    expect(long.length).toBeGreaterThan(MAX_COMMAND_LENGTH);

    const result = (await bashTool.run({ command: long }, { root })) as ToolResult;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('COMMAND_TOO_LONG');
      expect(result.error.hint ?? '').toContain('write');
    }
    // 未执行：目标文件没有被创建。
    const created = await fs.stat(`${root}/b.txt`).catch(() => null);
    expect(created).toBeNull();
  });

  it('上限以内的命令照常执行并返回 exit code', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const command = 'node -e "process.exit(0)"';
    expect(command.length).toBeLessThanOrEqual(MAX_COMMAND_LENGTH);
    const result = (await bashTool.run({ command }, { root })) as ToolResult;
    expect(result.ok).toBe(true);
    if (result.ok) expect((result.data as { exit_code: number }).exit_code).toBe(0);
  });

  it('上限常量与被拒绝的临界长度一致（1999 放行、2001 拒绝）', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    // 'node -e "' 共 9 字符，'process.exit(0)"' 共 16 字符，补白让总长恰好等于目标长度。
    const pad = (n: number) => 'node -e "' + ' '.repeat(Math.max(0, n - 25)) + 'process.exit(0)"';
    const under = pad(MAX_COMMAND_LENGTH);
    expect(under.length).toBeLessThanOrEqual(MAX_COMMAND_LENGTH);
    const okResult = (await bashTool.run({ command: under }, { root })) as ToolResult;
    expect(okResult.ok).toBe(true);

    const over = under + '  ';
    expect(over.length).toBeGreaterThan(MAX_COMMAND_LENGTH);
    const rejected = (await bashTool.run({ command: over }, { root })) as ToolResult;
    expect(rejected.ok).toBe(false);
  });
});

describe('验证命令约束⑤ 系统提示', () => {
  it('系统提示明确要求用既有命令或简单读取，并禁止写操作拼命令', () => {
    expect(SYSTEM_PROMPT).toContain('验证命令纪律');
    expect(SYSTEM_PROMPT).toContain('npm run test');
    expect(SYSTEM_PROMPT).toContain('禁止用写操作拼验证命令');
    expect(SYSTEM_PROMPT).toContain('COMMAND_TOO_LONG');
  });
});
