/**
 * Plan 工作流的前端推导层。
 *
 * 内核 backend/src/agent/plan.ts 是计划结构的唯一事实来源（buildPlan /
 * applyPlanConfirmed）；前端不 import 后端代码，这里镜像它的
 * 模板与裁剪规则，让 PlanPanel 在浏览器里把任务描述（或已有 trace）折成一份
 * 可确认的结构化计划。两侧同构由 tests 的静态断言兜住，与 lib/trace.ts 同路数。
 *
 * 边界：纯函数，不读盘、不发请求、不碰 DOM；阶段顺序与工具名单逐字对齐内核，
 * 五阶段七工具不扩张。
 */
import type { TraceStep } from './trace';
import { PIPELINE_STAGES, STAGE_NAMES } from './innovationPipeline';
import type { Stage } from './innovationPipeline';

export type { Stage } from './innovationPipeline';

/** 与内核 PLAN_VERSION 同值；结构变更时两侧一起改。 */
export const PLAN_VERSION = 1;
/** 默认最多 8 步，与内核 DEFAULT_MAX_PLAN_STEPS 一致。 */
export const DEFAULT_MAX_PLAN_STEPS = 8;
/** 阶段顺序复用流水线常量，避免两处各写一遍顺序。 */
export const PLAN_STAGES: readonly Stage[] = PIPELINE_STAGES;
/** 七工具白名单：只用于展示与校验，不注册、不扩张。 */
export const PLAN_TOOL_NAMES: readonly string[] = [
  'list_dir',
  'glob',
  'grep',
  'read',
  'write',
  'edit',
  'bash',
];
/** 收尾验证的默认命令，与内核一致。 */
export const PLAN_DEFAULT_VERIFY = 'npm run verify';

/** 任务为空时的下一步提示：讲怎么做，不讲口号。 */
export const PLAN_EMPTY_HINT =
  '在任务框里写清要改哪个文件、要搜哪个字面量，这里就会列出阶段与步骤';

/** 参数摘要在行内展示的上限，超出用省略号，避免长路径把行撑破。 */
const ARG_CLIP = 46;
/** trace 反推时结果摘要的上限。 */
const OBSERVED_CLIP = 90;
const FILE_HINT_PATTERN = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/;
const QUOTED_PATTERNS: RegExp[] = [/\u0060([^\u0060]+)\u0060/, /「([^」]+)」/, /"([^"]+)"/, /'([^']+)'/];

export type PlanSource = 'task' | 'trace';

/** 计划形态：纯问答 / 只读只排定位与理解，新建只排写入，改写才排 edit，混合先读后改。 */
export type PlanTaskKind = 'qa' | 'read' | 'create' | 'modify' | 'mixed';

/** 模板意图：read 走只读模板（无 edit / write / bash），write 走新建或改写模板。 */
export type PlanIntent = 'read' | 'write';

/** 面板摘要里的形态说明：计划为什么没有（或少）修改步骤，直接讲清楚。 */
const KIND_NOTES: Record<PlanTaskKind, string> = {
  qa: ' · 纯问答任务，只排定位与理解',
  read: ' · 只读任务，不排修改与验证命令',
  create: ' · 新建任务，只排写入与确认',
  modify: '',
  mixed: ' · 读写混合任务：先读后改',
};

/**
 * 强写意图：明确到不会当名词用的改动动作，或「读完之后再改」的连接句式。
 * 命中即按写任务处理——宁可多排一步 edit 让用户取消，也不能漏掉必须的修改。
 * 注意「修改 / 更新 / 调整 / 优化 / 编辑 / 改进」这类词在中文里常作名词
 * （「阅读 README.md 里的修改说明并报告」是只读任务），因此降级到弱写意图。
 */
const STRONG_WRITE_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:改成|改为|改掉|改写|修复|修正|修好|新增|添加|删除|移除|实现|重构|替换|换成|写入|写进|创建|新建|生成|重命名|补上|补齐|补进|加入|加到|接入|接线|合并|拆分|迁移|升级|降级)/,
  /(?:并|然后|再|之后|接着|随后|最后)\s*(?:修改|更新|调整|优化|改进|改造|编辑|改|替换|新增|添加|删除|移除|创建|新建)/,
  /\b(?:fix|add|create|remove|delete|implement|refactor|replace|write|rename|insert|append|migrate|rewrite|patch|apply|set|bump)\b/i,
  /\b(?:and|then|afterwards|finally)\s+(?:modify|update|edit|change|adjust|tweak)\b/i,
];

/**
 * 弱写意图：「修改 / 更新 / 调整 / 优化」这类词既能当动作也能当名词
 * （「阅读 README.md 里的修改说明并报告」就是只读任务），所以只在没有只读意图时兜底。
 */
const WEAK_WRITE_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:修改|更新|调整|优化|编辑|改造|改进|增加|改)/,
  /\b(?:modify|update|edit|change|adjust|tweak|correct)\b/i,
];

/** 只读/问答意图：读、看、解释、列出、报告……要的是答案，不是改动。 */
const READ_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:阅读|读取|读一下|读读|先读|读|查看|看一眼|看下|看一下|看看|解释|说明|讲解|分析|总结|归纳|列出|列举|列一下|报告|汇报|告诉我|找出|找到|查找|搜索|检索|定位|核对|梳理|描述|介绍|有哪些|是什么|为什么|怎么|如何|是否|能不能|多少)/,
  /\b(?:read|show|list|explain|describe|summarize|summarise|analyze|analyse|report|find|search|locate|inspect|check|review|what|why|how|which|where|who|tell|print|display|look|see|compare|count)\b/i,
];

/** 新建意图：目标还不存在，只排写入，不排 edit 与 read。 */
const CREATE_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:新增|添加|增加|创建|新建|生成|写入|写进|补上|补齐)/,
  /\b(?:add|create|new|write|append|insert|generate|scaffold)\b/i,
];

/** 验证诉求：任务明确要求验证 / 测试 / 检查时，bash 才是必经步骤。 */
const VERIFY_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:验证|校验|测试|自检|检查|跑一遍|回归|构建)/,
  /\b(?:verify|test|tests|lint|typecheck|build|check)\b/i,
];

/** 纯概念问答：只问答案、不指向具体文件时按问答模板排（仍然只读）。 */
const QA_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:是什么|为什么|怎么|如何|能不能|是否|多少|区别|原理|概念)/,
  /\b(?:what|why|how|which|who|explain|difference)\b/i,
];

/** 「把 A 改成 B」这类替换对：拿到真实原文与新内容，edit 才允许是必经步骤。 */
const REPLACEMENT_PATTERNS: readonly RegExp[] = [
  /(?:把|将)?\s*(?<from>[^，,。；;]{1,80}?)\s*(?:改成|改为|换成|替换为|替换成|变成)\s*(?<to>[^，,。；;]{1,80}?)\s*(?:并|然后|再|，|,|。|；|;|$)/,
  /\b(?:replace|change)\s+(?<from>.{1,80}?)\s+(?:with|to)\s+(?<to>.{1,80}?)\s*(?:and|then|,|\.|$)/i,
];

/**
 * 任务意图分类：纯问答 / 只读 / 新建 / 改写 / 读写混合。纯函数，只看任务文本。
 *
 * 分类直接决定选哪套模板，因此也就决定了会不会排 edit / write / bash——
 * 这是「所有任务指令生成的计划都能执行」的根，而不是给某个任务打补丁。
 */
export function classifyPlanTask(taskText: string): PlanTaskKind {
  const text = typeof taskText === 'string' ? taskText.trim() : '';
  if (text === '') return 'modify';
  const wantsWrite = STRONG_WRITE_INTENT_PATTERNS.some((pattern) => pattern.test(text));
  const wantsRead = READ_INTENT_PATTERNS.some((pattern) => pattern.test(text));
  const weakWrite = WEAK_WRITE_INTENT_PATTERNS.some((pattern) => pattern.test(text));
  if (wantsWrite && wantsRead) return 'mixed';
  if (wantsWrite) {
    return CREATE_INTENT_PATTERNS.some((pattern) => pattern.test(text)) ? 'create' : 'modify';
  }
  if (wantsRead) {
    // 指向具体文件的是「只读查阅」，纯概念提问是「问答」；两者都不排修改。
    const conceptual = QA_INTENT_PATTERNS.some((pattern) => pattern.test(text));
    return conceptual && extractPathHint(text) === undefined ? 'qa' : 'read';
  }
  if (weakWrite) return 'modify';
  return /[?？]/.test(text) ? 'qa' : 'modify';
}

/**
 * 任务是不是只读/问答类：纯函数，只看任务文本，不读盘不发请求。
 *
 * 判定分三层，避免「修改」这类兼作名词的词把只读任务误判成写任务：
 * ① 强写意图 → 写任务；② 只读意图 → 只读任务；③ 弱写意图兜底 → 写任务。
 * 都不命中时默认写任务（保守：多排一步可取消，漏排一步会做不完整）。
 */
export function isReadOnlyTask(taskText: string): boolean {
  const text = typeof taskText === 'string' ? taskText.trim() : '';
  if (text === '') return false;
  const kind = classifyPlanTask(text);
  return kind === 'read' || kind === 'qa';
}

/**
 * 任务是否要求收尾验证：没有验证诉求时 bash 降级为可选，不硬塞必跑命令。
 *
 * 先摘掉文件路径再判断——`tests/plan-intent.test.ts` 里的 tests 是文件名，
 * 不是「跑测试」的诉求，否则新建任务会被误排一条必跑的验证命令。
 */
export function wantsVerification(taskText: string): boolean {
  const text =
    typeof taskText === 'string' ? taskText.replace(FILE_HINT_PATTERN, ' ') : '';
  return VERIFY_INTENT_PATTERNS.some((pattern) => pattern.test(text));
}

/** 去掉「把 / 将 / 里的 / 引号」这些包裹，只留可执行的原文与新内容。 */
function cleanReplacementSide(raw: string | undefined, pathHint: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw;
  if (pathHint) value = value.split(pathHint).join(' ');
  value = value
    .replace(/^(?:把|将)\s*/, '')
    .replace(/^(?:里|中|内)?的\s*/, '')
    // 引号与反引号写成 Unicode 转义：源码里出现裸引号会破坏全仓语料的字面量剥除。
    .replace(/^[\s\u0027\u0022\u0060「」]+|[\s\u0027\u0022\u0060「」]+$/g, '')
    .trim();
  // 摘掉路径后可能残留「里的 / 的」这类连接词：再循环剥一遍，直到稳定。
  let previous = '';
  while (value !== previous) {
    previous = value;
    value = value
      .trim()
      .replace(/^(?:把|将)\s*/, '')
      .replace(/^(?:里面|里|中|内)?的\s*/, '');
  }
  return value === '' ? undefined : value;
}

/**
 * 从任务文本里解析「把 A 改成 B」这类替换对。
 *
 * 改写任务靠它决定 edit 是否真的可执行：拿不到原文与新内容时，
 * edit 只能是可选步骤——这正是 planUi.ts:244 无条件 required:true 的根因修复。
 */
export function extractReplacementPair(taskText: string): { from: string; to: string } | undefined {
  const text = typeof taskText === 'string' ? taskText.trim() : '';
  if (text === '') return undefined;
  const pathHint = extractPathHint(text);
  for (const pattern of REPLACEMENT_PATTERNS) {
    const match = pattern.exec(text);
    const from = cleanReplacementSide(match?.groups?.from, pathHint);
    const to = cleanReplacementSide(match?.groups?.to, pathHint);
    if (from !== undefined && to !== undefined && from !== to) return { from, to };
  }
  return undefined;
}

/** 计划里的一步：与内核 PlanStep 的展示字段一一对应。 */
export interface PlanStepUi {
  index: number;
  stage: Stage;
  tool: string;
  goal: string;
  expect: string;
  required: boolean;
  when?: string;
  args: Record<string, unknown>;
  observed?: { ok: boolean; text: string };
}

/** 按阶段分组的视图：PlanPanel 逐组渲染，组内保持计划的原始顺序。 */
export interface PlanStageGroup {
  stage: Stage;
  zh: string;
  en: string;
  steps: PlanStepUi[];
  requiredCount: number;
}

export interface PlanSummaryUi {
  stepCount: number;
  requiredCount: number;
  optionalCount: number;
  /** 按首次出现顺序去重的工具名。 */
  tools: string[];
}

export interface PlanView {
  version: number;
  task: string;
  source: PlanSource;
  /** 计划形态：只读任务没有 modify / verify 步骤，面板据此说明而不是当成缺步骤。 */
  intent: PlanIntent;
  /** 任务意图分类：摘要里按它解释「为什么没有修改步骤」。 */
  kind: PlanTaskKind;
  steps: PlanStepUi[];
  stages: PlanStageGroup[];
  summary: PlanSummaryUi;
  /** 没有可执行步骤：组件据此走空态，而不是渲染一个空壳。 */
  empty: boolean;
}

export interface ExecutableStepUi {
  index: number;
  planIndex: number;
  stage: Stage;
  tool: string;
  args: Record<string, unknown>;
  goal: string;
  expect: string;
}

export interface SkippedStepUi {
  index: number;
  tool: string;
  reason: string;
}

/** 用户确认后交给上层 dispatch 的序列，形态对齐内核 ExecutablePlan。 */
export interface ExecutablePlanUi {
  version: number;
  task: string;
  steps: ExecutableStepUi[];
  sequence: string[];
  skipped: SkippedStepUi[];
}

/** trace 入参：既接受 steps 数组，也接受整份 trace 对象。 */
export type PlanTraceInput =
  | readonly TraceStep[]
  | { readonly steps?: readonly TraceStep[]; readonly task?: string };

export interface PlanInput {
  task: string;
  trace?: PlanTraceInput | null;
  maxSteps?: number;
  /** 显式目标文件，优先于任务文本里的启发式提取。 */
  path?: string;
  /** 显式搜索字面量，优先于引号里的内容。 */
  keyword?: string;
  verifyCommand?: string;
  /** 显式指定意图，覆盖 isReadOnlyTask 的自动识别。 */
  intent?: PlanIntent;
}

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : flat.slice(0, limit) + '…';
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function baseName(target: string): string {
  const parts = toPosixPath(target).split('/');
  return parts[parts.length - 1] || target;
}

function asText(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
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

/** 参数摘要：给人读的一行，过长截断；对象值按 JSON 收起。 */
export function formatPlanArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (entries.length === 0) return '';
  return entries
    .map(([key, value]) => {
      if (typeof value === 'string') return key + '=' + clip(value, ARG_CLIP);
      if (value === null || value === undefined) return key + '=—';
      try {
        return key + '=' + clip(JSON.stringify(value), ARG_CLIP);
      } catch {
        return key + '=…';
      }
    })
    .join(' · ');
}

/** 重点看的两类行：可选步骤、trace 里失败过的步骤。 */
export function stepTone(step: PlanStepUi): 'required' | 'optional' | 'failed' {
  if (step.observed && !step.observed.ok) return 'failed';
  return step.required ? 'required' : 'optional';
}

/** 步骤构造器：统一维护 index，避免每套模板各写一遍序号。 */
function stepPusher(steps: PlanStepUi[]): (step: Omit<PlanStepUi, 'index'>) => void {
  return (step) => {
    steps.push({ ...step, index: steps.length });
  };
}

/**
 * 只读 / 问答任务的计划：只排「定位 + 理解」，不排 modify / verify。
 *
 * 真实缺陷：只读任务（如「阅读 README.md 第一行并报告」）也被排了 edit，
 * 执行到编辑阶段就失败停下。只读任务的答案是 read 的结果，没有可改的东西，
 * 跑 npm run verify 同样没有意义——所以这里连 bash 一起不排。
 */
function buildReadOnlySteps(taskText: string, options: PlanInput): PlanStepUi[] {
  const target = options.path ? toPosixPath(options.path) : extractPathHint(taskText);
  const keyword = options.keyword ?? extractKeywordHint(taskText);
  const base = target ? baseName(target) : undefined;
  const focus = target ?? (keyword ? '含「' + keyword + '」的文件' : '目标文件');
  const steps: PlanStepUi[] = [];
  const push = stepPusher(steps);

  // 目标文件已知时不必再浏览顶层；路径未知才需要先看目录结构。
  if (!target) {
    push({
      stage: 'survey',
      tool: 'list_dir',
      goal: '浏览工作区顶层，确认候选目录',
      expect: '得到 file / dir 清单，能看出候选目录在哪一层',
      required: true,
      args: { path: '.', depth: 1 },
    });
  }

  push({
    stage: 'locate',
    tool: 'glob',
    goal: base ? '按文件名定位 ' + base + ' 的完整路径' : '按扩展名定位候选源码文件',
    expect: base ? 'matches 至少一条以 ' + base + ' 结尾的路径' : 'matches 非空，得到候选文件列表',
    required: true,
    args: { pattern: base ? '**/' + base : '**/*.{ts,tsx,js}' },
  });

  // 只有任务里真有可搜字面量时才排 grep：只读任务不接受空 pattern 的无效步骤。
  if (keyword) {
    push({
      stage: 'locate',
      tool: 'grep',
      goal: '在候选文件里搜索字面量 ' + keyword + '，确认唯一命中位置',
      expect: 'matches 至少一条，line 号可直接喂给 read',
      required: true,
      when: 'glob 命中多个文件，或需要确认唯一位置时',
      args: { pattern: keyword, path: '.' },
    });
  }

  push({
    stage: 'understand',
    tool: 'read',
    goal: '读取 ' + focus + '，拿到带行号的原文并据此作答',
    expect: 'numbered 含目标行号，content 保留原文，足以直接回答任务',
    required: true,
    args: { path: target ?? base ?? '<定位结果>' },
  });

  return capPlanSteps(steps, options.maxSteps ?? DEFAULT_MAX_PLAN_STEPS);
}

/**
 * 新建任务的计划：目标文件还不存在，只排「写入 + 确认」。
 *
 * 新建时没有可读的原文，排 read 与 edit 都会落空（read NOT_FOUND、
 * edit 无 old_content 可匹配），这正是「某步失败」的另一类来源。
 */
function buildCreateSteps(taskText: string, options: PlanInput): PlanStepUi[] {
  const target = options.path ? toPosixPath(options.path) : extractPathHint(taskText);
  const base = target ? baseName(target) : undefined;
  const focus = target ?? '目标新文件';
  const verify = wantsVerification(taskText);
  const verifyCommand = options.verifyCommand ?? PLAN_DEFAULT_VERIFY;
  const steps: PlanStepUi[] = [];
  const push = stepPusher(steps);

  push({
    stage: 'survey',
    tool: 'list_dir',
    goal: base ? '浏览工作区顶层，确认 ' + base + ' 该落在哪一层目录' : '浏览工作区顶层，确认新文件的落点目录',
    expect: '得到 file / dir 清单，能看出目标目录在哪一层',
    required: true,
    args: { path: '.', depth: 1 },
  });

  push({
    stage: 'locate',
    tool: 'glob',
    goal: base ? '确认 ' + base + ' 尚不存在，避免覆盖已有文件' : '确认目标路径尚未被占用',
    expect: 'matches 为空；非空说明文件已存在，应改走改写模板',
    required: true,
    args: { pattern: base ? '**/' + base : '**/*' },
  });

  push({
    stage: 'modify',
    tool: 'write',
    goal: '新建 ' + focus + '，写入完整内容',
    expect: 'write 返回成功；命中已存在路径会返回 WRITE_EXISTS',
    required: true,
    args: { path: target ?? '<新文件路径>', content: '<完整文件内容>' },
  });

  // 任务没要求验证时不排必跑的 bash：新建后跑不跑由执行端按需决定。
  if (verify) {
    push({
      stage: 'verify',
      tool: 'bash',
      goal: '执行 ' + verifyCommand + '，用 exit_code 判定收工',
      expect: 'exit_code === 0；非 0 回到 write 修正内容',
      required: true,
      args: { command: verifyCommand },
    });
  }

  return capPlanSteps(steps, options.maxSteps ?? DEFAULT_MAX_PLAN_STEPS);
}

/**
 * 改写 / 读写混合任务的计划：五阶段模板，但每一步的 required 与实际可执行性一致。
 *
 * 三处根因级约束（原实现无条件 required:true）：
 * ① edit 只有拿到「把 A 改成 B」这种真实替换对时才是必经步骤，否则降为可选；
 * ② grep 没有字面量时不排（不再保留一个空 pattern 的步骤）；
 * ③ bash 只有任务明确要求验证时才是必经，否则降为可选。
 */
function buildWriteSteps(taskText: string, options: PlanInput, kind: PlanTaskKind): PlanStepUi[] {
  const target = options.path ? toPosixPath(options.path) : extractPathHint(taskText);
  const keyword = options.keyword ?? extractKeywordHint(taskText);
  const verifyCommand = options.verifyCommand ?? PLAN_DEFAULT_VERIFY;
  const base = target ? baseName(target) : undefined;
  const focus = target ?? (keyword ? '含「' + keyword + '」的文件' : '目标文件');
  const pair = extractReplacementPair(taskText);
  const verify = options.verifyCommand !== undefined || wantsVerification(taskText);
  const steps: PlanStepUi[] = [];
  const push = stepPusher(steps);

  push({
    stage: 'survey',
    tool: 'list_dir',
    goal: target ? '浏览工作区顶层，确认 ' + base + ' 所在的目录层级' : '浏览工作区顶层，确认候选目录',
    expect: '得到 file / dir 清单，能看出候选目录在哪一层',
    required: true,
    args: { path: '.', depth: 1 },
  });

  push({
    stage: 'locate',
    tool: 'glob',
    goal: base ? '按文件名定位 ' + base + ' 的完整路径' : '按扩展名定位候选源码文件',
    expect: base ? 'matches 至少一条以 ' + base + ' 结尾的路径' : 'matches 非空，得到候选文件列表',
    required: true,
    args: { pattern: base ? '**/' + base : '**/*.{ts,tsx,js}' },
  });

  // 没有字面量就不排 grep：空 pattern 的步骤既搜不到东西，也只会多一次失败。
  if (keyword) {
    push({
      stage: 'locate',
      tool: 'grep',
      goal: '在候选文件里搜索字面量 ' + keyword + '，确认唯一命中位置',
      expect: 'matches 至少一条，line 号可直接喂给 read',
      required: true,
      when: 'glob 命中多个文件，或需要确认唯一位置时',
      args: { pattern: keyword, path: '.' },
    });
  }

  push({
    stage: 'understand',
    tool: 'read',
    goal: '读取 ' + focus + '，拿到带行号的原文',
    expect: 'numbered 含目标行号，content 保留原文供精确匹配',
    required: true,
    args: { path: target ?? base ?? '<定位结果>' },
  });

  // 根因修复：只有拿到「把 A 改成 B」这种真实替换对时才排 edit。
  //
  // 原来无条件排一条 required:true 的 edit，old_content 只能填占位符；执行端拿占位符
  // 去原文里匹配，一定命中不了，于是报「编辑阶段失败，停止」。计划里排一步注定失败的
  // 编辑，就是把用户的任务判死。没有替换对时，改哪一段只能由 read 的原文决定——
  // 这时计划给出定位 + 阅读，改法交给执行端按真实内容判断，不硬编一条必失败步骤。
  if (pair) {
    push({
      stage: 'modify',
      tool: 'edit',
      goal: '把 ' + focus + ' 里的「' + pair.from + '」替换为「' + pair.to + '」',
      expect: '返回替换处数 ≥ 1，文件只改目标片段',
      required: true,
      when: 'read 的原文与「' + pair.from + '」逐字一致时',
      args: {
        path: target ?? base ?? '<定位结果>',
        old_content: pair.from,
        new_content: pair.to,
      },
    });
  }

  // 不再排兜底的 write：新建任务由 create 模板负责，改写任务里硬塞一条
  // 「若不存在则新建」只会让执行端在文件已存在时撞 WRITE_EXISTS。
  // 只有任务明确要求验证时才排 bash：没要求时跑 npm run verify 只会换来一次无关的失败。
  if (verify) {
    push({
      stage: 'verify',
      tool: 'bash',
      goal: '执行 ' + verifyCommand + '，用 exit_code 判定收工',
      expect: 'exit_code === 0；非 0 回到 read / edit 继续改',
      required: true,
      when: '任务明确要求验证 / 测试时',
      args: { command: verifyCommand },
    });
  }

  // 混合任务若还带替换对，补一句「先读后改」的语义说明，让摘要看得懂顺序。
  if (kind === 'mixed' && pair) {
    steps.forEach((step) => {
      if (step.tool === 'edit') step.goal = '读完后把「' + pair.from + '」替换为「' + pair.to + '」';
    });
  }

  return capPlanSteps(steps, options.maxSteps ?? DEFAULT_MAX_PLAN_STEPS);
}

/** 按任务形态选模板：这是「计划能不能执行」的唯一分岔点。 */
function buildStepsFromTask(
  taskText: string,
  options: PlanInput,
  intent: PlanIntent,
  kind: PlanTaskKind,
): PlanStepUi[] {
  if (intent === 'read') return buildReadOnlySteps(taskText, options);
  if (kind === 'create') return buildCreateSteps(taskText, options);
  return buildWriteSteps(taskText, options, kind);
}

function goalOfTraceStep(step: TraceStep): string {
  const args = step.args ?? {};
  switch (step.tool) {
    case 'list_dir':
      return '列出 ' + asText(args.path, '.') + ' 下的文件与目录';
    case 'glob':
      return '按 ' + asText(args.pattern, '**/*') + ' 匹配文件路径';
    case 'grep':
      return '在 ' + asText(args.path, '.') + ' 里搜索 ' + asText(args.pattern, '<字面量>');
    case 'read': {
      const file = asText(args.path, '<目标文件>');
      const end = args.end_line;
      if (end === undefined || end === null) return '读取 ' + file;
      return '读取 ' + file + ' 的第 ' + String(args.start_line ?? 1) + '-' + String(end) + ' 行';
    }
    case 'write':
      return '新建 ' + asText(args.path, '<新文件>');
    case 'edit':
      return '把 ' + asText(args.path, '<目标文件>') + ' 里的原文替换为新内容';
    case 'bash':
      return '执行 ' + asText(args.command, '<验证命令>');
    default:
      return '调用 ' + step.tool;
  }
}

function expectOfTraceStep(step: TraceStep): string {
  if (step.result.ok) return '成功：' + clip(step.result.text ?? '', OBSERVED_CLIP);
  const code = step.result.error?.code ?? 'FAILED';
  const message = step.result.error?.message ?? '';
  return '失败(' + code + ')：' + clip(message, OBSERVED_CLIP) + '，需重试';
}

function toStepFromTrace(step: TraceStep): PlanStepUi {
  const stage = (PLAN_STAGES as readonly string[]).includes(step.stage ?? '')
    ? (step.stage as Stage)
    : 'survey';
  const text = step.result.ok
    ? (step.result.text ?? '')
    : (step.result.error?.code ?? 'FAILED') + '：' + (step.result.error?.message ?? '');
  return {
    index: 0,
    stage,
    tool: step.tool,
    goal: goalOfTraceStep(step),
    expect: expectOfTraceStep(step),
    required: true,
    args: { ...step.args },
    observed: { ok: step.result.ok, text: clip(text, OBSERVED_CLIP) },
  };
}

/** 裁剪优先级与内核一致：可选新建 → 冗余搜索 → 文件名定位 → 目录浏览。 */
const STEP_DROP_PRIORITY: readonly string[] = ['write', 'grep', 'glob', 'list_dir'];

/**
 * 定位类参数：这些值决定工具「打到哪里」，占位符意味着这一步按计划跑一定失败。
 * content / old_content / new_content 不算——计划阶段本来就不可能知道文件内容。
 */
const LOCATOR_ARGS: readonly string[] = ['path', 'pattern', 'command'];

/** edit 的原文与新内容：计划期拿不到时这一步无法执行，只能等 read 结果。 */
const EDIT_CONTENT_ARGS: readonly string[] = ['old_content', 'new_content'];

function isPlaceholderValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim().startsWith('<');
}

/**
 * 这一步的参数在计划期是不是还定不下来。
 *
 * 定位参数（path / pattern / command）定不下来，工具连打哪儿都不知道；
 * edit 的原文定不下来，替换一定命中不了。write 的 content 不算——那本来就该由执行端生成。
 */
function hasPlaceholderLocator(step: PlanStepUi): boolean {
  const keys = step.tool === 'edit' ? [...LOCATOR_ARGS, ...EDIT_CONTENT_ARGS] : LOCATOR_ARGS;
  return keys.some((key) => isPlaceholderValue(step.args[key]));
}

/**
 * 必经步骤必须真的能执行：参数还是占位符时降级为可选，并写明补参条件。
 *
 * 这是根因的通用收口——planUi.ts:244 当年无条件 required:true，让 edit 在没有
 * 原文时也成了必经步骤，执行端只能报「编辑阶段失败，停止」。
 * 放在所有模板的共同出口，任何新模板都自动受约束，不用逐个打补丁。
 */
function normalizeRequiredSteps(steps: PlanStepUi[]): PlanStepUi[] {
  return steps.map((step) =>
    step.required && hasPlaceholderLocator(step)
      ? {
          ...step,
          required: false,
          when: step.when ?? '先用定位结果把参数补成真实值，再执行这一步',
        }
      : step,
  );
}

function capPlanSteps(steps: PlanStepUi[], maxSteps: number): PlanStepUi[] {
  const normalized = normalizeRequiredSteps(steps);
  if (!Number.isFinite(maxSteps) || maxSteps <= 0) {
    return normalized.map((step, index) => ({ ...step, index }));
  }
  const kept = normalized.map((step) => ({ ...step }));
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

function normalizeTrace(input: PlanInput['trace']): readonly TraceStep[] | null {
  if (!input) return null;
  if (Array.isArray(input)) {
    return input.length > 0 ? (input as readonly TraceStep[]) : null;
  }
  const steps = (input as { steps?: readonly TraceStep[] }).steps;
  return Array.isArray(steps) && steps.length > 0 ? steps : null;
}

function traceTask(input: PlanInput['trace']): string {
  if (!input || Array.isArray(input)) return '';
  const task = (input as { task?: unknown }).task;
  return typeof task === 'string' ? task.trim() : '';
}

function groupByStage(steps: PlanStepUi[]): PlanStageGroup[] {
  const groups: PlanStageGroup[] = [];
  for (const stage of PLAN_STAGES) {
    const bucket = steps.filter((step) => step.stage === stage);
    if (bucket.length === 0) continue;
    groups.push({
      stage,
      zh: STAGE_NAMES[stage].zh,
      en: STAGE_NAMES[stage].en,
      steps: bucket,
      requiredCount: bucket.filter((step) => step.required).length,
    });
  }
  return groups;
}

function summarize(steps: PlanStepUi[]): PlanSummaryUi {
  const tools: string[] = [];
  let requiredCount = 0;
  for (const step of steps) {
    if (!tools.includes(step.tool)) tools.push(step.tool);
    if (step.required) requiredCount += 1;
  }
  return {
    stepCount: steps.length,
    requiredCount,
    optionalCount: steps.length - requiredCount,
    tools,
  };
}

/**
 * 折出可渲染的计划视图：给 trace 就按真实轨迹反推，只给任务就按五阶段模板推导。
 * 两者都没有时返回空视图（empty=true），由组件走空态，不抛错。
 *
 * 任务模板按意图分类（classifyPlanTask）选：纯问答 / 只读只排定位与理解，
 * 新建只排写入与确认，改写与读写混合走五阶段模板但每步 required 与实际可执行性一致。
 */
export function buildPlanView(input: PlanInput): PlanView {
  const taskText = typeof input.task === 'string' ? input.task.trim() : '';
  const traceSteps = normalizeTrace(input.trace);
  const maxSteps = input.maxSteps ?? DEFAULT_MAX_PLAN_STEPS;
  // trace 反推不做意图裁剪：真实发生过的步骤原样保留，只有任务模板才按意图选模板。
  const tracePlan = traceSteps ? capPlanSteps(traceSteps.map(toStepFromTrace), maxSteps) : null;
  const intent: PlanIntent = tracePlan
    ? tracePlan.some((step) => step.tool === 'edit' || step.tool === 'write')
      ? 'write'
      : 'read'
    : taskText
      ? (input.intent ?? (isReadOnlyTask(taskText) ? 'read' : 'write'))
      : 'write';
  const kind: PlanTaskKind = tracePlan
    ? tracePlan.some((step) => step.tool === 'edit' || step.tool === 'write')
      ? 'modify'
      : 'read'
    : taskText
      ? classifyPlanTask(taskText)
      : 'modify';
  const steps = tracePlan ?? (taskText ? buildStepsFromTask(taskText, input, intent, kind) : []);
  const task = taskText || traceTask(input.trace) || '未命名任务';
  return {
    version: PLAN_VERSION,
    task,
    source: traceSteps ? 'trace' : 'task',
    intent,
    kind,
    steps,
    stages: groupByStage(steps),
    summary: summarize(steps),
    empty: steps.length === 0,
  };
}

/**
 * 用户确认后的执行序列：与内核 applyPlanConfirmed 同语义——
 * 按序给出可 dispatch 的步骤，被跳过的步骤连同原因单列，不静默丢弃。
 */
export function toExecutablePlan(
  view: PlanView,
  options: { skipOptional?: boolean } = {},
): ExecutablePlanUi {
  const steps: ExecutableStepUi[] = [];
  const skipped: SkippedStepUi[] = [];
  for (const step of view.steps) {
    if (options.skipOptional === true && !step.required) {
      skipped.push({ index: step.index, tool: step.tool, reason: '可选步骤，按确认选项跳过' });
      continue;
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
  return {
    version: view.version,
    task: view.task,
    steps,
    sequence: steps.map((step) => step.tool),
    skipped,
  };
}

/** 一句话摘要：面板标题右侧与状态条复用同一份措辞。 */
export function planSummaryLine(view: PlanView): string {
  if (view.empty) return '还没有可执行的步骤';
  const source = view.source === 'trace' ? '真实轨迹' : '任务描述';
  const optional = view.summary.optionalCount > 0 ? ' · 可选 ' + view.summary.optionalCount + ' 步' : '';
  // 只读 / 问答 / 新建任务没有完整的 modify 与 verify 阶段：摘要里讲清楚，避免用户以为计划缺了一半。
  const note = view.source === 'task' ? KIND_NOTES[view.kind] : '';
  return (
    view.summary.stepCount +
    ' 步 · 必经 ' +
    view.summary.requiredCount +
    optional +
    ' · 来源 ' +
    source +
    note
  );
}
