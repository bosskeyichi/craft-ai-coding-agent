import {
  DshAdapterError,
  type DshAdapter,
  type DshToolCallResult,
} from './index';

/**
 * MCP（JSON-RPC 2.0）子集：只处理 initialize / tools/list / tools/call / ping。
 *
 * 纯函数：输入一行消息对象，输出响应对象；通知（无 id）返回 null。
 * 不做 IO、不起进程、不监听端口——真正的 stdio 循环由 DSH 侧或宿主脚本负责。
 */

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_NAME = 'coding-agent';

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

/** JSON-RPC 标准错误码（只用到其中四个）。 */
export const MCP_ERROR_CODES = {
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  ADAPTER_FAILED: -32000,
} as const;

function errorResponse(id: JsonRpcId, code: number, message: string, data?: Record<string, unknown>): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function successResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function toContent(result: DshToolCallResult): unknown {
  if (result.ok) {
    return {
      content: [{ type: 'text', text: result.text }],
      structuredContent: result.data,
      isError: false,
    };
  }
  return {
    content: [{ type: 'text', text: `[错误 ${result.code}] ${result.message}` }],
    structuredContent: { code: result.code, message: result.message },
    isError: true,
  };
}

/**
 * 处理一条 JSON-RPC 消息。
 * - 请求不是对象或缺 method → -32600
 * - 未知 method → -32601
 * - 参数不合法 / 未知工具 → -32602
 * - 适配器执行失败 → -32000，data.code 带稳定错误码
 */
export async function handleMcpRequest(
  adapter: DshAdapter,
  request: unknown,
): Promise<JsonRpcResponse | null> {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return errorResponse(null, MCP_ERROR_CODES.INVALID_REQUEST, 'JSON-RPC 消息必须是对象');
  }
  const message = request as JsonRpcRequest;
  const method = message.method;
  if (typeof method !== 'string' || method === '') {
    return errorResponse(message.id ?? null, MCP_ERROR_CODES.INVALID_REQUEST, '缺少 method');
  }

  // 通知：没有 id 就不回包。
  const isNotification = message.id === undefined;
  const id: JsonRpcId = message.id ?? null;

  if (method === 'initialize') {
    const result = {
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: MCP_SERVER_NAME, version: adapter.version },
      capabilities: { tools: {} },
    };
    return isNotification ? null : successResponse(id, result);
  }

  if (method === 'ping') {
    return isNotification ? null : successResponse(id, {});
  }

  if (method === 'tools/list') {
    return isNotification ? null : successResponse(id, { tools: adapter.listTools() });
  }

  if (method === 'tools/call') {
    const params = message.params;
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      return errorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, 'tools/call 需要 params 对象');
    }
    const { name, arguments: toolArgs } = params as { name?: unknown; arguments?: unknown };
    if (typeof name !== 'string' || name === '') {
      return errorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, 'tools/call 缺少 name');
    }
    try {
      const result = await adapter.callTool(name, toolArgs);
      if (result.ok) {
        return isNotification ? null : successResponse(id, toContent(result));
      }
      if (result.code === 'UNKNOWN_TOOL') {
        return errorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, result.message, { code: result.code });
      }
      if (result.code === 'INVALID_ARGUMENTS') {
        return errorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, result.message, { code: result.code });
      }
      return errorResponse(id, MCP_ERROR_CODES.ADAPTER_FAILED, result.message, { code: result.code });
    } catch (error) {
      if (error instanceof DshAdapterError) {
        return errorResponse(id, MCP_ERROR_CODES.ADAPTER_FAILED, error.message, { code: error.code });
      }
      return errorResponse(
        id,
        MCP_ERROR_CODES.ADAPTER_FAILED,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  return isNotification
    ? null
    : errorResponse(id, MCP_ERROR_CODES.METHOD_NOT_FOUND, `未知 method：${method}`);
}
