import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';

export interface ActivityItem {
  id: string;
  label: string;
  icon: IconName;
  badge?: number;
}

interface Props {
  items: ActivityItem[];
  active: string;
  onSelect: (id: string) => void;
  onCommand: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  /** 全部标签关闭时：活动栏 item 增加恢复提示，并保持直接单击进入视图的能力。 */
  allTabsClosed?: boolean;
  /** 对话是否停靠右侧：Trae 式布局开关。 */
  chatDocked?: boolean;
  onToggleChatDock?: () => void;
  /**
   * 终端面板当前是否打开。不传则整颗终端按钮不渲染，其它调用点行为不变。
   * 照 VS Code 事实：面板关掉后 Activity Bar 仍留常驻入口，点一下就回来。
   */
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
}

/**
 * 活动栏：VS Code 式窄图标轨道（48px），只放图标与徽标，文字走 title / aria-label。
 * 选中项用左侧强调竖条 + 底色标出，收起只影响右侧视图列表，不影响本栏。
 *
 * 照 VS Code 事实（docs/对标产品实况资料.md §3）：Activity Bar 常驻，侧栏折叠后
 * 点活动栏里的图标会重新显示侧栏并切到该视图——这是"折叠后点不回来"最自然的恢复路径，
 * 比让用户先找折叠按钮更接近真机。
 *
 * 侧栏折叠开关单独占活动栏最底部一格：固定常驻、独立分隔线、命中区不小于
 * --activity-item-h（32px）。图标用方向箭头而不是 panel（panel 语义已归"对话停靠"）：
 * 侧栏展开时箭头指左（点了就收起），折叠时指右并转强调色（点了就展开回来）。
 */
export default function ActivityBar(props: Props) {
  // 折叠态下点任一视图图标 = 展开侧栏 + 切视图，与 VS Code 活动栏行为一致。
  const activate = (id: string) => {
    if (props.collapsed) props.onToggleCollapse();
    props.onSelect(id);
  };

  return (
    <aside className="wb-activity" aria-label="工作台导航">
      <div className="wb-activity-brand" title="Craft · 匠造">
        <span className="wb-brand-glyph">CA</span>
      </div>
      <nav className="wb-activity-nav" aria-label="视图切换">
        {props.items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={'wb-activity-item' + (props.active === item.id ? ' active' : '')}
            aria-current={props.active === item.id ? 'page' : undefined}
            aria-label={
              (props.allTabsClosed ? '恢复标签并打开' : '') + item.label +
              (props.collapsed ? '（同时展开侧栏）' : '')
            }
            title={
              (props.allTabsClosed ? '恢复标签并打开' : '') + item.label +
              (props.collapsed ? '（同时展开侧栏）' : '')
            }
            data-restore={props.allTabsClosed ? 'true' : undefined}
            onClick={() => activate(item.id)}
          >
            <Icon name={item.icon} size={ICON_SIZES.xl} />
            {item.badge !== undefined && item.badge > 0 ? (
              <span className="wb-activity-badge" aria-label={`${item.badge} 项`}>{item.badge > 99 ? '99+' : item.badge}</span>
            ) : null}
          </button>
        ))}
      </nav>
      <div className="wb-activity-foot">
        {props.onToggleChatDock ? (
          <button
            type="button"
            className={'wb-activity-item' + (props.chatDocked ? ' active' : '')}
            title={props.chatDocked ? '取消对话侧栏停靠' : '把对话停靠到右侧栏'}
            aria-label={props.chatDocked ? '取消对话侧栏停靠' : '把对话停靠到右侧栏'}
            aria-pressed={props.chatDocked ?? false}
            onClick={props.onToggleChatDock}
          >
            <Icon name="panel" size={ICON_SIZES.xl} />
          </button>
        ) : null}
        {/* 终端常驻开关：与面板上的 × 形成闭环——关掉后从这里直接重开，不依赖记快捷键。 */}
        {props.onToggleTerminal ? (
          <button
            type="button"
            className={'wb-activity-item' + (props.terminalOpen ? ' active' : '')}
            title={props.terminalOpen ? '隐藏终端面板' : '显示终端面板（Ctrl/⌘+`）'}
            aria-label={props.terminalOpen ? '隐藏终端面板' : '显示终端面板'}
            aria-pressed={props.terminalOpen ?? false}
            aria-controls={props.terminalOpen ? 'section-terminal' : undefined}
            data-terminal-toggle={props.terminalOpen ? 'open' : 'closed'}
            onClick={props.onToggleTerminal}
          >
            <Icon name="terminal" size={ICON_SIZES.xl} />
          </button>
        ) : null}
        <button type="button" className="wb-activity-item" title="命令面板（Ctrl/⌘+K）" aria-label="命令面板" onClick={props.onCommand}>
          <Icon name="command" size={ICON_SIZES.xl} />
        </button>
        <button
          type="button"
          className="wb-activity-item"
          title={props.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          aria-label="切换明暗主题"
          onClick={props.onToggleTheme}
        >
          <Icon name="theme" size={ICON_SIZES.xl} />
        </button>
      </div>
      {/* 折叠开关：脱离底部按钮堆，独占最底一格并带分隔线；命中区 36×32，折叠后转强调态。 */}
      <div className="wb-activity-collapse">
        <button
          type="button"
          className={'wb-activity-item wb-activity-collapse-btn' + (props.collapsed ? ' on' : '')}
          title={props.collapsed ? '展开左侧资源管理器' : '折叠左侧资源管理器'}
          aria-label={props.collapsed ? '展开左侧资源管理器' : '折叠左侧资源管理器'}
          aria-expanded={!props.collapsed}
          aria-controls={props.collapsed ? undefined : 'wb-sidebar'}
          aria-pressed={props.collapsed}
          data-collapse-toggle={props.collapsed ? 'collapsed' : 'expanded'}
          onClick={props.onToggleCollapse}
        >
          <Icon name="sidebar" size={ICON_SIZES.xl} />
        </button>
      </div>
    </aside>
  );
}
