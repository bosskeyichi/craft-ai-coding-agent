import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { batchEdit, batchEditToolResult, type BatchEditOp } from '../backend/src/workspace/batch-edit';
import { editTool } from '../backend/src/tools/edit';
import { writeTool } from '../backend/src/tools/write';
import { fail } from '../backend/src/tools/types';

const roots: string[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

/** 读磁盘真实内容，断言「事务到底有没有动盘」。 */
async function read(root: string, rel: string): Promise<string> {
  return fs.readFile(path.join(root, rel), 'utf8');
}

async function exists(root: string, rel: string): Promise<boolean> {
  return fs.stat(path.join(root, rel)).then(() => true, () => false);
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

describe('batchEdit 成功路径', () => {
  it('多文件 write + edit 一次性提交，applied 按首次出现顺序去重', async () => {
    const root = await ws({
      'a.ts': 'const a = 1;\nconst b = 2;\n',
      'b.ts': 'export const b = 2;\n',
    });
    const edits: BatchEditOp[] = [
      { kind: 'edit', path: 'a.ts', old_content: 'const a = 1;', new_content: 'const a = 10;' },
      { kind: 'write', path: 'c.ts', content: 'export const c = 3;\n' },
      { kind: 'edit', path: 'b.ts', old_content: 'export const b = 2;', new_content: 'export const b = 20;' },
      { kind: 'edit', path: 'a.ts', old_content: 'const b = 2;', new_content: 'const b = 200;' },
    ];

    const result = await batchEdit(root, edits);

    expect(result.ok).toBe(true);
    expect(result.phase).toBe('done');
    expect(result.applied).toEqual(['a.ts', 'c.ts', 'b.ts']);
    expect(result.rolledBack).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(await read(root, 'a.ts')).toBe('const a = 10;\nconst b = 200;\n');
    expect(await read(root, 'b.ts')).toBe('export const b = 20;\n');
    expect(await read(root, 'c.ts')).toBe('export const c = 3;\n');
    expect(result.text).toContain('事务提交');
  });

  it('同一文件先 write 再 edit：precheck 用投影内容判定，最终内容正确', async () => {
    const root = await ws({});
    const result = await batchEdit(root, [
      { kind: 'write', path: 'nested/new.ts', content: 'export const n = 1;\n' },
      { kind: 'edit', path: 'nested/new.ts', old_content: 'n = 1', new_content: 'n = 2' },
    ]);

    expect(result.ok).toBe(true);
    expect(result.applied).toEqual(['nested/new.ts']);
    expect(await read(root, 'nested/new.ts')).toBe('export const n = 2;\n');
  });

  it('replace_all 语义与 edit 工具一致', async () => {
    const root = await ws({ 'dup.ts': 'x\nx\nx\n' });
    const result = await batchEdit(root, [
      { kind: 'edit', path: 'dup.ts', old_content: 'x', new_content: 'y' },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('EDIT_AMBIGUOUS');
    expect(await read(root, 'dup.ts')).toBe('x\nx\nx\n');

    const replaced = await batchEdit(root, [
      { kind: 'edit', path: 'dup.ts', old_content: 'x', new_content: 'y', replace_all: true },
    ]);
    expect(replaced.ok).toBe(true);
    expect(await read(root, 'dup.ts')).toBe('y\ny\ny\n');
  });

  it('CRLF 文件按 edit 工具的 EOL 对齐规则命中', async () => {
    const root = await ws({ 'crlf.ts': 'const a = 1;\r\nconst b = 2;\r\n' });
    const result = await batchEdit(root, [
      { kind: 'edit', path: 'crlf.ts', old_content: 'const a = 1;\nconst b = 2;', new_content: 'const a = 1;\nconst b = 3;' },
    ]);

    expect(result.ok).toBe(true);
    expect(await read(root, 'crlf.ts')).toBe('const a = 1;\r\nconst b = 3;\r\n');
  });

  it('空操作数组是空事务，不报错也不动盘', async () => {
    const root = await ws({ 'a.ts': 'a\n' });
    const result = await batchEdit(root, []);
    expect(result.ok).toBe(true);
    expect(result.applied).toEqual([]);
    expect(await read(root, 'a.ts')).toBe('a\n');
  });
});

describe('batchEdit precheck：任一条不成立则磁盘零改动', () => {
  it('原文未命中 → EDIT_NO_MATCH，前面合法的改动也不落盘', async () => {
    const root = await ws({ 'a.ts': 'alpha\n', 'b.ts': 'beta\n' });
    const result = await batchEdit(root, [
      { kind: 'edit', path: 'a.ts', old_content: 'alpha', new_content: 'ALPHA' },
      { kind: 'edit', path: 'b.ts', old_content: '不存在的原文', new_content: 'X' },
    ]);

    expect(result.ok).toBe(false);
    expect(result.phase).toBe('precheck');
    expect(result.error?.code).toBe('EDIT_NO_MATCH');
    expect(result.error?.index).toBe(1);
    expect(result.error?.path).toBe('b.ts');
    expect(result.applied).toEqual([]);
    expect(result.rolledBack).toEqual([]);
    expect(await read(root, 'a.ts')).toBe('alpha\n');
    expect(await read(root, 'b.ts')).toBe('beta\n');
  });

  it('越界路径 → PATH_OUTSIDE_WORKSPACE（400 风格），磁盘零改动', async () => {
    const root = await ws({ 'a.ts': 'alpha\n' });
    for (const bad of ['../evil.ts', '../../evil.ts']) {
      const result = await batchEdit(root, [
        { kind: 'edit', path: 'a.ts', old_content: 'alpha', new_content: 'ALPHA' },
        { kind: 'write', path: bad, content: 'x\n' },
      ]);
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(result.error?.index).toBe(1);
      expect(result.applied).toEqual([]);
      expect(await read(root, 'a.ts')).toBe('alpha\n');
    }
  });

  it('绝对路径越界 → PATH_OUTSIDE_WORKSPACE', async () => {
    const root = await ws({ 'a.ts': 'alpha\n' });
    const outside = path.join(root, '..', 'outside-batch-edit.txt');
    const result = await batchEdit(root, [{ kind: 'write', path: outside, content: 'x\n' }]);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(await exists(root, 'a.ts')).toBe(true);
  });

  it('write 命中已存在文件 → WRITE_EXISTS', async () => {
    const root = await ws({ 'a.ts': 'alpha\n' });
    const result = await batchEdit(root, [{ kind: 'write', path: 'a.ts', content: '覆盖\n' }]);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('WRITE_EXISTS');
    expect(result.error?.hint).toContain('edit');
    expect(await read(root, 'a.ts')).toBe('alpha\n');
  });

  it('edit 指向不存在文件 → NOT_FOUND', async () => {
    const root = await ws({ 'a.ts': 'alpha\n' });
    const result = await batchEdit(root, [
      { kind: 'edit', path: 'missing.ts', old_content: 'x', new_content: 'y' },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('NOT_FOUND');
  });

  it('edit 指向目录 → IS_DIRECTORY', async () => {
    const root = await ws({ 'dir/keep.txt': 'k\n' });
    const result = await batchEdit(root, [
      { kind: 'edit', path: 'dir', old_content: 'k', new_content: 'y' },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('IS_DIRECTORY');
  });

  it('参数非法：old_content 为空、新旧相同、kind 未知、path 缺失', async () => {
    const root = await ws({ 'a.ts': 'alpha\n' });
    const cases: Array<{ op: BatchEditOp; code: string }> = [
      { op: { kind: 'edit', path: 'a.ts', old_content: '', new_content: 'x' }, code: 'INVALID_ARGS' },
      { op: { kind: 'edit', path: 'a.ts', old_content: 'alpha', new_content: 'alpha' }, code: 'INVALID_ARGS' },
      { op: { kind: 'move', path: 'a.ts' } as unknown as BatchEditOp, code: 'INVALID_ARGS' },
      { op: { kind: 'write', path: '', content: 'x' } as unknown as BatchEditOp, code: 'INVALID_ARGS' },
    ];
    for (const { op, code } of cases) {
      const result = await batchEdit(root, [op]);
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe(code);
    }
    expect(await read(root, 'a.ts')).toBe('alpha\n');
  });

  it('批次内先 write 再对同一路径 write → WRITE_EXISTS（投影判定）', async () => {
    const root = await ws({});
    const result = await batchEdit(root, [
      { kind: 'write', path: 'a.ts', content: 'first\n' },
      { kind: 'write', path: 'a.ts', content: 'second\n' },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('WRITE_EXISTS');
    expect(result.error?.index).toBe(1);
    expect(await exists(root, 'a.ts')).toBe(false);
  });
});

describe('batchEdit 执行期失败 → 逆序回滚', () => {
  it('第 3 条 edit 执行期失败，已改动的 2 个文件按逆序写回原文', async () => {
    const root = await ws({ 'a.ts': 'A1\n', 'b.ts': 'B1\n', 'c.ts': 'C1\n' });
    const edits: BatchEditOp[] = [
      { kind: 'edit', path: 'a.ts', old_content: 'A1', new_content: 'A2' },
      { kind: 'edit', path: 'b.ts', old_content: 'B1', new_content: 'B2' },
      { kind: 'edit', path: 'c.ts', old_content: 'C1', new_content: 'C2' },
    ];
    // 预检全绿，但执行到 c.ts 时工具层报错（模拟磁盘被外部改动等执行期故障）。
    const result = await batchEdit(root, edits, {
      toolset: {
        write: (args, ctx) => writeTool.run(args, ctx),
        edit: async (args, ctx) => {
          if (args.path === 'c.ts') {
            return fail('modify', 'edit', { code: 'EDIT_RACE', message: '文件在执行期间被外部修改' });
          }
          return editTool.run(args, ctx);
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.phase).toBe('rollback');
    expect(result.error?.code).toBe('EDIT_RACE');
    expect(result.error?.index).toBe(2);
    expect(result.error?.path).toBe('c.ts');
    expect(result.applied).toEqual([]);
    expect(result.rolledBack).toEqual(['b.ts', 'a.ts']);
    expect(await read(root, 'a.ts')).toBe('A1\n');
    expect(await read(root, 'b.ts')).toBe('B1\n');
    expect(await read(root, 'c.ts')).toBe('C1\n');
    expect(result.text).toContain('已按逆序回滚');
  });

  it('回滚时删除本批次新建的文件，原有文件写回原文', async () => {
    const root = await ws({ 'keep.ts': 'K\n' });
    const edits: BatchEditOp[] = [
      { kind: 'write', path: 'created.ts', content: 'new\n' },
      { kind: 'edit', path: 'keep.ts', old_content: 'K', new_content: 'K2' },
      { kind: 'edit', path: 'keep.ts', old_content: 'K2', new_content: 'K3' },
    ];
    const result = await batchEdit(root, edits, {
      toolset: {
        write: (args, ctx) => writeTool.run(args, ctx),
        edit: async (args, ctx) => {
          if (args.new_content === 'K3') {
            return fail('modify', 'edit', { code: 'EDIT_IO_ERROR', message: '写入失败' });
          }
          return editTool.run(args, ctx);
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.rolledBack).toEqual(['keep.ts', 'created.ts']);
    expect(await exists(root, 'created.ts')).toBe(false);
    expect(await read(root, 'keep.ts')).toBe('K\n');
  });

  it('第一条就失败时没有可回滚的文件', async () => {
    const root = await ws({ 'a.ts': 'A\n' });
    const result = await batchEdit(
      root,
      [{ kind: 'edit', path: 'a.ts', old_content: 'A', new_content: 'B' }],
      {
        toolset: {
          write: (args, ctx) => writeTool.run(args, ctx),
          edit: async () => fail('modify', 'edit', { code: 'EDIT_IO_ERROR', message: '写入失败' }),
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(result.rolledBack).toEqual([]);
    expect(result.text).toContain('磁盘未发生改动');
    expect(await read(root, 'a.ts')).toBe('A\n');
  });
});

describe('batchEditToolResult', () => {
  it('成功转成 modify 阶段的成功结果，带 phase/applied', async () => {
    const root = await ws({ 'a.ts': 'A\n' });
    const result = await batchEdit(root, [
      { kind: 'edit', path: 'a.ts', old_content: 'A', new_content: 'B' },
    ]);
    const tool = batchEditToolResult(result);
    expect(tool.ok).toBe(true);
    expect(tool.stage).toBe('modify');
    if (!tool.ok) throw new Error('unreachable');
    expect(tool.data).toEqual({ phase: 'done', applied: ['a.ts'], rolledBack: [] });
    expect(tool.text).toContain('事务提交');
  });

  it('失败保留错误码，可沿用现有「失败码 → HTTP 状态」映射', async () => {
    const root = await ws({ 'a.ts': 'A\n' });
    const result = await batchEdit(root, [
      { kind: 'write', path: '../out.ts', content: 'x' },
    ]);
    const tool = batchEditToolResult(result);
    expect(tool.ok).toBe(false);
    if (tool.ok) throw new Error('unreachable');
    expect(tool.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(tool.text).toContain('PATH_OUTSIDE_WORKSPACE');
  });

  it('执行期失败的原始 hint 原样保留在错误提示里', async () => {
    const root = await ws({ 'a.ts': 'A\n' });
    const result = await batchEdit(
      root,
      [
        { kind: 'edit', path: 'a.ts', old_content: 'A', new_content: 'B' },
        { kind: 'edit', path: 'a.ts', old_content: 'B', new_content: 'C' },
      ],
      {
        toolset: {
          write: (args, ctx) => writeTool.run(args, ctx),
          edit: async (args, ctx) => {
            if (args.new_content === 'C') {
              return fail('modify', 'edit', { code: 'EDIT_IO_ERROR', message: '写入失败', hint: '重试' });
            }
            return editTool.run(args, ctx);
          },
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(result.error?.hint).toContain('重试');
  });
});
