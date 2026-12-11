/**
 * 资源管理器（照 VS Code Workbench 的 Explorer 语义）：
 * 多根工作区、文件夹可折叠、文件行带未保存点与徽标、整树键盘遍历。
 *
 * 键盘：上下移动、右展开或进入首个子项、左折叠或回到父级、Enter 打开文件。
 * 只读：树数据全部由 props 传入，组件不发请求、不读磁盘，也不改工作区。
 */
import { useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';
import '../../styles/ide.css';

export type ExplorerNodeKind = 'root' | 'folder' | 'file';

export interface ExplorerNode {
  /** 树内唯一 id，通常就是路径。 */
  id: string;
  /** 显示名，不含父路径。 */
  name: string;
  kind: ExplorerNodeKind;
  /** 子节点；文件夹留空表示空目录，懒加载由上层重建整棵树后传入。 */
  children?: readonly ExplorerNode[];
  /** 已修改未保存：行尾显示未保存点。 */
  modified?: boolean;
  /** 行尾徽标数字（错误数、待办数）。 */
  badge?: number;
  /** 弱化显示，用于被忽略的目录。 */
  dimmed?: boolean;
  /** 覆盖默认图标。 */
  icon?: IconName;
  /** 悬浮说明，默认用 id。 */
  title?: string;
}

export interface ExplorerPaneProps {
  roots: readonly ExplorerNode[];
  /** 当前选中行；不传则由组件自己记。 */
  selectedId?: string;
  /** 已在编辑器打开的文件 id：行底色与选中态区分开。 */
  openedIds?: readonly string[];
  /** 初始展开的文件夹 id。 */
  defaultExpanded?: readonly string[];
  onSelect?: (node: ExplorerNode) => void;
  onOpenFile?: (node: ExplorerNode) => void;
  /** 标题右侧动作区：新建文件、刷新、全部折叠由上层给按钮。 */
  actions?: ReactNode;
  /** 标题，默认「资源管理器」。 */
  title?: string;
  emptyHint?: string;
  className?: string;
}

interface FlatRow {
  node: ExplorerNode;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

function flattenRows(
  nodes: readonly ExplorerNode[],
  expanded: ReadonlySet<string>,
  depth: number,
  out: FlatRow[],
): FlatRow[] {
  for (const node of nodes) {
    const children = node.children ?? [];
    const hasChildren = node.kind !== 'file' && children.length > 0;
    const isExpanded = hasChildren && expanded.has(node.id);
    out.push({ node, depth, hasChildren, expanded: isExpanded });
    if (isExpanded) flattenRows(children, expanded, depth + 1, out);
  }
  return out;
}

export function ExplorerPane(props: ExplorerPaneProps) {
  const { roots, openedIds, actions, className } = props;
  const title = props.title ?? '资源管理器';
  /*
   * 空态文案要能指导下一步，而不是只说「没有文件」。
   *
   * 实测里看到「工作区里没有可显示的文件」时，第一反应是「那我刚建的文件呢？」——
   * 因为这句话同时覆盖了「工作区真的是空的」和「列表还没加载」两种情况。
   * VS Code 的空文件夹提示会说明原因与可做的动作；这里同样给一句可执行的引导。
   */
  const emptyHint = props.emptyHint ?? '这个工作区还没有文件。左侧「工作区根」可换目录，或让 Agent 建一个。';
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(props.defaultExpanded ?? []));
  const [innerSelected, setInnerSelected] = useState<string | null>(null);
  const selectedId = props.selectedId !== undefined ? props.selectedId : innerSelected;
  const opened = useMemo(() => new Set(openedIds ?? []), [openedIds]);
  const rows = useMemo(() => flattenRows(roots, expanded, 0, []), [roots, expanded]);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  function select(node: ExplorerNode) {
    if (props.selectedId === undefined) setInnerSelected(node.id);
    props.onSelect?.(node);
  }

  function toggle(node: ExplorerNode) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      return next;
    });
  }

  function activate(row: FlatRow) {
    select(row.node);
    // 目录即使尚未加载 children，也必须先展开加载，不能当文件打开成标签。
    if (row.node.kind === 'folder' || row.node.kind === 'root' || row.hasChildren) {
      toggle(row.node);
      return;
    }
    props.onOpenFile?.(row.node);
  }

  function focusRow(row: FlatRow | undefined) {
    if (!row) return;
    select(row.node);
    rowRefs.current.get(row.node.id)?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (rows.length === 0) return;
    const index = rows.findIndex((row) => row.node.id === selectedId);
    const at = index < 0 ? 0 : index;
    const row = rows[at];
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusRow(rows[Math.min(rows.length - 1, at + 1)]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusRow(rows[Math.max(0, at - 1)]);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (row.hasChildren && !row.expanded) toggle(row.node);
      else if (row.hasChildren) focusRow(rows[at + 1]);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (row.hasChildren && row.expanded) toggle(row.node);
      else {
        for (let i = at - 1; i >= 0; i -= 1) {
          if (rows[i].depth < row.depth) {
            focusRow(rows[i]);
            break;
          }
        }
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activate(row);
    }
  }

  return (
    <section className={'ide-explorer' + (className ? ' ' + className : '')} aria-label={title}>
      <header className="ide-explorer-head">
        <span className="ide-explorer-title">{title}</span>
        {actions ? <div className="ide-explorer-actions">{actions}</div> : null}
      </header>
      {rows.length === 0 ? (
        <p className="ide-explorer-empty">{emptyHint}</p>
      ) : (
        <div className="ide-tree" role="tree" aria-label={title + ' 文件树'} onKeyDown={onKeyDown}>
          {rows.map((row, index) => {
            const isActive = row.node.id === selectedId;
            const isOpen = opened.has(row.node.id);
            const iconName = row.node.icon ?? (row.node.kind === 'file' ? 'file' : 'folder');
            const tabbable = isActive || (selectedId === null && index === 0);
            return (
              <div
                key={row.node.id}
                ref={(node) => {
                  if (node) rowRefs.current.set(row.node.id, node);
                  else rowRefs.current.delete(row.node.id);
                }}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-selected={isActive}
                aria-expanded={row.hasChildren ? row.expanded : undefined}
                tabIndex={tabbable ? 0 : -1}
                data-row-id={row.node.id}
                className={
                  'ide-row' +
                  (isActive ? ' active' : '') +
                  (isOpen ? ' opened' : '') +
                  (row.node.dimmed ? ' dimmed' : '')
                }
                style={{ paddingLeft: 'calc(var(--space-2) + ' + row.depth + ' * var(--indent))' }}
                title={row.node.title ?? row.node.id}
                onClick={() => activate(row)}
              >
                <span
                  className={'ide-row-caret' + (row.hasChildren ? '' : ' is-empty') + (row.expanded ? ' open' : '')}
                  aria-hidden="true"
                >
                  <Icon name="chevron" size={ICON_SIZES.sm} />
                </span>
                <Icon name={iconName} size={ICON_SIZES.md} />
                <span className="ide-row-name">{row.node.name}</span>
                {row.node.modified ? <span className="ide-row-dot" aria-label="未保存" /> : null}
                {row.node.badge !== undefined && row.node.badge > 0 ? (
                  <span className="ide-row-badge">{row.node.badge > 99 ? '99+' : row.node.badge}</span>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
