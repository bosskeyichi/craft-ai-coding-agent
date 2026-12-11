/**
 * 把 MCP 服务端的工具转成本项目的 ToolDefinition。
 *
 * 设计取舍：
 * - 阶段归属：MCP 工具对内核是黑盒，无法自动判断它改不改文件。
 *   因此默认归 `understand`（只读语义最安全）；调用方可通过 stageOf 覆盖。
 *   绝不默认归 `modify`——那会让「未验证的第三方工具」看起来像已确认的写操作。
 * - 命名：MCP 工具名可能与本项目七工具重名。统一加服务前缀 `mcp__<server>__<tool>`，
 *   避免覆盖既有工具，也让人一眼看出它来自外部。
 * - 参数：MCP 的 inputSchema 是标准 JSON Schema，字段形态与本项目 ToolParameterSchema
 *   接近但不完全相同（前者允许嵌套/anyOf）。这里做保守映射：只取对象顶层属性，
 *   无法识别的类型降级为 string 并在描述里注明，宁可让模型看到近似说明，
 *   也不要伪造一个它其实不支持的 schema。
 */
import type { Stage, ToolDefinition, ToolParameterSchema, ToolParameterSpec, ToolResult } from '../tools/types';
import { fail, succeed } from '../tools/types';
import type { McpClient, McpToolInfo } from './client';
import { McpError } from './client';

/** 工具名前缀：`mcp__fs__read_file`。 */
export const MCP_TOOL_PREFIX = 'mcp__';

/** MCP 工具名允许的字符（协议未强制，这里跟随常见实现的保守集合）。 */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

export interface McpToolAdapterOptions {
  /** 服务标识，用于拼工具名前缀。 */
  server: string;
  /** 已握手的客户端。 */
  client: McpClient;
  /** 阶段归属；默认 understand。 */
  stage?: Stage;
  /** 单个工具可调用性过滤；返回 false 的工具不注册。 */
  accept?: (tool: McpToolInfo) => boolean;
}

/** 把 MCP 的 inputSchema 保守转成本项目的参数说明。 */
export function toParameterSchema(inputSchema: Record<string, unknown> | undefined): ToolParameterSchema {
  const properties: ToolParameterSchema['properties'] = {};
  const required: string[] = [];

  const schema = inputSchema ?? {};
  const rawProps = schema.properties;
  if (rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
    for (const [key, value] of Object.entries(rawProps as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const prop = value as Record<string, unknown>;
      // JSON Schema 的类型可能是字符串或字符串数组；数组取第一个可识别项。
      let type = typeof prop.type === 'string' ? prop.type : '';
      if (!type && Array.isArray(prop.type)) {
        type = prop.type.find((t): t is string => typeof t === 'string') ?? '';
      }
      // 未知/复合类型降级为 string，并在描述里写清楚来源，避免误导模型传对象。
      const known = ['string', 'number', 'integer', 'boolean', 'array', 'object'];
      if (!known.includes(type)) type = 'string';
      const description =
        (typeof prop.description === 'string' ? prop.description : '') ||
        (known.includes(type) ? '' : '（服务端 schema 为复合类型，此处按字符串传递）');
      // 按目标结构逐字段构造，不用宽泛断言（否则会掩盖类型不匹配）。
      const spec: ToolParameterSpec = { type, description: description || '（无说明）' };
      if (prop.default !== undefined) spec.default = prop.default;
      if (Array.isArray(prop.enum)) {
        const enums = prop.enum.filter((v): v is string => typeof v === 'string');
        if (enums.length > 0) spec.enum = enums;
      }
      properties[key] = spec;
    }
  }

  if (Array.isArray(schema.required)) {
    for (const item of schema.required) {
      if (typeof item === 'string') required.push(item);
    }
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

/** 生成对外安全工具名：`mcp__<server>__<tool>`。 */
export function mcpToolName(server: string, tool: string): string {
  const cleanServer = SAFE_NAME.test(server) ? server : 'server';
  const cleanTool = SAFE_NAME.test(tool) ? tool : tool.replace(/[^A-Za-z0-9._-]/g, '_');
  return MCP_TOOL_PREFIX + cleanServer + '__' + cleanTool;
}

/**
 * 把一个 MCP 工具包成 ToolDefinition。
 *
 * 失败语义：协议层的 isError=true 与 RPC 错误都转成结构化失败，
 * 让内核把失败原因喂回模型（与本地七工具完全一致），而不是抛异常打断整轮。
 */
export function toToolDefinition(tool: McpToolInfo, options: McpToolAdapterOptions): ToolDefinition<Record<string, unknown>> {
  const stage = options.stage ?? 'understand';
  const externalName = mcpToolName(options.server, tool.name);
  const label = tool.title ?? tool.name;

  return {
    name: externalName,
    stage,
    description:
      (tool.description ? tool.description + '\n' : '') +
      '（外部 MCP 工具：' + label + '，来自服务 ' + options.server + '）',
    parameters: toParameterSchema(tool.inputSchema),
    async run(args): Promise<ToolResult> {
      if (!options.client.isConnected) {
        return fail(stage, externalName, {
          code: 'MCP_NOT_CONNECTED',
          message: 'MCP 服务 ' + options.server + ' 未连接，无法调用 ' + tool.name,
          hint: '稍后重试，或检查该服务端进程是否已退出',
        });
      }
      try {
        const result = await options.client.callTool(tool.name, args ?? {});
        if (result.isError) {
          return fail(stage, externalName, {
            code: 'MCP_TOOL_ERROR',
            message: result.text || 'MCP 工具返回失败',
            hint: '这是服务端报告的业务失败，可按其说明调整参数后重试',
          });
        }
        return succeed(stage, externalName, { server: options.server, tool: tool.name, content: result.content }, result.text);
      } catch (error) {
        const code = error instanceof McpError ? error.code : 'MCP_CALL_FAILED';
        return fail(stage, externalName, {
          code,
          message: error instanceof Error ? error.message : String(error),
          hint: 'MCP 调用失败通常是服务端崩溃或超时；可检查其 stderr 日志',
        });
      }
    },
  };
}

/**
 * 一次完成「列工具 + 转定义」。
 *
 * accept 过滤在转换之前，避免为用不到的工具浪费转换。
 */
export async function loadMcpTools(
  client: McpClient,
  server: string,
  options: { stage?: Stage; accept?: (tool: McpToolInfo) => boolean } = {},
): Promise<{ tools: ToolDefinition<Record<string, unknown>>[]; skipped: string[] }> {
  const infos = await client.listTools();
  const tools: ToolDefinition<Record<string, unknown>>[] = [];
  const skipped: string[] = [];
  for (const info of infos) {
    if (options.accept && !options.accept(info)) {
      skipped.push(info.name);
      continue;
    }
    tools.push(toToolDefinition(info, { server, client, ...(options.stage === undefined ? {} : { stage: options.stage }) }));
  }
  return { tools, skipped };
}
