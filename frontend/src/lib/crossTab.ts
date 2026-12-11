/**
 * 跨标签页快照同步：监听 storage 事件，把其他标签页写入的快照按「版本 → 修订号 → 时间戳」裁决，
 * 只有远端更新时才交给调用方采纳，避免旧标签页的迟到写入覆盖新状态。
 * 写入方自身不会收到自己的 storage 事件，因此无需额外做 origin 过滤；
 * origin 只用于修订号与时间戳都相同时的确定性裁决。
 */
import { useEffect, useRef } from 'react';
import { SNAPSHOT_KEY, acceptRemoteSnapshot } from './localCache';
import type { UiSnapshot } from './localCache';

/** 采纳远端快照时的回调：由调用方把快照摊平成界面状态。 */
export type RemoteSnapshotHandler = (snapshot: UiSnapshot) => void;

/**
 * 订阅其他标签页的快照写入。
 * local 传入读取「当前本地快照」的函数（避免闭包捕获过期状态），
 * 只有远端比本地新时 onRemote 才会被调用一次。
 */
export function useCrossTabSnapshot(
  local: () => UiSnapshot | null,
  onRemote: RemoteSnapshotHandler,
  scopeRoot?: string,
): void {
  const readLocal = useRef(local);
  readLocal.current = local;
  const handle = useRef(onRemote);
  handle.current = onRemote;

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      /*
       * key 为 null 表示 storage.clear()，同样按「可能有新快照」处理。
       *
       * 必须匹配「快照键前缀」而不是全等 SNAPSHOT_KEY：
       * 快照已按工作区分键（SNAPSHOT_KEY::<hash>），只比全等会让跨标签页同步完全失效——
       * 另一个标签页写的是带哈希的键，这里永远判为不相关，事件被丢弃。
       */
      if (event.key !== null && event.key !== SNAPSHOT_KEY && !event.key.startsWith(SNAPSHOT_KEY + '::')) return;
      // 带上作用域：只采纳同一工作区的远端快照，避免跨文件夹串数据。
      const adopted = acceptRemoteSnapshot(event.newValue, readLocal.current(), scopeRoot);
      if (adopted !== null) handle.current(adopted);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [scopeRoot]);
}
