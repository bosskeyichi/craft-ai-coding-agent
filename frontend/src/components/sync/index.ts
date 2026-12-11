/**
 * 同步 feature 出口：本地优先同步引擎在组件层的对外入口。
 * 新代码从本 barrel 引入，避免直接引用具体文件名。
 */
export { default as SyncStatusBadge } from './SyncStatusBadge';
export type { SyncStatusBadgeProps } from './SyncStatusBadge';
export { useOfflineSync, isNetworkError } from '../../lib/offlineSync';
export type { OfflineExecutors, OfflineSyncApi, RunOutcome } from '../../lib/offlineSync';
