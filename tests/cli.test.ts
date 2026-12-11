import { describe, expect, it } from 'vitest';
import { main, parseCliArgs } from '../backend/src/cli';
import { cleanup, makeWorkspace } from './helpers';

describe('CLI', () => {
  it('解析 openai 参数', () => {
    const options = parseCliArgs([
      '--root',
      '.',
      '--task',
      'fix',
      '--provider',
      'openai',
      '--max-steps',
      '5',
    ]);
    expect(options.provider).toBe('openai');
    expect(options.maxSteps).toBe(5);
    expect(options.task).toBe('fix');
  });

  it('demo 必须提供 target/find/replace', () => {
    expect(() => parseCliArgs(['--task', 'x'])).toThrow();
    const options = parseCliArgs([
      '--task',
      'x',
      '--target',
      'a.txt',
      '--find',
      'old',
      '--replace',
      'new',
    ]);
    expect(options.target).toBe('a.txt');
  });

  it('拒绝未知参数', () => {
    expect(() => parseCliArgs(['--task', 'x', '--nope'])).toThrow(/未知参数/);
  });

  it('--routines 解析为工作区相对配置文件路径，缺省不启用', () => {
    expect(parseCliArgs(['--task', 'x', '--target', 'a', '--find', 'a', '--replace', 'b']).routinesPath).toBeUndefined();
    const options = parseCliArgs([
      '--web',
      '--routines',
      '.routines.json',
      '--target',
      'a',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(options.routinesPath).toBe('.routines.json');
    expect(() => parseCliArgs(['--web', '--routines'])).toThrow(/--routines 缺少值/);
  });

  it('demo provider 端到端返回 0', async () => {
    const root = await makeWorkspace({ 'hello.js': 'console.log("hello");\n' });
    try {
      const code = await main([
        '--root',
        root,
        '--task',
        '把 hello 改成 hi',
        '--target',
        'hello.js',
        '--find',
        'hello',
        '--replace',
        'hi',
      ]);
      expect(code).toBe(0);
    } finally {
      await cleanup(root);
    }
  });
});
