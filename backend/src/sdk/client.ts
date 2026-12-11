import type { SessionRecord } from '../session-store';
import type { SseEventName, SsePayload, WebRunPayload } from '../web/server';

/**
 * HTTP/SSE 客户端：宿主用它连一个已经跑起来的 coding-agent Web 服务。
 *
 * 边界：
 * - 契约同源：run 走 POST /api/run，stream 走 POST /api/run/stream，载荷都来自 WebRunPayload；
 * - 切帧规则与前端 parseSseChunk 一致（空行切帧、event:/data: 各一行、残帧留缓冲）；
 * - 不读环境变量、不读密钥；只请求 baseUrl 下的已知路径；不新增任何工具。
 */

export interface HttpClientOptions {
  /** 服务地址，例如 'http://127.0.0.1:8787'；末尾斜杠自动去掉。 */
  baseUrl: string;
  /** 注入 fetch（默认全局 fetch），便于测试或接入自定义 agent。 */
  fetch?: typeof fetch;
  /** 单次请求超时毫秒，默认 120000；0 表示不设超时。 */
  timeoutMs?: number;
}

export interface RunOptions {
  /** 本轮步数上限，透传给服务端 maxSteps。 */
  maxSteps?: number;
  /** 逐帧回调（start / text / tool_call / step / done / error 原样）。 */
  onEvent?: (payload: SsePayload) => void;
  /** 外部取消信号：中断 fetch 流，stream() 抛 HTTP_CLIENT_ABORTED。 */
  signal?: AbortSignal;
}

export interface RunStreamResult {
  /** done 帧的 run，与 POST /api/run 的 run 完全一致。 */
  run: WebRunPayload;
  /** 本次收到的全部帧（按到达顺序），便于回放或调试。 */
  events: SsePayload[];
}

export interface SdkSessionSummary {
  name: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  lastTask?: string;
  lastStatus?: 'completed' | 'max_steps' | 'error';
  error?: string;
}

/** /api/health 的运行计数：与 src/web/observability.ts 的 RunCounters 同源。 */
export interface HealthRunCounters {
  total: number;
  completed: number;
  max_steps: number;
  failed: number;
  running: number;
}

/** 健康检查响应：ok / version / tools 为既有字段，uptime_ms 与 runs 为只读可观测字段。 */
export interface HealthResponse {
  ok: true;
  version: number;
  tools: string[];
  uptime_ms: number;
  runs: HealthRunCounters;
}

export interface HttpClient {
  readonly baseUrl: string;
  health(): Promise<HealthResponse>;
  run(task: string, options?: RunOptions): Promise<WebRunPayload>;
  stream(task: string, options?: RunOptions): Promise<RunStreamResult>;
  sessions: {
    list(): Promise<SdkSessionSummary[]>;
    read(name: string): Promise<SessionRecord>;
    delete(name: string): Promise<string>;
  };
  /** 幂等；只中断内部在途请求，不发任何 HTTP 请求。 */
  close(): void;
}

export type HttpClientErrorCode = string;

/** 统一错误：非 2xx、运行期 error 帧、网络失败、取消都收敛成这一个类型。 */
export class HttpClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: HttpClientErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HttpClientError';
  }
}

/** 单帧：事件名 + 已解析的 data。 */
export interface ParsedSseFrame {
  event: SseEventName | string;
  data: Record<string, unknown>;
}

/**
 * 把累积缓冲切成完整 SSE 帧。规则与前端 parseSseChunk 逐字一致：
 * 帧以空行（\n\n）结束，帧内 event:/data: 各一行，data 为单行 JSON，残帧留在 rest 里。
 */
export function parseSseFrames(buffer: string): { frames: ParsedSseFrame[]; rest: string } {
  const frames: ParsedSseFrame[] = [];
  let rest = buffer;
  let index = rest.indexOf('\n\n');
  while (index !== -1) {
    const raw = rest.slice(0, index);
    rest = rest.slice(index + 2);
    let event = 'message';
    let data = '';
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) {
      frames.push({ event, data: JSON.parse(data) as Record<string, unknown> });
    }
    index = rest.indexOf('\n\n');
  }
  return { frames, rest };
}

/** 从错误响应里提取稳定错误码；拿不到 JSON 时退回 HTTP_<status>。 */
async function toHttpError(response: Response): Promise<HttpClientError> {
  let code = `HTTP_${response.status}`;
  let message = `请求失败：HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    if (body && typeof body.error === 'object' && body.error) {
      if (typeof body.error.code === 'string' && body.error.code) code = body.error.code;
      if (typeof body.error.message === 'string' && body.error.message) message = body.error.message;
    }
  } catch {
    // 非 JSON 响应：保留 HTTP_<status> 兜底。
  }
  return new HttpClientError(response.status, code, message);
}

function ensureTask(task: string): string {
  const text = typeof task === 'string' ? task.trim() : '';
  if (!text) throw new HttpClientError(0, 'EMPTY_TASK', '任务描述不能为空');
  return text;
}

function ensureName(name: string): string {
  if (typeof name !== 'string' || !name.trim()) {
    throw new HttpClientError(0, 'INVALID_SESSION_NAME', '会话名不能为空');
  }
  return encodeURIComponent(name.trim());
}

/** 创建客户端：所有方法都是「一个请求 → 一个结果」，无隐式重试。 */
export function createHttpClient(options: HttpClientOptions): HttpClient {
  if (!options || typeof options !== 'object') {
    throw new HttpClientError(0, 'INVALID_OPTIONS', 'createHttpClient 需要 options 对象');
  }
  const rawBase = typeof options.baseUrl === 'string' ? options.baseUrl.trim() : '';
  if (!rawBase) {
    throw new HttpClientError(0, 'INVALID_OPTIONS', 'baseUrl 必须是非空字符串');
  }
  const baseUrl = rawBase.replace(/\/+$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new HttpClientError(0, 'INVALID_OPTIONS', '当前运行环境没有 fetch，请通过 options.fetch 注入');
  }
  const timeoutMs = options.timeoutMs ?? 120000;
  const controllers = new Set<AbortController>();

  /** 组合超时与外部 signal；返回本次请求的 signal 与清理函数。 */
  function makeSignal(external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    controllers.add(controller);
    const onAbort = () => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', onAbort, { once: true });
    }
    const timer =
      timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    return {
      signal: controller.signal,
      cleanup: () => {
        if (timer) clearTimeout(timer);
        external?.removeEventListener('abort', onAbort);
        controllers.delete(controller);
      },
    };
  }

  /** 统一把 fetch 抛出的异常转成 HttpClientError。 */
  function wrapFetchError(error: unknown): HttpClientError {
    if (error instanceof HttpClientError) return error;
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError') {
      return new HttpClientError(0, 'HTTP_CLIENT_ABORTED', '请求已取消（超出超时或被调用方中断）');
    }
    const message = error instanceof Error ? error.message : String(error);
    return new HttpClientError(0, 'NETWORK_ERROR', `无法连接到服务：${message}`);
  }

  async function requestJson<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    const scoped = makeSignal(signal);
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, { ...init, signal: scoped.signal });
    } catch (error) {
      scoped.cleanup();
      throw wrapFetchError(error);
    }
    scoped.cleanup();
    if (!response.ok) throw await toHttpError(response);
    try {
      return (await response.json()) as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HttpClientError(response.status, 'INVALID_JSON', `响应不是合法 JSON：${message}`);
    }
  }

  const jsonInit = (task: string, runOptions: RunOptions): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      task,
      ...(runOptions.maxSteps === undefined ? {} : { maxSteps: runOptions.maxSteps }),
    }),
  });

  return {
    baseUrl,

    async health() {
      return requestJson<HealthResponse>('/api/health', {
        method: 'GET',
      });
    },

    async run(task, runOptions = {}) {
      const text = ensureTask(task);
      const body = await requestJson<{ ok: true; run: WebRunPayload }>(
        '/api/run',
        jsonInit(text, runOptions),
        runOptions.signal,
      );
      return body.run;
    },

    async stream(task, runOptions = {}) {
      const text = ensureTask(task);
      const scoped = makeSignal(runOptions.signal);
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/api/run/stream`, {
          ...jsonInit(text, runOptions),
          signal: scoped.signal,
        });
      } catch (error) {
        scoped.cleanup();
        throw wrapFetchError(error);
      }
      if (!response.ok) {
        scoped.cleanup();
        throw await toHttpError(response);
      }
      if (!response.body) {
        scoped.cleanup();
        throw new HttpClientError(response.status, 'NO_STREAM_BODY', '响应没有可读的 body（缺少流式支持）');
      }

      const events: SsePayload[] = [];
      let buffer = '';
      let finalRun: WebRunPayload | undefined;
      const decoder = new TextDecoder('utf-8');
      const reader = response.body.getReader();

      const handle = (frame: ParsedSseFrame): void => {
        const payload = frame.data as unknown as SsePayload;
        // 事件名与 data.type 同源；以帧名为准，避免服务端字段漂移导致漏判。
        if (frame.event !== payload.type) {
          (payload as { type: string }).type = frame.event;
        }
        events.push(payload);
        runOptions.onEvent?.(payload);
        if (payload.type === 'error') {
          throw new HttpClientError(200, 'RUN_FAILED', payload.message);
        }
        if (payload.type === 'done') finalRun = payload.run;
      };

      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const parsed = parseSseFrames(buffer);
          buffer = parsed.rest;
          for (const frame of parsed.frames) handle(frame);
          if (finalRun) break;
        }
      } catch (error) {
        throw wrapFetchError(error);
      } finally {
        scoped.cleanup();
        // done 之后主动断开，避免服务端保持连接、也避免 use-after-free 的读取。
        void reader.cancel().catch(() => undefined);
      }

      if (!finalRun) {
        throw new HttpClientError(200, 'STREAM_INCOMPLETE', 'SSE 连接结束但没有收到 done 帧');
      }
      return { run: finalRun, events };
    },

    sessions: {
      async list() {
        const body = await requestJson<{ ok: true; sessions: SdkSessionSummary[] }>('/api/sessions', {
          method: 'GET',
        });
        return body.sessions;
      },
      async read(name) {
        const body = await requestJson<{ ok: true; session: SessionRecord }>(
          `/api/sessions/${ensureName(name)}`,
          { method: 'GET' },
        );
        return body.session;
      },
      async delete(name) {
        const body = await requestJson<{ ok: true; deleted: string }>(
          `/api/sessions/${ensureName(name)}`,
          { method: 'DELETE' },
        );
        return body.deleted;
      },
    },

    close() {
      for (const controller of [...controllers]) {
        controller.abort();
        controllers.delete(controller);
      }
    },
  };
}
