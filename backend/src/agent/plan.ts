import type { Stage } from '../tools/types';
import { STAGE_LABELS } from '../tools/types';
import { defaultTools } from '../tools/registry';
import { TRACE_VERSION } from './trace';
import type { AgentTrace, TraceStep } from './trace';

/**
 * Plan / 执行双模式（Trae / Cursor 式）。
 *
 * 边界（与内核其余部分解耦）：
 * - 纯函数：不读盘、不联网、不注册工具，不产生副作用；
 * - 不改 runAgent / 七工具 / trace 契约，只消费任务描述与已有 AgentTrace；
 * - 计划可断言（assertPlan）、可序列化（serializePlan / parsePlan / formatPlan），
 *   并可由 applyPlanConfirmed 变成宿主可逐条 dispatch 的执行序列。
 */

/** 计划协议版本：结构变更时递增，parsePlan 据此拒绝不认识的版本。 */
export const PLAN_VERSION = 1;

/** 五阶段顺序：计划按此顺序排列，assertPlan 用它判定 stage 合法。 */
export const PLAN_STAGES: readonly Stage[] = ['survey', 'locate', 'understand', 'modify', 'verify'];

/** 七工具白名单：与 defaultTools 同源，避免第二套工具清单漂移。 */
export const PLAN_TOOLS: readonly string[] = defaultTools.map((tool) => tool.name);

/** 默认最多 8 步；超出的可选步骤先被裁剪，收尾验证始终保留。 */
export const DEFAULT_MAX_PLAN_STEPS = 8;

export type PlanSource = 'task' | 'trace';

export type PlanErrorCode =
  | 'PLAN_INVALID'
  | 'PLAN_VERSION_UNSUPPORTED'
  | 'PLAN_EMPTY'
  | 'PLAN_UNKNOWN_TOOL'
  | 'PLAN_INVALID_ARGS';

/** 计划层错误：只描述调用方做错了什么，不泄露内部路径。 */
export class PlanError extends Error {
  constructor(
    readonly code: PlanErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PlanError';
  }
}

/** 计划里的一步：阶段 + 工具 + 目标 + 预期，够宿主展示、够测试断言。 */
export interface PlanStep {
  /** 从 0 开始，与数组下标一致（assertPlan 校验，裁剪后重排）。 */
  index: number;
  stage: Stage;
  /** 必须是 PLAN_TOOLS 之一，否则 assertPlan 报 PLAN_UNKNOWN_TOOL。 */
  tool: string;
  /** 这一步要达成什么（给人看，也给宿主 UI 展示）。 */
  goal: string;
  /** 成功后应看到什么：既用于人工确认，也用于断言。 */
  expect: string;
  /** true = 必经步骤；false = 有条件的可选步骤（可被 skipOptional 跳过）。 */
  required: boolean;
  /** 可选步骤的触发条件（人读）。 */
  when?: string;
  /** 预填工具参数：展示用，执行时由模型按实际结果改写。 */
  args: Record<string, unknown>;
  /** 仅由 trace 反推时存在：该步在真实运行里的结果摘要（截断）。 */
  observed?: { ok: boolean; text: string };
}

export interface PlanSummary {
  stepCount: number;
  requiredCount: number;
  byStage: Record<string, number>;
  /** 按首次出现顺序去重的工具名。 */
  tools: string[];
}

export interface AgentPlan {
  version: number;
  createdAt: string;
  task: string;
  source: PlanSource;
  steps: PlanStep[];
  summary: PlanSummary;
}

export interface BuildPlanOptions {
  /** 固定时间戳（测试用）；默认 new Date()。 */
  now?: Date | string | number;
  /** 覆盖任务描述（trace 反推时可补一个更可读的任务名）。 */
  task?: string;
  /** 显式指定目标文件，优先于任务文本里的启发式提取。 */
  path?: string;
  /** 显式指定搜索字面量，优先于任务文本里的引号内容。 */
  keyword?: string;
  /** 验证命令，默认 npm run verify。 */
  verifyCommand?: string;
  /** 最多多少步，默认 DEFAULT_MAX_PLAN_STEPS。 */
  maxSteps?: number;
}

/** buildPlan 的入参：任务文本、已有 trace，或两者的显式组合。 */
export type PlanInput = string | AgentTrace | { task?: string; trace?: AgentTrace };

export interface ApplyPlanOptions {
  /** 允许执行的工具集合，默认七工具；不在集合里的步骤进入 skipped。 */
  tools?: string[];
  /** 是否跳过 required=false 的步骤，默认 false。 */
  skipOptional?: boolean;
}

export interface ExecutableStep {
  /** 执行序号：从 0 连续，跳过步骤不占号。 */
  index: number;
  /** 对应计划里的原始 index，便于回溯确认记录。 */
  planIndex: number;
  stage: Stage;
  tool: string;
  args: Record<string, unknown>;
  goal: string;
  expect: string;
}

export interface SkippedStep {
  index: number;
  tool: string;
  reason: string;
}

/** 确认后的可执行序列：宿主按 steps 逐条 dispatch，sequence 可直接断言。 */
export interface ExecutablePlan {
  version: number;
  task: string;
  createdAt: string;
  steps: ExecutableStep[];
  /** 工具名序列，等价于 steps.map(s => s.tool)。 */
  sequence: string[];
  /** 被跳过的计划步骤与原因。 */
  skipped: SkippedStep[];
}

const CLIP_CHARS = 160;
const FILE_HINT_PATTERN = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/;
const QUOTED_PATTERNS: RegExp[] = [/\u0060([^\u0060]+)\u0060/, /「([^」]+)」/, /"([^"]+)"/, /'([^']+)'/];

function iso(now: Date | string | number): string {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

/** 折叠空白并截断：trace 文本可能很长，计划里只留可读摘要。 */
function clip(text: string, limit: number = CLIP_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

/** 启发式：任务文本里第一个像文件名的片段（含扩展名）。 */
export function extractPathHint(taskText: string): string | undefined {
  const match = taskText.match(FILE_HINT_PATTERN);
  return match ? toPosixPath(match[0]) : undefined;
}

/** 启发式：反引号 / 直角引号 / 引号里的第一个非空字面量。 */
export function extractKeywordHint(taskText: string): string | undefined {
  for (const pattern of QUOTED_PATTERNS) {
    const match = taskText.match(pattern);
    const hit = match?.[1]?.trim();
    if (hit) return hit;
  }
  return undefined;
}

function baseName(target: string): string {
  const parts = toPosixPath(target).split('/');
  return parts[parts.length - 1] || target;
}

function asText(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

function resolveTrace(input: PlanInput): AgentTrace | undefined {
  if (typeof input === 'string') return undefined;
  if (input === null || typeof input !== 'object') return undefined;
  const candidate = input as { trace?: AgentTrace; steps?: unknown; version?: unknown };
  if (candidate.trace) return candidate.trace;
  if (Array.isArray(candidate.steps) && typeof candidate.version === 'number') {
    return candidate as AgentTrace;
  }
  return undefined;
}

function buildStepsFromTask(taskText: string, options: BuildPlanOptions): PlanStep[] {
  const target = options.path ? toPosixPath(options.path) : extractPathHint(taskText);
  const keyword = options.keyword ?? extractKeywordHint(taskText);
  const verifyCommand = options.verifyCommand ?? 'npm run verify';
  const base = target ? baseName(target) : undefined;
  const focus = target ?? (keyword ? `含「${keyword}」的文件` : '目标文件');
  const steps: PlanStep[] = [];

  const push = (step: Omit<PlanStep, 'index'>): void => {
    steps.push({ ...step, index: steps.length });
  };

  push({
    stage: 'survey',
    tool: 'list_dir',
    goal: target ? `浏览工作区顶层，确认 ${base} 所在的目录层级` : '浏览工作区顶层，确认候选目录',
    expect: '得到 file / dir 清单，能看出候选目录在哪一层',
    required: true,
    args: { path: '.', depth: 1 },
  });

  push({
    stage: 'locate',
    tool: 'glob',
    goal: base ? `按文件名定位 ${base} 的完整路径` : '按扩展名定位候选源码文件',
    expect: base ? `matches 至少一条以 ${base} 结尾的路径` : 'matches 非空，得到候选文件列表',
    required: true,
    args: { pattern: base ? `**/${base}` : '**/*.{ts,tsx,js}' },
  });

  push({
    stage: 'locate',
    tool: 'grep',
    goal: keyword
      ? `在候选文件里搜索字面量 ${keyword}，确认唯一命中位置`
      : '任务没有可搜索字面量，本步跳过',
    expect: keyword ? 'matches 至少一条，line 号可直接喂给 read' : '跳过（无字面量可搜）',
    required: keyword !== undefined,
    when: keyword ? 'glob 命中多个文件，或需要确认唯一位置时' : '任务里没有反引号 / 引号字面量时跳过',
    args: { pattern: keyword ?? base ?? '', path: '.' },
  });

  push({
    stage: 'understand',
    tool: 'read',
    goal: `读取 ${focus}，拿到带行号的原文`,
    expect: 'numbered 含目标行号，content 保留原文供精确匹配',
    required: true,
    args: { path: target ?? base ?? '<定位结果>' },
  });

  push({
    stage: 'modify',
    tool: 'edit',
    goal: `对 ${focus} 做精确局部替换`,
    expect: '返回替换处数与行号变化，文件只改目标片段',
    required: true,
    when: '目标文件已存在，且 read 的原文能唯一匹配 old_content',
    args: {
      path: target ?? base ?? '<定位结果>',
      old_content: '<read 命中的原文片段>',
      new_content: '<修改后的片段>',
    },
  });

  push({
    stage: 'modify',
    tool: 'write',
    goal: `若 ${focus} 不存在则新建`,
    expect: 'write 只新建；已存在会返回 WRITE_EXISTS',
    required: false,
    when: 'glob / read 显示目标文件不存在时改走新建',
    args: { path: target ?? base ?? '<新文件路径>', content: '<完整文件内容>' },
  });

  push({
    stage: 'verify',
    tool: 'bash',
    goal: `执行 ${verifyCommand}，用 exit_code 判定收工`,
    expect: 'exit_code === 0；非 0 回到 read / edit 继续改',
    required: true,
    args: { command: verifyCommand },
  });

  return capSteps(steps, options.maxSteps ?? DEFAULT_MAX_PLAN_STEPS);
}

function goalOfTraceStep(step: TraceStep): string {
  const args = step.args ?? {};
  switch (step.tool) {
    case 'list_dir':
      return `列出 ${asText(args.path, '.')} 下的文件与目录`;
    case 'glob':
      return `按 ${asText(args.pattern, '**/*')} 匹配文件路径`;
    case 'grep':
      return `在 ${asText(args.path, '.')} 里搜索 ${asText(args.pattern, '<字面量>')}`;
    case 'read': {
      const file = asText(args.path, '<目标文件>');
      const end = args.end_line;
      if (end === undefined || end === null) return `读取 ${file}`;
      return `读取 ${file} 的第 ${String(args.start_line ?? 1)}-${String(end)} 行`;
    }
    case 'write':
      return `新建 ${asText(args.path, '<新文件>')}`;
    case 'edit':
      return `把 ${asText(args.path, '<目标文件>')} 里的原文替换为新内容`;
    case 'bash':
      return `执行 ${asText(args.command, '<验证命令>')}`;
    default:
      return `调用 ${step.tool}`;
  }
}

function expectOfTraceStep(step: TraceStep): string {
  if (step.result.ok) return `成功：${clip(step.result.text)}`;
  return `失败(${step.result.error.code})：${clip(step.result.error.message)}，需重试`;
}

function toPlanStepFromTrace(step: TraceStep): PlanStep {
  const stage = (PLAN_STAGES as readonly string[]).includes(step.stage ?? '')
    ? (step.stage as Stage)
    : 'survey';
  const text = step.result.ok
    ? step.result.text
    : `${step.result.error.code}：${step.result.error.message}`;
  return {
    index: 0,
    stage,
    tool: step.tool,
    goal: goalOfTraceStep(step),
    expect: expectOfTraceStep(step),
    required: true,
    args: { ...step.args },
    observed: { ok: step.result.ok, text: clip(text) },
  };
}

/** 裁剪时的删除优先级：可选新建 → 冗余搜索 → 文件名定位 → 目录浏览。 */
const STEP_DROP_PRIORITY: readonly string[] = ['write', 'grep', 'glob', 'list_dir'];

/**
 * 裁剪到步数上限：按 STEP_DROP_PRIORITY 依次砍掉可选与冗余步骤，
 * 都砍完仍超限时从倒数第二个往前砍，收尾的 bash 验证始终保留。
 */
function capSteps(steps: PlanStep[], maxSteps: number): PlanStep[] {
  if (!Number.isFinite(maxSteps) || maxSteps <= 0) {
    return steps.map((step, index) => ({ ...step, index }));
  }
  const kept = steps.map((step) => ({ ...step }));
  while (kept.length > maxSteps) {
    let dropIndex = -1;
    for (const tool of STEP_DROP_PRIORITY) {
      const hit = kept.findIndex((step) => step.tool === tool && kept.length > 1);
      if (hit >= 0) {
        dropIndex = hit;
        break;
      }
    }
    if (dropIndex < 0) {
      dropIndex = kept.length > 2 ? kept.length - 2 : kept.length - 1;
    }
    kept.splice(dropIndex, 1);
  }
  return kept.map((step, index) => ({ ...step, index }));
}

function summarizePlan(steps: PlanStep[]): PlanSummary {
  const byStage: Record<string, number> = {};
  const tools: string[] = [];
  let requiredCount = 0;
  for (const step of steps) {
    byStage[step.stage] = (byStage[step.stage] ?? 0) + 1;
    if (!tools.includes(step.tool)) tools.push(step.tool);
    if (step.required) requiredCount += 1;
  }
  return { stepCount: steps.length, requiredCount, byStage, tools };
}

function finalizePlan(plan: Omit<AgentPlan, 'summary'>): AgentPlan {
  const steps = plan.steps.map((step, index) => ({ ...step, index }));
  return { ...plan, steps, summary: summarizePlan(steps) };
}

/**
 * 生成结构化计划：给 trace 就按真实轨迹反推，给任务文本就按五阶段模板推导。
 * 纯函数：不修改入参，plan.steps 与输入 trace.steps 无引用共享。
 */
export function buildPlan(input: PlanInput, options: BuildPlanOptions = {}): AgentPlan {
  const createdAt = iso(options.now ?? new Date());
  const trace = resolveTrace(input);
  // 优先级：显式 options.task > 入参里显式给的 task > trace 自带的任务名。
  const inputTask =
    typeof input === 'string'
      ? input
      : typeof input === 'object' && input !== null
        ? input.task
        : undefined;
  const rawTask = options.task ?? inputTask ?? trace?.task;
  const task = typeof rawTask === 'string' ? rawTask.trim() : '';

  if (trace) {
    const steps = capSteps(
      trace.steps.map(toPlanStepFromTrace),
      options.maxSteps ?? DEFAULT_MAX_PLAN_STEPS,
    );
    return finalizePlan({
      version: PLAN_VERSION,
      createdAt,
      task: task || '未命名任务',
      source: 'trace',
      steps,
    });
  }

  if (!task) {
    throw new PlanError('PLAN_EMPTY', 'buildPlan 需要任务描述或已有 trace，二者都没有');
  }

  return finalizePlan({
    version: PLAN_VERSION,
    createdAt,
    task,
    source: 'task',
    steps: buildStepsFromTask(task, options),
  });
}

/**
 * 确认后的执行序列：宿主把 buildPlan 的结果给用户过目，确认后调用本函数，
 * 拿到按序可 dispatch 的 steps 与被跳过步骤及原因。
 */
export function applyPlanConfirmed(plan: AgentPlan, options: ApplyPlanOptions = {}): ExecutablePlan {
  const checked = assertPlan(plan);
  const allowed = options.tools && options.tools.length > 0 ? [...options.tools] : [...PLAN_TOOLS];
  const steps: ExecutableStep[] = [];
  const skipped: SkippedStep[] = [];

  for (const step of checked.steps) {
    if (!allowed.includes(step.tool)) {
      skipped.push({
        index: step.index,
        tool: step.tool,
        reason: `工具 ${step.tool} 不在可用集合（${allowed.join(' / ')}）`,
      });
      continue;
    }
    if (options.skipOptional === true && !step.required) {
      skipped.push({ index: step.index, tool: step.tool, reason: '可选步骤，按确认选项跳过' });
      continue;
    }
    try {
      JSON.stringify(step.args);
    } catch {
      throw new PlanError('PLAN_INVALID_ARGS', `第 ${step.index + 1} 步的 args 不能序列化为 JSON`);
    }
    steps.push({
      index: steps.length,
      planIndex: step.index,
      stage: step.stage,
      tool: step.tool,
      args: { ...step.args },
      goal: step.goal,
      expect: step.expect,
    });
  }

  if (steps.length === 0) {
    throw new PlanError('PLAN_EMPTY', '确认后的执行序列为空：所有步骤都被跳过');
  }

  return {
    version: PLAN_VERSION,
    task: checked.task,
    createdAt: checked.createdAt,
    steps,
    sequence: steps.map((step) => step.tool),
    skipped,
  };
}

/** 结构化断言：错误信息直接说明缺什么，便于评审定位。 */
export function assertPlan(value: unknown): AgentPlan {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlanError('PLAN_INVALID', 'plan 不是对象');
  }
  const plan = value as Partial<AgentPlan>;
  if (plan.version !== PLAN_VERSION) {
    throw new PlanError(
      'PLAN_VERSION_UNSUPPORTED',
      `plan.version 不受支持：${String(plan.version)}（期望 ${PLAN_VERSION}）`,
    );
  }
  if (typeof plan.createdAt !== 'string' || Number.isNaN(Date.parse(plan.createdAt))) {
    throw new PlanError('PLAN_INVALID', 'plan.createdAt 不是合法时间戳');
  }
  if (typeof plan.task !== 'string' || plan.task.trim() === '') {
    throw new PlanError('PLAN_INVALID', 'plan.task 缺失');
  }
  if (plan.source !== 'task' && plan.source !== 'trace') {
    throw new PlanError('PLAN_INVALID', 'plan.source 只能是 task 或 trace');
  }
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    throw new PlanError('PLAN_EMPTY', 'plan.steps 必须是非空数组');
  }
  plan.steps.forEach((step, i) => {
    if (step === null || typeof step !== 'object') {
      throw new PlanError('PLAN_INVALID', `plan.steps[${i}] 不是对象`);
    }
    if (step.index !== i) {
      throw new PlanError('PLAN_INVALID', `plan.steps[${i}].index 应为 ${i}，实际 ${String(step.index)}`);
    }
    if (!(PLAN_STAGES as readonly string[]).includes(step.stage)) {
      throw new PlanError('PLAN_INVALID', `plan.steps[${i}].stage 不是五阶段之一：${String(step.stage)}`);
    }
    if (typeof step.tool !== 'string' || !PLAN_TOOLS.includes(step.tool)) {
      throw new PlanError('PLAN_UNKNOWN_TOOL', `plan.steps[${i}].tool 不是七工具之一：${String(step.tool)}`);
    }
    if (typeof step.goal !== 'string' || step.goal.trim() === '') {
      throw new PlanError('PLAN_INVALID', `plan.steps[${i}].goal 缺失`);
    }
    if (typeof step.expect !== 'string' || step.expect.trim() === '') {
      throw new PlanError('PLAN_INVALID', `plan.steps[${i}].expect 缺失`);
    }
    if (typeof step.required !== 'boolean') {
      throw new PlanError('PLAN_INVALID', `plan.steps[${i}].required 必须是布尔值`);
    }
    if (step.args === null || typeof step.args !== 'object' || Array.isArray(step.args)) {
      throw new PlanError('PLAN_INVALID', `plan.steps[${i}].args 必须是对象`);
    }
  });
  return plan as AgentPlan;
}

/** 序列化：与 trace 同一排版规则（2 空格缩进 + 结尾换行）。 */
export function serializePlan(plan: AgentPlan): string {
  return `${JSON.stringify(assertPlan(plan), null, 2)}\n`;
}

/** 从 JSON 文本读回计划；结构不合法时抛 PlanError，不静默降级。 */
export function parsePlan(json: string): AgentPlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PlanError('PLAN_INVALID', `plan 不是合法 JSON：${message}`);
  }
  return assertPlan(parsed);
}

/** 人读的计划清单：CLI 与 Web 用同一份，不在两侧各写一套排版。 */
export function formatPlan(plan: AgentPlan): string[] {
  const checked = assertPlan(plan);
  const source = checked.source === 'trace' ? '真实轨迹' : '任务描述';
  const lines = [
    `执行计划（计划版本 ${checked.version}，共 ${checked.steps.length} 步，来源 ${source}）`,
  ];
  for (const step of checked.steps) {
    const flag = step.required ? '' : '（可选）';
    lines.push(
      `${step.index + 1}. [${STAGE_LABELS[step.stage]}] ${step.tool}${flag}：${step.goal} → 预期：${step.expect}`,
    );
  }
  return lines;
}

/**
 * 可选接线方式：把计划折成一段提示，宿主传给 createAgentSession 的 systemPrompt 即可，
 * 内核 runAgent 签名与七工具契约都不动。
 */
export function toPlanPrompt(plan: AgentPlan): string {
  return `${formatPlan(plan).join('\n')}\n`;
}

/**
 * 确认后的计划 → 一段可直接交给 runAgent 的任务文本。
 *
 * 这是「Plan 确认后执行」在服务端的唯一接线方式：把 applyPlanConfirmed 的结果
 * 折成任务描述，仍然由同一个 runAgent + 七工具执行，不引入第二条运行链路。
 */
export function planToTaskText(plan: AgentPlan | ExecutablePlan): string {
  const isExecutable = (value: unknown): value is ExecutablePlan => {
    if (value === null || typeof value !== 'object') return false;
    const candidate = value as Partial<ExecutablePlan>;
    return Array.isArray(candidate.steps) && Array.isArray(candidate.sequence) && typeof candidate.task === 'string';
  };

  const executable: ExecutablePlan = isExecutable(plan)
    ? plan
    : applyPlanConfirmed(assertPlan(plan as AgentPlan));

  const lines: string[] = [executable.task, '', '按以下顺序执行，每步完成后继续下一步：'];
  executable.steps.forEach((step, index) => {
    const no = String(index + 1).padStart(2, '0');
    lines.push(`${no}. [${STAGE_LABELS[step.stage]}] ${step.tool}：${step.goal} → 预期：${step.expect}`);
  });
  if (executable.skipped.length > 0) {
    lines.push('', '本次跳过：');
    for (const skipped of executable.skipped) {
      lines.push(`- 第 ${skipped.index + 1} 步 ${skipped.tool}：${skipped.reason}`);
    }
  }
  return lines.join('\n');
}

export interface PlanAlignment {
  matches: boolean;
  /** 逐位对照；缺位用 — 补齐，便于一眼看出偏差。 */
  pairs: { index: number; planned: string; actual: string; same: boolean }[];
  /** 实际执行多出来的工具序列。 */
  extraActual: string[];
  /** 计划里有、实际没执行到的工具序列。 */
  missingActual: string[];
}

/** 计划 vs 真实轨迹：用于「计划可断言」——跑完就能确认是否按计划执行。 */
export function comparePlanWithTrace(plan: AgentPlan, trace: AgentTrace): PlanAlignment {
  const checked = assertPlan(plan);
  const traceVersion = (trace as { version?: unknown } | null)?.version;
  if (trace === null || typeof trace !== 'object' || traceVersion !== TRACE_VERSION) {
    throw new PlanError('PLAN_INVALID', `trace.version 不受支持：${String(traceVersion)}`);
  }
  if (!Array.isArray(trace.steps)) {
    throw new PlanError('PLAN_INVALID', 'trace.steps 必须是数组');
  }
  const planned = checked.steps.map((step) => step.tool);
  const actual = trace.steps.map((step) => step.tool);
  const length = Math.max(planned.length, actual.length);
  const pairs: PlanAlignment['pairs'] = [];
  for (let i = 0; i < length; i += 1) {
    const plannedTool = planned[i] ?? '—';
    const actualTool = actual[i] ?? '—';
    pairs.push({ index: i, planned: plannedTool, actual: actualTool, same: plannedTool === actualTool });
  }
  return {
    matches: pairs.every((pair) => pair.same),
    pairs,
    extraActual: actual.slice(planned.length),
    missingActual: planned.slice(actual.length),
  };
}
