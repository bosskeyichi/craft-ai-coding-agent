import { describe, expect, it } from 'vitest';
import {
  TASK_TIER,
  escalateTier,
  profileTask,
  routeModelForTask,
  shouldSwitch,
  toConfigurePatch,
} from '../backend/src/index';
import type { ModelRouteCandidate } from '../backend/src/index';

const candidates: ModelRouteCandidate[] = [
  { id: 'fast-local', tier: 'fast' },
  { id: 'balanced-cloud', tier: 'balanced', model: 'mid-1' },
  { id: 'strong-cloud', tier: 'strong', model: 'big-1' },
];

describe('多模型路由 · 纯函数性质', () => {
  it('同一输入必得同一输出，且不修改候选数组', () => {
    const task = '把 backend/src/app.ts 里的 hello 改成 hi 并验证';
    const snapshot = JSON.parse(JSON.stringify(candidates));

    const first = routeModelForTask(task, candidates);
    const second = routeModelForTask(task, candidates);

    expect(first).toEqual(second);
    expect(candidates).toEqual(snapshot);
  });

  it('候选为空时 route 为 null：调用方保持当前 Provider 不变，绝不擅自切换', () => {
    const decision = routeModelForTask('随便什么任务', []);
    expect(decision.route).toBeNull();
    expect(decision.fallbacks).toEqual([]);
    expect(decision.reason).toContain('保持当前 Provider');
  });

  it('忽略非字符串任务且不抛错（QUESTION 兜底成 qa）', () => {
    expect(profileTask(undefined as unknown as string).taskType).toBe('qa');
    expect(profileTask('   ').taskType).toBe('qa');
  });
});

describe('多模型路由 · 任务类型分流', () => {
  it('问答/只读走 fast 档，选到 fast 候选', () => {
    const qa = routeModelForTask('解释一下五阶段循环是什么', candidates);
    expect(qa.profile.taskType).toBe('read');
    expect(qa.baseTier).toBe('fast');
    expect(qa.route?.id).toBe('fast-local');

    const pureQa = routeModelForTask('?', candidates);
    expect(pureQa.profile.taskType).toBe('qa');
    expect(pureQa.tier).toBe('fast');
  });

  it('改动类任务走 balanced 档，选到 balanced 候选而不是最快的那个', () => {
    const decision = routeModelForTask('把 README.md 里的 hello 改成 hi', candidates);
    expect(decision.profile.taskType).toBe('modify');
    expect(decision.baseTier).toBe('balanced');
    expect(decision.route?.id).toBe('balanced-cloud');
  });

  it('读写混合走 strong 档，选到最强候选', () => {
    const decision = routeModelForTask('阅读 tests 目录里的用例，然后实现新增的覆盖并验证', candidates);
    expect(decision.profile.taskType).toBe('mixed');
    expect(decision.baseTier).toBe('strong');
    expect(decision.route?.id).toBe('strong-cloud');
  });

  it('验证类任务单独归类，仍按 balanced 分流', () => {
    const decision = routeModelForTask('跑一遍 verify 看是否全绿', candidates);
    expect(decision.profile.taskType).toBe('verify');
    expect(decision.tier).toBe('balanced');
  });

  it('TASK_TIER 覆盖全部六类任务，未收录类型会被类型系统挡住', () => {
    expect(Object.keys(TASK_TIER).sort()).toEqual(
      ['create', 'mixed', 'modify', 'qa', 'read', 'verify'].sort(),
    );
  });
});

describe('多模型路由 · 复杂度上调与降级', () => {
  it('跨文件任务把档位上调一档，并记录升级理由', () => {
    const decision = routeModelForTask('批量重构多个文件里的导出并验证', candidates);
    expect(decision.profile.complexity).toBe('high');
    expect(decision.escalated).toBe(true);
    // 改动类基础档是 balanced，跨文件导致升到 strong。
    expect(decision.baseTier).toBe('balanced');
    expect(decision.tier).toBe('strong');
    expect(decision.route?.id).toBe('strong-cloud');

    const single = routeModelForTask('把 README.md 里的 hello 改成 hi', candidates);
    expect(single.escalated).toBe(false);
    expect(single.tier).toBe(single.baseTier);
  });

  it('escatalateTier 到顶后保持 strong，非法步数不往上乱跳', () => {
    expect(escalateTier('fast')).toBe('balanced');
    expect(escalateTier('balanced')).toBe('strong');
    expect(escalateTier('strong')).toBe('strong');
    expect(escalateTier('fast', 0)).toBe('fast');
    expect(escalateTier('fast', -3)).toBe('fast');
  });

  it('档位不足时仍给出候选，但明确标注是降级选择', () => {
    const decision = routeModelForTask('阅读 tests 目录然后实现并验证', [{ id: 'only-fast', tier: 'fast' }]);
    expect(decision.route?.id).toBe('only-fast');
    expect(decision.reason).toContain('降级选择');
  });

  it('fallbacks 按「凑够档位优先、离目标由近到远」排序，同档保持原顺序', () => {
    const decision = routeModelForTask('把 README.md 里的 hello 改成 hi', candidates);
    expect(decision.route?.id).toBe('balanced-cloud');
    expect(decision.fallbacks.map((item) => item.id)).toEqual(['strong-cloud', 'fast-local']);
  });

  it('调用方可强制指定档位，覆盖任务类型默认值', () => {
    const decision = routeModelForTask('解释一下这段代码', candidates, { tier: 'strong' });
    expect(decision.baseTier).toBe('strong');
    expect(decision.route?.id).toBe('strong-cloud');
  });

  it('候选缺省 tier 时按 balanced 处理，不会误判成最强', () => {
    const decision = routeModelForTask('阅读 tests 目录然后实现并验证', [{ id: 'no-tier' }]);
    expect(decision.route?.id).toBe('no-tier');
    expect(decision.reason).toContain('降级选择');
  });
});

describe('多模型路由 · 交给 switcher 的入参', () => {
  it('toConfigurePatch 只带 provider 与可选 model，空 model 不写入', () => {
    expect(toConfigurePatch({ id: 'openai', model: 'big-1' })).toEqual({ provider: 'openai', model: 'big-1' });
    expect(toConfigurePatch({ id: 'ollama' })).toEqual({ provider: 'ollama' });
    expect(toConfigurePatch({ id: 'ollama', model: '   ' })).toEqual({ provider: 'ollama' });
  });

  it('shouldSwitch 在 Provider 或 model 变化时为真，完全一致时为假', () => {
    expect(shouldSwitch({ provider: 'openai', model: 'big-1' }, { id: 'openai', model: 'big-1' })).toBe(false);
    expect(shouldSwitch({ provider: 'openai', model: 'big-1' }, { id: 'openai', model: 'mid-1' })).toBe(true);
    expect(shouldSwitch({ provider: 'openai', model: null }, { id: 'ollama' })).toBe(true);
    expect(shouldSwitch({ provider: 'ollama', model: null }, { id: 'ollama', model: '' })).toBe(false);
  });
});
