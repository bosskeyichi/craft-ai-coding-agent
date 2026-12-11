import { PROVIDER_NAME_PATTERN } from '../llm/registry';
import { CORE_TOOL_NAMES } from './registry';

/**
 * 技能编排（DSH 式多步工具序列）注册表。
 *
 * 定位：把「一次任务里固定顺序的工具调用」从提示词搬到可注册、可复用、可断言的数据结构。
 * 边界（与扩展点注册表同一套铁律）：
 * - 技能只描述「按什么顺序调用哪些内核工具」，不实现工具、不扩张工具集合；
 * - steps 只能取自七工具（复用 CORE_TOOL_NAMES，本文件不改 registry.ts）；
 * - 具体 handler 一律由调用方注入（默认七工具 handler 由宿主装配），本层不做任何 IO；
 * - 纯内存：不读写文件、不联网、不读环境变量。
 *
 * 运行语义：步骤严格按序执行；任一步抛错或返回拒绝即停，返回已执行轨迹（含失败步），
 * 绝不越过失败步去调用后续 handler。轨迹可序列化、可回放，便于断言与复现。
 */

/** 单个技能的步骤上限：防止技能退化成无法审阅的长脚本。 */
export const MAX_SKILL_STEPS = 32;

export interface Skill {
  name: string;
  /** 严格按顺序执行的工具名，只能取自七工具。 */
  steps: readonly string[];
  /** 一句话说明这个技能解决什么问题，供 listSkills 展示。 */
  description: string;
}

/** 对外的可序列化描述：带回步骤副本，不含任何函数。 */
export interface SkillDescriptor {
  name: string;
  description: string;
  steps: string[];
  stepCount: number;
}

export type SkillErrorCode =
  | 'INVALID_SKILL'
  | 'DUPLICATE_SKILL'
  | 'TOOL_BOUNDARY_VIOLATION'
  | 'UNKNOWN_SKILL'
  | 'MISSING_HANDLER'
  | 'STEP_FAILED';

export class SkillRegistryError extends Error {
  constructor(
    readonly code: SkillErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SkillRegistryError';
  }
}

/** 单步执行记录：失败步同样入表，error 为人话原因。 */
export interface SkillStepRecord {
  /** 0 起的步骤下标。 */
  index: number;
  tool: string;
  ok: boolean;
  /** handler 的返回值；失败步没有该字段。 */
  value?: unknown;
  /** 失败原因（仅 ok=false）。 */
  error?: string;
  /** 该步耗时（毫秒），用于断言与回放对比。 */
  ms: number;
}

/** 注入给 handler 的上下文：只读，不回写注册表与轨迹。 */
export interface SkillStepContext {
  skill: string;
  index: number;
  total: number;
  tool: string;
  /** 上一步的记录；第一步为 undefined。 */
  previous?: SkillStepRecord;
  /** 此前全部步骤记录的只读副本（不含当前步）。 */
  history: readonly SkillStepRecord[];
}

export type SkillStepHandler = (context: SkillStepContext) => unknown | Promise<unknown>;
/** 工具名 → 处理函数。默认由调用方用七工具装配，技能层不预设任何实现。 */
export type SkillHandlers = Readonly<Record<string, SkillStepHandler>>;

export interface SkillRunResult {
  skill: string;
  ok: boolean;
  /** 已执行轨迹：只包含真正跑过的步骤，失败步是最后一条。 */
  steps: SkillStepRecord[];
  /** 失败步下标（仅 ok=false）。 */
  failedStep?: number;
  /** 失败摘要（仅 ok=false），code 恒为 STEP_FAILED。 */
  error?: { code: SkillErrorCode; message: string };
}

export interface SkillRegisterOptions {
  override?: boolean;
}

const registry = new Map<string, Skill>();

function invalid(message: string): never {
  throw new SkillRegistryError('INVALID_SKILL', message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertName(name: unknown): string {
  if (typeof name !== 'string' || !PROVIDER_NAME_PATTERN.test(name)) {
    invalid(`技能名不合法：${JSON.stringify(name)}（需匹配 ${PROVIDER_NAME_PATTERN.source}）`);
  }
  return name;
}

function assertDescription(description: unknown): string {
  if (typeof description !== 'string' || description.trim() === '') {
    invalid('技能 description 必须是非空字符串');
  }
  return description.trim();
}

function assertSteps(steps: unknown): string[] {
  if (!Array.isArray(steps) || steps.length === 0) invalid('技能 steps 必须是非空数组');
  if (steps.length > MAX_SKILL_STEPS) {
    invalid(`技能 steps 最多 ${MAX_SKILL_STEPS} 步，收到 ${steps.length} 步`);
  }
  const normalized: string[] = [];
  for (const [index, step] of steps.entries()) {
    if (typeof step !== 'string' || step.trim() === '') {
      invalid(`第 ${index + 1} 步不是合法工具名：${JSON.stringify(step)}`);
    }
    const tool = step.trim();
    if (!CORE_TOOL_NAMES.includes(tool)) {
      throw new SkillRegistryError(
        'TOOL_BOUNDARY_VIOLATION',
        `技能步骤只能是七工具之一：${CORE_TOOL_NAMES.join(', ')}（第 ${index + 1} 步收到 ${tool}）`,
      );
    }
    normalized.push(tool);
  }
  return normalized;
}

function cloneRecord(record: SkillStepRecord): SkillStepRecord {
  return {
    index: record.index,
    tool: record.tool,
    ok: record.ok,
    ms: record.ms,
    ...(record.value === undefined ? {} : { value: record.value }),
    ...(record.error === undefined ? {} : { error: record.error }),
  };
}

function resolveSkill(skill: Skill | string): Skill {
  if (typeof skill === 'string') {
    const found = registry.get(skill);
    if (found === undefined) {
      throw new SkillRegistryError('UNKNOWN_SKILL', `技能未注册：${skill}`);
    }
    return { name: found.name, description: found.description, steps: [...found.steps] };
  }
  if (!isPlainObject(skill)) invalid('技能必须是已注册的技能名或技能定义对象');
  return {
    name: assertName(skill.name),
    description: assertDescription(skill.description),
    steps: assertSteps(skill.steps),
  };
}

/**
 * 注册一个技能。默认拒绝覆盖同名技能；覆盖必须显式传 { override: true }。
 * 合法性与七工具边界在注册时一次性校验，运行期不再重复解释规则。
 */
export function registerSkill(skill: Skill, options: SkillRegisterOptions = {}): void {
  const normalized = resolveSkill(skill as Skill);
  if (registry.has(normalized.name) && options.override !== true) {
    throw new SkillRegistryError(
      'DUPLICATE_SKILL',
      `技能已注册：${normalized.name}（如需覆盖请传 { override: true }）`,
    );
  }
  registry.set(normalized.name, normalized);
}

/** 注销技能；返回是否确实删除了条目。 */
export function unregisterSkill(name: string): boolean {
  return registry.delete(name);
}

/** 清空技能表：只给测试与宿主重置用，不触碰任何其它注册表。 */
export function clearSkills(): void {
  registry.clear();
}

/** 取技能定义（深拷贝 steps，避免调用方改到注册表内部结构）。 */
export function getSkill(name: string): Skill | undefined {
  const found = registry.get(name);
  if (found === undefined) return undefined;
  return { name: found.name, description: found.description, steps: [...found.steps] };
}

/** 列出技能描述，按 name 字典序；返回值是副本，可安全序列化。 */
export function listSkills(): SkillDescriptor[] {
  return [...registry.values()]
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      steps: [...skill.steps],
      stepCount: skill.steps.length,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 技能可用的工具集合：恒等于七工具，不受任何技能注册影响。 */
export function listSkillTools(): string[] {
  return [...CORE_TOOL_NAMES].sort();
}

/**
 * 按序执行技能：每一步调用注入的 handler，把上一步记录与历史作为上下文。
 * - 入参可以是已注册技能名，也可以是内联技能定义；
 * - 缺少 handler 时在开跑前报 MISSING_HANDLER，一步都不执行；
 * - 任一步抛错/拒绝即停，返回已执行轨迹（ok=false、failedStep、error），不抛出。
 */
export async function runSkill(
  skill: Skill | string,
  handlers: SkillHandlers,
): Promise<SkillRunResult> {
  const resolved = resolveSkill(skill);
  if (!isPlainObject(handlers)) invalid('handlers 必须是「工具名 → 处理函数」的对象');

  const missing = [...new Set(resolved.steps.filter((tool) => typeof handlers[tool] !== 'function'))];
  if (missing.length > 0) {
    throw new SkillRegistryError(
      'MISSING_HANDLER',
      `技能 ${resolved.name} 缺少 handler：${missing.join(', ')}`,
    );
  }

  const steps: SkillStepRecord[] = [];
  for (const [index, tool] of resolved.steps.entries()) {
    const handler = handlers[tool] as SkillStepHandler;
    const last = steps[steps.length - 1];
    const context: SkillStepContext = {
      skill: resolved.name,
      index,
      total: resolved.steps.length,
      tool,
      ...(last === undefined ? {} : { previous: cloneRecord(last) }),
      history: steps.map(cloneRecord),
    };
    const startedAt = Date.now();
    try {
      const value = await handler(context);
      steps.push({ index, tool, ok: true, value, ms: Date.now() - startedAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({ index, tool, ok: false, error: message, ms: Date.now() - startedAt });
      return {
        skill: resolved.name,
        ok: false,
        steps,
        failedStep: index,
        error: {
          code: 'STEP_FAILED',
          message: `技能 ${resolved.name} 第 ${index + 1} 步（${tool}）失败：${message}`,
        },
      };
    }
  }
  return { skill: resolved.name, ok: true, steps };
}

/**
 * 回放：按一条既有轨迹里「实际跑过的工具前缀」重新执行一遍。
 * 失败技能回放到同一个失败步，成功技能得到同构轨迹——用于断言确定性与复现问题。
 */
export async function replaySkill(
  result: SkillRunResult,
  handlers: SkillHandlers,
): Promise<SkillRunResult> {
  if (
    !isPlainObject(result) ||
    typeof result.skill !== 'string' ||
    !Array.isArray(result.steps) ||
    result.steps.some((step) => !isPlainObject(step) || typeof step.tool !== 'string')
  ) {
    invalid('回放入参必须是 runSkill 返回的轨迹');
  }
  const steps = result.steps.map((step) => step.tool);
  if (steps.length === 0) return { skill: result.skill, ok: true, steps: [] };
  return runSkill({ name: result.skill, description: '回放', steps }, handlers);
}

/** 把轨迹格式化成逐行文本：形如 `2 read fail 1ms 磁盘炸了`，便于断言与日志。 */
export function formatSkillTrace(result: SkillRunResult): string[] {
  return result.steps.map((step) => {
    const status = step.ok ? 'ok' : 'fail';
    const tail = step.ok || step.error === undefined ? '' : ` ${step.error}`;
    return `${step.index + 1} ${step.tool} ${status} ${step.ms}ms${tail}`;
  });
}
