import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { cleanup, makeWorkspace } from './helpers';
import {
  FileRequestError,
  listWorkspaceFiles,
  parseLineNumber,
  readWorkspaceFile,
} from '../backend/src/web/files';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { readFrontendSource } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';

const roots: string[] = [];
const servers: WebServer[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

const FIXTURE: Record<string, string> = {
  'hello.js': 'console.log("hello");\n',
  'src/app.ts': 'line one\nline two\nline three\n',
  'src/nested/deep.txt': 'deep\n',
  'node_modules/pkg/index.js': 'module.exports = 1;\n',
};

/** undici 的 fetch 拒绝一批「不安全端口」；port=0 随机分配时可能命中，需重试。 */
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

async function startServer(root: string): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer({
      root,
      createProvider: () => new DemoProvider({ target: 'hello.js', find: 'hello', replace: 'hi' }),
    });
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('连续 8 次分配到不可用端口');
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

/** 断言抛出的是带指定状态与错误码的 FileRequestError。 */
async function expectFileError(
  action: () => Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FileRequestError);
  const typed = caught as FileRequestError;
  expect(typed.status).toBe(status);
  expect(typed.code).toBe(code);
}

describe('文件树 · listWorkspaceFiles（复用 list_dir）', () => {
  it('根目录按 dir 优先列出，文件带 size、目录不带，跳过 node_modules', async () => {
    const root = await ws(FIXTURE);
    const listed = await listWorkspaceFiles(root, undefined);
    expect(listed.path).toBe('.');
    expect(listed.entries.map((entry) => entry.name)).toEqual(['src', 'hello.js']);
    const dir = listed.entries[0];
    const file = listed.entries[1];
    expect(dir).toEqual({ path: 'src', name: 'src', type: 'dir' });
    expect(file.type).toBe('file');
    expect(file.path).toBe('hello.js');
    expect(typeof file.size).toBe('number');
    expect(listed.dirs).toBe(1);
    expect(listed.files).toBe(1);
    expect(listed.skipped).toBe(1);
  });

  it('子目录路径为 POSIX 相对路径，只列出直接子项', async () => {
    const root = await ws(FIXTURE);
    const listed = await listWorkspaceFiles(root, 'src');
    expect(listed.path).toBe('src');
    expect(listed.entries.map((entry) => entry.path)).toEqual(['src/nested', 'src/app.ts']);
    // 孙子目录不展开：一次只取一层，由前端逐层点击触发展开。
    expect(listed.entries.some((entry) => entry.path.includes('deep.txt'))).toBe(false);
  });

  it('空 path 与空白 path 都落到工作区根', async () => {
    const root = await ws(FIXTURE);
    expect((await listWorkspaceFiles(root, '')).path).toBe('.');
    expect((await listWorkspaceFiles(root, '   ')).path).toBe('.');
  });

  it('越界路径抛 400 PATH_OUTSIDE_WORKSPACE（../ 与绝对路径）', async () => {
    const root = await ws(FIXTURE);
    await expectFileError(() => listWorkspaceFiles(root, '../'), 400, 'PATH_OUTSIDE_WORKSPACE');
    await expectFileError(() => listWorkspaceFiles(root, 'src/../../etc'), 400, 'PATH_OUTSIDE_WORKSPACE');
    await expectFileError(
      () => listWorkspaceFiles(root, 'C:/Windows/System32'),
      400,
      'PATH_OUTSIDE_WORKSPACE',
    );
  });

  it('目录不存在 404、指向文件 400 NOT_A_DIRECTORY', async () => {
    const root = await ws(FIXTURE);
    await expectFileError(() => listWorkspaceFiles(root, 'no-such-dir'), 404, 'NOT_FOUND');
    await expectFileError(() => listWorkspaceFiles(root, 'hello.js'), 400, 'NOT_A_DIRECTORY');
  });
});

describe('文件树 · readWorkspaceFile（复用 read）', () => {
  it('同时给出未编号 content 与带行号 numbered', async () => {
    const root = await ws(FIXTURE);
    const file = await readWorkspaceFile(root, 'src/app.ts');
    expect(file.path).toBe('src/app.ts');
    expect(file.total_lines).toBe(3);
    expect(file.start_line).toBe(1);
    expect(file.end_line).toBe(3);
    expect(file.content).toBe('line one\nline two\nline three');
    expect(file.numbered).toBe('1 | line one\n2 | line two\n3 | line three');
    expect(file.truncated).toBe(false);
  });

  it('start_line / end_line 分段读取，content 与 numbered 同步', async () => {
    const root = await ws(FIXTURE);
    const file = await readWorkspaceFile(root, 'src/app.ts', { startLine: 2, endLine: 2 });
    expect(file.start_line).toBe(2);
    expect(file.end_line).toBe(2);
    expect(file.content).toBe('line two');
    expect(file.numbered).toBe('2 | line two');
  });

  it('超过 2000 行时置 truncated=true，不静默截断', async () => {
    const lines = Array.from({ length: 2005 }, (_, index) => `L${index + 1}`);
    const root = await ws({ 'big.txt': `${lines.join('\n')}\n` });
    const file = await readWorkspaceFile(root, 'big.txt');
    expect(file.total_lines).toBe(2005);
    expect(file.end_line).toBe(2000);
    expect(file.truncated).toBe(true);
    expect(file.content.split('\n')).toHaveLength(2000);
  });

  it('缺 path 400 MISSING_PATH、目录 400 IS_DIRECTORY、不存在 404', async () => {
    const root = await ws(FIXTURE);
    await expectFileError(() => readWorkspaceFile(root, undefined), 400, 'MISSING_PATH');
    await expectFileError(() => readWorkspaceFile(root, '   '), 400, 'MISSING_PATH');
    await expectFileError(() => readWorkspaceFile(root, 'src'), 400, 'IS_DIRECTORY');
    await expectFileError(() => readWorkspaceFile(root, 'nope.txt'), 404, 'NOT_FOUND');
  });

  it('越界路径抛 400 PATH_OUTSIDE_WORKSPACE', async () => {
    const root = await ws(FIXTURE);
    await expectFileError(() => readWorkspaceFile(root, '../outside.txt'), 400, 'PATH_OUTSIDE_WORKSPACE');
    await expectFileError(
      () => readWorkspaceFile(root, 'C:/Windows/win.ini'),
      400,
      'PATH_OUTSIDE_WORKSPACE',
    );
  });
});

describe('文件树 · parseLineNumber', () => {
  it('缺省返回 undefined，正整数解析为数字', () => {
    expect(parseLineNumber(null, 'start_line')).toBeUndefined();
    expect(parseLineNumber('  ', 'start_line')).toBeUndefined();
    expect(parseLineNumber('3', 'start_line')).toBe(3);
  });

  it('非数字、0 与负数一律 400 INVALID_ARGS', () => {
    for (const raw of ['abc', '0', '-1', '1.5']) {
      let caught: unknown;
      try {
        parseLineNumber(raw, 'start_line');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FileRequestError);
      expect((caught as FileRequestError).code).toBe('INVALID_ARGS');
      expect((caught as FileRequestError).status).toBe(400);
    }
  });
});

describe('文件树 · GET /api/files 与 GET /api/files/read', () => {
  it('GET /api/files 不带 path 时列出工作区根', async () => {
    const root = await ws(FIXTURE);
    const server = await startServer(root);
    const res = await fetch(`${server.url}/api/files`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.path).toBe('.');
    expect(data.entries.map((entry: any) => entry.name)).toEqual(['src', 'hello.js']);
    expect(data.dirs).toBe(1);
    expect(data.files).toBe(1);
  });

  it('GET /api/files?path=src 返回该层子项', async () => {
    const root = await ws(FIXTURE);
    const server = await startServer(root);
    const res = await fetch(`${server.url}/api/files?path=src`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.path).toBe('src');
    expect(data.entries.map((entry: any) => entry.path)).toEqual(['src/nested', 'src/app.ts']);
  });

  it('GET /api/files 越界返回 400 PATH_OUTSIDE_WORKSPACE，且不回显绝对路径', async () => {
    const root = await ws(FIXTURE);
    const server = await startServer(root);
    for (const target of ['../', 'C:/Windows']) {
      const res = await fetch(`${server.url}/api/files?path=${encodeURIComponent(target)}`);
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.error.code).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(JSON.stringify(data)).not.toContain(root);
    }
  });

  it('GET /api/files/read 返回带行号原文与未编号 content', async () => {
    const root = await ws(FIXTURE);
    const server = await startServer(root);
    const res = await fetch(`${server.url}/api/files/read?path=src/app.ts`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.path).toBe('src/app.ts');
    expect(data.total_lines).toBe(3);
    expect(data.content).toBe('line one\nline two\nline three');
    expect(data.numbered).toContain('1 | line one');
    expect(data.truncated).toBe(false);
    expect(JSON.stringify(data)).not.toContain(root);
  });

  it('GET /api/files/read 的错误码：缺 path 400、目录 400、不存在 404、越界 400', async () => {
    const root = await ws(FIXTURE);
    const server = await startServer(root);
    const cases: [string, number, string][] = [
      ['', 400, 'MISSING_PATH'],
      ['?path=src', 400, 'IS_DIRECTORY'],
      ['?path=nope.txt', 404, 'NOT_FOUND'],
      [`?path=${encodeURIComponent('../x.txt')}`, 400, 'PATH_OUTSIDE_WORKSPACE'],
      ['?path=hello.js&start_line=abc', 400, 'INVALID_ARGS'],
    ];
    for (const [query, status, code] of cases) {
      const res = await fetch(`${server.url}/api/files/read${query}`);
      expect(res.status).toBe(status);
      const data = (await res.json()) as any;
      expect(data.error.code).toBe(code);
    }
  });

  it('两个端点都只接受 GET，其余方法 405 METHOD_NOT_ALLOWED', async () => {
    const root = await ws(FIXTURE);
    const server = await startServer(root);
    for (const target of ['/api/files', '/api/files/read?path=hello.js']) {
      const res = await fetch(`${server.url}${target}`, { method: 'POST' });
      expect(res.status).toBe(405);
      const data = (await res.json()) as any;
      expect(data.error.code).toBe('METHOD_NOT_ALLOWED');
    }
  });

  it('端点不改变五阶段七工具边界', async () => {
    const root = await ws(FIXTURE);
    const server = await startServer(root);
    const res = await fetch(`${server.url}/api/health`);
    const data = (await res.json()) as any;
    expect(data.tools).toHaveLength(7);
    expect(data.tools).toEqual(['list_dir', 'glob', 'grep', 'read', 'write', 'edit', 'bash']);
    expect(defaultTools).toHaveLength(7);
  });
});

describe('文件树 · 前端「工作区」分区', () => {
  it('工作区组件含分区标题与文件树容器', async () => {
    const source = await readFrontendSource('components/WorkspaceBrowser.tsx');
    expect(source).toContain('<h2>工作区</h2>');
    expect(source).toContain('className="ws-tree"');
    expect(source).toContain('className="ws-view"');
    expect(source).toContain('ws-code');
    expect(source).toContain('回到根目录');
  });

  it('通过两个文件端点取数，路径编码后再拼接', async () => {
    const client = await readFrontendSource('api/client.ts');
    expect(client).toContain('/api/files?path=${encodeURIComponent(path)}');
    expect(client).toContain('/api/files/read?path=${encodeURIComponent(path)}');
    const hook = await readFrontendSource('hooks/useWorkspace.ts');
    expect(hook).toContain('listFiles(mapSub(path))');
    expect(hook).toContain('readFile(path)');
    // 文件内容只以文本节点渲染，不拼 HTML（文件名来自磁盘，不能当 HTML 解析）。
    const source = await readFrontendSource('components/WorkspaceBrowser.tsx');
    expect(source).toContain('props.preview.numbered');
    expect(source).not.toContain('innerHTML');
  });

  it('目录按需逐层展开：展开状态与缓存分开保存，不一次性拉全树', async () => {
    const hook = await readFrontendSource('hooks/useWorkspace.ts');
    expect(hook).toContain('loadedRef');
    expect(hook).toContain('expandedRef');
    expect(hook).toContain('const loadDir = useCallback');
    // 每次只请求一层，未加载的展开项按需补齐。
    expect(hook).toContain('const pending = Object.keys(expandedRef.current)');
  });

  it('错误与截断提示具体，不写套话', async () => {
    const hook = await readFrontendSource('hooks/useWorkspace.ts');
    expect(hook).toContain('展开失败：');
    expect(hook).toContain('打开失败：');
    expect(hook).not.toContain('出了点问题');
    const source = await readFrontendSource('components/WorkspaceBrowser.tsx');
    expect(source).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });
});
