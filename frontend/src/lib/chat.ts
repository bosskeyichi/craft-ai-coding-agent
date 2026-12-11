import type { SsePayload } from './protocol';
import type { TraceStep } from './trace';

/**
 * 对话视图的数据模型：user 提问、assistant 回复、tool 调用卡片三类消息。
 * 历史按会话存入 states[id].chat，切会话整体换掉；刷新后从本地快照恢复。
 *
 * 多轮上下文由 chatToHistory 从这里提取后随请求发给后端；后端把它拼到本轮任务之前，
 * 模型因此能看到上文（改口、追问、指代都靠它）。工具消息不进历史——工具与 assistant
 * 的配对关系由内核维护，前端注入会破坏一致性。
 */

export interface ChatUserMessage {
  role: 'user';
  text: string;
  /** 提问轮次（1 基）：App 创建提问时固定，气泡 meta 行的数据源；旧快照缺省不显示。 */
  turn?: number;
  /** 提问时刻（ISO 8601）：meta 行取 HH:MM 段；旧快照缺省不显示时间。 */
  at?: string;
}

export interface ChatAssistantMessage {
  role: 'assistant';
  text: string;
  /** 本条回复是否仍在流式生成。 */
  streaming: boolean;
  /** 用户停止后标记；与 error 互斥。 */
  stopped?: boolean;
  /** 运行失败的原因文案。 */
  error?: string;
}

export interface ChatToolMessage {
  role: 'tool';
  /** tool_call 帧的 call.id。 */
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'pending' | 'ok' | 'failed' | 'stopped';
  /** 步骤完成帧回填；卡片展开后显示完整结果。 */
  step?: TraceStep;
}

export type ChatMessage = ChatUserMessage | ChatAssistantMessage | ChatToolMessage;

/** 创建提问消息：meta（轮次/时刻）由调用方在创建时固定，缺省即旧格式（气泡不显示 meta 行）。 */
export function newUserMessage(
  text: string,
  meta?: { turn?: number; at?: string },
): ChatUserMessage {
  return {
    role: 'user',
    text,
    ...(meta?.turn !== undefined ? { turn: meta.turn } : {}),
    ...(meta?.at !== undefined ? { at: meta.at } : {}),
  };
}

export function newAssistantMessage(): ChatAssistantMessage {
  return { role: 'assistant', text: '', streaming: true };
}

export function newToolMessage(call: { id: string; name: string; arguments: Record<string, unknown> }): ChatToolMessage {
  return { role: 'tool', id: call.id, name: call.name, args: call.arguments, status: 'pending' };
}

/** 历史消息形状：与后端 /api/run 的 history 字段一致，只允许 user / assistant。 */
export interface ChatHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** 单轮内容上限：与后端 MAX_HISTORY_MESSAGE_CHARS 对齐，超长在这里先截。 */
const HISTORY_MESSAGE_CHARS = 8000;
/** 最多回传的消息条数：与后端 MAX_HISTORY_MESSAGES 对齐。 */
const HISTORY_MAX_MESSAGES = 40;

/**
 * 从对话消息里提取可回传的多轮上下文。
 *
 * 规则（都是为了「模型能正确接上，又不会被脏数据带偏」）：
 * - 只要 user 与 assistant 的**已完成**文本；工具卡片、流式中的半截回复、失败的回复一律不带
 *   （半截内容会让模型以为自己说过没说完的话；错误文案不是模型的话，带进去会污染人设）。
 * - 空白内容跳过；单条截断到 HISTORY_MESSAGE_CHARS，整体只保留最近 HISTORY_MAX_MESSAGES 条。
 * - 纯函数、不改入参：同一份 chat 多次调用结果稳定，便于测试与回放。
 */
export function chatToHistory(messages: ChatMessage[]): ChatHistoryMessage[] {
  const out: ChatHistoryMessage[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const text = message.text.trim();
      if (text) out.push({ role: 'user', content: text.slice(0, HISTORY_MESSAGE_CHARS) });
      continue;
    }
    if (message.role === 'assistant') {
      // 仍在生成 / 被停止 / 出错的气泡都不是模型完整说过的话，不能作为上文。
      if (message.streaming || message.stopped || message.error) continue;
      const text = message.text.trim();
      if (text) out.push({ role: 'assistant', content: text.slice(0, HISTORY_MESSAGE_CHARS) });
    }
  }
  return out.slice(-HISTORY_MAX_MESSAGES);
}

/** 追加一条消息：返回新数组，不改动入参。 */
export function appendChatMessage(chat: ChatMessage[], message: ChatMessage): ChatMessage[] {
  return [...chat, message];
}

/**
 * 把文本增量合并进本轮正在生成的 assistant 消息。
 * 只合并列表尾部正在生成的那条；工具帧落在中间时，后续增量另起新气泡，
 * 保留「文本 → 工具 → 文本」的交错顺序，与内核的执行流一致。
 */
export function mergeAssistantDelta(chat: ChatMessage[], delta: string): ChatMessage[] {
  if (!delta) return chat;
  const last = chat[chat.length - 1];
  if (last && last.role === 'assistant' && last.streaming) {
    return [...chat.slice(0, -1), { ...last, text: last.text + delta }];
  }
  /*
   * 帧乱序防护：done 先于 text 到达时，finishChatRun 已经按 finalMessage
   * 补了一条结论气泡；随后这条 text 帧内容相同，再追加就会出现两条
   * 一模一样的「结论」（真实截图：收敛轮次必现，正常轮次没有）。
   * 末尾已有同文结论时直接忽略这一帧。
   */
  const tail = chat[chat.length - 1];
  if (tail && tail.role === 'assistant' && !tail.streaming && tail.text.trim() === delta.trim()) {
    return chat;
  }
  const fresh = newAssistantMessage();
  fresh.text = delta;
  return [...chat, fresh];
}

/** 追加一条待完成的工具调用卡片。 */
export function appendToolCall(
  chat: ChatMessage[],
  call: { id: string; name: string; arguments: Record<string, unknown> },
): ChatMessage[] {
  return [...chat, newToolMessage(call)];
}

/**
 * 步骤完成帧回填：内核串行执行，按「最早一条同名 pending 卡片」匹配；
 * 找不到匹配时保持原样（容错，不渲染错位）。
 */
export function applyToolStep(chat: ChatMessage[], step: TraceStep): ChatMessage[] {
  const index = chat.findIndex(
    (item) => item.role === 'tool' && item.status === 'pending' && item.name === step.tool,
  );
  if (index === -1) return chat;
  const next = [...chat];
  const target = next[index] as ChatToolMessage;
  next[index] = { ...target, status: step.result.ok ? 'ok' : 'failed', step };
  return next;
}

/**
 * 整轮完成：收尾在生成的回复，未完成的卡片标记已中断。
 *
 * 两种情形都要覆盖：
 * 1) 本轮已有生成中的 assistant 气泡（模型输出过可见文本）：收尾它，text 为空时用 finalMessage 兜底；
 * 2) 本轮没有任何生成中的 assistant 气泡：这在「模型只输出协议 JSON」时是常态
 *    （决策 JSON 不作为可见文本下发，见 llm/openai-provider.ts 的 suppressText）。
 *    此时若 finalMessage 非空，必须补一条完整回答气泡，否则用户只看到工具过程、
 *    永远等不到结论——这是「只输出过程不回答」的直接成因。
 */
export function finishChatRun(chat: ChatMessage[], payload: { finalMessage?: string }): ChatMessage[] {
  const finalMessage = (payload.finalMessage ?? '').trim();
  /*
   * 根因（真实截图：收敛轮次的「结论」总是两份，正常轮次只有一份）：
   *
   * 发送时先插了一个空的 assistant 占位（streaming、text 为空）。
   * 随后 tool_call / step 帧把工具卡追加到它**后面**，于是 text 帧到达时
   * 列表末尾已经是工具卡，mergeAssistantDelta 只能再新建一条 assistant。
   * 到这里列表里有两个 streaming assistant：一个空占位、一个带结论。
   * 旧实现把空占位用 finalMessage 填满 —— 于是同一条结论出现两次。
   *
   * 修法：若别处已经有一条内容相同的结论，空占位直接丢弃；
   * 只有「别处没有结论」时（模型直接收工、没有 text 帧）才用占位承载它。
   */
  const hasSameText = chat.some(
    (item) => item.role === 'assistant' && item.text.trim() === finalMessage && finalMessage !== '',
  );
  let settled = false;
  const next = chat
    .map((item) => {
      if (item.role === 'assistant' && item.streaming) {
        if (!item.text.trim()) {
          if (hasSameText) return null;
          settled = true;
          return { ...item, text: finalMessage, streaming: false };
        }
        settled = true;
        return { ...item, streaming: false };
      }
      if (item.role === 'tool' && item.status === 'pending') {
        return { ...item, status: 'stopped' as const };
      }
      return item;
    })
    .filter((item): item is ChatMessage => item !== null);
  if (settled || !finalMessage) return next;
  /*
   * 防重复：SSE 的 done 之前会补发一条 text 帧（内核自行收工时前端才拿得到结论），
   * 那条帧已经把 finalMessage 写进 assistant 气泡并收尾了（streaming=false），
   * 于是 settled 为 false，这里会再补一条完全相同的结论——用户看到同一个结论出现两遍。
   * 判据用「末尾是否已经是同一段文字」而不是别的心思：内容相同就是同一条结论。
   */
  /*
   * 防重复：不能只看末尾。收敛时工具卡会插在结论之间，
   * 末尾是工具卡而不是那条结论，旧判断于是失效 ——
   * 用户看到同一段「已停止：…」连着出现两次（真实截图）。
   * 改为在整个列表里找同文结论。
   */
  const duplicated = next.some(
    (item) => item.role === 'assistant' && !item.streaming && item.text.trim() === finalMessage,
  );
  if (duplicated) return next;
  return [...next, { role: 'assistant', text: finalMessage, streaming: false }];
}

/**
 * 删除一条消息：返回新数组，不改动入参。
 *
 * 只删指定下标那一条，不连带删相邻内容——用户在截图里看到的是「复制/删除」按钮，
 * 期望的动作就是「把这一条去掉」，而不是「把这一轮整段清掉」。
 * 生成中的气泡不允许删（上层 canOperate 已挡），这里再做一次防御：下标越界直接原样返回。
 */
export function removeChatMessage(chat: ChatMessage[], index: number): ChatMessage[] {
  if (!Number.isInteger(index) || index < 0 || index >= chat.length) return chat;
  return [...chat.slice(0, index), ...chat.slice(index + 1)];
}

/**
 * 把对话导出成 Markdown（对齐 VS Code 的 chatExportImport）。
 *
 * 为什么导出 Markdown 而不是 JSON：用户导出通常是为了贴进文档、发给同事、留档。
 * JSON 只有程序能读，Markdown 人也能读，且能直接贴进任何笔记软件。
 * 工具调用不进正文（那是过程噪音），只保留提问与结论——导出的东西要能直接给别人看。
 */
export function exportChatMarkdown(chat: ChatMessage[], meta?: { sessionId?: string; exportedAt?: string }): string {
  const lines: string[] = ['# 对话记录'];
  if (meta?.sessionId) lines.push('', '会话：`' + meta.sessionId + '`');
  if (meta?.exportedAt) lines.push('导出时间：' + meta.exportedAt);
  lines.push('');
  for (const message of chat) {
    if (message.role === 'user') {
      lines.push('## 提问', '', message.text, '');
      continue;
    }
    if (message.role === 'assistant') {
      if (!message.text.trim()) continue;
      lines.push('## 回答', '', message.text, '');
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

/**
 * 取最后一条用户提问（用于「重试上一轮」，对齐 VS Code 的 RetryChatAction）。
 *
 * 模型偶尔答偏、网络偶发失败时，用户想的是「再跑一次」，而不是重新打字。
 * 只返回文本，不改数据——重试由调用方决定怎么截断与重发。
 */
export function lastUserMessage(chat: ChatMessage[]): string | null {
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const item = chat[i];
    if (item.role === 'user' && item.text.trim()) return item.text;
  }
  return null;
}

/**
 * 清空整段对话（保留会话本身）。
 *
 * 对齐 VS Code 的 chatClear：它有独立的「清空对话」动作，语义是「把这一屏消息清掉、
 * 会话继续用」，而不是删除会话。两者必须分开——用户想重新开始聊，不想丢掉会话配置。
 */
export function clearChat(): ChatMessage[] {
  return [];
}

/**
 * 编辑一条已发出的提问并截断后续（用于「改口重问」）。
 *
 * 语义对齐同类工具的「编辑并重新发送」：把该提问之后的回复全部丢弃并改写该条，
 * 因为后面的回答是基于旧问题产生的，留着会让上下文自相矛盾。
 * 返回新的消息数组与新问题文本，由调用方决定是否立刻重发。
 */
export function editUserMessage(
  chat: ChatMessage[],
  index: number,
  nextText: string,
): { chat: ChatMessage[]; text: string } | null {
  const target = chat[index];
  if (!target || target.role !== 'user') return null;
  const text = nextText.trim();
  if (!text) return null;
  const head = chat.slice(0, index);
  const edited: ChatMessage = { ...target, text };
  return { chat: [...head, edited], text };
}

/** 用户停止生成：在生成的回复与待完成卡片统一标记，不写入错误原因。 */
export function stopChatRun(chat: ChatMessage[]): ChatMessage[] {
  return chat.map((item) => {
    if (item.role === 'assistant' && item.streaming) {
      return { ...item, streaming: false, stopped: true };
    }
    if (item.role === 'tool' && item.status === 'pending') {
      return { ...item, status: 'stopped' as const };
    }
    return item;
  });
}

/** 运行失败：原因写入在生成的回复，未完成卡片标记失败。 */
export function failChatRun(chat: ChatMessage[], message: string): ChatMessage[] {
  return chat.map((item) => {
    if (item.role === 'assistant' && item.streaming) {
      return { ...item, streaming: false, error: message };
    }
    if (item.role === 'tool' && item.status === 'pending') {
      return { ...item, status: 'failed' as const };
    }
    return item;
  });
}

/**
 * 流式帧归约：text/tool_call/step 实时进入消息列表。
 * start 无呈现；done 由调用方用整轮载荷统一回填；error 由调用方统一标记，避免双写。
 */
export function reduceChatFrame(chat: ChatMessage[], frame: SsePayload): ChatMessage[] {
  if (frame.type === 'text') return mergeAssistantDelta(chat, frame.delta);
  if (frame.type === 'tool_call') return appendToolCall(chat, frame.call);
  if (frame.type === 'step') return applyToolStep(chat, frame.step);
  return chat;
}

/**
 * 气泡 meta 行文案：「第 N 轮 · HH:MM」；没有轮次信息的消息返回空串（不渲染占位）。
 * 纯函数：轮次在消息创建时固定，时间取 ISO 字符串的时分段，展示与数据解耦。
 */
export function messageMeta(message: ChatMessage): string {
  if (message.role !== 'user') return '';
  const turn = message.turn;
  if (typeof turn !== 'number' || !Number.isFinite(turn)) return '';
  const at = message.at;
  const time = typeof at === 'string' && at.length >= 16 ? at.slice(11, 16) : '';
  return time ? '第 ' + turn + ' 轮 · ' + time : '第 ' + turn + ' 轮';
}

/**
 * 工具卡完成时刻文案（HH:MM:SS）：后端 TraceStep 只带完成时间戳 at、不带耗时字段，
 * 因此这里如实显示完成时刻（与 StepCard 的 step-at 徽标同一口径），不伪造 1.2s 这类时长；
 * pending / stopped / 无时间戳的旧 trace 一律不显示。
 */
export function toolCompletedAtLabel(message: ChatMessage): string {
  if (message.role !== 'tool' || message.status !== 'ok' || !message.step) return '';
  const at = message.step.at;
  if (typeof at !== 'string' || at.length < 19) return '';
  return at.slice(11, 19);
}

/**
 * 渲染序号：按消息在会话流中的位置生成稳定 key。
 * 会话内 append-only（归约函数都返回新数组但保持顺序），流式中途停止只改尾部字段，
 * 不会改变任何一条消息的位置，因此位置序号在这份列表里等价于稳定身份；
 * 数组下标作为 React key 的问题在于"整体渲染一个新列表"时同一位置换了内容，
 * 这里显式生成 seq 让意图可读，也为将来支持插入/重排留出唯一出口。
 */
export function sequenceChatMessages(chat: ChatMessage[]): { message: ChatMessage; seq: number }[] {
  return chat.map((message, seq) => ({ message, seq }));
}

/** 会话内的提问轮数：用于状态行与调试。 */
export function chatTurnCount(chat: ChatMessage[]): number {
  return chat.filter((item) => item.role === 'user').length;
}

/**
 * 从本地快照恢复对话历史：非数组或形状不对的条目丢弃，不给渲染埋雷。
 * 恢复出的流式回复由调用方用 finishChatRun 统一收尾（刷新后不存在“仍在生成”）。
 */
export function restoreChat(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  const out: ChatMessage[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue;
    const raw = item as { role?: unknown; text?: unknown; name?: unknown; args?: unknown; status?: unknown; id?: unknown; step?: unknown; error?: unknown; stopped?: unknown; turn?: unknown; at?: unknown };
    if (raw.role === 'user') {
      if (typeof raw.text !== 'string') continue;
      // meta 字段随快照一起恢复：刷新后气泡仍显示轮次与时间；旧快照没有就不加。
      out.push({
        role: 'user',
        text: raw.text,
        ...(typeof raw.turn === 'number' && Number.isFinite(raw.turn) ? { turn: raw.turn } : {}),
        ...(typeof raw.at === 'string' ? { at: raw.at } : {}),
      });
    } else if (raw.role === 'assistant') {
      out.push({
        role: 'assistant',
        text: typeof raw.text === 'string' ? raw.text : '',
        streaming: false,
        ...(raw.stopped === true ? { stopped: true } : {}),
        ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
      });
    } else if (raw.role === 'tool') {
      if (typeof raw.name !== 'string') continue;
      const status = raw.status;
      out.push({
        role: 'tool',
        id: typeof raw.id === 'string' ? raw.id : '',
        name: raw.name,
        args: (raw.args ?? {}) as Record<string, unknown>,
        status: status === 'ok' || status === 'failed' ? status : 'stopped',
        ...(raw.step !== undefined && raw.step !== null && typeof raw.step === 'object' ? { step: raw.step as TraceStep } : {}),
      });
    }
  }
  return out;
}
