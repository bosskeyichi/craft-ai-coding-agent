import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../backend/src/llm/openai-provider';
import type { LLMRequest } from '../backend/src/llm/provider';

const baseRequest: LLMRequest = {
  system: 'SYS',
  messages: [{ role: 'user', content: 'task' }],
  tools: [
    {
      name: 'read',
      stage: 'understand',
      description: '读文件',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '路径' } },
        required: ['path'],
      },
    },
  ],
  step: 0,
};

function fakeFetch(content: string, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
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

describe('OpenAICompatibleProvider', () => {
  it('把系统提示、工具 schema 和用户消息发给 chat/completions', async () => {
    const { impl, calls } = fakeFetch('{"tool":"read","arguments":{"path":"a.txt"}}');
    const res = await provider(impl).next(baseRequest);

    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe('read');
    expect(res.toolCalls[0].arguments).toEqual({ path: 'a.txt' });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://example.test/v1/chat/completions');
    const body = JSON.parse(String(calls[0].init.body)) as {
      model: string;
      messages: { role: string; content: string }[];
      response_format?: { type: string };
    };
    expect(body.model).toBe('test-model');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('"tool"');
    expect(body.messages[0].content).toContain('read');
    expect(body.messages[1]).toEqual({ role: 'user', content: 'task' });
  });

  it('解析 done 响应', async () => {
    const { impl } = fakeFetch('{"done":true,"content":"完成"}');
    const res = await provider(impl).next(baseRequest);
    expect(res.done).toBe(true);
    expect(res.content).toBe('完成');
    expect(res.toolCalls).toEqual([]);
  });

  it('兼容 markdown 代码块包裹的 JSON', async () => {
    const { impl } = fakeFetch('```json\n{"tool":"glob","arguments":{"pattern":"*.ts"}}\n```');
    const res = await provider(impl).next(baseRequest);
    expect(res.toolCalls[0].name).toBe('glob');
    expect(res.toolCalls[0].arguments).toEqual({ pattern: '*.ts' });
  });

  it('把 tool 消息序列化为 user 角色并带工具名', async () => {
    const { impl, calls } = fakeFetch('{"done":true,"content":"ok"}');
    await provider(impl).next({
      ...baseRequest,
      messages: [
        { role: 'user', content: 'task' },
        { role: 'tool', content: '[read] ok', name: 'read' },
      ],
    });
    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: { role: string; content: string }[];
    };
    expect(body.messages[2]).toEqual({ role: 'user', content: '[工具结果 read]\n[read] ok' });
  });

  it('HTTP 非 2xx 时抛出带状态码的错误', async () => {
    const { impl } = fakeFetch('bad', 401);
    await expect(provider(impl).next(baseRequest)).rejects.toThrow(/401/);
  });

  it('非 JSON 内容按最终消息处理', async () => {
    const { impl } = fakeFetch('直接回答');
    const res = await provider(impl).next(baseRequest);
    expect(res.done).toBe(true);
    expect(res.content).toBe('直接回答');
  });
});
