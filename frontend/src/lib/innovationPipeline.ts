/**
 * 五阶段流水线的纯推导层。
 *
 * 输入是内核既有的 AgentStep[]（或 trace）；输出是「每个阶段 → 步数 / 工具构成 /
 * 体量 / 状态」，供 components/innovation/StagePipeline.tsx 渲染流水线。
 *
 * 边界：阶段名逐字取自后端 PLAN_STAGES，不新增阶段、不改七工具集合；
 * 本文件不碰 DOM、不发请求，既是组件的数据源，也能在 node 测试里直接跑。
 */
import type { TraceStep } from './trace';

export type Stage = 'survey' | 'locate' | 'understand' | 'modify' | 'verify';

/** 阶段顺序与后端 PLAN_STAGES 一致；顺序本身参与「回改」判定，不能随意调换。 */
export const PIPELINE_STAGES: readonly Stage[] = ['survey', 'locate', 'understand', 'modify', 'verify'];

/** 阶段的双语名：中文做主标签，英文做等宽副标签（IDE 面板里两层标签的常见写法）。 */
export const STAGE_NAMES: Record<Stage, { zh: string; en: string }> = {
  survey: { zh: '浏览', en: 'SURVEY' },
  locate: { zh: '定位', en: 'LOCATE' },
  understand: { zh: '理解', en: 'UNDERSTAND' },
  modify: { zh: '修改', en: 'MODIFY' },
  verify: { zh: '验证', en: 'VERIFY' },
};

/**
 * 每个阶段的代表性工具（与内核七工具一一对应）。
 * 空态骨架用它说明「这一格将来会装什么」，而不是留一句「未进入」——
 * 首屏就能读出这条流水线是怎么跑的。
 */
export const STAGE_TOOLS: Record<Stage, readonly string[]> = {
  survey: ['list_dir'],
  locate: ['glob', 'grep'],
  understand: ['read'],
  modify: ['write', 'edit'],
  verify: ['bash'],
};

export type StageState = 'pending' | 'active' | 'done' | 'failed';

/** 流水线只关心这几个字段：从 TraceStep 折出来的最小输入，测试里可以直接造。 */
export interface PipelineStepLike {
  index: number;
  stage: string | null;
  tool: string;
  ok: boolean;
  errorCode?: string;
  /** 该步产出的可读文本体量（字符数），用来画阶段体量条，不参与任何业务判断。 */
  bytes?: number;
}

export interface StageCell {
  stage: Stage;
  zh: string;
  en: string;
  state: StageState;
  stepCount: number;
  /** 工具构成，按次数降序；同次数按名字排，保证渲染稳定。 */
  tools: { name: string; count: number }[];
  bytes: number;
  /** 本阶段出现过的错误码（去重、保序），失败阶段在详情条里直接显示。 */
  errors: string[];
  firstIndex: number | null;
  lastIndex: number | null;
  /** 本阶段体量占全链路体量的百分比（0-100，取整）；空态为 0。 */
  bytesShare: number;
  /** 本阶段失败步数（不是错误码去重数）。 */
  failedCount: number;
  /** 本阶段失败步占本阶段步数的百分比（0-100，取整）；无失败或空态为 0。 */
  failShare: number;
}

export interface PipelineView {
  cells: StageCell[];
  totalSteps: number;
  totalBytes: number;
  failedSteps: number;
  /** stage 为空或不是五阶段的步数：不静默丢弃，单独计数给界面说明。 */
  unknownStageSteps: number;
  /** 最后到达的阶段；流式时它是「正在进行」的那一格。 */
  current: Stage | null;
  /** 已进入阶段数 / 5，用于轨道填充长度；不按最远下标算，避免中间空阶段伪装成进度。 */
  progress: number;
}

export function asStage(value: string | null | undefined): Stage | null {
  if (!value) return null;
  return (PIPELINE_STAGES as readonly string[]).includes(value) ? (value as Stage) : null;
}

/** 阶段序号：-1 表示不是五阶段之一；回改判定依赖这个序号的大小关系。 */
export function stageOrder(stage: Stage | null): number {
  return stage === null ? -1 : PIPELINE_STAGES.indexOf(stage);
}

/** TraceStep[] → 流水线输入。只读，不改原数组，保留步序。 */
export function toPipelineSteps(steps: readonly TraceStep[] | null | undefined): PipelineStepLike[] {
  if (!steps || steps.length === 0) return [];
  return steps.map((step) => {
    const ok = step.result?.ok === true;
    const text = typeof step.result?.text === 'string' ? step.result.text : '';
    return {
      index: step.index,
      stage: step.stage ?? null,
      tool: step.tool,
      ok,
      errorCode: ok ? undefined : (step.result?.error?.code ?? 'FAILED'),
      bytes: text.length,
    };
  });
}

/**
 * 折叠成流水线视图。
 *
 * 状态规则（流式与回放共用一套）：
 * - 没进过这个阶段 → pending；
 * - 有失败步 → failed（失败优先于进行中，界面必须先把问题露出来）；
 * - live 且是最后到达的阶段 → active；
 * - 其余有步的阶段 → done（回放时全部按 done）。
 */
export function buildPipeline(
  steps: readonly PipelineStepLike[],
  options: { live?: boolean } = {},
): PipelineView {
  const live = options.live === true;
  const cells: StageCell[] = PIPELINE_STAGES.map((stage) => ({
    stage,
    zh: STAGE_NAMES[stage].zh,
    en: STAGE_NAMES[stage].en,
    state: 'pending',
    stepCount: 0,
    tools: [],
    bytes: 0,
    errors: [],
    firstIndex: null,
    lastIndex: null,
    bytesShare: 0,
    failedCount: 0,
    failShare: 0,
  }));
  const byStage = new Map<Stage, StageCell>();
  const counts = new Map<Stage, Map<string, number>>();
  for (const cell of cells) {
    byStage.set(cell.stage, cell);
    counts.set(cell.stage, new Map());
  }

  let totalSteps = 0;
  let totalBytes = 0;
  let failedSteps = 0;
  let unknownStageSteps = 0;
  let current: Stage | null = null;

  for (const step of steps) {
    totalSteps += 1;
    totalBytes += step.bytes ?? 0;
    if (!step.ok) failedSteps += 1;
    const stage = asStage(step.stage);
    if (stage === null) {
      unknownStageSteps += 1;
      continue;
    }
    const cell = byStage.get(stage) as StageCell;
    const tools = counts.get(stage) as Map<string, number>;
    cell.stepCount += 1;
    cell.bytes += step.bytes ?? 0;
    if (cell.firstIndex === null) cell.firstIndex = step.index;
    cell.lastIndex = step.index;
    if (!step.ok) {
      cell.failedCount += 1;
      const code = step.errorCode ?? 'FAILED';
      if (!cell.errors.includes(code)) cell.errors.push(code);
    }
    tools.set(step.tool, (tools.get(step.tool) ?? 0) + 1);
    current = stage;
  }

  for (const cell of cells) {
    const tools = counts.get(cell.stage) as Map<string, number>;
    cell.tools = [...tools.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    if (cell.stepCount === 0) cell.state = 'pending';
    else if (cell.errors.length > 0) cell.state = 'failed';
    else if (live && cell.stage === current) cell.state = 'active';
    else cell.state = 'done';
  }

  // 两份额度只由既有步数据推导：体量占比与阶段内失败率，供格子里的细条；
  // 分母为 0 时统一取 0，不制造 NaN 让样式塌掉。
  for (const cell of cells) {
    cell.bytesShare = totalBytes > 0 ? Math.round((cell.bytes / totalBytes) * 100) : 0;
    cell.failShare = cell.stepCount > 0 ? Math.round((cell.failedCount / cell.stepCount) * 100) : 0;
  }

  const visited = cells.filter((cell) => cell.stepCount > 0).length;
  return {
    cells,
    totalSteps,
    totalBytes,
    failedSteps,
    unknownStageSteps,
    current,
    progress: Math.round((visited / PIPELINE_STAGES.length) * 100),
  };
}

/**
 * 失败热点：把「错误码 × 阶段 × 工具」折成一行行计数。
 *
 * 对标产品只把失败摊在步骤流里，回看时要一条条翻；这里按同一错误码聚一次，
 * 让「同一个码在哪个阶段被哪把工具反复撞上」在第一眼就成立。
 * 排序：次数降序 → 错误码字典序，保证同样的输入永远渲染成同样的顺序。
 */
export interface FailureHotspot {
  code: string;
  stage: Stage | null;
  tool: string;
  count: number;
  /** 该错误码在全部失败步中的占比（0-100，取整）。 */
  share: number;
  /** 第一次撞上的步号，点它是「去看现场」。 */
  firstIndex: number;
}

export function buildHotspots(steps: readonly PipelineStepLike[]): FailureHotspot[] {
  const buckets = new Map<string, FailureHotspot>();
  let failedTotal = 0;
  for (const step of steps) {
    if (step.ok) continue;
    failedTotal += 1;
    const code = step.errorCode ?? 'FAILED';
    const stage = asStage(step.stage);
    const key = code + '\u0000' + (stage ?? '') + '\u0000' + step.tool;
    const hit = buckets.get(key);
    if (hit) {
      hit.count += 1;
      if (step.index < hit.firstIndex) hit.firstIndex = step.index;
    } else {
      buckets.set(key, { code, stage, tool: step.tool, count: 1, share: 0, firstIndex: step.index });
    }
  }
  const list = [...buckets.values()];
  for (const item of list) {
    item.share = failedTotal > 0 ? Math.round((item.count / failedTotal) * 100) : 0;
  }
  return list.sort(
    (a, b) =>
      b.count - a.count ||
      a.code.localeCompare(b.code) ||
      (a.stage ?? '').localeCompare(b.stage ?? '') ||
      a.tool.localeCompare(b.tool),
  );
}

/** 空态引导：五阶段骨架右侧的一行说明，告诉用户这条流水线还没开跑。 */
export const PIPELINE_EMPTY_HINT = '首步到达后逐格点亮 · 每格标出该阶段用到的工具';

/** 体量：0 B / 512 B / 2.1 KB / 1.4 MB；只保留一位小数，够看且不制造假精度。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return Math.round(bytes) + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/** 耗时：<1s 用毫秒，之后用一位小数秒。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  return (ms / 1000).toFixed(1) + 's';
}
