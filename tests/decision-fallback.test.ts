import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../backend/src/llm/openai-provider';

/**
 * 畸形决策 JSON 不得被当成最终答案。
 *
 * 问题记录：模型对本工作区的 hi.html 输出
 *   {"usr/bin/rm": "hi.html", "cwd": ".", "timeout_ms": 120000}
 * 这是个畸形决策（模型想做 rm，却把命令写成了键名）。
 * 旧实现在流式路径把它原样当成「结论」显示，用户既没看到执行，
 * 也看不出哪里错了 —— 表现为「说了但没做」。
 *
 * 另外锁定：纯文本回答必须仍然是回答，不能被误判成格式错误。
 */

function fakeFetch(reply: string, streamsBefore = 1): typeof fetch {
  let n = 0;
  return (async () => {
    n += 1;
    const isStream = n <= streamsBefore;
    const payload = isStream
      ? 'data: ' + JSON.stringify({ choices: [{ delta: { content: reply } }] }) + '\n\ndata: [DONE]\n\n'
      : JSON.stringify({ choices: [{ message: { content: reply } }] });
    return new Response(payload, {
      status: 200,
      headers: { 'content-type': isStream ? 'text/event-stream' : 'application/json' },
    });
  }) as unknown as typeof fetch;
}

async function streamEvents(reply: string, streamsBefore = 1) {
  const provider = new OpenAICompatibleProvider({
    apiKey: 'x', baseUrl: 'http://fake', model: 'm', fetchImpl: fakeFetch(reply, streamsBefore),
  });
  const events: {
    type: string;
    delta?: string;
    message?: string;
    response?: { content?: string };
    call?: { name: string; arguments: Record<string, unknown> };
  }[] = [];
  for await (const e of provider.stream({
    system: 's', messages: [{ role: 'user', content: 'q' }], step: 1, tools: [],
  } as never) as AsyncGenerator<never>) {
    events.push(e as never);
  }
  return events;
}

describe('畸形决策 JSON 不能被当成结论', () => {
  it('无法推断的畸形决策：报错而不是伪装成结论', async () => {
    const events = await streamEvents('{"foo": "bar", "baz": 1}');
    const visible = events.filter((e) => e.type === 'text').map((e) => e.delta ?? '').join('');
    // 绝不能让畸形 JSON 出现在用户看到的文本里。
    expect(visible).not.toContain('"foo"');
    // 必须明确报错，而不是一个空 done。
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(events.find((e) => e.type === 'error')?.message).toContain('合法的决策 JSON');
  });

  it('「把命令写成键名」的畸形决策会被还原成 bash，而不是当成失败', async () => {
    /*
     * 实测的真实形态：模型想删 hi.html，却输出
     *   {"usr/bin/rm": "hi.html", "cwd": ".", "timeout_ms": 120000}
     * 意图明确，应当还原成 bash 命令真正执行。
     */
    const events = await streamEvents('{"usr/bin/rm": "hi.html", "cwd": ".", "timeout_ms": 120000}');
    const call = events.find((e) => e.type === 'tool_call')?.call;
    expect(call?.name).toBe('bash');
    expect(call?.arguments).toEqual({ command: 'rm hi.html' });
    // 不能把原始 JSON 当答案发给用户。
    const visible = events.filter((e) => e.type === 'text').map((e) => e.delta ?? '').join('');
    expect(visible).not.toContain('usr/bin/rm');
  });

  it('首轮畸形但重试后正确：要能恢复成真实工具调用', async () => {
    const events = await streamEvents('{"tool":"bash","arguments":{"command":"rm hi.html"}}', 2);
    expect(events.some((e) => e.type === 'tool_call')).toBe(true);
  });

  it('正常收工决策：content 原样交给用户', async () => {
    const events = await streamEvents('{"done":true,"content":"已经删除了 hi.html"}');
    expect(events.find((e) => e.type === 'done')?.response?.content).toBe('已经删除了 hi.html');
  });

  it('纯文本回答不能被误判成格式错误', async () => {
    const events = await streamEvents('这是一个普通的文字回答，没有 JSON。');
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const visible = events.filter((e) => e.type === 'text').map((e) => e.delta ?? '').join('');
    expect(visible).toContain('普通的文字回答');
  });
});
