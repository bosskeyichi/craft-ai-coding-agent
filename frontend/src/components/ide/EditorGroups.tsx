/**
 * 编辑器组（照 VS Code 的 editor groups + split editors）：
 * 主区左右两组，组间 1px 把手可拖拽、可折叠某一组；每组自带标签条与内容槽。
 *
 * 拖拽用 pointer 事件并接管 pointer capture，拖动时不选中文本；
 * 键盘也能调：把手聚焦后左右键各移动 2%。比例上限 80%，避免把一侧拖没。
 * 布局只用 CSS 变量驱动的 grid 列宽，不写内联百分比宽度，折叠与展开不抖动。
 */
import { useCallback, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import '../../styles/ide.css';

export interface EditorGroupPane {
  /** 组 id，用于折叠状态。 */
  id: string;
  /** 组标题，显示在组头上。 */
  label: string;
  /** 组内容（标签条 + 编辑器 / 视图）。 */
  content: ReactNode;
  /** 组头右侧动作。 */
  actions?: ReactNode;
}

export interface EditorGroupsProps {
  panes: readonly [EditorGroupPane, EditorGroupPane];
  /** 左组初始宽度百分比，默认 50。 */
  initialPercent?: number;
  minPercent?: number;
  maxPercent?: number;
  /** 折叠左组：只留右组铺满，把手变成恢复条。 */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  className?: string;
}

export function EditorGroups(props: EditorGroupsProps) {
  const { panes, className } = props;
  const min = props.minPercent ?? 20;
  const max = props.maxPercent ?? 80;
  const [percent, setPercent] = useState(props.initialPercent ?? 50);
  const [innerCollapsed, setInnerCollapsed] = useState(false);
  const collapsed = props.collapsed !== undefined ? props.collapsed : innerCollapsed;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const dragging = useRef(false);

  const setCollapsed = useCallback(
    (next: boolean) => {
      if (props.collapsed === undefined) setInnerCollapsed(next);
      props.onCollapsedChange?.(next);
    },
    [props],
  );

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    document.body.classList.add('ide-resizing');
    event.preventDefault();
  }, []);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragging.current) return;
      const host = hostRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0) return;
      const next = ((event.clientX - rect.left) / rect.width) * 100;
      setPercent(Math.min(max, Math.max(min, next)));
    },
    [min, max],
  );

  const stop = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = false;
    document.body.classList.remove('ide-resizing');
  }, []);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setPercent((value) => Math.max(min, value - 2));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setPercent((value) => Math.min(max, value + 2));
      } else if (event.key === 'Enter') {
        event.preventDefault();
        setCollapsed(!collapsed);
      }
    },
    [min, max, collapsed, setCollapsed],
  );

  const style = {
    '--ide-group-a': collapsed ? '0%' : percent + '%',
    '--ide-group-b': collapsed ? '100%' : 100 - percent + '%',
  } as CSSProperties;

  return (
    <div
      ref={hostRef}
      className={'ide-groups' + (collapsed ? ' collapsed' : '') + (className ? ' ' + className : '')}
      style={style}
    >
      {panes.map((pane, index) => (
        <section
          key={pane.id}
          className={'ide-group' + (index === 0 && collapsed ? ' hidden' : '')}
          aria-label={pane.label}
        >
          <header className="ide-group-head">
            <span className="ide-group-label">{pane.label}</span>
            {pane.actions ? <div className="ide-group-actions">{pane.actions}</div> : null}
          </header>
          <div className="ide-group-body">{pane.content}</div>
        </section>
      ))}
      <div
        className="ide-group-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整编辑器组宽度"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Math.round(percent)}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={stop}
        onPointerCancel={stop}
        onDoubleClick={() => setCollapsed(!collapsed)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
