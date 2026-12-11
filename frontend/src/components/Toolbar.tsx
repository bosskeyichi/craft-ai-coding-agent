import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from './common/icons';
import { statusBadClass, statusKind } from '../lib/statusKind';

/**
 * 键盘徽标按平台显示：macOS 写 ⌘，其余写 Ctrl。
 * 与帮助页「Windows / Linux 用 Ctrl，macOS 用 ⌘」保持同一口径，避免两处文案打架。
 */
function modifierLabel(): string {
  if (typeof navigator === 'undefined') return 'Ctrl';
  return /mac/i.test(navigator.userAgent ?? '') ? '⌘' : 'Ctrl';
}

interface Props {
  status: string;
  tools: string[];
  viewLabel: string;
  onCommand: () => void;
  onToggleTerminal: () => void;
  terminalOpen: boolean;
  actions?: ReactNode;
  /** 当前模型名（含本地 Ollama）：常驻显示，点一下打开模型设置。 */
  modelLabel?: string;
  /** 点模型按钮：打开设置浮层；不传则不渲染该入口。 */
  onOpenModel?: () => void;
}

/**
 * 标题栏：36px 紧凑一行——视图名 + 状态点 + 工具数 + 操作区 + 终端/命令入口。
 * 面包屑由下方标签条承载，这里只做当前上下文与全局状态，不重复视图导航。
 * 层次靠字重与灰度：标题 600/13px 负字距，状态 11.5px 弱化，工具数 10.5px mono 数字对齐。
 */
export default function Toolbar(props: Props) {
  const kind = statusKind(props.status);
  const mod = modifierLabel();
  return (
    <header className="wb-toolbar">
      <Icon name="panel" size={ICON_SIZES.md} />
      <span className="wb-toolbar-title" title={props.viewLabel}>{props.viewLabel}</span>
      <span className="wb-toolbar-divider" aria-hidden="true" />
      <span className={'wb-toolbar-dot ' + kind} aria-hidden="true" />
      <span className={'wb-toolbar-status' + statusBadClass(props.status)} title={props.status}>{props.status}</span>
      <span className="wb-toolbar-spacer" />
      {/* 状态区只挂一次：工具数在左，同步徽标（在线 / 重放队列）在右，避免重复渲染。 */}
      <span
        className="wb-toolbar-tools"
        title={props.tools.length ? props.tools.join(', ') : '工具清单尚未取到'}
      >
        {props.tools.length ? props.tools.length + ' 个工具' : '工具未连接'}
      </span>
      {props.actions ? props.actions : null}
      {/* 常驻模型入口：当前模型名直接可见，不用先开命令面板（需求中提到「模型切换在哪儿」）。 */}
      {props.onOpenModel ? (
        <button
          type="button"
          className="wb-model-btn"
          title={'当前模型：' + (props.modelLabel ?? '未连接') + '（点击切换 Provider / 模型）'}
          aria-label="切换模型"
          onClick={props.onOpenModel}
        >
          <Icon name="theme" size={ICON_SIZES.sm} />
          <span>{props.modelLabel ?? '模型未连接'}</span>
        </button>
      ) : null}
      <button
        type="button"
        className={'wb-icon-btn' + (props.terminalOpen ? ' on' : '')}
        title={props.terminalOpen ? '隐藏终端' : '显示终端'}
        aria-label={props.terminalOpen ? '隐藏终端' : '显示终端'}
        aria-pressed={props.terminalOpen}
        onClick={props.onToggleTerminal}
      >
        <Icon name="terminal" size={ICON_SIZES.md} />
      </button>
      <button
        type="button"
        className="wb-cmd-trigger"
        title={'打开命令面板（' + mod + '+K）'}
        onClick={props.onCommand}
      >
        <Icon name="command" size={ICON_SIZES.sm} />
        <span>命令</span>
        <kbd>{mod}K</kbd>
      </button>
    </header>
  );
}
