import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import {
  DEFAULT_LIMITS,
  checkLimits,
  resolveLimits,
} from '../backend/src/agent/limits';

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
 * 三重熔断（借鉴 mini-swe-agent 的 cost_limit / wall_time_limit_seconds /
 * max_consecutive_format_errors）。这里锁判定语义与默认值，防止以后被悄悄放宽。
 */
describe('三重熔断 · 默认值', () => {
  it('默认成本 3 美元、墙钟 10 分钟、连续格式错误 3 次（2026-12-06 决策）', () => {
    expect(DEFAULT_LIMITS.costLimit).toBe(3.0);
    expect(DEFAULT_LIMITS.wallTimeLimitMs).toBe(600000);
    expect(DEFAULT_LIMITS.maxConsecutiveFormatErrors).toBe(3);
  });

  it('未传配置时全部取默认值', () => {
    expect(resolveLimits()).toEqual(DEFAULT_LIMITS);
  });

  it('传 0 表示显式关闭该项，不与「未传」混同', () => {
    const resolved = resolveLimits({ costLimit: 0, wallTimeLimitMs: 0, maxConsecutiveFormatErrors: 0 });
    expect(resolved.costLimit).toBe(0);
    expect(resolved.wallTimeLimitMs).toBe(0);
    expect(resolved.maxConsecutiveFormatErrors).toBe(0);
    // 全 0 时任何状态都不该熔断。
    expect(checkLimits(resolved, { costUsd: 999, elapsedMs: 1e9, consecutiveFormatErrors: 99 }).hit).toBe(false);
  });
});

describe('三重熔断 · 成本', () => {
  const cfg = resolveLimits({ costLimit: 3 });

  it('未超限不熔断，恰好等于上限也不熔断（超过才停，与 mini 的语义一致）', () => {
    expect(checkLimits(cfg, { costUsd: 2.99, elapsedMs: 0, consecutiveFormatErrors: 0 }).hit).toBe(false);
    expect(checkLimits(cfg, { costUsd: 3, elapsedMs: 0, consecutiveFormatErrors: 0 }).hit).toBe(false);
  });

  it('超过上限熔断，原因与文案含实际值和阈值', () => {
    const hit = checkLimits(cfg, { costUsd: 3.01, elapsedMs: 0, consecutiveFormatErrors: 0 });
    expect(hit.hit).toBe(true);
    expect(hit.reason).toBe('cost');
    expect(hit.message).toContain('3.01');
    expect(hit.message).toContain('3');
    expect(hit.message).toContain('--cost-limit');
  });
});

describe('三重熔断 · 墙钟', () => {
  const cfg = resolveLimits({ wallTimeLimitMs: 600000 });

  it('未超时不熔断，恰好等于上限不熔断', () => {
    expect(checkLimits(cfg, { costUsd: 0, elapsedMs: 599999, consecutiveFormatErrors: 0 }).hit).toBe(false);
    expect(checkLimits(cfg, { costUsd: 0, elapsedMs: 600000, consecutiveFormatErrors: 0 }).hit).toBe(false);
  });

  it('超时熔断，文案用「分 秒」而非裸毫秒', () => {
    const hit = checkLimits(cfg, { costUsd: 0, elapsedMs: 601000, consecutiveFormatErrors: 0 });
    expect(hit.hit).toBe(true);
    expect(hit.reason).toBe('wall_time');
    expect(hit.message).toContain('10 分');
    expect(hit.message).toContain('--time-limit');
  });
});

describe('三重熔断 · 连续格式错误', () => {
  const cfg = resolveLimits({ maxConsecutiveFormatErrors: 3 });

  it('未达阈值不熔断，达到阈值即熔断', () => {
    expect(checkLimits(cfg, { costUsd: 0, elapsedMs: 0, consecutiveFormatErrors: 2 }).hit).toBe(false);
    const hit = checkLimits(cfg, { costUsd: 0, elapsedMs: 0, consecutiveFormatErrors: 3 });
    expect(hit.hit).toBe(true);
    expect(hit.reason).toBe('format_errors');
    expect(hit.message).toContain('连续 3 次');
  });
});

describe('三重熔断 · 优先级', () => {
  it('成本与墙钟同时超限时先报成本（钱更紧急）', () => {
    const cfg = resolveLimits({ costLimit: 1, wallTimeLimitMs: 1000 });
    const hit = checkLimits(cfg, { costUsd: 2, elapsedMs: 5000, consecutiveFormatErrors: 0 });
    expect(hit.reason).toBe('cost');
  });
});

describe('三重熔断 · runAgent 集成（状态真实可达）', () => {
  it('连续格式错误达阈值时 status=limit_reached，且不再跑满 maxSteps', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    // 每次都给一个「三无」响应（无 toolCalls、无 done、无 content）：内核计一次格式错误。
    const empty = { toolCalls: [], done: false, content: '' };
    const provider = new ScriptedProvider([empty, empty, empty, empty, empty, empty]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '随便什么任务',
      maxSteps: 10,
      limits: { maxConsecutiveFormatErrors: 2 },
    });

    expect(run.status).toBe('limit_reached');
    expect(run.finalMessage).toContain('连续 2 次');
    // 熔断发生在第 3 步开头，因此步数远小于 maxSteps。
    expect(run.steps.length).toBeLessThan(10);
  });

  it('未超限时不影响正常完成', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [], done: true, content: '读完了' },
    ]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '读 a.txt',
      maxSteps: 10,
      limits: { costLimit: 3, wallTimeLimitMs: 600000, maxConsecutiveFormatErrors: 3 },
    });

    expect(run.status).toBe('completed');
    expect(run.finalMessage).toBe('读完了');
  });
});
