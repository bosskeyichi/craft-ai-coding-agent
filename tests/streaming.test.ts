import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import { OpenAICompatibleProvider } from '../backend/src/llm/openai-provider';
import { parseCliArgs } from '../backend/src/cli';
import type { LLMProvider, LLMRequest, LLMResponse, StreamEvent } from '../backend/src/llm/provider';
import { collectStream, splitText, streamOf } from '../backend/src/llm/streaming';

const roots: string[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

function baseRequest(): LLMRequest {
  return {
    system: 'SYS',
    messages: [{ role: 'user', content: 'task' }],
    tools: [],
    step: 0,
  };
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const list: StreamEvent[] = [];
  for await (const event of events) list.push(event);
  return list;
}

/** 只实现 next() 的第三方 Provider：用于验证向后兼容回退。 */
function legacyProvider(response: LLMResponse): LLMProvider & { nextCalls: number } {
  const provider = {
    name: 'legacy',
    nextCalls: 0,
    async next(): Promise<LLMResponse> {
      provider.nextCalls += 1;
      return response;
    },
  };
  return provider;
}

describe('增量流式输出 · 事件序列', () => {
  it('文本先以多个增量发出，随后 tool_call，最后 done', async () => {
    const content = '正在读取目标文件内容';
    const call = callTool('read', { path: 'a.txt' });
    const provider = new ScriptedProvider([{ content, toolCalls: [call] }]);

    const events = await collect(provider.stream!(baseRequest()));
    const types = events.map((event) => event.type);

    expect(types[types.length - 1]).toBe('done');
    expect(types).toContain('tool_call');

    const texts = events.filter(
      (event): event is Extract<StreamEvent, { type: 'text' }> => event.type === 'text',
    );
    // 必须是真正的增量：多于一块，且拼回去与原文逐字一致。
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.map((event) => event.delta).join('')).toBe(content);

    const firstToolCall = types.indexOf('tool_call');
    expect(firstToolCall).toBeGreaterThan(types.lastIndexOf('text'));

    const done = events[types.length - 1] as Extract<StreamEvent, { type: 'done' }>;
    expect(done.response.toolCalls).toHaveLength(1);
    expect(done.response.toolCalls[0].name).toBe('read');
  });

  it('splitText 切块后拼接无损', () => {
    const text = 'abcdefghijklmnopqrstuvwxyz0123456789';
    expect(splitText(text, 4).join('')).toBe(text);
    expect(splitText(text, 4)).toHaveLength(9);
    expect(splitText('', 4)).toEqual([]);
  });
});

describe('增量流式输出 · 与非流式兼容', () => {
  it('collectStream(streamOf(p)) 与 p.next() 结果一致', async () => {
    const response: LLMResponse = {
      content: '准备调用工具',
      toolCalls: [callTool('glob', { pattern: '*.ts' })],
    };
    const streaming = new ScriptedProvider([response]);
    const nonStreaming = new ScriptedProvider([response]);

    const fromStream = await collectStream(streamOf(streaming, baseRequest()));
    const fromNext = await nonStreaming.next(baseRequest());

    expect(fromStream).toEqual(fromNext);
  });

  it('只实现 next() 的 Provider 自动回退，行为不变', async () => {
    const response: LLMResponse = { toolCalls: [], content: '直接回答', done: true };
    const provider = legacyProvider(response);

    const events = await collect(streamOf(provider, baseRequest()));
    expect(provider.nextCalls).toBe(1);
    expect(events.map((event) => event.type)).toEqual(['text', 'done']);
    expect(await collectStream(streamOf(provider, baseRequest()))).toEqual(response);
  });

  it('不传 onEvent 时 runAgent 仍走非流式 next()', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [], done: true, content: '完成' },
    ]);

    const run = await runAgent({ provider, tools: defaultTools, root, task: '读取' });
    expect(run.status).toBe('completed');
    expect(run.finalMessage).toBe('完成');
    expect(run.steps).toHaveLength(1);
  });
});

describe('增量流式输出 · 循环收工', () => {
  it('runAgent({ onEvent }) 实时收到增量，并以 done 收工', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })], content: '先读文件' },
      { toolCalls: [], done: true, content: '读取完成，收工' },
    ]);
    const events: StreamEvent[] = [];

    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '读取 a.txt',
      onEvent: (event) => events.push(event),
    });

    expect(run.status).toBe('completed');
    expect(run.finalMessage).toBe('读取完成，收工');
    expect(run.steps.map((step) => step.tool)).toEqual(['read']);

    const doneEvents = events.filter(
      (event): event is Extract<StreamEvent, { type: 'done' }> => event.type === 'done',
    );
    // 两步各一个 done：第一次是工具调用决策，第二次是收工。
    expect(doneEvents).toHaveLength(2);
    expect(doneEvents[1].response.done).toBe(true);
    expect(doneEvents[1].response.content).toBe('读取完成，收工');

    const toolCalls = events.filter(
      (event): event is Extract<StreamEvent, { type: 'tool_call' }> => event.type === 'tool_call',
    );
    expect(toolCalls.map((event) => event.call.name)).toEqual(['read']);
    expect(events.filter((event) => event.type === 'text').length).toBeGreaterThan(0);
  });

  it('流式路径与非流式路径产生相同的 AgentStep 轨迹', async () => {
    const root = await ws({ 'a.txt': 'x\n' });
    const buildScript = () => [
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [], done: true as const, content: '完成' },
    ];

    const streamed = await runAgent({
      provider: new ScriptedProvider(buildScript()),
      tools: defaultTools,
      root,
      task: '读取',
      onEvent: () => {},
    });
    const plain = await runAgent({
      provider: new ScriptedProvider(buildScript()),
      tools: defaultTools,
      root,
      task: '读取',
    });

    expect(streamed.status).toBe(plain.status);
    expect(streamed.steps.map((step) => step.tool)).toEqual(plain.steps.map((step) => step.tool));
    expect(streamed.steps.map((step) => step.result.ok)).toEqual(plain.steps.map((step) => step.result.ok));
    expect(streamed.messages.map((message) => message.role)).toEqual(plain.messages.map((message) => message.role));
  });
});

describe('增量流式输出 · OpenAI 兼容 Provider', () => {
  function sseFetch(chunks: string[], contentType = 'text/event-stream') {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': contentType } });
    }) as typeof fetch;
    return { impl, calls };
  }

  function provider(impl: typeof fetch): OpenAICompatibleProvider {
    return new OpenAICompatibleProvider({
      apiKey: 'test-key',
      model: 'test-model',
      baseUrl: 'https://example.test/v1',
      fetchImpl: impl,
      jsonMode: true,
    });
  }

  it('逐行解析 SSE delta 并复用 JSON 协议给出工具调用（协议 JSON 不作为可见文本）', async () => {
    const parts = ['{"tool":"read","arguments":', '{"path":"a.txt"}}'];
    const sse = parts
      .map((part) => `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`)
      .join('');
    const { impl, calls } = sseFetch([sse, 'data: [DONE]\n\n']);

    const events = await collect(provider(impl).stream(baseRequest()));
    const texts = events
      .filter((event): event is Extract<StreamEvent, { type: 'text' }> => event.type === 'text')
      .map((event) => event.delta);

    // 决策协议要求模型只输出一个 JSON 对象；它不是给用户看的回答，
    // 因此增量不得作为可见文本下发，否则对话里会出现 {"tool":"list_dir",...} 原始决策。
    expect(texts).toEqual([]);

    const types = events.map((event) => event.type);
    expect(types[types.length - 1]).toBe('done');
    const done = events[types.length - 1] as Extract<StreamEvent, { type: 'done' }>;
    expect(done.response.toolCalls[0].name).toBe('read');
    expect(done.response.toolCalls[0].arguments).toEqual({ path: 'a.txt' });

    const body = JSON.parse(String(calls[0].init.body)) as { stream?: boolean };
    expect(body.stream).toBe(true);
  });

  it('done 决策的回答以可见文本下发，用户能看到结论而不是过程', async () => {
    const answer = '已把 a.txt 里的 hello 改成 hi，并用 node 验证 exit_code=0。';
    const payload = JSON.stringify({ done: true, content: answer });
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\ndata: [DONE]\n\n`;
    const { impl } = sseFetch([sse]);

    const events = await collect(provider(impl).stream(baseRequest()));
    const done = events[events.length - 1] as Extract<StreamEvent, { type: 'done' }>;
    // 协议 JSON 本身不上屏，但解析后的回答必须完整交给前端。
    expect(done.response.done).toBe(true);
    expect(done.response.content).toBe(answer);
  });

  it('网关返回普通 JSON 时回退为一次性事件序列', async () => {
    const payload = JSON.stringify({
      choices: [{ message: { content: '{"done":true,"content":"完成"}' } }],
    });
    const { impl, calls } = sseFetch([payload], 'application/json');

    const response = await collectStream(provider(impl).stream(baseRequest()));
    expect(response.done).toBe(true);
    expect(response.content).toBe('完成');
    const body = JSON.parse(String(calls[0].init.body)) as { stream?: boolean };
    expect(body.stream).toBe(true);
  });

  it('HTTP 错误以 error 事件报告，不抛未捕获异常以外的东西', async () => {
    const impl = (async () =>
      new Response('bad', { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const events = await collect(provider(impl).stream(baseRequest()));
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
    await expect(collectStream(provider(impl).stream(baseRequest()))).rejects.toThrow(/401/);
  });
});

describe('增量流式输出 · CLI 参数', () => {
  it('默认流式，--no-stream 关闭', () => {
    expect(
      parseCliArgs(['--task', 'x', '--target', 'a.txt', '--find', 'a', '--replace', 'b']).stream,
    ).toBe(true);
    expect(
      parseCliArgs(['--task', 'x', '--target', 'a.txt', '--find', 'a', '--replace', 'b', '--no-stream'])
        .stream,
    ).toBe(false);
  });
});
