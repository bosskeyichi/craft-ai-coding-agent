import { describe, expect, it } from 'vitest';
import { makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';
import { compressMessages, estimateMessagesTokens } from '../backend/src/agent/context-compress';
import type { LLMMessage } from '../backend/src/llm/provider';

describe('上下文压缩 · 不能越压越大', () => {
  it('短对话压缩无净收益时放弃压缩，原样返回', () => {
    /*
     * 真实缺陷（实测）：30 轮短对话原文 1250 tokens，压缩后 1392（111%）——
     * 摘要按「任务 + 结论全文」生成，原文很短时摘要开销超过被省略的内容。
     * 越压越大不只无用，还会更快撞上模型窗口上限，与压缩目的完全相反。
     */
    const messages: LLMMessage[] = [];
    for (let i = 0; i < 30; i += 1) {
      messages.push({ role: 'user', content: '第' + i + '轮问题：请解释这段代码。' });
      messages.push({ role: 'assistant', content: '第' + i + '轮回答：它负责处理输入并返回结果。' });
    }
    const before = estimateMessagesTokens(messages);
    const result = compressMessages(messages, { budget: 1500, keepRecentTurns: 2 });

    expect(result.compressed, '无净收益时应放弃压缩').toBe(false);
    expect(result.droppedTurns, '放弃压缩时不应丢轮次').toBe(0);
    expect(result.messages, '放弃压缩时应原样返回').toHaveLength(messages.length);
    expect(estimateMessagesTokens(result.messages)).toBe(before);
  });

  it('长对话压缩确有净收益，真的变小', () => {
    const messages: LLMMessage[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: 'user', content: '问题' + i + '：' + '请详细解释每个细节与边界条件。'.repeat(8) });
      messages.push({ role: 'assistant', content: ('回答' + i + '：依次做校验、转换、处理、封装。').repeat(20) });
    }
    const before = estimateMessagesTokens(messages);
    const result = compressMessages(messages, { budget: 1500, keepRecentTurns: 2 });

    expect(result.compressed, '长对话应真的压缩').toBe(true);
    expect(result.tokensAfter, '压缩后必须更小').toBeLessThan(before);
  });
});

describe('上下文预算压缩接入主循环', () => {
  it('不传 contextBudget 时行为不变，不产生 compression 字段', async () => {
    const root = await makeWorkspace({ 'a.txt': 'x\n' });
    const provider = new ScriptedProvider([{ toolCalls: [], done: true, content: 'ok' }]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '你好', maxSteps: 4 });
    expect(run.status).toBe('completed');
    expect(run.compression).toBeUndefined();
  });

  it('长历史超预算时触发压缩，且压后 token 明显下降', async () => {
    const root = await makeWorkspace({ 'a.txt': 'x\n' });
    // 造 6 轮很长的历史，确保远超 budget。
    const history = Array.from({ length: 6 }, (_, i) => ([
      { role: 'user' as const, content: '第' + i + '轮需求：' + '很长内容'.repeat(200) },
      { role: 'assistant' as const, content: '第' + i + '轮回复：' + '很多细节'.repeat(200) },
    ])).flat();
    const before = estimateMessagesTokens([...history, { role: 'user', content: '把x改成y' }]);
    const provider = new ScriptedProvider([{ toolCalls: [], done: true, content: '完成' }]);
    const run = await runAgent({
      provider,
      tools: defaultTools,
      root,
      task: '把x改成y',
      maxSteps: 4,
      history,
      contextBudget: 1200,
    });
    expect(run.status).toBe('completed');
    expect(run.compression).toBeDefined();
    expect(run.compression!.tokensBefore).toBeGreaterThan(1200);
    expect(run.compression!.tokensAfter).toBeLessThan(run.compression!.tokensBefore);
    expect(before).toBeGreaterThan(1200);
  });
});
