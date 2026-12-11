import type { ChatHistoryMessage, SsePayload, WebRunPayload } from './client';
import { ApiError } from './client';
import { parseSseChunk } from '../lib/sse';

/**
 * 走 POST /api/run/stream：逐帧交给 onFrame，收到 done 帧返回整轮载荷。
 * 前置校验失败时服务端返回 JSON（不是 SSE），错误文案与一次性路径保持一致。
 * 传 options.signal 可在收到 done 帧之前中止请求（对话视图的停止按钮复用同一能力）。
 */
export async function streamRun(
  task: string,
  onFrame: (payload: SsePayload) => void,
  options?: {
    signal?: AbortSignal;
    root?: string;
    history?: ChatHistoryMessage[];
    /** 会话 id：带上它，这一轮会写进该会话文件，重启后历史还在。 */
    sessionId?: string;
  },
): Promise<WebRunPayload> {
  let res: Response;
  try {
    res = await fetch('/api/run/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // root 与服务端 /api/run 同义：侧栏切到子目录时，agent 的工具根目录跟着切。
      // history 是多轮上下文：不带它，模型每轮都从零开始，改口/追问都接不上。
      body: JSON.stringify({
        task,
        ...(options?.root && options.root !== '.' ? { root: options.root } : {}),
        ...(options?.history && options.history.length > 0 ? { history: options.history } : {}),
        // sessionId 已在服务端用于成本分解，这里复用它把对话落到该会话的文件里。
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      }),
      signal: options?.signal,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(0, 'NETWORK_ERROR', `请求 /api/run/stream 失败：${message}；检查后端是否仍在运行`);
  }

  if (!res.ok) {
    const raw = await res.text();
    let code = `HTTP_${res.status}`;
    let message = `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(raw) as { error?: { code?: string; message?: string } };
      if (parsed.error?.message) message = parsed.error.message;
      if (parsed.error?.code) code = parsed.error.code;
    } catch {
      // 非 JSON 错误体：沿用 HTTP 状态码文案。
    }
    throw new ApiError(res.status, code, message);
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    throw new ApiError(
      0,
      'STREAM_UNSUPPORTED',
      '浏览器不支持流式读取（缺 response.body.getReader），取消勾选「实时流式（SSE）」后重试',
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const parsed = parseSseChunk(buffer);
    buffer = parsed.rest;
    for (const frame of parsed.frames) {
      onFrame(frame.data);
      if (frame.data.type === 'error') {
        throw new ApiError(0, 'RUN_FAILED', frame.data.message);
      }
      if (frame.data.type === 'done') {
        return frame.data.run;
      }
    }
  }

  throw new ApiError(
    0,
    'STREAM_INTERRUPTED',
    'SSE 连接在收到 done 帧之前断开：检查服务端是否已退出，再重新运行',
  );
}
