import { describe, expect, it } from 'vitest';
import { makeWorkspace } from './helpers';
import { defaultTools } from '../backend/src/tools/registry';
import { MODEL_UNAVAILABLE_MESSAGE, isModelUnavailableError, runAgent } from '../backend/src/agent/loop';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';

const roots: string[] = [];
const newRoot = async () => { const r = await makeWorkspace({ 'a.txt': 'x\n' }); roots.push(r); return r; };

describe('任意输入都交给模型判断意图', () => {
  it('问候交给模型回答，不用词表猜', async () => {
    const root = await newRoot();
    const natural = '嗨！有什么我可以帮你的？';
    const provider = new ScriptedProvider([{ toolCalls: [], done: true, content: natural }]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '你好呀', maxSteps: 10 });
    expect(run.status).toBe('completed');
    expect(run.finalMessage).toBe(natural);
    expect(run.steps).toHaveLength(0);
  });

  it('不在词表里的寒暄同样交给模型，回答由模型决定', async () => {
    const root = await newRoot();
    const natural = '早啊，需要我做什么？';
    const provider = new ScriptedProvider([{ toolCalls: [], done: true, content: natural }]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '今天天气不错哈', maxSteps: 10 });
    expect(run.finalMessage).toBe(natural);
    expect(run.steps).toHaveLength(0);
  });

  it('真实任务照常走工具循环，不被当成寒暄拦掉', async () => {
    const root = await newRoot();
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: 'c1', name: 'list_dir', arguments: { path: '.' } }] },
      { toolCalls: [], done: true, content: '工作区里有 a.txt' },
    ]);
    const run = await runAgent({ provider, tools: defaultTools, root, task: '这里有什么文件', maxSteps: 10 });
    expect(run.status).toBe('completed');
    expect(run.steps.length).toBeGreaterThan(0);
  });
});

describe('没有可用模型时如实说明', () => {
  it('识别模型不可用类错误', () => {
    expect(isModelUnavailableError(new Error('OpenAICompatibleProvider 需要 apiKey'))).toBe(true);
    expect(isModelUnavailableError(new Error('fetch failed'))).toBe(true);
    expect(isModelUnavailableError(new Error('LLM 请求失败 401: unauthorized'))).toBe(true);
    expect(isModelUnavailableError(new Error('文件不存在'))).toBe(false);
  });

  it('第一步就缺模型：不空转，直接说明并给出接入方式', async () => {
    const root = await newRoot();
    const provider = { name: 'broken', async next() { throw new Error('OpenAICompatibleProvider 需要 apiKey'); } } as any;
    const run = await runAgent({ provider, tools: defaultTools, root, task: '帮我看看这个项目', maxSteps: 10 });
    expect(run.status).toBe('completed');
    expect(run.steps).toHaveLength(0);
    expect(run.finalMessage).toContain(MODEL_UNAVAILABLE_MESSAGE.split('\n')[0]);
    expect(run.finalMessage).toContain('Ollama');
  });
});
