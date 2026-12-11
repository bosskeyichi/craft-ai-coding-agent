/**
 * 创新交互面板的统一出口。
 *
 * 两个面板都只读、无副作用，数据从既有 trace / 实时步骤推导：
 * - StagePipeline：五阶段流水线（阶段高亮、工具构成、体量、失败码、失败热点）
 * - SessionBranch：会话分支树（回改分叉、放弃的步骤、跨面板定位）
 *
 * 两个面板都自带空态：没有步骤时，流水线铺五格骨架（每格标出该阶段用的工具），
 * 分支树给三行回改规则说明——首屏就看得见创新，不用等一次运行。
 *
 * 由 App.tsx 接线（本目录不自行挂载，避免与壳层改动冲突）。
 */
export { StagePipeline } from './StagePipeline';
export type { StagePipelineProps } from './StagePipeline';
export { SessionBranch } from './SessionBranch';
export type { SessionBranchProps } from './SessionBranch';
// 纯推导层一并透出：调用方要自己算阶段格 / 失败热点时，不必再深入 lib 路径。
export {
  PIPELINE_STAGES,
  PIPELINE_EMPTY_HINT,
  STAGE_NAMES,
  STAGE_TOOLS,
  buildHotspots,
  buildPipeline,
  formatBytes,
  formatDuration,
} from '../../lib/innovationPipeline';
export type { FailureHotspot, PipelineView, Stage, StageCell, StageState } from '../../lib/innovationPipeline';
