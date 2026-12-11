/**
 * MCP 服务管理器：加载配置、维护连接、注册工具到内核。
 *
 * 配置来源（优先级从高到低）：
 * 1) 显式传入的配置数组（测试与 CLI 用）
 * 2) 工作区根的 `.craft/mcp.json`（用户可自行添加，格式见 docs）
 *
 * 安全边界（对齐协议「human in the loop」要求）：
 * - 默认不启用任何 MCP 服务：必须用户显式写配置文件才生效；
 * - 命令与参数原样取自配置，本项目不做任何字符串拼接或 shell 解释；
 * - 启动失败只记入状态，不影响本地七工具，也不让整轮任务崩溃。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { McpClient } from './client';
import type { McpToolInfo } from './client';
import { loadMcpTools } from './tools';
import type { Stage, ToolDefinition } from '../tools/types';

/** 配置文件相对工作区根的默认位置。 */
export const MCP_CONFIG_RELATIVE = path.join('.craft', 'mcp.json');

/** 单个服务配置。 */
export interface McpServerConfig {
  /** 服务标识，用于工具名前缀；必须唯一。 */
  name: string;
  /** 启动命令。 */
  command: string;
  /** 命令参数。 */
  args?: string[];
  /** 工作目录（相对工作区根）；缺省即工作区根。 */
  cwd?: string;
  /** 环境变量增量。 */
  env?: Record<string, string>;
  /** 该服务全部工具的阶段归属；默认 understand。 */
  stage?: Stage;
  /** false 时不启用（便于临时关闭而不用删配置）。 */
  enabled?: boolean;
}

/** 单个服务的运行状态，供 UI 与 API 展示。 */
export interface McpServerStatus {
  name: string;
  /** connected=已握手可用；failed=启动或握手失败；disabled=配置里关掉；idle=尚未连接。 */
  state: 'idle' | 'connected' | 'failed' | 'disabled';
  /** 已注册的工具名（含前缀）。 */
  tools: string[];
  /** 握手得到的协议版本与服务端标识。 */
  protocolVersion?: string;
  serverInfo?: string;
  /** 失败原因（含子进程 stderr 尾部，便于排查）。 */
  error?: string;
}

interface Running {
  config: McpServerConfig;
  client: McpClient | null;
  status: McpServerStatus;
}

/** 校验配置形状；返回规范化后的数组与错误列表。 */
export function normalizeConfig(raw: unknown): { servers: McpServerConfig[]; errors: string[] } {
  const errors: string[] = [];
  const servers: McpServerConfig[] = [];
  if (!raw || typeof raw !== 'object') {
    return { servers, errors: ['配置必须是对象，形如 { "servers": [ ... ] }'] };
  }
  const list = (raw as { servers?: unknown }).servers;
  if (!Array.isArray(list)) {
    return { servers, errors: ['配置缺少 servers 数组'] };
  }
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object') {
      errors.push('servers[' + i + '] 不是对象');
      continue;
    }
    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const command = typeof entry.command === 'string' ? entry.command.trim() : '';
    if (!name) {
      errors.push('servers[' + i + '] 缺少 name');
      continue;
    }
    if (!command) {
      errors.push('servers[' + i + ']（' + name + '）缺少 command');
      continue;
    }
    if (seen.has(name)) {
      errors.push('服务名重复：' + name + '（只保留第一个）');
      continue;
    }
    seen.add(name);
    const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : [];
    const env: Record<string, string> = {};
    if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
      for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
        if (typeof v === 'string') env[k] = v;
      }
    }
    const stage = ['survey', 'locate', 'understand', 'modify', 'verify'].includes(String(entry.stage))
      ? (entry.stage as Stage)
      : undefined;
    servers.push({
      name,
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(typeof entry.cwd === 'string' && entry.cwd ? { cwd: entry.cwd } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(stage === undefined ? {} : { stage }),
      ...(entry.enabled === false ? { enabled: false } : {}),
    });
  }
  return { servers, errors };
}

/** 读取并解析工作区里的配置文件；文件不存在返回空配置（不是错误）。 */
export async function readConfigFile(root: string): Promise<{ servers: McpServerConfig[]; errors: string[]; found: boolean }> {
  const file = path.join(root, MCP_CONFIG_RELATIVE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return { servers: [], errors: [], found: false };
  }
  try {
    return { ...normalizeConfig(JSON.parse(text)), found: true };
  } catch (error) {
    return {
      servers: [],
      errors: ['配置文件不是合法 JSON：' + (error instanceof Error ? error.message : String(error))],
      found: true,
    };
  }
}

/**
 * 服务管理器。
 *
 * 刻意不做「后台自动重连」：MCP 服务端崩溃通常需要人看一眼 stderr，
 * 自动重连会把真正的故障掩盖成偶发超时。重连由用户显式触发（reload）。
 */
export class McpManager {
  private readonly running = new Map<string, Running>();
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** 从配置启动所有启用的服务；单个失败不影响其它服务。 */
  async startAll(configs: McpServerConfig[]): Promise<McpServerStatus[]> {
    for (const config of configs) {
      if (config.enabled === false) {
        this.running.set(config.name, { config, client: null, status: { name: config.name, state: 'disabled', tools: [] } });
        continue;
      }
      await this.startOne(config);
    }
    return this.statuses();
  }

  private async startOne(config: McpServerConfig): Promise<void> {
    const status: McpServerStatus = { name: config.name, state: 'idle', tools: [] };
    const cwd = config.cwd ? path.join(this.root, config.cwd) : this.root;
    const client = new McpClient({
      command: config.command,
      ...(config.args === undefined ? {} : { args: config.args }),
      cwd,
      ...(config.env === undefined ? {} : { env: config.env }),
      onExit: (reason) => {
        const now = this.running.get(config.name);
        if (now) {
          now.status = { ...now.status, state: 'failed', error: '服务端已退出：' + reason };
        }
      },
    });
    this.running.set(config.name, { config, client, status });

    try {
      const info = await client.connect();
      status.protocolVersion = info.protocolVersion;
      status.serverInfo = info.serverName + (info.serverVersion ? ' ' + info.serverVersion : '');
      status.state = 'connected';
      const { tools } = await loadMcpTools(client, config.name, config.stage === undefined ? {} : { stage: config.stage });
      status.tools = tools.map((t) => t.name);
      this.cachedTools.set(config.name, tools);
    } catch (error) {
      status.state = 'failed';
      const stderr = client.lastStderr;
      status.error = (error instanceof Error ? error.message : String(error)) + (stderr ? '\nstderr: ' + stderr : '');
      this.cachedTools.delete(config.name);
      await client.close().catch(() => undefined);
    }
  }

  private readonly cachedTools = new Map<string, ToolDefinition<Record<string, unknown>>[]>();

  /** 所有已连接服务注册的工具；直接展开进内核工具列表。 */
  tools(): ToolDefinition<Record<string, unknown>>[] {
    const out: ToolDefinition<Record<string, unknown>>[] = [];
    for (const [, items] of this.cachedTools) out.push(...items);
    return out;
  }

  /** 按服务取工具定义（测试与 UI 用）。 */
  toolsOf(server: string): ToolDefinition<Record<string, unknown>>[] {
    return [...(this.cachedTools.get(server) ?? [])];
  }

  statuses(): McpServerStatus[] {
    return [...this.running.values()].map((r) => ({ ...r.status, tools: [...r.status.tools] }));
  }

  /** 关闭全部连接并从注册表移除。 */
  async stopAll(): Promise<void> {
    const clients = [...this.running.values()].map((r) => r.client).filter((c): c is McpClient => c !== null);
    this.running.clear();
    this.cachedTools.clear();
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  }

  /**
   * 重新加载：关闭现有连接并按配置重启。
   * 用于配置变更或服务端崩溃后的人工重试。
   */
  async reload(configs: McpServerConfig[]): Promise<McpServerStatus[]> {
    await this.stopAll();
    return this.startAll(configs);
  }
}
