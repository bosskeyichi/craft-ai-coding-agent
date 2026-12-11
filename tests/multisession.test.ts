import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { readFrontendSource, squashText } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import {
  WorkbenchRequestError,
  assertWorkbenchSessionId,
  closeWorkbenchSession,
  createWorkbenchSession,
  listWorkbenchSessions,
  parseCreateSessionBody,
  toWorkbenchView,
} from '../backend/src/host/workbench';
import { closeSession, createAgentSession, listSessions } from '../backend/src/host/api';

const roots: string[] = [];
const servers: WebServer[] = [];
const created: string[] = [];

/** 每个用例结束都关掉本用例创建的宿主会话，避免内存会话表跨用例串味。 */
function track(sessionId: string): string {
  created.push(sessionId);
  return sessionId;
}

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

function demoProvider() {
  return new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' });
}

async function startServer(root: string): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer({ root, createProvider: demoProvider });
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
  while (created.length > 0) {
    const id = created.pop();
    if (id) closeSession(id);
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

describe('多会话工作台 · 视图与校验', () => {
  it('对外视图去掉 root，不泄露绝对路径', async () => {
    const root = await ws({ 'app.js': 'x' });
    const view = createWorkbenchSession({ root, createProvider: demoProvider });
    track(view.id);
    expect(view.id).toMatch(/^host-session-\d+$/);
    expect(view).not.toHaveProperty('root');
    expect(JSON.stringify(view)).not.toContain(root);
    expect(view.toolNames).toEqual(['list_dir', 'glob', 'grep', 'read', 'write', 'edit', 'bash']);
    expect(view.turns).toBe(0);
    expect(view.running).toBe(false);
    expect(view.historyMessages).toBe(0);
  });

  it('会话 ID 校验复用宿主 API 规则：空串与非法字符 400，合法 ID 原样返回', () => {
    for (const bad of ['', '   ', '../x', 'a/b', '-lead', 'has space']) {
      expect(() => assertWorkbenchSessionId(bad)).toThrow(WorkbenchRequestError);
    }
    expect(assertWorkbenchSessionId('alpha-1')).toBe('alpha-1');
    expect(assertWorkbenchSessionId(' s1 ')).toBe('s1');
  });

  it('请求体解析：空体等价 {}，非法 JSON 400 INVALID_JSON，字段类型错 400 INVALID_ARGS', () => {
    expect(parseCreateSessionBody('')).toEqual({});
    expect(parseCreateSessionBody('   ')).toEqual({});
    expect(parseCreateSessionBody('{"id":"s1","maxSteps":5}')).toEqual({ id: 's1', maxSteps: 5 });
    expect(() => parseCreateSessionBody('{')).toThrow(/合法 JSON/);
    expect(() => parseCreateSessionBody('[]')).toThrow(/JSON 对象/);
    expect(() => parseCreateSessionBody('{"id":1}')).toThrow(/id 必须是字符串/);
    expect(() => parseCreateSessionBody('{"maxSteps":0}')).toThrow(/maxSteps 必须是正整数/);
    expect(() => parseCreateSessionBody('{"maxSteps":1.5}')).toThrow(/maxSteps 必须是正整数/);
  });

  it('toWorkbenchView 只保留会话视图字段', () => {
    const view = toWorkbenchView({
      id: 's1',
      root: '/tmp/x',
      turns: 2,
      running: true,
      toolNames: ['read'],
      createdAt: '2026-01-01T00:00:00.000Z',
      historyMessages: 3,
      approvals: 0,
    });
    expect(view).toEqual({
      id: 's1',
      turns: 2,
      running: true,
      toolNames: ['read'],
      createdAt: '2026-01-01T00:00:00.000Z',
      historyMessages: 3,
      approvals: 0,
    });
  });
});

describe('多会话工作台 · 直接调用（复用宿主 API）', () => {
  it('createWorkbenchSession 建出的会话在宿主 listSessions 里可见，closeWorkbenchSession 后消失', async () => {
    const root = await ws({ 'app.js': 'x' });
    const view = createWorkbenchSession({ root, createProvider: demoProvider });
    expect(listSessions().map((item) => item.id)).toContain(view.id);
    expect(listWorkbenchSessions().map((item) => item.id)).toContain(view.id);

    const closed = closeWorkbenchSession(view.id);
    expect(closed).toEqual({ closed: true, id: view.id });
    expect(listSessions().map((item) => item.id)).not.toContain(view.id);
    expect(() => closeWorkbenchSession(view.id)).toThrow(/不存在或已关闭/);
  });

  it('同一进程内的宿主 API 建的会话也能被工作台列出（同一份会话表）', async () => {
    const root = await ws({ 'app.js': 'x' });
    const id = track(
      createAgentSession({ root, createProvider: demoProvider, id: 'shared-session-1' }),
    );
    const listed = listWorkbenchSessions().find((item) => item.id === id);
    expect(listed).toBeDefined();
    expect(listed?.toolNames).toHaveLength(7);
  });

  it('重复 ID 抛 409 语义、非法 ID 抛 400 语义', async () => {
    const root = await ws({ 'app.js': 'x' });
    const view = createWorkbenchSession({ root, createProvider: demoProvider, ...{} }, { id: 'dupe-1' });
    track(view.id);
    try {
      createWorkbenchSession({ root, createProvider: demoProvider }, { id: 'dupe-1' });
      throw new Error('应当因重复 ID 失败');
    } catch (error) {
      expect(error).toBeInstanceOf(WorkbenchRequestError);
      expect((error as WorkbenchRequestError).status).toBe(409);
      expect((error as WorkbenchRequestError).code).toBe('DUPLICATE_SESSION_ID');
    }
    try {
      createWorkbenchSession({ root, createProvider: demoProvider }, { id: '../escape' });
      throw new Error('应当因非法 ID 失败');
    } catch (error) {
      expect((error as WorkbenchRequestError).status).toBe(400);
      expect((error as WorkbenchRequestError).code).toBe('INVALID_SESSION_ID');
    }
  });
});

describe('多会话工作台 · HTTP 端点', () => {
  it('GET /api/host/sessions 初始为空，POST 后列出，DELETE 后清空', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);

    const empty = (await (await fetch(server.url + '/api/host/sessions')).json()) as any;
    expect(empty.ok).toBe(true);
    expect(empty.sessions).toEqual([]);

    const createdRes = await fetch(server.url + '/api/host/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'http-session-1' }),
    });
    expect(createdRes.status).toBe(201);
    const createdBody = (await createdRes.json()) as any;
    expect(createdBody.ok).toBe(true);
    expect(createdBody.session.id).toBe('http-session-1');
    track('http-session-1');
    expect(JSON.stringify(createdBody)).not.toContain(root);

    const listed = (await (await fetch(server.url + '/api/host/sessions')).json()) as any;
    expect(listed.sessions.map((item: any) => item.id)).toEqual(['http-session-1']);
    expect(listed.sessions[0].toolNames).toHaveLength(7);

    const delRes = await fetch(server.url + '/api/host/sessions/http-session-1', { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()) as any).toEqual({ ok: true, closed: true, id: 'http-session-1' });

    const after = (await (await fetch(server.url + '/api/host/sessions')).json()) as any;
    expect(after.sessions).toEqual([]);
  });

  it('POST 空体也成功（全部用默认值），并返回宿主分配的 ID', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    const res = await fetch(server.url + '/api/host/sessions', { method: 'POST', body: '' });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.session.id).toMatch(/^host-session-\d+$/);
    expect(body.session.turns).toBe(0);
    track(body.session.id);
  });

  it('重复 ID 409、非法 ID 400、非法 JSON 400、maxSteps 非法 400', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    const post = (body: string) =>
      fetch(server.url + '/api/host/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });

    const first = await post(JSON.stringify({ id: 'dup-http' }));
    expect(first.status).toBe(201);
    track('dup-http');

    const dup = await post(JSON.stringify({ id: 'dup-http' }));
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as any).error.code).toBe('DUPLICATE_SESSION_ID');

    const badId = await post(JSON.stringify({ id: '../escape' }));
    expect(badId.status).toBe(400);
    expect(((await badId.json()) as any).error.code).toBe('INVALID_SESSION_ID');

    const badJson = await post('{');
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as any).error.code).toBe('INVALID_JSON');

    const badSteps = await post(JSON.stringify({ maxSteps: 0 }));
    expect(badSteps.status).toBe(400);
    expect(((await badSteps.json()) as any).error.code).toBe('INVALID_ARGS');
  });

  it('DELETE 不存在 404、非法 ID 400；GET /api/host/sessions/xxx 405', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);

    const missing = await fetch(server.url + '/api/host/sessions/not-exist-1', { method: 'DELETE' });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as any).error.code).toBe('SESSION_NOT_FOUND');

    const badId = await fetch(server.url + '/api/host/sessions/' + encodeURIComponent('../x'), {
      method: 'DELETE',
    });
    expect(badId.status).toBe(400);
    expect(((await badId.json()) as any).error.code).toBe('INVALID_SESSION_ID');

    const wrongMethod = await fetch(server.url + '/api/host/sessions/abc');
    expect(wrongMethod.status).toBe(405);
    expect(((await wrongMethod.json()) as any).error.code).toBe('METHOD_NOT_ALLOWED');

    const put = await fetch(server.url + '/api/host/sessions', { method: 'PUT' });
    expect(put.status).toBe(405);
  });

  it('请求体超过上限返回 413 BODY_TOO_LARGE', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    const res = await fetch(server.url + '/api/host/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'x'.repeat(300 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error.code).toBe('BODY_TOO_LARGE');
  });

  it('健康清单仍是七工具，多会话端点不注册任何工具', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    await fetch(server.url + '/api/host/sessions', { method: 'POST', body: '{}' }).then(async (res) => {
      const body = (await res.json()) as any;
      track(body.session.id);
    });
    const health = (await (await fetch(server.url + '/api/health')).json()) as any;
    expect(health.tools.sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
    expect(health.tools).toHaveLength(defaultTools.length);
  });
});

describe('多会话工作台 · 前端会话工作台', () => {
  it('会话历史组件含选择器、新建与关闭控件', async () => {
    const source = await readFrontendSource('components/SessionsPanel.tsx');
    expect(source).toContain('id="host-session-select"');
    expect(source).toContain('onNewHost');
    expect(source).toContain('onCloseHost');
    expect(source).toContain('sessions-list');
    // 磁盘会话文件列表仍在，两套会话语义分开显示。
    expect(source).toContain('.sessions/');
    expect(squashText(source)).toContain('>新建会话</button>');
    expect(squashText(source)).toContain('>关闭会话</button>');
  });

  it('前端调用三个多会话端点，关闭走 DELETE 且二次确认', async () => {
    const client = await readFrontendSource('api/client.ts');
    expect(client).toContain("'/api/host/sessions'");
    expect(client).toContain('method: \'DELETE\'');
    const source = await readFrontendSource('components/SessionsPanel.tsx');
    expect(source).toContain('Popconfirm');
    expect(source).not.toContain('window.confirm');
  });

  it('每个会话各存任务、运行结果与终端上下文，切换时按会话取用', async () => {
    const app = await readFrontendSource('App.tsx');
    const model = await readFrontendSource('lib/sessionState.ts');
    // 会话上下文结构：任务、运行载荷、状态、终端。
    expect(model).toContain('export interface SessionUiState');
    expect(model).toContain('task: string;');
    expect(model).toContain('payload: WebRunPayload | null;');
    expect(model).toContain('terminal: TerminalViewState;');
    // 切换会话只切换渲染源，不读 DOM。
    expect(app).toContain('states[hostCurrent]');
    expect(app).toContain('setStates((prev) => {');
  });

  it('关闭当前会话后回退到列表中的会话或空态', async () => {
    const app = await readFrontendSource('App.tsx');
    expect(app).toContain('delete next[id]');
    expect(app).toContain('setHostCurrent(null)');
    expect(app).toContain('await loadHostSessions()');
  });

  it('布局仍是主工作区 + 底部终端 + 状态条，无卡片墙', async () => {
    const css = await readFrontendSource('styles/app.css');
    // 主工作区双栏与底部终端是稳定骨架；导航形态归前端专项。
    expect(css).toContain('.workspace-scroll');
    expect(css).toMatch(/\.workspace-scroll \{[^}]*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1\.05fr\)/);
    expect(css).toContain('.terminal-dock');
    expect(css).toContain('statusbar');
    const app = await readFrontendSource('App.tsx');
    expect(app).toContain('<StatusBar');
  });

  it('前端源码不含营销词与 emoji', async () => {
    const source = await readFrontendSource('components/SessionsPanel.tsx');
    for (const word of ['赋能', '一站式', '智能化', 'AI 驱动', '开始体验']) {
      expect(source, word).not.toContain(word);
    }
    expect(source).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });
});
