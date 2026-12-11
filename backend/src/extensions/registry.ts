import type { ToolDefinition } from '../tools/types';
import { defaultTools } from '../tools/registry';
import type { AgentStep } from '../agent/loop';
import type { LLMProvider } from '../llm/provider';
import { PROVIDER_NAME_PATTERN } from '../llm/registry';

/**
 * 扩展点注册表：把「新增能力」从「改内核」变成「注册扩展」。
 *
 * 边界（P0）：扩展只能增强已有能力，不能扩张工具集合。
 * - 三类扩展：tool / panel / provider，一类只做一件事；
 * - tool 类扩展必须挂在七工具之一上，第 8 个工具一律拒绝；
 * - 钩子只观察不改写，返回值被丢弃，异常被隔离；
 * - 纯内存：不读写文件、不联网、不读环境变量。
 */

export const EXTENSION_KINDS = ['tool', 'panel', 'provider'] as const;
export type ExtensionKind = (typeof EXTENSION_KINDS)[number];

export const EXTENSION_HOOKS = ['onSessionStart', 'onStep', 'onEvent'] as const;
export type ExtensionHookName = (typeof EXTENSION_HOOKS)[number];

/** 七工具名字：从内核注册表派生，扩展点任何操作都不得改变它。 */
export const CORE_TOOL_NAMES: readonly string[] = defaultTools.map((tool) => tool.name);

export type ExtensionErrorCode =
  | 'INVALID_EXTENSION'
  | 'DUPLICATE_EXTENSION'
  | 'RESERVED_TOOL_NAME'
  | 'TOOL_BOUNDARY_VIOLATION'
  | 'INVALID_PANEL'
  | 'INVALID_PROVIDER';

export class ExtensionRegistryError extends Error {
  constructor(
    readonly code: ExtensionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ExtensionRegistryError';
  }
}

/** 钩子上下文：只带观察所需字段，不带任何可回写的通道。 */
export interface ExtensionHookContext {
  sessionId?: string;
  root?: string;
  step?: AgentStep;
  /** StreamEvent 或 HostEvent 原对象；用 unknown 避免反向依赖宿主模块。 */
  event?: unknown;
}

/** 钩子返回值一律忽略：扩展只能观察，不能改内核状态。 */
export type ExtensionHook = (context: ExtensionHookContext) => void | Promise<void>;

/** UI 面板扩展：只提供文本行渲染，不注册端点、不发请求。 */
export interface ExtensionPanel {
  id: string;
  title: string;
  /** 关联的视图 id，供宿主决定挂载位置；缺省表示由宿主自行安排。 */
  view?: string;
  render?: (lines: readonly string[]) => string;
}

/** Provider 扩展：只登记名字与创建函数，密钥仍由工厂自己读环境变量。 */
export interface ExtensionProvider {
  name: string;
  create: () => LLMProvider;
}

export interface ExtensionDefinition {
  name: string;
  kind: ExtensionKind;
  description?: string;
  version?: string;
  /** kind='tool' 时必填：必须是七工具之一，且 name 与扩展名一致。 */
  tool?: ToolDefinition<any>;
  /** kind='panel' 时必填。 */
  panel?: ExtensionPanel;
  /** kind='provider' 时必填。 */
  provider?: ExtensionProvider;
  hooks?: Partial<Record<ExtensionHookName, ExtensionHook>>;
}

/** 对外的可序列化描述：不回传函数与工具对象。 */
export interface ExtensionDescriptor {
  name: string;
  kind: ExtensionKind;
  description?: string;
  version?: string;
  hooks: ExtensionHookName[];
}

export interface ExtensionRegisterOptions {
  override?: boolean;
}

export interface HookOutcome {
  extension: string;
  hook: ExtensionHookName;
  ok: boolean;
  error?: string;
}

const registry = new Map<string, ExtensionDefinition>();

function invalid(message: string): never {
  throw new ExtensionRegistryError('INVALID_EXTENSION', message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertName(name: unknown): string {
  if (typeof name !== 'string' || !PROVIDER_NAME_PATTERN.test(name)) {
    invalid(`扩展名不合法：${JSON.stringify(name)}（需匹配 ${PROVIDER_NAME_PATTERN.source}）`);
  }
  return name;
}

function assertHooks(hooks: unknown): Partial<Record<ExtensionHookName, ExtensionHook>> {
  if (hooks === undefined) return {};
  if (!isPlainObject(hooks)) invalid('hooks 必须是对象');
  const result: Partial<Record<ExtensionHookName, ExtensionHook>> = {};
  for (const [key, value] of Object.entries(hooks)) {
    if (!EXTENSION_HOOKS.includes(key as ExtensionHookName)) {
      invalid(`未知钩子：${key}（可用：${EXTENSION_HOOKS.join(', ')}）`);
    }
    if (typeof value !== 'function') invalid(`钩子 ${key} 必须是函数`);
    result[key as ExtensionHookName] = value as ExtensionHook;
  }
  return result;
}

function validateToolExtension(name: string, tool: unknown): ToolDefinition<any> {
  if (!isPlainObject(tool)) invalid('tool 扩展必须提供 tool 定义');
  if (tool.name !== name) {
    invalid(`扩展名与工具名必须一致：扩展 ${name}，工具 ${String(tool.name)}`);
  }
  if (!CORE_TOOL_NAMES.includes(name)) {
    throw new ExtensionRegistryError(
      'TOOL_BOUNDARY_VIOLATION',
      `工具扩展只能是七工具之一：${CORE_TOOL_NAMES.join(', ')}（收到 ${name}）`,
    );
  }
  return tool as unknown as ToolDefinition<any>;
}

function validatePanel(name: string, panel: unknown): ExtensionPanel {
  if (CORE_TOOL_NAMES.includes(name)) {
    throw new ExtensionRegistryError(
      'RESERVED_TOOL_NAME',
      `面板扩展不能占用七工具的名字：${name}`,
    );
  }
  if (!isPlainObject(panel)) {
    throw new ExtensionRegistryError('INVALID_PANEL', 'panel 扩展必须提供 panel 定义');
  }
  if (typeof panel.id !== 'string' || panel.id.trim() === '') {
    throw new ExtensionRegistryError('INVALID_PANEL', 'panel.id 必须是非空字符串');
  }
  if (typeof panel.title !== 'string' || panel.title.trim() === '') {
    throw new ExtensionRegistryError('INVALID_PANEL', 'panel.title 必须是非空字符串');
  }
  if (panel.render !== undefined && typeof panel.render !== 'function') {
    throw new ExtensionRegistryError('INVALID_PANEL', 'panel.render 必须是函数');
  }
  return panel as unknown as ExtensionPanel;
}

function validateProvider(name: string, provider: unknown): ExtensionProvider {
  if (CORE_TOOL_NAMES.includes(name)) {
    throw new ExtensionRegistryError(
      'RESERVED_TOOL_NAME',
      `Provider 扩展不能占用七工具的名字：${name}`,
    );
  }
  if (!isPlainObject(provider)) {
    throw new ExtensionRegistryError('INVALID_PROVIDER', 'provider 扩展必须提供 provider 定义');
  }
  const providerName = provider.name;
  if (typeof providerName !== 'string' || !PROVIDER_NAME_PATTERN.test(providerName)) {
    throw new ExtensionRegistryError(
      'INVALID_PROVIDER',
      `provider.name 不合法：${JSON.stringify(providerName)}（需匹配 ${PROVIDER_NAME_PATTERN.source}）`,
    );
  }
  if (typeof provider.create !== 'function') {
    throw new ExtensionRegistryError('INVALID_PROVIDER', 'provider.create 必须是函数');
  }
  return provider as unknown as ExtensionProvider;
}

/**
 * 注册一个扩展。默认拒绝覆盖同名扩展；覆盖必须显式传 { override: true }。
 * 名字规范与 Provider 注册表一致，避免同一能力出现多种写法。
 */
export function registerExtension(
  definition: ExtensionDefinition,
  options: ExtensionRegisterOptions = {},
): void {
  if (!isPlainObject(definition)) invalid('扩展定义必须是对象');
  const name = assertName((definition as { name?: unknown }).name);
  const kind = (definition as { kind?: unknown }).kind;
  if (!EXTENSION_KINDS.includes(kind as ExtensionKind)) {
    invalid(`扩展类型不合法：${JSON.stringify(kind)}（可用：${EXTENSION_KINDS.join(', ')}）`);
  }

  const hasTool = definition.tool !== undefined;
  const hasPanel = definition.panel !== undefined;
  const hasProvider = definition.provider !== undefined;
  const payloadCount = [hasTool, hasPanel, hasProvider].filter(Boolean).length;
  if (payloadCount !== 1) {
    invalid(`扩展 ${name} 必须且只能声明一种载荷（tool / panel / provider）`);
  }
  const expected =
    kind === 'tool' ? hasTool : kind === 'panel' ? hasPanel : hasProvider;
  if (!expected) {
    invalid(`扩展 ${name} 的 kind 与载荷不匹配：kind=${String(kind)}`);
  }

  const normalized: ExtensionDefinition = {
    name,
    kind: kind as ExtensionKind,
    ...(typeof definition.description === 'string' ? { description: definition.description } : {}),
    ...(typeof definition.version === 'string' ? { version: definition.version } : {}),
    hooks: assertHooks(definition.hooks),
  };

  if (kind === 'tool') {
    normalized.tool = validateToolExtension(name, definition.tool);
  } else if (kind === 'panel') {
    normalized.panel = validatePanel(name, definition.panel);
  } else {
    normalized.provider = validateProvider(name, definition.provider);
  }

  if (registry.has(name) && options.override !== true) {
    throw new ExtensionRegistryError(
      'DUPLICATE_EXTENSION',
      `扩展已注册：${name}（如需覆盖请传 { override: true }）`,
    );
  }
  registry.set(name, normalized);
}

/** 注销扩展；返回是否确实删除了条目。 */
export function unregisterExtension(name: string): boolean {
  return registry.delete(name);
}

/** 列出扩展描述（可按类型过滤），按 name 字典序，返回副本。 */
export function listExtensions(kind?: ExtensionKind): ExtensionDescriptor[] {
  const all = [...registry.values()];
  const filtered = kind === undefined ? all : all.filter((item) => item.kind === kind);
  return filtered
    .map((item) => ({
      name: item.name,
      kind: item.kind,
      ...(item.description === undefined ? {} : { description: item.description }),
      ...(item.version === undefined ? {} : { version: item.version }),
      hooks: Object.keys(item.hooks ?? {}).sort() as ExtensionHookName[],
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 取扩展定义（拷贝，避免调用方直接改注册表内部结构）。 */
export function getExtension(name: string): ExtensionDefinition | undefined {
  const found = registry.get(name);
  if (found === undefined) return undefined;
  return {
    ...found,
    hooks: { ...found.hooks },
    ...(found.panel === undefined ? {} : { panel: { ...found.panel } }),
    ...(found.provider === undefined ? {} : { provider: { ...found.provider } }),
  };
}

/** 内核工具集合：恒等于七工具，不受任何扩展到影响。 */
export function listExtensionTools(): string[] {
  return [...CORE_TOOL_NAMES].sort();
}

/**
 * 按注册顺序派发钩子。单个钩子抛错只影响自己：错误收敛进返回值，
 * 不中断其它钩子，也不向调用方抛出。
 */
export async function runExtensionHooks(
  hook: ExtensionHookName,
  context: ExtensionHookContext = {},
): Promise<HookOutcome[]> {
  if (!EXTENSION_HOOKS.includes(hook)) invalid(`未知钩子：${String(hook)}`);
  const outcomes: HookOutcome[] = [];
  for (const extension of [...registry.values()]) {
    const handler = extension.hooks?.[hook];
    if (!handler) continue;
    try {
      await handler({ ...context });
      outcomes.push({ extension: extension.name, hook, ok: true });
    } catch (error) {
      outcomes.push({
        extension: extension.name,
        hook,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcomes;
}
