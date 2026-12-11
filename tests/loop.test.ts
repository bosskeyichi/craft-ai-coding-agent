import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools, STAGE_TOOLS } from '../backend/src/tools/registry';
import type { ToolSuccess } from '../backend/src/tools/types';
import { runAgent } from '../backend/src/agent/loop';
import { DemoProvider } from '../backend/src/llm/demo-provider';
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

describe('工具边界', () => {
  it('注册表恰好是五阶段七工具，没有文件动词冗余工具', () => {
    const names = defaultTools.map((tool) => tool.name).sort();
    expect(names).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
    expect(names).not.toContain('open_file');
    expect(names).not.toContain('delete_file');
    expect(names).not.toContain('move_file');
    expect(Object.keys(STAGE_TOOLS)).toEqual([
      'survey',
      'locate',
      'understand',
      'modify',
      'verify',
    ]);
  });
});

describe('Agent 循环 · DemoProvider 端到端数据流', () => {
  it('read 原文成为 edit.old_content，bash 的 exit_code 驱动收工', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const provider = new DemoProvider({
      target: 'app.js',
      find: 'console.log("hello")',
      replace: 'console.log("hello world")',
    });

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '把 hello 改成 hello world 并验证',
    });

    expect(run.status).toBe('completed');
    expect(run.steps.map((step) => step.stage)).toEqual([
      'survey',
      'understand',
      'modify',
      'verify',
    ]);

    const readStep = run.steps.find((step) => step.tool === 'read');
    const editStep = run.steps.find((step) => step.tool === 'edit');
    const bashStep = run.steps.find((step) => step.tool === 'bash');
    expect(readStep).toBeDefined();
    expect(editStep).toBeDefined();
    expect(bashStep).toBeDefined();

    const readContent = (readStep?.result as ToolSuccess<{ content: string }>).data.content;
    const oldContent = editStep?.args.old_content as string;
    expect(readContent).toContain(oldContent);

    const bashData = (bashStep?.result as ToolSuccess<{ exit_code: number; stdout: string }>).data;
    expect(bashData.exit_code).toBe(0);
    expect(bashData.stdout).toContain('hello world');
    expect(run.finalMessage).toContain('验证通过');

    const finalContent = await fs.readFile(path.join(root, 'app.js'), 'utf8');
    expect(finalContent).toContain('console.log("hello world")');
  });
});

describe('Agent 循环 · 验证失败回到 edit 重试', () => {
  it('bash 非 0 → edit 修复 → bash 0 → 收工', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'app.js' })] },
      {
        toolCalls: [
          callTool('edit', {
            path: 'app.js',
            old_content: 'console.log("hello");',
            new_content: 'console.log("hello"',
          }),
        ],
      },
      { toolCalls: [callTool('bash', { command: 'node app.js' })] },
      {
        toolCalls: [
          callTool('edit', {
            path: 'app.js',
            old_content: 'console.log("hello"',
            new_content: 'console.log("hello world");',
          }),
        ],
      },
      { toolCalls: [callTool('bash', { command: 'node app.js' })] },
      { toolCalls: [], done: true, content: '修复并验证完成' },
    ]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '修复语法错误并验证',
    });

    expect(run.status).toBe('completed');
    expect(run.steps.map((step) => step.stage)).toEqual([
      'understand',
      'modify',
      'verify',
      'modify',
      'verify',
    ]);

    const firstBash = run.steps[2].result as ToolSuccess<{ exit_code: number }>;
    const secondBash = run.steps[4].result as ToolSuccess<{ exit_code: number }>;
    expect(firstBash.data.exit_code).not.toBe(0);
    expect(secondBash.data.exit_code).toBe(0);

    const finalContent = await fs.readFile(path.join(root, 'app.js'), 'utf8');
    expect(finalContent).toContain('console.log("hello world")');
  });
});

describe('Agent 循环 · 步数上限', () => {
  it('超过 maxSteps 时返回 max_steps，不无限循环', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
    ]);

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '只读',
      maxSteps: 2,
    });

    expect(run.status).toBe('max_steps');
    expect(run.steps).toHaveLength(2);
  });
});

describe('Agent 循环 · 阶段名兼容映射（U1 根治）', () => {
  it('survey/locate/understand/modify/verify 五个阶段名都能改道到该阶段默认工具', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('survey', {})] },
      { toolCalls: [callTool('locate', {})] },
      { toolCalls: [callTool('understand', { path: 'app.js' })] },
      {
        toolCalls: [
          callTool('modify', {
            path: 'app.js',
            old_content: 'console.log("hello");',
            new_content: 'console.log("hello world");',
          }),
        ],
      },
      { toolCalls: [callTool('verify', { command: 'node app.js' })] },
      { toolCalls: [], done: true, content: '验证通过' },
    ]);

    const run = await runAgent({ provider, tools: defaultTools, root, task: '阶段名兼容' });

    expect(run.status).toBe('completed');
    expect(run.steps.map((step) => step.tool)).toEqual(['list_dir', 'glob', 'read', 'edit', 'bash']);
    expect(run.steps.map((step) => step.stage)).toEqual([
      'survey',
      'locate',
      'understand',
      'modify',
      'verify',
    ]);
    // 五步都真实执行成功（不是 UNKNOWN_TOOL）
    expect(run.steps.map((step) => step.result.ok)).toEqual([true, true, true, true, true]);
    // 每一步都带一条「阶段名不是工具名」的说明提示
    for (const step of run.steps) {
      expect(step.result.text).toContain('[阶段名兼容]');
      expect(step.result.text).toContain('不是工具名');
    }
    // survey / locate 的参数由合理默认补齐
    expect(run.steps[0].args.path).toBe('.');
    expect(run.steps[1].args.pattern).toBe('**/*');
    // modify 映射成 edit 真的改了盘；verify 映射成 bash 真的跑到了新内容
    const finalContent = await fs.readFile(path.join(root, 'app.js'), 'utf8');
    expect(finalContent).toContain('console.log("hello world")');
    const bashData = (run.steps[4].result as ToolSuccess<{ exit_code: number; stdout: string }>).data;
    expect(bashData.exit_code).toBe(0);
    expect(bashData.stdout).toContain('hello world');
  });

  it('中文阶段标签同样识别，参数别名 file/cmd 会被纠正为 path/command', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('理解', { file: 'a.txt' })] },
      { toolCalls: [callTool('验证', { cmd: 'node -e "process.exit(0)"' })] },
      { toolCalls: [], done: true, content: '完成' },
    ]);

    const run = await runAgent({ provider, tools: defaultTools, root, task: '中文阶段名' });

    expect(run.steps.map((step) => step.tool)).toEqual(['read', 'bash']);
    expect(run.steps[0].args.path).toBe('a.txt');
    expect(run.steps[1].args.command).toBe('node -e "process.exit(0)"');
    expect(run.steps.every((step) => step.result.ok)).toBe(true);
  });

  it('阶段名映射后仍缺必填参数时不臆造取值，返回 STAGE_ALIAS_MISSING_ARGS', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('understand', {})] },
      { toolCalls: [], done: true, content: '结束' },
    ]);

    const run = await runAgent({ provider, tools: defaultTools, root, task: '缺参数' });

    expect(run.steps).toHaveLength(1);
    expect(run.steps[0].tool).toBe('read');
    expect(run.steps[0].stage).toBe('understand');
    const failed = run.steps[0].result;
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('STAGE_ALIAS_MISSING_ARGS');
      expect(failed.text).toContain('path');
      expect(failed.text).toContain('[阶段名兼容]');
    }
  });

  it('非阶段名的未知工具仍按 UNKNOWN_TOOL 处理，不改既有语义', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('delete_file', { path: 'a.txt' })] },
      { toolCalls: [], done: true, content: '结束' },
    ]);

    const run = await runAgent({ provider, tools: defaultTools, root, task: '未知工具' });

    expect(run.steps[0].tool).toBe('delete_file');
    expect(run.steps[0].stage).toBeNull();
    const failed = run.steps[0].result;
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('UNKNOWN_TOOL');
      expect(failed.text).not.toContain('[阶段名兼容]');
    }
  });

  it('已注册工具名一律原样执行，不被阶段映射改写', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [], done: true, content: '结束' },
    ]);

    const run = await runAgent({ provider, tools: defaultTools, root, task: '原样执行' });

    expect(run.steps[0].tool).toBe('read');
    expect(run.steps[0].args).toEqual({ path: 'a.txt' });
    expect(run.steps[0].result.ok).toBe(true);
    expect(run.steps[0].result.text).not.toContain('[阶段名兼容]');
  });
});
