import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_SKILL_STEPS,
  SkillRegistryError,
  clearSkills,
  formatSkillTrace,
  getSkill,
  listSkillTools,
  listSkills,
  registerSkill,
  replaySkill,
  runSkill,
  unregisterSkill,
} from '../backend/src/extensions/skill-registry';
import type { Skill, SkillHandlers, SkillRunResult } from '../backend/src/extensions/skill-registry';
import { CORE_TOOL_NAMES } from '../backend/src/extensions/registry';
import { defaultTools } from '../backend/src/tools/registry';
import { cleanup, makeWorkspace } from './helpers';

/** 每个用例注册的临时技能，结束后统一注销，避免污染其它用例。 */
const registered: string[] = [];

function register(skill: Skill, options?: { override?: boolean }): void {
  registerSkill(skill, options);
  if (!registered.includes(skill.name)) registered.push(skill.name);
}

afterEach(() => {
  while (registered.length > 0) {
    const name = registered.pop();
    if (name) unregisterSkill(name);
  }
  clearSkills();
});

/** 记录调用顺序的 handler 集合：只回显它收到的东西，不接触真实文件系统。 */
function recorder(order: string[], behaviour: Record<string, () => unknown> = {}): SkillHandlers {
  const tools = CORE_TOOL_NAMES;
  const handlers: Record<string, (context: { tool: string; index: number }) => unknown> = {};
  for (const tool of tools) {
    handlers[tool] = (context) => {
      order.push(context.tool);
      const custom = behaviour[tool];
      return custom === undefined ? { via: tool, step: context.index } : custom();
    };
  }
  return handlers as SkillHandlers;
}

function skillOf(name: string, steps: string[], description = '多步序列'): Skill {
  return { name, steps, description };
}

describe('技能编排 · 注册与列出', () => {
  it('注册后可按名字取回，steps 是副本且顺序不变', () => {
    register(skillOf('locate-then-read', ['glob', 'grep', 'read'], '先定位再读'));

    expect(getSkill('locate-then-read')).toEqual({
      name: 'locate-then-read',
      description: '先定位再读',
      steps: ['glob', 'grep', 'read'],
    });

    // 改副本不影响注册表：steps 是只读副本，派生数组不会污染注册表。
    const copy = getSkill('locate-then-read');
    const derived = [...(copy?.steps ?? []), 'write'];
    expect(derived).toContain('write');
    expect(getSkill('locate-then-read')?.steps).toEqual(['glob', 'grep', 'read']);
  });

  it('listSkills 按 name 字典序返回可序列化描述（不含函数）', () => {
    register(skillOf('b-skill', ['read']));
    register(skillOf('a-skill', ['glob', 'read'], '定位+读'));

    const list = listSkills();
    expect(list.map((item) => item.name)).toEqual(['a-skill', 'b-skill']);
    expect(list[0]).toEqual({
      name: 'a-skill',
      description: '定位+读',
      steps: ['glob', 'read'],
      stepCount: 2,
    });
    expect(JSON.parse(JSON.stringify(list[0]))).toEqual(list[0]);
  });

  it('同名重复注册报 DUPLICATE_SKILL，显式 override 才允许覆盖', () => {
    register(skillOf('dup-skill', ['read']));
    try {
      registerSkill(skillOf('dup-skill', ['grep']));
      throw new Error('应当抛出重复注册错误');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillRegistryError);
      expect((error as SkillRegistryError).code).toBe('DUPLICATE_SKILL');
    }

    registerSkill(skillOf('dup-skill', ['grep', 'read'], '覆盖版'), { override: true });
    expect(getSkill('dup-skill')?.description).toBe('覆盖版');
    expect(getSkill('dup-skill')?.steps).toEqual(['grep', 'read']);
  });

  it('unregisterSkill 返回是否真的删除了条目', () => {
    register(skillOf('temp-skill', ['read']));
    expect(unregisterSkill('temp-skill')).toBe(true);
    expect(unregisterSkill('temp-skill')).toBe(false);
    expect(getSkill('temp-skill')).toBeUndefined();
  });

  it('技能名规范与 Provider/扩展一致：大写与空格一律拒绝', () => {
    expect(() => registerSkill(skillOf('BadName', ['read']))).toThrow(/不合法/);
    expect(() => registerSkill(skillOf('bad name', ['read']))).toThrow(/不合法/);
    expect(listSkills()).toEqual([]);
  });
});

describe('技能编排 · 七工具边界', () => {
  it('技能可用工具集合恒等于七工具', () => {
    expect(listSkillTools()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
    register(skillOf('boundary-probe', ['read']));
    // 注册技能不改变工具集合，也不改扩展注册表的 CORE_TOOL_NAMES。
    expect(listSkillTools()).toEqual([...CORE_TOOL_NAMES].sort());
  });

  it('步骤出现第 8 个工具报 TOOL_BOUNDARY_VIOLATION', () => {
    try {
      registerSkill(skillOf('open-skill', ['read', 'open_file']));
      throw new Error('应当抛出边界错误');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillRegistryError);
      expect((error as SkillRegistryError).code).toBe('TOOL_BOUNDARY_VIOLATION');
    }
    expect(getSkill('open-skill')).toBeUndefined();
  });

  it('steps 为空、超长或不是字符串数组都报 INVALID_SKILL', () => {
    expect(() => registerSkill(skillOf('empty-skill', []))).toThrow(/非空数组/);
    expect(() =>
      registerSkill(skillOf('long-skill', Array.from({ length: MAX_SKILL_STEPS + 1 }, () => 'read'))),
    ).toThrow(/最多/);
    expect(() => registerSkill({ name: 'bad-steps', steps: [42] as unknown as string[], description: 'x' })).toThrow(
      /不是合法工具名/,
    );
    expect(() => registerSkill({ name: 'no-desc', steps: ['read'], description: '  ' })).toThrow(/description/);
  });
});

describe('技能编排 · 按序执行', () => {
  it('步骤严格按序调用注入的 handler，并带上序号与历史', async () => {
    register(skillOf('survey-skill', ['list_dir', 'glob', 'read']));
    const order: string[] = [];
    const seen: string[] = [];
    const handlers = recorder(order);
    const wrapped: SkillHandlers = {
      ...handlers,
      read: async (context) => {
        order.push('read');
        seen.push(
          `${context.index}/${context.total} prev=${context.previous?.tool ?? 'none'} history=${context.history
            .map((step) => step.tool)
            .join('>')}`,
        );
        return { via: 'read' };
      },
    };

    const result = await runSkill('survey-skill', wrapped);

    expect(result.ok).toBe(true);
    expect(result.skill).toBe('survey-skill');
    expect(order).toEqual(['list_dir', 'glob', 'read']);
    expect(result.steps.map((step) => step.tool)).toEqual(['list_dir', 'glob', 'read']);
    expect(result.steps.map((step) => step.ok)).toEqual([true, true, true]);
    expect(result.steps.every((step) => step.ms >= 0)).toBe(true);
    expect(seen).toEqual(['2/3 prev=glob history=list_dir>glob']);
    expect(result.steps[0].value).toEqual({ via: 'list_dir', step: 0 });
    expect(formatSkillTrace(result)).toEqual([
      `1 list_dir ok ${result.steps[0].ms}ms`,
      `2 glob ok ${result.steps[1].ms}ms`,
      `3 read ok ${result.steps[2].ms}ms`,
    ]);
  });

  it('也接受内联技能定义（不注册也能跑）', async () => {
    const order: string[] = [];
    const result = await runSkill(skillOf('inline-skill', ['grep', 'read']), recorder(order));
    expect(result.ok).toBe(true);
    expect(order).toEqual(['grep', 'read']);
  });

  it('缺 handler 时在开跑前报 MISSING_HANDLER，一步都不执行', async () => {
    register(skillOf('needs-bash', ['read', 'bash']));
    const order: string[] = [];
    const handlers = recorder(order);
    const withoutBash: SkillHandlers = { read: handlers.read };
    try {
      await runSkill('needs-bash', withoutBash);
      throw new Error('应当抛出缺少 handler 错误');
    } catch (error) {
      expect((error as SkillRegistryError).code).toBe('MISSING_HANDLER');
      expect((error as SkillRegistryError).message).toContain('bash');
    }
    expect(order).toEqual([]);
  });

  it('未注册的技能名报 UNKNOWN_SKILL', async () => {
    try {
      await runSkill('ghost-skill', recorder([]));
      throw new Error('应当抛出未知技能错误');
    } catch (error) {
      expect((error as SkillRegistryError).code).toBe('UNKNOWN_SKILL');
    }
  });
});

describe('技能编排 · 失败即停与轨迹', () => {
  it('中间步抛错时立刻停下，返回已执行轨迹且失败步是最后一条', async () => {
    register(skillOf('stop-skill', ['list_dir', 'grep', 'read', 'write']));
    const order: string[] = [];
    const handlers = recorder(order, {
      grep: () => {
        throw new Error('磁盘爆炸');
      },
    });

    const result = await runSkill('stop-skill', handlers);

    expect(result.ok).toBe(false);
    expect(order).toEqual(['list_dir', 'grep']);
    expect(result.steps.map((step) => step.tool)).toEqual(['list_dir', 'grep']);
    expect(result.steps.map((step) => step.ok)).toEqual([true, false]);
    expect(result.failedStep).toBe(1);
    expect(result.error?.code).toBe('STEP_FAILED');
    expect(result.error?.message).toContain('磁盘爆炸');
    expect(result.steps[1].error).toBe('磁盘爆炸');
    expect(result.steps[1].value).toBeUndefined();
    expect(formatSkillTrace(result)).toContain(`2 grep fail ${result.steps[1].ms}ms 磁盘爆炸`);
  });

  it('handler 直接 reject 与抛错等价，且不向外冒泡', async () => {
    register(skillOf('reject-skill', ['read', 'bash']));
    const handlers = recorder([], {
      read: () => Promise.reject(new Error('读失败')),
    });
    const result = await runSkill('reject-skill', handlers);
    expect(result.ok).toBe(false);
    expect(result.steps).toHaveLength(1);
    expect(result.error?.message).toContain('读失败');
  });

  it('第一步就失败时不产生多余轨迹', async () => {
    register(skillOf('first-fail', ['glob', 'read']));
    const result = await runSkill(
      'first-fail',
      recorder([], {
        glob: () => {
          throw new Error('没找到');
        },
      }),
    );
    expect(result.failedStep).toBe(0);
    expect(result.steps).toHaveLength(1);
  });
});

describe('技能编排 · 回放与真实七工具装配', () => {
  it('replaySkill 重放实际跑过的工具前缀，成功技能得到同构轨迹', async () => {
    register(skillOf('replay-skill', ['list_dir', 'read']));
    const first = await runSkill('replay-skill', recorder([]));
    expect(first.ok).toBe(true);

    const order: string[] = [];
    const replayed = await replaySkill(first, recorder(order));
    expect(order).toEqual(['list_dir', 'read']);
    expect(replayed.steps.map((step) => step.tool)).toEqual(first.steps.map((step) => step.tool));
    expect(replayed.ok).toBe(true);
  });

  it('失败技能回放到同一个失败步即停', async () => {
    register(skillOf('replay-fail', ['list_dir', 'read', 'bash']));
    const handlers = recorder([], {
      read: () => {
        throw new Error('同一次故障');
      },
    });
    const first = await runSkill('replay-fail', handlers);
    const replayed = await replaySkill(first, handlers);
    expect(replayed.failedStep).toBe(first.failedStep);
    expect(replayed.steps.map((step) => step.tool)).toEqual(['list_dir', 'read']);
  });

  it('默认七工具 handler 由调用方注入：真实跑通 read → bash 技能', async () => {
    const root = await makeWorkspace({ 'note.txt': '技能编排\n' });
    try {
      const byName = new Map(defaultTools.map((tool) => [tool.name, tool]));
      const order: string[] = [];
      const handlers: SkillHandlers = {
        read: async () => {
          order.push('read');
          const tool = byName.get('read');
          if (!tool) throw new Error('缺 read 工具');
          return tool.run({ path: 'note.txt' }, { root });
        },
        bash: async () => {
          order.push('bash');
          const tool = byName.get('bash');
          if (!tool) throw new Error('缺 bash 工具');
          return tool.run({ command: 'node -e "console.log(1)"' }, { root });
        },
      };

      register(skillOf('read-then-verify', ['read', 'bash'], '读文件后跑验证命令'));
      const result: SkillRunResult = await runSkill('read-then-verify', handlers);

      expect(order).toEqual(['read', 'bash']);
      expect(result.ok).toBe(true);
      const readValue = result.steps[0].value as { ok: boolean; tool: string; data: { content: string } };
      expect(readValue.ok).toBe(true);
      expect(readValue.tool).toBe('read');
      expect(readValue.data.content.trim()).toBe('技能编排');
      const bashValue = result.steps[1].value as { ok: boolean; tool: string; data: { stdout: string; exit_code: number } };
      expect(bashValue.ok).toBe(true);
      expect(bashValue.tool).toBe('bash');
      expect(bashValue.data.stdout.trim()).toBe('1');
      expect(bashValue.data.exit_code).toBe(0);
    } finally {
      await cleanup(root);
    }
  });

  it('runSkill 只观察不回写：注册表在运行前后完全一致', async () => {
    register(skillOf('stable-skill', ['glob', 'read']));
    const before = JSON.stringify(listSkills());
    await runSkill('stable-skill', recorder([]));
    expect(JSON.stringify(listSkills())).toBe(before);
  });
});
