/**
 * 会话分支树：从一条 trace 推出「主线」与「人为分叉」。
 *
 * 为什么需要它：内核的五阶段循环允许收工后回改——同一条 trace 里编辑器会
 * 反复回到 modify / verify，当前位置会多次后退。把每次后退视为一次 replan
 * （一次分叉），就能在同一张图上同时看到「最终主线」和「被放弃的尝试」，
 * 这比拆成多条独立 trace 更接近真实调试过程。
 *
 * 边界：纯推导，不新增数据源、不改 trace schema；节点只引用既有 step.index。
 */
import type { TraceStep } from './trace';
import { PIPELINE_STAGES, asStage, stageOrder } from './innovationPipeline';
import type { Stage } from './innovationPipeline';

/** 一根主分支最多容纳的分叉数：再多就不是「回改」而是抖动，按溢出计数如实上报。 */
export const MAX_BRANCHES = 24;

export type BranchOutcome = 'ok' | 'failed' | 'pending';

export interface BranchStep {
  index: number;
  tool: string;
  stage: Stage | null;
  ok: boolean;
  /** 只在失败步上有值：错误码直接显示在节点上，不点开也能看。 */
  errorCode?: string;
}

export interface BranchNode {
  /** 0 是主线；>=1 是按出现顺序编号的分叉。 */
  id: number;
  /** 分叉起点步号；主线为 -1。 */
  parentStep: number;
  label: string;
  steps: BranchStep[];
  /** 分支状态：有失败步 → failed；分叉末端未收口（trace 结束时还没走到下一阶段）→ pending。 */
  outcome: BranchOutcome;
  stageSpan: Stage[];
  stepCount: number;
  failedCount: number;
}

export interface BranchTree {
  nodes: BranchNode[];
  mainId: number;
  /** 分叉数（不含主线）。 */
  branchCount: number;
  /** 被放弃的步骤总数：主线之外的步数。 */
  droppedSteps: number;
  /** 超过 MAX_BRANCHES 后未展开的分叉数。 */
  overflow: number;
  totalSteps: number;
}

/** 跨面板定位用：给步号，回到它所在的分叉与阶段。 */
export interface BranchLocator {
  branchId: number;
  stage: Stage | null;
  tool: string;
}

function toBranchStep(step: TraceStep): BranchStep {
  const ok = step.result?.ok === true;
  return {
    index: step.index,
    tool: step.tool,
    stage: asStage(step.stage),
    ok,
    ...(ok ? {} : { errorCode: step.result?.error?.code ?? 'FAILED' }),
  };
}

function spanOf(steps: BranchStep[]): Stage[] {
  const seen = new Set<Stage>();
  for (const step of steps) if (step.stage) seen.add(step.stage);
  return PIPELINE_STAGES.filter((stage) => seen.has(stage));
}

/**
 * 分叉判定：当前位置后退 = 同一份计划内改了主意。
 *
 * - 只认 step.stage 落在五阶段内的步；unknown 阶段不参与判定，避免把脏数据当分叉；
 * - 相等不算后退（递归读文件是正常现象）；
 * - 起点是「后退后落到的那个阶段」：分叉从这次改主意开始算，而不是从上一阶段最后一步。
 */
export function buildBranchTree(steps: readonly TraceStep[] | null | undefined): BranchTree {
  const list = steps ?? [];

  // 先按「阶段后退」切段：每段是被放弃或被延续的一次尝试，顺序即时间顺序。
  const segments: { startStep: number; steps: BranchStep[] }[] = [];
  let order = -1;
  for (const step of list) {
    const entry = toBranchStep(step);
    const next = stageOrder(entry.stage);
    const replan = segments.length > 0 && next >= 0 && next < order;
    if (segments.length === 0 || replan) segments.push({ startStep: step.index, steps: [] });
    if (next >= 0) order = next;
    segments[segments.length - 1].steps.push(entry);
  }
  if (segments.length === 0) segments.push({ startStep: -1, steps: [] });

  // 最后一段是「当前还在走的那条」，因此它是主线；更早的段都是被放弃的尝试。
  const lastSegment = segments.length - 1;
  let branchSeq = 0;
  let overflow = 0;
  const nodes: BranchNode[] = segments.map((segment, position) => {
    const isMain = position === lastSegment;
    const id = isMain ? 0 : (branchSeq += 1);
    if (id > MAX_BRANCHES) overflow += 1;
    const failed = segment.steps.filter((step) => !step.ok).length;
    const tail = segment.steps[segment.steps.length - 1];
    const open = isMain && tail !== undefined && stageOrder(tail.stage) < PIPELINE_STAGES.length - 1;
    const outcome: BranchOutcome = failed > 0 ? 'failed' : open ? 'pending' : 'ok';
    return {
      id,
      parentStep: segment.startStep,
      label: isMain ? '主线' : '分叉 ' + id,
      steps: segment.steps,
      outcome,
      stageSpan: spanOf(segment.steps),
      stepCount: segment.steps.length,
      failedCount: failed,
    };
  });

  const droppedSteps = nodes
    .filter((node) => node.id !== 0)
    .reduce((sum, node) => sum + node.stepCount, 0);

  return {
    nodes,
    mainId: 0,
    branchCount: nodes.filter((node) => node.id !== 0).length,
    droppedSteps,
    // 超过上限的分叉只在统计里留痕，界面按 MAX_BRANCHES 截断渲染。
    overflow,
    totalSteps: list.length,
  };
}

/** 步号 → 所在分叉。分支树与步骤列表联动只靠这个函数，组件不各自维护索引。 */
export function locateStep(tree: BranchTree, index: number | null | undefined): BranchLocator | null {
  if (index === null || index === undefined) return null;
  for (const node of tree.nodes) {
    const hit = node.steps.find((step) => step.index === index);
    if (hit) {
      return { branchId: node.id, stage: hit.stage, tool: hit.tool };
    }
  }
  return null;
}

/** 分叉摘要一行：3 步 · modify→verify · 失败 1；界面标题与测试共用同一份文案规则。 */
export function branchSummary(node: BranchNode): string {
  const span = node.stageSpan.length > 0 ? node.stageSpan.join('→') : '无阶段';
  const head = node.stepCount + ' 步 · ' + span;
  if (node.failedCount > 0) return head + ' · 失败 ' + node.failedCount;
  if (node.outcome === 'pending') return head + ' · 未收口';
  return head;
}
