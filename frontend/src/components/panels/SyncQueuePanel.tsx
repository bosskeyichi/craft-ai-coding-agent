import { useMemo } from 'react';
import EmptyState from '../common/EmptyState';
import type { OfflineOp } from '../../lib/offlineQueue';
import { attemptsLabel, queueRows, queueStats, replayHint } from '../../lib/panelApi';

/**
 * 同步队列明细面板：把离线队列逐条摊开（操作 / 入队时间 / 尝试次数），并提供手动重放入口。
 *
 * 只读 + 回调：面板不读 localStorage、不发请求、不改队列；
 * 队列快照与重放动作都由调用方（useOfflineSync / useOfflineSyncToast 的返回值）传入：
 *   <SyncQueuePanel pending={sync.pending} online={sync.online} replaying={sync.replaying}
 *                   onReplay={() => void sync.replay()} onClear={sync.clear} />
 */
export interface SyncQueuePanelProps {
  /** 队列快照，按入队顺序排列；面板按同一顺序编号，序号即重放顺序。 */
  pending: readonly OfflineOp[];
  /** 是否在线；离线时重放按钮禁用并说明原因。 */
  online?: boolean;
  /** 重放进行中：按钮禁用，避免并发重放打乱顺序。 */
  replaying?: boolean;
  /** 手动重放回调：按入队顺序重放，任一条失败即停，余下留在队列。 */
  onReplay: () => void;
  /** 丢弃整条队列（配合「清除本地缓存」）；不传则不渲染该按钮。 */
  onClear?: () => void;
}

export function SyncQueuePanel({
  pending,
  online = true,
  replaying = false,
  onReplay,
  onClear,
}: SyncQueuePanelProps) {
  const rows = useMemo(() => queueRows(pending), [pending]);
  const stats = useMemo(() => queueStats(rows), [rows]);
  const replayable = stats.total > 0 && !replaying && online;

  return (
    <section id="section-sync-queue">
      <h2>同步队列</h2>
      <div className="section-bar">
        <label>
          断网或请求失败时操作按顺序入队并落在本机，恢复在线后可自动或手动重放；重放任一条失败即停，余下原样留在队列，不会跳序。
        </label>
        <div className="row">
          <span className={'wb-status-offline' + (online ? ' ok' : ' bad')}>
            {online ? '在线' : '离线'} · 待重放 {stats.total} 条
            {stats.retried === 0 ? '' : ' · 曾失败 ' + stats.retried + ' 条'}
          </span>
          <button
            type="button"
            className="chip"
            onClick={onReplay}
            disabled={!replayable}
            title={replayHint(stats.total, replaying, online)}
          >
            {replaying ? '重放中…' : '重放队列'}
          </button>
          {onClear ? (
            <button
              type="button"
              className="chip"
              onClick={onClear}
              disabled={stats.total === 0 || replaying}
              title={stats.total === 0 ? '队列为空，没有可丢弃的操作' : '丢弃队列里全部 ' + stats.total + ' 条操作，不可恢复'}
            >
              丢弃队列
            </button>
          ) : null}
        </div>
      </div>

      {rows.length === 0 ? (
        <EmptyState
          title="队列为空"
          hint="断网或网络不可达时，运行与终端操作会按顺序入队，回到这里可以看到每条操作的时间与重试次数。"
        />
      ) : (
        <div className="result-card">
          <table className="evt-table" style={{ margin: '10px 0' }}>
            <thead>
              <tr>
                <th>序号</th>
                <th>操作</th>
                <th>种类</th>
                <th>入队时间</th>
                <th>尝试次数</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id === '' ? String(row.seq) : row.id} className={row.retried ? 'bad' : undefined}>
                  <td className="idx">{row.seq}</td>
                  <td>{row.label}</td>
                  <td className="kind">{row.kind}</td>
                  <td>{row.time}</td>
                  <td>{attemptsLabel(row.attempts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="muted">
        {stats.total === 0
          ? '提示：重放成功后队列清空，操作结果以各视图的实际回执为准。'
          : '按序号自上而下重放；队列最多保留最近 50 条，超出时最早的条目先被丢弃。'}
        {stats.kinds.length === 0 ? '' : ' 当前涉及：' + stats.kinds.join(' / ') + '。'}
      </div>
    </section>
  );
}
