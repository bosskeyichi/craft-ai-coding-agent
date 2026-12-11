/**
 * 面包屑（照 VS Code 的面包屑 + 路径折叠）：
 * 段数超过阈值时把中间路径折成省略号，点击省略号展开全部；
 * 除末段外，带 onSelect 的段可点，末段表示当前位置，只读。
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';
import '../../styles/ide.css';

export interface BreadcrumbSegment {
  id: string;
  label: string;
  icon?: IconName;
  /** 可点段的动作；末段即使传了也按只读渲染。 */
  onSelect?: () => void;
  title?: string;
}

export interface BreadcrumbBarProps {
  segments: readonly BreadcrumbSegment[];
  /** 超过该段数就折叠中间部分，默认 5。 */
  collapseAfter?: number;
  /** 右侧补充信息（行:列、编码等）。 */
  trailing?: ReactNode;
  ariaLabel?: string;
  className?: string;
}

export function BreadcrumbBar(props: BreadcrumbBarProps) {
  const { segments, trailing, className } = props;
  const limit = props.collapseAfter ?? 5;
  const [showAll, setShowAll] = useState(false);
  const folded = !showAll && segments.length > limit;
  const visible: BreadcrumbSegment[] = folded
    ? [segments[0], ...segments.slice(segments.length - (limit - 1))]
    : [...segments];
  const lastIndex = visible.length - 1;

  return (
    <nav
      className={'ide-crumbs' + (className ? ' ' + className : '')}
      aria-label={props.ariaLabel ?? '当前位置'}
    >
      {visible.map((segment, index) => {
        const isLast = index === lastIndex;
        const clickable = !isLast && typeof segment.onSelect === 'function';
        return (
          <span key={segment.id} className="ide-crumb">
            {folded && index === 1 ? (
              <>
                <button
                  type="button"
                  className="ide-crumb-ellipsis"
                  title={'展开中间 ' + (segments.length - limit + 1) + ' 段路径'}
                  aria-label={'展开中间 ' + (segments.length - limit + 1) + ' 段路径'}
                  onClick={() => setShowAll(true)}
                >
                  ···
                </button>
                <span className="ide-crumb-sep" aria-hidden="true">/</span>
              </>
            ) : null}
            {clickable ? (
              <button
                type="button"
                className="ide-crumb-link"
                title={segment.title ?? segment.label}
                onClick={segment.onSelect}
              >
                {segment.icon ? <Icon name={segment.icon} size={ICON_SIZES.sm} /> : null}
                <span>{segment.label}</span>
              </button>
            ) : (
              <span className={'ide-crumb-text' + (isLast ? ' current' : '')} title={segment.title ?? segment.label}>
                {segment.icon ? <Icon name={segment.icon} size={ICON_SIZES.sm} /> : null}
                <span>{segment.label}</span>
              </span>
            )}
            {!isLast ? <span className="ide-crumb-sep" aria-hidden="true">/</span> : null}
          </span>
        );
      })}
      {trailing ? <span className="ide-crumbs-trailing">{trailing}</span> : null}
    </nav>
  );
}
