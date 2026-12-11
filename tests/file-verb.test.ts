import { describe, expect, it } from 'vitest';
import { fileVerbTargets, translateFileVerb } from '../backend/src/tools/registry';
import { makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';

describe('文件动词翻译成 bash', () => {
  it('rename 用 path+new_name 翻译成 mv（双引号，Windows 也成立）', () => {
    const r = translateFileVerb('rename', { path: 'a.json', new_name: 'b.json' });
    expect(r?.command).toBe('mv "a.json" "b.json"');
  });

  it('rename 用 from/to 也认', () => {
    expect(translateFileVerb('rename', { from: 'a.txt', to: 'b.txt' })?.command).toBe('mv "a.txt" "b.txt"');
  });

  it('只改大小写时用两步 mv，绕开 Windows 同一文件判定', () => {
    const r = translateFileVerb('rename', { path: 'index.json', new_name: 'INDEX.json' });
    expect(r?.command).toBe('mv "index.json" "index.json.rename-tmp" && mv "index.json.rename-tmp" "INDEX.json"');
  });

  it('copy / delete / mkdir 各自映射', () => {
    expect(translateFileVerb('copy', { from: 'a.txt', to: 'b.txt' })?.command).toBe('cp "a.txt" "b.txt"');
    expect(translateFileVerb('delete', { path: 'a.txt' })?.command).toBe('rm -rf "a.txt"');
    expect(translateFileVerb('mkdir', { path: 'newdir' })?.command).toBe('mkdir -p "newdir"');
  });

  it('不是文件动词、或参数不足时不翻译', () => {
    expect(translateFileVerb('read', { path: 'a.txt' })).toBeNull();
    expect(translateFileVerb('rename', {})).toBeNull();
  });

  it('路径含双引号时正确转义', () => {
    const r = translateFileVerb('rename', { from: 'it"s.txt', to: 'ok.txt' });
    expect(r?.command).toContain('it\\"s.txt');
  });
});

describe('文件动词执行的独立核验', () => {
  it('从翻译出的命令里取出应存在与应消失的路径', () => {
    const t = translateFileVerb('rename', { from: 'a.txt', to: 'b.txt' })!;
    expect(fileVerbTargets(t)).toEqual({ expectPath: 'b.txt', gonePath: 'a.txt' });
  });

  it('mkdir 只核验目标存在', () => {
    const t = translateFileVerb('mkdir', { path: 'newdir' })!;
    expect(fileVerbTargets(t)).toEqual({ expectPath: 'newdir', gonePath: null });
  });

  it('rm 只核验目标消失', () => {
    const t = translateFileVerb('delete', { path: 'a.txt' })!;
    expect(fileVerbTargets(t)).toEqual({ expectPath: '', gonePath: 'a.txt' });
  });
});

describe('模型调 rename 时真实执行而不是 UNKNOWN_TOOL', () => {
  it('index.json 被改名成 INDEX.json，磁盘真的变了', async () => {
    const root = await makeWorkspace({ 'index.json': '{"a":1}\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: 'c1', name: 'rename', arguments: { path: 'index.json', new_name: 'INDEX.json' } }] },
      { toolCalls: [], done: true, content: '已改名' },
    ]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '把 index.json 重命名为 INDEX.json', maxSteps: 6 });
    expect(run.status).toBe('completed');
    const fs = await import('node:fs');
    // Windows 文件系统大小写不敏感：existsSync('index.json') 在 INDEX.json 存在时也为 true，
    // 因此必须用 readdir 精确比较文件名，才能证明「改名」而不是「同名」。
    const names = fs.readdirSync(root);
    expect(names).toContain('INDEX.json');
    expect(names).not.toContain('index.json');
    expect(run.steps[0].result.ok).toBe(true);
  });
});
