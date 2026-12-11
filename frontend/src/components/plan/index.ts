/**
 * Plan 工作流 feature 出口：计划 → 确认 → 执行的 UI 层。
 *
 * 内核 backend/src/agent/plan.ts 负责 buildPlan / applyPlanConfirmed；
 * 前端在 lib/planUi.ts 镜像同一套模板与裁剪规则（不 import 后端代码），
 * 本目录只做呈现：阶段分组、每步的工具 / 目标 / 预期、可选步骤与确认条。
 *
 * 组件只读：不 fetch、不写盘，唯一出口是 onConfirm / onCancel 回调。
 * 由 App.tsx 接线（本目录不自行挂载，避免与壳层改动冲突）。
 * 具名导出：便于按需挂载，也让消费方断言有稳定锚点。
 */
export { PlanPanel } from './PlanPanel';
export type { PlanPanelProps } from './PlanPanel';
export { PlanStepRow } from './PlanStepRow';
export type { PlanStepRowProps } from './PlanStepRow';
// 纯推导层一并透出：调用方要自己算执行序列或摘要时，不必再深入 lib 路径。
export {
  DEFAULT_MAX_PLAN_STEPS,
  PLAN_DEFAULT_VERIFY,
  PLAN_EMPTY_HINT,
  PLAN_STAGES,
  PLAN_TOOL_NAMES,
  PLAN_VERSION,
  buildPlanView,
  extractKeywordHint,
  extractPathHint,
  formatPlanArgs,
  planSummaryLine,
  stepTone,
  toExecutablePlan,
} from '../../lib/planUi';
export type {
  ExecutablePlanUi,
  ExecutableStepUi,
  PlanInput,
  PlanStageGroup,
  PlanStepUi,
  PlanSummaryUi,
  PlanTraceInput,
  PlanView,
  SkippedStepUi,
  Stage,
} from '../../lib/planUi';
