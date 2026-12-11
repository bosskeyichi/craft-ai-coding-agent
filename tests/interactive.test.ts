import { afterEach, describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import type { LLMProvider } from '../backend/src/llm/provider';
import type { CliOptions } from '../backend/src/cli';
import { createProviderFactory, parseCliArgs, readLinesFrom } from '../backend/src/cli';
import {
  EXIT_COMMANDS,
  isExitCommand,
  isIgnorableLine,
  runInteractiveSession,
} from '../backend/src/cli-interactive';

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
 * 跨轮对话历史：交互式会话必须把前面轮次的任务与结论作为 history 注入下一轮，
 * 否则模型无法理解「继续」「刚才那个文件」这类指代（技术方案 §10 曾记为未完成）。
 */
describe('交互式会话 · 跨轮对话历史', () => {
  it('第二轮能拿到第一轮的任务与结论作为 history', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const seen: { history?: { role: string; content: string }[] }[] = [];
    let call = 0;
    const provider = {
      name: 'capture',
      async next(request: { history?: never; messages: { role: string; content: string }[] }) {
        // 内核把 history 拼在 messages 里（history 在前、本轮 task 在后），这里按内容识别。
        seen.push({ history: request.messages.map((m) => ({ role: m.role, content: m.content })) });
        call += 1;
        if (call === 1) {
          return { done: true, content: '第一轮结论：a.txt 里是 hello', toolCalls: [] };
        }
        return { done: true, content: '第二轮结论：知道了', toolCalls: [] };
      },
    } as unknown as LLMProvider;

    const { output } = collector();
    await runInteractiveSession({
      createProvider: () => provider,
      tools: defaultTools,
      root,
      input: linesOf(['第一个任务', '第二个任务', '/exit']),
      output,
    });

    // 第一轮只有本轮任务；第二轮必须带上第一轮的用户任务与助手结论。
    expect(seen).toHaveLength(2);
    const secondRound = seen[1].history ?? [];
    const contents = secondRound.map((m) => m.content);
    expect(contents.some((c) => c.includes('第一个任务'))).toBe(true);
    expect(contents.some((c) => c.includes('第一轮结论'))).toBe(true);
    expect(contents.some((c) => c.includes('第二个任务'))).toBe(true);
  });
});

/** 收集输出的同时转成行数组，便于按行断言。 */
function collector() {
  const lines: string[] = [];
  return { lines, output: { log: (line: string) => lines.push(line) } };
}

/** 从字符串数组构造逐行异步迭代器（模拟 stdin 的一轮轮输入）。 */
async function* linesOf(input: string[]): AsyncGenerator<string> {
  for (const line of input) yield line;
}

/** 记录每轮被创建的 Provider，用于验证「每轮新建」。 */
function trackingFactory(make: () => LLMProvider) {
  const created: LLMProvider[] = [];
  return {
    created,
    createProvider: () => {
      const provider = make();
      created.push(provider);
      return provider;
    },
  };
}

function demoOptions(target = 'app.js', find = 'hello', replace = 'hi'): CliOptions {
  return {
    root: process.cwd(),
    task: '',
    provider: 'demo',
    maxSteps: 20,
    stream: true,
    interactive: true,
    web: false,
    port: 8787,
    approval: false,
    autoRun: false,
    target,
    find,
    replace,
  };
}

describe('交互式会话 · 多轮输入', () => {
  it('每行输入各自驱动一次 runAgent，并逐轮输出轨迹', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    // 每轮由工厂新建 Provider：脚本也按轮次重建，验证互不串味。
    let round = 0;
    const factory = trackingFactory(() => {
      round += 1;
      const label = round === 1 ? '第一轮完成' : '第二轮完成';
      return new ScriptedProvider([
        { toolCalls: [callTool('read', { path: 'a.txt' })] },
        { toolCalls: [], done: true, content: label },
      ]);
    });
    const { lines, output } = collector();

    const result = await runInteractiveSession({
      createProvider: factory.createProvider,
      tools: defaultTools,
      root,
      input: linesOf(['读取 a.txt', '再来一次', '/exit']),
      output,
    });

    expect(result.endedBy).toBe('exit_command');
    expect(result.exitCode).toBe(0);
    expect(result.turns).toHaveLength(2);
    expect(result.turns.map((turn) => turn.task)).toEqual(['读取 a.txt', '再来一次']);
    expect(result.turns[0].status).toBe('completed');
    expect(result.turns[0].message).toBe('第一轮完成');
    expect(result.turns[0].steps).toBe(1);
    expect(result.turns[1].message).toBe('第二轮完成');

    // 每轮都新建 Provider：两次 runAgent 不应共用同一实例。
    expect(factory.created).toHaveLength(2);
    expect(factory.created[0]).not.toBe(factory.created[1]);

    expect(lines[0]).toContain('交互式会话');
    expect(lines).toContain('[轮次 1] 任务：读取 a.txt');
    expect(lines).toContain('[1] read -> ok');
    expect(lines).toContain('完成：第一轮完成');
    expect(lines).toContain('[轮次 2] 任务：再来一次');
    expect(lines).toContain('完成：第二轮完成');
  });

  it('空行与仅空白行被忽略，不调用模型', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const factory = trackingFactory(
      () => new ScriptedProvider([{ toolCalls: [], done: true, content: 'ok' }]),
    );
    const { output } = collector();

    const result = await runInteractiveSession({
      createProvider: factory.createProvider,
      tools: defaultTools,
      root,
      input: linesOf(['', '   ', '\t', '真正任务']),
      output,
    });

    expect(result.endedBy).toBe('eof');
    expect(result.turns).toHaveLength(1);
    expect(factory.created).toHaveLength(1);
    expect(result.turns[0].index).toBe(1);
    expect(result.turns[0].task).toBe('真正任务');
  });

  it('DemoProvider 多轮真实数据流：两轮都完成并写入文件', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const { output } = collector();

    const result = await runInteractiveSession({
      createProvider: () =>
        new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
      tools: defaultTools,
      root,
      input: linesOf(['把 hello 改成 hi', '再确认一次']),
      output,
    });

    expect(result.turns).toHaveLength(2);
    expect(result.turns.every((turn) => turn.status === 'completed')).toBe(true);
    expect(result.turns[0].steps).toBe(4);
  });
});

describe('交互式会话 · 退出命令', () => {
  it('三种退出命令都被识别，且剩余输入不再执行', async () => {
    for (const command of EXIT_COMMANDS) {
      const root = await ws({ 'a.txt': 'x\n' });
      const factory = trackingFactory(
        () => new ScriptedProvider([{ toolCalls: [], done: true, content: 'ok' }]),
      );
      const { output } = collector();

      const result = await runInteractiveSession({
        createProvider: factory.createProvider,
        tools: defaultTools,
        root,
        input: linesOf([command, '这条不应执行']),
        output,
      });

      expect(result.endedBy).toBe('exit_command');
      expect(result.turns).toHaveLength(0);
      expect(factory.created).toHaveLength(0);
    }
  });

  it('退出命令大小写与首尾空白不敏感', async () => {
    expect(isExitCommand('  /EXIT  ')).toBe(true);
    expect(isExitCommand('/Quit')).toBe(true);
    expect(isExitCommand(':Q')).toBe(true);
    expect(isExitCommand('/exit now')).toBe(false);
    expect(isExitCommand('任务 :q')).toBe(false);
  });

  it('输入流结束（EOF）以退出码 0 结束', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const { lines, output } = collector();

    const result = await runInteractiveSession({
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true, content: 'done' }]),
      tools: defaultTools,
      root,
      input: linesOf(['任务一']),
      output,
    });

    expect(result.endedBy).toBe('eof');
    expect(result.exitCode).toBe(0);
    expect(lines[lines.length - 1]).toContain('会话退出');
  });

  it('isIgnorableLine 区分空行与真实任务', () => {
    expect(isIgnorableLine('')).toBe(true);
    expect(isIgnorableLine('   ')).toBe(true);
    expect(isIgnorableLine('/exit')).toBe(false);
  });
});

describe('交互式会话 · 单轮失败不中断', () => {
  it('某轮抛错时记录 error 并继续处理下一行', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    let call = 0;
    const { lines, output } = collector();

    const result = await runInteractiveSession({
      createProvider: () => {
        call += 1;
        const index = call;
        return {
          name: `boom-${index}`,
          async next() {
            if (index === 1) throw new Error('模拟模型故障');
            return { toolCalls: [], done: true, content: '恢复成功' };
          },
        } satisfies LLMProvider;
      },
      tools: defaultTools,
      root,
      input: linesOf(['会失败的一轮', '恢复的一轮']),
      output,
    });

    expect(result.turns).toHaveLength(2);
    expect(result.turns[0].status).toBe('error');
    expect(result.turns[0].message).toContain('模拟模型故障');
    expect(result.turns[1].status).toBe('completed');
    expect(result.turns[1].message).toBe('恢复成功');
    expect(lines.some((line) => line.includes('错误：模拟模型故障'))).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('max_steps 时本轮标记未完成，会话继续且退出码 0', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const factory = trackingFactory(
      () =>
        new ScriptedProvider([
          { toolCalls: [callTool('read', { path: 'a.txt' })] },
          { toolCalls: [callTool('read', { path: 'a.txt' })] },
        ]),
    );
    const { lines, output } = collector();

    const result = await runInteractiveSession({
      createProvider: factory.createProvider,
      tools: defaultTools,
      root,
      maxSteps: 1,
      input: linesOf(['读两次']),
      output,
    });

    expect(result.turns[0].status).toBe('max_steps');
    expect(result.exitCode).toBe(0);
    expect(lines.some((line) => line.includes('达到 maxSteps=1'))).toBe(true);
  });
});

describe('交互式会话 · 与默认一次性模式互不干扰', () => {
  it('--interactive 时 --task 可省略', () => {
    const options = parseCliArgs([
      '--interactive',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(options.interactive).toBe(true);
    expect(options.task).toBe('');
  });

  it('默认模式仍强制 --task，且 interactive 为 false', () => {
    expect(() =>
      parseCliArgs(['--target', 'a.txt', '--find', 'a', '--replace', 'b']),
    ).toThrow(/必须提供 --task/);

    const options = parseCliArgs([
      '--task',
      'x',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(options.interactive).toBe(false);
    expect(options.task).toBe('x');
  });

  it('createProviderFactory 每次调用都返回新实例', () => {
    const factory = createProviderFactory(demoOptions());
    const first = factory();
    const second = factory();
    expect(first).not.toBe(second);
    expect(first.name).toBe('demo');
  });

  it('readLinesFrom 把 stdin 分块解码为整行，兼容 \\r\\n', async () => {
    const stream = Readable.from(['第一行\r\n第二', '行\n第三行']);
    const lines: string[] = [];
    for await (const line of readLinesFrom(stream)) lines.push(line);
    expect(lines).toEqual(['第一行', '第二行', '第三行']);
  });
});
