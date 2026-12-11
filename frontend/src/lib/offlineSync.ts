/**
 * 离线同步编排：在线直接执行，离线或网络不可达时入队；恢复在线后按入队顺序重放。
 * 提示文案通过注入的 notify 交给组件层（接 Toast），本文件不发请求、不引用任何 UI。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnlineStatus } from './localCache';
import {
  clearOfflineQueue,
  enqueueOfflineOp,
  loadOfflineQueue,
  replayOfflineQueue,
  replaySummary,
} from './offlineQueue';
import type { OfflineOp } from './offlineQueue';

/** 处理函数表：按 op.kind 选分支，payload 由业务侧解释；缺分支时该条重放失败并留在队列。 */
export type OfflineExecutors = Record<string, (payload: unknown) => Promise<void>>;

export type Notify = (text: string, kind?: 'info' | 'ok' | 'error') => void;

/** 一次操作的去向：直接执行成功 / 已入队待重放 / 执行失败且未入队。 */
export type RunOutcome = 'done' | 'queued' | 'failed';

/**
 * 判断失败是否值得入队重试：只认网络不可达（api 客户端抛的 ApiError 用 code 0 / NETWORK_ERROR）。
 * 契约错误（400/404 之类）重放也不会成功，直接报给调用方。
 */
export function isNetworkError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'NETWORK_ERROR' || code === 0;
}

export interface OfflineSyncApi {
  online: boolean;
  /** 队列快照，按入队先后排序。 */
  pending: OfflineOp[];
  replaying: boolean;
  /** 在线直接执行；离线或网络错误时入队，返回实际去向。 */
  run: (
    kind: string,
    label: string,
    payload: unknown,
    execute: () => Promise<void>,
  ) => Promise<RunOutcome>;
  /** 按顺序重放队列；成功后清空并提示条数，失败即停并保留余下。 */
  replay: () => Promise<void>;
  /** 丢弃队列（配合「清除本地缓存」）。 */
  clear: () => void;
}

/**
 * 离线队列的 React 封装：队列随入队、重放、跨标签页写入实时刷新，
 * 浏览器恢复在线时自动重放一次，并用 toast 文案报告结果。
 */
export function useOfflineSync(executors: OfflineExecutors, notify: Notify): OfflineSyncApi {
  const online = useOnlineStatus();
  const [pending, setPending] = useState<OfflineOp[]>(() => (
    typeof window === 'undefined' ? [] : loadOfflineQueue()
  ));
  const [replaying, setReplaying] = useState(false);

  // 处理函数表放进 ref：调用方每次渲染新建对象也不会重放或打断进行中的重放。
  const table = useRef(executors);
  table.current = executors;
  const say = useRef(notify);
  say.current = notify;
  const busy = useRef(false);

  const run = useCallback<OfflineSyncApi['run']>(async (kind, label, payload, execute) => {
    if (!online) {
      const op = enqueueOfflineOp(kind, label, payload);
      setPending(loadOfflineQueue());
      say.current('当前离线：已把「' + op.label + '」放入队列，恢复在线后自动重放', 'info');
      return 'queued';
    }
    try {
      await execute();
      return 'done';
    } catch (error) {
      if (!isNetworkError(error)) return 'failed';
      const op = enqueueOfflineOp(kind, label, payload);
      setPending(loadOfflineQueue());
      say.current('网络不可达：已把「' + op.label + '」放入队列，恢复在线后自动重放', 'info');
      return 'queued';
    }
  }, [online]);

  const replay = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setReplaying(true);
    try {
      const result = await replayOfflineQueue((op) => {
        const handler = table.current[op.kind];
        if (!handler) throw new Error('未注册重放处理器：' + op.kind);
        return handler(op.payload);
      });
      setPending(result.remaining);
      say.current(replaySummary(result), result.failed === 0 ? 'ok' : 'error');
    } finally {
      busy.current = false;
      setReplaying(false);
    }
  }, []);

  const clear = useCallback(() => {
    clearOfflineQueue();
    setPending([]);
  }, []);

  // 恢复在线：队列非空则自动按序重放一次（busy 保护避免与手动重放并发）。
  useEffect(() => {
    if (!online || pending.length === 0) return;
    void replay();
    // 只在「在线」翻转与队列由空变非空时触发，避免每次 pending 变化都重放。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online]);

  // 其他标签页写入队列后同步本页展示：storage 事件只带 key，重新读一次即可。
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== 'coding-agent-offline-queue-v1') return;
      setPending(loadOfflineQueue());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return { online, pending, replaying, run, replay, clear };
}
