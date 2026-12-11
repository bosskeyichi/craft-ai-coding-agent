/**
 * 单步审批（照 Cline 的 human-in-the-loop）：agent 每要动一次文件或跑一条命令，
 * 先挂起等用户批，用户可以逐条批准 / 拒绝，也可以把这个会话切到「自动执行」。
 *
 * 三条真实语义都落在这里：
 * - 待审批队列：一次可能积压多条，队首是当前卡住 agent 的那条。
 * - 自动执行开关：开着就跳过逐条审批，但开关本身可随时收回。
 * - 处理中锁定输入：队列非空时输入框置为锁定态，避免用户以为还能追加需求。
 *
 * 只读组件：审批结果通过回调交给上层，组件自己不调接口。
 */
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import { DiffPanel } from './DiffPanel';
import type { ApprovalKind, PendingApproval } from './approvalQueue';
import '../../styles/ide.css';

// 卡片模型定义在 approvalQueue.ts（纯 .ts，可被测试直接断言）；这里原样转出，组件与 barrel 的
// 导出面保持不变。preview 字段就是 DiffPanel 需要的落盘补丁。
export type { ApprovalKind, PendingApproval };

const KIND_LABELS: Record<ApprovalKind, string> = {
  edit: '修改文件',
  write: '写入文件',
  bash: '执行命令',
  network: '网络请求',
};

export interface StepApprovalProps {
  queue: readonly PendingApproval[];
  /** 自动执行已开启：不再逐条等待。真源在后端闸门，切换走 POST /api/approvals/auto。 */
  autoRun: boolean;
  /** 正在提交决议：锁住批准 / 拒绝 / 全部批准，避免连点造成重复决议。 */
  busy?: boolean;
  /** 后端状态提示（未启用人审 / 读取失败 / 加载中）：有值时置顶如实显示。 */
  notice?: string;
  onToggleAuto?: (next: boolean) => void;
  onApprove?: (id: string) => void;
  onReject?: (id: string) => void;
  /** 一次全部批准剩余队列。 */
  onApproveAll?: () => void;
  title?: string;
  className?: string;
}

export function StepApproval(props: StepApprovalProps) {
  const { queue, autoRun, busy = false, notice, onToggleAuto, onApprove, onReject, onApproveAll, className } = props;
  const title = props.title ?? '待审批';
  const head = queue[0];

  return (
    <section className={'ide-approval' + (autoRun ? ' auto' : '') + (className ? ' ' + className : '')} aria-label={title}>
      <header className="ide-approval-head">
        <span className="ide-approval-title">{title}</span>
        <span className="ide-approval-count">{queue.length > 0 ? queue.length + ' 条待批' : '无待批'}</span>
        <button
          type="button"
          className={'ide-approval-auto' + (autoRun ? ' active' : '')}
          aria-pressed={autoRun}
          disabled={busy}
          title={autoRun ? '当前自动执行，点此恢复逐条审批' : '跳过逐条审批，之后可随时收回'}
          onClick={() => onToggleAuto?.(!autoRun)}
        >
          自动执行
        </button>
      </header>

      {/* 后端状态如实置顶：未启用人审 / 队列读取失败时，空队列不能当成「没有待批」。 */}
      {notice ? <p className="ide-approval-hint ide-approval-notice">{notice}</p> : null}

      {autoRun ? (
        <p className="ide-approval-hint">自动执行已开启：改动仍然逐条记录，随时可切回逐条审批。</p>
      ) : queue.length === 0 ? (
        <p className="ide-approval-hint">没有待批操作：agent 每次动文件或跑命令前都会停在这里等确认。</p>
      ) : (
        <>
          {head ? (
            <div className="ide-approval-card">
              <div className="ide-approval-card-head">
                <span className={'ide-approval-kind ' + head.kind}>{KIND_LABELS[head.kind]}</span>
                <span className="ide-approval-card-title">{head.title}</span>
                {head.agent ? <span className="ide-approval-agent">{head.agent}</span> : null}
              </div>
              {head.target ? <code className="ide-approval-target">{head.target}</code> : null}
              {head.impact ? <span className="ide-approval-impact">{head.impact}</span> : null}
              {head.preview ? <DiffPanel preview={head.preview} title="这一步会写盘" /> : null}
              <div className="ide-approval-actions">
                <button type="button" className="ide-btn primary" disabled={busy} onClick={() => onApprove?.(head.id)}>
                  <Icon name="check" size={ICON_SIZES.sm} /> {busy ? '提交中…' : '批准'}
                </button>
                <button type="button" className="ide-btn" disabled={busy} onClick={() => onReject?.(head.id)}>
                  <Icon name="close" size={ICON_SIZES.sm} /> 拒绝
                </button>
                {queue.length > 1 && onApproveAll ? (
                  <button type="button" className="ide-btn" disabled={busy} onClick={onApproveAll}>
                    全部批准
                  </button>
                ) : null}
                <span className="ide-approval-rest">其后还有 {Math.max(0, queue.length - 1)} 条</span>
              </div>
            </div>
          ) : null}
          <ul className="ide-approval-queue">
            {queue.slice(1).map((item) => (
              <li key={item.id} className="ide-approval-queue-row">
                <span className={'ide-approval-kind ' + item.kind}>{KIND_LABELS[item.kind]}</span>
                <span className="ide-approval-queue-title">{item.title}</span>
                {item.target ? <code className="ide-approval-queue-target">{item.target}</code> : null}
                {item.preview ? (
                  <span className="ide-approval-impact">
                    +{item.preview.additions} / -{item.preview.deletions}
                  </span>
                ) : null}
                <span className="ide-approval-queue-actions">
                  <button type="button" className="ide-approval-mini" disabled={busy} onClick={() => onApprove?.(item.id)}>批准</button>
                  <button type="button" className="ide-approval-mini" disabled={busy} onClick={() => onReject?.(item.id)}>拒绝</button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** 处理中锁定输入：aider-webui 的做法——agent 干活时输入框锁住，只留「停止」。 */
export interface LockedComposerProps {
  locked: boolean;
  /** 提示语，默认说明为什么锁。 */
  hint?: string;
  onStop?: () => void;
  /** 输入区内容（锁定态下由上层置为只读，这里只包住示意）。 */
  children?: ReactNode;
  className?: string;
}

export function LockedComposer(props: LockedComposerProps) {
  const hint = props.hint ?? 'agent 正在处理，先停止或等这一步结束再追加需求';
  return (
    <div className={'ide-composer' + (props.locked ? ' locked' : '') + (props.className ? ' ' + props.className : '')}>
      <div className="ide-composer-body" aria-disabled={props.locked || undefined}>
        {props.children}
      </div>
      {props.locked ? (
        <div className="ide-composer-lock">
          <span className="ide-status-dot busy" aria-hidden="true" />
          <span className="ide-composer-lock-text">{hint}</span>
          {props.onStop ? (
            <button type="button" className="ide-btn" onClick={props.onStop}>停止</button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
