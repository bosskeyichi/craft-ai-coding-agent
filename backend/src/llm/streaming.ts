import type { EventRecorder } from '../events/recorder';
import type { LLMMessage, LLMProvider, LLMRequest, LLMResponse, StreamEvent, ToolCall } from './provider';

/** 文本增量切块大小：仅供无原生流式能力的 Provider 模拟增量。 */
export const TEXT_CHUNK_SIZE = 8;

/** 把完整文本切成固定长度增量，保持拼接后与原文逐字一致。 */
export function splitText(text: string, chunkSize = TEXT_CHUNK_SIZE): string[] {
  if (!text) return [];
  const size = chunkSize > 0 ? Math.floor(chunkSize) : TEXT_CHUNK_SIZE;
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

/**
 * 把一次非流式响应展开为标准事件序列：text* → tool_call* → done。
 * emitText=false 用于「文本已经以真实增量发过」的场景，避免重复输出。
 */
export async function* eventsFromResponse(
  response: LLMResponse,
  options: { chunkSize?: number; emitText?: boolean } = {},
): AsyncGenerator<StreamEvent> {
  for (const delta of options.emitText === false ? [] : splitText(response.content ?? '', options.chunkSize)) {
    yield { type: 'text', delta };
  }
  for (const call of response.toolCalls) {
    yield { type: 'tool_call', call };
  }
  yield { type: 'done', response };
}

/**
 * 统一入口：Provider 实现了 stream() 就用原生流式，否则把 next() 的结果展开成事件流。
 * 这保证「不实现 stream() 的第三方 Provider」行为完全不变。
 */
export async function* streamOf(provider: LLMProvider, request: LLMRequest): AsyncGenerator<StreamEvent> {
  if (provider.stream) {
    yield* provider.stream(request);
    return;
  }
  yield* eventsFromResponse(await provider.next(request));
}

/** 把事件流折返为与非流式 next() 等价的响应；error 事件以异常抛出。 */
export async function collectStream(events: AsyncIterable<StreamEvent>): Promise<LLMResponse> {
  let text = '';
  const toolCalls: ToolCall[] = [];
  let final: LLMResponse | undefined;
  for await (const event of events) {
    switch (event.type) {
      case 'text':
        text += event.delta;
        break;
      case 'tool_call':
        toolCalls.push(event.call);
        break;
      case 'error':
        throw new Error(event.message);
      case 'done':
        final = event.response;
        break;
    }
  }
  if (final) return final;
  return {
    toolCalls,
    content: text || undefined,
    done: toolCalls.length === 0,
  };
}

/** 逐条转发事件给回调，同时把事件流原样交给下游（用于 runAgent 的 onEvent）。 */
export async function* tapEvents(
  events: AsyncIterable<StreamEvent>,
  onEvent: (event: StreamEvent) => void,
): AsyncGenerator<StreamEvent> {
  for await (const event of events) {
    onEvent(event);
    yield event;
  }
}

/**
 * 逐条「先落库、再回调」地转发事件（方案 M0/M1 的硬约束：append 成功才是渲染的前置条件）。
 *
 * 与 tapEvents 的差别只有顺序：每个事件先 await events.recordStreamEvent(event)，
 * 落库失败直接把异常抛给调用方（宁可整轮失败，也不留「前端看过、库里没有」的事件）；
 * 落库成功后才调用 onEvent，事件流本身仍然原样交给下游。
 * 事件日志与 onEvent 都可缺省；两者都没有时等价于直接透传。
 */
export async function* tapEventsLogged(
  events: AsyncIterable<StreamEvent>,
  onEvent: ((event: StreamEvent) => void) | undefined,
  recorder: EventRecorder | undefined,
): AsyncGenerator<StreamEvent> {
  for await (const event of events) {
    if (recorder) await recorder.recordStreamEvent(event);
    onEvent?.(event);
    yield event;
  }
}

/** 便于测试与自定义 Provider 复用的消息摘要（不改动消息本身）。 */
export function lastToolMessage(messages: LLMMessage[]): LLMMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'tool') return messages[i];
  }
  return undefined;
}
