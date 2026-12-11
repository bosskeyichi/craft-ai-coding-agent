import type { LLMMessage } from '../llm/provider';
import type { ToolResult } from '../tools/types';

/**
 * 上下文压缩：按 token 预算把早期轮次折成摘要，只保留最近若干轮原文。
 *
 * 这里是纯函数，不读时钟、不读环境变量、不发网络请求；同一输入必得同一输出。
 * 压缩只影响「下一轮喂给模型的消息」，不改动 AgentStep / ToolResult 的运行时契约。
 */

/** 粗略估算：4 个字符 ≈ 1 token。中文按字符计，比真实分词偏保守。 */
export const CHARS_PER_TOKEN = 4;

/** 单轮摘要里任务片段的截断长度。 */
export const TASK_CLIP_CHARS = 60;

/** 默认保留最近轮数。 */
export const DEFAULT_KEEP_RECENT_TURNS = 2;

/** 默认单轮摘要字符上限。 */
export const DEFAULT_MAX_SUMMARY_CHARS = 160;

/**
 * 省略标记前缀：固定文案便于模型与测试识别。
 * 具体轮次数与范围由 buildOmittedMarker 拼出来。
 */
export const OMITTED_MARKER_PREFIX = '[内容省略]';

/** 生成显式省略标记；turns 为被折叠的轮次序号（1 基）。没有折叠返回 null。 */
export function buildOmittedMarker(turns: number[]): string | null {
  if (turns.length === 0) return null;
  const first = turns[0];
  const last = turns[turns.length - 1];
  const range = turns.length === 1 ? `#${first}` : `#${first}–#${last}`;
  return `${OMITTED_MARKER_PREFIX} 已省略 ${turns.length} 轮早期对话（${range}）的完整原文，仅保留下方摘要行；摘要里的失败步与结论仍是真实发生过的，未完成的部分不要臆测。`;
}

/** 估算一段文本的 token 数。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** 估算一条消息的 token 数：正文 + 结构化 result + 名字与调用 id。 */
export function estimateMessageTokens(message: LLMMessage): number {
  const parts = [message.content ?? '', message.name ?? '', message.tool_call_id ?? ''];
  if (message.result) parts.push(JSON.stringify(message.result));
  // 空片段不参与拼接，否则 join 出来的空格会让估算虚高。
  return estimateTokens(parts.filter((part) => part.length > 0).join(' '));
}

/** 估算一组消息的 token 数。 */
export function estimateMessagesTokens(messages: LLMMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

export interface CompressOptions {
  /** token 预算上限；超出即触发压缩。 */
  budget: number;
  /** 保留最近几轮完整消息，默认 2。 */
  keepRecentTurns?: number;
  /** 单轮摘要的字符上限，默认 160。 */
  maxSummaryChars?: number;
}

export interface CompressResult {
  /** 压缩后的消息：一条 assistant 摘要（若有早期轮次）+ 最近 N 轮原文。 */
  messages: LLMMessage[];
  /** 摘要行（每行一轮）；没有压缩时为空数组。 */
  summaryLines: string[];
  /**
   * 显式省略标记：告诉模型「这里有内容被省略，不要当成没发生过」。
   * 没有发生折叠时为 null；发生折叠时同时出现在摘要消息正文开头与这个字段里，
   * 前端/宿主也可以直接读它做提示，不必自己拼文案。
   */
  omittedMarker: string | null;
  /** 被折叠的轮次序号（1 基，与摘要行里的 #n 一致）；没有折叠时为空数组。 */
  omittedTurns: number[];
  /** 被折叠进摘要的轮次数。 */
  droppedTurns: number;
  /** 完整保留的轮次数。 */
  keptTurns: number;
  tokensBefore: number;
  tokensAfter: number;
  /** 是否真的发生了折叠（早期轮次 > keepRecentTurns）。 */
  compressed: boolean;
  /** 折到只剩 1 轮仍超预算；调用方可据此告警，但保留轮不会被裁切。 */
  overBudget: boolean;
}

/** 一轮在 messages 里的下标区间 [start, end)。 */
interface TurnRange {
  start: number;
  end: number;
}

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, limit)}…`;
}

/** 以 role='user' 为界切轮；user 之前的消息（例如上一版摘要）不属于任何轮。 */
function splitTurns(messages: LLMMessage[]): TurnRange[] {
  const turns: TurnRange[] = [];
  let current: TurnRange | undefined;
  messages.forEach((message, index) => {
    if (message.role === 'user') {
      if (current) turns.push({ start: current.start, end: index });
      current = { start: index, end: index + 1 };
      return;
    }
    if (current) current.end = index + 1;
  });
  if (current) turns.push(current);
  return turns;
}

/** 一轮的「任务 + 状态 + 结论 + 失败步」摘要行。 */
function summarizeTurn(
  messages: LLMMessage[],
  turn: TurnRange,
  turnIndex: number,
  maxSummaryChars: number,
): string {
  const slice = messages.slice(turn.start, turn.end);
  const task = slice.find((message) => message.role === 'user')?.content ?? '';
  const last = slice[slice.length - 1];
  const closed = last?.role === 'assistant' && Boolean(last.content?.trim());
  const status = closed ? 'completed' : 'max_steps';
  const conclusion = closed ? last.content : '(未收尾，可能达到步数上限)';

  const failures: string[] = [];
  for (const message of slice) {
    if (message.role !== 'tool') continue;
    const result: ToolResult | undefined = message.result;
    if (result && !result.ok) failures.push(`${result.tool}(${result.error.code})`);
  }
  const failurePart = failures.length > 0 ? `；失败步 ${failures.join('、')}` : '';

  return `#${turnIndex} 任务「${clip(task, TASK_CLIP_CHARS)}」 → ${status}：${clip(conclusion, maxSummaryChars)}${failurePart}`;
}

function normalizeKeepTurns(value: number | undefined): number {
  const keep = value ?? DEFAULT_KEEP_RECENT_TURNS;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`上下文压缩的 keepRecentTurns 必须是 >=1 的整数（收到 ${String(value)}）`);
  }
  return keep;
}

function normalizeSummaryChars(value: number | undefined): number {
  const chars = value ?? DEFAULT_MAX_SUMMARY_CHARS;
  if (!Number.isInteger(chars) || chars < 8) {
    throw new Error(`上下文压缩的 maxSummaryChars 必须是 >=8 的整数（收到 ${String(value)}）`);
  }
  return chars;
}

/** 按预算折叠一轮（给定 keepRecentTurns）的核心实现。 */
function compressWithKeep(
  messages: LLMMessage[],
  turns: TurnRange[],
  keepTurns: number,
  maxSummaryChars: number,
): { messages: LLMMessage[]; summaryLines: string[]; omittedTurns: number[]; droppedTurns: number } {
  const kept = Math.min(keepTurns, turns.length);
  const droppedCount = turns.length - kept;
  if (droppedCount <= 0) {
    return { messages: [...messages], summaryLines: [], omittedTurns: [], droppedTurns: 0 };
  }

  const lead = messages.slice(0, turns[0].start);
  const summaryLines = turns
    .slice(0, droppedCount)
    .map((turn, index) => summarizeTurn(messages, turn, index + 1, maxSummaryChars));
  const omittedTurns = Array.from({ length: droppedCount }, (_, index) => index + 1);
  const marker = buildOmittedMarker(omittedTurns);
  const summary: LLMMessage = {
    role: 'assistant',
    content: `[历史摘要]\n${marker === null ? '' : `${marker}\n`}${summaryLines.join('\n')}`,
  };
  const recent = turns.slice(droppedCount).flatMap((turn) => messages.slice(turn.start, turn.end));

  return { messages: [...lead, summary, ...recent], summaryLines, omittedTurns, droppedTurns: droppedCount };
}

/**
 * 按 token 预算压缩历史消息。
 *
 * 策略：早期轮次折成一行摘要，最近 keepRecentTurns 轮原文完整保留；
 * 摘要 + 保留轮仍超预算时先把保留轮降到 1，仍超只置 overBudget，不裁切保留轮。
 */
export function compressMessages(messages: LLMMessage[], options: CompressOptions): CompressResult {
  if (!Array.isArray(messages)) {
    throw new Error('compressMessages 的 messages 必须是数组');
  }
  if (!options || typeof options !== 'object') {
    throw new Error('compressMessages 需要 options 对象');
  }
  const budget = options.budget;
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
    throw new Error(`上下文压缩的 budget 必须是正数（收到 ${String(budget)}）`);
  }
  const keepTurns = normalizeKeepTurns(options.keepRecentTurns);
  const summaryChars = normalizeSummaryChars(options.maxSummaryChars);

  const tokensBefore = estimateMessagesTokens(messages);
  const turns = splitTurns(messages);

  let kept = keepTurns;
  let compressed = compressWithKeep(messages, turns, kept, summaryChars);
  let tokensAfter = estimateMessagesTokens(compressed.messages);
  let overBudget = false;

  // 超预算先降级到只保留 1 轮；还超就交给调用方，不裁切原文。
  if (tokensAfter > budget && kept > 1) {
    kept = 1;
    compressed = compressWithKeep(messages, turns, kept, summaryChars);
    tokensAfter = estimateMessagesTokens(compressed.messages);
  }
  if (tokensAfter > budget) overBudget = true;

  /*
   * 净收益检查：压缩后反而更大就放弃压缩，原样返回。
   *
   * 真实缺陷（实测）：30 轮短对话（原文 1250 tokens）压缩后变成 1392 tokens —— 111%。
   * 原因是摘要按「任务 + 结论全文」生成，当原文本身很短时，摘要的开销超过被省略的内容。
   * 越压越大不只是无用，还会更快撞上模型窗口上限，与压缩的目的完全相反。
   * 判据用 tokens 而不是字符数：token 才是真实成本。
   */
  if (compressed.droppedTurns > 0 && tokensAfter >= tokensBefore) {
    return {
      messages: [...messages],
      summaryLines: [],
      omittedMarker: null,
      omittedTurns: [],
      droppedTurns: 0,
      keptTurns: turns.length,
      tokensBefore,
      tokensAfter: tokensBefore,
      compressed: false,
      overBudget: tokensBefore > budget,
    };
  }

  return {
    messages: compressed.messages,
    summaryLines: compressed.summaryLines,
    omittedMarker: buildOmittedMarker(compressed.omittedTurns),
    omittedTurns: compressed.omittedTurns,
    droppedTurns: compressed.droppedTurns,
    keptTurns: Math.min(kept, turns.length),
    tokensBefore,
    tokensAfter,
    compressed: compressed.droppedTurns > 0,
    overBudget,
  };
}
