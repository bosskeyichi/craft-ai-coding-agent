import { describe, expect, it } from 'vitest';
import { detectStepConvergence } from '../backend/src/agent/loop';
import type { AgentStep } from '../backend/src/agent/loop';

/**
 * 「已完成」收敛判定回归测试。
 *
 * 故障 ：把 hello 改成 hi，第二次 edit 已成功（replacements: 1），
 * 紧接的 bash cat 也打印出 hi——证据齐全，但模型没收工，跑满 maxSteps，
 * status=max_steps 且 finalMessage 为空，界面显示成「未能找到文件」的错误结论。
 * 内容明明改对了却报失败。
 *
 * 这里锁两端：该收敛的必须收敛；不该收敛的（编辑失败、没验证过、写的是别的内容）绝不误判。
 */

function step(partial: {
  tool: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  data?: Record<string, unknown>;
  text?: string;
  error?: { code: string; message: string };
}): AgentStep {
  const ok = partial.ok ?? true;
  return {
    index: 0,
    stage: 'modify',
    tool: partial.tool as AgentStep['tool'],
    args: partial.args ?? {},
    result: ok
      ? { ok: true, stage: 'modify', tool: partial.tool, data: partial.data ?? {}, text: partial.text ?? '' }
      : {
          ok: false,
          stage: 'modify',
          tool: partial.tool,
          error: partial.error ?? { code: 'X', message: 'x' },
          text: partial.text ?? '',
        },
  } as AgentStep;
}

describe('已完成收敛 · 写成功且有验证回显时收工', () => {
  it('edit 成功 + bash 回显新内容 → 判为已完成', () => {
    const steps = [
      step({ tool: 'grep', data: { count: 1 }, text: '命中 1' }),
      step({ tool: 'edit', args: { path: 'hello.txt', old_content: 'hello', new_content: 'hi' }, data: { replacements: 1 } }),
      step({ tool: 'bash', args: { command: 'cat hello.txt' }, data: { stdout: 'hi\n', exit_code: 0 } }),
    ];
    const result = detectStepConvergence(steps);
    expect(result.converged).toBe(true);
    expect(result.hint).toContain('任务已完成');
  });

  it('edit 成功 + read 回读新内容 → 判为已完成', () => {
    const steps = [
      step({ tool: 'edit', args: { path: 'a.txt', new_content: 'hi' }, data: { replacements: 1 } }),
      step({ tool: 'read', args: { path: 'a.txt' }, data: { content: 'hi', numbered: '1 | hi' } }),
    ];
    expect(detectStepConvergence(steps).converged).toBe(true);
  });

  it('write 新建文件 + 回显 → 判为已完成', () => {
    const steps = [
      step({ tool: 'write', args: { path: 'new.txt', content: 'fresh' }, data: { bytes: 6 } }),
      step({ tool: 'bash', args: { command: 'cat new.txt' }, data: { stdout: 'fresh\n' } }),
    ];
    expect(detectStepConvergence(steps).converged).toBe(true);
  });
});

describe('已完成收敛 · 不能误判的情形', () => {
  it('edit 失败（未命中）不算完成', () => {
    const steps = [
      step({ tool: 'edit', args: { path: 'a.txt', new_content: 'hi' }, ok: false, error: { code: 'EDIT_NO_MATCH', message: '未命中' } }),
      step({ tool: 'bash', args: { command: 'cat a.txt' }, data: { stdout: 'hi\n' } }),
    ];
    expect(detectStepConvergence(steps).converged).toBe(false);
  });

  it('edit 声称成功但 replacements 为 0，不算完成', () => {
    const steps = [
      step({ tool: 'edit', args: { path: 'a.txt', new_content: 'hi' }, data: { replacements: 0 } }),
      step({ tool: 'bash', args: { command: 'cat a.txt' }, data: { stdout: 'hi\n' } }),
    ];
    expect(detectStepConvergence(steps).converged).toBe(false);
  });

  it('写完没有任何后续验证，不算完成', () => {
    const steps = [
      step({ tool: 'edit', args: { path: 'a.txt', new_content: 'hi' }, data: { replacements: 1 } }),
    ];
    expect(detectStepConvergence(steps).converged).toBe(false);
  });

  it('验证回显的内容与新内容不符，不算完成', () => {
    const steps = [
      step({ tool: 'edit', args: { path: 'a.txt', new_content: 'hi' }, data: { replacements: 1 } }),
      step({ tool: 'bash', args: { command: 'cat a.txt' }, data: { stdout: 'hello\n' } }),
    ];
    expect(detectStepConvergence(steps).converged).toBe(false);
  });

  it('只有读操作、从没写过，不算完成', () => {
    const steps = [
      step({ tool: 'grep', data: { count: 1 } }),
      step({ tool: 'read', data: { content: 'hello' } }),
    ];
    expect(detectStepConvergence(steps).converged).toBe(false);
  });
});
