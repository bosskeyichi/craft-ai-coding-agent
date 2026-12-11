/**
 * 最近任务：把本地缓存里最近几次任务摊平显示，让空状态承接上一轮的上下文。
 *
 * 只读：items 由调用方从 lib/history 的 collectTaskHistory 结果裁剪而来；
 * 本组件不读 localStorage、不发请求。onPick 用于把历史任务的文本填回输入框。
 */
import { normalizeRecentTasks, recentTasksSummary, relativeTime, taskLabel } from '../../lib/emptyKit';
import type { RecentTaskItem } from '../../lib/emptyKit';
import { statusKind } from '../../lib/statusKind';
import { GuideToggle, useGuideCollapse } from './guideCollapse';
import './empty.css';

export interface RecentTasksProps {
  /** 最近任务；顺序无关，组件内部按保存时间倒序后再截断。 */
  items: readonly RecentTaskItem[];
  /** 最多显示几条，默认 5。 */
  limit?: number;
  /** 点某一行：把该历史任务文本填回输入框。不传则整行不可点。 */
  onPick?: (item: RecentTaskItem) => void;
  /** 没有任何历史时的提示语。 */
  emptyHint?: string;
  /** 收起引导（受控）；传了就以外部为准，否则组件自己记住。 */
  collapsed?: boolean;
  /** 非受控初值；默认展开。 */
  defaultCollapsed?: boolean;
  /** 点收起 / 展开时回调下一状态。 */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** false 表示这一块不提供开关，始终展开。 */
  collapsible?: boolean;
  className?: string;
}

const DEFAULT_EMPTY = '还没有本地任务记录。跑完一次任务后，这里会留下任务原文、步数与保存时间。';

export function RecentTasks({
  items,
  limit = 5,
  onPick,
  emptyHint = DEFAULT_EMPTY,
  collapsed,
  defaultCollapsed = false,
  onCollapsedChange,
  collapsible = true,
  className,
}: RecentTasksProps) {
  const rows = normalizeRecentTasks(items, limit);
  const interactive = typeof onPick === 'function';
  const fold = useGuideCollapse({ collapsed, defaultCollapsed, onCollapsedChange, collapsible });
  // 收起时给「几条 · 最近一次 · 失败几次」：判断有没有踩过坑不需要展开列表。
  const summary = recentTasksSummary(items, limit);

  return (
    <section
      className={(className ? className + ' ' : '') + 'wb-recent'}
      aria-label="最近任务"
      id="section-recent-tasks"
      data-collapsed={fold.collapsed ? 'true' : 'false'}
    >
      <header className="wb-recent-head">
        <span className="wb-recent-title">最近任务</span>
        {fold.collapsed ? (
          <span className="wb-collapse-summary">{summary}</span>
        ) : (
          <span className="wb-recent-meta">
            {rows.length === 0 ? '本地缓存为空' : rows.length + ' 条 · 来自本地缓存'}
          </span>
        )}
        {fold.collapsible ? (
          <GuideToggle collapsed={fold.collapsed} label="最近任务引导" onToggle={fold.toggle} />
        ) : null}
      </header>
      {fold.collapsed ? null : rows.length === 0 ? (
        <p className="wb-recent-empty">{emptyHint}</p>
      ) : (
        <ul className="wb-recent-list">
          {rows.map((item) => {
            const bad = statusKind(item.status) === 'bad' || item.failedSteps > 0;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className="wb-recent-row"
                  data-static={interactive ? 'false' : 'true'}
                  disabled={!interactive}
                  title={item.task + (item.workspaceRoot ? '  ·  root ' + item.workspaceRoot : '')}
                  onClick={onPick ? () => onPick(item) : undefined}
                >
                  <span className="wb-recent-when">{relativeTime(item.savedAt) || '—'}</span>
                  <span className="wb-recent-task">{taskLabel(item.task)}</span>
                  <span className={'wb-recent-stats' + (bad ? ' bad' : '')}>
                    {item.stepCount} 步
                    {item.failedSteps > 0 ? ' · 失败 ' + item.failedSteps : ''}
                    {item.workspaceRoot ? ' · ' + item.workspaceRoot : ''}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

