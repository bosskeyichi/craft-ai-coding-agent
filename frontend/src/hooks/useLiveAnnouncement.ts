import { useEffect, useRef, useState } from 'react';
import { shouldPublishLive } from '../lib/liveStatus';

/**
 * 单行读屏播报：只在文案变化且离开节流窗口时更新 live region 的内容。
 *
 * 为什么需要它：流式输出会把「生成中 → 每个 token → 已完成」逐条写进 DOM，
 * 若 live region 直接绑在这些节点上，读屏用户会被持续打断。这里把播报压缩成
 * 「阶段级变化」，最短间隔 LIVE_MIN_INTERVAL_MS 内不重复。
 */
export function useLiveAnnouncement(next: string): string {
  const [published, setPublished] = useState('');
  const lastAt = useRef(0);
  useEffect(() => {
    const now = Date.now();
    const elapsed = lastAt.current === 0 ? Number.MAX_SAFE_INTEGER : now - lastAt.current;
    if (!shouldPublishLive(published, next, elapsed)) return;
    lastAt.current = now;
    setPublished(next);
  }, [next, published]);
  return published;
}
