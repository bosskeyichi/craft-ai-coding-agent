/**
 * 带 toast 的离线同步钩子：组件层唯一入口，把 lib/offlineSync 的提示接到全局 Toast。
 * 用法：const sync = useOfflineSyncToast({ run: (p) => runTask(String(p)).then(() => {}) });
 */
import { useToast } from '../common/Toast';
import { useOfflineSync } from '../../lib/offlineSync';
import type { OfflineExecutors, OfflineSyncApi } from '../../lib/offlineSync';

export function useOfflineSyncToast(executors: OfflineExecutors): OfflineSyncApi {
  const toast = useToast();
  // executors 每次渲染可能是新对象，useOfflineSync 内部用 ref 保存，不会触发重放。
  return useOfflineSync(executors, toast);
}
