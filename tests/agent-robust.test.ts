import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { SYSTEM_PROMPT } from '../backend/src/agent/policy';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import { OpenAICompatibleProvider } from '../backend/src/llm/openai-provider';
import type { LLMRequest } from '../backend/src/llm/provider';
import {
  buildDecisionSummary,
  buildRepeatStopHint,
  buildStrictRetryHint,
  detectRepeatedEdit,
  editFingerprint,
  extractCandidate,
  needsStrictRetry,
  parseDecision,
  repairJson,
} from '../backend/src/index';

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

describe('稳定性① 系统提示强化', () => {
  it('系统提示含严格 JSON schema、done 条件与禁止多余 edit', () => {
    expect(SYSTEM_PROMPT).toContain('决策输出格式');
    expect(SYSTEM_PROMPT).toContain('done 条件');
    expect(SYSTEM_PROMPT).toContain('禁止多余 edit');
    expect(SYSTEM_PROMPT).toContain('JSON Schema');
    expect(SYSTEM_PROMPT).toContain('exit_code = 0');
  });

  it('OpenAI 协议提示含工具 schema 约束与 2 次 edit 收敛', async () => {
    let seenSystem = '';
    const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: { role: string; content: string }[] };
      seenSystem = body.messages[0]?.content ?? '';
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"done":true,"content":"ok"}' } }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const request: LLMRequest = {
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: 'task' }],
      tools: [{ name: 'edit', stage: 'modify', description: '编辑', parameters: { type: 'object', properties: { path: { type: 'string', description: 'p' } } } }],
      step: 0,
    };
    await new OpenAICompatibleProvider({ apiKey: 'k', fetchImpl: impl }).next(request);
    expect(seenSystem).toContain('输出协议');
    expect(seenSystem).toContain('参数 JSON Schema');
    expect(seenSystem).toContain('edit 已达 2 次');
    expect(seenSystem).toContain('严禁输出半截 JSON');
  });
});

describe('稳定性② 无效/半 JSON 容错', () => {
  it('缺右花括号的半 JSON 能修复成工具决策', () => {
    const raw = '{"tool":"read","arguments":{"path":"a.txt"}';
    const result = parseDecision(raw);
    expect(result.repaired).toBe(true);
    expect(result.decision).toMatchObject({ kind: 'tool', tool: 'read', arguments: { path: 'a.txt' } });
  });

  it('单引号键与尾逗号按特征保守修复', () => {
    expect(parseDecision("{'tool':'read','arguments':{'path':'a.txt',}}").decision).toMatchObject({
      kind: 'tool', tool: 'read', arguments: { path: 'a.txt' },
    });
  });

  it('代码块包裹的 JSON 仍被抽取', () => {
    const raw = '```json\n{"tool":"glob","arguments":{"pattern":"*.ts"}}\n```';
    expect(extractCandidate(raw)).toContain('glob');
    expect(parseDecision(raw).decision).toMatchObject({ kind: 'tool', tool: 'glob' });
  });

  it('纯文本/无 JSON 保持旧语义：不当作工具、标记为需重试', () => {
    const result = parseDecision('直接回答');
    expect(result.decision).toBeNull();
    expect(result.reason).toBe('no_json');
    expect(needsStrictRetry(result)).toBe(true);
    expect(needsStrictRetry(parseDecision(''))).toBe(false);
  });

  it('repairJson 不臆造内容：无 JSON 迹象返回 null', () => {
    expect(repairJson('hello world')).toBeNull();
    expect(buildStrictRetryHint('bad', 'invalid_json')).toContain('严格 JSON');
  });
});

describe('稳定性② 一次重试', () => {
  function sequenceProvider(contents: string[], jsonMode = true): { provider: OpenAICompatibleProvider; calls: number } {
    let index = 0;
    const state = { calls: 0 };
    const impl = (async () => {
      const content = contents[Math.min(index, contents.length - 1)];
      index += 1;
      state.calls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return { provider: new OpenAICompatibleProvider({ apiKey: 'k', fetchImpl: impl, jsonMode }), calls: state.calls };
  }

  it('首次无 JSON → 追加严格提示重试一次 → 恢复工具决策', async () => {
    const captured: string[] = [];
    let index = 0;
    const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: { role: string; content: string }[] };
      captured.push(body.messages[body.messages.length - 1]?.content ?? '');
      const content = index++ === 0 ? '我不知道怎么调用' : '{"tool":"read","arguments":{"path":"a.txt"}}';
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const request: LLMRequest = { system: 'S', messages: [{ role: 'user', content: 'task' }], tools: [], step: 0 };
    const res = await new OpenAICompatibleProvider({ apiKey: 'k', fetchImpl: impl }).next(request);
    expect(res.toolCalls[0]?.name).toBe('read');
    expect(res.repairNotice).toContain('一次重试');
    expect(captured).toHaveLength(2);
    expect(captured[1]).toContain('[决策格式纠正]');
  });

  it('关闭 retryOnInvalid 后不发起第二次请求', async () => {
    let calls = 0;
    const counting = (async (_url: string | URL | Request) => {
      calls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: 'bad' } }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const request: LLMRequest = { system: 'S', messages: [{ role: 'user', content: 'task' }], tools: [], step: 0 };
    const provider = new OpenAICompatibleProvider({ apiKey: 'k', fetchImpl: counting, retryOnInvalid: false });
    const res = await provider.next(request);
    expect(calls).toBe(1);
    expect(res.done).toBe(true);
    expect(provider.name).toBe('openai-compatible');
  });
});

describe('稳定性③ 重复 edit 收敛收工', () => {
  it('同文件同参数 edit 两次后自动收工，不再执行第 3 次', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const args = { path: 'a.txt', old_content: 'hello', new_content: 'hi' };
    const provider = new ScriptedProvider([
      { toolCalls: [callTool('read', { path: 'a.txt' })] },
      { toolCalls: [callTool('edit', args)] },
      { toolCalls: [callTool('edit', args)] },
      { toolCalls: [callTool('edit', args)] },
      { toolCalls: [], done: true, content: '应该不会到这里' },
    ]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '把 hello 改成 hi', maxSteps: 10 });
    const editCount = run.steps.filter((step) => step.tool === 'edit').length;
    expect(editCount).toBe(2);
    expect(run.status).toBe('completed');
    // 面向用户的文案：说清「重复修改」与「已停止」，不再暴露 edit 这类协议术语。
    expect(run.finalMessage).toContain('重复修改');
    expect(run.finalMessage).toContain('已停止');
  });

  it('不同参数 edit 不误判为重复', () => {
    const a = editFingerprint({ path: 'a.txt', old_content: 'x', new_content: 'y' });
    const b = editFingerprint({ path: 'a.txt', old_content: 'x', new_content: 'z' });
    expect(a).not.toBe(b);
    const repeat = detectRepeatedEdit([
      { tool: 'edit', args: { path: 'a', old_content: 'x', new_content: 'y' } },
      { tool: 'edit', args: { path: 'a', old_content: 'x', new_content: 'z' } },
    ], 2);
    expect(repeat.repeated).toBe(false);
    expect(buildRepeatStopHint({ repeated: true, count: 2, fingerprint: 'f' })).toContain('已停止');
  });
});

describe('稳定性④ 决策摘要保留', () => {
  it('摘要含任务、决策链、文件、失败步与结论', () => {
    const summary = buildDecisionSummary({
      task: '把 hello 改成 hi',
      status: 'completed',
      finalMessage: '验证通过 exit_code=0',
      steps: [
        { tool: 'read', args: { path: 'a.txt' }, ok: true },
        { tool: 'edit', args: { path: 'a.txt', old_content: 'hello', new_content: 'hi' }, ok: true },
        { tool: 'bash', args: { command: 'node a.js' }, ok: false, errorCode: 'TOOL_CRASH' },
      ],
    });
    expect(summary).toContain('把 hello 改成 hi');
    expect(summary).toContain('read → edit → bash');
    expect(summary).toContain('a.txt');
    expect(summary).toContain('bash(TOOL_CRASH)');
    expect(summary).toContain('验证通过');
  });

  it('decisionSummary 显式传入时进入 messages，默认注入不影响', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const seen: LLMRequest[] = [];
    const provider = {
      name: 'capture',
      async next(request: LLMRequest) {
        seen.push(request);
        return { toolCalls: [], done: true, content: 'ok' };
      },
    };
    await runAgent({ provider, tools: defaultTools, root, task: 't', decisionSummary: '[决策摘要]\n历史' });
    expect(seen[0].messages[0]).toMatchObject({ role: 'assistant', content: '[决策摘要]\n历史' });

    const seen2: LLMRequest[] = [];
    const provider2 = {
      name: 'capture2',
      async next(request: LLMRequest) {
        seen2.push(request);
        return { toolCalls: [], done: true, content: 'ok' };
      },
    };
    await runAgent({ provider: provider2, tools: defaultTools, root, task: 't' });
    expect(seen2[0].messages[0]).toMatchObject({ role: 'user', content: 't' });
  });
});

describe('稳定性 · 七工具边界不变', () => {
  it('新增容错能力不扩张工具注册表', () => {
    expect(defaultTools.map((tool) => tool.name).sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
  });
});
