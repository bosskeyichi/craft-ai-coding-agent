/**
 * 编辑器标签条（照 VS Code 的 editor tabs + 横滚）：
 * 可关闭、未保存点、预览态、溢出时左右滚动按钮、当前标签自动滚入视口。
 *
 * 键盘：左右循环切换、Home/End 到两端、Delete 关闭当前。
 * 中键点击标签关闭，是编辑器标签的常见手势。
 * 关闭按钮与标签是兄弟节点，不嵌套按钮，保证 HTML 与读屏语义都成立。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';
import '../../styles/ide.css';

export interface EditorTab {
  id: string;
  label: string;
  /** 标签左侧图标，文件标签一般用 file。 */
  icon?: IconName;
  /** 已修改未保存：标签右侧显示未保存点。 */
  modified?: boolean;
  /** 预览态（单击文件时的临时标签），标签名用斜体。 */
  preview?: boolean;
  /** 标签内徽标数字。 */
  badge?: number;
  /** 固定标签：不显示关闭钮，也忽略中键关闭。 */
  pinned?: boolean;
  /** 悬浮说明，默认用 label。 */
  title?: string;
}

export interface TabStripProps {
  tabs: readonly EditorTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  /** 标签条右侧动作区（分屏、更多操作）。 */
  trailing?: ReactNode;
  /** 横滚按钮一次滚动的像素，默认 240。 */
  scrollStep?: number;
  className?: string;
}

export function TabStrip(props: TabStripProps) {
  const { tabs, activeId, onSelect, onClose, trailing, className } = props;
  const scrollStep = props.scrollStep ?? 240;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const syncScroll = useCallback(() => {
    const host = scrollRef.current;
    if (!host) return;
    setCanLeft(host.scrollLeft > 1);
    setCanRight(host.scrollLeft + host.clientWidth < host.scrollWidth - 1);
  }, []);

  const revealActive = useCallback(
    (id: string | null) => {
      const host = scrollRef.current;
      if (!host || !id) return;
      const index = tabs.findIndex((tab) => tab.id === id);
      if (index < 0) return;
      const node = host.children[index] as HTMLElement | undefined;
      if (!node) return;
      const hostRect = host.getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      if (rect.left < hostRect.left + 2) host.scrollBy({ left: rect.left - hostRect.left - 8, behavior: 'smooth' });
      else if (rect.right > hostRect.right - 2) host.scrollBy({ left: rect.right - hostRect.right + 8, behavior: 'smooth' });
    },
    [tabs],
  );

  useEffect(() => {
    revealActive(activeId);
    syncScroll();
  }, [activeId, tabs.length, revealActive, syncScroll]);

  function scrollBy(delta: number) {
    scrollRef.current?.scrollBy({ left: delta, behavior: 'smooth' });
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (tabs.length === 0) return;
    const index = tabs.findIndex((tab) => tab.id === activeId);
    const pick = (next: number) => onSelect(tabs[(next + tabs.length) % tabs.length].id);
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      pick(index < 0 ? 0 : index + 1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      pick(index < 0 ? tabs.length - 1 : index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      pick(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      pick(tabs.length - 1);
    } else if (event.key === 'Delete' && onClose && activeId) {
      event.preventDefault();
      onClose(activeId);
    }
  }

  return (
    <div className={'ide-tabstrip' + (className ? ' ' + className : '')}>
      <div className="ide-tabstrip-rail">
        <button
          type="button"
          className="ide-tab-scroll-btn left"
          aria-label="向左滚动标签"
          title="向左滚动标签"
          disabled={!canLeft}
          onClick={() => scrollBy(-scrollStep)}
        >
          <Icon name="chevron" size={ICON_SIZES.sm} />
        </button>
        <div
          className="ide-tabstrip-scroll"
          role="tablist"
          aria-label="编辑器标签"
          ref={scrollRef}
          onScroll={syncScroll}
          onKeyDown={onKeyDown}
        >
          {tabs.map((tab) => {
            const isActive = tab.id === activeId;
            return (
              <div
                key={tab.id}
                className={'ide-tab' + (isActive ? ' active' : '') + (tab.preview ? ' preview' : '')}
              >
                <button
                  type="button"
                  role="tab"
                  id={'ide-tab-' + tab.id}
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  className="ide-tab-main"
                  title={tab.title ?? tab.label}
                  onClick={() => onSelect(tab.id)}
                  onAuxClick={(event) => {
                    if (event.button === 1 && onClose && !tab.pinned) {
                      event.preventDefault();
                      onClose(tab.id);
                    }
                  }}
                >
                  {tab.icon ? <Icon name={tab.icon} size={ICON_SIZES.sm} /> : null}
                  <span className="ide-tab-label">{tab.label}</span>
                  {tab.badge !== undefined && tab.badge > 0 ? (
                    <span className="ide-tab-badge">{tab.badge > 99 ? '99+' : tab.badge}</span>
                  ) : null}
                </button>
                {tab.modified ? <span className="ide-tab-dot" aria-label="未保存" /> : null}
                {onClose && !tab.pinned ? (
                  <button
                    type="button"
                    className="ide-tab-close"
                    aria-label={'关闭 ' + tab.label}
                    title={'关闭 ' + tab.label}
                    onClick={(event) => {
                      event.stopPropagation();
                      onClose(tab.id);
                    }}
                  >
                    <Icon name="close" size={ICON_SIZES.sm} />
                  </button>
                ) : null}
              </div>
            );
          })}
          {tabs.length === 0 ? <span className="ide-tabstrip-empty">没有打开的标签</span> : null}
        </div>
        <button
          type="button"
          className="ide-tab-scroll-btn right"
          aria-label="向右滚动标签"
          title="向右滚动标签"
          disabled={!canRight}
          onClick={() => scrollBy(scrollStep)}
        >
          <Icon name="chevron" size={ICON_SIZES.sm} />
        </button>
      </div>
      {trailing ? <div className="ide-tabstrip-trailing">{trailing}</div> : null}
    </div>
  );
}
