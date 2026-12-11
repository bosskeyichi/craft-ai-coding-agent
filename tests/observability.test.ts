import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';
import { defaultTools } from '../backend/src/tools/registry';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import {
  FALLBACK_ERROR_CODE,
  createObservability,
  normalizeErrorPayload,
} from '../backend/src/web/observability';

/**
 * 可观测性验收：/api/health 的只读计数（uptime_ms / runs）与错误码统一。
 *
 * 全部走真实 HTTP（fetch 打本机服务），不开浏览器；计数只读，断言不依赖内核实现细节。
 */

const roots: string[] = [];
const servers: WebServer[] = [];

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

/** undici 拒绝一批「不安全端口」；port=0 随机分配可能命中，重试。 */
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

async function openServer(options: Parameters<typeof createWebServer>[0]): Promise<WebServer> {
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

/** 默认可跑通的 demo 服务：四步轨迹，最终 exit code 0。 */
function demoOptions(root: string) {
  return {
    root,
    createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
  };
}

async function health(server: WebServer): Promise<{
  ok: boolean;
  version: number;
  tools: string[];
  uptime_ms: number;
  runs: { total: number; completed: number; max_steps: number; failed: number; running: number };
}> {
  const res = await fetch(`${server.url}/api/health`);
  expect(res.status).toBe(200);
  return (await res.json()) as Awaited<ReturnType<typeof health>>;
}

function post(server: WebServer, path: string, body: string) {
  return fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

/** 最小 SSE 切帧：与前端的规则一致（空行分帧，event:/data: 各一行）。 */
async function readSse(res: Response): Promise<{ event: string; data: Record<string, any> }[]> {
  const body = res.body;
  if (!body) throw new Error('响应没有 body');
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const frames: { event: string; data: Record<string, any> }[] = [];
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

describe('可观测性 · /api/health 初始状态', () => {
  it('新服务的计数全为零，且仍只暴露七工具', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer(demoOptions(root));

    const body = await health(server);
    expect(body.ok).toBe(true);
    expect(body.version).toBe(1);
    expect(body.tools.sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
    expect(body.tools).toHaveLength(defaultTools.length);
    expect(body.runs).toEqual({ total: 0, completed: 0, max_steps: 0, failed: 0, running: 0 });
    expect(typeof body.uptime_ms).toBe('number');
    expect(body.uptime_ms).toBeGreaterThanOrEqual(0);
  });

  it('uptime_ms 来自注入时钟，只增不改业务状态', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    let clock = 1_000;
    const server = await openServer({
      ...demoOptions(root),
      observability: { now: () => clock },
    });

    expect((await health(server)).uptime_ms).toBe(0);
    clock = 4_500;
    expect((await health(server)).uptime_ms).toBe(3_500);
    // uptime 变化不影响其它字段。
    expect((await health(server)).runs.total).toBe(0);
  });

  it('每个服务实例一套计数：互不串味', async () => {
    const rootA = await ws({ 'app.js': 'console.log("hello");\n' });
    const rootB = await ws({ 'app.js': 'console.log("hello");\n' });
    const a = await openServer(demoOptions(rootA));
    const b = await openServer(demoOptions(rootB));

    await post(a, '/api/run', JSON.stringify({ task: '把 hello 改成 hi' }));
    expect((await health(a)).runs.total).toBe(1);
    expect((await health(b)).runs.total).toBe(0);
  });

  it('健康响应不含工作区绝对路径', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer(demoOptions(root));
    const raw = await (await fetch(`${server.url}/api/health`)).text();
    expect(raw).not.toContain(root);
  });
});

describe('可观测性 · 一次性端点计数', () => {
  it('成功运行计入 completed，total 同步递增', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer(demoOptions(root));

    const res = await post(server, '/api/run', JSON.stringify({ task: '把 hello 改成 hi' }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; run: { status: string } };
    expect(body.ok).toBe(true);
    expect(body.run.status).toBe('completed');

    const after = await health(server);
    expect(after.runs).toEqual({ total: 1, completed: 1, max_steps: 0, failed: 0, running: 0 });
  });

  it('max_steps 单独计数，不混入 completed 与 failed', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({
      root,
      maxSteps: 1,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [{ id: 'c1', name: 'list_dir', arguments: { path: '.' } }] },
          { toolCalls: [{ id: 'c2', name: 'list_dir', arguments: { path: '.' } }] },
        ]),
    });

    const res = await post(server, '/api/run', JSON.stringify({ task: '跑满步数' }));
    const body = (await res.json()) as { run: { status: string } };
    expect(body.run.status).toBe('max_steps');

    const after = await health(server);
    expect(after.runs).toEqual({ total: 1, completed: 0, max_steps: 1, failed: 0, running: 0 });
  });

  it('运行期异常计入 failed，接口仍回 500 RUN_FAILED', async () => {
    const root = await ws({ 'app.js': 'x\n' });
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
    const body = (await res.json()) as { ok: false; error: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('RUN_FAILED');
    expect(body.error.message).toContain('模拟模型故障');

    const after = await health(server);
    expect(after.runs).toEqual({ total: 1, completed: 0, max_steps: 0, failed: 1, running: 0 });
  });
});

describe('可观测性 · 流式端点计数', () => {
  it('SSE 成功同样计入 completed，且 done 帧照旧', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer(demoOptions(root));

    const frames = await readSse(await post(server, '/api/run/stream', JSON.stringify({ task: '把 hello 改成 hi' })));
    expect(frames[frames.length - 1].event).toBe('done');

    const after = await health(server);
    expect(after.runs).toEqual({ total: 1, completed: 1, max_steps: 0, failed: 0, running: 0 });
  });

  it('SSE 运行期异常计入 failed，帧序列为 start → error', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({
      root,
      createProvider: () => ({
        name: 'boom',
        async next() {
          throw new Error('模拟模型故障');
        },
      }),
    });

    const frames = await readSse(await post(server, '/api/run/stream', JSON.stringify({ task: '会失败' })));
    expect(frames.map((frame) => frame.event)).toEqual(['start', 'error']);

    const after = await health(server);
    expect(after.runs).toEqual({ total: 1, completed: 0, max_steps: 0, failed: 1, running: 0 });
  });

  it('运行中的任务让 running=1，收工后回到 0', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await openServer({
      root,
      createProvider: () => ({
        name: 'slow',
        async next() {
          await gate;
          return { toolCalls: [], done: true, content: '完成' };
        },
      }),
    });

    const running = post(server, '/api/run', JSON.stringify({ task: '慢任务' }));
    // 轮询直到进入运行态：total=1 且 running=1。
    let observed = await health(server);
    for (let attempt = 0; attempt < 50 && observed.runs.running !== 1; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      observed = await health(server);
    }
    expect(observed.runs).toEqual({ total: 1, completed: 0, max_steps: 0, failed: 0, running: 1 });

    release();
    const res = await running;
    expect(res.status).toBe(200);

    const after = await health(server);
    expect(after.runs).toEqual({ total: 1, completed: 1, max_steps: 0, failed: 0, running: 0 });
  });
});

describe('可观测性 · 错误响应统一带 code', () => {
  it('404 / 405 / 400 / 413 都是 { ok:false, error:{ code, message } }', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer(demoOptions(root));

    const cases: { res: Response; status: number; code: string }[] = [];
    cases.push({ res: await fetch(`${server.url}/api/nope`), status: 404, code: 'NOT_FOUND' });
    cases.push({ res: await fetch(`${server.url}/api/run`), status: 405, code: 'METHOD_NOT_ALLOWED' });
    cases.push({ res: await post(server, '/api/run', '{}'), status: 400, code: 'MISSING_TASK' });
    cases.push({ res: await post(server, '/api/run', '不是 JSON'), status: 400, code: 'INVALID_JSON' });
    cases.push({
      res: await post(server, '/api/run', JSON.stringify({ task: '超限', pad: 'x'.repeat(300 * 1024) })),
      status: 413,
      code: 'BODY_TOO_LARGE',
    });

    for (const item of cases) {
      expect(item.res.status).toBe(item.status);
      const body = (await item.res.json()) as { ok: boolean; error: { code: string; message: string } };
      expect(body.ok).toBe(false);
      expect(typeof body.error.code).toBe('string');
      expect(body.error.code).not.toBe('');
      expect(body.error.code).toBe(item.code);
    }
  });

  it('文件 / 终端 / 会话端点的错误同样带 code', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer(demoOptions(root));

    const traversal = await fetch(`${server.url}/api/files?path=${encodeURIComponent('../..')}`);
    expect(traversal.status).toBe(400);
    expect(((await traversal.json()) as { error: { code: string } }).error.code).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );

    const badTerminal = await post(server, '/api/terminal', '{}');
    expect(badTerminal.status).toBe(400);
    expect(((await badTerminal.json()) as { error: { code: string } }).error.code).not.toBe('');

    const badSession = await fetch(`${server.url}/api/sessions/${encodeURIComponent('../x')}`);
    expect(badSession.status).toBeGreaterThanOrEqual(400);
    expect(((await badSession.json()) as { error: { code: string } }).error.code).not.toBe('');
  });
});

describe('可观测性 · normalizeErrorPayload', () => {
  it('缺 code 或空 code 补 INTERNAL_ERROR，并给出可操作文案', () => {
    expect(normalizeErrorPayload({ ok: false, error: { message: '炸了' } })).toEqual({
      ok: false,
      error: { code: FALLBACK_ERROR_CODE, message: '炸了' },
    });
    expect(normalizeErrorPayload({ ok: false, error: { code: '   ', message: '炸了' } })).toEqual({
      ok: false,
      error: { code: FALLBACK_ERROR_CODE, message: '炸了' },
    });
    expect(normalizeErrorPayload({ ok: false })).toEqual({
      ok: false,
      error: { code: FALLBACK_ERROR_CODE, message: `请求失败：${FALLBACK_ERROR_CODE}` },
    });
  });

  it('保留已有 code，非错误载荷与原始值原样返回', () => {
    expect(normalizeErrorPayload({ ok: false, error: { code: 'NOT_FOUND', message: '未知路径' } })).toEqual({
      ok: false,
      error: { code: 'NOT_FOUND', message: '未知路径' },
    });

    const healthy = { ok: true, version: 1, tools: ['read'] };
    expect(normalizeErrorPayload(healthy)).toBe(healthy);
    expect(normalizeErrorPayload(null)).toBeNull();
    expect(normalizeErrorPayload('boom')).toBe('boom');
    expect(normalizeErrorPayload([1, 2])).toEqual([1, 2]);
  });

  it('createObservability 未 beginRun 时快照全零，计数只增不减', () => {
    const counters = createObservability({ now: () => 0 });
    expect(counters.snapshot()).toEqual({
      uptime_ms: 0,
      runs: { total: 0, completed: 0, max_steps: 0, failed: 0, running: 0 },
    });

    counters.beginRun();
    counters.endRun('completed');
    counters.beginRun();
    counters.failRun();
    const snap = counters.snapshot();
    expect(snap.runs).toEqual({ total: 2, completed: 1, max_steps: 0, failed: 1, running: 0 });

    // 快照是副本：改它不影响内部计数。
    snap.runs.total = 99;
    expect(counters.snapshot().runs.total).toBe(2);
  });
});
