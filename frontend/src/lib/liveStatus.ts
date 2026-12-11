/**
 * 读屏播报的单行状态：整块消息列表不再当 live region（逐 token 追加会把读屏打断到不可用），
 * 只把「生成中 / 已完成 / 失败 / 已停止」这类阶段变化放进 role=status 的单行里。
 *
 * 本文件是纯函数，不碰 DOM、不发请求，既给组件取文案，也能在 node 测试里直接断言。
 */
import type { ChatMessage } from './chat';

/** 实时时间线的最小形状：只数条目，不 reverse 依赖组件层（lib 不许向上 import）。 */
export interface TimelineItemLike {
  kind: 'note' | 'text' | 'tool_call' | 'step';
}

/** 同一条状态在节流窗口内不重复播报；流式事件再密也不比这更快地打断读屏。 */
export const LIVE_MIN_INTERVAL_MS = 1000;

/**
 * 对话的单行状态。
 * 逐 token 的文本增量只改气泡内容，不改这里：文案只在 streaming / 失败 / 停止 / 完成之间跳一次。
 * 没有助手消息时返回空串，组件据此不渲染 live region（空播报同样是噪音）。
 */
export function chatLiveLine(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (item.role !== 'assistant') continue;
    if (item.streaming) return '生成中…';
    if (item.error) return '失败：' + item.error;
    if (item.stopped) return '已停止';
    return '已完成';
  }
  return '';
}

/**
 * 实时事件流的单行状态。
 * 只报「在收 / 收完了（共 N 条）」两态，不随每条事件变化——否则等于把整条时间线当 live region。
 */
export function timelineLiveLine(items: readonly TimelineItemLike[], streaming: boolean): string {
  if (items.length === 0) return '';
  if (streaming) return '实时事件接收中…';
  return '实时事件已结束，共 ' + items.length + ' 条';
}

/** 节流判定：文案没变或还在窗口内就不播报。组件拿到 true 才更新 live region 内容。 */
export function shouldPublishLive(prev: string, next: string, sinceMs: number, minMs = LIVE_MIN_INTERVAL_MS): boolean {
  if (next === '' || next === prev) return false;
  return sinceMs >= minMs;
}
