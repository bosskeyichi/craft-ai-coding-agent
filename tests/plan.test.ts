import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import {
  DEFAULT_MAX_PLAN_STEPS,
  PLAN_STAGES,
  PLAN_TOOLS,
  PLAN_VERSION,
  PlanError,
  applyPlanConfirmed,
  assertPlan,
  buildPlan,
  comparePlanWithTrace,
  extractKeywordHint,
  extractPathHint,
  formatPlan,
  parsePlan,
  serializePlan,
  toPlanPrompt,
  type AgentPlan,
} from '../backend/src/agent/plan';
import {
  buildPlanView,
  classifyPlanTask,
  extractReplacementPair,
  isReadOnlyTask,
  planSummaryLine,
  toExecutablePlan,
  wantsVerification,
} from '../frontend/src/lib/planUi';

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

const FIXED_NOW = '2026-12-02T13:00:00.000Z';
const TASK = '把 backend/src/app.ts 里的 `console.log("hello")` 改成 `console.log("hello world")` 并验证';

/** 捕获 PlanError 的 code，便于断言错误分类而不是只断言"抛错"。 */
function planErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof PlanError) return error.code;
    return `NOT_PLAN_ERROR:${error instanceof Error ? error.message : String(error)}`;
  }
  return 'NO_ERROR';
}

/** 用 DemoProvider 跑一次真实闭环，拿 buildTrace 产出的 trace。 */
async function runDemoTrace() {
  const root = await ws({ 'app.js': 'console.log("hello");\n' });
  const run = await runAgent({
    provider: new DemoProvider({
      target: 'app.js',
      find: 'console.log("hello")',
      replace: 'console.log("hello world")',
    }),
    tools: defaultTools,
    root,
    task: '把 hello 改成 hello world 并验证',
    trace: {},
  });
  if (!run.trace) throw new Error('DemoProvider 未产出 trace');
  return { run, trace: run.trace };
}

describe('计划结构 · buildPlan(task)', () => {
  it('按五阶段顺序产出 7 步，工具全部落在七工具白名单内', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });

    expect(plan.version).toBe(PLAN_VERSION);
    expect(plan.source).toBe('task');
    expect(plan.task).toBe(TASK);
    expect(plan.createdAt).toBe(FIXED_NOW);

    expect(plan.steps.map((step) => step.stage)).toEqual([
      'survey',
      'locate',
      'locate',
      'understand',
      'modify',
      'modify',
      'verify',
    ]);
    expect(plan.steps.map((step) => step.tool)).toEqual([
      'list_dir',
      'glob',
      'grep',
      'read',
      'edit',
      'write',
      'bash',
    ]);

    plan.steps.forEach((step, i) => {
      expect(step.index).toBe(i);
      expect(PLAN_STAGES).toContain(step.stage);
      expect(PLAN_TOOLS).toContain(step.tool);
      expect(step.goal.length).toBeGreaterThan(0);
      expect(step.expect.length).toBeGreaterThan(0);
      expect(typeof step.required).toBe('boolean');
      expect(step.args).toBeTypeOf('object');
    });

    expect(plan.summary.stepCount).toBe(7);
    expect(plan.summary.requiredCount).toBe(6);
    expect(plan.summary.byStage).toEqual({
      survey: 1,
      locate: 2,
      understand: 1,
      modify: 2,
      verify: 1,
    });
    expect(plan.summary.tools).toEqual([
      'list_dir',
      'glob',
      'grep',
      'read',
      'edit',
      'write',
      'bash',
    ]);
  });

  it('从任务文本启发式提取目标文件与搜索字面量，并落进 args', () => {
    expect(extractPathHint(TASK)).toBe('backend/src/app.ts');
    expect(extractKeywordHint(TASK)).toBe('console.log("hello")');
    expect(extractKeywordHint('没有引号的任务描述')).toBeUndefined();
    expect(extractPathHint('没有文件名的任务描述')).toBeUndefined();

    const plan = buildPlan(TASK, { now: FIXED_NOW });
    const byTool = (name: string) => plan.steps.find((step) => step.tool === name)!;

    expect(byTool('glob').args.pattern).toBe('**/app.ts');
    expect(byTool('grep').args.pattern).toBe('console.log("hello")');
    expect(byTool('read').args.path).toBe('backend/src/app.ts');
    expect(byTool('edit').args.path).toBe('backend/src/app.ts');
    expect(byTool('bash').args.command).toBe('npm run verify');
    expect(byTool('grep').required).toBe(true);
  });

  it('任务里没有字面量时 grep 降级为可选步骤，write 也是可选', () => {
    const plan = buildPlan('把登录页的标题改一下', { now: FIXED_NOW });
    const grep = plan.steps.find((step) => step.tool === 'grep')!;
    const write = plan.steps.find((step) => step.tool === 'write')!;

    expect(grep.required).toBe(false);
    expect(grep.when).toBeTypeOf('string');
    expect(write.required).toBe(false);
    expect(plan.summary.requiredCount).toBe(5);
  });

  it('显式选项覆盖启发式结果，并支持注入验证命令与步数上限', () => {
    const plan = buildPlan('随便改点什么', {
      now: FIXED_NOW,
      path: 'src/login.ts',
      keyword: 'title',
      verifyCommand: 'npm test',
      maxSteps: 4,
    });

    expect(plan.steps).toHaveLength(4);
    expect(plan.steps[plan.steps.length - 1].tool).toBe('bash');
    expect(plan.steps[plan.steps.length - 1].args.command).toBe('npm test');
    expect(plan.steps.some((step) => step.tool === 'read')).toBe(true);
  });

  it('裁剪时先砍可选与冗余步骤，收尾验证始终保留', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW, maxSteps: 3 });
    expect(plan.steps.map((step) => step.tool)).toEqual(['read', 'edit', 'bash']);
    expect(plan.steps.map((step) => step.index)).toEqual([0, 1, 2]);
  });

  it('默认上限是 DEFAULT_MAX_PLAN_STEPS 且不裁剪 7 步模板', () => {
    expect(DEFAULT_MAX_PLAN_STEPS).toBe(8);
    expect(buildPlan(TASK, { now: FIXED_NOW }).steps).toHaveLength(7);
  });

  it('纯函数：两次调用互不共享引用，也不修改入参', () => {
    const a = buildPlan(TASK, { now: FIXED_NOW });
    const b = buildPlan(TASK, { now: FIXED_NOW });

    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a.steps[0]).not.toBe(b.steps[0]);

    a.steps[0].goal = '被改掉';
    expect(b.steps[0].goal).not.toBe('被改掉');
  });
});

describe('计划结构 · buildPlan(trace)', () => {
  it('按真实轨迹反推：工具序列与 trace 一致，且带回 observed 结果', async () => {
    const { trace } = await runDemoTrace();
    const plan = buildPlan(trace, { now: FIXED_NOW });

    expect(plan.source).toBe('trace');
    expect(plan.task).toBe(trace.task);
    expect(plan.steps.map((step) => step.tool)).toEqual(trace.steps.map((step) => step.tool));
    expect(plan.steps.map((step) => step.stage)).toEqual(
      trace.steps.map((step) => step.stage ?? 'survey'),
    );

    plan.steps.forEach((step, i) => {
      expect(step.index).toBe(i);
      expect(step.required).toBe(true);
      expect(step.observed).toBeDefined();
      expect(step.observed?.ok).toBe(trace.steps[i].result.ok);
      expect(step.observed?.text.length).toBeGreaterThan(0);
      expect(JSON.stringify(step.args)).toBe(JSON.stringify(trace.steps[i].args));
    });

    const bash = plan.steps.find((step) => step.tool === 'bash')!;
    expect(bash.goal).toContain('执行');
    expect(bash.expect).toContain('成功');
  });

  it('失败步的 expect 保留错误码，便于确认时看到风险点', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const run = await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('read', { path: 'missing.txt' })] },
        { toolCalls: [], done: true, content: '放弃' },
      ]),
      tools: defaultTools,
      root,
      task: '读取不存在的文件',
      trace: {},
    });

    const plan = buildPlan(run.trace!, { now: FIXED_NOW });
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].observed?.ok).toBe(false);
    expect(plan.steps[0].expect).toContain('失败(');
    expect(plan.steps[0].expect).toContain('需重试');
  });

  it('接受 { task, trace } 组合入参，task 可覆盖 trace 里的任务名', async () => {
    const { trace } = await runDemoTrace();
    const plan = buildPlan({ task: '复核改标题', trace }, { now: FIXED_NOW });

    expect(plan.source).toBe('trace');
    expect(plan.task).toBe('复核改标题');
    expect(plan.steps).toHaveLength(trace.steps.length);
  });

  it('既没有任务也没有 trace 时报 PLAN_EMPTY', () => {
    expect(planErrorCode(() => buildPlan('', { now: FIXED_NOW }))).toBe('PLAN_EMPTY');
    expect(planErrorCode(() => buildPlan('   '))).toBe('PLAN_EMPTY');
  });
});

describe('计划断言与序列化', () => {
  it('serializePlan 与 parsePlan 往返等价，排版与 trace 一致', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });
    const json = serializePlan(plan);

    expect(json.endsWith('\n')).toBe(true);
    expect(json).toBe(`${JSON.stringify(JSON.parse(json), null, 2)}\n`);

    const restored = parsePlan(json);
    expect(restored).toEqual(plan);
    expect(assertPlan(restored)).toEqual(plan);
  });

  it('assertPlan 对版本 / 工具 / 空步骤 / index 错位分别报错', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });

    expect(planErrorCode(() => assertPlan({ ...plan, version: 2 }))).toBe(
      'PLAN_VERSION_UNSUPPORTED',
    );
    expect(planErrorCode(() => assertPlan({ ...plan, steps: [] }))).toBe('PLAN_EMPTY');
    expect(planErrorCode(() => assertPlan({ ...plan, task: '  ' }))).toBe('PLAN_INVALID');
    expect(planErrorCode(() => assertPlan({ ...plan, source: 'guess' }))).toBe('PLAN_INVALID');
    expect(planErrorCode(() => assertPlan(null))).toBe('PLAN_INVALID');

    const wrongIndex = { ...plan, steps: [{ ...plan.steps[0], index: 3 }, ...plan.steps.slice(1)] };
    expect(planErrorCode(() => assertPlan(wrongIndex))).toBe('PLAN_INVALID');

    const badTool = { ...plan, steps: [{ ...plan.steps[0], tool: 'copy_file' }, ...plan.steps.slice(1)] };
    expect(planErrorCode(() => assertPlan(badTool))).toBe('PLAN_UNKNOWN_TOOL');

    const badStage = { ...plan, steps: [{ ...plan.steps[0], stage: 'deploy' }, ...plan.steps.slice(1)] };
    expect(planErrorCode(() => assertPlan(badStage))).toBe('PLAN_INVALID');

    const badArgs = { ...plan, steps: [{ ...plan.steps[0], args: null }, ...plan.steps.slice(1)] };
    expect(planErrorCode(() => assertPlan(badArgs))).toBe('PLAN_INVALID');
  });

  it('parsePlan 拒绝非法 JSON，不静默降级', () => {
    expect(planErrorCode(() => parsePlan('{ 不是 JSON'))).toBe('PLAN_INVALID');
    expect(planErrorCode(() => parsePlan('[]'))).toBe('PLAN_INVALID');
    expect(planErrorCode(() => parsePlan(JSON.stringify({ version: PLAN_VERSION })))).toBe(
      'PLAN_INVALID',
    );
  });

  it('formatPlan 与 toPlanPrompt 复用同一份人读清单', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });
    const lines = formatPlan(plan);

    expect(lines).toHaveLength(plan.steps.length + 1);
    expect(lines[0]).toContain('执行计划');
    expect(lines[0]).toContain('计划版本 1');
    expect(lines[1]).toContain('[浏览]');
    expect(lines[1]).toContain('list_dir');
    expect(lines[lines.length - 1]).toContain('[验证]');
    expect(lines[lines.length - 1]).toContain('bash');

    const prompt = toPlanPrompt(plan);
    expect(prompt.endsWith('\n')).toBe(true);
    expect(prompt.split('\n').filter((line) => line !== '')).toEqual(lines);
  });
});

describe('applyPlanConfirmed · 确认后的执行序列', () => {
  it('默认输出可逐条 dispatch 的序列，顺序与计划一致', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });
    const executable = applyPlanConfirmed(plan);

    expect(executable.version).toBe(PLAN_VERSION);
    expect(executable.task).toBe(TASK);
    expect(executable.sequence).toEqual(plan.steps.map((step) => step.tool));
    expect(executable.steps.map((step) => step.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(executable.steps.map((step) => step.planIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(executable.skipped).toEqual([]);

    executable.steps.forEach((step, i) => {
      expect(step.stage).toBe(plan.steps[i].stage);
      expect(step.goal).toBe(plan.steps[i].goal);
      expect(step.expect).toBe(plan.steps[i].expect);
      expect(step.args).toEqual(plan.steps[i].args);
      expect(step.args).not.toBe(plan.steps[i].args);
    });
  });

  it('skipOptional 跳过可选步骤，跳过项进入 skipped 且不占执行序号', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });
    const executable = applyPlanConfirmed(plan, { skipOptional: true });

    expect(executable.sequence).toEqual(['list_dir', 'glob', 'grep', 'read', 'edit', 'bash']);
    expect(executable.skipped).toHaveLength(1);
    expect(executable.skipped[0]).toMatchObject({ index: 5, tool: 'write' });
    expect(executable.skipped[0].reason).toContain('可选');
    expect(executable.steps.map((step) => step.planIndex)).toEqual([0, 1, 2, 3, 4, 6]);
  });

  it('可用工具集合收窄时，不在集合里的步骤进入 skipped', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });
    const executable = applyPlanConfirmed(plan, { tools: ['list_dir', 'read', 'bash'] });

    expect(executable.sequence).toEqual(['list_dir', 'read', 'bash']);
    expect(executable.skipped.map((item) => item.tool)).toEqual(['glob', 'grep', 'edit', 'write']);
    executable.skipped.forEach((item) => {
      expect(item.reason).toContain('不在可用集合');
    });
  });

  it('全部被跳过时抛 PLAN_EMPTY，不返回空序列', async () => {
    const { trace } = await runDemoTrace();
    const plan = buildPlan(trace, { now: FIXED_NOW });
    // trace 反推的计划只含 list_dir / read / edit / bash，可用集合故意把它们全排除。
    expect(planErrorCode(() => applyPlanConfirmed(plan, { tools: ['glob', 'grep', 'write'] }))).toBe(
      'PLAN_EMPTY',
    );
  });

  it('拒绝结构不合法的计划，并保持入参不变', () => {
    const plan = buildPlan(TASK, { now: FIXED_NOW });
    const before = JSON.stringify(plan);

    expect(planErrorCode(() => applyPlanConfirmed({ ...plan, steps: [] }))).toBe('PLAN_EMPTY');
    expect(JSON.stringify(plan)).toBe(before);

    const executable = applyPlanConfirmed(plan);
    expect(JSON.stringify(plan)).toBe(before);
    expect(executable.steps[0].args).not.toBe(plan.steps[0].args);
  });

  it('执行序列可序列化为 JSON，可直接跨进程传给宿主', () => {
    const executable = applyPlanConfirmed(buildPlan(TASK, { now: FIXED_NOW }));
    const json = JSON.stringify(executable);
    const restored = JSON.parse(json) as typeof executable;

    expect(restored.sequence).toEqual(executable.sequence);
    expect(restored.steps).toEqual(executable.steps);
  });
});

describe('计划 vs 真实轨迹 · 可断言', () => {
  it('由 trace 反推的计划与 trace 完全对齐', async () => {
    const { trace } = await runDemoTrace();
    const plan = buildPlan(trace, { now: FIXED_NOW });
    const alignment = comparePlanWithTrace(plan, trace);

    expect(alignment.matches).toBe(true);
    expect(alignment.extraActual).toEqual([]);
    expect(alignment.missingActual).toEqual([]);
    alignment.pairs.forEach((pair) => {
      expect(pair.same).toBe(true);
      expect(pair.planned).toBe(pair.actual);
    });
  });

  it('按任务模板生成的 7 步计划与真实 4 步轨迹不一致，差异逐位可见', async () => {
    const { trace } = await runDemoTrace();
    const plan = buildPlan('把 hello 改成 hello world 并验证', { now: FIXED_NOW });
    const alignment = comparePlanWithTrace(plan, trace);

    expect(plan.steps).toHaveLength(7);
    expect(trace.steps).toHaveLength(4);
    expect(alignment.matches).toBe(false);
    expect(alignment.pairs).toHaveLength(7);
    expect(alignment.pairs[0]).toEqual({
      index: 0,
      planned: 'list_dir',
      actual: 'list_dir',
      same: true,
    });
    expect(alignment.pairs[1]).toEqual({
      index: 1,
      planned: 'glob',
      actual: 'read',
      same: false,
    });
    expect(alignment.pairs[6]).toEqual({
      index: 6,
      planned: 'bash',
      actual: '—',
      same: false,
    });
    expect(alignment.missingActual).toEqual(['edit', 'write', 'bash']);
  });

  it('trace 版本不受支持时抛 PLAN_INVALID，而不是静默比较', async () => {
    const { trace } = await runDemoTrace();
    const plan = buildPlan(TASK, { now: FIXED_NOW });

    expect(
      planErrorCode(() => comparePlanWithTrace(plan, { ...trace, version: 99 } as typeof trace)),
    ).toBe('PLAN_INVALID');
    expect(planErrorCode(() => comparePlanWithTrace(plan, null as unknown as typeof trace))).toBe(
      'PLAN_INVALID',
    );
  });

  it('计划本身也能作为后续轮次的输入：先规划、确认、再按实际 trace 复核', async () => {
    const planned = buildPlan('把 hello 改成 hello world 并验证', { now: FIXED_NOW });
    // 任务里没有反引号 / 引号字面量，grep 与 write 都是可选步骤，确认时一并跳过。
    const confirmed = applyPlanConfirmed(planned, { skipOptional: true });
    expect(confirmed.sequence).toEqual(['list_dir', 'glob', 'read', 'edit', 'bash']);
    expect(confirmed.skipped.map((item) => item.tool)).toEqual(['grep', 'write']);

    const { trace } = await runDemoTrace();
    const actual: AgentPlan = buildPlan(trace, { now: FIXED_NOW });
    expect(comparePlanWithTrace(actual, trace).matches).toBe(true);
    expect(actual.steps.map((step) => step.tool)).toEqual(['list_dir', 'read', 'edit', 'bash']);
  });
});

describe('前端计划推导 · 只读任务不排修改与验证步骤', () => {
  // 真实缺陷：规划模式给「阅读 README.md 第一行并报告」也排了 edit，agent 执行到
  // 编辑阶段报「编辑阶段失败，停止」。只读任务没有可改的东西，也不该跑验证命令。
  const READ_TASK = '阅读 README.md 第一行并报告';
  const WRITE_TASK = '把 backend/src/app.ts 里的 hello 改成 hi 并验证';
  const MODIFY_TOOLS = ['edit', 'write', 'bash'];

  it('isReadOnlyTask：只读 / 问答任务是 true，写 / 改任务是 false', () => {
    for (const task of [
      READ_TASK,
      '看一下 package.json 里有哪些脚本',
      '解释 frontend/src/lib/planUi.ts 的 buildPlanView 做了什么',
      '列出 tests 目录下的测试文件',
      'What does the verify script do?',
      'read README.md and report the first line',
    ]) {
      expect(isReadOnlyTask(task), task).toBe(true);
    }

    for (const task of [
      WRITE_TASK,
      '新增一个 tests/plan-intent.test.ts',
      '修复登录按钮点击无反应的问题',
      '删除遗留的 tmp 文件',
      'update the README title',
      '修改 README 的第一行',
    ]) {
      expect(isReadOnlyTask(task), task).toBe(false);
    }
  });

  it('isReadOnlyTask：「修改 / 更新」当名词用时仍判为只读任务', () => {
    expect(isReadOnlyTask('阅读 README.md 里的修改纪律并报告')).toBe(true);
    expect(isReadOnlyTask('解释 commit 前要做的检查与更新流程')).toBe(true);
    // 空任务没有意图，按写任务兜底（保守：宁可多排一步可取消）。
    expect(isReadOnlyTask('   ')).toBe(false);
  });

  it('只读任务只排定位与理解，不产生 edit / write / bash 步骤', () => {
    const view = buildPlanView({ task: READ_TASK });

    expect(view.intent).toBe('read');
    expect(view.steps.map((step) => step.tool)).toEqual(['glob', 'read']);
    expect(view.steps.filter((step) => MODIFY_TOOLS.includes(step.tool))).toEqual([]);
    // 阶段只剩定位与理解：没有修改、也没有验证阶段。
    expect(view.stages.map((group) => group.stage)).toEqual(['locate', 'understand']);
    expect(view.summary.tools).toEqual(['glob', 'read']);
    // 只读任务不是空计划：确认按钮仍然可点。
    expect(view.empty).toBe(false);

    const executable = toExecutablePlan(view, { skipOptional: true });
    expect(executable.sequence).toEqual(['glob', 'read']);
    expect(executable.skipped).toEqual([]);
    // 摘要讲清楚为什么没有修改步骤，避免用户以为计划缺了一半。
    expect(planSummaryLine(view)).toContain('只读任务');
  });

  it('只读任务的 grep 只在任务里真有字面量时才排', () => {
    const keywordView = buildPlanView({ task: '查看 README.md 里 `npm run verify` 的说明并报告' });
    expect(keywordView.steps.map((step) => step.tool)).toEqual(['glob', 'grep', 'read']);
    const grep = keywordView.steps.find((step) => step.tool === 'grep')!;
    expect(grep.args.pattern).toBe('npm run verify');
    expect(grep.required).toBe(true);

    // 没有字面量时不排空 pattern 的 grep。
    const plainView = buildPlanView({ task: READ_TASK });
    expect(plainView.steps.some((step) => step.tool === 'grep')).toBe(false);
  });

  it('没有目标文件的只读任务先浏览顶层再定位，仍不排修改', () => {
    const view = buildPlanView({ task: '列出 tests 目录下的测试文件并说明用途' });

    expect(view.intent).toBe('read');
    expect(view.steps.map((step) => step.tool)).toEqual(['list_dir', 'glob', 'read']);
    expect(view.steps.some((step) => MODIFY_TOOLS.includes(step.tool))).toBe(false);
  });

  it('只读计划被步数上限裁剪时仍保留 read，不裁成空计划', () => {
    const view = buildPlanView({
      task: '查看 README.md 里 `npm run verify` 的说明并报告',
      maxSteps: 2,
    });

    expect(view.steps.map((step) => step.tool)).toEqual(['glob', 'read']);
    expect(view.steps.some((step) => MODIFY_TOOLS.includes(step.tool))).toBe(false);
  });

  it('写 / 改任务仍走五阶段模板，原计划不被破坏', () => {
    const view = buildPlanView({ task: WRITE_TASK });

    expect(view.intent).toBe('write');
    expect(view.kind).toBe('modify');
    // 任务里没有引号字面量：不排空 pattern 的 grep（旧实现会保留一个必跑的空搜索）。
    expect(view.steps.map((step) => step.tool)).toEqual([
      'list_dir',
      'glob',
      'read',
      'edit',
      'bash',
    ]);
    // 该任务带「把 hello 改成 hi」的替换对与「并验证」诉求：edit 与 bash 都是必经。
    // 分组按阶段去重：5 步落在 5 个阶段里。
    expect(view.stages.map((group) => group.stage)).toEqual([
      'survey',
      'locate',
      'understand',
      'modify',
      'verify',
    ]);
    expect(view.stages.find((group) => group.stage === 'modify')!.steps).toHaveLength(1);
    // 替换对与验证诉求都命中：5 步全部必经，没有可选步骤。
    expect(view.summary.requiredCount).toBe(5);
    expect(view.summary.optionalCount).toBe(0);
    expect(planSummaryLine(view)).not.toContain('只读任务');
  });

  it('显式 intent 覆盖自动识别，便于上层强制走某种模板', () => {
    const forcedWrite = buildPlanView({ task: READ_TASK, intent: 'write' });
    expect(forcedWrite.intent).toBe('write');
    // 强制走写模板会重新排上 verify 之外的读阶段，并放开 edit 的替换对限制。
    expect(forcedWrite.steps.map((step) => step.stage)).toContain('understand');
    const forcedPair = buildPlanView({ task: '把 README.md 里的 hello 改成 hi', intent: 'write' });
    expect(forcedPair.steps.some((step) => step.tool === 'edit')).toBe(true);

    const forcedRead = buildPlanView({ task: WRITE_TASK, intent: 'read' });
    expect(forcedRead.intent).toBe('read');
    expect(forcedRead.steps.some((step) => MODIFY_TOOLS.includes(step.tool))).toBe(false);
  });

  it('trace 反推不受意图识别影响：真实发生过的 edit 原样保留', () => {
    const view = buildPlanView({
      task: READ_TASK,
      trace: [
        { index: 0, stage: 'understand', tool: 'read', args: { path: 'README.md' }, result: { ok: true, text: 'x' } },
        { index: 1, stage: 'modify', tool: 'edit', args: { path: 'README.md' }, result: { ok: true, text: 'y' } },
      ],
    });

    expect(view.source).toBe('trace');
    expect(view.intent).toBe('write');
    expect(view.steps.map((step) => step.tool)).toEqual(['read', 'edit']);
  });

  it('classifyPlanTask：五类任务指令各自归位', () => {
    expect(classifyPlanTask('阅读 README.md 第一行并报告')).toBe('read');
    expect(classifyPlanTask('解释一下五阶段循环是什么')).toBe('qa');
    expect(classifyPlanTask('新增 tests/plan-intent.test.ts 覆盖意图分类')).toBe('create');
    expect(classifyPlanTask('把 README.md 里的 hello 改成 hi')).toBe('modify');
    expect(classifyPlanTask('先读 README.md，然后把里面的禁词表补进 tests/safety.test.ts')).toBe(
      'mixed',
    );
    // 空任务没有意图：按改写兜底，保持旧行为。
    expect(classifyPlanTask('   ')).toBe('modify');
  });

  it('新建任务只排写入与确认，不排 read / edit 这类必然落空的步骤', () => {
    const view = buildPlanView({ task: '新增 tests/plan-intent.test.ts 覆盖意图分类' });

    expect(view.kind).toBe('create');
    expect(view.intent).toBe('write');
    expect(view.steps.map((step) => step.tool)).toEqual(['list_dir', 'glob', 'write']);
    expect(view.steps.some((step) => step.tool === 'edit')).toBe(false);
    expect(view.steps.some((step) => step.tool === 'read')).toBe(false);
    expect(view.steps.find((step) => step.tool === 'write')!.required).toBe(true);
    // 任务没要求验证：不排必跑的 bash。
    expect(view.steps.some((step) => step.tool === 'bash')).toBe(false);
    expect(planSummaryLine(view)).toContain('新建任务');
  });

  it('新建任务明确要求验证时才排必经的 bash', () => {
    const view = buildPlanView({ task: '新建 docs/验收记录.md 并验证格式没问题' });

    expect(view.kind).toBe('create');
    expect(view.steps.map((step) => step.tool)).toEqual(['list_dir', 'glob', 'write', 'bash']);
    expect(view.steps.find((step) => step.tool === 'bash')!.required).toBe(true);
  });

  it('改写任务：没有「把 A 改成 B」的替换对时，不排注定失败的 edit', () => {
    const view = buildPlanView({ task: '修复登录按钮点击无反应的问题' });

    expect(view.kind).toBe('modify');
    // 根因：原来无条件 required:true 且 old_content 只能是占位符，执行必然命中不了。
    expect(view.steps.some((step) => step.tool === 'edit')).toBe(false);
    // 但改写任务仍保留定位与理解：改法由 read 的原文决定。
    expect(view.steps.map((step) => step.tool)).toContain('read');
    // 没要求验证：连 bash 都不排，不再硬塞一条必然无关的验证命令。
    expect(view.steps.some((step) => step.tool === 'bash')).toBe(false);
  });

  it('改写任务：有替换对时 edit 必经，且 args 直接带上原文与新内容', () => {
    const view = buildPlanView({ task: '把 README.md 里的 hello 改成 hi' });

    const edit = view.steps.find((step) => step.tool === 'edit')!;
    expect(edit.required).toBe(true);
    expect(edit.args).toMatchObject({
      path: 'README.md',
      old_content: 'hello',
      new_content: 'hi',
    });
    expect(edit.goal).toContain('hello');
    expect(edit.goal).toContain('hi');
    expect(extractReplacementPair('把 README.md 里的 hello 改成 hi')).toEqual({
      from: 'hello',
      to: 'hi',
    });
    // 没有替换对时解析返回 undefined，不编造原文。
    expect(extractReplacementPair('修复登录按钮点击无反应的问题')).toBeUndefined();
  });

  it('改写任务：任务要求验证时 bash 必经，否则可选', () => {
    expect(wantsVerification('把 README.md 里的 hello 改成 hi 并验证')).toBe(true);
    expect(wantsVerification('把 README.md 里的 hello 改成 hi')).toBe(false);

    const withVerify = buildPlanView({ task: '把 README.md 里的 hello 改成 hi 并跑测试' });
    expect(withVerify.steps.find((step) => step.tool === 'bash')!.required).toBe(true);

    // 没要求验证时根本不排 bash：计划里少一步无关的必跑命令。
    const without = buildPlanView({ task: '把 README.md 里的 hello 改成 hi' });
    expect(without.steps.some((step) => step.tool === 'bash')).toBe(false);
  });

  it('读写混合任务：先读后改，且保留读的阶段', () => {
    const view = buildPlanView({
      task: '先读 README.md，然后把里面的禁词表补进 tests/safety.test.ts',
    });

    expect(view.kind).toBe('mixed');
    expect(view.intent).toBe('write');
    // 先读：understand 阶段在列；后改：该任务没给「把 A 改成 B」的原文，故不硬排 edit。
    expect(view.steps.map((step) => step.stage)).toContain('understand');
    expect(view.steps.map((step) => step.tool)).toContain('read');
    expect(view.steps.some((step) => step.tool === 'edit')).toBe(false);
    expect(planSummaryLine(view)).toContain('先读后改');

    // 同样混合但给出替换对时，先读后改的顺序完整出现在计划里。
    const withPair = buildPlanView({
      task: '先读 README.md，然后把里面的 hello 改成 hi',
    });
    expect(withPair.kind).toBe('mixed');
    const tools = withPair.steps.map((step) => step.tool);
    expect(tools).toContain('read');
    expect(tools).toContain('edit');
    expect(tools.indexOf('read')).toBeLessThan(tools.indexOf('edit'));
  });

  it('纯问答任务：不排修改与验证，且按问答形态标注', () => {
    const view = buildPlanView({ task: '解释一下五阶段循环是什么' });

    expect(view.kind).toBe('qa');
    expect(view.intent).toBe('read');
    expect(view.steps.some((step) => MODIFY_TOOLS.includes(step.tool))).toBe(false);
    expect(view.steps.map((step) => step.tool)).toEqual(['list_dir', 'glob', 'read']);
    expect(planSummaryLine(view)).toContain('纯问答任务');
  });

  it('所有任务形态：required 步骤的 args 都带真实可执行参数，不留空 pattern', () => {
    const tasks = [
      READ_TASK,
      WRITE_TASK,
      '新增 tests/plan-intent.test.ts 覆盖意图分类',
      '解释一下五阶段循环是什么',
      '先读 README.md，然后把里面的禁词表补进 tests/safety.test.ts',
      '修复登录按钮点击无反应的问题',
      '把 README.md 里的 hello 改成 hi',
    ];

    for (const task of tasks) {
      const view = buildPlanView({ task });
      for (const step of view.steps) {
        if (step.tool === 'grep') {
          expect(String(step.args.pattern ?? ''), task + ' 的 grep 没有字面量').not.toBe('');
        }
        if (step.tool === 'bash') {
          expect(String(step.args.command ?? '')).not.toBe('');
        }
        // 必经步骤不能靠占位符参数执行：read / write / edit 的 path 必须能落地。
        if (step.required && ['read', 'write', 'edit'].includes(step.tool)) {
          expect(String(step.args.path ?? ''), task + ' 的 ' + step.tool + ' 缺路径').not.toBe('');
        }
      }
      // 任何形态都不允许出现「空计划」：确认按钮必须可点。
      expect(view.empty, task).toBe(false);
    }
  });

  it('必经的 edit 一定带真实原文：占位符版本的 edit 只能是可选步骤', () => {
    const tasks = [
      '阅读 README.md 第一行并报告',
      '解释一下五阶段循环是什么',
      '新增 tests/plan-intent.test.ts 覆盖意图分类',
      '把 README.md 里的 hello 改成 hi 并验证',
      '修复登录按钮点击无反应的问题',
      '先读 README.md，然后把里面的禁词表补进 tests/safety.test.ts',
    ];

    const view_steps = (task: string) => buildPlanView({ task }).steps;
    for (const task of tasks) {
      const executable = toExecutablePlan(buildPlanView({ task }));
      // 任何形态都不允许出现空计划：确认按钮必须可点。
      expect(executable.steps.length, task + ' 的执行序列为空').toBeGreaterThan(0);
      // 排出来的 edit 必须带真实原文与新内容，否则执行端一定命中不了。
      for (const step of view_steps(task).filter((item) => item.tool === 'edit')) {
        expect(String(step.args.old_content).startsWith('<'), task + ' 的必经 edit 原文是占位符').toBe(
          false,
        );
        expect(String(step.args.new_content).startsWith('<'), task + ' 的必经 edit 新内容是占位符').toBe(
          false,
        );
      }
      // grep 没有字面量时根本不排，因此执行序列里不会有空 pattern。
      for (const step of executable.steps.filter((item) => item.tool === 'grep')) {
        expect(String(step.args.pattern)).not.toBe('');
      }
    }
  });

  it('纯函数：只读判定与计划推导都不改入参，多次调用互不共享引用', () => {
    const input = { task: READ_TASK };
    const a = buildPlanView(input);
    const b = buildPlanView(input);

    expect(a).toEqual(b);
    expect(a.steps).not.toBe(b.steps);
    expect(input).toEqual({ task: READ_TASK });
    expect(isReadOnlyTask(READ_TASK)).toBe(isReadOnlyTask(READ_TASK));
  });
});
