import type { ToolResult, ToolSpec } from '../tools/types';

/**
 * token 用量：字段名与 OpenAI / OTLP 的 gen_ai 约定同名，便于直接映射到指标。
 * estimated=true 表示 Provider 没给真实用量、由内核按 4 字符 ≈ 1 token 估算。
 */
export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** 命中 prompt 缓存的 token 数（OpenAI 的 prompt_tokens_details.cached_tokens 等）。 */
  cached_prompt_tokens?: number;
  /** true = 估算值；false/缺省 = Provider 上报的真实值。 */
  estimated?: boolean;
}

export interface LLMMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  /**
   * 结构化工具结果，仅进程内 Provider 可见。
   * 真实模型适配器应只把 content 序列化后发送，不依赖此字段。
   */
  result?: ToolResult;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMRequest {
  system: string;
  messages: LLMMessage[];
  tools: ToolSpec[];
  step: number;
}

export interface LLMResponse {
  toolCalls: ToolCall[];
  content?: string;
  done?: boolean;
  /** 可选诊断：本次决策经过 JSON 容错修复或一次重试（纯增量，不改变既有契约）。 */
  repairNotice?: string;
  /**
   * 可选 token 用量（纯增量）：Provider 有真实用量时上报，
   * 未上报时由内核按 4 字符 ≈ 1 token 估算并标 estimated=true。
   * 只进入 metrics，不改变决策语义。
   */
  usage?: TokenUsage;
}

/**
 * 流式事件：模型侧增量输出。
 * 只描述「模型说了什么 / 决定调用什么」，不新增任何工具。
 */
export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'done'; response: LLMResponse }
  | { type: 'error'; message: string };

/** 可插拔模型接口：内核只依赖它，不绑定任何厂商 SDK。 */
export interface LLMProvider {
  readonly name: string;
  /**
   * 可选：具体模型名（例如 gpt-4o-mini）。价目表按 provider+model 查单价；
   * 不提供时成本计算会退到 provider 级通配或标 unknown，绝不猜模型。
   */
  readonly model?: string;
  /** 非流式一次性决策，始终可用；流式扩展不得改变它的语义。 */
  next(request: LLMRequest): Promise<LLMResponse>;
  /**
   * 可选流式决策：逐块输出文本增量与工具调用决策，
   * 最后必须以 done（或 error）事件结束。未实现时内核自动回退到 next()。
   */
  stream?(request: LLMRequest): AsyncIterable<StreamEvent>;
}
