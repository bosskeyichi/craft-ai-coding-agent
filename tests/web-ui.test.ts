import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanup,
  makeWorkspace,
  readAllFrontendSources,
  readFrontendSource,
  shadowSelectors,
} from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import {
  SSE_EVENTS,
  createWebServer,
  extractVerification,
  runWebTask,
  runWebTaskStream,
  sseFrame,
  toSsePayload,
  type WebServer,
} from '../backend/src/web/server';
import {
  FRONTEND_DIST_DIR,
  FRONTEND_NOT_BUILT,
  contentTypeFor,
  createStaticServer,
  toDistRelativePath,
} from '../backend/src/web/static';
import { parseCliArgs } from '../backend/src/cli';
import { TRACE_VERSION, parseTrace } from '../backend/src/agent/trace';
import {
  DEFAULT_SESSIONS_DIR,
  SESSION_NAME_PATTERN,
  deleteSession,
  listSessions,
  readSession,
  resolveSessionsDir,
  sessionFilePath,
} from '../backend/src/web/sessions';
import { SESSION_VERSION, appendTurn, createSession, makeTurnRecord, writeSessionFile } from '../backend/src/session-store';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const roots: string[] = [];
const servers: WebServer[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

/** undici 的 fetch 会拒绝一批「不安全端口」；port=0 随机分配时可能命中，需重试。 */
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

/** 建服务并保证端口可被 fetch 访问（最多重试 8 次）。 */
async function openServer(
  options: Parameters<typeof createWebServer>[0],
): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer(options);
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('连续 8 次分配到不可用端口');
}

async function startServer(root: string): Promise<WebServer> {
  return openServer({
    root,
    createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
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

interface SseFrame {
  event: string;
  data: Record<string, any>;
}

/** 客户端侧 SSE 解析：与前端 parseSseChunk 同一规则（空行切帧、event:/data: 各一行）。 */
async function readSse(res: Response): Promise<SseFrame[]> {
  const body = res.body;
  if (!body) throw new Error('响应没有 body');
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const frames: SseFrame[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index !== -1) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      let event = 'message';
      let data = '';
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (data) frames.push({ event, data: JSON.parse(data) as Record<string, any> });
      index = buffer.indexOf('\n\n');
    }
  }
  return frames;
}

function post(server: WebServer, path: string, body: string, init: RequestInit = {}) {
  return fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    ...init,
  });
}

/** JSX 里的文本节点常带换行与缩进：压缩空白后比较标签文本，避免断言依赖排版。 */
function squash(source: string): string {
  return source.replace(/\s+/g, '');
}

describe('Web UI · 服务启动与健康检查', () => {
  it('监听 127.0.0.1 并由系统分配端口', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);

    expect(server.address.host).toBe('127.0.0.1');
    expect(server.address.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.address.port}`);
    expect(server.server.listening).toBe(true);
  });

  it('/api/health 返回七工具清单，且不暴露新工具', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);

    const res = await fetch(`${server.url}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { ok: boolean; version: number; tools: string[] };
    expect(body.ok).toBe(true);
    expect(body.version).toBe(1);
    expect(body.tools.sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
    expect(body.tools).toHaveLength(defaultTools.length);
  });

  it('GET / 静态托管前端产物，不再返回内联 HTML', async () => {
    const root = await ws({
      'app.js': 'console.log("hello");\n',
      'frontend/dist/index.html': '<!doctype html><div id="root"></div><script type="module" src="/assets/app.js"></script>',
      'frontend/dist/assets/app.js': 'console.log("bundle");\n',
    });
    const server = await startServer(root);

    const res = await fetch(`${server.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    // 页面来自产物目录，不是后端内联字符串：后端源码已不含内联页面。
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain('/assets/app.js');

    // /index.html 与 / 等价；静态资源按扩展名给 content-type。
    const index = await fetch(`${server.url}/index.html`);
    expect(index.status).toBe(200);
    expect(await index.text()).toBe(html);

    const script = await fetch(`${server.url}/assets/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('text/javascript');
    expect(await script.text()).toContain('console.log("bundle")');
  });

  it('产物不存在时 GET / 返回 404 FRONTEND_NOT_BUILT 并提示先 build', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await startServer(root);

    const res = await fetch(`${server.url}/`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe(FRONTEND_NOT_BUILT);
    expect(body.error.message).toContain('npm --prefix frontend run build');
    // 不回显绝对路径。
    expect(body.error.message).not.toContain(root);
  });

  it('静态托管拒绝越界与符号链接，未知静态路径回 404 JSON', async () => {
    const root = await ws({
      'app.js': 'x\n',
      'secret.txt': 'outside-dist\n',
      'frontend/dist/index.html': '<!doctype html><title>ok</title>',
    });
    const server = await startServer(root);

    // '../' 与编码逃逸都不能读到产物目录外的文件。
    for (const probe of ['/../secret.txt', '/..%2Fsecret.txt', '/%2e%2e/secret.txt', '/assets/../../secret.txt']) {
      const res = await fetch(server.url + probe);
      expect(res.status, probe).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, probe).toBe('NOT_FOUND');
    }

    const absolute = await fetch(server.url + '/%2Fetc%2Fpasswd');
    expect(absolute.status).toBe(404);

    // 未知静态路径不落到 /api 的 404，但同样是 JSON 404。
    const missing = await fetch(`${server.url}/assets/nope.js`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('createStaticServer 纯函数：路径映射与 content-type 白名单', () => {
    expect(toDistRelativePath('/')).toBe('index.html');
    expect(toDistRelativePath('/index.html')).toBe('index.html');
    expect(toDistRelativePath('/assets/app.js')).toBe('assets/app.js');
    expect(toDistRelativePath('')).toBe('index.html');

    expect(contentTypeFor('a.html')).toContain('text/html');
    expect(contentTypeFor('a.js')).toContain('text/javascript');
    expect(contentTypeFor('a.css')).toContain('text/css');
    expect(contentTypeFor('a.svg')).toBe('image/svg+xml');
    expect(contentTypeFor('a.woff2')).toBe('font/woff2');
    // 未知扩展名不猜类型。
    expect(contentTypeFor('a.unknown')).toBe('application/octet-stream');

    // 默认产物目录固定为 frontend/dist（按平台分隔符解析）。
    const server = createStaticServer({ root: path.join(os.tmpdir(), 'ws') });
    expect(path.relative(path.join(os.tmpdir(), 'ws'), server.distDir)).toBe(
      FRONTEND_DIST_DIR.split('/').join(path.sep),
    );
  });
});

describe('Web UI · 任务提交与结果返回', () => {
  it('POST /api/run 返回 trace 与 bash 验证结果', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);

    const res = await post(server, '/api/run', JSON.stringify({ task: '把 hello 改成 hi' }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      run: {
        status: string;
        finalMessage?: string;
        trace: { version: number; stepCount: number; steps: { tool: string; stage: string }[] };
        verification?: { command: string; exit_code: number; stdout: string; stderr: string };
      };
    };

    expect(body.ok).toBe(true);
    expect(body.run.status).toBe('completed');
    expect(body.run.finalMessage).toContain('验证通过');
    expect(body.run.trace.version).toBe(TRACE_VERSION);
    expect(body.run.trace.stepCount).toBe(4);
    expect(body.run.trace.steps.map((step) => step.tool)).toEqual([
      'list_dir',
      'read',
      'edit',
      'bash',
    ]);
    expect(body.run.trace.steps.map((step) => step.stage)).toEqual([
      'survey',
      'understand',
      'modify',
      'verify',
    ]);

    expect(body.run.verification).toBeDefined();
    expect(body.run.verification!.exit_code).toBe(0);
    expect(body.run.verification!.command).toBe('node app.js');
    expect(body.run.verification!.stdout).toContain('hi');
    expect(body.run.verification!.stderr).toBe('');
  });

  it('请求可覆盖 maxSteps，达到上限时 status 为 max_steps', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({
      root,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [callTool('read', { path: 'app.js' })] },
          { toolCalls: [callTool('read', { path: 'app.js' })] },
        ]),
    });

    const res = await post(server, '/api/run', JSON.stringify({ task: '一直读', maxSteps: 1 }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; run: { status: string; trace: { stepCount: number } } };
    expect(body.run.status).toBe('max_steps');
    expect(body.run.trace.stepCount).toBe(1);
  });

  it('runWebTask 直接调用时行为与 HTTP 一致（复用同一实现）', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const payload = await runWebTask('把 hello 改成 hi', {
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });

    expect(payload.status).toBe('completed');
    expect(payload.trace.stepCount).toBe(4);
    expect(payload.verification?.exit_code).toBe(0);
  });

  it('extractVerification 取最后一个 bash 步；没有 bash 时返回 undefined', () => {
    const noBash = extractVerification({
      status: 'completed',
      steps: [],
      messages: [],
    });
    expect(noBash).toBeUndefined();

    const withBash = extractVerification({
      status: 'completed',
      messages: [],
      steps: [
        {
          index: 0,
          stage: 'verify',
          tool: 'bash',
          args: { command: 'node a.js' },
          result: {
            ok: true,
            stage: 'verify',
            tool: 'bash',
            data: { command: 'node a.js', exit_code: 3, stdout: 'out', stderr: 'err', timed_out: false },
            text: 'exit code: 3',
          },
        },
      ],
    });
    expect(withBash).toEqual({
      command: 'node a.js',
      exit_code: 3,
      stdout: 'out',
      stderr: 'err',
      timed_out: false,
    });
  });
});

describe('Web UI · 错误处理', () => {
  it('缺 task / 非法 JSON / 超大 body / 错误方法 分别返回 400/400/413/405', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);

    const missing = await post(server, '/api/run', JSON.stringify({}));
    expect(missing.status).toBe(400);
    const missingBody = (await missing.json()) as { ok: boolean; error: { code: string } };
    expect(missingBody.ok).toBe(false);
    expect(missingBody.error.code).toBe('MISSING_TASK');

    const invalid = await post(server, '/api/run', '{ 不是 json');
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe('INVALID_JSON');

    const huge = await post(server, '/api/run', JSON.stringify({ task: 'x'.repeat(300 * 1024) }));
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as { error: { code: string } }).error.code).toBe('BODY_TOO_LARGE');

    const wrongMethod = await fetch(`${server.url}/api/run`);
    expect(wrongMethod.status).toBe(405);
  });

  it('未知路径返回 404 JSON', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);

    const res = await fetch(`${server.url}/api/nope`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('内核抛错时返回 500 而不是断开连接', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({
      root,
      createProvider: () => ({
        name: 'boom',
        async next() {
          throw new Error('模拟模型故障');
        },
      }),
    });

    const res = await post(server, '/api/run', JSON.stringify({ task: '会失败' }));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body.error.code).toBe('RUN_FAILED');
    expect(body.error.message).toContain('模拟模型故障');
  });
});

describe('Web UI · 关闭与 CLI 兼容', () => {
  it('close() 后端口不再接受连接', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);
    const url = server.url;

    await server.close();
    servers.length = 0;

    await expect(fetch(`${url}/api/health`)).rejects.toThrow();
    expect(server.server.listening).toBe(false);
  });

  it('--web 时 --task 可省略，--port 可解析，默认仍是 8787', () => {
    const options = parseCliArgs([
      '--web',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(options.web).toBe(true);
    expect(options.port).toBe(8787);
    expect(options.task).toBe('');

    const custom = parseCliArgs([
      '--web',
      '--port',
      '9001',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(custom.port).toBe(9001);
  });

  it('默认模式仍强制 --task，且 web 默认为 false（CLI 行为不变）', () => {
    expect(() => parseCliArgs(['--target', 'a.txt', '--find', 'a', '--replace', 'b'])).toThrow(
      /必须提供 --task/,
    );

    const options = parseCliArgs([
      '--task',
      'x',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(options.web).toBe(false);
    expect(options.interactive).toBe(false);
    expect(options.port).toBe(8787);
  });

  it('--port 越界或非法时报错', () => {
    const base = ['--web', '--target', 'a.txt', '--find', 'a', '--replace', 'b'];
    expect(() => parseCliArgs([...base, '--port', '70000'])).toThrow(/--port/);
    expect(() => parseCliArgs([...base, '--port', 'abc'])).toThrow(/--port/);
  });
});

describe('Web UI · trace 可视化回放（前端组件）', () => {
  it('回放分区含粘贴框、文件选择、回放按钮与结果容器', async () => {
    const source = await readFrontendSource('components/ReplayPanel.tsx');
    for (const id of ['replay-json', 'replay-file']) {
      expect(source).toContain(`id="${id}"`);
    }
    expect(source).toContain('accept=".json,application/json"');
    expect(squash(source)).toContain('>回放</button>');
    // 结果容器只在解析成功后挂载。
    expect(source).toContain('TraceSummary');
    // 只读本地文件，不上传。
    expect(source).toContain('readAsText(file)');
    expect(source).not.toContain('innerHTML');
  });

  it('回放复用内核同源 trace 校验，且不发任何请求', async () => {
    const source = await readFrontendSource('components/ReplayPanel.tsx');
    const trace = await readFrontendSource('lib/trace.ts');
    expect(source).toContain('parseReplayTrace');
    expect(source).not.toContain('fetch(');
    expect(trace).toContain(`export const TRACE_VERSION = ${TRACE_VERSION};`);
    expect(trace).toContain('export function assertTrace(');
    expect(trace).toContain('export function parseReplayTrace(');
  });

  it('前端校验与 parseTrace 同规则：合法 trace 通过，非法输入给出清晰错误', async () => {
    const api = (await import('../frontend/src/lib/trace')) as unknown as {
      parseReplayTrace: (text: string) => unknown;
    };

    const good = {
      version: TRACE_VERSION,
      createdAt: '2026-11-28T00:00:00.000Z',
      status: 'completed',
      stepCount: 1,
      summary: { byStage: { verify: 1 }, byTool: { bash: 1 }, failed: 0 },
      steps: [
        {
          index: 0,
          stage: 'verify',
          tool: 'bash',
          args: { command: 'node a.js' },
          result: { ok: true, data: { exit_code: 0 }, text: 'exit code: 0' },
        },
      ],
    };

    expect(api.parseReplayTrace(JSON.stringify(good))).toEqual(good);
    // 与后端 parseTrace 行为一致：同一份 JSON 后端也接受。
    expect(parseTrace(JSON.stringify(good))).toEqual(good);

    expect(() => api.parseReplayTrace('{ 不是 json')).toThrow(/不是合法 JSON/);
    expect(() => api.parseReplayTrace(JSON.stringify({ ...good, version: 99 }))).toThrow(/version/);
    expect(() => api.parseReplayTrace(JSON.stringify({ ...good, steps: 'x' }))).toThrow(/steps/);
    expect(() => api.parseReplayTrace(JSON.stringify({ ...good, stepCount: 5 }))).toThrow(/stepCount/);
    // 后端同规则拒绝同一份残缺 trace。
    expect(() => parseTrace(JSON.stringify({ ...good, stepCount: 5 }))).toThrow(/stepCount/);
  });

  it('回放与运行结果共用同一套渲染组件（TraceSummary + StepCard）', async () => {
    const replay = await readFrontendSource('components/ReplayPanel.tsx');
    const run = await readFrontendSource('components/RunResult.tsx');
    const format = await readFrontendSource('lib/format.ts');

    // 回放与运行结果都走 TraceSummary：同一套步骤/验证/下载实现。
    expect(replay).toContain('TraceSummary');
    expect(run).toContain('export function TraceSummary');
    // 步骤卡片只有一份实现。
    expect(run).toContain('StepCard');
    const stepCard = await readFrontendSource('components/StepCard.tsx');
    expect(stepCard.match(/export default function StepCard/g)).toHaveLength(1);
    // 回放没有 verification 字段时按 trace 自身推导，规则与后端一致。
    expect(format).toContain('export function verificationFromTrace');
    expect(replay).toContain('verificationFromTrace(trace)');
  });
});

describe('Web UI · SSE 流式端点（POST /api/run/stream）', () => {
  it('sseFrame 生成单行 data 的标准帧，事件名与 SSE_EVENTS 对齐', () => {
    expect(SSE_EVENTS).toEqual(['start', 'text', 'tool_call', 'step', 'done', 'error']);

    const frame = sseFrame('text', { type: 'text', delta: '你好\n世界' });
    expect(frame.startsWith('event: text\ndata: ')).toBe(true);
    expect(frame.endsWith('\n\n')).toBe(true);
    // data 必须是单行 JSON：内部换行被转义，前端才能按空行安全切帧。
    const dataLine = frame.split('\n')[1];
    expect(dataLine.startsWith('data: ')).toBe(true);
    expect(JSON.parse(dataLine.slice(6))).toEqual({ type: 'text', delta: '你好\n世界' });
    expect(frame.split('\n\n')).toHaveLength(2);
  });

  it('toSsePayload 转发 text / tool_call / error，done 交给整轮载荷处理', () => {
    expect(toSsePayload({ type: 'text', delta: 'ab' })).toEqual({ type: 'text', delta: 'ab' });
    // 空增量不产生无意义帧。
    expect(toSsePayload({ type: 'text', delta: '' })).toBeUndefined();
    expect(
      toSsePayload({ type: 'tool_call', call: { id: 'c1', name: 'read', arguments: { path: 'a.txt' } } }),
    ).toEqual({ type: 'tool_call', call: { id: 'c1', name: 'read', arguments: { path: 'a.txt' } } });
    expect(toSsePayload({ type: 'error', message: '炸了' })).toEqual({ type: 'error', message: '炸了' });
    expect(toSsePayload({ type: 'done', response: { toolCalls: [] } })).toBeUndefined();
  });

  it('POST /api/run/stream 返回 text/event-stream，事件顺序为 start → text/tool_call/step → done', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);

    const res = await post(server, '/api/run/stream', JSON.stringify({ task: '把 hello 改成 hi' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-store');

    const frames = await readSse(res);
    expect(frames.length).toBeGreaterThan(0);

    // 首帧 start：带任务与工具清单（仍是七工具，不新增端点级工具）。
    expect(frames[0].event).toBe('start');
    expect(frames[0].data.task).toBe('把 hello 改成 hi');
    expect(frames[0].data.maxSteps).toBe(20);
    expect(frames[0].data.tools.sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);

    // 末帧 done：载荷与 POST /api/run 完全同构。
    const last = frames[frames.length - 1];
    expect(last.event).toBe('done');
    expect(last.data.run.status).toBe('completed');
    expect(last.data.run.trace.version).toBe(TRACE_VERSION);
    expect(last.data.run.trace.stepCount).toBe(4);
    expect(last.data.run.trace.steps.map((step: { tool: string }) => step.tool)).toEqual([
      'list_dir',
      'read',
      'edit',
      'bash',
    ]);
    expect(last.data.run.verification.exit_code).toBe(0);
    // 只有一帧 done（不会既流式收工又重复补发）。
    expect(frames.filter((frame) => frame.event === 'done')).toHaveLength(1);

    // 每步工具执行后都推送 step 帧，且 index 连续递增。
    const stepFrames = frames.filter((frame) => frame.event === 'step');
    expect(stepFrames.map((frame) => frame.data.step.index)).toEqual([0, 1, 2, 3]);
    expect(stepFrames.map((frame) => frame.data.step.stage)).toEqual([
      'survey',
      'understand',
      'modify',
      'verify',
    ]);

    // 每个 step 之前必须有对应的 tool_call（模型决策先到，执行结果后到）。
    const kinds = frames.map((frame) => frame.event);
    for (const frame of stepFrames) {
      const stepAt = kinds.indexOf('step');
      const callAt = kinds.indexOf('tool_call');
      expect(callAt).toBeGreaterThanOrEqual(0);
      expect(callAt).toBeLessThan(stepAt);
      kinds.splice(stepAt, 1);
      kinds.splice(callAt, 1);
    }

    // 文本增量拼接后等于该步 content（收工消息）。
    const streamedText = frames
      .filter((frame) => frame.event === 'text')
      .map((frame) => frame.data.delta as string)
      .join('');
    expect(streamedText).toBe(last.data.run.finalMessage);
    expect(streamedText).toContain('验证通过');
  });

  it('无 stream() 的 Provider 也能流式：回退到 next() 并逐步推送 step', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({
      root,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [callTool('read', { path: 'app.js' })] },
          { toolCalls: [], done: true, content: '看完了' },
        ]),
    });

    const res = await post(server, '/api/run/stream', JSON.stringify({ task: '读一下' }));
    const frames = await readSse(res);
    expect(frames.filter((frame) => frame.event === 'step').map((f) => f.data.step.tool)).toEqual(['read']);
    const last = frames[frames.length - 1];
    expect(last.event).toBe('done');
    expect(last.data.run.trace.stepCount).toBe(1);
    expect(last.data.run.finalMessage).toBe('看完了');
  });

  it('请求校验失败在写 SSE 头之前返回 JSON：400/400/413/405', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await startServer(root);

    const missing = await post(server, '/api/run/stream', JSON.stringify({}));
    expect(missing.status).toBe(400);
    expect(missing.headers.get('content-type')).toContain('application/json');
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('MISSING_TASK');

    const invalid = await post(server, '/api/run/stream', '{ 不是 json');
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe('INVALID_JSON');

    const huge = await post(server, '/api/run/stream', JSON.stringify({ task: 'x'.repeat(300 * 1024) }));
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as { error: { code: string } }).error.code).toBe('BODY_TOO_LARGE');

    const wrongMethod = await fetch(`${server.url}/api/run/stream`);
    expect(wrongMethod.status).toBe(405);
    expect(((await wrongMethod.json()) as { error: { code: string } }).error.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('运行期异常发 error 帧后关闭，不再发 done', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({
      root,
      createProvider: () => ({
        name: 'boom',
        async next() {
          throw new Error('模拟模型故障');
        },
      }),
    });

    const res = await post(server, '/api/run/stream', JSON.stringify({ task: '会失败' }));
    expect(res.status).toBe(200);
    const frames = await readSse(res);
    expect(frames.map((frame) => frame.event)).toEqual(['start', 'error']);
    expect(frames[1].data.message).toContain('模拟模型故障');
  });

  it('两个端点的最终 trace 一致（同内核、同工具，仅传输方式不同）', async () => {
    const rootOne = await ws({ 'app.js': 'console.log("hello");\n' });
    const rootTwo = await ws({ 'app.js': 'console.log("hello");\n' });
    const oneShot = await openServer({
      root: rootOne,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });
    const streaming = await openServer({
      root: rootTwo,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });

    const a = (await (await post(oneShot, '/api/run', JSON.stringify({ task: '把 hello 改成 hi' }))).json()) as {
      run: {
        trace: { stepCount: number; steps: { tool: string; stage: string }[] };
        verification?: { exit_code: number };
      };
    };
    const frames = await readSse(await post(streaming, '/api/run/stream', JSON.stringify({ task: '把 hello 改成 hi' })));
    const b = frames[frames.length - 1].data.run as typeof a.run;

    expect(b.trace.steps.map((step) => [step.tool, step.stage])).toEqual(
      a.run.trace.steps.map((step) => [step.tool, step.stage]),
    );
    expect(b.trace.stepCount).toBe(a.run.trace.steps.length);
    expect(b.verification?.exit_code).toBe(a.run.verification?.exit_code);
  });

  it('runWebTaskStream 直接调用：sink 收到与 steps 等价的 step 序列', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const events: string[] = [];
    const steps: number[] = [];

    const payload = await runWebTaskStream(
      '把 hello 改成 hi',
      { root, createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }) },
      {
        onEvent: (event) => events.push(event.type),
        onStep: (step) => steps.push(step.index),
      },
    );

    expect(payload.trace.stepCount).toBe(4);
    expect(steps).toEqual(payload.trace.steps.map((step) => step.index));
    // DemoProvider 每步都发 tool_call，最终一步带 text + done。
    expect(events.filter((type) => type === 'tool_call')).toHaveLength(4);
    expect(events[events.length - 1]).toBe('done');
  });
});

describe('Web UI · 前端实时时间线', () => {
  it('任务输入区含流式开关，脚本覆盖流式与一次性两条路径', async () => {
    const task = await readFrontendSource('components/TaskPanel.tsx');
    expect(task).toContain('id="sse"');
    expect(task).toContain('实时流式（SSE）');
    expect(squash(task)).toContain('>运行</button>');

    const stream = await readFrontendSource('api/streamRun.ts');
    expect(stream).toContain("'/api/run/stream'");
    expect(stream).toContain(".body.getReader()");
    expect(stream).toContain('parseSseChunk');

    const client = await readFrontendSource('api/client.ts');
    // 保留一次性端点入口，可回退。
    expect(client).toContain("'/api/run'");
  });

  it('前端按事件逐步追加：start/text/tool_call/step/done 各有处理分支', async () => {
    const app = await readFrontendSource('App.tsx');
    for (const name of ['start', 'text', 'tool_call', 'step']) {
      expect(app).toContain(`payload.type === '${name}'`);
    }
    const stream = await readFrontendSource('api/streamRun.ts');
    expect(stream).toContain("frame.data.type === 'error'");
    expect(stream).toContain("frame.data.type === 'done'");
    // 文本增量累积到同一个块，不整页重绘。
    expect(app).toContain("last.kind === 'text'");
    expect(app).toContain('appendFrame');
  });

  it('时间线与完整轨迹共用同一份 StepCard；收工后走运行结果区', async () => {
    const run = await readFrontendSource('components/RunResult.tsx');
    const app = await readFrontendSource('App.tsx');
    // 单一卡片实现：时间线与完整轨迹都渲染 StepCard。
    expect(run).toContain('export function Timeline');
    // Q4：时间线 key 用稳定渲染序号 seq，不再用数组下标（流式合并/中断回填不错位复用）。
    expect(run).toContain('<StepCard key={item.seq} step={item.step} />');
    // 步骤先按事件序号排序再渲染：SSE 乱序到达也不会排反。
    expect(run).toContain('sortStepsBySeq(trace.steps).map((step) => (');
    expect(run).toContain('<StepCard key=');
    // done 帧的整轮载荷写回会话上下文，由运行结果区渲染。
    expect(run).toContain('payload ? (');
    expect(app).toContain('patchCurrent({ payload, runStatus: \'完成\' })');
  });

  it('parseSseChunk 能切分跨 chunk 的残帧', async () => {
    const api = (await import('../frontend/src/lib/sse')) as unknown as {
      parseSseChunk: (buffer: string) => { frames: { event: string; data: Record<string, unknown> }[]; rest: string };
    };

    const first = api.parseSseChunk('event: start\ndata: {"type":"start","task":"t"}\n\nevent: text\ndata: {"type":"text","de');
    expect(first.frames).toHaveLength(1);
    expect(first.frames[0].event).toBe('start');
    expect(first.rest).toBe('event: text\ndata: {"type":"text","de');

    const second = api.parseSseChunk(first.rest + 'lta":"hi"}\n\n');
    expect(second.frames).toHaveLength(1);
    expect(second.frames[0].event).toBe('text');
    expect(second.frames[0].data.delta).toBe('hi');
    expect(second.rest).toBe('');
  });
});

describe('Web UI · 会话历史管理（/api/sessions）', () => {
  /** 用会话模块自己的写入函数生成夹具，保证测试与 CLI 落盘同一路径、同一格式。 */
  async function writeSession(root: string, name: string, turns: number, dir = DEFAULT_SESSIONS_DIR) {
    let record = createSession('2026-11-28T00:00:00.000Z');
    for (let i = 1; i <= turns; i += 1) {
      record = appendTurn(
        record,
        makeTurnRecord(i, `任务 ${i}`, i % 2 === 0 ? 'completed' : 'max_steps', i, `消息 ${i}`, '2026-11-28T01:00:00.000Z'),
        '2026-11-28T01:00:00.000Z',
      );
    }
    await writeSessionFile(path.join(root, dir, `${name}.json`), record);
    return record;
  }

  it('默认会话目录为 .sessions，越界目录与非法名字被拒绝', async () => {
    const root = await ws({ 'app.js': 'x' });
    expect(DEFAULT_SESSIONS_DIR).toBe('.sessions');
    expect(resolveSessionsDir(root)).toBe(path.join(root, '.sessions'));

    // 目录越界：字符串级校验直接拒绝，不落到文件系统。
    expect(() => resolveSessionsDir(root, '../outside')).toThrow(/工作区内/);
    expect(() => resolveSessionsDir(root, '')).toThrow(/配置非法/);

    for (const bad of ['', '.', '..', 'a/b', '../x', 'a\\b', '-lead']) {
      expect(SESSION_NAME_PATTERN.test(bad)).toBe(false);
    }
    expect(SESSION_NAME_PATTERN.test('demo-1.session_2')).toBe(true);
    // 名字 → 路径永远落在会话目录内。
    expect(sessionFilePath(root, 'demo')).toBe(path.join(root, '.sessions', 'demo.json'));
    expect(() => sessionFilePath(root, '../escape')).toThrow(/会话名/);
  });

  it('GET /api/sessions 列出摘要（名字/轮数/最近任务），目录不存在返回空数组', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);

    const empty = await fetch(`${server.url}/api/sessions`);
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { sessions: unknown[] }).sessions).toEqual([]);

    await writeSession(root, 'alpha', 2);
    await writeSession(root, 'beta', 1);
    const res = await fetch(`${server.url}/api/sessions`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      ok: boolean;
      sessions: { name: string; turnCount: number; lastTask?: string; lastStatus?: string }[];
    };
    expect(body.ok).toBe(true);
    expect(body.sessions.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(body.sessions[0].turnCount).toBe(2);
    expect(body.sessions[0].lastTask).toBe('任务 2');
    expect(body.sessions[0].lastStatus).toBe('completed');
    // 不泄露路径：整份响应里不出现工作区根目录。
    expect(JSON.stringify(body)).not.toContain(root.replace(/\\/g, '\\\\'));
  });

  it('GET /api/sessions/:name 读回单会话；不存在 404、非法名字 400', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    await writeSession(root, 'alpha', 2);

    const res = await fetch(`${server.url}/api/sessions/alpha`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      session: { version: number; turns: { index: number; task: string; status: string; steps: number }[] };
    };
    expect(body.ok).toBe(true);
    expect(body.session.version).toBe(SESSION_VERSION);
    expect(body.session.turns.map((turn) => turn.index)).toEqual([1, 2]);
    expect(body.session.turns[1].task).toBe('任务 2');

    const missing = await fetch(`${server.url}/api/sessions/nope`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('SESSION_NOT_FOUND');

    const illegal = await fetch(`${server.url}/api/sessions/${encodeURIComponent('../secret')}`);
    expect(illegal.status).toBe(400);
    expect(((await illegal.json()) as { error: { code: string } }).error.code).toBe('INVALID_SESSION_NAME');
  });

  it('损坏的会话文件在列表里带 error，读回返回 400 且不静默降级', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    await writeSession(root, 'good', 1);
    await fs.mkdir(path.join(root, '.sessions'), { recursive: true });
    await fs.writeFile(path.join(root, '.sessions', 'broken.json'), '{ not json', 'utf8');

    const list = (await (await fetch(`${server.url}/api/sessions`)).json()) as {
      sessions: { name: string; error?: string }[];
    };
    expect(list.sessions.map((s) => s.name)).toEqual(['broken', 'good']);
    expect(list.sessions[0].error).toContain('JSON');

    const res = await fetch(`${server.url}/api/sessions/broken`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_SESSION');
  });

  it('DELETE /api/sessions/:name 删除单个会话，其余不受影响', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    await writeSession(root, 'alpha', 1);
    await writeSession(root, 'beta', 1);

    const res = await fetch(`${server.url}/api/sessions/alpha`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { deleted: string }).deleted).toBe('alpha');

    await expect(fs.access(path.join(root, '.sessions', 'alpha.json'))).rejects.toThrow();
    await expect(fs.access(path.join(root, '.sessions', 'beta.json'))).resolves.toBeUndefined();
    expect((await listSessions(root)).map((s) => s.name)).toEqual(['beta']);

    const again = await fetch(`${server.url}/api/sessions/alpha`, { method: 'DELETE' });
    expect(again.status).toBe(404);
  });

  it('非法会话文件不会被 DELETE 删掉（解析通过才删）', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    await fs.mkdir(path.join(root, '.sessions'), { recursive: true });
    const keep = path.join(root, '.sessions', 'other.json');
    await fs.writeFile(keep, JSON.stringify({ hello: 'world' }), 'utf8');

    const res = await fetch(`${server.url}/api/sessions/other`, { method: 'DELETE' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_SESSION');
    // 非会话格式的 JSON 仍在原处。
    await expect(fs.access(keep)).resolves.toBeUndefined();
  });

  it('会话目录可配置（sessionsDir），且越界配置直接拒绝', async () => {
    const root = await ws({ 'app.js': 'x' });
    await writeSession(root, 'custom', 1, 'history/nested');
    const server = await openServer({
      root,
      sessionsDir: 'history/nested',
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });

    const body = (await (await fetch(`${server.url}/api/sessions`)).json()) as {
      sessions: { name: string }[];
    };
    expect(body.sessions.map((s) => s.name)).toEqual(['custom']);
    expect((await readSession(root, 'custom', 'history/nested')).turns).toHaveLength(1);

    const outside = await openServer({
      root,
      sessionsDir: '../outside',
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });
    const res = await fetch(`${outside.url}/api/sessions`);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('SESSIONS_DIR_OUTSIDE_WORKSPACE');
  });

  it('会话端点方法与路径错误码：405 与 404', async () => {
    const root = await ws({ 'app.js': 'x' });
    const server = await startServer(root);
    await writeSession(root, 'alpha', 1);

    const wrongList = await post(server, '/api/sessions', JSON.stringify({}));
    expect(wrongList.status).toBe(405);
    expect(((await wrongList.json()) as { error: { code: string } }).error.code).toBe('METHOD_NOT_ALLOWED');

    const wrongItem = await post(server, '/api/sessions/alpha', JSON.stringify({}));
    expect(wrongItem.status).toBe(405);

    const unknown = await fetch(`${server.url}/api/sessions/alpha/extra`);
    expect(unknown.status).toBe(400);
  });

  it('deleteSession / readSession 直接调用时与 HTTP 行为一致，不触碰会话目录外文件', async () => {
    const root = await ws({ 'app.js': 'x', 'outside.json': '{"version":1}' });
    await writeSession(root, 'alpha', 1);

    await expect(deleteSession(root, '../outside')).rejects.toThrow(/会话名/);
    await expect(fs.access(path.join(root, 'outside.json'))).resolves.toBeUndefined();

    await deleteSession(root, 'alpha');
    expect(await listSessions(root)).toEqual([]);
    await expect(readSession(root, 'alpha')).rejects.toThrow(/会话不存在/);
  });

  it('会话历史组件含刷新 / 列表 / 查看 / 删除 + 二次确认', async () => {
    const source = await readFrontendSource('components/SessionsPanel.tsx');
    const flat = squash(source);
    for (const label of ['刷新', '查看', '删除']) {
      expect(flat, label).toContain(`>${label}</button>`);
    }
    expect(source).toContain('sessions-list');
    expect(source).toContain('Popconfirm');
    expect(source).not.toContain('window.confirm');

    const client = await readFrontendSource('api/client.ts');
    expect(client).toContain("'/api/sessions'");
    expect(client).toContain("\`/api/sessions/\${encodeURIComponent(name)}\`");
    expect(client).toContain("method: 'DELETE'");
  });
});

describe('Web UI · 多 trace 并排对比', () => {
  /** 直接跑前端工程里的纯函数实现，不复制第二套规则。 */
  async function loadCompare() {
    return (await import('../frontend/src/lib/compare')) as unknown as {
      compareTraces: (a: any, b: any) => {
        status: { a: string; b: string; same: boolean };
        finalMessage: { a: string; b: string; same: boolean };
        stepCount: { a: number; b: number; same: boolean };
        stages: { stage: string; a: number; b: number; diff: boolean }[];
        rows: { index: number; a: any; b: any; diff: boolean; reasons: string[] }[];
        diffCount: number;
      };
      compareStep: (a: any, b: any) => { diff: boolean; reasons: string[] };
    };
  }

  function step(index: number, tool: string, stage: string, ok = true) {
    return {
      index,
      stage,
      tool,
      args: { i: index },
      result: ok ? { ok: true, data: { i: index }, text: 'ok' } : { ok: false, error: { code: 'X', message: 'bad' }, text: 'bad' },
    };
  }

  function trace(over: Record<string, unknown> = {}) {
    const steps = [
      step(0, 'list_dir', 'survey'),
      step(1, 'read', 'understand'),
      step(2, 'edit', 'modify'),
      step(3, 'bash', 'verify'),
    ];
    return {
      version: TRACE_VERSION,
      createdAt: '2026-11-28T00:00:00.000Z',
      status: 'completed',
      finalMessage: '验证通过',
      stepCount: steps.length,
      summary: { byStage: { survey: 1, understand: 1, modify: 1, verify: 1 }, byTool: {}, failed: 0 },
      steps,
      ...over,
    };
  }

  it('对比组件含两个输入框、两个文件选择、对比按钮与结果容器', async () => {
    const source = await readFrontendSource('components/ComparePanel.tsx');
    // 动态 id：输入框 compare-a / compare-b，文件框 compare-file-a / compare-file-b 由模板拼出。
    expect(source).toContain('\`compare-${id}\`');
    expect(source).toContain('\`compare-file-${id}\`');
    expect(source).toContain('accept=".json,application/json"');
    expect(squash(source)).toContain('>对比</button>');
    // 对比是纯前端能力：不发任何网络请求。
    expect(source).not.toContain('fetch(');
    expect(source).not.toContain('/api/compare');
  });

  it('两份相同 trace：无差异，status/stepCount/阶段分布全部 same', async () => {
    const api = await loadCompare();
    const result = api.compareTraces(trace(), trace());

    expect(result.status).toEqual({ a: 'completed', b: 'completed', same: true });
    expect(result.finalMessage.same).toBe(true);
    expect(result.stepCount).toEqual({ a: 4, b: 4, same: true });
    expect(result.stages.map((s) => [s.stage, s.a, s.b, s.diff])).toEqual([
      ['modify', 1, 1, false],
      ['survey', 1, 1, false],
      ['understand', 1, 1, false],
      ['verify', 1, 1, false],
    ]);
    expect(result.diffCount).toBe(0);
  });

  it('status / finalMessage / stepCount 差异被逐项标记', async () => {
    const api = await loadCompare();
    const a = trace();
    const b = trace({
      status: 'max_steps',
      finalMessage: '达到 maxSteps=20',
      steps: [step(0, 'list_dir', 'survey'), step(1, 'read', 'understand')],
      stepCount: 2,
      summary: { byStage: { survey: 1, understand: 1 }, byTool: {}, failed: 0 },
    });
    const result = api.compareTraces(a, b);

    expect(result.status).toEqual({ a: 'completed', b: 'max_steps', same: false });
    expect(result.finalMessage.same).toBe(false);
    expect(result.stepCount).toEqual({ a: 4, b: 2, same: false });
    expect(result.stages.filter((s) => s.diff).map((s) => s.stage)).toEqual(['modify', 'verify']);
    // 多出来的两步标记为差异（B 缺该步）。
    expect(result.diffCount).toBe(2);
    expect(result.rows[2].a.tool).toBe('edit');
    expect(result.rows[2].b).toBeNull();
    expect(result.rows[2].reasons.join()).toContain('B 缺该步');
  });

  it('逐步 diff：tool / stage / 成功失败任一不同即高亮，args 差异不算', async () => {
    const api = await loadCompare();
    const base = [step(0, 'list_dir', 'survey'), step(1, 'read', 'understand'), step(2, 'bash', 'verify')];
    const a = trace({ steps: base, stepCount: 3, summary: { byStage: { survey: 1, understand: 1, verify: 1 }, byTool: {}, failed: 0 } });
    const changed = [
      step(0, 'list_dir', 'survey'),
      step(1, 'grep', 'locate'), // tool + stage 不同
      // 注意：args 不同但 tool/stage/ok 相同 → 不算差异
      { ...step(2, 'bash', 'verify'), args: { command: 'node other.js' } },
    ];
    const b = trace({ steps: changed, stepCount: 3, summary: { byStage: { survey: 1, locate: 1, verify: 1 }, byTool: {}, failed: 0 } });
    const result = api.compareTraces(a, b);

    expect(result.rows[0].diff).toBe(false);
    expect(result.rows[1].diff).toBe(true);
    expect(result.rows[1].reasons.join()).toContain('tool');
    expect(result.rows[1].reasons.join()).toContain('stage');
    expect(result.rows[2].diff).toBe(false);
    expect(result.diffCount).toBe(1);

    // 成功/失败不同也算差异。
    const failed = trace({
      steps: [step(0, 'list_dir', 'survey'), step(1, 'read', 'understand', false), step(2, 'bash', 'verify')],
      stepCount: 3,
      summary: { byStage: { survey: 1, understand: 1, verify: 1 }, byTool: {}, failed: 1 },
    });
    const failDiff = api.compareTraces(a, failed);
    expect(failDiff.rows[1].diff).toBe(true);
    expect(failDiff.rows[1].reasons.join()).toContain('结果');
  });

  it('compareStep 对缺步返回差异并说明是哪一侧缺失', async () => {
    const api = await loadCompare();
    const s = step(0, 'read', 'understand');
    expect(api.compareStep(s, s)).toEqual({ diff: false, reasons: [] });
    expect(api.compareStep(s, null).reasons).toContain('B 缺该步');
    expect(api.compareStep(null, s).reasons).toContain('A 缺该步');
  });

  it('对比复用同源校验与同一份步骤卡片：无第二套 schema', async () => {
    const source = await readFrontendSource('components/ComparePanel.tsx');
    const compare = await readFrontendSource('lib/compare.ts');

    // 校验：直接复用回放用的 parseReplayTrace（与内核 assertTrace 同源）。
    expect(source).toContain('parseReplayTrace(left)');
    expect(source).toContain('parseReplayTrace(right)');
    expect(source).not.toContain('JSON.parse(left)');
    // 渲染：两列都用同一个 StepCard 组件，卡片实现仅一份。
    expect(source).toContain('<StepCard step={row.a} />');
    expect(source).toContain('<StepCard step={row.b} />');
    expect(compare).toContain('export function compareTraces');
    expect(compare).toContain('export function compareStep');
    // 非法输入只影响对比区，不改动运行结果与回放结果。
    expect(source).toContain('对比失败：');
    // 文件读取走 FileReader，不上传。
    expect(source).toContain('readAsText(file)');
  });

  it('对比结果可被同源校验接受的 trace 驱动（与后端 parseTrace 同一份数据）', async () => {
    const api = await loadCompare();
    const a = trace();
    const b = trace({ finalMessage: '验证通过（另一份）' });
    // 同一份数据后端也接受。
    expect(parseTrace(JSON.stringify(a))).toEqual(a);
    const result = api.compareTraces(parseTrace(JSON.stringify(a)), parseTrace(JSON.stringify(b)));
    expect(result.stepCount.same).toBe(true);
    expect(result.finalMessage.same).toBe(false);
    expect(result.diffCount).toBe(0);
  });
});

describe('Web UI · 界面规范与文案（前端工程）', () => {
  it('样式按 Vercel/Linear 锚点：中性令牌、小圆角、焦点环，无渐变阴影发光与 pill 徽章', async () => {
    const css =
      (await readFrontendSource('styles/tokens.css')) + (await readFrontendSource('styles/app.css'));
    // 语义令牌齐备（不绑死具体色值：主题与微调由前端专项决定，锚点是中性灰阶）。
    for (const token of ['--bg:', '--surface:', '--border:', '--text:', '--muted:', '--accent:']) {
      expect(css, token).toContain(token);
    }
    expect(css).toContain('--radius: 6px');
    expect(css).toContain('border-radius: var(--radius)');
    expect(css).toContain('outline: 2px solid var(--accent)');
    // 字体栈优先 Inter，靠字重建层次。
    expect(css).toContain('"Inter"');
    expect(css).toContain('font-weight: 600');
    // 典型模板感已排除：无渐变、无发光、无 pill 徽章；阴影只用于浮层。
    for (const banned of ['border-radius: 999px', 'linear-gradient', 'radial-gradient', 'text-shadow']) {
      expect(css, banned).not.toContain(banned);
    }
    for (const selector of shadowSelectors(css)) {
      expect(selector, selector).toMatch(/palette|toast|popup|menu|overlay/i);
    }
  });

  it('九个分区齐备且不用卡片墙', async () => {
    // 分区可以按视图切换渲染，也可同屏排列：只断言八类分区标题在源码里都有实现。
    const all = await readAllFrontendSources();
    for (const label of ['工作区', '编辑器', '任务输入', '运行结果', '宿主事件调试', 'Trace 回放', 'Trace 对比', '会话历史']) {
      expect(all, label).toContain(label);
    }
    // 五阶段顺序仍写在说明里，便于读者对齐工具语义。
    expect(all).toContain('浏览 → 定位 → 理解 → 修改 → 验证');
    expect(all).not.toContain('className="card"');
    expect(all).not.toContain('className="panel"');
    // 九个分区各自的组件存在（布局由 App 决定，组件是稳定契约）。
    for (const name of [
      'WorkspaceBrowser', 'FileEditor', 'TaskPanel', 'RunResult',
      'HostEventsPanel', 'ReplayPanel', 'ComparePanel', 'SessionsPanel', 'PtyTerminal',
    ]) {
      expect(all, name).toContain(name);
    }
  });

  it('结果容器按条件渲染：无数据时只显示空态提示，不预先占位', async () => {
    const run = await readFrontendSource('components/RunResult.tsx');
    const replay = await readFrontendSource('components/ReplayPanel.tsx');
    const compare = await readFrontendSource('components/ComparePanel.tsx');
    // 运行结果：有 payload 才渲染卡片，否则走空态分支（具体空态组件与文案由 UI 决定）。
    expect(run).toContain('payload ? (');
    expect(run).toMatch(/payload \? \([\s\S]*\) : \(/);
    // 回放与对比：解析成功才挂结果区。
    expect(replay).toContain('{trace ? (');
    expect(compare).toContain('{result ? (');
    // 输入类控件始终渲染（首屏可见），不做折叠。
    const task = await readFrontendSource('components/TaskPanel.tsx');
    expect(task).toContain('id="task"');
    const host = await readFrontendSource('components/HostEventsPanel.tsx');
    expect(host).toContain('id="host-events-json"');
  });

  it('文案无营销词、无 emoji、无 AI 自我标榜', async () => {
    const all = await readAllFrontendSources();
    const banned = [
      '赋能', '一站式', '智能化', '体验未来', '引领', '革命性', '卓越', '强大的',
      '轻量', '极致', '优雅', '无缝', '助力', '打造', 'AI 驱动', '智能助手',
      '轻松上手', '一键', '随着技术', '首先', '其次',
    ];
    for (const word of banned) expect(all, word).not.toContain(word);
    expect(all).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });

  it('按钮用动词，错误提示带原因和下一步', async () => {
    const all = await readAllFrontendSources();
    const task = await readFrontendSource('components/TaskPanel.tsx');
    const host = await readFrontendSource('components/HostEventsPanel.tsx');
    const replay = await readFrontendSource('components/ReplayPanel.tsx');
    const compare = await readFrontendSource('components/ComparePanel.tsx');
    const sessions = await readFrontendSource('components/SessionsPanel.tsx');

    expect(squash(task)).toContain('>运行</button>');
    expect(squash(host)).toContain('>解析事件</button>');
    expect(squash(replay)).toContain('>回放</button>');
    expect(squash(compare)).toContain('>对比</button>');
    for (const label of ['刷新', '查看', '删除']) {
      expect(squash(sessions), label).toContain(`>${label}</button>`);
    }
    expect(all).not.toContain('开始体验');
    // 调试区文案直白：说明数据来源与边界，不写引导语。
    expect(host).toContain('只在浏览器内解析，不上传');
    // 错误文案给下一步，不写「出了点问题」。
    expect(all).toContain('取消勾选「实时流式（SSE）」后重试');
    expect(all).toContain('检查服务端是否已退出');
    expect(all).not.toContain('出了点问题');
  });
});

describe('Web UI · 宿主事件调试（前端纯函数）', () => {
  async function loadHostEventApi() {
    return (await import('../frontend/src/lib/hostEvents')) as unknown as {
      parseHostEvents(text: string): Array<Record<string, any>>;
      hostEventSummary(event: Record<string, any>): string;
      hostEventBad(event: Record<string, any>): boolean;
    };
  }

  it('调试组件含输入框、文件框与解析按钮，且不调用 API', async () => {
    const source = await readFrontendSource('components/HostEventsPanel.tsx');
    for (const id of ['host-events-json', 'host-events-file']) {
      expect(source).toContain(`id="${id}"`);
    }
    expect(squash(source)).toContain('>解析事件</button>');
    // 边界：调试区只读本地输入，不发任何请求。
    expect(source).not.toContain('fetch(');
    expect(source).not.toContain('/api/host-events');
    expect(source).not.toContain('innerHTML');
  });

  it('解析合法事件数组：覆盖 task_start / stream / step / task_done', async () => {
    const api = await loadHostEventApi();
    const events = api.parseHostEvents(
      JSON.stringify([
        { type: 'task_start', sessionId: 's1', turn: 1, task: '读文件', maxSteps: 20, tools: ['read'] },
        { type: 'stream', sessionId: 's1', turn: 1, event: { type: 'text', delta: '开始' } },
        { type: 'step', sessionId: 's1', turn: 1, step: { index: 0, tool: 'read', result: { ok: true } } },
        { type: 'task_done', sessionId: 's1', turn: 1, result: { status: 'completed', steps: [{}, {}] } },
      ]),
    );
    expect(events).toHaveLength(4);
    expect(api.hostEventSummary(events[0])).toContain('读文件');
    expect(api.hostEventSummary(events[0])).toContain('工具 1 个');
    expect(api.hostEventSummary(events[1])).toBe('text：开始');
    expect(api.hostEventSummary(events[2])).toBe('#0 read → ok');
    expect(api.hostEventSummary(events[3])).toBe('status=completed；步骤 2 步');
  });

  it('失败事件被标记，失败步摘要带错误码', async () => {
    const api = await loadHostEventApi();
    expect(api.hostEventBad({ type: 'stream', sessionId: 's', turn: 1, event: { type: 'error', message: 'x' } })).toBe(true);
    expect(api.hostEventBad({ type: 'task_done', sessionId: 's', turn: 1, result: { status: 'cancelled', steps: [] } })).toBe(true);
    expect(api.hostEventBad({ type: 'task_done', sessionId: 's', turn: 1, result: { status: 'completed', steps: [] } })).toBe(false);
    expect(
      api.hostEventSummary({
        type: 'step',
        sessionId: 's',
        turn: 1,
        step: { index: 3, tool: 'bash', result: { ok: false, error: { code: 'BASH_SPAWN_FAILED' } } },
      }),
    ).toBe('#3 bash → BASH_SPAWN_FAILED');
  });

  it('非法输入定位到具体条目，不静默降级', async () => {
    const api = await loadHostEventApi();
    expect(() => api.parseHostEvents('{ 不是数组')).toThrow(/事件不是合法 JSON/);
    expect(() => api.parseHostEvents('{"type":"task_start"}')).toThrow(/事件必须是数组/);
    expect(() => api.parseHostEvents('[{"sessionId":"s"}]')).toThrow(/事件 1 缺 type/);
    expect(() => api.parseHostEvents('[{"type":"unknown","sessionId":"s"}]')).toThrow(/事件 1 的 type 不在/);
    expect(() => api.parseHostEvents('[{"type":"task_start","turn":1}]')).toThrow(/事件 1 缺 sessionId/);
    expect(() =>
      api.parseHostEvents('[{"type":"task_start","sessionId":"s","turn":1},{"type":"step","sessionId":"s"}]'),
    ).toThrow(/事件 2 缺 turn/);
  });

  it('调试区只读：不调用 runTask、不触发运行', async () => {
    const lib = await readFrontendSource('lib/hostEvents.ts');
    const panel = await readFrontendSource('components/HostEventsPanel.tsx');
    for (const text of [lib, panel]) {
      expect(text).not.toContain('runTask');
      expect(text).not.toContain('subscribeEvents(');
      expect(text).not.toContain('/api/run');
    }
  });
});

