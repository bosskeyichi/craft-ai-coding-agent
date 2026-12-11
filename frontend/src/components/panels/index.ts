/**
 * 面板出口：新代码统一从本 barrel 引入，不写具体文件路径。
 * 两个面板都是具名导出，调用方按需接线，未接线时不影响既有视图。
 */
export { SkillPanel } from './SkillPanel';
export type { SkillPanelProps } from './SkillPanel';
export { SyncQueuePanel } from './SyncQueuePanel';
export type { SyncQueuePanelProps } from './SyncQueuePanel';
export {
  attemptsLabel,
  formatEnqueuedAt,
  queueRows,
  queueStats,
  replayHint,
  skillRows,
  skillStats,
} from '../../lib/panelApi';
export type { QueueRow, QueueStats, SkillRow, SkillStats, SkillSummary } from '../../lib/panelApi';
