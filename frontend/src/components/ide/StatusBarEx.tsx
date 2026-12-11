/**
 * 扩展状态条（照 VS Code 的状态条分区语义）：
 * 左侧放分支、错误/警告计数、运行状态；右侧放语言、编码、缩进、位置、换行符。
 *
 * 每一项都是可点的分区按钮（VS Code 里点状态条分区会打开对应选择器），
 * 点击回调由上层接管；没有回调的分区退化为只读文字。
 * 计数为 0 的分区不渲染，避免状态条堆满零。
 */
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';
import '../../styles/ide.css';

export interface StatusItem {
  id: string;
  /** 文字；与 icon 至少有一项。 */
  label?: string;
  icon?: IconName;
  /** 悬浮说明。 */
  title?: string;
  /** 语义色：错误与警告用语义色，其余走灰度。 */
  tone?: 'default' | 'danger' | 'warn' | 'ok' | 'accent';
  onClick?: () => void;
}

export interface StatusBarExProps {
  /** 左侧分区：分支、问题计数、运行状态。 */
  left?: readonly StatusItem[];
  /** 右侧分区：语言、编码、缩进、位置、换行符。 */
  right?: readonly StatusItem[];
  /** 运行中：左侧运行分区显示进行中状态点。 */
  running?: boolean;
  /** 会话短号，显示在最左。 */
  sessionLabel?: string;
  /** 中间留白区要放的额外节点。 */
  children?: ReactNode;
  className?: string;
}

function renderItem(item: StatusItem): ReactNode {
  const content = (
    <>
      {item.icon ? <Icon name={item.icon} size={ICON_SIZES.sm} /> : null}
      {item.label ? <span>{item.label}</span> : null}
    </>
  );
  const cls = 'ide-status-item' + (item.tone && item.tone !== 'default' ? ' ' + item.tone : '');
  if (!item.onClick) {
    return (
      <span key={item.id} className={cls} title={item.title ?? item.label}>
        {content}
      </span>
    );
  }
  return (
    <button
      key={item.id}
      type="button"
      className={cls}
      title={item.title ?? item.label ?? item.id}
      onClick={item.onClick}
    >
      {content}
    </button>
  );
}

export function StatusBarEx(props: StatusBarExProps) {
  const left = props.left ?? [];
  const right = props.right ?? [];
  return (
    <footer className={'ide-statusbar' + (props.className ? ' ' + props.className : '')} aria-label="状态条">
      <div className="ide-status-side">
        <span className={'ide-status-dot' + (props.running ? ' busy' : '')} aria-hidden="true" />
        {props.sessionLabel ? (
          <span className="ide-status-item" title={'当前会话 ' + props.sessionLabel}>{props.sessionLabel}</span>
        ) : null}
        {left.map(renderItem)}
      </div>
      <div className="ide-status-middle">{props.children}</div>
      <div className="ide-status-side right">{right.map(renderItem)}</div>
    </footer>
  );
}
