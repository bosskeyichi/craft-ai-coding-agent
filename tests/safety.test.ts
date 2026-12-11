import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { resolveInside, WorkspacePathError } from '../backend/src/workspace/safe-path';
import { listDirTool } from '../backend/src/tools/list-dir';
import { globTool } from '../backend/src/tools/glob';
import { grepTool } from '../backend/src/tools/grep';
import { readTool } from '../backend/src/tools/read';
import { writeTool } from '../backend/src/tools/write';
import { editTool } from '../backend/src/tools/edit';
import { bashTool } from '../backend/src/tools/bash';

const roots: string[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

async function linkFile(target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link, 'file');
    return true;
  } catch {
    return false;
  }
}

async function linkDir(target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

describe('路径安全', () => {
  it('resolveInside 拒绝 ../ 越界', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    expect(() => resolveInside(root, '..')).toThrow(WorkspacePathError);
    expect(() => resolveInside(root, '../evil.txt')).toThrow(WorkspacePathError);
  });

  it('resolveInside 拒绝绝对路径越界', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const outside = path.join(os.tmpdir(), 'outside.txt');
    expect(() => resolveInside(root, outside)).toThrow(WorkspacePathError);
  });

  it('工具对越界路径返回 PATH_OUTSIDE_WORKSPACE', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const listed = await listDirTool.run({ path: '..' }, { root });
    expect(listed.ok).toBe(false);
    if (listed.ok) throw new Error('unreachable');
    expect(listed.error.code).toBe('PATH_OUTSIDE_WORKSPACE');

    const read = await readTool.run({ path: '../secret.txt' }, { root });
    expect(read.ok).toBe(false);
    if (read.ok) throw new Error('unreachable');
    expect(read.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
  });

  it('bash 的 cwd 不允许越界', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const res = await bashTool.run({ command: 'echo hi', cwd: '..' }, { root });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
  });

  it('read 拒绝符号链接指向工作区外', async () => {
    const root = await ws({});
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      const outside = path.join(outsideDir, 'secret.txt');
      await fs.writeFile(outside, 'secret\n', 'utf8');
      const link = path.join(root, 'link.txt');
      if (!(await linkFile(outside, link))) return;
      const res = await readTool.run({ path: 'link.txt' }, { root });
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('list_dir 拒绝目录联接指向工作区外', async () => {
    const root = await ws({});
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'secret\n', 'utf8');
      const link = path.join(root, 'linkdir');
      if (!(await linkDir(outsideDir, link))) return;
      const res = await listDirTool.run({ path: 'linkdir' }, { root });
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('bash 拒绝 cwd 指向工作区外', async () => {
    const root = await ws({});
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      const link = path.join(root, 'linkdir');
      if (!(await linkDir(outsideDir, link))) return;
      const res = await bashTool.run({ command: 'echo hi', cwd: 'linkdir' }, { root });
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('write 拒绝在越界目录下新建文件', async () => {
    const root = await ws({});
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      const link = path.join(root, 'linkdir');
      if (!(await linkDir(outsideDir, link))) return;
      const res = await writeTool.run({ path: 'linkdir/new.txt', content: 'x\n' }, { root });
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
      await expect(fs.stat(path.join(outsideDir, 'new.txt'))).rejects.toThrow();
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('glob 拒绝 cwd 指向工作区外', async () => {
    const root = await ws({ 'a.ts': 'export {};\n' });
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      const link = path.join(root, 'linkdir');
      if (!(await linkDir(outsideDir, link))) return;
      const res = await globTool.run({ pattern: '*.ts', cwd: 'linkdir' }, { root });
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('grep 拒绝 path 指向工作区外', async () => {
    const root = await ws({ 'a.ts': 'export {};\n' });
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      await fs.writeFile(path.join(outsideDir, 'secret.ts'), 'secret\n', 'utf8');
      const link = path.join(root, 'linkdir');
      if (!(await linkDir(outsideDir, link))) return;
      const res = await grepTool.run({ pattern: 'secret', path: 'linkdir' }, { root });
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('修改纪律的强制边界', () => {
  it('write 修改已有文件必须失败 WRITE_EXISTS', async () => {
    const root = await ws({ 'existing.txt': 'keep\n' });
    const res = await writeTool.run({ path: 'existing.txt', content: 'overwrite\n' }, { root });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('WRITE_EXISTS');
    expect(await fs.readFile(path.join(root, 'existing.txt'), 'utf8')).toBe('keep\n');
  });

  it('edit 未命中必须失败 EDIT_NO_MATCH', async () => {
    const root = await ws({ 'a.txt': 'hello world\n' });
    const res = await editTool.run({ path: 'a.txt', old_content: 'missing', new_content: 'x' }, { root });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('EDIT_NO_MATCH');
  });

  it('edit 多处命中必须失败 EDIT_AMBIGUOUS', async () => {
    const root = await ws({ 'a.txt': 'dup\ndup\n' });
    const res = await editTool.run({ path: 'a.txt', old_content: 'dup', new_content: 'x' }, { root });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('EDIT_AMBIGUOUS');
  });

  it('write/edit 使用原子替换且不残留临时文件', async () => {
    const root = await ws({ 'a.txt': 'old\n' });
    const written = await writeTool.run({ path: 'new.txt', content: 'new\n' }, { root });
    expect(written.ok).toBe(true);
    const edited = await editTool.run(
      { path: 'a.txt', old_content: 'old', new_content: 'changed' },
      { root },
    );
    expect(edited.ok).toBe(true);
    const files = (await fs.readdir(root)).sort();
    expect(files).toEqual(['a.txt', 'new.txt']);
  });

  it('原子写入拒绝符号链接指向工作区外', async () => {
    const root = await ws({});
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      const outside = path.join(outsideDir, 'secret.txt');
      await fs.writeFile(outside, 'outside\n', 'utf8');
      const link = path.join(root, 'link.txt');
      try {
        await fs.symlink(outside, link, 'file');
      } catch {
        return; // 当前环境不支持符号链接，跳过
      }

      const res = await editTool.run(
        { path: 'link.txt', old_content: 'outside', new_content: 'changed' },
        { root },
      );
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error('unreachable');
      expect(res.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(await fs.readFile(outside, 'utf8')).toBe('outside\n');
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});
