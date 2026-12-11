import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import {
  TRACE_VERSION,
  assertTrace,
  buildTrace,
  parseTrace,
  serializeTrace,
  toIsoTimestamp,
  toTraceStep,
  writeTraceFile,
  type AgentTrace,
} from '../backend/src/agent/trace';
import { roundTracePath } from '../backend/src/cli';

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

const FIXED_NOW = '2026-11-28T12:00:00.000Z';

/** 用 DemoProvider 跑一次完整闭环，返回 run 与工作区根目录。 */
async function runDemo() {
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
  return { root, run };
}

describe('AgentStep JSON trace · 结构', () => {
  it('不传 trace 时 run.trace 为 undefined，steps 照旧', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const run = await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('read', { path: 'a.txt' })] },
        { toolCalls: [], done: true, content: '完成' },
      ]),
      tools: defaultTools,
      root,
      task: '读取',
    });

    expect(run.trace).toBeUndefined();
    expect(run.steps).toHaveLength(1);
    expect(run.task).toBe('读取');
  });

  it('trace 顶层字段完整：version/createdAt/task/status/stepCount/summary/steps', async () => {
    const { run } = await runDemo();
    const trace = run.trace!;

    expect(trace.version).toBe(TRACE_VERSION);
    expect(trace.task).toBe('把 hello 改成 hello world 并验证');
    expect(trace.status).toBe('completed');
    expect(trace.stepCount).toBe(run.steps.length);
    expect(trace.steps).toHaveLength(4);
    expect(trace.summary.byStage).toEqual({
      survey: 1,
      understand: 1,
      modify: 1,
      verify: 1,
    });
    expect(trace.summary.byTool).toEqual({ list_dir: 1, read: 1, edit: 1, bash: 1 });
    expect(trace.summary.failed).toBe(0);
    expect(Number.isNaN(Date.parse(trace.createdAt))).toBe(false);
    expect(typeof trace.finalMessage).toBe('string');
  });

  it('每一步都带 index/stage/tool/args/result 的 data 与 text', async () => {
    const { run } = await runDemo();
    const trace = run.trace!;

    trace.steps.forEach((step, i) => {
      expect(step.index).toBe(i);
      expect(typeof step.tool).toBe('string');
      expect(step.stage).not.toBeNull();
      expect(step.args).toBeTypeOf('object');
      expect(step.result.ok).toBe(true);
      if (step.result.ok) {
        expect(step.result.data).toBeTypeOf('object');
        expect(typeof step.result.text).toBe('string');
        expect(step.result.text.length).toBeGreaterThan(0);
      }
    });

    // 关键数据流可读回：read 的原文片段成为 edit.old_content。
    const readStep = trace.steps.find((step) => step.tool === 'read')!;
    const editStep = trace.steps.find((step) => step.tool === 'edit')!;
    const readContent = (readStep.result as { data: { content: string } }).data.content;
    expect(readContent).toContain(editStep.args.old_content as string);

    // bash 的 exit_code 也在 trace 里，可回放判断依据。
    const bashStep = trace.steps.find((step) => step.tool === 'bash')!;
    expect((bashStep.result as { data: { exit_code: number } }).data.exit_code).toBe(0);
  });

  it('失败步导出 error 而非 data', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const run = await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('read', { path: '不存在.txt' })] },
        { toolCalls: [], done: true, content: '结束' },
      ]),
      tools: defaultTools,
      root,
      task: '读取不存在的文件',
      trace: {},
    });

    const trace = run.trace!;
    expect(trace.summary.failed).toBe(1);
    const failed = trace.steps[0];
    expect(failed.result.ok).toBe(false);
    if (!failed.result.ok) {
      expect(failed.result.error.code).toBe('NOT_FOUND');
      expect(failed.result.error.message).toContain('不存在.txt');
      expect(failed.result.text).toContain('NOT_FOUND');
      expect('data' in failed.result).toBe(false);
    }
  });

  it('未知工具也进入 trace（UNKNOWN_TOOL）', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const run = await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('delete_file', { path: 'a.txt' })] },
        { toolCalls: [], done: true, content: '结束' },
      ]),
      tools: defaultTools,
      root,
      task: '尝试不存在的工具',
      trace: {},
    });

    const trace = run.trace!;
    expect(trace.steps[0].stage).toBeNull();
    expect(trace.summary.byStage).toMatchObject({ unknown: 1 });
    expect(trace.steps[0].result.ok).toBe(false);
  });
});

describe('AgentStep JSON trace · 序列化与读回', () => {
  it('serializeTrace 是缩进 JSON，parseTrace 读回深度相等', async () => {
    const { run } = await runDemo();
    const trace = run.trace!;
    const json = serializeTrace(trace);

    expect(json.endsWith('\n')).toBe(true);
    expect(json).toContain('\n  "version": 1');
    expect(parseTrace(json)).toEqual(trace);
  });

  it('buildTrace 可注入固定时钟，结果可复现', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const run = await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('read', { path: 'a.txt' })] },
        { toolCalls: [], done: true, content: '完成' },
      ]),
      tools: defaultTools,
      root,
      task: '读取',
    });

    const first = buildTrace(run, { now: FIXED_NOW, task: '读取' });
    const second = buildTrace(run, { now: FIXED_NOW, task: '读取' });
    expect(first.createdAt).toBe(FIXED_NOW);
    expect(serializeTrace(first)).toBe(serializeTrace(second));
    expect(first.steps).toHaveLength(1);
  });

  it('toTraceStep 与 AgentStep 字段一一对应，不改原对象', async () => {
    const { run } = await runDemo();
    const original = run.steps[0];
    const snapshot = JSON.stringify(original);
    const traceStep = toTraceStep(original);

    expect(traceStep.index).toBe(original.index);
    expect(traceStep.stage).toBe(original.stage);
    expect(traceStep.tool).toBe(original.tool);
    expect(traceStep.args).toEqual(original.args);
    // 原对象未被修改。
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it('parseTrace 拒绝非法 JSON、版本不符与 stepCount 不一致', () => {
    expect(() => parseTrace('{ 不是 json')).toThrow(/不是合法 JSON/);
    expect(() =>
      parseTrace(JSON.stringify({ version: 99, status: 'completed', steps: [], stepCount: 0 })),
    ).toThrow(/version/);
    expect(() =>
      parseTrace(JSON.stringify({ version: TRACE_VERSION, status: 'completed', steps: [], stepCount: 3 })),
    ).toThrow(/stepCount/);
  });

  it('assertTrace 拒绝非对象与缺失 steps', () => {
    expect(() => assertTrace(null)).toThrow(/不是对象/);
    expect(() => assertTrace({ version: TRACE_VERSION, status: 'completed' })).toThrow(/steps/);
  });
});

describe('AgentStep JSON trace · 端到端落盘可读回', () => {
  it('writeTraceFile 写到指定路径，文件可 parseTrace 读回并与内存 trace 相等', async () => {
    const { run } = await runDemo();
    const dir = await ws({});
    const target = path.join(dir, 'nested', 'trace.json');

    const written = await writeTraceFile(target, run.trace!);
    expect(written).toBe(path.resolve(target));

    const json = await fs.readFile(written, 'utf8');
    const readBack = parseTrace(json);
    expect(readBack).toEqual(run.trace);
    expect(readBack.steps.map((step) => step.tool)).toEqual([
      'list_dir',
      'read',
      'edit',
      'bash',
    ]);
  });

  it('落盘的 trace 能回放关键数据流（read 原文 → edit.old_content）', async () => {
    const { run } = await runDemo();
    const dir = await ws({});
    const target = path.join(dir, 'trace.json');
    await writeTraceFile(target, run.trace!);

    const replay: AgentTrace = parseTrace(await fs.readFile(target, 'utf8'));
    const readStep = replay.steps.find((step) => step.tool === 'read')!;
    const editStep = replay.steps.find((step) => step.tool === 'edit')!;
    const readData = (readStep.result as { data: { content: string } }).data;
    expect(readData.content).toContain(editStep.args.old_content as string);
    expect(readStep.result.text).toBe(run.steps[1].result.text);
  });

  it('max_steps 运行的 trace status 与 run 一致且无 finalMessage 伪造', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const run = await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('read', { path: 'a.txt' })] },
        { toolCalls: [callTool('read', { path: 'a.txt' })] },
      ]),
      tools: defaultTools,
      root,
      task: '一直读',
      maxSteps: 1,
      trace: {},
    });

    const trace = run.trace!;
    expect(run.status).toBe('max_steps');
    expect(trace.status).toBe('max_steps');
    expect(trace.stepCount).toBe(1);
    /*
     * 旧契约：max_steps 不带 finalMessage。
     * 新语义：跑满步数也要给用户一个结论（实测：并发编辑失败后跑满步数，
     * 用户只看到「跑满了」却不知道失败原因）。这里改为断言确实有可读结论。
     */
    expect(trace.finalMessage).toContain('达到步数上限');
  });

  it('roundTracePath 为每轮生成独立文件，保留扩展名', () => {
    expect(roundTracePath('./out/trace.json', 1)).toBe(path.join('out', 'trace', 'round-1.json'));
    expect(roundTracePath('./out/trace.json', 12)).toBe(path.join('out', 'trace', 'round-12.json'));
    expect(roundTracePath('./out/trace', 2)).toBe(path.join('out', 'trace', 'round-2.json'));
  });
});

describe('AgentStep JSON trace · 事件序号与时间戳（seq/at）', () => {
  it('每一步都有 seq 且从 0 连续递增，与 steps 下标一致', async () => {
    const { run } = await runDemo();
    const trace = run.trace!;

    expect(trace.steps.map((step) => step.seq)).toEqual([0, 1, 2, 3]);
    trace.steps.forEach((step, i) => {
      expect(step.seq).toBe(i);
      expect(step.index).toBe(i);
    });
  });

  it('每一步都有可解析的 at，且随 seq 严格递增', async () => {
    const { run } = await runDemo();
    const trace = run.trace!;

    const times = trace.steps.map((step) => Date.parse(step.at));
    for (const time of times) expect(Number.isNaN(time)).toBe(false);
    for (let i = 1; i < times.length; i += 1) {
      expect(times[i]).toBeGreaterThan(times[i - 1]);
    }
  });

  it('at 由 createdAt 派生：首步不早于 createdAt，注入固定时钟后完全可复现', async () => {
    const { run } = await runDemo();
    const trace = buildTrace(run, { now: FIXED_NOW });

    expect(trace.createdAt).toBe(FIXED_NOW);
    expect(Date.parse(trace.steps[0].at)).toBeGreaterThanOrEqual(Date.parse(FIXED_NOW));
    // 固定时钟 + 固定步序 → 时间戳逐字相同。
    const again = buildTrace(run, { now: FIXED_NOW });
    expect(again.steps.map((step) => step.at)).toEqual(trace.steps.map((step) => step.at));
  });

  it('seq/at 参与序列化与读回，parseTrace 往返不丢字段', async () => {
    const { run } = await runDemo();
    const trace = run.trace!;
    const readBack = parseTrace(serializeTrace(trace));

    expect(readBack.steps).toEqual(trace.steps);
    expect(readBack.steps[0].seq).toBe(0);
    expect(typeof readBack.steps[0].at).toBe('string');
  });

  it('toTraceStep 可注入 seq/at；缺省时 seq 回落 index，at 为当前时刻', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const run = await runAgent({
      provider: new ScriptedProvider([
        { toolCalls: [callTool('read', { path: 'a.txt' })] },
        { toolCalls: [], done: true, content: '完成' },
      ]),
      tools: defaultTools,
      root,
      task: '读取',
    });
    const step = run.steps[0];

    const custom = toTraceStep(step, { seq: 7, at: FIXED_NOW });
    expect(custom.seq).toBe(7);
    expect(custom.at).toBe(FIXED_NOW);
    expect(custom.index).toBe(step.index);

    const fallback = toTraceStep(step);
    expect(fallback.seq).toBe(step.index);
    expect(Number.isNaN(Date.parse(fallback.at))).toBe(false);
    // 派生字段不影响 AgentStep 本身。
    expect('seq' in step).toBe(false);
    expect('at' in step).toBe(false);
  });

  it('非法时间戳直接抛错，不静默降级', () => {
    const step = {
      index: 0,
      stage: 'understand' as const,
      tool: 'read',
      args: {},
      result: { ok: true as const, stage: 'understand' as const, tool: 'read', data: {}, text: 'ok' },
    };
    expect(() => toTraceStep(step, { at: 'not-a-date' })).toThrow(/时间戳不合法/);
    expect(() => toIsoTimestamp(Number.NaN)).toThrow(/时间戳不合法/);
  });
});
