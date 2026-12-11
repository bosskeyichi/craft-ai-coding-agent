import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import type { LLMProvider } from '../backend/src/llm/provider';
import { runInteractiveSession } from '../backend/src/cli-interactive';
import { parseCliArgs } from '../backend/src/cli';
import {
  SESSION_VERSION,
  appendTurn,
  createSession,
  makeTurnRecord,
  parseSession,
  readSessionFile,
  serializeSession,
  summarizeSession,
  writeSessionFile,
} from '../backend/src/session-store';
import type { SessionRecord } from '../backend/src/session-store';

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

function collector() {
  const lines: string[] = [];
  return { lines, output: { log: (line: string) => lines.push(line) } };
}

async function* linesOf(input: string[]): AsyncGenerator<string> {
  for (const line of input) yield line;
}

/** 每轮一个只读一步就收工的假 Provider，保证轮次结果可预测。 */
function oneStepFactory(): () => LLMProvider {
  return () =>
    new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [], done: true, content: '完成' },
    ]);
}

const FIXED = '2026-11-28T00:00:00.000Z';

describe('会话标题 · 重命名必须能跨重启保留', () => {
  it('title 可写入并读回；旧文件没有该字段时保持 undefined', () => {
    /*
     * 真实缺陷：title 只存在内存里，用户重命名后重启应用就变回 host-session-N。
     * 它是可选字段，所以不升版本号——升版本会让旧文件被判成不兼容。
     */
    const withTitle = parseSession(
      serializeSession({
        version: SESSION_VERSION,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        turns: [],
        title: '写论文',
      }),
    );
    expect(withTitle.title).toBe('写论文');

    const withoutTitle = parseSession(
      serializeSession({
        version: SESSION_VERSION,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        turns: [],
      }),
    );
    expect(withoutTitle.title).toBeUndefined();
  });
});

describe('会话持久化 · 文件结构', () => {
  it('createSession 生成 version/createdAt/updatedAt/turns 四个字段', () => {
    const record = createSession(FIXED);
    expect(record).toEqual({
      version: SESSION_VERSION,
      createdAt: FIXED,
      updatedAt: FIXED,
      turns: [],
    });
    // v2 起每轮额外保存对话原文（用于跨进程恢复多轮上下文）。
  expect(SESSION_VERSION).toBe(2);
  });

  it('appendTurn 追加一轮并刷新 updatedAt，不修改入参', () => {
    const base = createSession(FIXED);
    const turn = makeTurnRecord(1, '改 a.txt', 'completed', 2, '完成', '2026-11-28T01:00:00.000Z');
    const next = appendTurn(base, turn, '2026-11-28T02:00:00.000Z');

    expect(next.turns).toEqual([turn]);
    expect(next.updatedAt).toBe('2026-11-28T02:00:00.000Z');
    expect(next.createdAt).toBe(FIXED);
    // 原记录未被改动（纯函数）。
    expect(base.turns).toHaveLength(0);
    expect(base.updatedAt).toBe(FIXED);
  });

  it('轮次记录字段恰好是 task/status/steps/message/index/finishedAt', () => {
    const turn = makeTurnRecord(3, '任务', 'max_steps', 5, '', FIXED);
    expect(Object.keys(turn).sort()).toEqual(
      ['finishedAt', 'index', 'message', 'status', 'steps', 'task'].sort(),
    );
    expect(turn).toEqual({
      index: 3,
      task: '任务',
      status: 'max_steps',
      steps: 5,
      message: '',
      finishedAt: FIXED,
    });
  });

  it('serializeSession 是 2 空格缩进 JSON，parseSession 读回深度相等', () => {
    const record = appendTurn(
      createSession(FIXED),
      makeTurnRecord(1, '任务', 'completed', 4, '完成', FIXED),
      FIXED,
    );
    const text = serializeSession(record);
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toContain('\n  "version": ' + SESSION_VERSION);
    expect(parseSession(text)).toEqual(record);
  });

  it('写入文件后 readSessionFile 可读回；自动创建父目录', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const target = path.join(root, 'nested', 'deep', 'session.json');
    const record = appendTurn(createSession(FIXED), makeTurnRecord(1, 't', 'completed', 1, 'ok', FIXED), FIXED);

    const written = await writeSessionFile(target, record);
    expect(written).toBe(target);
    const back = await readSessionFile(target);
    expect(back).toEqual(record);

    // 不存在的文件返回 null（调用方按新会话处理），不抛错。
    await expect(readSessionFile(path.join(root, 'nope.json'))).resolves.toBeNull();
  });
});

describe('会话持久化 · 读回校验', () => {
  it('非法 JSON / 非对象 / 版本不符 / turns 形状不符都报清晰错误', () => {
    expect(() => parseSession('{ 不是 json')).toThrow(/不是合法 JSON/);
    expect(() => parseSession('null')).toThrow(/不是对象/);
    expect(() => parseSession(JSON.stringify({ ...createSession(FIXED), version: 9 }))).toThrow(
      /version 不受支持：9/,
    );
    expect(() => parseSession(JSON.stringify({ ...createSession(FIXED), turns: 'x' }))).toThrow(
      /turns 必须是数组/,
    );
    expect(() => parseSession(JSON.stringify({ ...createSession(FIXED), createdAt: 1 }))).toThrow(
      /createdAt 必须是字符串/,
    );
  });

  it('单轮字段类型不对时指出具体轮次与字段', () => {
    const bad = (patch: Record<string, unknown>) =>
      JSON.stringify({
        ...createSession(FIXED),
        turns: [{ ...makeTurnRecord(1, 't', 'completed', 1, 'ok', FIXED), ...patch }],
      });

    expect(() => parseSession(bad({ index: 0 }))).toThrow(/第 1 轮 index 必须是正整数/);
    expect(() => parseSession(bad({ task: 1 }))).toThrow(/第 1 轮 task 必须是字符串/);
    expect(() => parseSession(bad({ status: 'weird' }))).toThrow(/第 1 轮 status 不合法：weird/);
    expect(() => parseSession(bad({ steps: -1 }))).toThrow(/第 1 轮 steps 必须是非负整数/);
    expect(() => parseSession(bad({ message: null }))).toThrow(/第 1 轮 message 必须是字符串/);
    expect(() => parseSession(bad({ finishedAt: 0 }))).toThrow(/第 1 轮 finishedAt 必须是字符串/);
    expect(() =>
      parseSession(JSON.stringify({ ...createSession(FIXED), turns: [null] })),
    ).toThrow(/第 1 轮不是对象/);
  });

  it('summarizeSession 只打印最近若干轮并给出总轮数', () => {
    let record = createSession(FIXED);
    for (let i = 1; i <= 8; i += 1) {
      record = appendTurn(record, makeTurnRecord(i, `任务${i}`, 'completed', i, 'ok', FIXED), FIXED);
    }
    const lines = summarizeSession(record, 3);
    expect(lines[0]).toContain('共 8 轮');
    expect(lines[1]).toContain('仅显示最近 3 轮');
    expect(lines).toHaveLength(2 + 3);
    expect(lines[2]).toContain('#6');
    expect(lines[4]).toContain('#8');
  });

  it('会话文件不含 messages 全量、不含密钥字段', () => {
    const record = appendTurn(
      createSession(FIXED),
      makeTurnRecord(1, '把 hello 改成 hi', 'completed', 4, '验证通过', FIXED),
      FIXED,
    );
    const text = serializeSession(record);
    // 只允许这些键：会话不落 messages、role、tool_call_id、apiKey 等。
    for (const forbidden of ['"messages"', '"role"', '"tool_call_id"', 'OPENAI_API_KEY', '"apiKey"', '"result"', '"stdout"']) {
      expect(text).not.toContain(forbidden);
    }
    expect(text).toContain('"task": "把 hello 改成 hi"');
  });
});

describe('会话持久化 · 与交互式会话联动', () => {
  it('--session 每轮落盘，轮次编号从 1 递增', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const sessionPath = path.join(root, 'session.json');
    const { lines, output } = collector();

    const result = await runInteractiveSession({
      createProvider: oneStepFactory(),
      tools: defaultTools,
      root,
      input: linesOf(['第一件事', '第二件事']),
      output,
      sessionPath,
    });

    expect(result.exitCode).toBe(0);
    expect(result.turns.map((turn) => turn.index)).toEqual([1, 2]);

    const saved = await readSessionFile(sessionPath);
    expect(saved).not.toBeNull();
    expect(saved!.turns.map((turn) => turn.index)).toEqual([1, 2]);
    expect(saved!.turns.map((turn) => turn.task)).toEqual(['第一件事', '第二件事']);
    expect(saved!.turns.every((turn) => turn.status === 'completed')).toBe(true);
    expect(saved!.turns.every((turn) => turn.steps === 1)).toBe(true);
    expect(saved!.turns[0].finishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(lines.some((line) => line.includes('[轮次 1]'))).toBe(true);
  });

  it('--resume 先打印历史摘要，再继续新输入并续写同一文件', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const sessionPath = path.join(root, 'session.json');
    const history: SessionRecord = appendTurn(
      createSession(FIXED),
      makeTurnRecord(1, '历史任务', 'completed', 3, '历史完成', FIXED),
      FIXED,
    );
    await writeSessionFile(sessionPath, history);

    const { lines, output } = collector();
    const result = await runInteractiveSession({
      createProvider: oneStepFactory(),
      tools: defaultTools,
      root,
      input: linesOf(['新任务']),
      output,
      resume: { path: sessionPath },
    });

    expect(result.exitCode).toBe(0);
    // 恢复时打印摘要，并说明已恢复多少轮。
    expect(lines.some((line) => line.includes('历史会话：共 1 轮'))).toBe(true);
    expect(lines.some((line) => line.includes('已恢复 1 轮历史'))).toBe(true);
    // 新轮次编号接着历史递增。
    expect(result.turns[0].index).toBe(2);
    expect(lines.some((line) => line.includes('[轮次 2]'))).toBe(true);

    const saved = await readSessionFile(sessionPath);
    expect(saved!.turns.map((turn) => turn.index)).toEqual([1, 2]);
    expect(saved!.turns[1].task).toBe('新任务');
    expect(saved!.createdAt).toBe(FIXED);
  });

  it('--resume 指向不存在的文件时按新会话继续，并提示未找到', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const missing = path.join(root, 'missing.json');
    const { lines, output } = collector();

    const result = await runInteractiveSession({
      createProvider: oneStepFactory(),
      tools: defaultTools,
      root,
      input: linesOf(['首个任务']),
      output,
      resume: { path: missing },
    });

    expect(lines.some((line) => line.includes('未找到历史会话'))).toBe(true);
    expect(result.turns[0].index).toBe(1);
    // 后续轮次仍会创建文件。
    const saved = await readSessionFile(missing);
    expect(saved!.turns).toHaveLength(1);
  });

  it('不传 --session/--resume 时行为完全不变且不产生文件', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const { lines, output } = collector();
    const before = await fs.readdir(root);

    const result = await runInteractiveSession({
      createProvider: oneStepFactory(),
      tools: defaultTools,
      root,
      input: linesOf(['任务']),
      output,
    });

    expect(result.turns.map((turn) => turn.index)).toEqual([1]);
    expect(result.exitCode).toBe(0);
    const after = await fs.readdir(root);
    // 除脚本自身读写外，会话层没有新增任何文件。
    expect(after.sort()).toEqual(before.sort());
    expect(lines.some((line) => line.includes('历史会话'))).toBe(false);
  });

  it('失败轮次（error）同样落盘且 status 为 error', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const sessionPath = path.join(root, 'session.json');
    const { output } = collector();

    await runInteractiveSession({
      createProvider: () => ({
        name: 'boom',
        async next() {
          throw new Error('模拟模型故障');
        },
      }),
      tools: defaultTools,
      root,
      input: linesOf(['会失败']),
      output,
      sessionPath,
    });

    const saved = await readSessionFile(sessionPath);
    expect(saved!.turns[0].status).toBe('error');
    expect(saved!.turns[0].message).toContain('模拟模型故障');
    expect(saved!.turns[0].steps).toBe(0);
  });
});

describe('会话持久化 · CLI 参数', () => {
  it('--session 与 --resume 都能解析，且默认不设置', () => {
    const base = ['--interactive', '--target', 'a.txt', '--find', 'a', '--replace', 'b'];
    const plain = parseCliArgs(base);
    expect(plain.sessionPath).toBeUndefined();
    expect(plain.resumePath).toBeUndefined();

    const withSession = parseCliArgs([...base, '--session', 's.json']);
    expect(withSession.sessionPath).toBe('s.json');

    const withResume = parseCliArgs([...base, '--resume', 'r.json']);
    expect(withResume.resumePath).toBe('r.json');

    const both = parseCliArgs([...base, '--session', 's.json', '--resume', 'r.json']);
    expect(both.sessionPath).toBe('s.json');
    expect(both.resumePath).toBe('r.json');
  });

  it('缺少参数值时报错', () => {
    const base = ['--interactive', '--target', 'a.txt', '--find', 'a', '--replace', 'b'];
    expect(() => parseCliArgs([...base, '--session'])).toThrow(/--session 缺少值/);
    expect(() => parseCliArgs([...base, '--resume'])).toThrow(/--resume 缺少值/);
  });
});
