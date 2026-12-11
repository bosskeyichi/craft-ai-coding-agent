/**
 * 批量编辑事务面板的统一出口。
 *
 * 面板只读、无副作用：条目的自检与汇总在 lib/batchUi.ts，写文件由调用方在 onSubmit 里完成。
 * 组件用具名导出（与 components/empty、components/innovation 一致）：接线方由 App.tsx 完成，
 * 未接线前不触发「默认导出组件必须有消费方」的反向门禁，避免顺序耦合。
 */
export { BatchEditPanel } from "./BatchEditPanel";
export type { BatchEditPanelProps } from "./BatchEditPanel";
export { BatchEntryRow } from "./BatchEntryRow";
export type { BatchEntryRowProps } from "./BatchEntryRow";
export {
  BATCH_CHECK_STATUS,
  BATCH_EMPTY_HINT,
  BATCH_PHASE_INFO,
  BATCH_STATUS_INFO,
  blockedHint,
  buildEntryViews,
  buildResultRows,
  countOccurrences,
  describeOutcome,
  isWorkspaceRelativePath,
  lineSpan,
  normalizePath,
  summarizeBatch,
  toBatchOps,
} from "../../lib/batchUi";
export type {
  BatchCheckStatus,
  BatchEntryInput,
  BatchEntryView,
  BatchFileRow,
  BatchFileState,
  BatchOp,
  BatchOpKind,
  BatchOutcome,
  BatchPhase,
  BatchResultLike,
  BatchStatus,
  BatchSummary,
} from "../../lib/batchUi";
