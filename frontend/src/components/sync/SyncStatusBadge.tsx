import type { OfflineOp } from '../../lib/offlineQueue';

/** 状态条里的同步徽标：在线/离线 + 待重放条数 + 重放入口，样式全部复用既有的状态条与 chip 类。 */
export interface SyncStatusBadgeProps {
  online: boolean;
  /** 离线队列快照，按入队先后排序。 */
  pending: OfflineOp[];
  /** 重放进行中：按钮禁用，避免并发重放打乱顺序。 */
  replaying?: boolean;
  onReplay: () => void;
  /** 只显示状态与条数，不渲染重放按钮（窄布局用）。 */
  compact?: boolean;
}

/** 队列摘要：标题提示里逐条列出操作，最多 5 条，避免提示被截断得看不出内容。 */
function queueTitle(pending: OfflineOp[]): string {
  if (pending.length === 0) return '离线队列为空';
  const head = pending.slice(0, 5).map((op, index) => (index + 1) + '. ' + op.label + '（' + op.enqueuedAt.slice(11, 19) + '）');
  const more = pending.length > 5 ? ['…另有 ' + (pending.length - 5) + ' 条'] : [];
  return ['按入队顺序重放：', ...head, ...more].join('\n');
}

function labelOf(online: boolean, count: number): string {
  if (online) return count > 0 ? '在线 · 待重放 ' + count : '在线';
  return count > 0 ? '离线 · 队列 ' + count : '离线 · 显示本地缓存';
}

export default function SyncStatusBadge({ online, pending, replaying = false, onReplay, compact = false }: SyncStatusBadgeProps) {
  const count = pending.length;
  const replayable = count > 0 && !replaying;
  return (
    <>
      <span
        className={'wb-status-offline' + (online ? ' ok' : ' bad')}
        title={queueTitle(pending)}
        aria-live="polite"
      >
        {labelOf(online, count)}
      </span>
      {!compact ? (
        <button
          type="button"
          className="chip"
          onClick={onReplay}
          disabled={!replayable}
          title={replayable ? '按入队顺序重放离线队列' : replaying ? '正在重放，完成后可再次重放' : '队列为空，无需重放'}
        >
          {replaying ? '重放中…' : '重放队列'}
        </button>
      ) : null}
    </>
  );
}
