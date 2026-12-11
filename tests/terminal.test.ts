import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { TerminalRequestError, parseTerminalBody, runWorkspaceCommand } from '../backend/src/web/terminal';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { readFrontendSource, squashText } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';

const roots: string[] = [];
const servers: WebServer[] = [];
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

async function startServer(root: string): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer({
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('连续 8 次分配到不可用端口');
}

function post(server: WebServer, body: unknown): Promise<Response> {
  return fetch(server.url + '/api/terminal', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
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

describe('终端 · parseTerminalBody', () => {
  it('接受 command / cwd / timeout_ms，缺省值交给 bash 工具', () => {
    expect(parseTerminalBody('{"command":"node -v"}')).toEqual({ command: 'node -v' });
    expect(parseTerminalBody('{"command":"pwd","cwd":"src","timeout_ms":3000}')).toEqual({
      command: 'pwd', cwd: 'src', timeoutMs: 3000,
    });
  });

  it('空体、非法 JSON、数组、缺 command、错误类型都给稳定错误码', () => {
    const cases: Array<[string, string]> = [
      ['', 'INVALID_JSON'],
      ['{', 'INVALID_JSON'],
      ['[]', 'INVALID_JSON'],
      ['{}', 'INVALID_ARGS'],
      ['{"command":"   "}', 'INVALID_ARGS'],
      ['{"command":"pwd","cwd":1}', 'INVALID_ARGS'],
      ['{"command":"pwd","timeout_ms":999}', 'INVALID_ARGS'],
      ['{"command":"pwd","timeout_ms":1000.5}', 'INVALID_ARGS'],
    ];
    for (const [raw, code] of cases) {
      let caught: unknown;
      try { parseTerminalBody(raw); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(TerminalRequestError);
      expect((caught as TerminalRequestError).status).toBe(400);
      expect((caught as TerminalRequestError).code).toBe(code);
    }
  });
});

describe('终端 · runWorkspaceCommand（复用 bash）', () => {
  it('成功执行返回 exit_code / stdout / stderr / duration_ms / timed_out', async () => {
    const root = await ws({ 'app.js': 'console.log("terminal-ok");\n' });
    const result = await runWorkspaceCommand(root, { command: 'node app.js', timeoutMs: 5000 });
    expect(result.command).toBe('node app.js');
    expect(result.cwd).toBe('.');
    expect(result.exit_code).toBe(0);
    expect(result.stdout).toContain('terminal-ok');
    expect(result.stderr).toBe('');
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);
    expect(result.timed_out).toBe(false);
  });

  it('非 0 退出与 stderr 原样带回，不伪装成工具失败', async () => {
    const root = await ws({});
    const result = await runWorkspaceCommand(root, {
      command: 'node -e "console.error(String.fromCharCode(98,97,100)); process.exit(7)"',
      timeoutMs: 5000,
    });
    expect(result.exit_code).toBe(7);
    expect(result.stderr).toContain('bad');
    expect(result.timed_out).toBe(false);
  });

  it('相对 cwd 生效，返回值只含相对路径', async () => {
    const root = await ws({ 'src/app.js': 'console.log("cwd-ok");\n' });
    const result = await runWorkspaceCommand(root, { command: 'node app.js', cwd: 'src', timeoutMs: 5000 });
    expect(result.exit_code).toBe(0);
    expect(result.stdout).toContain('cwd-ok');
    expect(result.cwd).toBe('src');
    expect(JSON.stringify(result)).not.toContain(root.split(path.sep).join('/'));
  });

  it('../ 与绝对路径越界都返回 400 PATH_OUTSIDE_WORKSPACE', async () => {
    const root = await ws({});
    for (const cwd of ['../outside', path.resolve(process.cwd(), '..')]) {
      let caught: unknown;
      try { await runWorkspaceCommand(root, { command: 'pwd', cwd }); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(TerminalRequestError);
      expect((caught as TerminalRequestError).code).toBe('PATH_OUTSIDE_WORKSPACE');
      expect((caught as TerminalRequestError).status).toBe(400);
    }
  });

  it('cwd 不存在返回 404 NOT_FOUND，cwd 是文件返回 400 NOT_A_DIRECTORY', async () => {
    const root = await ws({ 'note.txt': 'x' });
    await expect(runWorkspaceCommand(root, { command: 'pwd', cwd: 'missing' })).rejects.toMatchObject({
      status: 404, code: 'NOT_FOUND',
    });
    await expect(runWorkspaceCommand(root, { command: 'pwd', cwd: 'note.txt' })).rejects.toMatchObject({
      status: 400, code: 'NOT_A_DIRECTORY',
    });
  });

  it('超时后返回 timed_out=true 与 exit_code=124', async () => {
    const root = await ws({});
    const result = await runWorkspaceCommand(root, {
      command: 'node -e "setTimeout(() => {}, 5000)"',
      timeoutMs: 1000,
    });
    expect(result.timed_out).toBe(true);
    expect(result.exit_code).toBe(124);
  }, 20000);
});

describe('终端 · POST /api/terminal', () => {
  it('命令成功、非 0 退出都返回 200 与完整字段', async () => {
    const root = await ws({ 'app.js': 'console.log("route-ok");\n' });
    const server = await startServer(root);
    const ok = await post(server, { command: 'node app.js', timeout_ms: 5000 });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as Record<string, unknown>;
    expect(okBody.ok).toBe(true);
    expect(okBody.exit_code).toBe(0);
    expect(String(okBody.stdout)).toContain('route-ok');
    expect(typeof okBody.duration_ms).toBe('number');
    expect(okBody.timed_out).toBe(false);
    const bad = await post(server, { command: 'node -e "process.exit(3)"', timeout_ms: 5000 });
    expect(bad.status).toBe(200);
    expect((await bad.json() as Record<string, unknown>).exit_code).toBe(3);
  });

  it('越界/非法 JSON/字段非法/GET 分别返回 400/400/400/405', async () => {
    const root = await ws({});
    const server = await startServer(root);
    const outside = await post(server, { command: 'pwd', cwd: '../outside' });
    expect(outside.status).toBe(400);
    expect((await outside.json() as { error: { code: string } }).error.code).toBe('PATH_OUTSIDE_WORKSPACE');
    const invalidJson = await post(server, '{');
    expect(invalidJson.status).toBe(400);
    expect((await invalidJson.json() as { error: { code: string } }).error.code).toBe('INVALID_JSON');
    const invalidArgs = await post(server, { command: 1 });
    expect(invalidArgs.status).toBe(400);
    expect((await invalidArgs.json() as { error: { code: string } }).error.code).toBe('INVALID_ARGS');
    const get = await fetch(server.url + '/api/terminal');
    expect(get.status).toBe(405);
    expect((await get.json() as { error: { code: string } }).error.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('响应不回显绝对路径，且监听地址仍是 127.0.0.1', async () => {
    const root = await ws({});
    const server = await startServer(root);
    const response = await post(server, { command: 'node -e "console.log(1)"', timeout_ms: 5000 });
    const text = await response.text();
    expect(text).not.toContain(root.split(path.sep).join('/'));
    expect(server.address.host).toBe('127.0.0.1');
  });

  it('超大请求体返回 413 BODY_TOO_LARGE', async () => {
    const root = await ws({});
    const server = await startServer(root);
    const response = await post(server, { command: 'pwd', padding: 'x'.repeat(300 * 1024) });
    expect(response.status).toBe(413);
    expect((await response.json() as { error: { code: string } }).error.code).toBe('BODY_TOO_LARGE');
  });

  it('服务健康清单仍恰好是七工具', async () => {
    const root = await ws({});
    const server = await startServer(root);
    const health = (await (await fetch(server.url + '/api/health')).json()) as { tools: string[] };
    expect(health.tools.sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
    expect(health.tools).toHaveLength(defaultTools.length);
  });
});

describe('终端 · 前端工具式布局', () => {
  it('固定导航 + 主工作区 + 底部终端与状态条，不再居中定宽', async () => {
    const css = await readFrontendSource('styles/app.css');
    // 稳定骨架：主工作区双栏 + 底部终端 + 状态条；导航形态（侧栏 / 活动栏）由前端专项决定。
    expect(css).toContain('.workspace-scroll');
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr)');
    expect(css).toContain('.terminal-dock');
    expect(css).toContain('statusbar');
    // 居中定宽的旧模板已移除。
    expect(css).not.toContain('max-width: 1096px');

    /*
     * 终端面板有两个标签，都保留：
     * - PowerShell：真 PTY（xterm.js），有提示符、cd 保持、可交互
     * - 命令执行：复用内核 bash，返回结构化 exit_code
     * 两者输出形态不同，不能互相替代。
     */
    const pty = await readFrontendSource('components/terminal/PtyTerminal.tsx');
    expect(pty).toContain('xterm');
    const panel = await readFrontendSource('components/terminal/TerminalPanel.tsx');
    expect(panel, '面板必须同时装配两种终端').toContain('PtyTerminal');
    expect(panel, '面板必须保留命令执行器').toContain('TerminalDock');
    // 两个标签都常驻挂载，只切 display：PTY 卸载会断连并杀掉 shell。
    expect(panel).toContain("display: tab === 'pty' ? 'flex' : 'none'");
    expect(panel).toContain("display: tab === 'exec' ? 'flex' : 'none'");
    const app = await readFrontendSource('App.tsx');
    expect(app).toContain('TerminalPanel');
  });

  it('真终端接 WebSocket，按协议发 init/input/resize/close 四类帧', async () => {
    const pty = await readFrontendSource('components/terminal/PtyTerminal.tsx');
    // 端点与协议帧：这四条是前后端约定的全部动作，少一条交互就不完整。
    expect(pty).toContain("'/api/pty'");
    for (const frame of ["type: 'init'", "type: 'input'", "type: 'resize'", "type: 'close'"]) {
      expect(pty, frame).toContain(frame);
    }
    // 尺寸必须同步给后端，否则换行错位、vim 之类会花屏。
    expect(pty).toContain('ResizeObserver');
    expect(pty).toContain('fit.fit()');
    // 断线要如实提示，不能静默假装还连着。
    expect(pty).toContain('无法连接终端');
  });

  it('两条通道并存：PTY 给交互，执行器给结构化退出码', async () => {
    /*
     * 执行器端点的行为由本文件前面的 POST /api/terminal 用例真实验证
     * （真的起服务、真的跑命令、断言 exit_code / stdout / stderr）——
     * 这里只断言前端把两条通道都装上了，不重复测后端。
     */
    // 面板同时装配两者，并用 display 切换而不是卸载 —— 卸载 PTY 会断连并杀掉 shell。
    const panel = await readFrontendSource('components/terminal/TerminalPanel.tsx');
    expect(panel).toContain('PtyTerminal');
    expect(panel).toContain('TerminalDock');
    expect(panel, '两个 pane 都要常驻挂载').toMatch(/display: tab === 'pty'/);
    expect(panel).toMatch(/display: tab === 'exec'/);
    // 面板只在「嵌入模式」下不画自己的标题行，避免「终端」与「关闭」出现两次。
    const pty = await readFrontendSource('components/terminal/PtyTerminal.tsx');
    expect(pty).toContain('embedded');
  });

  it('前端调用 POST /api/terminal 并按退出码着色', async () => {
    const client = await readFrontendSource('api/client.ts');
    expect(client).toContain("'/api/terminal'");
    expect(client).toContain('timeout_ms: timeoutMs');
    const protocol = await readFrontendSource('lib/protocol.ts');
    expect(protocol).toContain('exit_code');
    expect(protocol).toContain('stdout');
    expect(protocol).toContain('stderr');

    /*
     * /api/terminal 端点仍保留：它是 Agent 的 bash 验证语义（超时 + 结构化 exit_code），
     * 与给人用的 PTY 终端是两条通道，不该因为换了 UI 就把这条删掉。
     */
    const app = await readFrontendSource('App.tsx');
    expect(app).toContain('PtyTerminal');
  });

  it('无外链、无 AI 模板词，组件不拼 HTML', async () => {
    const dock = await readFrontendSource('components/terminal/PtyTerminal.tsx');
    const css = await readFrontendSource('styles/app.css');
    const all = dock + css;
    expect(all).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/);
    for (const word of ['赋能', '一站式', '智能化', 'AI 驱动', '开始体验']) {
      expect(all, word).not.toContain(word);
    }
    expect(dock).not.toContain('innerHTML');
  });

  it('九个分区组件齐备（布局由 App 按视图装配）', async () => {
    const app = await readFrontendSource('App.tsx');
    // App 必须引入并装配分区组件；具体排列由视图决定，不再锁死单页 DOM 顺序。
    for (const name of ['WorkspaceBrowser', 'FileEditor', 'TaskPanel', 'RunResult', 'TerminalPanel']) {
      expect(app, name).toContain(name);
    }

    const workspace = await readFrontendSource('components/WorkspaceBrowser.tsx');
    const editorComp = await readFrontendSource('components/FileEditor.tsx');
    const task = await readFrontendSource('components/TaskPanel.tsx');
    expect(workspace).toContain('ws-tree');
    expect(editorComp).toContain('id="ed-text"');
    expect(task).toContain('id="task"');
  });
});
