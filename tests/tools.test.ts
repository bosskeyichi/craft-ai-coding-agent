import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import type { ToolResult, ToolSuccess } from '../backend/src/tools/types';
import { listDirTool } from '../backend/src/tools/list-dir';
import { readTool } from '../backend/src/tools/read';
import { globTool } from '../backend/src/tools/glob';
import { grepTool } from '../backend/src/tools/grep';
import { writeTool } from '../backend/src/tools/write';
import { editTool } from '../backend/src/tools/edit';
import { bashTool } from '../backend/src/tools/bash';

const roots: string[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

function ok<T>(res: ToolResult<T>): ToolSuccess<T> {
  if (!res.ok) {
    throw new Error(`期望成功，实际失败 ${res.error.code}: ${res.error.message}`);
  }
  return res;
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

describe('list_dir · 浏览阶段', () => {
  it('输出区分 file / dir，并给出计数', async () => {
    const root = await ws({
      'package.json': '{}',
      'README.md': '# hi\n',
      'src/a.ts': 'export const a = 1;\n',
    });
    const res = ok(await listDirTool.run({ path: '.' }, { root }));
    const data = res.data as {
      entries: { path: string; type: 'file' | 'dir' }[];
      files: number;
      dirs: number;
    };

    expect(data.files).toBe(2);
    expect(data.dirs).toBe(1);
    expect(data.entries).toContainEqual({ path: 'src', name: 'src', type: 'dir' });
    expect(data.entries.some((e) => e.path === 'package.json' && e.type === 'file')).toBe(true);
    expect(res.text).toContain('dir   src/');
    expect(res.text).toContain('file  package.json');
  });

  it('支持 depth 递归与 all 展示被跳过目录', async () => {
    const root = await ws({
      'README.md': '# hi\n',
      'src/a.ts': 'export {};\n',
      'node_modules/x.js': 'module.exports = 1;\n',
    });

    const shallow = ok(await listDirTool.run({ path: '.' }, { root }));
    const shallowData = shallow.data as { entries: { path: string }[]; skipped: number };
    expect(shallowData.entries.some((e) => e.path === 'src')).toBe(true);
    expect(shallowData.entries.some((e) => e.path === 'src/a.ts')).toBe(false);
    expect(shallowData.entries.some((e) => e.path === 'node_modules')).toBe(false);
    expect(shallowData.skipped).toBe(1);

    const deep = ok(await listDirTool.run({ path: '.', depth: 2 }, { root }));
    expect((deep.data as { entries: { path: string }[] }).entries.some((e) => e.path === 'src/a.ts')).toBe(true);

    const all = ok(await listDirTool.run({ path: '.', depth: 2, all: true }, { root }));
    const allData = all.data as { entries: { path: string }[]; skipped: number };
    expect(allData.entries.some((e) => e.path === 'node_modules/x.js')).toBe(true);
    expect(allData.skipped).toBe(0);
  });
});

describe('read · 理解阶段', () => {
  it('输出带行号，同时保留未编号原文', async () => {
    const root = await ws({ 'a.txt': 'a\nb\nc\n' });
    const res = ok(await readTool.run({ path: 'a.txt' }, { root }));
    const data = res.data as {
      total_lines: number;
      content: string;
      numbered: string;
    };

    expect(data.total_lines).toBe(3);
    expect(data.content).toBe('a\nb\nc');
    expect(data.numbered).toContain('1 | a');
    expect(data.numbered).toContain('3 | c');
    expect(data.numbered).not.toBe(data.content);
    expect(res.text).toContain('行 1-3/3');
  });

  it('支持 start_line / end_line 分段读取', async () => {
    const root = await ws({ 'a.txt': 'a\nb\nc\nd\n' });
    const res = ok(await readTool.run({ path: 'a.txt', start_line: 2, end_line: 3 }, { root }));
    const data = res.data as { content: string; numbered: string };
    expect(data.content).toBe('b\nc');
    expect(data.numbered).toContain('2 | b');
    expect(data.numbered).not.toContain('4 | d');
  });

  it('超过 2000 行时截断并标记 truncated', async () => {
    const content = Array.from({ length: 2100 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    const root = await ws({ 'big.txt': content });
    const res = ok(await readTool.run({ path: 'big.txt' }, { root }));
    const data = res.data as {
      total_lines: number;
      end_line: number;
      truncated: boolean;
      numbered: string;
    };
    expect(data.total_lines).toBe(2100);
    expect(data.end_line).toBe(2000);
    expect(data.truncated).toBe(true);
    expect(data.numbered).toContain('2000 | line 2000');
    expect(data.numbered).not.toContain('2001 | line 2001');
  });
});

describe('glob / grep · 定位阶段', () => {
  it('glob 支持 ** 且跳过 node_modules', async () => {
    const root = await ws({
      'a.ts': 'export {};\n',
      'src/b.ts': 'export {};\n',
      'src/deep/c.ts': 'export {};\n',
      'src/d.js': 'export {};\n',
      'node_modules/x.ts': 'export {};\n',
    });
    const res = ok(await globTool.run({ pattern: '**/*.ts' }, { root }));
    const data = res.data as { matches: string[] };
    expect(data.matches).toEqual(['a.ts', 'src/b.ts', 'src/deep/c.ts']);
    expect(data.matches).not.toContain('node_modules/x.ts');
  });

  it('grep 返回 path:line 且支持大小写与 glob 过滤', async () => {
    const root = await ws({
      'src/app.ts': 'const hello = "world";\nconsole.log(hello);\n',
      'README.md': 'world\n',
    });
    const all = ok(await grepTool.run({ pattern: 'world' }, { root }));
    const allData = all.data as { matches: { path: string; line: number }[] };
    expect(allData.matches).toHaveLength(2);
    expect(allData.matches).toContainEqual({ path: 'src/app.ts', line: 1, text: 'const hello = "world";' });
    expect(all.text).toContain('src/app.ts:1:');

    const upper = ok(await grepTool.run({ pattern: 'WORLD', ignore_case: true }, { root }));
    expect((upper.data as { matches: unknown[] }).matches).toHaveLength(2);

    const filtered = ok(await grepTool.run({ pattern: 'world', glob: '*.ts' }, { root }));
    expect((filtered.data as { matches: unknown[] }).matches).toHaveLength(1);
  });

  it('glob 无命中时返回空列表', async () => {
    const root = await ws({ 'a.ts': 'export {};\n' });
    const res = ok(await globTool.run({ pattern: '*.zzz' }, { root }));
    const data = res.data as { matches: string[]; count: number };
    expect(data.matches).toEqual([]);
    expect(data.count).toBe(0);
  });

  it('grep 遵守 max_results 并标记 truncated', async () => {
    const root = await ws({ 'hits.txt': 'hit\nhit\nhit\nhit\nhit\n' });
    const res = ok(await grepTool.run({ pattern: 'hit', max_results: 2 }, { root }));
    const data = res.data as { matches: unknown[]; truncated: boolean };
    expect(data.matches).toHaveLength(2);
    expect(data.truncated).toBe(true);
  });
});

describe('write · 修改阶段（仅新建）', () => {
  it('可以新建嵌套文件', async () => {
    const root = await ws({});
    const res = ok(await writeTool.run({ path: 'src/new.ts', content: 'export const x = 1;\n' }, { root }));
    const data = res.data as { created: boolean; lines: number };
    expect(data.created).toBe(true);
    expect(data.lines).toBe(1);
    const content = await fs.readFile(path.join(root, 'src/new.ts'), 'utf8');
    expect(content).toBe('export const x = 1;\n');
  });

  it('目标已存在时拒绝覆盖', async () => {
    const root = await ws({ 'a.txt': 'old\n' });
    const res = await writeTool.run({ path: 'a.txt', content: 'new\n' }, { root });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('WRITE_EXISTS');
    const content = await fs.readFile(path.join(root, 'a.txt'), 'utf8');
    expect(content).toBe('old\n');
  });
});

describe('edit · 修改阶段（精确局部替换）', () => {
  it('只替换目标片段，其他内容不变', async () => {
    const root = await ws({ 'a.txt': 'line1\nline2\nline3\n' });
    const res = ok(await editTool.run({ path: 'a.txt', old_content: 'line2', new_content: 'LINE2' }, { root }));
    const data = res.data as { replacements: number };
    expect(data.replacements).toBe(1);
    const content = await fs.readFile(path.join(root, 'a.txt'), 'utf8');
    expect(content).toBe('line1\nLINE2\nline3\n');
  });

  it('old_content 未命中返回 EDIT_NO_MATCH', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const res = await editTool.run({ path: 'a.txt', old_content: 'nope', new_content: 'x' }, { root });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('EDIT_NO_MATCH');
  });

  it('多处命中时默认返回 EDIT_AMBIGUOUS，replace_all 可全部替换', async () => {
    const root = await ws({ 'a.txt': 'x\nx\n' });
    const ambiguous = await editTool.run({ path: 'a.txt', old_content: 'x', new_content: 'y' }, { root });
    expect(ambiguous.ok).toBe(false);
    if (ambiguous.ok) throw new Error('unreachable');
    expect(ambiguous.error.code).toBe('EDIT_AMBIGUOUS');

    const all = ok(
      await editTool.run({ path: 'a.txt', old_content: 'x', new_content: 'y', replace_all: true }, { root }),
    );
    expect((all.data as { replacements: number }).replacements).toBe(2);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('y\ny\n');
  });

  it('兼容 CRLF：old_content 用 LF 也能命中', async () => {
    const root = await ws({ 'a.txt': 'x\r\ny\r\n' });
    const res = ok(await editTool.run({ path: 'a.txt', old_content: 'x\ny', new_content: 'x\nz' }, { root }));
    expect((res.data as { eol: string }).eol).toBe('crlf');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('x\r\nz\r\n');
  });

  it('new_content 含 $ 特殊序列时按字面写入，不被替换展开', async () => {
    const root = await ws({ 'a.txt': 'const x = 1;\n' });
    const res = ok(
      await editTool.run({ path: 'a.txt', old_content: '1', new_content: '$& $$ $1' }, { root }),
    );
    expect((res.data as { replacements: number }).replacements).toBe(1);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('const x = $& $$ $1;\n');
  });
});

describe('bash · 验证阶段', () => {
  it('成功命令输出 exit code: 0', async () => {
    const root = await ws({ 'ok.js': 'console.log("ok");\n' });
    const res = ok(await bashTool.run({ command: 'node ok.js' }, { root }));
    const data = res.data as { exit_code: number; stdout: string };
    expect(data.exit_code).toBe(0);
    expect(data.stdout).toContain('ok');
    expect(res.text).toContain('exit code: 0');
  });

  it('失败命令输出非 0 exit code，供循环决定回改', async () => {
    const root = await ws({ 'fail.js': 'process.exit(3);\n' });
    const res = ok(await bashTool.run({ command: 'node fail.js' }, { root }));
    const data = res.data as { exit_code: number };
    expect(data.exit_code).toBe(3);
    expect(res.text).toContain('exit code: 3');
  });

  it('命令写成 Linux 绝对路径时自动改写为裸命令，真正执行成功', async () => {
    /*
     * 真机复现的用户事故：模型输出 /usr/bin/rm hsy.txt，
     * 执行器是 cmd.exe，该路径不存在 → exit 1 → 文件没删，还连续重复三次。
     * 只给提示不足以让 7B 模型自我纠正，所以直接改写：
     * /usr/bin/rm x 与 rm x 语义完全一致，去掉标准前缀是安全的。
     */
    const root = await ws({ 'gone.txt': 'x\n' });
    const res = ok(await bashTool.run({ command: '/usr/bin/rm gone.txt', cwd: '.' }, { root }));
    const data = res.data as { exit_code: number; command: string; requested_command?: string };
    /*
     * 两级改写链：
     *   /usr/bin/rm gone.txt  → 去掉 Linux 前缀 → rm gone.txt
     *                         → Windows 上没有 rm → del /f /q gone.txt
     * 用户原始输入保留在 requested_command，便于追溯。
     */
    expect(data.command).toBe('del /f /q gone.txt');
    expect(data.requested_command).toBe('/usr/bin/rm gone.txt');
    expect(data.exit_code).toBe(0);
    // 改写要有据可查，用户能看到发生了什么。
    expect(res.text).toContain('已自动改写');
    // 文件确实被删掉了。
    const { existsSync } = await import('node:fs');
    expect(existsSync(root + '/gone.txt')).toBe(false);
  });

  it('非标准路径不改写，避免猜测', async () => {
    const root = await ws({});
    const res = ok(await bashTool.run({ command: '/opt/tool/run.sh', cwd: '.' }, { root }));
    const data = res.data as { command: string };
    // /opt/ 不在四个标准目录里，原样执行，不擅自改写。
    expect(data.command).toBe('/opt/tool/run.sh');
    expect(res.text).not.toContain('已自动改写');
  });

  it('任务不是删除类时，删除成功不能被当成任务完成', async () => {
    /*
     * 问题记录（实测，用户强烈不满）：
     * 任务「创建 hsy.txt」→ write 成功 → 模型又 rm 掉 → 内核报告「已成功删除 hsy.txt」。
     * 用户要的是创建，得到的是一无所有。
     *
     * 参考 mini-swe-agent 的设计：完成只能由模型声明，
     * 内核不该用「文件碰巧不存在」去宣布成功。
     */
    const { isDeletionTask, detectCreatedThenDeleted } = await import('../backend/src/agent/loop');
    expect(isDeletionTask('在本工作区创建一个名为hsy.txt的文件')).toBe(false);
    expect(isDeletionTask('把本工作区的 hsy.txt 删除')).toBe(true);
    expect(isDeletionTask('remove old.log')).toBe(true);

    const mk = (tool: string, args: Record<string, unknown>, data: Record<string, unknown> = {}) =>
      ({ index: 0, tool, args, result: { ok: true, data, text: '' } }) as never;
    const wrote = mk('write', { path: 'hsy.txt', content: 'x' });
    const removed = mk('bash', { command: 'rm hsy.txt' }, { exit_code: 0, command: 'rm hsy.txt' });
    // 刚创建又删掉：必须被识别为矛盾行为。
    expect(detectCreatedThenDeleted([wrote, removed])).toContain('目标相反');
    // 删的是别的文件则不算矛盾。
    const other = mk('bash', { command: 'rm other.txt' }, { exit_code: 0, command: 'rm other.txt' });
    expect(detectCreatedThenDeleted([wrote, other])).toBeNull();
  });

  it('Windows 上把 Unix 文件命令翻译成 cmd 等价命令', async () => {
    /*
     * 问题记录：桌面端里 `rm hsy.txt` 反复 exit 1。
     * 根因不是模型写错，而是**系统 PATH 里没有 rm** ——
     * 桌面端从资源管理器启动，只继承系统 PATH；
     * 开发机上能跑，是因为开发用的 shell 自带 Git Bash 的 rm。
     * 这类「我这边能跑、用户跑不了」的差异，只能靠翻译层消除。
     */
    const { translateForCmd } = await import('../backend/src/tools/bash');
    if (process.platform !== 'win32') {
      // 非 Windows 不改写，避免误伤。
      expect(translateForCmd('rm a.txt')).toBe('rm a.txt');
      return;
    }
    expect(translateForCmd('rm a.txt')).toContain('del /f /q');
    expect(translateForCmd('rm -rf build')).toContain('rmdir /s /q');
    expect(translateForCmd('mv a.txt b.txt')).toBe('move /y a.txt b.txt');
    expect(translateForCmd('cp a.txt b.txt')).toBe('copy /y a.txt b.txt');
    expect(translateForCmd('cat a.txt')).toBe('type a.txt');
    expect(translateForCmd('ls')).toBe('dir');
    // && 串联时逐段翻译。
    expect(translateForCmd('rm a.txt && rm b.txt')).toContain('del /f /q a.txt');
    // 已经是 cmd 命令的不动。
    expect(translateForCmd('del /f /q a.txt')).toBe('del /f /q a.txt');
    // 不认识的原样返回，绝不猜。
    expect(translateForCmd('npm run test')).toBe('npm run test');
    expect(translateForCmd('git status')).toBe('git status');
  });

  it('裸命令名不误报 Linux 路径提示', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const res = ok(await bashTool.run({ command: 'rm a.txt', cwd: '.' }, { root }));
    expect(res.text).not.toContain('cmd.exe');
  });

  it('mv 只改大小写：Windows 上现在一步就能改成功', async () => {
    /*
     * 行为变化（实测确认）：以前走 MSYS 的 mv 会报 "are the same file"，
     * 因为 Windows 文件系统大小写不敏感；现在翻译成 cmd 的 `move /y`，
     * 实测能真正把 index.json 改成 INDEX.json —— 一步到位，不需要两步绕。
     */
    const root = await ws({ 'index.json': '{"a":1}\n' });
    const res = ok(await bashTool.run({ command: 'mv index.json INDEX.json', cwd: '.' }, { root }));
    const data = res.data as { exit_code: number; command: string };
    expect(data.command).toBe('move /y index.json INDEX.json');
    expect(data.exit_code).toBe(0);
    // 磁盘上确实是新名字。
    const { readdirSync } = await import('node:fs');
    const names = readdirSync(root);
    expect(names).toContain('INDEX.json');
    expect(names).not.toContain('index.json');
  });

  it('超时命令按进程树终止并返回 exit_code 124', async () => {
    const root = await ws({ 'sleep.js': 'setTimeout(() => {}, 60000);\n' });
    const started = Date.now();
    const res = ok(await bashTool.run({ command: 'node sleep.js', timeout_ms: 1200 }, { root }));
    const data = res.data as { exit_code: number; timed_out: boolean };
    expect(data.timed_out).toBe(true);
    expect(data.exit_code).toBe(124);
    expect(res.text).toContain('exit code: 124');
    expect(Date.now() - started).toBeLessThan(15000);
  });
});
