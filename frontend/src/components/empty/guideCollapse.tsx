/**
 * 空状态三件套共用的一枚「收起 / 展开引导」开关。
 *
 * 背景：快速开始 / 最近任务 / 五阶段引导同屏时，首屏信息密度偏高；三块引导各自
 * 再挂一个开关就会变成三种形态。这里把状态与按钮收成一份实现，三件套只负责给自己的
 * 一行事实摘要（几条示例、最近哪一次、当前哪一格）。
 *
 * 边界：
 * - 本地状态，不写 localStorage、不读存储；刷新回到默认展开，不留跨会话记忆。
 * - 受控 / 非受控二选一：传了 collapsed 以外部为准，否则组件内部记住点击。
 * - 只做状态与一枚按钮，不接管面板标题、摘要与内容；按钮文案固定「收起 / 展开」。
 */
import { useCallback, useState } from 'react';

export interface GuideCollapseOptions {
  /** 受控高亮态：传布尔值就以它为准，组件自己不记。 */
  collapsed?: boolean;
  /** 非受控初值；默认展开（false）。 */
  defaultCollapsed?: boolean;
  /** 点开关时回调下一状态；受控方在这里回写。 */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** false 表示这一块不提供开关，始终展开。 */
  collapsible?: boolean;
}

export interface GuideCollapseHandle {
  /** 当前是否收起；collapsible 为 false 时恒为 false。 */
  collapsed: boolean;
  /** 是否渲染开关；false 时上面两个字段仍可用作只读判断。 */
  collapsible: boolean;
  /** 翻转一次；collapsible 为 false 时是空操作。 */
  toggle: () => void;
}

export function useGuideCollapse(options: GuideCollapseOptions = {}): GuideCollapseHandle {
  const { collapsed, defaultCollapsed = false, onCollapsedChange, collapsible = true } = options;
  const controlled = typeof collapsed === 'boolean';
  const [inner, setInner] = useState<boolean>(defaultCollapsed);
  const value = controlled ? (collapsed as boolean) : inner;

  const toggle = useCallback(() => {
    if (!collapsible) return;
    const next = !value;
    if (!controlled) setInner(next);
    if (onCollapsedChange) onCollapsedChange(next);
  }, [collapsible, controlled, onCollapsedChange, value]);

  // 不允许收起时，即使传入 collapsed=true 也按展开渲染，避免出现「收起了但没有展开按钮」的死角。
  return { collapsed: collapsible ? value : false, collapsible, toggle };
}

export interface GuideToggleProps {
  collapsed: boolean;
  /** 面板名，用于 title 与 aria-label 拼读（「收起快速开始引导」）。 */
  label: string;
  onToggle: () => void;
}

/**
 * 开关按钮本身：内联三角由边框画成，不用字符或表情做图标；
 * aria-expanded 跟随内容可见性，读屏能读出「已收起 / 已展开」。
 */
export function GuideToggle({ collapsed, label, onToggle }: GuideToggleProps) {
  const action = collapsed ? '展开' : '收起';
  return (
    <button
      type="button"
      className="wb-collapse-toggle"
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-expanded={!collapsed}
      aria-label={action + label}
      title={action + label}
      onClick={onToggle}
    >
      <span className="wb-collapse-caret" aria-hidden="true" />
      <span>{action}</span>
    </button>
  );
}
