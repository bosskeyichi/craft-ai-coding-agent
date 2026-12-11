import type { LLMProvider } from '../backend/src/llm/provider';
import type { HostSessionInfo, HostTaskResult } from '../backend/src/host/api';
import type { ExtensionDescriptor, ExtensionKind } from '../backend/src/extensions/registry';
import { listExtensionTools, listExtensions } from '../backend/src/extensions/registry';

/**
 * DSH 适配层：把内核的四个能力包装成 DSH（MCP）能直接调用的工具。
 *
 * 边界：
 * - 只做适配不改内核：run / stream / session 全部委托给宿主端口，extension 只读扩展注册表；
 * - 不新增内核工具：对外工具名是调用入口，八工具 / 七工具集合都不受影响；
 * - 不读环境变量、不联网、不起进程：Provider 与 HTTP 客户端由宿主注入；
 * - 不 import 任何 dsh-* 包，测试不依赖真实 DSH。
 */

export const DSH_ADAPTER_VERSION = '0.1.0';

/** 对外恰好四个工具，顺序与 manifest 一致。 */
export const DSH_TOOL_NAMES = [
  'coding_agent_run',
  'coding_agent_stream',
  'coding_agent_session',
  'coding_agent_extension',
] as const;

export type DshToolName = (typeof DSH_TOOL_NAMES)[number];

export type DshAdapterErrorCode =
  | 'INVALID_ARGUMENTS'
  | 'UNKNOWN_TOOL'
  | 'PROVIDER_REQUIRED'
  | 'HTTP_CLIENT_REQUIRED'
  | 'HOST_ERROR';

/** 适配层自身的稳定错误：code 供 MCP 层映射到 JSON-RPC error.data。 */
export class DshAdapterError extends Error {
  constructor(
    readonly code: DshAdapterErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DshAdapterError';
  }
}

export interface DshJsonSchema {
  type: 'object';
  properties: Record<string, { type: string; description: string; enum?: string[] }>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface DshToolDescriptor {
  name: DshToolName;
  description: string;
  inputSchema: DshJsonSchema;
}

/** 宿主端口：默认接 src/host/api.ts，测试可注入替身。 */
export interface DshHostPort {
  createAgentSession(options: {
    root: string;
    createProvider: () => LLMProvider;
    maxSteps?: number;
    id?: string;
  }): string;
  runTask(
    sessionId: string,
    task: string,
    options?: { maxSteps?: number },
  ): Promise<HostTaskResult>;
  listSessions(): HostSessionInfo[];
  closeSession(sessionId: string): boolean;
}

export interface DshStreamResult {
  run: unknown;
  events: unknown[];
}

/** 流式端口：接 src/sdk/client.ts 的 stream()，适配层不自己拼 HTTP。 */
export interface DshStreamPort {
  stream(task: string, options?: { maxSteps?: number; baseUrl?: string }): Promise<DshStreamResult>;
}

export interface DshAdapterOptions {
  host: DshHostPort;
  /** 新建会话时必须注入；缺省时 run 返回 PROVIDER_REQUIRED。 */
  createProvider?: () => LLMProvider;
  /** 流式能力端口；缺省时 stream 返回 HTTP_CLIENT_REQUIRED。 */
  stream?: DshStreamPort;
  /** 新建会话的默认工作区；host 侧仍自己做路径约束。 */
  defaultRoot?: string;
  /** 新建会话默认步数上限。 */
  defaultMaxSteps?: number;
}

export interface DshToolCallOk {
  ok: true;
  /** 给模型读的一行 JSON 文本。 */
  text: string;
  /** 给宿主直接消费的结构化数据。 */
  data: Record<string, unknown>;
}

export interface DshToolCallFailure {
  ok: false;
  code: DshAdapterErrorCode;
  message: string;
}

export type DshToolCallResult = DshToolCallOk | DshToolCallFailure;

export interface DshAdapter {
  readonly version: string;
  listTools(): DshToolDescriptor[];
  callTool(name: string, args: unknown): Promise<DshToolCallResult>;
}

const TOOL_DESCRIPTORS: DshToolDescriptor[] = [
  {
    name: 'coding_agent_run',
    description:
      '在指定工作区跑一轮五阶段 Coding Agent 任务，返回 turn/status/steps。不传 sessionId 时自动新建会话。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务描述（自然语言），不能为空' },
        root: { type: 'string', description: '工作区根目录；缺省用适配器默认值' },
        sessionId: { type: 'string', description: '已有会话 ID；缺省则新建' },
        maxSteps: { type: 'integer', description: '本轮步数上限，缺省用适配器默认值' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'coding_agent_stream',
    description:
      '以 SSE 方式跑一轮任务并收集全部帧，返回 done 帧的 run 与按序事件数组。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务描述，不能为空' },
        baseUrl: { type: 'string', description: '目标 Web 服务地址，缺省由宿主端口决定' },
        maxSteps: { type: 'integer', description: '本轮步数上限' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'coding_agent_session',
    description: '列出现有会话，或关闭指定会话。字段与会话 API 同源，不含绝对路径。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list 或 close', enum: ['list', 'close'] },
        sessionId: { type: 'string', description: 'action=close 时必填' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'coding_agent_extension',
    description: '只读列出已注册扩展与内核七工具；不注册、不注销、不派发钩子。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          description: '按类型过滤：tool / panel / provider；缺省返回全部',
          enum: ['tool', 'panel', 'provider'],
        },
      },
      additionalProperties: false,
    },
  },
];

function fail(code: DshAdapterErrorCode, message: string): DshToolCallFailure {
  return { ok: false, code, message };
}

function asObject(args: unknown, toolName: string): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new DshAdapterError('INVALID_ARGUMENTS', `${toolName} 的 arguments 必须是对象`);
  }
  return args as Record<string, unknown>;
}

function requireString(source: Record<string, unknown>, key: string, toolName: string): string {
  const value = source[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DshAdapterError('INVALID_ARGUMENTS', `${toolName} 缺少必填字符串参数：${key}`);
  }
  return value.trim();
}

function optionalPositiveInt(
  source: Record<string, unknown>,
  key: string,
  toolName: string,
): number | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new DshAdapterError('INVALID_ARGUMENTS', `${toolName} 的 ${key} 必须是正整数`);
  }
  return value;
}

/** 把宿主异常收敛成稳定错误码，原 message 保留便于定位。 */
async function guard<T>(run: () => Promise<T> | T): Promise<T | DshToolCallFailure> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DshAdapterError) return fail(error.code, error.message);
    return fail('HOST_ERROR', error instanceof Error ? error.message : String(error));
  }
}

export function createDshAdapter(options: DshAdapterOptions): DshAdapter {
  if (!options || typeof options !== 'object' || !options.host) {
    throw new DshAdapterError('INVALID_ARGUMENTS', 'createDshAdapter 需要 host 端口');
  }
  const { host } = options;
  const defaultRoot = options.defaultRoot ?? process.cwd();
  const defaultMaxSteps = options.defaultMaxSteps ?? 20;

  async function runTool(args: unknown): Promise<DshToolCallResult> {
    return guard(async () => {
      const input = asObject(args, 'coding_agent_run');
      const task = requireString(input, 'task', 'coding_agent_run');
      const maxSteps = optionalPositiveInt(input, 'maxSteps', 'coding_agent_run');
      const root = typeof input.root === 'string' && input.root.trim() !== ''
        ? input.root.trim()
        : defaultRoot;

      let sessionId: string;
      const provided = input.sessionId;
      if (provided === undefined) {
        if (!options.createProvider) {
          return fail('PROVIDER_REQUIRED', '新建会话需要宿主注入 createProvider');
        }
        sessionId = host.createAgentSession({
          root,
          createProvider: options.createProvider,
          maxSteps: maxSteps ?? defaultMaxSteps,
        });
      } else if (typeof provided === 'string' && provided.trim() !== '') {
        sessionId = provided.trim();
      } else {
        return fail('INVALID_ARGUMENTS', 'coding_agent_run 的 sessionId 必须是非空字符串');
      }

      const result = await host.runTask(
        sessionId,
        task,
        maxSteps === undefined ? {} : { maxSteps },
      );
      const data: Record<string, unknown> = {
        sessionId: result.sessionId,
        turn: result.turn,
        status: result.status,
        steps: result.steps,
        ...(result.finalMessage === undefined ? {} : { finalMessage: result.finalMessage }),
        ...(result.error === undefined ? {} : { error: result.error }),
      };
      return { ok: true as const, text: JSON.stringify(data), data };
    });
  }

  async function streamTool(args: unknown): Promise<DshToolCallResult> {
    return guard(async () => {
      const input = asObject(args, 'coding_agent_stream');
      const task = requireString(input, 'task', 'coding_agent_stream');
      const maxSteps = optionalPositiveInt(input, 'maxSteps', 'coding_agent_stream');
      const baseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() !== ''
        ? input.baseUrl.trim()
        : undefined;
      if (!options.stream) {
        return fail('HTTP_CLIENT_REQUIRED', 'coding_agent_stream 需要宿主注入 stream 端口');
      }
      const result = await options.stream.stream(task, {
        ...(maxSteps === undefined ? {} : { maxSteps }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
      });
      const data: Record<string, unknown> = { run: result.run, events: result.events };
      return { ok: true as const, text: JSON.stringify(data), data };
    });
  }

  async function sessionTool(args: unknown): Promise<DshToolCallResult> {
    return guard(async () => {
      const input = asObject(args, 'coding_agent_session');
      const action = requireString(input, 'action', 'coding_agent_session');
      if (action === 'list') {
        // 绝对路径对 DSH 无用且会泄露本机目录，摘要里统一去掉 root。
        const sessions = host.listSessions().map((session) => ({
          id: session.id,
          turns: session.turns,
          running: session.running,
          toolNames: [...session.toolNames],
          createdAt: session.createdAt,
          historyMessages: session.historyMessages,
        }));
        const data: Record<string, unknown> = { sessions };
        return { ok: true as const, text: JSON.stringify(data), data };
      }
      if (action === 'close') {
        const sessionId = requireString(input, 'sessionId', 'coding_agent_session');
        const closed = host.closeSession(sessionId);
        const data: Record<string, unknown> = { sessionId, closed };
        return { ok: true as const, text: JSON.stringify(data), data };
      }
      return fail('INVALID_ARGUMENTS', `coding_agent_session 的 action 只能是 list 或 close（收到 ${action}）`);
    });
  }

  async function extensionTool(args: unknown): Promise<DshToolCallResult> {
    return guard(async () => {
      const input = asObject(args, 'coding_agent_extension');
      const kind = input.kind;
      let extensions: ExtensionDescriptor[];
      if (kind === undefined) {
        extensions = listExtensions();
      } else if (kind === 'tool' || kind === 'panel' || kind === 'provider') {
        extensions = listExtensions(kind as ExtensionKind);
      } else {
        return fail('INVALID_ARGUMENTS', `coding_agent_extension 的 kind 不合法：${JSON.stringify(kind)}`);
      }
      const tools = listExtensionTools();
      const data: Record<string, unknown> = { tools, extensions };
      return { ok: true as const, text: JSON.stringify(data), data };
    });
  }

  return {
    version: DSH_ADAPTER_VERSION,
    listTools(): DshToolDescriptor[] {
      // 返回副本，避免调用方就地改掉描述表。
      return TOOL_DESCRIPTORS.map((tool) => ({
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: { ...tool.inputSchema.properties },
          ...(tool.inputSchema.required === undefined
            ? {}
            : { required: [...tool.inputSchema.required] }),
        },
      }));
    },
    async callTool(name: string, args: unknown): Promise<DshToolCallResult> {
      if (!DSH_TOOL_NAMES.includes(name as DshToolName)) {
        return fail('UNKNOWN_TOOL', `未知工具：${String(name)}（可用：${DSH_TOOL_NAMES.join(', ')}）`);
      }
      switch (name as DshToolName) {
        case 'coding_agent_run':
          return runTool(args);
        case 'coding_agent_stream':
          return streamTool(args);
        case 'coding_agent_session':
          return sessionTool(args);
        default:
          return extensionTool(args);
      }
    },
  };
}
