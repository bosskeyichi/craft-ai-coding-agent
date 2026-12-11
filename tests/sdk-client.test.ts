import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import { createWebServer } from '../backend/src/web/server';
import type { WebServer, WebServerOptions, SsePayload, WebRunPayload } from '../backend/src/web/server';
import { writeSessionFile, createSession, appendTurn, makeTurnRecord } from '../backend/src/session-store';
import {
  HttpClientError,
  createHttpClient,
  parseSseFrames,
} from '../backend/src/sdk/client';
import type { HttpClient } from '../backend/src/sdk/client';
import fs from 'node:fs/promises';
import path from 'node:path';

const roots: string[] = [];
const servers: WebServer[] = [];
const clients: HttpClient[] = [];

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

afterEach(async () => {
  while (clients.length > 0) clients.pop()?.close();
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

/** undici 会拒绝一批「不安全端口」；port=0 随机分配时可能命中，需重试。 */
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

async function openServer(options: WebServerOptions): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer(options);
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('未能分配可访问端口');
}

async function openClient(options: WebServerOptions): Promise<{ server: WebServer; client: HttpClient }> {
  const server = await openServer(options);
  const client = createHttpClient({ baseUrl: server.url });
  clients.push(client);
  return { server, client };
}

/** demo Provider：read → edit → bash，四步收工。 */
function demoOptions(root: string, extra: Partial<WebServerOptions> = {}): WebServerOptions {
  return {
    root,
    createProvider: () =>
      new DemoProvider({ target: 'hello.js', find: 'hello', replace: 'hi' }),
    ...extra,
  };
}

describe('SDK · parseSseFrames 切帧', () => {
  it('切开多帧并保留残帧', () => {
    const buffer =
      'event: start\ndata: {"type":"start","task":"t","maxSteps":20,"tools":["read"]}\n\n' +
      'event: text\ndata: {"type":"text","delta":"你"}\n\n' +
      'event: text\ndata: {"type":"text","del';
    const { frames, rest } = parseSseFrames(buffer);

    expect(frames).toHaveLength(2);
    expect(frames[0].event).toBe('start');
    expect(frames[0].data).toMatchObject({ type: 'start', task: 't' });
    expect(frames[1]).toMatchObject({ event: 'text', data: { delta: '你' } });
    expect(rest).toBe('event: text\ndata: {"type":"text","del');
  });

  it('空 data 行与无帧名的帧按默认处理', () => {
    const { frames, rest } = parseSseFrames('event: text\ndata:\n\ndata: {"type":"text","delta":"x"}\n\n');
    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe('message');
    expect(rest).toBe('');
  });

  it('没有空行时全部留在 rest，不抛错', () => {
    const { frames, rest } = parseSseFrames('event: text\ndata: {"type":"text","delta":"x"}');
    expect(frames).toEqual([]);
    expect(rest).toContain('event: text');
  });

  it('多帧一次到达时按到达顺序全部解析', () => {
    const frames = ['start', 'text', 'tool_call', 'step', 'done']
      .map((name) => `event: ${name}\ndata: {"type":"${name}"}\n\n`)
      .join('');
    expect(parseSseFrames(frames).frames.map((frame) => frame.event)).toEqual([
      'start',
      'text',
      'tool_call',
      'step',
      'done',
    ]);
  });
});

describe('SDK · health 与 run', () => {
  it('health 返回七工具与版本', async () => {
    const root = await ws({ 'hello.js': 'console.log("hello");\n' });
    const { client } = await openClient(demoOptions(root));

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.version).toBe(1);
    expect([...health.tools].sort()).toEqual([
      'bash',
      'edit',
      'glob',
      'grep',
      'list_dir',
      'read',
      'write',
    ]);
    expect(health.tools).toHaveLength(defaultTools.length);
  });

  it('run 的载荷与直接 POST /api/run 完全一致', async () => {
    // demo 会真的改文件，两条路径必须各用一份工作区，否则第二次找不到 hello。
    const sdkRoot = await ws({ 'hello.js': 'console.log("hello");\n' });
    const httpRoot = await ws({ 'hello.js': 'console.log("hello");\n' });
    const { client } = await openClient(demoOptions(sdkRoot));
    const httpServer = await openServer(demoOptions(httpRoot));

    const viaSdk = await client.run('把 hello 改成 hi');

    const raw = await fetch(`${httpServer.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '把 hello 改成 hi' }),
    });
    const viaHttp = ((await raw.json()) as { run: WebRunPayload }).run;

    expect(viaSdk.status).toBe('completed');
    expect(viaSdk.finalMessage).toBe(viaHttp.finalMessage);
    expect(viaSdk.verification).toEqual(viaHttp.verification);
    expect(viaSdk.verification?.exit_code).toBe(0);
    // trace 时间戳来自运行时刻，比对结构而不比对整串
    expect(viaSdk.trace.stepCount).toBe(viaHttp.trace.stepCount);
    expect(viaSdk.trace.steps.map((step) => step.tool)).toEqual(
      viaHttp.trace.steps.map((step) => step.tool),
    );
  });

  it('maxSteps 透传：步数用尽时返回 max_steps', async () => {
    const root = await ws({ 'hello.js': 'console.log("hello");\n' });
    const { client } = await openClient(demoOptions(root));

    const run = await client.run('把 hello 改成 hi', { maxSteps: 2 });
    expect(run.status).toBe('max_steps');
    expect(run.trace.stepCount).toBe(2);
  });

  it('空任务在本地就拒绝，不发请求', async () => {
    const root = await ws();
    const { server, client } = await openClient(demoOptions(root));
    let hit = 0;
    server.server.on('request', () => {
      hit += 1;
    });

    await expect(client.run('   ')).rejects.toSatisfy(
      (error: unknown) => error instanceof HttpClientError && error.code === 'EMPTY_TASK',
    );
    expect(hit).toBe(0);
  });
});

describe('SDK · stream', () => {
  it('帧顺序为 start → text/tool_call/step → done，返回 done 的 run', async () => {
    const root = await ws({ 'hello.js': 'console.log("hello");\n' });
    const { client } = await openClient(demoOptions(root));

    const seen: SsePayload[] = [];
    const { run, events } = await client.stream('把 hello 改成 hi', {
      onEvent: (payload) => seen.push(payload),
    });

    const names = events.map((payload) => payload.type);
    expect(names[0]).toBe('start');
    expect(names[names.length - 1]).toBe('done');
    expect(names).toContain('text');
    expect(names).toContain('tool_call');
    expect(names).toContain('step');
    expect(names.indexOf('start')).toBeLessThan(names.indexOf('step'));
    expect(names.lastIndexOf('step')).toBeLessThan(names.indexOf('done'));

    // onEvent 与 events 一一对应
    expect(seen.map((payload) => payload.type)).toEqual(names);

    const start = events[0] as { type: 'start'; task: string; maxSteps: number; tools: string[] };
    expect(start.task).toBe('把 hello 改成 hi');
    expect(start.tools).toHaveLength(7);

    const stepPayloads = events.filter((payload) => payload.type === 'step') as Array<{
      type: 'step';
      step: { index: number; tool: string };
    }>;
    expect(stepPayloads.map((payload) => payload.step.tool)).toEqual(['list_dir', 'read', 'edit', 'bash']);

    expect(run.status).toBe('completed');
    expect(run.verification?.exit_code).toBe(0);
    expect(run.trace.stepCount).toBe(4);
  });

  it('text 增量拼接后等于 finalMessage（与前端渲染一致）', async () => {
    const root = await ws({ 'hello.js': 'console.log("hello");\n' });
    const { client } = await openClient(demoOptions(root));

    const { run, events } = await client.stream('把 hello 改成 hi');
    const text = events
      .filter((payload) => payload.type === 'text')
      .map((payload) => (payload as { delta: string }).delta)
      .join('');
    expect(text).toBe(run.finalMessage);
    expect(text).toContain('验证通过');
  });

  it('无 stream() 的 Provider 也能流式（回退 next()）', async () => {
    // 每步读不同文件：避免命中死循环收敛（同参数重复调用 / 连续无进展），
    // 从而仍能验证「无 stream() 的 Provider 跑满 maxSteps 并逐步推送 step 帧」这条既有语义。
    // 断言语义不变，只调整 fixture 让循环真正能跑到上限。
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1) files['f' + i + '.txt'] = 'content-' + i + '\n';
    const root = await ws(files);
    let index = 0;
    const { client } = await openClient({
      root,
      createProvider: () => ({
        name: 'no-stream',
        async next() {
          const file = 'f' + index + '.txt';
          index += 1;
          return { toolCalls: [callTool('read', { path: file })], content: '读一下' };
        },
      }),
    });

    const { run, events } = await client.stream('读文件');
    expect(run.status).toBe('max_steps');
    expect(events.filter((payload) => payload.type === 'step')).toHaveLength(20);
  });

  it('运行期错误走 error 帧并抛 RUN_FAILED，不出 done', async () => {
    const root = await ws();
    const { client } = await openClient({
      root,
      createProvider: () => ({
        name: 'broken',
        async next() {
          throw new Error('网关 502');
        },
      }),
    });

    const collected: SsePayload[] = [];
    await expect(
      client.stream('会失败', { onEvent: (payload) => collected.push(payload) }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof HttpClientError &&
        error.code === 'RUN_FAILED' &&
        error.message.includes('网关 502'),
    );
    expect(collected.some((payload) => payload.type === 'error')).toBe(true);
    expect(collected.some((payload) => payload.type === 'done')).toBe(false);
  });
});

describe('SDK · 错误映射', () => {
  it('缺 task 的前置 400 转成 HttpClientError，保留服务端错误码', async () => {
    const root = await ws();
    const { server, client } = await openClient(demoOptions(root));

    // 绕过本地校验，直接打服务端
    const res = await fetch(`${server.url}/api/run/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('MISSING_TASK');

    const health = await client.health();
    expect(health.ok).toBe(true);
  });

  it('超大请求体 413 与非法 JSON 400 都能被 SDK 识别（直接构造响应）', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: false, error: { code: 'BODY_TOO_LARGE', message: '请求体超过上限' } }), {
        status: 413,
        headers: { 'content-type': 'application/json' },
      });
    const client = createHttpClient({ baseUrl: 'http://127.0.0.1:1', fetch: fakeFetch });
    clients.push(client);

    await expect(client.run('任务')).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof HttpClientError &&
        error.status === 413 &&
        error.code === 'BODY_TOO_LARGE' &&
        error.message === '请求体超过上限',
    );

    const badJsonFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: false, error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    const second = createHttpClient({ baseUrl: 'http://127.0.0.1:1', fetch: badJsonFetch });
    clients.push(second);
    await expect(second.stream('任务')).rejects.toSatisfy(
      (error: unknown) => error instanceof HttpClientError && error.code === 'INVALID_JSON',
    );
  });

  it('非 2xx 且响应不是 JSON 时回退 HTTP_<status>', async () => {
    const fakeFetch: typeof fetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
    const client = createHttpClient({ baseUrl: 'http://127.0.0.1:1', fetch: fakeFetch });
    clients.push(client);

    await expect(client.health()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof HttpClientError && error.status === 502 && error.code === 'HTTP_502',
    );
  });

  it('连不上服务时抛 NETWORK_ERROR', async () => {
    const client = createHttpClient({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 2000 });
    clients.push(client);
    await expect(client.health()).rejects.toSatisfy(
      (error: unknown) => error instanceof HttpClientError && error.code === 'NETWORK_ERROR',
    );
  });

  it('外部 signal 取消时抛 HTTP_CLIENT_ABORTED，已收帧仍保留', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    // Provider 慢一点，保证取消发生在运行中，而不是流已经整个缓冲完。
    const { client } = await openClient({
      root,
      createProvider: () => ({
        name: 'slow',
        async next() {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { toolCalls: [], done: true, content: '完成' };
        },
      }),
    });

    const controller = new AbortController();
    const collected: SsePayload[] = [];
    const running = client.stream('慢任务', {
      signal: controller.signal,
      onEvent: (payload) => {
        collected.push(payload);
        // start 一到就取消：此时服务端还在等 Provider 返回。
        if (payload.type === 'start') controller.abort();
      },
    });

    await expect(running).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof HttpClientError && error.code === 'HTTP_CLIENT_ABORTED',
    );
    expect(collected.length).toBeGreaterThan(0);
  });

  it('close() 幂等，且中断在途请求', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const server = await openServer({
      root,
      createProvider: () => ({
        name: 'slow',
        async next() {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { toolCalls: [], done: true, content: '完成' };
        },
      }),
    });
    const client = createHttpClient({ baseUrl: server.url });
    clients.push(client);

    const running = client.stream('慢任务', {
      onEvent: (payload) => {
        if (payload.type === 'start') client.close();
      },
    });
    await expect(running).rejects.toBeInstanceOf(HttpClientError);
    expect(() => client.close()).not.toThrow();
  });

  it('SSE 连接结束但没有 done 时抛 STREAM_INCOMPLETE', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response('event: start\ndata: {"type":"start","task":"t","maxSteps":1,"tools":[]}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const client = createHttpClient({ baseUrl: 'http://127.0.0.1:1', fetch: fakeFetch });
    clients.push(client);

    await expect(client.stream('任务')).rejects.toSatisfy(
      (error: unknown) => error instanceof HttpClientError && error.code === 'STREAM_INCOMPLETE',
    );
  });
});

describe('SDK · sessions', () => {
  it('list / read / delete 走真实 HTTP 端点', async () => {
    const root = await ws();
    let record = createSession('2026-11-28T00:00:00.000Z');
    record = appendTurn(
      record,
      makeTurnRecord(1, '会话任务', 'completed', 2, '完成', '2026-11-28T00:00:00.000Z'),
      '2026-11-28T00:00:00.000Z',
    );
    await writeSessionFile(path.join(root, '.sessions', 'demo.json'), record);

    const { client } = await openClient(demoOptions(root));

    const list = await client.sessions.list();
    expect(list.map((item) => item.name)).toEqual(['demo']);
    expect(list[0].turnCount).toBe(1);

    const session = await client.sessions.read('demo');
    expect(session.turns[0].task).toBe('会话任务');

    expect(await client.sessions.delete('demo')).toBe('demo');
    expect(await client.sessions.list()).toEqual([]);
  });

  it('读回不存在的会话 → SESSION_NOT_FOUND（status 404 透传）', async () => {
    const root = await ws();
    const { client } = await openClient(demoOptions(root));

    await expect(client.sessions.read('missing')).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof HttpClientError &&
        error.status === 404 &&
        error.code === 'SESSION_NOT_FOUND',
    );
  });

  it('会话名做 URL 编码，非法空名本地拒绝', async () => {
    const root = await ws();
    const { client } = await openClient(demoOptions(root));

    await expect(client.sessions.read('  ')).rejects.toSatisfy(
      (error: unknown) => error instanceof HttpClientError && error.code === 'INVALID_SESSION_NAME',
    );
    await expect(client.sessions.read('a b/c')).rejects.toSatisfy(
      (error: unknown) => error instanceof HttpClientError,
    );
  });
});

describe('SDK · 边界', () => {
  it('createHttpClient 校验 baseUrl 与 fetch 注入', () => {
    expect(() => createHttpClient({ baseUrl: '  ' })).toThrow(/baseUrl 必须是非空字符串/);
    expect(() => createHttpClient({ baseUrl: 'http://x', fetch: 1 as unknown as typeof fetch })).toThrow(
      /需要 options 对象|fetch/,
    );
  });

  it('末尾斜杠被去掉，不会拼出双斜杠路径', async () => {
    const root = await ws({ 'hello.js': 'console.log("hello");\n' });
    const { server } = await openClient(demoOptions(root));
    const client = createHttpClient({ baseUrl: `${server.url}` + '/' });
    clients.push(client);

    expect(client.baseUrl).toBe(server.url);
    const health = await client.health();
    expect(health.ok).toBe(true);
  });

  it('源码不读环境变量，只请求已知路径', async () => {
    const source = await fs.readFile(
      path.resolve(import.meta.dirname, '../backend/src/sdk/client.ts'),
      'utf8',
    );
    expect(source).not.toContain('process.env');
    expect(source).not.toContain('node:http');
    expect(source).not.toContain('node:https');
    expect(source).not.toContain('/api/sessions/:');
    expect(source).toContain("'/api/health'");
    expect(source).toContain("'/api/run'");
    expect(source).toContain('/api/run/stream');
    expect(source).toContain("'/api/sessions'");
  });
});
