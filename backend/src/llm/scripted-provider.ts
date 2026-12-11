import type { LLMProvider, LLMRequest, LLMResponse, StreamEvent, ToolCall } from './provider';
import { eventsFromResponse } from './streaming';

export type ScriptStep =
  | LLMResponse
  | ((request: LLMRequest) => LLMResponse | Promise<LLMResponse>);

let scriptedSeq = 0;

export function callTool(name: string, args: Record<string, unknown>): ToolCall {
  scriptedSeq += 1;
  return { id: `call_${scriptedSeq}`, name, arguments: args };
}

/**
 * 固定脚本 Provider：用于构造确定的回归场景，例如
 * read → edit(错误) → bash(非0) → edit(修复) → bash(0) → done。
 */
export class ScriptedProvider implements LLMProvider {
  readonly name = 'scripted';
  private index = 0;

  constructor(private readonly script: ScriptStep[]) {}

  async *stream(request: LLMRequest): AsyncGenerator<StreamEvent> {
    yield* eventsFromResponse(await this.next(request));
  }

  async next(request: LLMRequest): Promise<LLMResponse> {
    const step = this.script[this.index];
    this.index += 1;
    if (!step) {
      return { toolCalls: [], done: true, content: '脚本已执行完毕' };
    }
    return typeof step === 'function' ? step(request) : step;
  }
}
