import type {
  LLMMessage,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  StreamEvent,
  TokenUsage,
  ToolCall,
} from './provider';
import type { ToolSpec } from '../tools/types';
import { eventsFromResponse } from './streaming';
import { buildStrictRetryHint, needsStrictRetry, parseDecision } from '../agent/repair';

/** SSE 流结束标记。 */
const SSE_DONE = '[DONE]';

/**
 * Chat Completions 的 usage → 内核 TokenUsage。
 * 字段缺失或非数字时按 0 处理；三个字段全缺时返回 undefined，交给内核估算。
 */
export function toTokenUsage(raw: {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}): TokenUsage | undefined {
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : undefined;
  const prompt = num(raw.prompt_tokens);
  const completion = num(raw.completion_tokens);
  const total = num(raw.total_tokens);
  if (prompt === undefined && completion === undefined && total === undefined) return undefined;
  const promptTokens = prompt ?? 0;
  const completionTokens = completion ?? 0;
  const cached = num(raw.prompt_tokens_details?.cached_tokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: total ?? promptTokens + completionTokens,
    ...(cached === undefined ? {} : { cached_prompt_tokens: cached }),
    estimated: false,
  };
}

/** 两次请求的用量累加（重试场景）；两侧都缺时返回 undefined。 */
export function sumUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a && !b) return undefined;
  const prompt = (a?.prompt_tokens ?? 0) + (b?.prompt_tokens ?? 0);
  const completion = (a?.completion_tokens ?? 0) + (b?.completion_tokens ?? 0);
  const cached = (a?.cached_prompt_tokens ?? 0) + (b?.cached_prompt_tokens ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached === 0 ? {} : { cached_prompt_tokens: cached }),
    estimated: (a?.estimated ?? true) || (b?.estimated ?? true) ? true : false,
  };
}

/**
 * 解析一行 SSE：返回文本增量；空串表示该行无内容增量（如 role 帧）；
 * null 表示不是 data 行。
 */
function parseSseDelta(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload) return null;
  if (payload === SSE_DONE) return SSE_DONE;
  try {
    const parsed = JSON.parse(payload) as { choices?: { delta?: { content?: string } }[] };
    const delta = parsed.choices?.[0]?.delta?.content;
    return typeof delta === 'string' ? delta : '';
  } catch {
    return '';
  }
}

/**
 * 带超时的请求信号。
 *
 * 不用 AbortSignal.timeout()：它内部创建的定时器无法手动清理，
 * 在 Windows 上进程退出时会触发 libuv 断言
 * 「Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src/win/async.c, line 76」。
 * 这里用 AbortController + 可 unref 的定时器，并显式 clear，退出时不留悬空句柄。
 */
function timeoutSignal(ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  // unref：超时定时器本身不应阻止进程退出。
  if (typeof timer.unref === 'function') timer.unref();
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

export interface OpenAIProviderOptions {
  apiKey: string;
  model?: string;
  /** 默认 https://api.openai.com/v1，兼容 OpenAI 协议的网关可直接覆盖。 */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  temperature?: number;
  timeoutMs?: number;
  /** 默认 true；部分兼容网关不支持 response_format 时可关闭。 */
  jsonMode?: boolean;
  /**
   * 默认 true：决策无效/半 JSON 时追加严格提示并重试一次（本地小模型稳定性）。
   * 关闭后仅做本地容错解析，不发起第二次请求。
   */
  retryOnInvalid?: boolean;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

let callSeq = 0;

/**
 * OpenAI Chat Completions 兼容 Provider（非流式）。
 * 为兼容最小内核，采用「JSON 协议」而非原生 function calling：
 * 模型只输出 {"tool","arguments"} 或 {"done":true,"content"}。
 * 这样 tool 结果无需匹配 tool_call_id，任何兼容网关都能接入。
 */
export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = 'openai-compatible';
  /** 具体模型名：对外只读，供价目表按 provider+model 查单价。 */
  readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly temperature: number;
  private readonly timeoutMs: number;
  private readonly jsonMode: boolean;
  private readonly retryOnInvalid: boolean;

  constructor(private readonly options: OpenAIProviderOptions) {
    if (!options.apiKey) {
      throw new Error('OpenAICompatibleProvider 需要 apiKey');
    }
    this.model = options.model ?? 'gpt-4o-mini';
    this.baseUrl = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.temperature = options.temperature ?? 0;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.jsonMode = options.jsonMode ?? true;
    this.retryOnInvalid = options.retryOnInvalid ?? true;
  }

  /** 非流式请求体与流式请求体共用（仅 stream 字段不同）。 */
  private buildBody(request: LLMRequest, stream: boolean): Record<string, unknown> {
    return {
      model: this.model,
      temperature: this.temperature,
      ...(this.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      ...(stream ? { stream: true } : {}),
      messages: this.toChatMessages(request),
    };
  }

  /**
   * 流式决策：SSE 增量立即作为 text 事件发出；流结束后仍按既有 JSON 协议
   * 解析累积文本，最后发出 tool_call* → done。
   * 网关不支持 SSE 时自动回退为一次性 JSON 响应（仍产出完整事件序列）。
   */
  async *stream(request: LLMRequest): AsyncGenerator<StreamEvent> {
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${this.options.apiKey}`,
      },
      body: JSON.stringify(this.buildBody(request, true)),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const text = await response.text();
      yield { type: 'error', message: `LLM 请求失败 ${response.status}: ${text.slice(0, 500)}` };
      return;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!response.body || !contentType.includes('text/event-stream')) {
      // 网关忽略了 stream:true，按一次性 JSON 处理并展开为事件流。
      const text = await response.text();
      yield* eventsFromResponse(this.parseContent(this.extractContent(text), request.step));
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let finished = false;
    /**
     * 协议 JSON 是否已经开始：本项目的决策协议要求模型只输出一个 JSON 对象
     * （{"tool":...} 或 {"done":true,"content":...}），它不是给用户看的回答。
     * 因此增量一旦显示为 JSON 开头就不再作为文本推给前端，否则用户会在对话里
     * 看到一串 {"tool":"list_dir","arguments":...} 的原始决策，却看不到最终结论。
     * 真正的回答由收工时的 done 帧（response.content）交给前端呈现。
     */
    let suppressText = false;

    /** 累积增量并按「是否已进入 JSON」决定要不要作为可见文本发出。 */
    const visibleDelta = (delta: string): StreamEvent | undefined => {
      content += delta;
      if (suppressText) return undefined;
      if (content.trimStart().startsWith('{')) {
        suppressText = true;
        return undefined;
      }
      return { type: 'text', delta };
    };

    try {
      while (!finished) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          const delta = parseSseDelta(line);
          if (delta === SSE_DONE) {
            finished = true;
            break;
          }
          if (delta) {
            const visible = visibleDelta(delta);
            if (visible) yield visible;
          }
          newline = buffer.indexOf('\n');
        }
      }
    } finally {
      reader.releaseLock();
    }

    for (const line of buffer.split('\n')) {
      const delta = parseSseDelta(line);
      if (delta === SSE_DONE || !delta) continue;
      const visible = visibleDelta(delta);
      if (visible) yield visible;
    }

    if (!content.trim()) {
      yield { type: 'error', message: 'LLM 流式返回空内容' };
      return;
    }

    /*
     * 流式路径此前缺少「严格重试」，与非流式 next() 不对称 ——
     * 畸形决策在流式下会被直接当结论显示给用户（问题记录，连续两轮复现）。
     * 这里补齐同样的兜底：一旦发现是「有 JSON 但形状不合法」，追加严格
     * JSON 提示重试一次；重试仍无效则如实报错，不再伪造一个「结论」。
     *
     * 重试用非流式请求：此时只需要最终那段 JSON，
     * 且已经 yield 过的 text 事件为空（JSON 开头已被 suppressText 拦下），
     * 不会出现「同一段话显示两遍」。
     */
    const probe = parseDecision(content);
    /*
     * 只对「有 JSON 但形状不合法」重试，不能对纯文本重试。
     * needsStrictRetry 对 no_json 也返回 true（非流式路径里模型本就只该输出 JSON），
     * 但流式路径允许模型边说边做：纯文本是正常回答，重试会把好答案变成报错。
     */
    const malformedDecision = probe.decision === null
      && (probe.reason === 'unknown_shape' || probe.reason === 'invalid_json');
    if (this.retryOnInvalid && malformedDecision) {
      try {
        const retried = await this.requestText({
          ...request,
          messages: [
            ...request.messages,
            { role: 'user', content: buildStrictRetryHint(content, probe.reason) },
          ],
        });
        const afterRetry = parseDecision(retried.content);
        if (afterRetry.decision) {
          yield* eventsFromResponse(this.parseContent(retried.content, request.step), { emitText: false });
          return;
        }
        yield {
          type: 'error',
          message:
            '模型连续两次没有输出合法的决策 JSON（缺少 tool 或 done 字段），本次未执行任何操作。' +
            '请换个说法重试，或在设置里换一个指令遵循更好的模型。',
        };
        return;
      } catch {
        // 重试请求本身失败：落到下面的既有路径，由调用方统一报错。
      }
    }

    const finalResponse = this.parseContent(content, request.step);
    yield* eventsFromResponse(finalResponse, { emitText: false });
  }

  /**
   * 单次 HTTP 请求，取出 choice 文本内容与可选 usage；网络/HTTP/响应体错误照旧抛出。
   * usage 缺失或字段非法时返回 undefined，由内核按 4 字符 ≈ 1 token 估算。
   */
  private async requestText(request: LLMRequest): Promise<{ content: string; usage?: TokenUsage }> {
    const body = this.buildBody(request, false);

    const guard = timeoutSignal(this.timeoutMs);
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: guard.signal,
    }).finally(() => guard.done());

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`LLM 请求失败 ${response.status}: ${text.slice(0, 500)}`);
    }

    let payload: {
      choices?: { message?: { content?: string } }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    try {
      payload = JSON.parse(text) as typeof payload;
    } catch {
      throw new Error(`LLM 返回非 JSON：${text.slice(0, 200)}`);
    }

    return {
      content: payload.choices?.[0]?.message?.content ?? '',
      ...(payload.usage === undefined ? {} : { usage: toTokenUsage(payload.usage) }),
    };
  }

  /**
   * 一次决策：先本地容错解析；仍无效且开启 retryOnInvalid 时，追加严格 JSON 提示重试一次。
   * 重试仍无效则按旧语义把最后文本当作最终消息，绝不无限重试、不新增工具。
   */
  async next(request: LLMRequest): Promise<LLMResponse> {
    const first = await this.requestText(request);
    let parsed = this.parseContent(first.content, request.step);

    if (this.retryOnInvalid) {
      const probe = parseDecision(first.content);
      if (needsStrictRetry(probe)) {
        const retryRequest: LLMRequest = {
          ...request,
          messages: [
            ...request.messages,
            { role: 'user', content: buildStrictRetryHint(first.content, probe.reason) },
          ],
        };
        const retried = await this.requestText(retryRequest);
        parsed = this.parseContent(retried.content, request.step);
        parsed = {
          ...parsed,
          repairNotice: parsed.repairNotice ? '一次重试后恢复' : '一次重试后仍按原文收工',
          // 重试是第二次真实请求：用量按两次累加，指标才与账单口径一致。
          ...(sumUsage(first.usage, retried.usage) === undefined
            ? {}
            : { usage: sumUsage(first.usage, retried.usage) }),
        };
        return parsed;
      }
    }

    return first.usage === undefined ? parsed : { ...parsed, usage: first.usage };
  }

  /** 从 Chat Completions 响应体中取出 choice 文本；解析失败时原样返回。 */
  private extractContent(text: string): string {
    try {
      const payload = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
      const content = payload.choices?.[0]?.message?.content;
      return typeof content === 'string' ? content : text;
    } catch {
      return text;
    }
  }

  private toChatMessages(request: LLMRequest): ChatMessage[] {
    return [
      { role: 'system', content: this.protocol(request.system, request.tools) },
      ...request.messages.map((message) => this.toChatMessage(message)),
    ];
  }

  private toChatMessage(message: LLMMessage): ChatMessage {
    if (message.role === 'tool') {
      return {
        role: 'user',
        content: `[工具结果 ${message.name ?? message.tool_call_id ?? ''}]\n${message.content}`,
      };
    }
    return { role: message.role, content: message.content };
  }

  private protocol(system: string, tools: ToolSpec[]): string {
    const specs = tools
      .map(
        (tool) =>
          `- 工具名 ${tool.name}（所属阶段 ${tool.stage}，阶段名不是工具名）: ${tool.description}\n  参数 JSON Schema: ${JSON.stringify(tool.parameters)}`,
      )
      .join('\n');
    return `${system}

## 输出协议
你只能输出一个 JSON 对象，不要 markdown 代码块，不要额外解释。严格 JSON：双引号、花括号闭合、无尾随逗号。
- 继续调用工具：{"tool":"<工具名>","arguments":{...}}；tool 必须严格等于下面「工具名」后面的那个名字（如 list_dir、read、bash），绝不可以是阶段名（survey/locate/understand/modify/verify），arguments 必须符合该工具的参数 JSON Schema。
- 任务完成：{"done":true,"content":"<最终说明>"}。
严禁输出半截 JSON、单引号键、工具名以外的文字、或把 JSON 包在代码块里。

done 条件（满足其一才 done）：bash 验证 exit_code=0 且目标达成；确认无需修改并说明依据；同文件同参数 edit 已达 2 次仍无新信息（禁止第 3 次 edit）。
禁止多余 edit：一次成功 edit 后先用 read/bash 验证，不要重复对同一文件同一 old_content/new_content 发起 edit。

可用工具：
${specs}`;
  }

  private parseContent(content: string, step: number): LLMResponse {
    const raw = content.trim();
    if (!raw) throw new Error('LLM 返回空内容');

    const result = parseDecision(raw);
    if (!result.decision) {
      /*
       * 解析失败必须分两种，不能一律当成最终答案。
       *
       * 问题记录：模型输出
       *   {"usr/bin/rm": "hi.html", "cwd": ".", "timeout_ms": 120000}
       * 这是个畸形决策 —— 模型想做 rm，却把命令写成了键名。
       * 旧实现在这里无条件 { done:true, content: raw }，于是这段 JSON
       * 被当成「结论」原样显示给用户：既没执行，又看不出哪里错了。
       *
       * 判据：有 JSON 结构但形状不合法（unknown_shape / invalid_json），
       * 说明模型是在输出决策而不是在回答用户 —— 这时绝不能当答案。
       * 只有「压根没有 JSON」（no_json）才是真的文本回答，保持原样返回。
       */
      const looksLikeDecision = result.reason === 'unknown_shape' || result.reason === 'invalid_json';
      if (looksLikeDecision) return { done: false, toolCalls: [], content: '' };
      return { done: true, content: raw, toolCalls: [] };
    }

    if (result.decision.kind === 'done') {
      const resp: LLMResponse = {
        done: true,
        content: result.decision.content || raw,
        toolCalls: [],
      };
      if (result.repaired) resp.repairNotice = '半 JSON 本地容错修复';
      return resp;
    }

    callSeq += 1;
    const call: ToolCall = {
      id: `openai_${step}_${callSeq}`,
      name: result.decision.tool,
      arguments: result.decision.arguments,
    };
    const resp: LLMResponse = { toolCalls: [call] };
    if (result.repaired) resp.repairNotice = '半 JSON 本地容错修复';
    return resp;
  }

  private extractJson(raw: string): string | null {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : raw;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) return null;
    return candidate.slice(start, end + 1);
  }
}
