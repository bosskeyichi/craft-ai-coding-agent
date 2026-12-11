import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import {
  FileRequestError,
  editWorkspaceFile,
  parseEditBody,
  parseJsonBody,
  parseWriteBody,
  writeWorkspaceFile,
} from '../backend/src/web/files';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { readFrontendSource, squashText } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';

const roots: string[] = [];
const servers: WebServer[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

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

function post(server: WebServer, target: string, body: unknown): Promise<Response> {
  return fetch(`${server.url}${target}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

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

describe('编辑器 · editWorkspaceFile（复用 edit）', () => {
  it('整篇原文替换：old_content 来自 read 的 content', async () => {
    const root = await ws({ 'app.ts': 'const a = 1;\nconst b = 2;\n' });
    const before = await fs.readFile(path.join(root, 'app.ts'), 'utf8');
    const result = await editWorkspaceFile(root, {
      path: 'app.ts',
      oldContent: before.replace(/\n$/, ''),
      newContent: 'const a = 1;\nconst b = 3;',
    });
    expect(result.path).toBe('app.ts');
    expect(result.replacements).toBe(1);
    expect(result.lines_before).toBe(2);
    expect(result.lines_after).toBe(2);
    expect(await fs.readFile(path.join(root, 'app.ts'), 'utf8')).toContain('const b = 3;');
  });

  it('replace_all 命中多处时全部替换并回报处数', async () => {
    const root = await ws({ 'dup.txt': 'x\nx\nx\n' });
    const result = await editWorkspaceFile(root, {
      path: 'dup.txt',
      oldContent: 'x',
      newContent: 'y',
      replaceAll: true,
    });
    expect(result.replacements).toBe(3);
    expect(await fs.readFile(path.join(root, 'dup.txt'), 'utf8')).toBe('y\ny\ny\n');
  });

  it('多处命中且未传 replace_all → 400 EDIT_AMBIGUOUS 原样透出', async () => {
    const root = await ws({ 'dup.txt': 'x\nx\n' });
    await expectFileError(
      () => editWorkspaceFile(root, { path: 'dup.txt', oldContent: 'x', newContent: 'y' }),
      400,
      'EDIT_AMBIGUOUS',
    );
    // 失败不落盘：原文件保持不变。
    expect(await fs.readFile(path.join(root, 'dup.txt'), 'utf8')).toBe('x\nx\n');
  });

  it('old_content 未命中 → 400 EDIT_NO_MATCH 原样透出', async () => {
    const root = await ws({ 'app.ts': 'hello\n' });
    await expectFileError(
      () => editWorkspaceFile(root, { path: 'app.ts', oldContent: 'nope', newContent: 'hi' }),
      400,
      'EDIT_NO_MATCH',
    );
  });

  it('文件不存在 404、目录 400、越界 400', async () => {
    const root = await ws({ 'app.ts': 'hello\n' });
    await expectFileError(
      () => editWorkspaceFile(root, { path: 'missing.ts', oldContent: 'a', newContent: 'b' }),
      404,
      'NOT_FOUND',
    );
    await expectFileError(
      () => editWorkspaceFile(root, { path: '..', oldContent: 'a', newContent: 'b' }),
      400,
      'PATH_OUTSIDE_WORKSPACE',
    );
    await expectFileError(
      () => editWorkspaceFile(root, { path: 'C:/Windows/win.ini', oldContent: 'a', newContent: 'b' }),
      400,
      'PATH_OUTSIDE_WORKSPACE',
    );
  });
});

describe('编辑器 · writeWorkspaceFile（复用 write）', () => {
  it('新建文件成功，父目录自动创建', async () => {
    const root = await ws({ 'keep.txt': 'x\n' });
    const result = await writeWorkspaceFile(root, {
      path: 'src/new-file.ts',
      content: 'export const x = 1;\n',
    });
    expect(result.created).toBe(true);
    expect(result.path).toBe('src/new-file.ts');
    expect(result.lines).toBe(1);
    expect(result.bytes).toBe(Buffer.byteLength('export const x = 1;\n', 'utf8'));
    expect(await fs.readFile(path.join(root, 'src/new-file.ts'), 'utf8')).toBe('export const x = 1;\n');
  });

  it('目标已存在 → 409 WRITE_EXISTS，且不覆盖原内容', async () => {
    const root = await ws({ 'keep.txt': 'original\n' });
    await expectFileError(
      () => writeWorkspaceFile(root, { path: 'keep.txt', content: 'overwritten' }),
      409,
      'WRITE_EXISTS',
    );
    expect(await fs.readFile(path.join(root, 'keep.txt'), 'utf8')).toBe('original\n');
  });

  it('越界路径 400 PATH_OUTSIDE_WORKSPACE', async () => {
    const root = await ws({ 'keep.txt': 'x\n' });
    await expectFileError(
      () => writeWorkspaceFile(root, { path: '../outside.txt', content: 'x' }),
      400,
      'PATH_OUTSIDE_WORKSPACE',
    );
    await expectFileError(
      () => writeWorkspaceFile(root, { path: 'C:/Windows/evil.txt', content: 'x' }),
      400,
      'PATH_OUTSIDE_WORKSPACE',
    );
  });
});

describe('编辑器 · 请求体解析', () => {
  it('非法 JSON / 空体 / 非对象一律 400 INVALID_JSON', () => {
    for (const raw of ['', '   ', '{ 坏 JSON', '[1,2]', '"字符串"']) {
      let caught: unknown;
      try {
        parseJsonBody(raw);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FileRequestError);
      expect((caught as FileRequestError).status).toBe(400);
      expect((caught as FileRequestError).code).toBe('INVALID_JSON');
    }
  });

  it('edit 必填字段缺失或类型不符 → 400 INVALID_ARGS', () => {
    const cases: Record<string, unknown>[] = [
      {},
      { path: 1, old_content: 'a', new_content: 'b' },
      { path: '   ', old_content: 'a', new_content: 'b' },
      { path: 'a.txt', old_content: '', new_content: 'b' },
      { path: 'a.txt', old_content: 'a', new_content: 2 },
      { path: 'a.txt', old_content: 'a', new_content: 'b', replace_all: 'yes' },
    ];
    for (const body of cases) {
      let caught: unknown;
      try {
        parseEditBody(body);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FileRequestError);
      expect((caught as FileRequestError).code).toBe('INVALID_ARGS');
    }
  });

  it('合法 edit 体映射为工具入参；replace_all 缺省时不下发', () => {
    expect(parseEditBody({ path: ' a.txt ', old_content: 'x', new_content: 'y' })).toEqual({
      path: 'a.txt',
      oldContent: 'x',
      newContent: 'y',
    });
    expect(
      parseEditBody({ path: 'a.txt', old_content: 'x', new_content: 'y', replace_all: true }),
    ).toEqual({ path: 'a.txt', oldContent: 'x', newContent: 'y', replaceAll: true });
  });

  it('write 体要求 path 与 content 都是字符串；content 允许空字符串', () => {
    expect(parseWriteBody({ path: 'a.txt', content: '' })).toEqual({ path: 'a.txt', content: '' });
    for (const body of [{}, { path: 'a.txt' }, { path: 'a.txt', content: 1 }]) {
      let caught: unknown;
      try {
        parseWriteBody(body);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FileRequestError);
      expect((caught as FileRequestError).code).toBe('INVALID_ARGS');
    }
  });
});

describe('编辑器 · POST /api/files/edit 与 POST /api/files/write', () => {
  it('POST /api/files/edit 保存整篇原文并返回替换处数', async () => {
    const root = await ws({ 'app.ts': 'const a = 1;\n' });
    const server = await startServer(root);
    const res = await post(server, '/api/files/edit', {
      path: 'app.ts',
      old_content: 'const a = 1;',
      new_content: 'const a = 2;',
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.path).toBe('app.ts');
    expect(data.replacements).toBe(1);
    expect(data.lines_after).toBe(1);
    expect(await fs.readFile(path.join(root, 'app.ts'), 'utf8')).toBe('const a = 2;\n');
    expect(JSON.stringify(data)).not.toContain(root);
  });

  it('POST /api/files/edit 把 EDIT_NO_MATCH / EDIT_AMBIGUOUS 原样透出为 400', async () => {
    const root = await ws({ 'dup.txt': 'x\nx\n', 'app.ts': 'hello\n' });
    const server = await startServer(root);

    const noMatch = await post(server, '/api/files/edit', {
      path: 'app.ts',
      old_content: 'nope',
      new_content: 'hi',
    });
    expect(noMatch.status).toBe(400);
    expect(((await noMatch.json()) as any).error.code).toBe('EDIT_NO_MATCH');

    const ambiguous = await post(server, '/api/files/edit', {
      path: 'dup.txt',
      old_content: 'x',
      new_content: 'y',
    });
    expect(ambiguous.status).toBe(400);
    expect(((await ambiguous.json()) as any).error.code).toBe('EDIT_AMBIGUOUS');
  });

  it('POST /api/files/edit 的错误码：不存在 404、越界 400、非法 JSON 400、缺字段 400', async () => {
    const root = await ws({ 'app.ts': 'hello\n' });
    const server = await startServer(root);
    const cases: [unknown, number, string][] = [
      [{ path: 'missing.ts', old_content: 'a', new_content: 'b' }, 404, 'NOT_FOUND'],
      [{ path: '../x.txt', old_content: 'a', new_content: 'b' }, 400, 'PATH_OUTSIDE_WORKSPACE'],
      ['{ 坏 JSON', 400, 'INVALID_JSON'],
      [{ path: 'app.ts' }, 400, 'INVALID_ARGS'],
    ];
    for (const [body, status, code] of cases) {
      const res = await post(server, '/api/files/edit', body);
      expect(res.status).toBe(status);
      expect(((await res.json()) as any).error.code).toBe(code);
    }
  });

  it('POST /api/files/write 新建成功，已存在返回 409 WRITE_EXISTS', async () => {
    const root = await ws({ 'keep.txt': 'original\n' });
    const server = await startServer(root);

    const created = await post(server, '/api/files/write', {
      path: 'src/new.ts',
      content: 'export const y = 2;\n',
    });
    expect(created.status).toBe(200);
    const createdData = (await created.json()) as any;
    expect(createdData.ok).toBe(true);
    expect(createdData.created).toBe(true);
    expect(createdData.lines).toBe(1);

    const exists = await post(server, '/api/files/write', {
      path: 'keep.txt',
      content: 'overwritten',
    });
    expect(exists.status).toBe(409);
    expect(((await exists.json()) as any).error.code).toBe('WRITE_EXISTS');
    expect(await fs.readFile(path.join(root, 'keep.txt'), 'utf8')).toBe('original\n');
  });

  it('POST /api/files/write 越界 400 且不写工作区外文件', async () => {
    const root = await ws({ 'keep.txt': 'x\n' });
    const server = await startServer(root);
    const outside = path.join(root, '..', `escape-${Date.now()}.txt`);
    const res = await post(server, '/api/files/write', {
      path: `../${path.basename(outside)}`,
      content: 'nope',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    await expect(fs.stat(outside)).rejects.toBeTruthy();
  });

  it('两个端点只接受 POST，GET 返回 405 METHOD_NOT_ALLOWED', async () => {
    const root = await ws({ 'app.ts': 'hello\n' });
    const server = await startServer(root);
    for (const target of ['/api/files/edit', '/api/files/write']) {
      const res = await fetch(`${server.url}${target}`);
      expect(res.status).toBe(405);
      expect(((await res.json()) as any).error.code).toBe('METHOD_NOT_ALLOWED');
    }
  });

  it('超过 256 KB 的请求体返回 413 BODY_TOO_LARGE', async () => {
    const root = await ws({ 'app.ts': 'hello\n' });
    const server = await startServer(root);
    const huge = 'x'.repeat(300 * 1024);
    const res = await post(server, '/api/files/write', { path: 'big.txt', content: huge });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error.code).toBe('BODY_TOO_LARGE');
    await expect(fs.stat(path.join(root, 'big.txt'))).rejects.toBeTruthy();
  });

  it('端点不改变五阶段七工具边界', async () => {
    const root = await ws({ 'app.ts': 'hello\n' });
    const server = await startServer(root);
    const res = await fetch(`${server.url}/api/health`);
    const data = (await res.json()) as any;
    expect(data.tools).toEqual(['list_dir', 'glob', 'grep', 'read', 'write', 'edit', 'bash']);
    expect(defaultTools).toHaveLength(7);
  });
});

describe('编辑器 · 前端「编辑器」分区', () => {
  it('编辑器组件含分区标题与编辑控件', async () => {
    const source = await readFrontendSource('components/FileEditor.tsx');
    expect(source).toContain('<h2>编辑器</h2>');
    expect(source).toContain('id="ed-text"');
    expect(source).toContain('ed-path');
    expect(source).toContain('ed-save');
    expect(source).toContain('ed-status');
  });

  it('保存走 /api/files/edit（基线原文 + 当前内容），新建走 /api/files/write', async () => {
    const hook = await readFrontendSource('hooks/useEditor.ts');
    expect(hook).toContain('editFile(path, baseline, text)');
    expect(hook).toContain('writeFile(path, text)');
    expect(hook).toContain('setState({ path: data.path, baseline: text, truncated: false })');
    const client = await readFrontendSource('api/client.ts');
    expect(client).toContain("'/api/files/edit'");
    expect(client).toContain("'/api/files/write'");
    expect(client).toContain('old_content: oldContent');
    expect(client).toContain('new_content: newContent');
  });

  it('打开文件时用同一份 read 结果载入编辑器，基线原文与预览同源', async () => {
    const app = await readFrontendSource('App.tsx');
    const hook = await readFrontendSource('hooks/useEditor.ts');
    const workspace = await readFrontendSource('hooks/useWorkspace.ts');
    // 工作区把 read 结果交给编辑器，不复制第二份来源。
    expect(workspace).toContain('onLoaded.current(data)');
    expect(app).toContain('loadIntoEditor.current = (file) => editor.load(file)');
    expect(hook).toContain('baseline: file.content');
  });

  it('新建文件入口存在：未打开文件也能输入内容再走 write', async () => {
    const source = await readFrontendSource('components/FileEditor.tsx');
    expect(squashText(source)).toContain('>新建文件</button>');
    expect(source).toContain('onClick={editor.startNew}');
    const hook = await readFrontendSource('hooks/useEditor.ts');
    expect(hook).toContain('const startNew = useCallback');
  });

  it('保存成功后的刷新不覆盖操作结果提示', async () => {
    const app = await readFrontendSource('App.tsx');
    const hook = await readFrontendSource('hooks/useEditor.ts');
    expect(app).toContain('workspace.openFile(path, true)');
    expect(hook).toContain('if (!silent) setStatusText');
  });

  it('失败显示具体错误码，不写套话', async () => {
    const hook = await readFrontendSource('hooks/useEditor.ts');
    expect(hook).toContain('错误码：');
    expect(hook).toContain('error instanceof ApiError ? error.code');
    expect(hook).not.toContain('出了点问题');
    const source = await readFrontendSource('components/FileEditor.tsx');
    expect(source).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });

  it('截断文件禁止整篇保存，避免用部分内容覆盖全文', async () => {
    const hook = await readFrontendSource('hooks/useEditor.ts');
    expect(hook).toContain('if (!path || truncated) return');
    expect(hook).toContain('文件超过 2000 行，已截断，不提供整篇保存');
    const source = await readFrontendSource('components/FileEditor.tsx');
    expect(source).toContain('disabled={editor.truncated}');
  });

  it('编辑器按钮用动词，Ctrl+S 保存但不影响默认行为', async () => {
    const source = await readFrontendSource('components/FileEditor.tsx');
    for (const label of ['保存', '另存为新文件', '重新载入']) {
      expect(source, label).toContain(label);
    }
    expect(source).toContain("event.key === 's'");
    expect(source).toContain('event.preventDefault()');
  });
});

describe('编辑器 · CodeMirror 6 内核（行号与语法高亮不自研）', () => {
  it('FileEditor 把编辑区交给内核组件，不再自己写 textarea', async () => {
    const source = await readFrontendSource('components/FileEditor.tsx');
    expect(source).toContain("import CodeMirrorEditor from './editor/CodeMirrorEditor'");
    expect(source).toContain('<CodeMirrorEditor');
    // 自研 textarea 与手写行号 gutter 必须绝迹：行号由内核画。
    expect(source).not.toContain('<textarea');
    expect(source).not.toContain('ed-gutter');
    expect(source).not.toContain('selectionStart');
  });

  it('内核组件启用行号、语法高亮与撤销栈，且按后缀选语言', async () => {
    const kernel = await readFrontendSource('components/editor/CodeMirrorEditor.tsx');
    for (const ext of ['lineNumbers()', 'syntaxHighlighting(', 'history()', 'highlightActiveLineGutter()']) {
      expect(kernel, ext).toContain(ext);
    }
    for (const pkg of ['@codemirror/lang-javascript', '@codemirror/lang-json', '@codemirror/lang-css', '@codemirror/lang-html', '@codemirror/lang-markdown', '@codemirror/lang-python']) {
      expect(kernel, pkg).toContain(pkg);
    }
    // 语言按文件后缀切换，新建文件（path=null）退回纯文本而不是崩掉。
    expect(kernel).toContain('fileName.lastIndexOf');
    expect(kernel).toContain('default:');
  });

  it('截断文件只读：内核用 readOnly + editable 双闸，编辑器不可改写', async () => {
    const kernel = await readFrontendSource('components/editor/CodeMirrorEditor.tsx');
    expect(kernel).toContain('EditorState.readOnly.of(true)');
    expect(kernel).toContain('EditorView.editable.of(false)');
    const source = await readFrontendSource('components/FileEditor.tsx');
    expect(source).toContain('disabled={editor.truncated}');
  });

  it('主题令牌化：颜色全部取 CSS 变量，不写死色值也不新增调色板', async () => {
    const kernel = await readFrontendSource('components/editor/CodeMirrorEditor.tsx');
    for (const token of ['var(--surface-code)', 'var(--text-body)', 'var(--faint)', 'var(--accent)', 'var(--mono)']) {
      expect(kernel, token).toContain(token);
    }
    // 编辑器样式里不出现十六进制/rgb 字面量，深浅色档由令牌自动跟随。
    expect(kernel).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(kernel).not.toMatch(/rgba?\(/);
  });

  it('外部内容回灌只在文本真的变化时发生，用户输入不会被打断', async () => {
    const kernel = await readFrontendSource('components/editor/CodeMirrorEditor.tsx');
    expect(kernel).toContain('view.state.doc.toString() === value');
    expect(kernel).toContain('if (!update.docChanged) return');
  });

  it('六个内核依赖都在 frontend/package.json 的运行依赖里', async () => {
    const pkg = JSON.parse(await readFrontendSource('../package.json')) as {
      dependencies: Record<string, string>;
    };
    for (const dep of ['@codemirror/state', '@codemirror/view', '@codemirror/language', '@codemirror/commands', '@codemirror/search', '@lezer/highlight']) {
      expect(Object.keys(pkg.dependencies), dep).toContain(dep);
    }
  });
});
